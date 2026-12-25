import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CliProtocol,
  CliTurnInput,
  ResolvedModel,
  TavernPresetAsset,
  TavernProjectBinding,
  TavernSamplingOverridePolicy,
} from '@closure/shared-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  prepareTavernAttempt,
  type TavernAttemptPrepContext,
} from '@closure/creative-domains/runtime/tavernCompat/carrier/carrierAttemptPrep';
import { prepareCliTavernTurn } from '@closure/creative-domains/runtime/tavernCompat/carrier/cliTavernL1L2Bridge';
import { adaptTavernParams, computeSha256Hex } from '@closure/creative-domains/runtime/tavernCompat/l1';
import {
  cloneDefaultTavernBinding,
  createDiagnosticRingBuffer,
  createTavernAssetStore,
} from '@closure/creative-domains/runtime/tavernCompat/store';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makePreset(): TavernPresetAsset {
  return {
    id: 'preset-sampling-test',
    name: 'Sampling Policy Preset',
    sha256: computeSha256Hex('preset-sampling-test-v1'),
    importedAt: '2026-12-13T00:00:00.000Z',
    originalFilename: 'sampling-policy.json',
    sampling: {
      temperature: 1.15,
      top_p: 0.92,
      top_k: 40,
      min_p: 0.05,
      frequency_penalty: 0.3,
      presence_penalty: 0.2,
      seed: 42,
      openai_max_tokens: 2048,
      reasoning_effort: 'high',
      show_thoughts: true,
      assistant_prefill: '雨声渐密。',
      squash_system_messages: true,
    },
    prompts: [
      {
        identifier: 'sys_a',
        name: 'Sys A',
        role: 'system',
        enabled: true,
        content: '[L1_BLOCK_A]',
      },
      {
        identifier: 'sys_b',
        name: 'Sys B',
        role: 'system',
        enabled: true,
        content: '[L1_BLOCK_B]',
      },
      { identifier: 'chatHistory', name: 'Chat History', marker: true, enabled: true, content: '' },
    ],
    prompt_order: [
      {
        character_id: 100001,
        order: [
          { identifier: 'sys_a', enabled: true },
          { identifier: 'sys_b', enabled: true },
          { identifier: 'chatHistory', enabled: true },
        ],
      },
    ],
    embeddedRegexScripts: [],
    embeddedScripts: [],
  };
}

function makePrepContext(opts: {
  protocol: ResolvedModel['protocol'];
  modelId: string;
  bridgeProtocol: TavernAttemptPrepContext['bridgeProtocol'];
  samplingOverridePolicy?: TavernSamplingOverridePolicy;
  requestMaxTokens?: number;
}) {
  const store = createTavernAssetStore({ baseDir: makeTempDir('closure-sampling-store-') });
  const projectPath = makeTempDir('closure-sampling-proj-');
  store.recordDisclaimer({
    scope: 'module_unlock',
    targetId: 'tavern-compat-module',
    disclaimerVersion: '1.0',
    acceptedAt: '2026-12-13T00:00:00.000Z',
  });
  const preset = makePreset();
  store.savePreset(preset);
  const diagnostics = createDiagnosticRingBuffer();
  const binding: TavernProjectBinding = {
    ...cloneDefaultTavernBinding(),
    enabledTracks: { allAges: true, r18: true },
    routingMode: 'raw_st_passthrough',
    activePresetId: preset.id,
    ...(opts.samplingOverridePolicy ? { samplingOverridePolicy: opts.samplingOverridePolicy } : {}),
  };
  const ctx: TavernAttemptPrepContext = {
    input: {
      resolved: {
        keyId: 'k1',
        modelId: opts.modelId,
        protocol: opts.protocol,
        baseUrl: 'https://api.example.invalid/v1',
        apiKey: '',
        capability: 'text',
      },
      request: {
        model: opts.modelId,
        maxTokens: opts.requestMaxTokens ?? 8192,
        messages: [
          { role: 'system', content: '[NATIVE_SYS]' },
          { role: 'user', content: '写一段雨夜场景。' },
        ],
      },
      projectPath,
      runDirect: async () => ({ model: opts.modelId, text: '' }),
    },
    deps: {},
    projectId: 'proj-sampling',
    projectPath,
    binding,
    assetStore: store,
    diagnostics,
    knownSecrets: [],
    effectiveRatingTrack: 'all_ages',
    policyTrack: 'all_ages',
    scene: 'chapter_draft',
    role: 'prose_writer',
    routingMode: 'raw_st_passthrough',
    activePresetId: preset.id,
    bridgeProtocol: opts.bridgeProtocol,
    isHttpFull: opts.bridgeProtocol !== null,
    originalGoal: '写一段雨夜场景。',
  };
  return { ctx, diagnostics, store, projectPath, preset };
}

describe('Tavern samplingOverridePolicy & protocol capability whitelisting', () => {
  it('defaults to closure_wins: preserves native sampling/thinking/maxTokens & L1 squash while emitting info diagnostic', async () => {
    const { ctx, diagnostics } = makePrepContext({
      protocol: 'openai-compatible',
      modelId: 'gpt-4o',
      bridgeProtocol: 'openai',
    });
    const prep = await prepareTavernAttempt(ctx, false);
    expect(prep.adaptedParams).toBeUndefined();
    expect(prep.clippedParams).toEqual([]);
    expect(prep.compiledRequest.maxTokens).toBe(8192);
    const sysMsgs = prep.compiledRequest.messages.filter((m) => m.role === 'system');
    expect(sysMsgs).toHaveLength(1);
    expect(String(sysMsgs[0]?.content)).toContain('[L1_BLOCK_A]');
    expect(String(sysMsgs[0]?.content)).toContain('[L1_BLOCK_B]');
    expect(
      diagnostics
        .list('proj-sampling')
        .some(
          (d) =>
            d.stage === 'protocol_adapter' &&
            d.message.includes('samplingOverridePolicy=closure_wins'),
        ),
    ).toBe(true);
  });

  it('sampling_only passes decoding knobs on HTTP API while omitting thinking/maxTokens/prefill and keeping protocol conflict clipping', async () => {
    const { ctx } = makePrepContext({
      protocol: 'openai-compatible',
      modelId: 'gpt-4o',
      bridgeProtocol: 'openai',
      samplingOverridePolicy: 'sampling_only',
    });
    const prep = await prepareTavernAttempt(ctx, false);
    expect(prep.adaptedParams?.params).toMatchObject({
      temperature: 1.15,
      top_p: 0.92,
      frequency_penalty: 0.3,
      presence_penalty: 0.2,
      seed: 42,
    });
    expect(prep.adaptedParams?.params.max_tokens).toBeUndefined();
    expect(prep.adaptedParams?.thinkingParams).toEqual({});
    expect(prep.adaptedParams?.assistantPrefill).toBeNull();
    expect(prep.compiledRequest.maxTokens).toBe(8192);
    expect(prep.clippedParams.map((c) => c.param)).toEqual(
      expect.arrayContaining(['top_k', 'min_p']),
    );

    const o3 = adaptTavernParams(makePreset().sampling, {
      protocol: 'openai',
      modelId: 'o3',
      policy: 'sampling_only',
    });
    expect(o3.params.temperature).toBeUndefined();
    expect(o3.params.top_p).toBeUndefined();
    expect(o3.thinkingParams).toEqual({});
    expect(o3.deleteBodyKeys).toEqual(['temperature', 'top_p']);
  });

  it('preset_wins passes full adapted params + Math.min maxTokens clamp across OpenAI/Anthropic/Google', async () => {
    const oai = await prepareTavernAttempt(
      makePrepContext({
        protocol: 'openai-compatible',
        modelId: 'gpt-4o',
        bridgeProtocol: 'openai',
        samplingOverridePolicy: 'preset_wins',
      }).ctx,
      false,
    );
    expect(oai.adaptedParams?.params.temperature).toBe(1.15);
    expect(oai.adaptedParams?.thinkingParams.reasoning_effort).toBe('high');
    expect(oai.compiledRequest.maxTokens).toBe(2048);

    const claude = await prepareTavernAttempt(
      makePrepContext({
        protocol: 'anthropic-compatible',
        modelId: 'claude-opus-4-6',
        bridgeProtocol: 'anthropic',
        samplingOverridePolicy: 'preset_wins',
      }).ctx,
      false,
    );
    expect(claude.adaptedParams?.thinkingParams.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    });
    expect(claude.adaptedParams?.params.temperature).toBeUndefined();
    expect(claude.adaptedParams?.deleteBodyKeys).toEqual(['temperature', 'top_p', 'top_k']);

    const gemini = await prepareTavernAttempt(
      makePrepContext({
        protocol: 'google-generative-ai',
        modelId: 'gemini-3-pro',
        bridgeProtocol: 'google',
        samplingOverridePolicy: 'preset_wins',
      }).ctx,
      false,
    );
    expect(gemini.adaptedParams?.thinkingParams.thinkingConfig).toEqual({
      thinkingLevel: 'HIGH',
      includeThoughts: true,
    });
    expect(gemini.compiledRequest.maxTokens).toBe(2048);
  });

  it('openai-chatgpt clips unsupported raw sampling/penalties/prefill/max_tokens and allows only normalized reasoning_effort under preset_wins', async () => {
    const run = (policy: TavernSamplingOverridePolicy) =>
      prepareTavernAttempt(
        makePrepContext({
          protocol: 'openai-chatgpt',
          modelId: 'gpt-5.4',
          bridgeProtocol: null,
          samplingOverridePolicy: policy,
        }).ctx,
        false,
      );
    const [cw, so, pw] = await Promise.all([
      run('closure_wins'),
      run('sampling_only'),
      run('preset_wins'),
    ]);
    expect(cw.adaptedParams).toBeUndefined();
    expect(cw.compiledRequest.maxTokens).toBe(8192);

    expect(so.adaptedParams?.params).toEqual({});
    expect(so.adaptedParams?.thinkingParams).toEqual({});
    expect(so.clippedParams.map((c) => c.param)).toEqual(
      expect.arrayContaining(['temperature', 'top_p', 'frequency_penalty', 'seed']),
    );
    expect(so.compiledRequest.maxTokens).toBe(8192);

    expect(pw.adaptedParams?.params).toEqual({});
    expect(pw.adaptedParams?.assistantPrefill).toBeNull();
    expect(pw.adaptedParams?.thinkingParams).toEqual({ reasoning_effort: 'high' });
    expect(pw.clippedParams.map((c) => c.param)).toEqual(
      expect.arrayContaining(['temperature', 'top_p', 'openai_max_tokens', 'assistant_prefill']),
    );
    expect(pw.compiledRequest.maxTokens).toBe(8192);
  });

  it('ACP/CLI protocols never inject raw sampling knobs or tamper with maxTokens and report skipped diagnostics', async () => {
    for (const protocol of ['antigravity-cli', 'claude-code-cli', 'codex-cli'] as CliProtocol[]) {
      const { ctx, diagnostics, store, projectPath, preset } = makePrepContext({
        protocol,
        modelId: 'gemini-4-neon-high',
        bridgeProtocol: null,
        samplingOverridePolicy: 'preset_wins',
      });
      const prep = await prepareTavernAttempt(ctx, false);
      expect(prep.adaptedParams).toBeUndefined();
      expect(prep.compiledRequest.maxTokens).toBe(8192);
      expect(prep.clippedParams.map((c) => c.param)).toEqual(
        expect.arrayContaining(['temperature', 'reasoning_effort', 'openai_max_tokens']),
      );
      expect(
        diagnostics
          .list('proj-sampling')
          .some((d) => d.stage === 'protocol_adapter' && d.strippedParams?.includes('temperature')),
      ).toBe(true);

      mkdirSync(path.join(projectPath, '.closure'), { recursive: true });
      writeFileSync(
        path.join(projectPath, '.closure', 'tavern-binding.json'),
        JSON.stringify({
          version: 1,
          enabledTracks: { allAges: true, r18: true },
          routingMode: 'raw_st_passthrough',
          activePresetId: preset.id,
          samplingOverridePolicy: 'preset_wins',
        }),
        'utf8',
      );
      const cliInput: CliTurnInput = {
        budget: {
          mode: 'cli-observed',
          deadlineMs: Date.now() + 60_000,
          maxVisibleRounds: 4,
          reservationTokens: 0,
        },
        nativeReference: {
          conversationId: 'c1',
          originalRequestId: 'r1',
          taskId: 't1',
          attemptId: 'a1',
        },
        protocol,
        executable: '/bin/fake-cli',
        keyId: 'k1',
        modelId: 'm1',
        projectPath,
        sessionId: 's1',
        requestId: 'r1',
        mode: 'text-only',
        system: 'BASE',
        messages: [{ role: 'user', content: '测试' }],
        tools: [],
        maxRounds: 2,
        signal: new AbortController().signal,
      };
      const cliPrep = prepareCliTavernTurn(cliInput, { assetStore: store });
      expect(cliPrep?.samplingSkippedKeys).toEqual(
        expect.arrayContaining(['temperature', 'reasoning_effort']),
      );
      expect(cliPrep?.samplingSkippedReason).toContain('ACP/CLI');
    }
  });
});
