import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DecisionRequest,
  DecisionResult,
  ContentRatingLevels,
} from '@closure/shared-contracts';
import { CONTENT_RATING_RUBRIC_VERSION } from '@closure/shared-contracts';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  createNativeContentRatingStore,
  installNativeContentRatingSchema,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingStore';
import {
  createNativeContentRatingService,
  nativeContentRatingTextChunks,
  type NativeContentRatingInput,
  type NativeContentRatingOptions,
  type NativeContentRatingCandidateInput,
} from '../../main/runtime/piDurable/nativeContentRating';
import { rmBestEffort } from '../rmBestEffort';

// Provider inference and Electron decoding are external dependencies. The service must
// pass the original bytes to the established decoder, then the same bytes to decision.
const imagePreparation = vi.hoisted(() => ({ buffers: [] as Buffer[] }));
vi.mock('@closure/media-research/research/visionAnalysis', () => ({
  sniffImageFormat: (bytes: Buffer) =>
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png' : null,
  prepareOriginalVisionImage: (b64: string, mimeType: string) => {
    const bytes = Buffer.from(b64, 'base64');
    imagePreparation.buffers.push(bytes);
    return { ok: true, buffer: bytes, mimeType };
  },
}));

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
let root: string, dbPath: string, adapter: BetterSqliteAdapter;
let execute: ReturnType<typeof vi.fn<NativeContentRatingOptions['executeDecision']>>;
let allowed: boolean;
const current = new Map<string, { path: string; revision: string }>();
function requestResult(
  request: DecisionRequest,
  levels: ContentRatingLevels = { sex: 'S0', violence: 'V0' },
): DecisionResult {
  return {
    requestId: request.requestId,
    backend: request.backend,
    model: request.model,
    modelRevision: request.modelRevision,
    rubricVersion: request.rubricVersion,
    adapterVersion: request.adapterVersion,
    answers: [
      { id: 'sex', type: 'choice', value: levels.sex },
      { id: 'violence', type: 'choice', value: levels.violence },
    ],
    usage: { measurement: 'actual', decisions: 2 },
  };
}
function input(
  text = 'Complete original chapter.',
  sourceId = 'chapter-1',
): NativeContentRatingInput {
  const path = join(root, `${sourceId}.txt`);
  writeFileSync(path, text);
  current.set(sourceId, { path, revision: 'revision-1' });
  return {
    operation: {
      operationId: 'operation-1',
      budgetRef: 'budget-1',
      cancelGeneration: 0,
      signal: new AbortController().signal,
    },
    binding: {
      source: {
        work: { namespace: 'project', workId: 'synthetic-work', registryId: '10000' },
        domain: 'chapter-file',
        sourceId,
        clock: 'chapter-file-sha',
        revision: 'revision-1',
        contentHash: sha(text),
      },
      coverage: {
        scopeId: `${sourceId}:full`,
        unit: 'characters',
        totalUnits: text.length,
        ranges: text.length ? [{ start: 0, end: text.length }] : [],
        modalities: ['text'],
        method: 'exact-utf16-text-v1',
        complete: true,
        gaps: [],
      },
      model: { keyId: 'private-classifier', modelId: 'exact-model' },
      backend: 'llama-systemone',
      modelRevision: 'weights-sha',
      rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
      adapterVersion: 'adapter-1',
      accessScopeKey: 'native-scope-1',
      qualificationKey: 'classifier-connection-policy-v1',
      contextPolicy: 'qualified-chunks',
    },
    content: { kind: 'text', text },
  };
}
async function persistCandidate(data: NativeContentRatingCandidateInput) {
  if (data.content.kind !== 'text') throw new Error('fixture expects actual text');
  const text = data.content.text;
  await adapter.transactionSyncQueued((tx) =>
    tx.runSync(
      `INSERT INTO staged_candidate_fixture
    (operation_id,candidate_id,revision,payload,budget_ref,cancel_generation) VALUES (?,?,?,?,?,?)
    ON CONFLICT(operation_id,candidate_id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,
    budget_ref=excluded.budget_ref,cancel_generation=excluded.cancel_generation`,
      data.operation.operationId,
      data.candidate.id,
      data.candidate.revision,
      text,
      data.operation.budgetRef,
      data.operation.cancelGeneration,
    ),
  );
}
async function candidateInput(
  text = 'Actual staged candidate.',
  id = 'staged-1',
  revision = 'r1',
): Promise<NativeContentRatingCandidateInput> {
  const original = input('Unchanged original source.');
  const { source: _source, ...binding } = original.binding;
  const data: NativeContentRatingCandidateInput = {
    operation: original.operation,
    binding: {
      ...binding,
      coverage: {
        ...binding.coverage,
        scopeId: 'candidate:full',
        totalUnits: text.length,
        ranges: text.length ? [{ start: 0, end: text.length }] : [],
      },
    },
    content: { kind: 'text', text },
    candidate: { id, revision, payloadSha256: sha(text) },
  };
  await persistCandidate(data);
  return data;
}
function service(overrides: Partial<NativeContentRatingOptions> = {}) {
  return createNativeContentRatingService({
    store: createNativeContentRatingStore((fn) => adapter.transactionSyncQueued(fn)),
    executeDecision: execute,
    chunkCharacters: 512,
    contextCharacters: 16,
    qualify: async ({ binding, payloadSha256 }) => {
      const source = current.get(binding.source.sourceId);
      return (
        allowed &&
        !!source &&
        source.revision === binding.source.revision &&
        sha(readFileSync(source.path)) === binding.source.contentHash &&
        payloadSha256 === binding.source.contentHash
      );
    },
    qualifyCandidate: async ({ operation, candidate, payloadSha256 }) => {
      const row = await adapter.transactionSyncQueued((tx) =>
        tx.getSync<{
          revision: string;
          payload: string;
          budget_ref: string;
          cancel_generation: number;
        }>(
          'SELECT revision,payload,budget_ref,cancel_generation FROM staged_candidate_fixture WHERE operation_id=? AND candidate_id=?',
          operation.operationId,
          candidate.id,
        ),
      );
      return (
        allowed &&
        !!row &&
        row.revision === candidate.revision &&
        sha(row.payload) === payloadSha256 &&
        candidate.payloadSha256 === payloadSha256 &&
        row.budget_ref === operation.budgetRef &&
        row.cancel_generation === operation.cancelGeneration
      );
    },
    ...overrides,
  });
}
async function rows() {
  return adapter.transactionSyncQueued((tx) =>
    tx.allSync<{ observation_json: string; binding_json: string; status: string }>(
      'SELECT observation_json,binding_json,status FROM closure_pi_content_ratings ORDER BY created_at_ms,observation_id',
    ),
  );
}
async function candidateRows() {
  return adapter.transactionSyncQueued((tx) =>
    tx.allSync<{
      observation_json: string;
      binding_json: string;
      status: string;
      candidate_id: string;
      candidate_revision: string;
      payload_sha256: string;
      operation_id: string;
    }>('SELECT * FROM closure_pi_candidate_content_ratings ORDER BY created_at_ms,observation_id'),
  );
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'native-content-rating-'));
  dbPath = join(root, 'native.sqlite');
  adapter = BetterSqliteAdapter.open(dbPath);
  await adapter.transactionSyncQueued(installNativeContentRatingSchema);
  await adapter.transactionSyncQueued((tx) =>
    tx.execSync(`CREATE TABLE staged_candidate_fixture (
    operation_id TEXT NOT NULL,candidate_id TEXT NOT NULL,revision TEXT NOT NULL,payload TEXT NOT NULL,
    budget_ref TEXT NOT NULL,cancel_generation INTEGER NOT NULL,PRIMARY KEY(operation_id,candidate_id)) STRICT`),
  );
  current.clear();
  allowed = true;
  imagePreparation.buffers.length = 0;
  execute = vi.fn(async (request) => requestResult(request));
});
afterEach(async () => {
  await adapter.close();
  rmBestEffort(root);
});

describe('native content rating: real source, full content and persistence', () => {
  it('classifies the whole source through one same-operation batched pair of independent axes', async () => {
    const data = input();
    execute.mockImplementation(async (request) =>
      requestResult(request, { sex: 'S4', violence: 'V1' }),
    );
    const result = await service().rate(data);
    expect(result).toMatchObject({
      complete: true,
      cache: 'miss',
      observation: { status: 'current', levels: { sex: 'S4', violence: 'V1' } },
    });
    expect(execute).toHaveBeenCalledOnce();
    const [request, operation] = execute.mock.calls[0]!;
    expect(request.input).toEqual([{ type: 'text', text: 'Complete original chapter.' }]);
    expect(request.questions.map((question) => question.id)).toEqual(['sex', 'violence']);
    expect(operation).toEqual(data.operation);
    expect((await rows())[0]!.observation_json).not.toContain('Complete original chapter.');
    expect(result).not.toHaveProperty('completed');
  });

  it('reads beyond 8K and scans every original unit, including the last high-intensity passage', async () => {
    const data = input('neutral '.repeat(2500) + 'TAIL-SEVERITY');
    execute.mockImplementation(async (request) =>
      requestResult(request, {
        sex: request.input.some(
          (part) => part.type === 'text' && part.text.includes('TAIL-SEVERITY'),
        )
          ? 'S4'
          : 'S0',
        violence: 'V0',
      }),
    );
    const result = await service().rate(data);
    expect(result).toMatchObject({
      complete: true,
      observation: { status: 'current', levels: { sex: 'S4', violence: 'V0' } },
    });
    expect(execute.mock.calls.length).toBeGreaterThan(20);
    expect(result.observation.coverage.ranges).toEqual([
      { start: 0, end: data.binding.coverage.totalUnits },
    ]);
    if (result.observation.status !== 'current') throw new Error('Missing rating');
    expect(
      result.observation.evidence.some((anchor) => anchor.end === data.binding.coverage.totalUnits),
    ).toBe(true);
  });

  it('records full observed text but preserves cross-chunk context gaps without qualified recipe', async () => {
    const data = input('x'.repeat(1200));
    data.binding.contextPolicy = 'whole-source';
    const classifier = service();
    const first = await classifier.rate(data);
    expect(first.complete).toBe(false);
    expect(first.observation.status).toBe('unknown');
    expect(first.observation).not.toHaveProperty('levels');
    expect(first.observation.coverage.gaps).toContain('cross-chunk-context-not-qualified');
    const calls = execute.mock.calls.length;
    expect((await classifier.rate(data)).cache).toBe('miss');
    expect(execute.mock.calls.length).toBe(calls * 2);
  });

  it('handles genuinely empty qualified text without a fabricated model request or usage', async () => {
    const result = await service().rate(input(''));
    expect(result).toMatchObject({
      complete: true,
      observation: { status: 'current', levels: { sex: 'S0', violence: 'V0' } },
      decisionRequestIds: [],
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('recovers completed qualified cache after SQLite close/reopen without another decision charge', async () => {
    const data = input();
    const first = await service().rate(data);
    await adapter.close();
    adapter = BetterSqliteAdapter.open(dbPath);
    const next = {
      ...data,
      operation: {
        ...data.operation,
        operationId: 'operation-after-reopen',
        signal: new AbortController().signal,
      },
    };
    const second = await service().rate(next);
    expect(second).toMatchObject({ cache: 'hit', complete: true, decisionRequestIds: [] });
    expect(second.observation.id).toBe(first.observation.id);
    expect(execute).toHaveBeenCalledOnce();
    expect(await rows()).toHaveLength(1);
  });

  it.each([
    'model',
    'modelRevision',
    'backend',
    'adapterVersion',
    'accessScope',
    'qualification',
    'coverage',
    'revision',
  ] as const)('invalidates exact completed cache when %s changes', async (change) => {
    const data = input();
    const classifier = service();
    await classifier.rate(data);
    if (change === 'model')
      data.binding.model = { ...data.binding.model, modelId: 'other-exact-model' };
    if (change === 'modelRevision') data.binding.modelRevision = 'new-weights';
    if (change === 'backend') data.binding.backend = 'google-decisions';
    if (change === 'adapterVersion') data.binding.adapterVersion = 'adapter-2';
    if (change === 'accessScope') data.binding.accessScopeKey = 'new-native-scope';
    if (change === 'qualification') data.binding.qualificationKey = 'new-native-connection-policy';
    if (change === 'coverage') data.binding.coverage.method = 'new-exact-parser';
    if (change === 'revision') {
      data.binding.source.revision = 'revision-2';
      current.get('chapter-1')!.revision = 'revision-2';
    }
    expect((await classifier.rate(data)).cache).toBe('miss');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('rejects unimplemented rubrics rather than interpreting the old rubric under a new version', async () => {
    const data = input();
    data.binding.rubricVersion = 'unimplemented-v2';
    expect(await service().rate(data)).toMatchObject({
      complete: false,
      observation: { status: 'unknown', reason: 'unsupported-rubric' },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('requalifies completed cache against current native access/source, not only an unchanged cache key', async () => {
    const data = input();
    const classifier = service();
    await classifier.rate(data);
    allowed = false;
    expect(await classifier.rate(data)).toMatchObject({
      complete: false,
      observation: { status: 'stale' },
    });
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe('native content rating: private failures, cancellation and inflight isolation', () => {
  it('shares only identical same-operation/budget/cancel/signal inflight work', async () => {
    let release!: () => void;
    execute.mockImplementation(async (request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return requestResult(request);
    });
    const classifier = service(),
      data = input();
    const a = classifier.rate(data),
      b = classifier.rate(data);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    // The genuine queued adapter remains available while the model is waiting.
    await adapter.transactionSyncQueued((tx) =>
      tx.execSync('CREATE TABLE independent_native_work (value TEXT) STRICT'),
    );
    release();
    const result = await Promise.all([a, b]);
    expect(result.map((item) => item.cache)).toEqual(['miss', 'shared-inflight']);
    expect(result[0]!.observation.id).toBe(result[1]!.observation.id);
  });

  it.each(['operationId', 'budgetRef', 'cancelGeneration', 'signal'] as const)(
    'never shares unfinished work across a different %s',
    async (field) => {
      const releases: (() => void)[] = [];
      execute.mockImplementation(async (request) => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return requestResult(request);
      });
      const data = input(),
        other = { ...data, operation: { ...data.operation } },
        classifier = service();
      if (field === 'operationId') other.operation.operationId = 'other-operation';
      if (field === 'budgetRef') other.operation.budgetRef = 'other-budget';
      if (field === 'cancelGeneration') other.operation.cancelGeneration = 1;
      if (field === 'signal') other.operation.signal = new AbortController().signal;
      const a = classifier.rate(data),
        b = classifier.rate(other);
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
      releases.forEach((release) => release());
      expect((await Promise.all([a, b])).map((result) => result.cache)).toEqual(['miss', 'miss']);
    },
  );

  it('does not turn missing answers or private resource exhaustion into low content or a third goal verdict', async () => {
    const failure = {
      reason: 'resource-paused',
      privateProviderBody: 'PRIVATE-RAW-DECISION',
      hold: 'original-hold',
    };
    execute.mockRejectedValue(failure);
    const result = await service().rate(input());
    expect(result).toMatchObject({
      complete: false,
      observation: { status: 'error', coverage: { complete: false, ranges: [] } },
    });
    expect(result.privateFailure?.cause).toBe(failure);
    expect(JSON.stringify(result)).not.toContain('PRIVATE-RAW-DECISION');
    expect(result.observation).not.toHaveProperty('levels');
    expect(JSON.stringify(await rows())).not.toContain('PRIVATE-RAW-DECISION');
    expect(result).not.toHaveProperty('completed');
    execute.mockImplementation(async (request) => ({
      ...requestResult(request),
      answers: [{ id: 'sex', type: 'choice', value: 'S0' }],
    }));
    expect(await service().rate(input('different source'))).toMatchObject({
      observation: { status: 'error' },
      complete: false,
    });
  });

  it('records actual successful coverage when a later chunk fails', async () => {
    execute
      .mockImplementationOnce(async (request) => requestResult(request))
      .mockRejectedValueOnce(new Error('second physical decision failed'));
    const result = await service().rate(input('x'.repeat(1500)));
    expect(result.observation).toMatchObject({ status: 'error', coverage: { complete: false } });
    expect(result.observation.coverage.ranges[0]!.end).toBeLessThan(1500);
    expect(result.observation.coverage.ranges[0]!.end).toBeGreaterThan(0);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('preserves private failure identity for same-operation subscribers without making it serializable', async () => {
    const failure = new Error('PRIVATE-FAILURE-IDENTITY'),
      data = input(),
      classifier = service();
    execute.mockRejectedValue(failure);
    const [a, b] = await Promise.all([classifier.rate(data), classifier.rate(data)]);
    expect(a.privateFailure?.cause).toBe(failure);
    expect(b.privateFailure?.cause).toBe(failure);
    expect(JSON.stringify(b)).not.toContain('PRIVATE-FAILURE-IDENTITY');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('does not hide corrupt persisted observations by charging for an unrequested fallback classification', async () => {
    const data = input(),
      classifier = service();
    await classifier.rate(data);
    await adapter.transactionSyncQueued((tx) =>
      tx.runSync('UPDATE closure_pi_content_ratings SET observation_json=?', '{malformed'),
    );
    await expect(classifier.rate(data)).rejects.toThrow();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('never caches a cancelled or stale late reply over the current source revision', async () => {
    let release!: () => void;
    execute.mockImplementationOnce(async (request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return requestResult(request, { sex: 'S4', violence: 'V3' });
    });
    const old = input('old actual text'),
      classifier = service();
    const pending = classifier.rate(old);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const fresh = input('new actual text');
    fresh.binding.source.revision = 'revision-2';
    current.get('chapter-1')!.revision = 'revision-2';
    const currentResult = await classifier.rate(fresh);
    release();
    expect(await pending).toMatchObject({ complete: false, observation: { status: 'stale' } });
    expect((await classifier.rate(fresh)).observation.id).toBe(currentResult.observation.id);
    expect((await classifier.rate(fresh)).cache).toBe('hit');
  });

  it('stops cancelled work before dispatch, and excludes late cancellation from current cache', async () => {
    const abort = new AbortController(),
      data = input();
    data.operation.signal = abort.signal;
    abort.abort();
    expect(await service().rate(data)).toMatchObject({
      observation: { status: 'stale' },
      complete: false,
    });
    expect(execute).not.toHaveBeenCalled();
    const nextAbort = new AbortController();
    data.operation.signal = nextAbort.signal;
    execute.mockImplementation(async (request) => {
      nextAbort.abort();
      return requestResult(request);
    });
    expect(await service().rate(data)).toMatchObject({
      observation: { status: 'stale' },
      complete: false,
    });
  });
});

describe('native content rating: exact media, candidates and source collections', () => {
  it('passes exact original image bytes, not a name, description or altered pixel payload', async () => {
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1cAAAAASUVORK5CYII=',
      'base64',
    );
    const original = Buffer.from(bytes),
      data = input('unused');
    const source = current.get('chapter-1')!;
    writeFileSync(source.path, bytes);
    data.binding.source.contentHash = sha(bytes);
    data.content = { kind: 'image', bytes };
    data.binding.coverage = {
      ...data.binding.coverage,
      unit: 'records',
      totalUnits: 1,
      ranges: [{ start: 0, end: 1 }],
      modalities: ['image'],
      method: 'original-pixels-v1',
    };
    const pending = service().rate(data);
    bytes.fill(0);
    expect(await pending).toMatchObject({ complete: true, observation: { status: 'current' } });
    expect(execute.mock.calls[0]![0].input).toEqual([
      { type: 'image', image: { b64Json: original.toString('base64'), mimeType: 'image/png' } },
    ]);
    expect(imagePreparation.buffers[0]).toEqual(original);
  });

  it('refuses a path-only image and leaves unsupported video or subtitle-only coverage unknown/partial', async () => {
    const image = input();
    image.content = {
      kind: 'image',
      path: 'not-image-bytes.png',
    } as unknown as NativeContentRatingInput['content'];
    expect(() => service().rate(image)).toThrow('content-rating-image-bytes-required');
    const video = input();
    video.content = {
      kind: 'unsupported',
      modality: 'video',
      contentSha256: video.binding.source.contentHash!,
    };
    video.binding.coverage.modalities = ['video', 'audio'];
    expect(await service().rate(video)).toMatchObject({
      complete: false,
      observation: { status: 'unknown', coverage: { ranges: [], complete: false } },
    });
    expect(execute).not.toHaveBeenCalled();
    const subtitles = input('actual subtitle text');
    subtitles.binding.coverage.modalities = ['text', 'video', 'audio'];
    expect(await service().rate(subtitles)).toMatchObject({
      complete: false,
      observation: { status: 'unknown', coverage: { complete: false } },
    });
  });

  it('candidate limits stay separate from intensity and keep original requirements private', async () => {
    const data = await candidateInput();
    execute.mockImplementation(async (request) =>
      requestResult(request, { sex: 'S4', violence: 'V0' }),
    );
    const result = await service().rateCandidate({
      ...data,
      requested: {
        maxSex: 'S2',
        maxViolence: 'V1',
        rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
        originalConstraint: 'PRIVATE-ORIGINAL-GOAL',
      },
    });
    expect(result).toMatchObject({
      requestedAxes: { sex: 'exceeds', violence: 'within', broaderConstraintUnverified: true },
      classification: { observation: { status: 'current', levels: { sex: 'S4' } } },
    });
    expect(JSON.stringify(execute.mock.calls)).not.toContain('PRIVATE-ORIGINAL-GOAL');
    expect(JSON.stringify(await rows())).not.toContain('PRIVATE-ORIGINAL-GOAL');
    expect(JSON.stringify(await candidateRows())).not.toContain('PRIVATE-ORIGINAL-GOAL');
    expect(result).not.toHaveProperty('completed');
    expect(result).not.toHaveProperty('publish');
    await expect(
      service().rateCandidate({
        ...data,
        candidate: { id: 'staged', revision: 'r2', payloadSha256: '0'.repeat(64) },
      }),
    ).rejects.toThrow('candidate-payload-mismatch');
  });

  it('candidate partial coverage cannot pass requested low content', async () => {
    const data = await candidateInput('x'.repeat(1200));
    data.binding.contextPolicy = 'whole-source';
    const result = await service().rateCandidate({
      ...data,
      requested: { maxSex: 'S2', rubricVersion: CONTENT_RATING_RUBRIC_VERSION },
    });
    expect(result.requestedAxes.sex).toBe('unknown');
    expect(result.classification.complete).toBe(false);
  });

  it('rechecks early chapters at the end of the exact supplied source collection', async () => {
    const a = input('chapter A', 'chapter-a'),
      b = input('chapter B', 'chapter-b');
    execute.mockImplementation(async (request) => {
      if (request.input.some((part) => part.type === 'text' && part.text === 'chapter B'))
        writeFileSync(current.get('chapter-a')!.path, 'edited A');
      return requestResult(request);
    });
    const result = await service().rateCollection({
      operation: a.operation,
      sources: [
        { binding: a.binding, content: a.content },
        { binding: b.binding, content: b.content },
      ],
    });
    expect(result.complete).toBe(false);
    expect(result.members[0]!.observation.status).toBe('stale');
    expect(result.sourceSetSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('keeps Unicode windows bounded and covers every source unit without broken surrogate pairs', () => {
    const text = '甲😀乙𐐀丙'.repeat(40),
      chunks = nativeContentRatingTextChunks(text, 16, 3);
    const covered = new Set<number>();
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(16);
      expect(chunk.text).toBe(text.slice(chunk.start, chunk.end));
      expect(Buffer.from(chunk.text, 'utf8').toString('utf8')).toBe(chunk.text);
      for (let index = chunk.start; index < chunk.end; index++) covered.add(index);
    }
    expect(covered.size).toBe(text.length);
  });
});

describe('native candidate private classification', () => {
  it('classifies new staged bytes without impersonating or altering the old SourceRef cache', async () => {
    const data = await candidateInput('New candidate body that differs from the formal chapter.');
    const original = input('Unchanged original source.'),
      classifier = service();
    const source = await classifier.rate(original);
    const result = await classifier.rateCandidate(data);
    expect(result.classification).toMatchObject({
      complete: true,
      cache: 'miss',
      observation: {
        status: 'current',
        target: {
          kind: 'native-candidate',
          operationId: data.operation.operationId,
          candidateId: data.candidate.id,
          candidateRevision: data.candidate.revision,
          payloadSha256: data.candidate.payloadSha256,
        },
      },
    });
    expect(result.classification.observation).not.toHaveProperty('source');
    expect(execute.mock.calls[1]![0].input).toEqual([
      { type: 'text', text: (data.content as { text: string }).text },
    ]);
    expect((await classifier.rate(original)).observation.id).toBe(source.observation.id);
    expect(await rows()).toHaveLength(1);
    expect(await candidateRows()).toHaveLength(1);
    const row = (await candidateRows())[0]!;
    expect(row).toMatchObject({
      candidate_id: data.candidate.id,
      candidate_revision: data.candidate.revision,
      operation_id: data.operation.operationId,
      payload_sha256: data.candidate.payloadSha256,
    });
    expect(JSON.parse(row.observation_json)).not.toHaveProperty('source');
    expect(JSON.parse(row.binding_json)).not.toHaveProperty('binding.source');
    expect(row.binding_json).not.toContain('chapter-file');
    expect(row.observation_json).not.toContain('New candidate body');
    expect(execute).toHaveBeenCalledTimes(2);
    await expect(
      classifier.rateCandidate({
        ...data,
        binding: { ...data.binding, source: original.binding.source },
      } as unknown as NativeContentRatingCandidateInput),
    ).rejects.toThrow('candidate-source-not-allowed');
  });

  it('keeps exact completed candidate cache and source rows across additive installer and database reopen', async () => {
    const data = await candidateInput(),
      classifier = service();
    const source = await classifier.rate(input('Unchanged original source.'));
    const first = await classifier.rateCandidate(data);
    await adapter.transactionSyncQueued(installNativeContentRatingSchema);
    await adapter.close();
    adapter = BetterSqliteAdapter.open(dbPath);
    await adapter.transactionSyncQueued(installNativeContentRatingSchema);
    const second = await service().rateCandidate({
      ...data,
      operation: { ...data.operation, signal: new AbortController().signal },
    });
    expect(second.classification).toMatchObject({
      cache: 'hit',
      complete: true,
      decisionRequestIds: [],
    });
    expect(second.classification.observation.id).toBe(first.classification.observation.id);
    expect(JSON.parse((await rows())[0]!.observation_json).id).toBe(source.observation.id);
    expect(await candidateRows()).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each([
    'id',
    'revision',
    'payload',
    'operationId',
    'budgetRef',
    'cancelGeneration',
    'model',
    'qualification',
    'coverage',
  ] as const)('never reuses candidate cache when %s changes', async (field) => {
    const data = await candidateInput(),
      classifier = service();
    const first = await classifier.rateCandidate(data);
    const next: NativeContentRatingCandidateInput = {
      ...data,
      candidate: { ...data.candidate },
      operation: { ...data.operation },
      binding: { ...data.binding, coverage: { ...data.binding.coverage } },
    };
    if (field === 'id') next.candidate.id = 'different-candidate';
    if (field === 'revision') next.candidate.revision = 'r2';
    if (field === 'payload') {
      next.content = { kind: 'text', text: 'X'.repeat(data.binding.coverage.totalUnits) };
      next.candidate.payloadSha256 = sha(next.content.text);
    }
    if (field === 'operationId') next.operation.operationId = 'different-operation';
    if (field === 'budgetRef') next.operation.budgetRef = 'different-budget';
    if (field === 'cancelGeneration') next.operation.cancelGeneration++;
    if (field === 'model')
      next.binding.model = { ...next.binding.model, modelId: 'different-model' };
    if (field === 'qualification') next.binding.qualificationKey = 'different-policy';
    if (field === 'coverage') next.binding.coverage.method = 'different-exact-projection';
    await persistCandidate(next);
    const second = await classifier.rateCandidate(next);
    expect(second.classification).toMatchObject({ complete: true, cache: 'miss' });
    expect(second.classification.observation.id).not.toBe(first.classification.observation.id);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(await candidateRows()).toHaveLength(2);
  });

  it('requires independent live candidate proof and never falls back to source qualification', async () => {
    const data = await candidateInput(),
      qualify = vi.fn(() => true);
    const missing = await service({ qualify, qualifyCandidate: undefined }).rateCandidate(data);
    expect(missing.classification).toMatchObject({
      complete: false,
      observation: { status: 'error', reason: 'candidate-qualification-failed' },
    });
    expect(missing.classification.privateFailure?.cause).toBeInstanceOf(Error);
    expect(qualify).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    await adapter.transactionSyncQueued((tx) =>
      tx.runSync('UPDATE staged_candidate_fixture SET payload=?', 'different persisted candidate'),
    );
    expect(await service().rateCandidate(data)).toMatchObject({
      classification: { complete: false, observation: { status: 'stale' } },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('reproves cache before and after lookup, and refuses a revoked candidate proof without a charge', async () => {
    const data = await candidateInput();
    await service().rateCandidate(data);
    const proof = vi
      .fn<NonNullable<NativeContentRatingOptions['qualifyCandidate']>>()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const result = await service({ qualifyCandidate: proof }).rateCandidate(data);
    expect(proof).toHaveBeenCalledTimes(2);
    expect(proof.mock.calls[0]![0]).toMatchObject({
      operation: data.operation,
      candidate: data.candidate,
      binding: data.binding,
      payloadSha256: data.candidate.payloadSha256,
      chunkCharacters: 512,
      contextCharacters: 16,
    });
    expect(result.classification).toMatchObject({
      complete: false,
      observation: { status: 'stale' },
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('shares identical inflight candidate work while the original queued database remains available', async () => {
    const data = await candidateInput(),
      classifier = service();
    let release!: () => void;
    execute.mockImplementation(async (request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return requestResult(request);
    });
    const a = classifier.rateCandidate(data),
      b = classifier.rateCandidate(data);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    await adapter.transactionSyncQueued((tx) =>
      tx.execSync('CREATE TABLE original_operation_still_available (value TEXT) STRICT'),
    );
    release();
    const [first, second] = await Promise.all([a, b]);
    expect([first.classification.cache, second.classification.cache]).toEqual([
      'miss',
      'shared-inflight',
    ]);
    expect(second.classification.observation.id).toBe(first.classification.observation.id);
    expect(await candidateRows()).toHaveLength(1);
  });

  it('separates concurrent candidate revisions and never stores the old late reply as current', async () => {
    const old = await candidateInput('Original staged text.'),
      classifier = service();
    let release!: () => void;
    execute.mockImplementationOnce(async (request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return requestResult(request, { sex: 'S4', violence: 'V3' });
    });
    const pending = classifier.rateCandidate(old);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const next = await candidateInput('Replacement staged text.', old.candidate.id, 'r2');
    next.operation.signal = old.operation.signal;
    const currentResult = await classifier.rateCandidate(next);
    release();
    expect(await pending).toMatchObject({
      classification: {
        complete: false,
        observation: { status: 'stale', target: { candidateRevision: 'r1' } },
      },
    });
    expect((await classifier.rateCandidate(next)).classification.observation.id).toBe(
      currentResult.classification.observation.id,
    );
    expect(execute).toHaveBeenCalledTimes(2);
    expect(
      (await candidateRows())
        .filter((row) => row.status === 'current')
        .map((row) => row.candidate_revision),
    ).toEqual(['r2']);
  });

  it.each(['qualification', 'decision'] as const)(
    'preserves private %s budget/cancel error identity without serializing it',
    async (phase) => {
      const failure = { kind: 'original-resource-pause', privateBody: 'DO-NOT-PROJECT' },
        data = await candidateInput();
      if (phase === 'decision') execute.mockRejectedValue(failure);
      const classifier = service(
        phase === 'qualification'
          ? {
              qualifyCandidate: () => {
                throw failure;
              },
            }
          : {},
      );
      const [a, b] = await Promise.all([
        classifier.rateCandidate(data),
        classifier.rateCandidate(data),
      ]);
      for (const result of [a, b]) {
        expect(result.classification).toMatchObject({
          complete: false,
          observation: { status: 'error' },
        });
        expect(result.classification.privateFailure?.cause).toBe(failure);
        expect(result.classification.privateFailure?.phase).toBe(phase);
        expect(JSON.stringify(result)).not.toContain('DO-NOT-PROJECT');
      }
      expect(JSON.stringify(await candidateRows())).not.toContain('DO-NOT-PROJECT');
      expect(execute).toHaveBeenCalledTimes(phase === 'decision' ? 1 : 0);
    },
  );

  it('stops before dispatch or rejects a late result when the original operation is cancelled', async () => {
    const data = await candidateInput(),
      controller = new AbortController();
    data.operation.signal = controller.signal;
    controller.abort();
    expect(await service().rateCandidate(data)).toMatchObject({
      classification: { complete: false, observation: { status: 'stale' } },
    });
    expect(execute).not.toHaveBeenCalled();
    const next = new AbortController();
    data.operation.signal = next.signal;
    execute.mockImplementation(async (request) => {
      next.abort();
      return requestResult(request);
    });
    expect(await service().rateCandidate(data)).toMatchObject({
      classification: { complete: false, observation: { status: 'stale' } },
    });
    expect((await candidateRows()).some((row) => row.status === 'current')).toBe(false);
  });

  it('does not silently recharge after persisted private observation identity is corrupted', async () => {
    const data = await candidateInput(),
      classifier = service();
    await classifier.rateCandidate(data);
    await adapter.transactionSyncQueued((tx) =>
      tx.runSync(
        'UPDATE closure_pi_candidate_content_ratings SET candidate_revision=?',
        'forged-revision',
      ),
    );
    await expect(classifier.rateCandidate(data)).rejects.toThrow(
      'candidate-content-rating-cache-row-inconsistent',
    );
    expect(execute).toHaveBeenCalledOnce();
  });
});
