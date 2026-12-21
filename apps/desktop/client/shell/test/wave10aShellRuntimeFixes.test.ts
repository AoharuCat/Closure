import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
import {
  episodeOutlinesSchema,
  type NativeReadContextQuestion,
  type PiNativeOperationRef,
  type ReadContextChoice,
  type WorkbenchAuthority,
} from '@closure/shared-contracts';
import { createAntigravityAcpMcpHttp } from '../main/runtime/cliBridge/antigravityAcpMcpHttp';
import {
  createReadContextQuestions,
  READ_ANSWER_KIND,
  READ_QUESTION_KIND,
} from '../main/runtime/piDurable/readContextQuestions';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import type { BetterSqliteTransactionContext } from '../main/runtime/piDurable/sqliteAdapter';
import type { ReadContextProjectFacts } from '../main/runtime/piDurable/readContextProjectFacts';
import { sqliteUsable } from './durableStoreTestHarness';
import { chapterReadHandler, chapterWriteHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import { allowPath, revokePath } from '../main/ipc/pathGuard';
import { sceneGraphUpdateHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';

describe('Wave 10A Shell Runtime Regression Suite', () => {
  const endpoints: Array<Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (endpoints.length) {
      await endpoints.pop()!.close();
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      revokePath(dir);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });

  it('BUG-BLOCKER-01: antigravityAcpMcpHttp budget trimmer NEVER strips episodeId/title/summary/name from scene_graph_update under >55KiB wire load', async () => {
    const sceneGraphSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['actions'],
      properties: {
        actions: {
          type: 'array',
          description: 'Incremental scene graph mutations',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['op'],
            properties: {
              op: { type: 'string', enum: ['add_scene', 'update_scene', 'add_line', 'add_edge'] },
              scene: {
                type: 'object',
                additionalProperties: false,
                required: ['id'],
                description: 'Scene node payload with full structural fields',
                properties: {
                  id: { type: 'string', description: 'Unique scene identifier' },
                  episodeId: {
                    type: 'string',
                    description: 'Bound episode ID in episode_outlines',
                  },
                  title: { type: 'string', description: 'Human-readable scene title' },
                  summary: {
                    type: 'string',
                    description: 'Detailed scene plot summary and objective',
                  },
                  storyTime: { type: 'number', description: 'Numeric story timeline position' },
                  role: { type: 'string', enum: ['normal', 'climax', 'turning', 'bridge'] },
                  assetRefs: {
                    type: 'array',
                    description: 'Referenced character/location asset card IDs',
                    items: { type: 'string' },
                  },
                  lineId: { type: 'string', description: 'Primary narrative line ID' },
                  lineTags: {
                    type: 'array',
                    description: 'Narrative line tags attached to this scene',
                    items: { type: 'string' },
                  },
                },
              },
              line: {
                type: 'object',
                additionalProperties: false,
                required: ['id'],
                description: 'Narrative line payload',
                properties: {
                  id: { type: 'string', description: 'Unique line ID' },
                  name: { type: 'string', description: 'Human-readable narrative line name' },
                  displacement: { type: 'string', enum: ['primary', 'parallel', 'flashback'] },
                  line_family: { type: 'string', enum: ['main', 'subplot', 'character'] },
                  topology_role: { type: 'string', enum: ['trunk', 'branch', 'converge'] },
                  weaving_mode: { type: 'string', enum: ['interleave', 'sequential', 'braid'] },
                },
              },
            },
          },
        },
      },
    };

    // Add 35 bulky filler tools to push rawWireBytes well past ACP_ULTRA_WIRE_BUDGET_UTF8_BYTES (> 60 KiB)
    const fillerTools = Array.from({ length: 35 }, (_, i) => ({
      name: `filler_tool_${i}`,
      description: `Filler tool ${i} `.repeat(20),
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 12 }, (_, j) => [
            `field_${j}`,
            {
              type: 'string',
              description: `Long verbose description for filler ${i} field ${j} `.repeat(5),
            },
          ]),
        ),
      } as Record<string, unknown>,
    }));

    const token = randomUUID();
    const dispatched: Array<{ name: string; args: unknown }> = [];
    const endpoint = await createAntigravityAcpMcpHttp({
      tools: [
        {
          name: 'scene_graph_update',
          description: 'Update scene graph',
          inputSchema: sceneGraphSchema,
        },
        ...fillerTools,
      ],
      token,
      assertCurrent: async () => undefined,
      dispatch: async (_id, name, args) => {
        dispatched.push({ name, args });
        return { ok: true, output: 'ok' };
      },
      onError: () => undefined,
    });
    endpoints.push(endpoint);

    const postMcp = async (body: unknown) => {
      const res = await fetch(endpoint.serverUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      const dataLine = text.split(/\r?\n/).find((l) => l.startsWith('data:'));
      return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
    };

    const listResp = await postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const toolsList = listResp.result.tools as Array<{
      name: string;
      inputSchema: Record<string, any>;
    }>;
    const sgTool = toolsList.find((t) => t.name === 'scene_graph_update');
    expect(sgTool).toBeDefined();
    const itemProps = sgTool!.inputSchema.properties.actions.items.properties;
    // Either all keys are preserved intact, OR the whole nested object cleanly degraded to { type: 'object' }
    // (NEVER a crippled subset with `additionalProperties: false` missing `episodeId`/`title`/`name`!)
    if (itemProps.scene.properties) {
      expect(Object.keys(itemProps.scene.properties)).toEqual(
        expect.arrayContaining([
          'id',
          'episodeId',
          'title',
          'summary',
          'storyTime',
          'role',
          'assetRefs',
          'lineId',
          'lineTags',
        ]),
      );
    } else {
      expect(itemProps.scene.type).toBe('object');
      expect(itemProps.scene.additionalProperties).toBeUndefined();
    }
    if (itemProps.line.properties) {
      expect(Object.keys(itemProps.line.properties)).toEqual(
        expect.arrayContaining(['id', 'name']),
      );
    } else {
      expect(itemProps.line.type).toBe('object');
      expect(itemProps.line.additionalProperties).toBeUndefined();
    }

    // Calling scene_graph_update with full episodeId/title/summary/line.name MUST pass MCP validation!
    const callResp = await postMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'scene_graph_update',
        arguments: {
          actions: [
            { op: 'add_line', line: { id: 'line-main', name: '主线' } },
            {
              op: 'add_scene',
              scene: {
                id: 'scene-ep03-01',
                episodeId: 'ep-3',
                title: '甜点盘边的静滞黑影',
                summary: '开场异常爆发',
                storyTime: 3,
                role: 'normal',
                assetRefs: ['char-teio'],
                lineId: 'line-main',
              },
            },
          ],
        },
      },
    });
    expect(callResp.result?.isError).not.toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].name).toBe('scene_graph_update');
  });

  it('BUG-P1-04: sceneGraphUpdateHandler planChange validation refusal certifies failed-no-effect (never poisons occurrence as unknown)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w10a-sg-'));
    tempDirs.push(dir);
    allowPath(dir);

    const res = await sceneGraphUpdateHandler({
      projectDir: dir,
      sessionId: 'sess-sg',
      params: { planCommit: { invalid: true } },
      abort: new AbortController().signal,
    });
    expect(res.metadata?.ok).toBe(false);
    expect(res.metadata?.applied).toBe(false);
    expect(res.metadata?.nativeLeafDisposition).toEqual({ status: 'failed-no-effect' });
  });

  it('BUG-P2-03 & BUG-P2-05: chapterReadHandler strips .md suffix and chapterWriteHandler avoids duplicate Chinese chapter quantifiers', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w10a-ch-'));
    tempDirs.push(dir);
    allowPath(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(dir, 'chapters', '第02章.md'),
      '# 第 2 章 帝皇舞步踏碎死域\n\n正文内容。\n',
      'utf8',
    );

    // BUG-P2-03: passing trailing `.md` succeeds cleanly
    const readRes = await chapterReadHandler({
      projectDir: dir,
      sessionId: 'sess-ch',
      params: { chapterId: '第02章.md' },
      abort: new AbortController().signal,
    });
    expect(readRes.output).toContain('帝皇舞步踏碎死域');

    // BUG-P2-05: writing `第02章` outputs `第02章已写入并保存`, NOT `第 第02章 章已写入并保存`
    const writeRes = await chapterWriteHandler({
      projectDir: dir,
      sessionId: 'sess-ch',
      params: { chapterId: '第02章', content: '# 第 2 章 帝皇舞步踏碎死域\n\n正文更新。\n' },
      abort: new AbortController().signal,
    });
    expect(writeRes.output).toContain('第02章已写入并保存');
    expect(writeRes.output).not.toContain('第 第02章 章');

    // Existing `ch-0003` formatting remains `第 3 章`
    const writeRes2 = await chapterWriteHandler({
      projectDir: dir,
      sessionId: 'sess-ch',
      params: { chapterId: 'ch-0003', content: '# 第 3 章\n\n新章节。\n' },
      abort: new AbortController().signal,
    });
    expect(writeRes2.output).toContain('第 3 章已写入并保存');

    // P2-3: chapterWriteHandler strips trailing `.md` and avoids duplicate quantifiers for `第01回.md`
    const writeRes3 = await chapterWriteHandler({
      projectDir: dir,
      sessionId: 'sess-ch',
      params: { chapterId: '第01回.md', content: '# 第 1 回 初遇\n\n正文。\n' },
      abort: new AbortController().signal,
    });
    expect(writeRes3.output).toContain('第01回已写入并保存');
    expect(writeRes3.output).not.toContain('第 第01回 章');
    const readRes3 = await chapterReadHandler({
      projectDir: dir,
      sessionId: 'sess-ch',
      params: { chapterId: '第01回' },
      abort: new AbortController().signal,
    });
    expect(readRes3.output).toContain('初遇');
  });

  it('BLOCKER-1: full 120+/160-tool builtin catalog keeps all 6 unified facades with mode + non-empty properties under ACP budget', async () => {
    const { registerBuiltinTools } = await import('../../../agent/src/tool/builtin');
    const { registry } = await import('../../../agent/src/tool/registry');
    const { toolInputJsonSchema } = await import('../../../agent/src/tool/jsonSchema');
    registry.__clearForTest();
    registerBuiltinTools();
    const builtinFace = registry.all().map((t) => ({
      name: t.id,
      description: t.description,
      inputSchema: toolInputJsonSchema(t.parameters) as Record<string, unknown>,
    }));
    // Append extra mock skill/MCP tools to simulate a heavy 160+ tool primary session
    const extraTools = Array.from({ length: 35 }, (_, i) => ({
      name: `extra_mcp_skill_${i}`,
      description: `Extra MCP skill tool ${i} `.repeat(6),
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['list', 'read', 'search'] },
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'number', description: 'Result cap' },
          offset: { type: 'number', description: 'Offset' },
          filter: { type: 'string', description: 'Optional filter expression' },
        },
      } as Record<string, unknown>,
    }));
    const fullFace = [...builtinFace, ...extraTools];
    expect(fullFace.length).toBeGreaterThanOrEqual(150);

    const token = randomUUID();
    const endpoint = await createAntigravityAcpMcpHttp({
      tools: fullFace,
      token,
      assertCurrent: async () => undefined,
      dispatch: async () => ({ ok: true, output: 'ok' }),
      onError: () => undefined,
    });
    endpoints.push(endpoint);

    const res = await fetch(endpoint.serverUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const text = await res.text();
    const dataLine = text.split(/\r?\n/).find((l) => l.startsWith('data:'));
    const listed = JSON.parse(dataLine ? dataLine.slice(5).trim() : text).result.tools as Array<{
      name: string;
      inputSchema: { type?: string; properties?: Record<string, unknown> };
    }>;

    // All 6 Wave 6 unified read facades MUST preserve `mode` and non-empty `properties`!
    for (const facadeName of [
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
    ]) {
      const facade = listed.find((t) => t.name === facadeName);
      expect(facade, `missing facade ${facadeName}`).toBeDefined();
      const props = facade!.inputSchema.properties ?? {};
      expect(Object.keys(props).length, `${facadeName} properties emptied`).toBeGreaterThan(0);
      expect(props, `${facadeName} lost mode`).toHaveProperty('mode');
    }

    // No tool that originally had non-empty properties may degrade to `properties: {}`
    const originalHadProps = new Set(
      fullFace
        .filter(
          (t) =>
            t.inputSchema.properties && Object.keys(t.inputSchema.properties as object).length > 0,
        )
        .map((t) => t.name),
    );
    for (const tool of listed) {
      if (!originalHadProps.has(tool.name)) continue;
      const props = tool.inputSchema.properties ?? {};
      expect(
        Object.keys(props).length,
        `tool ${tool.name} degraded to empty properties: {}`,
      ).toBeGreaterThan(0);
    }
  });

  it.skipIf(!sqliteUsable)(
    'BUG-P1-02: discussion-mode author readContext persists across turns after transient 400 when facts unchanged, and still fails closed on drift or non-author POV',
    async () => {
      const Database = (await import('better-sqlite3')).default;
      const db = new Database(':memory:');
      try {
        db.exec(`
        CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
        CREATE TABLE submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL);
        CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, record TEXT NOT NULL);
      `);
        const tx = {
          getSync: <T>(sql: string, ...params: unknown[]) =>
            db.prepare(sql).get(...params) as T | undefined,
          allSync: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
        } as unknown as BetterSqliteTransactionContext;

        const projectPath = '/test/project-p1-02';
        const sessionId = 'sess-disc-400';
        const conversationId = '202';
        const workId = 'work-202';

        let facts: ReadContextProjectFacts = {
          episodeOutlines: episodeOutlinesSchema.parse([
            { id: 'ep-1', index: 0, title: 'Chapter 1', chapterId: '第01章' },
            { id: 'ep-2', index: 1, title: 'Chapter 2', chapterId: '第02章' },
            { id: 'ep-3', index: 2, title: 'Chapter 3' },
          ]),
          novelChapters: [
            { id: '第01章', sort_order: 0 },
            { id: '第02章', sort_order: 1 },
          ],
          characterCardIds: ['hero-1'],
          characterSubjects: [{ cardId: 'hero-1', subjectId: 'subj-hero-1' }],
        };

        const discussionWorkbench: WorkbenchAuthority = {
          state: 'discussion',
          revision: 0,
          sessionId,
          workId,
        } as unknown as WorkbenchAuthority;

        const questions = createReadContextQuestions({
          projectPath,
          facts: () => facts,
          transaction: async (fn) => fn(tx),
          write: async () => '999',
          capture: () => {
            throw new Error('unexpected');
          },
          manual: () => {
            throw new Error('unexpected');
          },
          current: (_tx, operation) => ({
            conversationId,
            workId,
            bindingHash: `binding:${operation.originalRequestId}`,
            input: { entryId: '10', sha256: `input:${operation.originalRequestId}` },
            ancestors: [operation],
          }),
          validateSource: async () => undefined,
          readWorkbenchInTx: () => discussionWorkbench,
        });

        const insertAnswer = (originalRequestId: string, choice: ReadContextChoice) => {
          const operation: PiNativeOperationRef = { projectPath, sessionId, originalRequestId };
          const headline = '1. 看全书大纲与伏笔（适合开书 / 跨卷统筹）';
          const stored = {
            version: 1 as const,
            operation,
            params: {},
            questionId: `q-${originalRequestId}`,
            root: {
              conversationId,
              workId,
              bindingHash: `binding:${originalRequestId}`,
              input: { entryId: '10', sha256: `input:${originalRequestId}` },
              originalInputEntryId: 10,
            },
            factsHash: nativeSourceHash(facts),
            contexts: [],
            choices: [choice],
            candidates: [
              {
                headline,
                detail: 'Detail',
              } satisfies NativeReadContextQuestion['candidates'][number],
            ],
          };
          const qId = Number(
            db
              .prepare('INSERT INTO entries (conversation_id, record) VALUES (?, ?)')
              .run(Number(conversationId), '{}').lastInsertRowid,
          );
          db.prepare('UPDATE entries SET record = ? WHERE id = ?').run(
            JSON.stringify({
              id: qId,
              conversationId: Number(conversationId),
              kind: READ_QUESTION_KIND,
              data: stored,
            }),
            qId,
          );
          const ref = {
            projectPath,
            sessionId,
            conversationId,
            entryId: String(qId),
            questionId: stored.questionId,
            sha256: nativeSourceHash(stored),
          };
          const aId = Number(
            db
              .prepare('INSERT INTO entries (conversation_id, record) VALUES (?, ?)')
              .run(Number(conversationId), '{}').lastInsertRowid,
          );
          db.prepare('UPDATE entries SET record = ? WHERE id = ?').run(
            JSON.stringify({
              id: aId,
              conversationId: Number(conversationId),
              kind: READ_ANSWER_KIND,
              data: { question: ref, answer: { kind: 'candidate', index: 0, text: headline } },
            }),
            aId,
          );
          db.prepare(
            'INSERT INTO submissions (conversation_id, request_id, record) VALUES (?, ?, ?)',
          ).run(
            Number(conversationId),
            `read-context-answer:${qId}`,
            JSON.stringify({ entry: aId }),
          );
        };

        // Turn 1 (discussion mode): Author selects "1. 看全书大纲与伏笔（适合开书 / 跨卷统筹）", then turn 1 hits upstream 400
        insertAnswer('req-turn-1-400', {
          episodeId: 'ep-3',
          selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
        });

        // Turn 2 (still discussion mode, unchanged facts): retains author whole-book scope!
        const turn2 = questions.resolveInTx(tx, {
          operation: { projectPath, sessionId, originalRequestId: 'req-turn-2-after-400' },
        });
        expect(turn2.status).toBe('qualified');
        if (turn2.status === 'qualified') {
          expect(turn2.context.h).toEqual({ kind: 'whole-book-author-plan' });
          expect(turn2.context.pov).toEqual({ kind: 'author' });
        }

        // If project facts change in discussion mode, still fails closed!
        facts = { ...facts, characterCardIds: ['hero-1', 'hero-2'] };
        const afterDrift = questions.resolveInTx(tx, {
          operation: { projectPath, sessionId, originalRequestId: 'req-turn-3-drift' },
        });
        expect(afterDrift.status).toBe('unavailable');

        // P1-3: In discussion mode (no execution grant), target-chapter=ep-1 MUST NOT silently expand +1 to ep-2!
        insertAnswer('req-turn-4-ep1', {
          episodeId: 'ep-1',
          selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
        });
        const sameEp = questions.resolveInTx(tx, {
          operation: { projectPath, sessionId, originalRequestId: 'req-turn-5-same-ep1' },
          episodeId: 'ep-1',
        });
        expect(sameEp.status).toBe('qualified');
        const expandedEp2 = questions.resolveInTx(tx, {
          operation: { projectPath, sessionId, originalRequestId: 'req-turn-6-expand-ep2' },
          episodeId: 'ep-2',
        });
        expect(expandedEp2.status).toBe('unavailable');
      } finally {
        db.close();
      }
    },
  );

  it.skipIf(!sqliteUsable)(
    'readContextQuestions.publish produces 4 distinct plain-Chinese candidate headlines without redundant unbound time suffix',
    async () => {
      const Database = (await import('better-sqlite3')).default;
      const db = new Database(':memory:');
      try {
        db.exec(`
        CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
        CREATE TABLE submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL);
        CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, record TEXT NOT NULL);
      `);
        const tx = {
          getSync: <T>(sql: string, ...params: unknown[]) =>
            db.prepare(sql).get(...params) as T | undefined,
          allSync: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
        } as unknown as BetterSqliteTransactionContext;

        const projectPath = '/test/project-copy';
        const sessionId = 'sess-copy';
        const conversationId = '303';
        const workId = 'work-303';
        const facts: ReadContextProjectFacts = {
          episodeOutlines: episodeOutlinesSchema.parse([
            { id: 'ep-1', index: 0, title: '启程', chapterId: '第01章' },
            { id: 'ep-2', index: 1, title: '暗涌', chapterId: '第02章' },
          ]),
          novelChapters: [
            { id: '第01章', sort_order: 0 },
            { id: '第02章', sort_order: 1 },
          ],
          characterCardIds: ['林渊'],
          characterSubjects: [{ cardId: '林渊', subjectId: 'subj-lin' }],
        };
        const operation: PiNativeOperationRef = {
          projectPath,
          sessionId,
          originalRequestId: 'req-copy',
        };
        const root = {
          conversationId,
          workId,
          bindingHash: 'binding:req-copy',
          input: { entryId: '10', sha256: 'input:req-copy' },
          originalInputEntryId: 10,
          producer: { toolTaskId: 'tool-task-1', toolCallId: 'tc-1' },
        };
        const questions = createReadContextQuestions({
          projectPath,
          facts: () => facts,
          transaction: async (fn) => fn(tx),
          write: async (_sid, _reqId, record) => {
            const id = Number(
              db
                .prepare('INSERT INTO entries (conversation_id, record) VALUES (?, ?)')
                .run(Number(conversationId), '{}').lastInsertRowid,
            );
            db.prepare('UPDATE entries SET record = ? WHERE id = ?').run(
              JSON.stringify({ id, conversationId: Number(conversationId), ...record }),
              id,
            );
            return String(id);
          },
          capture: () => root as never,
          manual: () => {
            throw new Error('unexpected');
          },
          current: () => ({
            conversationId,
            workId,
            bindingHash: root.bindingHash,
            input: root.input,
            ancestors: [operation],
          }),
          validateSource: async () => undefined,
        });

        const choices: ReadContextChoice[] = [
          {
            episodeId: 'ep-2',
            selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
          },
          {
            episodeId: 'ep-2',
            selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
          },
          {
            episodeId: 'ep-2',
            selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
          },
          {
            episodeId: 'ep-2',
            selection: {
              version: 1,
              hBoundary: 'target-chapter',
              pov: 'character',
              characterSubjectId: '林渊',
            },
          },
        ];

        const published = await questions.publish({
          operation,
          questionId: 'q-copy',
          toolOccurrence: {
            toolTaskId: 'tool-task-1',
            toolCallId: 'tc-1',
            toolName: 'ask_author',
          } as never,
          params: { readContextChoices: choices },
          choices,
        });

        expect(published.question).toBe('本次查询和写作按哪个阅读范围准备依据？');
        expect(published.candidates.map((c) => c.headline)).toEqual([
          '1. 看全书大纲与伏笔（适合开书 / 跨卷统筹）',
          '2. 仅看前文已写正文（屏蔽后文防剧透）',
          '3. 仅看读者已读公开内容（排查剧透）',
          '4. 仅看角色「林渊」已知信息（防开天眼）',
        ]);
        expect(published.candidates.filter((c) => c.headline.includes('作者'))).toHaveLength(0);
        for (const candidate of published.candidates) {
          expect(candidate.detail).not.toContain('未绑定实际认知时间');
          expect(candidate.detail).toContain('目标：第 2 章《暗涌》');
        }
        expect(published.candidates[0]!.detail).toContain('允许 AI 读取全书大纲');
        expect(published.candidates[1]!.detail).toContain('只读本章之前已写正文');
        expect(published.candidates[2]!.detail).toContain('只读读者截至本章之前');
        expect(published.candidates[3]!.detail).toContain('只读「林渊」截至当前已知');
      } finally {
        db.close();
      }
    },
  );
});
