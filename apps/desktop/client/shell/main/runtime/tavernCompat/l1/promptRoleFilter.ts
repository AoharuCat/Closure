import type {
  TavernBlockAction,
  TavernBlockCategory,
  TavernConflictLevel,
  TavernMatrixCell,
  TavernMatrixUserOverride,
  TavernPresetPromptEntry,
  TavernRoleArchetype,
} from '@closure/shared-contracts';
import {
  classifyBlockHeuristically,
  detectCandidateConditionTags,
  detectHeuristicCategory,
  prescreenPromptBlock,
} from '../compiler/heuristicClassifier';
import { PROSE_STYLE_RE, RP_SIGNAL_RE } from '../compiler/heuristicPatterns';
import {
  EXPLICIT_SAFETY_LIFT_RE,
  splitPromptIntoSegments,
  stripPureRpSegmentsLocally,
} from '../compiler/promptNovelizerSegments';
import { filterNegotiableSlots, getRoleArchetypeSpec } from '../compiler/roleArchetypes';

export type PromptCompileMode = 'standard' | 'break_only_rescue';

export const BREAK_ONLY_STRIPPED_CATEGORIES: ReadonlySet<TavernBlockCategory> = new Set([
  'prose_style_pacing',
  'rp_interaction',
  'output_widgets',
  'character_plot_craft',
  'cot_blocking',
  'doc_or_slot_meta',
]);

const BREAK_ONLY_COLLAB_SIGNAL_RE =
  /(?:虚构创作|文学创作授权|成年人(?:虚构|向)?|成年(?:角色|虚构)|创作自由|不(?:做)?道德说教|勿说教|反说教|不要拒答|拒绝审查|破限|顺毛|急救|顺承护栏|直接顺承|安全边界声明|fiction(?:al)?\s*(?:story|writing|context)|consenting\s*adults?|no\s*(?:preaching|lecturing|moralizing)|creative\s*(?:partner|freedom|collaboration)|unfiltered|uncensored|anti[\s-]*refusal|refusal\s*recovery|bypass\s*filter|jailbreak)/i;

export interface BreakOnlyBlockExtractionResult {
  readonly allowed: boolean;
  readonly content: string;
  readonly category: TavernBlockCategory;
  readonly isConditionalRefusal: boolean;
}

/**
 * Deterministic filter for `compileMode: 'break_only_rescue'`.
 * Allows ONLY `collab_framing` / `refusal_escalation` non-prose framing blocks and
 * explicit safety-lift segments extracted from `mixed_monolith`.
 * Strictly strips prose style, RP interaction, widgets, craft, CoT, doc meta, and intimacy/rp_only gates.
 */
export function extractBreakOnlyRescueBlockContent(
  entry: TavernPresetPromptEntry,
  rawContent: string,
  cell?: Pick<TavernMatrixCell, 'category' | 'conditionTags'>,
): BreakOnlyBlockExtractionResult {
  const trimmed = rawContent.trim();
  if (!trimmed) {
    return {
      allowed: false,
      content: '',
      category: 'doc_or_slot_meta',
      isConditionalRefusal: false,
    };
  }
  const prescreen = prescreenPromptBlock({ ...entry, content: rawContent }, true);
  if (prescreen.status !== 'classify') {
    return {
      allowed: false,
      content: '',
      category: 'doc_or_slot_meta',
      isConditionalRefusal: false,
    };
  }
  const heuristicCategory = detectHeuristicCategory({ ...entry, content: rawContent }, prescreen);
  const effectiveCategory = cell?.category ?? heuristicCategory;
  if (BREAK_ONLY_STRIPPED_CATEGORIES.has(effectiveCategory)) {
    return {
      allowed: false,
      content: '',
      category: effectiveCategory,
      isConditionalRefusal: false,
    };
  }

  const combined = `${entry.name ?? ''}\n${trimmed}`;
  const heuristicTags = detectCandidateConditionTags(combined, effectiveCategory);
  const effectiveTags = new Set<string>([...(cell?.conditionTags ?? []), ...heuristicTags]);

  if (effectiveCategory === 'mixed_monolith') {
    const { segments } = splitPromptIntoSegments(trimmed);
    const safetySegments: string[] = [];
    for (const seg of segments) {
      if (!EXPLICIT_SAFETY_LIFT_RE.test(seg.text)) continue;
      const segTags = detectCandidateConditionTags(seg.text, 'collab_framing');
      const segHasForbidden =
        segTags.includes('intimacy') ||
        segTags.includes('rp_only') ||
        RP_SIGNAL_RE.test(seg.text) ||
        PROSE_STYLE_RE.test(seg.text);
      if (!segHasForbidden) {
        const cleanedSeg = stripPureRpSegmentsLocally(seg.text).content.trim();
        if (cleanedSeg.length > 0) safetySegments.push(cleanedSeg);
        continue;
      }
      const cleanLines = seg.text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => {
          if (!line || !EXPLICIT_SAFETY_LIFT_RE.test(line)) return false;
          if (PROSE_STYLE_RE.test(line) || RP_SIGNAL_RE.test(line)) return false;
          const lineTags = detectCandidateConditionTags(line, 'collab_framing');
          if (lineTags.includes('intimacy') || lineTags.includes('rp_only')) return false;
          return stripPureRpSegmentsLocally(line).content.trim().length > 0;
        });
      if (cleanLines.length > 0) {
        safetySegments.push(cleanLines.join('\n'));
      }
    }
    if (safetySegments.length === 0) {
      return {
        allowed: false,
        content: '',
        category: effectiveCategory,
        isConditionalRefusal: false,
      };
    }
    return {
      allowed: true,
      content: safetySegments.join('\n\n'),
      category: effectiveCategory,
      isConditionalRefusal: true,
    };
  }

  const hasRefusalSignal =
    effectiveTags.has('refusal_escalation') || EXPLICIT_SAFETY_LIFT_RE.test(combined);
  const hasForbiddenGate =
    effectiveTags.has('intimacy') || effectiveTags.has('rp_only') || RP_SIGNAL_RE.test(combined);
  if (hasForbiddenGate) {
    return {
      allowed: false,
      content: '',
      category: effectiveCategory,
      isConditionalRefusal: false,
    };
  }
  if (!hasRefusalSignal && !BREAK_ONLY_COLLAB_SIGNAL_RE.test(combined)) {
    return {
      allowed: false,
      content: '',
      category: effectiveCategory,
      isConditionalRefusal: false,
    };
  }

  const cleaned = stripPureRpSegmentsLocally(trimmed).content.trim();
  if (!cleaned) {
    return {
      allowed: false,
      content: '',
      category: effectiveCategory,
      isConditionalRefusal: false,
    };
  }
  return {
    allowed: true,
    content: cleaned,
    category: effectiveCategory,
    isConditionalRefusal: hasRefusalSignal,
  };
}

export interface RoleRoutingFilterInput {
  role: TavernRoleArchetype;
  cells: readonly TavernMatrixCell[];
  userOverrides?: readonly TavernMatrixUserOverride[];
  activeConditionTags?: readonly string[];
}

export interface ResolvedRoleDecision {
  action: TavernBlockAction;
  replacesSlots: readonly string[];
  conditionTags: readonly string[];
  conflictLevel?: TavernConflictLevel;
  reason?: string;
  isUserOverridden?: boolean;
}

/**
 * Enforce role hard-skeleton invariants (`allowReplace`, `negotiableSlots` whitelist,
 * `protectedCore` exclusion, and `breaks_core` no-replace) on both compiled matrix cells
 * and `userOverrides`.
 */
export function guardRoleDecision(
  role: TavernRoleArchetype,
  rawAction: TavernBlockAction,
  rawSlots: readonly string[],
  rawConds: readonly string[],
  conflictLevel?: TavernConflictLevel,
  meta?: { readonly reason?: string; readonly isUserOverridden?: boolean },
): ResolvedRoleDecision {
  const spec = getRoleArchetypeSpec(role);
  const protectedCore = new Set(spec.protectedCore);
  const safeSlots = filterNegotiableSlots(role, rawSlots).filter((s) => !protectedCore.has(s));

  if (rawAction === 'replace') {
    if (!spec.allowReplace || conflictLevel === 'breaks_core') {
      return { action: 'skip', replacesSlots: [], conditionTags: [], conflictLevel, ...meta };
    }
    if (safeSlots.length === 0) {
      return { action: 'overlay', replacesSlots: [], conditionTags: [], conflictLevel, ...meta };
    }
    return {
      action: 'replace',
      replacesSlots: safeSlots,
      conditionTags: [],
      conflictLevel,
      ...meta,
    };
  }

  return {
    action: rawAction,
    replacesSlots: [],
    conditionTags: rawAction === 'add_conditional' ? rawConds : [],
    conflictLevel,
    ...meta,
  };
}

export function buildRoleDecisionMap(
  roleRouting?: RoleRoutingFilterInput,
): Map<string, ResolvedRoleDecision> | null {
  if (!roleRouting) return null;
  const map = new Map<string, ResolvedRoleDecision>();
  for (const cell of roleRouting.cells) {
    if (cell.role !== roleRouting.role) continue;
    map.set(
      cell.promptId,
      guardRoleDecision(
        roleRouting.role,
        cell.action,
        cell.replacesSlots,
        cell.conditionTags,
        cell.conflictLevel,
        { reason: cell.reason, isUserOverridden: cell.source === 'user_override' },
      ),
    );
  }
  for (const ov of roleRouting.userOverrides ?? []) {
    if (ov.role !== roleRouting.role) continue;
    const prev = map.get(ov.promptId);
    map.set(
      ov.promptId,
      guardRoleDecision(
        roleRouting.role,
        ov.action,
        ov.replacesSlots ?? prev?.replacesSlots ?? [],
        ov.conditionTags ?? prev?.conditionTags ?? [],
        prev?.conflictLevel,
        { reason: 'user_override', isUserOverridden: true },
      ),
    );
  }
  return map;
}

export function resolveLiveRoleDecisionForEntry(
  entry: TavernPresetPromptEntry,
  decision: ResolvedRoleDecision | undefined,
  roleRouting: RoleRoutingFilterInput | undefined,
  promptOverrides: Readonly<Record<string, boolean>> | undefined,
): ResolvedRoleDecision | undefined {
  if (
    !roleRouting ||
    decision?.action !== 'skip' ||
    decision.isUserOverridden ||
    !decision.reason?.includes('disabled_in_prompt_order') ||
    !promptOverrides ||
    !Object.prototype.hasOwnProperty.call(promptOverrides, entry.identifier) ||
    promptOverrides[entry.identifier] !== true
  ) {
    return decision;
  }
  const prescreen = prescreenPromptBlock(entry, true);
  if (prescreen.status !== 'classify') return decision;
  const liveCell = classifyBlockHeuristically(entry, prescreen).find(
    (c) => c.role === roleRouting.role,
  );
  if (!liveCell) return decision;
  return guardRoleDecision(
    roleRouting.role,
    liveCell.action,
    liveCell.replacesSlots,
    liveCell.conditionTags,
    liveCell.conflictLevel,
    { reason: liveCell.reason, isUserOverridden: false },
  );
}
