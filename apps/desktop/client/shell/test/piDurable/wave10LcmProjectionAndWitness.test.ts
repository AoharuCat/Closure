import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BetterSqliteTransactionContext } from '../../main/runtime/piDurable/sqliteAdapter';
import { assembleLcmView, LcmViewOverflowError } from '../../main/runtime/lcm/assemble';
import { applyClosureLcmSchema } from '../../main/runtime/lcm/lcmSchema';
import {
  appendMissingVerbatimConstraintsToInstructions,
  buildCompactionInstructions,
  extractVerbalConstraintsFromNativeEntries,
  extractVerbalConstraintsFromSummary,
  extractVerbalConstraintsFromTexts,
  isLcmCompactionInstructions,
} from '../../main/runtime/lcm/summarizerPrompt';
import {
  DEFAULT_NATIVE_DIALOGUE_ACTOR,
  hasReadableNativeSessionPermission,
  readNativeSessionPresentationWitness,
} from '../../main/runtime/piDurable/nativeSessionPresentationWitness';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createInMemoryTx(): { db: Database.Database; tx: BetterSqliteTransactionContext } {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE conversations (
      id INTEGER PRIMARY KEY,
      record TEXT NOT NULL
    );
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      record TEXT NOT NULL
    );
    CREATE TABLE submissions (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      request_id TEXT,
      record TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      record TEXT NOT NULL
    );
    CREATE TABLE closure_pi_session_map (
      project_path TEXT NOT NULL,
      business_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      map_kind TEXT NOT NULL,
      parent_business_id TEXT
    );
    CREATE TABLE closure_pi_authority (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      project_path TEXT NOT NULL,
      permissions_json TEXT NOT NULL,
      input_revision INTEGER NOT NULL DEFAULT 1,
      cancel_generation INTEGER NOT NULL DEFAULT 0,
      cancelled INTEGER NOT NULL DEFAULT 0,
      basis_epoch INTEGER NOT NULL DEFAULT 1,
      role TEXT,
      model_json TEXT,
      media_json TEXT,
      policy_ceiling TEXT,
      revisions_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE closure_pi_bindings (
      conversation_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      binding_json TEXT NOT NULL
    );
    CREATE TABLE closure_pi_attempts (
      conversation_id TEXT NOT NULL,
      outcome_json TEXT
    );
  `);

  const tx: BetterSqliteTransactionContext = {
    getSync<T>(sql: string, ...params: unknown[]): T | undefined {
      return db.prepare(sql).get(...params) as T | undefined;
    },
    allSync<T>(sql: string, ...params: unknown[]): T[] {
      return db.prepare(sql).all(...params) as T[];
    },
    runSync(sql: string, ...params: unknown[]) {
      const info = db.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
    execSync(sql: string): void {
      db.exec(sql);
    },
    async exec(sql: string): Promise<void> {
      db.exec(sql);
    },
    async run(sql: string, ...params: unknown[]): Promise<void> {
      db.prepare(sql).run(...params);
    },
    async runCounted(sql: string, ...params: unknown[]): Promise<number> {
      const info = db.prepare(sql).run(...params);
      return info.changes;
    },
    async get<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
      return db.prepare(sql).get(...params) as T | undefined;
    },
    async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...params) as T[];
    },
  };
  applyClosureLcmSchema(tx, Date.now());
  return { db, tx };
}

function insertToolPair(
  db: Database.Database,
  conversationId: number,
  assistantEntryId: number,
  resultEntryId: number,
  callId: string,
  toolName: string,
  outputText: string,
): void {
  const assistantRecord = {
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: callId, name: toolName, arguments: {} }],
      },
    ],
  };
  const resultRecord = {
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: callId,
        toolName,
        content: [{ type: 'text', text: outputText }],
        isError: false,
      },
    ],
  };
  db.prepare('INSERT INTO entries (id, conversation_id, record) VALUES (?, ?, ?)').run(
    assistantEntryId,
    conversationId,
    JSON.stringify(assistantRecord),
  );
  db.prepare('INSERT INTO entries (id, conversation_id, record) VALUES (?, ?, ?)').run(
    resultEntryId,
    conversationId,
    JSON.stringify(resultRecord),
  );
}

describe('Wave 10 — S2-P0-6: LCM lossless projection triple hardening', () => {
  it('enforces SQL id <= cutoffEntryId so post-cutoff mid-run-steering entries do not leak into lcmView.tail', () => {
    const { db, tx } = createInMemoryTx();
    try {
      const projectPath = mkdtempSync(path.join(tmpdir(), 'closure-w10-lcm-'));
      tempDirs.push(projectPath);

      db.prepare('INSERT INTO entries (id, conversation_id, record) VALUES (?, ?, ?)').run(
        1,
        10,
        JSON.stringify({ kind: 'pi.user', model: [{ role: 'user', content: '初始需求' }] }),
      );
      db.prepare('INSERT INTO entries (id, conversation_id, record) VALUES (?, ?, ?)').run(
        2,
        10,
        JSON.stringify({
          kind: 'pi.assistant',
          model: [{ role: 'assistant', content: [{ type: 'text', text: '收到' }] }],
        }),
      );
      // Concurrent passive steering write after cutoff=2
      db.prepare('INSERT INTO entries (id, conversation_id, record) VALUES (?, ?, ?)').run(
        3,
        10,
        JSON.stringify({
          kind: 'closure.mid-run-steering',
          model: [{ role: 'user', content: '严禁跑偏 steering' }],
        }),
      );

      const bounded = assembleLcmView(tx, '10', {
        projectPath,
        limits: { maxTokens: 16_000 },
        cutoffEntryId: 2,
      });
      expect(bounded.tail.map((item) => item.entryId)).toEqual(['1', '2']);

      const unbounded = assembleLcmView(tx, '10', {
        projectPath,
        limits: { maxTokens: 16_000 },
      });
      expect(unbounded.tail.map((item) => item.entryId)).toEqual(['1', '2', '3']);
    } finally {
      db.close();
    }
  });

  it('deducts pinnedPrefix and reservedPrefixTokens from available budget and triggers folding/overflow accurately', () => {
    const { db, tx } = createInMemoryTx();
    try {
      const projectPath = mkdtempSync(path.join(tmpdir(), 'closure-w10-lcm-budget-'));
      tempDirs.push(projectPath);

      const bigRead = '章节正文段落内容。'.repeat(500); // ~4500 chars (~1300 tokens)
      insertToolPair(db, 20, 1, 2, 'call-read', 'read_chapters', bigRead);

      const systemText = '系统提示与核心设定前缀。'.repeat(400); // ~4400 chars (~1260 tokens)
      const view = assembleLcmView(tx, '20', {
        projectPath,
        limits: { maxTokens: 2_000 },
        pinnedPrefix: [{ label: 'system:0', content: systemText }],
        overflowStrategy: 'trim-tool-results',
      });
      expect(view.pinnedPrefixTokens).toBeGreaterThan(1_000);
      expect(view.toolResultsFolded).toEqual(['2']);
      expect(view.tokenEstimate).toBeLessThanOrEqual(2_000);

      // Reserved prefix alone overflowing maxTokens throws LcmViewOverflowError
      expect(() =>
        assembleLcmView(tx, '20', {
          projectPath,
          limits: { maxTokens: 500 },
          reservedPrefixTokens: 600,
          overflowStrategy: 'trim-tool-results',
        }),
      ).toThrow(LcmViewOverflowError);
    } finally {
      db.close();
    }
  });

  it('protects active skill and workbench_read_draft payloads in Pass 1 while folding ordinary read_chapters first', () => {
    const { db, tx } = createInMemoryTx();
    try {
      const projectPath = mkdtempSync(path.join(tmpdir(), 'closure-w10-lcm-protect-'));
      tempDirs.push(projectPath);

      const activeSkillBody = `活跃方法论核心规则锚点：${'先问后写严守节奏。'.repeat(350)}`;
      const workbenchDraftBody = `工作台草案完整正文：${'第一幕冲突与反转设计。'.repeat(350)}`;
      const ordinaryReadBody = `普通章节全文读取：${'路人甲乙丙丁对话场景。'.repeat(400)}`;

      // Even though skill (entry 2) and workbench_read_draft (entry 4) are OLDER than read_chapters (entry 6),
      // Pass 1 must fold read_chapters first and keep active skill + workbench_read_draft completely intact.
      insertToolPair(db, 30, 1, 2, 'call-skill', 'skill', activeSkillBody);
      insertToolPair(db, 30, 3, 4, 'call-draft', 'workbench_read_draft', workbenchDraftBody);
      insertToolPair(db, 30, 5, 6, 'call-read', 'read_chapters', ordinaryReadBody);

      const fullView = assembleLcmView(tx, '30', {
        projectPath,
        limits: { maxTokens: 100_000 },
      });

      // Set window tight enough to require folding one oversized tool result (~900 tokens saved),
      // while leaving plenty of room for active skill + workbench_read_draft.
      const tightBudget = fullView.tokenEstimate - 400;
      const trimmed = assembleLcmView(tx, '30', {
        projectPath,
        limits: { maxTokens: tightBudget },
        overflowStrategy: 'trim-tool-results',
      });

      expect(trimmed.toolResultsFolded).toEqual(['6']);
      const skillEntry = trimmed.tail.find((e) => e.entryId === '2')!;
      const draftEntry = trimmed.tail.find((e) => e.entryId === '4')!;
      const readEntry = trimmed.tail.find((e) => e.entryId === '6')!;
      const getText = (entry: typeof skillEntry) =>
        (entry.messages[0]!.message as { content: { text: string }[] }).content[0]!.text;

      expect(getText(skillEntry)).toBe(activeSkillBody);
      expect(getText(draftEntry)).toBe(workbenchDraftBody);
      expect(getText(readEntry)).toContain('[历史工具输出已自动折叠');
    } finally {
      db.close();
    }
  });
});

describe('Wave 10 — S2-P0-5: LCM compaction instructions & verbatim verbal constraint preservation', () => {
  it('extracts verbal hard constraints from user messages, prior summaries, and native entries and embeds them verbatim', () => {
    const userMsgs = [
      '今天聊聊第一卷开篇节奏。',
      '记住两条硬红线：\n1. 严禁给主角安排系统面板或属性加点。\n2. 绝不能把林晚秋写成恋爱脑工具人。',
    ];
    const extracted = extractVerbalConstraintsFromTexts(userMsgs);
    expect(extracted).toContain('1. 严禁给主角安排系统面板或属性加点。');
    expect(extracted).toContain('2. 绝不能把林晚秋写成恋爱脑工具人。');

    const priorSummary = [
      'Earlier work summary.',
      '[User Hard Constraints & Verbal Taboos — Preserved Verbatim]',
      '- 禁止在第三章前提前剧透幕后黑手真名。',
      'Files: none',
    ].join('\n');
    expect(extractVerbalConstraintsFromSummary(priorSummary)).toContain(
      '禁止在第三章前提前剧透幕后黑手真名。',
    );

    const nativeRecords = [
      JSON.stringify({
        kind: 'pi.compaction',
        model: [{ role: 'user', content: priorSummary }],
      }),
      JSON.stringify({
        kind: 'pi.user',
        model: [{ role: 'user', content: '不要在主线章节里出现穿越者现代网络梗。' }],
      }),
    ];
    const fromNative = extractVerbalConstraintsFromNativeEntries(nativeRecords);
    expect(fromNative.hasPriorCompaction).toBe(true);
    expect(fromNative.constraints).toContain('禁止在第三章前提前剧透幕后黑手真名。');
    expect(fromNative.constraints).toContain('不要在主线章节里出现穿越者现代网络梗。');

    const built = buildCompactionInstructions({
      targetTokens: 1800,
      condensed: true,
      verbatimConstraints: extracted,
      customInstructions: '保留活跃方法论状态',
    });
    expect(isLcmCompactionInstructions(built)).toBe(true);
    expect(built).toContain('1. 严禁给主角安排系统面板或属性加点。');
    expect(built).toContain('2. 绝不能把林晚秋写成恋爱脑工具人。');
    expect(built).toContain('保留活跃方法论状态');

    const merged = appendMissingVerbatimConstraintsToInstructions(built, fromNative.constraints);
    expect(merged).toContain('禁止在第三章前提前剧透幕后黑手真名。');
    expect(merged).toContain('不要在主线章节里出现穿越者现代网络梗。');
  });
});

describe('Wave 10 — S4-P0-1: PiDurable presentation witness accepts all 5 SessionPermissionMode values', () => {
  it('accepts modern discussion and execution sessions alongside legacy readonly/suggest/auto', () => {
    for (const mode of ['discussion', 'execution', 'readonly', 'suggest', 'auto', '*']) {
      expect(hasReadableNativeSessionPermission([mode])).toBe(true);
    }
    expect(hasReadableNativeSessionPermission([])).toBe(false);
    expect(hasReadableNativeSessionPermission(['unknown-mode'])).toBe(false);

    const { db, tx } = createInMemoryTx();
    try {
      const projectPath = 'c:/tmp/w10-witness-project';
      for (const [idx, mode] of (
        ['discussion', 'execution', 'readonly', 'suggest', 'auto'] as const
      ).entries()) {
        const convId = idx + 1;
        const sessionId = `sess-${mode}`;
        db.prepare('INSERT INTO conversations (id, record) VALUES (?, ?)').run(
          convId,
          JSON.stringify({ id: convId }),
        );
        db.prepare(
          'INSERT INTO closure_pi_session_map (project_path, business_id, conversation_id, map_kind, parent_business_id) VALUES (?, ?, ?, ?, ?)',
        ).run(projectPath, sessionId, String(convId), 'session', null);
        db.prepare(
          'INSERT INTO closure_pi_authority (scope, scope_id, actor, project_path, permissions_json) VALUES (?, ?, ?, ?, ?)',
        ).run(
          'conversation',
          String(convId),
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
          projectPath,
          JSON.stringify([mode]),
        );

        const witness = readNativeSessionPresentationWitness(tx, {
          projectPath,
          sessionId,
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
        });
        expect(witness.status).toBe('accepted');
        if (witness.status === 'accepted') {
          expect(witness.conversationId).toBe(String(convId));
        }
      }
    } finally {
      db.close();
    }
  });
});
