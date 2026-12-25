import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow } from 'electron';
import {
  detectConservativeRatingScope,
  foldPathForDenyOrKey,
  type VisualAssetRecord,
  type VisualOperationProposal,
  type VisualPipelineJob,
  type VisualStylePack,
} from '@closure/shared-contracts';
import * as projectRepositoryMod from '../db/projectRepository';
import { SHOWCASE_SANDBOX_PROJECT_ID } from '../db/projectRepository';
import { findVisualAssetBySha256, getVisualAsset } from '../db/visualRegistryRepository';
import { isAuthoritativeAdultCapableProject } from '../imageStudio/visualDualTrackGuard';
import { getScopePrefs } from '../imageStudio/communityDictionaryDownloader';
import { resolveRealPathWithAncestors } from '../imageStudio/visualDiskScanAuthority';
import type { VisualPipelineService } from '../imageStudio/visualPipelineService';
import {
  assertExternalSaveDialogPath,
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertStrictlyInside,
  assertWritableSafePath,
  consumeTransientFileGrant,
  consumeTransientFileGrantForPath,
} from '../core/pathGuard';
import { assertNotDangerousExecutableFile, isSensitiveImportSource } from './projectFileIpc';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from '../core/showcaseExecutionPolicy';
import { isRestrictedAdultRelativePath } from '../core/restrictedBlockSanitizer';

export const MAX_VPACK_IMPORT_BYTES = 20 * 1024 * 1024;
const ALLOWED_VPACK_IMPORT_EXTS = new Set(['.vpack', '.json', '.xlsx']);

export function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

export function extractProjectDirFromReq(req: Record<string, unknown>): string | undefined {
  for (const candidate of [req.projectDir, req.projectPath]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

export function normalizeVisualPathKey(target: string): string {
  const folded = foldPathForDenyOrKey(path.resolve(target));
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

export function lookupRegisteredProjectDir(projectId: string | undefined): string | undefined {
  if (!projectId) return undefined;
  try {
    const getById = (
      projectRepositoryMod as { getProjectById?: (id: string) => { path?: string } | undefined }
    ).getProjectById;
    const foundPath = typeof getById === 'function' ? getById(projectId)?.path : undefined;
    if (typeof foundPath === 'string' && foundPath.trim().length > 0)
      return path.resolve(foundPath);
  } catch {
    /* Partial mock or uninitialized DB in isolated tests */
  }
  return undefined;
}

export function lookupProjectIdByDir(projectDir: string | undefined): string | undefined {
  if (!projectDir || !projectDir.trim()) return undefined;
  const resolved = path.resolve(projectDir);
  try {
    const repo = projectRepositoryMod as {
      getProject?: (p: string) => { projectId?: string; deletedAt?: string | null } | undefined;
      listProjects?: () => Array<{ projectId?: string; path?: string; deletedAt?: string | null }>;
    };
    const direct = typeof repo.getProject === 'function' ? repo.getProject(resolved) : undefined;
    if (
      direct &&
      !direct.deletedAt &&
      typeof direct.projectId === 'string' &&
      direct.projectId.trim()
    )
      return direct.projectId.trim();
    if (typeof repo.listProjects === 'function') {
      const targetKey = normalizeVisualPathKey(resolved);
      const match = repo
        .listProjects()
        .find((p) => !p.deletedAt && p.path && normalizeVisualPathKey(p.path) === targetKey);
      if (match?.projectId?.trim()) return match.projectId.trim();
    }
  } catch {
    /* Partial mock or uninitialized DB in isolated tests */
  }
  return resolveExecutionPolicy({ projectDir: resolved }).mode === 'showcase-readonly'
    ? SHOWCASE_SANDBOX_PROJECT_ID
    : undefined;
}

export function resolveValidatedExplicitProjectDir(
  req: Record<string, unknown>,
): string | undefined {
  for (const candidate of [req.projectPath, req.projectDir]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      const resolved = path.resolve(candidate);
      try {
        assertSafePath(resolved);
        return resolved;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function resolveVisualProjectDir(
  event: Electron.IpcMainInvokeEvent | undefined,
  req: Record<string, unknown>,
): string | undefined {
  const watched = resolveSenderWatchedProjectDirSafe(event);
  if (watched) return path.resolve(watched);
  const projectId =
    typeof req.projectId === 'string' && req.projectId.trim().length > 0
      ? req.projectId.trim()
      : undefined;
  return lookupRegisteredProjectDir(projectId) ?? resolveValidatedExplicitProjectDir(req);
}

export function extractVisualShowcaseTarget(raw: unknown, event?: Electron.IpcMainInvokeEvent) {
  const req = asRecord(raw);
  const pack = asRecord(req.pack);
  const request = asRecord(req.request);
  const bindUse = asRecord(req.bindUse);
  const directId = [req.projectId, pack.projectId, request.projectId, bindUse.projectId].find(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  return {
    event,
    projectId: directId,
    projectDir: req.projectDir,
    projectPath: req.projectPath,
    targetPath: request.outputDir,
  };
}

/** Unconditionally blocks a `00000` showcase window from write/billing even when spoofing another book's IDs. */
export function assertSenderNotShowcaseSandbox(
  event: Electron.IpcMainInvokeEvent | undefined,
  operation: 'write' | 'billing' = 'write',
): void {
  const watchedDir = resolveSenderWatchedProjectDirSafe(event);
  if (!watchedDir) return;
  if (operation === 'billing') assertNotShowcaseSandboxBilling({ watchedProjectDir: watchedDir });
  else assertNotShowcaseSandboxWrite({ watchedProjectDir: watchedDir });
}

export function assertNotShowcaseSandboxVisualWrite(
  raw: unknown,
  event?: Electron.IpcMainInvokeEvent,
): void {
  assertSenderNotShowcaseSandbox(event, 'write');
  assertNotShowcaseSandboxWrite(extractVisualShowcaseTarget(raw, event));
}

export function assertNotShowcaseSandboxVisualBilling(
  raw: unknown,
  event?: Electron.IpcMainInvokeEvent,
): void {
  assertSenderNotShowcaseSandbox(event, 'billing');
  assertNotShowcaseSandboxBilling(extractVisualShowcaseTarget(raw, event));
}

export interface ProjectScopeCheckInput {
  projectId?: string;
  projectDir?: string;
  errorCode: string;
  actionLabel: string;
}

export function assertSenderMatchesProjectScope(
  event: Electron.IpcMainInvokeEvent | undefined,
  input: ProjectScopeCheckInput,
): { watchedDir?: string; watchedProjectId?: string; projectId?: string; projectDir?: string } {
  const watchedRaw = resolveSenderWatchedProjectDirSafe(event);
  const watchedDir = watchedRaw ? path.resolve(watchedRaw) : undefined;
  const watchedProjectId = watchedDir ? lookupProjectIdByDir(watchedDir) : undefined;
  const explicitId = input.projectId?.trim() || undefined;
  const explicitDir = input.projectDir?.trim() ? path.resolve(input.projectDir.trim()) : undefined;
  const registeredDir = lookupRegisteredProjectDir(explicitId);

  if (watchedDir) {
    const watchedKey = normalizeVisualPathKey(watchedDir);
    if (explicitDir && normalizeVisualPathKey(explicitDir) !== watchedKey)
      throw new Error(
        `${input.errorCode}: 传入的 projectDir 与当前活动项目不一致，禁止跨项目${input.actionLabel}。`,
      );
    if (explicitId) {
      const idOk = watchedProjectId !== undefined && watchedProjectId === explicitId;
      const dirOk =
        registeredDir !== undefined && normalizeVisualPathKey(registeredDir) === watchedKey;
      if (!idOk && !dirOk)
        throw new Error(
          `${input.errorCode}: 目标项目 ${explicitId} 与当前活动项目不一致，禁止跨项目${input.actionLabel}。`,
        );
    }
    return {
      watchedDir,
      watchedProjectId,
      projectId: explicitId ?? watchedProjectId,
      projectDir: explicitDir ?? watchedDir,
    };
  }
  if (explicitDir && explicitId) {
    if (
      registeredDir &&
      normalizeVisualPathKey(registeredDir) !== normalizeVisualPathKey(explicitDir)
    )
      throw new Error(
        `${input.errorCode}: 传入的 projectDir 与项目 ${explicitId} 注册目录不一致。`,
      );
    const dirId = lookupProjectIdByDir(explicitDir);
    if (dirId && dirId !== explicitId)
      throw new Error(
        `${input.errorCode}: 传入的 projectId (${explicitId}) 与目录归属项目 (${dirId}) 不一致。`,
      );
  }
  return {
    projectId: explicitId ?? lookupProjectIdByDir(explicitDir),
    projectDir: explicitDir ?? registeredDir,
  };
}

export function resolveAuthoritativeProjectAllowAdult(
  event: Electron.IpcMainInvokeEvent | undefined,
  req: Record<string, unknown>,
  projectId: string,
): boolean {
  if (
    !projectId ||
    projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
    resolveExecutionPolicy({ event, projectId }).mode === 'showcase-readonly'
  )
    return false;
  const watched = resolveSenderWatchedProjectDirSafe(event);
  const registeredDir = lookupRegisteredProjectDir(projectId);
  const candidateDirs: string[] = [];
  if (watched) candidateDirs.push(path.resolve(watched));
  if (registeredDir && !candidateDirs.includes(registeredDir)) candidateDirs.push(registeredDir);
  if (candidateDirs.length === 0) {
    const explicitDir = resolveValidatedExplicitProjectDir(req);
    if (explicitDir) candidateDirs.push(explicitDir);
  }
  if (candidateDirs.length === 0) return false;
  const targetChapterId =
    typeof req.targetChapterId === 'string'
      ? req.targetChapterId
      : typeof req.chapterId === 'string'
        ? req.chapterId
        : undefined;
  const targetEpisodeId =
    typeof req.targetEpisodeId === 'string'
      ? req.targetEpisodeId
      : typeof req.episodeId === 'string'
        ? req.episodeId
        : undefined;
  const galleryAdult =
    !targetChapterId &&
    !targetEpisodeId &&
    (req.requestedRail === 'adult_only' || req.rail === 'adult_only');
  return candidateDirs.every(
    (dir) =>
      resolveExecutionPolicy({ projectDir: dir }).mode !== 'showcase-readonly' &&
      (galleryAdult
        ? isAuthoritativeAdultCapableProject(dir)
        : resolveProjectEffectiveRatingTrack(dir, { targetChapterId, targetEpisodeId }).allowAdult),
  );
}

export function isVisualStylePackAdultOnly(pack: VisualStylePack): boolean {
  if (pack.ratingScope === 'adult_only') return true;
  const tags = [...pack.genreTags, ...pack.novelAiConfig.eraAndMediumTags];
  const positiveTextParts = [
    pack.description,
    pack.novelAiConfig.artistString,
    pack.novelAiConfig.qualityPrefix,
    pack.naturalLanguageStyleGuide.medium,
    pack.naturalLanguageStyleGuide.lighting,
    pack.naturalLanguageStyleGuide.palette,
    pack.naturalLanguageStyleGuide.brushworkAndTexture,
    pack.naturalLanguageStyleGuide.cameraLanguage,
    ...pack.novelAiConfig.vibeEncodings.map((v) => v.name),
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  return (
    detectConservativeRatingScope({
      explicitScope: pack.ratingScope,
      name: pack.name,
      tags,
      text: positiveTextParts.length > 0 ? positiveTextParts.join('\n') : undefined,
    }) === 'adult_only'
  );
}

export function resolveAuthoritativeStylePackAllowAdult(
  event: Electron.IpcMainInvokeEvent | undefined,
  req: Record<string, unknown>,
  scope: { projectId?: string; projectDir?: string; watchedDir?: string },
  profileDir: string,
): boolean {
  if (
    resolveExecutionPolicy({
      event,
      projectId: scope.projectId,
      projectDir: scope.projectDir ?? scope.watchedDir,
      projectPath: scope.projectDir ?? scope.watchedDir,
    }).mode === 'showcase-readonly'
  ) {
    return false;
  }
  if (scope.projectId) {
    return resolveAuthoritativeProjectAllowAdult(event, req, scope.projectId);
  }
  const boundDir = scope.watchedDir ?? scope.projectDir;
  if (boundDir) {
    const resolvedDir = path.resolve(boundDir);
    try {
      assertSafePath(resolvedDir);
    } catch {
      return false;
    }
    if (resolveExecutionPolicy({ projectDir: resolvedDir }).mode === 'showcase-readonly') {
      return false;
    }
    const opts = {
      targetChapterId: typeof req.chapterId === 'string' ? req.chapterId : undefined,
      targetEpisodeId: typeof req.episodeId === 'string' ? req.episodeId : undefined,
    };
    return resolveProjectEffectiveRatingTrack(resolvedDir, opts).allowAdult;
  }
  let globalExplicitAllowAdult = false;
  try {
    globalExplicitAllowAdult = getScopePrefs({ profileDir }).includeLocalAdultRail === true;
  } catch {
    globalExplicitAllowAdult = false;
  }
  const decision = resolveProjectEffectiveRatingTrack(undefined, { globalExplicitAllowAdult });
  return decision.allowAdult && !(req.allowAdult === false);
}

export function assertVpackImportRequestAllowedForTrack(
  req: Record<string, unknown>,
  allowAdult: boolean,
  projectDir?: string,
): void {
  if (allowAdult) return;
  if (
    typeof req.ratingScope === 'string' &&
    req.ratingScope.trim().toLowerCase() === 'adult_only'
  ) {
    throw new Error(
      'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入 adult_only 风格包。',
    );
  }
  if (typeof req.filePath === 'string' && req.filePath.trim()) {
    const trimmed = req.filePath.trim();
    const resolved = path.resolve(trimmed);
    const realPath = resolveRealPathWithAncestors(resolved);
    const candidates = [trimmed, resolved, realPath];
    if (projectDir) {
      const rel = path.relative(path.resolve(projectDir), resolved);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) candidates.push(rel);
      const realRel = path.relative(resolveRealPathWithAncestors(projectDir), realPath);
      if (realRel && !realRel.startsWith('..') && !path.isAbsolute(realRel))
        candidates.push(realRel);
    }
    if (candidates.some((candidate) => isRestrictedAdultRelativePath(candidate))) {
      throw new Error(
        'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止从受限成人路径导入风格包。',
      );
    }
  }
}

export function assertImportedStylePackAllowedForTrack(
  pack: VisualStylePack,
  allowAdult: boolean,
): void {
  if (!allowAdult && isVisualStylePackAdultOnly(pack)) {
    throw new Error(
      'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入 adult_only 风格包或含成人隔离标记的风格包。',
    );
  }
}

export function assertImportedPromptCardsAllowedForTrack(
  cards: ReadonlyArray<{ category?: string; name?: string; prompt?: string }>,
  allowAdult: boolean,
  packName?: string,
  parsedRaw?: unknown,
): void {
  if (allowAdult) return;
  const rawRec = asRecord(parsedRaw);
  const rawScope =
    typeof rawRec.ratingScope === 'string'
      ? rawRec.ratingScope
      : typeof rawRec.rating_scope === 'string'
        ? rawRec.rating_scope
        : undefined;
  if (rawScope?.trim().toLowerCase() === 'adult_only') {
    throw new Error(
      'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入 adult_only 提示词卡包。',
    );
  }
  if (packName && detectConservativeRatingScope({ name: packName }) === 'adult_only') {
    throw new Error(
      'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入含成人隔离标记的提示词卡包。',
    );
  }
  for (const card of cards) {
    if (
      detectConservativeRatingScope({
        name: card.name,
        tags: card.category ? [card.category] : undefined,
        text: card.prompt,
      }) === 'adult_only'
    ) {
      throw new Error(
        'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入含成人隔离标记的提示词卡。',
      );
    }
  }
}

export function assertVisualAssetMutationAuthorized(
  event: Electron.IpcMainInvokeEvent | undefined,
  req: Record<string, unknown>,
  explicitProjectId: string,
  assetRow?: (Pick<VisualAssetRecord, 'projectId' | 'rail'> & { sha256?: string }) | null,
  explicitProjectPath?: string,
): void {
  assertSenderMatchesProjectScope(event, {
    projectId: explicitProjectId,
    projectDir: explicitProjectPath,
    errorCode: 'VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN',
    actionLabel: '修改视觉资产',
  });
  if (!assetRow) return;
  if (assetRow.projectId !== explicitProjectId)
    throw new Error(
      `VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN: 资产归属项目 ${assetRow.projectId} 与请求项目 ${explicitProjectId} 不一致。`,
    );
  const isAdultAsset =
    assetRow.rail === 'adult_only' ||
    (typeof assetRow.sha256 === 'string' &&
      assetRow.sha256.length > 0 &&
      findVisualAssetBySha256(explicitProjectId, assetRow.sha256, {
        includeDeleted: true,
        ratingScope: 'adult_only',
      }) !== null);
  if (isAdultAsset && !resolveAuthoritativeProjectAllowAdult(event, req, explicitProjectId))
    throw new Error(
      'VISUAL_ASSET_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止修改/删除/收藏/解绑 adult_only 视觉资产。',
    );
}

export function isProposalAdultOnly(
  pipeline: VisualPipelineService,
  proposal: VisualOperationProposal | null | undefined,
): boolean {
  if (!proposal) return false;
  if (pipeline.getProposalExtras(proposal.proposalId)?.ratingScope === 'adult_only') return true;
  if (proposal.sourceAssetId) {
    try {
      if (getVisualAsset(proposal.projectId, proposal.sourceAssetId)?.rail === 'adult_only')
        return true;
    } catch {
      /* no DB */
    }
  }
  return false;
}

export function isJobAdultOnly(
  pipeline: VisualPipelineService,
  job: VisualPipelineJob | null | undefined,
): boolean {
  if (!job) return false;
  if (isProposalAdultOnly(pipeline, pipeline.getProposal(job.proposalId))) return true;
  for (const assetId of job.createdAssetIds ?? []) {
    try {
      if (getVisualAsset(job.projectId, assetId)?.rail === 'adult_only') return true;
    } catch {
      /* no DB */
    }
  }
  return false;
}

export function readAuthorizedVpackFileBuffer(
  event: Electron.IpcMainInvokeEvent | undefined,
  req: Record<string, unknown>,
  rawFilePath: string,
): Buffer {
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0'))
    throw new Error('VISUAL_VPACK_INVALID_PATH: 无效的风格包文件路径。');
  const resolved = path.resolve(trimmed);
  const watchedRaw = resolveSenderWatchedProjectDirSafe(event);
  const watchedDir = watchedRaw ? path.resolve(watchedRaw) : undefined;

  assertNotDangerousExecutableFile(resolved);
  assertNotInternalProjectMetadataPath(resolved, watchedDir);
  if (isSensitiveImportSource(resolved))
    throw new Error(
      `VISUAL_VPACK_SENSITIVE_PATH_FORBIDDEN: 拒绝读取敏感路径：${path.basename(resolved)}`,
    );
  const lexicalExt = path.extname(resolved).toLowerCase();
  if (!ALLOWED_VPACK_IMPORT_EXTS.has(lexicalExt))
    throw new Error(
      `VISUAL_VPACK_EXTENSION_FORBIDDEN: 仅允许导入 .vpack / .json / .xlsx 文件（收到 "${lexicalExt || '(无)'}"）。`,
    );

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch {
    throw new Error(`VISUAL_VPACK_FILE_NOT_FOUND: 找不到风格包文件：${path.basename(resolved)}`);
  }
  if (lst.isSymbolicLink() || !lst.isFile())
    throw new Error(
      `VISUAL_VPACK_SYMLINK_OR_NON_FILE_FORBIDDEN: 拒绝读取软链接或非常规文件：${path.basename(resolved)}`,
    );
  if (lst.size > MAX_VPACK_IMPORT_BYTES)
    throw new Error(
      `VISUAL_VPACK_SIZE_LIMIT_EXCEEDED: 风格包文件超过 20 MiB 上限（${lst.size} bytes）。`,
    );

  const realPath = fs.realpathSync.native(resolved);
  assertNotDangerousExecutableFile(realPath);
  assertNotInternalProjectMetadataPath(realPath, watchedDir);
  if (isSensitiveImportSource(realPath))
    throw new Error(
      `VISUAL_VPACK_SENSITIVE_PATH_FORBIDDEN: 拒绝读取敏感真实路径：${path.basename(realPath)}`,
    );
  const realExt = path.extname(realPath).toLowerCase();
  if (!ALLOWED_VPACK_IMPORT_EXTS.has(realExt))
    throw new Error(
      `VISUAL_VPACK_EXTENSION_FORBIDDEN: 真实文件扩展名不受支持（"${realExt || '(无)'}"）。`,
    );

  const senderId = event?.sender?.id;
  const grantId =
    typeof req.grantId === 'string' && req.grantId.trim() ? req.grantId.trim() : undefined;
  let granted = false;
  if (grantId) {
    for (const purpose of ['vpack-import', 'import-file'] as const) {
      try {
        if (
          normalizeVisualPathKey(
            consumeTransientFileGrant(grantId, { senderId, purpose, expectedPath: realPath }),
          ) === normalizeVisualPathKey(realPath)
        ) {
          granted = true;
          break;
        }
      } catch {
        /* try next purpose */
      }
    }
    if (!granted)
      throw new Error(
        'VISUAL_VPACK_GRANT_INVALID: 风格包导入授权凭证无效、已过期或与目标路径不匹配。',
      );
  } else {
    granted =
      consumeTransientFileGrantForPath(realPath, { senderId, purpose: 'vpack-import' }) ||
      consumeTransientFileGrantForPath(realPath, { senderId, purpose: 'import-file' });
  }

  if (!granted) {
    if (!watchedDir)
      throw new Error(
        'VISUAL_VPACK_UNANCHORED_PATH_FORBIDDEN: 未绑定活动项目且无主进程 TransientFileGrant，禁止读取本地路径。',
      );
    assertSafePath(watchedDir);
    assertSafePath(realPath);
    assertStrictlyInside(watchedDir, resolved);
    assertStrictlyInside(fs.realpathSync.native(watchedDir), realPath);
  }
  const buf = fs.readFileSync(realPath);
  if (buf.byteLength > MAX_VPACK_IMPORT_BYTES)
    throw new Error(
      `VISUAL_VPACK_SIZE_LIMIT_EXCEEDED: 风格包文件超过 20 MiB 上限（${buf.byteLength} bytes）。`,
    );
  return buf;
}

export interface BroadcastVisualEventOptions {
  projectId?: string;
  adultOnly?: boolean;
}

function extractBroadcastScope(
  payload: unknown,
  opts?: BroadcastVisualEventOptions,
): { projectId?: string; adultOnly: boolean } {
  const rec = asRecord(payload);
  const proposal = asRecord(rec.proposal);
  const job = asRecord(rec.job);
  const rawId =
    opts?.projectId ??
    (typeof rec.projectId === 'string' ? rec.projectId : undefined) ??
    (typeof proposal.projectId === 'string' ? proposal.projectId : undefined) ??
    (typeof job.projectId === 'string' ? job.projectId : undefined);
  const projectId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : undefined;
  const adultOnly =
    opts?.adultOnly === true ||
    rec.ratingScope === 'adult_only' ||
    rec.rail === 'adult_only' ||
    proposal.ratingScope === 'adult_only' ||
    proposal.rail === 'adult_only' ||
    job.ratingScope === 'adult_only' ||
    job.rail === 'adult_only';
  return { projectId, adultOnly };
}

export function broadcastVisualEvent(
  channel: string,
  payload: unknown,
  opts?: BroadcastVisualEventOptions,
): void {
  if (!BrowserWindow || typeof BrowserWindow.getAllWindows !== 'function') return;
  let windows: BrowserWindow[];
  try {
    windows = BrowserWindow.getAllWindows();
  } catch {
    return;
  }
  const { projectId, adultOnly } = extractBroadcastScope(payload, opts);
  const targetRegisteredDir = lookupRegisteredProjectDir(projectId);

  for (const win of windows) {
    try {
      if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) continue;
      const wc = win.webContents;
      if (!wc || typeof wc.isDestroyed !== 'function' || wc.isDestroyed()) continue;
      if (projectId || adultOnly) {
        const winWatchedRaw = resolveSenderWatchedProjectDirSafe(wc.id);
        if (!winWatchedRaw) continue;
        const winWatchedDir = path.resolve(winWatchedRaw);
        if (projectId) {
          const idMatch = lookupProjectIdByDir(winWatchedDir) === projectId;
          const dirMatch =
            targetRegisteredDir !== undefined &&
            normalizeVisualPathKey(targetRegisteredDir) === normalizeVisualPathKey(winWatchedDir);
          if (!idMatch && !dirMatch) continue;
        }
        if (adultOnly) {
          if (
            projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
            resolveExecutionPolicy({ projectDir: winWatchedDir, projectId }).mode ===
              'showcase-readonly'
          )
            continue;
          if (!isAuthoritativeAdultCapableProject(winWatchedDir)) continue;
          if (
            targetRegisteredDir &&
            normalizeVisualPathKey(targetRegisteredDir) !== normalizeVisualPathKey(winWatchedDir) &&
            !isAuthoritativeAdultCapableProject(targetRegisteredDir)
          )
            continue;
        }
      }
      wc.send(channel, payload);
    } catch {
      /* Best-effort per-window push */
    }
  }
}

const FORBIDDEN_COVER_DIR_SEGMENTS = new Set(['.git', '.closure', '.orison', 'settings']);
const FORBIDDEN_COVER_FILENAMES = new Set(['project.yaml']);

function foldCoverPathSegment(segment: string): string {
  return segment
    .trim()
    .toLowerCase()
    .replace(/[. ]+$/u, '');
}

function assertNoForbiddenCoverPathParts(candidatePath: string, label = '封面'): void {
  const normalized = path.resolve(candidatePath);
  const basename = foldCoverPathSegment(path.basename(normalized));
  if (FORBIDDEN_COVER_FILENAMES.has(basename)) {
    throw new Error(`禁止将${label}覆盖写入项目核心文件：${basename}`);
  }
  for (const seg of normalized.split(/[\\/]+/).filter(Boolean)) {
    if (FORBIDDEN_COVER_DIR_SEGMENTS.has(foldCoverPathSegment(seg))) {
      throw new Error(`禁止将${label}写入受保护内部目录（${seg}）`);
    }
  }
}

function isPathWithinDir(baseDir: string, targetPath: string): boolean {
  const realBase = resolveRealPathWithAncestors(baseDir);
  const realTarget = resolveRealPathWithAncestors(targetPath);
  const rel = path.relative(realBase, realTarget);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertNotInsideOtherRegisteredVisualProject(
  resolvedTarget: string,
  realTarget: string,
  allowedProjectDirs: readonly string[],
  label: string,
): void {
  const allowedKeys = new Set<string>();
  for (const dir of allowedProjectDirs) {
    if (!dir || !dir.trim()) continue;
    allowedKeys.add(normalizeVisualPathKey(dir));
    allowedKeys.add(normalizeVisualPathKey(resolveRealPathWithAncestors(dir)));
  }
  let projects: Array<{ path?: string; deletedAt?: string | null }> = [];
  try {
    const listProjects = (
      projectRepositoryMod as {
        listProjects?: () => Array<{ path?: string; deletedAt?: string | null }>;
      }
    ).listProjects;
    if (typeof listProjects === 'function') projects = listProjects();
  } catch {
    return;
  }
  for (const proj of projects) {
    if (proj.deletedAt || !proj.path || !proj.path.trim()) continue;
    const projLexKey = normalizeVisualPathKey(proj.path);
    const projReal = resolveRealPathWithAncestors(proj.path);
    const projRealKey = normalizeVisualPathKey(projReal);
    if (allowedKeys.has(projLexKey) || allowedKeys.has(projRealKey)) continue;
    const relLex = path.relative(path.resolve(proj.path), resolvedTarget);
    const inLex = relLex === '' || (!relLex.startsWith('..') && !path.isAbsolute(relLex));
    const relReal = path.relative(projReal, realTarget);
    const inReal = relReal === '' || (!relReal.startsWith('..') && !path.isAbsolute(relReal));
    if (inLex || inReal) {
      throw new Error(`VISUAL_COVER_CROSS_PROJECT_FORBIDDEN: 禁止将${label}导出写入其他项目目录。`);
    }
  }
}

export interface CoverCustomOutputPathOptions {
  allowedExtensions?: readonly string[];
  label?: string;
  event?: Electron.IpcMainInvokeEvent;
  grantId?: string;
  inheritedExternalGrant?: boolean;
}

export function assertSafeCoverCustomOutputPath(
  rawOutputPath: string,
  projectPath: string,
  options: CoverCustomOutputPathOptions = {},
): { targetOutputPath: string; insideProject: boolean; grantedExternal: boolean } {
  const allowedExtensions = options.allowedExtensions ?? ['.png'];
  const label = options.label ?? '封面';
  const trimmed = rawOutputPath.trim();
  if (!trimmed || trimmed.includes('\0')) throw new Error(`${label}导出路径无效。`);
  const allowed = new Set(allowedExtensions.map((e) => e.toLowerCase()));
  const extDesc = [...allowed].join(' / ');
  const resolved = path.resolve(trimmed);
  if (!allowed.has(path.extname(resolved).toLowerCase())) {
    throw new Error(`${label}导出路径必须使用 ${extDesc} 扩展名。`);
  }
  const realTarget = resolveRealPathWithAncestors(resolved);
  if (!allowed.has(path.extname(realTarget).toLowerCase())) {
    throw new Error(`${label}导出真实目标路径必须使用 ${extDesc} 扩展名。`);
  }

  assertNotDangerousExecutableFile(resolved);
  assertNotDangerousExecutableFile(realTarget);
  assertNotInternalProjectMetadataPath(resolved, projectPath || undefined);
  assertNotInternalProjectMetadataPath(realTarget, projectPath || undefined);
  assertNoForbiddenCoverPathParts(resolved, label);
  assertNoForbiddenCoverPathParts(realTarget, label);

  const watchedRaw = resolveSenderWatchedProjectDirSafe(options.event);
  const watchedDir = watchedRaw ? path.resolve(watchedRaw) : '';
  const insideProject = Boolean(projectPath && isPathWithinDir(projectPath, realTarget));
  const insideWatched = Boolean(watchedDir && isPathWithinDir(watchedDir, realTarget));

  assertNotInsideOtherRegisteredVisualProject(
    resolved,
    realTarget,
    [projectPath, watchedDir].filter(Boolean),
    label,
  );
  assertNotShowcaseSandboxWrite({ targetPath: realTarget, event: options.event });

  if (insideProject) {
    assertWritableSafePath(resolved);
    assertWritableSafePath(realTarget);
    return { targetOutputPath: resolved, insideProject: true, grantedExternal: false };
  }

  assertExternalSaveDialogPath(resolved, { allowedExtensions });
  let grantedExternal = options.inheritedExternalGrant === true;
  if (!grantedExternal) {
    const senderId = options.event?.sender?.id;
    const grantId =
      typeof options.grantId === 'string' && options.grantId.trim()
        ? options.grantId.trim()
        : undefined;
    const purposes = ['cover-export', 'poster-export'] as const;
    if (grantId) {
      for (const purpose of purposes) {
        try {
          if (
            normalizeVisualPathKey(
              consumeTransientFileGrant(grantId, { senderId, purpose, expectedPath: realTarget }),
            ) === normalizeVisualPathKey(realTarget)
          ) {
            grantedExternal = true;
            break;
          }
        } catch {
          /* try next purpose */
        }
      }
      if (!grantedExternal) {
        throw new Error(
          `VISUAL_COVER_EXTERNAL_OUTPUT_UNGRANTED: ${label}外部导出授权凭证无效、已过期或与目标路径不匹配。`,
        );
      }
    } else {
      grantedExternal = purposes.some((purpose) =>
        consumeTransientFileGrantForPath(realTarget, { senderId, purpose }),
      );
    }
  }
  if (!grantedExternal) {
    if (watchedDir && !insideWatched) {
      throw new Error(
        `VISUAL_COVER_EXTERNAL_OUTPUT_UNGRANTED: 禁止在未获保存授权时将${label}导出写入当前活动项目目录之外。`,
      );
    }
    if (projectPath) {
      throw new Error(
        `VISUAL_COVER_EXTERNAL_OUTPUT_UNGRANTED: 禁止在未获保存授权时将${label}导出写入目标项目目录之外。`,
      );
    }
    assertWritableSafePath(resolved);
    assertWritableSafePath(realTarget);
  }
  return { targetOutputPath: resolved, insideProject: false, grantedExternal };
}
