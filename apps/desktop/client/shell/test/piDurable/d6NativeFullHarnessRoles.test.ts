import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import type {
  PiNativeChildInput,
  PiNativeOccurrenceContext,
  PiNativeOperationRef,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => {
  const noCreds = () => {
    throw new Error('no credentials');
  };
  return {
    encrypt: noCreds,
    decrypt: noCreds,
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveSummaryModel: () => null,
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
    handleGenerateText: async () => {
      throw new Error('no provider');
    },
    handleGenerateTextStream: async () => {
      throw new Error('no provider');
    },
  })),
);
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  captureNativeOperation,
  captureNativeAuthorOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { currentNativeToolOccurrence } from '../../main/runtime/piDurable/nativeOperationTool';
import { rmBestEffort } from './piDurableFixture';
const root = mkdtempSync(join(tmpdir(), 'native-full-roles-'));
const hosts: ClosureDialogueHost[] = [];
const ref = (key: string) => ({ keyId: key, modelId: `model-${key}` });
const lookup: PiNativeToolSpec = {
  id: 'lookup',
  description: 'Read local fixture',
  parametersJson: { type: 'object' },
  manifestRevision: 'lookup-v1',
};
const emotion: PiNativeToolSpec = {
  id: 'emotion_curve_update',
  description: 'Write emotion fixture',
  parametersJson: { type: 'object' },
  manifestRevision: 'emotion-v1',
};
const world: PiNativeToolSpec = {
  id: 'write_world_events',
  description: 'Write world fixture',
  parametersJson: { type: 'object' },
  manifestRevision: 'world-v1',
};
const readChapter: PiNativeToolSpec = {
  id: 'chapter_read',
  description: 'Read chapter fixture',
  parametersJson: { type: 'object' },
  manifestRevision: 'read-v1',
};
const writeChapter: PiNativeToolSpec = {
  id: 'write_chapter',
  description: 'Start chapter fixture',
  parametersJson: { type: 'object' },
  manifestRevision: 'chapter-v1',
};
const roles = {
  plan: { slot: 'plan-review' as const, permissionMode: 'auto', toolCandidates: [], maxRounds: 1 },
  'writer-draft': {
    slot: 'writer-draft' as const,
    permissionMode: 'readonly',
    toolCandidates: [lookup],
    maxRounds: 5,
  },
  'writer-selfcheck': {
    slot: 'writer-selfcheck' as const,
    permissionMode: 'readonly',
    toolCandidates: [lookup],
    maxRounds: 5,
  },
  'chain-mutation': {
    slot: 'writer-draft' as const,
    permissionMode: 'auto',
    toolCandidates: [world, readChapter],
    maxRounds: 1,
  },
};
afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
});
afterAll(() => rmBestEffort(root));
async function fixture(name: string, mode: 'writer' | 'director' = 'writer') {
  const project = join(root, name);
  mkdirSync(project, { recursive: true });
  allowPath(project);
  const calls: GatewayDispatchCall[] = [];
  setTaskSlotResolver((slot) => ({
    ...ref(
      slot === 'plan-review'
        ? 'plan'
        : slot === 'writer-selfcheck'
          ? 'check'
          : slot === 'dispatch'
            ? 'director'
            : 'writer',
    ),
    thinking: 'off',
  }));
  let writerRounds = 0;
  let directorRounds = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      await currentNativePreparationContext()?.assertCurrent();
      calls.push(call);
      const key = call.payload.ref.keyId;
      const tool =
        key === 'writer' && mode === 'writer' && writerRounds++ === 0
          ? lookup.id
          : key === 'leader'
            ? 'write_chapter'
            : key === 'director' && directorRounds++ === 0
              ? emotion.id
              : undefined;
      return {
        model: call.payload.ref.modelId,
        text: tool === undefined ? `done-${key}` : '',
        finishReason: tool === undefined ? 'stop' : 'tool_use',
        ...(tool === undefined
          ? {}
          : { toolCalls: [{ id: `tool-${key}`, name: tool, arguments: '{}' }] }),
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  for (const key of ['plan', 'writer', 'check', 'director', 'leader'])
    gateway.setModelHardLimits(key, `model-${key}`, {
      version: 1,
      provenance: 'scripted-installed-native-full-role-bound',
      contextWindow: 512,
      maxOutputTokens: 128,
    });
  const open = async () => {
    const host = await openClosureDialogueHost({
      projectPath: project,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 20_000 }) },
    });
    hosts.push(host);
    return host;
  };
  const host = await open();
  const capture = captureNativeOperation(
    { projectPath: project, roles, runPlan: { planId: 'finite' } },
    () => ({ ceilingTokens: 20_000 }),
  );
  const start = () =>
    host.ports.runNativeOperationRoot!({
      projectPath: project,
      source: 'chapter-chain',
      invocationKey: 'author-action',
      attempt: 1,
      rootCallKey: 'plan#1',
      capture,
      role: 'plan',
      userContent: 'real first plan',
      sourceRevisions: { basis: 'original' },
    });
  return { project, host, gateway, calls, capture, start, open };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const child = (
  f: Fixture,
  operation: PiNativeOperationRef,
  extra: Partial<PiNativeChildInput> = {},
): PiNativeChildInput => ({
  projectPath: f.project,
  parentSessionId: 'business-stub',
  childSessionId: 'writer-session',
  requestId: 'writer:turn:1',
  role: 'writer',
  operation: {
    ref: operation,
    role: 'writer-draft',
    source: 'chapter-chain',
    invocationKey: 'writer:turn:1',
    attempt: 1,
  },
  systemPrompt: 'full writer',
  taskPrompt: 'write with lookup',
  tools: [lookup],
  toolCandidates: [lookup],
  resolveTools: () => [lookup],
  permissionMode: 'readonly',
  maxRounds: 5,
  abort: new AbortController().signal,
  ...extra,
});
const worldTarget = (before: string, after: string) => ({
  kind: 'world-project' as const,
  projectId: 'fixture-world',
  before: { valueSha256: before.repeat(64) },
  after: { valueSha256: after.repeat(64) },
});
const confirmed = (context: PiNativeOccurrenceContext, mutation: unknown) => ({
  output: 'applied',
  metadata: {
    nativeChapterSourceMutation: mutation,
    nativeLeafDisposition: {
      status: 'confirmed',
      evidence: {
        kind: 'native-chapter-source-mutation',
        version: 1,
        operation: context.operation,
        occurrenceKey: context.occurrenceKey,
        toolId: context.toolId,
        paramsHash: context.paramsHash,
        manifestRevision: context.manifestRevision,
        mutation,
      },
    },
  },
});
const withDb = <T>(project: string, run: (db: Database.Database) => T): T => {
  const db = new Database(join(project, '.closure/runtime/pi-durable.sqlite'));
  try {
    return run(db);
  } finally {
    db.close();
  }
};
describe('full native configured roles and exact local scopes', () => {
  it('runs full tools, preserves history on a distinct role turn, and cold replays without another effect', async () => {
    const f = await fixture('full-tools');
    const original = await f.start();
    let tools = 0;
    const first = await f.host.ports.runNativeChild(child(f, original.operation), async () => {
      tools++;
      return { output: 'lookup result' };
    });
    expect(first.status).toBe('completed');
    expect(tools).toBe(1);
    expect(f.calls).toHaveLength(3);
    const check = await f.host.ports.runNativeChild(
      child(f, original.operation, {
        requestId: 'writer:turn:2',
        taskPrompt: 'check prior writing',
        operation: {
          ref: original.operation,
          role: 'writer-selfcheck',
          source: 'chapter-chain',
          invocationKey: 'writer:turn:2',
          attempt: 1,
        },
      }),
      async () => ({ output: 'unused' }),
    );
    expect(check.status).toBe('completed');
    expect(f.calls.at(-1)?.payload.ref).toEqual(ref('check'));
    expect(JSON.stringify(f.calls.at(-1)?.payload.request.messages)).toContain('lookup result');
    expect(f.calls.every((call) => call.payload.request.maxTokens === 128)).toBe(true);
    await f.host.close();
    const cold = await f.open();
    const before = f.calls.length;
    const replay = await cold.ports.runNativeChild(
      child(f, original.operation, {
        requestId: 'writer:turn:2',
        taskPrompt: 'check prior writing',
        operation: {
          ref: original.operation,
          role: 'writer-selfcheck',
          source: 'chapter-chain',
          invocationKey: 'writer:turn:2',
          attempt: 1,
        },
      }),
      async () => {
        throw new Error('replay must not execute tools');
      },
    );
    expect(replay).toMatchObject({ status: 'completed', content: 'done-check' });
    expect(f.calls).toHaveLength(before);
  });
  it('refuses widened candidates, permission and missing source callbacks before new paid work', async () => {
    const f = await fixture('refusals');
    const original = await f.start();
    const manifest = await f.host.ports.runNativeChild(
      child(f, original.operation, {
        tools: [world],
        toolCandidates: [world],
        resolveTools: () => [world],
      }),
      async () => ({ output: 'never' }),
    );
    expect(manifest).toMatchObject({
      status: 'error',
      error: 'native-child-role-manifest-mismatch',
    });
    expect(
      await f.host.ports.runNativeChild(
        child(f, original.operation, { permissionMode: 'execution' }),
        async () => ({ output: 'never' }),
      ),
    ).toMatchObject({ status: 'error', error: 'native-child-role-permission-exceeded' });
    expect(f.calls).toHaveLength(1);
  });
  it('cancels only a real local chapter root and its full-harness descendants', async () => {
    const f = await fixture('local-cancel');
    const original = await f.start();
    const local = await f.host.ports.runNativeOperationOneShot!({
      operation: original.operation,
      role: 'plan',
      source: 'chapter-chain',
      invocationKey: 'chapter:one',
      attempt: 1,
      userContent: 'real local chapter plan',
    });
    const other = await f.host.ports.runNativeOperationOneShot!({
      operation: original.operation,
      role: 'plan',
      source: 'chapter-chain',
      invocationKey: 'chapter:two',
      attempt: 1,
      userContent: 'real other chapter plan',
    });
    expect(local.operation).toBeDefined();
    await f.host.ports.runNativeChild(child(f, local.operation!), async () => ({ output: 'read' }));
    await f.host.ports.cancelNativeOperation!({ operation: local.operation! });
    await expect(
      f.host.ports.runNativeOperationOneShot!({
        operation: local.operation!,
        role: 'plan',
        source: 'chapter-chain',
        invocationKey: 'late',
        attempt: 1,
        userContent: 'late',
      }),
    ).rejects.toThrow(/cancelled/);
    expect(
      (
        await f.host.ports.runNativeOperationOneShot!({
          operation: other.operation!,
          role: 'plan',
          source: 'chapter-chain',
          invocationKey: 'other:next',
          attempt: 1,
          userContent: 'lawful other',
        })
      ).content,
    ).toBe('done-plan');
  });
  it('binds the first actual full Director before paid work and reconciles its own source write', async () => {
    const f = await fixture('director-first', 'director');
    let bound: PiNativeOperationRef | undefined;
    let writes = 0;
    let directorResult: unknown;
    let executionKey: string | undefined;
    const capture = captureNativeAuthorOperation(
      {
        projectPath: f.project,
        permissionMode: 'auto',
        tools: [writeChapter],
        roleToolCandidates: { director: [emotion], ['chain-mutation']: [world] },
      },
      { planId: 'finite' },
      () => ({ ceilingTokens: 20_000 }),
    );
    const source = async () => {
      if (bound === undefined) return;
      const receipts = await f.host.ports.readNativeOperationSourceReceipts!({
        operation: bound,
        expectedSourceRevisions: { basis: 'director-original' },
      });
      if (writes > 0)
        expect(receipts.some((receipt) => receipt.kind === 'native-chapter-source-mutation')).toBe(
          true,
        );
    };
    const parent = await f.host.ports.runNativeTurn(
      {
        projectPath: f.project,
        sessionId: 'ordinary-book',
        requestId: 'ordinary:author',
        operationCapture: capture,
        userContent: 'write chapter',
        tools: [writeChapter],
        toolCandidates: [writeChapter],
        resolveTools: () => [writeChapter],
        modelRef: ref('leader'),
        permissionMode: 'auto',
        maxRounds: 1,
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async (call) => {
        executionKey = `chapter:ordinary-book:leaf:${call.sourceMessageId}:${call.callIndex}:${call.callId}`;
        const result = await f.host.ports.runNativeChild(
          {
            projectPath: f.project,
            parentSessionId: 'ordinary-book',
            childSessionId: 'director-local',
            requestId: 'director:turn:1',
            role: 'director',
            systemPrompt: 'director first',
            taskPrompt: 'direct and apply emotion',
            operation: {
              ref: {
                projectPath: f.project,
                sessionId: 'ordinary-book',
                originalRequestId: 'ordinary:author',
              },
              role: 'director',
              source: 'chapter-chain',
              invocationKey: executionKey,
              attempt: 1,
              localRoot: true,
              sourceRevisions: { basis: 'director-original' },
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
              validateSource: source,
              onOperationBound: (operation) => {
                bound = operation;
              },
            },
            tools: [emotion],
            toolCandidates: [emotion],
            resolveTools: () => [emotion],
            permissionMode: 'auto',
            maxRounds: 5,
            abort: new AbortController().signal,
          },
          async () => {
            expect(bound).toBeDefined();
            const context = currentNativeToolOccurrence()!;
            await context.assertCurrent();
            await context.assertCurrent();
            context.markEffectStarted();
            writes++;
            const mutation = {
              version: 1,
              targets: [
                {
                  kind: 'creative-field',
                  field: 'emotion_curve',
                  before: {
                    fieldVersion: 0,
                    valueSha256: 'a'.repeat(64),
                    locked: false,
                    present: false,
                  },
                  after: {
                    fieldVersion: 1,
                    valueSha256: 'b'.repeat(64),
                    locked: false,
                    present: true,
                  },
                },
              ],
            };
            await context.recordSourceMutation(mutation);
            return confirmed(context, mutation);
          },
        );
        directorResult = result;
        expect(result.status, JSON.stringify(result)).toBe('completed');
        expect(result).toMatchObject({ operation: bound });
        return { output: 'chapter complete', terminal: true };
      },
    );
    expect(parent.status, JSON.stringify({ parent, directorResult })).toBe('completed');
    expect(writes).toBe(1);
    expect(f.calls.map((call) => call.payload.ref.keyId)).toEqual([
      'leader',
      'director',
      'director',
    ]);
    expect(executionKey).toBeDefined();
    expect(
      await f.host.ports.readNativeOperation!({
        projectPath: f.project,
        source: 'chapter-chain',
        invocationKey: executionKey!,
        attempt: 1,
      }),
    ).toEqual(bound);
    const receipts = await f.host.ports.readNativeOperationSourceReceipts!({ operation: bound! });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].operation).toEqual(bound);
    expect(receipts[0].operation.sessionId).not.toBe('ordinary-book');
  });
  it.each(['memo-request', 'call-arguments'] as const)(
    'refuses a configured role with corrupted %s before child paid work',
    async (corruption) => {
      const f = await fixture(`director-${corruption}`, 'director');
      let bound = false;
      let result: unknown;
      const capture = captureNativeAuthorOperation(
        {
          projectPath: f.project,
          permissionMode: 'auto',
          tools: [writeChapter],
          roleToolCandidates: { director: [emotion] },
        },
        { planId: 'finite' },
        () => ({ ceilingTokens: 20_000 }),
      );
      const parent = await f.host.ports.runNativeTurn(
        {
          projectPath: f.project,
          sessionId: 'ordinary-book',
          requestId: 'ordinary:author',
          operationCapture: capture,
          userContent: 'write chapter',
          tools: [writeChapter],
          toolCandidates: [writeChapter],
          resolveTools: () => [writeChapter],
          modelRef: ref('leader'),
          permissionMode: 'auto',
          maxRounds: 1,
          abort: new AbortController().signal,
          onEvent: () => {},
        },
        async (call) => {
          withDb(f.project, (db) => {
            const entry = JSON.parse(
              (
                db
                  .prepare('SELECT record FROM entries WHERE id=?')
                  .get(Number(call.sourceMessageId.slice(3))) as { record: string }
              ).record,
            ) as { byTaskId: number };
            const generation = JSON.parse(
              (
                db.prepare('SELECT record FROM tasks WHERE id=?').get(entry.byTaskId) as {
                  record: string;
                }
              ).record,
            ) as {
              memos: Record<string, { requestId: string }>;
              state: { checkpoint: { tools: number[] } };
            };
            if (corruption === 'memo-request') {
              generation.memos['closure.preparation-origin'].requestId =
                'unrelated-original-request';
              db.prepare('UPDATE tasks SET record=? WHERE id=?').run(
                JSON.stringify(generation),
                entry.byTaskId,
              );
            } else {
              const toolId = generation.state.checkpoint.tools[0];
              const tool = JSON.parse(
                (
                  db.prepare('SELECT record FROM tasks WHERE id=?').get(toolId) as {
                    record: string;
                  }
                ).record,
              ) as { state: { checkpoint: { arguments: unknown } } };
              tool.state.checkpoint.arguments = { changed: true };
              db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(tool), toolId);
            }
          });
          result = await f.host.ports.runNativeChild(
            {
              projectPath: f.project,
              parentSessionId: 'ordinary-book',
              childSessionId: 'director-local',
              requestId: 'director:turn:1',
              role: 'director',
              systemPrompt: 'director',
              taskPrompt: 'must not dispatch',
              operation: {
                ref: {
                  projectPath: f.project,
                  sessionId: 'ordinary-book',
                  originalRequestId: 'ordinary:author',
                },
                role: 'director',
                source: 'chapter-chain',
                invocationKey: 'chapter:corrupt',
                attempt: 1,
                localRoot: true,
                toolOccurrence: {
                  kind: 'live-tool',
                  sourceMessageId: call.sourceMessageId,
                  callId: call.callId,
                  callIndex: call.callIndex,
                  toolName: call.toolName,
                },
                onOperationBound: () => {
                  bound = true;
                },
              },
              tools: [emotion],
              toolCandidates: [emotion],
              resolveTools: () => [emotion],
              permissionMode: 'auto',
              maxRounds: 5,
              abort: new AbortController().signal,
            },
            async () => {
              throw new Error('corrupt origin must not execute tools');
            },
          );
          return { output: 'precisely refused', terminal: true };
        },
      );
      expect(parent.status).toBe('completed');
      expect(result).toEqual({
        status: 'error',
        error:
          corruption === 'memo-request'
            ? 'native-one-shot-original-live-origin-memo-mismatch'
            : 'native-one-shot-original-live-call-arguments-mismatch',
      });
      expect(bound).toBe(false);
      expect(f.calls.map((call) => call.payload.ref.keyId)).toEqual(['leader']);
    },
  );
});
describe('actual existing native source occurrence records', () => {
  it('retains two causal partial targets, exposes them only to its live own guard, and keeps unknown after failure', async () => {
    const f = await fixture('partial');
    const original = await f.start();
    let writes = 0;
    const input = {
      operation: original.operation,
      role: 'chain-mutation' as const,
      invocationKey: 'world:unit',
      toolId: world.id,
      params: { version: 1 },
    };
    const validateSource = async () => {
      await f.host.ports.readNativeOperationSourceReceipts!({
        operation: original.operation,
        expectedSourceRevisions: { basis: 'original' },
      });
    };
    await expect(
      f.host.ports.runNativeOperationTool!({ ...input, validateSource }, async () => {
        const context = currentNativeToolOccurrence()!;
        await context.assertCurrent();
        await context.assertCurrent();
        context.markEffectStarted();
        writes++;
        await context.recordSourceMutation({ version: 1, targets: [worldTarget('a', 'b')] });
        await context.assertCurrent();
        context.markEffectStarted();
        writes++;
        await context.recordSourceMutation({ version: 1, targets: [worldTarget('b', 'c')] });
        await context.assertCurrent();
        throw new Error('after two actual writes');
      }),
    ).rejects.toThrow('after two actual writes');
    expect(writes).toBe(2);
    const row = withDb(
      f.project,
      (db) =>
        db
          .prepare(
            "SELECT status,evidence_json,result_json FROM closure_pi_occurrences WHERE origin='native-operation-tool'",
          )
          .get() as { status: string; evidence_json: string; result_json: string },
    );
    expect(row.status).toBe('unknown');
    expect(JSON.parse(row.evidence_json).mutation.targets[0]).toEqual(worldTarget('a', 'c'));
    expect(JSON.parse(row.result_json).metadata.nativeChapterPartialTransitions).toHaveLength(2);
    await expect(
      f.host.ports.readNativeOperationSourceReceipts!({ operation: original.operation }),
    ).rejects.toThrow(/unknown|unfinished|occurrence-unsettled/);
    await expect(
      f.host.ports.runNativeOperationTool!(input, async () => {
        writes++;
        return {};
      }),
    ).rejects.toThrow(/in-flight/);
    expect(writes).toBe(2);
    const before = f.calls.length;
    await expect(
      f.host.ports.runNativeOperationOneShot!({
        operation: original.operation,
        role: 'plan',
        source: 'chapter-chain',
        invocationKey: 'after:unknown',
        attempt: 1,
        userContent: 'must not pay',
      }),
    ).rejects.toThrow(/effect-unknown/);
    expect(f.calls).toHaveLength(before);
  });
  it('replays confirmed mutations with full JSON and refuses source mismatch or cancellation before another writer', async () => {
    const f = await fixture('confirmed');
    const original = await f.start();
    let writes = 0;
    const input = {
      operation: original.operation,
      role: 'chain-mutation' as const,
      invocationKey: 'world:once',
      toolId: world.id,
      params: { version: 1 },
    };
    const execute = async (context: PiNativeOccurrenceContext) => {
      const current = currentNativeToolOccurrence()!;
      await current.assertCurrent();
      current.markEffectStarted();
      writes++;
      const mutation = { version: 1, targets: [worldTarget('a', 'b')] };
      await current.recordSourceMutation(mutation);
      return { ...confirmed(context, mutation), extra: { full: ['json', 1] } };
    };
    const actual = await f.host.ports.runNativeOperationTool!(input, execute);
    await f.host.close();
    const cold = await f.open();
    expect(await cold.ports.runNativeOperationTool!(input, execute)).toEqual(actual);
    expect(writes).toBe(1);
    await expect(
      cold.ports.readNativeOperationSourceReceipts!({
        operation: original.operation,
        expectedSourceRevisions: { basis: 'changed' },
      }),
    ).rejects.toThrow(/basis-mismatch/);
    await cold.ports.cancelNativeOperation!({ operation: original.operation });
    await expect(
      cold.ports.runNativeOperationTool!({ ...input, invocationKey: 'late' }, execute),
    ).rejects.toThrow(/cancelled/);
    expect(writes).toBe(1);
  });
  it('retains the actual first partial write after cancellation and refuses the next target', async () => {
    const f = await fixture('cancel-partial');
    const original = await f.start();
    let writes = 0;
    await expect(
      f.host.ports.runNativeOperationTool!(
        {
          operation: original.operation,
          role: 'chain-mutation',
          invocationKey: 'cancel:after:first',
          toolId: world.id,
          params: {},
        },
        async () => {
          const context = currentNativeToolOccurrence()!;
          await context.assertCurrent();
          context.markEffectStarted();
          writes++;
          await context.recordSourceMutation({ version: 1, targets: [worldTarget('a', 'b')] });
          await f.host.ports.cancelNativeOperation!({ operation: original.operation });
          await context.assertCurrent();
          context.markEffectStarted();
          writes++;
          return {};
        },
      ),
    ).rejects.toThrow(/cancelled/);
    expect(writes).toBe(1);
    const row = withDb(
      f.project,
      (db) =>
        db
          .prepare(
            "SELECT status,evidence_json FROM closure_pi_occurrences WHERE origin='native-operation-tool'",
          )
          .get() as { status: string; evidence_json: string },
    );
    expect(row.status).toBe('unknown');
    expect(JSON.parse(row.evidence_json).mutation.targets[0]).toEqual(worldTarget('a', 'b'));
  });
  it('refuses current external source drift before a writer or new native leaf intent', async () => {
    const f = await fixture('prewrite-drift');
    const original = await f.start();
    let writes = 0;
    await expect(
      f.host.ports.runNativeOperationTool!(
        {
          operation: original.operation,
          role: 'chain-mutation',
          invocationKey: 'drift:before',
          toolId: world.id,
          params: {},
          validateSource: async () => {
            throw new Error('current-external-source-drift');
          },
        },
        async () => {
          writes++;
          return {};
        },
      ),
    ).rejects.toThrow('current-external-source-drift');
    expect(writes).toBe(0);
    expect(
      withDb(
        f.project,
        (db) =>
          (db.prepare('SELECT count(*) n FROM closure_pi_occurrences').get() as { n: number }).n,
      ),
    ).toBe(0);
  });
  it('qualifies actual same-buffer chapter read and derives delivered bytes without granting writes', async () => {
    const f = await fixture('read');
    const original = await f.start();
    mkdirSync(join(f.project, 'novel'), { recursive: true });
    writeFileSync(join(f.project, 'novel/1.md'), 'actual chapter bytes\n');
    await f.host.ports.runNativeOperationTool!(
      {
        operation: original.operation,
        role: 'chain-mutation',
        invocationKey: 'read:one',
        toolId: readChapter.id,
        params: { chapterId: 'one' },
      },
      async (context) => {
        await context.assertCurrent();
        const bytes = readFileSync(join(f.project, 'novel/1.md'));
        const read = {
          version: 1,
          chapterId: 'one',
          relativePath: 'novel/1.md',
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
        return {
          output: bytes.toString('utf8'),
          metadata: {
            nativeChapterSourceRead: read,
            nativeLeafDisposition: {
              status: 'confirmed',
              evidence: {
                kind: 'native-chapter-source-read',
                version: 1,
                operation: context.operation,
                occurrenceKey: context.occurrenceKey,
                toolId: context.toolId,
                paramsHash: context.paramsHash,
                manifestRevision: context.manifestRevision,
                read,
              },
            },
          },
        };
      },
    );
    const receipts = await f.host.ports.readNativeOperationSourceReceipts!({
      operation: original.operation,
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      kind: 'native-chapter-source-read',
      delivered: { bytes: 21 },
    });
  });
});
