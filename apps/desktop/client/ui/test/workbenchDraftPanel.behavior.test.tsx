import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchDraft } from '@closure/shared-contracts';
const port = vi.hoisted(() => ({
  discover: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  discussion: vi.fn(),
  checkpoint: vi.fn(),
}));
vi.mock('../src/shared/api/workbench', () => ({
  browseWorkbenchDrafts: port.discover,
  readWorkbenchDraft: port.read,
  writeWorkbenchDraft: port.write,
  readWorkbenchDiscussion: port.discussion,
  readWorkbenchCheckpointHistory: port.checkpoint,
}));
import {
  WorkbenchDraftPanel,
  type WorkbenchDraftBuffer,
} from '../src/features/agent-panel/WorkbenchDraftPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';

const discussionRef = { conversationId: '11', entryId: '12', lcmSummaryEntryId: '13' };
const checkpointRef = {
  projectPath: '/fixture',
  parentSessionId: 'session-b',
  runId: 'old-run',
  revision: 2,
  snapshotHash: 'a'.repeat(64),
};
const foreign: WorkbenchDraft = {
  workId: 'work-a',
  sessionId: 'session-b',
  id: 'draft-b',
  version: 3,
  updatedAtMs: 100,
  title: 'Earlier discussion',
  body: 'An unverified idea',
  status: 'unverified',
  discussionRefs: [discussionRef],
  sourceRefs: [
    {
      work: { namespace: 'project', workId: 'work-a', registryId: '00001' },
      domain: 'chapter-file',
      sourceId: 'chapter-1',
      clock: 'chapter-file-sha',
      revision: 'a'.repeat(64),
    },
  ],
  checkpointRefs: [checkpointRef],
  excluded: false,
  deleted: false,
};
const { body: _body, ...foreignSummary } = foreign;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function mount(buffers = new Map<string, WorkbenchDraftBuffer>()) {
  return {
    buffers,
    ...render(
      <WorkbenchDraftPanel
        projectPath="/fixture"
        sessionId="session-a"
        locale="en-US"
        hidden={false}
        buffers={buffers}
        onClose={vi.fn()}
      />,
    ),
  };
}
async function newDraft() {
  await waitFor(() => expect(port.discover).toHaveBeenCalled());
  fireEvent.click(screen.getAllByRole('button', { name: 'New draft' })[0]);
  return screen.getByRole('textbox', { name: 'Draft body' });
}

describe('native-backed workbench draft pane', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    if (useConfirmStore.getState().confirmOpen) useConfirmStore.getState().resolveConfirm(false);
    useAppStore.setState({ currentProject: null, agentSessionId: null, pendingPatchBySession: {} });
    port.discover.mockResolvedValue({ drafts: [] });
    port.read.mockResolvedValue(foreign);
    port.write.mockImplementation(async (input) => ({
      ...input.draft,
      sessionId: input.sessionId,
      workId: 'work-a',
      version: input.expectedVersion + 1,
      updatedAtMs: 101,
    }));
  });
  afterEach(cleanup);

  it('saves only an own-session draft through the actual version CAS and assigns no workId', async () => {
    mount();
    const body = await newDraft();
    fireEvent.change(body, { target: { value: 'A possible motive' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(screen.getByText('Version 1')).toBeInTheDocument());
    expect(port.write).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      expectedVersion: 0,
      draft: {
        id: expect.any(String),
        title: 'Untitled draft',
        body: 'A possible motive',
        status: 'candidate',
        discussionRefs: [],
        excluded: false,
        deleted: false,
      },
    });
    expect(port.discussion).not.toHaveBeenCalled();
  });

  it('shows changed-source facts separately from the author-confirmed draft status', async () => {
    const ref = foreign.sourceRefs![0];
    const draft: WorkbenchDraft = {
      ...foreign,
      status: 'confirmed',
      sourceQualifications: [
        {
          status: 'stale',
          reason: 'source-changed',
          expected: ref,
          observed: { ...ref, revision: 'b'.repeat(64) },
          checkedAtMs: 100,
        },
      ],
    };
    port.discover.mockResolvedValue({ drafts: [{ ...foreignSummary, status: 'confirmed' }] });
    port.read.mockResolvedValue(draft);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    await screen.findByText('Confirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    await screen.findByText('Source outdated');
    expect(screen.getByText('The source content has changed.')).toBeInTheDocument();
    expect(screen.getByText(/^Checked /)).toBeInTheDocument();
    expect(screen.getByText('Confirmed')).toBeInTheDocument();
    expect(port.write).not.toHaveBeenCalled();
  });

  it('refreshes source qualification without replacing unsaved wording or submitting output projections', async () => {
    const ref = foreign.sourceRefs![0];
    const ownDraft: WorkbenchDraft = {
      ...foreign,
      sessionId: 'session-a',
      status: 'confirmed',
      sourceQualifications: [
        {
          status: 'current',
          expected: ref,
          observed: ref,
          checkedAtMs: 100,
        },
      ],
    };
    const deleted: WorkbenchDraft = {
      ...ownDraft,
      sourceQualifications: [
        { status: 'unavailable', reason: 'source-deleted', expected: ref, checkedAtMs: 200 },
      ],
    };
    port.discover.mockResolvedValue({
      drafts: [{ ...foreignSummary, sessionId: 'session-a', status: 'confirmed' }],
    });
    port.read.mockResolvedValueOnce(ownDraft).mockResolvedValue(deleted);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    const body = await screen.findByRole('textbox', { name: 'Draft body' });
    fireEvent.change(body, { target: { value: 'Keep my latest wording' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    await screen.findByText('Source unavailable');
    expect(body).toHaveValue('Keep my latest wording');
    expect(screen.getByRole('combobox', { name: 'Draft status' })).toHaveValue('confirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(port.write).toHaveBeenCalledOnce());
    const input = port.write.mock.calls[0][0];
    expect(input.expectedVersion).toBe(3);
    expect(input.draft.body).toBe('Keep my latest wording');
    expect(input.draft.sourceRefs).toEqual([ref]);
    expect(input.draft).not.toHaveProperty('sourceQualifications');
  });

  it('refuses a current label for a qualification belonging to a different work', async () => {
    const expected = {
      ...foreign.sourceRefs![0],
      work: { namespace: 'project' as const, workId: 'other-work', registryId: '00002' },
    };
    port.discover.mockResolvedValue({ drafts: [foreignSummary] });
    port.read.mockResolvedValue({
      ...foreign,
      sourceQualifications: [{ status: 'current', expected, observed: expected, checkedAtMs: 100 }],
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    await screen.findByRole('textbox', { name: 'Draft body' });
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    await screen.findByText('Source unverified');
    expect(screen.queryByText('Source current')).not.toBeInTheDocument();
  });

  it('clears an earlier current projection on a failed source refresh and retains edits for retry', async () => {
    const ref = foreign.sourceRefs![0];
    const draft: WorkbenchDraft = {
      ...foreign,
      sessionId: 'session-a',
      sourceQualifications: [{ status: 'current', expected: ref, observed: ref, checkedAtMs: 100 }],
    };
    port.discover.mockResolvedValue({ drafts: [{ ...foreignSummary, sessionId: 'session-a' }] });
    port.read
      .mockResolvedValueOnce(draft)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(draft);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    const body = await screen.findByRole('textbox', { name: 'Draft body' });
    fireEvent.change(body, { target: { value: 'Unsaved author text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    await screen.findByText('Source checks are unavailable. Draft edits are retained.');
    expect(screen.getByText('Source unverified')).toBeInTheDocument();
    expect(screen.queryByText('Source current')).not.toBeInTheDocument();
    expect(body).toHaveValue('Unsaved author text');
    fireEvent.click(screen.getByRole('button', { name: 'Check sources again' }));
    await screen.findByText('Source current');
    expect(body).toHaveValue('Unsaved author text');
    expect(port.write).not.toHaveBeenCalled();
  });

  it('does not apply a late source refresh to a new draft', async () => {
    const pending = deferred<WorkbenchDraft>();
    port.discover.mockResolvedValue({ drafts: [foreignSummary] });
    port.read.mockResolvedValueOnce(foreign).mockReturnValue(pending.promise);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    await screen.findByRole('textbox', { name: 'Draft body' });
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    await waitFor(() => expect(port.read).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'New draft' })[0]);
    fireEvent.change(screen.getByRole('textbox', { name: 'Draft body' }), {
      target: { value: 'A fresh draft' },
    });
    await act(async () => {
      pending.resolve(foreign);
      await pending.promise;
    });
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue('A fresh draft');
    expect(screen.queryByText('Source current')).not.toBeInTheDocument();
    expect(port.write).not.toHaveBeenCalled();
  });

  it('keeps another conversation read-only and copies it here with exact provenance and a fresh candidate identity', async () => {
    port.discover.mockResolvedValue({ drafts: [foreignSummary] });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    const body = await screen.findByRole('textbox', { name: 'Draft body' });
    expect(body).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy to this conversation' }));
    expect(screen.getByRole('textbox', { name: 'Draft body' })).not.toHaveAttribute('readonly');
    expect(screen.getByRole('combobox', { name: 'Draft status' })).toHaveValue('candidate');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(port.write).toHaveBeenCalledOnce());
    const input = port.write.mock.calls[0][0];
    expect(input.sessionId).toBe('session-a');
    expect(input.expectedVersion).toBe(0);
    expect(input.draft.id).not.toBe(foreign.id);
    expect(input.draft.derivedFrom).toEqual({
      sessionId: 'session-b',
      draftId: 'draft-b',
      version: 3,
    });
    expect(input.draft.sourceRefs).toEqual(foreign.sourceRefs);
    expect(input.draft.discussionRefs).toEqual(foreign.discussionRefs);
    expect(input.draft.checkpointRefs).toEqual([checkpointRef]);
  });

  it('retains unsaved editor content and base version after a rejected save', async () => {
    port.write.mockRejectedValue(new Error('draft-version-conflict'));
    mount();
    const body = await newDraft();
    fireEvent.change(body, { target: { value: 'Keep this wording' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Save could not be confirmed/);
    expect(body).toHaveValue('Keep this wording');
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
    expect(screen.queryByText('Version 1')).not.toBeInTheDocument();
    expect(port.write.mock.calls[0][0].expectedVersion).toBe(0);
  });

  it('retains an unsaved editor when history or another conversation temporarily replaces its pane', async () => {
    const mounted = mount();
    const body = await newDraft();
    fireEvent.change(body, { target: { value: 'Return to this draft' } });
    mounted.unmount();
    mount(mounted.buffers);
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue('Return to this draft');
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
    expect(port.write).not.toHaveBeenCalled();
  });

  it('reconciles a successful save after unmount into the retained CAS base', async () => {
    const pending = deferred<WorkbenchDraft>();
    port.write.mockReturnValueOnce(pending.promise);
    const mounted = mount();
    fireEvent.change(await newDraft(), { target: { value: 'Saved while viewing history' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    const input = port.write.mock.calls[0][0];
    mounted.unmount();
    await act(async () => {
      pending.resolve({
        ...input.draft,
        workId: 'work-a',
        sessionId: 'session-a',
        version: 1,
        updatedAtMs: 102,
      });
    });
    mount(mounted.buffers);
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue(
      'Saved while viewing history',
    );
    expect(screen.getByText('Version 1')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Draft body' }), {
      target: { value: 'Next revision' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('Version 2');
    expect(port.write.mock.calls[1][0].expectedVersion).toBe(1);
  });

  it('keeps a remounted editor blocked until its original save settles once', async () => {
    const pending = deferred<WorkbenchDraft>();
    port.write.mockReturnValueOnce(pending.promise);
    const mounted = mount();
    fireEvent.change(await newDraft(), { target: { value: 'One in-flight save' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    const input = port.write.mock.calls[0][0];
    mounted.unmount();
    mount(mounted.buffers);
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(port.write).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve({
        ...input.draft,
        workId: 'work-a',
        sessionId: 'session-a',
        version: 1,
        updatedAtMs: 102,
      });
    });
    await screen.findByText('Version 1');
    expect(screen.getByRole('textbox', { name: 'Draft body' })).not.toBeDisabled();
  });

  it('preserves conflicting local wording in a fresh copy and can reopen the latest original', async () => {
    const original = { ...foreign, sessionId: 'session-a' };
    port.discover.mockResolvedValue({
      drafts: [{ ...foreignSummary, sessionId: 'session-a', version: 4 }],
    });
    port.read
      .mockResolvedValueOnce(original)
      .mockResolvedValue({ ...original, version: 4, body: 'Latest external revision' });
    port.write.mockRejectedValueOnce(new Error('draft-version-conflict'));
    render(
      <WorkbenchDraftPanel
        projectPath="/fixture"
        sessionId="session-a"
        locale="en-US"
        hidden={false}
        buffers={new Map()}
        onClose={vi.fn()}
        initialRef={{ sessionId: 'session-a', draftId: original.id, version: 3 }}
        initialRequestId={1}
      />,
    );
    const body = await screen.findByRole('textbox', { name: 'Draft body' });
    fireEvent.change(body, { target: { value: 'Preserve my conflicting wording' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Save could not be confirmed/);
    fireEvent.click(screen.getByRole('button', { name: 'Copy to this conversation' }));
    expect(body).toHaveValue('Preserve my conflicting wording');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('Version 1');
    const copied = port.write.mock.calls[1][0];
    expect(copied.expectedVersion).toBe(0);
    expect(copied.draft.id).not.toBe(original.id);
    expect(copied.draft.derivedFrom).toEqual({
      sessionId: 'session-a',
      draftId: original.id,
      version: 3,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    expect(screen.queryByRole('combobox', { name: 'Switch draft' })).not.toBeInTheDocument();
    const originalCard = screen
      .getAllByRole('button', { name: 'Earlier discussion' })
      .find((btn) => btn.textContent?.includes('v4'))!;
    fireEvent.click(originalCard);
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue(
        'Latest external revision',
      ),
    );
    expect(port.read.mock.calls.at(-1)[0].ref.version).toBe(4);
  });

  it('retries an exact initial draft reference even when it is outside the current browse page', async () => {
    port.read.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(foreign);
    const ref = { sessionId: foreign.sessionId, draftId: foreign.id, version: foreign.version };
    render(
      <WorkbenchDraftPanel
        projectPath="/fixture"
        sessionId="session-a"
        locale="en-US"
        hidden={false}
        buffers={new Map()}
        onClose={vi.fn()}
        initialRef={ref}
        initialRequestId={1}
      />,
    );
    await screen.findByText(/This draft version is unavailable/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('textbox', { name: 'Draft body' });
    expect(port.read).toHaveBeenCalledTimes(2);
    expect(port.read.mock.calls[1][0].ref).toEqual(ref);
    expect(port.write).not.toHaveBeenCalled();
  });

  it('reads the exact original LCM discussion only after the author asks to expand it', async () => {
    port.discover.mockResolvedValue({ drafts: [foreignSummary] });
    port.discussion.mockResolvedValue('Original author words before compression');
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    await screen.findByRole('textbox', { name: 'Draft body' });
    expect(port.discussion).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Expand the original discussion before compression',
      }),
    );
    await screen.findByText('Original author words before compression');
    expect(port.discussion).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      ref: discussionRef,
    });
    expect(port.write).not.toHaveBeenCalled();
  });

  it('does not let a late foreign read overwrite a newly created own draft', async () => {
    const pending = deferred<WorkbenchDraft>();
    port.discover.mockResolvedValue({ drafts: [foreignSummary] });
    port.read.mockReturnValue(pending.promise);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'New draft' })[0]);
    fireEvent.change(screen.getByRole('textbox', { name: 'Draft body' }), {
      target: { value: 'Own latest input' },
    });
    await act(async () => {
      pending.resolve(foreign);
      await pending.promise;
    });
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue('Own latest input');
    expect(screen.getByRole('textbox', { name: 'Draft body' })).not.toHaveAttribute('readonly');
    expect(port.write).not.toHaveBeenCalled();
  });

  it('keeps excluded historical drafts visible to their author and reads only the exact snapshot on request', async () => {
    const archived = { ...foreign, excluded: true };
    port.discover.mockResolvedValue({ drafts: [{ ...foreignSummary, excluded: true }] });
    port.read.mockResolvedValue(archived);
    port.checkpoint.mockResolvedValue('Immutable historical chapter text');
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier discussion' }));
    await screen.findByText('Excluded from recall');
    expect(port.checkpoint).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Read historical chapter record · Version 2' }),
    );
    await screen.findByText('Immutable historical chapter text');
    expect(port.checkpoint).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      ref: checkpointRef,
    });
    expect(port.write).not.toHaveBeenCalled();
  });

  it('continues a bounded selected-session archive only on an explicit author action', async () => {
    port.discover
      .mockResolvedValueOnce({
        drafts: [],
        historyMigration: { processed: 200, archived: 2, complete: false, cursor: '200' },
      })
      .mockResolvedValueOnce({
        drafts: [foreignSummary],
        historyMigration: { processed: 3, archived: 1, complete: true, cursor: '203' },
      });
    mount();
    const continueButton = await screen.findByRole('button', {
      name: 'Continue archiving history',
    });
    expect(port.discover).toHaveBeenCalledOnce();
    fireEvent.click(continueButton);
    await screen.findByRole('button', { name: 'Earlier discussion' });
    expect(port.discover).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByRole('button', { name: 'Continue archiving history' }),
    ).not.toBeInTheDocument();
    expect(port.write).not.toHaveBeenCalled();
  });

  it('opens an exact host-returned draft reference without creating or resuming a model task', async () => {
    const ref = { sessionId: foreign.sessionId, draftId: foreign.id, version: foreign.version };
    render(
      <WorkbenchDraftPanel
        projectPath="/fixture"
        sessionId="session-a"
        locale="en-US"
        hidden={false}
        buffers={new Map()}
        onClose={vi.fn()}
        initialRef={ref}
        initialRequestId={1}
      />,
    );
    await screen.findByRole('textbox', { name: 'Draft body' });
    expect(port.read).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      ref,
    });
    expect(port.write).not.toHaveBeenCalled();
  });

  it('keeps an existing renderer record read-only until explicitly copied and actually saved as an excluded draft', async () => {
    const retained = {
      patch: {
        runId: 'historical-run',
        createdAt: '2026-10-20',
        patches: [{ field: 'overview', action: 'set', data: 'Do not autoapply' }],
      },
    };
    useAppStore.setState({
      currentProject: {
        projectId: 'retained-work',
        name: 'Retained work',
        path: '/fixture',
        type: 'novel',
      },
    } as never);
    useAppStore.setState({
      agentSessionId: 'session-a',
      pendingPatchBySession: { 'session-a': retained },
    } as never);
    mount();
    fireEvent.click(await screen.findByText('Records retained in this window · 1'));
    fireEvent.click(screen.getByText('Legacy patch content · This conversation'));
    expect(screen.getByText(/Do not autoapply/)).toBeInTheDocument();
    expect(port.write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Copy as an unverified draft' }));
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue(
      JSON.stringify(retained, null, 2),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(port.write).toHaveBeenCalledOnce());
    const saved = port.write.mock.calls[0][0];
    expect(saved.draft.status).toBe('unverified');
    expect(saved.draft.excluded).toBe(true);
    expect(saved.draft.discussionRefs).toEqual([]);
    expect(saved.draft.sourceRefs).toBeUndefined();
    expect(saved.draft.id).not.toContain('renderer-memory');
    expect(useAppStore.getState().pendingPatchBySession['session-a']).toBe(retained);
  });

  it('lets a new conversation read project-only unarchived results without inventing a native owner', async () => {
    useAppStore.setState({
      currentProject: {
        projectId: 'retained-work',
        name: 'Retained work',
        path: '/fixture',
        type: 'novel',
      },
    } as never);
    useAppStore.setState({
      agentSessionId: null,
      chapterUnarchivedStorySyncByProject: {
        '/fixture': [
          {
            chapterId: 'chapter-1',
            result: {
              ok: false,
              reason: 'archive unavailable',
              storySync: { note: 'Project-only retained output' },
            },
          },
        ],
      },
    } as never);
    render(
      <WorkbenchDraftPanel
        projectPath="/fixture"
        sessionId={null}
        locale="en-US"
        hidden={false}
        buffers={new Map()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText('Records retained in this window · 1'));
    fireEvent.click(
      screen.getByText('Unarchived story updates · This work, no conversation assigned'),
    );
    expect(screen.getByText(/Project-only retained output/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy as an unverified draft' })).toBeDisabled();
    expect(port.discover).not.toHaveBeenCalled();
    expect(port.write).not.toHaveBeenCalled();
  });

  it('deletes an unsaved local draft immediately without calling native write', async () => {
    mount();
    const body = await newDraft();
    fireEvent.change(body, { target: { value: 'Temporary scratch note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    expect(screen.queryByRole('textbox', { name: 'Draft body' })).not.toBeInTheDocument();
    expect(port.write).not.toHaveBeenCalled();
  });

  it('confirms before deleting a saved own-session draft and writes a deleted tombstone through version CAS only after confirmation', async () => {
    const ownDraft: WorkbenchDraft = {
      ...foreign,
      sessionId: 'session-a',
      id: 'draft-own',
      title: 'To be deleted',
    };
    const { body: _ownBody, ...ownSummary } = ownDraft;
    port.discover.mockResolvedValue({ drafts: [ownSummary] });
    port.read.mockResolvedValue(ownDraft);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'To be deleted' }));
    await screen.findByRole('textbox', { name: 'Draft body' });

    // Stray click opens danger confirmation without touching persistence; cancelling preserves the draft.
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    expect(useConfirmStore.getState().confirmOptions?.variant).toBe('danger');
    expect(port.write).not.toHaveBeenCalled();
    act(() => {
      useConfirmStore.getState().resolveConfirm(false);
    });
    expect(port.write).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toBeInTheDocument();

    // Confirmed delete writes the deleted tombstone via CAS.
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    act(() => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() => expect(port.write).toHaveBeenCalledOnce());
    expect(port.write).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      expectedVersion: 3,
      draft: expect.objectContaining({ id: 'draft-own', title: 'To be deleted', deleted: true }),
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'To be deleted' })).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole('textbox', { name: 'Draft body' })).not.toBeInTheDocument();
  });

  it('displays specific conversation title and formatted timestamp for drafts from other conversations', async () => {
    const ts = new Date(2026, 10, 9, 14, 35).getTime();
    useAppStore.setState({
      agentSessions: [
        {
          id: 'session-b',
          title: 'Magical Girl Rice Shower Planning',
          updatedAt: new Date(ts).toISOString(),
          messageCount: 6,
        },
      ] as never,
    });
    port.discover.mockResolvedValue({ drafts: [{ ...foreignSummary, updatedAtMs: ts }] });
    port.read.mockResolvedValue({ ...foreign, updatedAtMs: ts });
    mount();
    await screen.findByRole('button', { name: 'Earlier discussion' });
    expect(screen.getByText('Other conversations')).toBeInTheDocument();
    expect(screen.getByText('Magical Girl Rice Shower Planning')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Earlier discussion' }));
    await screen.findByRole('textbox', { name: 'Draft body' });
    expect(screen.getByText(/From "Magical Girl Rice Shower Planning"/)).toBeInTheDocument();
  });

  it('attaches ResizeObserver for an async empty-title draft and only re-syncs height when clientWidth changes', async () => {
    const observed = new Map<Element, ResizeObserverCallback>();
    class StubResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observed.set(target, this.cb);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', StubResizeObserver);
    try {
      const emptyDraft: WorkbenchDraft = {
        ...foreign,
        sessionId: 'session-a',
        id: 'draft-empty-title',
        title: '',
        body: 'Body content',
      };
      const { body: _emptyBody, ...emptySummary } = emptyDraft;
      const pendingRead = deferred<WorkbenchDraft>();
      port.discover.mockResolvedValue({ drafts: [emptySummary] });
      port.read.mockReturnValue(pendingRead.promise);

      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Untitled draft' }));
      expect([...observed.keys()].filter((el) => el.tagName === 'TEXTAREA')).toHaveLength(0);

      await act(async () => {
        pendingRead.resolve(emptyDraft);
      });
      const titleInput = (await screen.findByRole('textbox', {
        name: 'Draft title',
      })) as HTMLTextAreaElement;
      const roCallback = observed.get(titleInput);
      expect(roCallback).toBeDefined();

      let width = 320;
      let scrollHeight = 56;
      Object.defineProperty(titleInput, 'clientWidth', { configurable: true, get: () => width });
      Object.defineProperty(titleInput, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });

      // Same-width ResizeObserver notification (e.g. triggered by height adjustment) must be ignored.
      // First trigger once to record width = 320 (initial jsdom clientWidth was 0).
      act(() => {
        roCallback!([], {} as ResizeObserver);
      });
      expect(titleInput.style.height).toBe('56px');

      titleInput.style.height = '44px';
      act(() => {
        roCallback!([], {} as ResizeObserver);
      });
      expect(titleInput.style.height).toBe('44px');

      // Real width change must re-sync height to match scrollHeight.
      width = 240;
      scrollHeight = 82;
      act(() => {
        roCallback!([], {} as ResizeObserver);
      });
      expect(titleInput.style.height).toBe('82px');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('toggles narrow drilldown classes, empty-library flag, compact hint, and async read loading', async () => {
    port.discover.mockResolvedValue({ drafts: [] });
    const { container } = mount();
    await waitFor(() => expect(port.discover).toHaveBeenCalled());
    const layout = container.querySelector('.wb-draft-layout')!;
    expect(layout).toHaveAttribute('data-empty-library', 'true');
    expect(layout).not.toHaveClass('is-detail-open');

    // Searching with no matches keeps data-empty-library="false" (list view empty message, not create card).
    const searchInput = screen.getByRole('textbox', {
      name: "Search this work's conversation drafts",
    });
    fireEvent.change(searchInput, { target: { value: 'missing-keyword' } });
    fireEvent.submit(searchInput.closest('form')!);
    await waitFor(() =>
      expect(port.discover).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: 'missing-keyword' }),
      ),
    );
    expect(layout).toHaveAttribute('data-empty-library', 'false');

    // Clearing search and returning two drafts (0 current, 2 other) uses compact current-empty hint.
    const secondOther: WorkbenchDraft = {
      ...foreign,
      id: 'draft-c',
      title: 'Second foreign idea',
    };
    const { body: _b2, ...secondOtherSummary } = secondOther;
    port.discover.mockResolvedValue({ drafts: [foreignSummary, secondOtherSummary] });
    fireEvent.change(searchInput, { target: { value: '' } });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Earlier discussion' })).toBeInTheDocument(),
    );
    expect(layout).toHaveAttribute('data-empty-library', 'false');
    expect(layout).not.toHaveClass('is-detail-open');
    expect(container.querySelector('.wb-draft-group__empty')).toHaveClass('is-compact');

    // Clicking a card while read is pending enters detail and shows PanelLoading (not empty canvas card).
    const pendingRead = deferred<WorkbenchDraft>();
    port.read.mockReturnValueOnce(pendingRead.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Earlier discussion' }));
    expect(layout).toHaveClass('is-detail-open');
    expect(screen.getByRole('button', { name: 'Back to list' })).toBeInTheDocument();
    expect(container.querySelector('.wb-draft-narrow-bar__count')?.textContent).toBe('1 / 2');
    expect(container.querySelector('.wb-draft-empty-canvas')).toBeNull();
    expect(container.querySelector('.wb-draft-canvas .closure-panel-loading')).not.toBeNull();

    await act(async () => {
      pendingRead.resolve(foreign);
    });
    expect(await screen.findByRole('textbox', { name: 'Draft body' })).toHaveValue(foreign.body);
  });

  it('preserves selection and unsaved edits when returning to list and resets detail on delete', async () => {
    const ownDraft: WorkbenchDraft = {
      ...foreign,
      sessionId: 'session-a',
      id: 'draft-own-narrow',
      title: 'Narrow draft',
      body: 'Original body',
    };
    const { body: _ob, ...ownSummary } = ownDraft;
    port.discover.mockResolvedValue({ drafts: [ownSummary] });
    port.read.mockResolvedValue(ownDraft);
    const { container } = mount();
    const layout = container.querySelector('.wb-draft-layout')!;
    const card = await screen.findByRole('button', { name: 'Narrow draft' });
    fireEvent.click(card);
    const body = await screen.findByRole('textbox', { name: 'Draft body' });
    fireEvent.change(body, { target: { value: 'Unsaved narrow edit' } });
    expect(layout).toHaveClass('is-detail-open');

    // Back to list keeps active highlight and unsaved buffer intact.
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    expect(layout).not.toHaveClass('is-detail-open');
    const retainedCard = screen.getByRole('button', { name: 'Narrow draft' });
    expect(retainedCard).toHaveClass('is-active');
    expect(retainedCard.textContent).toContain('Unsaved');

    // Re-opening the same card restores the unsaved edit immediately.
    fireEvent.click(retainedCard);
    expect(layout).toHaveClass('is-detail-open');
    expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue('Unsaved narrow edit');

    // Deleting an unsaved newly created draft returns to list automatically.
    fireEvent.click(screen.getAllByRole('button', { name: 'New draft' })[0]);
    expect(layout).toHaveClass('is-detail-open');
    fireEvent.click(screen.getByRole('button', { name: 'Delete draft' }));
    expect(layout).not.toHaveClass('is-detail-open');
  });

  it('layers Escape in narrow mode and guards against open confirm dialog or sources popover', async () => {
    const onClose = vi.fn();
    const rafBackup = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    try {
      port.discover.mockResolvedValue({ drafts: [foreignSummary] });
      port.read.mockResolvedValue(foreign);
      const { container } = render(
        <WorkbenchDraftPanel
          projectPath="/fixture"
          sessionId="session-a"
          locale="en-US"
          hidden={false}
          buffers={new Map()}
          onClose={onClose}
        />,
      );
      const aside = container.querySelector('aside.workbench-drafts') as HTMLElement;
      Object.defineProperty(aside, 'clientWidth', { configurable: true, get: () => 400 });
      const layout = container.querySelector('.wb-draft-layout')!;
      const card = await screen.findByRole('button', { name: 'Earlier discussion' });
      fireEvent.click(card);
      await screen.findByRole('textbox', { name: 'Draft body' });
      expect(layout).toHaveClass('is-detail-open');

      // Focus moves to the back button on narrow entry.
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back to list' }));

      // Confirm dialog open suppresses Escape on the draft panel.
      act(() => {
        void useConfirmStore.getState().requestConfirm({
          title: 'Hold',
          message: 'Confirm open',
          confirmLabel: 'OK',
        });
      });
      fireEvent.keyDown(aside, { key: 'Escape' });
      expect(layout).toHaveClass('is-detail-open');
      expect(onClose).not.toHaveBeenCalled();
      act(() => {
        useConfirmStore.getState().resolveConfirm(false);
      });

      // Open sources popover suppresses Escape back-to-list / close.
      fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
      await screen.findByText('AI Recall Setting');
      fireEvent.keyDown(aside, { key: 'Escape' });
      expect(layout).toHaveClass('is-detail-open');
      expect(onClose).not.toHaveBeenCalled();
      // Close popover via trigger toggle.
      fireEvent.click(screen.getByRole('button', { name: 'Sources and drafts' }));
      await waitFor(() => expect(document.querySelector('.workbench-draft-sources')).toBeNull());

      // Pressing Escape in narrow detail returns to list and restores focus to the card.
      fireEvent.keyDown(aside, { key: 'Escape' });
      expect(layout).not.toHaveClass('is-detail-open');
      expect(onClose).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Earlier discussion' }),
      );

      // Pressing Escape in narrow list closes the panel.
      fireEvent.keyDown(aside, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      globalThis.requestAnimationFrame = rafBackup;
    }
  });

  it('locks workbench.css narrow drilldown contract without hardcoded 220px split or banned motion hacks', () => {
    const css = readFileSync(
      resolve(__dirname, '../src/features/agent-panel/workbench.css'),
      'utf8',
    );
    expect(css).toMatch(/\.workbench-drafts-body\s*\{[^}]*container-name:\s*wb-drafts;/s);
    expect(css).toMatch(/\.workbench-drafts-body\s*\{[^}]*container-type:\s*inline-size;/s);
    expect(css).toContain('@container wb-drafts (max-width: 640px)');
    expect(css).not.toMatch(/\.wb-draft-sidebar\s*\{[^}]*max-height:\s*220px/s);
    expect(css).toMatch(/\.wb-draft-canvas\s+\.wb-draft-narrow-bar\s*\{[^}]*display:\s*none;/s);
    expect(css).toMatch(/\.wb-draft-layout\[data-empty-library="true"\]:not\(\.is-detail-open\)/);
    expect(css).toMatch(
      /closure-fade-in\s+var\(--duration-normal\)\s+var\(--curve-decelerate-max\)/,
    );
    const narrowBlockIdx = css.indexOf('@container wb-drafts (max-width: 640px)');
    expect(narrowBlockIdx).toBeGreaterThan(-1);
    expect(narrowBlockIdx).toBeGreaterThan(css.indexOf('.wb-draft-owner-pill {'));
    expect(narrowBlockIdx).toBeGreaterThan(css.indexOf('.wb-draft-toolbar {'));
    expect(narrowBlockIdx).toBeGreaterThan(css.indexOf('.wb-draft-toolbar__right {'));
    expect(narrowBlockIdx).toBeGreaterThan(
      css.indexOf('.wb-draft-canvas .wb-draft-title-input textarea {'),
    );
    expect(css).not.toContain('0.01ms');
  });
});
