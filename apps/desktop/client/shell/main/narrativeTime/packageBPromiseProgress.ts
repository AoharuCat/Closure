import {
  estimateTextTokens,
  projectPromises,
  projectAcceptedPromiseOccurrences,
  promiseOccurrenceSchema,
  sameSourceIdentity,
  sameSourceRevision,
  type NativeReadContext,
  type PromiseProjectionInput,
} from '@closure/shared-contracts';
import { readEvidenceBudgetSchema } from '@closure/shared-contracts/agent-tools';
import type { ToolHandler, ToolExecuteResponse } from '../ipc/toolHandlers/types';
import { capturePackageBSourceEvidence } from './packageBSourceCapture';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { cognitionTimeWithinReadBound } from '../db/narrativeReadQualification';
import {
  narrativeReadUsage,
  narrativeSourceCount,
  unavailableNarrativeReadUsage,
} from '../graphRag/narrativeReadUsage';

/** Installed read consumer. No model-provided scope/receipt/acceptance enters the
 * capture; the existing native tool callback supplies its live read locators. */
export const readPackageBPromiseProgress: ToolHandler = async (ctx) => {
  ctx.abort.throwIfAborted();
  const budget = readEvidenceBudgetSchema.parse(ctx.params.budget ?? {});
  const available = budget.total_tokens - budget.output_reserve;
  const fits = (result: ToolExecuteResponse) =>
    estimateTextTokens(JSON.stringify(result)) <= available;
  const unavailable = (reason: string, context?: NativeReadContext): ToolExecuteResponse => ({
    title: 'query_promise',
    output: JSON.stringify({ availability: 'unavailable', reason }),
    metadata: {
      ok: false,
      projection: 'actual-progress',
      availability: 'unavailable',
      reason,
      narrativeReadUsage: unavailableNarrativeReadUsage('promise', reason, context),
    },
  });
  const finishUnavailable = (reason: string, context?: NativeReadContext) => {
    const result = unavailable(reason, context);
    if (!fits(result)) throw new Error('actual-progress-wire-budget-too-small');
    return result;
  };
  const native = ctx.nativeTurnReference;
  const episodeId =
    typeof ctx.params.episodeId === 'string'
      ? ctx.params.episodeId
      : ctx.readContext?.target.episodeId;
  if (!native?.toolOccurrence || !episodeId)
    return finishUnavailable('native-read-scope-unavailable');
  const capture = await capturePackageBSourceEvidence({
    projectPath: ctx.projectDir,
    sessionId: native.sessionId ?? ctx.sessionId,
    originalRequestId: native.originalRequestId,
    toolOccurrence: native.toolOccurrence,
    episodeId,
    signal: ctx.abort,
    includePriorPromises: ctx.params.episodeId === undefined,
  });
  const previous = ctx.assertSourceOccurrenceDelivery;
  ctx.assertSourceOccurrenceDelivery = () => {
    previous?.();
    capture.assertFinalSourcesCurrent();
  };
  const { value } = capture,
    sources = value.projectionSources,
    world = value.worldSource;
  const context = value.context;
  const boundedActual =
    context.h.kind === 'chapter-bounded' &&
    context.pov.kind === 'author' &&
    context.t.kind === 'actual-ordinal-bound';
  // Full registry definitions are exposed only in the existing author-plan
  // scope. A source ID or accepted objective event cannot disclose them to POV.
  if (
    (!sources && !boundedActual) ||
    (sources && (!world || world.qualification.status !== 'current'))
  ) {
    await capture.assertCurrent();
    const result = finishUnavailable('qualified-author-selection-unavailable', context);
    capture.assertFinalSourcesCurrent();
    return result;
  }
  const registry = sources?.registry;
  if (registry && registry.status !== 'available') {
    await capture.assertCurrent();
    capture.assertFinalSourcesCurrent();
    return finishUnavailable(`registry-${registry.status}`, context);
  }
  if (
    sources &&
    registry?.status === 'available' &&
    !world!.qualification.dependencies.some(
      (row) =>
        sameSourceIdentity(row.ref, registry.source.ref) &&
        sameSourceRevision(row.ref, registry.source.ref),
    )
  ) {
    await capture.assertCurrent();
    capture.assertFinalSourcesCurrent();
    return finishUnavailable('registered-identity-publication-basis-unavailable', context);
  }
  const temporalMode = context.t.kind === 'actual-ordinal-bound' ? 'as-of-t' : 'textual';
  const timeGaps = new Set<string>();
  const stamp = { captureId: value.captureId, contextSha256: value.contextSha256 };
  const occurrences: PromiseProjectionInput['occurrences'] = [];
  const coverage: PromiseProjectionInput['coverage'] = [];
  type PayoffClaimTracker = {
    payoffFacts: typeof value.acceptedFacts.promises;
    hasConflict: boolean;
  };
  const payoffByPromise = new Map<string, PayoffClaimTracker>();
  for (const fact of value.acceptedFacts.promises) {
    const accepted = fact.annotation.promise!;
    const publicationSetId = `publication:${nativeSourceHash({
      product: fact.publication.product,
      occurrenceKey: fact.acceptance.receipt.occurrenceKey,
      paramsHash: fact.acceptance.receipt.paramsHash,
    })}`;
    const row = promiseOccurrenceSchema.parse({
      id: fact.occurrenceId,
      promiseId: accepted.promiseId,
      arrangementId: accepted.arrangementId,
      sceneRef: accepted.sceneRef,
      episodeId: fact.annotation.source.episodeId,
      publicationSetId,
      kind: accepted.kind,
      groundingRef: fact.annotation.source,
      semanticClaim: accepted.semanticClaim,
    });
    // Scene filtering narrows only an explicit accepted binding. Source-scene
    // co-occurrence cannot create a semantic scene association.
    if (ctx.params.sceneId !== undefined && row.sceneRef !== ctx.params.sceneId) continue;
    let eventTime: PromiseProjectionInput['occurrences'][number]['eventTime'] = {
      status: 'not-requested',
    };
    if (context.t.kind === 'actual-ordinal-bound') {
      // The accepted target is namespaced independently of annotation/claim IDs.
      // Never borrow a cognition time or an authored scene coordinate.
      const matches = value.acceptedFacts.actualTime.filter(
        (time) => time.target.kind === 'promise-occurrence' && time.target.occurrenceId === row.id,
      );
      eventTime = { status: 'unknown' };
      if (matches.length !== 1)
        timeGaps.add(matches.length ? 'actual-event-time-ambiguous' : 'actual-event-time-missing');
      else {
        const time = matches[0],
          assertion = time.assertion,
          bound = context.t;
        const acceptedTime =
          time.captureId === stamp.captureId &&
          time.contextSha256 === stamp.contextSha256 &&
          time.annotation.id === fact.annotation.id &&
          time.source.status === 'current' &&
          sameSourceIdentity(time.publication.product, fact.publication.product) &&
          sameSourceRevision(time.publication.product, fact.publication.product);
        const comparable =
          !assertion.calendar &&
          assertion.original.precision === 'ordinal' &&
          assertion.domain.workId === bound.ordinalDomainRef.workId &&
          assertion.domain.domainId === bound.ordinalDomainRef.domainId &&
          assertion.domain.revision === bound.ordinalDomainRef.revision;
        if (!acceptedTime) timeGaps.add('actual-event-time-unqualified');
        else if (!comparable) timeGaps.add('actual-event-time-incomparable');
        else {
          if (assertion.value.kind !== 'exact' || assertion.value.quantum !== '1')
            timeGaps.add('actual-event-time-unknown');
          else
            eventTime = {
              status: cognitionTimeWithinReadBound(bound, assertion) ? 'included' : 'excluded',
              qualification: time.publication,
              bound,
              source: assertion.source,
            };
        }
      }
    }
    if (eventTime.status !== 'excluded') {
      const tracker = payoffByPromise.get(accepted.promiseId) ?? {
        payoffFacts: [],
        hasConflict: false,
      };
      if (accepted.semanticClaim.conclusion === 'conflicted') tracker.hasConflict = true;
      else if (accepted.kind === 'payoff' && accepted.semanticClaim.conclusion === 'fulfills') {
        tracker.payoffFacts.push(fact);
      }
      payoffByPromise.set(accepted.promiseId, tracker);
    }
    occurrences.push({
      ...stamp,
      occurrenceId: row.id,
      publishedOccurrence: row,
      source: fact.source,
      publication: fact.publication,
      locator: 'exact',
      disclosure: 'included',
      eventTime,
      accepted: {
        kind: accepted.kind,
        semanticClaim: accepted.semanticClaim,
        qualification: fact.publication,
      },
    });
    if (sources)
      coverage.push({
        ...stamp,
        publicationSetId,
        operationId: nativeSourceHash(fact.acceptance.operation),
        recipeRevision: fact.acceptance.receipt.paramsHash,
        qualification: fact.publication,
        completeness: 'partial',
        promiseIds: [accepted.promiseId],
        memberIds: [row.id],
        ranges: [
          {
            sourceRef: row.groundingRef.sourceRef,
            episodeId: row.episodeId,
            bodyStart: row.groundingRef.span.bodyStart,
            bodyEnd: row.groundingRef.span.bodyEnd,
          },
        ],
      });
  }
  const semantics: PromiseProjectionInput['semantics'] = [];
  if (sources && registry?.status === 'available') {
    for (const [promiseId, tracker] of payoffByPromise.entries()) {
      if (tracker.hasConflict || tracker.payoffFacts.length === 0) continue;
      const deps = [...world!.qualification.dependencies];
      for (const pf of tracker.payoffFacts) {
        for (const dep of pf.publication.dependencies) {
          if (
            !deps.some(
              (existing) =>
                sameSourceIdentity(existing.ref, dep.ref) &&
                sameSourceRevision(existing.ref, dep.ref),
            )
          ) {
            deps.push(dep);
          }
        }
      }
      semantics.push({
        ...stamp,
        promiseId,
        qualification: { ...world!.qualification, dependencies: deps },
        conclusion: 'fulfills',
        completeness: 'partial',
        supportOccurrenceIds: tracker.payoffFacts.map((pf) => pf.occurrenceId),
        unresolvedContradictionIds: [],
      });
    }
  }
  const projection =
    sources && registry?.status === 'available'
      ? structuredClone(
          projectPromises({
            ...sources,
            temporalMode,
            selection: {
              ...stamp,
              promiseIds: registry.value.promises.map((row) => row.id),
              qualification: world!.qualification,
              unresolved: [],
              omittedEligible: 0,
            },
            occurrences,
            coverage,
            semantics,
            latestAttempt: { status: 'partial' },
          }),
        )
      : {
          ...projectAcceptedPromiseOccurrences({
            ...stamp,
            scope: context,
            documentSource: value.documentSource,
            occurrences,
          }),
          captureId: value.captureId,
          latestAttempt: { status: 'partial' as const },
          omittedEligible: 0,
        };
  // Narrow the qualified author view before applying the wire budget. A plan
  // selects its subject, never an actual occurrence or a fulfillment verdict.
  const filtered = ctx.params.episodeId !== undefined || ctx.params.sceneId !== undefined;
  const entries: Array<(typeof projection.entries)[number] & { resolvedChapter?: string }> = [];
  for (const rawEntry of projection.entries) {
    const payoffOccs = rawEntry.occurrences.filter(
      (occ) => occ.kind === 'payoff' && occ.semanticClaim.conclusion === 'fulfills',
    );
    const hasConflict = rawEntry.occurrences.some(
      (occ) => occ.semanticClaim.conclusion === 'conflicted',
    );
    let entry: (typeof projection.entries)[number] & { resolvedChapter?: string } = rawEntry;
    if (payoffOccs.length > 0 && !hasConflict) {
      const resolvedChapter = payoffOccs[payoffOccs.length - 1]!.episodeId;
      const supportIds = payoffOccs.map((occ) => occ.id);
      const nextProgress = {
        ...rawEntry.progress,
        stage: 'paid_off' as const,
        fulfillment: 'fulfills' as const,
        supportOccurrenceIds: [
          ...new Set([...rawEntry.progress.supportOccurrenceIds, ...supportIds]),
        ],
      };
      if (
        'arrangements' in rawEntry &&
        rawEntry.disposition !== 'paused' &&
        rawEntry.disposition !== 'abandoned' &&
        rawEntry.disposition !== 'manual-closed'
      ) {
        const { unresolvedCandidate: _dropUnresolved, ...rest } = rawEntry;
        entry = {
          ...rest,
          subject: { ...rawEntry.subject, status: 'fulfilled' as const },
          disposition:
            rawEntry.subject.autoFulfill !== false
              ? ('automatic-fulfilled' as const)
              : rawEntry.disposition,
          progress: nextProgress,
          resolvedChapter,
        };
      } else {
        entry = {
          ...rawEntry,
          progress: nextProgress,
          resolvedChapter,
        };
      }
    }
    if (!filtered || !('arrangements' in entry)) {
      entries.push(entry);
      continue;
    }
    const arrangements = entry.arrangements.filter(
      (row) =>
        row.arrangement.episodeId === episodeId &&
        (ctx.params.sceneId === undefined ||
          (row.binding === 'bound' && row.arrangement.sceneRef === ctx.params.sceneId)),
    );
    if (entry.occurrences.length || arrangements.length) entries.push({ ...entry, arrangements });
  }
  // No original answers, operation references, receipts, proof callbacks or
  // native context provenance cross the plain tool-result boundary.
  const projectionGaps: readonly string[] = projection.gaps;
  const partialActual =
    timeGaps.size > 0 ||
    (boundedActual &&
      (projectionGaps.includes('actual-event-time-unqualified') ||
        projectionGaps.includes('occurrence-ineligible') ||
        value.gaps.includes('promise-occurrence-publication-unavailable')));
  const publicProjection = (retained: number) => ({
    ok: projection.availability === 'available',
    projection: 'actual-progress',
    availability: projection.availability,
    captureId: projection.captureId,
    scope: {
      version: context.version,
      workId: context.workId,
      contextSha256: context.contextSha256,
      h: context.h,
      t: context.t,
      pov: context.pov,
      target: context.target,
    },
    temporalMode,
    actualTimeSelection:
      temporalMode === 'textual' ? 'unverified' : partialActual ? 'partial' : 'qualified',
    basisRefs: projection.basisRefs,
    latestAttempt: projection.latestAttempt,
    entries: entries.slice(0, retained),
    omittedEligible: projection.omittedEligible + entries.length - retained,
    gaps: [
      ...projection.gaps,
      ...(boundedActual
        ? value.gaps.filter((gap) => gap === 'promise-occurrence-publication-unavailable')
        : []),
      ...(temporalMode === 'textual' ? ['actual-time-as-of-unverified'] : [...timeGaps]),
      ...(projection.omittedEligible + entries.length - retained ? ['wire-budget-exhausted'] : []),
    ],
    budget,
  });
  const result = (retained: number): ToolExecuteResponse => {
    const delivered = publicProjection(retained);
    const deliveredOccurrences = entries.slice(0, retained).flatMap((entry) => entry.occurrences);
    return {
      title: 'query_promise',
      output: JSON.stringify(delivered),
      metadata: {
        ok: projection.availability === 'available',
        projection: 'actual-progress',
        availability: projection.availability,
        captureId: projection.captureId,
        omittedEligible: delivered.omittedEligible,
        narrativeReadUsage: narrativeReadUsage('promise', context, {
          status: !delivered.ok ? 'unavailable' : delivered.gaps.length ? 'partial' : 'available',
          actualTime:
            delivered.actualTimeSelection === 'qualified'
              ? 'qualified'
              : delivered.actualTimeSelection === 'partial'
                ? 'partial'
                : 'unverified',
          assertionCount: deliveredOccurrences.length,
          sourceCount: narrativeSourceCount(
            deliveredOccurrences.map((row) => row.groundingRef.sourceRef),
          ),
          gaps: delivered.gaps,
        }),
      },
    };
  };
  // Each registry row is larger than the budget-gap/digit changes. Wire size
  // decreases with its retained prefix; binary search avoids one full encode
  // for every discarded row while preserving the maximal admissible prefix.
  let low = 0,
    high = entries.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(result(middle))) low = middle;
    else high = middle - 1;
  }
  await capture.assertCurrent();
  const bounded = result(low);
  const output = fits(bounded) ? bounded : finishUnavailable('wire-budget-exhausted', context);
  capture.assertFinalSourcesCurrent();
  return output;
};
