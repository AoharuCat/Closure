#!/usr/bin/env node
/**
 * fetch-full-runtime-assets.mjs — Pure upstream official asset fetcher & SHA-256 verifier
 * for Closure Windows Lite / Full cloud builds (fork-friendly, zero hardcoded local paths).
 *
 * Produces a directory layout directly consumable by:
 *   node scripts/prepare-local-runtimes.mjs --stage --mode <lite|full> --source <outputDir> --skip-mineru --force
 *
 * Layout inside `<outputDir>`:
 *   - local-embedding/runtime/node_modules  (41 locked npm packages, 2,972 files verified vs runtimeCatalog.json)
 *   - local-embedding/notices               (generated LICENSE/ThirdPartyNotices bundle for the 41 packages)
 *   - local-embedding/model                 (full only: EmbeddingGemma 2 ONNX, 12 files verified vs catalog.ts)
 *   - local-embedding/reranker              (full only: GTE Multilingual Reranker ONNX, 5 files verified vs catalog.ts)
 */

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HeartbeatGuard,
  IntegrityError,
  TimeoutCircuitBreaker,
  assertAllowedHttpsUrl,
  downloadBufferWithRetry,
  downloadVerifiedFile,
  extractVerifiedNpmTarball,
  formatMiB,
  isVerifiedRegularFile,
} from './lib/full-runtime-io.mjs';
import {
  ALLOWED_HF_HOSTS,
  DEFAULT_HF_ORIGINS,
  DEFAULT_REPO_ROOT,
  SUPPORTED_RUNTIME_TARGETS,
  buildHfResolveUrl,
  loadFullRuntimeManifest,
} from './lib/full-runtime-manifest.mjs';
import { generateEmbeddingRuntimeNotices } from './lib/full-runtime-notices.mjs';

const __filename = fileURLToPath(import.meta.url);

function log(line) {
  process.stdout.write(`${line}\n`);
}

function logErr(line) {
  process.stderr.write(`${line}\n`);
}

function pruneUnexpectedFiles(rootDir, allowedRelSet) {
  if (!existsSync(rootDir)) return 0;
  let removed = 0;
  const visit = (dir, relPrefix, isRoot) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const childAbs = path.join(dir, entry.name);
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink() || (st.isFile() && !allowedRelSet.has(childRel))) {
        rmSync(childAbs, { force: true });
        removed += 1;
      } else if (st.isDirectory()) {
        visit(childAbs, childRel, false);
      }
    }
    if (!isRoot && readdirSync(dir).length === 0) {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  visit(rootDir, '', true);
  return removed;
}

async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;
  const results = new Array(items.length);
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function isPackageFullyVerified(runtimeRoot, pkg) {
  for (const file of pkg.files) {
    const full = path.join(runtimeRoot, ...file.runtimeRelPath.split('/'));
    if (!(await isVerifiedRegularFile(full, file.size, file.sha256))) {
      return false;
    }
  }
  return true;
}

export async function ensureRuntimeNodeModules({
  runtimeRoot,
  runtimeManifest,
  guard,
  concurrency = 4,
  fetchImpl = fetch,
}) {
  mkdirSync(path.join(runtimeRoot, 'node_modules'), { recursive: true });
  let cachedPackages = 0;
  let downloadedPackages = 0;
  let completed = 0;

  await runPool(runtimeManifest.packages, concurrency, async (pkg) => {
    guard.check(pkg.name);
    const label = `${pkg.name}@${pkg.version}`;
    if (await isPackageFullyVerified(runtimeRoot, pkg)) {
      cachedPackages += 1;
      completed += 1;
      guard.beat(`runtime npm: ${completed}/${runtimeManifest.packages.length} (cached ${label})`);
      return;
    }

    const pkgDestDir = path.join(runtimeRoot, 'node_modules', ...pkg.name.split('/'));
    const parentDir = path.dirname(pkgDestDir);
    mkdirSync(parentDir, { recursive: true });
    const tempDir = path.join(parentDir, `.${path.basename(pkgDestDir)}.tmp-${randomUUID()}`);
    const tgzBuffer = await downloadBufferWithRetry({
      url: pkg.tarballUrl,
      label,
      maxBytes: 256 * 1024 * 1024,
      guard,
      fetchImpl,
    });
    try {
      mkdirSync(tempDir, { recursive: true });
      extractVerifiedNpmTarball({
        tgzBuffer,
        packageDestDir: tempDir,
        expectedFiles: pkg.files,
        pkgLabel: label,
      });
      rmSync(pkgDestDir, { recursive: true, force: true });
      renameSync(tempDir, pkgDestDir);
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true });
      throw err;
    }
    downloadedPackages += 1;
    completed += 1;
    guard.beat(
      `runtime npm: ${completed}/${runtimeManifest.packages.length} (extracted ${label}, ${pkg.files.length} files)`,
      pkg.totalBytes >= 10 * 1024 * 1024,
    );
  });

  const allowedSet = new Set(runtimeManifest.files.map((f) => f.path));
  const pruned = pruneUnexpectedFiles(runtimeRoot, allowedSet);
  return {
    packagesTotal: runtimeManifest.packages.length,
    cachedPackages,
    downloadedPackages,
    filesTotal: runtimeManifest.files.length,
    pruned,
  };
}

export async function ensureModelGroup({
  destDir,
  repo,
  revision,
  files,
  hfOrigins,
  groupLabel,
  guard,
  concurrency = 2,
  fetchImpl = fetch,
  pruneExtras = true,
}) {
  mkdirSync(destDir, { recursive: true });
  let cached = 0;
  let downloaded = 0;

  await runPool(files, concurrency, async (entry, idx) => {
    const repoPath = entry.repoPath ?? entry.path;
    const destPath = path.join(destDir, ...entry.path.split('/'));
    const urls = hfOrigins.map((origin) => buildHfResolveUrl(repo, revision, repoPath, origin));
    const res = await downloadVerifiedFile({
      urls,
      destPath,
      expectedSize: entry.size,
      expectedSha256: entry.sha256,
      label: `${groupLabel}:${entry.path}`,
      guard,
      fetchImpl,
    });
    if (res.status === 'cached') cached += 1;
    else downloaded += 1;
    guard.beat(
      `${groupLabel}: ${idx + 1}/${files.length} ${res.status} ${entry.path} (${formatMiB(entry.size)})`,
      res.status === 'downloaded' && entry.size >= 5 * 1024 * 1024,
    );
  });

  const pruned = pruneExtras ? pruneUnexpectedFiles(destDir, new Set(files.map((f) => f.path))) : 0;
  return { filesTotal: files.length, cached, downloaded, pruned };
}

export function resolveHfOrigins(mirror) {
  if (!mirror) return [...DEFAULT_HF_ORIGINS];
  const validated = assertAllowedHttpsUrl(mirror, ALLOWED_HF_HOSTS);
  const origin = new URL(validated).origin;
  return [origin, ...DEFAULT_HF_ORIGINS].filter((v, i, arr) => arr.indexOf(v) === i);
}

export async function verifyOutputDirectory(outputRoot, manifest, guard) {
  const embeddingRoot = path.join(outputRoot, 'local-embedding');
  const staleMineruDir = path.join(embeddingRoot, 'mineru');
  if (existsSync(staleMineruDir)) {
    throw new IntegrityError(
      `Unexpected stale local-embedding/mineru directory present in cloud cache: ${staleMineruDir}`,
    );
  }
  const runtimeRoot = path.join(embeddingRoot, 'runtime');
  for (const file of manifest.runtime.files) {
    guard.check(`verify:runtime:${file.path}`);
    const full = path.join(runtimeRoot, ...file.path.split('/'));
    if (!(await isVerifiedRegularFile(full, file.size, file.sha256))) {
      throw new IntegrityError(`Runtime file verification failed: ${file.path}`);
    }
  }
  const noticesIndex = path.join(
    embeddingRoot,
    'notices',
    `embedding-runtime-${manifest.targetKey}`,
    'INDEX.json',
  );
  if (!existsSync(noticesIndex)) {
    throw new IntegrityError(`Missing runtime notices index: ${noticesIndex}`);
  }

  if (manifest.mode === 'full') {
    const groups = [
      ['model', path.join(embeddingRoot, 'model'), manifest.embeddingModel.files],
      ['reranker', path.join(embeddingRoot, 'reranker'), manifest.rerankerModel.files],
    ];
    for (const [name, dir, files] of groups) {
      for (const file of files) {
        guard.check(`verify:${name}:${file.path}`);
        const full = path.join(dir, ...file.path.split('/'));
        if (!(await isVerifiedRegularFile(full, file.size, file.sha256))) {
          throw new IntegrityError(`${name} file verification failed: ${file.path}`);
        }
      }
    }
  }
  return { verified: true, totalFiles: manifest.totalFiles, totalBytes: manifest.totalBytes };
}

export async function fetchFullRuntimeAssets(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const mode = options.mode === 'lite' ? 'lite' : 'full';
  const targetKey = options.targetKey ?? 'win32-x64';
  const manifest = loadFullRuntimeManifest(repoRoot, { mode, targetKey });
  const hfOrigins = resolveHfOrigins(options.mirror);
  const timeoutSec = options.timeoutSec ?? (options.dryRun ? 120 : 1800);
  const guard = new HeartbeatGuard(timeoutSec, `fetch-${mode}`, options.logFn ?? log);
  const outputDir =
    options.outputDir ??
    path.join(os.homedir(), '.cache', 'closure-cloud-runtimes', `${mode}-${manifest.targetKey}`);

  if (options.dryRun) {
    return { action: 'dry-run', outputDir, manifest, hfOrigins };
  }
  if (options.verifyOnly) {
    const verifyRes = await verifyOutputDirectory(outputDir, manifest, guard);
    return { action: 'verify-only', outputDir, manifest, ...verifyRes };
  }

  const embeddingRoot = path.join(outputDir, 'local-embedding');
  const runtimeRoot = path.join(embeddingRoot, 'runtime');
  const noticesRoot = path.join(embeddingRoot, 'notices');

  // Remove any stale partial MinerU tree restored via Actions cache prefix keys.
  const staleMineruDir = path.join(embeddingRoot, 'mineru');
  if (existsSync(staleMineruDir)) {
    rmSync(staleMineruDir, { recursive: true, force: true });
    guard.beat(`Removed stale local-embedding/mineru directory from ${outputDir}`, true);
  }

  guard.beat(
    `Fetching mode=${mode} target=${manifest.targetKey} manifest=${manifest.manifestShortHash} -> ${outputDir}`,
    true,
  );
  const runtimeResult = await ensureRuntimeNodeModules({
    runtimeRoot,
    runtimeManifest: manifest.runtime,
    guard,
    concurrency: options.concurrency ?? 4,
    fetchImpl: options.fetchImpl ?? fetch,
  });
  const noticesResult = generateEmbeddingRuntimeNotices({
    runtimeRoot,
    noticesRoot,
    runtimeManifest: manifest.runtime,
  });

  let modelResult = null;
  let rerankerResult = null;

  if (mode === 'full') {
    modelResult = await ensureModelGroup({
      destDir: path.join(embeddingRoot, 'model'),
      repo: manifest.embeddingModel.repo,
      revision: manifest.embeddingModel.revision,
      files: manifest.embeddingModel.files,
      hfOrigins,
      groupLabel: 'embedding-model',
      guard,
      concurrency: Math.min(options.concurrency ?? 2, 3),
      fetchImpl: options.fetchImpl ?? fetch,
    });
    rerankerResult = await ensureModelGroup({
      destDir: path.join(embeddingRoot, 'reranker'),
      repo: manifest.rerankerModel.repo,
      revision: manifest.rerankerModel.revision,
      files: manifest.rerankerModel.files,
      hfOrigins,
      groupLabel: 'reranker-model',
      guard,
      concurrency: Math.min(options.concurrency ?? 2, 3),
      fetchImpl: options.fetchImpl ?? fetch,
    });
  }

  return {
    action: 'fetch',
    outputDir,
    manifest,
    runtime: runtimeResult,
    notices: noticesResult,
    embeddingModel: modelResult,
    rerankerModel: rerankerResult,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    mode: 'full',
    targetKey: 'win32-x64',
    outputDir: null,
    dryRun: false,
    verifyOnly: false,
    manifestHash: false,
    mirror: null,
    concurrency: null,
    timeoutSec: null,
    jsonOut: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        log(
          'Usage: node scripts/fetch-full-runtime-assets.mjs ' +
            `[--mode lite|full] [--target ${SUPPORTED_RUNTIME_TARGETS.join('|')}] [--output <dir>] [--dry-run] [--verify-only] ` +
            '[--manifest-hash] [--mirror <https-origin>] [--concurrency <n>] [--timeout <sec>] [--json-out <path>]',
        );
        process.exit(0);
        break;
      case '--mode': {
        const val = nextVal().toLowerCase();
        if (val !== 'lite' && val !== 'full') {
          throw new Error(`Unsupported --mode "${val}", expected lite or full`);
        }
        opts.mode = val;
        break;
      }
      case '--target': {
        const val = nextVal().toLowerCase();
        if (!SUPPORTED_RUNTIME_TARGETS.includes(val)) {
          throw new Error(
            `Unsupported --target "${val}", expected one of ${SUPPORTED_RUNTIME_TARGETS.join('|')}`,
          );
        }
        opts.targetKey = val;
        break;
      }
      case '--output':
        opts.outputDir = path.resolve(nextVal());
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--verify-only':
        opts.verifyOnly = true;
        break;
      case '--manifest-hash':
        opts.manifestHash = true;
        break;
      case '--mirror':
        opts.mirror = nextVal();
        break;
      case '--concurrency': {
        const n = Number(nextVal());
        if (!Number.isSafeInteger(n) || n < 1 || n > 16) {
          throw new Error(`Invalid --concurrency: ${n}`);
        }
        opts.concurrency = n;
        break;
      }
      case '--timeout': {
        const n = Number(nextVal());
        if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid --timeout: ${n}`);
        opts.timeoutSec = n;
        break;
      }
      case '--json-out':
        opts.jsonOut = path.resolve(nextVal());
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printDryRunSummary(result) {
  const { manifest, outputDir, hfOrigins } = result;
  log(
    `\n=== fetch-full-runtime-assets [DRY-RUN | mode=${manifest.mode} | target=${manifest.targetKey}] ===`,
  );
  log(`Manifest SHA-256 : ${manifest.manifestSha256} (short=${manifest.manifestShortHash})`);
  log(`Output Dir       : ${outputDir}`);
  log(`HF Origins       : ${hfOrigins.join(' -> ')}`);
  log(
    `Runtime (npm)    : ${manifest.runtime.packages.length} packages, ` +
      `${manifest.runtime.files.length} files (${formatMiB(manifest.runtime.totalBytes)})`,
  );
  if (manifest.mode === 'full') {
    log(
      `Embedding Model  : ${manifest.embeddingModel.repo}@${manifest.embeddingModel.revision.slice(0, 12)} ` +
        `(${manifest.embeddingModel.files.length} files, ${formatMiB(manifest.embeddingModel.totalBytes)})`,
    );
    log(
      `Reranker Model   : ${manifest.rerankerModel.repo}@${manifest.rerankerModel.revision.slice(0, 12)} ` +
        `(${manifest.rerankerModel.files.length} files, ${formatMiB(manifest.rerankerModel.totalBytes)})`,
    );
  }
  log(`Total Verified   : ${manifest.totalFiles} files, ${formatMiB(manifest.totalBytes)}`);
}

async function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.manifestHash) {
      const manifest = loadFullRuntimeManifest(DEFAULT_REPO_ROOT, {
        mode: opts.mode,
        targetKey: opts.targetKey,
      });
      process.stdout.write(`${manifest.manifestShortHash}\n`);
      return;
    }
    const result = await fetchFullRuntimeAssets(opts);
    if (opts.dryRun) {
      printDryRunSummary(result);
    } else if (opts.verifyOnly) {
      log(
        `[OK] Verified ${result.totalFiles} files (${formatMiB(result.totalBytes)}) in ${result.outputDir}`,
      );
    } else {
      log(
        `[OK] Fetched & SHA-256 verified mode=${result.manifest.mode} (${result.manifest.totalFiles} files, ` +
          `${formatMiB(result.manifest.totalBytes)}) -> ${result.outputDir}`,
      );
    }
    if (opts.jsonOut) {
      mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
      writeFileSync(opts.jsonOut, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    }
  } catch (err) {
    if (err instanceof TimeoutCircuitBreaker) {
      logErr(err.message);
      process.exit(124);
    }
    logErr(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();
if (isMain) {
  void main();
}
