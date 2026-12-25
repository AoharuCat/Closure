import { type BriefClimaxAndTwistPlan } from '@closure/shared-contracts';
import { briefClimaxAndTwistPlanSchema } from '@closure/shared-contracts/agent-tools';
import { extractJson } from '../../nodes/extract-json';
import { trimNonEmptyScalar, trimNonEmptyStringList } from '../../runtime/storyContextCompiler';

export interface DirectorClimaxAndTwistPlan extends BriefClimaxAndTwistPlan {
  endingStyle?: string;
  tacticalFoilGlimpse?: string;
  freeformOverride?: boolean;
  intentionalVarianceReason?: string;
}

export function parseDirectorClimaxTwistPlan(
  content: string,
): DirectorClimaxAndTwistPlan | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  let root: unknown;
  try {
    root = JSON.parse(trimmed);
  } catch {
    try {
      root = JSON.parse(extractJson(content));
    } catch {
      return undefined;
    }
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return undefined;
  const obj = root as Record<string, unknown>;
  const rawPlan = obj.climaxAndTwistPlan ?? obj.climax_and_twist_plan;
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) return undefined;
  const p = rawPlan as Record<string, unknown>;

  const buildMode = trimNonEmptyScalar(p.buildMode ?? p.climaxBuildMode);
  const accumulatedChips = trimNonEmptyStringList(p.accumulatedChips);
  const twistMechanism = trimNonEmptyScalar(p.twistMechanism);
  const rawForeshadow = p.solutionForeshadowRef ?? p.foreshadowBackrefs;
  const solutionForeshadowRef =
    trimNonEmptyScalar(rawForeshadow) ??
    (Array.isArray(rawForeshadow) ? trimNonEmptyStringList(rawForeshadow)?.join('；') : undefined);

  let payoffSettlement: BriefClimaxAndTwistPlan['payoffSettlement'];
  const rawSettlement = p.payoffSettlement ?? p.payoffSettlementPlan;
  if (rawSettlement && typeof rawSettlement === 'object' && !Array.isArray(rawSettlement)) {
    const s = rawSettlement as Record<string, unknown>;
    const directGain = trimNonEmptyScalar(s.directGain ?? s.direct_gain);
    const spiritualFeedback = trimNonEmptyScalar(s.spiritualFeedback ?? s.psychological_release);
    const reactionTiers =
      trimNonEmptyStringList(s.reactionTiers) ??
      (trimNonEmptyScalar(s.layered_reactions)
        ? [trimNonEmptyScalar(s.layered_reactions)!]
        : undefined);
    const residualThread = trimNonEmptyScalar(s.residualThread ?? s.next_hook);
    if (directGain || spiritualFeedback || reactionTiers || residualThread) {
      payoffSettlement = {
        ...(directGain ? { directGain } : {}),
        ...(spiritualFeedback ? { spiritualFeedback } : {}),
        ...(reactionTiers ? { reactionTiers } : {}),
        ...(residualThread ? { residualThread } : {}),
      };
    }
  }

  const endingStyle = trimNonEmptyScalar(p.endingStyle ?? p.ending_style ?? p.endingToneMode);
  const tacticalFoilGlimpse = trimNonEmptyScalar(p.tacticalFoilGlimpse ?? p.tactical_foil_glimpse);
  const freeformOverride = (p.freeformOverride ?? p.freeform_override) === true ? true : undefined;
  const intentionalVarianceReason = trimNonEmptyScalar(
    p.intentionalVarianceReason ?? p.intentional_variance_reason,
  );

  const hasCorePlan = Boolean(
    buildMode || accumulatedChips || twistMechanism || solutionForeshadowRef || payoffSettlement,
  );
  const hasFreedomMeta = Boolean(
    endingStyle || tacticalFoilGlimpse || freeformOverride || intentionalVarianceReason,
  );
  if (!hasCorePlan && !hasFreedomMeta) return undefined;

  let coreData: BriefClimaxAndTwistPlan = {};
  if (hasCorePlan) {
    const normalized: Record<string, unknown> = {
      ...(buildMode ? { buildMode } : {}),
      ...(accumulatedChips ? { accumulatedChips } : {}),
      ...(twistMechanism ? { twistMechanism } : {}),
      ...(solutionForeshadowRef ? { solutionForeshadowRef } : {}),
      ...(payoffSettlement ? { payoffSettlement } : {}),
    };
    const parsed = briefClimaxAndTwistPlanSchema.safeParse(normalized);
    if (!parsed.success) return undefined;
    coreData = parsed.data;
  }

  return {
    ...coreData,
    ...(endingStyle ? { endingStyle } : {}),
    ...(tacticalFoilGlimpse ? { tacticalFoilGlimpse } : {}),
    ...(freeformOverride ? { freeformOverride } : {}),
    ...(intentionalVarianceReason ? { intentionalVarianceReason } : {}),
  };
}
