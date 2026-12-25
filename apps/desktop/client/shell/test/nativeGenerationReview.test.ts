import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GenerationDelta, SessionMessage } from '@closure/desktop-agent';
import { generate } from '@closure/desktop-agent';
import { mapCliUsage } from '@closure/model-protocols';
import type { CliTurnInput, CliTurnCallbacks } from '@closure/shared-contracts';
import {
  applyCliLine,
  createCliTurnAccumulator,
  finishCliTurn,
} from '../../../../../packages/model-protocols/src/antigravityCli/events';
import { fakePoolEnv } from '../../../../../packages/model-protocols/test/antigravityCliFakes';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const { handle, dispatch, resolveModel, cliRun, fixtureHome } = vi.hoisted(() => ({
  handle: vi.fn(),
  dispatch: vi.fn(),
  resolveModel: vi.fn(),
  cliRun: vi.fn(),
  fixtureHome: { dir: '' },
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const owned = { ...actual, homedir: () => fixtureHome.dir || actual.tmpdir() };
  return { ...owned, default: owned };
});
vi.mock('../main/runtime/cliBridge/antigravityAdapter', () => ({
  installAntigravityCliAdapter: () => {
    // A finite, owned transport fixture, with no installation resolver or account discovery.
    registerCliProviderAdapter({
      protocol: 'antigravity-cli',
      capabilities: {
        text: true,
        streaming: true,
        closureTools: false,
        structuredOutput: false,
        vision: false,
        toolIsolation: 'verified',
        dynamicTools: 'unverified',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
      },
      discover: async () => ({
        protocol: 'antigravity-cli',
        status: 'ready',
        checkedAt: Date.now(),
        models: [],
      }),
      runTurn: (input, callbacks) => cliRun(input, callbacks),
    });
  },
}));
// Dedicated sign-in registration has its own lifecycle/owner integration tests.
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel,
  resolveDefaultNativeModelRef: () => ({ keyId: 'scripted', modelId: 'scripted' }),
  enrichSlotAssignment: (a: unknown) => a,
  handleGenerateText: () => {
    throw new Error('unexpected gateway I/O');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected gateway I/O');
  },
}));
// Keep the installed real registry, host, models wrapper and transactions. Only physical transport is scripted.
vi.mock('@closure/pi-runtime-host/runtime/piDurable/modelsGateway', async (original) => {
  const real = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway')>();
  return {
    ...real,
    createGatewayModels: (options: Parameters<typeof real.createGatewayModels>[0]) =>
      real.createGatewayModels({ ...options, gatewayDispatch: dispatch }),
  };
});
import { getAgentRuntime } from '../main/ipc/agentIpc/runLeaseRegistry';
import { registerAgentIpc } from '../main/ipc/agentIpc';
import {
  closeAllDialogueHosts,
  nativeDialoguePorts,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb as closeRegistryDb } from '@closure/storage-engine/db';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { closeDb as closeSessionDb } from '../../../agent/src/agent/persistence';
const root = mkdtempSync(join(tmpdir(), 'native-installed-generation-'));
fixtureHome.dir = join(root, 'home');
const project = join(root, 'project');
let sessionId: string;
beforeAll(async () => {
  vi.stubEnv('ORISON_PI_DIALOGUE', undefined);
  mkdirSync(fixtureHome.dir, { recursive: true });
  _setModelConfigDirForTest(join(root, 'model-config'));
  mkdirSync(join(project, '.closure'), { recursive: true });
  allowPath(project);
  ensureProject({ name: 'test', type: 'novel', localFingerprint: project, path: project });
  writeFileSync(
    join(project, 'project.yaml'),
    'meta:\n  id: work-test-1\n  name: test\n  type: novel\n  version: 1\nstoryboard: {}\n',
  );
  // These are scripted responder bounds, not estimates or a declaration about a real CLI provider.
  writeFileSync(
    join(project, '.closure', 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        scripted: {
          contextWindow: 100,
          maxOutputTokens: 100,
          provenance: 'scripted-responder',
          version: 1,
        },
      },
    }),
  );
  writeFileSync(
    join(project, '.closure', 'run-budget-plans.json'),
    JSON.stringify({ schemaVersion: 1, schema: 1, plans: { original: { ceilingTokens: 1000 } } }),
  );
  resolveModel.mockImplementation((ref) => ({
    ...ref,
    protocol: ref.modelId === 'cli' ? 'antigravity-cli' : 'anthropic-compatible',
    baseUrl: '',
    apiKey: '',
    capability: 'text',
    cliExecutable: 'scripted-owned-cli',
  }));
  registerAgentIpc(() => null);
  sessionId = getAgentRuntime().createSession({
    agentName: 'sister',
    projectPath: project,
    mode: 'suggest',
  }).id;
  dispatch.mockResolvedValue({
    text: 'parent accepted',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  });
  const parent = await nativeDialoguePorts.runNativeTurn(
    {
      sessionId,
      projectPath: project,
      userContent: 'original run',
      requestId: 'original-run',
      modelRef: { keyId: 'scripted', modelId: 'scripted' },
      tools: [],
      permissionMode: 'suggest',
      runPlan: { planId: 'original' },
      abort: new AbortController().signal,
      onEvent: () => {},
    },
    async () => {
      throw new Error('unexpected tool');
    },
  );
  expect(parent.status).toBe('completed');
});
afterAll(async () => {
  await closeAllDialogueHosts();
  closeSessionDb(project);
  closeRegistryDb();
  _setModelConfigDirForTest(null);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const message = (content: string): SessionMessage[] => [
  { id: content, role: 'user', content, createdAt: 1 },
];

describe('real installed agent generation through current native registry and host', () => {
  it('uses the registered session, real host and native ledger for JSON controls and signed history', async () => {
    dispatch.mockReset().mockImplementation(async (_call: GatewayDispatchCall) => ({
      text: 'installed answer',
      reasoning: 'installed reasoning',
      reasoningSignature: 'installed-signature',
      usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
    }));
    const result = await generate(
      message('installed question'),
      'system',
      [],
      new AbortController().signal,
      {
        sessionId,
        modelRef: { keyId: 'scripted', modelId: 'scripted' },
        thinking: { level: 'custom', custom: '1024' },
        temperature: 0.4,
        cacheControl: true,
      },
    );
    expect(result).toMatchObject({
      content: 'installed answer',
      reasoning: 'installed reasoning',
      reasoningSignature: 'installed-signature',
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0]).toMatchObject({
      responseMode: 'json',
      onDelta: undefined,
      payload: {
        request: {
          thinking: { level: 'custom', custom: '1024' },
          temperature: 0.4,
          cacheControl: true,
        },
      },
    });
    const signed: SessionMessage[] = [
      {
        id: 'signed-history',
        role: 'assistant',
        content: result.content,
        reasoning: result.reasoning,
        reasoningSignature: result.reasoningSignature,
        createdAt: 2,
      },
      ...message('next question'),
    ];
    await generate(signed, 'system', [], new AbortController().signal, {
      sessionId,
      modelRef: { keyId: 'scripted', modelId: 'scripted' },
    });
    expect(dispatch.mock.calls[1][0].payload.request.messages).toContainEqual({
      role: 'assistant',
      content: 'installed answer',
      reasoning_content: 'installed reasoning',
      reasoningSignature: 'installed-signature',
    });
    const db = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'), {
      readonly: true,
    });
    expect(
      db.prepare("SELECT count(*) AS n FROM closure_pi_attempts WHERE status='settled'").get(),
    ).toEqual({ n: 3 });
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM closure_pi_session_map WHERE map_kind='oneshot' AND parent_business_id=?",
        )
        .get(sessionId),
    ).toEqual({ n: 2 });
    db.close();
  });

  async function runOwnedFakeCliTextTurn(
    deps: ReturnType<typeof fakePoolEnv>['deps'],
    input: CliTurnInput,
    callbacks?: CliTurnCallbacks,
  ) {
    const proc = deps.spawn('scripted-owned-cli', ['-p', '--output-format', 'stream-json'], {
      cwd: input.projectPath ?? project,
      env: {},
    });
    return new Promise<{
      text: string;
      usage: ReturnType<typeof mapCliUsage>;
      usageComplete: boolean;
    }>((resolve, reject) => {
      let settled = false;
      let acc = createCliTurnAccumulator();
      const abortTurn = () => {
        if (settled) return;
        settled = true;
        proc.kill();
        reject(Object.assign(new Error('CLI turn aborted'), { name: 'AbortError' }));
      };
      if (input.signal?.aborted) {
        abortTurn();
        return;
      }
      input.signal?.addEventListener('abort', abortTurn, { once: true });
      proc.onStdoutLine((line) => {
        if (settled) return;
        const step = applyCliLine(acc, line);
        acc = step.acc;
        if (step.effect?.textDelta) callbacks?.onDelta('text', step.effect.textDelta);
        if (!acc.result) return;
        settled = true;
        input.signal?.removeEventListener('abort', abortTurn);
        proc.endStdin();
        const outcome = finishCliTurn(acc);
        if (outcome.kind !== 'success') {
          reject(new Error(outcome.kind === 'error' ? outcome.message : outcome.kind));
          return;
        }
        resolve({
          text: outcome.text,
          usage: mapCliUsage(outcome.usage),
          usageComplete: outcome.sawStepUsage,
        });
      });
      proc.onExit(() => {
        if (settled) return;
        settled = true;
        input.signal?.removeEventListener('abort', abortTurn);
        reject(new Error('CLI process exited unanswered'));
      });
      void proc.writeLine(
        JSON.stringify({
          role: 'user',
          content: input.messages
            .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
            .join('\n'),
        }),
      );
    });
  }

  it.each([undefined, 'dialogue', 'background'] as const)(
    'CLI text %s preserves one native attempt and its admitted absolute deadline, visible limit and usage',
    async (lane) => {
      const env = fakePoolEnv((proc) => {
        proc.responder = () =>
          proc.scriptSuccessTurn('CLI answer', { input: 5, output: 6, thinking: 2, cache_read: 3 });
      });
      dispatch.mockReset();
      cliRun
        .mockReset()
        .mockImplementation(async (input: CliTurnInput, callbacks: CliTurnCallbacks) => {
          callbacks.onVisibleRound('owned-response-1');
          return runOwnedFakeCliTextTurn(env.deps, input, callbacks);
        });
      const deltas: GenerationDelta[] = [];
      const result = await generate(
        message(`CLI ${lane}`),
        'system',
        [],
        new AbortController().signal,
        {
          sessionId,
          ...(lane !== undefined ? { lane } : {}),
          modelRef: { keyId: 'scripted', modelId: 'cli' },
          onDelta: (d) => deltas.push(d),
        },
      );
      expect(result).toMatchObject({
        content: 'CLI answer',
        usage: {
          promptTokens: 5,
          completionTokens: 6,
          totalTokens: 11,
          thinkingTokens: 2,
          cacheReadTokens: 3,
        },
      });
      expect(env.spawns).toHaveLength(1);
      const admitted = cliRun.mock.calls[0][0] as CliTurnInput;
      expect(admitted.budget).toMatchObject({
        mode: 'cli-observed',
        maxVisibleRounds: 1,
        softTokenLimit: 1000,
      });
      expect(admitted.budget.deadlineMs).toBeGreaterThan(Date.now());
      expect(admitted.budget.deadlineMs).toBeLessThanOrEqual(Date.now() + 5 * 60 * 60_000);
      expect(admitted.nativeReference.originalRequestId).toMatch(/^oneshot:/);
      expect(admitted).toMatchObject({
        keyId: 'scripted',
        modelId: 'cli',
        projectPath: project,
        mode: 'text-only',
      });
      expect(env.spawns[0].stdinEnded).toBe(true);
      expect(deltas.map((d) => d.delta).join('')).toBe('CLI answer');
      expect(cliRun).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      const db = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'), {
        readonly: true,
      });
      const row = db
        .prepare(
          "SELECT outcome_json FROM closure_pi_attempts WHERE model_id='cli' AND status='settled' ORDER BY rowid DESC LIMIT 1",
        )
        .get() as { outcome_json: string };
      expect(admitted.budget.reservationTokens).toBe(125);
      const stored = db
        .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
        .get(admitted.requestId) as { binding_json: string };
      const controls = JSON.parse(
        JSON.parse(stored.binding_json).authority.revisions['closure.turn-controls'],
      );
      expect(controls.cliBudget).toMatchObject({
        mode: 'cli-observed',
        deadlineMs: admitted.budget.deadlineMs,
        maxVisibleRounds: admitted.budget.maxVisibleRounds,
        softTokenLimit: admitted.budget.softTokenLimit,
      });
      expect(JSON.parse(row.outcome_json).runBudget).toMatchObject({
        ceilingTokens: 1000,
        reservedTokens: admitted.budget.reservationTokens,
        settledTokens: 11,
      });
      db.close();
    },
  );

  it('CLI text cancellation terminates its owned fake process and retains the native unknown attempt', async () => {
    const env = fakePoolEnv();
    dispatch.mockReset();
    cliRun
      .mockReset()
      .mockImplementation(async (input: CliTurnInput) => runOwnedFakeCliTextTurn(env.deps, input));
    const controller = new AbortController();
    const pending = generate(message('cancel CLI'), 'system', [], controller.signal, {
      sessionId,
      lane: 'dialogue',
      modelRef: { keyId: 'scripted', modelId: 'cli' },
    });
    const rejected = expect(pending).rejects.toThrow(/aborted|unanswered/);
    await vi.waitFor(() => expect(env.spawns).toHaveLength(1));
    controller.abort();
    await rejected;
    await vi.waitFor(() => expect(env.spawns[0].killed).toBe(true));
    const db = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'), {
      readonly: true,
    });
    expect(
      db.prepare("SELECT count(*) AS n FROM closure_pi_attempts WHERE status='aborted'").get(),
    ).toEqual({ n: 1 });
    const row = db
      .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE status='aborted'")
      .get() as { outcome_json: string };
    const admitted = cliRun.mock.calls[0][0] as CliTurnInput;
    expect(admitted.budget.reservationTokens).toBe(125);
    expect(JSON.parse(row.outcome_json).runBudget).toMatchObject({
      ceilingTokens: 1000,
      reservedTokens: admitted.budget.reservationTokens,
    });
    db.close();
    expect(readFileSync(join(project, '.closure', 'model-hard-limits.json'), 'utf8')).toContain(
      'scripted-responder',
    );
  });
});
