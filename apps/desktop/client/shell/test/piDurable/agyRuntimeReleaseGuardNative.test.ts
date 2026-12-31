import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { CliPreparedTurn, CliProviderAdapter, ModelConfig } from '@closure/shared-contracts';

const selected = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => ({
      isEmpty: () => bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a',
      getSize: () => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }),
      resize: () => {
        throw new Error('original cannot resize');
      },
    }),
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => selected.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-runtime-release/1',
}));
import {
  assertAgyRestrictedRelease,
  bindAgyNativeRuntimeRelease,
  createAgyLiveReleasePipe,
  createAgyNativeReleasePermit,
  createAgyRuntimeReleaseAudit,
  retireAgyNativeReleasePermit,
  requireAgyRuntimeReleaseAudit,
  retireAgyRuntimeReleaseAudits,
} from '@closure/pi-runtime-host/runtime/cliBridge/agyRuntimeReleaseGuard';
import { validatePreparedNativeRelease } from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { setCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import { __setAgentImagePartsCoreForTest } from '../../main/ipc/agentImageParts';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { prepareOriginalVisionImage, prepareVisionImage } from '@closure/media-research/research/visionAnalysis';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';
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
type Row = {
  attempt_id: string;
  task_id: string;
  phase: string;
  status: string;
  outcome_json: string;
};
function rows<T>(root: string, sql: string, ...args: unknown[]): T[] {
  const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
}
type Fault =
  | 'epoch-after-tool'
  | 'source-after-tool'
  | 'consent'
  | 'cancel'
  | 'rounds'
  | 'tokens'
  | 'tool'
  | 'image'
  | 'summary'
  | 'injected';
async function scenario(fault?: Fault) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const root = mkdtempSync(join(tmpdir(), 'owned-runtime-native-'));
  roots.push(root);
  const executable = join(root, 'finite-entry.exe'),
    auth = join(root, 'finite-material');
  writeFileSync(executable, 'Controlled carrier; never executes a CLI.');
  writeFileSync(auth, 'original');
  const ref = { keyId: 'owned-runtime', modelId: 'target' },
    seed = { ...ref, modelId: 'seed' };
  selected.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Owned finite runtime gate',
        protocol: 'antigravity-cli',
        apiKey: '',
        cliExecutable: executable,
        models: [ref, seed].map((value) => ({
          id: value.modelId,
          alias: value.modelId,
          capability: 'text' as const,
          enabled: true,
        })),
      },
    ],
  };
  setCliBridgeConsent('antigravity-cli', 'granted');
  const abort = new AbortController(),
    audits: number[] = [],
    closed: number[] = [],
    gates: number[][] = [],
    phases: string[] = [];
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=',
    'base64',
  );
  if (fault === 'image') {
    writeFileSync(join(root, 'original.png'), image);
    __setAgentImagePartsCoreForTest({
      prepareImage: prepareVisionImage,
      prepareOriginalImage: prepareOriginalVisionImage,
      readModelConfig: () => selected.config!,
      resolveModelRef: (value) => ({ ...resolveModel(value), vision: true }),
      nativeRelay: async () => {
        throw new Error('original must not relay');
      },
    });
  }
  let target = false,
    inGate = false,
    releases = 0,
    effects = 0,
    mutated = false,
    targetConversation: string | undefined;
  let mutateCounters: (() => void) | undefined;
  const adapter: CliProviderAdapter = {
    protocol: 'antigravity-cli',
    capabilities,
    resolveExecutable: async () => executable,
    discover: async () => ({
      protocol: 'antigravity-cli',
      status: 'catalog',
      models: [],
      checkedAt: Date.now(),
    }),
    qualifyTurn: async () => ({
      ...capabilities,
      executableVersion: 'owned-controlled',
      executableArtifacts: [executable],
    }),
    prepareTurn: async () => {
      const owner = {},
        authentication = {},
        lease = audits.push(0) - 1;
      let ended = false,
        consumed = false;
      // Finite runtime audit double, not an installed AGY/R-leaf qualification.
      const runtime = createAgyRuntimeReleaseAudit(
        {
          directory: root,
          executable,
          sourceExecutable: executable,
          executableDigest: createHash('sha256').update(readFileSync(executable)).digest('hex'),
          async assertCurrent(signal?: AbortSignal) {
            audits[lease]++;
            signal?.throwIfAborted();
            if (ended || readFileSync(auth, 'utf8') !== 'original')
              throw new Error('owned runtime source changed');
          },
        },
        owner,
        executable,
        async (signal, full) => {
          await full(signal);
          if (target && inGate && !mutated && fault === 'consent') {
            mutated = true;
            setCliBridgeConsent('antigravity-cli', 'revoked');
          }
          if (target && inGate && !mutated && fault === 'cancel') {
            mutated = true;
            abort.abort(new Error('owned abort'));
          }
          if (target && inGate && !mutated && ['rounds', 'tokens'].includes(fault ?? '')) {
            mutated = true;
            mutateCounters!();
          }
          signal?.throwIfAborted();
        },
      );
      const raw: CliPreparedTurn = {
        qualification: {
          ...capabilities,
          executableVersion: 'owned-controlled',
          executableArtifacts: [executable],
        },
        assertCurrent: async (signal) => runtime.assertCurrent(signal),
        close: async () => {
          if (!ended) {
            ended = true;
            closed.push(lease);
            retireAgyRuntimeReleaseAudits(owner);
          }
        },
        run: async (input, callbacks) => {
          if (consumed || ended) throw new Error('finite physical lease reused');
          consumed = true;
          if (target) targetConversation = input.nativeReference.conversationId;
          mutateCounters = () => {
            if (fault === 'rounds') callbacks.onVisibleRound('at-original-round-bound');
            if (fault === 'tokens') {
              expect(input.budget.softTokenLimit).toBeGreaterThan(0);
              callbacks.onUsage(
                { totalTokens: input.budget.softTokenLimit! },
                'at-original-token-bound',
              );
            }
          };
          const task = JSON.parse(
            rows<{ record: string }>(
              root,
              'SELECT record FROM tasks WHERE id=?',
              Number(input.nativeReference.taskId),
            )[0].record,
          );
          const summary = task.kind === 'pi.compaction';
          phases.push(summary ? 'summary' : 'generation');
          if (summary) {
            expect(input.tools).toEqual([]);
            expect(input.mode).toBe('text-only');
          }
          if (fault === 'image') {
            const original = input.messages
              .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
              .find((part) => part.type === 'image');
            expect(original).toMatchObject({
              type: 'image',
              image: { b64Json: image.toString('base64'), mimeType: 'image/png' },
            });
          }
          const current = () =>
            validatePreparedNativeRelease(raw, input, callbacks, async () => {
              requireAgyRuntimeReleaseAudit();
              await raw.assertCurrent(input.signal);
              await callbacks.onInputMediaAccess!();
              await raw.assertCurrent(input.signal);
            });
          const permit = createAgyNativeReleasePermit(
            {
              signal: input.signal,
              deadlineMs: input.budget.deadlineMs,
              modelId: input.modelId,
              assertCurrent: current,
            },
            input,
            callbacks,
            owner,
            authentication,
          );
          const native = {
            executable,
            sourceDigest: 'owned-source',
            args: [],
            environment: {},
            cwd: root,
            home: root,
            signal: input.signal,
            deadlineMs: input.budget.deadlineMs,
            runtime,
            pipe: createAgyLiveReleasePipe(authentication, `owned-${lease}`, () =>
              input.signal.throwIfAborted(),
            ),
            assertCurrent: current,
          };
          const retire = bindAgyNativeRuntimeRelease(
            native,
            permit,
            owner,
            () => input.signal.throwIfAborted(),
            false,
          );
          const gate = async () => {
            const before = [...audits];
            inGate = true;
            try {
              await assertAgyRestrictedRelease(native, () => input.signal.throwIfAborted());
              if (target) releases++;
            } finally {
              inGate = false;
              if (target) gates.push(audits.map((count, index) => count - (before[index] ?? 0)));
            }
          };
          try {
            await gate();
            if (input.tools.length) {
              await callbacks.onAssistant({
                id: 'owned-read',
                boundary: 'tool-boundary',
                text: 'Read the admitted source.',
                toolCalls: [{ id: 'owned-read-call', name: 'owned_read', arguments: {} }],
              });
              await gate();
            }
            callbacks.onVisibleRound(`response-${lease}`);
            const usage = {
              promptTokens: Math.ceil(JSON.stringify(input.messages).length / 4),
              completionTokens: 5,
              totalTokens: Math.ceil(JSON.stringify(input.messages).length / 4) + 5,
            };
            callbacks.onUsage(usage, `usage-${lease}`);
            return {
              text: summary ? '## Goal\nRetained exact source facts.' : 'Accepted native answer.',
              usage,
              usageComplete: true,
            };
          } finally {
            retire();
            retireAgyNativeReleasePermit(permit);
          }
        },
      };
      return raw;
    },
    runTurn: async () => {
      throw new Error('prepared only');
    },
  };
  disposers.push(registerCliProviderAdapter(adapter));
  const gateway = createGatewayModels();
  for (const value of [seed, ref]) {
    const contextWindow = value === seed ? 200000 : fault === 'summary' ? 50000 : 200000;
    gateway.setModelHardLimits(value.keyId, value.modelId, {
      version: 1,
      contextWindow,
      maxOutputTokens: 64,
      provenance: 'finite native runtime gate',
    });
    gateway.ensureModel({ ...value, contextWindow, maxTokens: 64 });
  }
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    runBudgetPlans: {
      resolve: (id) => (id === 'owned-runtime-plan' ? { ceilingTokens: 8000000 } : undefined),
    },
    ...(fault === 'injected' ? { qualifyExternalTurn: () => undefined } : {}),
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
          fault === 'image'
            ? [
                { type: 'text', text: 'Read the original.' },
                {
                  type: 'image-reference',
                  path: 'original.png',
                  expectedBytes: image.length,
                  sha256: createHash('sha256').update(image).digest('hex'),
                },
              ]
            : modelRef === seed
              ? 'Preserve these facts: ' + 'brass clock evidence '.repeat(4500)
              : 'Use the retained facts.',
        permissionMode: 'readonly',
        maxRounds: fault === 'rounds' ? 1 : 5,
        runPlan: { planId: 'owned-runtime-plan' },
        abort: abort.signal,
        onEvent: () => undefined,
        tools: ['epoch-after-tool', 'source-after-tool', 'consent', 'tool'].includes(fault ?? '')
          ? [
              {
                id: 'owned_read',
                description: 'Read only',
                parametersJson: { type: 'object', properties: {} },
              },
            ]
          : [],
      },
      async () => {
        effects++;
        if (fault === 'source-after-tool') writeFileSync(auth, 'changed');
        if (fault === 'epoch-after-tool') {
          const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'));
          try {
            expect(targetConversation).toBeDefined();
            const before = db
              .prepare(
                "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              )
              .get(targetConversation) as { basis_epoch: number };
            expect(
              db
                .prepare(
                  "UPDATE closure_pi_authority SET basis_epoch=basis_epoch+1 WHERE scope='conversation' AND scope_id=? AND basis_epoch=?",
                )
                .run(targetConversation, before.basis_epoch).changes,
            ).toBe(1);
            expect(
              db
                .prepare(
                  "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
                )
                .get(targetConversation),
            ).toEqual({ ...before, basis_epoch: before.basis_epoch + 1 });
          } finally {
            db.close();
          }
        }
        return { output: 'Committed readonly result.' };
      },
    );
  if (fault === 'summary') {
    expect((await run('seed1', seed)).status).toBe('completed');
    expect((await run('seed2', seed)).status).toBe('completed');
  }
  const previous =
    fault === 'summary' ? rows<Row>(root, 'SELECT * FROM closure_pi_attempts ORDER BY rowid') : [];
  target = true;
  const result = await run('target');
  const ledger = rows<Row>(root, 'SELECT * FROM closure_pi_attempts ORDER BY rowid');
  expect(ledger.slice(0, previous.length)).toEqual(previous);
  await host.close();
  hosts.splice(hosts.indexOf(host), 1);
  expect(new Set(closed).size).toBe(audits.length);
  return { result, ledger: ledger.slice(previous.length), gates, releases, effects, phases };
}
it('uses the actual default native host/P binding with one full runtime audit per N gate', async () => {
  const f = await scenario();
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.ledger).toHaveLength(1);
  expect(f.gates).toEqual([[1]]);
  expect(f.releases).toBe(1);
});
it('keeps actual stock summary and generation distinct and audits the independent retained anchor', async () => {
  const f = await scenario('summary');
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.ledger.map((row) => row.phase)).toEqual(['compaction-summary', 'generation']);
  expect(f.gates).toEqual([
    [0, 0, 1],
    [0, 0, 1, 1],
  ]);
  expect(f.releases).toBe(2);
});
it('preserves the small original PNG through the real main preparer and the new N gate', async () => {
  const f = await scenario('image');
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.gates).toEqual([[1]]);
});
it('keeps the complete legacy source audits for an injected main qualifier', async () => {
  const f = await scenario('injected');
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.gates).toEqual([[4]]);
});
it('audits afresh after a genuine admitted readonly tool result', async () => {
  const f = await scenario('tool');
  expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
  expect(f.effects).toBe(1);
  expect(f.releases).toBe(2);
  expect(f.gates).toEqual([[1], [1]]);
});
it.each([
  'epoch-after-tool',
  'source-after-tool',
  'consent',
  'cancel',
  'rounds',
  'tokens',
] as const)('keeps %s refusal or observational budget behavior and hold', async (fault) => {
  const f = await scenario(fault);
  if (fault === 'rounds') {
    expect(f.result.status, JSON.stringify(f.result)).toBe('completed');
    expect(f.releases).toBe(1);
    expect(f.ledger).toHaveLength(1);
    return;
  }
  expect(f.result.status, JSON.stringify(f.result)).not.toBe('completed');
  expect(f.releases).toBe(fault.endsWith('after-tool') || fault === 'tokens' ? 1 : 0);
  expect(f.effects).toBe(fault.endsWith('after-tool') ? 1 : 0);
  expect(f.ledger).toHaveLength(1);
  expect(['unknown', 'aborted']).toContain(f.ledger[0].status);
  const outcome = JSON.parse(f.ledger[0].outcome_json);
  expect(outcome.runBudget.reservedTokens).toBeGreaterThan(0);
  expect(outcome.runBudget.settledTokens).toBeUndefined();
});
