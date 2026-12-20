#!/usr/bin/env node
/**
 * smoke-win-nsis-installer.mjs — Isolated Windows NSIS silent install/uninstall/reinstall smoke test.
 *
 * All operations run inside an isolated temporary directory with CLOSURE_PRIVATE_PROFILE and
 * CLOSURE_BACKGROUND_WINDOW=1. Never touches local test environments, repo workspaces, or real user profiles.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectBinaryFormatAndArch } from '../apps/desktop/client/shell/build/binaryArchInspect.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const VALID_ARCHES = new Set(['x64', 'arm64', 'ia32']);
const SENTINEL_CONTENT = 'closure-nsis-smoke-sentinel-v1';
const SMOKE_READY_MARKER = 'CLOSURE_SMOKE_READY';

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  let canonical = resolved;
  try {
    canonical = realpathSync.native(resolved);
  } catch {
    const tail = [];
    let cur = resolved;
    while (cur && path.dirname(cur) !== cur) {
      tail.unshift(path.basename(cur));
      cur = path.dirname(cur);
      try {
        canonical = path.join(realpathSync.native(cur), ...tail);
        break;
      } catch {
        // climb to nearest existing ancestor
      }
    }
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isInsideRoot(targetNorm, rootNorm) {
  if (targetNorm === rootNorm) return true;
  return targetNorm.startsWith(rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`);
}

function assertIsolatedSmokePath(targetPath, label) {
  const resolved = path.resolve(targetPath);
  const resolvedNorm = normalizePathForCompare(resolved);
  const tempBase = normalizePathForCompare(tmpdir());
  if (resolvedNorm === tempBase) {
    throw new Error(
      `[smoke-win-nsis] Refusing ${label} equal to system temp root (must be a strict subdirectory): ${resolved}`,
    );
  }
  const isStrictTempSubdir = resolvedNorm !== tempBase && isInsideRoot(resolvedNorm, tempBase);
  for (const wsRoot of [REPO_ROOT, process.cwd()]) {
    if (isInsideRoot(resolvedNorm, normalizePathForCompare(wsRoot)) && !isStrictTempSubdir) {
      throw new Error(
        `[smoke-win-nsis] Refusing ${label} inside repository/workspace directory: ${resolved}`,
      );
    }
  }
  let home = '';
  try {
    home = homedir();
  } catch {
    home = '';
  }
  const userRoots = [home, process.env.USERPROFILE, process.env.APPDATA, process.env.LOCALAPPDATA];
  for (const userRoot of userRoots) {
    if (typeof userRoot !== 'string' || !userRoot.trim()) continue;
    if (isInsideRoot(resolvedNorm, normalizePathForCompare(userRoot)) && !isStrictTempSubdir) {
      throw new Error(
        `[smoke-win-nsis] Refusing ${label} inside real user profile directory: ${resolved}`,
      );
    }
  }
  if (!isStrictTempSubdir) {
    throw new Error(
      `[smoke-win-nsis] Refusing ${label} outside strict os.tmpdir() subdirectory: ${resolved}`,
    );
  }
  return resolved;
}

/**
 * Build a deterministic plan for an isolated NSIS silent smoke verification.
 */
export function buildNsisSmokePlan({
  installerPath,
  expectedArch = 'x64',
  workRoot,
  productExe = 'Closure.exe',
  uninstallerExe = 'Uninstall Closure.exe',
}) {
  if (typeof installerPath !== 'string' || !installerPath.trim()) {
    throw new Error('[smoke-win-nsis] Missing required installerPath');
  }
  if (!VALID_ARCHES.has(expectedArch)) {
    throw new Error(
      `[smoke-win-nsis] Invalid expectedArch "${expectedArch}"; expected x64, arm64, or ia32`,
    );
  }
  if (workRoot !== undefined && (typeof workRoot !== 'string' || !workRoot.trim())) {
    throw new Error('[smoke-win-nsis] Invalid empty workRoot');
  }
  const resolvedInstaller = path.resolve(installerPath);
  const resolvedWorkRoot = path.resolve(workRoot ?? path.join(tmpdir(), 'closure-nsis-smoke-plan'));
  assertIsolatedSmokePath(resolvedWorkRoot, 'workRoot');

  const installDir = path.join(resolvedWorkRoot, 'app');
  const profileDir = path.join(resolvedWorkRoot, 'profile');
  const sentinelPath = path.join(profileDir, 'smoke-sentinel.txt');
  const appExePath = path.join(installDir, productExe);
  const uninstallExePath = path.join(installDir, uninstallerExe);
  const appAsarPath = path.join(installDir, 'resources', 'app.asar');
  const smokeEnv = {
    CLOSURE_PRIVATE_PROFILE: profileDir,
    CLOSURE_BACKGROUND_WINDOW: '1',
    CLOSURE_SMOKE: '1',
  };

  return {
    installerPath: resolvedInstaller,
    expectedArch,
    workRoot: resolvedWorkRoot,
    installDir,
    profileDir,
    sentinelPath,
    appExePath,
    uninstallExePath,
    appAsarPath,
    smokeEnv,
    steps: [
      { id: 'install', command: resolvedInstaller, args: ['/S', `/D=${installDir}`] },
      { id: 'verify-install-files', paths: [appExePath, uninstallExePath, appAsarPath] },
      { id: 'verify-pe-arch', target: appExePath, expectedArch },
      { id: 'write-sentinel', path: sentinelPath },
      { id: 'cold-start-check', command: appExePath, args: [], env: smokeEnv },
      { id: 'uninstall', command: uninstallExePath, args: ['/S', `_?=${installDir}`] },
      { id: 'verify-uninstall-and-sentinel', removedPath: appExePath, sentinelPath },
      { id: 'reinstall', command: resolvedInstaller, args: ['/S', `/D=${installDir}`] },
      { id: 'verify-reinstall-files', paths: [appExePath, uninstallExePath, appAsarPath] },
      { id: 'cleanup', path: resolvedWorkRoot },
    ],
  };
}

function defaultExecRunner(command, args, opts = {}) {
  const res = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 120_000,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw res.error;
  }
  return {
    status: res.status ?? -1,
    signal: res.signal ?? null,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function invokeStep(runner, command, args, opts, stepLabel) {
  const res = runner(command, args, opts);
  if (typeof res === 'string') return { status: 0, stdout: res, stderr: '' };
  if (!res || typeof res !== 'object') return { status: 0, stdout: '', stderr: '' };
  const status = typeof res.status === 'number' ? res.status : 0;
  const stdout = typeof res.stdout === 'string' ? res.stdout : '';
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  if (status !== 0) {
    const detail = `${stdout}\n${stderr}`.trim();
    const signalNote = res.signal ? ` (signal ${res.signal})` : '';
    throw new Error(
      `[smoke-win-nsis] Step "${stepLabel}" exited with code ${status}${signalNote}` +
        (detail ? `: ${detail.slice(0, 400)}` : ''),
    );
  }
  return { status, stdout, stderr };
}

function createDefaultFsDeps() {
  return {
    existsSync,
    mkdirSync: (p) => mkdirSync(p, { recursive: true }),
    readFileSync: (p) => readFileSync(p, 'utf8'),
    writeFileSync: (p, content) => writeFileSync(p, content, 'utf8'),
    rmSync: (p) => rmSync(p, { recursive: true, force: true }),
    inspectBinary: inspectBinaryFormatAndArch,
  };
}

function assertCoreFilesAndPe(plan, fsDeps, phaseLabel) {
  for (const required of [plan.appExePath, plan.uninstallExePath, plan.appAsarPath]) {
    if (!fsDeps.existsSync(required)) {
      throw new Error(`[smoke-win-nsis] Missing required file after ${phaseLabel}: ${required}`);
    }
  }
  const peInfo = fsDeps.inspectBinary(plan.appExePath);
  if (peInfo.error || peInfo.format !== 'pe' || !peInfo.arches.includes(plan.expectedArch)) {
    throw new Error(
      `[smoke-win-nsis] PE architecture check failed after ${phaseLabel} for ${plan.appExePath}: ` +
        `expected pe[${plan.expectedArch}], got ${peInfo.format}[${(peInfo.arches ?? []).join(',')}]` +
        (peInfo.error ? ` (${peInfo.error})` : ''),
    );
  }
}

/**
 * Execute (or dry-run) an isolated Windows NSIS silent install/uninstall/reinstall smoke test.
 */
export function runWinNsisInstallerSmoke({
  installerPath,
  expectedArch = 'x64',
  workRoot,
  dryRun = false,
  skipColdStart = false,
  runner = defaultExecRunner,
  fsDeps,
  hostPlatform = process.platform,
}) {
  const ownsWorkRoot = !workRoot && !dryRun;
  const resolvedWorkRoot =
    workRoot ??
    (dryRun
      ? path.join(tmpdir(), 'closure-nsis-smoke-dry-run')
      : mkdtempSync(path.join(tmpdir(), 'closure-nsis-smoke-')));
  const plan = buildNsisSmokePlan({ installerPath, expectedArch, workRoot: resolvedWorkRoot });
  const deps = fsDeps ?? createDefaultFsDeps();

  if (dryRun) {
    return {
      ok: true,
      mode: 'dry-run',
      plan,
      executedSteps: [],
      skippedSteps: plan.steps.map((s) => s.id),
    };
  }
  if (hostPlatform !== 'win32') {
    if (ownsWorkRoot) deps.rmSync(plan.workRoot);
    return {
      ok: true,
      mode: 'skipped',
      reason: 'non-win32 host',
      plan,
      executedSteps: [],
      skippedSteps: plan.steps.map((s) => s.id),
    };
  }
  if (!deps.existsSync(plan.installerPath)) {
    if (ownsWorkRoot) deps.rmSync(plan.workRoot);
    throw new Error(`[smoke-win-nsis] Installer not found: ${plan.installerPath}`);
  }

  const executedSteps = [];
  const skippedSteps = [];
  const run = (cmd, args, opts, label) => invokeStep(runner, cmd, args, opts, label);
  const installArgs = ['/S', `/D=${plan.installDir}`];
  try {
    deps.mkdirSync(plan.installDir);
    deps.mkdirSync(plan.profileDir);

    run(plan.installerPath, installArgs, { timeoutMs: 180_000 }, 'install');
    executedSteps.push('install');

    assertCoreFilesAndPe(plan, deps, 'install');
    executedSteps.push('verify-install-files', 'verify-pe-arch');

    deps.writeFileSync(plan.sentinelPath, SENTINEL_CONTENT);
    executedSteps.push('write-sentinel');

    if (skipColdStart) {
      skippedSteps.push('cold-start-check');
    } else {
      const res = run(plan.appExePath, [], { env: plan.smokeEnv, timeoutMs: 60_000 }, 'cold-start');
      if (!`${res.stdout}\n${res.stderr}`.includes(SMOKE_READY_MARKER)) {
        throw new Error(
          `[smoke-win-nsis] Cold-start self-check did not emit ${SMOKE_READY_MARKER}`,
        );
      }
      executedSteps.push('cold-start-check');
    }

    const uninstallArgs = ['/S', `_?=${plan.installDir}`];
    run(plan.uninstallExePath, uninstallArgs, { timeoutMs: 120_000 }, 'uninstall');
    executedSteps.push('uninstall');

    if (deps.existsSync(plan.appExePath)) {
      throw new Error(
        `[smoke-win-nsis] Executable still exists after uninstall: ${plan.appExePath}`,
      );
    }
    if (!deps.existsSync(plan.sentinelPath)) {
      throw new Error(
        `[smoke-win-nsis] Sentinel user data lost after uninstall: ${plan.sentinelPath}`,
      );
    }
    if (deps.readFileSync(plan.sentinelPath) !== SENTINEL_CONTENT) {
      throw new Error('[smoke-win-nsis] Sentinel user data content corrupted after uninstall');
    }
    executedSteps.push('verify-uninstall-and-sentinel');

    run(plan.installerPath, installArgs, { timeoutMs: 180_000 }, 'reinstall');
    executedSteps.push('reinstall');

    assertCoreFilesAndPe(plan, deps, 'reinstall');
    executedSteps.push('verify-reinstall-files');

    return { ok: true, mode: 'live', plan, executedSteps, skippedSteps };
  } finally {
    if (ownsWorkRoot) {
      deps.rmSync(plan.workRoot);
      executedSteps.push('cleanup');
    }
  }
}

function parseArgs(argv) {
  const out = { installerPath: '', expectedArch: 'x64', dryRun: false, skipColdStart: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--installer') out.installerPath = argv[++i] ?? '';
    else if (arg === '--expected-arch' || arg === '--arch')
      out.expectedArch = (argv[++i] ?? '').toLowerCase();
    else if (arg === '--work-root') out.workRoot = argv[++i] ?? '';
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--skip-cold-start') out.skipColdStart = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/smoke-win-nsis-installer.mjs --installer <Setup.exe> [--expected-arch x64|arm64|ia32] [--work-root <temp-dir>] [--dry-run] [--skip-cold-start]',
      );
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

if (
  process.argv[1] &&
  normalizePathForCompare(process.argv[1]) === normalizePathForCompare(__filename)
) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const result = runWinNsisInstallerSmoke(args);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
