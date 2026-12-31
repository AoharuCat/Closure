import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  CliProtocol,
  CliProviderAdapter,
  CliTurnInput,
  ResolvedModel,
  ThinkingControl,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
const fixture = vi.hoisted(() => ({
  home: '',
  protocol: 'claude-code-cli' as ResolvedModel['protocol'],
  configuredCap: undefined as number | undefined,
  thinking: undefined as ThinkingControl | undefined,
  handlers: new Map<string, unknown>(),
  warn: vi.fn(),
  ports: undefined as import('@closure/shared-contracts').NativeDialoguePorts | undefined,
  gitCount: 0,
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fixture.home },
  ipcMain: {
    handle: (channel: string, handler: unknown) => fixture.handlers.set(channel, handler),
  },
}));
vi.mock('@closure/desktop-agent', async (original) => ({
  ...(await original<typeof import('@closure/desktop-agent')>()),
  assignmentThinkingControl: () => fixture.thinking,
  projectLintReportForL2: () => ({
    findings: [{ ruleId: 'r1', title: 'Owned fixture', count: 1, excerpts: ['Owned prose'] }],
    densityIssues: [],
    truncated: false,
  }),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mock = { ...actual, homedir: () => fixture.home };
  return { ...mock, default: mock };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => ({
      keyId: 'fixture-key',
      modelId: 'fixture-model',
      protocol: fixture.protocol,
      cliExecutable: 'owned-no-process-fixture',
      ...(fixture.configuredCap === undefined
        ? {}
        : { configuredMaxOutputTokens: fixture.configuredCap }),
    }),
    ModelResolutionError: class ModelResolutionError extends Error {},
    handleGenerateText: () => {
      throw new Error('unexpected HTTP');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected HTTP');
    },
  })),
);
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => fixture.home,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: fixture.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
// Preserve the production facade's other exports; only route its native calls to
// this fixture's actual host. No authority/occurrence implementation is mocked.
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => {
  const actual =
    await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: new Proxy(
      {},
      {
        get: (_, key) =>
          fixture.ports?.[key as keyof import('@closure/shared-contracts').NativeDialoguePorts] ??
          actual.nativeDialoguePorts[
            key as keyof import('@closure/shared-contracts').NativeDialoguePorts
          ],
      },
    ),
  };
});
// Native checkpoint rows are real; Git I/O is an owned deterministic fixture.
vi.mock('@closure/storage-engine/fs/gitOperations', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: (++fixture.gitCount).toString(16).padStart(40, '0') }),
}));
import {
  setTaskSlotResolver,
  executeGrantedTool,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  __setNativeRoutingPortsForTest,
  runRoutedNativeOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import {
  captureNativeOperation,
  captureNativeAuthorOperation,
  readNativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeModelRetry } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import { createNativePipelineOperation } from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { registerLintIpc } from '../../main/ipc/lintIpc';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
let host: ClosureDialogueHost | undefined, unregister: (() => void) | undefined;
const calls: CliTurnInput[] = [];
beforeEach(() => {
  fixture.home = mkdtempSync(join(tmpdir(), 'closure-cli-producer-defaults-'));
  fixture.protocol = 'claude-code-cli';
  fixture.configuredCap = undefined;
  fixture.thinking = undefined;
  fixture.ports = undefined;
  fixture.gitCount = 0;
  calls.length = 0;
  fixture.warn.mockClear();
  allowPath(fixture.home);
  _setModelConfigDirForTest(join(fixture.home, 'isolated-model-config'));
  setTaskSlotResolver(() => ({ keyId: 'fixture-key', modelId: 'fixture-model' }));
});
afterEach(async () => {
  if (host) await host.close();
  host = undefined;
  fixture.ports = undefined;
  __clearGatewayServicesForTest();
  unregister?.();
  unregister = undefined;
  __setNativeRoutingPortsForTest(undefined);
  setTaskSlotResolver(undefined);
  _setModelConfigDirForTest(null);
  const { closeDb } = await import('@closure/storage-engine/db');
  closeDb();
  // Retain every owned TEMP fixture for forensic inspection; no directory cleanup.
  revokePath(fixture.home);
});
async function open(
  protocol: CliProtocol,
  answer = 'owned pipeline answer',
  producer?: CliProviderAdapter['runTurn'],
) {
  fixture.protocol = protocol;
  const adapter: CliProviderAdapter = {
    protocol,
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
      outputTokenLimit: protocol === 'claude-code-cli',
      thinkingLevels: [],
    },
    discover: async () => ({ protocol, status: 'catalog', models: [], checkedAt: 1 }),
    runTurn:
      producer ??
      (async (input, callbacks) => {
        calls.push(input);
        callbacks.onVisibleRound(input.requestId + ':response');
        return {
          text: answer,
          usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
          usageComplete: true,
        };
      }),
  };
  unregister = registerCliProviderAdapter(adapter);
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => {
      const work = resolveProjectWorkIdentity(fixture.home);
      if (!work.ok) throw new Error(work.errorKind);
      return work.identity;
    },
    ...(producer ? { research: true, authorApplication: true } : {}),
    resolveExternalTurnMode: (_ref, tools) => (tools ? 'closure-tools' : 'text-only'),
    qualifyExternalTurn: () => undefined,
    resolveExternalModel: () =>
      ({
        keyId: 'fixture-key',
        modelId: 'fixture-model',
        protocol,
        cliExecutable: 'owned-no-process-fixture',
        ...(fixture.configuredCap === undefined
          ? {}
          : { configuredMaxOutputTokens: fixture.configuredCap }),
      }) as ResolvedModel,
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('unexpected HTTP');
      },
    }),
  });
  fixture.ports = host.ports;
  __setNativeRoutingPortsForTest(host.ports);
}
it('retains strict HTTP accounting when the author retries a retired pure model error', async () => {
  fixture.protocol = 'openai-compatible';
  let fail = true;
  const requests: import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway').GatewayDispatchCall[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      requests.push(call);
      if (call.payload.request.messages.at(-1)?.content === 'HTTP facts' && fail) {
        fail = false;
        throw new Error('controlled response lost');
      }
      return {
        model: 'fixture-model',
        text: 'HTTP model answer',
        finishReason: 'stop',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      };
    },
  });
  gateway.setModelHardLimits('fixture-key', 'fixture-model', {
    contextWindow: 512,
    maxOutputTokens: 64,
    provenance: 'owned bounded responder',
    version: 1,
  });
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
  });
  __setNativeRoutingPortsForTest(host.ports);
  const key = 'decon:HTTP-existing-job';
  const roles = { extraction: { slot: 'extraction' as const } };
  const first = createNativePipelineOperation(
    { projectPath: fixture.home, source: 'decon', invocationKey: key, allowCreate: true },
    roles,
    16,
  );
  await first.generateText({
    user: 'dictionary',
    requestKey: 'p1a:all:call-sha256:' + 'a'.repeat(64),
  });
  const step = { user: 'HTTP facts', requestKey: 'p1b:2:call-sha256:' + 'b'.repeat(64) };
  await expect(first.generateText(step)).rejects.toThrow();
  const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'));
  const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
  const retry = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: key,
      allowCreate: false,
      authorRetry: captureNativeModelRetry({
        projectPath: fixture.home,
        source: 'decon',
        rootInvocationKey: key,
        units: [{ pass: 'p1b', unit: '2' }],
      }),
    },
    roles,
    16,
  );
  expect(
    (
      await retry.generateText({
        ...step,
        jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
      })
    ).text,
  ).toBe('HTTP model answer');
  const after = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
    outcome_json: string;
  }[];
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after).toHaveLength(before.length + 1);
  expect(JSON.parse(after.at(-1)!.outcome_json).runBudget.bound.source).toBe(
    'validated-hard-model-limits',
  );
  expect(requests.at(-1)?.payload.request.maxTokens).toBe(16);
  db.close();
});
it.each(['claude-code-cli', 'antigravity-cli'] as const)(
  'admits an explicit %s retry of old failed p1b on the same budget without upgrading old proof or selected model',
  async (protocol) => {
    let failed = false;
    await open(protocol, '', async (input, callbacks) => {
      calls.push(input);
      callbacks.onVisibleRound(input.requestId + ':first');
      if (input.messages.at(-1)?.content === 'failed facts' && !failed) {
        failed = true;
        callbacks.onUsage({ totalTokens: 11 }, 'old-partial');
        callbacks.onVisibleRound(input.requestId + ':too-many');
      }
      if (input.budget.maxVisibleRounds === 2)
        callbacks.onVisibleRound(input.requestId + ':second');
      return { text: '{"facts":[]}', usage: { totalTokens: 5 }, usageComplete: true };
    });
    const rootKey = 'decon:existing-author-job';
    const roles = { extraction: { slot: 'extraction' as const } };
    const initial = createNativePipelineOperation(
      { projectPath: fixture.home, source: 'decon', invocationKey: rootKey, allowCreate: true },
      roles,
      16,
    );
    await initial.generateText({
      slot: 'extraction',
      user: 'dictionary',
      requestKey: 'p1a:all:call-sha256:' + 'a'.repeat(64),
    });
    const step = {
      slot: 'extraction',
      user: 'failed facts',
      requestKey: 'p1b:2:call-sha256:' + 'b'.repeat(64),
    };
    await expect(initial.generateText(step)).rejects.toThrow(
      /aborted|limit-exceeded|cli-observed-usage-regressed/,
    );
    const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'));
    const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
      outcome_json: string;
      usage_json: string;
    }[];
    expect(before).toHaveLength(2);
    expect(JSON.parse(before[1].usage_json).totalTokens).toBe(11);
    expect(JSON.parse(before[1].outcome_json).runBudget.settledTokens).toBeUndefined();
    const oldBinding = db
      .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid DESC LIMIT 1')
      .get() as { binding_json: string };
    expect(
      JSON.parse(JSON.parse(oldBinding.binding_json).authority.revisions['closure.turn-controls'])
        .jsonCompletionAllowance,
    ).toBeUndefined();
    setTaskSlotResolver(() => ({
      keyId: 'current-new-model',
      modelId: 'must-not-replace-old-choice',
    }));
    const intent = captureNativeModelRetry({
      projectPath: fixture.home,
      source: 'decon',
      rootInvocationKey: rootKey,
      units: [{ pass: 'p1b', unit: '2' }],
    });
    const resumed = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: rootKey,
        allowCreate: false,
        authorRetry: intent,
      },
      roles,
      16,
    );
    const fresh = {
      ...step,
      jsonCompletionAllowance: { version: 1 as const, source: 'decon-p1b-facts' as const },
    };
    expect((await resumed.generateText(fresh)).text).toBe('{"facts":[]}');
    expect(calls.at(-1)?.modelId).toBe('fixture-model');
    expect(calls.at(-1)?.budget.maxVisibleRounds).toBe(2);
    expect(calls.at(-1)?.requestId).toMatch(/#2$/);
    const after = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
      outcome_json: string;
    }[];
    expect(after.slice(0, 2)).toEqual(before);
    expect(after).toHaveLength(3);
    expect(new Set(after.map((row) => JSON.parse(row.outcome_json).runBudget.budgetRef)).size).toBe(
      1,
    );
    expect((await resumed.generateText(fresh)).text).toBe('{"facts":[]}');
    expect(calls).toHaveLength(3);
    const forged = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: rootKey,
        allowCreate: false,
        authorRetry: { kind: 'native-model-retry-capture' },
      },
      roles,
      16,
    );
    await expect(forged.generateText(fresh)).rejects.toThrow('intent-unqualified');
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(after);
    const newIntent = captureNativeModelRetry({
      projectPath: fixture.home,
      source: 'decon',
      rootInvocationKey: rootKey,
      units: [{ pass: 'p1b', unit: '2' }],
    });
    const task = db
      .prepare(
        "SELECT id,record FROM tasks WHERE conversation_id=(SELECT conversation_id FROM closure_pi_bindings WHERE request_id LIKE '%p1b:2:%' LIMIT 1) LIMIT 1",
      )
      .get() as { id: number; record: string };
    const active = {
      ...JSON.parse(task.record),
      state: { status: 'running', checkpoint: { phase: 'request', attempt: 1 } },
    };
    db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(active), task.id);
    const inFlight = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: rootKey,
        allowCreate: false,
        authorRetry: newIntent,
      },
      roles,
      16,
    );
    await expect(inFlight.generateText(fresh)).rejects.toThrow('attempt-not-retired');
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(after);
    db.prepare('UPDATE tasks SET record=? WHERE id=?').run(task.record, task.id);
    const foreign = captureNativeModelRetry({
      projectPath: fixture.home,
      source: 'decon',
      rootInvocationKey: 'decon:foreign-job',
      units: [{ pass: 'p1b', unit: '2' }],
    });
    const foreignPipeline = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: rootKey,
        allowCreate: false,
        authorRetry: foreign,
      },
      roles,
      16,
    );
    await expect(foreignPipeline.generateText(fresh)).rejects.toThrow('intent-unqualified');
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(after);
    const changed = { ...JSON.parse(task.record), kind: 'pi.tool' };
    db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(changed), task.id);
    const unsafe = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: rootKey,
        allowCreate: false,
        authorRetry: newIntent,
      },
      roles,
      16,
    );
    await expect(unsafe.generateText(fresh)).rejects.toThrow('effect-or-window-unqualified');
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(after);
    db.prepare('UPDATE tasks SET record=? WHERE id=?').run(task.record, task.id);
    const stale = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: rootKey,
        allowCreate: false,
        authorRetry: newIntent,
        validateSource: () => {
          throw new Error('retry-source-stale');
        },
      },
      roles,
      16,
    );
    await expect(stale.generateText(fresh)).rejects.toThrow('retry-source-stale');
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(after);
    await resumed.cancel('author cancelled');
    const cancelled = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'decon',
        invocationKey: rootKey,
        allowCreate: false,
        authorRetry: newIntent,
      },
      roles,
      16,
    );
    await expect(cancelled.generateText(fresh)).rejects.toThrow(/cancel/);
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(after);
    db.close();
  },
);

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  'freezes only the actual p1b %s JSON caller at two visible responses through root, member and cold replay',
  async (protocol) => {
    const producer: CliProviderAdapter['runTurn'] = async (input, callbacks) => {
      calls.push(input);
      expect(input.budget.maxVisibleRounds).toBe(
        input.messages.at(-1)?.role === 'user' && input.messages.at(-1)?.content === 'ordinary p1e'
          ? 1
          : 2,
      );
      if (input.budget.maxVisibleRounds === 2) {
        expect(input.jsonCompletionAllowance).toEqual({ version: 1, source: 'decon-p1b-facts' });
        expect(Object.isFrozen(input.jsonCompletionAllowance)).toBe(true);
        expect(
          Reflect.set(input.jsonCompletionAllowance!, 'source', 'reader-audit-json-repair'),
        ).toBe(false);
      } else expect(input.jsonCompletionAllowance).toBeUndefined();
      callbacks.onVisibleRound('first-json-response');
      callbacks.onUsage({ totalTokens: 5 }, 'partial-first');
      if (input.budget.maxVisibleRounds === 2) callbacks.onVisibleRound('second-json-response');
      return { text: '{"ok":true}', usage: { totalTokens: 9 }, usageComplete: false };
    };
    await open(protocol, '', producer);
    const make = () =>
      createNativePipelineOperation(
        {
          projectPath: fixture.home,
          source: 'decon',
          invocationKey: 'decon:json-author-action',
          allowCreate: true,
        },
        { extraction: { slot: 'extraction', generation: { responseMode: 'json' } } },
        16,
      );
    const pipeline = make();
    const proof = { version: 1 as const, source: 'decon-p1b-facts' as const };
    const first = {
      slot: 'extraction',
      user: 'p1b facts',
      requestKey: 'p1b:2:call-sha256:' + 'a'.repeat(64),
      jsonCompletionAllowance: proof,
    };
    expect((await pipeline.generateText(first)).text).toBe('{"ok":true}');
    expect(calls[0].jsonCompletionAllowance).not.toBe(proof);
    expect(
      (
        await pipeline.generateText({
          ...first,
          user: 'p1b next',
          requestKey: 'p1b:3:call-sha256:' + 'b'.repeat(64),
        })
      ).text,
    ).toBe('{"ok":true}');
    await pipeline.generateText({
      slot: 'extraction',
      user: 'ordinary p1e',
      requestKey: 'p1e:4:call-sha256:' + 'c'.repeat(64),
    });
    const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'));
    const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    const bindings = db
      .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid')
      .all() as { binding_json: string }[];
    for (const [index, row] of bindings.entries()) {
      const controls = JSON.parse(
        JSON.parse(row.binding_json).authority.revisions['closure.turn-controls'],
      );
      expect(controls.maxRounds).toBe(1);
      expect(controls.jsonCompletionAllowance).toEqual(index < 2 ? proof : undefined);
      expect(controls.cliBudget.maxVisibleRounds).toBe(index < 2 ? 2 : 1);
    }
    await expect(
      pipeline.generateText({ ...first, jsonCompletionAllowance: undefined }),
    ).rejects.toThrow(/conflict|unqualified/);
    await expect(
      pipeline.generateText({ ...first, requestKey: 'p1e:2:call-sha256:' + 'd'.repeat(64) }),
    ).rejects.toThrow('caller-unqualified');
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(before);
    await host!.close();
    host = undefined;
    unregister?.();
    unregister = undefined;
    await open(protocol, '', producer);
    expect((await make().generateText(first)).text).toBe('{"ok":true}');
    expect(calls).toHaveLength(3);
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(before);
    db.close();
  },
);

it('refuses a forged one-shot proof while continuing through a third p1b response with actual usage', async () => {
  await open('claude-code-cli', '', async (input, callbacks) => {
    calls.push(input);
    expect(input.budget.maxVisibleRounds).toBe(2);
    callbacks.onVisibleRound('response-1');
    callbacks.onUsage({ totalTokens: 7 }, 'reported-partial');
    callbacks.onVisibleRound('response-2');
    callbacks.onVisibleRound('response-3');
    return {
      text: 'published after third response',
      usage: { totalTokens: 9 },
      usageComplete: true,
    };
  });
  const proof = { version: 1 as const, source: 'decon-p1b-facts' as const };
  await expect(
    host!.ports.runNativeOneShot({
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: 'forged',
      attempt: 1,
      userContent: 'not a captured caller',
      jsonCompletionAllowance: proof,
    }),
  ).rejects.toThrow('intake-unqualified');
  expect(calls).toHaveLength(0);
  const pipeline = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: 'decon:third-visible-response',
      allowCreate: true,
    },
    { extraction: { slot: 'extraction' } },
    16,
  );
  expect(
    (
      await pipeline.generateText({
        slot: 'extraction',
        user: 'bounded JSON',
        requestKey: 'p1b:0:call-sha256:' + 'a'.repeat(64),
        jsonCompletionAllowance: proof,
      })
    ).text,
  ).toBe('published after third response');
  const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const rows = db
      .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
      .all() as { status: string; usage_json: string; outcome_json: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('settled');
    expect(JSON.parse(rows[0].usage_json).totalTokens).toBe(9);
    const facts = JSON.parse(rows[0].outcome_json);
    expect(facts.runBudget.reservedTokens).toBeGreaterThan(0);
    expect(facts.runBudget.settledTokens).toBe(9);
    expect(facts.cliUsageComplete).toBe(true);
  } finally {
    db.close();
  }
});

it('accepts the real captured caller with an observational one-round allocation', async () => {
  await open('claude-code-cli');
  const proof = { version: 1 as const, source: 'decon-p1b-facts' as const };
  const pipeline = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: 'decon:captured-limit',
      allowCreate: true,
    },
    { extraction: { slot: 'extraction', maxRounds: 1 } },
    16,
  );
  await expect(
    pipeline.generateText({
      slot: 'extraction',
      user: 'explicit smaller bound',
      requestKey: 'p1b:0:call-sha256:' + 'a'.repeat(64),
      jsonCompletionAllowance: proof,
    }),
  ).rejects.toThrow('native-json-completion-bound-too-small');
  const pipeline2 = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: 'decon:captured-limit-ok',
      allowCreate: true,
    },
    { extraction: { slot: 'extraction', maxRounds: 1 } },
    16,
  );
  expect(
    (
      await pipeline2.generateText({
        slot: 'extraction',
        user: 'explicit smaller bound',
        requestKey: 'p1b:0:call-sha256:' + 'b'.repeat(64),
      })
    ).text,
  ).toBe('owned pipeline answer');
  const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    expect(db.prepare('SELECT COUNT(*) AS count FROM closure_pi_attempts').get()).toEqual({
      count: 1,
    });
  } finally {
    db.close();
  }
  expect(calls).toHaveLength(1);
});

it('admits only the exact native reader-audit node locator at two CLI responses', async () => {
  await open('claude-code-cli', '', async (input, callbacks) => {
    calls.push(input);
    expect(input.budget.maxVisibleRounds).toBe(2);
    callbacks.onVisibleRound('review-response-1');
    callbacks.onVisibleRound('review-response-2');
    return { text: '{"verdict":"pass"}', usage: { totalTokens: 5 }, usageComplete: false };
  });
  const capture = captureNativeOperation(
    {
      projectPath: fixture.home,
      roles: { 'multi-review': { slot: 'multi-review' } },
      runPlan: { planId: 'review-fixture' },
    },
    () => ({ ceilingTokens: 100000 }),
  );
  const key = 'chain:chapter:owned:node:multi-review-agent:revision:1:call:1';
  const proof = { version: 1 as const, source: 'reader-audit-json-repair' as const };
  const input = {
    projectPath: fixture.home,
    source: 'chapter-chain',
    invocationKey: key,
    attempt: 1,
    rootCallKey: key + '#1',
    role: 'multi-review',
    capture,
    userContent: 'actual review JSON locator',
    jsonCompletionAllowance: proof,
  };
  const first = await host!.ports.runNativeOperationRoot!(input);
  expect(first.content).toBe('{"verdict":"pass"}');
  await host!.ports.runNativeOperationOneShot!({
    operation: first.operation,
    source: 'chapter-chain',
    invocationKey: key.replace(':call:1', ':call:2'),
    attempt: 1,
    role: 'multi-review',
    userContent: 'schema feedback repair',
    jsonCompletionAllowance: proof,
  });
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.jsonCompletionAllowance).toEqual(proof);
    expect(Object.isFrozen(call.jsonCompletionAllowance)).toBe(true);
  }
  const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
  await expect(
    host!.ports.runNativeOperationOneShot!({
      operation: first.operation,
      source: 'chapter-chain',
      invocationKey: key.replace('multi-review-agent', 'route-agent'),
      attempt: 1,
      role: 'multi-review',
      userContent: 'foreign node',
      jsonCompletionAllowance: proof,
    }),
  ).rejects.toThrow('caller-unqualified');
  expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(before);
  db.close();
});

it('keeps the proven JSON caller on one strict HTTP response with its API output cap', async () => {
  fixture.protocol = 'openai-compatible';
  const httpCalls: import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway').GatewayDispatchCall[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      httpCalls.push(call);
      return {
        model: 'fixture-model',
        text: '{"ok":true}',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        finishReason: 'stop',
      };
    },
  });
  gateway.setModelHardLimits('fixture-key', 'fixture-model', {
    contextWindow: 512,
    maxOutputTokens: 64,
    provenance: 'controlled-JSON-responder',
    version: 1,
  });
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
  });
  __setNativeRoutingPortsForTest(host.ports);
  const pipeline = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: 'decon:http-json',
      allowCreate: true,
    },
    { extraction: { slot: 'extraction' } },
    16,
  );
  await pipeline.generateText({
    slot: 'extraction',
    user: 'strict HTTP JSON',
    requestKey: 'p1b:0:call-sha256:' + 'e'.repeat(64),
    jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
  });
  expect(httpCalls).toHaveLength(1);
  expect(httpCalls[0].payload.request.maxTokens).toBe(16);
  const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const binding = JSON.parse(
      (db.prepare('SELECT binding_json FROM closure_pi_bindings').get() as { binding_json: string })
        .binding_json,
    );
    const controls = JSON.parse(binding.authority.revisions['closure.turn-controls']);
    expect(controls.maxRounds).toBe(1);
    expect(controls.cliBudget).toBeUndefined();
    expect(
      JSON.parse(
        (
          db.prepare('SELECT outcome_json FROM closure_pi_attempts').get() as {
            outcome_json: string;
          }
        ).outcome_json,
      ).runBudget.bound.source,
    ).toBe('validated-hard-model-limits');
  } finally {
    db.close();
  }
});

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  'runs %s pipeline root and child through actual native SQLite without API tuning controls',
  async (protocol) => {
    if (protocol === 'claude-code-cli') fixture.configuredCap = 2048;
    await open(protocol);
    const pipeline = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'material-generate',
        invocationKey: 'author-defaults',
        allowCreate: true,
      },
      {
        extraction: {
          slot: 'extraction',
          apiDefaults: { maxOutputTokens: 8000, generation: { temperature: 0 } },
        },
      },
      4096,
    );
    const first = await pipeline.generateText({
      slot: 'extraction',
      user: 'source one',
      requestKey: 'first',
      maxTokens: 8000,
    });
    fixture.configuredCap = protocol === 'claude-code-cli' ? 4096 : undefined;
    const second = await pipeline.generateText({
      slot: 'extraction',
      user: 'source two',
      requestKey: 'second',
      maxTokens: 16000,
    });
    expect(first.text).toBe('owned pipeline answer');
    expect(second.text).toBe('owned pipeline answer');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.generation?.temperature).toBeUndefined();
      expect(call.maxOutputTokens).toBe(protocol === 'claude-code-cli' ? 2048 : undefined);
    }
    const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM closure_pi_attempts').get()).toEqual({
        count: 2,
      });
    } finally {
      db.close();
    }
  },
);

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  'runs %s classify IPC through the real native boundary without API defaults',
  async (protocol) => {
    if (protocol === 'claude-code-cli') fixture.configuredCap = 2048;
    mkdirSync(join(fixture.home, '.closure/lint'), { recursive: true });
    writeFileSync(
      join(fixture.home, '.closure/run-budget-plans.json'),
      JSON.stringify({
        schema: 1,
        defaultPlanId: 'owned-plan',
        plans: { 'owned-plan': { ceilingTokens: 30000 } },
      }),
    );
    writeFileSync(
      join(fixture.home, '.closure/lint/full-report.json'),
      JSON.stringify({
        chapters: [],
        generatedAt: '2026-10-11T00:00:00Z',
        stats: { chapters: 0, total: 0, high: 0, medium: 0, low: 0, densityIssues: 0 },
      }),
    );
    await open(
      protocol,
      JSON.stringify({
        verdicts: [{ ruleId: 'r1', truePositiveRatio: 0.75, note: 'Owned judgement' }],
      }),
    );
    registerLintIpc();
    const mainFrame = {};
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame });
    const classify = fixture.handlers.get('lint:classify') as (
      event: { sender: typeof sender; senderFrame: typeof mainFrame },
      input: { projectPath: string },
    ) => Promise<{ degraded: boolean }>;
    const result = await classify(
      { sender, senderFrame: mainFrame },
      { projectPath: fixture.home },
    );
    expect(result.degraded, JSON.stringify(fixture.warn.mock.calls)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].generation?.temperature).toBeUndefined();
    expect(calls[0].maxOutputTokens).toBe(protocol === 'claude-code-cli' ? 2048 : undefined);
  },
);

// The former six cases used the retired per-patch proposal/decide/apply flow.
// Current native behavior asks once before work and lands the exact field through
// its genuine source-bound occurrence. CLI control/terminal assertions remain.
it.each(
  (['antigravity-cli', 'claude-code-cli'] as const).flatMap((protocol) => [
    [protocol, false] as const,
    [protocol, true] as const,
  ]),
)(
  'applies an actual %s creative brief after the native author grant with terminal=%s and no invented thinking choice',
  async (protocol, nativeTerminal) => {
    const document = createEmptyProjectDocument('Owned creative brief', 'novel');
    saveProject(fixture.home, document);
    ensureProject({
      name: document.meta.name,
      type: 'novel',
      localFingerprint: fixture.home,
      path: fixture.home,
    });
    mkdirSync(join(fixture.home, '.closure'), { recursive: true });
    writeFileSync(
      join(fixture.home, '.closure/run-budget-plans.json'),
      JSON.stringify({
        schema: 1,
        defaultPlanId: 'owned-plan',
        plans: { 'owned-plan': { ceilingTokens: 30000 } },
      }),
    );
    const question = {
      id: 'workbench_request_execution',
      description: 'Ask before exactly one field write',
      parametersJson: { type: 'object' },
    };
    const writer = {
      id: 'creative_brief_update',
      description: 'Owned brief update',
      parametersJson: { type: 'object', properties: {}, additionalProperties: true },
    };
    const tools = [
      question,
      writer,
      ...(nativeTerminal
        ? [
            {
              id: 'present_result',
              description: 'End after the committed field result',
              parametersJson: { type: 'object', properties: {} },
            },
          ]
        : []),
    ];
    const original = {
      projectPath: fixture.home,
      sessionId: 'owned-author',
      originalRequestId: 'owned-author-request',
    };
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    let publish!: () => void, answer!: () => void;
    const published = new Promise<void>((resolve) => {
        publish = resolve;
      }),
      answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
    let writeResult: Awaited<ReturnType<typeof handleToolExecute>> | undefined;
    const abort = new AbortController();
    await open(protocol, '', async (input, callbacks) => {
      calls.push(input);
      const database = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const bindings = database.prepare('SELECT binding_json FROM closure_pi_bindings').all() as {
          binding_json: string;
        }[];
        expect(bindings).toHaveLength(1);
        const revisions = JSON.parse(bindings[0].binding_json).authority.revisions;
        expect(revisions['closure.operation-source-validation']).toBe('required');
        expect(revisions.native_chapter_source_basis_sha256).toMatch(/^[a-f0-9]{64}$/);
      } finally {
        database.close();
      }
      const questions = await callbacks.onAssistant({
        id: 'owned-prestart-batch',
        text: 'May I save exactly the creative brief?',
        boundary: 'assistant-round',
        toolCalls: [{ id: 'owned-prestart-call', name: question.id, arguments: {} }],
      });
      expect(questions[0].isError, questions[0].output).not.toBe(true);
      const replies = await callbacks.onAssistant({
        id: 'owned-write-batch',
        text: '',
        boundary: 'assistant-round',
        toolCalls: [
          {
            id: 'owned-brief-call',
            name: writer.id,
            arguments: {
              updates: { rawRequirement: 'A clockmaker repairs an inherited promise.' },
            },
          },
        ],
      });
      expect(replies[0].isError, replies[0].output).not.toBe(true);
      expect(replies[0].metadata).toMatchObject({ ok: true, applied: true });
      expect(replies[0].metadata?.authorProposal).toBeUndefined();
      expect(replies[0].metadata?.type).not.toBe('field_patch');
      if (nativeTerminal) {
        callbacks.onUsage({ totalTokens: 5 }, 'incomplete-provider-usage');
        await callbacks.onAssistant({
          id: 'owned-terminal-batch',
          text: 'The scoped creative brief is saved.',
          boundary: 'assistant-round',
          toolCalls: [{ id: 'owned-terminal-call', name: 'present_result', arguments: {} }],
        });
        throw new Error('native terminal must not release a provider continuation');
      }
      return {
        text: 'Owned scoped creative brief saved.',
        usage: { totalTokens: 5 },
        usageComplete: true,
      };
    });
    const capture = captureNativeAuthorOperation(
      { projectPath: fixture.home, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'owned-plan' },
      () => ({ ceilingTokens: 30000 }),
    );
    expect(capture).toBeDefined();
    captureNativeOrdinarySource(capture!, fixture.home);
    const before = readFileSync(join(fixture.home, 'project.yaml'));
    const run = host!.ports.runNativeTurn(
      {
        projectPath: fixture.home,
        sessionId: original.sessionId,
        requestId: original.originalRequestId,
        userContent: 'Ask before saving exactly my creative brief.',
        modelRef: { keyId: 'fixture-key', modelId: 'fixture-model' },
        permissionMode: 'discussion',
        maxRounds: 4,
        operationCapture: capture,
        tools,
        runPlan: { planId: 'owned-plan' },
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        if (call.toolName === question.id) {
          await host!.ports.requestNativeWorkbenchExecution!({
            projectPath: fixture.home,
            sessionId: original.sessionId,
            id: 'brief-prestart',
            text: 'May I update exactly the creative brief?',
            expectedRevision: 0,
            scope: {
              taskId: original.originalRequestId,
              goal: 'Save only the requested creative brief',
              targets: [{ domain: 'field', id: 'creative_brief' }],
              toolIds: [writer.id],
              termination: { kind: 'task', taskId: original.originalRequestId },
            },
          });
          publish();
          await answered;
          return { output: 'Genuine native author response recorded.' };
        }
        if (call.toolName === 'present_result')
          return { output: 'Committed scoped field is available.', terminal: true };
        expect(call.nativeOccurrence).toBeDefined();
        const nativeTurnReference = {
          sessionId: original.sessionId,
          originalRequestId: original.originalRequestId,
          toolOccurrence: {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          },
        };
        return executeGrantedTool({
          toolId: call.toolName,
          params: call.args,
          origin: 'model',
          occurrenceKey: call.nativeOccurrence!.occurrenceKey,
          begunInvocationId: call.nativeOccurrence!.occurrenceKey,
          ctx: {
            projectPath: fixture.home,
            sessionId: original.sessionId,
            abort: call.abort ?? abort.signal,
            nativeOccurrence: call.nativeOccurrence,
            nativeTurnReference,
          },
          tool: {
            id: writer.id,
            description: writer.description,
            parameters: z.record(z.string(), z.unknown()),
            execute: async (params) => {
              writeResult = await handleToolExecute({
                toolId: call.toolName,
                params,
                projectDir: fixture.home,
                sessionId: original.sessionId,
                abort: call.abort ?? abort.signal,
                nativeTurnReference,
              });
              return writeResult;
            },
          },
        });
      },
    );
    void run.catch(() => undefined);
    let outcome: Awaited<typeof run>;
    try {
      await Promise.race([
        published,
        run.then((result) => {
          throw new Error(JSON.stringify(result));
        }),
      ]);
      expect(readFileSync(join(fixture.home, 'project.yaml'))).toEqual(before);
      expect(writeResult).toBeUndefined();
      const state = await host!.ports.readNativeWorkbench!({
        projectPath: fixture.home,
        sessionId: original.sessionId,
      });
      await host!.ports.answerNativeWorkbenchExecution!({
        projectPath: fixture.home,
        sessionId: original.sessionId,
        id: 'actual-brief-author-answer',
        questionId: 'brief-prestart',
        text: 'Yes, only the creative brief.',
        allow: true,
        scope: state!.question!.proposedScope,
        expectedRevision: state!.revision,
      });
      answer();
      outcome = await run;
    } finally {
      answer();
      abort.abort();
      await run.catch(() => undefined);
    }
    expect(outcome!, JSON.stringify(outcome!)).toMatchObject({ status: 'completed' });
    expect(writeResult).toMatchObject({ metadata: { ok: true, applied: true } });
    expect(loadProject(fixture.home)!.creative_brief?.rawRequirement).toBe(
      'A clockmaker repairs an inherited promise.',
    );
    const receipts = await host!.ports.readNativeOperationSourceReceipts!({ operation: original });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      toolId: writer.id,
      kind: 'native-chapter-source-mutation',
    });
    const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const effects = db
        .prepare("SELECT status FROM closure_pi_occurrences WHERE origin='native-operation-tool'")
        .all();
      expect(effects).toEqual([{ status: 'confirmed' }]);
      if (nativeTerminal) {
        const row = db
          .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
          .get() as { status: string; usage_json: string; outcome_json: string };
        const fact = JSON.parse(row.outcome_json);
        expect(row.status).toBe('unknown');
        expect(JSON.parse(row.usage_json)).toEqual({ totalTokens: 5 });
        expect(fact.cliUsageComplete).toBe(false);
        expect(fact.runBudget.settledTokens).toBeUndefined();
        expect(fact.cliNativeCompletion).toBeDefined();
      }
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM closure_research_author_proposals').get(),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
    await expect(
      host!.ports.runNativeOneShot({
        projectPath: fixture.home,
        source: 'explicit-thinking-mismatch',
        invocationKey: 'owned-mismatch',
        attempt: 1,
        modelRef: { keyId: 'fixture-key', modelId: 'fixture-model' },
        userContent: 'owned',
        thinkingLevel: 'off',
        origin: {
          sessionId: original.sessionId,
          originalRequestId: original.originalRequestId,
          requireNativeParent: true,
        },
      }),
    ).rejects.toThrow('native-one-shot-original-thinking-mismatch');
    expect(calls).toHaveLength(1);
  },
);

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  'retains %s discussion suggestions and a native draft without granting or writing the formal brief',
  async (protocol) => {
    const document = createEmptyProjectDocument('Owned discussion brief', 'novel');
    saveProject(fixture.home, document);
    ensureProject({
      name: document.meta.name,
      type: 'novel',
      localFingerprint: fixture.home,
      path: fixture.home,
    });
    const suggestion =
      'Suggestion only: a clockmaker may inherit a promise. The author has not authorized a formal change.';
    await open(protocol, suggestion);
    const before = readFileSync(join(fixture.home, 'project.yaml'));
    const original = {
      projectPath: fixture.home,
      sessionId: 'brief-discussion',
      originalRequestId: 'brief-discussion-request',
    };
    const result = await host!.ports.runNativeTurn(
      {
        projectPath: fixture.home,
        sessionId: original.sessionId,
        requestId: original.originalRequestId,
        userContent: 'Discuss an alternative creative brief; keep the formal document unchanged.',
        modelRef: { keyId: 'fixture-key', modelId: 'fixture-model' },
        permissionMode: 'discussion',
        tools: [],
        maxRounds: 1,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => {
        throw new Error('Discussion has no tool call');
      },
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    if (result.status !== 'completed') throw new Error(JSON.stringify(result));
    const answerEntryId = result.answerEntryId;
    expect(answerEntryId).toMatch(/^[1-9][0-9]*$/);
    const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    let conversationId: string;
    try {
      const originals = db
        .prepare(`SELECT m.conversation_id,s.record FROM closure_pi_session_map m
      JOIN submissions s ON s.conversation_id=CAST(m.conversation_id AS INTEGER)
      WHERE m.project_path=? AND m.map_kind='session' AND m.business_id=? AND s.request_id=?`)
        .all(fixture.home, original.sessionId, original.originalRequestId) as {
        conversation_id: string;
        record: string;
      }[];
      expect(originals).toHaveLength(1);
      const submission = JSON.parse(originals[0].record);
      expect(submission).toMatchObject({
        type: 'input',
        status: 'done',
        requestId: original.originalRequestId,
        answer: Number(answerEntryId),
      });
      const entryRow = db
        .prepare('SELECT record FROM entries WHERE id=? AND conversation_id=?')
        .get(Number(answerEntryId), Number(originals[0].conversation_id)) as
        | { record: string }
        | undefined;
      expect(entryRow).toBeDefined();
      if (!entryRow) throw new Error('Exact native answer entry missing');
      const entry = JSON.parse(entryRow.record);
      conversationId = String(entry.conversationId);
      expect(entry).toMatchObject({
        id: Number(answerEntryId),
        kind: 'pi.assistant',
        conversationId: Number(originals[0].conversation_id),
        byTaskId: expect.any(Number),
      });
      const taskRow = db
        .prepare('SELECT record FROM tasks WHERE id=? AND conversation_id=?')
        .get(entry.byTaskId, Number(originals[0].conversation_id)) as
        | { record: string }
        | undefined;
      expect(taskRow).toBeDefined();
      if (!taskRow) throw new Error('Exact native producing task missing');
      expect(JSON.parse(taskRow.record).state.status).toBe('terminal');
      expect(JSON.stringify(entry.model)).toContain(suggestion);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM closure_pi_occurrences WHERE origin='native-operation-tool'",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
    const draft = await host!.ports.writeNativeWorkbenchDraft!({
      projectPath: fixture.home,
      sessionId: original.sessionId,
      expectedVersion: 0,
      draft: {
        id: 'brief-candidate',
        title: 'Unadopted brief idea',
        body: suggestion,
        status: 'candidate',
        discussionRefs: [{ conversationId: conversationId!, entryId: answerEntryId }],
        excluded: false,
        deleted: false,
      },
    });
    expect(draft).toMatchObject({ version: 1, status: 'candidate', body: suggestion });
    expect(
      await host!.ports.readNativeWorkbenchDraft!({
        projectPath: fixture.home,
        sessionId: original.sessionId,
        ref: { sessionId: original.sessionId, draftId: draft.id, version: 1 },
      }),
    ).toMatchObject({ body: suggestion, status: 'candidate' });
    expect(
      (
        await host!.ports.readNativeWorkbench!({
          projectPath: fixture.home,
          sessionId: original.sessionId,
        })
      )?.state,
    ).toBe('discussion');
    await expect(
      host!.ports.assertNativeWorkbenchEffect!({
        ...original,
        effect: {
          taskId: original.originalRequestId,
          toolId: 'creative_brief_update',
          targets: [{ domain: 'field', id: 'creative_brief' }],
        },
      }),
    ).rejects.toThrow();
    expect(readFileSync(join(fixture.home, 'project.yaml'))).toEqual(before);
    expect(calls).toHaveLength(1);
  },
);

it('retains authored unsupported controls and refuses before CLI work', async () => {
  await open('claude-code-cli');
  await expect(
    runRoutedNativeOneShot({
      projectPath: fixture.home,
      source: 'explicit-control-fixture',
      invocationKey: 'explicit-temperature',
      attempt: 1,
      modelRef: { keyId: 'fixture-key', modelId: 'fixture-model' },
      system: undefined,
      history: undefined,
      user: 'owned',
      thinkingLevel: undefined,
      fallbacks: undefined,
      maxOutputTokens: undefined,
      generation: { temperature: 0.2 },
      apiDefaults: { maxOutputTokens: 8192, generation: { temperature: 0 } },
      origin: undefined,
      onDelta: undefined,
      abortSignal: undefined,
    }),
  ).rejects.toThrow('cli-native-temperature-unsupported');
  expect(calls).toHaveLength(0);
});

it.each(['antigravity-cli'] as const)(
  'refuses an explicit %s pipeline output cap before provider work',
  async (protocol) => {
    await open(protocol);
    const pipeline = createNativePipelineOperation(
      {
        projectPath: fixture.home,
        source: 'material-generate',
        invocationKey: 'explicit-cap',
        allowCreate: true,
      },
      { extraction: { slot: 'extraction', apiDefaults: { maxOutputTokens: 8000 } } },
      4096,
    );
    await expect(
      pipeline.generateText({ user: 'owned source', maxOutputTokens: 1024 }),
    ).rejects.toThrow('cli-native-output-cap-unsupported');
    expect(calls).toHaveLength(0);
  },
);

it('preserves an explicit qualified Claude pipeline output cap', async () => {
  fixture.configuredCap = 2048;
  await open('claude-code-cli');
  const pipeline = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'material-generate',
      invocationKey: 'explicit-cap',
      allowCreate: true,
    },
    { extraction: { slot: 'extraction', apiDefaults: { maxOutputTokens: 8000 } } },
    4096,
  );
  await pipeline.generateText({ user: 'owned source', maxOutputTokens: 1024 });
  expect(calls).toHaveLength(1);
  expect(calls[0].maxOutputTokens).toBe(1024);
});

it('does not replace an explicit role thinking choice with the automatic CLI default', async () => {
  await open('claude-code-cli');
  fixture.thinking = { level: 'high' };
  const capture = captureNativeOperation(
    {
      projectPath: fixture.home,
      runPlan: { planId: 'owned-plan' },
      roles: {
        extraction: { slot: 'extraction' },
      },
    },
    () => ({ ceilingTokens: 30000 }),
  );
  expect(
    readNativeOperationCapture(capture, fixture.home).roles.extraction.generation.thinking,
  ).toEqual({ level: 'high' });
  const pipeline = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'material-generate',
      invocationKey: 'explicit-thinking',
      allowCreate: true,
    },
    { extraction: { slot: 'extraction' } },
    4096,
  );
  await expect(pipeline.generateText({ user: 'owned source' })).rejects.toThrow(
    'cli-native-thinking-unsupported',
  );
  expect(calls).toHaveLength(0);
});

it('keeps HTTP role defaults and explicit overrides in the actual captured selection', () => {
  fixture.protocol = 'openai-compatible';
  const capture = captureNativeOperation(
    {
      projectPath: fixture.home,
      runPlan: { planId: 'owned-plan' },
      roles: {
        extraction: {
          slot: 'extraction',
          apiDefaults: { maxOutputTokens: 8000, generation: { temperature: 0.2 } },
        },
        authored: {
          slot: 'extraction',
          maxOutputTokens: 1024,
          generation: { temperature: 0.5 },
          apiDefaults: { maxOutputTokens: 8000, generation: { temperature: 0.2 } },
        },
      },
    },
    () => ({ ceilingTokens: 30000 }),
  );
  const roles = readNativeOperationCapture(capture, fixture.home).roles;
  expect(roles.extraction).toMatchObject({
    apiDefaultMaxOutputTokens: 8000,
    generation: { temperature: 0.2 },
  });
  expect(roles.extraction.maxOutputTokens).toBeUndefined();
  expect(roles.authored).toMatchObject({ maxOutputTokens: 1024, generation: { temperature: 0.5 } });
});

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  'places an actual %s native compaction and uses it after cold reopen without rewriting the transcript',
  async (protocol) => {
    let summarize = false;
    const producer: CliProviderAdapter['runTurn'] = async (input, callbacks) => {
      calls.push(input);
      callbacks.onVisibleRound(input.requestId + ':response');
      if (summarize) {
        expect(input.mode).toBe('text-only');
        expect(input.tools).toEqual([]);
        expect(input.messages.at(-1)?.content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'text',
              text: expect.stringContaining('owned old source'),
            }),
          ]),
        );
        return {
          text: 'Owned compacted fact: the clock is brass.',
          usage: { totalTokens: 5 },
          usageComplete: false,
        };
      }
      if (input.requestId === 'after-cold-compaction') {
        const text = JSON.stringify(input.messages);
        expect(text).toContain('Owned compacted fact');
        expect(text).not.toContain('owned old source');
      }
      return { text: 'owned normal reply', usage: { totalTokens: 3 }, usageComplete: true };
    };
    await open(protocol, '', producer);
    const turn = {
      projectPath: fixture.home,
      sessionId: 'owned-compaction-session',
      requestId: 'before-compaction',
      userContent: 'recent question',
      modelRef: { keyId: 'fixture-key', modelId: 'fixture-model' },
      permissionMode: 'readonly',
      tools: [],
      history: Array.from({ length: 24 }, (_, index) => [
        {
          role: 'user' as const,
          content:
            (index === 0 ? 'owned old source ' : 'owned history ') + 'brass clock '.repeat(500),
        },
        { role: 'assistant' as const, content: 'older response' },
      ]).flat(),
      abort: new AbortController().signal,
      onEvent: () => undefined,
    };
    expect(await host!.ports.runNativeTurn(turn, async () => ({ output: 'unused' }))).toMatchObject(
      { status: 'completed' },
    );
    const capture = captureNativeOperation(
      {
        projectPath: fixture.home,
        roles: {
          contextSummary: { slot: 'configured-default', apiDefaults: { maxOutputTokens: 4096 } },
        },
        runPlan: { planId: 'owned-maintenance' },
      },
      () => ({ ceilingTokens: 300000 }),
    );
    summarize = true;
    const result = await host!.ports.runNativeSessionCompaction!({
      projectPath: fixture.home,
      sessionId: turn.sessionId,
      requestId: 'owned-compaction',
      capture,
      validateSource: () => undefined,
      abort: new AbortController().signal,
    });
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed', changed: true });
    const replay = await host!.ports.runNativeSessionCompaction!({
      projectPath: fixture.home,
      sessionId: turn.sessionId,
      requestId: 'owned-compaction',
      capture,
      validateSource: () => undefined,
      abort: new AbortController().signal,
    });
    expect(replay).toEqual(result);
    expect(calls).toHaveLength(2);
    summarize = false;
    let db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record, '$.kind')='pi.compaction'",
          )
          .get(),
      ).toEqual({ count: 1 });
      expect(
        db
          .prepare(
            "SELECT record FROM entries WHERE json_extract(record, '$.kind')='pi.user' ORDER BY id LIMIT 1",
          )
          .get(),
      ).toMatchObject({ record: expect.stringContaining('owned old source') });
      const attempts = db
        .prepare(
          'SELECT phase,status,usage_json,summary_text_sha256,outcome_json FROM closure_pi_attempts ORDER BY rowid',
        )
        .all() as {
        phase: string;
        status: string;
        usage_json: string;
        summary_text_sha256: string;
        outcome_json: string;
      }[];
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toMatchObject({
        phase: 'compaction-summary',
        status: 'unknown',
        summary_text_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(JSON.parse(attempts[1].usage_json)).toEqual({ totalTokens: 5 });
      expect(JSON.parse(attempts[1].outcome_json).runBudget).toMatchObject({
        ceilingTokens: 300000,
        bound: { source: 'cli-observed' },
      });
      expect(JSON.parse(attempts[1].outcome_json).runBudget.budgetRef).not.toBe(
        JSON.parse(attempts[0].outcome_json).runBudget?.budgetRef,
      );
    } finally {
      db.close();
    }
    await host!.close();
    host = undefined;
    unregister?.();
    unregister = undefined;
    await open(protocol, '', producer);
    const continued = await host!.ports.runNativeTurn(
      {
        ...turn,
        requestId: 'after-cold-compaction',
        history: undefined,
        userContent: 'What is the clock made from?',
      },
      async () => ({ output: 'unused' }),
    );
    expect(continued, JSON.stringify(continued)).toMatchObject({ status: 'completed' });
    db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM closure_pi_compaction').get()).toEqual({
        count: 1,
      });
    } finally {
      db.close();
    }
  },
);
