import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

const TEST_DIR = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const paths = await import('node:path');
  return fs.mkdtempSync(paths.join(os.tmpdir(), 'closure-wave4-chain-'));
});

const {
  handlers,
  runChapterChain,
  createSession,
  getSession,
  getChainSnapshot,
  clearChainSnapshot,
  reExtractChapter,
  deleteSession,
  acquireProjectRun,
  releaseLease,
  setChainRunStubSession,
  notifyUI,
  readWorkbenchAuthority,
  readWorkbenchPolicy,
  archiveLegacyReview,
} = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>(),
  runChapterChain: vi.fn(),
  createSession: vi.fn(),
  getSession: vi.fn(),
  getChainSnapshot: vi.fn(),
  clearChainSnapshot: vi.fn(),
  reExtractChapter: vi.fn(),
  deleteSession: vi.fn(),
  acquireProjectRun: vi.fn(),
  releaseLease: vi.fn(),
  setChainRunStubSession: vi.fn(),
  notifyUI: vi.fn(),
  readWorkbenchAuthority: vi.fn(),
  readWorkbenchPolicy: vi.fn(),
  archiveLegacyReview: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_DIR };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: { getPath: () => TEST_DIR, isPackaged: false, getVersion: () => '0.5.0' },
  ipcMain: {
    handle: vi.fn(
      (channel: string, fn: (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>) => {
        handlers.set(channel, fn);
      },
    ),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../main/core/toolNotify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/core/toolNotify')>()),
  notifyUI,
}));

vi.mock('../main/ipc/agentIpc', () => ({
  getAgentRuntime: () => ({
    runChapterChain,
    createSession,
    getSession,
    getChainSnapshot,
    loadChainSnapshotForResume: async (sessionId: string) => getChainSnapshot(sessionId),
    claimChapterSnapshotForResume: async () => {},
    releaseChapterSnapshotResume: () => {},
    cancelChapterOperation: async () => {},
    clearChainSnapshot,
    reExtractChapter,
    deleteSession,
  }),
  acquireProjectRun,
  releaseProjectRun: vi.fn(),
  CHAIN_RUN_LEASE_ID: 'chain-run:closure',
  registerStreamAbortController: () => {},
  unregisterStreamAbortController: () => {},
  setChainRunStubSession,
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      archiveNativeWorkbenchLegacyReview: archiveLegacyReview,
      readNativeWorkbench: readWorkbenchAuthority,
      readNativeWorkbenchPolicy: readWorkbenchPolicy,
    },
  };
});

import { closeDb, getDb } from '../main/db';
import { ensureProject } from '../main/db/projectRepository';
import { MENTION_SYNOPSIS_STALE_NOTE } from '../main/db/mentionLedgerRepository';
import { allowPath } from '../main/core/pathGuard';
import { registerClosureChainIpc } from '../main/ipc/closureChainIpc';
import { rmBestEffort } from './rmBestEffort';

function makeMainFrameEvent(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function makeProjectFixture(name: string): { projectDir: string; projectId: string } {
  const projectDir = path.join(TEST_DIR, 'Projects', name);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  allowPath(projectDir);
  const record = ensureProject({
    name,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  const doc = createEmptyProjectDocument(name, 'novel') as Record<string, unknown>;
  (doc.meta as Record<string, unknown>).project_id = record.projectId;
  doc.creative_brief = {
    ...(doc.creative_brief as Record<string, unknown> | undefined),
    rawRequirement: '雾港悬疑小说',
    genre: '都市悬疑',
  };
  doc.world_setting = {
    ...(doc.world_setting as Record<string, unknown> | undefined),
    premise: '雾港潮汐秘境',
  };
  doc.episode_outlines = [
    { id: 'ep1', index: 0, title: '第一章 雾港', synopsis: '主角到达雾港码头。' },
  ];
  doc.novel = {
    chapters: [
      {
        id: 'ch_001',
        title: '第一章',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 'ch_001_s1', sort_order: 0, content_file: 'chapters/ch_001.md' }],
      },
    ],
    story_decisions: [],
  };
  writeFileSync(path.join(projectDir, 'chapters', 'ch_001.md'), '# 第一章\n码头灯影。', 'utf8');
  saveProject(projectDir, doc as never);
  return { projectDir, projectId: record.projectId };
}

describe('Wave 4 ClosureChainIpc P1-9 & P0-3 regressions', () => {
  beforeAll(() => {
    allowPath(TEST_DIR);
    mkdirSync(path.join(TEST_DIR, 'Projects'), { recursive: true });
    registerClosureChainIpc();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    createSession.mockReturnValue({ id: 'stub-reextract-1' });
    archiveLegacyReview.mockResolvedValue({
      sessionId: 'archive-1',
      draftId: 'legacy-review:1',
      version: 1,
    });
    readWorkbenchPolicy.mockResolvedValue('execution');
    readWorkbenchAuthority.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({
      version: 1,
      revision: 2,
      workId: 'owned-work',
      sessionId,
      state: 'execution',
      grant: {
        questionId: 'owned-q',
        questionEntryId: '1',
        answerEntryId: '2',
        answerText: 'Continue this bounded fixture run.',
        scope: {
          taskId: 'owned-task',
          goal: 'Bounded fixture run',
          targets: [{ domain: 'chapter', id: 'ch_001' }],
          toolIds: ['write_chapter'],
          termination: { kind: 'continuing', condition: 'Until fixture finishes' },
        },
        grantedAtMs: 1,
      },
    }));
  });

  afterEach(() => {
    // Keep SQLite connection open within suite; closed in afterAll.
  });

  afterAll(() => {
    closeDb();
    rmBestEffort(TEST_DIR);
  });

  it('P1-9: suggest(review) mode resume retains deduplicated candidateTitles and syncs chapter candidate_titles metadata', async () => {
    const { projectDir } = makeProjectFixture('p19-suggest-accept');
    const resumeHandler = handlers.get('closure:resume-chapter-chain');
    expect(resumeHandler).toBeDefined();

    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    getChainSnapshot.mockReturnValue({
      status: 'paused',
      currentNodeId: 'draft-writer-agent',
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    runChapterChain.mockResolvedValue({
      status: 'completed',
      routeDecision: { decision: 'accept_as_truth', reason: '正文升级' },
      reviewVerdict: 'pass',
      draftTitle: '雾夜停泊',
      draftWordCount: 1800,
      errors: [],
      candidateTitles: ['  雾夜停泊 ', '黑帆旧账', '雾夜停泊', ''],
      chapter_accept: {
        chapterId: 'ch_001',
        runId: 'run-p19-1',
        candidate: { title: '雾夜停泊', content: '改稿正文……', wordCount: 1800 },
      },
    });

    const summary = (await resumeHandler!(makeMainFrameEvent(), {
      projectPath: projectDir,
      sessionId: 'sess-p19-accept',
      action: 'continue',
    })) as {
      status: string;
      chapterPersisted?: boolean;
      candidateTitles?: string[];
      chapter_accept?: unknown;
    };

    expect(summary.status).toBe('completed');
    expect(summary.chapter_accept).toBeDefined();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(summary.candidateTitles).toEqual(['雾夜停泊', '黑帆旧账']);

    const doc = loadProject(projectDir) as {
      novel: { chapters: Array<{ id: string; candidate_titles?: string[] }> };
    };
    const ch = doc.novel.chapters.find((c) => c.id === 'ch_001');
    expect(ch?.candidate_titles).toEqual(['雾夜停泊', '黑帆旧账']);
  });

  it('P1-9: suggest(review) mode escalate_user with chapter_accept also preserves and persists candidateTitles', async () => {
    const { projectDir } = makeProjectFixture('p19-suggest-escalate');
    const resumeHandler = handlers.get('closure:resume-chapter-chain');
    expect(resumeHandler).toBeDefined();

    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    getChainSnapshot.mockReturnValue({
      status: 'paused',
      currentNodeId: 'draft-writer-agent',
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    runChapterChain.mockResolvedValue({
      status: 'completed',
      routeDecision: { decision: 'escalate_user', reason: '灰区裁决' },
      reviewVerdict: 'revise',
      draftTitle: '潮声秘档',
      draftWordCount: 1650,
      errors: [],
      candidateTitles: ['潮声秘档', '灯塔密约', '潮声秘档'],
      chapter_accept: {
        chapterId: 'ch_001',
        runId: 'run-p19-2',
        candidate: { title: '潮声秘档', content: '灰区稿……', wordCount: 1650 },
      },
    });

    const summary = (await resumeHandler!(makeMainFrameEvent(), {
      projectPath: projectDir,
      sessionId: 'sess-p19-escalate',
      action: 'continue',
    })) as {
      status: string;
      candidateTitles?: string[];
    };

    expect(summary.status).toBe('completed');
    expect(summary.candidateTitles).toEqual(['潮声秘档', '灯塔密约']);

    const doc = loadProject(projectDir) as {
      novel: { chapters: Array<{ id: string; candidate_titles?: string[] }> };
    };
    const ch = doc.novel.chapters.find((c) => c.id === 'ch_001');
    expect(ch?.candidate_titles).toEqual(['潮声秘档', '灯塔密约']);
  });

  it('P0-3: closure:re-extract-chapter clears residual MENTION_SYNOPSIS_STALE_NOTE and updates derivation status', async () => {
    const { projectDir, projectId } = makeProjectFixture('p03-reextract-clear');
    const reExtractHandler = handlers.get('closure:re-extract-chapter');
    const statusHandler = handlers.get('closure:chapter-derivation-status');
    expect(reExtractHandler).toBeDefined();
    expect(statusHandler).toBeDefined();

    const db = getDb();
    db.prepare(
      `INSERT OR REPLACE INTO closure_chapter_summary
        (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      projectId,
      'ep1',
      0,
      1,
      JSON.stringify({
        synopsis: '旧摘要',
        characterEndStates: [],
        foreshadowChanges: [],
        openPromises: [],
        degradedNote: `手工保存；${MENTION_SYNOPSIS_STALE_NOTE}`,
      }),
      20,
      0,
      0,
    );

    const beforeStatus = (await statusHandler!(makeMainFrameEvent(), {
      projectPath: projectDir,
      chapterId: 'ch_001',
    })) as { chapters: Array<{ chapterId: string; synopsisStale: boolean }> };
    expect(beforeStatus.chapters[0]?.synopsisStale).toBe(true);

    reExtractChapter.mockResolvedValue({ ok: true, chapterId: 'ch_001' });
    const res = (await reExtractHandler!(makeMainFrameEvent(), {
      projectPath: projectDir,
      chapterId: 'ch_001',
    })) as { ok: boolean };

    expect(res.ok).toBe(true);
    const row = db
      .prepare(
        'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(projectId, 'ep1') as { summary: string };
    const parsedSummary = JSON.parse(row.summary) as { degradedNote?: string };
    expect(parsedSummary.degradedNote).toBe('手工保存');

    const afterStatus = (await statusHandler!(makeMainFrameEvent(), {
      projectPath: projectDir,
      chapterId: 'ch_001',
    })) as { chapters: Array<{ chapterId: string; synopsisStale: boolean }> };
    expect(afterStatus.chapters[0]?.synopsisStale).toBe(false);
    expect(notifyUI).toHaveBeenCalledWith({
      type: 'chapter:changed',
      projectPath: projectDir,
      chapterId: 'ch_001',
    });
  });
});
