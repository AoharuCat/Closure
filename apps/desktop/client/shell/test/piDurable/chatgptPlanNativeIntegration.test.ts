import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { PiNativeTurnInput, PiNativeToolImageSet } from '@closure/shared-contracts';
import { estimateUsageCost } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  captureNativeAuthorOperation,
  captureNativeOperation,
  readNativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
import { isRetryableAssistantError, retryAssistantCall } from '@earendil-works/pi-ai/utils/retry';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (selected: { keyId: string; modelId: string }) => ({
      ...selected,
      protocol: 'openai-chatgpt',
      baseUrl: '',
      apiKey: '',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('ordinary API fallback forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('ordinary API fallback forbidden');
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  registerNativeChatgptPlan,
  PLAN_CONTEXT_WINDOW,
  PLAN_MAX_OUTPUT,
  type NativeChatgptPlanRegistration,
} from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import {
  computeRunBudgetRequestAmount,
  parseAttemptRunBudgetHold,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { apiDefaultsForProtocol } from '@closure/pi-runtime-host/runtime/piDurable/apiGenerationDefaults';
import {
  externalTargetMatchesSelection,
  isStrictHttpFallbackHold,
} from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import {
  __setNativeRoutingPortsForTest,
  runRoutedNativeOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { rmBestEffort } from './piDurableFixture';
import { captureToolImages } from '../../main/ipc/toolImageReferences';
import {
  installAgentImagePartsCore,
  __getAgentImagePartsCoreForTest,
  __setAgentImagePartsCoreForTest,
} from '../../main/ipc/agentImageParts';
import { readNativeToolImageDeliveryForProject } from '../../main/runtime/piDurable/dialogueHostRegistry';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const root = mkdtempSync(join(tmpdir(), 'native-plan-integration-'));
allowPath(root);
_setModelConfigDirForTest(join(root, 'model-config'));
const hosts: ClosureDialogueHost[] = [];
const ref = { keyId: 'plan-selected', modelId: 'gpt-6.1-sol' };
const binding = {
  ...ref,
  connectionId: 'synthetic-connection',
  registrationId: 'synthetic-registration-v1',
};
const usage = {
  input_tokens: 12,
  output_tokens: 7,
  total_tokens: 19,
  input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
  output_tokens_details: { reasoning_tokens: 3 },
};
const textItem = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  phase: 'final_answer',
  content: [{ type: 'output_text', text: '原生完成。', annotations: [] }],
};
const functionItem = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call_1',
  name: 'lookup',
  namespace: 'closure',
  arguments: '{}',
  status: 'completed',
};
const final = (known = true, tool = false, completed = true, failed = false) => {
  const item = tool ? functionItem : textItem;
  return new Response(
    [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, ...(tool ? { arguments: '' } : { content: [] }) },
      },
      ...(tool
        ? [{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' }]
        : [{ type: 'response.output_text.delta', output_index: 0, delta: '原生完成。' }]),
      { type: 'response.output_item.done', output_index: 0, item },
      ...(completed
        ? [
            {
              type: failed ? 'response.failed' : 'response.completed',
              response: {
                id: 'resp_1',
                status: failed ? 'failed' : 'completed',
                output: [item],
                ...(failed ? { error: { code: 'subscription_sharing_usage_limit_exceeded' } } : {}),
                ...(known ? { usage } : {}),
              },
            },
          ]
        : []),
    ]
      .map((row) => `data: ${JSON.stringify(row)}\n\n`)
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
};

function registration(
  fetch: typeof globalThis.fetch,
  leaseBinding = binding,
  selectedBinding = binding,
): NativeChatgptPlanRegistration {
  return {
    binding: selectedBinding,
    catalog: {
      connectionId: selectedBinding.connectionId,
      registrationId: selectedBinding.registrationId,
      models: [{ slug: selectedBinding.modelId, visibility: 'list' }],
    },
    vision: false,
    reasoning: true,
    withLease: async (signal, use) =>
      use({
        binding: leaseBinding,
        signal,
        assertCurrent: () => {
          signal.throwIfAborted();
        },
        fetch,
        withBearer: async (consume) => consume('sk-synthetic-plan-only'),
      }),
  };
}
async function fixture(
  name: string,
  options: {
    ceiling?: number;
    known?: boolean;
    tool?: boolean;
    vision?: boolean;
    completed?: boolean;
    failed?: boolean;
    drift?: boolean;
    none?: boolean;
    unknownModel?: boolean | string;
    invalidateAtCommit?: boolean;
    catalog?: 'absent' | 'hidden' | 'foreign-registration';
    independentLease?: boolean;
    transport?: typeof globalThis.fetch;
    sdkStreamTimeoutMs?: number;
    coreProducer?: boolean;
    prepareAtDispatch?: boolean;
  } = {},
) {
  const projectPath = join(root, name);
  const calls: Record<string, unknown>[] = [];
  const records: GenerationCallRecord[] = [];
  let leaseOpen = false;
  let effects = 0;
  let current = true;
  const taskAbort = new AbortController();
  const mainLease = new AbortController();
  let prepareCalls = 0;
  const selectedBinding = options.unknownModel
    ? {
        ...binding,
        modelId:
          typeof options.unknownModel === 'string'
            ? options.unknownModel
            : 'account-visible-unverified-slug',
      }
    : binding;
  const registered = registration(
    async (url, init) => {
      expect(leaseOpen).toBe(true);
      expect(String(url)).toBe('https://api.openai.com/v1/responses');
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (options.transport) return options.transport(url, init);
      return final(
        options.known !== false,
        options.tool === true && calls.length === 1,
        options.completed !== false,
        options.failed === true,
      );
    },
    options.drift ? { ...selectedBinding, registrationId: 'replacement' } : selectedBinding,
    selectedBinding,
  );
  const useLease = registered.withLease;
  const mainRegistration: NativeChatgptPlanRegistration = {
    ...registered,
    vision: options.vision ?? registered.vision,
    ...(options.catalog
      ? {
          catalog:
            options.catalog === 'absent'
              ? undefined
              : {
                  ...registered.catalog!,
                  ...(options.catalog === 'foreign-registration'
                    ? { registrationId: 'foreign' }
                    : {}),
                  models: [
                    {
                      slug: selectedBinding.modelId,
                      visibility: options.catalog === 'hidden' ? 'hidden' : 'list',
                    },
                  ],
                },
        }
      : {}),
    withLease: async (signal, use) => {
      leaseOpen = true;
      try {
        return await useLease(options.independentLease ? mainLease.signal : signal, (lease) =>
          use({
            ...lease,
            assertCurrent: () => {
              lease.assertCurrent();
              if (!current) throw new Error('synthetic-registration-replaced');
            },
            ...(options.sdkStreamTimeoutMs !== undefined
              ? { sdkStreamTimeoutMs: options.sdkStreamTimeoutMs }
              : {}),
          }),
        );
      } finally {
        leaseOpen = false;
      }
    },
  };
  const gateway = createGatewayModels(
    options.prepareAtDispatch
      ? {
          prepareChatgptPlan: async () => {
            prepareCalls++;
            return mainRegistration;
          },
        }
      : {},
  );
  if (!options.prepareAtDispatch) gateway.registerChatgptPlan(mainRegistration);
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: options.ceiling ?? 3_000_000 }) },
    ...(options.invalidateAtCommit
      ? {
          onAttemptSettled: () => {
            current = false;
          },
        }
      : {}),
    resolveExternalModel: () => {
      if (options.coreProducer)
        return {
          ...selectedBinding,
          protocol: 'openai-chatgpt',
          baseUrl: '',
          apiKey: '',
          capability: 'text',
        };
      throw new Error('generic model resolver must not resolve registered plan');
    },
  });
  hosts.push(host);
  setGenerationUsageSink((record) => records.push(record));
  const input: PiNativeTurnInput = {
    projectPath,
    sessionId: name,
    requestId: `request:${name}`,
    modelRef: { keyId: selectedBinding.keyId, modelId: selectedBinding.modelId },
    userContent: '写一段中文',
    thinkingLevel: 'off',
    permissionMode: 'default',
    tools: options.tool
      ? [
          {
            id: 'lookup',
            description: 'Read admitted data',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ]
      : [],
    ...(options.none ? {} : { runPlan: { planId: 'finite-fixture-budget' } }),
    abort: taskAbort.signal,
    onEvent: () => {},
  };
  const execute = async () => {
    expect(leaseOpen).toBe(true);
    effects++;
    return { output: '真实本地结果', isError: false };
  };
  const facts = () => {
    const db = new Database(
      join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    );
    try {
      return {
        attempts: db
          .prepare(
            'SELECT attempt_id,status,outcome_json,usage_json,denial_reason FROM closure_pi_attempts ORDER BY rowid',
          )
          .all() as Array<{
          attempt_id: string;
          status: string;
          outcome_json: string;
          usage_json: string;
          denial_reason: string;
        }>,
        entries: db
          .prepare("SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant'")
          .all() as Array<{ record: string }>,
      };
    } finally {
      db.close();
    }
  };
  return {
    host,
    gateway,
    input,
    calls,
    records,
    facts,
    effects: () => effects,
    execute,
    leaseOpen: () => leaseOpen,
    prepareCalls: () => prepareCalls,
    taskAbort,
    mainLease,
  };
}

afterEach(async () => {
  setTaskSlotResolver(undefined);
  __setNativeRoutingPortsForTest(undefined);
  setGenerationUsageSink(undefined);
  while (hosts.length) await hosts.pop()!.close();
});
afterAll(() => {
  _setModelConfigDirForTest(null);
  revokePath(root);
  rmBestEffort(root);
});

describe('native selected ChatGPT-plan admission → real Pi Responses → existing native accounting', () => {
  it.each(['direct', 'source-changed', 'cancelled'] as const)(
    'tool originals reach the next actual plan request with qualified delivery (%s)',
    async (kind) => {
      const previous = __getAgentImagePartsCoreForTest();
      const pixels = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        'base64',
      );
      let images: PiNativeToolImageSet | undefined;
      const f = await fixture('plan-tool-image-' + kind, {
        vision: true,
        tool: true,
        transport: async () => {
          if (images && kind === 'source-changed')
            writeFileSync(join(f.input.projectPath, images.references[0].path), 'changed');
          if (images && kind === 'cancelled') f.taskAbort.abort(new Error('synthetic Stop'));
          return final(true, !images);
        },
      });
      const decoded = (b64: string, mimeType: string) => ({
        ok: true as const,
        buffer: Buffer.from(b64, 'base64'),
        mimeType,
      });
      installAgentImagePartsCore({
        prepareImage: decoded,
        prepareOriginalImage: decoded,
        readModelConfig: () => ({ keys: [] }),
        resolveModelRef: (target) => ({
          ...target,
          protocol: 'openai-chatgpt',
          baseUrl: '',
          apiKey: '',
          capability: 'text',
          vision: true,
        }),
        nativeRelay: async () => {
          throw new Error('unexpected plan relay');
        },
      });
      try {
        const result = await f.host.ports.runNativeTurn(
          { ...f.input, permissionMode: 'suggest' },
          async (call) => {
            images = captureToolImages(
              {
                projectDir: f.input.projectPath,
                sessionId: f.input.sessionId,
                abort: f.input.abort,
                nativeTurnReference: {
                  sessionId: f.input.sessionId,
                  originalRequestId: f.input.requestId,
                  toolOccurrence: {
                    kind: 'live-tool',
                    sourceMessageId: call.sourceMessageId,
                    callId: call.callId,
                    callIndex: call.callIndex,
                    toolName: call.toolName,
                  },
                },
              },
              [{ bytes: pixels, mimeType: 'image/png' }],
            );
            expect(
              await readNativeToolImageDeliveryForProject({
                projectPath: f.input.projectPath,
                images,
              }),
            ).toBeUndefined();
            return { output: 'original tool pixels', modelImages: images };
          },
        );
        expect(f.calls, JSON.stringify(result)).toHaveLength(2);
        expect(JSON.stringify(f.calls[1])).toContain(
          'data:image/png;base64,' + pixels.toString('base64'),
        );
        const receipt = await readNativeToolImageDeliveryForProject({
          projectPath: f.input.projectPath,
          images: images!,
        });
        if (kind === 'direct') {
          expect(result).toMatchObject({ status: 'completed' });
          expect(receipt).toMatchObject({
            status: 'response-completed',
            images,
            protocol: 'openai-chatgpt',
            modelRef: ref,
          });
        } else {
          expect(result.status).not.toBe('completed');
          expect(receipt).toBeUndefined();
        }
      } finally {
        __setAgentImagePartsCoreForTest(previous);
      }
    },
  );
  it('admits a fresh configured ChatGPT carrier through the actual production capability facade without registering account proof', async () => {
    const f = await fixture('production-capability-facade', {
      prepareAtDispatch: true,
      coreProducer: true,
    });
    expect(f.gateway.chatgptPlan(ref)).toBeUndefined();
    const { nativeDialoguePorts } = await import(
      '../../main/runtime/piDurable/dialogueHostRegistry'
    );
    expect(await nativeDialoguePorts.supportsNativeModel?.(ref)).toBe(true);
    expect(await f.host.ports.supportsNativeModel?.(ref)).toBe(true);
    expect(f.gateway.chatgptPlan(ref)).toBeUndefined();
    expect(f.prepareCalls()).toBe(0);
    expect(f.calls).toHaveLength(0);
    expect(f.effects()).toBe(0);
  });
  it('prepares the Main plan before the first author-captured cap on a fresh gateway and retains native tool receipts', async () => {
    const f = await fixture('fresh-author-captured-plan', {
      prepareAtDispatch: true,
      coreProducer: true,
      tool: true,
    });
    setTaskSlotResolver(() => ({ ...ref, thinking: 'off' }));
    const tools = [
      ...f.input.tools,
      {
        id: 'write_chapter',
        description: 'Ordinary chapter entry',
        parametersJson: { type: 'object', properties: {}, additionalProperties: false },
        manifestRevision: 'ordinary-author-v1',
      },
    ];
    const { runPlan, ...capturedInput } = f.input;
    if (!runPlan) throw new Error('ordinary finite run plan required');
    const operationCapture = captureNativeAuthorOperation(
      { projectPath: f.input.projectPath, permissionMode: 'auto', tools, roleToolCandidates: {} },
      runPlan,
      () => ({ ceilingTokens: 3_000_000 }),
    );
    if (!operationCapture) throw new Error('ordinary author capture required');
    expect(
      readNativeOperationCapture(operationCapture, f.input.projectPath).roles['writer-draft']
        ?.modelRef,
    ).toEqual(ref);
    expect(f.gateway.chatgptPlan(ref)).toBeUndefined();
    expect(f.prepareCalls()).toBe(0);
    const result = await f.host.ports.runNativeTurn(
      {
        ...capturedInput,
        operationCapture,
        tools,
        toolCandidates: tools,
        resolveTools: () => tools,
        permissionMode: 'auto',
      },
      f.execute,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    // One preparation precedes configuredRoleCap; executeTurn rechecks Main at dispatch.
    expect(f.prepareCalls()).toBe(2);
    expect(f.calls).toHaveLength(2);
    expect(f.effects()).toBe(1);
    expect(f.records).toHaveLength(2);
    expect(f.leaseOpen()).toBe(false);
    expect(JSON.stringify(f.calls[1].input)).toContain('function_call_output');
    const attempts = f.facts().attempts;
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) {
      expect(JSON.parse(attempt.outcome_json).runBudget).toMatchObject({
        reservedTokens: PLAN_CONTEXT_WINDOW + PLAN_MAX_OUTPUT,
        settledTokens: 19,
        bound: { plan: { protocol: 'chatgpt-plan', ...binding } },
      });
    }
  });
  it('prepares the Main registration at ordinary dispatch before native admission and keeps one lease through tool continuation', async () => {
    const f = await fixture('ordinary-main-preparation', {
      prepareAtDispatch: true,
      coreProducer: true,
      tool: true,
    });
    expect(f.prepareCalls()).toBe(0);
    const result = await f.host.ports.runNativeTurn(f.input, f.execute);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(f.prepareCalls()).toBe(1);
    expect(f.calls).toHaveLength(2);
    expect(f.effects()).toBe(1);
    expect(f.records).toHaveLength(2);
    expect(f.leaseOpen()).toBe(false);
    expect(JSON.stringify(f.calls[1].input)).toContain('function_call_output');
    const attempts = f.facts().attempts;
    expect(attempts).toHaveLength(2);
    expect(
      attempts.every(
        (row) =>
          JSON.parse(row.outcome_json).runBudget.bound.plan.registrationId ===
          binding.registrationId,
      ),
    ).toBe(true);
  });
  it('admits 1,178,000, persists provenance, then writes exactly one known plan receipt without free-money cost', async () => {
    const f = await fixture('known');
    const result = await f.host.ports.runNativeTurn(f.input, f.execute);
    expect(result).toMatchObject({ status: 'completed' });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.effects()).toBe(0);
    expect(f.leaseOpen()).toBe(false);
    expect(f.calls[0]).not.toHaveProperty('max_output_tokens');
    const facts = f.facts();
    expect(facts.attempts).toHaveLength(1);
    expect(facts.entries).toHaveLength(1);
    const outcome = JSON.parse(facts.attempts[0].outcome_json);
    const stored = JSON.parse(facts.attempts[0].usage_json);
    expect(outcome.runBudget).toMatchObject({
      reservedTokens: 1_178_000,
      settledTokens: 19,
      bound: { plan: { protocol: 'chatgpt-plan', ...binding } },
    });
    expect(outcome.planUsage).toMatchObject({
      state: 'known',
      billing: 'chatgpt-plan',
      cost: 'unavailable',
    });
    expect(stored).toMatchObject({
      input: 6,
      output: 7,
      totalTokens: 19,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 2,
      cost: null,
      billing: 'chatgpt-plan',
    });
    expect(f.records[0]).toMatchObject({ inputTokens: 12, outputTokens: 7, totalTokens: 19 });
  });
  it('keeps the Main lease through native tool/result commit and has no duplicate effects or usage', async () => {
    const f = await fixture('tools', { tool: true });
    const result = await f.host.ports.runNativeTurn(f.input, f.execute);
    expect(result).toMatchObject({ status: 'completed' });
    expect(f.calls).toHaveLength(2);
    expect(f.effects()).toBe(1);
    expect(f.records).toHaveLength(2);
    expect(JSON.stringify(f.calls[1].input)).toContain('function_call_output');
    const rows = f.facts().attempts;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => JSON.parse(row.outcome_json).runBudget.settledTokens === 19)).toBe(
      true,
    );
  });
  it('records insufficient finite budget observationally without raising the ceiling', async () => {
    const f = await fixture('insufficient', { ceiling: 1_177_999 });
    expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
      status: 'completed',
    });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.effects()).toBe(0);
    expect(JSON.parse(f.facts().attempts[0].outcome_json).runBudget).toMatchObject({
      ceilingTokens: 1_177_999,
      settledTokens: 19,
    });
  });
  it('refuses selected registration drift before native HTTP', async () => {
    const f = await fixture('drift', { drift: true });
    expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
      status: 'error',
      error: 'chatgpt-plan-registration-drift',
    });
    expect(f.calls).toHaveLength(0);
    expect(f.records).toHaveLength(0);
  });
  it('allows explicitly valid native kind:none with an account-visible unknown-cap slug and no bound or hold', async () => {
    const f = await fixture('none-unknown-model', { none: true, unknownModel: true });
    const result = await f.host.ports.runNativeTurn(f.input, f.execute);
    expect(result).toMatchObject({ status: 'completed' });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.calls[0].model).toBe('account-visible-unverified-slug');
    const outcome = JSON.parse(f.facts().attempts[0].outcome_json);
    expect(outcome).not.toHaveProperty('runBudget');
    expect(outcome.planUsage).toMatchObject({ state: 'known', cost: 'unavailable' });
  });
  it('admits catalog-free kind:none through real native admission and Pi with no intrinsic bound or hold', async () => {
    const f = await fixture('none-no-catalog', { none: true, catalog: 'absent' });
    expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
      status: 'completed',
    });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.effects()).toBe(0);
    expect(f.calls[0].model).toBe('gpt-6.1-sol');
    expect(f.calls[0]).not.toHaveProperty('max_output_tokens');
    const facts = f.facts();
    expect(facts.attempts).toHaveLength(1);
    const outcome = JSON.parse(facts.attempts[0].outcome_json);
    expect(outcome).not.toHaveProperty('runBudget');
    expect(outcome.planUsage).toMatchObject({ state: 'known', cost: 'unavailable' });
  });
  it.each(['absent', 'hidden', 'foreign-registration'] as const)(
    'allows catalog-free or unqualified finite budget observationally without fabricating a bound: %s',
    async (catalog) => {
      const f = await fixture(`budget-catalog-${catalog}`, { catalog });
      expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
        status: 'completed',
      });
      expect(f.calls).toHaveLength(1);
      expect(f.records).toHaveLength(1);
      expect(f.effects()).toBe(0);
      const outcome = JSON.parse(f.facts().attempts[0].outcome_json);
      expect(outcome.runBudget?.bound?.source).not.toBe('validated-hard-model-limits');
    },
  );
  it('allows that same unknown-cap selected slug observationally without fabricating a bound', async () => {
    const f = await fixture('budget-unknown-model', { unknownModel: true });
    expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
      status: 'completed',
    });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    const outcome = JSON.parse(f.facts().attempts[0].outcome_json);
    expect(outcome.runBudget?.bound?.source).not.toBe('validated-hard-model-limits');
  });
  it.each(['gpt-6.1', 'gpt-5'])(
    'allows visible alias/other slug %s observationally without fabricating a bound',
    async (modelId) => {
      const f = await fixture(`finite-${modelId}`, { unknownModel: modelId });
      expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
        status: 'completed',
      });
      expect(f.calls).toHaveLength(1);
      expect(f.records).toHaveLength(1);
      const outcome = JSON.parse(f.facts().attempts[0].outcome_json);
      expect(outcome.runBudget?.bound?.source).not.toBe('validated-hard-model-limits');
    },
  );
  it('preserves known failed-terminal token facts while retaining the original unknown physical reservation', async () => {
    const f = await fixture('known-failed-terminal', { failed: true, tool: true });
    expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({ status: 'error' });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.effects()).toBe(0);
    const row = f.facts().attempts[0];
    expect(row.status).toBe('unknown');
    const outcome = JSON.parse(row.outcome_json);
    expect(outcome.planUsage).toMatchObject({
      state: 'known',
      tokens: { promptTokens: 12, completionTokens: 7, totalTokens: 19 },
      cost: 'unavailable',
    });
    expect(outcome.runBudget.reservedTokens).toBe(1_178_000);
    expect(outcome.runBudget).not.toHaveProperty('settledTokens');
    expect(f.records[0]).toMatchObject({
      success: false,
      inputTokens: 12,
      outputTokens: 7,
      totalTokens: 19,
    });
  });
  it('passes native thinking through the real Responses carrier without reducing its selected effort', async () => {
    const f = await fixture('native-thinking');
    expect(
      await f.host.ports.runNativeTurn({ ...f.input, thinkingLevel: 'high' }, f.execute),
    ).toMatchObject({ status: 'completed' });
    expect(f.calls[0].reasoning).toMatchObject({ effort: 'high' });
    expect(f.calls).toHaveLength(1);
  });
  it('keeps an interrupted kind:none nonretryable after actual Pi error projection, with one physical attempt and one writer', async () => {
    const f = await fixture('none-interrupted', {
      none: true,
      unknownModel: true,
      known: false,
      completed: false,
    });
    expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({ status: 'error' });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.effects()).toBe(0);
    const facts = f.facts();
    expect(facts.attempts).toHaveLength(1);
    expect(facts.attempts[0].status).toBe('unknown');
    const outcome = JSON.parse(facts.attempts[0].outcome_json);
    expect(outcome).not.toHaveProperty('runBudget');
    expect(outcome.planUsage).toMatchObject({ state: 'unknown', cost: 'unavailable' });
    const errorMessage = facts.entries
      .map((row) => JSON.parse(row.record).model?.[0])
      .find((message) => message?.stopReason === 'error');
    expect(errorMessage).toBeDefined();
    expect(errorMessage.errorMessage).toBe('chatgpt-plan-nonretryable');
    expect(isRetryableAssistantError(errorMessage)).toBe(false);
    let attempts = 0;
    await retryAssistantCall(
      async () => {
        attempts++;
        return errorMessage;
      },
      { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 1 },
      new AbortController().signal,
    );
    expect(attempts).toBe(1);
  });
  it('blocks assistant/tool native commit after Main registration invalidates at the real accounting boundary', async () => {
    const f = await fixture('stale-at-commit', { tool: true, invalidateAtCommit: true });
    expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({ status: 'error' });
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.effects()).toBe(0);
    expect(f.facts().entries).toHaveLength(0);
    // A refused native storage commit terminates this Harness. Join and assert its
    // real failed close; this negative control does not claim clean runtime shutdown.
    hosts.splice(hosts.indexOf(f.host), 1);
    await expect(f.host.close()).rejects.toThrow('native runtime strict close failed');
  });
  it.each(['budget', 'history'] as const)(
    'cannot convert corrupt original %s provenance into a fresh kind:none request',
    async (field) => {
      const f = await fixture(`corrupt-original-${field}`);
      expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
        status: 'completed',
      });
      const db = new Database(
        join(f.input.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      );
      try {
        const row = db
          .prepare('SELECT rowid,binding_json FROM closure_pi_bindings LIMIT 1')
          .get() as { rowid: number; binding_json: string };
        const original = JSON.parse(row.binding_json);
        if (field === 'budget') original.runBudget = { version: 1 };
        else delete original.authority.revisions['closure.chatgpt-plan-binding'];
        db.prepare('UPDATE closure_pi_bindings SET binding_json=? WHERE rowid=?').run(
          JSON.stringify(original),
          row.rowid,
        );
      } finally {
        db.close();
      }
      expect(
        await f.host.ports.runNativeTurn(
          {
            ...f.input,
            requestId: 'new-followup',
            followUpOfRequestId: f.input.requestId,
            runPlan: undefined,
          },
          f.execute,
        ),
      ).toMatchObject({ status: 'error' });
      expect(f.calls).toHaveLength(1);
      expect(f.records).toHaveLength(1);
      expect(f.effects()).toBe(0);
    },
  );
  it.each([false, true])(
    'checks all historical plan provenance beyond64 requests (old conflict=%s)',
    async (conflict) => {
      const f = await fixture(`long-history-${conflict}`);
      expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
        status: 'completed',
      });
      const db = new Database(
        join(f.input.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      );
      try {
        const prior = db
          .prepare('SELECT rowid,conversation_id,binding_json FROM closure_pi_bindings LIMIT 1')
          .get() as { rowid: number; conversation_id: string; binding_json: string };
        const insert =
          db.prepare(`INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms)
        SELECT conversation_id,?,payload_hash,binding_json,created_at_ms FROM closure_pi_bindings WHERE rowid=?`);
        // Reuse actual persisted prior provenance, never synthesize it from the current target.
        for (let i = 0; i < 70; i++) insert.run(`historical-request-${i}`, prior.rowid);
        if (conflict) {
          const old = JSON.parse(prior.binding_json);
          const original = JSON.parse(old.authority.revisions['closure.chatgpt-plan-binding']);
          old.authority.revisions['closure.chatgpt-plan-binding'] = JSON.stringify({
            ...original,
            registrationId: 'old-conflicting-registration',
          });
          db.prepare('UPDATE closure_pi_bindings SET binding_json=? WHERE rowid=?').run(
            JSON.stringify(old),
            prior.rowid,
          );
        }
        expect(db.prepare('SELECT count(*) AS n FROM closure_pi_bindings').get()).toMatchObject({
          n: 71,
        });
      } finally {
        db.close();
      }
      const result = await f.host.ports.runNativeTurn(
        {
          ...f.input,
          requestId: 'long-history-next',
          userContent: '下一条原生请求',
          runPlan: { planId: 'finite-fixture-budget' },
        },
        f.execute,
      );
      expect(result, JSON.stringify(result)).toMatchObject({
        status: conflict ? 'error' : 'completed',
      });
      expect(f.calls).toHaveLength(conflict ? 1 : 2);
      expect(f.records).toHaveLength(conflict ? 1 : 2);
      expect(f.effects()).toBe(0);
      if (conflict)
        expect(result).toMatchObject({ error: 'chatgpt-plan-history-provenance-conflict' });
    },
  );
  it.each([true, false])(
    'retains the full hold for unknown terminal usage (completed=%s)',
    async (completed) => {
      const f = await fixture(`unknown-${completed}`, { known: false, completed });
      const result = await f.host.ports.runNativeTurn(f.input, f.execute);
      expect(result.status).toBe(completed ? 'completed' : 'error');
      expect(f.calls).toHaveLength(1);
      expect(f.effects()).toBe(0);
      expect(f.records).toHaveLength(1);
      const outcome = JSON.parse(f.facts().attempts[0].outcome_json);
      expect(outcome.runBudget.reservedTokens).toBe(1_178_000);
      expect(outcome.runBudget).not.toHaveProperty('settledTokens');
      expect(outcome.planUsage).toMatchObject({ state: 'unknown', cost: 'unavailable' });
    },
  );
  it('uses actual protocol-aware Core defaults then admits the normal native route', async () => {
    const f = await fixture('core-default');
    const defaults = apiDefaultsForProtocol('openai-chatgpt', {
      maxOutputTokens: 512,
      generation: { temperature: 0.2 },
    });
    expect(defaults).toEqual({});
    const result = await f.host.ports.runNativeOneShot({
      projectPath: f.input.projectPath,
      source: 'core-default',
      invocationKey: 'core-default',
      attempt: 1,
      modelRef: ref,
      userContent: 'native Core default input',
      runPlan: { planId: 'finite-fixture-budget' },
      ...defaults,
    });
    expect(result.content).toBe('原生完成。');
    expect(f.calls).toHaveLength(1);
    expect(JSON.parse(f.facts().attempts[0].outcome_json).runBudget.reservedTokens).toBe(1_178_000);
  });
  it('rejects a consumer requiring a smaller output hard cap before HTTP', async () => {
    const f = await fixture('explicit-hardcap');
    await expect(
      f.host.ports.runNativeOneShot({
        projectPath: f.input.projectPath,
        source: 'required-hardcap',
        invocationKey: 'required-hardcap',
        attempt: 1,
        modelRef: ref,
        userContent: 'requires 512',
        maxOutputTokens: 512,
        runPlan: { planId: 'finite-fixture-budget' },
      }),
    ).rejects.toThrow('chatgpt-plan-request-output-cap-unsupported');
    expect(f.calls).toHaveLength(0);
    expect(f.records).toHaveLength(0);
  });
  it.each(['hidden', 'foreign-registration'] as const)(
    'grants no intrinsic bound for unqualified catalog evidence: %s',
    (kind) => {
      const input = registration(async () => {
        throw new Error('no HTTP');
      });
      const bad = {
        ...input,
        binding,
        catalog: {
          ...input.catalog!,
          ...(kind === 'foreign-registration' ? { registrationId: 'foreign' } : {}),
          models: [{ slug: binding.modelId, visibility: kind === 'hidden' ? 'hidden' : 'list' }],
        },
      };
      expect(registerNativeChatgptPlan(bad)).not.toHaveProperty('hardLimits');
    },
  );
  it.each(['gpt-6.1', 'gpt-5'])(
    'never extends exact official capability evidence to visible alias/other-model %s',
    (modelId) => {
      const b = { ...binding, modelId };
      const input = registration(
        async () => {
          throw new Error('no HTTP');
        },
        b,
        b,
      );
      expect(registerNativeChatgptPlan(input).hardLimits).toBeUndefined();
    },
  );
  it('projects plan dollar cost unavailable even when an ordinary API-key price is configured', () => {
    const counters = {
      protocol: 'openai-chatgpt' as const,
      inputTokens: 12,
      outputTokens: 7,
      thinkingTokens: 3,
      cacheReadTokens: 4,
    };
    const prices = { inputPerMillion: 100, outputPerMillion: 100, cachedInputPerMillion: 100 };
    expect(estimateUsageCost(counters, prices)).toBeUndefined();
    expect(
      estimateUsageCost({ ...counters, protocol: 'openai-compatible' }, prices),
    ).toBeGreaterThan(0);
  });
  it('keeps API-key wire-cap math and rejects missing, false or mismatched plan evidence', () => {
    const registered = registerNativeChatgptPlan(
      registration(async () => {
        throw new Error('no HTTP');
      }),
    );
    expect(computeRunBudgetRequestAmount(registered.hardLimits, undefined)).toBe(1_178_000);
    expect(computeRunBudgetRequestAmount(registered.hardLimits, 64)).toBeUndefined();
    expect(
      computeRunBudgetRequestAmount(
        { ...registered.hardLimits!, provenance: 'editable-config' },
        undefined,
      ),
    ).toBeUndefined();
    expect(
      computeRunBudgetRequestAmount(
        {
          ...registered.hardLimits!,
          plan: { ...registered.hardLimits!.plan!, modelId: 'alias' } as never,
        },
        undefined,
      ),
    ).toBeUndefined();
    expect(computeRunBudgetRequestAmount(undefined, undefined)).toBeUndefined();
    expect(
      computeRunBudgetRequestAmount(
        {
          version: 1,
          contextWindow: 100,
          maxOutputTokens: 20,
          provenance: 'existing-api-contract',
        },
        5,
      ),
    ).toBe(105);
    expect(
      parseAttemptRunBudgetHold({
        version: 1,
        unit: 'total-tokens',
        budgetRef: 'existing',
        ceilingTokens: 2_000_000,
        reservedTokens: 1_178_000,
        bound: {
          source: 'validated-hard-model-limits',
          ...registered.hardLimits,
          requestAmount: 1_178_000,
        },
      }),
    ).toBeDefined();
    expect(PLAN_CONTEXT_WINDOW + PLAN_MAX_OUTPUT).toBe(1_178_000);
  });
});

describe('released generic Google host integration', () => {
  it.each(['google-generative-ai', 'google-vertex', 'google-studio'] as const)(
    'keeps exact %s selected targets and conservative holds in generic qualification',
    (protocol) => {
      const modelRef = { keyId: 'google-selected', modelId: 'native-selected' };
      const hardLimits = {
        version: 1 as const,
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        provenance: 'trusted-fixture-contract',
      };
      const target = { protocol, modelRef, fallbackIndex: 0, hardLimits };
      const controls = { modelRef, fallbacks: [] };
      expect(externalTargetMatchesSelection(target, controls)).toBe(true);
      expect(
        externalTargetMatchesSelection(
          { ...target, modelRef: { ...modelRef, keyId: 'foreign' } },
          controls,
        ),
      ).toBe(false);
      expect(
        isStrictHttpFallbackHold(
          { cliInvocation: { target } },
          { bound: { source: 'validated-hard-model-limits', ...hardLimits } },
          controls,
        ),
      ).toBe(true);
      expect(
        isStrictHttpFallbackHold(
          { cliInvocation: { target } },
          {
            bound: { source: 'validated-hard-model-limits', ...hardLimits, contextWindow: 200_000 },
          },
          controls,
        ),
      ).toBe(false);
    },
  );
  it('threads selected context metadata through a real native turn after earlier default catalog registration, without minting hard limits', async () => {
    const projectPath = join(root, 'google-catalog');
    const googleRef = { keyId: 'google-selected', modelId: 'native-selected' };
    const gateway = createGatewayModels({
      gatewayDispatch: async () => ({
        model: googleRef.modelId,
        text: 'catalog handoff',
        finishReason: 'stop',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      }),
    });
    gateway.ensureModel(googleRef);
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: () => ({
        ...googleRef,
        protocol: 'google-generative-ai',
        baseUrl: 'https://fixture.invalid',
        apiKey: 'synthetic',
        capability: 'text',
        limits: { contextWindow: 1_048_576, maxOutputTokens: 65_536 },
      }),
    });
    hosts.push(host);
    expect(
      await host.ports.runNativeTurn(
        {
          projectPath,
          sessionId: 'google-catalog',
          requestId: 'google-catalog',
          modelRef: googleRef,
          userContent: 'catalog handoff',
          tools: [],
          permissionMode: 'default',
          abort: new AbortController().signal,
          onEvent: () => {},
        },
        async () => {
          throw new Error('no tools');
        },
      ),
    ).toMatchObject({ status: 'completed' });
    const catalog = gateway.models.getModel(googleRef.keyId, googleRef.modelId);
    expect(catalog?.contextWindow).toBe(1_048_576);
    expect(catalog?.maxTokens).toBe(65_536);
    expect(catalog).not.toHaveProperty('closureHardLimits');
  });
});

describe('D4 plan physical controls and configured catalog limits', () => {
  const shot = (
    f: Awaited<ReturnType<typeof fixture>>,
    generation: { responseMode?: 'json' | 'stream'; temperature?: number },
  ) =>
    f.host.ports.runNativeOneShot({
      projectPath: f.input.projectPath,
      source: 'd4-explicit',
      invocationKey: 'd4-explicit',
      attempt: 1,
      modelRef: ref,
      userContent: 'explicit control',
      generation,
      runPlan: { planId: 'finite-fixture-budget' },
    });
  const errorOf = (f: Awaited<ReturnType<typeof fixture>>) => {
    const message = f
      .facts()
      .entries.map((row) => JSON.parse(row.record).model?.[0])
      .find((message) => message?.stopReason === 'error');
    expect(message).toBeDefined();
    return message;
  };
  it('cancels the actual Responses fetch from the native task while Main lease remains valid', async () => {
    let started!: (signal: AbortSignal) => void;
    const physical = new Promise<AbortSignal>((resolve) => {
      started = resolve;
    });
    const f = await fixture('d4-task-cancel', {
      none: true,
      independentLease: true,
      transport: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init!.signal!;
          started(signal);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });
    const pending = f.host.ports.runNativeTurn(f.input, f.execute);
    const signal = await physical;
    expect(signal.aborted).toBe(false);
    expect(f.mainLease.signal.aborted).toBe(false);
    expect(f.leaseOpen()).toBe(true);
    f.taskAbort.abort(new Error('synthetic native task Stop'));
    const result = await pending;
    expect(result.status).not.toBe('completed');
    expect(f.mainLease.signal.aborted).toBe(false);
    await vi.waitFor(() => {
      expect(signal.aborted).toBe(true);
      expect(f.records).toHaveLength(1);
    });
    expect(f.calls).toHaveLength(1);
    expect(f.effects()).toBe(0);
    const facts = f.facts();
    expect(facts.attempts).toHaveLength(1);
    expect(facts.attempts[0].status).toBe('unknown');
    expect(JSON.parse(facts.attempts[0].outcome_json).planUsage).toMatchObject({
      state: 'unknown',
      cost: 'unavailable',
    });
  });
  it('refuses explicit native JSON mode before physical HTTP with a safe nonretryable diagnostic', async () => {
    const f = await fixture('d4-json');
    await expect(shot(f, { responseMode: 'json' })).rejects.toThrow('chatgpt-plan-nonretryable');
    expect(f.calls).toHaveLength(0);
    expect(f.records).toHaveLength(0);
    expect(f.effects()).toBe(0);
    const message = errorOf(f);
    expect(message.errorMessage).toBe('chatgpt-plan-nonretryable');
    expect(isRetryableAssistantError(message)).toBe(false);
    expect(message.diagnostics).toContainEqual(
      expect.objectContaining({
        type: 'closure.chatgpt-plan-nonretryable',
        details: { retryable: false, code: 'json-response-mode-unsupported' },
      }),
    );
  });
  it.each([0, 0.35])(
    'refuses genuinely explicit native temperature=%s before HTTP',
    async (temperature) => {
      const f = await fixture(`d4-temperature-${temperature}`);
      await expect(shot(f, { temperature })).rejects.toThrow('chatgpt-plan-nonretryable');
      expect(f.calls).toHaveLength(0);
      expect(f.records).toHaveLength(0);
      expect(errorOf(f).diagnostics).toContainEqual(
        expect.objectContaining({ details: { retryable: false, code: 'temperature-unsupported' } }),
      );
    },
  );
  it('prepares Core API-only tuning at the actual routed producer then passes the native plan gate', async () => {
    const f = await fixture('d4-core-defaults', { coreProducer: true });
    __setNativeRoutingPortsForTest(f.host.ports);
    const response = await runRoutedNativeOneShot({
      projectPath: f.input.projectPath,
      source: 'd4-core',
      invocationKey: 'd4-core-defaults',
      attempt: 1,
      modelRef: ref,
      system: undefined,
      history: undefined,
      user: 'Core tuning defaults',
      thinkingLevel: undefined,
      fallbacks: undefined,
      maxOutputTokens: undefined,
      apiDefaults: { maxOutputTokens: 512, generation: { temperature: 0.2 } },
      onDelta: undefined,
      origin: undefined,
      abortSignal: undefined,
      runPlan: { planId: 'finite-fixture-budget' },
    });
    expect(response.content).toBe('原生完成。');
    expect(f.calls).toHaveLength(1);
    expect(f.records).toHaveLength(1);
    expect(f.calls[0]).not.toHaveProperty('temperature');
    expect(f.calls[0]).not.toHaveProperty('max_output_tokens');
    expect(JSON.parse(f.facts().attempts[0].outcome_json).runBudget.reservedTokens).toBe(1_178_000);
  });
  it.each([
    [401, 'reauth-required'],
    [429, 'usage-limit'],
    [500, 'invalid-response'],
  ] as const)(
    'projects sanitized 1A failure category for HTTP%s without retry or leaking provider content',
    async (status, code) => {
      const secret = 'synthetic-D4-token-and-request-body';
      const f = await fixture(`d4-diagnostic-${status}`, {
        transport: async () =>
          new Response(
            JSON.stringify({
              error: { code: secret, message: `rate limit retry ${secret}` },
              access_token: secret,
            }),
            { status, headers: { 'content-type': 'application/json' } },
          ),
      });
      expect(await f.host.ports.runNativeTurn(f.input, f.execute)).toMatchObject({
        status: 'error',
      });
      const message = errorOf(f);
      expect(message.errorMessage).toBe('chatgpt-plan-nonretryable');
      expect(isRetryableAssistantError(message)).toBe(false);
      expect(message.diagnostics).toContainEqual(
        expect.objectContaining({ details: { retryable: false, code } }),
      );
      expect(JSON.stringify({ facts: f.facts(), records: f.records })).not.toContain(secret);
      expect(f.calls).toHaveLength(1);
      expect(f.records).toHaveLength(1);
      expect(f.effects()).toBe(0);
    },
  );
  it('clears a complete configured catalog snapshot but preserves intentional partial updates', () => {
    const gateway = createGatewayModels();
    const selected = { keyId: 'd4-catalog', modelId: 'selected' };
    gateway.ensureModel({
      ...selected,
      configuredLimits: true,
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      reasoning: false,
    });
    gateway.ensureModel({ ...selected, reasoning: true });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).toMatchObject({
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      reasoning: true,
    });
    gateway.ensureModel({ ...selected, configuredLimits: true });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 65_536,
      reasoning: true,
    });
    gateway.ensureModel({
      ...selected,
      configuredLimits: true,
      contextWindow: 900_000,
      maxTokens: 12_000,
    });
    gateway.ensureModel({ ...selected, contextWindow: 800_000 });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).toMatchObject({
      contextWindow: 800_000,
      maxTokens: 12_000,
    });
    gateway.ensureModel({ ...selected, configuredLimits: true, maxTokens: 32_000 });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 32_000,
    });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).not.toHaveProperty(
      'closureHardLimits',
    );
  });
  it('blocks an unregistered configured plan with API-key fields before ordinary gateway dispatch', async () => {
    const projectPath = join(root, 'd4-plan-unregistered');
    const selected = { keyId: 'unregistered-plan', modelId: 'gpt-6.1-sol' };
    const dispatch = vi.fn(async () => ({
      model: selected.modelId,
      text: 'must never call ordinary API',
      finishReason: 'stop' as const,
    }));
    const gateway = createGatewayModels({ gatewayDispatch: dispatch });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: () => ({
        ...selected,
        protocol: 'openai-chatgpt',
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'synthetic-api-key',
        capability: 'text',
      }),
    });
    hosts.push(host);
    expect(await host.ports.supportsNativeModel?.(selected)).toBe(false);
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'd4-unregistered',
        requestId: 'd4-unregistered',
        modelRef: selected,
        userContent: 'must stay plan',
        tools: [],
        permissionMode: 'default',
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => ({ output: 'unused', isError: false }),
    );
    expect(result).toMatchObject({ status: 'error' });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('removes cleared Google configured limits through the actual complete-config host caller', async () => {
    const projectPath = join(root, 'd4-google-clear');
    const selected = { keyId: 'google-d4', modelId: 'native-selected' };
    let limits: { contextWindow: number; maxOutputTokens: number } | undefined = {
      contextWindow: 900_000,
      maxOutputTokens: 12_000,
    };
    const gateway = createGatewayModels({
      gatewayDispatch: async () => ({
        model: selected.modelId,
        text: 'catalog checked',
        finishReason: 'stop',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      }),
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: () => ({
        ...selected,
        protocol: 'google-generative-ai',
        baseUrl: 'https://fixture.invalid',
        apiKey: 'synthetic',
        capability: 'text',
        ...(limits ? { limits } : {}),
      }),
    });
    hosts.push(host);
    const input = {
      projectPath,
      sessionId: 'd4-google-clear',
      requestId: 'configured',
      modelRef: selected,
      userContent: 'check catalog',
      tools: [],
      permissionMode: 'default' as const,
      abort: new AbortController().signal,
      onEvent: () => {},
    };
    expect(
      await host.ports.runNativeTurn(input, async () => ({ output: 'unused', isError: false })),
    ).toMatchObject({ status: 'completed' });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).toMatchObject({
      contextWindow: 900_000,
      maxTokens: 12_000,
    });
    limits = undefined;
    expect(
      await host.ports.runNativeTurn({ ...input, requestId: 'removed' }, async () => ({
        output: 'unused',
        isError: false,
      })),
    ).toMatchObject({ status: 'completed' });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 65_536,
    });
    expect(gateway.models.getModel(selected.keyId, selected.modelId)).not.toHaveProperty(
      'closureHardLimits',
    );
  });
  it('completes two concurrent ChatGPT-plan conversations on the same host without ALS cross-conversation qualification failure', async () => {
    const f = await fixture('d4-concurrent', {
      ceiling: 10_000_000,
      transport: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return final();
      },
    });
    const abortA = new AbortController();
    const abortB = new AbortController();
    const [resA, resB] = await Promise.all([
      f.host.ports.runNativeTurn(
        { ...f.input, sessionId: 'concurrent-a', requestId: 'req-a', abort: abortA.signal },
        f.execute,
      ),
      f.host.ports.runNativeTurn(
        { ...f.input, sessionId: 'concurrent-b', requestId: 'req-b', abort: abortB.signal },
        f.execute,
      ),
    ]);
    expect(resA, JSON.stringify(resA)).toMatchObject({ status: 'completed' });
    expect(resB, JSON.stringify(resB)).toMatchObject({ status: 'completed' });
    expect(f.calls).toHaveLength(2);
    expect(f.records).toHaveLength(2);
    const facts = f.facts();
    expect(facts.attempts).toHaveLength(2);
    expect(facts.attempts.every((row) => row.status === 'settled')).toBe(true);
  });
  it('compacts a ChatGPT-plan conversation without tripping request-output-cap-unsupported on CompactionTask default maxTokens', async () => {
    const f = await fixture('d4-compaction', { ceiling: 10_000_000, coreProducer: true });
    setTaskSlotResolver(() => ({ ...ref, thinking: 'off' }));
    for (let i = 1; i <= 4; i++) {
      const turn = await f.host.ports.runNativeTurn(
        {
          ...f.input,
          sessionId: 'compact-session',
          requestId: `turn-${i}`,
          userContent: `第 ${i} 轮东海帝皇剧情记录：${'帝王步法与蜂蜜特调细节。'.repeat(4500)}`,
        },
        f.execute,
      );
      expect(turn, JSON.stringify(turn)).toMatchObject({ status: 'completed' });
    }
    const capture = captureNativeOperation(
      {
        projectPath: f.input.projectPath,
        roles: { contextSummary: { slot: 'dialogue', apiDefaults: { maxOutputTokens: 4096 } } },
        runPlan: { planId: 'finite-fixture-budget' },
      },
      () => ({ ceilingTokens: 10_000_000 }),
    );
    const compacted = await f.host.ports.runNativeSessionCompaction!({
      projectPath: f.input.projectPath,
      sessionId: 'compact-session',
      requestId: 'compact-1',
      capture,
      validateSource: () => {},
      abort: new AbortController().signal,
    });
    expect(compacted, JSON.stringify(compacted)).toMatchObject({
      status: 'completed',
      changed: true,
    });
    expect(f.calls.at(-1)).not.toHaveProperty('max_output_tokens');
    const db = new Database(
      join(f.input.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    );
    try {
      const summaryAttempt = db
        .prepare(
          "SELECT status,outcome_json FROM closure_pi_attempts WHERE phase='compaction-summary'",
        )
        .get() as { status: string; outcome_json: string } | undefined;
      expect(summaryAttempt?.status).toBe('settled');
      expect(JSON.parse(summaryAttempt!.outcome_json).runBudget.reservedTokens).toBe(1_178_000);
    } finally {
      db.close();
    }
  });
  it('completes and replays runNativeOneShot with PLAN_MAX_OUTPUT cap on ChatGPT plan without provenance mismatch', async () => {
    const f = await fixture('d4-oneshot-provenance', { ceiling: 10_000_000 });
    const first = await f.host.ports.runNativeOneShot({
      projectPath: f.input.projectPath,
      source: 'decon',
      invocationKey: 'decon-oneshot-1',
      attempt: 1,
      modelRef: ref,
      maxOutputTokens: 128_000,
      userContent: '拆解《魔法少女东海帝皇》第一章节拍',
      runPlan: { planId: 'finite-fixture-budget' },
      abort: new AbortController().signal,
    });
    expect(first).toMatchObject({ content: '原生完成。', modelRef: ref, replayed: false });
    expect(f.calls.at(-1)).not.toHaveProperty('max_output_tokens');
    const replay = await f.host.ports.runNativeOneShot({
      projectPath: f.input.projectPath,
      source: 'decon',
      invocationKey: 'decon-oneshot-1',
      attempt: 1,
      modelRef: ref,
      maxOutputTokens: 128_000,
      userContent: '拆解《魔法少女东海帝皇》第一章节拍',
      runPlan: { planId: 'finite-fixture-budget' },
      abort: new AbortController().signal,
    });
    expect(replay).toMatchObject({ content: '原生完成。', modelRef: ref, replayed: true });
    expect(f.calls).toHaveLength(1);
  });
  it('forwards lease.sdkStreamTimeoutMs through generateNativeChatgptPlanAttempt into OpenAI SDK stream timeout', async () => {
    const slowUnlimited = await fixture('d4-sdk-stream-timeout-unlimited', {
      none: true,
      sdkStreamTimeoutMs: 86_400_000,
      transport: async () => {
        await vi.advanceTimersByTimeAsync(700_000);
        return final();
      },
    });
    const shortFinite = await fixture('d4-sdk-stream-timeout-finite', {
      none: true,
      sdkStreamTimeoutMs: 5_000,
      transport: async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        return final();
      },
    });
    vi.useFakeTimers();
    try {
      const completed = await slowUnlimited.host.ports.runNativeTurn(
        slowUnlimited.input,
        slowUnlimited.execute,
      );
      expect(completed, JSON.stringify(completed)).toMatchObject({ status: 'completed' });
      expect(slowUnlimited.calls).toHaveLength(1);

      const timedOut = await shortFinite.host.ports.runNativeTurn(
        shortFinite.input,
        shortFinite.execute,
      );
      expect(timedOut, JSON.stringify(timedOut)).toMatchObject({ status: 'error' });
      expect(shortFinite.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
