import { z } from 'zod';
import {
  assetCardsSchema,
  rankEpistemicTier,
  type EpistemicAcquisitionTier,
  type EpistemicPatchMeta,
  type SourceBoundAnnotation,
} from '@closure/shared-contracts';
import {
  cloneJson,
  stableStringify,
  type AtlasBeliefField,
  type AtlasWorkspace,
  type AuthorityRef,
  type ReadScope,
} from '@closure/shared-contracts/atlas';
import {
  cognitionTimeWithinReadBound,
  type NarrativeReadScope,
} from '../db/narrativeReadQualification';
import { getWorldSubject } from '../db/worldStateRepository';
import { decodeOptionalEpistemicMeta } from '@closure/storage-engine/db/worldPatchEpistemicCodec';
import { qualifySource } from '../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import { readQualifiedReadContextFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { ActualTimeRead, AcceptedPatchTimeWork } from './acceptedPatchTimes';
import { atlasSourceRef } from '@closure/creative-domains/atlas/sourceRefLeaf';

export interface AcceptedCognitionFact {
  episodeId: string;
  generation: number;
  annotationId: string;
  characterCardId: string;
  characterSubjectId: string;
  claim: NonNullable<SourceBoundAnnotation['cognition']>['claim'];
  sourceVersions: AuthorityRef[];
  epistemicMeta?: EpistemicPatchMeta;
}

export interface AcceptedCognitionConflictRumor {
  episodeId: string;
  generation: number;
  annotationId: string;
  subjectId: string;
  path: string;
  claimedValue: unknown;
  claimedTier: EpistemicAcquisitionTier;
  sourceSubjectId?: string;
}

export interface AcceptedCognitionConflictResolution {
  hasUnresolvedConflict: boolean;
  winningTier?: EpistemicAcquisitionTier;
  conflictRumors: AcceptedCognitionConflictRumor[];
}

export type AcceptedAtlasBeliefField = AtlasBeliefField & {
  acquisitionTier?: EpistemicAcquisitionTier;
  conflictRumors?: AcceptedCognitionConflictRumor[];
};

/**
 * Resolve same-(subjectId, path) conflicts among accepted cognition facts.
 * - No conflicting value: accepted with no rumors.
 * - Conflicting values where every fact in the group carries an explicit `acquisitionTier`
 *   and `targetFact` has strictly higher rank (`maxRank > secondRank`): `targetFact` wins
 *   and lower-tier conflicting claims are recorded in `conflictRumors`.
 * - Missing tier on any group member or equal-tier tie: strict Fail-Closed (`hasUnresolvedConflict: true`).
 */
export function resolveAcceptedCognitionGroupConflict(
  targetFact: Pick<AcceptedCognitionFact, 'claim' | 'epistemicMeta'>,
  allFacts: readonly Pick<
    AcceptedCognitionFact,
    'episodeId' | 'generation' | 'annotationId' | 'claim' | 'epistemicMeta'
  >[],
  onVisitFact?: () => void,
): AcceptedCognitionConflictResolution {
  const targetValueKey = stableStringify(targetFact.claim.value);
  const groupFacts: Array<(typeof allFacts)[number]> = [];
  const conflicting: Array<(typeof allFacts)[number]> = [];
  for (const fact of allFacts) {
    onVisitFact?.();
    if (
      fact.claim.subjectId !== targetFact.claim.subjectId ||
      fact.claim.path !== targetFact.claim.path
    )
      continue;
    groupFacts.push(fact);
    if (stableStringify(fact.claim.value) !== targetValueKey) conflicting.push(fact);
  }
  const targetTier = targetFact.epistemicMeta?.acquisitionTier;
  if (conflicting.length === 0) {
    return {
      hasUnresolvedConflict: false,
      ...(targetTier ? { winningTier: targetTier } : {}),
      conflictRumors: [],
    };
  }
  if (!targetTier || groupFacts.some((fact) => !fact.epistemicMeta?.acquisitionTier)) {
    return { hasUnresolvedConflict: true, conflictRumors: [] };
  }
  const targetRank = rankEpistemicTier(targetTier);
  let maxConflictRank = 0;
  for (const fact of conflicting) {
    const rank = rankEpistemicTier(fact.epistemicMeta!.acquisitionTier);
    if (rank > maxConflictRank) maxConflictRank = rank;
  }
  if (targetRank <= maxConflictRank) {
    return { hasUnresolvedConflict: true, conflictRumors: [] };
  }
  const conflictRumors: AcceptedCognitionConflictRumor[] = conflicting.map((fact) => ({
    episodeId: fact.episodeId,
    generation: fact.generation,
    annotationId: fact.annotationId,
    subjectId: fact.claim.subjectId,
    path: fact.claim.path,
    claimedValue: cloneJson(fact.claim.value),
    claimedTier: fact.epistemicMeta!.acquisitionTier,
    ...(fact.epistemicMeta?.sourceSubjectId
      ? { sourceSubjectId: fact.epistemicMeta.sourceSubjectId }
      : {}),
  }));
  return { hasUnresolvedConflict: false, winningTier: targetTier, conflictRumors };
}
const key = z.string().min(1).max(256);
const bindingSchema = z
  .object({
    authority: z.literal('closure:atlas-cognition'),
    id: key,
    revision: key,
    payload: z
      .object({
        episodeId: key,
        annotationId: key,
        target: z
          .object({
            collection: z.literal('objects'),
            id: key,
            field: z.object({ kind: z.literal('property'), key }).strict(),
          })
          .strict(),
        claim: z
          .object({ subjectId: key, path: z.string().min(1).max(2048), value: z.json() })
          .strict(),
      })
      .strict(),
  })
  .strict();

/** Same accepted acquisition/disclosure and span rules as NarrativeReadScope.
 * The accepted publications are the common helper's real request-local proof,
 * never a caller-created bundle or a fabricated ordinary tool occurrence. */
export async function readAcceptedCognition(input: {
  scope: NarrativeReadScope;
  work: AcceptedPatchTimeWork;
  actual: ActualTimeRead;
  assertOriginal(): Promise<void>;
}) {
  const { scope, work, actual } = input,
    pov = scope.context.pov;
  const facts: AcceptedCognitionFact[] = [];
  const identities = work.read(
    () => readQualifiedReadContextFacts(scope.host.projectDir)?.characterSubjects ?? [],
  );
  const identityHash = nativeSourceHash(identities);
  const claims = new Map<string, string>();
  if (
    pov.kind === 'character' &&
    pov.cardId &&
    scope.context.t.kind === 'actual-ordinal-bound' &&
    identities.filter((pair) => pair.cardId === pov.cardId && pair.subjectId === pov.subjectId)
      .length === 1
  ) {
    for (const publication of actual.publications.values())
      for (const annotation of publication.sourceAnnotations ?? []) {
        work.charge('visitedNodes');
        const cognition = annotation.cognition;
        if (
          !cognition ||
          cognition.characterSubjectId !== pov.cardId ||
          !cognition.acquisition?.time ||
          !cognition.disclosure?.time
        )
          continue;
        const subject = work.read(() =>
          getWorldSubject(scope.projectId, cognition.claim.subjectId),
        );
        if (!subject) continue;
        claims.set(subject.id, nativeSourceHash(subject));
        if (
          !cognitionTimeWithinReadBound(scope.context.t, cognition.acquisition.time) ||
          !cognitionTimeWithinReadBound(scope.context.t, cognition.disclosure.time)
        )
          continue;
        const sources: AuthorityRef[] = [];
        let valid = true;
        for (const span of [
          annotation.source,
          cognition.acquisition.source,
          cognition.disclosure.source,
          cognition.acquisition.time.source,
          cognition.disclosure.time.source,
        ]) {
          work.charge('sourceReads');
          const qualification = await qualifySource({
            projectPath: scope.host.projectDir,
            ref: span.sourceRef,
            signal: work.signal,
          });
          if (
            qualification.status !== 'current' ||
            (await scope.qualifyAcceptedSpan(span, qualification)) === undefined
          ) {
            valid = false;
            break;
          }
          sources.push(atlasSourceRef(span.sourceRef));
        }
        if (!valid) continue;
        const epistemicMeta = decodeOptionalEpistemicMeta(
          (cognition as { epistemicMeta?: unknown }).epistemicMeta,
        );
        facts.push({
          episodeId: publication.episodeId,
          generation: publication.generation,
          annotationId: annotation.id,
          characterCardId: pov.cardId,
          characterSubjectId: pov.subjectId,
          claim: cloneJson(cognition.claim),
          ...(epistemicMeta ? { epistemicMeta } : {}),
          sourceVersions: [
            ...sources,
            atlasSourceRef(publication.product),
            atlasSourceRef(scope.context.t.ordinalDomainRef.registrationSource),
          ],
        });
      }
  }
  const assertCurrent = async () => {
    work.charge('sourceReads');
    if (
      identityHash !==
      nativeSourceHash(
        readQualifiedReadContextFacts(scope.host.projectDir)?.characterSubjects ?? [],
      )
    )
      throw new Error('atlas-cognition-identity-changed');
    for (const [id, hash] of claims) {
      work.charge('sourceReads');
      if (nativeSourceHash(getWorldSubject(scope.projectId, id)) !== hash)
        throw new Error('atlas-cognition-claim-subject-changed');
    }
    await input.assertOriginal();
    actual.assertCurrent();
    actual.assertSourcesCurrent();
    work.signal.throwIfAborted();
  };
  await assertCurrent();
  return {
    async fields(
      workspace: AtlasWorkspace,
      selected: ReadScope,
    ): Promise<AcceptedAtlasBeliefField[]> {
      await assertCurrent();
      if (pov.kind !== 'character' || workspace.projectId !== scope.projectId) return [];
      const cards = work.read(() =>
        assetCardsSchema.parse(
          readNativeChapterProjectDocumentWithShaReadonly(scope.host.projectDir).doc.asset_cards ??
            [],
        ),
      );
      const fields: AcceptedAtlasBeliefField[] = [];
      for (const object of Object.values(workspace.objects)) {
        work.charge('visitedNodes');
        if (
          object.adoption !== 'adopted' ||
          !object.locationId ||
          (selected.domainId && object.domainId !== selected.domainId) ||
          (selected.floorId && object.floorId !== selected.floorId) ||
          (selected.objectIds && !selected.objectIds.includes(object.objectId))
        )
          continue;
        if (
          selected.mapId &&
          !Object.values(workspace.features).some((feature) => {
            work.charge('visitedNodes');
            return feature.mapId === selected.mapId && feature.objectId === object.objectId;
          })
        )
          continue;
        if (
          !cards.some((card) => {
            work.charge('visitedNodes');
            return (
              card.id === object.locationId &&
              card.type === 'location' &&
              card.status !== 'deprecated'
            );
          })
        )
          continue;
        const grouped = new Map<
          string,
          {
            valid: boolean;
            matches: AcceptedCognitionFact[];
            value?: AtlasBeliefField['value'];
            winningTier?: EpistemicAcquisitionTier;
            conflictRumors: AcceptedCognitionConflictRumor[];
          }
        >();
        let malformed = false;
        for (const ref of object.sourceRefs) {
          work.charge('visitedNodes');
          if (ref.authority !== 'closure:atlas-cognition') continue;
          const parsed = bindingSchema.safeParse(ref);
          if (!parsed.success) {
            malformed = true;
            break;
          }
          const { payload } = parsed.data,
            field = payload.target.field.key;
          const group = grouped.get(field) ?? {
            valid: true,
            matches: [],
            conflictRumors: [],
          };
          grouped.set(field, group);
          const matches = facts.filter((fact) => {
            work.charge('visitedNodes');
            return (
              fact.episodeId === payload.episodeId &&
              fact.annotationId === parsed.data.id &&
              payload.annotationId === parsed.data.id &&
              String(fact.generation) === parsed.data.revision &&
              stableStringify(fact.claim) === stableStringify(payload.claim)
            );
          });
          const subject = work.read(() =>
            getWorldSubject(scope.projectId, payload.claim.subjectId),
          );
          const resolution =
            matches.length === 1
              ? resolveAcceptedCognitionGroupConflict(matches[0], facts, () =>
                  work.charge('visitedNodes'),
                )
              : {
                  hasUnresolvedConflict: facts.some((fact) => {
                    work.charge('visitedNodes');
                    return (
                      fact.claim.subjectId === payload.claim.subjectId &&
                      fact.claim.path === payload.claim.path &&
                      stableStringify(fact.claim.value) !== stableStringify(payload.claim.value)
                    );
                  }),
                  conflictRumors: [],
                };
          if (
            resolution.hasUnresolvedConflict ||
            payload.target.id !== object.objectId ||
            matches.length !== 1 ||
            subject?.sourceCardId !== object.locationId ||
            !object.properties ||
            !Object.hasOwn(object.properties, field) ||
            stableStringify(object.properties[field]) !== stableStringify(payload.claim.value)
          ) {
            group.valid = false;
            continue;
          }
          if (
            group.value !== undefined &&
            stableStringify(group.value) !== stableStringify(payload.claim.value)
          )
            group.valid = false;
          group.value = cloneJson(object.properties[field]);
          group.matches.push(matches[0]);
          if (resolution.winningTier && !group.winningTier)
            group.winningTier = resolution.winningTier;
          for (const rumor of resolution.conflictRumors) {
            const dup = group.conflictRumors.some(
              (existing) =>
                existing.episodeId === rumor.episodeId &&
                existing.generation === rumor.generation &&
                existing.annotationId === rumor.annotationId,
            );
            if (!dup) group.conflictRumors.push(rumor);
          }
        }
        if (malformed) continue;
        for (const [field, group] of grouped)
          if (group.valid && group.matches.length && group.value !== undefined) {
            fields.push({
              target: { collection: 'objects', id: object.objectId, locationId: object.locationId },
              field: { kind: 'property', key: field },
              value: group.value,
              domain: 'character-belief',
              sourceVersions: group.matches.flatMap((fact) => fact.sourceVersions),
              ...(group.conflictRumors.length > 0
                ? {
                    ...(group.winningTier ? { acquisitionTier: group.winningTier } : {}),
                    conflictRumors: group.conflictRumors,
                  }
                : {}),
            });
          }
      }
      await assertCurrent();
      return fields;
    },
    assertCurrent,
  };
}
