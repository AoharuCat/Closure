import { z } from 'zod';
import { patchShapeOf } from './fieldMetadata';
import {
  promiseBeatSchema,
  promiseEntryObjectSchema,
  promiseEntrySchema,
  promiseRegistrySchema,
  promiseStatusSchema,
  type PromiseBeat,
  type PromiseEntry,
  type PromiseRegistry,
} from './promiseRegistry';

/**
 * Promise 写入 shape（add_promise.promise 输入）。required id/title/summary + 既有 defaulted 字段全 optional
 * （不填 default——与 promiseEntrySchema 输出区分，后者 defaults 已填为 required）。
 */
const promiseEntryWriteSchema = promiseEntryObjectSchema
  .omit({
    status: true,
    resolvedChapter: true,
    statusOrigin: true,
    paused: true,
    importance: true,
    tags: true,
    cadenceChapters: true,
    source_type: true,
    related_asset_ids: true,
    related_promise_ids: true,
    autoFulfill: true,
    sourceRefs: true,
  })
  .extend({
    status: z.literal('open').optional(),
    importance: z.number().min(0).max(1).optional(),
    cadenceChapters: z.number().int().positive().nullable().optional(),
    tags: z.array(z.string().min(1)).optional(),
    source_type: z
      .enum(['emergent', 'manual', 'agent', 'imported', 'migrated_foreshadow'])
      .optional(),
    related_asset_ids: z.array(z.string().min(1)).optional(),
    related_promise_ids: z.array(z.string().min(1)).optional(),
    autoFulfill: z.boolean().optional(),
    sourceRefs: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** PromiseBeat 写入 shape（add_beat 用：id 可缺，projector 按 (promiseId, sceneRef) 自然键生成；promiseId 必填）。 */
const promiseBeatWriteSchema = promiseBeatSchema.partial({ id: true });

/**
 * PromiseBeat firstBeat 写入 shape（add_promise.firstBeat 用）。
 * E7：firstBeat 在 add_promise 内，promiseId 冗余（projector 用外层 promise.id 覆盖），故 promiseId optional——
 * LLM 省略 promiseId 时不应因 firstBeat 拒整个 add_promise（含新 promise），否则静默丢整条 action。
 * normalizeBeat 接收时外层无条件注入 promise.id（见 applyPromiseActions add_promise 分支）。
 */
const promiseFirstBeatWriteSchema = promiseBeatSchema.partial({ id: true, promiseId: true });

/**
 * update_beat patch shape。E8：剥除 identity 字段（id/promiseId/sceneRef 不可变——beat 身份由自然键定义）。
 * 改 identity 应走 remove_beat + add_beat（自然键变更）。LLM 若在 patch 传 identity 字段，schema 经 omit strip
 * 忽略（projector 浅合并不会覆盖 identity），beat 的 promiseId/sceneRef/id 保持不变。
 */
const updateBeatPatchSchema = z
  .object(patchShapeOf(promiseBeatSchema.shape))
  .omit({ id: true, promiseId: true, sceneRef: true });

export const promiseActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('add_promise'),
    promise: promiseEntryWriteSchema,
    firstBeat: promiseFirstBeatWriteSchema.optional(),
  }),
  z.object({
    type: z.literal('add_beat'),
    beat: promiseBeatWriteSchema,
  }),
  z.object({
    type: z.literal('update_beat'),
    beatId: z.string().min(1),
    patch: updateBeatPatchSchema,
  }),
  z.object({
    type: z.literal('remove_promise'),
    promiseId: z.string().min(1),
  }),
  z.object({
    type: z.literal('remove_beat'),
    beatId: z.string().min(1),
  }),
]);
export type PromiseAction = z.infer<typeof promiseActionSchema>;
/**
 * PromiseAction 输入类型（defaulted 字段可缺——applyPromiseActions 接受此类型，内部 parse 归一应用 defaults）。
 * 调用方（handler / 测试）可传带缺省 defaulted 字段的 action；projector 是归一化 + 投影的单点。
 */
export type PromiseActionInput = z.input<typeof promiseActionSchema>;

/**
 * 把 bounded actions 投影到当前 PromiseRegistry → 新 full map。纯函数（无副作用，mirror applyInfoReleaseActions）。
 *
 * 接受 `PromiseActionInput`（defaulted 字段可缺）——projector 内部 parse 归一（应用 defaults + beat id 自然键生成），
 * 是归一化 + 投影的单点。调用方可传 raw action（handler 信任边界 parse 后，或直接 LLM output 形态）。
 *
 * - add_promise：id 不存在 → 追加（parse 填 defaults）；id 已存在 → **partial merge**（只合并显式提供字段，
 *   不填 defaults 覆盖真实字段，B1/E2/A6）。firstBeat 可选（同 add_beat 幂等语义；firstBeat.promiseId 冗余，
 *   外层用 promise.id 覆盖，E7）。
 * - add_beat：幂等——同 (promiseId, sceneRef) 一 beat（system.md:199），重复 set 覆盖 kind/note，保留既有 id。
 * - update_beat：beatId 存在 → 浅合并 patch（保留 id；patch 经 omit 剥除 identity 字段 id/promiseId/sceneRef，
 *   E8——identity 不可改，改 identity 走 remove_beat + add_beat）；不存在 → 幂等跳过。
 * - remove_promise：删 Promise + 其所有 beats（级联，beat 无 Promise 则悬空）。
 * - remove_beat：beatId 存在 → 删；不存在 → 幂等跳过。
 *
 * 旧 beat 写入不改变作者状态；实际进展与自动兑现由 projectPromises 使用合格输入投影。
 *
 * version/updatedBy 由 fieldSyncBridge.onFieldEdited 落盘时 bump（非 projector 职责），projector 只管 promises/beats。
 */
export function applyPromiseActions(
  current: PromiseRegistry,
  actions: PromiseActionInput[],
): PromiseRegistry {
  let promises = [...current.promises];
  let beats = [...current.beats];

  for (const rawAction of actions) {
    const action = promiseActionSchema.parse(rawAction);
    switch (action.type) {
      case 'add_promise': {
        const promiseId = action.promise.id;
        const idx = promises.findIndex((p) => p.id === promiseId);
        if (idx < 0) {
          // 新 Promise：promiseEntrySchema.parse 填 defaults（tags/importance/status/source_type 等）。
          const nextNew: Record<string, unknown> = {
            ...action.promise,
            status: 'open',
            statusOrigin: 'initial',
            paused: false,
          };
          if (nextNew.cadenceChapters === null) delete nextNew.cadenceChapters;
          promises.push(promiseEntrySchema.parse(nextNew));
        } else {
          // 现已有 Promise：partial merge——只合并 action.promise 显式提供的字段，不填 defaults 覆盖真实字段
          // （B1/E2/A6：避免 status:'fulfilled' 回退 'open'、tags 被 [] / importance 被 0.5 / autoFulfill 被
          // true 覆盖）。action.promise 经 promiseEntryWriteSchema（defaulted 字段 optional 不填 default），
          // 故仅含 LLM 显式提供的键；merged 以 promises[idx]（完整 PromiseEntry）为基底 + action.promise 覆盖，
          // 再过 promiseEntrySchema.parse 归一为 PromiseEntry（无缺字段 → parse 不填 defaults → 保留真实值）。
          if (
            action.promise.status !== undefined &&
            action.promise.status !== promises[idx].status
          ) {
            throw new Error('promise-control/author-operation-required');
          }
          const merged: Record<string, unknown> = { ...promises[idx], ...action.promise };
          if (action.promise.cadenceChapters === null) delete merged.cadenceChapters;
          promises[idx] = promiseEntrySchema.parse(merged);
        }
        if (action.firstBeat) {
          // firstBeat.promiseId 冗余——外层无条件用 promise.id 覆盖（E7：promiseId optional in firstBeat schema）。
          const beat = normalizeBeat({ ...action.firstBeat, promiseId: promiseId });
          beats = upsertBeat(beats, beat);
        }
        break;
      }
      case 'add_beat': {
        const beat = normalizeBeat(action.beat);
        beats = upsertBeat(beats, beat);
        break;
      }
      case 'update_beat': {
        const idx = beats.findIndex((b) => b.id === action.beatId);
        if (idx >= 0) {
          // patch 已过 updateBeatPatchSchema（identity 字段 id/promiseId/sceneRef 被 omit strip，E8），保留旧 id。
          beats[idx] = { ...beats[idx], ...action.patch, id: beats[idx].id };
        }
        // beatId 不存在 → 幂等跳过（mirror applyInfoReleaseActions remove_entry idempotency）。
        break;
      }
      case 'remove_promise': {
        if (
          current.arrangements?.some((row) => row.promiseId === action.promiseId) ||
          current.occurrences?.some((row) => row.promiseId === action.promiseId)
        ) {
          throw new Error('promise-remove/separated-records-require-explicit-lifecycle');
        }
        promises = promises.filter((p) => p.id !== action.promiseId);
        beats = beats.filter((b) => b.promiseId !== action.promiseId);
        break;
      }
      case 'remove_beat': {
        beats = beats.filter((b) => b.id !== action.beatId);
        break;
      }
    }
  }

  // Legacy row writes never synchronize author control from beat kinds.
  return { ...current, promises, beats };
}

/**
 * beat 写入归一：id 缺失时按自然键 `${promiseId}::${sceneRef}` 生成（确定性 + 稳定跨 kind 变更）。
 * promiseId/sceneRef 是 promiseBeatSchema 必填字段（.partial({id:true}) 仅松 id），故自然键恒可算。
 */
function normalizeBeat(input: z.input<typeof promiseBeatWriteSchema>): PromiseBeat {
  const id = input.id ?? `${input.promiseId}::${input.sceneRef}`;
  return promiseBeatSchema.parse({ ...input, id });
}

/**
 * beat upsert（幂等）：按 id OR (promiseId, sceneRef) 自然键找既有 beat；找到 → 覆盖 kind/note 等保留既有 id；
 * 未找到 → 追加。mirror NeuroBook system.md:199（同 Scene+Promise 一 beat）。
 */
function upsertBeat(beats: PromiseBeat[], beat: PromiseBeat): PromiseBeat[] {
  const idx = beats.findIndex(
    (b) => b.id === beat.id || (b.promiseId === beat.promiseId && b.sceneRef === beat.sceneRef),
  );
  if (idx >= 0) {
    return beats.map((b, i) => (i === idx ? { ...beat, id: b.id } : b));
  }
  return [...beats, beat];
}
