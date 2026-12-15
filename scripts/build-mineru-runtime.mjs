#!/usr/bin/env node
/**
 * build-mineru-runtime.mjs — Deterministic manifest generator, verifier, streaming archive
 * SHA-256 calculator, and fail-closed calibration applicator for Closure's MinerU 4.4.6 runtime.
 *
 * Security invariants:
 * - Zero fabricated hashes: every SHA-256 is computed over real regular files on disk.
 * - Rejects symlinks, hardlinks (nlink !== 1), path traversal, and non-.tar.gz archives.
 * - Runtime manifests exclude `models/` by default so runtime tarballs never duplicate HF weights.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

export const MINERU_TARGET_VERSION = '4.4.6';
export const MINERU_PYTHON_VERSION = '3.12.10';
export const MINERU_MODEL_REPO = 'opendatalab/MinerU-4_models_onnx';
export const MINERU_MODEL_REVISION = 'de70e917d417d8bdee7b985f9431d52b35efcd23';
export const MINERU_LICENSE_ID = 'LicenseRef-MinerU-Open-Source-License';
export const VALID_CALIBRATED_TIERS = ['flash', 'basic', 'standard', 'advanced'];

const SHA256_RE = /^[a-f0-9]{64}$/;
const CALIBRATION_ID_RE = /^sha256:[a-f0-9]{64}$/;
const SAFE_TARGET_RE = /^[a-z0-9]+-[a-z0-9]+-[a-z0-9]+$/;

function normalizeRelPath(rel) {
  const posix = rel.replaceAll('\\', '/');
  if (!posix || posix.startsWith('/') || /[\0:]/.test(posix)) {
    throw new Error(`Invalid relative path: "${rel}"`);
  }
  const parts = posix.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe relative path segment in "${rel}"`);
  }
  return parts.join('/');
}

export async function computeFileSha256(filePath) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Expected regular non-symlink file: ${filePath}`);
  }
  const hash = createHash('sha256');
  let bytes = 0;
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return { bytes, sha256: hash.digest('hex') };
}

const RUNTIME_SEARCH_DIR_RE =
  /^(?:Lib|lib\/python[0-9.]+)\/site-packages\/(?:[^/]+\.libs|onnxruntime\/capi|pypdfium2_raw|mineru_llama_cpp\/bin)$/i;

export function detectRuntimeSearchRelativePaths(resources, extra = []) {
  const dirs = new Set(extra.map(normalizeRelPath));
  for (const row of resources) {
    const parts = row.relativePath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/');
      if (RUNTIME_SEARCH_DIR_RE.test(dir)) dirs.add(dir);
    }
  }
  return [...dirs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
function shouldSkipPrefix(relPosix, excludePrefixes) {
  return excludePrefixes.some((p) => {
    const norm = p.replaceAll('\\', '/').replace(/\/+$/, '');
    return relPosix === norm || relPosix.startsWith(`${norm}/`);
  });
}

export async function collectRuntimeInventory(runtimeDir, options = {}) {
  const root = path.resolve(runtimeDir);
  if (!fs.existsSync(root) || !fs.lstatSync(root).isDirectory()) {
    throw new Error(`Runtime directory does not exist: ${root}`);
  }
  const excludePrefixes = options.excludePrefixes ?? ['models'];
  const excludeNames = new Set(options.excludeNames ?? ['mineru-manifest.json', '__pycache__']);
  const relFiles = [];
  const walk = (absDir, relPrefix) => {
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (excludeNames.has(entry.name) || shouldSkipPrefix(rel, excludePrefixes)) continue;
      const abs = path.join(absDir, entry.name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`Symlink forbidden in runtime tree: ${rel}`);
      if (st.isDirectory()) walk(abs, rel);
      else if (st.isFile()) {
        if (st.nlink !== 1) throw new Error(`Hardlink forbidden in runtime tree: ${rel}`);
        relFiles.push({ rel: normalizeRelPath(rel), abs });
      } else throw new Error(`Unsupported non-regular entry in runtime tree: ${rel}`);
    }
  };
  walk(root, '');
  relFiles.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const resources = [];
  for (const item of relFiles) {
    const { bytes, sha256 } = await computeFileSha256(item.abs);
    resources.push({ relativePath: item.rel, bytes, sha256 });
  }
  return resources;
}

function detectLicenseRelativePath(resources, parserVersion) {
  const preferred = [
    `Lib/site-packages/mineru-${parserVersion}.dist-info/licenses/LICENSE.md`,
    `Lib/site-packages/mineru-${parserVersion}.dist-info/LICENSE`,
    `lib/python3.12/site-packages/mineru-${parserVersion}.dist-info/licenses/LICENSE.md`,
    'LICENSE.txt',
    'LICENSE.md',
  ];
  const byLower = new Map(resources.map((r) => [r.relativePath.toLowerCase(), r.relativePath]));
  for (const cand of preferred) {
    const hit = byLower.get(cand.toLowerCase());
    if (hit) return hit;
  }
  const fallback = resources.find((r) =>
    /mineru-[^/]+\.dist-info\/(?:licenses\/)?license/i.test(r.relativePath),
  );
  if (fallback) return fallback.relativePath;
  throw new Error(`Could not locate MinerU license file for version ${parserVersion}`);
}

export function computeCalibrationId(input) {
  const payload = JSON.stringify({
    parserVersion: input.parserVersion,
    pythonVersion: input.pythonVersion,
    targetId: input.targetId,
    modelRevision: input.modelRevision,
    calibratedTiers: input.calibratedTiers,
    resources: input.resources.map((r) => [r.relativePath, r.bytes, r.sha256]),
  });
  return `sha256:${createHash('sha256').update(payload).digest('hex')}`;
}

function assertValidTiers(tiers) {
  if (!Array.isArray(tiers) || tiers.length === 0)
    throw new Error('calibratedTiers must be a non-empty array');
  for (const tier of tiers) {
    if (!VALID_CALIBRATED_TIERS.includes(tier)) throw new Error(`Invalid MinerU tier: "${tier}"`);
  }
}

export async function buildRuntimeManifest(options) {
  const parserVersion = options.parserVersion ?? MINERU_TARGET_VERSION;
  const pythonVersion = options.pythonVersion ?? MINERU_PYTHON_VERSION;
  const targetId = options.targetId ?? 'win32-x64-cpu';
  const modelRevision = options.modelRevision ?? MINERU_MODEL_REVISION;
  const pythonRelativePath = normalizeRelPath(options.pythonRelativePath ?? 'python.exe');
  const workerRelativePath = normalizeRelPath(
    options.workerRelativePath ?? 'Scripts/mineru-api.exe',
  );
  const calibratedTiers = options.calibratedTiers ?? ['flash', 'basic'];
  if (!SAFE_TARGET_RE.test(targetId)) throw new Error(`Invalid targetId: "${targetId}"`);
  assertValidTiers(calibratedTiers);

  const resources = await collectRuntimeInventory(options.runtimeDir, {
    excludePrefixes: options.excludePrefixes ?? ['models'],
  });
  const pathSet = new Set(resources.map((r) => r.relativePath));
  const licenseRelativePath = options.licenseRelativePath
    ? normalizeRelPath(options.licenseRelativePath)
    : detectLicenseRelativePath(resources, parserVersion);
  for (const [label, rel] of [
    ['pythonRelativePath', pythonRelativePath],
    ['workerRelativePath', workerRelativePath],
    ['licenseRelativePath', licenseRelativePath],
  ]) {
    if (!pathSet.has(rel)) throw new Error(`${label} missing from runtime tree: ${rel}`);
  }

  const runtimeSearchRelativePaths = detectRuntimeSearchRelativePaths(
    resources,
    options.runtimeSearchRelativePaths,
  );
  return {
    version: 1,
    parserVersion,
    licenseId: MINERU_LICENSE_ID,
    licenseRelativePath,
    pythonVersion,
    pythonRelativePath,
    workerRelativePath,
    modelRevision,
    runtimeSearchRelativePaths,
    calibratedTiers: [...calibratedTiers],
    calibrationId: computeCalibrationId({
      parserVersion,
      pythonVersion,
      targetId,
      modelRevision,
      calibratedTiers,
      resources,
    }),
    resources,
  };
}

export async function verifyRuntimeManifest({ runtimeDir, manifest, allowModelsDir = false }) {
  if (!manifest || typeof manifest !== 'object' || manifest.version !== 1)
    throw new Error('Invalid manifest: expected version === 1');
  if (typeof manifest.parserVersion !== 'string' || !manifest.parserVersion.trim())
    throw new Error('Invalid manifest: missing parserVersion');
  if (!CALIBRATION_ID_RE.test(String(manifest.calibrationId ?? '')))
    throw new Error('Invalid manifest: calibrationId must be sha256:<64-hex>');
  assertValidTiers(manifest.calibratedTiers);
  if (!Array.isArray(manifest.resources) || manifest.resources.length === 0)
    throw new Error('Invalid manifest: resources must be a non-empty array');
  if (
    manifest.runtimeSearchRelativePaths !== undefined &&
    (!Array.isArray(manifest.runtimeSearchRelativePaths) ||
      manifest.runtimeSearchRelativePaths.some(
        (p) => typeof p !== 'string' || !normalizeRelPath(p),
      ))
  )
    throw new Error('Invalid manifest: runtimeSearchRelativePaths must be valid relative paths');

  const expectedMap = new Map();
  for (const row of manifest.resources) {
    const rel = normalizeRelPath(String(row?.relativePath ?? ''));
    const key = rel.toLowerCase();
    if (expectedMap.has(key)) throw new Error(`Duplicate manifest resource: ${rel}`);
    if (!Number.isSafeInteger(row.bytes) || row.bytes < 0 || !SHA256_RE.test(String(row.sha256)))
      throw new Error(`Malformed resource digest entry: ${rel}`);
    expectedMap.set(key, { relativePath: rel, bytes: row.bytes, sha256: row.sha256 });
  }
  const actualResources = await collectRuntimeInventory(runtimeDir, {
    excludePrefixes: allowModelsDir ? ['models'] : [],
  });
  const actualMap = new Map(actualResources.map((r) => [r.relativePath.toLowerCase(), r]));
  for (const [key, expected] of expectedMap.entries()) {
    const actual = actualMap.get(key);
    if (!actual) throw new Error(`Missing runtime file: ${expected.relativePath}`);
    if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256)
      throw new Error(`Digest mismatch for ${expected.relativePath}`);
  }
  for (const [key, actual] of actualMap.entries()) {
    if (!expectedMap.has(key))
      throw new Error(`Unexpected unmanifested file in runtime tree: ${actual.relativePath}`);
  }
  return {
    verified: true,
    fileCount: actualResources.length,
    totalBytes: actualResources.reduce((acc, r) => acc + r.bytes, 0),
  };
}

export async function buildCalibrationRecord({
  archivePath,
  manifest,
  targetId = 'win32-x64-cpu',
  platform = 'win32',
  arch = 'x64',
  backend = 'cpu',
  releaseTag = `runtime-mineru-${manifest?.parserVersion ?? MINERU_TARGET_VERSION}`,
}) {
  if (!archivePath || !archivePath.endsWith('.tar.gz'))
    throw new Error(`MinerU runtime archive must be a streaming .tar.gz file: "${archivePath}"`);
  if (!SAFE_TARGET_RE.test(targetId)) throw new Error(`Invalid targetId: "${targetId}"`);
  const { bytes: archiveBytes, sha256: archiveSha256 } = await computeFileSha256(archivePath);
  if (archiveBytes <= 0) throw new Error(`Archive is empty: ${archivePath}`);
  return {
    schemaVersion: 1,
    targetId,
    platform,
    arch,
    backend,
    parserVersion: manifest.parserVersion,
    pythonVersion: manifest.pythonVersion,
    modelRepo: MINERU_MODEL_REPO,
    modelRevision: manifest.modelRevision,
    releaseTag,
    assetName: path.basename(archivePath),
    archiveBytes,
    archiveSha256,
    fileCount: manifest.resources.length,
    uncompressedBytes: manifest.resources.reduce((acc, r) => acc + r.bytes, 0),
    runtimeSearchRelativePaths: [...(manifest.runtimeSearchRelativePaths ?? [])],
    calibratedTiers: [...manifest.calibratedTiers],
    calibrationId: manifest.calibrationId,
    manifest,
  };
}

export function validateCalibrationRecord(record) {
  if (!record || typeof record !== 'object' || record.schemaVersion !== 1)
    throw new Error('Invalid calibration record: schemaVersion must be 1');
  if (!SAFE_TARGET_RE.test(String(record.targetId ?? '')))
    throw new Error(`Invalid calibration record targetId: "${record.targetId}"`);
  if (typeof record.assetName !== 'string' || !record.assetName.endsWith('.tar.gz'))
    throw new Error(`Invalid calibration assetName (expected .tar.gz): "${record.assetName}"`);
  if (!Number.isSafeInteger(record.archiveBytes) || record.archiveBytes <= 0)
    throw new Error('Invalid calibration record: archiveBytes must be a positive integer');
  if (!SHA256_RE.test(String(record.archiveSha256 ?? '')))
    throw new Error('Invalid calibration record: archiveSha256 must be 64 lowercase hex chars');
  if (!CALIBRATION_ID_RE.test(String(record.calibrationId ?? '')))
    throw new Error('Invalid calibration record: calibrationId must be sha256:<64-hex>');
  assertValidTiers(record.calibratedTiers);
  return record;
}

export function applyCalibrationToCatalog({ calibrationPath, catalogPath }) {
  const cal = validateCalibrationRecord(JSON.parse(fs.readFileSync(calibrationPath, 'utf8')));
  if (!fs.existsSync(catalogPath)) throw new Error(`Catalog file not found: ${catalogPath}`);
  const raw = fs.readFileSync(catalogPath, 'utf8');
  if (catalogPath.endsWith('.json')) {
    const catalog = JSON.parse(raw);
    if (!catalog?.targets?.[cal.targetId])
      throw new Error(`Target "${cal.targetId}" not found in JSON catalog: ${catalogPath}`);
    catalog.targets[cal.targetId] = {
      ...catalog.targets[cal.targetId],
      parserVersion: cal.parserVersion,
      pythonVersion: cal.pythonVersion,
      releaseTag: cal.releaseTag,
      assetName: cal.assetName,
      expectedBytes: cal.archiveBytes,
      expectedSha256: cal.archiveSha256,
      calibratedTiers: cal.calibratedTiers,
      calibrationId: cal.calibrationId,
      checksumCalibrated: true,
    };
    fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
    return {
      updated: true,
      format: 'json',
      targetId: cal.targetId,
      archiveSha256: cal.archiveSha256,
    };
  }
  const startMarker = `// @mineru-calibration:${cal.targetId}:start`;
  const endMarker = `// @mineru-calibration:${cal.targetId}:end`;
  const startIdx = raw.indexOf(startMarker);
  const endIdx = raw.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx)
    throw new Error(`Calibration markers for "${cal.targetId}" not found in ${catalogPath}`);
  const tiersLiteral = `[${cal.calibratedTiers.map((t) => `'${t}'`).join(', ')}]`;
  const block = [
    startMarker,
    `    expectedBytes: ${cal.archiveBytes},`,
    `    expectedSha256: '${cal.archiveSha256}',`,
    `    calibratedTiers: ${tiersLiteral},`,
    `    calibrationId: '${cal.calibrationId}',`,
    `    checksumCalibrated: true,`,
    `    ${endMarker}`,
  ].join('\n');
  fs.writeFileSync(
    catalogPath,
    `${raw.slice(0, startIdx)}${block}${raw.slice(endIdx + endMarker.length)}`,
    'utf8',
  );
  return { updated: true, format: 'ts', targetId: cal.targetId, archiveSha256: cal.archiveSha256 };
}

const MODE_FLAGS = new Set([
  '--generate-manifest',
  '--verify-manifest',
  '--emit-calibration',
  '--hash-archive',
]);
const PATH_FLAGS = {
  '--runtime-dir': 'runtimeDir',
  '--output': 'output',
  '--manifest': 'manifest',
  '--archive': 'archive',
  '--calibration-out': 'calibrationOut',
  '--catalog': 'catalog',
};
const STR_FLAGS = {
  '--target': 'target',
  '--platform': 'platform',
  '--arch': 'arch',
  '--backend': 'backend',
  '--python-rel': 'pythonRel',
  '--worker-rel': 'workerRel',
  '--release-tag': 'releaseTag',
};

export function parseCliArgs(argv) {
  const opts = {
    mode: null,
    target: 'win32-x64-cpu',
    platform: 'win32',
    arch: 'x64',
    backend: 'cpu',
    pythonRel: 'python.exe',
    workerRel: 'Scripts/mineru-api.exe',
    releaseTag: `runtime-mineru-${MINERU_TARGET_VERSION}`,
    tiers: ['flash', 'basic'],
    allowModelsDir: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[(i += 1)];
    };
    if (MODE_FLAGS.has(arg)) opts.mode = arg.slice(2);
    else if (arg === '--apply-calibration') {
      opts.mode = 'apply-calibration';
      opts.applyCalibration = path.resolve(next());
    } else if (arg === '--allow-models-dir') opts.allowModelsDir = true;
    else if (arg === '--tiers') {
      opts.tiers = next()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (Object.hasOwn(PATH_FLAGS, arg)) opts[PATH_FLAGS[arg]] = path.resolve(next());
    else if (Object.hasOwn(STR_FLAGS, arg)) opts[STR_FLAGS[arg]] = next();
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

const writeJsonOut = (filePath, data, pretty = false) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, pretty ? 2 : undefined)}\n`, 'utf8');
};

async function main() {
  const o = parseCliArgs(process.argv.slice(2));
  if (o.mode === 'generate-manifest') {
    if (!o.output) throw new Error('--output is required');
    const manifest = await buildRuntimeManifest({
      runtimeDir: o.runtimeDir,
      targetId: o.target,
      pythonRelativePath: o.pythonRel,
      workerRelativePath: o.workerRel,
      calibratedTiers: o.tiers,
    });
    writeJsonOut(o.output, manifest);
    process.stdout.write(`[mineru-runtime] Manifest (${manifest.resources.length} files)\n`);
  } else if (o.mode === 'verify-manifest') {
    const manifest = JSON.parse(fs.readFileSync(o.manifest, 'utf8'));
    const res = await verifyRuntimeManifest({
      runtimeDir: o.runtimeDir,
      manifest,
      allowModelsDir: o.allowModelsDir,
    });
    process.stdout.write(
      `[mineru-runtime] Verified ${res.fileCount} files (${res.totalBytes} B)\n`,
    );
  } else if (o.mode === 'emit-calibration') {
    if (!o.calibrationOut) throw new Error('--calibration-out is required');
    const manifest = JSON.parse(fs.readFileSync(o.manifest, 'utf8'));
    const rec = await buildCalibrationRecord({
      archivePath: o.archive,
      manifest,
      targetId: o.target,
      platform: o.platform,
      arch: o.arch,
      backend: o.backend,
      releaseTag: o.releaseTag,
    });
    writeJsonOut(o.calibrationOut, rec, true);
    process.stdout.write(`[mineru-runtime] Calibration: ${rec.assetName} (${rec.archiveSha256})\n`);
  } else if (o.mode === 'hash-archive') {
    const { bytes, sha256 } = await computeFileSha256(o.archive);
    process.stdout.write(
      `${JSON.stringify({ archive: path.basename(o.archive), bytes, sha256 })}\n`,
    );
  } else if (o.mode === 'apply-calibration') {
    const res = applyCalibrationToCatalog({
      calibrationPath: o.applyCalibration,
      catalogPath: o.catalog,
    });
    process.stdout.write(`[mineru-runtime] Applied ${res.targetId} (${res.archiveSha256})\n`);
  } else {
    throw new Error('Specify a mode flag');
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase()
) {
  main().catch((err) => {
    process.stderr.write(
      `[mineru-runtime] ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
