import {
  worldPatchSchema,
  readContextTSchema,
  sameReadOrdinalDomain,
  BUILD_WORLD_SNAPSHOT_ATS_MAX,
  orderedChapterEpisodes,
  isSceneInEpisode,
  type CharacterBeliefView,
  type CognitionSnapshot,
  type EpisodeOutline,
  type PreflightStaleWarning,
  type PresenceSignal,
  type SceneGraph,
  type WorldPatch,
  type WorldStateSnapshot,
  type NativeReadContext,
  type PiNativeChapterSourceBasis,
} from '@closure/shared-contracts';
import { worldFieldClaimSchema } from '@closure/shared-contracts/contracts/world-field-evidence';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import type { NativeTurnReference } from '../types';
import {
  currentNativeChapterOperation,
  runResearchArchivePreparedRead,
} from './native-chapter-operation';
import { logger } from '../logger';

export type AntiSpoilerHorizonMode =
  'pre_chapter_baseline' | 'include_current_chapter' | 'include_current_draft';

export interface AntiSpoilerHorizonOptions {
  activeChapterOrdinal?: number;
  horizonMode?: AntiSpoilerHorizonMode;
  maxChapterOrdinal?: number;
  storyTimeEndByChapterOrdinal?:
    | Readonly<Record<number, number>>
    | ReadonlyArray<{ chapterOrdinal: number; storyTimeEnd: number | null | undefined }>;
}

export interface WorldQuerySession extends AntiSpoilerHorizonOptions {
  sessionId: string;
  abort: AbortSignal;
  readContext?: NativeReadContext;
  nativeTurnReference?: NativeTurnReference;
}
const qualifiedReadPatchSchema = worldPatchSchema.extend({
  path: worldFieldClaimSchema.shape.patch.shape.path,
});

type SourceObserver = (source: PiNativeChapterSourceBasis['world']) => void;
export type QueryOptions = AntiSpoilerHorizonOptions & {
  observeNativeSource?: SourceObserver;
  session?: WorldQuerySession;
  /** 允许 `partial-unverified` 等不完整投影优雅降级（记录警告而非直接抛错炸链）。 */
  allowPartial?: boolean;
  onDegraded?: (warning: PreflightStaleWarning) => void;
};

/** Compute anti-spoiler chapter horizon aligned to active chapter k (default pre-chapter k - 1). */
export function buildPreChapterAntiSpoilerHorizon(params: {
  episodeId?: string;
  episodeOutlines?: readonly EpisodeOutline[];
  sceneGraph?: SceneGraph;
  readContext?: NativeReadContext;
}): AntiSpoilerHorizonOptions {
  const sorted = orderedChapterEpisodes(params.episodeOutlines);
  let activeChapterOrdinal: number | undefined;
  if (params.episodeId && sorted?.length) {
    const idx = sorted.findIndex((ep) => ep.id === params.episodeId);
    if (idx >= 0) activeChapterOrdinal = idx + 1;
  }
  if (
    activeChapterOrdinal === undefined &&
    params.readContext?.h.kind === 'chapter-bounded' &&
    typeof params.readContext.target.targetOrdinal === 'number' &&
    (!params.episodeId || params.readContext.target.episodeId === params.episodeId)
  )
    activeChapterOrdinal = params.readContext.target.targetOrdinal + 1;
  if (activeChapterOrdinal === undefined) return {};
  const maxChapterOrdinal = Math.max(0, activeChapterOrdinal - 1);
  const storyTimeEndByChapterOrdinal: Record<number, number> = {};
  if (sorted && params.sceneGraph) {
    const context = { episodes: sorted };
    for (let i = 0; i < Math.min(sorted.length, maxChapterOrdinal); i += 1) {
      const ep = sorted[i]!;
      let maxStoryTime: number | undefined;
      for (const node of params.sceneGraph.nodes) {
        if (!isSceneInEpisode(node, ep.id, context)) continue;
        if (typeof node.storyTime === 'number' && Number.isFinite(node.storyTime))
          maxStoryTime =
            maxStoryTime === undefined ? node.storyTime : Math.max(maxStoryTime, node.storyTime);
      }
      if (maxStoryTime !== undefined) storyTimeEndByChapterOrdinal[i + 1] = maxStoryTime;
    }
  }
  return {
    activeChapterOrdinal,
    horizonMode: 'pre_chapter_baseline',
    maxChapterOrdinal,
    ...(Object.keys(storyTimeEndByChapterOrdinal).length ? { storyTimeEndByChapterOrdinal } : {}),
  };
}

export function resolveAntiSpoilerMaxChapterOrdinal(
  options?: Pick<
    AntiSpoilerHorizonOptions,
    'activeChapterOrdinal' | 'horizonMode' | 'maxChapterOrdinal'
  >,
): number | undefined {
  if (!options) return undefined;
  if (typeof options.maxChapterOrdinal === 'number' && Number.isFinite(options.maxChapterOrdinal))
    return Math.max(0, Math.trunc(options.maxChapterOrdinal));
  if (
    typeof options.activeChapterOrdinal !== 'number' ||
    !Number.isFinite(options.activeChapterOrdinal)
  )
    return undefined;
  const k = Math.trunc(options.activeChapterOrdinal);
  return options.horizonMode === 'include_current_chapter' ||
    options.horizonMode === 'include_current_draft'
    ? Math.max(0, k)
    : Math.max(0, k - 1);
}

function resolveEffectiveMaxChapterOrdinal(
  session: WorldQuerySession,
  options?: AntiSpoilerHorizonOptions,
): number | undefined {
  const fromOptions = resolveAntiSpoilerMaxChapterOrdinal(options);
  const fromSession = resolveAntiSpoilerMaxChapterOrdinal(session);
  if (fromOptions !== undefined && fromSession !== undefined) {
    return Math.min(fromOptions, fromSession);
  }
  return fromOptions ?? fromSession;
}

function resolveChapterStoryTimeCeiling(
  maxChapterOrdinal: number | undefined,
  mapping?: AntiSpoilerHorizonOptions['storyTimeEndByChapterOrdinal'],
): number | undefined {
  if (maxChapterOrdinal === undefined) return undefined;
  if (maxChapterOrdinal <= 0) return Number.NEGATIVE_INFINITY;
  if (!mapping) return undefined;
  let maxStoryTime: number | undefined;
  if (Array.isArray(mapping)) {
    for (const row of mapping) {
      if (
        row &&
        typeof row.chapterOrdinal === 'number' &&
        row.chapterOrdinal >= 1 &&
        row.chapterOrdinal <= maxChapterOrdinal &&
        typeof row.storyTimeEnd === 'number' &&
        Number.isFinite(row.storyTimeEnd)
      ) {
        maxStoryTime =
          maxStoryTime === undefined ? row.storyTimeEnd : Math.max(maxStoryTime, row.storyTimeEnd);
      }
    }
    return maxStoryTime;
  }
  for (const [rawOrd, end] of Object.entries(mapping)) {
    const ord = Number(rawOrd);
    if (
      Number.isFinite(ord) &&
      ord >= 1 &&
      ord <= maxChapterOrdinal &&
      typeof end === 'number' &&
      Number.isFinite(end)
    ) {
      maxStoryTime = maxStoryTime === undefined ? end : Math.max(maxStoryTime, end);
    }
  }
  return maxStoryTime;
}

/** Every node inherits the original author scope and the actual chain cancellation. */
function qualifiedSession(projectPath: string, session?: WorldQuerySession) {
  const current = session ?? currentNativeChapterOperation()?.readToolContext();
  if (!current) throw new Error('read-context-world-session-unavailable');
  current.abort.throwIfAborted();
  if (!current.readContext || !current.nativeTurnReference)
    throw new Error('read-context-world-scope-unavailable');
  return { ...current, projectPath };
}
function timeCeiling(
  session: WorldQuerySession,
  options?: AntiSpoilerHorizonOptions,
): number | undefined {
  const baseCeiling =
    session.readContext?.t.kind === 'ordinal-bound' ? session.readContext.t.ceiling : undefined;
  const maxChapterOrdinal = resolveEffectiveMaxChapterOrdinal(session, options);
  const chapterCeiling = resolveChapterStoryTimeCeiling(
    maxChapterOrdinal,
    options?.storyTimeEndByChapterOrdinal ?? session.storyTimeEndByChapterOrdinal,
  );
  if (baseCeiling !== undefined && chapterCeiling !== undefined) {
    return Math.min(baseCeiling, chapterCeiling);
  }
  return chapterCeiling ?? baseCeiling;
}
function matchesActualTime(
  value: unknown,
  time: Extract<NativeReadContext['t'], { kind: 'actual-ordinal-bound' }>,
): boolean {
  const parsed = readContextTSchema.safeParse(value);
  return (
    parsed.success &&
    parsed.data.kind === 'actual-ordinal-bound' &&
    parsed.data.point === time.point &&
    sameReadOrdinalDomain(parsed.data.ordinalDomainRef, time.ordinalDomainRef)
  );
}
async function query(projectPath: string, params: Record<string, unknown>, options?: QueryOptions) {
  const ctx = qualifiedSession(projectPath, options?.session);
  const maxChapterOrdinal = resolveEffectiveMaxChapterOrdinal(ctx, options);
  if (maxChapterOrdinal !== undefined && maxChapterOrdinal <= 0) {
    return undefined;
  }
  const ceiling = timeCeiling(ctx, options);
  if (ceiling === Number.NEGATIVE_INFINITY) {
    return undefined;
  }
  // Unknown time withholds the projection before any IO. It never means latest.
  if (ctx.readContext?.t.kind === 'unknown') return undefined;
  const actual = ctx.readContext?.t.kind === 'actual-ordinal-bound';
  if (!actual && ceiling === undefined && maxChapterOrdinal === undefined) return undefined;
  // Authored scene ordinals are not coordinates in an actual registered domain.
  if (actual && (params.at !== undefined || Array.isArray(params.ats))) return undefined;
  // 实际时间域有意不支持 presence 推断（worldStateHandlers:258 明确拒绝），跳过无谓 IPC 报错。
  if (actual && params.projection === 'presence') return undefined;
  const tool = registry.get('build_world_snapshot');
  if (!tool) throw new Error('read-context-world-producer-unavailable');
  const scoped: Record<string, unknown> = {
    ...params,
    readOnly: true,
    ...(maxChapterOrdinal !== undefined ? { maxChapterOrdinal } : {}),
  };
  if (!actual && ceiling !== undefined) {
    if (Array.isArray(params.ats))
      Object.assign(scoped, { ats: params.ats.map((at) => Math.min(at as number, ceiling)) });
    else
      Object.assign(scoped, {
        at: Math.min(typeof params.at === 'number' ? params.at : ceiling, ceiling),
      });
  }
  const result = await executeChainToolCall({
    tool,
    toolId: 'build_world_snapshot',
    params: scoped,
    ctx,
  });
  ctx.abort.throwIfAborted();
  const meta = result.metadata as Record<string, unknown> | undefined;
  if (!meta || meta.ok !== true) {
    const reason = String(meta?.reason ?? 'missing-result');
    if (
      options?.allowPartial &&
      (reason === 'actual-world-presence-unavailable' ||
        reason === 'world-field-response-budget' ||
        reason === 'partial-unverified' ||
        reason === 'project_not_registered')
    ) {
      options.onDegraded?.({
        code: `read-context-world-unavailable:${reason}`,
        message: `世界投影查询降级跳过（${reason}），已保留其余可用上下文继续`,
        source: 'degraded-query',
      });
      return undefined;
    }
    throw new Error(`read-context-world-unavailable:${reason}`);
  }
  if (
    ctx.readContext!.t.kind === 'actual-ordinal-bound' &&
    !matchesActualTime(meta.time, ctx.readContext!.t)
  )
    throw new Error('read-context-world-actual-time-mismatch');
  if (meta.completeness === 'partial-unverified') {
    if (!options?.allowPartial) throw new Error('read-context-world-incomplete-projection');
    options.onDegraded?.({
      code: 'read-context-world-incomplete-projection',
      message:
        '实际/章节时间域存在未完整核验来源（partial-unverified），已优雅降级携带可用状态继续',
      source: 'degraded-query',
    });
  }
  if (options?.observeNativeSource) {
    const source = meta.nativeChapterWorldSource as
      | { projectId?: unknown; valueSha256?: unknown }
      | undefined;
    if (typeof source?.projectId !== 'string' || typeof source.valueSha256 !== 'string')
      throw new Error('read-context-world-source-unavailable');
    options.observeNativeSource({
      state: 'present',
      projectId: source.projectId,
      valueSha256: source.valueSha256,
    });
  }
  return meta;
}
/** Raw patches are still source-qualified by the native handler; there is no legacy fallback. */
export async function fetchWorldPatchesViaTool(
  projectPath: string,
  session?: WorldQuerySession,
  options?: AntiSpoilerHorizonOptions,
): Promise<WorldPatch[] | undefined> {
  const ctx = qualifiedSession(projectPath, session);
  const maxChapterOrdinal = resolveEffectiveMaxChapterOrdinal(ctx, options);
  if (maxChapterOrdinal !== undefined && maxChapterOrdinal <= 0) return [];
  const at = timeCeiling(ctx, options);
  if (at === undefined) return undefined;
  if (at === Number.NEGATIVE_INFINITY) return [];
  const tool = registry.get('query_world_slice');
  if (!tool) throw new Error('read-context-world-producer-unavailable');
  const params: Record<string, unknown> = {
    withPatches: true,
    at,
    ...(maxChapterOrdinal !== undefined ? { maxChapterOrdinal } : {}),
  };
  const result = await runResearchArchivePreparedRead('query_world_slice', params, () =>
    executeChainToolCall({ tool, toolId: 'query_world_slice', params, ctx }),
  );
  ctx.abort.throwIfAborted();
  const meta = result.metadata as
    | {
        ok?: boolean;
        reason?: unknown;
        slices?: unknown;
        patches?: unknown;
        completeness?: unknown;
      }
    | undefined;
  if (meta?.ok !== true || (!Array.isArray(meta.patches) && !Array.isArray(meta.slices)))
    throw new Error(`read-context-world-unavailable:${String(meta?.reason ?? 'missing-slices')}`);
  if (meta.completeness === 'partial-unverified')
    throw new Error('read-context-world-incomplete-patches');
  const patches: WorldPatch[] = [];
  const groups = Array.isArray(meta.patches)
    ? [{ patches: meta.patches }]
    : (meta.slices as Array<{ chapterOrdinal?: unknown; patches?: unknown[] }>);
  for (const slice of groups) {
    if (!slice || !Array.isArray(slice.patches))
      throw new Error('read-context-world-invalid-slice');
    if (
      maxChapterOrdinal !== undefined &&
      typeof (slice as { chapterOrdinal?: unknown }).chapterOrdinal === 'number' &&
      (slice as { chapterOrdinal: number }).chapterOrdinal > maxChapterOrdinal
    ) {
      continue;
    }
    for (const patch of slice.patches) {
      const parsed = qualifiedReadPatchSchema.safeParse(patch);
      if (!parsed.success) throw new Error('read-context-world-invalid-patch');
      if (maxChapterOrdinal !== undefined && parsed.data.storyTime > at) continue;
      patches.push(parsed.data);
    }
  }
  return patches;
}
function state(value: unknown): WorldStateSnapshot | undefined {
  if (!value || typeof value !== 'object' || !Array.isArray((value as WorldStateSnapshot).subjects))
    throw new Error('read-context-world-invalid-snapshot');
  // Actual-domain fields carry their own time/provenance instead of a numeric at.
  return (value as WorldStateSnapshot).subjects.length || 'narrativeState' in value
    ? (value as WorldStateSnapshot)
    : undefined;
}

export interface TaskWorldMemory {
  scope?: Pick<NativeReadContext, 'h' | 't' | 'pov' | 'contextSha256'>;
  domain?: unknown;
  state?: unknown;
  cognition?: unknown;
  support?: unknown;
  evidence?: { text: string; sources: unknown };
  gaps: string[];
}
export const QUERY_STORY_TIMEOUT_MS = 18_000;
/** Same read context/tool gateway as writer self-check; cardIds are explicit refs, query is retrieval text. */
export async function fetchTaskWorldMemoryViaTool(
  projectPath: string,
  input: {
    cardIds: readonly string[];
    query: string;
    session?: WorldQuerySession;
    queryStoryTimeoutMs?: number;
  } & AntiSpoilerHorizonOptions,
): Promise<TaskWorldMemory> {
  if (!input.session && !currentNativeChapterOperation())
    return { gaps: ['writing-memory-native-scope-unavailable'] };
  const ctx = qualifiedSession(projectPath, input.session);
  const context = ctx.readContext!;
  const maxChapterOrdinal = resolveEffectiveMaxChapterOrdinal(ctx, input);
  const effectiveCeiling = timeCeiling(ctx, input);
  const result: TaskWorldMemory = {
    scope: { h: context.h, t: context.t, pov: context.pov, contextSha256: context.contextSha256 },
    gaps: [],
  };
  const subjects = [
    ...new Set([
      ...input.cardIds,
      ...(context.pov.kind === 'character' ? [context.pov.subjectId] : []),
    ]),
  ];
  const world = registry.get('query_world_slice');
  if (context.t.kind === 'unknown') result.gaps.push('writing-memory-time-unknown');
  else if (maxChapterOrdinal !== undefined && maxChapterOrdinal <= 0)
    result.gaps.push('writing-memory-pre-chapter-baseline');
  else if (!subjects.length) result.gaps.push('writing-memory-task-subjects-unrecorded');
  else if (!world) result.gaps.push('writing-memory-world-tool-unavailable');
  else {
    const boundAt =
      context.t.kind === 'actual-ordinal-bound'
        ? undefined
        : context.t.kind === 'ordinal-bound'
          ? (effectiveCeiling ?? context.t.ceiling)
          : effectiveCeiling;
    const params = {
      subjectIds: subjects,
      withPatches: true,
      ...(boundAt !== undefined && Number.isFinite(boundAt) ? { at: boundAt } : {}),
      ...(maxChapterOrdinal !== undefined ? { maxChapterOrdinal } : {}),
    };
    const reply = await runResearchArchivePreparedRead('query_world_slice', params, () =>
      executeChainToolCall({ tool: world, toolId: 'query_world_slice', params, ctx }),
    );
    ctx.abort.throwIfAborted();
    const meta = reply.metadata;
    if (meta?.ok !== true) result.gaps.push('writing-memory-world-unavailable');
    else if (
      context.t.kind === 'actual-ordinal-bound' &&
      (!matchesActualTime(meta.time, context.t) ||
        !matchesActualTime(
          (meta.narrativeState as { time?: unknown } | undefined)?.time,
          context.t,
        ))
    ) {
      result.gaps.push('writing-memory-actual-time-mismatch');
    } else {
      const memory = meta.memory as
        | { snapshot?: unknown; cognition?: unknown; support?: unknown; sourceSpanStatus?: unknown }
        | undefined;
      result.domain = meta.domain;
      result.state = meta.narrativeState ?? memory?.snapshot;
      result.cognition = memory?.cognition;
      result.support = meta.support ?? memory?.support;
      if (meta.completeness === 'partial-unverified')
        result.gaps.push('writing-memory-world-partial');
      if (memory?.sourceSpanStatus === 'generation-provenance-only')
        result.gaps.push('writing-memory-exact-source-spans-unavailable');
      const stateGaps = (meta.narrativeState as { gaps?: unknown } | undefined)?.gaps;
      if (Array.isArray(stateGaps))
        result.gaps.push(...stateGaps.filter((gap): gap is string => typeof gap === 'string'));
      if (!result.state) result.gaps.push('writing-memory-state-unrecorded');
    }
  }
  const story = registry.get('query_story');
  if (!input.query.trim()) result.gaps.push('writing-memory-task-query-empty');
  else if (maxChapterOrdinal !== undefined && maxChapterOrdinal <= 0) {
    // 第 1 章写前基线（maxChapterOrdinal = 0）：不检索后续已写章节正文，防回切重写时剧透污染。
  } else if (!story) result.gaps.push('writing-memory-story-tool-unavailable');
  else {
    const params = {
      query: input.query,
      k: 6,
      total_tokens: 2048,
      output_reserve: 128,
      ...(maxChapterOrdinal !== undefined ? { maxChapterOrdinal } : {}),
    };
    const timeoutMs = input.queryStoryTimeoutMs ?? QUERY_STORY_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const readPromise = runResearchArchivePreparedRead('query_story', params, () =>
        executeChainToolCall({ tool: story, toolId: 'query_story', params, ctx }),
      );
      readPromise.catch(() => {});
      const reply = await Promise.race([
        readPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('writing-memory-evidence-timeout'));
          }, timeoutMs);
        }),
      ]);
      ctx.abort.throwIfAborted();
      if (reply.metadata?.ok !== true) result.gaps.push('writing-memory-evidence-unavailable');
      else {
        result.evidence = { text: reply.output, sources: reply.metadata.sourceEvidence ?? {} };
        const sdk = (
          reply.metadata.diagnostics as { sdkNwm?: { state?: string; reason?: string } } | undefined
        )?.sdkNwm;
        if (sdk?.state !== 'ready')
          result.gaps.push(
            sdk?.state === 'index-required' || sdk?.state === 'unavailable'
              ? `sdk-nwm-${sdk.state}:${sdk.reason ?? 'unspecified'}`
              : sdk?.state === 'disabled'
                ? 'sdk-nwm-disabled'
                : 'sdk-nwm-status-unavailable',
          );
      }
    } catch (err) {
      if (!timedOut || ctx.abort.aborted) throw err;
      logger.warn(
        { sessionId: ctx.sessionId, timeoutMs, maxChapterOrdinal },
        'writing-memory-evidence-timeout',
      );
      result.gaps.push('writing-memory-evidence-timeout');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return result;
}
export function isGracefullyDegradableWorldError(
  err: unknown,
): { code: string; message: string } | undefined {
  if (err instanceof Error && err.name === 'AbortError') return undefined;
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg === 'read-context-world-incomplete-projection' ||
    msg.includes('actual-world-presence-unavailable') ||
    msg.includes('world-field-response-budget') ||
    msg.includes('project_not_registered')
  ) {
    return {
      code: msg,
      message: `世界查询降级处理（${msg}）`,
    };
  }
  return undefined;
}

function buildActualCognitionSnapshot(
  meta: Record<string, unknown>,
): (CognitionSnapshot & { narrativeState?: unknown }) | undefined {
  const ns = (meta.narrativeState ??
    (Array.isArray(meta.snapshots) && meta.snapshots[0] && typeof meta.snapshots[0] === 'object'
      ? (meta.snapshots[0] as Record<string, unknown>).narrativeState
      : undefined)) as Record<string, unknown> | undefined;
  if (!ns || typeof ns !== 'object') return undefined;
  const knowledge = Array.isArray(ns.knowledge) ? ns.knowledge : [];
  const fields =
    ns.fields && typeof ns.fields === 'object' && !Array.isArray(ns.fields)
      ? (ns.fields as Record<string, unknown>)
      : {};
  const evidenceOnly = Array.isArray(ns.evidenceOnly) ? ns.evidenceOnly : [];

  const byChar = new Map<string, CharacterBeliefView['facts']>();
  for (const row of knowledge) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const charId =
      typeof rec.characterCardId === 'string' && rec.characterCardId.length > 0
        ? rec.characterCardId
        : typeof rec.characterSubjectId === 'string' && rec.characterSubjectId.length > 0
          ? rec.characterSubjectId
          : undefined;
    if (!charId) continue;
    const claim =
      rec.claim && typeof rec.claim === 'object'
        ? (rec.claim as Record<string, unknown>)
        : undefined;
    const factPath =
      typeof claim?.path === 'string' && claim.path.length > 0
        ? claim.path
        : typeof rec.factPath === 'string' && rec.factPath.length > 0
          ? rec.factPath
          : '/knows/actual_claim';
    const rawStatus = claim?.status ?? rec.status;
    const status =
      rawStatus === 'believes_true' || rawStatus === 'believes_false' || rawStatus === 'suspects'
        ? rawStatus
        : factPath.includes('misunderstands')
          ? 'believes_false'
          : factPath.includes('suspects')
            ? 'suspects'
            : 'believes_true';
    const facts = byChar.get(charId) ?? [];
    facts.push({
      path: factPath,
      status,
      value: claim?.value ?? rec.claim ?? rec,
      hasReaderPerceivedLayer: rec.readerDisclosure !== undefined,
    });
    byChar.set(charId, facts);
  }
  const characters: CharacterBeliefView[] = Array.from(byChar.entries()).map(
    ([characterSubjectId, facts]) => ({
      characterSubjectId,
      facts,
    }),
  );
  if (characters.length === 0 && Object.keys(fields).length === 0 && evidenceOnly.length === 0) {
    return undefined;
  }
  return { characters, narrativeState: ns };
}

export async function fetchWorldStateSnapshotsViaTool(
  projectPath: string,
  ats: number[],
  opts?: QueryOptions & { subjectCap?: number; attrs?: string[] },
): Promise<(WorldStateSnapshot | undefined)[] | undefined> {
  if (!ats.length) return [];
  const unique = [...new Set(ats)];
  if (unique.length > BUILD_WORLD_SNAPSHOT_ATS_MAX)
    throw new Error(`read-context-world-batch-limit:${BUILD_WORLD_SNAPSHOT_ATS_MAX}-unique-times`);
  const ctx = qualifiedSession(projectPath, opts?.session);
  const maxChapterOrdinal = resolveEffectiveMaxChapterOrdinal(ctx, opts);
  if (maxChapterOrdinal !== undefined && maxChapterOrdinal <= 0) {
    return ctx.readContext?.t.kind === 'unknown' ? undefined : ats.map(() => undefined);
  }
  if (ctx.readContext?.t.kind === 'actual-ordinal-bound') {
    const actualParams: Record<string, unknown> = {
      ...(opts?.subjectCap !== undefined ? { subjectCap: opts.subjectCap } : {}),
      ...(opts?.attrs !== undefined ? { attrs: opts.attrs } : {}),
      projection: 'state',
    };
    try {
      const meta = await query(projectPath, actualParams, opts);
      if (meta === undefined) return undefined;
      const rawSnapshot =
        (Array.isArray(meta.snapshots) && meta.snapshots.length > 0
          ? meta.snapshots[0]
          : undefined) ??
        (meta.snapshot && typeof meta.snapshot === 'object' ? meta.snapshot : undefined) ??
        (meta.narrativeState ? { subjects: [], narrativeState: meta.narrativeState } : undefined);
      if (!rawSnapshot) return undefined;
      const resolved = state(rawSnapshot);
      return ats.map(() => resolved);
    } catch (err) {
      const degradable = opts?.allowPartial ? isGracefullyDegradableWorldError(err) : undefined;
      if (degradable) {
        logger.warn(
          { projectPath, err: degradable.code },
          'fetchWorldStateSnapshotsViaTool (actual) degraded',
        );
        opts?.onDegraded?.({
          code: degradable.code,
          message: degradable.message,
          source: 'degraded-query',
        });
        return undefined;
      }
      throw err;
    }
  }
  const toolParams: Record<string, unknown> = {
    ...(opts?.subjectCap !== undefined ? { subjectCap: opts.subjectCap } : {}),
    ...(opts?.attrs !== undefined ? { attrs: opts.attrs } : {}),
    projection: 'state',
    ats: unique,
  };
  let meta: Record<string, unknown> | undefined;
  try {
    meta = await query(projectPath, toolParams, opts);
  } catch (err) {
    const degradable = opts?.allowPartial ? isGracefullyDegradableWorldError(err) : undefined;
    if (degradable) {
      logger.warn(
        { projectPath, err: degradable.code },
        'fetchWorldStateSnapshotsViaTool degraded',
      );
      opts?.onDegraded?.({
        code: degradable.code,
        message: degradable.message,
        source: 'degraded-query',
      });
      return undefined;
    }
    throw err;
  }
  if (meta === undefined) return undefined;
  if (!Array.isArray(meta.snapshots) || meta.snapshots.length !== unique.length)
    throw new Error('read-context-world-incomplete-snapshots');
  const delivered = meta.snapshots;
  const snapshots = new Map(unique.map((at, index) => [at, state(delivered[index])]));
  const output = ats.map((at) => snapshots.get(at));
  return output;
}
export async function fetchWorldStateSnapshotViaTool(
  projectPath: string,
  at?: number,
  opts?: QueryOptions & { subjectCap?: number; attrs?: string[] },
): Promise<WorldStateSnapshot | undefined> {
  let meta: Record<string, unknown> | undefined;
  try {
    meta = await query(
      projectPath,
      {
        projection: 'state',
        at,
        ...(opts?.subjectCap !== undefined
          ? { subjectCap: opts.subjectCap }
          : { subjectCap: undefined }),
        ...(opts?.attrs !== undefined ? { attrs: opts.attrs } : { attrs: undefined }),
      },
      opts,
    );
  } catch (err) {
    const degradable = opts?.allowPartial ? isGracefullyDegradableWorldError(err) : undefined;
    if (degradable) {
      logger.warn({ projectPath, err: degradable.code }, 'fetchWorldStateSnapshotViaTool degraded');
      opts?.onDegraded?.({
        code: degradable.code,
        message: degradable.message,
        source: 'degraded-query',
      });
      return undefined;
    }
    throw err;
  }
  if (meta === undefined) return undefined;
  if (Array.isArray(meta.snapshots) && meta.snapshots.length >= 1) return state(meta.snapshots[0]);
  if (meta.snapshot && typeof meta.snapshot === 'object') return state(meta.snapshot);
  if (meta.narrativeState && typeof meta.narrativeState === 'object')
    return state({ subjects: [], narrativeState: meta.narrativeState });
  throw new Error('read-context-world-incomplete-snapshot');
}
export async function fetchCognitionSnapshotViaTool(
  projectPath: string,
  at?: number,
  opts?: QueryOptions,
): Promise<CognitionSnapshot | undefined> {
  let meta: Record<string, unknown> | undefined;
  try {
    meta = await query(projectPath, { projection: 'cognition', at }, opts);
  } catch (err) {
    const degradable = opts?.allowPartial ? isGracefullyDegradableWorldError(err) : undefined;
    if (degradable) {
      logger.warn({ projectPath, err: degradable.code }, 'fetchCognitionSnapshotViaTool degraded');
      opts?.onDegraded?.({
        code: degradable.code,
        message: degradable.message,
        source: 'degraded-query',
      });
      return undefined;
    }
    throw err;
  }
  if (meta === undefined) return undefined;
  if (meta.snapshot && typeof meta.snapshot === 'object') {
    const snapshot = meta.snapshot as CognitionSnapshot | undefined;
    if (!snapshot || !Array.isArray(snapshot.characters))
      throw new Error('read-context-world-invalid-cognition');
    return snapshot.characters.length ? snapshot : undefined;
  }
  if (meta.snapshot === null) {
    return buildActualCognitionSnapshot(meta);
  }
  return undefined;
}
export async function fetchPresenceSignalViaTool(
  projectPath: string,
  at?: number,
  opts?: QueryOptions,
): Promise<PresenceSignal[] | undefined> {
  const ctx = qualifiedSession(projectPath, opts?.session);
  if (ctx.readContext?.t.kind === 'actual-ordinal-bound') return undefined;
  let meta: Record<string, unknown> | undefined;
  try {
    meta = await query(projectPath, { projection: 'presence', at }, opts);
  } catch (err) {
    const degradable = opts?.allowPartial ? isGracefullyDegradableWorldError(err) : undefined;
    if (degradable) {
      logger.warn({ projectPath, err: degradable.code }, 'fetchPresenceSignalViaTool degraded');
      opts?.onDegraded?.({
        code: degradable.code,
        message: degradable.message,
        source: 'degraded-query',
      });
      return undefined;
    }
    throw err;
  }
  if (meta === undefined) return undefined;
  if (
    !Array.isArray(meta.signals) ||
    meta.signals.some(
      (signal) =>
        !signal ||
        typeof signal.characterSubjectId !== 'string' ||
        typeof signal.factPath !== 'string' ||
        typeof signal.evidenceSceneId !== 'string' ||
        typeof signal.presenceSceneId !== 'string' ||
        !Number.isFinite(signal.storyTime),
    )
  )
    throw new Error('read-context-world-invalid-presence');
  const maxChapterOrdinal = resolveEffectiveMaxChapterOrdinal(ctx, opts);
  const ceiling = timeCeiling(ctx, opts);
  const signals = meta.signals as PresenceSignal[];
  const filtered =
    maxChapterOrdinal !== undefined && ceiling !== undefined && Number.isFinite(ceiling)
      ? signals.filter((s) => s.storyTime <= ceiling)
      : signals;
  return filtered.length ? filtered : undefined;
}
