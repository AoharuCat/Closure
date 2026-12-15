import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  manuscriptExportSnapshotSchema,
  type ManuscriptExportSnapshot,
} from '@closure/shared-contracts';
const bridge = vi.hoisted(() => {
  const value = {};
  window.closureDesktop = value as typeof window.closureDesktop;
  return value;
});
import { ExportDialog } from '../src/shared/components/ExportDialog';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import {
  captureManuscriptExport,
  manuscriptExportErrorCode,
} from '../src/shared/api/manuscriptExport';

const projectA: ProjectMeta = {
  path: 'C:/fixture/manuscript-a',
  projectId: '00001',
  name: 'STALE UI NAME',
  type: 'novel',
};
const projectB: ProjectMeta = {
  path: 'C:/fixture/manuscript-b',
  projectId: '00002',
  name: 'Other work',
  type: 'novel',
};
const sourcePath = `${projectA.path}/chapters/real.md`;
const text = '---\norder: 0\n---\n# 第1章 真实稿件\n\n快照正文：甲。';
const t = (key: string) => translate('en-US', key);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
/** Synthetic trusted producer packet, validated by the real transport schema; this test does not claim a disk capture. */
function packet(body = text): ManuscriptExportSnapshot {
  const work = { namespace: 'project' as const, registryId: '00001', workId: 'work-a' };
  const byteLength = new TextEncoder().encode(body).length;
  const fileHash = 'a'.repeat(64);
  const docHash = 'b'.repeat(64);
  const proof = {
    relativePath: 'chapters/real.md',
    absolutePath: sourcePath,
    realPath: sourcePath,
    byteLength,
    sha256: fileHash,
    sourceRef: {
      work,
      domain: 'chapter-file',
      sourceId: 'real',
      clock: 'chapter-file-sha',
      revision: fileHash,
      contentHash: fileHash,
      locator: { kind: 'chapter-file', key: 'chapters/real.md' },
    },
  };
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000001',
    capturedAtMs: 10,
    verifiedAtMs: 11,
    projectPath: projectA.path,
    realProjectPath: projectA.path,
    work,
    project: { name: '真实快照作品', type: 'novel', version: 4 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${projectA.path}/project.yaml`,
      realPath: `${projectA.path}/project.yaml`,
      byteLength: 100,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '4',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters: [
      {
        id: 'real',
        title: '第1章 真实稿件',
        sortOrder: 0,
        body,
        sections: [
          { id: 'real-main', sortOrder: 0, contentFile: 'chapters/real.md', content: body, proof },
        ],
      },
    ],
    totalManuscriptBytes: byteLength,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'c'.repeat(64),
  });
}
const capture = vi.fn(async () => packet());
const verify = vi.fn(async (_snapshot: ManuscriptExportSnapshot) => undefined);
const writeFile = vi.fn(async (_path: string, _content: string, _expected: string) => true);
const syncChaptersMeta = vi.fn(async () => ({ ok: true }));
const saveProjectMeta = vi.fn(async () => ({ ok: true }));
const readFile = vi.fn(async () => 'FORBIDDEN stale disk read');
const readDirectory = vi.fn(async () => []);
const createUrl = vi.fn((_blob: Blob) => 'blob:manuscript-test');
const revokeUrl = vi.fn();
const anchorClick = vi
  .spyOn(HTMLAnchorElement.prototype, 'click')
  .mockImplementation(() => undefined);
const openPopup = vi.spyOn(window, 'open').mockImplementation(() => null);
const actualPrint = vi.spyOn(window, 'print').mockImplementation(() => undefined);
const createUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const revokeUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl });

beforeEach(() => {
  vi.clearAllMocks();
  capture.mockReset().mockImplementation(async () => packet());
  verify.mockReset().mockResolvedValue(undefined);
  writeFile.mockReset().mockResolvedValue(true);
  syncChaptersMeta.mockReset().mockResolvedValue({ ok: true });
  saveProjectMeta.mockReset().mockResolvedValue({ ok: true });
  openPopup.mockReset().mockReturnValue(null);
  for (const key of Object.keys(bridge)) delete (bridge as Record<string, unknown>)[key];
  ((bridge as any).fs = {
    ...((bridge as any).fs ?? {}),
    ...{
      captureManuscriptExportSnapshot: capture,
      assertManuscriptExportSnapshotCurrent: verify,
      writeFile,
      readFile,
      readDirectory,
    },
  }),
    ((bridge as any).project = {
      ...((bridge as any).project ?? {}),
      ...{ syncChaptersMeta, saveProjectMeta },
    }),
    bridge;
  document.documentElement.dataset.motion = 'reduced';
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: { ...projectA } });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    openFiles: [],
    chaptersMetaPending: false,
    projectDocumentHydrated: true,
  });
  useToastStore.setState({ toasts: [] });
  // This obsolete cached chapter must never select files/content for the export.
  useAppStore.getState().setNovelChapters(
    [
      {
        id: 'stale',
        title: 'STALE UI CHAPTER',
        sortOrder: 0,
        status: 'draft',
        sections: [{ id: 'stale-main', sortOrder: 0, contentFile: 'chapters/stale.md' }],
      },
    ],
    { persist: false },
  );
});
afterEach(() => {
  cleanup();
  expect(actualPrint).not.toHaveBeenCalled();
});
afterAll(() => {
  anchorClick.mockRestore();
  openPopup.mockRestore();
  actualPrint.mockRestore();
  if (createUrlDescriptor) Object.defineProperty(URL, 'createObjectURL', createUrlDescriptor);
  else delete (URL as unknown as Record<string, unknown>).createObjectURL;
  if (revokeUrlDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeUrlDescriptor);
  else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
});
function mount() {
  const onClose = vi.fn();
  const view = render(
    <FluentProvider theme={webLightTheme}>
      <ExportDialog onClose={onClose} />
    </FluentProvider>,
  );
  return { ...view, onClose };
}
function clickDownload() {
  fireEvent.click(screen.getByRole('button', { name: t('export.download') }));
}
async function expectError(code: string) {
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent(t(`export.errors.${code}`)),
  );
  expect(screen.getByRole('button', { name: t('export.download') })).toBeEnabled();
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(createUrl).not.toHaveBeenCalled();
  expect(anchorClick).not.toHaveBeenCalled();
}
function dirtyFile(content = '待保存输入') {
  useAppStore
    .getState()
    .openFile(sourcePath, 'real.md', 'old saved text', { kind: 'text', activate: false });
  useAppStore.getState().updateFileContent(sourcePath, content);
}
async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(blob);
  });
}

describe('real ExportDialog save/capture/verify/publication boundary', () => {
  it('joins the unified real file/chapter/meta flush and captures only after all three save acknowledgements', async () => {
    const fileGate = deferred<boolean>();
    const chapterGate = deferred<{ ok: boolean }>();
    const metaGate = deferred<{ ok: boolean }>();
    writeFile.mockReturnValue(fileGate.promise);
    syncChaptersMeta.mockReturnValue(chapterGate.promise);
    saveProjectMeta.mockReturnValue(metaGate.promise);
    dirtyFile();
    useAppStore.getState().updateProjectMeta({ logline: '待存项目说明' });
    useAppStore.getState().setNovelChapters(
      [
        {
          id: 'real',
          title: '待存章名',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 'real-main', sortOrder: 0, contentFile: 'chapters/real.md' }],
        },
      ],
      { persist: true },
    );
    const { onClose } = mount();
    clickDownload();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(capture).not.toHaveBeenCalled();
    expect(syncChaptersMeta).not.toHaveBeenCalled();
    await act(async () => fileGate.resolve(true));
    await waitFor(() => expect(syncChaptersMeta).toHaveBeenCalledTimes(1));
    expect(capture).not.toHaveBeenCalled();
    await act(async () => chapterGate.resolve({ ok: true }));
    await waitFor(() => expect(saveProjectMeta).toHaveBeenCalledTimes(1));
    expect(capture).not.toHaveBeenCalled();
    await act(async () => metaGate.resolve({ ok: true }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(capture).toHaveBeenCalledExactlyOnceWith({
      projectPath: projectA.path,
      registryId: projectA.projectId,
    });
    expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  it('retains an actual failed file save, stops before capture, and retries from the retained input', async () => {
    dirtyFile('必须保留的作者输入');
    writeFile.mockResolvedValue(false);
    const { onClose } = mount();
    clickDownload();
    await expectError('save-failed');
    expect(capture).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().openFiles[0]).toMatchObject({
      content: '必须保留的作者输入',
      savedContent: 'old saved text',
    });
    writeFile.mockResolvedValue(true);
    clickDownload();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  it.each(['chapter', 'project'] as const)(
    'refuses a real %s metadata save error before capture and keeps the pending edit',
    async (kind) => {
      if (kind === 'project') {
        saveProjectMeta.mockResolvedValue({ ok: false });
        useAppStore.getState().updateProjectMeta({ logline: '保留的待存说明' });
      } else {
        syncChaptersMeta.mockResolvedValue({ ok: false });
        useAppStore.getState().setNovelChapters(
          [
            {
              id: 'real',
              title: '保留的待存章名',
              sortOrder: 0,
              status: 'draft',
              sections: [{ id: 'real-main', sortOrder: 0, contentFile: 'chapters/real.md' }],
            },
          ],
          { persist: true },
        );
      }
      const { onClose } = mount();
      clickDownload();
      await expectError('save-failed');
      expect(capture).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(true);
      if (kind === 'project')
        expect(useAppStore.getState().currentProject?.logline).toBe('保留的待存说明');
      else expect(useAppStore.getState().novelChapters[0].title).toBe('保留的待存章名');
    },
  );

  it('does not issue duplicate requests when two clicks arrive before the busy render', async () => {
    const gate = deferred<ManuscriptExportSnapshot>();
    capture.mockReturnValue(gate.promise);
    const { onClose } = mount();
    const button = screen.getByRole('button', { name: t('export.download') });
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: t('export.exporting') })).toBeDisabled();
    expect(screen.getByRole('button', { name: t('common.cancel') })).toBeDisabled();
    await act(async () => gate.resolve(packet()));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  it.each(['capture', 'verify'] as const)('refuses A→B→A while awaiting %s', async (stage) => {
    const captureGate = deferred<ManuscriptExportSnapshot>();
    const verifyGate = deferred<undefined>();
    if (stage === 'capture') capture.mockReturnValue(captureGate.promise);
    else verify.mockReturnValue(verifyGate.promise);
    const { onClose } = mount();
    clickDownload();
    await waitFor(() => expect(stage === 'capture' ? capture : verify).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.setState({ currentProject: { ...projectB } });
      useAppStore.setState({ currentProject: { ...projectA } });
    });
    await act(async () => {
      if (stage === 'capture') captureGate.resolve(packet());
      else verifyGate.resolve(undefined);
    });
    await expectError('project-changed');
    expect(onClose).not.toHaveBeenCalled();
    if (stage === 'capture') expect(verify).not.toHaveBeenCalled();
  });

  it('refuses changed registry identity at the same path during capture', async () => {
    const gate = deferred<ManuscriptExportSnapshot>();
    capture.mockReturnValue(gate.promise);
    const { onClose } = mount();
    clickDownload();
    await waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ currentProject: { ...projectA, projectId: '00003' } }));
    await act(async () => gate.resolve(packet()));
    await expectError('project-changed');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refuses a one-way project change while a real file save is in flight', async () => {
    const gate = deferred<boolean>();
    writeFile.mockReturnValue(gate.promise);
    dirtyFile();
    const { onClose } = mount();
    clickDownload();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ currentProject: { ...projectB } }));
    await act(async () => gate.resolve(true));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(capture).not.toHaveBeenCalled();
    expect(anchorClick).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentProject).toEqual(projectB);
  });

  it.each(['file', 'chapter-meta', 'project-meta'] as const)(
    'retains new unsaved %s edits arriving during capture',
    async (kind) => {
      const gate = deferred<ManuscriptExportSnapshot>();
      capture.mockReturnValue(gate.promise);
      const { onClose } = mount();
      clickDownload();
      await waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
      act(() => {
        if (kind === 'file') dirtyFile('捕获之后的新输入');
        if (kind === 'chapter-meta') useAppStore.setState({ chaptersMetaPending: true });
        if (kind === 'project-meta')
          useAppStore.getState().updateProjectMeta({ logline: '捕获之后的新说明' });
      });
      await act(async () => gate.resolve(packet()));
      await expectError('edits-pending');
      expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(true);
      expect(verify).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it('does not publish when a fresh edit appears before final verification returns', async () => {
    const gate = deferred<undefined>();
    verify.mockReturnValue(gate.promise);
    const { onClose } = mount();
    clickDownload();
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    act(() => dirtyFile('最终验证期间的新稿'));
    await act(async () => gate.resolve(undefined));
    await expectError('edits-pending');
    expect(useAppStore.getState().openFiles[0].content).toBe('最终验证期间的新稿');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('maps Electron source-changed errors, keeps the dialog open, and takes a new snapshot on retry', async () => {
    verify.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'manuscript-export:assert-current': Error: manuscript-export:source-changed",
      ),
    );
    const { onClose } = mount();
    clickDownload();
    await expectError('source-changed');
    expect(onClose).not.toHaveBeenCalled();
    clickDownload();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(capture).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  it.each(['md', 'txt', 'docx'] as const)(
    'builds actual %s output from the snapshot, with its actual work name and no stale UI/file reads',
    async (format) => {
      const { onClose } = mount();
      fireEvent.click(screen.getByRole('radio', { name: format.toUpperCase() }));
      clickDownload();
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(capture).toHaveBeenCalledExactlyOnceWith({
        projectPath: projectA.path,
        registryId: '00001',
      });
      expect(verify).toHaveBeenCalledExactlyOnceWith(packet());
      expect(readFile).not.toHaveBeenCalled();
      expect(readDirectory).not.toHaveBeenCalled();
      expect(writeFile).not.toHaveBeenCalled();
      const blob = createUrl.mock.calls[0][0];
      const bytes = await blobBytes(blob);
      const output = new TextDecoder().decode(bytes);
      expect(output).not.toContain('STALE');
      expect(output).not.toContain('FORBIDDEN');
      if (format === 'md') expect(output).toBe('# 第1章 真实稿件\n\n快照正文：甲。');
      if (format === 'txt') expect(output).toBe('第1章 真实稿件\n\n快照正文：甲。');
      if (format === 'docx') {
        expect([...bytes.slice(0, 2)]).toEqual([0x50, 0x4b]);
        expect(output).toContain('word/document.xml');
        expect(output).toContain('快照正文：甲。');
      }
      const anchor = anchorClick.mock.instances[0] as HTMLAnchorElement;
      expect(anchor).toBeInstanceOf(HTMLAnchorElement);
      expect(anchor.download).toMatch(
        new RegExp(`^真实快照作品-\\d{4}-\\d{2}-\\d{2}\\.${format}$`),
      );
      expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:manuscript-test');
    },
  );

  it('handles an empty snapshot without verification/output and can retry', async () => {
    capture.mockResolvedValueOnce(packet(''));
    const { onClose } = mount();
    clickDownload();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(t('export.empty')));
    expect(verify).not.toHaveBeenCalled();
    expect(anchorClick).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    clickDownload();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it.each(['captureManuscriptExportSnapshot', 'assertManuscriptExportSnapshotCurrent'] as const)(
    'reports missing %s capability before any publication and supports a restored capability',
    async (method) => {
      const fsBridge = (bridge as Record<string, Record<string, unknown>>).fs;
      delete fsBridge[method];
      const { onClose } = mount();
      clickDownload();
      await expectError('capability-unavailable');
      expect(onClose).not.toHaveBeenCalled();
      Object.assign(fsBridge, {
        [method]: method === 'captureManuscriptExportSnapshot' ? capture : verify,
      });
      clickDownload();
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(anchorClick).toHaveBeenCalledTimes(1);
    },
  );

  it('reports a blocked PDF popup and retries through a mocked DOM print boundary with snapshot text', async () => {
    const { onClose } = mount();
    fireEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    clickDownload();
    await expectError('print-blocked');
    expect(onClose).not.toHaveBeenCalled();
    expect(openPopup).toHaveBeenCalledExactlyOnceWith('', '_blank');
    const printDocument = document.implementation.createHTMLDocument('');
    const print = vi.fn();
    openPopup.mockReturnValue({ document: printDocument, print } as unknown as Window);
    clickDownload();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(print).toHaveBeenCalledTimes(1);
    expect(printDocument.querySelector('pre')?.textContent).toBe(
      '第1章 真实稿件\n\n快照正文：甲。',
    );
    expect(printDocument.title).toMatch(/^真实快照作品-.*\.pdf$/);
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('does not publish a capture which resolves after the dialog unmounts', async () => {
    const gate = deferred<ManuscriptExportSnapshot>();
    capture.mockReturnValue(gate.promise);
    const { unmount, onClose } = mount();
    clickDownload();
    await waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => gate.resolve(packet()));
    expect(verify).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('real manuscript API boundary', () => {
  it.each(['path', 'registry', 'work'] as const)(
    'rejects a foreign %s capture packet rather than exporting it',
    async (kind) => {
      const value = JSON.parse(JSON.stringify(packet()));
      if (kind === 'path') value.projectPath = projectB.path;
      if (kind === 'registry') {
        value.work.registryId = '00002';
        value.document.sourceRef.work.registryId = '00002';
        value.chapters[0].sections[0].proof.sourceRef.work.registryId = '00002';
      }
      capture.mockResolvedValue(value);
      await expect(
        captureManuscriptExport({
          projectPath: projectA.path,
          registryId: '00001',
          ...(kind === 'work' ? { workId: 'another-work' } : {}),
        }),
      ).rejects.toThrow('manuscript-export:identity-mismatch');
      expect(createUrl).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed producer packets and maps only closed error-code messages', async () => {
    capture.mockResolvedValue({} as ManuscriptExportSnapshot);
    await expect(
      captureManuscriptExport({ projectPath: projectA.path, registryId: '00001' }),
    ).rejects.toThrow();
    expect(
      manuscriptExportErrorCode(
        new Error('Error invoking remote method: manuscript-export:chapter-read-failed'),
      ),
    ).toBe('chapter-read-failed');
    expect(manuscriptExportErrorCode(new Error('untrusted arbitrary message'))).toBe('unknown');
  });
});
