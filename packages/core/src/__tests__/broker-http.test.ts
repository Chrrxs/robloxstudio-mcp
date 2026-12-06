import request from 'supertest';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createHttpServer, listenWithRetry } from '../http-server.js';
import { BridgeService } from '../bridge-service.js';
import { RobloxStudioTools } from '../tools/index.js';
import { BrokerLifetime } from '../broker-lifetime.js';
import type { BrokerUsage } from '../broker-lifetime.js';

const TOKEN = 'broker-http-token';

describe('broker lifetime over HTTP', () => {
  let bridge: BridgeService;
  let tools: RobloxStudioTools;
  let clock: { now: number };
  let lifetime: BrokerLifetime;

  beforeEach(() => {
    bridge = new BridgeService();
    tools = new RobloxStudioTools(bridge);
    clock = { now: 50_000 };
    lifetime = new BrokerLifetime({
      idleExitMs: 1_000,
      now: () => clock.now,
      pid: 7,
      usage: (): BrokerUsage => ({
        studioPeers: bridge.getPeers().length,
        playtestPeers: 0,
        pendingBridgeRequests: bridge.getPendingRequestCount(),
        runningToolJobs: tools.runningToolJobCount(),
        retainedLaunches: tools.retainedLaunchCount(),
      }),
    });
  });

  afterEach(() => {
    bridge.clearAllPendingRequests();
  });

  test('client requests keep a detached broker; plugin housekeeping and bad tokens do not', async () => {
    const app = createHttpServer(tools, bridge, undefined, undefined, { authToken: TOKEN }, lifetime);
    try {
      lifetime.detach();
      await request(app).post('/ready').send({}).expect(400);
      await request(app).post('/disconnect').send({}).expect(200);
      await request(app).get('/topology').expect(401);
      expect(lifetime.evaluate()).toBe('exit-idle');

      await request(app).get('/health').expect(200);
      clock.now += 999;
      expect(lifetime.evaluate()).toBe('stay');
      await request(app).get('/topology').set('X-MCP-Auth', TOKEN).expect(200);
      clock.now += 999;
      expect(lifetime.evaluate()).toBe('stay');
      clock.now += 1;
      expect(lifetime.evaluate()).toBe('exit-idle');
    } finally {
      await app.cleanup();
    }
  });

  test('/health describes the broker', async () => {
    const app = createHttpServer(tools, bridge, undefined, undefined, { authToken: TOKEN }, lifetime);
    try {
      const attached = await request(app).get('/health').expect(200);
      expect(attached.body.broker).toEqual({ pid: 7, mcpClient: 'attached', idleExitMs: 1_000, yielding: false });
      lifetime.detach();
      const detached = await request(app).get('/health').expect(200);
      expect(detached.body.broker).toEqual({
        pid: 7, mcpClient: 'detached', detachedAt: 50_000, idleExitMs: 1_000, yielding: false,
      });
    } finally {
      await app.cleanup();
    }
  });

  test('only an authenticated caller can take the port, and only from a detached broker', async () => {
    const app = createHttpServer(tools, bridge, undefined, undefined, { authToken: TOKEN }, lifetime);
    try {
      await request(app).post('/broker/yield').expect(401);
      await request(app).post('/broker/yield').set('X-MCP-Auth', TOKEN).expect(200, {
        yielding: false, reason: 'mcp_client_attached',
      });
      lifetime.detach();
      await request(app).post('/broker/yield').set('X-MCP-Auth', 'wrong').expect(401);
      expect(lifetime.describe().yielding).toBe(false);
      await request(app).post('/broker/yield').set('X-MCP-Auth', TOKEN).expect(200, { yielding: true, drainMs: 10_000 });
      expect(lifetime.evaluate()).toBe('exit-yield');
    } finally {
      await app.cleanup();
    }
  });

  test('a detached broker refuses the port while a client request is in flight, then yields', async () => {
    const app = createHttpServer(tools, bridge, undefined, undefined, { authToken: TOKEN }, lifetime);
    const { server } = await listenWithRetry(app, '127.0.0.1', 0, 1);
    const { port } = server.address() as AddressInfo;
    try {
      lifetime.detach();
      // A lifecycle call whose body is still arriving: in flight from its headers on.
      const slow = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/mcp/manage_instance',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '64', 'X-MCP-Auth': TOKEN },
      });
      const answered = new Promise<number>((resolve, reject) => {
        slow.once('response', (response) => { response.resume(); response.once('end', () => resolve(response.statusCode ?? 0)); });
        slow.once('error', reject);
      });
      // The app's own listener runs first, so the request counts once this fires.
      const received = once(server, 'request');
      slow.write('{"action":"status",');
      await received;
      const ask = async () => (await request(app).post('/broker/yield').set('X-MCP-Auth', TOKEN).expect(200)).body;
      expect(await ask()).toEqual({ yielding: false, reason: 'busy', busy: ['http_requests'] });
      expect(lifetime.evaluate()).toBe('stay');
      slow.end('"launch_id":"broker-http-test"}'.padEnd(64 - '{"action":"status",'.length, ' '));
      expect(await answered).toBe(200);
      expect(await ask()).toEqual({ yielding: true, drainMs: 10_000 });
      expect(lifetime.evaluate()).toBe('exit-yield');
    } finally {
      server.closeAllConnections();
      server.close();
      await app.cleanup();
    }
  });
});
