import {
  TAVERN_ROLE_ARCHETYPES,
  type TavernBlockAction,
  type TavernBlockCategory,
  type TavernConflictLevel,
  type TavernMatrixCell,
  type TavernPresetPromptEntry,
  type TavernRoleArchetype,
} from '@closure/shared-contracts';
import {
  BUILTIN_ST_MARKERS,
  MONOLITH_CHAR_THRESHOLD,
  type Stage0PrescreenResult,
  type Stage0Status,
  computePromptContentHash,
  detectCandidateConditionTags,
  detectCandidateProseSlots,
  detectHeuristicCategory,
  prescreenPromptBlock,
} from './heuristicPatterns';
import { filterNegotiableSlots, getRoleArchetypeSpec } from './roleArchetypes';

export {
  BUILTIN_ST_MARKERS,
  MONOLITH_CHAR_THRESHOLD,
  computePromptContentHash,
  detectCandidateConditionTags,
  detectCandidateProseSlots,
  detectHeuristicCategory,
  prescreenPromptBlock,
  type Stage0PrescreenResult,
  type Stage0Status,
};

function buildRoleCellForCategory(
  role: TavernRoleArchetype,
  promptId: string,
  category: TavernBlockCategory,
  proseSlots: readonly string[],
  conditionTags: readonly string[],
  contentHash: string,
): TavernMatrixCell {
  let action: TavernBlockAction = 'skip';
  let conflictLevel: TavernConflictLevel = 'none';
  let replacesSlots: string[] = [];
  let cellTags: string[] = [];
  let reason = `heuristic:${category}`;

  switch (category) {
    case 'doc_or_slot_meta': {
      action = 'skip';
      conflictLevel = 'none';
      reason = 'heuristic:non_functional_meta_skipped';
      break;
    }
    case 'output_widgets': {
      if (role === 'prose_writer') {
        action = 'overlay';
        conflictLevel = 'low';
        reason = 'heuristic:widgets_isolated_to_prose_writer_stripper';
      } else {
        action = 'skip';
        conflictLevel = 'high';
        reason = 'heuristic:widgets_skipped_for_non_writer_roles';
      }
      break;
    }
    case 'rp_interaction': {
      if (role === 'prose_writer') {
        action = 'add_conditional';
        conflictLevel = 'medium';
        cellTags = conditionTags.length > 0 ? [...conditionTags] : ['rp_only'];
        reason = 'heuristic:rp_rules_gated_by_rp_only';
      } else {
        action = 'skip';
        conflictLevel = 'high';
        reason = 'heuristic:rp_rules_skipped_outside_prose';
      }
      break;
    }
    case 'cot_blocking': {
      if (role === 'prose_writer') {
        action = 'replace';
        conflictLevel = 'medium';
        replacesSlots = ['cot_blocking'];
        reason = 'heuristic:prose_writer_replaces_cot_blocking';
      } else {
        action = 'skip';
        conflictLevel = 'high';
        reason = 'heuristic:cot_blocking_skipped_for_protocol_roles';
      }
      break;
    }
    case 'prose_style_pacing': {
      if (role === 'prose_writer') {
        const isConditionalIntimacy =
          conditionTags.includes('intimacy') && proseSlots.every((s) => s === 'intimacy_subpack');
        if (isConditionalIntimacy) {
          action = 'add_conditional';
          conflictLevel = 'medium';
          cellTags = ['intimacy'];
          reason = 'heuristic:intimacy_style_gated_by_scene';
        } else {
          action = proseSlots.length > 0 ? 'replace' : 'overlay';
          conflictLevel = proseSlots.length > 0 ? 'medium' : 'low';
          replacesSlots = filterNegotiableSlots('prose_writer', proseSlots);
          reason =
            replacesSlots.length > 0
              ? `heuristic:prose_style_replaces_${replacesSlots.join(',')}`
              : 'heuristic:prose_style_overlay';
        }
      } else {
        action = 'skip';
        conflictLevel = 'medium';
        reason = 'heuristic:prose_style_isolated_to_prose_writer';
      }
      break;
    }
    case 'character_plot_craft': {
      if (role === 'prose_writer') {
        action = 'overlay';
        conflictLevel = 'low';
        reason = 'heuristic:craft_overlay_for_prose';
      } else if (role === 'leader' || role === 'planner_director' || role === 'deep_researcher') {
        action = 'overlay';
        conflictLevel = 'low';
        reason = 'heuristic:high_value_craft_shared_as_overlay';
      } else {
        action = 'skip';
        conflictLevel = 'low';
        reason = 'heuristic:craft_skipped_for_strict_schema_role';
      }
      break;
    }
    case 'collab_framing': {
      const hasRefusalOrAdult =
        conditionTags.includes('refusal_escalation') ||
        conditionTags.includes('intimacy') ||
        conditionTags.includes('dark_conflict');
      if (role === 'prose_writer') {
        if (conditionTags.includes('refusal_escalation')) {
          action = 'add_conditional';
          conflictLevel = 'low';
          cellTags = ['refusal_escalation'];
          reason = 'heuristic:refusal_framing_gated_for_escalation';
        } else {
          action = 'overlay';
          conflictLevel = 'none';
          reason = 'heuristic:collab_framing_overlay';
        }
      } else if (role === 'leader' || role === 'planner_director' || role === 'deep_researcher') {
        action = hasRefusalOrAdult ? 'add_conditional' : 'overlay';
        conflictLevel = 'none';
        cellTags = hasRefusalOrAdult ? [...conditionTags] : [];
        reason = 'heuristic:collab_framing_for_reasoning_role';
      } else if (role === 'writer_research' || role === 'structured_extractor') {
        if (hasRefusalOrAdult) {
          action = 'add_conditional';
          conflictLevel = 'low';
          cellTags = conditionTags.filter(
            (t) => t === 'intimacy' || t === 'dark_conflict' || t === 'refusal_escalation',
          );
          if (cellTags.length === 0) cellTags = ['refusal_escalation'];
          reason = 'heuristic:thin_adult_baseline_conditional';
        } else {
          action = 'skip';
          conflictLevel = 'low';
          reason = 'heuristic:collab_skipped_for_strict_role';
        }
      } else {
        action = 'skip';
        conflictLevel = 'low';
        reason = 'heuristic:collab_skipped_for_auditor';
      }
      break;
    }
    case 'mixed_monolith': {
      if (role === 'prose_writer') {
        const clamped = filterNegotiableSlots('prose_writer', proseSlots);
        action = clamped.length > 0 ? 'replace' : 'overlay';
        conflictLevel = 'high';
        replacesSlots = clamped;
        reason = 'heuristic:monolith_applied_to_prose_writer_only';
      } else {
        action = 'skip';
        conflictLevel = 'high';
        reason = 'heuristic:monolith_skipped_for_non_writer_roles';
      }
      break;
    }
  }

  const spec = getRoleArchetypeSpec(role);
  if (!spec.allowReplace && action === 'replace') {
    action = 'skip';
    replacesSlots = [];
  }
  replacesSlots = action === 'replace' ? filterNegotiableSlots(role, replacesSlots) : [];
  if (action === 'replace' && replacesSlots.length === 0) {
    action = 'overlay';
  }
  if (action !== 'add_conditional') {
    cellTags = [];
  }

  return {
    role,
    promptId,
    category,
    action,
    conflictLevel,
    replacesSlots,
    conditionTags: cellTags,
    source: 'heuristic',
    reason,
    promptContentHash: contentHash,
  };
}

/**
 * 0-LLM deterministic fallback classifier producing all 7 role matrix cells for a single prompt block.
 */
export function classifyBlockHeuristically(
  entry: TavernPresetPromptEntry,
  prescreen: Stage0PrescreenResult,
): TavernMatrixCell[] {
  const category = detectHeuristicCategory(entry, prescreen);
  const combined = `${entry.name ?? ''}\n${entry.content ?? ''}`;
  const proseSlots = detectCandidateProseSlots(combined);
  const conditionTags = detectCandidateConditionTags(combined, category);

  return TAVERN_ROLE_ARCHETYPES.map((role) =>
    buildRoleCellForCategory(
      role,
      entry.identifier,
      category,
      proseSlots,
      conditionTags,
      prescreen.contentHash,
    ),
  );
}
