import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('../main/db/projectRepository', () => ({
  getProject: () => null,
  listProjects: () => [],
}));

import { openManagedSqliteDatabase } from '../main/db';
import {
  allowPath,
  allowWritableProjectRoot,
  revokePath,
  revokeWritableProjectRoot,
} from '../main/core/pathGuard';
import { sessionHistoryReadHandler } from '../main/ipc/toolHandlers/sessionRecallHandlers';
import {
  CLOSURE_LCM_SCHEMA_VERSION,
  applyClosureLcmSchema,
  searchLcmArchive,
  selfHealProjectLcmIndex,
} from '../main/runtime/lcm';
import { setDeepInquiryModelDriverForTests } from '../main/runtime/deepInquiry/modelDriver';
import { docList } from '../main/runtime/deepInquiry/pageIndexTools';
import {
  compareReadingTurns,
  forkReadingTurn,
  getReadingDagGraph,
  presupposePremises,
  projectActiveReadingGraphSnapshot,
  rereadWithLens,
  startDeepReadingSession,
} from '../main/runtime/deepInquiry/readingEngine';
import {
  DeepInquirySqliteStore,
  closeAllDeepInquiryStores,
  resolveInquiryDbPath,
} from '../main/runtime/deepInquiry/sqliteStore';

function writeSessionJsonl(
  projectDir: string,
  sessionId: string,
  title: string,
  messages: Array<Record<string, unknown>>,
  opts?: { sessionRole?: 'primary' | 'child' | 'fork'; agentName?: string },
): string {
  const dir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  writeFileSync(
    path.join(dir, `${sessionId}.meta.json`),
    JSON.stringify({
      id: sessionId,
      title,
      agentName: opts?.agentName ?? 'leader',
      projectPath: projectDir,
      status: 'idle',
      sessionRole: opts?.sessionRole ?? 'primary',
      children: [],
      createdAt: now - 60_000,
      updatedAt: now,
    }),
    'utf8',
  );
  const jsonlPath = path.join(dir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, messages.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
  return jsonlPath;
}

describe('Wave 18C — LCM v2 Provenance + Auto Incremental Self-Healing + SessionRecall FTS5', () => {
  const roots: string[] = [];
  let projectDir = '';
  let sandboxDir = '';

  beforeEach(() => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'closure-w18c-lcm-'));
    roots.push(base);
    allowWritableProjectRoot(base);
    allowPath(base);
    projectDir = path.join(base, 'novel-main');
    sandboxDir = path.join(base, '00000');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(sandboxDir, { recursive: true });
  });

  afterEach(() => {
    setDeepInquiryModelDriverForTests(null);
    closeAllDeepInquiryStores();
  });

  afterAll(() => {
    closeAllDeepInquiryStores();
    for (const r of roots) {
      revokeWritableProjectRoot(r);
      revokePath(r);
      try {
        rmSync(r, { recursive: true, force: true });
      } catch {
        // ignore Windows temp cleanup race
      }
    }
  });

  it('indexes uncompressed messages + toolCalls with source/agentRole provenance, incrementally self-heals JSONL deltas & missing FTS5 rows, and serves sessionRecall via FTS5', async () => {
    const now = Date.now();
    const jsonlPath = writeSessionJsonl(projectDir, 'sess-alpha', '星轨密室推演', [
      {
        id: 'm1',
        role: 'user',
        content: '我们在星轨钟楼密室里藏入了一枚琥珀星盘。',
        source: 'leader@node-root',
        agentRole: 'leader',
        createdAt: now - 5_000,
      },
      {
        id: 'm2',
        role: 'assistant',
        content: '已确认琥珀星盘与海潮机关的因果暗线。',
        source: 'historian@card-01',
        agentRole: 'sister',
        toolCalls: [{ id: 'tc-1', name: 'inspect_world', arguments: { target: '琥珀星盘' } }],
        createdAt: now - 4_000,
      },
    ]);

    // Bootstrap LCM DB via explicit self-heal on non-sandbox project
    const heal1 = selfHealProjectLcmIndex(projectDir, { createIfMissing: true, nowMs: now });
    expect(heal1.skippedReason).toBeUndefined();
    expect(heal1.sessionsHealed).toBe(1);
    expect(heal1.messagesIndexed).toBe(2);
    expect(heal1.toolCallsIndexed).toBe(1);

    // Second run with unchanged JSONL is an idempotent no-op
    const healNoop = selfHealProjectLcmIndex(projectDir, { nowMs: now + 100 });
    expect(healNoop.sessionsHealed).toBe(0);
    expect(healNoop.messagesIndexed).toBe(0);

    // Verify schema version === 2 and FTS5 populated, then intentionally delete FTS5 rows to test auto repair!
    const dbPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const db = openManagedSqliteDatabase(dbPath);
    try {
      const ver = db
        .prepare('SELECT version FROM closure_lcm_schema WHERE singleton = 1')
        .get() as { version: number };
      expect(ver.version).toBe(CLOSURE_LCM_SCHEMA_VERSION);
      expect(ver.version).toBe(2);
      // Simulate corrupted / missing FTS5 rows
      db.prepare('DELETE FROM closure_lcm_retrieval_fts').run();
      const ftsEmpty = db
        .prepare('SELECT COUNT(*) AS cnt FROM closure_lcm_retrieval_fts')
        .get() as { cnt: number };
      expect(ftsEmpty.cnt).toBe(0);
    } finally {
      db.close();
    }

    // Append a new uncompressed turn to JSONL (cursor behind!)
    writeFileSync(
      jsonlPath,
      [
        JSON.stringify({
          id: 'm1',
          role: 'user',
          content: '我们在星轨钟楼密室里藏入了一枚琥珀星盘。',
          source: 'leader@node-root',
          agentRole: 'leader',
          createdAt: now - 5_000,
        }),
        JSON.stringify({
          id: 'm2',
          role: 'assistant',
          content: '已确认琥珀星盘与海潮机关的因果暗线。',
          source: 'historian@card-01',
          agentRole: 'sister',
          toolCalls: [{ id: 'tc-1', name: 'inspect_world', arguments: { target: '琥珀星盘' } }],
          createdAt: now - 4_000,
        }),
        JSON.stringify({
          id: 'm3',
          role: 'assistant',
          content: '新增增量线索：银雾船长持有第二把潮汐青铜匙。',
          source: 'plot-architect@card-02',
          agentRole: 'sister',
          createdAt: now - 1_000,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 1. Before write-lifecycle self-heal runs, sessionHistoryReadHandler stays 100% pure read-only
    //    (FTS5 remains untouched at 0 rows), yet STILL recalls newly appended turns via read-only JSONL supplement!
    const preHealRecall = await sessionHistoryReadHandler({
      params: { query: '潮汐青铜匙' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(preHealRecall.metadata?.ok).toBe(true);
    expect(preHealRecall.output).toContain('潮汐青铜匙');

    const roCheck = openManagedSqliteDatabase(dbPath, { readonly: true });
    try {
      const stillEmpty = roCheck
        .prepare('SELECT COUNT(*) AS cnt FROM closure_lcm_retrieval_fts')
        .get() as { cnt: number };
      expect(stillEmpty.cnt).toBe(0);
    } finally {
      roCheck.close();
    }

    // 2. Write-lifecycle selfHealProjectLcmIndex repairs missing FTS5 rows & ingests incremental JSONL delta
    const heal2 = selfHealProjectLcmIndex(projectDir, { nowMs: now + 200 });
    expect(heal2.ftsRepair.repaired).toBe(true);
    expect(heal2.ftsRepair.missingRestored).toBeGreaterThanOrEqual(3);
    expect(heal2.messagesIndexed).toBe(1);

    // 3. Pure read-only sessionHistoryReadHandler now hits repaired FTS5 with full provenance!
    const recallRes = await sessionHistoryReadHandler({
      params: { query: '潮汐青铜匙' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(recallRes.metadata?.ok).toBe(true);
    expect(recallRes.metadata?.searchBackend).toBe('lcm-fts5');
    expect(recallRes.output).toContain('plot-architect@card-02');
    expect(recallRes.output).toContain('角色: sister');

    // Also verify repaired FTS5 returns earlier message + toolCall provenance!
    const earlierRes = await sessionHistoryReadHandler({
      params: { query: '琥珀星盘' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(earlierRes.metadata?.ok).toBe(true);
    expect(earlierRes.metadata?.searchBackend).toBe('lcm-fts5');
    expect(earlierRes.output).toContain('leader@node-root');
    expect(earlierRes.output).toContain('inspect_world');
  });

  it('[P1-1] handles >600-char chunked recall, mixed short+long exact filtering, .jsonl.deleted purge, malformed tail cursor freeze, and transitive summary revocation suppression', async () => {
    const now = Date.now();
    const longTailMsg = `${'星海航线常规记录。'.repeat(120)} 末尾绝密暗号：玄铁灯塔四号阀。`;
    const jsonlPath = writeSessionJsonl(projectDir, 'sess-p11', '长文本与边界测试', [
      {
        id: 'lm1',
        role: 'user',
        content: longTailMsg,
        source: 'leader@long',
        agentRole: 'leader',
        createdAt: now - 5_000,
      },
      {
        id: 'lm2',
        role: 'assistant',
        content: '这里只有琥珀星盘，没有方位字。',
        source: 'sister@no-dir',
        agentRole: 'sister',
        createdAt: now - 4_000,
      },
      {
        id: 'lm3',
        role: 'assistant',
        content: '北侧塔楼藏着琥珀星盘。',
        source: 'sister@north',
        agentRole: 'sister',
        createdAt: now - 3_000,
      },
    ]);
    // Also write a doomed session that will later be deleted
    writeSessionJsonl(projectDir, 'sess-doomed', '待删会话', [
      { id: 'dm1', role: 'user', content: '将被墓碑彻底清理的旧讨论线索', createdAt: now - 2_000 },
    ]);

    const h1 = selfHealProjectLcmIndex(projectDir, { createIfMissing: true, nowMs: now });
    expect(h1.messagesIndexed).toBe(4);

    // 1. Long message (>1000 chars) tail keyword recalled via chunked FTS5!
    const tailRes = await sessionHistoryReadHandler({
      params: { query: '玄铁灯塔四号阀' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(tailRes.metadata?.ok).toBe(true);
    expect(tailRes.metadata?.searchBackend).toBe('lcm-fts5');
    expect(tailRes.output).toContain('玄铁灯塔四号阀');
    expect(tailRes.output).toContain('leader@long');

    // 2. Mixed short+long query "北 琥珀星盘" must NOT false-positive on lm2 (missing "北")!
    const dbPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const db = openManagedSqliteDatabase(dbPath);
    try {
      const tx = {
        exec: async (sql: string) => {
          db.exec(sql);
        },
        run: async (sql: string, ...p: unknown[]) => {
          db.prepare(sql).run(...p);
        },
        runCounted: async (sql: string, ...p: unknown[]) => db.prepare(sql).run(...p).changes,
        get: async <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).get(...p) as T | undefined,
        all: async <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).all(...p) as T[],
        execSync: (sql: string) => {
          db.exec(sql);
        },
        runSync: (sql: string, ...p: unknown[]) => {
          const r = db.prepare(sql).run(...p);
          return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
        },
        getSync: <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).get(...p) as T | undefined,
        allSync: <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).all(...p) as T[],
      };
      const mixed = searchLcmArchive(tx, {
        projectPath: path.resolve(projectDir),
        query: '北 琥珀星盘',
        scopes: ['conversation-archive'],
      });
      expect(mixed.results).toHaveLength(1);
      expect(mixed.results[0]?.source).toBe('sister@north');

      // 3. Transitive summary revocation suppression in sessionRecallHandlers
      db.prepare(
        `INSERT INTO closure_lcm_summary_nodes
         (summary_entry_id, conversation_id, first_kept, reason, depth, source_entry_ids_json, part_coverage_json, summary_sha256, algorithm_id, committed_at_ms, indexed_at_ms)
         VALUES ('sum-99', 'sess-p11', 'e-10', 'manual', 0, '["src-revoked"]', '[]', 'sha', 'alg', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO closure_lcm_summary_edges (child_entry_id, parent_entry_id, ordinal, parent_kind)
         VALUES ('sum-99', 'src-revoked', 0, 'entry')`,
      ).run();
      db.prepare(
        `INSERT INTO closure_lcm_retrieval_items
         (item_id, project_path, conversation_id, scope, source_kind, entry_id, role, fact_status, text_sha256, text_excerpt, token_estimate, indexed_at_ms, source, agent_role)
         VALUES ('sum-item-99', ?, 'sess-p11', 'conversation-archive', 'summary', 'sum-99', 'summary', 'unclassified', 'h', '应被传递压制的绝密摘要关键词雾钟', 20, ?, 'session:sess-p11', 'summary')`,
      ).run(path.resolve(projectDir), now);
      db.prepare('INSERT INTO closure_lcm_retrieval_fts (text_excerpt, item_id) VALUES (?, ?)').run(
        '应被传递压制的绝密摘要关键词雾钟',
        'sum-item-99',
      );
      db.prepare(
        `INSERT INTO closure_lcm_revocations (scope, target_ref, reason, actor, revoked_at_ms)
         VALUES ('entry', 'sess-p11:src-revoked', 'test', 'verifier', ?)`,
      ).run(now);
    } finally {
      db.close();
    }

    const revokedSummaryRecall = await sessionHistoryReadHandler({
      params: { query: '雾钟' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(revokedSummaryRecall.output).not.toContain('应被传递压制的绝密摘要关键词雾钟');

    // 4. `.jsonl.deleted` purges stale indexed items on self-heal
    writeFileSync(
      path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'sessions', 'sess-doomed.jsonl.deleted'),
      JSON.stringify({ deletedAt: now }),
      'utf8',
    );
    const hPurge = selfHealProjectLcmIndex(projectDir, { nowMs: now + 300 });
    expect(hPurge.deletedSessionsPurged).toBe(1);

    // 5. Trailing half-written/corrupt JSONL line does NOT advance cursor; completing it later heals cleanly
    const existingRaw = [
      JSON.stringify({
        id: 'lm1',
        role: 'user',
        content: longTailMsg,
        source: 'leader@long',
        agentRole: 'leader',
        createdAt: now - 5_000,
      }),
      JSON.stringify({
        id: 'lm2',
        role: 'assistant',
        content: '这里只有琥珀星盘，没有方位字。',
        source: 'sister@no-dir',
        agentRole: 'sister',
        createdAt: now - 4_000,
      }),
      JSON.stringify({
        id: 'lm3',
        role: 'assistant',
        content: '北侧塔楼藏着琥珀星盘。',
        source: 'sister@north',
        agentRole: 'sister',
        createdAt: now - 3_000,
      }),
    ];
    writeFileSync(
      jsonlPath,
      `${existingRaw.join('\n')}\n{"id":"lm4","role":"user","content":"半截未落盘`,
      'utf8',
    );
    const hCorrupt = selfHealProjectLcmIndex(projectDir, { nowMs: now + 400 });
    expect(hCorrupt.messagesIndexed).toBe(0);

    // Now complete line 4 cleanly -> self-heal MUST pick it up (cursor was held at lineCount=3)!
    writeFileSync(
      jsonlPath,
      `${[
        ...existingRaw,
        JSON.stringify({
          id: 'lm4',
          role: 'user',
          content: '补全落盘后的银月祭坛密文',
          source: 'leader@tail-fixed',
          agentRole: 'leader',
          createdAt: now,
        }),
      ].join('\n')}\n`,
      'utf8',
    );
    const hFixed = selfHealProjectLcmIndex(projectDir, { nowMs: now + 500 });
    expect(hFixed.messagesIndexed).toBe(1);

    const fixedRes = await sessionHistoryReadHandler({
      params: { query: '银月祭坛密文' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(fixedRes.output).toContain('leader@tail-fixed');
  });

  it('strictly refuses SQLite creation/writes in 00000 sandbox and falls back cleanly to pure read-only JSONL search', async () => {
    writeSessionJsonl(sandboxDir, 'sb-1', '示范书设定', [
      { id: 's1', role: 'user', content: '示范书里的星屑魔导器设定说明', createdAt: Date.now() },
    ]);

    const healSandbox = selfHealProjectLcmIndex(sandboxDir, { createIfMissing: true });
    expect(healSandbox.skippedReason).toBe('showcase-sandbox-readonly');
    expect(
      existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
    ).toBe(false);

    const searchRes = await sessionHistoryReadHandler({
      params: { query: '星屑魔导器' },
      projectDir: sandboxDir,
      sessionId: 'sb-1',
      abort: new AbortController().signal,
    });
    expect(searchRes.metadata?.ok).toBe(true);
    expect(searchRes.metadata?.searchBackend).toBe('jsonl-fallback');
    expect(searchRes.output).toContain('星屑魔导器');
    expect(
      existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
    ).toBe(false);
  });

  it('migrates v1 closure_lcm_retrieval_items idempotently to v2 with provenance columns', () => {
    const dbPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'v1-upgrade.sqlite');
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = openManagedSqliteDatabase(dbPath);
    try {
      // Simulate existing v1 schema
      db.exec(`
        CREATE TABLE closure_lcm_schema (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, applied_at_ms INTEGER NOT NULL) STRICT;
        INSERT INTO closure_lcm_schema VALUES (1, 1, 1000);
        CREATE TABLE closure_lcm_retrieval_items (
          item_id TEXT PRIMARY KEY,
          project_path TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          source_kind TEXT NOT NULL,
          entry_id TEXT,
          message_index INTEGER,
          part_index INTEGER,
          role TEXT NOT NULL,
          fact_status TEXT NOT NULL,
          text_sha256 TEXT NOT NULL,
          text_excerpt TEXT NOT NULL,
          token_estimate INTEGER NOT NULL,
          indexed_at_ms INTEGER NOT NULL
        ) STRICT;
      `);
      const tx = {
        exec: async (sql: string) => {
          db.exec(sql);
        },
        run: async (sql: string, ...p: unknown[]) => {
          db.prepare(sql).run(...p);
        },
        runCounted: async (sql: string, ...p: unknown[]) => {
          const r = db.prepare(sql).run(...p);
          return r.changes;
        },
        get: async <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).get(...p) as T | undefined,
        all: async <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).all(...p) as T[],
        execSync: (sql: string) => {
          db.exec(sql);
        },
        runSync: (sql: string, ...p: unknown[]) => {
          const r = db.prepare(sql).run(...p);
          return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
        },
        getSync: <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).get(...p) as T | undefined,
        allSync: <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).all(...p) as T[],
      };
      applyClosureLcmSchema(tx, 2000);
      const cols = (
        db.prepare('PRAGMA table_info(closure_lcm_retrieval_items)').all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(cols).toContain('source');
      expect(cols).toContain('agent_role');
      expect(cols).toContain('tool_name');
      expect(cols).toContain('message_timestamp_ms');
      const v = db.prepare('SELECT version FROM closure_lcm_schema WHERE singleton = 1').get() as {
        version: number;
      };
      expect(v.version).toBe(2);
    } finally {
      db.close();
    }
  });
});

describe('Wave 18C — Reading Engine DAG (Zero New Tables) & Wave 18A P2 suspended_from_state Fix', () => {
  const roots: string[] = [];
  let projectDir = '';
  let sandboxDir = '';

  beforeEach(() => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'closure-w18c-reading-'));
    roots.push(base);
    allowWritableProjectRoot(base);
    allowPath(base);
    projectDir = path.join(base, 'book-dag');
    sandboxDir = path.join(base, '00000');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(sandboxDir, { recursive: true });
  });

  afterEach(() => {
    setDeepInquiryModelDriverForTests(null);
    closeAllDeepInquiryStores();
  });

  afterAll(() => {
    closeAllDeepInquiryStores();
    for (const r of roots) {
      revokeWritableProjectRoot(r);
      revokePath(r);
      try {
        rmSync(r, { recursive: true, force: true });
      } catch {
        // ignore cleanup race
      }
    }
  });

  it('upgrades reading_turns in-place (zero new tables) and executes fork -> compare -> reread -> presuppose DAG + active snapshot with 00000/dual-track safety', async () => {
    const derivedDir = path.join(projectDir, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'salt-treatise.md'),
      ['# 盐铁专卖旧章', '[印刷 p.1]', '官府垄断海盐引票，私贩越界者一律抄没家产并流放北疆。'].join(
        '\n',
      ),
      'utf8',
    );
    const docs = docList(projectDir);
    expect(docs).toHaveLength(1);
    const docId = docs[0]!.docId;

    let callSeq = 0;
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input) {
        callSeq += 1;
        return {
          text: `### DAG 读解节点 #${callSeq}\n基于提示分析：${input.userPrompt.slice(0, 120)}`,
          inputTokens: 120,
          outputTokens: 80,
          totalTokens: 200,
          modelLabel: 'mock:reading-dag',
          supportsVision: false,
        };
      },
    });

    // 1. Root turn (overview)
    const started = await startDeepReadingSession({
      projectPath: projectDir,
      title: '盐铁旧章 DAG 共读',
      docIds: [docId],
      initialAction: 'overview',
    });
    expect(started.ok).toBe(true);
    const sessionId = started.session!.sessionId;
    const rootTurnId = started.turns[0]!.turnId;

    // 2. Fork into 2 independent lenses from rootTurnId
    const forked = await forkReadingTurn({
      projectPath: projectDir,
      sessionId,
      sourceTurnId: rootTurnId,
      lenses: ['economic-incentive', 'political-legitimacy'],
    });
    expect(forked.ok).toBe(true);
    expect(forked.createdTurns).toHaveLength(2);
    expect(forked.createdTurns![0]!.derivesKind).toBe('fork');
    expect(forked.createdTurns![0]!.parentTurnIds).toEqual([rootTurnId]);
    expect(forked.createdTurns![0]!.lens).toBe('economic-incentive');
    expect(forked.createdTurns![1]!.lens).toBe('political-legitimacy');

    // 3. Compare (confluence) across the 2 forked branches
    const branchA = forked.createdTurns![0]!.turnId;
    const branchB = forked.createdTurns![1]!.turnId;
    const compared = await compareReadingTurns({
      projectPath: projectDir,
      sessionId,
      parentTurnIds: [branchA, branchB],
      lens: 'institutional-tension',
    });
    expect(compared.ok).toBe(true);
    expect(compared.createdTurn?.derivesKind).toBe('compare');
    expect(compared.createdTurn?.parentTurnIds).toEqual([branchA, branchB]);
    expect(compared.createdTurn?.relationEdges).toHaveLength(2);

    // 4. Reread with new lens
    const reread = await rereadWithLens({
      projectPath: projectDir,
      sessionId,
      sourceTurnId: compared.createdTurn!.turnId,
      lens: 'micro-subtext',
    });
    expect(reread.ok).toBe(true);
    expect(reread.createdTurn?.derivesKind).toBe('reread');
    expect(reread.createdTurn?.lens).toBe('micro-subtext');

    // 5. Presuppose hidden premises
    const presup = await presupposePremises({
      projectPath: projectDir,
      sessionId,
      sourceTurnId: reread.createdTurn!.turnId,
      lens: 'unspoken-imperial-assumptions',
    });
    expect(presup.ok).toBe(true);
    expect(presup.createdTurn?.derivesKind).toBe('presuppose');
    expect(presup.createdTurn?.parentTurnIds).toEqual([reread.createdTurn!.turnId]);

    // 6. Inspect full DAG graph + verify zero new SQLite tables
    const graphRes = getReadingDagGraph({ projectPath: projectDir, sessionId });
    expect(graphRes.ok).toBe(true);
    expect(graphRes.graph?.turnCount).toBe(6);
    expect(graphRes.graph?.rootTurnIds).toEqual([rootTurnId]);
    expect(graphRes.graph?.leafTurnIds).toEqual([presup.createdTurn!.turnId]);
    expect(graphRes.graph?.forkCount).toBe(2);
    expect(graphRes.graph?.compareCount).toBe(1);
    expect(graphRes.graph?.rereadCount).toBe(1);
    expect(graphRes.graph?.presupposeCount).toBe(1);
    expect(graphRes.graph?.edges.length).toBeGreaterThanOrEqual(6);

    // Verify zero extra reading tables were created (in-place upgrade on reading_turns only)
    const roDb = openManagedSqliteDatabase(resolveInquiryDbPath(projectDir), { readonly: true });
    try {
      const readingTables = (
        roDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'reading%' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(readingTables).toEqual(['reading_sessions', 'reading_turns']);
    } finally {
      roDb.close();
    }

    // 7. Pure snapshot projection + 00000 sandbox zero-DB guarantee
    const snapshot = projectActiveReadingGraphSnapshot(projectDir);
    expect(snapshot.totalSessions).toBe(1);
    expect(snapshot.totalTurns).toBe(6);
    expect(snapshot.summaryLines[0]).toContain('fork:2');
    expect(snapshot.summaryLines[0]).toContain('compare:1');

    const sandboxSnap = projectActiveReadingGraphSnapshot(sandboxDir);
    expect(sandboxSnap.totalSessions).toBe(0);
    expect(existsSync(resolveInquiryDbPath(sandboxDir))).toBe(false);
  });

  it('Wave 18A P2 fix: suspendBranchForAuthor records suspended_from_state and resolveBranchRuling(approve) restores disposing -> diverging while keeping others deciding', () => {
    const store = new DeepInquirySqliteStore(projectDir, { reconcileOrphansOnOpen: false });
    try {
      const now = Date.now();
      store.insertRun({
        summary: {
          runId: 'run-p2',
          projectPath: projectDir,
          slug: 'run-p2',
          mode: 'research',
          title: 'P2 恢复验证',
          rootQuestion: '测试挂起恢复',
          genrePreset: 'auto',
          scalePreset: 'standard',
          status: 'running',
          currentPhase: 'dispose',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 0,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: 'inquiry/run-p2',
          createdAtMs: now,
          updatedAtMs: now,
        },
        config: {
          depth: 3,
          sisterParallel: 2,
          materialDocIds: [],
          budget: { unlimitedCeiling: true },
          roleModels: {},
        },
      });

      // Node A: suspended from 'disposing' -> approve MUST restore to 'diverging'
      store.upsertNode({
        nodeId: 'node-disposing',
        runId: 'run-p2',
        kind: 'plan',
        nodeKind: 'root',
        depth: 0,
        realDepth: 0,
        status: 'running',
        lifecycleState: 'disposing',
        title: '处分阶段挂起节点',
        question: 'Q1',
        coveredByCardIds: ['card-a'],
        updatedAtMs: now,
      });
      store.upsertCard({
        cardId: 'card-a',
        runId: 'run-p2',
        nodeId: 'node-disposing',
        sisterId: 'historian',
        sisterPersona: '考据',
        question: 'Q1',
        status: 'completed',
        updatedAtMs: now,
      });

      // Node B: suspended from 'critiquing' -> approve MUST restore to 'deciding'
      store.upsertNode({
        nodeId: 'node-critiquing',
        runId: 'run-p2',
        kind: 'fork_branch',
        nodeKind: 'gap',
        depth: 1,
        realDepth: 1,
        status: 'running',
        lifecycleState: 'critiquing',
        title: '红队阶段挂起节点',
        question: 'Q2',
        coveredByCardIds: ['card-b'],
        updatedAtMs: now,
      });
      store.upsertCard({
        cardId: 'card-b',
        runId: 'run-p2',
        nodeId: 'node-critiquing',
        sisterId: 'red-team',
        sisterPersona: '红队',
        question: 'Q2',
        status: 'completed',
        updatedAtMs: now,
      });

      const suspA = store.suspendBranchForAuthor('run-p2', 'node-disposing', {
        kind: 'contradiction',
        summary: '需要作者拍板矛盾处分',
      });
      expect(suspA.ok).toBe(true);
      expect(suspA.node?.lifecycleState).toBe('awaiting_author');

      const resA = store.resolveBranchRuling('run-p2', {
        nodeId: 'node-disposing',
        action: 'approve',
      });
      expect(resA.ok).toBe(true);
      expect(resA.node?.lifecycleState).toBe('diverging');

      const suspB = store.suspendBranchForAuthor('run-p2', 'node-critiquing', {
        kind: 'reframe',
        summary: '需要作者确认边界',
      });
      expect(suspB.ok).toBe(true);

      const resB = store.resolveBranchRuling('run-p2', {
        nodeId: 'node-critiquing',
        action: 'approve',
      });
      expect(resB.ok).toBe(true);
      expect(resB.node?.lifecycleState).toBe('deciding');
    } finally {
      store.close();
    }
  });

  it('[P0-2 & P1-2] enforces dual-track Fail-Closed (zero existence oracle, no caller allowAdult escalation) on DAG write entrypoints and blocks self-loop / cross-session parents in sqliteStore', async () => {
    const store = new DeepInquirySqliteStore(projectDir, { reconcileOrphansOnOpen: false });
    const now = Date.now();
    try {
      store.insertReadingSession({
        sessionId: 'read-adult-1',
        projectPath: projectDir,
        slug: 'read-adult-1',
        title: '成人受限共读',
        docIds: ['doc-1'],
        status: 'active',
        turnCount: 2,
        artifactDirRelPath: 'reading/read-adult-1',
        createdAtMs: now,
        updatedAtMs: now,
      });
      store.insertReadingTurn(
        {
          turnId: 'adult-turn-1',
          sessionId: 'read-adult-1',
          actionKind: 'overview',
          notesMarkdown: '<!-- ADULT_ONLY -->机密成人桥段不可泄露<!-- /ADULT_ONLY -->',
          citations: [],
          createdAtMs: now,
        },
        1,
      );
      store.insertReadingTurn(
        {
          turnId: 'adult-turn-2',
          sessionId: 'read-adult-1',
          actionKind: 'reconstruct',
          notesMarkdown: '第二节点',
          citations: [],
          parentTurnIds: ['adult-turn-1'],
          derivesKind: 'linear',
          createdAtMs: now + 1,
        },
        2,
      );

      // P1-2: Storage layer rejects self-loop, missing parent, and cross-session parent!
      expect(() =>
        store.insertReadingTurn(
          {
            turnId: 'self-loop-turn',
            sessionId: 'read-adult-1',
            actionKind: 'reread',
            notesMarkdown: 'bad',
            citations: [],
            parentTurnIds: ['self-loop-turn'],
            derivesKind: 'reread',
            createdAtMs: now + 2,
          },
          3,
        ),
      ).toThrow(/reading-dag-cycle/);

      expect(() =>
        store.insertReadingTurn(
          {
            turnId: 'missing-parent-turn',
            sessionId: 'read-adult-1',
            actionKind: 'reread',
            notesMarkdown: 'bad',
            citations: [],
            parentTurnIds: ['non-existent-turn'],
            derivesKind: 'reread',
            createdAtMs: now + 3,
          },
          3,
        ),
      ).toThrow(/reading-dag-invalid-parent/);

      store.insertReadingSession({
        sessionId: 'read-other-session',
        projectPath: projectDir,
        slug: 'read-other-session',
        title: '另一会话',
        docIds: ['doc-1'],
        status: 'active',
        turnCount: 0,
        artifactDirRelPath: 'reading/read-other-session',
        createdAtMs: now,
        updatedAtMs: now,
      });
      expect(() =>
        store.insertReadingTurn(
          {
            turnId: 'cross-session-turn',
            sessionId: 'read-other-session',
            actionKind: 'reread',
            notesMarkdown: 'bad',
            citations: [],
            parentTurnIds: ['adult-turn-1'],
            derivesKind: 'reread',
            createdAtMs: now + 4,
          },
          1,
        ),
      ).toThrow(/reading-dag-cross-session-parent/);
    } finally {
      store.close();
    }

    // P0-2: Under all-ages project (default), even passing `allowAdult: true` MUST NOT escalate!
    // Every DAG write entrypoint must refuse adult-restricted session with zero existence oracle!
    const forkBlocked = await forkReadingTurn({
      projectPath: projectDir,
      sessionId: 'read-adult-1',
      sourceTurnId: 'adult-turn-1',
      lenses: ['lens-x'],
      allowAdult: true,
    });
    expect(forkBlocked.ok).toBe(false);
    expect(forkBlocked.error).toBe('未找到共读会话：read-adult-1');
    expect(forkBlocked.graph).toBeUndefined();

    const compareBlocked = await compareReadingTurns({
      projectPath: projectDir,
      sessionId: 'read-adult-1',
      parentTurnIds: ['adult-turn-1', 'adult-turn-2'],
      allowAdult: true,
    });
    expect(compareBlocked.ok).toBe(false);
    expect(compareBlocked.error).toBe('未找到共读会话：read-adult-1');

    const rereadBlocked = await rereadWithLens({
      projectPath: projectDir,
      sessionId: 'read-adult-1',
      sourceTurnId: 'adult-turn-1',
      lens: 'lens-y',
      allowAdult: true,
    });
    expect(rereadBlocked.ok).toBe(false);
    expect(rereadBlocked.error).toBe('未找到共读会话：read-adult-1');

    const presupBlocked = await presupposePremises({
      projectPath: projectDir,
      sessionId: 'read-adult-1',
      sourceTurnId: 'adult-turn-1',
      allowAdult: true,
    });
    expect(presupBlocked.ok).toBe(false);
    expect(presupBlocked.error).toBe('未找到共读会话：read-adult-1');

    // projectActiveReadingGraphSnapshot early-returns empty on official showcase-sandbox path
    const officialSandbox = path.join(
      path.dirname(projectDir),
      'showcase-sandbox',
      'magical-girl-rice-shower',
    );
    mkdirSync(officialSandbox, { recursive: true });
    const sbOverview = projectActiveReadingGraphSnapshot(officialSandbox);
    expect(sbOverview.totalSessions).toBe(0);
    expect(existsSync(resolveInquiryDbPath(officialSandbox))).toBe(false);
  });
});
