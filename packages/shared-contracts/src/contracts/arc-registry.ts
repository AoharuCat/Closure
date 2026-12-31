import { groundedBeatReferenceSchema, beatOccurrenceQueryFields } from './grounded-beat';
import { onionRevealLayerSchema } from './character-design-schools';
import { z } from 'zod';

// ── Story 8.2：arc_registry 创作字段 + 弧审 schema + 关口/停滞判定纯函数（design §3）──
//
// 弧 = 多种类叙事线程的生命周期（卷弧 = outline phase / 线弧 = scene_graph line / 成长弧 = 角色
// growth curve），一章可属多弧（重叠跨度非切窗）。8.2 长程连贯三件事的契约载体：
// 1. 写时声明（谁判弧闭合）：写手（LLM）写完一章回头看正文，声明各弧节拍（advance/close）——
//    创作意图的载体。既不事后机械推断（锚场/数章数判不了意图，用户修正拍板），也不每章深审（贵）。
// 2. 关口大审（深判聚点）：卷弧闭合时一次通读全卷正文判所有弧 + 产卷摘要（折叠快照，8.1 两级摘要
//    范式的弧级 LLM 通读侧）。
// 3. 停滞触发（纯代码检测）：线弧/成长弧有既往节拍 + 未闭合 + 连续 N 章无新 beat → 该弧专注审。
//
// 范式归属（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md，本文件的头等契约）：
// - 归写手 LLM：弧节拍声明（advance/close 的「意义/意图」判断——本章是否推进/闭合了这条弧，创作
//   意图在写作那一刻的写手视角里，事后机械反推判不了）+ close 的正文 grounding 选择。
// - 归纯代码（本文件）：关口判定（卷弧 close beat 在本章吗——集合查询）/ 停滞检测（无新节拍章数
//   计数）/ span 派生（首末 beat episode index 区间）/ bounded action 投影（applyArcLedgerActions
//   幂等归并）。零语义判断。
//
// 存储归属：arc_registry 是 creative field（project.yaml，mirror promise_registry / InfoReleaseMap
// 「LLM 写入并对它负责」惯例），非 closure_* 派生表——beats 是写手声明（LLM-authored 叙事状态，
// 重跑不复现），且伏笔弧已由 promise beats 承载。
//
// expected_downstream_consumers:
// - arc-emergence-node 写时节拍登记（query_arc 读避重复 + arc_ledger_update bounded 写 autoApply）。
// - MacroReviewEngine（L2/L3 宏审）与研究核查消费 arc_registry beats 与停滞/关口纯函数。

// ── ArcBeat（写手声明的弧节拍，design §3 原样）──

/**
 * 单条弧节拍。挂 episode（写完一章时声明），非挂 scene——弧推进是章级叙事判断。
 * 幂等：同 (episodeId, arcRef, action) 一 beat（applyArcLedgerActions 处理，重复 set 覆盖）。
 */
export const arcBeatSchema = z.object({
  id: z.string().min(1),
  episodeId: z.string().min(1),
  episodeIndex: z.number().int().nonnegative(),
  /** 弧引用：卷弧 = outline phase id / 线弧 = scene_graph line id / 成长弧 = `growth:<characterId>` / 小故事单元弧 = unit id。 */
  arcRef: z.string().min(1),
  arcKind: z.enum(['volume', 'line', 'growth', 'unit']),
  action: z.enum(['advance', 'close']),
  /** 写手视角一句话语义（本章对这条弧做了什么）。 */
  note: z.string().optional(),
  /** 正文原句锚定（close 必填——闭合声明须有 grounding，mirror promise beat grounding 哲学；写入侧 schema 强制）。 */
  grounding: z.string().optional(),
  groundingRef: groundedBeatReferenceSchema.optional(),
  revealLayer: onionRevealLayerSchema.optional(),
});
export type ArcBeat = z.infer<typeof arcBeatSchema>;

/** arc_registry 创作字段（mirror promiseRegistrySchema：beats + version + updatedBy）。 */
export const arcRegistrySchema = z.object({
  beats: z.array(arcBeatSchema).default([]),
  version: z.number().int().nonnegative().default(0),
  updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'),
});
export type ArcRegistry = z.infer<typeof arcRegistrySchema>;

// ── 关口/停滞/span 判定纯函数（design §3；零语义判断，ADR-3 ✓）──

/**
 * 停滞检测阈值（design §2：N 默认 10，常量可调）。「每 N 章」在 epics AC 的正确落点 = 此 N
 * （停滞检测阈值），非机械切窗审核。
 */
export const ARC_STAGNATION_CHAPTERS = 10;

/**
 * detectVolumeClosure：本 episode 是否有卷弧 close beat（关口判定，write_chapter post-settle 消费）。
 * 纯函数——集合查询（arcKind='volume' ∧ action='close' ∧ episodeId 匹配），零语义。
 *
 * 幂等登记下同弧同章至多一 close beat；极罕见多卷弧同章闭合时返回 beats 序中首条（caller 可按
 * arcRef 逐弧派发，本函数只回答「本章有没有卷关门」）。
 *
 * @param beats     全量 registry beats（函数自行过滤；调用方无须预过滤）。
 * @param episodeId 本章 episode id。
 * @returns         本章声明的首条卷弧 close beat；无 → undefined（不大审，零成本路径 design §2）。
 */
export function detectVolumeClosure(
  beats: readonly ArcBeat[],
  episodeId: string,
): ArcBeat | undefined {
  return beats.find(
    (b) => b.arcKind === 'volume' && b.action === 'close' && b.episodeId === episodeId,
  );
}

/**
 * detectUnitClosure：本 episode 是否有小故事单元弧（unit）的 close beat。
 * 纯函数——集合查询（arcKind='unit' ∧ action='close' ∧ episodeId 匹配，可选限定 unitRef）。
 */
export function detectUnitClosure(
  beats: readonly ArcBeat[],
  episodeId: string,
  unitRef?: string,
): ArcBeat | undefined {
  return beats.find(
    (b) =>
      b.arcKind === 'unit' &&
      b.action === 'close' &&
      b.episodeId === episodeId &&
      (unitRef === undefined || b.arcRef === unitRef),
  );
}

/**
 * deriveArcSpan：某弧的节拍区间（首末 beat 的 episodeIndex，含端点闭区间）。
 * 纯函数——min/max 计算。span 随实际节拍走（非规划 estimated_chapters）——规划漂移自然被吸收
 * （用户「弧跨度以写手声明为准」修正的必然推论，design §2 卷弧 span 自愈）。
 *
 * @param beats   全量 registry beats（函数按 arcRef 过滤；跨弧 beats 混传安全）。
 * @param arcRef  目标弧引用。
 * @returns       {fromEpisodeIndex, toEpisodeIndex}；该弧无任何 beat → undefined（无区间可派生）。
 */
export function deriveArcSpan(
  beats: readonly ArcBeat[],
  arcRef: string,
): { fromEpisodeIndex: number; toEpisodeIndex: number } | undefined {
  let from: number | undefined;
  let to: number | undefined;
  for (const b of beats) {
    if (b.arcRef !== arcRef) continue;
    if (from === undefined || b.episodeIndex < from) from = b.episodeIndex;
    if (to === undefined || b.episodeIndex > to) to = b.episodeIndex;
  }
  return from !== undefined && to !== undefined
    ? { fromEpisodeIndex: from, toEpisodeIndex: to }
    : undefined;
}

/** 停滞弧条目（detectArcStagnation 返回；专注审派发输入）。 */
export interface ArcStagnationInfo {
  arcRef: string;
  /** 'line' | 'growth'（volume 弧长跨度属正常，不参与停滞检测）。 */
  arcKind: 'line' | 'growth';
  /** 该弧最后一个 beat 的 episode index。 */
  lastBeatEpisodeIndex: number;
  /** 距当前章的章数差（currentEpisodeIndex - lastBeatEpisodeIndex，恒 > n）。 */
  chaptersSinceLastBeat: number;
  /** 该弧节拍区间（span = deriveArcSpan 单源——专注审通读范围）。 */
  span: { fromEpisodeIndex: number; toEpisodeIndex: number };
}

/**
 * detectArcStagnation：找出停滞弧——有既往节拍 + 无 close beat + 最后 beat 距今 > n 章（design §2）。
 * 纯函数——分组 + 计数，零语义（判「这条弧写得怎么样」归弧审 LLM；本函数只报「多久没动了」）。
 *
 * **只对 arcKind 'line' | 'growth'**：volume 弧天然横跨整卷（首 beat 到 close 数十章属正常），
 * 同一标准误报停滞。growth 弧（`growth:<characterId>`）跨多卷也参与——成长弧连续 10+ 章 zero
 * 推进正是 8.2 要抓的「角色弧停滞」（prd Goal）。
 *
 * 输入契约：beats 是写时声明的实际轨节拍（写完一章登记一次），构造上无未来章 beat；函数不按
 * currentEpisodeIndex 截断（防御性留给 caller 的数据来源——query_arc 读到的就是已落盘 beats）。
 *
 * @param beats               全量 registry beats（函数按 arcRef 分组；调用方无须预过滤）。
 * @param currentEpisodeIndex 当前章 episode index。
 * @param n                   停滞阈值（章），缺省 ARC_STAGNATION_CHAPTERS=10。边界：距 n 章不算停滞，
 *                            超过 n 章才算（lastBeatEpisodeIndex < currentEpisodeIndex - n）。
 * @returns                   停滞弧列表（registry beats 首次出现序；空 = 无停滞弧不派发）。
 */
export function detectArcStagnation(
  beats: readonly ArcBeat[],
  currentEpisodeIndex: number,
  n: number = ARC_STAGNATION_CHAPTERS,
): ArcStagnationInfo[] {
  interface ArcAccum {
    arcRef: string;
    arcKind: 'line' | 'growth';
    lastBeatEpisodeIndex: number;
    closed: boolean;
  }
  const byArc = new Map<string, ArcAccum>();
  for (const b of beats) {
    // volume 弧不参与（长跨度正常）；close beat 的弧在遇到 close 时标 closed。
    if (b.arcKind !== 'line' && b.arcKind !== 'growth') continue;
    let acc = byArc.get(b.arcRef);
    if (acc === undefined) {
      acc = {
        arcRef: b.arcRef,
        arcKind: b.arcKind,
        lastBeatEpisodeIndex: b.episodeIndex,
        closed: false,
      };
      byArc.set(b.arcRef, acc);
    }
    if (b.episodeIndex > acc.lastBeatEpisodeIndex) acc.lastBeatEpisodeIndex = b.episodeIndex;
    if (b.action === 'close') acc.closed = true;
  }

  const stagnant: ArcStagnationInfo[] = [];
  for (const acc of byArc.values()) {
    if (acc.closed) continue; // 已闭合弧不审停滞（终态）
    const gap = currentEpisodeIndex - acc.lastBeatEpisodeIndex;
    if (gap <= n) continue; // 边界：距 n 章不算（须严格超过）
    const span = deriveArcSpan(beats, acc.arcRef);
    if (span === undefined) continue; // 理论不可达（acc 存在即有 beat）；防御
    stagnant.push({
      arcRef: acc.arcRef,
      arcKind: acc.arcKind,
      lastBeatEpisodeIndex: acc.lastBeatEpisodeIndex,
      chaptersSinceLastBeat: gap,
      span,
    });
  }
  return stagnant;
}

// ── arc_ledger_update bounded action + projector（mirror promiseActionSchema / applyPromiseActions）──
//
// LLM 经 arc_ledger_update 工具发 bounded action，handler 调本纯函数投影出 full registry → field_patch
// envelope（action:'set'）→ UI patch-review → fieldSyncBridge 落盘（leader/PatchReview 路径）；或
// emergence node 传 autoApply=true 直落（source='agent'，mirror promise_ledger_update A1 双档）。
// projector 纯代码机械（ADR-3 ✓）；trust-boundary 校验在 handler（schema parse + projected safeParse）。

/**
 * beat 写入 shape（add_beat.beat 输入）。id 可缺——projector 按 (arcRef, episodeId, action) 自然键
 * `${arcRef}::${episodeId}::${action}` 生成（确定性，无需 crypto）。close 必带 grounding 在此写入侧
 * 强制（superRefine；存储 schema 容忍历史数据，写入门收紧——两 schema 分离，mirror 7.3 zod 顶层
 * refine 教训：refine 挂在被消费的 object schema 本身非外层 union）。
 */
export const arcBeatWriteSchema = arcBeatSchema.partial({ id: true }).superRefine((b, ctx) => {
  if (b.action === 'close' && (b.grounding === undefined || b.grounding.trim().length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['grounding'],
      message: 'close beat 必须带正文原句 grounding（弧闭合声明的锚定，design §2）',
    });
  }
});
export type ArcBeatWrite = z.infer<typeof arcBeatWriteSchema>;

export const arcLedgerActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('add_beat'),
    beat: arcBeatWriteSchema,
  }),
  z.object({
    type: z.literal('remove_beat'),
    beatId: z.string().min(1),
  }),
  z.object({
    type: z.literal('remove_arc'),
    arcRef: z.string().min(1),
  }),
]);
export type ArcLedgerAction = z.infer<typeof arcLedgerActionSchema>;
/**
 * ArcLedgerAction 输入类型（defaulted 字段可缺——applyArcLedgerActions 接受此类型，内部 parse 归一）。
 * 调用方（handler / 测试）可传 raw action；projector 是归一化 + 投影的单点（mirror PromiseActionInput）。
 */
export type ArcLedgerActionInput = z.input<typeof arcLedgerActionSchema>;

/** 兼容 op 别名写法的删除 action 输入类型（applyArcLedgerActions 内部归一到 discriminatedUnion('type')）。 */
export type ArcLedgerActionCompatInput =
  | ArcLedgerActionInput
  | { op: 'remove_beat'; beatId: string }
  | { op: 'remove_arc'; arcRef: string };

function normalizeArcLedgerAction(action: ArcLedgerActionCompatInput): ArcLedgerAction {
  if ('op' in action && !('type' in action)) {
    return arcLedgerActionSchema.parse({ ...action, type: action.op });
  }
  return arcLedgerActionSchema.parse(action);
}

/**
 * 把 bounded actions 投影到当前 ArcRegistry → 新 full registry。纯函数（无副作用，mirror
 * applyPromiseActions）。
 *
 * - add_beat：幂等——同 (arcRef, episodeId, action) 自然键一 beat，重复 set 覆盖 note/grounding，
 *   保留既有 id（emergence 重跑同章 = 覆盖不累积）；未命中 → 追加（id 缺省按自然键生成）。
 * - remove_beat：按 beatId 移除单条 beat（未命中时幂等无变化）。
 * - remove_arc：按 arcRef 移除该弧下全部 beats（安全级联删除使用，未命中时幂等无变化）。
 * - version/updatedBy 由 fieldSyncBridge.onFieldEdited 落盘时 bump（非 projector 职责），透传 current
 *   装饰值（mirror promise projector 注释）。
 *
 * @param current  当前 registry（corrupt on-disk 由 handler 先拒——本函数信任输入已合法）。
 * @param actions  bounded actions（defaulted 字段可缺；内部 parse 归一应用 defaults + 自然键 id）。
 */
export function applyArcLedgerActions(
  current: ArcRegistry,
  actions: ArcLedgerActionCompatInput[],
): ArcRegistry {
  let beats = [...current.beats];
  for (const rawAction of actions) {
    const action = normalizeArcLedgerAction(rawAction);
    switch (action.type) {
      case 'add_beat': {
        beats = upsertArcBeat(beats, normalizeArcBeat(action.beat));
        break;
      }
      case 'remove_beat': {
        beats = beats.filter((b) => b.id !== action.beatId);
        break;
      }
      case 'remove_arc': {
        beats = beats.filter((b) => b.arcRef !== action.arcRef);
        break;
      }
    }
  }
  return { ...current, beats };
}

/**
 * beat 写入归一：id 缺失时按自然键 `${arcRef}::${episodeId}::${action}` 生成（确定性 + 跨重复声明稳定）。
 * arcRef/episodeId/action 是 arcBeatSchema 必填字段（.partial({id:true}) 仅松 id），故自然键恒可算。
 *
 * export（Story 8.2 Step 3）：arc-emergence-node 覆写 episodeId/episodeIndex 后经此归一（缺 id 的 beat
 * 若不补自然键 id，artifact 透传侧 arcBeatSchema per-element safeParse 会静默丢——id required）。单源
 * 自然键公式，防 node 侧复制漂移。
 */
export function normalizeArcBeat(input: z.input<typeof arcBeatWriteSchema>): ArcBeat {
  const id = input.id ?? `${input.arcRef}::${input.episodeId}::${input.action}`;
  return arcBeatSchema.parse({ ...input, id });
}

/**
 * beat upsert（幂等）：按 id OR (arcRef, episodeId, action) 自然键找既有 beat；找到 → 覆盖
 * note/grounding 等保留既有 id；未找到 → 追加。mirror upsertBeat（promise）自然键幂等哲学——
 * emergence 重跑同章不重复累积。
 */
function upsertArcBeat(beats: ArcBeat[], beat: ArcBeat): ArcBeat[] {
  const idx = beats.findIndex(
    (b) =>
      b.id === beat.id ||
      (b.arcRef === beat.arcRef && b.episodeId === beat.episodeId && b.action === beat.action),
  );
  if (idx >= 0) {
    return beats.map((b, i) => (i === idx ? { ...beat, id: b.id } : b));
  }
  return [...beats, beat];
}

// ── Story 8.2 IPC 请求 schemas（handler 校验 + agent builtin 工具描述共用单源，mirror world-state.ts 段）──

/** query_arc 最近窗 beat 数上限（防倾倒；百万字项目 beats 数千条，读侧加窗 design §7）。 */
export const ARC_QUERY_BEAT_WINDOW = 200;

/** query_arc handler/tool 入参（收窄 episodeId/arcRef，均可缺省 = 全量〔最近窗内〕）。 */
export const queryArcRequestSchema = z.object({
  ...beatOccurrenceQueryFields,
  episodeId: z.string().min(1).optional(),
  arcRef: z.string().min(1).optional(),
});
export type QueryArcRequest = z.infer<typeof queryArcRequestSchema>;

/** arc_ledger_update handler/tool 入参（bounded actions + autoApply 双档，mirror promise_ledger_update）。 */
export const arcLedgerUpdateRequestSchema = z.object({
  actions: z.array(arcLedgerActionSchema),
  autoApply: z.boolean().optional(),
  /**
   * CR-001（8.5 BMad CR）autoApply 自审闸门：LLM 首次带 autoApply:true 调用会在 agent runLoop
   * 被拦截要求自审，重发带 selfReviewConfirmed:true 才执行。链上节点（arc-emergence）程序化
   * registry.execute 直调不经闸门，无需传。入 schema 防 strict provider 按 JSON Schema 拒未知键
   * （JSON Schema 面需含此键，否则重发死循环）；handler 侧 zod strip 容忍多余键。
   */
  selfReviewConfirmed: z.boolean().optional(),
});
export type ArcLedgerUpdateRequest = z.infer<typeof arcLedgerUpdateRequestSchema>;
