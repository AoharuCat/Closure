import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  type CliProtocol,
  type CliTurnInput,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { addMessageAwaited, type SessionMessage } from '@closure/desktop-agent';

const fixture = vi.hoisted(() => ({
  home: '',
  protocol: 'antigravity-cli' as ResolvedModel['protocol'],
  handlers: new Map<string, unknown>(),
  quit: vi.fn(),
  app: undefined as import('node:events').EventEmitter | undefined,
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
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('unexpected tool');
  },
}));
vi.mock('../main/runtime/cliBridge/antigravityAdapter', () => ({
  installAntigravityCliAdapter: () => undefined,
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter', () => ({
  installClaudeCodeCliAdapter: () => undefined,
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  ModelResolutionError: class extends Error {},
  resolveModel: (ref?: { keyId: string; modelId: string }) => ({
    ...(ref && ref.keyId !== 'default'
      ? ref
      : { keyId: 'current-key', modelId: 'current-summary' }),
    protocol: fixture.protocol,
    capability: 'text',
    cliExecutable: 'owned-no-process',
    ...(fixture.protocol === 'claude-code-cli' ? { configuredMaxOutputTokens: 2048 } : {}),
  }),
  enrichSlotAssignment: (assignment: unknown) => assignment,
  resolveDefaultNativeModelRef: () => ({ keyId: 'current-key', modelId: 'current-summary' }),
  handleGenerateText: () => {
    throw new Error('unexpected raw HTTP');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected raw HTTP');
  },
}));

import { registerAgentIpc } from '../main/ipc/agentIpc';
import { getAgentRuntime } from '../main/ipc/agentIpc/runLeaseRegistry';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import * as nativeRouting from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { closeDb as closeAgentDb } from '../../../agent/src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';

let host: ClosureDialogueHost | undefined;
let unregister: (() => void) | undefined;
const calls: (CliTurnInput | GatewayDispatchCall)[] = [];
let summary: () => Promise<string>;
beforeEach(() => {
  fixture.home = mkdtempSync(join(tmpdir(), 'manual-native-compaction-'));
  calls.length = 0;
  fixture.quit.mockClear();
  allowPath(fixture.home);
  _setModelConfigDirForTest(join(fixture.home, 'model-config'));
  mkdirSync(join(fixture.home, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      defaultPlanId: 'current-plan',
      plans: { 'current-plan': { ceilingTokens: 300000 } },
    }),
  );
  summary = async () =>
    '## Conversation Summary\n- Author chose the clockmaker; preserve the ending.';
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (host) await host.close();
  host = undefined;
  unregister?.();
  unregister = undefined;
  __setNativeRoutingPortsForTest(undefined);
  _setModelConfigDirForTest(null);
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
  const db = new Database(
    join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    { readonly: true },
  );
  try {
    return {
      attempts: db
        .prepare(
          'SELECT conversation_id,status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid',
        )
        .all() as { conversation_id: string; status: string; outcome_json: string }[],
      maps: db
        .prepare(
          'SELECT business_id,conversation_id,parent_business_id FROM closure_pi_session_map ORDER BY rowid',
        )
        .all() as {
        business_id: string;
        conversation_id: string;
        parent_business_id: string | null;
      }[],
      authority: db.prepare('SELECT * FROM closure_pi_authority ORDER BY rowid').all() as Record<
        string,
        unknown
      >[],
    };
  } finally {
    db.close();
  }
}
async function setup(protocol: ResolvedModel['protocol'], withCurrentBound = true) {
  fixture.protocol = protocol;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      calls.push(call);
      if (call.payload.ref.modelId === 'old-dialogue') throw new Error('old-provider-failed');
      return {
        model: call.payload.ref.modelId,
        text: await summary(),
        finishReason: 'stop',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      };
    },
  });
  gateway.setModelHardLimits('old-key', 'old-dialogue', {
    version: 1,
    provenance: 'owned-manual-http',
    contextWindow: 200000,
    maxOutputTokens: 8192,
  });
  if (withCurrentBound)
    gateway.setModelHardLimits('current-key', 'current-summary', {
      version: 1,
      provenance: 'owned-manual-http',
      contextWindow: 200000,
      maxOutputTokens: 8192,
    });
  if (protocol !== 'openai-compatible') {
    const adapterCapabilities = {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: true,
      vision: false,
      toolIsolation: 'verified' as const,
      dynamicTools: 'live' as const,
      roundLimit: 'provider' as const,
      usage: 'turn' as const,
      exactResume: false,
      thinkingLevels: [],
      outputTokenLimit: protocol === 'claude-code-cli',
    };
    const runTurn = async (
      input: CliTurnInput,
      callbacks: Parameters<
        NonNullable<Parameters<typeof registerCliProviderAdapter>[0]['runTurn']>
      >[1],
    ) => {
      calls.push(input);
      callbacks.onUsage({ totalTokens: 5 }, input.requestId);
      if (input.modelId === 'old-dialogue') throw new Error('old-provider-failed');
      callbacks.onVisibleRound(input.requestId);
      return { text: await summary(), usage: { totalTokens: 5 }, usageComplete: true };
    };
    unregister = registerCliProviderAdapter({
      protocol: protocol as CliProtocol,
      capabilities: adapterCapabilities,
      discover: async () => ({
        protocol: protocol as CliProtocol,
        status: 'catalog',
        checkedAt: 1,
        models: [],
      }),
      prepareTurn: async () => ({
        qualification: adapterCapabilities,
        assertCurrent: async () => undefined,
        run: runTurn,
        close: async () => undefined,
      }),
      runTurn,
    });
  }
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
    resolveExternalTurnMode: () => 'text-only',
    qualifyExternalTurn: () => undefined,
  });
  __setNativeRoutingPortsForTest(host.ports);
  registerAgentIpc(() => null);
  expect(fixture.app?.listeners('will-quit')).toHaveLength(1);
  const runtime = getAgentRuntime();
  const session = runtime.createSession({ projectPath: fixture.home, agentName: 'writer' });
  for (let index = 0; index < 20; index++)
    await addMessageAwaited(session.id, {
      id: `source-${index}`,
      createdAt: index + 1,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content:
        index === 0
          ? 'Author chose the clockmaker; preserve the ending.'
          : `Owned source ${index}: ` + 'brass clock '.repeat(1500),
    } as SessionMessage);
  const old = await host.ports.runNativeTurn(
    {
      projectPath: fixture.home,
      sessionId: session.id,
      requestId: 'old-failed-turn',
      modelRef: { keyId: 'old-key', modelId: 'old-dialogue' },
      userContent: 'Old author turn',
      history: session.messages.map((message) =>
        message.role === 'user'
          ? { role: 'user' as const, content: message.content }
          : { role: 'assistant' as const, content: message.content },
      ),
      permissionMode: 'readonly',
      tools: [],
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async () => ({ output: 'unused' }),
  );
  expect(old.status).toBe('error');
  await host.ports.cancelNativeRun({
    projectPath: fixture.home,
    sessionId: session.id,
    reason: 'old-author-cancelled',
  });
  const rawCompact = fixture.handlers.get('agent:compact-session') as (
    event: unknown,
    id: string,
  ) => Promise<{ ok: boolean; compactedCount?: number; reason?: string; detail?: string }>;
  const mainFrame = { isDestroyed: () => false };
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  const compact = (ev: unknown, id: string) =>
    rawCompact(
      ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
        ? ev
        : mainEvent,
      id,
    );
  const oldFacts = facts();
  return {
    runtime,
    session,
    compact,
    old: oldFacts.attempts,
    oldAuthority: oldFacts.authority,
    jsonl: join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'sessions', `${session.id}.jsonl`),
  };
}

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  'runs a fresh %s maintenance action on a cancelled old source without reviving its held attempt',
  async (protocol) => {
    const f = await setup(protocol);
    const outcome = await f.compact({}, f.session.id);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
    expect(f.runtime.getSession(f.session.id)!.messages).toHaveLength(20);
    expect(f.runtime.getSession(f.session.id)!.messages[0].content).toContain(
      'preserve the ending',
    );
    const after = facts();
    expect(after.attempts.slice(0, f.old.length)).toEqual(f.old);
    const original = after.maps.find((row) => row.business_id === f.session.id)!;
    expect(after.maps).toHaveLength(1);
    const active = after.authority.find(
      (row) => row.scope === 'conversation' && row.scope_id === original.conversation_id,
    )!;
    const old = f.oldAuthority.find(
      (row) => row.scope === 'conversation' && row.scope_id === original.conversation_id,
    )!;
    expect(active.cancel_generation).toBe(old.cancel_generation); // Fresh explicit action, never revive the cancelled old grant.
    expect(active.input_revision).toBeGreaterThan(old.input_revision as number);
    const summaryAttempt = after.attempts.at(-1)!;
    expect(summaryAttempt.conversation_id).toBe(original.conversation_id);
    expect(JSON.parse(summaryAttempt.outcome_json).runBudget.budgetRef).not.toBe(
      JSON.parse(f.old[0].outcome_json).runBudget?.budgetRef,
    );
    expect((calls.at(-1) as CliTurnInput).modelId).toBe('current-summary');
  },
);

it('refuses the retired Codex CLI before starting manual maintenance', async () => {
  await expect(setup('codex-cli')).rejects.toThrow('codex-cli-retired-manual-reselect');
  expect(calls).toEqual([]);
});

it('runs HTTP compaction without registered hard limits as an observational estimate', async () => {
  const f = await setup('openai-compatible', false);
  expect(await f.compact({}, f.session.id)).toMatchObject({ ok: true });
  expect(calls).toHaveLength(2);
  expect(f.runtime.getSession(f.session.id)!.messages[0].content).toContain('preserve the ending');
  const after = facts();
  expect(after.attempts.slice(0, f.old.length)).toEqual(f.old);
  const summaryAttempt = after.attempts.at(-1)!;
  expect(summaryAttempt.status).toBe('settled');
  expect(JSON.parse(summaryAttempt.outcome_json)).toMatchObject({
    runBudgetObservation: { reason: 'request-bound-unavailable' },
  });
  expect(JSON.parse(summaryAttempt.outcome_json).runBudget).toBeUndefined();
});

it('runs configured HTTP compaction through the same fresh native operation and trusted bound', async () => {
  const f = await setup('openai-compatible');
  expect(await f.compact({}, f.session.id)).toMatchObject({ ok: true });
  const call = calls.at(-1) as GatewayDispatchCall;
  expect(
    call.payload.request.maxTokens,
    JSON.stringify({
      request: call.payload.request,
      native: call.native,
      attempt: facts().attempts.at(-1),
    }),
  ).toBe(4096);
  expect(facts().attempts.slice(0, f.old.length)).toEqual(f.old);
});

it('refuses an empty native HTTP summary without falling back to business truncation', async () => {
  const f = await setup('openai-compatible');
  const before = readFileSync(f.jsonl);
  summary = async () => ' \n';
  expect(await f.compact({}, f.session.id)).toMatchObject({
    ok: false,
    reason: 'native-compaction-refused',
  });
  expect(calls).toHaveLength(2);
  expect(facts().attempts.slice(0, f.old.length)).toEqual(f.old);
  expect(f.runtime.getSession(f.session.id)!.messages).toHaveLength(20);
  expect(readFileSync(f.jsonl)).toEqual(before);
});

it('refuses a changed author-selected source after model I/O without overwriting its context', async () => {
  const f = await setup('antigravity-cli');
  const before = readFileSync(f.jsonl);
  summary = async () => {
    f.runtime.getSession(f.session.id)!.messages[0].content = 'A newer author source';
    return 'must not publish';
  };
  expect(await f.compact({}, f.session.id)).toMatchObject({
    ok: false,
    reason: 'native-compaction-refused',
    detail: 'native-manual-compaction-source-stale',
  });
  expect(f.runtime.getSession(f.session.id)!.messages).toHaveLength(20);
  expect(f.runtime.getSession(f.session.id)!.contextState?.compactionCount ?? 0).toBe(0);
  expect(readFileSync(f.jsonl)).toEqual(before);
});

it('honors a new normal Stop during maintenance and keeps the previous context intact', async () => {
  const f = await setup('antigravity-cli');
  const before = readFileSync(f.jsonl);
  const stop = fixture.handlers.get('agent:abort-run') as (
    event: unknown,
    id: string,
  ) => Promise<unknown>;
  const stopMainFrame = { isDestroyed: () => false };
  summary = async () => {
    await stop(
      {
        sender: { id: 1, mainFrame: stopMainFrame, isDestroyed: () => false },
        senderFrame: stopMainFrame,
      },
      f.session.id,
    );
    return 'must not publish';
  };
  expect(await f.compact({}, f.session.id)).toMatchObject({
    ok: false,
    reason: 'error',
  });
  expect(f.runtime.getSession(f.session.id)!.messages).toHaveLength(20);
  expect(readFileSync(f.jsonl)).toEqual(before);
});

it('preserves the original summary provider failure instead of labelling owned shutdown as author Stop', async () => {
  const f = await setup('antigravity-cli');
  const before = readFileSync(f.jsonl);
  summary = async () => {
    throw new Error('owned original summary transport failure');
  };
  expect(await f.compact({}, f.session.id)).toEqual({
    ok: false,
    reason: 'native-compaction-refused',
    detail: 'owned original summary transport failure',
  });
  expect(f.runtime.getSession(f.session.id)!.messages).toHaveLength(20);
  expect(readFileSync(f.jsonl)).toEqual(before);
  const db = new Database(
    join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    { readonly: true },
  );
  try {
    expect(db.prepare('SELECT status,error FROM closure_pi_manual_compactions').get()).toEqual({
      status: 'error',
      error: 'owned original summary transport failure',
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM closure_pi_compaction').get()).toEqual({
      count: 0,
    });
    const current = db
      .prepare('SELECT status,usage_json FROM closure_pi_attempts ORDER BY rowid DESC LIMIT 1')
      .get() as { status: string; usage_json: string };
    expect(JSON.parse(current.usage_json)).toEqual({ totalTokens: 5 });
  } finally {
    db.close();
  }
});

// A role override is captured by the real main factory, not passed as a fabricated operation grant.
it.each([6144, 9000])(
  'keeps explicit HTTP summary role output %i ahead of the API default and behind its trusted bound',
  async (cap) => {
    const capture = nativeRouting.captureRoutedNativeOperation;
    vi.spyOn(nativeRouting, 'captureRoutedNativeOperation').mockImplementation((input) =>
      capture({
        ...input,
        roles: {
          ...input.roles,
          contextSummary: { ...input.roles.contextSummary, maxOutputTokens: cap },
        },
      }),
    );
    const f = await setup('openai-compatible');
    const before = readFileSync(f.jsonl);
    expect((await f.compact({}, f.session.id)).ok).toBe(cap <= 8192);
    if (cap <= 8192) {
      const call = calls.at(-1) as GatewayDispatchCall;
      expect(call.payload.request.maxTokens).toBe(cap);
      expect(facts().attempts.at(-1)!.status).toBe('settled');
    } else {
      expect(calls).toHaveLength(1);
      expect(facts().attempts).toEqual(f.old);
      expect(readFileSync(f.jsonl)).toEqual(before);
      expect(f.runtime.getSession(f.session.id)!.messages).toHaveLength(20);
    }
    expect(facts().attempts.slice(0, f.old.length)).toEqual(f.old);
  },
);
