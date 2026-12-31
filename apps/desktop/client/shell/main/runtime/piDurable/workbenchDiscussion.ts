import type { WorkbenchDiscussionRef } from '@closure/shared-contracts';
import {
  isAdultScopedSessionMeta,
  resolveSessionTrackScope,
  sanitizeValueForFactsOnlyCanon,
} from '../../ipc/dualTrackShellHelpers';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

function isAuthorityRowAdult(
  tx: BetterSqliteTransactionContext,
  scope: 'conversation' | 'session',
  scopeId: string,
): boolean {
  try {
    const row = tx.getSync<{ track_scope?: string | null }>(
      'SELECT track_scope FROM closure_pi_authority WHERE scope=? AND scope_id=? LIMIT 1',
      scope,
      scopeId,
    );
    return row?.track_scope === 'adult';
  } catch {
    return false;
  }
}

function isConversationAdultRestricted(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  conversationId: string,
  mappings: ReadonlyArray<{ business_id?: string | null; parent_business_id?: string | null }>,
): boolean {
  if (isAuthorityRowAdult(tx, 'conversation', conversationId)) return true;
  const candidateSessionIds = new Set<string>();
  for (const m of mappings) {
    if (typeof m.business_id === 'string' && m.business_id.trim()) {
      candidateSessionIds.add(m.business_id.trim());
    }
    if (typeof m.parent_business_id === 'string' && m.parent_business_id.trim()) {
      candidateSessionIds.add(m.parent_business_id.trim());
    }
  }
  for (const sid of candidateSessionIds) {
    if (isAuthorityRowAdult(tx, 'session', sid)) return true;
    const info = resolveSessionTrackScope(projectPath, sid);
    if (info.trackScope === 'adult' || isAdultScopedSessionMeta(projectPath, info)) return true;
  }
  return false;
}

export function sanitizeWorkbenchDiscussionRecord(record: string, allowAdult: boolean): string {
  if (allowAdult || !record) return record;
  try {
    const parsed: unknown = JSON.parse(record);
    return JSON.stringify(sanitizeValueForFactsOnlyCanon(parsed));
  } catch {
    return sanitizeValueForFactsOnlyCanon(record);
  }
}

/** Exact raw native evidence; a presentation reference never imports another project's or adult track's entries. */
export function readWorkbenchDiscussion(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  ref: WorkbenchDiscussionRef,
  options?: { readonly allowAdult?: boolean },
): string {
  const mappings = tx.allSync<{
    conversation_id: string;
    business_id?: string | null;
    parent_business_id?: string | null;
  }>(
    'SELECT conversation_id, business_id, parent_business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=?',
    projectPath,
    ref.conversationId,
  );
  if (mappings.length === 0) throw new Error('workbench-discussion-foreign-conversation');
  const allowAdult = options?.allowAdult === true;
  if (!allowAdult && isConversationAdultRestricted(tx, projectPath, ref.conversationId, mappings)) {
    throw new Error('workbench-discussion-adult-track-denied');
  }
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id=? AND id=?',
    Number(ref.conversationId),
    Number(ref.entryId),
  );
  if (!row) throw new Error('workbench-discussion-entry-unavailable');
  if (ref.lcmSummaryEntryId) {
    const summary = tx.getSync(
      'SELECT record FROM entries WHERE conversation_id=? AND id=?',
      Number(ref.conversationId),
      Number(ref.lcmSummaryEntryId),
    );
    if (!summary) throw new Error('workbench-discussion-summary-unavailable');
  }
  return sanitizeWorkbenchDiscussionRecord(row.record, allowAdult);
}
