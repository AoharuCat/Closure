import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  CliProviderAdapter,
  CliTurnInput,
  PiNativeMarkdownOutputAllocation,
  ResolvedModel,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: '',
  protocol: 'claude-code-cli' as ResolvedModel['protocol'],
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fixture.home } }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const value = { ...actual, homedir: () => fixture.home };
  return { ...value, default: value };
});
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: () => ({
    keyId: 'owned-p5',
    modelId: 'owned-model',
    protocol: fixture.protocol,
    cliExecutable: 'owned-no-process-provider',
    ...(fixture.protocol === 'claude-code-cli' ? { configuredMaxOutputTokens: 8192 } : {}),
  }),
  ModelResolutionError: class ModelResolutionError extends Error {},
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import {
  createNativePipelineOperation,
  type NativePipelineCall,
} from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { captureNativeModelRetry } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import { rmBestEffort } from './piDurable/piDurableFixture';

const proof: PiNativeMarkdownOutputAllocation = { version: 1, source: 'decon-p5-book-reading' };
const calls: CliTurnInput[] = [];
let host: ClosureDialogueHost | undefined, unregister: (() => void) | undefined;
const step = (user = 'Owned book facts'): NativePipelineCall => ({
  slot: 'writer-draft',
  system: 'Owned book report',
  user,
  requestKey:
    'p5:book_reading:all:call-sha256:' +
    createHash('sha256')
      .update(JSON.stringify(['Owned book report', user]))
      .digest('hex'),
  maxTokens: 16384,
  markdownOutputAllocation: proof,
});
const pipeline = (
  source: Parameters<typeof createNativePipelineOperation>[0]['source'] = 'decon',
  action = 'owned-p5-author-action',
) =>
  createNativePipelineOperation(
    { projectPath: fixture.home, source, invocationKey: 'decon:' + action, allowCreate: true },
    { 'writer-draft': { slot: 'writer-draft' }, extraction: { slot: 'extraction' } },
    16384,
  );
beforeEach(() => {
  fixture.home = mkdtempSync(join(tmpdir(), 'closure-native-p5-markdown-'));
  fixture.protocol = 'claude-code-cli';
  calls.length = 0;
  allowPath(fixture.home);
  _setModelConfigDirForTest(join(fixture.home, 'owned-model-config'));
  setTaskSlotResolver(() => ({ keyId: 'owned-p5', modelId: 'owned-model' }));
});
afterEach(async () => {
  await host?.close();
  host = undefined;
  unregister?.();
  unregister = undefined;
  __setNativeRoutingPortsForTest(undefined);
  setTaskSlotResolver(undefined);
  _setModelConfigDirForTest(null);
  const { closeDb } = await import('@closure/storage-engine/db');
  closeDb();
  revokePath(fixture.home);
  rmBestEffort(fixture.home);
});
async function open(
  ignoreBound: boolean | ((input: CliTurnInput) => boolean) = false,
): Promise<void> {
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities: {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: true,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
      outputTokenLimit: true,
      thinkingLevels: ['off'],
    },
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'catalog',
      models: [],
      checkedAt: 1,
    }),
    runTurn: async (input, callbacks) => {
      calls.push(input);
      callbacks.onVisibleRound(input.requestId + ':first');
      if (typeof ignoreBound === 'function' ? ignoreBound(input) : ignoreBound) {
        callbacks.onUsage({ totalTokens: 11 }, 'owned-partial');
        callbacks.onVisibleRound(input.requestId + ':second');
      }
      return {
        text: '# Owned book report\n\nComplete owned report.',
        usage: { totalTokens: 5 },
        usageComplete: true,
      };
    },
  };
  unregister = registerCliProviderAdapter(adapter);
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
    resolveExternalTurnMode: () => 'text-only',
    qualifyExternalTurn: () => undefined,
    resolveExternalModel: () => ({
      keyId: 'owned-p5',
      modelId: 'owned-model',
      protocol: 'claude-code-cli',
      cliExecutable: 'owned-no-process-provider',
      configuredMaxOutputTokens: 8192,
      baseUrl: '',
      apiKey: '',
      capability: 'text',
    }),
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('unexpected HTTP');
      },
    }),
  });
  __setNativeRoutingPortsForTest(host.ports);
}
function db(): Database.Database {
  return new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
}

it('binds the real pipeline root/member/cold P5 purpose to exact content without adding a visible round', async () => {
  await open();
  const first = step(),
    next = step('Owned second book group');
  const p = pipeline();
  expect((await p.generateText(first)).text).toContain('Complete owned report');
  await p.generateText(next);
  for (const call of calls) {
    expect(call.markdownOutputAllocation).toEqual(proof);
    expect(call.markdownOutputAllocation).not.toBe(proof);
    expect(Object.isFrozen(call.markdownOutputAllocation)).toBe(true);
    expect(call.jsonCompletionAllowance).toBeUndefined();
    expect(call.generation?.outputSchema).toBeUndefined();
    expect(call.budget.maxVisibleRounds).toBe(1);
    expect(call.maxOutputTokens).toBe(8192);
    expect(call.thinking).toEqual({ level: 'auto' });
    expect(call.tools).toEqual([]);
    expect(call.budget.deadlineMs).toBeGreaterThan(Date.now());
  }
  const store = db();
  try {
    const before = store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    for (const row of store
      .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid')
      .all() as { binding_json: string }[]) {
      const binding = JSON.parse(row.binding_json),
        controls = JSON.parse(binding.authority.revisions['closure.turn-controls']);
      expect(controls.markdownOutputAllocation).toEqual(proof);
      expect(controls.cliBudget.maxVisibleRounds).toBe(1);
      expect(binding.authority.revisions['closure.markdown-output-allocation']).toBe(
        JSON.stringify(proof),
      );
    }
    await expect(p.generateText({ ...first, markdownOutputAllocation: undefined })).rejects.toThrow(
      /conflict|unqualified/,
    );
    await host!.close();
    host = undefined;
    unregister?.();
    unregister = undefined;
    await open();
    expect((await pipeline().generateText(first)).text).toContain('Complete owned report');
    expect(calls).toHaveLength(2);
    expect(store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(before);
  } finally {
    store.close();
  }
});

it('refuses forged marker, source/role/pass/unit/hash/version/extra-key and ordinary intake before dispatch', async () => {
  await open();
  await expect(
    host!.ports.runNativeOneShot({
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: 'owned-direct',
      attempt: 1,
      userContent: 'Owned direct',
      markdownOutputAllocation: proof,
    }),
  ).rejects.toThrow('intake-unqualified');
  const first = step();
  const variants: NativePipelineCall[] = [
    { ...first, slot: 'extraction' },
    { ...first, requestKey: first.requestKey!.replace('p5:book_reading', 'p5:chapter_review') },
    { ...first, requestKey: first.requestKey!.replace(':all:', ':ch:0:') },
    { ...first, requestKey: first.requestKey!.slice(0, -64) + '0'.repeat(64) },
    { ...first, user: 'Changed body, same claimed hash' },
    { ...first, system: 'Changed system, same claimed hash' },
    { ...first, markdownOutputAllocation: { version: 2, source: proof.source } as never },
    { ...first, markdownOutputAllocation: { ...proof, extra: true } as never },
    { ...first, jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' } },
  ];
  await expect(pipeline('foreign-source' as never).generateText(first)).rejects.toThrow(
    'caller-unqualified',
  );
  for (const [index, variant] of variants.entries())
    await expect(pipeline('decon', `invalid-${index}`).generateText(variant)).rejects.toThrow(
      /unqualified|invalid/,
    );
  expect(calls).toEqual([]);
  const store = db();
  try {
    expect(store.prepare('SELECT * FROM closure_pi_attempts').all()).toEqual([]);
  } finally {
    store.close();
  }
});

it('keeps the original failed/no-proof hold immutable and refuses upgrading it into a P5 proof', async () => {
  await open(true);
  const p = pipeline();
  const old = { ...step(), markdownOutputAllocation: undefined };
  const failed = p.generateText(old);
  await expect(failed).rejects.toThrow(
    /pi one-shot: (aborted|cli-observed-visible-round-limit-exceeded|cli-observed-usage-regressed)/,
  );
  const originalFailure = await failed.catch((error: unknown) => error);
  expect(originalFailure).toBeInstanceOf(Error);
  expect((originalFailure as Error).message).toMatch(
    /^pi one-shot: (aborted|cli-observed-visible-round-limit-exceeded|cli-observed-usage-regressed)$/,
  );
  const store = db();
  try {
    const before = store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
      attempt_id: string;
      conversation_id: string;
      task_id: string;
      usage_json: string;
      outcome_json: string;
    }[];
    expect(before).toHaveLength(1);
    expect(JSON.parse(before[0].usage_json).totalTokens).toBe(11);
    const original = calls[0].nativeReference;
    expect(before[0].attempt_id).toBe(original.attemptId);
    expect(before[0].task_id).toBe(original.taskId);
    expect(before[0].conversation_id).toBe(original.conversationId);
    expect(original.originalRequestId).toBe(calls[0].requestId);
    expect(calls[0].markdownOutputAllocation).toBeUndefined();
    const outcome = JSON.parse(before[0].outcome_json),
      hold = outcome.runBudget;
    expect(outcome.cliInvocation.originalRequestId).toBe(original.originalRequestId);
    expect(outcome.cliInvocation.taskId).toBe(original.taskId);
    expect(outcome.cliUsageComplete).toBe(false);
    expect(hold.reservedTokens).toBe(calls[0].budget.reservationTokens);
    expect(hold.reservedTokens).toBeGreaterThan(0);
    expect(hold.bound.maxVisibleRounds).toBe(1);
    expect(hold.settledTokens).toBeUndefined();
    const bindings = store.prepare('SELECT * FROM closure_pi_bindings ORDER BY rowid').all() as {
      conversation_id: string;
      request_id: string;
      binding_json: string;
    }[];
    expect(bindings).toHaveLength(1);
    expect(bindings[0].conversation_id).toBe(original.conversationId);
    expect(bindings[0].request_id).toBe(original.originalRequestId);
    const binding = JSON.parse(bindings[0].binding_json);
    expect(binding.requestId).toBe(original.originalRequestId);
    expect(String(binding.conversationId)).toBe(original.conversationId);
    expect(
      JSON.parse(binding.authority.revisions['closure.turn-controls']).markdownOutputAllocation,
    ).toBeUndefined();
    expect(binding.authority.revisions['closure.markdown-output-allocation']).toBeUndefined();
    const task = store
      .prepare('SELECT record FROM tasks WHERE id=?')
      .get(Number(original.taskId)) as { record: string };
    expect(JSON.parse(task.record).id).toBe(Number(original.taskId));
    expect(String(JSON.parse(task.record).conversationId)).toBe(original.conversationId);
    // The same pipeline retains its rejected rootAdmission. Adding a marker
    // cannot get past that original failure to mint a new operation or proof.
    const upgrade = p.generateText(step());
    await expect(upgrade).rejects.toBe(originalFailure);
    await expect(upgrade).rejects.toThrow(
      /pi one-shot: (aborted|cli-observed-visible-round-limit-exceeded|cli-observed-usage-regressed)/,
    );
    expect(calls).toHaveLength(1);
    expect(store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(before);
    expect(store.prepare('SELECT * FROM closure_pi_bindings ORDER BY rowid').all()).toEqual(
      bindings,
    );
    expect(
      store.prepare('SELECT record FROM tasks WHERE id=?').get(Number(original.taskId)),
    ).toEqual(task);
  } finally {
    store.close();
  }
});

it('rejects missing/corrupt frozen proof on cold lookup without dispatching or changing attempts', async () => {
  await open();
  await pipeline().generateText(step());
  await host!.close();
  host = undefined;
  unregister?.();
  unregister = undefined;
  const store = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'));
  try {
    const row = store
      .prepare('SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings')
      .get() as { conversation_id: string; request_id: string; binding_json: string };
    const attempts = store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    await open();
    for (const kind of ['revision', 'controls'] as const) {
      const value = JSON.parse(row.binding_json);
      if (kind === 'revision')
        delete value.authority.revisions['closure.markdown-output-allocation'];
      else {
        const controls = JSON.parse(value.authority.revisions['closure.turn-controls']);
        delete controls.markdownOutputAllocation;
        value.authority.revisions['closure.turn-controls'] = JSON.stringify(controls);
      }
      store
        .prepare(
          'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
        )
        .run(JSON.stringify(value), row.conversation_id, row.request_id);
      await expect(pipeline().generateText(step())).rejects.toThrow(
        /markdown-output-allocation-proof-(corrupt|missing)/,
      );
      expect(calls).toHaveLength(1);
      expect(store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(
        attempts,
      );
    }
  } finally {
    store.close();
  }
});

it('retains partial usage and the original hold when the qualified P5 still exceeds its one-response bound', async () => {
  await open(true);
  await expect(pipeline().generateText(step())).rejects.toThrow(
    /aborted|visible-round-limit-exceeded|cli-observed-usage-regressed/,
  );
  const store = db();
  try {
    const row = store.prepare('SELECT usage_json,outcome_json FROM closure_pi_attempts').get() as {
      usage_json: string;
      outcome_json: string;
    };
    const outcome = JSON.parse(row.outcome_json);
    expect(JSON.parse(row.usage_json).totalTokens).toBe(11);
    expect(outcome.cliUsageComplete).toBe(false);
    expect(outcome.runBudget.bound.maxVisibleRounds).toBe(1);
    expect(outcome.runBudget.settledTokens).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].maxOutputTokens).toBe(8192);
    expect(calls[0].markdownOutputAllocation).toEqual(proof);
  } finally {
    store.close();
  }
});

it('admits only a fresh captured author retry after a no-proof P5 failure without rewriting its original hold', async () => {
  await open(
    (input) =>
      input.requestId.includes(':p5:book_reading:all:') &&
      input.markdownOutputAllocation === undefined,
  );
  const p = pipeline();
  await p.generateText({
    slot: 'extraction',
    user: 'Owned dictionary',
    requestKey: 'p1a:all:owned-dictionary',
  });
  await expect(p.generateText({ ...step(), markdownOutputAllocation: undefined })).rejects.toThrow(
    /aborted|visible-round-limit-exceeded|cli-observed-usage-regressed/,
  );
  const store = db();
  try {
    const before = store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
      outcome_json: string;
    }[];
    expect(before).toHaveLength(2);
    expect(JSON.parse(before[1].outcome_json).runBudget.settledTokens).toBeUndefined();
    const retry = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: 'decon:owned-p5-author-action',
        allowCreate: false,
        authorRetry: captureNativeModelRetry({
          projectPath: fixture.home,
          source: 'decon',
          rootInvocationKey: 'decon:owned-p5-author-action',
          units: [{ pass: 'p5:book_reading', unit: 'all' }],
        }),
      },
      { 'writer-draft': { slot: 'writer-draft' }, extraction: { slot: 'extraction' } },
      16384,
    );
    expect((await retry.generateText(step())).text).toContain('Complete owned report');
    expect(calls).toHaveLength(3);
    expect(calls[2].requestId).toMatch(/#2$/);
    expect(calls[2].budget.maxVisibleRounds).toBe(1);
    expect(calls[2].maxOutputTokens).toBe(8192);
    const after = store.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
      outcome_json: string;
    }[];
    expect(after.slice(0, 2)).toEqual(before);
    expect(after).toHaveLength(3);
    expect(new Set(after.map((row) => JSON.parse(row.outcome_json).runBudget.budgetRef)).size).toBe(
      1,
    );
    expect((await retry.generateText(step())).text).toContain('Complete owned report');
    expect(calls).toHaveLength(3);
  } finally {
    store.close();
  }
});

it('does not alter strict HTTP thinking/output cap/response count for the same real caller purpose', async () => {
  fixture.protocol = 'openai-compatible';
  const requests: GatewayDispatchCall[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      requests.push(call);
      return {
        model: 'owned-model',
        text: '# Owned HTTP book report',
        finishReason: 'stop',
        usage: { totalTokens: 5 },
      };
    },
  });
  gateway.setModelHardLimits('owned-p5', 'owned-model', {
    version: 1,
    contextWindow: 65536,
    maxOutputTokens: 32768,
    provenance: 'owned HTTP fixture',
  });
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
  });
  __setNativeRoutingPortsForTest(host.ports);
  expect((await pipeline().generateText(step())).text).toContain('Owned HTTP');
  expect(requests).toHaveLength(1);
  expect(requests[0].payload.request.maxTokens).toBe(16384);
  expect(requests[0].payload.request.thinking).toBeUndefined();
  const store = db();
  try {
    const row = store.prepare('SELECT binding_json FROM closure_pi_bindings').get() as {
      binding_json: string;
    };
    const controls = JSON.parse(
      JSON.parse(row.binding_json).authority.revisions['closure.turn-controls'],
    );
    expect(controls.maxRounds).toBe(1);
    expect(controls.cliBudget).toBeUndefined();
    expect(controls.outputCapTokens).toBe(16384);
  } finally {
    store.close();
  }
});
