import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { CliProviderAdapter, ModelConfig } from '@closure/shared-contracts';
const state = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => state.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-telemetry-completion/1',
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  PiGatewayServices,
  type ModelAttemptSettlement,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import {
  cliProviderCompletionSchema,
  cliCompletionTextHash,
  type CliProviderCompletionWrite,
} from '@closure/pi-runtime-host/runtime/piDurable/cliProviderCompletion';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { ProtocolHttpError } from '@closure/model-protocols';
import { rmBestEffort } from './piDurableFixture';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

const roots: string[] = [],
  hosts: ClosureDialogueHost[] = [],
  unregister: (() => void)[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (unregister.length) unregister.pop()!();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmBestEffort(root);
});
type Fault =
  | 'failure'
  | 'fallback-winner'
  | 'late-cancel'
  | 'invalid-usage'
  | 'actor'
  | 'task'
  | 'target'
  | 'source'
  | 'binding'
  | 'binding-hash'
  | 'epoch-media'
  | 'missing-authority'
  | 'corrupt-authority'
  | 'foreign-authority'
  | 'issue-epoch-race'
  | 'epoch-terminal';
type Row = { attempt_id: string; status: string; outcome_json: string; usage_json: string | null };
function rows(root: string) {
  const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
  try {
    return db
      .prepare("SELECT * FROM closure_pi_attempts WHERE status!='denied' ORDER BY rowid")
      .all() as Row[];
  } finally {
    db.close();
  }
}

async function scenario(known: boolean, fault?: Fault) {
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const root = mkdtempSync(join(tmpdir(), 'owned-cli-completion-'));
  roots.push(root);
  const executable = join(root, 'owned-entry.exe');
  writeFileSync(executable, 'Finite entry; never executed.');
  if (fault === 'issue-epoch-race') {
    const issue = ClosurePiAuthority.prototype.issueTurnAuthorityQueued;
    vi.spyOn(ClosurePiAuthority.prototype, 'issueTurnAuthorityQueued').mockImplementation(
      async function (this: ClosurePiAuthority, ...args) {
        const issued = await issue.apply(this, args);
        const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'));
        try {
          expect(
            db
              .prepare(
                'UPDATE closure_pi_authority SET basis_epoch=basis_epoch+1 WHERE scope=? AND scope_id=?',
              )
              .run(args[0].scope, args[0].scopeId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
        return issued;
      },
    );
  }
  const ref = { keyId: 'owned-cli-completion', modelId: 'exact-model' },
    controller = new AbortController();
  const capabilities: CliProviderAdapter['capabilities'] = {
    text: true,
    streaming: true,
    closureTools: false,
    structuredOutput: false,
    vision: false,
    toolIsolation: 'verified',
    dynamicTools: 'unverified',
    roundLimit: 'provider',
    usage: 'turn',
    exactResume: false,
  };
  let calls = 0,
    mediaReleases = 0,
    liveFault = fault;
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities,
    resolveExecutable: async () => executable,
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'catalog',
      checkedAt: Date.now(),
      models: [],
    }),
    qualifyTurn: async () => ({
      ...capabilities,
      executableVersion: 'owned-controlled',
      executableArtifacts: [executable],
    }),
    prepareTurn: async (input) => {
      let closed = false,
        consumed = false;
      return {
        qualification: await adapter.qualifyTurn!(input),
        assertCurrent: async (signal) => {
          signal.throwIfAborted();
          if (closed) throw new Error('owned closed source');
        },
        close: async () => {
          closed = true;
        },
        run: async (turn, callbacks) => {
          if (closed || consumed) throw new Error('owned lease reused');
          consumed = true;
          calls++;
          if (liveFault === 'fallback-winner' && turn.modelId === ref.modelId)
            throw new ProtocolHttpError('owned eligible server failure', 503);
          callbacks.onVisibleRound('exact-response');
          callbacks.onUsage(
            { promptTokens: 8, completionTokens: 5, totalTokens: 13 },
            'exact-response',
          );
          if (liveFault === 'failure') throw new Error('owned actual provider failure');
          if (liveFault === 'invalid-usage') callbacks.onUsage({ totalTokens: -1 }, 'invalid');
          if (liveFault === 'late-cancel')
            controller.abort(new Error('owned author cancel before late success'));
          if (
            liveFault &&
            [
              'epoch-media',
              'epoch-terminal',
              'missing-authority',
              'corrupt-authority',
              'foreign-authority',
            ].includes(liveFault)
          ) {
            const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'));
            try {
              if (liveFault === 'epoch-media' || liveFault === 'epoch-terminal') {
                const before = db
                  .prepare('SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?')
                  .get('conversation', turn.nativeReference.conversationId) as Record<
                  string,
                  unknown
                >;
                expect(
                  db
                    .prepare(
                      'UPDATE closure_pi_authority SET basis_epoch=basis_epoch+1 WHERE scope=? AND scope_id=?',
                    )
                    .run('conversation', turn.nativeReference.conversationId).changes,
                ).toBe(1);
                const after = db
                  .prepare('SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?')
                  .get('conversation', turn.nativeReference.conversationId) as Record<
                  string,
                  unknown
                >;
                expect({ ...after, basis_epoch: before.basis_epoch }).toEqual(before);
              } else {
                const row = db
                  .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id=?')
                  .get(turn.nativeReference.attemptId) as { outcome_json: string };
                const value = JSON.parse(row.outcome_json);
                if (liveFault === 'missing-authority') delete value.externalAuthoritySnapshot;
                else if (liveFault === 'corrupt-authority')
                  value.externalAuthoritySnapshot.version = 2;
                else value.externalAuthoritySnapshot.scopeId = 'foreign';
                db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
                  JSON.stringify(value),
                  turn.nativeReference.attemptId,
                );
              }
            } finally {
              db.close();
            }
            if (liveFault !== 'epoch-terminal') {
              expect(typeof callbacks.onInputMediaAccess).toBe('function');
              await callbacks.onInputMediaAccess!();
              mediaReleases++;
            }
          }
          return {
            text: 'Exact returned output.\n',
            usage: { promptTokens: 8, completionTokens: 5, totalTokens: 13 },
            usageComplete: known,
          };
        },
      };
    },
    runTurn: async () => {
      throw new Error('prepared route required');
    },
    cancel: async () => undefined,
  };
  unregister.push(registerCliProviderAdapter(adapter));
  state.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Owned completion',
        protocol: 'claude-code-cli',
        apiKey: '',
        cliExecutable: executable,
        models: [ref.modelId, 'finite-successor'].map((modelId) => ({
          id: modelId,
          alias: modelId,
          capability: 'text' as const,
          enabled: true,
        })),
      },
    ],
  };
  const gateway = createGatewayModels();
  const open = async () => {
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: {
        resolve: (id) => (id === 'finite' ? { ceilingTokens: 8000000 } : undefined),
      },
      resolveExternalModel: (value) => resolveModel(value),
      resolveExternalTurnMode: () => 'text-only',
    });
    hosts.push(host);
    return host;
  };
  let host = await open();
  let captured:
    | {
        service: PiGatewayServices;
        attemptId: string;
        settlement: ModelAttemptSettlement;
        input: CliProviderCompletionWrite;
      }
    | undefined;
  const settle = PiGatewayServices.prototype.settleModelAttemptQueued;
  vi.spyOn(PiGatewayServices.prototype, 'settleModelAttemptQueued').mockImplementation(function (
    this: PiGatewayServices,
    id,
    outcome,
    completion,
  ) {
    if (completion) {
      captured = { service: this, attemptId: id, settlement: outcome, input: completion };
      if (process.env.SA06_COLD_EVIDENCE_DIR) {
        const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          writeFileSync(
            join(process.env.SA06_COLD_EVIDENCE_DIR, 'completion-binding-diagnostic.json'),
            JSON.stringify(
              {
                current: db
                  .prepare('SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?')
                  .get('conversation', completion.carrier.conversationId),
                binding: db
                  .prepare(
                    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                  )
                  .get(completion.carrier.conversationId, completion.originalRequestId),
                carrier: completion.carrier,
              },
              null,
              2,
            ),
          );
        } finally {
          db.close();
        }
      }
      if (
        liveFault &&
        ['actor', 'task', 'target', 'source', 'binding', 'binding-hash'].includes(liveFault)
      ) {
        const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'));
        try {
          if (liveFault === 'actor')
            db.prepare('UPDATE closure_pi_attempts SET actor=? WHERE attempt_id=?').run(
              'foreign',
              id,
            );
          else if (liveFault === 'task')
            db.prepare('UPDATE closure_pi_attempts SET task_id=? WHERE attempt_id=?').run(
              '999999',
              id,
            );
          else if (liveFault === 'binding')
            db.prepare(
              'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
            ).run('{}', completion.carrier.conversationId, completion.originalRequestId);
          else if (liveFault === 'binding-hash') {
            const row = db
              .prepare(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              )
              .get(completion.carrier.conversationId, completion.originalRequestId) as {
              binding_json: string;
            };
            const value = JSON.parse(row.binding_json);
            value.payloadHash = '0'.repeat(64);
            db.prepare(
              'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
            ).run(
              JSON.stringify(value),
              completion.carrier.conversationId,
              completion.originalRequestId,
            );
          } else {
            const value = JSON.parse(rows(root).find((row) => row.attempt_id === id)!.outcome_json);
            if (liveFault === 'target') value.cliInvocation.target.modelRef.modelId = 'foreign';
            else value.cliInvocation.target.executionSource.artifacts[0].sha256 = '0'.repeat(64);
            db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
              JSON.stringify(value),
              id,
            );
          }
        } finally {
          db.close();
        }
      }
    }
    return settle.call(this, id, outcome, completion);
  });
  const run = (requestId = 'exact-original', signal = controller.signal) =>
    host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'exact-parent',
        requestId,
        ...(liveFault === 'fallback-winner'
          ? { fallbacks: [{ ref: { ...ref, modelId: 'finite-successor' } }] }
          : {}),
        modelRef: ref,
        userContent: 'Exact finite user input.',
        runPlan: { planId: 'finite' },
        tools: [],
        permissionMode: 'readonly',
        abort: signal,
        onEvent: () => undefined,
      },
      async () => {
        throw new Error('no effects');
      },
    );
  const result = await run(),
    before = rows(root);
  if (fault === 'issue-epoch-race') {
    expect(result.status).toBe('error');
    if (result.status === 'error')
      expect(result.error).toContain('external-owner-authority-issue-drift');
    expect(before).toHaveLength(0);
    expect(calls).toBe(0);
    return;
  }
  const first = before[0],
    outcome = JSON.parse(first.outcome_json);
  if (fault === 'fallback-winner') {
    expect(result.status, JSON.stringify(result)).toBe('completed');
    expect(before).toHaveLength(2);
    expect(calls).toBe(2);
    expect(outcome.cliProviderCompletion).toBeUndefined();
    expect(first.status).toBe('unknown');
    expect(outcome.runBudget.settledTokens).toBeUndefined();
    expect(outcome.runBudget.reservedTokens).toBe(65536);
    const winner = JSON.parse(before[1].outcome_json);
    expect(winner.cliProviderCompletion.attemptId).toBe(before[1].attempt_id);
    expect(winner.cliInvocation.target.fallbackIndex).toBe(1);
    expect(winner.cliProviderCompletion.taskId).toBe(
      JSON.parse(first.outcome_json).cliInvocation.taskId,
    );
    return;
  }
  if (fault) {
    expect(result.status, JSON.stringify(result)).toBe(
      fault === 'late-cancel' ? 'aborted' : 'error',
    );
    expect(outcome.cliProviderCompletion).toBeUndefined();
    expect(outcome.runBudget.settledTokens).toBeUndefined();
    expect(outcome.runBudget.reservedTokens).toBe(65536);
    if (
      ['epoch-media', 'missing-authority', 'corrupt-authority', 'foreign-authority'].includes(fault)
    ) {
      expect(calls).toBe(1);
      expect(mediaReleases).toBe(0);
      if (result.status === 'error')
        expect(result.error).toContain(
          fault === 'epoch-media'
            ? 'external-owner-authority-drift'
            : 'external-continuation-authority-snapshot-mismatch',
        );
    }
    if (fault === 'failure') {
      liveFault = undefined;
      expect((await run('fresh-author-original', new AbortController().signal)).status).toBe(
        'completed',
      );
      expect(rows(root)[0]).toEqual(first);
      expect(JSON.parse(rows(root)[1].outcome_json).cliProviderCompletion).toBeDefined();
    }
  } else {
    expect(result.status, JSON.stringify(result)).toBe('completed');
    const fact = cliProviderCompletionSchema.parse(outcome.cliProviderCompletion);
    if (fact.phase !== 'generation') throw new Error('generation completion phase required');
    expect(fact.attemptId).toBe(first.attempt_id);
    expect(fact.textSha256).toBe(cliCompletionTextHash('Exact returned output.\n'));
    expect(fact.phase).toBe('generation');
    expect(fact.ordinal).toBe(1);
    expect('summaryTextSha256' in fact).toBe(false);
    expect(
      cliProviderCompletionSchema.safeParse({ ...fact, phase: 'compaction-summary' }).success,
    ).toBe(false);
    expect(
      cliProviderCompletionSchema.safeParse({ ...fact, summaryTextSha256: fact.textSha256 })
        .success,
    ).toBe(false);
    expect(first.status).toBe(known ? 'settled' : 'unknown');
    expect(outcome.cliUsageComplete).toBe(known);
    expect(outcome.runBudget.reservedTokens).toBe(65536);
    if (!known) expect(outcome.runBudget.settledTokens).toBeUndefined();
    expect(captured).toBeDefined();
    const write = { ...captured!.input, assertLive: () => undefined };
    await settle.call(captured!.service, captured!.attemptId, captured!.settlement, write);
    expect(rows(root)[0].outcome_json).toBe(first.outcome_json);
    await expect(
      settle.call(captured!.service, captured!.attemptId, captured!.settlement, {
        ...write,
        text: 'foreign hash',
      }),
    ).rejects.toThrow('completion-conflict-mismatch');
    expect(rows(root)).toEqual(before);
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    host = await open();
    expect(await run()).toEqual(result);
    expect(rows(root)).toEqual(before);
    expect(calls).toBe(1);
  }
}

it.each([true, false])(
  'writes exact successful provider completion without inventing complete telemetry; known=%s',
  async (known) => {
    await scenario(known);
  },
);
it.each<Fault>([
  'failure',
  'fallback-winner',
  'late-cancel',
  'invalid-usage',
  'actor',
  'task',
  'target',
  'source',
  'binding',
  'binding-hash',
])('never writes a completion fact for %s or borrows a later winner', async (fault) => {
  await scenario(false, fault);
});
it.each<Fault>(['epoch-media', 'missing-authority', 'corrupt-authority', 'foreign-authority'])(
  'refuses actual native media release for %s without another request or released hold',
  async (fault) => {
    await scenario(false, fault);
  },
);
it.each<Fault>(['issue-epoch-race', 'epoch-terminal'])(
  'retains the exact issuance and terminal authority across %s',
  async (fault) => {
    await scenario(false, fault);
  },
);
