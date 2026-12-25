import { createHash, randomUUID } from 'node:crypto';
import {
  contentRatingCoverageSchema,
  contentRatingObservationSchema,
  contentRatingSourceSchema,
  modelRefSchema,
  decisionBackendSchema,
  parseDecisionResult,
  isCurrentContentRating,
  isReusableSourceContentRating,
  requestedContentRatingSchema,
  CONTENT_RATING_RUBRIC_VERSION,
  type ContentRatingCoverage,
  type ContentRatingLevels,
  type ContentRatingObservation,
  type DecisionInput,
  type Json,
} from '@closure/shared-contracts';
import { canonicalJsonHash, canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import {
  nativeContentRatingQuestions,
  NATIVE_CONTENT_RATING_RECIPE,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingRubric';
import type {
  NativeContentRatingBinding,
  NativeContentRatingCandidateInput,
  NativeContentRatingCandidateResult,
  NativeContentRatingCollectionResult,
  NativeContentRatingContent,
  NativeContentRatingInput,
  NativeContentRatingOptions,
  NativeContentRatingResult,
  NativeContentRatingCandidateClassification,
  NativeContentRatingCandidateObservation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingTypes';
import { nativeContentRatingCandidateObservationSchema } from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingTypes';
export type * from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingTypes';

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const sex = ['S0', 'S1', 'S2', 'S3', 'S4'] as const;
const violence = ['V0', 'V1', 'V2', 'V3'] as const;
const canonical = (value: unknown) => canonicalJsonString(value as Json);
const hash = (value: unknown) => canonicalJsonHash(value as Json);
function nonempty(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('content-rating-binding-invalid');
  return value;
}

/** UTF-16 offsets match native text source ranges; never split a surrogate pair. */
function boundary(text: string, index: number): number {
  if (
    index > 0 &&
    index < text.length &&
    /[\uD800-\uDBFF]/.test(text[index - 1]!) &&
    /[\uDC00-\uDFFF]/.test(text[index]!)
  )
    return index - 1;
  return index;
}
export function nativeContentRatingTextChunks(
  text: string,
  chunkCharacters: number,
  contextCharacters: number,
): { start: number; end: number; text: string }[] {
  if (
    !Number.isSafeInteger(chunkCharacters) ||
    chunkCharacters < 2 ||
    !Number.isSafeInteger(contextCharacters) ||
    contextCharacters < 0 ||
    contextCharacters * 2 >= chunkCharacters
  )
    throw new Error('content-rating-chunk-capacity-invalid');
  const coreCharacters = chunkCharacters - contextCharacters * 2;
  if (coreCharacters < 2) throw new Error('content-rating-chunk-capacity-invalid');
  const chunks: { start: number; end: number; text: string }[] = [];
  for (let coreStart = 0; coreStart < text.length; ) {
    const coreEnd = boundary(text, Math.min(text.length, coreStart + coreCharacters));
    const start = boundary(text, Math.max(0, coreStart - contextCharacters));
    const end = boundary(
      text,
      Math.min(text.length, coreEnd + contextCharacters, start + chunkCharacters),
    );
    chunks.push({ start, end, text: text.slice(start, end) });
    coreStart = coreEnd;
  }
  return chunks;
}
interface SnapshotBase {
  input: Omit<NativeContentRatingInput, 'binding'> & {
    binding: Omit<NativeContentRatingBinding, 'source'>;
  };
  payloadSha256: string;
}
type SourceSnapshot = SnapshotBase & {
  kind: 'source';
  source: NativeContentRatingBinding['source'];
  bindingJson: string;
  cacheKey: string;
};
type CandidateSnapshot = SnapshotBase & {
  kind: 'candidate';
  candidate: NativeContentRatingCandidateInput['candidate'];
  target: NativeContentRatingCandidateObservation['target'];
  bindingJson: string;
  cacheKey: string;
};
type Snapshot = SourceSnapshot | CandidateSnapshot;
type Observation = ContentRatingObservation | NativeContentRatingCandidateObservation;
interface Classification extends Omit<NativeContentRatingResult, 'observation'> {
  observation: Observation;
}

export function createNativeContentRatingService(options: NativeContentRatingOptions) {
  const contextCharacters = options.contextCharacters ?? 0;
  // Validate the actual window recipe once, without fabricating a model context capacity.
  nativeContentRatingTextChunks('', options.chunkCharacters, contextCharacters);
  const now = options.now ?? Date.now;
  const inflight = new WeakMap<AbortSignal, Map<string, Promise<Classification>>>();
  function privateResult<T extends Classification>(
    result: T,
    failure?: NativeContentRatingResult['privateFailure'],
  ): T {
    // Native needs the original resource/cancel error identity; generic JSON/log projection must not copy provider bodies.
    if (failure)
      Object.defineProperty(result, 'privateFailure', { value: failure, enumerable: false });
    return result;
  }

  function snapshotBase(
    input: NativeContentRatingInput | NativeContentRatingCandidateInput,
  ): SnapshotBase {
    const operation = { ...input.operation };
    nonempty(operation.operationId);
    nonempty(operation.budgetRef);
    if (!Number.isSafeInteger(operation.cancelGeneration) || operation.cancelGeneration < 0)
      throw new Error('content-rating-cancel-generation-invalid');
    const binding: Omit<NativeContentRatingBinding, 'source'> = {
      coverage: contentRatingCoverageSchema.parse(input.binding.coverage),
      model: modelRefSchema.parse(input.binding.model),
      backend: decisionBackendSchema.parse(input.binding.backend),
      rubricVersion: nonempty(input.binding.rubricVersion),
      adapterVersion: nonempty(input.binding.adapterVersion),
      accessScopeKey: nonempty(input.binding.accessScopeKey),
      contextPolicy: input.binding.contextPolicy ?? 'whole-source',
      qualificationKey: nonempty(input.binding.qualificationKey),
      ...(input.binding.modelRevision !== undefined
        ? { modelRevision: nonempty(input.binding.modelRevision) }
        : {}),
    };
    if (!['whole-source', 'qualified-chunks'].includes(binding.contextPolicy!))
      throw new Error('content-rating-context-policy-invalid');
    let content: NativeContentRatingContent;
    if (input.content.kind === 'text') {
      if (typeof input.content.text !== 'string') throw new Error('content-rating-text-invalid');
      content = { kind: 'text', text: input.content.text };
    } else if (input.content.kind === 'image') {
      if (!(input.content.bytes instanceof Uint8Array))
        throw new Error('content-rating-image-bytes-required');
      content = { kind: 'image', bytes: Buffer.from(input.content.bytes) };
    } else {
      if (
        !['audio', 'video'].includes(input.content.modality) ||
        !/^[a-f0-9]{64}$/i.test(input.content.contentSha256)
      )
        throw new Error('content-rating-unsupported-source-invalid');
      content = { ...input.content };
    }
    const payloadSha256 =
      content.kind === 'text'
        ? sha256(content.text)
        : content.kind === 'image'
          ? sha256(content.bytes)
          : content.contentSha256;
    return { input: { operation, binding, content }, payloadSha256 };
  }
  function snapshot(input: NativeContentRatingInput): SourceSnapshot {
    const base = snapshotBase(input),
      source = contentRatingSourceSchema.parse(input.binding.source);
    const bindingJson = canonical({
      binding: { ...base.input.binding, source },
      payloadSha256: base.payloadSha256,
      contentKind: base.input.content.kind,
      recipe: NATIVE_CONTENT_RATING_RECIPE,
      chunkCharacters: options.chunkCharacters,
      contextCharacters,
    });
    return { ...base, kind: 'source', source, bindingJson, cacheKey: sha256(bindingJson) };
  }
  function candidateSnapshot(input: NativeContentRatingCandidateInput): CandidateSnapshot {
    if (Object.hasOwn(input.binding, 'source'))
      throw new Error('content-rating-candidate-source-not-allowed');
    const base = snapshotBase(input),
      candidate = Object.freeze({ ...input.candidate });
    nonempty(candidate.id);
    nonempty(candidate.revision);
    if (candidate.payloadSha256 !== base.payloadSha256)
      throw new Error('content-rating-candidate-payload-mismatch');
    const { operationId, budgetRef, cancelGeneration } = base.input.operation;
    const target: CandidateSnapshot['target'] = {
      kind: 'native-candidate',
      operationId,
      candidateId: candidate.id,
      candidateRevision: candidate.revision,
      payloadSha256: base.payloadSha256,
    };
    const bindingJson = canonical({
      binding: base.input.binding,
      target,
      budgetRef,
      cancelGeneration,
      contentKind: base.input.content.kind,
      recipe: 'closure-native-candidate-content-observation-v1',
      chunkCharacters: options.chunkCharacters,
      contextCharacters,
    });
    return {
      ...base,
      kind: 'candidate',
      candidate,
      target,
      bindingJson,
      cacheKey: sha256(bindingJson),
    };
  }

  function observation(
    state: Snapshot,
    coverage: ContentRatingCoverage,
    status: 'unknown' | 'stale' | 'error',
    reason: string,
  ): Observation;
  function observation(
    state: Snapshot,
    coverage: ContentRatingCoverage,
    status: 'current',
    levels: ContentRatingLevels,
    evidence: { start: number; end: number; descriptor: string }[],
  ): Observation;
  function observation(
    state: Snapshot,
    coverage: ContentRatingCoverage,
    status: ContentRatingObservation['status'],
    value: string | ContentRatingLevels,
    evidence: { start: number; end: number; descriptor: string }[] = [],
  ): Observation {
    const binding = state.input.binding;
    const facts = {
      id: randomUUID(),
      coverage,
      model: binding.model,
      backend: binding.backend,
      modelRevision: binding.modelRevision,
      rubricVersion: binding.rubricVersion,
      adapterVersion: binding.adapterVersion,
      origin: 'automatic',
      observedAt: new Date(now()).toISOString(),
      ...(status === 'current'
        ? { status, levels: value, descriptors: [], evidence }
        : { status, reason: value }),
    };
    return state.kind === 'source'
      ? contentRatingObservationSchema.parse({ ...facts, source: state.source })
      : nativeContentRatingCandidateObservationSchema.parse({ ...facts, target: state.target });
  }
  async function finish(
    state: Snapshot,
    value: Observation,
    ids: string[],
    privateFailure?: NativeContentRatingResult['privateFailure'],
  ): Promise<Classification> {
    const record = {
      cacheKey: state.cacheKey,
      bindingJson: state.bindingJson,
      operationId: state.input.operation.operationId,
      budgetRef: state.input.operation.budgetRef,
      cancelGeneration: state.input.operation.cancelGeneration,
      createdAtMs: now(),
    };
    if ('target' in value) await options.store.appendCandidate({ ...record, observation: value });
    else await options.store.append({ ...record, observation: value });
    return privateResult(
      {
        observation: value,
        complete: value.status === 'current' && value.coverage.complete,
        cache: 'miss',
        decisionRequestIds: ids,
      },
      privateFailure,
    );
  }
  function qualification(state: Snapshot) {
    const input = {
      operation: state.input.operation,
      binding: state.input.binding,
      payloadSha256: state.payloadSha256,
      chunkCharacters: options.chunkCharacters,
      contextCharacters,
    };
    if (state.kind === 'source')
      return options.qualify({ ...input, binding: { ...input.binding, source: state.source } });
    if (!options.qualifyCandidate)
      throw new Error('content-rating-candidate-qualification-required');
    return options.qualifyCandidate({ ...input, candidate: state.candidate });
  }
  async function live(state: Snapshot): Promise<boolean> {
    return (
      !state.input.operation.signal.aborted &&
      (await qualification(state)) &&
      !state.input.operation.signal.aborted
    );
  }
  function gap(coverage: ContentRatingCoverage, reason: string): ContentRatingCoverage {
    return { ...coverage, complete: false, gaps: [...new Set([...coverage.gaps, reason])] };
  }

  async function classify(state: Snapshot): Promise<Classification> {
    const { binding, content, operation } = state.input;
    const ids: string[] = [];
    const notCurrent =
      state.kind === 'source'
        ? 'source-or-operation-not-current'
        : 'candidate-or-operation-not-current';
    const qualificationFailed =
      state.kind === 'source' ? 'source-qualification-failed' : 'candidate-qualification-failed';
    let coverage = binding.coverage;
    const classifiedRanges: { start: number; end: number }[] = [];
    function incomplete(reason: string): ContentRatingCoverage {
      return { ...gap(coverage, reason), ranges: classifiedRanges.map((range) => ({ ...range })) };
    }
    function scanned(start: number, end: number): void {
      const previous = classifiedRanges.at(-1);
      if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
      else classifiedRanges.push({ start, end });
    }
    try {
      if (!(await live(state)))
        return finish(state, observation(state, incomplete(notCurrent), 'stale', notCurrent), ids);
    } catch (cause) {
      return finish(
        state,
        observation(state, incomplete(qualificationFailed), 'error', qualificationFailed),
        ids,
        { phase: 'qualification', cause },
      );
    }
    if (binding.rubricVersion !== CONTENT_RATING_RUBRIC_VERSION)
      return finish(
        state,
        observation(state, incomplete('unsupported-rubric'), 'unknown', 'unsupported-rubric'),
        ids,
      );
    const cached =
      state.kind === 'source'
        ? await options.store.read(state.cacheKey)
        : await options.store.readCandidate(state.cacheKey);
    const cacheCurrent =
      cached &&
      (state.kind === 'source'
        ? 'source' in cached.observation &&
          isCurrentContentRating(cached.observation, { ...binding, source: state.source })
        : 'target' in cached.observation &&
          cached.observation.status === 'current' &&
          canonical(cached.observation.target) === canonical(state.target) &&
          canonical(cached.observation.coverage) === canonical(binding.coverage) &&
          cached.operationId === operation.operationId &&
          cached.budgetRef === operation.budgetRef &&
          cached.cancelGeneration === operation.cancelGeneration &&
          cached.observation.rubricVersion === binding.rubricVersion &&
          cached.observation.adapterVersion === binding.adapterVersion &&
          cached.observation.backend === binding.backend &&
          cached.observation.modelRevision === binding.modelRevision &&
          canonical(cached.observation.model) === canonical(binding.model));
    if (
      cached &&
      cached.bindingJson === state.bindingJson &&
      cached.observation.origin === 'automatic' &&
      cacheCurrent
    ) {
      try {
        if (await live(state))
          return {
            observation: cached.observation,
            complete: true,
            cache: 'hit',
            decisionRequestIds: [],
          };
      } catch (cause) {
        return finish(state, observation(state, coverage, 'error', qualificationFailed), ids, {
          phase: 'qualification',
          cause,
        });
      }
      return finish(state, observation(state, coverage, 'stale', notCurrent), ids);
    }
    if (
      state.kind === 'source' &&
      options.allowReusableSourceCache &&
      options.store.readReusableSource
    ) {
      const reusable = await options.store.readReusableSource({
        source: state.source,
        contentHash: state.payloadSha256,
        rubricVersion: binding.rubricVersion,
      });
      if (
        reusable &&
        'source' in reusable.observation &&
        reusable.observation.origin === 'automatic' &&
        isReusableSourceContentRating(reusable.observation, {
          source: state.source,
          contentHash: state.payloadSha256,
          rubricVersion: binding.rubricVersion,
        }) &&
        state.source.contentHash?.toLowerCase() === state.payloadSha256.toLowerCase()
      ) {
        try {
          if (await live(state))
            return {
              observation: reusable.observation,
              complete: true,
              cache: 'hit',
              decisionRequestIds: [],
            };
        } catch (cause) {
          return finish(state, observation(state, coverage, 'error', qualificationFailed), ids, {
            phase: 'qualification',
            cause,
          });
        }
        return finish(state, observation(state, coverage, 'stale', notCurrent), ids);
      }
    }
    if (content.kind === 'unsupported')
      return finish(
        state,
        observation(
          state,
          incomplete(`unsupported-${content.modality}-modality`),
          'unknown',
          'unsupported-source-modality',
        ),
        ids,
      );

    let windows: { start: number; end: number; input: DecisionInput[] }[] = [];
    if (content.kind === 'text') {
      const range = coverage.ranges[0];
      if (
        coverage.unit !== 'characters' ||
        coverage.ranges.length > 1 ||
        (range ? range.end - range.start : 0) !== content.text.length ||
        !coverage.modalities.includes('text')
      ) {
        return finish(
          state,
          observation(
            state,
            incomplete('text-projection-coverage-mismatch'),
            'unknown',
            'text-projection-coverage-mismatch',
          ),
          ids,
        );
      }
      if (coverage.modalities.some((modality) => modality !== 'text'))
        coverage = gap(coverage, 'non-text-modalities-not-observed');
      windows = nativeContentRatingTextChunks(
        content.text,
        options.chunkCharacters,
        contextCharacters,
      ).map((chunk) => ({
        start: (range?.start ?? 0) + chunk.start,
        end: (range?.start ?? 0) + chunk.end,
        input: [{ type: 'text', text: chunk.text }],
      }));
      if (windows.length > 1 && binding.contextPolicy !== 'qualified-chunks')
        coverage = gap(coverage, 'cross-chunk-context-not-qualified');
    } else {
      const range = coverage.ranges[0];
      if (
        !coverage.modalities.includes('image') ||
        !['records', 'pages', 'frames'].includes(coverage.unit) ||
        coverage.ranges.length !== 1 ||
        !range ||
        range.end - range.start !== 1
      ) {
        return finish(
          state,
          observation(
            state,
            incomplete('image-projection-coverage-mismatch'),
            'unknown',
            'image-projection-coverage-mismatch',
          ),
          ids,
        );
      }
      if (coverage.modalities.some((modality) => modality !== 'image'))
        coverage = gap(coverage, 'non-image-modalities-not-observed');
      const bytes = Buffer.from(content.bytes);
      try {
        const { sniffImageFormat, prepareOriginalVisionImage } = await import(
          '@closure/media-research/research/visionAnalysis'
        );
        const format = sniffImageFormat(bytes);
        const prepared =
          format && prepareOriginalVisionImage(bytes.toString('base64'), `image/${format}`);
        if (!prepared || !prepared.ok || !prepared.buffer.equals(bytes))
          return finish(
            state,
            observation(
              state,
              incomplete('original-image-bytes-unavailable'),
              'unknown',
              'original-image-bytes-unavailable',
            ),
            ids,
          );
        windows = [
          {
            start: range.start,
            end: range.end,
            input: [
              {
                type: 'image',
                image: { b64Json: bytes.toString('base64'), mimeType: prepared.mimeType },
              },
            ],
          },
        ];
      } catch (cause) {
        return finish(
          state,
          observation(
            state,
            incomplete('image-preparation-failed'),
            'error',
            'image-preparation-failed',
          ),
          ids,
          { phase: 'preparation', cause },
        );
      }
    }

    const levels: ContentRatingLevels = { sex: 'S0', violence: 'V0' };
    const evidence: { start: number; end: number; descriptor: string }[] = [];
    try {
      // Empty, genuinely qualified text is mechanically empty; no model counter or charge is fabricated.
      for (const window of windows) {
        try {
          if (!(await live(state)))
            return finish(
              state,
              observation(state, incomplete(notCurrent), 'stale', notCurrent),
              ids,
            );
        } catch (cause) {
          return finish(
            state,
            observation(state, incomplete(qualificationFailed), 'error', qualificationFailed),
            ids,
            { phase: 'qualification', cause },
          );
        }
        const request = {
          requestId: randomUUID(),
          backend: binding.backend,
          model: binding.model,
          modelRevision: binding.modelRevision,
          rubricVersion: binding.rubricVersion,
          adapterVersion: binding.adapterVersion,
          purpose: 'content-rating' as const,
          input: window.input,
          questions: nativeContentRatingQuestions(binding.rubricVersion),
        };
        ids.push(request.requestId);
        const result = parseDecisionResult(
          await options.executeDecision(request, operation),
          request,
        );
        for (const answer of result.answers) {
          if (answer.type !== 'choice') throw new Error('content-rating-answer-type');
          if (answer.id === 'sex') {
            const selected = sex.indexOf(answer.value as ContentRatingLevels['sex']);
            if (selected > sex.indexOf(levels.sex)) levels.sex = sex[selected]!;
            if (selected > 0)
              evidence.push({
                start: window.start,
                end: window.end,
                descriptor: `sex:${answer.value}`,
              });
          } else if (answer.id === 'violence') {
            const selected = violence.indexOf(answer.value as ContentRatingLevels['violence']);
            if (selected > violence.indexOf(levels.violence)) levels.violence = violence[selected]!;
            if (selected > 0)
              evidence.push({
                start: window.start,
                end: window.end,
                descriptor: `violence:${answer.value}`,
              });
          }
        }
        scanned(window.start, window.end);
      }
    } catch (cause) {
      const cancelled = operation.signal.aborted;
      return finish(
        state,
        observation(
          state,
          incomplete(cancelled ? 'operation-cancelled' : 'decision-classification-failed'),
          cancelled ? 'stale' : 'error',
          cancelled ? 'operation-cancelled' : 'decision-classification-failed',
        ),
        ids,
        { phase: 'decision', cause },
      );
    }
    try {
      if (!(await live(state)))
        return finish(state, observation(state, incomplete(notCurrent), 'stale', notCurrent), ids);
    } catch (cause) {
      return finish(
        state,
        observation(state, incomplete(qualificationFailed), 'error', qualificationFailed),
        ids,
        { phase: 'qualification', cause },
      );
    }
    // A partial low sample cannot assign S0/V0 to the required source. Confirmed
    // positives remain lower-bound observations, with incomplete coverage explicit.
    if (!coverage.complete && levels.sex === 'S0' && levels.violence === 'V0') {
      return finish(
        state,
        observation(state, coverage, 'unknown', 'partial-coverage-cannot-prove-low-content'),
        ids,
      );
    }
    return finish(state, observation(state, coverage, 'current', levels, evidence), ids);
  }

  function rateSnapshot(state: Snapshot): Promise<Classification> {
    const { operation } = state.input;
    let active = inflight.get(operation.signal);
    if (!active) {
      active = new Map();
      inflight.set(operation.signal, active);
    }
    const key = canonical([
      operation.operationId,
      operation.budgetRef,
      operation.cancelGeneration,
      state.cacheKey,
    ]);
    const existing = active.get(key);
    if (existing)
      return existing.then((result) =>
        privateResult({ ...result, cache: 'shared-inflight' }, result.privateFailure),
      );
    const result = classify(state);
    active.set(key, result);
    const release = () => {
      if (active!.get(key) === result) active!.delete(key);
    };
    void result.then(release, release);
    return result;
  }
  function rate(input: NativeContentRatingInput): Promise<NativeContentRatingResult> {
    // The source snapshot selects the source parser/store throughout the common classifier.
    return rateSnapshot(snapshot(input)) as Promise<NativeContentRatingResult>;
  }

  async function rateCandidate(
    input: NativeContentRatingCandidateInput,
  ): Promise<NativeContentRatingCandidateResult> {
    const frozen = candidateSnapshot(input),
      candidate = frozen.candidate;
    const requested = input.requested && requestedContentRatingSchema.parse(input.requested);
    const classification = (await rateSnapshot(
      frozen,
    )) as NativeContentRatingCandidateClassification;
    const observed = classification.observation;
    function compare(
      axis: 'sex' | 'violence',
      maximum: string | undefined,
    ): 'within' | 'exceeds' | 'unknown' | undefined {
      if (maximum === undefined) return undefined;
      if (
        !requested ||
        requested.rubricVersion !== observed.rubricVersion ||
        observed.status !== 'current'
      )
        return 'unknown';
      const order: readonly string[] = axis === 'sex' ? sex : violence;
      if (order.indexOf(observed.levels[axis]) > order.indexOf(maximum)) return 'exceeds';
      return classification.complete ? 'within' : 'unknown';
    }
    return {
      candidate,
      classification,
      requestedAxes: {
        ...(requested?.maxSex !== undefined ? { sex: compare('sex', requested.maxSex) } : {}),
        ...(requested?.maxViolence !== undefined
          ? { violence: compare('violence', requested.maxViolence) }
          : {}),
        broaderConstraintUnverified: requested?.originalConstraint !== undefined,
      },
    };
  }

  async function rateCollection(input: {
    operation: NativeContentRatingInput['operation'];
    sources: Omit<NativeContentRatingInput, 'operation'>[];
  }): Promise<NativeContentRatingCollectionResult> {
    const frozen = input.sources.map((source) =>
      snapshot({ ...source, operation: input.operation }),
    );
    const members: NativeContentRatingResult[] = [];
    for (const source of frozen)
      members.push((await rateSnapshot(source)) as NativeContentRatingResult);
    // Recheck early members after later chapters have been scanned; a mixed-revision novel is never complete.
    for (let index = 0; index < members.length; index++) {
      const state = frozen[index]!;
      if (members[index]!.observation.status !== 'current') continue;
      let current: boolean;
      try {
        current = await live(state);
      } catch (cause) {
        members[index] = (await finish(
          state,
          observation(
            state,
            gap(members[index]!.observation.coverage, 'source-qualification-failed'),
            'error',
            'source-qualification-failed',
          ),
          members[index]!.decisionRequestIds,
          { phase: 'qualification', cause },
        )) as NativeContentRatingResult;
        continue;
      }
      if (!current)
        members[index] = (await finish(
          state,
          observation(
            state,
            gap(members[index]!.observation.coverage, 'source-set-changed'),
            'stale',
            'source-set-changed',
          ),
          members[index]!.decisionRequestIds,
        )) as NativeContentRatingResult;
    }
    const known = members.flatMap((member) =>
      member.observation.status === 'current' ? [member.observation.levels] : [],
    );
    const maximum = known.reduce<ContentRatingLevels>(
      (value, item) => ({
        sex: sex[Math.max(sex.indexOf(value.sex), sex.indexOf(item.sex))]!,
        violence:
          violence[Math.max(violence.indexOf(value.violence), violence.indexOf(item.violence))]!,
      }),
      { sex: 'S0', violence: 'V0' },
    );
    return {
      members,
      complete: members.length > 0 && members.every((member) => member.complete),
      ...(known.length ? { maxObservedLevels: maximum } : {}),
      sourceSetSha256: hash(frozen.map((state) => state.bindingJson)),
    };
  }
  return { rate, rateCandidate, rateCollection };
}
