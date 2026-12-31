#!/usr/bin/env node
/**
 * verify-mac-app-bundle.mjs — Static structural & native-binary verifier for packaged macOS .app bundles.
 *
 * Used by macOS CI (`--dir` smoke pack) and `release-macos` after electron-builder packaging,
 * and callable as an ESM helper from cross-platform Vitest suites (including on Windows).
 *
 * Usage:
 *   node scripts/verify-mac-app-bundle.mjs --app-dir <path-to-.app-or-output-dir> --arch <arm64|x64|universal>
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAllowedQuickJsWasiExtensionSo } from '../apps/desktop/client/shell/build/afterPackMacHelpers.mjs';
import {
  assertNativeBinariesMatchTargetArch,
  inspectBinaryFormatAndArch,
} from '../apps/desktop/client/shell/build/binaryArchInspect.mjs';

const __filename = fileURLToPath(import.meta.url);
const VALID_ARCHES = new Set(['arm64', 'x64', 'universal']);
const FOREIGN_BINARY_RE = /\.(?:dll|exe|so)$/i;

/**
 * Disable Electron's ASAR `fs` interception during raw bundle inspection so
 * `statSync('.../app.asar')` inspects the archive file on disk instead of
 * treating `.asar` as a virtual directory (no-op in plain Node.js).
 */
function withNoAsar(fn) {
  const prev = process.noAsar;
  process.noAsar = true;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.noAsar;
    else process.noAsar = prev;
  }
}

function isNonEmptyFile(filePath) {
  try {
    const st = statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function resolveAppBundlePath(appDir) {
  const resolved = path.resolve(appDir);
  if (!existsSync(resolved)) return null;
  if (existsSync(path.join(resolved, 'Contents'))) {
    return resolved;
  }
  const preferred = path.join(resolved, 'Closure.app');
  if (existsSync(path.join(preferred, 'Contents'))) {
    return preferred;
  }
  try {
    for (const entry of readdirSync(resolved, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith('.app')) {
        const candidate = path.join(resolved, entry.name);
        if (existsSync(path.join(candidate, 'Contents'))) {
          return candidate;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function collectForeignBinaries(rootDir, baseRelPrefix = '', options = {}) {
  if (!existsSync(rootDir)) return [];
  const allowQuickJsWasiWasm = options.allowQuickJsWasiWasm === true;
  const found = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && FOREIGN_BINARY_RE.test(entry.name)) {
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        if (allowQuickJsWasiWasm && isAllowedQuickJsWasiExtensionSo(full, rel)) {
          continue;
        }
        found.push(baseRelPrefix ? `${baseRelPrefix}/${rel}` : rel);
      }
    }
  }
  return found.sort();
}

function resolveSqliteVecDistDir(nodeModulesRoot) {
  const direct = path.join(nodeModulesRoot, '@photostructure', 'sqlite-vec', 'dist');
  if (existsSync(direct)) return direct;
  const pnpmDir = path.join(nodeModulesRoot, '.pnpm');
  if (existsSync(pnpmDir)) {
    for (const entry of readdirSync(pnpmDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('@photostructure+sqlite-vec@')) continue;
      const candidate = path.join(
        pnpmDir,
        entry.name,
        'node_modules',
        '@photostructure',
        'sqlite-vec',
        'dist',
      );
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const FORBIDDEN_ENTITLEMENTS = [
  'com.apple.security.app-sandbox',
  'com.apple.security.cs.allow-dyld-environment-variables',
];

function checkMachoBinaryArch(filePath, requiredArches, label, strictBinaryHeaders, errors) {
  const info = inspectBinaryFormatAndArch(filePath);
  if (info.error) {
    errors.push(`Invalid Mach-O header for ${label}: ${info.error}`);
    return false;
  }
  if (info.format === 'unknown') {
    if (strictBinaryHeaders) errors.push(`Unrecognized Mach-O binary header for ${label}`);
    return !strictBinaryHeaders;
  }
  if (info.format !== 'macho' && info.format !== 'macho-fat') {
    errors.push(`Expected Mach-O for ${label}, found ${info.format} [${info.arches.join(', ')}]`);
    return false;
  }
  const missing = requiredArches.filter((reqArch) => !info.arches.includes(reqArch));
  if (missing.length > 0) {
    errors.push(
      `Mach-O architecture mismatch for ${label}: expected ${missing.join('/')}, found [${info.arches.join(', ')}]`,
    );
    return false;
  }
  return true;
}

function hasEnabledEntitlement(xml, key) {
  return new RegExp(`<key>\\s*${key.replace(/\./g, '\\.')}\\s*</key>\\s*<true\\s*/>`, 'i').test(
    xml,
  );
}

function runMacCodesignCheck(appBundlePath, options, passed, errors) {
  if ((options.hostPlatform ?? process.platform) !== 'darwin') {
    passed.push('codesign verification skipped (non-darwin host)');
    return { status: 'skipped', reason: 'non-darwin host' };
  }
  const execFn = options.execFileSyncFn ?? execFileSync;
  const execOpts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    execFn('codesign', ['--verify', '--deep', '--strict', appBundlePath], execOpts);
    passed.push('codesign --verify --deep --strict passed');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    errors.push(`codesign --verify --deep --strict failed: ${detail}`);
    return { status: 'failed', reason: detail };
  }
  let xml = '';
  try {
    xml = String(execFn('codesign', ['-d', '--entitlements', ':-', appBundlePath], execOpts) ?? '');
  } catch (err) {
    const out = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}`;
    if (!out.includes('<plist')) {
      const detail = err instanceof Error ? err.message : String(err);
      errors.push(`codesign entitlements inspection failed: ${detail}`);
      return { status: 'failed', reason: detail };
    }
    xml = out;
  }
  const forbidden = FORBIDDEN_ENTITLEMENTS.filter((key) => hasEnabledEntitlement(xml, key));
  if (forbidden.length > 0) {
    errors.push(`Forbidden macOS entitlement(s) enabled: ${forbidden.join(', ')}`);
    return { status: 'failed', reason: `forbidden entitlements: ${forbidden.join(', ')}` };
  }
  passed.push(
    'codesign entitlements verified (no app-sandbox or allow-dyld-environment-variables)',
  );
  return { status: 'passed' };
}

export function verifyMacAppBundle(options) {
  return withNoAsar(() => verifyMacAppBundleInternal(options));
}

function verifyMacAppBundleInternal({
  appDir,
  arch,
  verifyCodesign = false,
  strictBinaryHeaders = false,
  execFileSyncFn,
  hostPlatform,
}) {
  const passed = [];
  const errors = [];

  if (typeof appDir !== 'string' || !appDir.trim()) {
    return {
      ok: false,
      appBundlePath: null,
      arch: arch ?? null,
      passed,
      errors: ['Missing required --app-dir argument'],
    };
  }
  if (!VALID_ARCHES.has(arch)) {
    return {
      ok: false,
      appBundlePath: null,
      arch: arch ?? null,
      passed,
      errors: [`Unsupported --arch "${arch}"; expected one of: arm64, x64, universal`],
    };
  }

  const appBundlePath = resolveAppBundlePath(appDir);
  if (!appBundlePath) {
    return {
      ok: false,
      appBundlePath: null,
      arch,
      passed,
      errors: [`No macOS .app bundle (Contents/) found under: ${path.resolve(appDir)}`],
    };
  }

  const contentsDir = path.join(appBundlePath, 'Contents');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
  const unpackedNodeModules = path.join(unpackedDir, 'node_modules');

  // 1. Info.plist
  const infoPlist = path.join(contentsDir, 'Info.plist');
  if (isNonEmptyFile(infoPlist)) {
    passed.push('Contents/Info.plist present');
  } else {
    errors.push(`Missing or empty Info.plist: ${infoPlist}`);
  }

  // 2. app.asar
  const appAsar = path.join(resourcesDir, 'app.asar');
  if (isNonEmptyFile(appAsar)) {
    passed.push('Contents/Resources/app.asar present');
  } else {
    errors.push(`Missing or empty app.asar: ${appAsar}`);
  }

  // 3. visual-dictionary.sqlite
  const visualDict = path.join(resourcesDir, 'visual-kb', 'visual-dictionary.sqlite');
  if (isNonEmptyFile(visualDict)) {
    passed.push('Contents/Resources/visual-kb/visual-dictionary.sqlite present');
  } else {
    errors.push(`Missing or empty visual-dictionary.sqlite: ${visualDict}`);
  }

  // 4. LICENSES.chromium.html reachable inside .app bundle
  const licenseCandidates = [
    path.join(contentsDir, 'LICENSES.chromium.html'),
    path.join(resourcesDir, 'LICENSES.chromium.html'),
    path.join(resourcesDir, 'LICENSES', 'electron', 'LICENSES.chromium.html'),
  ];
  const foundLicense = licenseCandidates.find((candidate) => isNonEmptyFile(candidate));
  if (foundLicense) {
    passed.push(
      `LICENSES.chromium.html present (${path.relative(appBundlePath, foundLicense).replace(/\\/g, '/')})`,
    );
  } else {
    errors.push('Missing LICENSES.chromium.html inside .app bundle');
  }

  // 5. app.asar.unpacked exists
  if (!existsSync(unpackedDir)) {
    errors.push(`Missing app.asar.unpacked directory: ${unpackedDir}`);
  } else {
    const requiredArches = arch === 'universal' ? ['arm64', 'x64'] : [arch];

    // 6. sqlite-vec vec0.dylib matching target arch(es)
    const sqliteVecDist = resolveSqliteVecDistDir(unpackedNodeModules);
    if (!sqliteVecDist) {
      errors.push('Missing @photostructure/sqlite-vec/dist in app.asar.unpacked/node_modules');
    } else {
      let vecOk = true;
      for (const reqArch of requiredArches) {
        const vecDylib = path.join(sqliteVecDist, `darwin-${reqArch}`, 'vec0.dylib');
        if (!isNonEmptyFile(vecDylib)) {
          errors.push(`Missing matching sqlite-vec binary: darwin-${reqArch}/vec0.dylib`);
          vecOk = false;
        } else if (
          !checkMachoBinaryArch(
            vecDylib,
            [reqArch],
            `sqlite-vec darwin-${reqArch}/vec0.dylib`,
            strictBinaryHeaders,
            errors,
          )
        ) {
          vecOk = false;
        }
      }
      const allowedVecDirs = new Set(requiredArches.map((a) => `darwin-${a}`));
      for (const entry of readdirSync(sqliteVecDist, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (/^(?:win32|darwin|linux)-.+/.test(entry.name) && !allowedVecDirs.has(entry.name)) {
          errors.push(`Unexpected foreign/mismatched sqlite-vec directory: ${entry.name}`);
          vecOk = false;
        }
      }
      if (vecOk) {
        passed.push(`sqlite-vec vec0.dylib verified for darwin-${arch}`);
      }
    }

    // 7. better-sqlite3 prebuilds/darwin-*.node & NO build/Release/*.node
    const betterSqliteDir = path.join(unpackedNodeModules, 'better-sqlite3');
    const prebuildsDir = path.join(betterSqliteDir, 'prebuilds');
    let bsPrebuildsOk = true;
    for (const reqArch of requiredArches) {
      const prebuildFile = path.join(prebuildsDir, `darwin-${reqArch}.node`);
      if (!isNonEmptyFile(prebuildFile)) {
        errors.push(`Missing better-sqlite3 prebuild: prebuilds/darwin-${reqArch}.node`);
        bsPrebuildsOk = false;
      } else if (
        !checkMachoBinaryArch(
          prebuildFile,
          [reqArch],
          `better-sqlite3 prebuilds/darwin-${reqArch}.node`,
          strictBinaryHeaders,
          errors,
        )
      ) {
        bsPrebuildsOk = false;
      }
    }
    if (existsSync(prebuildsDir)) {
      const allowedPrebuilds = new Set(requiredArches.map((a) => `darwin-${a}.node`));
      for (const entry of readdirSync(prebuildsDir)) {
        if (entry.endsWith('.node') && !allowedPrebuilds.has(entry)) {
          errors.push(`Unexpected foreign/mismatched better-sqlite3 prebuild: ${entry}`);
          bsPrebuildsOk = false;
        }
      }
    }
    if (bsPrebuildsOk) {
      passed.push(`better-sqlite3 prebuilds verified for darwin-${arch}`);
    }

    const releaseDir = path.join(betterSqliteDir, 'build', 'Release');
    if (existsSync(releaseDir)) {
      const leakedNodeFiles = readdirSync(releaseDir).filter((name) => name.endsWith('.node'));
      if (leakedNodeFiles.length > 0) {
        errors.push(
          `Found better-sqlite3/build/Release native binary that could poison cross-arch builds: ${leakedNodeFiles.join(', ')}`,
        );
      } else {
        passed.push('No better-sqlite3/build/Release/*.node present');
      }
    } else {
      passed.push('No better-sqlite3/build/Release/*.node present');
    }

    // 8. Zero foreign .dll / .exe / .so binaries inside app.asar.unpacked and native resources
    //    (platform-independent WASM v1 side modules under quickjs-wasi/extensions/ are verified by magic header)
    const foreignUnpacked = collectForeignBinaries(unpackedDir, 'app.asar.unpacked', {
      allowQuickJsWasiWasm: true,
    });
    const foreignAgy = collectForeignBinaries(path.join(resourcesDir, 'agy-bridge'), 'agy-bridge');
    const foreignLlama = collectForeignBinaries(
      path.join(resourcesDir, 'local-llama'),
      'local-llama',
    );
    const allForeign = [...foreignUnpacked, ...foreignAgy, ...foreignLlama];
    if (allForeign.length > 0) {
      errors.push(
        `Found ${allForeign.length} foreign non-macOS binary file(s): ${allForeign.join(', ')}`,
      );
    } else {
      passed.push('Zero foreign .dll/.exe/.so binaries in unpacked resources');
    }

    // 9. Mach-O header verification across app.asar.unpacked binaries
    try {
      const scan = assertNativeBinariesMatchTargetArch({
        unpackedRoot: unpackedDir,
        resourcesDir,
        platform: 'darwin',
        arch,
        strictUnknown: strictBinaryHeaders,
      });
      passed.push(`Native Mach-O headers verified (${scan.checked} scanned)`);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    // 10. @closure/native-core target-arch .node present & no foreign-platform copies
    const closureScopeDir = path.join(unpackedNodeModules, '@closure');
    const nativeCoreRoot = path.join(closureScopeDir, 'native-core');
    const foundNativeCoreTriples = new Set();
    if (existsSync(closureScopeDir)) {
      for (const entry of readdirSync(closureScopeDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('native-core-')) continue;
        const triple = entry.name.slice('native-core-'.length);
        const expectedNode = path.join(
          closureScopeDir,
          entry.name,
          `closure-native-core.${triple}.node`,
        );
        if (isNonEmptyFile(expectedNode)) foundNativeCoreTriples.add(triple);
        if (!requiredArches.some((a) => triple === `darwin-${a}`)) {
          errors.push(`Unexpected foreign/mismatched @closure/native-core package: ${entry.name}`);
        }
      }
    }
    if (existsSync(nativeCoreRoot)) {
      for (const entry of readdirSync(nativeCoreRoot, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const m = /^closure-native-core\.(.+)\.node$/.exec(entry.name);
        if (!m) continue;
        const triple = m[1];
        if (isNonEmptyFile(path.join(nativeCoreRoot, entry.name))) {
          foundNativeCoreTriples.add(triple);
        }
        if (!requiredArches.some((a) => triple === `darwin-${a}`)) {
          errors.push(`Unexpected foreign/mismatched @closure/native-core binary: ${entry.name}`);
        }
      }
    }
    if (foundNativeCoreTriples.size > 0) {
      const missingNativeCore = requiredArches.filter(
        (a) => !foundNativeCoreTriples.has(`darwin-${a}`),
      );
      if (missingNativeCore.length > 0) {
        errors.push(
          `Missing @closure/native-core binary for darwin-${missingNativeCore.join('/')}`,
        );
      } else {
        passed.push(`@closure/native-core verified for darwin-${arch}`);
      }
    } else {
      errors.push(`Missing @closure/native-core binary for darwin-${arch}`);
    }
  }

  let codesign;
  if (verifyCodesign) {
    codesign = runMacCodesignCheck(appBundlePath, { execFileSyncFn, hostPlatform }, passed, errors);
  }

  return {
    ok: errors.length === 0,
    appBundlePath,
    arch,
    passed,
    errors,
    ...(codesign ? { codesign } : {}),
  };
}

function parseArgs(argv) {
  let appDir = '';
  let arch = '';
  let verifyCodesign = false;
  let strictBinaryHeaders = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--app-dir') {
      appDir = argv[++i] ?? '';
    } else if (arg === '--arch') {
      arch = (argv[++i] ?? '').toLowerCase();
    } else if (arg === '--verify-codesign') {
      verifyCodesign = true;
    } else if (arg === '--strict-binary-headers') {
      strictBinaryHeaders = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/verify-mac-app-bundle.mjs --app-dir <dir-or-.app> --arch <arm64|x64|universal> [--verify-codesign] [--strict-binary-headers]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { appDir, arch, verifyCodesign, strictBinaryHeaders };
}

function normSelfPath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

if (process.argv[1] && normSelfPath(process.argv[1]) === normSelfPath(__filename)) {
  try {
    const { appDir, arch, verifyCodesign, strictBinaryHeaders } = parseArgs(process.argv.slice(2));
    const result = verifyMacAppBundle({ appDir, arch, verifyCodesign, strictBinaryHeaders });
    console.log(
      `\nmacOS .app bundle verification (${result.arch ?? 'unknown'}): ${result.appBundlePath ?? appDir}`,
    );
    for (const line of result.passed) console.log(`  ✓ ${line}`);
    if (!result.ok) {
      for (const line of result.errors) console.error(`  ✗ ${line}`);
      console.error(`\nFailed with ${result.errors.length} error(s).`);
      process.exit(1);
    }
    console.log(`\nAll checks passed (${result.passed.length}).`);
  } catch (err) {
    console.error(`[verify-mac-app-bundle] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
