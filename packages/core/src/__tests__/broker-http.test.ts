import request from 'supertest';
import { createHttpServer } from '../http-server.js';
import { BridgeService } from '../bridge-service.js';
import { RobloxStudioTools } from '../tools/index.js';
import { BrokerLifetime } from '../broker-lifetime.js';
import type { BrokerUsage } from '../broker-lifetime.js';

const TOKEN = 'broker-http-token';
const UNUSED: BrokerUsage = { studioPeers: 0, pendingBridgeRequests: 0, runningToolJobs: 0 };

describe('broker lifetime over HTTP', () => {
  let bridge: BridgeService;
  let tools: RobloxStudioTools;
  let clock: { now: number };
  let lifetime: BrokerLifetime;

  beforeEach(() => {
    bridge = new BridgeService();
    tools = new RobloxStudioTools(bridge);
    clock = { now: 50_000 };
    lifetime = new BrokerLifetime({ idleExitMs: 1_000, now: () => clock.now, pid: 7 });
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
      expect(lifetime.evaluate(UNUSED)).toBe('exit-idle');

      await request(app).get('/health').expect(200);
      clock.now += 999;
      expect(lifetime.evaluate(UNUSED)).toBe('stay');
      await request(app).get('/topology').set('X-MCP-Auth', TOKEN).expect(200);
      clock.now += 999;
      expect(lifetime.evaluate(UNUSED)).toBe('stay');
      clock.now += 1;
      expect(lifetime.evaluate(UNUSED)).toBe('exit-idle');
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
      expect(lifetime.evaluate(UNUSED)).toBe('exit-yield');
    } finally {
      await app.cleanup();
    }
  });
});
