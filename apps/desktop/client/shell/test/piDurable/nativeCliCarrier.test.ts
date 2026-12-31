import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ProtocolHttpError } from '@closure/model-protocols';
import {
  recoveredAuthorQuestionRequestId,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type {
  CliPreparedTurn,
  CliProtocol,
  CliProviderAdapter,
  CliTurnCallbacks,
  CliTurnCompletion,
  CliTurnInput,
  PiNativeToolCall,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  ResolvedModel,
} from '@closure/shared-contracts';
import { rmBestEffort } from './piDurableFixture';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected HTTP dispatch');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected HTTP dispatch');
    },
    resolveModel: () => {
      throw new Error('external fixture must inject resolution');
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchFn,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readNativeOriginalRequestWitness } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import type {
  NativeExternalTurn,
  NativeExternalOwnerValidation,
  NativeToolSourceFact,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  __getAgentImagePartsCoreForTest,
  __setAgentImagePartsCoreForTest,
  installAgentImagePartsCore,
} from '../../main/ipc/agentImageParts';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { captureToolImages } from '../../main/ipc/toolImageReferences';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
const roots: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const registrations: (() => void)[] = [];
const capabilities = {
  text: true,
  closureTools: true,
  streaming: true,
  structuredOutput: false,
  vision: false,
  toolIsolation: 'verified' as const,
  dynamicTools: 'live' as const,
  roundLimit: 'provider' as const,
  usage: 'turn' as const,
  exactResume: false,
};
async function fixture(
  run: (input: CliTurnInput, callbacks: CliTurnCallbacks) => Promise<CliTurnCompletion>,
  ceilingTokens?: number,
  deadlineFixture = false,
  researchFixture = false,
  httpDispatch?: GatewayDispatchFn,
  missingMode = false,
  protocol: CliProtocol = 'claude-code-cli',
) {
  const projectPath = mkdtempSync(join(tmpdir(), 'closure-native-cli-'));
  allowPath(projectPath);
  roots.push(projectPath);
  _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
  const physicalInputs: CliTurnInput[] = [];
  const adapter: CliProviderAdapter = {
    protocol,
    capabilities: { ...capabilities },
    discover: async () => ({ protocol, status: 'ready', checkedAt: Date.now(), models: [] }),
    runTurn: vi.fn(async (input, callbacks) => {
      physicalInputs.push(input);
      const result = await run(input, callbacks);
      return {
        ...result,
        ...(result.usage?.totalTokens === undefined || result.usageComplete !== undefined
          ? {}
          : { usageComplete: true }),
      };
    }),
    cancel: vi.fn(),
  };
  registrations.push(registerCliProviderAdapter(adapter));
  const resolvedModel = { protocol, cliExecutable: 'fixture-self-owned-cli' } as ResolvedModel;
  const gateway = createGatewayModels({
    gatewayDispatch:
      httpDispatch ??
      (async () => {
        throw new Error('external turn reached HTTP');
      }),
  });
  const selectedModels = new Map<string, ResolvedModel>();
  const openHost = async () => {
    const opened = await openClosureDialogueHost({
      projectPath,
      ...(researchFixture ? { research: true } : {}),
      ...(deadlineFixture ? { now: () => Date.now() - 5 * 60 * 60_000 + 750 } : {}),
      qualifyExternalTurn: () => undefined,
      resolveExternalTurnMode: (_model, hasTools, requested) =>
        missingMode
          ? undefined
          : !hasTools || requested === 'text-only'
            ? 'text-only'
            : 'closure-tools',
      ...(ceilingTokens === undefined
        ? {}
        : {
            runBudgetPlans: {
              resolve: (id: string) => (id === 'fixture-plan' ? { ceilingTokens } : undefined),
            },
          }),
      gateway,
      resolveExternalModel: (ref) => ({
        ...(selectedModels.get(ref.keyId) ?? resolvedModel),
        ...ref,
      }),
    });
    hosts.push(opened);
    return opened;
  };
  const host = await openHost();
  const events: PiNativeTurnEvent[] = [];
  const input: PiNativeTurnInput = {
    projectPath,
    sessionId: 'cli-session',
    requestId: 'turn:cli-session:author-1',
    userContent: 'author request',
    externalMode: 'closure-tools',
    modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
    permissionMode: 'suggest',
    maxRounds: 5,
    tools: [
      {
        id: 'read_note',
        description: 'Read note',
        parametersJson: { type: 'object', properties: {} },
      },
    ],
    ...(ceilingTokens === undefined ? {} : { runPlan: { planId: 'fixture-plan' } }),
    abort: new AbortController().signal,
    onEvent: (event) => events.push(event),
  };
  return {
    host,
    openHost,
    input,
    events,
    adapter,
    projectPath,
    resolvedModel,
    gateway,
    selectedModels,
    physicalInputs,
  };
}
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (registrations.length) registrations.pop()!();
  while (roots.length) {
    const root = roots.pop()!;
    revokePath(root);
    rmBestEffort(root);
  }
  _setModelConfigDirForTest(null);
});
function attemptRows(projectPath: string) {
  const db = new Database(
    join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    { readonly: true },
  );
  try {
    return db.prepare('SELECT status, usage_json, outcome_json FROM closure_pi_attempts').all() as {
      status: string;
      usage_json: string | null;
      outcome_json: string | null;
    }[];
  } finally {
    db.close();
  }
}
function expectPhysicalInvocation(
  projectPath: string,
  input: CliTurnInput,
  originalRequestId: string,
): void {
  expect(input.sessionId).toMatch(/^closure-physical-[0-9a-f-]{36}$/);
  expect(input.requestId).toBe(originalRequestId);
  expect(input.nativeReference.originalRequestId).toBe(originalRequestId);
  const db = new Database(
    join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    { readonly: true },
  );
  try {
    const row = db
      .prepare(
        'SELECT attempt_id, task_id, conversation_id FROM closure_pi_attempts WHERE attempt_id=?',
      )
      .get(input.nativeReference.attemptId);
    expect(row).toMatchObject({
      attempt_id: input.nativeReference.attemptId,
      task_id: input.nativeReference.taskId,
      conversation_id: input.nativeReference.conversationId,
    });
  } finally {
    db.close();
  }
}
type FailureObservation = {
  point: string;
  failure: ReturnType<NativeExternalTurn['failureOutcome']>;
};
function observeOwnerFailure(
  owner: NativeExternalTurn,
  observations: FailureObservation[],
): () => void {
  const original = owner.failureOutcome.bind(owner);
  const observer = vi.spyOn(owner, 'failureOutcome').mockImplementation(() => {
    const failure = original();
    if (observations.length < 24)
      observations.push({
        point: /dialogueHost\.ts:(\d+)/.exec(new Error().stack ?? '')?.[0] ?? 'consumer',
        failure,
      });
    return failure;
  });
  return () => observer.mockRestore();
}

describe('admitted external CLI carrier with actual native storage', () => {
  it('releases committed first-party pixels into the same running CLI tool reply after native successor admission', async () => {
    const previous = __getAgentImagePartsCoreForTest();
    const pixels = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    );
    const frames = Array.from({ length: 12 }, (_, index) =>
      Buffer.concat([pixels, Buffer.from('frame:' + index)]),
    );
    const received: unknown[] = [];
    const fx = await fixture(async (_input, callbacks) => {
      const replies = await callbacks.onAssistant({
        id: 'pixel-batch',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [{ id: 'pixels-call', name: 'read_note', arguments: {} }],
      });
      received.push(...replies);
      expect(replies).toEqual([
        expect.objectContaining({
          id: 'pixels-call',
          output: 'captured pixels',
          isError: false,
          parts: [
            { type: 'text', text: 'captured pixels' },
            ...frames.map((bytes) => ({
              type: 'image',
              data: bytes.toString('base64'),
              mimeType: 'image/png',
            })),
          ],
        }),
      ]);
      return { text: 'continued after pixels', usage: { totalTokens: 5 }, usageComplete: true };
    });
    Object.assign(fx.adapter.capabilities, { vision: true, nativeImageInput: 'supported' });
    Object.assign(fx.resolvedModel, { vision: true });
    const decoded = (b64: string, mimeType: string) => ({
      ok: true as const,
      buffer: Buffer.from(b64, 'base64'),
      mimeType,
    });
    installAgentImagePartsCore({
      prepareImage: decoded,
      prepareOriginalImage: decoded,
      resolveModelRef: (target) => ({ ...fx.resolvedModel, ...target }),
      readModelConfig: () => ({ keys: [] }),
      nativeRelay: async () => {
        throw new Error('unexpected direct CLI relay');
      },
    });
    try {
      const result = await fx.host.ports.runNativeTurn(fx.input, async (call) => ({
        output: 'captured pixels',
        modelImages: captureToolImages(
          {
            projectDir: fx.projectPath,
            sessionId: fx.input.sessionId,
            abort: fx.input.abort,
            nativeTurnReference: {
              sessionId: fx.input.sessionId,
              originalRequestId: fx.input.requestId,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            },
          },
          frames.map((bytes) => ({ bytes, mimeType: 'image/png' })),
        ),
      }));
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      expect(received).toHaveLength(1);
      expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
    } finally {
      __setAgentImagePartsCoreForTest(previous);
    }
  });
  it('refuses a retired Codex carrier before any synthetic provider invocation', async () => {
    const run = vi.fn(async () => ({ text: 'must not invoke retired carrier' }));
    await expect(
      fixture(run, undefined, false, false, undefined, false, 'codex-cli'),
    ).rejects.toThrow('codex-cli-retired-manual-reselect');
    expect(run).not.toHaveBeenCalled();
  });
  it.each(['caller-stop', 'native-epoch'] as const)(
    'keeps returned7 provisional until its actual queued final transaction (%s)',
    async (race) => {
      const fx = await fixture(
        async () => ({
          text: 'must not be released after revocation',
          usage: { totalTokens: 7 },
          usageComplete: true,
        }),
        100,
      );
      const stop = new AbortController();
      let entered!: () => void, release!: () => void;
      const atFinal = new Promise<void>((resolve) => {
          entered = resolve;
        }),
        barrier = new Promise<void>((resolve) => {
          release = resolve;
        });
      const bind = fx.gateway.bindExternalTurn!,
        restores: Array<() => void> = [];
      fx.gateway.bindExternalTurn = (conversationId, owner) => {
        const stream = owner.stream.bind(owner);
        let installed = false;
        owner.stream = (...args) => {
          if (!installed) {
            installed = true;
            const services = args[4],
              settle = services.settleModelAttemptQueued;
            services.settleModelAttemptQueued = async (...parameters) => {
              if (parameters[2]) {
                entered();
                await barrier;
              }
              return settle.apply(services, parameters);
            };
            restores.push(() => {
              services.settleModelAttemptQueued = settle;
            });
          }
          return stream(...args);
        };
        return bind(conversationId, owner);
      };
      const effects = vi.fn(async () => ({ output: 'forbidden' }));
      const running = fx.host.ports.runNativeTurn(
        { ...fx.input, tools: [], externalMode: 'text-only', abort: stop.signal },
        effects,
      );
      const observed = running.then(
        (result) => ({ result }),
        (error) => ({ error }),
      );
      try {
        await Promise.race([
          atFinal,
          observed.then((value) => {
            throw new Error(
              `native turn ended before queued final fence: ${JSON.stringify(value)}`,
            );
          }),
        ]);
        const before = attemptRows(fx.projectPath);
        expect(before).toHaveLength(1);
        expect(before[0].status).toBe('dispatching');
        expect(JSON.parse(before[0].usage_json!)).toMatchObject({ totalTokens: 7 });
        const provisional = JSON.parse(before[0].outcome_json!);
        expect(provisional.cliUsageComplete).toBe(false);
        expect(provisional.cliProviderCompletion).toBeUndefined();
        expect(provisional.runBudget).toMatchObject({
          observedTokens: 7,
          reservedTokens: 12,
          ceilingTokens: 100,
        });
        expect(provisional.runBudget.settledTokens).toBeUndefined();
        if (race === 'caller-stop')
          stop.abort(new DOMException('actual caller Stop before financial commit', 'AbortError'));
        else
          expect(
            (
              await fx.host.ports.cancelNativeRun({
                projectPath: fx.projectPath,
                sessionId: fx.input.sessionId,
              })
            ).cancelledConversations,
          ).toEqual([fx.physicalInputs[0].nativeReference.conversationId]);
        release();
        const outcome = await observed;
        expect(outcome).toHaveProperty('result');
        if (!('result' in outcome)) throw outcome.error;
        expect(outcome.result.status).not.toBe('completed');
        if (race === 'caller-stop') expect(outcome.result).toEqual({ status: 'aborted' });
        const after = attemptRows(fx.projectPath);
        expect(after).toHaveLength(1);
        expect(after[0].status).toBe('aborted');
        expect(JSON.parse(after[0].usage_json!)).toMatchObject({ totalTokens: 7 });
        const held = JSON.parse(after[0].outcome_json!);
        expect(held.cliUsageComplete).toBe(false);
        expect(held.cliProviderCompletion).toBeUndefined();
        expect(held.runBudget).toMatchObject({
          observedTokens: 7,
          reservedTokens: 12,
          ceilingTokens: 100,
        });
        expect(held.runBudget.settledTokens).toBeUndefined();
        expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
        expect(fx.physicalInputs).toHaveLength(1);
        expect(effects).not.toHaveBeenCalled();
      } finally {
        release();
        stop.abort();
        await observed;
        for (const restore of restores) restore();
        fx.gateway.bindExternalTurn = bind;
      }
    },
  );

  it('does not rewrite an actually committed final7 as unknown when its post-commit notification rejects', async () => {
    const fx = await fixture(
      async () => ({
        text: 'provider completed before notification failure',
        usage: { totalTokens: 7 },
        usageComplete: true,
      }),
      100,
    );
    const primary = new Error('owned-post-commit-notification-failed'),
      bind = fx.gateway.bindExternalTurn!,
      restores: Array<() => void> = [];
    fx.gateway.bindExternalTurn = (conversationId, owner) => {
      const stream = owner.stream.bind(owner);
      let installed = false;
      owner.stream = (...args) => {
        if (!installed) {
          installed = true;
          const services = args[4],
            settle = services.settleModelAttemptQueued;
          services.settleModelAttemptQueued = async (...parameters) => {
            await settle.apply(services, parameters);
            if (parameters[2]) throw primary;
          };
          restores.push(() => {
            services.settleModelAttemptQueued = settle;
          });
        }
        return stream(...args);
      };
      return bind(conversationId, owner);
    };
    try {
      const effects = vi.fn(async () => ({ output: 'forbidden' }));
      const result = await fx.host.ports.runNativeTurn(
        { ...fx.input, tools: [], externalMode: 'text-only' },
        effects,
      );
      expect(result).toMatchObject({
        status: 'error',
        error: expect.stringContaining(primary.message),
      });
      const rows = attemptRows(fx.projectPath);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('settled');
      expect(JSON.parse(rows[0].usage_json!)).toMatchObject({ totalTokens: 7 });
      const committed = JSON.parse(rows[0].outcome_json!);
      expect(committed.cliUsageComplete).toBe(true);
      expect(committed.runBudget).toMatchObject({
        observedTokens: 7,
        settledTokens: 7,
        reservedTokens: 12,
      });
      expect(committed.cliProviderCompletion).toMatchObject({
        attemptId: fx.physicalInputs[0].nativeReference.attemptId,
      });
      expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
      expect(fx.physicalInputs).toHaveLength(1);
      expect(effects).not.toHaveBeenCalled();
    } finally {
      for (const restore of restores) restore();
      fx.gateway.bindExternalTurn = bind;
    }
  });

  it.each(['claude-code-cli', 'antigravity-cli'] as const)(
    'forks early assistant and both tool results from one exact %s physical invocation',
    async (protocol) => {
      let sourceRequestId = '';
      const fx = await fixture(
        async (input, callbacks) => {
          if (input.nativeReference.originalRequestId === sourceRequestId) {
            for (const id of ['first-native-call', 'second-native-call']) {
              const replies = await callbacks.onAssistant({
                id,
                boundary: 'assistant-round',
                text: '',
                toolCalls: [{ id, name: 'read_note', arguments: {} }],
              });
              expect(replies).toHaveLength(1);
              expect(replies[0].isError).toBe(false);
            }
          }
          callbacks.onVisibleRound('terminal');
          return { text: 'owned final answer', usage: { totalTokens: 9 } };
        },
        1000,
        false,
        false,
        undefined,
        false,
        protocol,
      );
      sourceRequestId = fx.input.requestId;
      expect(
        (
          await fx.host.ports.runNativeTurn(fx.input, async () => ({
            output: 'owned no-effect note',
          }))
        ).status,
      ).toBe('completed');
      expect(fx.physicalInputs).toHaveLength(1);
      expectPhysicalInvocation(fx.projectPath, fx.physicalInputs[0], sourceRequestId);
      expect(fx.physicalInputs[0].sessionId).not.toBe(fx.input.sessionId);
      const source = await fx.host.ports.readNativeSessionHistory!({
        projectPath: fx.projectPath,
        sessionId: 'cli-session',
        limit: 100,
      });
      if (source.status !== 'ok') throw new Error(JSON.stringify(source));
      const points = source.entries.filter(
        (entry) =>
          JSON.stringify(entry.raw).includes('"toolCallId"') ||
          JSON.stringify(entry.raw).includes('"type":"toolCall"'),
      );
      expect(points).toHaveLength(4);
      const before = attemptRows(fx.projectPath);
      expect(before).toHaveLength(1);
      for (const [index, point] of points.entries()) {
        const fork = await fx.host.ports.forkNativeSession!({
          projectPath: fx.projectPath,
          sourceSessionId: 'cli-session',
          targetSessionId: `branch-${index}`,
          entryId: point.entryId,
        });
        expect(fork.status, JSON.stringify(fork)).toBe('ok');
      }
      expect(attemptRows(fx.projectPath)).toEqual(before);
      await fx.host.close();
      const cold = await openClosureDialogueHost({
        projectPath: fx.projectPath,
        gateway: fx.gateway,
        qualifyExternalTurn: () => undefined,
        resolveExternalTurnMode: (_ref, hasTools) => (hasTools ? 'closure-tools' : 'text-only'),
        resolveExternalModel: (ref) => ({ ...fx.resolvedModel, ...ref }),
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 999999 }) },
      });
      hosts.push(cold);
      const originalBlock = JSON.parse(before[0].outcome_json!).runBudget.budgetRef;
      for (const index of [0, 1, 2, 3]) {
        const next = await cold.ports.runNativeTurn(
          {
            ...fx.input,
            sessionId: `branch-${index}`,
            requestId: `cold-branch-${index}`,
            tools: [],
            externalMode: 'text-only',
            runPlan: undefined,
          },
          async () => {
            throw new Error('no old tool replay');
          },
        );
        expect(next.status, JSON.stringify(next)).toBe('completed');
        const physical = fx.physicalInputs.at(-1)!;
        expectPhysicalInvocation(fx.projectPath, physical, `cold-branch-${index}`);
        expect(physical.nativeReference.conversationId).not.toBe(
          fx.physicalInputs[0].nativeReference.conversationId,
        );
      }
      expect(fx.physicalInputs).toHaveLength(5);
      for (const identity of ['sessionId', 'taskId', 'attemptId'] as const) {
        expect(
          new Set(
            fx.physicalInputs.map((input) =>
              identity === 'sessionId' ? input.sessionId : input.nativeReference[identity],
            ),
          ).size,
        ).toBe(5);
      }
      const after = attemptRows(fx.projectPath);
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after).toHaveLength(5);
      expect(
        new Set(after.map((row) => JSON.parse(row.outcome_json!).runBudget.budgetRef)),
      ).toEqual(new Set([originalBlock]));
    },
  );

  it('gives a zero-tools child its own visibility scope under a real parent live occurrence', async () => {
    let parentRequestId = '';
    const fx = await fixture(async (input, callbacks) => {
      if (input.nativeReference.originalRequestId === parentRequestId) {
        const replies = await callbacks.onAssistant({
          id: 'parent-spawn-batch',
          boundary: 'assistant-round',
          text: '',
          toolCalls: [{ id: 'spawn-current', name: 'spawn_agent', arguments: {} }],
        });
        expect(replies[0].isError, replies[0].output).toBe(false);
        callbacks.onVisibleRound('parent-final');
        return { text: 'parent completed', usage: { totalTokens: 9 } };
      }
      expect(input.nativeReference.originalRequestId).toBe('child-current');
      expect(input.tools).toEqual([]);
      expect(input.mode).toBe('text-only');
      callbacks.onVisibleRound('child-final');
      return { text: 'child completed', usage: { totalTokens: 4 } };
    }, 1000);
    parentRequestId = fx.input.requestId;
    const spec = {
      id: 'spawn_agent',
      description: 'Exact offline child dispatch',
      parametersJson: { type: 'object', properties: {}, additionalProperties: false },
    };
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, tools: [spec], toolCandidates: [spec], resolveTools: () => [spec] },
      async (call) => {
        if (typeof call.sourceMessageId !== 'string' || typeof call.callIndex !== 'number')
          throw new Error('actual native occurrence missing');
        const child = await fx.host.ports.runNativeChild(
          {
            projectPath: fx.projectPath,
            parentSessionId: fx.input.sessionId,
            childSessionId: 'zero-tools-child',
            requestId: 'child-current',
            role: 'read-only',
            systemPrompt: 'Owned read-only child',
            taskPrompt: 'Return child completed',
            modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
            tools: [],
            permissionMode: 'readonly',
            maxRounds: 2,
            origin: {
              sessionId: fx.input.sessionId,
              originalRequestId: fx.input.requestId,
              requireNativeParent: true,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            },
            abort: new AbortController().signal,
          },
          async () => {
            throw new Error('zero tools must not execute');
          },
        );
        expect(child.status, JSON.stringify(child)).toBe('completed');
        return { output: 'child completed' };
      },
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.adapter.runTurn).toHaveBeenCalledTimes(2);
    const parent = fx.physicalInputs.find(
      (input) => input.nativeReference.originalRequestId === parentRequestId,
    )!;
    const child = fx.physicalInputs.find(
      (input) => input.nativeReference.originalRequestId === 'child-current',
    )!;
    expectPhysicalInvocation(fx.projectPath, parent, parentRequestId);
    expectPhysicalInvocation(fx.projectPath, child, 'child-current');
    expect(child.sessionId).not.toBe(parent.sessionId);
    expect(child.sessionId).not.toBe('zero-tools-child');
    for (const identity of ['conversationId', 'taskId', 'attemptId'] as const)
      expect(child.nativeReference[identity]).not.toBe(parent.nativeReference[identity]);
    const rows = attemptRows(fx.projectPath);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => JSON.parse(row.outcome_json!).runBudget.budgetRef)).size).toBe(
      1,
    );
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    );
    try {
      const mapping = db
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE business_id='zero-tools-child'",
        )
        .get() as { conversation_id: string };
      expect(child.nativeReference.conversationId).toBe(mapping.conversation_id);
      const original = db
        .prepare(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        )
        .get(mapping.conversation_id, 'child-current') as { binding_json: string };
      const binding = JSON.parse(original.binding_json);
      const revisions = binding.authority.revisions;
      expect(revisions['origin-original-request']).toBe(fx.input.requestId);
      expect(revisions['origin-original-binding-hash']).toMatch(/^[0-9a-f]{64}$/);
      expect(revisions['closure.tool-visibility']).toBeUndefined();
      const current = db
        .prepare(
          "SELECT revisions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        )
        .get(mapping.conversation_id) as { revisions_json: string };
      for (const corruption of ['parent-hash', 'cycle'] as const) {
        const changed = { ...revisions };
        if (corruption === 'parent-hash') changed['origin-original-binding-hash'] = '0'.repeat(64);
        else {
          changed['origin-parent-conversation'] = mapping.conversation_id;
          changed['origin-session'] = 'zero-tools-child';
          changed['origin-original-request'] = 'child-current';
        }
        const damaged = { ...binding, authority: { ...binding.authority, revisions: changed } };
        db.prepare(
          'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
        ).run(JSON.stringify(damaged), mapping.conversation_id, 'child-current');
        db.prepare(
          "UPDATE closure_pi_authority SET revisions_json=? WHERE scope='conversation' AND scope_id=?",
        ).run(JSON.stringify(changed), mapping.conversation_id);
        await expect(
          fx.host.ports.runNativeOneShot({
            projectPath: fx.projectPath,
            source: 'child-proof-negative',
            invocationKey: corruption,
            attempt: 1,
            userContent: 'must not dispatch',
            modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
            origin: {
              sessionId: 'zero-tools-child',
              originalRequestId: 'child-current',
              requireNativeParent: true,
            },
          }),
        ).rejects.toThrow(/parent-binding-mismatch|nested-reference-unsupported/);
        expect(attemptRows(fx.projectPath)).toEqual(rows);
        expect(fx.adapter.runTurn).toHaveBeenCalledTimes(2);
      }
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
      ).run(original.binding_json, mapping.conversation_id, 'child-current');
      db.prepare(
        "UPDATE closure_pi_authority SET revisions_json=? WHERE scope='conversation' AND scope_id=?",
      ).run(current.revisions_json, mapping.conversation_id);
    } finally {
      db.close();
    }
  });

  it('refuses missing trusted CLI mode before any paid model or tool dispatch', async () => {
    const fx = await fixture(
      async () => ({ text: 'must not dispatch', usage: { totalTokens: 1 } }),
      100,
      false,
      false,
      undefined,
      true,
    );
    const execute = vi.fn(async () => ({ output: 'must not execute' }));
    expect(await fx.host.ports.runNativeTurn(fx.input, execute)).toEqual({
      status: 'error',
      error: 'cli-native-turn-mode-unavailable',
    });
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(attemptRows(fx.projectPath)).toHaveLength(0);
  });

  it('ends a committed terminal tool without releasing another provider round or turning cleanup into an author cancellation', async () => {
    let rounds = 0;
    const fx = await fixture(async (_input, callbacks) => {
      if (++rounds > 1) {
        callbacks.onVisibleRound('next-native-run');
        return { text: 'next run succeeds', usage: { totalTokens: 1 } };
      }
      callbacks.onUsage({ totalTokens: 9 }, 'before-terminal');
      await callbacks.onAssistant({
        id: 'terminal-batch',
        boundary: 'assistant-round',
        text: 'ready for author',
        toolCalls: [{ id: 'terminal-call', name: 'present_result', arguments: {} }],
      });
      throw new Error('provider continuation must not be released');
    }, 100);
    fx.adapter.refreshTools = vi.fn();
    const terminalSpec = {
      id: 'present_result',
      description: 'Finish the admitted native run',
      parametersJson: { type: 'object', properties: {} },
    };
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [terminalSpec],
        toolCandidates: [terminalSpec],
        resolveTools: async () => [terminalSpec],
      },
      async () => ({ output: 'committed result', terminal: true }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.adapter.refreshTools).not.toHaveBeenCalled();
    const physical = fx.physicalInputs[0];
    expectPhysicalInvocation(fx.projectPath, physical, fx.input.requestId);
    expect(fx.adapter.cancel).toHaveBeenCalledWith(physical.sessionId, 'native-terminal-committed');
    expect(fx.adapter.cancel).toHaveBeenCalledTimes(1);
    expect(fx.input.abort.aborted).toBe(false);
    const row = attemptRows(fx.projectPath)[0];
    expect(row.status).toBe('unknown');
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 9 });
    expect(JSON.parse(row.outcome_json!).cliUsageComplete).toBe(false);
    const next = await fx.host.ports.runNativeTurn(
      { ...fx.input, requestId: 'fresh-after-terminal', tools: [], externalMode: 'text-only' },
      async () => ({ output: 'unused' }),
    );
    expect(next).toMatchObject({ status: 'completed' });
    const fresh = fx.physicalInputs.at(-1)!;
    expectPhysicalInvocation(fx.projectPath, fresh, 'fresh-after-terminal');
    expect(fresh.sessionId).not.toBe(physical.sessionId);
    expect(fresh.nativeReference.conversationId).toBe(physical.nativeReference.conversationId);
  });
  async function interruptedQuestionFixture() {
    let providerCalls = 0;
    const fx = await fixture(async (input, callbacks) => {
      if (++providerCalls === 1) {
        await callbacks.onAssistant({
          id: 'question-batch',
          text: '',
          boundary: 'assistant-round',
          toolCalls: [
            { id: 'question-call', name: 'ask_author', arguments: { question: 'Which ending?' } },
          ],
        });
        throw new Error('old question must not resume');
      }
      expect(input.messages.at(-1)).toMatchObject({
        role: 'user',
        content: 'Author chose the hopeful ending',
      });
      expect(input.messages.find((message) => message.role === 'tool')).toMatchObject({
        isError: true,
      });
      callbacks.onVisibleRound('fresh-question-answer');
      return { text: 'fresh qualified answer', usage: { totalTokens: 4 } };
    }, 1000);
    const first = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [
          {
            id: 'ask_author',
            description: 'Ask the author',
            parametersJson: {
              type: 'object',
              properties: { question: { type: 'string' } },
              required: ['question'],
            },
          },
        ],
      },
      async () => ({ output: 'cold interruption fixture', terminal: true }),
    );
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'completed' });
    // Model the exact documented startup recovery outcome on task-owned, genuinely committed native records.
    // Close and reopen the host so Pi 1.6's in-memory context cache reflects the cold SQLite recovery state.
    await fx.host.close();
    const closedIdx = hosts.indexOf(fx.host);
    if (closedIdx >= 0) hosts.splice(closedIdx, 1);
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    );
    let reference: {
      sourceAssistantEntryId: string;
      toolCallId: string;
      originalToolTaskId: string;
      resultEntryId: string;
    };
    try {
      const tool = JSON.parse(
        (
          db
            .prepare("SELECT record FROM tasks WHERE json_extract(record, '$.kind')='pi.tool'")
            .get() as { record: string }
        ).record,
      );
      const result = JSON.parse(
        (
          db
            .prepare('SELECT record FROM entries WHERE id=?')
            .get(tool.state.outcome.result.entryId) as { record: string }
        ).record,
      );
      reference = {
        sourceAssistantEntryId: String(tool.input.assistant),
        toolCallId: tool.input.callId,
        originalToolTaskId: String(tool.id),
        resultEntryId: String(result.id),
      };
      tool.state.outcome = {
        status: 'failed',
        error: { message: 'Tool ask_author was interrupted and may have partially run' },
        result: { entryId: result.id },
      };
      result.model[0].isError = true;
      delete result.model[0].details;
      delete result.model[0].control;
      db.transaction(() => {
        db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(tool), tool.id);
        db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(result), result.id);
      })();
    } finally {
      db.close();
    }
    const reopenedHost = await fx.openHost();
    const input = {
      ...fx.input,
      tools: [],
      externalMode: 'text-only' as const,
      requestId: recoveredAuthorQuestionRequestId(reference!),
      userContent: 'Author chose the hopeful ending',
      recoveredAuthorQuestion: reference!,
    };
    return { ...fx, host: reopenedHost, recoveryInput: input, providerCalls: () => providerCalls };
  }
  it('admits exactly one fresh answer for an interrupted native author question, preserving the old unknown tool and invocation', async () => {
    const fx = await interruptedQuestionFixture();
    const answer = await fx.host.ports.runNativeTurn(fx.recoveryInput, async () => ({
      output: 'old executor must not run',
    }));
    expect(answer, JSON.stringify(answer)).toMatchObject({ status: 'completed' });
    const replay = await fx.host.ports.runNativeTurn(fx.recoveryInput, async () => ({
      output: 'old executor must not run',
    }));
    expect(replay).toEqual(answer);
    expect(fx.providerCalls()).toBe(2);
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const tool = JSON.parse(
        (
          db
            .prepare('SELECT record FROM tasks WHERE id=?')
            .get(Number(fx.recoveryInput.recoveredAuthorQuestion.originalToolTaskId)) as {
            record: string;
          }
        ).record,
      );
      expect(tool.state.outcome.status).toBe('failed');
      expect(tool.abortRequested).toBe(false);
      const own = db
        .prepare('SELECT record FROM submissions WHERE request_id=?')
        .all(fx.recoveryInput.requestId);
      expect(own).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('starts fresh author admission after the old CLI run deadline, with a new budget and without reviving the old hold', async () => {
    const fx = await interruptedQuestionFixture();
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    );
    let previous: { binding_json: string };
    let oldHold: unknown;
    try {
      previous = db
        .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
        .get(fx.input.requestId) as { binding_json: string };
      const binding = JSON.parse(previous.binding_json);
      const controls = JSON.parse(binding.authority.revisions['closure.turn-controls']);
      controls.cliBudget.deadlineMs = Date.now() - 2 * 60 * 60_000;
      binding.authority.revisions['closure.turn-controls'] = JSON.stringify(controls);
      db.prepare('UPDATE closure_pi_bindings SET binding_json=? WHERE request_id=?').run(
        JSON.stringify(binding),
        fx.input.requestId,
      );
      oldHold = JSON.parse(attemptRows(fx.projectPath)[0].outcome_json!).runBudget;
    } finally {
      db.close();
    }
    const result = await fx.host.ports.runNativeTurn(fx.recoveryInput, async () => ({
      output: 'old grant must not execute',
    }));
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.providerCalls()).toBe(2);
    const rows = attemptRows(fx.projectPath);
    const old = JSON.parse(rows[0].outcome_json!),
      fresh = JSON.parse(rows[1].outcome_json!);
    expect(old.runBudget).toEqual(oldHold);
    expect(rows[0].status).toBe('unknown');
    expect(fresh.runBudget.budgetRef).not.toBe(old.runBudget.budgetRef);
    expect(fresh.runBudget.bound.deadlineMs).toBeGreaterThan(Date.now());
    expect(fresh.cliInvocation.originalRequestId).toBe(fx.recoveryInput.requestId);
  });

  it('rejects forged, explicitly cancelled, already answered, and superseded cold question sources before any provider invocation', async () => {
    for (const scenario of ['forged', 'cancelled', 'answered', 'superseded']) {
      const fx = await interruptedQuestionFixture();
      const input = { ...fx.recoveryInput };
      const db = new Database(
        join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      );
      try {
        if (scenario === 'forged')
          input.recoveredAuthorQuestion = {
            ...input.recoveredAuthorQuestion,
            toolCallId: 'wrong-call',
          };
        if (scenario === 'cancelled') {
          const tool = JSON.parse(
            (
              db
                .prepare('SELECT record FROM tasks WHERE id=?')
                .get(Number(input.recoveredAuthorQuestion.originalToolTaskId)) as { record: string }
            ).record,
          );
          tool.abortRequested = true;
          db.prepare('UPDATE tasks SET abort_requested=1,record=? WHERE id=?').run(
            JSON.stringify(tool),
            tool.id,
          );
        }
        if (scenario === 'answered') {
          const row = db
            .prepare('SELECT record FROM entries WHERE id=?')
            .get(Number(input.recoveredAuthorQuestion.resultEntryId)) as { record: string };
          const result = JSON.parse(row.record);
          result.model[0].details = {
            authorAnswer: { kind: 'write', text: 'prior durable answer' },
          };
          db.prepare('UPDATE entries SET record=? WHERE id=?').run(
            JSON.stringify(result),
            result.id,
          );
        }
      } finally {
        db.close();
      }
      if (scenario === 'superseded') {
        await fx.host.ports.runNativeTurn(
          { ...input, requestId: 'new-unrelated-author-input', recoveredAuthorQuestion: undefined },
          async () => ({ output: 'unused' }),
        );
      }
      const before = fx.providerCalls();
      const result = await fx.host.ports.runNativeTurn(input, async () => ({
        output: 'old executor must not run',
      }));
      expect(result, `${scenario}: ${JSON.stringify(result)}`).toMatchObject({ status: 'error' });
      expect(result.status === 'error' && result.error).toMatch(/native-author-question-recovery/);
      expect(fx.providerCalls()).toBe(before);
      await fx.host.close();
      registrations.pop()!();
    }
  });

  it('keeps the admitted alias while recording de-duplicated provider-reported identity and actual usage', async () => {
    const fx = await fixture(async (input, callbacks) => {
      callbacks.onUsage({ totalTokens: 7 }, 'identity-usage');
      const identity = {
        requestedModelId: input.modelId,
        reportedModelId: 'reported-gateway-model',
      };
      callbacks.onModelIdentity?.(identity, 'reported-message');
      callbacks.onModelIdentity?.(identity, 'reported-message');
      callbacks.onVisibleRound('identity-final');
      return {
        text: 'provider answer',
        usage: { totalTokens: 7 },
        reportedModelIds: ['reported-gateway-model'],
      };
    });
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, tools: [], externalMode: 'text-only' },
      async () => ({ output: 'unused' }),
    );
    expect(result.status).toBe('completed');
    const row = attemptRows(fx.projectPath)[0];
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 7 });
    expect(JSON.parse(row.outcome_json!).cliModelIdentity).toEqual({
      version: 1,
      requestedModelId: 'cli-model',
      reportedModelIds: ['reported-gateway-model'],
    });
    expect(fx.events.find((event) => event.kind === 'assistant')).toMatchObject({
      modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
      modelIdentity: {
        requestedModelId: 'cli-model',
        reportedModelIds: ['reported-gateway-model'],
      },
    });
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const messages = (
        db.prepare('SELECT record FROM entries').all() as { record: string }[]
      ).flatMap((entry) => JSON.parse(entry.record).model ?? []);
      expect(messages.find((message) => message.role === 'assistant')).toMatchObject({
        model: 'cli-model',
        responseModel: 'reported-gateway-model',
      });
    } finally {
      db.close();
    }
  });
  it('retains terminal usage even when the completion model-identity metadata is invalid', async () => {
    const fx = await fixture(
      async () => ({
        text: 'must not commit',
        usage: { totalTokens: 11 },
        usageComplete: true,
        reportedModelIds: [''],
      }),
      100,
    );
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, tools: [], externalMode: 'text-only' },
      async () => ({ output: 'unused' }),
    );
    expect(result).toMatchObject({ status: 'error', error: 'cli-observed-model-identity-invalid' });
    const row = attemptRows(fx.projectPath)[0];
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 11 });
    expect(row.status).toBe('unknown');
    const outcome = JSON.parse(row.outcome_json!);
    expect(outcome.cliUsageComplete).toBe(false);
    expect(outcome.cliProviderCompletion).toBeUndefined();
    expect(outcome.runBudget).toMatchObject({
      observedTokens: 11,
      reservedTokens: 12,
      ceilingTokens: 100,
    });
    expect(outcome.runBudget.settledTokens).toBeUndefined();
    expect(fx.physicalInputs).toHaveLength(1);
  });
  it('retains already reported usage when model identity validation refuses a different requested route', async () => {
    const fx = await fixture(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 5 }, 'identity-usage');
      callbacks.onModelIdentity?.(
        { requestedModelId: 'other-route', reportedModelId: 'reported-model' },
        'wrong-route',
      );
      return { text: 'completed after actual tool reply' };
    });
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, tools: [], externalMode: 'text-only' },
      async () => ({ output: 'unused' }),
    );
    expect(result).toMatchObject({
      status: 'error',
      error: 'cli-observed-model-identity-request-mismatch',
    });
    const row = attemptRows(fx.projectPath)[0];
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 5 });
    expect(JSON.parse(row.outcome_json!).cliModelIdentity).toBeUndefined();
    expect(JSON.parse(row.outcome_json!).cliUsageComplete).toBe(false);
  });
  it('separates trailing native instruction sections from the real current user without duplicating the system', async () => {
    const fx = await fixture(async (input, callbacks) => {
      expect(input.system).toContain('native-specific-directive');
      expect(input.system.split('native-specific-directive')).toHaveLength(2);
      expect(input.messages.some((message) => message.role === 'system')).toBe(false);
      expect(input.messages.at(-1)).toMatchObject({
        role: 'user',
        content: 'actual current author input',
      });
      callbacks.onVisibleRound('native-user-boundary');
      return { text: 'normal answer', usage: { totalTokens: 3 } };
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        userContent: 'actual current author input',
        systemPrompt: 'native-specific-directive',
        externalMode: 'text-only',
        tools: [],
      },
      async () => ({ output: 'unused' }),
    );
    expect(result.status).toBe('completed');
    expect(attemptRows(fx.projectPath)).toHaveLength(1);
  });

  it.each([
    new Error(''),
    new Error(' ', { cause: new Error('fixture original transport failure') }),
  ])('never surfaces an empty provider failure or silently completes it: %s', async (error) => {
    const fx = await fixture(async () => {
      throw error;
    });
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, tools: [], externalMode: 'text-only' },
      async () => ({ output: 'must not execute' }),
    );
    expect(result.status).toBe('error');
    if (result.status !== 'error') throw new Error('failure was not surfaced');
    expect(result.error).toBe(
      error.cause instanceof Error
        ? error.cause.message
        : 'cli-native-provider-failure-without-detail',
    );
    const row = attemptRows(fx.projectPath)[0];
    expect(row.status).toBe('unknown');
    expect(row.usage_json).toBeNull();
    expect(JSON.parse(row.outcome_json!).reason).toContain(result.error);
  });

  it('surfaces the original provider failure instead of masking cleanup as an unanswered abort', async () => {
    const fx = await fixture(async () => {
      throw new Error('fixture-provider-rpc-rejected:thread/start:-32603');
    });
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, tools: [], externalMode: 'text-only' },
      async () => ({ output: 'unused' }),
    );
    expect(result).toMatchObject({
      status: 'error',
      error: 'fixture-provider-rpc-rejected:thread/start:-32603',
    });
    const row = attemptRows(fx.projectPath)[0];
    expect(row.status).toBe('unknown');
    expect(row.usage_json).toBeNull();
    expect(JSON.parse(row.outcome_json!).reason).toContain(
      'fixture-provider-rpc-rejected:thread/start:-32603',
    );
    expect(JSON.parse(row.outcome_json!).cliUsageComplete).toBe(false);
  });

  it('refuses an image relay with an unconfigured vision role as configuration rather than corrupt authority, without dropping the image', async () => {
    const previous = __getAgentImagePartsCoreForTest();
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const fx = await fixture(
      async () => ({ text: 'image must not be silently replaced by a locator' }),
      1000,
    );
    const tools = [
      {
        id: 'chapter_read',
        description: 'Read a chapter',
        parametersJson: { type: 'object', properties: {} },
      },
    ];
    const operationCapture = captureNativeAuthorOperation(
      { projectPath: fx.projectPath, permissionMode: 'readonly', tools, roleToolCandidates: {} },
      { planId: 'fixture-plan' },
      () => ({ ceilingTokens: 1000 }),
    );
    expect(operationCapture).toBeDefined();
    const relay = vi.fn(
      async (
        input: Parameters<
          NonNullable<
            NonNullable<ReturnType<typeof __getAgentImagePartsCoreForTest>>['nativeRelay']
          >
        >[0],
      ) => {
        const result = await fx.host.ports.runNativePreparationOneShot!({
          projectPath: fx.projectPath,
          source: 'vision-relay',
          invocationKey: 'missing-vision',
          attempt: 1,
          witness: input.witness,
          userContent: [
            { type: 'image', image: { b64Json: png.toString('base64'), mimeType: 'image/png' } },
          ],
        });
        return { model: result.modelRef.modelId, text: result.content, usage: result.usage };
      },
    );
    installAgentImagePartsCore({
      prepareImage: (b64, mimeType) => ({ ok: true, buffer: Buffer.from(b64, 'base64'), mimeType }),
      resolveModelRef: () => {
        throw new Error('fixture must use the native vision role');
      },
      readModelConfig: () => ({ keys: [] }),
      nativeRelay: relay,
    });
    mkdirSync(join(fx.projectPath, 'inbox'));
    writeFileSync(join(fx.projectPath, 'inbox/image.png'), png);
    try {
      const result = await fx.host.ports.runNativeTurn(
        {
          ...fx.input,
          permissionMode: 'readonly',
          tools,
          operationCapture,
          userContent: [
            { type: 'text', text: 'identify the picture' },
            {
              type: 'image-reference',
              path: 'inbox/image.png',
              sha256: createHash('sha256').update(png).digest('hex'),
              expectedBytes: png.length,
            },
          ],
        },
        async () => ({ output: 'unused' }),
      );
      expect(result).toMatchObject({
        status: 'error',
        error: expect.stringContaining('native-vision-model-unconfigured'),
      });
      expect(fx.adapter.runTurn).not.toHaveBeenCalled();
      expect(relay).toHaveBeenCalledTimes(1);
      expect(attemptRows(fx.projectPath)).toHaveLength(1);
      expect(attemptRows(fx.projectPath)[0].usage_json).toBeNull();
    } finally {
      __setAgentImagePartsCoreForTest(previous);
    }
  });

  it('prepares exact native image bytes for a qualified CLI without sending file locators as image data', async () => {
    const previous = __getAgentImagePartsCoreForTest();
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const fx = await fixture(async (input, callbacks) => {
      const user = input.messages.find(
        (message) =>
          message.role === 'user' &&
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === 'image'),
      )!;
      expect(input.budget.maxVisibleRounds).toBeGreaterThanOrEqual(2);
      expect(user.content).toEqual([
        { type: 'text', text: 'read picture' },
        { type: 'image', image: { b64Json: png.toString('base64'), mimeType: 'image/png' } },
      ]);
      callbacks.onVisibleRound('image-input-control');
      await callbacks.onInputMediaAccess!();
      callbacks.onVisibleRound('image-visible');
      return { text: 'image answer', usage: { totalTokens: 5 } };
    }, 100);
    fx.adapter.capabilities.vision = true;
    fx.adapter.capabilities.inputMediaMinimumRounds = 2;
    installAgentImagePartsCore({
      prepareImage: () => {
        throw new Error('CLI original must not normalize');
      },
      prepareOriginalImage: (b64, mimeType) => ({
        ok: true,
        buffer: Buffer.from(b64, 'base64'),
        mimeType,
      }),
      resolveModelRef: () => {
        throw new Error('direct image must not relay');
      },
      readModelConfig: () => ({ keys: [] }),
    });
    mkdirSync(join(fx.projectPath, 'inbox'));
    writeFileSync(join(fx.projectPath, 'inbox/image.png'), png);
    try {
      const result = await fx.host.ports.runNativeOneShot({
        projectPath: fx.projectPath,
        source: 'image-fixture',
        invocationKey: 'image-1',
        attempt: 1,
        modelRef: fx.input.modelRef,
        userContent: [
          { type: 'text', text: 'read picture' },
          {
            type: 'image-reference',
            path: 'inbox/image.png',
            sha256: createHash('sha256').update(png).digest('hex'),
            expectedBytes: png.length,
          },
        ],
      });
      expect(result.content).toBe('image answer');
      expect(attemptRows(fx.projectPath)).toHaveLength(1);
      expect(vi.mocked(fx.adapter.runTurn).mock.calls[0][0].budget.maxVisibleRounds).toBe(2);
      const dialogue = await fx.host.ports.runNativeTurn(
        {
          ...fx.input,
          requestId: 'native-dialogue-image-1',
          tools: [],
          externalMode: 'text-only',
          userContent: [
            { type: 'text', text: 'read picture' },
            {
              type: 'image-reference',
              path: 'inbox/image.png',
              sha256: createHash('sha256').update(png).digest('hex'),
              expectedBytes: png.length,
            },
          ],
        },
        async () => ({ output: 'unused' }),
      );
      expect(dialogue, JSON.stringify(dialogue)).toMatchObject({ status: 'completed' });
      expect(attemptRows(fx.projectPath)).toHaveLength(2);
      const historical = await fx.host.ports.runNativeOneShot({
        projectPath: fx.projectPath,
        source: 'image-fixture',
        invocationKey: 'image-history',
        attempt: 1,
        modelRef: fx.input.modelRef,
        userContent: 'repeat picture facts',
        history: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'read picture' },
              {
                type: 'image-reference',
                path: 'inbox/image.png',
                sha256: createHash('sha256').update(png).digest('hex'),
                expectedBytes: png.length,
              },
            ],
          },
        ],
      });
      expect(historical.content).toBe('image answer');
      expect(attemptRows(fx.projectPath)).toHaveLength(3);
      expect(vi.mocked(fx.adapter.runTurn).mock.calls[2][0].budget.maxVisibleRounds).toBe(2);
    } finally {
      __setAgentImagePartsCoreForTest(previous);
    }
  });

  it('releases qualified media after the observed one-round allocation', async () => {
    let released = false;
    const fx = await fixture(async (_input, callbacks) => {
      callbacks.onVisibleRound('explicit-round-one');
      await callbacks.onInputMediaAccess!();
      released = true;
      return { text: 'continued media answer' };
    });
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, tools: [], externalMode: 'text-only', maxRounds: 1 },
      async () => ({ output: 'must not execute' }),
    );
    expect(result).toMatchObject({ status: 'completed' });
    expect(released).toBe(true);
    expect(attemptRows(fx.projectPath)[0].usage_json).toBeNull();
  });

  it.each(['healthy', 'server', 'visible', 'tool-effect', 'cancel', 'missing-bound'] as const)(
    'coordinates an HTTP primary with a CLI successor only before output/effects (%s)',
    async (scenario) => {
      const stop = new AbortController();
      let physical = 0;
      const execute = vi.fn(async () => ({ output: 'real native committed read' }));
      const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
        await call.native.preparation?.assertCurrent();
        expect(call.payload.fallbacks).toBeUndefined();
        expect(call.payload.request.maxTokens).toBe(30);
        ++physical;
        if (scenario === 'healthy')
          return {
            model: 'http-model',
            text: 'healthy primary',
            usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
          };
        if (scenario === 'cancel') {
          stop.abort();
          throw new DOMException('author cancelled', 'AbortError');
        }
        if (scenario === 'tool-effect' && physical === 1)
          return {
            model: 'http-model',
            text: '',
            toolCalls: [{ id: 'http-read-first', name: 'read_note', arguments: '{}' }],
            usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
          };
        if (scenario === 'visible')
          call.onDelta?.({ type: 'text', delta: 'visible primary fragment' });
        call.native.onUsage!({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
        throw new ProtocolHttpError('controlled primary failure', 503, 'fixture');
      });
      const fx = await fixture(
        async (_input, callbacks) => {
          callbacks.onVisibleRound('CLI-successor');
          return { text: 'qualified CLI successor', usage: { totalTokens: 7 } };
        },
        1000,
        false,
        false,
        http,
      );
      fx.selectedModels.set('http-key', {
        protocol: 'openai-compatible',
        keyId: 'http-key',
        modelId: 'http-model',
      } as ResolvedModel);
      if (scenario !== 'missing-bound')
        fx.gateway.setModelHardLimits('http-key', 'http-model', {
          version: 1,
          contextWindow: 20,
          maxOutputTokens: 30,
          provenance: 'synthetic-bounded-http-primary',
        });
      const result = await fx.host.ports.runNativeTurn(
        {
          ...fx.input,
          externalMode: undefined,
          modelRef: { keyId: 'http-key', modelId: 'http-model' },
          fallbacks: [{ ref: { keyId: 'cli-key', modelId: 'cli-model' } }],
          abort: stop.signal,
        },
        execute,
      );
      if (scenario === 'healthy' || scenario === 'server')
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      else expect(result.status).not.toBe('completed');
      expect(fx.adapter.runTurn).toHaveBeenCalledTimes(scenario === 'server' ? 1 : 0);
      expect(execute).toHaveBeenCalledTimes(scenario === 'tool-effect' ? 1 : 0);
      const rows = attemptRows(fx.projectPath);
      if (scenario === 'server') {
        expect(rows).toHaveLength(2);
        const facts = rows.map((row) => JSON.parse(row.outcome_json!));
        expect(facts.map((fact) => fact.runBudget.bound.source)).toEqual([
          'validated-hard-model-limits',
          'cli-observed',
        ]);
        expect(facts[0].cliInvocation.target).toMatchObject({
          protocol: 'openai-compatible',
          fallbackIndex: 0,
        });
        expect(facts[1].cliInvocation.target).toMatchObject({
          protocol: 'claude-code-cli',
          fallbackIndex: 1,
        });
        expect(facts[1].cliInvocation.target.previousAttemptId).toEqual(expect.any(String));
        expect(rows[0].status).toBe('unknown');
        expect(facts[0].runBudget.settledTokens).toBeUndefined();
        expect(facts[0].runBudget.reservedTokens).toBe(50);
        expect(JSON.parse(rows[0].usage_json!)).toEqual({ input: 4, output: 2, totalTokens: 6 });
        expect(new Set(facts.map((fact) => fact.runBudget.budgetRef)).size).toBe(1);
      }
      if (scenario === 'healthy') {
        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0].outcome_json!).runBudget.bound.source).toBe(
          'validated-hard-model-limits',
        );
      }
      if (scenario === 'missing-bound') {
        expect(http).not.toHaveBeenCalled();
        expect(rows).toHaveLength(0);
      }
    },
  );

  it('keeps a healthy HTTP author wait outside the prospective CLI deadline', async () => {
    let calls = 0;
    const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
      await call.native.preparation?.assertCurrent();
      return ++calls === 1
        ? {
            model: 'http-model',
            text: '',
            toolCalls: [{ id: 'http-wait', name: 'read_note', arguments: '{}' }],
            usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
          }
        : {
            model: 'http-model',
            text: 'HTTP completed after owned wait',
            usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
          };
    });
    const fx = await fixture(
      async () => {
        throw new Error('healthy primary must not call CLI');
      },
      1000,
      true,
      false,
      http,
    );
    fx.selectedModels.set('http-key', { protocol: 'openai-compatible' } as ResolvedModel);
    fx.gateway.setModelHardLimits('http-key', 'http-model', {
      version: 1,
      contextWindow: 20,
      maxOutputTokens: 30,
      provenance: 'bounded-http-wait-fixture',
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        externalMode: undefined,
        modelRef: { keyId: 'http-key', modelId: 'http-model' },
        fallbacks: [{ ref: { keyId: 'cli-key', modelId: 'cli-model' } }],
      },
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return { output: 'owned wait completed' };
      },
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(http).toHaveBeenCalledTimes(2);
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
    expect(
      attemptRows(fx.projectPath).map(
        (row) => JSON.parse(row.outcome_json!).runBudget.bound.source,
      ),
    ).toEqual(['validated-hard-model-limits', 'validated-hard-model-limits']);
  });

  it.each(['http', 'cli'] as const)(
    'preserves the observed deadline without blocking a later %s fallback',
    async (kind) => {
      const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
        await call.native.preparation?.assertCurrent();
        if (call.payload.ref.keyId === 'http-key') {
          // The selected HTTP request is still live; no CLI work has started.
          await new Promise((resolve) => setTimeout(resolve, 1000));
          throw new ProtocolHttpError('owned HTTP failure after wait', 503, 'fixture');
        }
        expect(call.payload.ref).toEqual({ keyId: 'next-http', modelId: 'http-model' });
        return {
          model: 'http-model',
          text: 'later strict HTTP result',
          usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
        };
      });
      const fx = await fixture(
        async () => ({ text: 'later CLI result', usage: { totalTokens: 7 } }),
        1000,
        true,
        false,
        http,
      );
      for (const key of ['http-key', 'next-http']) {
        fx.selectedModels.set(key, { protocol: 'openai-compatible' } as ResolvedModel);
        fx.gateway.setModelHardLimits(key, 'http-model', {
          version: 1,
          contextWindow: 20,
          maxOutputTokens: 30,
          provenance: 'original-prospective-clock-fixture',
        });
      }
      const result = await fx.host.ports.runNativeTurn(
        {
          ...fx.input,
          externalMode: undefined,
          modelRef: { keyId: 'http-key', modelId: 'http-model' },
          fallbacks: [
            ...(kind === 'http' ? [{ ref: { keyId: 'next-http', modelId: 'http-model' } }] : []),
            { ref: fx.input.modelRef! },
          ],
        },
        async () => {
          throw new Error('no tool effects');
        },
      );
      expect(fx.adapter.runTurn).toHaveBeenCalledTimes(kind === 'cli' ? 1 : 0);
      const rows = attemptRows(fx.projectPath);
      expect(rows[0].status).toBe('unknown');
      expect(JSON.parse(rows[0].outcome_json!).runBudget).toMatchObject({
        reservedTokens: 50,
        bound: { source: 'validated-hard-model-limits' },
      });
      expect(JSON.parse(rows[0].outcome_json!).runBudget.settledTokens).toBeUndefined();
      if (kind === 'http') {
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
        expect(http).toHaveBeenCalledTimes(2);
        expect(rows).toHaveLength(2);
        expect(rows[1].status).toBe('settled');
        expect(JSON.parse(rows[1].outcome_json!).runBudget).toMatchObject({
          reservedTokens: 50,
          settledTokens: 7,
          bound: { source: 'validated-hard-model-limits' },
        });
      } else {
        expect(result).toMatchObject({ status: 'completed' });
        expect(http).toHaveBeenCalledTimes(1);
        expect(rows).toHaveLength(2);
        expect(rows[1].status).toBe('settled');
      }
    },
  );

  it('uses a separately admitted strict HTTP successor and leaves every tool round to native generation', async () => {
    let calls = 0;
    const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
      await call.native.preparation?.assertCurrent();
      expect(call.payload.ref).toEqual({ keyId: 'http-key', modelId: 'http-model' });
      expect(call.payload.request.maxTokens).toBe(30);
      expect(call.payload.fallbacks).toBeUndefined();
      if (++calls === 1)
        return {
          model: 'http-model',
          text: 'native HTTP tool',
          toolCalls: [{ id: 'http-read', name: 'read_note', arguments: '{}' }],
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      expect(
        call.native.context.messages.find((message) => message.role === 'toolResult'),
      ).toMatchObject({
        toolCallId: 'http-read',
        content: [{ type: 'text', text: 'native HTTP read result' }],
      });
      return {
        model: 'http-model',
        text: 'native HTTP final',
        usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
      };
    });
    const fx = await fixture(
      async (_input, callbacks) => {
        callbacks.onUsage({ totalTokens: 2 }, 'CLI-failed');
        throw new ProtocolHttpError('CLI primary unavailable', 503, 'fixture');
      },
      1000,
      false,
      false,
      http,
    );
    fx.selectedModels.set('http-key', {
      protocol: 'openai-compatible',
      keyId: 'http-key',
      modelId: 'http-model',
    } as ResolvedModel);
    fx.gateway.setModelHardLimits('http-key', 'http-model', {
      version: 1,
      contextWindow: 20,
      maxOutputTokens: 30,
      provenance: 'ordinary-responder:strict-native-http-fixture',
    });
    const execute = vi.fn(async () => ({ output: 'native HTTP read result' }));
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, fallbacks: [{ ref: { keyId: 'http-key', modelId: 'http-model' } }] },
      execute,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(http).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fx.events.filter((event) => event.kind === 'model_fallback')).toHaveLength(1);
    const rows = attemptRows(fx.projectPath);
    expect(rows).toHaveLength(3);
    const outcomes = rows.map((row) => JSON.parse(row.outcome_json!));
    expect(outcomes.map((outcome) => outcome.runBudget.bound.source)).toEqual([
      'cli-observed',
      'validated-hard-model-limits',
      'validated-hard-model-limits',
    ]);
    expect(new Set(outcomes.map((outcome) => outcome.runBudget.budgetRef)).size).toBe(1);
    expect(outcomes.slice(1).map((outcome) => outcome.cliInvocation.target)).toEqual([
      expect.objectContaining({
        protocol: 'openai-compatible',
        modelRef: { keyId: 'http-key', modelId: 'http-model' },
        fallbackIndex: 1,
      }),
      expect.objectContaining({
        protocol: 'openai-compatible',
        modelRef: { keyId: 'http-key', modelId: 'http-model' },
        fallbackIndex: 1,
      }),
    ]);
    expect(rows.map((row) => JSON.parse(row.usage_json!))).toEqual([
      { totalTokens: 2 },
      { input: 4, output: 2, totalTokens: 6 },
      { input: 5, output: 2, totalTokens: 7 },
    ]);
  });
  it.each([100, 99])(
    'retains the whole successful unknown HTTP hold when admitting its actual native successor (ceiling %i)',
    async (ceiling) => {
      let requests = 0;
      const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
        await call.native.preparation?.assertCurrent();
        expect(call.payload.request.maxTokens).toBe(30);
        if (++requests === 1)
          return {
            model: 'http-model',
            text: 'read before continuing',
            toolCalls: [{ id: 'http-unknown-call', name: 'read_note', arguments: '{}' }],
            usage: { promptTokens: 4 },
          };
        expect(call.native.context.messages.at(-1)).toMatchObject({
          role: 'toolResult',
          toolCallId: 'http-unknown-call',
          content: [{ type: 'text', text: 'actual committed unknown-cost read' }],
        });
        return {
          model: 'http-model',
          text: 'bounded HTTP continuation',
          usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
        };
      });
      const fx = await fixture(
        async () => {
          throw new Error('native HTTP output cannot fall back to CLI');
        },
        ceiling,
        false,
        false,
        http,
      );
      fx.selectedModels.set('http-key', { protocol: 'openai-compatible' } as ResolvedModel);
      fx.gateway.setModelHardLimits('http-key', 'http-model', {
        version: 1,
        contextWindow: 20,
        maxOutputTokens: 30,
        provenance: 'unknown-http-full-hold-fixture',
      });
      const execute = vi.fn(async () => ({ output: 'actual committed unknown-cost read' }));
      const result = await fx.host.ports.runNativeTurn(
        {
          ...fx.input,
          externalMode: undefined,
          modelRef: { keyId: 'http-key', modelId: 'http-model' },
          fallbacks: [{ ref: fx.input.modelRef! }],
        },
        execute,
      );
      expect(result.status, JSON.stringify(result)).toBe('completed');
      expect(http).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(fx.adapter.runTurn).not.toHaveBeenCalled();
      const rows = attemptRows(fx.projectPath),
        admitted = rows.filter((row) => row.status !== 'denied');
      expect(admitted).toHaveLength(2);
      expect(rows.filter((row) => row.status === 'denied')).toEqual([]);
      expect(admitted[0].status).toBe('unknown');
      expect(JSON.parse(admitted[0].usage_json!)).toEqual({ input: 4 });
      const first = JSON.parse(admitted[0].outcome_json!).runBudget;
      expect(first).toMatchObject({
        reservedTokens: 50,
        ceilingTokens: ceiling,
        bound: { source: 'validated-hard-model-limits', requestAmount: 50 },
      });
      expect(first.settledTokens).toBeUndefined();
      expect(first.violation).toBeUndefined();
      const second = JSON.parse(admitted[1].outcome_json!).runBudget;
      expect(admitted[1].status).toBe('settled');
      expect(second).toMatchObject({
        budgetRef: first.budgetRef,
        reservedTokens: 50,
        settledTokens: 7,
      });
      expect(first.reservedTokens + second.settledTokens).toBe(57);
      const db = new Database(
        join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        expect(
          JSON.stringify(db.prepare('SELECT record FROM entries ORDER BY id').all()),
        ).toContain('bounded HTTP continuation');
      } finally {
        db.close();
      }
    },
  );

  it('binds each HTTP tool successor to the latest real generation rather than the first physical record', async () => {
    let requests = 0;
    const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
      await call.native.preparation?.assertCurrent();
      const round = ++requests;
      return round < 3
        ? {
            model: 'http-model',
            text: `actual batch ${round}`,
            toolCalls: [{ id: `http-batch-${round}`, name: 'read_note', arguments: '{}' }],
            usage: { promptTokens: 4 + round, completionTokens: 2, totalTokens: 6 + round },
          }
        : {
            model: 'http-model',
            text: 'two native tool batches completed',
            usage: { promptTokens: 7, completionTokens: 2, totalTokens: 9 },
          };
    });
    const fx = await fixture(
      async () => {
        throw new Error('healthy HTTP must not call CLI');
      },
      1000,
      false,
      false,
      http,
    );
    fx.selectedModels.set('http-key', { protocol: 'openai-compatible' } as ResolvedModel);
    fx.gateway.setModelHardLimits('http-key', 'http-model', {
      version: 1,
      contextWindow: 20,
      maxOutputTokens: 30,
      provenance: 'latest-native-http-carrier-fixture',
    });
    const execute = vi.fn(async (call: PiNativeToolCall) => ({
      output: `actual result ${call.callId}`,
    }));
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        externalMode: undefined,
        modelRef: { keyId: 'http-key', modelId: 'http-model' },
        fallbacks: [{ ref: fx.input.modelRef! }],
      },
      execute,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(http).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
    const rows = attemptRows(fx.projectPath);
    expect(rows.map((row) => row.status)).toEqual(['settled', 'settled', 'settled']);
    expect(rows.map((row) => JSON.parse(row.usage_json!))).toEqual([
      { input: 5, output: 2, totalTokens: 7 },
      { input: 6, output: 2, totalTokens: 8 },
      { input: 7, output: 2, totalTokens: 9 },
    ]);
    expect(
      new Set(rows.map((row) => JSON.parse(row.outcome_json!).cliInvocation.taskId)).size,
    ).toBe(3);
    expect(
      http.mock.calls[2][0].native.context.messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => message.toolCallId),
    ).toEqual(['http-batch-1', 'http-batch-2']);
  });

  it.each([
    'wrong-call',
    'missing-result',
    'previous-task',
    'foreign-conversation',
    'authority-epoch',
    'released-unknown-hold',
    'reduced-unknown-hold',
    'replay-after-refusal',
    'missing-origin',
    'corrupt-origin',
    'foreign-locator',
    'binding-hash',
    'input-hash',
    'input-replaced',
    'next-locator',
  ] as const)(
    'keeps HTTP successor provenance independent of observed hold arithmetic (%s)',
    async (fault) => {
      const unknownCost = fault === 'released-unknown-hold' || fault === 'reduced-unknown-hold';
      let owner: NativeExternalTurn | undefined,
        successor: Parameters<NativeExternalTurn['stream']> | undefined;
      let replay: ReturnType<ReturnType<NativeExternalTurn['stream']>['result']> | undefined;
      let rejectedProof: ReturnType<ReturnType<NativeExternalTurn['stream']>['result']> | undefined;
      let restoreStream: (() => void) | undefined,
        requests = 0,
        tampered = false;
      const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
        await call.native.preparation?.assertCurrent();
        if (++requests !== 1) {
          if (!unknownCost) throw new Error('unproved successor reached provider');
          expect(call.native.context.messages.at(-1)).toMatchObject({
            role: 'toolResult',
            toolCallId: 'http-owned-call',
            content: [{ type: 'text', text: 'real committed tool result' }],
          });
          return {
            model: 'http-model',
            text: 'actual continuation after changed hold observations',
            usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
          };
        }
        expect(owner).toBeDefined();
        const actual = owner!.stream.bind(owner!);
        const streamSpy = vi.spyOn(owner!, 'stream').mockImplementation((...args) => {
          if (tampered) return actual(...args);
          tampered = true;
          successor = args;
          const changed: Parameters<NativeExternalTurn['stream']> = [...args];
          if (fault === 'wrong-call' || fault === 'replay-after-refusal') {
            const messages = structuredClone(args[1]);
            let result: (typeof messages)[number] | undefined;
            for (let index = messages.length - 1; index >= 0; index--) {
              if (messages[index].role === 'toolResult') {
                result = messages[index];
                break;
              }
            }
            if (result?.role !== 'toolResult')
              throw new Error('fixture has no actual native result');
            result.toolCallId = 'foreign-call';
            changed[1] = messages;
          } else if (fault === 'missing-result')
            changed[1] = args[1].filter((message) => message.role !== 'toolResult');
          else if (fault === 'previous-task')
            changed[3] = { ...args[3], task: owner!.originalAdmission()!.taskId };
          else if (fault === 'foreign-conversation')
            changed[3] = { ...args[3], conversationId: '999999999' };
          else {
            const db = new Database(
              join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
            );
            try {
              if (unknownCost) {
                const row = db
                  .prepare('SELECT attempt_id,status,outcome_json FROM closure_pi_attempts')
                  .get() as { attempt_id: string; status: string; outcome_json: string };
                expect(row.status).toBe('unknown');
                const outcome = JSON.parse(row.outcome_json);
                expect(outcome.runBudget.settledTokens).toBeUndefined();
                if (fault === 'released-unknown-hold') outcome.runBudget.settledTokens = 4;
                else {
                  outcome.runBudget.reservedTokens = 4;
                  outcome.runBudget.bound.requestAmount = 4;
                }
                expect(
                  db
                    .prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?')
                    .run(JSON.stringify(outcome), row.attempt_id).changes,
                ).toBe(1);
              } else if (fault === 'authority-epoch')
                expect(
                  db
                    .prepare(
                      "UPDATE closure_pi_authority SET basis_epoch=basis_epoch+1 WHERE scope='conversation' AND scope_id=?",
                    )
                    .run(args[3].conversationId).changes,
                ).toBe(1);
              else if (fault === 'next-locator') {
                const row = db
                  .prepare('SELECT record FROM tasks WHERE id=?')
                  .get(Number(args[3].task)) as { record: string };
                const task = JSON.parse(row.record);
                task.memos['closure.preparation-origin'].inputEntryId++;
                expect(
                  db
                    .prepare('UPDATE tasks SET record=? WHERE id=?')
                    .run(JSON.stringify(task), Number(args[3].task)).changes,
                ).toBe(1);
              } else {
                const row = db
                  .prepare('SELECT attempt_id,outcome_json FROM closure_pi_attempts')
                  .get() as { attempt_id: string; outcome_json: string };
                const outcome = JSON.parse(row.outcome_json),
                  origin = outcome.nativeInputOrigin;
                expect(origin).toMatchObject({ version: 1, requestId: fx.input.requestId });
                if (fault === 'missing-origin') delete outcome.nativeInputOrigin;
                else if (fault === 'corrupt-origin') origin.version = 2;
                else if (fault === 'foreign-locator') origin.submissionId++;
                else if (fault === 'binding-hash') origin.bindingHash = '0'.repeat(64);
                else if (fault === 'input-hash') origin.inputEntryHash = '0'.repeat(64);
                else {
                  const entry = db
                    .prepare('SELECT record FROM entries WHERE id=?')
                    .get(origin.inputEntryId) as { record: string };
                  const changed = JSON.parse(entry.record);
                  changed.model[0].content = 'changed synthetic original input';
                  expect(
                    db
                      .prepare('UPDATE entries SET record=? WHERE id=?')
                      .run(JSON.stringify(changed), origin.inputEntryId).changes,
                  ).toBe(1);
                }
                expect(
                  db
                    .prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?')
                    .run(JSON.stringify(outcome), row.attempt_id).changes,
                ).toBe(1);
              }
            } finally {
              db.close();
            }
          }
          const denied = actual(...changed);
          // The first scheduled stream must reserve its receipt before its
          // queued SQLite/source proof. A concurrent caller cannot reuse it.
          if (fault === 'replay-after-refusal') {
            rejectedProof = denied.result();
            replay = actual(...args).result();
          }
          return denied;
        });
        restoreStream = () => streamSpy.mockRestore();
        return {
          model: 'http-model',
          text: 'owned HTTP tool',
          toolCalls: [{ id: 'http-owned-call', name: 'read_note', arguments: '{}' }],
          usage: unknownCost
            ? { promptTokens: 4 }
            : { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      });
      const fx = await fixture(
        async () => {
          throw new Error('visible HTTP tool cannot fall back to CLI');
        },
        1000,
        false,
        false,
        http,
      );
      fx.selectedModels.set('http-key', { protocol: 'openai-compatible' } as ResolvedModel);
      fx.gateway.setModelHardLimits('http-key', 'http-model', {
        version: 1,
        contextWindow: 20,
        maxOutputTokens: 30,
        provenance: 'native-http-successor-negative-fixture',
      });
      const bind = fx.gateway.bindExternalTurn;
      if (!bind) throw new Error('actual fixture has no external owner binding');
      fx.gateway.bindExternalTurn = (conversationId, actual) => {
        owner = actual;
        return bind(conversationId, actual);
      };
      const execute = vi.fn(async () => ({ output: 'real committed tool result' }));
      try {
        const result = await fx.host.ports.runNativeTurn(
          {
            ...fx.input,
            externalMode: undefined,
            modelRef: { keyId: 'http-key', modelId: 'http-model' },
            fallbacks: [{ ref: fx.input.modelRef! }],
          },
          execute,
        );
        expect(result.status, JSON.stringify(result)).toBe(unknownCost ? 'completed' : 'error');
        expect(tampered).toBe(true);
        expect(http).toHaveBeenCalledTimes(unknownCost ? 2 : 1);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(fx.adapter.runTurn).not.toHaveBeenCalled();
        if (replay) {
          expect(await replay).toMatchObject({
            stopReason: 'error',
            errorMessage: expect.stringContaining('cli-native-owner-unavailable'),
          });
          expect(await rejectedProof).toMatchObject({
            stopReason: 'error',
            errorMessage: expect.stringContaining('native-http-successor-context-batch-mismatch'),
          });
        } else if (!unknownCost) {
          const refusal =
            fault === 'authority-epoch'
              ? 'authority-drift'
              : ['missing-origin', 'corrupt-origin', 'foreign-locator', 'next-locator'].includes(
                    fault,
                  )
                ? 'original-input-mismatch'
                : ['binding-hash', 'input-hash', 'input-replaced'].includes(fault)
                  ? 'original-input-unavailable'
                  : fault === 'previous-task' || fault === 'foreign-conversation'
                    ? 'carrier-mismatch'
                    : 'context-batch-mismatch';
          expect(result).toMatchObject({
            status: 'error',
            error: expect.stringContaining(`native-http-successor-${refusal}`),
          });
        }
        const rows = attemptRows(fx.projectPath);
        expect(rows).toHaveLength(unknownCost ? 2 : 1);
        expect(rows[0].status).toBe(unknownCost ? 'unknown' : 'settled');
        expect(JSON.parse(rows[0].usage_json!)).toEqual(
          unknownCost ? { input: 4 } : { input: 4, output: 2, totalTokens: 6 },
        );
        const hold = JSON.parse(rows[0].outcome_json!).runBudget;
        expect(hold.reservedTokens).toBe(fault === 'reduced-unknown-hold' ? 4 : 50);
        expect(hold.settledTokens).toBe(
          fault === 'reduced-unknown-hold' ? undefined : fault === 'released-unknown-hold' ? 4 : 6,
        );
        if (unknownCost) {
          expect(rows[1].status).toBe('settled');
          expect(JSON.parse(rows[1].usage_json!)).toEqual({ input: 5, output: 2, totalTokens: 7 });
          expect(JSON.parse(rows[1].outcome_json!).runBudget).toMatchObject({
            budgetRef: hold.budgetRef,
            settledTokens: 7,
          });
        }
        const db = new Database(
          join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          const entries = (
            db.prepare('SELECT record FROM entries ORDER BY id').all() as { record: string }[]
          ).map((row) => JSON.parse(row.record));
          if (unknownCost)
            expect(JSON.stringify(entries)).toContain(
              'actual continuation after changed hold observations',
            );
          const assistant = entries.find(
            (entry) =>
              entry.kind === 'pi.assistant' &&
              entry.model?.[0]?.content?.some(
                (part: { type: string; id?: string }) =>
                  part.type === 'toolCall' && part.id === 'http-owned-call',
              ),
          );
          const tool = entries.find(
            (entry) =>
              entry.kind === 'pi.tool-result' && entry.model?.[0]?.toolCallId === 'http-owned-call',
          );
          expect(assistant).toBeDefined();
          expect(tool).toBeDefined();
          expect(tool.model[0]).toMatchObject({
            role: 'toolResult',
            toolName: 'read_note',
            content: [{ type: 'text', text: 'real committed tool result' }],
          });
          const taskRow = db.prepare('SELECT record FROM tasks WHERE id=?').get(tool.byTaskId) as {
            record: string;
          };
          expect(JSON.parse(taskRow.record)).toMatchObject({
            kind: 'pi.tool',
            owner: assistant.byTaskId,
            input: { assistant: assistant.id, callId: 'http-owned-call' },
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: tool.id } },
            },
          });
        } finally {
          db.close();
        }
        // The real admitted owner is now closed. Even its actual former native
        // carrier/services/context cannot turn it into another physical request.
        restoreStream?.();
        const args = successor!;
        expect(
          (
            await owner!
              .stream(
                args[0],
                args[1],
                { ...args[2], signal: new AbortController().signal },
                args[3],
                args[4],
              )
              .result()
          ).stopReason,
        ).toBe('error');
        expect(http).toHaveBeenCalledTimes(unknownCost ? 2 : 1);
        expect(attemptRows(fx.projectPath)).toEqual(rows);
      } finally {
        restoreStream?.();
        fx.gateway.bindExternalTurn = bind;
      }
    },
  );
  it('preserves a real author cancellation after a settled HTTP tool response without releasing its successor', async () => {
    const stop = new AbortController();
    const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
      await call.native.preparation?.assertCurrent();
      return {
        model: 'http-model',
        text: 'native read before author Stop',
        toolCalls: [{ id: 'http-before-stop', name: 'read_note', arguments: '{}' }],
        usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
      };
    });
    const fx = await fixture(
      async () => {
        throw new Error('cancelled HTTP must not call CLI');
      },
      1000,
      false,
      false,
      http,
    );
    fx.selectedModels.set('http-key', { protocol: 'openai-compatible' } as ResolvedModel);
    fx.gateway.setModelHardLimits('http-key', 'http-model', {
      version: 1,
      contextWindow: 20,
      maxOutputTokens: 30,
      provenance: 'author-stop-http-boundary-fixture',
    });
    const execute = vi.fn(async () => {
      stop.abort(new DOMException('actual author Stop', 'AbortError'));
      return { output: 'already observed read' };
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        abort: stop.signal,
        externalMode: undefined,
        modelRef: { keyId: 'http-key', modelId: 'http-model' },
        fallbacks: [{ ref: fx.input.modelRef! }],
      },
      execute,
    );
    expect(result).toMatchObject({ status: 'aborted' });
    expect(http).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
    const rows = attemptRows(fx.projectPath);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('settled');
    expect(JSON.parse(rows[0].usage_json!)).toEqual({ input: 4, output: 2, totalTokens: 6 });
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      expect(
        db.prepare("SELECT cancelled FROM closure_pi_authority WHERE scope='conversation'").get(),
      ).toEqual({ cancelled: 1 });
    } finally {
      db.close();
    }
  });
  it('retains failed HTTP observations and its entire strict reservation before a qualified later CLI fallback', async () => {
    const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
      await call.native.preparation?.assertCurrent();
      call.native.onUsage!({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
      throw new ProtocolHttpError('fixture API request failed after usage', 503, 'fixture');
    });
    const fx = await fixture(
      async (input, callbacks) => {
        if (input.modelId === 'cli-model')
          throw new ProtocolHttpError('CLI primary unavailable', 503, 'fixture');
        callbacks.onVisibleRound('final-after-API');
        return { text: 'third qualified target', usage: { totalTokens: 7 } };
      },
      1000,
      false,
      false,
      http,
    );
    fx.selectedModels.set('http-key', { protocol: 'openai-compatible' } as ResolvedModel);
    fx.gateway.setModelHardLimits('http-key', 'http-model', {
      version: 1,
      contextWindow: 20,
      maxOutputTokens: 30,
      provenance: 'ordinary-responder:strict-native-http-fixture',
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [],
        fallbacks: [
          { ref: { keyId: 'http-key', modelId: 'http-model' } },
          { ref: { keyId: 'last-cli', modelId: 'last-model' } },
        ],
      },
      async () => ({ output: 'unused' }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(http).toHaveBeenCalledTimes(1);
    expect(fx.adapter.runTurn).toHaveBeenCalledTimes(2);
    const rows = attemptRows(fx.projectPath);
    expect(rows).toHaveLength(3);
    expect(rows[1].status).toBe('unknown');
    expect(JSON.parse(rows[1].usage_json!)).toEqual({ input: 4, output: 2, totalTokens: 6 });
    const outcomes = rows.map((row) => JSON.parse(row.outcome_json!));
    expect(outcomes[1].runBudget).toMatchObject({ reservedTokens: 50, observedTokens: 6 });
    expect(outcomes[1].runBudget.settledTokens).toBeUndefined();
    expect(outcomes[1].cliUsageComplete).toBe(false);
    expect(new Set(outcomes.map((outcome) => outcome.runBudget.budgetRef)).size).toBe(1);
    expect(outcomes[1].cliFallbackRetired).toMatchObject({
      noVisibleOutput: true,
      noNativeToolBatch: true,
    });
    expect(outcomes[2].cliInvocation.target).toMatchObject({
      protocol: 'claude-code-cli',
      modelRef: { keyId: 'last-cli', modelId: 'last-model' },
      fallbackIndex: 2,
    });
  });

  it('refuses a mixed HTTP successor without a trusted hard bound before any HTTP request', async () => {
    const http = vi.fn(async () => ({ model: 'http-model', text: 'must not dispatch' }));
    const fx = await fixture(
      async () => {
        throw new ProtocolHttpError('CLI unavailable', 503, 'fixture');
      },
      1000,
      false,
      false,
      http,
    );
    fx.selectedModels.set('http-key', { protocol: 'openai-compatible' } as ResolvedModel);
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, fallbacks: [{ ref: { keyId: 'http-key', modelId: 'http-model' } }] },
      async () => ({ output: 'unused' }),
    );
    expect(result).toMatchObject({
      status: 'error',
      error: 'native-http-fallback-current-bound-unsupported',
    });
    expect(http).not.toHaveBeenCalled();
    expect(attemptRows(fx.projectPath)).toHaveLength(1);
  });

  it('runs a healthy CLI primary while preserving configured fallback entries without invoking them', async () => {
    const fx = await fixture(async (input, callbacks) => {
      expect(input.modelId).toBe('cli-model');
      callbacks.onVisibleRound('primary-final');
      return { text: 'healthy primary', usage: { totalTokens: 4 } };
    }, 100);
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [],
        externalMode: 'text-only',
        fallbacks: [{ ref: { keyId: 'fallback-key', modelId: 'fallback-model' } }],
      },
      async () => ({ output: 'unused' }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
    expect(attemptRows(fx.projectPath)).toHaveLength(1);
  });
  it('admits an eligible CLI fallback as a distinct invocation on the exact original held domain', async () => {
    const fx = await fixture(async (input, callbacks) => {
      if (input.modelId === 'cli-model') {
        callbacks.onUsage({ totalTokens: 2 }, 'failure-usage');
        throw new ProtocolHttpError('fixture primary unavailable', 503, 'fixture');
      }
      expect(input.keyId).toBe('fallback-key');
      expect(input.modelId).toBe('fallback-model');
      callbacks.onVisibleRound('fallback-final');
      return { text: 'fallback answer', usage: { totalTokens: 7 } };
    }, 100);
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [],
        externalMode: 'text-only',
        fallbacks: [{ ref: { keyId: 'fallback-key', modelId: 'fallback-model' } }],
      },
      async () => ({ output: 'unused' }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.adapter.runTurn).toHaveBeenCalledTimes(2);
    const rows = attemptRows(fx.projectPath);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => JSON.parse(row.usage_json!))).toEqual([
      { totalTokens: 2 },
      { totalTokens: 7 },
    ]);
    const outcomes = rows.map((row) => JSON.parse(row.outcome_json!));
    expect(outcomes[0].runBudget.budgetRef).toBe(outcomes[1].runBudget.budgetRef);
    expect(outcomes.map((outcome) => outcome.cliInvocation.originalRequestId)).toEqual([
      fx.input.requestId,
      fx.input.requestId,
    ]);
    expect(fx.events.find((event) => event.kind === 'model_fallback')).toMatchObject({
      from: { keyId: 'cli-key', modelId: 'cli-model' },
      to: { keyId: 'fallback-key', modelId: 'fallback-model' },
      attempt: 1,
    });
  });
  it('preserves late identity and usage on the retired invocation without assigning them to its successor', async () => {
    let predecessor: CliTurnCallbacks | undefined;
    const fx = await fixture(async (input, callbacks) => {
      if (input.modelId === 'cli-model') {
        predecessor = callbacks;
        callbacks.onModelIdentity!(
          { requestedModelId: 'cli-model', reportedModelId: 'primary-claim' },
          'initial',
        );
        throw new ProtocolHttpError('fixture primary unavailable', 503, 'fixture');
      }
      predecessor!.onModelIdentity!(
        { requestedModelId: 'cli-model', reportedModelId: 'late-primary-claim' },
        'late',
      );
      predecessor!.onUsage({ totalTokens: 3 }, 'late-usage');
      callbacks.onModelIdentity!(
        { requestedModelId: 'fallback-model', reportedModelId: 'fallback-claim' },
        'successor',
      );
      callbacks.onDelta('text', 'qualified fallback');
      callbacks.onVisibleRound('final');
      return { text: 'qualified fallback', usage: { totalTokens: 7 } };
    }, 100);
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [],
        fallbacks: [{ ref: { keyId: 'fallback-key', modelId: 'fallback-model' } }],
      },
      async () => ({ output: 'unused' }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    const rows = attemptRows(fx.projectPath),
      outcomes = rows.map((row) => JSON.parse(row.outcome_json!));
    expect(outcomes[0].cliModelIdentity).toMatchObject({
      requestedModelId: 'cli-model',
      reportedModelIds: ['primary-claim', 'late-primary-claim'],
    });
    expect(outcomes[1].cliModelIdentity).toMatchObject({
      requestedModelId: 'fallback-model',
      reportedModelIds: ['fallback-claim'],
    });
    expect(rows.map((row) => JSON.parse(row.usage_json!))).toEqual([
      { totalTokens: 3 },
      { totalTokens: 7 },
    ]);
    expect(fx.events.find((event) => event.kind === 'assistant')?.modelRef).toMatchObject({
      keyId: 'fallback-key',
      modelId: 'fallback-model',
    });
  });
  it('preserves the native all-error-rounds boundary without turning owned provider cleanup into author Stop', async () => {
    let batches = 0;
    const fx = await fixture(async (_input, callbacks) => {
      for (;;)
        await callbacks.onAssistant({
          id: `error-batch-${++batches}`,
          boundary: 'assistant-round',
          text: '',
          toolCalls: [
            { id: `bad-call-${batches}`, name: 'read_note', arguments: { unexpected: true } },
          ],
        });
    });
    const execute = vi.fn(async () => ({ output: 'must not run' }));
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        toolErrorPolicy: 'three-consecutive-all-error-rounds',
        tools: [
          {
            id: 'read_note',
            description: 'Read',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      },
      execute,
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: 'error',
      error: 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds',
    });
    expect(batches).toBe(3);
    expect(execute).not.toHaveBeenCalled();
    expect(fx.input.abort.aborted).toBe(false);
    const physical = fx.physicalInputs[0];
    expectPhysicalInvocation(fx.projectPath, physical, fx.input.requestId);
    expect(fx.adapter.cancel).toHaveBeenCalledWith(physical.sessionId, 'native-boundary-ended');
    expect(vi.mocked(fx.adapter.cancel!).mock.calls.map(([, reason]) => reason)).not.toContain(
      'native-external-failure',
    );
    const authority = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      expect(
        authority
          .prepare(
            "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
          )
          .get(physical.nativeReference.conversationId),
      ).toEqual({ cancelled: 0 });
    } finally {
      authority.close();
    }
    const row = attemptRows(fx.projectPath)[0];
    expect(row.status).toBe('unknown');
    expect(row.usage_json).toBeNull();
    expect(JSON.parse(row.outcome_json!).cliNativeCompletion).toBeUndefined();
    const next = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        requestId: 'fresh-after-native-boundary',
        tools: [],
        externalMode: 'text-only',
      },
      execute,
    );
    expect(next.status).toBe('error'); // The fixture still calls a forbidden tool; a fresh native admission, not inherited cancellation, decides it.
    const fresh = fx.physicalInputs.at(-1)!;
    expectPhysicalInvocation(fx.projectPath, fresh, 'fresh-after-native-boundary');
    expect(fresh.sessionId).not.toBe(physical.sessionId);
    expect(fresh.nativeReference.conversationId).toBe(physical.nativeReference.conversationId);
    expect(attemptRows(fx.projectPath)).toHaveLength(2);
  });

  it('never falls back after public partial output', async () => {
    const fx = await fixture(async (_input, callbacks) => {
      callbacks.onDelta('text', 'already visible');
      throw new ProtocolHttpError('fixture interrupted response', 503, 'fixture');
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [],
        externalMode: 'text-only',
        fallbacks: [{ ref: { keyId: 'fallback-key', modelId: 'fallback-model' } }],
      },
      async () => ({ output: 'unused' }),
    );
    expect(result.status).toBe('error');
    expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
    expect(fx.events.some((event) => event.kind === 'model_fallback')).toBe(false);
  });
  it('selects the qualified CLI carrier centrally for an ordinary turn without caller mode or rounds', async () => {
    const fx = await fixture(async (input, callbacks) => {
      expect(input.mode).toBe('text-only');
      expect(input.tools).toEqual([]);
      expect(input.budget.maxVisibleRounds).toBe(50);
      expect(input.maxOutputTokens).toBeUndefined();
      callbacks.onVisibleRound('ordinary-visible');
      return { text: 'ordinary text', usage: { totalTokens: 9 } };
    }, 100);
    const { externalMode: _mode, maxRounds: _rounds, ...ordinary } = fx.input;
    const result = await fx.host.ports.runNativeTurn({ ...ordinary, tools: [] }, async () => ({
      output: 'unused',
    }));
    expect(result.status).toBe('completed');
    expect(attemptRows(fx.projectPath)).toHaveLength(1);
  });
  it('routes synchronous plain-text one-shot through the CLI without forcing JSON assistant content', async () => {
    const fx = await fixture(async (input, callbacks) => {
      expect(input.mode).toBe('text-only');
      expect(input.generation).toEqual({ responseMode: 'json' });
      expect(input.maxRounds).toBe(1);
      callbacks.onVisibleRound('one-shot-visible');
      return { text: 'plain precheck answer', usage: { totalTokens: 5 } };
    });
    const result = await fx.host.ports.runNativeOneShot({
      projectPath: fx.projectPath,
      source: 'research-precheck',
      invocationKey: 'precheck:1',
      attempt: 1,
      modelRef: fx.input.modelRef,
      userContent: 'judge this request',
      generation: { responseMode: 'json' },
    });
    expect(result.content).toBe('plain precheck answer');
    expect(result.nativeEntryId).toMatch(/^[0-9]+$/);
    expect(result.usage?.totalTokens).toBe(5);
    expect(attemptRows(fx.projectPath)).toHaveLength(1);
  });
  it('rejects an explicit content schema or required output cap without silently dropping the constraint', async () => {
    const fx = await fixture(async () => ({ text: 'must not execute' }));
    for (const [key, controls] of Object.entries({
      schema: { generation: { outputSchema: { type: 'object' } } },
      cap: { maxOutputTokens: 7 },
    })) {
      await expect(
        fx.host.ports.runNativeOneShot({
          projectPath: fx.projectPath,
          source: 'controls',
          invocationKey: key,
          attempt: 1,
          modelRef: fx.input.modelRef,
          userContent: 'controlled content',
          ...controls,
        }),
      ).rejects.toThrow(/unsupported/);
    }
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
    expect(attemptRows(fx.projectPath)).toEqual([]);
  });

  it('preserves an explicit supported output schema in actual native original-request witnesses without admitting an HTTP schema', async () => {
    const outputSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const fx = await fixture(async (input, callbacks) => {
      expect(input.generation?.outputSchema).toEqual(outputSchema);
      callbacks.onVisibleRound('schema-output');
      return { text: '{"answer":"qualified"}', usage: { totalTokens: 5 } };
    }, 1000000);
    fx.adapter.capabilities.structuredOutput = true;
    await fx.host.ports.runNativeOneShot({
      projectPath: fx.projectPath,
      source: 'schema-native',
      invocationKey: 'schema-source',
      attempt: 1,
      modelRef: fx.input.modelRef,
      runPlan: { planId: 'fixture-plan' },
      userContent: 'make structured content',
      generation: { outputSchema },
    });
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const row = db
        .prepare('SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings')
        .get() as { conversation_id: string; request_id: string; binding_json: string };
      const binding = JSON.parse(row.binding_json);
      const controls = JSON.parse(binding.authority.revisions['closure.turn-controls']);
      const input = {
        conversationId: row.conversation_id,
        originalRequestId: row.request_id,
        bindingJson: row.binding_json,
        current: {
          ...binding.authority,
          scope: 'conversation' as const,
          scopeId: row.conversation_id,
          basisEpoch: 1,
        },
        actor: binding.authority.actor,
        projectPath: fx.projectPath,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        maxOutputTokens: undefined,
        planId: undefined,
        holds: attemptRows(fx.projectPath),
      };
      expect(readNativeOriginalRequestWitness(input).generation?.outputSchema).toEqual(
        outputSchema,
      );
      delete controls.cliBudget;
      controls.validatedBound = {
        version: 1,
        contextWindow: 200_000,
        maxOutputTokens: controls.outputCapTokens,
        provenance: 'ordinary-responder:negative-schema-fixture',
      };
      binding.authority.revisions['closure.turn-controls'] = JSON.stringify(controls);
      expect(() =>
        readNativeOriginalRequestWitness({ ...input, bindingJson: JSON.stringify(binding) }),
      ).toThrow('native-one-shot-original-generation-unsupported');
    } finally {
      db.close();
    }
  });

  it('routes a normal native card through a finite qualified CLI invocation', async () => {
    const fx = await fixture(async (input, callbacks) => {
      expect(input.mode).toBe('text-only');
      expect(input.budget.maxVisibleRounds).toBe(30);
      callbacks.onVisibleRound('card-visible');
      return { text: 'card result', usage: { totalTokens: 3 } };
    });
    const result = await fx.host.ports.runNativeCard(
      {
        projectPath: fx.projectPath,
        cardId: 'card-fixture',
        commandId: 'command-1',
        inputRevision: 1,
        budgetLineage: 'fixture-lineage',
        modelRef: fx.input.modelRef,
        content: 'review this note',
        permissionMode: 'readonly',
        tools: [],
        abort: new AbortController().signal,
      },
      async () => ({ output: 'unused' }),
    );
    expect(result).toMatchObject({ status: 'completed', content: 'card result' });
    expect(attemptRows(fx.projectPath)).toHaveLength(1);
  });
  it('rejects unsupported declared thinking controls and prevents a forged CLI mode on an HTTP model', async () => {
    const fx = await fixture(async () => ({ text: 'must not dispatch' }), 100);
    for (const [key, controls] of Object.entries({
      thinking: { thinkingLevel: 'high' as const },
    })) {
      const result = await fx.host.ports.runNativeTurn(
        { ...fx.input, requestId: `controls:${key}`, ...controls },
        async () => ({ output: 'unused' }),
      );
      expect(result.status).toBe('error');
      expect(result.status === 'error' && result.error).toMatch(/unsupported|unqualified/);
    }
    fx.resolvedModel.protocol = 'openai-compatible';
    expect(
      await fx.host.ports.runNativeTurn(
        { ...fx.input, requestId: 'forged-cli-mode' },
        async () => ({ output: 'unused' }),
      ),
    ).toMatchObject({ status: 'error', error: 'cli-native-model-mismatch' });
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
    expect(attemptRows(fx.projectPath)).toEqual([]);
  });
  it('keeps streamed partial text and counters when the caller cancels during generation', async () => {
    const controller = new AbortController();
    const fx = await fixture(async (input, callbacks) => {
      callbacks.onDelta('text', 'partially generated draft');
      callbacks.onUsage({ completionTokens: 3 }, 'partial-usage');
      callbacks.onModelIdentity?.(
        { requestedModelId: input.modelId, reportedModelId: 'reported-partial-model' },
        'partial-model',
      );
      queueMicrotask(() => controller.abort(new DOMException('author stopped', 'AbortError')));
      return new Promise((_resolve, reject) => {
        input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
      });
    }, 100);
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, abort: controller.signal },
      async () => ({ output: 'unused' }),
    );
    expect(result.status).not.toBe('completed');
    expect(JSON.parse(attemptRows(fx.projectPath)[0].usage_json!)).toEqual({ output: 3 });
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const entries = db.prepare('SELECT record FROM entries').all() as { record: string }[];
      expect(entries.some((entry) => entry.record.includes('partially generated draft'))).toBe(
        true,
      );
      expect(entries.some((entry) => entry.record.includes('reported-partial-model'))).toBe(true);
    } finally {
      db.close();
    }
  });
  it('retains a reported partial final total and its unknown remainder after a provider segment was unobserved', async () => {
    const fx = await fixture(
      async () => ({
        text: 'partial provider accounting',
        usage: { totalTokens: 10 },
        usageComplete: false,
      }),
      100,
    );
    expect(
      await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' })),
    ).toMatchObject({ status: 'completed' });
    const row = attemptRows(fx.projectPath)[0];
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 10 });
    const hold = JSON.parse(row.outcome_json!).runBudget;
    expect(hold.observedTokens).toBe(10);
    expect(hold.settledTokens).toBeUndefined();
  });
  it('delivers actual text after the observed deadline while usage stays unknown', async () => {
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    const fx = await fixture(
      async (input, callbacks) => {
        clock = vi.spyOn(Date, 'now').mockReturnValue(input.budget.deadlineMs + 1);
        callbacks.onDelta('text', 'after elapsed allocation');
        return { text: 'after elapsed allocation' };
      },
      100,
      true,
    );
    try {
      const result = await fx.host.ports.runNativeTurn(fx.input, async () => ({
        output: 'unused',
      }));
      expect(result).toMatchObject({ status: 'completed' });
      const row = attemptRows(fx.projectPath)[0];
      expect(row.usage_json).toBeNull();
      expect(JSON.parse(row.outcome_json!).runBudget.settledTokens).toBeUndefined();
      expect(fx.events).toContainEqual(
        expect.objectContaining({ kind: 'assistant', text: 'after elapsed allocation' }),
      );
    } finally {
      clock?.mockRestore();
    }
  });

  it('continues beyond observed rounds and isolates the next author turn', async () => {
    const fx = await fixture(async (input, callbacks) => {
      if (input.requestId.endsWith('author-2'))
        return { text: 'new author turn', usage: { totalTokens: 2 } };
      callbacks.onVisibleRound('visible-1');
      callbacks.onVisibleRound('visible-1');
      callbacks.onVisibleRound('visible-2');
      expect(input.signal.aborted).toBe(false);
      return { text: 'after visible allocation' };
    }, 100);
    const first = await fx.host.ports.runNativeTurn(
      { ...fx.input, externalMode: 'text-only', tools: [], maxRounds: 1 },
      async () => ({ output: 'unused' }),
    );
    expect(first.status).toBe('completed');
    expect(attemptRows(fx.projectPath)[0].usage_json).toBeNull();
    const second = await fx.host.ports.runNativeTurn(
      { ...fx.input, requestId: 'turn:cli-session:author-2', externalMode: 'text-only', tools: [] },
      async () => ({ output: 'unused' }),
    );
    expect(second).toMatchObject({ status: 'completed' });
  });
  it('reconstructs the committed tool error and metadata on the next invocation without HTTP projection loss', async () => {
    let invocations = 0;
    const fx = await fixture(async (input, callbacks) => {
      if (++invocations === 2) {
        const tool = input.messages.find((message) => message.role === 'tool');
        expect(tool).toMatchObject({
          role: 'tool',
          toolCallId: 'history-tool',
          content: 'actual error',
          isError: true,
          metadata: { reason: 'fixture-denied' },
        });
        expect(tool?.parts).toBeUndefined();
        return { text: 'next' };
      }
      await callbacks.onAssistant({
        id: 'history-batch',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [{ id: 'history-tool', name: 'read_note', arguments: {} }],
      });
      return { text: 'first' };
    });
    const first = await fx.host.ports.runNativeTurn(fx.input, async () => ({
      output: 'actual error',
      isError: true,
      metadata: { reason: 'fixture-denied' },
    }));
    expect(first.status).toBe('completed');
    const second = await fx.host.ports.runNativeTurn(
      { ...fx.input, requestId: 'history-author-2' },
      async () => ({ output: 'unused' }),
    );
    expect(second).toMatchObject({ status: 'completed' });
  });
  it('admits the ordinary run plan and settles observed usage beyond the reservation and soft limit in full', async () => {
    const fx = await fixture(async (input) => {
      expect(input.budget).toMatchObject({
        mode: 'cli-observed',
        softTokenLimit: 100,
        reservationTokens: 12,
        maxVisibleRounds: 5,
      });
      expect(input.budget.deadlineMs).toBeGreaterThan(Date.now());
      return { text: 'already incurred response', usage: { totalTokens: 140 } };
    }, 100);
    const outcome = await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' }));
    expect(outcome.status, JSON.stringify(outcome)).toBe('completed');
    const row = attemptRows(fx.projectPath)[0];
    expect(row.status).toBe('settled');
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 140 });
    expect(JSON.parse(row.outcome_json!).runBudget).toMatchObject({
      settledTokens: 140,
      reservedTokens: 12,
      bound: { source: 'cli-observed' },
      softLimitExceeded: { actualTokens: 140, limitTokens: 100 },
    });
    expect(JSON.parse(row.outcome_json!).runBudget.violation).toBeUndefined();
  });
  it('continues a qualified tool boundary after the reported soft threshold and retains real counters', async () => {
    const fx = await fixture(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 120 }, 'actual-response');
      await callbacks.onAssistant({
        id: 'blocked',
        text: '',
        boundary: 'tool-boundary',
        toolCalls: [{ id: 'blocked-call', name: 'read_note', arguments: {} }],
      });
      return { text: 'completed after actual tool reply' };
    }, 100);
    const execute = vi.fn(async () => ({ output: 'qualified read result' }));
    const outcome = await fx.host.ports.runNativeTurn(fx.input, execute);
    expect(outcome.status).toBe('completed');
    expect(execute).toHaveBeenCalledOnce();
    const row = attemptRows(fx.projectPath)[0];
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 120 });
    const hold = JSON.parse(row.outcome_json!).runBudget;
    expect(hold.observedTokens).toBe(120);
    expect(hold.settledTokens).toBeUndefined();
    expect(hold.violation).toBeUndefined();
  });
  it('settles a complete terminal total after an earlier nonterminal overrun', async () => {
    const fx = await fixture(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 120 }, 'nonterminal-threshold');
      return {
        text: 'late returned response must stay interrupted',
        usage: { totalTokens: 140 },
        usageComplete: true,
      };
    }, 100);
    const effect = vi.fn(async () => ({ output: 'must not run' }));
    const result = await fx.host.ports.runNativeTurn(fx.input, effect);
    expect(result.status).toBe('completed');
    expect(effect).not.toHaveBeenCalled();
    expect(fx.physicalInputs).toHaveLength(1);
    const row = attemptRows(fx.projectPath)[0];
    expect(row.status).toBe('settled');
    expect(JSON.parse(row.usage_json!)).toEqual({ totalTokens: 140 });
    expect(JSON.parse(row.outcome_json!).runBudget).toMatchObject({
      reservedTokens: 12,
      observedTokens: 140,
    });
    expect(JSON.parse(row.outcome_json!).runBudget.settledTokens).toBe(140);
    expect(JSON.parse(row.outcome_json!).cliUsageComplete).toBe(true);
  });
  it('de-duplicates cumulative usage and keeps unreported counters absent after a provider crash', async () => {
    const fx = await fixture(async (_input, callbacks) => {
      callbacks.onUsage({ completionTokens: 8, cacheWriteTokens: 3, totalTokens: 8 }, 'response-1');
      callbacks.onUsage({ completionTokens: 8, cacheWriteTokens: 3, totalTokens: 8 }, 'response-1');
      throw new Error('fixture-provider-crash');
    }, 100);
    await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' }));
    const row = attemptRows(fx.projectPath)[0];
    expect(JSON.parse(row.usage_json!)).toEqual({ output: 8, cacheWrite: 3, totalTokens: 8 });
    expect(JSON.parse(row.outcome_json!).runBudget).toMatchObject({
      observedTokens: 8,
      reservedTokens: 12,
    });
    expect(JSON.parse(row.outcome_json!).runBudget.settledTokens).toBeUndefined();
  });
  it('runs an exact live child on the original domain while the parent invocation is still held', async () => {
    let childOutcome: unknown;
    let parentRequestId = '';
    const fx = await fixture(async (input, callbacks) => {
      if (input.nativeReference.originalRequestId === 'child-request') {
        expect(input.mode).toBe('text-only');
        expect(input.tools).toEqual([]);
        return { text: 'child answer', usage: { totalTokens: 5 } };
      }
      expect(input.nativeReference.originalRequestId).toBe(parentRequestId);
      const replies = await callbacks.onAssistant({
        id: 'parent-batch',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [{ id: 'parent-call', name: 'read_note', arguments: {} }],
      });
      expect(replies[0].output).toBe('child answer');
      return { text: 'parent answer', usage: { totalTokens: 10 } };
    }, 100);
    parentRequestId = fx.input.requestId;
    const outcome = await fx.host.ports.runNativeTurn(fx.input, async (call) => {
      const child = await fx.host.ports.runNativeChild(
        {
          projectPath: fx.projectPath,
          parentSessionId: fx.input.sessionId,
          childSessionId: 'cli-child',
          requestId: 'child-request',
          taskPrompt: 'child work',
          modelRef: fx.input.modelRef,
          role: 'fixture-reader',
          systemPrompt: '',
          permissionMode: 'readonly',
          tools: [],
          maxRounds: 1,
          abort: call.abort!,
          origin: {
            sessionId: fx.input.sessionId,
            originalRequestId: fx.input.requestId,
            requireNativeParent: true,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: call.sourceMessageId!,
              callId: call.callId,
              callIndex: call.callIndex!,
              toolName: call.toolName,
            },
          },
        },
        async () => ({ output: 'unused' }),
      );
      childOutcome = child;
      if (child.status !== 'completed') throw new Error(JSON.stringify(child));
      return { output: child.content };
    });
    expect(outcome, JSON.stringify(fx.events)).toMatchObject({ status: 'completed' });
    expect(childOutcome).toMatchObject({ status: 'completed' });
    const parent = fx.physicalInputs.find(
      (input) => input.nativeReference.originalRequestId === parentRequestId,
    )!;
    const child = fx.physicalInputs.find(
      (input) => input.nativeReference.originalRequestId === 'child-request',
    )!;
    expectPhysicalInvocation(fx.projectPath, parent, parentRequestId);
    expectPhysicalInvocation(fx.projectPath, child, 'child-request');
    expect(child.sessionId).not.toBe(parent.sessionId);
    for (const identity of ['conversationId', 'taskId', 'attemptId'] as const)
      expect(child.nativeReference[identity]).not.toBe(parent.nativeReference[identity]);
    const rows = attemptRows(fx.projectPath);
    expect(rows).toHaveLength(2);
    const holds = rows.map((row) => JSON.parse(row.outcome_json!).runBudget);
    expect(holds[0].budgetRef).toBe(holds[1].budgetRef);
    expect(holds.map((hold) => hold.settledTokens).sort((a, b) => a - b)).toEqual([5, 10]);
  });
  it('keeps native call arguments immutable when a legitimate executor normalizes its own nested input', async () => {
    const requested = { nested: { b: 2, a: 1 }, optionalCount: '3', optionalNote: null };
    const fx = await fixture(async (_input, callbacks) => {
      const replies = await callbacks.onAssistant({
        id: 'normalization-batch',
        boundary: 'assistant-round',
        text: '',
        toolCalls: [{ id: 'normalization-call', name: 'read_note', arguments: requested }],
      });
      expect(replies).toEqual([
        { id: 'normalization-call', output: 'semantic guard reached', isError: false },
      ]);
      expect(requested).toEqual({ nested: { b: 2, a: 1 }, optionalCount: '3', optionalNote: null });
      return { text: 'normalization succeeded', usage: { totalTokens: 5 } };
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        tools: [
          {
            id: 'read_note',
            description: 'Normalize owned input',
            parametersJson: {
              type: 'object',
              properties: {
                nested: { type: 'object' },
                optionalCount: { type: 'integer' },
                optionalNote: { type: 'string' },
              },
              required: ['nested'],
            },
          },
        ],
      },
      async (call) => {
        expect(call.args).toEqual({ nested: { b: 2, a: 1 }, optionalCount: 3 });
        const nested = (call.args as { nested: Record<string, unknown> }).nested;
        delete nested.b;
        nested.a = 9;
        return { output: 'semantic guard reached' };
      },
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const row = db
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record, '$.kind')='pi.assistant' ORDER BY id LIMIT 1",
        )
        .get() as { record: string };
      expect(
        JSON.parse(row.record).model[0].content.find(
          (part: { type: string }) => part.type === 'toolCall',
        ).arguments,
      ).toEqual({ nested: { b: 2, a: 1 }, optionalCount: '3' });
    } finally {
      db.close();
    }
  });

  it('returns committed schema errors in batch order and lets the model repair without executing invalid arguments', async () => {
    const executed: PiNativeToolCall[] = [];
    const fx = await fixture(async (_input, callbacks) => {
      const replies = await callbacks.onAssistant({
        id: 'mixed-schema-batch',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [
          { id: 'invalid-read', name: 'read_file', arguments: { path: 'project.yaml' } },
          { id: 'valid-note', name: 'read_note', arguments: {} },
        ],
      });
      expect(replies.map((reply) => reply.id)).toEqual(['invalid-read', 'valid-note']);
      expect(replies[0]).toMatchObject({
        isError: true,
        output: expect.stringContaining('Validation failed'),
      });
      expect(replies[0].output).toContain('filePath');
      expect(replies[1]).toMatchObject({
        isError: false,
        output: 'valid note',
        metadata: { source: 'fixture-note' },
      });
      expect(executed.map((call) => call.callId)).toEqual(['valid-note']);
      const db = new Database(
        join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        const committed = (
          db.prepare('SELECT id, record FROM entries ORDER BY id').all() as {
            id: number;
            record: string;
          }[]
        ).flatMap((row) =>
          (JSON.parse(row.record).model ?? []).map((message: Record<string, unknown>) => ({
            entryId: row.id,
            message,
          })),
        );
        const invalid = committed.find(
          (row) => row.message.role === 'toolResult' && row.message.toolCallId === 'invalid-read',
        );
        expect(invalid?.entryId).toBeGreaterThan(0);
        expect(invalid?.message).toMatchObject({ toolName: 'read_file', isError: true });
        expect(
          fx.events.find((event) => event.kind === 'tool' && event.callId === 'invalid-read'),
        ).toMatchObject({ nativeEntryId: String(invalid!.entryId), isError: true });
      } finally {
        db.close();
      }
      const repaired = await callbacks.onAssistant({
        id: 'repaired-schema-batch',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [
          { id: 'repaired-read', name: 'read_file', arguments: { filePath: 'project.yaml' } },
        ],
      });
      expect(repaired).toEqual([
        { id: 'repaired-read', output: 'project fixture', isError: false },
      ]);
      return { text: 'repaired answer', usage: { totalTokens: 12 } };
    });
    const outcome = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        permissionMode: 'readonly',
        tools: [
          {
            id: 'read_file',
            description: 'Read fixture file',
            parametersJson: {
              type: 'object',
              properties: { filePath: { type: 'string' } },
              required: ['filePath'],
              additionalProperties: false,
            },
          },
          ...fx.input.tools,
        ],
      },
      async (call) => {
        executed.push(call);
        return call.toolName === 'read_note'
          ? { output: 'valid note', metadata: { source: 'fixture-note' } }
          : { output: 'project fixture' };
      },
    );
    expect(outcome).toMatchObject({ status: 'completed' });
    expect(executed.map((call) => call.callId)).toEqual(['valid-note', 'repaired-read']);
    expect(executed[1].args).toEqual({ filePath: 'project.yaml' });
    expect(attemptRows(fx.projectPath)).toHaveLength(1);
  });
  it('commits the real tool occurrence, result and final entry using one external invocation attempt', async () => {
    let externalInput: CliTurnInput | undefined;
    const fx = await fixture(async (input, callbacks) => {
      externalInput = input;
      const replies = await callbacks.onAssistant({
        id: 'provider-assistant-1',
        text: 'reading',
        boundary: 'assistant-round',
        toolCalls: [{ id: 'provider-call-1', name: 'read_note', arguments: { note: 'one' } }],
      });
      expect(replies).toEqual([
        {
          id: 'provider-call-1',
          output: 'real result',
          isError: false,
          metadata: { source: 'note-1' },
        },
      ]);
      return { text: 'answer', usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 } };
    });
    const calls: PiNativeToolCall[] = [];
    const outcome = await fx.host.ports.runNativeTurn(fx.input, async (call) => {
      calls.push(call);
      return { output: 'real result', metadata: { source: 'note-1' } };
    });
    expect(outcome.status).toBe('completed');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolName: 'read_note', callIndex: 0, args: { note: 'one' } });
    expect(calls[0].sourceMessageId).toMatch(/^pi@\d+$/);
    expect(externalInput?.nativeReference).toMatchObject({ originalRequestId: fx.input.requestId });
    expect(externalInput?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: fx.input.userContent,
    });
    const rows = attemptRows(fx.projectPath);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('settled');
    expect(JSON.parse(rows[0].usage_json!)).toEqual({ input: 8, output: 3, totalTokens: 11 });
    expect(fx.events.filter((event) => event.kind === 'assistant').at(-1)).toMatchObject({
      text: 'answer',
      usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 },
    });
    expect(fx.events.find((event) => event.kind === 'tool')).toMatchObject({
      callId: 'provider-call-1',
      output: 'real result',
      isError: false,
    });
    if (outcome.status === 'completed') expect(outcome.answerEntryId).toMatch(/^\d+$/);
  });
  it('text-only grants remain truly empty and missing usage remains unknown', async () => {
    const fx = await fixture(async (input, callbacks) => {
      expect(input.mode).toBe('text-only');
      expect(input.tools).toEqual([]);
      callbacks.onDelta('text', 'plain');
      return { text: 'plain' };
    });
    const execute = vi.fn(async () => ({ output: 'must not execute' }));
    const outcome = await fx.host.ports.runNativeTurn(
      { ...fx.input, externalMode: 'text-only', tools: [] },
      execute,
    );
    expect(outcome.status).toBe('completed');
    expect(execute).not.toHaveBeenCalled();
    expect(attemptRows(fx.projectPath)[0].usage_json).toBeNull();
    const answer = fx.events.filter((event) => event.kind === 'assistant').at(-1);
    expect(answer).toMatchObject({ text: 'plain' });
    expect(answer && 'usage' in answer).toBe(false);
  });
  it('releases a qualified tool reply and completes after one observed round', async () => {
    let replyReleased = false;
    const fx = await fixture(async (_input, callbacks) => {
      await callbacks.onAssistant({
        id: 'one',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [{ id: 'call', name: 'read_note', arguments: {} }],
      });
      replyReleased = true;
      return { text: 'must not run' };
    });
    const execute = vi.fn(async () => ({ output: 'bounded result' }));
    const outcome = await fx.host.ports.runNativeTurn({ ...fx.input, maxRounds: 1 }, execute);
    expect(outcome.status).toBe('completed');
    expect(replyReleased).toBe(true);
    expect(execute, JSON.stringify(outcome)).toHaveBeenCalledTimes(1);
    expect(attemptRows(fx.projectPath).filter((row) => row.status !== 'denied')).toHaveLength(1);
  });
  it('releases the complete original multi-call batch beyond the observed last round', async () => {
    let released = false;
    const fx = await fixture(async (_input, callbacks) => {
      await callbacks.onAssistant({
        id: 'last-complete-batch',
        boundary: 'assistant-round',
        text: '',
        toolCalls: [
          { id: 'last-a', name: 'read_note', arguments: {} },
          { id: 'last-b', name: 'read_note', arguments: {} },
        ],
      });
      released = true;
      return { text: 'forbidden successor' };
    });
    const effect = vi.fn(async (call: PiNativeToolCall) => {
      return { output: `committed ${call.callId}` };
    });
    const result = await fx.host.ports.runNativeTurn({ ...fx.input, maxRounds: 1 }, effect);
    expect(result.status).toBe('completed');
    expect(effect).toHaveBeenCalledTimes(2);
    expect(released).toBe(true);
    expect(effect.mock.calls.map(([call]) => call.callId).sort()).toEqual(['last-a', 'last-b']);
    expect(fx.physicalInputs).toHaveLength(1);
    expect(attemptRows(fx.projectPath).filter((row) => row.status !== 'denied')).toHaveLength(1);
  });
  it('proves first effects of later native generations against one original CLI attempt', async () => {
    const sources: Array<{ call: PiNativeToolCall; fact: NativeToolSourceFact }> = [];
    const fx = await fixture(async (_input, callbacks) => {
      for (const batch of ['current-first', 'current-later']) {
        const replies = await callbacks.onAssistant({
          id: batch,
          boundary: 'assistant-round',
          text: '',
          toolCalls: [{ id: 'same-wire-id', name: 'read_note', arguments: {} }],
        });
        expect(replies).toEqual([{ id: 'same-wire-id', output: batch, isError: false }]);
      }
      return { text: 'two genuine generations', usage: { totalTokens: 9 } };
    }, 1000);
    const bind = fx.gateway.bindExternalTurn!;
    fx.gateway.bindExternalTurn = (conversationId, owner) => {
      const consent = owner.assertToolConsent.bind(owner);
      owner.assertToolConsent = async (call, spec, fact) => {
        expect(fact).toBeDefined();
        await consent(call, spec, fact);
        sources.push({
          call: { ...call, args: structuredClone(call.args) },
          fact: structuredClone(fact!),
        });
      };
      return bind(conversationId, owner);
    };
    try {
      let effectCount = 0;
      const effects = vi.fn(async () => ({
        output: ++effectCount === 1 ? 'current-first' : 'current-later',
      }));
      const result = await fx.host.ports.runNativeTurn(fx.input, effects);
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      expect(effects).toHaveBeenCalledTimes(2);
      expect(sources).toHaveLength(2);
      expect(sources[0].fact.generationTaskId).not.toBe(sources[1].fact.generationTaskId);
      expect(sources[0].call.sourceMessageId).not.toBe(sources[1].call.sourceMessageId);
      expect(fx.physicalInputs).toHaveLength(1);
      expect(attemptRows(fx.projectPath)).toHaveLength(1);
      expect(fx.physicalInputs[0].nativeReference.taskId).toBe(sources[0].fact.generationTaskId);
      const db = new Database(
        join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        for (const { call, fact } of sources) {
          const task = JSON.parse(
            (
              db.prepare('SELECT record FROM tasks WHERE id=?').get(Number(fact.toolTaskId)) as {
                record: string;
              }
            ).record,
          );
          const entry = JSON.parse(
            (
              db
                .prepare('SELECT record FROM entries WHERE id=?')
                .get(Number(fact.assistantEntryId)) as { record: string }
            ).record,
          );
          expect(String(task.owner)).toBe(fact.generationTaskId);
          expect(task.input.assistant).toBe(entry.id);
          expect(call.sourceMessageId).toBe(`pi@${entry.id}`);
          expect(entry.byTaskId).toBe(task.owner);
        }
      } finally {
        db.close();
      }
    } finally {
      fx.gateway.bindExternalTurn = bind;
    }
  });

  it.each(['cli', 'http'] as const)(
    'refuses a nonexistent foreign FIRST %s source before any effect or reply',
    async (kind) => {
      let released = false,
        owner: NativeExternalTurn | undefined;
      const observations: FailureObservation[] = [];
      let restoreObserver: (() => void) | undefined;
      const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
        await call.native.preparation?.assertCurrent();
        return {
          model: 'http-model',
          text: 'actual HTTP first batch',
          toolCalls: [{ id: 'foreign-first', name: 'read_note', arguments: '{}' }],
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      });
      const fx = await fixture(
        async (_input, callbacks) => {
          callbacks.onUsage({ totalTokens: 3 }, 'before-first-source');
          if (kind === 'http')
            throw new ProtocolHttpError('controlled unavailable', 503, 'fixture');
          await callbacks.onAssistant({
            id: 'first-source-batch',
            boundary: 'assistant-round',
            text: '',
            toolCalls: [{ id: 'foreign-first', name: 'read_note', arguments: {} }],
          });
          released = true;
          return { text: 'forbidden' };
        },
        1000,
        false,
        false,
        http,
      );
      fx.selectedModels.set('http-key', {
        protocol: 'openai-compatible',
        keyId: 'http-key',
        modelId: 'http-model',
      } as ResolvedModel);
      fx.gateway.setModelHardLimits('http-key', 'http-model', {
        version: 1,
        contextWindow: 20,
        maxOutputTokens: 30,
        provenance: 'first-source-http-control',
      });
      const bind = fx.gateway.bindExternalTurn!;
      fx.gateway.bindExternalTurn = (conversationId, actual) => {
        owner = actual;
        const consent = actual.assertToolConsent.bind(actual);
        restoreObserver = observeOwnerFailure(actual, observations);
        actual.assertToolConsent = async (call, spec, fact) => {
          try {
            await consent({ ...call, sourceMessageId: 'pi@999999999' }, spec, fact);
          } catch (error) {
            observations.push({ point: 'proof-rejected', failure: actual.failureOutcome() });
            throw error;
          }
        };
        return bind(conversationId, actual);
      };
      const effects = vi.fn(async () => ({ output: 'forbidden' }));
      try {
        const result = await fx.host.ports.runNativeTurn(
          {
            ...fx.input,
            ...(kind === 'http'
              ? { fallbacks: [{ ref: { keyId: 'http-key', modelId: 'http-model' } }] }
              : {}),
          },
          effects,
        );
        expect(JSON.stringify(result), JSON.stringify({ result, observations })).toContain(
          'cli-native-tool-source-locator-mismatch',
        );
        expect(owner!.failureOutcome()).toEqual({
          kind: 'error',
          message: 'cli-native-tool-source-locator-mismatch',
        });
        expect(effects).not.toHaveBeenCalled();
        expect(released).toBe(false);
        expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
        expect(http).toHaveBeenCalledTimes(kind === 'http' ? 1 : 0);
        const rows = attemptRows(fx.projectPath);
        expect(rows).toHaveLength(kind === 'http' ? 2 : 1);
        expect(JSON.parse(rows[0].usage_json!)).toMatchObject({ totalTokens: 3 });
        expect(JSON.parse(rows[0].outcome_json!).runBudget.settledTokens).toBeUndefined();
        expect(JSON.parse(rows[0].outcome_json!).runBudget.reservedTokens).toBeGreaterThan(0);
        if (kind === 'http') {
          expect(rows[1].status).toBe('settled');
          expect(JSON.parse(rows[1].usage_json!)).toMatchObject({ totalTokens: 6 });
        }
        await expect(
          owner!.assertToolConsent(
            {
              callId: 'foreign-first',
              sourceMessageId: 'pi@999999999',
              callIndex: 0,
              toolName: 'read_note',
              args: {},
            },
            fx.input.tools[0],
          ),
        ).rejects.toThrow('not-admitted');
      } finally {
        restoreObserver?.();
        fx.gateway.bindExternalTurn = bind;
      }
    },
  );

  it.each(['cli', 'http'] as const)(
    'refuses a genuine older matching %s occurrence as the FIRST effect of the next batch',
    async (kind) => {
      let prior: { call: PiNativeToolCall; fact: NativeToolSourceFact } | undefined,
        claims = 0,
        releases = 0,
        httpRequests = 0;
      let capturedOwner: NativeExternalTurn | undefined;
      const observations: FailureObservation[] = [];
      let restoreObserver: (() => void) | undefined;
      let oldRows: ReturnType<typeof attemptRows> | undefined;
      const http = vi.fn(async (call: Parameters<GatewayDispatchFn>[0]) => {
        await call.native.preparation?.assertCurrent();
        if (++httpRequests === 2) oldRows = attemptRows(fx.projectPath).slice(0, -1);
        return {
          model: 'http-model',
          text: 'same exact visible batch',
          toolCalls: [{ id: 'reused-call-id', name: 'read_note', arguments: '{}' }],
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      });
      const fx = await fixture(
        async (_input, callbacks) => {
          callbacks.onUsage({ totalTokens: 3 }, 'source-hold');
          if (kind === 'http')
            throw new ProtocolHttpError('controlled unavailable', 503, 'fixture');
          for (const id of ['earlier-real-batch', 'current-real-batch']) {
            await callbacks.onAssistant({
              id,
              boundary: 'assistant-round',
              text: 'same exact visible batch',
              toolCalls: [{ id: 'reused-call-id', name: 'read_note', arguments: {} }],
            });
            ++releases;
          }
          return { text: 'forbidden second reply' };
        },
        1000,
        false,
        false,
        http,
      );
      fx.selectedModels.set('http-key', {
        protocol: 'openai-compatible',
        keyId: 'http-key',
        modelId: 'http-model',
      } as ResolvedModel);
      fx.gateway.setModelHardLimits('http-key', 'http-model', {
        version: 1,
        contextWindow: 20,
        maxOutputTokens: 30,
        provenance: 'older-source-http-control',
      });
      const bind = fx.gateway.bindExternalTurn!;
      fx.gateway.bindExternalTurn = (conversationId, owner) => {
        capturedOwner = owner;
        restoreObserver = observeOwnerFailure(owner, observations);
        const consent = owner.assertToolConsent.bind(owner);
        owner.assertToolConsent = async (call, spec, fact) => {
          ++claims;
          expect(fact).toBeDefined();
          if (!prior) {
            await consent(call, spec, fact);
            prior = { call: { ...call }, fact: { ...fact! } };
            return;
          }
          expect(call.callId).toBe(prior.call.callId);
          expect(call.callIndex).toBe(prior.call.callIndex);
          expect(call.args).toEqual(prior.call.args);
          expect(call.toolName).toBe(prior.call.toolName);
          expect(fact!.generationTaskId).not.toBe(prior.fact.generationTaskId);
          try {
            await consent(
              { ...call, sourceMessageId: prior.call.sourceMessageId },
              spec,
              prior.fact,
            );
          } catch (error) {
            observations.push({ point: 'proof-rejected', failure: owner.failureOutcome() });
            throw error;
          }
        };
        return bind(conversationId, owner);
      };
      const effects = vi.fn(async () => ({ output: 'earlier committed read' }));
      try {
        const result = await fx.host.ports.runNativeTurn(
          {
            ...fx.input,
            ...(kind === 'http'
              ? { fallbacks: [{ ref: { keyId: 'http-key', modelId: 'http-model' } }] }
              : {}),
          },
          effects,
        );
        expect(result, JSON.stringify({ result, observations })).toMatchObject({
          status: 'error',
          error: 'cli-native-tool-source-live-mismatch',
        });
        expect(claims).toBe(2);
        expect(capturedOwner!.failureOutcome()).toEqual({
          kind: 'error',
          message: 'cli-native-tool-source-live-mismatch',
        });
        expect(effects).toHaveBeenCalledTimes(1);
        expect(releases).toBe(kind === 'cli' ? 1 : 0);
        expect(http).toHaveBeenCalledTimes(kind === 'http' ? 2 : 0);
        expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
        const rows = attemptRows(fx.projectPath);
        expect(rows).toHaveLength(kind === 'http' ? 3 : 1);
        if (kind === 'http') expect(rows.slice(0, -1)).toEqual(oldRows);
        else {
          expect(rows[0].status).not.toBe('settled');
          expect(JSON.parse(rows[0].outcome_json!).runBudget.settledTokens).toBeUndefined();
        }
        const db = new Database(
          join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          const tool = JSON.parse(
            (
              db
                .prepare('SELECT record FROM tasks WHERE id=?')
                .get(Number(prior!.fact.toolTaskId)) as { record: string }
            ).record,
          );
          expect(tool.state).toMatchObject({
            status: 'terminal',
            outcome: { status: 'completed' },
          });
          expect(String(tool.owner)).toBe(prior!.fact.generationTaskId);
          const entry = JSON.parse(
            (
              db
                .prepare('SELECT record FROM entries WHERE id=?')
                .get(Number(prior!.fact.assistantEntryId)) as { record: string }
            ).record,
          );
          expect(
            entry.model[0].content.filter((part: { type: string }) => part.type === 'toolCall'),
          ).toEqual([{ type: 'toolCall', id: 'reused-call-id', name: 'read_note', arguments: {} }]);
        } finally {
          db.close();
        }
      } finally {
        restoreObserver?.();
        fx.gateway.bindExternalTurn = bind;
      }
    },
  );

  it.each([
    'foreign-after',
    'duplicate-after',
    'wrong-call-after',
    'wrong-index-after',
    'duplicate-race',
    'source-race',
    'cancel-race',
    'epoch-race',
    'closed-race',
  ] as const)(
    'seals the actual owner on %s without releasing a late effect or reply',
    async (fault) => {
      let owner: NativeExternalTurn | undefined,
        originalConsent: NativeExternalTurn['assertToolConsent'] | undefined;
      let actualFact: NativeToolSourceFact | undefined,
        actualCall: PiNativeToolCall | undefined,
        released = false;
      let control: Promise<unknown> | undefined,
        sourceChecksAfterChange = 0,
        sourceChanged = false;
      const observations: FailureObservation[] = [];
      let restoreObserver: (() => void) | undefined;
      const stop = new AbortController(),
        duplicateErrors: unknown[] = [];
      const fx = await fixture(async (_input, callbacks) => {
        callbacks.onUsage({ totalTokens: 3 }, 'before-source-race');
        await callbacks.onAssistant({
          id: 'race-batch',
          boundary: 'assistant-round',
          text: '',
          toolCalls: [{ id: 'race-call', name: 'read_note', arguments: {} }],
        });
        released = true;
        return { text: 'forbidden' };
      }, 1000);
      const selectedSource = join(fx.projectPath, 'owned-race-source.txt');
      if (fault === 'source-race') {
        writeFileSync(selectedSource, 'owned-source-generation-0');
        fx.adapter.prepareTurn = vi.fn(async () => {
          const snapshot = readFileSync(selectedSource, 'utf8');
          let closed = false;
          const lease: CliPreparedTurn = {
            qualification: capabilities,
            assertCurrent: async (signal) => {
              signal.throwIfAborted();
              if (closed) throw new Error('fixture-source-lease-closed');
              if (sourceChanged) ++sourceChecksAfterChange;
              if (readFileSync(selectedSource, 'utf8') !== snapshot)
                throw new Error('fixture-current-source-changed');
            },
            run: (input, callbacks) => fx.adapter.runTurn(input, callbacks),
            close: async () => {
              closed = true;
            },
          };
          return lease;
        });
      }
      const spec = fx.input.tools[0],
        bind = fx.gateway.bindExternalTurn!;
      fx.gateway.bindExternalTurn = (conversationId, actual) => {
        owner = actual;
        originalConsent = actual.assertToolConsent.bind(actual);
        if (fault === 'source-race') restoreObserver = observeOwnerFailure(actual, observations);
        const validation = (
          actual as unknown as {
            ownerValidation: {
              assertToolSource: NativeExternalOwnerValidation['assertToolSource'];
            };
          }
        ).ownerValidation;
        const verify = validation.assertToolSource;
        let checked = false;
        validation.assertToolSource = async (...args) => {
          await verify(...args); // Always reach the genuine live SQL/authority proof first.
          if (checked || fault.endsWith('-after')) return;
          checked = true;
          if (fault === 'duplicate-race') {
            try {
              await originalConsent!(actualCall!, spec, actualFact);
            } catch (error) {
              duplicateErrors.push(error);
            }
          } else if (fault === 'source-race') {
            writeFileSync(selectedSource, 'owned-source-generation-1');
            sourceChanged = true;
          } else if (fault === 'epoch-race') {
            control = fx.host.ports
              .cancelNativeRun({
                projectPath: fx.projectPath,
                sessionId: fx.input.sessionId,
                reason: 'owned source proof epoch race',
              })
              .then((cancelled) => {
                expect(cancelled.cancelledConversations).toEqual([
                  fx.physicalInputs[0].nativeReference.conversationId,
                ]);
              });
            void control.catch(() => undefined);
            // Cancellation must revoke the real authority before proof resumes,
            // but its drain cannot be awaited from the very tool being drained.
            await vi.waitFor(() => {
              const db = new Database(
                join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
                { readonly: true },
              );
              try {
                expect(
                  db
                    .prepare(
                      "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
                    )
                    .get(fx.physicalInputs[0].nativeReference.conversationId),
                ).toEqual({ cancelled: 1 });
              } finally {
                db.close();
              }
            });
          } else if (fault === 'closed-race') {
            control = actual.close();
            void control.catch(() => undefined);
            expect((actual as unknown as { closed: boolean }).closed).toBe(true);
          } else stop.abort();
        };
        actual.assertToolConsent = async (call, tool, fact) => {
          actualCall = call;
          actualFact = fact;
          try {
            await originalConsent!(call, tool, fact);
          } catch (error) {
            if (fault === 'source-race')
              observations.push({ point: 'proof-rejected', failure: actual.failureOutcome() });
            throw error;
          }
        };
        return bind(conversationId, actual);
      };
      const effects = vi.fn(async () => {
        if (fault === 'foreign-after')
          await expect(
            originalConsent!({ ...actualCall!, sourceMessageId: 'pi@999999999' }, spec, actualFact),
          ).rejects.toThrow('cli-native-tool-occurrence-mismatch:source');
        else if (fault === 'duplicate-after')
          await expect(originalConsent!(actualCall!, spec, actualFact)).rejects.toThrow(
            'cli-native-tool-occurrence-mismatch:duplicate',
          );
        else if (fault === 'wrong-call-after')
          await expect(
            originalConsent!({ ...actualCall!, callId: 'foreign-call' }, spec, actualFact),
          ).rejects.toThrow('cli-native-tool-occurrence-mismatch');
        else if (fault === 'wrong-index-after')
          await expect(
            originalConsent!({ ...actualCall!, callIndex: 999 }, spec, actualFact),
          ).rejects.toThrow('cli-native-tool-occurrence-mismatch');
        return { output: 'only legitimate first effect' };
      });
      try {
        const result = await fx.host.ports.runNativeTurn(
          { ...fx.input, abort: stop.signal },
          effects,
        );
        await control;
        expect(result.status).not.toBe('completed');
        expect(effects).toHaveBeenCalledTimes(fault.endsWith('-after') ? 1 : 0);
        expect(released).toBe(false);
        if (fault === 'cancel-race') expect(result).toEqual({ status: 'aborted' });
        if (fault === 'duplicate-race') {
          expect(duplicateErrors).toHaveLength(1);
          expect(String(duplicateErrors[0])).toContain('occurrence-mismatch:duplicate');
        }
        if (fault === 'source-race') {
          expect(result, JSON.stringify({ result, observations })).toEqual({
            status: 'error',
            error: 'fixture-current-source-changed',
          });
          expect(sourceChecksAfterChange).toBeGreaterThan(0);
          expect(owner!.failureOutcome()).toEqual({
            kind: 'error',
            message: 'fixture-current-source-changed',
          });
          expect(fx.adapter.prepareTurn).toHaveBeenCalledTimes(1);
          expect(readFileSync(selectedSource, 'utf8')).toBe('owned-source-generation-1');
        }
        expect(owner!.signal.aborted).toBe(true);
        expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
        const rows = attemptRows(fx.projectPath);
        expect(rows).toHaveLength(1);
        expect(rows[0].status).not.toBe('settled');
        if (fault === 'source-race') expect(rows[0].status).toBe('unknown');
        expect(JSON.parse(rows[0].usage_json!)).toMatchObject({ totalTokens: 3 });
        expect(JSON.parse(rows[0].outcome_json!).runBudget.reservedTokens).toBeGreaterThan(0);
        expect(JSON.parse(rows[0].outcome_json!).runBudget.settledTokens).toBeUndefined();
        expect(JSON.parse(rows[0].outcome_json!).cliUsageComplete).toBe(false);
      } finally {
        restoreObserver?.();
        fx.gateway.bindExternalTurn = bind;
        await control;
      }
    },
  );

  it('rejects tool delivery in a genuine text-only invocation before a native tool can execute', async () => {
    const fx = await fixture(async (_input, callbacks) => {
      await callbacks.onAssistant({
        id: 'wrong',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [{ id: 'bad', name: 'read_note', arguments: {} }],
      });
      return { text: 'must not succeed' };
    });
    const execute = vi.fn(async () => ({ output: 'must not execute' }));
    const outcome = await fx.host.ports.runNativeTurn(
      { ...fx.input, externalMode: 'text-only', tools: [] },
      execute,
    );
    expect(outcome.status).toBe('error');
    expect(execute).not.toHaveBeenCalled();
  });
  it('returns exact committed passive entries with tool arguments, error, model and usage truth', async () => {
    const fx = await fixture(async () => ({ text: 'unused' }));
    const assistant = await fx.host.ports.recordExternalTurn({
      projectPath: fx.projectPath,
      sessionId: fx.input.sessionId,
      role: 'assistant',
      content: 'history',
      toolCalls: [{ id: 'history-call', name: 'read_note', arguments: '{"note":"history"}' }],
      reasoning: 'public reasoning',
      modelRef: fx.input.modelRef,
      usage: { completionTokens: 4 },
      providerReference: { protocol: 'codex-cli', itemId: 'item-1' },
      media: [{ path: 'inbox/image.png' }],
    });
    const tool = await fx.host.ports.recordExternalTurn({
      projectPath: fx.projectPath,
      sessionId: fx.input.sessionId,
      role: 'tool',
      content: 'denied',
      callId: 'history-call',
      toolName: 'read_note',
      isError: true,
      metadata: { reason: 'author-denied' },
    });
    expect(assistant.nativeEntryId).not.toBe(tool.nativeEntryId);
    const db = new Database(
      join(fx.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const row = db
        .prepare('SELECT record FROM entries WHERE id = ?')
        .get(Number(tool.nativeEntryId)) as { record: string };
      expect(JSON.parse(row.record).model[0]).toMatchObject({
        isError: true,
        toolCallId: 'history-call',
        details: { reason: 'author-denied' },
      });
      const original = db
        .prepare('SELECT record FROM entries WHERE id = ?')
        .get(Number(assistant.nativeEntryId)) as { record: string };
      expect(JSON.parse(original.record).data.externalProjection).toMatchObject({
        usage: { completionTokens: 4 },
        media: [{ path: 'inbox/image.png' }],
      });
    } finally {
      db.close();
    }
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
  });

  it('surfaces internal integrity interrupts as error with original reason instead of user AbortError', async () => {
    let capturedOwner: NativeExternalTurn | undefined;
    const fx = await fixture(async (input, callbacks) => {
      callbacks.onUsage(
        { promptTokens: 84_621, completionTokens: 86, totalTokens: 84_707 },
        'epoch:0:acp:interrupted',
      );
      callbacks.onUsage(
        { promptTokens: 86_785, completionTokens: 76, totalTokens: 86_861 },
        'epoch:1:acp:interrupted',
      );
      expect(input.signal.aborted).toBe(true);
      expect(input.signal.reason).toBeInstanceOf(Error);
      expect((input.signal.reason as Error).name).not.toBe('AbortError');
      expect((input.signal.reason as Error).message).toBe('cli-observed-usage-regressed');
      throw new Error('cli-acp-rebuild-after-native-commit');
    });
    const bind = fx.gateway.bindExternalTurn!;
    fx.gateway.bindExternalTurn = (conversationId, owner) => {
      capturedOwner = owner;
      return bind(conversationId, owner);
    };
    try {
      const result = await fx.host.ports.runNativeTurn(
        { ...fx.input, tools: [], externalMode: 'text-only' },
        async () => ({ output: 'unused' }),
      );
      expect(result).toEqual({ status: 'error', error: 'cli-observed-usage-regressed' });
      expect(capturedOwner?.failureOutcome()).toEqual({
        kind: 'error',
        message: 'cli-observed-usage-regressed',
      });
      const rows = attemptRows(fx.projectPath);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('unknown');
      expect(JSON.parse(rows[0].usage_json!)).toEqual({
        input: 84_621,
        output: 86,
        totalTokens: 84_707,
      });
      expect(JSON.parse(rows[0].outcome_json!).reason).toContain('cli-observed-usage-regressed');
    } finally {
      fx.gateway.bindExternalTurn = bind;
    }
  });

  it('keeps AbortError semantics for genuine caller abort via external signal', async () => {
    let capturedOwner: NativeExternalTurn | undefined;
    const stop = new AbortController();
    let signalReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      signalReady = resolve;
    });
    const fx = await fixture(async (input, callbacks) => {
      callbacks.onUsage({ totalTokens: 50 }, 'before-user-stop');
      signalReady();
      await new Promise<void>((_resolve, reject) => {
        if (input.signal.aborted) {
          reject(input.signal.reason);
          return;
        }
        input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
      });
      return { text: 'must not complete' };
    });
    const bind = fx.gateway.bindExternalTurn!;
    fx.gateway.bindExternalTurn = (conversationId, owner) => {
      capturedOwner = owner;
      return bind(conversationId, owner);
    };
    try {
      const running = fx.host.ports.runNativeTurn(
        { ...fx.input, tools: [], externalMode: 'text-only', abort: stop.signal },
        async () => ({ output: 'unused' }),
      );
      await ready;
      stop.abort(new DOMException('user clicked stop', 'AbortError'));
      const result = await running;
      expect(result).toEqual({ status: 'aborted' });
      expect(capturedOwner?.failureOutcome()).toMatchObject({ kind: 'aborted' });
      expect(capturedOwner?.signal.aborted).toBe(true);
      expect((capturedOwner?.signal.reason as Error | undefined)?.name).toBe('AbortError');
      const rows = attemptRows(fx.projectPath);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('aborted');
      expect(JSON.parse(rows[0].usage_json!)).toEqual({ totalTokens: 50 });
    } finally {
      fx.gateway.bindExternalTurn = bind;
    }
  });
});
