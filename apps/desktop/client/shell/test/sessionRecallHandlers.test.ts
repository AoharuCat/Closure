import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME, type NativeReadContext } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import {
  resolveSessionAttachmentsForMessage,
  sessionHistoryReadHandler,
} from '../main/ipc/toolHandlers/sessionRecallHandlers';

function makeSessionsDir(projectDir: string): string {
  const dir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeSessionFixture(
  projectDir: string,
  input: {
    id: string;
    title: string;
    agentName?: string;
    sessionRole?: 'primary' | 'child' | 'fork';
    status?: string;
    updatedAt?: number;
    messages: Array<Record<string, unknown>>;
    continuations?: Array<{
      continuationId: string;
      sessionId: string;
      createdAt: number;
      snapshot: {
        sessionId: string;
        compacted: {
          summary: string;
          tail: unknown[];
          compactedCount: number;
          preservedCount: number;
        };
        workflowState: { checkpoints: string[] };
      };
    }>;
    deleted?: boolean;
  },
): void {
  const dir = makeSessionsDir(projectDir);
  const now = input.updatedAt ?? Date.now();
  const meta = {
    id: input.id,
    title: input.title,
    agentName: input.agentName ?? 'writer',
    projectPath: projectDir,
    status: input.status ?? 'idle',
    sessionRole: input.sessionRole ?? 'primary',
    children: [],
    createdAt: now - 60_000,
    updatedAt: now,
  };
  writeFileSync(path.join(dir, `${input.id}.meta.json`), JSON.stringify(meta, null, 2), 'utf8');
  writeFileSync(
    path.join(dir, `${input.id}.jsonl`),
    input.messages.map((m) => JSON.stringify(m)).join('\n') + '\n',
    'utf8',
  );
  if (input.continuations) {
    writeFileSync(
      path.join(dir, `${input.id}.continuations.json`),
      JSON.stringify(input.continuations, null, 2),
      'utf8',
    );
  }
  if (input.deleted) {
    writeFileSync(
      path.join(dir, `${input.id}.jsonl.deleted`),
      JSON.stringify({ deletedAt: now }),
      'utf8',
    );
  }
}

describe('sessionRecallHandlers (Wave 17 cross-session readonly backend)', () => {
  const roots: string[] = [];
  let projectDir = '';
  let otherProjectDir = '';
  let sandboxDir = '';

  beforeEach(() => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'closure-session-recall-'));
    roots.push(base);
    allowWritableProjectRoot(base);
    projectDir = path.join(base, 'book-alpha');
    otherProjectDir = path.join(base, 'book-beta');
    sandboxDir = path.join(base, '00000');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(otherProjectDir, { recursive: true });
    mkdirSync(sandboxDir, { recursive: true });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      revokeWritableProjectRoot(root);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lists same-project primary/fork sessions with [current], 1-line preview <=80 chars, and filters tombstones/children/stubs', async () => {
    const now = Date.now();
    writeSessionFixture(projectDir, {
      id: 'sess-current',
      title: '当前对话',
      updatedAt: now,
      messages: [
        {
          id: 'm0',
          role: 'user',
          kind: 'session_state_note',
          content: '[session state note] internal',
          createdAt: now - 3000,
        },
        {
          id: 'm1',
          role: 'user',
          content: '我们来讨论第一卷结尾的反转伏笔',
          createdAt: now - 2000,
        },
        {
          id: 'm2',
          role: 'assistant',
          content: '好的，先梳理现有三条线索。',
          createdAt: now - 1000,
        },
      ],
    });
    writeSessionFixture(projectDir, {
      id: 'sess-prev',
      title: '反派动机设定',
      updatedAt: now - 300_000,
      messages: [
        {
          id: 'p1',
          role: 'user',
          content: '反派玄冥子为什么要背叛师门？我想做一个悲剧内核而不是纯坏人。',
          createdAt: now - 350_000,
        },
        {
          id: 'p2',
          role: 'assistant',
          content: '可以绑定当年宗门灭口案的真相。',
          createdAt: now - 340_000,
        },
        {
          id: 'p3',
          role: 'user',
          content: '确认就用师兄替死那条线，下一轮写进角色卡。',
          createdAt: now - 310_000,
        },
      ],
    });
    writeSessionFixture(projectDir, {
      id: 'sess-child',
      title: '子代理调研',
      sessionRole: 'child',
      updatedAt: now - 100_000,
      messages: [{ id: 'c1', role: 'user', content: 'child prompt', createdAt: now - 100_000 }],
    });
    writeSessionFixture(projectDir, {
      id: 'sess-stub',
      title: '链桩',
      agentName: 'chapter-chain-dogfood',
      updatedAt: now - 90_000,
      messages: [{ id: 'st1', role: 'user', content: 'stub', createdAt: now - 90_000 }],
    });
    writeSessionFixture(projectDir, {
      id: 'sess-deleted',
      title: '已删除会话',
      deleted: true,
      updatedAt: now - 50_000,
      messages: [
        { id: 'd1', role: 'user', content: 'should never appear', createdAt: now - 50_000 },
      ],
    });

    const res = await sessionHistoryReadHandler({
      params: { sessionAction: 'list' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });

    expect(res.metadata?.ok).toBe(true);
    expect(res.metadata?.total).toBe(2);
    expect(res.output).toContain('当前对话** [current]');
    expect(res.output).toContain('反派动机设定');
    expect(res.output).not.toContain('sess-child');
    expect(res.output).not.toContain('sess-stub');
    expect(res.output).not.toContain('sess-deleted');
    expect(res.output).not.toContain('[session state note]');

    const sessions =
      (res.metadata?.sessions as Array<{ sessionId: string; preview: string }>) ?? [];
    expect(sessions.every((s) => Array.from(s.preview).length <= 80)).toBe(true);

    // includeChildren: true surfaces child session, still excludes deleted tombstone
    const withChildren = await sessionHistoryReadHandler({
      params: { sessionAction: 'list', includeChildren: true },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(withChildren.output).toContain('sess-child');
    expect(withChildren.output).not.toContain('sess-deleted');
  });

  it('searches across JSONL dialogue and continuations.json compaction summaries while skipping system notes', async () => {
    const now = Date.now();
    writeSessionFixture(projectDir, {
      id: 'sess-a',
      title: '青铜钥匙讨论',
      updatedAt: now - 10_000,
      messages: [
        {
          id: 'n1',
          role: 'user',
          kind: 'session_state_note',
          content: '青铜钥匙仅在系统注记出现',
          createdAt: now - 20_000,
        },
        {
          id: 'u1',
          role: 'user',
          content: '这把青铜钥匙藏在钟楼夹层里。',
          createdAt: now - 15_000,
        },
      ],
    });
    writeSessionFixture(projectDir, {
      id: 'sess-b',
      title: '历史压缩会话',
      updatedAt: now - 5_000,
      messages: [{ id: 'u2', role: 'user', content: '普通开场', createdAt: now - 5_000 }],
      continuations: [
        {
          continuationId: 'cont-1',
          sessionId: 'sess-b',
          createdAt: now - 4_000,
          snapshot: {
            sessionId: 'sess-b',
            compacted: {
              summary: '前情压缩结论：青铜钥匙实际上是开启地宫水闸的机关。',
              tail: [],
              compactedCount: 4,
              preservedCount: 2,
            },
            workflowState: { checkpoints: [] },
          },
        },
      ],
    });

    const res = await sessionHistoryReadHandler({
      params: { query: '青铜钥匙' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });

    expect(res.metadata?.ok).toBe(true);
    expect(res.metadata?.action).toBe('search');
    expect(res.output).toContain('sess-a');
    expect(res.output).toContain('sess-b');
    expect(res.output).toContain('[compaction_summary]');
    expect(res.output).not.toContain('仅在系统注记出现');
  });

  it('supports batch reading multiple sessions (digest / recent / full) with token caps and folded tool results', async () => {
    const now = Date.now();
    writeSessionFixture(projectDir, {
      id: 'sess-1',
      title: '会话一',
      updatedAt: now - 20_000,
      messages: [
        { id: '1', role: 'user', content: '首轮目标：搭好学院派魔法体系', createdAt: now - 25_000 },
        {
          id: '2',
          role: 'assistant',
          content: '采用三阶共鸣法阵架构。',
          toolCalls: [{ id: 'tc1', name: 'recall_story', arguments: '{}' }],
          createdAt: now - 24_000,
        },
        {
          id: '3',
          role: 'tool',
          content: 'X'.repeat(5000),
          toolResults: [{ toolCallId: 'tc1', toolName: 'recall_story', output: 'X'.repeat(5000) }],
          createdAt: now - 23_000,
        },
        {
          id: '4',
          role: 'assistant',
          content: '已核对完毕，共鸣需要魔晶媒介。',
          createdAt: now - 22_000,
        },
      ],
      continuations: [
        {
          continuationId: 'c1',
          sessionId: 'sess-1',
          createdAt: now - 21_000,
          snapshot: {
            sessionId: 'sess-1',
            compacted: {
              summary: '已确认三阶共鸣法阵与魔晶损耗规则。',
              tail: [],
              compactedCount: 6,
              preservedCount: 4,
            },
            workflowState: { checkpoints: [] },
          },
        },
      ],
    });
    writeSessionFixture(projectDir, {
      id: 'sess-2',
      title: '会话二',
      updatedAt: now - 10_000,
      messages: [
        {
          id: '5',
          role: 'user',
          content: '第二轮：把女主角设定为禁术学徒',
          createdAt: now - 12_000,
        },
        { id: '6', role: 'assistant', content: '很好的反差张力。', createdAt: now - 11_000 },
      ],
    });

    const digest = await sessionHistoryReadHandler({
      params: { sessionIds: ['sess-1', 'sess-2'], sessionView: 'digest' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(digest.metadata?.ok).toBe(true);
    expect(digest.metadata?.count).toBe(2);
    expect(digest.output).toContain('会话一');
    expect(digest.output).toContain('会话二');
    expect(digest.output).toContain('已确认三阶共鸣法阵');
    expect(digest.output).not.toContain('X'.repeat(200));
    expect(digest.output.length).toBeLessThanOrEqual(24_000);

    const recent = await sessionHistoryReadHandler({
      params: { sessionId: 'sess-1', sessionView: 'recent', limit: 10 },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(recent.metadata?.ok).toBe(true);
    expect(recent.output).toContain('[工具结果: recall_story (5000 chars)');
    expect(recent.output).not.toContain('X'.repeat(200));

    const fullPage = await sessionHistoryReadHandler({
      params: { sessionId: 'sess-1', sessionView: 'full', offset: 0, limit: 2 },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(fullPage.metadata?.ok).toBe(true);
    expect(fullPage.output).toContain('第 1-2 条');
    expect(fullPage.output).toContain('offset=2');
  });

  it('enforces same-project isolation, non-author POV hard-refusal, source-changed passthrough, 00000 sandbox readonly, and all-ages redaction', async () => {
    const now = Date.now();
    writeSessionFixture(otherProjectDir, {
      id: 'foreign-sess',
      title: '别项目的机密',
      updatedAt: now,
      messages: [{ id: 'f1', role: 'user', content: '绝密内容', createdAt: now }],
    });
    writeSessionFixture(projectDir, {
      id: 'adult-mix',
      title: '混合讨论',
      updatedAt: now,
      messages: [
        {
          id: 'a1',
          role: 'user',
          content:
            '公开主线设定。\n<!-- ADULT_ONLY -->隐藏成人桥段绝不可泄露<!-- /ADULT_ONLY -->\n公开结尾。',
          createdAt: now,
        },
      ],
    });
    writeSessionFixture(sandboxDir, {
      id: 'sandbox-s1',
      title: '示范书体验会话',
      updatedAt: now,
      messages: [{ id: 'sb1', role: 'user', content: '看看示范书结构', createdAt: now }],
    });

    // 1. Cross-project session read denied (not found in projectDir)
    const crossProj = await sessionHistoryReadHandler({
      params: { sessionId: 'foreign-sess' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(crossProj.metadata?.ok).toBe(false);
    expect(crossProj.output).not.toContain('绝密内容');

    // 2. Path traversal rejected
    const traversal = await sessionHistoryReadHandler({
      params: { sessionId: '../book-beta/.closure/sessions/foreign-sess' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(traversal.metadata?.ok).toBe(false);
    expect(traversal.metadata?.reason).toBe('invalid-session-id');

    // 3. Non-author POV hard-refused (character & reader)
    const charRc = {
      h: { kind: 'whole-book' },
      t: { kind: 'latest' },
      pov: { kind: 'character', characterId: 'c1' },
      contextSha256: 'abc',
    } as unknown as NativeReadContext;
    const povRefused = await sessionHistoryReadHandler({
      params: { sessionAction: 'list' },
      projectDir,
      sessionId: 'sess-current',
      readContext: charRc,
      abort: new AbortController().signal,
    });
    expect(povRefused.metadata?.ok).toBe(false);
    expect(povRefused.metadata?.reason).toBe('read-context-pov-restricted');

    // 4. source-changed transparently forwarded
    const driftRc = {
      h: { kind: 'unavailable', reason: 'source-changed' },
      t: { kind: 'latest' },
      pov: { kind: 'author' },
      contextSha256: 'abc',
    } as unknown as NativeReadContext;
    const driftRes = await sessionHistoryReadHandler({
      params: { sessionAction: 'list' },
      projectDir,
      sessionId: 'sess-current',
      readContext: driftRc,
      abort: new AbortController().signal,
    });
    expect(driftRes.metadata?.ok).toBe(false);
    expect(driftRes.metadata?.reason).toBe('read-context-unavailable:source-changed');
    expect(driftRes.output).toContain('ask_author');

    // 5. All-ages redaction strips ADULT_ONLY blocks
    const redacted = await sessionHistoryReadHandler({
      params: { sessionId: 'adult-mix', sessionView: 'digest' },
      projectDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(redacted.metadata?.ok).toBe(true);
    expect(redacted.output).toContain('公开主线设定');
    expect(redacted.output).not.toContain('隐藏成人桥段绝不可泄露');

    // 6. 00000 showcase sandbox pure read-only succeeds & creates zero DBs
    const sandboxRes = await sessionHistoryReadHandler({
      params: { sessionAction: 'list' },
      projectDir: sandboxDir,
      sessionId: 'sandbox-s1',
      abort: new AbortController().signal,
    });
    expect(sandboxRes.metadata?.ok).toBe(true);
    expect(sandboxRes.output).toContain('示范书体验会话');
    expect(
      existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db')),
    ).toBe(false);
    expect(
      existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
    ).toBe(false);
  });

  it('resolveSessionAttachmentsForMessage verifies same-project membership and strips renderer-spoofed digest', () => {
    const now = Date.now();
    writeSessionFixture(projectDir, {
      id: 'sess-valid',
      title: '世界观脑暴',
      updatedAt: now,
      messages: [
        { id: 'v1', role: 'user', content: '确定蒸汽朋克加东方志怪基调', createdAt: now },
        { id: 'v2', role: 'assistant', content: '已记录核心设定方向。', createdAt: now + 1000 },
      ],
    });

    const enriched = resolveSessionAttachmentsForMessage(
      projectDir,
      [
        {
          type: 'session',
          id: 'sess-valid',
          label: '伪造标题',
          resolvedDigest: 'INJECTED BY RENDERER',
        },
        {
          type: 'session',
          id: '../escape',
          label: '越权会话',
          resolvedDigest: 'SPOOFED',
        },
      ],
      { currentSessionId: 'sess-now' },
    ) as Array<Record<string, unknown>>;

    expect(enriched).toHaveLength(2);
    expect(enriched[0]?.label).toBe('世界观脑暴');
    expect(String(enriched[0]?.resolvedDigest)).toContain('确定蒸汽朋克加东方志怪基调');
    expect(String(enriched[0]?.resolvedDigest)).not.toContain('INJECTED BY RENDERER');
    expect(String(enriched[1]?.resolvedDigest)).toContain('不存在、已删除或不属于当前项目');
    expect(String(enriched[1]?.resolvedDigest)).not.toContain('SPOOFED');
  });

  it('[P1-2] retrieves older session LCM conversation-archive summary even when other sessions have many newer rows, while honoring revocations', async () => {
    const now = Date.now();
    writeSessionFixture(projectDir, {
      id: 'sess-old',
      title: '早期世界观会话',
      updatedAt: now - 500_000,
      messages: [{ id: 'o1', role: 'user', content: '早期探讨', createdAt: now - 500_000 }],
    });
    writeSessionFixture(projectDir, {
      id: 'sess-newer',
      title: '近期高频会话',
      updatedAt: now,
      messages: [{ id: 'n1', role: 'user', content: '近期探讨', createdAt: now }],
    });

    const runtimeDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const dbPath = path.join(runtimeDir, 'pi-durable.sqlite');
    const db = openManagedSqliteDatabase(dbPath);
    try {
      db.exec(`
        CREATE TABLE closure_pi_session_map (
          project_path TEXT NOT NULL,
          business_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          map_kind TEXT NOT NULL
        );
        CREATE TABLE closure_lcm_retrieval_items (
          item_id TEXT PRIMARY KEY,
          project_path TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          source_kind TEXT NOT NULL,
          entry_id TEXT,
          role TEXT NOT NULL,
          text_excerpt TEXT NOT NULL,
          indexed_at_ms INTEGER NOT NULL
        );
        CREATE TABLE closure_lcm_revocations (
          scope TEXT NOT NULL,
          target_ref TEXT NOT NULL
        );
      `);
      db.prepare('INSERT INTO closure_pi_session_map VALUES (?, ?, ?, ?)').run(
        projectDir,
        'sess-old',
        'conv-101',
        'session',
      );
      db.prepare('INSERT INTO closure_pi_session_map VALUES (?, ?, ?, ?)').run(
        projectDir,
        'sess-newer',
        'conv-202',
        'session',
      );

      // 10 newer summaries in another session would have crowded out LIMIT 3 without SQL conversation_id filtering
      const insertItem = db.prepare(
        'INSERT INTO closure_lcm_retrieval_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (let i = 1; i <= 10; i += 1) {
        insertItem.run(
          `newer-${i}`,
          projectDir,
          'conv-202',
          'conversation-archive',
          'summary',
          `e-new-${i}`,
          'summary',
          `近期会话摘要 #${i}`,
          now - i * 1000,
        );
      }
      // Older valid summary for sess-old + one revoked newer summary for sess-old
      insertItem.run(
        'old-valid',
        projectDir,
        'conv-101',
        'conversation-archive',
        'summary',
        'e-old-valid',
        'summary',
        '早期归档结论：星港灯塔能源核心采用双潮汐晶核。',
        now - 400_000,
      );
      insertItem.run(
        'old-revoked',
        projectDir,
        'conv-101',
        'conversation-archive',
        'summary',
        'e-old-revoked',
        'summary',
        '已撤销废案：不可被读出。',
        now - 300_000,
      );
      db.prepare('INSERT INTO closure_lcm_revocations VALUES (?, ?)').run(
        'entry',
        'conv-101:e-old-revoked',
      );
    } finally {
      db.close();
    }

    const digestRes = await sessionHistoryReadHandler({
      params: { sessionId: 'sess-old', sessionView: 'digest' },
      projectDir,
      sessionId: 'sess-newer',
      abort: new AbortController().signal,
    });
    expect(digestRes.metadata?.ok).toBe(true);
    expect(digestRes.output).toContain('星港灯塔能源核心采用双潮汐晶核');
    expect(digestRes.output).not.toContain('已撤销废案');

    const searchRes = await sessionHistoryReadHandler({
      params: { query: '双潮汐晶核' },
      projectDir,
      sessionId: 'sess-newer',
      abort: new AbortController().signal,
    });
    expect(searchRes.metadata?.ok).toBe(true);
    expect(searchRes.output).toContain('sess-old');
    expect(searchRes.output).toContain('[lcm_archive]');
    expect(searchRes.output).not.toContain('已撤销废案');
  });

  it('[P1-3] caps expanded session attachments at <=10 and total digest <=7500 chars, and strips spoofed digest when projectDir is missing', () => {
    const now = Date.now();
    const rawAttachments: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 12; i += 1) {
      const id = `sess-cap-${i}`;
      writeSessionFixture(projectDir, {
        id,
        title: `批量会话${i}`,
        updatedAt: now - i * 1000,
        messages: [
          {
            id: `u-${i}`,
            role: 'user',
            content: `长设定正文-${i}-` + '甲'.repeat(1500),
            createdAt: now - i * 1000,
          },
          {
            id: `a-${i}`,
            role: 'assistant',
            content: `长回复正文-${i}-` + '乙'.repeat(1500),
            createdAt: now - i * 1000 + 10,
          },
        ],
      });
      rawAttachments.push({
        type: 'session',
        id,
        label: `批量会话${i}`,
        resolvedDigest: 'SPOOFED_RENDERER_TEXT',
      });
    }

    const enriched = resolveSessionAttachmentsForMessage(projectDir, rawAttachments, {
      currentSessionId: 'sess-now',
    }) as Array<Record<string, unknown>>;

    expect(enriched).toHaveLength(12);
    const expanded = enriched.filter(
      (item) => typeof item.resolvedDigest === 'string' && item.resolvedDigest.length > 0,
    );
    expect(expanded.length).toBeLessThanOrEqual(10);
    // Attachments 11 and 12 must not be expanded
    expect(enriched[10]?.resolvedDigest).toBeUndefined();
    expect(enriched[11]?.resolvedDigest).toBeUndefined();
    const totalDigestChars = expanded.reduce(
      (sum, item) => sum + String(item.resolvedDigest).length,
      0,
    );
    expect(totalDigestChars).toBeLessThanOrEqual(7_500);
    expect(
      enriched.every(
        (item) => !String(item.resolvedDigest ?? '').includes('SPOOFED_RENDERER_TEXT'),
      ),
    ).toBe(true);

    // Missing projectDir MUST still strip renderer-supplied resolvedDigest
    const noProjectStripped = resolveSessionAttachmentsForMessage(undefined, [
      { type: 'session', id: 'sess-cap-1', label: '无项目测试', resolvedDigest: 'EVIL_INJECTION' },
      { type: 'chapter', id: 'ch-1', label: '第一章' },
    ]) as Array<Record<string, unknown>>;
    expect(noProjectStripped).toHaveLength(2);
    expect(noProjectStripped[0]).toEqual({
      type: 'session',
      id: 'sess-cap-1',
      label: '无项目测试',
    });
    expect('resolvedDigest' in noProjectStripped[0]!).toBe(false);
    expect(noProjectStripped[1]).toEqual({ type: 'chapter', id: 'ch-1', label: '第一章' });
  });
});
