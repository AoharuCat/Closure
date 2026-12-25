import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { CliTurnInput, ResolvedModel, ThinkingControl } from '@closure/shared-contracts';
const routing = vi.hoisted(() => ({
  model: undefined as ResolvedModel | undefined,
  thinking: undefined as ThinkingControl | undefined,
}));
vi.mock('@closure/desktop-agent', async (original) => ({
  ...(await original<typeof import('@closure/desktop-agent')>()),
  assignmentThinkingControl: () => routing.thinking,
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.env.TEMP },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (ref: object) => ({ ...routing.model, ...ref }),
  handleGenerateText: () => {
    throw new Error('unexpected real HTTP dispatch');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected real HTTP dispatch');
  },
}));
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { createNativePipelineOperation } from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import { createClaudeProfile } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { abortable, bounded } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { parseDeconFactsSegmentResponse } from '../main/decon/p1Extract';
import { cleanup, setup, type FixtureMode } from './claudeCodeCliQualificationFixture';

const enabled = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1';
describe.skipIf(!enabled)('installed Claude SDK in qualified native producer SQLite', () => {
  it.each(['repair', 'mixed', 'terminal', 'third'] as const)(
    'qualifies official format %s through the actual native operation and preserves its effect/usage ledger',
    async (caseName) => {
      const facts = {
        synopsis: 'Owned brass key and witnessed choice.',
        entities: [],
        events: [],
        relationshipEdges: [],
        foreshadowPlanted: [],
        infoGap: [],
      };
      const response = (id: string, input: Record<string, unknown>) => ({
        text: '',
        stopReason: 'tool_use' as const,
        calls: [{ id, name: 'StructuredOutput', input }],
      });
      const plan =
        caseName === 'repair' || caseName === 'third'
          ? [
              response('invalid-1', { ...facts, synopsis: 42 }),
              ...(caseName === 'third' ? [response('invalid-2', { ...facts, synopsis: 43 })] : []),
              response('valid', facts),
            ]
          : [response('valid', facts)];
      if (caseName === 'mixed')
        plan[0].calls.push({ id: 'forged-effect', name: 'mcp__closure__read_fixture', input: {} });
      const f = await setup('text', 'fixture-gateway-flash', plan);
      const projectPath = f.profile.cwd;
      allowPath(projectPath);
      _setModelConfigDirForTest(join(projectPath, 'owned-model-config'));
      routing.thinking = { level: 'off' };
      routing.model = {
        protocol: 'claude-code-cli',
        keyId: 'native-format',
        modelId: 'haiku',
        cliExecutable: f.executable,
        configuredMaxOutputTokens: 8192,
        baseUrl: f.fixture.url,
        apiKey: 'owned-loopback-only',
        capability: 'text',
      };
      setTaskSlotResolver(() => ({ keyId: 'native-format', modelId: 'haiku' }));
      const sdk =
        caseName !== 'third' && caseName !== 'terminal'
          ? f.sdk
          : {
              ...f.sdk,
              query: (args: Parameters<typeof f.sdk.query>[0]) => {
                const query = f.sdk.query(args);
                return new Proxy(query, {
                  get(target, key) {
                    if (key === Symbol.asyncIterator)
                      return async function* () {
                        for await (const event of target)
                          yield caseName === 'terminal' &&
                          event.type === 'result' &&
                          event.subtype === 'success'
                            ? {
                                ...event,
                                structured_output: {
                                  ...facts,
                                  synopsis: 'Unbound different fact.',
                                },
                              }
                            : event;
                      };
                    const member = Reflect.get(target, key);
                    return typeof member === 'function' ? member.bind(target) : member;
                  },
                });
              },
            };
      const adapter = createClaudeCodeCliAdapter({
        loadSdk: async () => sdk,
        resolveExecutable: async () => f.executable,
        createProfile: async () => {
          const profile = await createClaudeProfile('isolated');
          profile.env.ANTHROPIC_BASE_URL = f.fixture.url;
          profile.env.ANTHROPIC_API_KEY = 'owned-loopback-only';
          return {
            ...profile,
            configuration: {
              configurationSource: 'api-config',
              authenticationMethod: 'api-key',
              configurationEndpoint: f.fixture.url,
            },
          };
        },
      });
      const unregister = registerCliProviderAdapter(adapter);
      const host = await openClosureDialogueHost({
        projectPath,
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('unexpected HTTP');
          },
        }),
        qualifyExternalTurn: () => undefined,
        resolveExternalModel: (ref) => ({ ...routing.model, ...ref }) as ResolvedModel,
        resolveExternalTurnMode: () => 'text-only',
        runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
      });
      __setNativeRoutingPortsForTest(host.ports);
      cleanup.push(async () => {
        await host.close();
        unregister();
        __setNativeRoutingPortsForTest(undefined);
        setTaskSlotResolver(undefined);
        _setModelConfigDirForTest(null);
        revokePath(projectPath);
      });
      const outputSchema = {
        type: 'object',
        properties: {
          synopsis: { type: 'string' },
          entities: { type: 'array' },
          events: { type: 'array' },
          relationshipEdges: { type: 'array' },
          foreshadowPlanted: { type: 'array' },
          infoGap: { type: 'array' },
        },
        required: Object.keys(facts),
        additionalProperties: false,
      };
      const pipeline = createNativePipelineOperation(
        {
          projectPath,
          source: 'decon',
          invocationKey: 'decon:owned-format:sha256:source:sha256:derived',
          allowCreate: true,
          sourceRevisions: {
            'material:owned-format': 'sha256:source',
            'derived:owned-format': 'sha256:derived',
          },
        },
        { extraction: { slot: 'extraction', generation: { outputSchema } } },
        8192,
      );
      const user = 'Extract the owned fictional format facts.';
      const hash = createHash('sha256').update(user).digest('hex');
      const running = pipeline.generateText({
        slot: 'extraction',
        user,
        requestKey: `p1b:0:call-sha256:${hash}`,
        jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
      });
      if (caseName === 'repair' || caseName === 'third')
        expect(parseDeconFactsSegmentResponse((await running).text)?.output.synopsis).toBe(
          facts.synopsis,
        );
      else await expect(running).rejects.toThrow();
      const db = new Database(join(projectPath, '.orison/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const rows = db
          .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
          .all() as { status: string; usage_json: string; outcome_json: string }[];
        expect(rows).toHaveLength(1);
        const outcome = JSON.parse(rows[0].outcome_json);
        const usage = JSON.parse(rows[0].usage_json);
        expect(outcome.runBudget.bound.maxVisibleRounds).toBe(2);
        expect(usage.input).toBeGreaterThanOrEqual(10);
        expect(usage.output).toBeGreaterThanOrEqual(6);
        if (caseName === 'repair' || caseName === 'third') {
          expect(rows[0].status).toBe('settled');
          expect(outcome.runBudget.settledTokens).toBe(caseName === 'third' ? 48 : 32);
          expect(f.fixture.requests).toHaveLength(caseName === 'third' ? 3 : 2);
        } else {
          expect(rows[0].status).not.toBe('settled');
          expect(outcome.runBudget.settledTokens).toBeUndefined();
          expect(outcome.runBudget.reservedTokens).toBe(65536);
        }
        if (caseName === 'third') expect(f.fixture.requests).toHaveLength(3);
        if (caseName === 'terminal') expect(outcome.reason).toContain('format-terminal-mismatch');
        if (caseName === 'mixed') expect(outcome.reason).toContain('format-mixed-output');
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(record, '$.kind')='pi.tool'",
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(db.prepare('SELECT COUNT(*) AS n FROM closure_pi_occurrences').get()).toEqual({
          n: 0,
        });
        await writeFile(
          `tmp-profiles/claude-loopback/format-native-${caseName}-20261014.json`,
          JSON.stringify(
            {
              caseName,
              requestCount: f.fixture.requests.length,
              status: rows[0].status,
              usage,
              budget: outcome.runBudget,
              reason: outcome.reason,
              usageComplete: outcome.cliUsageComplete,
              nativeToolTasks: 0,
              authorOccurrences: 0,
              sdkMaxTurnsSeam: caseName === 'third' ? 3 : 2,
            },
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
    },
    60_000,
  );
  it.each(['complete', 'cancel'] as const)(
    'keeps a real native tool batch held past the SDK heartbeat then %s without a foreign child or early successor',
    async (action) => {
      const f = await setup('tools');
      const projectPath = f.profile.cwd;
      allowPath(projectPath);
      _setModelConfigDirForTest(join(projectPath, 'owned-model-config'));
      routing.model = {
        protocol: 'claude-code-cli',
        keyId: 'native-held-sdk',
        modelId: 'haiku',
        cliExecutable: f.executable,
        baseUrl: f.fixture.url,
        apiKey: 'owned-loopback-only',
        capability: 'text',
      };
      let accepted!: () => void;
      const heartbeat = new Promise<void>((resolve) => {
        accepted = resolve;
      });
      const frames: object[] = [];
      const sdk = {
        ...f.sdk,
        query: (args: Parameters<typeof f.sdk.query>[0]) => {
          const query = f.sdk.query(args);
          return new Proxy(query, {
            get(target, property) {
              if (property === Symbol.asyncIterator)
                return async function* () {
                  for await (const event of target) {
                    if (event.type === 'tool_progress')
                      frames.push({
                        type: event.type,
                        parent: event.parent_tool_use_id,
                        id: event.tool_use_id,
                        name: event.tool_name,
                        heartbeat: event.heartbeat,
                      });
                    yield event;
                    if (event.type === 'tool_progress') accepted();
                  }
                };
              const value = Reflect.get(target, property);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      };
      const adapter = createClaudeCodeCliAdapter({
        loadSdk: async () => sdk,
        resolveExecutable: async () => f.executable,
        createProfile: async () => {
          const profile = await createClaudeProfile('isolated');
          profile.env.ANTHROPIC_BASE_URL = f.fixture.url;
          profile.env.ANTHROPIC_API_KEY = 'owned-loopback-only';
          return {
            ...profile,
            configuration: {
              configurationSource: 'api-config',
              authenticationMethod: 'api-key',
              configurationEndpoint: f.fixture.url,
            },
          };
        },
      });
      const unregister = registerCliProviderAdapter(adapter);
      const plans = createFileRunBudgetPlanStore(projectPath, () => undefined);
      const runPlan = prepareNativeAuthorRunPlan(projectPath, plans);
      const host = await openClosureDialogueHost({
        projectPath,
        qualifyExternalTurn: () => undefined,
        runBudgetPlans: plans,
        resolveExternalTurnMode: () => 'closure-tools',
        resolveExternalModel: (ref) => ({ ...routing.model, ...ref }) as ResolvedModel,
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('unexpected HTTP');
          },
        }),
      });
      cleanup.push(async () => {
        await host.close();
        unregister();
        _setModelConfigDirForTest(null);
        revokePath(projectPath);
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const native = new AbortController();
      const executed: string[] = [];
      const tool = {
        id: 'read_fixture',
        description: 'Owned native held read',
        parametersJson: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        },
      };
      const running = host.ports.runNativeTurn(
        {
          projectPath,
          sessionId: 'owned-held-session',
          requestId: 'owned-held-' + action,
          userContent: 'Read owned fixture',
          modelRef: { keyId: 'native-held-sdk', modelId: 'haiku' },
          thinkingLevel: 'off',
          runPlan,
          tools: [tool],
          permissionMode: 'auto',
          maxRounds: 3,
          abort: native.signal,
          onEvent: () => undefined,
        },
        async (call) => {
          // A read fixture has a committed native tool/assistant locator; the
          // optional author-operation grant is only for its qualified producers.
          expect(call.sourceMessageId).toMatch(/^pi@/);
          expect(call.args).toEqual({ value: 'same' });
          executed.push(call.callId);
          await abortable(held, call.abort ?? native.signal);
          return { output: 'native ordered reply:' + call.callId };
        },
      );
      void running.catch(() => undefined);
      try {
        await bounded(
          Promise.race([
            heartbeat,
            running.then((result) => {
              throw new Error(
                'native-ended-before-heartbeat:' +
                  result.status +
                  ('error' in result ? ':' + result.error : ''),
              );
            }),
          ]),
          45_000,
          'native-heartbeat-not-observed',
        );
        expect(f.fixture.requests).toHaveLength(1);
        if (action === 'cancel')
          native.abort(new DOMException('Owned native cancellation', 'AbortError'));
      } finally {
        release();
      }
      const result = await running;
      expect(result.status).toBe(action === 'complete' ? 'completed' : 'aborted');
      expect(f.fixture.requests).toHaveLength(action === 'complete' ? 2 : 1);
      if (action === 'complete') {
        expect(executed).toEqual(['actual-call-a', 'actual-call-b']);
        expect(JSON.stringify(f.fixture.requests[1].messages)).toContain(
          'native ordered reply:actual-call-a',
        );
      }
      const db = new Database(join(projectPath, '.orison/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const attempts = db
          .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
          .all() as { status: string; usage_json: string; outcome_json: string }[];
        expect(attempts).toHaveLength(1);
        const attempt = attempts[0];
        const outcome = JSON.parse(attempt.outcome_json);
        expect(JSON.parse(attempt.usage_json)).toMatchObject({
          input: action === 'complete' ? 20 : 10,
          output: action === 'complete' ? 12 : 6,
        });
        if (action === 'cancel') {
          expect(attempt.status).not.toBe('settled');
          expect(outcome.runBudget.settledTokens).toBeUndefined();
          expect(outcome.runBudget.reservedTokens).toBeGreaterThan(0);
        }
        // These readonly fixture tools commit native tasks/results; they do not
        // mint the optional author-operation occurrence authority.
        expect(db.prepare('SELECT COUNT(*) AS n FROM closure_pi_occurrences').get()).toEqual({
          n: 0,
        });
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(record, '$.kind')='pi.tool'",
            )
            .get(),
        ).toEqual({ n: 2 });
        await writeFile(
          `tmp-profiles/claude-loopback/held-native-${action}-20261014.json`,
          JSON.stringify(
            {
              frames,
              executed,
              status: result.status,
              requestCount: f.fixture.requests.length,
              attempt,
            },
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
    },
    75_000,
  );
  it.each([
    { name: 'capped complete', mode: 'capped-facts', allowed: true, requests: 2, success: true },
    { name: 'no proof', mode: 'capped-facts', allowed: false, requests: 2, success: true },
    {
      name: 'third response',
      mode: 'twice-capped-facts',
      allowed: true,
      requests: 3,
      success: true,
    },
    {
      name: 'native explicit off',
      mode: 'thinking-budget-facts',
      allowed: true,
      requests: 2,
      success: true,
      thinking: { level: 'off' },
    },
    {
      name: 'native structured auto bounded',
      mode: 'thinking-budget-facts',
      allowed: true,
      requests: 2,
      success: true,
      structured: true,
    },
    {
      name: 'synthetic provider rejects repeated automatic exhaustion',
      mode: 'thinking-budget-facts',
      allowed: false,
      requests: 4,
      success: false,
    },
    {
      name: 'qualified auto allowance without schema',
      mode: 'thinking-budget-facts',
      allowed: true,
      requests: 2,
      success: true,
    },
    {
      name: 'provider ignores native off',
      mode: 'ignored-thinking-facts',
      allowed: true,
      requests: 4,
      success: false,
      thinking: { level: 'off' },
    },
    {
      name: 'provider ignores finite automatic allocation',
      mode: 'ignored-thinking-facts',
      allowed: true,
      requests: 4,
      success: false,
    },
  ] satisfies {
    name: string;
    mode: FixtureMode;
    allowed: boolean;
    requests: number;
    success: boolean;
    thinking?: ThinkingControl;
    structured?: boolean;
  }[])(
    '$name accounts actual responses without effects or dropped prefix',
    async (test) => {
      const { mode, allowed, requests, success } = test;
      routing.thinking = 'thinking' in test ? test.thinking : undefined;
      const f = await setup(mode, 'fixture-gateway-flash');
      const projectPath = f.profile.cwd;
      allowPath(projectPath);
      _setModelConfigDirForTest(join(projectPath, 'owned-model-config'));
      routing.model = {
        protocol: 'claude-code-cli',
        keyId: 'native-claude-loopback',
        modelId: 'haiku',
        cliExecutable: f.executable,
        configuredMaxOutputTokens: 8192,
        baseUrl: f.fixture.url,
        apiKey: 'owned-loopback-only',
        capability: 'text',
      };
      setTaskSlotResolver(() => ({ keyId: routing.model!.keyId!, modelId: 'haiku' }));
      const adapter = createClaudeCodeCliAdapter({
        loadSdk: async () => f.sdk,
        resolveExecutable: async () => f.executable,
        createProfile: async () => {
          const profile = await createClaudeProfile('isolated');
          profile.env.ANTHROPIC_BASE_URL = f.fixture.url;
          profile.env.ANTHROPIC_API_KEY = 'owned-loopback-only';
          profile.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'claude-haiku-4-5';
          profile.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME = 'Gateway flash fixture';
          return {
            ...profile,
            configuration: {
              configurationSource: 'api-config',
              authenticationMethod: 'api-key',
              configurationEndpoint: f.fixture.url,
            },
          };
        },
      });
      const captured: CliTurnInput[] = [];
      const runTurn = adapter.runTurn;
      adapter.runTurn = (input, callbacks) => {
        captured.push(input);
        return runTurn(input, callbacks);
      };
      const unregister = registerCliProviderAdapter(adapter);
      const host = await openClosureDialogueHost({
        projectPath,
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('unexpected HTTP engine');
          },
        }),
        qualifyExternalTurn: () => undefined,
        resolveExternalModel: (ref) => ({ ...routing.model, ...ref }) as ResolvedModel,
        resolveExternalTurnMode: () => 'text-only',
        runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
      });
      __setNativeRoutingPortsForTest(host.ports);
      cleanup.push(async () => {
        await host.close();
        unregister();
        __setNativeRoutingPortsForTest(undefined);
        setTaskSlotResolver(undefined);
        _setModelConfigDirForTest(null);
        revokePath(projectPath);
      });
      const pipeline = createNativePipelineOperation(
        {
          projectPath,
          source: 'decon',
          invocationKey: 'decon:owned-facts:sha256:source:sha256:derived',
          allowCreate: true,
          sourceRevisions: {
            'material:owned-facts': 'sha256:source',
            'derived:owned-facts': 'sha256:derived',
          },
        },
        {
          extraction: {
            slot: 'extraction',
            ...('structured' in test && test.structured
              ? {
                  generation: {
                    outputSchema: {
                      type: 'object',
                      properties: {
                        synopsis: { type: 'string' },
                        entities: { type: 'array' },
                        events: { type: 'array' },
                        relationshipEdges: { type: 'array' },
                        foreshadowPlanted: { type: 'array' },
                        infoGap: { type: 'array' },
                      },
                      required: [
                        'synopsis',
                        'entities',
                        'events',
                        'relationshipEdges',
                        'foreshadowPlanted',
                        'infoGap',
                      ],
                      additionalProperties: false,
                    },
                  },
                }
              : {}),
          },
        },
        8192,
      );
      const user = 'Extract the owned fictional brass-key material.';
      const hash = createHash('sha256').update(user).digest('hex');
      const running = pipeline.generateText({
        slot: 'extraction',
        user,
        requestKey: `p1b:0:call-sha256:${hash}`,
        ...(allowed ? { jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' } } : {}),
      });
      if (success) {
        const result = await running;
        expect(parseDeconFactsSegmentResponse(result.text)?.output.synopsis).toContain('brass key');
        expect(result.usage).toMatchObject({
          promptTokens: requests * 10,
          completionTokens: requests * 6,
          totalTokens: requests * 16,
        });
      } else await expect(running).rejects.toThrow();
      expect(f.fixture.requests).toHaveLength(requests);
      expect(captured).toHaveLength(1);
      expect(captured[0].thinking).toEqual(routing.thinking ?? { level: 'auto' });
      expect(captured[0].jsonCompletionAllowance).toEqual(
        allowed ? { version: 1, source: 'decon-p1b-facts' } : undefined,
      );
      if (routing.thinking?.level === 'off')
        for (const request of f.fixture.requests)
          expect(request.thinking).toEqual({ type: 'disabled' });
      if (routing.thinking === undefined)
        for (const request of f.fixture.requests)
          expect(request.thinking).toEqual({
            type: 'enabled',
            budget_tokens: allowed ? 2048 : 8191,
          });
      for (const request of f.fixture.requests) {
        expect(request.model).toBe('claude-haiku-4-5');
        expect(request.max_tokens).toBe(8192);
      }
      const db = new Database(join(projectPath, '.orison/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const attempts = db
          .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
          .all() as { status: string; usage_json: string; outcome_json: string }[];
        expect(attempts).toHaveLength(1);
        const attempt = attempts[0];
        const outcome = JSON.parse(attempt.outcome_json);
        expect(outcome.runBudget.bound.maxVisibleRounds).toBe(allowed ? 2 : 1);
        expect(outcome.cliInvocation.target.modelRef).toEqual({
          keyId: 'native-claude-loopback',
          modelId: 'haiku',
        });
        const exhaustedThinking =
          mode === 'ignored-thinking-facts' || (mode === 'thinking-budget-facts' && !success);
        expect(JSON.parse(attempt.usage_json)).toMatchObject({
          input: (exhaustedThinking ? requests - 1 : requests) * 10,
          output: exhaustedThinking ? (requests - 1) * 8192 : requests * 6,
        });
        const bindings = db.prepare('SELECT binding_json FROM closure_pi_bindings').all() as {
          binding_json: string;
        }[];
        expect(bindings).toHaveLength(1);
        const controls = JSON.parse(
          JSON.parse(bindings[0].binding_json).authority.revisions['closure.turn-controls'],
        );
        expect(controls.suppliedThinkingLevel).toBe(routing.thinking?.level ?? 'off');
        expect(controls.generation.thinking).toEqual(routing.thinking ?? { level: 'auto' });
        expect(controls.jsonCompletionAllowance).toEqual(captured[0].jsonCompletionAllowance);
        if (success) {
          expect(attempt.status).toBe('settled');
          expect(outcome.runBudget.settledTokens).toBe(requests * 16);
        } else {
          expect(attempt.status).not.toBe('settled');
          expect(outcome.runBudget.settledTokens).toBeUndefined();
          expect(outcome.runBudget.reservedTokens).toBeGreaterThan(0);
          expect(outcome.reason).not.toContain('visible-round-limit-exceeded');
        }
        expect(db.prepare('SELECT COUNT(*) AS n FROM closure_pi_occurrences').get()).toEqual({
          n: 0,
        });
        expect(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE kind='pi.tool'").get()).toEqual({
          n: 0,
        });
        await writeFile(
          `tmp-profiles/claude-loopback/thinking-native-${test.name.replaceAll(' ', '-')}-20261014.json`,
          JSON.stringify(
            {
              evidenceKind: 'installed SDK + native SQLite localhost fixture',
              name: test.name,
              assignmentThinking: routing.thinking ?? null,
              frozen: {
                thinkingLevel: controls.thinkingLevel,
                suppliedThinkingLevel: controls.suppliedThinkingLevel,
                generationThinking: controls.generation.thinking,
              },
              carrierThinking: captured[0].thinking,
              jsonPurpose: captured[0].jsonCompletionAllowance,
              status: attempt.status,
              usage: JSON.parse(attempt.usage_json),
              usageComplete: outcome.cliUsageComplete,
              budget: outcome.runBudget,
              wire: f.fixture.requests.map((request) => ({
                model: request.model,
                max_tokens: request.max_tokens,
                thinking: request.thinking,
              })),
              toolOccurrences: 0,
              toolTasks: 0,
            },
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
    },
    90_000,
  );
});
