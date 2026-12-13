import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCAL_VIDEO_FORMATS,
  LOCAL_VIDEO_MAX_FILE_BYTES,
  MANUSCRIPT_EXPORT_LIMITS,
  manuscriptExportSnapshotSchema,
  type ManuscriptExportSnapshot,
  type MaterialsImportResult,
  type MaterialSummary,
} from '@closure/shared-contracts';
import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import { ExportDialog } from '../src/shared/components/ExportDialog';
import {
  MATERIAL_DOC_MAX_FILE_BYTES,
  MATERIAL_IMPORT_MAX_BATCH_UI,
  MATERIALS_DOC_IMPORT_EXTENSIONS,
  MATERIALS_PROJECT_IMPORT_EXTENSIONS,
} from '../src/shared/api/materials';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const PROJECT_A: ProjectMeta = {
  path: 'C:/fixture/r11-book-a',
  projectId: '00001',
  name: 'R11 作品甲',
  type: 'novel',
};

const PROJECT_B: ProjectMeta = {
  path: 'C:/fixture/r11-book-b',
  projectId: '00002',
  name: 'R11 作品乙',
  type: 'novel',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(project = PROJECT_A): ManuscriptExportSnapshot {
  const body = '---\norder: 0\n---\n# 第1章 暮雨\n\n长安雪落。';
  const byteLength = new TextEncoder().encode(body).length;
  const fileHash = 'a'.repeat(64);
  const docHash = 'b'.repeat(64);
  const sourcePath = `${project.path}/chapters/ch1.md`;
  const work = {
    namespace: 'project' as const,
    registryId: project.projectId ?? '00001',
    workId: 'work-r11',
  };
  const proof = {
    relativePath: 'chapters/ch1.md',
    absolutePath: sourcePath,
    realPath: sourcePath,
    byteLength,
    sha256: fileHash,
    sourceRef: {
      work,
      domain: 'chapter-file',
      sourceId: 'ch1',
      clock: 'chapter-file-sha',
      revision: fileHash,
      contentHash: fileHash,
      locator: { kind: 'chapter-file', key: 'chapters/ch1.md' },
    },
  };
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000011',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath: project.path,
    realProjectPath: project.path,
    work,
    project: { name: project.name, type: 'novel', version: 2 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${project.path}/project.yaml`,
      realPath: `${project.path}/project.yaml`,
      byteLength: 64,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '2',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters: [
      {
        id: 'ch1',
        title: '第1章 暮雨',
        sortOrder: 0,
        body,
        sections: [
          { id: 'ch1-main', sortOrder: 0, contentFile: 'chapters/ch1.md', content: body, proof },
        ],
      },
    ],
    totalManuscriptBytes: byteLength,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'c'.repeat(64),
  });
}

function makeFakeFileWithSize(
  name: string,
  size: number,
  content = 'x',
  type = 'application/octet-stream',
) {
  const file = new File([content], name, { type });
  Object.defineProperty(file, 'size', { value: size, configurable: true });
  const arrayBufferSpy = vi.fn(async () => new TextEncoder().encode(content).buffer);
  Object.defineProperty(file, 'arrayBuffer', { value: arrayBufferSpy, configurable: true });
  return { file, arrayBufferSpy };
}

const listMaterialsSpy = vi.fn(async (): Promise<MaterialSummary[]> => []);
const importMaterialsSpy = vi.fn(
  async (): Promise<MaterialsImportResult> => ({
    ok: true,
    imported: [
      {
        name: 'note.md',
        relPath: 'note.md',
        materialId: 'mat-r11000000001',
        outcome: 'registered',
      },
    ],
    rejected: [],
    failed: [],
  }),
);
const pickImportFilesSpy = vi.fn(async () => [
  { grantId: 'grant_r11_1', filePath: 'C:/external/note.md', name: 'note.md' },
]);
const pathForFileSpy = vi.fn(() => 'C:/forbidden/bare-path.txt');
const getGlobalLibraryStatusSpy = vi.fn(async () => ({ state: 'ready' as const }));
const captureSnapshotSpy = vi.fn(async () => makeSnapshot());
const assertCurrentSpy = vi.fn(async () => undefined);
const exportManuscriptPdfSpy = vi.fn(async () => ({
  ok: true,
  outputPath: 'C:\\Users\\author\\Desktop\\R11 作品甲.pdf',
}));
const showItemInFolderSpy = vi.fn();

function installDesktopBridge(options: { withNativePicker?: boolean } = {}) {
  const withNativePicker = options.withNativePicker ?? true;
  (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
    assets: {
      listMaterials: listMaterialsSpy,
      getGlobalMaterialLibraryStatus: getGlobalLibraryStatusSpy,
      getMaterial: vi.fn(async () => null),
      deleteMaterial: vi.fn(async () => ({
        ok: true,
        removedSourceFile: true,
        removedDerivedFile: true,
      })),
      reingestMaterial: vi.fn(async () => ({
        ok: true,
        outcome: 'reused',
        materialId: 'mat-r11000000001',
      })),
      importMaterials: importMaterialsSpy,
      updateMaterialProvenance: vi.fn(async () => ({ ok: false, error: 'not-found' })),
      updateMaterialName: vi.fn(async () => ({ ok: false, error: 'not-found' })),
      onMaterialChanged: () => () => {},
    },
    fs: {
      ...(withNativePicker ? { pickImportFiles: pickImportFilesSpy } : {}),
      pathForFile: pathForFileSpy,
      readFile: vi.fn(async () => null),
      readDirectory: vi.fn(async () => []),
      captureManuscriptExportSnapshot: captureSnapshotSpy,
      assertManuscriptExportSnapshotCurrent: assertCurrentSpy,
      exportManuscriptPdf: exportManuscriptPdfSpy,
    },
    project: {
      syncChaptersMeta: vi.fn(async () => ({ ok: true })),
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
    },
    system: {
      showItemInFolder: showItemInFolderSpy,
    },
  };
}

function seedMaterialsState(over: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { ...PROJECT_A },
    resolvedLocale: 'zh-CN',
    agentPanelOpen: false,
    mainView: 'page',
    activePage: 'materials',
    openFiles: [],
    chaptersMetaPending: false,
    projectDocumentHydrated: true,
  } as never);
  useAppStore.setState({
    materialsScope: 'project',
    materialsListLoadedFor: 'project:00001',
    materialsList: [],
    materialsListLoading: false,
    materialsListError: null,
    materialDetail: null,
    materialDetailId: null,
    materialDetailLoading: false,
    materialDetailError: null,
    materialsImporting: false,
    materialsImportProgress: null,
    materialsImportFeedback: null,
    craftDistillLedgers: [],
    craftDistillProgress: {},
    ...over,
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  document.documentElement.dataset.motion = 'reduced';
  installDesktopBridge({ withNativePicker: true });
  useToastStore.setState({ toasts: [] });
  seedMaterialsState();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('Round 11 Macro P1-1: MaterialsPage native TransientFileGrant & drag-drop buffer import', () => {
  it('project scope click/browse/dropzone/empty CTA all open native picker with video extensions and send grantIds (never bare pathForFile)', async () => {
    const { container } = render(<MaterialsPage />);

    // 1. Header import button
    fireEvent.click(container.querySelector('[data-materials-import-btn="true"]')!);
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(1));
    expect(pickImportFilesSpy).toHaveBeenLastCalledWith({
      allowedExtensions: [...MATERIALS_PROJECT_IMPORT_EXTENSIONS],
      multiSelections: true,
    });
    expect(importMaterialsSpy).toHaveBeenLastCalledWith({
      scope: 'project',
      projectId: '00001',
      absolutePaths: ['grant_r11_1'],
    });
    expect(pathForFileSpy).not.toHaveBeenCalled();

    // 2. Dropzone browse button (must not double-trigger dropzone click)
    pickImportFilesSpy.mockResolvedValueOnce([
      { grantId: 'grant_r11_2', filePath: 'C:/external/clip.mp4', name: 'clip.mp4' },
    ]);
    fireEvent.click(container.querySelector('.materials-browsebtn')!);
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(2));
    expect(pickImportFilesSpy).toHaveBeenCalledTimes(2);
    expect(importMaterialsSpy).toHaveBeenLastCalledWith({
      scope: 'project',
      projectId: '00001',
      absolutePaths: ['grant_r11_2'],
    });

    // 3. Dropzone keyboard Enter activation
    pickImportFilesSpy.mockResolvedValueOnce([
      { grantId: 'grant_r11_3', filePath: 'C:/external/sub.srt', name: 'sub.srt' },
    ]);
    fireEvent.keyDown(container.querySelector('[data-materials-dropzone="true"]')!, {
      key: 'Enter',
    });
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(3));
    expect(importMaterialsSpy).toHaveBeenLastCalledWith({
      scope: 'project',
      projectId: '00001',
      absolutePaths: ['grant_r11_3'],
    });

    // 4. Empty state primary CTA
    pickImportFilesSpy.mockResolvedValueOnce([
      { grantId: 'grant_r11_4', filePath: 'C:/external/guide.pdf', name: 'guide.pdf' },
    ]);
    const emptyBrowse = screen.getByRole('button', {
      name: translate('zh-CN', 'materials.list.emptyBrowse'),
    });
    fireEvent.click(emptyBrowse);
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(4));
    expect(importMaterialsSpy).toHaveBeenLastCalledWith({
      scope: 'project',
      projectId: '00001',
      absolutePaths: ['grant_r11_4'],
    });
    expect(pathForFileSpy).not.toHaveBeenCalled();
  });

  it('global scope native picker excludes local video formats and omits projectId', async () => {
    seedMaterialsState({ materialsScope: 'global', materialsListLoadedFor: 'global:' });
    pickImportFilesSpy.mockResolvedValueOnce([
      { grantId: 'grant_global_1', filePath: 'C:/external/wiki.md', name: 'wiki.md' },
    ]);
    const { container } = render(<MaterialsPage />);
    await waitFor(() => {
      expect(container.querySelector('[data-materials-import-btn="true"]')).not.toBeDisabled();
    });

    fireEvent.click(container.querySelector('[data-materials-import-btn="true"]')!);
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(1));

    const pickerArgs = pickImportFilesSpy.mock.calls[0]![0] as {
      allowedExtensions: string[];
      multiSelections: boolean;
    };
    expect(pickerArgs.multiSelections).toBe(true);
    expect(pickerArgs.allowedExtensions).toEqual([...MATERIALS_DOC_IMPORT_EXTENSIONS]);
    for (const videoExt of LOCAL_VIDEO_FORMATS) {
      expect(pickerArgs.allowedExtensions).not.toContain(`.${videoExt}`);
    }
    expect(importMaterialsSpy).toHaveBeenCalledWith({
      scope: 'global',
      absolutePaths: ['grant_global_1'],
    });
    const payload = importMaterialsSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect('projectId' in payload).toBe(false);
  });

  it('cancelling OS picker is a silent no-op and switching project while picker is open discards stale grants', async () => {
    pickImportFilesSpy.mockResolvedValueOnce([]);
    const { container } = render(<MaterialsPage />);

    fireEvent.click(container.querySelector('[data-materials-import-btn="true"]')!);
    await waitFor(() => expect(pickImportFilesSpy).toHaveBeenCalledTimes(1));
    expect(importMaterialsSpy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);

    // Switch project while picker dialog is open -> stale grant must NOT import into Project B
    const pendingPick = deferred<Array<{ grantId: string; filePath: string; name: string }>>();
    pickImportFilesSpy.mockReturnValueOnce(pendingPick.promise);
    fireEvent.click(container.querySelector('[data-materials-import-btn="true"]')!);
    await waitFor(() => expect(pickImportFilesSpy).toHaveBeenCalledTimes(2));

    act(() => {
      useAppStore.setState({ currentProject: { ...PROJECT_B } } as never);
    });
    await act(async () => {
      pendingPick.resolve([
        { grantId: 'grant_stale', filePath: 'C:/external/stale.txt', name: 'stale.txt' },
      ]);
    });
    expect(importMaterialsSpy).not.toHaveBeenCalled();
  });

  it('fallback file input (when fs.pickImportFiles bridge is absent) imports via buffers and never sends bare absolutePaths', async () => {
    installDesktopBridge({ withNativePicker: false });
    const { container } = render(<MaterialsPage />);
    const fileInput = container.querySelector('input.materials-fileinput') as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {});

    fireEvent.click(container.querySelector('[data-materials-import-btn="true"]')!);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    const file = new File(['hello world'], 'chapter.md', { type: 'text/markdown' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(1));
    expect(pathForFileSpy).not.toHaveBeenCalled();
    const payload = importMaterialsSpy.mock.calls[0]![0] as {
      scope: string;
      projectId?: string;
      absolutePaths?: string[];
      buffers?: Array<{ name: string; bytes: Uint8Array; declaredSize?: number }>;
    };
    expect(payload.scope).toBe('project');
    expect(payload.projectId).toBe('00001');
    expect(payload.absolutePaths).toBeUndefined();
    expect(payload.buffers).toHaveLength(1);
    expect(payload.buffers![0]!.name).toBe('chapter.md');
    expect(new TextDecoder().decode(payload.buffers![0]!.bytes)).toBe('hello world');
    expect(payload.buffers![0]!.declaredSize).toBe(11);
    clickSpy.mockRestore();
  });

  it('dropzone drag-and-drop uses buffers payload, skips arrayBuffer for oversized files (>50MB doc / >512MB video), and reads valid 60MB project video', async () => {
    const { container } = render(<MaterialsPage />);
    const dropzone = container.querySelector('[data-materials-dropzone="true"]')!;

    const normalDoc = makeFakeFileWithSize('notes.txt', 9, 'note-body', 'text/plain');
    const oversizedDoc = makeFakeFileWithSize(
      'huge.pdf',
      MATERIAL_DOC_MAX_FILE_BYTES + 1024,
      'x',
      'application/pdf',
    );
    const okProjectVideo = makeFakeFileWithSize(
      'scene.mp4',
      60 * 1024 * 1024,
      'mp4-hdr',
      'video/mp4',
    );
    const oversizedVideo = makeFakeFileWithSize(
      'giant.mkv',
      LOCAL_VIDEO_MAX_FILE_BYTES + 1,
      'x',
      'video/x-matroska',
    );

    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [normalDoc.file, oversizedDoc.file, okProjectVideo.file, oversizedVideo.file],
      },
    });

    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(1));
    expect(pathForFileSpy).not.toHaveBeenCalled();
    expect(normalDoc.arrayBufferSpy).toHaveBeenCalledTimes(1);
    expect(oversizedDoc.arrayBufferSpy).not.toHaveBeenCalled();
    expect(okProjectVideo.arrayBufferSpy).toHaveBeenCalledTimes(1);
    expect(oversizedVideo.arrayBufferSpy).not.toHaveBeenCalled();

    const payload = importMaterialsSpy.mock.calls[0]![0] as {
      scope: string;
      projectId?: string;
      absolutePaths?: string[];
      buffers: Array<{ name: string; bytes: Uint8Array; declaredSize?: number }>;
    };
    expect(payload.scope).toBe('project');
    expect(payload.projectId).toBe('00001');
    expect(payload.absolutePaths).toBeUndefined();
    expect(payload.buffers).toHaveLength(4);
    expect(new TextDecoder().decode(payload.buffers[0]!.bytes)).toBe('note-body');
    expect(payload.buffers[1]).toEqual({
      name: 'huge.pdf',
      bytes: new Uint8Array(0),
      declaredSize: MATERIAL_DOC_MAX_FILE_BYTES + 1024,
    });
    expect(new TextDecoder().decode(payload.buffers[2]!.bytes)).toBe('mp4-hdr');
    expect(payload.buffers[3]).toEqual({
      name: 'giant.mkv',
      bytes: new Uint8Array(0),
      declaredSize: LOCAL_VIDEO_MAX_FILE_BYTES + 1,
    });
  });

  it('dropzone skips reading bytes for entries past batch cap (250) and warns while importing readable files when mixed with unreadable entry', async () => {
    const { container } = render(<MaterialsPage />);
    const dropzone = container.querySelector('[data-materials-dropzone="true"]')!;

    const readable = makeFakeFileWithSize('good.md', 4, 'good', 'text/markdown');
    const unreadable = new File(['x'], 'dropped-dir', { type: '' });
    Object.defineProperty(unreadable, 'arrayBuffer', {
      value: vi.fn(async () => {
        throw new DOMException('Not readable', 'NotReadableError');
      }),
    });

    fireEvent.drop(dropzone, { dataTransfer: { files: [readable.file, unreadable] } });
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(1));
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (item) =>
            item.level === 'warning' &&
            item.message === translate('zh-CN', 'materials.toast.pathUnavailable'),
        ),
    ).toBe(true);
    const firstPayload = importMaterialsSpy.mock.calls[0]![0] as {
      buffers: Array<{ name: string; bytes: Uint8Array }>;
    };
    expect(firstPayload.buffers.map((b) => b.name)).toEqual(['good.md']);

    // Batch overflow (>250): 251st item skips arrayBuffer()
    const batchFiles = Array.from({ length: MATERIAL_IMPORT_MAX_BATCH_UI + 1 }, (_, idx) =>
      makeFakeFileWithSize(`f-${idx}.txt`, 1, 'a', 'text/plain'),
    );
    fireEvent.drop(dropzone, { dataTransfer: { files: batchFiles.map((entry) => entry.file) } });
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(2));
    expect(batchFiles[0]!.arrayBufferSpy).toHaveBeenCalledTimes(1);
    expect(batchFiles[MATERIAL_IMPORT_MAX_BATCH_UI]!.arrayBufferSpy).not.toHaveBeenCalled();
    const overflowPayload = importMaterialsSpy.mock.calls[1]![0] as {
      buffers: Array<{ name: string; bytes: Uint8Array; declaredSize?: number }>;
    };
    expect(overflowPayload.buffers).toHaveLength(MATERIAL_IMPORT_MAX_BATCH_UI + 1);
    expect(overflowPayload.buffers[MATERIAL_IMPORT_MAX_BATCH_UI]).toEqual({
      name: `f-${MATERIAL_IMPORT_MAX_BATCH_UI}.txt`,
      bytes: new Uint8Array(0),
      declaredSize: 1,
    });
  });

  it('picker error surfaces failedTitle toast and recovers, while globalWritesBlocked blocks click and drop', async () => {
    pickImportFilesSpy.mockRejectedValueOnce(new Error('dialog crashed'));
    const { container, unmount } = render(<MaterialsPage />);
    fireEvent.click(container.querySelector('[data-materials-import-btn="true"]')!);
    await waitFor(() => {
      expect(
        useToastStore
          .getState()
          .toasts.some((item) => item.level === 'error' && item.message.includes('dialog crashed')),
      ).toBe(true);
    });
    // Recovers after error (pickingRef released)
    pickImportFilesSpy.mockResolvedValueOnce([
      { grantId: 'grant_recovered', filePath: 'C:/external/ok.txt', name: 'ok.txt' },
    ]);
    fireEvent.click(container.querySelector('[data-materials-import-btn="true"]')!);
    await waitFor(() => expect(importMaterialsSpy).toHaveBeenCalledTimes(1));
    expect(importMaterialsSpy).toHaveBeenLastCalledWith({
      scope: 'project',
      projectId: '00001',
      absolutePaths: ['grant_recovered'],
    });
    unmount();

    // Unavailable global library blocks click, keyboard, and drop
    importMaterialsSpy.mockClear();
    pickImportFilesSpy.mockClear();
    getGlobalLibraryStatusSpy.mockResolvedValueOnce({
      state: 'initializable' as const,
      snapshotKey: 'k1',
      materialCount: 0,
    } as never);
    seedMaterialsState({ materialsScope: 'global', materialsListLoadedFor: 'global:' });
    const blockedView = render(<MaterialsPage />);
    const dropzone = blockedView.container.querySelector('[data-materials-dropzone="true"]')!;
    fireEvent.click(dropzone);
    fireEvent.keyDown(dropzone, { key: 'Enter' });
    fireEvent.drop(dropzone, {
      dataTransfer: { files: [new File(['x'], 'blocked.txt', { type: 'text/plain' })] },
    });
    expect(pickImportFilesSpy).not.toHaveBeenCalled();
    expect(importMaterialsSpy).not.toHaveBeenCalled();
  });
});

describe('Round 11 Macro P2-1: ExportDialog native PDF reveal closure', () => {
  function mountExportDialog() {
    const onClose = vi.fn();
    const view = render(
      <FluentProvider theme={webLightTheme}>
        <ExportDialog onClose={onClose} />
      </FluentProvider>,
    );
    return { ...view, onClose };
  }

  it('passes verbatim external pdfRes.outputPath to showItemInFolder after native PDF save and closes dialog', async () => {
    const externalDesktopPdf = 'C:\\Users\\author\\Desktop\\R11 作品甲.pdf';
    exportManuscriptPdfSpy.mockResolvedValueOnce({ ok: true, outputPath: externalDesktopPdf });
    const { onClose } = mountExportDialog();

    fireEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(exportManuscriptPdfSpy).toHaveBeenCalledTimes(1);
    const req = exportManuscriptPdfSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect('outputPath' in req).toBe(false);
    expect(req.title).toBe(PROJECT_A.name);
    expect(showItemInFolderSpy).toHaveBeenCalledExactlyOnceWith(externalDesktopPdf);
  });

  it('does not call showItemInFolder or close dialog when native PDF save is cancelled or fails', async () => {
    exportManuscriptPdfSpy.mockResolvedValueOnce({ ok: false, cancelled: true });
    const { onClose } = mountExportDialog();

    fireEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));

    await waitFor(() => expect(exportManuscriptPdfSpy).toHaveBeenCalledTimes(1));
    expect(showItemInFolderSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();

    // Failure surfaces error without swallowing and without calling showItemInFolder
    exportManuscriptPdfSpy.mockResolvedValueOnce({
      ok: false,
      error: 'manuscript-export:save-failed',
    });
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        translate('zh-CN', 'export.errors.save-failed'),
      );
    });
    expect(showItemInFolderSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
