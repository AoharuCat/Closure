import type { AgentDiffSlice } from './agentDiffSlice';
import type { AgentSessionSlice } from './agentSession/types';
import type { ChapterDerivationSlice } from './chapterDerivationSlice';
import type { ChapterReviewState } from './chapterReviewTypes';
import type { CreativeFieldsSlice } from './creativeFieldsSlice';
import { getSessionProject } from './agentEvents';
import { normalizeProjectPathForCompare, sameProjectPath } from './projectRunBusy';

export type WorkbenchRetainedRecordsState = {
  currentProject: { path?: string } | null;
  agentSessionId: string | null;
} & Partial<Pick<AgentSessionSlice, 'agentSessions' | 'escalateFindingsBySession'>> &
  Partial<
    Pick<
      AgentDiffSlice,
      'pendingDiffsBySession' | 'pendingToolConfirmBySession' | 'pendingPassageResolveBySession'
    >
  > &
  Partial<Pick<CreativeFieldsSlice, 'pendingPatchBySession' | 'nativeAuthorReadBySession'>> &
  Partial<
    Pick<
      ChapterReviewState,
      | 'pausedReviewBySession'
      | 'compiledIntentBySession'
      | 'reviewSelectionBySession'
      | 'reviewPresentationUnavailableBySession'
    >
  > &
  Partial<Pick<ChapterDerivationSlice, 'chapterUnarchivedStorySyncByProject'>>;

export type WorkbenchRetainedRecordKind =
  | 'pending-patch'
  | 'pending-diffs'
  | 'paused-chapter-review'
  | 'escalation-findings'
  | 'pending-tool-confirmation'
  | 'pending-passage-resolution'
  | 'compiled-revision-intent'
  | 'review-selection'
  | 'review-unavailable'
  | 'native-author-read-error'
  | 'unarchived-story-sync';

/** Read-only disclosure of existing memory. No native identity or archive outcome is inferred. */
export type WorkbenchRetainedRecord = {
  /** Local presentation key only; never pass it to a native operation or use it as provenance. */
  readonly viewKey: string;
  readonly kind: WorkbenchRetainedRecordKind;
  readonly storage: 'renderer-memory-only';
  readonly scope: 'session' | 'project';
  readonly projectPath: string;
  readonly sessionId: string | null;
  readonly chapterId?: string;
  readonly raw: unknown;
};

function currentSessionOwnedByProject(
  state: WorkbenchRetainedRecordsState,
  projectPath: string,
  sessionId: string,
): boolean {
  const remembered = getSessionProject(sessionId);
  const listed = state.agentSessions?.filter((session) => session.id === sessionId) ?? [];
  // Any actual contrary ownership defeats the active-view fallback. Missing paths
  // never act as wildcards and old unknown ownership is accepted only in this exact view.
  if (remembered && !sameProjectPath(remembered, projectPath)) return false;
  if (
    listed.some(
      (session) => session.projectPath && !sameProjectPath(session.projectPath, projectPath),
    )
  )
    return false;
  return (
    state.agentSessionId === sessionId && sameProjectPath(state.currentProject?.path, projectPath)
  );
}

/** Exact current view only. Call with useMemo/useShallow when selecting arrays from Zustand. */
export function selectWorkbenchRetainedRecords(
  state: WorkbenchRetainedRecordsState,
  projectPath: string,
  sessionId: string | null,
): readonly WorkbenchRetainedRecord[] {
  if (
    !projectPath.trim() ||
    !state.currentProject?.path ||
    !sameProjectPath(state.currentProject.path, projectPath) ||
    state.agentSessionId !== sessionId ||
    (sessionId !== null && !sessionId.trim())
  )
    return [];
  if (sessionId !== null && !currentSessionOwnedByProject(state, projectPath, sessionId)) return [];
  const records: WorkbenchRetainedRecord[] = [];
  const projectKey = normalizeProjectPathForCompare(projectPath);
  if (sessionId !== null) {
    const authorRead = state.nativeAuthorReadBySession?.[sessionId];
    const slots: Array<[WorkbenchRetainedRecordKind, unknown]> = [
      ['pending-patch', state.pendingPatchBySession?.[sessionId]],
      ['pending-diffs', state.pendingDiffsBySession?.[sessionId]],
      ['paused-chapter-review', state.pausedReviewBySession?.[sessionId]],
      ['escalation-findings', state.escalateFindingsBySession?.[sessionId]],
      ['pending-tool-confirmation', state.pendingToolConfirmBySession?.[sessionId]],
      ['pending-passage-resolution', state.pendingPassageResolveBySession?.[sessionId]],
      ['compiled-revision-intent', state.compiledIntentBySession?.[sessionId]],
      ['review-selection', state.reviewSelectionBySession?.[sessionId]],
      ['review-unavailable', state.reviewPresentationUnavailableBySession?.[sessionId]],
      ['native-author-read-error', authorRead?.status === 'error' ? authorRead : undefined],
    ];
    for (const [kind, raw] of slots) {
      if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) continue;
      records.push({
        viewKey: `renderer-memory:${kind}:${encodeURIComponent(projectKey)}:${encodeURIComponent(sessionId)}`,
        kind,
        storage: 'renderer-memory-only',
        scope: 'session',
        projectPath,
        sessionId,
        raw,
      });
    }
  }
  for (const [storedProject, rows] of Object.entries(
    state.chapterUnarchivedStorySyncByProject ?? {},
  )) {
    if (!storedProject || !sameProjectPath(storedProject, projectPath)) continue;
    rows.forEach((row, index) => {
      // An archive recovery session identifies its actual host stub, not chat
      // lineage. Only the captured originating view can attribute this record.
      const owner = row.originSessionId || null;
      if (owner !== null && owner !== sessionId) return;
      records.push({
        viewKey: `renderer-memory:story-sync:${encodeURIComponent(storedProject)}:${index}`,
        kind: 'unarchived-story-sync',
        storage: 'renderer-memory-only',
        scope: owner === null ? 'project' : 'session',
        projectPath,
        sessionId: owner,
        chapterId: row.chapterId,
        raw: row.result,
      });
    });
  }
  return records;
}
