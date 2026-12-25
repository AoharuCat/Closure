import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, promises as fsPromises, readdirSync, readFileSync } from 'node:fs';
import {
  ensureDirAsync,
  existsAsync,
  lstatOrNullAsync,
  readDirEntriesAsync,
  readTextOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  registerPendingInquiryBranchesProvider,
  scanSkillOrProfileContent,
  type PendingInquiryBranchSummary,
} from '@closure/desktop-agent';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { loadProject } from '../sync';
import {
  actorAgendaClockSchema,
  actorAgendaStepSchema,
  branchMergeSelectionSchema,
  cardBoardDispatchInputSchema,
  causalRippleSchema,
  contradictionCategorySchema,
  contradictionDispositionSchema,
  DEEP_INQUIRY_BRANCH_PREFIX,
  DEEP_INQUIRY_CHANNELS,
  DEEP_INQUIRY_EVENT_CHANNEL,
  DEEP_INQUIRY_WAVE18_CHANNELS,
  deepInquiryAdoptSandboxInputSchema,
  deepInquiryConsultInputSchema,
  deepInquiryControlInputSchema,
  deepInquiryCreateInputSchema,
  deepInquiryDecisionInputSchema,
  deepInquiryPromoteConsultationInputSchema,
  deepInquiryStageApplyInputSchema,
  deepInquirySteerInputSchema,
  deepReadingActionInputSchema,
  deepReadingStartInputSchema,
  factionWorldClockSchema,
  foldPathForDenyOrKey,
  planChangeOpSchema,
  promoteReadingNoteInputSchema,
  readingDagCompareInputSchema,
  readingDagForkInputSchema,
  readingDagPresupposeInputSchema,
  readingDagRereadInputSchema,
  resolveEffectiveWorldSimAutonomyMode,
  runtimeLimitsPatchSchema,
  sessionTrackScopeSchema,
  WORKSPACE_DIRECTORY_NAME,
  WORLD_SIM_V2_CHANGED_CHANNEL,
  WORLD_SIM_V2_IPC_CHANNELS,
  worldSimEdgeSchema,
  type ActorAgendaClock,
  type BranchDryRunMergeReport,
  type CardBoardRunView,
  type CausalRipple,
  type DeepInquiryAdoptSandboxInput,
  type DeepInquiryAdoptSandboxResult,
  type DeepInquiryBranchMetadata,
  type DeepInquiryBranchRulingResult,
  type DeepInquiryConsultResult,
  type DeepInquiryControlResult,
  type DeepInquiryCreateResult,
  type DeepInquiryDecisionResult,
  type DeepInquiryDetailResult,
  type DeepInquiryGetLivingGapTreeResult,
  type DeepInquiryListExpertProfilesResult,
  type DeepInquiryListResult,
  type DeepInquiryPlanChangeResult,
  type DeepInquiryReadingDagActionResult,
  type DeepInquiryStageApplyResult,
  type DeepInquirySteerResult,
  type DeepInquiryUpdateLimitsResult,
  type DeepReadingDetailResult,
  type DeepReadingListResult,
  type ExpertProfileCatalogItem,
  type ExpertProfileRoleKind,
  type FactionWorldClock,
  type InquiryGenrePreset,
  type WorldSimAuditLog,
  type WorldSimAutonomyMode,
  type WorldSimDashboardState,
  type WorldSimEdge,
} from '@closure/shared-contracts';
import { stripUtf8Bom } from '@closure/storage-engine/db/craftMd';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  commitSimTickWithSafetyAnchor,
  getActorAgendaClockByActorId,
  getLatestCommittedSimTick,
  listActorAgendaClocks,
  listCausalRipples,
  listFactionWorldClocks,
  listWorldSimAtlasOverlays,
  listWorldSimAuditLogs,
  listWorldSimPatches,
  type CommitSimTickWithSafetyAnchorInput,
} from '../db/worldSimV2Repository';
import {
  createDomainActionRegistrar,
  type DomainActionContext,
  type DomainActionPathScopeConfig,
  type DomainActionRegistrar,
} from '../security/domainAction';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import {
  assertStrictlyInside,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  collectWorldSimAdultTrackScope,
  normalizeWorldSimDashboardStateForTrack,
  type WorldSimTrackFilterScope,
} from './worldSimV2Ipc';
import {
  canAuthorManageAdultInquiryRuns,
  isDualTrackHybridInquiryProject,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { emitDeepInquiryEvent, subscribeDeepInquiryEvents } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import { listExpertProfilesLayer1 } from '@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates';
import {
  applyInquiryPlanChange,
  controlInquiryRun,
  createInquiryRun,
  getInquiryRunDetail,
  getLivingGapTreeSnapshot,
  listInquiryRuns,
  markInquiryRunSeen,
  payloadHasAdultOnlyContent,
  promoteConsultationToGraphBranch,
  stopAndDrainInquiryRun,
  submitInquiryAuthorDecision,
  submitLeaderDecision,
  updateInquiryRunLimits,
} from '../runtime/deepInquiry/inquiryGraphV20';
import {
  stageInquiryApplyPlan,
  type WorldSandboxBranchPlan,
} from '../runtime/deepInquiry/producerV2';
import {
  compareReadingTurns,
  forkReadingTurn,
  getDeepReadingDetail,
  getReadingDagGraph,
  listDeepReadingSessions,
  presupposePremises,
  promoteReadingNoteToInquiry,
  rereadWithLens,
  runDeepReadingAction,
  startDeepReadingSession,
  stopAndDrainReadingSession,
} from '../runtime/deepInquiry/readingEngine';
import {
  consultCompletedSisterCard,
  dispatchParallelCardBoard,
  sendSteerMessageToSister,
} from '../runtime/deepInquiry/sisterNetwork';
import {
  deleteInquiryRowsByColumn,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  isDeepInquiryStoreOpen,
  resolveInquiryDbPath,
  withExistingDeepInquiryStoreReadonly,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import {
  discardDeepInquiryBranch,
  dryRunDeepInquiryBranchMergeForTrack,
  executeDeepInquiryBranchMerge,
  hasAdultRestrictedBranchReportContent,
  hasBranchAdultRestrictedValue,
  redactBranchReportForDualTrack,
  type DiscardDeepInquiryBranchResult,
  type ExecuteDeepInquiryBranchMergeResult,
} from '../runtime/deepInquiry/branchMergeCoordinator';
import { discardProjectBranchRef } from '@closure/creative-domains/runtime/deepInquiry/branchGitPlumbing';
import { readRunBranchMetadata } from '@closure/creative-domains/runtime/deepInquiry/branchRunStoreHelpers';
import {
  cleanupShadowBranchWorkspace,
  listActiveShadowWorkspacesForProject,
} from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';

export const DEEP_INQUIRY_BRANCH_CHANNELS = {
  branchDryRun: 'deepInquiry:branch-dry-run',
  branchMerge: 'deepInquiry:branch-merge',
  branchDiscard: 'deepInquiry:branch-discard',
} as const;

export const DEEP_INQUIRY_DELETE_CHANNELS = {
  deleteRun: 'deep-inquiry:delete-run',
  deleteReadingSession: 'deep-inquiry:delete-reading-session',
} as const;

export type DeleteDeepInquiryRunResult = {
  ok: boolean;
  deleted: boolean;
  runId: string;
  removedDbRows: number;
  removedArtifactPaths: string[];
  error?: string;
};
export type DeleteDeepReadingSessionResult = {
  ok: boolean;
  deleted: boolean;
  sessionId: string;
  removedDbRows: number;
  removedArtifactPaths: string[];
  error?: string;
};

const SAFE_INQUIRY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const safeInquiryIdSchema = z
  .string()
  .trim()
  .regex(SAFE_INQUIRY_ID_RE, 'DEEP_INQUIRY_INVALID_ID: 非法的单段研读标识');
function assertSafeInquiryId(raw: string, label: 'runId' | 'sessionId'): string {
  const id = raw.trim();
  if (!SAFE_INQUIRY_ID_RE.test(id) || id === '.' || id === '..')
    throw new Error(`DEEP_INQUIRY_INVALID_ID: 非法的 ${label}（禁止路径分隔符或上级穿越段）`);
  return id;
}

const trackScopeFields = {
  requestedTrack: sessionTrackScopeSchema.optional(),
  targetChapterId: z.string().trim().min(1).max(200).optional(),
};
const projectOnlyInputSchema = z.object({ projectPath: z.string().min(1), ...trackScopeFields });
const projectAndRunInputSchema = projectOnlyInputSchema.extend({ runId: safeInquiryIdSchema });
const readingSessionOnlyInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: safeInquiryIdSchema,
});
const createRunIpcInputSchema = deepInquiryCreateInputSchema.extend({
  enableWebResearch: z.boolean().optional(),
});
const getRunDetailInputSchema = projectAndRunInputSchema.extend({
  includeApplyPlanCandidates: z.boolean().optional(),
});
const controlRunIpcInputSchema = deepInquiryControlInputSchema.extend(trackScopeFields);
const readingDetailInputSchema = projectOnlyInputSchema.extend({
  sessionId: safeInquiryIdSchema,
  physicalPage: z.number().int().positive().optional(),
});
const getLivingGapTreeInputSchema = projectAndRunInputSchema.extend({
  includeCoverageAudit: z.boolean().optional(),
});
const updateLimitsInputSchema = projectAndRunInputSchema.extend({
  limitsPatch: runtimeLimitsPatchSchema,
  userInstructions: z.array(z.string().min(1)).optional(),
});

const wave18PlanChangeOpSchema = z.union([
  planChangeOpSchema,
  z.object({
    op: z.literal('consult'),
    cardId: z.string().min(1),
    question: z.string().min(1),
    promote: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('promote'),
    consultationId: z.string().min(1),
  }),
]);

const wave18PlanChangeInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: safeInquiryIdSchema,
  op: wave18PlanChangeOpSchema,
});

const wave18BranchRulingInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: safeInquiryIdSchema,
  nodeId: z.string().min(1).optional(),
  pathKey: z.string().min(1).optional(),
  action: z.enum([
    'approve',
    'reject',
    'override',
    'reframe',
    'defer',
    'reopen',
    'intentionally_blank',
  ]),
  reason: z.string().optional(),
  authorConstraint: z.string().optional(),
  authorConstraints: z.array(z.string().min(1)).optional(),
  overrideNote: z.string().optional(),
  proposedQuestion: z.string().optional(),
  rebuttalToReason: z.string().optional(),
  selectedOptionIds: z.array(z.string().min(1)).optional(),
  contradictionRulings: z
    .array(
      z.object({
        contradictionId: z.string().min(1),
        disposition: contradictionDispositionSchema,
        overrideCategory: contradictionCategorySchema.optional(),
        note: z.string().optional(),
      }),
    )
    .optional(),
});

const wave18ReadingDagActionInputSchema = z.discriminatedUnion('action', [
  readingDagForkInputSchema.extend({ action: z.literal('fork'), sessionId: safeInquiryIdSchema }),
  readingDagCompareInputSchema.extend({
    action: z.literal('compare'),
    sessionId: safeInquiryIdSchema,
  }),
  readingDagRereadInputSchema.extend({
    action: z.literal('reread'),
    sessionId: safeInquiryIdSchema,
  }),
  readingDagPresupposeInputSchema.extend({
    action: z.literal('presuppose'),
    sessionId: safeInquiryIdSchema,
  }),
  z.object({
    action: z.literal('graph'),
    projectPath: z.string().min(1),
    sessionId: safeInquiryIdSchema,
  }),
]);

const listExpertProfilesInputSchema = z
  .object({
    projectPath: z.string().min(1).optional(),
    preset: z
      .enum([
        'worldbuilding-progressive',
        'romance-psychological',
        'niche-lore-archivist',
        'mystery-asymmetry',
      ])
      .optional(),
    includeBlocked: z.boolean().optional(),
  })
  .optional();

const branchDryRunInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: safeInquiryIdSchema,
  selection: branchMergeSelectionSchema.optional(),
});

const branchMergeInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: safeInquiryIdSchema,
  selection: branchMergeSelectionSchema.optional(),
  requireCleanDirectMerge: z.boolean().optional(),
  commitMessage: z.string().max(400).optional(),
  deleteBranchAfter: z.boolean().optional(),
});

const branchDiscardInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: safeInquiryIdSchema,
});

const MAX_EXPERT_PROFILE_FILE_BYTES = 64 * 1024;
const SAFE_EXPERT_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const DTO_SECRET_FRAGMENT_RE =
  /\b(?:sk-or-[A-Za-z0-9._-]+|sk-(?:proj-|ant-)?[A-Za-z0-9._-]{16,}|pst-[A-Za-z0-9_-]{12,}|csv1:[A-Za-z0-9+/=]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi;

function sanitizeFindingExcerptForDto(excerpt: string | undefined): string | undefined {
  if (!excerpt) return undefined;
  return excerpt.replace(DTO_SECRET_FRAGMENT_RE, '[REDACTED]');
}

function hasAdultRestrictedWave18Payload(payload: unknown): boolean {
  if (payloadHasAdultOnlyContent(payload)) return true;
  return hasBranchAdultRestrictedValue(payload);
}

function parseExpertFrontmatterLayer1(raw: string): Record<string, unknown> {
  const clean = stripUtf8Bom(raw).replace(/\r\n/g, '\n');
  if (!clean.startsWith('---\n') && clean !== '---') return {};
  const endIdx = clean.indexOf('\n---', 3);
  if (endIdx < 0) return {};
  try {
    const parsed = yaml.parse(clean.slice(4, endIdx));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed frontmatter falls back to filename-derived descriptor
  }
  return {};
}

function normalizeExpertRoleKind(raw: unknown): ExpertProfileRoleKind {
  return raw === 'reader' || raw === 'verifier' || raw === 'explorer' ? raw : 'explorer';
}

function normalizeExpertPreset(raw: unknown): InquiryGenrePreset | undefined {
  if (
    raw === 'worldbuilding-progressive' ||
    raw === 'romance-psychological' ||
    raw === 'niche-lore-archivist' ||
    raw === 'mystery-asymmetry' ||
    raw === 'auto'
  ) {
    return raw;
  }
  return undefined;
}

function scanExpertProfilesDirForCatalog(
  dirPath: string,
  source: 'project' | 'user',
  allowAdult: boolean,
  includeBlocked: boolean,
): ExpertProfileCatalogItem[] {
  if (!existsSync(dirPath)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dirPath)
      .filter((name) => name.toLowerCase().endsWith('.md'))
      .sort();
  } catch {
    return [];
  }
  const items: ExpertProfileCatalogItem[] = [];
  for (const fileName of entries) {
    const fullPath = path.join(dirPath, fileName);
    try {
      const stat = lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_EXPERT_PROFILE_FILE_BYTES) {
        continue;
      }
      const raw = readFileSync(fullPath, 'utf8');
      const fallbackId = fileName
        .replace(/\.md$/i, '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-');
      const fm = parseExpertFrontmatterLayer1(raw);
      const rawId = typeof fm.id === 'string' && fm.id.trim() ? fm.id.trim() : fallbackId;
      if (!SAFE_EXPERT_PROFILE_ID_RE.test(rawId)) continue;

      const name = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : rawId;
      const describe =
        typeof fm.describe === 'string' && fm.describe.trim()
          ? (sanitizeFindingExcerptForDto(fm.describe.trim().slice(0, 220)) ??
            `自定义领域专家：${name}`)
          : `自定义领域专家：${name}`;
      const focusDimension =
        typeof fm.focusDimension === 'string' && fm.focusDimension.trim()
          ? fm.focusDimension.trim()
          : 'custom';
      const domainTags = Array.isArray(fm.domainTags)
        ? fm.domainTags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim())
        : [];
      const preset = normalizeExpertPreset(fm.preset);

      if (!allowAdult && hasAdultRestrictedWave18Payload({ name, describe, domainTags, raw })) {
        continue;
      }

      const scan = scanSkillOrProfileContent(raw, {
        name: rawId,
        source: 'expert-profile',
        path: fullPath,
      });
      if (scan.verdict === 'blocked' && !includeBlocked) {
        continue;
      }

      items.push({
        id: rawId,
        name,
        focusDimension,
        roleKind: normalizeExpertRoleKind(fm.roleKind),
        describe,
        domainTags,
        ...(preset ? { preset } : {}),
        supportsLocalWorkFastPath:
          fm.localWorkFastPath === true || fm.supportsLocalWorkFastPath === true,
        source,
        filePath: fullPath,
        securityVerdict: scan.verdict,
        securityFindings: scan.findings.map((f) => ({
          ruleId: f.ruleId,
          category: f.category,
          severity: f.severity,
          message: f.message,
          ...(f.excerpt !== undefined ? { excerpt: sanitizeFindingExcerptForDto(f.excerpt) } : {}),
        })),
        blockedReasons: [...scan.blockedReasons],
        warnings: [...scan.warnings],
        selectable: scan.verdict !== 'blocked',
      });
    } catch {
      // Ignore unreadable custom expert file
    }
  }
  return items;
}

export function buildExpertProfileCatalogForIpc(options?: {
  readonly projectPath?: string;
  readonly userHomeDir?: string;
  readonly preset?: Exclude<InquiryGenrePreset, 'auto'>;
  readonly allowAdult?: boolean;
  readonly includeBlocked?: boolean;
}): DeepInquiryListExpertProfilesResult {
  const allowAdult = options?.allowAdult ?? false;
  const includeBlocked = options?.includeBlocked ?? true;
  const byId = new Map<string, ExpertProfileCatalogItem>();

  for (const builtin of listExpertProfilesLayer1({
    ...(options?.preset ? { preset: options.preset } : {}),
    userHomeDir: '',
  })) {
    byId.set(builtin.id, {
      ...builtin,
      securityVerdict: 'clean',
      securityFindings: [],
      blockedReasons: [],
      warnings: [],
      selectable: true,
    });
  }

  const userHome =
    options?.userHomeDir !== undefined
      ? options.userHomeDir
      : (() => {
          try {
            return homedir();
          } catch {
            return '';
          }
        })();
  if (userHome) {
    const userDir = path.join(userHome, WORKSPACE_DIRECTORY_NAME, 'experts');
    for (const item of scanExpertProfilesDirForCatalog(
      userDir,
      'user',
      allowAdult,
      includeBlocked,
    )) {
      byId.set(item.id, item);
    }
  }

  if (options?.projectPath && options.projectPath.trim()) {
    const projectDir = path.join(
      path.resolve(options.projectPath),
      WORKSPACE_DIRECTORY_NAME,
      'experts',
    );
    for (const item of scanExpertProfilesDirForCatalog(
      projectDir,
      'project',
      allowAdult,
      includeBlocked,
    )) {
      byId.set(item.id, item);
    }
  }

  const profiles = [...byId.values()];
  if (options?.preset) {
    profiles.sort((a, b) => {
      const aRank =
        a.source === 'project' ? 0 : a.preset === options.preset ? 1 : a.source === 'user' ? 2 : 3;
      const bRank =
        b.source === 'project' ? 0 : b.preset === options.preset ? 1 : b.source === 'user' ? 2 : 3;
      return aRank - bRank || a.id.localeCompare(b.id);
    });
  }
  const result: DeepInquiryListExpertProfilesResult = { ok: true, profiles };
  assertNoSecretLeakInDto(result);
  return result;
}

function normalizeInquiryBroadcastProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
}

function isRunHiddenForTrack(projectPath: string, runId: string, allowAdult: boolean): boolean {
  if (allowAdult) return false;
  if (!hasInquiryDbOnDisk(projectPath) && !isDeepInquiryStoreOpen(projectPath)) return false;
  try {
    const detail = getInquiryRunDetail({ projectPath, runId, includeApplyPlanCandidates: true });
    return Boolean(detail.ok && payloadHasAdultOnlyContent(detail));
  } catch {
    return false;
  }
}

function shouldShortCircuitEmptyInquiryRead(
  projectPath: string,
  isShowcaseSandbox: boolean,
): boolean {
  if (hasInquiryDbOnDisk(projectPath)) return false;
  return isShowcaseSandbox || !isDeepInquiryStoreOpen(projectPath);
}

function inquiryPathScope(
  mode: 'read' | 'write',
  rawProjectPath: string,
): DomainActionPathScopeConfig {
  const resolved = path.resolve(rawProjectPath);
  return {
    mode,
    paths: [resolved],
    strictInsideBase: resolved,
    strictInsideTargets: [path.join(resolved, WORKSPACE_DIRECTORY_NAME, 'inquiry')],
  };
}

function broadcastToProjectWindows(projectPath: string, channel: string, payload: unknown): void {
  let windows: BrowserWindow[];
  try {
    windows = BrowserWindow?.getAllWindows?.() ?? [];
  } catch {
    return;
  }
  const targetKey = projectPath ? normalizeInquiryBroadcastProjectKey(projectPath) : '';
  const requiresAdultTrack = payloadHasAdultOnlyContent(payload);
  for (const win of windows) {
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.())
      continue;
    let trackDir = projectPath;
    if (typeof win.webContents.id === 'number') {
      const watchedDir = resolveSenderWatchedProjectDirSafe(win.webContents.id);
      if (
        !watchedDir ||
        !targetKey ||
        normalizeInquiryBroadcastProjectKey(watchedDir) !== targetKey
      )
        continue;
      trackDir = watchedDir;
    }
    if (
      requiresAdultTrack &&
      !resolveProjectEffectiveRatingTrack(path.resolve(trackDir)).allowAdult &&
      !isDualTrackHybridInquiryProject(path.resolve(trackDir))
    )
      continue;
    try {
      win.webContents.send(channel, payload);
    } catch {
      /* ignore window teardown races */
    }
  }
}

function guardWritableDeepInquiryProjectPath(projectPath: string): string {
  const resolved = path.resolve(projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: resolved });
  assertWritableSafePath(resolved);
  assertWithinProject(resolved, path.join(resolved, WORKSPACE_DIRECTORY_NAME, 'inquiry'));
  return resolved;
}

function lstatSafe(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

async function resolveElectronTrashItem(): Promise<((fullPath: string) => Promise<void>) | null> {
  try {
    const electron = await import('electron');
    const trashItem = (electron as { shell?: { trashItem?: (fullPath: string) => Promise<void> } })
      ?.shell?.trashItem;
    return typeof trashItem === 'function' ? trashItem : null;
  } catch {
    return null;
  }
}

async function safeTrashPath(
  projectPath: string,
  absTarget: string,
  labelPrefix: string,
): Promise<void> {
  const resolvedProject = path.resolve(projectPath);
  const resolvedTarget = path.resolve(absTarget);
  assertStrictlyInside(resolvedProject, resolvedTarget);
  const targetStat = await lstatOrNullAsync(resolvedTarget);
  if (!targetStat) return;
  if (targetStat.isSymbolicLink())
    throw new Error(
      `DEEP_INQUIRY_SYMLINK_FORBIDDEN: ${path.relative(resolvedProject, resolvedTarget)}`,
    );

  const trashItem = await resolveElectronTrashItem();
  if (trashItem) {
    await trashItem(resolvedTarget);
    if (!(await existsAsync(resolvedTarget))) {
      return;
    }
  }

  const wsRoot = path.join(resolvedProject, WORKSPACE_DIRECTORY_NAME);
  const trashRoot = path.join(wsRoot, 'trash');
  for (const ancestor of [wsRoot, trashRoot]) {
    if ((await lstatOrNullAsync(ancestor))?.isSymbolicLink()) {
      throw new Error(
        `DEEP_INQUIRY_SYMLINK_FORBIDDEN: ${path.relative(resolvedProject, ancestor)}`,
      );
    }
  }
  const safePrefix = labelPrefix.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'inquiry';
  const bucketDir = path.join(trashRoot, `${safePrefix}-${Date.now()}-${randomUUID().slice(0, 6)}`);
  assertStrictlyInside(resolvedProject, bucketDir);
  await ensureDirAsync(bucketDir);
  const dest = path.join(bucketDir, path.basename(resolvedTarget));
  assertStrictlyInside(resolvedProject, dest);
  await fsPromises.rename(resolvedTarget, dest);
}

function collectSafeInquiryArtifactCandidates(
  projectPath: string,
  bucket: 'runs' | 'artifacts' | 'reading',
  rawId: string,
): string[] {
  const safeId = assertSafeInquiryId(rawId, bucket === 'reading' ? 'sessionId' : 'runId');
  const candidates: string[] = [];
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, '.orison']) {
    const wsRoot = path.resolve(projectPath, wsDir);
    const inquiryRoot = path.resolve(wsRoot, 'inquiry');
    const bucketRoot = path.resolve(inquiryRoot, bucket);
    const candidate = path.resolve(bucketRoot, safeId);
    if (path.dirname(candidate) !== bucketRoot || path.basename(candidate) !== safeId) {
      throw new Error(`DEEP_INQUIRY_PATH_CONTAINMENT_VIOLATION: ${bucket}/${safeId}`);
    }
    for (const ancestor of [wsRoot, inquiryRoot, bucketRoot]) {
      if (lstatSafe(ancestor)?.isSymbolicLink())
        throw new Error(`DEEP_INQUIRY_SYMLINK_FORBIDDEN: ${wsDir}/inquiry/${bucket}`);
    }
    const candStat = lstatSafe(candidate);
    if (!candStat) continue;
    if (candStat.isSymbolicLink())
      throw new Error(`DEEP_INQUIRY_SYMLINK_FORBIDDEN: ${bucket}/${safeId}`);
    assertStrictlyInside(bucketRoot, candidate);
    candidates.push(candidate);
  }
  return candidates;
}

async function removeInquiryArtifactSubdir(
  projectPath: string,
  bucket: 'runs' | 'artifacts' | 'reading',
  rawId: string,
): Promise<string[]> {
  const removed: string[] = [];
  for (const candidate of collectSafeInquiryArtifactCandidates(projectPath, bucket, rawId)) {
    await safeTrashPath(projectPath, candidate, `inquiry-${bucket}-${rawId}`);
    removed.push(path.relative(projectPath, candidate).split(path.sep).join('/'));
  }
  return removed;
}

const WORKSPACE_RESEARCH_DIR_RE = /^research\/[^/\\]+$/;
const WORKSPACE_READING_DIR_RE = /^reading\/[^/\\]+$/;
const RESEARCH_MARKER_NAMES = [
  '00-brief.md',
  '01-plan.md',
  'cards',
  'REPORT.md',
  'AUDIT_REPORT.md',
  'HIGHLIGHTS.md',
] as const;
const READING_MARKER_NAMES = ['HIGHLIGHTS.md', '00-brief.md', '01-plan.md', 'REPORT.md'] as const;

function resolveSafeWorkspaceArtifactDir(
  projectPath: string,
  kind: 'research' | 'reading',
  rawRelPath: string | null | undefined,
  entityId: string,
): { absDir: string; relPath: string } | null {
  if (typeof rawRelPath !== 'string') return null;
  const relPath = rawRelPath.trim();
  if (!relPath || relPath.includes('\0')) return null;
  const pattern = kind === 'research' ? WORKSPACE_RESEARCH_DIR_RE : WORKSPACE_READING_DIR_RE;
  if (!pattern.test(relPath)) return null;
  const seg = relPath.slice(kind.length + 1);
  if (!seg || seg === '.' || seg === '..') return null;

  const resolvedProject = path.resolve(projectPath);
  const parentDir = path.resolve(resolvedProject, kind);
  const absDir = path.resolve(resolvedProject, relPath);
  if (path.dirname(absDir) !== parentDir || path.basename(absDir) !== seg) {
    throw new Error(`DEEP_INQUIRY_PATH_CONTAINMENT_VIOLATION: ${relPath}`);
  }
  for (const ancestor of [resolvedProject, parentDir]) {
    if (lstatSafe(ancestor)?.isSymbolicLink()) {
      throw new Error(`DEEP_INQUIRY_SYMLINK_FORBIDDEN: ${kind}`);
    }
  }
  const candStat = lstatSafe(absDir);
  if (!candStat) return null;
  if (candStat.isSymbolicLink()) {
    throw new Error(`DEEP_INQUIRY_SYMLINK_FORBIDDEN: ${relPath}`);
  }
  assertStrictlyInside(resolvedProject, parentDir);
  assertStrictlyInside(parentDir, absDir);
  if (!candStat.isDirectory()) return null;

  const markers = kind === 'research' ? RESEARCH_MARKER_NAMES : READING_MARKER_NAMES;
  const hasMarker = markers.some((name) => existsSync(path.join(absDir, name)));
  const dirLower = seg.toLowerCase();
  const idLower = entityId.toLowerCase();
  const short6 = idLower.slice(0, 6);
  const tailMatch =
    dirLower === idLower ||
    dirLower.endsWith(`-${idLower}`) ||
    (short6.length >= 4 && dirLower.endsWith(`-${short6}`));
  if (!hasMarker && !tailMatch) {
    return null;
  }
  return { absDir, relPath };
}

async function removeStagedApplicationsForRun(
  projectPath: string,
  runId: string,
): Promise<string[]> {
  const removed: string[] = [];
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, '.orison']) {
    const wsRoot = path.resolve(projectPath, wsDir);
    const inquiryRoot = path.resolve(wsRoot, 'inquiry');
    const stagedDir = path.resolve(inquiryRoot, 'staged-applications');
    for (const ancestor of [wsRoot, inquiryRoot, stagedDir]) {
      if ((await lstatOrNullAsync(ancestor))?.isSymbolicLink()) {
        throw new Error(`DEEP_INQUIRY_SYMLINK_FORBIDDEN: ${wsDir}/inquiry/staged-applications`);
      }
    }
    const dirStat = await lstatOrNullAsync(stagedDir);
    if (!dirStat || !dirStat.isDirectory()) continue;
    const dirents = await readDirEntriesAsync(stagedDir).catch(() => []);
    for (const dirent of dirents) {
      const name = dirent.name;
      if (!name.endsWith('.json')) continue;
      const fullPath = path.resolve(stagedDir, name);
      if (path.dirname(fullPath) !== stagedDir) continue;
      assertStrictlyInside(stagedDir, fullPath);
      const st = await lstatOrNullAsync(fullPath);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      let parsed: unknown;
      try {
        const raw = await readTextOrNullAsync(fullPath);
        if (raw === null) continue;
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (parsed && typeof parsed === 'object' && (parsed as { runId?: unknown }).runId === runId) {
        await safeTrashPath(projectPath, fullPath, `inquiry-staged-${runId}`);
        removed.push(path.relative(projectPath, fullPath).split(path.sep).join('/'));
      }
    }
  }
  return removed;
}

function cleanupUnappliedInquiryAuthorProposals(projectPath: string, runId: string): number {
  const piDurablePath = path.join(
    projectPath,
    WORKSPACE_DIRECTORY_NAME,
    'runtime',
    'pi-durable.sqlite',
  );
  if (!existsSync(piDurablePath)) return 0;
  let db: ReturnType<typeof openManagedSqliteDatabase> | null = null;
  try {
    db = openManagedSqliteDatabase(piDurablePath);
    const hasProposals = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'closure_research_author_proposals'",
        )
        .get(),
    );
    if (!hasProposals) return 0;
    const rows = db
      .prepare(
        `SELECT DISTINCT project_path, proposal_id
         FROM closure_research_author_proposals
        WHERE activity_id = ? AND proposal_kind = 'deep-inquiry.apply-plan'`,
      )
      .all(runId) as Array<{ project_path: string; proposal_id: string }>;
    if (rows.length === 0) return 0;

    const hasOccurrences = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'closure_pi_occurrences'",
        )
        .get(),
    );
    const hasDecisions = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'closure_research_author_decisions'",
        )
        .get(),
    );

    let removed = 0;
    db.transaction(() => {
      for (const row of rows) {
        let isApplied = false;
        if (hasOccurrences) {
          const hashPrefix = createHash('sha256')
            .update(row.project_path)
            .digest('hex')
            .slice(0, 8);
          const occPrefix = `author-apply:${hashPrefix}:${row.proposal_id}:%`;
          const appliedRow = db!
            .prepare(
              `SELECT 1 FROM closure_pi_occurrences
              WHERE occurrence_key LIKE ?
                AND (status IN ('committed', 'applied', 'completed') OR result_json LIKE '%"status":"applied"%')
              LIMIT 1`,
            )
            .get(occPrefix);
          isApplied = Boolean(appliedRow);
        }
        if (isApplied) continue;
        if (hasDecisions) {
          removed += db!
            .prepare(
              `DELETE FROM closure_research_author_decisions
              WHERE project_path = ? AND proposal_id = ?`,
            )
            .run(row.project_path, row.proposal_id).changes;
        }
        removed += db!
          .prepare(
            `DELETE FROM closure_research_author_proposals
            WHERE project_path = ? AND proposal_id = ? AND activity_id = ? AND proposal_kind = 'deep-inquiry.apply-plan'`,
          )
          .run(row.project_path, row.proposal_id, runId).changes;
      }
    })();
    return removed;
  } catch {
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

function clearPromotedRunReferenceInReadingTurns(
  db: ReturnType<typeof openManagedSqliteDatabase>,
  runId: string,
): number {
  const hasReadingTurns = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reading_turns'").get(),
  );
  if (!hasReadingTurns) return 0;
  const cols = db.prepare('PRAGMA table_info(reading_turns)').all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'promoted_run_id')) return 0;
  return db
    .prepare('UPDATE reading_turns SET promoted_run_id = NULL WHERE promoted_run_id = ?')
    .run(runId).changes;
}

const SINGLE_ITEM_DELETE_DRAIN_TIMEOUT_MS = 5_000;

export async function deleteDeepInquiryRun(
  projectPathInput: string,
  runIdInput: string,
): Promise<DeleteDeepInquiryRunResult> {
  const projectPath = guardWritableDeepInquiryProjectPath(projectPathInput);
  const runId = assertSafeInquiryId(runIdInput, 'runId');
  collectSafeInquiryArtifactCandidates(projectPath, 'runs', runId);
  collectSafeInquiryArtifactCandidates(projectPath, 'artifacts', runId);

  // Stop any live in-memory controller (regardless of transient DB status) and drain before deleting.
  await stopAndDrainInquiryRun(projectPath, runId, SINGLE_ITEM_DELETE_DRAIN_TIMEOUT_MS).catch(
    () => undefined,
  );

  const dbPath = resolveInquiryDbPath(projectPath);
  let artifactDirRelPath: string | undefined;
  let branchMetadata: DeepInquiryBranchMetadata | undefined;
  let safeWorkspaceDir: { absDir: string; relPath: string } | null = null;
  let removedDbRows = 0;
  let hadRunRow = false;

  const activeShadowReg = listActiveShadowWorkspacesForProject(projectPath).find(
    (r) => r.runId === runId,
  );

  if (await existsAsync(dbPath)) {
    // Read artifact_dir_rel_path & branchMetadata BEFORE deleting DB rows.
    if (isDeepInquiryStoreOpen(projectPath)) {
      const store = getDeepInquiryStore(projectPath);
      artifactDirRelPath = store.getRunSummary(runId)?.artifactDirRelPath;
      branchMetadata = store.getRunBranchMetadata(runId);
      safeWorkspaceDir = resolveSafeWorkspaceArtifactDir(
        projectPath,
        'research',
        artifactDirRelPath,
        runId,
      );
      const res = store.deleteRunCascade(runId);
      hadRunRow = res.hadRow;
      removedDbRows = res.removedDbRows;
      const auxDb = openManagedSqliteDatabase(dbPath);
      try {
        clearPromotedRunReferenceInReadingTurns(auxDb, runId);
      } finally {
        auxDb.close();
      }
    } else {
      const db = openManagedSqliteDatabase(dbPath);
      try {
        const hasRuns = Boolean(
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inquiry_runs'")
            .get(),
        );
        if (hasRuns) {
          const cols = db.prepare('PRAGMA table_info(inquiry_runs)').all() as Array<{
            name?: string;
          }>;
          if (cols.some((c) => c.name === 'artifact_dir_rel_path')) {
            const row = db
              .prepare('SELECT artifact_dir_rel_path FROM inquiry_runs WHERE run_id = ?')
              .get(runId) as { artifact_dir_rel_path?: string } | undefined;
            artifactDirRelPath = row?.artifact_dir_rel_path;
          }
          try {
            branchMetadata = readRunBranchMetadata(db, runId);
          } catch {
            // Legacy DB without v22 branch metadata columns
          }
        }
        safeWorkspaceDir = resolveSafeWorkspaceArtifactDir(
          projectPath,
          'research',
          artifactDirRelPath,
          runId,
        );
        clearPromotedRunReferenceInReadingTurns(db, runId);
        const res = deleteInquiryRowsByColumn(db, 'run_id', 'inquiry_runs', runId);
        hadRunRow = res.hadRow;
        removedDbRows = res.removedDbRows;
      } finally {
        db.close();
      }
    }
  }

  // Wave 20B P1 #9a: release shadow branch workspace slot & discard `di/<runId>` ref so deleted runs never leak max-3 slots.
  let cleanedShadowBranch = false;
  const branchNameToDiscard = branchMetadata?.branchName ?? activeShadowReg?.branchName;
  const shadowWorkspaceToClean =
    branchMetadata?.shadowWorkspacePath ?? activeShadowReg?.shadowWorkspacePath;
  if (shadowWorkspaceToClean || activeShadowReg) {
    await cleanupShadowBranchWorkspace({
      mainProjectPath: projectPath,
      runId,
      ...(shadowWorkspaceToClean ? { shadowWorkspacePath: shadowWorkspaceToClean } : {}),
    }).catch(() => undefined);
    cleanedShadowBranch = true;
  }
  if (branchNameToDiscard && branchNameToDiscard.startsWith(DEEP_INQUIRY_BRANCH_PREFIX)) {
    const refRes = await discardProjectBranchRef({
      mainProjectPath: projectPath,
      branchName: branchNameToDiscard,
    }).catch(() => ({ deleted: false }));
    if (refRes.deleted) cleanedShadowBranch = true;
  }

  removedDbRows += cleanupUnappliedInquiryAuthorProposals(projectPath, runId);

  const removedArtifactPaths: string[] = [];
  const trashErrors: string[] = [];

  try {
    removedArtifactPaths.push(...(await removeInquiryArtifactSubdir(projectPath, 'runs', runId)));
    removedArtifactPaths.push(
      ...(await removeInquiryArtifactSubdir(projectPath, 'artifacts', runId)),
    );
    removedArtifactPaths.push(...(await removeStagedApplicationsForRun(projectPath, runId)));
    if (safeWorkspaceDir) {
      await safeTrashPath(projectPath, safeWorkspaceDir.absDir, `inquiry-${runId}`);
      removedArtifactPaths.push(safeWorkspaceDir.relPath);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('DEEP_INQUIRY_SYMLINK_FORBIDDEN') ||
      msg.includes('DEEP_INQUIRY_PATH_CONTAINMENT_VIOLATION') ||
      msg.includes('DEEP_INQUIRY_INVALID_ID')
    ) {
      throw err;
    }
    trashErrors.push(msg);
  }

  const deleted =
    hadRunRow || removedDbRows > 0 || removedArtifactPaths.length > 0 || cleanedShadowBranch;
  if (deleted) emitDeepInquiryEvent({ projectPath, runId, kind: 'run-updated' });
  if (trashErrors.length > 0) {
    return {
      ok: false,
      deleted,
      runId,
      removedDbRows,
      removedArtifactPaths,
      error: trashErrors.join('; '),
    };
  }
  return { ok: true, deleted, runId, removedDbRows, removedArtifactPaths };
}

export async function deleteDeepReadingSession(
  projectPathInput: string,
  sessionIdInput: string,
): Promise<DeleteDeepReadingSessionResult> {
  const projectPath = guardWritableDeepInquiryProjectPath(projectPathInput);
  const sessionId = assertSafeInquiryId(sessionIdInput, 'sessionId');
  collectSafeInquiryArtifactCandidates(projectPath, 'reading', sessionId);

  // Abort and drain any active deep-reading action for this session before deleting rows/artifacts.
  await stopAndDrainReadingSession(
    projectPath,
    sessionId,
    SINGLE_ITEM_DELETE_DRAIN_TIMEOUT_MS,
  ).catch(() => undefined);

  const dbPath = resolveInquiryDbPath(projectPath);
  let artifactDirRelPath: string | undefined;
  let safeWorkspaceDir: { absDir: string; relPath: string } | null = null;
  let removedDbRows = 0;
  let hadSessionRow = false;

  if (await existsAsync(dbPath)) {
    // Read artifact_dir_rel_path & validate workspace target BEFORE deleting DB rows.
    if (isDeepInquiryStoreOpen(projectPath)) {
      const store = getDeepInquiryStore(projectPath);
      artifactDirRelPath = store.getReadingSession(sessionId)?.artifactDirRelPath;
      safeWorkspaceDir = resolveSafeWorkspaceArtifactDir(
        projectPath,
        'reading',
        artifactDirRelPath,
        sessionId,
      );
      const res = store.deleteReadingSessionCascade(sessionId);
      hadSessionRow = res.hadRow;
      removedDbRows = res.removedDbRows;
    } else {
      const db = openManagedSqliteDatabase(dbPath);
      try {
        const hasReading = Boolean(
          db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reading_sessions'",
            )
            .get(),
        );
        if (hasReading) {
          const cols = db.prepare('PRAGMA table_info(reading_sessions)').all() as Array<{
            name?: string;
          }>;
          if (cols.some((c) => c.name === 'artifact_dir_rel_path')) {
            const row = db
              .prepare('SELECT artifact_dir_rel_path FROM reading_sessions WHERE session_id = ?')
              .get(sessionId) as { artifact_dir_rel_path?: string } | undefined;
            artifactDirRelPath = row?.artifact_dir_rel_path;
          }
        }
        safeWorkspaceDir = resolveSafeWorkspaceArtifactDir(
          projectPath,
          'reading',
          artifactDirRelPath,
          sessionId,
        );
        const res = deleteInquiryRowsByColumn(db, 'session_id', 'reading_sessions', sessionId);
        hadSessionRow = res.hadRow;
        removedDbRows = res.removedDbRows;
      } finally {
        db.close();
      }
    }
  }

  const removedArtifactPaths: string[] = [];
  const trashErrors: string[] = [];

  try {
    removedArtifactPaths.push(
      ...(await removeInquiryArtifactSubdir(projectPath, 'reading', sessionId)),
    );
    if (safeWorkspaceDir) {
      await safeTrashPath(projectPath, safeWorkspaceDir.absDir, `reading-${sessionId}`);
      removedArtifactPaths.push(safeWorkspaceDir.relPath);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('DEEP_INQUIRY_SYMLINK_FORBIDDEN') ||
      msg.includes('DEEP_INQUIRY_PATH_CONTAINMENT_VIOLATION') ||
      msg.includes('DEEP_INQUIRY_INVALID_ID')
    ) {
      throw err;
    }
    trashErrors.push(msg);
  }

  const deleted = hadSessionRow || removedDbRows > 0 || removedArtifactPaths.length > 0;
  if (trashErrors.length > 0) {
    return {
      ok: false,
      deleted,
      sessionId,
      removedDbRows,
      removedArtifactPaths,
      error: trashErrors.join('; '),
    };
  }
  return { ok: true, deleted, sessionId, removedDbRows, removedArtifactPaths };
}

function resolveWorldSimProjectContext(projectPath: string): {
  readonly projectId: string;
  readonly configuredAutonomyMode?: WorldSimAutonomyMode;
  readonly effectiveAutonomyMode: WorldSimAutonomyMode;
  readonly isLegacySilentFallback: boolean;
} {
  let registeredProjectId: string | undefined;
  try {
    registeredProjectId = getProject(projectPath)?.projectId;
  } catch {
    registeredProjectId = undefined;
  }

  let doc: Record<string, unknown> | null = null;
  try {
    doc = loadProject(projectPath) as Record<string, unknown> | null;
  } catch {
    doc = null;
  }

  const meta = (doc?.meta as { project_id?: string; id?: string } | undefined) ?? undefined;
  const projectId =
    registeredProjectId?.trim() || meta?.project_id?.trim() || meta?.id?.trim() || '';
  const worldSimCfg =
    (doc?.world_sim_v2 as { autonomyMode?: WorldSimAutonomyMode; enabled?: boolean } | undefined) ??
    undefined;
  const creativePrefs =
    (doc?.creative_preferences as { worldSimAutonomyMode?: WorldSimAutonomyMode } | undefined) ??
    undefined;
  const cards = Array.isArray(doc?.asset_cards) ? doc.asset_cards : [];
  const hasSeededNpcAutonomy = cards.some((card) => {
    if (!card || typeof card !== 'object') return false;
    const rec = card as { npcAutonomy?: Record<string, unknown> };
    return Boolean(
      rec.npcAutonomy &&
        Object.values(rec.npcAutonomy).some((v) => typeof v === 'string' && v.trim().length > 0),
    );
  });
  let hasActorClocks = false;
  let hasCommittedTicks = false;
  if (projectId) {
    try {
      hasActorClocks = listActorAgendaClocks(projectId).length > 0;
      hasCommittedTicks = Boolean(getLatestCommittedSimTick(projectId));
    } catch {
      hasActorClocks = false;
      hasCommittedTicks = false;
    }
  }
  const hasAnyNpcAutonomy = hasSeededNpcAutonomy || hasActorClocks;
  const configuredAutonomyMode = worldSimCfg?.autonomyMode ?? creativePrefs?.worldSimAutonomyMode;
  const isNewOrEnabled =
    worldSimCfg?.enabled === true || configuredAutonomyMode !== undefined || hasCommittedTicks;
  const effectiveAutonomyMode = resolveEffectiveWorldSimAutonomyMode(
    configuredAutonomyMode,
    hasAnyNpcAutonomy,
    isNewOrEnabled,
  );

  return {
    projectId,
    ...(configuredAutonomyMode ? { configuredAutonomyMode } : {}),
    effectiveAutonomyMode,
    isLegacySilentFallback:
      configuredAutonomyMode === undefined && !hasAnyNpcAutonomy && !isNewOrEnabled,
  };
}

function buildAdoptedDashboardState(
  projectId: string,
  meta: {
    readonly configuredAutonomyMode?: WorldSimAutonomyMode;
    readonly effectiveAutonomyMode: WorldSimAutonomyMode;
    readonly isLegacySilentFallback: boolean;
  },
  updatedAt: string,
): WorldSimDashboardState {
  const latestTick = getLatestCommittedSimTick(projectId) ?? undefined;
  return {
    projectId,
    ...(meta.configuredAutonomyMode ? { configuredAutonomyMode: meta.configuredAutonomyMode } : {}),
    effectiveAutonomyMode: meta.effectiveAutonomyMode,
    isLegacySilentFallback: meta.isLegacySilentFallback,
    activeActorClocks: listActorAgendaClocks(projectId),
    factionClocks: listFactionWorldClocks(projectId),
    ripples: listCausalRipples(projectId),
    recentPatches: listWorldSimPatches(projectId, { limit: 60 }),
    atlasOverlays: listWorldSimAtlasOverlays(projectId),
    recentAuditLogs: listWorldSimAuditLogs(projectId, { limit: 60 }),
    promotionRecommendations: [],
    ...(latestTick ? { latestTick } : {}),
    canRollbackLastTick: Boolean(latestTick && latestTick.status === 'committed'),
    updatedAt,
  };
}

function extractBranchPlanFromRun(
  projectPath: string,
  runId: string,
  branchId: string,
): WorldSandboxBranchPlan | null {
  const store = getDeepInquiryStore(projectPath);
  const reports = store.getRunReports(runId);
  for (const cand of reports.applyPlanCandidates) {
    const targetKind = String(cand.targetKind);
    if (targetKind !== 'world-undercurrent-plan') continue;
    const payload = cand.structuredPayload as Partial<WorldSandboxBranchPlan> | undefined;
    if (cand.candidateId === branchId || payload?.branchId === branchId) {
      if (payload && Array.isArray(payload.actorAgendaPlans)) {
        return {
          branchId: payload.branchId?.trim() || cand.candidateId,
          title: payload.title?.trim() || cand.title,
          summary: payload.summary?.trim() || cand.summary,
          pros: Array.isArray(payload.pros) ? payload.pros : [],
          cons: Array.isArray(payload.cons) ? payload.cons : [],
          ...(payload.recommended !== undefined ? { recommended: payload.recommended } : {}),
          ...(payload.affectedChaptersHint
            ? { affectedChaptersHint: payload.affectedChaptersHint }
            : {}),
          ...(payload.asOfEpisodeId ? { asOfEpisodeId: payload.asOfEpisodeId } : {}),
          actorAgendaPlans: payload.actorAgendaPlans,
          factionClocks: Array.isArray(payload.factionClocks) ? payload.factionClocks : [],
          causalRipples: Array.isArray(payload.causalRipples) ? payload.causalRipples : [],
          simEdges: Array.isArray(payload.simEdges) ? payload.simEdges : [],
        };
      }
    }
  }
  const config = store.getRunConfig(runId) as
    | ({ worldSandboxBranches?: WorldSandboxBranchPlan[] } & Record<string, unknown>)
    | undefined;
  const fromConfig = config?.worldSandboxBranches?.find((b) => b.branchId === branchId);
  return fromConfig ?? null;
}

function matchesScopedAdultId(id: string | undefined, ids: ReadonlySet<string>): boolean {
  const clean = id?.trim();
  if (!clean || ids.size === 0) return false;
  if (ids.has(clean)) return true;
  const colon = clean.indexOf(':');
  return colon > 0 && ids.has(clean.slice(colon + 1));
}

function sandboxBranchContainsAdultRestriction(
  branch: WorldSandboxBranchPlan,
  scope: Required<WorldSimTrackFilterScope>,
  effectiveAsOfEpisodeId?: string,
): boolean {
  if (payloadHasAdultOnlyContent(branch)) return true;
  const hasEp = (ep?: string) => Boolean(ep?.trim() && scope.adultEpisodeIds.has(ep.trim()));
  const hasActor = (id?: string) => matchesScopedAdultId(id, scope.adultActorIds);
  const hasTick = (tid?: string) => Boolean(tid?.trim() && scope.adultTickIds.has(tid.trim()));
  if (hasEp(effectiveAsOfEpisodeId) || hasEp(branch.asOfEpisodeId)) return true;
  for (const plan of branch.actorAgendaPlans) {
    if (hasActor(plan.actorId) || hasEp(plan.nextCollisionEpisodeId)) return true;
    if (
      plan.steps.some(
        (st) =>
          hasEp(st.manifestedEpisodeId) ||
          hasEp(st.triggerCondition?.targetEpisodeId) ||
          hasActor(st.triggerCondition?.requiredLocationId) ||
          (st.resourceDependencies ?? []).some((d) => hasActor(d.refId)),
      )
    )
      return true;
  }
  for (const clk of branch.factionClocks) {
    if (
      hasActor(clk.ownerFactionId) ||
      hasTick(clk.lastSimTickId) ||
      hasEp(clk.estimatedImpactEpisodeId) ||
      hasEp(clk.deferredUntilEpisodeId) ||
      (clk.affectedAtlasNodeIds ?? []).some(hasActor)
    )
      return true;
  }
  for (const rip of branch.causalRipples) {
    if (
      hasTick(rip.simTickId) ||
      hasActor(rip.originNodeId) ||
      hasActor(rip.targetNodeId) ||
      (rip.targetActorIds ?? []).some(hasActor) ||
      hasEp(rip.estimatedArrivalEpisodeId) ||
      hasEp(rip.deferredUntilEpisodeId) ||
      hasEp(rip.manifestedEpisodeId)
    )
      return true;
  }
  for (const edge of branch.simEdges) {
    if (
      hasTick(edge.simTickId) ||
      hasActor(edge.fromActorId) ||
      hasActor(edge.toActorId) ||
      hasActor(edge.observerId) ||
      hasEp(edge.asOfEpisodeId)
    )
      return true;
  }
  const extraPatches = (
    branch as unknown as {
      patches?: Array<{
        subjectId?: string;
        asOfEpisodeId?: string;
        manifestedEpisodeId?: string;
        simTickId?: string;
      }>;
    }
  ).patches;
  if (
    Array.isArray(extraPatches) &&
    extraPatches.some(
      (p) =>
        hasActor(p?.subjectId) ||
        hasEp(p?.asOfEpisodeId) ||
        hasEp(p?.manifestedEpisodeId) ||
        hasTick(p?.simTickId),
    )
  )
    return true;
  return false;
}

export async function adoptSandboxBranchToUndercurrent(
  input: DeepInquiryAdoptSandboxInput,
  options?: {
    readonly createCheckpoint?: CommitSimTickWithSafetyAnchorInput['createCheckpoint'];
  },
): Promise<DeepInquiryAdoptSandboxResult> {
  try {
    const projectPath = guardWritableDeepInquiryProjectPath(input.projectPath);
    const safeRunId = assertSafeInquiryId(input.runId, 'runId');
    const store = getDeepInquiryStore(projectPath);
    const summary = store.getRunSummary(safeRunId);
    if (!summary) return { ok: false, error: `未找到深度推演运行：${safeRunId}` };

    const branch = extractBranchPlanFromRun(projectPath, safeRunId, input.branchId);
    if (!branch)
      return {
        ok: false,
        error: `未在推演 ${safeRunId} 中找到可采纳的暗流分支：${input.branchId}`,
      };

    const projectCtx = resolveWorldSimProjectContext(projectPath);
    const fallbackProjectId =
      branch.factionClocks[0]?.projectId ||
      branch.causalRipples[0]?.projectId ||
      branch.simEdges[0]?.projectId ||
      '';
    const projectId = projectCtx.projectId || fallbackProjectId;
    if (!projectId) return { ok: false, error: '无法解析目标项目的注册标识（projectId）' };

    const nowIso = new Date().toISOString();
    const tickId = `sim-tick-sb-${randomUUID().slice(0, 12)}`;
    const effectiveAsOfEpisodeId =
      input.asOfEpisodeId?.trim() || branch.asOfEpisodeId?.trim() || undefined;
    const allowAdult =
      !isShowcaseSandboxTarget({ projectId, projectDir: projectPath }) &&
      resolveProjectEffectiveRatingTrack(projectPath, {
        ...(effectiveAsOfEpisodeId ? { targetEpisodeId: effectiveAsOfEpisodeId } : {}),
      }).allowAdult;
    if (!allowAdult) {
      const preAdoptAdultScope = collectWorldSimAdultTrackScope(projectId, projectPath);
      if (
        payloadHasAdultOnlyContent(summary) ||
        sandboxBranchContainsAdultRestriction(branch, preAdoptAdultScope, effectiveAsOfEpisodeId)
      ) {
        return {
          ok: false,
          error: '当前处于全龄尺度轨，已拒绝采纳引用隐藏成人实体、成人章节或包含受限内容的沙盘分支',
        };
      }
    }

    const actorClocks: ActorAgendaClock[] = branch.actorAgendaPlans.map((plan) => {
      const existing = getActorAgendaClockByActorId(projectId, plan.actorId);
      const validSteps = plan.steps.map((step, idx) =>
        actorAgendaStepSchema.parse({
          ...step,
          stepId:
            step.stepId?.trim() ||
            `step-${tickId.slice(-6)}-${plan.actorId.slice(0, 8)}-${idx + 1}`,
          order: idx + 1,
        }),
      );
      const adoptedMove = {
        moveId: `move-${tickId.slice(-8)}-${plan.actorId.slice(0, 8)}`,
        simTickId: tickId,
        interactionKind: 'step_advance' as const,
        summary: `采纳沙盘分支「${branch.title}」：${validSteps[0]?.title ?? plan.agendaTitle}`,
        ...(effectiveAsOfEpisodeId ? { asOfEpisodeId: effectiveAsOfEpisodeId } : {}),
        createdAt: nowIso,
      };
      const mergedMoves = [...(existing?.recentMoves ?? []), adoptedMove].slice(-12);

      return actorAgendaClockSchema.parse({
        clockId: existing?.clockId ?? `clock-actor-${plan.actorId}-${tickId.slice(-6)}`,
        projectId,
        actorId: plan.actorId,
        actorName: plan.actorName,
        tier: plan.tier,
        agendaTitle: plan.agendaTitle,
        publicStance: plan.publicStance,
        privateScheme: plan.privateScheme,
        activeSuperiorityChips: (
          plan.activeSuperiorityChips ??
          existing?.activeSuperiorityChips ??
          []
        ).slice(0, 5),
        flipThreshold: existing?.flipThreshold ?? {
          ruleSummary: '遵循角色核心立场与资源底线',
          currentPressure: 20,
          triggered: false,
        },
        steps: validSteps,
        unmannedOutcome:
          plan.unmannedOutcome ?? existing?.unmannedOutcome ?? '按沙盘暗流计划自主推进',
        ...((plan.nextCollisionEpisodeId ?? effectiveAsOfEpisodeId)
          ? { nextCollisionEpisodeId: plan.nextCollisionEpisodeId ?? effectiveAsOfEpisodeId }
          : {}),
        ...(plan.nextCollisionHint ? { nextCollisionHint: plan.nextCollisionHint } : {}),
        authorOverride: existing?.authorOverride ?? 'none',
        origin: 'deep_inquiry_adopted',
        recentMoves: mergedMoves,
        lastSimTickId: tickId,
        updatedAt: nowIso,
      });
    });

    const factionClocks: FactionWorldClock[] = branch.factionClocks.map((clock, idx) =>
      factionWorldClockSchema.parse({
        ...clock,
        clockId: clock.clockId?.trim() || `clock-faction-${tickId.slice(-6)}-${idx + 1}`,
        projectId,
        lastSimTickId: tickId,
        updatedAt: nowIso,
      }),
    );

    const ripples: CausalRipple[] = branch.causalRipples.map((ripple, idx) =>
      causalRippleSchema.parse({
        ...ripple,
        rippleId: ripple.rippleId?.trim() || `ripple-${tickId.slice(-6)}-${idx + 1}`,
        projectId,
        simTickId: tickId,
        ...(effectiveAsOfEpisodeId && !ripple.estimatedArrivalEpisodeId
          ? { estimatedArrivalEpisodeId: effectiveAsOfEpisodeId }
          : {}),
        createdAt: nowIso,
      }),
    );

    const edges: WorldSimEdge[] = branch.simEdges.map((edge, idx) =>
      worldSimEdgeSchema.parse({
        ...edge,
        simEdgeId: edge.simEdgeId?.trim() || `sim-edge-${tickId.slice(-6)}-${idx + 1}`,
        projectId,
        simTickId: tickId,
        ...(effectiveAsOfEpisodeId && !edge.asOfEpisodeId
          ? { asOfEpisodeId: effectiveAsOfEpisodeId }
          : {}),
        createdAt: nowIso,
      }),
    );

    const totalItems = actorClocks.length + factionClocks.length + ripples.length + edges.length;
    const auditLogs: WorldSimAuditLog[] = [
      {
        auditLogId: `audit-${tickId.slice(-10)}-adopt`,
        projectId,
        simTickId: tickId,
        itemKind: 'actor_agenda',
        itemRefId: branch.branchId,
        verdict: 'passed',
        ruleCode: 'deep_inquiry_sandbox_adopted',
        message: `已采纳世界沙盘分支「${branch.title}」（${actorClocks.length} 活棋手时钟 / ${factionClocks.length} 宏观时钟 / ${ripples.length} 延迟涟漪 / ${edges.length} 明暗关系边），零触碰正文与 derived 台账。`,
        createdAt: nowIso,
      },
    ];

    const committed = await commitSimTickWithSafetyAnchor({
      projectId,
      projectPath,
      tickId,
      triggerKind: 'deep_inquiry_adopted',
      autonomyMode: projectCtx.effectiveAutonomyMode,
      ...(effectiveAsOfEpisodeId ? { asOfEpisodeId: effectiveAsOfEpisodeId } : {}),
      storyTimeDeltaDays: 0,
      safetyAnchorLabel: `world-sim-v2:tick-${tickId}`,
      auditSummary: {
        passedCount: totalItems,
        blockedCount: 0,
        warningCount: 0,
        safetyAnchorSaved: false,
        note: `采纳 DeepInquiry 世界沙盘分支：${branch.title}（${branch.branchId}）`,
      },
      actorClocks,
      factionClocks,
      ripples,
      edges,
      auditLogs,
      ...(options?.createCheckpoint ? { createCheckpoint: options.createCheckpoint } : {}),
    });

    const rawDashboard = buildAdoptedDashboardState(projectId, projectCtx, nowIso);
    const dashboard = normalizeWorldSimDashboardStateForTrack(
      rawDashboard,
      allowAdult,
      allowAdult ? undefined : collectWorldSimAdultTrackScope(projectId, projectPath),
    );
    broadcastToProjectWindows(projectPath, WORLD_SIM_V2_CHANGED_CHANNEL, {
      projectId,
      projectPath,
      kind: 'tick-committed' as const,
      tickId: committed.tick.tickId,
    });

    return {
      ok: true,
      tick: committed.tick,
      createdClockIds: [...committed.writtenActorClockIds, ...committed.writtenFactionClockIds],
      createdRippleIds: committed.writtenRippleIds,
      dashboard,
    };
  } catch (err) {
    if (
      isShowcaseSandboxReadonlyError(err) ||
      (err instanceof Error && err.message.includes('cross-project access denied'))
    )
      throw err;
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

let unsubscribeEventBridge: (() => void) | undefined;

/**
 * Wave 20B: Pure read-only pending-merge shadow branch provider for Leader's tail `<session_state>` note.
 * Strictly zero lazy DB creation on empty projects or `00000` showcase sandbox, and Fail-Closed dual-track filtered.
 */
export function readPendingInquiryBranchesForTailNote(
  projectPath: string,
): PendingInquiryBranchSummary[] | null {
  if (!projectPath || !projectPath.trim()) return null;
  const resolved = path.resolve(projectPath);
  if (isShowcaseSandboxTarget({ projectDir: resolved })) return null;
  return withExistingDeepInquiryStoreReadonly(
    resolved,
    (store) => {
      const allowAdult = resolveProjectEffectiveRatingTrack(resolved).allowAdult;
      const items: PendingInquiryBranchSummary[] = [];
      for (const rec of store.listActiveBranchRuns()) {
        const bm = rec.branchMetadata;
        if (
          !bm.branchName ||
          (bm.mergeStatus !== 'ready_clean' && bm.mergeStatus !== 'ready_conflict')
        ) {
          continue;
        }
        const summary = store.getRunSummary(rec.runId);
        if (
          !allowAdult &&
          (payloadHasAdultOnlyContent(bm) || (summary && payloadHasAdultOnlyContent(summary)))
        ) {
          continue;
        }
        items.push({
          runId: rec.runId,
          ...(summary?.title ? { title: summary.title } : {}),
          branchName: bm.branchName,
          mergeStatus: bm.mergeStatus,
          conflictCount: bm.mergeReport?.conflicts.length ?? 0,
          lockedConflictCount: bm.mergeReport?.lockedConflictCount ?? 0,
          ...(bm.mergeReport ? { changedFileCount: bm.mergeReport.changedFiles.length } : {}),
        });
      }
      return items.length > 0 ? items : null;
    },
    null,
  );
}

let deepInquiryRegistrar: DomainActionRegistrar | undefined;

export function unregisterDeepInquiryIpc(): void {
  registerPendingInquiryBranchesProvider(null);
  if (unsubscribeEventBridge) {
    unsubscribeEventBridge();
    unsubscribeEventBridge = undefined;
  }
  if (deepInquiryRegistrar) {
    deepInquiryRegistrar.dispose();
    deepInquiryRegistrar = undefined;
  }
  const channels: string[] = [
    ...Object.values(DEEP_INQUIRY_CHANNELS),
    ...Object.values(DEEP_INQUIRY_WAVE18_CHANNELS),
    ...Object.values(DEEP_INQUIRY_BRANCH_CHANNELS),
    ...Object.values(DEEP_INQUIRY_DELETE_CHANNELS),
    WORLD_SIM_V2_IPC_CHANNELS.adoptSandboxToUndercurrent,
  ];
  for (const ch of channels) {
    ipcMain.removeHandler?.(ch);
  }
}

export function registerDeepInquiryIpc(): void {
  registerPendingInquiryBranchesProvider(readPendingInquiryBranchesForTailNote);
  if (!unsubscribeEventBridge) {
    unsubscribeEventBridge = subscribeDeepInquiryEvents((event) => {
      broadcastToProjectWindows(event.projectPath, DEEP_INQUIRY_EVENT_CHANNEL, event);
    });
  }

  deepInquiryRegistrar?.dispose();
  const registrar = createDomainActionRegistrar({ frame: 'main' });
  deepInquiryRegistrar = registrar;

  const projectAction = <TInput extends { projectPath: string }, TResult>(cfg: {
    channel: string;
    schema: z.ZodType<TInput>;
    mode: 'read' | 'write' | 'billing' | ((input: TInput) => 'read' | 'write' | 'billing');
    dualTrack?: boolean;
    redactDto?: boolean;
    handler: (
      ctx: DomainActionContext & { projectPath: string },
      parsed: TInput,
    ) => TResult | Promise<TResult>;
  }) => {
    const resolveMode = (input: TInput) =>
      typeof cfg.mode === 'function' ? cfg.mode(input) : cfg.mode;
    const toSandbox = (m: 'read' | 'write' | 'billing') => (m === 'read' ? 'allow' : m);
    registrar.action<[TInput], TResult>({
      channel: cfg.channel,
      schema: cfg.schema,
      sandboxWrite:
        typeof cfg.mode === 'function'
          ? (input) => toSandbox(resolveMode(input))
          : toSandbox(cfg.mode),
      pathScope: (_e, input) =>
        inquiryPathScope(resolveMode(input) === 'read' ? 'read' : 'write', input.projectPath),
      dualTrack: cfg.dualTrack ? 'resolve' : false,
      ...(cfg.redactDto ? { redactDto: true } : {}),
      handler: (ctx, parsed) =>
        cfg.handler(ctx as DomainActionContext & { projectPath: string }, parsed),
    });
  };

  const runHiddenError = (runId: string) => ({
    ok: false as const,
    error: `未找到深度推演运行：${runId}`,
  });
  const runDetailNotFound = (runId: string): DeepInquiryDetailResult => ({
    ...runHiddenError(runId),
    nodes: [],
    edges: [],
    cards: [],
    contradictions: [],
    divergenceOptions: [],
    consultations: [],
    steerReceipts: [],
    sources: [],
  });
  const canAccessAdult = (p: string, a: boolean, r: unknown) =>
    canAuthorManageAdultInquiryRuns(p, a, r as { requestedTrack?: string });
  const runAction = <TInput extends { projectPath: string; runId: string }, TResult>(cfg: {
    channel: string;
    schema: z.ZodType<TInput>;
    mode: 'write' | 'billing' | ((input: TInput) => 'read' | 'write' | 'billing');
    redactDto?: boolean;
    hiddenResult?: (runId: string) => TResult;
    handler: (
      ctx: DomainActionContext & { projectPath: string },
      parsed: TInput & { runId: string },
    ) => TResult | Promise<TResult>;
  }) =>
    projectAction({
      channel: cfg.channel,
      schema: cfg.schema,
      mode: cfg.mode,
      dualTrack: true,
      ...(cfg.redactDto ? { redactDto: true } : {}),
      handler: (ctx, parsed) => {
        const runId = assertSafeInquiryId(parsed.runId, 'runId');
        if (
          isRunHiddenForTrack(
            ctx.projectPath,
            runId,
            canAccessAdult(ctx.projectPath, ctx.allowAdult, parsed),
          )
        )
          return cfg.hiddenResult
            ? cfg.hiddenResult(runId)
            : (runHiddenError(runId) as unknown as TResult);
        return cfg.handler(ctx, { ...parsed, runId });
      },
    });

  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.createRun,
    schema: createRunIpcInputSchema,
    mode: 'billing',
    handler: ({ projectPath }, parsed): Promise<DeepInquiryCreateResult> =>
      createInquiryRun({ ...parsed, projectPath }),
  });
  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.listRuns,
    schema: projectOnlyInputSchema,
    mode: 'read',
    dualTrack: true,
    handler: ({ projectPath, isShowcaseSandbox, allowAdult }, parsed): DeepInquiryListResult => {
      if (shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox))
        return { ok: true, runs: [] };
      const res = listInquiryRuns({ projectPath });
      return canAccessAdult(projectPath, allowAdult, parsed)
        ? res
        : { ...res, runs: res.runs.filter((r) => !payloadHasAdultOnlyContent(r)) };
    },
  });
  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.getRunDetail,
    schema: getRunDetailInputSchema,
    mode: 'read',
    dualTrack: true,
    handler: ({ projectPath, isShowcaseSandbox, allowAdult }, parsed): DeepInquiryDetailResult => {
      const notFound = runDetailNotFound(parsed.runId);
      if (shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox)) return notFound;
      const res = getInquiryRunDetail({
        projectPath,
        runId: parsed.runId,
        ...(parsed.includeApplyPlanCandidates !== undefined
          ? { includeApplyPlanCandidates: parsed.includeApplyPlanCandidates }
          : {}),
      });
      return !canAccessAdult(projectPath, allowAdult, parsed) &&
        res.ok &&
        payloadHasAdultOnlyContent(res)
        ? notFound
        : res;
    },
  });

  runAction({
    channel: DEEP_INQUIRY_CHANNELS.controlRun,
    schema: controlRunIpcInputSchema,
    mode: 'write',
    handler: ({ projectPath }, parsed): Promise<DeepInquiryControlResult> =>
      controlInquiryRun({ ...parsed, projectPath }),
  });
  runAction({
    channel: DEEP_INQUIRY_CHANNELS.sendSteerMessage,
    schema: deepInquirySteerInputSchema,
    mode: 'billing',
    handler: ({ projectPath }, parsed): Promise<DeepInquirySteerResult> =>
      sendSteerMessageToSister({ ...parsed, projectPath }),
  });
  runAction({
    channel: DEEP_INQUIRY_CHANNELS.markSeen,
    schema: projectAndRunInputSchema,
    mode: 'write',
    hiddenResult: () => ({ ok: false }),
    handler: ({ projectPath }, parsed): { ok: boolean } =>
      markInquiryRunSeen({ projectPath, runId: parsed.runId }),
  });
  runAction({
    channel: DEEP_INQUIRY_CHANNELS.submitDecision,
    schema: deepInquiryDecisionInputSchema,
    mode: 'write',
    handler: ({ projectPath }, parsed): Promise<DeepInquiryDecisionResult> =>
      submitInquiryAuthorDecision({ ...parsed, projectPath }),
  });
  runAction({
    channel: DEEP_INQUIRY_CHANNELS.consultCard,
    schema: deepInquiryConsultInputSchema,
    mode: 'billing',
    handler: ({ projectPath }, parsed): Promise<DeepInquiryConsultResult> =>
      consultCompletedSisterCard({ ...parsed, projectPath }),
  });
  runAction({
    channel: DEEP_INQUIRY_CHANNELS.promoteConsultation,
    schema: deepInquiryPromoteConsultationInputSchema,
    mode: 'write',
    hiddenResult: (runId): DeepInquiryDetailResult => ({
      ok: false,
      error: `未找到深度推演运行：${runId}`,
      nodes: [],
      edges: [],
      cards: [],
      contradictions: [],
      divergenceOptions: [],
      consultations: [],
      steerReceipts: [],
      sources: [],
    }),
    handler: ({ projectPath }, parsed): Promise<DeepInquiryDetailResult> =>
      promoteConsultationToGraphBranch({ ...parsed, projectPath }),
  });
  runAction({
    channel: DEEP_INQUIRY_CHANNELS.stageApplyPlan,
    schema: deepInquiryStageApplyInputSchema,
    mode: 'write',
    hiddenResult: (runId): DeepInquiryStageApplyResult => ({
      ok: false,
      stagedCount: 0,
      error: `未找到深度推演运行：${runId}`,
    }),
    handler: ({ projectPath }, parsed): Promise<DeepInquiryStageApplyResult> =>
      stageInquiryApplyPlan({ ...parsed, projectPath }),
  });

  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.startReading,
    schema: deepReadingStartInputSchema,
    mode: 'billing',
    handler: ({ projectPath }, parsed): Promise<DeepReadingDetailResult> =>
      startDeepReadingSession({ ...parsed, projectPath }),
  });
  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.runReadingAction,
    schema: deepReadingActionInputSchema,
    mode: 'billing',
    handler: ({ projectPath }, parsed): Promise<DeepReadingDetailResult> =>
      runDeepReadingAction({
        ...parsed,
        sessionId: assertSafeInquiryId(parsed.sessionId, 'sessionId'),
        projectPath,
      }),
  });
  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.listReadingSessions,
    schema: projectOnlyInputSchema,
    mode: 'read',
    dualTrack: true,
    handler: ({ projectPath, isShowcaseSandbox, allowAdult }): DeepReadingListResult => {
      if (shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox))
        return { ok: true, sessions: [] };
      const res = listDeepReadingSessions({ projectPath });
      return allowAdult
        ? res
        : { ...res, sessions: res.sessions.filter((s) => !payloadHasAdultOnlyContent(s)) };
    },
  });
  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.getReadingDetail,
    schema: readingDetailInputSchema,
    mode: 'read',
    dualTrack: true,
    handler: ({ projectPath, isShowcaseSandbox, allowAdult }, parsed): DeepReadingDetailResult => {
      const notFound: DeepReadingDetailResult = {
        ok: false,
        error: `未找到共读会话：${parsed.sessionId}`,
        turns: [],
      };
      if (shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox)) return notFound;
      const res = getDeepReadingDetail({ ...parsed, projectPath });
      return !allowAdult && res.ok && payloadHasAdultOnlyContent(res) ? notFound : res;
    },
  });
  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.promoteNoteToInquiry,
    schema: promoteReadingNoteInputSchema,
    mode: 'billing',
    handler: ({ projectPath }, parsed): Promise<DeepInquiryCreateResult> =>
      promoteReadingNoteToInquiry({
        ...parsed,
        sessionId: assertSafeInquiryId(parsed.sessionId, 'sessionId'),
        projectPath,
      }),
  });
  projectAction({
    channel: DEEP_INQUIRY_CHANNELS.dispatchCardBoard,
    schema: cardBoardDispatchInputSchema,
    mode: 'billing',
    handler: ({ projectPath }, parsed): Promise<CardBoardRunView> =>
      dispatchParallelCardBoard({ ...parsed, projectPath }),
  });
  runAction({
    channel: DEEP_INQUIRY_DELETE_CHANNELS.deleteRun,
    schema: projectAndRunInputSchema,
    mode: 'write',
    hiddenResult: (runId): DeleteDeepInquiryRunResult => ({
      ok: false,
      deleted: false,
      runId,
      removedDbRows: 0,
      removedArtifactPaths: [],
    }),
    handler: ({ projectPath }, parsed) => deleteDeepInquiryRun(projectPath, parsed.runId),
  });
  projectAction({
    channel: DEEP_INQUIRY_DELETE_CHANNELS.deleteReadingSession,
    schema: readingSessionOnlyInputSchema,
    mode: 'write',
    handler: ({ projectPath }, parsed) => deleteDeepReadingSession(projectPath, parsed.sessionId),
  });
  projectAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.adoptSandboxToUndercurrent,
    schema: deepInquiryAdoptSandboxInputSchema,
    mode: 'write',
    handler: ({ projectPath }, parsed) =>
      adoptSandboxBranchToUndercurrent({ ...parsed, projectPath }),
  });
  projectAction({
    channel: DEEP_INQUIRY_WAVE18_CHANNELS.getLivingGapTree,
    schema: getLivingGapTreeInputSchema,
    mode: 'read',
    dualTrack: true,
    redactDto: true,
    handler: (
      { projectPath, isShowcaseSandbox, allowAdult },
      parsed,
    ): DeepInquiryGetLivingGapTreeResult => {
      const notFound: DeepInquiryGetLivingGapTreeResult = runHiddenError(parsed.runId);
      if (shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox)) return notFound;
      const detail = getInquiryRunDetail({ projectPath, runId: parsed.runId });
      if (!detail.ok || !detail.livingGapTree) return notFound;
      if (
        !canAccessAdult(projectPath, allowAdult, parsed) &&
        hasAdultRestrictedWave18Payload(detail)
      )
        return notFound;
      return {
        ok: true,
        livingGapTree: detail.livingGapTree,
        ...(parsed.includeCoverageAudit !== false && detail.coverageAudit
          ? { coverageAudit: detail.coverageAudit }
          : {}),
      };
    },
  });
  runAction({
    channel: DEEP_INQUIRY_WAVE18_CHANNELS.updateLimits,
    schema: updateLimitsInputSchema,
    mode: 'write',
    redactDto: true,
    handler: async (
      { projectPath, allowAdult },
      parsed,
    ): Promise<DeepInquiryUpdateLimitsResult> => {
      if (
        !allowAdult &&
        parsed.userInstructions &&
        hasAdultRestrictedWave18Payload(parsed.userInstructions)
      ) {
        return { ok: false, error: '当前处于全龄尺度轨，已拒绝写入包含成人/受限表述的运行指令' };
      }
      return updateInquiryRunLimits({
        projectPath,
        runId: parsed.runId,
        limitsPatch: parsed.limitsPatch,
        ...(parsed.userInstructions ? { userInstructions: parsed.userInstructions } : {}),
      });
    },
  });
  runAction({
    channel: DEEP_INQUIRY_WAVE18_CHANNELS.planChange,
    schema: wave18PlanChangeInputSchema,
    mode: (parsed) => (parsed.op.op === 'consult' ? 'billing' : 'write'),
    redactDto: true,
    handler: async ({ projectPath, allowAdult }, parsed): Promise<DeepInquiryPlanChangeResult> => {
      if (!allowAdult && hasAdultRestrictedWave18Payload(parsed.op)) {
        return { ok: false, error: '当前处于全龄尺度轨，已拒绝包含成人/受限表述的计划变更' };
      }
      if (parsed.op.op === 'consult') {
        const consultRes = await consultCompletedSisterCard({
          projectPath,
          runId: parsed.runId,
          cardId: parsed.op.cardId,
          question: parsed.op.question,
        });
        if (!consultRes.ok || !consultRes.consultation)
          return { ok: false, error: consultRes.error ?? '顾问追问失败' };
        if (parsed.op.promote === true) {
          const promoted = await promoteConsultationToGraphBranch({
            projectPath,
            runId: parsed.runId,
            consultationId: consultRes.consultation.consultationId,
          });
          return {
            ok: promoted.ok,
            ...(promoted.error ? { error: promoted.error } : {}),
            consultation: consultRes.consultation,
            detail: promoted,
            ...(promoted.livingGapTree ? { livingGapTree: promoted.livingGapTree } : {}),
          };
        }
        const livingGapTree = getLivingGapTreeSnapshot({ projectPath, runId: parsed.runId });
        return {
          ok: true,
          consultation: consultRes.consultation,
          ...(livingGapTree ? { livingGapTree } : {}),
        };
      }
      if (parsed.op.op === 'promote') {
        const promoted = await promoteConsultationToGraphBranch({
          projectPath,
          runId: parsed.runId,
          consultationId: parsed.op.consultationId,
        });
        return {
          ok: promoted.ok,
          ...(promoted.error ? { error: promoted.error } : {}),
          detail: promoted,
          ...(promoted.livingGapTree ? { livingGapTree: promoted.livingGapTree } : {}),
        };
      }
      const changed = await applyInquiryPlanChange({
        projectPath,
        runId: parsed.runId,
        op: parsed.op,
      });
      const livingGapTree = changed.ok
        ? getLivingGapTreeSnapshot({ projectPath, runId: parsed.runId })
        : undefined;
      return {
        ok: changed.ok,
        ...(changed.error ? { error: changed.error } : {}),
        ...(changed.affectedCardId ? { affectedCardId: changed.affectedCardId } : {}),
        ...(changed.affectedNodeId ? { affectedNodeId: changed.affectedNodeId } : {}),
        ...(changed.prunedNodeIds ? { prunedNodeIds: changed.prunedNodeIds } : {}),
        ...(livingGapTree ? { livingGapTree } : {}),
      };
    },
  });
  runAction({
    channel: DEEP_INQUIRY_WAVE18_CHANNELS.branchRuling,
    schema: wave18BranchRulingInputSchema,
    mode: 'write',
    redactDto: true,
    handler: async (
      { projectPath, allowAdult },
      parsed,
    ): Promise<DeepInquiryBranchRulingResult> => {
      if (!allowAdult && hasAdultRestrictedWave18Payload(parsed)) {
        return { ok: false, error: '当前处于全龄尺度轨，已拒绝包含成人/受限表述的分支裁决' };
      }
      return submitLeaderDecision({ ...parsed, projectPath });
    },
  });
  projectAction({
    channel: DEEP_INQUIRY_WAVE18_CHANNELS.readingDagAction,
    schema: wave18ReadingDagActionInputSchema,
    mode: (parsed) => (parsed.action === 'graph' ? 'read' : 'billing'),
    dualTrack: true,
    redactDto: true,
    handler: async (
      { projectPath, isShowcaseSandbox, allowAdult },
      parsed,
    ): Promise<DeepInquiryReadingDagActionResult> => {
      if (parsed.action === 'graph') {
        if (shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox))
          return { ok: false, error: `未找到共读会话：${parsed.sessionId}` };
        return getReadingDagGraph({ projectPath, sessionId: parsed.sessionId });
      }
      if (parsed.action === 'fork') return forkReadingTurn({ ...parsed, projectPath, allowAdult });
      if (parsed.action === 'compare')
        return compareReadingTurns({ ...parsed, projectPath, allowAdult });
      if (parsed.action === 'reread') return rereadWithLens({ ...parsed, projectPath, allowAdult });
      return presupposePremises({ ...parsed, projectPath, allowAdult });
    },
  });
  registrar.action<
    [z.infer<typeof listExpertProfilesInputSchema>],
    DeepInquiryListExpertProfilesResult
  >({
    channel: DEEP_INQUIRY_WAVE18_CHANNELS.listExpertProfiles,
    schema: listExpertProfilesInputSchema,
    auth: 'optional-project-bound',
    sandboxWrite: 'allow',
    pathScope: (_e, parsed) =>
      parsed?.projectPath ? inquiryPathScope('read', parsed.projectPath) : 'none',
    dualTrack: (_e, projectPath) => (projectPath ? 'resolve' : false),
    handler: ({ projectPath, allowAdult }, parsed) =>
      buildExpertProfileCatalogForIpc({
        ...(projectPath ? { projectPath } : {}),
        ...(parsed?.preset ? { preset: parsed.preset } : {}),
        allowAdult,
        ...(parsed?.includeBlocked !== undefined ? { includeBlocked: parsed.includeBlocked } : {}),
      }),
  });

  // ── Shadow Branch Dry-Run, Merge & Discard Channels ──

  projectAction({
    channel: DEEP_INQUIRY_BRANCH_CHANNELS.branchDryRun,
    schema: branchDryRunInputSchema,
    mode: 'read',
    dualTrack: true,
    redactDto: true,
    handler: async (
      { projectPath, isShowcaseSandbox, allowAdult, ratingTrack },
      parsed,
    ): Promise<{ ok: boolean; report?: BranchDryRunMergeReport; error?: string }> => {
      const notFound = runHiddenError(parsed.runId);
      if (
        shouldShortCircuitEmptyInquiryRead(projectPath, isShowcaseSandbox) ||
        isRunHiddenForTrack(projectPath, parsed.runId, allowAdult)
      )
        return notFound;
      try {
        const { report, restrictedFiles } = await dryRunDeepInquiryBranchMergeForTrack({
          mainProjectPath: projectPath,
          runId: parsed.runId,
          effectiveRatingTrack: allowAdult && ratingTrack ? ratingTrack.track : 'all_ages',
          ...(parsed.selection ? { selection: parsed.selection } : {}),
        });
        if (
          !allowAdult &&
          (restrictedFiles.length > 0 ||
            payloadHasAdultOnlyContent(report) ||
            hasAdultRestrictedBranchReportContent(report))
        )
          return notFound;
        return { ok: true, report };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });
  runAction({
    channel: DEEP_INQUIRY_BRANCH_CHANNELS.branchMerge,
    schema: branchMergeInputSchema,
    mode: 'write',
    redactDto: true,
    handler: async (
      { projectPath, ratingTrack },
      parsed,
    ): Promise<Partial<ExecuteDeepInquiryBranchMergeResult> & { ok: boolean; error?: string }> => {
      const effectiveTrack = ratingTrack!;
      if (
        !effectiveTrack.allowAdult &&
        hasAdultRestrictedWave18Payload({
          selection: parsed.selection,
          commitMessage: parsed.commitMessage,
        })
      ) {
        return {
          ok: false,
          reason: 'dual_track_adult_rejected',
          error: '当前处于全龄尺度轨，已拒绝合并包含成人/受限内容的分支选项',
        };
      }
      try {
        const res = await executeDeepInquiryBranchMerge({
          mainProjectPath: projectPath,
          runId: parsed.runId,
          effectiveRatingTrack: effectiveTrack.track,
          ...(parsed.selection ? { selection: parsed.selection } : {}),
          ...(parsed.requireCleanDirectMerge !== undefined
            ? { requireCleanDirectMerge: parsed.requireCleanDirectMerge }
            : {}),
          ...(parsed.commitMessage ? { commitMessage: parsed.commitMessage } : {}),
          ...(parsed.deleteBranchAfter !== undefined
            ? { deleteBranchAfter: parsed.deleteBranchAfter }
            : {}),
        });
        if (!effectiveTrack.allowAdult && res.reason === 'dual_track_adult_rejected') {
          return {
            ok: false,
            reason: 'dual_track_adult_rejected',
            error: '当前处于全龄尺度轨，已拒绝合并或暴露包含成人/受限内容的分支差异',
          };
        }
        // Fail-Closed dual-track enforcement ran BEFORE commit inside executeDeepInquiryBranchMerge;
        // never fail an already-committed merge post-commit (prevents split-brain).
        let safeRes = res;
        if (
          !effectiveTrack.allowAdult &&
          res.report &&
          (payloadHasAdultOnlyContent(res.report) ||
            hasAdultRestrictedBranchReportContent(res.report))
        ) {
          if (!res.ok)
            return {
              ok: false,
              reason: 'dual_track_adult_rejected',
              error: '当前处于全龄尺度轨，已拒绝合并或暴露包含成人/受限内容的分支差异',
            };
          safeRes = { ...res, report: redactBranchReportForDualTrack(res.report) };
        }
        if (safeRes.ok)
          emitDeepInquiryEvent({ projectPath, runId: parsed.runId, kind: 'run-updated' });
        return safeRes;
      } catch (err) {
        if (
          isShowcaseSandboxReadonlyError(err) ||
          (err instanceof Error && err.message.includes('cross-project access denied'))
        )
          throw err;
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });
  runAction({
    channel: DEEP_INQUIRY_BRANCH_CHANNELS.branchDiscard,
    schema: branchDiscardInputSchema,
    mode: 'write',
    redactDto: true,
    handler: async (
      { projectPath },
      parsed,
    ): Promise<Partial<DiscardDeepInquiryBranchResult> & { ok: boolean; error?: string }> => {
      try {
        const res = await discardDeepInquiryBranch({
          mainProjectPath: projectPath,
          runId: parsed.runId,
        });
        if (res.ok) emitDeepInquiryEvent({ projectPath, runId: parsed.runId, kind: 'run-updated' });
        return res;
      } catch (err) {
        if (
          isShowcaseSandboxReadonlyError(err) ||
          (err instanceof Error && err.message.includes('cross-project access denied'))
        )
          throw err;
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });
}
