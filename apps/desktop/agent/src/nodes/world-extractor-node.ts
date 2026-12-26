import { chapterFinalSourceText } from '@closure/shared-contracts/server';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS,
  collectAllStoryUnits,
  normalizeUnitPhase,
  resolveEpisodeUnitRef,
  resolveSceneDriftStoryTime,
  selectScenesForEpisode,
  worldPatchAxisSchema,
  worldPatchInputSchema,
  worldSimAutonomyModeSchema,
  type ActorAgendaClock,
  type AssetCard,
  type CausalRipple,
  type EpisodeOutline,
  type PublishWorldGenerationRequest,
  type RelationshipGraph,
  type SceneGraph,
  type WorldAxisOutcomeEntry,
  type WorldGenerationAxisOutcomes,
  type WorldPatchAxis,
  type WorldSimAutonomyMode,
  type WorldSimPatch,
  type WorldSimTickTriggerKind,
  type WriteWorldStateRequest,
  type WorldSubject,
  stripChapterFrontmatter,
} from '@closure/shared-contracts';
import { sourceAnnotationCandidateSchema } from '@closure/shared-contracts/server';
import { shouldTriggerAutoWorldSimTick } from '../worldSim/worldClockEngine';
import { createLlmNode, isAbortError, type LlmNodeDeps } from './llm-node';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { extractJson } from './extract-json';
import { artifactAsRecord, resolveEpisodeId, scalarOf } from './nodeArtifactHelpers';
import type { ReusableAgentNodeContract } from '@closure/shared-contracts';
import type { AgentNode, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import {
  mergeWorldEvents,
  type AxisExtraction,
  type ExtractedPatch,
  type ExtractedSubject,
  type MergedWorldWrite,
  type PerAxisEvents,
} from './world-state-merge';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { logger } from '../logger';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import type { EpistemicGateAudit } from '@closure/shared-contracts/agent-tools';
import {
  applyRelationalGraphDeltaAfterMerge,
  extractRelationalGraphActionsFromWrites,
  type RelationshipGraphApplier,
  type RelationshipGraphApplyAction,
} from './worldExtractorRelationSync';
import {
  resolvePostWriteDualTrackPolicy,
  sanitizeWorldWritesForFactsOnly,
} from './postWriteDualTrackPolicy';
export {
  applyRelationalGraphDeltaAfterMerge,
  extractRelationalGraphActionsFromWrites,
  type RelationshipGraphApplier,
  type RelationshipGraphApplyAction,
};
import {
  applyEpistemicAdmissionGateToWrites,
  remapAnnotationCandidatesForGatedWrites,
} from './epistemicAdmissionBridge';

/** 提取器产的主体 schema（无 firstSeenStoryTime，merge 跨轴收集时赋）。 */
const extractedSubjectSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  name: z.string().optional(),
  sourceCardId: z.string().optional(),
});

/** patch 核心字段 schema（无 axis——axis 由 createWorldExtractorNode 按轴强制注入）。 */
const extractedPatchCoreSchema = worldPatchInputSchema.omit({ axis: true });

/** 提取器 LLM 输出根 schema（storyTime + title + subjects[] + patches[]）。 */
const extractionRootSchema = z.object({
  storyTime: z.number().int(),
  title: z.string().min(1),
  subjects: z.array(z.unknown()).default([]),
  patches: z.array(z.unknown()).default([]),
  sourceAnnotations: z.array(sourceAnnotationCandidateSchema).max(512).optional(),
});

/** 单轴最多提取 patches 数（程序兜底，防 misbehaving 提取器灌超量 patch 拖累 merge + 写表）。 */
const MAX_PATCHES_PER_AXIS = 100;
/** 单轴最多登记 subjects 数（程序兜底）。 */
const MAX_SUBJECTS_PER_AXIS = 50;

/**
 * 解析提取器 LLM 输出为 AxisExtraction（robust：root parse 失败抛→触发 createLlmNode 重试；
 * patches/subjects 逐条 safeParse 丢坏条目保留好条目）。
 *
 * @param content LLM 返回的原始 content（可能带 ```json 围栏 / 前导文字）。
 * @param axis    本提取器轴（强制注入每条 patch.axis，不信 LLM 标注）。
 * @throws root JSON.parse / shape 校验失败（触发 createLlmNode 重试→兜底 error artifact）。
 * @returns    AxisExtraction（subjects/patches 已 safeParse + cap；全坏条目 → 空数组，非抛）。
 */
export function parseAxisExtraction(content: string, axis: WorldPatchAxis): AxisExtraction {
  const root = extractionRootSchema.parse(JSON.parse(extractJson(content)));

  const subjects: ExtractedSubject[] = [];
  for (const raw of root.subjects) {
    if (subjects.length >= MAX_SUBJECTS_PER_AXIS) break;
    const parsed = extractedSubjectSchema.safeParse(raw);
    if (parsed.success) subjects.push(parsed.data);
  }

  // 逐条 safeParse patches（axis 强制注入；grounding 透传保留——审计用，写表时 merge 剥离）。
  const patches: ExtractedPatch[] = [];
  for (const raw of root.patches) {
    if (patches.length >= MAX_PATCHES_PER_AXIS) break;
    const parsed = extractedPatchCoreSchema.safeParse(raw);
    if (!parsed.success) continue;
    const patch: ExtractedPatch = { ...parsed.data, axis };
    // grounding 透传（非 WorldPatchInput 字段；保留在 artifact 内供审计，merge 写表时剥离）。
    if (raw && typeof raw === 'object' && 'grounding' in raw) {
      const g = (raw as { grounding?: unknown }).grounding;
      if (typeof g === 'string') patch.grounding = g;
    }
    patches.push(patch);
  }

  // A timed target names the original answer array; dropping/capping members
  // cannot silently rebase that index onto another accepted patch.
  if (
    root.sourceAnnotations?.some((row) => row.worldPatchTime || row.worldPatch) &&
    patches.length !== root.patches.length
  )
    throw new Error('source-annotation-patch-array-unqualified');
  // Preserve opaque IDs across card/subject/mention namespaces. Exact repeated
  // registrations may coalesce; neither names nor spelling variants are identity.
  const idMap = new Map(subjects.map((subject) => [subject.id, subject.id]));
  const deduped = new Map<string, ExtractedSubject>();
  for (const subject of subjects) {
    const canonical = idMap.get(subject.id) ?? subject.id;
    const existing = deduped.get(canonical);
    if (existing) {
      if (
        existing.sourceCardId &&
        subject.sourceCardId &&
        existing.sourceCardId !== subject.sourceCardId
      )
        throw new Error('world-subject-card-identity-conflict');
      if (!existing.name && subject.name) existing.name = subject.name;
      if (!existing.sourceCardId && subject.sourceCardId)
        existing.sourceCardId = subject.sourceCardId;
    } else {
      deduped.set(canonical, { ...subject, id: canonical });
    }
  }
  subjects.length = 0;
  subjects.push(...deduped.values());

  return {
    storyTime: root.storyTime,
    title: root.title,
    patches,
    subjects,
    ...(root.sourceAnnotations === undefined ? {} : { sourceAnnotations: root.sourceAnnotations }),
  };
}

/** Grounding already expresses the model's claim. Locate only unique verbatim
 * quotes mechanically; repeated text requires the model's explicit UTF-16 span. */
export function attachWorldPatchEvidence(
  extraction: AxisExtraction,
  prose: string,
  axis: WorldPatchAxis,
): AxisExtraction {
  prose = stripChapterFrontmatter(prose.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'));
  const rows = [...(extraction.sourceAnnotations ?? [])];
  extraction.patches.forEach((patch, patchIndex) => {
    if (rows.some((row) => row.worldPatch?.patchIndex === patchIndex)) return;
    const quote = patch.grounding;
    if (!quote) return;
    const start = prose.indexOf(quote);
    if (start < 0 || prose.indexOf(quote, start + 1) !== -1) return;
    rows.push({
      id: `${axis}:patch:${patchIndex}`,
      source: { quote, bodyStart: start, bodyEnd: start + quote.length },
      worldPatch: { patchIndex, domain: 'unknown' },
    });
  });
  return rows.length ? { ...extraction, sourceAnnotations: rows } : extraction;
}

export function worldGenerationAnnotationCandidates(
  perAxis: PerAxisEvents,
  episodeId: string,
): NonNullable<PublishWorldGenerationRequest['sourceAnnotationCandidates']> {
  const scopedId = (axis: string, kind: string, id: string) => {
    const value = `${axis}:${id}`;
    return value.length <= 256
      ? value
      : `${kind}:${createHash('sha256').update(JSON.stringify({ axis, kind, id })).digest('hex')}`;
  };
  return worldPatchAxisSchema.options.flatMap((axis) => {
    const extraction = perAxis[axis];
    if (!extraction) return [];
    const preceding = worldPatchAxisSchema.options
      .slice(0, worldPatchAxisSchema.options.indexOf(axis))
      .reduce(
        (count, name) =>
          count +
          (perAxis[name]?.storyTime === extraction.storyTime ? perAxis[name]!.patches.length : 0),
        0,
      );
    return (extraction.sourceAnnotations ?? []).map((annotation) => ({
      sliceId: `${episodeId}:${extraction.storyTime}`,
      annotation: {
        ...annotation,
        id: scopedId(axis, 'annotation', annotation.id),
        ...(annotation.promise
          ? {
              promise: {
                ...annotation.promise,
                occurrenceId: scopedId(axis, 'occurrence', annotation.promise.occurrenceId),
              },
            }
          : {}),
        ...(annotation.worldPatch
          ? {
              worldPatch: {
                ...annotation.worldPatch,
                patchIndex: preceding + annotation.worldPatch.patchIndex,
              },
            }
          : {}),
        ...(annotation.worldPatchTime
          ? {
              worldPatchTime: {
                ...annotation.worldPatchTime,
                patchIndex: preceding + annotation.worldPatchTime.patchIndex,
              },
            }
          : {}),
      },
    }));
  });
}

// world-extractor-agent 节点（LLM，createLlmNode 工厂）

/**
 * 构造提取器节点契约（per-axis；C1 physical）。
 *
 * - requiredArtifactKeys：draft.initial（提取正文）+ scene_graph（storyTime/场上下文）。chapter_brief_input
 *   用于解析 episodeId（slice.id 前缀），但链段总装配它，非 required 不阻塞（task spec required 集）。
 * - producedArtifactKeys：`world_events.<axis>`（AxisExtraction artifact，merge 节点读）。
 */
function extractorContract(axis: WorldPatchAxis): ReusableAgentNodeContract {
  return {
    nodeId: `world-extractor-${axis}`,
    displayName: `World Extractor (${axis}) Node`,
    inputSchemaName: 'worldExtractorInput',
    outputSchemaName: 'axisExtraction',
    requiredArtifactKeys: ['draft.initial', 'scene_graph'],
    producedArtifactKeys: [`world_events.${axis}`],
    sideEffects: ['call_model'],
  };
}

function fullNodesForEpisode(sceneGraph: SceneGraph | undefined, episodeId: string | undefined) {
  const byId = new Map((sceneGraph?.nodes ?? []).map((n) => [n.id, n]));
  return selectScenesForEpisode(sceneGraph, episodeId).map((s) => byId.get(s.id) ?? s);
}
function resolveSceneStoryTime(
  sg: SceneGraph | undefined,
  ep: string | undefined,
): number | undefined {
  for (const s of fullNodesForEpisode(sg, ep)) {
    if ('literaryTime' in s && s.literaryTime) return resolveSceneDriftStoryTime(s);
    if (typeof s.storyTime === 'number') return s.storyTime;
  }
  return undefined;
}
function buildStoryTimeHint(sg: SceneGraph | undefined, ep: string | undefined): string {
  const scenes = fullNodesForEpisode(sg, ep);
  if (scenes.length === 0) return '（scene_graph 未提供本章场的故事时间线索）';
  const labels = scenes
    .map((s) => {
      const lt = 'literaryTime' in s ? s.literaryTime : undefined;
      return lt?.rawLabel?.trim() || lt?.fuzzyLabel?.trim() || s.storyTimeLabel?.trim();
    })
    .filter((l): l is string => Boolean(l));
  if (labels.length > 0) return labels.join(' / ');
  const times = scenes
    .map((s) =>
      'literaryTime' in s && s.literaryTime ? resolveSceneDriftStoryTime(s) : s.storyTime,
    )
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  return times.length > 0 ? `storyTime ${times.join(', ')}` : '（scene_graph 未提供故事时间线索）';
}

/** Shared extraction prompt projection cache entry (reused across 5 axes for identical chapter input). */
interface WorldExtractionPromptCacheEntry {
  prose: string;
  episodeId: string | undefined;
  sceneGraph: SceneGraph | undefined;
  nodesLen: number;
  calendarsLen: number;
  anchorsLen: number;
  vars: Record<string, string>;
}

const WORLD_EXTRACTION_PROMPT_CACHE_MAX = 8;
const worldExtractionPromptCache: WorldExtractionPromptCacheEntry[] = [];

/** Shared production prompt projection; this carries no execution authority. */
export function worldExtractionPromptVariables(
  prose: string,
  episodeId: string | undefined,
  sceneGraph: SceneGraph | undefined,
): Record<string, string> {
  const nodesLen = sceneGraph?.nodes?.length ?? 0;
  const calendarsLen = sceneGraph?.narrativeTime?.calendars?.length ?? 0;
  const anchorsLen = sceneGraph?.narrativeTime?.anchors?.length ?? 0;
  for (let i = worldExtractionPromptCache.length - 1; i >= 0; i--) {
    const entry = worldExtractionPromptCache[i]!;
    if (
      entry.prose === prose &&
      entry.episodeId === episodeId &&
      entry.sceneGraph === sceneGraph &&
      entry.nodesLen === nodesLen &&
      entry.calendarsLen === calendarsLen &&
      entry.anchorsLen === anchorsLen
    ) {
      return { ...entry.vars };
    }
  }
  const vars: Record<string, string> = {
    sourceAnnotationContext: JSON.stringify({
      coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
      timeDomains: [
        ...new Map(
          [
            ...(sceneGraph?.narrativeTime?.calendars.map((c) => c.domain) ?? []),
            ...(sceneGraph?.narrativeTime?.anchors.map((a) => a.domain) ?? []),
          ].map((d) => [JSON.stringify(d), d]),
        ).values(),
      ],
      rule: 'Use exact source assertions and independent event/acquisition/disclosure times. Omit unsupported dimensions. This context is not a publication credential.',
    }),
    draftText: stripChapterFrontmatter(prose.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')),
    sceneGraph: formatCompactPromptKv(selectScenesForEpisode(sceneGraph, episodeId)),
    episodeId: episodeId ?? '（未提供）',
    storyTime: buildStoryTimeHint(sceneGraph, episodeId),
  };
  const frozenVars = Object.freeze({ ...vars });
  worldExtractionPromptCache.push({
    prose,
    episodeId,
    sceneGraph,
    nodesLen,
    calendarsLen,
    anchorsLen,
    vars: frozenVars,
  });
  if (worldExtractionPromptCache.length > WORLD_EXTRACTION_PROMPT_CACHE_MAX) {
    worldExtractionPromptCache.shift();
  }
  return { ...frozenVars };
}

export const DEFAULT_WORLD_EXTRACTOR_MAX_CONCURRENCY = 2;

export interface BoundedWorldExtractionOptions {
  /** 受控并发上限（默认 2；防 API 429）。 */
  maxConcurrency?: number;
  /** 原生运行模式（currentNativeChapterOperation 在场）强制降为串行 1，保持逐轴 invocationKey 契约（默认 true）。 */
  respectNativeSerialGate?: boolean;
  signal?: AbortSignal;
}

/**
 * 5 轴世界状态提取器的受控并发执行池（P2-1）：
 * - 非原生/批量独立提取：按 `maxConcurrency`（默认 2）有界并发运行，避免无界 5 并发打爆 API 429；
 * - 原生 `chapter-operation` 模式（`respectNativeSerialGate !== false` 且 `currentNativeChapterOperation()` 活跃）：
 *   自动门控为严格串行（concurrency = 1），保留 `native-chapter-operation` 的每轴独立 `nodeKey` / `invocationKey` 与时序契约。
 */
export async function runWorldExtractorsBounded(
  nodes: ReadonlyArray<{ axis: WorldPatchAxis; node: AgentNode }>,
  input: NodeRunInput,
  options: BoundedWorldExtractionOptions = {},
): Promise<Array<{ axis: WorldPatchAxis; result: NodeResult; effectiveConcurrency: number }>> {
  if (nodes.length === 0) return [];
  const requested = Math.max(
    1,
    Math.floor(options.maxConcurrency ?? DEFAULT_WORLD_EXTRACTOR_MAX_CONCURRENCY),
  );
  const nativeActive =
    options.respectNativeSerialGate !== false && Boolean(currentNativeChapterOperation());
  const effectiveConcurrency = nativeActive ? 1 : Math.min(requested, nodes.length);
  const outputs: Array<{ axis: WorldPatchAxis; result: NodeResult; effectiveConcurrency: number }> =
    new Array(nodes.length);
  let nextIdx = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (options.signal?.aborted) {
        const err = new Error('World extraction aborted');
        err.name = 'AbortError';
        throw err;
      }
      const idx = nextIdx++;
      if (idx >= nodes.length) return;
      const item = nodes[idx]!;
      try {
        const result = await item.node.run(input);
        outputs[idx] = { axis: item.axis, result, effectiveConcurrency };
      } catch (err) {
        if (isAbortError(err)) throw err;
        throw err;
      }
    }
  };

  await Promise.all(Array.from({ length: effectiveConcurrency }, () => runWorker()));
  return outputs;
}

/**
 * 构造一个轴的提取器节点（createLlmNode 工厂实例化 + CR-E3 失败 graceful 包一层）。
 *
 * - buildPrompt：抽 draftText/sceneGraph/episodeId/storyTime 四 var（对齐 prompts/event-extractor-<axis>.yaml
 *   的 {{draftText}}/{{sceneGraph}}/{{episodeId}}/{{storyTime}}）。
 * - parseOutput：parseAxisExtraction（robust：root 失败抛→重试；条目逐个 safeParse 丢坏保留好）→
 *   `world_events.<axis>` artifact（AxisExtraction）。
 * - **CR-E3**：createLlmNode 兜底产 error artifact（初试+重试均失败）时，wrapper 不透传 error artifact——
 *   改产空 AxisExtraction（patches/subjects 均空 + 占位 storyTime）。world-state 是**增强非硬约束**，单轴失败
 *   只跳过该轴（merge 跳空组，CR-E8），不破坏 chapter 审查/接受（避 chainRunner isErrorArtifact→break 孤立草率）。
 *   **不改 createLlmNode 通用 fallback**（其他 LLM 节点 draft-writer/review/route 失败仍走 error artifact，
 *   那些是硬约束节点；只 world-extractor override——world-state 增强性质特殊）。AbortError 仍传播（取消语义）。
 *
 * @param axis 本节点提取的轴（physical/cognitive/emotional/relational/factional）。axis 强制注入每条 patch（不信 LLM 标注）。
 * @param deps LLM deps（generate/modelRef/signal，createLlmNode 用）。
 */
export function createWorldExtractorNode(axis: WorldPatchAxis, deps: LlmNodeDeps): AgentNode {
  const innerNode = createLlmNode(
    {
      nodeId: `world-extractor-${axis}`,
      role: `event-extractor-${axis}`,
      contract: extractorContract(axis),
      buildPrompt: (run: RunSnapshot) => {
        const draft = artifactAsRecord(run, 'draft.initial');
        const sceneGraph = run.artifacts['scene_graph'] as SceneGraph | undefined;
        const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
        return worldExtractionPromptVariables(
          chapterFinalSourceText(run.artifacts, scalarOf(draft?.text)) ?? '',
          episodeId,
          sceneGraph,
        );
      },
      parseOutput: (content: string) => {
        const extraction = parseAxisExtraction(content, axis);
        return { stateKey: `world_events.${axis}`, artifact: extraction };
      },
    },
    deps,
  );

  return {
    contract: innerNode.contract,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const result = await innerNode.run(input);
      if (
        result.artifact &&
        typeof result.artifact === 'object' &&
        (result.artifact as { error?: boolean }).error === true
      ) {
        logger.warn(
          { axis, nodeId: `world-extractor-${axis}` },
          'world-extractor: LLM failed after retries → graceful empty AxisExtraction (axis skipped, chapter chain continues)',
        );
        const sceneGraph = input.run.artifacts['scene_graph'] as SceneGraph | undefined;
        const episodeId = resolveEpisodeId(input.run.artifacts['chapter_brief_input']);
        const storyTime = resolveSceneStoryTime(sceneGraph, episodeId) ?? 0;
        const emptyExtraction: AxisExtractionWithOutcome = {
          storyTime,
          title: `${axis}-extraction-failed`,
          patches: [],
          subjects: [],
          outcome: 'extraction-failed',
        };
        return { stateKey: `world_events.${axis}`, artifact: emptyExtraction };
      }
      if (result.artifact !== null && typeof result.artifact === 'object') {
        const draft = artifactAsRecord(input.run, 'draft.initial');
        const prose = chapterFinalSourceText(input.run.artifacts, scalarOf(draft?.text)) ?? '';
        const extraction = attachWorldPatchEvidence(result.artifact as AxisExtraction, prose, axis);
        return { ...result, artifact: { ...extraction, outcome: 'succeeded' } };
      }
      return result;
    },
  };
}

// world-merge-node 节点（纯代码：merge + 写表）

/**
 * 世界状态写入器（DI'd；调用方注入——生产环境调 write_world_events builtin 工具，测试注入 mock）。
 *
 * 接受 WriteWorldStateRequest（slice + patches + subjects），返 void/Promise<void>。
 * source 由 handler 强制（write_world_events='derived'），故请求内 patches 不带 source。
 */
export type WorldWriter = (req: WriteWorldStateRequest) => Promise<void> | void;

/**
 * task2 S4/F3：AxisExtraction + additive 轴结局标记（提取器 CR-E3 包装挂在 artifact 对象上；
 * AxisExtraction 本体归 world-state-merge.ts，不动它）。merge 节点只读此键，不传给 mergeWorldEvents。
 */
export interface AxisExtractionWithOutcome extends AxisExtraction {
  outcome?: 'succeeded' | 'extraction-failed';
}

/** task2 S4/F3：整章生成发布摘要（publisher 返 undefined = 工具未注册 graceful 跳过）。 */
export interface WorldGenerationPublicationSummary {
  published: boolean;
  generation?: number;
  generationStatus?: 'published' | 'failed' | 'rejected';
  detail?: string;
}

/**
 * task2 S4/F3 整章生成发布器（DI'd；生产环境调 write_world_events 的 envelope 形态——chapter-chain.ts
 * 装配，测试注入 mock）。接受 PublishWorldGenerationRequest，返发布摘要；metadata.ok===false（未提交/
 * 异常）由装配层 throw（mirror WorldWriter 的「工具未注册 → skip + warn」graceful 哲学）。
 */
export type WorldGenerationPublisher = (
  req: PublishWorldGenerationRequest,
) =>
  | Promise<WorldGenerationPublicationSummary | undefined>
  | WorldGenerationPublicationSummary
  | undefined;

/**
 * task2 S4/F3：per-axis 结局条目（merge 节点与 world-state-backfill 单源共用——两站点会用到，
 * interface-contracts helper 纪律）。artifact 缺失/形态异常 → 'unknown' 诚实占位，不猜成功
 * （requiredArtifactKeys 门下正常不出现，防御链装配回归）。
 */
export function worldAxisOutcomeEntryFor(
  axis: WorldPatchAxis,
  extraction: AxisExtractionWithOutcome | undefined,
): WorldAxisOutcomeEntry {
  if (
    extraction === undefined ||
    !Array.isArray(extraction.patches) ||
    !Array.isArray(extraction.subjects)
  ) {
    return { outcome: 'unknown', error: 'axis-artifact-missing-or-malformed' };
  }
  if (extraction.outcome === 'extraction-failed') {
    return { outcome: 'extraction-failed', error: `${axis}-extraction-failed` };
  }
  if (extraction.outcome !== 'succeeded') {
    return { outcome: 'unknown', error: 'axis-outcome-untagged' };
  }
  return {
    outcome: 'succeeded',
    storyTime: extraction.storyTime,
    patchCount: extraction.patches.length,
    subjectCount: extraction.subjects.length,
  };
}

export interface DerivedPatchManifestCandidate {
  patchId: string;
  sliceId: string;
  episodeId: string;
  storyTime: number;
  subjectId: string;
  axis: WorldPatchAxis;
  targetRef: string;
  op: string;
  value?: unknown;
  summary?: string;
}

export interface ReconcileUndercurrentManifestationInput {
  episodeId?: string;
  derivedPatches: readonly DerivedPatchManifestCandidate[];
  activeSimPatches?: readonly WorldSimPatch[];
  activeRipples?: readonly CausalRipple[];
  activeActorClocks?: readonly ActorAgendaClock[];
}

export interface ManifestedSimPatchRecord {
  simPatchId: string;
  manifestedPatchId: string;
  subjectId: string;
  axis: WorldPatchAxis;
  targetRef: string;
}

export interface ReconcileUndercurrentManifestationResult {
  simPatches: WorldSimPatch[];
  ripples: CausalRipple[];
  actorClocks: ActorAgendaClock[];
  manifestedPatches: ManifestedSimPatchRecord[];
  manifestedRipples: Array<{ rippleId: string; manifestedPatchId: string }>;
  manifestedSteps: Array<{ clockId: string; stepId: string; manifestedPatchId: string }>;
  manifestedCount: number;
}

export interface UndercurrentManifestationHookInput {
  projectPath: string;
  episodeId: string;
  writes: readonly MergedWorldWrite[];
  derivedPatches: readonly DerivedPatchManifestCandidate[];
  run: RunSnapshot;
}

export interface UndercurrentManifestationHookResult {
  manifestedPatchCount: number;
  manifestedRippleCount: number;
  manifestedStepCount: number;
  manifestedPatches: ManifestedSimPatchRecord[];
  manifestedRipples?: Array<{ rippleId: string; manifestedPatchId: string }>;
  manifestedSteps?: Array<{ clockId: string; stepId: string; manifestedPatchId: string }>;
}

export type UndercurrentManifestationReconciler = (
  input: UndercurrentManifestationHookInput,
) =>
  | Promise<UndercurrentManifestationHookResult | void>
  | UndercurrentManifestationHookResult
  | void;

export interface WorldSimTickTriggerEvaluationInput {
  episodeId?: string;
  configuredAutonomyMode?: WorldSimAutonomyMode | null;
  hasAnyNpcAutonomy?: boolean;
  isNewOrEnabledProject?: boolean;
  triggerOnStoryUnitBoundary?: boolean;
  storyTimeTriggerDeltaDays?: number;
  explicitStoryUnitBoundary?: boolean;
  explicitStoryTimeDeltaDays?: number;
  previousStoryTimeDays?: number;
  currentStoryTimeDays?: number;
  episodeOutlines?: readonly EpisodeOutline[];
  storyUnits?: ReadonlyArray<{
    id?: string;
    start_episode_index?: number;
    end_episode_index?: number;
  }>;
  outlinePhases?: ReadonlyArray<{
    id?: string;
    story_units?: ReadonlyArray<{
      id?: string;
      start_episode_index?: number;
      end_episode_index?: number;
    }>;
  }>;
  sceneGraph?: SceneGraph;
}

export interface WorldSimTickTriggerDecision {
  shouldTrigger: boolean;
  autonomyMode: WorldSimAutonomyMode;
  triggerKind?: Extract<WorldSimTickTriggerKind, 'story_unit_boundary' | 'story_time_jump'>;
  isStoryUnitBoundary: boolean;
  storyTimeDeltaDays: number;
  reason?: 'passive_ledger' | 'threshold_not_met';
}

export interface ScheduleWorldSimTickPayload {
  projectPath: string;
  episodeId: string;
  autonomyMode: Exclude<WorldSimAutonomyMode, 'passive_ledger'>;
  triggerKind: Extract<WorldSimTickTriggerKind, 'story_unit_boundary' | 'story_time_jump'>;
  storyTimeDeltaDays: number;
  isStoryUnitBoundary: boolean;
  derivedPatchCount: number;
  manifestedCount: number;
}

export type WorldSimTickScheduler = (payload: ScheduleWorldSimTickPayload) => Promise<void> | void;

let moduleUndercurrentReconciler: UndercurrentManifestationReconciler | undefined;
let moduleWorldSimTickScheduler: WorldSimTickScheduler | undefined;

export function setPostWorldMergeUndercurrentReconciler(
  handler: UndercurrentManifestationReconciler | undefined,
): void {
  moduleUndercurrentReconciler = handler;
}

export function getPostWorldMergeUndercurrentReconciler():
  | UndercurrentManifestationReconciler
  | undefined {
  return moduleUndercurrentReconciler;
}

export function setWorldSimTickScheduler(scheduler: WorldSimTickScheduler | undefined): void {
  moduleWorldSimTickScheduler = scheduler;
}

export function getWorldSimTickScheduler(): WorldSimTickScheduler | undefined {
  return moduleWorldSimTickScheduler;
}

function normalizeManifestTargetRef(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  let trimmed = raw.trim();
  if (trimmed.startsWith('subject://')) {
    trimmed = trimmed.slice('subject://'.length).trim();
  }
  while (trimmed.startsWith('/')) {
    trimmed = trimmed.slice(1);
  }
  return trimmed;
}

/**
 * 纯代码构建 `world-merge` 刚落库的 `derived` 补丁候选项列表 `(subjectId, axis, targetRef)`。
 */
export function buildDerivedPatchManifestCandidates(
  writes: readonly MergedWorldWrite[],
  fallbackEpisodeId?: string,
): DerivedPatchManifestCandidate[] {
  const out: DerivedPatchManifestCandidate[] = [];
  for (const write of writes) {
    const epId = write.episodeId || fallbackEpisodeId || '';
    for (let idx = 0; idx < write.patches.length; idx += 1) {
      const p = write.patches[idx]!;
      out.push({
        patchId: `${write.sliceId}#${idx}`,
        sliceId: write.sliceId,
        episodeId: epId,
        storyTime: write.storyTime,
        subjectId: p.subjectId,
        axis: p.axis,
        targetRef: p.path,
        op: p.op,
        ...(p.value !== undefined ? { value: p.value } : {}),
        ...(p.summary !== undefined ? { summary: p.summary } : {}),
      });
    }
  }
  return out;
}

/**
 * 写后正文显化纯代码对账钩子：
 * - 比对刚落库的 `derived` 补丁 `(subjectId, axis, targetRef)` 与活跃暗流（`WorldSimPatch` / `CausalRipple` / `ActorAgendaStep`）；
 * - 命中时标为 `manifested_in_prose` 并绑定 `manifestedPatchId`（与 `manifestedEpisodeId`），杜绝正文真相与暗流双重叠加；
 * - 100% 幂等：已标 `manifested_in_prose` / `rolled_back` / `superseded_by_amendment` 的条目绝不重复改写。
 */
export function reconcileUndercurrentManifestation(
  input: ReconcileUndercurrentManifestationInput,
): ReconcileUndercurrentManifestationResult {
  const derived = input.derivedPatches ?? [];
  const manifestedPatches: ManifestedSimPatchRecord[] = [];
  const manifestedRipples: Array<{ rippleId: string; manifestedPatchId: string }> = [];
  const manifestedSteps: Array<{ clockId: string; stepId: string; manifestedPatchId: string }> = [];

  const simPatches: WorldSimPatch[] = (input.activeSimPatches ?? []).map((sp) => {
    if (sp.status !== 'active') return sp;
    const simRef = normalizeManifestTargetRef(sp.fieldKey);
    if (!simRef) return sp;
    const hit = derived.find(
      (dp) =>
        dp.subjectId === sp.subjectId &&
        dp.axis === sp.axis &&
        normalizeManifestTargetRef(dp.targetRef) === simRef,
    );
    if (!hit) return sp;
    const epId = input.episodeId || hit.episodeId || sp.asOfEpisodeId;
    manifestedPatches.push({
      simPatchId: sp.simPatchId,
      manifestedPatchId: hit.patchId,
      subjectId: sp.subjectId,
      axis: sp.axis,
      targetRef: sp.fieldKey,
    });
    return {
      ...sp,
      status: 'manifested_in_prose',
      manifestedPatchId: hit.patchId,
      ...(epId ? { manifestedEpisodeId: epId } : {}),
    };
  });

  const ripples: CausalRipple[] = (input.activeRipples ?? []).map((ripple) => {
    if (ripple.status !== 'arrived' && ripple.status !== 'in_transit') return ripple;
    const targetNodeNorm = normalizeManifestTargetRef(ripple.targetNodeId);
    const rippleIdNorm = normalizeManifestTargetRef(ripple.rippleId);
    const kindNorm = normalizeManifestTargetRef(ripple.expectedConsequenceKind);

    const hit = derived.find((dp) => {
      const dpRefNorm = normalizeManifestTargetRef(dp.targetRef);
      const dpValNorm = typeof dp.value === 'string' ? normalizeManifestTargetRef(dp.value) : '';
      const matchesActor =
        !ripple.targetActorIds?.length ||
        ripple.targetActorIds.includes(dp.subjectId) ||
        (targetNodeNorm.length > 0 && dp.subjectId === ripple.targetNodeId);
      if (
        targetNodeNorm.length > 0 &&
        matchesActor &&
        (dp.subjectId === ripple.targetNodeId ||
          dpRefNorm === targetNodeNorm ||
          dpValNorm === targetNodeNorm)
      ) {
        return true;
      }
      if (
        ripple.targetActorIds?.includes(dp.subjectId) &&
        (dpRefNorm === rippleIdNorm || dpRefNorm === kindNorm)
      ) {
        return true;
      }
      return false;
    });
    if (!hit) return ripple;
    const epId = input.episodeId || hit.episodeId;
    manifestedRipples.push({ rippleId: ripple.rippleId, manifestedPatchId: hit.patchId });
    return {
      ...ripple,
      status: 'manifested_in_prose',
      manifestedPatchId: hit.patchId,
      ...(epId ? { manifestedEpisodeId: epId } : {}),
    };
  });

  const activeStepStatuses = new Set<string>(['pending', 'in_progress', 'completed_offstage']);
  const actorClocks: ActorAgendaClock[] = (input.activeActorClocks ?? []).map((clock) => {
    let clockChanged = false;
    const nextSteps = clock.steps.map((step) => {
      if (!activeStepStatuses.has(step.status)) return step;
      const stepIdNorm = normalizeManifestTargetRef(step.stepId);
      const reqLocNorm = normalizeManifestTargetRef(step.triggerCondition?.requiredLocationId);
      const depRefs = new Set(
        (step.resourceDependencies ?? [])
          .map((d) => normalizeManifestTargetRef(d.refId))
          .filter(Boolean),
      );
      const hit = derived.find((dp) => {
        if (dp.subjectId !== clock.actorId) return false;
        const dpRefNorm = normalizeManifestTargetRef(dp.targetRef);
        const dpValNorm = typeof dp.value === 'string' ? normalizeManifestTargetRef(dp.value) : '';
        if (dpRefNorm === stepIdNorm) return true;
        if (reqLocNorm && (dpRefNorm === reqLocNorm || dpValNorm === reqLocNorm)) return true;
        if (depRefs.has(dpRefNorm)) return true;
        return false;
      });
      if (!hit) return step;
      clockChanged = true;
      const epId = input.episodeId || hit.episodeId;
      manifestedSteps.push({
        clockId: clock.clockId,
        stepId: step.stepId,
        manifestedPatchId: hit.patchId,
      });
      return {
        ...step,
        status: 'manifested_in_prose' as const,
        ...(epId ? { manifestedEpisodeId: epId } : {}),
      };
    });
    return clockChanged ? { ...clock, steps: nextSteps } : clock;
  });

  return {
    simPatches,
    ripples,
    actorClocks,
    manifestedPatches,
    manifestedRipples,
    manifestedSteps,
    manifestedCount: manifestedPatches.length + manifestedRipples.length + manifestedSteps.length,
  };
}

const CHINESE_SMALL_NUM: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseAbsoluteDayFromLabel(label: string | undefined): number | undefined {
  if (!label) return undefined;
  const trimmed = label.trim();
  const zhNum = /第\s*(\d+)\s*[天日]/.exec(trimmed);
  if (zhNum) return Number(zhNum[1]);
  const enNum = /\bday\s*#?\s*(\d+)\b/i.exec(trimmed);
  if (enNum) return Number(enNum[1]);
  const zhWord = /第\s*([一二两三四五六七八九十])\s*[天日]/.exec(trimmed);
  if (zhWord && CHINESE_SMALL_NUM[zhWord[1]!] !== undefined) return CHINESE_SMALL_NUM[zhWord[1]!];
  return undefined;
}

function parseRelativeJumpDaysFromLabel(label: string | undefined): number | undefined {
  if (!label) return undefined;
  const trimmed = label.trim();
  const numAfter = /(\d+(?:\.\d+)?)\s*(?:天|日|days?)\s*(?:后|之后|later)/i.exec(trimmed);
  if (numAfter) return Number(numAfter[1]);
  const plusNum = /\+\s*(\d+(?:\.\d+)?)\s*(?:天|日|d|days?)\b/i.exec(trimmed);
  if (plusNum) return Number(plusNum[1]);
  const zhWordAfter = /([一二两三四五六七八九十])\s*[天日]\s*(?:后|之后)/.exec(trimmed);
  if (zhWordAfter && CHINESE_SMALL_NUM[zhWordAfter[1]!] !== undefined)
    return CHINESE_SMALL_NUM[zhWordAfter[1]!];
  if (trimmed.includes('数日后') || trimmed.includes('几天后')) return 3;
  if (trimmed.includes('半月后')) return 15;
  if (trimmed.includes('一月后') || trimmed.includes('一个月后')) return 30;
  if (trimmed.includes('次日') || trimmed.includes('翌日')) return 1;
  return undefined;
}

function deriveStoryTimeDeltaDaysFromSceneGraph(
  sceneGraph: SceneGraph | undefined,
  episodeOutlines: readonly EpisodeOutline[] | undefined,
  episodeId: string | undefined,
): number {
  if (!sceneGraph || !episodeId) return 0;
  const currScenes = fullNodesForEpisode(sceneGraph, episodeId);
  if (currScenes.length === 0) return 0;
  const labelOf = (sc: (typeof currScenes)[number]) => {
    const lt = 'literaryTime' in sc ? sc.literaryTime : undefined;
    return lt?.rawLabel?.trim() || lt?.fuzzyLabel?.trim() || sc.storyTimeLabel;
  };
  const absDayOf = (sc: (typeof currScenes)[number]) => {
    const lt = 'literaryTime' in sc ? sc.literaryTime : undefined;
    return typeof lt?.dayOffset === 'number' && Number.isFinite(lt.dayOffset)
      ? lt.dayOffset
      : parseAbsoluteDayFromLabel(labelOf(sc));
  };
  let maxRelativeJump = 0;
  let currMaxAbsDay: number | undefined;
  for (const sc of currScenes) {
    const rel = parseRelativeJumpDaysFromLabel(labelOf(sc));
    if (rel !== undefined && rel > maxRelativeJump) maxRelativeJump = rel;
    const abs = absDayOf(sc);
    if (abs !== undefined && (currMaxAbsDay === undefined || abs > currMaxAbsDay))
      currMaxAbsDay = abs;
  }
  if (maxRelativeJump > 0) return maxRelativeJump;
  if (currMaxAbsDay !== undefined && Array.isArray(episodeOutlines) && episodeOutlines.length > 0) {
    const sorted = [...episodeOutlines].sort((a, b) => a.index - b.index);
    const currIdx = sorted.findIndex((e) => e.id === episodeId);
    if (currIdx > 0) {
      let prevMaxAbsDay: number | undefined;
      for (const sc of fullNodesForEpisode(sceneGraph, sorted[currIdx - 1]!.id)) {
        const abs = absDayOf(sc);
        if (abs !== undefined && (prevMaxAbsDay === undefined || abs > prevMaxAbsDay))
          prevMaxAbsDay = abs;
      }
      if (prevMaxAbsDay !== undefined && currMaxAbsDay >= prevMaxAbsDay)
        return currMaxAbsDay - prevMaxAbsDay;
    }
  }
  return 0;
}

function detectStoryUnitEndBoundary(input: WorldSimTickTriggerEvaluationInput): boolean {
  if (input.triggerOnStoryUnitBoundary === false) return false;
  if (input.explicitStoryUnitBoundary === true) return true;
  if (
    !input.episodeId ||
    !Array.isArray(input.episodeOutlines) ||
    input.episodeOutlines.length === 0
  ) {
    return false;
  }

  const sorted = [...input.episodeOutlines].sort((a, b) => a.index - b.index);
  const currPos = sorted.findIndex((e) => e.id === input.episodeId);
  if (currPos < 0) return false;
  const currEp = sorted[currPos]!;

  if (normalizeUnitPhase(currEp.unit_phase) === 'harvest') {
    return true;
  }

  const currUnitRef = resolveEpisodeUnitRef(currEp as EpisodeOutline & { story_unit_id?: unknown });
  const mergedUnits = collectAllStoryUnits({
    phases: input.outlinePhases as
      | ReadonlyArray<{ id?: string; story_units?: ReadonlyArray<Record<string, unknown>> }>
      | undefined,
    story_units: input.storyUnits as ReadonlyArray<Record<string, unknown>> | undefined,
  }) as unknown as Array<{ id?: string; start_episode_index?: number; end_episode_index?: number }>;

  for (const unit of mergedUnits) {
    if (!unit) continue;
    const matchesUnit =
      (currUnitRef && unit.id && unit.id.trim() === currUnitRef) ||
      (typeof unit.start_episode_index === 'number' &&
        typeof unit.end_episode_index === 'number' &&
        currEp.index >= unit.start_episode_index &&
        currEp.index <= unit.end_episode_index);
    if (
      matchesUnit &&
      typeof unit.end_episode_index === 'number' &&
      currEp.index === unit.end_episode_index
    ) {
      return true;
    }
  }

  if (currUnitRef) {
    const sameUnitEps = sorted.filter(
      (e) =>
        resolveEpisodeUnitRef(e as EpisodeOutline & { story_unit_id?: unknown }) === currUnitRef,
    );
    const isLastOfUnit =
      sameUnitEps.length > 0 && sameUnitEps[sameUnitEps.length - 1]!.id === currEp.id;
    const nextEp = sorted[currPos + 1];
    const nextUnitRef = nextEp
      ? resolveEpisodeUnitRef(nextEp as EpisodeOutline & { story_unit_id?: unknown })
      : undefined;
    if (isLastOfUnit && ((nextUnitRef && nextUnitRef !== currUnitRef) || sameUnitEps.length >= 2)) {
      return true;
    }
  }

  return false;
}

/**
 * 写后世界模拟 V2 异步推演触发器纯代码判定（复用 `worldSim/worldClockEngine.shouldTriggerAutoWorldSimTick` 单源真值）：
 * - 仅当 `autonomyMode ∈ {'undercurrent_auto', 'sandbox_emergent'}`（`passive_ledger` 或静默兼容老书严格零触发）；
 * - 命中 **`StoryUnit` 收尾边界** 或 **`Δt >= 3 天`**（可配置阈值）时返回 `shouldTrigger: true`。
 */
export function evaluateWorldSimTickTrigger(
  input: WorldSimTickTriggerEvaluationInput,
): WorldSimTickTriggerDecision {
  const isStoryUnitBoundary = detectStoryUnitEndBoundary(input);
  let storyTimeDeltaDays = 0;
  if (
    typeof input.explicitStoryTimeDeltaDays === 'number' &&
    Number.isFinite(input.explicitStoryTimeDeltaDays)
  ) {
    storyTimeDeltaDays = Math.max(0, input.explicitStoryTimeDeltaDays);
  } else if (
    typeof input.currentStoryTimeDays === 'number' &&
    Number.isFinite(input.currentStoryTimeDays) &&
    typeof input.previousStoryTimeDays === 'number' &&
    Number.isFinite(input.previousStoryTimeDays)
  ) {
    storyTimeDeltaDays = Math.max(0, input.currentStoryTimeDays - input.previousStoryTimeDays);
  } else {
    storyTimeDeltaDays = deriveStoryTimeDeltaDaysFromSceneGraph(
      input.sceneGraph,
      input.episodeOutlines,
      input.episodeId,
    );
  }

  const thresholdDays =
    typeof input.storyTimeTriggerDeltaDays === 'number' &&
    Number.isFinite(input.storyTimeTriggerDeltaDays) &&
    input.storyTimeTriggerDeltaDays > 0
      ? input.storyTimeTriggerDeltaDays
      : WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS;

  const coreDecision = shouldTriggerAutoWorldSimTick({
    configuredAutonomyMode: input.configuredAutonomyMode,
    hasAnyNpcAutonomy: Boolean(input.hasAnyNpcAutonomy),
    isNewOrEnabledProject: Boolean(input.isNewOrEnabledProject),
    isStoryUnitBoundary,
    storyTimeDeltaDays,
    storyTimeTriggerDeltaDays: thresholdDays,
    triggerOnStoryUnitBoundary: input.triggerOnStoryUnitBoundary,
  });

  if (coreDecision.effectiveAutonomyMode === 'passive_ledger') {
    return {
      shouldTrigger: false,
      autonomyMode: 'passive_ledger',
      isStoryUnitBoundary: false,
      storyTimeDeltaDays: 0,
      reason: 'passive_ledger',
    };
  }

  if (coreDecision.shouldTrigger && coreDecision.triggerKind) {
    return {
      shouldTrigger: true,
      autonomyMode: coreDecision.effectiveAutonomyMode,
      triggerKind: coreDecision.triggerKind,
      isStoryUnitBoundary: coreDecision.triggerKind === 'story_unit_boundary',
      storyTimeDeltaDays,
    };
  }

  return {
    shouldTrigger: false,
    autonomyMode: coreDecision.effectiveAutonomyMode,
    isStoryUnitBoundary: false,
    storyTimeDeltaDays,
    reason: 'threshold_not_met',
  };
}

/** world-merge-node deps（writer/publisher DI + Wave 9A 可选对账/异步推演端口）。 */
export interface WorldMergeNodeDeps {
  /**
   * 可选写入器。缺省 → merge 节点只产 artifact 不落表（graceful，测试用 / 工具未注册时）。
   * 生产环境由 chapter-chain.ts 装配处注入（调 write_world_events builtin）。
   */
  writeWorldEvents?: WorldWriter;
  /**
   * task2 S4/F3 可选整章发布器。注入 → merge 走 envelope 发布路径（5 轴全 succeeded 才发布；任一轴
   * 失败仍发 envelope——shell 落 durable failed 生成行，membership 不动，**不回退 per-slice 半发布**：
   * 「部分失败冒充成功零事件 / 新旧混代」正是 S4 要修的静默病）。未注入 → legacy per-slice 路径
   * （task3 workflow.ts 等未接线调用方的既有行为，root 集成后收敛到发布路径）。
   */
  publishWorldGeneration?: WorldGenerationPublisher;
  /** Wave 9A：可选写后正文显化暗流对账端口（缺省尝试读取模块级注册器，均缺省时安全 no-op）。 */
  reconcileUndercurrentManifestation?: UndercurrentManifestationReconciler;
  /** Wave 9A：可选异步非阻断世界模拟推演调度端口（缺省尝试读取模块级注册器，绝不阻塞正文流式输出）。 */
  scheduleWorldSimTick?: WorldSimTickScheduler;
  /** Wave 2 / WS-2：可选关系图增量同步器（缺省自动桥接 `relationship_graph_apply` 原生通道）。 */
  applyRelationshipGraph?: RelationshipGraphApplier;
}

/** world-merge-node 产出 artifact（writes 摘要 + 落表结果）。 */
export interface WorldStateEventsArtifact {
  /** 本链段提取 + merge 后的写入集合（sliceId/storyTime/patch 数/subject 数）。 */
  writes: Array<{
    sliceId: string;
    storyTime: number;
    title: string;
    patchCount: number;
    subjectCount: number;
  }>;
  /** 总 patches 数（跨 writes）。 */
  totalPatches: number;
  /** 总 subjects 数（跨 writes）。 */
  totalSubjects: number;
  /** 写入失败的 sliceId + 错误信息（writer 抛错时记；链段不崩，继续下一 write）。 */
  writeErrors: Array<{ sliceId: string; error: string }>;
  /**
   * task2 S4/F3 整章生成结局（publishWorldGeneration 注入时填充；undefined = legacy per-slice 路径）。
   * published=false 的 failed/rejected = durable 生成行已记、membership 未动（诚实失败 ≠ 成功零事件）。
   */
  generation?: {
    episodeId: string;
    axisOutcomes: WorldGenerationAxisOutcomes;
    allAxesSucceeded: boolean;
    published: boolean;
    generation?: number;
    generationStatus?: 'published' | 'failed' | 'rejected';
    detail?: string;
  };
  /** Wave 9A：写后暗流显化对账与异步推演触发摘要（仅当挂载端口或存在 V2 暗流上下文时填充，老测零变更）。 */
  worldSimV2?: {
    manifestedPatchCount: number;
    manifestedRippleCount: number;
    manifestedStepCount: number;
    tickScheduled: boolean;
    autonomyMode: WorldSimAutonomyMode;
    triggerKind?: Extract<WorldSimTickTriggerKind, 'story_unit_boundary' | 'story_time_jump'>;
    storyTimeDeltaDays: number;
    skippedReason?: 'passive_ledger' | 'threshold_not_met' | 'no_scheduler';
  };
  /** Wave 2 / WS-2：E1 关系增量经 `relationship_graph_apply` 原生通道回流人物关系图摘要。 */
  relationshipGraphSync?: {
    actionsAttempted: number;
    applied: boolean;
    skippedReason?: string;
    error?: string;
  };
  epistemicGateAudit?: EpistemicGateAudit;
}

const WORLD_MERGE_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'world-merge-node',
  displayName: 'World State Merge Node',
  inputSchemaName: 'perAxisEvents',
  outputSchemaName: 'worldStateEvents',
  requiredArtifactKeys: [
    'world_events.physical',
    'world_events.cognitive',
    'world_events.emotional',
    'world_events.relational',
    'world_events.factional',
  ],
  producedArtifactKeys: ['world_state.events'],
  // 写 closure_world_state 派生表（DB 副作用）；'persist_artifact' 是枚举内最接近的（无 'write_db' 项）。
  sideEffects: ['persist_artifact'],
};

/**
 * 构造 merge 节点（纯代码：merge + 写表）。
 *
 * run 流程：
 *  1. 读 `world_events.*` artifacts（C1 仅 physical；C2 扩）→ PerAxisEvents。
 *  2. resolve episodeId（slice.id 前缀；缺省 'unknown'）。
 *  3. mergeWorldEvents(perAxis, episodeId) → MergedWorldWrite[]（机械组装：storyTime 窗对齐 + 跨轴引用链接 +
 *     subjects 收集；**非语义对账**）。
 *  4. 逐 write：若 writeWorldEvents 注入 → 调它落表（try/catch 单 write 失败不崩链，记 writeErrors 续跑）；
 *     未注入 → skip 落表（graceful，测试用）。
 *  5. 产 `world_state.events` artifact（writes 摘要 + totalPatches/Subjects + writeErrors）。
 *
 * 范式判据（ADR-3）：merge = 纯代码机械组装（非语义）；写表 = 副作用（writer DI'd）。
 * 不判「这条 patch 该不该写」「merge 对不对」（归提取器 LLM + Reader-Audit）。
 *
 * @param deps writer DI（缺省 → 不落表，只产 artifact）。
 */
function asRecordOpt(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractTriggerInputsFromRun(
  run: RunSnapshot,
  episodeId: string,
): WorldSimTickTriggerEvaluationInput {
  const artifacts = run.artifacts;
  const basisProject = asRecordOpt(asRecordOpt(artifacts['native_chapter_source_basis'])?.project);
  const v2State = asRecordOpt(artifacts['world_sim_v2_state']);
  const v2Config =
    asRecordOpt(artifacts['world_sim_v2']) ?? asRecordOpt(basisProject?.world_sim_v2);
  const creativePrefs =
    asRecordOpt(artifacts['creative_preferences']) ??
    asRecordOpt(basisProject?.creative_preferences);

  const rawConfigured =
    artifacts['world_sim_autonomy_mode'] ??
    v2Config?.autonomyMode ??
    v2State?.configuredAutonomyMode ??
    v2State?.effectiveAutonomyMode ??
    creativePrefs?.worldSimAutonomyMode;
  const parsedMode = worldSimAutonomyModeSchema.safeParse(rawConfigured);
  const configuredAutonomyMode = parsedMode.success ? parsedMode.data : undefined;

  const rawCards = artifacts['asset_cards'] ?? basisProject?.asset_cards;
  const hasAnyNpcAutonomy =
    Array.isArray(rawCards) &&
    rawCards.some((raw) => {
      const c = raw as Partial<AssetCard> | undefined;
      if (!c || c.type !== 'character' || !c.npcAutonomy) return false;
      const a = c.npcAutonomy;
      return Boolean(
        a.independentAgenda?.trim() ||
          a.localSuperiority?.trim() ||
          a.resourceCeiling?.trim() ||
          a.flipPrerequisites?.trim(),
      );
    });

  const isNewOrEnabledProject = Boolean(
    v2Config?.enabled === true ||
      v2State !== undefined ||
      artifacts['world_sim_v2_enabled'] === true,
  );

  const rawOutlines = artifacts['episode_outlines'] ?? basisProject?.episode_outlines;
  const episodeOutlines: EpisodeOutline[] | undefined = Array.isArray(rawOutlines)
    ? (rawOutlines as EpisodeOutline[])
    : asRecordOpt(rawOutlines) && Array.isArray(asRecordOpt(rawOutlines)?.episodes)
      ? (asRecordOpt(rawOutlines)?.episodes as EpisodeOutline[])
      : undefined;

  const outlineV2 = asRecordOpt(basisProject?.outline_v2) ?? asRecordOpt(basisProject?.outline);
  const outlinePhases = (artifacts['outline_phases'] ?? outlineV2?.phases) as
    | WorldSimTickTriggerEvaluationInput['outlinePhases']
    | undefined;
  const storyUnits = (artifacts['story_units'] ?? outlineV2?.story_units) as
    | WorldSimTickTriggerEvaluationInput['storyUnits']
    | undefined;

  const explicitDelta = artifacts['world_sim_story_time_delta_days'];
  const prevDays = artifacts['world_sim_prev_story_time_days'];
  const currDays = artifacts['world_sim_story_time_days'];
  const explicitBoundary = artifacts['world_sim_story_unit_boundary'];

  return {
    episodeId,
    configuredAutonomyMode,
    hasAnyNpcAutonomy,
    isNewOrEnabledProject,
    ...(typeof v2Config?.triggerOnStoryUnitBoundary === 'boolean'
      ? { triggerOnStoryUnitBoundary: v2Config.triggerOnStoryUnitBoundary }
      : {}),
    ...(typeof v2Config?.storyTimeTriggerDeltaDays === 'number'
      ? { storyTimeTriggerDeltaDays: v2Config.storyTimeTriggerDeltaDays }
      : {}),
    ...(typeof explicitBoundary === 'boolean'
      ? { explicitStoryUnitBoundary: explicitBoundary }
      : {}),
    ...(typeof explicitDelta === 'number' && Number.isFinite(explicitDelta)
      ? { explicitStoryTimeDeltaDays: explicitDelta }
      : {}),
    ...(typeof prevDays === 'number' && Number.isFinite(prevDays)
      ? { previousStoryTimeDays: prevDays }
      : {}),
    ...(typeof currDays === 'number' && Number.isFinite(currDays)
      ? { currentStoryTimeDays: currDays }
      : {}),
    ...(episodeOutlines ? { episodeOutlines } : {}),
    ...(storyUnits ? { storyUnits } : {}),
    ...(outlinePhases ? { outlinePhases } : {}),
    sceneGraph: (artifacts['scene_graph'] ?? basisProject?.scene_graph) as SceneGraph | undefined,
  };
}

export async function runPostWorldMergeWorldSimV2Hooks(params: {
  run: RunSnapshot;
  episodeId: string | undefined;
  writes: readonly MergedWorldWrite[];
  reconcileHook?: UndercurrentManifestationReconciler;
  scheduleHook?: WorldSimTickScheduler;
}): Promise<WorldStateEventsArtifact['worldSimV2'] | undefined> {
  const { run, episodeId, writes } = params;
  if (!episodeId) return undefined;
  if (
    resolvePostWriteDualTrackPolicy({
      projectPath: run.projectPath,
      artifacts: run.artifacts,
      episodeId,
    }).shouldSkipPublicPostWrite
  ) {
    return undefined;
  }

  const reconciler = params.reconcileHook ?? getPostWorldMergeUndercurrentReconciler();
  const scheduler = params.scheduleHook ?? getWorldSimTickScheduler();
  const artifacts = run.artifacts;
  const hasV2Artifacts = Boolean(
    artifacts['world_sim_v2_state'] !== undefined ||
      artifacts['world_sim_patches'] !== undefined ||
      artifacts['world_sim_autonomy_mode'] !== undefined ||
      artifacts['world_sim_v2'] !== undefined ||
      artifacts['world_sim_story_time_delta_days'] !== undefined ||
      artifacts['world_sim_story_unit_boundary'] !== undefined,
  );

  if (!reconciler && !scheduler && !hasV2Artifacts) {
    return undefined;
  }

  const derivedPatches = buildDerivedPatchManifestCandidates(writes, episodeId);
  let manifestedPatchCount = 0;
  let manifestedRippleCount = 0;
  let manifestedStepCount = 0;

  if (reconciler) {
    try {
      const hookRes = await reconciler({
        projectPath: run.projectPath,
        episodeId,
        writes,
        derivedPatches,
        run,
      });
      if (hookRes) {
        manifestedPatchCount = hookRes.manifestedPatchCount;
        manifestedRippleCount = hookRes.manifestedRippleCount;
        manifestedStepCount = hookRes.manifestedStepCount;
      }
    } catch (err) {
      logger.warn(
        { episodeId, err: err instanceof Error ? err.message : String(err) },
        'world-merge-node: reconcileUndercurrentManifestation hook failed cleanly (non-blocking)',
      );
    }
  } else {
    const v2State = asRecordOpt(artifacts['world_sim_v2_state']);
    const rawSimPatches = (artifacts['world_sim_patches'] ?? v2State?.recentPatches) as
      | readonly WorldSimPatch[]
      | undefined;
    const rawRipples = (artifacts['world_sim_ripples'] ?? v2State?.ripples) as
      | readonly CausalRipple[]
      | undefined;
    const rawClocks = (artifacts['world_sim_actor_clocks'] ?? v2State?.activeActorClocks) as
      | readonly ActorAgendaClock[]
      | undefined;
    if (
      (Array.isArray(rawSimPatches) && rawSimPatches.length > 0) ||
      (Array.isArray(rawRipples) && rawRipples.length > 0) ||
      (Array.isArray(rawClocks) && rawClocks.length > 0)
    ) {
      const reconciled = reconcileUndercurrentManifestation({
        episodeId,
        derivedPatches,
        activeSimPatches: Array.isArray(rawSimPatches) ? rawSimPatches : undefined,
        activeRipples: Array.isArray(rawRipples) ? rawRipples : undefined,
        activeActorClocks: Array.isArray(rawClocks) ? rawClocks : undefined,
      });
      manifestedPatchCount = reconciled.manifestedPatches.length;
      manifestedRippleCount = reconciled.manifestedRipples.length;
      manifestedStepCount = reconciled.manifestedSteps.length;
    }
  }

  const triggerDecision = evaluateWorldSimTickTrigger(extractTriggerInputsFromRun(run, episodeId));
  let tickScheduled = false;
  let skippedReason: 'passive_ledger' | 'threshold_not_met' | 'no_scheduler' | undefined =
    triggerDecision.reason;

  if (
    triggerDecision.shouldTrigger &&
    triggerDecision.triggerKind &&
    triggerDecision.autonomyMode !== 'passive_ledger'
  ) {
    if (scheduler) {
      tickScheduled = true;
      skippedReason = undefined;
      const tickPayload: ScheduleWorldSimTickPayload = {
        projectPath: run.projectPath,
        episodeId,
        autonomyMode: triggerDecision.autonomyMode,
        triggerKind: triggerDecision.triggerKind,
        storyTimeDeltaDays: triggerDecision.storyTimeDeltaDays,
        isStoryUnitBoundary: triggerDecision.isStoryUnitBoundary,
        derivedPatchCount: derivedPatches.length,
        manifestedCount: manifestedPatchCount + manifestedRippleCount + manifestedStepCount,
      };
      // 严格异步非阻断（fire-and-forget）：绝不 await 推演耗时，零阻断正文流式输出与链段收尾。
      try {
        const pending = scheduler(tickPayload);
        void Promise.resolve(pending).catch((err) => {
          logger.warn(
            { episodeId, err: err instanceof Error ? err.message : String(err) },
            'world-merge-node: async scheduleWorldSimTick rejected cleanly',
          );
        });
      } catch (err) {
        logger.warn(
          { episodeId, err: err instanceof Error ? err.message : String(err) },
          'world-merge-node: async scheduleWorldSimTick threw synchronously',
        );
      }
    } else {
      skippedReason = 'no_scheduler';
    }
  }

  return {
    manifestedPatchCount,
    manifestedRippleCount,
    manifestedStepCount,
    tickScheduled,
    autonomyMode: triggerDecision.autonomyMode,
    ...(triggerDecision.triggerKind ? { triggerKind: triggerDecision.triggerKind } : {}),
    storyTimeDeltaDays: triggerDecision.storyTimeDeltaDays,
    ...(skippedReason ? { skippedReason } : {}),
  };
}

export function createWorldMergeNode(deps: WorldMergeNodeDeps): AgentNode {
  const {
    writeWorldEvents,
    publishWorldGeneration,
    reconcileUndercurrentManifestation: reconcileHook,
    scheduleWorldSimTick: scheduleHook,
    applyRelationshipGraph,
  } = deps;
  return {
    contract: WORLD_MERGE_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;

      const perAxis: PerAxisEvents = {
        physical: run.artifacts['world_events.physical'] as AxisExtraction | undefined,
        cognitive: run.artifacts['world_events.cognitive'] as AxisExtraction | undefined,
        emotional: run.artifacts['world_events.emotional'] as AxisExtraction | undefined,
        relational: run.artifacts['world_events.relational'] as AxisExtraction | undefined,
        factional: run.artifacts['world_events.factional'] as AxisExtraction | undefined,
      };
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      if (!episodeId) {
        logger.warn(
          'world-merge-node: chapter_brief_input.episodeId missing → skip world-state writes (avoid cross-chapter slice.id collision)',
        );
      }
      const dualTrackPolicy = resolvePostWriteDualTrackPolicy({
        projectPath: run.projectPath,
        artifacts: run.artifacts,
        episodeId,
      });
      if (dualTrackPolicy.shouldSkipPublicPostWrite) {
        return {
          stateKey: 'world_state.events',
          artifact: {
            writes: [],
            totalPatches: 0,
            totalSubjects: 0,
            writeErrors: [],
            skippedDualTrackPolicy: dualTrackPolicy.canonMemoryPolicy,
          },
        };
      }
      const {
        gatedWrites: rawGatedWrites,
        audit: epistemicGateAudit,
        patchIndexMapBySlice,
      } = applyEpistemicAdmissionGateToWrites({
        run,
        writes: mergeWorldEvents(perAxis, episodeId ?? ''),
        episodeId,
      });
      const writes = dualTrackPolicy.shouldSanitizePublicPostWrite
        ? sanitizeWorldWritesForFactsOnly(rawGatedWrites)
        : rawGatedWrites;

      const axisOutcomes = Object.fromEntries(
        worldPatchAxisSchema.options.map((axis) => [
          axis,
          worldAxisOutcomeEntryFor(axis, perAxis[axis] as AxisExtractionWithOutcome | undefined),
        ]),
      ) as WorldGenerationAxisOutcomes;
      const allAxesSucceeded = worldPatchAxisSchema.options.every(
        (axis) => axisOutcomes[axis]?.outcome === 'succeeded',
      );

      const artifact: WorldStateEventsArtifact = {
        writes: [],
        totalPatches: 0,
        totalSubjects: 0,
        writeErrors: [],
        ...(epistemicGateAudit.evaluatedCount > 0 ? { epistemicGateAudit } : {}),
      };

      const runPostMergeHooks = async () => {
        if (episodeId) {
          const relSync = await applyRelationalGraphDeltaAfterMerge({
            run,
            episodeId,
            writes,
            applier: applyRelationshipGraph,
          });
          if (relSync) artifact.relationshipGraphSync = relSync;
        }
        const worldSimV2 = await runPostWorldMergeWorldSimV2Hooks({
          run,
          episodeId,
          writes,
          reconcileHook,
          scheduleHook,
        });
        if (worldSimV2) artifact.worldSimV2 = worldSimV2;
      };
      const recordWriteSummary = (write: MergedWorldWrite) => {
        artifact.writes.push({
          sliceId: write.sliceId,
          storyTime: write.storyTime,
          title: write.title,
          patchCount: write.patches.length,
          subjectCount: write.subjects.length,
        });
        artifact.totalPatches += write.patches.length;
        artifact.totalSubjects += write.subjects.length;
      };

      if (publishWorldGeneration) {
        writes.forEach(recordWriteSummary);
        if (!episodeId) {
          artifact.writeErrors.push({
            sliceId: '(generation)',
            error: 'episodeId missing — generation envelope not publishable (CR-2 skip)',
          });
          return { stateKey: 'world_state.events', artifact };
        }
        const draftText = chapterFinalSourceText(
          run.artifacts,
          scalarOf(artifactAsRecord(run, 'draft.initial')?.text),
        );
        const basis =
          typeof draftText === 'string' && draftText.length > 0
            ? { draftSha256: createHash('sha256').update(draftText, 'utf8').digest('hex') }
            : undefined;
        let publishSucceeded = false;
        try {
          const annotationCandidates = remapAnnotationCandidatesForGatedWrites(
            worldGenerationAnnotationCandidates(perAxis, episodeId),
            patchIndexMapBySlice,
            epistemicGateAudit.rejectedCount,
          );
          const summary = await publishWorldGeneration({
            generation: {
              episodeId,
              axisOutcomes,
              ...(basis !== undefined ? { basis } : {}),
            },
            writes: writes.map(toWriteRequest),
            ...(annotationCandidates.length
              ? { sourceAnnotationCandidates: annotationCandidates }
              : {}),
          });
          if (summary !== undefined) {
            artifact.generation = {
              episodeId,
              axisOutcomes,
              allAxesSucceeded,
              published: summary.published,
              ...(summary.generation !== undefined ? { generation: summary.generation } : {}),
              ...(summary.generationStatus !== undefined
                ? { generationStatus: summary.generationStatus }
                : {}),
              ...(summary.detail !== undefined ? { detail: summary.detail } : {}),
            };
            publishSucceeded = summary.published;
          } else {
            publishSucceeded = true;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn(
            { episodeId, err: msg },
            'world-merge-node: generation publication failed (membership unchanged)',
          );
          artifact.writeErrors.push({ sliceId: '(generation)', error: msg });
        }
        if (publishSucceeded) await runPostMergeHooks();
        return { stateKey: 'world_state.events', artifact };
      }

      for (const write of writes) {
        recordWriteSummary(write);
        if (writeWorldEvents) {
          try {
            await writeWorldEvents(toWriteRequest(write));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(
              { sliceId: write.sliceId, err: msg },
              'world-merge-node: write_world_events failed for slice (continuing)',
            );
            artifact.writeErrors.push({ sliceId: write.sliceId, error: msg });
          }
        }
      }
      await runPostMergeHooks();
      return { stateKey: 'world_state.events', artifact };
    },
  };
}

export { toWriteRequest as worldEventWriteRequest };
function toWriteRequest(write: MergedWorldWrite): WriteWorldStateRequest {
  return {
    slice: {
      id: write.sliceId,
      episodeId: write.episodeId,
      storyTime: write.storyTime,
      title: write.title,
      ...(write.kind !== undefined ? { kind: write.kind } : {}),
      ...(write.summary !== undefined ? { summary: write.summary } : {}),
    },
    patches: write.patches,
    subjects: write.subjects as WorldSubject[],
  };
}
