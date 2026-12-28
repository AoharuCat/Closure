import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
const adapters: BetterSqliteAdapter[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (adapters.length) await adapters.pop()!.close();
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
      const store = createNativeChapterCheckpointStore({
        projectPath,
        now: () => (clock += 1000),
        qualify: (_t, _op, _c, parentSessionId) => ({
          bindingHash: 'bind-filter',
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          invocationKey: `chapter:${parentSessionId}`,
          cancelled: false,
        }),
      });
      const makeSnap = (
        parentSessionId: string,
        op: PiNativeOperationRef,
        extra: Record<string, unknown>,
      ) => ({
        runId: `run-${parentSessionId}`,
        projectPath,
        currentNodeId: 'draft-writer-agent',
        completedNodes: ['brief-compiler-node'],
        pendingNodes: ['draft-writer-agent'],
        artifacts: {
          native_chapter_operation: {
            source: 'chapter-chain',
            invocationKey: `chapter:${parentSessionId}`,
            attempt: 1,
            local: true,
            operation: op,
          },
          native_chain_execution: {
            version: 1,
            projectPath,
            parentSessionId,
            executionKey: `chapter:${parentSessionId}`,
            nodes: {},
            loops: {},
          },
          chapter_brief_input: { episodeId: 'ep-7', brief: { goal: 'test' } },
        },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
        ...extra,
      });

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
});
