import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ResolvedModel } from '@closure/shared-contracts';
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('no credentials');
  },
  decrypt: () => {
    throw new Error('no credentials');
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: Record<string, unknown>) => ({ ...ref, protocol: 'openai-compatible' }),
    handleGenerateText: async () => {
      throw new Error('no provider');
    },
    handleGenerateTextStream: async () => {
      throw new Error('no provider');
    },
  })),
);
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { _setGatewayRetryPolicyForTest } from '@closure/shell-core/model/modelRetryContext';
import { rmBestEffort } from './piDurableFixture';

const hosts: ClosureDialogueHost[] = [];
const projects: string[] = [];
const model: ResolvedModel = {
  keyId: 'unknown-retry-fixture',
  modelId: 'scripted-text',
  protocol: 'openai-compatible',
  baseUrl: 'https://scripted.invalid/v1',
  apiKey: 'synthetic-only',
  capability: 'text',
  timeoutSeconds: 0.03,
};
type Attempt = {
  attempt_id: string;
  conversation_id: string;
  task_id: string;
  status: string;
  outcome_json: string | null;
  usage_json: string | null;
};
afterEach(async () => {
  _setGatewayRetryPolicyForTest(null);
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  while (projects.length) rmBestEffort(projects.pop()!);
});

async function run(mode: 'json' | 'stream') {
  _setGatewayRetryPolicyForTest({ delaysMs: [10, 10] });
  const project = mkdtempSync(join(tmpdir(), 'native-carrier-unknown-'));
  projects.push(project);
  const fetches: { stream: boolean; before: Attempt[] }[] = [];
  const facts = (): Attempt[] => {
    const db = new Database(join(project, '.closure/runtime/pi-durable.sqlite'));
    try {
      return db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as Attempt[];
    } finally {
      db.close();
    }
  };
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { stream: boolean };
    fetches.push({ stream: body.stream, before: facts() });
    if (body.stream) {
      // A real fetch boundary was crossed; abort supplies no usage or no-I/O proof.
      await new Promise<never>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return new Response(
      JSON.stringify({
        id: 'scripted-known',
        model: model.modelId,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'known second answer' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  setTaskSlotResolver(() => ({ keyId: model.keyId, modelId: model.modelId, thinking: 'off' }));
  const gateway = createGatewayModels({
    gatewayDispatch: (call) =>
      generatePiTextAttempt(
        model,
        call.payload.request,
        { signal: call.signal, responseMode: mode, lane: 'background', native: call.native, fetch },
        mode === 'stream' ? () => undefined : undefined,
      ),
  });
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    provenance: 'scripted-private-installed-carrier',
    contextWindow: 512,
    maxOutputTokens: 128,
  });
  const host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 2000 }) },
  });
  hosts.push(host);
  const capture = captureNativeOperation(
    {
      projectPath: project,
      roles: {
        plan: { slot: 'plan-review', permissionMode: 'readonly', toolCandidates: [], maxRounds: 1 },
      },
      runPlan: { planId: 'unknown-retry-control' },
    },
    () => ({ ceilingTokens: 2000 }),
  );
  let outcome: unknown;
  try {
    outcome = await host.ports.runNativeOperationRoot!({
      projectPath: project,
      source: 'chapter-chain',
      invocationKey: `carrier:${mode}`,
      attempt: 1,
      rootCallKey: 'physical-root',
      capture,
      role: 'plan',
      userContent: 'scripted carrier qualification',
    });
  } catch (error) {
    outcome = { error: error instanceof Error ? error.message : String(error) };
  }
  const result = { mode, fetches, attempts: facts(), outcome };
  if (process.env.ORISON_CARRIER_ORACLE_AUDIT)
    writeFileSync(
      join(process.env.ORISON_CARRIER_ORACLE_AUDIT, `${mode}-facts.json`),
      JSON.stringify(result, null, 2),
    );
  return result;
}

describe('installed carrier physical retries preserve original native uncertainty', () => {
  it('binds a single successful JSON dispatch to its already-held native attempt', async () => {
    const result = await run('json');
    expect(result.fetches).toHaveLength(1);
    expect(result.fetches[0].before).toHaveLength(1);
    expect(
      JSON.parse(result.fetches[0].before[0].outcome_json!).runBudget.reservedTokens,
    ).toBeGreaterThan(0);
    expect(result.attempts).toHaveLength(1);
    expect(JSON.parse(result.attempts[0].outcome_json!)).toHaveProperty(
      'runBudget.settledTokens',
      7,
    );
  });
  it('never replaces unknown first spend with known usage from a second physical request', async () => {
    const result = await run('stream');
    expect(result.fetches[0]?.stream).toBe(true);
    expect(result.fetches[0].before).toHaveLength(1);
    expect(
      JSON.parse(result.fetches[0].before[0].outcome_json!).runBudget.reservedTokens,
    ).toBeGreaterThan(0);
    expect(result.attempts.length).toBeGreaterThanOrEqual(result.fetches.length);
    const unknown = result.attempts.filter((row) => {
      const budget = JSON.parse(row.outcome_json ?? '{}').runBudget;
      return budget && budget.reservedTokens > 0 && budget.settledTokens == null;
    });
    expect(unknown.length).toBeGreaterThanOrEqual(1);
    if (result.fetches.length > 1)
      expect(result.fetches[1].before.length).toBeGreaterThanOrEqual(2);
  });
});
