/** Writing rules, presets, leader persona, episode batch review & audit-rescue handlers + IPC. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  existsAsync,
  readTextOrNullAsync,
  removeIfExistsAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import path from 'node:path';
import { createDomainActionRegistrar } from '../../security/domainAction';
import {
  deleteWritingPresetFromHub,
  getEffectiveClosureUserRoot,
  hasAdultStyleCard,
  listWritingPresetsFromHub,
  loadWritingPresetFromHub,
  saveWritingPresetToHub,
  setClosureUserHomeOverride,
} from '../writingPresetHubBridge';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  BUILT_IN_STYLE_SUITES,
  CONTENT_RATING_RUBRIC_VERSION,
  STYLE_STAGE_SLOTS,
  WORKSPACE_DIRECTORY_NAME,
  applyStyleSuiteToConfig,
  auditRescueRequestSchema,
  auditRescueResultSchema,
  buildRecommendedWorldGuardrails,
  createDefaultLeaderPersonaConfig,
  createDefaultWritingRulesConfig,
  episodeBatchReviewReportSchema,
  episodeBatchReviewRequestSchema,
  getStyleSuiteById,
  hasExplicitR18Tag,
  isAdultOnlyAssetCard,
  leaderPersonaConfigSchema,
  parseEpisodeBatchReviewReport,
  preserveChapterFrontmatter,
  projectLeaderPersonaOverrideSchema,
  resolveCanonicalStyleSuiteId,
  resolveEffectiveLeaderPersonaConfig,
  resolveEffectiveVolumeTitleRule,
  shouldExcludeChapterFromTrack,
  summarizeEpisodeBatchBadges,
  validateAuditRescueRevision,
  whiteBoxStyleCardSchema,
  writingPresetSchema,
  writingRulesConfigSchema,
  type AuditRescueGuardReport,
  type AuditRescueRequest,
  type AuditRescueResult,
  type BookDistributionProfile,
  type EpisodeBatchFindingSeverity,
  type EpisodeBatchReviewReport,
  type EpisodeBatchReviewRequest,
  type EpisodeOutline,
  type EffectiveRatingTrack,
  type LeaderPersonaConfig,
  type NativeReadContext,
  type ProjectLeaderPersonaOverride,
  type StyleStageSlot,
  type VolumeChapterTitleRule,
  type WhiteBoxStyleCard,
  type WritingPreset,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  applyAuditRescueCandidates,
  resolveTaskModel,
  runAuditRescue,
  runEpisodeBatchReviewWithGuardrails,
  sanitizePersonaQuirksFromText,
  setLeaderPersonaProvider,
  type EpisodeBatchReviewInput,
  type OutlineOverviewSnapshot,
  type WorldSettingSnapshot,
} from '@closure/desktop-agent';
type AuditRescueGenerateCandidateContext = Parameters<
  NonNullable<NonNullable<Parameters<typeof runAuditRescue>[1]>['generateCandidate']>
>[0];
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  commitChapterWriteUnlocked,
  registerSelfWriteBestEffort,
} from '../../fs/chapterCommitKernel';
import { getScopePrefs } from '@closure/media-research/imageStudio/communityDictionaryDownloader';
import { getLogger } from '@closure/shell-core/logger';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { resolveSessionTrackScope } from '../dualTrackShellHelpers';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
  readProjectChapterTrackMetadata,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { confirmProjectWritingStyleSync } from './styleConfirmationSync';
import { effectApplied, effectNoOp } from './effectEvidence';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import type { ToolHandler } from './types';

export type ProjectContentMode = 'all_ages' | 'r18';
export { confirmProjectWritingStyleSync };
export type WritingPresetScopeOptions =
  | string
  | { projectDir?: string; projectPath?: string; allowAdult?: boolean; chapterId?: string }
  | undefined;

export interface ContentModeSwitchConfirmationPayload {
  ok: false;
  requiresConfirmation: true;
  code: 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED';
  fromMode: ProjectContentMode;
  toMode: ProjectContentMode;
  fromProfile: BookDistributionProfile;
  toProfile: BookDistributionProfile;
  existingChapterCount: number;
  impacts: string[];
  proposedRules: WritingRulesConfig;
}

export type SaveProjectWritingRulesResult =
  | { ok: true; rules: WritingRulesConfig; modeSwitched: boolean; contentMode: ProjectContentMode }
  | ContentModeSwitchConfirmationPayload;

export interface EpisodeBatchReviewContext {
  projectDir: string;
  request: EpisodeBatchReviewRequest;
  episodes: Array<Record<string, unknown>>;
  projectDoc: Record<string, unknown> | null;
  writingRules: WritingRulesConfig;
}
export type EpisodeBatchReviewerRunner = (
  context: EpisodeBatchReviewContext,
) => Promise<EpisodeBatchReviewReport | string | null | undefined>;
export interface AuditRescueExecutionContext {
  projectDir: string;
  request: AuditRescueRequest;
  chapterText: string;
  writingRules: WritingRulesConfig;
}
export type AuditRescueRunner = (
  context: AuditRescueExecutionContext,
) => Promise<Pick<AuditRescueResult, 'anchors' | 'candidates'> | null | undefined>;

const SETTINGS_DIR = 'settings';
const WRITING_RULES_FILENAME = 'writing-rules.json';
const PROJECT_LEADER_PERSONA_FILENAME = 'leader-persona.json';
const GLOBAL_LEADER_PERSONA_REL_PATH = path.join('user', 'leader-persona.json');
const PRE_AUDIT_UNCUT_SUBDIR = path.join('snapshots', 'pre_audit_uncut');

let episodeBatchReviewerOverride: EpisodeBatchReviewerRunner | null = null;
let auditRescueRunnerOverride: AuditRescueRunner | null = null;

export function _setClosureUserHomeForTest(dir: string | null): void {
  setClosureUserHomeOverride(dir);
}
export function _setEpisodeBatchReviewerForTest(runner: EpisodeBatchReviewerRunner | null): void {
  episodeBatchReviewerOverride = runner;
}
export function _setAuditRescueRunnerForTest(runner: AuditRescueRunner | null): void {
  auditRescueRunnerOverride = runner;
}
export function getClosureUserRoot(): string {
  return getEffectiveClosureUserRoot();
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function deepMergePlain(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    const prev = out[key];
    out[key] = isPlainObject(prev) && isPlainObject(val) ? deepMergePlain(prev, val) : val;
  }
  return out;
}
async function runUnderProjectLock<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
  return isProjectLockHeld(projectDir) ? fn() : withProjectLock(projectDir, fn);
}

// ── 1. Content Mode Mapping & Project Writing Rules Persistence ──
export function contentModeOfProfile(profile: BookDistributionProfile): ProjectContentMode {
  return profile === 'adult_native_r18' ? 'r18' : 'all_ages';
}
export function parseProjectContentMode(raw: unknown): ProjectContentMode | undefined {
  return raw === 'all_ages' || raw === 'r18' ? raw : undefined;
}
export function createDefaultWritingRulesConfigForMode(
  mode: ProjectContentMode,
): WritingRulesConfig {
  return createDefaultWritingRulesConfig({
    bookDistributionProfile: mode === 'r18' ? 'adult_native_r18' : 'public_serialized',
    publicPlatformCeiling: { sex: 'S2', violence: 'V2' },
    updatedAt: new Date().toISOString(),
  });
}

export function applyInitialProjectContentModeToDoc(
  doc: Record<string, unknown>,
  mode: ProjectContentMode,
): void {
  const meta = isPlainObject(doc.meta) ? doc.meta : {};
  doc.meta = meta;
  meta.content_rating = {
    sex: mode === 'r18' ? 'S4' : 'S1',
    violence: 'V2',
    r18: mode === 'r18',
    rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
    origin: 'manual',
    updatedAt: new Date().toISOString(),
  };
  const currentTags = Array.isArray(meta.tags)
    ? meta.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  if (mode === 'r18') {
    if (!hasExplicitR18Tag(currentTags)) meta.tags = [...currentTags, 'R18'];
  } else {
    const cleaned = currentTags.filter((tag) => !hasExplicitR18Tag([tag]));
    if (cleaned.length > 0) meta.tags = cleaned;
    else delete meta.tags;
  }
}

export function hasConfiguredWorldGuardrails(raw: unknown): boolean {
  return (
    isPlainObject(raw) &&
    Object.keys(raw).some((key) => raw[key] !== undefined && raw[key] !== null)
  );
}

export function ensureRecommendedWorldGuardrailsOnDoc(
  doc: Record<string, unknown>,
  mode: ProjectContentMode,
): boolean {
  const currentWorldSetting = isPlainObject(doc.world_setting) ? doc.world_setting : {};
  if (
    hasConfiguredWorldGuardrails(currentWorldSetting.world_guardrails) ||
    hasConfiguredWorldGuardrails(doc.world_guardrails)
  )
    return false;
  const brief = isPlainObject(doc.creative_brief) ? doc.creative_brief : {};
  const meta = isPlainObject(doc.meta) ? doc.meta : {};
  const rawGenreTags = Array.isArray(brief.genre_tags)
    ? brief.genre_tags
    : Array.isArray(brief.genreTags)
      ? brief.genreTags
      : undefined;
  const genreTags = rawGenreTags?.filter(
    (t): t is string => typeof t === 'string' && t.trim().length > 0,
  );
  const pickStr = (...vals: unknown[]) =>
    vals.find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const genre = pickStr(brief.genre, meta.genre);
  const audience = pickStr(brief.audience);
  const powerSystemType = pickStr(brief.power_system_type, brief.powerSystemType);
  const recommended = buildRecommendedWorldGuardrails({
    bookDistributionProfile: mode === 'r18' ? 'adult_native_r18' : 'public_serialized',
    contentMode: mode,
    ...(genreTags?.length ? { genreTags } : {}),
    ...(genre ? { genre } : {}),
    ...(audience ? { audience } : {}),
    ...(powerSystemType ? { powerSystemType } : {}),
  });
  doc.world_setting = {
    locations: [],
    rules: [],
    power_structures: [],
    taboos: [],
    visual_language: [],
    tone_rules: [],
    open_questions: [],
    ...currentWorldSetting,
    world_guardrails: recommended,
  };
  return true;
}

function getProjectWritingRulesPath(projectDir: string): string {
  const target = path.join(projectDir, SETTINGS_DIR, WRITING_RULES_FILENAME);
  assertWithinProject(projectDir, target);
  return target;
}

async function inferFallbackContentModeFromProjectDoc(
  projectDir: string,
): Promise<ProjectContentMode> {
  try {
    const { loadProject } = await import('../../sync');
    const doc = loadProject(projectDir) as Record<string, unknown> | null;
    if (!doc || !isPlainObject(doc.meta)) return 'all_ages';
    if (isPlainObject(doc.meta.content_rating) && doc.meta.content_rating.r18 === true)
      return 'r18';
    const tags = Array.isArray(doc.meta.tags)
      ? doc.meta.tags.filter((t): t is string => typeof t === 'string')
      : [];
    if (hasExplicitR18Tag(tags)) return 'r18';
  } catch {
    /* fallback to all_ages */
  }
  return 'all_ages';
}

function countExistingChapters(projectDir: string, doc?: Record<string, unknown> | null): number {
  const chaptersDir = path.join(projectDir, 'chapters');
  let diskCount = 0;
  if (existsSync(chaptersDir)) {
    try {
      diskCount = readdirSync(chaptersDir).filter((name) => name.endsWith('.md')).length;
    } catch {
      diskCount = 0;
    }
  }
  const docChapters = (doc?.novel as { chapters?: unknown[] } | undefined)?.chapters;
  return Math.max(diskCount, Array.isArray(docChapters) ? docChapters.length : 0);
}

/**
 * Initialize `<project>/settings/writing-rules.json` for a newly created project
 * without clobbering an existing rules file. Caller holds project lock if needed.
 */
export function initializeProjectContentModeUnlocked(
  projectDir: string,
  mode: ProjectContentMode,
): WritingRulesConfig {
  const filePath = getProjectWritingRulesPath(projectDir);
  if (existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
      const parsed = writingRulesConfigSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
    } catch {
      // Fall through to initialize fresh rules only if unreadable.
    }
  }
  const initial = createDefaultWritingRulesConfigForMode(mode);
  mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, `${JSON.stringify(initial, null, 2)}\n`, 'utf-8');
  return initial;
}

export async function initializeProjectContentMode(
  projectDir: string,
  mode: ProjectContentMode,
): Promise<WritingRulesConfig> {
  return runUnderProjectLock(projectDir, async () => {
    const rules = initializeProjectContentModeUnlocked(projectDir, mode);
    try {
      const { loadProject, saveProject } = await import('../../sync');
      const doc = loadProject(projectDir) as Record<string, unknown> | null;
      if (doc) {
        const prevMeta = isPlainObject(doc.meta) ? doc.meta : {};
        const prevRating = isPlainObject(prevMeta.content_rating) ? prevMeta.content_rating : null;
        const expectedSex = mode === 'r18' ? 'S4' : 'S1';
        const prevTags = Array.isArray(prevMeta.tags)
          ? prevMeta.tags.filter((t): t is string => typeof t === 'string')
          : [];
        const ratingAlreadyMatches =
          prevRating?.r18 === (mode === 'r18') &&
          prevRating?.sex === expectedSex &&
          (mode === 'r18' ? hasExplicitR18Tag(prevTags) : !hasExplicitR18Tag(prevTags));

        const next = structuredClone(doc) as Record<string, unknown>;
        if (!ratingAlreadyMatches) {
          applyInitialProjectContentModeToDoc(next, mode);
        }
        const guardrailsAdded = ensureRecommendedWorldGuardrailsOnDoc(next, mode);

        if (!ratingAlreadyMatches || guardrailsAdded) {
          if (isPlainObject(next.meta)) {
            next.meta.updated_at = new Date().toISOString();
            next.meta.version = (typeof next.meta.version === 'number' ? next.meta.version : 0) + 1;
          }
          saveProject(projectDir, next as never);
        }
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), projectDir },
        '[writing-rules] optional project.yaml content_rating/world_guardrails sync skipped on init',
      );
    }
    try {
      const { commitProjectCreateNode } = await import('../gitIpc');
      await commitProjectCreateNode(projectDir);
    } catch {
      // Best-effort initial snapshot when repo HEAD is still unborn.
    }
    return rules;
  });
}

export async function loadProjectWritingRules(projectDir: string): Promise<WritingRulesConfig> {
  const filePath = getProjectWritingRulesPath(projectDir);
  if (!existsSync(filePath)) {
    const fallbackMode = await inferFallbackContentModeFromProjectDoc(projectDir);
    return createDefaultWritingRulesConfigForMode(fallbackMode);
  }
  try {
    const parsedJson: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    return writingRulesConfigSchema.parse(parsedJson);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectDir },
      '[writing-rules] failed to parse settings/writing-rules.json, returning mode default',
    );
    const fallbackMode = await inferFallbackContentModeFromProjectDoc(projectDir);
    return createDefaultWritingRulesConfigForMode(fallbackMode);
  }
}

function buildModeSwitchImpacts(
  toMode: ProjectContentMode,
  toProfile: BookDistributionProfile,
  existingChapterCount: number,
): string[] {
  if (toMode === 'r18') {
    return [
      '书籍发行档位将切换至原生 R18 创作（adult_native_r18），关闭公开连载平台机审敏感词提示',
      '项目内容分类标识将同步切换为 R18（S4 / V2），开放 R18 专属流派手册与深度亲密戏引擎设置',
      `既有已写章节（共 ${existingChapterCount} 章）将原样完好保留，不做任何自动改写或覆盖`,
    ];
  }
  return [
    `书籍发行档位将从原生 R18 切换至全年龄向（${toProfile}），启用公开平台机审高频敏感词提示`,
    '后续新规划与新撰写的公开章节将按平台尺度上限收敛，R18 专属流派入口隐藏',
    `既有已写章节（共 ${existingChapterCount} 章）将原样完好保留，绝不静默清洗或删改任何已写正文`,
  ];
}

/** Save `<project>/settings/writing-rules.json` with secondary confirmation across track boundaries. */
export async function saveProjectWritingRules(
  projectDir: string,
  input: unknown,
  options?: { confirmedByUser?: boolean; source?: 'ui' | 'agent_tool' },
): Promise<SaveProjectWritingRulesResult> {
  return runUnderProjectLock(projectDir, async () => {
    const currentRules = await loadProjectWritingRules(projectDir);
    const rawMerged = isPlainObject(input)
      ? deepMergePlain(currentRules as unknown as Record<string, unknown>, input)
      : input;

    if (
      isPlainObject(input) &&
      isPlainObject(input.chapterTitlePolicy) &&
      Object.prototype.hasOwnProperty.call(input.chapterTitlePolicy, 'volumeOverrides') &&
      isPlainObject(rawMerged) &&
      isPlainObject(rawMerged.chapterTitlePolicy)
    ) {
      const incomingVolOverrides = input.chapterTitlePolicy.volumeOverrides;
      if (incomingVolOverrides === null) {
        rawMerged.chapterTitlePolicy = { ...rawMerged.chapterTitlePolicy, volumeOverrides: {} };
      } else if (isPlainObject(incomingVolOverrides)) {
        const currentVolOverrides = isPlainObject(currentRules.chapterTitlePolicy?.volumeOverrides)
          ? (currentRules.chapterTitlePolicy.volumeOverrides as Record<string, unknown>)
          : {};
        const nextVolOverrides: Record<string, unknown> = {};
        for (const [phaseKey, val] of Object.entries(incomingVolOverrides)) {
          if (val === null || val === undefined) continue;
          const prevEntry = currentVolOverrides[phaseKey];
          nextVolOverrides[phaseKey] =
            isPlainObject(prevEntry) && isPlainObject(val) ? deepMergePlain(prevEntry, val) : val;
        }
        rawMerged.chapterTitlePolicy = {
          ...rawMerged.chapterTitlePolicy,
          volumeOverrides: nextVolOverrides,
        };
      }
    }
    if (
      isPlainObject(input) &&
      input.styleConfirmed === undefined &&
      isPlainObject(input.fiveStageStyle) &&
      Object.values(input.fiveStageStyle).some(Boolean) &&
      isPlainObject(rawMerged)
    )
      rawMerged.styleConfirmed = true;
    const validated = writingRulesConfigSchema.parse({
      ...(isPlainObject(rawMerged) ? rawMerged : {}),
      updatedAt: new Date().toISOString(),
    });

    const fromMode = contentModeOfProfile(currentRules.bookDistributionProfile);
    const toMode = contentModeOfProfile(validated.bookDistributionProfile);
    const crossesContentModeBoundary = fromMode !== toMode;
    const hasProjectYaml = await existsAsync(path.join(projectDir, 'project.yaml'));
    let loadedDoc: Record<string, unknown> | null = null;
    try {
      const { loadProject } = await import('../../sync');
      loadedDoc = loadProject(projectDir) as Record<string, unknown> | null;
    } catch {
      loadedDoc = null;
    }
    const allowConfirmedModeSwitch =
      options?.source !== 'agent_tool' && options?.confirmedByUser === true;
    if (crossesContentModeBoundary && !allowConfirmedModeSwitch) {
      const existingChapterCount = countExistingChapters(projectDir, loadedDoc);
      return {
        ok: false,
        requiresConfirmation: true,
        code: 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED',
        fromMode,
        toMode,
        fromProfile: currentRules.bookDistributionProfile,
        toProfile: validated.bookDistributionProfile,
        existingChapterCount,
        impacts: buildModeSwitchImpacts(
          toMode,
          validated.bookDistributionProfile,
          existingChapterCount,
        ),
        proposedRules: validated,
      };
    }

    if (crossesContentModeBoundary && hasProjectYaml && !loadedDoc) {
      throw new Error(
        'PROJECT_YAML_SYNC_FAILED: 无法读取 project.yaml 以同步内容分级，本次未修改写作规则。',
      );
    }

    const filePath = getProjectWritingRulesPath(projectDir);
    await ensureDirAsync(path.dirname(filePath));
    const prevRulesRaw = await readTextOrNullAsync(filePath);
    await registerSelfWriteBestEffort(filePath);
    await atomicWriteFileAsync(filePath, `${JSON.stringify(validated, null, 2)}\n`, 'utf-8');

    if (crossesContentModeBoundary && loadedDoc) {
      try {
        const { saveProject } = await import('../../sync');
        const nextDoc = structuredClone(loadedDoc) as Record<string, unknown>;
        applyInitialProjectContentModeToDoc(nextDoc, toMode);
        if (isPlainObject(nextDoc.meta)) {
          nextDoc.meta.updated_at = new Date().toISOString();
          nextDoc.meta.version =
            (typeof nextDoc.meta.version === 'number' ? nextDoc.meta.version : 0) + 1;
        }
        await registerSelfWriteBestEffort(path.join(projectDir, 'project.yaml'));
        saveProject(projectDir, nextDoc as never);
        try {
          (await import('../../fs/sourceObserver')).reportProjectDocumentSaved(projectDir);
        } catch {
          /* best-effort */
        }
      } catch (err) {
        const errMessage = err instanceof Error ? err.message : String(err);
        try {
          await registerSelfWriteBestEffort(filePath);
          if (prevRulesRaw !== null) {
            await atomicWriteFileAsync(filePath, prevRulesRaw, 'utf-8');
          } else {
            await removeIfExistsAsync(filePath);
          }
        } catch {
          // Best-effort rollback of writing-rules.json if project.yaml sync fails
        }
        getLogger().warn(
          { err: errMessage, projectDir },
          '[writing-rules] project.yaml content_rating mirror failed after mode switch; rolled back writing-rules.json',
        );
        throw new Error(
          `PROJECT_YAML_SYNC_FAILED: project.yaml 内容分级同步失败（已回滚写作规则）：${errMessage}`,
        );
      }
    }

    try {
      (await import('@closure/shell-core/core/toolNotify')).notifyUI({
        type: 'file:changed',
        projectPath: projectDir,
        path: `${SETTINGS_DIR}/${WRITING_RULES_FILENAME}`,
      });
    } catch {
      /* best-effort UI notification */
    }
    return {
      ok: true,
      rules: validated,
      modeSwitched: crossesContentModeBoundary,
      contentMode: toMode,
    };
  });
}

// ── 2. Global Writing Presets (Unified via Preset Hub `kind: 'writing_rules'`) ──

export function isAuthoritativeDualTrackHybridProject(projectDir: string): boolean {
  const resolved = path.resolve(projectDir);
  for (const rel of [
    ['settings', 'writing-rules.json'],
    ['.closure', 'writing-rules.json'],
    ['.orison', 'writing-rules.json'],
  ] as const) {
    const file = path.join(resolved, ...rel);
    if (!existsSync(file)) continue;
    try {
      const profile = (JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>)
        ?.bookDistributionProfile;
      if (typeof profile === 'string' && profile.trim())
        return profile.trim() === 'dual_track_hybrid';
    } catch {
      /* try next candidate */
    }
  }
  return false;
}

function resolveAuthoritativePresetAllowAdult(
  event: unknown,
  scope: WritingPresetScopeOptions,
  mode: 'read' | 'write',
): boolean {
  const rec = isPlainObject(scope) ? scope : {};
  const explicitDir =
    (typeof scope === 'string' && scope.trim()) ||
    (typeof rec.projectPath === 'string' && rec.projectPath.trim()) ||
    (typeof rec.projectDir === 'string' && rec.projectDir.trim()) ||
    undefined;
  const senderEvt = event as { sender?: { id?: number } } | null | undefined;
  const watchedDir = resolveSenderWatchedProjectDirSafe(senderEvt);
  let activeDir: string | undefined;
  if (watchedDir) {
    activeDir = path.resolve(watchedDir);
  } else if (explicitDir) {
    try {
      const resolved = path.resolve(explicitDir);
      assertSafePath(resolved);
      activeDir = resolved;
    } catch {
      return false;
    }
  }
  if (activeDir) {
    if (
      resolveExecutionPolicy({ event: senderEvt, projectDir: activeDir, projectPath: explicitDir })
        .mode === 'showcase-readonly'
    )
      return false;
    if (resolveProjectEffectiveRatingTrack(activeDir).allowAdult) return true;
    return (
      !(typeof rec.chapterId === 'string' && rec.chapterId.trim().length > 0) &&
      isAuthoritativeDualTrackHybridProject(activeDir)
    );
  }
  let globalUnlocked = false;
  try {
    globalUnlocked = getScopePrefs().includeLocalAdultRail === true;
  } catch {
    globalUnlocked = false;
  }
  return (
    resolveProjectEffectiveRatingTrack(undefined, { globalExplicitAllowAdult: globalUnlocked })
      .allowAdult &&
    (mode === 'read'
      ? rec.allowAdult === true
      : rec.allowAdult === undefined || rec.allowAdult === true)
  );
}

export function listWritingPresets(options?: { allowAdult?: boolean }): WritingPreset[] {
  return listWritingPresetsFromHub(options);
}

export function loadWritingPreset(
  presetId: string,
  options?: { allowAdult?: boolean },
): WritingPreset | null {
  return loadWritingPresetFromHub(presetId, options);
}

export function saveWritingPreset(
  input: unknown,
  options?: { allowAdult?: boolean },
): WritingPreset {
  return saveWritingPresetToHub(input, options);
}

export function deleteWritingPreset(
  presetId: string,
  options?: { allowAdult?: boolean },
): { deleted: boolean } {
  return deleteWritingPresetFromHub(presetId, options);
}

// ── 3. Global & Project Leader Persona Persistence ──

function getGlobalLeaderPersonaPath(): string {
  const userRoot = getClosureUserRoot();
  const target = path.join(userRoot, GLOBAL_LEADER_PERSONA_REL_PATH);
  assertWithinProject(userRoot, target);
  return target;
}

function getProjectLeaderPersonaPath(projectDir: string): string {
  const target = path.join(projectDir, SETTINGS_DIR, PROJECT_LEADER_PERSONA_FILENAME);
  assertWithinProject(projectDir, target);
  return target;
}

export function loadGlobalLeaderPersona(): LeaderPersonaConfig {
  const filePath = getGlobalLeaderPersonaPath();
  if (!existsSync(filePath)) {
    return createDefaultLeaderPersonaConfig();
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    return leaderPersonaConfigSchema.parse(raw);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      '[leader-persona] failed to parse global leader-persona.json, returning default',
    );
    return createDefaultLeaderPersonaConfig();
  }
}

function normalizeLeaderPersonaInput(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  if (out.authorTitle === undefined && typeof out.userHonorific === 'string') {
    out.authorTitle = out.userHonorific;
  }
  if (out.quirkLevel === undefined && typeof out.quirkIntensity === 'string') {
    out.quirkLevel = out.quirkIntensity;
  }
  return out;
}

function mergeLeaderPersonaPatch(
  current: LeaderPersonaConfig,
  rawPatch: Record<string, unknown>,
): Record<string, unknown> {
  const normalizedPatch = normalizeLeaderPersonaInput(rawPatch);
  const merged = deepMergePlain(current as unknown as Record<string, unknown>, normalizedPatch);

  const hasExplicitCustomPersonas =
    Object.prototype.hasOwnProperty.call(normalizedPatch, 'customPersonas') &&
    normalizedPatch.customPersonas !== undefined;

  if (hasExplicitCustomPersonas) {
    if (
      Array.isArray(normalizedPatch.customPersonas) &&
      normalizedPatch.customPersonas.length === 0
    ) {
      delete merged.activeCustomPersonaId;
      delete merged.customName;
      delete merged.customPersonaPrompt;
    } else if (
      Array.isArray(normalizedPatch.customPersonas) &&
      normalizedPatch.customPersonas.length > 0 &&
      normalizedPatch.customName === undefined &&
      normalizedPatch.customPersonaPrompt === undefined
    ) {
      const candidateItems = normalizedPatch.customPersonas.filter(isPlainObject);
      const activeId =
        typeof merged.activeCustomPersonaId === 'string' ? merged.activeCustomPersonaId : undefined;
      const activeItem = candidateItems.find((item) => item.id === activeId) ?? candidateItems[0];
      if (activeItem) {
        if (typeof activeItem.name === 'string') merged.customName = activeItem.name;
        if (typeof activeItem.prompt === 'string') merged.customPersonaPrompt = activeItem.prompt;
      }
    }
  } else {
    const hasLegacyPatch =
      typeof normalizedPatch.customName === 'string' ||
      typeof normalizedPatch.customPersonaPrompt === 'string';
    if (current.customPersonas.length === 0) {
      delete merged.customPersonas;
    } else if (hasLegacyPatch) {
      const targetId =
        (typeof merged.activeCustomPersonaId === 'string' && merged.activeCustomPersonaId) ||
        current.activeCustomPersonaId ||
        current.customPersonas[0]!.id;
      const matchedTarget = current.customPersonas.some((item) => item.id === targetId);
      merged.customPersonas = current.customPersonas.map((item, idx) => {
        const isTarget = matchedTarget ? item.id === targetId : idx === 0;
        if (!isTarget) return item;
        return {
          ...item,
          ...(typeof normalizedPatch.customName === 'string' &&
          normalizedPatch.customName.trim().length > 0
            ? { name: normalizedPatch.customName.trim() }
            : {}),
          ...(typeof normalizedPatch.customPersonaPrompt === 'string'
            ? { prompt: normalizedPatch.customPersonaPrompt }
            : {}),
        };
      });
    }
  }

  return merged;
}

export function saveGlobalLeaderPersona(input: unknown): LeaderPersonaConfig {
  const current = loadGlobalLeaderPersona();
  const merged = isPlainObject(input) ? mergeLeaderPersonaPatch(current, input) : input;
  const validated = leaderPersonaConfigSchema.parse(isPlainObject(merged) ? merged : {});
  const filePath = getGlobalLeaderPersonaPath();
  mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, `${JSON.stringify(validated, null, 2)}\n`, 'utf-8');
  return validated;
}

export function loadProjectLeaderPersonaOverride(projectDir: string): ProjectLeaderPersonaOverride {
  const filePath = getProjectLeaderPersonaPath(projectDir);
  if (!existsSync(filePath)) {
    return projectLeaderPersonaOverrideSchema.parse({ mode: 'inherit_global' });
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    return projectLeaderPersonaOverrideSchema.parse(raw);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectDir },
      '[leader-persona] failed to parse project leader-persona.json, returning inherit_global override',
    );
    return projectLeaderPersonaOverrideSchema.parse({ mode: 'inherit_global' });
  }
}

export async function saveProjectLeaderPersonaOverride(
  projectDir: string,
  input: unknown,
): Promise<ProjectLeaderPersonaOverride> {
  return runUnderProjectLock(projectDir, async () => {
    const current = loadProjectLeaderPersonaOverride(projectDir);
    let candidate: unknown = input;
    if (isPlainObject(input)) {
      if (
        input.mode === 'inherit_global' ||
        input.mode === 'override' ||
        isPlainObject(input.overrideConfig)
      ) {
        const nextOverrideCfg = isPlainObject(input.overrideConfig)
          ? mergeLeaderPersonaPatch(
              current.overrideConfig ?? createDefaultLeaderPersonaConfig(),
              input.overrideConfig,
            )
          : current.overrideConfig;
        candidate = {
          ...current,
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(nextOverrideCfg !== undefined ? { overrideConfig: nextOverrideCfg } : {}),
        };
      } else {
        // Convenience flat shape (`{ enabled: true, presetId, authorTitle/userHonorific, ... }`)
        const mode = input.enabled === false ? 'inherit_global' : 'override';
        const baseOverride = current.overrideConfig ?? loadGlobalLeaderPersona();
        const mergedCfg = mergeLeaderPersonaPatch(baseOverride, input);
        candidate = {
          mode,
          overrideConfig: leaderPersonaConfigSchema.parse(mergedCfg),
        };
      }
    }
    const validated = projectLeaderPersonaOverrideSchema.parse(candidate);
    const filePath = getProjectLeaderPersonaPath(projectDir);
    await ensureDirAsync(path.dirname(filePath));
    await registerSelfWriteBestEffort(filePath);
    await atomicWriteFileAsync(filePath, `${JSON.stringify(validated, null, 2)}\n`, 'utf-8');
    try {
      (await import('@closure/shell-core/core/toolNotify')).notifyUI({
        type: 'file:changed',
        projectPath: projectDir,
        path: `${SETTINGS_DIR}/${PROJECT_LEADER_PERSONA_FILENAME}`,
      });
    } catch {
      /* best-effort UI notification */
    }
    return validated;
  });
}

export function resolveProjectEffectiveLeaderPersona(projectDir?: string): LeaderPersonaConfig {
  const globalConfig = loadGlobalLeaderPersona();
  if (!projectDir) {
    return resolveEffectiveLeaderPersonaConfig(globalConfig, null);
  }
  const projectOverride = loadProjectLeaderPersonaOverride(projectDir);
  return resolveEffectiveLeaderPersonaConfig(globalConfig, projectOverride);
}

// ── 4. Workbench Tool 1: `configure_writing_style_and_rules` ──

const CN_DIGIT_MAP: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseVolumeOrdinalToken(token: string): number | undefined {
  const num = Number(token);
  if (Number.isInteger(num) && num > 0) return num;
  return CN_DIGIT_MAP[token];
}

function extractBookTitleSamples(text: string): string[] {
  const samples: string[] = [];
  for (const m of text.matchAll(/《([^》]{1,60})》/g)) {
    const candidate = m[1]?.trim();
    if (candidate && !samples.includes(candidate)) {
      samples.push(candidate);
    }
    if (samples.length >= 5) break;
  }
  return samples;
}

/** Parse natural-language instruction into a structured `WritingRulesConfig` patch. */
function applyNaturalLanguageInstructionToRules(
  base: WritingRulesConfig,
  instruction: string,
): WritingRulesConfig {
  const text = instruction.trim();
  if (!text) return base;
  const next = structuredClone(base);

  // 1. Distribution mode intent (still passes through saveProjectWritingRules's confirmedByUser gate!)
  if (/(?:切换|改[为成]|开启|设为)\s*(?:纯\s*)?R18/i.test(text) || /原生\s*R18/i.test(text)) {
    next.bookDistributionProfile = 'adult_native_r18';
  } else if (/(?:双轨|12\.5\s*番外|主线合规.*番外)/.test(text)) {
    next.bookDistributionProfile = 'dual_track_hybrid';
  } else if (/(?:切换|改[为成]|回到|设为)\s*(?:全年龄|大众连载|公开连载)/.test(text)) {
    next.bookDistributionProfile = 'public_serialized';
  }

  // 2. Per-volume or default chapter title rule (e.g. "第2卷所有章名统一用...比如《沉沦——The Revolution》")
  const samples = extractBookTitleSamples(text);
  const volMatch = /第\s*([0-9]+|[一二三四五六七八九十])\s*卷/.exec(text);
  const phaseIdMatch = /\b(phase[-_][a-zA-Z0-9_-]+|vol[-_][a-zA-Z0-9_-]+)\b/i.exec(text);
  if (samples.length > 0 || /章名|标题规律|起名格式/.test(text)) {
    const antiCloneMode = /统一|固定排式|格式一致/.test(text)
      ? 'fixed_pattern_vary_core'
      : 'diverse_hooks';
    const rule: VolumeChapterTitleRule = {
      enabled: true,
      customRulePrompt: text.slice(0, 500),
      exampleTitles: samples,
      antiCloneMode,
    };
    if (phaseIdMatch?.[1]) {
      const pid = phaseIdMatch[1];
      next.chapterTitlePolicy.volumeOverrides[pid] = {
        ...next.chapterTitlePolicy.volumeOverrides[pid],
        ...rule,
        phaseId: pid,
      };
    } else if (volMatch?.[1]) {
      const ord = parseVolumeOrdinalToken(volMatch[1]);
      const key = ord ? `vol-${ord}` : `vol-${volMatch[1]}`;
      next.chapterTitlePolicy.volumeOverrides[key] = {
        ...next.chapterTitlePolicy.volumeOverrides[key],
        ...rule,
        phaseId: key,
        volumeLabelSnapshot: `第${volMatch[1]}卷`,
      };
    } else {
      next.chapterTitlePolicy.defaultRule = {
        ...next.chapterTitlePolicy.defaultRule,
        ...rule,
      };
    }
  }

  // 3. R18 intimacy preferences
  if (/直白坦诚|不要羞耻雅称|禁雅称/.test(text)) {
    next.adultIntimacy.dictionTier = 'direct_candid';
    next.adultIntimacy.banCringeEuphemismsAndClinicalList = true;
  } else if (/含蓄文学|唯美留白/.test(text)) {
    next.adultIntimacy.dictionTier = 'literary_implicit';
  }
  if (/耳畔|ASMR|喘息声效/i.test(text)) {
    next.adultIntimacy.earsideAsmr = true;
  }
  if (/强弱博弈|拉扯退让|支配|调教|臣服|训诫|主奴|SM|D\/s|BDSM/i.test(text)) {
    next.adultIntimacy.intimacyTone = 'power_tension_yielding';
    if (!next.adultIntimacy.whiteBoxPreferencePrompt.includes(text)) {
      next.adultIntimacy.whiteBoxPreferencePrompt = [
        next.adultIntimacy.whiteBoxPreferencePrompt,
        text,
      ]
        .filter(Boolean)
        .join('；')
        .slice(0, 800);
    }
  } else if (/温柔交融|温柔缠绵|细腻温柔|双向奔赴|轻柔亲密/.test(text)) {
    next.adultIntimacy.intimacyTone = 'gentle_mutual';
  } else if (/浓艳感官|浓艳|感官凝视|视觉色气|官能美学|华丽感官/.test(text)) {
    next.adultIntimacy.intimacyTone = 'lush_sensory_gaze';
  } else if (/直球热烈|高频宣泄/.test(text)) {
    next.adultIntimacy.intimacyTone = 'unbridled_passion';
  }
  if (
    /解除发情门禁|纯肉高频|PWP|魅魔|ABO|发情期|催眠|常识改写|支配臣服|调教|主奴|训诫|SM|D\/s|BDSM/i.test(
      text,
    )
  ) {
    next.adultIntimacy.arousalGatePolicy = 'unrestricted_erotica';
  }

  // 4. Five-stage white-box style directive capture when prose/polish/opening is mentioned
  const stageSlotMap: Array<{ slot: StyleStageSlot; re: RegExp; label: string }> = [
    { slot: 'opening', re: /开篇|黄金三章|开局/, label: '自定义开局切入风格' },
    { slot: 'arcTree', re: /卷纲|细纲节奏|副本推进/, label: '自定义卷纲推进风格' },
    { slot: 'proseNarrative', re: /文笔|叙事|正文风格|句式|描写/, label: '自定义正文叙事文笔' },
    { slot: 'polishRevision', re: /润色|精修|去油|删改/, label: '自定义精修润色刀法' },
  ];
  for (const item of stageSlotMap) {
    if (item.re.test(text)) {
      const existing = next.fiveStageStyle[item.slot];
      const directives = Array.from(
        new Set([...(existing?.actionDirectives ?? []), text.slice(0, 200)]),
      ).slice(0, 8);
      next.fiveStageStyle[item.slot] = whiteBoxStyleCardSchema.parse({
        cardId: existing?.cardId ?? `custom-${item.slot}`,
        slot: item.slot,
        label: existing?.label ?? item.label,
        isAdultR18Only: existing?.isAdultR18Only ?? false,
        actionDirectives: directives,
        antiPatterns: existing?.antiPatterns ?? [],
        userCustomized: true,
      });
    }
  }

  return next;
}

function normalizeVolumeTitleRuleAliases(
  rawRule: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawRule };
  if (
    (out.customRulePrompt === undefined || out.customRulePrompt === '') &&
    typeof out.patternInstruction === 'string' &&
    out.patternInstruction.trim()
  )
    out.customRulePrompt = out.patternInstruction.trim().slice(0, 500);
  delete out.patternInstruction;
  return out;
}
function normalizeChapterTitlePolicyAliases(rawPolicy: unknown): unknown {
  if (!isPlainObject(rawPolicy)) return rawPolicy;
  const out: Record<string, unknown> = { ...rawPolicy };
  if (isPlainObject(out.defaultRule))
    out.defaultRule = normalizeVolumeTitleRuleAliases(out.defaultRule);
  if (isPlainObject(out.volumeOverrides)) {
    const nextOverrides: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(out.volumeOverrides))
      nextOverrides[key] = isPlainObject(entry) ? normalizeVolumeTitleRuleAliases(entry) : entry;
    out.volumeOverrides = nextOverrides;
  }
  return out;
}
function normalizeAdultIntimacyAliases(rawAdult: unknown): unknown {
  if (!isPlainObject(rawAdult)) return rawAdult;
  const out: Record<string, unknown> = { ...rawAdult };
  if (
    (out.whiteBoxPreferencePrompt === undefined || out.whiteBoxPreferencePrompt === '') &&
    typeof out.customPreferencePrompt === 'string'
  )
    out.whiteBoxPreferencePrompt = out.customPreferencePrompt.slice(0, 800);
  delete out.customPreferencePrompt;
  return out;
}

export const configureWritingStyleAndRulesHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const p = isPlainObject(params) ? params : {};
  let writeStarted = false;
  try {
    const projectAllowAdult =
      !isShowcaseSandboxTarget({ projectDir }) &&
      resolveProjectEffectiveRatingTrack(projectDir, readContext ? { readContext } : undefined)
        .allowAdult;
    const suiteAllowAdult =
      !isShowcaseSandboxTarget({ projectDir }) &&
      (projectAllowAdult || isAuthoritativeDualTrackHybridProject(projectDir));
    if (p.action === 'list_presets') {
      const presets = listWritingPresets({ allowAdult: projectAllowAdult });
      return {
        title: 'configure_writing_style_and_rules',
        output:
          presets.length === 0
            ? '当前全局预设库（~/.closure/writing-presets/）尚无已保存预设。'
            : `已找到 ${presets.length} 套全局写作预设：\n` +
              presets
                .map(
                  (pr) => `- ${pr.name}（id: ${pr.presetId}${pr.isAdultR18Only ? ' · R18' : ''}）`,
                )
                .join('\n'),
        metadata: { ok: true, presets },
      };
    }

    let working = await loadProjectWritingRules(projectDir);
    let explicitStyleConfigured = false;
    let appliedBuiltInSuite: { suiteId: string; suiteName: string } | undefined;

    if (typeof p.applyBuiltInSuiteId === 'string' && p.applyBuiltInSuiteId.trim()) {
      const requestedSuiteId = p.applyBuiltInSuiteId.trim();
      const targetSuite = getStyleSuiteById(requestedSuiteId, { allowAdult: true });
      if (!targetSuite)
        return {
          title: 'configure_writing_style_and_rules',
          output: `未找到内置标杆流派 "${requestedSuiteId}"，项目写作规则未做改动。`,
          metadata: {
            ok: false,
            isError: true,
            code: 'STYLE_SUITE_NOT_FOUND',
            suiteId: requestedSuiteId,
          },
          ...effectNoOp('configure_writing_style_and_rules', 'STYLE_SUITE_NOT_FOUND'),
        };
      if (targetSuite.isAdultR18Only && !suiteAllowAdult)
        return {
          title: 'configure_writing_style_and_rules',
          output: `安全门禁拒绝：当前为全年龄向项目，禁止套用 R18 专属文风流派「${targetSuite.suiteName}」（${targetSuite.suiteId}）。项目写作规则未做改动。`,
          metadata: {
            ok: false,
            isError: true,
            code: 'ADULT_STYLE_SUITE_FORBIDDEN',
            suiteId: targetSuite.suiteId,
          },
          ...effectNoOp('configure_writing_style_and_rules', 'ADULT_STYLE_SUITE_FORBIDDEN'),
        };
      const nextFiveStage = applyStyleSuiteToConfig(targetSuite.suiteId, {
        allowAdult: suiteAllowAdult,
      });
      if (nextFiveStage) {
        working.fiveStageStyle = nextFiveStage;
        working.styleConfirmed = true;
        explicitStyleConfigured = true;
        appliedBuiltInSuite = { suiteId: targetSuite.suiteId, suiteName: targetSuite.suiteName };
      }
    }

    if (typeof p.applyPresetId === 'string' && p.applyPresetId.trim()) {
      const preset = loadWritingPreset(p.applyPresetId.trim(), { allowAdult: projectAllowAdult });
      if (!preset)
        return {
          title: 'configure_writing_style_and_rules',
          output: `未找到预设 "${p.applyPresetId}"，项目写作规则未做改动。`,
          metadata: {
            ok: false,
            isError: true,
            code: 'PRESET_NOT_FOUND',
            presetId: p.applyPresetId,
          },
          ...effectNoOp('configure_writing_style_and_rules', 'PRESET_NOT_FOUND'),
        };
      if (preset.fiveStageStyle)
        working.fiveStageStyle = { ...working.fiveStageStyle, ...preset.fiveStageStyle };
      if (preset.chapterTitlePolicy) working.chapterTitlePolicy = preset.chapterTitlePolicy;
      if (preset.cameraDiscipline) working.cameraDiscipline = preset.cameraDiscipline;
      if (preset.platformCompliantWelfare)
        working.platformCompliantWelfare = preset.platformCompliantWelfare;
      if (preset.adultIntimacy) working.adultIntimacy = preset.adultIntimacy;
      working.styleConfirmed = true;
      explicitStyleConfigured = true;
    }
    if (typeof p.instruction === 'string' && p.instruction.trim()) {
      working = applyNaturalLanguageInstructionToRules(working, p.instruction);
      explicitStyleConfigured = true;
    }
    const explicitMode = parseProjectContentMode(p.projectContentMode);
    if (explicitMode === 'r18') working.bookDistributionProfile = 'adult_native_r18';
    else if (explicitMode === 'all_ages' && working.bookDistributionProfile === 'adult_native_r18')
      working.bookDistributionProfile = 'public_serialized';

    const structuredPatch: Record<string, unknown> = {};
    for (const key of [
      'bookDistributionProfile',
      'publicPlatformCeiling',
      'fiveStageStyle',
      'chapterTitlePolicy',
      'cameraDiscipline',
      'platformCompliantWelfare',
      'adultIntimacy',
    ] as const) {
      if (p[key] !== undefined) {
        structuredPatch[key] =
          key === 'chapterTitlePolicy'
            ? normalizeChapterTitlePolicyAliases(p[key])
            : key === 'adultIntimacy'
              ? normalizeAdultIntimacyAliases(p[key])
              : p[key];
        if (key !== 'bookDistributionProfile' && key !== 'publicPlatformCeiling')
          explicitStyleConfigured = true;
      }
    }
    if (isPlainObject(p.volumeTitleOverride)) {
      const phaseId =
        typeof p.volumeTitleOverride.phaseId === 'string' && p.volumeTitleOverride.phaseId.trim()
          ? p.volumeTitleOverride.phaseId.trim()
          : undefined;
      const ruleObj = normalizeVolumeTitleRuleAliases(
        isPlainObject(p.volumeTitleOverride.rule)
          ? p.volumeTitleOverride.rule
          : p.volumeTitleOverride,
      );
      if (phaseId) {
        const prevVol = working.chapterTitlePolicy.volumeOverrides[phaseId];
        working.chapterTitlePolicy.volumeOverrides[phaseId] = {
          ...prevVol,
          ...(ruleObj as Partial<VolumeChapterTitleRule>),
          phaseId,
          enabled: (ruleObj.enabled as boolean | undefined) ?? true,
          exampleTitles: Array.isArray(ruleObj.exampleTitles)
            ? (ruleObj.exampleTitles as string[])
            : (prevVol?.exampleTitles ?? []),
          antiCloneMode:
            (ruleObj.antiCloneMode as VolumeChapterTitleRule['antiCloneMode'] | undefined) ??
            prevVol?.antiCloneMode ??
            'diverse_hooks',
        };
        explicitStyleConfigured = true;
      }
    }
    const candidateMerged = deepMergePlain(
      working as unknown as Record<string, unknown>,
      structuredPatch,
    );
    if (typeof p.styleConfirmed === 'boolean') candidateMerged.styleConfirmed = p.styleConfirmed;
    else if (explicitStyleConfigured) candidateMerged.styleConfirmed = true;

    if (
      !suiteAllowAdult &&
      p.fiveStageStyle !== undefined &&
      hasAdultStyleCard(candidateMerged.fiveStageStyle)
    ) {
      return {
        title: 'configure_writing_style_and_rules',
        output:
          '安全门禁拒绝：当前为全年龄向项目，禁止写入 R18 专属五环节文风卡。项目写作规则未做改动。',
        metadata: { ok: false, isError: true, code: 'ADULT_STYLE_SUITE_FORBIDDEN' },
        ...effectNoOp('configure_writing_style_and_rules', 'ADULT_STYLE_SUITE_FORBIDDEN'),
      };
    }

    const ignoredLlmConfirm = p.confirmedByUser === true;
    writeStarted = true;
    const saveResult = await saveProjectWritingRules(projectDir, candidateMerged, {
      confirmedByUser: false,
      source: 'agent_tool',
    });
    if (!saveResult.ok) {
      return {
        title: 'configure_writing_style_and_rules',
        output:
          `[需要真人操作者确认 · CONTENT_MODE_SWITCH_CONFIRM_REQUIRED]\n` +
          `检测到跨内容分级切换请求：${saveResult.fromMode}（${saveResult.fromProfile}） -> ${saveResult.toMode}（${saveResult.toProfile}）。\n` +
          (ignoredLlmConfirm
            ? '安全门禁已拒绝模型参数自报的 confirmedByUser: true（严禁 Agent 单次调用自我批准跨全龄↔R18 分级）。\n'
            : '') +
          `本次未改写磁盘配置，既有 ${saveResult.existingChapterCount} 章正文完好保留。\n切换影响：\n` +
          saveResult.impacts.map((line) => `- ${line}`).join('\n') +
          '\n请向作者说明上述影响，并由真人操作者前往应用设置页（WritingRulesPage / writing-rules:save）完成人工二次确认；Agent 工具路径禁止跨分级自我批准落盘。',
        metadata: {
          ...(saveResult as unknown as Record<string, unknown>),
          manualConfirmationOnly: true,
          humanConfirmationRoute: 'WritingRulesPage',
          humanConfirmationChannel: 'writing-rules:save',
          ...(ignoredLlmConfirm ? { ignoredAgentSelfConfirmation: true } : {}),
        },
        ...effectNoOp('configure_writing_style_and_rules', 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED'),
      };
    }

    // 5. Optional save current config as global preset (`saveAsPreset`: { presetId, name, description? })
    let savedPreset: WritingPreset | undefined;
    if (isPlainObject(p.saveAsPreset)) {
      const presetId =
        typeof p.saveAsPreset.presetId === 'string' ? p.saveAsPreset.presetId.trim() : '';
      const presetName = typeof p.saveAsPreset.name === 'string' ? p.saveAsPreset.name.trim() : '';
      if (presetId && presetName) {
        const isAdultPreset =
          saveResult.rules.bookDistributionProfile === 'adult_native_r18' ||
          hasAdultStyleCard(saveResult.rules.fiveStageStyle);
        const postSaveAllowAdult = resolveProjectEffectiveRatingTrack(
          projectDir,
          readContext ? { readContext } : undefined,
        ).allowAdult;
        savedPreset = saveWritingPreset(
          {
            presetId,
            name: presetName,
            ...(typeof p.saveAsPreset.description === 'string'
              ? { description: p.saveAsPreset.description }
              : {}),
            isAdultR18Only: isAdultPreset,
            fiveStageStyle: saveResult.rules.fiveStageStyle,
            chapterTitlePolicy: saveResult.rules.chapterTitlePolicy,
            cameraDiscipline: saveResult.rules.cameraDiscipline,
            platformCompliantWelfare: saveResult.rules.platformCompliantWelfare,
            ...(isAdultPreset ? { adultIntimacy: saveResult.rules.adultIntimacy } : {}),
          },
          { allowAdult: postSaveAllowAdult },
        );
      }
    }

    const configuredStages = STYLE_STAGE_SLOTS.filter(
      (slot) => saveResult.rules.fiveStageStyle[slot] !== undefined,
    );
    const volumeOverrideKeys = Object.keys(saveResult.rules.chapterTitlePolicy.volumeOverrides);
    const resolvedSamplePhase = volumeOverrideKeys[0];
    const effectiveTitlePreview = resolvedSamplePhase
      ? resolveEffectiveVolumeTitleRule(saveResult.rules.chapterTitlePolicy, resolvedSamplePhase)
      : undefined;

    return {
      title: 'configure_writing_style_and_rules',
      output:
        `已保存项目写作尺度与文风规则（settings/writing-rules.json）。\n` +
        `- 发行档位：${saveResult.rules.bookDistributionProfile}（模式：${saveResult.contentMode}${saveResult.modeSwitched ? ' · 已完成跨级确认切换，既有章节原样保留' : ''}）\n` +
        `- 文风确立状态：${saveResult.rules.styleConfirmed === true ? '已确立（styleConfirmed=true）' : '未确立'}` +
        (appliedBuiltInSuite
          ? `（已套用内置流派：${appliedBuiltInSuite.suiteName} [${appliedBuiltInSuite.suiteId}]）`
          : '') +
        '\n' +
        `- 已启用五环节白盒风格槽位：${configuredStages.length > 0 ? configuredStages.join(', ') : '默认基线'}\n` +
        `- 分卷标题专属规则数：${volumeOverrideKeys.length}` +
        (effectiveTitlePreview && effectiveTitlePreview.autoExemptions.length > 0
          ? `（自动豁免：${effectiveTitlePreview.autoExemptions.join(', ')}）`
          : '') +
        (savedPreset
          ? `\n- 已同步另存全局预设：${savedPreset.name}（${savedPreset.presetId}）`
          : ''),
      metadata: {
        ok: true,
        applied: true,
        contentMode: saveResult.contentMode,
        modeSwitched: saveResult.modeSwitched,
        styleConfirmed: saveResult.rules.styleConfirmed === true,
        ...(appliedBuiltInSuite ? { appliedBuiltInSuiteId: appliedBuiltInSuite.suiteId } : {}),
        rules: saveResult.rules,
        ...(savedPreset ? { savedPreset } : {}),
      },
      ...effectApplied('configure_writing_style_and_rules'),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      title: 'configure_writing_style_and_rules',
      output: `写作规则配置失败：${reason}。未改写磁盘文件。`,
      metadata: { ok: false, isError: true, error: reason },
      ...(!writeStarted ? effectNoOp('configure_writing_style_and_rules', 'pre_write_error') : {}),
    };
  }
};

// ── 5. Workbench Tool 2 & IPC: `review_episode_batch` (`episode-batch-review:run`) ──

function resolveTargetEpisodes(
  allEpisodes: Array<Record<string, unknown>>,
  rawInput: Record<string, unknown>,
): { selected: Array<Record<string, unknown>>; episodeIds: string[]; phaseId?: string } {
  const phaseId =
    typeof rawInput.phaseId === 'string' && rawInput.phaseId.trim()
      ? rawInput.phaseId.trim()
      : undefined;
  const rangePreset = typeof rawInput.rangePreset === 'string' ? rawInput.rangePreset : 'first_10';
  const explicitIds = Array.isArray(rawInput.episodeIds)
    ? rawInput.episodeIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];

  if (explicitIds.length > 0) {
    const idSet = new Set(explicitIds);
    const selected = allEpisodes.filter((ep) => typeof ep.id === 'string' && idSet.has(ep.id));
    return {
      selected,
      episodeIds: selected.map((ep) => String(ep.id)),
      ...(phaseId ? { phaseId } : {}),
    };
  }

  const scoped = phaseId ? allEpisodes.filter((ep) => ep.phase_ref === phaseId) : allEpisodes;
  const sorted = [...scoped].sort((a, b) => {
    const ia = typeof a.index === 'number' ? a.index : 0;
    const ib = typeof b.index === 'number' ? b.index : 0;
    return ia - ib;
  });

  let sliced = sorted;
  if (rangePreset === 'first_5') sliced = sorted.slice(0, 5);
  else if (rangePreset === 'first_10') sliced = sorted.slice(0, 10);
  else if (rangePreset === 'first_15') sliced = sorted.slice(0, 15);

  return {
    selected: sliced,
    episodeIds: sliced.map((ep) => String(ep.id ?? '')).filter(Boolean),
    ...(phaseId ? { phaseId } : {}),
  };
}

const BATCH_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const REF_ARRAY_KEYS = [
  'episodeRefs',
  'episode_refs',
  'episode_ids',
  'linked_episode_ids',
] as const;

function extractRefIds(rec: Record<string, unknown>): string[] {
  const refs: string[] = [];
  for (const k of ['episodeId', 'episode_id', 'episode_ref', 'episodeRef'] as const) {
    if (typeof rec[k] === 'string' && rec[k].trim()) refs.push(rec[k].trim());
  }
  for (const k of REF_ARRAY_KEYS) {
    if (Array.isArray(rec[k]))
      for (const v of rec[k]) if (typeof v === 'string' && v.trim()) refs.push(v.trim());
  }
  return refs;
}

function sanitizeBatchOutlineField(
  raw: unknown,
  allowAdult: boolean,
  adultEpisodeIds: ReadonlySet<string>,
  allowedEpisodeIds: ReadonlySet<string> | null,
  maxEpIndex: number | undefined,
): unknown {
  if (raw === null || raw === undefined) return raw;
  const keepItem = (item: unknown): unknown | undefined => {
    if (!isPlainObject(item))
      return !allowAdult ? pruneRestrictedJsonValue(item, BATCH_ADULT_PRUNE) : item;
    if (!allowAdult && isRestrictedJsonRecord(item, BATCH_ADULT_PRUNE)) return undefined;
    const refs = extractRefIds(item);
    if (!allowAdult && refs.length > 0 && refs.every((r) => adultEpisodeIds.has(r)))
      return undefined;
    const startEp =
      typeof item.start_episode === 'number'
        ? item.start_episode
        : typeof item.episode_index === 'number'
          ? item.episode_index
          : typeof item.episodeIndex === 'number'
            ? item.episodeIndex
            : undefined;
    if (allowedEpisodeIds !== null) {
      if (refs.length > 0 && !refs.some((r) => allowedEpisodeIds.has(r))) return undefined;
      if (maxEpIndex !== undefined && startEp !== undefined && startEp > maxEpIndex)
        return undefined;
    }
    const copy: Record<string, unknown> = { ...item };
    for (const k of REF_ARRAY_KEYS) {
      if (!Array.isArray(copy[k])) continue;
      copy[k] = (copy[k] as unknown[]).filter((v) => {
        if (typeof v !== 'string') return true;
        const id = v.trim();
        return (
          (allowAdult || !adultEpisodeIds.has(id)) &&
          (allowedEpisodeIds === null || allowedEpisodeIds.has(id))
        );
      });
    }
    for (const nestedKey of [
      'phases',
      'story_units',
      'arcs',
      'volumes',
      'beats',
      'milestones',
    ] as const) {
      if (Array.isArray(copy[nestedKey])) {
        copy[nestedKey] = (copy[nestedKey] as unknown[])
          .map(keepItem)
          .filter((v) => v !== undefined);
      }
    }
    return !allowAdult ? pruneRestrictedJsonValue(copy, BATCH_ADULT_PRUNE) : copy;
  };
  return Array.isArray(raw) ? raw.map(keepItem).filter((v) => v !== undefined) : keepItem(raw);
}

function sanitizeBatchReviewProjectDoc(
  doc: Record<string, unknown> | null,
  projectDir: string,
  allowAdult: boolean,
  allowedEpisodeIds: ReadonlySet<string> | null,
  maxEpIndex: number | undefined,
  excludedCardIds: ReadonlySet<string>,
): { episodes: Array<Record<string, unknown>>; projectDoc: Record<string, unknown> | null } {
  const adultEpisodeIds = allowAdult
    ? new Set<string>()
    : collectAdultProjectEpisodeIds(projectDir);
  const cardSchema = !allowAdult
    ? (() => {
        try {
          return readCardSchemaOptionalSync(projectDir);
        } catch {
          return null;
        }
      })()
    : null;
  const rawEpisodes = Array.isArray(doc?.episode_outlines)
    ? (doc.episode_outlines.filter(isPlainObject) as Array<Record<string, unknown>>)
    : [];
  const episodes: Array<Record<string, unknown>> = [];
  for (const ep of rawEpisodes) {
    const epId = typeof ep.id === 'string' ? ep.id.trim() : '';
    if (allowedEpisodeIds !== null && (!epId || !allowedEpisodeIds.has(epId))) continue;
    if (
      !allowAdult &&
      ((epId && adultEpisodeIds.has(epId)) || isRestrictedJsonRecord(ep, BATCH_ADULT_PRUNE))
    )
      continue;
    episodes.push(!allowAdult ? pruneRestrictedJsonValue(ep, BATCH_ADULT_PRUNE) : ep);
  }
  if (!doc) return { episodes, projectDoc: null };
  const adultSceneIds = new Set<string>();
  const sceneAnchors = new Map<string, string[]>();
  const rawSg = isPlainObject(doc.scene_graph) ? doc.scene_graph : undefined;
  for (const rawNode of Array.isArray(rawSg?.nodes) ? rawSg.nodes : []) {
    if (!isPlainObject(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id.trim()) continue;
    const anchors = [
      typeof rawNode.episodeId === 'string' ? rawNode.episodeId.trim() : '',
      ...(Array.isArray(rawNode.presentationSpans)
        ? rawNode.presentationSpans.map((s) =>
            isPlainObject(s) && typeof s.episodeId === 'string' ? s.episodeId.trim() : '',
          )
        : []),
    ].filter(Boolean);
    sceneAnchors.set(rawNode.id.trim(), anchors);
    if (
      !allowAdult &&
      (anchors.some((ep) => adultEpisodeIds.has(ep)) ||
        isRestrictedJsonRecord(rawNode, BATCH_ADULT_PRUNE))
    )
      adultSceneIds.add(rawNode.id.trim());
  }
  const adultCardIds = new Set<string>();
  const assetCards = Array.isArray(doc.asset_cards)
    ? doc.asset_cards
        .filter((raw): raw is Record<string, unknown> => {
          if (!isPlainObject(raw)) return false;
          const cid = typeof raw.id === 'string' ? raw.id.trim() : '';
          if (cid && excludedCardIds.has(cid)) return false;
          if (
            !allowAdult &&
            (isAdultOnlyAssetCard(raw, cardSchema) ||
              isRestrictedJsonRecord(raw, BATCH_ADULT_PRUNE))
          ) {
            if (cid) adultCardIds.add(cid);
            return false;
          }
          return true;
        })
        .map((c) => (!allowAdult ? pruneRestrictedJsonValue(c, BATCH_ADULT_PRUNE) : c))
    : undefined;
  const sceneAllowed = (sceneRef: unknown): boolean => {
    const sid = typeof sceneRef === 'string' ? sceneRef.trim() : '';
    if (!sid) return true;
    if (!allowAdult && adultSceneIds.has(sid)) return false;
    if (allowedEpisodeIds !== null) {
      const anchors = sceneAnchors.get(sid);
      if (anchors && anchors.length > 0 && !anchors.every((ep) => allowedEpisodeIds.has(ep)))
        return false;
    }
    return true;
  };
  let promiseRegistry = doc.promise_registry;
  if (isPlainObject(promiseRegistry)) {
    const rawBeats = Array.isArray(promiseRegistry.beats)
      ? promiseRegistry.beats.filter(isPlainObject)
      : [];
    const rawArr = Array.isArray(promiseRegistry.arrangements)
      ? promiseRegistry.arrangements.filter(isPlainObject)
      : [];
    const rawProms = Array.isArray(promiseRegistry.promises)
      ? promiseRegistry.promises.filter(isPlainObject)
      : [];
    const withTimeline = new Set(
      [...rawBeats, ...rawArr].map((b) => String(b.promiseId ?? '')).filter(Boolean),
    );
    const keepEntry = (b: Record<string, unknown>): boolean => {
      const epId = typeof b.episodeId === 'string' ? b.episodeId.trim() : '';
      if (
        !allowAdult &&
        ((epId && adultEpisodeIds.has(epId)) || isRestrictedJsonRecord(b, BATCH_ADULT_PRUNE))
      )
        return false;
      if (allowedEpisodeIds !== null && epId && !allowedEpisodeIds.has(epId)) return false;
      return sceneAllowed(b.sceneRef);
    };
    const beats = rawBeats
      .filter(keepEntry)
      .map((b) => (!allowAdult ? pruneRestrictedJsonValue(b, BATCH_ADULT_PRUNE) : b));
    const arrangements = rawArr
      .filter(keepEntry)
      .map((a) => (!allowAdult ? pruneRestrictedJsonValue(a, BATCH_ADULT_PRUNE) : a));
    const liveIds = new Set(
      [...beats, ...arrangements].map((b) => String(b.promiseId ?? '')).filter(Boolean),
    );
    const promises = rawProms
      .filter((pr) => {
        if (!allowAdult && isRestrictedJsonRecord(pr, BATCH_ADULT_PRUNE)) return false;
        const dl = typeof pr.deadlineEpisodeId === 'string' ? pr.deadlineEpisodeId.trim() : '';
        const rc = typeof pr.resolvedChapter === 'string' ? pr.resolvedChapter.trim() : '';
        if (!allowAdult && ((dl && adultEpisodeIds.has(dl)) || (rc && adultEpisodeIds.has(rc))))
          return false;
        const pid = typeof pr.id === 'string' ? pr.id : '';
        if (pid && withTimeline.has(pid) && !liveIds.has(pid)) return false;
        return true;
      })
      .map((pr) => {
        const copy: Record<string, unknown> = { ...pr };
        if (allowedEpisodeIds !== null) {
          if (
            typeof copy.deadlineEpisodeId === 'string' &&
            !allowedEpisodeIds.has(copy.deadlineEpisodeId.trim())
          )
            delete copy.deadlineEpisodeId;
          if (
            typeof copy.resolvedChapter === 'string' &&
            !allowedEpisodeIds.has(copy.resolvedChapter.trim())
          )
            delete copy.resolvedChapter;
        }
        return !allowAdult ? pruneRestrictedJsonValue(copy, BATCH_ADULT_PRUNE) : copy;
      });
    const nextReg = { ...promiseRegistry, beats, arrangements, promises };
    promiseRegistry = !allowAdult ? pruneRestrictedJsonValue(nextReg, BATCH_ADULT_PRUNE) : nextReg;
  }
  const filterGrowthNode = (node: unknown): unknown | undefined => {
    if (Array.isArray(node)) return node.map(filterGrowthNode).filter((v) => v !== undefined);
    if (!isPlainObject(node))
      return !allowAdult ? pruneRestrictedJsonValue(node, BATCH_ADULT_PRUNE) : node;
    if (!allowAdult && isRestrictedJsonRecord(node, BATCH_ADULT_PRUNE)) return undefined;
    for (const ck of ['characterId', 'character_id', 'cardId', 'assetCardId'] as const) {
      const cid = typeof node[ck] === 'string' ? node[ck].trim() : '';
      if (cid && (adultCardIds.has(cid) || excludedCardIds.has(cid))) return undefined;
    }
    const refs = extractRefIds(node);
    if (!allowAdult && refs.some((r) => adultEpisodeIds.has(r))) return undefined;
    if (
      allowedEpisodeIds !== null &&
      refs.length > 0 &&
      !refs.some((r) => allowedEpisodeIds.has(r))
    )
      return undefined;
    if (!sceneAllowed(node.sceneId ?? node.sceneRef)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      const next = filterGrowthNode(v);
      if (next !== undefined) out[k] = next;
    }
    return !allowAdult ? pruneRestrictedJsonValue(out, BATCH_ADULT_PRUNE) : out;
  };
  const nextNovel =
    isPlainObject(doc.novel) && Array.isArray(doc.novel.chapters)
      ? {
          ...doc.novel,
          chapters: doc.novel.chapters
            .filter((rawCh) => {
              if (!isPlainObject(rawCh)) return true;
              const chId = typeof rawCh.id === 'string' ? rawCh.id.trim() : '';
              if (
                !allowAdult &&
                ((chId && adultEpisodeIds.has(chId)) ||
                  isRestrictedJsonRecord(rawCh, BATCH_ADULT_PRUNE))
              )
                return false;
              if (allowedEpisodeIds !== null) {
                const refs = extractRefIds(rawCh);
                if (refs.length > 0 && !refs.some((r) => allowedEpisodeIds.has(r))) return false;
              }
              return true;
            })
            .map((ch) => (!allowAdult ? pruneRestrictedJsonValue(ch, BATCH_ADULT_PRUNE) : ch)),
        }
      : doc.novel;
  const nextDoc: Record<string, unknown> = {
    ...doc,
    ...(nextNovel !== undefined ? { novel: nextNovel } : {}),
    episode_outlines: episodes,
    ...(assetCards !== undefined ? { asset_cards: assetCards } : {}),
    ...(doc.outline_v2 !== undefined
      ? {
          outline_v2: sanitizeBatchOutlineField(
            doc.outline_v2,
            allowAdult,
            adultEpisodeIds,
            allowedEpisodeIds,
            maxEpIndex,
          ),
        }
      : {}),
    ...(doc.outline !== undefined
      ? {
          outline: sanitizeBatchOutlineField(
            doc.outline,
            allowAdult,
            adultEpisodeIds,
            allowedEpisodeIds,
            maxEpIndex,
          ),
        }
      : {}),
    ...(doc.world_setting !== undefined
      ? {
          world_setting: !allowAdult
            ? pruneRestrictedJsonValue(doc.world_setting, BATCH_ADULT_PRUNE)
            : doc.world_setting,
        }
      : {}),
    ...(promiseRegistry !== undefined ? { promise_registry: promiseRegistry } : {}),
    ...(doc.growth_curve !== undefined ? { growth_curve: filterGrowthNode(doc.growth_curve) } : {}),
  };
  return { episodes, projectDoc: nextDoc };
}

function toEpisodeBatchReviewAgentInput(
  context: EpisodeBatchReviewContext,
): EpisodeBatchReviewInput {
  const rawOutline = context.projectDoc?.outline_v2 ?? context.projectDoc?.outline;
  return {
    episodes: context.episodes as unknown as EpisodeOutline[],
    rangePreset: context.request.rangePreset,
    ...(context.request.phaseId ? { phaseId: context.request.phaseId } : {}),
    ...(context.request.episodeIds.length > 0 ? { episodeIds: context.request.episodeIds } : {}),
    triggerSource: context.request.triggerSource,
    outline: isPlainObject(rawOutline) ? (rawOutline as unknown as OutlineOverviewSnapshot) : null,
    worldSetting: isPlainObject(context.projectDoc?.world_setting)
      ? (context.projectDoc.world_setting as unknown as WorldSettingSnapshot)
      : null,
    ...(Array.isArray(context.projectDoc?.asset_cards)
      ? { assetCards: context.projectDoc.asset_cards as Array<Record<string, unknown>> }
      : {}),
    promiseRegistry: context.projectDoc?.promise_registry,
    growthCurve: context.projectDoc?.growth_curve,
    chapterTitlePolicy: context.writingRules.chapterTitlePolicy,
  };
}

export async function runEpisodeBatchReviewForProject(
  projectDir: string,
  rawInput: unknown,
  options?: { readContext?: NativeReadContext },
): Promise<
  | {
      ok: true;
      report: EpisodeBatchReviewReport;
      badges: Record<string, EpisodeBatchFindingSeverity>;
    }
  | { ok: false; error: string }
> {
  assertNotShowcaseSandboxBilling({ projectDir });
  try {
    const readContext = options?.readContext;
    if (readContext) {
      if (readContext.h.kind === 'unavailable') {
        return {
          ok: false,
          error: `当前阅读范围不可用（${readContext.h.reason ?? 'unavailable'}），请重新确认阅读范围后再执行连排细纲体检。`,
        };
      }
      if (readContext.pov.kind !== 'author') {
        return {
          ok: false,
          error: `当前视角为「${readContext.pov.kind}」，无权执行作者全知维度的连排细纲体检（author-plan-scope-required）。`,
        };
      }
    }
    const inputObj = isPlainObject(rawInput) ? rawInput : {};
    const { loadProject } = await import('../../sync');
    const rawDoc = loadProject(projectDir) as Record<string, unknown> | null;
    let allowedEpisodeIds: ReadonlySet<string> | null = null;
    let maxEpIndex: number | undefined;
    let excludedCardIds: ReadonlySet<string> = new Set();
    if (readContext?.h.kind === 'chapter-bounded') {
      try {
        const { resolveBoundedAuthorConstraint } = await import('./authorReferenceRead');
        const constraint = resolveBoundedAuthorConstraint(projectDir, readContext);
        if (constraint.bounded) {
          allowedEpisodeIds =
            readContext.h.targetOrdinal >= 0 ? constraint.allowedEpisodeIds : new Set<string>();
          maxEpIndex = constraint.maxEpisodeIndex;
          excludedCardIds = constraint.excludedCardIds;
        }
      } catch {
        const ordered = Array.isArray(readContext.presentationOrder?.orderedEpisodeIds)
          ? readContext.presentationOrder.orderedEpisodeIds
          : [];
        allowedEpisodeIds =
          readContext.h.targetOrdinal >= 0
            ? new Set(ordered.slice(0, Math.floor(readContext.h.targetOrdinal) + 1))
            : new Set<string>();
      }
      if (allowedEpisodeIds === null) allowedEpisodeIds = new Set<string>();
    }
    const effectiveTrack = resolveProjectEffectiveRatingTrack(
      projectDir,
      readContext ? { readContext } : undefined,
    );
    const allowAdult = !isShowcaseSandboxTarget({ projectDir }) && effectiveTrack.allowAdult;
    const { episodes: eligibleEpisodes, projectDoc: sanitizedDoc } = sanitizeBatchReviewProjectDoc(
      rawDoc,
      projectDir,
      allowAdult,
      allowedEpisodeIds,
      maxEpIndex,
      excludedCardIds,
    );
    const resolved = resolveTargetEpisodes(eligibleEpisodes, inputObj);
    if (resolved.episodeIds.length === 0) {
      return {
        ok: false,
        error:
          allowedEpisodeIds !== null
            ? '当前有界阅读范围内没有可供体检的集纲条目（未来或未授权集纲已按视界门禁拦截）。'
            : '当前项目或指定分卷下没有可供体检的集纲条目（episode_outlines 为空或受轨道隔离过滤）。',
      };
    }

    const request = episodeBatchReviewRequestSchema.parse({
      projectPath: projectDir,
      ...(resolved.phaseId ? { phaseId: resolved.phaseId } : {}),
      ...(inputObj.rangePreset !== undefined ? { rangePreset: inputObj.rangePreset } : {}),
      episodeIds: resolved.episodeIds,
      ...(inputObj.triggerSource !== undefined ? { triggerSource: inputObj.triggerSource } : {}),
    });

    const rawWritingRules = await loadProjectWritingRules(projectDir);
    const writingRules = !allowAdult
      ? pruneRestrictedJsonValue(rawWritingRules, BATCH_ADULT_PRUNE)
      : rawWritingRules;
    const context: EpisodeBatchReviewContext = {
      projectDir,
      request,
      episodes: resolved.selected,
      projectDoc: sanitizedDoc,
      writingRules,
    };

    const overrideRaw = episodeBatchReviewerOverride
      ? await episodeBatchReviewerOverride(context)
      : null;
    let overrideReport: EpisodeBatchReviewReport | null = null;
    if (overrideRaw !== null && overrideRaw !== undefined) {
      if (typeof overrideRaw === 'string') {
        if (overrideRaw.trim().length > 0) {
          const parsedOverride = parseEpisodeBatchReviewReport(overrideRaw);
          if (!parsedOverride)
            throw new Error(
              'episodeBatchReviewerOverride returned non-empty string that failed parseEpisodeBatchReviewReport',
            );
          overrideReport = parsedOverride;
        }
      } else {
        overrideReport = episodeBatchReviewReportSchema.parse(overrideRaw);
      }
    }
    const rawReport: EpisodeBatchReviewReport =
      overrideReport ??
      (await runEpisodeBatchReviewWithGuardrails(toEpisodeBatchReviewAgentInput(context)));
    const report: EpisodeBatchReviewReport = !allowAdult
      ? {
          ...rawReport,
          summary: stripRestrictedTextBlocks(rawReport.summary, BATCH_ADULT_PRUNE),
          findings: rawReport.findings.map((f) => ({
            ...f,
            title: stripRestrictedTextBlocks(f.title, BATCH_ADULT_PRUNE),
            detail: stripRestrictedTextBlocks(f.detail, BATCH_ADULT_PRUNE),
            ...(typeof f.groundingQuote === 'string'
              ? { groundingQuote: stripRestrictedTextBlocks(f.groundingQuote, BATCH_ADULT_PRUNE) }
              : {}),
            suggestedPatches: pruneRestrictedJsonValue(f.suggestedPatches, BATCH_ADULT_PRUNE),
          })),
        }
      : rawReport;
    const badges = summarizeEpisodeBatchBadges(report);
    return { ok: true, report, badges };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export const reviewEpisodeBatchHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const result = await runEpisodeBatchReviewForProject(
    projectDir,
    {
      ...(isPlainObject(params) ? params : {}),
      triggerSource:
        isPlainObject(params) && params.triggerSource ? params.triggerSource : 'agent_tool',
    },
    readContext ? { readContext } : undefined,
  );
  if (!result.ok) {
    return {
      title: 'review_episode_batch',
      output: `连排细纲批量体检未执行：${result.error}`,
      metadata: { ok: false, isError: true, error: result.error },
    };
  }
  const { report, badges } = result;
  const findingLines = report.findings.map(
    (f) => `- [${f.severity.toUpperCase()}] (${f.episodeIds.join(', ')}) ${f.title}：${f.detail}`,
  );
  return {
    title: 'review_episode_batch',
    output:
      `${report.summary}\n` +
      (findingLines.length > 0
        ? findingLines.join('\n')
        : '未发现结构性断档、水章或世界铁律冲突。'),
    metadata: {
      ok: true,
      report,
      badges,
    },
  };
};

// ── 6. Workbench Tool 3 & IPC: `run_audit_rescue` (`audit-rescue:run`) ──

async function savePreAuditUncutSnapshot(
  projectDir: string,
  chapterId: string,
  originalText: string,
): Promise<string> {
  const { ensureOrisonGitIgnore } = await import('@closure/storage-engine/fs/localHistory');
  ensureOrisonGitIgnore(projectDir);
  const safeStem = chapterId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, PRE_AUDIT_UNCUT_SUBDIR);
  assertWithinProject(projectDir, snapshotDir);
  mkdirSync(snapshotDir, { recursive: true });
  const fileName = `${safeStem}-${stamp}.md`;
  const fullPath = path.join(snapshotDir, fileName);
  assertWithinProject(projectDir, fullPath);
  atomicWriteFileSync(fullPath, originalText, 'utf-8');
  return path.posix.join(WORKSPACE_DIRECTORY_NAME, 'snapshots', 'pre_audit_uncut', fileName);
}

const AUDIT_RESCUE_LLM_TIMEOUT_MS = 25_000;

function stripMarkdownWrapperFromCandidate(raw: string): string {
  let text = raw.trim();
  const fenced = /^```(?:markdown|md|text)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
  if (fenced) {
    text = fenced[1]!.trim();
  }
  return text;
}

export function createAuditRescueCandidateGenerator(
  projectDir: string,
  writingRules: WritingRulesConfig,
  effectiveRatingTrack?: EffectiveRatingTrack,
  targetChapterId?: string,
): (ctx: AuditRescueGenerateCandidateContext) => Promise<string> {
  return async (ctx: AuditRescueGenerateCandidateContext): Promise<string> => {
    try {
      const dialogueSlot = resolveTaskModel('dialogue');
      const extraFallbacks =
        dialogueSlot?.keyId && dialogueSlot?.modelId
          ? [{ ref: { keyId: dialogueSlot.keyId, modelId: dialogueSlot.modelId } }]
          : undefined;

      const targetChars = Math.max(1, Array.from(ctx.anchor.originalText).length);
      const minChars = Math.max(1, Math.ceil(targetChars * 0.88));
      const maxChars = Math.max(minChars, Math.floor(targetChars * 1.12));

      const strategyGuide = (() => {
        switch (ctx.strategy) {
          case 'imagery_metaphor':
            return '意象同构转译（保留情欲张力、人物情绪与动作节奏，将裸露直白或机审命中词替换为含蓄文学意象/体温呼吸/衣物衣料细节）';
          case 'safe_zone_displacement':
            return '安全锚点错位描写（将敏感触碰部位平滑错位至锁骨、腕脉、耳廓、发梢、衣襟等合法且高张力描摹锚点）';
          case 'curtain_montage':
            return '镜头留白与拉帘蒙太奇（以光影、雨声、灯影与余温承接情欲高潮或转场）';
          case 'violence_sensitive_soft':
            return '暴力血腥隐喻化柔化（保留交锋压迫感与胜负后果，剔除解剖血肉器官细节）';
        }
      })();

      const rulesNote = writingRules.cameraDiscipline?.rhetoric?.projectCustomLexicon?.length
        ? `\n- 避开词条：${writingRules.cameraDiscipline.rhetoric.projectCustomLexicon.slice(0, 12).join('、')}`
        : '';
      const systemPrompt = [
        '你是严格忠于小说原文语境的文学微创转译助手（过审急救模式）。',
        '必须严格遵守：',
        '1. 仅输出替换锚点片段本身的新正文，严禁任何解释、前缀、引号包裹、Markdown 标题或寒暄。',
        '2. 不得引入与上下文矛盾的新人物或新剧情；完整承接前文与后文的标点/人称/动作衔接。',
        `3. 字数控制：${ctx.preserveWordCount ? `严格保持在 ${minChars}~${maxChars} 个字之间（原段约 ${targetChars} 字），绝不缩水或注水。` : '保持相近篇幅。'}`,
        `4. 严格规避平台机审高危词与露骨词汇，采用策略：${strategyGuide}。${rulesNote}`,
      ].join('\n');
      const userPrompt = [
        ctx.platformRejectionReason ? `【退稿/机审提示】${ctx.platformRejectionReason}` : '',
        `【前文衔接（只读勿重复输出）】\n${ctx.surroundingBefore}`,
        `【待替换敏感锚点原文（仅输出此段的改写结果）】\n${ctx.anchor.originalText}`,
        `【后文衔接（只读勿重复输出）】\n${ctx.surroundingAfter}`,
      ]
        .filter(Boolean)
        .join('\n\n');
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error('audit-rescue candidate generation timeout')),
        AUDIT_RESCUE_LLM_TIMEOUT_MS,
      );
      (timer as { unref?: () => void }).unref?.();
      try {
        const [{ runUnifiedSlotOneShot }, { resolveOrdinaryRunPlan }] = await Promise.all([
          import('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting'),
          import('../../runtime/piDurable/dialogueHostRegistry'),
        ]);
        const runPlan = resolveOrdinaryRunPlan(projectDir);
        const res = await runUnifiedSlotOneShot({
          projectPath: projectDir,
          source: 'audit-rescue',
          invocationKey: `audit-rescue:${ctx.anchor.spanId}:${ctx.strategy}:${randomUUID()}`,
          slotPriority: ['writer-draft', 'dialogue'],
          fallbacks: extraFallbacks,
          system: systemPrompt,
          user: userPrompt,
          temperature: 0.45,
          maxOutputTokens: Math.max(256, Math.min(2048, targetChars * 3)),
          effectiveRatingTrack,
          ...(targetChapterId ? { targetChapterId } : {}),
          tavern: { bypass: true },
          ...(runPlan !== undefined ? { runPlan } : {}),
          abortSignal: controller.signal,
        });
        const rawText = typeof res?.text === 'string' ? res.text : '';
        if (!rawText.trim()) return '';
        const stripped = stripMarkdownWrapperFromCandidate(rawText);
        return sanitizePersonaQuirksFromText(stripped).text.trim();
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      getLogger().warn(
        {
          projectDir,
          chapterId: ctx.anchor.spanId,
          strategy: ctx.strategy,
          err: err instanceof Error ? err.message : String(err),
        },
        'auditRescue: LLM candidate generation unavailable/failed → falling back to calibrated deterministic transposition',
      );
      return '';
    }
  };
}

export async function runAuditRescueForProject(
  projectDir: string,
  rawInput: unknown,
  options?: { readContext?: unknown; sessionId?: string },
): Promise<
  | {
      ok: true;
      result: AuditRescueResult;
      guardReport: AuditRescueGuardReport;
      rescuedPreviewText: string;
      appliedToDisk: boolean;
    }
  | {
      ok: false;
      code: 'INVALID_REQUEST' | 'CHAPTER_NOT_FOUND' | 'L1_GUARD_REJECTED' | 'DUAL_TRACK_ISOLATED';
      error: string;
      guardReport?: AuditRescueGuardReport;
    }
> {
  assertNotShowcaseSandboxBilling({ projectDir });
  const inputObj = isPlainObject(rawInput) ? rawInput : {};
  const reqParsed = auditRescueRequestSchema.safeParse({ ...inputObj, projectPath: projectDir });
  if (!reqParsed.success)
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      error: reqParsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  const request = reqParsed.data;
  const applyToChapter = inputObj.applyToChapter === true;
  const saveSnapshotExplicit = inputObj.saveSnapshot === true;
  if (applyToChapter || saveSnapshotExplicit) {
    assertNotShowcaseSandboxWrite(projectDir);
    assertWritableSafePath(projectDir);
  }
  const providedManuscriptText =
    typeof inputObj.manuscriptText === 'string' ? inputObj.manuscriptText : undefined;
  const selectedCandidateIds = Array.isArray(inputObj.selectedCandidateIds)
    ? new Set(inputObj.selectedCandidateIds.filter((x): x is string => typeof x === 'string'))
    : undefined;

  return runUnderProjectLock(projectDir, async () => {
    const chaptersDir = path.join(projectDir, 'chapters');
    const chapterPath = path.join(chaptersDir, `${request.chapterId}.md`);
    assertWithinProject(chaptersDir, chapterPath);
    const trackOpts =
      options?.readContext !== undefined
        ? { readContext: options.readContext }
        : { targetChapterId: request.chapterId };
    const sessionScope = resolveSessionTrackScope(projectDir, options?.sessionId);
    const effectiveTrack = resolveProjectEffectiveRatingTrack(projectDir, {
      ...trackOpts,
      ...(sessionScope.trackScope ? { sessionTrackScope: sessionScope.trackScope } : {}),
    });
    if (
      !effectiveTrack.allowAdult &&
      shouldExcludeChapterFromTrack(
        readProjectChapterTrackMetadata(projectDir, request.chapterId),
        effectiveTrack.track,
      )
    )
      return {
        ok: false,
        code: 'DUAL_TRACK_ISOLATED',
        error: `当前轨道（${effectiveTrack.track}）禁止读取或转译成人限定章节 chapters/${request.chapterId}.md`,
      };
    const diskRawText = (await readTextOrNullAsync(chapterPath)) ?? undefined;
    const diskChapterExists = diskRawText !== undefined;
    if ((providedManuscriptText === undefined || applyToChapter) && !diskChapterExists)
      return {
        ok: false,
        code: 'CHAPTER_NOT_FOUND',
        error: `未找到章节文件 chapters/${request.chapterId}.md`,
      };

    const chapterText =
      providedManuscriptText !== undefined &&
      (providedManuscriptText.length > 0 || !diskChapterExists)
        ? providedManuscriptText
        : diskRawText!;
    const writingRules = await loadProjectWritingRules(projectDir);

    const overrideOut = auditRescueRunnerOverride
      ? await auditRescueRunnerOverride({ projectDir, request, chapterText, writingRules })
      : null;
    const generateCandidate = createAuditRescueCandidateGenerator(
      projectDir,
      writingRules,
      effectiveTrack.track,
      request.chapterId,
    );
    const { anchors, candidates } =
      overrideOut ??
      (await runAuditRescue(request, { chapterText, saveSnapshot: false, generateCandidate }));

    const selectedCandidates: Array<{ spanId: string; replacementText: string }> = [];
    for (const anchor of anchors) {
      const chosen =
        (selectedCandidateIds
          ? candidates.find(
              (c) => c.spanId === anchor.spanId && selectedCandidateIds.has(c.candidateId),
            )
          : undefined) ?? candidates.find((c) => c.spanId === anchor.spanId);
      if (chosen) {
        selectedCandidates.push({ spanId: anchor.spanId, replacementText: chosen.replacementText });
      }
    }

    const { patchedText: afterText, guardReport } = applyAuditRescueCandidates({
      originalText: chapterText,
      anchors,
      selectedCandidates,
      preserveWordCount: request.preserveWordCount,
    });
    if (!guardReport.passed) {
      return { ok: false, code: 'L1_GUARD_REJECTED', error: guardReport.note, guardReport };
    }
    const effectiveContent =
      applyToChapter && diskRawText !== undefined
        ? preserveChapterFrontmatter(
            chapterText.startsWith('---') ? chapterText : diskRawText,
            afterText,
          )
        : afterText;
    let finalGuardReport = guardReport;
    if (applyToChapter && diskRawText !== undefined && chapterText !== diskRawText) {
      const replacementBySpan = new Map(
        selectedCandidates.map((c) => [c.spanId, c.replacementText]),
      );
      const sortedAnchors = [...anchors].sort((a, b) => a.startOffset - b.startOffset);
      if (
        !chapterText.startsWith('---') &&
        preserveChapterFrontmatter(diskRawText, chapterText) === diskRawText
      ) {
        const fmOffset = diskRawText.length - chapterText.length;
        finalGuardReport = validateAuditRescueRevision({
          beforeText: diskRawText,
          afterText: effectiveContent,
          anchors: sortedAnchors.map((a) => ({
            startOffset: a.startOffset + fmOffset,
            endOffset: a.endOffset + fmOffset,
            replacementText: replacementBySpan.get(a.spanId) ?? a.originalText,
          })),
          preserveWordCount: request.preserveWordCount,
        });
      } else {
        const locatedAnchors: Array<{
          startOffset: number;
          endOffset: number;
          replacementText: string;
        }> = [];
        let cursor = 0;
        let allAnchorsLocated = true;
        for (const a of sortedAnchors) {
          const foundAt = diskRawText.indexOf(a.originalText, cursor);
          if (foundAt === -1) {
            allAnchorsLocated = false;
            break;
          }
          locatedAnchors.push({
            startOffset: foundAt,
            endOffset: foundAt + a.originalText.length,
            replacementText: replacementBySpan.get(a.spanId) ?? a.originalText,
          });
          cursor = foundAt + a.originalText.length;
        }
        finalGuardReport = validateAuditRescueRevision({
          beforeText: diskRawText,
          afterText: effectiveContent,
          anchors: allAnchorsLocated ? locatedAnchors : [],
          preserveWordCount: request.preserveWordCount,
        });
      }
      if (!finalGuardReport.passed) {
        return {
          ok: false,
          code: 'L1_GUARD_REJECTED',
          error: finalGuardReport.note,
          guardReport: finalGuardReport,
        };
      }
    }
    const snapshotSourceText =
      applyToChapter && diskRawText !== undefined ? diskRawText : chapterText;
    if (applyToChapter || saveSnapshotExplicit) {
      assertNotShowcaseSandboxWrite(projectDir);
      assertWritableSafePath(projectDir);
    }
    const snapshotRef =
      applyToChapter || saveSnapshotExplicit
        ? await savePreAuditUncutSnapshot(projectDir, request.chapterId, snapshotSourceText)
        : undefined;
    const didWriteToDisk = applyToChapter && anchors.length > 0 && afterText !== chapterText;
    if (didWriteToDisk) {
      await commitChapterWriteUnlocked({
        projectPath: projectDir,
        chapterId: request.chapterId,
        relativePath: `chapters/${request.chapterId}.md`,
        absPath: chapterPath,
        existingContent: diskRawText ?? null,
        incomingContent: effectiveContent,
        mode: 'audit_rescue',
        reason: `audit_rescue:${request.chapterId}`,
        preserveFrontmatter: false,
        captureSwipes: true,
        swipePostSource: 'revised',
        swipePostLabel: '过审急救转译稿',
        syncExplicitTitle: true,
        readContext: options?.readContext,
      });
    }

    const validatedResult = auditRescueResultSchema.parse({
      chapterId: request.chapterId,
      anchors,
      candidates,
      preAuditUncutSnapshotSaved: Boolean(snapshotRef),
      ...(snapshotRef ? { snapshotRef } : {}),
    });

    return {
      ok: true,
      result: validatedResult,
      guardReport: finalGuardReport,
      rescuedPreviewText: afterText,
      appliedToDisk: didWriteToDisk,
    };
  });
}

export const runAuditRescueHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
  sessionId,
}) => {
  const outcome = await runAuditRescueForProject(projectDir, params, {
    ...(readContext !== undefined ? { readContext } : {}),
    ...(sessionId ? { sessionId } : {}),
  });
  if (!outcome.ok) {
    return {
      title: 'run_audit_rescue',
      output: `过审急救微创转译未通过（${outcome.code}）：${outcome.error}`,
      metadata: {
        ok: false,
        isError: true,
        code: outcome.code,
        error: outcome.error,
        ...(outcome.guardReport ? { guardReport: outcome.guardReport } : {}),
      },
      ...effectNoOp('run_audit_rescue', outcome.code),
    };
  }
  const { result, guardReport, appliedToDisk, rescuedPreviewText } = outcome;
  const snapshotLine =
    result.preAuditUncutSnapshotSaved && result.snapshotRef
      ? `- 原稿无损快照已保存：${result.snapshotRef}\n`
      : '- 原稿无损快照：只读扫描预览未落盘快照\n';
  return {
    title: 'run_audit_rescue',
    output:
      `过审急救微创转译完成（章节 ${result.chapterId}）：定位 ${result.anchors.length} 处锚点，生成 ${result.candidates.length} 条微创替换候选。\n` +
      snapshotLine +
      `- L1 机械门禁校验：outsideAnchorByteDiff=${guardReport.outsideAnchorByteDiff}，anchorLengthRatio=${guardReport.anchorLengthRatio.toFixed(3)}\n` +
      `- 章节文件状态：${appliedToDisk ? '已写回章节文件' : '仅生成候选预览（原章节文件未改动）'}`,
    metadata: { ok: true, appliedToDisk, result, guardReport, rescuedPreviewText },
    ...(appliedToDisk || result.preAuditUncutSnapshotSaved
      ? effectApplied('run_audit_rescue')
      : effectNoOp('run_audit_rescue', 'no_disk_change')),
  };
};

// ── 7. Renderer IPC Registration (Idempotent + Main-Frame & 00000 Sandbox Guarded) ──

const ipcReg = createDomainActionRegistrar({ auth: 'optional-project-bound' });
function handleIdempotent<A extends unknown[], R>(
  ch: string,
  fn: (_e: Electron.IpcMainInvokeEvent, ...a: A) => R | Promise<R>,
): void {
  ipcReg.action<A, R>({ channel: ch, handler: ({ event }, ...a) => fn(event, ...a) });
}

export function registerWritingRulesAndBatchIpc(): void {
  setLeaderPersonaProvider((ctx) => resolveProjectEffectiveLeaderPersona(ctx?.projectPath));

  handleIdempotent('writing-rules:load', async (event, projectDir: string) => {
    assertSenderBoundToProject(event, { projectDir, channel: 'writing-rules:load' });
    assertSafePath(projectDir);
    return loadProjectWritingRules(projectDir);
  });
  handleIdempotent(
    'writing-rules:save',
    async (event, projectDir: string, rules: unknown, options?: { confirmedByUser?: boolean }) => {
      assertSenderBoundToProject(event, { projectDir, channel: 'writing-rules:save' });
      assertWritableSafePath(projectDir);
      return saveProjectWritingRules(projectDir, rules, {
        confirmedByUser: options?.confirmedByUser === true,
        source: 'ui',
      });
    },
  );
  handleIdempotent(
    'writing-rules:init-content-mode',
    async (event, projectDir: string, mode: ProjectContentMode) => {
      assertSenderBoundToProject(event, { projectDir, channel: 'writing-rules:init-content-mode' });
      assertWritableSafePath(projectDir);
      const parsedMode = parseProjectContentMode(mode);
      if (!parsedMode) throw new Error(`Invalid projectContentMode: ${String(mode)}`);
      return {
        ok: true as const,
        rules: await initializeProjectContentMode(projectDir, parsedMode),
      };
    },
  );
  handleIdempotent('writing-presets:list', async (event, scope?: WritingPresetScopeOptions) =>
    listWritingPresets({ allowAdult: resolveAuthoritativePresetAllowAdult(event, scope, 'read') }),
  );
  handleIdempotent(
    'writing-presets:load',
    async (event, presetId: string, scope?: WritingPresetScopeOptions) =>
      loadWritingPreset(presetId, {
        allowAdult: resolveAuthoritativePresetAllowAdult(event, scope, 'read'),
      }),
  );
  handleIdempotent(
    'writing-presets:save',
    async (event, preset: unknown, scope?: WritingPresetScopeOptions) =>
      saveWritingPreset(preset, {
        allowAdult: resolveAuthoritativePresetAllowAdult(event, scope, 'write'),
      }),
  );
  handleIdempotent(
    'writing-presets:delete',
    async (event, presetId: string, scope?: WritingPresetScopeOptions) =>
      deleteWritingPreset(presetId, {
        allowAdult: resolveAuthoritativePresetAllowAdult(event, scope, 'write'),
      }),
  );
  handleIdempotent('leader-persona:load-global', async () => loadGlobalLeaderPersona());
  handleIdempotent('leader-persona:save-global', async (_, config: unknown) =>
    saveGlobalLeaderPersona(config),
  );
  handleIdempotent('leader-persona:load-project', async (event, projectDir: string) => {
    assertSenderBoundToProject(event, { projectDir, channel: 'leader-persona:load-project' });
    assertSafePath(projectDir);
    return loadProjectLeaderPersonaOverride(projectDir);
  });
  handleIdempotent(
    'leader-persona:save-project',
    async (event, projectDir: string, override: unknown) => {
      assertSenderBoundToProject(event, { projectDir, channel: 'leader-persona:save-project' });
      assertWritableSafePath(projectDir);
      return saveProjectLeaderPersonaOverride(projectDir, override);
    },
  );
  handleIdempotent('leader-persona:resolve-effective', async (event, projectDir?: string) => {
    if (typeof projectDir === 'string' && projectDir.trim().length > 0) {
      assertSenderBoundToProject(event, {
        projectDir,
        channel: 'leader-persona:resolve-effective',
      });
      assertSafePath(projectDir);
      return resolveProjectEffectiveLeaderPersona(projectDir);
    }
    return resolveProjectEffectiveLeaderPersona(undefined);
  });
  handleIdempotent(
    'episode-batch-review:run',
    async (event, projectDir: string, request: unknown) => {
      assertSenderBoundToProject(event, { projectDir, channel: 'episode-batch-review:run' });
      assertSafePath(projectDir);
      assertNotShowcaseSandboxBilling({ event, projectDir });
      return runEpisodeBatchReviewForProject(projectDir, request);
    },
  );
  handleIdempotent('audit-rescue:run', async (event, projectDir: string, request: unknown) => {
    assertSenderBoundToProject(event, { projectDir, channel: 'audit-rescue:run' });
    assertWritableSafePath(projectDir);
    return runAuditRescueForProject(projectDir, request);
  });
}
