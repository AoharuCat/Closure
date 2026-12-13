import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';
import {
  isManagedProjectDocumentUiPath,
  TextFileEditor,
} from '../src/features/editor/TextFileEditor';
import { useAppStore } from '../src/shared/store/appStore';
import {
  documentBufferRegistry,
  HUGE_DOC_WINDOW_CHARS,
} from '../src/shared/store/documentBufferRegistry';
import type { FileTab } from '../src/shared/store/fileTabsSlice';

function makeTab(id: string, path: string, content: string, extra?: Partial<FileTab>): FileTab {
  return {
    id,
    path,
    name: path.split(/[\\/]/).pop() ?? path,
    content,
    savedContent: content,
    kind: 'text',
    ...extra,
  };
}

function ActiveCodeEditorHarness({ path }: { path: string }) {
  const file = useAppStore((s) => s.openFiles.find((f) => f.path === path));
  if (!file) return null;
  return <CodeEditor file={file} />;
}

function ActiveTextFileHarness({ path }: { path: string }) {
  const file = useAppStore((s) => s.openFiles.find((f) => f.path === path));
  if (!file) return null;
  return <TextFileEditor file={file} hideOutline />;
}

describe('Wave 22C P0 — Partial-chunk Fail-Closed save, CodeEditor eof reconciliation & managed canon shard guards', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    documentBufferRegistry.clear();
    useAppStore.setState(origAppState, true);

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof Range !== 'undefined') {
      Range.prototype.getClientRects = () =>
        [
          { top: 10, left: 10, right: 110, bottom: 28, width: 100, height: 18, x: 10, y: 10 },
        ] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () =>
        ({
          top: 10,
          left: 10,
          right: 110,
          bottom: 28,
          width: 100,
          height: 18,
          x: 10,
          y: 10,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'p-p0', name: 'P0 Book', path: '/proj', type: 'novel' },
      openFiles: [],
      activeFilePath: null,
      findRequest: null,
      spellCheck: false,
    } as never);
  });

  afterEach(() => {
    cleanup();
    documentBufferRegistry.clear();
    useAppStore.setState(origAppState, true);
  });

  it('refuses saveFile (Fail-Closed) while chunkMeta.eof === false even with acceptExternalChange or externalOverwriteId', async () => {
    const filePath = '/proj/chapters/huge.md';
    const readFile = vi.fn(async () => 'FULL_DISK_CONTENT_2MB');
    const writeFile = vi.fn(async () => true);
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: { readFile, writeFile },
    };

    useAppStore.setState({
      openFiles: [
        makeTab('tab-partial', filePath, 'PARTIAL_CHUNK_1', {
          savedContent: 'PARTIAL_CHUNK_1',
          externalOverwriteId: 'overwrite-token-1',
        }),
      ],
      activeFilePath: filePath,
    } as never);

    documentBufferRegistry.set(filePath, 'PARTIAL_CHUNK_1', {
      savedText: 'PARTIAL_CHUNK_1',
      chunkMeta: {
        totalBytes: HUGE_DOC_WINDOW_CHARS + 500,
        loadedBytes: 15,
        nextOffset: 15,
        eof: false,
        truncated: true,
        chunkCount: 1,
      },
    });

    // Normal save, externalOverwriteId save, and acceptExternalChange save MUST ALL fail without calling writeFile
    await expect(useAppStore.getState().saveFile(filePath)).resolves.toBe(false);
    await expect(
      useAppStore.getState().saveFile(filePath, { acceptExternalChange: true }),
    ).resolves.toBe(false);
    // Also verify ordinary partial tab (without externalOverwriteId) is refused Fail-Closed
    useAppStore.setState({
      openFiles: [
        makeTab('tab-partial', filePath, 'PARTIAL_CHUNK_1', { savedContent: 'PARTIAL_CHUNK_1' }),
      ],
      activeFilePath: filePath,
    } as never);
    await expect(useAppStore.getState().saveFile(filePath)).resolves.toBe(false);
    await expect(
      useAppStore.getState().saveFile(filePath, { acceptExternalChange: true }),
    ).resolves.toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();

    // Once chunk streaming reaches eof === true and savedContent is reconciled, saveFile succeeds cleanly
    documentBufferRegistry.appendChunk(filePath, '_CHUNK_2', {
      totalBytes: 23,
      loadedBytes: 23,
      nextOffset: 23,
      eof: true,
      truncated: false,
      chunkCount: 2,
    });
    useAppStore
      .getState()
      .reconcileExternalFile(filePath, 'PARTIAL_CHUNK_1_CHUNK_2', 'PARTIAL_CHUNK_1');
    useAppStore.getState().updateFileContent(filePath, 'PARTIAL_CHUNK_1_CHUNK_2_EDITED');

    await expect(useAppStore.getState().saveFile(filePath)).resolves.toBe(true);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith(
      filePath,
      'PARTIAL_CHUNK_1_CHUNK_2_EDITED',
      'PARTIAL_CHUNK_1_CHUNK_2',
    );
  });

  it('CodeEditor enforces readOnly while chunkMeta.eof === false and reconciles savedContent in Zustand upon loading final chunk', async () => {
    const filePath = '/proj/chapters/huge.txt';
    const readFileChunk = vi.fn(async () => ({
      chunk: '\nCHUNK_2_TAIL',
      totalBytes: 28,
      nextOffset: 28,
      eof: true,
      truncated: false,
    }));
    const writeFile = vi.fn(async () => true);
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: { readFileChunk, writeFile, readFile: vi.fn(async () => null) },
    };

    useAppStore.setState({
      openFiles: [makeTab('tab-code-chunk', filePath, 'CHUNK_1_HEAD')],
      activeFilePath: filePath,
    } as never);

    documentBufferRegistry.set(filePath, 'CHUNK_1_HEAD', {
      savedText: 'CHUNK_1_HEAD',
      chunkMeta: {
        totalBytes: HUGE_DOC_WINDOW_CHARS + 100,
        loadedBytes: 12,
        nextOffset: 12,
        eof: false,
        truncated: true,
        chunkCount: 1,
      },
    });

    const { container } = render(<ActiveCodeEditorHarness path={filePath} />);
    const ta = container.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;
    expect(ta.readOnly).toBe(true);
    expect(
      container.querySelector('.file-editor-code')?.getAttribute('data-partial-chunk-readonly'),
    ).toBe('true');

    // Mutating attempts while partial MUST be ignored
    fireEvent.change(ta, { target: { value: 'MUTATED_WHILE_PARTIAL' } });
    expect(ta.value).toBe('CHUNK_1_HEAD');
    expect(useAppStore.getState().openFiles[0]?.content).toBe('CHUNK_1_HEAD');

    // Click "Load next chunk" -> streams to eof: true, reconciles Zustand savedContent & content, unlocks editing!
    const loadMoreBtn = screen.getByRole('button', { name: 'Load next chunk' });
    await act(async () => {
      fireEvent.click(loadMoreBtn);
    });

    await waitFor(() => {
      expect(readFileChunk).toHaveBeenCalledTimes(1);
      expect(ta.readOnly).toBe(false);
    });

    const fullExpected = 'CHUNK_1_HEAD\nCHUNK_2_TAIL';
    expect(ta.value).toBe(fullExpected);
    expect(useAppStore.getState().openFiles[0]?.content).toBe(fullExpected);
    expect(useAppStore.getState().openFiles[0]?.savedContent).toBe(fullExpected);

    // Editing now succeeds and saves cleanly against reconciled savedContent
    fireEvent.change(ta, { target: { value: `${fullExpected}!` } });
    await expect(useAppStore.getState().saveFile(filePath)).resolves.toBe(true);
    expect(writeFile).toHaveBeenCalledWith(filePath, `${fullExpected}!`, fullExpected);
  });

  it('TextFileEditor protects project.yaml & canon/{outline,scenes,cards,promises}.yaml as read-only and avoids mid-stream flapping for 512KB-2MB files', () => {
    expect(isManagedProjectDocumentUiPath('project.yaml', '/proj/project.yaml')).toBe(true);
    expect(isManagedProjectDocumentUiPath('outline.yaml', '/proj/canon/outline.yaml')).toBe(true);
    expect(
      isManagedProjectDocumentUiPath('scenes.yaml', 'C:\\Books\\Novel\\canon\\scenes.yaml'),
    ).toBe(true);
    expect(isManagedProjectDocumentUiPath('cards.yaml', '/proj/canon/cards.yaml')).toBe(true);
    expect(isManagedProjectDocumentUiPath('promises.yaml', '/proj/canon/promises.yaml')).toBe(true);
    expect(isManagedProjectDocumentUiPath('outline.yaml', '/proj/notes/outline.yaml')).toBe(false);

    // Canon shard renders ReadOnlyPreview, NOT CodeEditor
    const shardPath = '/proj/canon/outline.yaml';
    useAppStore.setState({
      openFiles: [makeTab('tab-shard', shardPath, 'phases: []\n')],
      activeFilePath: shardPath,
    } as never);
    const shardView = render(<ActiveTextFileHarness path={shardPath} />);
    expect(shardView.container.querySelector('textarea.code-editor-textarea')).toBeNull();
    expect(shardView.container.querySelector('.file-editor-readonly')).toBeTruthy();
    shardView.unmount();

    // 1MB partial-chunk markdown file stays on MarkdownEditor before & after eof (zero CodeEditor->MarkdownEditor flap)
    const midPath = '/proj/chapters/mid.md';
    useAppStore.setState({
      openFiles: [makeTab('tab-mid', midPath, '# 第一章\n正文')],
      activeFilePath: midPath,
    } as never);
    documentBufferRegistry.set(midPath, '# 第一章\n正文', {
      savedText: '# 第一章\n正文',
      chunkMeta: {
        totalBytes: 900_000,
        loadedBytes: 12,
        nextOffset: 12,
        eof: false,
        truncated: true,
        chunkCount: 1,
      },
    });
    const midView = render(<ActiveTextFileHarness path={midPath} />);
    expect(midView.container.querySelector('.file-editor-md')).toBeTruthy();
    expect(midView.container.querySelector('textarea.code-editor-textarea')).toBeNull();

    act(() => {
      documentBufferRegistry.appendChunk(midPath, '\n续段', {
        totalBytes: 900_000,
        loadedBytes: 900_000,
        nextOffset: 900_000,
        eof: true,
        truncated: false,
        chunkCount: 2,
      });
    });
    expect(midView.container.querySelector('.file-editor-md')).toBeTruthy();
    expect(midView.container.querySelector('textarea.code-editor-textarea')).toBeNull();
    midView.unmount();
  });
});
