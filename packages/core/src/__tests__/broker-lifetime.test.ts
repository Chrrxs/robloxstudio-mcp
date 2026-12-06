import { BrokerLifetime, brokerIdleExitMsFromEnv, DEFAULT_BROKER_IDLE_EXIT_MS } from '../broker-lifetime.js';
import type { BrokerUsage } from '../broker-lifetime.js';

const UNUSED: BrokerUsage = {
  studioPeers: 0, playtestPeers: 0, pendingBridgeRequests: 0, runningToolJobs: 0, retainedLaunches: 0,
};

function lifetimeAt(idleExitMs = 1_000, drainMs = 500) {
  const clock = { now: 10_000 };
  const state = { usage: { ...UNUSED } };
  const lifetime = new BrokerLifetime({ idleExitMs, drainMs, now: () => clock.now, usage: () => state.usage, pid: 42 });
  const use = (usage: Partial<BrokerUsage>) => { state.usage = { ...UNUSED, ...usage }; };
  return { clock, lifetime, use };
}

describe('BrokerLifetime', () => {
  test('never ends a broker whose MCP client is attached', () => {
    const { clock, lifetime } = lifetimeAt();
    clock.now += 60_000;
    expect(lifetime.evaluate()).toBe('stay');
    expect(lifetime.requestYield()).toEqual({ yielding: false, reason: 'mcp_client_attached' });
    expect(lifetime.evaluate()).toBe('stay');
    expect(lifetime.describe()).toEqual({ pid: 42, mcpClient: 'attached', idleExitMs: 1_000, yielding: false });
  });

  test('a broker nobody used exits as soon as its MCP client goes', () => {
    const { lifetime } = lifetimeAt();
    lifetime.detach();
    expect(lifetime.evaluate()).toBe('exit-idle');
  });

  test('exits once unused for the idle window after the last client request', () => {
    const { clock, lifetime } = lifetimeAt();
    lifetime.beginClientRequest()();
    lifetime.detach();
    clock.now += 999;
    expect(lifetime.evaluate()).toBe('stay');
    lifetime.beginClientRequest()();
    clock.now += 999;
    expect(lifetime.evaluate()).toBe('stay');
    clock.now += 1;
    expect(lifetime.evaluate()).toBe('exit-idle');
  });

  test('an in-flight request keeps the broker past its idle window', () => {
    const { clock, lifetime } = lifetimeAt();
    lifetime.detach();
    const finish = lifetime.beginClientRequest();
    clock.now += 5_000;
    expect(lifetime.evaluate()).toBe('stay');
    finish();
    finish();
    clock.now += 999;
    expect(lifetime.evaluate()).toBe('stay');
    clock.now += 1;
    expect(lifetime.evaluate()).toBe('exit-idle');
  });

  test.each([
    ['a connected Studio', { studioPeers: 1 }],
    ['a running playtest', { studioPeers: 2, playtestPeers: 1 }],
    ['a pending Studio request', { pendingBridgeRequests: 1 }],
    ['a running tool job', { runningToolJobs: 1 }],
    ['a retained Studio launch', { retainedLaunches: 1 }],
  ])('%s keeps the broker, which exits once that has been gone for the idle window', (_name, held) => {
    const { clock, lifetime, use } = lifetimeAt();
    lifetime.detach();
    clock.now += 60_000;
    use(held);
    expect(lifetime.evaluate()).toBe('stay');
    use({});
    clock.now += 999;
    expect(lifetime.evaluate()).toBe('stay');
    clock.now += 1;
    expect(lifetime.evaluate()).toBe('exit-idle');
  });

  test('use while the MCP client was attached counts toward the idle window', () => {
    const { clock, lifetime, use } = lifetimeAt();
    use({ studioPeers: 1 });
    expect(lifetime.evaluate()).toBe('stay');
    use({});
    clock.now += 400;
    lifetime.detach();
    expect(lifetime.evaluate()).toBe('stay');
    clock.now += 600;
    expect(lifetime.evaluate()).toBe('exit-idle');
  });

  test('an idle detached broker hands the port over at once, connected Studios included', () => {
    const { lifetime, use } = lifetimeAt();
    lifetime.detach();
    use({ studioPeers: 3 });
    expect(lifetime.evaluate()).toBe('stay');
    expect(lifetime.requestYield()).toEqual({ yielding: true, drainMs: 500 });
    expect(lifetime.describe()).toMatchObject({ mcpClient: 'detached', detachedAt: 10_000, yielding: true });
    // Studio reconnects to the new owner on its own.
    expect(lifetime.evaluate()).toBe('exit-yield');
  });

  test.each([
    ['a running tool job', { runningToolJobs: 1 }, ['tool_jobs']],
    ['a pending Studio request', { pendingBridgeRequests: 2 }, ['studio_requests']],
    ['a running playtest', { studioPeers: 2, playtestPeers: 1 }, ['playtest']],
    ['a retained Studio launch', { retainedLaunches: 1 }, ['studio_launch']],
  ])('a detached broker with %s refuses the port, then yields once it is done', (_name, held, busy) => {
    const { clock, lifetime, use } = lifetimeAt();
    lifetime.detach();
    use(held);
    expect(lifetime.requestYield()).toEqual({ yielding: false, reason: 'busy', busy });
    clock.now += 60_000;
    expect(lifetime.evaluate()).toBe('stay');
    expect(lifetime.describe().yielding).toBe(false);
    use({});
    expect(lifetime.requestYield()).toEqual({ yielding: true, drainMs: 500 });
    expect(lifetime.evaluate()).toBe('exit-yield');
  });

  test('a detached broker with a long in-flight request refuses the port until it ends', () => {
    const { clock, lifetime } = lifetimeAt();
    lifetime.detach();
    const finish = lifetime.beginClientRequest();
    expect(lifetime.requestYield()).toEqual({ yielding: false, reason: 'busy', busy: ['http_requests'] });
    clock.now += 200_000;
    expect(lifetime.requestYield()).toEqual({ yielding: false, reason: 'busy', busy: ['http_requests'] });
    expect(lifetime.evaluate()).toBe('stay');
    finish();
    expect(lifetime.requestYield()).toEqual({ yielding: true, drainMs: 500 });
    expect(lifetime.evaluate()).toBe('exit-yield');
  });

  test('requests that arrive after it agreed get at most drainMs', () => {
    const { clock, lifetime, use } = lifetimeAt();
    lifetime.detach();
    expect(lifetime.requestYield()).toEqual({ yielding: true, drainMs: 500 });
    const finish = lifetime.beginClientRequest();
    expect(lifetime.evaluate()).toBe('stay');
    clock.now += 200;
    // Once agreed, the answer stays yes; only the remaining drain shrinks.
    use({ runningToolJobs: 1 });
    expect(lifetime.requestYield()).toEqual({ yielding: true, drainMs: 300 });
    finish();
    expect(lifetime.evaluate()).toBe('exit-yield');

    const other = lifetimeAt();
    other.lifetime.detach();
    other.lifetime.requestYield();
    other.use({ pendingBridgeRequests: 1 });
    expect(other.lifetime.evaluate()).toBe('stay');
    other.clock.now += 500;
    expect(other.lifetime.evaluate()).toBe('exit-yield');
  });
});

describe('brokerIdleExitMsFromEnv', () => {
  test('defaults, accepts whole milliseconds including 0, and ignores anything else', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(brokerIdleExitMsFromEnv({})).toBe(DEFAULT_BROKER_IDLE_EXIT_MS);
      expect(brokerIdleExitMsFromEnv({ ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS: ' 0 ' })).toBe(0);
      expect(brokerIdleExitMsFromEnv({ ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS: '1500' })).toBe(1500);
      expect(brokerIdleExitMsFromEnv({ ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS: '-1' })).toBe(DEFAULT_BROKER_IDLE_EXIT_MS);
      expect(brokerIdleExitMsFromEnv({ ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS: '5m' })).toBe(DEFAULT_BROKER_IDLE_EXIT_MS);
      expect(errorSpy).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
