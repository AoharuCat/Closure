import { z } from 'zod';
import {
  authorPulseSchema,
  dualClimaxInChapterModeSchema,
  plotSignificanceSchema,
} from '../author-taste';
import { onionRevealLayerSchema } from '../character-design-schools';
import { fourBeatJourneySchema } from '../screenwritingBlueprint';
import { patchShapeOf } from './fieldMetadata';

// ── InfoReleaseMap（Story 6.1：信息释放计划，目标轨 creative field）──
//
// 作者意图侧前置计划（conclusions §3.1「前置计划：打算怎么写」）：per-scene reveal/withhold/dramaticIrony
// 计划，作 codify 状态挂场景（mirror promise_registry beat sceneRef 挂载先例——sibling 目标轨 creative field）。
// 落 project.yaml（source of truth，ADR-1），非 closure_* 派生表（6.6 双轨：目标轨原样不投影，world-state.ts:5-10）。
//
// LLM 写入并对它负责（AC「LLM 写入并对它负责」）：经 info_release_map_update bounded action 工具 → field_patch
// → fieldSyncBridge。Epic 3 工作台（done）即 authoring 面（direction-first → leader 调工具写），故 6.1 完成
// 时即可被人经工作台填，不依赖 Director（Director 自动 authoring 归 6.3，deferred-work DW-3/4）。
//
// 与 promise_registry beat 共享 sceneRef 挂载约定（sibling 目标轨 creative field）。
//
// 下游消费：6.3 Director 读 InfoReleaseMap → 产 ManipulationDirective → brief #3 信息控制（readerKnows/
// protagonistKnows/mustHide/hintOnly，chapter-brief.ts:142-145）。ManipulationDirective shape 见下方。

/**
 * 信息操控六大标准模式（对齐《写作思维原理》:334-356 三方知情真值表）：
 * - protagonist_advantage：爽感预期（读者知·主角知·他人不知 — 主角握底牌/专业对口，旁人无知挑衅待打脸）
 * - reveal_first：信息前置（读者知·主角不知·他人知 — 提前切他方视角透露陷阱或机缘，替主角捏汗）
 * - sustain_unknown：悬疑未知（读者不知·主角不知·他人知 — 随主角视角逐步遭遇反常谜团，求知解谜）
 * - method_foreseen：方法预期（读者不知·主角知·他人不知 — 主角藏底牌借他视角悬念预期，严禁提前剧透破局法！）
 * - omniscient_coincidence：全知巧合（读者知·主角不知·他人不知 — 上帝/幕后视角摊开多方盲盒即将碰撞）
 * - subjective_mislead：主观误导（读者不知·主角知·他人知 — 借伪装视角带偏读者判断后揭面反转）
 */
export const manipulationModeSchema = z.enum([
  'protagonist_advantage', // 爽感预期（读者知·主角知·他人不知 — 扮猪吃虎/底牌碾压预热）
  'reveal_first', // 信息前置（读者知·主角不知·他人知 — 提前透露陷阱或机缘）
  'sustain_unknown', // 悬疑未知（读者不知·主角不知·他人知 — 维持未知悬念）
  'method_foreseen', // 方法预期（读者不知·主角知·他人不知 — 主角藏底牌借他视角悬念预期）
  'omniscient_coincidence', // 全知巧合（读者知·主角不知·他人不知 — 多线盲盒碰撞预期）
  'subjective_mislead', // 主观误导（读者不知·主角知·他人知 — 伪装视角引导误判后反转）
]);
export type ManipulationMode = z.infer<typeof manipulationModeSchema>;

/** 信息操控动作（epics.md:585 plant/withhold/release/dramaticIrony）。 */
export const manipulationActionSchema = z.enum(['plant', 'withhold', 'release', 'dramatic_irony']);
export type ManipulationAction = z.infer<typeof manipulationActionSchema>;

/**
 * ManipulationDirective（6.3 Director 产、喂 Writer pinned context 的 per-scene 信息操控指令 shape）。
 *
 * 6.1 只定义 shape（InfoReleaseMap.entry.directive 可选承载）；6.3 Director 接线生成 + 注入 brief #3。
 * forbiddenMoves 非空 → 6.3 触发 L2 真评判（epics.md:586）。
 */
export const manipulationDirectiveSchema = z.object({
  mode: manipulationModeSchema,
  actions: z.array(manipulationActionSchema).min(1),
  forbiddenMoves: z.array(z.string()).optional(),
  target: z.string().optional(), // 被操控的信息/事实标识（可 ref subject 或自由描述）
});
export type ManipulationDirective = z.infer<typeof manipulationDirectiveSchema>;

/**
 * InfoReleaseMap 条目（per-scene 作者意图计划）。sceneRef 挂场景（→ SceneNode.id，mirror sibling creative field *_ref 约定）。
 * reveal/withhold/dramaticIrony 是本场计划透露/隐瞒/戏剧反讽的内容（自由 string 数组，语义由作者/Director 定）。
 */
export const infoReleaseEntrySchema = z.object({
  id: z.string().min(1),
  sceneRef: z.string().min(1), // → SceneNode.id（挂场景，sibling promise beat sceneRef 先例）
  episodeId: z.string().optional(), // 可选 episode 归属（便利 filter）
  reveal: z.array(z.string()).optional(), // 本场计划透露什么
  withhold: z.array(z.string()).optional(), // 本场计划隐瞒什么
  dramaticIrony: z.array(z.string()).optional(), // 本场戏剧反讽安排
  directive: manipulationDirectiveSchema.optional(), // 6.3 Director 消费的指令 shape
  notes: z.string().optional(),
});
export type InfoReleaseEntry = z.infer<typeof infoReleaseEntrySchema>;

/** InfoReleaseMap registry（mirror promiseRegistrySchema：entries + version + updatedBy）。 */
export const infoReleaseMapSchema = z.object({
  entries: z.array(infoReleaseEntrySchema).default([]),
  version: z.number().int().nonnegative().default(0),
  updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'),
});
export type InfoReleaseMap = z.infer<typeof infoReleaseMapSchema>;

// ── InfoReleaseMap bounded action + projector（mirror sceneGraphActionSchema / applySceneGraphActions）──
//
// LLM 经 info_release_map_update 工具发 bounded action（add/update/remove entry），handler 调本纯函数投影
// 出 full map → field_patch envelope（action:'set'）→ UI patch-review → fieldSyncBridge 落盘。projector 纯代码
// 机械 by-id（ADR-3 ✓，非语义裁判）；trust-boundary 校验在 handler（schema parse + safeParse projected）。

export const infoReleaseActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_entry'), entry: infoReleaseEntrySchema }),
  z.object({ op: z.literal('update_entry'), entry: infoReleaseEntrySchema }),
  z.object({ op: z.literal('remove_entry'), entryId: z.string().min(1) }),
]);
export type InfoReleaseAction = z.infer<typeof infoReleaseActionSchema>;

/**
 * 把 bounded actions 投影到当前 InfoReleaseMap → 新 full map。纯函数（无副作用，mirror applySceneGraphActions）。
 *
 * - add_entry：id 已存在 → 覆盖该 entry（幂等）；id 不存在 → 追加。
 * - update_entry：id 已存在 → 覆盖；不存在 → 追加（同 add，容错——LLM 可能误判存在性）。
 * - remove_entry：id 存在 → 删；不存在 → 幂等跳过。
 *
 * version/updatedBy 由 fieldSyncBridge.onFieldEdited 落盘时 bump（非 projector 职责），projector 只管 entries。
 */
export function applyInfoReleaseActions(
  current: InfoReleaseMap,
  actions: InfoReleaseAction[],
): InfoReleaseMap {
  const entries = [...current.entries];
  for (const action of actions) {
    if (action.op === 'remove_entry') {
      const idx = entries.findIndex((e) => e.id === action.entryId);
      if (idx >= 0) entries.splice(idx, 1);
      continue;
    }
    // add_entry / update_entry：按 id 覆盖或追加。
    const idx = entries.findIndex((e) => e.id === action.entry.id);
    if (idx >= 0) entries[idx] = action.entry;
    else entries.push(action.entry);
  }
  return { ...current, entries };
}

// ── Growth Curve 成长曲线（array canonical + bounded action 写通道）──
//
// 卡/弧分工：卡存静态身份（story-start 快照），弧演变归本 field。
// 生产入口 = leader 对话；落盘 = 本处 bounded action + 纯代码 projector。
// 消费端：completeness arc 候选（readGrowthCurves 单源，arc-coverage.ts）/ brief
// characterProgressions 编译 / 弧审 character-arc 维设计侧对照。

export const growthCurvePointSchema = z.object({
  turning_point: z.string(),
  linked_episode_ids: z.array(z.string()).default([]),
  revealLayer: onionRevealLayerSchema.optional(),
});

export const growthCurveSchema = z.object({
  character_id: z.string().min(1),
  start_state: z.string(),
  wound_or_lack: z.string().optional(),
  desire: z.string().optional(),
  need: z.string().optional(),
  turning_points: z.array(growthCurvePointSchema).default([]),
  regressions: z.array(z.string()).default([]),
  end_state: z.string().optional(),
  // L2 四拍角色弧旅程（origin / transition / turn / destination，100% additive optional）。
  fourBeatJourney: fourBeatJourneySchema.optional(),
  linked_episode_ids: z.array(z.string()).default([]),
});
export type GrowthCurve = z.infer<typeof growthCurveSchema>;

// 顶层存储形态（design D2）：array canonical——多角色弧是本体论事实（一部小说 N 个 S 级人物 = N 条弧；
// episode_outlines / asset_cards 同族皆 array）。宽容读 union：旧 yaml 单条（fork 初始 schema 声明）与
// Record<character_id, curve>（历史宽容读容忍形态）不丢，parse 后恒归一为 array（canonical 写）。
// 注：本 schema 是存储契约（条目严格按 growthCurveSchema 校验）；防御性「坏条目跳过」的宽容读归
// readGrowthCurves（arc-coverage.ts，4.4/引导段消费），两层语义不同不混。
export const growthCurveFieldSchema = z.union([
  // canonical 写形态（8.5 起恒 array）。
  z.array(growthCurveSchema),
  // 旧 yaml 单条形态 → 包成数组。
  growthCurveSchema.transform((single) => [single]),
  // Record 形态：值缺 character_id 时用 key 补（值内自带 character_id 优先，key 只补缺）。
  z
    .record(z.string().min(1), growthCurveSchema.partial({ character_id: true }))
    .transform((record) =>
      Object.entries(record).map(([key, value]) =>
        growthCurveSchema.parse({ ...value, character_id: value.character_id ?? key }),
      ),
    ),
]);

/**
 * GrowthCurve 写入 shape（add_curve.curve 输入）。required character_id + start_state + 既有 defaulted 字段
 * 全 optional 不填 default（与 growthCurveSchema 输出区分，后者 defaults 已填）。
 *
 * B1 教训（mirror promiseEntryWriteSchema）：add_curve 对已存在 character_id 走 partial merge——只合并
 * action.curve **显式提供**的字段，不填 defaults 覆盖真实字段（避免既有 turning_points/regressions/
 * linked_episode_ids 被空 default 覆盖）。故 curve 走此 schema（defaulted 字段 optional 不填 default），
 * projector 据此做 partial merge；新角色（idx<0）仍走 growthCurveSchema.parse 填 defaults。
 */
export const growthCurveWriteSchema = growthCurveSchema
  .omit({ turning_points: true, regressions: true, linked_episode_ids: true })
  .extend({
    turning_points: z.array(growthCurvePointSchema).optional(),
    regressions: z.array(z.string()).optional(),
    linked_episode_ids: z.array(z.string()).optional(),
  });
export type GrowthCurveWrite = z.infer<typeof growthCurveWriteSchema>;

/**
 * update_curve patch shape。identity 键 character_id 剥除（omit strip，不可改——弧身份由角色定义，改身份走
 * remove_curve + add_curve，mirror promise update_beat E8）；start_state 在 patch 语境降 optional（partial
 * merge——可能只改 desire 不动起点）。
 */
const growthCurveUpdatePatchSchema = growthCurveWriteSchema
  .omit({ character_id: true })
  .extend({ start_state: z.string().optional() });

const growthCurveRemoveActionSchema = z
  .object({
    op: z.literal('remove_curve'),
    character_id: z.string().min(1).optional(),
    characterId: z.string().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.character_id && !val.characterId) {
      ctx.addIssue({
        code: 'custom',
        path: ['characterId'],
        message: 'remove_curve requires character_id or characterId',
      });
    }
  });

export const growthCurveActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_curve'), curve: growthCurveWriteSchema }),
  z.object({
    op: z.literal('update_curve'),
    character_id: z.string().min(1),
    patch: growthCurveUpdatePatchSchema,
  }),
  growthCurveRemoveActionSchema,
]);
export type GrowthCurveAction = z.infer<typeof growthCurveActionSchema>;

/**
 * 把 bounded actions 投影到当前 growth_curve[] → 新 full array。纯函数（无副作用，mirror applyAssetCardActions）。
 *
 * - add_curve：character_id 不存在 → 追加（growthCurveSchema.parse 填 defaults）；已存在 → **partial merge**
 *   （只合并 action.curve 显式提供的字段，不填 defaults 覆盖真实字段，B1——curve 经 growthCurveWriteSchema
 *   仅含显式提供的键；merged 以既有完整 GrowthCurve 为基底再 parse 归一，无缺字段则不填 defaults）。
 * - update_curve：character_id 存在 → 浅合并 patch（patch 经 omit 剥除 identity 键 character_id，保留旧值）；
 *   不存在 → 幂等跳过（mirror promise update_beat / assetCard update_card）。
 * - remove_curve：支持 `character_id` 或 `characterId`，存在 → 删；不存在 → 幂等跳过。
 *
 * 不做 schema re-parse 全量校验（handler 侧 trust-boundary safeParse，mirror assetCardsHandlers）；merged /
 * appended 单条过 growthCurveSchema.parse 是归一化单点（应用 defaults）。
 */
export function applyGrowthCurveActions(
  current: GrowthCurve[],
  actions: GrowthCurveAction[],
): GrowthCurve[] {
  let curves = [...current];
  for (const action of actions) {
    switch (action.op) {
      case 'add_curve': {
        const idx = curves.findIndex((c) => c.character_id === action.curve.character_id);
        if (idx < 0) {
          // 新角色弧：growthCurveSchema.parse 填 defaults（turning_points/regressions/linked_episode_ids）。
          curves.push(growthCurveSchema.parse(action.curve));
        } else {
          // 已有角色弧：partial merge——action.curve 经 growthCurveWriteSchema（defaulted 字段 optional
          // 不填 default）故仅含显式提供的键；merged 以既有完整 GrowthCurve 为基底 + 显式键覆盖，再 parse
          // 归一（无缺字段 → 不填 defaults → 保留真实值，B1）。
          curves[idx] = growthCurveSchema.parse({ ...curves[idx], ...action.curve });
        }
        break;
      }
      case 'update_curve': {
        const idx = curves.findIndex((c) => c.character_id === action.character_id);
        if (idx !== -1) {
          // patch 已过 growthCurveUpdatePatchSchema（identity 键 character_id 被 omit strip），浅合并保留旧值。
          curves[idx] = growthCurveSchema.parse({ ...curves[idx], ...action.patch });
        }
        // character_id 不存在 → 幂等跳过。
        break;
      }
      case 'remove_curve': {
        const targetId = action.characterId ?? action.character_id;
        if (targetId) {
          curves = curves.filter((c) => c.character_id !== targetId);
        }
        break;
      }
    }
  }
  return curves;
}

// ── Pacing Curve 节奏曲线 ──

export const pacingPointSchema = z.object({
  refId: z.string().min(1),
  intensity: z.number().min(0).max(10),
  informationDensity: z.number().min(0).max(10).optional(),
  actionLevel: z.number().min(0).max(10).optional(),
  recoveryLevel: z.number().min(0).max(10).optional(),
  note: z.string().optional(),
});

export const pacingCurveSchema = z.object({
  unit: z.enum(['act', 'episode', 'chapter', 'scene']),
  points: z.array(pacingPointSchema).default([]),
  target_shape: z.string().optional(),
  risks: z.array(z.string()).default([]),
});
export type PacingCurve = z.infer<typeof pacingCurveSchema>;

// ── PacingCurve bounded action + projector（Story 8.5 R1，mirror emotionCurveActionSchema /
// applyEmotionCurveActions 逐字段同构——同为 refId+points 扁平曲线）──
//
// LLM（leader 对话）经 pacing_curve_update 工具发 bounded action（add/update/remove point），handler 调本
// 纯函数投影出 full curve → autoApply 双落盘（mirror emotion_curve_update）。pacing_curve 顶层维持单条不动
// （扁平曲线 points 引用任意 refId，无多实体问题，design §2.1）。projector 纯代码机械 by-refId（ADR-3 ✓，
// 非语义裁判）；trust-boundary 校验在 handler（schema parse + safeParse projected）。
export const pacingCurveActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_point'), point: pacingPointSchema }),
  z.object({ op: z.literal('update_point'), point: pacingPointSchema }),
  z.object({ op: z.literal('remove_point'), refId: z.string().min(1) }),
]);
export type PacingCurveAction = z.infer<typeof pacingCurveActionSchema>;

/**
 * 把 bounded actions 投影到当前 PacingCurve → 新 full curve。纯函数（无副作用，mirror applyEmotionCurveActions）。
 *
 * - add_point：refId 已存在 → 覆盖该 point（幂等）；refId 不存在 → 追加。
 * - update_point：refId 已存在 → 覆盖；不存在 → 追加（同 add，容错——LLM 可能误判存在性）。
 * - remove_point：refId 存在 → 删；不存在 → 幂等跳过。
 *
 * unit/target_shape/risks 透传不动（projector 只管 points）。
 */
export function applyPacingCurveActions(
  current: PacingCurve,
  actions: PacingCurveAction[],
): PacingCurve {
  const points = [...current.points];
  for (const action of actions) {
    if (action.op === 'remove_point') {
      const idx = points.findIndex((p) => p.refId === action.refId);
      if (idx >= 0) points.splice(idx, 1);
      continue;
    }
    // add_point / update_point：按 refId 覆盖或追加。
    const idx = points.findIndex((p) => p.refId === action.point.refId);
    if (idx >= 0) points[idx] = action.point;
    else points.push(action.point);
  }
  return { ...current, points };
}

// ── Emotion Curve 情感曲线（Story 5.1：语义情绪词为一等 + VAD 可选投影双轨）──
//
// 范式（ADR-3 / creative-vs-mechanical / 写作思维原理「情绪点 / 情绪动态」line 823-828）：
// - emotion 语义词（= 写作思维「情绪点」，欲望催动剂）/ emotionEnd 语义转变（= 写作思维「情绪动态」）
//   = 一等公民（LLM 5.2 产）。自由值 z.string + 词表先验 defer 5.2/craft 蒸馏（非封闭 enum，避假信心门）。
// - vad / vadEnd / sceneVad = 可选数值投影（Mehrabian PAD -1..1），供 5.3 verify-loop DTW/setpoint 数学用；
//   缺失则 5.3 降级语义趋势比对，不崩。VAD 非情绪表达真相（用户质疑 VAD 契合性 + 写作思维原理零 VAD）。
// - 纯代码只做 schema 容器 + vadTriple 范围校验；不做情绪语义判断、不做语义→VAD 查表投影。
//
// 双轨（world-state.ts:5-10 双轨哲学）：目标轨 emotion_curve creative field（原样不投影）vs
// 实际轨 6.6 emotional axis（closure_world_state 派生，/mood 语义态，本就语义为主天然对齐）。
//
// 兼容性（用户 2026-08-08 拍大改不兼容）：砍 point 级旧字段（primaryEmotion/secondaryEmotion/valence/
// arousal/transition，fork 初始 schema 遗物，Closure 未用）。zod strip 旧 optional → parse 通过非 fail，
// 不触发 loadProject 迁移 convention（详 design §5）。
//
// expected_downstream_consumers:
// - Story 5.2：Director 产 emotion 语义词 + 可选 VAD（director-agent.yaml:27 情绪段 placeholder）；
//   从正文抽实际情绪（/mood 语义词 + 可选 vad，6.6 emotional patch value 约定）。
// - Story 5.3：verify-loop 消费可选 VAD 投影（DTW 弧距离 + setpoint 衰减 emotion(t)=setpoint+(peak-setpoint)·e^{-t/τ}）；
//   缺失降级语义趋势比对。
// - Story 5.4：Reader-Audit 情绪维（dimensions[].name 开放 string，chapter-nodes.ts:215）。

// vadTripleSchema：VAD 数值投影，Mehrabian PAD 标准 -1..1 三轴（D4）。
// 供 emotion_curve point + brief #10 emotionTarget + 6.6 emotional patch value（doc 约定）复用（DRY 单源）。
// 本身是 object（非 optional），optional 在使用处加（灵活复用）。
export const vadTripleSchema = z.object({
  v: z.number().min(-1).max(1), // valence 效价 -1厌恶..+1愉悦
  a: z.number().min(-1).max(1), // arousal 唤醒 -1困倦..+1激动
  d: z.number().min(-1).max(1), // dominance 掌控 -1被控..+1掌控
});
export type VadTriple = z.infer<typeof vadTripleSchema>;

// emotionCharacterSchema：per-character 目标情绪（语义为一等 + VAD 可选）。
// - emotion：情绪点（语义情绪词，= 写作思维「情绪点」）。
// - emotionEnd：情绪动态（语义转变，= 写作思维「情绪动态」；有 emotionEnd = 场内情绪转变 pair）。
// - vad / vadEnd：可选数值投影（起点/单点 + 场内转变终点），供 5.3 数学。
export const emotionCharacterSchema = z.object({
  characterId: z.string().min(1),
  emotion: z.string().min(1),
  emotionEnd: z.string().min(1).optional(),
  vad: vadTripleSchema.nullish(),
  vadEnd: vadTripleSchema.nullish(),
  note: z.string().optional(),
});
export type EmotionCharacter = z.infer<typeof emotionCharacterSchema>;

// emotionPointSchema：一场的目标情绪（场景读者氛围 + per-character）。
// - sceneMood：场景读者氛围（语义，Director 给读者层目标，与角色情绪正交；区别于角色层 characters[]）。
// - sceneVad：可选数值投影（读者氛围的 VAD）。
// - characters[]：per-character 目标情绪（戏剧张力核心——角色情绪常对立）。空=合法（场景氛围-only point）。
export const emotionPointSchema = z.object({
  refId: z.string().min(1),
  sceneMood: z.string().min(1).optional(),
  sceneVad: vadTripleSchema.nullish(),
  characters: z.array(emotionCharacterSchema).default([]),
  note: z.string().optional(),
  plotSignificance: plotSignificanceSchema.optional(),
  authorPulse: authorPulseSchema.optional(),
  authorImpulseNote: z.string().max(400).optional(),
  dualClimaxInChapterMode: dualClimaxInChapterModeSchema.optional(),
  expandWordBudget: z.boolean().optional(),
});
export type EmotionPoint = z.infer<typeof emotionPointSchema>;

export const emotionCurveSchema = z.object({
  unit: z.enum(['act', 'episode', 'chapter', 'scene']),
  points: z.array(emotionPointSchema).default([]),
  emotional_promises: z.array(z.string()).default([]),
  catharsis_points: z.array(z.string()).default([]),
});
export type EmotionCurve = z.infer<typeof emotionCurveSchema>;

// ── EmotionCurve bounded action + projector（Story 5.2，mirror infoReleaseActionSchema / applyInfoReleaseActions）──
//
// LLM（Director，5.2）经 emotion_curve_update 工具发 bounded action（add/update/remove point），handler 调本纯函数
// 投影出 full curve → autoApply 双落盘（auto=onFieldEdited source:'agent' / non-auto=field_patch PatchReview）。projector
// 纯代码机械 by-refId（ADR-3 ✓，非语义裁判）；trust-boundary 校验在 handler（schema parse + safeParse projected）。
// emotion_point 用 refId（→ SceneNode.id）非 id 作识别键（mirror emotionPointSchema.refId，与 infoRelease by-id 区别）。
//
// 范式判据（ADR-3 / creative-vs-mechanical）：projector = 纯代码机械投影（by-refId 覆盖/追加/删），非语义。不判
// 「这个情绪点该不该加」「情绪值合不合理」（归 Director LLM 产 + Reader-Audit 5.4 裁）。
export const emotionCurveActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_point'), point: emotionPointSchema }),
  z.object({ op: z.literal('update_point'), point: emotionPointSchema }),
  z.object({ op: z.literal('remove_point'), refId: z.string().min(1) }),
]);
export type EmotionCurveAction = z.infer<typeof emotionCurveActionSchema>;

/**
 * 把 bounded actions 投影到当前 EmotionCurve → 新 full curve。纯函数（无副作用，mirror applyInfoReleaseActions）。
 *
 * - add_point：refId 已存在 → 覆盖该 point（幂等）；refId 不存在 → 追加。
 * - update_point：refId 已存在 → 覆盖；不存在 → 追加（同 add，容错——LLM 可能误判存在性）。
 * - remove_point：refId 存在 → 删；不存在 → 幂等跳过。
 *
 * unit/emotional_promises/catharsis_points 透传不动（projector 只管 points）。version 无（emotionCurveSchema
 * 无 version 字段——field 级 sync version 在 field_metadata，非 in-data，mirror emotion_curve 简洁形态）。
 */
export function applyEmotionCurveActions(
  current: EmotionCurve,
  actions: EmotionCurveAction[],
): EmotionCurve {
  const points = [...current.points];
  for (const action of actions) {
    if (action.op === 'remove_point') {
      const idx = points.findIndex((p) => p.refId === action.refId);
      if (idx >= 0) points.splice(idx, 1);
      continue;
    }
    // add_point / update_point：按 refId 覆盖或追加。
    const idx = points.findIndex((p) => p.refId === action.point.refId);
    if (idx >= 0) points[idx] = action.point;
    else points.push(action.point);
  }
  return { ...current, points };
}

// ── Asset Cards 资产卡 ──
// Story 2.4（epics.md Story 2-4 / FR-348）：共基（assetCardBase）+ discriminated per-type
// （8 类 typed 引导字段）。8 类 = character/location/prop/organization/rule/visual_motif/
// lore/golden_finger（第 8 类新增）。全 additive optional → 零 migration（既有 {id,type,name,…}
// 仍 validate：每 variant 的 per-type 字段全 optional，backward-compat）。
//
// 范式判据 (ADR-3 / .trellis/spec/core/creative-vs-mechanical.md)：字段路由/查询 = 纯代码
// （schema 存查）；设定值判断（金手指代价合理性/承诺违背/OOC）= LLM（2.5 GenreContract /
// Reader-Audit）。开放分类（自由值 z.string + 词表先验非封闭 enum，mirror 1.9 narrative-enums
// / 2.1 craft-type-vocab 惯例，避假信心门 + 写作思维原理 :474 反过度解构）。
//
// 编辑自由度 (design D2)：customFields = details（first-class）。套不进 typed 模板的，agent/用户
// 经 details 自由扩展（既有字段 re-role，零 migration，字段名不改）。typed 引导 + 自由兜底共存。
//
// 静态/动态切分 (design D4)：卡存静态身份；弧 → growth_curve；关系 → relationship_graph；
// 状态变化 → 状态引擎（Epic 6/8）；叙事节奏 → methodology。
//
// expected_downstream_consumers:
// - Story 2.3 设定喂 LLM：核心字段 → 稳定前缀；卡片 typed 字段 + customFields → 动态后缀检索。
// - Story 2.5 GenreContract：读 creative_brief.genre_tags/commitments + world_constitution。
// - 知识蒸馏 track（D1-D9）：craft 内容填卡引导文案 + 词表先验。
