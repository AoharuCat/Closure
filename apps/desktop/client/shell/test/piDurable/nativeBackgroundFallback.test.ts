import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { CliTurnInput, ResolvedModel } from '@closure/shared-contracts';
import { ProtocolHttpError } from '@closure/model-protocols';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { rmBestEffort } from './piDurableFixture';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => {
      throw new Error('fixture must resolve only its declared models');
    },
    handleGenerateText: () => {
      throw new Error('unscripted HTTP transport');
    },
    handleGenerateTextStream: () => {
      throw new Error('unscripted HTTP transport');
    },
  })),
);
const roots: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const registrations: Array<() => void> = [];
const cli = { keyId: 'owned-cli', modelId: 'cli-text' };
const http = { keyId: 'owned-http', modelId: 'http-text' };
const bound = {
  version: 1 as const,
  contextWindow: 20,
  maxOutputTokens: 30,
  provenance: 'finite-owned-http-response',
};

// hermetic 模型配置（10-17 依赖现代化）：readModelConfigFromDisk 默认读真实
// ~/.orison/model——开发机存 safeStorage v10 密钥时 Electron-as-Node 车道无
// safeStorage，decrypt 抛 SecretDecryptionError。重定向到空 temp 模型目录
// （sidecar 全走 getModelDir()，空目录 = 夹具预期「零凭据」态）。
const modelConfigDir = mkdtempSync(join(tmpdir(), 'exact-fallback-modelcfg-'));
_setModelConfigDirForTest(modelConfigDir);
afterAll(() => {
  _setModelConfigDirForTest(null);
  rmBestEffort(modelConfigDir);
});

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (registrations.length) registrations.pop()!();
  while (roots.length) rmBestEffort(roots.pop()!);
});

describe('exact native fallback provider and current hard limit', () => {
  it.each(['dialogue', 'background'] as const)(
    'admits a %s HTTP successor without a preseeded ordinary provider',
    async (lane) => {
      await scenario(lane, 'current');
    },
  );
  it.each(['dialogue', 'background'] as const)(
    'refuses a missing %s HTTP bound before a physical HTTP attempt',
    async (lane) => {
      await scenario(lane, 'missing');
    },
  );
  it.each(['dialogue', 'background'] as const)(
    'refuses a changed %s HTTP bound at its release guard',
    async (lane) => {
      await scenario(lane, 'changed');
    },
  );
  it.each(['wrong-target', 'foreign', 'ambiguous'] as const)(
    'refuses %s completed-result provenance without replaying either target',
    async (corruption) => {
      await scenario('background', 'current', corruption);
    },
  );
});

async function scenario(
  lane: 'dialogue' | 'background',
  mode: 'current' | 'missing' | 'changed',
  corruption?: 'wrong-target' | 'foreign' | 'ambiguous',
) {
  const projectPath = mkdtempSync(join(tmpdir(), 'exact-fallback-provider-'));
  roots.push(projectPath);
  let firstFailed = false;
  let successorResolutions = 0;
  let changed = false;
  let selected: CliTurnInput | undefined;
  registrations.push(
    registerCliProviderAdapter({
      protocol: 'claude-code-cli',
      capabilities: {
        text: true,
        closureTools: false,
        streaming: true,
        structuredOutput: false,
        vision: false,
        toolIsolation: 'verified',
        dynamicTools: 'unverified',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
      },
      discover: async () => ({
        protocol: 'claude-code-cli',
        status: 'ready',
        checkedAt: Date.now(),
        models: [],
      }),
      runTurn: async (input, callbacks) => {
        selected = input;
        callbacks.onUsage(
          { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          'partial-first-target',
        );
        firstFailed = true;
        throw new ProtocolHttpError('controlled CLI server unavailable', 503);
      },
    }),
  );
  const physical = vi.fn(async (call: GatewayDispatchCall) => {
    await call.native.preparation?.assertCurrent();
    expect(call.payload.ref).toEqual(http);
    expect(call.payload.request.maxTokens).toBe(30);
    expect(call.payload.request.lane).toBe(lane);
    expect(call.payload.fallbacks).toBeUndefined();
    return {
      model: http.modelId,
      text: 'qualified successor',
      finishReason: 'stop' as const,
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    };
  });
  const gateway = createGatewayModels({ gatewayDispatch: physical });
  if (mode !== 'missing') gateway.setModelHardLimits(http.keyId, http.modelId, bound);
  const hostOptions: Parameters<typeof openClosureDialogueHost>[0] = {
    projectPath,
    gateway,
    resolveExternalModel: (ref) => {
      if (ref.keyId === cli.keyId && ref.modelId === cli.modelId)
        return {
          ...ref,
          protocol: 'claude-code-cli',
          cliExecutable: 'owned-transport-double',
        } as ResolvedModel;
      if (ref.keyId !== http.keyId || ref.modelId !== http.modelId)
        throw new Error('undeclared target');
      if (firstFailed && mode === 'changed' && ++successorResolutions === 2) {
        changed = true;
        gateway.setModelHardLimits(http.keyId, http.modelId, { ...bound, maxOutputTokens: 29 });
      }
      return {
        ...ref,
        protocol: 'openai-compatible',
        baseUrl: 'https://owned.invalid',
        apiKey: 'synthetic',
      } as ResolvedModel;
    },
    runBudgetPlans: { resolve: (id) => (id === 'original' ? { ceilingTokens: 1000 } : undefined) },
  };
  const host = await openClosureDialogueHost(hostOptions);
  hosts.push(host);
  expect(gateway.models.getModel(http.keyId, http.modelId)).toBeUndefined();
  expect(gateway.models.getModel(`${http.keyId}::bg`, http.modelId)).toBeUndefined();
  const execute = vi.fn(async () => ({ output: 'must not execute' }));
  const oneShot = {
    projectPath,
    source: 'fallback-bound-fixture',
    invocationKey: 'current-action',
    attempt: 1,
    modelRef: cli,
    userContent: 'answer once',
    fallbacks: [{ ref: http }],
    runPlan: { planId: 'original' },
  };
  const result =
    lane === 'background'
      ? await host.ports.runNativeOneShot(oneShot).then(
          (answer) => ({ status: 'completed', ...answer }),
          (error) => ({ status: 'error', error: String(error) }),
        )
      : await host.ports.runNativeTurn(
          {
            projectPath,
            sessionId: 'dialogue-action',
            requestId: 'author-current',
            userContent: 'answer once',
            modelRef: cli,
            tools: [],
            permissionMode: 'readonly',
            maxRounds: 2,
            fallbacks: [{ ref: http }],
            runPlan: { planId: 'original' },
            abort: new AbortController().signal,
            onEvent: () => {},
          },
          execute,
        );
  expect(execute).not.toHaveBeenCalled();
  expect(selected).toMatchObject({
    projectPath,
    keyId: cli.keyId,
    modelId: cli.modelId,
    mode: 'text-only',
  });
  expect(selected!.nativeReference.originalRequestId).toBe(selected!.requestId);
  expect(selected!.budget).toMatchObject({ softTokenLimit: 1000, reservationTokens: 125 });
  expect(selected!.budget.deadlineMs).toBeGreaterThan(Date.now());
  const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const rows = db
      .prepare(
        "SELECT status,usage_json,outcome_json FROM closure_pi_attempts WHERE status != 'denied' ORDER BY rowid",
      )
      .all() as Array<{ status: string; usage_json: string; outcome_json: string }>;
    expect(rows[0].status).toBe('unknown');
    expect(JSON.parse(rows[0].usage_json)).toEqual({ input: 1, output: 1, totalTokens: 2 });
    const original = JSON.parse(rows[0].outcome_json).runBudget;
    expect(original).toMatchObject({ ceilingTokens: 1000, reservedTokens: 125 });
    expect(original.settledTokens).toBeUndefined();
    if (mode === 'current') {
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      if (lane === 'background')
        expect(result).toMatchObject({
          modelRef: http,
          content: 'qualified successor',
          replayed: false,
        });
      expect(physical).toHaveBeenCalledOnce();
      expect(rows.map((row) => row.status)).toEqual(['unknown', 'settled']);
      const successor = JSON.parse(rows[1].outcome_json);
      expect(successor.runBudget).toMatchObject({
        budgetRef: original.budgetRef,
        reservedTokens: 50,
        settledTokens: 3,
      });
      expect(successor.cliInvocation.target).toMatchObject({
        protocol: 'openai-compatible',
        modelRef: http,
        fallbackIndex: 1,
      });
    } else {
      expect(result, JSON.stringify(result)).toMatchObject({
        status: 'error',
        error: expect.stringContaining(mode === 'missing' ? 'bound-unsupported' : 'bound-changed'),
      });
      expect(physical).not.toHaveBeenCalled();
      expect(rows).toHaveLength(1);
      if (mode === 'changed') expect(changed).toBe(true);
    }
    if (lane === 'background')
      expect(gateway.models.getModel(http.keyId, http.modelId)).toBeUndefined();
  } finally {
    db.close();
  }
  if (lane === 'background' && mode === 'current') {
    await host.close();
    const cold = await openClosureDialogueHost(hostOptions);
    hosts.push(cold);
    const replay = await cold.ports.runNativeOneShot(oneShot);
    expect(replay).toMatchObject({
      replayed: true,
      modelRef: http,
      content: 'qualified successor',
    });
    expect(replay.nativeEntryId).toBe((result as { nativeEntryId: string }).nativeEntryId);
    expect(physical).toHaveBeenCalledOnce();
    if (corruption) {
      const raw = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
      try {
        const original = raw
          .prepare("SELECT * FROM closure_pi_attempts WHERE status='settled'")
          .get() as Record<string, string | number | null>;
        if (corruption === 'wrong-target') {
          const outcome = JSON.parse(String(original.outcome_json));
          outcome.cliInvocation.target.modelRef = {
            keyId: 'foreign-key',
            modelId: 'foreign-model',
          };
          raw
            .prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?')
            .run(JSON.stringify(outcome), original.attempt_id);
        } else if (corruption === 'foreign') {
          raw
            .prepare('UPDATE closure_pi_attempts SET actor=? WHERE attempt_id=?')
            .run('foreign-actor', original.attempt_id);
        } else {
          const copy: Record<string, string | number | null> = {
            ...original,
            attempt_id: `${original.attempt_id}-ambiguous`,
          };
          const columns = Object.keys(copy);
          raw
            .prepare(
              `INSERT INTO closure_pi_attempts (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
            )
            .run(...columns.map((key) => copy[key]));
        }
        const before = raw.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all();
        await expect(cold.ports.runNativeOneShot(oneShot)).rejects.toThrow(
          'result-model-provenance-unavailable',
        );
        expect(raw.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all()).toEqual(
          before,
        );
        expect(physical).toHaveBeenCalledOnce();
      } finally {
        raw.close();
      }
    }
  }
}
