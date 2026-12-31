import { afterEach, expect, it, vi } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import type { PiNativeOperationOneShotInput } from '@closure/shared-contracts';
import '../durableGatewayNativeWorkflowFixture'; // exact finite offline configuration, never account settings
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeModelRetry } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { rmBestEffort } from './piDurableFixture';
const runtimes = vi.hoisted(
  () => new Map<string, import('@closure/pi-runtime-host/runtime/piDurable/factory').ClosurePiDurableRuntime>(),
);
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime(options);
      runtimes.set(options.projectPath!, runtime);
      return runtime;
    },
  };
});
import { discardNeverAdmittedTurnIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeEmptyOperationMap';

const ref = { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' };
const projects: string[] = [];
const closers: Array<() => Promise<void>> = [];
const unregisters: Array<() => void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (unregisters.length) unregisters.pop()!();
  setTaskSlotResolver(undefined);
  for (const project of projects.splice(0)) {
    runtimes.delete(project);
    rmBestEffort(project);
  }
});
async function fixture() {
  const project = mkdtempSync(join(tmpdir(), 'native-empty-map-'));
  projects.push(project);
  setTaskSlotResolver(() => ref);
  let stage: 'ok' | 'model-error' | 'prepare-error' = 'ok';
  let dispatches = 0;
  unregisters.push(
    registerCliProviderAdapter({
      protocol: 'claude-code-cli',
      capabilities: {
        text: true,
        closureTools: false,
        streaming: true,
        structuredOutput: false,
        vision: false,
        toolIsolation: 'verified',
        dynamicTools: 'live',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
        thinkingLevels: ['off'],
      },
      discover: async () => ({
        protocol: 'claude-code-cli',
        status: 'catalog',
        checkedAt: 1,
        models: [],
      }),
      runTurn: async (input, callbacks) => {
        dispatches++;
        callbacks.onVisibleRound?.(input.requestId + ':response');
        callbacks.onUsage?.({ totalTokens: 10 }, input.requestId + ':response');
        if (stage === 'model-error') throw new Error('owned-response-lost');
        return { text: 'Owned facts', usage: { totalTokens: 10 }, usageComplete: false };
      },
      cancel: async () => {},
    }),
  );
  const host = await openClosureDialogueHost({
    projectPath: project,
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('no HTTP generation allowed');
      },
    }),
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    resolveExternalTurnMode: () => 'text-only',
    resolveExternalModel: () => ({
      ...ref,
      protocol: 'claude-code-cli',
      cliExecutable: 'owned-no-process-fixture',
      baseUrl: '',
      apiKey: '',
      capability: 'text',
    }),
    qualifyExternalTurn: () => {
      if (stage === 'prepare-error') throw new Error('owned-sdk-restart-required');
    },
  });
  closers.push(() => host.close());
  const prefix = 'decon:decon-0123456789ab:';
  const rootKey = prefix + 'material-hash:derived-hash';
  const capture = captureNativeOperation(
    {
      projectPath: project,
      roles: { extraction: { slot: 'extraction' } },
      runPlan: { planId: 'owned-job' },
    },
    () => ({ ceilingTokens: 1_000_000 }),
  );
  const original = await host.ports.runNativeOperationRoot!({
    projectPath: project,
    source: 'decon',
    invocationKey: rootKey,
    attempt: 1,
    role: 'extraction',
    rootCallKey: rootKey + ':extraction:p1a:all:call-sha256:' + 'a'.repeat(64) + '#1',
    capture,
    userContent: 'Owned root',
  });
  const callKey = rootKey + ':extraction:p1b:4:call-sha256:' + 'b'.repeat(64);
  const input: PiNativeOperationOneShotInput = {
    operation: original.operation,
    role: 'extraction',
    source: 'decon',
    invocationKey: callKey,
    attempt: 1,
    userContent: 'Owned fourth facts',
  };
  const retry = () => ({
    ...input,
    modelRetryCapture: captureNativeModelRetry({
      projectPath: project,
      source: 'decon',
      rootInvocationKey: rootKey,
      units: [{ pass: 'p1b', unit: '4' }],
    }),
  });
  const db = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'));
  return {
    host,
    project,
    prefix,
    db,
    original,
    input,
    retry,
    dispatches: () => dispatches,
    stage: (value: typeof stage) => {
      stage = value;
    },
  };
}

it('keeps complete family accounting after a real never-admitted preparation failure and admits a fresh explicit author retry', async () => {
  const f = await fixture();
  try {
    f.stage('model-error');
    await expect(f.host.ports.runNativeOperationOneShot!(f.input)).rejects.toThrow(
      'owned-response-lost',
    );
    const old = f.db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    expect(old).toHaveLength(2);
    f.stage('prepare-error');
    const failedIntent = f.retry();
    await expect(f.host.ports.runNativeOperationOneShot!(failedIntent)).rejects.toThrow(
      'owned-sdk-restart-required',
    );
    const map = f.db
      .prepare("SELECT * FROM closure_pi_session_map WHERE business_id LIKE '%author-attempt:2'")
      .get() as { conversation_id: string; business_id: string };
    expect(map).toBeTruthy();
    const shapes: Record<string, unknown> = { map };
    for (const table of [
      'conversations',
      'documents',
      'submissions',
      'tasks',
      'entries',
      'closure_pi_authority',
      'closure_pi_attempts',
      'closure_pi_boundary',
      'closure_pi_bindings',
    ]) {
      const columns = f.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      const field =
        table === 'conversations'
          ? 'id'
          : table === 'closure_pi_authority'
            ? 'scope_id'
            : columns.some((c) => c.name === 'conversation_id')
              ? 'conversation_id'
              : columns.some((c) => c.name === 'owner_id')
                ? 'owner_id'
                : undefined;
      shapes[table] = {
        columns: columns.map((c) => c.name),
        rows: field
          ? f.db.prepare(`SELECT * FROM ${table} WHERE ${field}=?`).all(map.conversation_id)
          : [],
      };
      if (table === 'documents')
        shapes.documentRevisions = f.db
          .prepare(
            "SELECT * FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE scope_kind='conversation' AND owner_id=?)",
          )
          .all(map.conversation_id);
    }
    writeFileSync(join(f.project, 'owned-pristine-shape.json'), JSON.stringify(shapes, null, 2));
    expect(f.db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(old);
    const projection = await f.host.ports.readNativeOperationFamilyUsage!({
      projectPath: f.project,
      source: 'decon',
      invocationKeyPrefix: f.prefix,
    });
    expect(projection).toMatchObject({ totalTokens: 20, calls: 2, hasUnknown: true });
    expect(projection.operations).toEqual([f.original.operation]);
    f.stage('ok');
    await expect(f.host.ports.runNativeOperationOneShot!(failedIntent)).rejects.toThrow(
      'intent-retired',
    );
    expect(f.dispatches()).toBe(2);
    const freshIntent = f.retry();
    expect((await f.host.ports.runNativeOperationOneShot!(freshIntent)).content).toBe(
      'Owned facts',
    );
    expect((await f.host.ports.runNativeOperationOneShot!(freshIntent)).content).toBe(
      'Owned facts',
    );
    await expect(f.host.ports.runNativeOperationOneShot!(failedIntent)).rejects.toThrow('retry');
    await expect(
      f.host.ports.runNativeOperationOneShot!({
        ...freshIntent,
        userContent: 'Changed immutable facts',
      }),
    ).rejects.toThrow('assignment-conflict');
    expect(f.dispatches()).toBe(3);
    expect(
      f.db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all().slice(0, 2),
    ).toEqual(old);
  } finally {
    f.db.close();
  }
});

async function empty() {
  const f = await fixture();
  f.stage('prepare-error');
  await expect(f.host.ports.runNativeOperationOneShot!(f.input)).rejects.toThrow(
    'owned-sdk-restart-required',
  );
  const map = f.db
    .prepare(
      'SELECT conversation_id,business_id FROM closure_pi_session_map ORDER BY rowid DESC LIMIT 1',
    )
    .get() as { conversation_id: string; business_id: string };
  return { ...f, map };
}
const usage = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.host.ports.readNativeOperationFamilyUsage!({
    projectPath: f.project,
    source: 'decon',
    invocationKeyPrefix: f.prefix,
  });

it.each([
  'actor',
  'project',
  'input',
  'epoch',
  'cancel',
  'cancel-generation',
  'permissions',
  'revisions',
  'role',
  'model',
  'media',
  'policy',
] as const)(
  'does not ignore a noninitial %s authority or clear its assignment cache',
  async (kind) => {
    const f = await empty();
    try {
      const assignments: Record<typeof kind, [string, string | number]> = {
        actor: ['actor', 'foreign'],
        project: ['project_path', f.project + '-foreign'],
        input: ['input_revision', 2],
        epoch: ['basis_epoch', 2],
        cancel: ['cancelled', 1],
        'cancel-generation': ['cancel_generation', 1],
        permissions: ['permissions_json', '["readonly"]'],
        revisions: ['revisions_json', '{"source":"changed"}'],
        role: ['role', 'extraction'],
        model: ['model_json', '{}'],
        media: ['media_json', '[]'],
        policy: ['policy_ceiling', 'readonly'],
      };
      const [column, value] = assignments[kind];
      f.db
        .prepare(
          `UPDATE closure_pi_authority SET ${column}=? WHERE scope='conversation' AND scope_id=?`,
        )
        .run(value, f.map.conversation_id);
      const old = f.db.prepare('SELECT * FROM closure_pi_attempts').all();
      await expect(usage(f)).rejects.toThrow('family-original-bindings-unavailable');
      const state = identity(f);
      expect(await discardNeverAdmittedTurnIdentity(runtimes.get(f.project)!.adapter, state)).toBe(
        false,
      );
      expect(state.identities.size).toBe(1);
      expect(f.db.prepare('SELECT * FROM closure_pi_attempts').all()).toEqual(old);
      expect(f.dispatches()).toBe(1);
    } finally {
      f.db.close();
    }
  },
);

it.each([
  'live',
  'inbox',
  'usage',
  'agent',
  'delta',
  'missing',
  'retired',
  'fork',
  'owner',
  'id-kind',
  'alias',
] as const)('does not ignore a modified %s document/conversation witness', async (kind) => {
  const f = await empty();
  try {
    const id = Number(f.map.conversation_id);
    const doc = f.db
      .prepare('SELECT id,created_at FROM documents WHERE owner_id=? AND kind=?')
      .get(id, 'pi.' + (['live', 'inbox', 'usage', 'agent'].includes(kind) ? kind : 'live')) as {
      id: number;
      created_at: number;
    };
    if (['live', 'inbox', 'usage', 'agent'].includes(kind))
      f.db
        .prepare('UPDATE document_revisions SET content=? WHERE document_id=?')
        .run('{"noninitial":true}', doc.id);
    else if (kind === 'delta')
      f.db
        .prepare(
          "INSERT INTO document_revisions(document_id,seq,kind,version,content) VALUES(?,?,'delta',1,'[]')",
        )
        .run(doc.id, doc.created_at + 1);
    else if (kind === 'missing') f.db.prepare('DELETE FROM documents WHERE id=?').run(doc.id);
    else if (kind === 'retired')
      f.db.prepare('UPDATE documents SET retired_at=created_at WHERE id=?').run(doc.id);
    else if (kind === 'fork')
      f.db
        .prepare('UPDATE conversations SET record=? WHERE id=?')
        .run(JSON.stringify({ id, parent: { conversationId: 1, at: 1 } }), id);
    else if (kind === 'owner')
      f.db.prepare('UPDATE conversations SET owner_task_id=1 WHERE id=?').run(id);
    else if (kind === 'id-kind')
      f.db.prepare("UPDATE record_ids SET record_type='entry' WHERE id=?").run(doc.id);
    else
      f.db
        .prepare(
          "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'oneshot',?,?,1)",
        )
        .run(f.project, f.map.business_id + ':alias', f.map.conversation_id);
    const before = f.db.prepare('SELECT * FROM closure_pi_attempts').all();
    await expect(usage(f)).rejects.toThrow('family-original-bindings-unavailable');
    expect(f.db.prepare('SELECT * FROM closure_pi_attempts').all()).toEqual(before);
    expect(f.dispatches()).toBe(1);
  } finally {
    f.db.close();
  }
});

it.each([
  'input',
  'entry',
  'task',
  'attempt',
  'boundary',
  'unknown-effect',
  'encoded-effect',
  'corrupt-binding',
] as const)('does not ignore retained %s evidence as an empty shell', async (kind) => {
  const f = await empty();
  try {
    const id = Number(f.map.conversation_id);
    if (kind === 'input' || kind === 'entry' || kind === 'task') {
      const table = kind === 'input' ? 'submissions' : kind === 'entry' ? 'entries' : 'tasks';
      const row = f.db.prepare(`SELECT * FROM ${table} LIMIT 1`).get() as Record<
        string,
        string | number | null
      >;
      const clone = {
        ...row,
        id: 900_000,
        conversation_id: id,
        record: JSON.stringify({
          ...JSON.parse(String(row.record)),
          id: 900_000,
          conversationId: id,
        }),
      };
      const columns = Object.keys(clone);
      f.db
        .prepare(
          `INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`,
        )
        .run(...Object.values(clone));
    } else if (kind === 'attempt') {
      const row = f.db.prepare('SELECT * FROM closure_pi_attempts LIMIT 1').get() as Record<
        string,
        string | number | null
      >;
      const clone = {
        ...row,
        attempt_id: 'owned-orphan-unknown',
        conversation_id: f.map.conversation_id,
        status: 'unknown',
      };
      const columns = Object.keys(clone);
      f.db
        .prepare(
          `INSERT INTO closure_pi_attempts(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`,
        )
        .run(...Object.values(clone));
    } else if (kind === 'boundary')
      f.db
        .prepare(
          "INSERT INTO closure_pi_boundary(conversation_id,kind,action,decided_at_ms) VALUES(?,'generation','hold',1)",
        )
        .run(f.map.conversation_id);
    else if (kind === 'corrupt-binding')
      f.db
        .prepare(
          "INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,'damaged','hash','{broken',1)",
        )
        .run(f.map.conversation_id);
    else
      f.db
        .prepare(
          "INSERT INTO closure_pi_occurrences(occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,claim_json) VALUES('owned-unknown','read_file','native-operation-tool',?,'hash','manifest','unknown',1,?)",
        )
        .run(
          kind === 'unknown-effect' ? f.map.business_id : 'unrelated-outer-session',
          kind === 'encoded-effect'
            ? JSON.stringify({
                encoded: JSON.stringify({ operation: { sessionId: f.map.business_id } }),
              })
            : null,
        );
    const before = f.db.prepare('SELECT * FROM closure_pi_attempts').all();
    const effects = f.db.prepare('SELECT * FROM closure_pi_occurrences').all();
    await expect(usage(f)).rejects.toThrow(/native-operation-family/);
    const state = identity(f);
    expect(await discardNeverAdmittedTurnIdentity(runtimes.get(f.project)!.adapter, state)).toBe(
      false,
    );
    expect(state.identities.size).toBe(1);
    expect(f.db.prepare('SELECT * FROM closure_pi_attempts').all()).toEqual(before);
    expect(f.db.prepare('SELECT * FROM closure_pi_occurrences').all()).toEqual(effects);
    expect(f.dispatches()).toBe(1);
  } finally {
    f.db.close();
  }
});

function identity(f: Awaited<ReturnType<typeof empty>>) {
  const requestId = f.map.business_id + '#1';
  const token = {};
  const expectedHash = 'a'.repeat(64);
  return {
    projectPath: f.project,
    actor: 'desktop-main',
    conversationId: f.map.conversation_id,
    requestId,
    token,
    expectedHash,
    activeTurns: new Map([[f.map.conversation_id, token]]),
    identities: new Map([[f.map.conversation_id + '\0' + requestId, expectedHash]]),
  };
}
it.each([
  'valid',
  'foreign-project',
  'foreign-request',
  'wrong-hash',
  'wrong-token',
  'replaced-token-after-proof',
  'replaced-hash-after-proof',
  'failed-commit',
] as const)('only clears this never-admitted memory identity: %s', async (kind) => {
  const f = await empty();
  try {
    const state = identity(f);
    const originalKey = [...state.identities.keys()][0];
    if (kind === 'foreign-project') state.projectPath += '-foreign';
    if (kind === 'foreign-request') {
      state.requestId = 'foreign#1';
      state.identities.set(state.conversationId + '\0' + state.requestId, state.expectedHash);
    }
    if (kind === 'wrong-hash') state.expectedHash = 'b'.repeat(64);
    if (kind === 'wrong-token') state.activeTurns.set(state.conversationId, {});
    const actual = runtimes.get(f.project)!.adapter;
    const adapter = {
      transactionSyncQueued: async <T>(
        fn: Parameters<typeof actual.transactionSyncQueued<T>>[0],
      ): Promise<T> => {
        const proof = await actual.transactionSyncQueued(fn);
        if (kind === 'replaced-token-after-proof') state.activeTurns.set(state.conversationId, {});
        if (kind === 'replaced-hash-after-proof') state.identities.set(originalKey, 'b'.repeat(64));
        if (kind === 'failed-commit') throw new Error('owned-commit-uncertain');
        return proof;
      },
    };
    if (kind === 'failed-commit')
      await expect(discardNeverAdmittedTurnIdentity(adapter, state)).rejects.toThrow(
        'commit-uncertain',
      );
    else expect(await discardNeverAdmittedTurnIdentity(adapter, state)).toBe(kind === 'valid');
    expect(state.identities.has(originalKey)).toBe(kind !== 'valid');
    expect(f.dispatches()).toBe(1);
    expect(f.db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()).toEqual({ n: 1 });
  } finally {
    f.db.close();
  }
});

it('keeps an admitted partial/unknown retry token eligible only for its existing finite relative continuation and exact replay', async () => {
  const f = await fixture();
  try {
    f.stage('model-error');
    await expect(f.host.ports.runNativeOperationOneShot!(f.input)).rejects.toThrow(
      'owned-response-lost',
    );
    const intent = f.retry();
    await expect(f.host.ports.runNativeOperationOneShot!(intent)).rejects.toThrow(
      'owned-response-lost',
    );
    const previous = f.db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    expect(previous).toHaveLength(3);
    f.stage('ok');
    const second = { ...intent, attempt: 2 };
    expect((await f.host.ports.runNativeOperationOneShot!(second)).content).toBe('Owned facts');
    expect((await f.host.ports.runNativeOperationOneShot!(second)).content).toBe('Owned facts');
    expect(f.dispatches()).toBe(4);
    const attempts = f.db
      .prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid')
      .all() as Array<{ outcome_json: string }>;
    expect(attempts.slice(0, 3)).toEqual(previous);
    expect(new Set(attempts.map((a) => JSON.parse(a.outcome_json).runBudget.budgetRef)).size).toBe(
      1,
    );
    expect((await usage(f)).calls).toBe(4);
  } finally {
    f.db.close();
  }
});

// 2026-10-20 依赖现代化（check 补位）：pi-durable 1.3.0 双形状 pristine 的三块缺失锁，
// 直接断言真实入口 discardNeverAdmittedTurnIdentity（内部即 isNeverAdmittedOperationMap
// 读侧证明），不经 usage 投影间接观察输出。
it('admits a genuine unchanged legacy four-document conversation (pre-provider 1.0.0 shape)', async () => {
  const f = await empty();
  try {
    const id = Number(f.map.conversation_id);
    const provider = f.db
      .prepare('SELECT id FROM documents WHERE owner_id=? AND kind=?')
      .get(id, 'pi.provider') as { id: number } | undefined;
    expect(provider).toBeTruthy(); // 1.3.0 夹具在降级前恒 5 文档
    f.db.prepare('DELETE FROM document_revisions WHERE document_id=?').run(provider!.id);
    f.db.prepare('DELETE FROM documents WHERE id=?').run(provider!.id);
    expect(f.db.prepare('SELECT count(*) AS n FROM documents WHERE owner_id=?').get(id)).toEqual({
      n: 4,
    });
    const state = identity(f);
    expect(await discardNeverAdmittedTurnIdentity(runtimes.get(f.project)!.adapter, state)).toBe(
      true,
    );
    expect(state.identities.size).toBe(0);
  } finally {
    f.db.close();
  }
});
it.each([
  ['empty-session-id', JSON.stringify({ sessionId: '' })],
  ['non-string-session-id', JSON.stringify({ sessionId: 7 })],
  ['extra-key', JSON.stringify({ sessionId: 'owned', extra: 1 })],
  ['zero-key', '{}'],
])(
  'refuses a tampered pi.provider identity seed (%s) without clearing the identity',
  async (_kind, record) => {
    const f = await empty();
    try {
      const doc = f.db
        .prepare('SELECT id FROM documents WHERE owner_id=? AND kind=?')
        .get(Number(f.map.conversation_id), 'pi.provider') as { id: number };
      f.db
        .prepare('UPDATE document_revisions SET content=? WHERE document_id=?')
        .run(record, doc.id);
      const state = identity(f);
      expect(await discardNeverAdmittedTurnIdentity(runtimes.get(f.project)!.adapter, state)).toBe(
        false,
      );
      expect(state.identities.size).toBe(1);
    } finally {
      f.db.close();
    }
  },
);
it.each([
  ['misnamed-provider', 'pi.provider'],
  ['core-deleted', 'pi.usage'],
])('refuses a %s masquerade that keeps a plausible document count', async (kind, docKind) => {
  const f = await empty();
  try {
    const doc = f.db
      .prepare('SELECT id FROM documents WHERE owner_id=? AND kind=?')
      .get(Number(f.map.conversation_id), docKind) as { id: number };
    if (kind === 'misnamed-provider')
      f.db.prepare('UPDATE documents SET kind=? WHERE id=?').run('pi.providerX', doc.id);
    else {
      f.db.prepare('DELETE FROM document_revisions WHERE document_id=?').run(doc.id);
      f.db.prepare('DELETE FROM documents WHERE id=?').run(doc.id);
    }
    const state = identity(f);
    expect(await discardNeverAdmittedTurnIdentity(runtimes.get(f.project)!.adapter, state)).toBe(
      false,
    );
    expect(state.identities.size).toBe(1);
  } finally {
    f.db.close();
  }
});
