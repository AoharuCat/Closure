import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  MINERU_LOCAL_VERSION,
  MINERU_ONNX_WEIGHTS_REPO,
  MINERU_ONNX_WEIGHTS_REVISION,
  mineruResourceProgressEventSchema,
  mineruResourceStatusSchema,
  type MineruResourceProgressEvent,
  type MineruResourceProgressPhase,
  type MineruResourceStatus,
  type MineruResourceTier,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import {
  createManifestArtifactStore,
  type ArtifactStore,
} from '../model/localEmbedding/artifactStore';
import {
  GITHUB_MIRROR_DOMAINS,
  GITHUB_RELEASE_REDIRECT_DOMAINS,
  HF_TRUSTED_DOWNLOAD_DOMAINS,
  expandGitHubMirrorUrls,
  expandHfMirrorUrls,
} from '@closure/shell-core/tools/artifactMirrors';
import { atomicSwapDirectory } from '@closure/shell-core/tools/atomicDirSwap';
import {
  DownloadSpeedTracker,
  downloadVerifiedArtifactToFile,
  extractVerifiedArchive,
  type ArtifactFetchFn,
  type ArtifactUrlGuard,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import {
  autoEnableLocalDocParserIfAbsent,
  invalidateProvisionedMineruTiersCache,
} from './docParserConfigV2';
import {
  MINERU_ONNX_WEIGHTS_FILES,
  MINERU_ONNX_WEIGHTS_TOTAL_BYTES,
  MINERU_RUNTIME_MATRIX,
  MINERU_WEIGHTS_CATALOG_ID,
  resolveMineruRuntimeTarget,
  type MineruRuntimeMatrixEntry,
} from './mineruCatalog';
import {
  buildUnifiedMineruCatalog,
  copyMineruWeightsToStage,
  defaultPickMineruArchivePath,
  hasCompleteMineruOnnxWeights,
  makeMineruProgressEvent,
  normalizeMineruRelPosix,
  parseAndValidateRawMineruManifest,
  readMineruDiskInstallSummary,
  validateSelectedMineruArchive,
  verifyExtractedMineruTree,
} from './mineruResourceManifest';

const RUNTIME_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const RUNTIME_MAX_ENTRIES = 30_000;
const RUNTIME_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;

export interface MineruResourceDownloaderDeps {
  readonly userDataRoot: string;
  readonly appRoot?: string;
  readonly resourcesRoot?: string;
  readonly isPackaged?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly matrix?: readonly MineruRuntimeMatrixEntry[];
  readonly beforeRuntimeMutate?: () => Promise<void>;
  readonly onRuntimeChanged?: () => Promise<void>;
  readonly pickArchivePath?: (ownerWindow?: BrowserWindow | null) => Promise<string | null>;
  readonly fetchFn?: ArtifactFetchFn;
  readonly urlGuard?: ArtifactUrlGuard;
  readonly weightsMirrors?: readonly string[];
  readonly weightsStoreFactory?: (opts: {
    packageRoot: string;
    writableRoot: string;
  }) => Pick<
    ArtifactStore,
    'download' | 'verify' | 'getVerifiedDirectory' | 'subscribe' | 'snapshot'
  >;
}

export class MineruResourceDownloader {
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly matrix: readonly MineruRuntimeMatrixEntry[];
  private readonly installedRoot: string;
  private readonly installedCurrentDir: string;
  private readonly weightsCacheRoot: string;
  private readonly weightsPkgPlaceholder: string;
  private readonly listeners = new Set<(event: MineruResourceProgressEvent) => void>();
  private active: { id: string; controller: AbortController; done: Promise<void> } | null = null;
  private activePhase: MineruResourceProgressPhase | null = null;
  private lastError: { code: string; message: string } | null = null;

  constructor(private readonly deps: MineruResourceDownloaderDeps) {
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.matrix = deps.matrix ?? MINERU_RUNTIME_MATRIX;
    this.installedRoot = path.join(
      path.resolve(deps.userDataRoot),
      'local-embedding',
      'mineru',
      'installed',
    );
    this.installedCurrentDir = path.join(this.installedRoot, 'current');
    this.weightsCacheRoot = path.join(this.installedRoot, 'weights-cache');
    this.weightsPkgPlaceholder = path.join(this.installedRoot, 'weights-pkg-readonly');
  }

  subscribeProgress(cb: (event: MineruResourceProgressEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emitProgress(event: MineruResourceProgressEvent): void {
    const validated = mineruResourceProgressEventSchema.parse(event);
    this.activePhase = validated.phase;
    for (const cb of this.listeners) {
      try {
        cb(validated);
      } catch (err) {
        getLogger().warn({ err }, 'mineru-resource-progress-listener-failed');
      }
    }
  }

  private buildStatus(): MineruResourceStatus {
    const target = resolveMineruRuntimeTarget(this.platform, this.arch, this.matrix);
    const bundledCatalogRoot =
      this.deps.appRoot && this.deps.isPackaged
        ? `${this.deps.appRoot}.unpacked`
        : this.deps.appRoot;
    const bundled =
      bundledCatalogRoot && this.deps.resourcesRoot
        ? readMineruDiskInstallSummary(
            path.join(bundledCatalogRoot, 'resources', 'mineru-manifest.json'),
            path.join(this.deps.resourcesRoot, 'local-embedding', 'mineru'),
          )
        : { ready: false, version: null, tiers: [] as MineruResourceTier[], weightsReady: false };
    const userPayloadDir = existsSync(path.join(this.installedCurrentDir, 'payload'))
      ? path.join(this.installedCurrentDir, 'payload')
      : this.installedCurrentDir;
    const user = readMineruDiskInstallSummary(
      path.join(this.installedCurrentDir, 'mineru-manifest.json'),
      userPayloadDir,
    );
    const activeInstall = bundled.ready
      ? { source: 'bundled' as const, info: bundled, summary: 'bundled' }
      : user.ready
        ? {
            source: 'user_installed' as const,
            info: user,
            summary: 'userData/local-embedding/mineru/installed/current',
          }
        : null;
    const supported = Boolean(target?.supported);
    const runtimeCalibrated = Boolean(
      target?.checksumCalibrated && target.expectedSha256 && target.expectedBytes && target.url,
    );
    let state: MineruResourceStatus['state'];
    if (this.active) {
      state =
        this.activePhase === 'extracting'
          ? 'extracting'
          : this.activePhase === 'verifying' || this.activePhase === 'activating'
            ? 'verifying'
            : 'downloading';
    } else if (activeInstall) state = 'ready';
    else if (this.lastError) state = 'error';
    else if (!supported) state = 'unsupported';
    else if (!runtimeCalibrated) state = 'uncalibrated';
    else state = 'not_installed';

    return mineruResourceStatusSchema.parse({
      platform: this.platform,
      arch: this.arch,
      targetVersion: MINERU_LOCAL_VERSION,
      installedVersion: activeInstall?.info.version ?? null,
      state,
      source: activeInstall?.source ?? 'none',
      calibratedTiers: activeInstall?.info.tiers ?? (target ? [...target.calibratedTiers] : []),
      runtimeCalibrated,
      weightsReady: Boolean(activeInstall?.info.weightsReady),
      runtimeReady: Boolean(activeInstall?.info.ready),
      canDownload: supported && runtimeCalibrated && !this.active,
      canImportArchive: supported && !this.active,
      activeOperationId: this.active?.id ?? null,
      errorCode: this.lastError?.code ?? null,
      errorMessage: this.lastError?.message ?? null,
      totalBytesExpected:
        target?.expectedBytes !== null && target?.expectedBytes !== undefined
          ? target.expectedBytes + MINERU_ONNX_WEIGHTS_TOTAL_BYTES
          : MINERU_ONNX_WEIGHTS_TOTAL_BYTES,
      installedPathSummary: activeInstall?.summary ?? null,
    });
  }

  async getStatus(): Promise<MineruResourceStatus> {
    return this.buildStatus();
  }

  async cancel(operationId?: string): Promise<MineruResourceStatus> {
    if (this.active && (!operationId || this.active.id === operationId)) {
      this.active.controller.abort(new Error('mineru-download-cancelled'));
      await this.active.done.catch(() => undefined);
    }
    return this.buildStatus();
  }

  async remove(): Promise<MineruResourceStatus> {
    if (this.active) throw new Error('mineru-resource-operation-in-progress');
    this.lastError = null;
    await this.deps.beforeRuntimeMutate?.();
    for (const dir of [this.installedCurrentDir, this.weightsCacheRoot]) {
      if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
    }
    invalidateProvisionedMineruTiersCache();
    await this.deps.onRuntimeChanged?.();
    return this.buildStatus();
  }

  private async runOperation(
    job: (operationId: string, signal: AbortSignal) => Promise<void>,
  ): Promise<MineruResourceStatus> {
    if (this.active) throw new Error('mineru-resource-operation-in-progress');
    this.lastError = null;
    const operationId = randomUUID();
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.active = { id: operationId, controller, done };
    const totalFiles = MINERU_ONNX_WEIGHTS_FILES.length + 1;
    try {
      await job(operationId, controller.signal);
      this.emitProgress(
        makeMineruProgressEvent(operationId, 'completed', 'MinerU 本地运行时已安装并就绪。', {
          fileIndex: totalFiles,
        }),
      );
    } catch (err) {
      const cancelled = controller.signal.aborted;
      const code = cancelled
        ? 'mineru-download-cancelled'
        : err instanceof Error && /^mineru-[a-z0-9-]+$/.test(err.message)
          ? err.message
          : 'mineru-install-failed';
      const message = cancelled
        ? '已取消 MinerU 下载安装。'
        : err instanceof Error
          ? err.message
          : String(err);
      if (!cancelled) this.lastError = { code, message: message.slice(0, 1024) };
      this.emitProgress(
        makeMineruProgressEvent(operationId, cancelled ? 'cancelled' : 'error', message),
      );
    } finally {
      this.active = null;
      this.activePhase = null;
      finish();
    }
    return this.buildStatus();
  }

  private createWeightsStore() {
    if (this.deps.weightsStoreFactory) {
      return this.deps.weightsStoreFactory({
        packageRoot: this.weightsPkgPlaceholder,
        writableRoot: this.weightsCacheRoot,
      });
    }
    return createManifestArtifactStore({
      id: MINERU_WEIGHTS_CATALOG_ID,
      stagingPrefix: '.mineru-weights-',
      files: MINERU_ONNX_WEIGHTS_FILES,
      packageRoot: this.weightsPkgPlaceholder,
      writableRoot: this.weightsCacheRoot,
      allowedDomains: HF_TRUSTED_DOWNLOAD_DOMAINS,
      buildUrls: (file, mirrors) =>
        expandHfMirrorUrls(
          `${MINERU_ONNX_WEIGHTS_REPO}/resolve/${MINERU_ONNX_WEIGHTS_REVISION}/${file.path}`,
          mirrors,
        ),
      ...(this.deps.weightsMirrors ? { mirrors: this.deps.weightsMirrors } : {}),
      ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {}),
      ...(this.deps.urlGuard ? { urlGuard: this.deps.urlGuard } : {}),
    });
  }

  private async installFromVerifiedArchive(
    archivePath: string,
    operationId: string,
    signal: AbortSignal,
    baseReceivedBytes: number,
    overallTotalBytes: number | null,
  ): Promise<void> {
    await mkdir(this.installedRoot, { recursive: true });
    const stageDir = await mkdtemp(path.join(this.installedRoot, '.stage-'));
    const stagePayloadDir = path.join(stageDir, 'payload');
    const totalFiles = MINERU_ONNX_WEIGHTS_FILES.length + 1;
    try {
      this.emitProgress(
        makeMineruProgressEvent(operationId, 'extracting', '正在流式解压 MinerU 运行时归档…', {
          fileIndex: 1,
          fileName: path.basename(archivePath),
          receivedBytes: baseReceivedBytes,
          totalBytes: baseReceivedBytes || null,
          overallReceivedBytes: baseReceivedBytes,
          overallTotalBytes,
        }),
      );
      await extractVerifiedArchive(archivePath, stagePayloadDir, {
        maxEntries: RUNTIME_MAX_ENTRIES,
        maxUncompressedBytes: RUNTIME_MAX_UNCOMPRESSED_BYTES,
        signal,
      });
      signal.throwIfAborted();
      const extractedManifestPath = path.join(stagePayloadDir, 'mineru-manifest.json');
      if (!existsSync(extractedManifestPath)) throw new Error('mineru-manifest-missing');
      const rawManifest = parseAndValidateRawMineruManifest(
        JSON.parse(readFileSync(extractedManifestPath, 'utf8')),
      );
      this.emitProgress(
        makeMineruProgressEvent(operationId, 'verifying', '正在校验运行时闭集 SHA-256…', {
          fileIndex: 1,
          fileName: 'mineru-manifest.json',
          receivedBytes: baseReceivedBytes,
          totalBytes: baseReceivedBytes || null,
          overallReceivedBytes: baseReceivedBytes,
          overallTotalBytes,
        }),
      );
      const { hasModels } = await verifyExtractedMineruTree(stagePayloadDir, rawManifest, signal);
      await rm(extractedManifestPath, { force: true });

      const modelsRel = normalizeMineruRelPosix(rawManifest.models?.relativePath ?? 'models');
      const stageModelsDir = path.join(stagePayloadDir, modelsRel);
      if (!(hasModels && (await hasCompleteMineruOnnxWeights(stageModelsDir, signal)))) {
        const store = this.createWeightsStore();
        const unsub = store.subscribe((snap) => {
          this.emitProgress(
            makeMineruProgressEvent(
              operationId,
              snap.phase === 'verifying' ? 'verifying' : 'weights',
              '正在下载官方 ONNX 模型权重…',
              {
                fileIndex: Math.min(
                  MINERU_ONNX_WEIGHTS_FILES.length,
                  (snap.verifiedFiles ?? 0) + 1,
                ),
                receivedBytes: snap.receivedBytes ?? 0,
                totalBytes: snap.totalBytes,
                overallReceivedBytes: baseReceivedBytes + (snap.receivedBytes ?? 0),
                overallTotalBytes,
                speedBytesPerSec: snap.speedBytesPerSec ?? null,
              },
            ),
          );
        });
        try {
          await store.download(MINERU_WEIGHTS_CATALOG_ID, signal);
        } finally {
          unsub();
        }
        await copyMineruWeightsToStage(await store.getVerifiedDirectory(), stageModelsDir, signal);
      }

      const finalCatalog = buildUnifiedMineruCatalog(rawManifest, modelsRel);
      await writeFile(
        path.join(stageDir, 'mineru-manifest.json'),
        `${JSON.stringify(finalCatalog)}\n`,
        'utf8',
      );
      this.emitProgress(
        makeMineruProgressEvent(operationId, 'activating', '正在原子切换并热激活本地 MinerU…', {
          fileIndex: totalFiles,
          receivedBytes: overallTotalBytes ?? baseReceivedBytes,
          totalBytes: overallTotalBytes,
          overallReceivedBytes: overallTotalBytes ?? baseReceivedBytes,
          overallTotalBytes,
        }),
      );
      await this.deps.beforeRuntimeMutate?.();
      await atomicSwapDirectory(stageDir, this.installedCurrentDir);
      invalidateProvisionedMineruTiersCache();
      await this.deps.onRuntimeChanged?.();
      autoEnableLocalDocParserIfAbsent(finalCatalog.calibratedTiers);
    } catch (err) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  async download(): Promise<MineruResourceStatus> {
    const target = resolveMineruRuntimeTarget(this.platform, this.arch, this.matrix);
    if (!target || !target.supported) {
      this.lastError = {
        code: 'platform-unsupported',
        message: `当前平台（${this.platform}/${this.arch}）暂不支持一键下载本地 MinerU 运行时。`,
      };
      return this.buildStatus();
    }
    if (
      !target.checksumCalibrated ||
      !target.expectedSha256 ||
      !target.expectedBytes ||
      !target.url
    ) {
      this.lastError = {
        code: 'runtime-checksum-uncalibrated',
        message:
          'MinerU 4.4.6 在线运行时包尚未完成云端构建校准，请等待发布或使用本地 .tar.gz 离线导入。',
      };
      return this.buildStatus();
    }
    return this.runOperation(async (operationId, signal) => {
      await mkdir(this.installedRoot, { recursive: true });
      const archivePath = path.join(this.installedRoot, `${target.targetId}.tar.gz`);
      const speedTracker = new DownloadSpeedTracker();
      speedTracker.begin();
      const overallTotal = target.expectedBytes! + MINERU_ONNX_WEIGHTS_TOTAL_BYTES;
      await downloadVerifiedArtifactToFile({
        urls: expandGitHubMirrorUrls([target.url!]),
        destPath: archivePath,
        resume: true,
        expectedBytes: target.expectedBytes!,
        expectedSha256: target.expectedSha256!,
        maxBytes: RUNTIME_MAX_BYTES,
        allowedDomains: ['github.com', ...GITHUB_MIRROR_DOMAINS],
        redirectAllowedDomains: GITHUB_RELEASE_REDIRECT_DOMAINS,
        speedTracker,
        signal,
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {}),
        ...(this.deps.urlGuard ? { guard: this.deps.urlGuard } : {}),
        onProgressDetail: (info) => {
          this.emitProgress(
            makeMineruProgressEvent(operationId, 'runtime', '正在下载 MinerU 4.4.6 运行时…', {
              fileName: path.basename(archivePath),
              receivedBytes: info.receivedBytes,
              totalBytes: info.totalBytes,
              overallReceivedBytes: info.receivedBytes,
              overallTotalBytes: overallTotal,
              speedBytesPerSec: info.speedBytesPerSec,
            }),
          );
        },
      });
      try {
        await this.installFromVerifiedArchive(
          archivePath,
          operationId,
          signal,
          target.expectedBytes!,
          overallTotal,
        );
      } finally {
        await rm(archivePath, { force: true }).catch(() => undefined);
      }
    });
  }

  async pickAndImportArchive(ownerWindow?: BrowserWindow | null): Promise<MineruResourceStatus> {
    if (this.active) throw new Error('mineru-resource-operation-in-progress');
    const target = resolveMineruRuntimeTarget(this.platform, this.arch, this.matrix);
    if (!target || !target.supported) {
      this.lastError = {
        code: 'platform-unsupported',
        message: `当前平台（${this.platform}/${this.arch}）暂不支持导入本地 MinerU 运行时。`,
      };
      return this.buildStatus();
    }
    const selected = await (this.deps.pickArchivePath ?? defaultPickMineruArchivePath)(ownerWindow);
    if (!selected) return this.buildStatus();
    const invalid = validateSelectedMineruArchive(selected, RUNTIME_MAX_BYTES);
    if (invalid) {
      this.lastError = invalid;
      return this.buildStatus();
    }
    return this.runOperation((operationId, signal) =>
      this.installFromVerifiedArchive(
        selected,
        operationId,
        signal,
        0,
        MINERU_ONNX_WEIGHTS_TOTAL_BYTES,
      ),
    );
  }
}
