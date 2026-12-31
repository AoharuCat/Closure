import {
  DEFAULT_WORLD_READ_MAX_PATCHES,
  worldPatchSchema,
  worldSliceSchema,
  worldSimPatchSchema,
  mergeEffectiveWorldOverlays,
  sameSourceRevision,
  sameReadOrdinalDomain,
  chapterReadEligibility,
  type QualifiedEffectiveWorldView,
  type WorldPatch,
  type WorldSimPatch,
  type WorldSlice,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { latestPublishedWorldGeneration, readWorldSourceProjection } from './worldStateRepository';
import { decodeEpistemicMetaJson } from '@closure/storage-engine/db/worldPatchEpistemicCodec';
import { supersedeUndercurrentByAmendments } from './worldSimV2Repository';
import { observeSourceLive } from '../fs/sourceObserver';
import {
  worldFieldClaimSchema,
  type WorldFieldGenerationWitness,
} from '@closure/shared-contracts/contracts/world-field-evidence';
import { resolveReadCharacterSubject } from '@closure/storage-engine/db/retrievalIdentity';
import { NarrativeReadScope } from './narrativeReadQualification';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import type { GraphActualTimeRead } from '../characterGraph/actualTime';

export { DEFAULT_WORLD_READ_MAX_PATCHES };
export const MAX_WORLD_READ_PATCHES_CAP = 65536;

/** Read folded checkpoint patch allowance to lift long-novel scan ceilings without relaxing H/T SQL guards. */
function readCheckpointFoldedAllowance(
  projectId: string,
  at: number | undefined,
  subjectIds?: readonly string[],
): number {
  try {
    const db = getDb();
    const hasSubjectFilter = Boolean(subjectIds && subjectIds.length > 0);
    const timeClause = at !== undefined ? ' AND at_story_time <= ?' : '';
    const subjectClause = hasSubjectFilter
      ? ' AND subject_id IN (SELECT value FROM json_each(?))'
      : '';
    const bindings: Array<string | number> = [
      projectId,
      ...(at !== undefined ? [at] : []),
      ...(hasSubjectFilter ? [JSON.stringify(subjectIds)] : []),
    ];
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(max_folded), 0) AS total
         FROM (
           SELECT MAX(patch_count_folded) AS max_folded
           FROM closure_world_checkpoint
           WHERE project_id = ?${timeClause}${subjectClause}
           GROUP BY subject_id
         )`,
      )
      .get(...bindings) as { total?: number } | undefined;
    return typeof row?.total === 'number' && Number.isFinite(row.total) && row.total > 0
      ? Math.floor(row.total)
      : 0;
  } catch {
    return 0;
  }
}

export function resolveEffectiveMaxPatches(
  requestedMaxPatches: number | undefined,
  checkpointFoldedCount = 0,
): number | undefined {
  if (requestedMaxPatches === undefined) return undefined;
  if (requestedMaxPatches < DEFAULT_WORLD_READ_MAX_PATCHES || checkpointFoldedCount <= 0) {
    return requestedMaxPatches;
  }
  return Math.min(MAX_WORLD_READ_PATCHES_CAP, requestedMaxPatches + checkpointFoldedCount);
}

const qualifiedReadPatchSchema = worldPatchSchema.extend({
  path: worldFieldClaimSchema.shape.patch.shape.path,
});

function parseQualifiedPatchRow(
  row: Record<string, unknown>,
  excludeEpisodeId = false,
): WorldPatch {
  const clean = Object.fromEntries(
    Object.entries(row).filter(
      ([k, v]) =>
        v !== null && k !== 'epistemicMetaJson' && (!excludeEpisodeId || k !== 'episodeId'),
    ),
  );
  const epistemicMeta = decodeEpistemicMetaJson(row.epistemicMetaJson);
  return qualifiedReadPatchSchema.parse({
    ...clean,
    ...(epistemicMeta ? { epistemicMeta } : {}),
    value: row.value === null ? undefined : JSON.parse(String(row.value)),
  });
}

interface QualifiedWorldReadOptions {
  at?: number;
  subjectIds?: readonly string[];
  relatedSubjectIds?: readonly string[];
  excludePatchIds?: readonly string[];
  axis?: WorldPatch['axis'];
  type?: string;
  maxPatches?: number;
  allowPartial?: boolean;
  attrs?: readonly string[];
  captureProjection?: true;
  scope?: NarrativeReadScope;
  actualTime?: GraphActualTimeRead;
  /** Main's registered character cards; candidate membership grants no source authority. */
  characterRelations?: { cardIds: readonly string[] };
  /** Wave 7 M6: return scoped causal amendment patches separately in `amendmentOverlay` without admitting them into `patches` or `fieldEvidence`. */
  includeAmendmentOverlay?: boolean;
}
export interface QualifiedWorldReadResult {
  scope: NarrativeReadScope;
  at: number | undefined;
  patches: WorldPatch[];
  slices: WorldSlice[];
  patchWitnesses: Map<string, WorldFieldGenerationWitness>;
  sourceProjection: ReturnType<typeof readWorldSourceProjection> | undefined;
  diagnostics: NarrativeReadScope['diagnostics'];
  truncated: boolean;
  completeness: 'partial-unverified' | 'qualified-sources';
  domain: 'character-belief' | 'author-reference' | 'published-source-projection';
  amendmentOverlay?: WorldPatch[];
}
export interface QualifiedWorldAmendmentOverlayResult {
  scope: NarrativeReadScope;
  at: number | undefined;
  amendmentOverlay: WorldPatch[];
  domain: QualifiedWorldReadResult['domain'];
}

/** Exact subject/card bridges only, shared by character seeds and patch selection. */
export function readCharacterRelationSubjectIds(
  scope: NarrativeReadScope,
  cardIds: readonly string[],
): string[] {
  const sql = `SELECT sub.id FROM closure_world_subject sub
    WHERE sub.project_id=? AND sub.type='character' AND sub.source_card_id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM closure_world_subject other WHERE other.project_id=sub.project_id
        AND other.source_card_id=sub.source_card_id AND other.id<>sub.id)
    ORDER BY sub.id`;
  const bindings = [scope.projectId, JSON.stringify(cardIds)];
  scope.work?.charge('sourceReads');
  const rows = getDb()
    .prepare(sql)
    .all(...bindings) as Array<{ id: string }>;
  scope.pinWorldSelection(sql, bindings, rows);
  return rows.map((row) => row.id);
}

interface RequestedWorldPatchFilter {
  requested: string[];
  requestedBindings: Array<string | number>;
  characterRelationActualPatchIds: string[] | undefined;
  actualMembership: { condition: number; binding: number } | undefined;
  actualFieldHistory: { condition: number; binding: number; gapSql: string } | undefined;
  actualRelatedHistory: { condition: number; binding: number; gapSql: string } | undefined;
  knownEpisodes: Set<string>;
  knownOutsideH: string[];
}

function buildRequestedWorldPatchFilter(
  projectId: string,
  scope: NarrativeReadScope,
  read: <T>(query: () => T) => T,
  options: QualifiedWorldReadOptions,
  actualTime: GraphActualTimeRead | undefined,
  timeBindings: ReadonlyArray<number>,
): RequestedWorldPatchFilter {
  const requested = ['p.project_id = ?'];
  const requestedBindings: Array<string | number> = [projectId];
  if (options.attrs?.length) {
    requested.push(
      "(p.path = '' OR replace(replace(substr(p.path,2,CASE WHEN instr(substr(p.path,2),'/')=0 THEN length(p.path) ELSE instr(substr(p.path,2),'/')-1 END),'~1','/'),'~0','~') IN (SELECT value FROM json_each(?)))",
    );
    requestedBindings.push(JSON.stringify(options.attrs));
  }
  if (options.type) {
    requested.push(
      'EXISTS (SELECT 1 FROM closure_world_subject sub WHERE sub.project_id=p.project_id AND sub.id=p.subject_id AND sub.type=?)',
    );
    requestedBindings.push(options.type);
  }
  if (options.axis) {
    requested.push('p.axis = ?');
    requestedBindings.push(options.axis);
  }
  if (options.subjectIds) {
    requested.push('p.subject_id IN (SELECT value FROM json_each(?))');
    requestedBindings.push(JSON.stringify(options.subjectIds));
  }
  if (options.excludePatchIds?.length) {
    requested.push('p.id NOT IN (SELECT value FROM json_each(?))');
    requestedBindings.push(JSON.stringify(options.excludePatchIds));
  }
  let characterRelationActualPatchIds: string[] | undefined;
  let actualMembership: { condition: number; binding: number } | undefined;
  let actualFieldHistory: { condition: number; binding: number; gapSql: string } | undefined;
  let actualRelatedHistory: { condition: number; binding: number; gapSql: string } | undefined;
  if (options.characterRelations) {
    const subjectIds = readCharacterRelationSubjectIds(scope, options.characterRelations.cardIds);
    const episodes = [...scope.chapters.values()]
      .filter((chapter) => !chapter.targetPreEdit)
      .map((chapter) => chapter.episodeId);
    const selectedTime = scope.context.t;
    const actualPatchIds =
      actualTime && selectedTime.kind === 'actual-ordinal-bound'
        ? actualTime.times
            .filter(
              (time) =>
                sameReadOrdinalDomain(time.ordinalDomainRef, selectedTime.ordinalDomainRef) &&
                BigInt(time.point) <= BigInt(selectedTime.point),
            )
            .map((time) => time.patchId)
        : undefined;
    characterRelationActualPatchIds = actualPatchIds;
    requested.push('p.subject_id IN (SELECT value FROM json_each(?))');
    requestedBindings.push(JSON.stringify(subjectIds));
    if (actualPatchIds) {
      actualMembership = { condition: requested.length, binding: requestedBindings.length };
      requested.push('p.id IN (SELECT value FROM json_each(?))');
      requestedBindings.push(JSON.stringify(actualPatchIds));
    }
    const fieldHistory = (
      timeCondition: string,
    ) => `EXISTS (SELECT 1 FROM closure_world_patch relation JOIN closure_world_slice rs
      ON rs.project_id=relation.project_id AND rs.id=relation.slice_id
      WHERE relation.project_id=p.project_id AND relation.subject_id=p.subject_id
        AND relation.axis=p.axis AND relation.path=p.path AND relation.source='derived'
        AND rs.episode_id IN (SELECT value FROM json_each(?))
        ${timeCondition}
        AND EXISTS (SELECT 1 FROM json_tree(CASE WHEN json_valid(relation.value) THEN relation.value ELSE 'null' END) ref
          WHERE ref.type='text' AND ref.value IN (SELECT value FROM json_each(?))))`;
    if (actualPatchIds)
      actualFieldHistory = {
        condition: requested.length,
        binding: requestedBindings.length + 1,
        gapSql: fieldHistory(''),
      };
    requested.push(
      fieldHistory(
        actualPatchIds
          ? 'AND relation.id IN (SELECT value FROM json_each(?))'
          : timeBindings.length > 0
            ? 'AND rs.story_time <= ?'
            : '',
      ),
    );
    requestedBindings.push(
      JSON.stringify(episodes),
      ...(actualPatchIds ? [JSON.stringify(actualPatchIds)] : timeBindings),
      JSON.stringify(subjectIds.map((id) => `subject://${id}`)),
    );
  }
  if (options.relatedSubjectIds) {
    const relatedHistory = (
      timeCondition: string,
    ) => `(p.subject_id IN (SELECT value FROM json_each(?)) OR EXISTS (
      SELECT 1 FROM closure_world_patch linked JOIN closure_world_slice ls
        ON ls.project_id=linked.project_id AND ls.id=linked.slice_id
      WHERE linked.project_id=p.project_id AND linked.subject_id=p.subject_id
        AND linked.path=p.path AND linked.axis=p.axis AND linked.source='derived'
        ${timeCondition} AND ls.episode_id IN (SELECT value FROM json_each(?))
        AND EXISTS (SELECT 1 FROM json_tree(CASE WHEN json_valid(linked.value) THEN linked.value ELSE 'null' END) ref
          WHERE ref.type='text' AND ref.value IN (SELECT value FROM json_each(?)))))`;
    if (characterRelationActualPatchIds)
      actualRelatedHistory = {
        condition: requested.length,
        binding: requestedBindings.length + 1,
        gapSql: relatedHistory(''),
      };
    requested.push(
      relatedHistory(
        actualTime
          ? characterRelationActualPatchIds
            ? 'AND linked.id IN (SELECT value FROM json_each(?))'
            : ''
          : timeBindings.length > 0
            ? 'AND ls.story_time <= ?'
            : '',
      ),
    );
    requestedBindings.push(
      JSON.stringify(options.relatedSubjectIds),
      ...(characterRelationActualPatchIds
        ? [JSON.stringify(characterRelationActualPatchIds)]
        : timeBindings),
      JSON.stringify(
        [...scope.chapters.values()]
          .filter((chapter) => !chapter.targetPreEdit)
          .map((chapter) => chapter.episodeId),
      ),
      JSON.stringify(options.relatedSubjectIds.map((id) => `subject://${id}`)),
    );
  }
  if (scope.context.pov.kind === 'character') {
    const pov = scope.context.pov;
    if (
      !pov.cardId ||
      read(() => resolveReadCharacterSubject(projectId, pov.cardId!)) !== pov.subjectId
    )
      throw new Error('character-subject-ambiguous-or-missing');
    const bridgeSql =
      'SELECT id FROM closure_world_subject WHERE project_id=? AND source_card_id=? LIMIT 2';
    const bridgeBindings = [projectId, pov.cardId];
    scope.pinWorldSelection(
      bridgeSql,
      bridgeBindings,
      read(() =>
        getDb()
          .prepare(bridgeSql)
          .all(...bridgeBindings),
      ),
    );
    requested.push("p.subject_id = ? AND p.axis = 'cognitive'");
    requestedBindings.push(pov.subjectId);
  }
  const knownEpisodes = new Set(scope.context.presentationOrder.orderedEpisodeIds);
  const knownOutsideH = scope.context.presentationOrder.orderedEpisodeIds.filter(
    (_episode, ordinal) => {
      const eligible = chapterReadEligibility(scope.context.h, ordinal);
      return !eligible.eligible || eligible.targetPreEdit;
    },
  );
  return {
    requested,
    requestedBindings,
    characterRelationActualPatchIds,
    actualMembership,
    actualFieldHistory,
    actualRelatedHistory,
    knownEpisodes,
    knownOutsideH,
  };
}

function resolveReadDomain(scope: NarrativeReadScope): QualifiedWorldReadResult['domain'] {
  return scope.context.pov.kind === 'character'
    ? 'character-belief'
    : scope.planning
      ? 'author-reference'
      : 'published-source-projection';
}

function isWholeBookAuthorPlanUnknownTime(scope: NarrativeReadScope): boolean {
  return (
    scope.context.t.kind === 'unknown' &&
    scope.context.pov.kind === 'author' &&
    scope.context.h.kind === 'whole-book-author-plan'
  );
}

async function resolveQualifiedOverlayScope(
  projectId: string,
  host: ToolHandlerContext,
  options: QualifiedWorldReadOptions,
) {
  const scope = options.scope ?? (await NarrativeReadScope.open(projectId, host));
  if (scope.projectId !== projectId || scope.host !== host)
    throw new Error('world-read-scope-mismatch');
  const actualTime = options.actualTime;
  if (
    actualTime &&
    (actualTime.scope !== scope ||
      scope.context.t.kind !== 'actual-ordinal-bound' ||
      options.at !== undefined)
  )
    throw new Error('read-context-actual-time-mismatch');
  if (actualTime || scope.context.t.kind === 'actual-ordinal-bound') {
    await scope.revalidate();
    return { scope, skipActualTime: true, at: undefined as number | undefined };
  }
  if (scope.context.t.kind !== 'ordinal-bound' && !isWholeBookAuthorPlanUnknownTime(scope))
    throw new Error('read-context-t-unknown');
  const at =
    scope.context.t.kind === 'ordinal-bound'
      ? Math.min(options.at ?? scope.context.t.ceiling, scope.context.t.ceiling)
      : options.at;
  return { scope, skipActualTime: false, at };
}

async function collectScopedAmendmentOverlay(params: {
  scope: NarrativeReadScope;
  host: ToolHandlerContext;
  at: number | undefined;
  requested: readonly string[];
  requestedBindings: ReadonlyArray<string | number>;
  knownEpisodes: ReadonlySet<string>;
  knownOutsideH: readonly string[];
  eligibleSlices?: ReadonlySet<string>;
  episodeEligibility?: Map<string, boolean>;
  maxPatches?: number;
}): Promise<WorldPatch[]> {
  const {
    scope,
    host,
    at,
    requested,
    requestedBindings,
    knownEpisodes,
    knownOutsideH,
    eligibleSlices,
  } = params;
  if (scope.context.t.kind === 'actual-ordinal-bound') return [];

  const db = getDb();
  const work = scope.work;
  const read = <T>(query: () => T): T => (work?.charge('sourceReads'), query());
  const knownOutsideHSet = new Set(knownOutsideH);
  const episodeEligibility = params.episodeEligibility ?? new Map<string, boolean>();
  const chapterEpisodes = new Set(
    [...scope.chapters.values()]
      .filter((chapter) => !chapter.targetPreEdit)
      .map((chapter) => chapter.episodeId),
  );

  const patchLimit = work
    ? Math.max(
        1,
        Math.min(
          params.maxPatches ?? DEFAULT_WORLD_READ_MAX_PATCHES,
          Math.max(1, work.remaining - 1),
        ),
      )
    : params.maxPatches;
  const sql = `SELECT p.id, p.slice_id AS sliceId, p.subject_id AS subjectId, p.path, p.op, p.value,
      p.axis, p.source, p.summary, p.evidence_scene_id AS evidenceSceneId, p.epistemic_meta_json AS epistemicMetaJson,
      s.story_time AS storyTime, s.episode_id AS episodeId
    FROM closure_world_patch p JOIN closure_world_slice s ON s.project_id=p.project_id AND s.id=p.slice_id
    WHERE ${requested.join(' AND ')}${at !== undefined ? ' AND s.story_time <= ?' : ''} AND p.source = 'amendment'
    ORDER BY s.story_time ASC, p.rowid ASC${patchLimit ? ' LIMIT ?' : ''}`;
  const bindings: Array<string | number> = [
    ...requestedBindings,
    ...(at !== undefined ? [at] : []),
    ...(patchLimit ? [patchLimit] : []),
  ];
  const rows = read(() => db.prepare(sql).all(...bindings)) as Array<Record<string, unknown>>;

  const admitted: WorldPatch[] = [];
  for (const row of rows) {
    work?.charge('sourceReads');
    host.abort.throwIfAborted();
    const epId =
      typeof row.episodeId === 'string' && row.episodeId.length > 0 ? row.episodeId : null;
    if (epId !== null) {
      if (knownOutsideHSet.has(epId) || !knownEpisodes.has(epId)) continue;
      if (!eligibleSlices?.has(String(row.sliceId))) {
        let eligible = episodeEligibility.get(epId);
        if (eligible === undefined) {
          eligible = chapterEpisodes.has(epId) ? await scope.qualifyEpisode(epId) : false;
          episodeEligibility.set(epId, eligible);
        }
        if (!eligible) continue;
      }
    }
    admitted.push(parseQualifiedPatchRow(row, true));
  }
  return admitted;
}

/** Read H/as-of-T/POV-scoped amendment overlay without altering derived read purity. */
export async function readQualifiedWorldAmendmentOverlay(
  projectId: string,
  host: ToolHandlerContext,
  options: QualifiedWorldReadOptions = {},
): Promise<QualifiedWorldAmendmentOverlayResult> {
  const { scope, skipActualTime, at } = await resolveQualifiedOverlayScope(
    projectId,
    host,
    options,
  );
  if (skipActualTime)
    return { scope, at: undefined, amendmentOverlay: [], domain: resolveReadDomain(scope) };
  const filter = buildRequestedWorldPatchFilter(
    projectId,
    scope,
    (q) => (scope.work?.charge('sourceReads'), q()),
    options,
    undefined,
    at !== undefined ? [at] : [],
  );
  const amendmentOverlay = await collectScopedAmendmentOverlay({
    scope,
    host,
    at,
    requested: filter.requested,
    requestedBindings: filter.requestedBindings,
    knownEpisodes: filter.knownEpisodes,
    knownOutsideH: filter.knownOutsideH,
    maxPatches: options.maxPatches,
  });
  await scope.revalidate();
  return { scope, at, amendmentOverlay, domain: resolveReadDomain(scope) };
}

/** Qualify source generations before hydration/reduction; no checkpoint may carry a wider history. */
export async function readQualifiedWorld(
  projectId: string,
  host: ToolHandlerContext,
  options: QualifiedWorldReadOptions = {},
): Promise<QualifiedWorldReadResult> {
  const scope = options.scope ?? (await NarrativeReadScope.open(projectId, host));
  const work = scope.work;
  const read = <T>(query: () => T): T => (work?.charge('sourceReads'), query());
  if (scope.projectId !== projectId || scope.host !== host)
    throw new Error('world-read-scope-mismatch');
  const actualTime = options.actualTime;
  const allowUnboundedAuthorPlan = !actualTime && isWholeBookAuthorPlanUnknownTime(scope);
  if (
    scope.context.t.kind !== 'ordinal-bound' &&
    !(actualTime && scope.context.t.kind === 'actual-ordinal-bound') &&
    !allowUnboundedAuthorPlan
  )
    throw new Error('read-context-t-unknown');
  if (
    actualTime &&
    (actualTime.scope !== scope ||
      scope.context.t.kind !== 'actual-ordinal-bound' ||
      options.at !== undefined)
  )
    throw new Error('read-context-actual-time-mismatch');
  const at =
    scope.context.t.kind === 'ordinal-bound'
      ? Math.min(options.at ?? scope.context.t.ceiling, scope.context.t.ceiling)
      : allowUnboundedAuthorPlan
        ? options.at
        : undefined;
  const hasUpperStoryTimeBound = at !== undefined;
  const timeBindings = hasUpperStoryTimeBound ? [at] : [];
  // Capture after genuine scope opening and before any candidate membership SQL.
  const sourceProjection = options.captureProjection
    ? readWorldSourceProjection(projectId)
    : undefined;
  const checkpointFolded =
    options.maxPatches !== undefined && options.maxPatches >= DEFAULT_WORLD_READ_MAX_PATCHES
      ? readCheckpointFoldedAllowance(projectId, at, options.subjectIds)
      : 0;
  const effectiveMaxPatches = resolveEffectiveMaxPatches(options.maxPatches, checkpointFolded);
  const sourceWorkCap = work
    ? Math.max(
        1,
        Math.min(effectiveMaxPatches ?? DEFAULT_WORLD_READ_MAX_PATCHES, work.remaining - 1),
      )
    : effectiveMaxPatches === undefined
      ? undefined
      : Math.min(MAX_WORLD_READ_PATCHES_CAP, Math.max(128, effectiveMaxPatches * 4));
  const {
    requested,
    requestedBindings,
    characterRelationActualPatchIds,
    actualMembership,
    actualFieldHistory,
    actualRelatedHistory,
    knownEpisodes,
    knownOutsideH,
  } = buildRequestedWorldPatchFilter(projectId, scope, read, options, actualTime, timeBindings);
  // Candidate predicates precede the actual source-work limit, but confer no
  // qualification: each selected episode still replays its complete source closure.
  const narrowed = requested.length > 1;
  const derivedCandidateClause = options.includeAmendmentOverlay
    ? ` AND EXISTS (SELECT 1 FROM closure_world_patch p WHERE p.project_id=s.project_id AND p.slice_id=s.id AND p.source='derived'${narrowed ? ` AND ${requested.join(' AND ')}` : ''})`
    : narrowed
      ? ` AND EXISTS (SELECT 1 FROM closure_world_patch p WHERE p.slice_id=s.id AND ${requested.join(' AND ')})`
      : '';
  const selectionSql = `SELECT s.id, s.episode_id FROM closure_world_slice s
    WHERE s.project_id = ?${hasUpperStoryTimeBound ? ' AND s.story_time <= ?' : ''}${sourceWorkCap ? ' AND (s.episode_id IS NULL OR s.episode_id NOT IN (SELECT value FROM json_each(?)))' : ''}${derivedCandidateClause}
    ORDER BY s.story_time, s.id${sourceWorkCap ? ' LIMIT ?' : ''}`;
  const selectionBindings = [
    projectId,
    ...timeBindings,
    ...(sourceWorkCap ? [JSON.stringify(knownOutsideH)] : []),
    ...(narrowed ? requestedBindings : []),
    ...(sourceWorkCap ? [sourceWorkCap + (work ? 0 : 1)] : []),
  ];
  const rows = read(() =>
    getDb()
      .prepare(selectionSql)
      .all(...selectionBindings),
  ) as Array<{ id: string; episode_id: string | null }>;
  if (options.relatedSubjectIds || options.characterRelations)
    scope.pinWorldSelection(selectionSql, selectionBindings, rows);
  const sourceTruncated =
    sourceWorkCap !== undefined &&
    (work ? rows.length === sourceWorkCap : rows.length > sourceWorkCap);
  const episodeEligibility = new Map<string, boolean>();
  const generationWitnesses = new Map<string, WorldFieldGenerationWitness>();
  const sliceEpisodes = new Map<string, string>();
  const eligibleSlices = new Set<string>();
  for (const row of rows.slice(0, sourceWorkCap)) {
    work?.charge('sourceReads');
    host.abort.throwIfAborted();
    if (!row.episode_id) {
      scope.exclude('slice-source-episode-missing');
      continue;
    }
    if (!knownEpisodes.has(row.episode_id)) {
      scope.exclude('slice-source-episode-unknown');
      continue;
    }
    if (
      !knownOutsideH.includes(row.episode_id) &&
      ![...scope.chapters.values()].some((chapter) => chapter.episodeId === row.episode_id)
    ) {
      scope.exclude('slice-source-chapter-unavailable');
      continue;
    }
    let eligible = episodeEligibility.get(row.episode_id);
    if (eligible === undefined) {
      // Capture the exact generation before qualification, then refuse any replacement
      // during the await. Never attach a later unrelated generation to earlier patches.
      const generation = read(() => latestPublishedWorldGeneration(projectId, row.episode_id!));
      const observed = generation?.basis
        ? read(() =>
            observeSourceLive(
              host.projectDir,
              {
                work: { namespace: 'project', registryId: projectId, workId: scope.context.workId },
                domain: 'world-generation',
                sourceId: row.episode_id!,
              },
              host.abort,
            ),
          )
        : undefined;
      eligible = actualTime
        ? actualTime.generations.get(row.episode_id)?.generation === generation?.generation &&
          actualTime.generations.has(row.episode_id)
        : await scope.qualifyEpisode(row.episode_id);
      if (eligible) {
        const after = read(() => latestPublishedWorldGeneration(projectId, row.episode_id!));
        const afterObserved = observed?.ok
          ? read(() => observeSourceLive(host.projectDir, observed.observation.ref, host.abort))
          : undefined;
        if (
          !generation?.basis ||
          !observed?.ok ||
          !afterObserved?.ok ||
          !sameSourceRevision(observed.observation.ref, afterObserved.observation.ref) ||
          JSON.stringify(after) !== JSON.stringify(generation)
        )
          throw new Error('world-generation-changed-during-qualification');
        generationWitnesses.set(row.episode_id, {
          episodeId: row.episode_id,
          generation: generation.generation,
          sourceRef: observed.observation.ref,
          basis: generation.basis,
        });
      }
      episodeEligibility.set(row.episode_id, eligible);
    }
    if (eligible) {
      eligibleSlices.add(row.id);
      sliceEpisodes.set(row.id, row.episode_id);
    }
  }
  scope.diagnostics.examined += Math.min(rows.length, sourceWorkCap ?? rows.length);
  if (sourceTruncated) scope.exclude('graph-source-work-limit');
  scope.diagnostics.eligible += eligibleSlices.size;
  await scope.revalidate();
  const conditions = [
    ...requested,
    ...(hasUpperStoryTimeBound ? ['s.story_time <= ?'] : []),
    'p.slice_id IN (SELECT value FROM json_each(?))',
    "p.source = 'derived'",
  ];
  const bindings: Array<string | number> = [
    ...requestedBindings,
    ...timeBindings,
    JSON.stringify([...eligibleSlices]),
  ];
  const db = getDb();
  if (!options.includeAmendmentOverlay) {
    const unsupported = read(() =>
      db
        .prepare(`SELECT ${work ? '1' : 'count(*)'} AS n FROM closure_world_patch p
      WHERE ${requested.join(' AND ')} AND p.source='amendment' AND p.slice_id IN (SELECT id FROM closure_world_slice WHERE project_id=?${hasUpperStoryTimeBound ? ' AND story_time <= ?' : ''} AND id IN (SELECT value FROM json_each(?)))${work ? ' LIMIT 1' : ''}`)
        .get(...requestedBindings, projectId, ...timeBindings, JSON.stringify([...eligibleSlices])),
    ) as { n: number } | undefined;
    if (unsupported?.n)
      scope.diagnostics.exclusions['amendment-disclosure-unverified'] = unsupported.n;
  }
  const patchLimit = work
    ? Math.max(
        1,
        Math.min(effectiveMaxPatches ?? DEFAULT_WORLD_READ_MAX_PATCHES, work.remaining - 1),
      )
    : effectiveMaxPatches;
  const patchSql = `SELECT p.id, p.slice_id AS sliceId, p.subject_id AS subjectId, p.path, p.op, p.value,
    p.axis, p.source, p.summary, p.evidence_scene_id AS evidenceSceneId, p.epistemic_meta_json AS epistemicMetaJson, s.story_time AS storyTime
    FROM closure_world_patch p JOIN closure_world_slice s ON s.project_id=p.project_id AND s.id=p.slice_id
    WHERE ${conditions.join(' AND ')} ORDER BY s.story_time, p.rowid${patchLimit ? ' LIMIT ?' : ''}`;
  const patchBindings = [...bindings, ...(patchLimit ? [patchLimit + (work ? 0 : 1)] : [])];
  const patchRows = read(() => db.prepare(patchSql).all(...patchBindings)) as Record<
    string,
    unknown
  >[];
  if (options.relatedSubjectIds || options.characterRelations)
    scope.pinWorldSelection(patchSql, patchBindings, patchRows);
  if (actualMembership && actualTime && scope.context.t.kind === 'actual-ordinal-bound') {
    const selectedTime = scope.context.t;
    const membership = actualMembership;
    const fieldHistory = actualFieldHistory,
      relatedHistory = actualRelatedHistory;
    // A time-less or incomparable counter-record must still make the selected
    // field incomplete, even though it cannot consume an actual-time candidate cap.
    const comparable = actualTime.times.filter((time) =>
      sameReadOrdinalDomain(time.ordinalDomainRef, selectedTime.ordinalDomainRef),
    );
    const gapSql = `SELECT CASE WHEN p.id IN (SELECT value FROM json_each(?))
      THEN 'patch-time-domain-incomparable' ELSE 'patch-actual-time-unavailable' END AS reason
      FROM closure_world_patch p JOIN closure_world_slice s ON s.project_id=p.project_id AND s.id=p.slice_id
      WHERE ${requested
        .flatMap((condition, index) =>
          index === membership.condition
            ? []
            : [
                fieldHistory && index === fieldHistory.condition
                  ? fieldHistory.gapSql
                  : relatedHistory && index === relatedHistory.condition
                    ? relatedHistory.gapSql
                    : condition,
              ],
        )
        .join(' AND ')}
        AND p.source='derived' AND s.episode_id IN (SELECT value FROM json_each(?))
        AND p.id NOT IN (SELECT value FROM json_each(?)) ORDER BY p.id LIMIT 1`;
    const gapBindings = [
      JSON.stringify(actualTime.times.map((time) => time.patchId)),
      ...requestedBindings.filter(
        (_binding, index) =>
          index !== membership.binding &&
          index !== fieldHistory?.binding &&
          index !== relatedHistory?.binding,
      ),
      JSON.stringify([...generationWitnesses.keys()]),
      JSON.stringify(comparable.map((time) => time.patchId)),
    ];
    const gaps = read(() => db.prepare(gapSql).all(...gapBindings)) as Array<{ reason: string }>;
    scope.pinWorldSelection(gapSql, gapBindings, gaps);
    if (gaps[0]) scope.exclude(gaps[0].reason);
  }
  const truncated =
    sourceTruncated ||
    (patchLimit !== undefined &&
      (work ? patchRows.length === patchLimit : patchRows.length > patchLimit));
  const optional = (row: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
  const patches = patchRows
    .slice(0, patchLimit)
    .map((row) => {
      work?.charge('sourceReads');
      return parseQualifiedPatchRow(row);
    })
    .filter((patch) => {
      if (!actualTime) return true;
      const selected = scope.context.t;
      if (selected.kind !== 'actual-ordinal-bound')
        throw new Error('read-context-actual-time-mismatch');
      const time = actualTime.times.find((item) => item.patchId === patch.id);
      if (!time) {
        scope.exclude('patch-actual-time-unavailable');
        return false;
      }
      if (!sameReadOrdinalDomain(time.ordinalDomainRef, selected.ordinalDomainRef)) {
        scope.exclude('patch-time-domain-incomparable');
        return false;
      }
      return BigInt(time.point) <= BigInt(selected.point);
    });
  if (actualTime?.gap) scope.exclude('actual-time-source-gap');
  const usedSlices = new Set(patches.map((patch) => patch.sliceId));
  const sliceIds = options.subjectIds || options.maxPatches ? [...usedSlices] : [...eligibleSlices];
  const slices: WorldSlice[] =
    actualTime || scope.context.pov.kind === 'character'
      ? []
      : read(() =>
          db
            .prepare(`SELECT s.id, s.project_id AS projectId,
    s.story_time AS storyTime, s.kind, s.title, s.summary, s.episode_id AS episodeId FROM closure_world_slice s
    WHERE s.project_id=?${hasUpperStoryTimeBound ? ' AND s.story_time <= ?' : ''} AND s.id IN (SELECT value FROM json_each(?)) ORDER BY s.story_time,s.id`)
            .all(projectId, ...timeBindings, JSON.stringify(sliceIds)),
        ).map((row) => {
          work?.charge('sourceReads');
          return worldSliceSchema.parse(optional(row as Record<string, unknown>));
        });
  let amendmentOverlay: WorldPatch[] | undefined;
  if (options.includeAmendmentOverlay) {
    amendmentOverlay =
      actualTime || (!hasUpperStoryTimeBound && !allowUnboundedAuthorPlan)
        ? []
        : await collectScopedAmendmentOverlay({
            scope,
            host,
            at,
            requested,
            requestedBindings,
            knownEpisodes,
            knownOutsideH,
            eligibleSlices,
            episodeEligibility,
            maxPatches: effectiveMaxPatches,
          });
  }
  await scope.revalidate();
  const gaps = Object.keys(scope.diagnostics.exclusions).filter(
    (reason) => reason !== 'event-outside-published-h',
  );
  if (gaps.length && !options.allowPartial)
    throw new Error(`world-source-qualification-incomplete:${JSON.stringify(scope.diagnostics)}`);
  const patchWitnesses = new Map(
    patches.map((patch) => [patch.id, generationWitnesses.get(sliceEpisodes.get(patch.sliceId)!)!]),
  );
  return {
    scope,
    at,
    patches,
    slices,
    patchWitnesses,
    sourceProjection,
    diagnostics: scope.diagnostics,
    truncated,
    completeness:
      gaps.length || truncated ? ('partial-unverified' as const) : ('qualified-sources' as const),
    domain: resolveReadDomain(scope),
    ...(amendmentOverlay !== undefined ? { amendmentOverlay } : {}),
  };
}

// ── Wave 9A：独立暗流层覆盖读取与三轨有效世界视图（CR49 零污染）──

export interface QualifiedWorldUndercurrentOverlayResult {
  scope: NarrativeReadScope;
  at: number | undefined;
  undercurrentOverlay: WorldSimPatch[];
  domain: QualifiedWorldReadResult['domain'];
}

export interface QualifiedEffectiveWorldReadResult {
  scope: NarrativeReadScope;
  at: number | undefined;
  domain: QualifiedWorldReadResult['domain'];
  derived: QualifiedWorldReadResult;
  amendmentOverlay: WorldPatch[];
  undercurrentOverlay: WorldSimPatch[];
  effectiveView: QualifiedEffectiveWorldView;
  supersededUndercurrentIds: string[];
}

function parseSimPatchValueJson(raw: unknown): unknown {
  if (raw === null || raw === undefined) return undefined;
  try {
    return JSON.parse(String(raw));
  } catch {
    return undefined;
  }
}

async function collectScopedUndercurrentOverlay(params: {
  projectId: string;
  scope: NarrativeReadScope;
  host: ToolHandlerContext;
  at: number | undefined;
  options: QualifiedWorldReadOptions;
}): Promise<WorldSimPatch[]> {
  const { projectId, scope, host, at, options } = params;
  if (scope.context.t.kind === 'actual-ordinal-bound') return [];

  const db = getDb();
  const work = scope.work;
  const read = <T>(query: () => T): T => (work?.charge('sourceReads'), query());

  const whereClauses = [
    'p.project_id = ?',
    "p.status = 'active'",
    ...(at !== undefined ? ['(p.story_time IS NULL OR p.story_time <= ?)'] : []),
  ];
  const bindings: Array<string | number> = [projectId, ...(at !== undefined ? [at] : [])];

  if (options.attrs?.length) {
    whereClauses.push(
      `(ltrim(p.field_key, '/') = '' OR replace(replace(CASE WHEN instr(ltrim(p.field_key, '/'), '/') = 0 THEN ltrim(p.field_key, '/') ELSE substr(ltrim(p.field_key, '/'), 1, instr(ltrim(p.field_key, '/'), '/') - 1) END, '~1', '/'), '~0', '~') IN (SELECT value FROM json_each(?)))`,
    );
    bindings.push(JSON.stringify(options.attrs));
  }
  if (options.type) {
    whereClauses.push(
      'EXISTS (SELECT 1 FROM closure_world_subject sub WHERE sub.project_id = p.project_id AND sub.id = p.subject_id AND sub.type = ?)',
    );
    bindings.push(options.type);
  }
  if (options.axis) {
    whereClauses.push('p.axis = ?');
    bindings.push(options.axis);
  }
  if (options.subjectIds) {
    whereClauses.push('p.subject_id IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(options.subjectIds));
  }
  if (options.excludePatchIds?.length) {
    whereClauses.push('p.sim_patch_id NOT IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(options.excludePatchIds));
  }

  // 严格 POV 物理隔离：角色视角仅可读其自身 cognitive 轴，绝不泄露其他主体或客观未揭晓秘密。
  if (scope.context.pov.kind === 'character') {
    const pov = scope.context.pov;
    if (
      !pov.cardId ||
      read(() => resolveReadCharacterSubject(projectId, pov.cardId!)) !== pov.subjectId
    ) {
      throw new Error('character-subject-ambiguous-or-missing');
    }
    const bridgeSql =
      'SELECT id FROM closure_world_subject WHERE project_id=? AND source_card_id=? LIMIT 2';
    const bridgeBindings = [projectId, pov.cardId];
    scope.pinWorldSelection(
      bridgeSql,
      bridgeBindings,
      read(() => db.prepare(bridgeSql).all(...bridgeBindings)),
    );
    whereClauses.push("p.subject_id = ? AND p.axis = 'cognitive'");
    bindings.push(pov.subjectId);
  }

  const patchLimit = work
    ? Math.max(
        1,
        Math.min(
          options.maxPatches ?? DEFAULT_WORLD_READ_MAX_PATCHES,
          Math.max(1, work.remaining - 1),
        ),
      )
    : options.maxPatches;
  const sql = `SELECT p.sim_patch_id AS simPatchId, p.project_id AS projectId, p.sim_tick_id AS simTickId,
      p.subject_id AS subjectId, p.axis, p.field_key AS fieldKey, p.value_json AS valueJson,
      p.summary, p.story_time_days AS storyTimeDays, p.story_time AS storyTime,
      p.as_of_episode_id AS asOfEpisodeId, p.status, p.manifested_patch_id AS manifestedPatchId,
      p.manifested_episode_id AS manifestedEpisodeId, p.superseded_by_patch_id AS supersededByPatchId,
      p.created_at AS createdAt
    FROM closure_world_sim_patch p
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY COALESCE(p.story_time, 0) ASC, p.rowid ASC${patchLimit ? ' LIMIT ?' : ''}`;
  const queryBindings = [...bindings, ...(patchLimit ? [patchLimit] : [])];
  const rows = read(() => db.prepare(sql).all(...queryBindings)) as Array<Record<string, unknown>>;

  const knownEpisodes = new Set(scope.context.presentationOrder.orderedEpisodeIds);
  const knownOutsideHSet = new Set(
    scope.context.presentationOrder.orderedEpisodeIds.filter((_episode, ordinal) => {
      const eligible = chapterReadEligibility(scope.context.h, ordinal);
      return !eligible.eligible || eligible.targetPreEdit;
    }),
  );
  const chapterEpisodes = new Set(
    [...scope.chapters.values()]
      .filter((chapter) => !chapter.targetPreEdit)
      .map((chapter) => chapter.episodeId),
  );
  const episodeEligibility = new Map<string, boolean>();

  const admitted: WorldSimPatch[] = [];
  for (const row of rows) {
    work?.charge('sourceReads');
    host.abort.throwIfAborted();
    const epId =
      typeof row.asOfEpisodeId === 'string' && row.asOfEpisodeId.length > 0
        ? row.asOfEpisodeId
        : null;
    if (epId !== null) {
      if (knownOutsideHSet.has(epId) || !knownEpisodes.has(epId)) continue;
      let eligible = episodeEligibility.get(epId);
      if (eligible === undefined) {
        eligible = chapterEpisodes.has(epId) ? await scope.qualifyEpisode(epId) : false;
        episodeEligibility.set(epId, eligible);
      }
      if (!eligible) continue;
    }

    const value = parseSimPatchValueJson(row.valueJson);
    admitted.push(
      worldSimPatchSchema.parse({
        simPatchId: row.simPatchId,
        projectId: row.projectId,
        simTickId: row.simTickId,
        subjectId: row.subjectId,
        axis: row.axis,
        fieldKey: row.fieldKey,
        ...(value !== undefined ? { value } : {}),
        ...(row.summary != null ? { summary: row.summary } : {}),
        ...(row.storyTimeDays != null ? { storyTimeDays: Number(row.storyTimeDays) } : {}),
        ...(row.storyTime != null ? { storyTime: Number(row.storyTime) } : {}),
        ...(epId !== null ? { asOfEpisodeId: epId } : {}),
        status: row.status,
        ...(row.manifestedPatchId ? { manifestedPatchId: row.manifestedPatchId } : {}),
        ...(row.manifestedEpisodeId ? { manifestedEpisodeId: row.manifestedEpisodeId } : {}),
        ...(row.supersededByPatchId ? { supersededByPatchId: row.supersededByPatchId } : {}),
        createdAt: row.createdAt,
      }),
    );
  }
  return admitted;
}

/**
 * Wave 9A：读取经 `status = 'active'` 及 H / as-of-T / POV 严格门控后的独立暗流模拟覆盖层。
 * 绝不触碰 CR49 `readQualifiedWorld()` 或 `worldFieldEvidence`。
 */
export async function readQualifiedWorldUndercurrentOverlay(
  projectId: string,
  host: ToolHandlerContext,
  options: QualifiedWorldReadOptions = {},
): Promise<QualifiedWorldUndercurrentOverlayResult> {
  const { scope, skipActualTime, at } = await resolveQualifiedOverlayScope(
    projectId,
    host,
    options,
  );
  if (skipActualTime)
    return { scope, at: undefined, undercurrentOverlay: [], domain: resolveReadDomain(scope) };
  const undercurrentOverlay = await collectScopedUndercurrentOverlay({
    projectId,
    scope,
    host,
    at,
    options,
  });
  await scope.revalidate();
  return { scope, at, undercurrentOverlay, domain: resolveReadDomain(scope) };
}

/**
 * Wave 9A：三轨只读有效世界视图（`derived(0) < undercurrent(1, active) < amendment(2)`）。
 * - CR49 铁律：`derived` 经原封不动的 `readQualifiedWorld()` 获取，`fieldEvidenceSourceInvariant` 恒为 `'derived_only'`；
 * - 若范围内存在 `amendment` 覆写同一 `(subject_id, axis, field_key)`，自动将对应活跃暗流标为 `superseded_by_amendment`；
 * - 返回三轨各自明细及 `mergeEffectiveWorldOverlays()` 合并后的最终有效视图。
 */
export async function readQualifiedEffectiveWorldView(
  projectId: string,
  host: ToolHandlerContext,
  options: QualifiedWorldReadOptions = {},
): Promise<QualifiedEffectiveWorldReadResult> {
  const scope = options.scope ?? (await NarrativeReadScope.open(projectId, host));
  if (scope.projectId !== projectId || scope.host !== host) {
    throw new Error('world-read-scope-mismatch');
  }

  const derived = await readQualifiedWorld(projectId, host, {
    ...options,
    scope,
    includeAmendmentOverlay: true,
  });
  const amendmentOverlay = derived.amendmentOverlay ?? [];
  const undercurrentRes = await readQualifiedWorldUndercurrentOverlay(projectId, host, {
    ...options,
    scope,
  });

  let supersededUndercurrentIds: string[] = [];
  if (amendmentOverlay.length > 0 && undercurrentRes.undercurrentOverlay.length > 0) {
    try {
      const res = supersedeUndercurrentByAmendments(projectId, amendmentOverlay, {
        restrictToSimPatchIds: undercurrentRes.undercurrentOverlay.map((p) => p.simPatchId),
      });
      supersededUndercurrentIds = res.supersededSimPatchIds;
    } catch {
      // 只读连接或受限环境下降级：仍由内存合并优先级 `amendment(2) > undercurrent(1)` 保证正确视图。
    }
  }

  const supersededSet = new Set(supersededUndercurrentIds);
  const undercurrentOverlay =
    supersededSet.size > 0
      ? undercurrentRes.undercurrentOverlay.map((patch) =>
          supersededSet.has(patch.simPatchId)
            ? { ...patch, status: 'superseded_by_amendment' as const }
            : patch,
        )
      : undercurrentRes.undercurrentOverlay;

  const effectiveView = mergeEffectiveWorldOverlays({
    projectId,
    ...(derived.at !== undefined ? { asOfStoryTime: derived.at } : {}),
    derivedPatches: derived.patches,
    undercurrentPatches: undercurrentOverlay,
    amendmentPatches: amendmentOverlay,
  });

  return {
    scope,
    at: derived.at,
    domain: derived.domain,
    derived,
    amendmentOverlay,
    undercurrentOverlay,
    effectiveView,
    supersededUndercurrentIds,
  };
}
