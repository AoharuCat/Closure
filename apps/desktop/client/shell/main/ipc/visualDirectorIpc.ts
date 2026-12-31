/** Unified Visual Studio IPC Registration (`visualDirectorIpc.ts`). */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  existsAsync,
  readBufferOrNullAsync,
  statOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { app, dialog, shell } from 'electron';
import { expandLinuxCaseInsensitiveFilters } from '@closure/shell-core/ipc/linuxDialogFilters';
import { showOpenDialogForEvent } from '../platform/macosDialog';
import { z } from 'zod';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_OPUS_FREE_SPEC,
  PERSONAL_CODEX_SUPPORTED_EXTENSIONS,
  communityDictionaryPackIdSchema,
  coverRenderCompositeInputSchema,
  mediaUseSchema,
  optionalLocalVisualToolIdSchema,
  visualAssetDeleteInputSchema,
  visualAssetFavoriteInputSchema,
  visualAssetSaveSpoilerInputSchema,
  visualCadencePresetSchema,
  visualDirectorPolicySchema,
  visualOperationResumeInputSchema,
  visualPosterExportSpecSchema,
  visualPublishPipelineRequestSchema,
  visualStylePackSchema,
  type CanonicalVisualIR,
  type CommunityDictionaryInstallRequest,
  type CommunityDictionaryPackId,
  type CoverLayoutSpec,
  type CoverPlatformPreset,
  type CoverRenderCompositeResult,
  type OptionalLocalVisualToolId,
  type PersonalCodexImportRequest,
  type PromptCardCrossoverRequest,
  type VisualAssetDeleteResult,
  type VisualAssetFavoriteResult,
  type VisualAssetRecord,
  type VisualAssetSaveSpoilerResult,
  type VisualCadencePreset,
  type VisualContentRail,
  type VisualDirectorPolicy,
  type VisualProductionPlan,
  type VisualStylePack,
} from '@closure/shared-contracts';
import { extractNovelAiStealthPng, parsePngTextChunks } from '@closure/shared-contracts/server';
import {
  VISUAL_STUDIO_EVENT_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  buildCharacterGraphPosterMetadata,
  type PolymorphicAvatarResolution,
} from '../characterGraph/avatars';
import {
  buildExportVisualPreflightReport,
  buildManuscriptVisualExport,
  type BuildExportVisualPreflightInput,
  type BuildManuscriptVisualExportInput,
} from '@closure/media-research/fs/manuscriptExportVisuals';
import { registerSelfWrite } from '../fs/projectWatcher';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { getDb } from '@closure/storage-engine/db';
import {
  bindVisualAssetUse,
  findVisualAssetBySha256,
  getVisualAsset,
  getVisualDerivationTree,
  hardDeleteVisualAsset,
  listBacklinksForAsset,
  listVisualAssets,
  migrateLegacyProjectVisualAssets,
  recordVisualDerivation,
  softDeleteVisualAsset,
  unbindVisualAssetUse,
  upsertVisualAsset,
  type BindVisualAssetUseInput,
  type ListVisualAssetsOptions,
  type UpsertVisualAssetInput,
} from '@closure/storage-engine/db/visualRegistryRepository';
import {
  authorizeCommunityPackLocalArchive,
  getScopePrefs,
  installCommunityPack,
  listCommunityPacks,
  removeCommunityPack,
  setScopePrefs,
} from '@closure/media-research/imageStudio/communityDictionaryDownloader';
import {
  compileHybridVisualPrompt,
  evaluateOpusZeroAnlas,
  groundSingleToken,
  type HybridCompilerOptions,
} from '@closure/media-research/imageStudio/hybridPromptCompiler';
import {
  authorizeLocalCodexPath,
  importLocalCodex,
  isInsideOtherRegisteredProject,
  listCodexSources,
  removeCodexSource,
  toggleCodexSource,
} from '@closure/media-research/imageStudio/personalCodexImporter';
import {
  evolvePromptCardGeneration,
  exportPromptCardPackJson,
  exportPromptCardsToXlsxBuffer,
  importPromptCardPackJson,
  parsePromptCardsFromXlsxBuffer,
  type PromptCardItem,
} from '@closure/media-research/imageStudio/promptCardEngine';
import {
  VisualDictionaryService,
  type VisualDictionaryQueryScope,
} from '@closure/media-research/imageStudio/visualDictionaryService';
import {
  proposeCoverCompositionSchemes,
  VisualDirectorEngine,
  type VisualDirectorAssessmentInput,
} from '@closure/media-research/imageStudio/visualDirectorEngine';
import {
  configureSharedVisualPipelineService,
  createControlledVisualPipelineExecutor,
  OptionalLocalVisualToolManager,
  readAutoMosaicsExternalHookConfig,
  type ApproveAndRunVisualOperationInput,
  type VisualPipelineAnlasReader,
  type VisualPipelineControlAction,
  type VisualPipelineItemExecutor,
  VisualPipelineService,
} from '@closure/media-research/imageStudio/visualPipelineService';
import {
  buildVisualPosterPackMetadata,
  runVisualPublishPipeline,
  type RunVisualPublishPipelineDependencies,
} from '@closure/media-research/imageStudio/visualPublishService';
import {
  createLocalVisualUpscalerRunner,
  deriveCoverCleanBaseOutputPath,
  extractCoverLayoutOverrides,
  isValidPngBuffer,
  persistProjectCoverImageUnderLock,
  renderCoverCompositeViaOffscreenWindow,
  renderVisualPosterImageBuffer,
  type CoverCompositeRenderRequest,
  type RenderCoverCompositePngFn,
} from '../imageStudio/visualCoverAndPosterRenderer';
export type {
  CoverCompositeRenderRequest,
  RenderCoverCompositePngFn,
} from '../imageStudio/visualCoverAndPosterRenderer';
import { assertVisualProviderEngineImplementedIn050 } from '@closure/media-research/imageStudio/visualPipelineExecutionHelpers';
import {
  applyLockedStylePackToCanonicalIr,
  applyLockedStylePackToRawPrompt,
  resolveLockedVisualStylePack,
} from '@closure/media-research/imageStudio/lockedStylePackHelper';
import { resolveVisualAssetMetadata } from '@closure/media-research/imageStudio/visualEvolutionAndToolsService';
import {
  assertValidProjectAssetRelativePath,
  buildCharacterGraphPosterRenderSlots,
  enforceAuthoritativeExportVisualBindings,
  loadProjectVisualPathAuthorityMap,
  resolveAuthoritativeManuscriptExportContext,
  resolveRealPathWithAncestors,
  sanitizePosterExportInputs,
} from '@closure/media-research/imageStudio/visualDiskScanAuthority';
import {
  attachVisualSessionCacheHooks,
  createOncePerSessionVisualMigrationGate,
  mergeUnregisteredDiskVisualsAsync,
} from './visualDiskScanAsync';
import { SHOWCASE_SANDBOX_PROJECT_ID } from '@closure/storage-engine/db/projectRepository';
import {
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertStrictlyInside,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotDangerousExecutableFile,
  isSensitiveImportSource,
  type PickedImportFile,
} from './projectFileIpc';
import { registerProjectLifecycleTeardownHook } from './projectLifecycle';
import { createDomainActionRegistrar } from '../security/domainAction';
import { registerVisualPublishToolPickIpc } from './visualPublishToolPickIpc';
import {
  assertVisualUseBindingAllowed,
  checkProposalAdultRestriction,
  resolveVisualScopeAdultEnabled,
} from '@closure/media-research/imageStudio/visualDualTrackGuard';
import { registerVisualStudioEvolutionIpc } from '../imageStudio/visualStudioEvolutionIpc';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  MAX_VPACK_IMPORT_BYTES,
  asRecord,
  assertImportedPromptCardsAllowedForTrack,
  assertImportedStylePackAllowedForTrack,
  assertVpackImportRequestAllowedForTrack,
  assertNotShowcaseSandboxVisualBilling,
  assertNotShowcaseSandboxVisualWrite,
  assertSafeCoverCustomOutputPath,
  assertSenderMatchesProjectScope,
  assertVisualAssetMutationAuthorized,
  broadcastVisualEvent,
  extractProjectDirFromReq,
  extractVisualShowcaseTarget,
  isJobAdultOnly,
  isProposalAdultOnly,
  lookupRegisteredProjectDir,
  readAuthorizedVpackFileBuffer,
  resolveAuthoritativeProjectAllowAdult,
  resolveAuthoritativeStylePackAllowAdult,
  resolveVisualProjectDir,
} from './visualDirectorAuthHelpers';
import {
  isVisualStylePackAdultOnly,
  lookupProjectIdByDir,
  normalizeVisualPathKey,
} from '@closure/media-research/imageStudio/visualDualTrackGuard';
import { resolveDirectorPlanView } from './showcaseVisualDirectorSeed';
const MAX_PNG_TEXT_INFLATE_BYTES = 4 * 1024 * 1024;
const ALLOWED_COMMUNITY_PACK_PICK_EXTS = new Set(['.csv', '.json', '.zip', '.txt']);
const ALLOWED_CODEX_PICK_EXTS = new Set<string>(PERSONAL_CODEX_SUPPORTED_EXTENSIONS);
const MAX_CODEX_PICK_BATCH = 256;
function validatePickedLocalImportDirectory(
  picked: string,
  label: string,
  allowedProjectDir?: string,
): string {
  const resolved = path.resolve(picked);
  if (isSensitiveImportSource(resolved))
    throw new Error(`Refused to grant sensitive path for ${label}: ${path.basename(resolved)}`);
  assertNotInternalProjectMetadataPath(resolved, allowedProjectDir);
  if (isInsideOtherRegisteredProject(resolved, allowedProjectDir))
    throw new Error(`Refused to grant cross-project path for ${label}: ${path.basename(resolved)}`);
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isDirectory())
    throw new Error(`${label} must be a regular non-symlink directory: ${path.basename(resolved)}`);
  const real = fs.realpathSync.native(resolved);
  if (isSensitiveImportSource(real))
    throw new Error(`Refused to grant sensitive path for ${label}: ${path.basename(real)}`);
  assertNotInternalProjectMetadataPath(real, allowedProjectDir);
  if (isInsideOtherRegisteredProject(real, allowedProjectDir))
    throw new Error(`Refused to grant cross-project path for ${label}: ${path.basename(real)}`);
  return real;
}

function validatePickedLocalImportFile(
  picked: string,
  allowedExts: ReadonlySet<string>,
  label: string,
  allowedProjectDir?: string,
): string {
  assertNotDangerousExecutableFile(picked);
  const resolved = path.resolve(picked);
  if (isSensitiveImportSource(resolved))
    throw new Error(`Refused to grant sensitive path for ${label}: ${path.basename(resolved)}`);
  assertNotInternalProjectMetadataPath(resolved, allowedProjectDir);
  if (isInsideOtherRegisteredProject(resolved, allowedProjectDir))
    throw new Error(`Refused to grant cross-project path for ${label}: ${path.basename(resolved)}`);
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile())
    throw new Error(`${label} must be a regular non-symlink file: ${path.basename(resolved)}`);
  const real = fs.realpathSync.native(resolved);
  assertNotDangerousExecutableFile(real);
  if (isSensitiveImportSource(real))
    throw new Error(`Refused to grant sensitive path for ${label}: ${path.basename(real)}`);
  assertNotInternalProjectMetadataPath(real, allowedProjectDir);
  if (isInsideOtherRegisteredProject(real, allowedProjectDir))
    throw new Error(`Refused to grant cross-project path for ${label}: ${path.basename(real)}`);
  const ext = path.extname(real).toLowerCase();
  if (!allowedExts.has(ext)) throw new Error(`Unsupported ${label} extension "${ext || '(none)'}"`);
  return real;
}

function resolveAuthoritativeVisualScope(
  event: Electron.IpcMainInvokeEvent | undefined,
  req: Record<string, unknown>,
  profileDir: string,
): VisualDictionaryQueryScope | undefined {
  const rawScope = req.scope as VisualDictionaryQueryScope | undefined;
  const projectDir = resolveVisualProjectDir(event, req);
  const hasExplicitProjectId = typeof req.projectId === 'string' && req.projectId.trim().length > 0;
  if (projectDir || hasExplicitProjectId) {
    return {
      ...(rawScope ?? {}),
      projectAdultRailEnabled: resolveVisualScopeAdultEnabled(projectDir, req),
    };
  }
  const prefs = getScopePrefs({ profileDir });
  return {
    ...(rawScope ?? {}),
    projectAdultRailEnabled:
      prefs.includeLocalAdultRail === true && rawScope?.projectAdultRailEnabled === true,
  };
}

function resolveAuthoritativeCodexAllowAdult(
  event: Electron.IpcMainInvokeEvent | undefined,
  req: Record<string, unknown>,
  profileDir: string,
): boolean {
  const projectDir = resolveVisualProjectDir(event, req);
  const explicitProjectId =
    typeof req.projectId === 'string' && req.projectId.trim().length > 0
      ? req.projectId.trim()
      : undefined;
  if (
    resolveExecutionPolicy({
      event,
      projectId: explicitProjectId,
      projectDir,
      projectPath: projectDir,
    }).mode === 'showcase-readonly'
  )
    return false;
  const scope = resolveAuthoritativeVisualScope(event, req, profileDir);
  if (projectDir || explicitProjectId) return scope?.projectAdultRailEnabled === true;
  const rawScope = req.scope as VisualDictionaryQueryScope | undefined;
  if (rawScope && rawScope.projectAdultRailEnabled === false) return false;
  return getScopePrefs({ profileDir }).includeLocalAdultRail === true;
}

export interface VisualExportHandlerHooks {
  preflight?: (input: unknown) => Promise<unknown> | unknown;
  buildBundle?: (input: unknown) => Promise<unknown> | unknown;
}

export interface RegisterVisualDirectorIpcOptions {
  profileDir?: string;
  builtinDictionaryDbPath?: string;
  pipelineService?: VisualPipelineService;
  exportHandlers?: VisualExportHandlerHooks;
  executeVisualPipelineItem?: VisualPipelineItemExecutor | null;
  readAnlasBalance?: VisualPipelineAnlasReader;
  showOpenDialog?: (options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>;
  renderCoverCompositePng?: RenderCoverCompositePngFn;
  runUpscaler?: RunVisualPublishPipelineDependencies['runUpscaler'];
  renderPosterImage?: typeof renderVisualPosterImageBuffer;
  platform?: NodeJS.Platform;
}

let customVisualExportHandlers: VisualExportHandlerHooks = {};

/**
 * Allows static wiring of manuscript visual export preflight & bundle builders
 * without introducing dynamic `await import()`.
 */
export function setVisualExportHandlers(hooks: VisualExportHandlerHooks): void {
  customVisualExportHandlers = { ...customVisualExportHandlers, ...hooks };
}

function resolveProfileDirSafe(override?: string): string {
  if (override && override.trim().length > 0) return path.resolve(override);
  try {
    if (app && typeof app.getPath === 'function') {
      const userData = app.getPath('userData');
      if (userData && userData.trim().length > 0) return path.resolve(userData);
    }
  } catch {
    // Electron app may be mocked/uninitialized in isolated tests.
  }
  const envProfile = process.env.CLOSURE_PRIVATE_PROFILE || process.env.ORISON_PRIVATE_PROFILE;
  if (envProfile && envProfile.trim().length > 0) {
    return path.resolve(envProfile);
  }
  return path.join(os.tmpdir(), 'closure-visual-profile');
}

function readStylePacksFile(filePath: string): VisualStylePack[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    const out: VisualStylePack[] = [];
    for (const item of raw) {
      const parsed = visualStylePackSchema.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  } catch {
    return [];
  }
}

function resolveStylePackStorePath(
  profileDir: string,
  projectDir?: string,
  mode: 'read' | 'write' = 'read',
): string {
  if (projectDir && projectDir.trim().length > 0) {
    const safeProjectDir = path.resolve(projectDir);
    if (mode === 'write') {
      assertWritableSafePath(safeProjectDir);
    } else {
      assertSafePath(safeProjectDir);
    }
    const target = path.join(safeProjectDir, 'assets', 'images', 'visual-style-packs.json');
    assertWithinProject(safeProjectDir, target);
    if (mode === 'write') {
      assertWritableSafePath(target);
    }
    return target;
  }
  return path.join(profileDir, 'visual-style-packs.json');
}

async function extractImageMetadataFromPayload(
  payload: Record<string, unknown>,
  event?: Electron.IpcMainInvokeEvent,
) {
  const watchedDir = resolveSenderWatchedProjectDirSafe(event);
  const explicitDirRaw =
    typeof payload.projectPath === 'string' && payload.projectPath.trim().length > 0
      ? payload.projectPath.trim()
      : typeof payload.projectDir === 'string' && payload.projectDir.trim().length > 0
        ? payload.projectDir.trim()
        : undefined;
  const explicitProjectId =
    typeof payload.projectId === 'string' && payload.projectId.trim().length > 0
      ? payload.projectId.trim()
      : undefined;

  let anchoredDir: string | undefined;
  if (watchedDir) {
    const resolvedWatched = path.resolve(watchedDir);
    if (
      explicitDirRaw &&
      normalizeVisualPathKey(explicitDirRaw) !== normalizeVisualPathKey(resolvedWatched)
    ) {
      throw new Error(
        'VISUAL_METADATA_CROSS_PROJECT_FORBIDDEN: 传入的 projectDir 与当前活动项目不一致，禁止跨项目提取图片元数据。',
      );
    }
    if (explicitProjectId) {
      const watchedId = lookupProjectIdByDir(resolvedWatched);
      const regDir = lookupRegisteredProjectDir(explicitProjectId);
      const idOk = watchedId !== undefined && watchedId === explicitProjectId;
      const dirOk =
        regDir !== undefined &&
        normalizeVisualPathKey(regDir) === normalizeVisualPathKey(resolvedWatched);
      if (!idOk && !dirOk) {
        throw new Error(
          'VISUAL_METADATA_CROSS_PROJECT_FORBIDDEN: 传入的 projectId 与当前活动项目不一致，禁止跨项目提取图片元数据。',
        );
      }
    }
    anchoredDir = resolvedWatched;
  } else if (explicitDirRaw) {
    const resolvedExplicit = path.resolve(explicitDirRaw);
    const regDir = lookupRegisteredProjectDir(explicitProjectId);
    if (regDir && normalizeVisualPathKey(regDir) !== normalizeVisualPathKey(resolvedExplicit)) {
      throw new Error(
        'VISUAL_METADATA_CROSS_PROJECT_FORBIDDEN: 传入的 projectDir 与 projectId 指向不同项目。',
      );
    }
    anchoredDir = resolvedExplicit;
  } else if (explicitProjectId) {
    anchoredDir = lookupRegisteredProjectDir(explicitProjectId);
  }

  const resolvedProjectId = explicitProjectId ?? lookupProjectIdByDir(anchoredDir);
  const resolveAllowAdultForAnchored = (): boolean => {
    if (!anchoredDir) return false;
    if (resolvedProjectId) {
      return resolveAuthoritativeProjectAllowAdult(
        event,
        { ...payload, projectDir: anchoredDir },
        resolvedProjectId,
      );
    }
    return (
      resolveExecutionPolicy({ event, projectDir: anchoredDir }).mode !== 'showcase-readonly' &&
      resolveProjectEffectiveRatingTrack(anchoredDir).allowAdult
    );
  };

  let bytes: Buffer;
  if (typeof payload.bytesBase64 === 'string' && payload.bytesBase64.length > 0) {
    bytes = Buffer.from(payload.bytesBase64, 'base64');
    if (anchoredDir && resolvedProjectId && !resolveAllowAdultForAnchored()) {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (
        findVisualAssetBySha256(resolvedProjectId, sha256, {
          includeDeleted: true,
          ratingScope: 'adult_only',
        })
      ) {
        throw new Error(
          'VISUAL_METADATA_ADULT_RAIL_FORBIDDEN: 当前项目未授权成人轨，禁止提取 adult_only 视觉资产元数据。',
        );
      }
    }
  } else if (typeof payload.filePath === 'string' && payload.filePath.trim().length > 0) {
    if (!anchoredDir) {
      throw new Error(
        'VISUAL_METADATA_PROJECT_REQUIRED: 提取本地图片元数据必须绑定当前活动项目目录（projectDir），拒绝未锚定路径读取。',
      );
    }
    const resolved = path.resolve(payload.filePath);
    assertSafePath(anchoredDir);
    assertSafePath(resolved);
    assertStrictlyInside(anchoredDir, resolved);
    assertNotInternalProjectMetadataPath(resolved, anchoredDir);
    const st = await statOrNullAsync(resolved);
    if (!st || !st.isFile()) throw new Error(`Image file not found: ${payload.filePath}`);
    const readBuf = await readBufferOrNullAsync(resolved);
    if (!readBuf) throw new Error(`Image file not found: ${payload.filePath}`);
    bytes = readBuf;
    if (resolvedProjectId && !resolveAllowAdultForAnchored()) {
      const { byRelPath } = loadProjectVisualPathAuthorityMap(resolvedProjectId);
      const lexicalRel = path.relative(anchoredDir, resolved).replace(/\\/g, '/').toLowerCase();
      const realRel = path
        .relative(resolveRealPathWithAncestors(anchoredDir), resolveRealPathWithAncestors(resolved))
        .replace(/\\/g, '/')
        .toLowerCase();
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (
        byRelPath.get(lexicalRel)?.rail === 'adult_only' ||
        byRelPath.get(realRel)?.rail === 'adult_only' ||
        findVisualAssetBySha256(resolvedProjectId, sha256, {
          includeDeleted: true,
          ratingScope: 'adult_only',
        }) !== null
      ) {
        throw new Error(
          'VISUAL_METADATA_ADULT_RAIL_FORBIDDEN: 当前项目未授权成人轨，禁止提取 adult_only 视觉资产元数据。',
        );
      }
    }
  } else {
    throw new Error('assetExtractMetadata requires either filePath or bytesBase64');
  }

  const decodeOpts = {
    inflateSync: (buf: Uint8Array) =>
      new Uint8Array(zlib.inflateSync(buf, { maxOutputLength: MAX_PNG_TEXT_INFLATE_BYTES })),
    gunzipSync: (buf: Uint8Array) =>
      new Uint8Array(zlib.gunzipSync(buf, { maxOutputLength: MAX_PNG_TEXT_INFLATE_BYTES })),
  };
  const pngText = parsePngTextChunks(bytes, decodeOpts);

  let stealth: ReturnType<typeof extractNovelAiStealthPng> | null = null;
  if (
    payload.rgbaBase64 &&
    typeof payload.rgbaBase64 === 'string' &&
    typeof payload.width === 'number' &&
    typeof payload.height === 'number'
  ) {
    const rgba = Buffer.from(payload.rgbaBase64, 'base64');
    stealth = extractNovelAiStealthPng(rgba, payload.width, payload.height, decodeOpts);
  }

  const normalized = stealth?.normalized ?? pngText.normalized ?? null;
  return {
    isPng: pngText.isPng,
    width: pngText.width ?? normalized?.width ?? null,
    height: pngText.height ?? normalized?.height ?? null,
    chunks: pngText.chunks,
    fields: pngText.fields,
    normalized,
    stealth: stealth ?? { found: false },
  };
}

interface VisualAssetExtraMeta {
  favorite?: boolean;
  spoilerStageLabel?: string;
  spoilerPublicDisguiseOnly?: boolean;
}

function parseAssetExtraMeta(rawJson: unknown): VisualAssetExtraMeta {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return {};
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return {
      ...(typeof parsed.favorite === 'boolean' ? { favorite: parsed.favorite } : {}),
      ...(typeof parsed.spoilerStageLabel === 'string'
        ? { spoilerStageLabel: parsed.spoilerStageLabel }
        : {}),
      ...(typeof parsed.spoilerPublicDisguiseOnly === 'boolean'
        ? { spoilerPublicDisguiseOnly: parsed.spoilerPublicDisguiseOnly }
        : {}),
    };
  } catch {
    return {};
  }
}

function readVisualAssetExtraMetaMap(projectId: string): Map<string, VisualAssetExtraMeta> {
  const map = new Map<string, VisualAssetExtraMeta>();
  try {
    const db = getDb();
    const rows = db
      .prepare('SELECT asset_id, metadata_json FROM closure_visual_assets WHERE project_id = ?')
      .all(projectId) as Array<{ asset_id: string; metadata_json: string | null }>;
    for (const row of rows) {
      if (row.metadata_json) {
        map.set(String(row.asset_id), parseAssetExtraMeta(row.metadata_json));
      }
    }
  } catch {
    // Graceful fallback in isolated tests without SQLite visual table
  }
  return map;
}

function readVisualAssetRawMetadataJson(
  projectId: string,
  assetId: string,
): Record<string, unknown> {
  try {
    const db = getDb();
    const row = db
      .prepare(
        'SELECT metadata_json FROM closure_visual_assets WHERE project_id = ? AND asset_id = ? LIMIT 1',
      )
      .get(projectId, assetId) as { metadata_json: string | null } | undefined;
    if (row?.metadata_json) {
      const parsed = JSON.parse(row.metadata_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    }
  } catch {
    // Fallback to empty object
  }
  return {};
}

function hydrateVisualAssetWithExtra(
  asset: VisualAssetRecord,
  extra?: VisualAssetExtraMeta,
): VisualAssetRecord {
  if (!extra) return asset;
  return {
    ...asset,
    ...(extra.favorite !== undefined ? { favorite: extra.favorite } : {}),
    ...(extra.spoilerStageLabel !== undefined
      ? { spoilerStageLabel: extra.spoilerStageLabel }
      : {}),
    ...(extra.spoilerPublicDisguiseOnly !== undefined
      ? { spoilerPublicDisguiseOnly: extra.spoilerPublicDisguiseOnly }
      : {}),
  };
}

interface ExploreRoundRecord {
  roundId: string;
  projectId: string;
  generationIndex: number;
  seed: number;
  candidates: ReturnType<typeof evolvePromptCardGeneration>['candidates'];
  reviews: Record<
    string,
    { decision: 'keep' | 'discard' | 'favorite'; rating?: number; note?: string }
  >;
  createdAt: string;
}

/**
 * Registers all 51 Wave 9B Visual Studio IPC invoke handlers and returns an
 * idempotent `dispose()` function that removes every handler and closes
 * lazily acquired dictionary/pipeline/tool-manager handles.
 */
export function registerVisualDirectorIpc(
  options: RegisterVisualDirectorIpcOptions = {},
): () => void {
  const disposers: Array<() => void> = [];
  const reg = createDomainActionRegistrar({ frame: 'main', auth: 'optional-project-bound' });
  const handle = (
    channel: string,
    listener: (event: Electron.IpcMainInvokeEvent, payload?: unknown) => Promise<unknown> | unknown,
  ) => {
    disposers.push(
      reg.action<[unknown?], unknown>({
        channel,
        sandboxWrite: 'allow',
        resolveProjectTarget: (raw) => {
          const t = extractVisualShowcaseTarget(raw);
          const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
          const dir = s(t.projectDir) ?? s(t.targetPath);
          const p = s(t.projectPath);
          return t.projectId === undefined && dir === undefined && p === undefined
            ? undefined
            : { projectId: t.projectId, projectDir: dir, projectPath: p };
        },
        handler: ({ event }, payload) => listener(event, payload),
      }),
    );
  };

  let dictionaryService: VisualDictionaryService | null = null;
  let toolManager: OptionalLocalVisualToolManager | null = null;
  let defaultPipelineExecutor: VisualPipelineItemExecutor | null = null;
  const getProfileDir = () => resolveProfileDirSafe(options.profileDir);
  const pipelineStateFile = path.join(getProfileDir(), 'visual-pipeline-ledger.json');
  const pipeline =
    options.pipelineService ??
    (options.profileDir
      ? new VisualPipelineService({
          defaultReadAnlasBalance: options.readAnlasBalance,
          stateFilePath: pipelineStateFile,
        })
      : configureSharedVisualPipelineService({
          stateFilePath: pipelineStateFile,
          ...(options.readAnlasBalance
            ? { defaultReadAnlasBalance: options.readAnlasBalance }
            : {}),
        }));
  const directorEngines = new Map<string, VisualDirectorEngine>();
  const cachedPlans = new Map<string, VisualProductionPlan>();
  const exploreRounds = new Map<string, ExploreRoundRecord>();
  const legacyMigrationGate =
    createOncePerSessionVisualMigrationGate<ReturnType<typeof migrateLegacyProjectVisualAssets>>();
  disposers.push(attachVisualSessionCacheHooks(legacyMigrationGate, lookupProjectIdByDir));

  disposers.push(
    registerProjectLifecycleTeardownHook(async (projectPath, mode) => {
      if (mode !== 'delete') return;
      const projectId = lookupProjectIdByDir(projectPath);
      if (!projectId) return;
      pipeline.cancelJobsForProject(projectId);
      await pipeline.awaitActiveJobsForProject(projectId);
      directorEngines.delete(projectId);
      cachedPlans.delete(projectId);
    }),
  );

  const getPipelineExecutor = (): VisualPipelineItemExecutor | undefined => {
    if (options.executeVisualPipelineItem === null) return undefined;
    if (typeof options.executeVisualPipelineItem === 'function')
      return options.executeVisualPipelineItem;
    if (!defaultPipelineExecutor)
      defaultPipelineExecutor = createControlledVisualPipelineExecutor();
    return defaultPipelineExecutor;
  };

  const getDictionaryService = (): VisualDictionaryService => {
    if (!dictionaryService) {
      dictionaryService = new VisualDictionaryService({
        builtinDbPath: options.builtinDictionaryDbPath,
        profileDir: getProfileDir(),
      });
    }
    return dictionaryService;
  };

  const getToolsRootDir = () => path.join(getProfileDir(), 'visual-optional-tools');

  const getToolManager = (): OptionalLocalVisualToolManager => {
    if (!toolManager) {
      toolManager = new OptionalLocalVisualToolManager(
        options.platform ? { platform: options.platform } : undefined,
      );
    }
    return toolManager;
  };

  const getDirectorEngine = (projectId: string): VisualDirectorEngine => {
    const key = projectId.trim() || 'default';
    let engine = directorEngines.get(key);
    if (!engine) {
      engine = new VisualDirectorEngine();
      directorEngines.set(key, engine);
    }
    return engine;
  };
  const checkScope = (
    event: Electron.IpcMainInvokeEvent,
    errorCode: string,
    actionLabel: string,
    projectId?: string,
    projectDir?: string,
  ) => assertSenderMatchesProjectScope(event, { projectId, projectDir, errorCode, actionLabel });

  const resolveLockedPackForIpc = (
    event: Electron.IpcMainInvokeEvent | undefined,
    req: Record<string, unknown>,
    explicitProjectId?: string,
  ): VisualStylePack | null => {
    const projectId =
      explicitProjectId ??
      (typeof req.projectId === 'string' && req.projectId.trim().length > 0
        ? req.projectId.trim()
        : undefined);
    const projectDir = resolveVisualProjectDir(event, projectId ? { ...req, projectId } : req);
    if (!projectDir && !projectId) return null;
    const allowAdult = projectId
      ? resolveAuthoritativeProjectAllowAdult(event, req, projectId)
      : resolveAuthoritativeVisualScope(event, req, getProfileDir())?.projectAdultRailEnabled ===
        true;
    return resolveLockedVisualStylePack(projectDir, {
      profileDir: getProfileDir(),
      projectId,
      allowAdult,
    });
  };

  // ── 1. Asset Registry & Legacy Migration & PNG Metadata Extraction ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.assetsList, async (event, raw) => {
    const req = asRecord(raw);
    const projectId = String(req.projectId ?? '').trim();
    if (!projectId) throw new Error('visual-studio:assets-list requires projectId');
    const rawDir = extractProjectDirFromReq(req);
    if (req.migrateLegacy === true && projectId !== SHOWCASE_SANDBOX_PROJECT_ID) {
      assertNotShowcaseSandboxVisualWrite(raw, event);
    }
    checkScope(
      event,
      'VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN',
      '读取视觉资产列表',
      projectId,
      rawDir,
    );

    let migration: ReturnType<typeof migrateLegacyProjectVisualAssets> | undefined;
    if (projectId !== SHOWCASE_SANDBOX_PROJECT_ID && req.migrateLegacy === true && rawDir) {
      const safeDir = path.resolve(rawDir);
      assertWritableSafePath(safeDir);
      migration = legacyMigrationGate.runOnce(projectId, safeDir, () =>
        migrateLegacyProjectVisualAssets({ projectId, projectPath: safeDir }),
      );
    }
    const authoritativeAllowAdult = resolveAuthoritativeProjectAllowAdult(event, req, projectId);
    const extraMetaMap = readVisualAssetExtraMetaMap(projectId);
    const dbAssets = listVisualAssets(projectId, {
      allowedRail: (req.allowedRail ?? req.requestedRail) as VisualContentRail | undefined,
      projectAdultRailEnabled: authoritativeAllowAdult,
      originKind:
        typeof req.originKind === 'string'
          ? (req.originKind as ListVisualAssetsOptions['originKind'])
          : undefined,
      includeDeleted: req.includeDeleted === true,
      limit: typeof req.limit === 'number' ? req.limit : undefined,
    }).map((asset) => hydrateVisualAssetWithExtra(asset, extraMetaMap.get(asset.assetId)));
    const assets = await mergeUnregisteredDiskVisualsAsync({
      includeUnregisteredDisk: req.includeUnregisteredDisk === true,
      scanDir:
        req.includeUnregisteredDisk === true ? resolveVisualProjectDir(event, req) : undefined,
      projectId,
      allowAdult: authoritativeAllowAdult,
      dbAssets,
    });
    return { assets, authoritativeAllowAdult, ...(migration ? { migration } : {}) };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.assetDetail, (event, raw) => {
    const req = asRecord(raw);
    const projectId = String(req.projectId ?? '').trim();
    const assetId = String(req.assetId ?? '').trim();
    if (!projectId || !assetId) {
      throw new Error('visual-studio:asset-detail requires projectId and assetId');
    }
    checkScope(
      event,
      'VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN',
      '读取视觉资产详情',
      projectId,
      extractProjectDirFromReq(req),
    );
    const authoritativeAllowAdult = resolveAuthoritativeProjectAllowAdult(event, req, projectId);
    const rawAsset = getVisualAsset(projectId, assetId);
    if (!rawAsset || (rawAsset.rail === 'adult_only' && !authoritativeAllowAdult)) {
      return { asset: null, derivationTree: null, backlinks: [] };
    }
    const extraMetaMap = readVisualAssetExtraMetaMap(projectId);
    const asset = hydrateVisualAssetWithExtra(rawAsset, extraMetaMap.get(rawAsset.assetId));
    const detailProjectDir = resolveVisualProjectDir(event, req);
    const metadata = resolveVisualAssetMetadata(
      rawAsset,
      readVisualAssetRawMetadataJson(projectId, assetId),
      detailProjectDir,
    );
    const rawTree = getVisualDerivationTree(projectId, assetId);
    const derivationTree = authoritativeAllowAdult
      ? rawTree
      : (() => {
          const blockedIds = new Set<string>();
          const keep = (items: VisualAssetRecord[]) =>
            items.filter((item) =>
              item.rail === 'adult_only' ? (blockedIds.add(item.assetId), false) : true,
            );
          const ancestors = keep(rawTree.ancestors);
          const descendants = keep(rawTree.descendants);
          const edges = rawTree.edges.filter(
            (e) => !blockedIds.has(e.parentAssetId) && !blockedIds.has(e.childAssetId),
          );
          return { ...rawTree, ancestors, descendants, edges };
        })();
    return {
      asset,
      metadata,
      derivationTree,
      backlinks: listBacklinksForAsset(projectId, assetId),
    };
  });

  // BUG-W9B-P2-06: Strict Zod validation for `visual-studio:asset-import` so missing required fields
  // (e.g. `sha256`, `relativePath`, `projectId`) throw a structured ZodError instead of bare TypeError (`.trim`).
  const visualAssetImportInputSchema = z.object({
    assetId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1),
    sha256: z.string().trim().min(1),
    relativePath: z.string().trim().min(1),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    byteLength: z.number().finite().nonnegative(),
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
    originKind: z
      .enum(['generated', 'imported', 'edited', 'upscaled', 'composited', 'migrated_legacy'])
      .optional(),
    parentAssetId: z.string().trim().min(1).nullable().optional(),
    derivationKind: z
      .enum([
        'root',
        'variant',
        'img2img',
        'inpaint',
        'outpaint',
        'upscale',
        'composite',
        'restyle',
      ])
      .optional(),
    recipeId: z.string().nullable().optional(),
    stylePackId: z.string().nullable().optional(),
    sourceHash: z.string().nullable().optional(),
    promptFingerprint: z.string().nullable().optional(),
    ratingScope: z.enum(['general', 'adult_only']).optional(),
    blurOverride: z.enum(['auto', 'force_blur', 'force_clear']).optional(),
    metadataSource: z.enum(['none', 'png_text', 'stealth_alpha', 'sidecar', 'provider']).optional(),
    seed: z.number().finite().nullable().optional(),
    metadataJson: z.string().nullable().optional(),
    deletedAt: z.string().nullable().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    deduplicateBySha256: z.boolean().optional(),
    operationId: z.string().nullable().optional(),
    paramsSnapshot: z.record(z.string(), z.unknown()).optional(),
    bindUse: z
      .object({
        useId: z.string().trim().min(1).optional(),
        target: mediaUseSchema,
        revision: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.assetImport, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const parsed = visualAssetImportInputSchema.parse(raw);
    const rawRec = asRecord(raw);
    checkScope(
      event,
      'VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN',
      '导入视觉资产',
      parsed.projectId,
      extractProjectDirFromReq(rawRec),
    );
    const importProjectDir = resolveVisualProjectDir(event, rawRec);
    const safeRelativePath = assertValidProjectAssetRelativePath(
      parsed.relativePath,
      importProjectDir,
    );
    const pathAuthority = loadProjectVisualPathAuthorityMap(parsed.projectId);
    const existingById = parsed.assetId
      ? (pathAuthority.byAssetId.get(parsed.assetId) ??
        getVisualAsset(parsed.projectId, parsed.assetId))
      : null;
    const existingByPath = pathAuthority.byRelPath.get(safeRelativePath.toLowerCase()) ?? null;
    const existingBySha = findVisualAssetBySha256(parsed.projectId, parsed.sha256);
    const existingAdultBySha =
      existingBySha?.rail === 'adult_only'
        ? existingBySha
        : findVisualAssetBySha256(parsed.projectId, parsed.sha256, {
            includeDeleted: true,
            ratingScope: 'adult_only',
          });
    if (
      (existingById && existingById.deletedAt !== null) ||
      (existingByPath && existingByPath.deletedAt !== null)
    ) {
      throw new Error(
        'VISUAL_ASSET_SOFT_DELETED_RESURRECT_FORBIDDEN: 禁止经资产导入复活已软删资产，请使用回收站还原。',
      );
    }
    const existingAdult =
      existingById?.rail === 'adult_only' ||
      existingByPath?.rail === 'adult_only' ||
      existingAdultBySha !== null;
    const effectiveRatingScope: VisualContentRail =
      existingAdult || parsed.ratingScope === 'adult_only' ? 'adult_only' : 'general';
    if (effectiveRatingScope === 'adult_only') {
      if (
        !resolveAuthoritativeProjectAllowAdult(
          event,
          { ...rawRec, requestedRail: 'adult_only' },
          parsed.projectId,
        )
      ) {
        throw new Error(
          'VISUAL_ASSET_ADULT_RAIL_FORBIDDEN: 全龄/公开连载或示范书项目禁止写入 adult_only 视觉资产。',
        );
      }
    }
    if (parsed.bindUse)
      assertVisualUseBindingAllowed(importProjectDir, effectiveRatingScope, parsed.bindUse);
    const upsertResult = upsertVisualAsset({
      ...(parsed as UpsertVisualAssetInput),
      relativePath: safeRelativePath,
      ratingScope: effectiveRatingScope,
    });
    if (parsed.parentAssetId) {
      recordVisualDerivation({
        projectId: upsertResult.asset.projectId,
        parentAssetId: parsed.parentAssetId,
        childAssetId: upsertResult.asset.assetId,
        derivationKind:
          (parsed.derivationKind as Parameters<
            typeof recordVisualDerivation
          >[0]['derivationKind']) ?? 'img2img',
        ...(parsed.paramsSnapshot ? { paramsJson: JSON.stringify(parsed.paramsSnapshot) } : {}),
      });
    }
    if (parsed.bindUse) {
      bindVisualAssetUse({
        ...(parsed.bindUse as unknown as BindVisualAssetUseInput),
        projectId: upsertResult.asset.projectId,
        assetId: upsertResult.asset.assetId,
      });
    }
    broadcastVisualEvent(
      VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
      {
        projectId: upsertResult.asset.projectId,
        assetId: upsertResult.asset.assetId,
        deduplicated: upsertResult.deduplicated,
      },
      { projectId: upsertResult.asset.projectId, adultOnly: effectiveRatingScope === 'adult_only' },
    );
    return upsertResult;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.assetExtractMetadata, async (event, raw) => {
    return await extractImageMetadataFromPayload(asRecord(raw), event);
  });

  handle(
    VISUAL_STUDIO_IPC_CHANNELS.assetDelete,
    async (event, raw): Promise<VisualAssetDeleteResult> => {
      assertNotShowcaseSandboxVisualWrite(raw, event);
      const parsed = visualAssetDeleteInputSchema.parse(raw);
      const rawRec = asRecord(raw);
      assertVisualAssetMutationAuthorized(
        event,
        rawRec,
        parsed.projectId,
        undefined,
        parsed.projectPath,
      );
      const failDel = (error: string, deletedAt?: string | null): VisualAssetDeleteResult => ({
        ok: false,
        assetId: parsed.assetId,
        ...(deletedAt !== undefined ? { deletedAt } : {}),
        error,
      });
      const existing = getVisualAsset(parsed.projectId, parsed.assetId);
      if (!existing) return failDel(`Visual asset not found: ${parsed.assetId}`);
      assertVisualAssetMutationAuthorized(
        event,
        rawRec,
        parsed.projectId,
        existing,
        parsed.projectPath,
      );

      const now = new Date().toISOString();
      if (parsed.hardDelete === true) {
        if (parsed.projectPath && parsed.projectPath.trim()) {
          const safeProjectDir = path.resolve(parsed.projectPath);
          assertWritableSafePath(safeProjectDir);
          const absFile = path.resolve(safeProjectDir, existing.relativePath);
          assertStrictlyInside(safeProjectDir, absFile);
          if (await existsAsync(absFile)) {
            if (!shell || typeof shell.trashItem !== 'function') {
              return failDel(
                'System trash is unavailable; refusing silent permanent file deletion.',
              );
            }
            try {
              await shell.trashItem(absFile);
            } catch (err) {
              return failDel(
                `Failed to move asset file to trash: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
        if (!hardDeleteVisualAsset(parsed.projectId, parsed.assetId)) {
          return failDel(`Visual asset could not be deleted: ${parsed.assetId}`);
        }
        broadcastVisualEvent(
          VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
          { projectId: parsed.projectId, assetId: parsed.assetId, deleted: true, hardDelete: true },
          { projectId: parsed.projectId, adultOnly: existing.rail === 'adult_only' },
        );
        return { ok: true, assetId: parsed.assetId, deletedAt: now };
      }

      if (!softDeleteVisualAsset(parsed.projectId, parsed.assetId, now)) {
        return failDel(
          existing.deletedAt
            ? 'Visual asset is already deleted'
            : 'Failed to soft-delete visual asset',
          existing.deletedAt,
        );
      }
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
        { projectId: parsed.projectId, assetId: parsed.assetId, deleted: true, deletedAt: now },
        { projectId: parsed.projectId, adultOnly: existing.rail === 'adult_only' },
      );
      return { ok: true, assetId: parsed.assetId, deletedAt: now };
    },
  );

  handle(VISUAL_STUDIO_IPC_CHANNELS.assetFavorite, (event, raw): VisualAssetFavoriteResult => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const parsed = visualAssetFavoriteInputSchema.parse(raw);
    const rawRec = asRecord(raw);
    assertVisualAssetMutationAuthorized(event, rawRec, parsed.projectId);
    const existing = getVisualAsset(parsed.projectId, parsed.assetId);
    if (!existing || existing.deletedAt !== null) {
      return {
        ok: false,
        assetId: parsed.assetId,
        favorite: parsed.favorite,
        error: `Visual asset not found or deleted: ${parsed.assetId}`,
      };
    }
    assertVisualAssetMutationAuthorized(event, rawRec, parsed.projectId, existing);
    const updatedAt = new Date().toISOString();
    const prevMeta = readVisualAssetRawMetadataJson(parsed.projectId, parsed.assetId);
    const nextMeta = { ...prevMeta, favorite: parsed.favorite };
    getDb()
      .prepare(
        'UPDATE closure_visual_assets SET metadata_json = ?, updated_at = ? WHERE project_id = ? AND asset_id = ?',
      )
      .run(JSON.stringify(nextMeta), updatedAt, parsed.projectId, parsed.assetId);
    broadcastVisualEvent(
      VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
      { projectId: parsed.projectId, assetId: parsed.assetId, favorite: parsed.favorite },
      { projectId: parsed.projectId, adultOnly: existing.rail === 'adult_only' },
    );
    return { ok: true, assetId: parsed.assetId, favorite: parsed.favorite, updatedAt };
  });

  handle(
    VISUAL_STUDIO_IPC_CHANNELS.assetSaveSpoiler,
    (event, raw): VisualAssetSaveSpoilerResult => {
      assertNotShowcaseSandboxVisualWrite(raw, event);
      const parsed = visualAssetSaveSpoilerInputSchema.parse(raw);
      const rawRec = asRecord(raw);
      assertVisualAssetMutationAuthorized(event, rawRec, parsed.projectId);
      const existing = getVisualAsset(parsed.projectId, parsed.assetId);
      if (!existing || existing.deletedAt !== null) {
        return {
          ok: false,
          assetId: parsed.assetId,
          stageLabel: parsed.stageLabel ?? '',
          publicDisguiseOnly: parsed.publicDisguiseOnly ?? false,
          blurOverride: parsed.blurOverride ?? 'auto',
          error: `Visual asset not found or deleted: ${parsed.assetId}`,
        };
      }
      assertVisualAssetMutationAuthorized(event, rawRec, parsed.projectId, existing);
      const updatedAt = new Date().toISOString();
      const prevMeta = readVisualAssetRawMetadataJson(parsed.projectId, parsed.assetId);
      const prevParsed = parseAssetExtraMeta(JSON.stringify(prevMeta));
      const stageLabel =
        parsed.stageLabel !== undefined
          ? parsed.stageLabel.trim()
          : (prevParsed.spoilerStageLabel ?? '');
      const publicDisguiseOnly =
        parsed.publicDisguiseOnly !== undefined
          ? parsed.publicDisguiseOnly
          : (prevParsed.spoilerPublicDisguiseOnly ?? false);
      const blurOverride = parsed.blurOverride ?? existing.blurOverride;
      const nextMeta = {
        ...prevMeta,
        spoilerStageLabel: stageLabel,
        spoilerPublicDisguiseOnly: publicDisguiseOnly,
      };
      getDb()
        .prepare(
          'UPDATE closure_visual_assets SET blur_override = ?, metadata_json = ?, updated_at = ? WHERE project_id = ? AND asset_id = ?',
        )
        .run(blurOverride, JSON.stringify(nextMeta), updatedAt, parsed.projectId, parsed.assetId);
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
        {
          projectId: parsed.projectId,
          assetId: parsed.assetId,
          spoilerStageLabel: stageLabel,
          spoilerPublicDisguiseOnly: publicDisguiseOnly,
          blurOverride,
        },
        { projectId: parsed.projectId, adultOnly: existing.rail === 'adult_only' },
      );
      return {
        ok: true,
        assetId: parsed.assetId,
        stageLabel,
        publicDisguiseOnly,
        blurOverride,
        updatedAt,
      };
    },
  );

  // P1-13: Dedicated unbind-backlink channel (removes ONLY the single backlink row, never deletes the asset)
  const unbindBacklinkSchema = z
    .object({
      projectId: z.string().trim().min(1).max(200),
      useId: z.string().trim().min(1).max(200),
    })
    .strict();
  handle('visual-studio:unbind-backlink', (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const parsed = unbindBacklinkSchema.parse(raw);
    const rawRec = asRecord(raw);
    assertVisualAssetMutationAuthorized(event, rawRec, parsed.projectId);
    const useRow = getDb()
      .prepare(
        'SELECT project_id, asset_id FROM closure_visual_asset_uses WHERE project_id = ? AND use_id = ? LIMIT 1',
      )
      .get(parsed.projectId, parsed.useId) as { project_id: string; asset_id: string } | undefined;
    let unboundAdultOnly = false;
    if (useRow) {
      const byId = getVisualAsset(parsed.projectId, useRow.asset_id);
      const authByRel = byId
        ? null
        : loadProjectVisualPathAuthorityMap(parsed.projectId).byRelPath.get(
            useRow.asset_id.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase(),
          );
      const targetAsset =
        byId ?? (authByRel ? { projectId: parsed.projectId, rail: authByRel.rail } : null);
      unboundAdultOnly = targetAsset?.rail === 'adult_only';
      assertVisualAssetMutationAuthorized(event, rawRec, parsed.projectId, targetAsset);
    }
    const unbound = unbindVisualAssetUse(parsed.projectId, parsed.useId);
    if (unbound) {
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
        { projectId: parsed.projectId, useId: parsed.useId, unbound: true },
        { projectId: parsed.projectId, adultOnly: unboundAdultOnly },
      );
    }
    return { ok: true, unbound, useId: parsed.useId };
  });

  // ── 2. Pipeline Operations (Author Action Gate + stopAnlas Hard Breaker) ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.operationPropose, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    if (typeof req.engine === 'string') assertVisualProviderEngineImplementedIn050(req.engine);
    const reqProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const reqProjectDir = extractProjectDirFromReq(req);
    if (reqProjectId || reqProjectDir) {
      assertSenderMatchesProjectScope(event, {
        projectId: reqProjectId,
        projectDir: reqProjectDir,
        errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
        actionLabel: '创建生图提案',
      });
    }
    const rawProposalId =
      typeof req.proposalId === 'string' && req.proposalId.trim()
        ? req.proposalId.trim()
        : undefined;
    if (rawProposalId) {
      const existingProposal = pipeline.getProposal(rawProposalId);
      if (existingProposal) {
        if (existingProposal.projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
          assertNotShowcaseSandboxWrite({ projectId: SHOWCASE_SANDBOX_PROJECT_ID });
        }
        assertSenderMatchesProjectScope(event, {
          projectId: existingProposal.projectId,
          errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
          actionLabel: '覆写既有生图提案',
        });
        if (reqProjectId && reqProjectId !== existingProposal.projectId) {
          throw new Error(
            `VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN: 既有提案 ${rawProposalId} 归属项目 ${existingProposal.projectId}，禁止跨项目劫持覆写。`,
          );
        }
        const existingHasAdult =
          isProposalAdultOnly(pipeline, existingProposal) ||
          pipeline
            .listJobs(existingProposal.projectId)
            .some((j) => j.proposalId === rawProposalId && isJobAdultOnly(pipeline, j));
        if (
          existingHasAdult &&
          !resolveAuthoritativeProjectAllowAdult(event, req, existingProposal.projectId)
        ) {
          throw new Error(
            'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 禁止在未授权成人轨下覆写或洗白既有 adult_only 生图提案。',
          );
        }
        throw new Error(
          `VISUAL_PIPELINE_PROPOSAL_ID_CONFLICT: 提案 ${rawProposalId} 已存在，禁止客户端复用或覆写既有 proposalId。`,
        );
      }
    }
    let promptHasAdult = false;
    if (reqProjectId) {
      let sourceIsAdult = false;
      if (typeof req.sourceAssetId === 'string' && req.sourceAssetId.trim().length > 0) {
        try {
          sourceIsAdult =
            getVisualAsset(reqProjectId, req.sourceAssetId.trim())?.rail === 'adult_only';
        } catch {}
      }
      promptHasAdult = checkProposalAdultRestriction({
        req,
        sourceIsAdult,
        allowAdult: resolveAuthoritativeProjectAllowAdult(event, req, reqProjectId),
      }).promptHasAdult;
    }
    const proposalPayload: Record<string, unknown> = {
      ...req,
      ...(promptHasAdult ? { ratingScope: 'adult_only' } : {}),
    };
    if (req.skipLockedStylePack !== true) {
      const lockedPack = resolveLockedPackForIpc(event, req, reqProjectId);
      if (lockedPack) {
        if (
          typeof proposalPayload.stylePackId !== 'string' ||
          !proposalPayload.stylePackId.trim()
        ) {
          proposalPayload.stylePackId = lockedPack.packId;
        }
        const engineStr =
          typeof proposalPayload.engine === 'string' ? proposalPayload.engine : undefined;
        if (
          typeof proposalPayload.compiledPrompt === 'string' &&
          proposalPayload.compiledPrompt.trim().length > 0
        ) {
          const styled = applyLockedStylePackToRawPrompt({
            prompt: proposalPayload.compiledPrompt,
            negativePrompt:
              typeof proposalPayload.negativePrompt === 'string'
                ? proposalPayload.negativePrompt
                : undefined,
            engine: engineStr,
            stylePack: lockedPack,
          });
          proposalPayload.compiledPrompt = styled.prompt;
          if (styled.negativePrompt) proposalPayload.negativePrompt = styled.negativePrompt;
        }
        if (Array.isArray(proposalPayload.itemPrompts) && proposalPayload.itemPrompts.length > 0) {
          proposalPayload.itemPrompts = proposalPayload.itemPrompts.map((entry) => {
            const item = asRecord(entry);
            if (typeof item.compiledPrompt !== 'string' || !item.compiledPrompt.trim())
              return entry;
            const styledItem = applyLockedStylePackToRawPrompt({
              prompt: item.compiledPrompt,
              negativePrompt:
                typeof item.negativePrompt === 'string' ? item.negativePrompt : undefined,
              engine: engineStr,
              stylePack: lockedPack,
            });
            return {
              ...item,
              compiledPrompt: styledItem.prompt,
              ...(styledItem.negativePrompt ? { negativePrompt: styledItem.negativePrompt } : {}),
            };
          });
        }
      }
    }
    delete proposalPayload.skipLockedStylePack;
    delete proposalPayload.projectDir;
    delete proposalPayload.projectPath;
    const proposal = pipeline.proposeOperation(
      proposalPayload as Parameters<VisualPipelineService['proposeOperation']>[0],
    );
    broadcastVisualEvent(
      VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
      { kind: 'proposal_created', proposal },
      { projectId: proposal.projectId, adultOnly: isProposalAdultOnly(pipeline, proposal) },
    );
    return proposal;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun, async (event, raw) => {
    assertNotShowcaseSandboxVisualBilling(raw, event);
    const req = asRecord(raw);
    const proposalId = String(req.proposalId ?? '').trim();
    const existingProposal = proposalId ? pipeline.getProposal(proposalId) : null;
    if (existingProposal) {
      assertVisualProviderEngineImplementedIn050(existingProposal.engine);
      if (existingProposal.projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
        assertNotShowcaseSandboxBilling({ projectId: SHOWCASE_SANDBOX_PROJECT_ID });
      }
      if (
        typeof req.projectId === 'string' &&
        req.projectId.trim() &&
        req.projectId.trim() !== existingProposal.projectId
      ) {
        throw new Error(
          `VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN: 请求 projectId 与提案归属项目 ${existingProposal.projectId} 不一致。`,
        );
      }
      assertSenderMatchesProjectScope(event, {
        projectId: existingProposal.projectId,
        projectDir:
          typeof req.projectDir === 'string'
            ? req.projectDir
            : typeof req.projectPath === 'string'
              ? req.projectPath
              : undefined,
        errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
        actionLabel: '审批并执行生图提案',
      });
      if (
        isProposalAdultOnly(pipeline, existingProposal) &&
        !resolveAuthoritativeProjectAllowAdult(event, req, existingProposal.projectId)
      ) {
        throw new Error(
          'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止审批或执行 adult_only 生图提案。',
        );
      }
    } else if (typeof req.projectId === 'string' && req.projectId.trim()) {
      assertSenderMatchesProjectScope(event, {
        projectId: req.projectId.trim(),
        errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
        actionLabel: '审批并执行生图提案',
      });
    }
    const executeItem = getPipelineExecutor();
    const input: ApproveAndRunVisualOperationInput = {
      proposalId,
      authorActionId: String(req.authorActionId ?? ''),
      ...(typeof req.stopAnlas === 'number' && Number.isFinite(req.stopAnlas)
        ? { stopAnlas: req.stopAnlas }
        : {}),
      ...(typeof req.initialAnlas === 'number' && Number.isFinite(req.initialAnlas)
        ? { initialAnlas: req.initialAnlas }
        : req.initialAnlas === null
          ? { initialAnlas: null }
          : {}),
      ...(options.readAnlasBalance ? { readAnlasBalance: options.readAnlasBalance } : {}),
      ...(executeItem ? { executeItem } : {}),
      onProgress: (job) => {
        broadcastVisualEvent(
          VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
          { kind: 'job_progress', job },
          { projectId: job.projectId, adultOnly: isJobAdultOnly(pipeline, job) },
        );
      },
    };
    const job = await pipeline.approveAndRun(input);
    if (job.createdAssetIds.length > 0) {
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
        { projectId: job.projectId, assetIds: job.createdAssetIds, jobId: job.jobId },
        { projectId: job.projectId, adultOnly: isJobAdultOnly(pipeline, job) },
      );
    }
    return job;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.operationControl, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const command = raw as VisualPipelineControlAction;
    if (!command || typeof command.jobId !== 'string' || !command.jobId.trim()) {
      throw new Error('visual-studio:operation-control requires jobId');
    }
    const existingJob = pipeline.getJob(command.jobId);
    if (existingJob) {
      if (existingJob.projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
        assertNotShowcaseSandboxWrite({ projectId: SHOWCASE_SANDBOX_PROJECT_ID });
      }
      assertSenderMatchesProjectScope(event, {
        projectId: existingJob.projectId,
        errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
        actionLabel: '控制生图任务',
      });
      let recoveredAdult = false;
      if (
        command.action === 'reconcile' &&
        typeof command.recoveredAssetId === 'string' &&
        command.recoveredAssetId.trim()
      ) {
        try {
          recoveredAdult =
            getVisualAsset(existingJob.projectId, command.recoveredAssetId.trim())?.rail ===
            'adult_only';
        } catch {
          /* Isolated test without SQLite DB */
        }
      }
      if (
        (isJobAdultOnly(pipeline, existingJob) || recoveredAdult) &&
        !resolveAuthoritativeProjectAllowAdult(event, req, existingJob.projectId)
      ) {
        throw new Error(
          'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止控制或对账 adult_only 生图任务。',
        );
      }
    }
    const job = pipeline.controlJob(command);
    broadcastVisualEvent(
      VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
      { kind: 'job_controlled', job },
      { projectId: job.projectId, adultOnly: isJobAdultOnly(pipeline, job) },
    );
    return job;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.operationResume, async (event, raw) => {
    assertNotShowcaseSandboxVisualBilling(raw, event);
    const parsed = visualOperationResumeInputSchema.parse(raw);
    const existingJob = pipeline.getJob(parsed.jobId);
    if (existingJob) {
      assertVisualProviderEngineImplementedIn050(existingJob.engine);
      if (existingJob.projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
        assertNotShowcaseSandboxBilling({ projectId: SHOWCASE_SANDBOX_PROJECT_ID });
      }
      assertSenderMatchesProjectScope(event, {
        projectId: existingJob.projectId,
        errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
        actionLabel: '恢复生图任务',
      });
      if (
        isJobAdultOnly(pipeline, existingJob) &&
        !resolveAuthoritativeProjectAllowAdult(event, asRecord(raw), existingJob.projectId)
      ) {
        throw new Error(
          'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止恢复 adult_only 生图任务。',
        );
      }
    }
    const executeItem = getPipelineExecutor();
    const job = await pipeline.resumeJob({
      jobId: parsed.jobId,
      ...(parsed.authorActionId ? { authorActionId: parsed.authorActionId } : {}),
      ...(parsed.stopAnlas !== undefined ? { stopAnlas: parsed.stopAnlas } : {}),
      ...(options.readAnlasBalance ? { readAnlasBalance: options.readAnlasBalance } : {}),
      ...(executeItem ? { executeItem } : {}),
      onProgress: (progressJob) => {
        broadcastVisualEvent(
          VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
          { kind: 'job_progress', job: progressJob },
          { projectId: progressJob.projectId, adultOnly: isJobAdultOnly(pipeline, progressJob) },
        );
      },
    });
    if (job.createdAssetIds.length > 0) {
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
        { projectId: job.projectId, assetIds: job.createdAssetIds, jobId: job.jobId },
        { projectId: job.projectId, adultOnly: isJobAdultOnly(pipeline, job) },
      );
    }
    return job;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.operationQueue, (event, raw) => {
    const req = asRecord(raw);
    const requestedProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: requestedProjectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '读取生图队列',
    });
    if (!scope.projectId) return { proposals: [], jobs: [] };
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, scope.projectId);
    const allProposals = pipeline.listProposals(scope.projectId);
    const allJobs = pipeline.listJobs(scope.projectId);
    return {
      proposals: allowAdult
        ? allProposals
        : allProposals.filter((p) => !isProposalAdultOnly(pipeline, p)),
      jobs: allowAdult ? allJobs : allJobs.filter((j) => !isJobAdultOnly(pipeline, j)),
    };
  });

  // ── 3. Style Packs (.vpack / PromptCard JSON & XLSX) & Style Explore (Split-Beta + Gen-1 Backcross) ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.stylePackList, (event, raw) => {
    const req = asRecord(raw);
    const rawProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: rawProjectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '读取风格包',
    });
    const allowAdult = resolveAuthoritativeStylePackAllowAdult(event, req, scope, getProfileDir());
    const rawProjectPacks = scope.projectDir
      ? readStylePacksFile(resolveStylePackStorePath(getProfileDir(), scope.projectDir, 'read'))
      : [];
    const rawGlobalPacks = readStylePacksFile(
      resolveStylePackStorePath(getProfileDir(), undefined, 'read'),
    );
    const filterByTrack = (packs: VisualStylePack[]): VisualStylePack[] =>
      allowAdult ? packs : packs.filter((p) => !isVisualStylePackAdultOnly(p));
    const projectPacks = filterByTrack(rawProjectPacks);
    const globalPacks = filterByTrack(rawGlobalPacks);
    return { projectPacks, globalPacks, allPacks: [...projectPacks, ...globalPacks] };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave, async (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const pack = visualStylePackSchema.parse(req.pack ?? req);
    const reqProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const packProjectId =
      typeof pack.projectId === 'string' && pack.projectId.trim()
        ? pack.projectId.trim()
        : undefined;
    if (reqProjectId && packProjectId && reqProjectId !== packProjectId) {
      throw new Error(
        'VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN: req.projectId 与 pack.projectId 不一致，禁止跨项目保存风格包。',
      );
    }
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: packProjectId ?? reqProjectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '保存风格包',
    });
    const projectDir = pack.scope === 'project' ? scope.projectDir : undefined;
    if (pack.scope === 'project' && !projectDir) {
      throw new Error(
        'VISUAL_STYLE_PACK_PROJECT_REQUIRED: 保存项目级风格包必须绑定有效的项目目录。',
      );
    }

    const allowAdult = resolveAuthoritativeStylePackAllowAdult(event, req, scope, getProfileDir());
    const reqExplicitAdult =
      typeof req.ratingScope === 'string' && req.ratingScope.trim().toLowerCase() === 'adult_only';
    const incomingAdult = reqExplicitAdult || isVisualStylePackAdultOnly(pack);
    if (!allowAdult && incomingAdult) {
      throw new Error(
        'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止保存 adult_only 风格包或含成人隔离标记的风格包。',
      );
    }

    const storePath = resolveStylePackStorePath(getProfileDir(), projectDir, 'write');
    const persistStylePack = async (): Promise<{
      saved: true;
      pack: VisualStylePack;
      storePath: string;
    }> => {
      const currentPacks = readStylePacksFile(storePath);
      const existingSameId = currentPacks.find((p) => p.packId === pack.packId);
      const existingIsAdult = existingSameId ? isVisualStylePackAdultOnly(existingSameId) : false;
      if (!allowAdult && existingIsAdult) {
        throw new Error(
          'VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止覆写已有的 adult_only 风格包。',
        );
      }
      const resolvedRatingScope: 'general' | 'adult_only' =
        incomingAdult || (existingIsAdult && pack.ratingScope !== 'general')
          ? 'adult_only'
          : 'general';
      const normalizedPack: VisualStylePack = {
        ...pack,
        ratingScope: resolvedRatingScope,
      };
      const nextPacks = currentPacks.filter((p) => p.packId !== normalizedPack.packId);
      nextPacks.unshift(normalizedPack);
      await ensureDirAsync(path.dirname(storePath));
      if (projectDir) registerSelfWrite(storePath);
      await atomicWriteFileAsync(storePath, JSON.stringify(nextPacks, null, 2));
      return { saved: true, pack: normalizedPack, storePath };
    };

    if (projectDir) {
      return isProjectLockHeld(projectDir)
        ? await persistStylePack()
        : await withProjectLock(projectDir, async () => await persistStylePack());
    }
    return persistStylePack();
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.stylePackImportVpack, async (event, raw) => {
    const req = asRecord(raw);
    const rawDir = extractProjectDirFromReq(req);
    const rawProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: rawProjectId,
      projectDir: rawDir,
      errorCode: 'VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '导入风格包',
    });
    const allowAdult = resolveAuthoritativeStylePackAllowAdult(event, req, scope, getProfileDir());
    assertVpackImportRequestAllowedForTrack(req, allowAdult, scope.projectDir ?? scope.watchedDir);
    const format = typeof req.format === 'string' ? req.format.toLowerCase() : 'auto';
    if (
      format === 'xlsx' ||
      (typeof req.filePath === 'string' && req.filePath.toLowerCase().endsWith('.xlsx'))
    ) {
      let buf: Buffer;
      if (typeof req.bytesBase64 === 'string') {
        if (Math.ceil(req.bytesBase64.length * 0.75) > MAX_VPACK_IMPORT_BYTES)
          throw new Error('VISUAL_VPACK_SIZE_LIMIT_EXCEEDED: 风格包 xlsx 数据超过 20 MiB 上限。');
        buf = Buffer.from(req.bytesBase64, 'base64');
        if (buf.byteLength > MAX_VPACK_IMPORT_BYTES)
          throw new Error(
            `VISUAL_VPACK_SIZE_LIMIT_EXCEEDED: 风格包 xlsx 数据超过 20 MiB 上限（${buf.byteLength} bytes）。`,
          );
      } else if (typeof req.filePath === 'string') {
        buf = readAuthorizedVpackFileBuffer(event, req, req.filePath);
      } else {
        throw new Error('stylePackImportVpack (xlsx) requires bytesBase64 or filePath');
      }
      const cards = await parsePromptCardsFromXlsxBuffer(buf);
      assertImportedPromptCardsAllowedForTrack(cards, allowAdult);
      return { format: 'xlsx', cards, count: cards.length };
    }

    let jsonText = typeof req.jsonText === 'string' ? req.jsonText : '';
    if (jsonText) {
      if (Buffer.byteLength(jsonText, 'utf8') > MAX_VPACK_IMPORT_BYTES)
        throw new Error('VISUAL_VPACK_SIZE_LIMIT_EXCEEDED: 风格包 JSON 文本超过 20 MiB 上限。');
    } else if (typeof req.filePath === 'string') {
      jsonText = readAuthorizedVpackFileBuffer(event, req, req.filePath).toString('utf8');
    }
    if (!jsonText)
      throw new Error('stylePackImportVpack requires jsonText, bytesBase64, or filePath');

    const parsedRaw = JSON.parse(jsonText) as unknown;
    const vpackTry = visualStylePackSchema.safeParse(parsedRaw);
    if (vpackTry.success) {
      assertImportedStylePackAllowedForTrack(vpackTry.data, allowAdult);
      return { format: 'vpack', stylePack: vpackTry.data };
    }
    const cardPack = importPromptCardPackJson(jsonText);
    assertImportedPromptCardsAllowedForTrack(
      cardPack.cards,
      allowAdult,
      cardPack.packName,
      parsedRaw,
    );
    return { format: 'promptcard_json', cardPack };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.stylePackExportVpack, async (_event, raw) => {
    const req = asRecord(raw);
    const format = typeof req.format === 'string' ? req.format.toLowerCase() : 'vpack';
    if (format === 'xlsx') {
      const cards = Array.isArray(req.cards) ? (req.cards as PromptCardItem[]) : [];
      const buf = await exportPromptCardsToXlsxBuffer(cards);
      return { format: 'xlsx', bytesBase64: buf.toString('base64'), byteLength: buf.byteLength };
    }
    if (format === 'promptcard_json') {
      const cards = Array.isArray(req.cards) ? (req.cards as PromptCardItem[]) : [];
      const packName = typeof req.packName === 'string' ? req.packName : 'Closure Style Pack';
      const jsonText = exportPromptCardPackJson(packName, cards);
      return { format: 'promptcard_json', jsonText };
    }
    const pack = visualStylePackSchema.parse(req.pack ?? req);
    return { format: 'vpack', jsonText: JSON.stringify(pack, null, 2), stylePack: pack };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.styleExploreRun, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const reqProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const scope = checkScope(
      event,
      'VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN',
      '运行风格探索',
      reqProjectId,
      extractProjectDirFromReq(req),
    );
    const projectId = scope.projectId ?? 'default';
    const evolution = evolvePromptCardGeneration(raw as PromptCardCrossoverRequest);
    const roundId = `vround-${Date.now()}-${evolution.seed}`;
    const generationIndex =
      typeof req.generationIndex === 'number' && Number.isFinite(req.generationIndex)
        ? Math.max(0, Math.trunc(req.generationIndex))
        : 0;
    const record: ExploreRoundRecord = {
      roundId,
      projectId,
      generationIndex,
      seed: evolution.seed,
      candidates: evolution.candidates,
      reviews: {},
      createdAt: new Date().toISOString(),
    };
    exploreRounds.set(roundId, record);
    return { roundId, generationIndex, ...evolution };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.styleExploreReview, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const reqProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const reqProjectDir = extractProjectDirFromReq(req);
    if (reqProjectId || reqProjectDir) {
      checkScope(
        event,
        'VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN',
        '评审风格探索候选',
        reqProjectId,
        reqProjectDir,
      );
    }
    const roundId = String(req.roundId ?? '').trim();
    const candidateId = String(req.candidateId ?? '').trim();
    const decision =
      req.decision === 'keep' || req.decision === 'favorite' ? req.decision : 'discard';
    const round = exploreRounds.get(roundId);
    if (round?.projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
      assertNotShowcaseSandboxWrite({ projectId: SHOWCASE_SANDBOX_PROJECT_ID });
    }
    if (!round) return { ok: false, error: `Explore round not found: ${roundId}` };
    if (reqProjectId && round.projectId !== 'default' && reqProjectId !== round.projectId) {
      throw new Error(
        `VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN: 探索轮次 ${roundId} 归属项目 ${round.projectId}，禁止跨项目评审。`,
      );
    }
    checkScope(
      event,
      'VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN',
      '评审风格探索候选',
      round.projectId,
    );
    round.reviews[candidateId] = {
      decision,
      ...(typeof req.rating === 'number' ? { rating: req.rating } : {}),
      ...(typeof req.note === 'string' ? { note: req.note } : {}),
    };
    return { ok: true, roundId, candidateId, review: round.reviews[candidateId] };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.styleExploreBranch, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const reqProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const scope = checkScope(
      event,
      'VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN',
      '分支回交风格探索',
      reqProjectId,
      extractProjectDirFromReq(req),
    );
    const projectId = scope.projectId ?? 'default';
    const branchRequest: PromptCardCrossoverRequest = {
      ...(req as unknown as PromptCardCrossoverRequest),
      mode: 'aesthetic_branch_backcross',
    };
    const evolution = evolvePromptCardGeneration(branchRequest);
    const roundId = `vbranch-${Date.now()}-${evolution.seed}`;
    const generationIndex =
      typeof req.generationIndex === 'number' && Number.isFinite(req.generationIndex)
        ? Math.max(0, Math.trunc(req.generationIndex))
        : 1;
    exploreRounds.set(roundId, {
      roundId,
      projectId,
      generationIndex,
      seed: evolution.seed,
      candidates: evolution.candidates,
      reviews: {},
      createdAt: new Date().toISOString(),
    });
    return { roundId, generationIndex, backcross: true, ...evolution };
  });

  // ── 4. Hybrid 5-Stage Compiler & Autopilot & Reverse DNA & Critic Review ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.compilePrompt, (event, raw) => {
    const req = asRecord(raw);
    let ir = (req.ir ?? req) as CanonicalVisualIR;
    let compilerOptions = (req.options ? asRecord(req.options) : {}) as HybridCompilerOptions;
    let appliedStylePackId: string | undefined;
    if (
      req.skipLockedStylePack !== true &&
      (compilerOptions as Record<string, unknown>).skipLockedStylePack !== true
    ) {
      const lockedPack = resolveLockedPackForIpc(event, req);
      if (lockedPack) {
        const merged = applyLockedStylePackToCanonicalIr(ir, compilerOptions, lockedPack);
        ir = merged.ir;
        compilerOptions = merged.options;
        appliedStylePackId = merged.stylePackId;
      }
    }
    const compiled = compileHybridVisualPrompt(ir, {
      ...compilerOptions,
      dictionaryService: getDictionaryService(),
    });
    return appliedStylePackId ? { ...compiled, appliedStylePackId } : compiled;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.autopilotDraft, (event, raw) => {
    const req = asRecord(raw);
    const dict = getDictionaryService();
    let ir = (req.ir ?? req) as CanonicalVisualIR;
    let compilerOptions = (req.options ? asRecord(req.options) : {}) as HybridCompilerOptions;
    let appliedStylePackId: string | undefined;
    if (
      req.skipLockedStylePack !== true &&
      (compilerOptions as Record<string, unknown>).skipLockedStylePack !== true
    ) {
      const lockedPack = resolveLockedPackForIpc(event, req);
      if (lockedPack) {
        const merged = applyLockedStylePackToCanonicalIr(ir, compilerOptions, lockedPack);
        ir = merged.ir;
        compilerOptions = merged.options;
        appliedStylePackId = merged.stylePackId;
      }
    }
    const query = typeof req.query === 'string' ? req.query : '';
    const scope = resolveAuthoritativeVisualScope(event, req, getProfileDir());
    const compiled = compileHybridVisualPrompt(ir, {
      ...compilerOptions,
      dictionaryService: dict,
    });
    const matchedRecipes = query ? dict.searchRecipes(query, { limit: 6, scope }) : [];
    const matchedCodex = query ? dict.searchPersonalCodex(query, { limit: 6, scope }) : [];
    return {
      compiled,
      ...(appliedStylePackId ? { appliedStylePackId } : {}),
      matchedRecipes,
      matchedCodex,
      llmTokensConsumed: 0,
    };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.reverseExtractDna, async (event, raw) => {
    const req = asRecord(raw);
    const extracted = await extractImageMetadataFromPayload(req, event);
    const rawPrompt =
      extracted.normalized?.prompt ??
      extracted.normalized?.v4Prompt?.baseCaption ??
      extracted.normalized?.description ??
      '';
    const dict = getDictionaryService();
    const tokens = rawPrompt
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .slice(0, 128);
    const grounded = tokens.map((tok) => groundSingleToken(tok, dict));
    return {
      metadata: extracted,
      rawPrompt,
      negativePrompt:
        extracted.normalized?.negativePrompt ??
        extracted.normalized?.v4NegativePrompt?.baseCaption ??
        '',
      groundedTokens: grounded,
      suggestedPermanentDnaTags: grounded
        .filter((g) => g.tier !== 'dropped_slop')
        .map((g) => g.normalized)
        .slice(0, 32),
    };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.criticReview, (event, raw) => {
    const req = asRecord(raw);
    let ir = (req.ir ?? req) as CanonicalVisualIR;
    let compilerOptions = (req.options ? asRecord(req.options) : {}) as HybridCompilerOptions;
    let appliedStylePackId: string | undefined;
    if (
      req.skipLockedStylePack !== true &&
      (compilerOptions as Record<string, unknown>).skipLockedStylePack !== true
    ) {
      const lockedPack = resolveLockedPackForIpc(event, req);
      if (lockedPack) {
        const merged = applyLockedStylePackToCanonicalIr(ir, compilerOptions, lockedPack);
        ir = merged.ir;
        compilerOptions = merged.options;
        appliedStylePackId = merged.stylePackId;
      }
    }
    const compiled = compileHybridVisualPrompt(ir, {
      ...compilerOptions,
      dictionaryService: getDictionaryService(),
    });
    const opusAudit = evaluateOpusZeroAnlas({
      width: compiled.novelAiWireParameters.width,
      height: compiled.novelAiWireParameters.height,
      steps: compiled.novelAiWireParameters.steps,
      hasCref: Boolean(compilerOptions.hasCref),
      uncachedVibeCount: compilerOptions.uncachedVibeCount ?? 0,
      sampleCount: compilerOptions.sampleCount ?? 1,
    });
    return {
      ok: compiled.diagnostics.every((d) => d.severity !== 'warning'),
      diagnostics: compiled.diagnostics,
      droppedSlop: compiled.droppedSlop,
      opusCost: opusAudit,
      crefRecommendation: compiled.crefRecommendation ?? null,
      effortMediumLocked: compiled.effortMediumLocked,
      ...(appliedStylePackId ? { appliedStylePackId } : {}),
      llmTokensConsumed: 0,
    };
  });

  // ── 5. Visual Dictionary FTS5 (Fail-Closed Built-in + Local Community Packs) ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.dictionarySearch, (event, raw) => {
    const req = asRecord(raw);
    const query = String(req.query ?? '');
    const dict = getDictionaryService();
    const scope = resolveAuthoritativeVisualScope(event, req, getProfileDir());
    const limit = typeof req.limit === 'number' ? req.limit : undefined;
    const tags = dict.searchTags(query, {
      category: typeof req.category === 'string' ? req.category : undefined,
      limit,
      scope,
      includeCommunityPacks: req.includeCommunityPacks !== false,
    });
    const recipes = req.includeRecipes
      ? dict.searchRecipes(query, {
          domain: typeof req.domain === 'string' ? req.domain : undefined,
          limit: typeof req.recipeLimit === 'number' ? req.recipeLimit : 10,
          scope,
        })
      : undefined;
    const guides = req.includeGuides
      ? dict.searchGuides(query, {
          topic: typeof req.topic === 'string' ? req.topic : undefined,
          limit: typeof req.guideLimit === 'number' ? req.guideLimit : 8,
        })
      : undefined;
    return { tags, ...(recipes ? { recipes } : {}), ...(guides ? { guides } : {}) };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.dictionaryLookup, (event, raw) => {
    const req = asRecord(raw);
    const tag = String(req.tag ?? raw ?? '').trim();
    if (!tag) return null;
    return getDictionaryService().lookupTag(tag, {
      scope: resolveAuthoritativeVisualScope(event, req, getProfileDir()),
      includeCommunityPacks: req.includeCommunityPacks !== false,
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.dictionaryGroups, () =>
    getDictionaryService().getTagCategoryCounts(),
  );
  handle(VISUAL_STUDIO_IPC_CHANNELS.dictionaryStats, (event, raw) =>
    getDictionaryService().getStats({
      allowAdult: resolveAuthoritativeCodexAllowAdult(event, asRecord(raw), getProfileDir()),
    }),
  );

  const openNativeDialog = (
    event: Electron.IpcMainInvokeEvent,
    dialogOptions: Electron.OpenDialogOptions,
  ): Promise<Electron.OpenDialogReturnValue> | null => {
    if (options.showOpenDialog) return options.showOpenDialog(dialogOptions);
    return typeof dialog?.showOpenDialog === 'function'
      ? showOpenDialogForEvent(event, dialogOptions)
      : null;
  };

  const buildCodexScopeOpts = (event: Electron.IpcMainInvokeEvent, raw: unknown) => {
    const req = asRecord(raw);
    const profileDir = getProfileDir();
    return {
      profileDir,
      allowedProjectDir: resolveVisualProjectDir(event, req),
      allowAdult: resolveAuthoritativeCodexAllowAdult(event, req, profileDir),
    };
  };

  // ── 6. Community Dictionary Packs & Dual-Rail Scope Preferences (Addendum #736) ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.listCommunityPacks, (event, raw) =>
    listCommunityPacks(buildCodexScopeOpts(event, raw)),
  );

  disposers.push(
    reg.action<[], PickedImportFile | null>({
      channel: VISUAL_STUDIO_IPC_CHANNELS.pickCommunityPackArchive,
      auth: 'frame-only',
      sandboxWrite: 'allow',
      handler: async ({ event }) => {
        const dialogPromise = openNativeDialog(event, {
          properties: ['openFile'],
          filters: expandLinuxCaseInsensitiveFilters([
            { name: 'Community Dictionary Archives', extensions: ['zip', 'csv', 'json', 'txt'] },
          ]),
        });
        if (!dialogPromise) return null;
        const result = await dialogPromise;
        if (result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0])
          return null;
        const real = validatePickedLocalImportFile(
          result.filePaths[0],
          ALLOWED_COMMUNITY_PACK_PICK_EXTS,
          'community pack archive',
          resolveVisualProjectDir(event, {}),
        );
        const grant = authorizeCommunityPackLocalArchive(real, { senderId: event.sender.id });
        return {
          grantId: grant.grantId,
          filePath: grant.filePath,
          name: path.basename(grant.filePath),
        };
      },
    }),
  );

  handle(VISUAL_STUDIO_IPC_CHANNELS.installCommunityPack, async (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    return installCommunityPack(raw as CommunityDictionaryInstallRequest, {
      ...buildCodexScopeOpts(event, raw),
      requireGrant: true,
      senderId: event?.sender?.id,
      onProgress: (progress) => {
        broadcastVisualEvent(VISUAL_STUDIO_EVENT_CHANNELS.communityDictInstallProgress, progress);
      },
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.removeCommunityPack, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const packId: CommunityDictionaryPackId = communityDictionaryPackIdSchema.parse(
      typeof raw === 'string' ? raw : req.packId,
    );
    const profileDir = getProfileDir();
    return removeCommunityPack(packId, {
      profileDir,
      allowAdult: resolveAuthoritativeCodexAllowAdult(event, req, profileDir),
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.getScopePrefs, () =>
    getScopePrefs({ profileDir: getProfileDir() }),
  );
  handle(VISUAL_STUDIO_IPC_CHANNELS.setScopePrefs, (_event, raw) =>
    setScopePrefs(asRecord(raw), { profileDir: getProfileDir() }),
  );

  // ── 7. Personal Codex & Credits Attribution (Addendum #736) ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.codexList, (event, raw) => {
    const req = asRecord(raw);
    return getDictionaryService().searchPersonalCodex('', {
      limit: typeof req.limit === 'number' ? req.limit : 50,
      scope: resolveAuthoritativeVisualScope(event, req, getProfileDir()),
      sourceId: typeof req.sourceId === 'string' ? req.sourceId : undefined,
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.codexSearch, (event, raw) => {
    const req = asRecord(raw);
    return getDictionaryService().searchPersonalCodex(String(req.query ?? ''), {
      limit: typeof req.limit === 'number' ? req.limit : 25,
      scope: resolveAuthoritativeVisualScope(event, req, getProfileDir()),
      sourceId: typeof req.sourceId === 'string' ? req.sourceId : undefined,
    });
  });

  disposers.push(
    reg.action<[unknown?], PickedImportFile[]>({
      channel: VISUAL_STUDIO_IPC_CHANNELS.codexPickLocalFiles,
      auth: 'frame-only',
      sandboxWrite: 'allow',
      handler: async ({ event }, raw) => {
        const req = asRecord(raw);
        const pickMode = req.mode === 'directory' ? 'directory' : 'files';
        const dialogPromise = openNativeDialog(
          event,
          pickMode === 'directory'
            ? { properties: ['openDirectory'] }
            : {
                properties: ['openFile', 'multiSelections'],
                filters: expandLinuxCaseInsensitiveFilters([
                  {
                    name: 'Personal Prompt Codex',
                    extensions: PERSONAL_CODEX_SUPPORTED_EXTENSIONS.map((e) =>
                      e.replace(/^\./, ''),
                    ),
                  },
                ]),
              },
        );
        if (!dialogPromise) return [];
        const result = await dialogPromise;
        if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0)
          return [];
        const allowedDir = resolveVisualProjectDir(event, req);
        const senderId = event.sender.id;
        const validatedRealPaths =
          pickMode === 'directory'
            ? [
                validatePickedLocalImportDirectory(
                  result.filePaths[0]!,
                  'personal codex directory',
                  allowedDir,
                ),
              ]
            : result.filePaths
                .slice(0, MAX_CODEX_PICK_BATCH)
                .map((picked) =>
                  validatePickedLocalImportFile(
                    picked,
                    ALLOWED_CODEX_PICK_EXTS,
                    'personal codex',
                    allowedDir,
                  ),
                );
        return validatedRealPaths.map((realPath) => {
          const grant = authorizeLocalCodexPath(realPath, { senderId });
          return {
            grantId: grant.grantId,
            filePath: grant.filePath,
            name: path.basename(grant.filePath),
          };
        });
      },
    }),
  );

  handle(VISUAL_STUDIO_IPC_CHANNELS.codexImportLocal, async (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    return importLocalCodex(raw as PersonalCodexImportRequest, {
      ...buildCodexScopeOpts(event, raw),
      requireGrant: true,
      senderId: event?.sender?.id,
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.codexListSources, (event, raw) =>
    listCodexSources(buildCodexScopeOpts(event, raw)),
  );

  handle(VISUAL_STUDIO_IPC_CHANNELS.codexToggleSource, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const sourceId = String(req.sourceId ?? '').trim();
    if (!sourceId) throw new Error('codex:toggle-source requires sourceId');
    return toggleCodexSource(sourceId, req.enabled === true, buildCodexScopeOpts(event, raw));
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.codexRemoveSource, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const sourceId = typeof raw === 'string' ? raw.trim() : String(req.sourceId ?? '').trim();
    if (!sourceId) throw new Error('codex:remove-source requires sourceId');
    return removeCodexSource(sourceId, buildCodexScopeOpts(event, raw));
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.codexDelete, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const sourceId = typeof raw === 'string' ? raw.trim() : String(req.sourceId ?? '').trim();
    if (!sourceId) throw new Error('visual-codex:delete requires sourceId');
    return removeCodexSource(sourceId, buildCodexScopeOpts(event, raw));
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.creditsList, () =>
    getDictionaryService().listCreditsAttributions(),
  );

  // ── 8. Visual Director & Cover Studio ──

  const resolveDirectorProjectId = (
    event: Electron.IpcMainInvokeEvent,
    raw: unknown,
    actionLabel: string,
    allowDefaultFallback: boolean,
  ): string => {
    const req = asRecord(raw);
    const rawId =
      typeof raw === 'string'
        ? raw.trim()
        : typeof req.projectId === 'string'
          ? req.projectId.trim()
          : '';
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: rawId || undefined,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_DIRECTOR_CROSS_PROJECT_FORBIDDEN',
      actionLabel,
    });
    if (scope.projectId) return scope.projectId;
    if (allowDefaultFallback && !scope.watchedDir) return 'default';
    throw new Error(
      `VISUAL_DIRECTOR_PROJECT_REQUIRED: ${actionLabel}需要绑定有效的项目 projectId。`,
    );
  };

  handle(VISUAL_STUDIO_IPC_CHANNELS.directorAssess, (event, raw) => {
    assertNotShowcaseSandboxVisualBilling(raw, event);
    const req = asRecord(raw);
    const projectId = resolveDirectorProjectId(event, raw, '评估导演计划', false);
    const lockedPack = resolveLockedPackForIpc(event, req, projectId);
    const rawInput = raw as VisualDirectorAssessmentInput;
    const input: VisualDirectorAssessmentInput = {
      ...rawInput,
      projectId,
      bookStyleKitLocked: Boolean(rawInput.bookStyleKitLocked || lockedPack),
      ...(lockedPack ? { lockedStylePack: lockedPack } : {}),
    };
    const engine = getDirectorEngine(projectId);
    const plan = engine.assess(input);
    cachedPlans.set(projectId, plan);
    broadcastVisualEvent(
      VISUAL_STUDIO_EVENT_CHANNELS.directorUpdated,
      {
        projectId,
        planId: plan.planId,
        candidateCount: plan.candidates.length,
        scheduledCount: plan.executionOrder.length,
      },
      { projectId },
    );
    return plan;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.directorGetPlan, (event, raw) => {
    const projectId = resolveDirectorProjectId(event, raw, '读取导演计划', false);
    return resolveDirectorPlanView(projectId, raw, getDirectorEngine, directorEngines, cachedPlans);
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.directorSetPolicy, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const projectId = resolveDirectorProjectId(event, raw, '更新导演策略', true);
    const policy: VisualDirectorPolicy = visualDirectorPolicySchema.parse(req.policy);
    const engine = getDirectorEngine(projectId);
    return { projectId, policy: engine.setPolicy(policy) };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.directorSetCadence, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const projectId = resolveDirectorProjectId(event, raw, '更新导演节奏', true);
    const cadencePreset: VisualCadencePreset = visualCadencePresetSchema.parse(req.cadencePreset);
    const engine = getDirectorEngine(projectId);
    return { projectId, cadencePreset: engine.setCadencePreset(cadencePreset) };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.directorDismissCandidate, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const projectId = resolveDirectorProjectId(event, raw, '忽略导演候选项', true);
    const candidateId = String(req.candidateId ?? '').trim();
    if (!candidateId) throw new Error('visual-director:dismiss-candidate requires candidateId');
    getDirectorEngine(projectId).dismissCandidate(candidateId);
    return { ok: true, projectId, candidateId };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.coverProposeSchemes, (event, raw) => {
    const req = asRecord(raw);
    const milestone = (req.milestone as CoverLayoutSpec['milestone']) ?? 'milestone_a_concept';
    const lockedPack =
      req.skipLockedStylePack === true ? null : resolveLockedPackForIpc(event, req);
    return proposeCoverCompositionSchemes({
      milestone,
      preferredPlatform: req.preferredPlatform as CoverPlatformPreset | undefined,
      titleRenderMode: req.titleRenderMode as CoverLayoutSpec['titleRenderMode'] | undefined,
      titlePosition:
        req.titlePosition === 'bottom' ? 'bottom' : req.titlePosition === 'top' ? 'top' : undefined,
      aspectRatio:
        typeof req.aspectRatio === 'string'
          ? (req.aspectRatio as CoverLayoutSpec['aspectRatio'])
          : undefined,
      width: typeof req.width === 'number' && Number.isFinite(req.width) ? req.width : undefined,
      height:
        typeof req.height === 'number' && Number.isFinite(req.height) ? req.height : undefined,
      bookTitle: typeof req.bookTitle === 'string' ? req.bookTitle : undefined,
      genre: typeof req.genre === 'string' ? req.genre : undefined,
      tone: typeof req.tone === 'string' ? req.tone : undefined,
      engine: typeof req.engine === 'string' ? req.engine : undefined,
      ...(lockedPack ? { lockedStylePack: lockedPack } : {}),
    });
  });

  handle(
    VISUAL_STUDIO_IPC_CHANNELS.coverRenderComposite,
    async (event, raw): Promise<CoverRenderCompositeResult> => {
      const renderedAt = new Date().toISOString();
      const rawRec = asRecord(raw);
      const fallbackTitle = typeof rawRec.titleText === 'string' ? rawRec.titleText : '';
      const fallbackAuthor = typeof rawRec.authorText === 'string' ? rawRec.authorText : '';
      const fallbackSubtitle = typeof rawRec.subtitleText === 'string' ? rawRec.subtitleText : '';
      const fallbackBgId =
        typeof rawRec.backgroundAssetId === 'string' && rawRec.backgroundAssetId.trim()
          ? rawRec.backgroundAssetId.trim()
          : null;

      try {
        assertNotShowcaseSandboxVisualWrite(raw, event);
        const parsed = coverRenderCompositeInputSchema.parse(raw);
        const milestone = parsed.milestone ?? 'milestone_a_concept';
        const titleRenderMode = parsed.titleRenderMode ?? 'konva_vector_overlay_no_text';
        const schemes = proposeCoverCompositionSchemes({
          milestone,
          preferredPlatform: parsed.preferredPlatform,
          titleRenderMode,
          titlePosition: parsed.titlePosition,
          aspectRatio: parsed.aspectRatio,
          width: parsed.width,
          height: parsed.height,
        });
        const chosen = schemes.find((s) => s.scheme === parsed.compositionScheme) ?? schemes[0]!;
        const titleText = parsed.titleText ?? '';
        const authorText = parsed.authorText ?? '';
        const subtitleText = parsed.subtitleText ?? '';
        const backgroundAssetId = parsed.backgroundAssetId ?? null;
        const projectPath = parsed.projectPath?.trim()
          ? path.resolve(parsed.projectPath.trim())
          : '';

        const failCover = (error: string): CoverRenderCompositeResult => ({
          ok: false,
          coverSpec: chosen.coverSpec,
          titleText,
          authorText,
          subtitleText,
          backgroundAssetId,
          renderedAt,
          error,
        });

        if (parsed.projectId || projectPath) {
          assertSenderMatchesProjectScope(event, {
            projectId: parsed.projectId,
            projectDir: projectPath || undefined,
            errorCode: 'VISUAL_COVER_CROSS_PROJECT_FORBIDDEN',
            actionLabel: '导出并应用项目封面',
          });
        }

        const grantId = typeof rawRec.grantId === 'string' ? rawRec.grantId : undefined;
        let targetOutputPath = '';
        let insideProject = false;
        let grantedExternal = false;
        if (parsed.outputPath && parsed.outputPath.trim()) {
          const checked = assertSafeCoverCustomOutputPath(parsed.outputPath, projectPath, {
            event,
            grantId,
          });
          targetOutputPath = checked.targetOutputPath;
          insideProject = checked.insideProject;
          grantedExternal = checked.grantedExternal;
        } else if (projectPath) {
          assertWritableSafePath(projectPath);
          const safeScheme = String(chosen.scheme).replace(/[^a-zA-Z0-9_-]/g, '_');
          targetOutputPath = path.resolve(
            projectPath,
            'assets',
            'images',
            'covers',
            `cover-${safeScheme}-${Date.now()}.png`,
          );
          assertWithinProject(projectPath, targetOutputPath);
          insideProject = true;
        } else {
          return failCover(
            '封面合成导出需要指定有效的 projectPath 或 outputPath，已拒绝空返伪成功。',
          );
        }

        let backgroundBytes: Buffer | null = null;
        let backgroundMimeType: string | null = null;
        let inheritedRail: VisualContentRail = 'general';
        if (backgroundAssetId) {
          if (!parsed.projectId || !projectPath) {
            return failCover('使用底图资产合成封面时必须同时提供 projectId 与 projectPath。');
          }
          const authoritativeAllowAdult = resolveAuthoritativeProjectAllowAdult(
            event,
            rawRec,
            parsed.projectId,
          );
          const bgAsset = getVisualAsset(parsed.projectId, backgroundAssetId);
          if (!bgAsset || bgAsset.deletedAt !== null) {
            return failCover(`指定的封面底图资产不存在或已删除：${backgroundAssetId}`);
          }
          if (bgAsset.rail === 'adult_only') {
            if (parsed.setAsProjectCover !== false)
              return failCover(
                'VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN: 成人轨资产禁止作为项目封面写入 project.yaml meta.cover_image。',
              );
            if (!authoritativeAllowAdult)
              return failCover(
                `封面底图资产 "${backgroundAssetId}" 属于成人轨，全龄轨道下禁止使用。`,
              );
          }
          inheritedRail = bgAsset.rail ?? 'general';
          const bgAbs = path.resolve(projectPath, bgAsset.relativePath);
          assertWithinProject(projectPath, bgAbs);
          const bgBuf = await readBufferOrNullAsync(bgAbs);
          if (!bgBuf) return failCover(`封面底图文件缺失：${bgAsset.relativePath}`);
          backgroundBytes = bgBuf;
          backgroundMimeType = bgAsset.mimeType;
        }

        const targetWidth = chosen.coverSpec.width;
        const targetHeight = chosen.coverSpec.height;
        const isNativeTextDualMode = titleRenderMode === 'nai_v5_native_text';
        const { fontPreset, layout } = extractCoverLayoutOverrides(rawRec);
        const renderFn = options.renderCoverCompositePng ?? renderCoverCompositeViaOffscreenWindow;
        const baseRenderReq: CoverCompositeRenderRequest = {
          width: targetWidth,
          height: targetHeight,
          titleText,
          authorText,
          subtitleText,
          backgroundBytes,
          backgroundMimeType,
          ...(fontPreset ? { fontPreset } : {}),
          ...(parsed.preferredPlatform ? { preferredPlatform: parsed.preferredPlatform } : {}),
          titleRenderMode,
          titlePosition: parsed.titlePosition,
          ...(layout ? { layout } : {}),
        };
        const pngBytes = await renderFn(
          isNativeTextDualMode ? { ...baseRenderReq, forceHtmlTextOverlay: true } : baseRenderReq,
        );
        if (!isValidPngBuffer(pngBytes))
          return failCover('封面合成渲染产出为空或非有效 PNG，导出已中止。');
        let cleanBaseOutputPath: string | undefined;
        let cleanBaseBytes: Buffer | undefined;
        if (isNativeTextDualMode) {
          const candidateBasePath = deriveCoverCleanBaseOutputPath(targetOutputPath);
          if (insideProject && projectPath) assertWithinProject(projectPath, candidateBasePath);
          else
            assertSafeCoverCustomOutputPath(candidateBasePath, projectPath, {
              event,
              inheritedExternalGrant: grantedExternal,
            });
          cleanBaseBytes = await renderFn({ ...baseRenderReq, forceHtmlTextOverlay: false });
          if (!isValidPngBuffer(cleanBaseBytes))
            return failCover('纯底图封面渲染产出为空或非有效 PNG，导出已中止。');
          cleanBaseOutputPath = candidateBasePath;
        }

        await ensureDirAsync(path.dirname(targetOutputPath));
        await atomicWriteFileAsync(targetOutputPath, pngBytes);
        const writtenCoverStat = await statOrNullAsync(targetOutputPath);
        if (!writtenCoverStat || writtenCoverStat.size === 0)
          return failCover('封面文件落盘核验失败（文件缺失或为空）。');
        if (cleanBaseOutputPath && cleanBaseBytes) {
          await atomicWriteFileAsync(cleanBaseOutputPath, cleanBaseBytes);
          const writtenBaseStat = await statOrNullAsync(cleanBaseOutputPath);
          if (!writtenBaseStat || writtenBaseStat.size === 0)
            return failCover('纯底图封面文件落盘核验失败（文件缺失或为空）。');
        }

        let registeredAssetId: string | undefined;
        let registeredRelPath: string | undefined;
        let cleanBaseAssetId: string | undefined;
        let cleanBaseRelPath: string | undefined;
        let coverImageRelPath: string | undefined;
        let projectCoverUpdated = false;
        if (parsed.projectId && projectPath && insideProject) {
          const registerCoverFile = (
            filePath: string,
            bytes: Buffer,
            deduplicateBySha256: boolean,
          ) => {
            const relPosix = path.relative(projectPath, filePath).replace(/\\/g, '/');
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            return upsertVisualAsset({
              projectId: parsed.projectId!,
              sha256,
              relativePath: relPosix,
              mimeType: 'image/png',
              byteLength: bytes.byteLength,
              width: targetWidth,
              height: targetHeight,
              originKind: 'poster_export',
              ratingScope: inheritedRail,
              parentAssetId: backgroundAssetId,
              derivationKind: 'variant',
              metadataSource: 'png_text',
              deduplicateBySha256,
            });
          };
          const upserted = registerCoverFile(targetOutputPath, pngBytes, !isNativeTextDualMode);
          registeredAssetId = upserted.asset.assetId;
          registeredRelPath = upserted.asset.relativePath;
          if (cleanBaseOutputPath && cleanBaseBytes) {
            const baseUpserted = registerCoverFile(cleanBaseOutputPath, cleanBaseBytes, false);
            cleanBaseAssetId = baseUpserted.asset.assetId;
            cleanBaseRelPath = baseUpserted.asset.relativePath;
          }
          const shouldSetAsProjectCover = parsed.setAsProjectCover !== false;
          const isShowcase =
            parsed.projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
            resolveExecutionPolicy({ event, projectId: parsed.projectId, projectDir: projectPath })
              .mode === 'showcase-readonly';
          if (
            shouldSetAsProjectCover &&
            !isShowcase &&
            registeredRelPath &&
            inheritedRail !== 'adult_only'
          ) {
            const written = await persistProjectCoverImageUnderLock({
              projectDir: projectPath,
              projectId: parsed.projectId,
              relativeCoverPath: registeredRelPath,
              assetId: registeredAssetId,
            });
            projectCoverUpdated = written.updated;
            if (written.updated) coverImageRelPath = written.coverImageRelPath;
          }
          broadcastVisualEvent(
            VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
            {
              projectId: parsed.projectId,
              assetId: upserted.asset.assetId,
              ...(coverImageRelPath ? { coverImageRelPath } : {}),
            },
            { projectId: parsed.projectId, adultOnly: inheritedRail === 'adult_only' },
          );
        }

        return {
          ok: true,
          coverSpec: chosen.coverSpec,
          titleText,
          authorText,
          subtitleText,
          backgroundAssetId,
          outputPath: targetOutputPath,
          ...(registeredAssetId ? { assetId: registeredAssetId } : {}),
          ...(registeredRelPath ? { relativePath: registeredRelPath } : {}),
          ...(coverImageRelPath ? { coverImageRelPath } : {}),
          ...(projectCoverUpdated ? { projectCoverUpdated } : {}),
          ...(cleanBaseOutputPath && cleanBaseBytes
            ? {
                cleanBaseOutputPath,
                ...(cleanBaseRelPath ? { cleanBaseRelativePath: cleanBaseRelPath } : {}),
                ...(cleanBaseAssetId ? { cleanBaseAssetId } : {}),
                titledOutputPath: targetOutputPath,
                ...(registeredRelPath ? { titledRelativePath: registeredRelPath } : {}),
                ...(registeredAssetId ? { titledAssetId: registeredAssetId } : {}),
                dualOutputs: {
                  cleanBase: {
                    outputPath: cleanBaseOutputPath,
                    ...(cleanBaseRelPath ? { relativePath: cleanBaseRelPath } : {}),
                    ...(cleanBaseAssetId ? { assetId: cleanBaseAssetId } : {}),
                    byteLength: cleanBaseBytes.byteLength,
                  },
                  titled: {
                    outputPath: targetOutputPath,
                    ...(registeredRelPath ? { relativePath: registeredRelPath } : {}),
                    ...(registeredAssetId ? { assetId: registeredAssetId } : {}),
                    byteLength: pngBytes.byteLength,
                  },
                },
              }
            : {}),
          byteLength: pngBytes.byteLength,
          width: targetWidth,
          height: targetHeight,
          ...(parsed.compiledPrompt ? { compiledPrompt: parsed.compiledPrompt } : {}),
          ...(parsed.negativePrompt ? { negativePrompt: parsed.negativePrompt } : {}),
          ...(parsed.estimatedAnlas !== undefined ? { estimatedAnlas: parsed.estimatedAnlas } : {}),
          renderedAt,
        };
      } catch (err) {
        return {
          ok: false,
          titleText: fallbackTitle,
          authorText: fallbackAuthor,
          subtitleText: fallbackSubtitle,
          backgroundAssetId: fallbackBgId,
          renderedAt,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(VISUAL_STUDIO_IPC_CHANNELS.coverSafeAreaPresets, () => ({
    opusFreeSpec: COVER_OPUS_FREE_SPEC,
    platforms: BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  }));

  // ── 9. Publish Pipeline & Poster Export & Optional Local Tools (Never Bundled) ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.publishRun, async (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const publishRequest = visualPublishPipelineRequestSchema.parse(req.request ?? req);
    if (publishRequest.outputDir.includes('\0'))
      throw new Error('visual-publish:run outputDir is invalid');
    const resolvedOut = path.resolve(publishRequest.outputDir);
    assertWritableSafePath(resolvedOut);
    const rawProjectDir = extractProjectDirFromReq(req);
    const projectPath = rawProjectDir ? path.resolve(rawProjectDir) : '';
    if (!projectPath) throw new Error('visual-publish:run requires projectPath');
    assertWritableSafePath(projectPath);
    const reqProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    if (reqProjectId && reqProjectId !== publishRequest.projectId) {
      throw new Error(
        `VISUAL_PUBLISH_CROSS_PROJECT_FORBIDDEN: 请求 projectId 与发布任务项目 ${publishRequest.projectId} 不一致。`,
      );
    }
    checkScope(
      event,
      'VISUAL_PUBLISH_CROSS_PROJECT_FORBIDDEN',
      '执行视觉发布流水线',
      publishRequest.projectId,
      projectPath,
    );
    assertWithinProject(projectPath, resolvedOut);
    assertNotInternalProjectMetadataPath(resolvedOut, projectPath);

    const requestedExportScope =
      req.exportScope === 'full_archive' || req.exportScope === 'public_only'
        ? req.exportScope
        : undefined;
    const exportCtx = resolveAuthoritativeManuscriptExportContext({
      event,
      projectId: publishRequest.projectId,
      projectPath,
      requestedExportScope,
    });
    const authoritativeAllowAdult =
      exportCtx.allowAdult &&
      (exportCtx.bookDistributionProfile === 'dual_track_hybrid'
        ? requestedExportScope === 'full_archive'
        : resolveAuthoritativeProjectAllowAdult(
            event,
            { ...req, projectPath, projectId: publishRequest.projectId },
            publishRequest.projectId,
          ));
    const isPublicRelease =
      publishRequest.metadataPolicy === 'wipe_all_for_public_release' ||
      req.publicOnlyRedaction === true ||
      requestedExportScope === 'public_only' ||
      !authoritativeAllowAdult;
    const excludeForceBlur = isPublicRelease || req.excludeForceBlur === true;

    // P1-17 & R17: reject fake `'cover-asset'`, filter soft-deleted, Fail-Closed on adult_only,
    // and exclude `blurOverride === 'force_blur'` / `adult_only` in public release strategies.
    const eligibleSourceAssetIds: string[] = [];
    for (const assetId of publishRequest.sourceAssetIds) {
      const asset = getVisualAsset(publishRequest.projectId, assetId);
      if (assetId === 'cover-asset' && (!asset || asset.deletedAt !== null)) {
        throw new Error('缺少真实封面资产，已拒绝伪造占位资产 "cover-asset" 进入发布流水线。');
      }
      if (!asset || asset.deletedAt !== null) continue;
      if (asset.rail === 'adult_only' && !authoritativeAllowAdult) {
        throw new Error(`Visual asset "${assetId}" is restricted to adult_only rating track`);
      }
      if (
        (isPublicRelease && asset.rail === 'adult_only') ||
        (excludeForceBlur && asset.blurOverride === 'force_blur')
      )
        continue;
      eligibleSourceAssetIds.push(assetId);
    }

    if (eligibleSourceAssetIds.length === 0) {
      throw new Error('没有可发布的有效视觉资产（待发布资产已被软删、标记公开隐藏或不存在）。');
    }

    const filteredRequest = {
      ...publishRequest,
      outputDir: resolvedOut,
      sourceAssetIds: eligibleSourceAssetIds,
    };

    const deps: RunVisualPublishPipelineDependencies = {
      projectPath,
      resolveAsset: (projectId, assetId) => {
        const asset = getVisualAsset(projectId, assetId);
        if (!asset || asset.deletedAt !== null) return null;
        if (asset.rail === 'adult_only' && !authoritativeAllowAdult) {
          throw new Error(`Visual asset "${assetId}" is restricted to adult_only rating track`);
        }
        if (
          (isPublicRelease && asset.rail === 'adult_only') ||
          (excludeForceBlur && asset.blurOverride === 'force_blur')
        )
          return null;
        return asset;
      },
      bookTitle: typeof req.bookTitle === 'string' ? req.bookTitle : undefined,
      volumeIndex:
        typeof req.volumeIndex === 'number' || typeof req.volumeIndex === 'string'
          ? req.volumeIndex
          : undefined,
      subjectNameByAssetId:
        req.subjectNameByAssetId && typeof req.subjectNameByAssetId === 'object'
          ? (req.subjectNameByAssetId as Readonly<Record<string, string>>)
          : undefined,
      runUpscaler:
        options.runUpscaler ?? createLocalVisualUpscalerRunner(getToolManager, getToolsRootDir),
    };
    return runVisualPublishPipeline(filteredRequest, deps);
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.publishExportPoster, async (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const spec = visualPosterExportSpecSchema.parse(req.spec ?? req);
    const reqProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const scope = checkScope(
      event,
      'VISUAL_PUBLISH_CROSS_PROJECT_FORBIDDEN',
      '导出角色海报',
      reqProjectId,
      extractProjectDirFromReq(req),
    );
    const projectId = scope.projectId ?? 'default';
    const bookTitle = String(req.bookTitle ?? req.projectTitle ?? 'Closure');
    const resolvedProjectDir = scope.projectDir ?? resolveVisualProjectDir(event, req);
    const requestedExportScope =
      req.exportScope === 'full_archive' || req.exportScope === 'public_only'
        ? req.exportScope
        : spec.publicOnlyRedaction === false
          ? 'full_archive'
          : 'public_only';
    const allowAdult = resolvedProjectDir
      ? resolveAuthoritativeManuscriptExportContext({
          event,
          projectId,
          projectPath: resolvedProjectDir,
          requestedExportScope,
        }).allowAdult
      : resolveAuthoritativeProjectAllowAdult(event, req, projectId);
    const publicOnlyRedaction =
      !allowAdult ||
      spec.publicOnlyRedaction !== false ||
      spec.metadataPolicy === 'wipe_all_for_public_release';
    const { sanitizedNodes, sanitizedSlots, authorizedPathByKey } = sanitizePosterExportInputs({
      projectId,
      projectPath: resolvedProjectDir,
      allowAdult,
      publicOnlyRedaction,
      rawNodes: req.nodes,
      rawSlots: req.slots,
    });

    let metadata: Record<string, unknown>;
    let renderSlots: Array<{
      subjectId: string;
      label: string;
      relativePath: string | null;
      avatarMode: 'authored' | 'history_stage' | 'belief_disguise' | 'text_only';
    }> = [];

    if (
      spec.posterKind === 'character_graph' &&
      sanitizedNodes.length > 0 &&
      req.context &&
      typeof req.context === 'object'
    ) {
      const ctxRec = req.context as Record<string, unknown>;
      const normalizedContext = {
        mode: ctxRec.mode === 'history' || ctxRec.mode === 'belief' ? ctxRec.mode : 'authored',
        storyTimeRef: typeof ctxRec.storyTimeRef === 'string' ? ctxRec.storyTimeRef : 'current',
        povRef: typeof ctxRec.povRef === 'string' ? ctxRec.povRef : 'author',
      } as Parameters<typeof buildCharacterGraphPosterMetadata>[0]['context'];
      const graphMeta = buildCharacterGraphPosterMetadata({
        projectId,
        bookTitle,
        context: normalizedContext,
        nodes: sanitizedNodes as unknown as Parameters<
          typeof buildCharacterGraphPosterMetadata
        >[0]['nodes'],
        resolutions: Array.isArray(req.resolutions)
          ? (req.resolutions as readonly PolymorphicAvatarResolution[])
          : undefined,
        povCharacterId: typeof req.povCharacterId === 'string' ? req.povCharacterId : null,
        spec,
      });
      metadata = graphMeta as unknown as Record<string, unknown>;
      renderSlots = buildCharacterGraphPosterRenderSlots(
        graphMeta.avatarEntries,
        authorizedPathByKey,
        spec.includeAvatars,
      );
    } else {
      const packMeta = buildVisualPosterPackMetadata({
        projectId,
        bookTitle,
        spec,
        slots: sanitizedSlots,
      });
      metadata = packMeta as unknown as Record<string, unknown>;
      renderSlots = packMeta.avatarSlots.map((slot) => ({
        subjectId: slot.subjectId,
        label: slot.label,
        relativePath: slot.relativePath,
        avatarMode: slot.avatarMode,
      }));
    }

    // P1-9: Render and persist a real poster image file when outputPath or projectPath is available
    const rawOutputPath =
      typeof req.outputPath === 'string' && req.outputPath.trim() ? req.outputPath.trim() : '';
    const ext = spec.format === 'jpeg' ? 'jpg' : 'png';
    const allowedPosterExts = spec.format === 'jpeg' ? ['.jpg', '.jpeg'] : ['.png'];
    const packId = String(metadata.packId ?? `poster-${Date.now()}`);
    let targetOutputPath = '';
    let insideProject = false;
    if (rawOutputPath) {
      const checked = assertSafeCoverCustomOutputPath(rawOutputPath, resolvedProjectDir ?? '', {
        allowedExtensions: allowedPosterExts,
        label: '海报',
        event,
        grantId: typeof req.grantId === 'string' ? req.grantId : undefined,
      });
      targetOutputPath = checked.targetOutputPath;
      insideProject = checked.insideProject;
    } else if (resolvedProjectDir) {
      assertWritableSafePath(resolvedProjectDir);
      targetOutputPath = path.resolve(
        resolvedProjectDir,
        'assets',
        'images',
        'posters',
        `${packId}.${ext}`,
      );
      assertWithinProject(resolvedProjectDir, targetOutputPath);
      insideProject = true;
    }

    if (targetOutputPath) {
      const renderFn = options.renderPosterImage ?? renderVisualPosterImageBuffer;
      const rendered = await renderFn({
        bookTitle,
        spec,
        slots: renderSlots,
        projectPath: resolvedProjectDir,
      });
      await ensureDirAsync(path.dirname(targetOutputPath));
      await atomicWriteFileAsync(targetOutputPath, rendered.bytes);
      const relativePath =
        resolvedProjectDir && insideProject
          ? path.relative(resolvedProjectDir, targetOutputPath).replace(/\\/g, '/')
          : undefined;
      return {
        ...metadata,
        ok: true,
        outputPath: targetOutputPath,
        ...(relativePath ? { relativePath } : {}),
        mimeType: rendered.mimeType,
        width: rendered.width,
        height: rendered.height,
        byteLength: rendered.bytes.byteLength,
      };
    }

    return metadata;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.publishToolsStatus, () => {
    const profileDir = getProfileDir();
    return {
      tools: getToolManager().listToolStatuses(getToolsRootDir()),
      autoMosaicsHook: readAutoMosaicsExternalHookConfig(profileDir),
    };
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.publishToolDownload, async (_event, raw) => {
    const req = asRecord(raw);
    const descRec = asRecord(req.descriptor);
    // Main-process authoritative manifest strictly owns URL/SHA-256: reject/ignore renderer downloadUrl/sha256.
    const toolId: OptionalLocalVisualToolId = optionalLocalVisualToolIdSchema.parse(
      typeof raw === 'string' ? raw : (req.toolId ?? descRec.toolId),
    );
    return getToolManager().downloadToolById(toolId, {
      toolsRootDir: getToolsRootDir(),
      explicitUserConfirmed: req.explicitUserConfirmed === true,
      onProgress: (progress) => {
        broadcastVisualEvent(VISUAL_STUDIO_EVENT_CHANNELS.toolDownloadProgress, progress);
      },
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.publishToolCancel, (_event, raw) => {
    const req = asRecord(raw);
    const toolId: OptionalLocalVisualToolId = optionalLocalVisualToolIdSchema.parse(
      typeof raw === 'string' ? raw : req.toolId,
    );
    return { toolId, cancelled: getToolManager().cancelDownload(toolId) };
  });

  disposers.push(
    registerVisualPublishToolPickIpc({
      getToolManager,
      getToolsRootDir,
      openNativeDialog,
      platform: options.platform,
    }),
    registerVisualStudioEvolutionIpc({
      getProfileDir,
      pipeline,
      getPipelineExecutor,
      readAnlasBalance: options.readAnlasBalance,
    }),
  );

  // ── 10. Manuscript Visual Export Preflight & Bundle ──

  const resolveExportProjectContext = (
    event: Electron.IpcMainInvokeEvent,
    req: Record<string, unknown>,
    resolvedProjectPath: string,
    actionLabel: string,
  ) => {
    const explicitProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    checkScope(
      event,
      'VISUAL_EXPORT_CROSS_PROJECT_FORBIDDEN',
      actionLabel,
      explicitProjectId,
      resolvedProjectPath,
    );
    return resolveAuthoritativeManuscriptExportContext({
      event,
      projectId: explicitProjectId,
      projectPath: resolvedProjectPath,
      requestedExportScope:
        req.exportScope === 'full_archive' || req.exportScope === 'public_only'
          ? req.exportScope
          : undefined,
    });
  };

  handle(VISUAL_STUDIO_IPC_CHANNELS.exportVisualPreflight, async (event, raw) => {
    const custom = options.exportHandlers?.preflight ?? customVisualExportHandlers.preflight;
    if (custom) return custom(raw);
    const input = raw as BuildExportVisualPreflightInput;
    if (!input || typeof input.projectPath !== 'string' || !input.projectPath.trim()) {
      throw new Error('visual-export:preflight requires projectPath');
    }
    const resolvedProjectPath = path.resolve(input.projectPath);
    assertSafePath(resolvedProjectPath);
    const exportCtx = resolveExportProjectContext(
      event,
      asRecord(raw),
      resolvedProjectPath,
      '预检视觉导出',
    );
    const enforcedInput = enforceAuthoritativeExportVisualBindings({
      projectId: exportCtx.projectId,
      allowAdult: exportCtx.allowAdult,
      bookDistributionProfile: exportCtx.bookDistributionProfile,
      exportInput: {
        ...input,
        ...(exportCtx.exportScope ? { exportScope: exportCtx.exportScope } : {}),
      },
    });
    return buildExportVisualPreflightReport(enforcedInput);
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle, async (event, raw) => {
    const custom = options.exportHandlers?.buildBundle ?? customVisualExportHandlers.buildBundle;
    if (custom) return custom(raw);
    const input = raw as BuildManuscriptVisualExportInput;
    if (!input || typeof input.projectPath !== 'string' || !input.projectPath.trim()) {
      throw new Error('visual-export:build-bundle requires projectPath');
    }
    const resolvedProjectPath = path.resolve(input.projectPath);
    assertSafePath(resolvedProjectPath);
    const exportCtx = resolveExportProjectContext(
      event,
      asRecord(raw),
      resolvedProjectPath,
      '构建视觉导出包',
    );
    const enforcedInput = enforceAuthoritativeExportVisualBindings({
      projectId: exportCtx.projectId,
      allowAdult: exportCtx.allowAdult,
      bookDistributionProfile: exportCtx.bookDistributionProfile,
      exportInput: {
        ...input,
        ...(exportCtx.exportScope ? { exportScope: exportCtx.exportScope } : {}),
      },
    }) as BuildManuscriptVisualExportInput;
    return buildManuscriptVisualExport(enforcedInput);
  });

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // Ignore teardown races during app quit.
      }
    }
    disposers.length = 0;
    try {
      dictionaryService?.close();
    } catch {
      // Ignore SQLite close errors during shutdown.
    }
    dictionaryService = null;
    try {
      pipeline.dispose();
    } catch {
      // Ignore pipeline abort teardown errors during shutdown.
    }
    try {
      toolManager?.dispose();
    } catch {
      // Ignore abort teardown errors.
    }
    toolManager = null;
    defaultPipelineExecutor = null;
    directorEngines.clear();
    cachedPlans.clear();
    exploreRounds.clear();
  };
}
