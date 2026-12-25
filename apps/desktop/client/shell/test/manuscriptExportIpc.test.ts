import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  manuscriptExportErrorCodeSchema,
  manuscriptExportSnapshotSchema,
  type ManuscriptExportSnapshot,
} from '@closure/shared-contracts';
import { MANUSCRIPT_EXPORT_CHANNELS } from '@closure/shared-contracts/contracts/channels';
const boundary = vi.hoisted(() => ({
  handle: vi.fn(),
  authorize: vi.fn(),
  capture: vi.fn(),
  verify: vi.fn(),
  getProject: vi.fn(),
  write: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  mkdir: vi.fn(),
  mkdtemp: vi.fn(),
  rm: vi.fn(),
  allowRevealableFile: vi.fn((p: string) => p),
  assertWritableSafePath: vi.fn(),
  assertExternalSaveDialogPath: vi.fn((p: string) => p),
  assertNotInternalProjectMetadataPath: vi.fn(),
  assertWithinProject: vi.fn(),
  isSafePath: vi.fn(() => true),
  assertNotShowcaseSandboxWrite: vi.fn(),
  assertSenderBoundToProject: vi.fn(() => undefined),
  resolveSenderActiveProjectScope: vi.fn(() => undefined),
  showSaveDialog: vi.fn(),
  browserWindowCtor: vi.fn(),
  loadFile: vi.fn(),
  loadURL: vi.fn(),
  printToPDF: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: boundary.handle },
  dialog: { showSaveDialog: boundary.showSaveDialog },
  BrowserWindow: Object.assign(
    function MockBrowserWindow(opts: unknown) {
      boundary.browserWindowCtor(opts);
      return {
        loadFile: boundary.loadFile,
        loadURL: boundary.loadURL,
        isDestroyed: () => false,
        destroy: boundary.destroy,
        webContents: {
          setWindowOpenHandler: vi.fn(),
          on: vi.fn(),
          printToPDF: boundary.printToPDF,
        },
      };
    },
    { fromWebContents: vi.fn(() => undefined) },
  ),
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  authorizedNativeProject: boundary.authorize,
}));
vi.mock('../main/core/pathGuard', () => ({
  allowRevealableFile: boundary.allowRevealableFile,
  assertWritableSafePath: boundary.assertWritableSafePath,
  assertExternalSaveDialogPath: boundary.assertExternalSaveDialogPath,
  assertNotInternalProjectMetadataPath: boundary.assertNotInternalProjectMetadataPath,
  assertWithinProject: boundary.assertWithinProject,
  isSafePath: boundary.isSafePath,
}));
vi.mock('../main/core/showcaseExecutionPolicy', () => ({
  assertNotShowcaseSandboxWrite: boundary.assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject: boundary.assertSenderBoundToProject,
  resolveSenderActiveProjectScope: boundary.resolveSenderActiveProjectScope,
}));
vi.mock('../main/db/projectRepository', () => ({ getProject: boundary.getProject }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  writeFileSync: boundary.write,
  renameSync: boundary.rename,
  unlinkSync: boundary.remove,
  mkdirSync: boundary.mkdir,
  mkdtempSync: boundary.mkdtemp,
  rmSync: boundary.rm,
}));
vi.mock('../main/fs/manuscriptExportSnapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/fs/manuscriptExportSnapshot')>()),
  captureManuscriptExportSnapshot: boundary.capture,
  assertManuscriptExportSnapshotCurrent: boundary.verify,
}));
import { registerManuscriptExportIpc } from '../main/ipc/manuscriptExportIpc';
import {
  ManuscriptExportSnapshotError,
  type ManuscriptExportReadPorts,
} from '../main/fs/manuscriptExportSnapshot';

const projectPath = 'C:/fixture/manuscript-a';
/** Hand-authored valid transport fixture; real storage capture is covered by the separate fs suite. */
function packet(): ManuscriptExportSnapshot {
  const work = { namespace: 'project' as const, registryId: '00001', workId: 'work-a' };
  const fileHash = 'a'.repeat(64);
  const documentHash = 'b'.repeat(64);
  const content = 'Original text';
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000001',
    capturedAtMs: 10,
    verifiedAtMs: 11,
    projectPath,
    realProjectPath: projectPath,
    work,
    project: { name: 'Work A', type: 'novel', version: 4 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${projectPath}/project.yaml`,
      realPath: `${projectPath}/project.yaml`,
      byteLength: 100,
      sha256: documentHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '4',
        contentHash: documentHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters: [
      {
        id: 'real',
        title: 'Chapter 1',
        sortOrder: 0,
        body: content,
        sections: [
          {
            id: 'real-main',
            sortOrder: 0,
            contentFile: 'chapters/real.md',
            content,
            proof: {
              relativePath: 'chapters/real.md',
              absolutePath: `${projectPath}/chapters/real.md`,
              realPath: `${projectPath}/chapters/real.md`,
              byteLength: content.length,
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
            },
          },
        ],
      },
    ],
    totalManuscriptBytes: content.length,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'c'.repeat(64),
  });
}
function event(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 42, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}
type Handler = (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>;
function handler(route: 'capture' | 'assertCurrent' | 'pdf'): Handler {
  const found = boundary.handle.mock.calls.find(
    ([channel]) => channel === MANUSCRIPT_EXPORT_CHANNELS[route],
  );
  expect(found).toBeDefined();
  return found![1] as Handler;
}
function raw(route: 'capture' | 'assertCurrent') {
  return route === 'capture' ? { projectPath, registryId: '00001', workId: 'work-a' } : packet();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function noRead() {
  expect(boundary.capture).not.toHaveBeenCalled();
  expect(boundary.verify).not.toHaveBeenCalled();
  expect(boundary.getProject).not.toHaveBeenCalled();
}
function noEffects() {
  expect(boundary.write).not.toHaveBeenCalled();
  expect(boundary.rename).not.toHaveBeenCalled();
  expect(boundary.remove).not.toHaveBeenCalled();
  expect(boundary.mkdir).not.toHaveBeenCalled();
}
beforeEach(() => {
  vi.clearAllMocks();
  boundary.authorize.mockReset().mockReturnValue(projectPath);
  boundary.allowRevealableFile.mockReset().mockImplementation((p: string) => p);
  boundary.assertWritableSafePath.mockReset().mockImplementation((p: string) => p);
  boundary.assertExternalSaveDialogPath.mockReset().mockImplementation((p: string) => p);
  boundary.assertNotInternalProjectMetadataPath.mockReset();
  boundary.assertWithinProject.mockReset();
  boundary.isSafePath.mockReset().mockReturnValue(true);
  boundary.assertNotShowcaseSandboxWrite.mockReset();
  boundary.assertSenderBoundToProject.mockReset().mockReturnValue(undefined);
  boundary.resolveSenderActiveProjectScope.mockReset().mockReturnValue(undefined);
  boundary.showSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: undefined });
  boundary.mkdtemp.mockReset().mockReturnValue('C:/temp/closure-export-pdf-test');
  boundary.loadFile.mockReset().mockResolvedValue(undefined);
  boundary.loadURL.mockReset().mockResolvedValue(undefined);
  boundary.printToPDF.mockReset().mockResolvedValue(Buffer.from('%PDF-1.7-mock'));
  boundary.capture.mockReset().mockImplementation(async () => packet());
  boundary.verify.mockReset().mockResolvedValue(undefined);
  boundary.getProject.mockReset().mockReturnValue({ projectId: '00001', path: projectPath });
  registerManuscriptExportIpc();
});

describe('actual manuscript IPC registration and readonly route admission', () => {
  it('registers the capture, assertCurrent, and pdf export routes without eager side effects', () => {
    expect(boundary.handle.mock.calls.map(([channel]) => channel)).toEqual([
      MANUSCRIPT_EXPORT_CHANNELS.capture,
      MANUSCRIPT_EXPORT_CHANNELS.assertCurrent,
      MANUSCRIPT_EXPORT_CHANNELS.pdf,
    ]);
    noRead();
    noEffects();
  });

  for (const route of ['capture', 'assertCurrent'] as const) {
    it.each(['child-frame', 'missing-frame'] as const)(
      `${route}: rejects %s before authority/registry/source reads`,
      async (kind) => {
        const invokeEvent = event();
        Object.assign(invokeEvent, {
          senderFrame: kind === 'child-frame' ? { isDestroyed: () => false } : undefined,
        });
        await expect(handler(route)(invokeEvent, raw(route))).rejects.toThrow('untrusted-frame');
        expect(boundary.authorize).not.toHaveBeenCalled();
        noRead();
        noEffects();
      },
    );

    it.each(['unassociated', 'wrong-project'] as const)(
      `${route}: honors %s native authority refusal before source reads`,
      async (reason) => {
        boundary.authorize.mockImplementation(() => {
          throw new Error(
            `native IPC: project-${reason === 'unassociated' ? 'unassociated' : 'mismatch'}`,
          );
        });
        const invokeEvent = event();
        await expect(handler(route)(invokeEvent, raw(route))).rejects.toThrow(
          reason === 'unassociated' ? 'project-unassociated' : 'project-mismatch',
        );
        expect(boundary.authorize).toHaveBeenCalledExactlyOnceWith(invokeEvent, projectPath);
        noRead();
        noEffects();
      },
    );

    it.each(['missing-fields', 'unknown-field', 'wrong-binding'] as const)(
      `${route}: rejects strict %s schema input before authority/reads`,
      async (kind) => {
        let invalid: unknown = {};
        if (kind !== 'missing-fields') {
          const value = JSON.parse(JSON.stringify(raw(route)));
          if (kind === 'unknown-field') value.rendererAuthority = true;
          else if (route === 'capture') value.registryId = 'work-id';
          else value.document.sourceRef.work.workId = 'foreign-work';
          invalid = value;
        }
        await expect(handler(route)(event(), invalid)).rejects.toThrow();
        expect(boundary.authorize).not.toHaveBeenCalled();
        noRead();
        noEffects();
      },
    );

    it(`${route}: rechecks live association after the asynchronous read before returning`, async () => {
      const captureGate = deferred<ManuscriptExportSnapshot>();
      const verifyGate = deferred<undefined>();
      if (route === 'capture') boundary.capture.mockReturnValue(captureGate.promise);
      else boundary.verify.mockReturnValue(verifyGate.promise);
      const invokeEvent = event();
      const pending = handler(route)(invokeEvent, raw(route));
      expect(route === 'capture' ? boundary.capture : boundary.verify).toHaveBeenCalledTimes(1);
      boundary.authorize.mockImplementation(() => {
        throw new Error('native IPC: project-unassociated');
      });
      const assertion = expect(pending).rejects.toThrow('project-unassociated');
      if (route === 'capture') captureGate.resolve(packet());
      else verifyGate.resolve(undefined);
      await assertion;
      expect(boundary.authorize).toHaveBeenCalledTimes(2);
      noEffects();
    });

    it.each(manuscriptExportErrorCodeSchema.options)(
      `${route}: transports typed %s as the Electron-safe message code`,
      async (code) => {
        const typed = new ManuscriptExportSnapshotError(
          code,
          'sensitive underlying filesystem detail',
          'chapters/real.md',
        );
        (route === 'capture' ? boundary.capture : boundary.verify).mockRejectedValueOnce(typed);
        try {
          await handler(route)(event(), raw(route));
          throw new Error('Expected typed route refusal');
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe(`manuscript-export:${code}`);
          expect(error).not.toBe(typed);
          expect((error as { code?: unknown }).code).toBeUndefined();
        }
        expect(boundary.authorize).toHaveBeenCalledTimes(1);
        noEffects();
      },
    );
  }

  it('preserves requested path/work fields, forwards the real registry read port, and returns the captured value without effects', async () => {
    const input = Object.freeze({
      projectPath: 'C:/fixture/temporary/../manuscript-a/',
      registryId: '00001',
      workId: 'work-a',
    });
    const snapshot = packet();
    const invokeEvent = event();
    boundary.authorize.mockReturnValue('C:/canonical/manuscript-a');
    boundary.capture.mockImplementation(async (parsed, ports: ManuscriptExportReadPorts) => {
      expect(ports.readProjectRegistration).toBe(boundary.getProject);
      ports.readProjectRegistration(parsed.projectPath);
      return snapshot;
    });
    expect(await handler('capture')(invokeEvent, input)).toBe(snapshot);
    expect(boundary.capture).toHaveBeenCalledExactlyOnceWith(input, {
      readProjectRegistration: boundary.getProject,
    });
    expect(boundary.getProject).toHaveBeenCalledExactlyOnceWith(input.projectPath);
    expect(boundary.authorize.mock.calls).toEqual([
      [invokeEvent, input.projectPath],
      [invokeEvent, input.projectPath],
    ]);
    expect(input.projectPath).toBe('C:/fixture/temporary/../manuscript-a/');
    expect(boundary.verify).not.toHaveBeenCalled();
    noEffects();
  });

  it('validation forwards the complete exact snapshot only to the readonly validator and returns no task/result packet', async () => {
    const snapshot = packet();
    const before = structuredClone(snapshot);
    const invokeEvent = event();
    expect(await handler('assertCurrent')(invokeEvent, snapshot)).toBeUndefined();
    expect(boundary.verify).toHaveBeenCalledExactlyOnceWith(snapshot, {
      readProjectRegistration: boundary.getProject,
    });
    expect(boundary.authorize.mock.calls).toEqual([
      [invokeEvent, projectPath],
      [invokeEvent, projectPath],
    ]);
    expect(snapshot).toEqual(before);
    expect(boundary.capture).not.toHaveBeenCalled();
    expect(boundary.getProject).not.toHaveBeenCalled();
    noEffects();
  });

  it('does not relabel an unexpected exception as a successfully verified source or a fabricated typed result', async () => {
    const original = new Error('unexpected producer failure');
    boundary.verify.mockRejectedValueOnce(original);
    await expect(handler('assertCurrent')(event(), packet())).rejects.toBe(original);
    noEffects();
  });

  it('pdf route renders hidden scriptless A4 PDF, writes atomically, and destroys hidden window + temp dir', async () => {
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const outPdf = pathMod.join(osMod.tmpdir(), `closure-test-export-${Date.now()}.pdf`);
    const res = await handler('pdf')(event(), {
      outputPath: outPdf,
      title: 'Test Novel',
      locale: 'ja-JP',
      html: '<h1>Test Novel</h1><p>正文段落</p>',
    });
    expect(res).toEqual({ ok: true, outputPath: pathMod.resolve(outPdf) });
    expect(boundary.assertNotShowcaseSandboxWrite).toHaveBeenCalledWith({
      filePath: pathMod.resolve(outPdf),
      event: expect.anything(),
    });
    expect(boundary.assertWritableSafePath).toHaveBeenCalledWith(pathMod.resolve(outPdf));
    expect(boundary.browserWindowCtor).toHaveBeenCalledOnce();
    const writtenHtml = String(boundary.write.mock.calls[0]?.[1] ?? '');
    expect(writtenHtml).toContain('<html lang="ja-JP">');
    const winOpts = boundary.browserWindowCtor.mock.calls[0]![0] as {
      show: boolean;
      webPreferences: Record<string, unknown>;
    };
    expect(winOpts.show).toBe(false);
    expect(winOpts.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
    });
    expect(boundary.loadFile).toHaveBeenCalledOnce();
    expect(boundary.printToPDF).toHaveBeenCalledWith({ printBackground: true, pageSize: 'A4' });
    expect(boundary.rename).toHaveBeenCalledOnce();
    expect(boundary.destroy).toHaveBeenCalledOnce();
    expect(boundary.rm).toHaveBeenCalledWith('C:/temp/closure-export-pdf-test', {
      recursive: true,
      force: true,
    });
  });

  it('P0-02: pdf route uses showSaveDialog for external export when outputPath is omitted, handles cancel, and blocks 00000 sandbox / .git writes', async () => {
    const pathMod = await import('node:path');
    // 1. User cancels save dialog
    boundary.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: undefined });
    expect(
      await handler('pdf')(event(), {
        suggestedFileName: 'my-book.pdf',
        title: 'My Book',
        html: '<p>Hello</p>',
      }),
    ).toEqual({ ok: false, cancelled: true });
    noEffects();

    // 2. User chooses external path outside project roots -> validated via side-effect-free assertExternalSaveDialogPath
    const osMod = await import('node:os');
    const externalOut = pathMod.resolve(osMod.tmpdir(), `closure-external-save-${Date.now()}.pdf`);
    boundary.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: externalOut });
    expect(
      await handler('pdf')(event(), {
        suggestedFileName: 'my-book.pdf',
        title: 'My Book',
        html: '<p>Hello</p>',
      }),
    ).toEqual({ ok: true, outputPath: externalOut });
    expect(boundary.assertExternalSaveDialogPath).toHaveBeenCalledWith(externalOut, {
      allowedExtensions: ['.pdf'],
    });
    expect(boundary.assertWritableSafePath).not.toHaveBeenCalled();
    expect(boundary.allowRevealableFile).toHaveBeenCalledWith(externalOut);

    // 3. Attempting to write inside 00000 showcase sandbox is blocked
    boundary.assertNotShowcaseSandboxWrite.mockImplementationOnce(() => {
      throw new Error('showcase-sandbox-readonly');
    });
    expect(
      await handler('pdf')(event(), {
        outputPath: 'C:/showcase-sandbox/magical-girl-rice-shower/exports/book.pdf',
        title: 'Showcase',
        html: '<p>Blocked</p>',
      }),
    ).toEqual({ ok: false, error: 'showcase-sandbox-readonly' });

    // 4. Attempting to write inside .git directory is blocked
    expect(
      await handler('pdf')(event(), {
        outputPath: 'C:/fixture/manuscript-a/.git/evil.pdf',
        title: 'Git',
        html: '<p>Blocked</p>',
      }),
    ).toEqual({ ok: false, error: 'manuscript-export:protected-git-path' });
  });

  it('pdf route rejects untrusted frames, unsafe paths, and destroys window even when printToPDF fails', async () => {
    const untrusted = event();
    Object.assign(untrusted, { senderFrame: { isDestroyed: () => false } });
    await expect(
      handler('pdf')(untrusted, {
        outputPath: 'C:/fixture/novel.pdf',
        title: 'T',
        html: '<p>x</p>',
      }),
    ).rejects.toThrow('untrusted-frame');

    expect(
      await handler('pdf')(event(), {
        outputPath: 'C:/fixture/novel.txt',
        title: 'T',
        html: '<p>x</p>',
      }),
    ).toEqual({ ok: false, error: 'Output path must end with .pdf' });

    boundary.printToPDF.mockRejectedValueOnce(new Error('print-failed'));
    expect(
      await handler('pdf')(event(), {
        outputPath: 'C:/fixture/novel.pdf',
        title: 'T',
        html: '<p>x</p>',
      }),
    ).toEqual({ ok: false, error: 'print-failed' });
    expect(boundary.destroy).toHaveBeenCalledOnce();
  });
});
