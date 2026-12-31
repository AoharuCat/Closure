#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, '..');

function resolveHostTriple() {
  const { platform, arch } = process;
  if (platform === 'win32') {
    if (arch === 'x64') return { triple: 'win32-x64-msvc', libName: 'closure_native_core.dll' };
    if (arch === 'arm64') return { triple: 'win32-arm64-msvc', libName: 'closure_native_core.dll' };
  } else if (platform === 'darwin') {
    if (arch === 'arm64')
      return { triple: 'darwin-arm64', libName: 'libclosure_native_core.dylib' };
    if (arch === 'x64') return { triple: 'darwin-x64', libName: 'libclosure_native_core.dylib' };
  } else if (platform === 'linux') {
    if (arch === 'x64') return { triple: 'linux-x64-gnu', libName: 'libclosure_native_core.so' };
    if (arch === 'arm64')
      return { triple: 'linux-arm64-gnu', libName: 'libclosure_native_core.so' };
  }
  throw new Error(`@closure/native-core: unsupported platform/arch ${platform}-${arch}`);
}

function getLatestSourceMtimeMs(dir) {
  let latest = 0;
  const checkFile = (fp) => {
    if (!existsSync(fp)) return;
    const ms = statSync(fp).mtimeMs;
    if (ms > latest) latest = ms;
  };
  checkFile(path.join(dir, 'Cargo.toml'));
  checkFile(path.join(dir, 'Cargo.lock'));
  checkFile(path.join(dir, 'build.rs'));

  const walk = (cur) => {
    if (!existsSync(cur)) return;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) checkFile(full);
    }
  };
  walk(path.join(dir, 'src'));
  return latest;
}

const args = new Set(process.argv.slice(2));
const isDebug = args.has('--debug');
const force = args.has('--force');
const profileDir = isDebug ? 'debug' : 'release';
const { triple, libName } = resolveHostTriple();
const outputNodePath = path.join(pkgDir, `closure-native-core.${triple}.node`);
const hydratedNodePath = path.join(pkgDir, 'npm', triple, `closure-native-core.${triple}.node`);
const builtLibPath = path.join(pkgDir, 'target', profileDir, libName);
const usePrebuiltEnv = process.env.CLOSURE_NATIVE_CORE_PREBUILT === '1';

function removeStaleHydratedBinding() {
  if (!existsSync(hydratedNodePath)) return;
  rmSync(hydratedNodePath, { force: true });
  process.stdout.write(
    `[native-core] removed stale hydrated binding (${path.relative(pkgDir, hydratedNodePath)}) so newly built root binary takes effect.\n`,
  );
}

if (!force) {
  const srcMtime = getLatestSourceMtimeMs(pkgDir);
  if (existsSync(outputNodePath)) {
    const outMtime = statSync(outputNodePath).mtimeMs;
    if (outMtime >= srcMtime) {
      if (
        !usePrebuiltEnv &&
        existsSync(hydratedNodePath) &&
        statSync(hydratedNodePath).mtimeMs < outMtime
      ) {
        removeStaleHydratedBinding();
      }
      process.stdout.write(
        `[native-core] up-to-date (${path.basename(outputNodePath)}), skipping cargo build.\n`,
      );
      process.exit(0);
    }
  }
  if (
    !isDebug &&
    existsSync(hydratedNodePath) &&
    (usePrebuiltEnv || statSync(hydratedNodePath).mtimeMs >= srcMtime)
  ) {
    process.stdout.write(
      `[native-core] hydrated prebuilt binding found (${path.relative(pkgDir, hydratedNodePath)}), skipping cargo build.\n`,
    );
    process.exit(0);
  }
}

const cargoArgs = ['build', '--manifest-path', path.join(pkgDir, 'Cargo.toml')];
if (!isDebug) cargoArgs.push('--release');

const res = spawnSync('cargo', cargoArgs, {
  cwd: pkgDir,
  stdio: 'inherit',
  shell: false,
});

if (res.error) {
  throw new Error(`@closure/native-core: failed to invoke cargo: ${res.error.message}`);
}
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}
if (!existsSync(builtLibPath)) {
  throw new Error(`@closure/native-core: expected cargo output missing at ${builtLibPath}`);
}

copyFileSync(builtLibPath, outputNodePath);
removeStaleHydratedBinding();
process.stdout.write(`[native-core] built ${profileDir} -> ${path.basename(outputNodePath)}\n`);
