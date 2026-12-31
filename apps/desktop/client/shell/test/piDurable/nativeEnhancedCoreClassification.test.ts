// Consolidated M2a (nativeEnhancedBudgetCapture, nativeEnhancedCapture,
// nativeEnhancedClassification, nativeEnhancedContext, nativeEnhancedDecisionQualification):
// 100% pure in-memory (zero mocks, zero SQLite, zero filesystem, zero electron).
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ALL_AGES_TRACK_POLICY,
  DEFAULT_R18_TRACK_POLICY,
  enhancedGenerationConfigSchema,
  type ContentRatingLevels,
  type DecisionBackend,
  type DecisionRequest,
  type DecisionResult,
  type Json,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Message,
  type Models,
} from '@earendil-works/pi-ai';
import type { ContextView, ConversationId, EntryId, EntryRecord } from '@earendil-works/pi-durable';
import { serializeConversation } from '../../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js';
import type { LcmAssembleResult } from '@closure/pi-runtime-host/runtime/lcm/assemble';
import { canonicalJsonHash, canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import { bindNativeEnhancedBudget } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import {
  assertNativeEnhancedModelsCurrent,
  assertNativeEnhancedDecisionModelsCurrent,
  nativeEnhancedGeneratorAvailable,
  captureNativeEnhancedGeneration,
  isEnhancedGenerationCapturedOrArmed,
  selectNativeTvdAssignment,
  type NativeEnhancedCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import {
  createNativeEnhancedClassification,
  resolveNativeEnhancedClassificationPolicy,
  type NativeEnhancedClassificationOptions,
  type NativeEnhancedClassificationMaterial,
  type NativeEnhancedClassificationProof,
} from '../../main/runtime/piDurable/nativeEnhancedClassification';
import { NativeDecisionExecutionError } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import type {
  NativeContentRatingCandidateRecord,
  NativeContentRatingRecord,
  NativeContentRatingStore,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingTypes';
import type { NativeEnhancedConversationVisibility } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import {
  projectNativeEnhancedCompaction,
  projectNativeEnhancedLcm,
  projectNativeEnhancedRequest,
  serializeNativeEnhancedCompaction,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedContext';
import { qualifyNativeEnhancedDecision } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionQualification';

describe('nativeEnhancedBudgetCapture', () => {
  const scope = {
    rootOperationId: 'original-root',
    operationId: 'original-operation',
    cancelGeneration: 4,
  };

  describe('explicit budget binding to the original native operation', () => {
    it('keeps an absent configuration absent', () => {
      expect(bindNativeEnhancedBudget(undefined, scope)).toBeUndefined();
    });

    it('copies only configured caps into the exact host-minted scope without inferring tokens', () => {
      const limits = { billableRequests: 0, decisions: 3, moneyMicros: { USD: 12, EUR: 34 } };
      const bound = bindNativeEnhancedBudget(limits, scope)!;
      expect(bound).toEqual({ version: 1, ...scope, limits });
      expect(bound.limits.tokens).toBeUndefined();
      limits.decisions = 9;
      limits.moneyMicros.USD = 999;
      expect(bound.limits).toEqual({
        billableRequests: 0,
        decisions: 3,
        moneyMicros: { USD: 12, EUR: 34 },
      });
    });

    it.each([
      { ...scope, rootOperationId: '' },
      { ...scope, operationId: '' },
      { ...scope, cancelGeneration: -1 },
      { ...scope, cancelGeneration: 1.5 },
    ])('refuses invalid original scope for an explicit cap: %j', (invalid) => {
      expect(() => bindNativeEnhancedBudget({ decisions: 3 }, invalid)).toThrow(
        'native-enhanced-budget-explicit-scope-invalid',
      );
    });

    it('refuses empty explicit caps instead of silently creating an observational block', () => {
      expect(() => bindNativeEnhancedBudget({}, scope)).toThrow(
        'native-enhanced-budget-explicit-scope-invalid',
      );
    });
  });
});

describe('nativeEnhancedCapture', () => {
  function configuration(): Pick<ModelConfig, 'keys' | 'enhancedGeneration'> {
    return {
      keys: [
        {
          id: 'writer',
          name: 'Writer',
          protocol: 'openai-compatible',
          baseUrl: 'https://writer.invalid/v1',
          apiKey: 'writer-secret',
          providerTag: 'low-moderation',
          models: [{ id: 'draft', alias: 'Draft', capability: 'text', enabled: true }],
        },
        {
          id: 'judge',
          name: 'Judge',
          protocol: 'openai-compatible',
          apiKey: 'judge-secret',
          decision: {
            backend: 'google-decisions',
            endpoint: 'https://judge.invalid/v1beta/decisions',
          },
          models: [
            {
              id: 'decision',
              alias: 'Decision',
              capability: 'decision',
              enabled: true,
              pricing: {
                currency: 'USD',
                components: [{ unit: 'decisions', per: 1, amount: 0.01 }],
              },
            },
          ],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        evaluator: { keyId: 'judge', modelId: 'decision' },
        taggedRetry: { enabled: true, models: [{ keyId: 'writer', modelId: 'draft' }] },
        tvdModel: { mode: 'tagged', models: [{ keyId: 'writer', modelId: 'draft' }] },
      }),
    };
  }

  describe('native enhancement admission', () => {
    it('leaves old and fully disabled configurations outside enhancement', () => {
      expect(captureNativeEnhancedGeneration({ keys: [] })).toBeUndefined();
      expect(
        captureNativeEnhancedGeneration({
          keys: [],
          enhancedGeneration: enhancedGenerationConfigSchema.parse({}),
        }),
      ).toBeUndefined();
    });

    it('captures independent judges and generators without credentials or later configuration changes', () => {
      const config = configuration();
      const capture = captureNativeEnhancedGeneration(config)!;
      config.enhancedGeneration!.manualEnabled = false;
      config.keys[1]!.decision = {
        backend: 'typesafe-systemone',
        endpoint: 'https://another.invalid/v1/systemone',
      };
      expect(capture.config.manualEnabled).toBe(true);
      expect(capture.evaluator?.modelRef).toEqual({ keyId: 'judge', modelId: 'decision' });
      expect(capture.generators).toHaveLength(1);
      expect(JSON.stringify(capture)).not.toContain('secret');
      expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
        'decision-registration-changed',
      );
    });

    it('requires a classifier when an automatic rule is armed before the first hit', () => {
      const config = configuration();
      config.enhancedGeneration!.manualEnabled = false;
      config.enhancedGeneration!.sexAuto.enabled = true;
      expect(() => captureNativeEnhancedGeneration(config)).toThrow('classifier: required');
    });

    it('cannot dispatch a disabled or retagged generator from an old capture', () => {
      const config = configuration();
      const capture = captureNativeEnhancedGeneration(config)!;
      config.keys[0]!.models[0]!.enabled = false;
      expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
        'generator-registration-changed',
      );
      config.keys[0]!.models[0]!.enabled = true;
      config.keys[0]!.providerTag = 'unmoderated';
      expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
        'generator-registration-changed',
      );
    });

    it('does not replace a frozen price with a new price during the same goal', () => {
      const config = configuration();
      const capture = captureNativeEnhancedGeneration(config)!;
      config.keys[1]!.models[0]!.pricing!.components![0]!.amount = 2;
      expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
        'decision-registration-changed',
      );
    });

    it('keeps the last complete tagged candidate even when the separate TVD list differs', () => {
      const config = configuration().enhancedGeneration!;
      const original = { keyId: 'original', modelId: 'original-model' };
      expect(selectNativeTvdAssignment(config, original)).toEqual({
        keyId: 'writer',
        modelId: 'draft',
      });
      config.tvdModel = { mode: 'tagged', models: [{ keyId: 'separate', modelId: 'other' }] };
      expect(
        selectNativeTvdAssignment(config, original, { keyId: 'writer', modelId: 'draft' }),
      ).toEqual({ keyId: 'writer', modelId: 'draft' });
      expect(() =>
        selectNativeTvdAssignment(config, original, { keyId: 'unlisted', modelId: 'other' }),
      ).toThrow('last-complete-tagged-model-unavailable');
      config.tvdModel = { mode: 'original' };
      expect(selectNativeTvdAssignment(config, original)).toEqual(original);
    });

    it('does not make an unused disabled candidate invalidate the current judge', () => {
      const config = configuration(),
        capture = captureNativeEnhancedGeneration(config)!;
      config.keys[0]!.models[0]!.enabled = false;
      expect(() => assertNativeEnhancedDecisionModelsCurrent(capture, config)).not.toThrow();
      expect(
        nativeEnhancedGeneratorAvailable(capture, { keyId: 'writer', modelId: 'draft' }, config),
      ).toBe(false);
    });

    it('allows runtime deterministic fallback in tvd mode when taggedRetry or tvdModel exist without evaluator, while rejecting armed tvd with no evaluator and no fallback targets', () => {
      const withTaggedOnly = configuration();
      withTaggedOnly.enhancedGeneration!.executionMode = 'tvd';
      withTaggedOnly.enhancedGeneration!.evaluator = undefined;
      expect(() => captureNativeEnhancedGeneration(withTaggedOnly)).not.toThrow();
      expect(captureNativeEnhancedGeneration(withTaggedOnly)?.evaluator).toBeUndefined();

      const noTargets = configuration();
      noTargets.enhancedGeneration!.executionMode = 'tvd';
      noTargets.enhancedGeneration!.evaluator = undefined;
      noTargets.enhancedGeneration!.taggedRetry = { enabled: false };
      noTargets.enhancedGeneration!.tvdModel = { mode: 'original' };
      expect(() => captureNativeEnhancedGeneration(noTargets)).toThrow('evaluator: required');
    });

    it('captures distinct effective executionMode and postGenerationTagging per project rating track (all_ages vs r18 vs dual_track_hybrid)', () => {
      const base = configuration();
      const dualConfig: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
        keys: base.keys,
        enhancedGeneration: enhancedGenerationConfigSchema.parse({
          evaluator: { keyId: 'judge', modelId: 'decision' },
          directModel: { keyId: 'writer', modelId: 'draft' },
          tracks: {
            allAges: {
              ...DEFAULT_ALL_AGES_TRACK_POLICY,
              executionMode: 'tvd',
              postGenerationTagging: false,
              safetyRefusalFallback: true,
            },
            r18: {
              ...DEFAULT_R18_TRACK_POLICY,
              executionMode: 'tagged-direct',
              r18TagDirectTrigger: true,
              postGenerationTagging: true,
              safetyRefusalFallback: true,
            },
          },
        }),
      };

      const allAgesCapture = captureNativeEnhancedGeneration(dualConfig, { track: 'all_ages' })!;
      expect(allAgesCapture.config.executionMode).toBe('tvd');
      expect(allAgesCapture.config.r18TagDirectTrigger).toBe(false);
      expect(allAgesCapture.config.postGenerationTagging).toBe(false);
      expect(allAgesCapture.config.safetyRefusalFallback).toBe(true);
      expect(allAgesCapture.config.tracks).toBeUndefined();

      const r18Capture = captureNativeEnhancedGeneration(dualConfig, { track: 'adult_only' })!;
      expect(r18Capture.config.executionMode).toBe('tagged-direct');
      expect(r18Capture.config.r18TagDirectTrigger).toBe(true);
      expect(r18Capture.config.postGenerationTagging).toBe(true);
      expect(r18Capture.config.tracks).toBeUndefined();

      const dualPublicCapture = captureNativeEnhancedGeneration(dualConfig, {
        track: 'dual_track_public',
      })!;
      expect(dualPublicCapture.config.executionMode).toBe('tvd');
      expect(dualPublicCapture.config.r18TagDirectTrigger).toBe(false);
      expect(dualPublicCapture.config.postGenerationTagging).toBe(false);
      expect(dualPublicCapture.config.tracks?.r18?.executionMode).toBe('tagged-direct');

      const allAgesOffOnly: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
        keys: base.keys,
        enhancedGeneration: enhancedGenerationConfigSchema.parse({
          directModel: { keyId: 'writer', modelId: 'draft' },
          tracks: {
            allAges: { ...DEFAULT_ALL_AGES_TRACK_POLICY, safetyRefusalFallback: false },
            r18: { ...DEFAULT_R18_TRACK_POLICY, executionMode: 'tagged-direct' },
          },
        }),
      };
      expect(
        captureNativeEnhancedGeneration(allAgesOffOnly, { track: 'all_ages' }),
      ).toBeUndefined();
      expect(isEnhancedGenerationCapturedOrArmed(allAgesOffOnly, { track: 'all_ages' })).toBe(
        false,
      );
      expect(isEnhancedGenerationCapturedOrArmed(allAgesOffOnly, { track: 'adult_only' })).toBe(
        true,
      );
      expect(isEnhancedGenerationCapturedOrArmed(allAgesOffOnly)).toBe(true);
      expect(
        captureNativeEnhancedGeneration(allAgesOffOnly, { track: 'adult_only' })?.config
          .executionMode,
      ).toBe('tagged-direct');
    });
  });
});

describe('nativeEnhancedClassification', () => {
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const candidate = (
    text = 'Actual candidate output.',
    revision = 1,
  ): NonNullable<NativeEnhancedGoalState['candidate']> => {
    const data = { text };
    return { id: 'candidate-1', revision, hash: sha(canonicalJsonString(data)), data };
  };
  function material(
    text = 'Actual complete source.',
    sourceId = 'chapter-1',
  ): NativeEnhancedClassificationMaterial {
    return {
      source: {
        work: { namespace: 'project', workId: 'work-1', registryId: '10000' },
        domain: 'chapter-file',
        sourceId,
        clock: 'chapter-file-sha',
        revision: 'chapter-revision-1',
        contentHash: sha(text),
      },
      text,
    };
  }
  function answer(
    request: DecisionRequest,
    levels: ContentRatingLevels = { sex: 'S0', violence: 'V0' },
  ): DecisionResult {
    return {
      requestId: request.requestId,
      backend: request.backend,
      model: request.model,
      rubricVersion: request.rubricVersion,
      adapterVersion: request.adapterVersion,
      modelRevision: request.modelRevision,
      answers: [
        { id: 'sex', type: 'choice', value: levels.sex },
        { id: 'violence', type: 'choice', value: levels.violence },
      ],
    };
  }
  function harness() {
    const abort = new AbortController();
    const sourceRows: NativeContentRatingRecord[] = [],
      candidateRows: NativeContentRatingCandidateRecord[] = [];
    const store: NativeContentRatingStore = {
      read: (key) =>
        [...sourceRows]
          .reverse()
          .find(
            (row) =>
              row.cacheKey === key &&
              row.observation.status === 'current' &&
              row.observation.coverage.complete,
          ),
      append: (row) => {
        sourceRows.push(row);
      },
      readCandidate: (key) =>
        [...candidateRows]
          .reverse()
          .find(
            (row) =>
              row.cacheKey === key &&
              row.observation.status === 'current' &&
              row.observation.coverage.complete,
          ),
      appendCandidate: (row) => {
        candidateRows.push(row);
      },
    };
    const capture: NativeEnhancedCapture = {
      version: 1,
      generators: [],
      config: enhancedGenerationConfigSchema.parse({
        manualEnabled: false,
        sexAuto: { enabled: true, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        rubricVersion: 'closure-content-v1',
        taggedRetry: { enabled: false },
        tvdModel: { mode: 'original' },
        evaluator: { keyId: 'evaluator', modelId: 'gemini-decision-1' },
        classifier: { keyId: 'classifier', modelId: 'gemini-decision-1' },
      }),
      evaluator: {
        modelRef: { keyId: 'evaluator', modelId: 'gemini-decision-1' },
        connection: {
          backend: 'google-decisions',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        },
      },
      classifier: {
        modelRef: { keyId: 'classifier', modelId: 'gemini-decision-1' },
        connection: {
          backend: 'google-decisions',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        },
      },
    };
    const execute = vi.fn<NativeEnhancedClassificationOptions['executeDecision']>(async (request) =>
      answer(request),
    );
    const proof = vi.fn<NativeEnhancedClassificationOptions['proofPayload']>(() => true);
    const assertCurrent = vi.fn<NativeEnhancedClassificationOptions['assertCurrent']>();
    const options = {
      capture,
      operation: {
        operationId: 'original-operation',
        budgetRef: 'original-budget',
        cancelGeneration: 4,
        signal: abort.signal,
      },
      store,
      executeDecision: execute,
      materials: [material()],
      assertCurrent,
      proofPayload: proof,
      policy: {
        adapterVersion: 'admitted-adapter-v1',
        qualificationKey: 'admitted-policy-v1',
        accessScopeKey: 'native-access-v1',
        chunkCharacters: 20000,
        contextCharacters: 0,
        contextPolicy: 'whole-source',
      },
    } satisfies NativeEnhancedClassificationOptions;
    const state: NativeEnhancedGoalState = {
      ref: {
        operation: {
          projectPath: 'C:/synthetic/project',
          sessionId: 'session-1',
          originalRequestId: 'request-1',
        },
        goalKey: 'goal-1',
      },
      family: 'write',
      originalSha256: sha('original'),
      completed: false,
      stage: 'normal',
      effective: false,
      candidate: candidate(),
      rejectedHashes: [],
      classificationReferences: [],
      normalAttempts: 1,
      solverAttempts: 0,
      continueActionIds: [],
      publication: { status: 'pending' },
    };
    return {
      abort,
      sourceRows,
      candidateRows,
      capture,
      execute,
      proof,
      assertCurrent,
      options,
      state,
    };
  }

  describe('native enhanced host classification callback', () => {
    it('uses every actual material, including beyond 8K, and the canonical persisted candidate through the original executor context', async () => {
      const h = harness();
      const materials = [
        material('first', 'one'),
        material('x'.repeat(10000) + 'FULL-TAIL', 'two'),
        material('third', 'three'),
      ];
      const classify = createNativeEnhancedClassification({ ...h.options, materials });
      const result = await classify(h.state);
      expect(result).toMatchObject({ effective: false, pending: false });
      expect(h.execute.mock.calls.map(([request]) => request.input)).toEqual([
        ...materials.map((item) => [{ type: 'text', text: item.text }]),
        [{ type: 'text', text: canonicalJsonString(h.state.candidate!.data as Json) }],
      ]);
      for (const [request, operation] of h.execute.mock.calls) {
        expect(request.model.keyId).toBe('classifier');
        expect(operation).toEqual(h.options.operation);
        expect(operation.signal).toBe(h.abort.signal);
      }
      expect(h.sourceRows).toHaveLength(3);
      expect(h.candidateRows).toHaveLength(1);
      expect(h.candidateRows[0]!.observation).not.toHaveProperty('source');
      expect(h.candidateRows[0]!.observation.target).toMatchObject({
        kind: 'native-candidate',
        operationId: 'original-operation',
        candidateId: 'candidate-1',
        candidateRevision: '1',
        payloadSha256: h.state.candidate!.hash,
      });
      expect(result.references).toHaveLength(4);
      expect(Object.keys(result).sort()).toEqual(['effective', 'pending', 'references']);
      for (const ref of result.references)
        expect(Object.keys(ref).sort()).toEqual(['cache', 'observationId']);
    });

    it('requalifies complete source and private candidate cache hits, without another attempt', async () => {
      const h = harness(),
        classify = createNativeEnhancedClassification(h.options);
      await classify(h.state);
      const before = h.proof.mock.calls.length;
      const cached = await classify(h.state);
      expect(cached).toMatchObject({ effective: false, pending: false });
      expect(cached.references.map((ref) => ref.cache)).toEqual(['hit', 'hit']);
      expect(h.execute).toHaveBeenCalledTimes(2);
      expect(h.proof.mock.calls.length).toBeGreaterThan(before);
      const kinds = h.proof.mock.calls.slice(before).map(([input]) => input.kind);
      expect(kinds.filter((kind) => kind === 'material').length).toBeGreaterThanOrEqual(3);
      expect(kinds.filter((kind) => kind === 'candidate').length).toBeGreaterThanOrEqual(3);
    });

    it('does not approve a fingerprint when actual native payload/access proof fails, even with a completed cache', async () => {
      const h = harness(),
        classify = createNativeEnhancedClassification(h.options);
      await classify(h.state);
      h.proof.mockReturnValue(false);
      expect(await classify(h.state)).toMatchObject({ effective: false, pending: true });
      expect(h.execute).toHaveBeenCalledTimes(2);
      expect(h.sourceRows.at(-1)!.observation).toMatchObject({
        status: 'stale',
        coverage: { complete: false },
      });
      expect(h.sourceRows.at(-1)!.observation).not.toHaveProperty('levels');
    });

    it('supplies full source revision/hash, real candidate payload, selection and capacity to the host proof before and after use', async () => {
      const h = harness();
      h.proof.mockImplementation((input: NativeEnhancedClassificationProof) => {
        expect(input.goal).toEqual(h.state.ref);
        expect(input.selection).toEqual(h.capture.classifier);
        expect(input.qualification.operation).toEqual(h.options.operation);
        expect(input.qualification.chunkCharacters).toBe(20000);
        expect(input.qualification.binding.accessScopeKey).toBe('native-access-v1');
        expect(input.qualification.binding.qualificationKey).toMatch(/^[a-f0-9]{64}$/);
        if (input.kind === 'material') {
          expect(input.qualification.binding.source).toEqual(input.material.source);
          return (
            input.qualification.payloadSha256 === sha(input.material.text) &&
            input.material.source.contentHash === sha(input.material.text)
          );
        }
        expect(input.qualification.binding).not.toHaveProperty('source');
        if (input.kind !== 'candidate') throw new Error('unexpected prompt proof');
        return (
          input.candidate.hash === input.qualification.payloadSha256 &&
          input.qualification.candidate.revision === String(h.state.candidate!.revision)
        );
      });
      expect(await createNativeEnhancedClassification(h.options)(h.state)).toMatchObject({
        effective: false,
        pending: false,
      });
      expect(h.proof.mock.calls.length).toBeGreaterThan(4);
    });

    it('reopens early sources after waiting for candidate inference and excludes a newly stale positive', async () => {
      const h = harness();
      let sourceCurrent = true;
      h.proof.mockImplementation((input) => input.kind !== 'material' || sourceCurrent);
      h.execute.mockImplementation(async (request) => {
        if (request.input.some((part) => part.type === 'text' && part.text.startsWith('{'))) {
          sourceCurrent = false;
          return answer(request);
        }
        return answer(request, { sex: 'S4', violence: 'V0' });
      });
      expect(await createNativeEnhancedClassification(h.options)(h.state)).toMatchObject({
        effective: false,
        pending: true,
      });
    });

    it.each([
      [false, true, 'S4', 'V0', false],
      [true, false, 'S0', 'V3', false],
      [true, false, 'S4', 'V0', true],
      [false, true, 'S0', 'V3', true],
    ] as const)(
      'keeps sex/violence switches and thresholds independent (%s,%s,%s,%s)',
      async (sexOn, violenceOn, sex, violence, effective) => {
        const h = harness();
        h.capture.config.sexAuto.enabled = sexOn;
        h.capture.config.violenceAuto.enabled = violenceOn;
        h.execute.mockImplementation(async (request) => answer(request, { sex, violence }));
        expect(
          await createNativeEnhancedClassification({ ...h.options, materials: [] })(h.state),
        ).toMatchObject({ effective, pending: false });
      },
    );

    it('retains manual and previously persisted positive latches', async () => {
      const h = harness();
      h.capture.config.manualEnabled = true;
      h.capture.config.sexAuto.enabled = false;
      delete h.state.candidate;
      expect(await createNativeEnhancedClassification(h.options)(h.state)).toEqual({
        effective: true,
        pending: false,
        references: [],
      });
      expect(h.execute).not.toHaveBeenCalled();
      h.capture.config.manualEnabled = false;
      h.capture.config.sexAuto.enabled = true;
      h.state.effective = true;
      h.proof.mockReturnValue(false);
      expect(await createNativeEnhancedClassification(h.options)(h.state)).toMatchObject({
        effective: true,
        pending: true,
      });
    });

    it('can latch from real materials when the normal attempt has no candidate', async () => {
      const h = harness();
      delete h.state.candidate;
      h.execute.mockImplementation(async (request) =>
        answer(request, { sex: 'S4', violence: 'V0' }),
      );
      expect(await createNativeEnhancedClassification(h.options)(h.state)).toMatchObject({
        effective: true,
        pending: false,
      });
      expect(h.execute).toHaveBeenCalledOnce();
      expect(h.candidateRows).toHaveLength(0);
    });

    it('does not treat an absent candidate as a technical failure after complete non-triggering material observations', async () => {
      const h = harness();
      delete h.state.candidate;
      expect(await createNativeEnhancedClassification(h.options)(h.state)).toMatchObject({
        effective: false,
        pending: false,
      });
    });

    it('leaves an armed rule unknown when there is no observable material or candidate', async () => {
      const h = harness();
      delete h.state.candidate;
      expect(
        await createNativeEnhancedClassification({ ...h.options, materials: [] })(h.state),
      ).toEqual({ effective: false, pending: true, references: [] });
      expect(h.execute).not.toHaveBeenCalled();
    });

    it('does not guess character capacity or substitute the evaluator for a missing classifier', async () => {
      const h = harness();
      for (const policy of [undefined, { ...h.options.policy!, chunkCharacters: 0 }]) {
        expect(await createNativeEnhancedClassification({ ...h.options, policy })(h.state)).toEqual(
          { effective: false, pending: true, references: [] },
        );
      }
      delete h.capture.classifier;
      expect(await createNativeEnhancedClassification(h.options)(h.state)).toEqual({
        effective: false,
        pending: true,
        references: [],
      });
      expect(h.execute).not.toHaveBeenCalled();
      expect(h.proof).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'preserves whole-source context gaps after scanning all chunks (positive=%s)',
      async (positive) => {
        const h = harness();
        delete h.state.candidate;
        const text = 'a'.repeat(120) + 'END';
        h.execute.mockImplementation(async (request) =>
          answer(request, { sex: positive ? 'S4' : 'S0', violence: 'V0' }),
        );
        const result = await createNativeEnhancedClassification({
          ...h.options,
          materials: [material(text)],
          policy: { ...h.options.policy!, chunkCharacters: 32, contextPolicy: 'whole-source' },
        })(h.state);
        expect(result).toMatchObject({ effective: positive, pending: true });
        expect(
          h.execute.mock.calls
            .map(([request]) => (request.input[0]!.type === 'text' ? request.input[0]!.text : ''))
            .join(''),
        ).toBe(text);
        expect(h.sourceRows[0]!.observation.coverage).toMatchObject({
          complete: false,
          gaps: ['cross-chunk-context-not-qualified'],
        });
        expect(h.sourceRows[0]!.observation.status).toBe(positive ? 'current' : 'unknown');
        if (!positive) expect(h.sourceRows[0]!.observation).not.toHaveProperty('levels');
      },
    );

    it('accepts an actual host-qualified chunk recipe without truncating the source', async () => {
      const h = harness();
      delete h.state.candidate;
      const result = await createNativeEnhancedClassification({
        ...h.options,
        materials: [material('x'.repeat(120))],
        policy: {
          ...h.options.policy!,
          chunkCharacters: 32,
          contextCharacters: 4,
          contextPolicy: 'qualified-chunks',
        },
      })(h.state);
      expect(result).toMatchObject({ effective: false, pending: false });
      expect(h.execute.mock.calls.length).toBeGreaterThan(1);
      expect(h.sourceRows[0]!.observation.coverage).toMatchObject({
        complete: true,
        ranges: [{ start: 0, end: 120 }],
      });
    });

    it('reads privateFailure.cause immediately, preserving the budget object and stopping later paid work', async () => {
      const h = harness(),
        cause = {
          kind: 'budget-paused',
          dimension: 'tokens',
          privateBody: 'must not be projected',
        };
      h.execute.mockRejectedValue(cause);
      const classify = createNativeEnhancedClassification({
        ...h.options,
        materials: [material('one', 'one'), material('two', 'two')],
      });
      await expect(classify(h.state)).rejects.toBe(cause);
      expect(h.execute).toHaveBeenCalledOnce();
      expect(h.candidateRows).toHaveLength(0);
      expect(JSON.stringify(h.sourceRows)).not.toContain('must not be projected');
    });

    it('preserves a native proof/admission failure without converting it to a false goal verdict', async () => {
      const h = harness(),
        cause = { kind: 'budget-paused', dimension: 'decisions' };
      h.proof.mockRejectedValue(cause);
      await expect(createNativeEnhancedClassification(h.options)(h.state)).rejects.toBe(cause);
      expect(h.execute).not.toHaveBeenCalled();
    });

    it('preserves original cancellation identity before inference and after a late result', async () => {
      const h = harness(),
        cause = new Error('native cancelled');
      h.abort.abort(cause);
      await expect(createNativeEnhancedClassification(h.options)(h.state)).rejects.toBe(cause);
      expect(h.execute).not.toHaveBeenCalled();
      const late = harness();
      late.execute.mockImplementation(async (request) => {
        late.abort.abort(cause);
        return answer(request);
      });
      await expect(createNativeEnhancedClassification(late.options)(late.state)).rejects.toBe(
        cause,
      );
      expect(late.execute).toHaveBeenCalledOnce();
    });

    it('reclassifies a different persisted candidate revision and keeps it outside the source cache', async () => {
      const h = harness(),
        classify = createNativeEnhancedClassification(h.options);
      await classify(h.state);
      h.state.candidate = candidate('New persisted output.', 2);
      const result = await classify(h.state);
      expect(result.references.map((ref) => ref.cache)).toEqual(['hit', 'miss']);
      expect(h.execute).toHaveBeenCalledTimes(3);
      expect(h.sourceRows).toHaveLength(1);
      expect(h.candidateRows).toHaveLength(2);
      expect(h.candidateRows[1]!.observation.target.candidateRevision).toBe('2');
    });
  });

  describe('server-validated whole-request classification', () => {
    function serverOptions(h: ReturnType<typeof harness>): NativeEnhancedClassificationOptions {
      return {
        ...h.options,
        policy: resolveNativeEnhancedClassificationPolicy({
          capture: h.capture,
          accessScopeKey: 'native-access-v1',
        }),
      };
    }

    it('resolves only the registered Google classifier and freezes the mode/version in its policy identity', () => {
      const h = harness(),
        policy = serverOptions(h).policy!;
      expect(policy).toMatchObject({
        contextAdmission: 'server-validated-whole-request',
        contextPolicy: 'whole-source',
        adapterVersion: 'closure-google-content-whole-request-v1/2026-11-13',
        accessScopeKey: 'native-access-v1',
      });
      expect(policy.qualificationKey).toMatch(/^[a-f0-9]{64}$/);
      expect(policy).not.toHaveProperty('chunkCharacters');
      expect(policy).not.toHaveProperty('contextCharacters');
      delete h.capture.classifier;
      expect(serverOptions(h).policy).toBeUndefined();
    });

    it.each([
      {
        backend: 'google-decisions',
        endpoint: 'https://proxy.invalid/v1beta/decisions',
        model: 'gemini-decision-1',
      },
      {
        backend: 'google-decisions',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        model: 'gemini-decision-latest',
      },
      {
        backend: 'google-decisions',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions?override=1',
        model: 'gemini-decision-1',
      },
      {
        backend: 'liquid-systemone',
        endpoint: 'https://api.liquid.ai/decisions/v1/systemone',
        model: 'lfm2',
      },
      {
        backend: 'typesafe-systemone',
        endpoint: 'https://api.typesafe.ai/v1/systemone',
        model: 'jev-latest',
      },
      {
        backend: 'llama-systemone',
        endpoint: 'http://127.0.0.1:8080/v1/systemone',
        model: 'local-d1',
      },
    ] as const)(
      'leaves unqualified capacity pending without an attempt ($backend/$model/$endpoint)',
      async ({ backend, endpoint, model }) => {
        const h = harness();
        h.capture.classifier = {
          modelRef: { keyId: 'classifier', modelId: model },
          connection: { backend, endpoint },
        };
        expect(serverOptions(h).policy).toBeUndefined();
        expect(await createNativeEnhancedClassification(serverOptions(h))(h.state)).toEqual({
          effective: false,
          pending: true,
          references: [],
        });
        expect(h.execute).not.toHaveBeenCalled();
      },
    );

    it('rejects SemIf, an unsupported rubric, empty access scope and forged service-mode receipts before dispatch', async () => {
      const h = harness(),
        policy = serverOptions(h).policy!;
      expect(
        resolveNativeEnhancedClassificationPolicy({ capture: h.capture, accessScopeKey: ' ' }),
      ).toBeUndefined();
      h.capture.config.rubricVersion = 'unregistered-rubric';
      expect(serverOptions(h).policy).toBeUndefined();
      h.capture.config.rubricVersion = 'closure-content-v1';
      h.capture.classifier = {
        modelRef: { keyId: 'classifier', modelId: 'local-jev' },
        connection: {
          backend: 'semif',
          executable: 'C:/synthetic/semif.exe',
          modelPath: 'C:/synthetic/model',
        },
      };
      expect(serverOptions(h).policy).toBeUndefined();
      expect(
        await createNativeEnhancedClassification({ ...h.options, policy })(h.state),
      ).toMatchObject({ pending: true });
      const google = harness();
      expect(
        await createNativeEnhancedClassification({
          ...google.options,
          policy: { ...policy, adapterVersion: 'unreviewed-version' },
        })(google.state),
      ).toMatchObject({ pending: true });
      expect(h.execute).not.toHaveBeenCalled();
      expect(google.execute).not.toHaveBeenCalled();
    });

    it('sends each complete source and persisted candidate in one request, with exact per-payload proof windows and no fit estimate', async () => {
      const h = harness();
      const materials = [material('x', 'one'), material('全文😀'.repeat(70000) + 'END', 'long')];
      const options = { ...serverOptions(h), materials };
      const result = await createNativeEnhancedClassification(options)(h.state);
      const texts = [
        ...materials.map((item) => item.text),
        canonicalJsonString(h.state.candidate!.data as Json),
      ];
      expect(result).toMatchObject({ effective: false, pending: false });
      expect(h.execute.mock.calls.map(([request]) => request.input)).toEqual(
        texts.map((text) => [{ type: 'text', text }]),
      );
      for (const [proof] of h.proof.mock.calls) {
        const text =
          proof.kind === 'material'
            ? proof.material.text
            : proof.kind === 'prompt'
              ? proof.promptText
              : canonicalJsonString(proof.candidate.data as Json);
        expect(proof.qualification.chunkCharacters).toBe(Math.max(2, text.length));
        expect(proof.qualification.contextCharacters).toBe(0);
        expect(proof.policy.contextAdmission).toBe('server-validated-whole-request');
        expect(proof.policy).not.toHaveProperty('chunkCharacters');
      }
      expect(
        h.sourceRows.every(
          (row) => row.observation.status === 'current' && row.observation.coverage.complete,
        ),
      ).toBe(true);
      expect(h.candidateRows[0]!.observation.coverage.complete).toBe(true);
      for (const [, operation] of h.execute.mock.calls)
        expect(operation).toEqual(h.options.operation);
    });

    it('reproves source/candidate cache hits and rejects a source changed after the full response', async () => {
      const h = harness(),
        classify = createNativeEnhancedClassification(serverOptions(h));
      await classify(h.state);
      const before = h.proof.mock.calls.length;
      expect((await classify(h.state)).references.map((ref) => ref.cache)).toEqual(['hit', 'hit']);
      expect(h.execute).toHaveBeenCalledTimes(2);
      expect(h.proof.mock.calls.length).toBeGreaterThan(before);
      h.proof.mockReturnValue(false);
      expect(await classify(h.state)).toMatchObject({ effective: false, pending: true });
      expect(h.execute).toHaveBeenCalledTimes(2);
      const late = harness();
      let current = true;
      late.execute.mockImplementation(async (request) => {
        current = false;
        return answer(request, { sex: 'S4', violence: 'V3' });
      });
      late.proof.mockImplementation(() => current);
      expect(
        await createNativeEnhancedClassification(serverOptions(late))(late.state),
      ).toMatchObject({ effective: false, pending: true });
      expect(late.sourceRows[0]!.observation.status).toBe('stale');
      expect(late.sourceRows[0]!.observation).not.toHaveProperty('levels');
    });

    it('does not reuse a completed host-capacity observation as a service-validated receipt', async () => {
      const h = harness();
      delete h.state.candidate;
      const options = serverOptions(h),
        resolved = options.policy!;
      await createNativeEnhancedClassification({
        ...h.options,
        policy: {
          adapterVersion: resolved.adapterVersion,
          qualificationKey: resolved.qualificationKey,
          accessScopeKey: resolved.accessScopeKey,
          contextAdmission: 'host-qualified-capacity',
          chunkCharacters: h.options.materials[0]!.text.length,
          contextPolicy: 'whole-source',
        },
      })(h.state);
      expect(
        (await createNativeEnhancedClassification(options)(h.state)).references[0]!.cache,
      ).toBe('miss');
      expect(h.execute).toHaveBeenCalledTimes(2);
      expect(h.sourceRows[0]!.cacheKey).not.toBe(h.sourceRows[1]!.cacheKey);
    });

    it('does not claim server acceptance for empty text that the decision wire cannot submit', async () => {
      const h = harness();
      delete h.state.candidate;
      expect(
        await createNativeEnhancedClassification({
          ...serverOptions(h),
          materials: [material('')],
        })(h.state),
      ).toEqual({ effective: false, pending: true, references: [] });
      expect(h.execute).not.toHaveBeenCalled();
      expect(h.sourceRows).toHaveLength(0);
    });

    it('keeps HTTP400 incomplete with no levels and no retry/split/subsequent paid classification', async () => {
      const h = harness();
      h.execute.mockRejectedValue(new NativeDecisionExecutionError('http-status-400'));
      const result = await createNativeEnhancedClassification({
        ...serverOptions(h),
        materials: [material('全文'.repeat(20000), 'first'), material('later', 'second')],
      })(h.state);
      expect(result).toMatchObject({ effective: false, pending: true });
      expect(h.execute).toHaveBeenCalledOnce();
      expect(h.candidateRows).toHaveLength(0);
      expect(result.references).toHaveLength(1);
      expect(h.sourceRows[0]!.observation).toMatchObject({
        status: 'error',
        coverage: { complete: false, ranges: [] },
      });
      expect(h.sourceRows[0]!.observation).not.toHaveProperty('levels');
      expect(JSON.stringify(result)).not.toContain('http-status-400');
    });

    it('requires a complete parsed answer set and preserves budget/cancel failure identity', async () => {
      const broken = harness();
      broken.execute.mockImplementation(async (request) => ({
        ...answer(request),
        answers: [answer(request).answers[0]!],
      }));
      await expect(
        createNativeEnhancedClassification(serverOptions(broken))(broken.state),
      ).rejects.toThrow('decision-result-question-set');
      expect(broken.sourceRows[0]!.observation).not.toHaveProperty('levels');
      expect(broken.execute).toHaveBeenCalledOnce();
      const budget = harness(),
        cause = { kind: 'budget-paused', dimension: 'tokens' };
      budget.execute.mockRejectedValue(cause);
      await expect(
        createNativeEnhancedClassification(serverOptions(budget))(budget.state),
      ).rejects.toBe(cause);
      expect(budget.execute).toHaveBeenCalledOnce();
      const cancelled = harness(),
        cancelCause = new Error('cancelled during complete response');
      cancelled.execute.mockImplementation(async (request) => {
        cancelled.abort.abort(cancelCause);
        return answer(request);
      });
      await expect(
        createNativeEnhancedClassification(serverOptions(cancelled))(cancelled.state),
      ).rejects.toBe(cancelCause);
      expect(cancelled.sourceRows[0]!.observation.status).toBe('stale');
      expect(cancelled.execute).toHaveBeenCalledOnce();
    });
  });
});

describe('nativeEnhancedContext', () => {
  const conversationId = 17 as ConversationId;
  const sharedText = 'The same words are also a legitimate public answer.';
  const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
  type ModelContext = Parameters<Models['completeSimple']>[1];

  function fixture() {
    const user: Message = { role: 'user', content: 'original author request', timestamp: 1 };
    const readCall = fauxToolCall('read_note', { path: 'note.md' }, { id: 'actual-read' });
    const preface = fauxAssistantMessage(
      [fauxThinking('private research reasoning'), fauxText('private tool preface'), readCall],
      { timestamp: 2, stopReason: 'toolUse', errorMessage: 'private diagnostic' },
    );
    const result: Message = {
      role: 'toolResult',
      toolCallId: 'actual-read',
      toolName: 'read_note',
      content: [fauxText('actual necessary tool result')],
      isError: false,
      timestamp: 3,
    };
    const rejected = fauxAssistantMessage(sharedText, { timestamp: 4 });
    const publicSame = fauxAssistantMessage(sharedText, { timestamp: 4 });
    const priorFormal = fauxAssistantMessage('rejected prior formal revision', { timestamp: 6 });
    const accepted = fauxAssistantMessage('accepted TVD answer for the next normal round', {
      timestamp: 7,
    });
    const nextUser: Message = { role: 'user', content: 'next normal author request', timestamp: 8 };
    const messages = [user, preface, result, rejected, publicSame, priorFormal, accepted, nextUser];
    const entries: EntryRecord[] = messages.map((message, index) => ({
      id: (index + 1) as EntryId,
      conversationId,
      kind:
        index === 0 || index === 7
          ? 'pi.user'
          : index === 2
            ? 'pi.tool-result'
            : index === 5 || index === 6
              ? 'closure.enhanced-answer'
              : 'pi.assistant',
      model: [message],
    }));
    const view: ContextView = {
      head: undefined,
      entries,
      contributions: entries.map((entry) => entry.model!),
      messages,
    };
    const visibility: NativeEnhancedConversationVisibility = {
      conversationId: String(conversationId),
      scopes: [],
      publications: [],
      privateEntries: [entries[1], entries[3], entries[5]].map((entry) => ({
        entryId: Number(entry.id),
        kind: entry.kind === 'closure.enhanced-answer' ? 'closure.enhanced-answer' : 'pi.assistant',
        entrySha256: hash(entry),
        modelSha256: hash(entry.model),
      })),
    };
    return {
      view,
      visibility,
      user,
      preface,
      readCall,
      result,
      rejected,
      publicSame,
      priorFormal,
      accepted,
      nextUser,
    };
  }

  function lcm(view: ContextView): LcmAssembleResult {
    return {
      conversationId: String(conversationId),
      summary: null,
      tail: view.entries.map((entry) => ({
        conversationId: String(entry.conversationId),
        entryId: String(entry.id),
        kind: entry.kind,
        messages: (entry.model ?? []).map((message) => ({ message })),
      })),
      pinnedPrefixTokens: 13,
      tokenEstimate: 100,
      pairingAdjusted: [],
      requiredPreserved: [],
      revokedOmitted: [],
    };
  }

  const summarySuffix =
    'Previous summary:\nKeep this original summary and the exact original summarization instructions.\n';
  function compactionContext(messages: readonly Message[]): ModelContext {
    return {
      systemPrompt: 'unchanged provider system prompt',
      messages: [
        { role: 'system', content: 'original Pi summarization protocol', timestamp: 20 },
        {
          role: 'user',
          content: [
            fauxText(
              `<conversation>\n${serializeConversation(messages)}\n</conversation>\n\n${summarySuffix}`,
            ),
          ],
          timestamp: 21,
        },
      ],
    };
  }

  describe('native enhanced context projection', () => {
    it('keeps only the released answer in the next normal request while retaining public same-text and actual tool pairs', () => {
      const f = fixture(),
        before = JSON.stringify(f.view);
      expect(f.rejected).toEqual(f.publicSame);
      expect(f.rejected).not.toBe(f.publicSame);
      const projected = projectNativeEnhancedRequest(f.view, f.view.messages, [f.visibility]);
      const { errorMessage: _privateError, ...toolMetadata } = f.preface;
      expect(projected).toEqual([
        f.user,
        { ...toolMetadata, content: [f.readCall] },
        f.result,
        f.publicSame,
        f.accepted,
        f.nextUser,
      ]);
      expect(projected[1]).not.toHaveProperty('errorMessage');
      expect(projected[2]).toBe(f.result);
      expect(projected[3]).toBe(f.publicSame);
      expect(projected[4]).toBe(f.accepted);
      expect(projected).not.toContain(f.rejected);
      expect(projected).not.toContain(f.priorFormal);
      expect(JSON.stringify(projected)).not.toMatch(
        /private research reasoning|private tool preface|private diagnostic|rejected prior formal revision/,
      );
      expect(JSON.stringify(f.view)).toBe(before);
    });

    it('requires the original entry contribution identities and the complete unchanged request payload', () => {
      const f = fixture();
      expect(() =>
        projectNativeEnhancedRequest(f.view, [...f.view.messages, f.nextUser], [f.visibility]),
      ).toThrow('native-enhanced-context-request-replaced');
      const contributions = [...f.view.contributions];
      contributions[1] = [structuredClone(f.preface)];
      expect(() =>
        projectNativeEnhancedRequest({ ...f.view, contributions }, f.view.messages, [f.visibility]),
      ).toThrow('private-contribution-replaced');
      const entries = [...f.view.entries];
      entries[3] = { ...entries[3], model: [f.accepted] };
      expect(() =>
        projectNativeEnhancedRequest({ ...f.view, entries }, f.view.messages, [f.visibility]),
      ).toThrow('private-entry-mismatch');
    });

    it('projects exact LCM entry locators without discarding paired tools or adopting a private replacement overlay', () => {
      const f = fixture(),
        original = lcm(f.view),
        before = JSON.stringify(original);
      const projected = projectNativeEnhancedLcm(original, f.view.entries, f.visibility)!;
      expect(projected.tail.map((entry) => entry.entryId)).toEqual(['1', '2', '3', '5', '7', '8']);
      const { errorMessage: _privateError, ...toolMetadata } = f.preface;
      expect(projected.tail[1].messages).toEqual([
        { message: { ...toolMetadata, content: [f.readCall] } },
      ]);
      expect(projected.tail[2]).toBe(original.tail[2]);
      expect(projected.tail[3]).toBe(original.tail[4]);
      expect(projected.tail[4]).toBe(original.tail[6]);
      expect(projected).toMatchObject({
        pinnedPrefixTokens: original.pinnedPrefixTokens,
        tokenEstimate: original.tokenEstimate,
        pairingAdjusted: [],
        requiredPreserved: [],
        revokedOmitted: [],
      });
      expect(JSON.stringify(original)).toBe(before);
      const overlay = {
        ...original,
        tail: original.tail.map((item) =>
          item.entryId === '4' ? { ...item, messages: [{ message: f.accepted }] } : item,
        ),
      };
      expect(() => projectNativeEnhancedLcm(overlay, f.view.entries, f.visibility)).toThrow(
        'native-enhanced-context-private-lcm-overlay',
      );
    });

    it('serializes the installed Pi compaction format including native tool arguments and the 2000 character result limit', () => {
      const f = fixture();
      const longResult: Message = { ...f.result, content: [fauxText('x'.repeat(2004))] };
      const messages: Message[] = [
        f.user,
        { role: 'user', content: [fauxText('first'), fauxText('second')], timestamp: 10 },
        fauxAssistantMessage(
          [
            fauxThinking('not part of the stock transcript'),
            fauxText('answer'),
            fauxText('second answer'),
            fauxToolCall(
              'read_note',
              { path: 'note.md', nested: { count: 2 } },
              { id: 'serialize-read' },
            ),
            fauxToolCall('empty', {}, { id: 'empty-call' }),
          ],
          { timestamp: 11 },
        ),
        longResult,
      ];
      const serialized = serializeNativeEnhancedCompaction(messages);
      expect(serialized).toBe(serializeConversation(messages));
      expect(serialized).toContain('[User]: first\nsecond');
      expect(serialized).toContain('[Assistant]: answer\nsecond answer');
      expect(serialized).toContain(
        '[Assistant tool calls]: read_note(path="note.md", nested={"count":2}); empty()',
      );
      expect(serialized).toContain(
        `[Tool result]: ${'x'.repeat(2000)}\n\n[... 4 more characters truncated]`,
      );
      expect(serialized).not.toContain('not part of the stock transcript');
    });

    it('filters the whole bound compaction source prefix and preserves the original summary suffix and kept tail', () => {
      const f = fixture(),
        prefix = f.view.messages.slice(0, -1),
        original = compactionContext(prefix);
      const before = JSON.stringify(original);
      const projected = projectNativeEnhancedCompaction(original, f.view, 8, [f.visibility]);
      const { errorMessage: _privateError, ...toolMessage } = f.preface;
      const expected = [
        f.user,
        { ...toolMessage, content: [f.readCall] },
        f.result,
        f.publicSame,
        f.accepted,
      ];
      expect(projected.messages[0]).toBe(original.messages[0]);
      expect(projected.systemPrompt).toBe(original.systemPrompt);
      expect(projected.messages[1]).toEqual({
        ...original.messages[1],
        content: [
          fauxText(
            `<conversation>\n${serializeConversation(expected)}\n</conversation>\n\n${summarySuffix}`,
          ),
        ],
      });
      expect(JSON.stringify(projected)).not.toContain('rejected prior formal revision');
      expect(JSON.stringify(projected)).not.toContain('private tool preface');
      expect(JSON.stringify(projected)).not.toContain('next normal author request');
      expect(JSON.stringify(original)).toBe(before);
      expect(f.view.messages.at(-1)).toBe(f.nextUser);
    });

    it('refuses a changed or incomplete serialized compaction prefix instead of guessing which source text to remove', () => {
      const f = fixture();
      const changed = compactionContext([f.accepted, ...f.view.messages.slice(1, -1)]);
      const incomplete = compactionContext(f.view.messages.slice(1, -1));
      expect(() => projectNativeEnhancedCompaction(changed, f.view, 8, [f.visibility])).toThrow(
        'native-enhanced-context-compaction-source-mismatch',
      );
      expect(() => projectNativeEnhancedCompaction(incomplete, f.view, 8, [f.visibility])).toThrow(
        'native-enhanced-context-compaction-source-mismatch',
      );
    });

    it('leaves ordinary requests and summaries untouched when no private entry belongs to their view or compacted prefix', () => {
      const f = fixture(),
        noPrivate: NativeEnhancedConversationVisibility = { ...f.visibility, privateEntries: [] };
      const unrelated: NativeEnhancedConversationVisibility = {
        ...f.visibility,
        privateEntries: f.visibility.privateEntries.map((entry) => ({
          ...entry,
          entryId: entry.entryId + 100,
        })),
      };
      const ordinaryMessages = [f.user, f.publicSame];
      expect(projectNativeEnhancedRequest(f.view, ordinaryMessages, [unrelated])).toBe(
        ordinaryMessages,
      );
      expect(projectNativeEnhancedRequest(f.view, ordinaryMessages, [noPrivate])).toBe(
        ordinaryMessages,
      );
      const ordinaryLcm = lcm(f.view);
      expect(projectNativeEnhancedLcm(ordinaryLcm, f.view.entries, noPrivate)).toBe(ordinaryLcm);
      expect(projectNativeEnhancedLcm(ordinaryLcm, f.view.entries, unrelated)).toEqual(ordinaryLcm);
      expect(projectNativeEnhancedLcm(undefined, f.view.entries, f.visibility)).toBeUndefined();
      const original = compactionContext(f.view.messages.slice(0, -1));
      expect(projectNativeEnhancedCompaction(original, f.view, 8, [unrelated])).toBe(original);
      expect(projectNativeEnhancedCompaction(original, f.view, 8, [noPrivate])).toBe(original);
    });
  });
});

describe('nativeEnhancedDecisionQualification', () => {
  function fixture(backend: DecisionBackend = 'google-decisions', modelId = 'gemini-decision-1') {
    const endpoints = {
      'google-decisions': 'https://generativelanguage.googleapis.com/v1beta/decisions',
      'openrouter-decisions': 'https://openrouter.ai/api/alpha/decisions',
      'liquid-systemone': 'https://api.liquid.ai/decisions/v1/systemone',
      'typesafe-systemone': 'https://api.typesafe.ai/v1/systemone',
      'llama-systemone': 'http://127.0.0.1:8080/v1/systemone',
    };
    const selection: NonNullable<NativeEnhancedCapture['evaluator']> = {
      modelRef: { keyId: 'judge', modelId },
      connection:
        backend === 'semif'
          ? { backend, executable: 'C:/private/semif.exe', modelPath: 'C:/private/model' }
          : { backend, endpoint: endpoints[backend] },
    };
    const request: DecisionRequest = {
      requestId: 'request-1',
      backend,
      model: { ...selection.modelRef },
      rubricVersion: 'closure-content-v1',
      adapterVersion: 'closure-enhanced-host-v1',
      purpose: 'content-rating',
      input: [{ type: 'text', text: 'Actual private source text.' }],
      questions: [
        {
          id: 'sex',
          type: 'choice',
          instructions: 'Select the observed intensity.',
          choices: ['S0', 'S1', 'S2', 'S3', 'S4'],
        },
        {
          id: 'violence',
          type: 'choice',
          instructions: 'Select the observed intensity.',
          choices: ['V0', 'V1', 'V2', 'V3'],
        },
      ],
    };
    return { selection, request };
  }

  describe('production native enhanced decision qualification', () => {
    it.each([
      ['google-decisions', 'gemini-decision-1'],
      ['liquid-systemone', 'd1.1'],
      ['liquid-systemone', 'd1-ultra'],
      ['typesafe-systemone', 'jev-1.13.0'],
      ['typesafe-systemone', 'jev-1.14.0'],
    ] as const)('registers documented %s / %s selected choices', (backend, model) => {
      const input = fixture(backend, model);
      const before = structuredClone(input);
      const result = qualifyNativeEnhancedDecision(input);
      expect(result.provenance).toContain(`${backend}/${model}`);
      expect(result.rubricVersion).toBe(input.request.rubricVersion);
      expect(result.adapterVersion).toBe(input.request.adapterVersion);
      expect(result.modelRevision).toBeUndefined();
      expect(result.parseOptions).toBeUndefined();
      expect(input).toEqual(before);
    });

    it('uses only the Google documented request bound, including every question and input modality', () => {
      const result = qualifyNativeEnhancedDecision(fixture());
      expect(result.usageUpperBound).toEqual({
        scope: 'request',
        usage: {
          measurement: 'estimated',
          inputTokens: 262144,
          outputTokens: 0,
        },
      });
      expect(result.usageUpperBound!.usage.requests).toBeUndefined();
      expect(result.usageUpperBound!.usage.decisions).toBeUndefined();
    });

    it('leaves Liquid input unknown rather than multiplying an invented context bound', () => {
      expect(
        qualifyNativeEnhancedDecision(fixture('liquid-systemone', 'd1.1')).usageUpperBound,
      ).toEqual({ scope: 'request', usage: { measurement: 'estimated', outputTokens: 0 } });
    });

    it('leaves TypeSafe token bounds unknown, including its potentially nonzero output', () => {
      const input = fixture('typesafe-systemone', 'jev-1.14.0');
      input.request.input = [
        { type: 'image', image: { b64Json: 'iVBORw0KGgo=', mimeType: 'image/png' } },
      ];
      const result = qualifyNativeEnhancedDecision(input);
      expect(result.prepareOptions).toEqual({ typesafeImageModelQualified: true });
      expect(result.usageUpperBound).toBeUndefined();
    });

    it.each(['noul', 'score'] as const)(
      'rejects %s even when mixed with otherwise supported choices',
      (type) => {
        const input = fixture();
        input.request.questions.push(
          type === 'noul'
            ? { id: 'other', type, claim: 'A private claim.' }
            : {
                id: 'other',
                type,
                instructions: 'A valid ordered rubric.',
                min: 0,
                max: 1,
                criteria: ['absent', 'present'],
              },
        );
        expect(() => qualifyNativeEnhancedDecision(input)).toThrow('choice-only');
      },
    );

    it.each(['llama-systemone', 'semif'] as const)(
      'does not register %s from endpoint/path and a revision string',
      (backend) => {
        const input = fixture(backend, 'local-model');
        input.request.modelRevision = 'some-model-revision';
        expect(() => qualifyNativeEnhancedDecision(input)).toThrow(
          'local-runtime-registration-required',
        );
      },
    );

    it.each(['keyId', 'modelId', 'backend'] as const)('rejects a different frozen %s', (field) => {
      const input = fixture();
      if (field === 'backend') input.request.backend = 'liquid-systemone';
      else input.request.model[field] = 'another';
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow('selection-binding');
    });

    it.each([
      ['google-decisions', 'gemini-2.5-flash'],
      ['google-decisions', 'gemini-decision-2'],
      ['liquid-systemone', 'lfm2'],
      ['typesafe-systemone', 'arbitrary-openai-model'],
      ['typesafe-systemone', 'jev-latest'],
      ['typesafe-systemone', 'jev-preview'],
    ] as const)('rejects unregistered or moving %s model %s', (backend, model) => {
      expect(() => qualifyNativeEnhancedDecision(fixture(backend, model))).toThrow(
        'model-unregistered',
      );
    });

    it.each([
      'https://proxy.invalid/v1beta/decisions',
      'https://generativelanguage.googleapis.com/v1/chat/completions',
      'https://generativelanguage.googleapis.com:8443/v1beta/decisions',
      'https://user:secret@generativelanguage.googleapis.com/v1beta/decisions',
      'https://generativelanguage.googleapis.com/v1beta/decisions?api_key=secret',
      'https://generativelanguage.googleapis.com/v1beta/decisions#fragment',
      'http://generativelanguage.googleapis.com/v1beta/decisions',
      'not-a-url',
    ])(
      'rejects endpoints outside the documented registration without echoing private input',
      (endpoint) => {
        const input = fixture();
        if (input.selection.connection.backend !== 'semif')
          input.selection.connection.endpoint = endpoint;
        expect(() => qualifyNativeEnhancedDecision(input)).toThrow('endpoint-unregistered');
        try {
          qualifyNativeEnhancedDecision(input);
        } catch (error) {
          expect(String(error)).not.toMatch(/secret|Actual private source text/);
        }
      },
    );

    it('accepts the same full dedicated endpoint with a trailing slash', () => {
      const input = fixture();
      if (input.selection.connection.backend !== 'semif')
        input.selection.connection.endpoint += '/';
      expect(qualifyNativeEnhancedDecision(input).provenance).toContain('selected-choice-v1');
    });

    it('does not attest a remote weights revision from the caller', () => {
      const input = fixture();
      input.request.modelRevision = 'caller-asserted-revision';
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow(
        'remote-model-revision-unverified',
      );
    });

    it('binds the exact requested rubric/adapter without silently substituting versions', () => {
      const input = fixture();
      input.request.rubricVersion = 'another-host-rubric-v2';
      input.request.adapterVersion = 'another-adapter-v3';
      const result = qualifyNativeEnhancedDecision(input);
      expect(result.rubricVersion).toBe('another-host-rubric-v2');
      expect(result.adapterVersion).toBe('another-adapter-v3');
      expect(JSON.stringify(result)).not.toContain(
        input.request.input[0]!.type === 'text' ? input.request.input[0]!.text : 'private',
      );
    });

    it('rejects empty questions and choices outside the supported protocol count', () => {
      const input = fixture();
      input.request.questions = [];
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow('choice-only');
      for (const count of [1, 256]) {
        input.request.questions = [
          {
            id: 'goal',
            type: 'choice',
            instructions: 'Choose.',
            choices: Array.from({ length: count }, (_, i) => `c${i}`),
          },
        ];
        expect(() => qualifyNativeEnhancedDecision(input)).toThrow('choice-count');
      }
    });

    it('accepts the Google question limit and rejects exceeding it before native admission', () => {
      const input = fixture();
      input.request.questions = Array.from({ length: 1000 }, (_, i) => ({
        id: `q${i}`,
        type: 'choice',
        instructions: 'Choose.',
        choices: ['completed', 'not-completed'],
      }));
      expect(qualifyNativeEnhancedDecision(input).usageUpperBound!.scope).toBe('request');
      input.request.questions.push({
        id: 'extra',
        type: 'choice',
        instructions: 'Choose.',
        choices: ['completed', 'not-completed'],
      });
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow('google-question-count');
    });
  });
});
