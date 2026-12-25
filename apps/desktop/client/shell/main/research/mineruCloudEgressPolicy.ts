import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { getLogger } from '@closure/shell-core/logger';

export const MINERU_CLOUD_EGRESS_BLOCKED_REASONS = new Set([
  'showcase-sandbox-cloud-blocked',
  'adult-cloud-upload-blocked',
  'adult-cloud-upload-confirmation-required',
]);

export type MineruCloudEgressBlockReason =
  | 'showcase-sandbox-cloud-blocked'
  | 'adult-cloud-upload-blocked'
  | 'adult-cloud-upload-confirmation-required';

export type MineruCloudEgressDecision =
  | { allowed: true }
  | { allowed: false; reason: MineruCloudEgressBlockReason; fallbackToLocal: boolean };

/**
 * Extracts a stable progress fingerprint from MinerU Tasks v1 / Hosted v4 poll responses
 * so progress-aware poll loops extend gracefully while pages are advancing.
 */
export function extractPollProgressFingerprint(raw: Record<string, unknown> | undefined): string {
  if (!raw) return '';
  const data =
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : undefined;
  const files = Array.isArray(raw.files) ? raw.files : undefined;
  const firstFile =
    files?.[0] && typeof files[0] === 'object' ? (files[0] as Record<string, unknown>) : undefined;
  const extractResult = Array.isArray(data?.extract_result) ? data.extract_result : undefined;
  const firstExtract =
    extractResult?.[0] && typeof extractResult[0] === 'object'
      ? (extractResult[0] as Record<string, unknown>)
      : undefined;
  const progress =
    firstExtract?.extract_progress && typeof firstExtract.extract_progress === 'object'
      ? (firstExtract.extract_progress as Record<string, unknown>)
      : firstFile?.progress && typeof firstFile.progress === 'object'
        ? (firstFile.progress as Record<string, unknown>)
        : undefined;
  return JSON.stringify([
    raw.status ?? null,
    firstFile?.status ?? null,
    firstExtract?.state ?? null,
    progress?.extracted_pages ?? progress?.completed_pages ?? progress?.current ?? null,
    progress?.total_pages ?? progress?.total ?? null,
  ]);
}

/** Explicit warning appended when built-in OS offline OCR truncates a multi-page scanned PDF. */
export function formatOcrTruncationWarning(processedPages: number, totalPages: number): string {
  const skipped = Math.max(0, totalPages - processedPages);
  return (
    `[离线 OCR 截断提示] 仅识别第 1–${processedPages} 页（共 ${totalPages} 页），` +
    `剩余 ${skipped} 页未处理；建议在「设置 → 联网研究」启用本地 / 自建 / 在线 MinerU 解析完整文档。`
  );
}

/**
 * Determines whether a PDF target is R18 / adult-restricted using main-process single-source
 * project rating track, writing-rules profile, material ratingScope, and path/DB adult keys.
 */
export async function isPdfTargetAdultRestricted(input: {
  projectDir?: string | null;
  filePath?: string;
  materialRatingScope?: string | null;
}): Promise<boolean> {
  if (input.materialRatingScope === 'adult_only' || input.materialRatingScope === 'adult') {
    return true;
  }
  const projectDir = input.projectDir?.trim();
  if (!projectDir) return false;

  const { readWritingRulesBookProfile, resolveProjectEffectiveRatingTrack } = await import(
    '@closure/shell-core/core/showcaseExecutionPolicy'
  );
  if (readWritingRulesBookProfile(projectDir) === 'adult_native_r18') return true;
  const trackDecision = resolveProjectEffectiveRatingTrack(projectDir);
  if (trackDecision.track === 'adult_only') return true;

  if (!input.filePath) return false;
  const { collectProjectAdultMaterialRelKeys, isProjectFileAdultRestricted } = await import(
    '@closure/shell-core/core/restrictedBlockSanitizer'
  );
  const projectRoot = existsSync(projectDir)
    ? realpathSync.native(path.resolve(projectDir))
    : path.resolve(projectDir);
  const fullPath = path.isAbsolute(input.filePath)
    ? input.filePath
    : path.resolve(projectDir, input.filePath);
  const resolvedPath = existsSync(fullPath) ? realpathSync.native(fullPath) : fullPath;
  let adultKeys: Set<string> | undefined;
  return isProjectFileAdultRestricted({
    projectDir,
    projectRoot,
    fullPath,
    resolvedPath,
    getAdultMaterialKeys: () => {
      if (adultKeys) return adultKeys;
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const repo = require('@closure/storage-engine/db/projectRepository') as {
          getProject?: (id: string) => unknown;
          listProjects?: () => unknown[];
        };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const dbMod = require('@closure/storage-engine/db') as { getDb?: () => unknown };
        if (typeof repo.getProject === 'function' && typeof dbMod.getDb === 'function') {
          adultKeys = collectProjectAdultMaterialRelKeys(projectDir, projectRoot, {
            getDb: dbMod.getDb as never,
            getProject: repo.getProject as never,
            listProjects: repo.listProjects as never,
            warn: (m, msg) => getLogger().warn(m, msg),
          });
          return adultKeys;
        }
      } catch {
        /* ignore DB unavailability in isolated unit tests */
      }
      adultKeys = new Set();
      return adultKeys;
    },
  });
}

/**
 * Single-source dual-track + `00000` showcase sandbox egress guard for MinerU cloud uploads.
 */
export async function evaluateMineruCloudEgressPolicy(input: {
  mode: 'local' | 'self_hosted' | 'online';
  channel: 'auto' | 'explicit-ui';
  allowAdultCloudUpload: boolean;
  confirmAdultCloudUpload?: boolean;
  projectDir?: string | null;
  filePath?: string;
  materialRatingScope?: string | null;
}): Promise<MineruCloudEgressDecision> {
  if (input.mode !== 'online') return { allowed: true };
  if (input.projectDir?.trim()) {
    const { isShowcaseSandboxTarget } = await import(
      '@closure/shell-core/core/showcaseExecutionPolicy'
    );
    if (isShowcaseSandboxTarget({ projectDir: input.projectDir })) {
      return {
        allowed: false,
        reason: 'showcase-sandbox-cloud-blocked',
        fallbackToLocal: input.channel === 'auto',
      };
    }
  }
  const adult = await isPdfTargetAdultRestricted({
    projectDir: input.projectDir,
    filePath: input.filePath,
    materialRatingScope: input.materialRatingScope,
  });
  if (adult && input.allowAdultCloudUpload !== true) {
    if (input.channel === 'explicit-ui') {
      if (input.confirmAdultCloudUpload === true) return { allowed: true };
      return {
        allowed: false,
        reason: 'adult-cloud-upload-confirmation-required',
        fallbackToLocal: false,
      };
    }
    return {
      allowed: false,
      reason: 'adult-cloud-upload-blocked',
      fallbackToLocal: true,
    };
  }
  return { allowed: true };
}

export async function assertOnlineCloudEgress(input: {
  config: { mode: 'local' | 'self_hosted' | 'online'; online: { allowAdultCloudUpload?: boolean } };
  channel: 'auto' | 'explicit-ui';
  confirmAdultCloudUpload?: boolean;
  projectDir?: string | null;
  filePath?: string;
  materialRatingScope?: string | null;
}): Promise<string | null> {
  if (input.config.mode !== 'online') return null;
  const res = await evaluateMineruCloudEgressPolicy({
    mode: 'online',
    channel: input.channel,
    allowAdultCloudUpload: input.config.online.allowAdultCloudUpload === true,
    confirmAdultCloudUpload: input.confirmAdultCloudUpload,
    projectDir: input.projectDir,
    filePath: input.filePath,
    materialRatingScope: input.materialRatingScope,
  });
  return res.allowed ? null : res.reason;
}

export function checkAutoOnlineCloudEgress(
  config: { mode: 'local' | 'self_hosted' | 'online'; online: { allowAdultCloudUpload?: boolean } },
  projectDir?: string | null,
  filePath?: string,
): Promise<string | null> {
  return assertOnlineCloudEgress({ config, channel: 'auto', projectDir, filePath });
}

export async function throwIfExplicitOnlineCloudBlocked(
  config: { mode: 'local' | 'self_hosted' | 'online'; online: { allowAdultCloudUpload?: boolean } },
  input: {
    confirmAdultCloudUpload?: boolean;
    target: { scope: string; projectPath?: string };
  },
  filePath: string,
  materialRatingScope?: string | null,
): Promise<void> {
  const blocked = await assertOnlineCloudEgress({
    config,
    channel: 'explicit-ui',
    confirmAdultCloudUpload: input.confirmAdultCloudUpload === true,
    projectDir: input.target.scope === 'project' ? input.target.projectPath : undefined,
    filePath,
    materialRatingScope,
  });
  if (blocked) throw new Error(blocked);
}

export function resolvePdfToolTargetArg(
  toolId: string,
  args: Record<string, unknown>,
  coerceParseDoc: (raw: Record<string, unknown>) => { filePath?: string },
): string | undefined {
  if (toolId === 'parse_document') return coerceParseDoc(args).filePath;
  if (toolId === 'recall_story' && args.mode === 'materials') {
    return (
      (typeof args.path === 'string' && args.path.trim()) ||
      (typeof args.filePath === 'string' && args.filePath.trim()) ||
      undefined
    );
  }
  return undefined;
}

export interface MineruPollTracker {
  canContinue(iteration: number): boolean;
  observe(raw: Record<string, unknown> | undefined): void;
}

export function createMineruPollTracker(
  explicitMaxPolls?: number,
  maxPollWallClockMs?: number,
): MineruPollTracker {
  const deadline = Date.now() + (maxPollWallClockMs ?? 10 * 60 * 1_000);
  let lastFp = '';
  let stalled = 0;
  return {
    canContinue: (i) =>
      explicitMaxPolls !== undefined
        ? i < explicitMaxPolls
        : Date.now() < deadline && stalled < 120,
    observe(raw) {
      const fp = extractPollProgressFingerprint(raw);
      if (fp && fp !== lastFp) {
        lastFp = fp;
        stalled = 0;
      } else {
        stalled += 1;
      }
    },
  };
}
