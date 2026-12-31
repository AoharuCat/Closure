import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertAllowedReleaseUrl, selectMacosReleaseAsset } from '../calibrate-macos-llama.mjs';
import { hydrateNativeCore } from '../hydrate-native-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const shellRequire = createRequire(
  path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'shell', 'package.json'),
);
const YAML = shellRequire('yaml');

const readYaml = (rel) => YAML.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8'));

test('build-native-core.yml enforces triggers, least privilege, safe env interpolation, and 4+2 matrix', () => {
  const wf = readYaml('.github/workflows/build-native-core.yml');
  assert.equal(wf.name, 'Build Native Core');
  assert.ok(wf.on.workflow_call);
  assert.ok(wf.on.workflow_dispatch);
  assert.ok(wf.on.push);
  assert.ok(
    wf.on.push.branches?.includes('**'),
    "build-native-core.yml on.push must restrict branches to ['**'] so tag pushes do not duplicate release.yml",
  );
  assert.ok(wf.on.pull_request);
  assert.deepEqual(wf.permissions, { contents: 'read' });
  assert.equal(wf.on.workflow_dispatch.inputs.publish_release, undefined);
  assert.equal(wf.jobs['publish-native-prebuilds'], undefined);
  for (const [jobName, job] of Object.entries(wf.jobs)) {
    assert.equal(
      job.permissions,
      undefined,
      `build-native-core.yml job "${jobName}" must inherit read-only top-level permissions`,
    );
  }
  const callOutputs = Object.entries(wf.on.workflow_call.outputs ?? {});
  assert.ok(callOutputs.length > 0, 'workflow_call must expose outputs');
  for (const [outName, outDef] of callOutputs) {
    const match = /^\$\{\{\s*jobs\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_-]+)\s*\}\}$/.exec(
      String(outDef?.value ?? ''),
    );
    assert.ok(
      match,
      `workflow_call output "${outName}" must reference jobs.<id>.outputs.<name>, got: ${outDef?.value}`,
    );
    const [, jobId, jobOutKey] = match;
    assert.ok(
      wf.jobs[jobId]?.outputs?.[jobOutKey] !== undefined,
      `workflow_call output "${outName}" references missing ${jobId}.outputs.${jobOutKey}`,
    );
  }

  for (const [jobName, job] of Object.entries(wf.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run !== 'string') continue;
      assert.doesNotMatch(
        step.run,
        /\$\{\{\s*(?:needs|inputs)\./,
        `build-native-core.yml job "${jobName}" step "${step.name}" must pass needs/inputs via env:`,
      );
    }
  }

  const raw = readFileSync(path.join(REPO_ROOT, '.github/workflows/build-native-core.yml'), 'utf8');
  for (const triple of [
    'win32-x64-msvc',
    'win32-arm64-msvc',
    'darwin-arm64',
    'darwin-x64',
    'linux-x64-gnu',
    'linux-arm64-gnu',
  ]) {
    assert.ok(raw.includes(triple), `Missing triple ${triple} in build-native-core.yml`);
  }
  assert.match(raw, /target-feature=\+crt-static/);
  assert.match(raw, /macosx_target: '12\.0'/);
  assert.match(raw, /codesign --force --sign -/);
  assert.match(raw, /GLIBC_2\.31/);
  assert.match(raw, /inspectBinaryFormatAndArch/);
  assert.match(raw, /SHA256SUMS\.txt/);

  // Cross-compile targets with native_test: false skip pnpm install, so Setup pnpm
  // and Setup Node.js pnpm caching must be gated on matrix.native_test to avoid
  // Post Setup Node.js failing with "Path Validation Error".
  assert.match(raw, /native_test:\s*false/);
  const buildMatrixSteps = wf.jobs['build-matrix'].steps;
  const idxMsvc = buildMatrixSteps.findIndex((s) => s.uses === 'ilammy/msvc-dev-cmd@v1');
  const idxCompile = buildMatrixSteps.findIndex((s) => s.name === 'Compile Rust cdylib to .node');
  assert.ok(idxMsvc >= 0, 'build-matrix must include ilammy/msvc-dev-cmd@v1');
  assert.ok(idxCompile > idxMsvc, 'ilammy/msvc-dev-cmd@v1 must run before Compile Rust cdylib');
  assert.equal(buildMatrixSteps[idxMsvc].if, "matrix.triple == 'win32-arm64-msvc'");
  assert.equal(buildMatrixSteps[idxMsvc].with?.arch, 'amd64_arm64');
  const compileStep = buildMatrixSteps[idxCompile];
  assert.ok(compileStep?.run, 'build-matrix must include Compile Rust cdylib to .node step');
  assert.match(compileStep.run, /"win32-arm64-msvc"/);
  assert.match(compileStep.run, /Hostx64\\\\arm64/);
  assert.match(compileStep.run, /cygpath -u "\$\{MSVC_ARM64_DIR\}"/);
  assert.match(
    compileStep.run,
    /CARGO_TARGET_AARCH64_PC_WINDOWS_MSVC_LINKER="\$\{MSVC_ARM64_DIR\}\\\\link\.exe"/,
  );
  assert.match(compileStep.run, /command -v link/);
  assert.match(compileStep.run, /\/usr\/bin\/\*/);

  const glibcStep = buildMatrixSteps.find((s) =>
    /Verify Linux GLIBC symbol ceiling/.test(s.name ?? ''),
  );
  assert.ok(glibcStep?.run, 'build-matrix must include Linux GLIBC symbol ceiling check');
  assert.match(glibcStep.run, /readelf -W --dyn-syms/);
  assert.match(glibcStep.run, /GLIBC_\[0-9\]\+\(\\\.\[0-9\]\+\)\+/);
  assert.match(glibcStep.run, /LC_ALL=C sort -Vu/);
  assert.match(glibcStep.run, /LC_ALL=C sort -V/);
  assert.match(glibcStep.run, /test -n "\$\{MAX_GLIBC\}"/);
  assert.doesNotMatch(glibcStep.run, /objdump -T/);
  const setupPnpm = buildMatrixSteps.find((s) => s.uses?.startsWith('pnpm/action-setup@'));
  assert.ok(setupPnpm, 'build-matrix must include pnpm/action-setup');
  assert.equal(
    setupPnpm.if,
    'matrix.native_test == true',
    'Setup pnpm must be gated on matrix.native_test == true',
  );
  const setupNode = buildMatrixSteps.find((s) => s.uses?.startsWith('actions/setup-node@'));
  assert.ok(setupNode, 'build-matrix must include actions/setup-node');
  assert.notEqual(
    setupNode.with?.cache,
    'pnpm',
    'Setup Node.js must not unconditionally set cache: pnpm while native_test: false targets exist',
  );
  assert.equal(
    setupNode.with?.cache,
    "${{ matrix.native_test && 'pnpm' || '' }}",
    'Setup Node.js cache must be enabled only when matrix.native_test is true',
  );
  for (const step of buildMatrixSteps) {
    if (typeof step.run === 'string' && /\bpnpm\b/.test(step.run)) {
      assert.equal(
        step.if,
        'matrix.native_test == true',
        `build-matrix step "${step.name}" invokes pnpm without if: matrix.native_test == true`,
      );
    }
  }
});

test('calibrate-macos-runtimes.yml is manual read-only and never raw-interpolates inputs', () => {
  const wf = readYaml('.github/workflows/calibrate-macos-runtimes.yml');
  assert.ok(wf.on.workflow_dispatch?.inputs?.llama_tag);
  assert.ok(wf.on.workflow_dispatch?.inputs?.arches);
  assert.deepEqual(wf.permissions, { contents: 'read' });
  for (const [jobName, job] of Object.entries(wf.jobs)) {
    assert.equal(job.permissions, undefined);
    for (const step of job.steps ?? []) {
      if (typeof step.run === 'string') {
        assert.doesNotMatch(step.run, /\$\{\{\s*(?:needs|inputs)\./, `${jobName}/${step.name}`);
      }
    }
  }
  assert.match(
    JSON.stringify(wf.jobs['calibrate-llama-macos'].steps),
    /calibrate-macos-llama\.mjs/,
  );
});

test('ci.yml adds serial visual-cdp-mac reusing build-smoke-pack-mac dist (macOS concurrency <= 2)', () => {
  const wf = readYaml('.github/workflows/ci.yml');
  const buildSmoke = wf.jobs['build-smoke-pack'];
  assert.match(JSON.stringify(buildSmoke.steps), /@closure\/native-core build/);
  assert.doesNotMatch(
    JSON.stringify(buildSmoke.steps),
    /mac-arm64-built-shell/,
    'build-smoke-pack (ubuntu/windows) must not upload mac-arm64-built-shell',
  );

  const buildMac = wf.jobs['build-smoke-pack-mac'];
  const buildMacText = JSON.stringify(buildMac.steps);
  assert.match(buildMacText, /@closure\/native-core build/);
  assert.match(buildMacText, /mac-arm64-built-shell/);
  assert.match(buildMacText, /mac-arm64-native-core/);

  const cdpMac = wf.jobs['visual-cdp-mac'];
  assert.ok(cdpMac, 'ci.yml must define visual-cdp-mac');
  assert.equal(cdpMac['runs-on'], 'macos-latest');
  assert.deepEqual(cdpMac.needs, ['build-smoke-pack-mac', 'test-shell-mac-2']);
  const cdpText = JSON.stringify(cdpMac.steps);
  assert.match(cdpText, /mac-arm64-native-core/);
  assert.match(cdpText, /caffeinate -d -i/);
  assert.match(cdpText, /--workers=1/);
  assert.match(cdpText, /consoleErrors\.length, 0/);
  assert.match(cdpText, /cdp-visual-mac-arm64/);
});

test('electron-builder configs exclude @closure/native-core npm/scripts and portable excludes nested foreign triples', () => {
  const configs = [
    'apps/desktop/client/shell/electron-builder.lite.yml',
    'apps/desktop/client/shell/electron-builder.yml',
    'apps/desktop/client/shell/electron-builder.portable.yml',
    'apps/desktop/client/shell/electron-builder.portable.lite.yml',
  ];
  for (const rel of configs) {
    const cfg = readYaml(rel);
    assert.ok(
      cfg.files.includes(
        '!node_modules/@closure/native-core/{src,target,npm,scripts,Cargo.toml,Cargo.lock,build.rs,test}/**',
      ),
      `${rel} must exclude npm and scripts inside @closure/native-core`,
    );
    if (rel.includes('portable')) {
      assert.ok(
        cfg.files.includes(
          '!node_modules/@closure/native-core/node_modules/@closure/native-core-!(win32-x64-msvc)/**',
        ),
        `${rel} must exclude nested foreign @closure/native-core-* triples`,
      );
    }
  }
});

test('all 6 packages/native-core/npm manifests match packaging contract', () => {
  const expected = [
    ['win32-x64-msvc', 'win32', 'x64', false],
    ['win32-arm64-msvc', 'win32', 'arm64', false],
    ['darwin-arm64', 'darwin', 'arm64', false],
    ['darwin-x64', 'darwin', 'x64', false],
    ['linux-x64-gnu', 'linux', 'x64', true],
    ['linux-arm64-gnu', 'linux', 'arm64', true],
  ];
  for (const [triple, osName, cpuName, needsGlibc] of expected) {
    const pkg = JSON.parse(
      readFileSync(
        path.join(REPO_ROOT, 'packages/native-core/npm', triple, 'package.json'),
        'utf8',
      ),
    );
    const bin = `closure-native-core.${triple}.node`;
    assert.equal(pkg.name, `@closure/native-core-${triple}`);
    assert.deepEqual(pkg.os, [osName]);
    assert.deepEqual(pkg.cpu, [cpuName]);
    assert.equal(pkg.main, bin);
    assert.deepEqual(pkg.files, [bin]);
    assert.equal(pkg.license, 'AGPL-3.0-or-later');
    if (needsGlibc) assert.deepEqual(pkg.libc, ['glibc']);
    else assert.equal(pkg.libc, undefined);
  }
});

test('hydrate-native-core.mjs (<=140L) verifies SHA-256 + ELF header, hydrates atomically, and cleans foreign root .node', () => {
  const lineCount = readFileSync(path.join(REPO_ROOT, 'scripts/hydrate-native-core.mjs'), 'utf8')
    .trimEnd()
    .split(/\r?\n/).length;
  assert.ok(lineCount <= 140, `Expected hydrate-native-core.mjs <= 140 lines, got ${lineCount}`);

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'closure-hydrate-test-'));
  try {
    const elf = Buffer.alloc(64, 0);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
    elf.writeUInt16LE(0x3e, 18); // x86_64
    const sha = createHash('sha256').update(elf).digest('hex');

    const artDir = path.join(tmp, 'artifacts');
    const targetDir = path.join(artDir, 'native-core-linux-x64-gnu');
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(path.join(targetDir, 'closure-native-core.linux-x64-gnu.node'), elf);
    writeFileSync(
      path.join(artDir, 'SHA256SUMS.txt'),
      `${sha}  closure-native-core.linux-x64-gnu.node\n`,
    );

    const repo = path.join(tmp, 'repo');
    mkdirSync(path.join(repo, 'packages/native-core'), { recursive: true });
    writeFileSync(
      path.join(repo, 'packages/native-core/closure-native-core.win32-x64-msvc.node'),
      'stale',
    );

    const res = hydrateNativeCore({
      artifactsDir: artDir,
      targets: ['linux-x64-gnu'],
      verifySha256: true,
      repoRoot: repo,
    });
    assert.equal(res.hydrated.length, 1);
    assert.equal(res.removedForeign, 1);
    assert.equal(
      existsSync(
        path.join(
          repo,
          'packages/native-core/npm/linux-x64-gnu/closure-native-core.linux-x64-gnu.node',
        ),
      ),
      true,
    );
    assert.equal(
      existsSync(path.join(repo, 'packages/native-core/closure-native-core.win32-x64-msvc.node')),
      false,
    );

    // Wrong arch expectation fails closed
    assert.throws(
      () =>
        hydrateNativeCore({
          artifactsDir: artDir,
          targets: ['darwin-arm64'],
          verifySha256: false,
          repoRoot: repo,
        }),
      /Missing artifact/,
    );
    // SHA-256 mismatch fails closed
    writeFileSync(
      path.join(artDir, 'SHA256SUMS.txt'),
      `${'0'.repeat(64)}  closure-native-core.linux-x64-gnu.node\n`,
    );
    assert.throws(
      () =>
        hydrateNativeCore({
          artifactsDir: artDir,
          targets: ['linux-x64-gnu'],
          verifySha256: true,
          repoRoot: repo,
        }),
      /SHA-256 mismatch/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('calibrate-macos-llama helpers handle both .tar.gz and .zip assets and block untrusted URLs', () => {
  const tarRel = {
    assets: [
      {
        name: 'llama-b12676-bin-macos-arm64.tar.gz',
        size: 123456,
        browser_download_url:
          'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-macos-arm64.tar.gz',
      },
    ],
  };
  assert.equal(selectMacosReleaseAsset(tarRel, 'b12676', 'arm64').archiveFormat, 'tar.gz');

  const zipRel = {
    assets: [
      {
        name: 'llama-b12676-bin-macos-x64.zip',
        size: 654321,
        browser_download_url:
          'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-macos-x64.zip',
      },
    ],
  };
  assert.equal(selectMacosReleaseAsset(zipRel, 'b12676', 'x64').archiveFormat, 'zip');

  assert.throws(() => assertAllowedReleaseUrl('http://github.com/a'), /non-HTTPS/);
  assert.throws(() => assertAllowedReleaseUrl('https://evil.example.com/a'), /Disallowed host/);
});

test('build-native.mjs skips cargo when a hydrated npm/<triple> prebuilt binding exists and keeps package root clean', () => {
  const tripleMap = {
    'win32-x64': 'win32-x64-msvc',
    'win32-arm64': 'win32-arm64-msvc',
    'darwin-arm64': 'darwin-arm64',
    'darwin-x64': 'darwin-x64',
    'linux-x64': 'linux-x64-gnu',
    'linux-arm64': 'linux-arm64-gnu',
  };
  const triple = tripleMap[`${process.platform}-${process.arch}`];
  assert.ok(triple, `Unsupported test host ${process.platform}-${process.arch}`);

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'closure-build-native-skip-'));
  try {
    const scriptsDir = path.join(tmp, 'scripts');
    const srcDir = path.join(tmp, 'src');
    const hydratedDir = path.join(tmp, 'npm', triple);
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(hydratedDir, { recursive: true });

    const scriptPath = path.join(scriptsDir, 'build-native.mjs');
    copyFileSync(path.join(REPO_ROOT, 'packages/native-core/scripts/build-native.mjs'), scriptPath);
    writeFileSync(path.join(tmp, 'Cargo.toml'), '[package]\nname = "stub"\n');
    writeFileSync(path.join(srcDir, 'lib.rs'), 'pub fn stub() {}\n');
    const hydratedBin = path.join(hydratedDir, `closure-native-core.${triple}.node`);
    writeFileSync(hydratedBin, 'fake-prebuilt');

    const rootBin = path.join(tmp, `closure-native-core.${triple}.node`);
    const freshOut = execFileSync(process.execPath, [scriptPath, '--release'], {
      cwd: tmp,
      env: { ...process.env, PATH: '', Path: '' },
      encoding: 'utf8',
    });
    assert.match(freshOut, /hydrated prebuilt binding found.*skipping cargo build/i);
    assert.equal(existsSync(rootBin), false, 'Must not copy hydrated .node into package root');

    // Older hydrated .node without CLOSURE_NATIVE_CORE_PREBUILT=1 must NOT skip cargo
    const oldTime = new Date('2020-01-01T00:00:00Z');
    utimesSync(hydratedBin, oldTime, oldTime);
    const baseEnv = { ...process.env, PATH: '', Path: '' };
    delete baseEnv.CLOSURE_NATIVE_CORE_PREBUILT;
    assert.throws(
      () =>
        execFileSync(process.execPath, [scriptPath, '--release'], {
          cwd: tmp,
          env: baseEnv,
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      /failed to invoke cargo/i,
    );

    // Older hydrated .node still skips when CLOSURE_NATIVE_CORE_PREBUILT=1
    const forcedEnvOut = execFileSync(process.execPath, [scriptPath, '--release'], {
      cwd: tmp,
      env: { ...baseEnv, CLOSURE_NATIVE_CORE_PREBUILT: '1' },
      encoding: 'utf8',
    });
    assert.match(forcedEnvOut, /hydrated prebuilt binding found.*skipping cargo build/i);
    assert.equal(existsSync(rootBin), false, 'Must not copy hydrated .node into package root');

    // Fresh hydrated .node must NOT bypass --debug or --force
    const now = new Date();
    utimesSync(hydratedBin, now, now);
    for (const flag of ['--debug', '--force']) {
      assert.throws(
        () =>
          execFileSync(process.execPath, [scriptPath, flag], {
            cwd: tmp,
            env: { ...baseEnv, CLOSURE_NATIVE_CORE_PREBUILT: '1' },
            encoding: 'utf8',
            stdio: 'pipe',
          }),
        /failed to invoke cargo/i,
        `${flag} must invoke cargo even with fresh hydrated prebuilt`,
      );
    }

    // Fresh root .node + stale hydrated .node removes stale hydrated binding so root takes effect
    writeFileSync(rootBin, 'fresh-root-build');
    utimesSync(hydratedBin, oldTime, oldTime);
    const staleCleanupOut = execFileSync(process.execPath, [scriptPath, '--release'], {
      cwd: tmp,
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.match(staleCleanupOut, /removed stale hydrated binding/i);
    assert.match(staleCleanupOut, /up-to-date.*skipping cargo build/i);
    assert.equal(existsSync(hydratedBin), false, 'Stale hydrated .node must be removed');
    assert.equal(existsSync(rootBin), true, 'Root .node must be preserved');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('turbo.json isolates @closure/native-core#build env and excludes npm/**/*.node from outputs', () => {
  const turbo = JSON.parse(readFileSync(path.join(REPO_ROOT, 'turbo.json'), 'utf8'));
  assert.deepEqual(turbo.tasks.build.outputs, ['dist/**', '*.node']);
  const nativeBuild = turbo.tasks['@closure/native-core#build'];
  assert.ok(nativeBuild, 'turbo.json must define @closure/native-core#build');
  assert.deepEqual(nativeBuild.dependsOn, ['^build']);
  assert.ok(
    nativeBuild.env?.includes('CLOSURE_NATIVE_CORE_PREBUILT'),
    '@closure/native-core#build must declare CLOSURE_NATIVE_CORE_PREBUILT in env',
  );
  assert.deepEqual(nativeBuild.outputs, ['dist/**', '*.node']);
});
