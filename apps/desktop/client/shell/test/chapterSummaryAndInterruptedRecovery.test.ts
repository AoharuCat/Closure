import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME, type PiNativeOperationRef } from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { createNativeChapterCheckpointStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import type { ChapterSummaryRecord } from '../main/db/worldStateRepository';
import { formatChapterSummaryLine } from '../main/ipc/toolHandlers/chapterSummaryFormatHelper';
import { collectInterruptedEntriesForProject } from '../main/ipc/agentIpc/interruptedWorkCollect';
import {
  listInterruptedChapterChainEntriesDetached,
  readLatestChapterCheckpointProgressDetached,
} from '../main/runtime/piDurable/interruptedChapterChains';
import * as interruptedChainsMod from '../main/runtime/piDurable/interruptedChapterChains';

const tempDirs: string[] = [];
const tempLinks: string[] = [];
const adapters: BetterSqliteAdapter[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (adapters.length) await adapters.pop()!.close();
  while (tempLinks.length) {
    const link = tempLinks.pop()!;
    revokePath(link);
    try {
      unlinkSync(link);
    } catch {
      try {
        rmdirSync(link);
      } catch {
        // Already removed.
      }
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    revokePath(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempProject(prefix: string, projectYaml: Record<string, unknown>): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  allowPath(dir);
  writeFileSync(path.join(dir, 'project.yaml'), JSON.stringify(projectYaml), 'utf-8');
  return dir;
}

function makeCheckpointSnapshot(
  projectPath: string,
  sid: string,
  op: PiNativeOperationRef,
  epId: string,
  extra: Record<string, unknown>,
) {
  return {
    runId: `run-${sid}`,
    projectPath,
    currentNodeId: 'draft-writer-agent',
    completedNodes: ['brief-compiler-node'],
    pendingNodes: ['draft-writer-agent'],
    artifacts: {
      native_chapter_operation: {
        source: 'chapter-chain',
        invocationKey: `chapter:${sid}`,
        attempt: 1,
        local: true,
        operation: op,
      },
      native_chain_execution: {
        version: 1,
        projectPath,
        parentSessionId: sid,
        executionKey: `chapter:${sid}`,
        nodes: {},
        loops: {},
      },
      chapter_brief_input: { episodeId: epId, brief: { goal: epId } },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    ...extra,
  };
}

function createTestCheckpointStore(projectPath: string, now: () => number) {
  return createNativeChapterCheckpointStore({
    projectPath,
    now,
    qualify: (_t, _op, _c, parentSessionId) => ({
      bindingHash: 'bind-test',
      actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
      invocationKey: `chapter:${parentSessionId}`,
      cancelled: false,
    }),
  });
}

describe('BUG-P1-26c: formatChapterSummaryLine structured fallback when synopsis is empty', () => {
  const baseRecord = (
    overrides?: Partial<ChapterSummaryRecord['summary']>,
  ): ChapterSummaryRecord => ({
    episodeId: 'ep-07',
    episodeIndex: 7,
    storyTimeEnd: 70,
    tokenEstimate: 420,
    truncated: false,
    patchRowidHigh: 99,
    updatedAt: '2026-12-28T00:00:00Z',
    summary: {
      episodeId: 'ep-07',
      episodeIndex: 7,
      storyTimeStart: 61,
      storyTimeEnd: 70,
      characterEndStates: [],
      oracleDormant: [],
      relationshipChanges: [],
      foreshadowChanges: [],
      newEntities: [],
      openPromises: [],
      nextChapterPayoffs: [],
      truncated: false,
      ...overrides,
    },
  });

  it('preserves explicit synopsis unchanged when present', () => {
    const line = formatChapterSummaryLine(
      baseRecord({
        synopsis: '米拉潜入塔楼夺取密信。',
        characterEndStates: [
          { subjectId: 'char-mila', name: '米拉', type: 'character', state: { location: '钟楼' } },
        ],
      }),
    );
    expect(line).toContain('\n  摘要：米拉潜入塔楼夺取密信。');
    expect(line).not.toContain('角色终态：');
  });

  it('synthesizes compact structured bullets when synopsis is empty and strips internal keys', () => {
    const rec = baseRecord({
      synopsis: '   ',
      characterEndStates: [
        {
          subjectId: 'character:mila-koval',
          name: '米拉',
          type: 'character',
          state: { location: '电报站', injury: '左肩擦伤', __epistemicTiers: 'internal-secret' },
        },
      ],
      relationshipChanges: [
        {
          subjectId: 'character:mila-koval',
          path: '/trust/ivan',
          summary: '米拉对伊万产生戒心',
          storyTime: 68,
        },
      ],
      foreshadowChanges: [
        {
          promiseId: 'p-1',
          title: '密码本缺页',
          stageChange: { from: 'planted', to: 'echoed' },
          beatKind: 'advance',
          sceneRef: 'sc-7-2',
        },
      ],
      nextChapterPayoffs: [{ promiseId: 'p-2', title: '站台接头暗号', note: '黎明前核对' }],
    });
    (rec.summary as unknown as Record<string, unknown>).chapterHook = '警笛在巷口突然响起';
    const line = formatChapterSummaryLine(rec);
    expect(line).toContain('章末钩子：警笛在巷口突然响起');
    expect(line).toContain('角色终态：米拉(location=电报站, injury=左肩擦伤)');
    expect(line).not.toContain('__epistemicTiers');
    expect(line).toContain('关系变化：米拉对伊万产生戒心');
    expect(line).toContain('伏笔变化：密码本缺页(planted→echoed/advance)');
    expect(line).toContain('下章回收：站台接头暗号（黎明前核对）');
  });

  it('stays strictly bounded on huge structured payloads and never fabricates text when completely empty', () => {
    const emptyLine = formatChapterSummaryLine(baseRecord());
    expect(emptyLine.split('\n')).toHaveLength(1);

    const hugeLine = formatChapterSummaryLine(
      baseRecord({
        characterEndStates: Array.from({ length: 10 }, (_, i) => ({
          subjectId: `char-${i}`,
          name: `角色${i}`,
          type: 'character',
          state: { status: '甲'.repeat(180), note: '乙'.repeat(180) },
        })),
        relationshipChanges: Array.from({ length: 10 }, (_, i) => ({
          subjectId: `char-${i}`,
          path: `/rel/${i}`,
          summary: '丙'.repeat(160),
          storyTime: 70,
        })),
      }),
    );
    expect(hugeLine.length).toBeLessThan(1200);
  });
});

describe('BUG-P1-27c & BUG-P2-23d: terminal crash filtering, completed-chapter leak prevention & per-chapter dedup', () => {
  it('filters terminal crash snapshots in detached SQLite scan and reports resumable=false while keeping genuine resumable rows', async () => {
    const projectPath = createTempProject('interrupted-filter-', {
      meta: { id: 'proj-filter', theme: 'Filter' },
      episode_outlines: [
        { id: 'ep-7', index: 7, title: '第七章' },
        { id: 'ep-8', index: 8, title: '第八章' },
      ],
      novel: {
        chapters: [
          { id: 'ch-007', sort_order: 6, title: '第七章' },
          { id: 'ch-008', sort_order: 7, title: '第八章' },
        ],
      },
    });
    const runtimeDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const adapter = BetterSqliteAdapter.open(path.join(runtimeDir, 'pi-durable.sqlite'));
    adapters.push(adapter);

    let clock = 10_000;
    adapter.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 1000);
      const seedOp = (sessionId: string, convId: string): PiNativeOperationRef => {
        const op: PiNativeOperationRef = {
          projectPath,
          sessionId,
          originalRequestId: `req-${sessionId}`,
        };
        tx.runSync(
          `INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms)
           VALUES (?, 'session', ?, ?, 10000)`,
          projectPath,
          sessionId,
          convId,
        );
        tx.runSync(
          `INSERT INTO closure_pi_authority
             (scope, scope_id, actor, project_path, input_revision, cancel_generation, cancelled,
              policy_ceiling, permissions_json, revisions_json, basis_epoch, updated_at_ms)
           VALUES ('conversation', ?, ?, ?, 1, 0, 0, 'allow', '{}', '{}', 1, 10000)`,
          convId,
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
          projectPath,
        );
        tx.runSync(
          `INSERT INTO closure_pi_bindings (conversation_id, request_id, payload_hash, binding_json, created_at_ms)
           VALUES (?, ?, 'hash', '{}', 10000)`,
          convId,
          op.originalRequestId,
        );
        return op;
      };
      const store = createTestCheckpointStore(projectPath, () => (clock += 1000));
      const makeSnap = (
        parentSessionId: string,
        op: PiNativeOperationRef,
        extra: Record<string, unknown>,
      ) => makeCheckpointSnapshot(projectPath, parentSessionId, op, 'ep-7', extra);

      // 1. Terminal crash snapshot (Run 15B style native-research-writer-original-mismatch) -> EXCLUDED
      const opCrash = seedOp('op-2728508e', 'conv-crash');
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-crash-2728508e',
        operation: opCrash,
        snapshot: makeSnap('sess-crash-2728508e', opCrash, {
          status: 'error',
          resumable: true,
          errors: ['node "draft-writer-agent" error: native-research-writer-original-mismatch'],
        }),
      });

      // 2. Non-resumable error snapshot -> EXCLUDED and progress reports resumable=false
      const opNonResumable = seedOp('op-nonresumable', 'conv-nonresumable');
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-nonresumable',
        operation: opNonResumable,
        snapshot: makeSnap('sess-nonresumable', opNonResumable, {
          status: 'error',
          resumable: false,
          errors: ['fatal crash'],
        }),
      });

      // 3. Genuine resumable interrupted snapshot -> INCLUDED
      const opResumable = seedOp('op-resumable', 'conv-resumable');
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-resumable',
        operation: opResumable,
        snapshot: makeSnap('sess-resumable', opResumable, {
          status: 'running',
          resumable: true,
        }),
      });
    });
    await adapter.close();

    const entries = listInterruptedChapterChainEntriesDetached({ projectPath });
    expect(entries.map((e) => e.item.sessionId)).toEqual(['sess-resumable']);

    const crashProgress = readLatestChapterCheckpointProgressDetached({
      projectPath,
      sessionId: 'sess-crash-2728508e',
    });
    expect(crashProgress?.resumable).toBe(false);
  });

  it('prevents completed-chapter sessions from leaking as dialogue-turn and deduplicates same chapterId keeping newest only', async () => {
    const projectPath = createTempProject('interrupted-collect-', {
      meta: { id: 'proj-collect' },
      novel: {
        chapters: [
          { id: 'ch-006', status: 'final', sections: [{ content_file: 'chapters/ch-006.md' }] },
          { id: 'ch-007', status: 'draft', sections: [{ content_file: 'chapters/ch-007.md' }] },
        ],
      },
    });
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectPath, 'chapters', 'ch-006.md'), '# 第六章\n\n已完成。', 'utf-8');

    vi.spyOn(interruptedChainsMod, 'listInterruptedChapterChainEntriesDetached').mockReturnValue([
      {
        runId: 'run-ch6-done',
        item: {
          kind: 'chapter-chain',
          id: 'sess-ch6-done',
          projectPath,
          sessionId: 'sess-ch6-done',
          title: '写章流水线 · 第六章',
          status: 'interrupted',
          updatedAt: 1000,
          chapterId: 'ch-006',
          resumable: true,
        },
      },
      {
        runId: 'run-ch7-old',
        item: {
          kind: 'chapter-chain',
          id: 'sess-491576e6',
          projectPath,
          sessionId: 'sess-491576e6',
          title: '写章流水线 · 第七章（旧）',
          status: 'interrupted',
          updatedAt: 2000,
          chapterId: 'ch-007',
          resumable: true,
        },
      },
      {
        runId: 'run-ch7-new',
        item: {
          kind: 'chapter-chain',
          id: 'sess-ch7-latest',
          projectPath,
          sessionId: 'sess-ch7-latest',
          title: '写章流水线 · 第七章（新）',
          status: 'interrupted',
          updatedAt: 5000,
          chapterId: 'ch-007',
          resumable: true,
        },
      },
    ]);

    const mkSession = (id: string, updatedAt: number) => ({
      id,
      projectPath,
      title: `Session ${id}`,
      status: 'interrupted',
      updatedAt,
      messageCount: 2,
    });
    const fakeRuntime = {
      listSessions: () => ({
        sessions: [
          mkSession('sess-ch6-done', 1000),
          mkSession('sess-491576e6', 2000),
          mkSession('sess-ch7-latest', 5000),
          mkSession('sess-pure-dialogue', 4000),
        ],
      }),
      getSession: () => undefined,
    };

    const entries = await collectInterruptedEntriesForProject(fakeRuntime as never, projectPath);
    const summary = entries.map((e) => ({
      kind: e.item.kind,
      sessionId: e.item.sessionId,
      chapterId: e.item.chapterId,
    }));
    expect(summary).toEqual([
      { kind: 'chapter-chain', sessionId: 'sess-ch7-latest', chapterId: 'ch-007' },
      { kind: 'dialogue-turn', sessionId: 'sess-pure-dialogue', chapterId: undefined },
    ]);
  });

  it('filters stale old-chapter dialogue-turn sessions while keeping old-chapter rework, multi-round new interrupts, and matching junction paths', async () => {
    const projectPath = createTempProject('interrupted-stale-chat-', {
      meta: { id: 'proj-stale-chat', theme: 'StaleChat' },
      episode_outlines: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
        id: `ep-${n}`,
        index: n,
        title: `第${n}章`,
      })),
      novel: {
        chapters: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
          id: `ch-00${n}`,
          sort_order: n - 1,
          title: `第${n}章`,
          status: 'draft',
          sections: [{ content_file: `chapters/ch-00${n}.md` }],
        })),
      },
    });
    const nowMs = Date.now();
    const oldTimeSec = (nowMs - 600_000) / 1000;
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    for (const n of [1, 2, 3, 4, 5]) {
      const p = path.join(projectPath, 'chapters', `ch-00${n}.md`);
      writeFileSync(p, `# 第${n}章\n\n旧正文。`, 'utf-8');
      utimesSync(p, oldTimeSec, oldTimeSec);
    }
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch-006.md'),
      '# 第六章\n\n第六章正文。',
      'utf-8',
    );
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch-007.md'),
      '# 第七章\n\n第七章已落盘正文。',
      'utf-8',
    );

    // Create a Windows junction (or directory symlink on POSIX) pointing to projectPath.
    const linkParent = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'interrupted-junc-')));
    tempDirs.push(linkParent);
    const junctionPath = path.join(linkParent, 'proj-link');
    symlinkSync(projectPath, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
    tempLinks.push(junctionPath);
    allowPath(junctionPath);

    const runtimeDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const adapter = BetterSqliteAdapter.open(path.join(runtimeDir, 'pi-durable.sqlite'));
    adapters.push(adapter);

    const round1TerminalAt = nowMs - 120_000;
    adapter.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 1000);
      const store = createTestCheckpointStore(projectPath, () => round1TerminalAt);
      const seedSnap = (sid: string, ep: string, status: 'paused' | 'completed') => {
        const op: PiNativeOperationRef = {
          projectPath,
          sessionId: sid,
          originalRequestId: `req-${sid}`,
        };
        store.persist(tx, {
          projectPath,
          parentSessionId: sid,
          operation: op,
          snapshot: makeCheckpointSnapshot(projectPath, sid, op, ep, {
            status,
            pendingNodes: status === 'completed' ? [] : ['draft-writer-agent'],
          }),
        });
      };
      seedSnap('sess-491576e6', 'ep-7', 'paused');
      seedSnap('sess-multi-round', 'ep-1', 'completed');
      seedSnap('sess-terminal-recent', 'ep-2', 'completed');

      // Cancelled session stored via junction path in SQLite -> still matched via physical realpath.
      tx.runSync(
        `INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms)
         VALUES (?, 'session', 'sess-cancelled-junc', 'conv-cancelled', 10000)`,
        junctionPath,
      );
      tx.runSync(
        `INSERT INTO closure_pi_authority
           (scope, scope_id, actor, project_path, input_revision, cancel_generation, cancelled,
            policy_ceiling, permissions_json, revisions_json, basis_epoch, updated_at_ms)
         VALUES ('conversation', 'conv-cancelled', ?, ?, 1, 1, 1, 'allow', '{}', '{}', 1, 10000)`,
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
        junctionPath,
      );
    });
    await adapter.close();

    vi.spyOn(interruptedChainsMod, 'listInterruptedChapterChainEntriesDetached').mockReturnValue(
      [],
    );

    const fakeRuntime = {
      listSessions: () => ({
        sessions: [
          // Stale: old session linked to ep-7 before ch-007.md was written -> FILTERED
          {
            id: 'sess-491576e6',
            projectPath,
            title: '完成第 6 章',
            status: 'interrupted',
            updatedAt: nowMs - 600_000,
            messageCount: 8,
          },
          // Stale: pure dialogue referencing 第 6 章 before ch-006.md was written -> FILTERED
          {
            id: 'sess-old-ch6-chat',
            projectPath,
            title: '完成第 6 章润色',
            status: 'interrupted',
            updatedAt: nowMs - 500_000,
            messageCount: 4,
          },
          // Stale: cancelled session stored under junction path -> FILTERED
          {
            id: 'sess-cancelled-junc',
            projectPath,
            title: '已取消的对话',
            status: 'interrupted',
            updatedAt: nowMs - 10_000,
            messageCount: 2,
          },
          // Stale: terminal chapter pointer within 5s grace window -> FILTERED
          {
            id: 'sess-terminal-recent',
            projectPath,
            title: '写完第二章',
            status: 'interrupted',
            updatedAt: round1TerminalAt + 2_000,
            messageCount: 5,
          },
          // Kept: reworking 第 3 章 after chapters 1-5 already exist (mtime < updatedAt) -> KEPT
          {
            id: 'sess-rework-ch3',
            projectPath,
            title: '修改第 3 章开场',
            status: 'interrupted',
            updatedAt: nowMs + 10_000,
            messageCount: 3,
          },
          // Kept: multi-round session interrupted in Round 2 well after Round 1 terminal pointer -> KEPT
          {
            id: 'sess-multi-round',
            projectPath,
            title: '继续讨论后续主线',
            status: 'interrupted',
            updatedAt: nowMs + 20_000,
            messageCount: 10,
          },
          // Kept: unwritten 第 8 章 -> KEPT
          {
            id: 'sess-fresh-ch8-chat',
            projectPath,
            title: '构思第 8 章伏笔',
            status: 'interrupted',
            updatedAt: nowMs + 60_000,
            messageCount: 3,
          },
        ],
      }),
      getSession: () => undefined,
    };

    const entries = await collectInterruptedEntriesForProject(fakeRuntime as never, projectPath);
    expect(entries.map((e) => e.item.sessionId)).toEqual([
      'sess-fresh-ch8-chat',
      'sess-multi-round',
      'sess-rework-ch3',
    ]);
  });
});
