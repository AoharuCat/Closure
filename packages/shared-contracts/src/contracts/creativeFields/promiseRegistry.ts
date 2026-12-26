import { z } from 'zod';
import { groundedBeatReferenceSchema, publishedSourceSpanSchema } from '../grounded-beat';
import { sourceRefSchema } from '../source-lifecycle';

// ── Promise Ledger（Story 6.5：泛化 foreshadow_registry，从 perspective gap 涌现的读者债生命周期）──
//
// 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md，继承 6.1）：
// - 归 LLM：Promise 涌现登记（读 gap + 正文判读者债）+ 叙事工具命名（伏笔/戏剧反讽/悬念/误导）+
//   跨轴 fact join（哪两轴 path 是同一 fact）+ Promise 落地裁判（登记的 plant 是否正文真写）。
// - 归纯代码：派生态计算（derivedStage/beat.state 从 beats/Scene.status 算）+ PromiseBeat 幂等归并 +
//   bounded-action projector（applyPromiseActions）+ 数据迁移 transform（foreshadow-migration.ts）。
//
// Promise 天然跨双轨（NeuroBook PromiseBeat 的 planned/factual 双态，system.md:202）：目标轨 = Promise
// debt 本身 + planned beats（作者/Director 规划）；实际轨 = factual beats（Scene written 后 prose 实际发生）。
// 故 promise_registry 是 creative field（project.yaml，mirror foreshadow_registry + InfoReleaseMap sibling），
// 非 closure_* 派生表（design §5 方案 C）。
//
// 存储态仅 open/fulfilled/abandoned（作者意图）；中间态（planted/echoed/paid_off）从 beats 派生（消费时算，
// 结构不漂移，mirror NeuroBook system.md:204-209）。foreshadow 退化成 setup_payoff 子类（迁移见
// foreshadow-migration.ts：loadProject 就地迁移 transform，零删数据）。
//
// expected_downstream_consumers:
// - Story 6.5：promise-emergence-node 登记（实际轨驱动）+ brief #7 compilePromiseTasks（本章节拍）+
//   Reader-Audit promise-landing 维（落地检查）。
// - Story 6.3：Director 读 InfoReleaseMap 产 ManipulationDirective（sibling 目标轨协调）。
// - Story 4.4：query_promise builtin 消费 Promise 兑现状态（cross-arc 完整性）。
// - Story 8.1：promise_registry snapshot（ChapterStateSummary 物化未决 Promise 清单）。

/** Promise 存储态（作者意图，mirror NeuroBook system.md:73 三态）。中间态不进存储（派生）。 */
export const promiseStatusSchema = z.enum(['open', 'fulfilled', 'abandoned']);
export type PromiseStatus = z.infer<typeof promiseStatusSchema>;

/**
 * Promise 派生阶段（从有效 beats 派生，**不存**——消费时 derivePromiseStage 算）。
 * mirror NeuroBook system.md:206：有 payoff=paid_off / 有 advance|setback=echoed / 有 plant=planted / 否则 unplanted。
 */
export const promiseDerivedStageSchema = z.enum(['unplanted', 'planted', 'echoed', 'paid_off']);
export type PromiseDerivedStage = z.infer<typeof promiseDerivedStageSchema>;

/**
 * Promise 分类词表（先验非门禁，开放 z.string，mirror narrative-enums / POWER_SYSTEM_TYPE_VOCAB 哲学）。
 * 注入 promise-emergence-agent prompt / UI 补全 chips（非下拉单选）。用户/LLM 可写词表外值（零 migration）。
 * foreshadow 迁移时 category='setup_payoff'（foreshadow 是 setup_payoff 子类，epics.md:599）。
 */
export const PROMISE_CATEGORY_VOCAB = [
  {
    value: 'setup_payoff',
    gloss: '契诃夫之枪。具体元素、因果回收、单点触发，公平性最严（必有 plant）',
  },
  { value: 'prophecy', gloss: '预言/悬念。明确断言，字面或反讽式兑现' },
  { value: 'motif', gloss: '象征/母题。意象重复、累积式兑现，不要求单点触发' },
  { value: 'mirror', gloss: '镜像/平行。两条以上线索互相映照' },
  {
    value: 'countdown_crisis',
    gloss: '危机倒计时/次数硬限。生死时限、资源逐次耗尽或大劫逼近，制造持续紧迫感',
  },
  {
    value: 'power_showcase',
    gloss: '实力首秀/人前显圣。刚获新外挂、突破或隐藏马甲待在冲突现场引爆化学反应',
  },
  {
    value: 'ranking_milestone',
    gloss: '榜单阶梯/晋阶大比。宗门大比、试炼塔层、异火品阶或联赛排名等量化攀升标尺',
  },
  {
    value: 'revenge_debt',
    gloss: '立誓清算/恩怨必偿。明确立下的血仇反杀、退婚三年之约、赎回旧物或报恩承诺',
  },
] as const;

/** PromiseBeat kind（mirror NeuroBook system.md:201：plant 建立 / advance 推进 / setback 反挫 / payoff 兑现）。 */
export const promiseBeatKindSchema = z.enum(['plant', 'advance', 'setback', 'payoff']);
export type PromiseBeatKind = z.infer<typeof promiseBeatKindSchema>;

/**
 * PromiseBeat 派生 state（从 Scene.status 派生，**不存**——消费时 deriveBeatState 算）。
 * mirror NeuroBook system.md:202：Scene draft/active=planned / written/revised=factual / archived=archived。
 */
export const promiseBeatStateSchema = z.enum(['planned', 'factual', 'archived']);
export type PromiseBeatState = z.infer<typeof promiseBeatStateSchema>;

/** Unified milestone track separating author intent from claimed and verified prose evidence. */
export const promiseMilestoneTrackSchema = z.enum([
  'planned',
  'manuscript_claimed',
  'manuscript_verified',
]);
export type PromiseMilestoneTrack = z.infer<typeof promiseMilestoneTrackSchema>;

export const promiseMilestoneBeatSchema = z.enum(['plant', 'hint', 'advance', 'payoff', 'twist']);
export type PromiseMilestoneBeat = z.infer<typeof promiseMilestoneBeatSchema>;

export const promiseMilestoneSchema = z.object({
  id: z.string().min(1),
  track: promiseMilestoneTrackSchema,
  beat: promiseMilestoneBeatSchema,
  episodeId: z.string().min(1).optional(),
  sceneId: z.string().min(1).optional(),
  chapterIndex: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  sourceRef: z.string().min(1).optional(),
  recordedAt: z.string().min(1).optional(),
});
export type PromiseMilestone = z.infer<typeof promiseMilestoneSchema>;

/**
 * Promise 主体（mirror 既有 foreshadowEntrySchema 字段集 + NeuroBook Promise 字段，design §2）。
 * 挂 creative field（project.yaml promise_registry），跨双轨（debt 本身 + planned beats 目标轨 / factual beats 实际轨）。
 */
export const promiseEntryObjectSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  /** 向读者许了什么（NeuroBook 三层分工之一：账本列表/规划上下文展示）。 */
  summary: z.string().min(1),
  /** 兑现时预期的戏剧效果（只给兑现场的 writer，NeuroBook 三层之二）。 */
  payoffExpectation: z.string().optional(),
  /** 存储态（作者意图）。fulfilled/abandoned 是终态；派生阶段（planted/echoed/paid_off）不存。 */
  status: promiseStatusSchema.default('open'),
  resolvedChapter: z.string().min(1).optional(),
  statusOrigin: z.enum(['initial', 'author', 'legacy-unknown']).default('legacy-unknown'),
  paused: z.boolean().default(false),
  importance: z.number().min(0).max(1).default(0.5),
  /** 分类（词表先验 PROMISE_CATEGORY_VOCAB，非封闭 enum——避假信心门，mirror narrative-enums 哲学）。 */
  category: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).default([]),
  /**
   * 跨轴 fact 归并锚（DW-6 design §4）：LLM 涌现登记跨轴 join 后赋的稳定锚（非全局 fact id 注册表）。
   * 同 factKey 的 Promise 视为同一读者债的跨轴表现。optional——单轴 Promise 无需。
   */
  factKey: z.string().min(1).optional(),
  /** 提示性参考节奏（非硬约束，mirror NeuroBook system.md:184 字段有无驱动形态）。 */
  cadenceChapters: z.number().int().positive().optional(),
  /** 逾期概念 episode（有此字段才有，mirror NeuroBook deadlineChapterId）。 */
  deadlineEpisodeId: z.string().min(1).optional(),
  source_type: z
    .enum(['emergent', 'manual', 'agent', 'imported', 'migrated_foreshadow'])
    .default('emergent'),
  related_asset_ids: z.array(z.string().min(1)).default([]),
  related_promise_ids: z.array(z.string().min(1)).default([]),
  notes: z.string().optional(),
  /** Preference for qualified automatic work disposition. Never rewrites the stored author status. */
  autoFulfill: z.boolean().default(true),
  sourceRefs: z.array(z.string().min(1)).default([]),
  /** First-class dual-track scope (promoted out of legacy HTML comment metadata). */
  ratingScope: z.enum(['general', 'adult_only']).optional(),
  lockedFields: z.array(z.string().min(1)).optional(),
  volumeId: z.string().min(1).optional(),
  customTag: z.string().min(1).optional(),
  milestones: z.array(promiseMilestoneSchema).optional(),
  created_at: z.string().datetime().optional(),
  updated_at: z.string().datetime().optional(),
});
export const promiseEntrySchema = promiseEntryObjectSchema.superRefine((entry, ctx) => {
  if (entry.paused && entry.status !== 'open')
    ctx.addIssue({ code: 'custom', path: ['paused'], message: 'Only open Promises may be paused' });
  if (entry.statusOrigin === 'initial' && (entry.status !== 'open' || entry.paused)) {
    ctx.addIssue({
      code: 'custom',
      path: ['statusOrigin'],
      message: 'Initial control must be open and not paused',
    });
  }
});
/** Legacy in-memory producers may omit additive controls. Persisted parse always supplies them. */
export type PromiseEntry = Omit<z.infer<typeof promiseEntrySchema>, 'statusOrigin' | 'paused'> &
  Partial<Pick<z.infer<typeof promiseEntrySchema>, 'statusOrigin' | 'paused'>>;

/**
 * PromiseBeat（mirror NeuroBook system.md:197-209）：挂 Scene 不挂 Chapter（埋/呼/收发生在具体一场戏里）。
 * 幂等：同 Scene 对同 Promise 只一 beat（system.md:199），重复 set 覆盖 kind/note（applyPromiseActions 处理）。
 */
export const promiseBeatSchema = z.object({
  id: z.string().min(1),
  promiseId: z.string().min(1),
  /** → SceneNode.id（挂场景，mirror InfoRelease sceneRef + 既有 *_ref 约定）。 */
  sceneRef: z.string().min(1),
  episodeId: z.string().min(1).optional(),
  kind: promiseBeatKindSchema,
  /** 单次推进的具体指示（只给该场 writer，NeuroBook 三层之三）。 */
  note: z.string().optional(),
  /** 触发此 beat 的 PerspectiveGap 摘要（{factPath, divergences[]}，审计用）。 */
  emergedFromGap: z.record(z.string(), z.unknown()).optional(),
  /** 正文原文锚定（审计/Reader-Audit grounding 复用）。 */
  grounding: z.string().optional(),
  groundingRef: groundedBeatReferenceSchema.optional(),
  created_at: z.string().datetime().optional(),
});
export type PromiseBeat = z.infer<typeof promiseBeatSchema>;

/** Explicit author arrangement. Binding health is a same-capture projection, never persisted authority. */
export const promiseArrangementSchema = z.strictObject({
  id: z.string().min(1),
  promiseId: z.string().min(1),
  episodeId: z.string().min(1),
  sceneRef: z.string().min(1).optional(),
  kind: promiseBeatKindSchema,
  note: z.string().optional(),
  legacyBeatId: z.string().min(1).optional(),
  created_at: z.string().datetime().optional(),
});
export type PromiseArrangement = z.infer<typeof promiseArrangementSchema>;
export const promiseSemanticClaimSchema = z.strictObject({
  conclusion: z.enum(['no-fulfillment', 'partial', 'fulfills', 'conflicted', 'undetermined']),
  basisRefs: z.array(sourceRefSchema),
});
/** Persisted CLAIM only. Native reopening of source, membership and semantic acceptance is mandatory. */
export const promiseOccurrenceSchema = z
  .strictObject({
    id: z.string().min(1),
    promiseId: z.string().min(1),
    arrangementId: z.string().min(1).optional(),
    kind: promiseBeatKindSchema,
    episodeId: z.string().min(1),
    sceneRef: z.string().min(1).optional(),
    note: z.string().optional(),
    groundingRef: z.union([groundedBeatReferenceSchema, publishedSourceSpanSchema]),
    semanticClaim: promiseSemanticClaimSchema,
    publicationSetId: z.string().min(1),
    created_at: z.string().datetime().optional(),
  })
  .refine((row) => row.episodeId === row.groundingRef.episodeId, {
    message: 'Occurrence presentation must match its locator',
    path: ['episodeId'],
  });
export type PromiseOccurrence = z.infer<typeof promiseOccurrenceSchema>;

/** One registry; beats are retained legacy-unclassified records, not current plans or actuals. */
export const promiseRegistrySchema = z
  .object({
    promises: z.array(promiseEntrySchema).default([]),
    beats: z.array(promiseBeatSchema).default([]),
    arrangements: z.array(promiseArrangementSchema).default([]),
    occurrences: z.array(promiseOccurrenceSchema).default([]),
    /** Inert original retired payload; never an input to progress or planning. */
    legacyForeshadowRegistry: z.unknown().optional(),
    version: z.number().int().nonnegative().default(0),
    updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'),
  })
  .superRefine((registry, ctx) => {
    const owners = new Set(registry.promises.map((row) => row.id));
    for (const key of ['arrangements', 'occurrences'] as const) {
      const seen = new Set<string>();
      registry[key].forEach((row, index) => {
        if (seen.has(row.id))
          ctx.addIssue({
            code: 'custom',
            path: [key, index, 'id'],
            message: 'Duplicate domain identity',
          });
        seen.add(row.id);
        if (!owners.has(row.promiseId))
          ctx.addIssue({
            code: 'custom',
            path: [key, index, 'promiseId'],
            message: 'Missing Promise owner',
          });
      });
    }
    registry.occurrences.forEach((row, index) => {
      if (row.arrangementId === undefined) return;
      const plan = registry.arrangements.find((plan) => plan.id === row.arrangementId);
      // A deleted arrangement remains an unresolved historical link on the occurrence.
      if (plan && plan.promiseId !== row.promiseId)
        ctx.addIssue({
          code: 'custom',
          path: ['occurrences', index, 'arrangementId'],
          message: 'Conflicting arrangement owner',
        });
    });
  });
/** Additive fields are optional for old typed producers only; schema output is fully normalized. */
export type PromiseRegistry = Omit<
  z.infer<typeof promiseRegistrySchema>,
  'promises' | 'arrangements' | 'occurrences'
> & {
  promises: PromiseEntry[];
  arrangements?: PromiseArrangement[];
  occurrences?: PromiseOccurrence[];
};

// ── Promise 派生纯函数（消费时算，结构不漂移，mirror NeuroBook）──
//
// 范式判据：派生态计算 = 纯代码（结构查询 over beats/Scene.status），非语义。不判「这段 plant 好不好」（归 LLM）。

/**
 * 从 Promise 的有效 beats 派生阶段（unplanted/planted/echoed/paid_off）。纯函数，非语义。
 * mirror NeuroBook system.md:206：有 payoff=paid_off / 有 advance|setback=echoed / 有 plant=planted / 否则 unplanted。
 *
 * @param promise  目标 Promise（取 id 过滤 beats）。
 * @param beats    全量 beats（函数按 promise.id 过滤；archived 场过滤归调用方——先用 deriveBeatState 判）。
 */
/** @deprecated Unqualified legacy display only. Package B must replace all progress consumers with projectPromises. */
export function derivePromiseStage(
  promise: PromiseEntry,
  beats: readonly PromiseBeat[],
): PromiseDerivedStage {
  const own = beats.filter((b) => b.promiseId === promise.id);
  if (own.some((b) => b.kind === 'payoff')) return 'paid_off';
  if (own.some((b) => b.kind === 'advance' || b.kind === 'setback')) return 'echoed';
  if (own.some((b) => b.kind === 'plant')) return 'planted';
  return 'unplanted';
}

/**
 * 从 Scene.status 派生 beat state（planned/factual/archived）。纯函数，非语义。
 * mirror NeuroBook system.md:202：draft/active=planned / written/revised=factual / archived=archived。
 *
 * @param sceneStatus  beat 所在 Scene 的 status（NeuroBook scene status 字符串；undefined/未知 → planned）。
 */
export function deriveBeatState(sceneStatus: string | undefined): PromiseBeatState {
  if (sceneStatus === 'archived') return 'archived';
  if (sceneStatus === 'written' || sceneStatus === 'revised') return 'factual';
  return 'planned';
}

/** Compatibility author-status reader. Raw legacy beats never qualify actual fulfillment.
 * Package B must replace actual-progress consumers with the shared qualified-input projection. */
export function resolvePromiseFulfillment(
  promise: PromiseEntry,
  beats: readonly PromiseBeat[],
): PromiseStatus {
  // Compatibility author-status reader only. Raw legacy beats cannot establish actual fulfillment.
  void beats;
  return promise.status;
}
