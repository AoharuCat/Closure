// Renderer transport/editor tests. Genuine publisher acceptance is proven by the shell navigation fixture.
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SourceRef } from '@closure/shared-contracts';
import type {
  PromiseWorkspaceOpenSourceInput,
  PromiseWorkspaceOpenSourceResult,
  PromiseWorkspaceSourceTarget,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import type { FileTab } from '../src/shared/store/fileTabsSlice';
import { locatePromiseOccurrence, promiseWorkspaceApi } from '../src/shared/api/promiseWorkspace';
import { TextFileEditor } from '../src/features/editor/TextFileEditor';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';

const store = vi.hoisted(() => {
  type State = {
    currentProject: { path: string; name: string } | null;
    openFiles: { path: string; content: string; savedContent: string }[];
    openFile: ReturnType<typeof vi.fn>;
    updateFileContent: ReturnType<typeof vi.fn>;
    updateFileViewport: ReturnType<typeof vi.fn>;
    clearFileReveal: ReturnType<typeof vi.fn>;
    spellCheck: boolean;
    findRequest: null;
  };
  const state: State = {
    currentProject: null,
    openFiles: [],
    openFile: vi.fn(),
    updateFileContent: vi.fn(),
    updateFileViewport: vi.fn(),
    clearFileReveal: vi.fn(),
    spellCheck: false,
    findRequest: null,
  };
  const listeners = new Set<(state: State) => void>();
  return { state, listeners };
});
vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: Object.assign(
    (selector: (state: typeof store.state) => unknown) => selector(store.state),
    {
      getState: () => store.state,
      subscribe: (listener: (state: typeof store.state) => void) => {
        store.listeners.add(listener);
        return () => {
          store.listeners.delete(listener);
        };
      },
    },
  ),
}));
vi.mock('../src/features/editor/file-editor/EditorStatusBar', () => ({
  EditorStatusBar: () => null,
}));
vi.mock('../src/features/editor/file-editor/MarkdownEditor', () => ({
  MarkdownEditor: () => <div data-testid="ordinary-rich-editor" />,
}));
vi.mock('../src/features/editor/file-editor/ReadOnlyPreview', () => ({
  ReadOnlyPreview: () => <div data-testid="readonly-project" />,
}));

const source: SourceRef = {
  work: { namespace: 'project', registryId: '10000', workId: 'transport-fixture' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '7',
  contentHash: 'a'.repeat(64),
};
const request: PromiseWorkspaceOpenSourceInput = {
  projectDir: '/project-A',
  expectedSource: source,
  promiseId: 'p',
  occurrenceId: 'accepted-id',
};
function target(): PromiseWorkspaceSourceTarget {
  return {
    projectDir: '/project-A',
    path: '/project-A/chapters/real-chapter.md',
    name: 'real-chapter.md',
    content: 'the key',
    source: {
      ...source,
      domain: 'chapter-file',
      sourceId: 'real-chapter',
      clock: 'chapter-file-sha',
    },
    span: {
      coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
      bodyStart: 0,
      bodyEnd: 7,
      fullStart: 0,
      fullEnd: 7,
      spanSha256: 'b'.repeat(64),
    },
    reveal: { line: 1, column: 1, text: 'the key', sourceRange: { start: 0, end: 7 } },
  };
}
function makeTab(
  content: string,
  reveal?: FileTab['reveal'],
  id = 'tab-1',
  name = 'chapter.md',
): FileTab {
  return { id, path: `/project-A/chapters/${name}`, name, content, savedContent: content, reveal };
}
beforeEach(() => {
  vi.clearAllMocks();
  store.listeners.clear();
  store.state.currentProject = { name: 'A', path: '/project-A' };
  store.state.openFiles = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0),
  );
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('uses the closed actual preload method then the existing current-project file-tab action', async () => {
  const admitted = target(),
    openSource = vi.fn(async () => ({ ok: true as const, target: admitted }));
  vi.stubGlobal('closureDesktop', { setting: { openPromiseSource: openSource } });
  expect(await locatePromiseOccurrence(request)).toEqual({ ok: true, status: 'opened' });
  expect(openSource).toHaveBeenCalledExactlyOnceWith(request);
  expect(store.state.openFile).toHaveBeenCalledExactlyOnceWith(
    admitted.path,
    admitted.name,
    admitted.content,
    { reveal: admitted.reveal },
  );
  await expect(
    promiseWorkspaceApi.openSource({ ...request, path: '/renderer-path' } as never),
  ).rejects.toThrow();
  expect(openSource).toHaveBeenCalledTimes(1);
  expect(store.listeners.size).toBe(0);
});

it('refuses unsaved editor text, withdrawn evidence and a late A-B-A response without opening a tab', async () => {
  const admitted = target();
  const openSource = vi
    .fn<
      NonNullable<
        import('@closure/shared-contracts/contracts/promise-author-workspace').PromiseWorkspaceDesktopApi['openSource']
      >
    >()
    .mockResolvedValue({ ok: true, target: admitted });
  vi.stubGlobal('closureDesktop', { setting: { openPromiseSource: openSource } });
  store.state.openFiles = [
    { path: admitted.path, content: 'unsaved prose', savedContent: admitted.content },
  ];
  expect(await locatePromiseOccurrence(request)).toMatchObject({
    ok: false,
    code: 'editor-source-conflict',
  });
  expect(store.state.openFiles[0].content).toBe('unsaved prose');
  openSource.mockResolvedValueOnce({
    ok: false,
    code: 'source-unavailable',
    message: 'Evidence withdrawn',
    effect: 'none',
  });
  expect(await locatePromiseOccurrence(request)).toMatchObject({
    ok: false,
    code: 'source-unavailable',
  });
  store.state.openFiles = [];
  let resolve!: (value: PromiseWorkspaceOpenSourceResult) => void;
  openSource.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = locatePromiseOccurrence(request);
  store.state.currentProject = { name: 'B', path: '/project-B' };
  store.listeners.forEach((listener) => listener(store.state));
  store.state.currentProject = { name: 'A reopened', path: '/project-A' };
  store.listeners.forEach((listener) => listener(store.state));
  resolve({ ok: true, target: admitted });
  expect(await pending).toMatchObject({ ok: false, code: 'project-changed' });
  expect(store.state.openFile).not.toHaveBeenCalled();
  expect(store.listeners.size).toBe(0);
});

it('selects the SECOND identical markdown quote in the actual textarea-normalized BOM/CRLF/non-BMP source and keeps its source route', async () => {
  const quote = 'The key 🗝️ is hidden',
    raw =
      '\uFEFF---\r\norder: 0\r\n---\r\n\r\n# Original\r\n\r\n🧭 **' +
      quote +
      '** then 🧭 **' +
      quote +
      '**.\r\n';
  const normalized = raw.replace(/\r\n/g, '\n'),
    first = normalized.indexOf(quote),
    second = normalized.indexOf(quote, first + quote.length);
  const tab = makeTab(
    raw,
    { line: 1, column: 1, text: quote, sourceRange: { start: second, end: second + quote.length } },
    'source-range-tab',
  );
  const view = render(<TextFileEditor file={tab} />);
  const textarea = view.container.querySelector('textarea');
  if (!textarea) throw new Error('Actual source editor missing');
  await waitFor(() => expect(textarea.selectionStart).toBe(second));
  expect(textarea.value).toBe(normalized);
  expect(textarea.value).not.toBe(raw);
  expect(textarea.selectionEnd).toBe(second + quote.length);
  expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(quote);
  expect(textarea.selectionStart).not.toBe(first);
  expect(store.state.updateFileViewport).toHaveBeenCalledWith(
    tab.path,
    expect.objectContaining({ selectionStart: second, selectionEnd: second + quote.length }),
  );
  view.rerender(<TextFileEditor file={{ ...tab, reveal: undefined }} />);
  expect(view.container.querySelector('textarea')).not.toBeNull();
  expect(view.queryByTestId('ordinary-rich-editor')).toBeNull();
  view.rerender(<TextFileEditor file={makeTab('ordinary markdown', undefined, 'new-tab')} />);
  expect(view.queryByTestId('ordinary-rich-editor')).not.toBeNull();
  view.unmount();
  const remounted = render(<TextFileEditor file={{ ...tab, reveal: undefined }} />);
  expect(remounted.container.querySelector('textarea')).not.toBeNull();
  expect(remounted.queryByTestId('ordinary-rich-editor')).toBeNull();
});

it('keeps ordinary line/text reveals on their existing path', async () => {
  const tab = makeTab('same quote\nsecond same quote', { line: 2, text: 'same quote' });
  const view = render(<CodeEditor file={tab} />);
  const textarea = view.container.querySelector('textarea');
  if (!textarea) throw new Error('Actual source editor missing');
  await waitFor(() => expect(textarea.selectionStart).toBe(tab.content.lastIndexOf('same quote')));
  expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe('same quote');
});

it('keeps managed project documents readonly even with a precise range request', () => {
  const view = render(
    <TextFileEditor
      file={makeTab(
        'meta: {}',
        { line: 1, sourceRange: { start: 0, end: 4 } },
        'project-tab',
        'project.yaml',
      )}
    />,
  );
  expect(view.queryByTestId('readonly-project')).not.toBeNull();
  expect(view.container.querySelector('textarea')).toBeNull();
});
