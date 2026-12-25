import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const mocks = vi.hoisted(() => ({
  app: { getVersion: () => '0.5.0-beta.1', isPackaged: false },
  ipcHandlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  showSaveDialog: vi.fn(),
  showItemInFolder: vi.fn(),
  printToPDF: vi.fn(async () => Buffer.from('%PDF-1.7\n%mock\n')),
}));

vi.mock('electron', () => ({
  app: mocks.app,
  ipcMain: {
    handle: vi.fn(
      (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        mocks.ipcHandlers.set(channel, fn);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      mocks.ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  dialog: {
    showSaveDialog: mocks.showSaveDialog,
  },
  shell: {
    openExternal: vi.fn(),
    showItemInFolder: mocks.showItemInFolder,
  },
  BrowserWindow: Object.assign(
    function MockBrowserWindow() {
      return {
        loadFile: vi.fn(async () => undefined),
        loadURL: vi.fn(async () => undefined),
        isDestroyed: () => false,
        destroy: vi.fn(),
        webContents: {
          setWindowOpenHandler: vi.fn(),
          on: vi.fn(),
          printToPDF: mocks.printToPDF,
          send: vi.fn(),
        },
      };
    },
    {
      getAllWindows: vi.fn(() => []),
      fromWebContents: vi.fn(() => undefined),
    },
  ),
}));

vi.mock('electron-updater', () => ({
  default: { autoUpdater: { on: vi.fn() } },
}));

vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { MANUSCRIPT_EXPORT_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import {
  buildManuscriptVisualExport,
  type ExportChapterInput,
  type VisualExportProjectBindings,
} from '../main/fs/manuscriptExportVisuals';
import { deleteDeepInquiryRun, deleteDeepReadingSession } from '../main/ipc/deepInquiryIpc';
import { registerManuscriptExportIpc } from '../main/ipc/manuscriptExportIpc';
import {
  allowPath,
  allowRevealableFile,
  assertRevealablePath,
  assertSafePath,
  assertWritableSafePath,
  clearRevealableFiles,
  getRevealableRoots,
  revokePath,
  revokeRevealableFile,
} from '../main/core/pathGuard';
import { checkForUpdate, compareSemver } from '../main/ipc/updateIpc';
import {
  createInquiryRun,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelDriver,
} from '../main/runtime/deepInquiry/modelDriver';
import {
  runDeepReadingAction,
  startDeepReadingSession,
} from '../main/runtime/deepInquiry/readingEngine';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSyntheticPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const tempDirs: string[] = [];
const allowedDirs: string[] = [];

function createTempDir(prefix: string, allowProject = false): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  if (allowProject) {
    allowPath(dir);
    allowedDirs.push(dir);
  }
  return dir;
}

function makeMainFrameEvent(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 101, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

afterEach(() => {
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
  clearRevealableFiles();
  mocks.app.isPackaged = false;
  mocks.app.getVersion = () => '0.5.0-beta.1';
  vi.unstubAllGlobals();
  while (allowedDirs.length > 0) {
    revokePath(allowedDirs.pop()!);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Round 11 Micro P1-1: Visual DOCX OOXML root namespace & package integrity', () => {
  it('writes standard ECMA-376 wordprocessingml/2006/main namespace in word/document.xml with zero broken namespaces', async () => {
    const projectDir = createTempDir('closure-r11-docx-', true);
    mkdirSync(path.join(projectDir, 'assets', 'images'), { recursive: true });
    writeFileSync(path.join(projectDir, 'assets/images/cover.png'), makeSyntheticPng(832, 1216));
    writeFileSync(path.join(projectDir, 'assets/images/ch1.png'), makeSyntheticPng(1024, 768));

    const chapters: ExportChapterInput[] = [
      {
        id: 'ch-01',
        title: '第一章 雨夜长街',
        body: '# 第一章 雨夜长街\n\n他握紧**玄铁长剑**，在*细雨*中缓步前行。',
      },
    ];
    const bindings: VisualExportProjectBindings = {
      cover: { assetId: 'cover-1', relativePath: 'assets/images/cover.png', caption: '书封' },
      chapterIllustrations: [
        {
          chapterId: 'ch-01',
          placement: 'chapter_header',
          variant: 'color_cg',
          asset: { assetId: 'illus-1', relativePath: 'assets/images/ch1.png', caption: '雨夜插画' },
        },
      ],
    };

    const res = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '测试长篇',
      format: 'docx',
      chapters,
      bindings,
      visualOptions: {
        includeCover: true,
        includeChapterIllustrations: true,
      },
    });

    expect(res.ok).toBe(true);
    expect(res.buffer).toBeInstanceOf(Buffer);
    expect(res.embeddedAssetCount).toBe(2);

    const zip = await JSZip.loadAsync(res.buffer!);
    const documentXml = await zip.file('word/document.xml')?.async('string');
    const stylesXml = await zip.file('word/styles.xml')?.async('string');
    const contentTypesXml = await zip.file('[Content_Types].xml')?.async('string');
    const rootRelsXml = await zip.file('_rels/.rels')?.async('string');
    const docRelsXml = await zip.file('word/_rels/document.xml.rels')?.async('string');

    expect(documentXml).toBeDefined();
    expect(documentXml).toContain(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    );
    expect(documentXml).not.toContain(
      'http://schemas.openxmlformats.org/wordprocessingml/2006/wordprocessingml',
    );
    expect(documentXml).toContain(
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"',
    );
    expect(documentXml).toContain(
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
    );
    expect(documentXml).toContain(
      'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"',
    );
    expect(documentXml).toContain('玄铁长剑');

    expect(stylesXml).toContain(
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    );
    expect(contentTypesXml).toContain(
      'xmlns="http://schemas.openxmlformats.org/package/2006/content-types"',
    );
    expect(contentTypesXml).toContain('PartName="/word/document.xml"');
    expect(contentTypesXml).toContain('PartName="/word/styles.xml"');
    expect(rootRelsXml).toContain(
      'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"',
    );
    expect(rootRelsXml).toContain('Target="word/document.xml"');
    expect(docRelsXml).toContain(
      'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"',
    );
    expect(docRelsXml).toContain('Id="rIdStyles"');
    expect(docRelsXml).toContain(
      'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
    );
  });
});

describe('Round 11 Micro P1-2: deleteDeepInquiryRun & deleteDeepReadingSession stop/drain + shared SQLite safety', () => {
  it('aborts a running inquiry run, waits for its in-memory loop to drain before deleting DB/artifacts, and leaves no ghost files', async () => {
    const projectDir = createTempDir('closure-r11-inq-running-', true);
    let signalAborted = false;
    let driverStartedResolve!: () => void;
    const driverStarted = new Promise<void>((r) => {
      driverStartedResolve = r;
    });
    let driverDrainCompleted = false;

    const blockingDriver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      complete: ({ signal }) =>
        new Promise((_resolve, reject) => {
          driverStartedResolve();
          const onAbort = () => {
            signalAborted = true;
            setTimeout(() => {
              driverDrainCompleted = true;
              reject(new Error('aborted-by-delete'));
            }, 40);
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
    };
    setDeepInquiryModelDriverForTests(blockingDriver);

    const created = await createInquiryRun({
      projectPath: projectDir,
      rootQuestion: '测试运行中推演被删除时是否中止并排空',
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;
    const runArtifactDir = path.join(projectDir, '.closure', 'inquiry', 'runs', runId);
    mkdirSync(runArtifactDir, { recursive: true });
    writeFileSync(path.join(runArtifactDir, 'draft.md'), 'temp', 'utf8');

    await driverStarted;
    const storeBefore = getDeepInquiryStore(projectDir);
    expect(storeBefore.getRunSummary(runId)?.status).toBe('running');

    const delRes = await deleteDeepInquiryRun(projectDir, runId);
    expect(delRes.ok).toBe(true);
    expect(delRes.deleted).toBe(true);
    expect(signalAborted).toBe(true);
    expect(driverDrainCompleted).toBe(true);
    expect(storeBefore.isOpen()).toBe(true);
    expect(storeBefore.getRunSummary(runId)).toBeUndefined();
    expect(existsSync(runArtifactDir)).toBe(false);
  });

  it('deleting a historical run or reading session does NOT close the shared project SQLite handle or disturb a concurrent running run', async () => {
    const projectDir = createTempDir('closure-r11-inq-concurrent-', true);
    let runAResume!: () => void;
    const runAGate = new Promise<void>((r) => {
      runAResume = r;
    });
    let runAStartedResolve!: () => void;
    const runAStarted = new Promise<void>((r) => {
      runAStartedResolve = r;
    });
    let callCount = 0;

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      complete: async ({ signal }) => {
        callCount += 1;
        if (callCount === 1) {
          runAStartedResolve();
          await Promise.race([
            runAGate,
            new Promise<void>((_, reject) => {
              signal?.addEventListener('abort', () => reject(new Error('unexpected-abort')), {
                once: true,
              });
            }),
          ]);
        }
        return {
          text: '{"subtasks":[]}',
          inputTokens: 10,
          outputTokens: 10,
          totalTokens: 20,
          modelLabel: 'mock',
          supportsVision: false,
        };
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    const createdA = await createInquiryRun({
      projectPath: projectDir,
      rootQuestion: '并发推演 A（保持运行）',
    });
    expect(createdA.ok).toBe(true);
    const runAId = createdA.run!.runId;
    await runAStarted;

    const sharedStore = getDeepInquiryStore(projectDir);
    const now = Date.now();
    // Seed a historical completed run B and a reading session R in the same project DB
    sharedStore.insertRun({
      summary: {
        runId: 'inq-history-b',
        projectPath: projectDir,
        slug: 'history-b',
        mode: 'research',
        title: '历史推演 B',
        rootQuestion: '历史问题',
        genrePreset: 'auto',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 100,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: '.closure/inquiry/runs/inq-history-b',
        createdAtMs: now - 10_000,
        updatedAtMs: now - 5_000,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    sharedStore.insertReadingSession({
      sessionId: 'read-history-1',
      projectPath: projectDir,
      slug: 'read-history-1',
      title: '历史阅读会话',
      docIds: ['doc-1'],
      status: 'active',
      turnCount: 0,
      artifactDirRelPath: '.closure/inquiry/reading/read-history-1',
      createdAtMs: now - 9_000,
      updatedAtMs: now - 4_000,
    });

    // Delete historical run B while run A is actively running
    const delRunB = await deleteDeepInquiryRun(projectDir, 'inq-history-b');
    expect(delRunB.ok).toBe(true);
    expect(delRunB.deleted).toBe(true);
    expect(sharedStore.isOpen()).toBe(true);
    expect(getDeepInquiryStore(projectDir)).toBe(sharedStore);
    expect(sharedStore.getRunSummary(runAId)?.status).toBe('running');

    // Delete historical reading session while run A is STILL running
    const delRead = await deleteDeepReadingSession(projectDir, 'read-history-1');
    expect(delRead.ok).toBe(true);
    expect(delRead.deleted).toBe(true);
    expect(sharedStore.isOpen()).toBe(true);
    expect(getDeepInquiryStore(projectDir)).toBe(sharedStore);
    expect(sharedStore.getRunSummary(runAId)?.status).toBe('running');

    // Let run A finish — must NOT throw "The database connection is not open" or be flipped to interrupted
    runAResume();
    const detailA = await waitForInquiryRunIdle(projectDir, runAId);
    expect(detailA.ok).toBe(true);
    expect(detailA.run?.status).not.toBe('interrupted');
    expect(sharedStore.isOpen()).toBe(true);
  });

  it('aborts and drains an actively running deep reading session before deleting it without recreating artifacts', async () => {
    const projectDir = createTempDir('closure-r11-read-running-', true);
    const sharedStore = getDeepInquiryStore(projectDir);
    const now = Date.now();
    const sessionId = 'read-live-01';
    const sessionArtifactDir = path.join(projectDir, '.closure', 'inquiry', 'reading', sessionId);
    mkdirSync(sessionArtifactDir, { recursive: true });
    writeFileSync(path.join(sessionArtifactDir, 'HIGHLIGHTS.md'), 'old', 'utf8');

    sharedStore.insertReadingSession({
      sessionId,
      projectPath: projectDir,
      slug: sessionId,
      title: '正在运行的共读',
      docIds: ['doc-missing'],
      status: 'active',
      turnCount: 0,
      artifactDirRelPath: `.closure/inquiry/reading/${sessionId}`,
      createdAtMs: now,
      updatedAtMs: now,
    });

    let readingAborted = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((r) => {
      startedResolve = r;
    });
    let drained = false;

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      complete: ({ signal }) =>
        new Promise((_resolve, reject) => {
          startedResolve();
          const onAbort = () => {
            readingAborted = true;
            setTimeout(() => {
              drained = true;
              reject(new Error('reading-aborted'));
            }, 35);
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
    });

    const actionPromise = runDeepReadingAction({
      projectPath: projectDir,
      sessionId,
      actionKind: 'overview',
    });
    await started;

    const delRes = await deleteDeepReadingSession(projectDir, sessionId);
    const actionRes = await actionPromise;

    expect(delRes.ok).toBe(true);
    expect(delRes.deleted).toBe(true);
    expect(readingAborted).toBe(true);
    expect(drained).toBe(true);
    expect(actionRes.ok).toBe(false);
    expect(sharedStore.isOpen()).toBe(true);
    expect(sharedStore.getReadingSession(sessionId)).toBeUndefined();
    expect(existsSync(sessionArtifactDir)).toBe(false);
    // Keep startDeepReadingSession referenced to ensure module exports remain intact
    expect(typeof startDeepReadingSession).toBe('function');
  });
});

describe('Round 11 Micro P2-1: SemVer 2.0 prerelease & build metadata comparison in updateIpc', () => {
  it('enforces full SemVer 2.0 precedence chain (numeric vs alpha, length, release > prerelease, +build ignored)', () => {
    const ordered = [
      '0.5.0-1',
      '0.5.0-alpha',
      '0.5.0-alpha.1',
      '0.5.0-alpha.beta',
      '0.5.0-beta',
      '0.5.0-beta.1',
      '0.5.0-beta.2',
      '0.5.0-beta.11',
      '0.5.0-beta-1',
      '0.5.0-beta-2',
      '0.5.0-rc.1',
      '0.5.0',
      '0.5.1-alpha.1',
      '0.5.1',
    ];
    for (let i = 0; i < ordered.length; i += 1) {
      expect(compareSemver(ordered[i]!, ordered[i]!)).toBe(0);
      for (let j = i + 1; j < ordered.length; j += 1) {
        expect(compareSemver(ordered[i]!, ordered[j]!)).toBeLessThan(0);
        expect(compareSemver(ordered[j]!, ordered[i]!)).toBeGreaterThan(0);
      }
    }

    expect(compareSemver('v0.5.0', '0.5.0-rc.1')).toBeGreaterThan(0);
    expect(compareSemver('0.5.0+20261126', '0.5.0+build.99')).toBe(0);
    expect(compareSemver('0.5.0-beta.2+sha.abc', '0.5.0-beta.2+sha.def')).toBe(0);
    expect(compareSemver('0.5.0+build.1', '0.5.0-rc.1+build.999')).toBeGreaterThan(0);
  });

  it('detects stable 0.5.0 as an available update when currently running 0.5.0-beta.1', async () => {
    mocks.app.isPackaged = true;
    mocks.app.getVersion = () => '0.5.0-beta.1';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ tag_name: 'v0.5.0', body: 'Stable release' }),
      }),
    );

    const res = await checkForUpdate();
    expect(res).toMatchObject({
      status: 'available',
      currentVersion: '0.5.0-beta.1',
      latestVersion: '0.5.0',
      manual: true,
    });
  });
});

describe('Round 11 Macro P2-1: Single-file short-lived reveal grant for external PDF export', () => {
  it('allowRevealableFile grants reveal ONLY to that exact file, refuses siblings/parent dir/read/write, and honors TTL & revoke', async () => {
    const externalDir = createTempDir('closure-r11-external-desktop-', false);
    const exportedPdf = path.join(externalDir, 'my-novel.pdf');
    const siblingSecret = path.join(externalDir, 'passwords.txt');
    writeFileSync(exportedPdf, '%PDF-1.7', 'utf8');
    writeFileSync(siblingSecret, 'secret', 'utf8');

    const rootsBefore = [...getRevealableRoots()];
    expect(() => assertRevealablePath(exportedPdf)).toThrow(/outside revealable scope/i);
    expect(() => allowRevealableFile(externalDir)).toThrow(/directory/i);

    allowRevealableFile(exportedPdf, 60_000);

    // Exact file is revealable
    expect(() => assertRevealablePath(exportedPdf)).not.toThrow();
    // Parent dir & sibling file remain strictly denied
    expect(() => assertRevealablePath(externalDir)).toThrow(/outside revealable scope/i);
    expect(() => assertRevealablePath(siblingSecret)).toThrow(/outside revealable scope/i);
    // Read & write scopes remain strictly untouched
    expect(() => assertSafePath(exportedPdf)).toThrow(/outside allowed scope/i);
    expect(() => assertWritableSafePath(exportedPdf)).toThrow(/outside writable scope/i);
    // Directory-level revealableRoots is completely unchanged
    expect([...getRevealableRoots()]).toEqual(rootsBefore);

    // Symlink pointing to sibling file must NOT bypass exact-file reveal check
    const symToSibling = path.join(externalDir, 'sneaky.pdf');
    let symlinkCreated = false;
    try {
      symlinkSync(siblingSecret, symToSibling);
      symlinkCreated = true;
    } catch {
      // Skip symlink check if OS user lacks symlink privileges
    }
    if (symlinkCreated) {
      expect(() => assertRevealablePath(symToSibling)).toThrow(/outside revealable scope/i);
    }

    // Revoke immediately removes access
    revokeRevealableFile(exportedPdf);
    expect(() => assertRevealablePath(exportedPdf)).toThrow(/outside revealable scope/i);

    // TTL expiration removes access automatically
    allowRevealableFile(exportedPdf, 20);
    expect(() => assertRevealablePath(exportedPdf)).not.toThrow();
    await new Promise((r) => setTimeout(r, 40));
    expect(() => assertRevealablePath(exportedPdf)).toThrow(/outside revealable scope/i);
  });

  it('manuscript-export:pdf via OS Save Dialog grants exact single-file reveal permission to the written PDF only', async () => {
    registerManuscriptExportIpc();
    const pdfHandler = mocks.ipcHandlers.get(MANUSCRIPT_EXPORT_CHANNELS.pdf);
    expect(pdfHandler).toBeDefined();

    const externalDir = createTempDir('closure-r11-pdf-dialog-', false);
    const outPdf = path.join(externalDir, 'export-book.pdf');
    const siblingPdf = path.join(externalDir, 'other-book.pdf');
    writeFileSync(siblingPdf, '%PDF-1.7-other', 'utf8');

    const rootsBefore = [...getRevealableRoots()];
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: outPdf });

    const res = (await pdfHandler!(makeMainFrameEvent(), {
      suggestedFileName: 'export-book.pdf',
      title: '外部导出测试',
      html: '<h1>外部导出测试</h1><p>正文内容</p>',
    })) as { ok: boolean; outputPath?: string };

    expect(res.ok).toBe(true);
    expect(res.outputPath).toBeDefined();
    expect(existsSync(res.outputPath!)).toBe(true);

    // The exported external PDF can now be revealed in Explorer/Finder
    expect(() => assertRevealablePath(res.outputPath!)).not.toThrow();
    // Sibling PDF & parent directory remain strictly blocked
    expect(() => assertRevealablePath(siblingPdf)).toThrow(/outside revealable scope/i);
    expect(() => assertRevealablePath(externalDir)).toThrow(/outside revealable scope/i);
    expect([...getRevealableRoots()]).toEqual(rootsBefore);
  });
});
