import { serveStdio } from '@modelcontextprotocol/server/stdio';
import http from 'http';
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { format } from 'node:util';
import { createHttpServer, listenWithRetry, TOOL_HANDLERS } from './http-server.js';
import type { HttpSecurityOptions, RobloxStudioHttpApp } from './http-server.js';
import { resolveAuthToken } from './auth.js';
import { RobloxStudioTools } from './tools/index.js';
import { BridgeService, isRuntimeRole } from './bridge-service.js';
import { ProxyBridgeService } from './proxy-bridge-service.js';
import type { ToolDefinition } from './tools/definitions.js';
import { createToolServer } from './mcp-runtime.js';
import { BoundedStdioTransport } from './stdio-transport.js';
import { BrokerLifetime, brokerIdleExitMsFromEnv, requestBrokerYield } from './broker-lifetime.js';
import { runningBehindStdioRelay } from './stdio-relay.js';

/** How long past the old owner's drain a new server keeps retrying the port. */
const YIELD_BIND_SLACK_MS = 3_000;
const YIELD_BIND_RETRY_MS = 100;

export interface ServerConfig {
  name: string;
  version: string;
  tools: ToolDefinition[];
  /** Agent presentation is local to the stdio connection, never the shared broker. */
  compact?: boolean;
  deferTools?: boolean;
  /**
   * Installs this edition's Studio plugin. Runs only when this process owns the
   * Studio port: the plugin connects to the port owner, which accepts only its
   * own plugin version, so a forwarding session must not replace it.
   */
  installStudioPlugin?: () => Promise<void>;
}

export class RobloxStudioMCPServer {
  private tools: RobloxStudioTools;
  private bridge: BridgeService;
  private allowedToolNames: Set<string>;
  private config: ServerConfig;

  constructor(config: ServerConfig) {
    this.config = config;
    this.allowedToolNames = new Set(config.tools.map(t => t.name));

    this.bridge = new BridgeService();
    this.tools = new RobloxStudioTools(this.bridge);
  }

  async run() {
    // A broker can outlive its MCP client and the stdio pipes with it; a write
    // to a closed pipe must not take the broker down.
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    const basePort = process.env.ROBLOX_STUDIO_PORT ? parseInt(process.env.ROBLOX_STUDIO_PORT) : 58741;
    // Bind loopback-only by default. Exposing the bridge on other interfaces
    // (e.g. 0.0.0.0) is an explicit opt-in via ROBLOX_STUDIO_HOST.
    const host = process.env.ROBLOX_STUDIO_HOST?.trim() || '127.0.0.1';
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      console.error(
        `WARNING: ROBLOX_STUDIO_HOST=${host} exposes the MCP bridge beyond this machine. ` +
        'Anyone who can reach the port and knows the auth token can control Roblox Studio.',
      );
    }

    const auth = resolveAuthToken();
    const security: HttpSecurityOptions = {
      authToken: auth.token,
      authTokenHint: auth.source === 'env'
        ? 'The token comes from ROBLOX_STUDIO_AUTH_TOKEN.'
        : auth.filePath
          ? `The token is in ${auth.filePath}.`
          : undefined,
      allowedOrigins: (process.env.ROBLOX_STUDIO_ALLOWED_ORIGINS || '')
        .split(',')
        .map((o) => o.trim())
        .filter((o) => o !== ''),
    };
    if (auth.source === 'disabled') {
      console.error('WARNING: ROBLOX_STUDIO_NO_AUTH is set - tool endpoints accept unauthenticated requests.');
    } else if (auth.filePath) {
      console.error(`Auth token loaded from ${auth.filePath} (HTTP clients must send X-MCP-Auth or Authorization: Bearer)`);
    }

    let bridgeMode: 'primary' | 'proxy' = 'primary';
    let httpHandle: http.Server | undefined;
    let primaryApp: RobloxStudioHttpApp | undefined;
    let boundPort = 0;
    let promotionInterval: ReturnType<typeof setInterval> | undefined;
    const ownerUrl = `http://localhost:${basePort}`;
    // Only a server behind the stdio relay survives its MCP host's kill; any
    // other exits with its MCP client as before.
    const lifetime = new BrokerLifetime({
      idleExitMs: runningBehindStdioRelay() ? brokerIdleExitMsFromEnv() : 0,
      usage: () => {
        const peers = this.bridge.getPeers();
        return {
          studioPeers: peers.length,
          playtestPeers: peers.filter((peer) => isRuntimeRole(peer.role)).length,
          pendingBridgeRequests: this.bridge.getPendingRequestCount(),
          runningToolJobs: this.tools.runningToolJobCount(),
          retainedLaunches: this.tools.retainedLaunchCount(),
        };
      },
    });

    // Try to bind as primary on basePort only — secondary sessions must NOT
    // claim a different "primary" port, because Studio connects its delivery
    // stream to basePort. A successful bind on basePort+1..+4 would create a
    // fake primary whose bridge queue has no Studio consumer, hanging tool
    // calls until they time out. The intended multi-session pattern is: first
    // session = primary, every subsequent session = proxy forwarding to
    // basePort. This matches the official Roblox Studio MCP
    // (Roblox/studio-rust-mcp-server, main.rs:43).
    try {
      primaryApp = createHttpServer(this.tools, this.bridge, this.allowedToolNames, this.config, security, lifetime);
      const result = await this.bindPrimaryPort(primaryApp, host, basePort, ownerUrl, auth.token, true);
      httpHandle = result.server;
      boundPort = result.port;
      console.error(`HTTP server listening on ${host}:${boundPort} for Studio plugin (primary mode)`);
      console.error(`Streamable HTTP MCP endpoint: http://localhost:${boundPort}/mcp`);
      await this.installStudioPlugin();
    } catch (error) {
      await primaryApp?.cleanup().catch(() => {});
      if (process.env.ROBLOX_STUDIO_REQUIRE_PRIMARY === '1') {
        console.error(
          `Port ${basePort} is unavailable and ROBLOX_STUDIO_REQUIRE_PRIMARY=1; refusing proxy mode`,
        );
        throw error;
      }
      // basePort taken — another MCP subprocess owns the plugin connection.
      // Fall back to proxy mode and forward all bridge calls through it.
      bridgeMode = 'proxy';
      primaryApp = undefined;
      const proxyBridge = new ProxyBridgeService(ownerUrl, auth.token);
      await proxyBridge.waitForInitialRefresh();
      this.bridge = proxyBridge;
      this.tools = new RobloxStudioTools(this.bridge);
      console.error(`Port ${basePort} in use - entering proxy mode (forwarding to localhost:${basePort})`);
      const primaryVersion = proxyBridge.getPrimaryVersion();
      if (primaryVersion !== undefined && primaryVersion !== this.config.version) {
        console.error(
          `Port ${basePort} is owned by MCP server v${primaryVersion}; this v${this.config.version} session ` +
          'forwards to it and leaves its Studio plugin installed. Close the older session to use ' +
          `v${this.config.version}; this session takes the port and installs its plugin once it is free.`,
        );
      }

      // Periodically try to promote to primary if the port frees up.
      // Single-attempt bind for the same reason as the initial bind above —
      // only basePort receives the real Studio delivery stream, so promoting
      // to basePort+1 would create another fake primary.
      //
      // Build the candidate primary infrastructure on local vars first; only
      // swap this.bridge / this.tools AFTER the bind succeeds. The previous
      // version swapped synchronously before the await, leaving a brief window
      // each interval where tool calls would land on a regular BridgeService
      // with no downstream Studio consumer (queue with no consumer → 30s
      // timeout).
      const promotionIntervalMs = parseInt(process.env.ROBLOX_STUDIO_PROXY_PROMOTION_INTERVAL_MS || '5000');
      let promoting = false;
      promotionInterval = setInterval(async () => {
        // A port handover can take longer than one interval.
        if (promoting) return;
        promoting = true;
        let promoted = false;
        const candidateBridge = new BridgeService();
        const candidateTools = new RobloxStudioTools(candidateBridge);
        const candidateApp = createHttpServer(candidateTools, candidateBridge, this.allowedToolNames, this.config, security, lifetime);
        try {
          const result = await this.bindPrimaryPort(candidateApp, host, basePort, ownerUrl, auth.token, false);
          // Bind succeeded — atomically swap to primary mode (synchronous from here).
          // Stop the proxy bridge's background refresh before dropping the reference
          // so its setInterval doesn't keep the object alive past the swap.
          const oldBridge = this.bridge;
          const oldTools = this.tools;
          this.bridge = candidateBridge;
          this.tools = candidateTools;
          if (oldBridge instanceof ProxyBridgeService) {
            oldBridge.stop();
          }
          httpHandle = result.server;
          boundPort = result.port;
          primaryApp = candidateApp;
          bridgeMode = 'primary';
          primaryApp.setMCPServerActive(true);
          console.error(`Promoted from proxy to primary on port ${boundPort}`);
          if (promotionInterval) clearInterval(promotionInterval);
          promoted = true;
          await oldTools.dispose();
        } catch {
          await candidateApp.cleanup().catch(() => {});
          // basePort still taken — discard the candidate, leave proxy bridge live.
        } finally {
          promoting = false;
        }
        if (promoted) await this.installStudioPlugin();
      }, promotionIntervalMs);
    }


    // The v2 entry negotiates 2026-07-28 while retaining one factory-backed
    // compatibility path for 2025 clients.
    const stdioHandle = serveStdio(
      (context) => createToolServer({
        config: this.config,
        getTools: () => this.tools,
        allowedTools: this.allowedToolNames,
        era: context.era,
        compact: this.config.compact,
        deferTools: this.config.deferTools,
        invoke: async (tools, name, args, invocation) => {
          const handler = TOOL_HANDLERS[name];
          if (!handler) throw new Error(`Unknown tool: ${name}`);
          return handler(tools, args, invocation);
        },
      }),
      {
        transport: new BoundedStdioTransport(),
        onerror: (error) => console.error('[mcp:stdio]', error),
      },
    );
    console.error(`${this.config.name} v${this.config.version} running on stdio`);

    if (primaryApp) {
      primaryApp.setMCPServerActive(true);
    }

    console.error(bridgeMode === 'primary'
      ? 'MCP server marked as active (primary mode)'
      : 'MCP server active in proxy mode - forwarding requests to primary');

    console.error('Waiting for Studio plugin to connect...');

    const activityInterval = setInterval(() => {
      if (primaryApp) primaryApp.trackMCPActivity();

      if (bridgeMode === 'primary' && primaryApp && !lifetime.detached) {
        const pluginConnected = primaryApp.isPluginConnected();
        const mcpActive = primaryApp.isMCPServerActive();

        if (pluginConnected && mcpActive) {
          // All good
        } else if (pluginConnected && !mcpActive) {
          console.error('Studio plugin connected, but MCP server inactive');
        } else if (!pluginConnected && mcpActive) {
          console.error('MCP server active, waiting for Studio plugin...');
        } else {
          console.error('Waiting for connections...');
        }
      }
    }, 5000);

    const cleanupInterval = setInterval(() => {
      this.bridge.cleanupOldRequests();
      this.bridge.cleanupStalePeers();
    }, 5000);

    let shuttingDown = false;
    const shutdown = async (reason: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.error(`Shutting down MCP server (${reason})...`);
      clearInterval(activityInterval);
      clearInterval(cleanupInterval);
      clearInterval(lifetimeInterval);
      if (promotionInterval) clearInterval(promotionInterval);
      primaryApp?.setMCPServerActive(false);
      this.bridge.clearAllPendingRequests();
      if (this.bridge instanceof ProxyBridgeService) {
        this.bridge.stop();
      }
      await stdioHandle.close().catch(() => {});
      await primaryApp?.cleanup().catch(() => {});
      if (httpHandle) httpHandle.close();
      await this.tools.dispose();
      process.exit(0);
    };

    // Once the MCP client has gone, the port owner keeps its broker while
    // Studio, Carbon or HTTP clients use it, and exits once it is unused or a
    // new MCP server asks for the port.
    const lifetimeInterval = setInterval(() => {
      if (bridgeMode !== 'primary') return;
      const decision = lifetime.evaluate();
      if (decision === 'exit-idle') void shutdown(`broker unused for ${lifetime.idleExitMs} ms after its MCP client disconnected`);
      else if (decision === 'exit-yield') void shutdown(`handing port ${boundPort} to a new MCP server`);
    }, Math.min(1000, Math.max(50, Math.floor(lifetime.idleExitMs / 4) || 1000)));

    const onStdioClosed = () => {
      if (shuttingDown || lifetime.detached) return;
      if (bridgeMode !== 'primary' || lifetime.idleExitMs === 0) {
        void shutdown('MCP client disconnected');
        return;
      }
      lifetime.detach();
      void stdioHandle.close().catch(() => {});
      // The client's stderr is going away with it.
      logToFile(path.join(tmpdir(), `robloxstudio-mcp-broker-${boundPort}.log`));
      console.error(
        `MCP client disconnected; keeping the Studio broker on port ${boundPort} while Studio, Carbon or HTTP clients ` +
        `use it. It exits after ${lifetime.idleExitMs} ms unused, or when a new MCP server takes the port.`,
      );
    };

    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGHUP', () => void shutdown('SIGHUP'));

    process.stdin.on('end', onStdioClosed);
    process.stdin.on('close', onStdioClosed);
  }

  /**
   * Binds the Studio port. When it is taken by a broker whose MCP client has
   * gone, asks that broker to hand it over and waits for it to do so. A broker
   * with work in progress refuses; the caller proxies and asks again later.
   */
  private async bindPrimaryPort(
    app: RobloxStudioHttpApp,
    host: string,
    port: number,
    ownerUrl: string,
    authToken: string | undefined,
    reportBusyOwner: boolean,
  ): Promise<{ server: http.Server; port: number }> {
    try {
      return await listenWithRetry(app, host, port, 1);
    } catch (error) {
      const reply = await requestBrokerYield(ownerUrl, authToken);
      if (reply?.yielding === false && reply.reason === 'busy' && reportBusyOwner) {
        console.error(
          `Port ${port} is held by a Studio broker whose MCP client has gone, but it is busy (${reply.busy.join(', ')}); ` +
          'forwarding to it until it is idle, then taking the port over',
        );
      }
      if (!reply?.yielding) throw error;
      console.error(`Port ${port} is held by a Studio broker whose MCP client has gone; taking the port over`);
      const deadline = Date.now() + reply.drainMs + YIELD_BIND_SLACK_MS;
      for (;;) {
        await delay(YIELD_BIND_RETRY_MS);
        try {
          return await listenWithRetry(app, host, port, 1);
        } catch (retryError) {
          if (Date.now() >= deadline) throw retryError;
        }
      }
    }
  }

  /** Never throws: a failed install must not cost this process the port it owns. */
  private async installStudioPlugin(): Promise<void> {
    if (!this.config.installStudioPlugin) return;
    try {
      await this.config.installStudioPlugin();
    } catch (err) {
      console.error(`[install-plugin] Auto-install skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Sends console output to `file` from now on, replacing what was there. */
function logToFile(file: string): void {
  const write = (...args: unknown[]) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${format(...args)}\n`);
    } catch {
      // Logging must never end the broker.
    }
  };
  try {
    writeFileSync(file, '');
  } catch {
    return;
  }
  console.error = write;
  console.warn = write;
  console.log = write;
  console.info = write;
}
