import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  MINERU_ONNX_WEIGHTS_REVISION,
  MINERU_SUPPORTED_LOCAL_VERSIONS,
  type MineruResourceProgressEvent,
  type MineruResourceProgressPhase,
  type MineruResourceTier,
} from '@closure/shared-contracts';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { resolveRuntimeResourcesRoot } from '../model/devRuntimeResourcesRoot';
import { MINERU_DEFAULT_LOCAL_PORT, MINERU_ONNX_WEIGHTS_FILES } from './mineruCatalog';

const VALID_TIERS: readonly MineruResourceTier[] = ['flash', 'basic', 'standard', 'advanced'];
const SHA256_RE = /^[a-f0-9]{64}$/;
const DISK_CACHE_TTL_MS = 5 * 60 * 1_000;
export const MINERU_ONNX_WEIGHTS_SUBDIR = 'MinerU-4_models_onnx';

export interface RawMineruManifest {
  version: 1;
  parserVersion: string;
  licenseId: 'LicenseRef-MinerU-Open-Source-License';
  licenseRelativePath: string;
  pythonVersion: string;
  pythonRelativePath: string;
  workerRelativePath: string;
  modelRevision: string;
  calibratedTiers: MineruResourceTier[];
  calibrationId: string;
  resources: Array<{ relativePath: string; bytes: number; sha256: string }>;
  target?: { platform: 'win32'; arch: 'x64' };
  port?: number;
  models?: {
    relativePath: string;
    smallBackend: 'onnx' | 'torch';
    onnxDevice?: 'cpu';
    vlmEngine: 'llama-cpp' | 'vllm' | 'lmdeploy' | 'mlx';
  };
  runtimeSearchRelativePaths?: string[];
}

export function normalizeMineruRelPosix(rel: string): string {
  const norm = rel.replaceAll('\\', '/').trim();
  if (!norm || norm.startsWith('/') || /[\0:]/.test(norm)) {
    throw new Error('mineru-manifest-path-invalid');
  }
  const parts = norm.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error('mineru-manifest-path-invalid');
  }
  return parts.join('/');
}

export async function computeMineruFileDigest(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ bytes: number; sha256: string }> {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new Error('mineru-archive-entry-not-ordinary');
  }
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath, { signal })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.byteLength;
    hash.update(buf);
  }
  return { bytes, sha256: hash.digest('hex') };
}

export async function collectMineruRelFiles(
  root: string,
  excludePrefixes: readonly string[],
  excludeNames: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<string[]> {
  const out: string[] = [];
  const walk = async (absDir: string, relPrefix: string) => {
    signal?.throwIfAborted();
    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (excludeNames.has(entry.name)) continue;
      if (excludePrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
      const abs = path.join(absDir, entry.name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error('mineru-runtime-symlink-forbidden');
      if (st.isDirectory()) await walk(abs, rel);
      else if (st.isFile()) {
        if (st.nlink !== 1) throw new Error('mineru-runtime-hardlink-forbidden');
        out.push(normalizeMineruRelPosix(rel));
      } else {
        throw new Error('mineru-runtime-non-regular-entry');
      }
    }
  };
  await walk(root, '');
  return out;
}

export function parseAndValidateRawMineruManifest(raw: unknown): RawMineruManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('mineru-manifest-invalid');
  }
  const m = raw as Partial<RawMineruManifest>;
  if (
    m.version !== 1 ||
    typeof m.parserVersion !== 'string' ||
    !(MINERU_SUPPORTED_LOCAL_VERSIONS as readonly string[]).includes(m.parserVersion) ||
    m.licenseId !== 'LicenseRef-MinerU-Open-Source-License' ||
    typeof m.pythonVersion !== 'string' ||
    !/^3\.(11|12|13|14)\.\d+$/.test(m.pythonVersion) ||
    typeof m.pythonRelativePath !== 'string' ||
    typeof m.workerRelativePath !== 'string' ||
    typeof m.licenseRelativePath !== 'string' ||
    typeof m.modelRevision !== 'string' ||
    !m.modelRevision.trim() ||
    typeof m.calibrationId !== 'string' ||
    !m.calibrationId.trim() ||
    !Array.isArray(m.calibratedTiers) ||
    m.calibratedTiers.length === 0 ||
    m.calibratedTiers.some((t) => !VALID_TIERS.includes(t)) ||
    !Array.isArray(m.resources) ||
    m.resources.length === 0
  ) {
    throw new Error('mineru-manifest-invalid');
  }
  return m as RawMineruManifest;
}

export async function verifyExtractedMineruTree(
  payloadDir: string,
  manifest: RawMineruManifest,
  signal?: AbortSignal,
): Promise<{ hasModels: boolean }> {
  const expected = new Map<string, { relativePath: string; bytes: number; sha256: string }>();
  for (const row of manifest.resources) {
    const rel = normalizeMineruRelPosix(row.relativePath);
    const key = rel.toLowerCase();
    if (
      expected.has(key) ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 0 ||
      !SHA256_RE.test(row.sha256)
    ) {
      throw new Error('mineru-manifest-invalid');
    }
    expected.set(key, { relativePath: rel, bytes: row.bytes, sha256: row.sha256 });
  }
  const modelsPrefix = `${normalizeMineruRelPosix(manifest.models?.relativePath ?? 'models')}/`;
  const manifestIncludesModels = [...expected.values()].some((r) =>
    r.relativePath.startsWith(modelsPrefix),
  );
  const actualFiles = await collectMineruRelFiles(
    payloadDir,
    manifestIncludesModels ? [] : ['models'],
    new Set(['mineru-manifest.json']),
    signal,
  );
  const actualKeys = new Set(actualFiles.map((f) => f.toLowerCase()));
  if (actualKeys.size !== expected.size) throw new Error('mineru-manifest-tree-mismatch');
  for (const rel of actualFiles) {
    const exp = expected.get(rel.toLowerCase());
    if (!exp) throw new Error('mineru-manifest-tree-mismatch');
    const digest = await computeMineruFileDigest(path.join(payloadDir, rel), signal);
    if (digest.bytes !== exp.bytes || digest.sha256 !== exp.sha256) {
      throw new Error('mineru-manifest-digest-mismatch');
    }
  }
  return { hasModels: manifestIncludesModels };
}

export async function hasCompleteMineruOnnxWeights(
  modelsDir: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const weightsRoot = path.join(modelsDir, MINERU_ONNX_WEIGHTS_SUBDIR);
  if (!existsSync(weightsRoot)) return false;
  for (const file of MINERU_ONNX_WEIGHTS_FILES) {
    signal?.throwIfAborted();
    const full = path.join(weightsRoot, file.path);
    if (!existsSync(full)) return false;
    try {
      const digest = await computeMineruFileDigest(full, signal);
      if (digest.bytes !== file.size || digest.sha256 !== file.sha256) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function buildUnifiedMineruCatalog(rawManifest: RawMineruManifest, modelsRel: string) {
  const mergedResources = rawManifest.resources
    .filter((r) => !normalizeMineruRelPosix(r.relativePath).startsWith(`${modelsRel}/`))
    .concat(
      MINERU_ONNX_WEIGHTS_FILES.map((wf) => ({
        relativePath: `${modelsRel}/${MINERU_ONNX_WEIGHTS_SUBDIR}/${wf.path}`,
        bytes: wf.size,
        sha256: wf.sha256,
      })),
    )
    .sort((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
    );

  const workerDir = path.posix.dirname(normalizeMineruRelPosix(rawManifest.workerRelativePath));
  return {
    version: 1 as const,
    parserVersion: rawManifest.parserVersion,
    licenseId: rawManifest.licenseId,
    licenseRelativePath: normalizeMineruRelPosix(rawManifest.licenseRelativePath),
    pythonVersion: rawManifest.pythonVersion,
    pythonRelativePath: normalizeMineruRelPosix(rawManifest.pythonRelativePath),
    workerRelativePath: normalizeMineruRelPosix(rawManifest.workerRelativePath),
    modelRevision: MINERU_ONNX_WEIGHTS_REVISION,
    calibratedTiers: [...rawManifest.calibratedTiers],
    calibrationId: rawManifest.calibrationId,
    target: rawManifest.target ?? { platform: 'win32' as const, arch: 'x64' as const },
    port: rawManifest.port ?? MINERU_DEFAULT_LOCAL_PORT,
    models: rawManifest.models ?? {
      relativePath: modelsRel,
      smallBackend: 'onnx' as const,
      onnxDevice: 'cpu' as const,
      vlmEngine: 'llama-cpp' as const,
    },
    runtimeSearchRelativePaths:
      rawManifest.runtimeSearchRelativePaths ?? (workerDir && workerDir !== '.' ? [workerDir] : []),
    resources: mergedResources,
  };
}

export function readMineruDiskInstallSummary(
  manifestPath: string,
  payloadRoot: string,
): { ready: boolean; version: string | null; tiers: MineruResourceTier[]; weightsReady: boolean } {
  try {
    if (!existsSync(manifestPath) || !existsSync(payloadRoot)) {
      return { ready: false, version: null, tiers: [], weightsReady: false };
    }
    const parsed = parseAndValidateRawMineruManifest(
      JSON.parse(readFileSync(manifestPath, 'utf8')),
    );
    const pythonOk = existsSync(path.join(payloadRoot, parsed.pythonRelativePath));
    const workerOk = existsSync(path.join(payloadRoot, parsed.workerRelativePath));
    const modelsDir = path.join(
      payloadRoot,
      parsed.models?.relativePath ?? 'models',
      MINERU_ONNX_WEIGHTS_SUBDIR,
    );
    const weightsReady =
      existsSync(modelsDir) &&
      MINERU_ONNX_WEIGHTS_FILES.every((f) => existsSync(path.join(modelsDir, f.path)));
    return {
      ready: pythonOk && workerOk && weightsReady,
      version: parsed.parserVersion,
      tiers: [...parsed.calibratedTiers],
      weightsReady,
    };
  } catch {
    return { ready: false, version: null, tiers: [], weightsReady: false };
  }
}

const diskTierCache = new Map<
  string,
  { mtimeMs: number; size: number; cachedAt: number; tiers: MineruResourceTier[] }
>();

export function clearMineruDiskTierCache(): void {
  diskTierCache.clear();
}

export function readCandidateMineruTiersSync(
  manifestPath: string,
  payloadRoot: string,
  helperPath: string | undefined,
): MineruResourceTier[] {
  try {
    if (!existsSync(manifestPath)) return [];
    const st = statSync(manifestPath);
    if (!st.isFile() || st.size <= 0 || st.size > 4 * 1024 * 1024) return [];
    const now = Date.now();
    const cached = diskTierCache.get(manifestPath);
    if (
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size &&
      now - cached.cachedAt < DISK_CACHE_TTL_MS
    ) {
      return [...cached.tiers];
    }
    const save = (tiers: MineruResourceTier[]) => {
      diskTierCache.set(manifestPath, { mtimeMs: st.mtimeMs, size: st.size, cachedAt: now, tiers });
      return [...tiers];
    };
    if (!existsSync(payloadRoot) || (helperPath && !existsSync(helperPath))) return save([]);
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      parserVersion?: unknown;
      pythonRelativePath?: unknown;
      workerRelativePath?: unknown;
      models?: { relativePath?: unknown };
      calibratedTiers?: unknown;
    };
    if (
      typeof parsed.parserVersion !== 'string' ||
      !(MINERU_SUPPORTED_LOCAL_VERSIONS as readonly string[]).includes(parsed.parserVersion)
    ) {
      return save([]);
    }
    const py = typeof parsed.pythonRelativePath === 'string' ? parsed.pythonRelativePath : '';
    const wk = typeof parsed.workerRelativePath === 'string' ? parsed.workerRelativePath : '';
    const md = typeof parsed.models?.relativePath === 'string' ? parsed.models.relativePath : '';
    if (
      !py ||
      !wk ||
      !md ||
      !existsSync(path.join(payloadRoot, py)) ||
      !existsSync(path.join(payloadRoot, wk)) ||
      !existsSync(path.join(payloadRoot, md))
    ) {
      return save([]);
    }
    const tiers = Array.isArray(parsed.calibratedTiers)
      ? parsed.calibratedTiers.filter((t): t is MineruResourceTier =>
          VALID_TIERS.includes(t as MineruResourceTier),
        )
      : [];
    return save(tiers);
  } catch {
    return [];
  }
}

export function resolveMineruDetectionRoots(): {
  appRoot?: string;
  isPackaged: boolean;
  resourcesPath?: string;
  userDataRoot?: string;
} {
  let appRoot: string | undefined;
  let isPackaged = false;
  let userDataRoot: string | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require('electron') as {
      app?: { getAppPath?: () => string; getPath?: (n: string) => string; isPackaged?: boolean };
    };
    if (typeof electronMod?.app?.getAppPath === 'function') appRoot = electronMod.app.getAppPath();
    if (typeof electronMod?.app?.getPath === 'function') {
      userDataRoot = electronMod.app.getPath('userData');
    }
    isPackaged = isPackagedRuntime(electronMod?.app);
  } catch {
    /* non-Electron test host */
  }
  let resourcesPath: string | undefined;
  try {
    resourcesPath = resolveRuntimeResourcesRoot(appRoot) || process.resourcesPath;
  } catch {
    resourcesPath = process.resourcesPath;
  }
  return { appRoot, isPackaged, resourcesPath, userDataRoot };
}

export async function defaultPickMineruArchivePath(
  ownerWindow?: BrowserWindow | null,
): Promise<string | null> {
  const { dialog } = await import('electron');
  const opts = {
    title: '选择 MinerU 离线运行时安装包（.tar.gz）',
    properties: ['openFile' as const],
    filters: [{ name: 'MinerU Runtime Archive (*.tar.gz, *.tgz)', extensions: ['gz', 'tgz'] }],
  };
  const res =
    ownerWindow && !ownerWindow.isDestroyed()
      ? await dialog.showOpenDialog(ownerWindow, opts)
      : await dialog.showOpenDialog(opts);
  return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
}

export async function copyMineruWeightsToStage(
  verifiedWeightsDir: string,
  stageModelsDir: string,
  signal: AbortSignal,
): Promise<void> {
  const targetDir = path.join(stageModelsDir, MINERU_ONNX_WEIGHTS_SUBDIR);
  for (const wf of MINERU_ONNX_WEIGHTS_FILES) {
    signal.throwIfAborted();
    const dst = path.join(targetDir, wf.path);
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(path.join(verifiedWeightsDir, wf.path), dst);
  }
}

export function validateSelectedMineruArchive(
  selected: string,
  maxBytes: number,
): { code: string; message: string } | null {
  const lower = selected.toLowerCase();
  if (!lower.endsWith('.tar.gz') && !lower.endsWith('.tgz')) {
    return {
      code: 'mineru-archive-format-invalid',
      message: '仅支持导入 .tar.gz 或 .tgz 格式的 MinerU 离线运行时压缩包。',
    };
  }
  try {
    const st = lstatSync(selected);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) {
      return {
        code: 'mineru-archive-file-invalid',
        message: '所选压缩包不是有效的常规文件或体积超出限制。',
      };
    }
  } catch {
    return {
      code: 'mineru-archive-file-invalid',
      message: '所选压缩包不存在或无法读取。',
    };
  }
  return null;
}

export function makeMineruProgressEvent(
  operationId: string,
  phase: MineruResourceProgressPhase,
  message: string,
  extra?: Partial<
    Pick<
      MineruResourceProgressEvent,
      | 'fileIndex'
      | 'fileName'
      | 'receivedBytes'
      | 'totalBytes'
      | 'overallReceivedBytes'
      | 'overallTotalBytes'
      | 'speedBytesPerSec'
    >
  >,
): MineruResourceProgressEvent {
  return {
    operationId,
    phase,
    fileIndex: extra?.fileIndex ?? 0,
    totalFiles: MINERU_ONNX_WEIGHTS_FILES.length + 1,
    fileName: extra?.fileName ?? null,
    receivedBytes: extra?.receivedBytes ?? 0,
    totalBytes: extra?.totalBytes ?? null,
    overallReceivedBytes: extra?.overallReceivedBytes ?? 0,
    overallTotalBytes: extra?.overallTotalBytes ?? null,
    speedBytesPerSec: extra?.speedBytesPerSec ?? null,
    message: message.slice(0, 1024),
  };
}
