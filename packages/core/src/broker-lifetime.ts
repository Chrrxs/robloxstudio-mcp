/**
 * Lifetime of the Studio broker (the HTTP bridge on the Studio port) once the
 * stdio MCP client that started it goes away.
 *
 * MCP hosts such as omp stop an idle stdio server by closing its stdin, but
 * Carbon, the studio-mcp CLI and running playtests reach the broker over HTTP
 * and never show up as MCP traffic to that host. The port owner therefore
 * outlives its stdio client while anything still uses it, exits once it has
 * been unused for `idleExitMs`, and hands the port to any MCP server that
 * still has a client (see `requestYield`).
 */

/** Default for ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS. */
export const DEFAULT_BROKER_IDLE_EXIT_MS = 10 * 60_000;
/** Longest a detached broker that agreed to hand over the port waits for in-flight work. */
export const DEFAULT_BROKER_YIELD_DRAIN_MS = 10_000;
/** Request path a new MCP server uses to take the port from a detached broker. */
export const BROKER_YIELD_PATH = '/broker/yield';

export interface BrokerUsage {
  /** Studio plugin peers registered with this broker. */
  studioPeers: number;
  /** Of those, playtest server and client peers. */
  playtestPeers: number;
  /** Bridge requests still waiting on Studio. */
  pendingBridgeRequests: number;
  /** Tool calls still running, including ones that answered "pending". */
  runningToolJobs: number;
  /** Studio launches whose authorize/complete handles only this process holds. */
  retainedLaunches: number;
}

/** Work that makes a detached broker refuse to hand its port over. */
export type BrokerWork = 'http_requests' | 'studio_requests' | 'tool_jobs' | 'playtest' | 'studio_launch';

export type BrokerYieldReply =
  | { yielding: true; drainMs: number }
  | { yielding: false; reason: 'mcp_client_attached' }
  | { yielding: false; reason: 'busy'; busy: BrokerWork[] };

export interface BrokerDescription {
  pid: number;
  mcpClient: 'attached' | 'detached';
  detachedAt?: number;
  idleExitMs: number;
  yielding: boolean;
}

/** What `createHttpServer` needs from the broker's lifetime. */
export interface BrokerControl {
  /** Marks a client request as started; call the returned function when it ends. */
  beginClientRequest(): () => void;
  requestYield(): BrokerYieldReply;
  describe(): BrokerDescription;
}

export type BrokerDecision = 'stay' | 'exit-idle' | 'exit-yield';

export interface BrokerLifetimeOptions {
  idleExitMs: number;
  /** Reads what the broker is doing right now. */
  usage: () => BrokerUsage;
  drainMs?: number;
  now?: () => number;
  pid?: number;
}

/** Parses ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS; 0 means "exit with the MCP client". */
export function brokerIdleExitMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_BROKER_IDLE_EXIT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(
      `Ignoring ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS=${raw}: expected a whole number of milliseconds (0 exits with the MCP client).`,
    );
    return DEFAULT_BROKER_IDLE_EXIT_MS;
  }
  return value;
}

export class BrokerLifetime implements BrokerControl {
  readonly idleExitMs: number;
  readonly drainMs: number;
  private readonly now: () => number;
  private readonly usage: () => BrokerUsage;
  private readonly pid: number;
  private detachedAt?: number;
  private yieldRequestedAt?: number;
  private inFlightClientRequests = 0;
  // The last moment anything used the broker. Starts "long ago": a broker
  // nobody used exits as soon as its MCP client goes away.
  private lastUsedAt = Number.NEGATIVE_INFINITY;

  constructor(options: BrokerLifetimeOptions) {
    this.idleExitMs = options.idleExitMs;
    this.drainMs = options.drainMs ?? DEFAULT_BROKER_YIELD_DRAIN_MS;
    this.now = options.now ?? Date.now;
    this.usage = options.usage;
    this.pid = options.pid ?? process.pid;
  }

  get detached(): boolean {
    return this.detachedAt !== undefined;
  }

  beginClientRequest(): () => void {
    this.inFlightClientRequests++;
    this.lastUsedAt = this.now();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.inFlightClientRequests--;
      this.lastUsedAt = this.now();
    };
  }

  /** The stdio MCP client went away; from now on `evaluate` may end the broker. */
  detach(): void {
    this.detachedAt ??= this.now();
  }

  /**
   * A new MCP server asks for the port. Only a detached broker with no work in
   * progress agrees; the asker proxies meanwhile and asks again later, so the
   * port changes hands only while nothing would be cut short.
   */
  requestYield(): BrokerYieldReply {
    if (!this.detached) return { yielding: false, reason: 'mcp_client_attached' };
    if (this.yieldRequestedAt === undefined) {
      const busy = this.workInProgress(this.usage());
      if (busy.length > 0) return { yielding: false, reason: 'busy', busy };
      this.yieldRequestedAt = this.now();
    }
    return { yielding: true, drainMs: Math.max(0, this.yieldRequestedAt + this.drainMs - this.now()) };
  }

  /** Records current usage and says whether a detached broker should exit now. */
  evaluate(): BrokerDecision {
    const now = this.now();
    const usage = this.usage();
    if (usage.studioPeers > 0 || this.workInProgress(usage).length > 0) this.lastUsedAt = now;
    if (!this.detached) return 'stay';
    if (this.yieldRequestedAt !== undefined) {
      // Requests that arrived after it agreed get a short drain, no more.
      const draining = this.inFlightClientRequests > 0 || usage.pendingBridgeRequests > 0;
      return !draining || now - this.yieldRequestedAt >= this.drainMs ? 'exit-yield' : 'stay';
    }
    return now - this.lastUsedAt >= this.idleExitMs ? 'exit-idle' : 'stay';
  }

  private workInProgress(usage: BrokerUsage): BrokerWork[] {
    const work: BrokerWork[] = [];
    if (this.inFlightClientRequests > 0) work.push('http_requests');
    if (usage.pendingBridgeRequests > 0) work.push('studio_requests');
    if (usage.runningToolJobs > 0) work.push('tool_jobs');
    if (usage.playtestPeers > 0) work.push('playtest');
    if (usage.retainedLaunches > 0) work.push('studio_launch');
    return work;
  }

  describe(): BrokerDescription {
    return {
      pid: this.pid,
      mcpClient: this.detached ? 'detached' : 'attached',
      ...(this.detachedAt !== undefined ? { detachedAt: this.detachedAt } : {}),
      idleExitMs: this.idleExitMs,
      yielding: this.yieldRequestedAt !== undefined,
    };
  }
}

/**
 * Asks the broker that owns `baseUrl` to hand its port over. Resolves undefined
 * when the owner does not answer or predates this protocol.
 */
export async function requestBrokerYield(
  baseUrl: string,
  authToken: string | undefined,
  timeoutMs = 2_000,
): Promise<BrokerYieldReply | undefined> {
  try {
    const response = await fetch(`${baseUrl}${BROKER_YIELD_PATH}`, {
      method: 'POST',
      headers: authToken ? { 'X-MCP-Auth': authToken } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null || !('yielding' in body)) return undefined;
    if (body.yielding === true && 'drainMs' in body && typeof body.drainMs === 'number') {
      return { yielding: true, drainMs: body.drainMs };
    }
    if (body.yielding !== false) return undefined;
    if ('reason' in body && body.reason === 'busy') {
      const busy = 'busy' in body && Array.isArray(body.busy)
        ? body.busy.filter((work): work is BrokerWork => typeof work === 'string')
        : [];
      return { yielding: false, reason: 'busy', busy };
    }
    return { yielding: false, reason: 'mcp_client_attached' };
  } catch {
    return undefined;
  }
}
