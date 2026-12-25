import { z } from 'zod';
import * as qualifiedWorldReadModule from '../../db/qualifiedWorldRead';
const { readQualifiedWorld } = qualifiedWorldReadModule;

function resolveReadAmendmentOverlayFn() {
  const fn = (qualifiedWorldReadModule as Record<string, unknown>)
    .readQualifiedWorldAmendmentOverlay;
  return typeof fn === 'function'
    ? (fn as typeof qualifiedWorldReadModule.readQualifiedWorldAmendmentOverlay)
    : undefined;
}
import {
  cognitionTimeWithinReadBound,
  NarrativeReadScope,
} from '../../db/narrativeReadQualification';
import { GraphWorkBudget, CHARACTER_GRAPH_LIMITS } from '../../characterGraph/context';
import {
  readAcceptedPatchTimes,
  type ActualTimeRead,
} from '../../narrativeTime/acceptedPatchTimes';
import { qualifySource } from '../../fs/sourceObserver';
import {
  assertSourceUpdateAnnotationPublication,
  bindNativeWorldAnnotationCandidates,
} from '../../runtime/piDurable/sourceUpdateWorld';
import path from 'node:path';
import {
  setFocusedWorldAmendmentBridge,
  type FocusedWorldAmendmentBridgeInput,
  type FocusedWorldAmendmentBridgeResult,
} from '@closure/desktop-agent';
import type { FocusedRepairEngineDeps } from '../../runtime/sourceUpdates/focusedStateRepairEngine';
import { researchArchiveRead } from './researchArchiveRead';
import { createHash } from 'node:crypto';
import {
  DEFAULT_WORLD_READ_MAX_PATCHES,
  FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS,
  QUERY_CHAPTER_SUMMARY_EPISODE_CAP,
  estimateTextTokens,
  normalizeChapterIdParam,
  reduceSubject,
  applyPatches,
  compareWorldPatchOrder,
  parseWorldStatePointer,
  buildWorldSnapshotRequestSchema,
  buildWorldStateSnapshot,
  findWorldRefsRequestSchema,
  materializeChapterSummaryRequestSchema,
  publishWorldGenerationRequestSchema,
  queryChapterSummaryRequestSchema,
  queryWorldSliceRequestSchema,
  queryWorldStateRequestSchema,
  stripChapterFrontmatter,
  worldPatchAxisSchema,
  writeWorldStateRequestSchema,
  canonicalSourceRefJson,
  type NarrativeAssertion,
  type BuildWorldSnapshotRequest,
  type FindWorldRefsRequest,
  type MaterializeChapterSummaryRequest,
  type PublishWorldGenerationRequest,
  type QueryChapterSummaryRequest,
  type QueryWorldSliceRequest,
  type QueryWorldStateRequest,
  type SceneNode,
  type SourceRef,
  type WorldPatchAxis,
  type WriteWorldStateRequest,
  type WorldPatchInput,
  customTableOpSchema,
  customTableRowSchema,
  customWorldTableDefSchema,
  parseTableColumnsShorthand,
  projectTableSchemaShorthand,
  renderCustomTableInline,
  storyTimeCeiling,
  type CustomTableInlineTrigger,
  type CustomTableRow,
  type CustomWorldTableDef,
  type CustomWorldTableDefInput,
} from '@closure/shared-contracts';
import {
  readEvidenceBudgetSchema,
  buildCognitionSnapshot,
  buildPresenceSignal,
  compileCognitionForScene,
  getCognitionAtTime,
  narrativeAssertionFromPublication,
  projectNarrativeState,
} from '@closure/shared-contracts/agent-tools';
import { getProject } from '../../db/projectRepository';
import { getDb, isDbOpen } from '../../db/index';
import {
  assertWorldSliceAdmissibleForEpisode,
  insertWorldSlice,
  listChapterSummaries,
  listWorldSlices,
  listWorldPatches,
  listWorldSubjects,
  latestPublishedWorldGeneration,
  readChapterSummaryGeneration,
  parseEpisodeIdFromSliceId,
  publishWorldGeneration,
  recordWorldGenerationAttempt,
  readWithWorldSourceProjection,
  readWorldSourceProjection,
  resolveWorldSubjectIdentity,
} from '../../db/worldStateRepository';
import { sendWorldChanged } from '../../core/worldNotify';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../core/showcaseExecutionPolicy';
import { syncUndercurrentSupersessionWithAmendments } from '../../db/worldSimV2Repository';
import { handlePostWorldGenerationPublishWorldSimV2 } from '../worldSimV2Ipc';
import {
  getCustomWorldTable,
  listCustomWorldTables,
  mutateCustomWorldTable,
  projectCustomWorldTableAtStoryTime,
  summarizeCustomWorldTablesForRadar,
  upsertCustomWorldTable,
} from '../../db/worldCustomTablesRepository';
import { materializeChapterSummaryCore } from '../../db/worldStateMaterialize';
import { getLogger } from '../../logger';
import type { ToolExecuteResponse, ToolHandler } from './types';
import {
  worldFieldEvidenceProjectionSchema,
  type WorldFieldClaim,
  type WorldFieldEvidenceProjection,
} from '@closure/shared-contracts/contracts/world-field-evidence';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterWorldSource,
} from '../../runtime/nativeChapterSourceReceipt';
import { effectApplied, effectNoOp } from './effectEvidence';
import { isProjectLockHeld, withProjectLock } from '../../fs/projectWriteLock';
import {
  collectProjectAdultIsolationScope,
  resolveCreativeFieldAllowAdult,
  valueContainsAdultSignal,
} from './creativeFieldDualTrackGuard';
import { readRippleSourceChange } from '../../db/rippleSourceRead';
import { canonicalJsonHash } from '../../core/storeRuntimeCore';
import {
  narrativeReadUsage,
  narrativeSourceCount,
  unavailableNarrativeReadUsage,
} from '../../graphRag/narrativeReadUsage';
import type { NarrativeReadUsage } from '@closure/shared-contracts';

function qualifiedWorldUsage(
  qualified: Awaited<ReturnType<typeof readQualifiedWorld>>,
  kind: NarrativeReadUsage['kind'],
  assertionCount?: number,
  gaps: string[] = [],
): NarrativeReadUsage {
  const reasons = [
    ...gaps,
    ...Object.keys(qualified.diagnostics.exclusions).filter(
      (reason) => reason !== 'event-outside-published-h',
    ),
    ...(qualified.truncated ? ['world-history-truncated'] : []),
    ...(qualified.completeness !== 'qualified-sources' ? ['source-qualification-incomplete'] : []),
  ];
  return narrativeReadUsage(kind, qualified.scope.context, {
    status: reasons.length ? 'partial' : 'available',
    actualTime: reasons.length ? 'partial' : 'qualified',
    ...(assertionCount !== undefined ? { assertionCount } : {}),
    gaps: reasons,
  });
}

function resolveProjectId(projectDir: string): string | null {
  const resolved = path.resolve(projectDir);
  if (isDbOpen()) {
    const direct = getProject(resolved)?.projectId;
    if (direct) return direct;
  }
  const shadowResolver = (globalThis as Record<symbol, unknown>)[
    Symbol.for('closure.shadowWorkspaceLockResolver')
  ] as
    | ((dir: string) => { mainProjectPath?: string; parentProjectId?: string } | null)
    | null
    | undefined;
  if (typeof shadowResolver === 'function') {
    const shadowCtx = shadowResolver(resolved);
    if (shadowCtx) {
      if (
        isDbOpen() &&
        typeof shadowCtx.mainProjectPath === 'string' &&
        shadowCtx.mainProjectPath.trim()
      ) {
        const parentProj = getProject(path.resolve(shadowCtx.mainProjectPath))?.projectId;
        if (parentProj) return parentProj;
      }
      if (typeof shadowCtx.parentProjectId === 'string' && shadowCtx.parentProjectId.trim()) {
        return shadowCtx.parentProjectId.trim();
      }
    }
  }
  return null;
}

function notRegistered(toolId: string, kind?: NarrativeReadUsage['kind'], noOp = false) {
  return {
    title: toolId,
    output: '当前项目未注册到数据库，无法访问世界状态。',
    metadata: {
      ok: false,
      reason: 'project_not_registered',
      ...(kind
        ? { narrativeReadUsage: unavailableNarrativeReadUsage(kind, 'project_not_registered') }
        : {}),
    },
    ...(noOp ? effectNoOp(toolId, 'project_not_registered') : {}),
  };
}

function invalidParams(
  toolId: string,
  message: string,
  kind?: NarrativeReadUsage['kind'],
  noOp = false,
) {
  getLogger().warn({ err: message }, `${toolId}: invalid params`);
  return {
    title: toolId,
    output: `参数无效: ${message}`,
    metadata: {
      ok: false,
      reason: 'invalid_params',
      ...(kind
        ? { narrativeReadUsage: unavailableNarrativeReadUsage(kind, 'invalid_params') }
        : {}),
    },
    ...(noOp ? effectNoOp(toolId, 'invalid_params') : {}),
  };
}

const DRAFT_SHA256_HEX = /^[0-9a-f]{64}$/;

function formatStateOutput(
  subjectId: string,
  state: Record<string, unknown>,
  issues: unknown[],
): string {
  const stateJson = JSON.stringify(state, null, 2);
  if (issues.length === 0) {
    return `## ${subjectId} 当前状态\n\`\`\`json\n${stateJson}\n\`\`\``;
  }
  return `## ${subjectId} 当前状态\n\`\`\`json\n${stateJson}\n\`\`\`\n\n_⚠️ ${issues.length} 条 reduce issue（详见 metadata.issues）_`;
}

function qualificationNote(value: Awaited<ReturnType<typeof readQualifiedWorld>>): string {
  return `\n\n_范围: T≤${value.at}；${value.domain}；来源闭包${value.completeness === 'qualified-sources' ? '已核对' : '不完整，有来源被排除'}；未做语义核实。_`;
}

/** Actual time stays in its registered domain. The accepted publisher reopens
 * the original patch/span receipts; legacy storyTime never orders these states. */
export async function readQualifiedActualWorld(
  ctx: Parameters<ToolHandler>[0],
  scope: NarrativeReadScope,
  input: { subjectIds?: string[]; attrs?: string[]; axis?: WorldPatchInput['axis']; type?: string },
  supplied?: { work: GraphWorkBudget; actualTime: ActualTimeRead; maxPatches: number },
) {
  if (scope.context.t.kind !== 'actual-ordinal-bound' || !ctx.validateReadContext)
    throw new Error('actual-world-native-context-required');
  const time = scope.context.t;
  const work = supplied?.work ?? new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, ctx.abort);
  await scope.prepareEntries();
  // Reuse the held native publisher, not a fabricated tool occurrence or model root.
  const actual =
    supplied?.actualTime ??
    (await (async () => {
      const { ensureDialogueHost } = await import('../../runtime/piDurable/dialogueHostRegistry');
      const native = await ensureDialogueHost(ctx.projectDir);
      await ctx.validateReadContext!();
      return readAcceptedPatchTimes({
        scope,
        work,
        readAcceptedPublication: native.readAtlasSourceUpdatePublication.bind(native),
        assertOriginal: async () => {
          await ctx.validateReadContext!();
          await scope.revalidate();
          scope.assertSourcesCurrent();
        },
      });
    })());
  const qualified = await readQualifiedWorld(scope.projectId, ctx, {
    scope,
    actualTime: actual,
    subjectIds: input.subjectIds,
    attrs: input.attrs,
    axis: input.axis,
    type: input.type,
    maxPatches: supplied?.maxPatches ?? DEFAULT_WORLD_READ_MAX_PATCHES,
    allowPartial: true,
    captureProjection: true,
  });
  const subjects = work.read(() => listWorldSubjects(scope.projectId));
  const assertions: NarrativeAssertion[] = [],
    gaps: string[] = [];
  const pov = scope.context.pov;
  for (const patch of qualified.patches) {
    work.charge('visitedNodes');
    const when = actual.times.find((row) => row.patchId === patch.id);
    const publication = when && actual.publications.get(when.witness.episodeId);
    const annotation = publication?.sourceAnnotations?.find(
      (row) => row.id === when?.witness.annotationId,
    );
    const subject = subjects.find((row) => row.id === patch.subjectId);
    if (!when || !publication || !annotation || !subject) {
      gaps.push(`actual-assertion-unavailable:${patch.id}`);
      continue;
    }
    const source = await qualifySource({
      projectPath: ctx.projectDir,
      ref: annotation.source.sourceRef,
      signal: ctx.abort,
    });
    if (
      source.status !== 'current' ||
      (await scope.qualifyAcceptedSpan(annotation.source, source)) === undefined
    ) {
      gaps.push(`assertion-span-unavailable:${patch.id}`);
      continue;
    }
    const generation = work.read(() =>
      latestPublishedWorldGeneration(scope.projectId, publication.episodeId),
    );
    if (!generation || generation.generation !== publication.generation)
      throw new Error('actual-world-generation-changed');
    const assertion = narrativeAssertionFromPublication({
      subject,
      patch,
      annotation,
      generation: publication.generation,
      recipeId: canonicalJsonHash(JSON.parse(JSON.stringify(generation.recipe))),
    });
    if (!assertion) {
      gaps.push(`assertion-domain-unavailable:${patch.id}`);
      continue;
    }
    if (pov.kind === 'character') {
      const claimId = `claim:${canonicalJsonHash(JSON.parse(JSON.stringify({ subjectId: patch.subjectId, path: patch.path, value: patch.value })))}`;
      const admitted =
        assertion.domain === 'character-belief' &&
        assertion.perspectiveSubjectId === pov.subjectId &&
        [...scope.coveredEntries.values()].some((entry) =>
          entry.basis.supportingFacts.some(
            (fact) =>
              fact.characterSubjectId === pov.subjectId &&
              fact.claimId === claimId &&
              fact.publication.sourceId === publication.episodeId &&
              fact.publication.revision === `${publication.generation}:published`,
          ),
        );
      if (!admitted) {
        gaps.push(`character-acquisition-unavailable:${patch.id}`);
        continue;
      }
    }
    assertions.push(assertion);
  }
  const known = assertions.filter(
    (row) => row.domain !== 'unknown' && row.domain !== 'author-plan',
  );
  const projected = projectNarrativeState(known, time);
  const evidenceOnly = [
    ...projected.evidenceOnly,
    ...assertions.filter((row) => row.domain === 'unknown' || row.domain === 'author-plan'),
  ];
  const selectedCards = new Set(
    subjects
      .filter((subject) => input.subjectIds?.includes(subject.id))
      .map((subject) => subject.sourceCardId),
  );
  const knowledge: Array<Record<string, unknown>> = [];
  for (const publication of actual.publications.values())
    for (const annotation of publication.sourceAnnotations ?? []) {
      work.charge('visitedNodes');
      const cognition = annotation.cognition;
      if (
        !cognition ||
        (input.subjectIds?.length &&
          !input.subjectIds.includes(cognition.claim.subjectId) &&
          !selectedCards.has(cognition.characterSubjectId))
      )
        continue;
      const admittedSpan = async (span: typeof annotation.source) => {
        const source = await qualifySource({
          projectPath: ctx.projectDir,
          ref: span.sourceRef,
          signal: ctx.abort,
        });
        return (
          source.status === 'current' &&
          (await scope.qualifyAcceptedSpan(span, source)) !== undefined
        );
      };
      const qualifyMoment = async (moment: typeof cognition.acquisition) => {
        if (!moment) return { status: 'unrecorded' as const };
        if (!moment.time) return { status: 'time-unrecorded' as const };
        if (
          !cognitionTimeWithinReadBound(time, moment.time) ||
          !(await admittedSpan(moment.source)) ||
          !(await admittedSpan(moment.time.source))
        )
          return { status: 'not-qualified' as const };
        return { status: 'qualified' as const, source: moment.source, time: moment.time };
      };
      if (!(await admittedSpan(annotation.source))) continue;
      const acquisition = await qualifyMoment(cognition.acquisition),
        disclosure = await qualifyMoment(cognition.disclosure);
      if (pov.kind === 'reader' && disclosure.status !== 'qualified') continue;
      if (
        pov.kind === 'character' &&
        (pov.cardId !== cognition.characterSubjectId ||
          acquisition.status !== 'qualified' ||
          disclosure.status !== 'qualified')
      )
        continue;
      knowledge.push({
        characterCardId: cognition.characterSubjectId,
        claim: cognition.claim,
        acquisition,
        readerDisclosure: disclosure,
        evidence: annotation.source,
        interpretation: 'recorded-claim-not-objective-truth',
      });
    }
  if (actual.gap) gaps.push('actual-time-source-gap');
  if (evidenceOnly.length) gaps.push('assertion-time-or-domain-unknown');
  const narrativeState = {
    time,
    fields: projected.fields,
    evidenceOnly,
    knowledge,
    knowledgeRule: '人物获知、误信与读者已见分别保留；未记录不等于不知道。',
    gaps,
  };
  const sourceProjection = nativeChapterWorldSource(readWorldSourceProjection(scope.projectId));
  if (
    !qualified.sourceProjection ||
    nativeChapterWorldSource(qualified.sourceProjection).valueSha256 !==
      sourceProjection.valueSha256
  )
    throw new Error('actual-world-source-projection-changed');
  await scope.revalidate();
  actual.assertCurrent();
  const assertDelivery = () => {
    // The accepted-time guard already checks this exact scope's sources.
    actual.assertSourcesCurrent();
    if (
      nativeChapterWorldSource(readWorldSourceProjection(scope.projectId)).valueSha256 !==
      sourceProjection.valueSha256
    )
      throw new Error('actual-world-source-projection-changed');
  };
  // No await separates actual.assertCurrent (which includes the source scope)
  // from this projection check. Callers retain assertDelivery after their awaits.
  if (
    nativeChapterWorldSource(readWorldSourceProjection(scope.projectId)).valueSha256 !==
    sourceProjection.valueSha256
  )
    throw new Error('actual-world-source-projection-changed');
  return {
    time,
    narrativeState,
    assertions,
    qualified,
    sourceProjection,
    assertCurrent: assertDelivery,
  };
}

async function readActualWorld(
  ctx: Parameters<ToolHandler>[0],
  scope: NarrativeReadScope,
  input: {
    subjectIds?: string[];
    attrs?: string[];
    axis?: WorldPatchInput['axis'];
    type?: string;
    projection?: string;
  },
) {
  if (scope.context.t.kind !== 'actual-ordinal-bound' || !ctx.validateReadContext)
    throw new Error('actual-world-native-context-required');
  const kind =
    input.axis === 'cognitive' || input.projection === 'cognition' ? 'cognition' : 'world';
  if (input.projection === 'presence')
    return {
      title: '世界状态',
      output: '实际时间域尚无合格的在场推断；未作无异常判断。',
      metadata: {
        ok: false,
        reason: 'actual-world-presence-unavailable',
        narrativeReadUsage: unavailableNarrativeReadUsage(
          kind,
          'actual-world-presence-unavailable',
          scope.context,
        ),
      },
    };
  const { time, narrativeState, assertions, qualified, sourceProjection, assertCurrent } =
    await readQualifiedActualWorld(ctx, scope, input);
  const { gaps } = narrativeState;
  const previous = ctx.assertSourceOccurrenceDelivery;
  ctx.assertSourceOccurrenceDelivery = () => {
    previous?.();
    assertCurrent();
  };
  const result: ToolExecuteResponse = {
    title: '世界状态（已核对的实际时间）',
    output:
      `## 实际时间 ${time.point}（${time.ordinalDomainRef.domainId}，版本 ${time.ordinalDomainRef.revision}）\n` +
      JSON.stringify(narrativeState) +
      '\n无可靠时间或所属域的记录仅作证据，不代表当前状态；人物信念不等于客观事实。',
    metadata: {
      ok: true,
      time,
      narrativeState,
      support: assertions,
      slices: [],
      patches: assertions.map((row) => row.patch),
      // Preserve the actual fields separately instead of fabricating a numeric snapshot.at.
      snapshots: [{ subjects: [], narrativeState }],
      snapshot: null,
      signals: [],
      completeness:
        gaps.length || qualified.truncated || qualified.completeness !== 'qualified-sources'
          ? 'partial-unverified'
          : 'qualified-sources',
      qualification: qualified.diagnostics,
      domain: qualified.domain,
      narrativeReadUsage: {
        ...qualifiedWorldUsage(
          qualified,
          kind,
          assertions.length,
          gaps.map((gap) => gap.split(':')[0]),
        ),
        sourceCount: narrativeSourceCount(
          assertions.map((assertion) => assertion.evidence.sourceRef),
        ),
      },
      nativeChapterWorldSource: { projectId: scope.projectId, ...sourceProjection },
    },
  };
  return boundedWorldFieldResponse(result);
}

const worldFieldBudget = readEvidenceBudgetSchema.parse({});
function fitsWorldFieldResponse(response: ToolExecuteResponse): boolean {
  return (
    estimateTextTokens(JSON.stringify(response)) <=
    worldFieldBudget.total_tokens - worldFieldBudget.output_reserve
  );
}
function boundedWorldFieldResponse(response: ToolExecuteResponse): ToolExecuteResponse {
  return fitsWorldFieldResponse(response)
    ? response
    : {
        title: '世界字段查询',
        output: '依据超出本次响应预算，未交付完整字段证明。',
        metadata: {
          ok: false,
          reason: 'world-field-response-budget',
          budget: worldFieldBudget,
          narrativeReadUsage: unavailableNarrativeReadUsage(
            (response.metadata?.narrativeReadUsage as NarrativeReadUsage | undefined)?.kind ??
              'world',
            'world-field-response-budget',
          ),
        },
      };
}

function requestedWorldSubjects(
  projectId: string,
  ids: string[] | undefined,
): string[] | undefined {
  if (!ids) return undefined;
  const subjects = listWorldSubjects(projectId);
  return [
    ...new Set(
      ids.map((id) => {
        if (subjects.some((subject) => subject.id === id)) return id;
        const linked = subjects.filter((subject) => subject.sourceCardId === id);
        if (linked.length > 1) throw new Error('world-subject-card-identity-ambiguous');
        return linked[0]?.id ?? id;
      }),
    ),
  ];
}

export const queryWorldStateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  let parsed: QueryWorldStateRequest;
  try {
    parsed = queryWorldStateRequestSchema.parse(params);
  } catch (err) {
    return boundedWorldFieldResponse(
      invalidParams('query_world_state', err instanceof Error ? err.message : String(err), 'world'),
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return boundedWorldFieldResponse(notRegistered('query_world_state', 'world'));

  try {
    const scope = await NarrativeReadScope.open(projectId, ctx);
    if (scope.context.t.kind === 'actual-ordinal-bound') {
      if (parsed.at !== undefined) throw new Error('actual-world-numeric-cut-unqualified');
      return await readActualWorld(ctx, scope, {
        subjectIds: requestedWorldSubjects(projectId, [parsed.subjectId]),
        attrs: parsed.attrs,
      });
    }
    const ceiling =
      scope.context.t.kind === 'ordinal-bound'
        ? Math.min(parsed.at ?? scope.context.t.ceiling, scope.context.t.ceiling)
        : parsed.at;
    const selection = () => listWorldPatches(projectId, parsed.subjectId, ceiling);
    const selected = selection();
    const qualified = await readQualifiedWorld(projectId, ctx, {
      at: parsed.at,
      subjectIds: [parsed.subjectId],
      attrs: parsed.attrs,
      maxPatches: DEFAULT_WORLD_READ_MAX_PATCHES,
      allowPartial: true,
      scope,
    });
    const attrs = parsed.attrs?.length ? new Set(parsed.attrs) : undefined;
    const fieldOf = (pointer: string) =>
      pointer.replace(/^\//, '').split('/')[0].replace(/~1/g, '/').replace(/~0/g, '~');
    // Keep the original producer payload. Projecting a root value changes the patch.
    const support = qualified.patches
      .map(({ summary: _summary, ...patch }) => patch)
      .sort(compareWorldPatchOrder);
    const reduced = reduceSubject(support, parsed.subjectId, qualified.at);
    const fields = new Set<string>();
    let omittedFieldOccurrences = 0;
    const addField = (field: string) => {
      if (fields.has(field)) return;
      if (fields.size === 1024 || !field || field.length > 1024) {
        omittedFieldOccurrences++;
        return;
      }
      fields.add(field);
    };
    if (attrs) for (const field of attrs) addField(field);
    else {
      for (const field in reduced.state) if (Object.hasOwn(reduced.state, field)) addField(field);
      for (const patch of support) {
        if (patch.path !== '') addField(fieldOf(patch.path));
        else if (patch.value && typeof patch.value === 'object' && !Array.isArray(patch.value))
          for (const field in patch.value) if (Object.hasOwn(patch.value, field)) addField(field);
      }
    }
    const finiteNumber = (value: unknown): value is number =>
      typeof value === 'number' && Number.isFinite(value);
    let priorState: Record<string, unknown> = {};
    const steps = new Map(
      support.map((patch) => {
        const segments = parseWorldStatePointer(patch.path);
        const topField = segments?.length === 1 ? segments[0] : undefined;
        const prior =
          topField !== undefined && Object.hasOwn(priorState, topField)
            ? priorState[topField]
            : undefined;
        const baseValue = finiteNumber(prior) ? prior : undefined;
        const step = applyPatches(priorState, [patch]);
        priorState = step.state;
        return [patch.id, { ...step, baseValue, topField, root: segments?.length === 0 }] as const;
      }),
    );
    // Serialize each distinct original proof once for admission sizing; no root
    // payload is replicated per field before the full response can be admitted.
    const sizes = new Map(
      support.map((patch) => [
        patch.id,
        estimateTextTokens(
          JSON.stringify({ patch, generationWitness: qualified.patchWitnesses?.get(patch.id) }),
        ),
      ]),
    );
    const values = new Map(
      support.map((patch) => [patch.id, (JSON.stringify(patch.value) ?? '（无值）').slice(0, 240)]),
    );
    const fieldEvidence: WorldFieldEvidenceProjection = {
      version: 1,
      fields: [],
      truncated: qualified.truncated,
      counterevidenceStatus: 'not-evaluated',
      semanticVerification: 'unverified',
    };
    const state: Record<string, unknown> = {};
    const deliveredSupport = new Map<string, (typeof support)[number]>();
    const omittedHistories = new Set<string>();
    const response = (): ToolExecuteResponse => ({
      title: `query_world_state: ${parsed.subjectId}`,
      output: `${formatStateOutput(parsed.subjectId, state, reduced.issues)}\n\n字段依据（未做语义核实；反证未评估）：\n${fieldEvidence.fields
        .map(
          (field) =>
            `- ${field.field}: ${field.status}${field.reasons.length ? ` (${field.reasons.join(', ')})` : ''}\n${field.claims
              .map(
                (claim) =>
                  `T=${claim.patch.storyTime} ${claim.patch.op} ${claim.patch.path} ${values.get(claim.patch.id)} [${claim.generationWitness.episodeId}#${claim.generationWitness.generation}; ${claim.outcome}; ${claim.relation}]${claim.derivation ? ` ${JSON.stringify(claim.derivation)}` : ''}`,
              )
              .join('\n')}`,
        )
        .join(
          '\n',
        )}${qualificationNote(qualified)}${fieldEvidence.truncated ? '\n_字段或历史有预算遗漏，结果不完整。_' : ''}`,
      metadata: {
        ok: true,
        subjectId: parsed.subjectId,
        at: qualified.at,
        attrs: parsed.attrs ?? null,
        qualification: qualified.diagnostics,
        completeness: fieldEvidence.truncated ? 'partial-unverified' : qualified.completeness,
        domain: qualified.domain,
        support: [...deliveredSupport.values()],
        fieldEvidence,
        counterevidenceStatus: 'not-evaluated',
        unknown: reduced.issues,
        state,
        issues: reduced.issues,
        issueCount: reduced.issues.length,
        budget: worldFieldBudget,
        delivery: { omittedFieldOccurrences, omittedHistories: omittedHistories.size },
        narrativeReadUsage: qualifiedWorldUsage(qualified, 'world', deliveredSupport.size, [
          ...new Set(fieldEvidence.fields.flatMap((field) => field.reasons)),
          ...(fieldEvidence.truncated ? ['field-history-incomplete'] : []),
        ]),
      },
    });
    const rootOutsideAttrsIds = new Set(
      attrs
        ? support
            .filter(
              (patch) =>
                patch.path === '' &&
                patch.value &&
                typeof patch.value === 'object' &&
                Object.keys(patch.value).some((key) => !attrs.has(key)),
            )
            .map((patch) => patch.id)
        : [],
    );
    for (const field of fields) {
      ctx.abort.throwIfAborted();
      const relevant = support.filter(
        (patch) => patch.path === '' || fieldOf(patch.path) === field,
      );
      const rootOutsideAttrs = relevant.some((patch) => rootOutsideAttrsIds.has(patch.id));
      const missing = relevant.some((patch) => !qualified.patchWitnesses?.has(patch.id));
      const overBudget =
        3 * relevant.reduce((sum, patch) => sum + (sizes.get(patch.id) ?? 0), 0) >
        worldFieldBudget.total_tokens - worldFieldBudget.output_reserve;
      const history: WorldFieldClaim[] = [];
      if (!rootOutsideAttrs && !missing && !overBudget)
        for (const patch of relevant) {
          const step = steps.get(patch.id)!;
          const previous = history.at(-1);
          history.push({
            patch,
            generationWitness: qualified.patchWitnesses!.get(patch.id)!,
            outcome: step.issues.length
              ? 'unresolved'
              : patch.op === 'remove'
                ? 'removed'
                : 'applied',
            relation: !previous
              ? 'initial'
              : previous.patch.storyTime === patch.storyTime
                ? 'same-time-candidate'
                : 'temporal-successor',
            issues: step.issues,
            semanticVerification: 'unverified',
          });
        }
      const unresolved = history.some((claim) => claim.outcome === 'unresolved');
      const removed = history.at(-1)?.outcome === 'removed';
      const present = Object.hasOwn(reduced.state, field) && reduced.state[field] !== undefined;
      const incomplete =
        qualified.completeness !== 'qualified-sources' ||
        qualified.truncated ||
        missing ||
        rootOutsideAttrs ||
        overBudget;
      // Only a complete delivered field history can establish an arithmetic basis.
      // References stay inside this field's original qualified claims; no ancestor payloads.
      if (!incomplete && !unresolved && (present || removed)) {
        let previousWriter: { id: string; numericValue?: number } | undefined;
        for (const claim of history) {
          const step = steps.get(claim.patch.id)!;
          const current = Object.hasOwn(step.state, field) ? step.state[field] : undefined;
          if (!step.root && step.topField !== field) {
            // A nested operation cannot establish a scalar writer. A proven unchanged
            // numeric value can still retain its earlier direct writer.
            if (
              previousWriter?.numericValue === undefined ||
              current !== previousWriter.numericValue
            )
              previousWriter = undefined;
            continue;
          }
          if (claim.outcome !== 'applied') {
            previousWriter = undefined;
            continue;
          }
          if (claim.patch.op === 'replace' && finiteNumber(current)) {
            claim.derivation = {
              kind: 'absolute-reset',
              numericValue: current,
              ...(previousWriter ? { previousPatchId: previousWriter.id } : {}),
            };
          } else if (
            claim.patch.op === 'increment' &&
            previousWriter?.numericValue !== undefined &&
            step.baseValue === previousWriter.numericValue &&
            finiteNumber(claim.patch.value) &&
            finiteNumber(current) &&
            step.baseValue + claim.patch.value === current
          ) {
            claim.derivation = {
              kind: 'increment',
              baseValue: step.baseValue,
              delta: claim.patch.value,
              resultValue: current,
              basePatchId: previousWriter.id,
            };
          }
          previousWriter = {
            id: claim.patch.id,
            ...(finiteNumber(current) ? { numericValue: current } : {}),
          };
        }
      }
      const item: WorldFieldEvidenceProjection['fields'][number] = {
        field,
        status:
          incomplete || unresolved
            ? 'unknown'
            : present
              ? 'supported'
              : removed
                ? 'absent'
                : 'unknown',
        reasons: [
          ...(qualified.truncated ? ['history-work-limit'] : []),
          ...(qualified.completeness !== 'qualified-sources'
            ? ['source-qualification-incomplete']
            : []),
          ...(missing ? ['generation-witness-unavailable'] : []),
          ...(rootOutsideAttrs ? ['original-root-proof-outside-requested-fields'] : []),
          ...(overBudget ? ['delivery-history-budget'] : []),
          ...(unresolved ? ['reducer-unresolved'] : []),
          ...(!present && !removed ? ['no-qualified-claim'] : []),
        ],
        claims: history,
      };
      fieldEvidence.fields.push(item);
      if (!missing && !rootOutsideAttrs && !overBudget && present)
        state[field] = reduced.state[field];
      for (const claim of history) deliveredSupport.set(claim.patch.id, claim.patch);
      if (missing || rootOutsideAttrs || overBudget) {
        omittedHistories.add(field);
        fieldEvidence.truncated = true;
      }
      if (!fitsWorldFieldResponse(response())) {
        fieldEvidence.fields.pop();
        delete state[field];
        deliveredSupport.clear();
        for (const retained of fieldEvidence.fields)
          for (const claim of retained.claims) deliveredSupport.set(claim.patch.id, claim.patch);
        omittedHistories.add(field);
        fieldEvidence.truncated = true;
        fieldEvidence.fields.push({
          field,
          status: 'unknown',
          reasons: [
            ...(qualified.truncated ? ['history-work-limit'] : []),
            'delivery-history-budget',
          ],
          claims: [],
        });
        if (!fitsWorldFieldResponse(response())) {
          fieldEvidence.fields.pop();
          omittedFieldOccurrences++;
        }
      }
    }
    if (omittedFieldOccurrences) fieldEvidence.truncated = true;
    // Later omission counter digits/partial diagnostics also consume the envelope.
    // Finite render-only admission: each retry removes one already qualified field.
    while (fieldEvidence.fields.length && !fitsWorldFieldResponse(response())) {
      const omitted = fieldEvidence.fields.pop()!;
      delete state[omitted.field];
      omittedHistories.add(omitted.field);
      omittedFieldOccurrences++;
      fieldEvidence.truncated = true;
      deliveredSupport.clear();
      for (const retained of fieldEvidence.fields)
        for (const claim of retained.claims) deliveredSupport.set(claim.patch.id, claim.patch);
    }
    worldFieldEvidenceProjectionSchema.parse(fieldEvidence);
    const result = boundedWorldFieldResponse(response());
    await qualified.scope.revalidate();
    qualified.scope.assertSourcesCurrent();
    const previousDelivery = ctx.assertSourceOccurrenceDelivery;
    ctx.assertSourceOccurrenceDelivery = () => {
      previousDelivery?.();
      scope.assertSourcesCurrent();
    };
    if (result.metadata?.completeness !== 'qualified-sources' || fieldEvidence.truncated)
      return result;
    const archiveResponse = researchArchiveRead(
      ctx,
      'query_world_state',
      result,
      'qualified-world-field-query:v1',
      {
        scope: scope.archiveReadBasis(),
        selection: selected,
        patches: qualified.patches,
        fields: fieldEvidence,
      },
      () => {
        scope.assertArchiveSourcesCurrent();
        if (JSON.stringify(selection()) !== JSON.stringify(selected))
          throw new Error('archive-world-field-selection-changed');
      },
    );
    return fitsWorldFieldResponse(archiveResponse) ? archiveResponse : result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectId, subjectId: parsed.subjectId },
      'query_world_state failed',
    );
    return boundedWorldFieldResponse({
      title: 'query_world_state',
      output: `状态查询失败: ${msg}`,
      metadata: {
        ok: false,
        reason: 'reduce_failed',
        error: msg,
        narrativeReadUsage: unavailableNarrativeReadUsage('world', 'reduce_failed'),
      },
    });
  }
};

export const queryWorldSliceHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  const includeAmendments =
    params.includeAmendments === undefined
      ? undefined
      : typeof params.includeAmendments === 'boolean'
        ? params.includeAmendments
        : null;
  if (includeAmendments === null) {
    return invalidParams(
      'query_world_slice',
      'includeAmendments must be boolean when present',
      'world',
    );
  }
  const { includeAmendments: _includeAmendments, ...sliceRequest } = params;
  let parsed: QueryWorldSliceRequest;
  try {
    parsed = queryWorldSliceRequestSchema.parse(sliceRequest);
  } catch (err) {
    return invalidParams(
      'query_world_slice',
      err instanceof Error ? err.message : String(err),
      'world',
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('query_world_slice', 'world');

  try {
    if (parsed.sourceChange) {
      const sourceChange = await readRippleSourceChange(projectId, ctx, parsed.sourceChange);
      return boundedWorldFieldResponse({
        title: 'query_world_slice: source change',
        output: JSON.stringify(sourceChange),
        metadata: {
          ok: true,
          sourceChange,
          interpretation: 'author-plan-dependency-candidates',
          semanticVerification: 'unverified',
        },
      });
    }
    const scope = await NarrativeReadScope.open(projectId, ctx);
    const subjectIds = requestedWorldSubjects(projectId, parsed.subjectIds);
    if (scope.context.t.kind === 'actual-ordinal-bound') {
      if (parsed.at !== undefined) throw new Error('actual-world-numeric-cut-unqualified');
      return await readActualWorld(ctx, scope, {
        subjectIds,
        axis: parsed.axis,
        type: parsed.type,
      });
    }
    const at =
      scope.context.t.kind === 'ordinal-bound'
        ? Math.min(parsed.at ?? scope.context.t.ceiling, scope.context.t.ceiling)
        : parsed.at;
    const shouldIncludeAmendments =
      includeAmendments === true ||
      (includeAmendments !== false && scope.context.pov.kind === 'author');
    const selection = () =>
      listWorldSlices(projectId, {
        at,
        subjectIds,
        type: parsed.type,
        axis: parsed.axis,
        withPatches: true,
      });
    const selected = selection();
    const generations = () =>
      [
        ...new Set(
          selected
            .map((slice) => slice.episodeId)
            .filter((id): id is string => typeof id === 'string'),
        ),
      ].map((id) => [id, latestPublishedWorldGeneration(projectId, id)]);
    const generationBasis = generations();
    const qualified = await readQualifiedWorld(projectId, ctx, {
      at: parsed.at,
      subjectIds,
      axis: parsed.axis,
      type: parsed.type,
      maxPatches: DEFAULT_WORLD_READ_MAX_PATCHES,
      allowPartial: true,
      scope,
    });
    const readAmendmentOverlayFn = resolveReadAmendmentOverlayFn();
    const overlayResult =
      shouldIncludeAmendments && readAmendmentOverlayFn
        ? await readAmendmentOverlayFn(projectId, ctx, {
            at: parsed.at,
            subjectIds,
            axis: parsed.axis,
            type: parsed.type,
            maxPatches: DEFAULT_WORLD_READ_MAX_PATCHES,
            scope: qualified.scope,
          })
        : undefined;
    const amendmentOverlay = shouldIncludeAmendments
      ? (qualified.amendmentOverlay ?? overlayResult?.amendmentOverlay ?? [])
      : [];
    const effectiveStateWithAmendments = shouldIncludeAmendments
      ? buildWorldStateSnapshot([...qualified.patches, ...amendmentOverlay], qualified.at)
      : undefined;
    const slices = qualified.slices.map((slice) => ({
      ...slice,
      ...(parsed.withPatches
        ? { patches: qualified.patches.filter((patch) => patch.sliceId === slice.id) }
        : {}),
    }));
    await qualified.scope.revalidate();
    qualified.scope.assertSourcesCurrent();
    const lines = slices.map(
      (s) =>
        `- [${s.storyTime}] ${s.title}${s.kind ? ` (${s.kind})` : ''}${
          s.summary ? ` — ${s.summary}` : ''
        }${s.patches ? ` · ${s.patches.length} patch(es)` : ''}`,
    );
    const amendmentSection =
      shouldIncludeAmendments && amendmentOverlay.length > 0
        ? `\n\n### 修订覆盖层 (${amendmentOverlay.length})\n${amendmentOverlay
            .map(
              (a) =>
                `- [${a.storyTime}] ${a.subjectId}${a.path} (${a.op}) = ${JSON.stringify(a.value)}`,
            )
            .join('\n')}`
        : '';
    const output =
      (lines.length > 0
        ? `## 切面 (≤ storyTime ${qualified.at})\n${lines.join('\n')}`
        : '未找到匹配的切面。') + amendmentSection;
    const result = {
      title: `query_world_slice (${slices.length})`,
      output: output + qualificationNote(qualified),
      metadata: {
        ok: true,
        count: slices.length,
        slices,
        time: scope.context.t,
        ...(parsed.withPatches ? { patches: qualified.patches } : {}),
        ...(shouldIncludeAmendments ? { amendmentOverlay, effectiveStateWithAmendments } : {}),
        ...(subjectIds?.length
          ? {
              memory: {
                snapshot: buildWorldStateSnapshot(qualified.patches, qualified.at),
                cognition: buildCognitionSnapshot(qualified.patches),
                support: qualified.patches.map((patch) => ({
                  patch,
                  generationWitness: qualified.patchWitnesses.get(patch.id),
                })),
                sourceSpanStatus: 'generation-provenance-only',
              },
            }
          : {}),
        qualification: qualified.diagnostics,
        completeness: qualified.completeness,
        domain: qualified.domain,
        narrativeReadUsage: qualifiedWorldUsage(
          qualified,
          'world',
          parsed.withPatches || subjectIds?.length ? qualified.patches.length : undefined,
        ),
      },
    };
    const previousDelivery = ctx.assertSourceOccurrenceDelivery;
    ctx.assertSourceOccurrenceDelivery = () => {
      previousDelivery?.();
      scope.assertSourcesCurrent();
    };
    if (qualified.completeness === 'partial-unverified') return result;
    return researchArchiveRead(
      ctx,
      'query_world_slice',
      result,
      'qualified-world-slice:v1',
      {
        scope: qualified.scope.archiveReadBasis(),
        selection: selected,
        generations: generationBasis,
        slices,
        patches: qualified.patches,
      },
      () => {
        qualified.scope.assertArchiveSourcesCurrent();
        if (
          JSON.stringify(selection()) !== JSON.stringify(selected) ||
          JSON.stringify(generations()) !== JSON.stringify(generationBasis)
        )
          throw new Error('archive-world-slice-selection-changed');
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId }, 'query_world_slice failed');
    const output =
      msg === 'read-context-t-unknown'
        ? '当前阅读范围（全书作者规划）未指定故事时间上界，无法按时间点查询世界切面。若需查文风规则或世界推演暗流，请改用 inspect_world(mode="writing_rules" | "world_sim")；若需按章节时间点查询世界状态，请先通过 ask_author 选择具体目标章节与故事时间。'
        : `切面查询失败: ${msg}`;
    return {
      title: 'query_world_slice',
      output,
      metadata: {
        ok: false,
        reason: msg === 'read-context-t-unknown' ? 'read-context-t-unknown' : 'list_failed',
        error: msg,
        narrativeReadUsage: unavailableNarrativeReadUsage(
          'world',
          msg === 'read-context-t-unknown' ? 'read-context-t-unknown' : 'list_failed',
        ),
      },
    };
  }
};

export const findWorldRefsHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  let parsed: FindWorldRefsRequest;
  try {
    parsed = findWorldRefsRequestSchema.parse(params);
  } catch (err) {
    return invalidParams(
      'find_world_refs',
      err instanceof Error ? err.message : String(err),
      'world',
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('find_world_refs', 'world');

  try {
    const qualified = await readQualifiedWorld(projectId, ctx);
    const needle = `subject://${parsed.subjectId}`;
    const contains = (value: unknown): boolean =>
      typeof value === 'string'
        ? value === needle
        : Array.isArray(value)
          ? value.some(contains)
          : value !== null && typeof value === 'object'
            ? Object.values(value).some(contains)
            : false;
    const refs = qualified.patches.filter((patch) => contains(patch.value));
    await qualified.scope.revalidate();
    qualified.scope.assertSourcesCurrent();
    const lines = refs.map(
      (r) => `- [${r.storyTime}] ${r.subjectId} @ ${r.path} → ${JSON.stringify(r.value)}`,
    );
    const output =
      lines.length > 0
        ? `## 指向 ${parsed.subjectId} 的引用\n${lines.join('\n')}`
        : `没有发现指向 ${parsed.subjectId} 的引用。`;
    return {
      title: `find_world_refs: ${parsed.subjectId} (${refs.length})`,
      output: output + qualificationNote(qualified),
      metadata: {
        ok: true,
        subjectId: parsed.subjectId,
        count: refs.length,
        refs,
        qualification: qualified.diagnostics,
        completeness: qualified.completeness,
        narrativeReadUsage: qualifiedWorldUsage(qualified, 'world', refs.length),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectId, subjectId: parsed.subjectId },
      'find_world_refs failed',
    );
    return {
      title: 'find_world_refs',
      output: `引用反查失败: ${msg}`,
      metadata: {
        ok: false,
        reason: 'find_refs_failed',
        error: msg,
        narrativeReadUsage: unavailableNarrativeReadUsage('world', 'find_refs_failed'),
      },
    };
  }
};

/** Shared write path for `write_world_events` (`derived`) and `amend_world_state` (`amendment`). */
function writeWorldHandler(toolId: string, source: 'derived' | 'amendment'): ToolHandler {
  return async ({ params, projectDir }) => {
    let parsed: WriteWorldStateRequest;
    try {
      parsed = writeWorldStateRequestSchema.parse(params);
    } catch (err) {
      return invalidParams(
        toolId,
        err instanceof Error ? err.message : String(err),
        undefined,
        true,
      );
    }

    const projectId = resolveProjectId(projectDir);
    if (!projectId) return notRegistered(toolId, undefined, true);

    let writerStarted = false;
    try {
      return await withProjectLock(projectDir, async () => {
        const native = await assertNativeChapterSourceCurrent(projectDir);
        const identity = resolveWorldSubjectIdentity(
          projectId,
          parsed.subjects,
          parsed.patches as WorldPatchInput[],
        );
        if (identity.remaps.length > 0) {
          getLogger().info(
            { projectId, toolId, remaps: identity.remaps },
            `${toolId}: subject id remapped to canonical/existing (dogfood R2 #91 identity gate)`,
          );
        }
        if (source === 'derived') {
          assertWorldSliceAdmissibleForEpisode(
            projectId,
            parsed.slice.id,
            parsed.slice.episodeId,
            parsed.slice.episodeId ?? parseEpisodeIdFromSliceId(parsed.slice.id),
            new Set<string>(),
          );
        }
        writerStarted = true;
        native?.markEffectStarted();
        const transition = insertWorldSlice(
          projectId,
          parsed.slice,
          identity.patches,
          identity.subjects,
          source,
          true,
        );
        if (transition === undefined)
          throw new Error('native-chapter-source-world-transition-missing');
        if (source === 'amendment') {
          try {
            syncUndercurrentSupersessionWithAmendments(projectId);
          } catch {}
        }
        const mutation = {
          version: 1 as const,
          targets: [
            {
              kind: 'world-project' as const,
              projectId,
              before: nativeChapterWorldSource(transition.before),
              after: nativeChapterWorldSource(transition.after),
            },
          ],
        };
        const affectedSubjectIds = [...new Set(identity.patches.map((p) => p.subjectId))];
        sendWorldChanged({
          projectId,
          kind: source === 'derived' ? 'slice-written' : 'amendment',
          sliceT: parsed.slice.storyTime,
          subjectIds: affectedSubjectIds.length > 0 ? affectedSubjectIds : undefined,
        });
        await native?.recordSourceMutation(mutation);
        return {
          title: `${toolId}: ${parsed.slice.id}`,
          output: `已写入 ${parsed.patches.length} 条${source === 'derived' ? '派生' : '修补'} patch（slice=${parsed.slice.id}, subject 登记数=${parsed.subjects.length}）。`,
          metadata: {
            ok: true,
            sliceId: parsed.slice.id,
            storyTime: parsed.slice.storyTime,
            patchCount: parsed.patches.length,
            subjectCount: parsed.subjects.length,
            source,
            subjectRemaps: identity.remaps,
            subjectReusedCount: identity.reusedCount,
            nativeChapterSourceMutation: mutation,
          },
          ...effectApplied(`${toolId}:world-transaction`),
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      getLogger().warn(
        { err: msg, projectId, toolId, sliceId: parsed.slice.id },
        `${toolId} write failed`,
      );
      const metadata: Record<string, unknown> = { ok: false, reason: 'write_failed', error: msg };
      if (!writerStarted) {
        metadata.applied = false;
        metadata.nativeLeafDisposition = { status: 'failed-no-effect' };
      }
      return { title: toolId, output: `写入失败: ${msg}`, metadata };
    }
  };
}

/** Publish a full-chapter world generation envelope (replaces derived membership, preserves amendments). */
async function publishWorldGenerationHandler(
  params: unknown,
  projectDir: string,
): Promise<ToolExecuteResponse> {
  assertNotShowcaseSandboxWrite(projectDir);
  const preProjectId = resolveProjectId(projectDir);
  if (preProjectId) assertNotShowcaseSandboxWrite({ projectId: preProjectId, projectDir });
  const toolId = 'write_world_events';
  let parsed: PublishWorldGenerationRequest;
  try {
    parsed = publishWorldGenerationRequestSchema.parse(params);
  } catch (err) {
    return invalidParams(toolId, err instanceof Error ? err.message : String(err), undefined, true);
  }
  const { generation } = parsed;
  const { episodeId } = generation;
  const projectId = preProjectId ?? resolveProjectId(projectDir);
  if (!projectId) return notRegistered(toolId, undefined, true);
  assertNotShowcaseSandboxWrite({ projectId, projectDir });

  let writerStarted = false;
  try {
    let postPublishWorldSimV2:
      | Pick<
          Parameters<typeof handlePostWorldGenerationPublishWorldSimV2>[0],
          'generation' | 'writes'
        >
      | undefined;
    const response = await withProjectLock(projectDir, async () => {
      const native = await assertNativeChapterSourceCurrent(projectDir);
      const recordAttempt = (status: 'failed' | 'rejected', detail: string) =>
        native
          ? undefined
          : recordWorldGenerationAttempt(projectId, episodeId, generation.axisOutcomes, status, {
              basis: generation.basis,
              recipe: generation.recipe,
              detail,
            });
      // ── 门 1：轴复核（纯内存；5 轴集与提取器侧同一 schema 单源）──
      const incompleteAxes = worldPatchAxisSchema.options.filter(
        (axis) => generation.axisOutcomes[axis]?.outcome !== 'succeeded',
      );
      if (incompleteAxes.length > 0) {
        const axisDetail = incompleteAxes
          .map((axis) => `${axis}=${generation.axisOutcomes[axis]?.outcome ?? 'not-run'}`)
          .join(', ');
        const record = recordAttempt('failed', `axis-outcomes-incomplete: ${axisDetail}`);
        getLogger().warn(
          { projectId, episodeId, incompleteAxes, generation: record?.generation },
          `${toolId}: generation not published (incomplete axis outcomes)`,
        );
        return {
          title: `${toolId}: generation ${episodeId} not published`,
          output: `整章生成未发布（轴结局不完整：${axisDetail}）。${record ? `已记录失败代 #${record.generation}，` : ''}membership 未变。`,
          metadata: {
            ok: true,
            published: false,
            generationStatus: 'failed',
            ...(record ? { generation: record.generation } : {}),
            episodeId,
            incompleteAxes,
            axisOutcomes: generation.axisOutcomes,
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
        };
      }
      const validatableRefs = (generation.basis?.sourceRefs ?? []).filter(
        (ref) => ref.revision !== undefined,
      );
      if (validatableRefs.length > 0) {
        const { validateExpectedSources } = await import('../../fs/sourceObserver');
        let results;
        try {
          results = await validateExpectedSources({
            projectPath: projectDir,
            expected: validatableRefs,
          });
        } catch (err) {
          const infraMsg = err instanceof Error ? err.message : String(err);
          const record = recordAttempt('failed', `basis-validation-infra-failed: ${infraMsg}`);
          getLogger().warn(
            { projectId, episodeId, generation: record?.generation, err: infraMsg },
            `${toolId}: generation not published (basis validation infrastructure failure)`,
          );
          return {
            title: `${toolId}: generation ${episodeId} not published`,
            output: `整章生成未发布（basis 校验基础设施读失败：${infraMsg}）。${record ? `已记录失败代 #${record.generation}，` : ''}membership 未变。`,
            metadata: {
              ok: false,
              reason: 'write_failed',
              error: infraMsg,
              episodeId,
              published: false,
              generationStatus: 'failed',
              ...(record ? { generation: record.generation } : {}),
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          };
        }
        const driftLines = results
          .filter((r) => !r.ok)
          .map((r) => `${r.drift}(${r.expected.domain}/${r.expected.sourceId})`);
        if (driftLines.length > 0) {
          const record = recordAttempt('rejected', `basis-drift: ${driftLines.join(', ')}`);
          getLogger().warn(
            { projectId, episodeId, drift: driftLines, generation: record?.generation },
            `${toolId}: generation rejected (basis drift — late result must not overwrite newer source)`,
          );
          return {
            title: `${toolId}: generation ${episodeId} rejected`,
            output: `整章生成被拒（basis 漂移：${driftLines.join('、')}——来源已在提取后变更，晚到结果不得覆盖新源）。${record ? `已记录拒绝代 #${record.generation}，` : ''}membership 未变。`,
            metadata: {
              ok: true,
              published: false,
              generationStatus: 'rejected',
              ...(record ? { generation: record.generation } : {}),
              episodeId,
              basisDrift: driftLines,
              axisOutcomes: generation.axisOutcomes,
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          };
        }
      }

      // Gate 2.5: prove pre-extraction basis against live chapter bytes and lock-time anchors.
      const { observeDependencyRefs } = await import('../../fs/sourceObserver');
      const { resolveChapterIdForEpisodeInProject, readChapterSource } = await import(
        '../../db/chapterChunkIndexer'
      );
      const rejectUnprovableBasis = (detail: string, agentDetail: string) => {
        const record = recordAttempt('rejected', `basis-unprovable: ${detail}`);
        getLogger().warn(
          { projectId, episodeId, detail, generation: record?.generation },
          `${toolId}: generation rejected (extraction basis unprovable)`,
        );
        return {
          title: `${toolId}: generation ${episodeId} rejected`,
          output: `整章生成被拒（提取 basis 不可证明：${agentDetail}——不伪造提取前 basis）。${record ? `已记录拒绝代 #${record.generation}，` : ''}membership 未变。`,
          metadata: {
            ok: true,
            published: false,
            generationStatus: 'rejected',
            ...(record ? { generation: record.generation } : {}),
            episodeId,
            basisUnprovable: detail,
            axisOutcomes: generation.axisOutcomes,
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
        };
      };
      const dependencyChapterId = await resolveChapterIdForEpisodeInProject(projectDir, episodeId);
      if (
        dependencyChapterId === undefined ||
        /[/\\]/.test(dependencyChapterId) ||
        dependencyChapterId === '.' ||
        dependencyChapterId === '..'
      ) {
        return rejectUnprovableBasis(
          `chapter-mapping-missing: no chapter mapped to episode ${episodeId}`,
          `episode→chapter 映射缺失（episode ${episodeId}）`,
        );
      }
      let chapterRawBytes: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let chapterRawObserved = false;
      const chapterText = readChapterSource(projectDir, dependencyChapterId, (bytes) => {
        chapterRawBytes = bytes;
        chapterRawObserved = true;
      });
      if (chapterText === undefined) {
        return rejectUnprovableBasis(
          `chapter-file-unreadable: chapters/${dependencyChapterId}.md`,
          `所属章文件不可读（chapters/${dependencyChapterId}.md）`,
        );
      }
      if (!chapterRawObserved) {
        return rejectUnprovableBasis(
          'chapter-bytes-unobserved: raw-byte observation callback never produced bytes (same-read proof absent)',
          '原始字节观察回调未产出（非同源读——不铸空字节依赖锚）',
        );
      }
      if (chapterRawBytes.length === 0 && chapterText.length > 0) {
        return rejectUnprovableBasis(
          'chapter-bytes-unobserved: normalized text without same-read raw bytes',
          '章归一正文与原始字节非同源（字节观察缺失）',
        );
      }
      const draftSha256 = generation.basis?.draftSha256;
      if (typeof draftSha256 !== 'string' || !DRAFT_SHA256_HEX.test(draftSha256)) {
        return rejectUnprovableBasis(
          'draft-proof-absent: basis.draftSha256 missing or not 64-hex',
          'basis 缺 draftSha256 证明（缺失或非 64 位十六进制）',
        );
      }
      const wholeTextSha256 = createHash('sha256').update(chapterText, 'utf8').digest('hex');
      const bodyTextSha256 = createHash('sha256')
        .update(stripChapterFrontmatter(chapterText), 'utf8')
        .digest('hex');
      if (draftSha256 !== wholeTextSha256 && draftSha256 !== bodyTextSha256) {
        return rejectUnprovableBasis(
          `draft-proof-mismatch: draftSha256 ${draftSha256.slice(0, 12)}… matches neither whole-text nor frontmatter-stripped body of chapters/${dependencyChapterId}.md (late source change blocks publication)`,
          'draftSha256 与所属章文件两钟正文均不匹配（提取后来源已变更——晚到结果不得发布）',
        );
      }
      const anchorRefs = observeDependencyRefs(projectDir, {
        chapterIds: [],
        projectDocument: true,
      });
      const anchorWork = anchorRefs[0]?.work;
      if (anchorWork === undefined)
        return rejectUnprovableBasis(
          'dependency-anchor-unresolvable: project.yaml lock-time anchor unavailable',
          '锁时依赖锚不可解析（project.yaml 身份）',
        );
      const observedDependencyRefs: SourceRef[] = [
        ...anchorRefs,
        {
          work: anchorWork,
          domain: 'chapter-file',
          sourceId: dependencyChapterId,
          clock: 'chapter-file-sha',
          revision: createHash('sha256').update(chapterRawBytes).digest('hex'),
          locator: { kind: 'chapter-file', key: `chapters/${dependencyChapterId}.md` },
        },
      ];
      // Preserve lock-time anchors first, deduplicate by canonical ref, and reject closures exceeding 64 refs.
      const anchorKeySet = new Set(observedDependencyRefs.map(canonicalSourceRefJson));
      const mergedRefs = [...observedDependencyRefs];
      for (const ref of generation.basis?.sourceRefs ?? []) {
        const key = canonicalSourceRefJson(ref);
        if (anchorKeySet.has(key)) continue;
        anchorKeySet.add(key);
        mergedRefs.push(ref);
      }
      if (mergedRefs.length > 64) {
        return rejectUnprovableBasis(
          `closure-cap-exceeded: ${observedDependencyRefs.length} lock-time anchors + ${mergedRefs.length - observedDependencyRefs.length} canonical-distinct extraction refs = ${mergedRefs.length} > contract cap 64 (basis sourceRefs ≤64) — complete frozen closure refused over silent truncation`,
          `依赖闭包超契约上限（${mergedRefs.length} > 64）——拒绝发布，不静默截断提取输入集`,
        );
      }
      const enrichedBasis = { ...generation.basis, draftSha256, sourceRefs: mergedRefs };

      // Gate 3: canonicalize subject identities per write slice before atomic transactional publish.
      const allSubjects = parsed.writes.flatMap((write) => write.subjects);
      const allPatches = parsed.writes.flatMap((write) => write.patches);
      const identity = resolveWorldSubjectIdentity(projectId, allSubjects, allPatches);
      if (identity.remaps.length > 0)
        getLogger().info(
          { projectId, toolId, remaps: identity.remaps },
          `${toolId}: subject id remapped to canonical/existing (dogfood R2 #91 identity gate)`,
        );
      const remapById = new Map(identity.remaps.map((r) => [r.from, r.to] as const));
      const subjectById = new Map(identity.subjects.map((s) => [s.id, s] as const));
      let patchOffset = 0;
      const resolvedWrites = parsed.writes.map((write) => {
        const patches = identity.patches.slice(patchOffset, patchOffset + write.patches.length);
        patchOffset += write.patches.length;
        const memberIds = new Set<string>();
        for (const subject of write.subjects)
          memberIds.add(remapById.get(subject.id) ?? subject.id);
        for (const patch of patches) memberIds.add(patch.subjectId);
        const subjects = [...memberIds].flatMap((id) => {
          const resolved = subjectById.get(id);
          return resolved === undefined ? [] : [resolved];
        });
        return { ...write, patches, subjects };
      });
      await native?.assertCurrent();
      // Only the allocated source-update native purpose accepts explicit source
      // annotations. The existing publication/SQL/receipt sequence is unchanged.
      const patchPositions = assertSourceUpdateAnnotationPublication(projectDir, parsed);
      if (parsed.sourceAnnotationCandidates?.length && !native)
        throw new Error('source-annotation-native-publication-required');
      const boundAnnotations =
        bindNativeWorldAnnotationCandidates(projectDir, parsed, dependencyChapterId, mergedRefs) ??
        parsed.sourceAnnotations;
      const boundPositions = boundAnnotations?.flatMap((row) =>
        [row.worldPatch?.target, row.worldPatchTime?.target].filter(
          (target): target is NonNullable<typeof target> => target !== undefined,
        ),
      );
      const seenSliceIds = new Set<string>();
      for (const w of resolvedWrites)
        assertWorldSliceAdmissibleForEpisode(
          projectId,
          w.slice.id,
          w.slice.episodeId,
          episodeId,
          seenSliceIds,
        );
      writerStarted = true;
      native?.markEffectStarted();
      const published = publishWorldGeneration(
        projectId,
        episodeId,
        resolvedWrites,
        generation.axisOutcomes,
        {
          basis: enrichedBasis,
          recipe: generation.recipe,
          captureSource: true,
          ...((boundPositions ?? patchPositions)?.length
            ? { capturePatchPositions: boundPositions ?? patchPositions }
            : {}),
          ...(boundAnnotations?.length ? { sourceAnnotations: boundAnnotations } : {}),
        },
      );
      if (published.transition === undefined)
        throw new Error('native-chapter-source-world-transition-missing');
      const mutation = {
        version: 1 as const,
        targets: [
          {
            kind: 'world-project' as const,
            projectId,
            before: nativeChapterWorldSource(published.transition.before),
            after: nativeChapterWorldSource(published.transition.after),
          },
        ],
      };
      sendWorldChanged({ projectId, kind: 'backfill' });
      await native?.recordSourceMutation(mutation);
      const patchCount = parsed.writes.reduce((n, w) => n + w.patches.length, 0);
      const subjectCount = parsed.writes.reduce((n, w) => n + w.subjects.length, 0);
      postPublishWorldSimV2 = { generation: published.generation, writes: resolvedWrites };
      return {
        title: `${toolId}: generation ${episodeId} #${published.generation}`,
        output: published.zeroEvent
          ? `已发布零事件生成 ${episodeId} #${published.generation}（合法空结果：撤销旧 membership ${published.withdrawnSliceCount} slice，amendment 保留 ${published.amendmentsPreserved} 条）。`
          : `已发布整章生成 ${episodeId} #${published.generation}（${parsed.writes.length} slice / ${patchCount} patch；撤销旧 membership ${published.withdrawnSliceCount} slice，amendment 保留 ${published.amendmentsPreserved} 条）。`,
        metadata: {
          ok: true,
          published: true,
          generationStatus: 'published',
          generation: published.generation,
          episodeId,
          zeroEvent: published.zeroEvent,
          writeCount: parsed.writes.length,
          patchCount,
          subjectCount,
          subjectRemapCount: identity.remaps.length,
          dependencyRefCount: mergedRefs.length,
          withdrawnSliceCount: published.withdrawnSliceCount,
          amendmentsPreserved: published.amendmentsPreserved,
          axisOutcomes: generation.axisOutcomes,
          ...(published.rippleImpact ? { diagnosticSource: published.rippleImpact.after } : {}),
          nativeChapterSourceMutation: mutation,
          ...(published.patchBindings ? { nativeWorldPatchBindings: published.patchBindings } : {}),
        },
        ...effectApplied(`${toolId}:generation-publication`),
      };
    });
    if (postPublishWorldSimV2) {
      try {
        handlePostWorldGenerationPublishWorldSimV2({
          projectId,
          projectDir,
          episodeId,
          ...postPublishWorldSimV2,
        });
      } catch (hookErr) {
        getLogger().warn(
          {
            err: hookErr instanceof Error ? hookErr.message : String(hookErr),
            projectId,
            toolId,
            episodeId,
          },
          `${toolId}: post-publish worldSimV2 hook failed cleanly (non-blocking)`,
        );
      }
      void import('../../graphRag/applicationProduction')
        .then((m) =>
          m.scheduleBestEffortSdkNwmPostWriteRefresh?.({
            projectPath: projectDir,
            reason: `publish_world_generation:${episodeId}`,
          }),
        )
        .catch(() => undefined);
    }
    return response;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectId, toolId, episodeId },
      `${toolId} generation publish failed`,
    );
    const metadata: Record<string, unknown> = {
      ok: false,
      reason: 'write_failed',
      error: msg,
      episodeId,
    };
    if (!writerStarted)
      Object.assign(metadata, {
        applied: false,
        nativeLeafDisposition: { status: 'failed-no-effect' },
      });
    return { title: toolId, output: `整章生成发布失败: ${msg}`, metadata };
  }
}

export const writeWorldEventsHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  if (
    params !== null &&
    typeof params === 'object' &&
    !Array.isArray(params) &&
    'generation' in params &&
    'writes' in params
  ) {
    return publishWorldGenerationHandler(params, projectDir);
  }
  return writeWorldHandler('write_world_events', 'derived')(ctx);
};

export const amendWorldStateHandler: ToolHandler = writeWorldHandler(
  'amend_world_state',
  'amendment',
);

function readOptionalStoryTime(
  v: unknown,
  toolId: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    return { ok: false, error: `${toolId}: 'at' must be an integer storyTime ordinal` };
  }
  if (v < 0) {
    return { ok: false, error: `${toolId}: 'at' must be non-negative` };
  }
  return { ok: true, value: v };
}

export const queryCognitionHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  const rawSubjectId = params.characterSubjectId;
  if (typeof rawSubjectId !== 'string' || rawSubjectId.length === 0) {
    return invalidParams(
      'query_cognition',
      "'characterSubjectId' is required (non-empty string — the character subject id)",
      'cognition',
    );
  }
  const characterSubjectId = rawSubjectId;

  const atParse = readOptionalStoryTime(params.at, 'query_cognition');
  if (!atParse.ok) return invalidParams('query_cognition', atParse.error, 'cognition');
  const at = atParse.value;

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('query_cognition', 'cognition');

  try {
    const scope = await NarrativeReadScope.open(projectId, ctx);
    if (scope.context.t.kind === 'actual-ordinal-bound') {
      if (at !== undefined) throw new Error('actual-world-numeric-cut-unqualified');
      return await readActualWorld(ctx, scope, {
        subjectIds: requestedWorldSubjects(projectId, [characterSubjectId]),
        axis: 'cognitive',
      });
    }
    const qualified = await readQualifiedWorld(projectId, ctx, {
      at,
      subjectIds: [characterSubjectId],
      axis: 'cognitive',
      scope,
    });
    const patches = qualified.patches;
    await qualified.scope.revalidate();
    qualified.scope.assertSourcesCurrent();
    const cognition = getCognitionAtTime(patches, characterSubjectId, qualified.at);
    const isEmpty = Object.keys(cognition).length === 0;
    const atLabel = `storyTime ${qualified.at}`;
    return {
      title: `query_cognition: ${characterSubjectId}`,
      output:
        (isEmpty
          ? `## ${characterSubjectId} 在 ${atLabel} 的认知\n_暂无认知状态数据（该角色在该 storyTime 前无认知轴 patches）。_`
          : `## ${characterSubjectId} 在 ${atLabel} 的认知\n\`\`\`json\n${JSON.stringify(cognition, null, 2)}\n\`\`\``) +
        qualificationNote(qualified),
      metadata: {
        ok: true,
        characterSubjectId,
        at: qualified.at,
        cognition,
        qualification: qualified.diagnostics,
        completeness: qualified.completeness,
        domain: qualified.domain,
        narrativeReadUsage: qualifiedWorldUsage(qualified, 'cognition'),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId, characterSubjectId }, 'query_cognition failed');
    return {
      title: 'query_cognition',
      output: `认知查询失败: ${msg}`,
      metadata: {
        ok: false,
        reason: 'cognition_query_failed',
        error: msg,
        narrativeReadUsage: unavailableNarrativeReadUsage('cognition', 'cognition_query_failed'),
      },
    };
  }
};

export const queryCognitionGraphHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  const atParse = readOptionalStoryTime(params.at, 'query_cognition_graph');
  if (!atParse.ok) return invalidParams('query_cognition_graph', atParse.error, 'cognition');
  const at = atParse.value;

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('query_cognition_graph', 'cognition');

  try {
    const scope = await NarrativeReadScope.open(projectId, ctx);
    if (scope.context.t.kind === 'actual-ordinal-bound') {
      if (at !== undefined) throw new Error('actual-world-numeric-cut-unqualified');
      return await readActualWorld(ctx, scope, { axis: 'cognitive' });
    }
    const ceiling =
      scope.context.t.kind === 'ordinal-bound'
        ? Math.min(at ?? scope.context.t.ceiling, scope.context.t.ceiling)
        : at;
    const selection = () => listWorldPatches(projectId, undefined, ceiling, 'cognitive');
    const selected = selection();
    const qualified = await readQualifiedWorld(projectId, ctx, { at, axis: 'cognitive', scope });
    const patches = qualified.patches;
    await qualified.scope.revalidate();
    qualified.scope.assertSourcesCurrent();
    const storyTime = qualified.at;
    const scene: SceneNode = {
      id: '__cognition_graph_query__',
      storyTime,
      presentationOrder: { chapter: 0, pos: 0 },
      role: 'normal',
      lineTags: [],
    };
    const cognition = compileCognitionForScene(scene, patches);
    const characterCount = cognition ? Object.keys(cognition).length : 0;
    const result = {
      title: `query_cognition_graph (storyTime ${storyTime}, ${characterCount} character(s))`,
      output:
        characterCount > 0
          ? `## storyTime ${storyTime} 的角色认知图\n\`\`\`json\n${JSON.stringify(cognition, null, 2)}\n\`\`\``
          : `storyTime ${storyTime} 前无角色认知数据。`,
      metadata: {
        ok: true,
        at: storyTime,
        characterCount,
        cognition: cognition ?? {},
        qualification: qualified.diagnostics,
        completeness: qualified.completeness,
        domain: qualified.domain,
        narrativeReadUsage: qualifiedWorldUsage(qualified, 'cognition'),
      },
    };
    const previousDelivery = ctx.assertSourceOccurrenceDelivery;
    ctx.assertSourceOccurrenceDelivery = () => {
      previousDelivery?.();
      scope.assertSourcesCurrent();
    };
    if (qualified.completeness !== 'qualified-sources') return result;
    return researchArchiveRead(
      ctx,
      'query_cognition_graph',
      result,
      'qualified-cognition-query:v1',
      { scope: scope.archiveReadBasis(), selection: selected, patches },
      () => {
        scope.assertArchiveSourcesCurrent();
        if (JSON.stringify(selection()) !== JSON.stringify(selected))
          throw new Error('archive-cognition-selection-changed');
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId }, 'query_cognition_graph failed');
    return {
      title: 'query_cognition_graph',
      output: `认知图查询失败: ${msg}`,
      metadata: {
        ok: false,
        reason: 'cognition_graph_query_failed',
        error: msg,
        narrativeReadUsage: unavailableNarrativeReadUsage(
          'cognition',
          'cognition_graph_query_failed',
        ),
      },
    };
  }
};

export const buildWorldSnapshotHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  // Fixed read mode never reaches materialization/publication. Other values do
  // not downgrade the ordinary effect path and are rejected by this handler.
  if (params.readOnly !== undefined && params.readOnly !== true)
    return invalidParams(
      'build_world_snapshot',
      'readOnly must be literal true when present',
      'world',
    );

  const { readOnly: _readOnly, ...request } = params;
  let parsed: BuildWorldSnapshotRequest;
  try {
    parsed = buildWorldSnapshotRequestSchema.parse(request);
  } catch (err) {
    return invalidParams(
      'build_world_snapshot',
      err instanceof Error ? err.message : String(err),
      'world',
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('build_world_snapshot', 'world');

  try {
    const requestedTimes = parsed.ats ?? (parsed.at === undefined ? [] : [parsed.at]);
    const scope = await NarrativeReadScope.open(projectId, ctx);
    if (scope.context.t.kind === 'actual-ordinal-bound') {
      if (requestedTimes.length) throw new Error('actual-world-numeric-cut-unqualified');
      return await readActualWorld(ctx, scope, {
        attrs: parsed.attrs,
        projection: parsed.projection,
      });
    }
    const snapshotAt = requestedTimes.length ? Math.max(...requestedTimes) : undefined;
    const qualified = await readQualifiedWorld(projectId, ctx, {
      at: snapshotAt,
      attrs: parsed.attrs,
      maxPatches: DEFAULT_WORLD_READ_MAX_PATCHES,
      allowPartial: true,
      captureProjection: true,
      scope,
    });
    const readAmendmentOverlayFn = resolveReadAmendmentOverlayFn();
    const overlayResult = readAmendmentOverlayFn
      ? await readAmendmentOverlayFn(projectId, ctx, {
          at: snapshotAt,
          attrs: parsed.attrs,
          maxPatches: DEFAULT_WORLD_READ_MAX_PATCHES,
          scope: qualified.scope,
        })
      : undefined;
    const amendmentOverlay = qualified.amendmentOverlay ?? overlayResult?.amendmentOverlay ?? [];
    await qualified.scope.revalidate();
    qualified.scope.assertSourcesCurrent();
    const observed = readWithWorldSourceProjection(projectId, () => {
      if (parsed.projection === 'cognition' || parsed.projection === 'presence') {
        const patches = qualified.patches.filter((patch) =>
          parsed.projection === 'cognition'
            ? patch.axis === 'cognitive'
            : patch.axis === 'cognitive' || patch.axis === 'physical',
        );
        const atLabel = `storyTime ${qualified.at}`;
        if (parsed.projection === 'cognition') {
          const snapshot = buildCognitionSnapshot(patches, parsed.subjectCap);
          const cognitiveAmendments = amendmentOverlay.filter(
            (patch) => patch.axis === 'cognitive',
          );
          const effectiveStateWithAmendments = buildCognitionSnapshot(
            [...patches, ...cognitiveAmendments],
            parsed.subjectCap,
          );
          if (snapshot === undefined) {
            return {
              title: 'build_world_snapshot (cognition)',
              output: `暂无认知状态数据（${atLabel} 前无 cognitive patches）。`,
              metadata: {
                ok: true,
                projection: 'cognition',
                at: qualified.at,
                characterCount: 0,
                snapshot: null,
                amendmentOverlay,
                effectiveStateWithAmendments: effectiveStateWithAmendments ?? null,
              },
            };
          }
          return {
            title: `build_world_snapshot (cognition, ${snapshot.characters.length} character(s))`,
            output: `## ${atLabel} 角色认知快照\n\`\`\`json\n${JSON.stringify(snapshot, null, 2)}\n\`\`\``,
            metadata: {
              ok: true,
              projection: 'cognition',
              at: qualified.at,
              characterCount: snapshot.characters.length,
              snapshot,
              amendmentOverlay,
              effectiveStateWithAmendments: effectiveStateWithAmendments ?? null,
            },
          };
        }
        const signals = buildPresenceSignal(patches);
        return {
          title: `build_world_snapshot (presence, ${signals.length} signal(s))`,
          output:
            signals.length > 0
              ? `## ${atLabel} 在场性预筛信号\n${signals
                  .map(
                    (s) =>
                      `- ${s.characterSubjectId} @ storyTime ${s.storyTime}: fact ${s.factPath} 证据场 ${s.evidenceSceneId} ≠ 在场 ${s.presenceSceneId}`,
                  )
                  .join('\n')}`
              : `无在场性预筛信号（${atLabel}：无 evidenceSceneId cognitive / 无 physical 在场数据 / 无可疑）。`,
          metadata: {
            ok: true,
            projection: 'presence',
            at: qualified.at,
            count: signals.length,
            signals,
            amendmentOverlay,
          },
        };
      }

      const ats =
        parsed.ats !== undefined ? parsed.ats : parsed.at !== undefined ? [parsed.at] : [undefined];
      const snapshots = ats.map((at) =>
        buildWorldStateSnapshot(qualified.patches, Math.min(at ?? qualified.at, qualified.at), {
          subjectCap: parsed.subjectCap,
          attrs: parsed.attrs,
        }),
      );
      const snapshotsWithAmendments = ats.map((at) =>
        buildWorldStateSnapshot(
          [...qualified.patches, ...amendmentOverlay],
          Math.min(at ?? qualified.at, qualified.at),
          { subjectCap: parsed.subjectCap, attrs: parsed.attrs },
        ),
      );
      const effectiveStateWithAmendments =
        snapshotsWithAmendments[snapshotsWithAmendments.length - 1];
      const blocks = snapshots.map((snap) => {
        const head = `## storyTime ${snap.at ?? '最新'} 世界状态快照（${snap.subjects.length} subjects）`;
        if (snap.subjects.length === 0) return `${head}\n_该截断点前无已建立状态。_`;
        return `${head}\n${snap.subjects
          .map(
            (s) =>
              `- ${s.subjectId}: ${JSON.stringify(s.state)}${s.issueCount > 0 ? ` _⚠️ ${s.issueCount} issue(s)_` : ''}`,
          )
          .join('\n')}`;
      });
      if (amendmentOverlay.length > 0) {
        blocks.push(
          `### 修订覆盖层 (amendmentOverlay: ${amendmentOverlay.length})\n${amendmentOverlay
            .map(
              (a) =>
                `- [${a.storyTime}] ${a.subjectId}${a.path} (${a.op}) = ${JSON.stringify(a.value)}`,
            )
            .join('\n')}`,
        );
      }
      return {
        title: `build_world_snapshot (${snapshots.length} snapshot(s))`,
        output: blocks.join('\n\n'),
        metadata: {
          ok: true,
          projection: 'state',
          count: snapshots.length,
          snapshots,
          amendmentOverlay,
          effectiveStateWithAmendments,
          ...(snapshotsWithAmendments.length > 1 ? { snapshotsWithAmendments } : {}),
        },
      };
    });
    await qualified.scope.revalidate();
    qualified.scope.assertSourcesCurrent();
    // Compare genuine producer observations after the final async scope validation.
    // The captured cohort precedes candidate selection, so a newly eligible source
    // cannot appear between acquisition and delivery without invalidating this read.
    if (!qualified.sourceProjection) throw new Error('world-snapshot-projection-unavailable');
    const capturedProjection = nativeChapterWorldSource(qualified.sourceProjection).valueSha256;
    if (
      nativeChapterWorldSource(observed.source).valueSha256 !== capturedProjection ||
      nativeChapterWorldSource(readWorldSourceProjection(projectId)).valueSha256 !==
        capturedProjection
    )
      throw new Error('world-snapshot-projection-changed');
    return {
      ...observed.result,
      output: observed.result.output + qualificationNote(qualified),
      metadata: {
        ...observed.result.metadata,
        qualification: qualified.diagnostics,
        completeness: qualified.completeness,
        domain: qualified.domain,
        narrativeReadUsage: qualifiedWorldUsage(
          qualified,
          parsed.projection === 'cognition' ? 'cognition' : 'world',
        ),
        nativeChapterWorldSource: { projectId, ...nativeChapterWorldSource(observed.source) },
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId }, 'build_world_snapshot failed');
    return {
      title: 'build_world_snapshot',
      output: `快照查询失败: ${msg}`,
      metadata: {
        ok: false,
        reason: 'snapshot_failed',
        error: msg,
        narrativeReadUsage: unavailableNarrativeReadUsage(
          params.projection === 'cognition' ? 'cognition' : 'world',
          'snapshot_failed',
        ),
      },
    };
  }
};

/** Query materialized ChapterStateSummary records (bounded by episodeIds or index range). */
export const queryChapterSummaryHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  let parsed: QueryChapterSummaryRequest;
  try {
    parsed = queryChapterSummaryRequestSchema.parse(params);
  } catch (err) {
    return invalidParams('query_chapter_summary', err instanceof Error ? err.message : String(err));
  }
  const hasIds = (parsed.episodeIds?.length ?? 0) > 0;
  const hasFrom = parsed.fromIndex !== undefined;
  const hasTo = parsed.toIndex !== undefined;
  if (!hasIds && !hasFrom && !hasTo) {
    return invalidParams(
      'query_chapter_summary',
      '需提供 episodeIds 或 fromIndex/toIndex 之一作收窄（至少其一）',
    );
  }
  if (hasFrom !== hasTo) {
    return invalidParams('query_chapter_summary', 'fromIndex 与 toIndex 须成对提供');
  }
  if (hasFrom && hasTo) {
    if ((parsed.fromIndex as number) > (parsed.toIndex as number)) {
      return invalidParams('query_chapter_summary', 'fromIndex 不能大于 toIndex');
    }
    if (
      (parsed.toIndex as number) - (parsed.fromIndex as number) + 1 >
      QUERY_CHAPTER_SUMMARY_EPISODE_CAP
    ) {
      return invalidParams(
        'query_chapter_summary',
        `范围过大（${(parsed.toIndex as number) - (parsed.fromIndex as number) + 1} 章）：单次上限 ${QUERY_CHAPTER_SUMMARY_EPISODE_CAP} 章`,
      );
    }
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('query_chapter_summary');

  try {
    const scope = await NarrativeReadScope.open(projectId, ctx);
    const candidates = getDb().transaction(() =>
      listChapterSummaries(projectId, {
        episodeIds: parsed.episodeIds,
        fromIndex: parsed.fromIndex,
        toIndex: parsed.toIndex,
      }).map((candidate) => ({
        candidate,
        generation: readChapterSummaryGeneration(projectId, candidate.episodeId),
      })),
    )();
    const summaries = [];
    for (const { candidate, generation } of candidates) {
      const timeEligible =
        typeof scope.isSummaryTimeEligible === 'function'
          ? scope.isSummaryTimeEligible(candidate.storyTimeEnd)
          : (scope.context.pov.kind === 'author' &&
              (scope.context.t.kind === 'actual-ordinal-bound' ||
                scope.context.t.kind === 'unknown')) ||
            (scope.context.t.kind === 'ordinal-bound' &&
              candidate.storyTimeEnd !== null &&
              candidate.storyTimeEnd <= scope.context.t.ceiling);
      if (!timeEligible) {
        scope.exclude('summary-time-unverified-or-outside-t');
        continue;
      }
      if (await scope.qualifySummary(candidate.episodeId)) {
        if (
          !generation ||
          JSON.stringify(readChapterSummaryGeneration(projectId, candidate.episodeId)) !==
            JSON.stringify(generation) ||
          JSON.stringify(candidate.summary) !== JSON.stringify(JSON.parse(generation.summaryJson))
        )
          throw new Error('read-summary-candidate-generation-changed');
        summaries.push(candidate);
      }
    }
    await scope.revalidate();
    scope.assertSourcesCurrent();
    for (const summary of summaries) {
      const captured = candidates.find((item) => item.candidate.episodeId === summary.episodeId)!;
      const current = listChapterSummaries(projectId, { episodeIds: [summary.episodeId] })[0];
      if (
        JSON.stringify(current) !== JSON.stringify(summary) ||
        JSON.stringify(readChapterSummaryGeneration(projectId, summary.episodeId)) !==
          JSON.stringify(captured.generation)
      )
        throw new Error('read-summary-candidate-generation-changed');
    }
    const lines = summaries.map((r) => {
      const s = r.summary;
      const idx = r.episodeIndex !== null ? ` [#${r.episodeIndex}]` : '';
      const flags = [
        r.truncated ? '已截断' : '',
        s.degradedNote !== undefined ? `⚠ ${s.degradedNote}` : '',
      ]
        .filter(Boolean)
        .join('，');
      const header =
        `- ${r.episodeId}${idx} — 终态 ${s.characterEndStates.length} · 休眠 ${s.oracleDormant.length}` +
        ` · 关系 ${s.relationshipChanges.length} · 伏笔 ${s.foreshadowChanges.length}` +
        ` · 新实体 ${s.newEntities.length} · 未决 ${s.openPromises.length}` +
        ` · 下章回收 ${s.nextChapterPayoffs.length}（≈${r.tokenEstimate} tokens${flags ? `；${flags}` : ''}）`;
      const synopsis = typeof s.synopsis === 'string' ? s.synopsis.trim() : '';
      return synopsis ? `${header}\n  摘要：${synopsis}` : header;
    });
    const result = {
      title: `query_chapter_summary (${summaries.length})`,
      output:
        lines.length > 0
          ? `## 章节摘要\n${lines.join('\n')}`
          : '当前范围内没有可交付的合格摘要；缺少来源或披露证明的摘要未纳入。',
      metadata: {
        ok: true,
        count: summaries.length,
        summaries,
        qualification: scope.diagnostics,
        semanticVerification: 'unverified',
        narrativeReadUsage: narrativeReadUsage('world', scope.context, {
          status:
            Object.keys(scope.diagnostics.exclusions).length ||
            summaries.some((row) => row.truncated)
              ? 'partial'
              : 'available',
          gaps: [
            ...Object.keys(scope.diagnostics.exclusions),
            ...(summaries.some((row) => row.truncated) ? ['chapter-summary-truncated'] : []),
          ],
        }),
      },
    };
    const readSelection = () =>
      listChapterSummaries(projectId, {
        episodeIds: parsed.episodeIds,
        fromIndex: parsed.fromIndex,
        toIndex: parsed.toIndex,
      }).map((candidate) => ({
        candidate,
        generation: readChapterSummaryGeneration(projectId, candidate.episodeId),
      }));
    const previousDelivery = ctx.assertSourceOccurrenceDelivery;
    ctx.assertSourceOccurrenceDelivery = () => {
      previousDelivery?.();
      scope.assertSourcesCurrent();
    };
    if (Object.keys(scope.diagnostics.exclusions).length) return result;
    return researchArchiveRead(
      ctx,
      'query_chapter_summary',
      result,
      'qualified-chapter-summary-query:v1',
      { selection: candidates, qualification: scope.archiveReadBasis() },
      () => {
        scope.assertArchiveSourcesCurrent();
        if (JSON.stringify(readSelection()) !== JSON.stringify(candidates))
          throw new Error('archive-summary-selection-changed');
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId }, 'query_chapter_summary failed');
    return {
      title: 'query_chapter_summary',
      output: `章节摘要查询失败: ${msg}`,
      metadata: {
        ok: false,
        reason: 'list_failed',
        error: msg,
        narrativeReadUsage: unavailableNarrativeReadUsage('world', 'list_failed'),
      },
    };
  }
};

export async function publishWorldGenerationForBackfill(
  projectDir: string,
  req: PublishWorldGenerationRequest,
): Promise<{
  published: boolean;
  generation?: number;
  generationStatus?: 'published' | 'failed' | 'rejected';
  detail?: string;
}> {
  assertNotShowcaseSandboxWrite(projectDir);
  const preProjectId = resolveProjectId(projectDir);
  if (preProjectId) assertNotShowcaseSandboxWrite({ projectId: preProjectId, projectDir });
  const native = await assertNativeChapterSourceCurrent(projectDir);
  const sanitizedParams: PublishWorldGenerationRequest =
    !native && req.sourceAnnotationCandidates?.length
      ? (() => {
          const { sourceAnnotationCandidates: _omitted, ...rest } = req;
          return rest;
        })()
      : req;
  const result = await publishWorldGenerationHandler(sanitizedParams, projectDir);
  const meta = (result.metadata ?? {}) as Record<string, unknown>;
  const rawStatus = meta.generationStatus;
  const generationStatus =
    rawStatus === 'published' || rawStatus === 'failed' || rawStatus === 'rejected'
      ? rawStatus
      : undefined;
  return {
    published: meta.published === true,
    ...(typeof meta.generation === 'number' ? { generation: meta.generation } : {}),
    ...(generationStatus !== undefined ? { generationStatus } : {}),
    detail: result.output,
  };
}

export const materializeChapterSummaryHandler: ToolHandler = async ({ params, projectDir }) => {
  let parsed: MaterializeChapterSummaryRequest;
  try {
    parsed = materializeChapterSummaryRequestSchema.parse(params);
  } catch (err) {
    return invalidParams(
      'materialize_chapter_summary',
      err instanceof Error ? err.message : String(err),
      undefined,
      true,
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('materialize_chapter_summary', undefined, true);

  try {
    const result = await materializeChapterSummaryCore(projectId, projectDir, parsed.episodeId);
    const flags = [
      result.summary.truncated ? '已截断' : '',
      result.summary.degradedNote !== undefined ? `⚠ ${result.summary.degradedNote}` : '',
    ]
      .filter(Boolean)
      .join('，');
    return {
      title: `materialize_chapter_summary: ${parsed.episodeId}`,
      output:
        `已物化章节摘要 ${parsed.episodeId}（token≈${result.tokenEstimate}` +
        `${flags ? `；${flags}` : ''}；checkpoint ${result.checkpointCount} 个）。`,
      metadata: {
        ok: true,
        episodeId: parsed.episodeId,
        tokenEstimate: result.tokenEstimate,
        truncated: result.summary.truncated,
        checkpointCount: result.checkpointCount,
        summary: result.summary,
      },
      ...effectApplied('materialize_chapter_summary'),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectId, episodeId: parsed.episodeId },
      'materialize_chapter_summary failed',
    );
    return {
      title: 'materialize_chapter_summary',
      output: `章节摘要物化失败: ${msg}`,
      metadata: { ok: false, reason: 'materialize_failed', error: msg },
    };
  }
};

const customTableTriggerSchema = z.enum([
  'first_awakening_or_unlock',
  'major_breakthrough_or_upgrade',
  'structural_arc_boundary',
  'routine_delta',
]);

export const worldTableDefineParamsSchema = z.object({
  schema: customWorldTableDefSchema.optional(),
  tableDef: customWorldTableDefSchema.optional(),
  columnsShorthand: z.union([z.string().min(1), z.record(z.string(), z.string())]).optional(),
  rows: z.array(customTableRowSchema).optional(),
  initialRows: z.array(customTableRowSchema).optional(),
});

export const worldTableMutateParamsSchema = z
  .object({
    tableId: z.string().min(1),
    op: customTableOpSchema.optional(),
    ops: z.array(customTableOpSchema).min(1).optional(),
    storyTime: z.number().int().optional(),
    chapterId: z.string().min(1).optional(),
    episodeId: z.string().min(1).optional(),
    dryRun: z.boolean().optional(),
    allowDebt: z.boolean().optional(),
    allowHistoricalEdit: z.boolean().optional(),
    strict: z.boolean().optional(),
    trigger: customTableTriggerSchema.optional(),
  })
  .refine((v) => v.op !== undefined || (v.ops !== undefined && v.ops.length > 0), {
    message: '必须提供 op 或非空 ops 数组',
  });

export const worldTableQueryParamsSchema = z.object({
  tableId: z.string().min(1).optional(),
  atStoryTime: z.number().int().optional(),
  renderMode: z.enum(['auto', 'full', 'compact']).default('auto'),
  includeRadar: z.boolean().default(true),
});

function emitCustomWorldTableNotify(
  projectId: string,
  ownerSubjectId: string | undefined,
  storyTime: number | undefined,
): void {
  const isTimed = storyTime !== undefined && Number.isInteger(storyTime) && storyTime >= 0;
  sendWorldChanged({
    projectId,
    ...(isTimed
      ? { kind: 'slice-written' as const, sliceT: storyTime }
      : { kind: 'backfill' as const }),
    ...(ownerSubjectId ? { subjectIds: [ownerSubjectId] } : {}),
  });
}

function resolveContextStoryCeiling(ctx: {
  readContext?: import('@closure/shared-contracts').NativeReadContext;
}): {
  mode: 'live' | 'ordinal-bound' | 'actual-ordinal-bound' | 'unknown';
  ceiling?: number;
} {
  const rc = ctx.readContext;
  if (!rc) return { mode: 'live' };
  if (rc.t.kind === 'actual-ordinal-bound') return { mode: 'actual-ordinal-bound' };
  if (rc.t.kind === 'unknown') return { mode: 'unknown' };
  return { mode: 'ordinal-bound', ceiling: storyTimeCeiling(rc.t) };
}

async function loadWorldTableAdultScope(projectDir: string) {
  let docForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    docForTrack = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    docForTrack = null;
  }
  return collectProjectAdultIsolationScope(projectDir, docForTrack);
}

export const worldTableDefineHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const rawRecord = params && typeof params === 'object' ? params : {};
  let parsedDef: CustomWorldTableDef;
  let initialRows: CustomTableRow[] | undefined;

  try {
    const outer = worldTableDefineParamsSchema.parse(rawRecord);
    const rec = rawRecord as Record<string, unknown>;
    const {
      schema: _s,
      tableDef: _td,
      rows: _r,
      initialRows: _ir,
      columnsShorthand: _cs,
      ...flatRest
    } = rec;
    const rawCandidate = (outer.schema ?? outer.tableDef ?? flatRest) as Record<string, unknown>;
    let candidateDef: CustomWorldTableDefInput = rawCandidate as CustomWorldTableDefInput;
    const shorthand =
      outer.columnsShorthand ??
      (rawCandidate.columnsShorthand as string | Record<string, string> | undefined);
    if (shorthand !== undefined && !Array.isArray(rawCandidate.columns)) {
      const parsedCols = parseTableColumnsShorthand(shorthand);
      if (!parsedCols.ok)
        throw new Error(`columnsShorthand 解析失败：${parsedCols.errors.join('；')}`);
      candidateDef = { ...rawCandidate, columns: parsedCols.columns } as CustomWorldTableDefInput;
    }
    parsedDef = customWorldTableDefSchema.parse(candidateDef);
    initialRows = outer.rows ?? outer.initialRows;
  } catch (err) {
    return invalidParams(
      'world_table_define',
      err instanceof Error ? err.message : String(err),
      'world',
      true,
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('world_table_define', 'world', true);

  const runUnderLock = <T>(fn: () => Promise<T>): Promise<T> =>
    isProjectLockHeld(projectDir) ? fn() : withProjectLock(projectDir, fn);

  try {
    assertNotShowcaseSandboxWrite({ projectDir, projectId });
    return await runUnderLock(async () => {
      const allowAdult = resolveCreativeFieldAllowAdult(projectDir, readContext);
      if (!allowAdult) {
        const adultScope = await loadWorldTableAdultScope(projectDir);
        const ownerId =
          typeof parsedDef.ownerSubjectId === 'string' ? parsedDef.ownerSubjectId.trim() : '';
        const existingRaw = getCustomWorldTable(projectId, parsedDef.tableId, { allowAdult: true });
        const existingOwnerId =
          typeof existingRaw?.def?.ownerSubjectId === 'string'
            ? existingRaw.def.ownerSubjectId.trim()
            : '';
        if (
          (ownerId && adultScope.allHiddenIds.has(ownerId)) ||
          (existingOwnerId && adultScope.allHiddenIds.has(existingOwnerId)) ||
          (existingRaw &&
            valueContainsAdultSignal(existingRaw.def, adultScope.adultCustomCategoryIds)) ||
          valueContainsAdultSignal(
            { def: parsedDef, rows: initialRows },
            adultScope.adultCustomCategoryIds,
          )
        ) {
          return {
            title: 'world_table_define',
            output:
              '自定义系统表定义被双轨安全策略拒绝：当前全龄/公开轨禁止绑定或写入成人受限主体或内容。',
            isError: true,
            metadata: { ok: false, reason: 'dual-track-isolated' },
            ...effectNoOp('world_table_define', 'dual-track-isolated'),
          };
        }
      }

      const detail = upsertCustomWorldTable(projectId, parsedDef, initialRows);
      const renderedFull = renderCustomTableInline(detail.def, detail.rows, undefined, 'full');
      emitCustomWorldTableNotify(projectId, detail.def.ownerSubjectId, undefined);
      return {
        title: `world_table_define: ${detail.def.name} (${detail.tableId})`,
        output: `${renderedFull}\n\n（已定义自定义系统表 ${detail.tableId} v${detail.def.schemaVersion}，共 ${detail.rows.length} 行）`,
        metadata: {
          ok: true,
          tableId: detail.tableId,
          schemaVersion: detail.def.schemaVersion,
          def: detail.def,
          rows: detail.rows,
          renderedFull,
        },
        ...effectApplied('worldCustomTablesRepository:upsertCustomWorldTable'),
      };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectId, tableId: parsedDef.tableId },
      'world_table_define failed',
    );
    return {
      title: 'world_table_define',
      output: `自定义系统表定义失败: ${msg}`,
      metadata: { ok: false, reason: 'define_failed', error: msg },
    };
  }
};

export const worldTableMutateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir, readContext } = ctx;
  let parsed: z.infer<typeof worldTableMutateParamsSchema>;
  try {
    parsed = worldTableMutateParamsSchema.parse(params);
  } catch (err) {
    return invalidParams(
      'world_table_mutate',
      err instanceof Error ? err.message : String(err),
      'world',
      true,
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('world_table_mutate', 'world', true);

  const timeScope = resolveContextStoryCeiling(ctx);
  const storyTime = parsed.storyTime ?? timeScope.ceiling ?? 0;

  const executeMutate = async () => {
    const allowAdult = resolveCreativeFieldAllowAdult(projectDir, readContext, {
      ...(parsed.chapterId ? { targetChapterId: parsed.chapterId } : {}),
      ...(parsed.episodeId ? { targetEpisodeId: parsed.episodeId } : {}),
    });
    if (!allowAdult) {
      const adultScope = await loadWorldTableAdultScope(projectDir);
      const existingRaw = getCustomWorldTable(projectId, parsed.tableId, { allowAdult: true });
      const existingOwnerId =
        typeof existingRaw?.def?.ownerSubjectId === 'string'
          ? existingRaw.def.ownerSubjectId.trim()
          : '';
      if (
        (parsed.chapterId &&
          adultScope.adultChapterIds.has(parsed.chapterId.trim().replace(/\.md$/i, ''))) ||
        (parsed.episodeId && adultScope.adultEpisodeIds.has(parsed.episodeId.trim())) ||
        (existingOwnerId && adultScope.allHiddenIds.has(existingOwnerId)) ||
        (existingRaw &&
          valueContainsAdultSignal(existingRaw.def, adultScope.adultCustomCategoryIds)) ||
        valueContainsAdultSignal(parsed, adultScope.adultCustomCategoryIds)
      ) {
        return {
          title: `world_table_mutate: ${parsed.tableId} (rejected)`,
          output:
            '自定义系统表变更被双轨安全策略拒绝：目标表或变更载荷不在当前全龄/公开轨可见范围内。',
          isError: true,
          metadata: {
            ok: false,
            committed: false,
            dryRun: parsed.dryRun === true,
            reason: 'dual-track-isolated',
          },
          ...effectNoOp('world_table_mutate', 'dual-track-isolated'),
        };
      }
    }

    const res = mutateCustomWorldTable({
      projectId,
      tableId: parsed.tableId,
      op: parsed.op,
      ops: parsed.ops,
      storyTime,
      chapterId: parsed.chapterId,
      episodeId: parsed.episodeId,
      source: 'tool',
      dryRun: parsed.dryRun,
      allowDebt: parsed.allowDebt,
      allowHistoricalEdit: parsed.allowHistoricalEdit,
      strict: parsed.strict,
      trigger: parsed.trigger as CustomTableInlineTrigger | undefined,
    });

    if (!res.ok) {
      return {
        title: `world_table_mutate: ${parsed.tableId} (rejected)`,
        output: `自定义系统表变更未通过校验：${res.error ?? '未知约束冲突'}`,
        metadata: {
          ok: false,
          committed: false,
          dryRun: res.dryRun,
          reason: 'validation_failed',
          error: res.error,
          violations: res.violations,
          ...(res.rejectedOps ? { rejectedOps: res.rejectedOps } : {}),
          preview: res.preview,
          renderedFull: res.renderedFull,
          renderedCompact: res.renderedCompact,
          renderRecommendation: res.renderRecommendation,
        },
        ...effectNoOp('world_table_mutate', 'validation_failed'),
      };
    }

    const notes: string[] = [];
    if (res.clampedCells?.length) notes.push(`自动钳位 ${res.clampedCells.length} 项`);
    if (res.rejectedOps?.length) notes.push(`隔离 ${res.rejectedOps.length} 条违规操作`);
    const baseHud = res.renderRecommendation === 'full' ? res.renderedFull : res.renderedCompact;
    const hudText = notes.length ? `${baseHud}\n（${notes.join('；')}）` : baseHud;
    const okMeta = {
      ok: true,
      tableId: parsed.tableId,
      def: res.def,
      rows: res.rows,
      changes: res.changes,
      ...(res.partial ? { partial: true } : {}),
      ...(res.clampedCells?.length ? { clampedCells: res.clampedCells } : {}),
      ...(res.rejectedOps?.length ? { rejectedOps: res.rejectedOps } : {}),
      preview: res.preview,
      deltaRecord: res.deltaRecord,
      renderedFull: res.renderedFull,
      renderedCompact: res.renderedCompact,
      renderRecommendation: res.renderRecommendation,
    };

    if (res.dryRun || !res.committed) {
      return {
        title: `world_table_mutate: ${parsed.tableId} (dryRun)`,
        output: `[Dry-Run 模拟结果 — 未落盘]\n${hudText}`,
        metadata: { ...okMeta, committed: false, dryRun: true },
        ...effectNoOp('world_table_mutate', 'dry_run_or_not_committed'),
      };
    }

    emitCustomWorldTableNotify(projectId, res.def.ownerSubjectId, storyTime);
    return {
      title: `world_table_mutate: ${parsed.tableId}`,
      output: hudText,
      metadata: { ...okMeta, committed: true, dryRun: false, storyTime },
      ...effectApplied('worldCustomTablesRepository:mutateCustomWorldTable'),
    };
  };

  try {
    if (parsed.dryRun) {
      return await executeMutate();
    }
    assertNotShowcaseSandboxWrite({ projectDir, projectId });
    return await (isProjectLockHeld(projectDir)
      ? executeMutate()
      : withProjectLock(projectDir, executeMutate));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId, tableId: parsed.tableId }, 'world_table_mutate failed');
    return {
      title: 'world_table_mutate',
      output: `自定义系统表变更失败: ${msg}`,
      metadata: { ok: false, committed: false, reason: 'mutate_failed', error: msg },
    };
  }
};

export const worldTableQueryHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  let parsed: z.infer<typeof worldTableQueryParamsSchema>;
  try {
    parsed = worldTableQueryParamsSchema.parse(params);
  } catch (err) {
    return invalidParams(
      'query_world_tables',
      err instanceof Error ? err.message : String(err),
      'world',
    );
  }

  const projectId = resolveProjectId(projectDir);
  if (!projectId) return notRegistered('query_world_tables', 'world');

  const timeScope = resolveContextStoryCeiling(ctx);
  if (timeScope.mode === 'actual-ordinal-bound') {
    if (parsed.atStoryTime !== undefined) {
      return invalidParams(
        'query_world_tables',
        'actual-ordinal-bound 上下文不接受数字 storyTime 截断',
        'world',
      );
    }
    return {
      title: 'query_world_tables (0)',
      output: '当前处于实际时间序绑定（actual-ordinal-bound）上下文，自定义系统表数字切片不可用。',
      metadata: { ok: true, count: 0, tables: [], timeScope: 'actual-ordinal-bound' },
    };
  }
  if (timeScope.mode === 'unknown') {
    return {
      title: 'query_world_tables',
      output: '当前读取上下文时间边界未知（read-context-t-unknown），已阻断自定义系统表读取。',
      metadata: { ok: false, reason: 'read-context-t-unknown' },
    };
  }

  const effectiveAt =
    timeScope.ceiling !== undefined && parsed.atStoryTime !== undefined
      ? Math.min(parsed.atStoryTime, timeScope.ceiling)
      : (parsed.atStoryTime ?? timeScope.ceiling);

  try {
    const { isShowcaseSandboxTarget, resolveProjectEffectiveRatingTrack } = await import(
      '../../core/showcaseExecutionPolicy'
    );
    const { stripRestrictedTextBlocks } = await import('../../core/restrictedBlockSanitizer');
    const { collectAdultAssetCardIds } = await import('../worldIpc');
    const allowAdult =
      !isShowcaseSandboxTarget({ projectId, projectDir }) &&
      resolveProjectEffectiveRatingTrack(projectDir, { readContext: ctx.readContext }).allowAdult;
    if (!isDbOpen()) {
      if (parsed.tableId) {
        return {
          title: `query_world_tables: ${parsed.tableId} (not found)`,
          output: `未找到自定义系统表 '${parsed.tableId}'。`,
          metadata: { ok: false, reason: 'table_not_found', tableId: parsed.tableId },
        };
      }
      return {
        title: 'query_world_tables (0)',
        output: '当前项目尚未定义任何自定义系统表。',
        metadata: {
          ok: true,
          count: 0,
          allowAdult,
          tables: [],
          ...(effectiveAt !== undefined ? { atStoryTime: effectiveAt } : {}),
        },
      };
    }
    const trackOpts = allowAdult
      ? { allowAdult }
      : { allowAdult, adultSubjectIds: collectAdultAssetCardIds(projectDir) };
    const cleanText = (text: string): string =>
      allowAdult
        ? text
        : stripRestrictedTextBlocks(text, { stripAuthorOnly: false, stripAdultOnly: true });

    if (parsed.tableId) {
      const snapshot =
        effectiveAt !== undefined
          ? projectCustomWorldTableAtStoryTime(projectId, parsed.tableId, effectiveAt, trackOpts)
          : null;
      const detail = getCustomWorldTable(projectId, parsed.tableId, {
        ...(effectiveAt !== undefined ? { maxStoryTime: effectiveAt } : {}),
        ...trackOpts,
      });
      if ((effectiveAt !== undefined && !snapshot) || !detail) {
        return {
          title: `query_world_tables: ${parsed.tableId} (not found)`,
          output: `未找到自定义系统表 '${parsed.tableId}'。`,
          metadata: { ok: false, reason: 'table_not_found', tableId: parsed.tableId },
        };
      }
      const effDef = snapshot ? snapshot.def : detail.def;
      const effRows = snapshot ? snapshot.rows : detail.rows;
      const mode: 'full' | 'compact' = parsed.renderMode === 'auto' ? 'full' : parsed.renderMode;
      const schemaShorthand = cleanText(projectTableSchemaShorthand(effDef));
      const renderedFull = cleanText(renderCustomTableInline(effDef, effRows, undefined, 'full'));
      const renderedCompact = cleanText(
        renderCustomTableInline(effDef, effRows, undefined, 'compact'),
      );
      const hudOutput = `[schema] ${schemaShorthand}\n${mode === 'full' ? renderedFull : renderedCompact}`;
      const tableMeta = snapshot
        ? {
            projectId,
            tableId: snapshot.tableId,
            def: snapshot.def,
            rows: snapshot.rows,
            recentDeltas: detail.recentDeltas,
            asOf: snapshot,
          }
        : detail;
      return {
        title: cleanText(
          effectiveAt !== undefined
            ? `query_world_tables: ${effDef.name} (≤ storyTime ${effectiveAt})`
            : `query_world_tables: ${effDef.name}`,
        ),
        output: hudOutput,
        metadata: {
          ok: true,
          count: 1,
          ...(effectiveAt !== undefined ? { atStoryTime: effectiveAt } : {}),
          allowAdult,
          schemaShorthand,
          table: tableMeta,
          renderedFull,
          renderedCompact,
          hudOutput,
        },
      };
    }

    const summaries = listCustomWorldTables(projectId, trackOpts);
    if (summaries.length === 0) {
      return {
        title: 'query_world_tables (0)',
        output: '当前项目尚未定义任何自定义系统表。',
        metadata: {
          ok: true,
          count: 0,
          allowAdult,
          tables: [],
          ...(effectiveAt !== undefined ? { atStoryTime: effectiveAt } : {}),
        },
      };
    }

    const mode: 'full' | 'compact' = parsed.renderMode === 'auto' ? 'full' : parsed.renderMode;
    const entries: Array<{
      tableId: string;
      def: CustomWorldTableDef;
      rows: CustomTableRow[];
      schemaShorthand: string;
      hud: string;
      asOf?: ReturnType<typeof projectCustomWorldTableAtStoryTime>;
      updatedAt?: string;
    }> = [];
    for (const sum of summaries) {
      const snap =
        effectiveAt !== undefined
          ? projectCustomWorldTableAtStoryTime(projectId, sum.tableId, effectiveAt, trackOpts)
          : null;
      const detail =
        effectiveAt === undefined ? getCustomWorldTable(projectId, sum.tableId, trackOpts) : null;
      const eff = snap ?? detail;
      if (!eff) continue;
      const schemaShorthand = cleanText(projectTableSchemaShorthand(eff.def));
      entries.push({
        tableId: eff.tableId,
        def: eff.def,
        rows: eff.rows,
        schemaShorthand,
        ...(snap ? { asOf: snap } : { updatedAt: detail!.updatedAt }),
        hud: `[schema] ${schemaShorthand}\n${cleanText(renderCustomTableInline(eff.def, eff.rows, undefined, mode))}`,
      });
    }

    const radar =
      parsed.includeRadar && effectiveAt === undefined
        ? summarizeCustomWorldTablesForRadar(projectId, trackOpts)
        : undefined;

    const header =
      effectiveAt !== undefined
        ? `## 自定义系统表 (≤ storyTime ${effectiveAt}；共 ${entries.length} 张)`
        : `## 自定义系统表（实时；共 ${entries.length} 张）`;
    const body = entries.map((e) => e.hud).join('\n\n');

    return {
      title: `query_world_tables (${entries.length})`,
      output: cleanText(`${header}\n\n${body}`),
      metadata: {
        ok: true,
        count: entries.length,
        allowAdult,
        ...(effectiveAt !== undefined ? { atStoryTime: effectiveAt } : {}),
        tables: entries,
        ...(radar ? { radar } : {}),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId }, 'query_world_tables failed');
    return {
      title: 'query_world_tables',
      output: `自定义系统表查询失败: ${msg}`,
      metadata: { ok: false, reason: 'query_failed', error: msg },
    };
  }
};

export const worldSimReadHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const isSourceChanged =
    readContext?.h.kind === 'unavailable' &&
    typeof readContext.h.reason === 'string' &&
    readContext.h.reason.includes('source-changed');
  let allowColdStartZeroChapter = false;
  if (!readContext || (readContext.h.kind === 'unavailable' && !isSourceChanged)) {
    try {
      const { readReadContextProjectFacts } = await import('../../fs/readContextProjectFacts');
      const facts = readReadContextProjectFacts(projectDir);
      allowColdStartZeroChapter = !facts?.novelChapters || facts.novelChapters.length === 0;
    } catch {
      allowColdStartZeroChapter = false;
    }
  }

  if (!readContext && !allowColdStartZeroChapter) {
    return {
      title: 'world_sim_read',
      output: '本次阅读范围尚未确定或依据已变化。请通过作者问题选择目标章、视角与时间后再查证。',
      metadata: { ok: false, reason: 'read-context-missing', readContextStatus: 'unavailable' },
    };
  }
  if (readContext?.h.kind === 'unavailable' && !allowColdStartZeroChapter) {
    const rawReason = readContext.h.reason ?? 'unknown';
    return {
      title: 'world_sim_read',
      output: isSourceChanged
        ? '项目元数据已更新，当前旧会话的阅读范围已作废；请勿继续并行重试其他读工具，立即调用 ask_author（传 readContextChoices）重新确认阅读范围。'
        : `当前阅读范围不可用（${rawReason}）。请通过 ask_author 确认阅读范围后再查询。`,
      metadata: {
        ok: false,
        reason: isSourceChanged
          ? 'read-context-unavailable:source-changed'
          : `read-context-unavailable:${rawReason}`,
        readContextStatus: 'unavailable',
      },
    };
  }
  const effectiveReadContext =
    readContext && readContext.h.kind !== 'unavailable' ? readContext : undefined;
  if (effectiveReadContext && effectiveReadContext.pov.kind !== 'author') {
    return {
      title: 'world_sim_read',
      output:
        '世界模拟暗流与时钟仅支持作者视角（author POV）读取。请通过 ask_author 切换至作者视角后再试。',
      metadata: {
        ok: false,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      },
    };
  }

  try {
    const requestedEpisodeId =
      typeof params.episodeId === 'string' && params.episodeId.trim()
        ? params.episodeId.trim()
        : undefined;
    const requestedLimit =
      typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(100, Math.floor(params.limit)))
        : 30;

    // When chapter-bounded, clamp episodeId to the bounded horizon target unless explicitly inside horizon.
    let effectiveEpisodeId = requestedEpisodeId;
    if (effectiveReadContext?.h.kind === 'chapter-bounded') {
      const ordered = effectiveReadContext.presentationOrder.orderedEpisodeIds;
      const targetEpisodeId = effectiveReadContext.target.episodeId;
      if (!effectiveEpisodeId) {
        effectiveEpisodeId = targetEpisodeId;
      } else {
        const reqIdx = ordered.indexOf(effectiveEpisodeId);
        if (reqIdx === -1 || reqIdx > effectiveReadContext.h.targetOrdinal) {
          return {
            title: 'world_sim_read',
            output: `当前有界阅读范围不支持读取未来章节 ${effectiveEpisodeId} 的世界推演状态。`,
            metadata: {
              ok: false,
              reason: 'chapter-not-eligible',
              episodeId: effectiveEpisodeId,
              readContextStatus: 'unavailable',
            },
          };
        }
      }
    }

    const { readWorldSimSnapshotForAgent } = await import('../worldSimV2Ipc');
    const { isShowcaseSandboxTarget, resolveProjectEffectiveRatingTrack } = await import(
      '../../core/showcaseExecutionPolicy'
    );
    const { stripRestrictedTextBlocks } = await import('../../core/restrictedBlockSanitizer');
    const snap = readWorldSimSnapshotForAgent(projectDir, {
      ...(effectiveEpisodeId ? { episodeId: effectiveEpisodeId } : {}),
      limit: requestedLimit,
      readContext: effectiveReadContext,
    });
    if (!snap.ok) {
      return {
        title: 'world_sim_read',
        output: `世界模拟状态暂不可用：${snap.reason}`,
        metadata: { ok: false, reason: snap.reason },
      };
    }
    const allowAdult =
      !isShowcaseSandboxTarget({ projectId: snap.projectId, projectDir }) &&
      resolveProjectEffectiveRatingTrack(projectDir, {
        targetEpisodeId: effectiveEpisodeId ?? snap.targetEpisodeId,
        readContext: effectiveReadContext,
      }).allowAdult;

    const sections: string[] = [
      `# 世界模拟暗流与时钟（mode=${snap.effectiveAutonomyMode}，storyTimeDays=${snap.storyTimeDays}${snap.targetEpisodeId ? `，视界≤${snap.targetEpisodeId}` : ''}）`,
    ];
    if (snap.latestTick) {
      sections.push(
        `- 最近推演 Tick：${snap.latestTick.tickId}（asOf=${snap.latestTick.asOfEpisodeId ?? '未知'}，+${snap.latestTick.storyTimeDeltaDays}天）`,
      );
    }
    if (snap.actorClocks.length > 0) {
      sections.push(
        `## 角色私心时钟（${snap.actorClocks.length}）\n` +
          snap.actorClocks
            .map(
              (c) =>
                `- **${c.actorName}** (${c.actorId}, tier=${c.tier}): ${c.agendaTitle} | 公开立场=${c.publicStance} | 暗线=${c.privateScheme}${c.nextCollisionEpisodeId ? ` | 预计碰撞=${c.nextCollisionEpisodeId}` : ''}`,
            )
            .join('\n'),
      );
    }
    if (snap.factionClocks.length > 0) {
      sections.push(
        `## 势力世界钟（${snap.factionClocks.length}）\n` +
          snap.factionClocks
            .map(
              (f) =>
                `- **${f.title}** (${f.category}, ${f.segmentsFilled}/${f.segmentsTotal}, ${f.stageLabel}): 下阶段=${f.nextStageEffectSummary}`,
            )
            .join('\n'),
      );
    }
    if (snap.ripples.length > 0) {
      sections.push(
        `## 因果涟漪（${snap.ripples.length}）\n` +
          snap.ripples
            .map(
              (r) =>
                `- [${r.status}] ${r.originEventSummary}（来源=${r.originNodeId ?? 'world'}${r.targetNodeId ? ` → ${r.targetNodeId}` : ''}）`,
            )
            .join('\n'),
      );
    }
    if (snap.patches.length > 0) {
      sections.push(
        `## 暗流世界补丁（${snap.patches.length}）\n` +
          snap.patches
            .slice(0, 15)
            .map(
              (p) =>
                `- [${p.axis}] ${p.subjectId}.${p.fieldKey} = ${JSON.stringify(p.value)}${p.summary ? `（${p.summary}）` : ''}`,
            )
            .join('\n'),
      );
    }
    if (
      snap.actorClocks.length === 0 &&
      snap.factionClocks.length === 0 &&
      snap.ripples.length === 0 &&
      snap.patches.length === 0
    ) {
      sections.push('当前项目暂无活跃的世界模拟暗流、角色私心时钟或因果涟漪。');
    }

    const rawOutput = sections.join('\n\n');
    const safeOutput = allowAdult
      ? rawOutput
      : stripRestrictedTextBlocks(rawOutput, { stripAuthorOnly: false, stripAdultOnly: true });

    return {
      title: '世界模拟暗流与时钟',
      output: safeOutput,
      metadata: {
        ok: true,
        allowAdult,
        effectiveAutonomyMode: snap.effectiveAutonomyMode,
        storyTimeDays: snap.storyTimeDays,
        targetEpisodeId: snap.targetEpisodeId,
        actorClockCount: snap.actorClocks.length,
        factionClockCount: snap.factionClocks.length,
        rippleCount: snap.ripples.length,
        patchCount: snap.patches.length,
        edgeCount: snap.edges.length,
        actorClocks: snap.actorClocks,
        factionClocks: snap.factionClocks,
        ripples: snap.ripples,
        patches: snap.patches,
        edges: snap.edges,
        ...(snap.latestTick ? { latestTick: snap.latestTick } : {}),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectDir }, 'world_sim_read failed');
    return {
      title: 'world_sim_read',
      output: `世界模拟状态查询失败: ${msg}`,
      metadata: { ok: false, reason: 'world_sim_read_failed', error: msg },
    };
  }
};

let _focusedRepairTestDeps: Partial<FocusedRepairEngineDeps> | undefined;
export const setRequestWorldAmendmentEngineDepsForTest = (
  deps: Partial<FocusedRepairEngineDeps> | undefined,
): void => {
  _focusedRepairTestDeps = deps;
};

async function resolveChapterIdForFocusedAmendment(
  projectDir: string,
  input: FocusedWorldAmendmentBridgeInput,
): Promise<string | undefined> {
  if (input.chapterId?.trim()) return normalizeChapterIdParam(input.chapterId);
  let episodeId = input.slice?.id ? parseEpisodeIdFromSliceId(input.slice.id) : undefined;
  const projectId = episodeId ? null : resolveProjectId(projectDir);
  if (projectId) {
    const lastSliceId = listWorldPatches(projectId, input.subjectId).at(-1)?.sliceId;
    episodeId = lastSliceId ? parseEpisodeIdFromSliceId(lastSliceId) : undefined;
    if (!episodeId) {
      const latest = listWorldSlices(projectId).at(-1);
      episodeId =
        latest?.episodeId ?? (latest?.id ? parseEpisodeIdFromSliceId(latest.id) : undefined);
    }
  }
  if (!episodeId) return undefined;
  try {
    const { resolveChapterIdForEpisodeInProject } = await import('../../db/chapterChunkIndexer');
    return (await resolveChapterIdForEpisodeInProject(projectDir, episodeId)) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function requestWorldAmendmentViaFocusedRepair(
  input: FocusedWorldAmendmentBridgeInput,
  engineOverrides?: Partial<FocusedRepairEngineDeps>,
): Promise<FocusedWorldAmendmentBridgeResult> {
  const projectDir = path.resolve(input.projectPath);
  const base = { title: '请求修正世界状态', subjectId: input.subjectId };
  const fail = (
    mode: 'denied' | 'rejected',
    code: string,
    reason: string,
    output: string,
    extra?: Partial<FocusedWorldAmendmentBridgeResult>,
  ): FocusedWorldAmendmentBridgeResult => ({
    ...base,
    ok: false,
    mode,
    persisted: false,
    code,
    reason,
    output,
    ...extra,
  });
  if (isShowcaseSandboxTarget({ projectDir, projectPath: projectDir })) {
    return fail(
      'denied',
      'sandbox_blocked',
      'showcase-sandbox-readonly',
      '示范沙盒项目（00000）禁止修改或修补世界状态。',
    );
  }
  if (
    input.permissionMode === 'readonly' ||
    input.permissionMode === 'discussion' ||
    input.behaviorMode === 'discuss'
  ) {
    return fail(
      'denied',
      'readonly_or_discuss_mode',
      'readonly-or-discuss-mode',
      '当前处于只读或讨论模式，禁止执行世界状态修补。请切换至执行模式后再试。',
    );
  }
  const chapterId = await resolveChapterIdForFocusedAmendment(projectDir, input);
  if (!chapterId) {
    return fail(
      'rejected',
      'chapter_not_found',
      'missing-chapter-id',
      `未解析到目标章节（主体 ${input.subjectId}），请显式传入 chapterId 或对应切面后再试。`,
    );
  }
  const sessionTrack = resolveProjectEffectiveRatingTrack(projectDir, {
    readContext: input.readContext,
  });
  const targetTrack = resolveProjectEffectiveRatingTrack(projectDir, {
    targetChapterId: chapterId,
    readContext: input.readContext,
  });
  if (targetTrack.allowAdult && !sessionTrack.allowAdult) {
    return fail(
      'denied',
      'track_blocked',
      'cross-track-adult-chapter-denied',
      `当前会话处于公开全龄轨道，禁止跨轨读取或修补成人章节（${chapterId}）的世界状态。`,
    );
  }
  const execCtx = {
    projectPath: projectDir,
    allowAdult: sessionTrack.allowAdult && targetTrack.allowAdult,
  };
  const instruction = [
    `目标主体(${input.subjectId})：${input.problemDescription.trim()}`,
    input.slice ? `（切面：${input.slice.id}/${input.slice.title}）` : '',
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS);
  const { previewFocusedStateRepair, commitFocusedStateRepair } = await import(
    '../../runtime/sourceUpdates/focusedStateRepairEngine'
  );
  const deps = engineOverrides ?? _focusedRepairTestDeps;
  const preview = await previewFocusedStateRepair(
    {
      projectPath: projectDir,
      chapterId,
      instruction,
      ...(input.targetAxes?.length ? { targetAxes: [...input.targetAxes] } : {}),
    },
    execCtx,
    deps,
  );
  if (!preview.ok) {
    return fail(
      'rejected',
      preview.code,
      preview.reason,
      `世界状态沙盒试跑未通过（${preview.code}）：${preview.reason}`,
      {
        chapterId,
        ...(preview.diagnostics ? { diagnostics: preview.diagnostics } : {}),
      },
    );
  }
  if (input.permissionMode === 'suggest') {
    return {
      ...base,
      ok: true,
      mode: 'preview_only',
      persisted: false,
      title: '请求修正世界状态（建议预览）',
      chapterId: preview.chapterId,
      episodeId: preview.episodeId,
      summary: preview.summary,
      proposalId: preview.proposalId,
      baseWorldSha256: preview.baseWorldSha256,
      diffs: preview.diffs,
      output: `已生成世界状态修补沙盒预览（章节 ${preview.chapterId}，proposalId=${preview.proposalId}，共 ${preview.diffs.length} 项变更，建议模式下未落盘）：${preview.summary}`,
    };
  }
  if (input.permissionMode !== 'execution' && input.permissionMode !== 'auto') {
    return fail(
      'denied',
      'readonly_or_discuss_mode',
      'unauthorized-permission-mode',
      `当前权限模式（${String(input.permissionMode)}）不允许自动落盘世界状态修补。`,
    );
  }
  const doCommit = () =>
    commitFocusedStateRepair(
      {
        projectPath: projectDir,
        proposalId: preview.proposalId,
        expectedBaseWorldSha256: preview.baseWorldSha256,
      },
      execCtx,
      deps,
    );
  const committed = isProjectLockHeld(projectDir)
    ? await doCommit()
    : await withProjectLock(projectDir, doCommit);
  if (!committed.ok) {
    return fail(
      'rejected',
      committed.code,
      committed.reason,
      `世界状态修补提交未完成（${committed.code}）：${committed.reason}`,
      {
        chapterId: preview.chapterId,
        episodeId: preview.episodeId,
      },
    );
  }
  return {
    ...base,
    ok: true,
    mode: 'committed',
    persisted: true,
    chapterId: committed.chapterId,
    episodeId: preview.episodeId,
    summary: preview.summary,
    undoToken: committed.undoToken,
    beforeWorldSha256: committed.beforeWorldSha256,
    afterWorldSha256: committed.afterWorldSha256,
    appliedCount: committed.appliedCount,
    affectedSubjectIds: committed.affectedSubjectIds,
    diffs: preview.diffs,
    output: `已通过沙盒试跑并自动写入世界状态修补覆盖层（章节 ${committed.chapterId}，共 ${committed.appliedCount} 项，undoToken=${committed.undoToken}）：${preview.summary}`,
  };
}

if (typeof setFocusedWorldAmendmentBridge === 'function')
  setFocusedWorldAmendmentBridge((req) => requestWorldAmendmentViaFocusedRepair(req));
