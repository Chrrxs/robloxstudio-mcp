import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BridgeService } from '../bridge-service.js';
import { ManagedInstanceRegistry } from '../managed-instance-registry.js';
import { RobloxStudioTools } from '../tools/index.js';
import { StudioInstanceManager } from '../studio-instance-manager.js';
import type { StudioProcessAdapter, StudioProcessInfo } from '../studio-instance-manager.js';

const STUDIO: StudioProcessInfo = {
  Id: 7700,
  Name: 'RobloxStudioBeta',
  Path: 'C:\\Roblox\\RobloxStudioBeta.exe',
  MainWindowTitle: '',
  StartTimeUtcFileTime: '133700123457',
};

function parseToolText(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text);
}

// The broker refreshes owned records from a process snapshot taken before it
// walks them, so a launch registered while that snapshot was in flight is
// observed against a process table from before it existed.
describe('managed Studio launch observation', () => {
  let registryDir: string;
  let processes: StudioProcessInfo[];
  let registry: ManagedInstanceRegistry;
  let adapter: StudioProcessAdapter;
  let manager: StudioInstanceManager;
  let bridge: BridgeService;
  let tools: RobloxStudioTools;

  beforeEach(() => {
    registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-launch-observation-'));
    processes = [];
    registry = new ManagedInstanceRegistry(registryDir);
    adapter = {
      currentBootId: () => 'launch-observation-boot',
      resolveStudioExe: () => STUDIO.Path!,
      spawnStudio: () => {
        processes = [STUDIO];
        return {
          pid: STUDIO.Id,
          nativePid: STUDIO.Id,
          nativeStartedAt: STUDIO.StartTimeUtcFileTime,
          unref() {},
          authorize() {},
          release() {},
          abort() { processes = []; },
        };
      },
      listStudioProcesses: () => processes,
      stopProcess: () => { processes = []; },
    };
    manager = new StudioInstanceManager({ registry, processAdapter: adapter });
    bridge = new BridgeService();
    tools = new RobloxStudioTools(bridge);
    Object.defineProperty(tools, 'instanceManager', { value: manager });
  });

  afterEach(async () => {
    await tools.dispose();
    jest.restoreAllMocks();
    fs.rmSync(registryDir, { recursive: true, force: true });
  });

  async function authorizedLaunch() {
    const record = await manager.launch({
      source: 'local_file', localPlaceFile: path.join(registryDir, 'carbon-serve.rbxl'), requireProcessIdentity: true,
    });
    await manager.authorizeByLaunchId(record.recordId!);
    return record;
  }

  test('a slow proxy attaching the edit peer cannot undo a completed Carbon handoff', async () => {
    const proxy = new StudioInstanceManager({ registryDir, processAdapter: adapter });
    const record = await authorizedLaunch();
    const [snapshot] = await proxy.pendingLaunches();
    expect(snapshot.processAuthorizationState).toBe('authorized');

    // Both brokers saw the same registration. The proxy's process lookup
    // finishes only after the port owner has answered Carbon's complete.
    const instanceId = 'instance:vuq-ab4';
    for (const name of ['other-a', 'other-b', 'other-c', 'carbon-serve']) {
      expect(bridge.registerPeer({
        peerId: name, transportPeerId: name, role: 'edit', placeName: `${name}.rbxl`,
        instanceId: name === 'carbon-serve' ? instanceId : `instance:${name}`,
      }).ok).toBe(true);
    }
    const status = () => tools.manageInstance({ action: 'status', launch_id: record.recordId });
    expect(parseToolText(await status())).toMatchObject({ instance_id: instanceId, connected: true });
    await manager.completeByLaunchId(record.recordId!);
    await proxy.attachInstanceId(snapshot, instanceId);
    expect(await registry.findAnyByRecordId(record.recordId!)).toMatchObject({
      instanceId, state: 'connected', processAuthorizationState: 'released',
    });
    expect(await proxy.get(instanceId)).toMatchObject({ processAuthorizationState: 'released' });

    // The next ordinary sweep used to stop this exact Studio as an orphan.
    expect(parseToolText(await status())).toMatchObject({
      instance_id: instanceId, process_running: true, process_ownership_released: true, connected: true,
    });
    expect(processes).toEqual([STUDIO]);
    expect(parseToolText(await tools.getConnectedInstances()).instances).toHaveLength(4);
    expect(bridge.resolveTarget({ instance_id: instanceId })).toMatchObject({ ok: true, targetPeerId: 'carbon-serve' });

    await manager.close(record);
    bridge.unregisterPeer('carbon-serve');
    await expect(tools.soloPlaytest('start', 'play', undefined, instanceId)).rejects.toMatchObject({
      routingError: { code: 'unrecognized_instance_id', message: expect.stringContaining('manage_instance action=status') },
    });
    expect(parseToolText(await status())).toMatchObject({ process_running: false, connected: false });
    expect(bridge.getPendingRequestCount()).toBe(0);
  });

  test('a sweep with a pre-completion snapshot rechecks ownership before stopping Studio', async () => {
    const record = await authorizedLaunch();
    const beforeRelease = await registry.listOpenUnchecked();
    await manager.completeByLaunchId(record.recordId!);
    jest.spyOn(registry, 'listOpenUnchecked').mockResolvedValueOnce(beforeRelease);
    await manager.list();
    expect(processes).toEqual([STUDIO]);
    await manager.close(record);
  });

  test('an ownership release guards the launch until its registry write finishes', async () => {
    const record = await authorizedLaunch();
    const other = new StudioInstanceManager({ registryDir, processAdapter: adapter });
    const write = registry.upsert.bind(registry);
    const before = manager.retainedLaunchCount();
    jest.spyOn(registry, 'upsert').mockImplementationOnce(async (update) => {
      expect(update.processAuthorizationState).toBe('released');
      expect(manager.retainedLaunchCount()).toBe(before);
      await other.list();
      expect(processes).toEqual([STUDIO]);
      return write(update);
    });
    await manager.completeByLaunchId(record.recordId!);
    expect(manager.retainedLaunchCount()).toBe(before - 1);
    await manager.close(record);
  });

  test.each([
    { label: 'did not list the new process yet', earlierProcesses: [] },
    {
      label: 'listed an earlier process that held the same PID',
      earlierProcesses: [{ ...STUDIO, StartTimeUtcFileTime: '133700000001' }],
    },
  ])('a snapshot taken before the launch that $label leaves the launch running and authorizable', async ({ earlierProcesses }) => {
    const launched = parseToolText(await tools.manageInstance({
      action: 'launch',
      source: 'local_file',
      local_place_file: path.join(registryDir, 'launch-observation.rbxl'),
      require_process_identity: true,
    }));
    const launchId = launched.launch_id;
    if (typeof launchId !== 'string') throw new Error('launch_id was not returned');
    const record = manager.peekByLaunchId(launchId)!;

    await manager.refresh(record, { status: 'ok', observedAt: record.launchedAt - 1, processes: earlierProcesses });

    expect(record).toMatchObject({ state: 'launching', processObservationStatus: 'running', consecutiveConfirmedMisses: 0 });
    expect(record.closedAt).toBeUndefined();
    const authorized = parseToolText(await tools.manageInstance({ action: 'authorize', launch_id: launchId }));
    expect(authorized).toMatchObject({
      launch_id: launchId,
      state: 'launching',
      pid: STUDIO.Id,
      process_started_at_file_time: STUDIO.StartTimeUtcFileTime,
      process_authorized: true,
      process_running: true,
    });
    await manager.close(record);
  });
});
