import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type {
  CliProviderAdapter,
  CliTurnInput,
  ModelConfig,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import { ProtocolHttpError } from '@closure/model-protocols';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

const selected = vi.hoisted(() => ({
  config: undefined as ModelConfig | undefined,
  decode: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  nativeImage: { createFromBuffer: (bytes: Buffer) => selected.decode(bytes) },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => selected.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-summary-lifecycles/1',
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  resolveAssignmentProviderId,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { setCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  cliProviderCompletionSchema,
  cliCompletionTextHash,
} from '@closure/pi-runtime-host/runtime/piDurable/cliProviderCompletion';
import { NativeExternalTurn } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { __setAgentImagePartsCoreForTest } from '../../main/ipc/agentImageParts';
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
type Attempt = {
  attempt_id: string;
  task_id: string;
  phase: string;
  status: string;
  usage_json: string | null;
  outcome_json: string;
};
type Fault =
  | 'auth-change'
  | 'new-default'
  | 'closed-anchor'
  | 'round-cap'
  | 'deadline'
  | 'soft-cap'
  | 'ordinal'
  | 'summary-tools'
  | 'wrong-bound'
  | 'wrong-target'
  | 'wrong-source'
  | 'wrong-hold'
  | 'generation-fallback'
  | 'epoch-after-summary';
type Manual =
  boolean | 'unknown' | 'missing-row' | 'wrong-project' | 'wrong-request' | 'wrong-marker';
function read<T>(root: string, sql: string, ...args: unknown[]): T[] {
  const db = new Database(join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
}
const attempts = (root: string) =>
  read<Attempt>(root, "SELECT * FROM closure_pi_attempts WHERE status!='denied' ORDER BY rowid");
const imageHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function png(width: number) {
  const crc = (bytes: Buffer) => {
    let value = 0xffffffff;
    for (const byte of bytes) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit++)
        value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (kind: string, content: Buffer) => {
    const bytes = Buffer.alloc(content.length + 12);
    bytes.writeUInt32BE(content.length);
    bytes.write(kind, 4);
    content.copy(bytes, 8);
    bytes.writeUInt32BE(crc(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  const bytes = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(1 + width * 3))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return {
    bytes,
    decode: (input: Buffer) => {
      expect(input.subarray(0, 8)).toEqual(bytes.subarray(0, 8));
      let offset = 8,
        decodedWidth = 0;
      const pixels: Buffer[] = [];
      while (offset < input.length) {
        const length = input.readUInt32BE(offset),
          end = offset + 8 + length,
          kind = input.toString('ascii', offset + 4, offset + 8);
        expect(crc(input.subarray(offset + 4, end))).toBe(input.readUInt32BE(end));
        if (kind === 'IHDR') {
          decodedWidth = input.readUInt32BE(offset + 8);
          expect(input.readUInt32BE(offset + 12)).toBe(1);
        }
        if (kind === 'IDAT') pixels.push(input.subarray(offset + 8, end));
        offset = end + 4;
      }
      expect(inflateSync(Buffer.concat(pixels)).length).toBe(1 + decodedWidth * 3);
      return {
        isEmpty: () => false,
        getSize: () => ({ width: decodedWidth, height: 1 }),
        resize: () => {
          throw new Error('original images must not resize');
        },
      };
    },
  };
}
async function scenario(
  background = false,
  tools = false,
  fault?: Fault,
  media = false,
  delayPlacement: boolean | 'cancel' | 'deadline' = false,
  manualSupported?: Manual,
  delayAdmission = false,
) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const root = mkdtempSync(join(tmpdir(), 'owned-cli-summary-invocations-'));
  roots.push(root);
  const executable = join(root, 'owned-entry.exe'),
    otherExecutable = join(root, 'other-entry.exe'),
    auth = join(root, 'selected-auth.json');
  writeFileSync(executable, 'Owned finite executable; never started.');
  writeFileSync(otherExecutable, 'Different finite executable; never started.');
  writeFileSync(auth, '{"synthetic":"selected-original"}');
  let actualExecutable = executable,
    preparations = 0,
    closes = 0,
    toolCalls = 0,
    overlapped = false,
    targetTurn = false;
  const targetAbort = new AbortController();
  const calls: { input: CliTurnInput; phase: string; nativeTask: unknown }[] = [];
  const leaseClosed: (() => boolean)[] = [];
  const originals = [png(2), png(3)];
  const summaryMedia: string[][] = [];
  const order: unknown[] = [];
  const witness: unknown[] = [];
  const exercisedFaults: Fault[] = [];
  if (
    process.env.CLOSURE_SHELL08_WITNESS_DIR &&
    ['new-default', 'closed-anchor', 'soft-cap'].includes(fault ?? '')
  ) {
    const outcome = NativeExternalTurn.prototype.failureOutcome;
    vi.spyOn(NativeExternalTurn.prototype, 'failureOutcome').mockImplementation(function (
      this: NativeExternalTurn,
    ) {
      const failure = outcome.call(this);
      witness.push({ event: 'owner-failure-outcome', failure });
      return failure;
    });
  }
  if (media) {
    selected.decode.mockImplementation(originals[0].decode);
    __setAgentImagePartsCoreForTest({
      prepareImage: prepareVisionImage,
      prepareOriginalImage: prepareOriginalVisionImage,
      readModelConfig: () => selected.config!,
      resolveModelRef: (value) => ({ ...resolveModel(value), vision: true }),
      nativeRelay: async () => {
        throw new Error('original native images cannot relay');
      },
    });
    const stream = NativeExternalTurn.prototype.stream;
    vi.spyOn(NativeExternalTurn.prototype, 'stream').mockImplementation(function (
      this: NativeExternalTurn,
      ...args
    ) {
      if (args[3].phase === 'compaction-summary')
        summaryMedia.push(
          args[1].flatMap((message) =>
            message.role === 'user'
              ? Array.isArray(message.content)
                ? message.content.map((part) => part.type)
                : ['string']
              : [],
          ),
        );
      return stream.apply(this, args);
    });
  }
  const ref = { keyId: 'owned-summary-invocations', modelId: 'target' },
    seedRef = { ...ref, modelId: 'seed' };
  let summaryStarted!: () => void, generationStarted!: () => void;
  let generationFinished!: () => void;
  let releasePlacement!: () => void;
  const summaryReady = new Promise<void>((done) => {
    summaryStarted = done;
  });
  const generationReady = new Promise<void>((done) => {
    generationStarted = done;
  });
  const generationDone = new Promise<void>((done) => {
    generationFinished = done;
  });
  const placementReleased = new Promise<void>((done) => {
    releasePlacement = done;
  });
  let releaseAdmission!: () => void;
  const admissionReleased = new Promise<void>((done) => {
    releaseAdmission = done;
  });
  if (delayAdmission) {
    const admit = PiGatewayServices.prototype.beginModelAttemptQueued;
    vi.spyOn(PiGatewayServices.prototype, 'beginModelAttemptQueued').mockImplementation(
      async function (this: PiGatewayServices, ...args) {
        if (args[0].phase === 'compaction-summary') await admissionReleased;
        return admit.apply(this, args);
      },
    );
  }
  if (background) {
    let summarySignal: AbortSignal | undefined;
    const stream = NativeExternalTurn.prototype.stream;
    vi.spyOn(NativeExternalTurn.prototype, 'stream').mockImplementation(function (
      this: NativeExternalTurn,
      ...args
    ) {
      if (args[3].phase === 'compaction-summary') summarySignal = args[2]?.signal;
      return stream.apply(this, args);
    });
    const record = PiGatewayServices.prototype.recordExternalSummaryQueued;
    vi.spyOn(PiGatewayServices.prototype, 'recordExternalSummaryQueued').mockImplementation(
      async function (this: PiGatewayServices, ...args) {
        order.push({ event: 'record-summary-enter', attempt: args[0] });
        await generationDone;
        if (delayPlacement)
          await new Promise<void>((done, reject) => {
            const aborted = () => reject(summarySignal?.reason);
            summarySignal?.addEventListener('abort', aborted, { once: true });
            void placementReleased.then(() => {
              summarySignal?.removeEventListener('abort', aborted);
              done();
            });
            if (summarySignal?.aborted) aborted();
          });
        const result = await record.apply(this, args);
        order.push({ event: 'record-summary-return', attempt: args[0] });
        return result;
      },
    );
    const close = NativeExternalTurn.prototype.close;
    vi.spyOn(NativeExternalTurn.prototype, 'close').mockImplementation(async function (
      this: NativeExternalTurn,
    ) {
      if (targetTurn) order.push({ event: 'outer-close-enter' });
      await close.call(this);
      if (targetTurn) order.push({ event: 'outer-close-return' });
    });
  }
  if (fault === 'ordinal' || fault === 'summary-tools') {
    const injectedFault = fault;
    const stream = NativeExternalTurn.prototype.stream;
    vi.spyOn(NativeExternalTurn.prototype, 'stream').mockImplementation(function (
      this: NativeExternalTurn,
      ...args
    ) {
      if (args[3].phase === 'compaction-summary') {
        exercisedFaults.push(injectedFault);
        if (fault === 'ordinal') args[3] = { ...args[3], attempt: 2 };
        else
          args[5] = {
            ...args[5]!,
            tools: [
              {
                name: 'foreign-body-tool',
                description: 'not a summary tool',
                parameters: { type: 'object', properties: {} },
              },
            ],
          };
      }
      return stream.apply(this, args);
    });
  }
  const targetLimits = {
    contextWindow: background ? 80_000 : 50_000,
    maxOutputTokens: manualSupported === undefined ? 64 : 2048,
  };
  const seedLimits = { contextWindow: 200_000, maxOutputTokens: 64 };
  const capabilities: CliProviderAdapter['capabilities'] = {
    text: true,
    streaming: true,
    closureTools: true,
    structuredOutput: true,
    vision: media,
    toolIsolation: 'verified',
    dynamicTools: 'live',
    roundLimit: 'provider',
    usage: 'turn',
    exactResume: false,
    thinkingLevels: ['off'],
    outputTokenLimit: true,
  };
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities,
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'catalog',
      checkedAt: Date.now(),
      models: [],
    }),
    resolveExecutable: async () => actualExecutable,
    qualifyTurn: async () => ({
      ...capabilities,
      executableVersion: 'owned-current-version',
      executableArtifacts: [actualExecutable],
    }),
    prepareTurn: async (model) => {
      preparations++;
      if (targetTurn && preparations === 2 && fault === 'epoch-after-summary') {
        exercisedFaults.push(fault);
        const db = new Database(
          join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
        );
        try {
          expect(
            db
              .prepare(
                "UPDATE closure_pi_authority SET basis_epoch=basis_epoch+1 WHERE scope='conversation'",
              )
              .run().changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      if (targetTurn && preparations === 2 && fault === 'auth-change') {
        exercisedFaults.push(fault);
        writeFileSync(auth, '{"synthetic":"changed"}');
      }
      const snapshot = readFileSync(auth, 'utf8'),
        origin = actualExecutable;
      let consumed = false,
        closed = false;
      leaseClosed.push(() => closed);
      const assert = (signal: AbortSignal) => {
        signal.throwIfAborted();
        if (closed) {
          witness.push({ event: 'prepared-source-refusal', reason: 'owned-source-anchor-closed' });
          throw new Error('owned-source-anchor-closed');
        }
        if (readFileSync(auth, 'utf8') !== snapshot || actualExecutable !== origin) {
          witness.push({
            event: 'prepared-source-refusal',
            reason: 'owned-selected-source-changed',
          });
          throw new Error('owned-selected-source-changed');
        }
      };
      return {
        qualification: await adapter.qualifyTurn!(model),
        assertCurrent: async (signal) => assert(signal),
        close: async () => {
          if (!closed) {
            closes++;
            closed = true;
          }
        },
        run: async (input, callbacks) => {
          assert(input.signal);
          if (consumed || input.modelId !== model.modelId)
            throw new Error('owned-single-use-lease-reused');
          consumed = true;
          const task = JSON.parse(
            read<{ record: string }>(
              root,
              'SELECT record FROM tasks WHERE id=?',
              Number(input.nativeReference.taskId),
            )[0].record,
          ) as { kind: string };
          const summary = task.kind === 'pi.compaction';
          calls.push({ input, phase: summary ? 'summary' : 'generation', nativeTask: task });
          if (summary) {
            expect(input.mode).toBe('text-only');
            expect(input.tools).toEqual([]);
            expect(input.generation).toBeUndefined();
            expect(input.jsonCompletionAllowance).toBeUndefined();
            expect(input.markdownOutputAllocation).toBeUndefined();
            summaryStarted();
            if (background) {
              await generationReady;
              overlapped =
                read(root, "SELECT attempt_id FROM closure_pi_attempts WHERE status='dispatching'")
                  .length === 2;
            }
          } else if (input.modelId === ref.modelId) {
            generationStarted();
            if (background && !delayAdmission) await summaryReady;
          }
          if (!summary && input.modelId === ref.modelId && fault === 'generation-fallback') {
            throw new ProtocolHttpError('owned generation unavailable before output', 503);
          }
          callbacks.onVisibleRound(`response-${calls.length}`);
          const usage = {
            promptTokens: Math.ceil(JSON.stringify(input.messages).length / 4),
            completionTokens: 5,
            totalTokens: Math.ceil(JSON.stringify(input.messages).length / 4) + 5,
          };
          if (summary && fault === 'soft-cap') usage.totalTokens = input.budget.softTokenLimit! + 1;
          callbacks.onUsage(usage, `usage-${calls.length}`);
          if (!summary && input.modelId === ref.modelId && tools) {
            expect(input.tools.map((tool) => tool.id)).toEqual(['owned_read']);
            const replies = await callbacks.onAssistant({
              id: 'owned-read-batch',
              boundary: 'tool-boundary',
              text: 'Use the exact admitted read.',
              toolCalls: [{ id: 'owned-read-call', name: 'owned_read', arguments: {} }],
            });
            expect(replies).toMatchObject([
              { id: 'owned-read-call', output: 'Exact readonly result.' },
            ]);
            callbacks.onVisibleRound('after-read');
          }
          assert(input.signal);
          if (summary && fault === 'closed-anchor') {
            exercisedFaults.push(fault);
            closed = true;
          }
          if (summary && fault === 'new-default') {
            exercisedFaults.push(fault);
            actualExecutable = otherExecutable;
          }
          if (summary && fault === 'deadline')
            vi.spyOn(Date, 'now').mockReturnValue(input.budget.deadlineMs + 1);
          if (input.modelId === ref.modelId) {
            order.push({
              event: summary ? 'summary-provider-terminal' : 'generation-provider-terminal',
              task: input.nativeReference.taskId,
            });
            if (!summary) generationFinished();
          }
          return {
            text: summary
              ? ' \n## Goal\nExact retained summary.\n '
              : input.modelId === ref.modelId || input.modelId === 'fallback'
                ? 'Actual separate generation answer.'
                : 'Seed answer.',
            usage,
            usageComplete:
              delayPlacement !== 'cancel' &&
              delayPlacement !== 'deadline' &&
              !(summary && manualSupported === 'unknown'),
          };
        },
      };
    },
    runTurn: async () => {
      throw new Error('prepared native route required');
    },
    cancel: async () => undefined,
  };
  disposers.push(registerCliProviderAdapter(adapter));
  selected.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Owned summary fixture',
        protocol: 'claude-code-cli',
        apiKey: '',
        ...(fault === 'new-default' ? {} : { cliExecutable: executable }),
        models: [ref, seedRef, { ...ref, modelId: 'fallback' }].map((model) => ({
          id: model.modelId,
          alias: model.modelId,
          capability: 'text' as const,
          enabled: true,
          defaults: model.modelId === seedRef.modelId ? seedLimits : targetLimits,
        })),
      },
    ],
  };
  // The production resolver must retain the small configured contexts that
  // trigger real stock compaction; gateway-only catalog values are replaced.
  expect(resolveModel(ref).limits).toMatchObject(targetLimits);
  expect(resolveModel(seedRef).limits).toMatchObject(seedLimits);
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(ref.keyId, seedRef.modelId, {
    version: 1,
    ...seedLimits,
    provenance: 'owned finite summary seed',
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    ...targetLimits,
    provenance: 'owned finite summary target',
  });
  gateway.ensureModel({
    ...seedRef,
    contextWindow: seedLimits.contextWindow,
    maxTokens: seedLimits.maxOutputTokens,
  });
  gateway.ensureModel({
    ...ref,
    contextWindow: targetLimits.contextWindow,
    maxTokens: targetLimits.maxOutputTokens,
  });
  if (fault === 'generation-fallback')
    gateway.ensureModel({
      ...ref,
      contextWindow: targetLimits.contextWindow,
      maxTokens: targetLimits.maxOutputTokens,
      providerId: resolveAssignmentProviderId(ref.keyId, false, [
        { ref: { ...ref, modelId: 'fallback' } },
      ]),
    });
  if (tools) setCliBridgeConsent('claude-code-cli', 'granted');
  const open = async () => {
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      // A short original absolute CLI bound, issued by the trusted host clock.
      // This does not rewrite a carrier or extend the admitted deadline later.
      now: () =>
        Date.now() - (targetTurn && delayPlacement === 'deadline' ? 5 * 60 * 60_000 - 1500 : 0),
      runBudgetPlans: {
        resolve: (id) => (id === 'owned-summary-plan' ? { ceilingTokens: 8000000 } : undefined),
      },
      resolveExternalModel: (value) => ({
        ...resolveModel(value),
        ...(media ? { vision: true } : {}),
      }),
      resolveExternalTurnMode: (_value, hasTools) => (hasTools ? 'closure-tools' : 'text-only'),
    });
    hosts.push(host);
    return host;
  };
  let host = await open();
  const sessionId = 'owned-summary-parent';
  const image = (index: number) => {
    const name = `original-${index}.png`;
    writeFileSync(join(root, name), originals[index].bytes);
    return {
      type: 'image-reference' as const,
      path: name,
      expectedBytes: originals[index].bytes.length,
      sha256: imageHash(originals[index].bytes),
    };
  };
  const run = (requestId: string, modelRef = seedRef, declared: readonly PiNativeToolSpec[] = []) =>
    host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId,
        requestId,
        ...(fault === 'generation-fallback' && requestId === 'target'
          ? { fallbacks: [{ ref: { ...ref, modelId: 'fallback' } }] }
          : {}),
        // pi-ai 1.3.0 CHARS_PER_TOKEN 4→3.5：background 场景（target contextWindow 80000，
        // blocking 线 63616）下 repeat(6000) 的 seeds 估算 ~72k 越线压实成 blocking 预压
        // 实——generation 结构性等待子压实，scenario(background) 的 overlap 断言
        //（:463）按构造死锁。repeat(4400)（估算 ~46k）落回 background 档中段；50000
        // 档场景在 ÷4 时本就 blocking，不随 tokenizer 变化换档。
        modelRef,
        userContent:
          media && requestId !== 'seed2'
            ? [
                {
                  type: 'text',
                  text:
                    requestId === 'target'
                      ? 'Answer using the original pixels.'
                      : 'seed: ' + 'brass clock evidence '.repeat(4400),
                },
                image(requestId === 'target' ? 1 : 0),
              ]
            : requestId === 'target'
              ? 'Answer using the retained source.'
              : 'seed: ' + 'brass clock evidence '.repeat(4400),
        runPlan: { planId: 'owned-summary-plan' },
        maxRounds: fault === 'round-cap' && requestId === 'target' ? 1 : 5,
        tools: declared,
        permissionMode: 'readonly',
        abort: requestId === 'target' ? targetAbort.signal : new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => {
        toolCalls++;
        return { output: 'Exact readonly result.' };
      },
    );
  const seeded = await run('seed');
  expect(seeded.status, JSON.stringify(seeded)).toBe('completed');
  expect((await run('seed2')).status).toBe('completed');
  // The next outer turn prepares after both real seeds. Capture changes belong
  // to that exact fresh-preparation boundary, not a caller-injected grant.
  preparations = 0;
  targetTurn = true;
  if (manualSupported !== undefined) {
    if (manualSupported === false) capabilities.outputTokenLimit = false;
    const settle = PiGatewayServices.prototype.settleModelAttemptQueued;
    vi.spyOn(PiGatewayServices.prototype, 'settleModelAttemptQueued').mockImplementation(function (
      this: PiGatewayServices,
      ...args
    ) {
      if (args[2] && process.env.SA06_COLD_EVIDENCE_DIR)
        writeFileSync(
          join(process.env.SA06_COLD_EVIDENCE_DIR, 'manual-completion-diagnostic.json'),
          JSON.stringify(
            {
              input: args[2],
              authority: read(root, 'SELECT * FROM closure_pi_authority'),
              manual: read(root, 'SELECT * FROM closure_pi_manual_compactions'),
              bindings: read(root, 'SELECT * FROM closure_pi_bindings'),
              attempts: attempts(root),
            },
            null,
            2,
          ),
        );
      if (args[2] && typeof manualSupported === 'string' && manualSupported !== 'unknown') {
        const db = new Database(
          join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
        );
        try {
          if (manualSupported === 'missing-row')
            db.prepare('DELETE FROM closure_pi_manual_compactions WHERE request_id=?').run(
              'exact-manual',
            );
          if (manualSupported === 'wrong-project')
            db.prepare(
              'UPDATE closure_pi_manual_compactions SET project_path=? WHERE request_id=?',
            ).run(join(root, 'foreign'), 'exact-manual');
          if (manualSupported === 'wrong-request')
            db.prepare(
              'UPDATE closure_pi_manual_compactions SET request_id=? WHERE request_id=?',
            ).run('foreign-request', 'exact-manual');
          if (manualSupported === 'wrong-marker') {
            const row = db
              .prepare(
                'SELECT revisions_json FROM closure_pi_authority WHERE scope=? AND scope_id=?',
              )
              .get('conversation', args[2].carrier.conversationId) as { revisions_json: string };
            const value = JSON.parse(row.revisions_json);
            value['closure.maintenance-kind'] = 'foreign';
            db.prepare(
              'UPDATE closure_pi_authority SET revisions_json=? WHERE scope=? AND scope_id=?',
            ).run(JSON.stringify(value), 'conversation', args[2].carrier.conversationId);
          }
        } finally {
          db.close();
        }
      }
      return settle.apply(this, args);
    });
    const capture = captureNativeOperation(
      {
        projectPath: root,
        runPlan: { planId: 'owned-summary-plan' },
        roles: {
          contextSummary: {
            slot: 'configured-default',
            maxOutputTokens: 2048,
            permissionMode: 'readonly',
          },
        },
      },
      () => ({ ceilingTokens: 8000000 }),
    );
    const prior = attempts(root),
      callsBefore = calls.length;
    const result = await host.ports.runNativeSessionCompaction!({
      projectPath: root,
      sessionId,
      requestId: 'exact-manual',
      capture,
      abort: new AbortController().signal,
      validateSource: () => {
        expect(readFileSync(auth, 'utf8')).toBe('{"synthetic":"selected-original"}');
      },
    });
    if (manualSupported === true || manualSupported === 'unknown') {
      expect(result.status, JSON.stringify(result)).toBe('completed');
      expect(calls.slice(callsBefore)).toHaveLength(1);
      expect(calls.at(-1)!.phase).toBe('summary');
      expect(calls.at(-1)!.input.maxOutputTokens).toBe(2048);
      expect(calls.at(-1)!.input.tools).toEqual([]);
      const row = attempts(root).at(-1)!;
      expect(JSON.parse(row.outcome_json).cliProviderCompletion).toBeUndefined();
      expect(row.status).toBe(manualSupported === 'unknown' ? 'unknown' : 'settled');
      if (manualSupported === 'unknown')
        expect(JSON.parse(row.outcome_json).runBudget.settledTokens).toBeUndefined();
    } else if (manualSupported === false) {
      expect(result).toMatchObject({ status: 'error', error: 'cli-native-output-cap-unsupported' });
      expect(calls.length).toBe(callsBefore);
      expect(attempts(root)).toEqual(prior);
    } else {
      expect(result.status).toBe('error');
      expect(calls.length).toBe(callsBefore + 1);
      expect(read(root, 'SELECT attempt_id FROM closure_pi_compaction')).toHaveLength(0);
      expect(JSON.parse(attempts(root).at(-1)!.outcome_json).cliProviderCompletion).toBeUndefined();
    }
    return {
      root,
      result,
      targetCalls: calls.slice(callsBefore),
      attempts: attempts(root),
      preparations,
      get closes() {
        return closes;
      },
    };
  }
  if (fault?.startsWith('wrong-')) {
    const injectedFault = fault;
    const prepare = PiGatewayServices.prototype.prepareCompactionSummary;
    vi.spyOn(PiGatewayServices.prototype, 'prepareCompactionSummary').mockImplementation(function (
      this: PiGatewayServices,
      ...args
    ) {
      exercisedFaults.push(injectedFault);
      const db = new Database(join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'));
      try {
        const row = db
          .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id=?')
          .get(args[1]) as { outcome_json: string };
        const value = JSON.parse(row.outcome_json);
        if (fault === 'wrong-bound') value.runBudget.bound.maxVisibleRounds++;
        if (fault === 'wrong-hold') {
          value.runBudget.reservedTokens++;
          value.runBudget.bound.reservationTokens++;
        }
        if (fault === 'wrong-target') value.cliInvocation.target.modelRef.modelId = 'foreign';
        if (fault === 'wrong-source')
          value.cliInvocation.target.executionSource.artifacts[0].sha256 = '0'.repeat(64);
        db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
          JSON.stringify(value),
          args[1],
        );
      } finally {
        db.close();
      }
      return prepare.apply(this, args);
    });
  }
  const declared = tools
    ? [
        {
          id: 'owned_read',
          description: 'Finite owned readonly probe',
          parametersJson: { type: 'object', properties: {}, additionalProperties: false },
        },
      ]
    : [];
  let returned = false;
  const running = run('target', ref, declared).then((result) => {
    returned = true;
    return result;
  });
  if (delayAdmission) {
    await generationDone;
    await vi.waitFor(() => {
      const generation = calls.find(
        (call) => call.phase === 'generation' && call.input.modelId === ref.modelId,
      )!;
      const task = read<{ record: string }>(
        root,
        'SELECT record FROM tasks WHERE id=?',
        Number(generation.input.nativeReference.taskId),
      )[0];
      expect(JSON.parse(task.record).state).toMatchObject({
        status: 'terminal',
        outcome: { status: 'completed' },
      });
    });
    expect(returned).toBe(false);
    expect(attempts(root).filter((row) => row.phase === 'compaction-summary')).toHaveLength(0);
    releaseAdmission();
  }
  if (delayPlacement) {
    await generationDone;
    await vi.waitFor(() => {
      const generation = calls.find(
        (call) => call.phase === 'generation' && call.input.modelId === ref.modelId,
      )!;
      const task = read<{ record: string }>(
        root,
        'SELECT record FROM tasks WHERE id=?',
        Number(generation.input.nativeReference.taskId),
      )[0];
      expect(JSON.parse(task.record).state).toMatchObject({
        status: 'terminal',
        outcome: { status: 'completed' },
      });
    });
    expect(returned).toBe(false);
    expect(read(root, 'SELECT attempt_id FROM closure_pi_compaction')).toHaveLength(0);
    order.push({ event: 'generation-accepted-card-still-waiting-for-placement' });
    if (delayPlacement === 'cancel')
      targetAbort.abort(new Error('owned author cancel while awaiting exact placement'));
    else {
      if (delayPlacement === 'deadline') {
        const deadline = calls.find((call) => call.input.modelId === ref.modelId)!.input.budget
          .deadlineMs;
        vi.spyOn(Date, 'now').mockReturnValue(deadline + 1);
      }
      releasePlacement();
    }
  }
  const result = await running;
  if (
    fault &&
    [
      'auth-change',
      'new-default',
      'closed-anchor',
      'ordinal',
      'summary-tools',
      'wrong-target',
      'wrong-source',
      'epoch-after-summary',
    ].includes(fault)
  ) {
    expect(exercisedFaults).toContain(fault);
  }
  if (
    process.env.CLOSURE_SHELL08_WITNESS_DIR &&
    ['new-default', 'closed-anchor', 'soft-cap'].includes(fault ?? '')
  ) {
    writeFileSync(
      join(process.env.CLOSURE_SHELL08_WITNESS_DIR, `summary-${fault}.json`),
      JSON.stringify(
        {
          fault,
          result,
          witness,
          calls: calls
            .filter((call) => call.input.nativeReference.originalRequestId === 'target')
            .map((call) => ({ phase: call.phase, task: call.input.nativeReference.taskId })),
          rows: attempts(root).map((row) => {
            const outcome = JSON.parse(row.outcome_json);
            return {
              task: row.task_id,
              phase: row.phase,
              status: row.status,
              usage: JSON.parse(row.usage_json ?? 'null'),
              reason: outcome.reason,
              cliUsageComplete: outcome.cliUsageComplete,
              runBudget: outcome.runBudget,
            };
          }),
        },
        null,
        2,
      ),
    );
  }
  order.push({
    event: 'card-return',
    result: result.status,
    placements: read(root, 'SELECT attempt_id,summary_entry_id FROM closure_pi_compaction'),
    tasks: read<{ id: number; record: string }>(
      root,
      "SELECT id,record FROM tasks WHERE kind='pi.compaction'",
    ).map((row) => ({ id: row.id, state: JSON.parse(row.record).state })),
  });
  if (delayPlacement) {
    if (delayPlacement === 'cancel') {
      expect(result.status).toBe(delayPlacement === 'cancel' ? 'aborted' : 'error');
      if (result.status === 'error') expect(result.error).toContain('deadline');
      expect(read(root, 'SELECT attempt_id FROM closure_pi_compaction')).toHaveLength(0);
      expect(
        attempts(root).filter(
          (row) => JSON.parse(row.outcome_json).cliInvocation?.originalRequestId === 'target',
        ),
      ).toHaveLength(2);
      for (const row of attempts(root).filter(
        (row) => JSON.parse(row.outcome_json).cliInvocation?.originalRequestId === 'target',
      )) {
        expect(row.status).toBe('unknown');
        expect(JSON.parse(row.outcome_json).runBudget.settledTokens).toBeUndefined();
        expect(JSON.parse(row.outcome_json).runBudget.reservedTokens).toBe(65536);
      }
      expect(calls.filter((call) => call.input.modelId === ref.modelId)).toHaveLength(2);
      return {
        root,
        result,
        targetCalls: calls.filter((call) => call.input.modelId === ref.modelId),
        attempts: attempts(root),
        preparations,
        get closes() {
          return closes;
        },
      };
    }
    expect(result.status).toBe('completed');
    const pending = attempts(root).find((row) => row.phase === 'compaction-summary')!;
    expect(JSON.parse(pending.outcome_json).cliProviderCompletion.phase).toBe('compaction-summary');
    expect(
      read(
        root,
        'SELECT attempt_id FROM closure_pi_compaction WHERE attempt_id=?',
        pending.attempt_id,
      ),
    ).toHaveLength(1);
    order.push({ event: 'card-return-has-exact-delayed-placement', attempt: pending.attempt_id });
  }
  if (background && process.env.SA06_COLD_EVIDENCE_DIR)
    writeFileSync(
      join(
        process.env.SA06_COLD_EVIDENCE_DIR,
        delayPlacement
          ? 'background-delayed-placement-order.json'
          : 'background-summary-order.json',
      ),
      JSON.stringify(order, null, 2),
    );
  const targetCalls = calls.filter((call) => call.input.modelId === ref.modelId);
  const before = attempts(root);
  if (fault === 'generation-fallback') {
    expect(result.status, JSON.stringify(result)).toBe('completed');
    const actual = calls.filter(
      (call) => call.input.nativeReference.originalRequestId === 'target',
    );
    expect(actual.map((call) => [call.phase, call.input.modelId])).toEqual([
      ['summary', ref.modelId],
      ['generation', ref.modelId],
      ['generation', 'fallback'],
    ]);
    expect(actual[0].input.sessionId).not.toBe(actual[1].input.sessionId);
    expect(actual[1].input.sessionId).toBe(actual[2].input.sessionId);
    expect(actual[1].input.nativeReference.taskId).toBe(actual[2].input.nativeReference.taskId);
    expect(new Set(actual.map((call) => call.input.budget.deadlineMs)).size).toBe(1);
    const physical = before.filter(
      (row) => JSON.parse(row.outcome_json).cliInvocation?.originalRequestId === 'target',
    );
    expect(physical).toHaveLength(3);
    const retired = physical.find((row) => row.phase === 'generation' && row.status === 'unknown')!;
    expect(JSON.parse(retired.outcome_json).cliProviderCompletion).toBeUndefined();
    expect(JSON.parse(retired.outcome_json).runBudget.settledTokens).toBeUndefined();
    expect(JSON.parse(retired.outcome_json).runBudget.reservedTokens).toBe(65536);
    const winner = physical.find(
      (row) => JSON.parse(row.outcome_json).cliInvocation.target.fallbackIndex === 1,
    )!;
    expect(JSON.parse(winner.outcome_json).cliProviderCompletion.attemptId).toBe(winner.attempt_id);
    expect(
      new Set(physical.map((row) => JSON.parse(row.outcome_json).runBudget.budgetRef)).size,
    ).toBe(1);
    expect(read(root, 'SELECT attempt_id FROM closure_pi_compaction')).toHaveLength(1);
    expect(leaseClosed.every((closed) => closed())).toBe(true);
    return {
      root,
      result,
      targetCalls,
      attempts: before,
      preparations,
      get closes() {
        return closes;
      },
    };
  }
  if (fault === 'ordinal' || fault === 'summary-tools') {
    // pi-durable 1.3.0 语义：threshold blocking 压实失败不再「弃摘要继续生成」——
    // generation prepare 对 blocked 检查点直接 failModelError（upstream 注释：
    // "sending it would at best leave no room for the answer"）。select() 在
    // summary dispatch 处的类型化拒绝（attempt≠1 / 非摘要工具）经 compaction
    // 任务失败原样浮出为 turn error。核心约束不变：拒绝落账 summary 任务、
    // 零后续 generation 物理调用、无 attempt/hold 回收、租约全关。
    expect(result.status, JSON.stringify(result)).toBe('error');
    const rejected = result.status === 'error' ? result.error : '';
    expect(rejected).toBe('cli-native-summary-context-unqualified');
    expect(targetCalls).toHaveLength(0);
    expect(before.filter((row) => row.phase === 'compaction-summary')).toHaveLength(0);
    expect(read(root, 'SELECT attempt_id FROM closure_pi_compaction')).toHaveLength(0);
    const summary = read<{ record: string }>(
      root,
      "SELECT record FROM tasks WHERE kind='pi.compaction'",
    );
    expect(summary).toHaveLength(1);
    expect(JSON.parse(summary[0].record).state.status).toBe('terminal');
    expect(summary[0].record).toContain('cli-native-summary-context-unqualified');
    expect(leaseClosed.every((closed) => closed())).toBe(true);
    return {
      root,
      result,
      targetCalls,
      attempts: before,
      preparations,
      get closes() {
        return closes;
      },
    };
  }
  if (
    fault &&
    !['round-cap', 'deadline', 'soft-cap', 'wrong-bound', 'wrong-hold'].includes(fault)
  ) {
    expect(result.status, JSON.stringify(result)).toBe('error');
    expect(targetCalls.filter((call) => call.phase === 'generation')).toHaveLength(0);
    if (fault.startsWith('wrong-')) expect(targetCalls).toHaveLength(0);
    const reason = result.status === 'error' ? result.error : '';
    const reasonByFault: Partial<Record<Fault, string>> = {
      'auth-change': 'source-changed',
      'new-default': 'source-changed',
      'closed-anchor': 'source-anchor-closed',
      ordinal: 'summary-context-unqualified',
      'summary-tools': 'summary-context-unqualified',
      'wrong-target': 'native-compaction-preparation-invocation-mismatch',
      'wrong-source': 'native-compaction-preparation-invocation-mismatch',
      'epoch-after-summary': 'external-owner-authority-drift',
    };
    expect(reason).toContain(reasonByFault[fault]);
    if (fault === 'new-default' || fault === 'closed-anchor') {
      expect(reason).toBe(
        fault === 'new-default' ? 'owned-selected-source-changed' : 'owned-source-anchor-closed',
      );
      const physical = before.filter(
        (row) => JSON.parse(row.outcome_json).cliInvocation?.originalRequestId === 'target',
      );
      expect(physical).toHaveLength(1);
      expect(physical[0].phase).toBe('compaction-summary');
      expect(physical[0].task_id).toBe(targetCalls[0].input.nativeReference.taskId);
      expect(physical[0].status).toBe('unknown');
      const outcome = JSON.parse(physical[0].outcome_json),
        usage = JSON.parse(physical[0].usage_json!);
      expect(outcome.cliProviderCompletion).toBeUndefined();
      expect(outcome.cliUsageComplete).toBe(false);
      expect(outcome.reason).toBe(
        `cli-observed external-invocation; internal-requests-unobserved; ${reason}`,
      );
      expect(outcome.runBudget.reservedTokens).toBe(65536);
      expect(outcome.runBudget.settledTokens).toBeUndefined();
      expect(outcome.runBudget.observedTokens).toBe(usage.totalTokens);
      expect(usage.totalTokens).toBeGreaterThan(0);
    }
    expect(
      before
        .filter((row) => JSON.parse(row.outcome_json).cliInvocation?.originalRequestId === 'target')
        .every(
          (row) =>
            JSON.parse(row.outcome_json).runBudget?.settledTokens === undefined ||
            targetCalls.length > 0,
        ),
    ).toBe(true);
    expect(leaseClosed.every((closed) => closed())).toBe(true);
  } else {
    expect(
      result.status,
      JSON.stringify({
        result,
        attempts: before.map((row) => ({
          phase: row.phase,
          status: row.status,
          reason: JSON.parse(row.outcome_json).reason,
        })),
      }),
    ).toBe('completed');
    if (result.status !== 'completed') throw new Error('actual answer unavailable');
    expect(
      read<{ record: string }>(
        root,
        'SELECT record FROM entries WHERE id=?',
        Number(result.answerEntryId),
      )[0].record,
    ).toContain('Actual separate generation answer.');
    expect(targetCalls.map((call) => call.phase).sort()).toEqual(['generation', 'summary']);
    expect(new Set(targetCalls.map((call) => call.input.sessionId)).size).toBe(2);
    expect(new Set(targetCalls.map((call) => call.input.nativeReference.taskId)).size).toBe(2);
    expect(new Set(targetCalls.map((call) => call.input.budget.deadlineMs)).size).toBe(1);
    expect(
      targetCalls.every((call) => call.input.nativeReference.originalRequestId === 'target'),
    ).toBe(true);
    const summaryRow = before.find((row) => row.phase === 'compaction-summary')!;
    const completion = cliProviderCompletionSchema.parse(
      JSON.parse(summaryRow.outcome_json).cliProviderCompletion,
    );
    if (completion.phase !== 'compaction-summary')
      throw new Error('summary completion phase required');
    expect(completion.summaryTextSha256).toBe(
      cliCompletionTextHash('## Goal\nExact retained summary.'),
    );
    expect('textSha256' in completion).toBe(false);
    expect('reasoningSha256' in completion).toBe(false);
    expect(
      cliProviderCompletionSchema.safeParse({ ...completion, phase: 'generation' }).success,
    ).toBe(false);
    if (background && !delayAdmission) expect(overlapped).toBe(true);
    const generation = targetCalls.find((call) => call.phase === 'generation')!;
    expect(generation.input.budget.maxVisibleRounds).toBe(fault === 'round-cap' ? 1 : 5);
    if (fault === 'soft-cap')
      expect(JSON.parse(summaryRow.usage_json!).totalTokens).toBe(
        targetCalls.find((call) => call.phase === 'summary')!.input.budget.softTokenLimit! + 1,
      );
    expect(toolCalls).toBe(tools ? 1 : 0);
    expect(leaseClosed.every((closed) => closed())).toBe(true);
    if (media) {
      const images = generation.input.messages.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.filter((part) => part.type === 'image').map((part) => part.image)
          : [],
      );
      expect(images).toHaveLength(1);
      expect(images[0].mimeType).toBe('image/png');
      expect(imageHash(Buffer.from(images[0].b64Json, 'base64'))).toBe(
        imageHash(originals[1].bytes),
      );
      expect(summaryMedia).toHaveLength(1);
      if (process.env.SA06_COLD_EVIDENCE_DIR)
        writeFileSync(
          join(process.env.SA06_COLD_EVIDENCE_DIR, 'stock-summary-media-context.json'),
          JSON.stringify(
            {
              summaryUserContentTypes: summaryMedia,
              originalHashes: originals.map((item) => imageHash(item.bytes)),
              prepared: calls.map((call) => ({
                phase: call.phase,
                task: call.input.nativeReference.taskId,
                imageHashes: call.input.messages.flatMap((message) =>
                  Array.isArray(message.content)
                    ? message.content
                        .filter((part) => part.type === 'image')
                        .map((part) => imageHash(Buffer.from(part.image.b64Json, 'base64')))
                    : [],
                ),
              })),
            },
            null,
            2,
          ),
        );
    }
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    host = await open();
    expect(await run('target', ref, declared)).toEqual(result);
    expect(attempts(root)).toEqual(before);
    expect(calls.filter((call) => call.input.modelId === ref.modelId)).toHaveLength(2);
  }
  return {
    root,
    result,
    targetCalls,
    attempts: before,
    preparations,
    get closes() {
      return closes;
    },
  };
}

it.each([false, true])(
  'real stock summary and generation own separate single-use leases; background=%s',
  async (background) => {
    await scenario(background);
  },
);
it('qualifies generation fallback in its own physical scope after a completed blocking summary', async () => {
  await scenario(false, false, 'generation-fallback');
});
it('does not readmit a fresh generation into a changed outer epoch after blocking summary', async () => {
  await scenario(false, false, 'epoch-after-summary');
});
it('waits for an already-started background summary admission after fast generation finishes', async () => {
  await scenario(true, false, undefined, false, false, undefined, true);
});
it('waits for exact delayed background placement before card-return without promoting provider success to acceptance', async () => {
  await scenario(true, false, undefined, false, true);
});
it.each(['cancel'] as const)(
  'an unreleased exact background placement obeys original %s with no successor and retained holds',
  async (stop) => {
    await scenario(true, false, undefined, false, stop);
  },
);
it('delivers an exact background placement after the observed deadline', async () => {
  await scenario(true, false, undefined, false, 'deadline');
});
it('the original generation tool loop stays one invocation and summary has no executable tools', async () => {
  await scenario(false, true);
});
it('traces actual stock summary image context and preserves current original pixels through the production preparer', async () => {
  await scenario(false, false, undefined, true);
});
it.each([true, false])(
  'manual CLI summary preserves its exact explicit output cap; provider supports cap=%s',
  async (supported) => {
    await scenario(false, false, undefined, false, false, supported);
  },
);
it.each<Exclude<Manual, boolean>>([
  'unknown',
  'missing-row',
  'wrong-project',
  'wrong-request',
  'wrong-marker',
])(
  'manual summary keeps truthful accounting and cannot mint research completion with %s',
  async (mode) => {
    await scenario(false, false, undefined, false, false, mode);
  },
);
it.each<Fault>([
  'auth-change',
  'new-default',
  'closed-anchor',
  'ordinal',
  'summary-tools',
  'wrong-target',
  'wrong-source',
])(
  'refuses %s before a successor generation without recycling the old attempt or hold',
  async (fault) => {
    await scenario(false, false, fault);
  },
);

it.each<Fault>(['round-cap', 'deadline', 'soft-cap', 'wrong-bound', 'wrong-hold'])(
  'continues summary and generation with observational %s without recycling the invocation',
  async (fault) => {
    await scenario(false, false, fault);
  },
);
