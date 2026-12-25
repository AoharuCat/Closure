import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type {
  ModelRef,
  PiNativeOperationRootInput,
  CliTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { ProtocolHttpError } from '@closure/model-protocols';

const selected = vi.hoisted(() => ({
  configuredCap: undefined as number | undefined,
  explicitTemperature: false,
  capturedRounds: undefined as number | undefined,
}));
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
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: ref.keyId === 'http' ? 'openai-compatible' : 'claude-code-cli',
      ...(selected.configuredCap === undefined
        ? {}
        : { configuredMaxOutputTokens: selected.configuredCap }),
      cliExecutable: 'owned-no-process-fixture',
    }),
    handleGenerateText: () => {
      throw new Error('real provider forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('real provider forbidden');
    },
  })),
);

import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { rmBestEffort } from './piDurableFixture';
const roots: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const registrations: Array<() => void> = [];
const httpRef = { keyId: 'http', modelId: 'http-model' };
const cliRef = { keyId: 'cli', modelId: 'cli-model' };
afterEach(async () => {
  setTaskSlotResolver(undefined);
  selected.configuredCap = undefined;
  selected.explicitTemperature = false;
  selected.capturedRounds = undefined;
  while (hosts.length) await hosts.pop()!.close();
  while (registrations.length) registrations.pop()!();
  while (roots.length) rmBestEffort(roots.pop()!);
});
async function fixture() {
  const projectPath = mkdtempSync(join(tmpdir(), 'native-mixed-operation-'));
  roots.push(projectPath);
  setTaskSlotResolver(() => ({ ...httpRef, fallbacks: [cliRef] }));
  const capture = captureNativeOperation(
    {
      projectPath,
      roles: {
        extraction: {
          slot: 'extraction',
          apiDefaults: { maxOutputTokens: 24, generation: { temperature: 0 } },
          ...(selected.configuredCap === undefined
            ? {}
            : { maxOutputTokens: selected.configuredCap }),
          ...(selected.explicitTemperature ? { generation: { temperature: 0 } } : {}),
          ...(selected.capturedRounds === undefined ? {} : { maxRounds: selected.capturedRounds }),
        },
        judge: {
          slot: 'review-judge',
          apiDefaults: { maxOutputTokens: 20, generation: { temperature: 0 } },
        },
      },
      runPlan: { planId: 'owned-plan' },
    },
    () => ({ ceilingTokens: 1000 }),
  );
  const httpCalls: GatewayDispatchCall[] = [];
  const cliCalls: CliTurnInput[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      await currentNativePreparationContext()?.assertCurrent();
      httpCalls.push(call);
      call.native.onUsage!({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
      throw new ProtocolHttpError('controlled no-output HTTP failure', 503, 'fixture');
    },
  });
  gateway.setModelHardLimits('http', 'http-model', {
    version: 1,
    provenance: 'deterministic-no-output-fixture',
    contextWindow: 20,
    maxOutputTokens: 30,
  });
  registrations.push(
    registerCliProviderAdapter({
      protocol: 'claude-code-cli',
      capabilities: {
        text: true,
        closureTools: true,
        streaming: true,
        structuredOutput: false,
        vision: false,
        toolIsolation: 'verified',
        dynamicTools: 'live',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
        thinkingLevels: [],
        outputTokenLimit: false,
      },
      discover: async () => ({
        protocol: 'claude-code-cli',
        status: 'catalog',
        checkedAt: 1,
        models: [],
      }),
      runTurn: async (input, callbacks) => {
        cliCalls.push(input);
        expect(input.generation?.temperature).toBeUndefined();
        expect(input.maxOutputTokens).toBeUndefined();
        expect(input.budget.maxVisibleRounds).toBeGreaterThan(0);
        callbacks.onVisibleRound('one actual visible successor');
        return {
          text: 'owned CLI answer',
          usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
          usageComplete: false,
        };
      },
    }),
  );
  const open = async () => {
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      actor: 'mixed-fixture',
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000 }) },
      resolveExternalModel: (ref) => ({
        ...ref,
        protocol: ref.keyId === 'http' ? 'openai-compatible' : 'claude-code-cli',
        cliExecutable: 'owned-no-process-fixture',
        baseUrl: '',
        apiKey: '',
        capability: 'text',
      }),
      resolveExternalTurnMode: (ref, tools) =>
        ref.keyId === 'http' ? undefined : tools ? 'closure-tools' : 'text-only',
      qualifyExternalTurn: () => undefined,
    });
    hosts.push(host);
    return host;
  };
  const host = await open();
  const input = (extra: Partial<PiNativeOperationRootInput> = {}): PiNativeOperationRootInput => ({
    projectPath,
    source: 'decon',
    invocationKey: 'decon:decon-0123456789ab:material:derived',
    attempt: 1,
    rootCallKey: 'extraction#1',
    role: 'extraction',
    systemPrompt: 'bounded extraction',
    userContent: 'owned material',
    sourceRevisions: { material: 'sha256:owned' },
    capture,
    ...extra,
  });
  const rows = () => {
    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      return db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
        attempt_id: string;
        conversation_id: string;
        task_id: string;
        model_provider: string;
        model_id: string;
        status: string;
        outcome_json: string;
        usage_json: string;
      }[];
    } finally {
      db.close();
    }
  };
  return { projectPath, host, capture, input, open, httpCalls, cliCalls, rows };
}

describe('native mixed one-shot original and output provenance', () => {
  it('retains strict API defaults while a root, member and cold replay use the actual CLI successor', async () => {
    const f = await fixture();
    const root = await f.host.ports.runNativeOperationRoot!(
      f.input({ apiDefaultMaxOutputTokens: 24 }),
    );
    expect(root.content).toBe('owned CLI answer');
    expect(f.httpCalls[0].payload.request.maxTokens).toBe(24);
    expect(f.cliCalls).toHaveLength(1);
    const member = {
      operation: root.operation!,
      role: 'judge',
      source: 'decon-review',
      invocationKey: 'judge-call',
      attempt: 1,
      systemPrompt: 'owned judgement',
      userContent: 'check extraction',
      apiDefaultMaxOutputTokens: 20,
    };
    expect((await f.host.ports.runNativeOperationOneShot!(member)).content).toBe(
      'owned CLI answer',
    );
    expect(f.httpCalls[1].payload.request.maxTokens).toBe(20);
    const before = f.rows();
    expect(before).toHaveLength(4);
    expect(before.map((row) => JSON.parse(row.outcome_json).runBudget.bound.source)).toEqual([
      'validated-hard-model-limits',
      'cli-observed',
      'validated-hard-model-limits',
      'cli-observed',
    ]);
    expect(
      new Set(before.map((row) => JSON.parse(row.outcome_json).runBudget.budgetRef)).size,
    ).toBe(1);
    expect(
      before.every(
        (row) => row.model_id === 'http-model' && row.model_provider.startsWith('http::'),
      ),
    ).toBe(true);
    expect(before.every((row) => row.status === 'unknown')).toBe(true);
    expect(
      before.every((row) => JSON.parse(row.outcome_json).runBudget.settledTokens === undefined),
    ).toBe(true);
    const projection = await f.host.ports.readNativeOperationUsage!({ operation: root.operation! });
    expect(projection).toMatchObject({
      calls: 4,
      totalTokens: 26,
      hasUnknown: true,
      estimated: true,
      heldTokens: 0,
    });
    const db = new Database(join(f.projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const raw = JSON.parse(
        (
          db.prepare('SELECT record FROM entries WHERE id=?').get(Number(root.nativeEntryId)) as {
            record: string;
          }
        ).record,
      );
      expect(raw.model[0]).toMatchObject({ provider: 'cli', model: 'cli-model' });
    } finally {
      db.close();
    }
    const physical = projection.byCallKey.flatMap((group) => group.attempts);
    expect(physical.map((attempt) => attempt.physicalTarget?.modelRef.keyId).sort()).toEqual([
      'cli',
      'cli',
      'http',
      'http',
    ]);
    expect(physical.every((attempt) => attempt.modelRef.keyId === 'http')).toBe(true);
    expect(
      physical
        .filter((attempt) => attempt.physicalTarget?.protocol === 'claude-code-cli')
        .every(
          (attempt) => attempt.usage?.promptTokens === 3 && attempt.usage?.completionTokens === 4,
        ),
    ).toBe(true);
    expect(
      physical
        .filter((attempt) => attempt.physicalTarget?.protocol === 'openai-compatible')
        .every(
          (attempt) =>
            attempt.usage?.promptTokens === 4 &&
            attempt.usage?.completionTokens === 2 &&
            attempt.observedTokens === 6,
        ),
    ).toBe(true);
    await f.host.close();
    const reopened = await f.open();
    expect((await reopened.ports.runNativeOperationOneShot!(member)).replayed).toBe(true);
    expect(f.rows()).toEqual(before);
    expect(f.httpCalls).toHaveLength(2);
    expect(f.cliCalls).toHaveLength(2);
  });
  it.each(['explicit', 'configured'] as const)(
    'keeps a %s output cap binding rather than silently omitting it on CLI fallback',
    async (kind) => {
      if (kind === 'configured') selected.configuredCap = 8;
      const f = await fixture();
      await expect(
        f.host.ports.runNativeOperationRoot!(
          f.input(kind === 'explicit' ? { maxOutputTokens: 8 } : {}),
        ),
      ).rejects.toThrow(/cli-native-output-cap-unsupported|fallback/);
      expect(f.httpCalls).toHaveLength(1);
      expect(f.httpCalls[0].payload.request.maxTokens).toBe(8);
      expect(f.cliCalls).toHaveLength(0);
      expect(f.rows()).toHaveLength(1);
    },
  );
  it('retains an explicit temperature even when it equals the API default', async () => {
    selected.explicitTemperature = true;
    const f = await fixture();
    await expect(f.host.ports.runNativeOperationRoot!(f.input())).rejects.toThrow(
      /cli-native-temperature-unsupported|fallback/,
    );
    expect(f.httpCalls[0].payload.request.temperature).toBe(0);
    expect(f.cliCalls).toHaveLength(0);
    expect(f.rows()).toHaveLength(1);
  });
  it('preserves a captured one-round role bound on CLI fallback without hard-blocking successor admission', async () => {
    selected.capturedRounds = 1;
    const f = await fixture();
    const res = await f.host.ports.runNativeOperationRoot!(f.input());
    expect(res.content).toBe('owned CLI answer');
    expect(f.httpCalls).toHaveLength(1);
    expect(f.cliCalls).toHaveLength(1);
    expect(f.cliCalls[0].budget.maxVisibleRounds).toBe(1);
    expect(f.rows()).toHaveLength(2);
  });
  it('preserves an explicit one-round limit on CLI fallback without hard-blocking successor admission', async () => {
    const f = await fixture();
    const result = await f.host.ports.runNativeTurn(
      {
        projectPath: f.projectPath,
        sessionId: 'ordinary',
        requestId: 'explicit-round',
        modelRef: httpRef,
        fallbacks: [{ ref: cliRef }],
        tools: [],
        permissionMode: 'readonly',
        maxRounds: 1,
        userContent: 'bounded question',
        runPlan: { planId: 'owned-plan' },
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => ({ output: 'forbidden' }),
    );
    expect(result.status).toBe('completed');
    expect(f.httpCalls).toHaveLength(1);
    expect(f.cliCalls).toHaveLength(1);
    expect(f.cliCalls[0].budget.maxVisibleRounds).toBe(1);
    expect(f.rows()).toHaveLength(2);
  });
});
