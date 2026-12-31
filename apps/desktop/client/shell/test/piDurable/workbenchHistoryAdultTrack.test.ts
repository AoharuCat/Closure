// Issue #2 回归：原生 R18 项目的工作台历史归档必须携带真实项目作用域（写入 adult_only），
// 讨论材料读取按草稿所属会话轨道解析；全年龄 / 公开轨道继续 Fail-Closed 拒绝 adult_only。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// hostWorkflowSupport → modelGatewayIpc 会拉 electron/db 单例；本文件只验本地草稿作用域。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => {
      throw new Error('workbench-history fixture: unexpected model resolve');
    },
    handleGenerateText: async () => {
      throw new Error('workbench-history fixture: unexpected gateway call');
    },
    handleGenerateTextStream: async () => {
      throw new Error('workbench-history fixture: unexpected gateway call');
    },
  })),
);

import { WORKSPACE_DIRECTORY_NAME, type Json } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  BetterSqliteAdapter,
  type BetterSqliteTransactionContext,
} from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  archiveWorkbenchLegacyReview,
  migrateWorkbenchHistory,
} from '../../main/runtime/piDurable/workbenchHistory';
import { WorkbenchDraftStore } from '../../main/runtime/piDurable/workbenchDrafts';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { readWorkbenchDiscussionMaterials } from '../../main/runtime/piDurable/dialogueHost/workflow/sessionForkAndPlans';

type BookProfile = 'adult_native_r18' | 'dual_track_hybrid' | 'public_serialized';
type SessionScope = 'public' | 'adult';

const opened: BetterSqliteAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempProject(profile: BookProfile): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-workbench-r18-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
  );
  return dir;
}

function writeSessionMeta(dir: string, sessionId: string, trackScope: SessionScope): void {
  const sessions = path.join(dir, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    path.join(sessions, `${sessionId}.meta.json`),
    JSON.stringify({
      id: sessionId,
      title: sessionId,
      agentName: 'writer',
      projectPath: dir,
      status: 'idle',
      sessionRole: 'primary',
      trackScope,
    }),
  );
}

function openDb(): BetterSqliteAdapter {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync('CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)');
  });
  return db;
}

interface Owner {
  workId: string;
  sessionId: string;
  conversationId: string;
  projectPath: string;
}

const ownerOf = (projectPath: string, sessionId: string): Owner => ({
  workId: 'A',
  sessionId,
  conversationId: '1',
  projectPath,
});

const ratingScopeOf = (record: unknown): string | undefined =>
  (record as { ratingScope?: string }).ratingScope;

const draftCount = (tx: BetterSqliteTransactionContext): number | undefined =>
  tx.getSync<{ total: number }>('SELECT COUNT(*) AS total FROM closure_pi_workbench_drafts')?.total;

function insertPausedCheckpoint(db: BetterSqliteAdapter, dir: string, sessionId: string): void {
  const snapshot = {
    runId: 'r18-paused-run',
    projectPath: dir,
    status: 'paused',
    currentNodeId: 'review',
    artifacts: { draft: 'R18 限制级番外：床戏描写（未完成）' },
    completedNodes: [],
    pendingNodes: ['review'],
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
  const raw = JSON.stringify(snapshot, null, 2);
  db.transactionSync((tx) => {
    tx.runSync(
      'INSERT INTO closure_pi_chapter_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      dir,
      sessionId,
      snapshot.runId,
      1,
      canonicalJsonHash(snapshot as Json),
      raw,
      '{}',
      'historical-binding',
      'author',
      null,
      1,
    );
  });
}

function insertLegacyReview(db: BetterSqliteAdapter, entryId: number, data: Json): void {
  db.transactionSync((tx) => {
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      entryId,
      1,
      JSON.stringify({ kind: 'closure.workbench-legacy-review', data }),
    );
  });
}

describe('原生 R18 工作台历史归档（Issue #2）', () => {
  it('迁移 paused 写章检查点写入 adult_only 并推进归档游标，连续读取不重复生成草稿', () => {
    const dir = tempProject('adult_native_r18');
    const sessionId = 'native-r18-chapter';
    const db = openDb();
    insertPausedCheckpoint(db, dir, sessionId);
    const owner = ownerOf(dir, sessionId);
    db.transactionSync((tx) => {
      const first = migrateWorkbenchHistory(tx, owner, () => 1000);
      expect(first).toMatchObject({ processed: 1, archived: 1, complete: true, cursor: '0' });
      expect(first.checkpointCursor).toMatchObject({ runId: 'r18-paused-run', revision: 1 });
      const rows = tx.allSync<{ draft_id: string; record_json: string }>(
        "SELECT draft_id, record_json FROM closure_pi_workbench_drafts WHERE work_id='A' AND session_id=?",
        sessionId,
      );
      expect(rows).toHaveLength(1);
      const stored = JSON.parse(rows[0]!.record_json);
      expect(stored).toMatchObject({
        id: rows[0]!.draft_id,
        title: '写章检查点 · 第 1 轮',
        ratingScope: 'adult_only',
        status: 'unverified',
        excluded: true,
        deleted: false,
        checkpointRefs: [
          { projectPath: dir, parentSessionId: sessionId, runId: 'r18-paused-run', revision: 1 },
        ],
      });
      const saved = tx.getSync<{
        cursor: number;
        checkpoint_cursor_json: string | null;
        migration_version: number;
      }>(
        'SELECT cursor, checkpoint_cursor_json, migration_version FROM closure_pi_workbench_history WHERE work_id=? AND session_id=? AND conversation_id=?',
        'A',
        sessionId,
        '1',
      );
      expect(saved).toMatchObject({ cursor: 0, migration_version: 2 });
      expect(JSON.parse(saved!.checkpoint_cursor_json!)).toMatchObject({
        runId: 'r18-paused-run',
        revision: 1,
      });
      expect(migrateWorkbenchHistory(tx, owner, () => 2000)).toMatchObject({
        processed: 0,
        archived: 0,
        complete: true,
      });
      expect(draftCount(tx)).toBe(1);
      // 真实项目作用域回读：项目权威判定允许成人轨道，adult_only 归档草稿可见。
      const store = new WorkbenchDraftStore('A', () => 3000, dir);
      expect(
        store.read(tx, { sessionId, draftId: stored.id, version: stored.version }),
      ).toMatchObject({
        ratingScope: 'adult_only',
        excluded: true,
        title: stored.title,
      });
    });
  });

  it('原生 R18 项目归档旧审阅 draft 为 adult_only 且重复归档保持幂等', () => {
    const dir = tempProject('adult_native_r18');
    const sessionId = 'native-r18-legacy';
    const db = openDb();
    const data: Json = {
      producer: 'closure-chain:story-sync',
      content: { exact: 'R18 限制级旧审阅：床戏描写保留原文' },
    };
    insertLegacyReview(db, 1, data);
    const owner = ownerOf(dir, sessionId);
    db.transactionSync((tx) => {
      const ref = archiveWorkbenchLegacyReview(tx, owner, 1, data, () => 1000);
      expect(ref).toEqual({ sessionId, draftId: 'legacy-review:1', version: 1 });
      const rows = tx.allSync<{ record_json: string }>(
        "SELECT record_json FROM closure_pi_workbench_drafts WHERE work_id='A' AND session_id=?",
        sessionId,
      );
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.record_json)).toMatchObject({
        id: 'legacy-review:1',
        ratingScope: 'adult_only',
        status: 'unverified',
        excluded: true,
        body: JSON.stringify(data, null, 2),
        discussionRefs: [{ conversationId: '1', entryId: '1' }],
      });
      expect(archiveWorkbenchLegacyReview(tx, owner, 1, data, () => 2000)).toEqual(ref);
      expect(draftCount(tx)).toBe(1);
    });
  });

  it('dual_track_hybrid 成人会话重复归档旧审阅保持幂等且不抛冲突', () => {
    const dir = tempProject('dual_track_hybrid');
    const sessionId = 'hybrid-adult-legacy';
    writeSessionMeta(dir, sessionId, 'adult');
    const db = openDb();
    const data: Json = {
      producer: 'closure-chain:story-sync',
      content: { exact: 'R18 限制级旧审阅：双轨成人会话幂等归档' },
    };
    insertLegacyReview(db, 3, data);
    const owner = ownerOf(dir, sessionId);
    db.transactionSync((tx) => {
      const firstRef = archiveWorkbenchLegacyReview(tx, owner, 3, data, () => 1000);
      expect(firstRef).toEqual({ sessionId, draftId: 'legacy-review:3', version: 1 });
      const secondRef = archiveWorkbenchLegacyReview(tx, owner, 3, data, () => 2000);
      expect(secondRef).toEqual(firstRef);
      expect(draftCount(tx)).toBe(1);
    });
  });

  it.each([
    {
      label: 'public_serialized 项目',
      profile: 'public_serialized' as const,
      trackScope: undefined,
    },
    {
      label: 'dual_track_hybrid 项目公开会话',
      profile: 'dual_track_hybrid' as const,
      trackScope: 'public' as const,
    },
  ])('$label 仍拒绝 adult_only 检查点与旧审阅归档，保护不放松', ({ profile, trackScope }) => {
    const dir = tempProject(profile);
    const sessionId = `guard-${profile}`;
    if (trackScope) writeSessionMeta(dir, sessionId, trackScope);
    const owner = ownerOf(dir, sessionId);
    const legacyData: Json = {
      producer: 'closure-chain:story-sync',
      content: { exact: 'R18 限制级旧审阅：禁止落入公开轨道' },
    };

    const checkpointDb = openDb();
    insertPausedCheckpoint(checkpointDb, dir, sessionId);
    checkpointDb.transactionSync((tx) => {
      expect(() => migrateWorkbenchHistory(tx, owner, () => 1000)).toThrow(
        'workbench-draft-adult-write-denied',
      );
      expect(draftCount(tx)).toBe(0);
      expect(
        tx.getSync(
          'SELECT 1 AS present FROM closure_pi_workbench_history WHERE work_id=? AND session_id=?',
          'A',
          sessionId,
        ),
      ).toBeUndefined();
    });

    const legacyDb = openDb();
    insertLegacyReview(legacyDb, 2, legacyData);
    legacyDb.transactionSync((tx) => {
      expect(() => archiveWorkbenchLegacyReview(tx, owner, 2, legacyData, () => 1000)).toThrow(
        'workbench-draft-adult-write-denied',
      );
      expect(draftCount(tx)).toBe(0);
    });
  });
});

describe('工作台讨论材料读取的双轨作用域', () => {
  const adultDraft = {
    id: 'discussion-adult-material',
    title: 'R18 讨论材料：番外片段',
    body: 'R18 限制级番外：床戏描写片段',
    status: 'candidate' as const,
    discussionRefs: [],
    excluded: false,
    deleted: false,
  };

  it('adult_native_r18 项目会话读取 adult_only 草稿作为讨论材料', () => {
    const dir = tempProject('adult_native_r18');
    const sessionId = 'native-discussion-material';
    const db = openDb();
    db.transactionSync((tx) => {
      const store = new WorkbenchDraftStore('A', () => 1000, dir);
      const written = store.write(tx, sessionId, { expectedVersion: 0, draft: adultDraft });
      expect(ratingScopeOf(written)).toBe('adult_only');
      const ref = { sessionId, draftId: written.id, version: written.version };
      const materials = readWorkbenchDiscussionMaterials(
        tx,
        { projectPath: dir, workId: 'A', callerSessionId: sessionId, now: () => 2000 },
        [ref],
      );
      expect(materials).toEqual([
        {
          ref,
          title: adultDraft.title,
          body: adultDraft.body,
          sha256: nativeSourceHash({
            workId: 'A',
            ref,
            title: adultDraft.title,
            body: adultDraft.body,
          }),
        },
      ]);
    });
  });

  it('dual_track_hybrid 项目 adult 会话可读 adult_only 草稿，public 会话仍被拒绝', () => {
    const dir = tempProject('dual_track_hybrid');
    writeSessionMeta(dir, 'hybrid-adult-material', 'adult');
    writeSessionMeta(dir, 'hybrid-public-material', 'public');
    const db = openDb();
    db.transactionSync((tx) => {
      const store = new WorkbenchDraftStore('A', () => 1000, dir);
      const adult = store.write(tx, 'hybrid-adult-material', {
        expectedVersion: 0,
        draft: adultDraft,
      });
      expect(ratingScopeOf(adult)).toBe('adult_only');
      const adultRef = {
        sessionId: 'hybrid-adult-material',
        draftId: adult.id,
        version: adult.version,
      };
      expect(
        readWorkbenchDiscussionMaterials(
          tx,
          {
            projectPath: dir,
            workId: 'A',
            callerSessionId: 'hybrid-adult-material',
            now: () => 2000,
          },
          [adultRef],
        ),
      ).toMatchObject([{ ref: adultRef, title: adultDraft.title, body: adultDraft.body }]);

      // 公开会话传入成人会话的 draftRef 时必须按调用方轨道拒绝，防止跨轨泄露。
      expect(() =>
        readWorkbenchDiscussionMaterials(
          tx,
          {
            projectPath: dir,
            workId: 'A',
            callerSessionId: 'hybrid-public-material',
            now: () => 2000,
          },
          [adultRef],
        ),
      ).toThrow('workbench-discussion-draft-unavailable');

      // 公开会话即使行内带 adult_only，读取也必须被会话轨道拒绝。
      const publicDraft = store.write(
        tx,
        'hybrid-public-material',
        { expectedVersion: 0, draft: adultDraft },
        { allowAdult: true },
      );
      expect(ratingScopeOf(publicDraft)).toBe('adult_only');
      const publicRef = {
        sessionId: 'hybrid-public-material',
        draftId: publicDraft.id,
        version: publicDraft.version,
      };
      expect(() =>
        readWorkbenchDiscussionMaterials(
          tx,
          {
            projectPath: dir,
            workId: 'A',
            callerSessionId: 'hybrid-public-material',
            now: () => 2000,
          },
          [publicRef],
        ),
      ).toThrow('workbench-discussion-draft-unavailable');
    });
  });

  it('BUG-P1-37B: generates human-readable draft history titles without raw UUID, story-sync, or entry leakage', () => {
    const dir = tempProject('adult_native_r18');
    const sessionId = 'readable-titles-session';
    const db = openDb();
    const uuidRunId = '550e8400-e29b-41d4-a716-446655440000';
    const uuidRunWithEp = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const owner = ownerOf(dir, sessionId);
    db.transactionSync((tx) => {
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        11,
        1,
        JSON.stringify({
          model: [
            { role: 'toolResult', details: { type: 'field_patch', field: 'outline', data: {} } },
          ],
        }),
      );
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        12,
        1,
        JSON.stringify({
          kind: 'closure.workbench-legacy-review',
          data: { producer: 'closure-chain:story-sync', summary: 'sync candidate' },
        }),
      );
      const snapNoMeta = {
        runId: uuidRunId,
        projectPath: dir,
        status: 'paused',
        currentNodeId: 'review',
        artifacts: { draft: 'body' },
      };
      const snapWithEp = {
        runId: uuidRunWithEp,
        projectPath: dir,
        status: 'paused',
        episodeId: 'ch_008',
        currentNodeId: 'review',
        artifacts: { draft: 'chapter 8 body' },
      };
      for (const [rev, snap] of [
        [2, snapNoMeta],
        [3, snapWithEp],
      ] as const) {
        const raw = JSON.stringify(snap);
        tx.runSync(
          'INSERT INTO closure_pi_chapter_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          dir,
          sessionId,
          snap.runId,
          rev,
          canonicalJsonHash(snap as Json),
          raw,
          '{}',
          'b',
          'author',
          null,
          rev,
        );
      }
      migrateWorkbenchHistory(tx, owner, () => 1000);
      migrateWorkbenchHistory(tx, owner, () => 2000);
      const titles = tx
        .allSync<{ draft_id: string; record_json: string }>(
          'SELECT draft_id, record_json FROM closure_pi_workbench_drafts WHERE work_id=? AND session_id=?',
          'A',
          sessionId,
        )
        .map((r) => [r.draft_id, (JSON.parse(r.record_json) as { title: string }).title] as const);
      expect(titles).toEqual(
        expect.arrayContaining([
          ['legacy-approval:11', '修改建议 · #11'],
          ['legacy-review:12', '章节同步候选 · #12'],
        ]),
      );
      const checkpointTitles = titles
        .filter(([id]) => id.startsWith('legacy-checkpoint:'))
        .map(([, title]) => title);
      expect(checkpointTitles).toEqual(
        expect.arrayContaining(['写章检查点 · 第 2 轮', '第 8 章写章记录 · 第 3 轮']),
      );
      for (const [, title] of titles) {
        expect(title).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
        expect(title).not.toContain('story-sync');
        expect(title).not.toContain('entry ');
      }
    });
  });
});
