import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// 2026-10-22 read-context（backend macro Task4 design §4/§5）：relationRetrieval
// 有界工作量诊断的补测面——orphanEntryIds（reached 但 closure_entry JOIN 落空）、
// edgesWalked/visited 计数器精确值、失败路径 diagnostics.error（seedEligible 与
// truncated 已由 relationRetrieval.test.ts 覆盖，不重复）。mirror 其 harness。
// ─────────────────────────────────────────────────────────────────────────────

// Throwaway home so the real ~/.orison db is never touched.
const fixture = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));

// home 单源 = os.homedir()：与 electron getPath mock 同一 fixture.home——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => fixture.home };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { searchRelations } from '../main/db/relationRetrieval';

// better-sqlite3 ABI gate（mirror relationRetrieval.test.ts）。
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function seedEntry(projectId: string, entryId: string, name: string): void {
  getDb()
    .prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, visibility)
       VALUES (?, ?, 'character', 'setting_card', ?, '', 'known')`,
    )
    .run(entryId, projectId, name);
}

/** 直接写关系行（mirror relationRetrieval.test.ts seedSettingLinkRow 形态；source='graph'）。 */
function seedRelation(
  projectId: string,
  relationId: string,
  src: string,
  tgt: string,
  type = 'ally',
): void {
  getDb()
    .prepare(
      `INSERT INTO closure_relation (relation_id, project_id, src_entry_id, tgt_entry_id, relation_type, source)
       VALUES (?, ?, ?, ?, ?, 'graph')`,
    )
    .run(relationId, projectId, src, tgt, type);
}

describe.runIf(sqliteUsable)('relationRetrieval 有界诊断（2026-10-22 read-context）', () => {
  // 链图（p-cnt）：S→X1, S→X2, X1→Y1（双向邻接）。
  //   depth=2 BFS 计数（逐邻接扫描计）：
  //   depth1 [S]: adj[S]=[X1,X2] → +2；depth2 [X1,X2]: adj[X1]=[S(rev),Y1] → +2, adj[X2]=[S(rev)] → +1
  //   → edgesWalked=5, visited=4 (S,X1,X2,Y1), reached=[X1,X2,Y1]。
  const P_CNT = 'p-cnt';
  // 孤儿图（p-orph）：A→B + A→C，C 不在 closure_entry（悬挂关系边）。
  const P_ORPH = 'p-orph';

  beforeAll(() => {
    fixture.home = mkdtempSync(path.join(process.env.TEMP!, 'relation-bounds-retained-'));
    getDb(); // 建库
    seedEntry(P_CNT, 'S', 'Seed');
    seedEntry(P_CNT, 'X1', 'X-One');
    seedEntry(P_CNT, 'X2', 'X-Two');
    seedEntry(P_CNT, 'Y1', 'Y-One');
    seedRelation(P_CNT, 'r1', 'S', 'X1');
    seedRelation(P_CNT, 'r2', 'S', 'X2');
    seedRelation(P_CNT, 'r3', 'X1', 'Y1');

    seedEntry(P_ORPH, 'A', 'Alpha');
    seedEntry(P_ORPH, 'B', 'Bravo');
    seedRelation(P_ORPH, 'o1', 'A', 'B');
    seedRelation(P_ORPH, 'o2', 'A', 'C'); // C 无 closure_entry 行
  });

  afterAll(() => {
    closeDb();
    // Retain the fixture and its native database for the source-bound check receipt.
  });

  it('edgesWalked/visited 精确计数（图工作量以邻接扫描计，非结果条数）', () => {
    const { hits, diagnostics } = searchRelations(P_CNT, 'S', { depth: 2, budget: 10 });
    expect(diagnostics.seedEligible).toBe(true);
    expect(diagnostics.visited).toBe(4); // S + X1 + X2 + Y1
    expect(diagnostics.edgesWalked).toBe(5); // 2 (S) + 2 (X1 含 visited 命中的反向 S) + 1 (X2 反向 S)
    expect(diagnostics.truncated).toBe(false);
    expect(diagnostics.orphanEntryIds).toEqual([]);
    expect(hits.map((h) => h.entryId).sort()).toEqual(['X1', 'X2', 'Y1']);
  });

  it('depth 收窄同样有界：depth=1 → visited=3, edgesWalked=2, Y1 不可及', () => {
    const { hits, diagnostics } = searchRelations(P_CNT, 'S', { depth: 1, budget: 10 });
    expect(diagnostics.visited).toBe(3);
    expect(diagnostics.edgesWalked).toBe(2);
    expect(hits.map((h) => h.entryId).sort()).toEqual(['X1', 'X2']);
  });

  it('orphanEntryIds：reached 但 JOIN 落空的 entry 如实列出（≠ 无关系，≠ 静默丢弃）', () => {
    const { hits, diagnostics } = searchRelations(P_ORPH, 'A', { depth: 1, budget: 10 });
    expect(diagnostics.seedEligible).toBe(true);
    expect(hits.map((h) => h.entryId)).toEqual(['B']);
    expect(diagnostics.orphanEntryIds).toEqual(['C']);
    expect(diagnostics.visited).toBe(2); // Only admitted existing A/B; orphan C is diagnosed separately.
  });

  it('stops at the result cap before hydrating further eligible endpoints', () => {
    // A→B + A→C；budget=1 → reached=[B]，C 被截断丢弃（未 JOIN）→ 孤儿不计、truncated 如实。
    const { hits, diagnostics } = searchRelations(P_ORPH, 'A', { depth: 1, budget: 1 });
    expect(hits.map((h) => h.entryId)).toEqual(['B']);
    expect(diagnostics.truncated).toBe(true);
    expect(diagnostics.orphanEntryIds).toEqual([]);
  });

  it('checks qualification before result limits and never exposes foreign endpoint diagnostics', () => {
    seedEntry('foreign-project', 'FOREIGN-NODE', 'FOREIGN-SECRET');
    seedRelation('foreign-project', 'f1', 'A', 'FOREIGN-NODE');
    const result = searchRelations(P_ORPH, 'A', {
      depth: 1,
      budget: 1,
      eligibleEntryIds: new Set(['A', 'B']),
    });
    expect(result.hits.map((hit) => hit.entryId)).toEqual(['B']);
    expect(result.diagnostics.visited).toBe(2);
    expect(result.diagnostics.truncated).toBe(false);
    expect(result.diagnostics.orphanEntryIds).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('FOREIGN');
  });

  // 最后一个测试：DROP TABLE 破坏 schema 制造真 SQL 失败（本 db 随后即弃，afterAll 清理）。
  it('失败路径：SQL 抛错 → hits 空 + diagnostics.error（seedEligible 已观察为真仍如实带上）', () => {
    getDb().prepare('DROP TABLE closure_relation').run();
    const { hits, diagnostics } = searchRelations(P_CNT, 'S', { depth: 2, budget: 10 });
    expect(hits).toEqual([]);
    expect(diagnostics.error).toBeDefined();
    expect(diagnostics.error).toContain('no such table');
    // seed 资格检查发生在失败前——计数器如实携带已观察状态，不伪装成真空。
    expect(diagnostics.seedEligible).toBe(true);
  });
});
