import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  workbenchDraftDiscoverySchema,
  workbenchDraftSchema,
  type Json,
} from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { createAntigravityAcpMcpHttp } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpHttp';
import { createAntigravityAcpTurn } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { WorkbenchInputLine } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputLine';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { resetUnboundReadContextRefusalTrackerForTests } from '../main/ipc/readContextRefusalGuidance';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { migrateWorkbenchHistory } from '../main/runtime/piDurable/workbenchHistory';
import { WorkbenchDraftStore } from '../main/runtime/piDurable/workbenchDrafts';
import { createWorkbenchPorts } from '../main/runtime/piDurable/workbenchHost';
import { acpAgent, acpInput, acpMemoryWire } from './antigravityAcpFixture';

const endpoints: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>[] = [];
const adapters: BetterSqliteAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  resetUnboundReadContextRefusalTrackerForTests();
  while (endpoints.length) await endpoints.pop()!.close();
  while (adapters.length) await adapters.pop()!.close();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    revokePath(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

const sampleFace = [
  {
    name: 'read_chapters',
    description: 'Read chapter content',
    inputSchema: {
      type: 'object',
      properties: { chapterId: { type: 'string' } },
      required: ['chapterId'],
      additionalProperties: false,
    },
  },
];

async function createHttpFixture() {
  const endpoint = await createAntigravityAcpMcpHttp({
    tools: sampleFace,
    token: randomUUID(),
    dispatch: async () => ({ ok: true as const, output: 'OK' }),
    assertCurrent: async () => {},
    onError: () => {},
  });
  endpoints.push(endpoint);
  let seq = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(endpoint.serverUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        ...endpoint.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    });
    expect(res.status).toBe(200);
    return res.text();
  };
  return { endpoint, rpc };
}

describe('BUG-P1-28a: cold-start ACP turn MCP tools/list readiness gate', () => {
  it('waits for delayed tools/list before first prompt, skips wait when already served, and exits bounded on timeout', async () => {
    const fx = await createHttpFixture();
    const events: string[] = [];
    const wire = acpMemoryWire(
      acpAgent(async () => {
        events.push(`prompt:served=${fx.endpoint.toolsListServedCount}`);
        return { stopReason: 'end_turn' };
      }),
    );
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [
          {
            id: 'read_chapters',
            description: 'Read chapter content',
            parametersJson: sampleFace[0]!.inputSchema,
          },
        ],
      }),
      callbacks: {
        onDelta: () => {},
        onUsage: () => {},
        onVisibleRound: () => {},
        onAssistant: async () => [],
      },
      assertCurrent: async () => {},
      mcpReadiness: fx.endpoint,
      coldMcpToolsListWaitMs: 3_000,
    });
    const runPromise = turn.run([fx.endpoint.toAcpMcpServerHttp()]);
    setTimeout(() => {
      void fx.rpc('tools/list').then(() => events.push('tools_list_done'));
    }, 30);
    try {
      await runPromise;
      expect(events).toContain('prompt:served=1');
    } finally {
      turn.close();
      wire.connection.close();
    }

    // Already-served endpoint passes immediately in 0ms
    const warmWire = acpMemoryWire(acpAgent(async () => ({ stopReason: 'end_turn' })));
    const warmTurn = createAntigravityAcpTurn({
      streams: warmWire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [
          {
            id: 'read_chapters',
            description: 'Read chapter content',
            parametersJson: sampleFace[0]!.inputSchema,
          },
        ],
      }),
      callbacks: {
        onDelta: () => {},
        onUsage: () => {},
        onVisibleRound: () => {},
        onAssistant: async () => [],
      },
      assertCurrent: async () => {},
      mcpReadiness: fx.endpoint,
      coldMcpToolsListWaitMs: 5_000,
    });
    const warmStart = Date.now();
    try {
      await warmTurn.run([fx.endpoint.toAcpMcpServerHttp()]);
      expect(Date.now() - warmStart).toBeLessThan(1_500);
    } finally {
      warmTurn.close();
      warmWire.connection.close();
    }

    // Timeout exits bounded and invokes fallback probe once without hanging
    const fxSilent = await createHttpFixture();
    const timeoutProbe = vi.fn(async () => {});
    const silentWire = acpMemoryWire(acpAgent(async () => ({ stopReason: 'end_turn' })));
    const silentTurn = createAntigravityAcpTurn({
      streams: silentWire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [
          {
            id: 'read_chapters',
            description: 'Read chapter content',
            parametersJson: sampleFace[0]!.inputSchema,
          },
        ],
      }),
      callbacks: {
        onDelta: () => {},
        onUsage: () => {},
        onVisibleRound: () => {},
        onAssistant: async () => [],
      },
      assertCurrent: async () => {},
      mcpReadiness: fxSilent.endpoint,
      coldMcpToolsListWaitMs: 35,
      onColdMcpToolsListTimeout: timeoutProbe,
    });
    const silentStart = Date.now();
    try {
      await silentTurn.run([fxSilent.endpoint.toAcpMcpServerHttp()]);
      expect(timeoutProbe).toHaveBeenCalledTimes(1);
      expect(Date.now() - silentStart).toBeLessThan(2_000);
    } finally {
      silentTurn.close();
      silentWire.connection.close();
    }
  });
});

describe('BUG-P1-28b: unbound readContext first-refusal directive and repeat escalation', () => {
  it('stays Fail-Closed, instructs immediate ask_author(readContextChoices), and escalates on 2nd consecutive retry', async () => {
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'unbound-rc-28b-')));
    tempDirs.push(dir);
    allowPath(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'schema_version: 2',
        'meta:',
        '  id: proj-28b',
        '  title: Unbound28b',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 第一章',
        'novel:',
        '  chapters:',
        '    - id: ch-1',
        '      sort_order: 0',
        '      sections:',
        '        - content_file: chapters/ch-1.md',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(path.join(dir, 'chapters', 'ch-1.md'), '第一章正文内容', 'utf8');

    vi.spyOn(nativeDialoguePorts, 'readNativeReadContext').mockResolvedValue({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });

    const baseReq = {
      projectDir: dir,
      sessionId: 'sess-28b',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-28b', originalRequestId: 'req-28b' },
    };

    const first = await handleToolExecute({
      ...baseReq,
      toolId: 'query_story',
      params: { query: '第一章' },
    });
    expect(first.metadata).toMatchObject({
      ok: false,
      readContextStatus: 'unavailable',
      scopePending: true,
      actionRequired: 'ask_author_read_context',
      unboundReadContextAttempts: 1,
    });
    expect(first.output).toContain('尚未绑定 readContext');
    expect(first.output).toContain('立刻停止其他只读调用');
    expect(first.output).toContain('ask_author');
    expect(first.output).toContain('readContextChoices');

    const second = await handleToolExecute({
      ...baseReq,
      toolId: 'outline_read',
      params: {},
    });
    expect(second.metadata).toMatchObject({
      ok: false,
      readContextStatus: 'unavailable',
      scopePending: true,
      actionRequired: 'ask_author_read_context',
      unboundReadContextAttempts: 2,
      repeatedUnboundRefusal: true,
    });
    expect(second.output).toContain('强制单步指令');
    expect(second.output).toContain('连续第 2 次');
    expect(second.output).toContain('ask_author');
  });
});

describe('BUG-P1-29: workbench drafts empty-session tolerance and corrupt checkpoint isolation', () => {
  it('returns empty drafts for newly created unmapped sessions while staying Fail-Closed for foreign projects', async () => {
    const db = BetterSqliteAdapter.open(':memory:');
    adapters.push(db);
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
    });
    const ports = createWorkbenchPorts({
      projectPath: 'C:/synthetic/owned-project',
      actor: 'author',
      now: () => 1_700_000_000_000,
      bootstrapArchiveOwner: async () => {},
      prepareEffect: async () => ({}),
      qualifySupplement: () => {},
      host: async () =>
        ({
          runtime: { adapter: db },
          context: {},
          activeTurns: new Map(),
        }) as never,
      workId: () => 'work-owned',
      inputs: new WorkbenchInputLine(),
    });

    await expect(
      ports.browseNativeWorkbenchDrafts!({
        projectPath: 'C:/synthetic/owned-project',
        sessionId: 'brand-new-empty-session',
        query: '',
      }),
    ).resolves.toEqual({ drafts: [] });

    await expect(
      ports.discoverNativeWorkbenchDrafts!({
        projectPath: 'C:/synthetic/owned-project',
        sessionId: 'brand-new-empty-session',
        query: '',
      }),
    ).resolves.toEqual({ drafts: [] });

    await expect(
      ports.browseNativeWorkbenchDrafts!({
        projectPath: 'C:/synthetic/foreign-project',
        sessionId: 'brand-new-empty-session',
        query: '',
      }),
    ).rejects.toThrow('workbench-wrong-project');
  });

  it('skips corrupt historical entries and checkpoints while archiving remaining healthy drafts', () => {
    const db = BetterSqliteAdapter.open(':memory:');
    adapters.push(db);
    const owner = { workId: 'A', sessionId: 's', conversationId: '1', projectPath: 'project' };
    const goodSnapshot = {
      runId: 'healthy-run',
      projectPath: 'project',
      status: 'paused',
      currentNodeId: 'review',
      artifacts: { draft: 'Healthy draft body' },
      completedNodes: [],
      pendingNodes: ['review'],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(
        'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)',
      );
      tx.runSync(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
        'project',
        'session',
        's',
        '1',
        0,
      );
      tx.runSync('INSERT INTO entries VALUES(?,?,?)', 1, 1, '{not-valid-json');
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        2,
        1,
        JSON.stringify({
          model: [{ role: 'toolResult', details: { type: 'field_patch', field: 'outline' } }],
        }),
      );
      tx.runSync(
        'INSERT INTO closure_pi_chapter_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        'project',
        's',
        'corrupt-json-run',
        1,
        '0'.repeat(64),
        '{broken-json',
        '{}',
        'bind-1',
        'author',
        null,
        1,
      );
      tx.runSync(
        'INSERT INTO closure_pi_chapter_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        'project',
        's',
        'corrupt-hash-run',
        1,
        'f'.repeat(64),
        JSON.stringify({ ...goodSnapshot, runId: 'corrupt-hash-run' }),
        '{}',
        'bind-2',
        'author',
        null,
        2,
      );
      tx.runSync(
        'INSERT INTO closure_pi_chapter_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        'project',
        's',
        'healthy-run',
        1,
        canonicalJsonHash(goodSnapshot as Json),
        JSON.stringify(goodSnapshot),
        '{}',
        'bind-3',
        'author',
        null,
        3,
      );
    });

    db.transactionSync((tx) => {
      expect(migrateWorkbenchHistory(tx, owner, () => 1)).toMatchObject({
        archived: 1,
        complete: false,
        cursor: '2',
      });
      expect(migrateWorkbenchHistory(tx, owner, () => 2)).toMatchObject({
        archived: 0,
        complete: false,
      });
      expect(migrateWorkbenchHistory(tx, owner, () => 3)).toMatchObject({
        archived: 1,
        complete: true,
      });

      const store = new WorkbenchDraftStore('A');
      const drafts = store.browseAuthor(tx, '').drafts;
      expect(drafts.map((d) => d.id)).toEqual(expect.arrayContaining(['legacy-approval:2']));
      expect(drafts.some((d) => d.checkpointRefs?.[0]?.runId === 'healthy-run')).toBe(true);
      expect(drafts.some((d) => d.checkpointRefs?.[0]?.runId === 'corrupt-hash-run')).toBe(false);
    });
  });

  it('BUG-P1-32: real WorkbenchDraftStore and browseNativeWorkbenchDrafts outputs pass strict schemas for general, adult_only, and retained drafts', async () => {
    const projectDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'wb-draft-32-')));
    tempDirs.push(projectDir);
    allowPath(projectDir);
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ version: 1, bookDistributionProfile: 'adult_native_r18' }),
      'utf8',
    );

    const db = BetterSqliteAdapter.open(':memory:');
    adapters.push(db);
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(
        'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)',
      );
      tx.runSync(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
        projectDir,
        'session',
        'sess-32',
        '1',
        0,
      );
      const store = new WorkbenchDraftStore('work-32', () => 1_700_000_000_001, projectDir);
      const generalDraft = store.write(
        tx,
        'sess-32',
        {
          expectedVersion: 0,
          draft: {
            id: 'draft-general',
            title: '普通场景草案',
            body: '雨夜铁轨旁的一段日常对话。',
            draftType: 'chapter_prose',
            status: 'candidate',
            discussionRefs: [],
            excluded: false,
            deleted: false,
          },
        },
        { allowAdult: false },
      );
      expect(workbenchDraftSchema.parse(generalDraft).ratingScope).toBe('general');

      const adultDraft = store.write(
        tx,
        'sess-32',
        {
          expectedVersion: 0,
          draft: {
            id: 'draft-adult',
            title: 'R18 专属草案',
            body: '明确成人轨 [R18] 描写内容。',
            draftType: 'chapter_prose',
            status: 'candidate',
            discussionRefs: [],
            excluded: false,
            deleted: false,
          },
        },
        { allowAdult: true },
      );
      expect(workbenchDraftSchema.parse(adultDraft).ratingScope).toBe('adult_only');

      // Simulate session-delete retention markers written by workbenchDraftSessionLifecycle.ts.
      const storedRow = tx.getSync<{ record_json: string }>(
        'SELECT record_json FROM closure_pi_workbench_drafts WHERE work_id=? AND draft_id=?',
        'work-32',
        'draft-general',
      )!;
      const withRetention = {
        ...JSON.parse(storedRow.record_json),
        retainedAfterSessionDelete: true,
        detachedAtMs: 1_700_000_000_050,
      };
      tx.runSync(
        'UPDATE closure_pi_workbench_drafts SET record_json=? WHERE work_id=? AND draft_id=?',
        JSON.stringify(withRetention),
        'work-32',
        'draft-general',
      );
      const readBack = store.read(
        tx,
        { sessionId: 'sess-32', draftId: 'draft-general', version: 1 },
        { allowAdult: false },
      );
      expect(readBack).toBeDefined();
      expect(workbenchDraftSchema.parse(readBack).ratingScope).toBe('general');
      expect('retainedAfterSessionDelete' in readBack!).toBe(false);
    });

    const ports = createWorkbenchPorts({
      projectPath: projectDir,
      actor: 'author',
      now: () => 1_700_000_000_100,
      bootstrapArchiveOwner: async () => {},
      prepareEffect: async () => ({}),
      qualifySupplement: () => {},
      host: async () =>
        ({
          runtime: {
            adapter: db,
            harness: { conversation: async () => ({ id: 1 }) },
          },
          context: {},
          activeTurns: new Map(),
        }) as never,
      workId: () => 'work-32',
      inputs: new WorkbenchInputLine(),
    });

    const browsed = await ports.browseNativeWorkbenchDrafts!({
      projectPath: projectDir,
      sessionId: 'sess-32',
      query: '',
    });
    const parsedDiscovery = workbenchDraftDiscoverySchema.parse(browsed);
    expect(parsedDiscovery.drafts.map((d) => [d.id, d.ratingScope])).toEqual(
      expect.arrayContaining([
        ['draft-general', 'general'],
        ['draft-adult', 'adult_only'],
      ]),
    );

    const readAdult = await ports.readNativeWorkbenchDraft!({
      projectPath: projectDir,
      sessionId: 'sess-32',
      ref: { sessionId: 'sess-32', draftId: 'draft-adult', version: 1 },
    });
    expect(workbenchDraftSchema.parse(readAdult).ratingScope).toBe('adult_only');
  });
});
