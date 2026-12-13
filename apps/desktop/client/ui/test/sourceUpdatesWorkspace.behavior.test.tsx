import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  worldPatchAxisSchema,
  type SourceUpdateReadView,
  type SourceUpdateDesktopApi,
  type SourceUpdateCatalogRow,
  type WorkbenchSourceUpdatePrepareInput,
  type WorkbenchSourceUpdateView,
  type WorkbenchSourceUpdateFindResult,
} from '@closure/shared-contracts';
import { sourceUpdateAxisUsageGapSchema } from '@closure/shared-contracts/server';
import { SourceUpdatesWorkspace } from '../src/features/source-updates/SourceUpdatesWorkspace';
import { canUpdateSourceRow } from '../src/shared/store/sourceUpdatesSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { registerEditorContentFlush } from '../src/shared/store/editorContentFlush';
import { translate } from '../src/shared/i18n/useI18n';

const project = { projectId: '00001', path: '/work', name: 'Novel', type: 'novel' as const };
const work = { namespace: 'project' as const, registryId: '00001', workId: 'work-a' };
const hash = 'a'.repeat(64);
const chapter = (id = 'chapter-1', n = 0) => ({
  id,
  title: `Title ${id}`,
  sortOrder: n,
  status: 'draft' as const,
  sections: [{ id: `section-${id}`, sortOrder: 0, contentFile: `chapters/${id}.md` }],
});
function row(id = 'chapter-1', n = 0): SourceUpdateCatalogRow {
  return {
    chapterId: id,
    episodeId: `episode-${id}`,
    episodeIndex: n,
    source: {
      work,
      domain: 'chapter-file',
      sourceId: id,
      clock: 'chapter-file-sha',
      revision: hash,
    },
    sourceState: { status: 'current' },
    world: { status: 'current' },
    summary: { status: 'current' },
    index: { status: 'partial' },
  };
}
function view(
  input: WorkbenchSourceUpdatePrepareInput,
  state: WorkbenchSourceUpdateView['state'] = 'prepared',
): WorkbenchSourceUpdateView {
  const operation = {
    projectPath: project.path,
    sessionId: input.actionId,
    originalRequestId: `${input.actionId}#1`,
  };
  return {
    operation,
    conversationId: '1',
    submissionId: '1',
    inputEntryId: '1',
    packetHash: hash,
    state,
    facts: [],
    packet: {
      version: 1,
      purpose: 'source-update',
      actionId: input.actionId,
      projectPath: project.path,
      work,
      selections: input.chapterIds.map((id, n) => ({
        chapterId: id,
        episodeId: `episode-${id}`,
        episodeIndex: n,
        rawChapterSha256: hash,
        draftSha256: hash,
        sourceRefs: [row(id, n).source!],
      })),
      stages: input.stages,
      recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
      steps: [],
      models: [],
      budget: null,
      sourceBasisSha256: hash,
      capturedAtMs: 1,
      unavailableStages: [],
    },
  };
}
function item(value: WorkbenchSourceUpdateView) {
  const { facts: _facts, ...rest } = value;
  return rest;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const api = {
  inspectSourceUpdates: vi.fn(),
  prepareNativeSourceUpdate: vi.fn(),
  readNativeSourceUpdate: vi.fn(),
  findNativeSourceUpdates: vi.fn(),
  startNativeSourceUpdate: vi.fn(),
  cancelNativeSourceUpdate: vi.fn(),
  reconcileNativeSourceUpdate: vi.fn(),
} satisfies SourceUpdateDesktopApi;
const writeFile = vi.fn();
const saveProject = vi.fn();
const originalSaveProject = useAppStore.getState().saveProject;
const originalFlushMeta = useAppStore.getState().flushChaptersMeta;
const flushMeta = vi.fn();
let latest: SourceUpdateReadView;
let unregisterFlush: (() => void) | undefined;
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.resetAllMocks();
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: project, resolvedLocale: 'zh-CN' });
  useAppStore.setState({
    novelChapters: [chapter()],
    openFiles: [],
    sourceUpdatesStages: ['index'],
    sourceUpdatesRows: { 'chapter-1': row() },
    sourceUpdatesWork: work,
    saveProject,
    flushChaptersMeta: flushMeta,
    chaptersMetaPending: false,
  });
  latest = view({
    projectPath: project.path,
    actionId: 'original',
    chapterIds: ['chapter-1'],
    stages: ['index'],
  });
  api.inspectSourceUpdates.mockImplementation(
    async (input: Parameters<SourceUpdateDesktopApi['inspectSourceUpdates']>[0]) => ({
      projectPath: input.projectPath,
      work,
      checkedAtMs: 1,
      items: input.chapterIds.map((id, n) => row(id, n)),
    }),
  );
  api.findNativeSourceUpdates.mockResolvedValue({ items: [] });
  api.prepareNativeSourceUpdate.mockImplementation(async (input) => {
    latest = view(input);
    return latest;
  });
  api.startNativeSourceUpdate.mockImplementation(async () => {
    latest = { ...latest, state: 'completed' };
    return latest;
  });
  api.readNativeSourceUpdate.mockImplementation(async () => latest);
  api.cancelNativeSourceUpdate.mockImplementation(async () => latest);
  api.reconcileNativeSourceUpdate.mockImplementation(async () => latest);
  saveProject.mockResolvedValue({ ok: true });
  flushMeta.mockResolvedValue({ ok: true });
  writeFile.mockResolvedValue(true);
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { system: { ...api }, fs: { writeFile } },
  });
});
afterEach(() => {
  unregisterFlush?.();
  unregisterFlush = undefined;
  cleanup();
  useAppStore.setState({
    currentProject: null,
    saveProject: originalSaveProject,
    flushChaptersMeta: originalFlushMeta,
  });
  Reflect.deleteProperty(window, 'closureDesktop');
  vi.unstubAllGlobals();
});

describe('source-update real store and canonical preload boundary', () => {
  it('switches A/B and closes without starting or cancelling and keeps the dirty editor', () => {
    const store = useAppStore.getState();
    store.openFile('/work/chapters/chapter-1.md', 'chapter-1.md', 'saved');
    store.updateFileContent('/work/chapters/chapter-1.md', 'unsaved');
    store.showSourceUpdates('detail', 'chapter-1');
    store.showSourceUpdates('batch', 'chapter-1');
    store.closeSourceUpdates();
    expect(useAppStore.getState().openFiles[0]).toMatchObject({
      content: 'unsaved',
      savedContent: 'saved',
    });
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.cancelNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('saves only selected text through the actual file CAS before creating one native action', async () => {
    const store = useAppStore.getState();
    store.openFile('/work/chapters/chapter-1.md', 'chapter-1.md', 'saved');
    store.openFile('/work/notes.md', 'notes.md', 'old notes');
    store.updateFileContent('/work/notes.md', 'private unfinished notes');
    unregisterFlush = registerEditorContentFlush(() =>
      useAppStore.getState().updateFileContent('/work/chapters/chapter-1.md', 'latest keystroke'),
    );
    await store.beginSourceUpdate(['chapter-1']);
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(
      '/work/chapters/chapter-1.md',
      'latest keystroke',
      'saved',
    );
    expect(
      useAppStore.getState().openFiles.find((file) => file.path.endsWith('notes.md')),
    ).toMatchObject({ content: 'private unfinished notes', savedContent: 'old notes' });
    expect(api.prepareNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(api.startNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.invocationCallOrder[0]).toBeLessThan(
      api.prepareNativeSourceUpdate.mock.invocationCallOrder[0]!,
    );
    expect(useAppStore.getState().sourceUpdatesView?.state).toBe('completed');
  });
  it('retains edits and selection when the actual save refuses; no native original is created', async () => {
    const store = useAppStore.getState();
    store.openFile('/work/chapters/chapter-1.md', 'chapter-1.md', 'saved');
    store.updateFileContent('/work/chapters/chapter-1.md', 'dirty');
    store.selectSourceUpdates(['chapter-1'], true);
    writeFile.mockResolvedValueOnce(false);
    await store.beginSourceUpdate();
    expect(useAppStore.getState().sourceUpdatesSelected).toEqual(['chapter-1']);
    expect(useAppStore.getState().openFiles[0]).toMatchObject({
      content: 'dirty',
      savedContent: 'saved',
    });
    expect(useAppStore.getState().sourceUpdatesError).toBe('saveFailed');
    expect(api.findNativeSourceUpdates).not.toHaveBeenCalled();
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('does not prepare when chapter metadata cannot be saved', async () => {
    useAppStore.setState({ chaptersMetaPending: true });
    flushMeta.mockResolvedValueOnce({ ok: false });
    await useAppStore.getState().beginSourceUpdate(['chapter-1']);
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(saveProject).not.toHaveBeenCalled();
  });
  it('invalidates project A→B→A during save before any native admission', async () => {
    const pending = deferred<{ ok: boolean }>();
    saveProject.mockReturnValueOnce(pending.promise);
    const action = useAppStore.getState().beginSourceUpdate(['chapter-1']);
    useAppStore.setState({ currentProject: { ...project, path: '/other', projectId: '00002' } });
    useAppStore.setState({ currentProject: project });
    pending.resolve({ ok: true });
    await action;
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(useAppStore.getState().sourceUpdatesView).toBeNull();
  });
  it('keeps a prepared original without starting it if the author types during prepare', async () => {
    useAppStore.getState().openFile('/work/chapters/chapter-1.md', 'chapter-1.md', 'saved');
    const pending = deferred<WorkbenchSourceUpdateView>();
    api.prepareNativeSourceUpdate.mockImplementationOnce((input) => {
      latest = view(input);
      return pending.promise;
    });
    const action = useAppStore.getState().beginSourceUpdate(['chapter-1']);
    await waitFor(() => expect(api.prepareNativeSourceUpdate).toHaveBeenCalledTimes(1));
    useAppStore.getState().updateFileContent('/work/chapters/chapter-1.md', 'new author words');
    pending.resolve(latest);
    await action;
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
    expect(useAppStore.getState().sourceUpdatesView?.state).toBe('prepared');
    expect(useAppStore.getState().sourceUpdatesError).toBe('sourceChanged');
    expect(useAppStore.getState().sourceUpdatesPending?.input.actionId).toBe(
      latest.packet.actionId,
    );
  });
  it('finds and reads an acknowledged original after lost prepare reply without another prepare or start', async () => {
    api.prepareNativeSourceUpdate.mockImplementationOnce(async (input) => {
      latest = view(input);
      throw new Error('lost reply');
    });
    await useAppStore.getState().beginSourceUpdate(['chapter-1']);
    const nonce = useAppStore.getState().sourceUpdatesPending!.input.actionId;
    await useAppStore.getState().beginSourceUpdate(['chapter-1']);
    api.findNativeSourceUpdates.mockResolvedValueOnce({ items: [item(latest)] });
    await useAppStore.getState().checkPendingSourceUpdate();
    expect(api.findNativeSourceUpdates).toHaveBeenLastCalledWith({
      projectPath: '/work',
      actionId: nonce,
      limit: 20,
    });
    expect(api.readNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith({
      operation: latest.operation,
      limit: 20,
    });
    expect(api.prepareNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
    expect(useAppStore.getState().sourceUpdatesPending?.operation).toEqual(latest.operation);
  });
  it('does not wash an unknown start by creating a new action', async () => {
    api.startNativeSourceUpdate.mockRejectedValueOnce(new Error('lost effect acknowledgement'));
    await useAppStore.getState().beginSourceUpdate(['chapter-1']);
    const original = useAppStore.getState().sourceUpdatesPending;
    await useAppStore.getState().beginSourceUpdate(['chapter-1']);
    latest = { ...latest, state: 'recovery' };
    await useAppStore.getState().checkPendingSourceUpdate();
    expect(api.prepareNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(api.startNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().sourceUpdatesView?.operation).toEqual(original?.operation);
    expect(useAppStore.getState().sourceUpdatesView?.state).toBe('recovery');
  });
  it('opens an existing overlapping native action rather than preparing a duplicate', async () => {
    latest = { ...latest, state: 'running' };
    api.findNativeSourceUpdates.mockResolvedValueOnce({ items: [item(latest)] });
    await useAppStore.getState().beginSourceUpdate(['chapter-1']);
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
    expect(useAppStore.getState().sourceUpdatesError).toBe('existingAction');
    expect(useAppStore.getState().sourceUpdatesView?.state).toBe('running');
  });
  it('a stop request keeps the actual running state until the native receipt says otherwise', async () => {
    latest = { ...latest, state: 'running' };
    useAppStore.setState({ sourceUpdatesView: latest });
    const pending = deferred<WorkbenchSourceUpdateView>();
    api.cancelNativeSourceUpdate.mockReturnValueOnce(pending.promise);
    const action = useAppStore.getState().stopSourceUpdate();
    expect(useAppStore.getState().sourceUpdatesView?.state).toBe('running');
    pending.resolve({ ...latest, state: 'stopped' });
    await action;
    expect(useAppStore.getState().sourceUpdatesView?.state).toBe('stopped');
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('never starts a different prepared view with another pending original', async () => {
    const original = latest;
    latest = view({ ...original.packet, actionId: 'other', chapterIds: ['chapter-1'] });
    useAppStore.setState({
      sourceUpdatesView: latest,
      sourceUpdatesPending: {
        input: {
          projectPath: '/work',
          actionId: 'original',
          chapterIds: ['chapter-1'],
          stages: ['index'],
        },
        operation: original.operation,
        packetHash: original.packetHash,
      },
    });
    await useAppStore.getState().continueSourceUpdate();
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('checkbox eligibility needs genuine source, episode mapping and a supported requested stage', () => {
    expect(canUpdateSourceRow(row(), ['index'])).toBe(true);
    expect(canUpdateSourceRow({ ...row(), sourceState: { status: 'unverified' } }, ['index'])).toBe(
      false,
    );
    expect(canUpdateSourceRow({ ...row(), episodeIndex: undefined }, ['index'])).toBe(false);
    expect(canUpdateSourceRow({ ...row(), index: { status: 'unavailable' } }, ['index'])).toBe(
      false,
    );
    expect(canUpdateSourceRow(row(), ['world'])).toBe(false);
  });
  it('an explicit resend retains the original preparation identity and does not automatically start it', async () => {
    api.prepareNativeSourceUpdate.mockRejectedValueOnce(
      new Error('before admission or lost reply'),
    );
    await useAppStore.getState().beginSourceUpdate(['chapter-1']);
    const request = useAppStore.getState().sourceUpdatesPending!.input;
    await useAppStore.getState().resendSourceUpdate();
    expect(api.prepareNativeSourceUpdate.mock.calls.map((call) => call[0])).toEqual([
      request,
      request,
    ]);
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
    expect(useAppStore.getState().sourceUpdatesPending?.operation).toEqual(latest.operation);
  });
  it('resumes the original operation explicitly and releases pending only from its matching typed terminal record', async () => {
    latest = { ...latest, state: 'blocked' };
    useAppStore.setState({ sourceUpdatesView: latest });
    api.startNativeSourceUpdate.mockImplementationOnce(async (input) => {
      latest = {
        ...latest,
        state: 'completed',
        latestResume: { actionId: input.resumeActionId!, state: 'completed' },
      };
      return latest;
    });
    await useAppStore.getState().resumeSourceUpdate();
    expect(api.startNativeSourceUpdate.mock.calls[0]?.[0]).toEqual({
      operation: latest.operation,
      expectedPacketHash: hash,
      resumeActionId: expect.any(String),
    });
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(useAppStore.getState().sourceUpdatesResume).toBeNull();
  });
  it('an old terminal result or another resume cannot clear a lost resume acknowledgement', async () => {
    latest = { ...latest, state: 'blocked' };
    useAppStore.setState({ sourceUpdatesView: latest });
    api.startNativeSourceUpdate.mockRejectedValueOnce(new Error('lost reply'));
    await useAppStore.getState().resumeSourceUpdate();
    const pending = useAppStore.getState().sourceUpdatesResume!;
    await useAppStore.getState().checkPendingSourceUpdate();
    expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
    latest = { ...latest, latestResume: { actionId: 'different', state: 'completed' } };
    await useAppStore.getState().checkPendingSourceUpdate();
    expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
    latest = { ...latest, latestResume: { actionId: pending.actionId, state: 'unfinished' } };
    await useAppStore.getState().checkPendingSourceUpdate();
    expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
    api.startNativeSourceUpdate.mockImplementationOnce(async (input) => {
      latest = { ...latest, latestResume: { actionId: input.resumeActionId!, state: 'blocked' } };
      return latest;
    });
    await useAppStore.getState().resendSourceUpdate();
    expect(api.startNativeSourceUpdate.mock.calls.map((call) => call[0].resumeActionId)).toEqual([
      pending.actionId,
      pending.actionId,
    ]);
    expect(useAppStore.getState().sourceUpdatesResume).toBeNull();
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
});

describe('bounded task history pagination', () => {
  const task = (actionId: string) =>
    item(view({ projectPath: '/work', actionId, chapterIds: ['chapter-1'], stages: ['index'] }));

  it('navigates forward and back through the actual Fluent controls while retaining just one native page', async () => {
    const pages: Record<string, WorkbenchSourceUpdateFindResult> = {
      first: { items: [task('first-a'), task('first-b')], nextCursor: 'opaque-next-1' },
      'opaque-next-1': { items: [task('second')], nextCursor: 'opaque-next-2' },
      'opaque-next-2': { items: [task('third')] },
    };
    api.findNativeSourceUpdates.mockImplementation(
      async (input) => pages[input.cursor ?? 'first']!,
    );
    useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
    render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));
    await waitFor(() => expect(useAppStore.getState().sourceUpdatesTasks).toHaveLength(2));
    expect(screen.getByRole('button', { name: '上一页记录' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '下一页记录' }));
    await waitFor(() =>
      expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('second'),
    );
    fireEvent.click(screen.getByRole('button', { name: '下一页记录' }));
    await waitFor(() =>
      expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('third'),
    );
    expect(useAppStore.getState().sourceUpdatesTasks).toHaveLength(1);
    expect(screen.getByRole('button', { name: '下一页记录' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '上一页记录' }));
    await waitFor(() =>
      expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('second'),
    );
    fireEvent.click(screen.getByRole('button', { name: '上一页记录' }));
    await waitFor(() => expect(useAppStore.getState().sourceUpdatesTasks).toHaveLength(2));
    expect(screen.getByRole('button', { name: '上一页记录' })).toBeDisabled();
    expect(api.findNativeSourceUpdates.mock.calls.map((call) => call[0].cursor)).toEqual([
      undefined,
      'opaque-next-1',
      'opaque-next-2',
      'opaque-next-1',
      undefined,
    ]);
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.cancelNativeSourceUpdate).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'readFailed'] as const)(
    'isolates a history failure and successful retry from an existing %s in the actual Fluent consumer',
    async (error) => {
      api.findNativeSourceUpdates.mockResolvedValueOnce({
        items: [task('first')],
        nextCursor: 'opaque-next',
      });
      useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
      render(<SourceUpdatesWorkspace />);
      fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));
      await waitFor(() =>
        expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('first'),
      );
      await waitFor(() => expect(useAppStore.getState().sourceUpdatesLoading).toBe(false));
      const pending = { operation: latest.operation, packetHash: hash, actionId: 'unknown-resume' };
      act(() => useAppStore.setState({ sourceUpdatesError: error, sourceUpdatesResume: pending }));
      const message =
        error === 'unknown'
          ? '请求结果尚未核实，请先查看原操作。'
          : '无法核对当前资料，请刷新重试。';
      api.findNativeSourceUpdates.mockRejectedValueOnce(new Error('lost history page'));
      fireEvent.click(screen.getByRole('button', { name: '下一页记录' }));
      await screen.findByText('无法读取更新记录，请重试。');
      expect.soft(useAppStore.getState().sourceUpdatesError).toBe(error);
      expect.soft(screen.queryByText(message)).toBeVisible();
      expect(screen.getByText('无法读取更新记录，请重试。')).toBeVisible();
      expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('first');
      expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
      api.findNativeSourceUpdates.mockResolvedValueOnce({ items: [task('second')] });
      fireEvent.click(screen.getByRole('button', { name: '下一页记录' }));
      await waitFor(() =>
        expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('second'),
      );
      expect(useAppStore.getState().sourceUpdatesError).toBe(error);
      expect(screen.getByText(message)).toBeVisible();
      expect(screen.queryByText('无法读取更新记录，请重试。')).not.toBeInTheDocument();
      expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
      expect(api.findNativeSourceUpdates.mock.calls.map((call) => call[0].cursor)).toEqual([
        undefined,
        'opaque-next',
        'opaque-next',
      ]);
      expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
      expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
      expect(api.reconcileNativeSourceUpdate).not.toHaveBeenCalled();
    },
  );

  it('refreshes a failed initial history read through its own Fluent control without re-reading sources or clearing an unknown resume', async () => {
    api.findNativeSourceUpdates.mockRejectedValueOnce(new Error('initial history read failed'));
    useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
    render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));
    await screen.findByText('无法读取更新记录，请重试。');
    await waitFor(() => expect(useAppStore.getState().sourceUpdatesLoading).toBe(false));
    const pending = {
      operation: latest.operation,
      packetHash: hash,
      actionId: 'unknown-initial-resume',
    };
    act(() =>
      useAppStore.setState({ sourceUpdatesError: 'unknown', sourceUpdatesResume: pending }),
    );
    const sourceReads = api.inspectSourceUpdates.mock.calls.length;
    api.findNativeSourceUpdates.mockResolvedValueOnce({ items: [task('history-refreshed')] });
    fireEvent.click(
      within(screen.getByText('无法读取更新记录，请重试。')).getByRole('button', { name: '刷新' }),
    );
    await waitFor(() =>
      expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe(
        'history-refreshed',
      ),
    );
    expect(screen.queryByText('无法读取更新记录，请重试。')).not.toBeInTheDocument();
    expect(screen.getByText('请求结果尚未核实，请先查看原操作。')).toBeVisible();
    expect(useAppStore.getState().sourceUpdatesError).toBe('unknown');
    expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
    expect(api.inspectSourceUpdates).toHaveBeenCalledTimes(sourceReads);
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'readFailed'] as const)(
    'preserves a separate %s error and pending resume when a history read succeeds',
    async (error) => {
      const pending = { operation: latest.operation, packetHash: hash, actionId: 'pending-resume' };
      useAppStore.setState({ sourceUpdatesError: error, sourceUpdatesResume: pending });
      api.findNativeSourceUpdates.mockResolvedValueOnce({ items: [task('history-only')] });
      await useAppStore.getState().loadSourceUpdatesTasks();
      expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('history-only');
      expect(useAppStore.getState().sourceUpdatesError).toBe(error);
      expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
      expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
      expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    },
  );

  it('retains the previous page on a failed continuation and resets navigation on a fresh read', async () => {
    api.findNativeSourceUpdates.mockResolvedValueOnce({
      items: [task('first')],
      nextCursor: 'opaque-next',
    });
    await useAppStore.getState().loadSourceUpdatesTasks();
    api.findNativeSourceUpdates.mockRejectedValueOnce(new Error('lost readonly page'));
    await useAppStore.getState().loadSourceUpdatesTasks(true);
    expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('first');
    expect(useAppStore.getState().sourceUpdatesTasksHasPrevious).toBe(false);
    expect(useAppStore.getState().sourceUpdatesTasksReadFailed).toBe(true);
    api.findNativeSourceUpdates.mockResolvedValueOnce({ items: [task('second')] });
    await useAppStore.getState().loadSourceUpdatesTasks(true);
    expect(api.findNativeSourceUpdates.mock.calls.at(-1)?.[0].cursor).toBe('opaque-next');
    expect(useAppStore.getState().sourceUpdatesTasksHasPrevious).toBe(true);
    expect(useAppStore.getState().sourceUpdatesTasksReadFailed).toBe(false);
    expect(useAppStore.getState().sourceUpdatesError).toBeNull();
    api.findNativeSourceUpdates.mockResolvedValueOnce({ items: [task('new-first')] });
    await useAppStore.getState().loadSourceUpdatesTasks();
    expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('new-first');
    expect(useAppStore.getState().sourceUpdatesTasksHasPrevious).toBe(false);
    await useAppStore.getState().loadPreviousSourceUpdatesTasks();
    expect(api.findNativeSourceUpdates).toHaveBeenCalledTimes(4);
  });

  it('does not restore old rows or previous-page cursors after a project A to B to A switch', async () => {
    api.findNativeSourceUpdates.mockResolvedValueOnce({
      items: [task('first')],
      nextCursor: 'opaque-next',
    });
    await useAppStore.getState().loadSourceUpdatesTasks();
    const reply = deferred<WorkbenchSourceUpdateFindResult>();
    api.findNativeSourceUpdates.mockReturnValueOnce(reply.promise);
    const paging = useAppStore.getState().loadSourceUpdatesTasks(true);
    useAppStore.setState({ currentProject: { ...project, path: '/other', projectId: '00002' } });
    useAppStore.setState({ currentProject: project });
    reply.resolve({ items: [task('late-second')] });
    await paging;
    expect(useAppStore.getState().sourceUpdatesTasks).toEqual([]);
    expect(useAppStore.getState().sourceUpdatesTasksHasPrevious).toBe(false);
    expect(useAppStore.getState().sourceUpdatesTasksCursor).toBeNull();
    expect(useAppStore.getState().sourceUpdatesTasksReadFailed).toBe(false);
    await useAppStore.getState().loadPreviousSourceUpdatesTasks();
    expect(api.findNativeSourceUpdates).toHaveBeenCalledTimes(2);
  });

  it('rejects a non-advancing cursor without growing history or repeating the readonly request', async () => {
    api.findNativeSourceUpdates.mockResolvedValueOnce({
      items: [task('first')],
      nextCursor: 'opaque-next',
    });
    await useAppStore.getState().loadSourceUpdatesTasks();
    api.findNativeSourceUpdates.mockResolvedValueOnce({
      items: [task('second')],
      nextCursor: 'opaque-next',
    });
    await useAppStore.getState().loadSourceUpdatesTasks(true);
    await useAppStore.getState().loadSourceUpdatesTasks(true);
    expect(api.findNativeSourceUpdates).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().sourceUpdatesTasks[0]?.packet.actionId).toBe('second');
    expect(useAppStore.getState().sourceUpdatesTasks).toHaveLength(1);
    expect(useAppStore.getState().sourceUpdatesTasksReadFailed).toBe(true);
    expect(useAppStore.getState().sourceUpdatesError).toBeNull();
  });
});

describe('historical stage receipts in the actual Fluent workspace', () => {
  it('does not label another history task unfinished while an exact resume is pending or loses its receipt', async () => {
    latest = {
      ...latest,
      state: 'blocked',
      lastResult: {
        actionId: 'original',
        entryId: '7',
        kind: 'initial',
        state: 'blocked',
        stages: [{ chapterId: 'chapter-1', stage: 'index', outcome: 'failed' }],
      },
    };
    useAppStore.setState({ sourceUpdatesView: latest });
    const reply = deferred<void>();
    api.startNativeSourceUpdate.mockImplementationOnce(async () => {
      await reply.promise;
      throw new Error('lost resume receipt');
    });
    const resuming = useAppStore.getState().resumeSourceUpdate();
    const pending = useAppStore.getState().sourceUpdatesResume!;
    try {
      useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
      render(<SourceUpdatesWorkspace />);
      fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));
      expect(
        within(screen.getByRole('region', { name: '上次环节回执' })).getByRole('status'),
      ).toHaveTextContent('上次');
      const other = view(
        {
          projectPath: '/work',
          actionId: 'other-history',
          chapterIds: ['chapter-1'],
          stages: ['index'],
        },
        'completed',
      );
      other.lastResult = {
        actionId: 'other-history',
        entryId: '8',
        kind: 'initial',
        state: 'completed',
        stages: [{ chapterId: 'chapter-1', stage: 'index', outcome: 'rebuilt' }],
      };
      api.readNativeSourceUpdate.mockResolvedValueOnce(other);
      await act(async () => {
        await useAppStore.getState().viewSourceUpdate(item(other));
      });
      const receipt = within(screen.getByRole('region', { name: '上次环节回执' }));
      expect(receipt.getByText(/other-history/)).toBeInTheDocument();
      expect(receipt.queryByRole('status')).not.toBeInTheDocument();
      expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
      expect(useAppStore.getState().sourceUpdatesBusy).toBe(true);
    } finally {
      await act(async () => {
        reply.resolve();
        await resuming;
      });
    }
    expect(
      within(screen.getByRole('region', { name: '上次环节回执' })).queryByRole('status'),
    ).not.toBeInTheDocument();
    expect(useAppStore.getState().sourceUpdatesResume).toBe(pending);
    expect(useAppStore.getState().sourceUpdatesError).toBe('unknown');
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.startNativeSourceUpdate).toHaveBeenCalledTimes(1);
  });
  async function openReceipt() {
    useAppStore.setState({ sourceUpdatesView: latest });
    useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
    render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));
    return within(await screen.findByRole('region', { name: '上次环节回执' }));
  }

  it('keeps an actual rebuilt receipt and its historical partial qualification after current data changes', async () => {
    latest = {
      ...latest,
      state: 'completed',
      lastResult: {
        actionId: 'original',
        entryId: '7',
        kind: 'initial',
        state: 'completed',
        stages: [
          {
            chapterId: 'chapter-1',
            stage: 'index',
            outcome: 'rebuilt',
            qualification: { status: 'partial', detail: 'FTS rebuilt; embedding was not admitted' },
          },
        ],
      },
    };
    api.inspectSourceUpdates.mockResolvedValue({
      projectPath: '/work',
      work,
      checkedAtMs: 2,
      items: [{ ...row(), index: { status: 'current' } }],
    });
    const receipt = await openReceipt();
    await waitFor(() =>
      expect(useAppStore.getState().sourceUpdatesRows['chapter-1']?.index.status).toBe('current'),
    );
    expect(receipt.getByText('已执行重建')).toBeInTheDocument();
    expect(receipt.getByText('部分完成')).toBeInTheDocument();
    fireEvent.click(
      receipt.getByRole('button', { name: translate('zh-CN', 'sourceUpdates.resultDetail') }),
    );
    expect(receipt.getByText('FTS rebuilt; embedding was not admitted')).toBeInTheDocument();
    expect(receipt.getAllByRole('listitem')).toHaveLength(1);
    expect(
      useAppStore.getState().sourceUpdatesView?.lastResult?.stages[0]?.qualification?.status,
    ).toBe('partial');
  });

  it('labels the older receipt during an unfinished resume and invents no rows for other requested stages', async () => {
    latest = view(
      {
        projectPath: '/work',
        actionId: 'original',
        chapterIds: ['chapter-1'],
        stages: ['world', 'summary', 'index'],
      },
      'recovery',
    );
    latest = {
      ...latest,
      latestResume: { actionId: 'resume-2', state: 'unfinished' },
      lastResult: {
        actionId: 'original',
        entryId: '7',
        kind: 'initial',
        state: 'blocked',
        stages: [
          {
            chapterId: 'chapter-1',
            stage: 'world',
            outcome: 'failed',
            detail: 'The world extraction failed',
          },
        ],
      },
    };
    const receipt = await openReceipt();
    expect(receipt.getByRole('status')).toHaveTextContent('上次');
    expect(receipt.getByText(/original/)).toBeInTheDocument();
    expect(receipt.queryByText(/resume-2/)).not.toBeInTheDocument();
    expect(receipt.getAllByRole('listitem')).toHaveLength(1);
    expect(receipt.getByText('执行未成功')).toBeInTheDocument();
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });

  it('shows unknown receipts instead of deriving stage success from overall completion or raw facts', async () => {
    latest = {
      ...latest,
      state: 'completed',
      facts: [
        {
          kind: 'entry',
          key: '7',
          conversationId: '1',
          raw: { stage: 'index', outcome: 'rebuilt' },
        },
      ],
    };
    const receipt = await openReceipt();
    expect(receipt.queryAllByRole('listitem')).toHaveLength(0);
    expect(receipt.queryByText('已执行重建')).not.toBeInTheDocument();
    expect(receipt.getByText(/尚无/)).toHaveTextContent('待核实');
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
});

// CR2 regression: source qualification can become stale while the original
// native accounting stays settled. Read through the real API parser and store;
// renderer assertions must not substitute execution completion for qualification.
describe('readonly axis usage in the existing task details', () => {
  function axisView(actionId = 'original'): SourceUpdateReadView {
    const value = view(
      { projectPath: project.path, actionId, chapterIds: ['chapter-1'], stages: ['world'] },
      'completed',
    );
    const modelRef = { keyId: 'test-key', modelId: 'test-model' };
    value.packet.budget = { planId: 'test-plan', ceilingTokens: 100 };
    value.packet.models = [
      { role: 'test-extractor', modelRef, fallbacks: [], selectionSha256: hash },
    ];
    value.packet.steps = worldPatchAxisSchema.options.map((axis) => ({
      id: `step-${axis}`,
      chapterId: 'chapter-1',
      episodeId: 'episode-chapter-1',
      stage: 'world',
      axis,
      role: 'test-extractor',
      invocationKey: `invocation-${axis}`,
      attempt: 1,
      systemSha256: hash,
      inputSha256: hash,
    }));
    value.lastResult = {
      actionId,
      entryId: '7',
      kind: 'initial',
      state: 'completed',
      stages: [
        {
          chapterId: 'chapter-1',
          stage: 'world',
          outcome: 'rebuilt',
          qualification: { status: 'current' },
        },
      ],
    };
    const groups = value.packet.steps.map((step) => ({
      callKey: step.invocationKey,
      totalTokens: 3,
      calls: 1,
      heldTokens: 0,
      hasUnknown: false,
      hasViolation: false,
      attempts: [
        {
          attemptId: `attempt-${step.axis}`,
          conversationId: '1',
          taskId: `task-${step.axis}`,
          phase: 'world',
          modelRef,
          providerId: 'test-provider',
          status: 'settled',
          tokens: 3,
          usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
          reservedTokens: 3,
          heldTokens: 0,
        },
      ],
    }));
    return {
      ...value,
      axisUsage: {
        projection: 'native-axis-usage',
        operation: value.operation,
        chapterId: 'chapter-1',
        packetHash: hash,
        coverage: 'incomplete',
        sourceQualifications: [],
        gaps: [],
        unattributedCallKeys: [],
        rows: value.packet.steps.map((step, i) => ({
          stepId: step.id,
          chapterId: step.chapterId,
          episodeId: step.episodeId,
          axis: step.axis,
          invocationKey: step.invocationKey,
          qualification: 'stale',
          accounting: 'settled',
          nativeCalls: [groups[i]!],
          gaps: ['source-not-current'],
          completedAnswer: {
            stepId: step.id,
            invocationKey: step.invocationKey,
            conversationId: '1',
            nativeEntryId: String(i + 10),
            inputSha256: hash,
            systemSha256: hash,
            outputSha256: hash,
          },
        })),
        nativeUsage: {
          operations: [value.operation],
          complete: true,
          totalTokens: 15,
          calls: 5,
          estimated: false,
          heldTokens: 0,
          hasUnknown: false,
          hasViolation: false,
          byCallKey: groups,
        },
      },
    };
  }
  async function openAxisDetails() {
    await useAppStore.getState().viewSourceUpdate(item(latest));
    useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
    render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));
    return within(screen.getByRole('region', { name: '五轴来源资格与历史用量' }));
  }
  function expectNoExecution() {
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.reconcileNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.cancelNativeSourceUpdate).not.toHaveBeenCalled();
  }
  it('shows all five stale axes with settled historical calls and the original completed receipt', async () => {
    latest = axisView();
    const area = await openAxisDetails();
    const rows = within(area.getByRole('list', { name: '每轴诊断' })).getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    for (const [i, axis] of worldPatchAxisSchema.options.entries()) {
      const axisRow = within(rows[i]!);
      expect(rows[i]).toHaveAccessibleName(translate('zh-CN', `worldState.axisLabels.${axis}`));
      expect(axisRow.getByText('来源或配方已变化（过时）')).toBeInTheDocument();
      expect(axisRow.getByText('已结算')).toBeInTheDocument();
      expect(axisRow.getByText('诊断缺口：来源已变化')).toBeInTheDocument();
      fireEvent.click(axisRow.getByText('原生调用明细（1 组）'));
      expect(axisRow.getByText(`调用组：invocation-${axis}`)).toBeVisible();
      expect(axisRow.getByText(new RegExp(`attempt-${axis}`))).toHaveTextContent(
        '原生状态：settled',
      );
      expect(axisRow.getByText(/本调用组/)).toHaveTextContent('已记录 3 tokens · 1 次调用');
    }
    expect(area.getByText(/本次轴诊断/)).toHaveTextContent('chapter-1');
    expect(area.getByText(/历史已结算用量仍保留/)).toBeInTheDocument();
    const receipt = within(screen.getByRole('region', { name: '上次环节回执' }));
    expect(receipt.getByText('已执行重建')).toBeInTheDocument();
    expect(receipt.getByText(/回执所属请求/)).toHaveTextContent('original');
    expect(useAppStore.getState().sourceUpdatesView?.state).toBe('completed');
    expectNoExecution();
  });
  it('keeps a completed base view without a diagnostic honestly pending rather than current or zero', async () => {
    latest = { ...latest, state: 'completed' };
    const area = await openAxisDetails();
    expect(area.getByRole('status')).toHaveTextContent('待核对');
    expect(area.queryByRole('list', { name: '每轴诊断' })).not.toBeInTheDocument();
    expect(area.queryByText('当前有效')).not.toBeInTheDocument();
    expect(area.queryByText('0')).not.toBeInTheDocument();
    expectNoExecution();
  });
  it('shows the operation totals directly including transport usage outside a single axis', async () => {
    latest = axisView();
    const usage = latest.axisUsage!.nativeUsage!;
    latest.axisUsage!.nativeUsage = {
      ...usage,
      byCallKey: [
        ...usage.byCallKey,
        {
          callKey: 'outer-transport',
          totalTokens: 7,
          calls: 1,
          heldTokens: 4,
          hasUnknown: true,
          hasViolation: false,
          attempts: [],
        },
      ],
      totalTokens: 22,
      calls: 6,
      heldTokens: 4,
      hasUnknown: true,
      estimated: true,
    };
    latest.axisUsage!.unattributedCallKeys = ['outer-transport'];
    latest.axisUsage!.gaps = ['unattributed-native-calls'];
    const area = await openAxisDetails();
    const total = within(area.getByRole('region', { name: '原操作总用量' }));
    for (const [label, expected] of [
      ['已记录 tokens', '22'],
      ['调用次数', '6'],
      ['保留 tokens', '4'],
      ['含未知用量', '是，待核对'],
    ]) {
      expect(total.getByText(label).nextElementSibling).toHaveTextContent(expected);
    }
    expect(total.getByText(/不另相加或重复计费/)).toBeInTheDocument();
    expect(total.getByText(/含估算/)).toBeInTheDocument();
    for (const button of area.getAllByRole('button', { name: '原生调用明细（1 组）' }))
      fireEvent.click(button);
    expect(area.getAllByText(/本调用组 · 已记录 3 tokens/)).toHaveLength(5);
    fireEvent.click(total.getByText('未归属到本章轴的调用组'));
    expect(total.getByText('outer-transport')).toBeVisible();
    expectNoExecution();
  });
  it('leaves unavailable accounting and absent operation usage pending without invented zero totals', async () => {
    latest = axisView();
    const diagnostic = latest.axisUsage!;
    diagnostic.nativeUsage = undefined;
    diagnostic.gaps = ['native-usage-unavailable'];
    diagnostic.rows = diagnostic.rows.map(({ completedAnswer: _answer, ...axis }) => ({
      ...axis,
      nativeCalls: [],
      accounting: 'unavailable',
      qualification: 'unverified',
      gaps: ['native-usage-unavailable'],
    }));
    const area = await openAxisDetails();
    expect(area.getAllByText('未核实')).toHaveLength(5);
    expect(area.getAllByText('无法读取，待核对')).toHaveLength(5);
    const total = within(area.getByRole('region', { name: '原操作总用量' }));
    expect(total.getByText(/暂无可核对/)).toBeInTheDocument();
    expect(total.queryByText('0')).not.toBeInTheDocument();
    expectNoExecution();
  });
  it('refreshes only by reading the same original operation without starting or resuming', async () => {
    latest = axisView();
    await openAxisDetails();
    api.readNativeSourceUpdate.mockClear();
    fireEvent.click(screen.getAllByRole('button', { name: '刷新' }).at(-1)!);
    await waitFor(() => expect(api.readNativeSourceUpdate).toHaveBeenCalledTimes(1));
    expect(api.readNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith({
      operation: latest.operation,
      limit: 20,
    });
    expectNoExecution();
  });
  it('withdraws a previous diagnostic after a rejected read and retains the original historical receipt', async () => {
    latest = axisView();
    const area = await openAxisDetails();
    const malformed = {
      ...latest,
      axisUsage: { ...latest.axisUsage!, chapterId: 'other-chapter' },
    };
    api.readNativeSourceUpdate.mockResolvedValueOnce(malformed);
    await act(async () => {
      await useAppStore.getState().refreshSourceUpdate();
    });
    expect(useAppStore.getState().sourceUpdatesError).toBe('readFailed');
    expect(area.getByRole('status')).toHaveTextContent('待核对');
    expect(area.queryByRole('list', { name: '每轴诊断' })).not.toBeInTheDocument();
    expect(useAppStore.getState().sourceUpdatesView?.lastResult?.actionId).toBe('original');
    await act(async () => {
      await useAppStore.getState().refreshSourceUpdate();
    });
    expect(useAppStore.getState().sourceUpdatesError).toBeNull();
    expect(area.getAllByText('已结算')).toHaveLength(5);
    expectNoExecution();
  });
  it('discards late axis details across a project A to B to A switch', async () => {
    latest = axisView();
    const pending = deferred<SourceUpdateReadView>();
    api.readNativeSourceUpdate.mockReturnValueOnce(pending.promise);
    const read = useAppStore.getState().viewSourceUpdate(item(latest));
    useAppStore.setState({ currentProject: { ...project, path: '/other' } });
    useAppStore.setState({ currentProject: project });
    pending.resolve(latest);
    await read;
    expect(useAppStore.getState().sourceUpdatesView).toBeNull();
    expectNoExecution();
  });
  it('translates every diagnostic gap and status in both existing locales', () => {
    const keys = [
      ...sourceUpdateAxisUsageGapSchema.options.map((value) => `gapLabels.${value}`),
      ...['current', 'stale', 'unverified', 'cancelled', 'partial', 'missing'].map(
        (value) => `qualifications.${value}`,
      ),
      ...['settled', 'unknown', 'not-recorded', 'unavailable'].map(
        (value) => `accountings.${value}`,
      ),
      ...['qualified', 'incomplete', 'no-axis-steps'].map((value) => `coverage.${value}`),
      'unknown.yes',
      'unknown.no',
    ];
    for (const locale of ['zh-CN', 'en-US'])
      for (const suffix of keys) {
        const key = `sourceUpdates.axisUsage.${suffix}`;
        expect(translate(locale, key)).not.toBe(key);
      }
  });

  // AXUI-CHECK-01: the pending verification entry point also reads the native
  // view. A failed read withdraws only its own current diagnostic, not receipts
  // or a newly selected operation/project/pending identity.
  function armPending(path: 'resume' | 'prepare') {
    const current = useAppStore.getState().sourceUpdatesView!;
    if (path === 'resume')
      useAppStore.setState({
        sourceUpdatesResume: {
          operation: current.operation,
          packetHash: current.packetHash,
          actionId: 'pending-resume',
        },
      });
    else
      useAppStore.setState({
        sourceUpdatesPending: {
          operation: current.operation,
          packetHash: current.packetHash,
          input: {
            projectPath: current.operation.projectPath,
            actionId: current.packet.actionId,
            chapterIds: current.packet.selections.map((selection) => selection.chapterId),
            stages: current.packet.stages,
          },
        },
      });
    return pendingIdentity(path);
  }
  function pendingIdentity(path: 'resume' | 'prepare') {
    const state = useAppStore.getState();
    return path === 'resume' ? state.sourceUpdatesResume : state.sourceUpdatesPending;
  }
  async function expectPendingFailure(path: 'resume' | 'prepare', failure: 'api' | 'parser') {
    latest = { ...axisView(), state: 'recovery' };
    const area = await openAxisDetails();
    const before = useAppStore.getState().sourceUpdatesView!;
    const pending = armPending(path);
    expect(area.getAllByText('已结算')).toHaveLength(5);
    api.readNativeSourceUpdate.mockClear();
    if (failure === 'api')
      api.readNativeSourceUpdate.mockRejectedValueOnce(new Error('pending read unavailable'));
    else
      api.readNativeSourceUpdate.mockResolvedValueOnce({
        ...latest,
        axisUsage: { ...latest.axisUsage!, chapterId: 'another-chapter' },
      });
    await act(async () => {
      await useAppStore.getState().checkPendingSourceUpdate();
    });
    const failed = useAppStore.getState();
    expect(api.readNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith({
      operation: before.operation,
      limit: 20,
    });
    expect(failed.sourceUpdatesError).toBe('unknown');
    expect(failed.sourceUpdatesView?.axisUsage).toBeUndefined();
    expect(failed.sourceUpdatesView?.lastResult).toBe(before.lastResult);
    expect(failed.sourceUpdatesView?.operation).toBe(before.operation);
    expect(failed.sourceUpdatesView?.packetHash).toBe(before.packetHash);
    expect(pendingIdentity(path)).toBe(pending);
    expect(failed.sourceUpdatesControlBusy).toBe(false);
    expect(area.getByRole('status')).toHaveTextContent('待核对');
    expect(area.queryByRole('list', { name: '每轴诊断' })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: '上次环节回执' })).getByText(/回执所属请求/),
    ).toHaveTextContent('original');
    expectNoExecution();
    await act(async () => {
      await useAppStore.getState().checkPendingSourceUpdate();
    });
    expect(area.getAllByText('已结算')).toHaveLength(5);
    expect(useAppStore.getState().sourceUpdatesError).toBeNull();
    expectNoExecution();
  }
  it.each(['resume', 'prepare'] as const)(
    'withdraws only the %s pending diagnostic after API read rejection and restores it on read',
    async (path) => {
      await expectPendingFailure(path, 'api');
    },
  );
  it.each(['resume', 'prepare'] as const)(
    'withdraws only the %s pending diagnostic after parser rejection and retains its receipt',
    async (path) => {
      await expectPendingFailure(path, 'parser');
    },
  );
  it.each(['resume', 'prepare'] as const)(
    'keeps a newly selected operation diagnostic when the old %s verification fails',
    async (path) => {
      latest = { ...axisView(), state: 'recovery' };
      await openAxisDetails();
      const pending = armPending(path);
      const release = deferred<void>();
      api.readNativeSourceUpdate.mockImplementationOnce(async () => {
        await release.promise;
        throw new Error('old pending read failed');
      });
      const checking = useAppStore.getState().checkPendingSourceUpdate();
      const other = axisView();
      other.operation = {
        ...other.operation,
        sessionId: 'other-operation',
        originalRequestId: 'other-operation#1',
      };
      other.packet.actionId = 'other-operation';
      other.lastResult = { ...other.lastResult!, actionId: 'other-operation' };
      other.axisUsage!.operation = other.operation;
      other.axisUsage!.nativeUsage = {
        ...other.axisUsage!.nativeUsage!,
        operations: [other.operation],
      };
      api.readNativeSourceUpdate.mockResolvedValueOnce(other);
      await act(async () => {
        await useAppStore.getState().viewSourceUpdate(item(other));
      });
      const selected = useAppStore.getState().sourceUpdatesView;
      await act(async () => {
        release.resolve();
        await checking;
      });
      expect(useAppStore.getState().sourceUpdatesView).toBe(selected);
      expect(selected?.axisUsage).toBeDefined();
      expect(selected?.operation.originalRequestId).toBe('other-operation#1');
      expect(pendingIdentity(path)).toBe(pending);
      expect(useAppStore.getState().sourceUpdatesError).toBeNull();
      expectNoExecution();
    },
  );
  it.each(['resume', 'prepare'] as const)(
    'ignores a late %s verification failure across project A to B to A',
    async (path) => {
      latest = { ...axisView(), state: 'recovery' };
      await openAxisDetails();
      armPending(path);
      const release = deferred<void>();
      api.readNativeSourceUpdate.mockImplementationOnce(async () => {
        await release.promise;
        throw new Error('old project read failed');
      });
      const checking = useAppStore.getState().checkPendingSourceUpdate();
      act(() =>
        useAppStore.setState({
          currentProject: { ...project, projectId: '00002', path: '/other-work' },
        }),
      );
      expect(useAppStore.getState().sourceUpdatesView).toBeNull();
      expect(pendingIdentity(path)).toBeNull();
      act(() => useAppStore.setState({ currentProject: project }));
      await act(async () => {
        await useAppStore.getState().viewSourceUpdate(item(latest));
      });
      const current = useAppStore.getState().sourceUpdatesView;
      await act(async () => {
        release.resolve();
        await checking;
      });
      expect(useAppStore.getState().sourceUpdatesView).toBe(current);
      expect(current?.axisUsage).toBeDefined();
      expect(pendingIdentity(path)).toBeNull();
      expect(useAppStore.getState().sourceUpdatesError).toBeNull();
      expectNoExecution();
    },
  );
  it.each(['resume', 'prepare'] as const)(
    'ignores an obsolete %s verification failure after its pending identity changes',
    async (path) => {
      latest = { ...axisView(), state: 'recovery' };
      await openAxisDetails();
      armPending(path);
      const before = useAppStore.getState().sourceUpdatesView;
      const release = deferred<void>();
      api.readNativeSourceUpdate.mockImplementationOnce(async () => {
        await release.promise;
        throw new Error('obsolete read failed');
      });
      const checking = useAppStore.getState().checkPendingSourceUpdate();
      if (path === 'resume')
        useAppStore.setState({
          sourceUpdatesResume: {
            ...useAppStore.getState().sourceUpdatesResume!,
            actionId: 'replacement-resume',
          },
          sourceUpdatesError: 'sourceChanged',
        });
      else
        useAppStore.setState({
          sourceUpdatesPending: {
            ...useAppStore.getState().sourceUpdatesPending!,
            input: {
              ...useAppStore.getState().sourceUpdatesPending!.input,
              actionId: 'replacement-prepare',
            },
          },
          sourceUpdatesError: 'sourceChanged',
        });
      const replacement = pendingIdentity(path);
      await act(async () => {
        release.resolve();
        await checking;
      });
      expect(useAppStore.getState().sourceUpdatesView).toBe(before);
      expect(before?.axisUsage).toBeDefined();
      expect(pendingIdentity(path)).toBe(replacement);
      expect(useAppStore.getState().sourceUpdatesError).toBe('sourceChanged');
      expectNoExecution();
    },
  );
  // Closure CR34/35/36: order every diagnostic read using the existing viewRead
  // sequence, and keep failed operations and later action feedback independent.
  it('retains displayed A diagnostics and historical receipt when selecting B fails', async () => {
    latest = axisView();
    const area = await openAxisDetails();
    const before = useAppStore.getState().sourceUpdatesView!;
    api.readNativeSourceUpdate.mockRejectedValueOnce(new Error('B read unavailable'));
    await act(async () => {
      await useAppStore.getState().viewSourceUpdate(item(axisView('operation-B')));
    });
    expect(useAppStore.getState().sourceUpdatesError).toBe('readFailed');
    expect(useAppStore.getState().sourceUpdatesView).toBe(before);
    expect(before.axisUsage).toBeDefined();
    expect(area.getAllByText('已结算')).toHaveLength(5);
    expect(
      within(screen.getByRole('region', { name: '上次环节回执' })).getByText(/回执所属请求/),
    ).toHaveTextContent('original');
    expectNoExecution();
  });
  it.each(['resume', 'prepare'] as const)(
    'preserves newer same-operation refresh after an older %s verification fails',
    async (path) => {
      latest = { ...axisView(), state: 'recovery' };
      const area = await openAxisDetails();
      const pending = armPending(path);
      const release = deferred<void>();
      api.readNativeSourceUpdate.mockImplementationOnce(async () => {
        await release.promise;
        throw new Error('older verification failed');
      });
      const checking = useAppStore.getState().checkPendingSourceUpdate();
      await act(async () => {
        await useAppStore.getState().refreshSourceUpdate();
      });
      const refreshed = useAppStore.getState().sourceUpdatesView;
      expect(refreshed?.axisUsage).toBeDefined();
      await act(async () => {
        release.resolve();
        await checking;
      });
      expect(useAppStore.getState().sourceUpdatesView).toBe(refreshed);
      expect(useAppStore.getState().sourceUpdatesError).toBeNull();
      expect(area.getAllByText('已结算')).toHaveLength(5);
      expect(pendingIdentity(path)).toBe(pending);
      expectNoExecution();
    },
  );
  it.each(['resume', 'prepare'] as const)(
    'does not replace selected B with an older successful %s verification of A',
    async (path) => {
      latest = { ...axisView(), state: 'recovery' };
      await openAxisDetails();
      const pending = armPending(path);
      const release = deferred<SourceUpdateReadView>();
      api.readNativeSourceUpdate.mockReturnValueOnce(release.promise);
      const checking = useAppStore.getState().checkPendingSourceUpdate();
      const other = axisView('operation-B');
      api.readNativeSourceUpdate.mockResolvedValueOnce(other);
      await act(async () => {
        await useAppStore.getState().viewSourceUpdate(item(other));
      });
      const selected = useAppStore.getState().sourceUpdatesView;
      await act(async () => {
        release.resolve(latest);
        await checking;
      });
      expect(useAppStore.getState().sourceUpdatesView).toBe(selected);
      expect(selected?.operation.originalRequestId).toBe('operation-B#1');
      expect(selected?.axisUsage).toBeDefined();
      expect(useAppStore.getState().sourceUpdatesError).toBeNull();
      expect(pendingIdentity(path)).toBe(pending);
      expectNoExecution();
    },
  );
  it.each(['found', 'rejected'] as const)(
    'ignores a stale prepare discovery outcome (%s) before further reads or feedback',
    async (outcome) => {
      latest = { ...axisView(), state: 'recovery' };
      await openAxisDetails();
      armPending('prepare');
      useAppStore.setState({
        sourceUpdatesPending: { input: useAppStore.getState().sourceUpdatesPending!.input },
      });
      const pending = pendingIdentity('prepare');
      const release = deferred<void>();
      const { axisUsage: _usage, ...history } = latest;
      api.findNativeSourceUpdates.mockImplementationOnce(async () => {
        await release.promise;
        if (outcome === 'rejected') throw new Error('old discovery failed');
        return { items: [item(history)] };
      });
      api.readNativeSourceUpdate.mockClear();
      const checking = useAppStore.getState().checkPendingSourceUpdate();
      const other = axisView('operation-B');
      api.readNativeSourceUpdate.mockResolvedValueOnce(other);
      await act(async () => {
        await useAppStore.getState().viewSourceUpdate(item(other));
      });
      const selected = useAppStore.getState().sourceUpdatesView;
      await act(async () => {
        release.resolve();
        await checking;
      });
      expect(api.readNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith({
        operation: other.operation,
        limit: 20,
      });
      expect(useAppStore.getState().sourceUpdatesView).toBe(selected);
      expect(useAppStore.getState().sourceUpdatesError).toBeNull();
      expect(pendingIdentity('prepare')).toBe(pending);
      expectNoExecution();
    },
  );
  it.each(['refresh', 'resume', 'prepare'] as const)(
    'preserves a later action failure when the earlier %s read succeeds',
    async (path) => {
      latest = { ...axisView(), state: 'recovery' };
      await openAxisDetails();
      if (path !== 'refresh') armPending(path);
      const before = useAppStore.getState().sourceUpdatesView;
      useAppStore.setState({ sourceUpdatesError: 'unknown' });
      const release = deferred<SourceUpdateReadView>();
      api.readNativeSourceUpdate.mockReturnValueOnce(release.promise);
      const reading =
        path === 'refresh'
          ? useAppStore.getState().refreshSourceUpdate()
          : useAppStore.getState().checkPendingSourceUpdate();
      expect(useAppStore.getState().sourceUpdatesError).toBeNull();
      if (path === 'refresh') {
        saveProject.mockResolvedValueOnce({ ok: false });
        await act(async () => {
          await useAppStore.getState().beginSourceUpdate(['chapter-1']);
        });
      } else {
        api.inspectSourceUpdates.mockRejectedValueOnce(new Error('later source inspection failed'));
        await act(async () => {
          await useAppStore.getState().loadSourceUpdatesRows(['chapter-1']);
        });
      }
      const error = path === 'refresh' ? 'saveFailed' : 'readFailed';
      expect(useAppStore.getState().sourceUpdatesError).toBe(error);
      await act(async () => {
        release.resolve(latest);
        await reading;
      });
      expect(useAppStore.getState().sourceUpdatesView).not.toBe(before);
      expect(useAppStore.getState().sourceUpdatesView?.axisUsage).toBeDefined();
      expect(useAppStore.getState().sourceUpdatesError).toBe(error);
      expectNoExecution();
    },
  );
});

describe('actual Fluent A/B workspace interactions', () => {
  it('uses the same manuscript ordinal for sparse episode indexes and keeps missing historical sources identifiable', async () => {
    useAppStore.setState({ novelChapters: [chapter('chapter-1', 2)] });
    latest = view(
      {
        projectPath: project.path,
        actionId: 'sparse-history',
        chapterIds: ['chapter-1', 'removed-chapter'],
        stages: ['index'],
      },
      'blocked',
    );
    latest.packet.selections[0]!.episodeIndex = 40;
    latest.packet.selections[1]!.episodeIndex = 1001;
    const originalPacket = structuredClone(latest.packet);
    useAppStore.setState({ sourceUpdatesView: latest });
    useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
    const { container } = render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));
    const scope = container.querySelector('.source-updates-detail .source-updates-scope');
    await waitFor(() => expect(scope).toHaveTextContent('第 3 章'));
    expect(scope).toHaveTextContent('原章节（当前无法定位）');
    expect(scope).toHaveTextContent('removed-chapter');
    expect(
      screen.getByText('当前章号和标题仅用于定位，任务原有来源保持不变。'),
    ).toBeInTheDocument();
    act(() =>
      useAppStore.setState({
        novelChapters: [{ ...chapter('chapter-1', 7), title: 'Renamed chapter' }],
      }),
    );
    expect(scope).toHaveTextContent('第 8 章');
    expect(scope).toHaveTextContent('Renamed chapter');
    expect(useAppStore.getState().sourceUpdatesView?.packet).toEqual(originalPacket);
    expect(scope).not.toHaveTextContent('第 41 章');
    expect(scope).not.toHaveTextContent('第 1002 章');
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('clears selected rows after a filter change without an action side effect', async () => {
    useAppStore.getState().showSourceUpdates('batch');
    render(<SourceUpdatesWorkspace />);
    await waitFor(() => expect(api.inspectSourceUpdates).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择第 1 章' }));
    expect(useAppStore.getState().sourceUpdatesSelected).toEqual(['chapter-1']);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索章节' }), {
      target: { value: 'Title' },
    });
    expect(useAppStore.getState().sourceUpdatesSelected).toEqual([]);
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('opens native task history even when no source detail is open, then returns to the same source tab', async () => {
    useAppStore.getState().showSourceUpdates('batch', 'chapter-1');
    render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: '更新记录' }));
    expect(screen.getByRole('tab', { name: '更新任务' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Title chapter-1/ }));
    expect(screen.getByRole('tab', { name: '来源' })).toHaveAttribute('aria-selected', 'true');
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('discards a late catalog response after project A→B→A', async () => {
    const pending = deferred<Awaited<ReturnType<SourceUpdateDesktopApi['inspectSourceUpdates']>>>();
    api.inspectSourceUpdates.mockReturnValueOnce(pending.promise);
    const read = useAppStore.getState().loadSourceUpdatesRows(['chapter-1']);
    act(() => {
      useAppStore.setState({ currentProject: { ...project, path: '/other' } });
      useAppStore.setState({ currentProject: project });
    });
    pending.resolve({ projectPath: '/work', work, checkedAtMs: 1, items: [row()] });
    await read;
    expect(useAppStore.getState().sourceUpdatesRows).toEqual({});
  });
});
