import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type {
  PiNativeOneShotInput,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { DocSummaryNativeRouter } from '../../main/db/docSummaryNativeRoute';
vi.mock('../../main/ipc/configIpc', () => ({ readModelConfigFromDisk: () => ({ apiKeys: [] }) }));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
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
vi.mock('../../main/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '../../main/runtime/piDurable/modelsGateway';
import {
  __setNativeRoutingPortsForTest,
  runRoutedNativeOneShot,
} from '../../main/runtime/piDurable/nativeOneShotRouting';
import { rmBestEffort } from './piDurableFixture';
const root = mkdtempSync(join(tmpdir(), 'exact-oneshot-origin-'));
const hosts: ClosureDialogueHost[] = [];
const gateways = new WeakMap<ClosureDialogueHost, ReturnType<typeof createGatewayModels>>();
const model = { keyId: 'exact-origin-key', modelId: 'exact-origin-model' };
const noTools = async () => {
  throw new Error('unexpected tool execution');
};
const withDb = <T>(project: string, use: (db: Database.Database) => T): T => {
  const db = new Database(join(project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'));
  try {
    return use(db);
  } finally {
    db.close();
  }
};
const facts = (project: string) =>
  withDb(project, (db) => ({
    bindings: db.prepare('SELECT * FROM closure_pi_bindings ORDER BY rowid').all(),
    attempts: db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all(),
  }));
const originalBlock = (project: string, requestId = 'A') =>
  withDb(project, (db) => {
    const row = db
      .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id = ?')
      .get(requestId) as { binding_json: string };
    return JSON.parse(row.binding_json).runBudget;
  });

async function openHost(
  project: string,
  calls: GatewayDispatchCall[],
  ceiling = 10_000,
  knownZeroUsage = false,
) {
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      calls.push(call);
      return {
        model: model.modelId,
        text: 'native summary',
        finishReason: 'stop',
        usage: knownZeroUsage
          ? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
          : { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    provenance: 'exact-origin-local-fixture',
    contextWindow: 256,
    maxOutputTokens: 128,
  });
  const host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: ceiling }) },
  });
  hosts.push(host);
  gateways.set(host, gateway);
  return host;
}
async function closeHosts() {
  while (hosts.length) await hosts.pop()!.close();
}
afterEach(async () => {
  __setNativeRoutingPortsForTest(undefined);
  await closeHosts();
});
afterAll(() => rmBestEffort(root));

function turn(
  project: string,
  requestId = 'A',
  extra: Partial<PiNativeTurnInput> = {},
): PiNativeTurnInput {
  return {
    projectPath: project,
    sessionId: 'source',
    requestId,
    userContent: 'original question',
    modelRef: model,
    role: 'writer',
    tools: [],
    permissionMode: 'suggest',
    sourceRevisions: { source: 'version-1' },
    thinkingLevel: 'off',
    maxRounds: 2,
    runPlan: { planId: 'plan-a' },
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...extra,
  };
}
function shot(project: string, extra: Partial<PiNativeOneShotInput> = {}): PiNativeOneShotInput {
  return {
    projectPath: project,
    source: 'doc-summary',
    invocationKey: 'doc-1:revision-1',
    attempt: 1,
    userContent: 'summarize source',
    modelRef: model,
    origin: {
      sessionId: 'source',
      lane: 'background',
      requireNativeParent: true,
      originalRequestId: 'A',
    },
    runPlan: { planId: 'plan-a' },
    maxOutputTokens: 64,
    abort: new AbortController().signal,
    ...extra,
  };
}

describe('exact original request for attached native one-shots', () => {
  it('charges the frozen original domain and a narrowed cap through the actual router; replay adds no call', async () => {
    const project = join(root, 'exact-positive');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    expect((await host.ports.runNativeTurn(turn(project), noTools)).status).toBe('completed');
    __setNativeRoutingPortsForTest(host.ports);
    const input = shot(project);
    const route = () =>
      runRoutedNativeOneShot({
        projectPath: project,
        source: input.source,
        invocationKey: input.invocationKey,
        attempt: 1,
        modelRef: model,
        system: undefined,
        history: undefined,
        user: input.userContent,
        thinkingLevel: undefined,
        fallbacks: undefined,
        maxOutputTokens: input.maxOutputTokens,
        onDelta: undefined,
        origin: input.origin,
        runPlan: input.runPlan,
        abortSignal: input.abort,
      });
    expect((await route()).content).toBe('native summary');
    expect((await route()).replayed).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].payload.request.maxTokens).toBe(64);
    const original = originalBlock(project);
    const rows = withDb(project, (db) =>
      db
        .prepare(
          "SELECT json_extract(outcome_json, '$.runBudget.budgetRef') AS ref FROM closure_pi_attempts WHERE status != 'denied'",
        )
        .all(),
    ) as { ref: string }[];
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.ref === original.budgetRef)).toBe(true);
    expect(
      withDb(project, (db) =>
        db
          .prepare(
            "SELECT DISTINCT json_extract(binding_json, '$.runBudget.ceilingTokens') AS ceiling FROM closure_pi_bindings",
          )
          .all(),
      ),
    ).toEqual([{ ceiling: 10_000 }]);
  });

  it('reopens under a changed valid plan ceiling while retaining the original frozen ceiling', async () => {
    const project = join(root, 'cold');
    const calls: GatewayDispatchCall[] = [];
    let host = await openHost(project, calls);
    await host.ports.runNativeTurn(turn(project), noTools);
    const original = originalBlock(project);
    await closeHosts();
    host = await openHost(project, calls, 1_000_000);
    await host.ports.runNativeOneShot(shot(project));
    expect(calls).toHaveLength(2);
    const rows = withDb(project, (db) =>
      db.prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid').all(),
    ) as { binding_json: string }[];
    expect(rows.map((row) => JSON.parse(row.binding_json).runBudget)).toEqual([original, original]);
  });

  it.each(['high', 'custom'] as const)(
    'inherits immutable original %s thinking/generation across reopen',
    async (mode) => {
      const project = join(root, `inherit-${mode}`);
      const calls: GatewayDispatchCall[] = [];
      let host = await openHost(project, calls);
      const generation =
        mode === 'custom'
          ? {
              thinking: { level: 'custom' as const, custom: '8192' },
              temperature: 0.4,
              cacheControl: true,
            }
          : undefined;
      let input = shot(project);
      if (generation) {
        await host.ports.runNativeOneShot({
          projectPath: project,
          source: 'operation',
          invocationKey: 'custom-parent',
          attempt: 1,
          userContent: 'original custom operation',
          modelRef: model,
          thinkingLevel: 'high',
          generation,
          runPlan: { planId: 'plan-a' },
          maxOutputTokens: 128,
        });
        input = {
          ...input,
          origin: {
            sessionId: 'oneshot:operation:custom-parent',
            originalRequestId: 'oneshot:operation:custom-parent#1',
            requireNativeParent: true,
          },
        };
      } else await host.ports.runNativeTurn(turn(project, 'A', { thinkingLevel: 'high' }), noTools);
      const originalThinking = calls[0].payload.request.thinking;
      await closeHosts();
      host = await openHost(project, calls);
      const inherited = await host.ports.runNativeOneShot(input);
      expect(inherited.modelRef).toEqual(model);
      expect(calls).toHaveLength(2);
      expect(calls[1].payload.request.thinking).toEqual(originalThinking);
      if (generation) expect(calls[1].payload.request).toMatchObject(generation);
      await closeHosts();
      host = await openHost(project, calls);
      expect(await host.ports.runNativeOneShot(input)).toMatchObject({
        modelRef: model,
        replayed: true,
      });
      expect(calls).toHaveLength(2);
      if (generation) {
        const before = facts(project);
        await expect(
          host.ports.runNativeOneShot({
            ...input,
            invocationKey: 'foreign-custom-controls',
            generation: { ...generation, temperature: 0.9 },
          }),
        ).rejects.toThrow();
        expect(facts(project)).toEqual(before);
        expect(calls).toHaveLength(2);
        expect(
          (
            await host.ports.runNativeOneShot({
              ...input,
              invocationKey: 'explicit-matching-controls',
              generation,
            })
          ).modelRef,
        ).toEqual(model);
        expect(calls).toHaveLength(3);
        expect(calls[2].payload.request).toMatchObject(generation);
      }
      const originalRequestId = input.origin!.originalRequestId!;
      expect(originalBlock(project, originalRequestId).ceilingTokens).toBe(10_000);
    },
  );

  it('never retargets A to lawful later B and accepts an exact B reference in B domain', async () => {
    const project = join(root, 'A-then-B');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    await host.ports.runNativeTurn(turn(project), noTools);
    await host.ports.runNativeTurn(turn(project, 'B', { runPlan: { planId: 'plan-b' } }), noTools);
    const before = calls.length;
    await expect(host.ports.runNativeOneShot(shot(project))).rejects.toThrow(/original-stale/);
    expect(calls).toHaveLength(before);
    await host.ports.runNativeOneShot(
      shot(project, {
        origin: { ...shot(project).origin, originalRequestId: 'B' },
        runPlan: { planId: 'plan-b' },
      }),
    );
    const refs = withDb(project, (db) =>
      db
        .prepare(
          "SELECT json_extract(outcome_json, '$.runBudget.budgetRef') AS ref FROM closure_pi_attempts WHERE status != 'denied' ORDER BY rowid",
        )
        .all(),
    ) as { ref: string }[];
    expect(refs[2].ref).toBe(originalBlock(project, 'B').budgetRef);
    expect(refs[2].ref).not.toBe(originalBlock(project).budgetRef);
  });

  it('does not revive cancelled A when a lawful B has advanced the same native session', async () => {
    const project = join(root, 'cancelled-A-new-B');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    await host.ports.runNativeTurn(turn(project), noTools);
    withDb(project, (db) =>
      db
        .prepare(
          'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1',
        )
        .run(),
    );
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'B', { runPlan: { planId: 'plan-b' } }),
          noTools,
        )
      ).status,
    ).toBe('completed');
    const before = calls.length;
    const original = originalBlock(project);
    await expect(host.ports.runNativeOneShot(shot(project))).rejects.toThrow(
      /cancel-generation|stale/,
    );
    expect(calls).toHaveLength(before);
    expect(originalBlock(project)).toEqual(original);
    await host.ports.runNativeOneShot(
      shot(project, {
        origin: { ...shot(project).origin, originalRequestId: 'B' },
        runPlan: { planId: 'plan-b' },
      }),
    );
    expect(calls).toHaveLength(before + 1);
  });

  it.each([
    'reference',
    'plan',
    'model',
    'fallback',
    'cap',
    'binding',
    'budget',
    'control-snapshot',
    'hold',
    'bound',
    'authority',
    'actor',
    'source',
    'cancel',
    'mapping',
  ] as const)(
    'refuses missing, damaged or changed %s witnesses before provider I/O',
    async (failure) => {
      const project = join(root, failure);
      const calls: GatewayDispatchCall[] = [];
      const host = await openHost(project, calls);
      await host.ports.runNativeTurn(turn(project), noTools);
      let input = shot(project);
      if (failure === 'reference')
        input = { ...input, origin: { ...input.origin, originalRequestId: 'missing' } };
      if (failure === 'plan') input = { ...input, runPlan: { planId: 'plan-b' } };
      if (failure === 'model') input = { ...input, modelRef: { ...model, modelId: 'foreign' } };
      if (failure === 'fallback')
        input = { ...input, fallbacks: [{ ref: { ...model, modelId: 'fallback' } }] };
      if (failure === 'cap') input = { ...input, maxOutputTokens: 129 };
      withDb(project, (db) => {
        if (failure === 'binding')
          db.prepare("UPDATE closure_pi_bindings SET binding_json = 'broken'").run();
        if (failure === 'budget')
          db.prepare(
            "UPDATE closure_pi_bindings SET binding_json = json_remove(binding_json, '$.runBudget')",
          ).run();
        if (failure === 'control-snapshot') {
          const row = db
            .prepare("SELECT binding_json FROM closure_pi_bindings WHERE request_id = 'A'")
            .get() as { binding_json: string };
          const binding = JSON.parse(row.binding_json);
          const controls = JSON.parse(binding.authority.revisions['closure.turn-controls']);
          delete controls.generation;
          delete controls.thinkingLevel;
          binding.authority.revisions['closure.turn-controls'] = JSON.stringify(controls);
          db.prepare("UPDATE closure_pi_bindings SET binding_json = ? WHERE request_id = 'A'").run(
            JSON.stringify(binding),
          );
        }
        if (failure === 'hold') db.prepare('DELETE FROM closure_pi_attempts').run();
        if (failure === 'bound')
          db.prepare(
            "UPDATE closure_pi_attempts SET outcome_json = json_set(outcome_json, '$.runBudget.bound.maxOutputTokens', 129)",
          ).run();
        if (failure === 'authority') db.prepare('DELETE FROM closure_pi_authority').run();
        if (failure === 'actor')
          db.prepare("UPDATE closure_pi_authority SET actor = 'foreign'").run();
        if (failure === 'source')
          db.prepare(
            "UPDATE closure_pi_authority SET revisions_json = json_set(revisions_json, '$.source', 'version-2')",
          ).run();
        if (failure === 'cancel')
          db.prepare(
            'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1',
          ).run();
        if (failure === 'mapping')
          db.prepare("DELETE FROM closure_pi_session_map WHERE map_kind = 'session'").run();
      });
      const originalFacts = facts(project);
      const before = calls.length;
      await expect(host.ports.runNativeOneShot(input)).rejects.toThrow();
      expect(calls).toHaveLength(before);
      expect(facts(project)).toEqual(originalFacts);
    },
  );

  it('preserves held unknown work and refuses a request whose original finite domain is exhausted', async () => {
    const project = join(root, 'unknown-held');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls, 384);
    await host.ports.runNativeTurn(turn(project), noTools);
    withDb(project, (db) =>
      db
        .prepare(
          "UPDATE closure_pi_attempts SET outcome_json = json_remove(outcome_json, '$.runBudget.settledTokens'), status = 'unknown'",
        )
        .run(),
    );
    const before = calls.length;
    const original = originalBlock(project);
    await expect(host.ports.runNativeOneShot(shot(project))).rejects.toThrow(
      /run-budget|unknown|unsettled/,
    );
    expect(calls).toHaveLength(before);
    expect(originalBlock(project)).toEqual(original);
    expect(
      withDb(project, (db) =>
        db
          .prepare(
            "SELECT status, json_extract(outcome_json, '$.runBudget.settledTokens') AS settled FROM closure_pi_attempts WHERE status = 'unknown'",
          )
          .all(),
      ),
    ).toEqual([{ status: 'unknown', settled: null }]);
  });

  it('refuses completed content with unknown original usage while retaining its held reservation', async () => {
    const project = join(root, 'settled-without-usage');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    await host.ports.runNativeTurn(turn(project), noTools);
    withDb(project, (db) =>
      db
        .prepare(
          "UPDATE closure_pi_attempts SET outcome_json = json_remove(outcome_json, '$.runBudget.settledTokens'), usage_json = NULL",
        )
        .run(),
    );
    const original = facts(project);
    await expect(host.ports.runNativeOneShot(shot(project))).rejects.toThrow(
      'native-one-shot-original-attempt-unsettled',
    );
    expect(calls).toHaveLength(1);
    expect(facts(project)).toEqual(original);
  });

  it('admits a positively settled zero original receipt under the same finite ceiling', async () => {
    const project = join(root, 'known-zero');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls, 384, true);
    await host.ports.runNativeTurn(turn(project), noTools);
    const settled = withDb(project, (db) =>
      db
        .prepare(
          "SELECT json_extract(outcome_json, '$.runBudget.settledTokens') AS amount FROM closure_pi_attempts",
        )
        .all(),
    );
    expect(settled).toEqual([{ amount: 0 }]);
    await host.ports.runNativeOneShot(shot(project, { maxOutputTokens: 128 }));
    expect(calls).toHaveLength(2);
    expect(originalBlock(project).ceilingTokens).toBe(384);
  });

  it('retains the original observational ceiling while allowing another settled request', async () => {
    const project = join(root, 'finite-exhausted');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls, 384);
    await host.ports.runNativeTurn(turn(project), noTools);
    await host.ports.runNativeOneShot(shot(project, { maxOutputTokens: 128 }));
    expect(calls).toHaveLength(2);
    expect(originalBlock(project).ceilingTokens).toBe(384);
    expect(originalBlock(project).multiUnit).toBeUndefined();
    expect(
      withDb(project, (db) =>
        db
          .prepare(
            "SELECT json_extract(outcome_json, '$.runBudget.settledTokens') AS amount FROM closure_pi_attempts WHERE status = 'settled'",
          )
          .all(),
      ),
    ).toEqual([{ amount: 10 }, { amount: 10 }]);
  });

  it('refuses a cached child answer after its own original budget binding is damaged', async () => {
    const project = join(root, 'damaged-child-replay');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    await host.ports.runNativeTurn(turn(project), noTools);
    await host.ports.runNativeOneShot(shot(project));
    withDb(project, (db) =>
      db
        .prepare(
          "UPDATE closure_pi_bindings SET binding_json = json_remove(binding_json, '$.runBudget') WHERE request_id LIKE 'oneshot:%'",
        )
        .run(),
    );
    const original = facts(project);
    await expect(host.ports.runNativeOneShot(shot(project))).rejects.toThrow(
      'native-one-shot-original-own-budget-mismatch',
    );
    expect(calls).toHaveLength(2);
    expect(facts(project)).toEqual(original);
  });

  it('refuses cached custom provenance after its own frozen generation binding is corrupted', async () => {
    const project = join(root, 'corrupt-custom-projection');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    const generation = { thinking: { level: 'custom' as const, custom: '8192' }, temperature: 0.4 };
    await host.ports.runNativeOneShot({
      projectPath: project,
      source: 'operation',
      invocationKey: 'custom-parent',
      attempt: 1,
      userContent: 'original custom operation',
      modelRef: model,
      thinkingLevel: 'high',
      generation,
      runPlan: { planId: 'plan-a' },
      maxOutputTokens: 128,
    });
    const input = shot(project, {
      origin: {
        sessionId: 'oneshot:operation:custom-parent',
        originalRequestId: 'oneshot:operation:custom-parent#1',
        requireNativeParent: true,
      },
    });
    await host.ports.runNativeOneShot(input);
    withDb(project, (db) => {
      const row = db
        .prepare('SELECT request_id,binding_json FROM closure_pi_bindings WHERE request_id=?')
        .get('oneshot:doc-summary:doc-1:revision-1#1') as {
        request_id: string;
        binding_json: string;
      };
      const binding = JSON.parse(row.binding_json);
      const controls = JSON.parse(binding.authority.revisions['closure.turn-controls']);
      controls.generation.temperature = 0.9;
      binding.authority.revisions['closure.turn-controls'] = JSON.stringify(controls);
      db.prepare('UPDATE closure_pi_bindings SET binding_json=? WHERE request_id=?').run(
        JSON.stringify(binding),
        row.request_id,
      );
    });
    const corrupted = facts(project);
    await expect(host.ports.runNativeOneShot(input)).rejects.toThrow();
    expect(calls).toHaveLength(2);
    expect(facts(project)).toEqual(corrupted);
  });

  it.each(['source', 'actor', 'cancel', 'binding'] as const)(
    'rechecks original %s after preparation before physical admission',
    async (drift) => {
      const project = join(root, `prepared-${drift}`);
      const calls: GatewayDispatchCall[] = [];
      const host = await openHost(project, calls);
      await host.ports.runNativeTurn(turn(project), noTools);
      const gateway = gateways.get(host)!;
      const ensureModel = gateway.ensureModel.bind(gateway);
      const spy = vi.spyOn(gateway, 'ensureModel').mockImplementation((args) => {
        const result = ensureModel(args);
        withDb(project, (db) => {
          const row = db
            .prepare(
              "SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'session' AND business_id = 'source'",
            )
            .get() as { conversation_id: string };
          if (drift === 'source')
            db.prepare(
              "UPDATE closure_pi_authority SET revisions_json = json_set(revisions_json, '$.source', 'changed-after-preparation') WHERE scope_id = ?",
            ).run(row.conversation_id);
          if (drift === 'actor')
            db.prepare("UPDATE closure_pi_authority SET actor = 'foreign' WHERE scope_id = ?").run(
              row.conversation_id,
            );
          if (drift === 'cancel')
            db.prepare(
              'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1 WHERE scope_id = ?',
            ).run(row.conversation_id);
          if (drift === 'binding')
            db.prepare(
              "UPDATE closure_pi_bindings SET binding_json = 'damaged-after-preparation' WHERE request_id = 'A'",
            ).run();
        });
        return result;
      });
      try {
        await expect(host.ports.runNativeOneShot(shot(project))).rejects.toThrow();
        expect(calls).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('refuses an original branch request after its native ancestor is cancelled', async () => {
    const project = join(root, 'ancestor-cancelled');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    const original = await host.ports.runNativeTurn(turn(project), noTools);
    expect(original.status).toBe('completed');
    if (original.status !== 'completed') throw new Error('original fixture failed');
    expect(
      (
        await host.ports.forkNativeSession!({
          projectPath: project,
          sourceSessionId: 'source',
          targetSessionId: 'branch',
          entryId: original.answerEntryId,
          sourceRevisions: { source: 'version-1' },
        })
      ).status,
    ).toBe('ok');
    expect(
      (
        await host.ports.runNativeTurn(
          turn(project, 'branch-A', { sessionId: 'branch', runPlan: undefined }),
          noTools,
        )
      ).status,
    ).toBe('completed');
    withDb(project, (db) => {
      const row = db
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'session' AND business_id = 'source'",
        )
        .get() as { conversation_id: string };
      db.prepare(
        'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1 WHERE scope_id = ?',
      ).run(row.conversation_id);
    });
    const before = calls.length;
    await expect(
      host.ports.runNativeOneShot(
        shot(project, {
          origin: { sessionId: 'branch', originalRequestId: 'branch-A', requireNativeParent: true },
        }),
      ),
    ).rejects.toThrow();
    expect(calls).toHaveLength(before);
  });

  it('does not turn an exact completed parent reference into a live summary authority or retarget it', async () => {
    const project = join(root, 'root-summary');
    const calls: GatewayDispatchCall[] = [];
    const host = await openHost(project, calls);
    await host.ports.runNativeTurn(turn(project), noTools);
    __setNativeRoutingPortsForTest(host.ports);
    const source = readFileSync(new URL('../../main/index.ts', import.meta.url), 'utf8');
    expect(source).toContain('setDocSummaryNativeRouter(routeNativeDocSummaryForProject)');
    const request: Parameters<DocSummaryNativeRouter>[0] = {
      projectPath: project,
      originalRequestId: 'A',
      origin: { sessionId: 'source', originalRequestId: 'A', requireNativeParent: true },
      runPlan: { planId: 'plan-a' },
      abortSignal: new AbortController().signal,
      docKey: 'doc-1',
      body: 'source body',
      model: {
        ...model,
        protocol: 'openai-compatible',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-test',
        capability: 'text',
      },
      target: {
        version: 1,
        kind: 'setting-md',
        projectId: 'fixture',
        settingId: 'doc-1',
        filePath: join(project, 'settings/doc-1.md'),
        relativePath: 'settings/doc-1.md',
        fileSha256: 'unqualified',
        bodySha256: 'unqualified',
        assemblyHash: 'unqualified',
        baselineSha256: 'unqualified',
        baseline: { projection: 'null', vectors: '[]' },
        source: 'unqualified',
      },
      indexPublication: {
        assertCurrent: () => {
          throw new Error('unqualified publication');
        },
        publish: async () => {
          throw new Error('unqualified publication');
        },
        validatePublished: async () => false,
      },
    };
    const before = facts(project);
    await expect(host.routeNativeDocSummary(request)).rejects.toThrow(
      'native-summary-original-context-unqualified',
    );
    await host.ports.runNativeTurn(turn(project, 'B', { runPlan: { planId: 'plan-b' } }), noTools);
    const afterB = facts(project);
    await expect(host.routeNativeDocSummary(request)).rejects.toThrow(
      'native-summary-original-context-unqualified',
    );
    await expect(
      host.routeNativeDocSummary({
        ...request,
        originalRequestId: 'B',
        origin: { ...request.origin, originalRequestId: 'B' },
        runPlan: { planId: 'plan-b' },
      }),
    ).rejects.toThrow('native-summary-original-context-unqualified');
    expect(before.attempts).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(facts(project)).toEqual(afterB);
  });
});
