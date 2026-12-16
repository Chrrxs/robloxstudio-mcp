import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync, realpathSync } from 'fs';
import * as path from 'path';

// Every Studio on a host (or in one Wine prefix) signs in with one stored OAuth
// credential. Roblox rotates it whenever a Studio refreshes its access token,
// which any Studio process does once the shared token nears expiry, including a
// local test server in its first second: the token response carries a
// replacement and the previous credential is revoked. Studio serializes that
// refresh across processes with the named mutexes below and stores the
// replacement before releasing them.
//
// A Studio terminated inside that window takes the only valid credential with
// it. The next Studio to start is refused ("Token has been revoked"), signs the
// shared web session out, and every running Studio loses authentication. So a
// Studio process is stopped only while these mutexes are held here: a refresh in
// flight finishes first, and none starts until the process has exited.

/** Studio's cross-process locks around refreshing and storing the credential, in the order they are taken. */
export const STUDIO_CREDENTIAL_LOCKS = [
  'www.roblox.com-RefreshingAccessTokenMutex-Studio',
  'www.roblox.com-oauth2RefreshToken-Studio',
] as const;

/** Bound how long a caller waits; a timeout is not proof that a refresh has finished. */
export const MAX_CREDENTIAL_LOCK_WAIT_MS = 30_000;

/** The Windows helper that takes the locks inside a Wine prefix, built from native/studio-credential-lock.c. */
export const CREDENTIAL_LOCK_HELPER_NAME = 'studio-credential-lock.exe';
/** Checked before every run, so only the reproducibly built helper ever executes. */
export const CREDENTIAL_LOCK_HELPER_SHA256 = '9cb96726c29e707fac928dd4caf82b14213b3a94a4b9a3122bce861917f5b801';

const LOCK_NAME = /^[A-Za-z0-9._-]+$/u;
// The helper exits on its own after holding this long, so a caller that dies
// mid-stop never leaves every Studio unable to refresh.
const HELPER_HOLD_LIMIT_MS = 60_000;
// Starting a Wine process can take seconds under x86 emulation on ARM64 hosts.
const HELPER_START_ALLOWANCE_MS = 30_000;

/** How long a stop with `timeoutMs` left waits for Studio's locks. */
export function credentialLockWaitMs(timeoutMs: number): number {
  return Math.max(0, Math.min(MAX_CREDENTIAL_LOCK_WAIT_MS, Math.floor(timeoutMs / 2)));
}

function checkedLocks(locks: readonly string[]): readonly string[] {
  for (const name of locks) {
    if (!LOCK_NAME.test(name)) throw new Error(`Invalid Studio credential lock name: ${name}`);
  }
  return locks;
}

/**
 * PowerShell defining `Invoke-StudioCredentialGuard`: takes each lock in order,
 * runs `-Stop` while holding them, and releases them afterwards, also when
 * `-Stop` exits the script. A lock abandoned by a terminated holder counts as
 * taken. A timeout or acquisition error refuses the stop with code 4.
 * `-Stop` must wait for what it stops to exit.
 */
export function powershellCredentialGuardFunction(): string {
  return [
    'function Invoke-StudioCredentialGuard([string[]]$Locks, [int]$WaitMilliseconds, [scriptblock]$Stop) {',
    "$ErrorActionPreference = 'Stop'",
    '$studioCredentialHeld = New-Object System.Collections.Generic.List[System.Threading.Mutex]',
    '$studioCredentialClock = [Diagnostics.Stopwatch]::StartNew()',
    'try {',
    'try {',
    'foreach ($studioCredentialName in $Locks) {',
    '$studioCredentialLock = New-Object System.Threading.Mutex($false, $studioCredentialName)',
    '$studioCredentialWait = [int][Math]::Max([long]0, $WaitMilliseconds - $studioCredentialClock.ElapsedMilliseconds)',
    'try { $studioCredentialTaken = $studioCredentialLock.WaitOne($studioCredentialWait) } catch [System.Threading.AbandonedMutexException] { $studioCredentialTaken = $true }',
    'if ($studioCredentialTaken) { $studioCredentialHeld.Add($studioCredentialLock); continue }',
    '$studioCredentialLock.Dispose()',
    'throw "Timed out after $WaitMilliseconds ms waiting for $studioCredentialName."',
    '}',
    '} catch {',
    '[Console]::Error.WriteLine("Cannot acquire Studio sign-in locks; stopping nothing to protect the credential. $($_.Exception.Message)")',
    'exit 4',
    '}',
    '& $Stop',
    '} finally {',
    'for ($studioCredentialIndex = $studioCredentialHeld.Count - 1; $studioCredentialIndex -ge 0; $studioCredentialIndex--) {',
    '$studioCredentialHeld[$studioCredentialIndex].ReleaseMutex()',
    '$studioCredentialHeld[$studioCredentialIndex].Dispose()',
    '}',
    '}',
    '}',
  ].join('\n');
}

export interface PowershellCredentialGuardOptions {
  waitMs: number;
  /** Windows stops cannot bypass a pending refresh. */
  stopAnyway: false;
  locks?: readonly string[];
}

/** PowerShell running `stop` under `Invoke-StudioCredentialGuard`; the function must be defined earlier in the script. */
export function powershellCredentialGuardCall(stop: string, options: PowershellCredentialGuardOptions): string {
  const locks = checkedLocks(options.locks ?? STUDIO_CREDENTIAL_LOCKS).map((name) => `'${name}'`).join(', ');
  if (!locks || options.stopAnyway !== false) throw new Error('Cannot bypass Studio credential locks.');
  if (!Number.isFinite(options.waitMs)) throw new Error('Invalid Studio credential lock wait.');
  const waitMs = Math.max(0, Math.min(MAX_CREDENTIAL_LOCK_WAIT_MS, Math.floor(options.waitMs)));
  return `Invoke-StudioCredentialGuard -Locks @(${locks}) -WaitMilliseconds ${waitMs} -Stop {\n${stop}\n}`;
}

/** A complete guarded stop: the guard function followed by its call around `stop`. */
export function withPowershellCredentialGuard(stop: string, options: PowershellCredentialGuardOptions): string {
  return `${powershellCredentialGuardFunction()}\n${powershellCredentialGuardCall(stop, options)}`;
}

function resolveEntrypointDir(): string | undefined {
  const entrypoint = process.argv[1];
  if (!entrypoint) return undefined;
  try {
    return path.dirname(realpathSync(entrypoint));
  } catch {
    return path.dirname(path.resolve(entrypoint));
  }
}

/** The bundled helper, wherever this build ships its assets. */
export function resolveCredentialLockHelperPath(): string | undefined {
  const entrypointDir = resolveEntrypointDir();
  const candidates = [
    ...(entrypointDir ? [
      path.join(entrypointDir, 'assets', CREDENTIAL_LOCK_HELPER_NAME),
      path.join(entrypointDir, '..', 'assets', CREDENTIAL_LOCK_HELPER_NAME),
    ] : []),
    path.join(process.cwd(), 'packages', 'core', 'assets', CREDENTIAL_LOCK_HELPER_NAME),
    path.join(process.cwd(), 'packages', 'robloxstudio-mcp', 'dist', 'assets', CREDENTIAL_LOCK_HELPER_NAME),
    path.join(process.cwd(), 'assets', CREDENTIAL_LOCK_HELPER_NAME),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

/** Wine settings that select Studio's prefix and wineserver, read from the running Studio. */
const WINE_PREFIX_VARIABLES = ['WINEPREFIX', 'WINESERVER'];

export function wineEnvironmentOf(pid: number, procRoot = '/proc'): Record<string, string> | undefined {
  let content: string;
  try {
    content = readFileSync(`${procRoot}/${pid}/environ`, 'utf8');
  } catch {
    // Locks in the broker's own prefix would not protect this Studio.
    return undefined;
  }
  const environment: Record<string, string> = {};
  for (const entry of content.split('\0')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    const name = entry.slice(0, separator);
    if (WINE_PREFIX_VARIABLES.includes(name)) environment[name] = entry.slice(separator + 1);
  }
  return environment;
}

export interface WineCredentialLockOptions {
  /** The configured Wine launcher, invoked as `<launcher> <exe> <args...>`. */
  launcher: string;
  /** Environment for the launcher; it must select Studio's Wine prefix. */
  env: NodeJS.ProcessEnv;
  waitMs: number;
  helperPath?: string;
  locks?: readonly string[];
  /** Overrides the allowance for starting the helper under Wine. */
  startAllowanceMs?: number;
}

export type WineCredentialLockHold =
  | { status: 'held'; release: () => Promise<void> }
  | { status: 'timeout' }
  | { status: 'unavailable'; reason: string };

let verifiedHelper: string | undefined;

function verifyHelper(helperPath: string): void {
  if (verifiedHelper === helperPath) return;
  const digest = createHash('sha256').update(readFileSync(helperPath)).digest('hex');
  if (digest !== CREDENTIAL_LOCK_HELPER_SHA256) {
    throw new Error(`${helperPath} is not the reproducibly built credential lock helper (sha256 ${digest}).`);
  }
  verifiedHelper = helperPath;
}

/**
 * Takes Studio's credential locks inside a Wine prefix by running the helper
 * through the Wine launcher, and holds them until `release()`.
 */
export async function holdWineCredentialLocks(options: WineCredentialLockOptions): Promise<WineCredentialLockHold> {
  const helperPath = options.helperPath ?? resolveCredentialLockHelperPath();
  if (helperPath === undefined) return { status: 'unavailable', reason: `${CREDENTIAL_LOCK_HELPER_NAME} is not bundled with this build` };
  try {
    verifyHelper(helperPath);
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
  const locks = checkedLocks(options.locks ?? STUDIO_CREDENTIAL_LOCKS);
  const waitMs = Math.max(0, Math.floor(options.waitMs));
  const helper = spawn(options.launcher, [helperPath, String(waitMs), String(HELPER_HOLD_LIMIT_MS), ...locks], {
    env: options.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const { promise: exited, resolve: markExited } = Promise.withResolvers<number | null>();
  helper.once('exit', (code) => markExited(code));
  helper.stdin.on('error', () => undefined);

  const { promise: answered, resolve: answer } = Promise.withResolvers<WineCredentialLockHold>();
  let output = '';
  helper.stdout.setEncoding('utf8');
  helper.stdout.on('data', (chunk: string) => {
    output += chunk;
    // A launcher may print its own lines before it execs Wine; only the helper's answer counts.
    const lines = output.split('\n').slice(0, -1).map((line) => line.trim());
    const reply = lines.find((line) => line === 'held' || line === 'timeout' || line === 'error');
    if (reply === undefined) return;
    if (reply === 'held') {
      answer({
        status: 'held',
        release: async () => {
          helper.stdin.end('\n');
          const { promise: timedOut, resolve: markTimedOut } = Promise.withResolvers<void>();
          const timer = setTimeout(markTimedOut, 10_000);
          try {
            await Promise.race([exited, timedOut]);
          } finally {
            clearTimeout(timer);
          }
          if (helper.exitCode === null) helper.kill('SIGKILL');
        },
      });
    } else if (reply === 'timeout') {
      answer({ status: 'timeout' });
    } else {
      answer({ status: 'unavailable', reason: 'the credential lock helper could not open a lock' });
    }
  });
  helper.once('error', (error) => answer({ status: 'unavailable', reason: error.message }));
  void exited.then((code) => answer({ status: 'unavailable', reason: `the credential lock helper exited with code ${code}` }));
  const allowance = setTimeout(
    () => answer({ status: 'unavailable', reason: 'the credential lock helper did not start in time' }),
    waitMs + (options.startAllowanceMs ?? HELPER_START_ALLOWANCE_MS),
  );
  const result = await answered;
  clearTimeout(allowance);
  if (result.status !== 'held' && helper.exitCode === null) helper.kill('SIGKILL');
  return result;
}

/** A requested stop must not override a refresh, including inside a Wine prefix. */
export async function withWineCredentialLocks<T>(options: WineCredentialLockOptions, stop: () => Promise<T>): Promise<T> {
  const hold = await holdWineCredentialLocks(options);
  if (hold.status === 'timeout') {
    throw new Error(`Studio held its sign-in lock for ${options.waitMs} ms; refusing to stop during a possible credential refresh.`);
  }
  if (hold.status === 'unavailable') {
    throw new Error(`Could not take Studio's sign-in locks (${hold.reason}); refusing to stop.`);
  }
  try {
    return await stop();
  } finally {
    await hold.release();
  }
}
