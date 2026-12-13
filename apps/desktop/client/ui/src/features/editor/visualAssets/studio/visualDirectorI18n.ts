import type { VisualOpportunityCandidate } from '@closure/shared-contracts';

export type VisualDirectorT = (key: string, vars?: Record<string, string | number>) => string;

const DIRECT_SIGNAL_RATIONALE_KEY: Record<string, string> = {
  tier_s_master_anchor: 'imageStudio.workbench.director.rationale.tierSMasterAnchor',
  appearance_source_hash_drift: 'imageStudio.workbench.director.rationale.appearanceDrift',
  tier_s_portrait: 'imageStudio.workbench.director.rationale.tierSPortrait',
  active_evolution_stage: 'imageStudio.workbench.director.rationale.activeEvolutionStage',
  tier_a_portrait: 'imageStudio.workbench.director.rationale.tierAPortrait',
  tier_b_threshold_met: 'imageStudio.workbench.director.rationale.tierBThresholdMet',
  tier_b_below_threshold: 'imageStudio.workbench.director.rationale.tierBBelowThreshold',
  tier_c_zero_waste_skip: 'imageStudio.workbench.director.rationale.tierCSkip',
  masquerade_public_mask: 'imageStudio.workbench.director.rationale.masqueradePublicMask',
  masquerade_revealed_true_form: 'imageStudio.workbench.director.rationale.masqueradeTrueForm',
  new_volume_hub_location: 'imageStudio.workbench.director.rationale.newVolumeHubLocation',
  core_hub_location: 'imageStudio.workbench.director.rationale.coreHubLocation',
  one_off_location_skip: 'imageStudio.workbench.director.rationale.oneOffLocationSkip',
  cover_milestone_a_concept: 'imageStudio.workbench.director.rationale.coverMilestoneA',
  cover_milestone_b_launch_final: 'imageStudio.workbench.director.rationale.coverMilestoneB',
  volume_cover_relay: 'imageStudio.workbench.director.rationale.volumeCoverRelay',
};

const EVENT_CG_SIGNAL_TAG_KEY: Record<string, string> = {
  opening_hook_ch1_3: 'imageStudio.workbench.director.signalTag.opening_hook_ch1_3',
  emotional_reservoir_extreme:
    'imageStudio.workbench.director.signalTag.emotional_reservoir_extreme',
  emotional_reservoir_moderate:
    'imageStudio.workbench.director.signalTag.emotional_reservoir_moderate',
  story_unit_or_volume_climax:
    'imageStudio.workbench.director.signalTag.story_unit_or_volume_climax',
  major_twist_or_unmask: 'imageStudio.workbench.director.signalTag.major_twist_or_unmask',
  relationship_shift: 'imageStudio.workbench.director.signalTag.relationship_shift',
  visual_imagery_density: 'imageStudio.workbench.director.signalTag.visual_imagery_density',
  cast_faction_tension: 'imageStudio.workbench.director.signalTag.cast_faction_tension',
};

function resolveIfPresent(
  t: VisualDirectorT,
  key: string,
  vars?: Record<string, string | number>,
): string | null {
  const rendered = t(key, vars);
  return rendered !== key ? rendered : null;
}

/**
 * Localizes `VisualOpportunityCandidate` rationale across all 10 UI locales using its
 * structured `evidence.signalKey`, `assetClass`, `eventCgVariant`, `decision`, `characterTier`,
 * `coverSpec`, and dimensions. Falls back to `candidate.rationaleZh` only if no key resolves.
 */
export function formatVisualDirectorCandidateRationale(
  candidate: VisualOpportunityCandidate,
  t: VisualDirectorT,
): string {
  const dims = {
    width: candidate.recommendedWidth,
    height: candidate.recommendedHeight,
    score: candidate.score,
  };
  const evidence = Array.isArray(candidate.evidence) ? candidate.evidence : [];
  const primarySignal = evidence[0]?.signalKey;

  if (primarySignal === 'master_background_img2img_reuse') {
    const key = candidate.parentMasterBackgroundAssetId
      ? 'imageStudio.workbench.director.rationale.lightingReuseExisting'
      : 'imageStudio.workbench.director.rationale.lightingReuseAfterMaster';
    return resolveIfPresent(t, key, dims) ?? candidate.rationaleZh;
  }

  if (primarySignal && primarySignal in DIRECT_SIGNAL_RATIONALE_KEY) {
    const key = DIRECT_SIGNAL_RATIONALE_KEY[primarySignal]!;
    return resolveIfPresent(t, key, dims) ?? candidate.rationaleZh;
  }

  if (candidate.assetClass === 'event_cg') {
    const signalKeys = new Set(evidence.map((ev) => ev.signalKey));
    if (signalKeys.has('cadence_disabled')) {
      return (
        resolveIfPresent(
          t,
          'imageStudio.workbench.director.rationale.eventCgCadenceDisabled',
          dims,
        ) ?? candidate.rationaleZh
      );
    }
    if (signalKeys.has('volume_cg_cap_reached')) {
      return (
        resolveIfPresent(t, 'imageStudio.workbench.director.rationale.eventCgVolumeCap', dims) ??
        candidate.rationaleZh
      );
    }
    if (signalKeys.has('cadence_cooldown_window')) {
      return (
        resolveIfPresent(t, 'imageStudio.workbench.director.rationale.eventCgCooldown', dims) ??
        candidate.rationaleZh
      );
    }
    if (candidate.decision === 'propose') {
      const sep = resolveIfPresent(t, 'imageStudio.workbench.director.listSeparator') ?? ', ';
      const tags: string[] = [];
      for (const ev of evidence) {
        const tagKey = EVENT_CG_SIGNAL_TAG_KEY[ev.signalKey];
        if (!tagKey) continue;
        const label = resolveIfPresent(t, tagKey);
        if (label && !tags.includes(label)) {
          tags.push(label);
        }
        if (tags.length >= 3) break;
      }
      const isMono = candidate.eventCgVariant === 'mono_sketch_plate';
      if (tags.length > 0) {
        const key = isMono
          ? 'imageStudio.workbench.director.rationale.eventCgMonoWithSignals'
          : 'imageStudio.workbench.director.rationale.eventCgColorWithSignals';
        return (
          resolveIfPresent(t, key, { ...dims, signals: tags.join(sep) }) ?? candidate.rationaleZh
        );
      }
      const key = isMono
        ? 'imageStudio.workbench.director.rationale.eventCgMono'
        : 'imageStudio.workbench.director.rationale.eventCgColor';
      return resolveIfPresent(t, key, dims) ?? candidate.rationaleZh;
    }
    return (
      resolveIfPresent(t, 'imageStudio.workbench.director.rationale.eventCgLowScore', dims) ??
      candidate.rationaleZh
    );
  }

  switch (candidate.assetClass) {
    case 'character_sheet_multi_view':
      return (
        resolveIfPresent(t, 'imageStudio.workbench.director.rationale.tierSMasterAnchor', dims) ??
        candidate.rationaleZh
      );
    case 'character_portrait': {
      const key =
        candidate.decision === 'skip'
          ? 'imageStudio.workbench.director.rationale.tierCSkip'
          : candidate.decision === 'batch_queue'
            ? 'imageStudio.workbench.director.rationale.tierBThresholdMet'
            : candidate.decision === 'defer'
              ? 'imageStudio.workbench.director.rationale.tierBBelowThreshold'
              : candidate.characterTier === 'S'
                ? 'imageStudio.workbench.director.rationale.tierSPortrait'
                : 'imageStudio.workbench.director.rationale.tierAPortrait';
      return resolveIfPresent(t, key, dims) ?? candidate.rationaleZh;
    }
    case 'master_background': {
      const key =
        candidate.decision === 'skip'
          ? 'imageStudio.workbench.director.rationale.oneOffLocationSkip'
          : 'imageStudio.workbench.director.rationale.coreHubLocation';
      return resolveIfPresent(t, key, dims) ?? candidate.rationaleZh;
    }
    case 'lighting_variant': {
      const key = candidate.parentMasterBackgroundAssetId
        ? 'imageStudio.workbench.director.rationale.lightingReuseExisting'
        : 'imageStudio.workbench.director.rationale.lightingReuseAfterMaster';
      return resolveIfPresent(t, key, dims) ?? candidate.rationaleZh;
    }
    case 'book_cover': {
      const key =
        candidate.coverSpec?.milestone === 'milestone_b_launch_final'
          ? 'imageStudio.workbench.director.rationale.coverMilestoneB'
          : 'imageStudio.workbench.director.rationale.coverMilestoneA';
      return resolveIfPresent(t, key, dims) ?? candidate.rationaleZh;
    }
    case 'volume_cover':
      return (
        resolveIfPresent(t, 'imageStudio.workbench.director.rationale.volumeCoverRelay', dims) ??
        candidate.rationaleZh
      );
    default:
      return candidate.rationaleZh;
  }
}
