/** Retained drafts must be readable without being relabeled as native archives or replayed actions. */
import { beforeEach, describe, expect, it } from 'vitest';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';
import {
  selectWorkbenchRetainedRecords,
  type WorkbenchRetainedRecordsState,
} from '../src/shared/store/workbenchRetainedRecords';

const projectPath = 'C:/fixture/retained-project';
const sessionId = 'current-chat';
function fixture(
  overrides: Partial<WorkbenchRetainedRecordsState> = {},
): WorkbenchRetainedRecordsState {
  return { currentProject: { path: projectPath }, agentSessionId: sessionId, ...overrides };
}
beforeEach(__clearAgentEventTracks);

describe('read-only retained renderer records', () => {
  it('returns each actual content slot with exact original objects and no native/archive claim', () => {
    const raw = {
      pendingPatchBySession: {
        [sessionId]: {
          patch: { patches: [{ data: 'Unapplied structure' }] },
          selections: { outline: false },
        },
      },
      pendingDiffsBySession: {
        [sessionId]: [{ originalText: 'Before', replacement: 'Unapplied passage' }],
      },
      pausedReviewBySession: {
        [sessionId]: { draftContent: 'Unapplied chapter', chainRunId: 'actual-old-run' },
      },
      escalateFindingsBySession: { [sessionId]: { items: ['Unresolved decision'] } },
      pendingToolConfirmBySession: {
        [sessionId]: {
          callId: 'actual-old-call',
          name: 'write_file',
          input: { content: 'Keep this' },
        },
      },
      pendingPassageResolveBySession: {
        [sessionId]: {
          originalText: 'Repeated quote',
          replacement: 'Choice',
          candidates: [{ from: 1, to: 2 }],
        },
      },
      compiledIntentBySession: { [sessionId]: { text: 'Author revision intent' } },
      reviewSelectionBySession: { [sessionId]: { selectedText: 'Author selected text' } },
      reviewPresentationUnavailableBySession: {
        [sessionId]: { runId: 'actual-old-run', projectPath },
      },
      nativeAuthorReadBySession: {
        [sessionId]: { status: 'error', reason: 'Original read failure' },
      },
    };
    const state = fixture(raw as never);
    const before = JSON.stringify(state);
    const records = selectWorkbenchRetainedRecords(state, projectPath, sessionId);
    expect(records).toHaveLength(10);
    expect(records.map((record) => record.raw)).toEqual(
      Object.values(raw).map((slot) => slot[sessionId]),
    );
    records.forEach((record, index) => {
      expect(record.raw).toBe(Object.values(raw)[index][sessionId]);
      expect(record.storage).toBe('renderer-memory-only');
      expect(record.scope).toBe('session');
      expect(record.sessionId).toBe(sessionId);
      expect(record.viewKey).toMatch(/^renderer-memory:/);
      expect(record).not.toHaveProperty('nativeEntryId');
      expect(record).not.toHaveProperty('archived');
      expect(record).not.toHaveProperty('status');
    });
    expect(JSON.stringify(state)).toBe(before);
    expect(new Set(records.map((record) => record.viewKey)).size).toBe(records.length);
    expect(
      selectWorkbenchRetainedRecords(state, projectPath, sessionId).map((record) => record.viewKey),
    ).toEqual(records.map((record) => record.viewKey));
  });

  it('never includes sibling session slots, real author questions or normal draft receipts', () => {
    const state = fixture({
      pendingDiffsBySession: { sibling: [{ id: 'private-to-sibling' }] },
      nativeAuthorReadBySession: { [sessionId]: { status: 'ready' } },
    } as never);
    expect(selectWorkbenchRetainedRecords(state, projectPath, sessionId)).toEqual([]);
    expect(selectWorkbenchRetainedRecords(state, projectPath, 'sibling')).toEqual([]);
  });

  it.each(['remembered', 'listed'])(
    'fails closed for contrary %s ownership even when active pointers match',
    (source) => {
      const state = fixture({ pendingDiffsBySession: { [sessionId]: [{ id: 'old' }] } } as never);
      if (source === 'remembered') rememberSessionProject(sessionId, 'D:/foreign');
      else state.agentSessions = [{ id: sessionId, projectPath: 'D:/foreign' }] as never;
      expect(selectWorkbenchRetainedRecords(state, projectPath, sessionId)).toEqual([]);
    },
  );

  it('uses exact current-session/project evidence for unknown ownership and normalized known ownership', () => {
    const raw = { draftContent: 'Keep original' };
    const state = fixture({ pausedReviewBySession: { [sessionId]: raw } } as never);
    expect(selectWorkbenchRetainedRecords(state, projectPath, sessionId)[0]?.raw).toBe(raw);
    expect(
      selectWorkbenchRetainedRecords(
        { ...state, agentSessionId: 'sibling' },
        projectPath,
        sessionId,
      ),
    ).toEqual([]);
    expect(
      selectWorkbenchRetainedRecords(
        { ...state, currentProject: { path: 'D:/foreign' } },
        projectPath,
        sessionId,
      ),
    ).toEqual([]);
    rememberSessionProject(sessionId, 'c:\\FIXTURE\\retained-project\\');
    expect(selectWorkbenchRetainedRecords(state, projectPath, sessionId)[0]?.raw).toBe(raw);
  });

  it('keeps exact failed extraction content/recovery stub and distinguishes captured chat from project-only records', () => {
    const owned = {
      ok: false,
      reason: 'archive failed',
      storySync: { patches: ['Full original extraction'] },
      archiveRecovery: { sessionId: 'actual-host-stub', reason: 'native-write-failed' },
    };
    const unassigned = {
      ...owned,
      reason: 'No originating chat',
      archiveRecovery: { sessionId: 'other-real-host-stub', reason: 'original failure' },
    };
    const state = fixture({
      chapterUnarchivedStorySyncByProject: {
        [projectPath.toLowerCase()]: [
          { chapterId: 'ch1', originSessionId: sessionId, result: owned },
          { chapterId: 'ch2', result: unassigned },
          { chapterId: 'ch3', originSessionId: 'sibling', result: { ok: false } },
        ],
        'D:/foreign': [{ chapterId: 'foreign', result: { ok: false } }],
      },
    } as never);
    const records = selectWorkbenchRetainedRecords(state, projectPath, sessionId);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ scope: 'session', sessionId, chapterId: 'ch1' });
    expect(records[0].raw).toBe(owned);
    expect(records[1]).toMatchObject({ scope: 'project', sessionId: null, chapterId: 'ch2' });
    expect(records[1].raw).toBe(unassigned);
    expect((records[1].raw as typeof unassigned).archiveRecovery.sessionId).toBe(
      'other-real-host-stub',
    );
    expect(records.map((record) => record.viewKey)).toEqual(
      selectWorkbenchRetainedRecords(state, projectPath, sessionId).map((record) => record.viewKey),
    );
  });

  it('exposes only unassigned exact-project records in a genuine new-chat view', () => {
    const state = fixture({
      agentSessionId: null,
      chapterUnarchivedStorySyncByProject: {
        [projectPath]: [
          { chapterId: 'ch1', result: { ok: false } },
          { chapterId: 'ch2', originSessionId: sessionId, result: { ok: false } },
        ],
      },
    });
    expect(selectWorkbenchRetainedRecords(state, projectPath, null)).toMatchObject([
      { chapterId: 'ch1', scope: 'project', sessionId: null },
    ]);
    expect(selectWorkbenchRetainedRecords(state, '', null)).toEqual([]);
    expect(
      selectWorkbenchRetainedRecords({ ...state, currentProject: null }, projectPath, null),
    ).toEqual([]);
  });
});
