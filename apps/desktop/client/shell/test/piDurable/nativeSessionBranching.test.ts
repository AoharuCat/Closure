import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { EntryDraft } from '@earendil-works/pi-durable';
import type { PiNativeTurnInput, TextGenerationResponse } from '@closure/shared-contracts';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
    handleGenerateText: async () => {
      throw new Error('unqualified real model dispatch');
    },
    handleGenerateTextStream: async () => {
      throw new Error('unqualified real model dispatch');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));

import {
  closureDialogueOwnerId,
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { makeFauxModels, rmBestEffort } from './piDurableFixture';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readNativeSessionPresentationWitness } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { setTaskSlotResolver } from '@closure/desktop-agent';

const root = mkdtempSync(join(tmpdir(), 'native-session-branch-'));
const hosts: ClosureDialogueHost[] = [];
const model = { keyId: 'branch-fixture', modelId: 'branch-model' };
const context = BACKGROUND_CONTEXT;
const executeTool = async () => {
  throw new Error('unexpected tool execution');
};
const dbPath = (project: string) => join(project, '.closure', 'runtime', 'pi-durable.sqlite');
const usage = {
  input: 4,
  output: 6,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 10,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function openHost(
  project: string,
  calls: GatewayDispatchCall[],
  ceiling = 10_000,
  respond?: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      calls.push(call);
      if (respond) return respond(call);
      return {
        model: model.modelId,
        text: 'native answer',
        finishReason: 'stop',
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    contextWindow: 256,
    maxOutputTokens: 128,
    provenance: 'native-branch-private-fixture',
    version: 1,
  });
  const host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: ceiling }) },
  });
  hosts.push(host);
  return host;
}

async function closeHosts(): Promise<void> {
  while (hosts.length > 0) await hosts.pop()!.close();
}
afterEach(async () => {
  setTaskSlotResolver(undefined);
  await closeHosts();
});
afterAll(() => rmBestEffort(root));

function withDb<T>(project: string, change: (db: Database.Database) => T): T {
  const db = new Database(dbPath(project));
  try {
    return change(db);
  } finally {
    db.close();
  }
}

function preservedFacts(project: string): unknown {
  return withDb(project, (db) => ({
    bindings: db.prepare('SELECT * FROM closure_pi_bindings ORDER BY rowid').all(),
    attempts: db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all(),
    occurrences: db.prepare('SELECT * FROM closure_pi_occurrences ORDER BY rowid').all(),
  }));
}

function turn(
  project: string,
  sessionId: string,
  requestId: string,
  extra: Partial<PiNativeTurnInput> = {},
): PiNativeTurnInput {
  return {
    projectPath: project,
    sessionId,
    requestId,
    userContent: 'continue native work',
    tools: [],
    modelRef: model,
    permissionMode: 'suggest',
    role: 'writer',
    sourceRevisions: { source: 'r1' },
    maxRounds: 2,
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...extra,
  };
}

async function seedRaw(project: string) {
  mkdirSync(join(project, '.closure', 'runtime'), { recursive: true });
  const faux = makeFauxModels();
  const runtime = await openClosurePiDurableRuntime({
    dbPath: dbPath(project),
    projectPath: project,
    openMode: 'create',
    ownerId: closureDialogueOwnerId(project),
    actor: 'desktop-main',
    models: faux.models,
  });
  try {
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      context,
    );
    runtime.authority.setAuthority({
      scope: 'conversation',
      scopeId: String(conversation.id),
      actor: 'desktop-main',
      projectPath: project,
      permissions: ['suggest'],
      role: 'writer',
      media: { allowed: ['image/png'] },
      revisions: { source: 'r1' },
    });
    const drafts: EntryDraft[] = [
      {
        kind: 'pi.user',
        model: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'raw question' },
              { type: 'image', data: 'YWJj', mimeType: 'image/png' },
            ],
            timestamp: 1,
          },
        ],
      },
      {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'raw reasoning', thinkingSignature: 'sig-original' },
              {
                type: 'toolCall',
                id: 'call-original',
                name: 'read_note',
                arguments: { path: 'note.md' },
                thoughtSignature: 'tool-sig',
              },
            ],
            api: 'openai-completions',
            provider: model.keyId,
            model: model.modelId,
            usage,
            stopReason: 'toolUse',
            timestamp: 2,
          },
        ],
      },
      {
        kind: 'pi.toolResult',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'call-original',
            toolName: 'read_note',
            content: [{ type: 'text', text: 'raw tool result' }],
            isError: false,
            timestamp: 3,
          },
        ],
      },
      {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'interrupted raw' }],
            api: 'openai-completions',
            provider: model.keyId,
            model: model.modelId,
            usage,
            stopReason: 'error',
            errorMessage: 'original interruption',
            timestamp: 4,
          },
        ],
      },
      { kind: 'closure.fixture.raw', data: { source: 'native', opaque: ['keep', 7] } },
    ];
    const entries = await conversation.commit(async (tx) => {
      const result = [];
      for (const draft of drafts) result.push(await tx.appendEntry(conversation.id, draft));
      return result;
    }, context);
    runtime.adapter.transactionSync((tx) =>
      tx.runSync(
        `INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms) VALUES (?, 'session', 'source', ?, 1)`,
        project,
        String(conversation.id),
      ),
    );
    return { conversationId: String(conversation.id), entries };
  } finally {
    await runtime.close();
  }
}

async function history(
  host: ClosureDialogueHost,
  project: string,
  sessionId = 'source',
  limit = 100,
  cursor?: string,
) {
  const result = await host.ports.readNativeSessionHistory!({
    projectPath: project,
    sessionId,
    limit,
    cursor,
  });
  expect(result, JSON.stringify(result)).toMatchObject({ status: 'ok' });
  if (result.status !== 'ok') throw new Error(JSON.stringify(result));
  return result;
}

describe('native current session history and branches', () => {
  it('refuses missing, corrupt and ambiguous early physical origins without changing prior holds or dispatching', async () => {
    const project = join(root, 'early-source-negatives');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls, 10_000, async () => ({
      model: model.modelId,
      text: calls.length === 1 ? '' : 'answer',
      finishReason: 'stop',
      ...(calls.length === 1
        ? { toolCalls: [{ id: 'negative-call', name: 'read_note', arguments: '{}' }] }
        : {}),
      usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
    }));
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'source-original', {
            runPlan: { planId: 'source-plan' },
            maxRounds: 3,
            tools: [
              {
                id: 'read_note',
                description: 'No-effect fixture',
                parametersJson: { type: 'object', properties: {} },
              },
            ],
          }),
          async () => ({ output: 'owned result' }),
        )
      ).status,
    ).toBe('completed');
    const source = await history(host, project);
    const point = source.entries.find((entry) =>
      JSON.stringify(entry.raw).includes('"type":"toolCall"'),
    )!;
    const original = withDb(project, (db) =>
      db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid LIMIT 1').get(),
    ) as Record<string, unknown>;
    const facts = JSON.parse(original.outcome_json as string);
    expect(facts.nativeInputOrigin).toBeDefined();
    const paidCount = calls.length;
    for (const failure of [
      'missing',
      'binding-hash',
      'input-hash',
      'foreign-conversation',
      'wrong-task',
      'wrong-submission',
      'ambiguous',
    ] as const) {
      const changed = JSON.parse(original.outcome_json as string);
      if (failure === 'missing') delete changed.nativeInputOrigin;
      else if (failure === 'binding-hash') changed.nativeInputOrigin.bindingHash = '0'.repeat(64);
      else if (failure === 'input-hash') changed.nativeInputOrigin.inputEntryHash = '0'.repeat(64);
      else if (failure === 'foreign-conversation')
        changed.nativeInputOrigin.conversationId = '999999';
      else if (failure === 'wrong-task') changed.nativeInputOrigin.taskId = '999999';
      else if (failure === 'wrong-submission') changed.nativeInputOrigin.submissionId = 999999;
      withDb(project, (db) => {
        if (failure === 'ambiguous') {
          const columns = Object.keys(original);
          const duplicate = {
            ...original,
            attempt_id: 'ambiguous-origin',
            outcome_json: JSON.stringify({
              ...changed,
              nativeInputOrigin: { ...changed.nativeInputOrigin, requestId: 'foreign-original' },
            }),
          };
          db.prepare(
            `INSERT INTO closure_pi_attempts (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
          ).run(...columns.map((key) => duplicate[key as keyof typeof duplicate]));
        } else
          db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
            JSON.stringify(changed),
            original.attempt_id,
          );
      });
      const before = preservedFacts(project);
      const fork = await host.ports.forkNativeSession!({
        projectPath: project,
        sourceSessionId: 'source',
        targetSessionId: failure,
        entryId: point.entryId,
      });
      expect(fork.status, JSON.stringify(fork)).toBe('error');
      expect(preservedFacts(project)).toEqual(before);
      expect(calls).toHaveLength(paidCount);
      withDb(project, (db) => {
        db.prepare('DELETE FROM closure_pi_attempts WHERE attempt_id=?').run('ambiguous-origin');
        db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
          original.outcome_json,
          original.attempt_id,
        );
      });
    }
  });

  it('forks exact committed early tool entries using their durable physical input origin after cold reopen', async () => {
    const project = join(root, 'early-physical-origin');
    const calls: GatewayDispatchCall[] = [];
    let host = await openHost(project, calls, 10_000, async () => ({
      model: model.modelId,
      text: calls.length === 1 ? '' : 'native answer',
      finishReason: 'stop',
      ...(calls.length === 1
        ? { toolCalls: [{ id: 'call-early', name: 'read_note', arguments: '{}' }] }
        : {}),
      usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
    }));
    const result = await host.ports.runNativeTurn(
      turn(project, 'source', 'early-original', {
        runPlan: { planId: 'old-plan' },
        maxRounds: 3,
        tools: [
          {
            id: 'read_note',
            description: 'Owned no-effect fixture',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      }),
      async () => ({ output: 'owned note' }),
    );
    expect(result.status, JSON.stringify(result)).toBe('completed');
    const source = await history(host, project);
    const assistant = source.entries.find((entry) =>
      JSON.stringify(entry.raw).includes('"type":"toolCall"'),
    )!;
    const toolResult = source.entries.find((entry) =>
      JSON.stringify(entry.raw).includes('"toolCallId":"call-early"'),
    )!;
    expect(assistant).toBeDefined();
    expect(toolResult).toBeDefined();
    const oldBinding = withDb(project, (db) =>
      db
        .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
        .get('early-original'),
    ) as { binding_json: string };
    const oldBlock = JSON.parse(oldBinding.binding_json).runBudget;
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'later-original', { runPlan: { planId: 'later-plan' } }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    await closeHosts();
    host = await openHost(project, calls, 999999);
    const before = preservedFacts(project);
    for (const [sessionId, point] of [
      ['early-assistant-branch', assistant],
      ['early-tool-branch', toolResult],
    ] as const) {
      const fork = await host.ports.forkNativeSession!({
        projectPath: project,
        sourceSessionId: 'source',
        targetSessionId: sessionId,
        entryId: point.entryId,
      });
      expect(fork.status, JSON.stringify(fork)).toBe('ok');
    }
    expect(preservedFacts(project)).toEqual(before);
    await closeHosts();
    host = await openHost(project, calls, 999999);
    for (const sessionId of ['early-assistant-branch', 'early-tool-branch']) {
      const continued = await host.ports.runNativeTurn(
        turn(project, sessionId, sessionId),
        executeTool,
      );
      expect(continued.status, JSON.stringify(continued)).toBe('completed');
      const binding = withDb(project, (db) =>
        db
          .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
          .get(sessionId),
      ) as { binding_json: string };
      expect(JSON.parse(binding.binding_json).runBudget).toEqual(oldBlock);
    }
  });

  it('selects the exact committed fork entry budget across fresh native compaction, further turns and cold branch admission', async () => {
    const project = join(root, 'exact-after-compaction');
    const calls: GatewayDispatchCall[] = [];
    let host = await openHost(project, calls);
    setTaskSlotResolver(() => model);
    const capture = captureNativeOperation(
      {
        projectPath: project,
        roles: { contextSummary: { slot: 'review-judge', maxOutputTokens: 64 } },
        runPlan: { planId: 'fresh-maintenance' },
      },
      () => ({ ceilingTokens: 4096 }),
    );
    const historySeed = Array.from({ length: 24 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `source-${index} ` + 'clockwork '.repeat(500),
    }));
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'before-compaction', {
            history: historySeed,
            runPlan: { planId: 'source-plan' },
          }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    const firstPoint = (await history(host, project)).entries.at(-1)!.entryId;
    const compact = await host.ports.runNativeSessionCompaction!({
      projectPath: project,
      sessionId: 'source',
      requestId: 'fresh-compaction',
      capture,
      abort: new AbortController().signal,
      validateSource: () => undefined,
    });
    expect(compact.status, JSON.stringify(compact)).toBe('completed');
    if (compact.status !== 'completed') throw new Error(JSON.stringify(compact));
    expect(compact.changed).toBe(true);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'after-compaction', { operationCapture: capture }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    const lastPoint = (await history(host, project)).entries.at(-1)!.entryId;
    const bindings = withDb(
      project,
      (db) =>
        db
          .prepare(
            'SELECT request_id,binding_json FROM closure_pi_bindings WHERE conversation_id=? ORDER BY rowid',
          )
          .all(
            (
              db
                .prepare(
                  "SELECT conversation_id FROM closure_pi_session_map WHERE business_id='source'",
                )
                .get() as { conversation_id: string }
            ).conversation_id,
          ) as { request_id: string; binding_json: string }[],
    );
    const byRequest = new Map(
      bindings.map((row) => [row.request_id, JSON.parse(row.binding_json).runBudget]),
    );
    expect(new Set([...byRequest.values()].map((block) => block.budgetRef)).size).toBe(3);
    const before = preservedFacts(project);
    for (const [targetSessionId, entryId] of [
      ['old-branch', firstPoint],
      ['current-branch', lastPoint],
    ]) {
      const fork = await host.ports.forkNativeSession!({
        projectPath: project,
        sourceSessionId: 'source',
        targetSessionId,
        entryId,
      });
      expect(fork.status, JSON.stringify(fork)).toBe('ok');
    }
    expect(preservedFacts(project)).toEqual(before);
    await closeHosts();
    host = await openHost(project, calls, 999999);
    const count = calls.length;
    for (const [sessionId, sourceRequest] of [
      ['old-branch', 'before-compaction'],
      ['current-branch', 'after-compaction'],
    ]) {
      const result = await host.ports.runNativeTurn(
        turn(project, sessionId, `${sessionId}-turn`, { operationCapture: capture }),
        executeTool,
      );
      expect(result.status, JSON.stringify(result)).toBe('completed');
      const row = withDb(project, (db) =>
        db
          .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
          .get(`${sessionId}-turn`),
      ) as { binding_json: string };
      expect(JSON.parse(row.binding_json).runBudget).toEqual(byRequest.get(sourceRequest));
    }
    expect(calls).toHaveLength(count + 2);
    const preserved = preservedFacts(project) as {
      bindings: unknown[];
      attempts: unknown[];
      occurrences: unknown[];
    };
    expect(preserved.bindings.slice(0, (before as typeof preserved).bindings.length)).toEqual(
      (before as typeof preserved).bindings,
    );
    expect(preserved.attempts.slice(0, (before as typeof preserved).attempts.length)).toEqual(
      (before as typeof preserved).attempts,
    );
  });

  it('keeps raw signatures, images, tool pairing, errors and page order; creates actual native ancestry and survives reopen', async () => {
    const project = join(root, 'raw');
    const source = await seedRaw(project);
    const calls: GatewayDispatchCall[] = [];
    let host = await openHost(project, calls);
    const first = await history(host, project, 'source', 2);
    expect(first.entries.map((entry) => entry.raw)).toEqual(source.entries.slice(3));
    const second = await history(host, project, 'source', 2, first.nextCursor);
    expect(second.entries.map((entry) => entry.raw)).toEqual(source.entries.slice(1, 3));
    const before = preservedFacts(project);
    const fork = await host.ports.forkNativeSession!({
      projectPath: project,
      sourceSessionId: 'source',
      targetSessionId: 'branch',
      entryId: String(source.entries[2].id),
      sourceRevisions: { source: 'r1' },
    });
    expect(fork.status).toBe('ok');
    if (fork.status !== 'ok') throw new Error(JSON.stringify(fork));
    expect((await history(host, project, 'branch')).entries.map((entry) => entry.raw)).toEqual(
      source.entries.slice(0, 3),
    );
    const native = withDb(project, (db) =>
      JSON.parse(
        (
          db
            .prepare('SELECT record FROM conversations WHERE id = ?')
            .get(Number(fork.conversationId)) as { record: string }
        ).record,
      ),
    );
    expect(native.parent).toEqual({
      conversationId: Number(source.conversationId),
      at: source.entries[2].id,
    });
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(0);
    await closeHosts();
    host = await openHost(project, calls);
    expect((await history(host, project, 'branch')).entries.map((entry) => entry.raw)).toEqual(
      source.entries.slice(0, 3),
    );
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(0);
  });

  it('refuses missing source before native initialization; pre-abort creates no state', async () => {
    const project = join(root, 'missing');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    expect(
      await host.ports.readNativeSessionHistory!({ projectPath: project, sessionId: 'missing' }),
    ).toEqual({ status: 'error', error: 'native-session-missing' });
    expect(
      await host.ports.forkNativeSession!({
        projectPath: project,
        sourceSessionId: 'missing',
        targetSessionId: 'branch',
        entryId: '123',
      }),
    ).toEqual({ status: 'error', error: 'native-session-missing' });
    const controller = new AbortController();
    controller.abort();
    expect(
      await host.ports.forkNativeSession!({
        projectPath: project,
        sourceSessionId: 'missing',
        targetSessionId: 'branch',
        entryId: '123',
        abort: controller.signal,
      }),
    ).toEqual({ status: 'aborted' });
    expect(existsSync(dbPath(project))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('refuses foreign and business message IDs, existing targets and foreign cursors without a successful empty fork', async () => {
    const project = join(root, 'invalid');
    const source = await seedRaw(project);
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    await host.ports.recordExternalTurn({
      projectPath: project,
      sessionId: 'foreign',
      role: 'user',
      content: 'foreign native entry',
    });
    const foreign = await history(host, project, 'foreign');
    const count = withDb(project, (db) =>
      db.prepare('SELECT COUNT(*) AS n FROM conversations').get(),
    );
    for (const entryId of ['pi@message-1', '99999999', foreign.entries[0].entryId]) {
      const result = await host.ports.forkNativeSession!({
        projectPath: project,
        sourceSessionId: 'source',
        targetSessionId: 'new',
        entryId,
      });
      expect(result.status).toBe('error');
    }
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'foreign',
          entryId: String(source.entries[0].id),
        })
      ).status,
    ).toBe('error');
    const page = await history(host, project, 'source', 1);
    expect(
      (
        await host.ports.readNativeSessionHistory!({
          projectPath: project,
          sessionId: 'foreign',
          cursor: page.nextCursor,
        })
      ).status,
    ).toBe('error');
    expect(
      withDb(project, (db) => db.prepare('SELECT COUNT(*) AS n FROM conversations').get()),
    ).toEqual(count);
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'new',
          entryId: String(source.entries[0].id),
        })
      ).status,
    ).toBe('ok');
    expect((await history(host, project, 'new')).entries[0].entryId).toBe(
      String(source.entries[0].id),
    );
    expect(calls).toHaveLength(0);
  });

  it('commits exactly one native fork and mapping when two callers race for one target', async () => {
    const project = join(root, 'mapping-race');
    const source = await seedRaw(project);
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    const before = withDb(
      project,
      (db) => (db.prepare('SELECT COUNT(*) AS n FROM conversations').get() as { n: number }).n,
    );
    const input = {
      projectPath: project,
      sourceSessionId: 'source',
      targetSessionId: 'branch',
      entryId: String(source.entries.at(-1)!.id),
    };
    const results = await Promise.all([
      host.ports.forkNativeSession!(input),
      host.ports.forkNativeSession!(input),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['error', 'ok']);
    expect(
      withDb(
        project,
        (db) => (db.prepare('SELECT COUNT(*) AS n FROM conversations').get() as { n: number }).n,
      ),
    ).toBe(before + 1);
    expect((await history(host, project, 'branch')).entries.map((entry) => entry.raw)).toEqual(
      source.entries,
    );
    expect(calls).toHaveLength(0);
  });

  it.each(['actor', 'project', 'cancel', 'missing-authority', 'revision'] as const)(
    'rejects current %s drift with zero branch mutation',
    async (drift) => {
      const project = join(root, `drift-${drift}`);
      const source = await seedRaw(project);
      const calls: GatewayDispatchCall[] = [];
      const host = await openHost(project, calls);
      await history(host, project);
      withDb(project, (db) => {
        const id = source.conversationId;
        if (drift === 'actor')
          db.prepare("UPDATE closure_pi_authority SET actor = 'foreign' WHERE scope_id = ?").run(
            id,
          );
        if (drift === 'project')
          db.prepare(
            "UPDATE closure_pi_authority SET project_path = 'foreign' WHERE scope_id = ?",
          ).run(id);
        if (drift === 'cancel')
          db.prepare(
            'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1 WHERE scope_id = ?',
          ).run(id);
        if (drift === 'missing-authority')
          db.prepare('DELETE FROM closure_pi_authority WHERE scope_id = ?').run(id);
        if (drift === 'revision')
          db.prepare('UPDATE closure_pi_authority SET revisions_json = ? WHERE scope_id = ?').run(
            '{"source":"r2"}',
            id,
          );
      });
      const before = withDb(project, (db) =>
        db.prepare('SELECT COUNT(*) AS n FROM conversations').get(),
      );
      const result = await host.ports.forkNativeSession!({
        projectPath: project,
        sourceSessionId: 'source',
        targetSessionId: 'branch',
        entryId: String(source.entries[0].id),
        sourceRevisions: { source: 'r1' },
      });
      expect(result.status).toBe('error');
      expect(
        withDb(project, (db) => db.prepare('SELECT COUNT(*) AS n FROM conversations').get()),
      ).toEqual(before);
      expect(calls).toHaveLength(0);
    },
  );

  it('charges subsequent branch work to the existing original domain and refuses a current permission tightening', async () => {
    const project = join(root, 'branch-budget');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'original', { runPlan: { planId: 'plan' } }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    const source = await history(host, project);
    const before = preservedFacts(project);
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'branch',
          entryId: source.entries.at(-1)!.entryId,
        })
      ).status,
    ).toBe('ok');
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(1);
    expect(
      (await host.ports.runNativeTurn(turn(project, 'branch', 'branch-turn'), executeTool)).status,
    ).toBe('completed');
    const refs = withDb(project, (db) =>
      db
        .prepare(
          "SELECT DISTINCT json_extract(outcome_json, '$.runBudget.budgetRef') AS ref FROM closure_pi_attempts WHERE outcome_json IS NOT NULL",
        )
        .all(),
    );
    expect(refs).toHaveLength(1);
    const callsBefore = calls.length;
    withDb(project, (db) =>
      db
        .prepare("UPDATE closure_pi_authority SET permissions_json = '[]' WHERE scope_id = ?")
        .run(source.conversationId),
    );
    expect(
      (await host.ports.runNativeTurn(turn(project, 'branch', 'tightened'), executeTool)).status,
    ).toBe('error');
    expect(calls).toHaveLength(callsBefore);
  });

  it.each([
    ['auto', 'suggest'],
    ['auto', 'readonly'],
    ['suggest', 'readonly'],
  ] as const)(
    'admits a lawful %s → %s branch using the existing policy order and original domain',
    async (parentMode, branchMode) => {
      const project = join(root, `narrow-${parentMode}-${branchMode}`);
      const calls: GatewayDispatchCall[] = [];
      const host = await openHost(project, calls);
      expect(
        (
          await host.ports.runNativeTurn(
            turn(project, 'source', 'original', {
              permissionMode: parentMode,
              runPlan: { planId: 'plan' },
            }),
            executeTool,
          )
        ).status,
      ).toBe('completed');
      const source = await history(host, project);
      expect(
        (
          await host.ports.forkNativeSession!({
            projectPath: project,
            sourceSessionId: 'source',
            targetSessionId: 'branch',
            entryId: source.entries.at(-1)!.entryId,
          })
        ).status,
      ).toBe('ok');
      expect(
        (
          await host.ports.runNativeTurn(
            turn(project, 'branch', 'narrowed', { permissionMode: branchMode }),
            executeTool,
          )
        ).status,
      ).toBe('completed');
      expect(calls).toHaveLength(2);
      expect(
        withDb(project, (db) =>
          db
            .prepare(
              "SELECT DISTINCT json_extract(outcome_json, '$.runBudget.budgetRef') AS ref FROM closure_pi_attempts",
            )
            .all(),
        ),
      ).toHaveLength(1);
    },
  );

  it.each([
    ['readonly', 'execution'],
    ['suggest', 'execution'],
    ['auto', 'execution'],
    ['auto', 'unknown-mode'],
    ['auto', 'default'],
    ['default', 'suggest'],
  ] as const)(
    'refuses broader or unknown %s → %s branch grants before a new attempt',
    async (parentMode, branchMode) => {
      // 'default' is an old D2 synthetic token, deliberately not a real mode grant.
      const project = join(root, `denied-${parentMode}-${branchMode}`);
      const calls: GatewayDispatchCall[] = [];
      const host = await openHost(project, calls);
      expect(
        (
          await host.ports.runNativeTurn(
            turn(project, 'source', 'original', {
              permissionMode: parentMode,
              runPlan: { planId: 'plan' },
            }),
            executeTool,
          )
        ).status,
      ).toBe('completed');
      const source = await history(host, project);
      expect(
        (
          await host.ports.forkNativeSession!({
            projectPath: project,
            sourceSessionId: 'source',
            targetSessionId: 'branch',
            entryId: source.entries.at(-1)!.entryId,
          })
        ).status,
      ).toBe('ok');
      const before = preservedFacts(project);
      const denied = await host.ports.runNativeTurn(
        turn(project, 'branch', 'denied', { permissionMode: branchMode }),
        executeTool,
      );
      expect(denied.status).toBe('error');
      if (denied.status === 'error') expect(denied.error).toContain('policy-denied');
      expect(preservedFacts(project)).toEqual(before);
      expect(calls).toHaveLength(1);
    },
  );

  it('preserves held, unknown, settled, violation and late bytes during a fork and refuses missing/corrupt original budget facts', async () => {
    const project = join(root, 'held');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'original', { runPlan: { planId: 'plan' } }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    const source = await history(host, project);
    withDb(project, (db) => {
      const row = db.prepare('SELECT * FROM closure_pi_attempts LIMIT 1').get() as Record<
        string,
        unknown
      >;
      const outcome = JSON.parse(row.outcome_json as string);
      outcome.runBudget.state = 'held';
      delete outcome.runBudget.settledTokens;
      outcome.late = { retained: 'raw late observation' };
      db.prepare(
        'UPDATE closure_pi_attempts SET status = ?, outcome_json = ? WHERE attempt_id = ?',
      ).run('unknown', JSON.stringify(outcome), row.attempt_id);
      const columns = Object.keys(row);
      const late = {
        ...row,
        attempt_id: 'late-fixture',
        status: 'settled',
        outcome_json: JSON.stringify({
          ...JSON.parse(row.outcome_json as string),
          late: { atMs: 99 },
          runBudget: {
            ...JSON.parse(row.outcome_json as string).runBudget,
            violation: { actualTokens: 999, reservedTokens: 384, atMs: 99 },
          },
        }),
      };
      db.prepare(
        `INSERT INTO closure_pi_attempts (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
      ).run(...columns.map((column) => late[column as keyof typeof late]));
    });
    const before = preservedFacts(project);
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'branch',
          entryId: source.entries.at(-1)!.entryId,
        })
      ).status,
    ).toBe('ok');
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(1);
    withDb(project, (db) =>
      db
        .prepare('UPDATE closure_pi_bindings SET binding_json = ? WHERE conversation_id = ?')
        .run('{broken', source.conversationId),
    );
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'corrupt',
          entryId: source.entries.at(-1)!.entryId,
        })
      ).status,
    ).toBe('error');
    withDb(project, (db) =>
      db
        .prepare('DELETE FROM closure_pi_bindings WHERE conversation_id = ?')
        .run(source.conversationId),
    );
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'missing',
          entryId: source.entries.at(-1)!.entryId,
        })
      ).status,
    ).toBe('error');
    expect(calls).toHaveLength(1);
  });

  it('fences old branch generations after source cancellation and a valid new source turn, while admitting intentional new branch work', async () => {
    const project = join(root, 'ancestor-generation');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'source-original', { runPlan: { planId: 'plan' } }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    const source = await history(host, project);
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'branch',
          entryId: source.entries.at(-1)!.entryId,
        })
      ).status,
    ).toBe('ok');
    const original = turn(project, 'branch', 'branch-original');
    expect((await host.ports.runNativeTurn(original, executeTool)).status).toBe('completed');
    withDb(project, (db) =>
      db
        .prepare(
          'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1, input_revision = input_revision + 1, basis_epoch = basis_epoch + 1 WHERE scope_id = ?',
        )
        .run(source.conversationId),
    );
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'source-new-generation'),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    const before = preservedFacts(project);
    const count = calls.length;
    for (const input of [
      original,
      turn(project, 'branch', 'old-reference', {
        followUpOfRequestId: 'branch-original',
        maxRounds: 1,
      }),
    ]) {
      const rejected = await host.ports.runNativeTurn(input, executeTool);
      expect(rejected.status).toBe('error');
      if (rejected.status === 'error')
        expect(rejected.error).toContain('parent-cancel-generation-mismatch');
    }
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(count);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'branch', 'intentional-new-branch-turn'),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    expect(calls).toHaveLength(count + 1);
    const current = withDb(project, (db) =>
      db
        .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id = ?')
        .get('intentional-new-branch-turn'),
    ) as { binding_json: string };
    expect(
      JSON.parse(JSON.parse(current.binding_json).authority.revisions['closure.turn-controls'])
        .nativeParents,
    ).toEqual([{ conversationId: source.conversationId, cancelGeneration: 1 }]);
  });
});

describe('reference-only native follow-ups', () => {
  it('allows an explicitly narrower readonly follow-up from an auto original grant', async () => {
    const project = join(root, 'narrow-follow-up');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'original', {
            permissionMode: 'auto',
            runPlan: { planId: 'plan' },
          }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'nudge', {
            permissionMode: 'readonly',
            followUpOfRequestId: 'original',
            maxRounds: 1,
          }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    expect(calls).toHaveLength(2);
    expect(
      withDb(project, (db) =>
        db
          .prepare(
            "SELECT DISTINCT json_extract(outcome_json, '$.runBudget.budgetRef') AS ref FROM closure_pi_attempts",
          )
          .all(),
      ),
    ).toHaveLength(1);
  });
  it('reuses exact original domain and output cap across host reopen and plan drift; same nudge replays without another dispatch', async () => {
    const project = join(root, 'follow-up');
    const calls: GatewayDispatchCall[] = [];
    let host = await openHost(project, calls, 10_000);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'original', { runPlan: { planId: 'plan' } }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    const original = withDb(project, (db) =>
      db
        .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id = ?')
        .get('original'),
    ) as { binding_json: string };
    const block = JSON.parse(original.binding_json).runBudget;
    await closeHosts();
    host = await openHost(project, calls, 1_000_000);
    const nudge = turn(project, 'source', 'present-result', {
      followUpOfRequestId: 'original',
      userContent: 'present result',
      maxRounds: 1,
    });
    expect((await host.ports.runNativeTurn(nudge, executeTool)).status).toBe('completed');
    expect((await host.ports.runNativeTurn(nudge, executeTool)).status).toBe('completed');
    expect(calls).toHaveLength(2);
    const rows = withDb(project, (db) =>
      db.prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid').all(),
    ) as { binding_json: string }[];
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => JSON.parse(row.binding_json).runBudget)).toEqual([block, block]);
    const controls = JSON.parse(
      JSON.parse(original.binding_json).authority.revisions['closure.turn-controls'],
    );
    expect(calls[1].payload.request.maxTokens).toBe(controls.outputCapTokens);
  });

  it.each([
    'missing',
    'foreign',
    'model',
    'fallback',
    'plan',
    'cancel',
    'source',
    'controls',
    'budget',
  ] as const)('refuses %s follow-up reference/grant before a new attempt', async (failure) => {
    const project = join(root, `follow-up-${failure}`);
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'source', 'original', { runPlan: { planId: 'plan' } }),
          executeTool,
        )
      ).status,
    ).toBe('completed');
    let input = turn(project, 'source', 'nudge', { followUpOfRequestId: 'original', maxRounds: 1 });
    if (failure === 'missing') input = { ...input, followUpOfRequestId: 'not-an-original' };
    if (failure === 'foreign') input = { ...input, sessionId: 'foreign' };
    if (failure === 'model') input = { ...input, modelRef: { ...model, modelId: 'other-model' } };
    if (failure === 'fallback')
      input = { ...input, fallbacks: [{ ref: { ...model, keyId: 'other-key' } }] };
    if (failure === 'plan') input = { ...input, runPlan: { planId: 'plan' } };
    const failureKind: string = failure;
    if (failureKind === 'round-cap') input = { ...input, maxRounds: 3 };
    if (failureKind === 'cancel' || failureKind === 'source')
      withDb(project, (db) => {
        if (failureKind === 'cancel')
          db.prepare(
            'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1',
          ).run();
        else
          db.prepare('UPDATE closure_pi_authority SET revisions_json = ?').run('{"source":"r2"}');
      });
    if (failureKind === 'controls' || failureKind === 'budget' || failureKind === 'bound')
      withDb(project, (db) => {
        if (failureKind === 'bound') {
          const row = db
            .prepare('SELECT attempt_id, outcome_json FROM closure_pi_attempts LIMIT 1')
            .get() as { attempt_id: string; outcome_json: string };
          const outcome = JSON.parse(row.outcome_json);
          outcome.runBudget.bound.maxOutputTokens++;
          db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
            JSON.stringify(outcome),
            row.attempt_id,
          );
        } else {
          const row = db
            .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id = ?')
            .get('original') as { binding_json: string };
          const binding = JSON.parse(row.binding_json);
          if (failure === 'controls') delete binding.authority.revisions['closure.turn-controls'];
          else delete binding.runBudget;
          db.prepare('UPDATE closure_pi_bindings SET binding_json = ? WHERE request_id = ?').run(
            JSON.stringify(binding),
            'original',
          );
        }
      });
    const before = preservedFacts(project);
    expect((await host.ports.runNativeTurn(input, executeTool)).status).toBe('error');
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(1);
  });

  it('refuses a stale logical origin and unsupported standalone, retaining all original paid facts', async () => {
    for (const budgeted of [true, false]) {
      const project = join(root, `logical-origin-${budgeted}`);
      const calls: GatewayDispatchCall[] = [];
      const host = await openHost(project, calls);
      expect(
        (
          await host.ports.runNativeTurn(
            turn(project, 'source', 'original', budgeted ? { runPlan: { planId: 'plan' } } : {}),
            executeTool,
          )
        ).status,
      ).toBe('completed');
      if (budgeted)
        expect(
          (await host.ports.runNativeTurn(turn(project, 'source', 'new-author-turn'), executeTool))
            .status,
        ).toBe('completed');
      const before = preservedFacts(project);
      const count = calls.length;
      const result = await host.ports.runNativeTurn(
        turn(project, 'source', 'nudge', { followUpOfRequestId: 'original', maxRounds: 1 }),
        executeTool,
      );
      expect(result.status).toBe('error');
      if (result.status === 'error')
        expect(result.error).toContain(budgeted ? 'original-stale' : 'original-budget-unsupported');
      expect(preservedFacts(project)).toEqual(before);
      expect(calls).toHaveLength(count);
    }
  });
});

describe('passive cancelled-session author presentation witness', () => {
  it('displays an untouched fork through exact readable ancestors without minting an own execution permission', async () => {
    const project = join(root, 'passive-never-admitted');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    const first = await host.ports.runNativeTurn(
      turn(project, 'source', 'first', { runPlan: { planId: 'owned-branch' } }),
      executeTool,
    );
    if (first.status !== 'completed') throw new Error('fixture source failed');
    const fork = await host.ports.forkNativeSession!({
      projectPath: project,
      sourceSessionId: 'source',
      targetSessionId: 'untouched',
      entryId: first.answerEntryId!,
    });
    if (fork.status !== 'ok') throw new Error(JSON.stringify(fork));
    const read = () =>
      withDb(project, (db) =>
        readNativeSessionPresentationWitness(
          {
            getSync: <T>(sql: string, ...params: readonly unknown[]) =>
              db.prepare(sql).get(...params) as T | undefined,
            allSync: <T>(sql: string, ...params: readonly unknown[]) =>
              db.prepare(sql).all(...params) as T[],
          },
          { projectPath: project, sessionId: 'untouched', actor: 'desktop-main' },
        ),
      );
    const before = preservedFacts(project);
    const own = withDb(project, (db) =>
      db
        .prepare(
          "SELECT permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        )
        .get(fork.conversationId),
    );
    expect(own).toEqual({ permissions_json: '[]' });
    expect(read()).toMatchObject({ status: 'accepted' });
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(1);
    await host.ports.runNativeTurn(
      turn(project, 'untouched', 'a-real-new-author-turn'),
      executeTool,
    );
    withDb(project, (db) =>
      db
        .prepare(
          "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
        )
        .run(fork.conversationId),
    );
    expect(read()).toMatchObject({
      status: 'rejected',
      reason: 'native-author-presentation-read-denied',
    });
    expect(calls).toHaveLength(2);
  });

  it('reads only the exact cold branch cutoff, preserves cancellation and rejects foreign or corrupt anchors', async () => {
    const project = join(root, 'passive-author-branch');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    const source = await host.ports.runNativeTurn(
      turn(project, 'source', 'source-first', { runPlan: { planId: 'branch-fixture' } }),
      executeTool,
    );
    expect(source.status).toBe('completed');
    if (source.status !== 'completed') throw new Error('fixture source failed');
    const sourceHistory = await history(host, project, 'source');
    const fork = await host.ports.forkNativeSession!({
      projectPath: project,
      sourceSessionId: 'source',
      targetSessionId: 'branch',
      entryId: source.answerEntryId!,
    });
    expect(fork.status, JSON.stringify(fork)).toBe('ok');
    await host.ports.runNativeTurn(turn(project, 'branch', 'branch-first'), executeTool);
    await host.ports.runNativeTurn(
      turn(project, 'source', 'source-later', { runPlan: { planId: 'branch-fixture' } }),
      executeTool,
    );
    withDb(project, (db) =>
      db
        .prepare(
          "UPDATE closure_pi_authority SET cancelled=1,cancel_generation=cancel_generation+1 WHERE scope='conversation'",
        )
        .run(),
    );
    await closeHosts();
    const before = preservedFacts(project);
    const db = new Database(dbPath(project), { readonly: true });
    const reader: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'> = {
      getSync: <T>(sql: string, ...params: readonly unknown[]) =>
        db.prepare(sql).get(...params) as T | undefined,
      allSync: <T>(sql: string, ...params: readonly unknown[]) =>
        db.prepare(sql).all(...params) as T[],
    };
    try {
      const witness = readNativeSessionPresentationWitness(reader, {
        projectPath: project,
        sessionId: 'branch',
        actor: 'desktop-main',
      });
      expect(witness, JSON.stringify(witness)).toMatchObject({
        status: 'accepted',
        ancestry: [
          { conversationId: expect.any(String) },
          { conversationId: sourceHistory.conversationId, cutoffEntryId: source.answerEntryId },
        ],
      });
      expect(
        readNativeSessionPresentationWitness(reader, {
          projectPath: project,
          sessionId: 'branch',
          actor: 'foreign',
        }).status,
      ).toBe('rejected');
      expect(
        readNativeSessionPresentationWitness(reader, {
          projectPath: 'foreign',
          sessionId: 'branch',
          actor: 'desktop-main',
        }).status,
      ).toBe('rejected');
    } finally {
      db.close();
    }
    expect(preservedFacts(project)).toEqual(before);
    expect(calls).toHaveLength(3);
    withDb(project, (db) => {
      const row = db
        .prepare(
          "SELECT c.id,c.record FROM conversations c JOIN closure_pi_session_map m ON CAST(c.id AS TEXT)=m.conversation_id WHERE m.business_id='branch'",
        )
        .get() as { id: number; record: string };
      const record = JSON.parse(row.record);
      record.parent.at = Number.MAX_SAFE_INTEGER;
      db.prepare('UPDATE conversations SET record=? WHERE id=?').run(
        JSON.stringify(record),
        row.id,
      );
    });
    const damaged = new Database(dbPath(project), { readonly: true });
    try {
      const corruptReader: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'> = {
        getSync: <T>(sql: string, ...params: readonly unknown[]) =>
          damaged.prepare(sql).get(...params) as T | undefined,
        allSync: <T>(sql: string, ...params: readonly unknown[]) =>
          damaged.prepare(sql).all(...params) as T[],
      };
      expect(
        readNativeSessionPresentationWitness(corruptReader, {
          projectPath: project,
          sessionId: 'branch',
          actor: 'desktop-main',
        }).status,
      ).toBe('rejected');
    } finally {
      damaged.close();
    }
  });
});
