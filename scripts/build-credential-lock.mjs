#!/usr/bin/env node

/**
 * Builds packages/core/assets/studio-credential-lock.exe from
 * packages/core/native/studio-credential-lock.c with a pinned, checksum-verified
 * Zig toolchain. The build is byte-for-byte reproducible, and the runtime only
 * executes a helper whose SHA-256 equals CREDENTIAL_LOCK_HELPER_SHA256.
 *
 *   node scripts/build-credential-lock.mjs          rebuild the committed helper
 *   node scripts/build-credential-lock.mjs --check  verify the committed helper rebuilds identically
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ZIG_VERSION = '0.17.1';
const ZIG_TOOLCHAINS = {
  'linux-x64': ['zig-x86_64-linux', '3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a'],
  'linux-arm64': ['zig-aarch64-linux', 'a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795'],
  'darwin-x64': ['zig-x86_64-macos', '9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7'],
  'darwin-arm64': ['zig-aarch64-macos', '75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d'],
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(repoRoot, 'packages', 'core', 'native', 'studio-credential-lock.c');
const asset = path.join(repoRoot, 'packages', 'core', 'assets', 'studio-credential-lock.exe');
const pinnedSource = path.join(repoRoot, 'packages', 'core', 'src', 'studio-credential-lock.ts');
const check = process.argv.includes('--check');

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with ${result.status ?? result.signal}`);
}

async function zig() {
  const toolchain = ZIG_TOOLCHAINS[`${process.platform}-${process.arch}`];
  if (!toolchain) throw new Error(`No pinned Zig toolchain for ${process.platform}-${process.arch}.`);
  const [name, digest] = toolchain;
  const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const directory = path.join(cacheRoot, 'robloxstudio-mcp', `${name}-${ZIG_VERSION}`);
  const binary = path.join(directory, `${name}-${ZIG_VERSION}`, 'zig');
  if (existsSync(binary)) return binary;
  mkdirSync(directory, { recursive: true });
  const url = `https://ziglang.org/download/${ZIG_VERSION}/${name}-${ZIG_VERSION}.tar.xz`;
  console.log(`Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Downloading ${url} failed: HTTP ${response.status}`);
  const archive = path.join(directory, 'zig.tar.xz');
  writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  const actual = sha256(archive);
  if (actual !== digest) {
    rmSync(archive, { force: true });
    throw new Error(`${url} has sha256 ${actual}, expected ${digest}.`);
  }
  run('tar', ['-xJf', archive, '-C', directory]);
  rmSync(archive, { force: true });
  return binary;
}

const workDir = mkdtempSync(path.join(os.tmpdir(), 'studio-credential-lock-'));
try {
  const output = path.join(workDir, 'studio-credential-lock.exe');
  // Relative paths and a fixed working directory keep the output independent of the checkout location.
  copyFileSync(source, path.join(workDir, 'studio-credential-lock.c'));
  run(await zig(), [
    'cc', '-target', 'x86_64-windows-gnu', '-municode', '-Os', '-s', '-fno-ident',
    '-Wall', '-Wextra', '-Werror', '-o', 'studio-credential-lock.exe', 'studio-credential-lock.c',
  ], { cwd: workDir, env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: path.join(workDir, 'zig-cache'), ZIG_LOCAL_CACHE_DIR: path.join(workDir, 'zig-cache') } });
  const built = sha256(output);
  const pinned = /CREDENTIAL_LOCK_HELPER_SHA256 = '([0-9a-f]{64})'/u.exec(readFileSync(pinnedSource, 'utf8'))?.[1];
  if (check) {
    const committed = sha256(asset);
    if (built !== committed || built !== pinned) {
      throw new Error(`Rebuilt helper ${built} does not match the committed ${committed} and pinned ${pinned}.`);
    }
    console.log(`PASS: studio-credential-lock.exe rebuilds identically (${built}).`);
  } else {
    copyFileSync(output, asset);
    console.log(`Built ${path.relative(repoRoot, asset)} (sha256 ${built}).`);
    if (built !== pinned) console.log(`Update CREDENTIAL_LOCK_HELPER_SHA256 in ${path.relative(repoRoot, pinnedSource)} to ${built}.`);
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
