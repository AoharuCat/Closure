#!/usr/bin/env node
/**
 * Stages a gitignored Windows Dev runtime directory containing a branded `Closure.exe`
 * (Closure icon + PE VersionInfo so Task Manager shows `Closure (N)` instead of `Electron (N)`)
 * while NEVER mutating `node_modules/electron/dist/electron.exe`.
 *
 * Sibling DLLs/paks/locales/resources are linked via hardlinks/junctions (with copy fallback),
 * and a fingerprint file makes warm launches skip re-patching in <50ms.
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const DEV_BRAND_FINGERPRINT_FILE = '.brand-fingerprint.json';
export const DEV_BRAND_SCHEMA_VERSION = 2;
export const DEV_BRAND_METADATA = Object.freeze({
  productName: 'Closure',
  fileDescription: 'Closure',
  internalName: 'Closure',
  originalFilename: 'Closure.exe',
  companyName: 'Closure',
});

function normalizeVersionTuple(rawVersion) {
  const cleaned = String(rawVersion || '0.5.0')
    .trim()
    .split('-')[0];
  const parts = cleaned
    .split('.')
    .map((p) => Number.parseInt(p, 10))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 65535);
  while (parts.length < 4) parts.push(0);
  return parts.slice(0, 4);
}

function readShellAppVersion(repoRoot) {
  try {
    const pkgPath = path.join(repoRoot, 'apps', 'desktop', 'client', 'shell', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to default version tuple if package.json is absent in isolated tests.
  }
  return '0.5.0';
}

export function findRceditExecutable(env = process.env) {
  const explicit = env.CLOSURE_RCEDIT_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    const cacheDir = path.join(localAppData, 'electron-builder', 'Cache', 'winCodeSign');
    if (existsSync(cacheDir)) {
      const subdirs = readdirSync(cacheDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const dir of subdirs) {
        const candidate = path.join(cacheDir, dir, 'rcedit-x64.exe');
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findPnpmPackageDir(repoRoot, prefix) {
  const pnpmDir = path.join(repoRoot, 'node_modules', '.pnpm');
  if (!existsSync(pnpmDir)) return null;
  try {
    const matches = readdirSync(pnpmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const name of matches) {
      const pkgRoot = path.join(pnpmDir, name, 'node_modules');
      if (existsSync(pkgRoot)) return pkgRoot;
    }
  } catch {
    // Ignore scan failure; caller will report no patcher available.
  }
  return null;
}

function patchExecutableWithRcedit(rceditPath, targetExe, iconPath, versionTuple) {
  const verStr = versionTuple.join('.');
  const m = DEV_BRAND_METADATA;
  const pairs = [
    ['FileDescription', m.fileDescription],
    ['ProductName', m.productName],
    ['InternalName', m.internalName],
    ['OriginalFilename', m.originalFilename],
    ['CompanyName', m.companyName],
  ];
  const args = [
    targetExe,
    ...pairs.flatMap(([k, v]) => ['--set-version-string', k, v]),
    '--set-file-version',
    verStr,
    '--set-product-version',
    verStr,
  ];
  if (iconPath && existsSync(iconPath)) args.push('--set-icon', iconPath);
  execFileSync(rceditPath, args, { stdio: 'pipe', windowsHide: true });
}

function patchExecutableWithResedit(repoRoot, targetExe, iconPath, versionTuple) {
  const pkgRoot = findPnpmPackageDir(repoRoot, 'resedit@');
  if (!pkgRoot) {
    throw new Error('resedit package not found in node_modules/.pnpm');
  }
  const req = createRequire(path.join(pkgRoot, 'resedit', 'package.json'));
  const ResEdit = req('resedit');
  const data = readFileSync(targetExe);
  const exe = ResEdit.NtExecutable.from(data, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const vi = viList[0] ?? ResEdit.Resource.VersionInfo.createEmpty();
  vi.setFileVersion(versionTuple[0], versionTuple[1], versionTuple[2], versionTuple[3], 1033);
  vi.setProductVersion(versionTuple[0], versionTuple[1], versionTuple[2], versionTuple[3], 1033);
  const langs = vi.getAllLanguagesForStringValues();
  const targetLang = langs[0] ?? { lang: 1033, codepage: 1200 };
  vi.setStringValues(targetLang, {
    FileDescription: DEV_BRAND_METADATA.fileDescription,
    ProductName: DEV_BRAND_METADATA.productName,
    InternalName: DEV_BRAND_METADATA.internalName,
    OriginalFilename: DEV_BRAND_METADATA.originalFilename,
    CompanyName: DEV_BRAND_METADATA.companyName,
    FileVersion: versionTuple.join('.'),
    ProductVersion: versionTuple.join('.'),
  });
  vi.outputToResourceEntries(res.entries);

  if (iconPath && existsSync(iconPath)) {
    const iconFile = ResEdit.Data.IconFile.from(readFileSync(iconPath));
    const iconGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
    const groupId = iconGroups[0]?.id ?? 1;
    const iconLang = iconGroups[0]?.lang ?? 1033;
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      groupId,
      iconLang,
      iconFile.icons.map((item) => item.data),
    );
  }

  res.outputResource(exe);
  writeFileSync(targetExe, Buffer.from(exe.generate()));
}

function stripWinLongPathPrefix(p) {
  return String(p || '').replace(/^\\\\\?\\/, '');
}

function samePathLoose(a, b) {
  const norm = (p) => path.resolve(stripWinLongPathPrefix(p)).toLowerCase();
  return norm(a) === norm(b);
}

function trySafe(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

const tryLstat = (p) => trySafe(() => lstatSync(p));
const tryRealpath = (p) => trySafe(() => realpathSync(p));
const readElectronVersion = (dir) =>
  trySafe(() => readFileSync(path.join(dir, 'version'), 'utf8').trim() || null);

function isSameTargetRealpath(srcPath, dstPath) {
  const srcReal = tryRealpath(srcPath);
  const dstReal = tryRealpath(dstPath);
  return Boolean(srcReal && dstReal && samePathLoose(dstReal, srcReal));
}

function removeExistingEntry(dstPath, isJunctionOrDir) {
  if (isJunctionOrDir && trySafe(() => (rmdirSync(dstPath), true), false)) return;
  if (trySafe(() => (unlinkSync(dstPath), true), false)) return;
  // Never fall through to recursive rmSync on a symlink/junction (Electron 45 on Windows
  // traverses NTFS junctions and deletes files inside the target, e.g. electron/dist).
  const remaining = tryLstat(dstPath);
  if (!remaining || remaining.isSymbolicLink()) return;
  rmSync(dstPath, { recursive: true, force: true });
}

function ensureSiblingLinked(srcPath, dstPath, isDirectory, forceReplace = false) {
  const dstLstat = tryLstat(dstPath);
  if (dstLstat) {
    try {
      if (isDirectory) {
        if (dstLstat.isSymbolicLink()) {
          if (existsSync(dstPath) && isSameTargetRealpath(srcPath, dstPath)) return;
          removeExistingEntry(dstPath, true);
        } else if (dstLstat.isDirectory()) {
          if (!forceReplace) return;
          removeExistingEntry(dstPath, true);
        } else removeExistingEntry(dstPath, false);
      } else if (dstLstat.isSymbolicLink() || dstLstat.isDirectory()) {
        removeExistingEntry(dstPath, true);
      } else {
        const s = statSync(srcPath, { bigint: true });
        const d = statSync(dstPath, { bigint: true });
        if (d.ino !== 0n && d.dev === s.dev && d.ino === s.ino && d.size === s.size) return;
        removeExistingEntry(dstPath, false);
      }
    } catch {
      trySafe(() => removeExistingEntry(dstPath, true));
      return; // Leave intact if held open by a running dev instance.
    }
  }
  if (isDirectory) {
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    if (!trySafe(() => (symlinkSync(srcPath, dstPath, type), true), false)) {
      cpSync(srcPath, dstPath, { recursive: true, force: true });
    }
    return;
  }
  if (!trySafe(() => (linkSync(srcPath, dstPath), true), false)) copyFileSync(srcPath, dstPath);
}

function syncRuntimeSiblings(electronDistDir, outDir, forceReplace = false) {
  const keepNames = new Set([
    DEV_BRAND_METADATA.originalFilename.toLowerCase(),
    DEV_BRAND_FINGERPRINT_FILE.toLowerCase(),
  ]);
  for (const entry of readdirSync(electronDistDir, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === 'electron.exe') continue;
    keepNames.add(entry.name.toLowerCase());
    ensureSiblingLinked(
      path.join(electronDistDir, entry.name),
      path.join(outDir, entry.name),
      entry.isDirectory(),
      forceReplace,
    );
  }
  for (const existing of readdirSync(outDir, { withFileTypes: true })) {
    const lower = existing.name.toLowerCase();
    if (keepNames.has(lower) || (lower.startsWith('.closure.exe.') && lower.endsWith('.tmp'))) {
      continue;
    }
    const stalePath = path.join(outDir, existing.name);
    trySafe(() =>
      existing.isSymbolicLink() || existing.isDirectory()
        ? removeExistingEntry(stalePath, true)
        : unlinkSync(stalePath),
    );
  }
}

function allRuntimeSiblingsPresent(electronDistDir, outDir) {
  for (const entry of readdirSync(electronDistDir, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === 'electron.exe') continue;
    const dstPath = path.join(outDir, entry.name);
    if (!existsSync(dstPath)) return false;
    if (entry.isDirectory()) {
      const dstLstat = tryLstat(dstPath);
      if (!dstLstat || (!dstLstat.isDirectory() && !dstLstat.isSymbolicLink())) return false;
      const srcPath = path.join(electronDistDir, entry.name);
      if (dstLstat.isSymbolicLink() && !isSameTargetRealpath(srcPath, dstPath)) return false;
    }
  }
  return true;
}

function buildFingerprint(electronExePath, iconPath, appVersion, electronDistDir) {
  const exeStat = statSync(electronExePath);
  const iconStat = iconPath && existsSync(iconPath) ? statSync(iconPath) : null;
  return {
    schemaVersion: DEV_BRAND_SCHEMA_VERSION,
    sourceElectronPath: path.resolve(electronExePath),
    sourceElectronRealPath: tryRealpath(electronExePath),
    electronVersion: electronDistDir ? readElectronVersion(electronDistDir) : null,
    sourceElectronSize: exeStat.size,
    sourceElectronMtimeMs: Math.trunc(exeStat.mtimeMs),
    sourceIconPath: iconPath ? path.resolve(iconPath) : null,
    sourceIconSize: iconStat ? iconStat.size : 0,
    sourceIconMtimeMs: iconStat ? Math.trunc(iconStat.mtimeMs) : 0,
    appVersion,
    ...DEV_BRAND_METADATA,
  };
}

function fingerprintMatches(existing, expected) {
  if (!existing || typeof existing !== 'object') return false;
  for (const key of Object.keys(expected)) {
    if (existing[key] !== expected[key]) return false;
  }
  return true;
}

/**
 * Stages and brands `Closure.exe` inside `outDir` without ever touching source `electron.exe`.
 */
export function prepareDevElectronBrand(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const electronDistDir = path.resolve(
    options.electronDistDir ??
      path.join(repoRoot, 'apps', 'desktop', 'client', 'shell', 'node_modules', 'electron', 'dist'),
  );
  const sourceElectronExe = path.join(electronDistDir, 'electron.exe');
  const iconPath = path.resolve(
    options.iconPath ??
      path.join(repoRoot, 'apps', 'desktop', 'client', 'shell', 'resources', 'icon.ico'),
  );
  const outDir = path.resolve(
    options.outDir ??
      process.env.CLOSURE_DEV_RUNTIME_DIR ??
      path.join(repoRoot, 'tmp-profiles', 'dev-runtime'),
  );
  const force = options.force === true;
  const preferredPatcher = options.patcher ?? 'auto';
  const targetExe = path.join(outDir, DEV_BRAND_METADATA.originalFilename);
  const fingerprintPath = path.join(outDir, DEV_BRAND_FINGERPRINT_FILE);

  if (samePathLoose(outDir, electronDistDir)) {
    throw new Error(
      `outDir must not equal electronDistDir (refusing to mutate source Electron dist: ${electronDistDir})`,
    );
  }
  if (process.platform !== 'win32' && !options.allowNonWindowsForTest) {
    return {
      ok: true,
      skipped: true,
      reason: 'non-windows',
      executablePath: sourceElectronExe,
      patcher: 'none',
    };
  }
  if (!existsSync(sourceElectronExe)) {
    throw new Error(`Source Electron executable not found: ${sourceElectronExe}`);
  }

  const appVersion = options.appVersion ?? readShellAppVersion(repoRoot);
  const expectedFingerprint = buildFingerprint(
    sourceElectronExe,
    iconPath,
    appVersion,
    electronDistDir,
  );

  if (!force && existsSync(targetExe) && existsSync(fingerprintPath)) {
    try {
      const existing = JSON.parse(readFileSync(fingerprintPath, 'utf8'));
      if (
        fingerprintMatches(existing, expectedFingerprint) &&
        allRuntimeSiblingsPresent(electronDistDir, outDir)
      ) {
        return {
          ok: true,
          skipped: true,
          reason: 'fingerprint-match',
          executablePath: targetExe,
          fingerprintPath,
          patcher: existing.patcher ?? 'cached',
        };
      }
    } catch {
      // Corrupt or stale fingerprint: rebuild cleanly below.
    }
  }

  mkdirSync(outDir, { recursive: true });
  syncRuntimeSiblings(electronDistDir, outDir, true);

  const versionTuple = normalizeVersionTuple(appVersion);
  const tempExe = path.join(outDir, `.Closure.exe.${process.pid}.${Date.now()}.tmp`);
  copyFileSync(sourceElectronExe, tempExe);

  let patcherUsed = 'none';
  try {
    const rceditPath =
      preferredPatcher === 'resedit' ? null : findRceditExecutable(options.env ?? process.env);
    if (rceditPath && (preferredPatcher === 'auto' || preferredPatcher === 'rcedit')) {
      patchExecutableWithRcedit(rceditPath, tempExe, iconPath, versionTuple);
      patcherUsed = 'rcedit';
    } else {
      patchExecutableWithResedit(repoRoot, tempExe, iconPath, versionTuple);
      patcherUsed = 'resedit';
    }

    try {
      renameSync(tempExe, targetExe);
    } catch (renameErr) {
      // If an existing Closure.exe is running (EBUSY/EPERM), keep running binary cleanly.
      const errCode = renameErr && typeof renameErr === 'object' ? renameErr.code : undefined;
      if ((errCode === 'EBUSY' || errCode === 'EPERM') && existsSync(targetExe)) {
        rmSync(tempExe, { force: true });
        return {
          ok: true,
          skipped: true,
          reason: 'target-locked-in-use',
          executablePath: targetExe,
          fingerprintPath,
          patcher: patcherUsed,
        };
      }
      throw renameErr;
    }
  } catch (error) {
    try {
      rmSync(tempExe, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }

  const record = {
    ...expectedFingerprint,
    patcher: patcherUsed,
    patchedAt: new Date().toISOString(),
  };
  const tempFp = `${fingerprintPath}.${process.pid}.tmp`;
  writeFileSync(tempFp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  renameSync(tempFp, fingerprintPath);

  return {
    ok: true,
    skipped: false,
    reason: 'patched',
    executablePath: targetExe,
    fingerprintPath,
    patcher: patcherUsed,
  };
}

function parseCliArgs(argv) {
  const opts = { quiet: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--electron-dist' && argv[i + 1]) opts.electronDistDir = argv[++i];
    else if (arg === '--icon' && argv[i + 1]) opts.iconPath = argv[++i];
    else if (arg === '--patcher' && argv[i + 1]) opts.patcher = argv[++i];
    else if (arg === '--force') opts.force = true;
    else if (arg === '--quiet') opts.quiet = true;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  try {
    const res = prepareDevElectronBrand(cliOpts);
    if (!cliOpts.quiet) {
      console.log(
        `[Closure Dev Brand] ${res.skipped ? 'reused' : 'staged'} ${res.executablePath} (${res.patcher}, ${res.reason})`,
      );
    }
  } catch (error) {
    console.error(
      `[Closure Dev Brand] failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
