#!/usr/bin/env node
// The Studio broker must outlive its stdio MCP client. MCP hosts such as omp
// stop an idle server by closing its stdin, killing it a second later and then
// SIGKILLing its process group, while Carbon, the studio-mcp CLI and running
// playtests still reach the broker over HTTP. The port owner keeps serving
// while it is used, exits once it has been unused for
// ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS, and hands the port to a new MCP server.
//
// BROKER_TEST_ENTRY selects another build's dist/index.js (it must sit below
// the repository so it resolves dependencies). No Studio is launched.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.resolve(process.env.BROKER_TEST_ENTRY ?? path.join(repoRoot, 'packages/robloxstudio-mcp/dist/index.js'));
const tempParent = path.join(repoRoot, 'tmp');
mkdirSync(tempParent, { recursive: true });
const fixtureRoot = mkdtempSync(path.join(tempParent, 'broker-lifetime-'));
const IDLE_EXIT_MS = 4_000;
const WAIT_MS = 20_000;
const posix = process.platform !== 'win32';
const token = randomUUID();
const spawned = [];
const brokerPids = new Set();
const usedPorts = [];

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  usedPorts.push(port);
  return port;
}

function startServer(port, label, extraEnv = {}) {
  const env = {
    ...process.env,
    ROBLOX_STUDIO_PORT: String(port),
    ROBLOX_STUDIO_AUTH_TOKEN: token,
    ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS: String(IDLE_EXIT_MS),
    ...extraEnv,
  };
  delete env.ROBLOX_STUDIO_NO_AUTH;
  delete env.ROBLOX_STUDIO_REQUIRE_PRIMARY;
  // Like omp, give the server its own process group so the host can kill it.
  const child = spawn(process.execPath, [entry], {
    cwd: fixtureRoot, env, detached: posix, stdio: ['pipe', 'ignore', 'pipe'],
  });
  spawned.push(child);
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stderr.on('error', () => {});
  child.stdin.on('error', () => {});
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return {
    child,
    exited,
    stderr: () => stderr,
    async waitForLog(pattern) {
      const deadline = Date.now() + WAIT_MS;
      while (!pattern.test(stderr)) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited before ${pattern}:\n${stderr}`);
        if (Date.now() > deadline) throw new Error(`${label} timed out waiting for ${pattern}:\n${stderr}`);
        await delay(50);
      }
    },
  };
}

// omp's stdio shutdown: close stdin, SIGTERM after 1s, SIGKILL after 2s, then
// SIGKILL the process group once the process has exited.
async function closeLikeMcpHost(server) {
  const { child } = server;
  child.stdin.end();
  const term = setTimeout(() => child.kill('SIGTERM'), 1_000);
  const kill = setTimeout(() => child.kill('SIGKILL'), 2_000);
  await server.exited;
  clearTimeout(term);
  clearTimeout(kill);
  if (posix) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
  }
}

async function health(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

async function callLifecycle(port) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp/manage_instance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MCP-Auth': token },
    body: JSON.stringify({ action: 'status', launch_id: 'broker-lifetime-test' }),
    signal: AbortSignal.timeout(5_000),
  });
  return response.status;
}

/** A TCP probe: unlike an HTTP request, it does not count as broker use. */
function portAccepts(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check, what, timeoutMs = WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

/** Starts a server, uses its broker like Carbon and the CLI, and returns the broker's pid. */
async function attachClient(port, server) {
  await server.waitForLog(/running on stdio/);
  const before = await health(port);
  assert.equal(before?.status, 'ok', 'the server owns the port');
  assert.equal(await callLifecycle(port), 200, 'the lifecycle endpoint answers');
  const pid = before.broker?.pid ?? server.child.pid;
  brokerPids.add(pid);
  return pid;
}

try {
  if (!posix) {
    // Windows runs no stdio relay: the server still exits with its MCP client.
    const port = await freePort();
    const server = startServer(port, 'server');
    await attachClient(port, server);
    server.child.stdin.end();
    await Promise.race([server.exited, delay(5_000).then(() => assert.fail('the server outlived its MCP client'))]);
    await waitFor(async () => !(await portAccepts(port)), 'the port to be freed', 3_000);
    console.log('Windows: the server exits with its MCP client (no stdio relay)');
  } else {
    await posixScenarios();
  }
} finally {
  for (const child of spawned) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  for (const pid of brokerPids) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const port of usedPorts) rmSync(path.join(tmpdir(), `robloxstudio-mcp-broker-${port}.log`), { force: true });
  assert.equal(path.dirname(fixtureRoot), tempParent);
  rmSync(fixtureRoot, { recursive: true, force: true });
}

async function posixScenarios() {
  {
    // 1. The MCP client goes away while a client uses the broker.
    const port = await freePort();
    const server = startServer(port, 'server');
    const pid = await attachClient(port, server);
    await closeLikeMcpHost(server);
    await delay(500);
    const after = await health(port);
    assert.equal(after?.status, 'ok', `port ${port} still serves /health after the MCP client went away`);
    assert.equal(after.broker?.mcpClient, 'detached', '/health says the MCP client has gone');
    assert.equal(after.broker?.pid, pid, 'the same broker still owns the port');
    assert.equal(await callLifecycle(port), 200, 'the lifecycle endpoint still answers');
    console.log(`broker outlives its MCP client: port ${port} still served by pid ${pid}`);

    // 2. It stays while used, then exits once unused for the idle window.
    for (let i = 0; i < 3; i++) {
      await delay(IDLE_EXIT_MS / 2);
      assert.equal(await callLifecycle(port), 200, 'a broker in use keeps serving past its idle window');
    }
    const lastUse = Date.now();
    await delay(IDLE_EXIT_MS / 2);
    assert.equal(alive(pid), true, 'the broker does not exit before its idle window');
    await waitFor(async () => !alive(pid) && !(await portAccepts(port)), 'the unused broker to exit', IDLE_EXIT_MS + 5_000);
    const unusedFor = Date.now() - lastUse;
    assert.ok(unusedFor >= IDLE_EXIT_MS, `exited after ${unusedFor} ms unused`);
    console.log(`unused broker exited ${unusedFor} ms after its last client request (idle window ${IDLE_EXIT_MS} ms)`);
  }

  {
    // 3. A broker nobody used exits with its MCP client.
    const port = await freePort();
    const server = startServer(port, 'unused server');
    await server.waitForLog(/running on stdio/);
    await closeLikeMcpHost(server);
    await waitFor(async () => !(await portAccepts(port)), 'an unused broker to free its port', 3_000);
    console.log('unused broker exits with its MCP client');
  }

  {
    // 4. A new MCP server takes the port from a detached broker.
    const port = await freePort();
    const old = startServer(port, 'old server');
    const oldPid = await attachClient(port, old);
    await closeLikeMcpHost(old);
    assert.equal((await health(port))?.broker?.mcpClient, 'detached');
    const next = startServer(port, 'new server');
    await next.waitForLog(/running on stdio/);
    assert.match(next.stderr(), /taking the port over/, 'the new server asks the detached broker for the port');
    assert.match(next.stderr(), /primary mode/, 'the new server owns the port');
    await waitFor(async () => !alive(oldPid), 'the detached broker to hand over the port');
    const owner = await health(port);
    assert.equal(owner?.broker?.mcpClient, 'attached');
    assert.notEqual(owner.broker.pid, oldPid);
    brokerPids.add(owner.broker.pid);
    console.log(`new MCP server took port ${port} from detached broker ${oldPid}`);

    // 5. A broker with an MCP client keeps the port; a second server proxies.
    const second = startServer(port, 'second server');
    await second.waitForLog(/running on stdio/);
    assert.match(second.stderr(), /entering proxy mode/, 'an attached owner keeps its port');
    assert.equal((await health(port))?.broker?.pid, owner.broker.pid);
    await closeLikeMcpHost(second);

    // 6. SIGTERM still shuts the server down, through the stdio relay.
    next.child.kill('SIGTERM');
    const { code } = await next.exited;
    assert.equal(code, 0, `SIGTERM exits cleanly:\n${next.stderr()}`);
    await waitFor(async () => !alive(owner.broker.pid) && !(await portAccepts(port)), 'SIGTERM to free the port', 5_000);
    console.log('SIGTERM shuts an attached server down');
  }

  {
    // 7. A detached broker with work in flight keeps the port: the new server
    // forwards to it, and takes the port once that work is done.
    const port = await freePort();
    const old = startServer(port, 'busy server');
    const oldPid = await attachClient(port, old);
    await closeLikeMcpHost(old);
    const slow = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/mcp/manage_instance',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '64', 'X-MCP-Auth': token },
    });
    const answered = new Promise((resolve, reject) => {
      slow.once('response', (response) => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
      slow.once('error', reject);
    });
    const head = '{"action":"status",';
    slow.write(head);
    await delay(300);
    const next = startServer(port, 'waiting server', { ROBLOX_STUDIO_PROXY_PROMOTION_INTERVAL_MS: '200' });
    await next.waitForLog(/running on stdio/);
    assert.match(next.stderr(), /busy \(http_requests\)/, 'the busy broker refuses the port');
    assert.match(next.stderr(), /entering proxy mode/, 'the new server forwards to the busy broker');
    await delay(1_500);
    assert.equal(alive(oldPid), true, 'the busy broker keeps running');
    assert.equal((await health(port))?.broker?.pid, oldPid, 'the busy broker keeps the port');
    slow.end('"launch_id":"broker-lifetime-test"}'.padEnd(64 - head.length, ' '));
    assert.equal(await answered, 200, 'the in-flight request completes');
    await next.waitForLog(/Promoted from proxy to primary/);
    await waitFor(async () => !alive(oldPid), 'the idle broker to hand over the port');
    const owner = await health(port);
    assert.equal(owner?.broker?.mcpClient, 'attached');
    brokerPids.add(owner.broker.pid);
    next.child.kill('SIGTERM');
    await next.exited;
    console.log('a busy detached broker keeps the port until its work is done, then hands it over');
  }

  {
    // 8. SIGTERM ends a detached broker at once.
    const port = await freePort();
    const server = startServer(port, 'detached server');
    const pid = await attachClient(port, server);
    await closeLikeMcpHost(server);
    assert.equal((await health(port))?.broker?.mcpClient, 'detached');
    process.kill(pid, 'SIGTERM');
    await waitFor(async () => !alive(pid) && !(await portAccepts(port)), 'SIGTERM to end the detached broker', 5_000);
    console.log('SIGTERM shuts a detached broker down');
  }
}
