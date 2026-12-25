import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import type { SubmissionRecord } from '@earendil-works/pi-durable';
import type {
  ModelConfig,
  ModelRef,
  PiNativeOneShotInput,
  PiNativeOneShotResult,
  ResolvedModel,
  TextGenerationResponse,
  VisionCanaryResult,
} from '@closure/shared-contracts';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  watched: new Map<number, string>(),
  readConfig: vi.fn(),
  resolveModel: vi.fn<(ref: ModelRef) => ResolvedModel>(),
  rawGateway: vi.fn(async (): Promise<never> => {
    throw new Error('unqualified raw gateway dispatch');
  }),
  rawSdk: vi.fn(async (): Promise<never> => {
    throw new Error('unqualified raw SDK dispatch');
  }),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (channel: string, handler: unknown) => mocks.handlers.set(channel, handler) },
  clipboard: { writeImage: vi.fn() },
  nativeImage: {},
}));
vi.mock('../../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: mocks.readConfig,
  readResearchNetConfig: vi.fn(),
  writeResearchNetConfig: vi.fn(),
}));
vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: mocks.resolveModel,
  handleGenerateText: mocks.rawGateway,
  handleGenerateTextStream: mocks.rawGateway,
  ModelResolutionError: class ModelResolutionError extends Error {},
}));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (original) => ({
  ...(await original<typeof import('../../main/runtime/modelGateway/modelResolution')>()),
  resolveModel: mocks.resolveModel,
}));
vi.mock('@closure/model-protocols', async (original) => ({
  ...(await original<typeof import('@closure/model-protocols')>()),
  generateText: mocks.rawSdk,
  generateTextStream: mocks.rawSdk,
}));
vi.mock('../../main/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: (id: number) => mocks.watched.get(id),
}));
vi.mock('../../main/research/docParserConfigV2', () => ({
  readDocParserConfig: vi.fn(),
  writeDocParserConfig: vi.fn(),
  probeDocParser: vi.fn(),
}));
vi.mock('../../main/research/searchConfig', () => ({
  readSearchConfig: vi.fn(),
  readSearchConfigForView: vi.fn(),
  writeSearchConfig: vi.fn(),
}));
vi.mock('../../main/research/researchSession', () => ({ setResearchSessionAllowlist: vi.fn() }));
vi.mock('../../main/ipc/toolHandlers/fetchHandlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/ipc/toolHandlers/fetchHandlers')>()),
  researchFetchAllowlist: vi.fn(),
}));
vi.mock('../../main/research/renderCapture', () => ({
  pruneMediaDirBestEffort: vi.fn(),
  captureRenderedPage: async () => {
    throw new Error('native canary must not render or fetch');
  },
}));
vi.mock('../../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { registerResearchConfigIpc } from '../../main/ipc/researchConfigIpc';
import { allowPath, revokePath } from '../../main/core/pathGuard';
import {
  CANARY_EXPECTED_CHAR,
  CANARY_IMAGE_B64,
  CANARY_PROMPT,
  canaryProbeVision,
  type VisionCanaryNativeContext,
} from '../../main/research/visionAnalysis';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '../../main/runtime/piDurable/modelsGateway';
import { __setNativeRoutingPortsForTest } from '../../main/runtime/piDurable/nativeOneShotRouting';
import { createFileRunBudgetPlanStore } from '../../main/runtime/piDurable/runPlanStore';
import * as registry from '../../main/runtime/piDurable/dialogueHostRegistry';
import { rmBestEffort } from './piDurableFixture';

// Installed native/SQLite path; only sender lookup, configured model identity and physical transport are fixtures.
const root = mkdtempSync(join(tmpdir(), 'native-vision-canary-'));
const model: ModelRef = { keyId: 'canary-native-key', modelId: 'gpt-4o-mini' };
const config: ModelConfig = {
  keys: [
    {
      id: model.keyId,
      name: 'Offline canary transport',
      protocol: 'openai-compatible',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'fixture-only',
      models: [
        {
          id: model.modelId,
          alias: 'Offline image-capable canary',
          enabled: true,
          capability: 'text',
        },
      ],
    },
  ],
  visionModel: model,
};
const resolved: ResolvedModel = {
  ...model,
  protocol: 'openai-compatible',
  baseUrl: 'https://offline.invalid/v1',
  apiKey: 'fixture-only',
  capability: 'text',
  vision: true,
  limits: { contextWindow: 512, maxOutputTokens: 128 },
};
const requestBound = 512 + 128;
const hosts: ClosureDialogueHost[] = [];
const allowed: string[] = [];
const planLookup = vi.spyOn(registry, 'resolveOrdinaryRunPlan');
let senderSerial = 0;

class AuthorSender extends EventEmitter {
  readonly id = ++senderSerial;
  readonly mainFrame = {};
  private destroyed = false;
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}
type CanaryHandler = (event: IpcMainInvokeEvent, ref: ModelRef) => Promise<VisionCanaryResult>;
const invoke = (sender: AuthorSender, ref: ModelRef = model): Promise<VisionCanaryResult> => {
  const handler = mocks.handlers.get('research:canary-vision') as CanaryHandler;
  return handler(
    {
      sender,
      senderFrame: sender?.mainFrame,
    } as unknown as IpcMainInvokeEvent,
    ref,
  );
};
function author(projectPath: string): AuthorSender {
  const sender = new AuthorSender();
  mocks.watched.set(sender.id, projectPath);
  return sender;
}
const reply = (
  text = CANARY_EXPECTED_CHAR,
  usage = true,
  finishReason: 'stop' | 'length' = 'stop',
): TextGenerationResponse => ({
  model: model.modelId,
  text,
  finishReason,
  ...(usage ? { usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 } } : {}),
});
function plans(
  projectPath: string,
  ceilingTokens: unknown = 2000,
  defaultPlanId: string | null = 'canary-plan',
): void {
  writeFileSync(
    join(projectPath, '.closure', 'run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      ...(defaultPlanId !== null ? { defaultPlanId } : {}),
      plans: { 'canary-plan': { ceilingTokens } },
    }),
  );
}
function project(name: string, ceilingTokens: unknown = 2000): string {
  const dir = join(root, name);
  mkdirSync(join(dir, '.closure'), { recursive: true });
  plans(dir, ceilingTokens);
  allowPath(dir);
  allowed.push(dir);
  return dir;
}
type Binding = { conversation_id: string; request_id: string; binding_json: string };
type Attempt = {
  conversation_id: string;
  task_id: string;
  status: string;
  outcome_json: string;
  usage_json: string | null;
};
type Submission = { id: number; conversation_id: number; status: string; record: string };
type Hold = {
  budgetRef: string;
  ceilingTokens: number;
  reservedTokens: number;
  settledTokens?: number;
};
function facts(dir: string) {
  const db = new Database(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return {
      bindings: db
        .prepare(
          'SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings ORDER BY rowid',
        )
        .all() as Binding[],
      attempts: db
        .prepare(
          'SELECT conversation_id, task_id, status, outcome_json, usage_json FROM closure_pi_attempts ORDER BY rowid',
        )
        .all() as Attempt[],
      submissions: db
        .prepare('SELECT id, conversation_id, status, record FROM submissions ORDER BY id')
        .all() as Submission[],
      entries: db.prepare('SELECT id, conversation_id, record FROM entries ORDER BY id').all() as {
        id: number;
        conversation_id: number;
        record: string;
      }[],
      tasks: db.prepare('SELECT id, conversation_id FROM tasks ORDER BY id').all() as {
        id: number;
        conversation_id: number;
      }[],
      owner: db.prepare('SELECT owner_id, owner_epoch FROM closure_pi_owner').get() as {
        owner_id: string;
        owner_epoch: number;
      },
    };
  } finally {
    db.close();
  }
}
const budget = (row: Binding) =>
  JSON.parse(row.binding_json).runBudget as {
    budgetRef: string;
    ceilingTokens: number;
    sourceRef: string;
  };
const hold = (row: Attempt): Hold => JSON.parse(row.outcome_json).runBudget;
const context = (
  projectPath: string,
  abortSignal = new AbortController().signal,
): VisionCanaryNativeContext => ({
  projectPath,
  invocationKey: 'direct-kernel-call',
  runPlan: { planId: 'canary-plan' },
  abortSignal,
});
async function openHost(
  dir: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  withBound = true,
) {
  const calls: GatewayDispatchCall[] = [];
  const admissions: PiNativeOneShotInput[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      const rows = facts(dir);
      const current = [...rows.attempts].reverse().find((row) => row.status === 'dispatching');
      expect(current, 'native attempt committed before physical I/O').toBeDefined();
      const bindingBudget = budget(rows.bindings.at(-1)!);
      if (bindingBudget && hold(current!)) {
        expect(hold(current!)).toMatchObject({
          reservedTokens: requestBound,
          ceilingTokens: bindingBudget.ceilingTokens,
        });
        expect(hold(current!).settledTokens).toBeUndefined();
      }
      expect(rows.owner.owner_id).not.toBe('');
      expect(rows.owner.owner_epoch).toBeGreaterThan(0);
      expect(rows.tasks).toContainEqual({
        id: Number(current!.task_id),
        conversation_id: Number(current!.conversation_id),
      });
      expect(
        rows.submissions.some((row) => String(row.conversation_id) === current!.conversation_id),
      ).toBe(true);
      calls.push(call);
      return dispatch(call);
    },
  });
  if (withBound)
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'native-canary-offline-scripted-transport-v1',
      contextWindow: 512,
      maxOutputTokens: 128,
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
  mocks.watched.clear();
  mocks.readConfig.mockReturnValue(config);
  mocks.resolveModel.mockImplementation((ref) => {
    if (ref.keyId !== model.keyId || ref.modelId !== model.modelId)
      throw new Error('fixture model unresolved');
    return resolved;
  });
  registerResearchConfigIpc();
});
afterEach(async () => {
  __setNativeRoutingPortsForTest(undefined);
  while (hosts.length) await hosts.pop()!.close();
  while (allowed.length) revokePath(allowed.pop()!);
  expect(mocks.rawGateway).not.toHaveBeenCalled();
  expect(mocks.rawSdk).not.toHaveBeenCalled();
});
afterAll(() => {
  planLookup.mockRestore();
  rmBestEffort(root);
});

describe('positively authored native vision canary', () => {
  it('commits the exact image and question, admits a finite physical request, and settles its known usage', async () => {
    const dir = project('exact-body');
    const { calls, admissions } = await openHost(dir, async () => reply());
    const sender = author(dir);
    expect(await invoke(sender)).toEqual({ ok: true, answer: CANARY_EXPECTED_CHAR });
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(planLookup).toHaveBeenCalledExactlyOnceWith(dir);
    expect(calls).toHaveLength(1);
    expect(admissions).toHaveLength(1);
    expect(admissions[0]).toMatchObject({
      projectPath: dir,
      source: 'vision-canary',
      attempt: 1,
      modelRef: model,
      runPlan: { planId: 'canary-plan' },
      maxOutputTokens: 128,
      userContent: [
        { type: 'text', text: CANARY_PROMPT },
        { type: 'image', image: { b64Json: CANARY_IMAGE_B64, mimeType: 'image/png' } },
      ],
    });
    expect(admissions[0]!.origin).toBeUndefined();
    expect(calls[0]!.payload.ref).toEqual(model);
    expect(calls[0]!.payload.request.maxTokens).toBe(128);
    const user = [...calls[0]!.payload.request.messages]
      .reverse()
      .find((message) => message.role === 'user');
    expect(user?.content).toEqual([
      { type: 'text', text: CANARY_PROMPT },
      { type: 'image', image: { b64Json: CANARY_IMAGE_B64, mimeType: 'image/png' } },
    ]);
    const rows = facts(dir);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.attempts).toHaveLength(1);
    expect(rows.submissions).toHaveLength(1);
    expect(rows.submissions[0]!.status).toBe('done');
    const submission = JSON.parse(rows.submissions[0]!.record) as SubmissionRecord;
    expect(submission.status).toBe('done');
    if (submission.status !== 'done') throw new Error('native canary submission did not settle');
    const inputEntry = rows.entries.find((entry) => entry.id === submission.entry);
    expect(inputEntry?.conversation_id).toBe(rows.submissions[0]!.conversation_id);
    expect(inputEntry?.record).toContain(CANARY_IMAGE_B64);
    expect(inputEntry?.record).toContain(CANARY_PROMPT);
    expect(inputEntry?.record).toContain('image/png');
    expect(budget(rows.bindings[0]!)).toMatchObject({
      ceilingTokens: 2000,
      sourceRef: 'canary-plan',
    });
    expect(rows.attempts[0]!.status).toBe('settled');
    expect(hold(rows.attempts[0]!)).toMatchObject({
      budgetRef: budget(rows.bindings[0]!).budgetRef,
      ceilingTokens: 2000,
      reservedTokens: requestBound,
      settledTokens: 10,
    });
  });

  it('reports silent-strip for a wrong scripted glyph without retry or raw fallback', async () => {
    const dir = project('wrong-glyph');
    const { calls } = await openHost(dir, async () => reply('开'));
    expect(await invoke(author(dir))).toMatchObject({ ok: false, reason: 'silent-strip' });
    expect(calls).toHaveLength(1);
    expect(hold(facts(dir).attempts[0]!).settledTokens).toBe(10);
  });

  it('creates distinct native identities and budget domains for distinct deliberate clicks with identical content', async () => {
    const dir = project('two-clicks');
    const { calls, admissions } = await openHost(dir, async () => reply());
    const sender = author(dir);
    expect((await invoke(sender)).ok).toBe(true);
    expect((await invoke(sender)).ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(planLookup).toHaveBeenCalledTimes(2);
    expect(admissions[0]!.invocationKey).not.toBe(admissions[1]!.invocationKey);
    const rows = facts(dir);
    expect(rows.bindings).toHaveLength(2);
    expect(rows.submissions).toHaveLength(2);
    expect(rows.bindings[0]!.request_id).not.toBe(rows.bindings[1]!.request_id);
    expect(rows.bindings[0]!.conversation_id).not.toBe(rows.bindings[1]!.conversation_id);
    expect(budget(rows.bindings[0]!).budgetRef).not.toBe(budget(rows.bindings[1]!).budgetRef);
    expect(rows.attempts.map((row) => hold(row).settledTokens)).toEqual([10, 10]);
  });

  it.each(['missing', 'missing-signal', 'aborted'] as const)(
    'refuses %s kernel authority before native or physical I/O',
    async (mode) => {
      const dir = project(`kernel-${mode}`);
      const { calls, admissions } = await openHost(dir, async () => reply());
      const controller = new AbortController();
      if (mode === 'aborted') controller.abort();
      const input =
        mode === 'missing'
          ? undefined
          : mode === 'missing-signal'
            ? ({ ...context(dir), abortSignal: undefined } as unknown as VisionCanaryNativeContext)
            : context(dir, controller.signal);
      expect(await canaryProbeVision(model, input)).toMatchObject({
        ok: false,
        reason: 'generate-failed',
      });
      expect(calls).toHaveLength(0);
      expect(admissions).toHaveLength(0);
      expect(existsSync(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'))).toBe(false);
    },
  );

  it('proceeds observationally when kernel finite plan is unresolvable', async () => {
    const dir = project('kernel-unresolved-plan');
    const { calls } = await openHost(dir, async () => reply());
    expect(
      await canaryProbeVision(model, { ...context(dir), runPlan: { planId: 'absent-plan' } }),
    ).toMatchObject({ ok: true, answer: CANARY_EXPECTED_CHAR });
    expect(calls).toHaveLength(1);
    expect(facts(dir).attempts).toHaveLength(1);
  });

  it.each([0, null, 'unlimited'])(
    'proceeds observationally when finite plan %s is non-positive/unbounded',
    async (ceiling) => {
      const dir = project(`invalid-plan-${String(ceiling)}`, ceiling);
      const { calls } = await openHost(dir, async () => reply());
      expect(await invoke(author(dir))).toMatchObject({ ok: true, answer: CANARY_EXPECTED_CHAR });
      expect(calls).toHaveLength(1);
      expect(facts(dir).attempts).toHaveLength(1);
    },
  );

  it('refuses an absent default plan and an absent validated bound while proceeding observationally on a small finite ceiling', async () => {
    const missing = project('missing-default');
    plans(missing, 2000, null);
    const a = await openHost(missing, async () => reply());
    expect(await invoke(author(missing))).toMatchObject({ ok: false, reason: 'generate-failed' });
    expect(a.calls).toHaveLength(0);
    expect(a.admissions).toHaveLength(0);
    const unbound = project('missing-bound');
    const b = await openHost(unbound, async () => reply(), false);
    expect(await invoke(author(unbound))).toMatchObject({ ok: true, answer: CANARY_EXPECTED_CHAR });
    expect(b.calls).toHaveLength(1);
    const exhausted = project('small-ceiling', requestBound - 1);
    const c = await openHost(exhausted, async () => reply());
    expect(await invoke(author(exhausted))).toMatchObject({
      ok: true,
      answer: CANARY_EXPECTED_CHAR,
    });
    expect(c.calls).toHaveLength(1);
    expect(hold(facts(exhausted).attempts[0]!)).toMatchObject({
      ceilingTokens: requestBound - 1,
      settledTokens: 10,
    });
  });

  it('uses the registered sender project and refuses absent, destroyed or disallowed sender associations before plan lookup', async () => {
    const dir = project('sender-authority');
    const { calls, admissions } = await openHost(dir, async () => reply());
    const handler = mocks.handlers.get('research:canary-vision') as CanaryHandler;
    expect(await handler({} as IpcMainInvokeEvent, model)).toMatchObject({
      ok: false,
      reason: 'generate-failed',
    });
    expect(await invoke(new AuthorSender())).toMatchObject({
      ok: false,
      reason: 'generate-failed',
    });
    const destroyed = author(dir);
    destroyed.destroy();
    expect(await invoke(destroyed)).toMatchObject({ ok: false, reason: 'generate-failed' });
    expect(await invoke(author(join(root, 'not-allowed')))).toMatchObject({
      ok: false,
      reason: 'generate-failed',
    });
    expect(planLookup).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(admissions).toHaveLength(0);
    expect(
      await invoke(author(dir), { ...model, projectPath: join(root, 'foreign') } as ModelRef),
    ).toEqual({ ok: true, answer: CANARY_EXPECTED_CHAR });
    expect(admissions[0]!.projectPath).toBe(dir);
  });

  it('refuses an unresolved configured model without native or raw dispatch', async () => {
    const dir = project('missing-model');
    const { calls, admissions } = await openHost(dir, async () => reply());
    expect(await invoke(author(dir), { keyId: model.keyId, modelId: 'absent' })).toMatchObject({
      ok: false,
      reason: 'resolve-failed',
    });
    expect(calls).toHaveLength(0);
    expect(admissions).toHaveLength(0);
  });

  it('keeps absent physical usage held rather than settling it as zero', async () => {
    const dir = project('unknown-usage');
    const { calls } = await openHost(dir, async () => reply(CANARY_EXPECTED_CHAR, false));
    expect(await invoke(author(dir))).toEqual({ ok: true, answer: CANARY_EXPECTED_CHAR });
    expect(calls).toHaveLength(1);
    const rows = facts(dir);
    expect(rows.attempts).toHaveLength(1);
    expect(hold(rows.attempts[0]!)).toMatchObject({
      reservedTokens: requestBound,
      ceilingTokens: 2000,
    });
    expect(hold(rows.attempts[0]!).settledTokens).toBeUndefined();
  });

  it('does not accept a length-truncated expected glyph as a successful canary', async () => {
    const dir = project('truncated');
    const { calls } = await openHost(dir, async () => reply(CANARY_EXPECTED_CHAR, true, 'length'));
    expect(await invoke(author(dir))).toMatchObject({ ok: false, reason: 'generate-failed' });
    expect(calls).toHaveLength(1);
    expect(hold(facts(dir).attempts[0]!).settledTokens).toBe(10);
  });

  it('preserves physical failure without another request or a raw fallback', async () => {
    const dir = project('provider-error');
    const { calls } = await openHost(dir, async () => {
      throw new Error('scripted physical failure');
    });
    expect(await invoke(author(dir))).toMatchObject({ ok: false, reason: 'generate-failed' });
    expect(calls).toHaveLength(1);
    expect(hold(facts(dir).attempts[0]!).settledTokens).toBeUndefined();
  });

  it('observes sender cancellation after async eligibility before provider dispatch', async () => {
    const dir = project('cancel-before-io');
    const { host, calls } = await openHost(dir, async () => reply());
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
    const sender = author(dir);
    const pending = invoke(sender);
    await vi.waitFor(() => expect(entered).toHaveBeenCalled(), { timeout: 10_000 });
    sender.destroy();
    release();
    expect(await pending).toMatchObject({ ok: false, reason: 'generate-failed' });
    expect(calls).toHaveLength(0);
    expect(facts(dir).attempts).toHaveLength(0);
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it('cancels an in-flight native operation and preserves the admitted reservation', async () => {
    const dir = project('cancel-in-flight');
    let resolveReply!: (value: TextGenerationResponse) => void;
    const physical = new Promise<TextGenerationResponse>((resolve) => {
      resolveReply = resolve;
    });
    const { calls } = await openHost(dir, async () => physical);
    const sender = author(dir);
    const pending = invoke(sender);
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 10_000 });
    const before = hold(facts(dir).attempts[0]!);
    sender.destroy();
    resolveReply(reply());
    expect(await pending).toMatchObject({ ok: false, reason: 'generate-failed' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(true);
    const after = hold(facts(dir).attempts[0]!);
    expect(after.budgetRef).toBe(before.budgetRef);
    expect(after.reservedTokens).toBe(requestBound);
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it('rejects a positively completed native result cancelled at the kernel handoff while preserving settled usage', async () => {
    const dir = project('cancel-completed-handoff');
    const { host, calls } = await openHost(dir, async () => reply());
    const sender = author(dir);
    let nativeInvocations = 0;
    let observeResult!: (value: {
      result: PiNativeOneShotResult;
      input: PiNativeOneShotInput;
    }) => void;
    let observeError!: (error: unknown) => void;
    const nativeResult = new Promise<{
      result: PiNativeOneShotResult;
      input: PiNativeOneShotInput;
    }>((resolve, reject) => {
      observeResult = resolve;
      observeError = reject;
    });
    let releaseResult!: () => void;
    const handoff = new Promise<void>((resolve) => {
      releaseResult = resolve;
    });
    __setNativeRoutingPortsForTest({
      ...host.ports,
      runNativeOneShot: async (input) => {
        nativeInvocations++;
        try {
          const result = await host.ports.runNativeOneShot(input);
          observeResult({ result, input });
          await handoff;
          return result;
        } catch (error) {
          observeError(error);
          throw error;
        }
      },
    });
    const pending = invoke(sender);
    try {
      const { result, input } = await Promise.race([
        nativeResult,
        pending.then((verdict) => {
          throw new Error(
            `Kernel ended before native result observation: ${JSON.stringify(verdict)}`,
          );
        }),
      ]);
      const before = facts(dir);
      writeFileSync(
        join(tmpdir(), 'native-canary-completed-handoff-before.json'),
        JSON.stringify({
          result,
          nativeInvocations,
          physicalCalls: calls.length,
          signalAborted: input.abort?.aborted,
          bindings: before.bindings,
          submissions: before.submissions,
          attempts: before.attempts,
        }),
      );
      expect(result).toMatchObject({
        content: CANARY_EXPECTED_CHAR,
        modelRef: model,
        replayed: false,
      });
      expect(before.entries.some((entry) => String(entry.id) === result.nativeEntryId)).toBe(true);
      expect(before.bindings).toHaveLength(1);
      expect(before.submissions).toHaveLength(1);
      expect(before.attempts).toHaveLength(1);
      expect(before.submissions[0]!.status).toBe('done');
      expect((JSON.parse(before.submissions[0]!.record) as SubmissionRecord).status).toBe('done');
      expect(before.attempts[0]!.status).toBe('settled');
      expect(hold(before.attempts[0]!)).toMatchObject({
        reservedTokens: requestBound,
        settledTokens: 10,
        ceilingTokens: 2000,
      });
      expect(input.abort?.aborted).toBe(false);
      sender.destroy();
      expect(input.abort?.aborted).toBe(true);
      releaseResult();
      const verdict = await pending;
      const after = facts(dir);
      writeFileSync(
        join(tmpdir(), 'native-canary-completed-handoff-after.json'),
        JSON.stringify({
          verdict,
          nativeInvocations,
          physicalCalls: calls.length,
          signalAborted: input.abort?.aborted,
          bindings: after.bindings,
          submissions: after.submissions,
          attempts: after.attempts,
        }),
      );
      expect(verdict).toMatchObject({ ok: false, reason: 'generate-failed' });
      expect(nativeInvocations).toBe(1);
      expect(calls).toHaveLength(1);
      expect(planLookup).toHaveBeenCalledExactlyOnceWith(dir);
      expect(after.bindings).toEqual(before.bindings);
      expect(after.submissions).toEqual(before.submissions);
      expect(after.attempts).toEqual(before.attempts);
      expect(sender.listenerCount('destroyed')).toBe(0);
    } finally {
      releaseResult();
      await pending;
    }
  });
});
