import { z } from 'zod';
import {
  chapterReadEligibility,
  sameReadOrdinalDomain,
  worldPatchInputSchema,
  type ReadOrdinalDomainRef,
  type SourceRef,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { withSettledAbortScope } from '../db/archiveGuardAbortScope';
import type { NarrativeReadScope, NarrativeReadWork } from '../db/narrativeReadQualification';
import { latestPublishedWorldGeneration } from '../db/worldStateRepository';
import { readPackageBOrdinalDomainRegistrations } from '../narrativeTime/packageBOrdinalDomains';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { PiNativeSourceUpdatePublication } from '../runtime/piDurable/dialogueHost';
export interface AcceptedPatchTimeWork extends NarrativeReadWork {
  readonly signal: AbortSignal;
  read<T>(read: () => T): T;
}
export class AcceptedPatchTimeUnavailable extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
import type { WorldFieldGenerationWitness } from '@closure/shared-contracts/contracts/world-field-evidence';

export type AcceptedPublicationReader = (
  selector: { expectedSource: SourceRef; episodeId: string; generation: number },
  original: { signal: AbortSignal; assertCurrent(): Promise<void>; work: NarrativeReadWork },
  finalRead: (assertCurrent: () => void, assertSourcesCurrent: () => void) => void,
) => Promise<PiNativeSourceUpdatePublication>;

export interface ActualTimeWitness {
  episodeId: string;
  generation: number;
  annotationId: string;
  patchId: string;
}
export interface ActualPatchTime {
  patchId: string;
  ordinalDomainRef: ReadOrdinalDomainRef;
  point: string;
  witness: ActualTimeWitness;
}
export interface ActualTimeRead {
  readonly scope: NarrativeReadScope;
  readonly generations: ReadonlyMap<string, WorldFieldGenerationWitness>;
  times: readonly ActualPatchTime[];
  readonly publications: ReadonlyMap<string, PiNativeSourceUpdatePublication>;
  gap: boolean;
  assertCurrent(): void;
  assertSourcesCurrent(): void;
}

const bindingSchema = z
  .object({
    sliceId: z.string(),
    patchIndex: z.number().int().nonnegative(),
    patchId: z.string(),
    inputSha256: z.string(),
    publishedSha256: z.string(),
  })
  .strict();
const resultSchema = z
  .object({
    metadata: z.object({ nativeWorldPatchBindings: z.array(bindingSchema).max(512) }).passthrough(),
  })
  .passthrough();
const rowSchema = z.object({
  id: z.string(),
  sliceId: z.string(),
  episodeId: z.string(),
  subjectId: z.string(),
  path: z.string(),
  op: z.string(),
  value: z.string().nullable(),
  axis: z.string().nullable(),
  summary: z.string().nullable(),
  evidenceSceneId: z.string().nullable(),
});

/** Concrete source-only read over the existing completed native publisher. No
 * returned annotation/bundle is accepted until original/receipt/current row and
 * actual registered domain/span qualifications have all been reopened. */
export async function readAcceptedPatchTimes(input: {
  scope: NarrativeReadScope;
  work: AcceptedPatchTimeWork;
  readAcceptedPublication: AcceptedPublicationReader;
  assertOriginal(): Promise<void>;
  /** Optional publication window; it only narrows members of the existing native scope. */
  publicationEpisodeId?: string;
}): Promise<ActualTimeRead> {
  const { scope, work, readAcceptedPublication, assertOriginal } = input;
  work.signal.throwIfAborted();
  const registration = work.read(() =>
    readPackageBOrdinalDomainRegistrations(scope.host.projectDir),
  );
  work.signal.throwIfAborted();
  const guards: { current(): void; sources(): void }[] = [];
  const times = new Map<string, ActualPatchTime>(),
    conflicts = new Set<string>();
  const generations = new Map<string, WorldFieldGenerationWitness>();
  const publications = new Map<string, PiNativeSourceUpdatePublication>();
  let gap = false;
  for (const chapter of scope.chapters.values()) {
    work.charge('sourceReads');
    if (
      input.publicationEpisodeId !== undefined &&
      chapter.episodeId !== input.publicationEpisodeId
    )
      continue;
    const ordinal = scope.context.presentationOrder.orderedEpisodeIds.indexOf(chapter.episodeId);
    if (chapter.targetPreEdit || !chapterReadEligibility(scope.context.h, ordinal).eligible)
      continue;
    const generation = work.read(() =>
      latestPublishedWorldGeneration(scope.projectId, chapter.episodeId),
    );
    if (
      !generation?.basis ||
      generation.recipe?.taskType !== 'extraction' ||
      generation.recipe.detail?.purpose !== 'source-update'
    ) {
      gap = true;
      continue;
    }
    let guard: { current(): void; sources(): void } | undefined;
    const publication = await withSettledAbortScope(work.signal, (scopedSignal) =>
      readAcceptedPublication(
        {
          expectedSource: registration.source,
          episodeId: chapter.episodeId,
          generation: generation.generation,
        },
        {
          signal: scopedSignal,
          assertCurrent: assertOriginal,
          work: {
            get remaining() {
              return work.remaining;
            },
            charge: (kind) => {
              scopedSignal.throwIfAborted();
              if (work.chargeArchive) work.chargeArchive(kind);
              else work.charge(kind);
            },
            ...(work.chargeArchive ? { chargeArchive: (k) => work.chargeArchive!(k) } : {}),
          },
        },
        (current, sources) => {
          guard = { current, sources };
        },
      ),
    );
    if (!guard) throw new AcceptedPatchTimeUnavailable('native-final-guard-missing');
    guards.push(guard);
    publications.set(chapter.episodeId, publication);
    // The generic whole-generation reader deliberately refuses project/config
    // dependencies as disclosure evidence. This branch admits only exact
    // source-span/patch targets from the real accepted publisher below; its
    // metadata dependencies never make the whole generation/author body readable.
    generations.set(chapter.episodeId, {
      episodeId: chapter.episodeId,
      generation: generation.generation,
      sourceRef: publication.product,
      basis: generation.basis,
    });
    const annotations =
      publication.sourceAnnotations?.filter(
        (item) => item.worldPatchTime || item.worldPatch?.time,
      ) ?? [];
    if (!annotations.length) {
      gap = true;
      continue;
    }
    const result = work.read(() =>
      withNativeReadonlySnapshot(scope.host.projectDir, (tx) =>
        tx.getSync<{ result_json: string }>(
          'SELECT result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
          publication.publication.occurrenceKey,
        ),
      ),
    );
    if (!result)
      throw new AcceptedPatchTimeUnavailable('actual-time-publication-receipt-unavailable');
    const bindings = resultSchema.parse(JSON.parse(result.result_json)).metadata
      .nativeWorldPatchBindings;
    for (const _binding of bindings) work.charge('sourceReads');
    for (const annotation of annotations) {
      work.charge('sourceReads');
      const { target, time } = annotation.worldPatchTime ?? annotation.worldPatch!;
      if (!time) {
        gap = true;
        continue;
      }
      const binding = bindings.find(
        (item) =>
          item.sliceId === target.sliceId &&
          item.patchIndex === target.patchIndex &&
          item.inputSha256 === target.inputSha256,
      );
      if (!binding)
        throw new AcceptedPatchTimeUnavailable('actual-time-original-patch-binding-changed');
      const sql = `SELECT p.id,p.slice_id AS sliceId,s.episode_id AS episodeId,p.subject_id AS subjectId,p.path,p.op,p.value,p.axis,p.summary,p.evidence_scene_id AS evidenceSceneId
        FROM closure_world_patch p JOIN closure_world_slice s ON s.project_id=p.project_id AND s.id=p.slice_id
        WHERE p.project_id=? AND p.id=? AND p.source='derived'`;
      const args = [scope.projectId, binding.patchId];
      const rows = z.array(rowSchema).parse(
        work.read(() =>
          getDb()
            .prepare(sql)
            .all(...args),
        ),
      );
      scope.pinWorldSelection(sql, args, rows);
      const row = rows[0];
      if (
        rows.length !== 1 ||
        row.sliceId !== binding.sliceId ||
        row.episodeId !== publication.episodeId
      )
        throw new AcceptedPatchTimeUnavailable('actual-time-published-patch-membership-changed');
      const patch = worldPatchInputSchema.parse({
        subjectId: row.subjectId,
        path: row.path,
        op: row.op,
        ...(row.value === null ? {} : { value: JSON.parse(row.value) }),
        ...(row.axis === null ? {} : { axis: row.axis }),
        ...(row.summary === null ? {} : { summary: row.summary }),
        ...(row.evidenceSceneId === null ? {} : { evidenceSceneId: row.evidenceSceneId }),
      });
      if (nativeSourceHash(patch) !== binding.publishedSha256)
        throw new AcceptedPatchTimeUnavailable('actual-time-published-patch-changed');
      const domain = registration.registrations.find(
        (ref) =>
          ref.workId === time.domain.workId &&
          ref.domainId === time.domain.domainId &&
          ref.revision === time.domain.revision,
      );
      if (
        !domain ||
        time.calendar ||
        time.original.precision !== 'ordinal' ||
        time.value.kind !== 'exact' ||
        time.value.quantum !== '1'
      ) {
        gap = true;
        continue;
      }
      const next: ActualPatchTime = {
        patchId: row.id,
        ordinalDomainRef: domain,
        point: time.value.tick,
        witness: {
          episodeId: publication.episodeId,
          generation: publication.generation,
          annotationId: annotation.id,
          patchId: row.id,
        },
      };
      const prior = times.get(row.id);
      if (conflicts.has(row.id)) continue;
      if (
        prior &&
        (!sameReadOrdinalDomain(prior.ordinalDomainRef, domain) || prior.point !== next.point)
      ) {
        times.delete(row.id);
        conflicts.add(row.id);
        gap = true;
      } else times.set(row.id, next);
    }
  }
  const assertSourcesCurrent = () => {
    work.chargeArchive?.('sourceReads');
    registration.assertSourcesCurrent();
    for (const guard of guards) guard.sources();
    scope.assertArchiveSourcesCurrent();
  };
  const assertCurrent = () => {
    work.read(registration.assertSourcesCurrent);
    for (const guard of guards) guard.current();
    scope.assertSourcesCurrent();
  };
  return {
    scope,
    generations,
    publications,
    times: [...times.values()],
    gap,
    assertCurrent,
    assertSourcesCurrent,
  };
}
