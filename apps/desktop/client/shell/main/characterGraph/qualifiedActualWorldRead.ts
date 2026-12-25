/**
 * Actual-time qualified world read extracted from `ipc/toolHandlers/worldStateHandlers.ts`
 * (blueprint §2.2 G4 #28) so `characterGraph/cardTemporalState.ts` has zero upward `ipc/` imports
 * while `db/qualifiedWorldRead.ts` remains strictly free of `characterGraph/` or `runtime/` deps.
 */
import {
  DEFAULT_WORLD_READ_MAX_PATCHES,
  type NarrativeAssertion,
  type WorldPatchInput,
} from '@closure/shared-contracts';
import {
  narrativeAssertionFromPublication,
  projectNarrativeState,
} from '@closure/shared-contracts/agent-tools';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readQualifiedWorld } from '../db/qualifiedWorldRead';
import {
  cognitionTimeWithinReadBound,
  type NarrativeReadScope,
} from '../db/narrativeReadQualification';
import {
  latestPublishedWorldGeneration,
  listWorldSubjects,
  readWorldSourceProjection,
  type WorldSourceProjection,
} from '../db/worldStateRepository';
import { qualifySource } from '../fs/sourceObserver';
import type { ToolHandler } from '../ipc/toolHandlers/types';
import { readAcceptedPatchTimes, type ActualTimeRead } from '../narrativeTime/acceptedPatchTimes';
import { CHARACTER_GRAPH_LIMITS, GraphWorkBudget } from './context';

function worldSourceDigest(projection: WorldSourceProjection): { valueSha256: string } {
  return { valueSha256: canonicalJsonHash(JSON.parse(JSON.stringify(projection))) };
}

/**
 * Actual time stays in its registered domain. The accepted publisher reopens
 * the original patch/span receipts; legacy storyTime never orders these states.
 */
export async function readQualifiedActualWorld(
  ctx: Parameters<ToolHandler>[0],
  scope: NarrativeReadScope,
  input: { subjectIds?: string[]; attrs?: string[]; axis?: WorldPatchInput['axis']; type?: string },
  supplied?: { work: GraphWorkBudget; actualTime: ActualTimeRead; maxPatches: number },
  resolveActualTime?: (scope: NarrativeReadScope, work: GraphWorkBudget) => Promise<ActualTimeRead>,
) {
  if (scope.context.t.kind !== 'actual-ordinal-bound' || !ctx.validateReadContext)
    throw new Error('actual-world-native-context-required');
  const time = scope.context.t;
  const work = supplied?.work ?? new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, ctx.abort);
  await scope.prepareEntries();
  const actual =
    supplied?.actualTime ??
    (resolveActualTime
      ? await resolveActualTime(scope, work)
      : await (async () => {
          const { ensureDialogueHost } = await import('../runtime/piDurable/dialogueHostRegistry');
          const native = await ensureDialogueHost(ctx.projectDir);
          await ctx.validateReadContext!();
          return readAcceptedPatchTimes({
            scope,
            work,
            readAcceptedPublication: native.readAtlasSourceUpdatePublication.bind(native),
            assertOriginal: async () => {
              await ctx.validateReadContext!();
              await scope.revalidate();
              scope.assertSourcesCurrent();
            },
          });
        })());
  const qualified = await readQualifiedWorld(scope.projectId, ctx, {
    scope,
    actualTime: actual,
    subjectIds: input.subjectIds,
    attrs: input.attrs,
    axis: input.axis,
    type: input.type,
    maxPatches: supplied?.maxPatches ?? DEFAULT_WORLD_READ_MAX_PATCHES,
    allowPartial: true,
    captureProjection: true,
  });
  const subjects = work.read(() => listWorldSubjects(scope.projectId));
  const assertions: NarrativeAssertion[] = [];
  const gaps: string[] = [];
  const pov = scope.context.pov;
  for (const patch of qualified.patches) {
    work.charge('visitedNodes');
    const when = actual.times.find((row) => row.patchId === patch.id);
    const publication = when && actual.publications.get(when.witness.episodeId);
    const annotation = publication?.sourceAnnotations?.find(
      (row) => row.id === when?.witness.annotationId,
    );
    const subject = subjects.find((row) => row.id === patch.subjectId);
    if (!when || !publication || !annotation || !subject) {
      gaps.push(`actual-assertion-unavailable:${patch.id}`);
      continue;
    }
    const source = await qualifySource({
      projectPath: ctx.projectDir,
      ref: annotation.source.sourceRef,
      signal: ctx.abort,
    });
    if (
      source.status !== 'current' ||
      (await scope.qualifyAcceptedSpan(annotation.source, source)) === undefined
    ) {
      gaps.push(`assertion-span-unavailable:${patch.id}`);
      continue;
    }
    const generation = work.read(() =>
      latestPublishedWorldGeneration(scope.projectId, publication.episodeId),
    );
    if (!generation || generation.generation !== publication.generation)
      throw new Error('actual-world-generation-changed');
    const assertion = narrativeAssertionFromPublication({
      subject,
      patch,
      annotation,
      generation: publication.generation,
      recipeId: canonicalJsonHash(JSON.parse(JSON.stringify(generation.recipe))),
    });
    if (!assertion) {
      gaps.push(`assertion-domain-unavailable:${patch.id}`);
      continue;
    }
    if (pov.kind === 'character') {
      const claimId = `claim:${canonicalJsonHash(JSON.parse(JSON.stringify({ subjectId: patch.subjectId, path: patch.path, value: patch.value })))}`;
      const admitted =
        assertion.domain === 'character-belief' &&
        assertion.perspectiveSubjectId === pov.subjectId &&
        [...scope.coveredEntries.values()].some((entry) =>
          entry.basis.supportingFacts.some(
            (fact) =>
              fact.characterSubjectId === pov.subjectId &&
              fact.claimId === claimId &&
              fact.publication.sourceId === publication.episodeId &&
              fact.publication.revision === `${publication.generation}:published`,
          ),
        );
      if (!admitted) {
        gaps.push(`character-acquisition-unavailable:${patch.id}`);
        continue;
      }
    }
    assertions.push(assertion);
  }
  const known = assertions.filter(
    (row) => row.domain !== 'unknown' && row.domain !== 'author-plan',
  );
  const projected = projectNarrativeState(known, time);
  const evidenceOnly = [
    ...projected.evidenceOnly,
    ...assertions.filter((row) => row.domain === 'unknown' || row.domain === 'author-plan'),
  ];
  const selectedCards = new Set(
    subjects
      .filter((subject) => input.subjectIds?.includes(subject.id))
      .map((subject) => subject.sourceCardId),
  );
  const knowledge: Array<Record<string, unknown>> = [];
  for (const publication of actual.publications.values())
    for (const annotation of publication.sourceAnnotations ?? []) {
      work.charge('visitedNodes');
      const cognition = annotation.cognition;
      if (
        !cognition ||
        (input.subjectIds?.length &&
          !input.subjectIds.includes(cognition.claim.subjectId) &&
          !selectedCards.has(cognition.characterSubjectId))
      )
        continue;
      const admittedSpan = async (span: typeof annotation.source) => {
        const source = await qualifySource({
          projectPath: ctx.projectDir,
          ref: span.sourceRef,
          signal: ctx.abort,
        });
        return (
          source.status === 'current' &&
          (await scope.qualifyAcceptedSpan(span, source)) !== undefined
        );
      };
      const qualifyMoment = async (moment: typeof cognition.acquisition) => {
        if (!moment) return { status: 'unrecorded' as const };
        if (!moment.time) return { status: 'time-unrecorded' as const };
        if (
          !cognitionTimeWithinReadBound(time, moment.time) ||
          !(await admittedSpan(moment.source)) ||
          !(await admittedSpan(moment.time.source))
        )
          return { status: 'not-qualified' as const };
        return { status: 'qualified' as const, source: moment.source, time: moment.time };
      };
      if (!(await admittedSpan(annotation.source))) continue;
      const acquisition = await qualifyMoment(cognition.acquisition);
      const disclosure = await qualifyMoment(cognition.disclosure);
      if (pov.kind === 'reader' && disclosure.status !== 'qualified') continue;
      if (
        pov.kind === 'character' &&
        (pov.cardId !== cognition.characterSubjectId ||
          acquisition.status !== 'qualified' ||
          disclosure.status !== 'qualified')
      )
        continue;
      knowledge.push({
        characterCardId: cognition.characterSubjectId,
        claim: cognition.claim,
        acquisition,
        readerDisclosure: disclosure,
        evidence: annotation.source,
        interpretation: 'recorded-claim-not-objective-truth',
      });
    }
  if (actual.gap) gaps.push('actual-time-source-gap');
  if (evidenceOnly.length) gaps.push('assertion-time-or-domain-unknown');
  const narrativeState = {
    time,
    fields: projected.fields,
    evidenceOnly,
    knowledge,
    knowledgeRule: '人物获知、误信与读者已见分别保留；未记录不等于不知道。',
    gaps,
  };
  const sourceProjection = worldSourceDigest(readWorldSourceProjection(scope.projectId));
  if (
    !qualified.sourceProjection ||
    worldSourceDigest(qualified.sourceProjection).valueSha256 !== sourceProjection.valueSha256
  )
    throw new Error('actual-world-source-projection-changed');
  await scope.revalidate();
  actual.assertCurrent();
  const assertDelivery = () => {
    actual.assertSourcesCurrent();
    if (
      worldSourceDigest(readWorldSourceProjection(scope.projectId)).valueSha256 !==
      sourceProjection.valueSha256
    )
      throw new Error('actual-world-source-projection-changed');
  };
  if (
    worldSourceDigest(readWorldSourceProjection(scope.projectId)).valueSha256 !==
    sourceProjection.valueSha256
  )
    throw new Error('actual-world-source-projection-changed');
  return {
    time,
    narrativeState,
    assertions,
    qualified,
    sourceProjection,
    assertCurrent: assertDelivery,
  };
}
