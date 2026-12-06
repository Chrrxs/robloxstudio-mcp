import { spawn } from 'node:child_process';
import { constants } from 'node:os';

/**
 * Set on the server process a relay starts, so it does not relay again.
 * Removed from the server's environment before anything else reads it.
 */
const RELAYED_ENV = 'ROBLOX_STUDIO_BROKER_RELAYED';
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGUSR2'] as const;
/** Longest the relay waits for the server to read end-of-input before exiting. */
const RELAY_EXIT_GRACE_MS = 250;

let behindRelay = false;

/** True in a server process that a stdio relay started. */
export function runningBehindStdioRelay(): boolean {
  return behindRelay;
}

/**
 * Makes this process a stdio relay for a server process in its own session,
 * when the Studio broker should outlive the MCP client.
 *
 * Stdio MCP hosts stop a server by closing its stdin and then killing the
 * process, and some (omp) also SIGKILL its whole process group. The relay is
 * what they kill: it passes stdin, stdout and stderr through, forwards
 * termination signals while the client is attached, and exits as soon as stdin
 * ends. The server it started sees end-of-input and keeps its broker running
 * for as long as Studio, Carbon or HTTP clients use it (see BrokerLifetime).
 *
 * Returns true when this process became the relay; the caller must not start
 * a server then. Returns false in the server process itself, on Windows, and
 * when ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS is 0; a server without a relay exits
 * with its MCP client.
 */
export function startStdioRelayIfNeeded(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[RELAYED_ENV] === '1') {
    delete env[RELAYED_ENV];
    behindRelay = true;
    return false;
  }
  if (process.platform === 'win32' || env.ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS?.trim() === '0') return false;

  const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, [RELAYED_ENV]: '1' },
  });
  // The client may vanish at any time; a failed write here only means it has.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);

  let inputEnded = false;
  const forwardSignal = (signal: NodeJS.Signals) => {
    if (!inputEnded && child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  for (const signal of FORWARDED_SIGNALS) process.on(signal, forwardSignal);

  // End of input is the client letting go: hand it on and leave the server be.
  const releaseServer = () => {
    if (inputEnded) return;
    inputEnded = true;
    process.stdin.unpipe(child.stdin);
    const exit = () => process.exit(0);
    setTimeout(exit, RELAY_EXIT_GRACE_MS).unref();
    child.stdin.end(exit);
  };
  process.stdin.on('end', releaseServer);
  process.stdin.on('close', releaseServer);
  process.stdin.pipe(child.stdin, { end: false });

  child.once('error', (error) => {
    console.error(`Failed to start the robloxstudio-mcp server process: ${error.message}`);
    process.exit(1);
  });
  // The server ended first (a signal, a failed start, a proxy losing its
  // client): report its exit once its output has drained.
  child.once('close', (code, signal) => {
    if (inputEnded) return;
    process.exit(code ?? (signal ? 128 + constants.signals[signal] : 1));
  });
  return true;
}
