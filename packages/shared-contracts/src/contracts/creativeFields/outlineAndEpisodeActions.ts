import { z } from 'zod';
import { boxScriptBudgetSchema } from '../screenwritingBlueprint';
import {
  mapChangePrecursorsSchema,
  phaseSpatialAnchorSchema,
  storyUnitAntiBlockLockSchema,
  storyUnitAntiDeflationRenewalSchema,
  storyUnitSixStepsSchema,
  storyUnitSpatialTrajectorySchema,
} from './creativeBriefAndWorld';
import { patchShapeOf } from './fieldMetadata';
import {
  outlinePhaseSchema,
  outlineV2Schema,
  storyUnitSchema,
  type OutlinePhase,
  type OutlineV2,
  type StoryUnit,
} from './outlineV2SchemaAndHelpers';

const outlinePhaseUpdatePatchSchema = z
  .object(patchShapeOf(outlinePhaseSchema.shape))
  .omit({ id: true })
  .extend({
    map_power_ceiling: z.string().nullish(),
    map_change_precursors: mapChangePrecursorsSchema.nullish(),
    tool_faction_refs: z.array(z.string().min(1)).nullish(),
    side_profession_relief: z.string().nullish(),
    spatial_anchor: phaseSpatialAnchorSchema.nullish(),
    boxScriptBudget: boxScriptBudgetSchema.nullish(),
    freeform_override: z.boolean().nullish(),
    intentional_variance_reason: z.string().nullish(),
  });
const storyUnitUpdatePatchSchema = z
  .object(patchShapeOf(storyUnitSchema.shape))
  .omit({ id: true })
  .extend({
    phase_ref: z.string().min(1).nullish(),
    six_steps: storyUnitSixStepsSchema.nullish(),
    supplies_prerequisite_for: z.array(z.string().min(1)).nullish(),
    anti_block_lock: storyUnitAntiBlockLockSchema.nullish(),
    anti_deflation_renewal: storyUnitAntiDeflationRenewalSchema.nullish(),
    spatial_trajectory: storyUnitSpatialTrajectorySchema.nullish(),
    boxScriptBudget: boxScriptBudgetSchema.nullish(),
    freeform_override: z.boolean().nullish(),
    intentional_variance_reason: z.string().nullish(),
  });
const outlineMetaPatchSchema = z
  .object(patchShapeOf(outlineV2Schema.shape))
  .omit({ phases: true, story_units: true });

export const outlineV2ActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set_meta'), patch: outlineMetaPatchSchema }),
  z.object({ op: z.literal('add_phase'), phase: outlinePhaseSchema }),
  z.object({
    op: z.literal('update_phase'),
    phaseId: z.string().min(1),
    patch: outlinePhaseUpdatePatchSchema,
  }),
  z.object({ op: z.literal('remove_phase'), phaseId: z.string().min(1) }),
  z.object({
    op: z.literal('add_story_unit'),
    phaseId: z.string().min(1).optional(),
    unit: storyUnitSchema,
  }),
  z.object({
    op: z.literal('upsert_story_unit'),
    phaseId: z.string().min(1).optional(),
    unit: storyUnitSchema,
  }),
  z.object({
    op: z.literal('update_story_unit'),
    unitId: z.string().min(1),
    phaseId: z.string().min(1).optional(),
    patch: storyUnitUpdatePatchSchema,
  }),
  z.object({
    op: z.literal('remove_story_unit'),
    unitId: z.string().min(1),
    phaseId: z.string().min(1).optional(),
  }),
]);
export type OutlineV2Action = z.infer<typeof outlineV2ActionSchema>;

export function applyOutlineV2Actions(
  current: OutlineV2 | null | undefined,
  actions: readonly OutlineV2Action[],
): OutlineV2 {
  let state: OutlineV2 = outlineV2Schema.parse(current ?? {});
  let phases = state.phases.map((p) => ({
    ...p,
    ...(p.story_units ? { story_units: [...p.story_units] } : {}),
  }));
  let rootUnits = state.story_units ? [...state.story_units] : undefined;

  for (const rawAction of actions) {
    const action = outlineV2ActionSchema.parse(rawAction);
    switch (action.op) {
      case 'set_meta': {
        state = { ...state, ...action.patch, phases };
        break;
      }
      case 'add_phase': {
        if (!phases.some((p) => p.id === action.phase.id)) {
          phases.push(action.phase);
        }
        break;
      }
      case 'update_phase': {
        const idx = phases.findIndex((p) => p.id === action.phaseId);
        if (idx >= 0) {
          const existingPhase = phases[idx];
          const {
            map_power_ceiling: patchMapPowerCeiling,
            map_change_precursors: patchMapChangePrecursors,
            tool_faction_refs: patchToolFactionRefs,
            side_profession_relief: patchSideProfessionRelief,
            spatial_anchor: patchSpatialAnchor,
            boxScriptBudget: patchBoxScriptBudget,
            freeform_override: patchFreeformOverride,
            intentional_variance_reason: patchIntentionalVarianceReason,
            ...restPhasePatch
          } = action.patch;
          const nextPhase: OutlinePhase = {
            ...existingPhase,
            ...restPhasePatch,
            id: existingPhase.id,
          };
          if (patchMapPowerCeiling === null) delete nextPhase.map_power_ceiling;
          else if (patchMapPowerCeiling !== undefined)
            nextPhase.map_power_ceiling = patchMapPowerCeiling;
          if (patchMapChangePrecursors === null) delete nextPhase.map_change_precursors;
          else if (patchMapChangePrecursors !== undefined) {
            nextPhase.map_change_precursors = existingPhase.map_change_precursors
              ? { ...existingPhase.map_change_precursors, ...patchMapChangePrecursors }
              : patchMapChangePrecursors;
          }
          if (patchToolFactionRefs === null) delete nextPhase.tool_faction_refs;
          else if (patchToolFactionRefs !== undefined)
            nextPhase.tool_faction_refs = patchToolFactionRefs;
          if (patchSideProfessionRelief === null) delete nextPhase.side_profession_relief;
          else if (patchSideProfessionRelief !== undefined)
            nextPhase.side_profession_relief = patchSideProfessionRelief;
          if (patchSpatialAnchor === null) delete nextPhase.spatial_anchor;
          else if (patchSpatialAnchor !== undefined) {
            nextPhase.spatial_anchor = existingPhase.spatial_anchor
              ? { ...existingPhase.spatial_anchor, ...patchSpatialAnchor }
              : patchSpatialAnchor;
          }
          if (patchBoxScriptBudget === null) delete nextPhase.boxScriptBudget;
          else if (patchBoxScriptBudget !== undefined) {
            nextPhase.boxScriptBudget = existingPhase.boxScriptBudget
              ? { ...existingPhase.boxScriptBudget, ...patchBoxScriptBudget }
              : patchBoxScriptBudget;
          }
          if (patchFreeformOverride === null) delete nextPhase.freeform_override;
          else if (patchFreeformOverride !== undefined)
            nextPhase.freeform_override = patchFreeformOverride;
          if (patchIntentionalVarianceReason === null) delete nextPhase.intentional_variance_reason;
          else if (patchIntentionalVarianceReason !== undefined) {
            nextPhase.intentional_variance_reason = patchIntentionalVarianceReason;
          }
          phases[idx] = nextPhase;
        }
        break;
      }
      case 'remove_phase': {
        phases = phases.filter((p) => p.id !== action.phaseId);
        break;
      }
      case 'upsert_story_unit':
      case 'add_story_unit': {
        const targetPhaseId = action.phaseId ?? action.unit.phase_ref;
        const normalizedUnit: StoryUnit = targetPhaseId
          ? { ...action.unit, phase_ref: action.unit.phase_ref ?? targetPhaseId }
          : action.unit;
        const pIdx = targetPhaseId ? phases.findIndex((p) => p.id === targetPhaseId) : -1;
        if (pIdx >= 0) {
          const existingUnits = [...(phases[pIdx].story_units ?? [])];
          const uIdx = existingUnits.findIndex((u) => u.id === normalizedUnit.id);
          if (uIdx >= 0) existingUnits[uIdx] = normalizedUnit;
          else existingUnits.push(normalizedUnit);
          phases[pIdx] = { ...phases[pIdx], story_units: existingUnits };
        } else {
          const list = [...(rootUnits ?? [])];
          const uIdx = list.findIndex((u) => u.id === normalizedUnit.id);
          if (uIdx >= 0) list[uIdx] = normalizedUnit;
          else list.push(normalizedUnit);
          rootUnits = list;
        }
        break;
      }
      case 'update_story_unit': {
        const applyUnitPatch = (unit: StoryUnit): StoryUnit => {
          const {
            phase_ref: patchPhaseRef,
            six_steps: patchSixSteps,
            supplies_prerequisite_for: patchSuppliesPrerequisiteFor,
            anti_block_lock: patchAntiBlockLock,
            anti_deflation_renewal: patchAntiDeflationRenewal,
            spatial_trajectory: patchSpatialTrajectory,
            boxScriptBudget: patchUnitBoxScriptBudget,
            freeform_override: patchFreeformOverride,
            intentional_variance_reason: patchIntentionalVarianceReason,
            ...rest
          } = action.patch;
          const next: StoryUnit = { ...unit, ...rest, id: unit.id };
          if (patchPhaseRef === null) delete next.phase_ref;
          else if (patchPhaseRef !== undefined) next.phase_ref = patchPhaseRef;
          if (patchSixSteps === null) delete next.six_steps;
          else if (patchSixSteps !== undefined) {
            next.six_steps = unit.six_steps
              ? { ...unit.six_steps, ...patchSixSteps }
              : patchSixSteps;
          }
          if (patchSuppliesPrerequisiteFor === null) delete next.supplies_prerequisite_for;
          else if (patchSuppliesPrerequisiteFor !== undefined) {
            next.supplies_prerequisite_for = patchSuppliesPrerequisiteFor;
          }
          if (patchAntiBlockLock === null) delete next.anti_block_lock;
          else if (patchAntiBlockLock !== undefined) {
            next.anti_block_lock = unit.anti_block_lock
              ? { ...unit.anti_block_lock, ...patchAntiBlockLock }
              : patchAntiBlockLock;
          }
          if (patchAntiDeflationRenewal === null) delete next.anti_deflation_renewal;
          else if (patchAntiDeflationRenewal !== undefined) {
            next.anti_deflation_renewal = unit.anti_deflation_renewal
              ? { ...unit.anti_deflation_renewal, ...patchAntiDeflationRenewal }
              : patchAntiDeflationRenewal;
          }
          if (patchUnitBoxScriptBudget === null) delete next.boxScriptBudget;
          else if (patchUnitBoxScriptBudget !== undefined) {
            next.boxScriptBudget = unit.boxScriptBudget
              ? { ...unit.boxScriptBudget, ...patchUnitBoxScriptBudget }
              : patchUnitBoxScriptBudget;
          }
          if (patchSpatialTrajectory === null) delete next.spatial_trajectory;
          else if (patchSpatialTrajectory !== undefined) {
            next.spatial_trajectory = unit.spatial_trajectory
              ? { ...unit.spatial_trajectory, ...patchSpatialTrajectory }
              : patchSpatialTrajectory;
          }
          if (patchFreeformOverride === null) delete next.freeform_override;
          else if (patchFreeformOverride !== undefined)
            next.freeform_override = patchFreeformOverride;
          if (patchIntentionalVarianceReason === null) delete next.intentional_variance_reason;
          else if (patchIntentionalVarianceReason !== undefined) {
            next.intentional_variance_reason = patchIntentionalVarianceReason;
          }
          return next;
        };
        let updatedInPhase = false;
        phases = phases.map((phase) => {
          if (action.phaseId && phase.id !== action.phaseId) return phase;
          if (!phase.story_units) return phase;
          const uIdx = phase.story_units.findIndex((u) => u.id === action.unitId);
          if (uIdx < 0) return phase;
          updatedInPhase = true;
          const nextUnits = [...phase.story_units];
          nextUnits[uIdx] = applyUnitPatch(nextUnits[uIdx]);
          return { ...phase, story_units: nextUnits };
        });
        if (!updatedInPhase && rootUnits) {
          const uIdx = rootUnits.findIndex((u) => u.id === action.unitId);
          if (uIdx >= 0) {
            rootUnits = [...rootUnits];
            rootUnits[uIdx] = applyUnitPatch(rootUnits[uIdx]);
          }
        }
        break;
      }
      case 'remove_story_unit': {
        phases = phases.map((phase) => {
          if (action.phaseId && phase.id !== action.phaseId) return phase;
          if (!phase.story_units) return phase;
          const filtered = phase.story_units.filter((u) => u.id !== action.unitId);
          if (filtered.length === phase.story_units.length) return phase;
          return { ...phase, story_units: filtered };
        });
        if (rootUnits) {
          rootUnits = rootUnits.filter((u) => u.id !== action.unitId);
        }
        break;
      }
    }
  }

  return {
    ...state,
    phases,
    ...(rootUnits !== undefined ? { story_units: rootUnits } : {}),
  };
}
