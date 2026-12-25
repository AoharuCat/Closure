import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertAllowedReleaseUrl,
  selectMacosReleaseAsset,
} from '../calibrate-macos-llama.mjs';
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
  assert.ok(wf.on.pull_request);
  assert.deepEqual(wf.permissions, { contents: 'read' });
  assert.deepEqual(wf.jobs['publish-native-prebuilds'].permissions, { contents: 'write' });
  assert.equal(wf.jobs['resolve-matrix'].permissions, undefined);
  assert.equal(wf.jobs['build-matrix'].permissions, undefined);
  assert.equal(wf.jobs['assemble-checksums'].permissions, undefined);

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

  const raw = readFileSync(
    path.join(REPO_ROOT, '.github/workflows/build-native-core.yml'),
    'utf8',
  );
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
  assert.match(JSON.stringify(wf.jobs['calibrate-llama-macos'].steps), /calibrate-macos-llama\.mjs/);
});

test('ci.yml adds serial visual-cdp-mac reusing build-smoke-pack-mac dist (macOS concurrency <= 2)', () => {
  const wf = readYaml('.github/workflows/ci.yml');
  const buildMac = wf.jobs['build-smoke-pack-mac'];
  assert.match(JSON.stringify(buildMac.steps), /mac-arm64-built-shell/);

  const cdpMac = wf.jobs['visual-cdp-mac'];
  assert.ok(cdpMac, 'ci.yml must define visual-cdp-mac');
  assert.equal(cdpMac['runs-on'], 'macos-latest');
  assert.deepEqual(cdpMac.needs, ['build-smoke-pack-mac', 'test-shell-mac-2']);
  const cdpText = JSON.stringify(cdpMac.steps);
  assert.match(cdpText, /caffeinate -d -i/);
  assert.match(cdpText, /--workers=1/);
  assert.match(cdpText, /consoleErrors\.length, 0/);
  assert.match(cdpText, /cdp-visual-mac-arm64/);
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
      readFileSync(path.join(REPO_ROOT, 'packages/native-core/npm', triple, 'package.json'), 'utf8'),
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
    writeFileSync(path.join(artDir, 'SHA256SUMS.txt'), `${sha}  closure-native-core.linux-x64-gnu.node\n`);

    const repo = path.join(tmp, 'repo');
    mkdirSync(path.join(repo, 'packages/native-core'), { recursive: true });
    writeFileSync(path.join(repo, 'packages/native-core/closure-native-core.win32-x64-msvc.node'), 'stale');

    const res = hydrateNativeCore({
      artifactsDir: artDir,
      targets: ['linux-x64-gnu'],
      verifySha256: true,
      repoRoot: repo,
    });
    assert.equal(res.hydrated.length, 1);
    assert.equal(res.removedForeign, 1);
    assert.equal(
      existsSync(path.join(repo, 'packages/native-core/npm/linux-x64-gnu/closure-native-core.linux-x64-gnu.node')),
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
    writeFileSync(path.join(artDir, 'SHA256SUMS.txt'), `${'0'.repeat(64)}  closure-native-core.linux-x64-gnu.node\n`);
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
