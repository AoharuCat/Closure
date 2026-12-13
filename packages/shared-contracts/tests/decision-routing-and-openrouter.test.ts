import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONTENT_RATING_RUBRIC_VERSION,
  DEFAULT_DECISION_ROUTING_CONFIG,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  FLAGSHIP_LOCKED_STAGES,
  HARD_REQUIRED_DECISION_STAGES,
  LOCAL_LLAMA_RESOURCES_CHANNELS,
  MANAGED_LOCAL_DECISION_KEY_ID,
  OPENROUTER_CHANNELS,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  OPENROUTER_OAUTH_AUTH_URL,
  OPENROUTER_OAUTH_KEYS_URL,
  OPTIONAL_FALLBACK_DECISION_STAGES,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  RECOMMENDED_LOCAL_DECISION_QUANT,
  chapterSchema,
  contentRatingObservationSchema,
  decisionBackendSchema,
  decisionConnectionSchema,
  decisionPurposeSchema,
  decisionRoutingConfigIssues,
  decisionRoutingConfigSchema,
  desktopIpcSchema,
  doesPersistedContentRatingMatchThreshold,
  enhancedExecutionModeSchema,
  enhancedGenerationConfigIssues,
  enhancedGenerationConfigSchema,
  hasExplicitR18Tag,
  isCurrentContentRating,
  isEnhancedGenerationArmed,
  isFlagshipLockedStage,
  isPersistedContentRatingCurrent,
  isReusableSourceContentRating,
  localLlamaBindOptionsSchema,
  localLlamaDownloadProgressSchema,
  localLlamaResourceStateSchema,
  localLlamaResourceStatusSchema,
  modelConfigSaveSchema,
  modelConfigSchema,
  openRouterAuthStatusSchema,
  openRouterDecisionModelSchema,
  openRouterSignInResultSchema,
  openRouterSnapshotSchema,
  openRouterSyncResultSchema,
  persistedContentRatingTagSchema,
  projectMetaSchema,
  resolveOptionalDecisionStageModel,
  type ClosureDesktopApi,
  type LocalLlamaResourcesDesktopApi,
  type OpenRouterDesktopApi,
} from '../src';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const sampleKeys = [
  {
    id: 'local-h2o-lightning-4b',
    name: 'Local H2O-Lightning-4B',
    protocol: 'openai-compatible' as const,
    decision: {
      backend: 'llama-systemone' as const,
      endpoint: 'http://127.0.0.1:18080/v1/systemone',
    },
    models: [
      {
        id: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        alias: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
        capability: 'decision' as const,
        enabled: true,
      },
      {
        id: 'disabled-decision',
        alias: 'Disabled Decision',
        capability: 'decision' as const,
        enabled: false,
      },
    ],
  },
  {
    id: 'openrouter-decisions-oauth',
    name: 'OpenRouter Decisions',
    protocol: 'openai-compatible' as const,
    apiKey: 'sk-or-v1-synthetic',
    decision: {
      backend: 'openrouter-decisions' as const,
      endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
    },
    models: [
      {
        id: 'openrouter/free',
        alias: 'OpenRouter Free Decision',
        capability: 'decision' as const,
        enabled: true,
      },
    ],
  },
  {
    id: 'uncensored-text',
    name: 'Uncensored Direct',
    protocol: 'openai-compatible' as const,
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-direct',
    providerTag: 'unmoderated' as const,
    models: [
      {
        id: 'hermes-uncensored-70b',
        alias: 'Hermes Uncensored',
        capability: 'text' as const,
        enabled: true,
      },
    ],
  },
];

describe('Slice D1: channels, OpenRouter & local H2O-Lightning-4B contracts', () => {
  it('keeps channels.ts preload-sandbox clean and registers invoke channels while excluding push events', () => {
    const channelsSource = readFileSync(resolve(__dirname, '../src/contracts/channels.ts'), 'utf8');
    const codeOnly = channelsSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/^\s*import\s/m);
    expect(codeOnly).not.toMatch(/\brequire\s*\(/);

    expect(OPENROUTER_CHANNELS).toEqual({
      GET_SNAPSHOT: 'openrouter:get-snapshot',
      SIGN_IN: 'openrouter:sign-in',
      CANCEL_SIGN_IN: 'openrouter:cancel-sign-in',
      SIGN_OUT: 'openrouter:sign-out',
      LIST_DECISION_MODELS: 'openrouter:list-decision-models',
      SYNC_CONNECTION: 'openrouter:sync-connection',
    });

    expect(LOCAL_LLAMA_RESOURCES_CHANNELS).toEqual({
      GET_STATUS: 'local-llama-resources:get-status',
      DOWNLOAD: 'local-llama-resources:download',
      DOWNLOAD_RUNTIME: 'local-llama-resources:download-runtime',
      CANCEL_DOWNLOAD: 'local-llama-resources:cancel-download',
      LOAD: 'local-llama-resources:load',
      UNLOAD: 'local-llama-resources:unload',
      BIND_DEFAULT: 'local-llama-resources:bind-default',
      PROGRESS_EVENT: 'local-llama-resources:progress',
    });

    for (const channel of Object.values(OPENROUTER_CHANNELS)) {
      expect(desktopIpcSchema.safeParse({ channel }).success).toBe(true);
    }
    for (const [key, channel] of Object.entries(LOCAL_LLAMA_RESOURCES_CHANNELS)) {
      const expected = key !== 'PROGRESS_EVENT';
      expect(desktopIpcSchema.safeParse({ channel }).success).toBe(expected);
    }

    type OpenRouterSnapshotProp = ClosureDesktopApi['models']['openrouterGetSnapshot'];
    type LocalLlamaStatusProp = ClosureDesktopApi['localMl']['llamaGetStatus'];
    const maybeOpenRouter: OpenRouterSnapshotProp | undefined = undefined as
      | OpenRouterDesktopApi['getSnapshot']
      | undefined;
    const maybeLocalLlama: LocalLlamaStatusProp | undefined = undefined as
      | LocalLlamaResourcesDesktopApi['getStatus']
      | undefined;
    expect(maybeOpenRouter).toBeUndefined();
    expect(maybeLocalLlama).toBeUndefined();
  });

  it('supports openrouter-decisions backend with hosted HTTPS enforcement and all 7 decision purposes', () => {
    expect(decisionBackendSchema.options).toContain('openrouter-decisions');
    expect(
      decisionConnectionSchema.parse({
        backend: 'openrouter-decisions',
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
      }),
    ).toEqual({
      backend: 'openrouter-decisions',
      endpoint: 'https://openrouter.ai/api/alpha/decisions',
    });
    expect(() =>
      decisionConnectionSchema.parse({
        backend: 'openrouter-decisions',
        endpoint: 'http://openrouter.ai/api/alpha/decisions',
      }),
    ).toThrow('Hosted decision backends require HTTPS');
    expect(() =>
      decisionConnectionSchema.parse({
        backend: 'openrouter-decisions',
        endpoint: 'http://127.0.0.1:8080/api/alpha/decisions',
      }),
    ).toThrow('Hosted decision backends require HTTPS');

    expect(decisionPurposeSchema.options).toEqual([
      'content-rating',
      'goal-validation',
      'assertion-check',
      'lint-classify',
      'retrieval-triage',
      'world-grounding',
      'vision-triage',
      'preset-routing',
      'scene-gate',
    ]);
  });

  it('validates OpenRouter OAuth PKCE & Local H2O-Lightning-4B schemas and constants', () => {
    expect(OPENROUTER_OAUTH_AUTH_URL).toBe('https://openrouter.ai/auth');
    expect(OPENROUTER_OAUTH_KEYS_URL).toBe('https://openrouter.ai/api/v1/auth/keys');
    expect(openRouterAuthStatusSchema.options).toContain('connected');

    const model = openRouterDecisionModelSchema.parse({
      id: 'openrouter/free',
      name: 'OpenRouter Free Router',
      isFree: true,
      uncensored: false,
      supportsImages: true,
      contextLength: 131072,
      promptPricePerMillionUsd: 0,
      requestPriceUsd: 0,
    });
    const snapshot = openRouterSnapshotSchema.parse({
      status: 'connected',
      connectedKeyId: 'openrouter-decisions-oauth',
      hasStoredKey: true,
      models: [model],
    });
    expect(snapshot.endpoint).toBe(OPENROUTER_DECISIONS_DEFAULT_ENDPOINT);
    expect(openRouterSignInResultSchema.parse({ ok: true, snapshot }).ok).toBe(true);
    expect(
      openRouterSyncResultSchema.parse({
        ok: true,
        keyId: 'openrouter-decisions-oauth',
        enabledModelIds: ['openrouter/free'],
        snapshot,
      }).ok,
    ).toBe(true);

    expect(RECOMMENDED_LOCAL_DECISION_MODEL_ID).toBe('H2O-Lightning-4B-Q4_K_M');
    expect(RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME).toBe('H2O-Lightning-4B (Q4_K_M)');
    expect(RECOMMENDED_LOCAL_DECISION_QUANT).toBe('Q4_K_M');
    expect(MANAGED_LOCAL_DECISION_KEY_ID).toBe('local-h2o-lightning-4b');
    expect(localLlamaResourceStateSchema.options).toContain('loaded');

    const status = localLlamaResourceStatusSchema.parse({ state: 'ready', weightsPresent: true });
    expect(status.modelId).toBe(RECOMMENDED_LOCAL_DECISION_MODEL_ID);
    expect(status.keyId).toBe(MANAGED_LOCAL_DECISION_KEY_ID);
    expect(
      localLlamaDownloadProgressSchema.parse({
        operationId: 'dl-1',
        state: 'downloading',
        receivedBytes: 1024,
        totalBytes: 4096,
        percent: 25,
      }).percent,
    ).toBe(25);
    expect(localLlamaBindOptionsSchema.parse({})).toEqual({
      bindDefaultDecision: true,
      bindClassifier: true,
      bindEvaluator: false,
      enableOptionalStages: true,
    });
  });
});

describe('Slice D1: persisted content-rating tags, R18 short-circuit, and content-addressed reuse', () => {
  it('detects explicit R18/adult tags case-insensitively without false positives', () => {
    for (const token of [
      'R18',
      'r-18',
      'R18+',
      'r-18+',
      '18+',
      'NSFW',
      'nc-17',
      'NC17',
      '成人',
      '成人向',
    ]) {
      expect(hasExplicitR18Tag([token])).toBe(true);
      expect(hasExplicitR18Tag(undefined, token)).toBe(true);
    }
    expect(hasExplicitR18Tag(['奇幻', '群像 / R-18'])).toBe(true);
    expect(hasExplicitR18Tag(['chapter-18', '18岁少年', '成人礼', 'general'])).toBe(false);
    expect(hasExplicitR18Tag(null, null)).toBe(false);
  });

  it('validates persistedContentRatingTagSchema, manual vs automatic freshness, and additive project/chapter schemas', () => {
    const autoTag = persistedContentRatingTagSchema.parse({
      sex: 'S2',
      violence: 'V1',
      contentHash: HASH_A.toUpperCase(),
    });
    expect(autoTag.origin).toBe('automatic');
    expect(autoTag.r18).toBe(false);
    expect(autoTag.rubricVersion).toBe(CONTENT_RATING_RUBRIC_VERSION);
    expect(isPersistedContentRatingCurrent(autoTag, HASH_A)).toBe(true);
    expect(isPersistedContentRatingCurrent(autoTag, HASH_B)).toBe(false);

    const manualTag = persistedContentRatingTagSchema.parse({
      sex: 'S4',
      violence: 'V0',
      r18: true,
      origin: 'manual',
    });
    expect(isPersistedContentRatingCurrent(manualTag, HASH_B)).toBe(true);

    // Zero-migration compatibility on legacy project/chapter documents
    const legacyChapter = chapterSchema.parse({
      id: 'ch-1',
      title: '第一章',
      sort_order: 1,
      sections: [],
    });
    expect(legacyChapter).not.toHaveProperty('tags');
    expect(legacyChapter).not.toHaveProperty('content_rating');

    const ratedChapter = chapterSchema.parse({
      id: 'ch-2',
      title: '第二章',
      sort_order: 2,
      tags: ['暗黑', 'R18'],
      content_rating: manualTag,
      sections: [],
    });
    expect(ratedChapter.tags).toEqual(['暗黑', 'R18']);
    expect(ratedChapter.content_rating?.r18).toBe(true);

    const meta = projectMetaSchema.parse({
      id: 'proj-1',
      name: '测试小说',
      type: 'novel',
      version: 1,
      created_at: '2026-11-14T00:00:00Z',
      updated_at: '2026-11-14T00:00:00Z',
      tags: ['成人向'],
      content_rating: manualTag,
    });
    expect(meta.tags).toEqual(['成人向']);
    expect(meta.content_rating?.sex).toBe('S4');
  });

  it('supports cross-turn/cross-model content-addressed reuse while preserving strict isCurrentContentRating', () => {
    const sourceV1 = {
      work: { namespace: 'project' as const, workId: 'proj-1', registryId: '10001' },
      domain: 'chapter-file' as const,
      sourceId: 'chapter-1',
      clock: 'chapter-file-sha' as const,
      revision: 'rev-1',
      contentHash: HASH_A,
    };
    const observation = contentRatingObservationSchema.parse({
      id: 'obs-1',
      source: sourceV1,
      coverage: {
        scopeId: 'full',
        unit: 'characters',
        totalUnits: 500,
        ranges: [{ start: 0, end: 500 }],
        modalities: ['text'],
        method: 'full-text',
        complete: true,
        gaps: [],
      },
      rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
      model: { keyId: 'openrouter-decisions-oauth', modelId: 'openrouter/free' },
      backend: 'openrouter-decisions',
      adapterVersion: 'v1',
      observedAt: '2026-11-14T10:00:00+08:00',
      origin: 'automatic',
      status: 'current',
      levels: { sex: 'S1', violence: 'V0' },
      descriptors: [],
      evidence: [],
    });

    // Different turn revision & switched classifier model, but identical source identity + contentHash:
    const sourceNextTurn = {
      ...sourceV1,
      revision: 'rev-2',
    };
    expect(
      isReusableSourceContentRating(observation, {
        source: sourceNextTurn,
        contentHash: HASH_A.toUpperCase(),
        rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
      }),
    ).toBe(true);
    expect(
      isReusableSourceContentRating(observation, {
        source: sourceNextTurn,
        contentHash: HASH_B,
        rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
      }),
    ).toBe(false);

    // Strict isCurrentContentRating still rejects revision or model changes:
    expect(
      isCurrentContentRating(observation, {
        source: sourceNextTurn,
        coverage: observation.coverage,
        rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
        model: observation.model,
        backend: observation.backend,
        adapterVersion: 'v1',
      }),
    ).toBe(false);
  });
});

describe('Slice D1: enhancedGeneration executionMode (tvd vs tagged-direct) and decisionRouting', () => {
  it('validates tagged-direct without evaluator while keeping evaluator mandatory in armed tvd mode', () => {
    expect(enhancedExecutionModeSchema.options).toEqual(['tvd', 'tagged-direct', 'tavern-compat']);
    expect(DEFAULT_ENHANCED_GENERATION_CONFIG).toMatchObject({
      executionMode: 'tagged-direct',
      r18TagDirectTrigger: true,
      postGenerationTagging: true,
      safetyRefusalFallback: true,
    });
    expect(isEnhancedGenerationArmed(DEFAULT_ENHANCED_GENERATION_CONFIG)).toBe(false);

    const tvdArmedNoEval = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tvd',
    });
    expect(enhancedGenerationConfigIssues(tvdArmedNoEval, sampleKeys)).toContain(
      'evaluator: required while enhanced generation is armed',
    );
    expect(
      enhancedGenerationConfigIssues(tvdArmedNoEval, sampleKeys, {
        allowRuntimeDeterministicFallback: true,
      }),
    ).toContain('evaluator: required while enhanced generation is armed');

    const tvdArmedNoEvalWithDirectFallback = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tvd',
      directModel: { keyId: 'uncensored-text', modelId: 'hermes-uncensored-70b' },
      taggedRetry: {
        enabled: true,
        models: [{ keyId: 'uncensored-text', modelId: 'hermes-uncensored-70b' }],
      },
      tvdModel: {
        mode: 'tagged',
        models: [{ keyId: 'uncensored-text', modelId: 'hermes-uncensored-70b' }],
      },
    });
    expect(enhancedGenerationConfigIssues(tvdArmedNoEvalWithDirectFallback, sampleKeys)).toContain(
      'evaluator: required while enhanced generation is armed',
    );
    expect(
      enhancedGenerationConfigIssues(tvdArmedNoEvalWithDirectFallback, sampleKeys, {
        allowRuntimeDeterministicFallback: true,
      }),
    ).toEqual([]);

    const directWithModel = enhancedGenerationConfigSchema.parse({
      sexAuto: { enabled: true, threshold: 'S3' },
      executionMode: 'tagged-direct',
      classifier: { keyId: 'local-h2o-lightning-4b', modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID },
      directModel: { keyId: 'uncensored-text', modelId: 'hermes-uncensored-70b' },
    });
    expect(enhancedGenerationConfigIssues(directWithModel, sampleKeys)).toEqual([]);

    const directMissingTarget = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tagged-direct',
    });
    expect(enhancedGenerationConfigIssues(directMissingTarget, sampleKeys)).toEqual([
      'directModel: uncensored/direct text model or taggedRetry required in tagged-direct mode',
    ]);

    const directWithTaggedRetry = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tagged-direct',
      taggedRetry: {
        enabled: true,
        models: [{ keyId: 'uncensored-text', modelId: 'hermes-uncensored-70b' }],
      },
    });
    expect(enhancedGenerationConfigIssues(directWithTaggedRetry, sampleKeys)).toEqual([]);

    const match = doesPersistedContentRatingMatchThreshold(
      directWithModel,
      persistedContentRatingTagSchema.parse({
        sex: 'S0',
        violence: 'V0',
        r18: true,
        origin: 'manual',
      }),
    );
    expect(match).toEqual({
      matched: true,
      r18Matched: true,
      sexMatched: false,
      violenceMatched: false,
    });
  });

  it('enforces silent fallback on optional decision stages, locks flagship stages, and validates modelConfigSaveSchema', () => {
    expect(HARD_REQUIRED_DECISION_STAGES).toEqual(['classifier', 'evaluator']);
    expect(OPTIONAL_FALLBACK_DECISION_STAGES).toEqual([
      'lintClassify',
      'retrievalTriage',
      'worldGrounding',
      'visionTriage',
    ]);
    expect(FLAGSHIP_LOCKED_STAGES).toEqual([
      'reader-audit',
      'director',
      'tvd-solver',
      'writer-draft',
      'activity-r4',
    ]);
    for (const stage of FLAGSHIP_LOCKED_STAGES) {
      expect(isFlagshipLockedStage(stage)).toBe(true);
    }

    // Unconfigured default routing produces zero save issues and resolves to undefined (silent fallback)
    expect(decisionRoutingConfigIssues(DEFAULT_DECISION_ROUTING_CONFIG, sampleKeys)).toEqual([]);
    expect(
      resolveOptionalDecisionStageModel(
        DEFAULT_DECISION_ROUTING_CONFIG,
        'lintClassify',
        sampleKeys,
      ),
    ).toBeUndefined();

    const configuredRouting = decisionRoutingConfigSchema.parse({
      defaultModel: {
        keyId: 'local-h2o-lightning-4b',
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
      },
      lintClassify: { enabled: true },
      retrievalTriage: {
        enabled: true,
        model: { keyId: 'openrouter-decisions-oauth', modelId: 'openrouter/free' },
      },
      worldGrounding: { enabled: false },
      visionTriage: {
        enabled: true,
        model: { keyId: 'local-h2o-lightning-4b', modelId: 'disabled-decision' },
      },
    });

    // Runtime resolution: inherits default, uses override, respects disabled toggle, silently falls back on disabled model, blocks flagship stages
    expect(
      resolveOptionalDecisionStageModel(configuredRouting, 'lintClassify', sampleKeys),
    ).toEqual({
      keyId: 'local-h2o-lightning-4b',
      modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    });
    expect(
      resolveOptionalDecisionStageModel(configuredRouting, 'retrievalTriage', sampleKeys),
    ).toEqual({
      keyId: 'openrouter-decisions-oauth',
      modelId: 'openrouter/free',
    });
    expect(
      resolveOptionalDecisionStageModel(configuredRouting, 'worldGrounding', sampleKeys),
    ).toBeUndefined();
    expect(
      resolveOptionalDecisionStageModel(configuredRouting, 'visionTriage', sampleKeys),
    ).toBeUndefined();
    expect(
      resolveOptionalDecisionStageModel(configuredRouting, 'reader-audit', sampleKeys),
    ).toBeUndefined();
    expect(
      resolveOptionalDecisionStageModel(configuredRouting, 'writer-draft', sampleKeys),
    ).toBeUndefined();

    // Save-time validation catches explicit broken ModelRef (`disabled-decision`) while allowing unconfigured stages
    expect(decisionRoutingConfigIssues(configuredRouting, sampleKeys)).toEqual([
      'visionTriage: exact enabled decision model required',
    ]);
    expect(() =>
      modelConfigSaveSchema.parse({
        keys: sampleKeys,
        decisionRouting: configuredRouting,
      }),
    ).toThrow('visionTriage: exact enabled decision model required');

    const validSave = modelConfigSaveSchema.parse({
      keys: sampleKeys,
      decisionRouting: {
        defaultModel: {
          keyId: 'local-h2o-lightning-4b',
          modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        },
      },
    });
    expect(validSave.decisionRouting?.defaultModel?.modelId).toBe(
      RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    );
    expect(modelConfigSchema.parse({ keys: sampleKeys }).decisionRouting).toBeUndefined();
  });
});
