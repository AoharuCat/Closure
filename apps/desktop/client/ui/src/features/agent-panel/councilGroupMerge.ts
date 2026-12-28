import type { ChildGroupModel, TurnBlock, TurnStep } from './messageGrouping';

export function isCouncilMemberRole(role: string): boolean {
  return role === 'council-member-agent' || role.startsWith('council-member-agent·');
}

function childSessionIdOf(group: ChildGroupModel): string | undefined {
  const id = group.messages[0]?.childSource?.childSessionId;
  return typeof id === 'string' && id.trim().length > 0 ? id : undefined;
}

function appendUniqueMessages(target: ChildGroupModel, incoming: ChildGroupModel): void {
  const seen = new Set(target.messages.map((m) => m.id));
  for (const msg of incoming.messages) {
    if (!seen.has(msg.id)) {
      seen.add(msg.id);
      target.messages.push(msg);
    }
  }
}

/**
 * Merges interleaved council-member child groups sharing the same `childSessionId`
 * into a single stable card at the position of first appearance.
 */
export function mergeCouncilChildGroups(groups: readonly ChildGroupModel[]): ChildGroupModel[] {
  if (groups.length <= 1) return groups as ChildGroupModel[];
  const merged: ChildGroupModel[] = [];
  const byCouncilSession = new Map<string, ChildGroupModel>();
  let changed = false;

  for (const group of groups) {
    const sid = isCouncilMemberRole(group.role) ? childSessionIdOf(group) : undefined;
    if (!sid) {
      merged.push(group);
      continue;
    }
    const existing = byCouncilSession.get(sid);
    if (!existing) {
      const clone: ChildGroupModel = { ...group, messages: [...group.messages] };
      byCouncilSession.set(sid, clone);
      merged.push(clone);
      continue;
    }
    appendUniqueMessages(existing, group);
    changed = true;
  }

  return changed ? merged : (groups as ChildGroupModel[]);
}

/**
 * Merges interleaved council-member child groups across multiple `children` steps
 * within the same assistant turn, keeping each seat as one stable card.
 */
export function mergeCouncilTurnSteps(steps: readonly TurnStep[]): TurnStep[] {
  if (steps.length === 0) return steps as TurnStep[];
  const byCouncilSession = new Map<string, ChildGroupModel>();
  const nextSteps: TurnStep[] = [];
  let changed = false;

  for (const step of steps) {
    if (step.type !== 'children') {
      nextSteps.push(step);
      continue;
    }
    const keptGroups: ChildGroupModel[] = [];
    let stepReplaced = false;
    for (const group of step.groups) {
      const sid = isCouncilMemberRole(group.role) ? childSessionIdOf(group) : undefined;
      if (!sid) {
        keptGroups.push(group);
        continue;
      }
      const existing = byCouncilSession.get(sid);
      if (!existing) {
        const clone: ChildGroupModel = { ...group, messages: [...group.messages] };
        byCouncilSession.set(sid, clone);
        keptGroups.push(clone);
        stepReplaced = true;
        continue;
      }
      appendUniqueMessages(existing, group);
      stepReplaced = true;
      changed = true;
    }
    if (keptGroups.length === 0) {
      changed = true;
      continue;
    }
    if (keptGroups.length !== step.groups.length) changed = true;
    nextSteps.push(stepReplaced ? { ...step, groups: keptGroups } : step);
  }

  return changed ? nextSteps : (steps as TurnStep[]);
}

export function mergeCouncilTurnBlocks(blocks: TurnBlock[]): TurnBlock[] {
  let changed = false;
  const next = blocks.map((block) => {
    if (block.type !== 'turn') return block;
    const steps = mergeCouncilTurnSteps(block.steps);
    if (steps === block.steps) return block;
    changed = true;
    return { ...block, steps };
  });
  return changed ? next : blocks;
}
