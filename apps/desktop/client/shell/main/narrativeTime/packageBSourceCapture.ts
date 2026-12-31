import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  chapterReadEligibility,
  isAdultOnlyAssetCard,
  resolveChapterIdForEpisode,
  resolveSceneEpisodeIds,
  stripChapterFrontmatter,
  canonicalSourceRefJson,
  sameSourceIdentity,
  sameSourceRevision,
  sceneGraphSchema,
  episodeOutlinesSchema,
  promiseRegistrySchema,
  type EpisodeAccessorInput,
  type SourceBoundAnnotation,
  type PublishedSourceSpan,
  type DerivedQualification,
  type NativeReadContext,
  type PiNativeLiveToolOccurrence,
  type PromiseProjectionInput,
  type SourceQualification,
  type PiNativeChapterSourceMutationReceipt,
  type SceneGraph,
} from '@closure/shared-contracts';
import { groundedBeatReferenceSchema } from '@closure/shared-contracts';
import {
  collectAdultProjectEpisodeIds,
  latestPublishedWorldGeneration,
  listWorldSubjects,
} from '../db/worldStateRepository';
import { NarrativeReadScope } from '../db/narrativeReadQualification';
import { readChapterSourceChecked } from '../db/chapterChunkIndexer';
import {
  observeSourceLive,
  qualifySource,
  qualifyDerived,
  assertQualifiedSourceReadsCurrent,
  resolveProjectWorkIdentity,
} from '../fs/sourceObserver';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import { projectReadContextFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import type { sourceUpdateOperation as SourceUpdateOpFn } from '../runtime/piDurable/sourceUpdateActions';
import { sourceUpdateOperation } from '@closure/shell-core/core/nativeDialoguePorts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { PiNativeSourceUpdatePublication } from '../runtime/piDurable/dialogueHost';
import {
  GroundingSourceUnavailable,
  readAcceptedGroundingSource,
  type AcceptedGroundingSource,
} from './acceptedGroundingSource';
import { readQualifiedReadContextFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function collectAnchorIdsDeep(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectAnchorIdsDeep(item, out);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'anchorId' && typeof v === 'string' && v.trim()) out.add(v.trim());
    else if (v && typeof v === 'object') collectAnchorIdsDeep(v, out);
  }
}

function filterSceneGraphForCaptureTrack(
  graph: SceneGraph,
  adultEpisodeIds: ReadonlySet<string>,
  episodes?: readonly EpisodeAccessorInput[],
): { graph: SceneGraph; adultSceneIds: Set<string> } {
  const adultSceneIds = new Set<string>();
  const keptNodes = graph.nodes.filter((node) => {
    const epHits = [
      ...resolveSceneEpisodeIds(node, episodes),
      node.episodeId,
      ...(node.presentationSpans ?? []).map((s) => s.episodeId),
      ...(node.placement?.status === 'scheduled' ? node.placement.episodeIds : []),
    ];
    const restricted =
      epHits.some((e) => Boolean(e) && adultEpisodeIds.has(e!)) ||
      isRestrictedJsonRecord(node as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS);
    if (restricted) adultSceneIds.add(node.id);
    return !restricted;
  });
  const keptIds = new Set(keptNodes.map((n) => n.id));
  const keptEdges = graph.edges.filter(
    (e) =>
      keptIds.has(e.from) &&
      keptIds.has(e.to) &&
      !isRestrictedJsonRecord(e as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
  );
  let nextNt = graph.narrativeTime;
  if (nextNt) {
    const keptPlanIds = new Set(
      keptNodes.map((n) => n.timePlanRef?.planId).filter((id): id is string => Boolean(id)),
    );
    const isRest = (v: unknown) =>
      isRestrictedJsonRecord(v as Record<string, unknown>, ADULT_PRUNE_OPTS);
    const keptPlans = nextNt.plans.filter((p) => keptPlanIds.has(p.planId) && !isRest(p));
    const refAnchorIds = new Set<string>();
    for (const p of keptPlans) collectAnchorIdsDeep(p, refAnchorIds);
    const byId = new Map(nextNt.anchors.map((a) => [a.anchorId, a] as const));
    const q = [...refAnchorIds];
    while (q.length > 0) {
      const a = byId.get(q.pop()!);
      if (!a) continue;
      const nested = new Set<string>();
      collectAnchorIdsDeep(a, nested);
      for (const id of nested)
        if (!refAnchorIds.has(id)) {
          refAnchorIds.add(id);
          q.push(id);
        }
    }
    const keptAnchors = nextNt.anchors.filter((a) => refAnchorIds.has(a.anchorId) && !isRest(a));
    nextNt = { ...nextNt, plans: keptPlans, anchors: keptAnchors };
  }
  return {
    graph: pruneRestrictedJsonValue(
      {
        ...graph,
        nodes: keptNodes,
        edges: keptEdges,
        ...(nextNt ? { narrativeTime: nextNt } : {}),
      },
      ADULT_PRUNE_OPTS,
    ),
    adultSceneIds,
  };
}

type ParsedPromiseRegistry = ReturnType<typeof promiseRegistrySchema.parse>;

function filterPromiseRegistryForCaptureTrack(
  registry: ParsedPromiseRegistry,
  adultEpisodeIds: ReadonlySet<string>,
  adultSceneIds: ReadonlySet<string>,
): ParsedPromiseRegistry {
  const allWithTimeline = new Set([
    ...registry.beats.map((b) => b.promiseId),
    ...(registry.arrangements ?? []).map((a) => a.promiseId),
  ]);
  const beats = registry.beats
    .filter(
      (b) =>
        !(b.episodeId && adultEpisodeIds.has(b.episodeId)) &&
        !adultSceneIds.has(b.sceneRef) &&
        !isRestrictedJsonRecord(b as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
    )
    .map((b) => pruneRestrictedJsonValue(b, ADULT_PRUNE_OPTS));
  const arrangements = (registry.arrangements ?? [])
    .filter(
      (a) =>
        !adultEpisodeIds.has(a.episodeId) &&
        !(a.sceneRef && adultSceneIds.has(a.sceneRef)) &&
        !isRestrictedJsonRecord(a as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
    )
    .map((a) => pruneRestrictedJsonValue(a, ADULT_PRUNE_OPTS));
  const safeIds = new Set([...beats, ...arrangements].map((b) => b.promiseId));
  const promises = registry.promises
    .filter((p) => {
      if (isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS))
        return false;
      if (p.deadlineEpisodeId && adultEpisodeIds.has(p.deadlineEpisodeId)) return false;
      if (p.resolvedChapter && adultEpisodeIds.has(p.resolvedChapter)) return false;
      if (allWithTimeline.has(p.id) && !safeIds.has(p.id)) return false;
      return true;
    })
    .map((p) => pruneRestrictedJsonValue(p, ADULT_PRUNE_OPTS));
  return pruneRestrictedJsonValue(
    {
      ...registry,
      promises,
      beats,
      ...(registry.arrangements !== undefined ? { arrangements } : {}),
    },
    ADULT_PRUNE_OPTS,
  );
}

/** These locators name the actual executing read, not an ancestor's selected
 * context. They carry no permission, source qualification or semantic approval.
 * Main must pass the executing read's actual occurrence and abort signal. */
export interface PackageBSourceCaptureRequest {
  projectPath: string;
  sessionId: string;
  originalRequestId: string;
  toolOccurrence: PiNativeLiveToolOccurrence;
  episodeId: string;
  signal: AbortSignal;
  /** Internal Promise history request; every member is recaptured under the same native H/T/POV. */
  includePriorPromises?: boolean;
}
type ProjectionSources = Pick<
  PromiseProjectionInput,
  'captureId' | 'contextSha256' | 'scope' | 'registry' | 'structure'
>;
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Internal accepted publication identity, never a tool execution grant. */
export type PackageBPublicationBinding = Pick<
  PiNativeSourceUpdatePublication,
  'operation' | 'packetHash' | 'originalEntryId' | 'sourceAnnotations'
> &
  PiNativeSourceUpdatePublication['publication'];
export type PackageBPublicationAcceptance = Omit<PackageBPublicationBinding, 'sourceAnnotations'>;
interface CapturedAnnotationFact {
  captureId: string;
  contextSha256: string;
  factId: string;
  annotation: SourceBoundAnnotation;
  source: SourceQualification;
  publication: DerivedQualification;
  acceptance: PackageBPublicationAcceptance;
}
export interface PackageBCapturedCognitionFact extends CapturedAnnotationFact {
  characterCardId: string;
  characterSubjectId: string;
  claimId: string;
  claim: NonNullable<SourceBoundAnnotation['cognition']>['claim'];
  acquisition?: { source: PublishedSourceSpan; qualification: SourceQualification };
  disclosure?: { source: PublishedSourceSpan; qualification: SourceQualification };
}
export interface PackageBCapturedActualTimeFact extends CapturedAnnotationFact {
  target:
    | { kind: 'promise-occurrence'; occurrenceId: string }
    | {
        kind: 'cognition-acquisition' | 'cognition-disclosure';
        cognitionFactId: string;
        characterSubjectId: string;
        claimId: string;
      };
  assertion: NonNullable<NonNullable<SourceBoundAnnotation['promise']>['eventTime']>;
}
export interface PackageBAcceptedFactBundle {
  captureId: string;
  contextSha256: string;
  promises: (CapturedAnnotationFact & { occurrenceId: string })[];
  cognition: PackageBCapturedCognitionFact[];
  actualTime: PackageBCapturedActualTimeFact[];
}

/** Native-scoped identity avoids colliding with local author/extraction IDs. */
export const packageBPublicationFactId = (
  binding: PackageBPublicationAcceptance,
  local:
    | { kind: 'annotation' | 'occurrence'; id: string }
    | {
        kind: 'actual-time';
        annotationId: string;
        target: PackageBCapturedActualTimeFact['target'];
      },
) =>
  `native:${nativeSourceHash({
    operation: binding.operation,
    originalEntryId: binding.originalEntryId,
    occurrence: binding.receipt.occurrenceKey,
    paramsHash: binding.receipt.paramsHash,
    local,
  })}`;

/** Source-only Package B increment. Uses concrete native/FS readers, not injected
 * proof ports. Does not certify Promise selection, semantic acceptance or coverage. */
export async function capturePackageBSourceEvidence(request: PackageBSourceCaptureRequest) {
  const { signal } = request;
  signal.throwIfAborted();
  const input = structuredClone({
    projectPath: path.resolve(request.projectPath),
    sessionId: request.sessionId,
    originalRequestId: request.originalRequestId,
    toolOccurrence: request.toolOccurrence,
    episodeId: request.episodeId,
    includePriorPromises: request.includePriorPromises,
  });
  const { nativeDialoguePorts } = await import('../runtime/piDurable/dialogueHostRegistry');
  signal.throwIfAborted();
  const readContext = nativeDialoguePorts.readNativeReadContext;
  if (!readContext) throw new Error('capture-native-context-port-unavailable');
  const consumer = {
    sessionId: input.sessionId,
    originalRequestId: input.originalRequestId,
    toolOccurrence: input.toolOccurrence,
  };
  const contextInput = { projectPath: input.projectPath, ...consumer, source: 'ordinary' as const };
  const resolution = await readContext(contextInput);
  signal.throwIfAborted();
  if (resolution.status !== 'qualified')
    throw new Error(`capture-native-context-unavailable:${resolution.reason}`);
  const context: NativeReadContext = structuredClone(resolution.context);
  const contextHash = nativeSourceHash(context);
  const validateContext = async () => {
    signal.throwIfAborted();
    const current = await readContext({
      ...contextInput,
      expectedContextSha256: context.contextSha256,
    });
    signal.throwIfAborted();
    if (current.status !== 'qualified' || nativeSourceHash(current.context) !== contextHash)
      throw new Error('capture-native-context-changed');
  };
  if (path.resolve(context.projectPath) !== input.projectPath)
    throw new Error('capture-native-context-owner-mismatch');
  const identity = resolveProjectWorkIdentity(input.projectPath);
  if (!identity.ok || identity.identity.workId !== context.workId)
    throw new Error('capture-work-mismatch');
  const work = identity.identity;
  // The native resolver qualified the selected author's scope through this
  // consumer's ancestor chain; its context owner need not be the executing child.
  // Scope.open separately captures and checks the consumer's real live producer.
  const scope = await NarrativeReadScope.open(work.registryId, {
    projectDir: input.projectPath,
    sessionId: consumer.sessionId,
    params: {},
    abort: signal,
    nativeTurnReference: consumer,
    readContext: context,
    validateReadContext: validateContext,
  });
  const allowAdult =
    scope.effectiveRatingTrack.allowAdult &&
    !isShowcaseSandboxTarget({ projectDir: input.projectPath });
  const adultEpisodeIds = allowAdult
    ? new Set<string>()
    : collectAdultProjectEpisodeIds(input.projectPath);
  const snapshot = readNativeChapterProjectDocumentWithShaReadonly(input.projectPath);
  const adultCardIds = new Set<string>();
  if (!allowAdult) {
    const cardSchema = readCardSchemaOptionalSync(input.projectPath);
    for (const raw of Array.isArray(snapshot.doc.asset_cards) ? snapshot.doc.asset_cards : []) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (
        id &&
        (isAdultOnlyAssetCard(rec, cardSchema) || isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS))
      ) {
        adultCardIds.add(id);
      }
    }
  }
  const qualifications: SourceQualification[] = [];
  const sourceKeys = new Set<string>();
  const addQualification = (qualification: SourceQualification) => {
    const key = qualification.expected && canonicalSourceRefJson(qualification.expected);
    if (key && sourceKeys.has(key)) return;
    if (key) sourceKeys.add(key);
    qualifications.push(qualification);
  };
  const observe = async (domain: 'project-document' | 'chapter-file', sourceId: string) => {
    const live = observeSourceLive(input.projectPath, { work, domain, sourceId }, signal);
    if (!live.ok) throw new Error(`capture-source-unavailable:${domain}`);
    const qualification = await qualifySource({
      projectPath: input.projectPath,
      ref: live.observation.ref,
      signal,
    });
    signal.throwIfAborted();
    if (qualification.status !== 'current') throw new Error(`capture-source-not-current:${domain}`);
    addQualification(qualification);
    return { ref: live.observation.ref, qualification };
  };
  const documentSource = await observe('project-document', 'project.yaml');
  if (
    documentSource.ref.contentHash !== snapshot.sha256 ||
    documentSource.ref.revision !== String(record(snapshot.doc.meta).version ?? 0)
  )
    throw new Error('capture-project-document-changed');
  const facts = projectReadContextFacts(snapshot.doc);
  const ordinal = context.presentationOrder.orderedEpisodeIds.indexOf(input.episodeId);
  const h = ordinal < 0 ? { eligible: false } : chapterReadEligibility(context.h, ordinal);
  const chapterId = resolveChapterIdForEpisode(
    facts.episodeOutlines,
    facts.novelChapters,
    input.episodeId,
    undefined,
  );
  const captureId = randomUUID();
  const gaps = new Set<string>([
    'promise-selection-publication-unavailable',
    'accepted-semantic-role-unverified',
    'character-cognition-span-unverified',
    'actual-event-time-unverified',
  ]);
  const groundings: AcceptedGroundingSource[] = [];
  let annotationBody:
    | { body: string; offset: number; ref: PublishedSourceSpan['sourceRef'] }
    | undefined;
  let bodySource:
    | {
        ref: Awaited<ReturnType<typeof observe>>['ref'];
        qualification: SourceQualification;
        body: string;
        span: {
          coordinateSpace: 'chapter-body-bom-stripped-crlf-lf';
          bodyStart: number;
          bodyEnd: number;
          spanSha256: string;
        };
        textualDisclosure: 'included' | 'reference';
        acceptance: 'source-presence-only';
      }
    | undefined;
  let worldSource:
    | {
        generation: NonNullable<ReturnType<typeof latestPublishedWorldGeneration>>;
        qualification: Awaited<ReturnType<typeof qualifyDerived>>;
        originalAnswers?: Awaited<
          ReturnType<typeof nativeDialoguePorts.readNativeSourceUpdateAxisCompletions>
        >;
        originalPublicationReceipts?: PiNativeChapterSourceMutationReceipt[];
        acceptedPublication?: PackageBPublicationBinding;
        semanticVerification: 'unverified';
      }
    | undefined;
  // A native publication can prove an individual annotation while its whole
  // project/world dependency bytes remain undisclosable under this POV. Those
  // bytes are currentness proof only; aggregate read eligibility is separate.
  let annotationPublication:
    | { qualification: DerivedQualification; binding: PackageBPublicationBinding }
    | undefined;
  const finalAssertions: (() => void)[] = [];
  const livePublicationAssertions: (() => void)[] = [];
  const targetAdultBlocked =
    !allowAdult &&
    (adultEpisodeIds.has(input.episodeId) ||
      (chapterId !== undefined && adultEpisodeIds.has(chapterId)));
  if (context.pov.kind === 'character') gaps.add('character-disclosure-span-unverified');
  if (!h.eligible || !chapterId || targetAdultBlocked)
    gaps.add('chapter-outside-scope-or-unavailable');
  else {
    let rawSha: string | undefined;
    const source = readChapterSourceChecked(
      input.projectPath,
      chapterId,
      (bytes) => {
        rawSha = sha(bytes);
      },
      signal,
    );
    if (source.kind !== 'text') throw new Error('capture-chapter-unavailable');
    const qualified = await observe('chapter-file', chapterId);
    if (qualified.ref.revision !== rawSha) throw new Error('capture-chapter-changed');
    const body = stripChapterFrontmatter(source.text);
    annotationBody = { body, offset: source.text.length - body.length, ref: qualified.ref };
    if (context.pov.kind !== 'character')
      bodySource = {
        ...qualified,
        body,
        span: {
          coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
          bodyStart: 0,
          bodyEnd: body.length,
          spanSha256: sha(body),
        },
        textualDisclosure:
          context.pov.kind === 'reader' && !h.targetPreEdit ? 'included' : 'reference',
        acceptance: 'source-presence-only',
      };
    // Existing persisted claims are candidate locators only. Never copy their role,
    // note, conclusion, scene attribution or legacy ordinal into accepted facts.
    if (!h.targetPreEdit && context.pov.kind !== 'character') {
      const ledger = record(snapshot.doc.promise_registry);
      const candidates = [
        ...(Array.isArray(ledger.occurrences) ? ledger.occurrences : []),
        ...(Array.isArray(ledger.beats) ? ledger.beats : []),
      ];
      const seen = new Set<string>();
      let examined = 0;
      for (const candidate of candidates) {
        const row = record(candidate);
        if (row.episodeId !== input.episodeId) continue;
        if (++examined > 512) {
          gaps.add('grounding-work-limit');
          break;
        }
        const parsed = groundedBeatReferenceSchema.safeParse(row.groundingRef);
        if (!parsed.success) {
          gaps.add('grounding-proof-unavailable');
          continue;
        }
        if (
          !sameSourceIdentity(parsed.data.sourceRef, qualified.ref) ||
          !sameSourceRevision(parsed.data.sourceRef, qualified.ref) ||
          parsed.data.episodeId !== input.episodeId
        ) {
          gaps.add('grounding-source-outside-capture');
          continue;
        }
        const key = nativeSourceHash(parsed.data);
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const captured = readAcceptedGroundingSource(input.projectPath, parsed.data, signal);
          groundings.push(captured);
          finalAssertions.push(() => {
            if (
              nativeSourceHash(
                readAcceptedGroundingSource(input.projectPath, parsed.data, signal),
              ) !== nativeSourceHash(captured)
            )
              throw new Error('capture-original-grounding-changed');
          });
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof GroundingSourceUnavailable)) throw error;
          gaps.add('grounding-original-or-anchor-unavailable');
          // Mechanical source capture remains useful; failed original proof grants nothing.
        }
      }
    }
    const generation = latestPublishedWorldGeneration(work.registryId, input.episodeId);
    if (generation && !h.targetPreEdit) {
      const aggregateEligible = await scope.qualifyEpisode(input.episodeId);
      const live = observeSourceLive(
        input.projectPath,
        { work, domain: 'world-generation', sourceId: input.episodeId },
        signal,
      );
      if (live.ok) {
        const qualification = await qualifyDerived({
          projectPath: input.projectPath,
          product: live.observation.ref,
          signal,
        });
        signal.throwIfAborted();
        if (
          qualification.status === 'current' &&
          sameSourceRevision(qualification.product, live.observation.ref)
        ) {
          const inspectedWorld: NonNullable<typeof worldSource> = {
            generation,
            qualification,
            semanticVerification: 'unverified',
          };
          if (aggregateEligible) worldSource = inspectedWorld;
          else gaps.add('aggregate-world-disclosure-unverified');
          gaps.add('world-publication-membership-unverified');
          finalAssertions.push(() => {
            const current = observeSourceLive(input.projectPath, live.observation.ref, signal);
            if (
              !current.ok ||
              !sameSourceRevision(current.observation.ref, live.observation.ref) ||
              nativeSourceHash(latestPublishedWorldGeneration(work.registryId, input.episodeId)) !==
                nativeSourceHash(generation)
            )
              throw new Error('capture-world-generation-changed');
          });
          for (const dependency of qualification.dependencies) {
            if (dependency.qualification.status === 'current')
              addQualification(dependency.qualification);
          }
          const detail = record(generation.recipe?.detail);
          if (detail.purpose === 'source-update' && typeof detail.actionId === 'string') {
            const readPublication = nativeDialoguePorts.readNativeSourceUpdatePublication;
            if (readPublication) {
              let assertPublication: (() => void) | undefined;
              let assertPublicationSources: (() => void) | undefined;
              // The selector discovers A from this CURRENT read B and the exact
              // selected generation. A's historical identity is output proof,
              // never a caller locator or a renewed execution permission.
              const accepted = await readPublication(
                {
                  operation: {
                    projectPath: input.projectPath,
                    sessionId: input.sessionId,
                    originalRequestId: input.originalRequestId,
                  },
                  toolOccurrence: input.toolOccurrence,
                  expectedContextSha256: context.contextSha256,
                  expectedGeneration: {
                    episodeId: input.episodeId,
                    generation: generation.generation,
                  },
                },
                (assertLive, assertSourcesCurrent) => {
                  assertPublication = assertLive;
                  assertPublicationSources = assertSourcesCurrent;
                },
              );
              await validateContext();
              if (
                !assertPublication ||
                !assertPublicationSources ||
                accepted.chapterId !== chapterId ||
                accepted.episodeId !== input.episodeId ||
                accepted.generation !== generation.generation ||
                !sameSourceIdentity(accepted.product, live.observation.ref) ||
                !sameSourceRevision(accepted.product, live.observation.ref) ||
                accepted.qualification.status !== 'current'
              )
                throw new Error('capture-world-publication-selection-changed');
              assertPublication();
              const binding: PackageBPublicationBinding = {
                operation: accepted.operation,
                packetHash: accepted.packetHash,
                originalEntryId: accepted.originalEntryId,
                ...accepted.publication,
                ...(accepted.sourceAnnotations === undefined
                  ? {}
                  : { sourceAnnotations: accepted.sourceAnnotations }),
              };
              // Stage all accepted provenance together, after the actual read
              // context has been revalidated. Retain the native final fence.
              inspectedWorld.originalAnswers = accepted.answers;
              inspectedWorld.originalPublicationReceipts = [binding.receipt];
              inspectedWorld.acceptedPublication = binding;
              annotationPublication = { qualification: accepted.qualification, binding };
              for (const dependency of accepted.qualification.dependencies)
                addQualification(dependency.qualification);
              finalAssertions.push(assertPublicationSources);
              livePublicationAssertions.push(assertPublication);
            } else {
              // Historical answer-only inspection remains useful when the
              // publication capability is absent. It cannot accept annotations.
              gaps.add('world-original-publication-receipt-unavailable');
              if (
                nativeDialoguePorts.readNativeSourceUpdate &&
                nativeDialoguePorts.readNativeSourceUpdateAxisCompletions
              ) {
                const operation = sourceUpdateOperation(
                  input.projectPath,
                  detail.actionId,
                ) as ReturnType<typeof SourceUpdateOpFn>;
                const view = await nativeDialoguePorts.readNativeSourceUpdate({
                  operation,
                  limit: 1,
                });
                await validateContext();
                if (view.state === 'completed') {
                  let assertOriginal: (() => void) | undefined;
                  const original = await nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(
                    { operation, expectedPacketHash: view.packetHash, chapterId },
                    (assert) => {
                      assertOriginal = assert;
                    },
                  );
                  await validateContext();
                  const entries = Array.isArray(detail.answerEntries)
                    ? detail.answerEntries.map(record)
                    : [];
                  if (
                    !assertOriginal ||
                    original.chapterId !== chapterId ||
                    original.packetHash !== view.packetHash ||
                    nativeSourceHash(original.operation) !== nativeSourceHash(operation) ||
                    entries.length !== original.steps.length ||
                    entries.length !== 5 ||
                    new Set(entries.map((entry) => entry.stepId)).size !== entries.length ||
                    entries.some(
                      (entry) =>
                        !original.steps.some(
                          (step) =>
                            step.stepId === entry.stepId && step.nativeEntryId === entry.entryId,
                        ),
                    )
                  )
                    throw new Error('capture-world-original-recipe-mismatch');
                  assertOriginal();
                  inspectedWorld.originalAnswers = original;
                  finalAssertions.push(assertOriginal);
                } else gaps.add('world-original-answers-unavailable');
              } else gaps.add('world-original-answers-unavailable');
            }
          } else {
            gaps.add('world-original-answers-unavailable');
            gaps.add('world-original-publication-receipt-unavailable');
          }
        } else gaps.add('world-generation-not-current');
      } else gaps.add('world-generation-unavailable');
    } else gaps.add(generation ? 'world-generation-scope-unverified' : 'world-generation-absent');
  }
  let projectionSources: ProjectionSources | undefined;
  // Unbounded registry/structure content is an explicit author-plan reference,
  // not a disclosure selection for a bounded reader or character.
  if (context.h.kind === 'whole-book-author-plan' && context.pov.kind === 'author') {
    const graph = sceneGraphSchema.safeParse(snapshot.doc.scene_graph);
    const episodes = episodeOutlinesSchema.safeParse(snapshot.doc.episode_outlines);
    const registry = promiseRegistrySchema.safeParse(snapshot.doc.promise_registry);
    if (graph.success && episodes.success) {
      let safeGraph = graph.data;
      let safeEpisodes = episodes.data;
      let safeRegistryData = registry.success ? registry.data : undefined;
      if (!allowAdult) {
        const filteredGraph = filterSceneGraphForCaptureTrack(
          graph.data,
          adultEpisodeIds,
          episodes.data,
        );
        safeGraph = filteredGraph.graph;
        safeEpisodes = pruneRestrictedJsonValue(
          episodes.data.filter(
            (ep) =>
              !adultEpisodeIds.has(ep.id) &&
              !isRestrictedJsonRecord(ep as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
          ),
          ADULT_PRUNE_OPTS,
        );
        if (safeRegistryData) {
          safeRegistryData = filterPromiseRegistryForCaptureTrack(
            safeRegistryData,
            adultEpisodeIds,
            filteredGraph.adultSceneIds,
          );
        }
      }
      projectionSources = {
        captureId,
        contextSha256: context.contextSha256,
        scope: resolution,
        registry:
          snapshot.doc.promise_registry === undefined
            ? { status: 'absent' }
            : registry.success && safeRegistryData
              ? { status: 'available', value: safeRegistryData, source: documentSource }
              : { status: 'corrupt' },
        structure: { graph: safeGraph, episodes: safeEpisodes, source: documentSource },
      };
    } else gaps.add('projection-structure-unavailable');
  } else gaps.add('promise-disclosure-selection-unavailable');
  const acceptedFacts: PackageBAcceptedFactBundle = {
    captureId,
    contextSha256: context.contextSha256,
    promises: [],
    cognition: [],
    actualTime: [],
  };
  const publication = annotationPublication?.binding;
  if (publication?.sourceAnnotations !== undefined && annotationPublication) {
    const { sourceAnnotations, ...acceptance } = publication;
    // Exact stored bridge is captured under the native query's world/source
    // bookend. Card IDs, world IDs, claim IDs and event targets stay distinct.
    const identities = readQualifiedReadContextFacts(input.projectPath)?.characterSubjects ?? [];
    const identityHash = nativeSourceHash(identities);
    const subjects = listWorldSubjects(work.registryId);
    const subjectIds = new Set(subjects.map((row) => row.id));
    const subjectHash = nativeSourceHash(subjects);
    finalAssertions.push(() => {
      if (
        nativeSourceHash(
          readQualifiedReadContextFacts(input.projectPath)?.characterSubjects ?? [],
        ) !== identityHash
      )
        throw new Error('capture-character-identity-changed');
      if (nativeSourceHash(listWorldSubjects(work.registryId)) !== subjectHash)
        throw new Error('capture-claim-identity-changed');
    });
    const sourceQualification = (source: PublishedSourceSpan) => {
      if (
        !annotationBody ||
        source.episodeId !== input.episodeId ||
        source.sourceRef.domain !== 'chapter-file' ||
        !sameSourceIdentity(source.sourceRef, annotationBody.ref) ||
        !sameSourceRevision(source.sourceRef, annotationBody.ref)
      )
        throw new Error('capture-annotation-outside-published-h');
      const { span } = source,
        body = annotationBody.body;
      if (
        span.bodyEnd > body.length ||
        span.fullStart !== annotationBody.offset + span.bodyStart ||
        span.fullEnd !== annotationBody.offset + span.bodyEnd ||
        sha(body.slice(span.bodyStart, span.bodyEnd)) !== span.spanSha256
      )
        throw new Error('capture-annotation-source-span-changed');
      const found = qualifications.find(
        (row) =>
          row.expected &&
          sameSourceIdentity(row.expected, source.sourceRef) &&
          sameSourceRevision(row.expected, source.sourceRef),
      );
      if (!found || found.status !== 'current')
        throw new Error('capture-annotation-source-unqualified');
      return found;
    };
    const addTime = (
      base: CapturedAnnotationFact,
      target: PackageBCapturedActualTimeFact['target'],
      assertion: PackageBCapturedActualTimeFact['assertion'] | undefined,
    ) => {
      if (!assertion) return;
      acceptedFacts.actualTime.push({
        ...base,
        factId: packageBPublicationFactId(publication, {
          kind: 'actual-time',
          annotationId: base.annotation.id,
          target,
        }),
        source: sourceQualification(assertion.source),
        target,
        assertion,
      });
    };
    for (const annotation of sourceAnnotations) {
      if (
        !allowAdult &&
        isRestrictedJsonRecord(annotation as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS)
      )
        continue;
      const base: CapturedAnnotationFact = {
        captureId,
        contextSha256: context.contextSha256,
        factId: packageBPublicationFactId(publication, { kind: 'annotation', id: annotation.id }),
        annotation:
          context.pov.kind === 'character' && annotation.cognition
            ? { id: annotation.id, source: annotation.source, cognition: annotation.cognition }
            : annotation,
        source: sourceQualification(annotation.source),
        publication: annotationPublication.qualification,
        acceptance,
      };
      if (annotation.promise && context.pov.kind !== 'character') {
        const occurrenceId = packageBPublicationFactId(publication, {
          kind: 'occurrence',
          id: annotation.promise.occurrenceId,
        });
        acceptedFacts.promises.push({ ...base, occurrenceId });
        addTime(base, { kind: 'promise-occurrence', occurrenceId }, annotation.promise.eventTime);
      }
      if (annotation.cognition) {
        const cognition = annotation.cognition;
        if (!subjectIds.has(cognition.claim.subjectId)) {
          gaps.add('accepted-cognition-claim-identity-unavailable');
          continue;
        }
        const pairs = identities.filter((pair) => pair.cardId === cognition.characterSubjectId);
        if (pairs.length !== 1) {
          gaps.add('accepted-cognition-identity-unavailable');
          continue;
        }
        const pair = pairs[0],
          claimId = `claim:${nativeSourceHash(cognition.claim)}`;
        if (!allowAdult && adultCardIds.has(pair.cardId)) continue;
        if (
          context.pov.kind === 'character' &&
          (pair.subjectId !== context.pov.subjectId ||
            (context.pov.cardId !== undefined && pair.cardId !== context.pov.cardId))
        )
          continue;
        const fact: PackageBCapturedCognitionFact = {
          ...base,
          characterCardId: pair.cardId,
          characterSubjectId: pair.subjectId,
          claimId,
          claim: cognition.claim,
          ...(cognition.acquisition
            ? {
                acquisition: {
                  source: cognition.acquisition.source,
                  qualification: sourceQualification(cognition.acquisition.source),
                },
              }
            : {}),
          ...(cognition.disclosure
            ? {
                disclosure: {
                  source: cognition.disclosure.source,
                  qualification: sourceQualification(cognition.disclosure.source),
                },
              }
            : {}),
        };
        acceptedFacts.cognition.push(fact);
        for (const kind of ['acquisition', 'disclosure'] as const)
          addTime(
            base,
            {
              kind: `cognition-${kind}`,
              cognitionFactId: fact.factId,
              characterSubjectId: pair.subjectId,
              claimId,
            },
            cognition[kind]?.time,
          );
      }
    }
  }
  if (
    h.eligible &&
    !h.targetPreEdit &&
    !targetAdultBlocked &&
    annotationPublication?.binding.sourceAnnotations === undefined
  )
    gaps.add('promise-occurrence-publication-unavailable');
  const priorCaptures: { assertCurrent(): Promise<void>; assertFinalSourcesCurrent(): void }[] = [];
  if (
    input.includePriorPromises &&
    context.h.kind === 'chapter-bounded' &&
    context.pov.kind === 'author' &&
    context.t.kind === 'actual-ordinal-bound'
  ) {
    for (const [ordinal, episodeId] of context.presentationOrder.orderedEpisodeIds.entries()) {
      if (!allowAdult && adultEpisodeIds.has(episodeId)) continue;
      const eligible = chapterReadEligibility(context.h, ordinal);
      if (episodeId === input.episodeId || !eligible.eligible || eligible.targetPreEdit) continue;
      const prior: {
        value: {
          context: NativeReadContext;
          documentSource: typeof documentSource;
          acceptedFacts: PackageBAcceptedFactBundle;
          gaps: string[];
        };
        assertCurrent(): Promise<void>;
        assertFinalSourcesCurrent(): void;
      } = await capturePackageBSourceEvidence({
        ...input,
        signal,
        episodeId,
        includePriorPromises: false,
      });
      if (
        nativeSourceHash(prior.value.context) !== contextHash ||
        !sameSourceIdentity(prior.value.documentSource.ref, documentSource.ref) ||
        !sameSourceRevision(prior.value.documentSource.ref, documentSource.ref)
      )
        throw new Error('capture-promise-history-changed');
      // Stamps identify this combined capture, not acceptance. Each detached
      // member retains its own native publication and exact qualified sources.
      acceptedFacts.promises.push(
        ...prior.value.acceptedFacts.promises.map((fact) => ({ ...fact, captureId })),
      );
      acceptedFacts.actualTime.push(
        ...prior.value.acceptedFacts.actualTime
          .filter((fact) => fact.target.kind === 'promise-occurrence')
          .map((fact) => ({ ...fact, captureId })),
      );
      if (prior.value.gaps.includes('promise-occurrence-publication-unavailable'))
        gaps.add('promise-occurrence-publication-unavailable');
      priorCaptures.push(prior);
      finalAssertions.push(prior.assertFinalSourcesCurrent);
    }
  }
  await scope.revalidate();
  const assertSources = () => {
    signal.throwIfAborted();
    // The initial parsed snapshot is bound to this exact raw-byte qualification.
    // Its retained native source assertion rechecks bytes without parsing YAML again.
    assertQualifiedSourceReadsCurrent(qualifications);
    for (const assert of finalAssertions) assert();
  };
  scope.assertSourcesCurrent();
  for (const assert of livePublicationAssertions) assert();
  assertSources();
  const value = structuredClone({
    captureId,
    contextSha256: context.contextSha256,
    context,
    episodeId: input.episodeId,
    documentSource,
    bodySource,
    groundings,
    worldSource,
    projectionSources,
    acceptedFacts,
    semanticVerification: 'unverified' as const,
    disclosure: 'unknown' as const,
    cognition: 'unknown' as const,
    eventTime: 'unknown' as const,
    projectionStatus: 'sources-only' as const,
    gaps: [...gaps],
  });
  const valueHash = nativeSourceHash(value);
  const assertCapturedSourcesCurrent = () => {
    assertSources();
    if (nativeSourceHash(value) !== valueHash) throw new Error('capture-result-changed');
  };
  const assertArchiveSourcesCurrent = () => {
    scope.assertArchiveSourcesCurrent();
    assertCapturedSourcesCurrent();
  };
  const assertFinalSourcesCurrent = () => {
    scope.assertSourcesCurrent();
    for (const assert of livePublicationAssertions) assert();
    assertCapturedSourcesCurrent();
  };
  return {
    value,
    assertArchiveSourcesCurrent,
    assertFinalSourcesCurrent,
    async assertCurrent() {
      for (const prior of priorCaptures) await prior.assertCurrent();
      await scope.revalidate();
      assertFinalSourcesCurrent();
    },
    sourceKeys: [...sourceKeys],
  };
}

/** Consumer-facing INTERNAL bundle. Qualification comes only from the concrete
 * native/FS capture above; neither caller data nor the schema grants acceptance. */
export async function capturePackageBAcceptedFacts(request: PackageBSourceCaptureRequest) {
  const capture = await capturePackageBSourceEvidence(request);
  return {
    value: capture.value.acceptedFacts,
    assertCurrent: capture.assertCurrent,
    assertFinalSourcesCurrent: capture.assertArchiveSourcesCurrent,
  };
}
