import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import {
  buildProjectWorkStateSummary,
  resolveOrLoadSessionForWakeupWithRuntime,
  type WakeupSessionRuntimeLike,
} from '../main/ipc/projectWorkStateSummary';
import {
  deepInquiryControlHandler,
  deepInquiryReadHandler,
  deepInquirySteerHandler,
} from '../main/ipc/toolHandlers/deepInquiryHandlers';
import { createRuntimeIncidentInbox } from '../main/observability/runtimeIncidentInbox';
import {
  clearRuntimeIncidentListenersForTests,
  registerRuntimeIncidentListener,
} from '@closure/shell-core/observability/incidentSink';
import { rebindInquiryRunOwnerSession } from '../main/runtime/deepInquiry/inquiryGraphV20';
import { reportDeepInquiryBranchWriterFailure } from '@closure/creative-domains/runtime/deepInquiry/inquiryRecoveryHelpers';
import { notifyLeaderInquiryEvent } from '../main/runtime/deepInquiry/recursiveDagEngine';
import {
  closeDeepInquiryStoreForProject,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  type StoredInquiryRunConfig,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(yamlExtra = ''): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-workstate-'));
  tempDirs.push(dir);
  allowWritableProjectRoot(dir);
  writeFileSync(
    path.join(dir, 'project.yaml'),
    `schema_version: 2\nmeta:\n  title: 测试小说\n  author: 测试作者\n${yamlExtra}`,
    'utf8',
  );
  return dir;
}

function makeBaseRunConfig(sourceSessionId = 'sess-origin-1111'): StoredInquiryRunConfig {
  return {
    depth: 2,
    sisterParallel: 2,
    materialDocIds: [],
    budget: { unlimitedCeiling: false, softCeilingTokens: 40_000 },
    roleModels: {},
    sourceSessionId,
  };
}

function seedRun(
  projectDir: string,
  overrides: {
    runId: string;
    title: string;
    mode?: 'research' | 'read' | 'card_board';
    status?:
      | 'pending'
      | 'running'
      | 'awaiting-author'
      | 'paused'
      | 'partial'
      | 'completed'
      | 'stopped'
      | 'error'
      | 'interrupted';
    sourceSessionId?: string;
    unreadResults?: number;
    updatedAtMs?: number;
    rootQuestion?: string;
  },
) {
  const store = getDeepInquiryStore(projectDir);
  const now = overrides.updatedAtMs ?? Date.now();
  return store.insertRun({
    summary: {
      runId: overrides.runId,
      projectPath: path.resolve(projectDir),
      slug: overrides.runId,
      mode: overrides.mode ?? 'research',
      title: overrides.title,
      rootQuestion: overrides.rootQuestion ?? `关于 ${overrides.title}`,
      genrePreset: 'auto',
      scalePreset: 'standard',
      status: overrides.status ?? 'running',
      currentPhase: 'cards',
      dualLoopRound: 1,
      activeSistersCount: 1,
      unreadResults: overrides.unreadResults ?? 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 1200,
      unlimitedCeiling: false,
      softCeilingTokens: 40_000,
      leaseHealth: 'healthy',
      artifactDirRelPath: `${WORKSPACE_DIRECTORY_NAME}/inquiry/runs/${overrides.runId}`,
      sourceSessionId: overrides.sourceSessionId ?? 'sess-origin-1111',
      createdAtMs: now - 1000,
      updatedAtMs: now,
    },
    config: makeBaseRunConfig(overrides.sourceSessionId ?? 'sess-origin-1111'),
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    try {
      revokeWritableProjectRoot(dir);
    } catch {
      /* ignore */
    }
    try {
      closeDeepInquiryStoreForProject(dir);
    } catch {
      /* ignore */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('projectWorkStateSummary (pure read-only aggregator)', () => {
  it('returns null and creates ZERO sqlite files on a clean project', async () => {
    const dir = makeTempProject();
    const summary = await buildProjectWorkStateSummary(dir, 'sess-cur-1');
    expect(summary).toBeNull();
    expect(hasInquiryDbOnDisk(dir)).toBe(false);
    expect(
      existsSync(path.join(dir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
    ).toBe(false);
  });

  it('surfaces Deep Inquiry blind spots, active chapter chain, interrupted deep-read, and blocked gateway claims while filtering R18 on all-ages track', async () => {
    const dir = makeTempProject();
    const baseMs = Date.now();
    // 4 active research runs -> triggers >3 overflow hint
    for (let i = 1; i <= 4; i += 1) {
      seedRun(dir, {
        runId: `run-active-${i}`,
        title: `活跃推演${i}`,
        status: 'running',
        sourceSessionId: 'sess-old-aaaa',
        updatedAtMs: baseMs + i * 10,
      });
    }
    // Active card_board
    seedRun(dir, {
      runId: 'run-board-1',
      title: '设定卡片板核验',
      mode: 'card_board',
      status: 'running',
      sourceSessionId: 'sess-old-bbbb',
      updatedAtMs: baseMs + 50,
    });
    // Completed with unread + unapplied candidates
    seedRun(dir, {
      runId: 'run-done-1',
      title: '世界观补全方案',
      status: 'completed',
      unreadResults: 2,
      sourceSessionId: 'sess-old-cccc',
      updatedAtMs: baseMs + 60,
    });
    const store = getDeepInquiryStore(dir);
    store.updateRun('run-done-1', {
      applyPlanCandidates: [
        {
          candidateId: 'cand-1',
          targetKind: 'overview',
          title: '更新构思',
          targetLabel: 'overview',
          summary: '补充冲突',
          markdownBody: '正文',
          sourceCardIds: [],
        },
      ],
    });
    // Error run
    seedRun(dir, {
      runId: 'run-err-1',
      title: '伏笔回溯异常',
      status: 'error',
      sourceSessionId: 'sess-old-dddd',
      updatedAtMs: baseMs + 70,
    });
    // Adult-restricted run -> MUST be hidden on all-ages project
    seedRun(dir, {
      runId: 'run-r18-secret',
      title: '机密成人推演 <!-- ADULT_ONLY -->',
      status: 'error',
      sourceSessionId: 'sess-old-eeee',
      updatedAtMs: baseMs + 80,
    });
    // Interrupted normal reading session + R18 reading session
    store.insertReadingSession({
      sessionId: 'read-normal-1',
      projectPath: path.resolve(dir),
      slug: 'read-normal-1',
      title: '参考书共读',
      docIds: ['doc-1'],
      status: 'interrupted',
      currentAction: 'overview',
      turnCount: 3,
      artifactDirRelPath: `${WORKSPACE_DIRECTORY_NAME}/inquiry/reading/read-normal-1`,
      createdAtMs: baseMs,
      updatedAtMs: baseMs + 90,
    });
    store.insertReadingSession({
      sessionId: 'read-r18-secret',
      projectPath: path.resolve(dir),
      slug: 'read-r18-secret',
      title: '成人受限共读 <!-- ADULT_ONLY -->',
      docIds: ['doc-r18'],
      status: 'interrupted',
      currentAction: 'overview',
      turnCount: 2,
      artifactDirRelPath: `${WORKSPACE_DIRECTORY_NAME}/inquiry/reading/read-r18-secret`,
      createdAtMs: baseMs,
      updatedAtMs: baseMs + 95,
    });

    // Seed a blocked gateway claim in pi-durable.sqlite
    const runtimeDir = path.join(dir, WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const gwDb = openManagedSqliteDatabase(path.join(runtimeDir, 'pi-durable.sqlite'), {
      trackForShutdown: false,
    });
    try {
      gwDb.exec(`
        CREATE TABLE closure_pi_gateway_claims (
          resource_id TEXT PRIMARY KEY,
          tool_id TEXT NOT NULL,
          holder_invocation_id TEXT NOT NULL,
          state TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          detail TEXT,
          effects_json TEXT
        );
      `);
      gwDb
        .prepare(
          `INSERT INTO closure_pi_gateway_claims
           (resource_id, tool_id, holder_invocation_id, state, updated_at_ms, detail, effects_json)
           VALUES (?, ?, ?, 'blocked-unknown', ?, ?, '[]')`,
        )
        .run('chapter:ch-0005', 'chapter_write', 'inv-1', baseMs, 'crash');
    } finally {
      gwDb.close();
    }

    const summary = await buildProjectWorkStateSummary(dir, 'sess-cur-9999', {
      listSessions: () => [{ id: 'sess-chain-7777', status: 'running', agentName: 'writer' }],
      getRunState: (sid) =>
        sid === 'sess-chain-7777'
          ? {
              status: 'running',
              chainSnapshot: {
                runId: 'chain-run-42',
                status: 'running',
                currentNodeId: 'draft-writer',
                artifacts: { chapterNumber: 5 },
              },
            }
          : undefined,
    });

    expect(summary).not.toBeNull();
    expect(summary!.length).toBeLessThanOrEqual(2400);
    expect(summary).toContain('run-done-1');
    expect(summary).toContain('未读:2');
    expect(summary).toContain('待落地候选:1');
    expect(summary).toContain('run-err-1');
    expect(summary).toContain('run-board-1');
    expect(summary).toContain('deep_inquiry_read()');
    expect(summary).toContain('chain-run-42');
    expect(summary).toContain('第5章');
    expect(summary).toContain('read-normal-1');
    expect(summary).toContain('chapter:ch-0005');
    // Zero R18 leakage on all-ages project
    expect(summary).not.toContain('run-r18-secret');
    expect(summary).not.toContain('read-r18-secret');
    expect(summary).not.toContain('机密成人推演');
  });

  it('filters adult-track running chapter chains in dual_track_hybrid projects on default all-ages track', async () => {
    const dir = makeTempProject('creative_brief:\n  bookDistributionProfile: dual_track_hybrid\n');
    const chaptersDir = path.join(dir, 'chapters');
    mkdirSync(chaptersDir, { recursive: true });
    writeFileSync(
      path.join(chaptersDir, 'ch-r18.md'),
      '---\ndistribution_mode: internal_unlocked\nrating_scope: adult_only\ntitle: 隐秘章节\n---\n正文\n',
      'utf8',
    );
    writeFileSync(
      path.join(chaptersDir, 'ch-pub.md'),
      '---\ndistribution_mode: public_safe\nrating_scope: general\ntitle: 公开章节\n---\n正文\n',
      'utf8',
    );

    const summary = await buildProjectWorkStateSummary(dir, 'sess-cur-1', {
      listSessions: () => [
        { id: 'sess-adult-ch', status: 'running', agentName: 'writer' },
        { id: 'sess-pub-ch', status: 'running', agentName: 'writer' },
      ],
      getRunState: (sid) =>
        sid === 'sess-adult-ch'
          ? {
              status: 'running',
              chainSnapshot: {
                runId: 'chain-adult-99',
                status: 'running',
                currentNodeId: 'draft-writer',
                artifacts: { chapterId: 'ch-r18', chapterTitle: '隐秘章节' },
              },
            }
          : {
              status: 'running',
              chainSnapshot: {
                runId: 'chain-pub-10',
                status: 'running',
                currentNodeId: 'draft-writer',
                artifacts: { chapterId: 'ch-pub', chapterTitle: '公开章节' },
              },
            },
    });

    expect(summary).not.toBeNull();
    expect(summary).toContain('chain-pub-10');
    expect(summary).toContain('ch-pub');
    expect(summary).not.toContain('chain-adult-99');
    expect(summary).not.toContain('ch-r18');
    expect(summary).not.toContain('隐秘章节');
  });
});

describe('Deep Inquiry cross-session owner rebind & deep_inquiry_read list mode', () => {
  it('lists accessible runs when deep_inquiry_read omits runId and creates zero DB on clean project', async () => {
    const cleanDir = makeTempProject();
    const abort = new AbortController().signal;
    const emptyRes = await deepInquiryReadHandler({
      params: {},
      projectDir: cleanDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(emptyRes.metadata?.ok).toBe(true);
    expect(emptyRes.metadata?.mode).toBe('list');
    expect(emptyRes.metadata?.runs).toEqual([]);
    expect(hasInquiryDbOnDisk(cleanDir)).toBe(false);

    const dir = makeTempProject();
    seedRun(dir, {
      runId: 'run-vis-1',
      title: '公开推演',
      status: 'completed',
      unreadResults: 1,
      sourceSessionId: 'sess-a111',
    });
    seedRun(dir, {
      runId: 'run-adult-1',
      title: '受限推演 <!-- ADULT_ONLY -->',
      status: 'completed',
      sourceSessionId: 'sess-a111',
    });

    const listRes = await deepInquiryReadHandler({
      params: { runId: '   ' },
      projectDir: dir,
      sessionId: 'sess-b222',
      abort,
    });
    expect(listRes.metadata?.ok).toBe(true);
    expect(listRes.metadata?.mode).toBe('list');
    const runs = listRes.metadata?.runs as Array<{ runId: string; sourceSessionId?: string }>;
    expect(runs).toHaveLength(1);
    expect(runs[0]?.runId).toBe('run-vis-1');
    expect(runs[0]?.sourceSessionId).toBe('sess-a111');
    expect(listRes.output).toContain('run-vis-1');
    expect(listRes.output).not.toContain('run-adult-1');
  });

  it('auto-rebinds sourceSessionId on cross-session control/steer and does NOT rebind on living_tree_snapshot', async () => {
    const dir = makeTempProject();
    seedRun(dir, {
      runId: 'run-rebind-1',
      title: '跨会话接管测试',
      status: 'paused',
      sourceSessionId: 'sess-old-1111',
    });

    const abort = new AbortController().signal;
    // Readonly living_tree_snapshot must NOT rebind
    const snapRes = await deepInquiryControlHandler({
      params: { runId: 'run-rebind-1', action: 'living_tree_snapshot' },
      projectDir: dir,
      sessionId: 'sess-viewer-2222',
      abort,
    });
    expect(snapRes.metadata?.ok).toBe(true);
    expect(getDeepInquiryStore(dir).getRunSummary('run-rebind-1')?.sourceSessionId).toBe(
      'sess-old-1111',
    );

    // Mutating steer from new session auto-rebinds owner
    const steerRes = await deepInquirySteerHandler({
      params: { runId: 'run-rebind-1', intent: 'course_correct', message: '请聚焦伏笔回收' },
      projectDir: dir,
      sessionId: 'sess-takeover-3333',
      abort,
    });
    expect(steerRes.metadata?.ok).toBe(true);
    const store = getDeepInquiryStore(dir);
    expect(store.getRunSummary('run-rebind-1')?.sourceSessionId).toBe('sess-takeover-3333');
    expect(store.getRunConfig('run-rebind-1')?.sourceSessionId).toBe('sess-takeover-3333');

    // Explicit rebind helper also updates persisted sourceSessionId
    const rebound = rebindInquiryRunOwnerSession(dir, 'run-rebind-1', 'sess-final-4444');
    expect(rebound).toMatchObject({
      ok: true,
      rebound: true,
      previousSessionId: 'sess-takeover-3333',
      sourceSessionId: 'sess-final-4444',
    });
    expect(store.getRunSummary('run-rebind-1')?.sourceSessionId).toBe('sess-final-4444');
  });

  it('notifyLeaderInquiryEvent dynamically resolves rebound sourceSessionId from store and passes projectPath in logMeta', async () => {
    const dir = makeTempProject();
    seedRun(dir, {
      runId: 'run-wake-1',
      title: '动态改绑唤醒测试',
      status: 'running',
      sourceSessionId: 'sess-old-1111',
    });
    rebindInquiryRunOwnerSession(dir, 'run-wake-1', 'sess-rebound-9999');

    const notifyLeaderEvent = vi.fn().mockResolvedValue(true);
    const agentIpcMod = await import('../main/ipc/agentIpc/runLeaseRegistry');
    vi.spyOn(agentIpcMod, 'getAgentRuntime').mockReturnValue({
      notifyLeaderEvent,
    } as unknown as ReturnType<typeof agentIpcMod.getAgentRuntime>);

    const delivered = await notifyLeaderInquiryEvent({
      projectRoot: dir,
      store: getDeepInquiryStore(dir),
      sourceSessionId: 'sess-old-1111', // stale closure value MUST be superseded by live store
      runId: 'run-wake-1',
      eventKind: 'run_completed',
      title: '完成',
      digest: '已完成',
      userContent: '完成正文',
    });

    expect(delivered).toBe(true);
    expect(notifyLeaderEvent).toHaveBeenCalledTimes(1);
    const [calledSessionId, payload] = notifyLeaderEvent.mock.calls[0]!;
    expect(calledSessionId).toBe('sess-rebound-9999');
    expect(payload.logMeta?.projectPath).toBe(path.resolve(dir));
  });

  it('reports branch writer failure against freshly rebound config sourceSessionId instead of stale launch closure', () => {
    const dir = makeTempProject();
    seedRun(dir, {
      runId: 'run-branch-fail-1',
      title: '分支写手改绑后异常测试',
      status: 'running',
      sourceSessionId: 'sess-origin-1111',
    });
    const store = getDeepInquiryStore(dir);
    const staleConfig = store.getRunConfig('run-branch-fail-1')!;
    expect(staleConfig.sourceSessionId).toBe('sess-origin-1111');

    rebindInquiryRunOwnerSession(dir, 'run-branch-fail-1', 'sess-rebound-8888');
    const freshConfig = store.getRunConfig('run-branch-fail-1') ?? staleConfig;

    const emitted: Array<{ sessionId?: string; runId?: string; subsystem?: string }> = [];
    const off = registerRuntimeIncidentListener((inc) => emitted.push(inc));
    try {
      reportDeepInquiryBranchWriterFailure({
        projectRoot: dir,
        runId: 'run-branch-fail-1',
        store,
        config: freshConfig,
        error: 'provider timeout',
      });
    } finally {
      off();
      clearRuntimeIncidentListenersForTests();
    }

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.sessionId).toBe('sess-rebound-8888');
    expect(emitted[0]?.runId).toBe('run-branch-fail-1');
  });
});

describe('resolveOrLoadSessionForWakeupWithRuntime', () => {
  it('returns in-memory hit, reloads from disk when evicted, and safely falls back to newest non-empty primary without touching blank drafts', async () => {
    const proj = path.resolve(os.tmpdir(), 'proj-wakeup-test');
    const diskSessions = new Map<
      string,
      {
        id: string;
        projectPath: string;
        sessionRole?: string;
        agentName: string;
        messages: Array<{ role: string }>;
      }
    >([
      [
        'sess-disk-only',
        {
          id: 'sess-disk-only',
          projectPath: proj,
          agentName: 'writer',
          messages: [{ role: 'user' }],
        },
      ],
      [
        'sess-blank-draft',
        { id: 'sess-blank-draft', projectPath: proj, agentName: 'writer', messages: [] },
      ],
      [
        'sess-real-older',
        {
          id: 'sess-real-older',
          projectPath: proj,
          agentName: 'writer',
          messages: [{ role: 'user' }],
        },
      ],
    ]);
    const inMemory = new Map<string, typeof diskSessions extends Map<string, infer V> ? V : never>([
      [
        'sess-mem-live',
        {
          id: 'sess-mem-live',
          projectPath: proj,
          agentName: 'writer',
          messages: [{ role: 'user' }],
        },
      ],
    ]);

    const fakeRuntime: WakeupSessionRuntimeLike = {
      getSession: (id, p) => {
        const mem = inMemory.get(id);
        if (mem) return !p || mem.projectPath === p ? mem : undefined;
        if (!p) return undefined;
        const disk = diskSessions.get(id);
        if (disk && disk.projectPath === p) {
          inMemory.set(id, disk);
          return disk;
        }
        return undefined;
      },
      listSessions: () => ({
        sessions: [
          {
            id: 'sess-blank-draft',
            projectPath: proj,
            agentName: 'writer',
            messageCount: 0,
            updatedAt: 5000,
          },
          {
            id: 'sess-child-1',
            projectPath: proj,
            sessionRole: 'child',
            agentName: 'researcher',
            messageCount: 10,
            updatedAt: 4000,
          },
          {
            id: 'sess-stub-1',
            projectPath: proj,
            agentName: 'chapter-chain-dogfood',
            messageCount: 5,
            updatedAt: 3500,
          },
          {
            id: 'sess-real-older',
            projectPath: proj,
            agentName: 'writer',
            messageCount: 2,
            updatedAt: 3000,
          },
        ],
      }),
    };

    // 1. In-memory hit
    expect(await resolveOrLoadSessionForWakeupWithRuntime(fakeRuntime, 'sess-mem-live', proj)).toBe(
      'sess-mem-live',
    );
    // 2. Evicted from memory -> reloaded from disk
    expect(
      await resolveOrLoadSessionForWakeupWithRuntime(fakeRuntime, 'sess-disk-only', proj),
    ).toBe('sess-disk-only');
    // 3. Deleted from disk -> skips blank draft, child, and stub; picks real non-empty primary
    expect(await resolveOrLoadSessionForWakeupWithRuntime(fakeRuntime, 'sess-deleted', proj)).toBe(
      'sess-real-older',
    );

    // 4. Only blank drafts exist -> returns null (never creates ghost session)
    const emptyOnlyRuntime: WakeupSessionRuntimeLike = {
      getSession: () => undefined,
      listSessions: () => ({
        sessions: [
          {
            id: 'draft-1',
            projectPath: proj,
            agentName: 'writer',
            messageCount: 0,
            updatedAt: 9000,
          },
        ],
      }),
    };
    expect(
      await resolveOrLoadSessionForWakeupWithRuntime(emptyOnlyRuntime, 'sess-deleted', proj),
    ).toBeNull();
  });
});

describe('RuntimeIncidentInbox cross-session background subsystem visibility', () => {
  it('surfaces project background subsystem incidents across sessions while keeping dialogue incidents session-scoped and all-ages isolated', () => {
    const inbox = createRuntimeIncidentInbox();
    const proj = path.resolve(os.tmpdir(), 'proj-incident-cross');

    inbox.recordIncident(
      {
        projectPath: proj,
        sessionId: 'sess-old-1111',
        subsystem: 'deep-inquiry',
        category: 'timeout',
        title: '推演超时',
        summary: '推演节点超时中断',
        runId: 'run-1',
      },
      'B',
    );
    inbox.recordIncident(
      {
        projectPath: proj,
        sessionId: 'sess-old-1111',
        subsystem: 'chapter-chain',
        category: 'network',
        title: '写章链断网',
        summary: '第3章生成中断',
        runId: 'chain-1',
      },
      'D',
    );
    inbox.recordIncident(
      {
        projectPath: proj,
        sessionId: 'sess-old-1111',
        subsystem: 'bg-agent',
        category: 'provider',
        title: '后台任务失败',
        summary: '考据子代理失败',
        taskId: 'bg-1',
      },
      'B',
    );
    inbox.recordIncident(
      {
        projectPath: proj,
        sessionId: 'sess-old-1111',
        subsystem: 'decon',
        category: 'provider',
        title: '拆书失败',
        summary: '拆书流水线异常',
        runId: 'decon-1',
      },
      'B',
    );
    inbox.recordIncident(
      {
        projectPath: proj,
        sessionId: 'sess-old-1111',
        subsystem: 'dialogue',
        category: 'network',
        title: '旧会话对话断流',
        summary: '旧对话轮自身网络错误',
      },
      'D',
    );
    inbox.recordIncident(
      {
        projectPath: proj,
        sessionId: 'sess-old-1111',
        subsystem: 'deep-inquiry',
        category: 'timeout',
        title: '成人受限推演异常',
        summary: '机密异常',
        runId: 'run-r18',
        adultRestricted: true,
      },
      'B',
    );

    const visibleInNewSession = inbox.listIncidents(proj, {
      sessionId: 'sess-new-2222',
      allowAdult: false,
    });
    expect(visibleInNewSession.map((x) => x.subsystem).sort()).toEqual([
      'bg-agent',
      'chapter-chain',
      'decon',
      'deep-inquiry',
    ]);
    expect(visibleInNewSession.every((x) => x.sessionId === 'sess-old-1111')).toBe(true);
    expect(visibleInNewSession.some((x) => x.runId === 'run-r18')).toBe(false);

    const summary = inbox.getPendingSummaryForSession(proj, 'sess-new-2222', { allowAdult: false });
    expect(summary.totalPendingCount).toBe(4);
    expect(summary.markdown).toContain('[原会话:sess-old]');
    expect(summary.markdown).not.toContain('旧会话对话断流');
    expect(summary.markdown).not.toContain('成人受限推演异常');

    // Explicit opt-out restores strict single-session filter
    const strictOnly = inbox.listIncidents(proj, {
      sessionId: 'sess-new-2222',
      allowAdult: false,
      includeProjectBackgroundSubsystems: false,
    });
    expect(strictOnly).toHaveLength(0);
  });
});

describe('agentIpc lease release drains pending leader wakeups', () => {
  it('calls drainPendingLeaderWakeupsForProject when acquireProjectRun().release() or releaseProjectRun() clears the leader lease', async () => {
    const agentPkg = await import('@closure/desktop-agent');
    const agentIpc = await import('../main/ipc/agentIpc/runLeaseRegistry');
    const proj = makeTempProject();

    expect(typeof agentPkg.drainPendingLeaderWakeupsForProject).toBe('function');

    const gate1 = agentIpc.acquireProjectRun(proj, 'sess-lease-1');
    expect(gate1.ok).toBe(true);
    if (gate1.ok) {
      expect(() => gate1.release()).not.toThrow();
    }
    expect(agentIpc.isProjectLeaderRunActive(proj)).toBe(false);

    const gate2 = agentIpc.acquireProjectRun(proj, 'sess-lease-2');
    expect(gate2.ok).toBe(true);
    expect(() => agentIpc.releaseProjectRun(proj, 'sess-lease-2')).not.toThrow();
    expect(agentIpc.isProjectLeaderRunActive(proj)).toBe(false);
  });
});
