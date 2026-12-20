import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import {
  assertNativeBinariesMatchTargetArch,
  inspectBinaryBuffer,
  inspectBinaryFormatAndArch,
} from '../../apps/desktop/client/shell/build/binaryArchInspect.mjs';
import { buildNsisSmokePlan, runWinNsisInstallerSmoke } from '../smoke-win-nsis-installer.mjs';
import { verifyMacAppBundle } from '../verify-mac-app-bundle.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root, relPath, data) {
  const full = path.join(root, ...relPath.split('/'));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, data);
  return full;
}

function makePeHeader(machine) {
  const buf = Buffer.alloc(128);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  buf.writeUInt32LE(0x40, 0x3c); // e_lfanew = 64
  buf.write('PE\0\0', 0x40, 'ascii');
  buf.writeUInt16LE(machine, 0x44);
  return buf;
}

function makeMacho64LE(cpuType) {
  const buf = Buffer.alloc(32);
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(cpuType, 4);
  return buf;
}

function makeMachoFat(cpuTypes) {
  const buf = Buffer.alloc(8 + cpuTypes.length * 20);
  buf.writeUInt32BE(0xcafebabe, 0);
  buf.writeUInt32BE(cpuTypes.length, 4);
  cpuTypes.forEach((cpuType, idx) => {
    buf.writeUInt32BE(cpuType >>> 0, 8 + idx * 20);
  });
  return buf;
}

function makeElfHeader(machine, bigEndian = false) {
  const buf = Buffer.alloc(64);
  buf[0] = 0x7f;
  buf[1] = 0x45; // E
  buf[2] = 0x4c; // L
  buf[3] = 0x46; // F
  buf[4] = 2; // 64-bit
  buf[5] = bigEndian ? 2 : 1;
  if (bigEndian) {
    buf.writeUInt16BE(machine, 18);
  } else {
    buf.writeUInt16LE(machine, 18);
  }
  return buf;
}

function makeWasmHeader() {
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00]);
}

function createFakeMacBundleWithHeaders(arm64Bytes, x64Bytes) {
  const root = makeTempDir('closure-mac-verify-');
  const contents = path.join(root, 'Closure.app', 'Contents');
  const resources = path.join(contents, 'Resources');
  const nm = path.join(resources, 'app.asar.unpacked', 'node_modules');
  writeFile(contents, 'Info.plist', '<plist><dict></dict></plist>');
  writeFile(contents, 'LICENSES.chromium.html', '<html></html>');
  writeFile(resources, 'app.asar', Buffer.from([0x04, 0, 0, 0]));
  writeFile(resources, 'visual-kb/visual-dictionary.sqlite', Buffer.from('SQLite format 3\0'));
  if (arm64Bytes) {
    writeFile(nm, '@photostructure/sqlite-vec/dist/darwin-arm64/vec0.dylib', arm64Bytes);
    writeFile(nm, 'better-sqlite3/prebuilds/darwin-arm64.node', arm64Bytes);
  }
  if (x64Bytes) {
    writeFile(nm, '@photostructure/sqlite-vec/dist/darwin-x64/vec0.dylib', x64Bytes);
    writeFile(nm, 'better-sqlite3/prebuilds/darwin-x64.node', x64Bytes);
  }
  return { root, appBundle: path.join(root, 'Closure.app'), resources, nm };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('binaryArchInspect accurately parses PE, Mach-O, Mach-O Fat, ELF, WASM, and Java class files', () => {
  assert.deepEqual(inspectBinaryBuffer(makePeHeader(0x8664)), { format: 'pe', arches: ['x64'] });
  assert.deepEqual(inspectBinaryBuffer(makePeHeader(0xaa64)), { format: 'pe', arches: ['arm64'] });
  assert.deepEqual(inspectBinaryBuffer(makePeHeader(0x014c)), { format: 'pe', arches: ['ia32'] });

  assert.deepEqual(inspectBinaryBuffer(makeMacho64LE(0x0100000c)), {
    format: 'macho',
    arches: ['arm64'],
  });
  assert.deepEqual(inspectBinaryBuffer(makeMacho64LE(0x01000007)), {
    format: 'macho',
    arches: ['x64'],
  });
  assert.deepEqual(inspectBinaryBuffer(makeMachoFat([0x01000007, 0x0100000c])), {
    format: 'macho-fat',
    arches: ['x64', 'arm64'],
  });

  assert.deepEqual(inspectBinaryBuffer(makeElfHeader(0x3e)), { format: 'elf', arches: ['x64'] });
  assert.deepEqual(inspectBinaryBuffer(makeElfHeader(0xb7)), { format: 'elf', arches: ['arm64'] });
  assert.deepEqual(inspectBinaryBuffer(makeElfHeader(0x28, true)), {
    format: 'elf',
    arches: ['armv7l'],
  });
  assert.deepEqual(inspectBinaryBuffer(makeWasmHeader()), { format: 'wasm', arches: ['wasm'] });

  const javaClass = Buffer.alloc(16);
  javaClass.writeUInt32BE(0xcafebabe, 0);
  javaClass.writeUInt32BE(61, 4); // major version 61
  assert.deepEqual(inspectBinaryBuffer(javaClass), { format: 'unknown', arches: [] });
});

test('binaryArchInspect handles file reads beyond initial buffer and truncated PE headers', () => {
  const dir = makeTempDir('closure-bin-arch-');
  const bigPe = Buffer.alloc(5000);
  bigPe[0] = 0x4d;
  bigPe[1] = 0x5a;
  bigPe.writeUInt32LE(4500, 0x3c);
  bigPe.write('PE\0\0', 4500, 'ascii');
  bigPe.writeUInt16LE(0xaa64, 4504);
  const bigPePath = writeFile(dir, 'large.exe', bigPe);
  assert.deepEqual(inspectBinaryFormatAndArch(bigPePath), { format: 'pe', arches: ['arm64'] });

  const badPePath = writeFile(dir, 'trunc.dll', Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const badInfo = inspectBinaryFormatAndArch(badPePath);
  assert.equal(badInfo.format, 'pe');
  assert.ok(badInfo.error);
});

test('assertNativeBinariesMatchTargetArch enforces target arch, quickjs-wasi WASM whitelist, and strictUnknown', () => {
  const dir = makeTempDir('closure-arch-guard-');
  const unpacked = path.join(dir, 'app.asar.unpacked');
  writeFile(
    unpacked,
    'node_modules/better-sqlite3/prebuilds/darwin-arm64.node',
    makeMacho64LE(0x0100000c),
  );
  writeFile(unpacked, 'node_modules/quickjs-wasi/extensions/url/url.so', makeWasmHeader());

  const okRes = assertNativeBinariesMatchTargetArch({
    unpackedRoot: unpacked,
    platform: 'darwin',
    arch: 'arm64',
    strictUnknown: true,
  });
  assert.equal(okRes.checked, 2);

  // Wrong Mach-O arch (x64 in arm64 bundle) fails closed
  writeFile(unpacked, 'node_modules/foo/bad.node', makeMacho64LE(0x01000007));
  assert.throws(
    () =>
      assertNativeBinariesMatchTargetArch({
        unpackedRoot: unpacked,
        platform: 'darwin',
        arch: 'arm64',
      }),
    /expected arch arm64, found macho \[x64\]/,
  );

  // Unwhitelisted WASM outside quickjs-wasi fails closed
  const wasmDir = makeTempDir('closure-wasm-guard-');
  writeFile(wasmDir, 'node_modules/rogue/mod.so', makeWasmHeader());
  assert.throws(
    () =>
      assertNativeBinariesMatchTargetArch({
        unpackedRoot: wasmDir,
        platform: 'darwin',
        arch: 'arm64',
      }),
    /outside quickjs-wasi whitelist/,
  );

  // Unknown garbage bytes pass when strictUnknown=false, fail when strictUnknown=true
  const unkDir = makeTempDir('closure-unk-guard-');
  writeFile(unkDir, 'node_modules/pkg/dummy.node', Buffer.from('ascii-fixture'));
  assert.doesNotThrow(() =>
    assertNativeBinariesMatchTargetArch({
      unpackedRoot: unkDir,
      platform: 'darwin',
      arch: 'arm64',
      strictUnknown: false,
    }),
  );
  assert.throws(
    () =>
      assertNativeBinariesMatchTargetArch({
        unpackedRoot: unkDir,
        platform: 'darwin',
        arch: 'arm64',
        strictUnknown: true,
      }),
    /unrecognized native binary header/,
  );
});

test('verifyMacAppBundle checks real Mach-O arch and handles --verify-codesign on darwin vs non-darwin', () => {
  const validArm64 = createFakeMacBundleWithHeaders(makeMacho64LE(0x0100000c), null);
  const nonDarwinRes = verifyMacAppBundle({
    appDir: validArm64.root,
    arch: 'arm64',
    verifyCodesign: true,
    strictBinaryHeaders: true,
    hostPlatform: 'win32',
  });
  assert.equal(nonDarwinRes.ok, true);
  assert.equal(nonDarwinRes.codesign?.status, 'skipped');
  assert.ok(nonDarwinRes.passed.some((p) => p.includes('skipped (non-darwin host)')));

  // Simulated darwin host: clean entitlements pass
  const cleanDarwin = verifyMacAppBundle({
    appDir: validArm64.root,
    arch: 'arm64',
    verifyCodesign: true,
    hostPlatform: 'darwin',
    execFileSyncFn: (_cmd, args) => {
      if (args.includes('--entitlements')) {
        return '<plist><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.app-sandbox</key><false/></dict></plist>';
      }
      return '';
    },
  });
  assert.equal(cleanDarwin.ok, true);
  assert.equal(cleanDarwin.codesign?.status, 'passed');

  // Simulated darwin host: forbidden app-sandbox and allow-dyld-environment-variables fail
  const badEntitlements = verifyMacAppBundle({
    appDir: validArm64.root,
    arch: 'arm64',
    verifyCodesign: true,
    hostPlatform: 'darwin',
    execFileSyncFn: (_cmd, args) => {
      if (args.includes('--entitlements')) {
        return '<plist><dict><key>com.apple.security.app-sandbox</key><true/><key>com.apple.security.cs.allow-dyld-environment-variables</key><true/></dict></plist>';
      }
      return '';
    },
  });
  assert.equal(badEntitlements.ok, false);
  assert.equal(badEntitlements.codesign?.status, 'failed');
  assert.ok(badEntitlements.errors.some((e) => e.includes('app-sandbox')));
  assert.ok(badEntitlements.errors.some((e) => e.includes('allow-dyld-environment-variables')));

  // Poisoned x64 binary inside arm64 bundle fails Mach-O check
  const poisoned = createFakeMacBundleWithHeaders(makeMacho64LE(0x01000007), null);
  const poisonRes = verifyMacAppBundle({ appDir: poisoned.root, arch: 'arm64' });
  assert.equal(poisonRes.ok, false);
  assert.ok(poisonRes.errors.some((e) => e.includes('Mach-O architecture mismatch')));
});

test('smoke-win-nsis-installer supports dry-run, rejects unsafe paths, and enforces CLOSURE_SMOKE + sync uninstall', () => {
  const installer = path.join(tmpdir(), 'Closure-Setup-0.5.0.exe');
  const fsRoot = path.parse(tmpdir()).root;
  assert.throws(
    () =>
      buildNsisSmokePlan({
        installerPath: installer,
        workRoot: path.join(process.cwd(), 'local-fixture-env'),
      }),
    /repository\/workspace directory/,
  );
  assert.throws(
    () => buildNsisSmokePlan({ installerPath: installer, workRoot: tmpdir() }),
    /system temp root/,
  );
  assert.throws(
    () => buildNsisSmokePlan({ installerPath: installer, workRoot: homedir() }),
    /real user profile directory/,
  );
  assert.throws(
    () =>
      buildNsisSmokePlan({
        installerPath: installer,
        workRoot: path.join(homedir(), 'sample-env', 'closure-smoke'),
      }),
    /real user profile directory/,
  );
  assert.throws(
    () =>
      buildNsisSmokePlan({
        installerPath: installer,
        workRoot: path.join(fsRoot, 'closure-non-temp-isolated-dir', 'smoke'),
      }),
    /outside strict os\.tmpdir\(\) subdirectory/,
  );
  const prevUserProfile = process.env.USERPROFILE;
  const fakeUserProfile = path.join(fsRoot, 'closure-test-fake-userprofile-root');
  process.env.USERPROFILE = fakeUserProfile;
  try {
    assert.throws(
      () =>
        buildNsisSmokePlan({
          installerPath: installer,
          workRoot: path.join(fakeUserProfile, '.closure'),
        }),
      /real user profile directory/,
    );
  } finally {
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }

  const dry = runWinNsisInstallerSmoke({
    installerPath: installer,
    dryRun: true,
    expectedArch: 'x64',
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.plan.smokeEnv.CLOSURE_BACKGROUND_WINDOW, '1');
  assert.equal(dry.plan.smokeEnv.CLOSURE_SMOKE, '1');
  assert.equal('CLOSURE_SMOKE_HEADLESS' in dry.plan.smokeEnv, false);
  assert.ok(dry.plan.smokeEnv.CLOSURE_PRIVATE_PROFILE);
  const coldStartStep = dry.plan.steps.find((s) => s.id === 'cold-start-check');
  assert.deepEqual(coldStartStep?.args, []);
  const uninstallStep = dry.plan.steps.find((s) => s.id === 'uninstall');
  assert.deepEqual(uninstallStep?.args, ['/S', `_?=${dry.plan.installDir}`]);

  // Full DI live run on simulated win32 filesystem
  const createFakeFs = (files) => ({
    existsSync: (p) => p === installer || files.has(path.resolve(p)),
    mkdirSync: () => {},
    writeFileSync: (p, content) => files.set(path.resolve(p), content),
    readFileSync: (p) => files.get(path.resolve(p)),
    rmSync: (p) => {
      const prefix = path.resolve(p);
      for (const k of [...files.keys()]) {
        if (k === prefix || k.startsWith(`${prefix}${path.sep}`)) files.delete(k);
      }
    },
    inspectBinary: () => ({ format: 'pe', arches: ['x64'] }),
  });

  const files = new Map();
  const commands = [];
  const fakeWorkRoot = path.join(tmpdir(), 'closure-di-smoke-test');
  const expectedInstallDir = path.join(fakeWorkRoot, 'app');

  const liveRes = runWinNsisInstallerSmoke({
    installerPath: installer,
    expectedArch: 'x64',
    workRoot: fakeWorkRoot,
    hostPlatform: 'win32',
    fsDeps: createFakeFs(files),
    runner: (cmd, args, opts) => {
      commands.push({ cmd, args, env: opts?.env });
      if (cmd === installer && args.includes('/S')) {
        const dArg = args.find((a) => a.startsWith('/D='));
        const installDir = dArg.slice(3);
        files.set(path.resolve(installDir, 'Closure.exe'), 'exe');
        files.set(path.resolve(installDir, 'Uninstall Closure.exe'), 'uninst');
        files.set(path.resolve(installDir, 'resources', 'app.asar'), 'asar');
        return { status: 0, stdout: '', stderr: '' };
      }
      if (path.basename(cmd) === 'Closure.exe') {
        return { status: 0, stdout: 'CLOSURE_SMOKE_READY\n', stderr: '' };
      }
      if (path.basename(cmd) === 'Uninstall Closure.exe' && args.includes('/S')) {
        files.delete(path.resolve(fakeWorkRoot, 'app', 'Closure.exe'));
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.mode, 'live');
  assert.equal(commands.length, 4); // install, cold-start, uninstall, reinstall
  assert.deepEqual(commands[1].args, []);
  assert.equal(commands[1].env?.CLOSURE_SMOKE, '1');
  assert.deepEqual(commands[2].args, ['/S', `_?=${expectedInstallDir}`]);
  assert.ok(liveRes.executedSteps.includes('verify-uninstall-and-sentinel'));
  assert.ok(liveRes.executedSteps.includes('reinstall'));

  // Cold-start fails closed if CLOSURE_SMOKE_READY marker is absent
  const missingMarkerFiles = new Map();
  assert.throws(
    () =>
      runWinNsisInstallerSmoke({
        installerPath: installer,
        expectedArch: 'x64',
        workRoot: path.join(tmpdir(), 'closure-di-smoke-no-marker'),
        hostPlatform: 'win32',
        fsDeps: createFakeFs(missingMarkerFiles),
        runner: (cmd, args) => {
          if (cmd === installer && args.includes('/S')) {
            const installDir = args.find((a) => a.startsWith('/D=')).slice(3);
            missingMarkerFiles.set(path.resolve(installDir, 'Closure.exe'), 'exe');
            missingMarkerFiles.set(path.resolve(installDir, 'Uninstall Closure.exe'), 'uninst');
            missingMarkerFiles.set(path.resolve(installDir, 'resources', 'app.asar'), 'asar');
          }
          return { status: 0, stdout: 'booted without marker', stderr: '' };
        },
      }),
    /CLOSURE_SMOKE_READY/,
  );

  // Cold-start fails closed if exit status is non-zero even when marker appears
  const nonZeroFiles = new Map();
  assert.throws(
    () =>
      runWinNsisInstallerSmoke({
        installerPath: installer,
        expectedArch: 'x64',
        workRoot: path.join(tmpdir(), 'closure-di-smoke-nonzero'),
        hostPlatform: 'win32',
        fsDeps: createFakeFs(nonZeroFiles),
        runner: (cmd, args) => {
          if (cmd === installer && args.includes('/S')) {
            const installDir = args.find((a) => a.startsWith('/D=')).slice(3);
            nonZeroFiles.set(path.resolve(installDir, 'Closure.exe'), 'exe');
            nonZeroFiles.set(path.resolve(installDir, 'Uninstall Closure.exe'), 'uninst');
            nonZeroFiles.set(path.resolve(installDir, 'resources', 'app.asar'), 'asar');
            return { status: 0, stdout: '', stderr: '' };
          }
          return { status: 1, stdout: 'CLOSURE_SMOKE_READY\n', stderr: 'crash on exit' };
        },
      }),
    /exited with code 1/,
  );
});
