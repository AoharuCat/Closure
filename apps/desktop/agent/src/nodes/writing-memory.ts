import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PRELOAD_BLOCK_CHAR_QUOTAS,
  isSceneInEpisode,
  resolveChapterIdForEpisode,
  truncateCompactText,
  type BookDistributionProfile,
  type ChapterBrief,
  type EpisodeOutline,
  type NativeReadContext,
  type SceneGraph,
} from '@closure/shared-contracts';
import { chapterReviewContext } from '@closure/shared-contracts';
import { stripInternalEpistemicStateKeys } from '@closure/shared-contracts/agent-tools';
import type { RunSnapshot } from '../contracts/run';
import {
  buildPreChapterAntiSpoilerHorizon,
  fetchTaskWorldMemoryViaTool,
  type TaskWorldMemory,
} from './world-state-query';
import {
  extractChapterRuleOverrides,
  filterWorldMemoryForTargetChapter,
  loadDualTrackChapterRecordsSync,
  loadProjectWritingRulesSync,
} from '../writing-rules';
import { formatCompactPromptKv, serializePromptVar } from '../utils/compactPromptKv';

export interface SelectWritingMemoryPlanOptions {
  episodes?: readonly EpisodeOutline[];
  episodeCast?: readonly string[];
  episodeCharacterProgressions?: ReadonlyArray<{ characterId?: string }>;
  povCardId?: string;
  povSubjectId?: string;
  pinnedCardIds?: readonly string[];
}

export interface PrefetchedWorldMemoryProjection {
  stateDigest?: string;
  cognitionDigest?: string;
  presenceDigest?: string;
}

export interface WritingMemoryPacket {
  version: 1;
  authorPlan: {
    origin: 'author-plan-reference';
    goal?: string;
    ending?: string;
    constraints: { mustHide?: string; hintOnly?: string; doNotWrite?: string };
    scenes: ReturnType<typeof selectWritingMemoryPlan>['scenes'];
    connections: SceneGraph['edges'];
    promiseTasks: ChapterBrief['promiseTasks'];
  };
  actual: TaskWorldMemory;
  acceptedPromise: ReturnType<typeof chapterReviewContext>['actualInputs']['promise'];
  gaps: string[];
  /** write-chapter 预拉取的 world_state_snapshot / cognition_snapshot / presence_signal 紧凑投影（空则省略）。 */
  prefetchedWorld?: PrefetchedWorldMemoryProjection;
}

function appendUniqueIds(
  out: string[],
  seen: Set<string>,
  items?: readonly (string | undefined)[],
): void {
  if (!items) return;
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
}

/** Explicit references select identity; model/authored scene text selects the
 * semantic query. No name matching, invented causality or literary scoring. */
export function selectWritingMemoryPlan(
  graph: SceneGraph | undefined,
  episodeId: string | undefined,
  brief: ChapterBrief,
  options?: SelectWritingMemoryPlanOptions,
) {
  // The shared digest omits authored text and card references. Select the source
  // nodes with the same membership rule, then project only this packet's fields.
  const matchCtx = options?.episodes ? { episodes: options.episodes } : undefined;
  const selected = episodeId
    ? (graph?.nodes.filter((scene) => isSceneInEpisode(scene, episodeId, matchCtx)) ?? [])
    : [];
  const sceneIds = new Set(selected.map((scene) => scene.id));
  const cardIds: string[] = [];
  const seenCardIds = new Set<string>();
  appendUniqueIds(
    cardIds,
    seenCardIds,
    selected.flatMap((scene) => scene.assetRefs ?? []),
  );
  appendUniqueIds(cardIds, seenCardIds, options?.episodeCast);
  appendUniqueIds(
    cardIds,
    seenCardIds,
    (options?.episodeCharacterProgressions ?? []).map((p) => p.characterId),
  );
  appendUniqueIds(
    cardIds,
    seenCardIds,
    (brief.characterProgressions ?? []).map((p) => p.characterId),
  );
  appendUniqueIds(cardIds, seenCardIds, [options?.povCardId, options?.povSubjectId]);
  appendUniqueIds(cardIds, seenCardIds, options?.pinnedCardIds);

  return {
    cardIds,
    scenes: selected.map((scene) => ({
      id: scene.id,
      title: scene.title,
      summary: scene.summary,
      role: scene.role,
      outcomeType: scene.outcomeType,
      pacingRole: scene.pacingRole,
      lineTags: scene.lineTags,
      authoredOrdinal: scene.storyTime,
      timeQualification: 'author-plan-only' as const,
      assetRefs: scene.assetRefs ?? [],
    })),
    connections: (graph?.edges ?? []).filter(
      (edge) => sceneIds.has(edge.from) || sceneIds.has(edge.to),
    ),
    query: [brief.goal, brief.ending, ...selected.map((scene) => scene.summary ?? scene.title)]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1800),
  };
}
export function resolveTargetChapterIdFromRun(
  run: RunSnapshot,
  episodeId: string | undefined,
  chapters: readonly { id: string; sortOrder?: number; sort_order?: number }[],
): string {
  const enhancedTarget = run.artifacts['native_enhanced_chapter_target'];
  if (
    enhancedTarget &&
    typeof enhancedTarget === 'object' &&
    typeof (enhancedTarget as Record<string, unknown>).chapterId === 'string' &&
    (enhancedTarget as Record<string, string>).chapterId.trim()
  ) {
    return (enhancedTarget as Record<string, string>).chapterId.trim();
  }
  const creationPlan = run.artifacts['chapter_creation_plan'];
  if (
    creationPlan &&
    typeof creationPlan === 'object' &&
    typeof (creationPlan as Record<string, unknown>).stem === 'string' &&
    (creationPlan as Record<string, string>).stem.trim()
  ) {
    return (creationPlan as Record<string, string>).stem.trim();
  }
  const briefInput = run.artifacts['chapter_brief_input'];
  if (
    briefInput &&
    typeof briefInput === 'object' &&
    typeof (briefInput as Record<string, unknown>).chapterId === 'string' &&
    (briefInput as Record<string, string>).chapterId.trim()
  ) {
    return (briefInput as Record<string, string>).chapterId.trim();
  }
  if (episodeId) {
    const rawEpisodes = resolveEpisodeListFromArtifacts(run.artifacts);
    const mapped = resolveChapterIdForEpisode(
      rawEpisodes,
      chapters.map((c, idx) => ({
        id: c.id,
        sort_order:
          typeof c.sortOrder === 'number' && Number.isFinite(c.sortOrder)
            ? c.sortOrder
            : typeof c.sort_order === 'number' && Number.isFinite(c.sort_order)
              ? c.sort_order
              : idx,
      })),
      episodeId,
      undefined,
    );
    if (mapped) return mapped;
    return episodeId;
  }
  return '__target_chapter__';
}

function resolveReadContextFromArtifacts(
  artifacts: Readonly<Record<string, unknown>>,
): NativeReadContext | undefined {
  const rcWrapper = artifacts['read_context'];
  if (!rcWrapper || typeof rcWrapper !== 'object') return undefined;
  const ctx = (rcWrapper as { context?: unknown }).context;
  return ctx && typeof ctx === 'object' ? (ctx as NativeReadContext) : undefined;
}

function resolveEpisodeListFromArtifacts(
  artifacts: Readonly<Record<string, unknown>>,
): EpisodeOutline[] | undefined {
  const raw = artifacts['episode_outlines'];
  if (Array.isArray(raw)) return raw as EpisodeOutline[];
  if (raw && typeof raw === 'object' && Array.isArray((raw as { episodes?: unknown }).episodes)) {
    return (raw as { episodes: EpisodeOutline[] }).episodes;
  }
  return undefined;
}

function projectPrefetchedWorldArtifacts(
  artifacts: Readonly<Record<string, unknown>>,
  readContext: NativeReadContext | undefined,
): PrefetchedWorldMemoryProjection | undefined {
  // unknown 时间域严格禁止透出任何状态/认知/在场快照；第 1 章零世界数据时 Omission over Stub。
  if (readContext?.t.kind === 'unknown') return undefined;

  let stateDigest: string | undefined;
  const rawWorld = artifacts['world_state_snapshot'];
  if (rawWorld && typeof rawWorld === 'object') {
    const rec = rawWorld as {
      at?: unknown;
      subjects?: Array<{ subjectId?: unknown; state?: unknown }>;
      narrativeState?: { fields?: Record<string, unknown>; evidenceOnly?: unknown[] };
    };
    const lines: string[] = [];
    if (Array.isArray(rec.subjects) && rec.subjects.length > 0) {
      for (const s of rec.subjects.slice(0, 10)) {
        if (!s || typeof s.subjectId !== 'string') continue;
        const cleanState =
          s.state && typeof s.state === 'object' && !Array.isArray(s.state)
            ? stripInternalEpistemicStateKeys(s.state as Record<string, unknown>)
            : (s.state ?? {});
        lines.push(
          `- ${s.subjectId}: ${truncateCompactText(formatCompactPromptKv(cleanState), 140)}`,
        );
      }
    }
    const nsFields = rec.narrativeState?.fields;
    if (lines.length === 0 && nsFields && typeof nsFields === 'object') {
      for (const [k, v] of Object.entries(nsFields).slice(0, 10)) {
        lines.push(`- ${k}: ${truncateCompactText(formatCompactPromptKv(v ?? {}), 140)}`);
      }
    }
    if (
      lines.length === 0 &&
      Array.isArray(rec.narrativeState?.evidenceOnly) &&
      rec.narrativeState.evidenceOnly.length > 0
    ) {
      lines.push(`- 实际轨未定域证据 ${rec.narrativeState.evidenceOnly.length} 条`);
    }
    if (lines.length > 0) {
      const header =
        typeof rec.at === 'number'
          ? `【世界状态基线 @storyTime=${rec.at}】`
          : '【世界状态基线（章上限）】';
      stateDigest = truncateCompactText(
        `${header}\n${lines.join('\n')}`,
        PRELOAD_BLOCK_CHAR_QUOTAS.worldSnapshotDigest,
      );
    }
  }

  let cognitionDigest: string | undefined;
  const rawCog = artifacts['cognition_snapshot'];
  if (rawCog && typeof rawCog === 'object') {
    const rec = rawCog as {
      characters?: Array<{
        characterSubjectId?: unknown;
        facts?: Array<{
          path?: unknown;
          status?: unknown;
          value?: unknown;
          conflictRumors?: Array<{ claimedValue?: unknown; summary?: unknown }>;
        }>;
      }>;
      narrativeState?: { knowledge?: Array<{ characterCardId?: unknown; claim?: unknown }> };
    };
    const lines: string[] = [];
    if (Array.isArray(rec.characters) && rec.characters.length > 0) {
      for (const ch of rec.characters.slice(0, 8)) {
        if (
          !ch ||
          typeof ch.characterSubjectId !== 'string' ||
          !Array.isArray(ch.facts) ||
          !ch.facts.length
        )
          continue;
        const factSummary = ch.facts
          .slice(0, 5)
          .map((f) => {
            const base = `${String(f.path ?? '')}(${String(f.status ?? '')})=${truncateCompactText(serializePromptVar(f.value), 50)}`;
            const rumors = Array.isArray(f.conflictRumors) ? f.conflictRumors : [];
            if (!rumors.length) return base;
            const first = rumors[0]?.summary ?? rumors[0]?.claimedValue;
            return `${base}[冲突谣言:${rumors.length}条/${truncateCompactText(serializePromptVar(first), 28)}]`;
          })
          .join('; ');
        lines.push(`- ${ch.characterSubjectId}: ${factSummary}`);
      }
    } else if (
      Array.isArray(rec.narrativeState?.knowledge) &&
      rec.narrativeState.knowledge.length > 0
    ) {
      for (const item of rec.narrativeState.knowledge.slice(0, 8)) {
        if (!item || typeof item !== 'object') continue;
        lines.push(
          `- ${String(item.characterCardId ?? 'unknown')}: ${truncateCompactText(formatCompactPromptKv(item.claim ?? {}), 120)}`,
        );
      }
    }
    if (lines.length > 0) {
      cognitionDigest = truncateCompactText(
        `【角色认知现状（禁跨视角泄露）】\n${lines.join('\n')}`,
        PRELOAD_BLOCK_CHAR_QUOTAS.cognitionDigest,
      );
    }
  }

  let presenceDigest: string | undefined;
  const rawPresence = artifacts['presence_signal'];
  if (Array.isArray(rawPresence) && rawPresence.length > 0) {
    const lines = rawPresence
      .slice(0, 6)
      .map((sig) => {
        if (!sig || typeof sig !== 'object') return '';
        const s = sig as Record<string, unknown>;
        return `- ${String(s.characterSubjectId ?? '')}: ${String(s.factPath ?? '')}（取证场=${String(s.evidenceSceneId ?? '')}, 在场=${String(s.presenceSceneId ?? '')}, t=${String(s.storyTime ?? '')}）`;
      })
      .filter((l) => l.length > 0);
    if (lines.length > 0) {
      presenceDigest = truncateCompactText(
        `【在场与认知取证提示】\n${lines.join('\n')}`,
        PRELOAD_BLOCK_CHAR_QUOTAS.presenceDigest,
      );
    }
  }

  if (!stateDigest && !cognitionDigest && !presenceDigest) return undefined;
  return {
    ...(stateDigest ? { stateDigest } : {}),
    ...(cognitionDigest ? { cognitionDigest } : {}),
    ...(presenceDigest ? { presenceDigest } : {}),
  };
}

function extractPinnedIdsSync(
  fieldKey: 'pinnedCardIds' | 'pinnedPromiseIds',
  artifactKey: 'pinned_card_ids' | 'pinned_promise_ids',
  projectPath: string | undefined,
  artifacts: Readonly<Record<string, unknown>>,
  targetChapterId?: string,
  episodeId?: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const resolvedChapters = targetChapterId?.trim()
    ? []
    : loadDualTrackChapterRecordsSync(projectPath, artifacts, { includeBodies: false });
  const resolvedChapterId =
    targetChapterId?.trim() ||
    resolveTargetChapterIdFromRun({ artifacts } as RunSnapshot, episodeId, resolvedChapters) ||
    undefined;
  const collectFrom = (obj: unknown) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    const rec = obj as Record<string, unknown>;
    if (Array.isArray(rec[fieldKey])) {
      appendUniqueIds(out, seen, rec[fieldKey] as string[]);
    }
    for (const key of [resolvedChapterId, episodeId]) {
      if (key && rec[key] && typeof rec[key] === 'object' && !Array.isArray(rec[key])) {
        const sub = (rec[key] as Record<string, unknown>)[fieldKey];
        if (Array.isArray(sub)) appendUniqueIds(out, seen, sub as string[]);
      }
    }
  };
  if (Array.isArray(artifacts[artifactKey])) {
    appendUniqueIds(out, seen, artifacts[artifactKey] as string[]);
  }
  collectFrom(artifacts['chapter_rule_overrides']);
  const briefInput = artifacts['chapter_brief_input'];
  if (briefInput && typeof briefInput === 'object') {
    collectFrom(briefInput);
    collectFrom((briefInput as { brief?: unknown }).brief);
  }
  if (projectPath && projectPath.trim()) {
    const filePath = resolve(projectPath, 'settings/chapter-rule-overrides.json');
    if (existsSync(filePath)) {
      try {
        collectFrom(JSON.parse(readFileSync(filePath, 'utf-8')));
      } catch {
        // ignore corrupt overrides json
      }
    }
  }
  return out;
}

/** 从 chapter_rule_overrides、chapter_brief_input 及 pinned_card_ids 收集钉选卡 ID。 */
export function extractPinnedCardIdsSync(
  p: string | undefined,
  a: Readonly<Record<string, unknown>>,
  ch?: string,
  ep?: string,
): string[] {
  return extractPinnedIdsSync('pinnedCardIds', 'pinned_card_ids', p, a, ch, ep);
}
/** 从 chapter_rule_overrides、chapter_brief_input 及 pinned_promise_ids 收集钉选伏笔 ID。 */
export function extractPinnedPromiseIdsSync(
  p: string | undefined,
  a: Readonly<Record<string, unknown>>,
  ch?: string,
  ep?: string,
): string[] {
  return extractPinnedIdsSync('pinnedPromiseIds', 'pinned_promise_ids', p, a, ch, ep);
}

export async function compileWritingMemory(input: {
  run: RunSnapshot;
  episodeId?: string;
  brief: ChapterBrief;
  graph?: SceneGraph;
}): Promise<WritingMemoryPacket> {
  const rulesConfig = loadProjectWritingRulesSync(input.run.projectPath, input.run.artifacts);
  const chapters = loadDualTrackChapterRecordsSync(input.run.projectPath, input.run.artifacts, {
    includeBodies: true,
  });
  const targetChapterId = resolveTargetChapterIdFromRun(input.run, input.episodeId, chapters);
  const chapterOverrides = extractChapterRuleOverrides(input.run.artifacts, {
    projectPath: input.run.projectPath,
    chapterId: targetChapterId,
    episodeId: input.episodeId,
  });
  const episodes = resolveEpisodeListFromArtifacts(input.run.artifacts);
  const targetEp = input.episodeId ? episodes?.find((e) => e.id === input.episodeId) : undefined;
  const targetEpRec = targetEp as (EpisodeOutline & { cast?: unknown }) | undefined;
  const episodeCast = Array.isArray(targetEpRec?.cast)
    ? (targetEpRec.cast as unknown[]).filter((x): x is string => typeof x === 'string')
    : undefined;
  const readContext = resolveReadContextFromArtifacts(input.run.artifacts);
  const povCardId = readContext?.pov.kind === 'character' ? readContext.pov.cardId : undefined;
  const povSubjectId =
    readContext?.pov.kind === 'character' ? readContext.pov.subjectId : undefined;
  const pinnedCardIds = extractPinnedCardIdsSync(
    input.run.projectPath,
    input.run.artifacts,
    targetChapterId,
    input.episodeId,
  );
  const overridePinned = (chapterOverrides as { pinnedCardIds?: unknown } | undefined)
    ?.pinnedCardIds;
  if (Array.isArray(overridePinned)) {
    for (const id of overridePinned) {
      if (typeof id === 'string' && id.trim() && !pinnedCardIds.includes(id.trim())) {
        pinnedCardIds.push(id.trim());
      }
    }
  }

  const plan = selectWritingMemoryPlan(input.graph, input.episodeId, input.brief, {
    episodes,
    episodeCast,
    episodeCharacterProgressions: targetEp?.character_progressions,
    povCardId,
    povSubjectId,
    pinnedCardIds: pinnedCardIds.length > 0 ? pinnedCardIds : undefined,
  });
  const horizonOptions = buildPreChapterAntiSpoilerHorizon({
    episodeId: input.episodeId,
    episodeOutlines: episodes,
    sceneGraph: input.graph,
    readContext,
  });
  let rawActual: TaskWorldMemory;
  try {
    rawActual = await fetchTaskWorldMemoryViaTool(input.run.projectPath, {
      ...plan,
      ...horizonOptions,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg === 'read-context-chain-cancellation-unavailable' ||
      msg === 'read-context-chain-unavailable' ||
      msg === 'read-context-chain-original-unavailable'
    ) {
      rawActual = { gaps: ['writing-memory-native-scope-unavailable'] };
    } else {
      throw err;
    }
  }
  const rawProfile =
    typeof input.run.artifacts['book_distribution_profile'] === 'string'
      ? (input.run.artifacts['book_distribution_profile'] as BookDistributionProfile)
      : rulesConfig?.bookDistributionProfile;

  const actual: TaskWorldMemory =
    chapters.length > 0 ||
    rawProfile !== undefined ||
    chapterOverrides?.distributionPolicy !== undefined
      ? filterWorldMemoryForTargetChapter({
          worldMemory: rawActual,
          chapters,
          targetChapterId,
          bookDistributionProfile: rawProfile ?? 'public_serialized',
          ...(chapterOverrides?.distributionPolicy
            ? { targetChapterOverride: chapterOverrides.distributionPolicy }
            : {}),
        })
      : rawActual;

  const reviewArtifacts =
    input.run.artifacts['story_decisions'] !== undefined &&
    !Array.isArray(input.run.artifacts['story_decisions'])
      ? { ...input.run.artifacts, story_decisions: undefined }
      : input.run.artifacts;
  const review = chapterReviewContext(reviewArtifacts);
  const prefetchedWorld = projectPrefetchedWorldArtifacts(input.run.artifacts, readContext);
  return {
    version: 1,
    authorPlan: {
      origin: 'author-plan-reference',
      goal: input.brief.goal,
      ending: input.brief.ending,
      constraints: {
        mustHide: input.brief.mustHide,
        hintOnly: input.brief.hintOnly,
        doNotWrite: input.brief.doNotWrite,
      },
      scenes: plan.scenes,
      connections: plan.connections,
      promiseTasks: input.brief.promiseTasks,
    },
    actual,
    acceptedPromise: review.actualInputs.promise,
    gaps: [
      ...new Set([
        ...actual.gaps,
        ...review.gaps,
        ...(actual.scope?.t.kind === 'actual-ordinal-bound' && plan.scenes.length
          ? ['authored-scene-ordinal-not-actual-time']
          : []),
      ]),
    ],
    ...(prefetchedWorld ? { prefetchedWorld } : {}),
  };
}
export function withWritingMemory(brief: unknown, memory: unknown): unknown {
  if (memory === undefined) return brief;
  return { ...(brief && typeof brief === 'object' ? brief : {}), writingMemory: memory };
}
export const WRITING_MEMORY_INSTRUCTIONS =
  '写作记忆按本次章视野、故事时间与人物视角取证。作者计划与已成文事实分开；逐字段保留状态、变化、矛盾及出处。人物获知或误信不等于客观事实，读者已见不等于人物知道，未记录不等于不知道。旧事实未经合格变化仍可能有效；缺证、未知时间与冲突沿现有只读工具补查，不能自行补成事实。保留已授权人物档案中的声线和OOC约束。场景目标、阻碍、转折及伏笔承接只沿现有计划和证据解释，不强行分类或评分。';
export function writingMemoryText(memory: unknown): string {
  return memory === undefined
    ? ''
    : `\n\n【本次写作记忆与证据】\n${WRITING_MEMORY_INSTRUCTIONS}\n${formatCompactPromptKv(memory)}`;
}
