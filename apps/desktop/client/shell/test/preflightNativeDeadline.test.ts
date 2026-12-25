import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  isCliProtocol,
  type CliProviderAdapter,
  type CliTurnInput,
  type NativeDialoguePorts,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const fixture = vi.hoisted(() => ({
  home: '',
  protocol: 'antigravity-cli' as ResolvedModel['protocol'],
  selectedModel: 'current-model',
  watchedProject: undefined as string | undefined,
  warn: vi.fn(),
  quit: vi.fn(),
  app: undefined as import('node:events').EventEmitter | undefined,
  route: undefined as NativeDialoguePorts['resolveExternalTurnMode'],
  handlers: new Map<string, unknown>(),
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => fixture.home,
    quit: fixture.quit,
  });
  fixture.app = app;
  return {
    ipcMain: { handle: (name: string, fn: unknown) => fixture.handlers.set(name, fn) },
    app,
    BrowserWindow: { getAllWindows: () => [] },
    safeStorage: { isEncryptionAvailable: () => false },
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const owned = { ...actual, homedir: () => fixture.home };
  return { ...owned, default: owned };
});
vi.mock('@closure/desktop-agent', { spy: true });
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: fixture.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('unexpected tool');
  },
}));
vi.mock('../main/ipc/projectIpc', () => ({
  setUnwatchProjectRunChecker: vi.fn(),
  consumeDeferredUnwatchHostClose: vi.fn(),
  getSenderWatchedProjectDir: (id: number) => (id === 1 ? fixture.watchedProject : undefined),
}));
vi.mock('../main/runtime/cliBridge/antigravityAdapter', () => ({
  installAntigravityCliAdapter: () => undefined,
}));
vi.mock('../main/runtime/cliBridge/claudeCode/adapter', () => ({
  installClaudeCodeCliAdapter: () => undefined,
}));
vi.mock('../main/runtime/modelGateway/modelResolution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/runtime/modelGateway/modelResolution')>()),
  resolveModel: (ref?: { keyId: string; modelId: string }) => ({
    ...(ref && ref.keyId !== 'default'
      ? ref
      : { keyId: 'current-key', modelId: fixture.selectedModel }),
    protocol: fixture.protocol,
    capability: 'text',
    cliExecutable: 'owned-no-process',
    ...(fixture.protocol === 'claude-code-cli' ? { configuredMaxOutputTokens: 2048 } : {}),
  }),
  resolveDefaultNativeModelRef: () => ({ keyId: 'current-key', modelId: fixture.selectedModel }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  ModelResolutionError: class extends Error {},
  resolveModel: (ref?: { keyId: string; modelId: string }) => ({
    ...(ref && ref.keyId !== 'default'
      ? ref
      : { keyId: 'current-key', modelId: fixture.selectedModel }),
    protocol: fixture.protocol,
    capability: 'text',
    cliExecutable: 'owned-no-process',
    ...(fixture.protocol === 'claude-code-cli' ? { configuredMaxOutputTokens: 2048 } : {}),
  }),
  enrichSlotAssignment: (assignment: unknown) => assignment,
  resolveDefaultNativeModelRef: () => ({ keyId: 'current-key', modelId: fixture.selectedModel }),
  handleGenerateText: () => {
    throw new Error('unexpected raw HTTP');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected raw HTTP');
  },
}));

import { registerAgentIpc, getAgentRuntime, acquireProjectRun } from '../main/ipc/agentIpc';
import { createWorkflowRuntime, setTaskSlotResolver } from '@closure/desktop-agent';
import { createWorkflowRuntime as realCreateWorkflowRuntime } from '../../../agent/src/runtime/workflow';
vi.mocked(createWorkflowRuntime).mockImplementation(
  (options: Parameters<typeof createWorkflowRuntime>[0]) => {
    if (options?.nativeDialogue?.resolveExternalTurnMode)
      fixture.route = options.nativeDialogue.resolveExternalTurnMode;
    return realCreateWorkflowRuntime(options);
  },
);
import {
  setAgyBridgeModeResolver,
  __clearBridgeSeamsForTest,
} from '../../../agent/src/agent/bridgeExecutor';
import { registerBuiltinTools } from '../../../agent/src/tool/builtin';
import { registry } from '../../../agent/src/tool/registry';
import { _setModelConfigDirForTest } from '../main/ipc/configIpc';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '../main/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '../main/runtime/cliBridge/providerRegistry';
import { __setNativeRoutingPortsForTest } from '../main/runtime/piDurable/nativeOneShotRouting';
import { createFileRunBudgetPlanStore } from '../main/runtime/piDurable/runPlanStore';
import { captureNativeAuthorOperation } from '../main/runtime/piDurable/nativeOperation';
import { SkillRegistry } from '../../../agent/src/skill/runtime/registry';
import { closeDb as closeAgentDb } from '../../../agent/src/agent/persistence';
import { generate } from '../../../agent/src/provider/ipc-provider';
import { logger as agentLogger } from '../../../agent/src/logger';
import {
  generateJudgedRecommendation,
  getOrLoadLatestMethodologyRecommendation,
  __clearMethodologyRecommendationCachesForTest,
} from '../../../agent/src/runtime/methodologyRecommendation';
import {
  generateResearchRecommendation,
  __clearResearchRecommendationCachesForTest,
} from '../../../agent/src/runtime/researchRecommendation';
import { rmBestEffort } from './rmBestEffort';

let host: ClosureDialogueHost | undefined, unregister: (() => void) | undefined;
const calls: CliTurnInput[] = [];
const httpCalls: GatewayDispatchCall[] = [];
let reply: (input: CliTurnInput) => Promise<string>;
let httpReply: (input: GatewayDispatchCall) => Promise<string>;
function writeOwnedProjectYaml(dir: string, rawRequirement?: string) {
  const doc = createEmptyProjectDocument('Owned', 'novel');
  doc.meta.id = 'owned-preflight-work';
  doc.meta.project_id = '00001';
  if (rawRequirement !== undefined) {
    doc.creative_brief = {
      ...(doc.creative_brief ?? {}),
      rawRequirement,
    } as typeof doc.creative_brief;
  }
  saveProject(dir, doc);
}
beforeEach(() => {
  vi.mocked(createWorkflowRuntime).mockImplementation(
    (options: Parameters<typeof createWorkflowRuntime>[0]) => {
      if (options?.nativeDialogue?.resolveExternalTurnMode)
        fixture.route = options.nativeDialogue.resolveExternalTurnMode;
      return realCreateWorkflowRuntime(options);
    },
  );
  fixture.home = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-preflight-deadline-')));
  calls.length = 0;
  httpCalls.length = 0;
  fixture.selectedModel = 'current-model';
  fixture.watchedProject = fixture.home;
  fixture.warn.mockClear();
  fixture.quit.mockClear();
  httpReply = async () => payload('methodology');
  allowPath(fixture.home);
  _setModelConfigDirForTest(join(fixture.home, 'model-config'));
  mkdirSync(join(fixture.home, '.closure'), { recursive: true });
  writeOwnedProjectYaml(fixture.home);
  writeFileSync(
    join(fixture.home, '.closure/run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      defaultPlanId: 'owned-plan',
      plans: { 'owned-plan': { ceilingTokens: 300000 } },
    }),
  );
  __clearMethodologyRecommendationCachesForTest();
  __clearResearchRecommendationCachesForTest();
});
afterEach(async () => {
  if (host) await host.close();
  host = undefined;
  vi.restoreAllMocks();
  unregister?.();
  unregister = undefined;
  __setNativeRoutingPortsForTest(undefined);
  _setModelConfigDirForTest(null);
  setTaskSlotResolver(undefined);
  __clearBridgeSeamsForTest();
  registry.__clearForTest();
  closeAgentDb(fixture.home);
  revokePath(fixture.home);
  rmBestEffort(fixture.home);
});
afterAll(() => {
  // Registration is once per file; keep its real handler until all cases finish.
  fixture.app?.removeAllListeners();
  fixture.handlers.clear();
  fixture.app = undefined;
});
function facts() {
  const db = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return db
      .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid')
      .all() as { status: string; usage_json: string; outcome_json: string }[];
  } finally {
    db.close();
  }
}
const payload = (kind: string) =>
  JSON.stringify(
    kind === 'methodology'
      ? { items: [{ name: 'four-causes-method', reason: 'Owned source is ready.' }] }
      : {
          suggestions: [
            {
              domain: 'history',
              point: 'Clock records',
              covered: false,
              reason: 'Check the source.',
            },
          ],
        },
  );
function delay(input: CliTurnInput, ms: number, result: string): Promise<string> {
  return new Promise((resolve, reject) => {
    input.signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(input.signal.reason);
    };
    const timer = setTimeout(() => {
      input.signal.removeEventListener('abort', onAbort);
      resolve(result);
    }, ms);
    input.signal.addEventListener('abort', onAbort, { once: true });
  });
}
async function setup(
  protocol: ResolvedModel['protocol'],
  producer?: CliProviderAdapter['runTurn'],
  parentRunPlan?: { planId: string },
  permissionMode: 'readonly' | 'suggest' = 'readonly',
) {
  fixture.protocol = protocol;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      if (isCliProtocol(protocol)) throw new Error('CLI must not use raw HTTP');
      expect(call.native.preparation).toBeDefined();
      await call.native.preparation!.assertCurrent();
      if (call.payload.ref.modelId === 'parent-model')
        return {
          model: 'parent-model',
          text: 'Owned parent complete',
          finishReason: 'stop',
          usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        };
      httpCalls.push(call);
      const text = await httpReply(call);
      call.native.onUsage?.({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      return {
        model: call.payload.ref.modelId,
        text,
        finishReason: 'stop',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      };
    },
  });
  if (!isCliProtocol(protocol)) {
    for (const [keyId, modelId] of [
      ['parent-key', 'parent-model'],
      ['current-key', 'current-model'],
    ])
      gateway.setModelHardLimits(keyId, modelId, {
        version: 1,
        provenance: 'owned-maintenance-http-bound',
        contextWindow: 200000,
        maxOutputTokens: 8192,
      });
  }
  if (isCliProtocol(protocol))
    unregister = registerCliProviderAdapter({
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
        thinkingLevels: [],
        outputTokenLimit: protocol === 'claude-code-cli',
      },
      discover: async () => ({ protocol, status: 'catalog', checkedAt: 1, models: [] }),
      runTurn: async (input, callbacks) => {
        callbacks.onUsage({ totalTokens: 5 }, input.requestId);
        callbacks.onVisibleRound(input.requestId);
        if (input.modelId === 'parent-model')
          return { text: 'Owned parent complete', usage: { totalTokens: 5 }, usageComplete: true };
        calls.push(input);
        if (producer) return producer(input, callbacks);
        expect(input.tools).toEqual([]);
        return { text: await reply(input), usage: { totalTokens: 5 }, usageComplete: true };
      },
    });
  const workId = {
    namespace: 'project' as const,
    workId: 'owned-preflight-work',
    registryId: '00001',
  };
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
    resolveWorkIdentity: () => workId,
    resolveWorkbenchIdentity: () => workId,
    resolveExternalTurnMode: (_ref, hasTools) =>
      isCliProtocol(protocol) ? (producer && hasTools ? 'closure-tools' : 'text-only') : undefined,
    qualifyExternalTurn: () => undefined,
  });
  __setNativeRoutingPortsForTest(host.ports);
  registerAgentIpc(() => null);
  const session = getAgentRuntime().createSession({
    projectPath: fixture.home,
    agentName: 'writer',
  });
  const parent = await host.ports.runNativeTurn(
    {
      projectPath: fixture.home,
      sessionId: session.id,
      requestId: 'owned-parent',
      modelRef: { keyId: 'parent-key', modelId: 'parent-model' },
      userContent: 'Owned source',
      permissionMode,
      tools: [],
      ...(parentRunPlan ? { runPlan: parentRunPlan } : {}),
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async () => {
      throw new Error('unexpected tool');
    },
  );
  expect(parent.status).toBe('completed');
  expect(fixture.route).toBeTypeOf('function');
  return session.id;
}
function invoke(
  kind: string,
  sessionId: string,
  controls: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  const input = { userPrompt: 'Owned source', fingerprint: `${kind}-owned` };
  const call = {
    generate,
    projectPath: fixture.home,
    sessionId,
    modelRef: { keyId: 'current-key', modelId: 'current-model' },
    resolveExternalTurnMode: fixture.route,
    ...controls,
  };
  return kind === 'methodology'
    ? generateJudgedRecommendation(input, ['four-causes-method'], call)
    : generateResearchRecommendation(input, call);
}

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  '%s completes both native precheck consumers beyond8s using the resolved main protocol',
  async (protocol) => {
    const sessionId = await setup(protocol);
    for (const kind of ['methodology', 'research']) {
      reply = (input) => delay(input, 9000, payload(kind));
      const started = Date.now();
      expect(await invoke(kind, sessionId)).toHaveLength(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(8900);
    }
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.protocol === protocol)).toBe(true);
    const rows = facts();
    expect(rows).toHaveLength(3);
    expect(rows.slice(1).map((row) => row.status)).toEqual(['settled', 'settled']);
    expect(rows.slice(1).map((row) => JSON.parse(row.usage_json))).toEqual([
      { totalTokens: 5 },
      { totalTokens: 5 },
    ]);
  },
  30_000,
);

it.each(['methodology', 'research'])(
  '%s explicit short timeout aborts the native call without retry or forged output',
  async (kind) => {
    const sessionId = await setup('antigravity-cli');
    reply = (input) => delay(input, 9000, payload(kind));
    expect(await invoke(kind, sessionId, { timeoutMs: 500 })).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(true);
    const rows = facts();
    expect(rows).toHaveLength(2);
    expect(rows[1].status).not.toBe('settled');
    expect(JSON.parse(rows[1].usage_json)).toEqual({ totalTokens: 5 });
  },
);

it.each(['methodology', 'research'])(
  '%s author Stop aborts native work and cannot start a successor',
  async (kind) => {
    const sessionId = await setup('claude-code-cli');
    reply = (input) => delay(input, 9000, payload(kind));
    const controller = new AbortController(),
      pending = invoke(kind, sessionId, { signal: controller.signal });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort(new DOMException('Author Stop', 'AbortError'));
    expect(await pending).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(true);
    expect(facts()).toHaveLength(2);
    expect(facts()[1].status).not.toBe('settled');
  },
);

it.each(['methodology', 'research'])(
  '%s refuses an in-flight revoked native source without service retry',
  async (kind) => {
    const sessionId = await setup('antigravity-cli', undefined, { planId: 'owned-plan' });
    reply = (input) => delay(input, 200, payload(kind));
    const pending = invoke(kind, sessionId);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const admitted = facts();
    expect(admitted).toHaveLength(2);
    expect(admitted[1].status).toBe('dispatching');
    const originalParentOutcome = JSON.parse(admitted[0].outcome_json);
    const originalOutcome = JSON.parse(admitted[1].outcome_json),
      originalHold = originalOutcome.runBudget;
    expect(originalParentOutcome.runBudget).toBeDefined();
    expect(originalHold).toBeDefined();
    expect(originalHold.budgetRef).toBe(originalParentOutcome.runBudget.budgetRef);
    expect(originalHold.ceilingTokens).toBe(300000);
    expect(originalHold.reservedTokens).toBeGreaterThan(0);
    await host!.ports.cancelNativeRun({
      projectPath: fixture.home,
      sessionId,
      reason: 'owned-source-revoked',
    });
    expect(await pending).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[0].tools).toEqual([]);
    expect(httpCalls).toHaveLength(0);
    const rows = facts();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(admitted[0]);
    // onUsage is only an observation: source revocation aborts the delayed reply before completion.
    expect(rows[1].status).toBe('aborted');
    expect(JSON.parse(rows[1].usage_json)).toEqual({ totalTokens: 5 });
    const outcome = JSON.parse(rows[1].outcome_json),
      hold = outcome.runBudget;
    expect(outcome.cliUsageComplete).toBe(false);
    expect(outcome.cliProviderCompletion).toBeUndefined();
    expect(hold.settledTokens).toBeUndefined();
    expect(hold.observedTokens).toBe(5);
    expect(hold.reservedTokens).toBe(originalHold.reservedTokens);
    expect(hold.budgetRef).toBe(originalHold.budgetRef);
    expect(hold.bound).toEqual(originalHold.bound);
    expect(hold.ceilingTokens).toBe(originalHold.ceilingTokens);
  },
);

it.each(['granted', 'denied'] as const)(
  'normal native workflow runs AGY zero-tool judgments with tool consent %s',
  async (consent) => {
    const sessionId = await setup('antigravity-cli', undefined, undefined, 'suggest');
    writeOwnedProjectYaml(fixture.home, 'A clockmaker investigates historical clock records.');
    const skill = join(fixture.home, '.closure/skills/four-causes-method');
    mkdirSync(skill, { recursive: true });
    writeFileSync(
      join(skill, 'SKILL.md'),
      '---\nname: four-causes-method\nkind: methodology\nproduces: story-premise\nallowed-tools: [creative_brief_update]\npermission: suggest\n---\nAsk the author.',
    );
    setTaskSlotResolver(() => ({ keyId: 'current-key', modelId: 'current-model' }));
    setAgyBridgeModeResolver(() =>
      consent === 'granted' ? { mode: 'bridge' } : { mode: 'off', reason: 'declined' },
    );
    registerBuiltinTools();
    const mainRoute = fixture.route!;
    const runtime = createWorkflowRuntime({
      generate,
      nativeDialogue: {
        ...host!.ports,
        resolveExternalTurnMode: (ref, hasTools) =>
          hasTools
            ? Promise.resolve(consent === 'granted' ? 'closure-tools' : 'text-only')
            : mainRoute(ref, false),
      },
    });
    reply = async (input) =>
      input.requestId.startsWith('oneshot:')
        ? payload(input.system.includes('方法论') ? 'methodology' : 'research')
        : 'Owned main reply';
    await runtime.streamMessage({
      sessionId,
      content: 'Consider these clock records.',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    const prechecks = calls.filter((input) => input.requestId.startsWith('oneshot:'));
    expect(prechecks).toHaveLength(2);
    expect(prechecks.every((input) => input.mode === 'text-only' && input.tools.length === 0)).toBe(
      true,
    );
    const note = runtime
      .getSession(sessionId)!
      .messages.find((message) => message.kind === 'session_state_note')!.content;
    expect(note).toContain('方法论推荐（判定）');
    expect(note).toContain('查证建议（真实性预检判定）');
    if (consent === 'denied') expect(calls.every((input) => input.tools.length === 0)).toBe(true);
    expect(facts().filter((row) => row.status === 'settled')).toHaveLength(4);
    if (consent === 'denied') {
      // Diagnose the separate normal stale pull: it has no originating session/source grant.
      const before = facts(),
        callCount = calls.length;
      const staleFingerprint = runtime.getSession(sessionId)!.methodologyRecFingerprint;
      writeOwnedProjectYaml(fixture.home, 'New material about a modern hospital.');
      expect(
        (await getAgentRuntime().getMethodologyRecommendation(fixture.home))?.fingerprint,
      ).toBe(staleFingerprint);
      expect(calls).toHaveLength(callCount);
      expect(facts()).toEqual(before);
    }
  },
);

async function staleFixture(protocol: ResolvedModel['protocol']) {
  const sessionId = await setup(protocol);
  writeOwnedProjectYaml(fixture.home, 'New material about historical clocks.');
  const skill = join(fixture.home, '.closure/skills/four-causes-method');
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, 'SKILL.md'),
    '---\nname: four-causes-method\nkind: methodology\nproduces: story-premise\nallowed-tools: [creative_brief_update]\npermission: suggest\n---\nAsk the author.',
  );
  reply = async () => payload('methodology');
  expect(await invoke('methodology', sessionId)).toHaveLength(1);
  await host!.ports.cancelNativeRun({
    projectPath: fixture.home,
    sessionId,
    reason: 'owned-old-source-cancelled',
  });
  const original = facts(),
    callsBefore = calls.length,
    recommendationFile = join(fixture.home, '.closure/methodology-recommendation.json');
  const before = readFileSync(recommendationFile);
  const read = fixture.handlers.get('agent:get-methodology-recommendation') as (
    event: unknown,
    path: string,
    id?: string,
  ) => Promise<{ fingerprint: string } | null>;
  const makeEvent = (senderId = 1) => {
    const mainFrame = { isDestroyed: () => false };
    return {
      sender: { id: senderId, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
  };
  return {
    sessionId,
    original,
    callsBefore,
    recommendationFile,
    before,
    read: (id = sessionId, senderId = 1) => read(makeEvent(senderId), fixture.home, id),
  };
}

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  '%s refreshes stale selection via a fresh main maintenance action without reviving the cancelled original',
  async (protocol) => {
    const f = await staleFixture(protocol);
    reply = (input) => delay(input, 100, payload('methodology'));
    expect((await f.read())?.fingerprint).toBe('methodology-owned');
    await vi.waitFor(() =>
      expect(getOrLoadLatestMethodologyRecommendation(fixture.home)?.fingerprint).not.toBe(
        'methodology-owned',
      ),
    );
    expect(calls.slice(f.callsBefore)).toHaveLength(1);
    expect(calls.at(-1)!.tools).toEqual([]);
    const after = facts();
    expect(after.slice(0, f.original.length)).toEqual(f.original);
    expect(after).toHaveLength(f.original.length + 1);
    expect(after.at(-1)!.status).toBe('settled');
    expect(JSON.parse(after.at(-1)!.usage_json)).toEqual({ totalTokens: 5 });
    const freshBudget = JSON.parse(after.at(-1)!.outcome_json).runBudget;
    expect(freshBudget).toMatchObject({ budgetRef: expect.any(String) });
    expect(
      f.original.map((row) => JSON.parse(row.outcome_json).runBudget?.budgetRef).filter(Boolean),
    ).not.toContain(freshBudget.budgetRef);
  },
);

it('keeps a schema-repair retry in one fresh operation with exact ordered history', async () => {
  const f = await staleFixture('antigravity-cli');
  let seen = 0;
  reply = async () => (++seen === 1 ? 'malformed native JSON' : payload('methodology'));
  expect((await f.read())?.fingerprint).toBe('methodology-owned');
  await vi.waitFor(() =>
    expect(getOrLoadLatestMethodologyRecommendation(fixture.home)?.fingerprint).not.toBe(
      'methodology-owned',
    ),
  );
  const maintenance = calls.slice(f.callsBefore);
  expect(maintenance).toHaveLength(2);
  expect(
    maintenance[1].messages.some(
      (message) => message.role === 'assistant' && message.content === 'malformed native JSON',
    ),
  ).toBe(true);
  expect(maintenance[1].messages.at(-1)?.role).toBe('user');
  expect(maintenance[1].messages.at(-1)?.content).toContain('你上次');
  expect(facts().slice(0, f.original.length)).toEqual(f.original);
  expect(facts()).toHaveLength(f.original.length + 2);
});

it.each(['stop', 'changed-source'] as const)(
  'stale maintenance %s cannot publish or spawn a successor and retains prior data/usage',
  async (negative) => {
    const f = await staleFixture('claude-code-cli');
    reply = (input) => delay(input, 200, payload('methodology'));
    expect((await f.read())?.fingerprint).toBe('methodology-owned');
    await vi.waitFor(() => expect(calls.length).toBe(f.callsBefore + 1));
    if (negative === 'stop') {
      const stop = fixture.handlers.get('agent:abort-run') as (
        event: unknown,
        id: string,
      ) => Promise<unknown>;
      const stopMainFrame = { isDestroyed: () => false };
      await stop(
        {
          sender: { id: 1, mainFrame: stopMainFrame, isDestroyed: () => false },
          senderFrame: stopMainFrame,
        },
        f.sessionId,
      );
    } else writeOwnedProjectYaml(fixture.home, 'An author changed the exact source.');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(readFileSync(f.recommendationFile)).toEqual(f.before);
    expect(calls).toHaveLength(f.callsBefore + 1);
    expect(facts().slice(0, f.original.length)).toEqual(f.original);
    expect(JSON.parse(facts().at(-1)!.usage_json)).toEqual({ totalTokens: 5 });
  },
);

it('declines an unassociated sender or wrong session without native admission or stale overwrite', async () => {
  const f = await staleFixture('antigravity-cli');
  expect(await f.read(f.sessionId, 99)).toBeNull();
  expect((await f.read('wrong-session'))?.fingerprint).toBe('methodology-owned');
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(calls).toHaveLength(f.callsBefore);
  expect(facts()).toEqual(f.original);
  expect(readFileSync(f.recommendationFile)).toEqual(f.before);
});

it('runs selected HTTP maintenance through actual native admission with the trusted hard bound', async () => {
  const f = await staleFixture('openai-compatible'),
    beforeCalls = httpCalls.length;
  expect((await f.read())?.fingerprint).toBe('methodology-owned');
  await vi.waitFor(() =>
    expect(getOrLoadLatestMethodologyRecommendation(fixture.home)?.fingerprint).not.toBe(
      'methodology-owned',
    ),
  );
  expect(httpCalls).toHaveLength(beforeCalls + 1);
  expect(calls).toHaveLength(0);
  const call = httpCalls.at(-1)!;
  expect(call.payload.request.maxTokens).toBe(4096);
  expect(call.payload.request.tools ?? []).toEqual([]);
  // Transport mode does not confer a native schema contract; the consumer parses
  // the JSON content returned through the production streaming carrier.
  expect(call.responseMode).toBe('stream');
  expect(call.native.preparation).toBeDefined();
  expect(facts().slice(0, f.original.length)).toEqual(f.original);
  expect(facts()).toHaveLength(f.original.length + 1);
  expect(facts().at(-1)!.status).toBe('settled');
  expect(JSON.parse(facts().at(-1)!.usage_json).totalTokens).toBe(5);
});

it('runs a newly selected HTTP model without a trusted hard bound using observational accounting', async () => {
  const f = await staleFixture('openai-compatible'),
    beforeCalls = httpCalls.length;
  fixture.selectedModel = 'unbound-model';
  expect((await f.read())?.fingerprint).toBe('methodology-owned');
  await vi.waitFor(() =>
    expect(getOrLoadLatestMethodologyRecommendation(fixture.home)?.fingerprint).not.toBe(
      'methodology-owned',
    ),
  );
  expect(httpCalls).toHaveLength(beforeCalls + 1);
  expect(calls).toHaveLength(0);
  expect(facts().slice(0, f.original.length)).toEqual(f.original);
  expect(facts()).toHaveLength(f.original.length + 1);
  expect(facts().at(-1)!.status).toBe('settled');
  expect(JSON.parse(facts().at(-1)!.outcome_json).runBudgetObservation).toMatchObject({
    reason: 'request-bound-unavailable',
  });
  expect(JSON.parse(facts().at(-1)!.usage_json).totalTokens).toBe(5);
});

it('runs HTTP maintenance with observational budget accounting when the trusted plan has no explicit multi-unit hard cap', async () => {
  const f = await staleFixture('openai-compatible'),
    beforeCalls = httpCalls.length;
  writeFileSync(
    join(fixture.home, '.closure/run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      defaultPlanId: 'owned-plan',
      plans: { 'owned-plan': { ceilingTokens: 1 } },
    }),
  );
  expect((await f.read())?.fingerprint).toBe('methodology-owned');
  await vi.waitFor(() =>
    expect(getOrLoadLatestMethodologyRecommendation(fixture.home)?.fingerprint).not.toBe(
      'methodology-owned',
    ),
  );
  expect(httpCalls).toHaveLength(beforeCalls + 1);
  expect(calls).toHaveLength(0);
  expect(facts().slice(0, f.original.length)).toEqual(f.original);
  expect(facts()).toHaveLength(f.original.length + 1);
  expect(facts().at(-1)!.status).toBe('settled');
  expect(JSON.parse(facts().at(-1)!.outcome_json).runBudget).toMatchObject({ ceilingTokens: 1 });
  expect(JSON.parse(facts().at(-1)!.usage_json).totalTokens).toBe(5);
});

it('executes a compiled instruction from an actual live native tool occurrence on the frozen author domain', async () => {
  let childResult:
    | Awaited<ReturnType<ReturnType<typeof createWorkflowRuntime>['executeSkill']>>
    | undefined;
  const requestId = 'owned-live-compiled-request';
  let parentPhysical: CliTurnInput | undefined, childPhysical: CliTurnInput | undefined;
  const sessionId = await setup('antigravity-cli', async (input, callbacks) => {
    expect(input.nativeReference.originalRequestId).toBe(input.requestId);
    if (input.nativeReference.originalRequestId !== requestId) {
      expect(parentPhysical).toBeDefined();
      expect(childPhysical).toBeUndefined();
      childPhysical = input;
      expect(input.nativeReference.conversationId).not.toBe(
        parentPhysical!.nativeReference.conversationId,
      );
      expect(input.nativeReference.taskId).not.toBe(parentPhysical!.nativeReference.taskId);
      expect(input.nativeReference.attemptId).not.toBe(parentPhysical!.nativeReference.attemptId);
      expect(input.mode).toBe('text-only');
      expect(input.system).not.toContain('方法论 skill（生成式提问程序）');
      expect(input.tools).toEqual([]);
      expect(input.messages.at(-1)?.content).toContain('Owned compiled instruction');
      return {
        text: 'Owned compiled child output',
        usage: { totalTokens: 5 },
        usageComplete: true,
      };
    }
    expect(parentPhysical).toBeUndefined();
    parentPhysical = input;
    expect(input.mode).toBe('closure-tools');
    expect(input.tools.map((tool) => tool.id)).toEqual(['execute_prompt']);
    const replies = await callbacks.onAssistant({
      id: 'owned-live-instruction-batch',
      text: '',
      boundary: 'assistant-round',
      toolCalls: [{ id: 'owned-instruction-call', name: 'execute_prompt', arguments: {} }],
    });
    expect(replies[0].isError, replies[0].output).toBe(false);
    expect(replies[0].output).toContain('Owned compiled child output');
    return { text: 'Owned author completion', usage: { totalTokens: 5 }, usageComplete: true };
  });
  const skillRegistry = new SkillRegistry();
  skillRegistry.register({
    format: 'manifest',
    name: 'owned-compiled-skill',
    description: 'Owned compiled instruction',
    location: join(fixture.home, 'skills-fixture'),
    entryPath: join(fixture.home, 'skills-fixture/skill.json'),
    prompt: 'Owned compiled instruction',
    workflowMode: 'workflow',
    assets: { references: [], scripts: [] },
    compiledPlan: {
      entryNodeId: 'instruction',
      nodes: [
        { id: 'instruction', type: 'instruction', content: 'Owned compiled instruction' },
        {
          id: 'author-checkpoint',
          type: 'ask_user',
          question: 'Review the owned instruction result.',
        },
        { id: 'finish', type: 'finish' },
      ],
      edges: [],
    },
  });
  const runtime = createWorkflowRuntime({ generate, nativeDialogue: host!.ports, skillRegistry });
  const beforeStandalone = facts();
  await expect(runtime.executeSkill('owned-compiled-skill', { sessionId })).rejects.toThrow(
    'native-skill-instruction:original-unavailable',
  );
  expect(facts()).toEqual(beforeStandalone);
  expect(calls).toHaveLength(0);
  const tools = [
    {
      id: 'execute_prompt',
      description: 'Execute the captured compiled instruction',
      parametersJson: { type: 'object', properties: {}, additionalProperties: false },
    },
  ];
  const store = createFileRunBudgetPlanStore(fixture.home, () => undefined);
  const operationCapture = captureNativeAuthorOperation(
    {
      projectPath: fixture.home,
      permissionMode: 'suggest',
      tools,
      roleToolCandidates: { 'skill-instruction': [] },
    },
    { planId: 'owned-plan' },
    (id) => store.resolve(id),
  );
  expect(operationCapture).toBeDefined();
  const outcome = await host!.ports.runNativeTurn(
    {
      projectPath: fixture.home,
      sessionId,
      requestId,
      modelRef: { keyId: 'current-key', modelId: 'current-model' },
      userContent: 'Run the owned compiled instruction',
      permissionMode: 'suggest',
      tools,
      runPlan: { planId: 'owned-plan' },
      operationCapture,
      maxRounds: 3,
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async (call) => {
      expect(call).toMatchObject({
        toolName: 'execute_prompt',
        callId: 'owned-instruction-call',
        callIndex: 0,
        sourceMessageId: expect.stringMatching(/^pi@\d+$/),
      });
      // The locator is taken from the actual committed callback, never from latest history.
      childResult = await runtime.executeSkill('owned-compiled-skill', {
        sessionId,
        abort: call.abort!,
        nativeTurnReference: {
          sessionId,
          originalRequestId: requestId,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          },
        },
      });
      expect(childResult.status).toBe('completed');
      return { output: childResult.outputs.join('\n') };
    },
  );
  expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'completed' });
  expect(childResult?.outputs).toContain('Owned compiled child output');
  expect(childResult?.skillRunState).toMatchObject({
    currentNodeId: 'author-checkpoint',
    nativeTurnReference: {
      sessionId,
      originalRequestId: requestId,
      toolOccurrence: { callId: 'owned-instruction-call', toolName: 'execute_prompt' },
    },
  });
  expect(calls).toHaveLength(2);
  expect(calls).toEqual([parentPhysical, childPhysical]);
  expect(parentPhysical!.nativeReference.originalRequestId).toBe(requestId);
  expect(childPhysical).toBeDefined();
  const rows = facts().slice(-2);
  expect(rows.map((row) => row.status)).toEqual(['settled', 'settled']);
  const budgets = rows.map((row) => JSON.parse(row.outcome_json).runBudget);
  expect(budgets[0].budgetRef).toBe(budgets[1].budgetRef);
});

it.each(['antigravity-cli', 'openai-compatible'] as const)(
  '%s rejects a real business session from a foreign project instead of guessing the current session',
  async (protocol) => {
    const f = await staleFixture(protocol),
      beforeHttpCalls = httpCalls.length;
    const foreign = join(fixture.home, 'foreign-project');
    mkdirSync(foreign);
    const other = getAgentRuntime().createSession({ projectPath: foreign, agentName: 'writer' });
    try {
      expect((await f.read(other.id))?.fingerprint).toBe('methodology-owned');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(calls).toHaveLength(f.callsBefore);
      expect(facts()).toEqual(f.original);
      expect(httpCalls).toHaveLength(beforeHttpCalls);
      expect(readFileSync(f.recommendationFile)).toEqual(f.before);
    } finally {
      closeAgentDb(foreign);
    }
  },
);

it.each(['antigravity-cli', 'openai-compatible'] as const)(
  '%s keeps stale data during an actual held project lease without admitting maintenance',
  async (protocol) => {
    const f = await staleFixture(protocol),
      beforeHttpCalls = httpCalls.length;
    const lease = acquireProjectRun(fixture.home, 'owned-other-run');
    if (!lease.ok) throw new Error('owned lease setup failed');
    try {
      expect((await f.read())?.fingerprint).toBe('methodology-owned');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(calls).toHaveLength(f.callsBefore);
      expect(facts()).toEqual(f.original);
      expect(httpCalls).toHaveLength(beforeHttpCalls);
      expect(readFileSync(f.recommendationFile)).toEqual(f.before);
    } finally {
      lease.release();
    }
  },
);

it('rejects late HTTP output when the requesting sender changes its registered project', async () => {
  const f = await staleFixture('openai-compatible'),
    beforeCalls = httpCalls.length;
  let release!: () => void;
  httpReply = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return payload('methodology');
  };
  expect((await f.read())?.fingerprint).toBe('methodology-owned');
  await vi.waitFor(() => expect(httpCalls).toHaveLength(beforeCalls + 1));
  fixture.watchedProject = join(fixture.home, 'another-watched-project');
  release();
  await vi.waitFor(() => expect(facts().at(-1)!.usage_json).not.toBeNull());
  expect(readFileSync(f.recommendationFile)).toEqual(f.before);
  expect(httpCalls).toHaveLength(beforeCalls + 1);
  expect(facts().slice(0, f.original.length)).toEqual(f.original);
  expect(JSON.parse(facts().at(-1)!.usage_json).totalTokens).toBe(5);
});
