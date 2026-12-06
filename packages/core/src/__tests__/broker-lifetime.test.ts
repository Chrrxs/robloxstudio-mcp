import { BrokerLifetime, brokerIdleExitMsFromEnv, DEFAULT_BROKER_IDLE_EXIT_MS } from '../broker-lifetime.js';
import type { BrokerUsage } from '../broker-lifetime.js';

const UNUSED: BrokerUsage = { studioPeers: 0, pendingBridgeRequests: 0, runningToolJobs: 0 };

function lifetimeAt(idleExitMs = 1_000, drainMs = 500) {
  const clock = { now: 10_000 };
  const lifetime = new BrokerLifetime({ idleExitMs, drainMs, now: () => clock.now, pid: 42 });
  return { clock, lifetime };
}

describe('BrokerLifetime', () => {
  test('never ends a broker whose MCP client is attached', () => {
    const { clock, lifetime } = lifetimeAt();
    clock.now += 60_000;
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    expect(lifetime.requestYield()).toEqual({ yielding: false, reason: 'mcp_client_attached' });
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    expect(lifetime.describe()).toEqual({ pid: 42, mcpClient: 'attached', idleExitMs: 1_000, yielding: false });
  });

  test('a broker nobody used exits as soon as its MCP client goes', () => {
    const { lifetime } = lifetimeAt();
    lifetime.detach();
    expect(lifetime.evaluate(UNUSED)).toBe('exit-idle');
  });

  test('exits once unused for the idle window after the last client request', () => {
    const { clock, lifetime } = lifetimeAt();
    lifetime.beginClientRequest()();
    lifetime.detach();
    clock.now += 999;
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    lifetime.beginClientRequest()();
    clock.now += 999;
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    clock.now += 1;
    expect(lifetime.evaluate(UNUSED)).toBe('exit-idle');
  });

  test('an in-flight request keeps the broker past its idle window', () => {
    const { clock, lifetime } = lifetimeAt();
    lifetime.detach();
    const finish = lifetime.beginClientRequest();
    clock.now += 5_000;
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    finish();
    finish();
    clock.now += 999;
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    clock.now += 1;
    expect(lifetime.evaluate(UNUSED)).toBe('exit-idle');
  });

  test.each([
    ['a connected Studio', { studioPeers: 1 }],
    ['a pending Studio request', { pendingBridgeRequests: 1 }],
    ['a running tool job', { runningToolJobs: 1 }],
  ])('%s keeps the broker, which exits once that has been gone for the idle window', (_name, held) => {
    const { clock, lifetime } = lifetimeAt();
    lifetime.detach();
    clock.now += 60_000;
    expect(lifetime.evaluate({ ...UNUSED, ...held })).toBe('stay');
    clock.now += 999;
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    clock.now += 1;
    expect(lifetime.evaluate(UNUSED)).toBe('exit-idle');
  });

  test('use while the MCP client was attached counts toward the idle window', () => {
    const { clock, lifetime } = lifetimeAt();
    expect(lifetime.evaluate({ ...UNUSED, studioPeers: 1 })).toBe('stay');
    clock.now += 400;
    lifetime.detach();
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    clock.now += 600;
    expect(lifetime.evaluate(UNUSED)).toBe('exit-idle');
  });

  test('a detached broker hands the port over at once when idle', () => {
    const { lifetime } = lifetimeAt();
    lifetime.detach();
    expect(lifetime.evaluate({ ...UNUSED, studioPeers: 3 })).toBe('stay');
    expect(lifetime.requestYield()).toEqual({ yielding: true, drainMs: 500 });
    expect(lifetime.describe()).toMatchObject({ mcpClient: 'detached', detachedAt: 10_000, yielding: true });
    // Studio reconnects to the new owner; connected peers do not delay the handover.
    expect(lifetime.evaluate({ ...UNUSED, studioPeers: 3 })).toBe('exit-yield');
  });

  test('a yielding broker drains in-flight work for at most drainMs', () => {
    const { clock, lifetime } = lifetimeAt();
    lifetime.detach();
    const finish = lifetime.beginClientRequest();
    lifetime.requestYield();
    expect(lifetime.evaluate(UNUSED)).toBe('stay');
    clock.now += 200;
    expect(lifetime.requestYield()).toEqual({ yielding: true, drainMs: 300 });
    finish();
    expect(lifetime.evaluate(UNUSED)).toBe('exit-yield');

    const other = lifetimeAt();
    other.lifetime.detach();
    other.lifetime.requestYield();
    expect(other.lifetime.evaluate({ ...UNUSED, pendingBridgeRequests: 1 })).toBe('stay');
    other.clock.now += 500;
    expect(other.lifetime.evaluate({ ...UNUSED, pendingBridgeRequests: 1 })).toBe('exit-yield');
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
