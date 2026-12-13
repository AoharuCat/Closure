import type {
  TavernBlockAction,
  TavernConflictLevel,
  TavernMatrixCell,
  TavernMatrixUserOverride,
  TavernPresetPromptEntry,
  TavernRoleArchetype,
} from '@closure/shared-contracts';
import { classifyBlockHeuristically, prescreenPromptBlock } from '../compiler/heuristicClassifier';
import { filterNegotiableSlots, getRoleArchetypeSpec } from '../compiler/roleArchetypes';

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
