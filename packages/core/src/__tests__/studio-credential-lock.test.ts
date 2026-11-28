import { spawn, spawnSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CREDENTIAL_LOCK_HELPER_NAME,
  CREDENTIAL_LOCK_HELPER_SHA256,
  holdWineCredentialLocks,
  STUDIO_CREDENTIAL_LOCKS,
  withPowershellCredentialGuard,
} from '../studio-credential-lock.js';
import { buildWindowsStudioStartScript, buildWindowsStudioStopManyScript, buildWindowsStudioStopScript } from '../studio-instance-manager.js';

const helperPath = path.join(process.cwd(), 'assets', CREDENTIAL_LOCK_HELPER_NAME);
// Windows interop runs the helper and PowerShell against the host's real mutexes.
const wslTest = process.env.WSL_DISTRO_NAME ? test : test.skip;

function testLock(): string {
  return `rsmcp-test-credential-lock-${randomUUID()}`;
}

function powershell(script: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
}

/** A PowerShell process holding `lock` until it is killed or `seconds` pass. */
async function holdLock(lock: string, seconds: number): Promise<ReturnType<typeof spawn>> {
  const holder = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `$lock = New-Object System.Threading.Mutex($false, '${lock}'); $null = $lock.WaitOne(); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Seconds ${seconds}; $lock.ReleaseMutex()`,
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  holder.stdout!.setEncoding('utf8');
  holder.stdout!.on('data', (chunk: string) => { if (chunk.includes('held')) resolve(); });
  holder.once('exit', () => reject(new Error('the lock holder exited early')));
  await promise;
  return holder;
}

/** Whether `lock` is free now; an abandoned lock reads as "abandoned". */
function probe(lock: string): string {
  return powershell(
    `$lock = New-Object System.Threading.Mutex($false, '${lock}'); ` +
    `try { [Console]::Out.WriteLine($lock.WaitOne(0)) } catch [System.Threading.AbandonedMutexException] { [Console]::Out.WriteLine('abandoned') }`,
  ).stdout;
}

describe('Studio credential lock', () => {
  test('the bundled helper is the reproducibly built one', () => {
    expect(createHash('sha256').update(readFileSync(helperPath)).digest('hex')).toBe(CREDENTIAL_LOCK_HELPER_SHA256);
  });

  test('Windows stops take both sign-in locks before killing and release them only after exit', () => {
    for (const script of [
      buildWindowsStudioStopScript(4242, '133700123456'),
      buildWindowsStudioStopManyScript([{ pid: 4242, startedAt: '133700123456' }]),
    ]) {
      const call = script.indexOf('Invoke-StudioCredentialGuard -Locks');
      expect(call).toBeGreaterThan(0);
      for (const name of STUDIO_CREDENTIAL_LOCKS) expect(script.indexOf(name)).toBeGreaterThan(call);
      const kill = script.indexOf('$studio.Kill()', script.indexOf('function Stop-ExactStudio') + 1);
      expect(script.slice(call)).toContain('-StopAnyway $true');
      expect(script.slice(call)).toContain('WaitForExit()');
      expect(kill).toBeGreaterThan(-1);
    }
  });

  test('a launch aborted after Studio resumed holds the locks; one aborted while suspended does not', () => {
    const script = buildWindowsStudioStartScript('C:\\Studio\\RobloxStudioBeta.exe', [], undefined, undefined, undefined);
    const resumed = script.slice(script.indexOf('$launch.Resume()'), script.indexOf('} elseif ($command -eq "MCP_STUDIO_LAUNCH_ABORT")'));
    expect(resumed).toMatch(/Invoke-StudioCredentialGuard -Locks[^\n]*\n\$launch\.Abort\(\)/u);
    const suspended = script.slice(script.indexOf('} elseif ($command -eq "MCP_STUDIO_LAUNCH_ABORT")'));
    expect(suspended.split('\n')[0]).toContain('{ $launch.Abort(); $accepted = $true }');
    expect(script.slice(script.indexOf('} finally {'))).toContain('if ($resumed) { Invoke-StudioCredentialGuard');
  });

  wslTest('the PowerShell guard waits for a Studio holding a lock, then stops', async () => {
    const lock = testLock();
    const holder = await holdLock(lock, 3);
    const started = Date.now();
    const result = powershell(withPowershellCredentialGuard("[Console]::Out.WriteLine('stopped')", {
      waitMs: 20000, stopAnyway: false, locks: [testLock(), lock],
    }));
    const elapsed = Date.now() - started;
    holder.kill();
    expect(result).toMatchObject({ status: 0, stdout: 'stopped' });
    expect(elapsed).toBeGreaterThanOrEqual(1500);
  });

  wslTest('the PowerShell guard refuses or proceeds past a stuck holder, and releases on exit', async () => {
    const lock = testLock();
    const holder = await holdLock(lock, 30);
    try {
      expect(powershell(withPowershellCredentialGuard("[Console]::Out.WriteLine('stopped')", {
        waitMs: 300, stopAnyway: false, locks: [lock],
      }))).toMatchObject({ status: 4, stdout: '' });
      expect(powershell(withPowershellCredentialGuard("[Console]::Out.WriteLine('stopped')", {
        waitMs: 300, stopAnyway: true, locks: [lock],
      }))).toMatchObject({ status: 0, stdout: 'stopped' });
    } finally {
      holder.kill();
    }
    const exiting = testLock();
    expect(powershell(withPowershellCredentialGuard('exit 3', { waitMs: 1000, stopAnyway: false, locks: [exiting] })).status).toBe(3);
    expect(probe(exiting)).toBe('True');
  });

  wslTest('the guarded stop script ends the exact process and waits for it', async () => {
    const victim = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '$self = Get-Process -Id $PID; [Console]::Out.WriteLine("$PID $($self.StartTime.ToUniversalTime().ToFileTimeUtc())"); [Console]::Out.Flush(); Start-Sleep -Seconds 60',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise((resolve) => victim.once('exit', resolve));
    const { promise: identity, resolve } = Promise.withResolvers<string>();
    victim.stdout!.setEncoding('utf8');
    victim.stdout!.once('data', (chunk: string) => resolve(chunk.trim()));
    const [pid, startedAt] = (await identity).split(' ');
    try {
      expect(powershell(buildWindowsStudioStopScript(Number(pid), startedAt)).status).toBe(0);
      await exited;
    } finally {
      victim.kill();
    }
  });

  wslTest('every generated script parses as PowerShell', () => {
    for (const script of [
      buildWindowsStudioStopScript(4242, '133700123456'),
      buildWindowsStudioStopManyScript([{ pid: 4242, startedAt: '133700123456' }, { pid: 4343, startedAt: '133700123457' }]),
      buildWindowsStudioStartScript('C:\\Studio\\RobloxStudioBeta.exe', ['--task', 'EditFile'], undefined, undefined, undefined),
    ]) {
      const encoded = Buffer.from(script, 'utf8').toString('base64');
      const result = powershell(
        `$errors = $null; $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); ` +
        '$null = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$errors); ' +
        '$errors | ForEach-Object { [Console]::Out.WriteLine($_.Message) }',
      );
      expect(result).toMatchObject({ status: 0, stdout: '' });
    }
  });

  describe('through a Wine-style launcher', () => {
    let fixture: string;

    // Stands in for `exec wine "$exe"`: Windows interop runs the helper directly,
    // after the kind of chatter a real launcher may print first.
    function launcher(): string {
      const file = path.join(fixture, 'launcher.sh');
      writeFileSync(file, '#!/bin/sh\necho "preparing prefix $WINEPREFIX"\nexe="$1"; shift\nexec "$exe" "$@"\n');
      chmodSync(file, 0o755);
      return file;
    }

    beforeEach(() => {
      fixture = mkdtempSync(path.join(os.tmpdir(), 'rsmcp-credential-lock-'));
    });

    afterEach(() => {
      rmSync(fixture, { recursive: true, force: true });
    });

    wslTest('holds the locks from after a holder releases them until release()', async () => {
      const lock = testLock();
      const holder = await holdLock(lock, 2);
      const started = Date.now();
      const hold = await holdWineCredentialLocks({
        launcher: launcher(), env: process.env, waitMs: 20000, helperPath, locks: [lock, testLock()],
      });
      expect(hold.status).toBe('held');
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
      expect(probe(lock)).toBe('False');
      if (hold.status === 'held') await hold.release();
      expect(probe(lock)).toBe('True');
      holder.kill();
    });

    wslTest('reports a lock that stays held', async () => {
      const lock = testLock();
      const holder = await holdLock(lock, 30);
      try {
        await expect(holdWineCredentialLocks({
          launcher: launcher(), env: process.env, waitMs: 300, helperPath, locks: [lock],
        })).resolves.toEqual({ status: 'timeout' });
      } finally {
        holder.kill();
      }
    });

    test('refuses to run anything but the reproducibly built helper', async () => {
      const impostor = path.join(fixture, CREDENTIAL_LOCK_HELPER_NAME);
      writeFileSync(impostor, 'not the helper');
      await expect(holdWineCredentialLocks({
        launcher: '/bin/true', env: process.env, waitMs: 100, helperPath: impostor,
      })).resolves.toMatchObject({ status: 'unavailable', reason: expect.stringContaining('reproducibly built') });
    });
  });
});
