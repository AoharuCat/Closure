import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TAVERN_PROJECT_BINDING,
  TAVERN_BLOCK_ACTIONS,
  TAVERN_BLOCK_CATEGORIES,
  TAVERN_COMPAT_IPC_CHANNELS,
  TAVERN_CONFLICT_LEVELS,
  TAVERN_OVERLAP_KINDS,
  TAVERN_PLUGIN_TIERS,
  TAVERN_RAW_JSON_MAX_CHARS,
  TAVERN_ROLE_ARCHETYPES,
  TAVERN_SCENE_KEYS,
  decisionPurposeSchema,
  decisionRequestSchema,
  enhancedAllAgesTrackPolicySchema,
  enhancedExecutionModeSchema,
  enhancedGenerationConfigIssues,
  enhancedGenerationConfigSchema,
  enhancedR18TrackPolicySchema,
  resolveEnhancedGenerationForTrack,
  tavernCompatPushEventSchema,
  tavernCompileMatrixRequestSchema,
  tavernCompileMatrixResultSchema,
  tavernDiagnosticEntrySchema,
  tavernDisclaimerReceiptSchema,
  tavernDomainAllowlistEntrySchema,
  tavernMatrixCellSchema,
  tavernMutateAssetRequestSchema,
  tavernMutateAssetResultSchema,
  tavernOverlapAssessmentSchema,
  tavernPresetAssetSchema,
  tavernPresetPromptEntrySchema,
  tavernProjectBindingSchema,
  tavernQueryRequestSchema,
  tavernQueryResultSchema,
  tavernRegexScriptSchema,
  tavernRegexSetAssetSchema,
  tavernResolveAllowlistRequestSchema,
  tavernResolveAllowlistResultSchema,
  tavernRoleRoutingMatrixSchema,
  tavernSamplingParamsSchema,
  tavernSandboxPanelRequestSchema,
  tavernSandboxPanelResultSchema,
  tavernSaveBindingRequestSchema,
  tavernSaveBindingResultSchema,
  tavernScriptAssetSchema,
  tavernTriggerButtonRequestSchema,
  tavernTriggerButtonResultSchema,
} from '../src/index';
import {
  IPC_CHANNEL_POLICY_MAP,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_NAMESPACE_MEMBERS,
  PRELOAD_TOP_LEVEL_KEYS,
  getIpcChannelPolicy,
} from '../src/ipc/channelRegistry';

const SHA256_A = 'a'.repeat(64);
const SHA256_B = 'b'.repeat(64);
const NOW_ISO = '2026-12-05T08:00:00.000Z';

describe('tavernCompat ST 1:1 preset, regex, script & sampling contracts', () => {
  it('parses ST prompt entries losslessly with passthrough extension fields', () => {
    const parsed = tavernPresetPromptEntrySchema.parse({
      identifier: 'main',
      name: 'Main Prompt',
      role: 'system',
      content: 'Write vividly for {{char}} and {{user}}.',
      system_prompt: true,
      marker: false,
      injection_position: 1,
      injection_depth: 4,
      injection_order: 100,
      injection_trigger: ['normal'],
      forbid_overrides: false,
      enabled: true,
      custom_st_flag: 'preserved-value',
    });
    expect(parsed.identifier).toBe('main');
    expect(parsed.injection_position).toBe(1);
    expect(parsed.injection_depth).toBe(4);
    expect((parsed as Record<string, unknown>).custom_st_flag).toBe('preserved-value');
  });

  it('parses all RFC sampling and prompt post-processing parameters', () => {
    const parsed = tavernSamplingParamsSchema.parse({
      temperature: 0.9,
      top_p: 0.95,
      top_k: 40,
      min_p: 0.05,
      top_a: 0,
      frequency_penalty: 0.1,
      presence_penalty: 0.2,
      repetition_penalty: 1.05,
      openai_max_context: 128000,
      openai_max_tokens: 4096,
      seed: 42,
      reasoning_effort: 'high',
      show_thoughts: true,
      squash_system_messages: true,
      custom_prompt_post_processing: 'semi_tools',
      assistant_prefill: '',
      continue_prefill: false,
      continue_nudge_prompt: '[Continue]',
      impersonation_prompt: '[Impersonate]',
      names_behavior: 0,
      wi_format: '{0}',
      scenario_format: '{{scenario}}',
      personality_format: '{{personality}}',
      extra_vendor_knob: 123,
    });
    expect(parsed.custom_prompt_post_processing).toBe('semi_tools');
    expect(parsed.squash_system_messages).toBe(true);
    expect((parsed as Record<string, unknown>).extra_vendor_knob).toBe(123);
  });

  it('validates ST regex_scripts fields and bounds', () => {
    const regex = tavernRegexScriptSchema.parse({
      id: 'rx-1',
      scriptName: 'Clean Thinking',
      findRegex: '/<think>[\\s\\S]*?<\\/think>/g',
      replaceString: '',
      trimStrings: ['\n'],
      placement: [2],
      disabled: false,
      markdownOnly: true,
      promptOnly: false,
      runOnEdit: true,
      substituteRegex: 1,
      minDepth: 0,
      maxDepth: null,
    });
    expect(regex.placement).toEqual([2]);
    expect(regex.maxDepth).toBeNull();
    expect(
      tavernRegexScriptSchema.safeParse({ id: 'rx-bad', findRegex: 'a', substituteRegex: 3 })
        .success,
    ).toBe(false);
  });

  it('parses full preset, script, and regex set assets and rejects invalid sha256', () => {
    const script = tavernScriptAssetSchema.parse({
      id: 'scr-twintail',
      name: 'Twintail v5.2.15',
      content: 'window.fetch = wrapFetch(window.fetch);',
      button: { enabled: true, buttons: [{ name: '🫧 顺毛急救', visible: true }] },
      sourceKind: 'standalone',
      sha256: SHA256_B,
      importedAt: NOW_ISO,
      overlapAssessment: {
        tier: 'class1_transport',
        overlapKinds: [],
        confidence: 0.96,
        source: 'heuristic',
        matchedSignals: ['window.fetch', 'ProtocolStreamDecoder'],
        recommendDiscourage: false,
        summary: 'Transport-layer fetch/SSE wrapper (Class 1).',
      },
    });
    expect(script.type).toBe('script');
    expect(script.disclaimerAcceptedAt).toBeNull();

    const preset = tavernPresetAssetSchema.parse({
      id: 'preset-huluhulu',
      name: 'Huluhulu v1.1.1',
      prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Hello' }],
      prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
      sampling: { temperature: 1.0, custom_prompt_post_processing: 'merge' },
      embeddedRegexScripts: [{ id: 'rx-1', findRegex: '/foo/g' }],
      embeddedScripts: [script],
      sha256: SHA256_A,
      importedAt: NOW_ISO,
      originalFilename: 'huluhulu.json',
    });
    expect(preset.prompts).toHaveLength(1);
    expect(preset.embeddedScripts).toHaveLength(1);

    const regexSet = tavernRegexSetAssetSchema.parse({
      id: 'rxset-1',
      name: 'Output Filters',
      sourceKind: 'standalone',
      scripts: [{ id: 'rx-1', findRegex: '/bar/g' }],
      sha256: SHA256_A,
      importedAt: NOW_ISO,
    });
    expect(regexSet.scripts).toHaveLength(1);

    expect(
      tavernScriptAssetSchema.safeParse({
        id: 'scr-bad',
        name: 'Bad Hash',
        content: '',
        sourceKind: 'standalone',
        sha256: 'not-a-sha256',
        importedAt: NOW_ISO,
      }).success,
    ).toBe(false);
  });
});

describe('tavernCompat R9 plugin tiers, R6/R7 conflict matrix & R4/R8 project binding', () => {
  it('enforces exact enum cardinalities for R9, R6/R7, and R4/R8', () => {
    expect(TAVERN_PLUGIN_TIERS).toEqual([
      'class1_transport',
      'class2_prompt_rewrite',
      'class3_complementary',
      'class4_native_overlap',
    ]);
    expect(TAVERN_OVERLAP_KINDS).toEqual([
      'memory_rag',
      'world_map',
      'state_var_db',
      'outline_structure',
      'image_gen',
      'auto_rewrite',
    ]);
    expect(TAVERN_ROLE_ARCHETYPES).toHaveLength(7);
    expect(TAVERN_BLOCK_CATEGORIES).toHaveLength(8);
    expect(TAVERN_BLOCK_ACTIONS).toEqual(['skip', 'add_conditional', 'overlay', 'replace']);
    expect(TAVERN_CONFLICT_LEVELS).toEqual(['none', 'low', 'medium', 'high', 'breaks_core']);
    expect(TAVERN_SCENE_KEYS).toHaveLength(7);
  });

  it('validates overlap assessment confidence bounds and role routing matrix', () => {
    expect(
      tavernOverlapAssessmentSchema.safeParse({
        tier: 'class4_native_overlap',
        overlapKinds: ['memory_rag', 'state_var_db'],
        confidence: 1.5,
        source: 'heuristic',
        recommendDiscourage: true,
        summary: 'Invalid confidence',
      }).success,
    ).toBe(false);

    const cell = tavernMatrixCellSchema.parse({
      role: 'prose_writer',
      promptId: 'style-core',
      category: 'prose_style_pacing',
      action: 'replace',
      conflictLevel: 'medium',
      replacesSlots: ['camera.D1', 'anti_ai_slop'],
      source: 'decision_model',
      reason: 'Replaces narrative pacing and anti-slop rules',
    });
    expect(cell.conditionTags).toEqual([]);

    const matrix = tavernRoleRoutingMatrixSchema.parse({
      cacheKey: 'cache-1',
      presetId: 'preset-1',
      presetSha256: SHA256_A,
      writingRulesSha256: SHA256_B,
      closurePromptVersion: '0.5.0',
      rubricVersion: 'v1',
      compilerBackend: 'decision_model',
      decisionBackendName: 'llama-systemone',
      compiledAt: NOW_ISO,
      cells: [cell],
      relaxedAuditDimensions: ['camera.D1', 'anti_ai_slop'],
    });
    expect(matrix.relaxedAuditDimensions).toEqual(['camera.D1', 'anti_ai_slop']);
    expect(matrix.monolithPromptIds).toEqual([]);
  });

  it('defaults project binding to safe disabled tracks and supports Hybrid Isolation lanes', () => {
    const parsedDefault = tavernProjectBindingSchema.parse({});
    expect(parsedDefault).toEqual(DEFAULT_TAVERN_PROJECT_BINDING);
    expect(parsedDefault.enabledTracks).toEqual({ allAges: false, r18: false });
    expect(parsedDefault.activationPolicy).toBe('on_refusal_escalation');
    expect(parsedDefault.styleSovereignty).toBe('tavern_auto_yield');
    expect(parsedDefault.routingMode).toBe('native_per_role');
    expect(parsedDefault.isolatedScriptIds).toEqual([]);

    const custom = tavernProjectBindingSchema.parse({
      enabledTracks: { allAges: false, r18: true },
      activationPolicy: 'always_on',
      activePresetId: 'preset-1',
      enabledScriptIds: ['scr-hulu', 'scr-twintail', 'scr-costume'],
      isolatedScriptIds: ['scr-costume'],
      sceneOverrides: {
        leader_chat: { enabled: true, routingMode: 'native_per_role' },
        chapter_draft: { enabled: true, activationPolicy: 'always_on' },
      },
      matrixUserOverrides: [
        { role: 'leader', promptId: 'p-1', action: 'overlay', note: 'Keep craft principle' },
      ],
      derivedLeaderExcerpts: [
        {
          id: 'ex-1',
          sourcePresetId: 'preset-1',
          sourcePromptId: 'mono-1',
          title: 'Character backbone',
          excerpt: 'Characters never collapse their core motive.',
          createdAt: NOW_ISO,
        },
      ],
    });
    expect(custom.isolatedScriptIds).toEqual(['scr-costume']);
    expect(custom.sceneOverrides.leader_chat?.enabled).toBe(true);
    expect(custom.derivedLeaderExcerpts[0]?.enabled).toBe(true);
  });
});

describe('tavernCompat security DTOs & all 8 IPC channel schemas', () => {
  it('validates disclaimer, allowlist, diagnostic, and all 8 IPC request/result/event payloads', () => {
    const receipt = tavernDisclaimerReceiptSchema.parse({
      scope: 'script_import',
      targetId: 'scr-1',
      sha256: SHA256_A,
      disclaimerVersion: '2026-12-05',
      acceptedAt: NOW_ISO,
    });
    const allowlistEntry = tavernDomainAllowlistEntrySchema.parse({
      id: 'wl-1',
      projectId: '00001',
      scriptId: 'scr-1',
      hostname: 'api.example.com',
      decision: 'allow_permanent',
      createdAt: NOW_ISO,
    });
    const diag = tavernDiagnosticEntrySchema.parse({
      id: 'diag-1',
      timestamp: NOW_ISO,
      projectId: '00001',
      scene: 'chapter_draft',
      role: 'prose_writer',
      level: 'info',
      stage: 'l3_sandbox',
      message: 'Blinded SSE stream completed',
      l1ActivePromptCount: 24,
      l3DurationMs: 18.5,
      escalated: false,
    });

    expect(tavernQueryRequestSchema.parse({ kind: 'overview', projectPath: '/proj' }).kind).toBe(
      'overview',
    );
    expect(tavernQueryResultSchema.parse({ kind: 'disclaimers', receipts: [receipt] }).kind).toBe(
      'disclaimers',
    );
    expect(
      tavernMutateAssetRequestSchema.parse({
        action: 'import_script',
        rawJson: '{}',
        originalFilename: 's.json',
        disclaimerAccepted: true,
        disclaimerVersion: 'v1',
      }).action,
    ).toBe('import_script');
    expect(tavernMutateAssetResultSchema.parse({ ok: true, receipt }).ok).toBe(true);
    expect(
      tavernSaveBindingRequestSchema.parse({
        projectPath: '/proj',
        binding: DEFAULT_TAVERN_PROJECT_BINDING,
      }).projectPath,
    ).toBe('/proj');
    expect(
      tavernSaveBindingResultSchema.parse({ ok: true, binding: DEFAULT_TAVERN_PROJECT_BINDING }).ok,
    ).toBe(true);
    expect(
      tavernCompileMatrixRequestSchema.parse({
        projectPath: '/proj',
        presetId: 'preset-1',
        forceRecompile: true,
      }).forceRecompile,
    ).toBe(true);
    expect(
      tavernCompileMatrixResultSchema.parse({
        ok: false,
        code: 'PRESET_NOT_FOUND',
        error: 'missing',
      }).ok,
    ).toBe(false);
    expect(
      tavernSandboxPanelRequestSchema.parse({
        projectPath: '/proj',
        scriptId: 'scr-1',
        action: 'open',
        bounds: { x: 0, y: 0, width: 480, height: 640 },
      }).action,
    ).toBe('open');
    expect(
      tavernSandboxPanelResultSchema.parse({
        ok: true,
        open: true,
        scriptId: 'scr-1',
        isolatedLane: false,
      }).open,
    ).toBe(true);
    expect(
      tavernTriggerButtonRequestSchema.parse({
        projectPath: '/proj',
        scriptId: 'scr-1',
        buttonName: '🫧 顺毛急救',
        scene: 'leader_chat',
      }).buttonName,
    ).toBe('🫧 顺毛急救');
    expect(
      tavernTriggerButtonResultSchema.parse({
        ok: true,
        triggered: true,
        scriptId: 'scr-1',
        buttonName: '🫧 顺毛急救',
      }).triggered,
    ).toBe(true);
    expect(
      tavernResolveAllowlistRequestSchema.parse({
        action: 'resolve_pending',
        requestId: 'req-1',
        projectPath: '/proj',
        scriptId: 'scr-1',
        hostname: 'api.example.com',
        decision: 'allow_once',
      }).action,
    ).toBe('resolve_pending');
    expect(
      tavernResolveAllowlistRequestSchema.parse({
        action: 'resolve_pending',
        requestId: 'req-1b',
        projectPath: '/proj',
        scriptId: 'scr-1',
        hostname: 'api.example.com',
        decision: 'allow_permanent',
        scope: 'global',
      }),
    ).toMatchObject({ action: 'resolve_pending', scope: 'global' });
    expect(
      tavernResolveAllowlistRequestSchema.safeParse({
        action: 'resolve_pending',
        requestId: 'req-1c',
        projectPath: '/proj',
        scriptId: 'scr-1',
        hostname: 'api.example.com',
        decision: 'allow_permanent',
        scope: 'invalid',
      }).success,
    ).toBe(false);

    const oversizedJson = 'a'.repeat(TAVERN_RAW_JSON_MAX_CHARS + 1);
    expect(
      tavernMutateAssetRequestSchema.safeParse({
        action: 'import_preset',
        rawJson: oversizedJson,
        originalFilename: 'huge.json',
      }).success,
    ).toBe(false);
    expect(
      tavernMutateAssetRequestSchema.safeParse({
        action: 'import_script',
        rawJson: oversizedJson,
        originalFilename: 'huge.json',
        disclaimerAccepted: true,
        disclaimerVersion: 'v1',
      }).success,
    ).toBe(false);
    expect(
      tavernMutateAssetRequestSchema.safeParse({
        action: 'import_regex',
        rawJson: oversizedJson,
        originalFilename: 'huge.json',
      }).success,
    ).toBe(false);
    expect(
      tavernResolveAllowlistResultSchema.parse({ ok: true, entries: [allowlistEntry] }).ok,
    ).toBe(true);
    expect(tavernCompatPushEventSchema.parse({ type: 'diagnostic', entry: diag }).type).toBe(
      'diagnostic',
    );
    expect(
      tavernCompatPushEventSchema.parse({
        type: 'allowlist_request',
        requestId: 'req-2',
        projectId: '00001',
        scriptId: 'scr-1',
        scriptName: 'Helper',
        hostname: 'cdn.example.com',
        path: '/data.json',
        method: 'GET',
      }).type,
    ).toBe('allowlist_request');
  });
});

describe('enhancedGeneration & decision minimal contract extensions', () => {
  it('supports tavern-compat executionMode and per-track tavernEscalationFallback without altering legacy defaults', () => {
    expect(enhancedExecutionModeSchema.options).toEqual(['tvd', 'tagged-direct', 'tavern-compat']);

    const defaultAllAges = resolveEnhancedGenerationForTrack(undefined, 'all_ages');
    const defaultR18 = resolveEnhancedGenerationForTrack(undefined, 'r18');
    expect(defaultAllAges.executionMode).toBe('tagged-direct');
    expect(defaultR18.executionMode).toBe('tavern-compat');
    expect('tavernEscalationFallback' in defaultAllAges).toBe(false);
    expect('tavernEscalationFallback' in defaultR18).toBe(false);

    const parsedAllAges = enhancedAllAgesTrackPolicySchema.parse({
      executionMode: 'tavern-compat',
      tavernEscalationFallback: 'tvd',
    });
    const parsedR18 = enhancedR18TrackPolicySchema.parse({
      executionMode: 'tavern-compat',
      tavernEscalationFallback: 'tagged-direct',
    });
    const dualConfig = enhancedGenerationConfigSchema.parse({
      tracks: { allAges: parsedAllAges, r18: parsedR18 },
    });

    const resolvedAllAges = resolveEnhancedGenerationForTrack(dualConfig, 'all_ages');
    const resolvedR18 = resolveEnhancedGenerationForTrack(dualConfig, 'adult_only');
    expect(resolvedAllAges.executionMode).toBe('tavern-compat');
    expect(resolvedAllAges.tavernEscalationFallback).toBe('tvd');
    expect(resolvedR18.executionMode).toBe('tavern-compat');
    expect(resolvedR18.tavernEscalationFallback).toBe('tagged-direct');

    const topLevelTavern = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tavern-compat',
      tavernEscalationFallback: 'none',
    });
    expect(
      resolveEnhancedGenerationForTrack(topLevelTavern, 'all_ages').tavernEscalationFallback,
    ).toBe('none');
    expect(resolveEnhancedGenerationForTrack(topLevelTavern, 'r18').tavernEscalationFallback).toBe(
      'none',
    );
    expect(enhancedGenerationConfigIssues(topLevelTavern, [])).toEqual([]);
  });

  it('accepts preset-routing and scene-gate decision purposes with choice-only questions', () => {
    expect(decisionPurposeSchema.parse('preset-routing')).toBe('preset-routing');
    expect(decisionPurposeSchema.parse('scene-gate')).toBe('scene-gate');

    const req = decisionRequestSchema.parse({
      requestId: 'dec-1',
      backend: 'llama-systemone',
      model: { keyId: 'local-llama', modelId: 'systemone' },
      rubricVersion: 'tavern-routing-v1',
      adapterVersion: '1',
      purpose: 'preset-routing',
      input: [{ type: 'text', text: 'Prompt block content' }],
      questions: [
        {
          id: 'Q_cat',
          type: 'choice',
          instructions: 'Classify block',
          choices: [...TAVERN_BLOCK_CATEGORIES],
        },
        {
          id: 'Q_role_prose_writer',
          type: 'choice',
          instructions: 'Action',
          choices: [...TAVERN_BLOCK_ACTIONS],
        },
      ],
    });
    expect(req.purpose).toBe('preset-routing');
  });
});

describe('channelRegistry tavern-compat IPC policies & budget invariants', () => {
  it('keeps channelRegistry <= 800L (<= 745L) and top-level preload namespaces === 25', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const registryPath = resolve(here, '../src/ipc/channelRegistry.ts');
    const lines = readFileSync(registryPath, 'utf8').split(/\r?\n/).length;
    expect(lines).toBeLessThanOrEqual(800);
    expect(lines).toBeLessThanOrEqual(745);
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(PRELOAD_MAX_TOP_LEVEL_KEYS);
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(25);
  });

  it('registers all 8 tavern-compat channels under settings with RFC §3.3 policies', () => {
    const expected = [
      [
        'tavernQuery',
        TAVERN_COMPAT_IPC_CHANNELS.query,
        'invoke',
        'read',
        'allow-global-in-sandbox',
      ],
      [
        'tavernMutateAsset',
        TAVERN_COMPAT_IPC_CHANNELS.mutateAsset,
        'invoke',
        'write',
        'deny-showcase-write',
      ],
      [
        'tavernSaveProjectBinding',
        TAVERN_COMPAT_IPC_CHANNELS.saveBinding,
        'invoke',
        'write',
        'deny-showcase-write',
      ],
      [
        'tavernCompileMatrix',
        TAVERN_COMPAT_IPC_CHANNELS.compileMatrix,
        'invoke',
        'read',
        'deny-showcase-write',
      ],
      [
        'tavernSandboxPanel',
        TAVERN_COMPAT_IPC_CHANNELS.sandboxPanel,
        'invoke',
        'privileged',
        'deny-showcase-write',
      ],
      [
        'tavernTriggerButton',
        TAVERN_COMPAT_IPC_CHANNELS.triggerButton,
        'invoke',
        'write',
        'deny-showcase-write',
      ],
      [
        'tavernResolveAllowlist',
        TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist,
        'invoke',
        'privileged',
        'deny-showcase-write',
      ],
      ['onTavernEvent', TAVERN_COMPAT_IPC_CHANNELS.event, 'event', 'read', 'allow'],
    ] as const;

    const settingsMembers = PRELOAD_NAMESPACE_MEMBERS.settings ?? [];
    for (const [member, channel, transport, risk, sandboxPolicy] of expected) {
      expect(settingsMembers).toContain(member);
      const policy = getIpcChannelPolicy(channel);
      expect(policy, `Missing channelRegistry entry for ${channel}`).toBeDefined();
      expect(IPC_CHANNEL_POLICY_MAP.get(channel)).toEqual(policy);
      expect(policy).toMatchObject({
        channel,
        domain: 'config-preferences',
        transport,
        risk,
        mainFrameOnly: true,
        sandboxPolicy,
        preloadPaths: [`settings.${member}`],
      });
    }
  });

  it('normalizes community null/zero sampling & prompt fields and validates SSoT project override & detectedExtensions fields', () => {
    const sampling = tavernSamplingParamsSchema.parse({
      temperature: null,
      seed: null,
      openai_max_context: 0,
      custom_prompt_post_processing: null,
      show_thoughts: null,
    });
    expect(sampling.temperature).toBeUndefined();
    expect(sampling.seed).toBeUndefined();
    expect(sampling.openai_max_context).toBeUndefined();
    expect(sampling.custom_prompt_post_processing).toBeUndefined();

    const entry = tavernPresetPromptEntrySchema.parse({
      identifier: 'p-null',
      name: null,
      role: null,
      injection_depth: null,
      injection_position: null,
      enabled: null,
    });
    expect(entry.name).toBe('');
    expect(entry.injection_depth).toBeUndefined();

    const binding = tavernProjectBindingSchema.parse({
      inlineCustomPrompt: { enabled: true, content: 'Custom lightweight prompt', role: 'system' },
      promptEnabledOverrides: { main: true, extra: false },
      regexDisabledOverrides: { 'rx-1': true },
      macroVarOverrides: { mood: 'noir' },
      agySanitizeJailbreakMarkers: false,
    });
    expect(binding.inlineCustomPrompt?.content).toBe('Custom lightweight prompt');
    expect(binding.promptEnabledOverrides).toEqual({ main: true, extra: false });
    expect(binding.regexDisabledOverrides).toEqual({ 'rx-1': true });
    expect(binding.macroVarOverrides).toEqual({ mood: 'noir' });
    expect(binding.agySanitizeJailbreakMarkers).toBe(false);

    const mutOk = tavernMutateAssetResultSchema.parse({
      ok: true,
      detectedExtensions: [
        {
          kind: 'xiaobai_ext',
          name: 'LittleWhiteBox',
          location: 'prompt_order[0].xiaobai_ext',
          handling: 'skipped_advisory',
          itemCount: 8,
          summary: 'Skipped scheduled tasks.',
        },
      ],
    });
    expect(mutOk.ok).toBe(true);
    if (mutOk.ok) expect(mutOk.detectedExtensions).toHaveLength(1);
  });
});
