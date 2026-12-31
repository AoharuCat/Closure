import type { RuntimeIncidentCardPayload } from '@closure/shared-contracts';
import { sameProjectPath } from './projectRunBusy';

export const isChatD = (c: RuntimeIncidentCardPayload): boolean =>
  c.tier === 'D' && (c.subsystem === 'provider' || c.subsystem === 'dialogue');

export function mergeChatDCard(
  prev: RuntimeIncidentCardPayload,
  next: RuntimeIncidentCardPayload,
): RuntimeIncidentCardPayload {
  if (prev.incidentId === next.incidentId || !isChatD(prev) || !isChatD(next)) return next;
  const keepNext = next.summary.trim().length >= prev.summary.trim().length;
  const acts: RuntimeIncidentCardPayload['actions'] = Array.from(
    new Set([...next.actions, ...prev.actions].filter((a) => a !== 'dismiss')),
  );
  if (next.actions.includes('dismiss') || prev.actions.includes('dismiss')) acts.push('dismiss');
  return {
    ...prev,
    ...next,
    sessionId: next.sessionId ?? prev.sessionId,
    projectPath: next.projectPath ?? prev.projectPath,
    summary: keepNext ? next.summary : prev.summary,
    occurrences: Math.max(next.occurrences, prev.occurrences),
    actions: acts,
  };
}

export interface SessionChatIncidentMatchOptions {
  /** Whether sessionless cards matching project scope (or global unscoped cards) are matched. Defaults to true. */
  readonly includeUnscoped?: boolean;
}

/** True when an incident card belongs to the main chat stream (dialogue/provider) for the given session/project scope. */
export function isSessionChatIncidentCard(
  card: RuntimeIncidentCardPayload,
  sessionId: string | null | undefined,
  projectPath: string | null | undefined,
  options?: SessionChatIncidentMatchOptions,
): boolean {
  if (card.subsystem !== 'dialogue' && card.subsystem !== 'provider') return false;
  if (card.projectPath && (!projectPath || !sameProjectPath(card.projectPath, projectPath))) {
    return false;
  }
  if (card.sessionId) {
    return Boolean(sessionId && card.sessionId === sessionId);
  }
  return options?.includeUnscoped !== false;
}

/** Remove dialogue/provider incident cards scoped to the given session/project while preserving other sessions and background subsystems. */
export function omitSessionChatIncidentCards(
  cards: RuntimeIncidentCardPayload[] | undefined,
  sessionId: string | null | undefined,
  projectPath: string | null | undefined,
  options?: SessionChatIncidentMatchOptions,
): RuntimeIncidentCardPayload[] | undefined {
  if (!Array.isArray(cards) || cards.length === 0) return cards;
  const next = cards.filter(
    (card) => !isSessionChatIncidentCard(card, sessionId, projectPath, options),
  );
  return next.length === cards.length ? cards : next;
}
