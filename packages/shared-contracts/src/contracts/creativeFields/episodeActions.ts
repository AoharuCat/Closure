import { z } from 'zod';
import { creativePhilosophyArchetypeSchema, dramaticBudgetSchema } from '../screenwritingBlueprint';
import { spatialTransitionSchema } from './creativeBriefAndWorld';
import { patchShapeOf } from './fieldMetadata';
import {
  episodeClimaxStakesCardSchema,
  episodeConflictChainSchema,
  episodeOutlineSchema,
  episodeUnitPhaseSchema,
  type EpisodeClimaxStakesCard,
  type EpisodeOutline,
  type EpisodePayoffSettlement,
} from './outlineV2SchemaAndHelpers';

const episodeUpdatePatchSchema = z
  .object(patchShapeOf(episodeOutlineSchema.shape))
  .omit({ id: true })
  .extend({
    phase_ref: z.string().min(1).nullish(),
    unit_ref: z.string().min(1).nullish(),
    unit_phase: episodeUnitPhaseSchema.nullish(),
    conflict_chain: episodeConflictChainSchema.nullish(),
    expectation_anchor_refs: z.array(z.string()).nullish(),
    climax_stakes_card: episodeClimaxStakesCardSchema.nullish(),
    selling_point_beat: z.boolean().nullish(),
    spatialTransition: spatialTransitionSchema.nullish(),
    dramaticBudget: dramaticBudgetSchema.nullish(),
    activePhilosophyLens: z.array(creativePhilosophyArchetypeSchema).max(3).nullish(),
    lensShiftReason: z.string().max(300).nullish(),
    sceneRefs: z.array(z.string().min(1)).nullish(),
    freeform_override: z.boolean().nullish(),
    intentional_variance_reason: z.string().nullish(),
  });

export const episodeActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_episode'), episode: episodeOutlineSchema }),
  z.object({
    op: z.literal('update_episode'),
    episodeId: z.string().min(1),
    patch: episodeUpdatePatchSchema,
  }),
  z.object({ op: z.literal('remove_episode'), episodeId: z.string().min(1) }),
]);
export type EpisodeAction = z.infer<typeof episodeActionSchema>;

/**
 * 把 bounded actions 投影到当前 episode_outlines → 新 full array。纯函数（无副作用，mirror applyAssetCardActions）。
 *
 * - add_episode：id 不存在 → 追加（episode 已过 episodeOutlineSchema，defaults 已填；phase_ref 维持
 *   optional 不收 null——add 是整集写入，无锚 = 缺省，null 清除语义只存在于 update patch）；id 已存在 →
 *   **跳过不覆盖**（防御 backstop，mirror add_card——handler 对重复 id 先友好报错，projector 永不静默替换）。
 * - update_episode：episodeId 存在 → 浅合并 patch（patch 经 omit 剥除 identity 键 id——identity 不可改，改身份
 *   走 remove_episode + add_episode，mirror promise update_beat E8；patch 可含 index——LLM 显式排序决策
 *   projector 忠实应用，但 projector 自身永不主动改写任何 index；patch.phase_ref null = 显式清除卷锚
 *   （CR-Blind-F1，折叠为删键不落盘），undefined = 不改）；不存在 → 幂等跳过。
 * - remove_episode：episodeId 存在 → 删；不存在 → 幂等跳过。删后不 reindex（index 冲突不机械改写）。
 *
 * 不做 schema re-parse（handler 侧 trust-boundary safeParse 全量再校验，mirror assetCardsHandlers）。
 */
export function applyEpisodeActions(
  current: EpisodeOutline[],
  actions: EpisodeAction[],
): EpisodeOutline[] {
  let episodes = [...current];
  for (const action of actions) {
    switch (action.op) {
      case 'add_episode': {
        const idx = episodes.findIndex((e) => e.id === action.episode.id);
        // 重复 id 跳过（不覆盖）——handler 在投影前已对重复 add_episode 友好报错，此处是不可达防御。
        if (idx === -1) episodes.push(action.episode);
        break;
      }
      case 'update_episode': {
        const idx = episodes.findIndex((e) => e.id === action.episodeId);
        if (idx !== -1) {
          const {
            phase_ref: patchPhaseRef,
            unit_ref: patchUnitRef,
            unit_phase: patchUnitPhase,
            conflict_chain: patchConflictChain,
            expectation_anchor_refs: patchExpectationAnchorRefs,
            climax_stakes_card: patchClimaxStakesCard,
            selling_point_beat: patchSellingPointBeat,
            spatialTransition: patchSpatialTransition,
            dramaticBudget: patchDramaticBudget,
            activePhilosophyLens: patchActivePhilosophyLens,
            lensShiftReason: patchLensShiftReason,
            sceneRefs: patchSceneRefs,
            freeform_override: patchFreeformOverride,
            intentional_variance_reason: patchIntentionalVarianceReason,
            ...restPatch
          } = action.patch;
          const merged: EpisodeOutline = { ...episodes[idx], ...restPatch, id: episodes[idx].id };
          if (patchPhaseRef === null) delete merged.phase_ref;
          else if (patchPhaseRef !== undefined) merged.phase_ref = patchPhaseRef;
          if (patchUnitRef === null) delete merged.unit_ref;
          else if (patchUnitRef !== undefined) merged.unit_ref = patchUnitRef;
          if (patchUnitPhase === null) delete merged.unit_phase;
          else if (patchUnitPhase !== undefined) merged.unit_phase = patchUnitPhase;
          if (patchConflictChain === null) delete merged.conflict_chain;
          else if (patchConflictChain !== undefined) merged.conflict_chain = patchConflictChain;
          if (patchExpectationAnchorRefs === null) delete merged.expectation_anchor_refs;
          else if (patchExpectationAnchorRefs !== undefined)
            merged.expectation_anchor_refs = patchExpectationAnchorRefs;
          if (patchClimaxStakesCard === null) delete merged.climax_stakes_card;
          else if (patchClimaxStakesCard !== undefined) {
            const existingCard = episodes[idx].climax_stakes_card;
            const nextCard: EpisodeClimaxStakesCard = {};
            const stringKeys = ['build_mode', 'protagonist_at_stake', 'target_reward'] as const;
            const settlementKeys = [
              'direct_gain',
              'psychological_release',
              'layered_reactions',
              'next_hook',
            ] as const;

            if (existingCard) {
              for (const k of stringKeys) {
                const v = existingCard[k];
                if (typeof v === 'string' && v.trim().length > 0) nextCard[k] = v;
              }
              if (
                existingCard.compression_episodes &&
                existingCard.compression_episodes.length > 0
              ) {
                nextCard.compression_episodes = existingCard.compression_episodes;
              }
              if (existingCard.payoff_settlement) {
                const cleanExistingSettlement: EpisodePayoffSettlement = {};
                for (const k of settlementKeys) {
                  const v = existingCard.payoff_settlement[k];
                  if (typeof v === 'string' && v.trim().length > 0) cleanExistingSettlement[k] = v;
                }
                if (Object.keys(cleanExistingSettlement).length > 0) {
                  nextCard.payoff_settlement = cleanExistingSettlement;
                }
              }
            }

            for (const k of stringKeys) {
              if (!(k in patchClimaxStakesCard)) continue;
              const v = patchClimaxStakesCard[k];
              if (v === undefined || v.trim().length === 0) delete nextCard[k];
              else nextCard[k] = v;
            }

            if ('compression_episodes' in patchClimaxStakesCard) {
              const v = patchClimaxStakesCard.compression_episodes;
              if (v === undefined || v.length === 0) delete nextCard.compression_episodes;
              else nextCard.compression_episodes = v;
            }

            if ('payoff_settlement' in patchClimaxStakesCard) {
              const patchSettlement = patchClimaxStakesCard.payoff_settlement;
              if (patchSettlement === undefined) {
                delete nextCard.payoff_settlement;
              } else {
                const mergedSettlement: EpisodePayoffSettlement = {
                  ...(nextCard.payoff_settlement ?? {}),
                };
                for (const k of settlementKeys) {
                  if (!(k in patchSettlement)) continue;
                  const v = patchSettlement[k];
                  if (v === undefined || v.trim().length === 0) delete mergedSettlement[k];
                  else mergedSettlement[k] = v;
                }
                if (Object.keys(mergedSettlement).length > 0) {
                  nextCard.payoff_settlement = mergedSettlement;
                } else {
                  delete nextCard.payoff_settlement;
                }
              }
            }

            if (Object.keys(nextCard).length > 0) {
              merged.climax_stakes_card = nextCard;
            } else {
              delete merged.climax_stakes_card;
            }
          }
          if (patchSellingPointBeat === null) delete merged.selling_point_beat;
          else if (patchSellingPointBeat !== undefined)
            merged.selling_point_beat = patchSellingPointBeat;
          if (patchSpatialTransition === null) delete merged.spatialTransition;
          else if (patchSpatialTransition !== undefined)
            merged.spatialTransition = patchSpatialTransition;
          if (patchDramaticBudget === null) delete merged.dramaticBudget;
          else if (patchDramaticBudget !== undefined) merged.dramaticBudget = patchDramaticBudget;
          if (patchActivePhilosophyLens === null) delete merged.activePhilosophyLens;
          else if (patchActivePhilosophyLens !== undefined)
            merged.activePhilosophyLens = patchActivePhilosophyLens;
          if (patchLensShiftReason === null) delete merged.lensShiftReason;
          else if (patchLensShiftReason !== undefined)
            merged.lensShiftReason = patchLensShiftReason;
          if (patchSceneRefs === null) delete merged.sceneRefs;
          else if (patchSceneRefs !== undefined) merged.sceneRefs = patchSceneRefs;
          if (patchFreeformOverride === null) delete merged.freeform_override;
          else if (patchFreeformOverride !== undefined)
            merged.freeform_override = patchFreeformOverride;
          if (patchIntentionalVarianceReason === null) delete merged.intentional_variance_reason;
          else if (patchIntentionalVarianceReason !== undefined) {
            merged.intentional_variance_reason = patchIntentionalVarianceReason;
          }
          episodes[idx] = merged;
        }
        // episodeId 不存在 → 幂等跳过（mirror promise update_beat / assetCard update_card）。
        break;
      }
      case 'remove_episode': {
        episodes = episodes.filter((e) => e.id !== action.episodeId);
        break;
      }
    }
  }
  return episodes;
}
export const applyEpisodeOutlineActions = applyEpisodeActions;
