import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { AgentMessage } from '../../shared/api/agent';
import type { ModelSelectionNotice } from '../../shared/store/agentEvents';
import { useAppStore } from '../../shared/store/appStore';
import { parseChildTag, parseCouncilMemberRole } from './toolMeta';

export interface CouncilMemberState {
  key: string;
  memberId?: string;
  planEntryId?: string;
  childSessionId?: string;
  role?: string;
  perspective?: string;
  modelId?: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'aborted' | 'unknown';
  reason?: string;
  noticeId?: string;
}

const EMPTY_NOTICES: ModelSelectionNotice[] = [];
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

function toolInput(call: unknown): Record<string, unknown> | undefined {
  const value = record(call);
  const input = value?.input ?? value?.arguments;
  if (typeof input !== 'string') return record(input);
  try {
    return record(JSON.parse(input));
  } catch {
    return undefined;
  } // Malformed historical tool arguments cannot establish a presentation identity.
}

function planEntry(value: unknown): string | undefined {
  const plan = record(value);
  return text(record(plan?.ref)?.entryId) ?? text(plan?.entryId);
}

function applyTerminal(state: CouncilMemberState, metadata: Record<string, unknown>): void {
  const terminal = record(metadata.terminal);
  if (!terminal) {
    if (metadata.ok === false) state.status = metadata.reason === 'aborted' ? 'aborted' : 'failed';
    state.reason = text(metadata.error) ?? text(metadata.reason);
    return;
  }
  const content = text(terminal.content)?.trim();
  state.reason = text(terminal.error) ?? text(terminal.reason);
  if (terminal.status === 'aborted') state.status = 'aborted';
  else if (terminal.status === 'completed') {
    state.status = content ? 'completed' : 'failed';
    if (!content) state.reason ??= 'empty-output';
  } else if (
    terminal.status === 'error' ||
    terminal.status === 'failed' ||
    terminal.status === 'stopped'
  ) {
    state.status = content ? 'partial' : 'failed';
  }
}

/** Derive display outcomes from committed parent results and child identities, without another lifecycle store. */
export function deriveCouncilMemberStates(
  messages: readonly AgentMessage[],
  notices: readonly ModelSelectionNotice[] = EMPTY_NOTICES,
  running = false,
): CouncilMemberState[] {
  let latestPlan: Record<string, unknown> | undefined;
  let latestEntry: string | undefined;
  let latestStart = 0;
  const calls = new Map<string, Record<string, unknown>>();
  for (const [index, message] of messages.entries()) {
    for (const call of message.toolCalls ?? []) {
      const input = toolInput(call);
      if (input) calls.set(call.id, input);
      const entry = planEntry(input?.plan);
      if (call.name === 'dispatch_council_member' && entry && entry !== latestEntry) {
        latestEntry = entry;
        latestStart = index;
      }
    }
    for (const result of message.toolResults ?? []) {
      if ((result.toolName ?? result.toolId) !== 'workbench_plan_discussion') continue;
      const plan = record(record(result.metadata)?.plan);
      if (plan && planEntry(plan)) {
        latestPlan = plan;
        latestEntry = planEntry(plan);
        latestStart = index;
      }
    }
  }

  const states = new Map<string, CouncilMemberState>();
  const settledByToolResult = new Set<string>();
  if (latestPlan && planEntry(latestPlan) === latestEntry && Array.isArray(latestPlan.members)) {
    for (const value of latestPlan.members) {
      const member = record(value);
      const memberId = text(member?.id);
      if (!memberId) continue;
      const key = `${latestEntry}:${memberId}`;
      states.set(key, {
        key,
        planEntryId: latestEntry,
        memberId,
        perspective: text(member?.perspective),
        modelId: text(record(member?.modelRef)?.modelId),
        status: running ? 'queued' : 'unknown',
      });
    }
  }

  const forChild = (id: string | undefined) =>
    id ? [...states.values()].find((state) => state.childSessionId === id) : undefined;
  const forRole = (role: string) => {
    const parsed = parseCouncilMemberRole(role);
    if (!parsed) return undefined;
    const matches = [...states.values()].filter(
      (state) =>
        state.role === role ||
        (!state.role &&
          parsed.modelId === state.modelId &&
          parsed.perspective === state.perspective),
    );
    return matches.length === 1 ? matches[0] : undefined;
  };

  const isActiveStatus = (status: CouncilMemberState['status']) =>
    status === 'queued' || status === 'unknown' || status === 'running';
  let fallbackRound = 0;
  let lastWasCouncilMsg = false;
  for (const message of messages.slice(latestStart)) {
    const role = message.childSource?.role ?? parseChildTag(message.content)?.role;
    const parsed = role ? parseCouncilMemberRole(role) : null;
    if (role && parsed) {
      lastWasCouncilMsg = true;
      const childId = message.childSource?.childSessionId;
      const roleState = forRole(role);
      const canJoinPlanSeat =
        latestEntry !== undefined &&
        roleState?.planEntryId === latestEntry &&
        roleState.childSessionId === undefined;
      let state = childId
        ? (forChild(childId) ?? (canJoinPlanSeat ? roleState : undefined))
        : canJoinPlanSeat
          ? roleState
          : undefined;
      if (!state && !latestEntry) {
        if (childId) {
          const key = `child:${childId}`;
          state = states.get(key) ?? { key, status: 'unknown' };
          states.set(key, state);
        } else {
          const roundKey = `role:${fallbackRound}:${role}`;
          const existing = states.get(roundKey);
          if (existing && !existing.childSessionId && isActiveStatus(existing.status)) {
            state = existing;
          } else {
            const key = existing ? `role:${++fallbackRound}:${role}` : roundKey;
            state = { key, status: 'unknown' };
            states.set(key, state);
          }
        }
      }
      if (state) {
        state.childSessionId ??= childId;
        state.role = role;
        state.modelId ??= parsed.modelId ?? message.generatedBy?.modelId;
        state.perspective ??= parsed.perspective;
        if (
          isActiveStatus(state.status) &&
          (message.streaming ||
            (running &&
              notices.some(
                (notice) =>
                  notice.childSessionId === childId &&
                  childId !== undefined &&
                  notice.terminalStatus === undefined,
              )))
        )
          state.status = 'running';
      }
    } else if (lastWasCouncilMsg && (message.role === 'user' || message.role === 'assistant')) {
      fallbackRound += 1;
      lastWasCouncilMsg = false;
    }

    for (const result of message.toolResults ?? []) {
      if ((result.toolName ?? result.toolId) !== 'dispatch_council_member') continue;
      const metadata = record(result.metadata);
      if (!metadata) continue;
      const input = result.toolCallId ? calls.get(result.toolCallId) : undefined;
      const entry = planEntry(metadata.plan) ?? planEntry(input?.plan);
      if (latestEntry && entry && entry !== latestEntry) continue;
      const memberId = text(metadata.memberId) ?? text(input?.memberId);
      const childId = text(metadata.childSessionId);
      const key =
        entry && memberId ? `${entry}:${memberId}` : childId ? `child:${childId}` : memberId;
      if (!key) continue;
      const childState = forChild(childId);
      const state: CouncilMemberState = states.get(key) ?? childState ?? { key, status: 'unknown' };
      if (childState && childState.key !== key) states.delete(childState.key);
      Object.assign(state, {
        key,
        memberId,
        planEntryId: entry,
        childSessionId: childId ?? state.childSessionId,
        perspective: text(metadata.perspective) ?? state.perspective,
        modelId: text(record(metadata.resolvedModelRef)?.modelId) ?? state.modelId,
      });
      applyTerminal(state, metadata);
      if (record(metadata.terminal) || metadata.ok === false) settledByToolResult.add(key);
      states.set(key, state);
    }
  }

  for (const notice of notices) {
    const role = notice.scopeLabel;
    if (!role || !parseCouncilMemberRole(role)) continue;
    const roleState = forRole(role);
    const canJoinPlanSeat =
      latestEntry !== undefined &&
      roleState?.planEntryId === latestEntry &&
      !roleState.childSessionId;
    const unattachedMatches = !notice.childSessionId
      ? [...states.values()].filter(
          (candidate) =>
            candidate.role === role &&
            !candidate.childSessionId &&
            (!candidate.noticeId || candidate.noticeId === notice.id),
        )
      : [];
    let state = notice.childSessionId
      ? (forChild(notice.childSessionId) ?? (canJoinPlanSeat ? roleState : undefined))
      : unattachedMatches.length === 1
        ? unattachedMatches[0]
        : roleState &&
            !roleState.childSessionId &&
            (!roleState.noticeId || roleState.noticeId === notice.id)
          ? roleState
          : undefined;
    if (!state && latestEntry) continue; // A prior round's notice cannot create a seat in the current plan.
    if (!state) {
      const parsed = parseCouncilMemberRole(role)!;
      const key = notice.childSessionId ? `child:${notice.childSessionId}` : `notice:${notice.id}`;
      state = {
        key,
        role,
        modelId: notice.modelId,
        perspective: parsed.perspective,
        status: running ? 'queued' : 'unknown',
      };
      states.set(key, state);
    }
    state.noticeId = notice.id;
    state.childSessionId ??= notice.childSessionId;
    state.role ??= role;
    if (
      notice.terminalStatus !== undefined &&
      !settledByToolResult.has(state.key) &&
      ['queued', 'unknown', 'running'].includes(state.status)
    ) {
      state.status =
        notice.terminalStatus === 'completed'
          ? 'completed'
          : notice.terminalStatus === 'aborted'
            ? 'aborted'
            : 'failed';
      if (notice.terminalError) state.reason ??= notice.terminalError;
    }
  }
  return [...states.values()];
}

export function findCouncilMemberState(
  states: readonly CouncilMemberState[],
  match: { childSessionId?: string; role?: string; noticeId?: string },
): CouncilMemberState | undefined {
  if (match.childSessionId)
    return states.find((state) => state.childSessionId === match.childSessionId);
  if (match.noticeId) return states.find((state) => state.noticeId === match.noticeId);
  if (!match.role) return undefined;
  const matches = states.filter((state) => state.role === match.role);
  return matches.length === 1 ? matches[0] : undefined;
}

export function useCouncilMemberStates(): CouncilMemberState[] {
  const { messages, notices, running } = useAppStore(
    useShallow((state) => ({
      messages: state.agentMessages,
      notices: state.agentSessionId
        ? (state.modelSelectionNotices?.[state.agentSessionId] ?? EMPTY_NOTICES)
        : EMPTY_NOTICES,
      running: state.activeSessionRunning,
    })),
  );
  return useMemo(
    () => deriveCouncilMemberStates(messages, notices, running),
    [messages, notices, running],
  );
}
