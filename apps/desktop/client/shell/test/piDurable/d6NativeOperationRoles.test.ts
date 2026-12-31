import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, type ConversationId } from '@earendil-works/pi-durable';
import type {
  PiNativeOperationOneShotInput,
  PiNativeOperationRootInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
const captured = vi.hoisted(() => ({
  runtime: undefined as ClosurePiDurableRuntime | undefined,
  coalescing: false,
  defaultRef: { keyId: 'configured-default', modelId: 'configured-default-model' },
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime({
        ...options,
        ...(captured.coalescing
          ? { settings: { ...options.settings, steeringMode: 'all', followUpMode: 'all' } }
          : {}),
      });
      captured.runtime = runtime;
      return runtime;
    },
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...(ref.keyId === 'default' ? captured.defaultRef : ref),
      protocol: 'openai-compatible',
    }),
    handleGenerateText: async () => {
      throw new Error('real model dispatch unavailable in fixture');
    },
    handleGenerateTextStream: async () => {
      throw new Error('real model dispatch unavailable in fixture');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credential fixture unavailable');
  },
  decrypt: () => {
    throw new Error('credential fixture unavailable');
  },
}));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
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
  readNativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { rmBestEffort } from './piDurableFixture';
const root = mkdtempSync(join(tmpdir(), 'native-operation-roles-'));
const hosts: ClosureDialogueHost[] = [];
const fixtureActor = 'native-operation-fixture-main';
const ref = (key: string) => ({ keyId: key, modelId: `model-${key}` });
const extract = ref('extract');
const review = ref('review');
const writer = ref('writer');
const roles = {
  extraction: {
    slot: 'extraction' as const,
    maxOutputTokens: 64,
    generation: { responseMode: 'json' as const, temperature: 0 },
  },
  judge: {
    slot: 'review-judge' as const,
    maxOutputTokens: 128,
    generation: { responseMode: 'json' as const, temperature: 0.2 },
  },
  draft: {
    slot: 'writer-draft' as const,
    maxOutputTokens: 256,
    generation: { responseMode: 'stream' as const, temperature: 0.3 },
  },
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const withDb = <T>(project: string, read: (db: Database.Database) => T): T => {
  const db = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'));
  try {
    return read(db);
  } finally {
    db.close();
  }
};
async function fixture(
  name: string,
  options: {
    ceiling?: number;
    beforePhysical?: (call: GatewayDispatchCall) => Promise<void>;
    unknownRoot?: boolean;
    toolRounds?: boolean;
  } = {},
) {
  const project = join(root, name);
  const calls: GatewayDispatchCall[] = [];
  setTaskSlotResolver((slot) =>
    slot === 'extraction'
      ? { ...extract, thinking: 'off' }
      : slot === 'review-judge'
        ? { ...review, thinking: 'high' }
        : { ...writer, thinking: 'off' },
  );
  const capture = captureNativeOperation(
    { projectPath: project, roles, runPlan: { planId: 'original-plan' } },
    () => ({ ceilingTokens: options.ceiling ?? 10_000 }),
  );
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      await options.beforePhysical?.(call);
      await currentNativePreparationContext()?.assertCurrent();
      calls.push(call);
      return {
        model: call.payload.ref.modelId,
        text: options.toolRounds && calls.length === 1 ? '' : `answer-${call.payload.ref.keyId}`,
        finishReason: options.toolRounds && calls.length === 1 ? 'tool_use' : 'stop',
        ...(options.toolRounds && calls.length === 1
          ? { toolCalls: [{ id: 'lookup-1', name: 'lookup', arguments: '{}' }] }
          : {}),
        ...(options.unknownRoot && calls.length === 1
          ? {}
          : { usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 } }),
      };
    },
  });
  for (const model of [extract, review, writer])
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'configured-operation-native-fixture',
      contextWindow: 256,
      maxOutputTokens: 256,
    });
  const open = async () => {
    const host = await openClosureDialogueHost({
      projectPath: project,
      actor: fixtureActor,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: options.ceiling ?? 10_000 }) },
    });
    hosts.push(host);
    return host;
  };
  const host = await open();
  const input = (extra: Partial<PiNativeOperationRootInput> = {}): PiNativeOperationRootInput => ({
    projectPath: project,
    source: 'decon-operation',
    invocationKey: 'author-action',
    attempt: 1,
    rootCallKey: 'first-call#1',
    capture,
    role: 'extraction',
    systemPrompt: 'extract system',
    userContent: 'actual first extraction',
    sourceRevisions: { material: 'fingerprint-1' },
    ...extra,
  });
  const start = () => host.ports.runNativeOperationRoot!(input());
  return { project, host, gateway, calls, capture, input, start, open };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function child(
  f: Fixture,
  operation: Awaited<ReturnType<Fixture['start']>>['operation'],
  extra: Partial<PiNativeOperationOneShotInput> = {},
): PiNativeOperationOneShotInput {
  return {
    operation,
    role: 'judge',
    source: 'decon-review',
    invocationKey: 'review-call',
    attempt: 1,
    systemPrompt: 'review system',
    userContent: 'review actual extraction',
    ...extra,
  };
}
afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  captured.runtime = undefined;
  captured.coalescing = false;
  captured.defaultRef = { keyId: 'configured-default', modelId: 'configured-default-model' };
});
afterAll(() => rmBestEffort(root));
describe('exact native operation and distinct configured role grants', () => {
  it('admits SDK query callback roles only for the original query tools without adding writer tools', () => {
    const projectPath = join(root, 'query-role-capture');
    for (const toolId of ['query_story', 'query_relations']) {
      const tools = [
        { id: toolId, description: 'existing readonly query', parametersJson: { type: 'object' } },
      ];
      const capture = captureNativeAuthorOperation(
        { projectPath, permissionMode: 'readonly', tools, roleToolCandidates: {} },
        { planId: 'original-plan' },
        () => ({ ceilingTokens: 10_000 }),
      );
      expect(capture).toBeDefined();
      const original = readNativeOperationCapture(capture!, projectPath);
      expect(original.authorPermissionMode).toBe('readonly');
      expect(original.roles[`sdk-retrieval:${toolId}`]).toMatchObject({
        permissionMode: 'readonly',
        enabledByTool: toolId,
      });
      expect(original.roles[`sdk-retrieval:${toolId}`].toolCandidates).toBeUndefined();
      expect(original.roles['writer-draft']).toBeUndefined();
      expect(tools.map((tool) => tool.id)).toEqual([toolId]);
    }
  });
  it('executes real first work and distinct models under one immutable cap-free total domain', async () => {
    const f = await fixture('distinct');
    const original = await f.start();
    expect(original.content).toBe('answer-extract');
    const history = [
      { role: 'user' as const, content: 'earlier input' },
      {
        role: 'assistant' as const,
        content: 'earlier answer',
        reasoning: 'signed thought',
        reasoningSignature: 'signature',
      },
    ];
    expect(
      (
        await f.host.ports.runNativeOperationOneShot!(
          child(f, original.operation, { history, maxOutputTokens: 100 }),
        )
      ).content,
    ).toBe('answer-review');
    const deltas: string[] = [];
    const draft = await f.host.ports.runNativeOperationOneShot!(
      child(f, original.operation, {
        role: 'draft',
        source: 'decon-draft',
        invocationKey: 'draft-call',
        maxOutputTokens: 200,
        onDelta: (text) => deltas.push(text),
      }),
    );
    expect(draft.usage?.totalTokens).toBe(10);
    expect(deltas.join('')).toBe('answer-writer');
    expect(f.calls.map((call) => call.payload.ref)).toEqual([extract, review, writer]);
    expect(f.calls.map((call) => call.payload.request.maxTokens)).toEqual([64, 100, 200]);
    expect(f.calls[1].payload.request.thinking).toEqual({ level: 'high' });
    expect(f.calls[1].payload.request.temperature).toBe(0.2);
    withDb(f.project, (db) => {
      const rows = db
        .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid')
        .all() as { binding_json: string }[];
      const bindings = rows.map((row) => JSON.parse(row.binding_json));
      expect(bindings).toHaveLength(3);
      expect(new Set(bindings.map((binding) => binding.conversationId)).size).toBe(3);
      expect(bindings[0].runBudget.outputCapTokens).toBeUndefined();
      expect(bindings[1].runBudget).toEqual(bindings[0].runBudget);
      expect(bindings[2].runBudget).toEqual(bindings[0].runBudget);
      expect(bindings.map((binding) => binding.authority.role)).toEqual([
        'extraction',
        'judge',
        'draft',
      ]);
      expect(
        db.prepare("SELECT count(*) AS n FROM closure_pi_attempts WHERE status='settled'").get(),
      ).toEqual({ n: 3 });
    });
  });
  it('freezes before awaits and recovers exact original roles/plan without current configuration', async () => {
    const f = await fixture('freeze');
    setTaskSlotResolver(() => ({ ...ref('new-selection'), thinking: 'max' }));
    const original = await f.start();
    expect(f.calls[0].payload.ref).toEqual(extract);
    await f.host.close();
    hosts.splice(hosts.indexOf(f.host), 1);
    const reopened = await f.open();
    expect(
      await reopened.ports.readNativeOperation!({
        projectPath: f.project,
        source: 'decon-operation',
        invocationKey: 'author-action',
        attempt: 1,
      }),
    ).toEqual(original.operation);
    await reopened.ports.runNativeOperationOneShot!(child(f, original.operation));
    expect(f.calls[1].payload.ref).toEqual(review);
    const before = f.calls.length;
    await expect(
      reopened.ports.runNativeOperationOneShot!(
        child(f, { ...original.operation, originalRequestId: 'foreign' }),
      ),
    ).rejects.toThrow(/native-operation/);
    expect(f.calls).toHaveLength(before);
  });
  it('captures a concrete configured default for auto roles before any later default change', async () => {
    const f = await fixture('auto-selection');
    setTaskSlotResolver(() => undefined);
    const defaultRef = { ...captured.defaultRef };
    const capture = captureNativeOperation(
      { projectPath: f.project, roles, runPlan: { planId: 'original-plan' } },
      () => ({ ceilingTokens: 10_000 }),
    );
    f.gateway.setModelHardLimits(defaultRef.keyId, defaultRef.modelId, {
      version: 1,
      provenance: 'configured-default-fixture',
      contextWindow: 256,
      maxOutputTokens: 256,
    });
    captured.defaultRef = { keyId: 'later-default', modelId: 'later-model' };
    const original = await f.host.ports.runNativeOperationRoot!(f.input({ capture }));
    await f.host.ports.runNativeOperationOneShot!(child(f, original.operation));
    expect(f.calls.map((call) => call.payload.ref)).toEqual([defaultRef, defaultRef]);
  });
  it('accepts semantically identical validated generation controls with different object key order', async () => {
    const f = await fixture('generation-key-order');
    const original = await f.start();
    withDb(f.project, (db) => {
      const row = db.prepare('SELECT binding_json FROM closure_pi_bindings LIMIT 1').get() as {
        binding_json: string;
      };
      const binding = JSON.parse(row.binding_json);
      const revisions = binding.authority.revisions;
      const snapshot = JSON.parse(revisions['closure.operation']);
      const controls = JSON.parse(revisions['closure.turn-controls']);
      expect(Object.keys(snapshot.roles.extraction.generation)).toEqual([
        'responseMode',
        'temperature',
        'thinking',
      ]);
      expect(Object.keys(controls.generation)).toEqual(['responseMode', 'thinking', 'temperature']);
      expect(controls.generation).toEqual(snapshot.roles.extraction.generation);
    });
    await f.host.ports.runNativeOperationOneShot!(child(f, original.operation));
    expect(f.calls).toHaveLength(2);
  });
  it('still refuses changed generation values after asynchronous preparation before child I/O', async () => {
    let changed = false;
    const f = await fixture('generation-value-drift', {
      beforePhysical: async (call) => {
        if (call.payload.ref.keyId !== 'review') return;
        const context = currentNativePreparationContext()!;
        const runtime = captured.runtime!;
        const current = runtime.authority.adjudicateMirror(
          'conversation',
          context.witness.conversationId,
          { actor: fixtureActor, expectedProjectPath: f.project },
        );
        if (!current.ok) throw new Error('fixture current authority unavailable');
        const controls = JSON.parse(current.binding.revisions['closure.turn-controls']);
        controls.generation.temperature = 0.9;
        runtime.authority.setAuthority({
          ...current.binding,
          revisions: {
            ...current.binding.revisions,
            'closure.turn-controls': JSON.stringify(controls),
          },
        });
        changed = true;
      },
    });
    const original = await f.start();
    await expect(
      f.host.ports.runNativeOperationOneShot!(child(f, original.operation)),
    ).rejects.toThrow(/native-preparation-source-drift/);
    expect(changed).toBe(true);
    expect(f.calls).toHaveLength(1);
  });
  it('replays the first actual logical call from native root with full conflict detection', async () => {
    const f = await fixture('root-replay');
    const original = await f.start();
    const replay = child(f, original.operation, {
      role: 'extraction',
      invocationKey: 'first-call',
      systemPrompt: 'extract system',
      userContent: 'actual first extraction',
    });
    expect((await f.host.ports.runNativeOperationOneShot!(replay)).replayed).toBe(true);
    expect(f.calls).toHaveLength(1);
    await expect(
      f.host.ports.runNativeOperationOneShot!({ ...replay, userContent: 'changed' }),
    ).rejects.toThrow(/conflict/);
    expect(f.calls).toHaveLength(1);
  });
  it.each(['role', 'cap', 'project', 'request', 'capture'] as const)(
    'precisely refuses %s without paid calls',
    async (failure) => {
      const f = await fixture(`refuse-${failure}`);
      const original = await f.start();
      const request = child(f, original.operation);
      if (failure === 'role') Object.assign(request, { role: 'renderer-role' });
      if (failure === 'cap') Object.assign(request, { maxOutputTokens: 129 });
      if (failure === 'project')
        Object.assign(request, {
          operation: { ...original.operation, projectPath: join(root, 'foreign') },
        });
      if (failure === 'request')
        Object.assign(request, {
          operation: { ...original.operation, originalRequestId: 'unknown' },
        });
      if (failure === 'capture')
        await expect(
          f.host.ports.runNativeOperationRoot!({
            ...f.input(),
            capture: { kind: 'native-operation-capture' },
          }),
        ).rejects.toThrow(/untrusted/);
      else await expect(f.host.ports.runNativeOperationOneShot!(request)).rejects.toThrow();
      expect(f.calls).toHaveLength(1);
    },
  );
  it('keeps unknown original charges held and refuses every new role', async () => {
    const f = await fixture('unknown', { unknownRoot: true });
    const original = await f.start();
    await expect(
      f.host.ports.runNativeOperationOneShot!(child(f, original.operation)),
    ).rejects.toThrow(/unsettled/);
    expect(f.calls).toHaveLength(1);
    withDb(f.project, (db) => {
      const row = db
        .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE status='settled'")
        .get() as { outcome_json: string };
      const hold = JSON.parse(row.outcome_json).runBudget;
      expect(hold.reservedTokens).toBe(512);
      expect(hold.settledTokens).toBeUndefined();
    });
  });
  it('refuses malformed frozen operation snapshot without a replacement plan', async () => {
    const f = await fixture('corrupt');
    const original = await f.start();
    withDb(f.project, (db) => {
      const row = db.prepare('SELECT binding_json FROM closure_pi_bindings LIMIT 1').get() as {
        binding_json: string;
      };
      const binding = JSON.parse(row.binding_json);
      binding.authority.revisions['closure.operation'] = '{broken';
      db.prepare('UPDATE closure_pi_bindings SET binding_json=?').run(JSON.stringify(binding));
    });
    await expect(
      f.host.ports.runNativeOperationOneShot!(child(f, original.operation)),
    ).rejects.toThrow(/snapshot-corrupt/);
    expect(f.calls).toHaveLength(1);
  });
  it('refuses missing original binding while native submission and paid facts survive', async () => {
    const f = await fixture('missing-binding');
    await f.start();
    const authority = withDb(f.project, (db) => {
      const row = db.prepare("SELECT * FROM closure_pi_authority WHERE scope='conversation'").get();
      db.prepare('DELETE FROM closure_pi_bindings').run();
      return row;
    });
    await expect(f.start()).rejects.toThrow(/original-binding-unavailable/);
    expect(f.calls).toHaveLength(1);
    withDb(f.project, (db) => {
      expect(
        db.prepare("SELECT * FROM closure_pi_authority WHERE scope='conversation'").get(),
      ).toEqual(authority);
      expect(db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()).toEqual({ n: 1 });
    });
  });
  it('uses the existing fence to track simultaneous children under the original observational finite ceiling', async () => {
    const entered = deferred();
    const release = deferred();
    let children = 0;
    const f = await fixture('concurrent', {
      ceiling: 700,
      beforePhysical: async (call) => {
        if (call.payload.ref.keyId === 'review') {
          children++;
          if (children === 1) {
            entered.resolve();
            await release.promise;
          }
        }
      },
    });
    const original = await f.start();
    const first = f.host.ports.runNativeOperationOneShot!(child(f, original.operation));
    await entered.promise;
    const second = f.host.ports.runNativeOperationOneShot!(
      child(f, original.operation, { invocationKey: 'parallel-child' }),
    );
    release.resolve();
    await Promise.all([first, second]);
    expect(children).toBe(2);
    expect(f.calls).toHaveLength(3);
  });
  it('durably cancels idle root and exact descendants while ordinary idle chat remains unchanged', async () => {
    const f = await fixture('cancel');
    const original = await f.start();
    await f.host.ports.runNativeOperationOneShot!(child(f, original.operation));
    const ordinary = await f.host.ports.runNativeTurn(
      {
        projectPath: f.project,
        sessionId: 'unrelated',
        requestId: 'chat-1',
        userContent: 'chat',
        modelRef: extract,
        tools: [],
        permissionMode: 'suggest',
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => ({ output: 'unused' }),
    );
    expect(ordinary.status).toBe('completed');
    expect(
      await f.host.ports.cancelNativeRun({ projectPath: f.project, sessionId: 'unrelated' }),
    ).toEqual({ cancelledConversations: [] });
    const result = await f.host.ports.cancelNativeOperation!({ operation: original.operation });
    expect(result.cancelledConversations).toHaveLength(2);
    await expect(
      f.host.ports.runNativeOperationOneShot!(
        child(f, original.operation, { invocationKey: 'later' }),
      ),
    ).rejects.toThrow(/cancelled/);
    expect(
      await f.host.ports.readNativeOperation!({
        projectPath: f.project,
        source: 'decon-operation',
        invocationKey: 'author-action',
        attempt: 1,
        forCancellation: true,
      }),
    ).toEqual(original.operation);
    expect(
      (await f.host.ports.cancelNativeOperation!({ operation: original.operation }))
        .cancelledConversations,
    ).toHaveLength(2);
    withDb(f.project, (db) => {
      expect(
        db
          .prepare(
            "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=(SELECT conversation_id FROM closure_pi_session_map WHERE business_id='unrelated')",
          )
          .get(),
      ).toEqual({ cancelled: 0 });
    });
  });
  it('queues exact cancellation behind a real native transaction', async () => {
    const f = await fixture('queued-cancel');
    const original = await f.start();
    const entered = deferred();
    const release = deferred();
    const held = captured.runtime!.adapter.transaction(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const cancel = f.host.ports.cancelNativeOperation!({ operation: original.operation });
    release.resolve();
    await held;
    expect((await cancel).cancelledConversations).toHaveLength(1);
    await expect(
      f.host.ports.runNativeOperationOneShot!(child(f, original.operation)),
    ).rejects.toThrow(/cancelled/);
  });
  it('rechecks current material after asynchronous preparation before scripted physical I/O', async () => {
    let current = true;
    const entered = deferred();
    const release = deferred();
    const f = await fixture('source-drift', {
      beforePhysical: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    const pending = f.host.ports.runNativeOperationRoot!(
      f.input({
        validateSource: () => {
          if (!current) throw new Error('source changed');
        },
      }),
    );
    await entered.promise;
    current = false;
    release.resolve();
    await expect(pending).rejects.toThrow(/source changed/);
    expect(f.calls).toHaveLength(0);
    withDb(f.project, (db) => {
      const row = db
        .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE status=?')
        .get('unknown') as { outcome_json: string };
      expect(JSON.parse(row.outcome_json).runBudget.settledTokens).toBeUndefined();
    });
  });
  it('returns absence only for positively missing original mapping', async () => {
    const f = await fixture('absence');
    expect(
      await f.host.ports.readNativeOperation!({
        projectPath: f.project,
        source: 'none',
        invocationKey: 'none',
        attempt: 1,
      }),
    ).toBeUndefined();
    expect(f.calls).toHaveLength(0);
  });
});

describe('existing finite author policy bootstrap', () => {
  it('creates only the configured finite first-use file and preserves an existing policy', () => {
    const project = join(root, 'author-policy');
    const store = createFileRunBudgetPlanStore(project, () => undefined);
    expect(prepareNativeAuthorRunPlan(project, store)).toEqual({ planId: 'ordinary-default-v1' });
    expect(store.resolve('ordinary-default-v1')).toEqual({ ceilingTokens: 8_000_000 });
    const path = join(project, '.closure', 'run-budget-plans.json');
    const original = readFileSync(path);
    prepareNativeAuthorRunPlan(project, store);
    expect(readFileSync(path)).toEqual(original);
  });
  it.each(['{broken', '{"schema":2}', '{"schema":1,"plans":{}}'])(
    'refuses present invalid/no-default policy without rewriting bytes',
    (text) => {
      const project = join(root, `invalid-policy-${text.length}`);
      mkdirSync(join(project, '.closure'), { recursive: true });
      const path = join(project, '.closure', 'run-budget-plans.json');
      writeFileSync(path, text);
      expect(() =>
        prepareNativeAuthorRunPlan(
          project,
          createFileRunBudgetPlanStore(project, () => undefined),
        ),
      ).toThrow(/unresolvable/);
      expect(readFileSync(path, 'utf8')).toBe(text);
    },
  );
});

describe('ordinary native text frame preservation', () => {
  it('dispatches a real native coalesced input batch with generic physical recheck and no image-child grant', async () => {
    captured.coalescing = true;
    let observed = 0;
    const f = await fixture('coalesced-native', {
      toolRounds: true,
      beforePhysical: async () => {
        if (f.calls.length === 0) return;
        const context = currentNativePreparationContext()!;
        expect(context.supportsImagePreparation).toBe(true);
        expect(context.directVision).toBe(false);
        const live = await captured.runtime!.harness.snapshot(
          LiveDoc,
          Number(context.witness.conversationId) as ConversationId,
          BACKGROUND_CONTEXT,
        );
        expect(live?.run?.inputs).toHaveLength(3);
        observed++;
        await expect(
          f.host.ports.runNativePreparationOneShot!({
            projectPath: f.project,
            witness: context.witness,
            source: 'unsupported-image-child',
            invocationKey: 'image',
            attempt: 1,
            userContent: 'image request',
          }),
        ).rejects.toThrow(/native-preparation-origin-unavailable/);
        expect(f.calls).toHaveLength(1);
        await context.assertCurrent();
      },
    });
    const entered = deferred();
    const release = deferred();
    const pending = f.host.ports.runNativeTurn(
      {
        projectPath: f.project,
        sessionId: 'text-conversation',
        requestId: 'warmup',
        userContent: 'initial text',
        modelRef: extract,
        tools: [
          {
            id: 'lookup',
            description: 'offline steering boundary',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
        maxRounds: 2,
        permissionMode: 'suggest',
        runPlan: { planId: 'original-plan' },
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => {
        entered.resolve();
        await release.promise;
        return { output: 'paired tool result' };
      },
    );
    await entered.promise;
    const id = withDb(
      f.project,
      (db) =>
        (
          db
            .prepare(
              "SELECT conversation_id FROM closure_pi_session_map WHERE business_id='text-conversation'",
            )
            .get() as { conversation_id: string }
        ).conversation_id,
    );
    const conversation = (await captured.runtime!.harness.conversation(
      Number(id) as ConversationId,
      BACKGROUND_CONTEXT,
    ))!;
    const first = await conversation.submit(
      {
        type: 'input',
        requestId: 'coalesced-first',
        content: 'first coalesced text',
        whenBusy: 'steer',
      },
      BACKGROUND_CONTEXT,
    );
    const second = await conversation.submit(
      {
        type: 'input',
        requestId: 'coalesced-second',
        content: 'second coalesced text',
        whenBusy: 'steer',
      },
      BACKGROUND_CONTEXT,
    );
    release.resolve();
    const submissions = [first, second];
    const settled = await Promise.all(
      submissions.map((submission) => submission.wait(BACKGROUND_CONTEXT)),
    );
    expect(
      settled.map((s) => s.status),
      JSON.stringify(settled),
    ).toEqual(['done', 'done']);
    expect((await pending).status).toBe('completed');
    expect(observed).toBe(1);
    expect(f.calls).toHaveLength(2);
    expect(
      f.calls[1].payload.request.messages
        .filter((message) => message.role === 'user')
        .map((message) => message.content),
    ).toEqual(expect.arrayContaining(['first coalesced text', 'second coalesced text']));
  });
  it('continues a real native tool round and later text under the exact already-held request', async () => {
    const contexts: boolean[] = [];
    const f = await fixture('continued-toolround', {
      toolRounds: true,
      beforePhysical: async () => {
        contexts.push(currentNativePreparationContext()!.supportsImagePreparation);
      },
    });
    const result = await f.host.ports.runNativeTurn(
      {
        projectPath: f.project,
        sessionId: 'tool-round',
        requestId: 'tool-request',
        userContent: 'use lookup then answer',
        modelRef: extract,
        tools: [
          {
            id: 'lookup',
            description: 'offline lookup',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
        permissionMode: 'suggest',
        runPlan: { planId: 'original-plan' },
        maxRounds: 2,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => ({ output: 'paired tool result' }),
    );
    expect(result.status).toBe('completed');
    expect(contexts).toEqual([true, true]);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1].payload.request.messages.some((message) => message.role === 'tool')).toBe(
      true,
    );
  });
});

describe('read-only native operation usage projection', () => {
  it('retains two physical attempts in one logical group and replaces the derived total after cold replay', async () => {
    const f = await fixture('usage-group');
    const original = await f.start();
    await f.host.ports.runNativeOperationOneShot!(child(f, original.operation));
    await f.host.ports.runNativeOperationOneShot!(child(f, original.operation, { attempt: 2 }));
    let projection = await f.host.ports.readNativeOperationUsage!({
      operation: original.operation,
    });
    expect(projection).toMatchObject({
      complete: true,
      totalTokens: 30,
      calls: 3,
      heldTokens: 0,
      hasUnknown: false,
      estimated: false,
    });
    const group = projection.byCallKey.find((entry) => entry.callKey === 'review-call')!;
    expect(group.calls).toBe(2);
    expect(group.totalTokens).toBe(20);
    expect(new Set(group.attempts.map((attempt) => attempt.attemptId)).size).toBe(2);
    expect(group.attempts.every((attempt) => attempt.modelRef.keyId === 'review')).toBe(true);
    // Native settlement happened before the business projection update. Rebuild the projection, never add a replay receipt.
    let businessTotal = 0;
    await f.host.close();
    hosts.splice(hosts.indexOf(f.host), 1);
    const reopened = await f.open();
    const replay = await reopened.ports.runNativeOperationOneShot!(
      child(f, original.operation, { attempt: 2 }),
    );
    expect(replay.replayed).toBe(true);
    projection = await reopened.ports.readNativeOperationUsage!({ operation: original.operation });
    businessTotal = projection.totalTokens;
    expect(businessTotal).toBe(30);
    businessTotal = (
      await reopened.ports.readNativeOperationUsage!({ operation: original.operation })
    ).totalTokens;
    expect(businessTotal).toBe(30);
    expect(f.calls).toHaveLength(3);
  });
  it('reports unknown usage and terminal non-held reservation explicitly', async () => {
    const f = await fixture('usage-unknown', { unknownRoot: true });
    const original = await f.start();
    const projection = await f.host.ports.readNativeOperationUsage!({
      operation: original.operation,
    });
    expect(projection).toMatchObject({
      complete: true,
      totalTokens: 0,
      calls: 1,
      heldTokens: 0,
      hasUnknown: true,
      estimated: true,
    });
    expect(projection.byCallKey[0].attempts[0]).toMatchObject({
      reservedTokens: 512,
      heldTokens: 0,
    });
    expect(projection.byCallKey[0].attempts[0].tokens).toBeUndefined();
    expect(projection.byCallKey[0].attempts[0].usage).toBeUndefined();
  });
  it('keeps late positively settled usage and violation facts without clipping them', async () => {
    const f = await fixture('usage-late', { unknownRoot: true });
    const original = await f.start();
    const attemptId = withDb(
      f.project,
      (db) =>
        (db.prepare('SELECT attempt_id FROM closure_pi_attempts').get() as { attempt_id: string })
          .attempt_id,
    );
    await captured.runtime!.services.settleModelAttemptQueued(attemptId, {
      status: 'settled',
      usage: {
        input: 400,
        output: 200,
        totalTokens: 600,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const projection = await f.host.ports.readNativeOperationUsage!({
      operation: original.operation,
    });
    expect(projection).toMatchObject({
      totalTokens: 600,
      calls: 1,
      heldTokens: 0,
      hasUnknown: false,
      hasViolation: true,
      estimated: true,
    });
    expect(projection.byCallKey[0].attempts[0].violation).toBeDefined();
  });
  it.each(['hold', 'task', 'usage'] as const)(
    'refuses damaged %s instead of returning a visible-prefix total',
    async (failure) => {
      const f = await fixture(`usage-corrupt-${failure}`);
      const original = await f.start();
      withDb(f.project, (db) => {
        if (failure === 'hold')
          db.prepare('UPDATE closure_pi_attempts SET outcome_json=?').run('{}');
        if (failure === 'task')
          db.prepare(
            "UPDATE tasks SET record='{}' WHERE id=(SELECT CAST(task_id AS INTEGER) FROM closure_pi_attempts LIMIT 1)",
          ).run();
        if (failure === 'usage')
          db.prepare('UPDATE closure_pi_attempts SET usage_json=?').run('{broken');
      });
      await expect(
        f.host.ports.readNativeOperationUsage!({ operation: original.operation }),
      ).rejects.toThrow(/native-operation-usage/);
    },
  );
  it('discovers all source versions of one exact job family, including cancelled roots, without prefix collisions', async () => {
    const f = await fixture('usage-family');
    const prefix = 'decon:decon-0123456789ab:';
    const first = await f.host.ports.runNativeOperationRoot!(
      f.input({
        source: 'decon',
        invocationKey: `${prefix}material-a:derived-a`,
        rootCallKey: `${prefix}material-a:derived-a:extraction:p1a:batch:0#1`,
      }),
    );
    await f.host.ports.cancelNativeOperation!({ operation: first.operation });
    const second = await f.host.ports.runNativeOperationRoot!(
      f.input({
        source: 'decon',
        invocationKey: `${prefix}material-b:derived-b`,
        rootCallKey: `${prefix}material-b:derived-b:extraction:p1a:batch:0#1`,
      }),
    );
    await f.host.ports.runNativeOperationRoot!(
      f.input({
        source: 'decon',
        invocationKey: 'decon:decon-0123456789abc:other:version',
        rootCallKey: 'foreign-family#1',
      }),
    );
    const projection = await f.host.ports.readNativeOperationFamilyUsage!({
      projectPath: f.project,
      source: 'decon',
      invocationKeyPrefix: prefix,
    });
    expect(projection.operations).toEqual(
      expect.arrayContaining([first.operation, second.operation]),
    );
    expect(projection.operations).toHaveLength(2);
    expect(projection).toMatchObject({
      totalTokens: 20,
      calls: 2,
      heldTokens: 0,
      hasUnknown: false,
    });
    await expect(
      f.host.ports.readNativeOperationFamilyUsage!({
        projectPath: f.project,
        source: 'decon',
        invocationKeyPrefix: prefix.slice(0, -1),
      }),
    ).rejects.toThrow(/locator-invalid/);
  });
  it('excludes a proven unrelated failed unbudgeted input while retaining its unknown record', async () => {
    const f = await fixture('usage-family-unrelated-failure', {
      beforePhysical: async (call) => {
        if (
          call.payload.request.messages.some(
            (message) => message.role === 'user' && message.content === 'offline unrelated failure',
          )
        )
          throw new Error('controlled unbudgeted failure');
      },
    });
    await expect(
      f.host.ports.runNativeOneShot({
        projectPath: f.project,
        source: 'agent-generate',
        invocationKey: 'unrelated-adhoc',
        attempt: 1,
        modelRef: extract,
        userContent: 'offline unrelated failure',
      }),
    ).rejects.toThrow('controlled unbudgeted failure');
    const old = withDb(f.project, (db) => db.prepare('SELECT * FROM closure_pi_attempts').get());
    expect(old).toMatchObject({ status: 'unknown', usage_json: null });
    expect(JSON.parse((old as { outcome_json: string }).outcome_json).runBudget).toBeUndefined();
    const prefix = 'decon:decon-0123456789ab:';
    const original = await f.host.ports.runNativeOperationRoot!(
      f.input({
        source: 'decon',
        invocationKey: `${prefix}material:derived`,
        rootCallKey: 'extract#1',
      }),
    );
    await f.host.ports.runNativeOperationOneShot!(child(f, original.operation));
    const projection = await f.host.ports.readNativeOperationFamilyUsage!({
      projectPath: f.project,
      source: 'decon',
      invocationKeyPrefix: prefix,
    });
    expect(projection).toMatchObject({
      totalTokens: 20,
      calls: 2,
      heldTokens: 0,
      hasUnknown: false,
    });
    expect(
      withDb(f.project, (db) =>
        db
          .prepare('SELECT * FROM closure_pi_attempts WHERE attempt_id=?')
          .get((old as { attempt_id: string }).attempt_id),
      ),
    ).toEqual(old);
    withDb(f.project, (db) =>
      db.prepare("DELETE FROM closure_pi_bindings WHERE request_id LIKE '%unrelated-adhoc%'").run(),
    );
    await expect(
      f.host.ports.readNativeOperationFamilyUsage!({
        projectPath: f.project,
        source: 'decon',
        invocationKeyPrefix: prefix,
      }),
    ).rejects.toThrow(/family-attempt-original-unavailable/);
  });
  it('refuses a deleted family root mapping rather than reporting complete zero', async () => {
    const f = await fixture('usage-family-missing-map');
    const prefix = 'decon:decon-0123456789ab:';
    await f.host.ports.runNativeOperationRoot!(
      f.input({
        source: 'decon',
        invocationKey: `${prefix}material:derived`,
        rootCallKey: 'first#1',
      }),
    );
    withDb(f.project, (db) => db.prepare('DELETE FROM closure_pi_session_map').run());
    await expect(
      f.host.ports.readNativeOperationFamilyUsage!({
        projectPath: f.project,
        source: 'decon',
        invocationKeyPrefix: prefix,
      }),
    ).rejects.toThrow(/map-unavailable/);
  });
  it('refuses a lost family binding/map/hold when the original native input witness survives', async () => {
    const f = await fixture('usage-family-lost-facts');
    const prefix = 'decon:decon-0123456789ab:';
    await f.host.ports.runNativeOperationRoot!(
      f.input({
        source: 'decon',
        invocationKey: `${prefix}material:derived`,
        rootCallKey: 'first#1',
      }),
    );
    withDb(f.project, (db) => {
      db.prepare('DELETE FROM closure_pi_session_map').run();
      db.prepare('DELETE FROM closure_pi_bindings').run();
      db.prepare("UPDATE closure_pi_attempts SET outcome_json='{}'").run();
    });
    await expect(
      f.host.ports.readNativeOperationFamilyUsage!({
        projectPath: f.project,
        source: 'decon',
        invocationKeyPrefix: prefix,
      }),
    ).rejects.toThrow(/family-original-charge-unavailable/);
  });
});
