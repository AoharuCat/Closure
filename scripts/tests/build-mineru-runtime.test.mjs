import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  MINERU_MODEL_REPO,
  MINERU_MODEL_REVISION,
  MINERU_PYTHON_VERSION,
  MINERU_TARGET_VERSION,
  applyCalibrationToCatalog,
  buildCalibrationRecord,
  buildRuntimeManifest,
  computeFileSha256,
  parseCliArgs,
  validateCalibrationRecord,
  verifyRuntimeManifest,
} from '../build-mineru-runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'build-mineru-runtime.yml');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-mineru-runtime.mjs');

const shellRequire = createRequire(
  path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'shell', 'package.json'),
);
const YAML = shellRequire('yaml');

const rawYaml = readFileSync(WORKFLOW_PATH, 'utf8');
const workflow = YAML.parse(rawYaml);

function createFakeRuntimeTree(rootDir) {
  mkdirSync(path.join(rootDir, 'Scripts'), { recursive: true });
  mkdirSync(path.join(rootDir, 'Lib', 'site-packages', 'mineru-4.4.6.dist-info', 'licenses'), {
    recursive: true,
  });
  mkdirSync(path.join(rootDir, 'Lib', 'site-packages', 'numpy.libs'), { recursive: true });
  mkdirSync(path.join(rootDir, 'Lib', 'site-packages', 'onnxruntime', 'capi'), { recursive: true });
  mkdirSync(path.join(rootDir, 'Lib', 'site-packages', 'pypdfium2_raw'), { recursive: true });
  mkdirSync(path.join(rootDir, 'Lib', 'site-packages', 'mineru_llama_cpp', 'bin'), {
    recursive: true,
  });
  mkdirSync(path.join(rootDir, 'models', 'MinerU-4_models_onnx'), { recursive: true });
  writeFileSync(path.join(rootDir, 'python.exe'), 'fake-python-3.12.10');
  writeFileSync(path.join(rootDir, 'Scripts', 'mineru-api.exe'), 'fake-mineru-4.4.6-api');
  writeFileSync(
    path.join(rootDir, 'Lib', 'site-packages', 'mineru-4.4.6.dist-info', 'licenses', 'LICENSE.md'),
    'MinerU Open Source License\n',
  );
  writeFileSync(path.join(rootDir, 'Lib', 'site-packages', 'numpy.libs', 'openblas.dll'), 'dll');
  writeFileSync(
    path.join(rootDir, 'Lib', 'site-packages', 'onnxruntime', 'capi', 'onnxruntime.dll'),
    'dll',
  );
  writeFileSync(path.join(rootDir, 'Lib', 'site-packages', 'pypdfium2_raw', 'pdfium.dll'), 'dll');
  writeFileSync(
    path.join(rootDir, 'Lib', 'site-packages', 'mineru_llama_cpp', 'bin', 'llama.dll'),
    'dll',
  );
  // Models directory must be ignored by default runtime manifest generation.
  writeFileSync(
    path.join(rootDir, 'models', 'MinerU-4_models_onnx', 'doclayout.onnx'),
    'weights-not-in-runtime',
  );
}

test('build-mineru-runtime.yml is valid YAML, workflow_dispatch only, with least-privilege permissions', () => {
  assert.equal(workflow.name, 'Build MinerU 4.4.6 Runtime');
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(
    workflow.permissions,
    { contents: 'read' },
    'Top-level permissions must be read-only',
  );
  assert.equal(workflow.jobs.prepare.permissions, undefined);
  assert.equal(workflow.jobs['build-runtime'].permissions, undefined);
  assert.deepEqual(
    workflow.jobs['publish-runtime'].permissions,
    { contents: 'write' },
    'Only publish-runtime may request contents: write',
  );

  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.equal(inputs.target.default, 'win32-x64-cpu');
  assert.equal(inputs.publish_release.default, false);
  assert.equal(inputs.allow_private_run, undefined, 'allow_private_run must be removed');
});

test('build-mineru-runtime.yml enforces env: binding (zero raw inputs/needs interpolation in run:) and single-repo layout', () => {
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run !== 'string') continue;
      assert.doesNotMatch(
        step.run,
        /\$\{\{\s*(?:inputs|needs)\./,
        `Job "${jobName}" step "${step.name}" must pass inputs/needs via env:, never raw interpolation in run:`,
      );
    }
  }

  assert.doesNotMatch(rawYaml, /Closure-private/);
  assert.doesNotMatch(rawYaml, /allow_private_run/);
  assert.match(
    String(workflow.jobs['publish-runtime'].if ?? ''),
    /inputs\.publish_release == true|needs\.prepare\.outputs\.publish_release == 'true'/,
  );

  assert.equal(workflow.env.MINERU_VERSION, MINERU_TARGET_VERSION);
  assert.equal(workflow.env.PYTHON_VERSION, MINERU_PYTHON_VERSION);
  assert.equal(workflow.env.MINERU_WEIGHTS_REPO, MINERU_MODEL_REPO);
  assert.equal(workflow.env.MINERU_WEIGHTS_REVISION, MINERU_MODEL_REVISION);
  assert.equal(workflow.env.RELEASE_TAG, 'runtime-mineru-4.4.6');
});

test('build-mineru-runtime.yml speaks MinerU 4.x Tasks v1 offline calibration, strips models/, and emits streaming .tar.gz (never .zip)', () => {
  const buildStepsText = workflow.jobs['build-runtime'].steps
    .map((s) => (typeof s.run === 'string' ? s.run : JSON.stringify(s)))
    .join('\n');
  assert.match(buildStepsText, /MinerU-4_models_onnx/);
  assert.match(buildStepsText, /MINERU_CONFIG/);
  assert.match(buildStepsText, /MINERU_MODEL_SOURCE/);
  assert.match(buildStepsText, /MINERU_MODEL_SMALL_BACKEND/);
  assert.match(buildStepsText, /MINERU_MODEL_VLM_ENGINE/);
  assert.match(buildStepsText, /HF_HUB_OFFLINE/);
  assert.match(buildStepsText, /TRANSFORMERS_OFFLINE/);
  assert.match(buildStepsText, /HF_DATASETS_OFFLINE/);
  assert.match(buildStepsText, /PIP_NO_INDEX/);
  assert.match(buildStepsText, /MINERU_UPDATE_CHECK_DISABLED/);
  assert.match(buildStepsText, /\/v1\/health/);
  assert.match(buildStepsText, /\/v1\/tasks/);
  assert.match(buildStepsText, /"sha256sum":\s*pdf_sha256/);
  assert.match(buildStepsText, /"tier":\s*"basic"/);
  assert.match(buildStepsText, /"ocr_mode":\s*"txt"/);
  assert.match(buildStepsText, /"output_formats":\s*\["default"\]/);
  assert.match(buildStepsText, /files\[0\]\.get\("upload"\)/);
  assert.match(buildStepsText, /upload\["url"\]/);
  assert.match(buildStepsText, /upload\.get\("headers"/);
  assert.doesNotMatch(buildStepsText, /MINERU_TOOLS_CONFIG_JSON/);
  assert.match(buildStepsText, /rm -rf "\$\{STAGE_DIR\}\/models"/);
  assert.match(buildStepsText, /\.tar\.gz/);
  assert.match(buildStepsText, /\.calibration\.json/);
  assert.doesNotMatch(buildStepsText, /mineru-.*runtime.*\.zip/i);

  const publishText = workflow.jobs['publish-runtime'].steps
    .map((s) => (typeof s.run === 'string' ? s.run : JSON.stringify(s)))
    .join('\n');
  assert.match(publishText, /softprops\/action-gh-release@v2/);
  assert.match(publishText, /SHA256SUMS\.txt/);
  assert.match(publishText, /find \. -maxdepth 1 -type f ! -name 'SHA256SUMS\.txt'/);
});

test('buildRuntimeManifest & verifyRuntimeManifest are deterministic, auto-detect runtimeSearchRelativePaths, exclude models/, and fail closed on tampering', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-mineru-manifest-'));
  try {
    const rtDir = path.join(tmpDir, 'runtime');
    createFakeRuntimeTree(rtDir);

    const manifest1 = await buildRuntimeManifest({
      runtimeDir: rtDir,
      calibratedTiers: ['flash', 'basic'],
    });
    const manifest2 = await buildRuntimeManifest({
      runtimeDir: rtDir,
      calibratedTiers: ['flash', 'basic'],
    });
    assert.deepEqual(manifest1, manifest2);
    assert.equal(manifest1.version, 1);
    assert.equal(manifest1.parserVersion, '4.4.6');
    assert.equal(manifest1.pythonVersion, '3.12.10');
    assert.equal(manifest1.modelRevision, MINERU_MODEL_REVISION);
    assert.deepEqual(manifest1.calibratedTiers, ['flash', 'basic']);
    assert.deepEqual(manifest1.runtimeSearchRelativePaths, [
      'Lib/site-packages/mineru_llama_cpp/bin',
      'Lib/site-packages/numpy.libs',
      'Lib/site-packages/onnxruntime/capi',
      'Lib/site-packages/pypdfium2_raw',
    ]);
    assert.match(manifest1.calibrationId, /^sha256:[a-f0-9]{64}$/);
    assert.equal(manifest1.resources.length, 7);
    assert.equal(
      manifest1.resources.some((r) => r.relativePath.startsWith('models/')),
      false,
      'models/ must not appear in runtime manifest',
    );

    // Strip models/ as CI does before strict verification.
    rmSync(path.join(rtDir, 'models'), { recursive: true, force: true });
    const verified = await verifyRuntimeManifest({ runtimeDir: rtDir, manifest: manifest1 });
    assert.equal(verified.verified, true);
    assert.equal(verified.fileCount, 7);

    // Tampered file fails closed.
    writeFileSync(path.join(rtDir, 'python.exe'), 'tampered-binary');
    await assert.rejects(
      () => verifyRuntimeManifest({ runtimeDir: rtDir, manifest: manifest1 }),
      /Digest mismatch/,
    );

    // Restore and add unexpected extra file -> fails closed.
    writeFileSync(path.join(rtDir, 'python.exe'), 'fake-python-3.12.10');
    writeFileSync(path.join(rtDir, 'rogue.dll'), 'unmanifested');
    await assert.rejects(
      () => verifyRuntimeManifest({ runtimeDir: rtDir, manifest: manifest1 }),
      /Unexpected unmanifested file/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildCalibrationRecord, validateCalibrationRecord, and applyCalibrationToCatalog enforce real .tar.gz SHA-256 without fabricating digests', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-mineru-calib-'));
  try {
    const rtDir = path.join(tmpDir, 'runtime');
    createFakeRuntimeTree(rtDir);
    rmSync(path.join(rtDir, 'models'), { recursive: true, force: true });

    const manifest = await buildRuntimeManifest({
      runtimeDir: rtDir,
      calibratedTiers: ['flash', 'basic'],
    });
    const archivePath = path.join(tmpDir, 'mineru-4.4.6-runtime-win32-x64-cpu.tar.gz');
    const archiveBytes = gzipSync(Buffer.from('deterministic-runtime-tar-payload'));
    writeFileSync(archivePath, archiveBytes);

    const expectedHash = createHash('sha256').update(archiveBytes).digest('hex');
    const streamed = await computeFileSha256(archivePath);
    assert.equal(streamed.bytes, archiveBytes.length);
    assert.equal(streamed.sha256, expectedHash);

    // Reject .zip archives fail-closed.
    const zipPath = path.join(tmpDir, 'mineru-4.4.6-runtime-win32-x64-cpu.zip');
    writeFileSync(zipPath, archiveBytes);
    await assert.rejects(
      () => buildCalibrationRecord({ archivePath: zipPath, manifest }),
      /streaming \.tar\.gz/,
    );

    const calib = await buildCalibrationRecord({ archivePath, manifest });
    assert.equal(calib.archiveSha256, expectedHash);
    assert.equal(calib.archiveBytes, archiveBytes.length);
    assert.equal(calib.releaseTag, 'runtime-mineru-4.4.6');
    assert.equal(calib.assetName, 'mineru-4.4.6-runtime-win32-x64-cpu.tar.gz');

    const calibPath = path.join(tmpDir, 'mineru-4.4.6-runtime-win32-x64-cpu.calibration.json');
    writeFileSync(calibPath, JSON.stringify(calib, null, 2));

    // Apply to JSON catalog.
    const jsonCatalogPath = path.join(tmpDir, 'mineruCatalog.json');
    writeFileSync(
      jsonCatalogPath,
      JSON.stringify({
        targets: {
          'win32-x64-cpu': { checksumCalibrated: false, expectedBytes: null, expectedSha256: null },
        },
      }),
    );
    const jsonRes = applyCalibrationToCatalog({
      calibrationPath: calibPath,
      catalogPath: jsonCatalogPath,
    });
    assert.equal(jsonRes.updated, true);
    const updatedJson = JSON.parse(readFileSync(jsonCatalogPath, 'utf8'));
    assert.equal(updatedJson.targets['win32-x64-cpu'].checksumCalibrated, true);
    assert.equal(updatedJson.targets['win32-x64-cpu'].expectedSha256, expectedHash);
    assert.equal(updatedJson.targets['win32-x64-cpu'].expectedBytes, archiveBytes.length);

    // Apply to TS marker catalog.
    const tsCatalogPath = path.join(tmpDir, 'mineruCatalog.ts');
    writeFileSync(
      tsCatalogPath,
      [
        'export const CATALOG = {',
        "  'win32-x64-cpu': {",
        '    // @mineru-calibration:win32-x64-cpu:start',
        '    expectedBytes: null,',
        '    expectedSha256: null,',
        '    calibratedTiers: [],',
        '    calibrationId: null,',
        '    checksumCalibrated: false,',
        '    // @mineru-calibration:win32-x64-cpu:end',
        '  },',
        '};',
      ].join('\n'),
    );
    const tsRes = applyCalibrationToCatalog({
      calibrationPath: calibPath,
      catalogPath: tsCatalogPath,
    });
    assert.equal(tsRes.format, 'ts');
    const updatedTs = readFileSync(tsCatalogPath, 'utf8');
    assert.match(updatedTs, new RegExp(`expectedSha256: '${expectedHash}'`));
    assert.match(updatedTs, /calibratedTiers: \['flash', 'basic'\],/);
    assert.match(updatedTs, /checksumCalibrated: true/);

    // Invalid/fabricated hash in calibration JSON must fail closed.
    assert.throws(
      () => validateCalibrationRecord({ ...calib, archiveSha256: 'not-a-sha256' }),
      /archiveSha256/,
    );

    // CLI round-trip test.
    const cliManifestOut = path.join(tmpDir, 'cli-manifest.json');
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--generate-manifest', '--runtime-dir', rtDir, '--output', cliManifestOut],
      { encoding: 'utf8' },
    );
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--verify-manifest', '--runtime-dir', rtDir, '--manifest', cliManifestOut],
      { encoding: 'utf8' },
    );
    const hashJson = JSON.parse(
      execFileSync(process.execPath, [BUILD_SCRIPT, '--hash-archive', '--archive', archivePath], {
        encoding: 'utf8',
      }),
    );
    assert.equal(hashJson.sha256, expectedHash);

    const parsed = parseCliArgs([
      '--verify-manifest',
      '--runtime-dir',
      rtDir,
      '--manifest',
      cliManifestOut,
    ]);
    assert.equal(parsed.mode, 'verify-manifest');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
