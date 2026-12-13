import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  type ContentRatingLevels,
  type DecisionRequest,
  type DecisionResult,
  type Json,
} from '@closure/shared-contracts';
import { canonicalJsonString } from '../../main/runtime/storeRuntimeCore';
import {
  createNativeEnhancedClassification,
  resolveNativeEnhancedClassificationPolicy,
  type NativeEnhancedClassificationOptions,
  type NativeEnhancedClassificationMaterial,
  type NativeEnhancedClassificationProof,
} from '../../main/runtime/piDurable/nativeEnhancedClassification';
import { NativeDecisionExecutionError } from '../../main/runtime/piDurable/nativeDecisionHttp';
import type { NativeEnhancedCapture } from '../../main/runtime/piDurable/nativeEnhancedCapture';
import type { NativeEnhancedGoalState } from '../../main/runtime/piDurable/nativeEnhancedGoalStore';
import type {
  NativeContentRatingCandidateRecord,
  NativeContentRatingRecord,
  NativeContentRatingStore,
} from '../../main/runtime/piDurable/nativeContentRatingTypes';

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
    // A synthetic host-admitted recipe, not an inference from a token count.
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
    h.execute.mockImplementation(async (request) => answer(request, { sex: 'S4', violence: 'V0' }));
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
      expect(await createNativeEnhancedClassification({ ...h.options, policy })(h.state)).toEqual({
        effective: false,
        pending: true,
        references: [],
      });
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
      cause = { kind: 'budget-paused', dimension: 'tokens', privateBody: 'must not be projected' };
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
    await expect(createNativeEnhancedClassification(late.options)(late.state)).rejects.toBe(cause);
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
    // The evaluator's independent selection cannot substitute for the classifier.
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
    expect(await createNativeEnhancedClassification(serverOptions(late))(late.state)).toMatchObject(
      { effective: false, pending: true },
    );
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
    expect((await createNativeEnhancedClassification(options)(h.state)).references[0]!.cache).toBe(
      'miss',
    );
    expect(h.execute).toHaveBeenCalledTimes(2);
    expect(h.sourceRows[0]!.cacheKey).not.toBe(h.sourceRows[1]!.cacheKey);
  });

  it('does not claim server acceptance for empty text that the decision wire cannot submit', async () => {
    const h = harness();
    delete h.state.candidate;
    expect(
      await createNativeEnhancedClassification({ ...serverOptions(h), materials: [material('')] })(
        h.state,
      ),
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
