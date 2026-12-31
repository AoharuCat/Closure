import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  LintClassifyResult,
  PiNativeOneShotInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  projection: vi.fn(),
  resolveModel: vi.fn((ref: { keyId: string; modelId: string }) => ({
    ...ref,
    protocol: 'openai-compatible' as const,
  })),
  rawText: vi.fn(async (): Promise<never> => {
    throw new Error('unqualified real model dispatch');
  }),
  warn: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (channel: string, handler: unknown) => mocks.handlers.set(channel, handler) },
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  resolveTaskModel: () => ({ keyId: 'lint-native-key', modelId: 'lint-native-model' }),
  assignmentThinkingControl: () => ({ level: 'custom', custom: '8192' }),
  assignmentFallbackChain: () => undefined,
  projectLintReportForL2: mocks.projection,
  getLintEngine: vi.fn(),
  aggregateFullReport: vi.fn(),
  writeLintChapterLedger: vi.fn(),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: vi.fn(() => ({})),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: mocks.resolveModel,
    handleGenerateText: mocks.rawText,
    handleGenerateTextStream: mocks.rawText,
    ModelResolutionError: class ModelResolutionError extends Error {},
  })),
);
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: mocks.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { registerLintIpc } from '../../main/ipc/lintIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import * as registry from '../../main/runtime/piDurable/dialogueHostRegistry';
import { rmBestEffort } from './piDurableFixture';

// Real handler, router, host, submissions and SQLite accounting; scripted physical gateway only.
// The pre-existing scan/projection engine is outside this fixture's acceptance boundary.
const root = mkdtempSync(join(tmpdir(), 'lint-native-operation-'));
const model = { keyId: 'lint-native-key', modelId: 'lint-native-model' };
const requestBound = 512 + 8192;
const hosts: ClosureDialogueHost[] = [];
const allowed: string[] = [];
const planLookup = vi.spyOn(registry, 'resolveOrdinaryRunPlan');

class AuthorSender extends EventEmitter {
  private destroyed = false;
  readonly mainFrame = {};
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}
type Classify = (
  event: IpcMainInvokeEvent,
  input: { projectPath?: string },
) => Promise<LintClassifyResult>;
const classify = (
  projectPath: string,
  sender = new AuthorSender(),
): Promise<LintClassifyResult> => {
  const handler = mocks.handlers.get('lint:classify') as Classify;
  return handler({ sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent, {
    projectPath,
  });
};
const reply = (
  text: string,
  usage = true,
  finishReason: 'stop' | 'length' = 'stop',
): TextGenerationResponse => ({
  model: model.modelId,
  text,
  finishReason,
  ...(usage ? { usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 } } : {}),
});
const valid = JSON.stringify({
  verdicts: [{ ruleId: 'r1', truePositiveRatio: 0.75, note: '保留作者风格' }],
});
const plans = (
  project: string,
  ceilingTokens: unknown = 20_000,
  defaultPlanId: string | null = 'lint-plan',
): void => {
  writeFileSync(
    join(project, '.closure', 'run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      ...(defaultPlanId !== null ? { defaultPlanId } : {}),
      plans: { 'lint-plan': { ceilingTokens } },
    }),
  );
};
function project(name: string, ceilingTokens: unknown = 20_000): string {
  const dir = join(root, name);
  mkdirSync(join(dir, '.closure', 'lint'), { recursive: true });
  writeFileSync(
    join(dir, '.closure', 'lint', 'full-report.json'),
    JSON.stringify({
      chapters: [],
      generatedAt: '2026-10-07T00:00:00.000Z',
      stats: { chapters: 0, total: 0, high: 0, medium: 0, low: 0, densityIssues: 0 },
    }),
  );
  plans(dir, ceilingTokens);
  allowPath(dir);
  allowed.push(dir);
  return dir;
}
type Attempt = {
  conversation_id: string;
  status: string;
  outcome_json: string;
  usage_json: string | null;
};
type Binding = { conversation_id: string; request_id: string; binding_json: string };
function facts(dir: string): { bindings: Binding[]; attempts: Attempt[] } {
  const db = new Database(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'));
  try {
    return {
      bindings: db
        .prepare(
          'SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings ORDER BY rowid',
        )
        .all() as Binding[],
      attempts: db
        .prepare(
          'SELECT conversation_id, status, outcome_json, usage_json FROM closure_pi_attempts ORDER BY rowid',
        )
        .all() as Attempt[],
    };
  } finally {
    db.close();
  }
}
const block = (row: Binding) =>
  JSON.parse(row.binding_json).runBudget as {
    budgetRef: string;
    ceilingTokens: number;
    sourceRef: string;
  };
const hold = (row: Attempt) =>
  JSON.parse(row.outcome_json).runBudget as {
    budgetRef: string;
    ceilingTokens: number;
    reservedTokens: number;
    settledTokens?: number;
  };

async function openHost(
  dir: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  withBound = true,
) {
  const calls: GatewayDispatchCall[] = [];
  const admissions: PiNativeOneShotInput[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      calls.push(call);
      return dispatch(call);
    },
  });
  if (withBound)
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'lint-native-local-scripted-gateway',
      contextWindow: 512,
      maxOutputTokens: 8192,
    });
  const host = await openClosureDialogueHost({
    projectPath: dir,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(dir, () => undefined),
  });
  hosts.push(host);
  __setNativeRoutingPortsForTest({
    ...host.ports,
    runNativeOneShot: async (input) => {
      admissions.push(input);
      return host.ports.runNativeOneShot(input);
    },
  });
  return { host, calls, admissions };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveModel.mockImplementation((ref) => ({
    ...ref,
    protocol: 'openai-compatible' as const,
  }));
  mocks.projection.mockReturnValue({
    findings: [{ ruleId: 'r1', title: 'rule', count: 1, excerpts: ['引文'] }],
    densityIssues: [],
    truncated: false,
  });
  registerLintIpc();
});
afterEach(async () => {
  __setNativeRoutingPortsForTest(undefined);
  while (hosts.length) await hosts.pop()!.close();
  while (allowed.length) revokePath(allowed.pop()!);
  expect(mocks.rawText).not.toHaveBeenCalled();
});
afterAll(() => {
  planLookup.mockRestore();
  rmBestEffort(root);
});

describe('lint author native operation', () => {
  it('admits one finite root and charges JSON nudge to its exact frozen original domain', async () => {
    const dir = project('nudge');
    let ordinal = 0;
    const { calls, admissions } = await openHost(dir, async () => {
      if (++ordinal === 1) {
        plans(dir, 1_000_000, 'different-default');
        return reply('invalid JSON');
      }
      return reply(valid);
    });
    const sender = new AuthorSender();
    const result = await classify(dir, sender);
    expect(result, JSON.stringify(mocks.warn.mock.calls)).toEqual({
      verdicts: [{ ruleId: 'r1', truePositiveRatio: 0.75, note: '保留作者风格' }],
      degraded: false,
    });
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(planLookup).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(admissions).toHaveLength(2);
    const [first, repair] = admissions;
    expect(first!.runPlan).toEqual({ planId: 'lint-plan' });
    expect(first!.origin).toBeUndefined();
    expect(repair!.runPlan).toBeUndefined();
    expect(repair!.origin).toEqual({
      sessionId: `oneshot:lint-classify:${first!.invocationKey}`,
      originalRequestId: `oneshot:lint-classify:${first!.invocationKey}#1`,
      requireNativeParent: true,
    });
    expect(repair!.invocationKey).not.toBe(first!.invocationKey);
    expect(repair!.attempt).toBe(2);
    expect(first!.abort).toBe(repair!.abort);
    for (const call of calls)
      expect(call.payload.request).toMatchObject({
        maxTokens: 8192,
        temperature: 0.2,
        thinking: { level: 'custom', custom: '8192' },
      });
    const rows = facts(dir);
    expect(rows.bindings).toHaveLength(2);
    expect(rows.attempts).toHaveLength(2);
    expect(block(rows.bindings[1]!)).toEqual(block(rows.bindings[0]!));
    expect(block(rows.bindings[0]!)).toMatchObject({
      ceilingTokens: 20_000,
      sourceRef: 'lint-plan',
    });
    expect(rows.attempts.every((row) => row.status === 'settled')).toBe(true);
    expect(rows.attempts.map(hold)).toEqual(
      [0, 1].map(() =>
        expect.objectContaining({
          budgetRef: block(rows.bindings[0]!).budgetRef,
          ceilingTokens: 20_000,
          reservedTokens: requestBound,
          settledTokens: 10,
        }),
      ),
    );
  });

  it('identical deliberate clicks create separate admitted roots, with no prompt-hash replay', async () => {
    const dir = project('separate-clicks');
    const { calls, admissions } = await openHost(dir, async () => reply(valid));
    expect((await classify(dir)).degraded).toBe(false);
    expect((await classify(dir)).degraded).toBe(false);
    expect(calls).toHaveLength(2);
    expect(admissions.map((input) => input.attempt)).toEqual([1, 1]);
    expect(admissions[0]!.invocationKey).not.toBe(admissions[1]!.invocationKey);
    const rows = facts(dir);
    expect(rows.bindings).toHaveLength(2);
    expect(block(rows.bindings[0]!).budgetRef).not.toBe(block(rows.bindings[1]!).budgetRef);
    expect(rows.attempts.map((row) => hold(row).settledTokens)).toEqual([10, 10]);
  });

  it('records observational finite ceiling across repair attempt without hard-blocking', async () => {
    const dir = project('finite-exhaustion', requestBound);
    const { calls } = await openHost(dir, async () => reply('invalid JSON'));
    expect(await classify(dir)).toEqual({ verdicts: [], degraded: true });
    expect(calls).toHaveLength(2);
    const rows = facts(dir);
    const paid = rows.attempts.filter((row) => row.status !== 'denied');
    expect(paid).toHaveLength(2);
    expect(hold(paid[0]!)).toMatchObject({
      ceilingTokens: requestBound,
      reservedTokens: requestBound,
      settledTokens: 10,
    });
  });

  it.each([0, null, 'unlimited'])(
    'proceeds observationally when finite plan %s is non-positive/unbounded',
    async (ceiling) => {
      const dir = project(`invalid-${String(ceiling)}`, ceiling);
      const { calls } = await openHost(dir, async () => reply(valid));
      expect(await classify(dir)).toEqual({
        verdicts: [{ ruleId: 'r1', truePositiveRatio: 0.75, note: '保留作者风格' }],
        degraded: false,
      });
      expect(calls).toHaveLength(1);
      expect(facts(dir).attempts).toHaveLength(1);
    },
  );

  it('requires a configured default plan while proceeding observationally without a model hard bound', async () => {
    const missing = project('missing-default');
    plans(missing, 20_000, null);
    const a = await openHost(missing, async () => reply(valid));
    expect(await classify(missing)).toEqual({ verdicts: [], degraded: true });
    expect(a.calls).toHaveLength(0);
    expect(a.admissions).toHaveLength(0);
    expect(mocks.warn.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        err: expect.stringMatching(/lint-classify-run-plan-unconfigured/),
      }),
    );
    const unbound = project('missing-bound');
    const b = await openHost(unbound, async () => reply(valid), false);
    expect(await classify(unbound)).toEqual({
      verdicts: [{ ruleId: 'r1', truePositiveRatio: 0.75, note: '保留作者风格' }],
      degraded: false,
    });
    expect(b.calls).toHaveLength(1);
  });

  it('refuses missing author sender and disallowed path before root admission or plan read', async () => {
    const dir = project('intake-refusal');
    const { calls, admissions } = await openHost(dir, async () => reply(valid));
    const handler = mocks.handlers.get('lint:classify') as Classify;
    await expect(handler({} as IpcMainInvokeEvent, { projectPath: dir })).rejects.toThrow(
      'native IPC: untrusted-frame',
    );
    expect(await classify(join(root, 'not-allowed'))).toEqual({ verdicts: [], degraded: true });
    expect(calls).toHaveLength(0);
    expect(admissions).toHaveLength(0);
    expect(planLookup).not.toHaveBeenCalled();
  });

  it('rechecks cancellation after async eligibility and before native provider dispatch', async () => {
    const dir = project('cancel-before-admission');
    const { host, calls } = await openHost(dir, async () => reply(valid));
    let release!: () => void;
    const eligibility = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = vi.fn();
    __setNativeRoutingPortsForTest({
      ...host.ports,
      supportsNativeModel: async () => {
        entered();
        await eligibility;
        return true;
      },
    });
    const sender = new AuthorSender();
    const pending = classify(dir, sender);
    await vi.waitFor(() => expect(entered).toHaveBeenCalled(), { timeout: 10_000 });
    sender.destroy();
    release();
    expect(await pending).toEqual({ verdicts: [], degraded: true });
    expect(calls).toHaveLength(0);
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it('keeps unknown usage held and refuses JSON repair without another paid request', async () => {
    const dir = project('unknown-usage');
    const { calls } = await openHost(dir, async () => reply('invalid JSON', false));
    expect(await classify(dir)).toEqual({ verdicts: [], degraded: true });
    expect(calls).toHaveLength(1);
    const rows = facts(dir);
    const paid = rows.attempts.filter((row) => row.status !== 'denied');
    expect(paid).toHaveLength(1);
    expect(hold(paid[0]!)).toMatchObject({ reservedTokens: requestBound, ceilingTokens: 20_000 });
    expect(hold(paid[0]!).settledTokens).toBeUndefined();
    expect(mocks.warn.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        err: expect.stringMatching(/native-one-shot-original-attempt-unsettled/),
      }),
    );
  });

  it('cancels the in-flight operation, retains its reservation and never runs a JSON nudge', async () => {
    const dir = project('cancel-in-flight');
    let resolveReply!: (response: TextGenerationResponse) => void;
    const physical = new Promise<TextGenerationResponse>((resolve) => {
      resolveReply = resolve;
    });
    const { calls } = await openHost(dir, async () => physical);
    const sender = new AuthorSender();
    const pending = classify(dir, sender);
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 10_000 });
    const before = facts(dir).attempts.map(hold);
    sender.destroy();
    resolveReply(reply('invalid JSON'));
    expect(await pending).toEqual({ verdicts: [], degraded: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(true);
    const after = facts(dir)
      .attempts.filter((row) => row.status !== 'denied')
      .map(hold);
    expect(after).toHaveLength(1);
    expect(after[0]!.budgetRef).toBe(before[0]!.budgetRef);
    expect(after[0]!.reservedTokens).toBe(requestBound);
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it.each(['length', 'call-error'] as const)(
    'preserves terminal %s without a repair or raw fallback',
    async (mode) => {
      const dir = project(`terminal-${mode}`);
      const { calls } = await openHost(dir, async () => {
        if (mode === 'call-error') throw new Error('known scripted provider failure');
        return reply(valid, true, 'length');
      });
      expect(await classify(dir)).toEqual({ verdicts: [], degraded: true });
      expect(calls).toHaveLength(1);
      expect(facts(dir).attempts).toHaveLength(1);
    },
  );

  it('keeps density IDs, sanitization and partial/honest-empty result semantics', async () => {
    const dir = project('taxonomy');
    mocks.projection.mockReturnValue({
      findings: [{ ruleId: 'r1', title: 'rule', count: 1, excerpts: ['引文'] }],
      densityIssues: [{ ruleId: 'density' }],
      truncated: false,
    });
    const { calls } = await openHost(dir, async () =>
      reply(
        JSON.stringify({
          verdicts: [
            { ruleId: 'density', truePositiveRatio: 2, note: 3 },
            { ruleId: 'invented', truePositiveRatio: 0.9, note: 'discard' },
          ],
        }),
      ),
    );
    expect(await classify(dir)).toEqual({
      verdicts: [{ ruleId: 'density', truePositiveRatio: 1, note: '' }],
      degraded: false,
      partial: true,
    });
    expect(calls).toHaveLength(1);
    const empty = project('honest-empty');
    const second = await openHost(empty, async () => reply('{"verdicts":[]}'));
    expect(await classify(empty)).toEqual({ verdicts: [], degraded: false });
    expect(second.calls).toHaveLength(1);
  });
});
