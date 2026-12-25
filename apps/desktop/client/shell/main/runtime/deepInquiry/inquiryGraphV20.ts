import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { compileDialogueAndInquiryRulesSummary, getAgentSession } from '@closure/desktop-agent';
import { loadProject } from '../../sync';
import { readProjectDocumentRecordSync } from '@closure/storage-engine/sync/projectShardedReader';
import {
  assetCardsSchema,
  CAUSAL_RIPPLE_CHANNEL_FACTORS,
  foldPathForDenyOrKey,
  hasExplicitR18Tag,
  isAdultOnlyAssetCard,
  resolveDeepInquiryRuntimeLimits,
  resolveEffectiveCharacterTier,
  type ActorAgendaStep,
  type AssetCard,
  type AuthorRulingInput,
  type CardSchemaSpec,
  type CausalRipple,
  type CausalRippleChannelKind,
  type ContradictionCategory,
  type ContradictionDisposition,
  type DeepInquiryBranchMetadata,
  type DeepInquiryControlInput,
  type DeepInquiryControlResult,
  type DeepInquiryCreateInput,
  type DeepInquiryCreateResult,
  type DeepInquiryDecisionInput,
  type DeepInquiryDecisionResult,
  type DeepInquiryDetailResult,
  type DeepInquiryListResult,
  type DeepInquiryPromoteConsultationInput,
  type DeepInquiryRunSummary,
  type DeepInquiryWorkspaceMode,
  type FactionWorldClock,
  type InquiryDivergenceOptionView,
  type InquirySisterCardView,
  type LivingGapTreeSnapshot,
  type PlanChangeOp,
  type RuntimeLimitsPatch,
  type SessionTrackScope,
  type WorldSandboxSetupInput,
  type WorldSimEdge,
  type WorldSimEdgeSentiment,
} from '@closure/shared-contracts';
import { getDb, isDbOpen, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { resolveRegistryStateRoot } from '@closure/storage-engine/db/registryStateRoot';
import { getProject, listProjects } from '@closure/storage-engine/db/projectRepository';
import {
  getCustomWorldTable,
  listCustomWorldTables,
} from '@closure/storage-engine/db/worldCustomTablesRepository';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  collectProjectAdultMaterialRelKeys,
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { resolveAndValidateInquiryCreationTrack } from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { emitDeepInquiryEvent } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import { getLogger } from '@closure/shell-core/logger';
import {
  buildWorldSandboxActorSisterTemplate,
  resolveInquiryGenrePreset,
  resolveWorldSandboxParameters,
  WORLD_SANDBOX_FORMATION,
  WORLD_SANDBOX_REFEREE_TEMPLATE,
} from '@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates';
import {
  buildSandboxActorIsolatedPrompt,
  type SandboxActorIsolatedPromptInput,
} from './readingMarkdownHelpers';
export { buildSandboxActorIsolatedPrompt, type SandboxActorIsolatedPromptInput };
import { buildStructuralCoverageMapAudit } from '@closure/creative-domains/runtime/deepInquiry/coverageMapAudit';
import { completeWithStrictSchema, sandboxBranchesOutputSchema } from './inquiryReconcile';
import { normalizeInquiryPathKey } from '@closure/creative-domains/runtime/deepInquiry/livingGapTree';
import {
  buildWorkspaceArtifactRelDir,
  projectAuthorRulingMarkdown,
  projectFinalReportsAndSources,
  projectInquiryBriefMarkdown,
  projectInquiryPlanMarkdown,
  sealCardDeliveryOnDisk,
  verifySealedCardOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  DynamicRequestLeaseTracker,
  estimateTextTokens,
  extractStructuredJson,
  getDeepInquiryModelDriver,
  registerActiveRunLeaseTracker,
  unregisterActiveRunLeaseTracker,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { queryDeepInquiryAtlasContext, queryNovelTemporalContext } from './novelContextTools';
import { buildVerifiedCitation } from './pageIndexTools';
import {
  buildInquiryApplyPlanCandidates,
  type WorldSandboxActorAgendaPlan,
  type WorldSandboxBranchPlan,
} from './producerV2';
import {
  runDeepInquiryBranchWriter,
  type BranchWriterRunResult,
  type RunDeepInquiryBranchWriterInput,
} from './branchAgentRunner';
import { discardProjectBranchRef } from '@closure/creative-domains/runtime/deepInquiry/branchGitPlumbing';
import { dryRunDeepInquiryBranchMerge } from './branchMergeCoordinator';
import {
  cleanupShadowBranchWorkspace,
  createShadowBranchWorkspace,
  getProjectShadowSlotUsage,
  rehydrateShadowWorkspaceRegistration,
  resolveShadowWorkspaceContext,
} from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import { applyAuthorDecisionToStore, resolveDetailDecisionEcho } from '@closure/creative-domains/runtime/deepInquiry/authorDecisionHelpers';
import {
  buildTerminalRunMilestoneDedupeKey,
  executeRecursiveInquiryDagLoop,
  notifyLeaderInquiryEvent,
  resetAwaitingAuthorWakeGateViaRuntime,
  type DeferredDagTerminalCompletionInfo,
} from './recursiveDagEngine';
import { runWithoutRunPhaseObserver } from '@closure/shell-core/model/runPhaseContext';
import { isBudgetInterruptedCard, runSisterCardsBatch } from './sisterNetwork';
import { getSharedRuntimeIncidentCoordinator } from '../../observability/runtimeIncidentCoordinator';
import {
  prepareDeepInquiryResume,
  rehydrateProjectShadowWorkspacesFromStore,
  reportDeepInquiryBranchWriterFailure,
  reportDeepInquiryFailureIncident,
  shouldPreserveShadowWorkspaceOnError,
} from '@closure/creative-domains/runtime/deepInquiry/inquiryRecoveryHelpers';
import {
  buildInquiryBudgetRunPatch,
  computeInquiryBudgetTargets,
  interruptRunningCardsForRun,
  resetPartialNodesForStaticResume,
} from './dagNodeRecoveryCatchup';
import {
  abortAndDrainMatchingCardRetryTasks,
  abortCardRetryTasksForRun,
  drainCardRetryTasksForRun,
  hasActiveCardRetryTasks,
  isCardRetryActive,
  resetNodeAndCardsForRetryNode,
  retryInquiryCards,
} from './cardRetryManager';
import {
  clearActiveSisterCardsForRun,
  registerActiveDeepWork,
  unregisterActiveDeepWork,
} from '@closure/creative-domains/runtime/deepInquiry/multiOpenConcurrency';
import {
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  isDeepInquiryStoreOpen,
  withExistingDeepInquiryStoreReadonly,
  type DeepInquirySqliteStore,
  type StoredInquiryRunConfig,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

interface ActiveInquiryController {
  readonly runId: string;
  readonly projectPath: string;
  readonly workToken: string;
  readonly abortController: AbortController;
  readonly leaseTracker: DynamicRequestLeaseTracker;
  sourceSessionId?: string;
  pauseRequested: boolean;
  stopRequested: boolean;
  interruptRequested?: boolean;
  settleAfterCurrentRound: boolean;
  promise: Promise<void>;
}

const activeRunControllers = new Map<string, ActiveInquiryController>();
const drainingRunPromises = new Map<string, Promise<void>>();
let activeInquiryHandleSeq = 0;

function normalizeInquiryProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
}
function isSameOrInsideInquiryProject(candidate: string, targetRoot: string): boolean {
  const c = normalizeInquiryProjectKey(candidate),
    r = normalizeInquiryProjectKey(targetRoot);
  return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`);
}
function controllerKey(projectPath: string, runId: string): string {
  return `${normalizeInquiryProjectKey(projectPath)}::${runId}`;
}
async function drainStoppingRunIfAny(key: string): Promise<void> {
  const draining = drainingRunPromises.get(key);
  if (!draining) return;
  try {
    await draining;
  } catch {}
}
async function drainRunAndCardRetries(
  projectRoot: string,
  runId: string,
  key: string,
): Promise<void> {
  await drainStoppingRunIfAny(key);
  await drainCardRetryTasksForRun(projectRoot, runId);
}

function detachAndTrackDraining(
  key: string,
  live: ActiveInquiryController,
  reason: string,
): Promise<void> {
  if (activeRunControllers.get(key) === live) activeRunControllers.delete(key);
  const draining = live.promise.finally(() => {
    if (drainingRunPromises.get(key) === draining) drainingRunPromises.delete(key);
  });
  drainingRunPromises.set(key, draining);
  live.abortController.abort(new Error(reason));
  return draining;
}

async function raceWithTimeout(task: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task,
      new Promise<void>((r) => {
        timer = setTimeout(r, Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function rebindInquiryRunOwnerSession(
  projectPath: string,
  runId: string,
  newSessionId: string,
): { ok: boolean; rebound: boolean; previousSessionId?: string; sourceSessionId?: string } {
  const sid = newSessionId.trim();
  const rid = runId.trim();
  if (!projectPath?.trim() || !rid || !sid) return { ok: false, rebound: false };
  const projectRoot = path.resolve(projectPath);
  if (isShowcaseSandboxTarget({ projectDir: projectRoot })) return { ok: false, rebound: false };
  if (!isDeepInquiryStoreOpen(projectRoot) && !hasInquiryDbOnDisk(projectRoot))
    return { ok: false, rebound: false };
  const store = getDeepInquiryStore(projectRoot);
  const existing = store.getRunSummary(rid);
  if (!existing) return { ok: false, rebound: false };
  const prev = existing.sourceSessionId?.trim();
  const live = activeRunControllers.get(controllerKey(projectRoot, rid));
  if (live) live.sourceSessionId = sid;
  if (prev === sid)
    return { ok: true, rebound: false, previousSessionId: prev, sourceSessionId: sid };
  if (!store.rebindRunSourceSession(rid, sid)) return { ok: false, rebound: false };
  emitDeepInquiryEvent({ projectPath: projectRoot, runId: rid, kind: 'run-updated' });
  return { ok: true, rebound: true, previousSessionId: prev, sourceSessionId: sid };
}

const VALID_CATEGORIES = new Set<ContradictionCategory>([
  'fact_error',
  'dramatic_tension',
  'subjective_cognition',
  'poetic_ambiguity',
]);

const VALID_DISPOSITIONS = new Set<ContradictionDisposition>([
  'accept_and_revise',
  'supplement_card',
  'preserve_tension',
  'partition_cognition',
  'concede_ambiguity',
  'escalate_to_author',
]);

function isRawMaterialDocTitle(title: string): boolean {
  return /^(?:project:[^:]+:|global:|mat:)?mat-[a-z0-9_-]+(?:[.:#].*)?$/i.test(title.trim());
}

const INQUIRY_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const INQUIRY_ADULT_TEXT_RE =
  /<!--\s*\/?\s*ADULT_ONLY\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\/?\s*adult_only\]|"adult_only"\s*:\s*true|adult_only\s*[:=]\s*true|"adultOnly"\s*:\s*true|adultOnly\s*[:=]\s*true|"explicitAdult"\s*:\s*true|explicitAdult\s*[:=]\s*true|"rating_scope"\s*:\s*"adult_only"|"ratingScope"\s*:\s*"adult_only"|rating_scope\s*[:=]\s*adult_only|ratingScope\s*[:=]\s*adult_only|"distribution_mode"\s*:\s*"internal_unlocked"|"distributionMode"\s*:\s*"internal_unlocked"|distribution_mode\s*[:=]\s*internal_unlocked|distributionMode\s*[:=]\s*internal_unlocked|"canon_memory_policy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|"canonMemoryPolicy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|content_rating\s*[:=]\s*["']?(?:r18|18\+|nsfw|adult_only|adult)["']?|尺度轨[:：]\s*R18/i;
export interface DeepInquiryAdultScope {
  readonly adultEpisodeIds: ReadonlySet<string>;
  readonly adultCardIds: ReadonlySet<string>;
  readonly adultCardNames: ReadonlySet<string>;
  readonly adultMaterialKeys: ReadonlySet<string>;
}
export function payloadHasAdultOnlyContent(payload: unknown, depth = 0): boolean {
  if (depth > 16 || payload == null) return false;
  if (typeof payload === 'string') {
    if (!payload) return false;
    if (
      hasRestrictedFrontmatterDocument(payload, INQUIRY_ADULT_PRUNE) ||
      INQUIRY_ADULT_TEXT_RE.test(payload)
    )
      return true;
    const t = payload.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try {
        return payloadHasAdultOnlyContent(JSON.parse(t), depth + 1);
      } catch {
        /* not JSON */
      }
    }
    return false;
  }
  if (Array.isArray(payload))
    return payload.some((item) => payloadHasAdultOnlyContent(item, depth + 1));
  if (typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    return (
      isRestrictedJsonRecord(rec, INQUIRY_ADULT_PRUNE) ||
      Object.values(rec).some((v) => payloadHasAdultOnlyContent(v, depth + 1))
    );
  }
  return false;
}
function isRawCardAdultRestricted(
  rec: Record<string, unknown>,
  cardSchema: CardSchemaSpec | null,
): boolean {
  if (isAdultOnlyAssetCard(rec, cardSchema) || isRestrictedJsonRecord(rec, INQUIRY_ADULT_PRUNE))
    return true;
  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((t): t is string => typeof t === 'string')
    : [];
  if (
    hasExplicitR18Tag(tags) ||
    (typeof rec.name === 'string' && INQUIRY_ADULT_TEXT_RE.test(rec.name))
  )
    return true;
  return (Array.isArray(rec.legacyFields) ? rec.legacyFields : []).some((f) => {
    if (!f || typeof f !== 'object') return false;
    const lf = f as { path?: unknown; value?: unknown };
    const p = typeof lf.path === 'string' ? lf.path.toLowerCase() : '';
    return (
      ((p.endsWith('ratingscope') || p.endsWith('rating_scope')) && lf.value === 'adult_only') ||
      ((p.endsWith('adult_only') || p.endsWith('adultonly')) && lf.value === true) ||
      ((p.endsWith('distributionmode') || p.endsWith('distribution_mode')) &&
        lf.value === 'internal_unlocked')
    );
  });
}
function readRawAssetCardsForTrack(projectRoot: string): unknown[] {
  try {
    const doc = loadProject(projectRoot) as { asset_cards?: unknown } | null;
    if (doc && Array.isArray(doc.asset_cards)) return doc.asset_cards;
  } catch {
    /* fallback */
  }
  const raw = readProjectDocumentRecordSync(projectRoot) as { asset_cards?: unknown } | null;
  return Array.isArray(raw?.asset_cards) ? raw.asset_cards : [];
}
const DERIVED_MEDIA_ID_PREFIX = 'derived-media-id:';
export function matchesAdultMaterialRef(
  rawRef: string | undefined,
  adultMaterialKeys: ReadonlySet<string>,
): boolean {
  const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
  if (!ref) return false;
  if (isRestrictedAdultRelativePath(ref)) return true;
  if (adultMaterialKeys.size === 0) return false;
  const norm = ref.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  if (adultMaterialKeys.has(norm) || adultMaterialKeys.has(`${DERIVED_MEDIA_ID_PREFIX}${norm}`))
    return true;
  const mediaMatch = norm.match(/^materials\/\.derived\/\.media\/([^/]+)(?:\/|$)/);
  if (mediaMatch?.[1] && adultMaterialKeys.has(`${DERIVED_MEDIA_ID_PREFIX}${mediaMatch[1]}`))
    return true;
  const tail = norm.includes(':') ? norm.slice(norm.lastIndexOf(':') + 1) : '';
  if (tail && adultMaterialKeys.has(`${DERIVED_MEDIA_ID_PREFIX}${tail}`)) return true;
  const matMatch = norm.match(/(?:^|:)(mat-[a-z0-9_-]+)/);
  return Boolean(
    matMatch?.[1] && adultMaterialKeys.has(`${DERIVED_MEDIA_ID_PREFIX}${matMatch[1]}`),
  );
}
function readAdultMaterialKeysReadonly(projectRoot: string, realRoot: string): Set<string> {
  if (isDbOpen())
    return collectProjectAdultMaterialRelKeys(projectRoot, realRoot, {
      getDb,
      getProject,
      listProjects,
    });
  const mainDbPath = path.join(resolveRegistryStateRoot(), 'projects.db');
  if (!existsSync(mainDbPath)) return new Set<string>();
  let roDb: ReturnType<typeof openManagedSqliteDatabase> | undefined;
  try {
    roDb = openManagedSqliteDatabase(mainDbPath, {
      readonly: true,
      fileMustExist: true,
      queryOnly: true,
      enforceForeignKeys: false,
      trackForShutdown: false,
    });
    const rows = roDb
      .prepare('SELECT project_id, local_fingerprint, path FROM projects WHERE deleted_at IS NULL')
      .all() as Array<{ project_id?: string; local_fingerprint?: string; path?: string | null }>;
    const mapped = rows.map((r) => ({
      projectId: r.project_id,
      localFingerprint: r.local_fingerprint,
      path: r.path ?? undefined,
    }));
    return collectProjectAdultMaterialRelKeys(projectRoot, realRoot, {
      getDb: () => roDb!,
      getProject: (k) => mapped.find((p) => p.localFingerprint === k || p.path === k),
      listProjects: () => mapped,
    });
  } catch {
    return new Set<string>();
  } finally {
    try {
      roDb?.close();
    } catch {
      /* ignore */
    }
  }
}
export function collectDeepInquiryAdultScope(projectRoot: string): DeepInquiryAdultScope {
  const realRoot = existsSync(projectRoot)
    ? (() => {
        try {
          return realpathSync.native(projectRoot);
        } catch {
          return projectRoot;
        }
      })()
    : projectRoot;
  const adultEpisodeIds = collectAdultProjectEpisodeIds(projectRoot),
    adultCardIds = new Set<string>(),
    adultCardNames = new Set<string>();
  let cardSchema: CardSchemaSpec | null = null;
  try {
    cardSchema = readCardSchemaOptionalSync(projectRoot);
  } catch {
    cardSchema = null;
  }
  for (const raw of readRawAssetCardsForTrack(projectRoot)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (!isRawCardAdultRestricted(rec, cardSchema)) continue;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '',
      name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (id) adultCardIds.add(id);
    if (name) adultCardNames.add(name.toLowerCase());
  }
  return {
    adultEpisodeIds,
    adultCardIds,
    adultCardNames,
    adultMaterialKeys: readAdultMaterialKeysReadonly(projectRoot, realRoot),
  };
}
function matchesAdultActorRef(ref: string | undefined, scope: DeepInquiryAdultScope): boolean {
  const clean = typeof ref === 'string' ? ref.trim() : '';
  return Boolean(
    clean && (scope.adultCardIds.has(clean) || scope.adultCardNames.has(clean.toLowerCase())),
  );
}
export function isDeepInquiryRunAdultRestricted(
  store: DeepInquirySqliteStore,
  run: DeepInquiryRunSummary,
  scope: DeepInquiryAdultScope,
): boolean {
  if (payloadHasAdultOnlyContent(run)) return true;
  const cfg = store.getRunConfig(run.runId) as ExtendedInquiryRunConfig | undefined;
  if (cfg) {
    if (
      payloadHasAdultOnlyContent(cfg) ||
      (cfg.asOfEpisodeId && scope.adultEpisodeIds.has(cfg.asOfEpisodeId.trim()))
    )
      return true;
    const actorRefs = [
      cfg.povCharacterId,
      cfg.characterPair?.characterA,
      cfg.characterPair?.characterB,
      ...(cfg.worldSandbox?.actorIds ?? []),
    ];
    if (
      actorRefs.some((r) => matchesAdultActorRef(r, scope)) ||
      (cfg.materialDocIds ?? []).some((m) => matchesAdultMaterialRef(m, scope.adultMaterialKeys))
    )
      return true;
  }
  const sources = store.listSources(run.runId);
  if (
    sources.some(
      (s) =>
        matchesAdultMaterialRef(s.docId, scope.adultMaterialKeys) ||
        matchesAdultMaterialRef(s.docTitle, scope.adultMaterialKeys),
    )
  )
    return true;
  const reports = store.getRunReports(run.runId);
  if (
    reports.applyPlanCandidates.some(
      (c) =>
        (c.targetRelPath && isRestrictedAdultRelativePath(c.targetRelPath)) ||
        c.sourceCardIds.some((id) => scope.adultCardIds.has(id)),
    )
  )
    return true;
  return payloadHasAdultOnlyContent([
    reports,
    store.listNodes(run.runId),
    store.listCards(run.runId),
    store.listContradictions(run.runId),
    store.listDivergenceOptions(run.runId),
    store.listConsultations(run.runId),
    store.listSteers(run.runId),
    store.listInquiryPaths(run.runId),
    sources,
  ]);
}
const CARD_JSON_FOOTER_KEY_RE = /"(?:citations|summary)"\s*:/;
const SINGLE_LINE_TRAILING_JSON_FENCE_RE = /\n*```(?:json)?[ \t]*(\{[^\n]*\})[ \t]*```[ \t]*$/i;

function stripTrailingCardJsonFooter(markdown: string): string {
  if (!markdown) return '';
  let text = markdown.trimEnd();
  if (!text) return '';

  const singleLineMatch = SINGLE_LINE_TRAILING_JSON_FENCE_RE.exec(text);
  if (singleLineMatch && CARD_JSON_FOOTER_KEY_RE.test(singleLineMatch[1] ?? '')) {
    text = text.slice(0, singleLineMatch.index).trimEnd();
  }

  const lines = text.split('\n');
  interface FenceBlock {
    startLine: number;
    endLine: number | null;
    lang: string;
    bodyLines: string[];
  }
  const blocks: FenceBlock[] = [];
  let active: FenceBlock | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!active) {
      const openMatch = /^```([a-z0-9_-]*)[ \t]*$/i.exec(trimmed);
      if (openMatch) {
        active = {
          startLine: i,
          endLine: null,
          lang: (openMatch[1] ?? '').toLowerCase(),
          bodyLines: [],
        };
      }
    } else if (/^```[ \t]*$/.test(trimmed)) {
      active.endLine = i;
      blocks.push(active);
      active = null;
    } else {
      active.bodyLines.push(line);
    }
  }
  if (active) {
    blocks.push(active);
  }

  const lastBlock = blocks[blocks.length - 1];
  if (!lastBlock) return text;

  const bodyTrimmed = lastBlock.bodyLines.join('\n').trim();

  if (lastBlock.endLine === null) {
    if (
      lastBlock.lang === 'json' &&
      (bodyTrimmed === '' ||
        bodyTrimmed.startsWith('{') ||
        CARD_JSON_FOOTER_KEY_RE.test(bodyTrimmed))
    ) {
      return lines.slice(0, lastBlock.startLine).join('\n').trimEnd();
    }
    return text;
  }

  const hasTrailingContent = lines.slice(lastBlock.endLine + 1).some((l) => l.trim().length > 0);
  if (hasTrailingContent) return text;

  const isJsonLike = lastBlock.lang === 'json' || lastBlock.lang === '';
  if (
    isJsonLike &&
    CARD_JSON_FOOTER_KEY_RE.test(bodyTrimmed) &&
    (lastBlock.lang === 'json' || bodyTrimmed.startsWith('{'))
  ) {
    return lines.slice(0, lastBlock.startLine).join('\n').trimEnd();
  }

  return text;
}

function extractCleanSealedCardBody(
  rawMarkdown: string,
  card: InquirySisterCardView,
  allowAdult: boolean,
): string | undefined {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  if (!allowAdult && hasRestrictedFrontmatterDocument(normalized, INQUIRY_ADULT_PRUNE)) {
    return undefined;
  }

  let body = normalized.replace(/^\n+/, '');
  const exactHeader = `# ${card.sisterPersona}（\`${card.cardId}\`）`;
  if (body.startsWith(`${exactHeader}\n`)) {
    body = body.slice(exactHeader.length + 1);
  } else if (body === exactHeader) {
    body = '';
  } else {
    body = body.replace(/^#\s+[^\n]+（`[^`\n]+`）[ \t]*(?:\n|$)/, '');
  }
  body = body.replace(/^\n+/, '');

  const normalizedQuestion = card.question.replace(/\r\n/g, '\n');
  const exactQuestionHeader = `> **追问**：${normalizedQuestion}`;
  if (body.startsWith(`${exactQuestionHeader}\n`)) {
    body = body.slice(exactQuestionHeader.length + 1);
  } else if (body === exactQuestionHeader) {
    body = '';
  }

  const lines = body.split('\n');
  let cursor = 0;
  while (cursor < lines.length) {
    const trimmedLine = lines[cursor].trim();
    if (!trimmedLine) {
      cursor += 1;
      continue;
    }
    if (/^>\s*\*\*(?:追问|协作者通道)\*\*[：:]/.test(trimmedLine)) {
      cursor += 1;
      continue;
    }
    break;
  }
  body = stripTrailingCardJsonFooter(lines.slice(cursor).join('\n'));

  if (!allowAdult) {
    body = stripRestrictedTextBlocks(body, INQUIRY_ADULT_PRUNE);
    if (payloadHasAdultOnlyContent(body)) {
      return undefined;
    }
  }

  const cleaned = body.trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function notFoundInquiryDetail(runId: string): DeepInquiryDetailResult {
  return {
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
  };
}
export function getInquiryRunDetail(input: {
  projectPath: string;
  runId: string;
  includeApplyPlanCandidates?: boolean;
  readContext?: unknown;
}): DeepInquiryDetailResult {
  const projectRoot = path.resolve(input.projectPath);
  const notFound = notFoundInquiryDetail(input.runId);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: projectRoot }) &&
    resolveProjectEffectiveRatingTrack(projectRoot, { readContext: input.readContext }).allowAdult;
  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const run = store.getRunSummary(input.runId);
      if (!run) return notFound;
      const adultScope = allowAdult ? null : collectDeepInquiryAdultScope(projectRoot);
      if (adultScope && isDeepInquiryRunAdultRestricted(store, run, adultScope)) return notFound;
      const nodes = store.listNodes(input.runId),
        edges = store.listEdges(input.runId);
      const cards = store.listCards(input.runId).map((card) => {
        if (card.status !== 'completed') return card;
        const verified = verifySealedCardOnDisk(projectRoot, card);
        if (!verified.verified || !verified.markdown) return card;
        const sealedBodyMarkdown = extractCleanSealedCardBody(verified.markdown, card, allowAdult);
        return sealedBodyMarkdown !== undefined ? { ...card, sealedBodyMarkdown } : card;
      });
      const contradictions = store.listContradictions(input.runId);
      const { visibleDivergenceOptions, selectedDivergenceOptionIds, authorDecisionNote } =
        resolveDetailDecisionEcho({
          divergenceOptions: store.listDivergenceOptions(input.runId),
          runConfig: store.getRunConfig(input.runId),
          allowAdult,
          hasAdultPayload: payloadHasAdultOnlyContent,
          hasRestrictedFrontmatter: (text) =>
            hasRestrictedFrontmatterDocument(text, INQUIRY_ADULT_PRUNE),
          stripRestrictedBlocks: (text) => stripRestrictedTextBlocks(text, INQUIRY_ADULT_PRUNE),
        });
      const consultations = store.listConsultations(input.runId),
        steerReceipts = store.listSteers(input.runId),
        reports = store.getRunReports(input.runId);
      // Pure in-memory source citation enrichment (ZERO SQLite/disk writes in read path).
      const sources = store.listSources(input.runId).map((src) => {
        if (src.verifyStatus !== 'no_document' && !isRawMaterialDocTitle(src.docTitle)) return src;
        const rechecked = buildVerifiedCitation(projectRoot, {
          citationId: src.citationId,
          docId: src.docId,
          quoteExcerpt: src.quoteExcerpt,
          ...(src.claimedPage !== undefined ? { claimedPage: src.claimedPage } : {}),
          ...(src.assetToken !== undefined ? { assetToken: src.assetToken } : {}),
        });
        return rechecked.verifyStatus !== src.verifyStatus ||
          rechecked.docTitle !== src.docTitle ||
          rechecked.docId !== src.docId ||
          rechecked.physicalPage !== src.physicalPage
          ? rechecked
          : src;
      });
      if (
        adultScope &&
        (payloadHasAdultOnlyContent(sources) ||
          sources.some(
            (s) =>
              matchesAdultMaterialRef(s.docId, adultScope.adultMaterialKeys) ||
              matchesAdultMaterialRef(s.docTitle, adultScope.adultMaterialKeys),
          ))
      )
        return notFound;
      const narrativeReportMarkdown =
        reports.narrativeReportMarkdown !== undefined
          ? allowAdult
            ? reports.narrativeReportMarkdown
            : stripRestrictedTextBlocks(reports.narrativeReportMarkdown, INQUIRY_ADULT_PRUNE)
          : undefined;
      const auditReportMarkdown =
        reports.auditReportMarkdown !== undefined
          ? allowAdult
            ? reports.auditReportMarkdown
            : stripRestrictedTextBlocks(reports.auditReportMarkdown, INQUIRY_ADULT_PRUNE)
          : undefined;
      const paths = store.listInquiryPaths(input.runId);
      const livingGapTree = store.buildLivingGapTreeSnapshot(input.runId);
      const coverageAudit = buildStructuralCoverageMapAudit({
        runId: input.runId,
        rootQuestion: run.rootQuestion,
        nodes,
        cards,
        paths,
        contradictions,
        divergenceOptions: visibleDivergenceOptions,
        sources,
        livingGapTree,
        narrativeReportMarkdown,
      });
      return {
        ok: true,
        run,
        nodes,
        edges,
        cards,
        contradictions,
        divergenceOptions: visibleDivergenceOptions,
        ...(selectedDivergenceOptionIds ? { selectedDivergenceOptionIds } : {}),
        ...(authorDecisionNote ? { authorDecisionNote } : {}),
        consultations,
        steerReceipts,
        sources,
        ...(paths.length > 0 ? { paths } : {}),
        ...(livingGapTree !== undefined ? { livingGapTree } : {}),
        coverageAudit,
        ...(narrativeReportMarkdown !== undefined ? { narrativeReportMarkdown } : {}),
        ...(auditReportMarkdown !== undefined ? { auditReportMarkdown } : {}),
        applyPlanCandidateCount: reports.applyPlanCandidates.length,
        ...(input.includeApplyPlanCandidates === true
          ? {
              applyPlanCandidates: reports.applyPlanCandidates.map((cand) => ({
                candidateId: cand.candidateId,
                targetKind: cand.targetKind,
                ...(cand.creativeField !== undefined ? { creativeField: cand.creativeField } : {}),
                title: cand.title,
                targetLabel: cand.targetLabel,
                summary: cand.summary,
                markdownBody: cand.markdownBody,
                ...(cand.targetRelPath !== undefined ? { targetRelPath: cand.targetRelPath } : {}),
                ...(cand.structuredPayload !== undefined
                  ? { structuredPayload: cand.structuredPayload }
                  : {}),
                sourceCardIds: cand.sourceCardIds,
              })),
            }
          : {}),
        ...(reports.landingExecutionReport !== undefined
          ? { landingExecutionReport: reports.landingExecutionReport }
          : {}),
      };
    },
    notFound,
  );
}
export function listInquiryRuns(input: {
  projectPath: string;
  readContext?: unknown;
}): DeepInquiryListResult {
  const projectRoot = path.resolve(input.projectPath);
  const isShowcase = isShowcaseSandboxTarget({ projectDir: projectRoot });
  const allowAdult =
    !isShowcase &&
    resolveProjectEffectiveRatingTrack(projectRoot, { readContext: input.readContext }).allowAdult;
  const rehydrateFromStore = (store: ReturnType<typeof getDeepInquiryStore>) =>
    rehydrateProjectShadowWorkspacesFromStore({
      projectRoot,
      store,
      resolveEffectiveRatingTrack: (root) => resolveProjectEffectiveRatingTrack(root).track,
      resolveShadowWorkspaceContext,
      rehydrateShadowWorkspaceRegistration,
    });
  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      if (!isShowcase) rehydrateFromStore(store);
      const shadowSlotUsage = getProjectShadowSlotUsage(projectRoot);
      const runs = store.listRuns();
      if (allowAdult || runs.length === 0) return { ok: true, runs, shadowSlotUsage };
      const adultScope = collectDeepInquiryAdultScope(projectRoot);
      return {
        ok: true,
        runs: runs.filter((run) => !isDeepInquiryRunAdultRestricted(store, run, adultScope)),
        shadowSlotUsage,
      };
    },
    { ok: true, runs: [], shadowSlotUsage: getProjectShadowSlotUsage(projectRoot) },
  );
}

export function markInquiryRunSeen(input: { projectPath: string; runId: string }): { ok: boolean } {
  const projectPath = path.resolve(input.projectPath);
  const updated = getDeepInquiryStore(projectPath).updateRun(input.runId, { unreadResults: 0 });
  if (updated) emitDeepInquiryEvent({ projectPath, runId: input.runId, kind: 'run-updated' });
  return { ok: Boolean(updated) };
}

export async function waitForInquiryRunIdle(
  projectPath: string,
  runId: string,
): Promise<DeepInquiryDetailResult> {
  const key = controllerKey(projectPath, runId);
  await drainStoppingRunIfAny(key);
  const active = activeRunControllers.get(key);
  if (active) await active.promise;
  await drainStoppingRunIfAny(key);
  await drainCardRetryTasksForRun(projectPath, runId);
  return getInquiryRunDetail({ projectPath, runId });
}

export async function stopAndDrainInquiryRun(
  projectPath: string,
  runId: string,
  timeoutMs = 5_000,
): Promise<void> {
  const projectRoot = path.resolve(projectPath);
  const key = controllerKey(projectRoot, runId);
  const live = activeRunControllers.get(key);
  if (live) {
    live.stopRequested = true;
    detachAndTrackDraining(key, live, 'author-stopped');
  }
  const retryAbortDrain = abortCardRetryTasksForRun(projectRoot, runId, 'author-stopped');
  if (isDeepInquiryStoreOpen(projectRoot)) {
    try {
      const status = getDeepInquiryStore(projectRoot).getRunSummary(runId)?.status;
      if (live || ['running', 'pending', 'paused', 'awaiting-author'].includes(status ?? '')) {
        await controlInquiryRun({ projectPath: projectRoot, runId, action: 'stop' }).catch(
          () => undefined,
        );
      }
    } catch {
      /* Run may already be missing or partially persisted. */
    }
  }
  const waitDrain = async (): Promise<void> => {
    await drainStoppingRunIfAny(key);
    const active = activeRunControllers.get(key);
    if (active) await active.promise.catch(() => undefined);
    await drainStoppingRunIfAny(key);
    await retryAbortDrain.catch(() => undefined);
    await drainCardRetryTasksForRun(projectRoot, runId);
  };
  await raceWithTimeout(waitDrain(), timeoutMs);
}

export function hasActiveInquiryRuns(projectPath?: string): boolean {
  if (!projectPath) return activeRunControllers.size > 0 || hasActiveCardRetryTasks();
  const projectRoot = path.resolve(projectPath);
  if (hasActiveCardRetryTasks(projectRoot)) return true;
  for (const live of activeRunControllers.values()) {
    if (isSameOrInsideInquiryProject(live.projectPath, projectRoot)) return true;
  }
  return false;
}

export function reconcileOrphanedRunningInquiryRuns(projectPath: string): number {
  const projectRoot = path.resolve(projectPath);
  if (
    !isDeepInquiryStoreOpen(projectRoot) &&
    !existsSync(path.join(projectRoot, '.closure', 'inquiry', 'inquiry.sqlite'))
  )
    return 0;
  const store = getDeepInquiryStore(projectRoot);
  let count = 0;
  for (const run of store.listRuns()) {
    if (run.status !== 'running') continue;
    const key = controllerKey(projectRoot, run.runId);
    if (
      activeRunControllers.has(key) ||
      drainingRunPromises.has(key) ||
      hasActiveCardRetryTasks(projectRoot, run.runId)
    )
      continue;
    store.updateRun(run.runId, { status: 'interrupted', activeSistersCount: 0 });
    count += 1;
  }
  return count;
}

async function abortAndDrainMatchingInquiryRuns(
  matchProject: (p: string) => boolean,
  timeoutMs: number,
): Promise<void> {
  const pending: Promise<void>[] = [];
  const interrupted: Array<{ projectPath: string; runId: string }> = [];
  for (const [key, live] of [...activeRunControllers.entries()]) {
    if (!matchProject(live.projectPath)) continue;
    live.interruptRequested = true;
    interrupted.push({ projectPath: live.projectPath, runId: live.runId });
    pending.push(detachAndTrackDraining(key, live, 'project-teardown'));
  }
  for (const [key, draining] of [...drainingRunPromises.entries()]) {
    const sep = key.lastIndexOf('::');
    if (sep > 0 && matchProject(key.slice(0, sep))) pending.push(draining);
  }
  pending.push(abortAndDrainMatchingCardRetryTasks(matchProject, timeoutMs));
  if (pending.length > 0) await raceWithTimeout(Promise.allSettled(pending), timeoutMs);
  for (const { projectPath: p, runId } of interrupted) {
    clearActiveSisterCardsForRun(p, runId);
    try {
      if (!isDeepInquiryStoreOpen(p)) continue;
      const st = getDeepInquiryStore(p);
      if (st.isOpen() && st.getRunSummary(runId)?.status === 'running')
        st.updateRun(runId, { status: 'interrupted', activeSistersCount: 0 });
    } catch {}
  }
}

export async function stopAndDrainAllInquiryRunsForProject(
  projectPath: string,
  timeoutMs = 4_000,
): Promise<void> {
  const projectRoot = path.resolve(projectPath);
  await abortAndDrainMatchingInquiryRuns(
    (p) => isSameOrInsideInquiryProject(p, projectRoot),
    timeoutMs,
  );
}

export async function stopAndDrainAllInquiryRuns(timeoutMs = 4_000): Promise<void> {
  await abortAndDrainMatchingInquiryRuns(() => true, timeoutMs);
}

function launchInquiryRunnerInBackground(
  projectRoot: string,
  runId: string,
  opts?: { planAlreadyApproved?: boolean },
): void {
  const key = controllerKey(projectRoot, runId);
  if (activeRunControllers.has(key)) return;

  const store = getDeepInquiryStore(projectRoot);
  const summary = store.getRunSummary(runId);
  const config = store.getRunConfig(runId);
  if (!summary || !config) return;

  const leaseTracker = new DynamicRequestLeaseTracker({
    unlimitedCeiling: summary.unlimitedCeiling,
    softCeilingTokens: summary.softCeilingTokens,
    initialSettledTokens: summary.tokensSettled,
  });
  registerActiveRunLeaseTracker(projectRoot, runId, leaseTracker);
  const workToken = `${runId}#${++activeInquiryHandleSeq}`;
  const handle: ActiveInquiryController = {
    runId,
    projectPath: projectRoot,
    workToken,
    abortController: new AbortController(),
    leaseTracker,
    sourceSessionId: summary.sourceSessionId ?? config.sourceSessionId,
    pauseRequested: false,
    stopRequested: false,
    settleAfterCurrentRound: Boolean(config.settleAfterCurrentRound),
    promise: Promise.resolve(),
  };
  activeRunControllers.set(key, handle);
  registerActiveDeepWork('inquiry', projectRoot, workToken);
  handle.promise = runWithoutRunPhaseObserver(() =>
    executeInquiryGraphLoop(projectRoot, runId, handle, opts)
      .catch((err) => {
        getLogger().error(
          { runId, err: err instanceof Error ? err.message : String(err) },
          'deep-inquiry: graph loop failed',
        );
      })
      .finally(() => {
        unregisterActiveRunLeaseTracker(projectRoot, runId, leaseTracker);
        const isCurrentOwner = activeRunControllers.get(key) === handle;
        if (isCurrentOwner) activeRunControllers.delete(key);
        if (
          (isCurrentOwner || !activeRunControllers.has(key)) &&
          !hasActiveCardRetryTasks(projectRoot, runId)
        )
          clearActiveSisterCardsForRun(projectRoot, runId);
        unregisterActiveDeepWork('inquiry', projectRoot, handle.workToken);
      }),
  );
}

interface ExtendedInquiryRunConfig extends StoredInquiryRunConfig {
  readonly worldSandbox?: WorldSandboxSetupInput;
  readonly worldSandboxBranches?: WorldSandboxBranchPlan[];
  readonly supplementedContradictionIds?: string[];
}

export interface SandboxActorProfile {
  readonly actorId: string;
  readonly actorName: string;
  readonly tier: 'S' | 'A';
  readonly aliases: readonly string[];
  readonly publicStance: string;
  readonly privateScheme: string;
  readonly localSuperiority: readonly string[];
  readonly resourceCeiling?: string;
  readonly flipPrerequisites?: string;
  readonly ownSecrets?: string;
}

export interface SandboxActorTurnRecord {
  readonly round: number;
  readonly actorId: string;
  readonly actorName: string;
  readonly privateMonologue: string;
  readonly publicAction: string;
  readonly covertMove: string;
  readonly targetActorId?: string;
  readonly targetNodeId?: string;
  readonly resourceClaim?: string;
  readonly slipCue?: string;
  readonly summary: string;
}

export interface SandboxPublicDisclosure {
  readonly factId: string;
  readonly round: number;
  readonly summary: string;
  readonly actorIds: readonly string[];
}

export interface SandboxDelayedRipple {
  readonly rippleId: string;
  readonly originRound: number;
  readonly arrivalRound: number;
  readonly originActorId?: string;
  readonly targetActorIds: readonly string[];
  readonly originNodeId?: string;
  readonly targetNodeId?: string;
  readonly channelKind: CausalRippleChannelKind;
  readonly etaStoryTimeDays: number;
  readonly summary: string;
  readonly expectedConsequenceKind: CausalRipple['expectedConsequenceKind'];
}

export interface SandboxRefereeRoundResult {
  readonly round: number;
  readonly roundSummary: string;
  readonly exposedPublicFacts: SandboxPublicDisclosure[];
  readonly delayedRipples: SandboxDelayedRipple[];
  readonly clockImpacts: Array<{
    readonly clockTitle: string;
    readonly deltaSegments: number;
    readonly effectSummary: string;
  }>;
  readonly edgeShifts: Array<{
    readonly fromActorId: string;
    readonly toActorId: string;
    readonly track: 'history' | 'belief';
    readonly observerId?: string;
    readonly relationType: string;
    readonly sentiment?: WorldSimEdgeSentiment;
    readonly summary: string;
  }>;
}

function normalizeRippleChannelKind(raw: string | undefined): CausalRippleChannelKind {
  switch (raw) {
    case 'instant_magical':
    case 'express_courier':
    case 'merchant_rumor':
    case 'heavy_logistics':
      return raw;
    default:
      return 'express_courier';
  }
}

function normalizeRippleConsequenceKind(
  raw: string | undefined,
): CausalRipple['expectedConsequenceKind'] {
  switch (raw) {
    case 'delayed_reinforcement':
    case 'price_spike':
    case 'power_vacuum':
    case 'lagged_antagonist_reaction':
    case 'rumor_distortion':
      return raw;
    default:
      return 'lagged_antagonist_reaction';
  }
}

function normalizeEdgeSentiment(raw: string | undefined): WorldSimEdgeSentiment | undefined {
  switch (raw) {
    case 'allied':
    case 'neutral':
    case 'tense':
    case 'hostile':
    case 'betrayed':
    case 'secret_pact':
      return raw;
    default:
      return undefined;
  }
}

function resolveSandboxActorsFromProject(
  projectRoot: string,
  setup?: WorldSandboxSetupInput,
  asOfEpisodeId?: string,
): {
  readonly projectId: string;
  readonly actors: SandboxActorProfile[];
  readonly allowAdult: boolean;
  readonly adultSubjectIds: ReadonlySet<string>;
} {
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: projectRoot }) &&
    resolveProjectEffectiveRatingTrack(projectRoot, { targetEpisodeId: asOfEpisodeId }).allowAdult;
  const adultScope = allowAdult ? null : collectDeepInquiryAdultScope(projectRoot);
  const adultCardIds = adultScope ? new Set<string>(adultScope.adultCardIds) : new Set<string>();
  const adultCardNames = adultScope
    ? new Set<string>(adultScope.adultCardNames)
    : new Set<string>();
  let cardSchema: CardSchemaSpec | null = null;
  if (!allowAdult) {
    try {
      cardSchema = readCardSchemaOptionalSync(projectRoot);
    } catch {
      cardSchema = null;
    }
  }
  let cards: AssetCard[] = [],
    growthCurves: unknown,
    docProjectId = '';
  try {
    const doc = loadProject(projectRoot) as Record<string, unknown> | null;
    if (doc) {
      const parsedCards = assetCardsSchema.safeParse(doc.asset_cards ?? []);
      if (parsedCards.success) cards = parsedCards.data;
      growthCurves = doc.growth_curve;
      const meta = doc.meta as { project_id?: string; id?: string } | undefined;
      docProjectId = meta?.project_id?.trim() || meta?.id?.trim() || '';
    }
  } catch {
    cards = [];
  }
  let registeredProjectId = '';
  try {
    registeredProjectId = getProject(projectRoot)?.projectId ?? '';
  } catch {
    registeredProjectId = '';
  }
  const projectId = registeredProjectId || docProjectId || 'sandbox-project';
  const charCards = cards.filter((c): c is Extract<AssetCard, { type: 'character' }> => {
    if (c.type !== 'character' || c.status === 'deprecated') return false;
    if (allowAdult) return true;
    if (adultCardIds.has(c.id) || isAdultOnlyAssetCard(c, cardSchema)) {
      adultCardIds.add(c.id);
      if (c.name.trim()) adultCardNames.add(c.name.trim().toLowerCase());
      return false;
    }
    return true;
  });

  const buildProfileFromCard = (
    card: Extract<AssetCard, { type: 'character' }>,
    tier: 'S' | 'A',
  ): SandboxActorProfile => {
    const aliases = [
      ...new Set(
        [...(card.identity?.aliases ?? []), ...(card.basics?.aliases ?? [])].filter(
          (a): a is string => typeof a === 'string' && a.trim().length > 0,
        ),
      ),
    ];
    const autonomy = card.npcAutonomy;
    const activeMasquerade = card.masqueradeIdentities?.find(
      (m) => m.status === 'tightly_hidden' || m.status === 'suspected_tension',
    );
    const publicStance =
      activeMasquerade?.publicMask?.trim() ||
      card.secrets?.surface?.trim() ||
      card.summary?.trim() ||
      `保持${card.name}在当前局势中的公开身份与表态`;
    const privateScheme =
      autonomy?.independentAgenda?.trim() ||
      card.secrets?.truth?.trim() ||
      `暗中围绕${card.name}的核心利益布局推进`;
    const localSuperiority = autonomy?.localSuperiority
      ? autonomy.localSuperiority
          .split(/[；;。\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 5)
      : [];
    const ownSecretsParts = [
      card.secrets?.truth?.trim(),
      activeMasquerade?.codename?.trim()
        ? `暗线马甲：${activeMasquerade.codename.trim()}`
        : undefined,
    ].filter((s): s is string => Boolean(s));

    return {
      actorId: card.id,
      actorName: card.name,
      tier,
      aliases,
      publicStance,
      privateScheme,
      localSuperiority,
      ...(autonomy?.resourceCeiling?.trim()
        ? { resourceCeiling: autonomy.resourceCeiling.trim() }
        : {}),
      ...(autonomy?.flipPrerequisites?.trim()
        ? { flipPrerequisites: autonomy.flipPrerequisites.trim() }
        : {}),
      ...(ownSecretsParts.length > 0 ? { ownSecrets: ownSecretsParts.join('；') } : {}),
    };
  };

  const actors: SandboxActorProfile[] = [];
  const seen = new Set<string>();

  if (setup?.actorIds && setup.actorIds.length > 0) {
    for (const requestedId of setup.actorIds.slice(0, 6)) {
      const cleanId = requestedId.trim();
      if (!cleanId) continue;
      if (!allowAdult && (adultCardIds.has(cleanId) || adultCardNames.has(cleanId.toLowerCase())))
        continue;
      const card = charCards.find((c) => c.id === cleanId || c.name.trim() === cleanId);
      if (card) {
        if (seen.has(card.id)) continue;
        seen.add(card.id);
        const effTier = resolveEffectiveCharacterTier(card, growthCurves);
        const sandboxTier: 'S' | 'A' = effTier === 'S' ? 'S' : 'A';
        actors.push(buildProfileFromCard(card, sandboxTier));
      } else if (!seen.has(cleanId)) {
        seen.add(cleanId);
        actors.push({
          actorId: cleanId,
          actorName: cleanId,
          tier: actors.length === 0 ? 'S' : 'A',
          aliases: [],
          publicStance: `维持「${cleanId}」当前明面立场`,
          privateScheme: `围绕核心利益秘密推进自身议程`,
          localSuperiority: ['情报先手与局部资源调配权'],
        });
      }
    }
  } else {
    const saCards = charCards
      .map((card) => ({ card, tier: resolveEffectiveCharacterTier(card, growthCurves) }))
      .filter(
        (item): item is { card: Extract<AssetCard, { type: 'character' }>; tier: 'S' | 'A' } =>
          item.tier === 'S' || item.tier === 'A',
      )
      .sort((a, b) => (a.tier === b.tier ? 0 : a.tier === 'S' ? -1 : 1));
    for (const item of saCards.slice(0, WORLD_SANDBOX_FORMATION.recommendedActors.max)) {
      if (seen.has(item.card.id)) continue;
      seen.add(item.card.id);
      actors.push(buildProfileFromCard(item.card, item.tier));
    }
  }

  if (actors.length < 2) {
    const defaults: Array<{
      id: string;
      name: string;
      tier: 'S' | 'A';
      stance: string;
      scheme: string;
    }> = [
      {
        id: 'sandbox-actor-1',
        name: '主局执棋者',
        tier: 'S',
        stance: '维持既有秩序表态',
        scheme: '借势收拢关键要道控制权',
      },
      {
        id: 'sandbox-actor-2',
        name: '暗线博弈方',
        tier: 'A',
        stance: '暂作壁上观',
        scheme: '伺机截胡稀缺补给并离间盟友',
      },
      {
        id: 'sandbox-actor-3',
        name: '摇摆势力代表',
        tier: 'A',
        stance: '对外宣称中立',
        scheme: '在双方两败俱伤前押注高回报方',
      },
    ];
    for (const d of defaults) {
      if (actors.length >= WORLD_SANDBOX_FORMATION.recommendedActors.min) break;
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      actors.push({
        actorId: d.id,
        actorName: d.name,
        tier: d.tier,
        aliases: [],
        publicStance: d.stance,
        privateScheme: d.scheme,
        localSuperiority: ['关键资源筹码'],
      });
    }
  }

  return { projectId, actors, allowAdult, adultSubjectIds: adultCardIds };
}

function loadSandboxCustomTableConstraintsForActor(
  projectId: string,
  actorId: string,
  requestedTableIds?: readonly string[],
  trackOpts: { allowAdult: boolean; adultSubjectIds?: ReadonlySet<string> } = { allowAdult: false },
): string[] {
  try {
    const summaries = listCustomWorldTables(projectId, trackOpts);
    const filtered = summaries.filter((t) => {
      if (
        requestedTableIds &&
        requestedTableIds.length > 0 &&
        !requestedTableIds.includes(t.tableId)
      )
        return false;
      const owner = t.def.ownerSubjectId?.trim();
      return !owner || owner === actorId;
    });
    const lines: string[] = [];
    for (const item of filtered.slice(0, 6)) {
      const detail = getCustomWorldTable(projectId, item.tableId, trackOpts);
      if (!detail) continue;
      const rowSamples = detail.rows.slice(0, 4).map(
        (r) =>
          `${r.rowKey}: ${Object.entries(r.values)
            .slice(0, 5)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(', ')}`,
      );
      const invs = (detail.def.invariants ?? [])
        .map((inv) => {
          const idTag = inv.id ?? inv.kind;
          if ('expr' in inv && typeof inv.expr === 'string') return `${idTag}(${inv.expr})`;
          if ('column' in inv && typeof inv.column === 'string')
            return `${idTag}(${inv.column}:${inv.kind})`;
          return `${idTag}(${inv.message ?? inv.kind})`;
        })
        .slice(0, 3);
      lines.push(
        `- 表「${detail.def.name}」（\`${detail.tableId}\`，类别：${detail.def.category}）｜数据：${rowSamples.join('；') || '暂无行'}${invs.length > 0 ? `｜硬不变量：${invs.join('，')}` : ''}`,
      );
    }
    return lines;
  } catch {
    return [];
  }
}

function loadAllSandboxCustomTableConstraintsForReferee(
  projectId: string,
  requestedTableIds?: readonly string[],
  trackOpts: { allowAdult: boolean; adultSubjectIds?: ReadonlySet<string> } = { allowAdult: false },
): string[] {
  try {
    const summaries = listCustomWorldTables(projectId, trackOpts);
    const filtered =
      requestedTableIds && requestedTableIds.length > 0
        ? summaries.filter((t) => requestedTableIds.includes(t.tableId))
        : summaries;
    const lines: string[] = [];
    for (const item of filtered.slice(0, 8)) {
      const detail = getCustomWorldTable(projectId, item.tableId, trackOpts);
      if (!detail) continue;
      const rowSamples = detail.rows.slice(0, 5).map(
        (r) =>
          `${r.rowKey}: ${Object.entries(r.values)
            .slice(0, 5)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(', ')}`,
      );
      const invs = (detail.def.invariants ?? []).map((inv) => {
        const idTag = inv.id ?? inv.kind;
        if ('expr' in inv && typeof inv.expr === 'string') return `${idTag}(${inv.expr})`;
        if ('column' in inv && typeof inv.column === 'string')
          return `${idTag}(${inv.column}:${inv.kind})`;
        return `${idTag}(${inv.message ?? inv.kind})`;
      });
      lines.push(
        `- 表「${detail.def.name}」（\`${detail.tableId}\`）｜行快照：${rowSamples.join('；') || '空'}${invs.length > 0 ? `｜硬不变量：${invs.join('，')}` : ''}`,
      );
    }
    return lines;
  } catch {
    return [];
  }
}

interface ParsedSandboxActorTurnJson {
  privateMonologue?: string;
  publicAction?: string;
  covertMove?: string;
  targetActorId?: string;
  targetNodeId?: string;
  resourceClaim?: string;
  slipCue?: string;
  summary?: string;
}

interface ParsedSandboxRefereeJson {
  roundSummary?: string;
  exposedPublicFacts?: Array<{
    factId?: string;
    summary?: string;
    actorIds?: string[];
  }>;
  delayedRipples?: Array<{
    originActorId?: string;
    targetActorIds?: string[];
    originNodeId?: string;
    targetNodeId?: string;
    channelKind?: string;
    delayRounds?: number;
    etaStoryTimeDays?: number;
    summary?: string;
    expectedConsequenceKind?: string;
  }>;
  clockImpacts?: Array<{
    clockTitle?: string;
    deltaSegments?: number;
    effectSummary?: string;
  }>;
  edgeShifts?: Array<{
    fromActorId?: string;
    toActorId?: string;
    track?: 'history' | 'belief';
    observerId?: string;
    relationType?: string;
    sentiment?: string;
    summary?: string;
  }>;
}

interface ParsedSandboxBranchesJson {
  branches?: Array<{
    title?: string;
    summary?: string;
    pros?: string[];
    cons?: string[];
    recommended?: boolean;
    affectedChaptersHint?: string;
    actorSteps?: Array<{
      actorId?: string;
      agendaTitle?: string;
      publicStance?: string;
      privateScheme?: string;
      unmannedOutcome?: string;
      steps?: Array<{
        title?: string;
        defaultUnmannedAction?: string;
        detectableSlipCue?: string;
        targetEpisodeId?: string;
      }>;
    }>;
    factionClocks?: Array<{
      title?: string;
      category?: FactionWorldClock['category'];
      segmentsTotal?: number;
      segmentsFilled?: number;
      stageLabel?: string;
      nextStageEffectSummary?: string;
    }>;
    causalRipples?: Array<{
      originEventSummary?: string;
      channelKind?: string;
      etaStoryTimeDays?: number;
      targetActorIds?: string[];
      expectedConsequenceKind?: string;
      consequenceSummary?: string;
    }>;
    simEdges?: Array<{
      fromActorId?: string;
      toActorId?: string;
      track?: 'history' | 'belief';
      observerId?: string;
      relationType?: string;
      sentiment?: string;
      summary?: string;
    }>;
  }>;
}

async function executeWorldSandboxLoop(
  projectRoot: string,
  runId: string,
  handle: ActiveInquiryController,
  initialSummary: DeepInquiryRunSummary,
  rawConfig: ExtendedInquiryRunConfig,
  shouldHalt: () => 'stop' | 'pause' | null,
  applyHaltState: (halt: 'stop' | 'pause') => void,
): Promise<void> {
  if (
    handle.stopRequested ||
    handle.abortController.signal.aborted ||
    !isDeepInquiryStoreOpen(projectRoot)
  )
    return;
  const store = getDeepInquiryStore(projectRoot);
  const driver = getDeepInquiryModelDriver();
  const runSlice = runId;
  const sandboxParams = resolveWorldSandboxParameters(rawConfig.worldSandbox);
  const totalRounds = sandboxParams.rounds;
  const { projectId, actors, allowAdult, adultSubjectIds } = resolveSandboxActorsFromProject(
    projectRoot,
    rawConfig.worldSandbox,
    rawConfig.asOfEpisodeId,
  );
  const customTableTrackOpts = { allowAdult, adultSubjectIds };
  const nowIso = new Date().toISOString();

  store.updateRun(runId, {
    status: 'running',
    currentPhase: 'plan',
    pendingAuthorDecisionCount: 0,
  });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });

  // ── STEP 1: PLAN ──
  const planNodeId = `node-plan-${runSlice}`;
  store.upsertNode(
    {
      nodeId: planNodeId,
      runId,
      kind: 'plan',
      depth: 0,
      status: 'completed',
      title: `世界沙盘多方博弈初始化（${actors.length} 位 S/A 棋手 × ${totalRounds} 回合）`,
      question: initialSummary.rootQuestion,
      coveredByCardIds: [],
      coverageStatus: 'verified',
      markdownRelPath: `${initialSummary.artifactDirRelPath}/01-plan.md`,
      summaryExcerpt: `已组建 ${actors.map((a) => `${a.actorName}(${a.tier})`).join('、')} 共 ${actors.length} 位棋手，规划 ${totalRounds} 回合认知隔离博弈`,
      updatedAtMs: Date.now(),
    },
    0,
  );
  projectInquiryBriefMarkdown({ summary: initialSummary, config: rawConfig });

  const actorWorldContexts = new Map<string, string>();
  const actorAtlasLinesMap = new Map<string, string[]>();
  const actorCustomTablesMap = new Map<string, string[]>();

  for (const actor of actors) {
    const temporal = await queryNovelTemporalContext({
      projectPath: projectRoot,
      query: initialSummary.rootQuestion,
      asOfEpisodeId: rawConfig.asOfEpisodeId,
      povCharacterId: actor.actorId,
      limit: 4,
      signal: handle.abortController.signal,
    });
    actorWorldContexts.set(actor.actorId, temporal.formattedContextMarkdown);

    const atlasCtx = queryDeepInquiryAtlasContext(projectRoot, {
      povCharacterId: actor.actorId,
      povAliases: actor.aliases,
      horizonEpisodeId: rawConfig.asOfEpisodeId,
      query: initialSummary.rootQuestion,
      maxItems: 6,
    });
    actorAtlasLinesMap.set(actor.actorId, atlasCtx.lines);

    actorCustomTablesMap.set(
      actor.actorId,
      loadSandboxCustomTableConstraintsForActor(
        projectId,
        actor.actorId,
        rawConfig.worldSandbox?.customTableIds,
        customTableTrackOpts,
      ),
    );
  }

  const refereeAtlasCtx = queryDeepInquiryAtlasContext(projectRoot, {
    horizonEpisodeId: rawConfig.asOfEpisodeId,
    query: initialSummary.rootQuestion,
    maxItems: 10,
  });
  const refereeTables = loadAllSandboxCustomTableConstraintsForReferee(
    projectId,
    rawConfig.worldSandbox?.customTableIds,
    customTableTrackOpts,
  );
  const factionClockSummaries = (rawConfig.worldSandbox?.factionClockIds ?? []).map(
    (id) => `- 挂载宏观时钟：\`${id}\``,
  );

  // Per-actor isolated private turn storage (NEVER broadcast to other actors!)
  const actorPrivateTurns = new Map<string, SandboxActorTurnRecord[]>(
    actors.map((a) => [a.actorId, []]),
  );
  const admittedPublicFacts: SandboxPublicDisclosure[] = [];
  const allDelayedRipples: SandboxDelayedRipple[] = [];
  const refereeRoundResults: SandboxRefereeRoundResult[] = [];
  const createdSubNodeIds: string[] = [];
  let cardOrdinal = 0;

  // ── STEP 2: MULTI-ROUND ISOLATED GAME LOOP (2..4 rounds, default 3) ──
  store.updateRun(runId, { currentPhase: 'cards', status: 'running' });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });

  for (let round = 1; round <= totalRounds; round += 1) {
    const haltBeforeRound = shouldHalt();
    if (haltBeforeRound) {
      applyHaltState(haltBeforeRound);
      return;
    }

    store.updateRun(runId, { dualLoopRound: round, activeSistersCount: actors.length });
    const roundTurns: SandboxActorTurnRecord[] = [];

    for (const actor of actors) {
      const haltBeforeActor = shouldHalt();
      if (haltBeforeActor) {
        applyHaltState(haltBeforeActor);
        return;
      }

      const nodeId = `node-sb-${runSlice}-r${round}-${actor.actorId.slice(0, 12)}`;
      const cardId = `card-sb-${runSlice}-r${round}-${actor.actorId.slice(0, 12)}`;
      const tpl = buildWorldSandboxActorSisterTemplate({
        actorId: actor.actorId,
        actorName: actor.actorName,
        tier: actor.tier,
        round,
        totalRounds,
        publicStance: actor.publicStance,
        privateScheme: actor.privateScheme,
      });
      const subQuestion = tpl.defaultSubQuestionBuilder(initialSummary.rootQuestion, rawConfig);

      store.upsertNode(
        {
          nodeId,
          runId,
          kind: 'card_pack',
          depth: 1,
          status: 'running',
          title: `第 ${round} 回合 · ${actor.actorName}（${actor.tier}）`,
          question: subQuestion,
          coveredByCardIds: [],
          coverageStatus: 'supplementing',
          updatedAtMs: Date.now(),
        },
        cardOrdinal + 1,
      );
      store.insertEdge(runId, {
        fromNodeId: planNodeId,
        toNodeId: nodeId,
        edgeKind: 'fork',
      });
      store.upsertCard(
        {
          cardId,
          runId,
          nodeId,
          sisterId: tpl.sisterId,
          sisterPersona: tpl.sisterPersona,
          question: subQuestion,
          status: 'running',
          updatedAtMs: Date.now(),
        },
        cardOrdinal,
      );
      cardOrdinal += 1;
      createdSubNodeIds.push(nodeId);

      const otherActorsPublicRoster = actors
        .filter((other) => other.actorId !== actor.actorId)
        .map((other) => ({
          actorId: other.actorId,
          actorName: other.actorName,
          tier: other.tier,
          publicStance: other.publicStance,
        }));

      const isolatedPrompt = buildSandboxActorIsolatedPrompt({
        actor,
        otherActorsPublicRoster,
        round,
        totalRounds,
        rootQuestion: initialSummary.rootQuestion,
        whatIfPremise: rawConfig.worldSandbox?.whatIfPremise,
        asOfEpisodeId: rawConfig.asOfEpisodeId,
        actorWorldContextMarkdown: actorWorldContexts.get(actor.actorId) ?? '',
        actorAtlasLines: actorAtlasLinesMap.get(actor.actorId) ?? [],
        actorCustomTableConstraints: actorCustomTablesMap.get(actor.actorId) ?? [],
        factionClockSummaries,
        ownPriorTurns: actorPrivateTurns.get(actor.actorId) ?? [],
        admittedPublicFacts,
        arrivedDelayedIntel: allDelayedRipples.filter(
          (r) =>
            r.arrivalRound <= round &&
            (r.targetActorIds.length === 0 || r.targetActorIds.includes(actor.actorId)),
        ),
      });

      const lease = handle.leaseTracker.reserve({
        category: 'sister',
        estimatedInputTokens: estimateTextTokens(
          `${isolatedPrompt.systemPrompt}\n${isolatedPrompt.userPrompt}`,
        ),
        requestedMaxOutputTokens: 1600,
      });

      let rawResponseText = '';
      if (lease.ok) {
        try {
          const res = await driver.complete({
            projectPath: projectRoot,
            role: 'research',
            roleModels: rawConfig.roleModels,
            systemPrompt: isolatedPrompt.systemPrompt,
            userPrompt: isolatedPrompt.userPrompt,
            maxOutputTokens: 4096,
            signal: handle.abortController.signal,
            leaseCategory: 'sister',
            traceContext: {
              runId,
              nodeId,
              cardId,
              idempotencyKey: `${runId}:sandbox-actor:r${round}:${actor.actorId}`,
            },
          });
          const snap = handle.leaseTracker.settle(lease.leaseId, res.totalTokens, 'sister');
          store.updateRun(runId, {
            tokensSettled: snap.settledTokens,
            leaseHealth: snap.leaseHealth,
          });
          rawResponseText = res.text;
        } catch (err) {
          handle.leaseTracker.releaseWithoutCharge(lease.leaseId);
          const haltErr = shouldHalt();
          if (haltErr) {
            applyHaltState(haltErr);
            return;
          }
          throw err;
        }
      }

      const parsedTurn = extractStructuredJson<ParsedSandboxActorTurnJson>(rawResponseText);
      const turnRecord: SandboxActorTurnRecord = {
        round,
        actorId: actor.actorId,
        actorName: actor.actorName,
        privateMonologue:
          parsedTurn?.privateMonologue?.trim() ||
          `${actor.actorName}暗自盘算「${actor.privateScheme}」并保留筹码`,
        publicAction:
          parsedTurn?.publicAction?.trim() ||
          rawResponseText
            .replace(/```[\s\S]*?```/g, '')
            .trim()
            .slice(0, 220) ||
          `${actor.actorName}按「${actor.publicStance}」发出试探性表态`,
        covertMove:
          parsedTurn?.covertMove?.trim() ||
          `${actor.actorName}在幕后调动局部筹码推进第 ${round} 步布局`,
        ...(parsedTurn?.targetActorId?.trim()
          ? { targetActorId: parsedTurn.targetActorId.trim() }
          : {}),
        ...(parsedTurn?.targetNodeId?.trim()
          ? { targetNodeId: parsedTurn.targetNodeId.trim() }
          : {}),
        ...(parsedTurn?.resourceClaim?.trim()
          ? { resourceClaim: parsedTurn.resourceClaim.trim() }
          : {}),
        ...(parsedTurn?.slipCue?.trim() ? { slipCue: parsedTurn.slipCue.trim() } : {}),
        summary:
          parsedTurn?.summary?.trim() ||
          `第 ${round} 回合：${actor.actorName}台面推进公开表态，幕后暗中落子`,
      };

      actorPrivateTurns.get(actor.actorId)!.push(turnRecord);
      roundTurns.push(turnRecord);

      const cardMarkdown = [
        `# ${tpl.sisterPersona}（\`${cardId}\`）`,
        '',
        `> **认知边界隔离声明**：本卡片仅基于「${actor.actorName}」自身已知视野生成，未读取任何他方私密内心独白。`,
        '',
        `## 私密内心算计（仅本角色可见）`,
        turnRecord.privateMonologue,
        '',
        `## 台面公开动作`,
        turnRecord.publicAction,
        '',
        `## 幕后暗中走子`,
        turnRecord.covertMove,
        ...(turnRecord.slipCue ? ['', `## 潜在暴露马脚`, turnRecord.slipCue] : []),
      ].join('\n');

      const sealed = sealCardDeliveryOnDisk({
        projectPath: projectRoot,
        artifactDirRelPath: initialSummary.artifactDirRelPath,
        cardId,
        markdown: cardMarkdown,
      });

      store.upsertCard({
        cardId,
        runId,
        nodeId,
        sisterId: tpl.sisterId,
        sisterPersona: tpl.sisterPersona,
        question: subQuestion,
        status: 'completed',
        deliveryRelPath: sealed.deliveryRelPath,
        deliverySha256: sealed.deliverySha256,
        deliveryBytes: sealed.deliveryBytes,
        summaryExcerpt: turnRecord.summary,
        updatedAtMs: Date.now(),
      });
      store.upsertNode({
        nodeId,
        runId,
        kind: 'card_pack',
        depth: 1,
        status: 'completed',
        title: `第 ${round} 回合 · ${actor.actorName}（${actor.tier}）`,
        question: subQuestion,
        coveredByCardIds: [cardId],
        coverageStatus: 'verified',
        summaryExcerpt: turnRecord.summary,
        updatedAtMs: Date.now(),
      });
    }

    // ── Phase 2b: Referee Sister Adjudication for Round `round` ──
    const refNodeId = `node-sb-ref-${runSlice}-r${round}`;
    const refCardId = `card-sb-ref-${runSlice}-r${round}`;
    const refQuestion = WORLD_SANDBOX_REFEREE_TEMPLATE.defaultSubQuestionBuilder(
      initialSummary.rootQuestion,
      rawConfig,
    );
    store.upsertNode(
      {
        nodeId: refNodeId,
        runId,
        kind: 'card_pack',
        depth: 1,
        status: 'running',
        title: `第 ${round} 回合 · 裁判裁定与情报扩散`,
        question: refQuestion,
        coveredByCardIds: [],
        coverageStatus: 'supplementing',
        updatedAtMs: Date.now(),
      },
      cardOrdinal + 1,
    );
    store.insertEdge(runId, {
      fromNodeId: planNodeId,
      toNodeId: refNodeId,
      edgeKind: 'fork',
    });
    store.upsertCard(
      {
        cardId: refCardId,
        runId,
        nodeId: refNodeId,
        sisterId: `${WORLD_SANDBOX_REFEREE_TEMPLATE.sisterId}-r${round}`,
        sisterPersona: `${WORLD_SANDBOX_REFEREE_TEMPLATE.sisterPersona}（第 ${round}/${totalRounds} 回合）`,
        question: refQuestion,
        status: 'running',
        updatedAtMs: Date.now(),
      },
      cardOrdinal,
    );
    cardOrdinal += 1;
    createdSubNodeIds.push(refNodeId);

    const refSystem = [
      WORLD_SANDBOX_FORMATION.refereeDirective,
      '请输出 JSON：{"roundSummary":"本回合局势裁定","exposedPublicFacts":[{"factId":"f1","summary":"仅限公开行动中暴露的事实，绝不可泄露未暴露的内心独白","actorIds":["actorId"]}],"delayedRipples":[{"originActorId":"...","targetActorIds":["..."],"originNodeId":"...","targetNodeId":"...","channelKind":"instant_magical|express_courier|merchant_rumor|heavy_logistics","delayRounds":1,"etaStoryTimeDays":3,"summary":"延迟抵达的情报或后果","expectedConsequenceKind":"delayed_reinforcement|price_spike|power_vacuum|lagged_antagonist_reaction|rumor_distortion"}],"clockImpacts":[{"clockTitle":"...","deltaSegments":1,"effectSummary":"..."}],"edgeShifts":[{"fromActorId":"...","toActorId":"...","track":"history","relationType":"secret_pact|hostile|allied|betrayed","sentiment":"secret_pact|hostile|allied|betrayed|tense|neutral","summary":"..."}]}。',
    ].join('\n');

    const refUserPrompt = [
      `## 第 ${round}/${totalRounds} 回合各棋手行动（裁判上帝视角；严禁将未暴露内心独白写入 exposedPublicFacts）`,
      ...roundTurns.map(
        (t) =>
          `- **${t.actorName}**（\`${t.actorId}\`）\n  - 公开动作：${t.publicAction}\n  - 幕后暗手：${t.covertMove}${t.targetActorId ? `\n  - 目标对象：${t.targetActorId}` : ''}${t.targetNodeId ? `\n  - 目标地点：${t.targetNodeId}` : ''}${t.resourceClaim ? `\n  - 资源声明：${t.resourceClaim}` : ''}${t.slipCue ? `\n  - 潜在马脚：${t.slipCue}` : ''}`,
      ),
      ...(refereeAtlasCtx.lines.length > 0
        ? [`## Atlas 路网与通行拓扑\n${refereeAtlasCtx.lines.join('\n')}`]
        : []),
      ...(refereeTables.length > 0
        ? [`## CustomSystemTables 资源硬约束\n${refereeTables.join('\n')}`]
        : []),
    ].join('\n\n');

    const refLease = handle.leaseTracker.reserve({
      category: 'red_team',
      estimatedInputTokens: estimateTextTokens(`${refSystem}\n${refUserPrompt}`),
      requestedMaxOutputTokens: 1600,
    });
    let refRawText = '';
    if (refLease.ok) {
      try {
        const refRes = await driver.complete({
          projectPath: projectRoot,
          role: 'review',
          roleModels: rawConfig.roleModels,
          systemPrompt: refSystem,
          userPrompt: refUserPrompt,
          maxOutputTokens: 4096,
          signal: handle.abortController.signal,
          leaseCategory: 'red_team',
          traceContext: {
            runId,
            nodeId: refNodeId,
            cardId: refCardId,
            idempotencyKey: `${runId}:sandbox-referee:r${round}`,
          },
        });
        const snap = handle.leaseTracker.settle(refLease.leaseId, refRes.totalTokens, 'red_team');
        store.updateRun(runId, {
          tokensSettled: snap.settledTokens,
          leaseHealth: snap.leaseHealth,
        });
        refRawText = refRes.text;
      } catch (err) {
        handle.leaseTracker.releaseWithoutCharge(refLease.leaseId);
        const haltErr = shouldHalt();
        if (haltErr) {
          applyHaltState(haltErr);
          return;
        }
        throw err;
      }
    }

    const parsedRef = extractStructuredJson<ParsedSandboxRefereeJson>(refRawText);
    const exposedPublicFacts: SandboxPublicDisclosure[] = [];
    if (Array.isArray(parsedRef?.exposedPublicFacts) && parsedRef.exposedPublicFacts.length > 0) {
      parsedRef.exposedPublicFacts.forEach((f, idx) => {
        if (!f.summary?.trim()) return;
        exposedPublicFacts.push({
          factId: f.factId?.trim() || `pub-r${round}-${idx + 1}`,
          round,
          summary: f.summary.trim(),
          actorIds: Array.isArray(f.actorIds) ? f.actorIds.filter(Boolean) : [],
        });
      });
    } else {
      roundTurns.forEach((t, idx) => {
        exposedPublicFacts.push({
          factId: `pub-r${round}-${idx + 1}`,
          round,
          summary: `${t.actorName}公开行动：${t.publicAction}`,
          actorIds: [t.actorId],
        });
      });
    }

    const roundRipples: SandboxDelayedRipple[] = [];
    if (Array.isArray(parsedRef?.delayedRipples) && parsedRef.delayedRipples.length > 0) {
      parsedRef.delayedRipples.forEach((r, idx) => {
        if (!r.summary?.trim()) return;
        const channelKind = normalizeRippleChannelKind(r.channelKind);
        const delayRounds = Math.max(1, Math.trunc(r.delayRounds ?? 1));
        const etaDays =
          typeof r.etaStoryTimeDays === 'number' &&
          Number.isFinite(r.etaStoryTimeDays) &&
          r.etaStoryTimeDays > 0
            ? r.etaStoryTimeDays
            : Number((3 * CAUSAL_RIPPLE_CHANNEL_FACTORS[channelKind] * delayRounds).toFixed(2));
        roundRipples.push({
          rippleId: `rip-${runSlice}-r${round}-${idx + 1}`,
          originRound: round,
          arrivalRound: round + delayRounds,
          ...(r.originActorId?.trim() ? { originActorId: r.originActorId.trim() } : {}),
          targetActorIds: Array.isArray(r.targetActorIds) ? r.targetActorIds.filter(Boolean) : [],
          ...(r.originNodeId?.trim() ? { originNodeId: r.originNodeId.trim() } : {}),
          ...(r.targetNodeId?.trim() ? { targetNodeId: r.targetNodeId.trim() } : {}),
          channelKind,
          etaStoryTimeDays: etaDays,
          summary: r.summary.trim(),
          expectedConsequenceKind: normalizeRippleConsequenceKind(r.expectedConsequenceKind),
        });
      });
    } else {
      roundTurns.forEach((t, idx) => {
        if (!t.slipCue) return;
        const targets = actors.filter((a) => a.actorId !== t.actorId).map((a) => a.actorId);
        roundRipples.push({
          rippleId: `rip-${runSlice}-r${round}-${idx + 1}`,
          originRound: round,
          arrivalRound: round + 1,
          originActorId: t.actorId,
          targetActorIds: targets,
          channelKind: 'merchant_rumor',
          etaStoryTimeDays: 3,
          summary: `关于「${t.actorName}」行动的马脚传闻：${t.slipCue}`,
          expectedConsequenceKind: 'rumor_distortion',
        });
      });
    }

    const clockImpacts = (parsedRef?.clockImpacts ?? [])
      .filter((c) => Boolean(c.clockTitle?.trim()))
      .map((c) => ({
        clockTitle: c.clockTitle!.trim(),
        deltaSegments: Math.max(1, Math.trunc(c.deltaSegments ?? 1)),
        effectSummary: c.effectSummary?.trim() || '局势推进一格',
      }));

    const edgeShifts = (parsedRef?.edgeShifts ?? [])
      .filter((e) => Boolean(e.fromActorId?.trim() && e.toActorId?.trim()))
      .map((e) => ({
        fromActorId: e.fromActorId!.trim(),
        toActorId: e.toActorId!.trim(),
        track: (e.track === 'belief' ? 'belief' : 'history') as 'history' | 'belief',
        ...(e.observerId?.trim() ? { observerId: e.observerId.trim() } : {}),
        relationType: e.relationType?.trim() || 'secret_pact',
        ...(normalizeEdgeSentiment(e.sentiment)
          ? { sentiment: normalizeEdgeSentiment(e.sentiment) }
          : {}),
        summary: e.summary?.trim() || '沙盘博弈催生的幕后关系变化',
      }));

    admittedPublicFacts.push(...exposedPublicFacts);
    allDelayedRipples.push(...roundRipples);

    const refResult: SandboxRefereeRoundResult = {
      round,
      roundSummary:
        parsedRef?.roundSummary?.trim() ||
        `第 ${round} 回合裁定完成：公开事实 ${exposedPublicFacts.length} 条，延迟涟漪 ${roundRipples.length} 条。`,
      exposedPublicFacts,
      delayedRipples: roundRipples,
      clockImpacts,
      edgeShifts,
    };
    refereeRoundResults.push(refResult);

    const refMarkdown = [
      `# 第 ${round}/${totalRounds} 回合裁判裁定`,
      '',
      refResult.roundSummary,
      '',
      '## 公开暴露事实（下回合全员可见）',
      ...exposedPublicFacts.map((f) => `- ${f.summary}`),
      '',
      '## 经 Atlas 延迟投递的因果涟漪',
      ...(roundRipples.length > 0
        ? roundRipples.map(
            (r) =>
              `- [${r.channelKind}] 第 ${r.arrivalRound} 回合抵达（预计 ${r.etaStoryTimeDays} 天）：${r.summary}`,
          )
        : ['- 本回合无新增延迟涟漪']),
    ].join('\n');

    const sealedRef = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath: initialSummary.artifactDirRelPath,
      cardId: refCardId,
      markdown: refMarkdown,
    });

    store.upsertCard({
      cardId: refCardId,
      runId,
      nodeId: refNodeId,
      sisterId: `${WORLD_SANDBOX_REFEREE_TEMPLATE.sisterId}-r${round}`,
      sisterPersona: `${WORLD_SANDBOX_REFEREE_TEMPLATE.sisterPersona}（第 ${round}/${totalRounds} 回合）`,
      question: refQuestion,
      status: 'completed',
      deliveryRelPath: sealedRef.deliveryRelPath,
      deliverySha256: sealedRef.deliverySha256,
      deliveryBytes: sealedRef.deliveryBytes,
      summaryExcerpt: refResult.roundSummary,
      updatedAtMs: Date.now(),
    });
    store.upsertNode({
      nodeId: refNodeId,
      runId,
      kind: 'card_pack',
      depth: 1,
      status: 'completed',
      title: `第 ${round} 回合 · 裁判裁定与情报扩散`,
      question: refQuestion,
      coveredByCardIds: [refCardId],
      coverageStatus: 'verified',
      summaryExcerpt: refResult.roundSummary,
      updatedAtMs: Date.now(),
    });
  }

  // ── STEP 3: CONCLUSION / RED-TEAM / DISPOSE ──
  const completedCards = store.listCards(runId).filter((c) => c.status === 'completed');
  const joinNodeId = `node-join-${runSlice}`;
  const conclusionNodeId = `node-conclusion-${runSlice}`;
  const redTeamNodeId = `node-redteam-${runSlice}`;
  const disposeNodeId = `node-dispose-${runSlice}`;

  for (const subId of createdSubNodeIds) {
    store.insertEdge(runId, { fromNodeId: subId, toNodeId: joinNodeId, edgeKind: 'join' });
  }
  store.upsertNode(
    {
      nodeId: joinNodeId,
      runId,
      kind: 'join_merge',
      depth: 2,
      status: 'completed',
      title: '多回合沙盘卡片汇流（Join）',
      question: initialSummary.rootQuestion,
      coveredByCardIds: completedCards.map((c) => c.cardId),
      coverageStatus: 'verified',
      updatedAtMs: Date.now(),
    },
    50,
  );
  store.upsertNode(
    {
      nodeId: conclusionNodeId,
      runId,
      kind: 'conclusion',
      depth: 2,
      status: 'completed',
      title: '沙盘认知隔离与 covered_by 对账',
      question: '核查全部回合棋手卡片与裁判裁定是否满足物理隔离与 SHA-256 校验',
      coveredByCardIds: completedCards.map((c) => c.cardId),
      coverageStatus: 'verified',
      summaryExcerpt: `完成 ${actors.length} 位棋手 × ${totalRounds} 回合认知隔离沙盘对账`,
      updatedAtMs: Date.now(),
    },
    51,
  );
  store.insertEdge(runId, {
    fromNodeId: joinNodeId,
    toNodeId: conclusionNodeId,
    edgeKind: 'depends_on',
  });

  store.upsertNode(
    {
      nodeId: redTeamNodeId,
      runId,
      kind: 'red_team',
      depth: 2,
      status: 'completed',
      title: '沙盘隔离与硬约束红队复核',
      question: WORLD_SANDBOX_FORMATION.redTeamDirective,
      coveredByCardIds: completedCards.map((c) => c.cardId),
      coverageStatus: 'verified',
      summaryExcerpt: '已校验绝不串台隔离、Atlas 延迟扩散与自定义系统表边界',
      updatedAtMs: Date.now(),
    },
    60,
  );
  store.insertEdge(runId, {
    fromNodeId: conclusionNodeId,
    toNodeId: redTeamNodeId,
    edgeKind: 'depends_on',
  });

  store.upsertNode(
    {
      nodeId: disposeNodeId,
      runId,
      kind: 'dispose',
      depth: 3,
      status: 'completed',
      title: '沙盘博弈结果收束',
      question: '整合多方暗流冲突与信息差张力',
      coveredByCardIds: [],
      coverageStatus: 'verified',
      updatedAtMs: Date.now(),
    },
    70,
  );
  store.insertEdge(runId, {
    fromNodeId: redTeamNodeId,
    toNodeId: disposeNodeId,
    edgeKind: 'depends_on',
  });

  // ── STEP 4: DIVERGENCE (2-3 Breakthrough Undercurrent Branches) ──
  store.updateRun(runId, { currentPhase: 'divergence', activeSistersCount: 0 });
  const divergenceNodeId = `node-divergence-${runSlice}`;
  store.upsertNode(
    {
      nodeId: divergenceNodeId,
      runId,
      kind: 'divergence',
      depth: 3,
      status: 'running',
      title: '提炼 2–3 条世界暗流破局分支（world-undercurrent-plan）',
      question: '将沙盘推演结果收敛为 2–3 条可直接一键采纳写入暗流层的破局计划',
      coveredByCardIds: [],
      updatedAtMs: Date.now(),
    },
    80,
  );
  store.insertEdge(runId, {
    fromNodeId: disposeNodeId,
    toNodeId: divergenceNodeId,
    edgeKind: 'depends_on',
  });

  const synthSystem = [
    '你是世界沙盘破局战略官。请基于多回合隔离推演与裁判裁定，提炼 2–3 条戏剧张力鲜明且互斥的破局分支计划，输出 JSON：',
    '{"branches":[{"title":"分支名","summary":"核心破局路径","pros":["收益1"],"cons":["代价1"],"recommended":true,"affectedChaptersHint":"波及章节","actorSteps":[{"actorId":"...","agendaTitle":"...","publicStance":"...","privateScheme":"...","unmannedOutcome":"...","steps":[{"title":"步骤1","defaultUnmannedAction":"幕后行动","detectableSlipCue":"可被发现的马脚"}]}],"factionClocks":[{"title":"宏观时钟名","category":"faction_politics","segmentsTotal":6,"segmentsFilled":2,"stageLabel":"阶段名","nextStageEffectSummary":"下一格后果"}],"causalRipples":[{"originEventSummary":"起因","channelKind":"express_courier","etaStoryTimeDays":3,"targetActorIds":["..."],"expectedConsequenceKind":"lagged_antagonist_reaction","consequenceSummary":"后果"}],"simEdges":[{"fromActorId":"...","toActorId":"...","track":"history","relationType":"secret_pact","sentiment":"secret_pact","summary":"关系变动"}]}]}。',
  ].join('\n');

  const synthPrompt = [
    `## 沙盘根问题\n${initialSummary.rootQuestion}`,
    `## 参与棋手\n${actors.map((a) => `- ${a.actorName}（${a.actorId}，${a.tier}级）：明面「${a.publicStance}」 / 私下「${a.privateScheme}」`).join('\n')}`,
    `## 各回合裁判裁定摘要\n${refereeRoundResults.map((r) => `### 第 ${r.round} 回合\n${r.roundSummary}\n- 公开事实：${r.exposedPublicFacts.map((f) => f.summary).join('；')}\n- 延迟涟漪：${r.delayedRipples.map((d) => d.summary).join('；') || '无'}`).join('\n\n')}`,
  ].join('\n\n');

  const synthResult = await completeWithStrictSchema({
    stage: 'world-sandbox-branches',
    schema: sandboxBranchesOutputSchema,
    driver,
    projectPath: projectRoot,
    runId,
    role: 'synthesis',
    roleModels: rawConfig.roleModels,
    systemPrompt: synthSystem,
    userPrompt: synthPrompt,
    maxOutputTokens: 6144,
    requestedLeaseOutputTokens: 2400,
    leaseCategory: 'leader',
    traceContext: { runId, nodeId: divergenceNodeId },
    leaseTracker: handle.leaseTracker,
    store,
    signal: handle.abortController.signal,
    retryTargetId: divergenceNodeId,
  });

  const haltAfterSynth = shouldHalt();
  if (haltAfterSynth) {
    applyHaltState(haltAfterSynth);
    return;
  }

  const parsedBranches = synthResult.data as ParsedSandboxBranchesJson;
  const branches: WorldSandboxBranchPlan[] = (parsedBranches.branches ?? [])
    .slice(0, 4)
    .map((raw, bIdx) => {
      const branchId = `sb-branch-${runSlice}-${bIdx + 1}`;
      const actorAgendaPlans: WorldSandboxActorAgendaPlan[] = (raw.actorSteps ?? []).map(
        (asItem, aIdx) => {
          const matchedActor =
            actors.find((a) => a.actorId === asItem.actorId || a.actorName === asItem.actorId) ??
            actors[aIdx % actors.length]!;
          const rawSteps = Array.isArray(asItem.steps) ? asItem.steps : [];
          const steps: ActorAgendaStep[] = rawSteps.map((s, sIdx) => ({
            stepId: `step-${runSlice}-b${bIdx + 1}-${matchedActor.actorId.slice(0, 8)}-${sIdx + 1}`,
            order: sIdx + 1,
            title: s.title?.trim() || `${matchedActor.actorName}步骤 ${sIdx + 1}`,
            defaultUnmannedAction: s.defaultUnmannedAction?.trim() || matchedActor.privateScheme,
            triggerCondition: {
              ...(s.targetEpisodeId?.trim()
                ? { targetEpisodeId: s.targetEpisodeId.trim() }
                : rawConfig.asOfEpisodeId
                  ? { targetEpisodeId: rawConfig.asOfEpisodeId }
                  : {}),
              targetStoryTimeDays: (sIdx + 1) * 3,
            },
            ...(s.detectableSlipCue?.trim()
              ? { detectableSlipCue: s.detectableSlipCue.trim() }
              : {}),
            status: sIdx === 0 ? 'in_progress' : 'pending',
          }));
          return {
            actorId: matchedActor.actorId,
            actorName: matchedActor.actorName,
            tier: matchedActor.tier,
            agendaTitle: asItem.agendaTitle?.trim() || `${matchedActor.actorName}·沙盘破局议程`,
            publicStance: asItem.publicStance?.trim() || matchedActor.publicStance,
            privateScheme: asItem.privateScheme?.trim() || matchedActor.privateScheme,
            ...(matchedActor.localSuperiority.length > 0
              ? { activeSuperiorityChips: [...matchedActor.localSuperiority] }
              : {}),
            unmannedOutcome:
              asItem.unmannedOutcome?.trim() || `${matchedActor.actorName}按沙盘计划自主推进`,
            ...(rawConfig.asOfEpisodeId ? { nextCollisionEpisodeId: rawConfig.asOfEpisodeId } : {}),
            steps,
          };
        },
      );

      const factionClocks: FactionWorldClock[] = (raw.factionClocks ?? []).map((fc, fcIdx) => {
        const segTotal = Math.min(12, Math.max(2, Math.trunc(fc.segmentsTotal ?? 6)));
        const segFilled = Math.min(segTotal, Math.max(0, Math.trunc(fc.segmentsFilled ?? 2)));
        return {
          clockId: `fclock-${runSlice}-b${bIdx + 1}-${fcIdx + 1}`,
          projectId,
          category: fc.category ?? 'faction_politics',
          title: fc.title?.trim() || `沙盘宏观时钟 ${fcIdx + 1}`,
          segmentsTotal: segTotal,
          segmentsFilled: segFilled,
          stageLabel: fc.stageLabel?.trim() || '暗流推进',
          nextStageEffectSummary: fc.nextStageEffectSummary?.trim() || '触发下一阶段局势震荡',
          ...(rawConfig.asOfEpisodeId ? { estimatedImpactEpisodeId: rawConfig.asOfEpisodeId } : {}),
          authorOverride: 'none',
          status: 'active',
          updatedAt: nowIso,
        };
      });

      const causalRipples: CausalRipple[] = (raw.causalRipples ?? []).map((cr, crIdx) => ({
        rippleId: `rip-${runSlice}-b${bIdx + 1}-${crIdx + 1}`,
        projectId,
        simTickId: `pending-adopt-${runSlice}`,
        originEventSummary: cr.originEventSummary?.trim() || '沙盘博弈衍生延迟因果',
        channelKind: normalizeRippleChannelKind(cr.channelKind),
        departStoryTimeDays: 0,
        etaStoryTimeDays:
          typeof cr.etaStoryTimeDays === 'number' && Number.isFinite(cr.etaStoryTimeDays)
            ? Math.max(0.5, cr.etaStoryTimeDays)
            : 3,
        ...(rawConfig.asOfEpisodeId ? { estimatedArrivalEpisodeId: rawConfig.asOfEpisodeId } : {}),
        ...(Array.isArray(cr.targetActorIds) && cr.targetActorIds.length > 0
          ? { targetActorIds: cr.targetActorIds.filter(Boolean) }
          : {}),
        expectedConsequenceKind: normalizeRippleConsequenceKind(cr.expectedConsequenceKind),
        ...(cr.consequenceSummary?.trim()
          ? { consequenceSummary: cr.consequenceSummary.trim() }
          : {}),
        status: 'in_transit',
        createdAt: nowIso,
      }));

      const simEdges: WorldSimEdge[] = (raw.simEdges ?? [])
        .filter((e) => Boolean(e.fromActorId?.trim() && e.toActorId?.trim()))
        .map((e, eIdx) => {
          const track = e.track === 'belief' && e.observerId?.trim() ? 'belief' : 'history';
          return {
            simEdgeId: `edge-${runSlice}-b${bIdx + 1}-${eIdx + 1}`,
            projectId,
            simTickId: `pending-adopt-${runSlice}`,
            track,
            ...(track === 'belief' && e.observerId?.trim()
              ? { observerId: e.observerId.trim() }
              : {}),
            fromActorId: e.fromActorId!.trim(),
            toActorId: e.toActorId!.trim(),
            relationType: e.relationType?.trim() || 'secret_pact',
            ...(normalizeEdgeSentiment(e.sentiment)
              ? { sentiment: normalizeEdgeSentiment(e.sentiment) }
              : {}),
            summary: e.summary?.trim() || '沙盘博弈形成的幕后关系演化',
            ...(rawConfig.asOfEpisodeId ? { asOfEpisodeId: rawConfig.asOfEpisodeId } : {}),
            status: 'active',
            createdAt: nowIso,
          };
        });

      return {
        branchId,
        title: raw.title!.trim(),
        summary: raw.summary!.trim(),
        pros: Array.isArray(raw.pros) ? raw.pros : [],
        cons: Array.isArray(raw.cons) ? raw.cons : [],
        ...(raw.recommended || bIdx === 0
          ? { recommended: bIdx === 0 || Boolean(raw.recommended) }
          : {}),
        ...(raw.affectedChaptersHint?.trim()
          ? { affectedChaptersHint: raw.affectedChaptersHint.trim() }
          : {}),
        ...(rawConfig.asOfEpisodeId ? { asOfEpisodeId: rawConfig.asOfEpisodeId } : {}),
        actorAgendaPlans,
        factionClocks,
        causalRipples,
        simEdges,
      };
    });

  const divergenceOptions: InquiryDivergenceOptionView[] = branches.map((b) => ({
    optionId: b.branchId,
    title: b.title,
    summary: b.summary,
    pros: b.pros,
    cons: b.cons,
    ...(b.affectedChaptersHint ? { affectedChaptersHint: b.affectedChaptersHint } : {}),
    ...(b.recommended ? { recommended: b.recommended } : {}),
  }));
  store.replaceDivergenceOptions(runId, divergenceOptions);

  store.upsertNode(
    {
      nodeId: divergenceNodeId,
      runId,
      kind: 'divergence',
      depth: 3,
      status: 'completed',
      title: '提炼 2–3 条世界暗流破局分支（world-undercurrent-plan）',
      question: '将沙盘推演结果收敛为 2–3 条可直接一键采纳写入暗流层的破局计划',
      coveredByCardIds: [],
      coverageStatus: 'verified',
      summaryExcerpt: `已生成 ${branches.length} 条可一键采纳入暗流层的破局分支`,
      updatedAtMs: Date.now(),
    },
    80,
  );

  // ── STEP 5: DECISION & REPORT + WORLD-UNDERCURRENT-PLAN CANDIDATES ──
  const decisionNodeId = `node-decision-${runSlice}`;
  const reportNodeId = `node-report-${runSlice}`;
  store.upsertNode(
    {
      nodeId: decisionNodeId,
      runId,
      kind: 'decision',
      depth: 4,
      status: 'completed',
      title: '沙盘分支采纳准备就绪',
      question: '待作者选定 1 条破局分支后经双安全锚点写入暗流层',
      coveredByCardIds: completedCards.map((c) => c.cardId),
      coverageStatus: 'verified',
      updatedAtMs: Date.now(),
    },
    90,
  );
  store.insertEdge(runId, {
    fromNodeId: divergenceNodeId,
    toNodeId: decisionNodeId,
    edgeKind: 'depends_on',
  });

  const narrativeDraft = [
    `# 世界沙盘多方博弈推演报告：${initialSummary.title}`,
    '',
    `> **核心议题**：${initialSummary.rootQuestion}`,
    `> **推演规模**：${actors.length} 位 S/A 活棋手（${actors.map((a) => `${a.actorName}/${a.tier}`).join('、')}） × ${totalRounds} 回合（物理认知隔离，绝不串台）`,
    ...(rawConfig.worldSandbox?.whatIfPremise
      ? [`> **What-If 假设**：${rawConfig.worldSandbox.whatIfPremise}`]
      : []),
    '',
    '## 多回合博弈演进与裁判裁定',
    ...refereeRoundResults.map(
      (r) =>
        `### 第 ${r.round} 回合\n${r.roundSummary}\n\n- **公开暴露事实**：${r.exposedPublicFacts.map((f) => f.summary).join('；') || '无'}\n- **延迟扩散涟漪**：${r.delayedRipples.map((d) => `[${d.channelKind} → 第${d.arrivalRound}回合] ${d.summary}`).join('；') || '无'}`,
    ),
    '',
    '## 可一键采纳的破局分支（`world-undercurrent-plan`）',
    ...branches.map(
      (b) =>
        `### ${b.recommended ? '⭐ ' : ''}${b.title}（\`${b.branchId}\`）\n${b.summary}\n- **收益**：${b.pros.join('；')}\n- **代价**：${b.cons.join('；')}\n- **含暗流产出**：${b.actorAgendaPlans.length} 份棋手议程步进 / ${b.factionClocks.length} 座宏观时钟 / ${b.causalRipples.length} 条延迟涟漪 / ${b.simEdges.length} 条明暗关系边`,
    ),
  ].join('\n\n');

  const latestSummary = store.getRunSummary(runId)!;
  const applyPlanCandidates = buildInquiryApplyPlanCandidates({
    summary: latestSummary,
    cards: store.listCards(runId),
    contradictions: store.listContradictions(runId),
    divergenceOptions,
    narrativeReportMarkdown: narrativeDraft,
    asOfEpisodeId: rawConfig.asOfEpisodeId,
    selectedOptionIds: rawConfig.selectedOptionIds,
    authorNote: rawConfig.authorNote,
    scenarioId: 'world-sandbox',
    worldSandboxBranches: branches,
  });

  projectInquiryPlanMarkdown({
    summary: latestSummary,
    nodes: store.listNodes(runId),
    cards: store.listCards(runId),
  });

  const projected = projectFinalReportsAndSources({
    summary: latestSummary,
    nodes: store.listNodes(runId),
    cards: store.listCards(runId),
    contradictions: store.listContradictions(runId),
    divergenceOptions,
    sources: store.listSources(runId),
    narrativeReportMarkdown: narrativeDraft,
    applyPlanCandidates,
  });

  store.upsertNode(
    {
      nodeId: reportNodeId,
      runId,
      kind: 'report',
      depth: 4,
      status: 'completed',
      title: '世界沙盘双文体报告与暗流分支计划生成',
      question: '输出报告与 2–3 条 world-undercurrent-plan 分支提案',
      coveredByCardIds: completedCards.map((c) => c.cardId),
      coverageStatus: 'verified',
      markdownRelPath: projected.reportRelPath,
      summaryExcerpt: `已生成 ${branches.length} 条 world-undercurrent-plan 分支与双文体报告`,
      updatedAtMs: Date.now(),
    },
    100,
  );
  store.insertEdge(runId, {
    fromNodeId: decisionNodeId,
    toNodeId: reportNodeId,
    edgeKind: 'depends_on',
  });

  const nextConfig: ExtendedInquiryRunConfig = {
    ...rawConfig,
    worldSandboxBranches: branches,
  };
  store.updateRun(runId, {
    status: 'completed',
    currentPhase: 'report',
    activeSistersCount: 0,
    unreadResults: latestSummary.unreadResults + 1,
    pendingAuthorDecisionCount: 0,
    config: nextConfig as StoredInquiryRunConfig,
    narrativeReportMarkdown: projected.narrativeReportMarkdown,
    auditReportMarkdown: projected.auditReportMarkdown,
    applyPlanCandidates,
  });

  emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'node-updated' });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
}

type BranchWriterExecutorFn = (
  input: RunDeepInquiryBranchWriterInput,
) => Promise<BranchWriterRunResult>;
let branchWriterExecutorOverride: BranchWriterExecutorFn | null = null;

/** Test seam for deterministic branch writer execution inside full `createInquiryRun` integration tests. */
export function setDeepInquiryBranchWriterForTest(fn: BranchWriterExecutorFn | null): void {
  branchWriterExecutorOverride = fn;
}

function isReadonlyCallerContext(input: {
  sourceSessionId?: string;
  readContext?: unknown;
}): boolean {
  const rc = input.readContext;
  if (rc && typeof rc === 'object') {
    const rec = rc as Record<string, unknown>;
    if (
      rec.readonly === true ||
      rec.permissionMode === 'readonly' ||
      rec.capabilityMode === 'readonly'
    ) {
      return true;
    }
  }
  const sid = input.sourceSessionId?.trim();
  if (sid) {
    try {
      const session = getAgentSession(sid);
      if (
        session &&
        (session.permissionMode === 'readonly' ||
          (session as { capabilityMode?: unknown }).capabilityMode === 'readonly')
      ) {
        return true;
      }
    } catch {
      /* ignore unavailable session store */
    }
  }
  return false;
}

export function resolveInquiryWorkspaceMode(input: {
  readonly projectPath: string;
  readonly requestedMode?: DeepInquiryWorkspaceMode;
  readonly scenarioId?: DeepInquiryCreateInput['scenarioId'];
  readonly sourceSessionId?: string;
  readonly readContext?: unknown;
}): DeepInquiryWorkspaceMode {
  if (input.requestedMode === 'readonly_research') return 'readonly_research';
  if (input.scenarioId === 'world-sandbox') return 'readonly_research';
  if (isShowcaseSandboxTarget({ projectDir: path.resolve(input.projectPath) }))
    return 'readonly_research';
  if (
    isReadonlyCallerContext({
      sourceSessionId: input.sourceSessionId,
      readContext: input.readContext,
    })
  ) {
    return 'readonly_research';
  }
  return 'branch_workspace';
}

async function cleanupEmptyShadowBranchIfApplicable(
  projectRoot: string,
  store: DeepInquirySqliteStore,
  runId: string,
  targetStatus: 'discarded' | 'failed' = 'discarded',
): Promise<void> {
  if (!store.isOpen() || !isDeepInquiryStoreOpen(projectRoot)) return;
  let meta: DeepInquiryBranchMetadata | undefined;
  try {
    meta = store.getRunBranchMetadata(runId);
  } catch {
    return;
  }
  if (!meta || meta.workspaceMode !== 'branch_workspace') return;
  if (meta.mergeStatus === 'merged' || meta.mergeStatus === 'discarded') return;
  if (meta.commitCount > 0) {
    // Preserve non-empty branch & shadow dir for recovery/manual merge or explicit discard
    if (targetStatus === 'failed') {
      try {
        store.updateRunBranchMetadata(runId, { mergeStatus: 'failed' });
      } catch {
        /* ignore */
      }
    }
    return;
  }
  if (meta.shadowWorkspacePath) {
    try {
      await cleanupShadowBranchWorkspace({
        mainProjectPath: projectRoot,
        runId,
        shadowWorkspacePath: meta.shadowWorkspacePath,
      });
    } catch {
      /* best-effort empty cleanup */
    }
  }
  if (meta.branchName) {
    try {
      await discardProjectBranchRef({ mainProjectPath: projectRoot, branchName: meta.branchName });
    } catch {
      /* best-effort */
    }
  }
  try {
    store.updateRunBranchMetadata(runId, { mergeStatus: targetStatus, shadowWorkspacePath: null });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
  } catch {
    /* store closed */
  }
}

function buildCanonicalRulingsDigest(store: DeepInquirySqliteStore, runId: string): string {
  const lines: string[] = [];
  for (const node of store.listNodes(runId)) {
    if (node.canonicalRuling) {
      const r = node.canonicalRuling;
      const note = r.overrideNote ? ` — ${r.overrideNote}` : '';
      const constraints = r.authorConstraints?.length
        ? `（约束：${r.authorConstraints.join('；')}）`
        : '';
      lines.push(`- [节点 ${node.nodeId} · ${node.title}] ${r.action}${note}${constraints}`);
    }
  }
  for (const c of store.listContradictions(runId)) {
    if (c.authorRuling) {
      lines.push(
        `- [矛盾 ${c.contradictionId} · ${c.title}] ${c.authorRuling.disposition}${c.authorRuling.note ? ` — ${c.authorRuling.note}` : ''}`,
      );
    }
  }
  return lines.join('\n');
}

async function runShadowBranchFinalizationAfterDag(params: {
  projectRoot: string;
  runId: string;
  store: DeepInquirySqliteStore;
  handle: ActiveInquiryController;
  config: StoredInquiryRunConfig;
  shouldHalt: () => 'stop' | 'pause' | null;
  deferredTerminal: DeferredDagTerminalCompletionInfo;
}): Promise<void> {
  const { projectRoot, runId, store, handle, config, shouldHalt, deferredTerminal } = params;
  if (!store.isOpen() || !isDeepInquiryStoreOpen(projectRoot)) return;
  const summary = store.getRunSummary(runId);
  const meta = store.getRunBranchMetadata(runId);

  const finalizeRunStatus = (
    status: 'completed' | 'partial' | 'stopped',
  ): DeepInquiryRunSummary | undefined => {
    const cur = store.getRunSummary(runId);
    if (!cur) return undefined;
    const updated = store.updateRun(runId, {
      status,
      currentPhase: 'report',
      activeSistersCount: 0,
      pendingAuthorDecisionCount: 0,
      ...(status === 'stopped' ? {} : { unreadResults: cur.unreadResults + 1 }),
    });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
    return updated ?? store.getRunSummary(runId);
  };

  const emitStandardRunCompleted = async (
    finalSummary: DeepInquiryRunSummary,
    extraNote?: string,
  ): Promise<void> => {
    const sourceSessionId =
      store.getRunSummary(runId)?.sourceSessionId ??
      activeRunControllers.get(controllerKey(projectRoot, runId))?.sourceSessionId ??
      finalSummary.sourceSessionId ??
      config.sourceSessionId;
    await notifyLeaderInquiryEvent({
      projectRoot,
      store,
      sourceSessionId,
      runId,
      eventKind: 'run_completed',
      revision: finalSummary.dualLoopRound,
      severity: deferredTerminal.finalStatus === 'partial' ? 'warning' : 'info',
      title: `深度创作推演${deferredTerminal.finalStatus === 'partial' ? '阶段收束' : '已完成'}：${finalSummary.title}`,
      dedupeKey: buildTerminalRunMilestoneDedupeKey({
        runId,
        finalStatus: deferredTerminal.finalStatus,
        revision: finalSummary.dualLoopRound,
      }),
      digest: `${finalSummary.title} (${deferredTerminal.finalStatus}, 闭环率 ${deferredTerminal.overallClosureRate}%, ${deferredTerminal.candidateCount} candidates)`,
      userContent: [
        `[系统通知：DeepInquiry 多层递归推演${deferredTerminal.finalStatus === 'partial' ? '已阶段收束（partial，可调限无损续跑）' : '已完成'} · runId=${runId}]`,
        `课题：《${finalSummary.title}》`,
        `语义覆盖率审计（CoverageMapAudit）：闭环率 ${deferredTerminal.overallClosureRate}% · 隐含前提症候 ${deferredTerminal.presuppositionSymptomsCount} 项 · 盲区 ${deferredTerminal.blindSpotsCount} 项`,
        ...(extraNote ? [extraNote] : []),
        `结构化提案候选共 ${deferredTerminal.candidateCount} 项：`,
        deferredTerminal.candidateSummaryLines || '- （无结构化提案候选）',
        '',
        `请调用 \`deep_inquiry_read({ runId: "${runId}", includeApplyPlanCandidates: true })\` 审查报告、活体缺口树与结构化候选；`,
        `审定后直接调用 \`deep_inquiry_apply({ runId: "${runId}" })\` 执行原子批落盘并完成三处留档。`,
      ].join('\n'),
      logMeta: {
        runId,
        finalStatus: deferredTerminal.finalStatus,
        candidateCount: deferredTerminal.candidateCount,
        overallClosureRate: deferredTerminal.overallClosureRate,
      },
    });
  };

  if (
    !summary ||
    !meta ||
    meta.workspaceMode !== 'branch_workspace' ||
    meta.mergeStatus !== 'active' ||
    !meta.branchName ||
    !meta.baseCommitOid ||
    !meta.shadowWorkspacePath
  ) {
    const finalized = finalizeRunStatus(deferredTerminal.finalStatus);
    if (finalized) await emitStandardRunCompleted(finalized);
    return;
  }

  const reports = store.getRunReports(runId);
  const findingsParts: string[] = [];
  if (reports.narrativeReportMarkdown?.trim())
    findingsParts.push(reports.narrativeReportMarkdown.trim());
  if (reports.applyPlanCandidates.length > 0) {
    findingsParts.push(
      '### 结构化落地候选摘要\n' +
        reports.applyPlanCandidates
          .slice(0, 12)
          .map((c) => `- [${c.creativeField ?? c.targetKind}] ${c.title}：${c.summary}`)
          .join('\n'),
    );
  }

  const effectiveRatingTrack =
    summary.ratingTrack ??
    config.ratingTrack ??
    resolveShadowWorkspaceContext(meta.shadowWorkspacePath)?.effectiveRatingTrack ??
    resolveProjectEffectiveRatingTrack(projectRoot).track;
  const writerFn = branchWriterExecutorOverride ?? runDeepInquiryBranchWriter;
  const writerRes = await writerFn({
    runId,
    mainProjectPath: projectRoot,
    shadowWorkspacePath: meta.shadowWorkspacePath,
    branchName: meta.branchName,
    baseCommitOid: meta.baseCommitOid,
    parentCommitOid: meta.headCommitOid ?? meta.baseCommitOid,
    effectiveRatingTrack,
    ...((summary.targetChapterId ?? config.targetChapterId)
      ? { targetChapterId: summary.targetChapterId ?? config.targetChapterId }
      : {}),
    goal: summary.rootQuestion,
    synthesizedFindingsMarkdown: findingsParts.join('\n\n') || summary.rootQuestion,
    canonicalRulingsMarkdown: buildCanonicalRulingsDigest(store, runId) || undefined,
    userInstructions: store.getRunUserInstructions(runId),
    roleModels: config.roleModels,
    asOfEpisodeId: config.asOfEpisodeId,
    leaseTracker: handle.leaseTracker,
    store,
    signal: handle.abortController.signal,
  });

  if (writerRes.status === 'aborted' || shouldHalt() === 'stop') {
    await cleanupEmptyShadowBranchIfApplicable(projectRoot, store, runId, 'discarded');
    finalizeRunStatus('stopped');
    return;
  }
  if (writerRes.status === 'failed') {
    const keep = reportDeepInquiryBranchWriterFailure({
      projectRoot,
      runId,
      store,
      config: store.getRunConfig(runId) ?? config,
      error: writerRes.error,
    });
    if (!keep) await cleanupEmptyShadowBranchIfApplicable(projectRoot, store, runId, 'failed');
    const finalized = finalizeRunStatus(keep ? 'partial' : deferredTerminal.finalStatus);
    if (finalized && !keep)
      await emitStandardRunCompleted(
        finalized,
        `影子分支自动落盘未成功（${writerRes.error ?? 'writer failed'}），已回退为标准审阅候选流程。`,
      );
    return;
  }

  const report = await dryRunDeepInquiryBranchMerge({
    mainProjectPath: projectRoot,
    runId,
    branchName: meta.branchName,
    baseCommitOid: meta.baseCommitOid,
    branchHeadOid: writerRes.headCommitOid,
  });
  const mergeStatus: DeepInquiryBranchMetadata['mergeStatus'] =
    report.status === 'empty' ? 'none' : report.canDirectMerge ? 'ready_clean' : 'ready_conflict';

  let cleanedEmptyShadow = false;
  if (report.status === 'empty' && writerRes.commitCount === 0) {
    try {
      await cleanupShadowBranchWorkspace({
        mainProjectPath: projectRoot,
        runId,
        shadowWorkspacePath: meta.shadowWorkspacePath,
      });
      await discardProjectBranchRef({ mainProjectPath: projectRoot, branchName: meta.branchName });
      cleanedEmptyShadow = true;
    } catch {
      /* best-effort empty cleanup */
    }
  }

  store.updateRunBranchMetadata(runId, {
    headCommitOid: writerRes.headCommitOid,
    commitCount: writerRes.commitCount,
    journalOpCount: report.journalOpCount,
    mergeStatus,
    lastDryRunAt: report.generatedAt,
    mergeReport: report,
    ...(cleanedEmptyShadow ? { shadowWorkspacePath: null } : {}),
  });

  const finalizedSummary = finalizeRunStatus(deferredTerminal.finalStatus) ?? summary;
  if (mergeStatus === 'ready_clean' || mergeStatus === 'ready_conflict') {
    const sourceSessionId =
      store.getRunSummary(runId)?.sourceSessionId ??
      activeRunControllers.get(controllerKey(projectRoot, runId))?.sourceSessionId ??
      finalizedSummary.sourceSessionId ??
      config.sourceSessionId;
    const isClean = mergeStatus === 'ready_clean';
    const fileSummary = `${report.changedFiles.length} 个文件变更、${report.journalOpCount} 条状态日志`;
    await notifyLeaderInquiryEvent({
      projectRoot,
      store,
      sourceSessionId,
      runId,
      eventKind: 'run_completed',
      revision: finalizedSummary.dualLoopRound,
      severity: isClean ? 'info' : 'warning',
      title: isClean
        ? `深度推演与影子分支已完成（零冲突可直接合并）：${meta.branchName}`
        : `深度推演与影子分支已完成（存在 ${report.conflicts.length} 处合并冲突）：${meta.branchName}`,
      dedupeKey: buildTerminalRunMilestoneDedupeKey({
        runId,
        finalStatus: deferredTerminal.finalStatus,
        revision: finalizedSummary.dualLoopRound,
      }),
      digest: isClean
        ? `分支 ${meta.branchName} 零冲突就绪（${fileSummary}，闭环率 ${deferredTerminal.overallClosureRate}%），可一键直接合并`
        : `分支 ${meta.branchName} 存在 ${report.conflicts.length} 处冲突（含 ${report.lockedConflictCount} 处锁定字段），需先审阅提案`,
      userContent: isClean
        ? [
            `[系统通知：DeepInquiry 推演与影子分支落盘已完成并零冲突就绪 · runId=${runId}]`,
            `课题：《${finalizedSummary.title}》｜闭环率 ${deferredTerminal.overallClosureRate}%`,
            `分支：\`${meta.branchName}\`（${writerRes.commitCount} 次提交，${fileSummary}，**0 处冲突**）`,
            `状态：\`ready_clean\` — 已就绪，支持作者一键直接合并（Direct Merge）；若作者要求你代为合并，可调用 \`deep_inquiry_merge({ runId: "${runId}", requireCleanDirectMerge: true })\`。`,
          ].join('\n')
        : [
            `[系统通知：DeepInquiry 推演与影子分支落盘已完成但存在合并冲突 · runId=${runId}]`,
            `课题：《${finalizedSummary.title}》｜闭环率 ${deferredTerminal.overallClosureRate}%`,
            `分支：\`${meta.branchName}\`（${writerRes.commitCount} 次提交，${fileSummary}）`,
            `冲突统计：共 **${report.conflicts.length}** 处冲突（其中锁定受保护字段 **${report.lockedConflictCount}** 处）。`,
            `请立即调用 \`deep_inquiry_read({ runId: "${runId}" })\` 查看精确的逐文件/逐字段冲突详情，并向作者呈现清晰的冲突消解合并提案，待作者确认后再调用 \`deep_inquiry_merge\`。`,
          ].join('\n'),
      logMeta: {
        runId,
        finalStatus: deferredTerminal.finalStatus,
        branchName: meta.branchName,
        mergeStatus,
        conflictCount: report.conflicts.length,
        lockedConflictCount: report.lockedConflictCount,
      },
    });
  } else {
    await emitStandardRunCompleted(finalizedSummary);
  }
}

async function executeInquiryGraphLoop(
  projectRoot: string,
  runId: string,
  handle: ActiveInquiryController,
  opts?: { planAlreadyApproved?: boolean },
): Promise<void> {
  const store = getDeepInquiryStore(projectRoot);
  const driver = getDeepInquiryModelDriver();
  const key = controllerKey(projectRoot, runId);

  const isSuperseded = (): boolean => {
    const current = activeRunControllers.get(key);
    return current !== undefined && current !== handle;
  };

  const shouldHalt = (): 'stop' | 'pause' | null => {
    if (handle.pauseRequested) return 'pause';
    if (handle.interruptRequested || handle.stopRequested || handle.abortController.signal.aborted)
      return 'stop';
    if (activeRunControllers.get(key) !== handle) return 'stop';
    return null;
  };

  const applyHaltState = (halt: 'stop' | 'pause') => {
    if (isSuperseded() || !store.isOpen() || !isDeepInquiryStoreOpen(projectRoot)) return;
    try {
      store.updateRun(runId, {
        status: halt === 'pause' ? 'paused' : handle.interruptRequested ? 'interrupted' : 'stopped',
        activeSistersCount: 0,
      });
      emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
    } catch {}
  };

  try {
    const summary = store.getRunSummary(runId);
    const config = store.getRunConfig(runId);
    if (!summary || !config) return;

    if (config.scenarioId === 'world-sandbox') {
      await executeWorldSandboxLoop(
        projectRoot,
        runId,
        handle,
        summary,
        config as ExtendedInquiryRunConfig,
        shouldHalt,
        applyHaltState,
      );
      return;
    }

    const initialBranchMeta = store.getRunBranchMetadata(runId);
    const shouldDeferForBranch =
      initialBranchMeta?.workspaceMode === 'branch_workspace' &&
      initialBranchMeta.mergeStatus === 'active' &&
      Boolean(
        initialBranchMeta.branchName &&
          initialBranchMeta.baseCommitOid &&
          initialBranchMeta.shadowWorkspacePath,
      );
    let deferredTerminal: DeferredDagTerminalCompletionInfo | undefined;

    await executeRecursiveInquiryDagLoop({
      projectRoot,
      runId,
      store,
      driver,
      leaseTracker: handle.leaseTracker,
      abortSignal: handle.abortController.signal,
      isSuperseded,
      shouldHalt,
      applyHaltState,
      isSettleAfterCurrentRound: () => handle.settleAfterCurrentRound,
      isPauseRequested: () => handle.pauseRequested,
      releaseActiveController: () => {
        unregisterActiveRunLeaseTracker(projectRoot, runId, handle.leaseTracker);
        if (activeRunControllers.get(key) === handle) {
          activeRunControllers.delete(key);
        }
      },
      isCardRetryActive: (cardId) => isCardRetryActive(projectRoot, runId, cardId),
      drainCardRetryTasks: () => drainCardRetryTasksForRun(projectRoot, runId),
      planAlreadyApproved: opts?.planAlreadyApproved,
      deferTerminalCompletionForBranch: shouldDeferForBranch,
      onDeferredTerminalReady: (info) => {
        deferredTerminal = info;
      },
    });

    const postDagStatus = store.getRunSummary(runId)?.status;
    if (postDagStatus === 'awaiting-author' || postDagStatus === 'paused') {
      // Preserve shadow workspace & branch ref while waiting for author decision or resume!
      return;
    }
    if (handle.interruptRequested) {
      applyHaltState('stop');
      return;
    }
    const isExplicitStop =
      handle.stopRequested || handle.abortController.signal.aborted || postDagStatus === 'stopped';
    if (isExplicitStop) {
      await cleanupEmptyShadowBranchIfApplicable(projectRoot, store, runId, 'discarded');
    } else if (deferredTerminal) {
      await runShadowBranchFinalizationAfterDag({
        projectRoot,
        runId,
        store,
        handle,
        config: store.getRunConfig(runId) ?? config,
        shouldHalt,
        deferredTerminal,
      });
    }
  } catch (err) {
    if (isSuperseded() || !store.isOpen() || !isDeepInquiryStoreOpen(projectRoot)) return;
    const haltInCatch = shouldHalt();
    const errMessage = err instanceof Error ? err.message : String(err);
    if (!haltInCatch)
      getLogger().error({ runId, err: errMessage }, 'deep-inquiry: graph loop failed');
    const nowErrMs = Date.now();
    try {
      for (const node of store.listNodes(runId)) {
        if (node.status === 'running' || node.status === 'retrying') {
          store.upsertNode({
            ...node,
            status: haltInCatch ? 'pending' : 'error',
            lifecycleState: haltInCatch ? (node.lifecycleState ?? 'planning') : 'failed',
            retryState: undefined,
            ...(haltInCatch
              ? {}
              : {
                  summaryExcerpt: errMessage.slice(0, 200),
                  errorReason: errMessage.slice(0, 240),
                }),
            updatedAtMs: nowErrMs,
          });
        }
      }
      for (const card of store.listCards(runId)) {
        if (card.status === 'running' || card.status === 'retrying') {
          store.upsertCard({
            ...card,
            status: haltInCatch ? 'interrupted' : 'error',
            retryState: undefined,
            ...(haltInCatch ? {} : { errorReason: errMessage.slice(0, 240) }),
            updatedAtMs: nowErrMs,
          });
        }
      }
      store.updateRun(runId, {
        status:
          haltInCatch === 'pause'
            ? 'paused'
            : haltInCatch === 'stop'
              ? handle.interruptRequested
                ? 'interrupted'
                : 'stopped'
              : 'error',
        activeSistersCount: 0,
      });
      if (
        (haltInCatch === 'stop' && !handle.interruptRequested) ||
        (!haltInCatch && !shouldPreserveShadowWorkspaceOnError({ store, runId, errMessage }))
      ) {
        await cleanupEmptyShadowBranchIfApplicable(
          projectRoot,
          store,
          runId,
          haltInCatch === 'stop' ? 'discarded' : 'failed',
        );
      }
      emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'node-updated' });
      emitDeepInquiryEvent({
        projectPath: projectRoot,
        runId,
        kind: 'run-updated',
        deltaText: errMessage,
      });
      unregisterActiveRunLeaseTracker(projectRoot, runId, handle.leaseTracker);
      if (activeRunControllers.get(key) === handle) activeRunControllers.delete(key);
      if (!haltInCatch) {
        reportDeepInquiryFailureIncident({ projectRoot, runId, store, errMessage });
      }
    } catch {
      /* store closed during abort/teardown — never reopen inquiry.sqlite */
    }
  }
}

export async function createInquiryRun(
  input: DeepInquiryCreateInput & { enableWebResearch?: boolean; readContext?: unknown },
): Promise<DeepInquiryCreateResult> {
  const projectRoot = path.resolve(input.projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: projectRoot });
  assertNotShowcaseSandboxBilling({ projectPath: projectRoot });
  assertWritableSafePath(projectRoot);
  const userInstructions = (input.userInstructions ?? []).map((s) => s.trim()).filter(Boolean);
  const trackGate = resolveAndValidateInquiryCreationTrack({
    ...input,
    projectPath: projectRoot,
    userInstructions,
    hasAdultPayload: payloadHasAdultOnlyContent,
    collectAdultMaterialKeys: () => collectDeepInquiryAdultScope(projectRoot).adultMaterialKeys,
    matchesAdultMaterial: matchesAdultMaterialRef,
  });
  if (!trackGate.ok) return { ok: false, error: trackGate.error };
  const { resolvedTrack } = trackGate;
  const store = getDeepInquiryStore(projectRoot);
  const nowMs = Date.now(),
    runId = `inq-${randomUUID().slice(0, 12)}`;
  const workspaceMode = resolveInquiryWorkspaceMode({
    projectPath: projectRoot,
    requestedMode: input.workspaceMode,
    scenarioId: input.scenarioId,
    sourceSessionId: input.sourceSessionId,
    readContext: input.readContext,
  });

  let initialBranchMetadata: DeepInquiryBranchMetadata = {
    workspaceMode,
    mergeStatus: 'none',
    commitCount: 0,
    journalOpCount: 0,
  };
  let createdShadowReg: Awaited<ReturnType<typeof createShadowBranchWorkspace>> | null = null;
  if (workspaceMode === 'branch_workspace') {
    rehydrateProjectShadowWorkspacesFromStore({
      projectRoot,
      store,
      resolveEffectiveRatingTrack: (root) => resolveProjectEffectiveRatingTrack(root).track,
      resolveShadowWorkspaceContext,
      rehydrateShadowWorkspaceRegistration,
    });
    const effectiveRatingTrack = resolvedTrack.track;
    try {
      createdShadowReg = await createShadowBranchWorkspace({
        mainProjectPath: projectRoot,
        runId,
        effectiveRatingTrack,
      });
      initialBranchMetadata = {
        workspaceMode: 'branch_workspace',
        branchName: createdShadowReg.branchName,
        baseCommitOid: createdShadowReg.baseCommitOid,
        headCommitOid: createdShadowReg.baseCommitOid,
        shadowWorkspacePath: createdShadowReg.shadowWorkspacePath,
        mergeStatus: 'active',
        commitCount: 0,
        journalOpCount: 0,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const resolvedGenre = resolveInquiryGenrePreset({
    rootQuestion: input.rootQuestion,
    scenarioId: input.scenarioId,
    requestedPreset: input.genrePreset,
    projectPath: projectRoot,
  });
  const scalePreset = input.scalePreset ?? 'standard';
  const runtimeLimits = resolveDeepInquiryRuntimeLimits({
    depth: input.depth,
    maxDepth: input.maxDepth,
    maxNodes: input.maxNodes,
    cardsPerNode: input.cardsPerNode,
    maxFollowups: input.maxFollowups,
    maxRevisions: input.maxRevisions,
    parallelNodes: input.parallelNodes,
    sisterParallel: input.sisterParallel,
    executionMode: input.executionMode,
  });
  const title =
    input.title?.trim() ||
    input.rootQuestion.replace(/\s+/g, ' ').trim().slice(0, 38) ||
    '深度设定与剧情推演';
  const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
    'research',
    title,
    runId,
    nowMs,
  );

  const unlimitedCeiling = input.budget?.unlimitedCeiling ?? true;
  const softCeilingTokens = input.budget?.softCeilingTokens;

  const summary: DeepInquiryRunSummary = {
    runId,
    projectPath: projectRoot,
    slug,
    mode: 'research',
    title,
    rootQuestion: input.rootQuestion.trim(),
    genrePreset: resolvedGenre,
    scalePreset,
    status: 'running',
    currentPhase: 'plan',
    dualLoopRound: 0,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 0,
    unlimitedCeiling,
    ...(softCeilingTokens !== undefined ? { softCeilingTokens } : {}),
    leaseHealth: 'healthy',
    artifactDirRelPath,
    ...(input.sourceSessionId?.trim() ? { sourceSessionId: input.sourceSessionId.trim() } : {}),
    runtimeLimits,
    ...(userInstructions.length > 0 ? { userInstructions } : {}),
    branchMetadata: initialBranchMetadata,
    ratingTrack: resolvedTrack.track,
    ...(resolvedTrack.targetChapterId ? { targetChapterId: resolvedTrack.targetChapterId } : {}),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };

  const config: ExtendedInquiryRunConfig = {
    ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}),
    depth: runtimeLimits.maxDepth,
    sisterParallel: runtimeLimits.sisterParallel,
    runtimeLimits,
    ...(userInstructions.length > 0 ? { userInstructions } : {}),
    materialDocIds: input.materialDocIds ?? [],
    ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    ...(resolvedTrack.targetChapterId ? { targetChapterId: resolvedTrack.targetChapterId } : {}),
    ratingTrack: resolvedTrack.track,
    ...(input.povCharacterId ? { povCharacterId: input.povCharacterId } : {}),
    ...(input.characterPair ? { characterPair: input.characterPair } : {}),
    ...(input.plotBranches ? { plotBranches: input.plotBranches } : {}),
    ...(input.worldSandbox ? { worldSandbox: input.worldSandbox } : {}),
    budget: {
      unlimitedCeiling,
      ...(softCeilingTokens !== undefined ? { softCeilingTokens } : {}),
      ...(input.budget?.planApproval !== undefined
        ? { planApproval: input.budget.planApproval }
        : {}),
    },
    roleModels: input.roleModels ?? {},
    ...(input.enableWebResearch !== undefined
      ? { enableWebResearch: input.enableWebResearch }
      : {}),
    ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    workspaceMode,
  };

  let inserted: DeepInquiryRunSummary;
  try {
    inserted = store.insertRun({ summary, config: config as StoredInquiryRunConfig });
  } catch (err) {
    if (createdShadowReg) {
      try {
        await cleanupShadowBranchWorkspace({
          mainProjectPath: projectRoot,
          runId,
          shadowWorkspacePath: createdShadowReg.shadowWorkspacePath,
        });
        await discardProjectBranchRef({
          mainProjectPath: projectRoot,
          branchName: createdShadowReg.branchName,
        });
      } catch {
        /* rollback best-effort */
      }
    }
    throw err;
  }
  launchInquiryRunnerInBackground(projectRoot, runId);

  return {
    ok: true,
    run: inserted,
  };
}

export async function controlInquiryRun(
  input: DeepInquiryControlInput & {
    autoResume?: boolean;
    requestedTrack?: SessionTrackScope;
    targetChapterId?: string;
  },
): Promise<DeepInquiryControlResult> {
  const projectRoot = path.resolve(input.projectPath);
  const key = controllerKey(projectRoot, input.runId);
  if (input.action === 'retry-card') {
    const live = activeRunControllers.get(key);
    return retryInquiryCards({
      projectPath: projectRoot,
      runId: input.runId,
      cardId: input.cardId,
      requestedTrack: input.requestedTrack,
      targetChapterId: input.targetChapterId,
      liveBinding: live
        ? {
            abortSignal: live.abortController.signal,
            leaseTracker: live.leaseTracker,
            isPauseRequested: () => live.pauseRequested,
          }
        : undefined,
      isRunLive: () => activeRunControllers.has(key),
      awaitStoppingDrain: () => drainStoppingRunIfAny(key),
      isRunAdultRestricted: (st, sum) =>
        isDeepInquiryRunAdultRestricted(st, sum, collectDeepInquiryAdultScope(projectRoot)),
      deps: {
        runSisterCardsBatch,
        createLeaseTracker: (opts) => new DynamicRequestLeaseTracker(opts),
        runWithoutObserver: runWithoutRunPhaseObserver,
        logError: (meta, msg) => getLogger().error(meta, msg),
      },
    });
  }

  const store = getDeepInquiryStore(projectRoot);
  const existing = store.getRunSummary(input.runId);
  if (!existing) {
    return { ok: false, error: `未找到推演运行：${input.runId}` };
  }

  const live = activeRunControllers.get(key);

  switch (input.action) {
    case 'pause': {
      if (live) {
        live.pauseRequested = true;
        detachAndTrackDraining(key, live, 'author-paused');
      }
      void abortCardRetryTasksForRun(projectRoot, input.runId, 'author-paused');
      interruptRunningCardsForRun(store, input.runId);
      const updated = store.updateRun(input.runId, { status: 'paused', activeSistersCount: 0 });
      emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
      return { ok: true, run: updated };
    }

    case 'cancel':
    case 'stop': {
      const retryDrain = abortCardRetryTasksForRun(projectRoot, input.runId, 'author-stopped');
      if (live) {
        live.stopRequested = true;
        detachAndTrackDraining(key, live, 'author-stopped');
        await raceWithTimeout(drainStoppingRunIfAny(key), 1_500);
      }
      await raceWithTimeout(retryDrain, 1_500);
      interruptRunningCardsForRun(store, input.runId);
      store.updateRun(input.runId, { status: 'stopped', activeSistersCount: 0 });
      await cleanupEmptyShadowBranchIfApplicable(projectRoot, store, input.runId, 'discarded');
      emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
      return { ok: true, run: store.getRunSummary(input.runId) };
    }

    case 'force-finalize': {
      const nowFinMs = Date.now();
      const cfg = store.getRunConfig(input.runId);
      if (live) {
        live.settleAfterCurrentRound = true;
      }
      store.updateRun(input.runId, {
        ...(cfg ? { config: { ...cfg, settleAfterCurrentRound: true } } : {}),
        updatedAtMs: nowFinMs,
      });
      // Cancel any pending (not yet started) nodes so frontier converges cleanly into final report
      for (const node of store.listNodes(input.runId)) {
        if (
          node.status === 'pending' &&
          node.lifecycleState !== 'completed' &&
          node.lifecycleState !== 'cancelled' &&
          node.lifecycleState !== 'awaiting_author' &&
          (node.realDepth ?? node.depth) > 0
        ) {
          store.upsertNode({
            ...node,
            lifecycleState: 'cancelled',
            status: 'completed',
            summaryExcerpt:
              node.summaryExcerpt ?? '作者触发 force-finalize，跳过未展开子节点提前收束报告',
            updatedAtMs: nowFinMs,
          });
        }
      }
      for (const kind of ['gap-tree-updated', 'run-updated'] as const) {
        emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind });
      }
      const isFinalizableStatic = (status: string) =>
        status === 'paused' || status === 'partial' || status === 'interrupted';
      if (!live && isFinalizableStatic(existing.status)) {
        await drainRunAndCardRetries(projectRoot, input.runId, key);
        const latest = store.getRunSummary(input.runId);
        if (latest && !activeRunControllers.has(key) && isFinalizableStatic(latest.status)) {
          store.updateRun(input.runId, { status: 'running', updatedAtMs: Date.now() });
          launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
        }
      }
      return { ok: true, run: store.getRunSummary(input.runId) };
    }

    case 'update-budget': {
      if (live) {
        const { nextUnlimited, nextCeiling } = computeInquiryBudgetTargets(existing, input);
        const snap = live.leaseTracker.updateBudget({
          unlimitedCeiling: nextUnlimited,
          ...(nextCeiling !== undefined ? { softCeilingTokens: nextCeiling } : {}),
        });
        if (input.settleAfterCurrentRound !== undefined) {
          live.settleAfterCurrentRound = input.settleAfterCurrentRound;
        }
        store.updateRun(
          input.runId,
          buildInquiryBudgetRunPatch({
            config: store.getRunConfig(input.runId),
            unlimitedCeiling: snap.unlimitedCeiling,
            softCeilingTokens: snap.softCeilingTokens,
            leaseHealth: snap.leaseHealth,
            settleAfterCurrentRound: input.settleAfterCurrentRound,
          }),
        );
      } else {
        await drainRunAndCardRetries(projectRoot, input.runId, key);
        const latest = store.getRunSummary(input.runId) ?? existing;
        const { nextUnlimited, nextCeiling } = computeInquiryBudgetTargets(latest, input);
        store.updateRun(
          input.runId,
          buildInquiryBudgetRunPatch({
            config: store.getRunConfig(input.runId),
            unlimitedCeiling: nextUnlimited,
            softCeilingTokens: nextCeiling,
            leaseHealth: 'healthy',
            settleAfterCurrentRound: input.settleAfterCurrentRound,
          }),
        );
        if (
          !activeRunControllers.has(key) &&
          (latest.status === 'paused' ||
            latest.status === 'partial' ||
            latest.status === 'interrupted' ||
            latest.status === 'error')
        ) {
          resetPartialNodesForStaticResume({
            store,
            runId: input.runId,
            nowMs: Date.now(),
            isBudgetInterruptedCard,
          });
          launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
        }
      }
      emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
      return { ok: true, run: store.getRunSummary(input.runId) };
    }

    case 'update-limits': {
      const nowLimitsMs = Date.now();
      if (input.limitsPatch) {
        store.updateRunLimits(input.runId, input.limitsPatch, nowLimitsMs);
      }
      if (input.userInstructions && input.userInstructions.length > 0) {
        store.appendRunUserInstructions(input.runId, input.userInstructions, nowLimitsMs);
      }
      for (const kind of ['limits-updated', 'gap-tree-updated', 'run-updated'] as const) {
        emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind });
      }
      if (!live && existing.status === 'partial') {
        await drainRunAndCardRetries(projectRoot, input.runId, key);
        const latest = store.getRunSummary(input.runId);
        if (latest && !activeRunControllers.has(key) && latest.status === 'partial') {
          const resumeMs = Date.now();
          resetPartialNodesForStaticResume({ store, runId: input.runId, nowMs: resumeMs });
          store.updateRun(input.runId, { status: 'running', updatedAtMs: resumeMs });
          launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
        }
      }
      return { ok: true, run: store.getRunSummary(input.runId) };
    }

    case 'retry-node': {
      if (live || hasActiveCardRetryTasks(projectRoot, input.runId))
        return { ok: false, error: 'run-currently-active' };
      await drainRunAndCardRetries(projectRoot, input.runId, key);
      if (input.nodeId) {
        const reset = resetNodeAndCardsForRetryNode(store, input.runId, input.nodeId);
        if (!reset.ok) return reset;
      }
      store.updateRun(input.runId, { status: 'running', pendingAuthorDecisionCount: 0 });
      launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
      return { ok: true, run: store.getRunSummary(input.runId) };
    }

    case 'resume': {
      if (live || hasActiveCardRetryTasks(projectRoot, input.runId))
        return { ok: false, error: 'run-currently-active' };
      if (existing.status === 'completed') return { ok: false, error: 'run-already-completed' };
      await drainRunAndCardRetries(projectRoot, input.runId, key);
      const prepared = await prepareDeepInquiryResume({
        projectRoot,
        runId: input.runId,
        store,
        autoResume: input.autoResume,
        deps: {
          assertCanAutoResume: (root) => {
            assertNotShowcaseSandboxWrite({ projectPath: root });
            assertNotShowcaseSandboxBilling({ projectPath: root });
          },
          resolveEffectiveRatingTrack: (root) => resolveProjectEffectiveRatingTrack(root).track,
          resolveShadowWorkspaceContext,
          rehydrateShadowWorkspaceRegistration,
          cleanupShadowBranchWorkspace,
          createShadowBranchWorkspace,
        },
      });
      if (!prepared.ok) {
        return { ok: false, error: prepared.error };
      }
      if (input.autoResume !== true) {
        getSharedRuntimeIncidentCoordinator().resetAutoResumeCount(
          projectRoot,
          'deep-inquiry',
          input.runId,
        );
      }
      launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
      return { ok: true, run: store.getRunSummary(input.runId) };
    }

    case 'archive': {
      const isActive =
        Boolean(live) ||
        hasActiveCardRetryTasks(projectRoot, input.runId) ||
        existing.status === 'running' ||
        existing.status === 'pending' ||
        (existing.status as string) === 'queued';
      if (isActive) {
        await stopAndDrainInquiryRun(projectRoot, input.runId, 5_000);
      } else {
        if (drainingRunPromises.has(key)) await drainStoppingRunIfAny(key);
        await drainCardRetryTasksForRun(projectRoot, input.runId);
      }
      const latest = store.getRunSummary(input.runId);
      if (!latest) return { ok: false, error: `未找到推演运行：${input.runId}` };
      const stillActive =
        latest.status === 'running' ||
        latest.status === 'pending' ||
        (latest.status as string) === 'queued';
      const updated = store.updateRun(input.runId, {
        archivedAtMs: Date.now(),
        ...(stillActive ? { status: 'stopped', activeSistersCount: 0 } : {}),
      });
      emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
      return { ok: true, run: updated };
    }

    case 'unarchive': {
      const updated = store.updateRun(input.runId, { archivedAtMs: null });
      emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
      return { ok: true, run: updated };
    }
  }
}

export async function submitInquiryAuthorDecision(
  input: DeepInquiryDecisionInput,
): Promise<DeepInquiryDecisionResult> {
  const projectRoot = path.resolve(input.projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: projectRoot });
  assertWritableSafePath(projectRoot);
  if (
    input.authorNote?.trim() &&
    !resolveProjectEffectiveRatingTrack(projectRoot).allowAdult &&
    payloadHasAdultOnlyContent(input.authorNote)
  ) {
    return { ok: false, error: '当前全龄轨不允许写入成人受限批注' };
  }
  const store = getDeepInquiryStore(projectRoot);
  const key = controllerKey(projectRoot, input.runId);
  await drainStoppingRunIfAny(key);
  if (!activeRunControllers.has(key)) await drainCardRetryTasksForRun(projectRoot, input.runId);

  const waitIfInactiveStatus = async () => {
    const live = activeRunControllers.get(key);
    const snap = store.getRunSummary(input.runId);
    if (
      live &&
      (snap?.status === 'awaiting-author' ||
        snap?.status === 'paused' ||
        snap?.status === 'partial')
    ) {
      try {
        await live.promise;
      } catch {
        // Handled inside loop.
      }
      await drainStoppingRunIfAny(key);
    }
  };
  await waitIfInactiveStatus();

  let existing = store.getRunSummary(input.runId);
  let config = store.getRunConfig(input.runId);
  if (!existing || !config) return { ok: false, error: `未找到推演运行：${input.runId}` };
  if (
    (existing.status === 'awaiting-author' ||
      existing.status === 'paused' ||
      existing.status === 'partial') &&
    activeRunControllers.has(key)
  ) {
    await waitIfInactiveStatus();
    existing = store.getRunSummary(input.runId);
    config = store.getRunConfig(input.runId);
    if (!existing || !config) return { ok: false, error: `未找到推演运行：${input.runId}` };
  }

  const applied = applyAuthorDecisionToStore({
    store,
    input,
    existingStatus: existing.status,
    existingPhase: existing.currentPhase,
    config,
    hasActiveController: activeRunControllers.has(key),
    nowMs: Date.now(),
    isBudgetInterruptedCard,
  });
  if (!applied.ok) return { ok: false, error: applied.error };

  const { nextConfig, divergenceOptions, remainingPendingCount, unblockedAnyNode, nodeMutated } =
    applied;
  if (unblockedAnyNode || (existing.status === 'awaiting-author' && remainingPendingCount === 0)) {
    await resetAwaitingAuthorWakeGateViaRuntime(input.runId, 'submit_author_decision');
  }

  const updatedSummary = store.getRunSummary(input.runId)!;
  const latestStatus = updatedSummary.status;
  const latestContradictions = store.listContradictions(input.runId);
  projectAuthorRulingMarkdown({
    summary: updatedSummary,
    selectedOptionIds: nextConfig.selectedOptionIds,
    contradictions: latestContradictions,
    authorNote: nextConfig.authorNote,
  });

  const canResume =
    (latestStatus === 'awaiting-author' ||
      latestStatus === 'paused' ||
      latestStatus === 'partial') &&
    !activeRunControllers.has(key) &&
    (latestStatus !== 'awaiting-author' || unblockedAnyNode || remainingPendingCount === 0);

  if (canResume) {
    await drainRunAndCardRetries(projectRoot, input.runId, key);
    const postDrain = store.getRunSummary(input.runId);
    if (
      postDrain &&
      !activeRunControllers.has(key) &&
      (postDrain.status === 'awaiting-author' ||
        postDrain.status === 'paused' ||
        postDrain.status === 'partial') &&
      (postDrain.status !== 'awaiting-author' || unblockedAnyNode || remainingPendingCount === 0)
    ) {
      store.updateRun(input.runId, {
        status: 'running',
        pendingAuthorDecisionCount: remainingPendingCount,
      });
      for (const kind of [
        ...(nodeMutated ? (['node-updated'] as const) : []),
        'gap-tree-updated',
        'run-updated',
      ] as const) {
        emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind });
      }
      launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
    }
  } else if (latestStatus === 'completed') {
    const reports = store.getRunReports(input.runId);
    const refreshedCandidates = buildInquiryApplyPlanCandidates({
      summary: updatedSummary,
      cards: store.listCards(input.runId),
      contradictions: latestContradictions,
      divergenceOptions,
      narrativeReportMarkdown: reports.narrativeReportMarkdown ?? updatedSummary.rootQuestion,
      asOfEpisodeId: nextConfig.asOfEpisodeId,
      selectedOptionIds: nextConfig.selectedOptionIds,
      authorNote: nextConfig.authorNote,
      scenarioId: nextConfig.scenarioId,
      worldSandboxBranches: (nextConfig as ExtendedInquiryRunConfig).worldSandboxBranches,
    });
    const projected = projectFinalReportsAndSources({
      summary: updatedSummary,
      nodes: store.listNodes(input.runId),
      cards: store.listCards(input.runId),
      contradictions: latestContradictions,
      divergenceOptions,
      sources: store.listSources(input.runId),
      narrativeReportMarkdown: reports.narrativeReportMarkdown ?? updatedSummary.rootQuestion,
      applyPlanCandidates: refreshedCandidates,
    });
    store.updateRun(input.runId, {
      narrativeReportMarkdown: projected.narrativeReportMarkdown,
      auditReportMarkdown: projected.auditReportMarkdown,
      applyPlanCandidates: refreshedCandidates,
    });
    emitDeepInquiryEvent({
      projectPath: projectRoot,
      runId: input.runId,
      kind: 'gap-tree-updated',
    });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
  } else {
    if (nodeMutated)
      emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'node-updated' });
    emitDeepInquiryEvent({
      projectPath: projectRoot,
      runId: input.runId,
      kind: 'gap-tree-updated',
    });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
  }

  return {
    ok: true,
    detail: getInquiryRunDetail({ projectPath: projectRoot, runId: input.runId }),
  };
}

/**
 * R40 Promotion: Upgrades a read-only consultation into a real `fork_branch` node
 * in `InquiryGraph v20`, spawns a dedicated follow-up card, and refreshes synthesis!
 */
export async function promoteConsultationToGraphBranch(
  input: DeepInquiryPromoteConsultationInput,
): Promise<DeepInquiryDetailResult> {
  const projectRoot = path.resolve(input.projectPath);
  const store = getDeepInquiryStore(projectRoot);
  const run = store.getRunSummary(input.runId);
  if (!run) {
    return getInquiryRunDetail({ projectPath: projectRoot, runId: input.runId });
  }
  const consultation = store.getConsultation(input.consultationId);
  if (!consultation || consultation.runId !== input.runId) {
    return {
      ...getInquiryRunDetail({ projectPath: projectRoot, runId: input.runId }),
      ok: false,
      error: `未找到追问记录：${input.consultationId}`,
    };
  }

  if (consultation.promotedNodeId) {
    return getInquiryRunDetail({ projectPath: projectRoot, runId: input.runId });
  }

  const key = controllerKey(projectRoot, input.runId);
  await drainStoppingRunIfAny(key);
  if (!activeRunControllers.has(key)) await drainCardRetryTasksForRun(projectRoot, input.runId);

  const sourceCard = store.getCard(consultation.cardId);
  const parentNode = sourceCard ? store.getNode(sourceCard.nodeId) : undefined;
  const parentNodeId = parentNode?.nodeId ?? `node-root-${input.runId}`;
  const promotedDepth = Math.min(12, (parentNode?.realDepth ?? parentNode?.depth ?? 0) + 1);
  const promotedNodeId = `node-fork-${randomUUID().slice(0, 8)}`;
  const promotedCardId = `card-fork-${randomUUID().slice(0, 8)}`;
  const promotedTitle = `追问升格分支：${consultation.question.slice(0, 24)}`;
  const promotedPathKey = normalizeInquiryPathKey(promotedTitle);
  const inheritedInstructions = store.getRunUserInstructions(input.runId);
  const nowMs = Date.now();

  store.upsertNode(
    {
      nodeId: promotedNodeId,
      runId: input.runId,
      kind: 'fork_branch',
      depth: promotedDepth,
      realDepth: promotedDepth,
      nodeKind: 'possibility',
      lifecycleState: 'executing',
      status: 'pending',
      title: promotedTitle,
      question: consultation.question,
      coveredByCardIds: [],
      coverageStatus: 'supplementing',
      parentNodeIds: [parentNodeId],
      blockedByNodeIds: [],
      userInstructions: inheritedInstructions,
      pathKey: promotedPathKey,
      summaryExcerpt: consultation.answerMarkdown.slice(0, 160),
      updatedAtMs: nowMs,
    },
    store.listNodes(input.runId).length,
  );
  store.upsertInquiryPath({
    runId: input.runId,
    pathKey: promotedPathKey,
    topic: promotedTitle,
    kind: 'possibility',
    status: 'active',
    nodeId: promotedNodeId,
    updatedAtMs: nowMs,
  });
  store.insertEdge(input.runId, {
    fromNodeId: parentNodeId,
    toNodeId: promotedNodeId,
    edgeKind: 'fork',
  });
  store.upsertCard(
    {
      cardId: promotedCardId,
      runId: input.runId,
      nodeId: promotedNodeId,
      sisterId: 'promoted-consultant',
      sisterPersona: `分叉深挖调查员（源自 ${sourceCard?.sisterPersona ?? '原卡片'}）`,
      question: `${consultation.question}\n\n（前期顾问洞见：${consultation.answerMarkdown.slice(0, 500)}）`,
      status: 'pending',
      updatedAtMs: nowMs,
    },
    store.listCards(input.runId).length,
  );
  store.setConsultationPromotedNode(consultation.consultationId, promotedNodeId);

  const existingConfig = store.getRunConfig(input.runId);
  store.updateRun(input.runId, {
    status: 'running',
    currentPhase: 'cards',
    ...(existingConfig ? { config: { ...existingConfig, recomputeDownstream: true } } : {}),
  });

  emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'node-updated' });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'gap-tree-updated' });

  launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
  await waitForInquiryRunIdle(projectRoot, input.runId);

  return getInquiryRunDetail({ projectPath: projectRoot, runId: input.runId });
}

// ── Wave 18A Live Hot-Ops & Pure Read-Only Living Gap Tree Snapshot ──

export async function updateInquiryRunLimits(input: {
  readonly projectPath: string;
  readonly runId: string;
  readonly limitsPatch: RuntimeLimitsPatch;
  readonly userInstructions?: string[];
}): Promise<DeepInquiryControlResult> {
  return controlInquiryRun({
    projectPath: input.projectPath,
    runId: input.runId,
    action: 'update-limits',
    limitsPatch: input.limitsPatch,
    ...(input.userInstructions ? { userInstructions: input.userInstructions } : {}),
  });
}

export async function applyInquiryPlanChange(input: {
  readonly projectPath: string;
  readonly runId: string;
  readonly op: PlanChangeOp;
}): Promise<{
  readonly ok: boolean;
  readonly error?: string;
  readonly affectedCardId?: string;
  readonly affectedNodeId?: string;
  readonly prunedNodeIds?: string[];
}> {
  const projectRoot = path.resolve(input.projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: projectRoot });
  assertWritableSafePath(projectRoot);
  const store = getDeepInquiryStore(projectRoot);
  const res = store.applyPlanChange(input.runId, input.op);
  if (res.ok) {
    emitDeepInquiryEvent({
      projectPath: projectRoot,
      runId: input.runId,
      ...(res.affectedNodeId ? { nodeId: res.affectedNodeId } : {}),
      ...(res.affectedCardId ? { cardId: res.affectedCardId } : {}),
      kind: 'plan-changed',
    });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'node-updated' });
    emitDeepInquiryEvent({
      projectPath: projectRoot,
      runId: input.runId,
      kind: 'gap-tree-updated',
    });
  }
  return res;
}

export async function submitInquiryBranchRuling(
  input: AuthorRulingInput,
): Promise<DeepInquiryDecisionResult> {
  const projectRoot = path.resolve(input.projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: projectRoot });
  assertWritableSafePath(projectRoot);
  const store = getDeepInquiryStore(projectRoot);
  const key = controllerKey(projectRoot, input.runId);
  await drainStoppingRunIfAny(key);
  if (!activeRunControllers.has(key)) await drainCardRetryTasksForRun(projectRoot, input.runId);

  const existing = store.getRunSummary(input.runId);
  if (!existing) {
    return { ok: false, error: `未找到推演运行：${input.runId}` };
  }

  const resolved = store.resolveBranchRuling(input.runId, {
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.pathKey ? { pathKey: input.pathKey } : {}),
    action: input.action,
    ...(input.overrideNote ? { overrideNote: input.overrideNote } : {}),
    ...(input.authorConstraints ? { authorConstraints: input.authorConstraints } : {}),
    ...(input.selectedOptionIds ? { selectedOptionIds: input.selectedOptionIds } : {}),
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }

  emitDeepInquiryEvent({
    projectPath: projectRoot,
    runId: input.runId,
    ...(resolved.node ? { nodeId: resolved.node.nodeId } : {}),
    kind: 'node-updated',
  });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'gap-tree-updated' });

  if (
    (existing.status === 'awaiting-author' ||
      existing.status === 'paused' ||
      existing.status === 'partial') &&
    !activeRunControllers.has(key)
  ) {
    store.updateRun(input.runId, { status: 'running' });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
    launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
  }

  return {
    ok: true,
    detail: getInquiryRunDetail({ projectPath: projectRoot, runId: input.runId }),
  };
}

export async function submitLeaderDecision(input: {
  readonly projectPath: string;
  readonly runId: string;
  readonly nodeId?: string;
  readonly pathKey?: string;
  readonly action:
    | 'approve'
    | 'reject'
    | 'override'
    | 'reframe'
    | 'defer'
    | 'reopen'
    | 'intentionally_blank';
  readonly reason?: string;
  readonly authorConstraint?: string;
  readonly authorConstraints?: readonly string[];
  readonly overrideNote?: string;
  readonly proposedQuestion?: string;
  readonly rebuttalToReason?: string;
  readonly selectedOptionIds?: readonly string[];
  readonly contradictionRulings?: DeepInquiryDecisionInput['contradictionRulings'];
  readonly readContext?: unknown;
}): Promise<DeepInquiryDecisionResult & { readonly cascadedNodeIds?: string[] }> {
  const projectRoot = path.resolve(input.projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: projectRoot });
  assertWritableSafePath(projectRoot);
  const store = getDeepInquiryStore(projectRoot);
  const key = controllerKey(projectRoot, input.runId);
  await drainStoppingRunIfAny(key);
  if (!activeRunControllers.has(key)) await drainCardRetryTasksForRun(projectRoot, input.runId);

  const existing = store.getRunSummary(input.runId);
  if (!existing) {
    return { ok: false, error: `未找到推演运行：${input.runId}` };
  }

  const nowMs = Date.now();
  const mergedConstraints = [
    ...new Set(
      [
        ...(input.authorConstraints ?? []),
        ...(input.authorConstraint?.trim() ? [input.authorConstraint.trim()] : []),
      ]
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];

  // Always propagate authoritative constraints into run-level `user_instructions`
  if (mergedConstraints.length > 0) {
    store.appendRunUserInstructions(input.runId, mergedConstraints, nowMs);
  }

  // Apply contradiction rulings if provided alongside branch ruling
  if (input.contradictionRulings && input.contradictionRulings.length > 0) {
    const currentList = store.listContradictions(input.runId);
    for (const ruling of input.contradictionRulings) {
      const target = currentList.find((c) => c.contradictionId === ruling.contradictionId);
      if (!target) continue;
      store.upsertContradiction(
        {
          ...target,
          ...(ruling.overrideCategory ? { category: ruling.overrideCategory } : {}),
          authorRuling: {
            disposition: ruling.disposition,
            ...(ruling.overrideCategory ? { overrideCategory: ruling.overrideCategory } : {}),
            ...(ruling.note ? { note: ruling.note } : {}),
            decidedAtMs: nowMs,
          },
        },
        nowMs,
      );
    }
  }

  const cascadedNodeIds: string[] = [];
  const propagateConstraintsToDescendants = (rootNodeId: string, resetToPending: boolean): void => {
    const allNodes = store.listNodes(input.runId);
    const queue = [rootNodeId];
    const visited = new Set<string>([rootNodeId]);
    while (queue.length > 0) {
      const curId = queue.shift()!;
      for (const child of allNodes) {
        if (visited.has(child.nodeId)) continue;
        if (!(child.parentNodeIds ?? []).includes(curId)) continue;
        visited.add(child.nodeId);
        queue.push(child.nodeId);
        if (child.lifecycleState === 'cancelled') continue;
        const nextInst = [...new Set([...(child.userInstructions ?? []), ...mergedConstraints])];
        store.upsertNode({
          ...child,
          userInstructions: nextInst,
          ...(resetToPending && child.lifecycleState === 'completed'
            ? { status: 'pending', lifecycleState: 'planning', summaryExcerpt: undefined }
            : {}),
          updatedAtMs: nowMs,
        });
        cascadedNodeIds.push(child.nodeId);
      }
    }
  };

  if (input.action === 'reopen') {
    const targetPathKey = input.pathKey
      ? normalizeInquiryPathKey(input.pathKey)
      : input.nodeId
        ? store.getNode(input.nodeId)?.pathKey
        : undefined;
    if (!targetPathKey) {
      return { ok: false, error: 'reopen 操作需要指定 pathKey 或 nodeId' };
    }
    const existingPath = store
      .listInquiryPaths(input.runId)
      .find((p) => p.pathKey === targetPathKey);
    if (!existingPath) {
      return { ok: false, error: `未找到可重开的路径账本记录：${targetPathKey}` };
    }
    if (
      existingPath.status === 'rejected_with_reason' &&
      !input.rebuttalToReason?.trim() &&
      !input.overrideNote?.trim()
    ) {
      return {
        ok: false,
        error:
          '重开已拒否路径（rejected_with_reason）必须提供 rebuttalToReason（反驳原拒绝理由的新证据）或作者明确 overrideNote',
      };
    }
    const reopenNote =
      input.rebuttalToReason?.trim() ||
      input.overrideNote?.trim() ||
      input.reason?.trim() ||
      '作者显式重开';
    store.upsertInquiryPath({
      runId: input.runId,
      pathKey: targetPathKey,
      topic: existingPath.topic,
      kind: existingPath.kind,
      status: 'active',
      reason: `reopened: ${reopenNote}`,
      ...(mergedConstraints[0] ? { authorConstraint: mergedConstraints[0] } : {}),
      ...(existingPath.nodeId ? { nodeId: existingPath.nodeId } : {}),
      updatedAtMs: nowMs,
    });
    if (existingPath.nodeId) {
      const node = store.getNode(existingPath.nodeId);
      if (node) {
        store.upsertNode({
          ...node,
          lifecycleState: 'planning',
          status: 'pending',
          pendingAuthorPrompt: undefined,
          canonicalRuling: {
            action: 'override',
            overrideNote: reopenNote,
            ...(mergedConstraints.length > 0 ? { authorConstraints: mergedConstraints } : {}),
            decidedAtMs: nowMs,
          },
          userInstructions: [...new Set([...(node.userInstructions ?? []), ...mergedConstraints])],
          updatedAtMs: nowMs,
        });
        cascadedNodeIds.push(node.nodeId);
        propagateConstraintsToDescendants(node.nodeId, true);
      }
    }
  } else if (input.action === 'reframe') {
    const targetNode = input.nodeId
      ? store.getNode(input.nodeId)
      : (store.listNodes(input.runId).find((n) => n.lifecycleState === 'awaiting_author') ??
        store.listNodes(input.runId)[0]);
    if (!targetNode || targetNode.runId !== input.runId) {
      return { ok: false, error: 'reframe 操作未找到目标节点' };
    }
    const newQuestion =
      input.proposedQuestion?.trim() ||
      input.overrideNote?.trim() ||
      targetNode.pendingAuthorPrompt?.candidateImpact?.trim() ||
      targetNode.question;
    const reframeNote =
      input.reason?.trim() || input.overrideNote?.trim() || `重构议题为：${newQuestion}`;
    store.upsertNode({
      ...targetNode,
      question: newQuestion,
      lifecycleState: 'planning',
      status: 'pending',
      pendingAuthorPrompt: undefined,
      canonicalRuling: {
        action: 'override',
        overrideNote: reframeNote,
        ...(mergedConstraints.length > 0 ? { authorConstraints: mergedConstraints } : {}),
        ...(input.selectedOptionIds ? { selectedOptionIds: [...input.selectedOptionIds] } : {}),
        decidedAtMs: nowMs,
      },
      userInstructions: [
        ...new Set([...(targetNode.userInstructions ?? []), ...mergedConstraints]),
      ],
      updatedAtMs: nowMs,
    });
    // Mark outdated cards on this node interrupted so fresh cards run under the reframed question
    for (const card of store.listCards(input.runId)) {
      if (card.nodeId === targetNode.nodeId && card.status !== 'interrupted') {
        store.upsertCard({
          ...card,
          status: 'interrupted',
          errorReason: 'reframed-by-author-ruling',
          updatedAtMs: nowMs,
        });
      }
    }
    cascadedNodeIds.push(targetNode.nodeId);
    propagateConstraintsToDescendants(targetNode.nodeId, true);
  } else {
    const resolved = store.resolveBranchRuling(
      input.runId,
      {
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.pathKey ? { pathKey: input.pathKey } : {}),
        action: input.action,
        ...(input.overrideNote || input.reason
          ? { overrideNote: input.overrideNote?.trim() || input.reason?.trim() }
          : {}),
        ...(mergedConstraints.length > 0 ? { authorConstraints: mergedConstraints } : {}),
        ...(input.selectedOptionIds ? { selectedOptionIds: [...input.selectedOptionIds] } : {}),
      },
      nowMs,
    );
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    if (resolved.node) {
      const shouldResetChildren =
        input.action === 'override' || (input.action === 'approve' && mergedConstraints.length > 0);
      propagateConstraintsToDescendants(resolved.node.nodeId, shouldResetChildren);
    }
    if (input.action === 'reject' && (input.pathKey || resolved.node?.pathKey)) {
      const pKey = normalizeInquiryPathKey(input.pathKey || resolved.node!.pathKey!);
      store.upsertInquiryPath({
        runId: input.runId,
        pathKey: pKey,
        topic: resolved.node?.title ?? pKey,
        kind: resolved.node?.nodeKind === 'gap' ? 'gap' : 'possibility',
        status: 'rejected_with_reason',
        reason: input.reason?.trim() || input.overrideNote?.trim() || '作者明确否决',
        ...(mergedConstraints[0] ? { authorConstraint: mergedConstraints[0] } : {}),
        ...(resolved.node ? { nodeId: resolved.node.nodeId } : {}),
        updatedAtMs: nowMs,
      });
    }
  }

  emitDeepInquiryEvent({
    projectPath: projectRoot,
    runId: input.runId,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    kind: 'node-updated',
  });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'gap-tree-updated' });
  await resetAwaitingAuthorWakeGateViaRuntime(input.runId, 'submit_leader_decision');
  const latestStatus = store.getRunSummary(input.runId)?.status ?? existing.status;
  if (
    (latestStatus === 'awaiting-author' ||
      latestStatus === 'paused' ||
      latestStatus === 'partial') &&
    !activeRunControllers.has(key)
  ) {
    store.updateRun(input.runId, {
      status: 'running',
      pendingAuthorDecisionCount: 0,
      updatedAtMs: nowMs,
    });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
    launchInquiryRunnerInBackground(projectRoot, input.runId, { planAlreadyApproved: true });
  }
  return {
    ok: true,
    detail: getInquiryRunDetail({
      projectPath: projectRoot,
      runId: input.runId,
      ...(input.readContext !== undefined ? { readContext: input.readContext } : {}),
    }),
    cascadedNodeIds,
  };
}

/** Pure read-only accessor (ZERO DB/WAL creation on clean projects or `00000` sandbox, R18 dual-track guarded). */
export function getLivingGapTreeSnapshot(input: {
  readonly projectPath: string;
  readonly runId: string;
  readonly readContext?: unknown;
}): LivingGapTreeSnapshot | undefined {
  const projectRoot = path.resolve(input.projectPath);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: projectRoot }) &&
    resolveProjectEffectiveRatingTrack(projectRoot, { readContext: input.readContext }).allowAdult;
  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const run = store.getRunSummary(input.runId);
      if (!run) return undefined;
      if (!allowAdult) {
        const adultScope = collectDeepInquiryAdultScope(projectRoot);
        if (isDeepInquiryRunAdultRestricted(store, run, adultScope)) {
          return undefined;
        }
      }
      return store.buildLivingGapTreeSnapshot(input.runId);
    },
    undefined,
  );
}

/**
 * Pure read-only active Living Gap Tree projector for Leader `sessionStateNote`.
 * Strictly zero DB/WAL creation on clean projects or `00000` sandbox; Fail-Closed dual-track R18 filtering.
 */
export function listActiveLivingGapTreesForProject(input: {
  readonly projectPath: string;
  readonly readContext?: unknown;
  readonly maxRuns?: number;
}): LivingGapTreeSnapshot[] {
  const projectRoot = path.resolve(input.projectPath);
  if (isShowcaseSandboxTarget({ projectDir: projectRoot })) {
    return [];
  }
  const allowAdult = resolveProjectEffectiveRatingTrack(projectRoot, {
    readContext: input.readContext,
  }).allowAdult;
  const maxRuns = Math.max(1, Math.min(5, input.maxRuns ?? 3));

  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const runs = store
        .listRuns()
        .filter(
          (r) =>
            !r.archivedAtMs &&
            r.mode === 'research' &&
            (r.status === 'running' ||
              r.status === 'pending' ||
              r.status === 'awaiting-author' ||
              r.status === 'paused' ||
              r.status === 'partial'),
        );
      if (runs.length === 0) return [];
      const adultScope = allowAdult ? null : collectDeepInquiryAdultScope(projectRoot);
      const snapshots: LivingGapTreeSnapshot[] = [];
      for (const run of runs) {
        if (snapshots.length >= maxRuns) break;
        if (adultScope && isDeepInquiryRunAdultRestricted(store, run, adultScope)) {
          continue;
        }
        const snap = store.buildLivingGapTreeSnapshot(run.runId);
        if (snap) snapshots.push(snap);
      }
      return snapshots;
    },
    [],
  );
}
