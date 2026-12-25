import { EventEmitter } from 'node:events';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';

const testState = vi.hoisted(() => ({
  homeDir: '',
  ipcHandlers: new Map<string, (...args: any[]) => any>(),
  senderProjectById: new Map<number, string>(),
  watcherCallbacks: new Map<string, Array<(_event: string, filename: string | null) => void>>(),
  uiEvents: [] as Array<Record<string, unknown>>,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = {
    ...actual,
    homedir: () => testState.homeDir || actual.tmpdir(),
  };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.homeDir || os.tmpdir(),
    isPackaged: false,
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
    trashItem: vi.fn(async () => undefined),
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (_channel: string, payload: Record<string, unknown>) => {
            testState.uiEvents.push(payload);
          },
        },
      },
    ],
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      testState.ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      testState.ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
  },
}));

vi.mock('../main/fs/watchFactory', () => ({
  watchDir: (dir: string, callback: (_event: string, filename: string | null) => void) => {
    const resolved = path.resolve(dir);
    const list = testState.watcherCallbacks.get(resolved) ?? [];
    list.push(callback);
    testState.watcherCallbacks.set(resolved, list);
    return Object.assign(new EventEmitter(), { close() {} });
  },
}));

vi.mock('../main/ipc/gitIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/gitIpc')>();
  return {
    ...actual,
    initRepo: vi.fn(async () => ({ initialized: true })),
    commitProjectCreateNode: vi.fn(),
  };
});

import { closeAllDbs } from '../main/db/index';
import { openProjectSqliteDatabase, closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import {
  confirmTemporalFact,
  proposeTemporalFactCandidate,
  queryTemporalFactsAtChapter,
  setTemporalFactLock,
} from '../main/db/projectLedgerTemporal';
import {
  registerSelfWrite,
  unwatchProject,
  unwatchProjectForPath,
  watchProject,
} from '../main/fs/projectWatcher';
import { buildSafeFts5Query } from '../main/imageStudio/visualProfileDb';
import {
  _setBackupSchedulerDepsForTest,
  _waitForBackupFlushSettleForTest,
  flushAllForQuitWithBudget,
  flushAllPendingForClose,
  flushProjectNow,
  noteProjectDataChange,
  stopBackupSchedulerForTest,
} from '../main/ipc/backupScheduler';
import {
  allowPath,
  allowReadableStaticRoot,
  clearTransientFileGrants,
  issueTransientFileGrant,
  revokePath,
} from '../main/core/pathGuard';
import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import { handleToolExecute } from '../main/ipc/toolExecution';
import {
  _setAuditRescueRunnerForTest,
  _setClosureUserHomeForTest,
  runAuditRescueForProject,
  runAuditRescueHandler,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

function makeMainEvent(senderId = 1): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false, once: vi.fn() },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function seedProject(
  dir: string,
  title: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  chapters: Array<{
    id: string;
    content: string;
    distributionMode?: 'public_platform' | 'internal_unlocked';
  }>,
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const doc = createEmptyProjectDocument(title, 'novel') as Record<string, any>;
  doc.novel = {
    chapters: chapters.map((ch, idx) => ({
      id: ch.id,
      title: `第${idx + 1}章`,
      sort_order: idx,
      word_count: ch.content.length,
      ...(ch.distributionMode ? { distribution_mode: ch.distributionMode } : {}),
      sections: [
        {
          id: `sec-${idx}`,
          title: '正文',
          sort_order: 0,
          content_file: `chapters/${ch.id}.md`,
          word_count: ch.content.length,
        },
      ],
    })),
  };
  saveProject(dir, doc as never);
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(createDefaultWritingRulesConfig({ bookDistributionProfile: profile }), null, 2)}\n`,
    'utf-8',
  );
  for (const ch of chapters) {
    writeFileSync(path.join(dir, 'chapters', `${ch.id}.md`), ch.content, 'utf-8');
  }
}

describe('Round 26 Shell Core Fixes (P1-1, P1-2, P2-1, P2-2, P2-3, P2-5)', () => {
  let tmpRoot = '';
  let allAgesDir = '';
  let dualTrackDir = '';
  let adultDir = '';
  let readonlyStaticDir = '';
  let showcaseDir = '';
  let coverProjectDir = '';
  let watcherProjectDir = '';
  let temporalProjectDir = '';
  let backupProjectDir = '';

  beforeAll(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-r26-shell-core-'));
    testState.homeDir = path.join(tmpRoot, 'home');
    mkdirSync(testState.homeDir, { recursive: true });
    _setClosureUserHomeForTest(testState.homeDir);

    allAgesDir = path.join(tmpRoot, 'book-all-ages');
    dualTrackDir = path.join(tmpRoot, 'book-dual-track');
    adultDir = path.join(tmpRoot, 'book-adult');
    readonlyStaticDir = path.join(tmpRoot, 'book-readonly-static');
    showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    coverProjectDir = path.join(tmpRoot, 'book-cover');
    watcherProjectDir = path.join(tmpRoot, 'book-watcher');
    temporalProjectDir = path.join(tmpRoot, 'book-temporal');
    backupProjectDir = path.join(tmpRoot, 'book-backup');

    seedProject(allAgesDir, '全龄书', 'public_serialized', [
      {
        id: 'ch01',
        content: '---\ntitle: 第一章\n---\n前文铺垫。这里是敏感原句测试内容。后文延续。',
      },
      {
        id: 'ch-r18',
        content:
          '---\ntitle: 隐秘章\nrating_scope: adult_only\n---\n成人限定私密正文绝不可在全龄轨泄漏。',
        distributionMode: 'internal_unlocked',
      },
    ]);
    seedProject(dualTrackDir, '双轨书', 'dual_track_hybrid', [
      {
        id: 'ch01',
        content: '---\ntitle: 公开章\n---\n公开轨道正文。',
        distributionMode: 'public_platform',
      },
      {
        id: 'ch-r18',
        content: '---\ntitle: 解限章\n---\n前文铺垫。这里是敏感原句测试内容。后文延续。',
        distributionMode: 'internal_unlocked',
      },
    ]);
    seedProject(adultDir, '原生成人书', 'adult_native_r18', [
      {
        id: 'ch-r18',
        content:
          '---\ntitle: 成人章\nrating_scope: adult_only\n---\n前文铺垫。这里是敏感原句测试内容。后文延续。',
        distributionMode: 'internal_unlocked',
      },
    ]);
    seedProject(readonlyStaticDir, '只读静态书', 'public_serialized', [
      {
        id: 'ch01',
        content: '---\ntitle: 第一章\n---\n前文铺垫。这里是敏感原句测试内容。后文延续。',
      },
    ]);
    seedProject(showcaseDir, '示范书', 'public_serialized', [
      {
        id: 'ch01',
        content: '---\ntitle: 第一章\n---\n前文铺垫。这里是敏感原句测试内容。后文延续。',
      },
    ]);

    mkdirSync(coverProjectDir, { recursive: true });
    mkdirSync(watcherProjectDir, { recursive: true });
    mkdirSync(temporalProjectDir, { recursive: true });
    mkdirSync(backupProjectDir, { recursive: true });

    for (const d of [
      allAgesDir,
      dualTrackDir,
      adultDir,
      coverProjectDir,
      watcherProjectDir,
      temporalProjectDir,
      backupProjectDir,
    ]) {
      allowPath(d);
    }
    revokePath(readonlyStaticDir);
    allowReadableStaticRoot(readonlyStaticDir);
    allowReadableStaticRoot(showcaseDir);

    registerShowcaseSenderProjectResolver((sid) => testState.senderProjectById.get(sid));
    registerProjectFileIpc();
  });

  beforeEach(() => {
    testState.senderProjectById.clear();
    testState.watcherCallbacks.clear();
    testState.uiEvents.length = 0;
    clearTransientFileGrants();
    _setAuditRescueRunnerForTest(null);
    stopBackupSchedulerForTest();
    unwatchProject();
  });

  afterEach(() => {
    vi.useRealTimers();
    _setAuditRescueRunnerForTest(null);
    stopBackupSchedulerForTest();
    unwatchProject();
  });

  afterAll(() => {
    _setClosureUserHomeForTest(null);
    registerShowcaseSenderProjectResolver(null);
    closeProjectSqliteDatabase(temporalProjectDir);
    closeAllDbs();
    for (const d of [
      allAgesDir,
      dualTrackDir,
      adultDir,
      readonlyStaticDir,
      showcaseDir,
      coverProjectDir,
      watcherProjectDir,
      temporalProjectDir,
      backupProjectDir,
    ]) {
      revokePath(d);
    }
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup on Windows.
    }
  });

  it('1. [Micro P1-1] backupScheduler drains in-flight tail & runs follow-up flush on close/quit while clearing quit budget timer', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const commitReasons: string[] = [];
    let callIndex = 0;

    _setBackupSchedulerDepsForTest({
      isGitRepo: async () => true,
      statusCount: async () => 1,
      createNode: async (_dir, message) => {
        callIndex += 1;
        commitReasons.push(message);
        if (callIndex === 1) {
          await firstGate;
        }
        return { oid: `oid-${callIndex}` };
      },
      tagExists: async () => false,
    });

    // Start an in-flight flush
    noteProjectDataChange(backupProjectDir);
    const firstFlush = flushProjectNow(backupProjectDir, 'debounce');

    // Concurrent flushProjectNow MUST keep returning 'skipped'
    expect(await flushProjectNow(backupProjectDir, 'close')).toBe('skipped');

    // New edit arrives mid-flush -> sets pendingAfterFlush
    noteProjectDataChange(backupProjectDir);

    // flushAllPendingForClose must await firstFlush AND run a follow-up flush round
    let closeDone = false;
    const closePromise = flushAllPendingForClose().then(() => {
      closeDone = true;
    });
    await Promise.resolve();
    expect(closeDone).toBe(false);

    releaseFirst();
    expect(await firstFlush).toBe('committed');
    await closePromise;
    await _waitForBackupFlushSettleForTest();

    expect(closeDone).toBe(true);
    expect(commitReasons).toHaveLength(2);

    // Now verify flushAllForQuitWithBudget awaits in-flight tail, runs follow-up, and clears budget timer in finally
    let releaseQuitFirst!: () => void;
    const quitGate = new Promise<void>((resolve) => {
      releaseQuitFirst = resolve;
    });
    let quitCalls = 0;
    _setBackupSchedulerDepsForTest({
      isGitRepo: async () => true,
      statusCount: async () => 1,
      createNode: async () => {
        quitCalls += 1;
        if (quitCalls === 1) await quitGate;
        return { oid: `quit-${quitCalls}` };
      },
      tagExists: async () => false,
    });

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      noteProjectDataChange(backupProjectDir);
      const inflight = flushProjectNow(backupProjectDir, 'debounce');
      noteProjectDataChange(backupProjectDir);

      let quitDone = false;
      const quitPromise = flushAllForQuitWithBudget(30_000).then(() => {
        quitDone = true;
      });
      await Promise.resolve();
      expect(quitDone).toBe(false);

      releaseQuitFirst();
      await inflight;
      await quitPromise;
      await _waitForBackupFlushSettleForTest();

      expect(quitDone).toBe(true);
      expect(quitCalls).toBe(2);
      expect(clearTimeoutSpy).toHaveBeenCalled();
    } finally {
      clearTimeoutSpy.mockRestore();
    }

    // Verify flushAllForQuitWithBudget bounds waiting by budgetMs and does not start follow-up after timeout
    stopBackupSchedulerForTest();
    let releaseHung!: () => void;
    const hungGate = new Promise<void>((resolve) => {
      releaseHung = resolve;
    });
    let hungCalls = 0;
    _setBackupSchedulerDepsForTest({
      isGitRepo: async () => true,
      statusCount: async () => 1,
      createNode: async () => {
        hungCalls += 1;
        await hungGate;
        return { oid: `hung-${hungCalls}` };
      },
      tagExists: async () => false,
    });
    noteProjectDataChange(backupProjectDir);
    const hungFlush = flushProjectNow(backupProjectDir, 'debounce');
    noteProjectDataChange(backupProjectDir);
    await flushAllForQuitWithBudget(30);
    expect(hungCalls).toBe(1);
    releaseHung();
    await hungFlush;
    await _waitForBackupFlushSettleForTest();
    expect(hungCalls).toBe(1);
  });

  it('2. [Micro P1-2] run_audit_rescue blocks 00000 showcase billing/writes, readonly snapshot writes, and enforces Fail-Closed dual-track isolation', async () => {
    const runnerSpy = vi.fn(async ({ chapterText }: { chapterText: string }) => {
      const anchor = '这里是敏感原句测试内容';
      const idx = chapterText.indexOf(anchor);
      if (idx < 0) return { anchors: [], candidates: [] };
      return {
        anchors: [
          {
            spanId: 'sp-1',
            startOffset: idx,
            endOffset: idx + anchor.length,
            originalText: anchor,
            riskLevel: 'high_redline' as const,
            matchedTerms: ['敏感原句'],
            reason: 'test',
          },
        ],
        candidates: [
          {
            candidateId: 'c-1',
            spanId: 'sp-1',
            strategy: 'imagery_metaphor' as const,
            replacementText: '这里是克制意象改写内容',
            lengthRatio: 1,
            redlineHitsAfter: 0,
            rationale: 'safe',
          },
        ],
      };
    });
    _setAuditRescueRunnerForTest(runnerSpy);

    // 2a. Showcase 00000 preview MUST fail billing check (zero runner/LLM invocation)
    await expect(
      handleToolExecute({
        toolId: 'run_audit_rescue',
        params: { chapterId: 'ch01', applyToChapter: false, saveSnapshot: false },
        projectDir: showcaseDir,
        sessionId: 'sess-r26-showcase',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/showcase-sandbox-readonly/);
    expect(runnerSpy).not.toHaveBeenCalled();

    // 2b. Showcase 00000 with saveSnapshot: true MUST fail write/billing guard & write no snapshot
    await expect(
      handleToolExecute({
        toolId: 'run_audit_rescue',
        params: { chapterId: 'ch01', applyToChapter: false, saveSnapshot: true },
        projectDir: showcaseDir,
        sessionId: 'sess-r26-showcase-snap',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/showcase-sandbox-readonly/);
    expect(existsSync(path.join(showcaseDir, '.closure', 'snapshots', 'pre_audit_uncut'))).toBe(
      false,
    );

    // 2c. Direct runAuditRescueForProject on showcase MUST also reject
    await expect(runAuditRescueForProject(showcaseDir, { chapterId: 'ch01' })).rejects.toThrow(
      /showcase-sandbox-readonly/,
    );

    // 2d. Readonly static root with saveSnapshot: true or applyToChapter: true MUST reject before writing
    await expect(
      runAuditRescueForProject(readonlyStaticDir, { chapterId: 'ch01', saveSnapshot: true }),
    ).rejects.toThrow(/Path outside writable scope/i);
    expect(
      existsSync(path.join(readonlyStaticDir, '.closure', 'snapshots', 'pre_audit_uncut')),
    ).toBe(false);
    await expect(
      runAuditRescueForProject(readonlyStaticDir, { chapterId: 'ch01', applyToChapter: true }),
    ).rejects.toThrow(/Path outside writable scope/i);
    expect(runnerSpy).not.toHaveBeenCalled();

    // 2e. All-ages project MUST Fail-Closed block adult chapter BEFORE reading body / calling runner / returning preview
    const allAgesBlocked = await runAuditRescueHandler({
      params: { chapterId: 'ch-r18', applyToChapter: false, saveSnapshot: false },
      projectDir: allAgesDir,
      sessionId: 'sess-r26-all-ages',
      abort: new AbortController().signal,
    });
    expect(allAgesBlocked.metadata).toMatchObject({
      ok: false,
      isError: true,
      code: 'DUAL_TRACK_ISOLATED',
    });
    expect(allAgesBlocked.metadata?.rescuedPreviewText).toBeUndefined();
    expect(allAgesBlocked.output).not.toContain('成人限定私密正文');
    expect(runnerSpy).not.toHaveBeenCalled();

    // 2f. Dual-track project with public readContext MUST Fail-Closed block adult chapter
    const dualBlocked = await runAuditRescueForProject(
      dualTrackDir,
      { chapterId: 'ch-r18' },
      { readContext: { target: { chapterId: 'ch01' } } },
    );
    expect(dualBlocked).toMatchObject({ ok: false, code: 'DUAL_TRACK_ISOLATED' });
    expect(runnerSpy).not.toHaveBeenCalled();

    // 2g. Dual-track project WITH adult readContext targeting ch-r18 succeeds, and adult_native_r18 succeeds
    const dualAllowed = await runAuditRescueForProject(
      dualTrackDir,
      { chapterId: 'ch-r18', preserveWordCount: false },
      { readContext: { target: { chapterId: 'ch-r18' } } },
    );
    expect(dualAllowed.ok).toBe(true);
    const adultAllowed = await runAuditRescueForProject(adultDir, {
      chapterId: 'ch-r18',
      preserveWordCount: false,
    });
    expect(adultAllowed.ok).toBe(true);
    expect(runnerSpy).toHaveBeenCalledTimes(2);
  });

  it('3. [Micro P2-1] project:copy-cover-image preserves source when overwriting case-variant cover.PNG -> cover.png and removes stale other-ext cover', async () => {
    const copyCover = testState.ipcHandlers.get('project:copy-cover-image');
    expect(copyCover).toBeTypeOf('function');

    const ev = makeMainEvent(301);
    testState.senderProjectById.set(301, coverProjectDir);

    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03,
    ]);
    const upperCover = path.join(coverProjectDir, 'cover.PNG');
    const oldJpgCover = path.join(coverProjectDir, 'cover.jpg');
    writeFileSync(upperCover, pngBytes);
    writeFileSync(oldJpgCover, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

    const grant = issueTransientFileGrant(upperCover, {
      senderId: 301,
      purpose: 'cover-image',
      maxUses: 2,
    });
    const dest = await copyCover!(ev, grant.grantId, coverProjectDir);

    expect(dest).toBe(path.join(coverProjectDir, 'cover.png'));
    expect(existsSync(dest)).toBe(true);
    expect(readFileSync(dest)).toEqual(pngBytes);
    expect(existsSync(oldJpgCover)).toBe(false);

    // Self-copying exact same lowercase cover.png must also succeed without truncation
    const grant2 = issueTransientFileGrant(dest, {
      senderId: 301,
      purpose: 'cover-image',
      maxUses: 2,
    });
    const dest2 = await copyCover!(ev, grant2.grantId, coverProjectDir);
    expect(dest2).toBe(dest);
    expect(readFileSync(dest2)).toEqual(pngBytes);
  });

  it('4. [Micro P2-2] projectWatcher selfWrites folds Windows casing and suppresses repeated events across the TTL window', async () => {
    vi.useFakeTimers();
    watchProject(watcherProjectDir);
    const resolvedDir = path.resolve(watcherProjectDir);
    const cb = testState.watcherCallbacks.get(resolvedDir)?.at(-1);
    expect(cb).toBeTypeOf('function');

    const targetFile = path.join(watcherProjectDir, 'chapters', 'ch01.md');
    const registeredPath =
      process.platform === 'win32'
        ? path.join(watcherProjectDir.toUpperCase(), 'CHAPTERS', 'CH01.MD')
        : targetFile;

    registerSelfWrite(registeredPath);

    // Simulate Windows atomicWriteFileSync firing two consecutive fs.watch events (temp + rename)
    cb!('rename', 'chapters/ch01.md');
    cb!('change', 'chapters/ch01.md');
    await vi.advanceTimersByTimeAsync(500);
    expect(testState.uiEvents.filter((e) => e.type === 'file:changed')).toHaveLength(0);

    // After TTL (2000ms) expires, a genuine external edit MUST NOT be suppressed
    await vi.advanceTimersByTimeAsync(2000);
    cb!('change', 'chapters/ch01.md');
    await vi.advanceTimersByTimeAsync(400);
    const fileChanged = testState.uiEvents.filter((e) => e.type === 'file:changed');
    expect(fileChanged).toHaveLength(1);
    expect(fileChanged[0]?.paths).toEqual(['/chapters/ch01.md']);

    expect(unwatchProjectForPath(watcherProjectDir)).toBe(true);
  });

  it('5. [Micro P2-3] buildSafeFts5Query drops pure-delimiter tokens and executes safely against real SQLite FTS5 unicode61', () => {
    expect(buildSafeFts5Query('--')).toBeNull();
    expect(buildSafeFts5Query('__')).toBeNull();
    expect(buildSafeFts5Query('-_- --- ___')).toBeNull();
    expect(buildSafeFts5Query('!!! ???')).toBeNull();

    const mixed = buildSafeFts5Query('sky -- blue __');
    expect(mixed).toBe('"sky"* AND "blue"*');

    const cjkMixed = buildSafeFts5Query('白发 -- 少女');
    expect(cjkMixed).toBe('"白发" AND "少女"');

    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE VIRTUAL TABLE tags_fts USING fts5(body, tokenize='unicode61');
        INSERT INTO tags_fts(body) VALUES ('blue_sky dark-night 1girl 白发 少女 oil-paper_umbrella');
      `);
      for (const raw of [
        'sky -- blue',
        'blue_sky',
        'oil-paper',
        '1girl __',
        '白发 -- 少女',
        'a-',
        '-a',
      ]) {
        const expr = buildSafeFts5Query(raw);
        expect(expr).toBeTruthy();
        expect(() =>
          db.prepare('SELECT body FROM tags_fts WHERE tags_fts MATCH ?').all(expr),
        ).not.toThrow();
      }
      const hits = db.prepare('SELECT body FROM tags_fts WHERE tags_fts MATCH ?').all(mixed);
      expect(hits).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('6. [Micro P2-5] confirmTemporalFact retires stale confirmed rows referencing deleted chapters instead of jamming with invalid-range', () => {
    const db = openProjectSqliteDatabase(temporalProjectDir);
    try {
      const projectId = 'proj-r26-temporal';
      const stale = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'location',
        factKind: 'state',
        value: '北境孤城',
        validFromChapterId: 'ch-deleted',
      });
      expect(
        confirmTemporalFact(db, {
          factId: stale.factId,
          projectId,
          chapterOrder: ['ch01', 'ch-deleted', 'ch02'],
        }).confirmed,
      ).toBe(true);

      // External deletion removes 'ch-deleted' from canonical chapterOrder
      const next = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'location',
        factKind: 'state',
        value: '京师长街',
        validFromChapterId: 'ch02',
      });
      const res = confirmTemporalFact(db, {
        factId: next.factId,
        projectId,
        chapterOrder: ['ch01', 'ch02', 'ch03'],
      });
      expect(res.confirmed).toBe(true);
      expect(res.status).toBe('confirmed');

      const staleRow = db
        .prepare('SELECT status FROM project_temporal_facts WHERE fact_id = ?')
        .get(stale.factId) as { status: string };
      expect(staleRow.status).toBe('rejected');

      const active = queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch01', 'ch02', 'ch03'],
        atChapterId: 'ch02',
        subjectKey: 'char:hero',
        predicate: 'location',
      });
      expect(active).toHaveLength(1);
      expect(active[0]?.value).toBe('京师长街');

      // Locked live conflict must still reject with locked-conflict and leave another stale orphan untouched on abort
      setTemporalFactLock(db, next.factId, true, Date.now(), { projectId });
      const lockedCandidate = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'location',
        factKind: 'state',
        value: '江南渡口',
        validFromChapterId: 'ch03',
      });
      const lockedRes = confirmTemporalFact(db, {
        factId: lockedCandidate.factId,
        projectId,
        chapterOrder: ['ch01', 'ch02', 'ch03'],
      });
      expect(lockedRes).toMatchObject({ confirmed: false, reason: 'locked-conflict' });
    } finally {
      closeProjectSqliteDatabase(temporalProjectDir);
    }
  });
});
