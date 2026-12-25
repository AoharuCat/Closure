import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANUSCRIPT_EXPORT_CHANNELS,
  RESEARCH_MANAGED_TOOLS_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';

const hoisted = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  showSaveDialog: vi.fn(),
  browserWindowCtor: vi.fn(),
  printToPDF: vi.fn(async () => Buffer.from('%PDF-1.7-r14-mock')),
  loadFile: vi.fn(async () => undefined),
  loadURL: vi.fn(async () => undefined),
  destroyWin: vi.fn(),
  userDataDir: '',
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'userData' && hoisted.userDataDir) return hoisted.userDataDir;
      return path.join(hoisted.userDataDir || os.tmpdir(), `r14-${name}`);
    }),
    getAppPath: vi.fn(() => os.tmpdir()),
    isPackaged: false,
    isReady: vi.fn(() => true),
  },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        hoisted.ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      hoisted.ipcHandlers.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: hoisted.showSaveDialog,
  },
  shell: {
    trashItem: vi.fn(async () => undefined),
  },
  BrowserWindow: Object.assign(
    function MockBrowserWindow(opts: unknown) {
      hoisted.browserWindowCtor(opts);
      return {
        loadFile: hoisted.loadFile,
        loadURL: hoisted.loadURL,
        isDestroyed: () => false,
        destroy: hoisted.destroyWin,
        webContents: {
          setWindowOpenHandler: vi.fn(),
          on: vi.fn(),
          printToPDF: hoisted.printToPDF,
        },
      };
    },
    {
      getAllWindows: vi.fn(() => []),
      getFocusedWindow: vi.fn(() => null),
      fromWebContents: vi.fn(() => undefined),
    },
  ),
}));

import {
  MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR,
  _resetManagedToolsStateForTest,
  _setManagedToolsDepsForTest,
  _setManagedToolsRootForTest,
  getManagedToolsConfigPath,
  isAllowedManagedToolExecutableName,
  runManagedToolAction,
} from '../main/research/managedTools';
import { registerResearchConfigIpc } from '../main/ipc/researchConfigIpc';
import { registerCocreationKernelIpc } from '../main/ipc/cocreationKernelIpc';
import { createCocreationKernelService } from '../main/runtime/cocreationKernelService';
import { registerManuscriptExportIpc } from '../main/ipc/manuscriptExportIpc';
import { registerSafeDeleteIpc, SAFE_DELETE_IPC_CHANNELS } from '../main/ipc/safeDeleteCoordinator';
import {
  buildManuscriptVisualExport,
  escapeXml,
  renderInlineMarkdownXhtml,
} from '../main/fs/manuscriptExportVisuals';
import { renderPdfViaHiddenElectronWindow } from '../main/research/windowsNativeOcr';
import {
  allowPath,
  allowReadableStaticRoot,
  revokePath,
  revokeReadableStaticRoot,
} from '../main/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import { rmBestEffort } from './rmBestEffort';

function makeMainFrameEvent(senderId = 1001): IpcMainInvokeEvent {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  return {
    sender: {
      id: senderId,
      mainFrame,
      isDestroyed: () => false,
      once: vi.fn(),
      removeListener: vi.fn(),
    },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

/** Strict tag-balance checker for well-nested XML/XHTML fragments (detects crossing/unclosed tags). */
function assertWellNestedXmlTags(xmlFragment: string): void {
  const tagRe = /<\/?([a-zA-Z_][\w:.-]*)(?:\s[^>]*)?>/g;
  const stack: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xmlFragment)) !== null) {
    const full = m[0];
    const name = m[1]!;
    if (full.endsWith('/>')) continue;
    if (full.startsWith('</')) {
      const top = stack.pop();
      expect(
        top,
        `Unexpected closing tag </${name}> while stack top was <${top ?? 'empty'}> in: ${xmlFragment}`,
      ).toBe(name);
    } else {
      stack.push(name);
    }
  }
  expect(stack, `Unclosed XML tags remaining in: ${xmlFragment}`).toEqual([]);
}

describe('Round 14 (Convergence #10) Shell Security / IPC / Export / OCR Fixes', () => {
  const tempRoots: string[] = [];
  const allowedPaths: string[] = [];
  const readonlyPaths: string[] = [];
  const disposers: Array<() => void> = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.ipcHandlers.clear();
    hoisted.userDataDir = makeTempDir('closure-r14-userdata-');
    hoisted.showSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: undefined });
    hoisted.printToPDF.mockReset().mockResolvedValue(Buffer.from('%PDF-1.7-r14-mock'));
    registerShowcaseSenderProjectResolver(null);
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
    while (allowedPaths.length > 0) {
      revokePath(allowedPaths.pop()!);
    }
    while (readonlyPaths.length > 0) {
      revokeReadableStaticRoot(readonlyPaths.pop()!);
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      try {
        closeProjectSqliteDatabase(dir);
      } catch {
        // ignore if never opened
      }
      rmBestEffort(dir);
    }
  });

  // ── Fix #1: research:managed-tools-action set-path & pick-path ──
  describe('Fix #1: managed-tools set-path Fail-Closed & pick-path executable validation', () => {
    it('rejects renderer IPC set-path fail-closed without persisting config or running execFile', async () => {
      const rootDir = makeTempDir('closure-r14-tools-');
      const binDir = path.join(rootDir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const fakeFfmpeg = path.join(binDir, 'ffmpeg.exe');
      const fakeCmd = path.join(binDir, 'cmd.exe');
      writeFileSync(fakeFfmpeg, 'MZ-ffmpeg');
      writeFileSync(fakeCmd, 'MZ-cmd');

      const probeVersionSpy = vi.fn(async () => 'should-never-run');
      _setManagedToolsRootForTest(rootDir);
      _setManagedToolsDepsForTest({
        platform: 'win32',
        arch: 'x64',
        homedir: path.join(rootDir, 'home'),
        env: { PATH: '' },
        regQueryFn: () => null,
        probeVersionFn: probeVersionSpy,
      });

      registerResearchConfigIpc();
      const actionHandler = hoisted.ipcHandlers.get(RESEARCH_MANAGED_TOOLS_CHANNELS.ACTION)!;
      expect(actionHandler).toBeDefined();

      const res = await actionHandler(makeMainFrameEvent(), {
        action: 'set-path',
        toolId: 'ffmpeg',
        executablePath: fakeCmd,
      });
      expect(res).toEqual({
        ok: false,
        error: MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR,
      });
      expect(existsSync(getManagedToolsConfigPath())).toBe(false);
      expect(probeVersionSpy).not.toHaveBeenCalled();

      // Defense in depth: managedTools.ts itself also rejects source='ipc'
      await expect(
        runManagedToolAction(
          { action: 'set-path', toolId: 'ffmpeg', executablePath: fakeFfmpeg },
          { source: 'ipc' },
        ),
      ).rejects.toThrow(MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR);
      expect(probeVersionSpy).not.toHaveBeenCalled();
    });

    it('pick-path rejects unexpected binaries, internal metadata paths, and symlinks, while accepting legitimate ffmpeg.exe', async () => {
      const rootDir = makeTempDir('closure-r14-pick-');
      const binDir = path.join(rootDir, 'bin');
      const gitDir = path.join(rootDir, 'proj', '.git');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(gitDir, { recursive: true });

      const evilExe = path.join(binDir, 'calc.exe');
      const badScript = path.join(binDir, 'ffmpeg.bat');
      const gitFfmpeg = path.join(gitDir, 'ffmpeg.exe');
      const validFfmpeg = path.join(binDir, 'ffmpeg.exe');
      const validFfprobe = path.join(binDir, 'ffprobe.exe');
      writeFileSync(evilExe, 'MZ-calc');
      writeFileSync(badScript, '@echo evil');
      writeFileSync(gitFfmpeg, 'MZ-git-ffmpeg');
      writeFileSync(validFfmpeg, 'MZ-valid-ffmpeg');
      writeFileSync(validFfprobe, 'MZ-valid-ffprobe');

      let pickedPath = evilExe;
      const probeVersionSpy = vi.fn(async () => 'ffmpeg version 7.0');
      _setManagedToolsRootForTest(rootDir);
      _setManagedToolsDepsForTest({
        platform: 'win32',
        arch: 'x64',
        homedir: path.join(rootDir, 'home'),
        env: { PATH: '' },
        regQueryFn: () => null,
        pickFileFn: async () => pickedPath,
        probeVersionFn: probeVersionSpy,
      });

      // 1. Unexpected binary name rejected before persisting or probing
      await expect(runManagedToolAction({ action: 'pick-path', toolId: 'ffmpeg' })).rejects.toThrow(
        /managed-tool-unexpected-executable/,
      );
      expect(probeVersionSpy).not.toHaveBeenCalled();

      // 2. Dangerous script extension rejected
      pickedPath = badScript;
      await expect(runManagedToolAction({ action: 'pick-path', toolId: 'ffmpeg' })).rejects.toThrow(
        /managed-tool-unexpected-executable/,
      );
      expect(probeVersionSpy).not.toHaveBeenCalled();

      // 3. Internal metadata path (.git/ffmpeg.exe) rejected
      pickedPath = gitFfmpeg;
      await expect(runManagedToolAction({ action: 'pick-path', toolId: 'ffmpeg' })).rejects.toThrow(
        /internal project metadata/i,
      );
      expect(probeVersionSpy).not.toHaveBeenCalled();

      // 4. Symlink rejected (when host permits symlink creation)
      const symlinkPath = path.join(binDir, 'symlink-dir', 'ffmpeg.exe');
      mkdirSync(path.dirname(symlinkPath), { recursive: true });
      let symlinkCreated = false;
      try {
        symlinkSync(validFfmpeg, symlinkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may forbid symlink creation
      }
      if (symlinkCreated) {
        pickedPath = symlinkPath;
        await expect(
          runManagedToolAction({ action: 'pick-path', toolId: 'ffmpeg' }),
        ).rejects.toThrow(/managed-tool-symlink-forbidden/);
        expect(probeVersionSpy).not.toHaveBeenCalled();
      }

      // 4b. Relative paths, UNC/device paths, and leading/trailing-space/dot filenames are rejected fail-closed
      for (const badPath of [
        './ffmpeg.exe',
        '../ffmpeg.exe',
        '\\\\evil-host\\share\\ffmpeg.exe',
        '//evil-host/share/ffmpeg.exe',
        '\\\\?\\C:\\bin\\ffmpeg.exe',
        ` ${validFfmpeg}`,
        `${validFfmpeg} `,
      ]) {
        pickedPath = badPath;
        await expect(
          runManagedToolAction({ action: 'pick-path', toolId: 'ffmpeg' }),
        ).rejects.toThrow(/managed-tool-invalid-path/);
      }
      expect(isAllowedManagedToolExecutableName('ffmpeg', 'C:\\bin\\ ffmpeg.exe', 'win32')).toBe(
        false,
      );
      expect(isAllowedManagedToolExecutableName('ffmpeg', 'C:\\bin\\ffmpeg.exe ', 'win32')).toBe(
        false,
      );
      expect(isAllowedManagedToolExecutableName('ffmpeg', 'C:\\bin\\ffmpeg.exe.', 'win32')).toBe(
        false,
      );
      const leadingSpaceFfmpeg = path.join(binDir, ' ffmpeg.exe');
      writeFileSync(leadingSpaceFfmpeg, 'MZ-space-ffmpeg');
      pickedPath = leadingSpaceFfmpeg;
      await expect(runManagedToolAction({ action: 'pick-path', toolId: 'ffmpeg' })).rejects.toThrow(
        /managed-tool-unexpected-executable/,
      );
      expect(probeVersionSpy).not.toHaveBeenCalled();

      // 5. Legitimate regular ffmpeg.exe succeeds and derives sibling ffprobe.exe
      pickedPath = validFfmpeg;
      const snap = await runManagedToolAction(
        { action: 'pick-path', toolId: 'ffmpeg' },
        { source: 'ipc' },
      );
      expect(snap.tools.ffmpeg).toMatchObject({
        state: 'ready',
        source: 'custom',
        executablePath: validFfmpeg,
        auxExecutablePath: validFfprobe,
      });
      expect(probeVersionSpy).toHaveBeenCalledTimes(1);
    });
  });

  // ── Fix #2: cocreation:* pathGuard + assertSenderBoundToProject ──
  describe('Fix #2: cocreation:* 26 IPC channels enforce pathGuard and sender project binding', () => {
    it('enforces assertSafePath on reads, assertWritableSafePath + showcase guard on writes/billing, and sender binding across projects', async () => {
      const projectA = makeTempDir('closure-r14-cocreation-a-');
      const projectB = makeTempDir('closure-r14-cocreation-b-');
      const readonlyDir = makeTempDir('closure-r14-cocreation-ro-');
      const outsideDir = makeTempDir('closure-r14-cocreation-out-');
      const showcaseDir = path.join(makeTempDir('closure-r14-showcase-'), SHOWCASE_SANDBOX_SUBDIR);
      mkdirSync(showcaseDir, { recursive: true });

      allowPath(projectA);
      allowedPaths.push(projectA);
      allowPath(projectB);
      allowedPaths.push(projectB);
      allowReadableStaticRoot(readonlyDir);
      readonlyPaths.push(readonlyDir);

      const handlers = new Map<string, (ev: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
      const service = createCocreationKernelService({
        drawGenerator: async () => 'variant output',
      });
      const dispose = registerCocreationKernelIpc({
        service,
        ipc: {
          handle: (ch, fn) => {
            handlers.set(ch, fn);
          },
          removeHandler: (ch) => {
            handlers.delete(ch);
          },
        },
        resolveAuthoritativeSessionMode: () => 'execution',
      });
      disposers.push(dispose);

      const evA = makeMainFrameEvent(2001);
      const evShowcase = makeMainFrameEvent(2002);

      // 1. Unbound sender still blocked by pathGuard on outside path (read & write)
      await expect(
        handlers.get('cocreation:style-samples-list')!(evA, { projectPath: outsideDir }),
      ).rejects.toThrow(/Path outside allowed scope/);

      await expect(
        handlers.get('cocreation:style-diff-record')!(evA, {
          projectPath: outsideDir,
          chapterTitle: 'Ch1',
          beforeText: 'old text content',
          afterText: 'new text content',
        }),
      ).rejects.toThrow(/Path outside writable scope/);

      // 2. Read-only static root allows read, but blocks write & billing!
      const roList = await handlers.get('cocreation:style-samples-list')!(evA, {
        projectPath: readonlyDir,
      });
      expect(roList).toBeDefined();

      await expect(
        handlers.get('cocreation:foreshadow-upsert')!(evA, {
          projectPath: readonlyDir,
          kind: 'foreshadow',
          title: 'Secret key',
          plantedChapterOrder: 1,
        }),
      ).rejects.toThrow(/Path outside writable scope/);

      await expect(
        handlers.get('cocreation:draw-variants-run')!(evA, {
          projectPath: readonlyDir,
          basePrompt: 'draw scene',
          directions: [
            { label: 'A', stylePrompt: 'a' },
            { label: 'B', stylePrompt: 'b' },
          ],
        }),
      ).rejects.toThrow(/Path outside writable scope/);

      // 3. Bind sender 2001 -> projectA, sender 2002 -> showcaseDir
      registerShowcaseSenderProjectResolver((sid) => {
        if (sid === 2001) return projectA;
        if (sid === 2002) return showcaseDir;
        return undefined;
      });

      // Cross-project read from Window A -> Project B denied
      await expect(
        handlers.get('cocreation:style-samples-list')!(evA, { projectPath: projectB }),
      ).rejects.toThrow(/cross-project access denied/);

      // Cross-project write from Window A -> Project B denied
      await expect(
        handlers.get('cocreation:style-diff-record')!(evA, {
          projectPath: projectB,
          chapterTitle: 'Hijack',
          beforeText: 'before',
          afterText: 'after',
        }),
      ).rejects.toThrow(/cross-project access denied/);

      // Showcase window trying to write/bill into Project B denied by 00000 sandbox gate!
      await expect(
        handlers.get('cocreation:style-diff-record')!(evShowcase, {
          projectPath: projectB,
          chapterTitle: 'Escape',
          beforeText: 'before',
          afterText: 'after',
        }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

      await expect(
        handlers.get('cocreation:draw-variants-run')!(evShowcase, {
          projectPath: projectB,
          basePrompt: 'Escape billing',
          directions: [
            { label: 'A', stylePrompt: 'a' },
            { label: 'B', stylePrompt: 'b' },
          ],
        }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

      // 4. Positive: Window A reading & writing its OWN bound Project A succeeds
      const rec = (await handlers.get('cocreation:style-diff-record')!(evA, {
        projectPath: projectA,
        chapterTitle: '第一章',
        beforeText: '他微微一笑',
        afterText: '他收起刀锋',
      })) as { recorded: boolean };
      expect(rec.recorded).toBe(true);

      const listA = (await handlers.get('cocreation:style-samples-list')!(evA, {
        projectPath: projectA,
      })) as { total: number };
      expect(listA.total).toBe(1);
    });
  });

  // ── Fix #3: manuscript-export:pdf showcase sandbox + cross-project isolation ──
  describe('Fix #3: manuscript-export:pdf raw HTML branch isolates showcase sandbox and cross-project writes', () => {
    it('blocks showcase direct outputPath and Window A -> Project B overwrite, while permitting Window A self-write and showcase OS Save Dialog external export', async () => {
      const projectA = makeTempDir('closure-r14-pdf-a-');
      const projectB = makeTempDir('closure-r14-pdf-b-');
      const externalDir = makeTempDir('closure-r14-pdf-ext-');
      const showcaseDir = path.join(
        makeTempDir('closure-r14-pdf-showcase-'),
        SHOWCASE_SANDBOX_SUBDIR,
      );
      mkdirSync(showcaseDir, { recursive: true });

      allowPath(projectA);
      allowedPaths.push(projectA);
      allowPath(projectB);
      allowedPaths.push(projectB);

      registerShowcaseSenderProjectResolver((sid) => {
        if (sid === 3001) return projectA;
        if (sid === 3002) return showcaseDir;
        return undefined;
      });

      registerManuscriptExportIpc();
      const pdfHandler = hoisted.ipcHandlers.get(MANUSCRIPT_EXPORT_CHANNELS.pdf)!;
      expect(pdfHandler).toBeDefined();

      const evA = makeMainFrameEvent(3001);
      const evShowcase = makeMainFrameEvent(3002);

      // 1. Showcase window direct outputPath targeting Project B -> BLOCKED by 00000 sandbox!
      const showcaseEscapeOut = path.join(projectB, 'exports', 'escape.pdf');
      const r1 = (await pdfHandler(evShowcase, {
        outputPath: showcaseEscapeOut,
        title: 'Escape',
        html: '<p>escape</p>',
      })) as { ok: boolean; error?: string };
      expect(r1).toEqual({ ok: false, error: SHOWCASE_SANDBOX_READONLY_ERROR });
      expect(existsSync(showcaseEscapeOut)).toBe(false);

      // 2. Window A direct outputPath targeting Project B -> BLOCKED by cross-project isolation!
      const crossProjectOut = path.join(projectB, 'exports', 'victim.pdf');
      const r2 = (await pdfHandler(evA, {
        outputPath: crossProjectOut,
        title: 'Cross',
        html: '<p>cross</p>',
      })) as { ok: boolean; error?: string };
      expect(r2.ok).toBe(false);
      expect(r2.error).toContain('cross-project access denied');
      expect(existsSync(crossProjectOut)).toBe(false);

      // 3. Direct outputPath targeting .closure internal metadata -> BLOCKED!
      const internalMetaOut = path.join(projectA, '.closure', 'evil.pdf');
      const r3 = (await pdfHandler(evA, {
        outputPath: internalMetaOut,
        title: 'Meta',
        html: '<p>meta</p>',
      })) as { ok: boolean; error?: string };
      expect(r3.ok).toBe(false);
      expect(r3.error).toMatch(/internal project metadata/i);
      expect(existsSync(internalMetaOut)).toBe(false);

      // 4. Positive: Window A writing inside its own Project A -> SUCCEEDS!
      const ownOut = path.join(projectA, 'exports', 'own.pdf');
      const r4 = (await pdfHandler(evA, {
        outputPath: ownOut,
        title: 'Own',
        html: '<p>ok</p>',
      })) as { ok: boolean; outputPath?: string };
      expect(r4.ok).toBe(true);
      expect(existsSync(ownOut)).toBe(true);

      // 5. Positive: Showcase window using OS Save Dialog to export to user-chosen external Desktop/tmp path -> SUCCEEDS!
      const extOut = path.join(externalDir, 'showcase-export.pdf');
      hoisted.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: extOut });
      const r5 = (await pdfHandler(evShowcase, {
        useSaveDialog: true,
        suggestedFileName: 'showcase-export.pdf',
        title: 'Showcase',
        html: '<p>export to desktop</p>',
      })) as { ok: boolean; outputPath?: string };
      expect(r5.ok).toBe(true);
      expect(existsSync(extOut)).toBe(true);

      // 6. Negative: Showcase window using OS Save Dialog but picking a path INSIDE 00000 sandbox -> BLOCKED!
      const insideShowcaseOut = path.join(showcaseDir, 'exports', 'blocked.pdf');
      hoisted.showSaveDialog.mockResolvedValueOnce({
        canceled: false,
        filePath: insideShowcaseOut,
      });
      const r6 = (await pdfHandler(evShowcase, {
        useSaveDialog: true,
        title: 'Showcase',
        html: '<p>blocked</p>',
      })) as { ok: boolean; error?: string };
      expect(r6).toEqual({ ok: false, error: SHOWCASE_SANDBOX_READONLY_ERROR });
      expect(existsSync(insideShowcaseOut)).toBe(false);
    });
  });

  // ── Fix #4: safe-delete:* 5 channels sender project binding ──
  describe('Fix #4: safe-delete:* 5 IPC channels enforce assertSenderBoundToProject', () => {
    it('blocks all 5 delete:* channels on cross-project access and permits same-project access', async () => {
      const projectA = makeTempDir('closure-r14-sd-a-');
      const projectB = makeTempDir('closure-r14-sd-b-');
      allowPath(projectA);
      allowedPaths.push(projectA);
      allowPath(projectB);
      allowedPaths.push(projectB);

      registerShowcaseSenderProjectResolver((sid) => (sid === 4001 ? projectA : undefined));
      registerSafeDeleteIpc();
      const evA = makeMainFrameEvent(4001);

      await expect(
        hoisted.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.previewImpact)!(evA, {
          projectPath: projectB,
          target: { kind: 'chapter', id: 'ch01' },
        }),
      ).rejects.toThrow(/cross-project access denied/);

      await expect(
        hoisted.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.executeSafe)!(evA, {
          projectPath: projectB,
          target: { kind: 'chapter', id: 'ch01' },
        }),
      ).rejects.toThrow(/cross-project access denied/);

      await expect(
        hoisted.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.rollbackChapter)!(evA, {
          projectPath: projectB,
          policy: 'rollback_latest_keep_episode',
        }),
      ).rejects.toThrow(/cross-project access denied/);

      await expect(
        hoisted.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.listTrash)!(evA, {
          projectPath: projectB,
        }),
      ).rejects.toThrow(/cross-project access denied/);

      await expect(
        hoisted.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.restoreTrash)!(evA, {
          projectPath: projectB,
          opId: 'op_123456',
        }),
      ).rejects.toThrow(/cross-project access denied/);

      // Positive: same-project list-trash succeeds
      const trash = (await hoisted.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.listTrash)!(evA, {
        projectPath: projectA,
      })) as { entries: unknown[] };
      expect(Array.isArray(trash.entries)).toBe(true);
    });
  });

  // ── Fix #5: EPUB 3 renderInlineMarkdownXhtml + escapeXml XML 1.0 control chars ──
  describe('Fix #5: EPUB 3 renderInlineMarkdownXhtml non-crossing tags & escapeXml XML 1.0 sanitization', () => {
    it('strips illegal XML 1.0 control chars & lone surrogates while keeping \\t\\n\\r and valid emoji pairs', () => {
      const dirty = `A\u0000B\u0008C\u000BD\u000CE\u001FF\uFFFEG\uFFFFH\uD83DI\uDC00J\t\n\r🎉<&>"'`;
      const cleaned = escapeXml(dirty);
      expect(cleaned).toBe('ABCDEFGHIJ\t\n\r🎉&lt;&amp;&gt;&quot;&apos;');
      expect(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(cleaned)).toBe(false);
    });

    it('never emits crossing XHTML tags for code+emphasis or interleaved bold/italic inputs', () => {
      const cases: Array<[string, string]> = [
        ['`a **b` c **d**', '<code>a **b</code> c <strong>d</strong>'],
        ['**bold *both** italic*', '<strong>bold *both</strong> italic*'],
        ['**a `b** c`', '**a <code>b** c</code>'],
        ['**bold *both* end**', '<strong>bold <em>both</em> end</strong>'],
        ['*italic **bold** end*', '<em>italic <strong>bold</strong> end</em>'],
        [
          '`x < y & z\u000B` and __strong__',
          '<code>x &lt; y &amp; z</code> and <strong>strong</strong>',
        ],
      ];
      for (const [input, expected] of cases) {
        const rendered = renderInlineMarkdownXhtml(input);
        expect(rendered).toBe(expected);
        assertWellNestedXmlTags(`<p>${rendered}</p>`);
      }
    });

    it('produces valid well-nested EPUB 3 XHTML and clean DOCX XML free of XML 1.0 illegal chars', async () => {
      const projectDir = makeTempDir('closure-r14-export-');
      allowPath(projectDir);
      allowedPaths.push(projectDir);

      const trickyBody = [
        '第一段含软换行\u000B与换页符\u000C以及空字节\u0000和合法🎉。',
        '',
        '行内代码交叉测试：`a **b` c **d** 与 **bold *both** italic*。',
      ].join('\n');

      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
        'base64',
      );
      mkdirSync(path.join(projectDir, 'assets', 'images'), { recursive: true });
      writeFileSync(path.join(projectDir, 'assets', 'images', 'illus.png'), png1x1);

      const epubRes = await buildManuscriptVisualExport({
        projectPath: projectDir,
        title: '测试\u000B作品',
        author: '作者\u000C',
        format: 'epub3',
        visualOptions: { includeChapterIllustrations: true },
        bindings: {
          chapterIllustrations: [
            {
              chapterId: 'ch01',
              placement: 'chapter_header',
              asset: {
                assetId: 'ill-1',
                relativePath: 'assets/images/illus.png',
                caption: '插图\u000B图注\u000C测试',
                width: 1,
                height: 1,
              },
            },
          ],
        },
        chapters: [{ id: 'ch01', title: '第一章\u000B启程', body: trickyBody }],
      });
      expect(epubRes.buffer).toBeDefined();
      const epubZip = await JSZip.loadAsync(epubRes.buffer!);
      const chXhtml = await epubZip.file('OEBPS/chapter-0001.xhtml')!.async('string');
      expect(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(chXhtml)).toBe(false);
      expect(chXhtml).toContain('<figcaption>插图图注测试</figcaption>');
      expect(chXhtml).toContain('alt="插图图注测试"');
      expect(chXhtml).toContain('<code>a **b</code> c <strong>d</strong>');
      expect(chXhtml).toContain('<strong>bold *both</strong> italic*');
      expect(chXhtml).toContain('🎉');
      const bodyMatch = /<body>([\s\S]*)<\/body>/.exec(chXhtml);
      expect(bodyMatch).not.toBeNull();
      assertWellNestedXmlTags(bodyMatch![1]!);

      const docxRes = await buildManuscriptVisualExport({
        projectPath: projectDir,
        title: '测试\u000B作品',
        author: '作者\u000C',
        format: 'docx',
        chapters: [{ id: 'ch01', title: '第一章\u000B启程', body: trickyBody }],
      });
      expect(docxRes.buffer).toBeDefined();
      const docxZip = await JSZip.loadAsync(docxRes.buffer!);
      const docXml = await docxZip.file('word/document.xml')!.async('string');
      expect(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(docXml)).toBe(false);
      expect(docXml).toContain('🎉');
    });
  });

  // ── Fix #6: renderPdfViaHiddenElectronWindow pagination & dedup ──
  describe('Fix #6: renderPdfViaHiddenElectronWindow paginates via #page=N&view=FitH, deduplicates, and cleans up', () => {
    it('loads each page via #page=N&view=FitH with about:blank reset, never calls window.scrollTo, stops early on duplicate PNG, and cleans up window + temp file', async () => {
      const loadedUrls: string[] = [];
      const executeJsSpy = vi.fn();
      const destroySpy = vi.fn();
      const capturedOpts: unknown[] = [];
      const permissionDecisions: boolean[] = [];
      let createdTempPdfPath: string | null = null;

      // Simulate a 2-page PDF where page 3 repeats page 2 PNG (clamped by Chromium PDF viewer)
      const pagePngs = [
        Buffer.from('PNG-PAGE-1-BYTES'),
        Buffer.from('PNG-PAGE-2-BYTES'),
        Buffer.from('PNG-PAGE-2-BYTES'), // duplicate -> triggers early stop!
        Buffer.from('PNG-PAGE-4-SHOULD-NOT-BE-REACHED'),
      ];
      let captureIdx = 0;

      const mockElectron = {
        app: { isReady: () => true },
        session: {
          fromPartition: vi.fn(() => ({
            setPermissionRequestHandler: vi.fn(
              (fn: (_wc: unknown, _p: unknown, cb: (allow: boolean) => void) => void) => {
                fn(null, 'media', (allowed) => permissionDecisions.push(allowed));
              },
            ),
            setPermissionCheckHandler: vi.fn((fn: () => boolean) => {
              permissionDecisions.push(fn());
            }),
            on: vi.fn(),
          })),
        },
        BrowserWindow: function FakeHiddenWin(opts: unknown) {
          capturedOpts.push(opts);
          return {
            isDestroyed: () => false,
            destroy: destroySpy,
            webContents: {
              setWindowOpenHandler: vi.fn(),
              on: vi.fn(),
              loadURL: vi.fn(async (url: string) => {
                loadedUrls.push(url);
                if (url.startsWith('file://') && !createdTempPdfPath) {
                  const rawFileUrl = url.split('#')[0]!;
                  createdTempPdfPath = decodeURIComponent(
                    new URL(rawFileUrl).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
                  );
                }
              }),
              executeJavaScript: executeJsSpy,
              capturePage: vi.fn(async () => ({
                toPNG: () => pagePngs[captureIdx++] ?? Buffer.alloc(0),
              })),
            },
          };
        },
      } as unknown as Partial<typeof import('electron')>;

      const pages = await renderPdfViaHiddenElectronWindow(
        Buffer.from('%PDF-1.4 mock'),
        5,
        undefined,
        {
          electronMod: mockElectron,
          isElectronRuntime: true,
          detectPageCount: async () => 4,
          settleDelayMs: 0,
        },
      );

      // Must stop after page 3 duplicated page 2 -> only 2 unique pages returned, never loads page 4!
      expect(pages).toHaveLength(2);
      expect(pages[0]!.bytes.toString()).toBe('PNG-PAGE-1-BYTES');
      expect(pages[1]!.bytes.toString()).toBe('PNG-PAGE-2-BYTES');

      // Verify #page=N&view=FitH navigation with about:blank cache-busting reset between pages
      expect(loadedUrls).toHaveLength(5);
      expect(loadedUrls[0]).toMatch(/^file:\/\/.*#page=1&view=FitH$/);
      expect(loadedUrls[1]).toBe('about:blank');
      expect(loadedUrls[2]).toMatch(/^file:\/\/.*#page=2&view=FitH$/);
      expect(loadedUrls[3]).toBe('about:blank');
      expect(loadedUrls[4]).toMatch(/^file:\/\/.*#page=3&view=FitH$/);

      // Never uses broken window.scrollTo
      expect(executeJsSpy).not.toHaveBeenCalled();

      // Security hardening verified
      expect(permissionDecisions).toEqual([false, false]);
      const winOpts = capturedOpts[0] as { show: boolean; webPreferences: Record<string, unknown> };
      expect(winOpts.show).toBe(false);
      expect(winOpts.webPreferences).toMatchObject({
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        plugins: true,
      });

      // No window handle or temp file leak
      expect(destroySpy).toHaveBeenCalledTimes(1);
      expect(createdTempPdfPath).not.toBeNull();
      expect(existsSync(createdTempPdfPath!)).toBe(false);
    });
  });
});
