import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_IPC_CHANNELS,
  buildNativeReadContext,
  workbenchTargetSchema,
  type NativeDialoguePorts,
  type NativeReadContext,
} from '@closure/shared-contracts';

const mockState = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  watchedBySender: new Map<number, string>(),
  userDataDir: '',
  ports: {} as Partial<NativeDialoguePorts>,
  readContextQueries: [] as Array<{ sessionId: string; originalRequestId: string }>,
  nativeToolId: undefined as string | undefined,
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => mockState.userDataDir || os.tmpdir(),
    isPackaged: false,
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      mockState.handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel: string) => {
      mockState.handlers.delete(channel);
    }),
    on: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
    trashItem: vi.fn(async () => undefined),
  },
}));

vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: (senderId: number) => mockState.watchedBySender.get(senderId),
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...original,
    nativeDialoguePorts: new Proxy({} as NativeDialoguePorts, {
      get: (_target, key) => mockState.ports[key as keyof NativeDialoguePorts],
    }),
    prepareNativeDocSummaryContextForProject: vi.fn(async () => undefined),
  };
});

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    assertNativeChapterSourceCurrent: vi.fn(async () =>
      mockState.nativeToolId
        ? {
            toolId: mockState.nativeToolId,
            operation: 'test-op',
            occurrenceKey: 'occ-1',
            paramsHash: '0'.repeat(64),
            manifestRevision: 1,
            markEffectStarted: vi.fn(),
            recordSourceMutation: vi.fn(async () => undefined),
          }
        : undefined,
    ),
  };
});

vi.mock('../main/db/settingMdIndexer', () => ({
  reindexSettingMd: vi.fn(async () => true),
  reindexAllSettingMd: vi.fn(async () => 0),
}));

vi.mock('../main/ipc/toolHandlers/nativeFormalSourceApply', () => ({
  applyNativeFormalSource: async (
    ctx: { projectDir: string },
    toolId: string,
    _targets: unknown,
    perform: (writer: {
      before: unknown;
      assertCurrent: () => Promise<void>;
      markEffectStarted: () => void;
      recordMutation: () => Promise<void>;
    }) => Promise<{ output: string; metadata?: Record<string, unknown>; noEffect?: true }>,
  ) => {
    const { withProjectLock } = await import('../main/fs/projectWriteLock');
    return withProjectLock(ctx.projectDir, async () => {
      let started = false;
      const res = await perform({
        before: {},
        assertCurrent: async () => undefined,
        markEffectStarted: () => {
          started = true;
        },
        recordMutation: async () => undefined,
      });
      if (res.noEffect && !started) {
        return {
          title: toolId,
          output: res.output,
          metadata: { ok: true, ...res.metadata, applied: false },
        };
      }
      return {
        title: toolId,
        output: res.output,
        metadata: { ...res.metadata, ok: true, applied: true },
      };
    });
  },
}));

import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { upsertVisualAsset } from '../main/db/visualRegistryRepository';
import {
  allowPath,
  clearTransientFileGrants,
  consumeTransientFileGrant,
  issueTransientFileGrant,
  revokePath,
} from '../main/core/pathGuard';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

function makeValidPng(label: string): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.byteLength, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((1 + 2 * 4) * 2);
  const idat = zlib.deflateSync(raw);
  const text = Buffer.from(`Comment\0${label}`, 'latin1');
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('tEXt', text),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeMainEvent(senderId: number): Electron.IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as Electron.IpcMainInvokeEvent;
}

function makeAuthorReadContext(projectDir: string, workId: string): NativeReadContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov: 'author', storyTime: 10 },
    projectPath: projectDir,
    workId,
    sessionId: 'sess-r22',
    originalRequestId: 'req-r22-001',
    targetEpisodeId: 'ep-1',
    episodeOutlines: [{ id: 'ep-1', index: 1 }],
    novelChapters: [{ id: 'ch-1', sort_order: 0 }],
    characterCardIds: [],
    characterSubjects: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'm-r22' },
    hash: (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!built.ok) throw new Error(`buildNativeReadContext failed: ${built.reason}`);
  return built.context;
}

describe('Round 22 Shell IPC regressions: coverRenderComposite cross-project/outputPath & deep_inquiry dispatch', () => {
  let rootDir: string;
  let projA: string;
  let projB: string;
  let externalDir: string;
  let pidA: string;
  let pidB: string;
  let disposeVisual: (() => void) | undefined;

  const SENDER_A = 9801;
  const SENDER_B = 9802;

  beforeEach(() => {
    rootDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'closure-r22-shell-ipc-')),
    );
    mockState.userDataDir = path.join(rootDir, 'userData');
    fs.mkdirSync(mockState.userDataDir, { recursive: true });
    mockState.handlers.clear();
    mockState.watchedBySender.clear();
    mockState.readContextQueries = [];
    mockState.nativeToolId = undefined;
    clearTransientFileGrants();

    projA = path.join(rootDir, 'projects', 'book-a');
    projB = path.join(rootDir, 'projects', 'book-b');
    externalDir = path.join(rootDir, 'external-exports');
    fs.mkdirSync(path.join(projA, 'assets', 'images'), { recursive: true });
    fs.mkdirSync(path.join(projB, 'assets', 'images'), { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    const docA = createEmptyProjectDocument('BookA', 'novel');
    docA.episode_outlines = [{ id: 'ep-1', index: 1, title: '第一章' } as never];
    docA.novel = {
      chapters: [{ id: 'ch-1', title: '第一章', sort_order: 0, sections: [] }],
    } as never;
    saveProject(projA, docA);

    const docB = createEmptyProjectDocument('BookB', 'novel');
    saveProject(projB, docB);

    // Allow the parent projects root to mimic production PROJECTS_ROOT containing both A and B.
    allowPath(path.join(rootDir, 'projects'));
    closeDb();
    getDb();

    pidA = ensureProject({
      name: 'BookA',
      type: 'novel',
      localFingerprint: path.resolve(projA),
      path: path.resolve(projA),
    }).projectId;
    pidB = ensureProject({
      name: 'BookB',
      type: 'novel',
      localFingerprint: path.resolve(projB),
      path: path.resolve(projB),
    }).projectId;

    mockState.watchedBySender.set(SENDER_A, projA);
    mockState.watchedBySender.set(SENDER_B, projB);

    mockState.ports = {
      readNativeReadContext: vi.fn(async (input) => {
        mockState.readContextQueries.push({
          sessionId: input.sessionId,
          originalRequestId: input.originalRequestId,
        });
        return {
          status: 'qualified' as const,
          context: makeAuthorReadContext(projA, docA.meta.id),
        };
      }),
    };
  });

  afterEach(() => {
    disposeVisual?.();
    disposeVisual = undefined;
    clearTransientFileGrants();
    revokePath(path.join(rootDir, 'projects'));
    try {
      closeDb();
    } catch {
      // ignore
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('Micro P1-4: coverRenderComposite blocks cross-project read/write bypasses & ungranted external outputPath, while preserving legitimate exports', async () => {
    const bgBytesA = makeValidPng('bg-a');
    const bgPathA = path.join(projA, 'assets', 'images', 'bg-a.png');
    fs.writeFileSync(bgPathA, bgBytesA);
    const assetA = upsertVisualAsset({
      projectId: pidA,
      sha256: createHash('sha256').update(bgBytesA).digest('hex'),
      relativePath: 'assets/images/bg-a.png',
      mimeType: 'image/png',
      byteLength: bgBytesA.byteLength,
      width: 2,
      height: 2,
      originKind: 'generated',
    }).asset;

    const bgBytesB = makeValidPng('secret-bg-b');
    const bgPathB = path.join(projB, 'assets', 'images', 'bg-b.png');
    fs.writeFileSync(bgPathB, bgBytesB);
    const assetB = upsertVisualAsset({
      projectId: pidB,
      sha256: createHash('sha256').update(bgBytesB).digest('hex'),
      relativePath: 'assets/images/bg-b.png',
      mimeType: 'image/png',
      byteLength: bgBytesB.byteLength,
      width: 2,
      height: 2,
      originKind: 'generated',
    }).asset;

    disposeVisual = registerVisualDirectorIpc({
      profileDir: mockState.userDataDir,
      renderCoverCompositePng: ({ titleText, forceHtmlTextOverlay }) =>
        makeValidPng(`${titleText}:${forceHtmlTextOverlay === false ? 'clean' : 'titled'}`),
      renderPosterImage: async () => ({
        bytes: makeValidPng('poster'),
        width: 2,
        height: 2,
        mimeType: 'image/png',
      }),
    });

    const coverRender = mockState.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.coverRenderComposite)!;
    const exportPoster = mockState.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishExportPoster)!;
    const evA = makeMainEvent(SENDER_A);

    // 1. Cross-project bypass: Window A passes projectId=B + projectPath=B + outputPath inside A (insideProject=false!)
    const stolenOut1 = path.join(projA, 'stolen-from-b.png');
    const bypass1 = (await coverRender(evA, {
      projectId: pidB,
      projectPath: projB,
      backgroundAssetId: assetB.assetId,
      outputPath: stolenOut1,
      titleText: '窃取B资产',
    })) as { ok: boolean; error?: string };
    expect(bypass1.ok).toBe(false);
    expect(bypass1.error).toMatch(/VISUAL_COVER_CROSS_PROJECT_FORBIDDEN/);
    expect(fs.existsSync(stolenOut1)).toBe(false);

    // 2. Cross-project bypass: Window A passes projectId=B WITHOUT projectPath + outputPath inside A
    const stolenOut2 = path.join(projA, 'stolen-from-b-2.png');
    const bypass2 = (await coverRender(evA, {
      projectId: pidB,
      outputPath: stolenOut2,
      titleText: '仅传projectId=B',
    })) as { ok: boolean; error?: string };
    expect(bypass2.ok).toBe(false);
    expect(bypass2.error).toMatch(/VISUAL_COVER_CROSS_PROJECT_FORBIDDEN/);
    expect(fs.existsSync(stolenOut2)).toBe(false);

    // 3. Cross-project write: Window A passes its own projectId=A, projectPath=A, but outputPath targets Project B!
    const clobberB1 = path.join(projB, 'assets', 'images', 'hijack.png');
    const bypass3 = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      outputPath: clobberB1,
      titleText: '写穿他书B',
    })) as { ok: boolean; error?: string };
    expect(bypass3.ok).toBe(false);
    expect(bypass3.error).toMatch(/VISUAL_COVER_CROSS_PROJECT_FORBIDDEN/);
    expect(fs.existsSync(clobberB1)).toBe(false);

    // 4. Cross-project write without projectId/projectPath: Window A passes outputPath inside Project B!
    const clobberB2 = path.join(projB, 'hijack-no-id.png');
    const bypass4 = (await coverRender(evA, {
      outputPath: clobberB2,
      titleText: '省略ID写穿B',
    })) as { ok: boolean; error?: string };
    expect(bypass4.ok).toBe(false);
    expect(bypass4.error).toMatch(/VISUAL_COVER_CROSS_PROJECT_FORBIDDEN/);
    expect(fs.existsSync(clobberB2)).toBe(false);

    // 5. Ungranted external outputPath outside Project A (even inside writable PROJECTS_ROOT) MUST be blocked
    const ungrantedSibling = path.join(rootDir, 'projects', 'rogue-outside.png');
    const bypass5 = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      outputPath: ungrantedSibling,
      titleText: '未授权外部路径',
    })) as { ok: boolean; error?: string };
    expect(bypass5.ok).toBe(false);
    expect(bypass5.error).toMatch(/VISUAL_COVER_EXTERNAL_OUTPUT_UNGRANTED/);
    expect(fs.existsSync(ungrantedSibling)).toBe(false);

    // 6. OS sensitive directory blocked
    const sysPath =
      process.platform === 'win32' ? 'C:\\Windows\\Temp\\evil-cover.png' : '/etc/evil-cover.png';
    const bypass6 = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      outputPath: sysPath,
      titleText: '系统敏感目录',
    })) as { ok: boolean; error?: string };
    expect(bypass6.ok).toBe(false);

    // 7. Poster export ALSO blocks writing into another project directory
    await expect(
      exportPoster(evA, {
        projectId: pidA,
        projectPath: projA,
        outputPath: path.join(projB, 'poster-hijack.png'),
        spec: {
          posterKind: 'character_dossier_sheet',
          format: 'png',
          width: 800,
          height: 600,
          includeAvatars: false,
          publicOnlyRedaction: true,
          metadataPolicy: 'wipe_all_for_public_release',
        },
      }),
    ).rejects.toThrow(/VISUAL_COVER_CROSS_PROJECT_FORBIDDEN/);

    // 8. Legitimate CoverStudioPanel flow (own project, no outputPath) succeeds
    const okDefault = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      backgroundAssetId: assetA.assetId,
      titleText: '正常封面导出',
    })) as { ok: boolean; outputPath?: string };
    expect(okDefault.ok).toBe(true);
    expect(okDefault.outputPath && fs.existsSync(okDefault.outputPath)).toBe(true);

    // 9. Legitimate custom outputPath inside own project succeeds
    const ownCustomOut = path.join(projA, 'exports', 'custom-cover.png');
    const okOwnCustom = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      outputPath: ownCustomOut,
      titleText: '项目内自定义路径',
    })) as { ok: boolean; outputPath?: string };
    expect(okOwnCustom.ok).toBe(true);
    expect(fs.existsSync(ownCustomOut)).toBe(true);

    // 10. Legitimate external export WITH main-process TransientFileGrant (including dual-mode clean base) succeeds
    const grantedOut = path.join(externalDir, 'granted-cover.png');
    const wrongOut = path.join(externalDir, 'wrong-other-cover.png');
    const grant = issueTransientFileGrant(grantedOut, {
      senderId: SENDER_A,
      purpose: 'cover-export',
      maxUses: 1,
    });

    // P2 #10: mismatched outputPath MUST NOT burn the valid one-time grant's remainingUses
    const mismatched = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      outputPath: wrongOut,
      grantId: grant.grantId,
      titleText: '路径不匹配不烧凭证',
    })) as { ok: boolean; error?: string };
    expect(mismatched.ok).toBe(false);
    expect(mismatched.error).toMatch(/VISUAL_COVER_EXTERNAL_OUTPUT_UNGRANTED/);
    expect(fs.existsSync(wrongOut)).toBe(false);

    // Direct consumeTransientFileGrant with expectedPath mismatch also preserves remainingUses
    expect(() =>
      consumeTransientFileGrant(grant.grantId, {
        senderId: SENDER_A,
        purpose: 'cover-export',
        expectedPath: wrongOut,
      }),
    ).toThrow(/path mismatch/i);

    // Now the legitimate target path consumes the intact one-time grant cleanly!
    const okGranted = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      outputPath: grantedOut,
      grantId: grant.grantId,
      titleRenderMode: 'nai_v5_native_text',
      titleText: '授权外部导出',
    })) as { ok: boolean; outputPath?: string; cleanBaseOutputPath?: string };
    expect(okGranted.ok).toBe(true);
    expect(fs.existsSync(grantedOut)).toBe(true);
    expect(okGranted.cleanBaseOutputPath && fs.existsSync(okGranted.cleanBaseOutputPath)).toBe(
      true,
    );

    // Reusing the already-consumed one-time grant MUST fail
    const reused = (await coverRender(evA, {
      projectId: pidA,
      projectPath: projA,
      outputPath: grantedOut,
      grantId: grant.grantId,
      titleText: '重复使用已消费凭证',
    })) as { ok: boolean; error?: string };
    expect(reused.ok).toBe(false);
    expect(reused.error).toMatch(/VISUAL_COVER_EXTERNAL_OUTPUT_UNGRANTED/);
  });

  it('Round 22 R1 [P1 #4]: toolExecution best-effort pre-acquires readContext for chapter_write, rewrite_passage, and setting_md_update in dual_track_hybrid', async () => {
    // Configure projA as dual_track_hybrid with public ch-1 (ep-1) + adult ch-2 (ep-2) + adult setting
    fs.mkdirSync(path.join(projA, 'chapters'), { recursive: true });
    fs.mkdirSync(path.join(projA, 'settings'), { recursive: true });
    fs.writeFileSync(
      path.join(projA, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projA, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({ 'ch-2': { distributionMode: 'internal_unlocked' } }),
      'utf-8',
    );
    const ch1Path = path.join(projA, 'chapters', 'ch-1.md');
    const ch2Path = path.join(projA, 'chapters', 'ch-2.md');
    const adultSettingPath = path.join(projA, 'settings', 'secret-lore.md');
    fs.writeFileSync(ch1Path, '# 第一章\n\n公开章节内容。', 'utf-8');
    fs.writeFileSync(
      ch2Path,
      '---\ndistribution_mode: internal_unlocked\nadult_only: true\ntags:\n  - r18\n---\n# 第二章 暗夜\n\n成人章初始段落。',
      'utf-8',
    );
    fs.writeFileSync(
      adultSettingPath,
      '---\ntitle: 成人暗线设定\nadult_only: true\n---\n\n机密设定内容。',
      'utf-8',
    );

    const hybridDoc = createEmptyProjectDocument('HybridBook', 'novel');
    hybridDoc.episode_outlines = [
      { id: 'ep-1', index: 1, title: '公开集' } as never,
      { id: 'ep-2', index: 2, title: '成人集', tags: ['r18'] } as never,
    ];
    hybridDoc.novel = {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          episodeRefs: ['ep-1'],
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
        },
        {
          id: 'ch-2',
          title: '第二章 暗夜',
          sort_order: 1,
          episodeRefs: ['ep-2'],
          tags: ['r18'],
          sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
        },
      ],
    } as never;
    saveProject(projA, hybridDoc);

    const buildSessionReadContext = (targetEpisodeId: 'ep-1' | 'ep-2'): NativeReadContext => {
      const built = buildNativeReadContext({
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'author',
          storyTime: targetEpisodeId === 'ep-2' ? 20 : 10,
        },
        projectPath: projA,
        workId: hybridDoc.meta.id,
        sessionId: 'sess-r22-hybrid',
        originalRequestId: 'req-r22-hybrid',
        targetEpisodeId,
        episodeOutlines: [
          { id: 'ep-1', index: 1 },
          { id: 'ep-2', index: 2 },
        ],
        novelChapters: [
          { id: 'ch-1', sort_order: 0 },
          { id: 'ch-2', sort_order: 1 },
        ],
        characterCardIds: [],
        characterSubjects: [],
        storyTimeEndByEpisode: [],
        provenance: { source: 'manual-chapter', manualActionId: 'm-r22-hybrid' },
        hash: (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
      });
      if (!built.ok) throw new Error(`buildNativeReadContext failed: ${built.reason}`);
      return built.context;
    };

    let activeEpisode: 'ep-1' | 'ep-2' = 'ep-1';
    mockState.ports = {
      assertNativeWorkbenchEffect: vi.fn(async () => undefined),
      prepareNativeWorkbenchEffect: vi.fn(async () => undefined),
      readNativeReadContext: vi.fn(async (input) => {
        mockState.readContextQueries.push({
          sessionId: input.sessionId,
          originalRequestId: input.originalRequestId,
        });
        return { status: 'qualified' as const, context: buildSessionReadContext(activeEpisode) };
      }),
    };

    const turnRef = (toolName: string) => ({
      sessionId: 'sess-r22-hybrid',
      originalRequestId: 'req-r22-hybrid',
      toolOccurrence: {
        kind: 'live-tool' as const,
        sourceMessageId: 'msg-r22-hybrid',
        callIndex: 0,
        callId: `call-${toolName}`,
        toolName,
      },
    });
    const abort = new AbortController().signal;

    // 1. Public-track session (ep-1): all 3 write tools MUST deny writing adult targets
    activeEpisode = 'ep-1';
    mockState.readContextQueries = [];
    await expect(
      handleToolExecute({
        toolId: 'chapter_write',
        params: { chapterId: 'ch-2', content: '---\nadult_only: true\n---\n# 越权改写' },
        projectDir: projA,
        sessionId: 'sess-r22-hybrid',
        nativeTurnReference: turnRef('chapter_write'),
        abort,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);
    expect(mockState.readContextQueries.length).toBeGreaterThanOrEqual(1);

    mockState.nativeToolId = 'rewrite_passage';
    await expect(
      handleToolExecute({
        toolId: 'rewrite_passage',
        params: { chapterId: 'ch-2', originalText: '成人章初始段落。', replacement: '越权替换。' },
        projectDir: projA,
        sessionId: 'sess-r22-hybrid',
        nativeTurnReference: turnRef('rewrite_passage'),
        abort,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    mockState.nativeToolId = 'setting_md_update';
    const settingDenied = await handleToolExecute({
      toolId: 'setting_md_update',
      params: {
        settingId: 'secret-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '机密设定内容。' },
            replacement: '越权修改设定。',
          },
        ],
      },
      projectDir: projA,
      sessionId: 'sess-r22-hybrid',
      nativeTurnReference: turnRef('setting_md_update'),
      abort,
    });
    expect(settingDenied.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'dual-track-adult-write-denied',
    });
    expect(fs.readFileSync(adultSettingPath, 'utf-8')).toContain('机密设定内容。');

    // 2. Adult-chapter session (ep-2): toolExecution injects authoritative readContext -> dual_track_adult -> all 3 writes SUCCEED!
    activeEpisode = 'ep-2';
    mockState.readContextQueries = [];
    mockState.nativeToolId = 'chapter_write';
    const chWriteOk = await handleToolExecute({
      toolId: 'chapter_write',
      params: {
        chapterId: 'ch-2',
        content:
          '---\ndistribution_mode: internal_unlocked\nadult_only: true\ntags:\n  - r18\n---\n# 第二章 暗夜\n\n合法成人章写入段落。',
      },
      projectDir: projA,
      sessionId: 'sess-r22-hybrid',
      nativeTurnReference: turnRef('chapter_write'),
      abort,
    });
    expect(chWriteOk.effectEvidence?.applied, chWriteOk.output).toBe(true);
    expect(fs.readFileSync(ch2Path, 'utf-8')).toContain('合法成人章写入段落。');
    expect(mockState.readContextQueries.length).toBeGreaterThanOrEqual(1);

    mockState.nativeToolId = 'rewrite_passage';
    const rewriteOk = await handleToolExecute({
      toolId: 'rewrite_passage',
      params: {
        chapterId: 'ch-2',
        originalText: '合法成人章写入段落。',
        replacement: '合法成人章润色段落。',
      },
      projectDir: projA,
      sessionId: 'sess-r22-hybrid',
      nativeTurnReference: turnRef('rewrite_passage'),
      abort,
    });
    expect(rewriteOk.effectEvidence?.applied, rewriteOk.output).toBe(true);
    expect(fs.readFileSync(ch2Path, 'utf-8')).toContain('合法成人章润色段落。');

    mockState.nativeToolId = 'setting_md_update';
    const settingOk = await handleToolExecute({
      toolId: 'setting_md_update',
      params: {
        settingId: 'secret-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '机密设定内容。' },
            replacement: '合法成人设定更新。',
          },
        ],
      },
      projectDir: projA,
      sessionId: 'sess-r22-hybrid',
      nativeTurnReference: turnRef('setting_md_update'),
      abort,
    });
    expect(settingOk.metadata?.applied, settingOk.output).toBe(true);
    expect(fs.readFileSync(adultSettingPath, 'utf-8')).toContain('合法成人设定更新。');
  });

  it('Macro P1-1 / P1-3 coordination (Wave 11): workbenchEffectTargets maps deep_inquiry_start & toolExecution routes deep_inquiry_read via bestEffortScopeRead with source-changed fail-closed & non-author POV refusal', async () => {
    // 1. workbenchEffectTargets for deep_inquiry_start
    const targetsByEpisode = workbenchEffectTargets('deep_inquiry_start', {
      asOfEpisodeId: 'ep-1',
      title: '北境星髓',
      rootQuestion: '如何收束伏笔？',
    });
    expect(targetsByEpisode).toEqual([{ domain: 'derived', id: 'deep-inquiry:start:ep-1' }]);
    for (const target of targetsByEpisode)
      expect(() => workbenchTargetSchema.parse(target)).not.toThrow();

    const targetsByTitle = workbenchEffectTargets('deep_inquiry_start', { title: '星髓法阵' });
    expect(targetsByTitle).toEqual([{ domain: 'derived', id: 'deep-inquiry:start:星髓法阵' }]);

    const targetsEmpty = workbenchEffectTargets('deep_inquiry_start', {});
    expect(targetsEmpty).toEqual([{ domain: 'derived', id: 'deep-inquiry:start:new' }]);

    // 2. Wave 11: deep_inquiry_read migrated from narrativeRead -> bestEffortScopeRead;
    // unscoped / 0-chapter call without nativeTurnReference reaches handler cleanly (not refused by read-context-original-required).
    const unscoped = await handleToolExecute({
      toolId: 'deep_inquiry_read',
      params: { runId: 'run-r22-missing' },
      projectDir: projA,
      sessionId: 'sess-r22',
      abort: new AbortController().signal,
    });
    expect(unscoped.title).toContain('deep_inquiry_read: run-r22-missing');
    expect(unscoped.metadata?.readContextStatus).not.toBe('unavailable');
    expect(unscoped.metadata?.reason).not.toBe('read-context-original-required');

    // 2b. source-changed on deep_inquiry_read MUST still fail closed
    const originalReadNativeReadContext = mockState.ports.readNativeReadContext;
    mockState.ports.readNativeReadContext = vi.fn(async () => ({
      status: 'unavailable' as const,
      reason: 'source-changed' as const,
    }));
    const driftDenied = await handleToolExecute({
      toolId: 'deep_inquiry_read',
      params: { runId: 'run-r22-drift' },
      projectDir: projA,
      sessionId: 'sess-r22',
      nativeTurnReference: {
        sessionId: 'sess-r22',
        originalRequestId: 'req-r22-drift',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'msg-r22-drift',
          callIndex: 0,
          callId: 'call-r22-drift',
          toolName: 'deep_inquiry_read',
        },
      },
      abort: new AbortController().signal,
    });
    expect(driftDenied.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:source-changed',
      readContextStatus: 'unavailable',
    });

    // 2c. Bound non-author POV MUST be explicitly refused by deepInquiryReadHandler
    const readerCtxBuilt = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader', storyTime: 10 },
      projectPath: projA,
      workId: 'work-r22-reader',
      sessionId: 'sess-r22',
      originalRequestId: 'req-r22-reader',
      targetEpisodeId: 'ep-1',
      episodeOutlines: [{ id: 'ep-1', index: 1 }],
      novelChapters: [{ id: 'ch-1', sort_order: 0 }],
      characterCardIds: [],
      characterSubjects: [],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'm-r22-reader' },
      hash: (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    });
    if (!readerCtxBuilt.ok)
      throw new Error(`buildNativeReadContext(reader) failed: ${readerCtxBuilt.reason}`);
    mockState.ports.readNativeReadContext = vi.fn(async () => ({
      status: 'qualified' as const,
      context: readerCtxBuilt.context,
    }));
    const readerDenied = await handleToolExecute({
      toolId: 'deep_inquiry_read',
      params: { runId: 'run-r22-reader' },
      projectDir: projA,
      sessionId: 'sess-r22',
      nativeTurnReference: {
        sessionId: 'sess-r22',
        originalRequestId: 'req-r22-reader',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'msg-r22-reader',
          callIndex: 0,
          callId: 'call-r22-reader',
          toolName: 'deep_inquiry_read',
        },
      },
      abort: new AbortController().signal,
    });
    expect(readerDenied.metadata).toMatchObject({
      ok: false,
      reason: 'author-plan-scope-required',
      readContextStatus: 'unavailable',
    });
    mockState.ports.readNativeReadContext = originalReadNativeReadContext;

    // 3. deep_inquiry_read WITH nativeTurnReference & author POV acquires & revalidates readContext and reaches handler cleanly
    mockState.readContextQueries = [];
    const allowed = await handleToolExecute({
      toolId: 'deep_inquiry_read',
      params: { runId: 'run-r22-missing' },
      projectDir: projA,
      sessionId: 'sess-r22',
      nativeTurnReference: {
        sessionId: 'sess-r22',
        originalRequestId: 'req-r22-001',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'msg-r22',
          callIndex: 0,
          callId: 'call-r22',
          toolName: 'deep_inquiry_read',
        },
      },
      abort: new AbortController().signal,
    });
    expect(mockState.readContextQueries.length).toBeGreaterThanOrEqual(2);
    expect(allowed.metadata?.readContextStatus).not.toBe('unavailable');
    expect(allowed.title).toContain('deep_inquiry_read');
  });
});
