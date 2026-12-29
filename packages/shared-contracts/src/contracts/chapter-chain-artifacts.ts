import type { z } from 'zod';
import { z as zValue } from 'zod';
import {
  nativeReadContextSchema,
  readContextSelectionSchema,
  type NativeReadContext,
} from './read-context';
import { sourceRefSchema } from './source-lifecycle';
import { readEvidenceBudgetSchema } from './read-evidence';
import { sceneGraphSchema } from './creativeFields/sceneGraph';
import { promiseRegistrySchema } from './creativeFields/promiseRegistry';
import { episodeOutlinesSchema } from './creativeFields/outlineV2SchemaAndHelpers';
import {
  infoReleaseMapSchema,
  manipulationDirectiveSchema,
  emotionPointSchema,
  emotionCurveSchema,
} from './creativeFields/curvesAndInfoRelease';
import type { EmotionPoint, EmotionCurve } from './creativeFields/curvesAndInfoRelease';
import {
  type SettingPrefixInput,
  type SettingPrefixOptions,
  type PinnedPrefixItem,
} from './setting-prefix';
import type { NarrativePov } from './read-context';
import { isSceneInEpisode } from './scene-graph-analytics';
import { compileSettingContext } from './setting-assembly';
import { estimateSettingsSegments } from './compile-report';
import { chapterBriefSchema } from './chapter-brief';
import type { ChapterBrief } from './chapter-brief';
import { briefEmotionTargetSchema } from './chapter-brief';
import type { BriefEmotionTarget } from './chapter-brief';
import type { RevisionGuardArtifact } from './revision-guard';
import type { ResearchSuspension } from './research-brief';
import {
  storyDecisionDraftSchema,
  storyDecisionSchema,
  type StoryDecisionDraft,
} from './story-decision';
import type { StoryDecision } from './story-decision';
import { revisionIntentSchema } from './revision-intent';
import type { NovelStorySyncPayload } from './novel-orchestration';
import type { FieldPatchEntry } from './project-patch';
import { collectRelevantDecisions } from './story-decision';
import { FINDING_BASIS_VALUES, isAuthenticityFindingLocator } from './chapter-integration';

const chapterPromiseFields = {
  captureId: zValue.string().min(1),
  projection: zValue.record(zValue.string(), zValue.unknown()),
  gaps: zValue.array(zValue.string()),
};
const chapterPromiseInputSchema = zValue.discriminatedUnion('status', [
  zValue.object({ status: zValue.literal('unavailable'), reason: zValue.string().min(1) }),
  zValue.object({ status: zValue.literal('textual'), ...chapterPromiseFields }),
  zValue.object({
    status: zValue.literal('as-of-t'),
    actualTimeSelection: zValue.enum(['qualified', 'partial']),
    ...chapterPromiseFields,
  }),
]);
/** Bounded query_promise result delivered under this run's exact read context.
 * A qualified time selection certifies the cut, never semantic completeness,
 * native acceptance or write authority. Keep the producer's gaps and history. */
export interface ChapterActualInputs {
  version: 1;
  contextSha256: string;
  promise: z.infer<typeof chapterPromiseInputSchema>;
}
const promiseScopeSchema = zValue.object({
  version: nativeReadContextSchema.shape.version,
  workId: nativeReadContextSchema.shape.workId,
  contextSha256: nativeReadContextSchema.shape.contextSha256,
  h: nativeReadContextSchema.shape.h,
  t: nativeReadContextSchema.shape.t,
  pov: nativeReadContextSchema.shape.pov,
  target: nativeReadContextSchema.shape.target,
});
const promiseProjectionFields = {
  ok: zValue.literal(true),
  projection: zValue.literal('actual-progress'),
  availability: zValue.literal('available'),
  captureId: zValue.string().min(1),
  scope: promiseScopeSchema,
  entries: zValue.array(zValue.record(zValue.string(), zValue.unknown())),
  basisRefs: zValue.array(sourceRefSchema),
  latestAttempt: zValue.object({
    status: zValue.enum(['missing', 'unrun', 'failed', 'partial', 'cancelled', 'complete']),
    operationId: zValue.string().optional(),
  }),
  budget: readEvidenceBudgetSchema,
  gaps: zValue.array(zValue.string()),
  omittedEligible: zValue.number().int().nonnegative(),
};
const chapterPromiseProjectionSchema = zValue.discriminatedUnion('temporalMode', [
  zValue.object({
    ...promiseProjectionFields,
    temporalMode: zValue.literal('textual'),
    actualTimeSelection: zValue.literal('unverified'),
  }),
  zValue.object({
    ...promiseProjectionFields,
    temporalMode: zValue.literal('as-of-t'),
    actualTimeSelection: zValue.enum(['qualified', 'partial']),
  }),
]);

/** Shared by fresh dispatch and restored actual artifacts. JSON equality is over
 * the same schema projection on both sides, including the full H/T/POV and
 * registered-domain source revision. No number conversion or scope narrowing. */
export function readChapterPromiseProgress(
  raw: unknown,
  context: NativeReadContext,
): Exclude<ChapterActualInputs['promise'], { status: 'unavailable' }> {
  const projection = chapterPromiseProjectionSchema.parse(raw);
  if (JSON.stringify(projection.scope) !== JSON.stringify(promiseScopeSchema.parse(context)))
    throw new Error('chapter-promise-scope-mismatch');
  if ((projection.temporalMode === 'as-of-t') !== (context.t.kind === 'actual-ordinal-bound'))
    throw new Error('chapter-promise-time-mode-mismatch');
  const gaps = [
    ...projection.gaps,
    ...(projection.omittedEligible ? ['promise-wire-range-incomplete'] : []),
    ...(projection.actualTimeSelection === 'partial'
      ? ['promise-actual-time-selection-partial']
      : []),
  ];
  const captured = { captureId: projection.captureId, projection, gaps: [...new Set(gaps)] };
  return projection.temporalMode === 'as-of-t'
    ? { status: 'as-of-t', actualTimeSelection: projection.actualTimeSelection, ...captured }
    : { status: 'textual', ...captured };
}

function readChapterPromiseInput(raw: unknown, context: unknown): ChapterActualInputs['promise'] {
  const parsed = chapterPromiseInputSchema.safeParse(raw);
  if (!parsed.success) return { status: 'unavailable', reason: 'chapter-promise-input-invalid' };
  const promise = parsed.data;
  if (promise.status !== 'as-of-t') {
    // Old textual snapshots remain unverified references. They cannot smuggle
    // an actual result through the legacy tag.
    if (promise.status === 'textual' && promise.projection.temporalMode === 'as-of-t')
      return { status: 'unavailable', reason: 'chapter-promise-input-mode-mismatch' };
    return promise;
  }
  try {
    const restored = readChapterPromiseProgress(
      promise.projection,
      nativeReadContextSchema.parse(context),
    );
    if (
      restored.status !== 'as-of-t' ||
      restored.captureId !== promise.captureId ||
      restored.actualTimeSelection !== promise.actualTimeSelection
    )
      return { status: 'unavailable', reason: 'chapter-promise-input-mismatch' };
    return { ...restored, gaps: [...new Set([...restored.gaps, ...promise.gaps])] };
  } catch {
    return { status: 'unavailable', reason: 'chapter-promise-input-scope-unavailable' };
  }
}

/** The same plan/actual distinction reaches Writer, Reader, completeness and route. */
export function chapterReviewContext(artifacts: Readonly<Record<string, unknown>>) {
  const input = artifacts.chapter_actual_inputs as ChapterActualInputs | undefined;
  const context = (
    artifacts.read_context as
      | { context?: { contextSha256?: string; h?: unknown; t?: unknown; pov?: unknown } }
      | undefined
  )?.context;
  const brief = artifacts.chapter_brief_input as { episodeId?: string } | undefined;
  const promise =
    input?.version === 1 && input.contextSha256 === context?.contextSha256
      ? readChapterPromiseInput(input.promise, context)
      : { status: 'unavailable' as const, reason: 'chapter-actual-input-context-unavailable' };
  const gaps =
    promise.status === 'unavailable'
      ? [promise.reason]
      : [
          ...promise.gaps,
          ...(promise.status === 'textual' ? ['promise-actual-time-unverified'] : []),
        ];
  return {
    authorPlan: {
      origin: 'author-plan-reference',
      brief: artifacts.chapter_brief,
      compiledInputs: artifacts.chapter_plan_inputs,
      decisions: Object.fromEntries(
        (['open', 'decided', 'superseded'] as const).map((status) => [
          status,
          collectRelevantDecisions(artifacts.story_decisions as StoryDecision[] | undefined, {
            status,
            ...(brief?.episodeId ? { episodeId: brief.episodeId } : {}),
          }),
        ]),
      ),
    },
    actualInputs: {
      scope: context ? { h: context.h, t: context.t, pov: context.pov } : undefined,
      promise,
    },
    compileReport: artifacts.compile_report,
    gaps: [...new Set(gaps)],
  };
}

// ── Story 4.0 initialArtifacts assembly helpers ──

type SceneGraph = z.infer<typeof sceneGraphSchema>;
type PromiseRegistry = z.infer<typeof promiseRegistrySchema>;
type EpisodeOutline = z.infer<typeof episodeOutlinesSchema>[number];
type InfoReleaseMap = z.infer<typeof infoReleaseMapSchema>;

const commitmentEntrySchema = zValue.object({
  type: zValue.string().min(1),
  content: zValue.string().min(1),
});

/** Reader-Audit `contract` dimension input assembled from creative_brief and world_setting. */
export interface GenreContractArtifact {
  commitments: Array<{ type: string; content: string }>;
  genre_tags: string[];
  world_constitution: string[];
}

/** Subset of ProjectDocument required to assemble chapter-chain initialArtifacts. */
export type ChapterChainProjectInput = SettingPrefixInput & {
  scene_graph?: SceneGraph;
  promise_registry?: PromiseRegistry;
  episode_outlines?: EpisodeOutline[];
  story_decisions?: StoryDecision[];
  info_release_map?: InfoReleaseMap;
  emotion_curve?: EmotionCurve;
  growth_curve?: unknown;
  project_theme?: string;
};

function renderSettingPrefixToString(items: readonly PinnedPrefixItem[]): string {
  if (items.length === 0) return '';
  return items.map((item) => `${item.label}：\n${item.content}`).join('\n\n');
}

/** Assemble deterministic initialArtifacts for `runChapterChain`. */
function collectEpisodeActiveCardIds(
  sceneGraph: SceneGraph,
  episodeOutlines: readonly EpisodeOutline[] | undefined,
  episodeId: string,
  extraActiveCardIds?: readonly string[],
): string[] {
  const ids = new Set<string>();
  const context =
    episodeOutlines && episodeOutlines.length > 0 ? { episodes: episodeOutlines } : undefined;
  for (const node of sceneGraph.nodes) {
    if (!isSceneInEpisode(node, episodeId, context)) continue;
    for (const ref of node.assetRefs ?? []) {
      if (typeof ref === 'string' && ref.trim().length > 0) {
        ids.add(ref.trim());
      }
    }
  }
  const matchedEpisode = episodeOutlines?.find((ep) => ep.id === episodeId);
  if (matchedEpisode) {
    for (const prog of matchedEpisode.character_progressions ?? []) {
      if (typeof prog.characterId === 'string' && prog.characterId.trim().length > 0) {
        ids.add(prog.characterId.trim());
      }
    }
  }
  for (const id of extraActiveCardIds ?? []) {
    if (typeof id === 'string' && id.trim().length > 0) {
      ids.add(id.trim());
    }
  }
  return [...ids];
}

export function assembleChapterChainArtifacts(
  project: ChapterChainProjectInput,
  episodeId: string,
  chapterBrief?: ChapterBrief,
  settingOptions?: SettingPrefixOptions,
): Record<string, unknown> {
  const sceneResult = sceneGraphSchema.safeParse(project.scene_graph ?? {});
  const sceneGraph: SceneGraph = sceneResult.success
    ? sceneResult.data
    : sceneGraphSchema.parse({});

  const registryResult = promiseRegistrySchema.safeParse(
    project.promise_registry ?? { promises: [], beats: [], version: 0 },
  );
  const promiseRegistry: PromiseRegistry = registryResult.success
    ? registryResult.data
    : promiseRegistrySchema.parse({ promises: [], beats: [], version: 0 });

  const infoReleaseResult = infoReleaseMapSchema.safeParse(
    project.info_release_map ?? { entries: [], version: 0 },
  );
  const infoReleaseMap: InfoReleaseMap = infoReleaseResult.success
    ? infoReleaseResult.data
    : infoReleaseMapSchema.parse({ entries: [], version: 0 });

  const emotionCurveResult = emotionCurveSchema.safeParse(
    project.emotion_curve ?? { unit: 'scene' },
  );
  const emotionCurve: EmotionCurve = emotionCurveResult.success
    ? emotionCurveResult.data
    : emotionCurveSchema.parse({ unit: 'scene' });

  const briefRaw = project.creative_brief;
  const worldRaw = project.world_setting;
  const genreContract: GenreContractArtifact = {
    commitments: Array.isArray(briefRaw?.commitments)
      ? briefRaw.commitments.flatMap((c) => {
          const parsed = commitmentEntrySchema.safeParse(c);
          return parsed.success ? [parsed.data] : [];
        })
      : [],
    genre_tags: Array.isArray(briefRaw?.genre_tags)
      ? briefRaw.genre_tags.flatMap((t) => {
          const parsed = zValue.string().min(1).safeParse(t);
          return parsed.success ? [parsed.data] : [];
        })
      : [],
    world_constitution: Array.isArray(worldRaw?.world_constitution)
      ? worldRaw.world_constitution.flatMap((r) => {
          const parsed = zValue.string().safeParse(r);
          return parsed.success ? [parsed.data] : [];
        })
      : [],
  };

  const storyDecisions: StoryDecision[] = (project.story_decisions ?? []).flatMap((d) => {
    const parsed = storyDecisionSchema.safeParse(d);
    return parsed.success ? [parsed.data] : [];
  });

  const activeCardIds = collectEpisodeActiveCardIds(
    sceneGraph,
    project.episode_outlines,
    episodeId,
    settingOptions?.activeCardIds,
  );
  const resolvedSettingOptions: SettingPrefixOptions = {
    pov: settingOptions?.pov ?? 'reader',
    ...(activeCardIds.length > 0 ? { activeCardIds } : {}),
    ...(settingOptions?.allowAdult !== undefined ? { allowAdult: settingOptions.allowAdult } : {}),
    ...(settingOptions?.cardSchema !== undefined ? { cardSchema: settingOptions.cardSchema } : {}),
  };
  const { stablePrefix: prefixItems } = compileSettingContext(
    project,
    undefined,
    undefined,
    resolvedSettingOptions,
  );
  const settingsContext = renderSettingPrefixToString(prefixItems);
  const settingsContextReport = estimateSettingsSegments(prefixItems);

  const artifacts: Record<string, unknown> = {
    scene_graph: sceneGraph,
    settings_context: settingsContext,
    chapter_brief_input: { episodeId, brief: chapterBrief ?? {} },
    promise_registry: promiseRegistry,
    info_release_map: infoReleaseMap,
    emotion_curve: emotionCurve,
    story_decisions: storyDecisions,
    genreContract,
    settings_context_report: settingsContextReport,
  };

  if (project.episode_outlines) {
    artifacts.episode_outlines = project.episode_outlines;
  }

  return artifacts;
}

export const CHAPTER_CHECKPOINT_PROFILES = [
  'autonomous',
  'final_review',
  'brief_and_final',
] as const;
export type ChapterCheckpointProfile = (typeof CHAPTER_CHECKPOINT_PROFILES)[number];
export const chapterCheckpointProfileSchema = zValue.enum(CHAPTER_CHECKPOINT_PROFILES);

export type FiveSignalAuditKey = 'goal' | 'polarity' | 'infoGap' | 'staging' | 'voice';
export type FiveSignalAuditStatus = 'pass' | 'elevated' | 'drifted' | 'na';

export type SceneCraftFindingSummary = {
  sceneId?: string;
  dimension: string;
  severity: 'info' | 'warn' | 'block';
  summary: string;
  quote?: string;
  suggestion?: string;
};

export type FiveSignalAuditSummary = {
  fiveSignals: Record<FiveSignalAuditKey, FiveSignalAuditStatus>;
  classification?: string;
  recommendedAction?: string;
  organicElevationHighlights: string[];
  executionDriftBlockers: string[];
  sceneCraftFindings: SceneCraftFindingSummary[];
};

export type NeedsVerificationItemSummary = {
  id?: string;
  claim: string;
  reason?: string;
  severity?: string;
  quote?: string;
};

export interface ChainNodeArtifactFindingRow {
  label: string;
  severity: string;
  quote: string;
  note: string;
}

export type ChainNodeArtifactSummary =
  | { kind: 'brief-card'; brief: Record<string, unknown> }
  | { kind: 'items'; label: string; items: string[]; total: number }
  | {
      kind: 'findings';
      verdict?: string;
      summary: string;
      findings: ChainNodeArtifactFindingRow[];
      total: number;
      fiveSignalAudit?: FiveSignalAuditSummary;
      needsVerificationCount?: number;
      needsVerification?: NeedsVerificationItemSummary[];
    }
  | {
      kind: 'route-decision';
      decision: string;
      reason: string;
      fiveSignalAudit?: FiveSignalAuditSummary;
      needsVerificationCount?: number;
      needsVerification?: NeedsVerificationItemSummary[];
    }
  | { kind: 'line'; line: string };

const FIVE_SIGNAL_STATUS_SET: ReadonlySet<string> = new Set(['pass', 'elevated', 'drifted', 'na']);
const FIVE_SIGNAL_TEXT_CAP = 200;
const FIVE_SIGNAL_LIST_CAP = 20;
const FIVE_SIGNAL_FINDINGS_CAP = 50;

function trimCapped(raw: unknown, cap = FIVE_SIGNAL_TEXT_CAP): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed.length > cap ? `${trimmed.slice(0, cap)}…` : trimmed;
}

function toSignalStatus(raw: unknown): FiveSignalAuditStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return FIVE_SIGNAL_STATUS_SET.has(s) ? (s as FiveSignalAuditStatus) : 'na';
}

function collectCappedStrings(raw: unknown, maxItems = FIVE_SIGNAL_LIST_CAP): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    const text = trimCapped(item);
    if (text) out.push(text);
  }
  return out;
}

/** Defensively projects `screenwriting_prose_audit` (wrapped result or bare PlanVsDraftAuditVerdict) into FiveSignalAuditSummary. */
export function projectFiveSignalAuditSummary(raw: unknown): FiveSignalAuditSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const top = raw as Record<string, unknown>;
  const verdict =
    top.verdict && typeof top.verdict === 'object' && !Array.isArray(top.verdict)
      ? (top.verdict as Record<string, unknown>)
      : top;
  const sig =
    verdict.fiveSignals &&
    typeof verdict.fiveSignals === 'object' &&
    !Array.isArray(verdict.fiveSignals)
      ? (verdict.fiveSignals as Record<string, unknown>)
      : undefined;
  if (!sig) return undefined;
  const fiveSignals: Record<FiveSignalAuditKey, FiveSignalAuditStatus> = {
    goal: toSignalStatus(sig.goalAndObstacleHonor ?? sig.goal),
    polarity: toSignalStatus(sig.polarityTurnDelivered ?? sig.polarity),
    infoGap: toSignalStatus(sig.infoGapAndIronyIntact ?? sig.infoGap),
    staging: toSignalStatus(sig.stagingAndBlockingGrounded ?? sig.staging),
    voice: toSignalStatus(sig.voiceAndProseCalibrationMatch ?? sig.voice),
  };
  const classification = trimCapped(verdict.classification, 64) || undefined;
  const recommendedAction = trimCapped(verdict.recommendedAction, 64) || undefined;
  const sceneCraftFindings: SceneCraftFindingSummary[] = [];
  if (Array.isArray(verdict.sceneCraftFindings)) {
    for (const entry of verdict.sceneCraftFindings) {
      if (sceneCraftFindings.length >= FIVE_SIGNAL_FINDINGS_CAP) break;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const dimension = trimCapped(rec.dimension, 64);
      const explicitSummary = trimCapped(rec.summary);
      const evidence = trimCapped(rec.evidence);
      const suggestion = trimCapped(rec.suggestion) || trimCapped(rec.recommendation) || undefined;
      const summary = explicitSummary || evidence || suggestion || '';
      if (!dimension || !summary) continue;
      const sevRaw = typeof rec.severity === 'string' ? rec.severity.trim().toLowerCase() : '';
      const classRaw =
        typeof rec.classification === 'string' ? rec.classification.trim().toLowerCase() : '';
      const severity: 'info' | 'warn' | 'block' =
        sevRaw === 'error' || sevRaw === 'block'
          ? 'block'
          : sevRaw === 'warning' || sevRaw === 'warn'
            ? 'warn'
            : sevRaw === 'info' || classRaw === 'organic_elevation'
              ? 'info'
              : 'warn';
      const sceneId = trimCapped(rec.sceneId, 80) || undefined;
      const quote = trimCapped(rec.quote) || trimCapped(rec.excerpt) || undefined;
      sceneCraftFindings.push({
        ...(sceneId ? { sceneId } : {}),
        dimension,
        severity,
        summary,
        ...(quote ? { quote } : {}),
        ...(suggestion ? { suggestion } : {}),
      });
    }
  }
  return {
    fiveSignals,
    ...(classification ? { classification } : {}),
    ...(recommendedAction ? { recommendedAction } : {}),
    organicElevationHighlights: collectCappedStrings(verdict.organicElevationHighlights),
    executionDriftBlockers: collectCappedStrings(verdict.executionDriftBlockers),
    sceneCraftFindings,
  };
}

/** Projects authenticity `needs-verification` findings (or direct route list) into bounded summaries. */
export function projectNeedsVerificationSummaries(
  reviewLatest: unknown,
  routeRec?: Record<string, unknown>,
  fallbackList?: unknown,
): { count: number; items: NeedsVerificationItemSummary[] } | undefined {
  const review =
    reviewLatest && typeof reviewLatest === 'object' && !Array.isArray(reviewLatest)
      ? (reviewLatest as Record<string, unknown>)
      : undefined;
  const items: NeedsVerificationItemSummary[] = [];
  let total = 0;
  if (review && Array.isArray(review.dimensions)) {
    for (const dim of review.dimensions) {
      if (!dim || typeof dim !== 'object' || Array.isArray(dim)) continue;
      const d = dim as Record<string, unknown>;
      if (!Array.isArray(d.findings)) continue;
      for (const f of d.findings) {
        if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
        const finding = f as Record<string, unknown>;
        if (finding.severity !== 'info' || finding.flag !== 'needs-verification') continue;
        if (!isAuthenticityFindingLocator(d.name, finding.subClass)) continue;
        const quote = trimCapped(finding.quote);
        if (!quote) continue;
        total += 1;
        if (items.length >= 10) continue;
        const basis = FINDING_BASIS_VALUES.find((v) => v === finding.basis);
        const reason =
          trimCapped(finding.explanation, 80) ||
          trimCapped(finding.subClass, 80) ||
          basis ||
          undefined;
        items.push({ claim: quote, ...(reason ? { reason } : {}), severity: 'info', quote });
      }
    }
    if (total > 0) return { count: total, items };
  }
  const rawList = Array.isArray(routeRec?.needsVerification)
    ? routeRec.needsVerification
    : Array.isArray(fallbackList)
      ? fallbackList
      : undefined;
  if (!rawList || rawList.length === 0) return undefined;
  let validCount = 0;
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const quote = trimCapped(item.quote);
    const claim = trimCapped(item.claim) || quote;
    if (!claim) continue;
    validCount += 1;
    if (items.length >= 10) continue;
    const id = trimCapped(item.id, 80) || undefined;
    const reason = trimCapped(item.reason) || trimCapped(item.explanation) || undefined;
    const severity = trimCapped(item.severity, 32) || undefined;
    items.push({
      ...(id ? { id } : {}),
      claim,
      ...(reason ? { reason } : {}),
      ...(severity ? { severity } : {}),
      ...(quote ? { quote } : {}),
    });
  }
  if (validCount === 0) return undefined;
  const declared =
    typeof routeRec?.needsVerificationTotal === 'number' &&
    Number.isFinite(routeRec.needsVerificationTotal)
      ? routeRec.needsVerificationTotal
      : typeof routeRec?.needsVerificationCount === 'number' &&
          Number.isFinite(routeRec.needsVerificationCount)
        ? routeRec.needsVerificationCount
        : 0;
  return { count: declared > validCount ? declared : validCount, items };
}

/** `closure:run-chapter-chain` IPC request schema. */
export const runChapterChainInputSchema = zValue.object({
  actionId: zValue.string().trim().min(1).max(128),
  projectPath: zValue.string().min(1),
  episodeId: zValue.string().min(1),
  readContext: readContextSelectionSchema.optional(),
  chapterBrief: chapterBriefSchema.optional(),
  sceneIds: zValue.array(zValue.string()).optional(),
  chapterId: zValue.string().optional(),
  postWriteMode: zValue.enum(['full_5axis', 'compact_budgeted']).optional(),
  checkpointProfile: chapterCheckpointProfileSchema.optional(),
  autonomy: zValue.enum(['readonly', 'suggest', 'auto']).default('auto'),
});

/** `closure:resume-chapter-chain` IPC request schema. */
export const resumeChapterChainInputSchema = zValue
  .object({
    projectPath: zValue.string().min(1),
    sessionId: zValue.string().min(1),
    expectedRunId: zValue.string().min(1).optional(),
    chapterId: zValue.string().optional(),
    action: zValue.enum(['continue', 'accept', 'redo', 'abort']),
    feedback: zValue.string().optional(),
    revisionIntent: revisionIntentSchema.optional(),
    revisionScope: zValue.enum(['surgical', 'local_patch', 'whole_chapter_reshape']).optional(),
    guardOverride: zValue.enum(['force-accept']).optional(),
    editedDraft: zValue.string().min(1).optional(),
  })
  .refine((v) => v.guardOverride === undefined || v.action === 'redo', {
    message:
      'guardOverride 仅 action=redo 合法（soft-violation pause 时 guard 已 completedNodes，continue 会跳过）',
    path: ['guardOverride'],
  })
  .refine((v) => v.editedDraft === undefined || v.action === 'accept', {
    message:
      'editedDraft 仅 action=accept 合法（终稿手改全文是接受动作的可选载荷；redo 改稿走 feedback/revisionIntent）',
    path: ['editedDraft'],
  })
  .refine((v) => v.editedDraft === undefined || v.editedDraft.trim().length > 0, {
    message: 'editedDraft 不能为空白串（终稿手改需有实质内容；清空正文请用 abort）',
    path: ['editedDraft'],
  });

/** `closure:compile-revision-intent` IPC request schema. */
export const compileRevisionIntentInputSchema = zValue.object({
  projectPath: zValue.string().min(1),
  sessionId: zValue.string().min(1),
  selectedPassage: zValue.string().min(1),
  userInstruction: zValue.string().min(1),
  chapterContext: zValue.string().optional(),
  auditFindings: zValue.string().optional(),
  selectionFrom: zValue.number().int().min(0),
  selectionTo: zValue.number().int().min(0),
  draftText: zValue.string(),
  anchorContextChars: zValue.number().int().min(1).optional(),
  revisionScope: zValue.enum(['surgical', 'local_patch', 'whole_chapter_reshape']).optional(),
});

/** `closure:re-extract-chapter` IPC request schema. */
export const reExtractChapterInputSchema = zValue.object({
  projectPath: zValue.string().min(1),
  chapterId: zValue.string().min(1),
  autonomy: zValue.enum(['readonly', 'suggest', 'auto']).default('suggest'),
});

/** Re-extraction summary statistics. */
export interface ReExtractChapterStats {
  worldWrites: number;
  worldPatches: number;
  worldWriteErrors: number;
  promiseGaps: number;
  promiseActions: number;
  arcBeats: number;
  driftWarnings: number;
  emotionDegraded?: boolean;
}

export interface ReExtractSettingMdPatchProposal {
  settingId: string;
  actions: import('./setting-md-edit').SettingMdAction[];
  reason?: string;
  evidenceQuote?: string;
}

export interface ReExtractSettingMdPatchFailure {
  settingId: string;
  code: string;
  reason: string;
  failedIndex?: number;
}

/** Return payload for `closure:re-extract-chapter` (agent extraction output + IPC staging metadata). */
export interface ReExtractChapterResult {
  ok: boolean;
  reason?: string;
  chapterId?: string;
  episodeId?: string;
  wordCount?: number;
  stats?: ReExtractChapterStats;
  storySync?: NovelStorySyncPayload & {
    settingMdPatches?: ReExtractSettingMdPatchProposal[];
    failedSettingMdPatches?: ReExtractSettingMdPatchFailure[];
  };
  errors?: string[];
  storySyncLanded?: { note: string; fields: string[] };
  storySyncReview?: { note: string; patches: FieldPatchEntry[] };
  storySyncDraft?: import('./workbench').WorkbenchDraftRef;
  archiveRecovery?: { sessionId: string; reason: string };
}

/** Zod schema for `closure:chapter-derivation-status` IPC input. */
export const chapterDerivationStatusInputSchema = zValue.object({
  projectPath: zValue.string().min(1),
  chapterId: zValue.string().optional(),
});

/** Chapter derivation freshness entry for UI re-extract status. */
export interface ChapterDerivationStatusEntry {
  chapterId: string;
  episodeId?: string;
  summaryPresent: boolean;
  synopsisStale: boolean;
  stale: boolean;
}

/** `closure:chapter-derivation-status` result. */
export interface ChapterDerivationStatusResult {
  chapters: ChapterDerivationStatusEntry[];
}

/** `write_chapter` paused summary metadata (`chapter_review`). */
export type ChapterReviewMetadata = {
  incompleteOutput?: import('./chapter-review-presentation').IncompleteChapterOutput;
  type: 'chapter_review';
  chainRunId?: string;
  stage: 'brief' | 'draft' | 'final' | 'verdict' | 'revision-guard';
  chapterId?: string;
  draftContent?: string;
  briefContent?: unknown;
  reviewSummary?: { verdict: string; reasons: string[]; loopCount: number; capExhausted: boolean };
  lintReport?: string;
  revisionGuard?: RevisionGuardArtifact;
  researchSuspension?: ResearchSuspension;
  resumeOptions: readonly ('continue' | 'accept' | 'redo' | 'abort')[];
};

// ── 共用三路径 JSON 围栏 + 花括号配对容器切片解析底座 ──

const FENCED_JSON_BLOCK_RE = /```(?:json)?\s*([\s\S]*?)```/g;

/**
 * 三路径鲁棒抽取骨架（multi-fence → 花括号容器切片 → 整体试解析）：
 * 1. 扫描全部 ```json / ``` 围栏块，首个返回非 null 的候选即命中；
 * 2. 按各解析器专属锚点策略切取 `{...}` 容器并尝试解析；
 * 3. 对去除首尾空白后的全文兜底解析；全失败返回 fallback。
 */
function extractViaThreePaths<T>(
  content: string,
  extractCandidate: (candidate: string) => T | null,
  sliceBraceContainer: (trimmed: string) => string | null,
  fallback: T,
): T {
  const trimmed = (content ?? '').trim();
  if (!trimmed) return fallback;

  for (const match of trimmed.matchAll(FENCED_JSON_BLOCK_RE)) {
    const inner = match[1];
    if (!inner) continue;
    const parsed = extractCandidate(inner);
    if (parsed !== null) return parsed;
  }

  const braceSlice = sliceBraceContainer(trimmed);
  if (braceSlice) {
    const parsed = extractCandidate(braceSlice);
    if (parsed !== null) return parsed;
  }

  return extractCandidate(trimmed) ?? fallback;
}

/** 首 `{` 至末 `}` 外层切片（用于单对象裁决建议提取）。 */
function sliceOuterBraces(content: string): string | null {
  const firstBrace = content.indexOf('{');
  const lastBrace = content.lastIndexOf('}');
  return firstBrace !== -1 && lastBrace > firstBrace
    ? content.slice(firstBrace, lastBrace + 1)
    : null;
}

/**
 * 从最后一个 `anchorKey`（如 `"entries"` / `"emotionPoints"`）向左定位包围 `{`，
 * 再向右配对花括号提取完整对象切片（容忍前导推理文字散落花括号）。
 */
function sliceLastAnchorKeyObject(content: string, anchorKey: string): string | null {
  const keyIdx = content.lastIndexOf(anchorKey);
  if (keyIdx === -1) return null;

  let openIdx = -1;
  for (let i = keyIdx; i >= 0; i--) {
    if (content[i] === '{') {
      openIdx = i;
      break;
    }
  }
  if (openIdx === -1) return null;

  let depth = 0;
  for (let i = openIdx; i < content.length; i++) {
    const ch = content[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return content.slice(openIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * 从末尾 `}` 逆向配对花括号，定位包含 `anchorSubstring` 的最内层闭合根对象切片
 * （保持 `storyDecisions` 含前置嵌套兄弟字段时的逆向扫描行为等价）。
 */
function sliceBackwardBraceObjectContaining(
  content: string,
  anchorSubstring: string,
): string | null {
  const lastBrace = content.lastIndexOf('}');
  if (lastBrace === -1) return null;

  let depth = 0;
  for (let i = lastBrace; i >= 0; i -= 1) {
    const ch = content[i];
    if (ch === '}') depth += 1;
    else if (ch === '{') {
      depth -= 1;
      if (depth === 0) {
        const slice = content.slice(i, lastBrace + 1);
        if (slice.includes(anchorSubstring)) {
          return slice;
        }
        depth = 0;
      }
    }
  }
  return null;
}

/**
 * 解析候选片段中的根 JSON 容器（裸数组 `[...]` 优先于 `{...}`，兜底整体 `JSON.parse`）。
 * 非对象/数组或语法损坏均返回 `null`。
 */
function parseCandidateJsonContainer(
  candidate: string,
): Record<string, unknown> | unknown[] | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');

  const isBareArray = firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace);

  let parsed: unknown;
  try {
    if (isBareArray) {
      if (lastBracket <= firstBracket) return null;
      parsed = JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    } else if (firstBrace !== -1 && lastBrace > firstBrace) {
      parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } else {
      parsed = JSON.parse(trimmed);
    }
  } catch {
    return null;
  }

  return parsed !== null && typeof parsed === 'object'
    ? (parsed as Record<string, unknown> | unknown[])
    : null;
}

// ── Story 4.6：裁决器建议 parse（三路径鲁棒 robust extraction，对象形态）──

/** 裁决器初审选项（呈用户裁决的选项 + 理由）。 */
export interface AdjudicationOption {
  label: string;
  reason: string;
}

/**
 * 裁决器初审建议（Story 4.6）：多角度初审 + recommendation（revise/accept，可被用户推翻）+ 两选项理由。
 *
 * 范式判据（ADR-3 / creative-vs-mechanical）：analysis/recommendation/reasons = LLM 语义创作判断
 * （裁决器子 agent 产）；parseAdjudication 只机械提取 + shape 校验（纯代码，非语义）。
 */
export interface AdjudicationSuggestion {
  analysis: string;
  recommendation: 'revise' | 'accept';
  recommendationReason: string;
  options: AdjudicationOption[];
}

/**
 * parse 裁决器建议（adjudicator-agent 子 agent 返纯 JSON 对象）。
 *
 * 三路径鲁棒（multi-fence + brace-match + bare，对象形态）：① fenced 块（multi-fence tolerant）
 * ② first{..last} brace-match ③ 整体 parse。任一路径提取到合法 AdjudicationSuggestion 即返；
 * 失败返 null（caller graceful 降级，D5）。
 *
 * 合法性硬要求：analysis 非空 + recommendation∈{revise,accept} + ≥2 options（label/reason 非空）。
 * options 上限 2（呈用户的两选项：改稿 / 接受为真相）。
 */
export function parseAdjudication(content: string): AdjudicationSuggestion | null {
  return extractViaThreePaths(content, tryParseAdjudication, sliceOuterBraces, null);
}

/** 单候选字符串试 parse + shape 校验为 AdjudicationSuggestion（失败返 null）。 */
function tryParseAdjudication(candidate: string): AdjudicationSuggestion | null {
  let obj: unknown;
  try {
    obj = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const o = obj as Record<string, unknown>;
  const analysis = typeof o.analysis === 'string' ? o.analysis.trim() : '';
  // CR-Edge-5：recommendation trim+toLowerCase 归一（LLM 可能返 "Accept"/"accept "），mirror analysis 的 trim 容错。
  const recRaw = typeof o.recommendation === 'string' ? o.recommendation.trim().toLowerCase() : '';
  const recommendation = recRaw === 'accept' || recRaw === 'revise' ? recRaw : null;
  const recommendationReason =
    typeof o.recommendationReason === 'string' ? o.recommendationReason.trim() : '';
  if (!analysis || !recommendation) return null; // 硬要求：analysis + recommendation
  const optionsRaw = Array.isArray(o.options) ? o.options : [];
  const options: AdjudicationOption[] = [];
  for (const opt of optionsRaw) {
    if (!opt || typeof opt !== 'object') continue;
    const oe = opt as Record<string, unknown>;
    if (
      typeof oe.label === 'string' &&
      typeof oe.reason === 'string' &&
      oe.label.trim() &&
      oe.reason.trim()
    ) {
      options.push({ label: oe.label.trim(), reason: oe.reason.trim() });
    }
  }
  if (options.length < 2) return null; // 硬要求：≥2 选项（呈用户两选项）
  return { analysis, recommendation, recommendationReason, options: options.slice(0, 2) };
}

// ── Story 6.3：Director agent 输出解析（design §3 段① / D1，三路径鲁棒 robust extraction）──

/** Director 子 agent 的 per-scene 输出 entry（sceneRef + ManipulationDirective）。不含 id（write_chapter merge 时赋）。 */
const directorInfoReleaseEntrySchema = zValue.object({
  sceneRef: zValue.string().min(1),
  directive: manipulationDirectiveSchema,
});

/** Director per-scene 输出 entry（Story 6.3；sceneRef 命中场 + ManipulationDirective shape）。 */
export type DirectorInfoReleaseEntry = z.infer<typeof directorInfoReleaseEntrySchema>;

/** 从候选字符串抽取并逐条校验非空 entries（坏条目单独丢弃，全空返回 null 以继续后续路径）。 */
function tryExtractDirectorEntries(candidate: string): DirectorInfoReleaseEntry[] | null {
  const parsed = parseCandidateJsonContainer(candidate);
  if (!parsed) return null;

  const entries = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.entries)
      ? parsed.entries
      : null;
  if (!entries) return null;

  const valid = entries.flatMap((entry) => {
    const result = directorInfoReleaseEntrySchema.safeParse(entry);
    return result.success ? [result.data] : [];
  });
  return valid.length > 0 ? valid : null;
}

/**
 * 解析 Director 子 agent 返回的 per-scene ManipulationDirective JSON（Story 6.3）。
 * 全失败 → 返回空数组（graceful，不抛）。
 */
export function parseDirectorInfoRelease(content: string): DirectorInfoReleaseEntry[] {
  return extractViaThreePaths(
    content,
    tryExtractDirectorEntries,
    (trimmed) => sliceLastAnchorKeyObject(trimmed, '"entries"'),
    [],
  );
}

// ── Story 5.2：Director emotion 输出解析（同 content 抽 emotion 段）──

/** Director emotion 输出（per-scene points + 章级 emotionTarget，Story 5.2）。points 为合法 emotionPoint[]。 */
export interface DirectorEmotionOutput {
  /** per-scene 目标情绪点（refId=sceneId，safeParse 过的合法条目）。 */
  emotionPoints: EmotionPoint[];
  /** 章级情绪目标（Director 独立产非 rollup，safeParse 过；无则 undefined）。 */
  emotionTarget?: BriefEmotionTarget;
}

/** 从候选字符串抽取 emotionPoints + emotionTarget（两段皆无返回 null）。 */
function tryExtractDirectorEmotion(candidate: string): DirectorEmotionOutput | null {
  const parsed = parseCandidateJsonContainer(candidate);
  if (!parsed) return null;

  // BLIND-1 fix：emotionTarget 独立于 emotionPoints key 提取（Director 可能只返章级目标无 per-scene points）。
  let pointsRaw: unknown[] | null = null;
  let emotionTargetRaw: unknown = undefined;
  if (Array.isArray(parsed)) {
    pointsRaw = parsed;
  } else {
    if (Array.isArray(parsed.emotionPoints)) {
      pointsRaw = parsed.emotionPoints;
    }
    emotionTargetRaw = parsed.emotionTarget;
    if (pointsRaw === null && emotionTargetRaw === undefined) return null;
  }

  const emotionPoints: EmotionPoint[] = [];
  for (const raw of pointsRaw ?? []) {
    const result = emotionPointSchema.safeParse(raw);
    if (result.success) emotionPoints.push(result.data);
  }

  let emotionTarget: BriefEmotionTarget | undefined;
  if (emotionTargetRaw !== undefined) {
    const targetResult = briefEmotionTargetSchema.safeParse(emotionTargetRaw);
    if (targetResult.success) emotionTarget = targetResult.data;
  }

  if (emotionPoints.length === 0 && emotionTarget === undefined) return null;
  const output: DirectorEmotionOutput = { emotionPoints };
  if (emotionTarget !== undefined) output.emotionTarget = emotionTarget;
  return output;
}

/**
 * 解析 Director 子 agent 返回的 emotion 段（per-scene emotionPoints + 章级 emotionTarget，Story 5.2）。
 * 全失败 / 无 emotion 段 → `{ emotionPoints: [] }`（graceful，不抛）。
 */
export function parseDirectorEmotion(content: string): DirectorEmotionOutput {
  return extractViaThreePaths(
    content,
    tryExtractDirectorEmotion,
    (trimmed) => sliceLastAnchorKeyObject(trimmed, '"emotionPoints"'),
    { emotionPoints: [] },
  );
}

// ── Story 2.6：Director 决策登记段输出解析（同 content 抽 storyDecisions 段）──

/** 从候选字符串抽取 storyDecisions 草稿数组（强制 source='director'、过滤既有/重复 id、剥离 relatedEpisodeId）。 */
function tryExtractDirectorStoryDecisions(
  candidate: string,
  existingIds: ReadonlySet<string>,
): StoryDecisionDraft[] | null {
  const parsed = parseCandidateJsonContainer(candidate);
  if (!parsed) return null;

  const arrRaw = Array.isArray(parsed) ? parsed : parsed.storyDecisions;
  if (!Array.isArray(arrRaw)) return null;

  const seenInBatch = new Set<string>();
  const out: StoryDecisionDraft[] = [];
  for (const item of arrRaw) {
    const r = storyDecisionDraftSchema.safeParse(item);
    if (!r.success) continue;
    const draft = r.data;
    if (existingIds.has(draft.id) || seenInBatch.has(draft.id)) continue;
    seenInBatch.add(draft.id);
    const { relatedEpisodeId: _strip, ...rest } = draft;
    void _strip;
    out.push({ ...rest, source: 'director' });
  }
  return out.length > 0 ? out : null;
}

/**
 * 解析 Director 子 agent 返回的 storyDecisions 段（2.6 决策登记，register 语义）。
 * existingIds = 既有决策 id 集（idempotent 过滤）。全失败 → `[]`（graceful）。
 */
export function parseDirectorStoryDecisions(
  content: string,
  existingIds: ReadonlySet<string>,
): StoryDecisionDraft[] {
  return extractViaThreePaths(
    content,
    (candidate) => tryExtractDirectorStoryDecisions(candidate, existingIds),
    (trimmed) => sliceBackwardBraceObjectContaining(trimmed, 'storyDecisions'),
    [],
  );
}
