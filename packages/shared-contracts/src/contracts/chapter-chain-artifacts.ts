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
// 链流程重排 W4（R6 链外重提取）：story-sync 再提取产物 + PatchReview envelope 形态（ReExtractChapterResult）。
import type { NovelStorySyncPayload } from './novel-orchestration';
import type { FieldPatchEntry } from './project-patch';
import { collectRelevantDecisions } from './story-decision';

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

// ── Story 4.0 写章战术链段：initialArtifacts 组装纯函数（design §4.8 / implement.md 6.1/6.2）──
//
// leader `write_chapter` tool（agent）+ dogfood `closure:run-chapter-chain` IPC（shell）两入口都需要把
// project.yaml 的 scene_graph + 设定（2.3 compileSettingPrefix）+ ChapterBrief（leader 填）+ promise_registry
// 组装成链段 initialArtifacts。本函数抽出共享组装逻辑（DRY），两入口各用各的方式拿 ProjectDocument
// （agent 直读 project.yaml + js-yaml；shell 用 local-bff loadProject 带迁移），然后都调本函数。
//
// 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical）：组装 = 纯代码机械拼装（查询/汇编），
// 非语义判断——scene_graph 透传 / 设定 prefix 编译已由 2.3 纯函数负责 / ChapterBrief 透传 leader 填的 LLM 段。
// 不判「这张设定卡重不重要」「这段 brief 好不好」（归 LLM）。
//
// settings_context artifact shape：draft-writer 节点 `scalarOf(artifacts['settings_context'])` 直注 yaml
// `{{projectContext}}` —— 故本函数把设定前缀的 PinnedPrefixItem[] 渲染成单个字符串（label + content 拼接）。
// 4.0 用 `compileSettingPrefix`；4.1 升级为 `compileSettingContext`——拿 layout 契约标记（prefix|breakpoint|suffix）
// + stablePrefix；dynamicSuffix 空（按需检索内容走写手自查工具循环〔8.4〕，非 settings_context；dynamicSuffix
// 缓存接线 defer C3）。draft-writer 消费不变（仍注 `{{projectContext}}` 标量），但源升级为 layout 契约 + 为 C3 cache_control
// wiring 准备（breakpoint 实际注入 = Epic C3）。
//
// ⚠️ 4.1 决策点 1（设定消费路线 = A：artifact 深化，保持单次 generate）：设定消费在链段 child session（短命，
// 单次 generate），pinned 接入无跨场景 cache 收益（cache_control wiring 是 C3）→ 保持 artifact 注入路径，
// 不转 session.pinnedContext。stablePrefix → pinnedContextItem 转 + cache_control wiring defer Epic C3
// （context-management.md 4.1 wiring L62-70）。
//
// 落点 shared-contracts（design §5）：跨包共享（agent tool + shell IPC 都用）。纯函数（无 fs/db/LLM）→
// 可 plain vitest 单测。零 migration（新文件）。
//
// expected_downstream_consumers:
// - Story 4.0 Step 6.1：agent `tool/write-chapter.ts` 读 project.yaml 后调本函数 → runChapterChain。
// - Story 4.0 Step 6.2：shell `ipc/closureChainIpc.ts` loadProject 后调本函数 → runtime.runChapterChain。
// - Story 4.1：settings_context 升级为 compileSettingContext（layout 契约 + stablePrefix；pinned 转 + cache wiring defer C3）。

/** scene_graph zod schema 推导类型（creative-fields 已导出 SceneGraph；此处仅取 schema 做 safeParse）。 */
type SceneGraph = z.infer<typeof sceneGraphSchema>;
/** promise_registry zod schema 推导类型（creative-fields 已导出 PromiseRegistry；此处仅取 schema 做 safeParse）。 */
type PromiseRegistry = z.infer<typeof promiseRegistrySchema>;
/** episode_outlines zod schema 推导条目类型（episodeOutlineSchema 已导出，EpisodeOutline type 未显式导出）。 */
type EpisodeOutline = z.infer<typeof episodeOutlinesSchema>[number];
/** info_release_map zod schema 推导类型（creative-fields 已导出 InfoReleaseMap；此处仅取 schema 做 safeParse）。 */
type InfoReleaseMap = z.infer<typeof infoReleaseMapSchema>;

/**
 * Story 2.5：genreContract artifact commitments 条目的 element schema（per-element safeParse 防腐，
 * mirror storyDecisionSchema 同哲学 CR-4.1-07）。mirror creativeBriefSchema.commitments 的 element shape
 * （`{type:string.min(1), content:string.min(1)}`，creative-fields.ts:83-86）——独立定义非引用 shape，避免
 * schema 耦合（creativeBriefSchema 的其他必填字段如 rawRequirement 不影响 genreContract 抽取）。
 */
const commitmentEntrySchema = zValue.object({
  type: zValue.string().min(1),
  content: zValue.string().min(1),
});

/**
 * Story 2.5：genreContract artifact shape（Reader-Audit `contract` 维数据源，design §2.2 / §4）。
 *
 * 三字段从 creative_brief / world_setting safeParse 后抽（mirror promise_registry 组装模式）：
 * - `commitments`：用户定的核心承诺（`{type,content}[]`，from `creative_brief.commitments`）。
 * - `genre_tags`：题材标签（`string[]`，from `creative_brief.genre_tags`）。
 * - `world_constitution`：世界 impossible list（`string[]`，from `world_setting.world_constitution`）。
 *
 * 范式判据（ADR-3 / `.trellis/spec/core/creative-vs-mechanical.md`）：本 artifact 是机械组装（查询/汇编），
 * 「正文是否违背用户定的核心承诺 / 世界规则」归 L2 LLM 语义裁判（multi-review-agent `contract` 维，
 * 砍旧硬 BLOCK 纯代码引擎假信心门，design §4.1「Subvert execution, not contract」）。graceful：三字段全空
 * → 注入空子段（review `?? ''` → 空串 → 跳过 contract 维不报，mirror promiseLedger empty 哲学）。
 *
 * expected_downstream_consumers:
 * - Story 2.5：Reader-Audit review 节点 `{{genreContract}}` templateVar → multi-review-agent.yaml
 *   `contract` 维判违背（`Contract.commitment-violation` 核心承诺 BLOCK / `Contract.world-rule-break`
 *   世界规则 WARN）。route 边界：`contract` 维 dim name 不含 narrative|discourse 等 hasNarrativeFeatureBlock
 *   正则词 → block 走 route LLM 判常 auto_revise（守 ADR-17，design §1）。
 * - Story 9.4（已兑现）：genreContract.genre_tags 是 Reader-Audit 节点代码侧 fetch query_craft
 *   （craft_type='playbook'、tags=genre_tags、k≤2，mirror fetchExistingPromises registry 直调）的数据源
 *   ——命中 playbook 注入 `{{playbookRefs}}` 对照材料，narrative-feature 维 `trope-staleness` 判定任务
 *   消费（只 warn 不 block）。genre 富信息 schema 扩展无消费者不做（genre_tags 已在 artifact）。
 */
export interface GenreContractArtifact {
  /** 用户定的核心承诺（from creative_brief.commitments，2.4 additive optional / .default([])）。 */
  commitments: Array<{ type: string; content: string }>;
  /** 题材标签（from creative_brief.genre_tags，自由值 string[]，2.4 additive optional / .default([])）。 */
  genre_tags: string[];
  /** 世界 impossible list（from world_setting.world_constitution，2.4 additive optional）。 */
  world_constitution: string[];
}

/**
 * assembleChapterChainArtifacts 输入：ProjectDocument 中链段组装所需字段子集。
 *
 * 扩展 `SettingPrefixInput`（creative_brief/world_setting/asset_cards，2.3 稳定前缀源）加链段专属字段：
 * scene_graph（brief-compiler #6 汇编 + draft-writer storyPlan）/ promise_registry（brief-compiler #7
 * compilePromiseTasks 消费 + story-sync 读）/ episode_outlines（brief-compiler 连续性标注用 episode index）/
 * story_decisions（brief-compiler #8 openDecisions 消费，from project.yaml novel.story_decisions[]，4.1 Step 3）。
 *
 * 完整 ProjectDocument（loadProject 产出 / project.yaml 解析）结构上满足本类型（超集）。story_decisions
 * 在 project.yaml 中嵌于 novel 下，两入口（write-chapter / closureChainIpc）负责从 novel.story_decisions[]
 * 抽出填入此 flat 字段（assemble 统一从此读）。
 */
export type ChapterChainProjectInput = SettingPrefixInput & {
  scene_graph?: SceneGraph;
  promise_registry?: PromiseRegistry;
  episode_outlines?: EpisodeOutline[];
  /** 创作决策 ADR（from project.yaml novel.story_decisions[]，4.1 Step 3；brief-compiler #8 消费）。 */
  story_decisions?: StoryDecision[];
  /** InfoReleaseMap（from project.yaml info_release_map，6.1 creative field；brief-compiler #3 compileInfoRelease 消费）。 */
  info_release_map?: InfoReleaseMap;
  /** EmotionCurve（from project.yaml emotion_curve，5.1 creative field；brief-compiler #10 compileEmotionTarget 消费，5.2）。 */
  emotion_curve?: EmotionCurve;
  /**
   * GrowthCurve（from project.yaml growth_curve，1.1 creative field）。Story 4.4 completeness-verify-node L1
   * 候选汇编消费（角色弧 under-developed 数据源，design §4）。assemble **不注入此字段**进 artifact（4.4 节点
   * 需直读 raw，caller fetch mirror world_state_snapshot/asset_cards optional 注入模式）。raw 形态多样
   * （单条 / array / Record<id, curve>），readGrowthCurves 守卫统一归一为 GrowthCurve[]（arc-coverage.ts 单源，8.5 上提）。
   */
  growth_curve?: unknown;
  /**
   * 项目级主题字符串（from project.yaml meta.theme）。Story 4.4 completeness-verify-node L1 主题候选汇编消费
   * （design §4 主题挣得 missing 数据源）。assemble **不注入此字段**——caller fetch 注入 project_theme artifact
   * （mirror growth_curve / world_state_snapshot optional 注入模式）。creative_brief.theme 作 sibling 声明主题源。
   */
  project_theme?: string;
};

/**
 * 把 `compileSettingPrefix` 产的 PinnedPrefixItem[] 渲染成单个字符串供 draft-writer `{{projectContext}}` 注入。
 *
 * 渲染：每项 `label：\ncontent`，项间空行分隔。空 items → 空串（draft-writer 优雅消费空 projectContext）。
 * priority 降序已由 compileSettingPrefix 保证（core 设定靠前）。
 */
function renderSettingPrefixToString(items: readonly PinnedPrefixItem[]): string {
  if (items.length === 0) return '';
  return items.map((item) => `${item.label}：\n${item.content}`).join('\n\n');
}

/**
 * 组装写章链段 initialArtifacts（design §4.8 / implement.md 6.1/6.2）。
 *
 * 产出 artifact keys（对齐链段节点 requiredArtifactKeys）：
 * - `scene_graph`：from project.scene_graph（缺 → 空图 {nodes:[],edges:[],lines:[]}，schema 默认）。
 * - `settings_context`：from compileSettingContext(project).stablePrefix 渲染成字符串（稳定前缀 + layout 契约；按需检索内容走写手自查工具循环〔8.4〕，dynamicSuffix 缓存接线 defer C3）。
 * - `chapter_brief_input`：`{episodeId, brief: chapterBrief ?? {}}`（brief-compiler 读此透传 LLM 段 #1-5,10）。
 * - `promise_registry`：from project.promise_registry（缺 → {promises:[],beats:[],version:0}，schema 默认；brief-compiler #7 compilePromiseTasks + story-sync 消费）。
 * - `info_release_map`：from project.info_release_map（缺 → {entries:[],version:0}，schema 默认；brief-compiler #3 compileInfoRelease 消费，6.3）。
 * - `emotion_curve`：from project.emotion_curve（缺 → 空 curve，schema 默认；brief-compiler #10 compileEmotionTarget 消费，5.2）。
 * - `episode_outlines`（optional）：from project.episode_outlines（brief-compiler 连续性标注用；缺则降级）。
 * - `story_decisions`：from project.story_decisions（4.1 Step 3；per-element safeParse 防腐，CR-4.1-07：
 *   坏条目单独丢弃不清空整个数组；brief-compiler #8 openDecisions filter status:'open' 消费）。
 * - `genreContract`：from creative_brief.{commitments,genre_tags} + world_setting.world_constitution（Story 2.5；
 *   safeParse 防御，失败 → 空子段；Reader-Audit `contract` 维数据源，graceful 空承诺 → review 跳过不报）。
 *
 * @param project       loaded ProjectDocument 子集（ChapterChainProjectInput）。
 * @param episodeId     本章目标 episode id（承载树原子，refs episode_outlines[].id）。
 * @param chapterBrief  leader 填的 ChapterBrief LLM 段（#1-5,10）；缺 → 空 brief（brief-compiler 填 #6）。
 * @returns  initialArtifacts record（注入 runChapterChain）。
 */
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
  // scene_graph：safeParse 防御（project.yaml 可能带未来字段 / 坏 shape）；失败 → 空图降级（不阻塞链段）。
  const sceneResult = sceneGraphSchema.safeParse(project.scene_graph ?? {});
  const sceneGraph: SceneGraph = sceneResult.success
    ? sceneResult.data
    : sceneGraphSchema.parse({});

  // promise_registry：safeParse 同理；失败 → 空 registry（story-sync rules 路径容忍空）。
  // .parse({promises:[],beats:[],version:0}) 应用 schema defaults（updatedBy 等）——直写 literal 缺默认字段不满足输出类型。
  const registryResult = promiseRegistrySchema.safeParse(
    project.promise_registry ?? { promises: [], beats: [], version: 0 },
  );
  const promiseRegistry: PromiseRegistry = registryResult.success
    ? registryResult.data
    : promiseRegistrySchema.parse({ promises: [], beats: [], version: 0 });

  // info_release_map：safeParse 同理（mirror promise_registry，6.3）；失败 → 空 map（brief-compiler compileInfoRelease
  // 降级 []，不阻塞链段）。.parse({entries:[],version:0}) 应用 schema defaults（updatedBy 等）。
  const infoReleaseResult = infoReleaseMapSchema.safeParse(
    project.info_release_map ?? { entries: [], version: 0 },
  );
  const infoReleaseMap: InfoReleaseMap = infoReleaseResult.success
    ? infoReleaseResult.data
    : infoReleaseMapSchema.parse({ entries: [], version: 0 });

  // emotion_curve：safeParse 同理（mirror info_release_map，5.2）；失败 → 空 curve（brief-compiler compileEmotionTarget
  // 降级 undefined，不阻塞链段）。⚠ emotionCurveSchema.unit 无 .default()（required enum），fallback 须显式
  // 给 unit:'scene'（D-5.1-1：Director per-scene 产 → unit=scene），否则 .parse({}) 抛违「不抛」契约。points/
  // emotional_promises/catharsis_points 有 .default([])。emotionCurveSchema 无 version/updatedBy 字段（field 级
  // sync version 在 field_metadata，mirror emotion_curve 简洁形态）。
  const emotionCurveResult = emotionCurveSchema.safeParse(
    project.emotion_curve ?? { unit: 'scene' },
  );
  const emotionCurve: EmotionCurve = emotionCurveResult.success
    ? emotionCurveResult.data
    : emotionCurveSchema.parse({ unit: 'scene' });

  // genreContract（Story 2.5）：creative_brief.commitments + creative_brief.genre_tags +
  // world_setting.world_constitution 三字段组。**直接防御性字段抽取**（mirror compileSettingPrefix
  // field access pattern——setting-prefix.ts buildCreativeBriefItem/buildWorldSettingItem 同样直读字段非 full
  // schema safeParse）。理由：creativeBriefSchema.rawRequirement 是 required 无 default——full schema safeParse
  // 会因无关字段缺失（如测试 fixture / partial yaml）失败，coupling genreContract 抽取到无关 schema 约束。
  // genreContract 只消费 commitments/genre_tags/world_constitution 三字段，只校验这三字段（per-element safeParse
  // mirror story_decisions CR-4.1-07 哲学）。范式判据（ADR-3 / design §4.1）：artifact 组装 = 纯代码机械
  // （查询/汇编），「正文是否违背承诺」归 L2 LLM 语义裁判（砍旧硬 BLOCK 假信心门）。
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

  // story_decisions：per-element safeParse + filter（CR-4.1-07：旧 `storyDecisionSchema.array().safeParse`
  // 是 all-or-nothing——一条坏决策（如缺必填 risk）清空整个数组 → brief #8 openDecisions 全丢，主笔收不到
  // open 决策警告。改逐条 safeParse：坏条目单独丢弃 + 好条目保留）。shared-contracts 无 logger → silent
  // filter（坏条目丢弃不记日志；brief-compiler #8 filter open 决策容忍空）。
  const storyDecisions: StoryDecision[] = (project.story_decisions ?? []).flatMap((d) => {
    const parsed = storyDecisionSchema.safeParse(d);
    return parsed.success ? [parsed.data] : [];
  });

  // settings_context：稳定前缀直注 draft-writer；默认 chapter POV（'reader' 防剧透）+ 本集在场卡 + 透传 allowAdult/cardSchema。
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
  // Story 8.4 B1（design §2.1）：设定侧编译点段报告（逐 PinnedPrefixItem 一段，token 估算单源
  // estimateTextTokens）——随 initialArtifacts 携带到链内，brief-compiler 节点（总额判定汇总点 D3）与
  // brief 侧段报告汇总判档。**本编译点不判总额**（两编译点不各自判总额）；设定侧无 L1/L2 降级动作
  // （铁律目录/指针 + 整体骨架单元，无机械子项通道——膨胀落 L3 人裁，见 estimateSettingsSegments 注释）。
  const settingsContextReport = estimateSettingsSegments(prefixItems);

  const artifacts: Record<string, unknown> = {
    scene_graph: sceneGraph,
    settings_context: settingsContext,
    chapter_brief_input: { episodeId, brief: chapterBrief ?? {} },
    promise_registry: promiseRegistry,
    info_release_map: infoReleaseMap,
    emotion_curve: emotionCurve,
    story_decisions: storyDecisions,
    // Story 2.5：Reader-Audit contract 维数据源（design §2.2 / §4）。review 节点 `{{genreContract}}`
    // templateVar 消费 → multi-review-agent.yaml 判违背。graceful 空子段 → review 跳过 contract 维不报。
    genreContract,
    // Story 8.4 B1：设定侧编译点段报告（brief-compiler 汇总点消费；见上 settingsContextReport 注释）。
    settings_context_report: settingsContextReport,
  };

  // episode_outlines optional 注入（brief-compiler 连续性标注用；缺则连续性降级，场列表仍准确）。
  if (project.episode_outlines) {
    artifacts.episode_outlines = project.episode_outlines;
  }

  return artifacts;
}

// ── CR-7：`closure:run-chapter-chain` IPC 入口 Zod 校验 ──
//
// write_chapter agent tool 有 chapterBriefSchema 校验（write-chapter.ts params），但 dogfood IPC 入口
// 此前裸接收 RunChapterChainInput（无 Zod 守门）——两入口不一致。CR-7 补 IPC 入口校验：复用
// chapterBriefSchema.optional()（单源真值，非重造）+ projectPath/episodeId required + sceneIds/chapterId
// optional。handler（closureChainIpc.ts）入口 safeParse → 失败按 spec 模式 A 返 {status:'error', errors:[...]}。
//
// 零 migration：纯 additive（新导出 schema），不改 RunChapterChainInput type（结构兼容）。

/**
 * `closure:run-chapter-chain` IPC 请求体 Zod schema（CR-7）。
 *
 * 复用 chapterBriefSchema.optional()（leader 填的 LLM 段 #1-5,10，全 optional 容忍）。
 * projectPath/episodeId required（loadProject + brief-compiler 必需）；sceneIds/chapterId optional。
 * chapterId（4.1 Step 4）：用户工作台选章直传，绕过 episode.index→sort_order 映射推断（优先）。
 */
export const runChapterChainInputSchema = zValue.object({
  actionId: zValue.string().trim().min(1).max(128),
  projectPath: zValue.string().min(1),
  episodeId: zValue.string().min(1),
  readContext: readContextSelectionSchema.optional(),
  chapterBrief: chapterBriefSchema.optional(),
  sceneIds: zValue.array(zValue.string()).optional(),
  chapterId: zValue.string().optional(),
  postWriteMode: zValue.enum(['full_5axis', 'compact_budgeted']).optional(),
  autonomy: zValue.enum(['readonly', 'suggest', 'auto']).default('auto'),
});

// ── Story 4.3 Step 3：`closure:resume-chapter-chain` IPC 入口 Zod 校验（design §3.5 / controller resume 设计）──
//
// resume/redo/abort 走结构化 IPC（**非** leader LLM 解释用户消息）——mirror 4.6 PatchReview accept/reject 模式
// （UI 直接调结构化入口）。理由（controller）：leader 已决策「写这章」（初始 write_chapter），resume/redo/abort
// 是该决策的战术续跑，结构化可靠（ADR-17「leader 编排战略」不冲突——战略已定）。范式判据：mode 推导 + resume
// 分派 = 纯代码机械（非 LLM）。
//
// action 三档（mirror write_chapter paused summary 的 resumeOptions）：
// - continue：resume 续跑（跳已完成节点，design §3.3）。
// - redo：resume + 移除 redo.nodeId 出 resumedCompletedNodes 让其重跑 + feedback 注入 draft-writer prompt（design §3.4）。
// - abort：清 chainSnapshot（弃链段）。
//
// feedback 仅 redo 用（optional——redo 不带 feedback 也合法，等同「重跑无特殊指令」）。chapterId optional（UI
// 透传，持久化映射用；与 run-chapter-chain 同语义）。sessionId required = chainSnapshot 所在 parent 会话
// （leader session / dogfood stub parent）。

/**
 * `closure:resume-chapter-chain` IPC 请求体 Zod schema（Story 4.3 Step 3）。
 *
 * projectPath/sessionId required（路径守卫 + chainSnapshot 读回键）；action 封闭 enum（continue/redo/abort，
 * 机械控制信号）；chapterId/feedback optional。redo 不强制 feedback（空 feedback = 无指令重跑）。
 *
 * Story 7.1 Route 1：加 `revisionIntent` optional（B trigger 选区精修，revision_intent artifact 注入；
 * revisionIntentSchema 守卫 shape）。与 feedback 可共存（feedback 补充说明 / revisionIntent 结构化意图）。
 */
export const resumeChapterChainInputSchema = zValue
  .object({
    projectPath: zValue.string().min(1),
    sessionId: zValue.string().min(1),
    expectedRunId: zValue.string().min(1).optional(),
    chapterId: zValue.string().optional(),
    // 链流程重排 W2：+ 'accept'（终稿 checkpoint 专属——接受终稿，可携 editedDraft；其余 stage 沿用
    // continue/redo/abort）。机械控制信号封闭 enum。
    action: zValue.enum(['continue', 'accept', 'redo', 'abort']),
    feedback: zValue.string().optional(),
    revisionIntent: revisionIntentSchema.optional(),
    revisionScope: zValue.enum(['surgical', 'local_patch', 'whole_chapter_reshape']).optional(),
    // Story 7.2：art-mode force-accept（soft-violation pause 后作者强行放行）。**仅 action=redo 时透传**
    // （IPC redoOpts 据 guardOverride 切 redo.nodeId=revision-guard-agent；soft-violation pause 时 guard 已在
    // completedNodes，continue 会跳过 → splice 不发生，故 force-accept 必须 redo）。
    guardOverride: zValue.enum(['force-accept']).optional(),
    // 链流程重排 W2（R3 终稿手改通道）：人手改正文**全文**（终稿卡编辑面产出）。resume 入口
    // （shell）先 F1a 立即落正文（editedDraft 覆写 draft.initial.text + wordCount 机械重算）再续跑
    // E 段——E 段对改后正文提取。**仅 action=accept 合法**（accept 是终稿 checkpoint 专属动作）。
    // 与 revisionIntent/feedback 不同：editedDraft 是整稿直给非意图编译——人改不走 optimizer（人改
    // 是最高权威，三层权威「用户原话硬」）。
    editedDraft: zValue.string().min(1).optional(),
  })
  // BMad CR CR-001：guardOverride 仅 redo 合法。continue+guardOverride 会 silent drop（guard 在 completedNodes
  // 被跳过，force-accept 不发生）—— schema refinement 拒，防 caller 误用（IPC handler 只 redo 透传）。
  .refine((v) => v.guardOverride === undefined || v.action === 'redo', {
    message:
      'guardOverride 仅 action=redo 合法（soft-violation pause 时 guard 已 completedNodes，continue 会跳过）',
    path: ['guardOverride'],
  })
  // 链流程重排 W2：editedDraft 仅 accept 合法（终稿手改是 accept 的可选载荷；redo 回环的改稿意图走
  // feedback/revisionIntent 通道，混入整稿覆写会绕过环内保义链）。mirror guardOverride refine 姿态。
  .refine((v) => v.editedDraft === undefined || v.action === 'accept', {
    message:
      'editedDraft 仅 action=accept 合法（终稿手改全文是接受动作的可选载荷；redo 改稿走 feedback/revisionIntent）',
    path: ['editedDraft'],
  })
  // CR-13（09-13 CR 修复批）：空白串拒收——min(1) 放行 whitespace-only（F1a truthy 判会以空白覆写
  // 正文 / workflow trim 判又静默丢编辑，两侧口径漂移）。schema 侧 trim 非空硬拒，两侧守卫同源。
  .refine((v) => v.editedDraft === undefined || v.editedDraft.trim().length > 0, {
    message: 'editedDraft 不能为空白串（终稿手改需有实质内容；清空正文请用 abort）',
    path: ['editedDraft'],
  });

/**
 * `closure:compile-revision-intent` IPC 请求体 Zod schema（Story 7.1 Route 1）。
 *
 * B trigger 选区精修——UI 用户选段 + 粗指令 → 派 revision-optimizer 编译。projectPath/sessionId required
 * （路径守卫 + 派发 key）；selectedPassage/userInstruction required（核心入参）；chapterContext/auditFindings
 * optional（辅助）。
 */
export const compileRevisionIntentInputSchema = zValue.object({
  projectPath: zValue.string().min(1),
  sessionId: zValue.string().min(1),
  selectedPassage: zValue.string().min(1),
  userInstruction: zValue.string().min(1),
  chapterContext: zValue.string().optional(),
  auditFindings: zValue.string().optional(),
  // 🔑 F2（BMad CR 范式订正）：selectionFrom/selectionTo + draftText required——IPC 层纯代码构造
  // scope.anchor（非 LLM 产）。anchorContextChars optional（default 50）。
  selectionFrom: zValue.number().int().min(0),
  selectionTo: zValue.number().int().min(0),
  draftText: zValue.string(),
  anchorContextChars: zValue.number().int().min(1).optional(),
  revisionScope: zValue.enum(['surgical', 'local_patch', 'whole_chapter_reshape']).optional(),
});

// ── 链流程重排 W4（R6 链外重提取）：`closure:re-extract-chapter` + `closure:chapter-derivation-status` ──
//
// 落盘后手改正文（accept 落盘 → 编辑器改 md）此前零重提取机制（chapterChunkWatcher 只重建检索 chunk，
// world/promise/arc/summary/mention/story-sync 衍生状态无「章改完」入口）；E 段失败章标（derivationStale）
// 也只有 summary 瞬态信号。R6 = 重提取能力（盘上正文 → standalone E 段 → 幂等写）+ 查询面（章卡
// 「重提取」按钮态数据源，UI 归子3）。

/**
 * `closure:re-extract-chapter` IPC 请求体 Zod schema（链流程重排 W4 / R6）。
 *
 * projectPath/chapterId required（路径守卫 + 反向映射键）。autonomy = story-sync 反哺 patches 的档位
 * 分流（auto 直落 / suggest+readonly envelope PatchReview 人审，mirror applyStorySyncOnResume 判定）；
 * 重提取无自然 leader 会话可读 permissionMode，缺省 'suggest'（保守——补丁默认进人审）。
 */
export const reExtractChapterInputSchema = zValue.object({
  projectPath: zValue.string().min(1),
  chapterId: zValue.string().min(1),
  autonomy: zValue.enum(['readonly', 'suggest', 'auto']).default('suggest'),
});

/** 重提取统计（各段计数——context isolation：不灌全 artifacts，只汇总计数供 UI）。 */
export interface ReExtractChapterStats {
  /** E1-E2 world 落表 slice 数。 */
  worldWrites: number;
  /** E1-E2 总 patches 数。 */
  worldPatches: number;
  /** E2 写表失败数（>0 → ok:false 反映）。 */
  worldWriteErrors: number;
  /** E4 检出的 perspective gaps 数。 */
  promiseGaps: number;
  /** E4 涌现产出的 Promise actions 数。 */
  promiseActions: number;
  /** E5 弧节拍数（对终稿声明）。 */
  arcBeats: number;
  /** E7 storyTime 漂移 warning 数。 */
  driftWarnings: number;
  /** E3 情绪校验降级标注（数据源缺陷，如实带出）。 */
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

/** 单章衍生状态行。 */
export interface ChapterDerivationStatusEntry {
  chapterId: string;
  /** 反向映射出的 episode id（映射失败 → 缺省——该章无重提取通道）。 */
  episodeId?: string;
  /** E6 章摘要是否已物化（false = 从未跑过提取段——链前旧章 / E 段失败中断）。 */
  summaryPresent: boolean;
  /**
   * 持久 stale 信号：章摘要 degradedNote 含「正文已修订」标注（degradeMentionLedgerForChapterFile 在
   * 每次章正文写盘点 fire——手改/落盘后均标）。true = 正文在最近一次提取后被改过。
   */
  synopsisStale: boolean;
  /** 派生态：synopsisStale || !summaryPresent（重提取按钮态单字段消费）。 */
  stale: boolean;
}

/** `closure:chapter-derivation-status` 返回。 */
export interface ChapterDerivationStatusResult {
  chapters: ChapterDerivationStatusEntry[];
}

/**
 * Story 4.3 Step 3：write_chapter tool paused summary → `chapter_review` metadata shape（design §3.5 / §3.6）。
 *
 * leader write_chapter 收 paused summary 时产此 metadata 挂 tool result（mirror 4.6 chapter_accept→field_patch
 * metadata 模式）。UI（Step 4 chapterReviewSlice）据此渲染 review 面板 + 派发 resume/redo/abort 动作。
 *
 * - type='chapter_review' 判别符（UI 据此分支 chapter_review 渲染路径，区别于 field_patch / escalate）。
 * - stage：paused checkpoint（brief/draft/verdict），UI 决定 review 形态（draft→prose-review / brief→对话软门 /
 *   verdict→PatchReview，design §5）。
 * - chapterId：UI 跟踪用（来源 write_chapter params.chapterId；缺省→UI 从 active chapter 推）。
 * - draftContent/briefContent：review payload（豁免 context isolation 同 CR-15a prose 是 deliverable）。
 * - resumeOptions：UI 渲染三动作（continue/redo/abort）。封闭 readonly tuple（机械控制信号，非 LLM 判）。
 *
 * additive（新 metadata type，零 migration；不破既有 field_patch metadata）。
 */
export type ChapterReviewMetadata = {
  incompleteOutput?: import('./chapter-review-presentation').IncompleteChapterOutput;
  type: 'chapter_review';
  /** Exact displayed run locator; absence cannot be replaced with a latest-run guess. */
  chainRunId?: string;
  /**
   * checkpoint 阶段。Story 7.2 加 'revision-guard'（段落级改稿保义门 soft-violation pause → art-mode 卡）。
   * 链流程重排 W2 加 'final'（终稿人审——route accept 后、E 段提取前；正文可编辑，accept 可携
   * editedDraft 手改全文）。旧 'draft'/'verdict' 停点已随档位重映射退役（deriveCheckpointPolicy 输出
   * 只含 brief/final；旧 stage paused 快照在 write_chapter 拦截门废弃）——枚举值保留兼容旧持久载荷。
   */
  stage: 'brief' | 'draft' | 'final' | 'verdict' | 'revision-guard';
  chapterId?: string;
  /** draft checkpoint pause 时的正文（review 载荷；brief/verdict pause 缺省）。 */
  draftContent?: string;
  /** brief checkpoint pause 时的 chapter_brief artifact（review 载荷；draft/verdict pause 缺省）。 */
  briefContent?: unknown;
  /**
   * 链流程重排 W2（plan-review M5 字段级 additive 清单）：终稿 checkpoint（stage='final'）的审读摘要
   * ——verdict（review.latest 审读结论）+ reasons（route 理由 + 审读 summary）+ loopCount（自审环迭代数）
   * + capExhausted（环 cap 是否耗尽）。终稿卡据此呈现「AI 自审收敛了几轮、结论如何」。其他 stage 缺省。
   */
  reviewSummary?: { verdict: string; reasons: string[]; loopCount: number; capExhausted: boolean };
  /**
   * 链流程重排 W2（R2 去味门禁）：终稿 checkpoint 的 lint 终态报告（去 AI 味静态扫描 digest——命中
   * 计数 + 高优命中摘录）。终稿卡消费（UI 渲染归子3）。degraded（引擎缺位）时为占位说明串。其他
   * stage 缺省。
   */
  lintReport?: string;
  /**
   * Story 7.2：revision-guard pause（soft-violation）时的保义门载荷（findings + 改前/改后 + L1 幅度）。
   * UI art-mode 卡据此展示，作者决定强行放行/改/取消。其他 stage 缺省。
   */
  revisionGuard?: RevisionGuardArtifact;
  /**
   * Story 8.4 Step 4（A8）：draft pause 因出发核查挂起（矛盾/超限，非正文 review）时的挂起载荷
   * （矛盾/偏离明细或缺漏清单）。UI 据此渲染决断卡（改任务卡/改设定/维持原案→redo，或放弃）；
   * resumeOptions 不含 continue（挂起无正文可续——continue 会跳过 draft-writer 撞 DAG blocked）。
   * 非挂起 pause 缺省。镜像 agent RunSnapshotSummary.researchSuspension（research-brief.ts 单源）。
   */
  researchSuspension?: ResearchSuspension;
  /**
   * resumeOptions：UI 渲染动作按钮（机械控制信号，非 LLM 判）。'accept'（链流程重排 W2）= 终稿
   * checkpoint 专属——接受终稿（可携 editedDraft 手改全文，经 resumeChapterChain action='accept'）；
   * 其余 stage 沿用 continue/redo/abort。
   */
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
