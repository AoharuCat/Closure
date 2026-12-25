import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

export const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org';
export const ALLOWED_HF_HOSTS = Object.freeze(['huggingface.co', 'hf-mirror.com', 'hf.co']);
export const DEFAULT_HF_ORIGINS = Object.freeze([
  'https://huggingface.co',
  'https://hf-mirror.com',
]);
export const SUPPORTED_RUNTIME_TARGETS = Object.freeze([
  'win32-x64',
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
]);
export const MAX_GITHUB_RELEASE_ASSET_BYTES = 2_000_000_000;

/**
 * Exact locked versions for the 41 packages admitted by
 * `apps/desktop/client/shell/main/model/localEmbedding/owner/runtimeCatalog.json` (win32-x64).
 * Every extracted file is still strictly verified byte-for-byte against `runtimeCatalog.json`.
 */
export const LOCKED_EMBEDDING_RUNTIME_PACKAGES = Object.freeze({
  '@huggingface/jinja': '0.5.13',
  '@huggingface/tokenizers': '0.2.0',
  '@huggingface/transformers': '4.3.2',
  '@img/colour': '1.1.0',
  '@img/sharp-win32-x64': '0.35.4',
  '@protobufjs/aspromise': '1.1.2',
  '@protobufjs/base64': '1.1.2',
  '@protobufjs/codegen': '2.0.5',
  '@protobufjs/eventemitter': '1.1.1',
  '@protobufjs/fetch': '1.1.1',
  '@protobufjs/float': '1.0.2',
  '@protobufjs/path': '1.1.2',
  '@protobufjs/pool': '1.1.0',
  '@protobufjs/utf8': '1.1.2',
  '@types/node': '26.6.6',
  'adm-zip': '0.6.1',
  'define-data-property': '1.1.4',
  'define-properties': '1.2.1',
  'detect-libc': '2.1.2',
  'es-define-property': '1.0.1',
  'es-errors': '1.3.0',
  'escape-string-regexp': '4.0.0',
  flatbuffers: '25.9.23',
  'global-agent': '4.1.8',
  globalthis: '1.0.4',
  gopd: '1.2.0',
  'guid-typescript': '1.0.9',
  'has-property-descriptors': '1.0.2',
  long: '5.3.2',
  matcher: '4.0.0',
  'object-keys': '1.1.1',
  'onnxruntime-common': '1.31.1',
  'onnxruntime-node': '1.31.1',
  'onnxruntime-web': '1.31.0-dev.20260914-8d85527a0',
  platform: '1.3.6',
  protobufjs: '7.6.6',
  semver: '7.8.6',
  'serialize-error': '8.1.0',
  sharp: '0.35.4',
  'type-fest': '0.20.2',
  'undici-types': '8.9.0',
});

const SHA256_RE = /^[a-f0-9]{64}$/;

export function buildNpmTarballUrl(pkgName, version, registryOrigin = NPM_REGISTRY_ORIGIN) {
  const origin = registryOrigin.replace(/\/+$/, '');
  const baseName = pkgName.startsWith('@') ? pkgName.split('/')[1] : pkgName;
  if (!baseName || !version) {
    throw new Error(`Invalid npm package spec: ${pkgName}@${version}`);
  }
  return `${origin}/${pkgName}/-/${baseName}-${version}.tgz`;
}

export function buildHfResolveUrl(repo, revision, relPath, origin = DEFAULT_HF_ORIGINS[0]) {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const encodedPath = relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${cleanOrigin}/${repo}/resolve/${encodeURIComponent(revision)}/${encodedPath}`;
}

function assertSafePosixRelPath(relPath, label) {
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    path.posix.isAbsolute(relPath) ||
    relPath.includes('\\') ||
    relPath.includes('\0') ||
    relPath.includes(':')
  ) {
    throw new Error(`Invalid relative path in ${label}: ${String(relPath)}`);
  }
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe traversal segment in ${label}: ${relPath}`);
  }
  return relPath;
}

function validateCatalogFile(entry, label) {
  const filePath = assertSafePosixRelPath(entry?.path ?? entry?.relativePath, label);
  const size = entry?.size ?? entry?.bytes;
  const sha256 = entry?.sha256;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Invalid file size in ${label} for ${filePath}: ${String(size)}`);
  }
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
    throw new Error(`Invalid SHA-256 in ${label} for ${filePath}: ${String(sha256)}`);
  }
  return Object.freeze({ path: filePath, size, sha256 });
}

/**
 * Parses a locked catalog TypeScript module exporting `MODEL`/`GTE_MODEL`,
 * `REVISION`/`GTE_REVISION`, and an array of `{ path, size, sha256 }` entries.
 */
export function parseTsModelCatalog(tsSource, { modelConst, revisionConst, label }) {
  const modelMatch = tsSource.match(
    new RegExp(`export\\s+const\\s+${modelConst}\\s*=\\s*['"]([^'"]+)['"]`),
  );
  const revMatch = tsSource.match(
    new RegExp(`export\\s+const\\s+${revisionConst}\\s*=\\s*['"]([a-f0-9]{40})['"]`),
  );
  if (!modelMatch || !revMatch) {
    throw new Error(`Failed to parse ${modelConst}/${revisionConst} from ${label}`);
  }
  const entryRe =
    /\{\s*path:\s*['"]([^'"]+)['"]\s*,\s*size:\s*(\d+)\s*,\s*sha256:\s*['"]([a-f0-9]{64})['"]\s*,?\s*\}/g;
  const files = [];
  const seen = new Set();
  for (const m of tsSource.matchAll(entryRe)) {
    const validated = validateCatalogFile({ path: m[1], size: Number(m[2]), sha256: m[3] }, label);
    if (seen.has(validated.path)) {
      throw new Error(`Duplicate entry ${validated.path} in ${label}`);
    }
    seen.add(validated.path);
    files.push(validated);
  }
  if (files.length === 0) {
    throw new Error(`No catalog entries parsed from ${label}`);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return Object.freeze({
    repo: modelMatch[1],
    revision: revMatch[1],
    files: Object.freeze(files),
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
  });
}

export function loadEmbeddingRuntimeManifest(
  repoRoot = DEFAULT_REPO_ROOT,
  targetKey = 'win32-x64',
) {
  if (!SUPPORTED_RUNTIME_TARGETS.includes(targetKey)) {
    throw new Error(
      `Unsupported runtime target "${targetKey}", expected one of ${SUPPORTED_RUNTIME_TARGETS.join(', ')}`,
    );
  }
  const catalogPath = path.join(
    repoRoot,
    'apps',
    'desktop',
    'client',
    'shell',
    'main',
    'model',
    'localEmbedding',
    'owner',
    'runtimeCatalog.json',
  );
  if (!existsSync(catalogPath)) {
    throw new Error(`Missing runtimeCatalog.json at ${catalogPath}`);
  }
  const raw = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const target = raw?.targets?.[targetKey];
  if (!target || target.checksumCalibrated !== true) {
    throw new Error(`Runtime catalog target "${targetKey}" is missing or not calibrated`);
  }
  const combined = [...(raw.commonFiles ?? []), ...(target.nativeDeltaFiles ?? [])].map((e) =>
    validateCatalogFile(e, `runtimeCatalog:${targetKey}`),
  );
  combined.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const byPackage = new Map();
  for (const file of combined) {
    const m = file.path.match(/^node_modules\/(@[^/]+\/[^/]+|[^/]+)\/(.+)$/);
    if (!m) {
      throw new Error(`Unexpected runtimeCatalog path outside node_modules: ${file.path}`);
    }
    const pkgName = m[1];
    const pkgRelPath = m[2];
    if (!Object.hasOwn(LOCKED_EMBEDDING_RUNTIME_PACKAGES, pkgName)) {
      throw new Error(
        `Runtime catalog package "${pkgName}" is missing from LOCKED_EMBEDDING_RUNTIME_PACKAGES`,
      );
    }
    if (!byPackage.has(pkgName)) byPackage.set(pkgName, []);
    byPackage.get(pkgName).push(
      Object.freeze({
        pkgRelPath,
        runtimeRelPath: file.path,
        size: file.size,
        sha256: file.sha256,
      }),
    );
  }

  for (const [key, expectedVer] of [
    ['@huggingface/transformers', raw.versions?.transformers],
    ['onnxruntime-node', raw.versions?.ort],
    ['sharp', raw.versions?.sharp],
  ]) {
    if (expectedVer && LOCKED_EMBEDDING_RUNTIME_PACKAGES[key] !== expectedVer) {
      throw new Error(
        `Version drift for ${key}: locked=${LOCKED_EMBEDDING_RUNTIME_PACKAGES[key]} vs runtimeCatalog=${expectedVer}`,
      );
    }
  }

  const packages = [...byPackage.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, files]) => {
      const version = LOCKED_EMBEDDING_RUNTIME_PACKAGES[name];
      return Object.freeze({
        name,
        version,
        tarballUrl: buildNpmTarballUrl(name, version),
        files: Object.freeze(files),
        totalBytes: files.reduce((sum, f) => sum + f.size, 0),
      });
    });

  return Object.freeze({
    targetKey,
    versions: Object.freeze({ ...raw.versions }),
    ortComponentFilesCount: (target.ortComponentFiles ?? []).length,
    packages: Object.freeze(packages),
    files: Object.freeze(combined),
    totalBytes: combined.reduce((sum, f) => sum + f.size, 0),
  });
}

export function loadFullRuntimeManifest(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const mode = options.mode === 'lite' ? 'lite' : 'full';
  const targetKey = options.targetKey ?? 'win32-x64';
  const runtime = loadEmbeddingRuntimeManifest(repoRoot, targetKey);

  let embeddingModel = null;
  let rerankerModel = null;

  if (mode === 'full') {
    const embCatalogPath = path.join(
      repoRoot,
      'apps',
      'desktop',
      'client',
      'shell',
      'main',
      'model',
      'localEmbedding',
      'catalog.ts',
    );
    const rerankCatalogPath = path.join(
      repoRoot,
      'apps',
      'desktop',
      'client',
      'shell',
      'main',
      'model',
      'localReranker',
      'catalog.ts',
    );
    embeddingModel = parseTsModelCatalog(readFileSync(embCatalogPath, 'utf8'), {
      modelConst: 'MODEL',
      revisionConst: 'REVISION',
      label: 'localEmbedding/catalog.ts',
    });
    rerankerModel = parseTsModelCatalog(readFileSync(rerankCatalogPath, 'utf8'), {
      modelConst: 'GTE_MODEL',
      revisionConst: 'GTE_REVISION',
      label: 'localReranker/catalog.ts',
    });
  }

  const hashPayload = {
    schema: 'closure-cloud-runtime-manifest/2',
    mode,
    targetKey,
    runtimePackages: runtime.packages.map((p) => `${p.name}@${p.version}`),
    runtimeFilesSha: createHash('sha256').update(JSON.stringify(runtime.files)).digest('hex'),
    ...(embeddingModel
      ? {
          embeddingModel: {
            repo: embeddingModel.repo,
            revision: embeddingModel.revision,
            files: embeddingModel.files,
          },
        }
      : {}),
    ...(rerankerModel
      ? {
          rerankerModel: {
            repo: rerankerModel.repo,
            revision: rerankerModel.revision,
            files: rerankerModel.files,
          },
        }
      : {}),
  };
  const manifestSha256 = createHash('sha256').update(JSON.stringify(hashPayload)).digest('hex');

  const totalFiles =
    runtime.files.length + (embeddingModel?.files.length ?? 0) + (rerankerModel?.files.length ?? 0);
  const totalBytes =
    runtime.totalBytes + (embeddingModel?.totalBytes ?? 0) + (rerankerModel?.totalBytes ?? 0);

  return Object.freeze({
    mode,
    targetKey,
    manifestSha256,
    manifestShortHash: manifestSha256.slice(0, 16),
    runtime,
    embeddingModel,
    rerankerModel,
    totalFiles,
    totalBytes,
  });
}
