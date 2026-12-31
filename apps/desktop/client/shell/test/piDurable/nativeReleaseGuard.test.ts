import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  CliPreparedTurn,
  CliProviderAdapter,
  CliTurnCallbacks,
  CliTurnInput,
  ModelConfig,
} from '@closure/shared-contracts';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

const selected = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => ({
      isEmpty: () => bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a',
      getSize: () => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }),
      resize: () => {
        throw new Error('original must not resize');
      },
    }),
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => selected.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-native-release/1',
}));
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
  retirePreparedReleaseValidations,
  validatePreparedNativeRelease,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { setCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import { __setAgentImagePartsCoreForTest } from '../../main/ipc/agentImageParts';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { prepareOriginalVisionImage, prepareVisionImage } from '@closure/media-research/research/visionAnalysis';
import { rmBestEffort } from './piDurableFixture';

const roots: string[] = [],
  hosts: ClosureDialogueHost[] = [],
  disposers: (() => void)[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (disposers.length) disposers.pop()!();
  vi.restoreAllMocks();
  __setAgentImagePartsCoreForTest(null);
  for (const root of roots.splice(0)) rmBestEffort(root);
});
const capabilities: CliProviderAdapter['capabilities'] = {
  text: true,
  streaming: true,
  closureTools: true,
  structuredOutput: true,
  vision: true,
  toolIsolation: 'verified',
  dynamicTools: 'rebuild',
  roundLimit: 'provider',
  usage: 'turn',
  exactResume: false,
  outputTokenLimit: true,
};
function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    resolve: () => resolve(),
  };
}
const callbacksOf = (): CliTurnCallbacks => ({
  onVisibleRound: () => undefined,
  onUsage: () => undefined,
  onDelta: () => undefined,
  onAssistant: async () => [],
  onInputMediaAccess: async () => undefined,
});
const preparedOf = (): CliPreparedTurn => ({
  qualification: capabilities,
  assertCurrent: async () => undefined,
  run: async () => ({ text: 'not executed' }),
  close: async () => undefined,
});
function unitBinding() {
  const owned = preparedOf(),
    raw = preparedOf(),
    callbacks = callbacksOf();
  const input: CliTurnInput = {
    protocol: 'claude-code-cli',
    executable: 'owned-entry',
    keyId: 'owned',
    modelId: 'finite',
    projectPath: 'owned-project',
    sessionId: 'physical',
    requestId: 'original',
    mode: 'text-only',
    nativeReference: {
      conversationId: '1',
      taskId: '2',
      attemptId: 'exact-attempt',
      originalRequestId: 'original',
    },
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 10000,
      maxVisibleRounds: 3,
      reservationTokens: 128,
    },
    system: '',
    messages: [],
    tools: [],
    maxRounds: 3,
    signal: new AbortController().signal,
  };
  const audit = vi.fn(async () => undefined),
    legacy = vi.fn(async () => undefined);
  const retire = registerNativeReleaseValidation(owned, input, callbacks, audit);
  const unbind = bindPreparedReleaseValidation(raw, owned, input, callbacks);
  return { owned, raw, callbacks, input, audit, legacy, retire, unbind };
}

it('performs a new validation per exact call; missing registration executes the complete legacy gate', async () => {
  const f = unitBinding();
  await validatePreparedNativeRelease(f.raw, f.input, f.callbacks, f.legacy);
  await validatePreparedNativeRelease(f.raw, f.input, f.callbacks, f.legacy);
  expect(f.audit).toHaveBeenCalledTimes(2);
  expect(f.legacy).not.toHaveBeenCalled();
  await validatePreparedNativeRelease(f.raw, f.input, { ...f.callbacks }, f.legacy);
  expect(f.legacy).toHaveBeenCalledTimes(1);
  f.unbind();
  f.retire();
});
it.each(['raw', 'input', 'physical', 'budget', 'callback', 'owner', 'retired'] as const)(
  'refuses %s mismatches without taking the legacy path',
  async (fault) => {
    const f = unitBinding();
    let raw = f.raw,
      input = f.input;
    if (fault === 'raw') raw = preparedOf();
    if (fault === 'input') input = { ...input };
    if (fault === 'physical') (input.nativeReference as { taskId: string }).taskId = 'foreign';
    if (fault === 'budget') (input.budget as { maxVisibleRounds: number }).maxVisibleRounds++;
    if (fault === 'callback')
      Object.assign(f.callbacks, { onInputMediaAccess: async () => undefined });
    if (fault === 'owner') retirePreparedReleaseValidations(f.owned);
    if (fault === 'retired') f.unbind();
    await expect(validatePreparedNativeRelease(raw, input, f.callbacks, f.legacy)).rejects.toThrow(
      'cli-native-release-',
    );
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.legacy).not.toHaveBeenCalled();
    f.retire();
  },
);
it('cannot bind the registered function to another owned wrapper or consume the binding twice', () => {
  const f = unitBinding();
  expect(() => bindPreparedReleaseValidation(f.raw, preparedOf(), f.input, f.callbacks)).toThrow(
    'cli-native-release-owner-mismatch',
  );
  expect(() => bindPreparedReleaseValidation(f.raw, f.owned, f.input, f.callbacks)).toThrow(
    'cli-native-release-owner-mismatch',
  );
  f.unbind();
  f.retire();
});
it('rejects a late validation when close invalidates its exact live registration', async () => {
  const f = unitBinding(),
    entered = deferred(),
    released = deferred();
  f.unbind();
  f.retire();
  const callbacks = callbacksOf();
  registerNativeReleaseValidation(f.owned, f.input, callbacks, async () => {
    entered.resolve();
    await released.promise;
  });
  bindPreparedReleaseValidation(f.raw, f.owned, f.input, callbacks);
  const running = validatePreparedNativeRelease(f.raw, f.input, callbacks, f.legacy);
  await entered.promise;
  retirePreparedReleaseValidations(f.owned);
  released.resolve();
  await expect(running).rejects.toThrow('cli-native-release-binding-mismatch');
  expect(f.legacy).not.toHaveBeenCalled();
});

type Fault =
  | 'epoch'
  | 'source'
  | 'artifact'
  | 'consent'
  | 'cancel'
  | 'deadline'
  | 'rounds'
  | 'tokens'
  | 'image'
  | 'image-ok'
  | 'anchor'
  | 'tool-wait'
  | 'tool-ok';
type Row = {
  attempt_id: string;
  task_id: string;
  phase: string;
  status: string;
  outcome_json: string;
};
function read<T>(root: string, sql: string, ...args: unknown[]): T[] {
  const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
}
async function nativeFixture(
  fault?: Fault,
  injected = false,
  summaries = false,
  manualSource = false,
) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const root = mkdtempSync(join(tmpdir(), 'owned-release-guard-'));
  roots.push(root);
  const executable = join(root, 'finite-entry.exe'),
    auth = join(root, 'synthetic-auth.json');
  writeFileSync(executable, 'Finite controlled carrier; never started.');
  writeFileSync(auth, 'original owned material');
  const ref = { keyId: 'owned-release', modelId: 'target' },
    seed = { ...ref, modelId: 'seed' };
  selected.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Owned release fixture',
        protocol: 'claude-code-cli',
        apiKey: '',
        cliExecutable: executable,
        models: [ref, seed].map((item) => ({
          id: item.modelId,
          alias: item.modelId,
          capability: 'text' as const,
          enabled: true,
        })),
      },
    ],
  };
  setCliBridgeConsent('claude-code-cli', 'granted');
  const abort = new AbortController();
  const audits: number[] = [],
    closed: number[] = [],
    snapshots: number[][] = [],
    legacyCalls: number[] = [];
  const retained: { raw: CliPreparedTurn; input: CliTurnInput; callbacks: CliTurnCallbacks }[] = [];
  let gates = 0,
    releases = 0,
    tools = 0,
    target = false,
    mutationDone = false,
    sourceValidations = 0;
  let inGate: { input: CliTurnInput; callbacks: CliTurnCallbacks; lease: number } | undefined;
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=',
    'base64',
  );
  const imagePath = join(root, 'original.png');
  writeFileSync(imagePath, image);
  if (fault === 'image' || fault === 'image-ok')
    __setAgentImagePartsCoreForTest({
      prepareImage: prepareVisionImage,
      prepareOriginalImage: prepareOriginalVisionImage,
      readModelConfig: () => selected.config!,
      resolveModelRef: (value) => ({ ...resolveModel(value), vision: true }),
      nativeRelay: async () => {
        throw new Error('original cannot relay');
      },
    });
  const mutateSource = () => {
    if (!target || mutationDone) return;
    mutationDone = true;
    if (fault === 'source' || fault === 'tool-wait') writeFileSync(auth, 'changed owned material');
    if (fault === 'artifact') writeFileSync(executable, 'changed entry bytes');
    if (fault === 'image') writeFileSync(imagePath, 'changed original bytes');
  };
  if (['source', 'artifact', 'image'].includes(fault ?? '')) {
    const original = PiGatewayServices.prototype.assertExternalContinuation;
    vi.spyOn(PiGatewayServices.prototype, 'assertExternalContinuation').mockImplementation(
      async function (this: PiGatewayServices, ...args) {
        await original.apply(this, args);
        mutateSource();
      },
    );
  }
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities,
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'catalog',
      models: [],
      checkedAt: Date.now(),
    }),
    resolveExecutable: async () => executable,
    qualifyTurn: async () => ({
      ...capabilities,
      executableVersion: 'owned-current',
      executableArtifacts: [executable],
    }),
    prepareTurn: async () => {
      const lease = audits.push(0) - 1;
      let consumed = false,
        ended = false;
      const raw: CliPreparedTurn = {
        qualification: {
          ...capabilities,
          executableVersion: 'owned-current',
          executableArtifacts: [executable],
        },
        assertCurrent: async (signal) => {
          audits[lease]++;
          signal.throwIfAborted();
          if (ended || readFileSync(auth, 'utf8') !== 'original owned material')
            throw new Error('owned-release-source-changed');
          if (inGate && target && !mutationDone) {
            if (fault === 'consent') {
              mutationDone = true;
              setCliBridgeConsent('claude-code-cli', 'revoked');
            }
            if (fault === 'cancel') {
              mutationDone = true;
              abort.abort(new DOMException('Owned cancellation', 'AbortError'));
            }
            if (fault === 'deadline') {
              mutationDone = true;
              vi.spyOn(Date, 'now').mockReturnValue(inGate.input.budget.deadlineMs + 1);
            }
            if (fault === 'rounds') {
              mutationDone = true;
              inGate.callbacks.onVisibleRound('at-original-bound');
            }
            if (fault === 'tokens') {
              mutationDone = true;
              inGate.callbacks.onUsage(
                { totalTokens: inGate.input.budget.softTokenLimit! },
                'at-original-token-bound',
              );
            }
          }
          signal.throwIfAborted();
        },
        close: async () => {
          if (!ended) {
            closed.push(lease);
            ended = true;
          }
        },
        run: async (input, callbacks) => {
          if (consumed || ended) throw new Error('owned finite lease consumed');
          consumed = true;
          retained.push({ raw, input, callbacks });
          if (fault === 'image-ok') {
            const original = input.messages
              .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
              .find((part) => part.type === 'image');
            expect(original).toMatchObject({
              type: 'image',
              image: { b64Json: image.toString('base64'), mimeType: 'image/png' },
            });
          }
          const summary =
            JSON.parse(
              read<{ record: string }>(
                root,
                'SELECT record FROM tasks WHERE id=?',
                Number(input.nativeReference.taskId),
              )[0].record,
            ).kind === 'pi.compaction';
          if (target && fault === 'anchor' && !summary) {
            const anchor = retained.filter((item) => item !== retained.at(-1)).at(-1);
            if (anchor) await anchor.raw.close();
          }
          if (target && fault === 'epoch') {
            const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'));
            try {
              expect(
                db
                  .prepare(
                    "UPDATE closure_pi_authority SET basis_epoch=basis_epoch+1 WHERE scope='conversation' AND scope_id=?",
                  )
                  .run(input.nativeReference.conversationId).changes,
              ).toBe(1);
            } finally {
              db.close();
            }
          }
          const gate = async () => {
            const before = [...audits];
            gates++;
            inGate = { input, callbacks, lease };
            try {
              await validatePreparedNativeRelease(raw, input, callbacks, async () => {
                legacyCalls.push(lease);
                await raw.assertCurrent(input.signal);
                await callbacks.onInputMediaAccess!();
                await raw.assertCurrent(input.signal);
              });
            } finally {
              inGate = undefined;
              snapshots.push(audits.map((count, index) => count - (before[index] ?? 0)));
            }
          };
          await gate();
          releases++;
          if (input.mode === 'closure-tools' && input.tools.length) {
            await callbacks.onAssistant({
              id: 'owned-read',
              boundary: 'tool-boundary',
              text: 'Read the approved source.',
              toolCalls: [{ id: 'owned-read-call', name: 'owned_read', arguments: {} }],
            });
            await gate();
            releases++;
          }
          if (target && !fault && !summary) {
            await gate();
            releases++;
          }
          callbacks.onVisibleRound(`owned-response-${lease}`);
          const usage = {
            promptTokens: Math.ceil(JSON.stringify(input.messages).length / 4),
            completionTokens: 5,
            totalTokens: Math.ceil(JSON.stringify(input.messages).length / 4) + 5,
          };
          callbacks.onUsage(usage, `owned-usage-${lease}`);
          return {
            text: summary ? '## Goal\nExact retained summary.' : 'Owned accepted answer.',
            usage,
            usageComplete: true,
          };
        },
      };
      return raw;
    },
    runTurn: async () => {
      throw new Error('native prepared route only');
    },
  };
  disposers.push(registerCliProviderAdapter(adapter));
  const gateway = createGatewayModels();
  for (const model of [seed, ref]) {
    const contextWindow = model === seed ? 200000 : summaries ? 50000 : 200000;
    gateway.setModelHardLimits(ref.keyId, model.modelId, {
      version: 1,
      contextWindow,
      maxOutputTokens: 64,
      provenance: 'owned finite native gate',
    });
    gateway.ensureModel({ ...model, contextWindow, maxTokens: 64 });
  }
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    runBudgetPlans: {
      resolve: (id) => (id === 'owned-release-plan' ? { ceilingTokens: 8000000 } : undefined),
    },
    ...(injected ? { qualifyExternalTurn: () => undefined } : {}),
  });
  hosts.push(host);
  const run = (requestId: string, modelRef = ref) =>
    host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'owned-parent',
        requestId,
        modelRef,
        userContent:
          fault === 'image' || fault === 'image-ok'
            ? [
                { type: 'text', text: 'Read original pixels.' },
                {
                  type: 'image-reference',
                  path: 'original.png',
                  expectedBytes: image.length,
                  sha256: createHash('sha256').update(image).digest('hex'),
                },
              ]
            : modelRef === seed
              ? 'Retain these facts: ' + 'brass clock evidence '.repeat(12000)
              : 'Use the retained facts.',
        runPlan: { planId: 'owned-release-plan' },
        tools: ['consent', 'tool-wait', 'tool-ok'].includes(fault ?? '')
          ? [
              {
                id: 'owned_read',
                description: 'Read only',
                parametersJson: { type: 'object', properties: {} },
              },
            ]
          : [],
        permissionMode: 'readonly',
        maxRounds: fault === 'rounds' ? 1 : 5,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async () => {
        tools++;
        if (fault === 'tool-wait') {
          const wait = deferred();
          queueMicrotask(() => {
            mutateSource();
            wait.resolve();
          });
          await wait.promise;
        }
        return { output: 'Actual admitted readonly result.' };
      },
    );
  if (summaries) {
    expect((await run('seed1', seed)).status).toBe('completed');
    expect((await run('seed2', seed)).status).toBe('completed');
  }
  // openClosureDialogueHost is intentionally lazy; only the real seed turns
  // have created a database at this point. Do not pre-initialize admission.
  const previousRows = summaries
    ? read<Row>(root, 'SELECT * FROM closure_pi_attempts ORDER BY rowid')
    : [];
  const start = snapshots.length;
  target = true;
  const result = manualSource
    ? await host.ports.runNativeSessionCompaction!({
        projectPath: root,
        sessionId: 'owned-parent',
        requestId: 'manual-source',
        capture: captureNativeOperation(
          {
            projectPath: root,
            runPlan: { planId: 'owned-release-plan' },
            roles: {
              contextSummary: {
                slot: 'configured-default',
                maxOutputTokens: 64,
                permissionMode: 'readonly',
              },
            },
          },
          () => ({ ceilingTokens: 8000000 }),
        ),
        abort: abort.signal,
        validateSource: () => {
          sourceValidations++;
          expect(readFileSync(auth, 'utf8')).toBe('original owned material');
        },
      })
    : await run('target');
  vi.restoreAllMocks();
  const rows = read<Row>(
    root,
    "SELECT * FROM closure_pi_attempts WHERE status!='denied' ORDER BY rowid",
  );
  expect(rows.slice(0, previousRows.length)).toEqual(previousRows);
  await host.close();
  hosts.splice(hosts.indexOf(host), 1);
  expect(new Set(closed).size).toBe(audits.length);
  for (const late of retained)
    await expect(
      validatePreparedNativeRelease(late.raw, late.input, late.callbacks, async () => {
        throw new Error('stale binding must not become legacy');
      }),
    ).rejects.toThrow(
      injected ? 'stale binding must not become legacy' : 'cli-native-release-binding-mismatch',
    );
  return {
    result,
    rows: rows.slice(previousRows.length),
    snapshots: snapshots.slice(start),
    legacyCalls,
    gates,
    releases,
    tools,
    sourceValidations,
  };
}

it('uses real native admission and the exact P wrapper: one audit per separate zero-image gate, no successful cache', async () => {
  const f = await nativeFixture();
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.rows).toHaveLength(1);
  expect(f.snapshots).toEqual([[1], [1]]);
  expect(f.legacyCalls).toEqual([]);
  expect(f.releases).toBe(2);
});
it('retains all three audits for an unknown injected qualifier', async () => {
  const f = await nativeFixture(undefined, true);
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.snapshots).toEqual([[3], [3]]);
  expect(f.legacyCalls).toHaveLength(2);
});
it('delivers exact original PNG bytes through the real original preparer and the composed gate', async () => {
  const f = await nativeFixture('image-ok');
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.snapshots).toEqual([[1]]);
  expect(f.releases).toBe(1);
  expect(f.legacyCalls).toEqual([]);
});
it('executes the actual native readonly tool and starts a fresh validation after its result', async () => {
  const f = await nativeFixture('tool-ok');
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.tools).toBe(1);
  expect(f.releases).toBe(2);
  expect(f.snapshots).toEqual([[1], [1]]);
});
it('keeps blocking stock summary text-only and independently audits its retained anchor plus fresh generation', async () => {
  const f = await nativeFixture(undefined, false, true);
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.rows.map((row) => row.phase)).toEqual(['compaction-summary', 'generation']);
  expect(f.snapshots[0]).toEqual([0, 0, 1]);
  expect(f.snapshots[1]).toEqual([0, 0, 1, 1]);
  expect(f.legacyCalls).toEqual([]);
});
it('uses the composed native gate for an actual manual summary with a synchronous source validator', async () => {
  const f = await nativeFixture(undefined, false, true, true);
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.rows.map((row) => row.phase)).toEqual(['compaction-summary']);
  expect(f.sourceValidations).toBeGreaterThan(0);
  expect(f.snapshots).toEqual([[0, 0, 1]]);
  expect(f.legacyCalls).toEqual([]);
});
it.each([
  'epoch',
  'source',
  'artifact',
  'consent',
  'cancel',
  'deadline',
  'rounds',
  'tokens',
  'image',
] as const)(
  'keeps the %s refusal or observational budget behavior at the real native release',
  async (fault) => {
    const f = await nativeFixture(fault);
    if (fault === 'deadline' || fault === 'rounds') {
      expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
      expect(f.rows).toHaveLength(1);
      return;
    }
    expect(f.result.status, JSON.stringify(f.result)).not.toBe('completed');
    expect(f.rows).toHaveLength(1);
    expect(f.releases).toBe(fault === 'tokens' ? 1 : 0);
    expect(f.tools).toBe(0);
    const outcome = JSON.parse(f.rows[0].outcome_json);
    expect(outcome.runBudget.reservedTokens).toBeGreaterThan(0);
    expect(outcome.runBudget.settledTokens).toBeUndefined();
    expect(['unknown', 'aborted']).toContain(f.rows[0].status);
  },
);
it('does not substitute the active lease for a closed retained anchor after a real summary', async () => {
  const f = await nativeFixture('anchor', false, true);
  expect(f.result.status).not.toBe('completed');
  expect(f.rows.map((row) => row.phase)).toEqual(['compaction-summary', 'generation']);
  expect(f.rows[0].status).toBe('settled');
  expect(f.rows[1].status).not.toBe('settled');
});
it('revalidates after an actual native readonly tool wait instead of reusing a pre-tool audit', async () => {
  const f = await nativeFixture('tool-wait');
  expect(f.result.status).not.toBe('completed');
  expect(f.tools).toBe(1);
  expect(f.releases).toBe(1);
  expect(f.rows).toHaveLength(1);
  expect(JSON.parse(f.rows[0].outcome_json).runBudget.settledTokens).toBeUndefined();
});
