import { execFile, execFileSync, spawn } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'fs';
import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { fileTimeToUnixMs, waitForStudioSignInToSettle } from './studio-sign-in.js';
import {
  credentialLockWaitMs,
  powershellCredentialGuardCall,
  powershellCredentialGuardFunction,
  withPowershellCredentialGuard,
} from './studio-credential-lock.js';
import { findPlaytestProcesses, playtestProcessRole, type PlaytestProcess, type StudioProcessNode } from './playtest-processes.js';
import {
  ManagedInstanceRegistry,
  type ManagedProcessObservation,
  type ManagedInstanceLifecycleState,
  type ManagedInstanceRegistryRecord,
  type RegistrySweepOptions,
} from './managed-instance-registry.js';
import {
  getStudioPlatformCapabilities,
  type StudioHostPlatform,
  type StudioPlatformCapabilities,
  type StudioProcessIdentityLauncher,
} from './studio-platform.js';
import {
  killOrphanedWineLaunchGate,
  listWineStudioProcesses,
  spawnWineStudio,
  stopWineStudio,
  readWineProcessStartTime,
  toWineWindowsPath,
} from './studio-wine.js';

export type StudioLaunchSource = 'baseplate' | 'local_file' | 'published_place' | 'place_revision';

export interface StudioProcessEnvironmentPatch {
  set?: Record<string, string>;
  remove?: string[];
}

export interface StudioLaunchOptions {
  source: StudioLaunchSource;
  localPlaceFile?: string;
  placeId?: number;
  universeId?: number;
  placeVersion?: number;
  connectionTimeoutMs?: number;
  studioExecutable?: string;
  processEnvironment?: StudioProcessEnvironmentPatch;
  studioWorkingDirectory?: string;
  requireProcessIdentity?: boolean;
}

export type StudioLaunchState = ManagedInstanceLifecycleState;

export interface ManagedStudioInstance {
  recordId?: string;
  source: StudioLaunchSource;
  instanceId?: string;
  nativeProcessId?: number;
  nativeProcessStartedAt?: string;
  spawnPid?: number;
  exe: string;
  args: string[];
  placeId?: number;
  universeId?: number;
  placeVersion?: number;
  localPlaceFile?: string;
  studioWorkingDirectory?: string;
  launchedAt: number;
  connectionDeadlineAt?: number;
  state: StudioLaunchState;
  connectedAt?: number;
  failedAt?: number;
  exitedAt?: number;
  exitCode?: number;
  failureReason?: string;
  closedAt?: number;
  ownerPid?: number;
  bootId?: string;
  deleteLocalPlaceFileOnClose?: boolean;
  processAuthorizationState?: "pending" | "authorized" | "released";
  processObservationStatus?: "running" | "not_running" | "unknown";
  lastProcessObservationAt?: number;
  lastSuccessfulProcessObservationAt?: number;
  lastProcessObservationError?: string;
  consecutiveConfirmedMisses?: number;
  firstConfirmedMissAt?: number;
}

export interface StudioProcessInfo {
  Id: number;
  Name?: string;
  Path?: string;
  MainWindowTitle?: string;
  CommandLine?: string;
  StartTimeUtcFileTime?: string;
}

export type StudioProcessSnapshot =
  | { status: 'ok'; observedAt: number; processes: StudioProcessInfo[] }
  | { status: 'error'; observedAt: number; error: string };

/** Studio processes with their parents and command lines; `unavailable` where the host cannot report them. */
export type StudioProcessTreeSnapshot =
  | { status: 'ok'; observedAt: number; processes: StudioProcessNode[] }
  | { status: 'unavailable'; reason: string }
  | { status: 'error'; observedAt: number; error: string };

/** The test windows of one edit Studio, or why they cannot be listed. */
export type PlaytestProcessListing =
  | { status: 'ok'; editProcessId: number; processes: PlaytestProcess[] }
  | { status: 'unavailable'; reason: string }
  /** Windows could be listed here, but this attempt failed: nothing is known. */
  | { status: 'error'; error: string };

export interface PlaytestProcessCloseResult {
  closed: PlaytestProcess[];
  /** Still running at the deadline, or not verifiable. */
  remaining: PlaytestProcess[];
  error?: string;
}

const BASEPLATE_TEMP_DIR = path.join(os.tmpdir(), 'robloxstudio-mcp-baseplates');
const BASEPLATE_TEMP_NAME = /^Baseplate-\d+-\d+\.rbxl$/;
const BASEPLATE_TEMPLATE_NAME = 'Baseplate.rbxl';
// Leave time for the launcher to finish a guarded abort within the broker's 10 s budget.
const LAUNCH_ABORT_LOCK_WAIT_MS = 5000;

export interface ConnectedStudioInstance {
  instanceId: string;
  role: string;
  placeId: number;
  placeName: string;
  dataModelName: string;
}

type StudioChildProcess = {
  pid?: number;
  nativePid?: number;
  nativeStartedAt?: string;
  unref: () => void;
  authorize?: () => unknown | Promise<unknown>;
  release?: () => unknown | Promise<unknown>;
  abort?: () => unknown | Promise<unknown>;
  onExit?: (listener: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
  onError?: (listener: (error: Error) => void) => void;
};

type StudioLaunchControl = {
  authorize: () => unknown | Promise<unknown>;
  release: () => unknown | Promise<unknown>;
  abort: () => unknown | Promise<unknown>;
};

// null keeps the orphan/idle guard during the final registry write, without
// offering the already released handle to a concurrent close.
const retainedLaunchControls = new Map<string, StudioLaunchControl | null>();

export interface StudioProcessAdapter {
  observeStudioProcesses?: () => StudioProcessSnapshot | Promise<StudioProcessSnapshot>;
  observeStudioProcessTree?: () => StudioProcessTreeSnapshot | Promise<StudioProcessTreeSnapshot>;
  listStudioProcesses?: () => StudioProcessInfo[] | Promise<StudioProcessInfo[]>;
  stopProcess?: (processId: number, startedAt?: string) => unknown | Promise<unknown>;
  resolveStudioExe?: () => string | Promise<string>;
  spawnStudio?: (exe: string, args: string[], options: Parameters<typeof spawn>[2]) => StudioChildProcess | Promise<StudioChildProcess>;
  currentBootId?: () => string | Promise<string>;
}

export interface StudioInstanceManagerOptions {
  registryDir?: string;
  registry?: ManagedInstanceRegistry;
  processAdapter?: StudioProcessAdapter;
  platformCapabilities?: StudioPlatformCapabilities;
  windowsStudioLauncher?: (
    exe: string,
    args: string[],
    processEnvironment?: StudioProcessEnvironmentPatch,
    studioWorkingDirectory?: string,
  ) => StudioChildProcess | Promise<StudioChildProcess>;
  confirmedExitMisses?: number;
  confirmedExitGraceMs?: number;
  snapshotCacheMs?: number;
  launchCompletionTimeoutMs?: number;
  closeTimeoutMs?: number;
  /**
   * Wait before terminating a Studio (identified by its creation FILETIME)
   * so an in-progress automatic sign-in can persist its rotated credential.
   * Defaults to reading the account's Studio logs on Windows/WSL.
   */
  settleSignIn?: (processStartedAtFileTime: string) => Promise<unknown>;
}

export type StudioLifecycleLauncher =
  | StudioProcessIdentityLauncher
  | 'custom-adapter';

export interface StudioLifecycleCapabilities {
  hostPlatform: StudioHostPlatform;
  windowsInteropAvailable: boolean;
  processIdentity: {
    supported: boolean;
    launcher: StudioLifecycleLauncher;
    reason?: string;
  };
}

export interface StudioLaunchPreDispatchErrorBody {
  error: 'process_identity_unavailable';
  message: string;
  launch_stage: 'pre_spawn';
  process_created: false;
  safe_to_fallback: true;
  launcher: StudioLifecycleLauncher;
  remediation: string;
}

export class StudioLaunchPreDispatchError extends Error {
  readonly code = 'process_identity_unavailable';
  readonly statusCode = 409;
  readonly launchStage = 'pre_spawn';
  readonly processCreated = false;
  readonly safeToFallback = true;

  constructor(readonly capabilities: StudioLifecycleCapabilities) {
    super(
      'require_process_identity is supported only by the identity-retaining Windows launcher or a custom process adapter.',
    );
    this.name = 'StudioLaunchPreDispatchError';
  }

  toResponseBody(): StudioLaunchPreDispatchErrorBody {
    return {
      error: this.code,
      message: this.message,
      launch_stage: this.launchStage,
      process_created: this.processCreated,
      safe_to_fallback: this.safeToFallback,
      launcher: this.capabilities.processIdentity.launcher,
      remediation:
        this.capabilities.processIdentity.reason ??
        'Start the broker through the supported Codex wrapper on Windows or WSL, or configure a custom process adapter.',
    };
  }
}

export type ManagedStudioCloseResult =
  | { status: 'closed'; launchId?: string; instanceId?: string }
  | { status: 'already_closed'; launchId?: string; instanceId?: string }
  | { status: 'not_found'; launchId?: string; instanceId?: string };

class StudioCloseVerificationError extends Error {
  constructor(message: string, readonly observation: ManagedProcessObservation) {
    super(message);
  }
}

async function beforeCloseDeadline<T>(
  operation: () => T | Promise<T>,
  deadline: number,
  processId: number,
): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timeoutError = () => new StudioCloseVerificationError(
    `Timed out verifying Studio process ${processId} termination; process state is unknown.`,
    { status: 'unknown', observedAt: Date.now(), error: 'Close operation deadline exceeded.' },
  );
  if (Date.now() >= deadline) throw timeoutError();
  const timer = setTimeout(() => reject(timeoutError()), deadline - Date.now());
  try {
    return await Promise.race([operation(), promise]);
  } finally {
    clearTimeout(timer);
  }
}

function observePosixProcess(processId: number): ManagedProcessObservation {
  try {
    process.kill(processId, 0);
    return { status: 'running', observedAt: Date.now() };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return { status: 'not_running', observedAt: Date.now(), reason: 'missing' };
    }
    return {
      status: 'unknown', observedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function run(command: string, args: string[], options: Record<string, unknown> = {}): string {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

const execFileAsync = promisify(execFile);

async function runAsync(command: string, args: string[], options: Record<string, unknown> = {}): Promise<string> {
  const result = await execFileAsync(command, args, {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15000,
    killSignal: 'SIGKILL',
    ...options,
  });
  return `${result.stdout}`.trim();
}

export function isWsl(): boolean {
  return getStudioPlatformCapabilities().isWsl;
}

function isWineHost(): boolean {
  return getStudioPlatformCapabilities().processIdentity.launcher === 'wine-retained';
}

function powershell(script: string): string {
  return run('powershell.exe', ['-NoProfile', '-Command', script], {
    cwd: isWsl() && existsSync('/mnt/c/Windows') ? '/mnt/c/Windows' : process.cwd(),
  });
}

async function powershellAsync(script: string, timeoutMs = 15000): Promise<string> {
  return runAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    cwd: isWsl() && existsSync('/mnt/c/Windows') ? '/mnt/c/Windows' : process.cwd(),
    timeout: timeoutMs,
  });
}

function windowsLocalAppData(): string | undefined {
  if (process.platform === 'win32') return process.env.LOCALAPPDATA;
  if (!isWsl()) return undefined;
  try {
    return run('cmd.exe', ['/c', 'echo %LOCALAPPDATA%'], {
      cwd: existsSync('/mnt/c/Windows') ? '/mnt/c/Windows' : process.cwd(),
    });
  } catch {
    return undefined;
  }
}

async function windowsLocalAppDataAsync(): Promise<string | undefined> {
  if (process.platform === 'win32') return process.env.LOCALAPPDATA;
  if (!isWsl()) return undefined;
  try {
    return await runAsync('cmd.exe', ['/c', 'echo %LOCALAPPDATA%'], {
      cwd: existsSync('/mnt/c/Windows') ? '/mnt/c/Windows' : process.cwd(),
    });
  } catch {
    return undefined;
  }
}

function toWslPath(windowsPath: string): string {
  if (!isWsl()) return windowsPath;
  return run('wslpath', ['-u', windowsPath]);
}

async function toWslPathAsync(windowsPath: string): Promise<string> {
  if (!isWsl()) return windowsPath;
  return runAsync('wslpath', ['-u', windowsPath]);
}

function toStudioLaunchArg(arg: string): string {
  if (isWineHost() && path.isAbsolute(arg) && existsSync(arg)) return toWineWindowsPath(arg);
  if (!isWsl() || !path.isAbsolute(arg) || !existsSync(arg)) return arg;
  return run('wslpath', ['-w', arg]);
}

async function toStudioLaunchArgAsync(arg: string): Promise<string> {
  if (isWineHost() && path.isAbsolute(arg) && existsSync(arg)) return toWineWindowsPath(arg);
  if (!isWsl() || !path.isAbsolute(arg) || !existsSync(arg)) return arg;
  return runAsync('wslpath', ['-w', arg]);
}

function powershellStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function parseStudioProcessEnvironmentPatch(value: unknown): StudioProcessEnvironmentPatch | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('process_environment must be an object when provided.');
  }

  const raw = value as Record<string, unknown>;
  const unsupported = Object.keys(raw).filter((key) => key !== 'set' && key !== 'remove');
  if (unsupported.length > 0) {
    throw new Error(`process_environment contains unsupported field(s): ${unsupported.join(', ')}.`);
  }

  let set: Record<string, string> | undefined;
  if (raw.set !== undefined) {
    if (raw.set === null || typeof raw.set !== 'object' || Array.isArray(raw.set)) {
      throw new Error('process_environment.set must be an object mapping names to string values.');
    }
    set = {};
    for (const [name, setting] of Object.entries(raw.set as Record<string, unknown>)) {
      if (!ENVIRONMENT_VARIABLE_NAME.test(name)) {
        throw new Error(`Invalid process environment variable name "${name}".`);
      }
      if (typeof setting !== 'string') {
        throw new Error(`process_environment.set.${name} must be a string.`);
      }
      if (setting.includes('\0')) {
        throw new Error(`process_environment.set.${name} must not contain a null character.`);
      }
      set[name] = setting;
    }
  }

  let remove: string[] | undefined;
  if (raw.remove !== undefined) {
    if (!Array.isArray(raw.remove) || raw.remove.some((name) => typeof name !== 'string')) {
      throw new Error('process_environment.remove must be an array of environment variable names.');
    }
    remove = [...new Set(raw.remove as string[])];
    for (const name of remove) {
      if (!ENVIRONMENT_VARIABLE_NAME.test(name)) {
        throw new Error(`Invalid process environment variable name "${name}".`);
      }
    }
  }

  return { set, remove };
}

export function parseStudioWorkingDirectory(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new Error('studio_working_directory must be a non-empty string without null characters.');
  }
  return value;
}

function patchedProcessEnvironment(patch: StudioProcessEnvironmentPatch): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const name of patch.remove ?? []) delete environment[name];
  for (const [name, value] of Object.entries(patch.set ?? {})) environment[name] = value;
  return environment;
}

function powershellEnvironmentPatchStatements(patch: StudioProcessEnvironmentPatch): string[] {
  const target = '[EnvironmentVariableTarget]::Process';
  return [
    ...(patch.remove ?? []).map((name) =>
      `[Environment]::SetEnvironmentVariable(${powershellStringLiteral(name)}, $null, ${target})`),
    ...Object.entries(patch.set ?? {}).map(([name, value]) =>
      `[Environment]::SetEnvironmentVariable(${powershellStringLiteral(name)}, ${powershellStringLiteral(value)}, ${target})`),
  ];
}

// Implements the quoting rules consumed by CommandLineToArgvW. PowerShell's
// ProcessStartInfo.Arguments is a single command-line string, so paths with
// spaces and trailing backslashes must be escaped before Studio receives them.
export function quoteWindowsCommandLineArg(value: string): string {
  if (value.length > 0 && !/[\s"]/u.test(value)) return value;
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    quoted += '\\'.repeat(backslashes) + char;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

export function parseStudioTestWorkerJobName(name: string | undefined): string | undefined {
  if (name !== undefined && !/^Local\\RsmcpStudioWorker-[a-f0-9]{32}$/u.test(name)) {
    throw new Error('Invalid Studio test worker job name.');
  }
  return name;
}

export function buildWindowsStudioStartScript(
  exe: string,
  args: string[],
  processEnvironment?: StudioProcessEnvironmentPatch,
  studioWorkingDirectory?: string,
  testWorkerJobName: string | undefined = process.env.RSMCP_STUDIO_TEST_WORKER_JOB,
): string {
  const workingDirectory = parseStudioWorkingDirectory(studioWorkingDirectory);
  return buildWindowsStudioStartScriptFromConvertedExe(
    toStudioLaunchArg(exe),
    args,
    processEnvironment,
    workingDirectory ? toStudioLaunchArg(workingDirectory) : undefined,
    testWorkerJobName,
  );
}

function buildWindowsStudioStartScriptFromConvertedExe(
  windowsExe: string,
  args: string[],
  processEnvironment?: StudioProcessEnvironmentPatch,
  windowsWorkingDirectory?: string,
  testWorkerJobName: string | undefined = process.env.RSMCP_STUDIO_TEST_WORKER_JOB,
): string {
  const environmentPatch = parseStudioProcessEnvironmentPatch(processEnvironment);
  parseStudioTestWorkerJobName(testWorkerJobName);
  const commandLine = [windowsExe, ...args].map(quoteWindowsCommandLineArg).join(' ');
  return [
    "$ErrorActionPreference = 'Stop'",
    ...(environmentPatch ? powershellEnvironmentPatchStatements(environmentPatch) : []),
    `Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public sealed class McpSuspendedStudio : IDisposable
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    private const uint RESUME_FAILED = 0xFFFFFFFF;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
    private const int JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
    private const uint WAIT_OBJECT_0 = 0x00000000;
    private const uint WAIT_TIMEOUT = 0x00000102;
    private const uint WAIT_FAILED = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileTime
    {
        public uint Low;
        public uint High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicAccountingInformation
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimitInformation
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimitInformation
    {
        public BasicLimitInformation BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
        string applicationName,
        StringBuilder commandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool inheritHandles,
        uint creationFlags,
        IntPtr environment,
        string currentDirectory,
        ref StartupInfo startupInfo,
        out ProcessInformation processInformation);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr jobAttributes, string name);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenJobObjectW(uint access, bool inheritHandle, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetHandleInformation(IntPtr handle, out uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint informationLength, out uint returned);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int informationClass, out BasicAccountingInformation information, uint informationLength, out uint returned);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr job,
        int informationClass,
        IntPtr information,
        uint informationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(
        IntPtr process,
        out FileTime creation,
        out FileTime exit,
        out FileTime kernel,
        out FileTime user);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private IntPtr process;
    private IntPtr thread;

    private IntPtr job;
    public bool Suspended { get { return thread != IntPtr.Zero; } }
    public uint ProcessId { get; private set; }
    public ulong StartedAtFileTime { get; private set; }

    private McpSuspendedStudio(ProcessInformation processInformation, IntPtr jobHandle)
    {
        process = processInformation.hProcess;
        thread = processInformation.hThread;
        job = jobHandle;
        ProcessId = processInformation.dwProcessId;
        FileTime creation;
        FileTime exit;
        FileTime kernel;
        FileTime user;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "GetProcessTimes failed");
        StartedAtFileTime = ((ulong)creation.High << 32) | creation.Low;
    }

    private static void ConfigureKillOnClose(IntPtr jobHandle, bool enabled)
    {
        var information = new ExtendedLimitInformation();
        information.BasicLimitInformation.LimitFlags = enabled ? JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE : 0;
        int length = Marshal.SizeOf(typeof(ExtendedLimitInformation));
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(information, buffer, false);
            if (!SetInformationJobObject(jobHandle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, buffer, (uint)length))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static void TerminateAndWait(IntPtr processHandle)
    {
        if (!TerminateProcess(processHandle, 1))
        {
            int error = Marshal.GetLastWin32Error();
            if (error != 5)
                throw new Win32Exception(error, "TerminateProcess failed");
        }
        WaitForExit(processHandle);
    }

    private static void WaitForExit(IntPtr processHandle)
    {
        uint wait = WaitForSingleObject(processHandle, 15000);
        if (wait == WAIT_TIMEOUT)
            throw new TimeoutException("Timed out waiting for the terminated Studio process");
        if (wait == WAIT_FAILED)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed");
        if (wait != WAIT_OBJECT_0)
            throw new InvalidOperationException("Unexpected Studio process wait result: " + wait);
    }

    private static Win32Exception TestWorkerError(string operation)
    {
        int error = Marshal.GetLastWin32Error();
        return new Win32Exception(error, operation + " (Win32 " + error + "): " + new Win32Exception(error).Message);
    }

    private static IntPtr OpenTestWorkerJob(string name)
    {
        // PowerShell passes $null to a .NET string parameter as "", so both mean "no worker job".
        if (String.IsNullOrEmpty(name)) return IntPtr.Zero;
        if (!System.Text.RegularExpressions.Regex.IsMatch(name, @"\\ALocal\\\\RsmcpStudioWorker-[a-f0-9]{32}\\z"))
            throw new ArgumentException("Invalid Studio test worker job name");
        IntPtr handle = OpenJobObjectW(5, false, name);
        if (handle == IntPtr.Zero)
            throw TestWorkerError("Open test worker job failed");
        try
        {
            uint flags;
            if (!GetHandleInformation(handle, out flags))
                throw TestWorkerError("Get test worker job handle flags failed");
            if ((flags & 1) != 0)
                throw new InvalidOperationException("Test worker job handle must not be inherited");
            int length = Marshal.SizeOf(typeof(ExtendedLimitInformation));
            IntPtr buffer = Marshal.AllocHGlobal(length);
            try
            {
                uint returned;
                if (!QueryInformationJobObject(handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, buffer, (uint)length, out returned))
                    throw TestWorkerError("Query test worker job limits failed");
                var information = (ExtendedLimitInformation)Marshal.PtrToStructure(buffer, typeof(ExtendedLimitInformation));
                // Even a failed drain must be able to close this handle safely.
                if (returned != length || information.BasicLimitInformation.LimitFlags != 0)
                    throw new InvalidOperationException("Test worker job must not allow breakaway or implicit termination");
            }
            finally { Marshal.FreeHGlobal(buffer); }
            return handle;
        }
        catch { CloseHandle(handle); throw; }
    }

    public static McpSuspendedStudio Start(string application, string commandLine, string currentDirectory, string testWorkerJobName)
    {
        if (String.IsNullOrEmpty(currentDirectory))
            currentDirectory = null;
        IntPtr jobHandle = CreateJobObjectW(IntPtr.Zero, null);
        if (jobHandle == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
        IntPtr workerJob = IntPtr.Zero;
        try
        {
            ConfigureKillOnClose(jobHandle, true);
            workerJob = OpenTestWorkerJob(testWorkerJobName);
            var startup = new StartupInfo();
            startup.cb = Marshal.SizeOf(startup);
            ProcessInformation created;
            uint flags = CREATE_SUSPENDED | (workerJob == IntPtr.Zero ? CREATE_BREAKAWAY_FROM_JOB : 0);
            bool started = CreateProcessW(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, currentDirectory, ref startup, out created);
            if (!started && Marshal.GetLastWin32Error() == 5)
                started = CreateProcessW(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED, IntPtr.Zero, currentDirectory, ref startup, out created);
            if (!started)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessW failed");
            try
            {
                // Worker lifetime encloses the private launch-authorization job.
                // COMPLETE may release authorization, never test-worker ownership.
                if (workerJob != IntPtr.Zero && !AssignProcessToJobObject(workerJob, created.hProcess))
                    throw TestWorkerError("Assign Studio to test worker job failed");
                if (!AssignProcessToJobObject(jobHandle, created.hProcess))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed");
                return new McpSuspendedStudio(created, jobHandle);
            }
            catch
            {
                try
                {
                    TerminateAndWait(created.hProcess);
                }
                finally
                {
                    CloseHandle(created.hThread);
                    CloseHandle(created.hProcess);
                }
                throw;
            }
        }
        catch
        {
            CloseHandle(jobHandle);
            throw;
        }
        finally
        {
            if (workerJob != IntPtr.Zero) CloseHandle(workerJob);
        }
    }

    public void Resume()
    {
        if (thread == IntPtr.Zero)
            throw new InvalidOperationException("Studio launch was already resumed or disposed");
        // Kill-on-close is safe only at the suspended gate. Disarm BEFORE
        // Studio can refresh, even if the broker loses the resume ack or
        // PowerShell dies before it can acquire the credential locks.
        ConfigureKillOnClose(job, false);
        if (ResumeThread(thread) == RESUME_FAILED)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed");
        CloseHandle(thread);
        thread = IntPtr.Zero;
    }

    public void Release()
    {
        if (thread != IntPtr.Zero)
            throw new InvalidOperationException("Studio launch cannot be released before it is resumed");
        if (job == IntPtr.Zero)
            throw new InvalidOperationException("Studio launch was already released or disposed");
        CloseHandle(job);
        job = IntPtr.Zero;
    }

    public void Abort()
    {
        if (Suspended)
        {
            TerminateAndWait(process);
            return;
        }

        // A resumed abort owns the credential locks. Drain the private job
        // here, including any children, never implicitly from Dispose().
        if (!TerminateJobObject(job, 1))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateJobObject failed");
        WaitForExit(process);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        uint size = (uint)Marshal.SizeOf(typeof(BasicAccountingInformation));
        for (;;)
        {
            BasicAccountingInformation info;
            uint returned;
            if (!QueryInformationJobObject(job, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, out info, size, out returned))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Querying Studio launch job failed");
            if (info.ActiveProcesses == 0) return;
            if (clock.ElapsedMilliseconds >= 15000)
                throw new TimeoutException("Timed out waiting for Studio launch children to exit");
            System.Threading.Thread.Sleep(25);
        }
    }

    public void Dispose()
    {
        if (thread != IntPtr.Zero)
        {
            CloseHandle(thread);
            thread = IntPtr.Zero;
        }
        if (job != IntPtr.Zero)
        {
            CloseHandle(job);
            job = IntPtr.Zero;
        }
        if (process != IntPtr.Zero)
        {
            CloseHandle(process);
            process = IntPtr.Zero;
        }
    }
}
'@`,
    // A resumed Studio may be signing in, so aborting it holds Studio's credential locks.
    powershellCredentialGuardFunction(),
    `$launch = [McpSuspendedStudio]::Start(${powershellStringLiteral(windowsExe)}, ${powershellStringLiteral(commandLine)}, ${windowsWorkingDirectory === undefined ? '$null' : powershellStringLiteral(windowsWorkingDirectory)}, ${testWorkerJobName === undefined ? '$null' : powershellStringLiteral(testWorkerJobName)})`,
    '$released = $false',
    'try {',
    '[Console]::Out.WriteLine((ConvertTo-Json @{ pid = $launch.ProcessId; started = [string]$launch.StartedAtFileTime } -Compress)); [Console]::Out.Flush()',
    '$command = [Console]::In.ReadLine()',
    'if ($command -eq "MCP_STUDIO_LAUNCH_ACCEPT") {',
    '$launch.Resume()',
    '[Console]::Out.WriteLine("MCP_STUDIO_LAUNCH_RESUMED"); [Console]::Out.Flush()',
    '$command = [Console]::In.ReadLine()',
    'if ($command -eq "MCP_STUDIO_LAUNCH_COMPLETE") { $launch.Release(); $released = $true }',
    'elseif ($command -ne "MCP_STUDIO_LAUNCH_ABORT") { throw "Resumed Studio launch was not completed or aborted." }',
    '} elseif ($command -ne "MCP_STUDIO_LAUNCH_ABORT") { throw "Studio launch identity was not accepted." }',
    '} finally {',
    // Explicit abort, EOF and exceptions share one attempt. Never retry a
    // refused guard from a second, unguarded disposal path.
    'try {',
    'if (-not $released) {',
    'if ($launch.Suspended) { $launch.Abort() } else {',
    powershellCredentialGuardCall('$launch.Abort()', { waitMs: LAUNCH_ABORT_LOCK_WAIT_MS, stopAnyway: false }),
    '}',
    '}',
    '} finally { $launch.Dispose() }',
    '}',
  ].join('\n');
}

/**
 * Ends one exact Studio process (PID plus creation FILETIME) and waits for it
 * to exit, holding Studio's credential locks throughout (studio-credential-lock.ts).
 * If either lock cannot be taken, leave Studio running for a later retry.
 */
export function buildWindowsStudioStopScript(
  processId: number,
  startedAt: string,
  lockWaitMs = credentialLockWaitMs(15000),
): string {
  if (!Number.isSafeInteger(processId) || processId <= 0) throw new Error('processId must be a positive integer.');
  if (!/^[1-9]\d*$/u.test(startedAt)) throw new Error('startedAt must be a positive FILETIME string.');
  const stop = [
    `$processId = [int]${processId}`,
    `$expectedStartedAt = [long]${startedAt}`,
    '$studio = $null',
    'try { $studio = [System.Diagnostics.Process]::GetProcessById($processId) } catch [System.ArgumentException] { return }',
    'try {',
    // Pin the process object across the identity check, Kill and WaitForExit.
    '$null = $studio.Handle',
    '$actualStartedAt = $studio.StartTime.ToUniversalTime().ToFileTimeUtc()',
    'if ($actualStartedAt -ne $expectedStartedAt) { return }',
    'if ($studio.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { throw "Cannot guard Studio in another Windows session." }',
    'if (-not $studio.HasExited) {',
    'try { $studio.Kill() } catch { if (-not $studio.HasExited) { throw } }',
    '$studio.WaitForExit()',
    '}',
    '} finally { if ($null -ne $studio) { $studio.Dispose() } }',
  ].join('\n');
  return withPowershellCredentialGuard(stop, { waitMs: lockWaitMs, stopAnyway: false });
}

/** Ends each exact process (PID plus creation FILETIME) in one PowerShell call, holding Studio's credential locks. */
export function buildWindowsStudioStopManyScript(
  targets: { pid: number; startedAt: string }[],
  lockWaitMs = credentialLockWaitMs(15000),
): string {
  for (const { pid, startedAt } of targets) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('processId must be a positive integer.');
    if (!/^[1-9]\d*$/u.test(startedAt)) throw new Error('startedAt must be a positive FILETIME string.');
  }
  const stop = [
    '$stopped = @()',
    '$failures = @()',
    // One process that cannot be ended must not keep the others running.
    ...targets.map(({ pid, startedAt }) =>
      `try { $stopped += @(Stop-ExactStudio ${pid} ${startedAt}) } catch { $failures += "${pid}: $($_.Exception.Message)" }`),
    'foreach ($studio in $stopped) { if ($null -ne $studio) { try { $studio.WaitForExit() } catch { $failures += $_.Exception.Message } finally { $studio.Dispose() } } }',
    'if ($failures.Count -gt 0) { throw ($failures -join "; ") }',
  ].join('\n');
  return [
    'function Stop-ExactStudio([int]$processId, [long]$expectedStartedAt) {',
    '$studio = $null',
    'try { $studio = [System.Diagnostics.Process]::GetProcessById($processId) } catch [System.ArgumentException] { return $null }',
    'try {',
    '$null = $studio.Handle',
    'if ($studio.StartTime.ToUniversalTime().ToFileTimeUtc() -ne $expectedStartedAt) { $studio.Dispose(); return $null }',
    'if ($studio.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { throw "Cannot guard Studio in another Windows session." }',
    'if (-not $studio.HasExited) { try { $studio.Kill() } catch { if (-not $studio.HasExited) { $studio.Dispose(); throw } } }',
    'return $studio',
    '} catch { $studio.Dispose(); throw }',
    '}',
    withPowershellCredentialGuard(stop, { waitMs: lockWaitMs, stopAnyway: false }),
  ].join('\n');
}

let studioLogsRoot: Promise<string | undefined> | undefined;

// Default pre-close wait: see studio-sign-in.ts for why an in-progress sign-in
// must finish before Studio is terminated.
async function settleWindowsStudioSignIn(startedAt: string): Promise<void> {
  studioLogsRoot ??= (async () => {
    const localAppData = await windowsLocalAppDataAsync();
    return localAppData ? path.join(await toWslPathAsync(localAppData), 'Roblox', 'logs') : undefined;
  })();
  const logsRoot = await studioLogsRoot;
  if (!logsRoot) return;
  const result = await waitForStudioSignInToSettle({ logsRoot, processStartedAtMs: fileTimeToUnixMs(startedAt) });
  if (result === 'timeout') console.error('[studio] Studio was still signing in after 15 s; closing requires the credential locks.');
}

async function stopWindowsStudio(processId: number, startedAt: string, timeoutMs = 15000): Promise<void> {
  // Bound the caller's wait, not the lifetime of a helper that may already
  // hold the locks and be waiting for a terminated process to finish exiting.
  await beforeCloseDeadline(
    () => powershellAsync(buildWindowsStudioStopScript(processId, startedAt, credentialLockWaitMs(timeoutMs)), 0),
    Date.now() + timeoutMs, processId,
  );
}

async function spawnWindowsStudio(
  exe: string,
  args: string[],
  processEnvironment?: StudioProcessEnvironmentPatch,
  studioWorkingDirectory?: string,
): Promise<StudioChildProcess> {
  const windowsExe = await toStudioLaunchArgAsync(exe);
  const windowsWorkingDirectory = studioWorkingDirectory
    ? await toStudioLaunchArgAsync(studioWorkingDirectory)
    : undefined;
  const testWorkerJobName = process.env.RSMCP_STUDIO_TEST_WORKER_JOB;
  const script = buildWindowsStudioStartScriptFromConvertedExe(
    windowsExe,
    args,
    processEnvironment,
    windowsWorkingDirectory,
    testWorkerJobName,
  );
  const launcher = spawn("powershell.exe", ["-NoProfile", "-Command", script], {
    cwd:
      isWsl() && existsSync("/mnt/c/Windows")
        ? "/mnt/c/Windows"
        : process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return new Promise<StudioChildProcess>((resolve, reject) => {
    let stdout = "";
    let controlOutput = "";
    let stderr = "";
    let identity: { pid: number; startedAt: string } | undefined;
    let initialFailure: Error | undefined;
    let identitySettled = false;
    let controlState:
      | "pending"
      | "accepting"
      | "resumed"
      | "releasing"
      | "released"
      | "aborting" = "pending";
    let acceptanceSent = false;
    let guardRefused = false;
    let resumeSettled = false;
    let completeResume!: (error?: Error) => void;
    const resumeAcknowledgment = new Promise<Error | undefined>((complete) => {
      completeResume = complete;
    });
    const signalResume = (error?: Error): void => {
      if (resumeSettled) return;
      resumeSettled = true;
      completeResume(error);
    };
    let completeLauncher!: (error?: Error) => void;
    const launcherCompletion = new Promise<Error | undefined>((complete) => {
      completeLauncher = complete;
    });
    const timeoutLauncher = (error: Error): void => {
      if (!acceptanceSent) {
        // No ACCEPT was sent: only the suspended gate can be armed.
        launcher.kill("SIGKILL");
      } else {
        // The resume acknowledgment may have been lost. Deliver EOF, but
        // never kill a helper that may be holding locks through Studio exit.
        launcher.stdin.destroy();
        launcher.stdout.destroy();
        launcher.stderr.destroy();
        launcher.unref();
      }
      signalResume(error);
      completeLauncher(error);
    };
    const waitForLauncherCompletion = (
      timeoutMessage: string,
    ): Promise<Error | undefined> =>
      new Promise<Error | undefined>((complete) => {
        let settled = false;
        const forceTimeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          const error = new Error(timeoutMessage);
          timeoutLauncher(error);
          complete(error);
        }, 10000);
        void launcherCompletion.then((error: Error | undefined) => {
          if (settled) return;
          settled = true;
          clearTimeout(forceTimeout);
          complete(error);
        });
      });
    const waitForResumeAcknowledgment = (): Promise<Error | undefined> =>
      new Promise<Error | undefined>((complete) => {
        const forceTimeout = setTimeout(() => {
          const error = new Error(
            "Timed out resuming the suspended Studio process.",
          );
          timeoutLauncher(error);
        }, 10000);
        void resumeAcknowledgment.then((error) => {
          clearTimeout(forceTimeout);
          complete(error);
        });
      });
    const throwWithExactCleanup = async (error: Error): Promise<never> => {
      if (!identity || guardRefused) throw error;
      try {
        await stopWindowsStudio(identity.pid, identity.startedAt);
      } catch (cleanupError) {
        throw new Error(
          `${error.message} Exact Studio cleanup also failed: ${
            cleanupError instanceof Error
              ? cleanupError.message
              : String(cleanupError)
          }`,
        );
      }
      throw error;
    };
    const authorize = async (): Promise<void> => {
      if (controlState === "resumed") return;
      if (controlState !== "pending")
        throw new Error(
          `Studio launch cannot be authorized from ${controlState}.`,
        );
      controlState = "accepting";
      acceptanceSent = true;
      launcher.stdin.write("MCP_STUDIO_LAUNCH_ACCEPT\n");
      const error = await waitForResumeAcknowledgment();
      if (error) await throwWithExactCleanup(error);
      controlState = "resumed";
    };
    const release = async (): Promise<void> => {
      if (controlState === "released") return;
      if (controlState !== "resumed")
        throw new Error(
          `Studio launch cannot be released from ${controlState}.`,
        );
      controlState = "releasing";
      launcher.stdin.end("MCP_STUDIO_LAUNCH_COMPLETE\n");
      const error = await waitForLauncherCompletion(
        "Timed out releasing the authorized Studio process.",
      );
      if (error) await throwWithExactCleanup(error);
      controlState = "released";
    };
    const abort = async (): Promise<void> => {
      if (controlState === "released") return;
      if (controlState !== "aborting") {
        controlState = "aborting";
        if (launcher.stdin.writable) launcher.stdin.end("MCP_STUDIO_LAUNCH_ABORT\n");
      }
      const error = await waitForLauncherCompletion(
        "Timed out aborting the owned Studio process.",
      );
      if (error && guardRefused) {
        // Fail this request. A later explicit retry can use the retained
        // PID + creation time even though the helper has exited.
        guardRefused = false;
        throw error;
      }
      if (error && identity) {
        await stopWindowsStudio(identity.pid, identity.startedAt);
      } else if (error) {
        throw error;
      }
    };
    const timeout = setTimeout(() => {
      if (identitySettled) return;
      identitySettled = true;
      const failure = (initialFailure = new Error(
        "Timed out while capturing the exact Studio process identity.",
      ));
      controlState = "aborting";
      launcher.stdin.end("MCP_STUDIO_LAUNCH_ABORT\n");
      void waitForLauncherCompletion(
        "Timed out aborting the Studio identity launcher.",
      ).then((completionError) => {
        if (!identity) reject(completionError ?? failure);
      });
    }, 15000);

    launcher.stdout.on("data", (chunk: Buffer) => {
      if (identitySettled) {
        controlOutput = (controlOutput + chunk.toString("utf8")).slice(-1024);
        if (controlOutput.includes("MCP_STUDIO_LAUNCH_RESUMED")) signalResume();
        return;
      }
      stdout += chunk.toString("utf8");
      if (stdout.length > 1024 * 1024) {
        const failure = (initialFailure = new Error(
          "Studio launcher identity output exceeded 1 MiB.",
        ));
        identitySettled = true;
        controlState = "aborting";
        launcher.stdin.end("MCP_STUDIO_LAUNCH_ABORT\n");
        void waitForLauncherCompletion(
          "Timed out aborting the oversized Studio identity response.",
        ).then((completionError) => {
          if (!identity) reject(completionError ?? failure);
        });
        return;
      }
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      identitySettled = true;
      clearTimeout(timeout);
      try {
        const parsed = JSON.parse(stdout.slice(0, newline).trim()) as {
          pid?: unknown;
          started?: unknown;
        };
        const nativePid = Number(parsed.pid);
        const nativeStartedAt =
          typeof parsed.started === "string" &&
          /^[1-9]\d*$/u.test(parsed.started)
            ? parsed.started
            : undefined;
        if (
          !Number.isSafeInteger(nativePid) ||
          nativePid <= 0 ||
          nativeStartedAt === undefined
        ) {
          throw new Error(
            "PowerShell returned an invalid native Studio process identity.",
          );
        }
        identity = { pid: nativePid, startedAt: nativeStartedAt };
        resolve({
          pid: nativePid,
          nativePid,
          nativeStartedAt,
          unref: () => {},
          authorize,
          release,
          abort,
        });
      } catch (error) {
        const failure = (initialFailure =
          error instanceof Error ? error : new Error(String(error)));
        controlState = "aborting";
        launcher.stdin.end("MCP_STUDIO_LAUNCH_ABORT\n");
        void waitForLauncherCompletion(
          "Timed out aborting the invalid Studio identity response.",
        ).then((completionError) => {
          if (!identity) reject(completionError ?? failure);
        });
      }
    });
    launcher.stdin.on("error", (error) => {
      if (!initialFailure) initialFailure = error;
    });
    launcher.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length <= 1024 * 1024) stderr += chunk.toString("utf8");
    });
    launcher.once("error", (error) => {
      clearTimeout(timeout);
      signalResume(error);
      completeLauncher(error);
      if (!identity) reject(error);
    });
    launcher.once("exit", (code) => {
      clearTimeout(timeout);
      void (async () => {
        if (code === 0 && identity && !initialFailure) {
          if (!resumeSettled)
            signalResume(
              new Error("Studio launcher exited before resume acknowledgment."),
            );
          completeLauncher();
          return;
        }
        guardRefused = code === 4;
        let cleanupError: unknown;
        if (identity && !guardRefused) {
          try {
            await stopWindowsStudio(identity.pid, identity.startedAt);
          } catch (error) {
            cleanupError = error;
          }
        }
        const detail =
          initialFailure?.message ??
          (stderr.trim() || `PowerShell launcher exited with code ${code}.`);
        const cleanupDetail = cleanupError
          ? ` Exact Studio cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
          : "";
        const error = new Error(`${detail}${cleanupDetail}`);
        signalResume(error);
        completeLauncher(error);
        if (!identity) reject(error);
      })();
    });
  });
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

function resolveBaseplateTemplatePath(): string {
  const entrypointDir = resolveEntrypointDir();
  const candidates = [
    ...(entrypointDir ? [
      path.join(entrypointDir, 'assets', BASEPLATE_TEMPLATE_NAME),
      path.join(entrypointDir, '..', 'assets', BASEPLATE_TEMPLATE_NAME),
    ] : []),
    path.join(process.cwd(), 'packages', 'core', 'assets', BASEPLATE_TEMPLATE_NAME),
    path.join(process.cwd(), 'packages', 'robloxstudio-mcp', 'dist', 'assets', BASEPLATE_TEMPLATE_NAME),
    path.join(process.cwd(), 'assets', BASEPLATE_TEMPLATE_NAME),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Baseplate template not found. Expected ${BASEPLATE_TEMPLATE_NAME} in one of: ${candidates.join(', ')}`);
}

const STALE_BASEPLATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BASEPLATE_TEMP_SWEEP_NAME = /^Baseplate-(\d+)-\d+\.rbxl(\.lock)?$/;
const LAUNCH_COMPLETION_TIMEOUT_MS = 3 * 60 * 1000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Close-time deletion is best-effort (Windows can hold the place/.lock handle
// briefly after Studio exits) and never happens if the server dies, so old
// files accumulate — Windows never cleans %TEMP% on its own. Sweep anything
// matching our naming pattern that is older than a day.
export function sweepStaleBaseplateFiles(): void {
  let entries: string[];
  try {
    entries = readdirSync(BASEPLATE_TEMP_DIR);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_BASEPLATE_MAX_AGE_MS;
  for (const entry of entries) {
    const match = BASEPLATE_TEMP_SWEEP_NAME.exec(entry);
    if (!match) continue;
    // Owner server still running → its instance may still have the file open
    // (a WSL server can unlink a file Studio holds open across \\wsl.localhost).
    if (Number(match[1]) !== process.pid && isProcessAlive(Number(match[1]))) continue;
    const file = path.join(BASEPLATE_TEMP_DIR, entry);
    try {
      if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
    } catch {
      // Still locked or already gone; retry on a future sweep.
    }
  }
}

function createBaseplatePlaceFile(): string {
  mkdirSync(BASEPLATE_TEMP_DIR, { recursive: true });
  sweepStaleBaseplateFiles();
  const file = path.join(BASEPLATE_TEMP_DIR, `Baseplate-${process.pid}-${Date.now()}.rbxl`);
  copyFileSync(resolveBaseplateTemplatePath(), file);
  return file;
}

function isGeneratedBaseplatePlaceFile(file: string): boolean {
  const resolvedFile = path.resolve(file);
  return (
    path.dirname(resolvedFile) === path.resolve(BASEPLATE_TEMP_DIR) &&
    BASEPLATE_TEMP_NAME.test(path.basename(resolvedFile))
  );
}

export function cleanupManagedBaseplateFiles(record: Pick<ManagedStudioInstance, 'source' | 'localPlaceFile'>): void {
  if (record.source !== 'baseplate' || !record.localPlaceFile) return;
  if (!isGeneratedBaseplatePlaceFile(record.localPlaceFile)) return;

  // Best effort: on Windows, Studio can hold the place/.lock handle for a
  // moment after close, so rmSync may throw EPERM/EBUSY. A leftover file in
  // the dedicated temp dir is harmless and must not fail the close itself.
  for (const file of [record.localPlaceFile, `${record.localPlaceFile}.lock`]) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Locked by a lingering Studio handle; leave it for the OS temp cleanup.
    }
  }
}

function prepareStudioLaunchOptions(options: StudioLaunchOptions): StudioLaunchOptions {
  if (options.source !== 'baseplate' || options.localPlaceFile) return options;
  return {
    ...options,
    localPlaceFile: createBaseplatePlaceFile(),
  };
}

function resolveStudioExeFromVersions(root: string): string {
  if (!existsSync(root)) {
    throw new Error(`Roblox Studio Versions folder not found: ${root}. Set ROBLOX_STUDIO_EXE.`);
  }

  const candidates = readdirSync(root)
    .filter((name) => name.startsWith('version-'))
    .map((name) => path.join(root, name, 'RobloxStudioBeta.exe'))
    .filter((candidate) => existsSync(candidate))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

  if (candidates.length === 0) {
    throw new Error(`RobloxStudioBeta.exe not found under ${root}. Set ROBLOX_STUDIO_EXE.`);
  }

  // Reject the newest installation rather than falling back: launching an older
  // version can start the same interrupted update again.
  const exe = candidates[0];
  const installationDir = path.dirname(exe);
  const settings = statSync(path.join(installationDir, 'AppSettings.xml'), { throwIfNoEntry: false });
  const settingsComplete = settings !== undefined && settings.isFile() && settings.size > 0;
  const exeModifiedMs = statSync(exe).mtimeMs;
  // The bootstrapper creates an empty marker when an update starts and does not
  // always remove it. An empty marker older than both the executable and
  // AppSettings.xml (written last) is left over from an install that finished.
  const unfinishedDownloads = readdirSync(installationDir)
    .filter((name) => /\.crdownload$/i.test(name))
    .filter((name) => {
      const marker = statSync(path.join(installationDir, name), { throwIfNoEntry: false });
      if (!marker) return false;
      const stale = settingsComplete && marker.isFile() && marker.size === 0 &&
        marker.mtimeMs < exeModifiedMs && marker.mtimeMs < settings.mtimeMs;
      return !stale;
    });
  if (unfinishedDownloads.length > 0 || !settingsComplete) {
    const reason = unfinishedDownloads.length > 0
      ? `an unfinished download is present (${unfinishedDownloads.slice(0, 3).join(', ')}; non-empty or newer than RobloxStudioBeta.exe/AppSettings.xml)`
      : 'AppSettings.xml is missing, empty, or not a regular file';
    throw new Error(
      `Roblox Studio installation/update is incomplete at ${installationDir}: ${reason}. ` +
      'Complete the installation/update or reinstall Roblox Studio under the owning Windows account before launching. ' +
      'If this installation is known to work, pass studio_executable to manage_instance launch, or set ROBLOX_STUDIO_EXE ' +
      'for the MCP server that owns the Studio port.',
    );
  }
  return exe;
}

// Native Linux runs the Windows Studio build inside a Wine prefix, whose
// location only the user knows.
function resolveNativeLinuxStudioExe(): string {
  const exe = process.env.ROBLOX_STUDIO_EXE;
  if (!exe) {
    throw new Error('Set ROBLOX_STUDIO_EXE to RobloxStudioBeta.exe inside your Wine prefix to launch Studio on native Linux.');
  }
  if (!statSync(exe, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`ROBLOX_STUDIO_EXE does not name an existing file: ${exe}`);
  }
  return exe;
}

export function resolveStudioExe(): string {
  if (process.platform === 'linux' && isWineHost()) return resolveNativeLinuxStudioExe();
  if (process.env.ROBLOX_STUDIO_EXE) return process.env.ROBLOX_STUDIO_EXE;

  if (process.platform === 'darwin') {
    return '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio';
  }

  if (process.platform !== 'win32' && !isWsl()) {
    throw new Error('Roblox Studio executable auto-discovery is only supported on Windows, WSL, and macOS. Set ROBLOX_STUDIO_EXE.');
  }

  const localAppData = windowsLocalAppData();
  const root = localAppData
    ? path.join(toWslPath(localAppData), 'Roblox', 'Versions')
    : path.join(os.homedir(), 'AppData', 'Local', 'Roblox', 'Versions');

  return resolveStudioExeFromVersions(root);
}

async function resolveStudioExeAsync(): Promise<string> {
  if (process.platform === 'linux' && isWineHost()) return resolveNativeLinuxStudioExe();
  if (process.env.ROBLOX_STUDIO_EXE) return process.env.ROBLOX_STUDIO_EXE;
  if (process.platform === 'darwin') {
    return '/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio';
  }
  if (process.platform !== 'win32' && !isWsl()) {
    throw new Error('Roblox Studio executable auto-discovery is only supported on Windows, WSL, and macOS. Set ROBLOX_STUDIO_EXE.');
  }

  const localAppData = await windowsLocalAppDataAsync();
  const root = localAppData
    ? path.join(await toWslPathAsync(localAppData), 'Roblox', 'Versions')
    : path.join(os.homedir(), 'AppData', 'Local', 'Roblox', 'Versions');
  return resolveStudioExeFromVersions(root);
}

const WINDOWS_STUDIO_PROCESS_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  // Get-Process reports a missing name as an error, not a successful empty set.
  '$studio = @(); try { $studio = @(Get-Process RobloxStudioBeta -ErrorAction Stop) } catch { if ($_.FullyQualifiedErrorId -notlike "NoProcessFoundForGivenName,*") { throw } }',
  '$processes = @($studio | ForEach-Object { [PSCustomObject]@{ Id = $_.Id; Name = $_.Name; Path = $_.Path; ' +
    'MainWindowTitle = $_.MainWindowTitle; StartTimeUtcFileTime = $_.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() } })',
  'ConvertTo-Json -InputObject $processes -Compress',
].join('; ');

// Windows reports Path = $null for a process whose main module is unreadable,
// including every launch held suspended until authorization. Exact identity is
// the PID plus creation time, so a missing path must not fail the snapshot.
type WindowsStudioProcessEntry = Omit<StudioProcessInfo, 'Path'> & { Path: string | null };

function parseWindowsStudioProcesses(output: string): StudioProcessInfo[] {
  const parsed: unknown = JSON.parse(output);
  const processes: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  if (!processes.every((value): value is WindowsStudioProcessEntry =>
    value !== null && typeof value === 'object' &&
    'Id' in value && typeof value.Id === 'number' && Number.isSafeInteger(value.Id) && value.Id > 0 &&
    'Name' in value && typeof value.Name === 'string' &&
    'Path' in value && (typeof value.Path === 'string' || value.Path === null) &&
    'MainWindowTitle' in value && typeof value.MainWindowTitle === 'string' &&
    'StartTimeUtcFileTime' in value && typeof value.StartTimeUtcFileTime === 'string' &&
    /^[1-9]\d*$/u.test(value.StartTimeUtcFileTime)
  )) {
    throw new Error('Malformed Roblox Studio process enumeration result.');
  }
  return processes.map(({ Path, ...processInfo }) => (Path === null ? processInfo : { ...processInfo, Path }));
}

export function listStudioProcesses(): StudioProcessInfo[] {
  if (process.platform === 'darwin') {
    let out = '';
    try {
      out = run('pgrep', ['-fl', 'RobloxStudio']);
    } catch (error) {
      if ((error as { status?: unknown }).status === 1) return [];
      throw new Error(`Could not enumerate Roblox Studio processes: ${error instanceof Error ? error.message : String(error)}`);
    }
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [pid, ...rest] = line.trim().split(/\s+/);
        return { Id: Number(pid), Name: 'RobloxStudio', Path: rest.join(' '), MainWindowTitle: '' };
      })
      .filter((proc) => Number.isFinite(proc.Id));
  }

  if (process.platform === 'linux' && isWineHost()) {
    try {
      return listWineStudioProcesses();
    } catch (error) {
      throw new Error(`Could not enumerate Roblox Studio processes: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (process.platform !== 'win32' && !isWsl()) return [];

  try {
    return parseWindowsStudioProcesses(powershell(WINDOWS_STUDIO_PROCESS_QUERY));
  } catch (error) {
    throw new Error(`Could not enumerate Roblox Studio processes: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Get-Process supplies the creation time used as process identity everywhere
// else; Win32_Process adds the parent PID and command line.
const WINDOWS_STUDIO_PROCESS_TREE_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  '$studio = @(); try { $studio = @(Get-Process RobloxStudioBeta -ErrorAction Stop) } catch { if ($_.FullyQualifiedErrorId -notlike "NoProcessFoundForGivenName,*") { throw } }',
  '$details = @{}',
  'if ($studio.Count -gt 0) { Get-CimInstance Win32_Process -Filter "Name=\'RobloxStudioBeta.exe\'" | ForEach-Object { $details[[int]$_.ProcessId] = $_ } }',
  '$processes = @($studio | ForEach-Object { $detail = $details[[int]$_.Id]; [PSCustomObject]@{ Id = $_.Id; ' +
    'ParentId = $(if ($null -ne $detail) { [int]$detail.ParentProcessId } else { $null }); ' +
    'CommandLine = $(if ($null -ne $detail) { $detail.CommandLine } else { $null }); ' +
    'MainWindowTitle = $_.MainWindowTitle; StartTimeUtcFileTime = $_.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() } })',
  'ConvertTo-Json -InputObject $processes -Compress',
].join('; ');

export function parseWindowsStudioProcessTree(output: string): StudioProcessNode[] {
  const parsed: unknown = JSON.parse(output);
  const entries: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return entries.map((value) => {
    if (
      value === null || typeof value !== 'object' ||
      !('Id' in value) || typeof value.Id !== 'number' || !Number.isSafeInteger(value.Id) || value.Id <= 0 ||
      !('StartTimeUtcFileTime' in value) || typeof value.StartTimeUtcFileTime !== 'string' ||
      !/^[1-9]\d*$/u.test(value.StartTimeUtcFileTime)
    ) {
      throw new Error('Malformed Roblox Studio process tree result.');
    }
    const node: StudioProcessNode = { Id: value.Id, StartTimeUtcFileTime: value.StartTimeUtcFileTime };
    if ('ParentId' in value && typeof value.ParentId === 'number' && Number.isSafeInteger(value.ParentId)) node.ParentId = value.ParentId;
    if ('CommandLine' in value && typeof value.CommandLine === 'string') node.CommandLine = value.CommandLine;
    if ('MainWindowTitle' in value && typeof value.MainWindowTitle === 'string') node.MainWindowTitle = value.MainWindowTitle;
    return node;
  });
}

/**
 * Studio processes with parent PIDs and command lines. Only Windows reports
 * them (natively or from WSL); Wine detaches each new process from its parent.
 */
export async function observeStudioProcessTree(timeoutMs = 15000): Promise<StudioProcessTreeSnapshot> {
  if (process.platform !== 'win32' && !isWsl()) {
    return { status: 'unavailable', reason: 'Test windows are tracked by process only on Windows and WSL.' };
  }
  const observedAt = Date.now();
  try {
    const out = await powershellAsync(WINDOWS_STUDIO_PROCESS_TREE_QUERY, timeoutMs);
    return { status: 'ok', observedAt, processes: out.trim() === '' ? [] : parseWindowsStudioProcessTree(out) };
  } catch (error) {
    return { status: 'error', observedAt, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function observeStudioProcesses(timeoutMs = 15000): Promise<StudioProcessSnapshot> {
  const observedAt = Date.now();
  try {
    if (process.platform === 'darwin') {
      let out = '';
      try {
        out = await runAsync('pgrep', ['-fl', 'RobloxStudio'], { timeout: timeoutMs });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (Number(code) === 1) return { status: 'ok', observedAt, processes: [] };
        throw error;
      }
      const processes = out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [pid, ...rest] = line.trim().split(/\s+/);
          return { Id: Number(pid), Name: 'RobloxStudio', Path: rest.join(' '), MainWindowTitle: '' };
        })
        .filter((proc) => Number.isFinite(proc.Id));
      return { status: 'ok', observedAt, processes };
    }

    if (process.platform === 'linux' && isWineHost()) {
      return { status: 'ok', observedAt, processes: listWineStudioProcesses() };
    }

    if (process.platform !== 'win32' && !isWsl()) {
      return { status: 'ok', observedAt, processes: [] };
    }

    const out = await powershellAsync(WINDOWS_STUDIO_PROCESS_QUERY, timeoutMs);
    return { status: 'ok', observedAt, processes: parseWindowsStudioProcesses(out) };
  } catch (error) {
    return {
      status: 'error',
      observedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function currentBootId(): string {
  if (process.platform === 'linux') {
    try {
      return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      // Fall through to a stable best-effort value.
    }
  }

  if (process.platform === 'win32' || isWsl()) {
    try {
      return powershell('(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString("o")');
    } catch {
      // Fall through to a stable best-effort value.
    }
  }

  if (process.platform === 'darwin') {
    try {
      return run('sysctl', ['-n', 'kern.boottime']);
    } catch {
      // Fall through to a stable best-effort value.
    }
  }

  return `${process.platform}:${os.hostname()}:unknown-boot`;
}

async function currentBootIdAsync(): Promise<string> {
  if (process.platform === 'linux') {
    try {
      return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      // Fall through to a stable best-effort value.
    }
  }
  if (process.platform === 'win32' || isWsl()) {
    try {
      return await powershellAsync('(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString("o")');
    } catch {
      // Fall through to a stable best-effort value.
    }
  }
  if (process.platform === 'darwin') {
    try {
      return await runAsync('sysctl', ['-n', 'kern.boottime']);
    } catch {
      // Fall through to a stable best-effort value.
    }
  }
  return `${process.platform}:${os.hostname()}:unknown-boot`;
}

export function buildStudioLaunchArgs(options: StudioLaunchOptions): string[] {
  switch (options.source) {
    case 'baseplate':
      return ['--task', 'EditFile', '--localPlaceFile', options.localPlaceFile ?? createBaseplatePlaceFile()];
    case 'local_file':
      if (!options.localPlaceFile) throw new Error('local_place_file is required when source="local_file".');
      return ['--task', 'EditFile', '--localPlaceFile', options.localPlaceFile];
    case 'published_place':
      if (!options.placeId) throw new Error('place_id is required when source="published_place".');
      if (!options.universeId) throw new Error('Derived universe id is required when source="published_place".');
      return ['--task', 'EditPlace', '--placeId', String(options.placeId), '--universeId', String(options.universeId)];
    case 'place_revision':
      if (!options.placeId) throw new Error('place_id is required when source="place_revision".');
      if (!options.universeId) throw new Error('Derived universe id is required when source="place_revision".');
      if (!options.placeVersion) throw new Error('place_version is required when launching source="place_revision".');
      return [
        '--task', 'EditPlaceRevision',
        '--placeId', String(options.placeId),
        '--universeId', String(options.universeId),
        '--placeVersion', String(options.placeVersion),
      ];
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function basenameAny(filePath: string): string {
  return path.basename(filePath.replace(/\\/g, '/'));
}

export class StudioInstanceManager {
  private managedByInstanceId = new Map<string, ManagedStudioInstance>();
  private pending = new Set<ManagedStudioInstance>();
  private connectionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private launchCompletionTimers = new Map<string, NodeJS.Timeout>();
  private launchControls = retainedLaunchControls;
  private readonly registry: ManagedInstanceRegistry;
  private readonly processAdapter: StudioProcessAdapter;
  private readonly platformCapabilities?: StudioPlatformCapabilities;
  private readonly windowsStudioLauncher: NonNullable<
    StudioInstanceManagerOptions['windowsStudioLauncher']
  >;
  private readonly confirmedExitMisses: number;
  private readonly confirmedExitGraceMs: number;
  private readonly snapshotCacheMs: number;
  private readonly launchCompletionTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly settleSignIn?: (processStartedAtFileTime: string) => Promise<unknown>;
  private coordinatorTimer?: ReturnType<typeof setInterval>;
  private coordinatorRefresh?: Promise<void>;
  private cachedSnapshot?: StudioProcessSnapshot;
  private snapshotInFlight?: Promise<StudioProcessSnapshot>;
  private launchQueue: Promise<void> = Promise.resolve();

  constructor(options: StudioInstanceManagerOptions = {}) {
    this.registry = options.registry ?? new ManagedInstanceRegistry(options.registryDir);
    this.processAdapter = options.processAdapter ?? {};
    this.platformCapabilities = options.platformCapabilities;
    this.windowsStudioLauncher = options.windowsStudioLauncher ?? spawnWindowsStudio;
    this.confirmedExitMisses = options.confirmedExitMisses ?? 2;
    this.confirmedExitGraceMs = options.confirmedExitGraceMs ?? 5000;
    this.snapshotCacheMs = options.snapshotCacheMs ?? 0;
    this.launchCompletionTimeoutMs = options.launchCompletionTimeoutMs ?? LAUNCH_COMPLETION_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 10000;
    this.settleSignIn = options.settleSignIn ??
      (!this.processAdapter.stopProcess && (process.platform === 'win32' || isWsl()) ? settleWindowsStudioSignIn : undefined);
  }

  getLifecycleCapabilities(): StudioLifecycleCapabilities {
    const platform = this.platformCapabilities ?? getStudioPlatformCapabilities();
    if (this.processAdapter.spawnStudio) {
      return {
        hostPlatform: platform.hostPlatform,
        windowsInteropAvailable: platform.windowsInteropAvailable,
        processIdentity: {
          supported: true,
          launcher: 'custom-adapter',
        },
      };
    }
    return {
      hostPlatform: platform.hostPlatform,
      windowsInteropAvailable: platform.windowsInteropAvailable,
      processIdentity: { ...platform.processIdentity },
    };
  }

  /**
   * Launches whose authorize/complete handles live only in this process. Another
   * broker cannot resume them, and stops them as orphans once this one exits.
   */
  retainedLaunchCount(): number {
    return this.launchControls.size;
  }

  async list(): Promise<ManagedStudioInstance[]> {
    const snapshot = await this.getProcessSnapshot();
    await this.sweepRegistry(snapshot);
    for (const record of [...this.managedByInstanceId.values(), ...this.pending]) {
      await this.refresh(record, snapshot);
    }
    const records = [...this.managedByInstanceId.values(), ...this.pending];
    for (const registryRecord of await this.registry.listOpenUnchecked()) {
      const record = this.fromRegistryRecord(registryRecord);
      if (records.some((existing) =>
        (record.recordId && existing.recordId === record.recordId) ||
        (record.instanceId && existing.instanceId === record.instanceId)
      )) {
        continue;
      }
      records.push(record);
    }
    return records
      .filter((record) => record.closedAt === undefined)
      .filter((instance, index, all) => all.indexOf(instance) === index);
  }

  async get(instanceId: string): Promise<ManagedStudioInstance | undefined> {
    const snapshot = await this.getProcessSnapshot();
    await this.sweepRegistry(snapshot);
    const memoryRecord = this.managedByInstanceId.get(instanceId);
    if (memoryRecord) return this.refresh(memoryRecord, snapshot);
    const registryRecord = await this.registry.findAnyByInstanceId(instanceId);
    return registryRecord ? this.refresh(this.fromRegistryRecord(registryRecord), snapshot) : undefined;
  }

  async getByLaunchId(launchId: string): Promise<ManagedStudioInstance | undefined> {
    const snapshot = await this.getProcessSnapshot();
    await this.sweepRegistry(snapshot);
    const memoryRecord = [...this.managedByInstanceId.values(), ...this.pending]
      .find((record) => record.recordId === launchId);
    if (memoryRecord) return this.refresh(memoryRecord, snapshot);
    const registryRecord = await this.registry.findAnyByRecordId(launchId);
    return registryRecord ? this.refresh(this.fromRegistryRecord(registryRecord), snapshot) : undefined;
  }

  peekByLaunchId(launchId: string): ManagedStudioInstance | undefined {
    return [...this.managedByInstanceId.values(), ...this.pending].find(
      (record) => record.recordId === launchId,
    );
  }

  async authorizeByLaunchId(launchId: string): Promise<ManagedStudioInstance> {
    const record = this.peekByLaunchId(launchId);
    if (!record)
      throw new Error(
        `Launch ${launchId} is not retained by this broker process.`,
      );
    if (
      record.closedAt !== undefined ||
      record.state === "failed" ||
      record.state === "exited"
    ) {
      throw new Error(
        `Launch ${launchId} is no longer eligible for process authorization.`,
      );
    }
    if (record.processAuthorizationState === "authorized") return record;
    const control = this.launchControls.get(launchId);
    if (record.processAuthorizationState !== "pending" || !control) {
      throw new Error(
        `Launch ${launchId} has no retained process authorization handle.`,
      );
    }
    try {
      this.armLaunchCompletionTimer(record);
      await control.authorize();
      record.processAuthorizationState = "authorized";
      // authorize() has just verified the exact PID, creation time and Studio
      // executable. Record that as the newest observation, so a snapshot taken
      // while the launch was gated cannot report the process as not running.
      await this.applyProcessObservation(record, { status: "running", observedAt: Date.now() });
      this.armLaunchCompletionTimer(record);
      return record;
    } catch (error) {
      record.processAuthorizationState = "pending";
      const detail = error instanceof Error ? error.message : String(error);
      await this.markFailed(
        record,
        `Studio process authorization failed: ${detail}`,
      );
      throw error;
    }
  }

  async completeByLaunchId(launchId: string): Promise<ManagedStudioInstance> {
    const record = this.peekByLaunchId(launchId);
    if (!record)
      throw new Error(
        `Launch ${launchId} is not retained by this broker process.`,
      );
    if (
      record.closedAt !== undefined ||
      record.state === "failed" ||
      record.state === "exited"
    ) {
      throw new Error(
        `Launch ${launchId} is no longer eligible for ownership release.`,
      );
    }
    if (record.processAuthorizationState === "released") return record;
    const control = this.launchControls.get(launchId);
    if (record.processAuthorizationState !== "authorized" || !control) {
      throw new Error(
        `Launch ${launchId} has no authorized ownership handle to release.`,
      );
    }
    try {
      this.clearLaunchCompletionTimer(record);
      await control.release();
      record.processAuthorizationState = "released";
      this.launchControls.set(launchId, null);
      try {
        await this.persist(record);
      } finally {
        this.launchControls.delete(launchId);
      }
      return record;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.markFailed(
        record,
        `Studio process ownership release failed: ${detail}`,
      );
      throw error;
    }
  }

  async pendingLaunches(): Promise<ManagedStudioInstance[]> {
    const now = Date.now();
    const bootId = await this.getCurrentBootId();
    const records = [...this.pending];
    for (const registryRecord of await this.registry.listOpenUnchecked()) {
      if (registryRecord.bootId !== bootId) continue;
      if (records.some((record) => record.recordId === registryRecord.recordId)) continue;
      records.push(this.fromRegistryRecord(registryRecord));
    }
    return records
      .filter((record) => record.instanceId === undefined)
      .filter((record) => record.state === 'launching')
      .filter((record) => record.connectionDeadlineAt === undefined || record.connectionDeadlineAt > now);
  }

  async attachInstanceId(record: ManagedStudioInstance, instanceId: string): Promise<void> {
    const snapshot = await this.getProcessSnapshot(true);
    await this.reconcileFromPositiveEvidence(record, snapshot);
    if (record.closedAt !== undefined || record.state === 'failed' || record.state === 'exited') return;
    if (record.instanceId && record.instanceId !== instanceId) return;
    record.instanceId = instanceId;
    record.state = 'connected';
    record.connectedAt = record.connectedAt ?? Date.now();
    this.clearConnectionTimer(record);
    this.pending.delete(record);
    this.managedByInstanceId.set(instanceId, record);
    await this.persist(record);
  }

  async markFailed(record: ManagedStudioInstance, reason: string): Promise<ManagedStudioInstance> {
    if (
      record.closedAt !== undefined ||
      record.state === 'failed' ||
      record.state === 'exited'
    ) return record;
    record.state = 'failed';
    record.failedAt = Date.now();
    record.failureReason = reason;
    this.clearConnectionTimer(record);
    this.clearLaunchCompletionTimer(record);
    const control = record.recordId
      ? this.launchControls.get(record.recordId)
      : undefined;
    if (record.processAuthorizationState !== 'released' && control) {
      try {
        await control.abort();
        const exitedAt = Date.now();
        record.exitedAt = exitedAt;
        record.closedAt = exitedAt;
        record.processObservationStatus = 'not_running';
        record.lastProcessObservationAt = exitedAt;
        record.lastSuccessfulProcessObservationAt = exitedAt;
        this.cleanupManagedRecord(record);
        this.markClosedInMemory(record);
      } catch (error) {
        record.failureReason += ` Exact suspended-process cleanup also failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
    await this.persist(record);
    return record;
  }

  async refresh(
    record: ManagedStudioInstance,
    providedSnapshot?: StudioProcessSnapshot,
  ): Promise<ManagedStudioInstance> {
    if (record.closedAt !== undefined) return record;
    const snapshot = providedSnapshot ?? (await this.getProcessSnapshot());
    await this.applyProcessObservation(
      record,
      this.observeRecord(record, snapshot),
    );
    if (record.closedAt !== undefined) return record;

    if (
      record.state === "launching" &&
      record.connectionDeadlineAt !== undefined &&
      Date.now() >= record.connectionDeadlineAt
    ) {
      return this.markFailed(
        record,
        "Studio launched, but the MCP plugin did not connect before timeout.",
      );
    }
    return record;
  }

  async launch(options: StudioLaunchOptions): Promise<ManagedStudioInstance> {
    const previous = this.launchQueue;
    let release!: () => void;
    this.launchQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await this.launchSerialized(options);
    } finally {
      release();
    }
  }

  private async launchSerialized(options: StudioLaunchOptions): Promise<ManagedStudioInstance> {
    const initialSnapshot = await this.getProcessSnapshot(true);
    await this.sweepRegistry(initialSnapshot);
    const processEnvironment = parseStudioProcessEnvironmentPatch(options.processEnvironment);
    const studioWorkingDirectory = parseStudioWorkingDirectory(options.studioWorkingDirectory);
    if (
      options.studioExecutable !== undefined &&
      (typeof options.studioExecutable !== 'string' ||
        options.studioExecutable.length === 0 ||
        options.studioExecutable.includes('\0'))
    ) {
      throw new Error('studio_executable must be a non-empty string without null characters.');
    }
    const lifecycleCapabilities = this.getLifecycleCapabilities();
    if (options.requireProcessIdentity && !lifecycleCapabilities.processIdentity.supported) {
      throw new StudioLaunchPreDispatchError(lifecycleCapabilities);
    }
    const preparedOptions = prepareStudioLaunchOptions(options);
    const bootId = await this.getCurrentBootId();
    const before = new Set(initialSnapshot.status === 'ok' ? initialSnapshot.processes.map((proc) => proc.Id) : []);
    const exe = preparedOptions.studioExecutable ??
      (this.processAdapter.resolveStudioExe ? await this.processAdapter.resolveStudioExe() : await resolveStudioExeAsync());
    const args = await Promise.all(buildStudioLaunchArgs(preparedOptions).map(toStudioLaunchArgAsync));
    const spawnOptions: Parameters<typeof spawn>[2] = {
      cwd: studioWorkingDirectory ??
        (isWsl() && existsSync('/mnt/c/Windows') ? '/mnt/c/Windows' : process.cwd()),
      detached: true,
      stdio: 'ignore',
      ...(processEnvironment ? { env: patchedProcessEnvironment(processEnvironment) } : {}),
    };
    let proc: StudioChildProcess;
    try {
      if (this.processAdapter.spawnStudio) {
        proc = await this.processAdapter.spawnStudio(exe, args, spawnOptions);
      } else if (
        lifecycleCapabilities.processIdentity.launcher === 'windows-retained' ||
        lifecycleCapabilities.processIdentity.launcher === 'wsl-windows-retained'
      ) {
        proc = await this.windowsStudioLauncher(
          exe,
          args,
          processEnvironment,
          studioWorkingDirectory,
        );
      } else if (lifecycleCapabilities.processIdentity.launcher === 'wine-retained') {
        const wineLauncher = (this.platformCapabilities ?? getStudioPlatformCapabilities()).wineLauncher;
        if (!wineLauncher) throw new Error('The Wine Studio launcher path is unavailable.');
        proc = await spawnWineStudio(wineLauncher, exe, args, spawnOptions, {
          logDir: path.join(this.registry.dir, 'wine-launches'),
        });
      } else {
        const child = spawn(exe, args, spawnOptions);
        proc = {
          pid: child.pid,
          nativePid: child.pid,
          unref: () => child.unref(),
          onExit: (listener) => { child.once('exit', listener); },
          onError: (listener) => { child.once('error', listener); },
        };
      }
    } catch (error) {
      cleanupManagedBaseplateFiles({ source: preparedOptions.source, localPlaceFile: preparedOptions.localPlaceFile });
      throw error;
    }

    if (
      options.requireProcessIdentity &&
      (!Number.isSafeInteger(proc.nativePid) ||
        (proc.nativePid ?? 0) <= 0 ||
        proc.nativeStartedAt === undefined ||
        !/^[1-9]\d*$/u.test(proc.nativeStartedAt) ||
        !proc.authorize ||
        !proc.release ||
        !proc.abort)
    ) {
      const reason = 'Studio launcher did not return an exact creation identity and suspended-process control handles.';
      let abortError: unknown;
      try {
        if (proc.abort) {
          await proc.abort();
        } else if (proc.nativePid && proc.nativeStartedAt) {
          await this.closeProcess(proc.nativePid, proc.nativeStartedAt);
        } else {
          throw new Error('the process adapter did not retain an abort handle or exact process identity');
        }
      } catch (error) {
        abortError = error;
      }
      cleanupManagedBaseplateFiles({ source: preparedOptions.source, localPlaceFile: preparedOptions.localPlaceFile });
      const abortDetail = abortError
        ? ` Exact child cleanup also failed: ${abortError instanceof Error ? abortError.message : String(abortError)}`
        : ' The owned process was stopped.';
      throw new Error(`${reason}${abortDetail}`);
    }

    if (!options.requireProcessIdentity && proc.authorize) {
      try {
        await proc.authorize();
        await proc.release?.();
      } catch (error) {
        try {
          await proc.abort?.();
        } finally {
          cleanupManagedBaseplateFiles({ source: preparedOptions.source, localPlaceFile: preparedOptions.localPlaceFile });
        }
        throw error;
      }
    }

    const launchedAt = Date.now();
    const record: ManagedStudioInstance = {
      recordId: randomUUID(),
      source: options.source,
      nativeProcessId: proc.nativePid,
      nativeProcessStartedAt: proc.nativeStartedAt,
      spawnPid: proc.pid,
      exe,
      args,
      placeId: preparedOptions.placeId,
      universeId: preparedOptions.universeId,
      placeVersion: preparedOptions.placeVersion,
      localPlaceFile: preparedOptions.localPlaceFile,
      studioWorkingDirectory,
      launchedAt,
      connectionDeadlineAt: options.requireProcessIdentity
        ? undefined
        : launchedAt + (options.connectionTimeoutMs ?? 120000),
      state: 'launching',
      ownerPid: process.pid,
      bootId,
      deleteLocalPlaceFileOnClose: options.source === 'baseplate',
      processAuthorizationState: options.requireProcessIdentity && proc.authorize && proc.release
        ? 'pending'
        : 'released',
      processObservationStatus: 'running',
      lastProcessObservationAt: launchedAt,
      lastSuccessfulProcessObservationAt: launchedAt,
      consecutiveConfirmedMisses: 0,
    };
    this.pending.add(record);
    try {
      // Persist before returning control to the child-process lifecycle. Once
      // Studio exists, callers must always have a durable launch_id with which
      // to inspect or close it.
      await this.persist(record);
      if (
        record.recordId &&
        record.processAuthorizationState === 'pending' &&
        proc.authorize &&
        proc.release &&
        proc.abort
      ) {
        this.launchControls.set(record.recordId, {
          authorize: proc.authorize,
          release: proc.release,
          abort: proc.abort,
        });
        this.armLaunchCompletionTimer(record);
      }
    } catch (error) {
      this.pending.delete(record);
      const processId = record.nativeProcessId ?? record.spawnPid;
      let stopError: unknown;
      try {
        if (proc.abort) {
          await proc.abort();
        } else if (processId) {
          await this.closeProcess(processId, record.nativeProcessStartedAt);
        }
      } catch (caught) {
        stopError = caught;
      }
      cleanupManagedBaseplateFiles(record);
      const detail = error instanceof Error ? error.message : String(error);
      const cleanupDetail = stopError
        ? ` The newly launched process could not be stopped: ${stopError instanceof Error ? stopError.message : String(stopError)}`
        : '';
      throw new Error(`Studio launched, but its managed-instance record could not be persisted: ${detail}.${cleanupDetail}`);
    }
    proc.unref();

    proc.onExit?.((code, signal) => {
      this.runInBackground('persisting a Studio process exit', this.markProcessExited(
        record,
        code ?? undefined,
        signal
          ? `Studio process exited from signal ${signal}.`
          : record.instanceId
            ? 'Studio process exited.'
            : 'Studio process exited before the MCP plugin connected.',
      ));
    });
    proc.onError?.((error) => {
      this.runInBackground(
        'persisting a Studio process launch failure',
        this.markFailed(record, `Studio process failed to start: ${error.message}`),
      );
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && record.nativeProcessId === undefined) {
      const snapshot = await this.getProcessSnapshot(true);
      const created = snapshot.status === 'ok'
        ? snapshot.processes.find((candidate) => !before.has(candidate.Id))
        : undefined;
      if (created) {
        record.nativeProcessId = created.Id;
        record.nativeProcessStartedAt = created.StartTimeUtcFileTime;
        await this.persist(record);
        break;
      }
      await delay(250);
    }

    if (record.nativeProcessId === undefined && process.platform !== 'win32' && !isWsl()) {
      record.nativeProcessId = proc.pid;
      await this.persist(record);
    }

    if (record.nativeProcessId !== undefined && record.nativeProcessStartedAt === undefined) {
      const snapshot = await this.getProcessSnapshot(true);
      const nativeProcess = snapshot.status === 'ok'
        ? snapshot.processes.find((candidate) => candidate.Id === record.nativeProcessId)
        : undefined;
      if (nativeProcess?.StartTimeUtcFileTime !== undefined) {
        record.nativeProcessStartedAt = nativeProcess.StartTimeUtcFileTime;
        await this.persist(record);
      }
    }

    this.startCoordinator(record);

    return record;
  }

  async closeByLaunchId(launchId: string): Promise<ManagedStudioCloseResult> {
    const record = await this.getByLaunchId(launchId);
    if (!record) return { status: 'not_found', launchId };
    if (record.closedAt !== undefined) {
      return { status: 'already_closed', launchId, instanceId: record.instanceId };
    }
    return this.close(record);
  }

  async closeByInstanceId(instanceId: string): Promise<ManagedStudioCloseResult> {
    const snapshot = await this.getProcessSnapshot(true);
    await this.sweepRegistry(snapshot);
    const memoryRecord = this.managedByInstanceId.get(instanceId);
    if (memoryRecord) return this.close(memoryRecord);

    const registryRecord = await this.registry.findAnyByInstanceId(instanceId);
    if (!registryRecord) {
      return { status: 'not_found', instanceId };
    }

    if (registryRecord.closedAt !== undefined) {
      this.cleanupManagedRecord(registryRecord);
      await this.registry.logEvent({
        event: 'registry_close_already_stopped',
        recordId: registryRecord.recordId,
        instanceId: registryRecord.instanceId,
        source: registryRecord.source,
        reason: 'closed_at_present',
        action: 'retained_terminal_record_and_cleaned_baseplate',
      });
      return { status: 'already_closed', launchId: registryRecord.recordId, instanceId };
    }

    return this.close(this.fromRegistryRecord(registryRecord));
  }

  async close(
    record: ManagedStudioInstance,
  ): Promise<ManagedStudioCloseResult> {
    if (record.closedAt !== undefined) {
      return {
        status: "already_closed",
        launchId: record.recordId,
        instanceId: record.instanceId,
      };
    }
    let deadline = Date.now() + this.closeTimeoutMs;
    const processId = record.nativeProcessId ?? record.spawnPid;
    if (!processId) {
      throw new Error(
        `Cannot close ${record.instanceId ?? "Studio launch"} because its process id was not detected.`,
      );
    }
    const control = record.recordId
      ? this.launchControls.get(record.recordId)
      : undefined;

    const abort = record.processAuthorizationState !== 'released' && control
      ? () => control.abort()
      : undefined;
    // Retained handles already identify the exact owned child. An enumeration
    // outage must not prevent aborting it, nor swallow a failed abort.
    if (!abort) {
      let snapshot: StudioProcessSnapshot;
      try {
        snapshot = await beforeCloseDeadline(
          () => this.readProcessSnapshot(deadline - Date.now()), deadline, processId,
        );
      } catch (error) {
        if (error instanceof StudioCloseVerificationError) {
          await this.applyProcessObservation(record, error.observation);
        }
        throw error;
      }
      const observation = this.observeRecord(record, snapshot);
      if (observation.status === 'unknown') {
        await this.applyProcessObservation(record, observation);
        throw new Error(
          `Cannot verify the managed Studio process because process observation failed: ${observation.error}`,
        );
      }
      if (observation.status === 'not_running') {
        await this.markProcessExited(
          record,
          undefined,
          observation.reason === 'identity_mismatch'
            ? 'Studio process identity changed; the retained PID was not reused.'
            : record.failureReason,
        );
        await this.registry.logEvent({
          event: 'registry_close_already_stopped',
          recordId: record.recordId,
          instanceId: record.instanceId,
          source: record.source,
          reason: observation.reason === 'identity_mismatch' ? 'identity_mismatch' : 'pid_not_running',
          action: 'marked_closed_and_cleaned_baseplate',
        });
        return {
          status: 'already_closed',
          launchId: record.recordId,
          instanceId: record.instanceId,
        };
      }
    }

    // Listing the edit's test windows does not consume the close budget either.
    const listStarted = Date.now();
    const testWindows = await this.playtestProcessesOfEdit(processId, record.nativeProcessStartedAt);
    deadline += Date.now() - listStarted;
    // Never cut an automatic sign-in short (see studio-sign-in.ts). The wait is
    // bounded separately and does not consume the close budget.
    if (!abort) deadline = await this.beforeStudioStop(record.nativeProcessStartedAt, deadline);
    try {
      await this.closeProcess(
        processId,
        record.nativeProcessStartedAt,
        abort,
        deadline,
      );
    } catch (error) {
      if (error instanceof StudioCloseVerificationError) {
        await this.applyProcessObservation(record, error.observation);
        throw error;
      }
      if (abort) throw error;
      const retry = await beforeCloseDeadline(
        () => this.readProcessSnapshot(deadline - Date.now()), deadline, processId,
      );
      const retryObservation = this.observeRecord(record, retry);
      await this.applyProcessObservation(record, retryObservation);
      if (
        retryObservation.status === "running" ||
        retryObservation.status === "unknown"
      )
        throw error;
      await this.registry.logEvent({
        event: "registry_close_already_stopped",
        recordId: record.recordId,
        instanceId: record.instanceId,
        source: record.source,
        reason: "stop_raced_with_exit",
        action: "marked_closed_and_cleaned_baseplate",
      });
      await this.markProcessExited(record, undefined, record.failureReason);
      return {
        status: "already_closed",
        launchId: record.recordId,
        instanceId: record.instanceId,
      };
    }

    await this.closeOrphanedPlaytestProcesses(testWindows);
    const closedAt = Date.now();
    record.closedAt = closedAt;
    record.exitedAt = record.exitedAt ?? closedAt;
    if (record.state !== "failed") record.state = "exited";
    record.processObservationStatus = "not_running";
    record.lastProcessObservationAt = closedAt;
    record.lastSuccessfulProcessObservationAt = closedAt;
    record.lastProcessObservationError = undefined;
    this.cleanupManagedRecord(record);
    this.markClosedInMemory(record);
    await this.persist(record);
    return {
      status: "closed",
      launchId: record.recordId,
      instanceId: record.instanceId,
    };
  }

  async closeConnectedInstance(instance: ConnectedStudioInstance): Promise<void> {
    let deadline = Date.now() + this.closeTimeoutMs;
    const snapshot = await beforeCloseDeadline(
      () => this.readProcessSnapshot(deadline - Date.now()), deadline, 0,
    );
    if (snapshot.status === 'error') {
      throw new Error(`Could not enumerate Studio processes: ${snapshot.error}`);
    }
    const process = this.findProcessForConnectedInstance(instance, snapshot.processes);
    if (!process) {
      throw new Error(`Could not find a Studio process for connected instance "${instance.instanceId}".`);
    }
    const listStarted = Date.now();
    const testWindows = await this.playtestProcessesOfEdit(process.Id, process.StartTimeUtcFileTime);
    deadline += Date.now() - listStarted;
    deadline = await this.beforeStudioStop(process.StartTimeUtcFileTime, deadline);
    await this.closeProcess(process.Id, process.StartTimeUtcFileTime, undefined, deadline);
    await this.closeOrphanedPlaytestProcesses(testWindows);
  }

  /**
   * The test windows (multiplayer Server and clients) of the edit Studio behind
   * a connected instance, found by process rather than by connected plugins: a
   * window whose plugin is still loading, or never connects, is listed too.
   */
  async listPlaytestProcesses(instance: ConnectedStudioInstance): Promise<PlaytestProcessListing> {
    const snapshot = await this.readProcessTreeSnapshot();
    if (snapshot.status === 'unavailable') return snapshot;
    if (snapshot.status === 'error') {
      return { status: 'error', error: `Could not list Studio processes: ${snapshot.error}` };
    }
    const edit = await this.findEditProcessNode(instance, snapshot.processes);
    if ('reason' in edit) return { status: 'unavailable', reason: edit.reason };
    return { status: 'ok', editProcessId: edit.Id, processes: findPlaytestProcesses(edit, snapshot.processes) };
  }

  /** Ends each listed test window by exact identity and verifies that it exited. */
  async closePlaytestProcesses(
    processes: PlaytestProcess[],
    timeoutMs = this.closeTimeoutMs,
  ): Promise<PlaytestProcessCloseResult> {
    if (processes.length === 0) return { closed: [], remaining: [] };
    let deadline = Date.now() + timeoutMs;
    const settleSignIn = this.settleSignIn;
    if (settleSignIn) {
      // Test windows do not sign in, so this costs a log scan; never cut a sign-in short anyway.
      const waitStarted = Date.now();
      await Promise.all(processes.map((entry) => settleSignIn(entry.startedAt).catch((error: unknown) => {
        console.error(`[studio] Could not check Studio sign-in before closing: ${error instanceof Error ? error.message : String(error)}`);
      })));
      deadline += Date.now() - waitStarted;
    }

    this.cachedSnapshot = undefined;
    const stopErrors: string[] = [];
    if (this.processAdapter.stopProcess) {
      for (const entry of processes) {
        try {
          await this.processAdapter.stopProcess(entry.pid, entry.startedAt);
        } catch (error) {
          stopErrors.push(`${entry.pid}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else if (process.platform === 'win32' || isWsl()) {
      try {
        const remaining = Math.max(1, deadline - Date.now());
        await beforeCloseDeadline(
          () => powershellAsync(buildWindowsStudioStopManyScript(processes, credentialLockWaitMs(remaining)), 0),
          deadline, processes[0].pid,
        );
      } catch (error) {
        stopErrors.push(error instanceof Error ? error.message : String(error));
      }
    } else {
      return { closed: [], remaining: processes, error: 'Test windows can be closed by process only on Windows and WSL.' };
    }

    for (;;) {
      // A stop that used most of the budget still leaves verification time to answer.
      const snapshot = await this.readProcessTreeSnapshot(Math.max(5000, deadline - Date.now()));
      if (snapshot.status !== 'ok') {
        return {
          closed: [],
          remaining: processes,
          error: `Could not verify that test windows exited: ${snapshot.status === 'error' ? snapshot.error : snapshot.reason}`,
        };
      }
      const remaining = processes.filter((entry) => snapshot.processes.some((node) =>
        node.Id === entry.pid && node.StartTimeUtcFileTime === entry.startedAt));
      if (remaining.length === 0 || Date.now() >= deadline) {
        return {
          closed: processes.filter((entry) => !remaining.includes(entry)),
          remaining,
          ...(remaining.length > 0 ? {
            error: stopErrors.length > 0
              ? `Could not close test windows: ${stopErrors.join('; ')}`
              : `Timed out closing test windows ${remaining.map((entry) => entry.pid).join(', ')}.`,
          } : {}),
        };
      }
      await delay(Math.min(250, Math.max(1, deadline - Date.now())));
    }
  }

  // The test windows of one exact edit Studio process; empty when they cannot be listed.
  private async playtestProcessesOfEdit(processId: number, startedAt: string | undefined): Promise<PlaytestProcess[]> {
    // Without its creation time a PID (perhaps a WSL spawn PID) names no exact Windows process.
    if (startedAt === undefined) return [];
    const snapshot = await this.readProcessTreeSnapshot();
    if (snapshot.status !== 'ok') return [];
    const edit = snapshot.processes.find((node) => node.Id === processId && node.StartTimeUtcFileTime === startedAt);
    return edit ? findPlaytestProcesses(edit, snapshot.processes) : [];
  }

  // Closing an edit Studio does not end the test windows it started.
  private async closeOrphanedPlaytestProcesses(processes: PlaytestProcess[]): Promise<void> {
    if (processes.length === 0) return;
    const result = await this.closePlaytestProcesses(processes);
    if (result.error) console.error(`[studio] ${result.error}`);
  }

  private async findEditProcessNode(
    instance: ConnectedStudioInstance,
    processes: StudioProcessNode[],
  ): Promise<StudioProcessNode | { reason: string }> {
    const record = this.managedByInstanceId.get(instance.instanceId) ?? await (async () => {
      const registryRecord = await this.registry.findAnyByInstanceId(instance.instanceId);
      return registryRecord ? this.fromRegistryRecord(registryRecord) : undefined;
    })();
    if (record && record.closedAt === undefined && record.nativeProcessId !== undefined) {
      if (record.nativeProcessStartedAt === undefined) {
        return { reason: 'The managed edit Studio has no recorded process creation time.' };
      }
      const edit = processes.find((node) => node.Id === record.nativeProcessId &&
        node.StartTimeUtcFileTime === record.nativeProcessStartedAt);
      return edit ?? { reason: 'The managed edit Studio process is not running.' };
    }
    const edits = processes.filter((node) => playtestProcessRole(node.CommandLine) === undefined);
    let match: StudioProcessInfo | undefined;
    try {
      // Only a window title names this edit: a sole local Studio could be
      // another machine's, when the bridge accepts remote plugins.
      match = this.findProcessForConnectedInstance(instance, edits, { requireTitleMatch: true });
    } catch (error) {
      return { reason: error instanceof Error ? error.message : String(error) };
    }
    const edit = match === undefined ? undefined : edits.find((node) => node.Id === match.Id);
    return edit ?? { reason: `Could not find the edit Studio process for connected instance "${instance.instanceId}".` };
  }

  private async readProcessTreeSnapshot(timeoutMs = 15000): Promise<StudioProcessTreeSnapshot> {
    try {
      if (this.processAdapter.observeStudioProcessTree) return await this.processAdapter.observeStudioProcessTree();
      // A custom adapter owns process observation; never read the real host behind it.
      if (this.processAdapter.observeStudioProcesses || this.processAdapter.listStudioProcesses) {
        return { status: 'unavailable', reason: 'The configured Studio process adapter does not report parent processes.' };
      }
      if (/^(0|off|false)$/iu.test(process.env.ROBLOX_STUDIO_TEST_WINDOW_CLEANUP ?? '')) {
        return { status: 'unavailable', reason: 'Test window tracking is turned off (ROBLOX_STUDIO_TEST_WINDOW_CLEANUP).' };
      }
      return await observeStudioProcessTree(Math.max(1, timeoutMs));
    } catch (error) {
      return { status: 'error', observedAt: Date.now(), error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async beforeStudioStop(startedAt: string | undefined, deadline: number): Promise<number> {
    if (!this.settleSignIn || startedAt === undefined || !/^[1-9]\d*$/u.test(startedAt)) return deadline;
    const waitStarted = Date.now();
    try {
      await this.settleSignIn(startedAt);
    } catch (error) {
      // Log inspection is best-effort; it must never prevent a requested close.
      console.error(`[studio] Could not check Studio sign-in before closing: ${error instanceof Error ? error.message : String(error)}`);
    }
    return deadline + (Date.now() - waitStarted);
  }

  private async closeProcess(
    processId: number,
    startedAt?: string,
    stop?: () => unknown | Promise<unknown>,
    deadline = Date.now() + this.closeTimeoutMs,
  ): Promise<void> {
    this.cachedSnapshot = undefined;
    await beforeCloseDeadline(async () => {
      if (stop) {
        await stop();
      } else if (this.processAdapter.stopProcess) {
        await this.processAdapter.stopProcess(processId, startedAt);
      } else if (process.platform === 'win32' || isWsl()) {
        if (startedAt === undefined) {
          throw new Error('Cannot stop a Windows Studio process without its creation-time identity.');
        }
        await stopWindowsStudio(processId, startedAt, Math.max(1, deadline - Date.now()));
      } else if (isWineHost()) {
        if (startedAt === undefined) {
          throw new Error('Cannot stop a Wine Studio process without its creation-time identity.');
        }
        await stopWineStudio(processId, startedAt, Math.max(1, deadline - Date.now()), undefined, {
          launcher: (this.platformCapabilities ?? getStudioPlatformCapabilities()).wineLauncher,
        });
      } else {
        try {
          process.kill(processId, 'SIGTERM');
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error;
        }
      }
    }, deadline, processId);

    // Sending a signal (or completing an adapter's stop request) is not proof of
    // exit. Never use plugin connectivity, cached, or pre-stop observations here.
    for (;;) {
      const observation = await beforeCloseDeadline(
        () => this.observeClosingProcess(processId, startedAt, deadline), deadline, processId,
      );
      if (observation.status === 'not_running') return;
      if (observation.status === 'unknown') {
        throw new StudioCloseVerificationError(
          `Could not verify Studio process ${processId} termination: ${observation.error}`,
          observation,
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new StudioCloseVerificationError(
          `Timed out closing Studio process ${processId}: the process is still running. Close can be retried.`,
          observation,
        );
      }
      await delay(Math.min(100, remaining));
      if (Date.now() >= deadline) {
        throw new StudioCloseVerificationError(
          `Timed out closing Studio process ${processId}: the process is still running. Close can be retried.`,
          observation,
        );
      }
    }
  }

  private async observeClosingProcess(
    processId: number,
    startedAt: string | undefined,
    deadline: number,
  ): Promise<ManagedProcessObservation> {
    // macOS enumeration is name-filtered. Check the actual PID so disappearance
    // from pgrep output cannot masquerade as process termination.
    if (process.platform === 'darwin' &&
        !this.processAdapter.observeStudioProcesses && !this.processAdapter.listStudioProcesses) {
      return observePosixProcess(processId);
    }
    const snapshot = await this.readProcessSnapshot(Math.max(1, deadline - Date.now()));
    if (snapshot.status === 'error') {
      return { status: 'unknown', observedAt: snapshot.observedAt, error: snapshot.error };
    }
    const target = snapshot.processes.find((candidate) => candidate.Id === processId);
    if (!target) return { status: 'not_running', observedAt: snapshot.observedAt, reason: 'missing' };
    if (startedAt !== undefined && target.StartTimeUtcFileTime !== startedAt) {
      if (target.StartTimeUtcFileTime === undefined) {
        return { status: 'unknown', observedAt: snapshot.observedAt, error: 'Process creation-time identity is unavailable.' };
      }
      return { status: 'not_running', observedAt: snapshot.observedAt, reason: 'identity_mismatch' };
    }
    return { status: 'running', observedAt: snapshot.observedAt };
  }

  private findProcessForConnectedInstance(
    instance: ConnectedStudioInstance,
    processes: StudioProcessInfo[],
    { requireTitleMatch = false }: { requireTitleMatch?: boolean } = {},
  ): StudioProcessInfo | undefined {
    if (processes.length === 0) return undefined;
    if (processes.length === 1 && !requireTitleMatch) return processes[0];

    const names = [instance.dataModelName, instance.placeName]
      .map((name) => name.trim())
      .filter((name, index, all) => name.length > 0 && all.indexOf(name) === index);

    const candidates = processes.filter((proc) => {
      const title = (proc.MainWindowTitle ?? '').trim();
      if (!title) return false;
      return names.some((name) =>
        title === `${name} - Roblox Studio` ||
        title.startsWith(`${name} - `) ||
        title.startsWith(`${name} (`),
      );
    });

    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      throw new Error(`Multiple Studio processes matched connected instance "${instance.instanceId}".`);
    }
    return undefined;
  }

  private async getProcessSnapshot(force = false): Promise<StudioProcessSnapshot> {
    const now = Date.now();
    if (!force && this.snapshotCacheMs > 0 && this.cachedSnapshot && now - this.cachedSnapshot.observedAt <= this.snapshotCacheMs) {
      return this.cachedSnapshot;
    }
    if (this.snapshotInFlight) return this.snapshotInFlight;
    this.snapshotInFlight = (async () => {
      try {
        const snapshot = await this.readProcessSnapshot();
        this.cachedSnapshot = snapshot;
        return snapshot;
      } finally {
        this.snapshotInFlight = undefined;
      }
    })();
    return this.snapshotInFlight;
  }

  private async readProcessSnapshot(timeoutMs = 15000): Promise<StudioProcessSnapshot> {
    try {
      if (this.processAdapter.observeStudioProcesses) {
        return await this.processAdapter.observeStudioProcesses();
      }
      if (this.processAdapter.listStudioProcesses) {
        const observedAt = Date.now();
        const processes = await this.processAdapter.listStudioProcesses();
        return { status: 'ok', observedAt, processes };
      }
      return await observeStudioProcesses(Math.max(1, timeoutMs));
    } catch (error) {
      return {
        status: 'error',
        observedAt: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async getCurrentBootId(): Promise<string> {
    return this.processAdapter.currentBootId
      ? await this.processAdapter.currentBootId()
      : currentBootIdAsync();
  }

  private async registrySweepOptions(
    snapshot: StudioProcessSnapshot,
  ): Promise<RegistrySweepOptions> {
    return {
      currentBootId: await this.getCurrentBootId(),
      observeProcess: (record) =>
        this.observeRecord(this.fromRegistryRecord(record), snapshot),
      cleanupRecord: (record) => {
        if (
          record.processAuthorizationState !== "released" &&
          this.launchControls.has(record.recordId)
        )
          return;
        this.cleanupManagedRecord(record);
      },
      confirmedExitMisses: this.confirmedExitMisses,
      confirmedExitGraceMs: this.confirmedExitGraceMs,
    };
  }

  private isOrphanedUnreleasedLaunch(
    registryRecord: ManagedInstanceRegistryRecord,
    currentBootId: string,
  ): boolean {
    const ownerPid = registryRecord.ownerPid;
    return !(
      registryRecord.processAuthorizationState === "released" ||
      this.launchControls.has(registryRecord.recordId) ||
      registryRecord.bootId !== currentBootId ||
      ownerPid === undefined ||
      (ownerPid !== process.pid && isProcessAlive(ownerPid))
    );
  }

  // A broker that dies between spawn and authorization leaves its Wine launch
  // gate stopped. The gate is /bin/sh, not Studio, so the orphan cleanup below
  // never sees it in a Studio snapshot.
  private async reapOrphanedWineLaunchGates(currentBootId: string): Promise<void> {
    if (this.getLifecycleCapabilities().processIdentity.launcher !== 'wine-retained') return;
    for (const registryRecord of await this.registry.listOpenUnchecked()) {
      const processId = registryRecord.nativeProcessId;
      const startedAt = registryRecord.nativeProcessStartedAt;
      if (
        registryRecord.processAuthorizationState !== 'pending' ||
        !processId ||
        !startedAt ||
        !this.isOrphanedUnreleasedLaunch(registryRecord, currentBootId)
      ) {
        continue;
      }
      try {
        if (killOrphanedWineLaunchGate(processId, startedAt)) {
          console.error(`[studio] Killed Wine launch gate ${processId}, left stopped by a broker that exited before authorizing it.`);
        }
      } catch (error) {
        console.error(`[studio] Could not check orphaned Wine launch gate ${processId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async sweepRegistry(snapshot: StudioProcessSnapshot): Promise<void> {
    const sweepOptions = await this.registrySweepOptions(snapshot);
    await this.reapOrphanedWineLaunchGates(sweepOptions.currentBootId);
    await this.registry.sweep(sweepOptions);
    const persisted = await this.registry.listOpenUnchecked();
    for (const candidate of persisted) {
      if (!this.isOrphanedUnreleasedLaunch(candidate, sweepOptions.currentBootId)) continue;
      // The owner may have completed and dropped its handle (or exited)
      // since listOpenUnchecked took this snapshot. Check before stopping it.
      const current = await this.registry.findAnyByRecordId(candidate.recordId);
      if (!current || current.closedAt !== undefined || !this.isOrphanedUnreleasedLaunch(current, sweepOptions.currentBootId)) continue;
      const record = this.fromRegistryRecord(current);
      if (this.observeRecord(record, snapshot).status !== "running") continue;
      const processId = record.nativeProcessId ?? record.spawnPid;
      if (!processId || !record.nativeProcessStartedAt) {
        record.state = "failed";
        record.failedAt = Date.now();
        record.failureReason =
          "Orphaned unreleased Studio launch has no exact process identity for cleanup.";
        await this.persist(record);
        continue;
      }
      try {
        await this.closeProcess(processId, record.nativeProcessStartedAt);
        const closedAt = Date.now();
        record.state = "failed";
        record.failedAt = closedAt;
        record.failureReason =
          "Orphaned unreleased Studio launch was stopped after its broker owner exited.";
        record.exitedAt = closedAt;
        record.closedAt = closedAt;
        record.processObservationStatus = "not_running";
        record.lastProcessObservationAt = closedAt;
        record.lastSuccessfulProcessObservationAt = closedAt;
        this.cleanupManagedRecord(record);
        await this.persist(record);
      } catch (error) {
        record.state = "failed";
        record.failedAt = Date.now();
        record.failureReason = `Failed to stop orphaned unreleased Studio launch: ${
          error instanceof Error ? error.message : String(error)
        }`;
        await this.persist(record);
      }
    }
  }

  private observeRecord(record: ManagedStudioInstance, snapshot: StudioProcessSnapshot): ManagedProcessObservation {
    if (snapshot.status === 'error') {
      return { status: 'unknown', observedAt: snapshot.observedAt, error: snapshot.error };
    }
    const processId = record.nativeProcessId ?? record.spawnPid;
    if (!processId) return { status: 'running', observedAt: snapshot.observedAt };
    const studioProcess = snapshot.processes.find((candidate) => candidate.Id === processId);
    if (!studioProcess) {
      // Until authorization execs Studio in it, a Wine launch is a gate shell
      // that Studio enumeration never lists, so its absence there is no
      // evidence of an exit. Check the gate itself instead: it can die before
      // the exit listener is attached, so the listener alone is not enough.
      if (
        record.processAuthorizationState === 'pending' &&
        record.recordId !== undefined &&
        this.launchControls.has(record.recordId) &&
        this.getLifecycleCapabilities().processIdentity.launcher === 'wine-retained' &&
        record.nativeProcessStartedAt !== undefined &&
        readWineProcessStartTime(processId) === record.nativeProcessStartedAt
      ) {
        return { status: 'running', observedAt: snapshot.observedAt };
      }
      if (process.platform === 'darwin' &&
          !this.processAdapter.observeStudioProcesses && !this.processAdapter.listStudioProcesses) {
        const observation = observePosixProcess(processId);
        return observation.status === 'running'
          ? { status: 'unknown', observedAt: observation.observedAt, error: `Studio PID ${processId} is still alive but missing from process enumeration.` }
          : observation;
      }
      return { status: 'not_running', observedAt: snapshot.observedAt, reason: 'missing' };
    }
    if (record.nativeProcessStartedAt !== undefined && studioProcess.StartTimeUtcFileTime === undefined) {
      return { status: 'unknown', observedAt: snapshot.observedAt, error: 'Process creation-time identity is unavailable.' };
    }
    return this.verifyProcessForRecord(record, studioProcess)
      ? { status: 'running', observedAt: snapshot.observedAt }
      : { status: 'not_running', observedAt: snapshot.observedAt, reason: 'identity_mismatch' };
  }

  private verifyProcessForRecord(record: ManagedStudioInstance, studioProcess: StudioProcessInfo): boolean {
    const processName = `${studioProcess.Name ?? ''} ${studioProcess.Path ?? ''}`.toLowerCase();
    if (!processName.includes('robloxstudio')) return false;

    if (
      record.nativeProcessStartedAt !== undefined &&
      studioProcess.StartTimeUtcFileTime !== record.nativeProcessStartedAt
    ) {
      return false;
    }

    const processId = record.nativeProcessId ?? record.spawnPid;
    if (record.spawnPid && record.spawnPid === processId && studioProcess.Id === processId) return true;

    const processPath = studioProcess.Path ? path.normalize(studioProcess.Path).toLowerCase() : '';
    const exePath = record.exe ? path.normalize(record.exe).toLowerCase() : '';
    if (processPath && exePath && (processPath === exePath || basenameAny(processPath) === basenameAny(exePath))) {
      return true;
    }

    const commandLine = studioProcess.CommandLine ?? '';
    if (record.localPlaceFile && commandLine.includes(path.basename(record.localPlaceFile))) return true;
    if (record.placeId !== undefined && commandLine.includes(String(record.placeId))) return true;

    return false;
  }

  private cleanupManagedRecord(record: {
    recordId?: string;
    source: string;
    localPlaceFile?: string;
  }) {
    if (record.recordId) this.launchControls.delete(record.recordId);
    if (record.recordId) this.clearLaunchCompletionTimer(record);
    if (record.source !== "baseplate") return;
    cleanupManagedBaseplateFiles({
      source: "baseplate",
      localPlaceFile: record.localPlaceFile,
    });
  }

  private markClosedInMemory(record: ManagedStudioInstance) {
    record.closedAt = record.closedAt ?? Date.now();
    if (record.instanceId) this.managedByInstanceId.delete(record.instanceId);
    this.pending.delete(record);
    this.clearConnectionTimer(record);
    this.clearLaunchCompletionTimer(record);
  }

  private armLaunchCompletionTimer(record: ManagedStudioInstance) {
    if (!record.recordId) return;
    this.clearLaunchCompletionTimer(record);
    const timeout = setTimeout(() => {
      this.runInBackground(
        'aborting an uncompleted Studio launch',
        this.markFailed(
          record,
          'Carbon did not complete Studio launch ownership transfer before timeout.',
        ),
      );
    }, this.launchCompletionTimeoutMs);
    if (typeof timeout === 'object' && 'unref' in timeout) timeout.unref();
    this.launchCompletionTimers.set(record.recordId, timeout);
  }

  private clearLaunchCompletionTimer(record: { recordId?: string }) {
    if (!record.recordId) return;
    const timer = this.launchCompletionTimers.get(record.recordId);
    clearTimeout(timer);
    this.launchCompletionTimers.delete(record.recordId);
  }

  private async markProcessExited(
    record: ManagedStudioInstance,
    exitCode?: number,
    reason?: string,
  ): Promise<ManagedStudioInstance> {
    if (record.closedAt !== undefined) return record;
    const control = record.recordId
      ? this.launchControls.get(record.recordId)
      : undefined;
    let controlFailure: string | undefined;
    if (record.processAuthorizationState !== "released" && control) {
      try {
        await control.abort();
      } catch (error) {
        controlFailure = error instanceof Error ? error.message : String(error);
      }
    }
    const exitedAt = Date.now();
    record.exitedAt = exitedAt;
    record.closedAt = exitedAt;
    if (record.state !== "failed") record.state = "exited";
    record.processObservationStatus = "not_running";
    record.lastProcessObservationAt = exitedAt;
    record.lastSuccessfulProcessObservationAt = exitedAt;
    record.lastProcessObservationError = undefined;
    if (exitCode !== undefined) record.exitCode = exitCode;
    if (reason) record.failureReason = reason;
    if (controlFailure) {
      record.failureReason = [
        record.failureReason,
        `Launch ownership cleanup failed: ${controlFailure}`,
      ]
        .filter(Boolean)
        .join(" ");
    }
    this.cleanupManagedRecord(record);
    this.markClosedInMemory(record);
    await this.persist(record);
    return record;
  }

  private startCoordinator(record: ManagedStudioInstance) {
    if (!record.recordId || record.closedAt !== undefined) return;
    if (record.state === 'launching' && record.connectionDeadlineAt !== undefined) {
      const timeout = setTimeout(() => {
        this.runInBackground(
          'persisting a Studio plugin connection timeout',
          this.markFailed(record, 'Studio launched, but the MCP plugin did not connect before timeout.'),
        );
      }, Math.max(0, record.connectionDeadlineAt - Date.now()));
      if (typeof timeout === 'object' && 'unref' in timeout) timeout.unref();
      this.connectionTimers.set(record.recordId, timeout);
    }
    if (this.coordinatorTimer) return;
    this.coordinatorTimer = setInterval(() => {
      if (this.coordinatorRefresh) return;
      this.coordinatorRefresh = this.refreshOwnedRecords()
        .catch((error) => {
          this.reportBackgroundFailure('refreshing managed Studio records', error);
        })
        .finally(() => {
          this.coordinatorRefresh = undefined;
        });
    }, 5000);
    if (typeof this.coordinatorTimer === 'object' && 'unref' in this.coordinatorTimer) {
      this.coordinatorTimer.unref();
    }
  }

  private clearConnectionTimer(record: ManagedStudioInstance) {
    if (!record.recordId) return;
    const timer = this.connectionTimers.get(record.recordId);
    if (timer) clearTimeout(timer);
    this.connectionTimers.delete(record.recordId);
  }

  private async refreshOwnedRecords(): Promise<void> {
    const snapshot = await this.getProcessSnapshot(true);
    await this.sweepRegistry(snapshot);
    for (const record of [...this.managedByInstanceId.values(), ...this.pending]) {
      await this.refresh(record, snapshot);
    }
  }

  private runInBackground(context: string, operation: Promise<unknown>): void {
    void operation.catch((error) => this.reportBackgroundFailure(context, error));
  }

  private reportBackgroundFailure(context: string, error: unknown): void {
    console.warn(
      `[robloxstudio-mcp] failed while ${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  private async applyProcessObservation(
    record: ManagedStudioInstance,
    observation: ManagedProcessObservation,
  ): Promise<void> {
    if (record.closedAt !== undefined) return;
    const previousObservationAt = record.lastProcessObservationAt;
    // A snapshot can finish after newer evidence was recorded, e.g. one started
    // before this launch existed. Older evidence never overrides newer.
    if (previousObservationAt !== undefined && observation.observedAt < previousObservationAt) return;
    record.lastProcessObservationAt = observation.observedAt;

    if (observation.status === 'unknown') {
      record.processObservationStatus = 'unknown';
      record.lastProcessObservationError = observation.error;
      record.consecutiveConfirmedMisses = 0;
      record.firstConfirmedMissAt = undefined;
      await this.persist(record);
      return;
    }

    record.lastSuccessfulProcessObservationAt = observation.observedAt;
    record.lastProcessObservationError = undefined;
    if (observation.status === 'running') {
      record.processObservationStatus = 'running';
      record.consecutiveConfirmedMisses = 0;
      record.firstConfirmedMissAt = undefined;
      await this.persist(record);
      return;
    }

    // Authorization and the first miss can share a millisecond. Only deduplicate repeated misses.
    const isNewMiss = record.processObservationStatus !== 'not_running' || previousObservationAt !== observation.observedAt;
    record.processObservationStatus = 'not_running';
    if (isNewMiss) {
      record.consecutiveConfirmedMisses = (record.consecutiveConfirmedMisses ?? 0) + 1;
      record.firstConfirmedMissAt ??= observation.observedAt;
    }
    const confirmedAbsent = observation.reason === 'identity_mismatch' || (
      (record.consecutiveConfirmedMisses ?? 0) >= this.confirmedExitMisses &&
      observation.observedAt - (record.firstConfirmedMissAt ?? observation.observedAt) >= this.confirmedExitGraceMs
    );
    if (!confirmedAbsent) {
      await this.persist(record);
      return;
    }
    await this.markProcessExited(
      record,
      undefined,
      observation.reason === 'identity_mismatch'
        ? 'Studio process identity changed; the retained PID was not reused.'
        : record.instanceId
          ? 'Studio process exited.'
          : 'Studio process exited before the MCP plugin connected.',
    );
  }

  private async reconcileFromPositiveEvidence(
    record: ManagedStudioInstance,
    snapshot: StudioProcessSnapshot,
  ): Promise<void> {
    if (record.closedAt === undefined) return;
    if (
      record.failureReason !== 'Studio process exited.' &&
      record.failureReason !== 'Studio process exited before the MCP plugin connected.'
    ) return;
    if (snapshot.status !== 'ok') return;
    const processId = record.nativeProcessId ?? record.spawnPid;
    const studioProcess = processId
      ? snapshot.processes.find((candidate) => candidate.Id === processId)
      : undefined;
    if (!studioProcess || !this.verifyProcessForRecord(record, studioProcess)) return;
    if (record.exitCode !== undefined) return;
    record.closedAt = undefined;
    record.exitedAt = undefined;
    record.failureReason = undefined;
    record.state = record.instanceId ? 'connected' : 'launching';
    record.processObservationStatus = 'running';
    record.lastProcessObservationAt = snapshot.observedAt;
    record.lastSuccessfulProcessObservationAt = snapshot.observedAt;
    record.lastProcessObservationError = undefined;
    record.consecutiveConfirmedMisses = 0;
    record.firstConfirmedMissAt = undefined;
    await this.persist(record);
  }

  private async persist(record: ManagedStudioInstance): Promise<void> {
    const stored = await this.registry.upsert(this.toRegistryRecord(record));
    if (stored.processAuthorizationState === 'released') record.processAuthorizationState = 'released';
  }

  private toRegistryRecord(record: ManagedStudioInstance): ManagedInstanceRegistryRecord {
    if (!record.recordId) throw new Error('Managed Studio record is missing recordId.');
    if (!record.bootId) throw new Error('Managed Studio record is missing bootId.');
    return {
      version: 1,
      recordId: record.recordId,
      instanceId: record.instanceId,
      source: record.source,
      nativeProcessId: record.nativeProcessId,
      nativeProcessStartedAt: record.nativeProcessStartedAt,
      spawnPid: record.spawnPid,
      exe: record.exe,
      args: record.args,
      placeId: record.placeId,
      universeId: record.universeId,
      placeVersion: record.placeVersion,
      localPlaceFile: record.localPlaceFile,
      deleteLocalPlaceFileOnClose: record.deleteLocalPlaceFileOnClose,
      studioWorkingDirectory: record.studioWorkingDirectory,
      launchedAt: record.launchedAt,
      attachedAt: record.connectedAt,
      connectionDeadlineAt: record.connectionDeadlineAt,
      state: record.state,
      failedAt: record.failedAt,
      exitedAt: record.exitedAt,
      exitCode: record.exitCode,
      failureReason: record.failureReason,
      closedAt: record.closedAt,
      ownerPid: record.ownerPid,
      bootId: record.bootId,
      processObservationStatus: record.processObservationStatus,
      processAuthorizationState: record.processAuthorizationState,
      lastProcessObservationAt: record.lastProcessObservationAt,
      lastSuccessfulProcessObservationAt: record.lastSuccessfulProcessObservationAt,
      lastProcessObservationError: record.lastProcessObservationError,
      consecutiveConfirmedMisses: record.consecutiveConfirmedMisses,
      firstConfirmedMissAt: record.firstConfirmedMissAt,
    };
  }

  private fromRegistryRecord(
    record: ManagedInstanceRegistryRecord,
  ): ManagedStudioInstance {
    const state =
      record.state ??
      (record.closedAt !== undefined
        ? "exited"
        : record.instanceId
          ? "connected"
          : "launching");
    return {
      recordId: record.recordId,
      source: record.source as StudioLaunchSource,
      instanceId: record.instanceId,
      nativeProcessId: record.nativeProcessId,
      nativeProcessStartedAt: record.nativeProcessStartedAt,
      spawnPid: record.spawnPid,
      exe: record.exe,
      args: record.args,
      placeId: record.placeId,
      universeId: record.universeId,
      placeVersion: record.placeVersion,
      localPlaceFile: record.localPlaceFile,
      studioWorkingDirectory: record.studioWorkingDirectory,
      launchedAt: record.launchedAt,
      connectionDeadlineAt:
        record.connectionDeadlineAt ??
        (state === "launching" && record.processAuthorizationState === undefined
          ? record.launchedAt + 120000
          : undefined),
      state,
      connectedAt: record.attachedAt,
      failedAt: record.failedAt,
      exitedAt: record.exitedAt,
      exitCode: record.exitCode,
      failureReason: record.failureReason,
      closedAt: record.closedAt,
      ownerPid: record.ownerPid,
      bootId: record.bootId,
      deleteLocalPlaceFileOnClose: record.deleteLocalPlaceFileOnClose,
      processObservationStatus: record.processObservationStatus,
      processAuthorizationState: record.processAuthorizationState ?? "released",
      lastProcessObservationAt: record.lastProcessObservationAt,
      lastSuccessfulProcessObservationAt:
        record.lastSuccessfulProcessObservationAt,
      lastProcessObservationError: record.lastProcessObservationError,
      consecutiveConfirmedMisses: record.consecutiveConfirmedMisses,
      firstConfirmedMissAt: record.firstConfirmedMissAt,
    };
  }
}
