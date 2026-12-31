import {
  worldEventWriteRequest,
  mergeWorldEvents,
  parseAxisExtraction,
  attachWorldPatchEvidence,
  worldGenerationAnnotationCandidates,
  worldAxisOutcomeEntryFor,
  type PerAxisEvents,
} from '@closure/desktop-agent';
import { createHash } from 'node:crypto';
import {
  publishWorldGenerationRequestSchema,
  worldPatchAxisSchema,
  stripChapterFrontmatter,
  sameSourceRevision,
  sameSourceIdentity,
  canonicalSourceRefJson,
  resolveChapterIdForEpisode,
  promiseRegistrySchema,
  sceneGraphSchema,
  isSceneInEpisode,
  worldPatchInputSchema,
  type PublishedSourceSpan,
  type SourceAnnotationCandidate,
  type SourceBoundAnnotation,
  type SourceRef,
  type PublishWorldGenerationRequest,
  type WorldGenerationAxisOutcomes,
} from '@closure/shared-contracts';
import { sourceBoundAnnotationsSchema } from '@closure/shared-contracts/server';
import {
  readNativeSourceUpdateInTx,
  sourceUpdateOperation,
  type NativeSourceUpdateArtifact,
} from './sourceUpdateActions';
import { readChapterSourceChecked } from '../../db/chapterChunkIndexer';
import { readNativeChapterProjectDocumentWithSha } from '../nativeChapterSourceReceipt';
import { observeSourceLive, resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { projectReadContextFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import {
  nativeSourceHash,
  currentNativeToolOccurrence,
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
} from './nativeOperationTool';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { listWorldSubjects, resolveWorldSubjectIdentity } from '../../db/worldStateRepository';
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
type CandidateTime = NonNullable<NonNullable<SourceAnnotationCandidate['promise']>['eventTime']>;
type AccountedOriginalDoc = { doc: Readonly<Record<string, unknown>>; sha256: string };
function annotationFrame(
  projectPath: string,
  chapterId: string,
  episodeId: string,
  refs: readonly SourceRef[],
  accountedOriginalDoc?: AccountedOriginalDoc,
) {
  const work = resolveProjectWorkIdentity(projectPath);
  if (!work.ok) throw new Error('source-annotation-work-unavailable');
  const sourceRefs = refs.filter(
    (ref) => ref.domain === 'chapter-file' && ref.sourceId === chapterId,
  );
  if (sourceRefs.length !== 1) throw new Error('source-annotation-source-ambiguous');
  const sourceRef = sourceRefs[0];
  const live = observeSourceLive(projectPath, sourceRef);
  if (
    !live.ok ||
    !sameSourceRevision(sourceRef, live.observation.ref) ||
    nativeSourceHash(sourceRef.work) !== nativeSourceHash(work.identity)
  )
    throw new Error('source-annotation-source-changed');
  const doc = accountedOriginalDoc ?? readNativeChapterProjectDocumentWithSha(projectPath);
  if (
    !refs.some(
      (ref) =>
        ref.domain === 'project-document' &&
        ref.sourceId === 'project.yaml' &&
        ref.contentHash === doc.sha256 &&
        ref.revision === String(record(doc.doc.meta).version ?? 0) &&
        nativeSourceHash(ref.work) === nativeSourceHash(work.identity),
    )
  )
    throw new Error('source-annotation-registration-source-changed');
  const facts = projectReadContextFacts(doc.doc);
  if (
    resolveChapterIdForEpisode(facts.episodeOutlines, facts.novelChapters, episodeId, undefined) !==
    chapterId
  )
    throw new Error('source-annotation-chapter-mismatch');
  let rawSha: string | undefined;
  const chapter = readChapterSourceChecked(projectPath, chapterId, (bytes) => {
    rawSha = sha(bytes);
  });
  if (chapter.kind !== 'text' || rawSha !== sourceRef.revision)
    throw new Error('source-annotation-source-changed');
  const body = stripChapterFrontmatter(chapter.text),
    offset = chapter.text.length - body.length;
  const registry = promiseRegistrySchema.parse(doc.doc.promise_registry ?? {});
  const cards = Array.isArray(doc.doc.asset_cards) ? doc.doc.asset_cards.filter(isPlainObject) : [];
  const characterIds = new Set(
    cards.filter((card) => card.type === 'character').map((card) => card.id),
  );
  const graph = sceneGraphSchema.safeParse(doc.doc.scene_graph);
  const calendars = graph.success ? (graph.data.narrativeTime?.calendars ?? []) : [];
  const domains = [
    ...calendars.map((calendar) => calendar.domain),
    ...(graph.success
      ? (graph.data.narrativeTime?.anchors.map((anchor) => anchor.domain) ?? [])
      : []),
  ];
  const allowedRefs = new Set(refs.map(canonicalSourceRefJson));
  const bindRefs = (values: readonly SourceRef[], evidence: PublishedSourceSpan) => {
    if (values.some((ref) => !allowedRefs.has(canonicalSourceRefJson(ref))))
      throw new Error('source-annotation-basis-outside-original');
    return [
      ...new Map(
        [evidence.sourceRef, ...values].map((ref) => [canonicalSourceRefJson(ref), ref]),
      ).values(),
    ];
  };
  const bind = (locator: SourceAnnotationCandidate['source']): PublishedSourceSpan => {
    if (
      body.slice(locator.bodyStart, locator.bodyEnd) !== locator.quote ||
      locator.bodyEnd > body.length
    )
      throw new Error('source-annotation-span-mismatch');
    return {
      kind: 'published-source-span',
      version: 1,
      sourceRef,
      episodeId,
      span: {
        coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
        bodyStart: locator.bodyStart,
        bodyEnd: locator.bodyEnd,
        fullStart: offset + locator.bodyStart,
        fullEnd: offset + locator.bodyEnd,
        spanSha256: sha(locator.quote),
      },
    };
  };
  const time = (value: CandidateTime | undefined) => {
    if (!value) return undefined;
    if (
      value.domain.workId !== work.identity.workId ||
      !domains.some((domain) => nativeSourceHash(domain) === nativeSourceHash(value.domain)) ||
      (value.calendar &&
        !calendars.some(
          (calendar) =>
            nativeSourceHash(calendar.domain) === nativeSourceHash(value.domain) &&
            value.calendar!.calendarId === calendar.calendarId &&
            value.calendar!.revision === calendar.revision,
        ))
    )
      throw new Error('source-annotation-time-domain-unregistered');
    if (
      value.original.precision === 'ordinal' &&
      value.value.kind !== 'unknown' &&
      (!graph.success ||
        !graph.data.narrativeTime?.anchors.some(
          (anchor) =>
            !anchor.calendar &&
            anchor.original.precision === 'ordinal' &&
            nativeSourceHash(anchor.domain) === nativeSourceHash(value.domain),
        ) ||
        value.calendar ||
        value.value.kind !== 'exact' ||
        value.value.quantum !== '1')
    )
      throw new Error('source-annotation-ordinal-is-not-actual-time');
    const source = bind(value.source);
    return { ...value, source, basisRefs: bindRefs(value.basisRefs, source) };
  };
  const promiseTarget = (
    promise: Pick<
      NonNullable<SourceAnnotationCandidate['promise']>,
      'promiseId' | 'sceneRef' | 'arrangementId'
    >,
  ) => {
    if (!registry.promises.some((row) => row.id === promise.promiseId))
      throw new Error('source-annotation-promise-unregistered');
    if (
      promise.sceneRef &&
      (!graph.success ||
        !graph.data.nodes.some(
          (row) => row.id === promise.sceneRef && isSceneInEpisode(row, episodeId),
        ))
    )
      throw new Error('source-annotation-scene-outside-episode');
    if (
      promise.arrangementId &&
      !registry.arrangements.some(
        (row) =>
          row.id === promise.arrangementId &&
          row.promiseId === promise.promiseId &&
          row.episodeId === episodeId &&
          (!row.sceneRef || row.sceneRef === promise.sceneRef),
      )
    )
      throw new Error('source-annotation-arrangement-mismatch');
  };
  return {
    promiseTarget,
    body,
    fullText: chapter.text,
    sourceRef,
    registry,
    characterIds,
    worldProjectId: work.identity.registryId,
    bind,
    bindRefs,
    time,
  };
}

/** Normalization only: assertions originate in exact original model output;
 * native publication accepts the normalized payload, never a plan or quote alone. */
export function bindSourceUpdateAnnotations(
  artifact: NativeSourceUpdateArtifact,
  chapterId: string,
  perAxis: PerAxisEvents,
  accountedOriginalDoc?: AccountedOriginalDoc,
): SourceBoundAnnotation[] | undefined {
  const selected = artifact.packet.selections.find((item) => item.chapterId === chapterId);
  if (!selected) throw new Error('source-annotation-selection-unavailable');
  const axes = worldPatchAxisSchema.options.filter(
    (axis) => perAxis[axis]?.sourceAnnotations !== undefined,
  );
  if (!axes.length) return undefined;
  const frame = annotationFrame(
    artifact.packet.projectPath,
    chapterId,
    selected.episodeId,
    selected.sourceRefs,
    accountedOriginalDoc,
  );
  if (sha(frame.fullText) !== selected.draftSha256)
    throw new Error('source-annotation-draft-changed');
  const writes = mergeWorldEvents(perAxis, selected.episodeId);
  return bindWorldAnnotationRows(
    frame,
    worldGenerationAnnotationCandidates(perAxis, selected.episodeId),
    writes.map(worldEventWriteRequest),
    artifact.annotationIdentities?.subjects,
  );
}

function bindWorldAnnotationRows(
  frame: ReturnType<typeof annotationFrame>,
  candidates: NonNullable<PublishWorldGenerationRequest['sourceAnnotationCandidates']>,
  writes: PublishWorldGenerationRequest['writes'],
  capturedSubjects?: readonly { readonly id: string }[],
): SourceBoundAnnotation[] {
  const identity = resolveWorldSubjectIdentity(
    frame.worldProjectId,
    writes.flatMap((write) => write.subjects),
    writes.flatMap((write) => write.patches),
  );
  const remaps = new Map(identity.remaps.map((row) => [row.from, row.to]));
  const subjectIds = new Set([
    ...(capturedSubjects ?? listWorldSubjects(frame.worldProjectId)).map((s) => s.id),
    ...identity.subjects.map((s) => s.id),
  ]);
  const subjectId = (id: string) => {
    const resolved = remaps.get(id) ?? id;
    if (!subjectIds.has(resolved)) throw new Error('source-annotation-subject-unregistered');
    return resolved;
  };
  return sourceBoundAnnotationsSchema.parse(
    candidates.map(({ sliceId, annotation: candidate }) => {
      const source = frame.bind(candidate.source);
      if (candidate.promise) frame.promiseTarget(candidate.promise);
      if (candidate.cognition && !frame.characterIds.has(candidate.cognition.characterSubjectId))
        throw new Error('source-annotation-character-unregistered');
      const action = (value: NonNullable<SourceAnnotationCandidate['cognition']>['acquisition']) =>
        value
          ? {
              source: frame.bind(value.source),
              ...(value.time ? { time: frame.time(value.time) } : {}),
            }
          : undefined;
      const target = (index: number) => {
        const patch = writes.find((write) => write.slice.id === sliceId)?.patches[index];
        if (!patch) throw new Error('source-annotation-patch-member-unavailable');
        return {
          sliceId,
          patchIndex: index,
          inputSha256: nativeSourceHash(worldPatchInputSchema.parse(patch)),
        };
      };
      const wp = candidate.worldPatch;
      const patch = wp && {
        ...(({ patchIndex: _, time: __, ...fields }) => fields)(wp),
        target: target(wp.patchIndex),
        ...(wp.participants ? { participants: wp.participants.map(subjectId) } : {}),
        ...(wp.perspectiveSubjectId
          ? { perspectiveSubjectId: subjectId(wp.perspectiveSubjectId) }
          : {}),
        ...(wp.changeEventId ? { changeEventId: subjectId(wp.changeEventId) } : {}),
        ...(wp.time ? { time: frame.time(wp.time) } : {}),
      };
      const pr = candidate.promise;
      const promise = pr && {
        ...pr,
        semanticClaim: {
          ...pr.semanticClaim,
          basisRefs: frame.bindRefs(pr.semanticClaim.basisRefs, source),
        },
        ...(pr.eventTime ? { eventTime: frame.time(pr.eventTime) } : {}),
      };
      const cg = candidate.cognition;
      const cognition = cg && {
        ...cg,
        claim: { ...cg.claim, subjectId: subjectId(cg.claim.subjectId) },
        ...(cg.acquisition ? { acquisition: action(cg.acquisition) } : {}),
        ...(cg.disclosure ? { disclosure: action(cg.disclosure) } : {}),
      };
      const wpt = candidate.worldPatchTime;
      const worldPatchTime = wpt && { target: target(wpt.patchIndex), time: frame.time(wpt.time) };
      return {
        id: candidate.id.length <= 256 ? candidate.id : nativeSourceHash(candidate.id),
        source,
        ...(promise ? { promise } : {}),
        ...(cognition ? { cognition } : {}),
        ...(patch ? { worldPatch: patch } : {}),
        ...(worldPatchTime ? { worldPatchTime } : {}),
      };
    }),
  );
}

/** Ordinary native chapter publications use the same span/domain binder and the
 * exact tool occurrence. Candidate metadata alone cannot grant publication. */
export function bindNativeWorldAnnotationCandidates(
  projectPath: string,
  request: PublishWorldGenerationRequest,
  chapterId: string,
  sourceRefs: readonly SourceRef[],
): SourceBoundAnnotation[] | undefined {
  if (!request.sourceAnnotationCandidates?.length) return undefined;
  if (request.sourceAnnotations !== undefined) throw new Error('source-annotation-two-inputs');
  const occurrence = currentNativeToolOccurrence();
  if (
    !occurrence ||
    occurrence.toolId !== 'write_world_events' ||
    occurrence.paramsHash !== nativeSourceHash(request)
  )
    throw new Error('source-annotation-native-publication-required');
  const frame = annotationFrame(projectPath, chapterId, request.generation.episodeId, sourceRefs);
  return bindWorldAnnotationRows(frame, request.sourceAnnotationCandidates, request.writes);
}

/** Isolated writer fence, inside the existing source guard and project lock. */
export function assertSourceUpdateAnnotationPublication(
  projectPath: string,
  request: PublishWorldGenerationRequest,
): { sliceId: string; patchIndex: number; inputSha256: string }[] | undefined {
  if (request.sourceAnnotations === undefined) return;
  const occurrence = currentNativeToolOccurrence(),
    detail = record(request.generation.recipe?.detail);
  if (
    !occurrence ||
    occurrence.toolId !== 'write_world_events' ||
    occurrence.paramsHash !== nativeSourceHash(request) ||
    detail.purpose !== 'source-update' ||
    typeof detail.actionId !== 'string' ||
    nativeSourceHash(occurrence.operation) !==
      nativeSourceHash(sourceUpdateOperation(projectPath, detail.actionId))
  )
    throw new Error('source-annotation-native-publication-required');
  const chapterId = withNativeReadonlySnapshot(projectPath, (tx) => {
    const original = readNativeSourceUpdateInTx(tx, {
      operation: occurrence.operation,
      actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    });
    const row = tx.getSync<{ authority_json: string }>(
      'SELECT authority_json FROM closure_pi_occurrences WHERE occurrence_key=?',
      occurrence.occurrenceKey,
    );
    const producer = parseNativeToolProducer(
      record(record(JSON.parse(row?.authority_json ?? 'null')).revisions)[
        NATIVE_TOOL_PRODUCER_REVISION
      ],
    );
    const source = record(producer.sourceUpdateSource);
    const enhanced = record(source.enhanced);
    const invocationKey =
      source.enhanced === undefined
        ? `world:${source.chapterId}`
        : `world:${source.chapterId}:${enhanced.candidateSha256}`;
    if (
      source.packetHash !== original.packetHash ||
      typeof source.chapterId !== 'string' ||
      (source.enhanced !== undefined &&
        (enhanced.goalKey !== `world:${source.chapterId}` ||
          typeof enhanced.candidateSha256 !== 'string')) ||
      producer.invocationKey !== invocationKey ||
      producer.role !== 'source-update-world-generation' ||
      producer.paramsHash !== occurrence.paramsHash ||
      nativeSourceHash(producer.params) !== nativeSourceHash(request)
    )
      throw new Error('source-annotation-native-invocation-mismatch');
    return source.chapterId;
  });
  const frame = annotationFrame(
    projectPath,
    chapterId,
    request.generation.episodeId,
    request.generation.basis?.sourceRefs ?? [],
  );
  // Only this live native publication fence may qualify a world target. Its
  // existing source guard binds the before-world and adjacent own receipts.
  const subjectIds = new Set(
    [
      ...listWorldSubjects(frame.worldProjectId),
      ...resolveWorldSubjectIdentity(
        frame.worldProjectId,
        request.writes.flatMap((w) => w.subjects),
        request.writes.flatMap((w) => w.patches),
      ).subjects,
    ].map((s) => s.id),
  );
  const patchPositions = new Map<
    string,
    { sliceId: string; patchIndex: number; inputSha256: string }
  >();
  for (const row of request.sourceAnnotations) {
    const check = (source: PublishedSourceSpan) => {
      if (
        !sameSourceIdentity(source.sourceRef, frame.sourceRef) ||
        !sameSourceRevision(source.sourceRef, frame.sourceRef) ||
        source.episodeId !== request.generation.episodeId
      )
        throw new Error('source-annotation-publication-source-mismatch');
      const span = source.span,
        quote = frame.body.slice(span.bodyStart, span.bodyEnd);
      if (
        !quote ||
        nativeSourceHash(
          frame.bind({ quote, bodyStart: span.bodyStart, bodyEnd: span.bodyEnd }),
        ) !== nativeSourceHash(source)
      )
        throw new Error('source-annotation-publication-span-mismatch');
    };
    const checkTime = (
      time: NonNullable<NonNullable<SourceBoundAnnotation['promise']>['eventTime']> | undefined,
    ) => {
      if (!time) return;
      check(time.source);
      frame.time({
        ...time,
        source: {
          quote: frame.body.slice(time.source.span.bodyStart, time.source.span.bodyEnd),
          bodyStart: time.source.span.bodyStart,
          bodyEnd: time.source.span.bodyEnd,
        },
      });
    };
    check(row.source);
    if (row.promise) {
      frame.promiseTarget(row.promise);
      frame.bindRefs(row.promise.semanticClaim.basisRefs, row.source);
      checkTime(row.promise.eventTime);
    }
    if (row.cognition) {
      if (
        !frame.characterIds.has(row.cognition.characterSubjectId) ||
        !subjectIds.has(row.cognition.claim.subjectId)
      )
        throw new Error('source-annotation-character-or-claim-unregistered');
      for (const action of [row.cognition.acquisition, row.cognition.disclosure])
        if (action) {
          check(action.source);
          checkTime(action.time);
        }
    }
    const verifyPatchTarget = (
      target: { sliceId: string; patchIndex: number; inputSha256: string },
      time: Parameters<typeof checkTime>[0],
      checkAxis = false,
    ) => {
      const patch = request.writes.find((w) => w.slice.id === target.sliceId)?.patches[
        target.patchIndex
      ];
      if (
        !patch ||
        (checkAxis && !worldPatchAxisSchema.options.includes(patch.axis)) ||
        nativeSourceHash(worldPatchInputSchema.parse(patch)) !== target.inputSha256
      )
        throw new Error('source-annotation-patch-member-mismatch');
      checkTime(time);
      patchPositions.set(JSON.stringify([target.sliceId, target.patchIndex]), target);
    };
    if (row.worldPatch) {
      if (
        [
          ...(row.worldPatch.participants ?? []),
          ...(row.worldPatch.perspectiveSubjectId ? [row.worldPatch.perspectiveSubjectId] : []),
          ...(row.worldPatch.changeEventId ? [row.worldPatch.changeEventId] : []),
        ].some((id) => !subjectIds.has(id))
      )
        throw new Error('source-annotation-subject-unregistered');
      verifyPatchTarget(row.worldPatch.target, row.worldPatch.time);
    }
    if (row.worldPatchTime) {
      verifyPatchTarget(row.worldPatchTime.target, row.worldPatchTime.time, true);
    }
  }
  return [...patchPositions.values()];
}

export interface NativeSourceUpdateAnswer {
  stepId: string;
  entryId: string;
  raw: string;
}

function reconstructWorldGeneration(
  artifact: NativeSourceUpdateArtifact,
  selected: NativeSourceUpdateArtifact['packet']['selections'][number],
  chapterId: string,
  opts: {
    readRaw: (axis: (typeof worldPatchAxisSchema.options)[number]) => string;
    detail: Record<string, unknown>;
    doc?: AccountedOriginalDoc;
  },
): PublishWorldGenerationRequest {
  const frame = annotationFrame(
    artifact.packet.projectPath,
    chapterId,
    selected.episodeId,
    selected.sourceRefs,
    opts.doc,
  );
  const perAxis: PerAxisEvents = {};
  const axisOutcomes = {} as WorldGenerationAxisOutcomes;
  for (const axis of worldPatchAxisSchema.options) {
    const extraction = attachWorldPatchEvidence(
      parseAxisExtraction(opts.readRaw(axis), axis, frame.body),
      frame.body,
      axis,
    );
    perAxis[axis] = extraction;
    axisOutcomes[axis] = worldAxisOutcomeEntryFor(axis, { ...extraction, outcome: 'succeeded' });
  }
  const writes = mergeWorldEvents(perAxis, selected.episodeId).map(worldEventWriteRequest);
  const hasAnnotations = worldPatchAxisSchema.options.some(
    (axis) => perAxis[axis]?.sourceAnnotations !== undefined,
  );
  if (hasAnnotations && sha(frame.fullText) !== selected.draftSha256)
    throw new Error('source-annotation-draft-changed');
  return publishWorldGenerationRequestSchema.parse({
    generation: {
      episodeId: selected.episodeId,
      axisOutcomes,
      basis: { draftSha256: selected.draftSha256, sourceRefs: selected.sourceRefs },
      recipe: {
        taskType: 'extraction',
        detail: {
          purpose: 'source-update',
          actionId: artifact.packet.actionId,
          recipeSha256: artifact.packet.recipe.sha256,
          selectedModels: artifact.packet.models,
          ...opts.detail,
        },
      },
    },
    writes,
    ...(hasAnnotations
      ? {
          sourceAnnotations: bindWorldAnnotationRows(
            frame,
            worldGenerationAnnotationCandidates(perAxis, selected.episodeId),
            writes,
            artifact.annotationIdentities?.subjects,
          ),
        }
      : {}),
  });
}

/** Only callers that qualified the exact original native answer may use this
 * internal reconstruction. No renderer/model supplies a publication payload. */
export function reconstructNativeSourceUpdateWorld(
  artifact: NativeSourceUpdateArtifact,
  chapterId: string,
  answers: readonly NativeSourceUpdateAnswer[],
  doc?: AccountedOriginalDoc,
): PublishWorldGenerationRequest {
  const selected = artifact.packet.selections.find((item) => item.chapterId === chapterId);
  const steps = artifact.packet.steps.filter((item) => item.chapterId === chapterId);
  if (
    !selected ||
    !artifact.worldManifest ||
    steps.length !== 5 ||
    answers.length !== 5 ||
    new Set(answers.map((item) => item.stepId)).size !== 5
  )
    throw new Error('native-source-update-world-answers-incomplete');
  const readRaw = (axis: (typeof worldPatchAxisSchema.options)[number]) => {
    const step = steps.find((item) => item.axis === axis);
    const answer = step && answers.find((item) => item.stepId === step.id);
    if (
      !answer ||
      !/^[1-9][0-9]*$/.test(answer.entryId) ||
      Buffer.byteLength(answer.raw, 'utf8') > 4 * 1024 * 1024
    )
      throw new Error('native-source-update-world-answer-unqualified');
    return answer.raw;
  };
  const detail = {
    answerEntries: steps.map((step) => ({
      stepId: step.id,
      entryId: answers.find((item) => item.stepId === step.id)!.entryId,
    })),
  };
  return reconstructWorldGeneration(artifact, selected, chapterId, { readRaw, detail, doc });
}

/** Qualified, dispatching enhanced Data has its own durable provenance. */
export function reconstructNativeEnhancedSourceUpdateWorld(
  artifact: NativeSourceUpdateArtifact,
  chapterId: string,
  data: Readonly<Record<string, unknown>>,
  candidate: { goalKey: string; candidateSha256: string },
  doc?: AccountedOriginalDoc,
): PublishWorldGenerationRequest {
  const selected = artifact.packet.selections.find((item) => item.chapterId === chapterId);
  if (!selected || !artifact.worldManifest || Object.keys(data).length !== 5)
    throw new Error('native-source-update-world-candidate-incomplete');
  const readRaw = (axis: (typeof worldPatchAxisSchema.options)[number]) => {
    const raw = JSON.stringify(data[axis]);
    if (!raw || Buffer.byteLength(raw, 'utf8') > 4 * 1024 * 1024)
      throw new Error('native-source-update-world-candidate-incomplete');
    return raw;
  };
  return reconstructWorldGeneration(artifact, selected, chapterId, {
    readRaw,
    detail: { enhancedCandidate: candidate },
    doc,
  });
}
