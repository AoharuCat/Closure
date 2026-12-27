import { existsSync } from 'node:fs';
import path from 'node:path';
import { readProjectDocumentRecordReadonlyCached } from '@closure/storage-engine/sync/projectShardedReader';
import {
  resolveChapterIdForEpisode,
  type ResolvableChapter,
  type ResolvableEpisode,
  type TemporalFactLagRecord,
  type WorldPatch,
  type WorldPatchAxis,
  type WorldPatchOp,
} from '@closure/shared-contracts';
import { containsEpistemicAdultSignal } from '@closure/shared-contracts/agent-tools';
import { getDb } from '@closure/storage-engine/db';
import {
  openProjectSqliteDatabase,
  resolveProjectIdReadCandidates,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { resolveAllowedRatingScopes } from '@closure/storage-engine/db/projectLedgerEvents';
import { resolveNarrativeOrderMap } from '@closure/storage-engine/db/projectLedgerTemporal';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { decodeEpistemicMetaJson } from '@closure/storage-engine/db/worldPatchEpistemicCodec';
import { collectAdultProjectEpisodeIds } from './worldStateRepository';

export interface LoadReadonlyTemporalFactsForLagOptions {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly allowAdult: boolean;
  readonly targetChapterId?: string;
  readonly orderedChapterIds?: readonly string[];
  readonly adultChapterIds?: ReadonlySet<string> | readonly string[];
}

const VALID_STATUSES = new Set<TemporalFactLagRecord['status']>([
  'candidate',
  'confirmed',
  'superseded',
  'rejected',
]);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeChapterKey(chapterId: string): string {
  return chapterId.trim().replace(/\.md$/i, '');
}

function buildNormalizedAdultChapterSet(
  projectPath: string,
  explicit?: ReadonlySet<string> | readonly string[],
): Set<string> {
  const out = new Set<string>();
  const addId = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    out.add(trimmed);
    out.add(normalizeChapterKey(trimmed));
  };
  if (explicit) {
    for (const id of explicit) addId(id);
  }
  try {
    for (const id of collectAdultProjectEpisodeIds(projectPath)) addId(id);
  } catch {
    /* degrade safely */
  }
  return out;
}

/** Strictly readonly loader for `project_temporal_facts` supersession chains. */
export function loadReadonlyTemporalFactsForLag(
  options: LoadReadonlyTemporalFactsForLagOptions,
): TemporalFactLagRecord[] {
  const trimmedPath = options.projectPath?.trim();
  if (!trimmedPath) return [];
  let dbPath: string;
  try {
    dbPath = resolveProjectSqlitePath(trimmedPath);
  } catch {
    return [];
  }
  if (!existsSync(dbPath)) return [];
  const projectCandidates = resolveProjectIdReadCandidates(trimmedPath, options.projectId);
  if (projectCandidates.length === 0) return [];
  const allowAdult = options.allowAdult === true;
  const adultChapterSet = allowAdult
    ? undefined
    : buildNormalizedAdultChapterSet(trimmedPath, options.adultChapterIds);
  const allowedScopes = resolveAllowedRatingScopes({
    ratingScope: allowAdult ? 'adult_only' : 'general',
  });
  const orderOf = options.orderedChapterIds?.length
    ? resolveNarrativeOrderMap(options.orderedChapterIds)
    : undefined;
  const targetChapter = nonEmptyString(options.targetChapterId);
  const targetOrdinal = targetChapter && orderOf ? orderOf.get(targetChapter) : undefined;
  let db: ReturnType<typeof openProjectSqliteDatabase> | undefined;
  try {
    db = openProjectSqliteDatabase(trimmedPath, { readonly: true });
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_temporal_facts'")
        .get()
    )
      return [];
    const rows = db
      .prepare(
        `SELECT fact_id, subject_key, subject_name, predicate, value, status, supersedes_fact_id, valid_from_chapter_id, rating_scope FROM project_temporal_facts WHERE project_id IN (${projectCandidates.map(() => '?').join(',')}) AND rating_scope IN (${allowedScopes.map(() => '?').join(',')}) AND status IN ('candidate','confirmed','superseded') ORDER BY created_at_ms ASC, fact_id ASC`,
      )
      .all(...projectCandidates, ...allowedScopes) as Record<string, unknown>[];
    const records: TemporalFactLagRecord[] = [];
    for (const row of rows) {
      const factId = nonEmptyString(row.fact_id);
      const subjectKey = nonEmptyString(row.subject_key);
      const subjectName = nonEmptyString(row.subject_name);
      const predicate = nonEmptyString(row.predicate);
      const value = nonEmptyString(row.value);
      const rawStatus = nonEmptyString(row.status) as TemporalFactLagRecord['status'] | undefined;
      if (
        !factId ||
        !subjectKey ||
        !subjectName ||
        !predicate ||
        !value ||
        !rawStatus ||
        !VALID_STATUSES.has(rawStatus)
      )
        continue;
      const ratingScope: TemporalFactLagRecord['ratingScope'] =
        row.rating_scope === 'adult_only' ? 'adult_only' : 'general';
      if (!allowAdult && ratingScope === 'adult_only') continue;
      const validFromChapterId = nonEmptyString(row.valid_from_chapter_id);
      if (
        !allowAdult &&
        validFromChapterId &&
        adultChapterSet &&
        (adultChapterSet.has(validFromChapterId) ||
          adultChapterSet.has(normalizeChapterKey(validFromChapterId)))
      )
        continue;
      const validFromOrdinal =
        validFromChapterId && orderOf ? orderOf.get(validFromChapterId) : undefined;
      if (
        targetOrdinal !== undefined &&
        validFromOrdinal !== undefined &&
        validFromOrdinal > targetOrdinal
      )
        continue;
      const supersedesFactId = nonEmptyString(row.supersedes_fact_id);
      records.push({
        factId,
        subjectKey,
        subjectName,
        predicate,
        value,
        status: rawStatus,
        ratingScope,
        ...(supersedesFactId ? { supersedesFactId } : {}),
        ...(validFromChapterId ? { validFromChapterId } : {}),
        ...(validFromOrdinal !== undefined ? { validFromOrdinal } : {}),
      });
    }
    return records;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export interface TemporalLagDocLike {
  readonly novel?: {
    readonly chapters?: ReadonlyArray<{
      readonly id?: string;
      readonly sort_order?: number;
      readonly episodeRefs?: readonly string[];
    }>;
  };
  readonly episode_outlines?: ReadonlyArray<{
    readonly id?: string;
    readonly index?: number;
  }>;
}

export interface ResolvedTemporalLagChapterScope {
  readonly orderedChapterIds: readonly string[];
  readonly targetChapterId?: string;
  readonly targetOrdinal?: number;
}

export function resolveTemporalLagChapterScope(
  doc: TemporalLagDocLike | null | undefined,
  options?: {
    readonly targetChapterId?: string;
    readonly targetEpisodeId?: string;
    readonly fallbackOrderedEpisodeIds?: readonly string[];
  },
): ResolvedTemporalLagChapterScope {
  const sortedChapters = (doc?.novel?.chapters ?? [])
    .map((ch) => ({
      id: nonEmptyString(ch?.id) ?? '',
      sort_order: typeof ch?.sort_order === 'number' ? ch.sort_order : undefined,
      episodeRefs: (ch?.episodeRefs ?? []).map((r) => r.trim()).filter(Boolean),
    }))
    .filter((ch) => ch.id.length > 0)
    .sort((a, b) => (a.sort_order ?? 1e9) - (b.sort_order ?? 1e9));
  const orderedChapterIds =
    sortedChapters.length > 0
      ? sortedChapters.map((ch) => ch.id)
      : (options?.fallbackOrderedEpisodeIds ?? []).map((id) => id.trim()).filter(Boolean);
  const orderOf = resolveNarrativeOrderMap(orderedChapterIds);
  const explicitEp = nonEmptyString(options?.targetEpisodeId);
  let targetChapterId = nonEmptyString(options?.targetChapterId);
  if (!targetChapterId && explicitEp) {
    if (orderOf.has(explicitEp)) targetChapterId = explicitEp;
    else if (sortedChapters.length > 0) {
      const refs = sortedChapters.filter((ch) => ch.episodeRefs.includes(explicitEp));
      if (refs.length > 0) targetChapterId = refs[refs.length - 1]!.id;
      else if (Array.isArray(doc?.episode_outlines)) {
        const eps: ResolvableEpisode[] = doc.episode_outlines
          .filter((ep) => typeof ep?.id === 'string' && typeof ep?.index === 'number')
          .map((ep) => ({ id: ep.id!.trim(), index: ep.index! }));
        const chs: ResolvableChapter[] = sortedChapters.map((ch) => ({
          id: ch.id,
          ...(ch.sort_order !== undefined ? { sort_order: ch.sort_order } : {}),
        }));
        targetChapterId = resolveChapterIdForEpisode(eps, chs, explicitEp);
      }
    }
  }
  const targetOrdinal = targetChapterId ? orderOf.get(targetChapterId) : undefined;
  return {
    orderedChapterIds,
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(targetOrdinal !== undefined ? { targetOrdinal } : {}),
  };
}

export function loadReadonlyTemporalFactsForWorldSim(options: {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly doc: TemporalLagDocLike | null | undefined;
  readonly allowAdult: boolean;
  readonly targetChapterId?: string;
  readonly targetEpisodeId?: string;
  readonly fallbackOrderedEpisodeIds?: readonly string[];
  readonly adultChapterIds?: ReadonlySet<string> | readonly string[];
}): ResolvedTemporalLagChapterScope & { readonly temporalFacts: TemporalFactLagRecord[] } {
  const scope = resolveTemporalLagChapterScope(options.doc, options);
  const temporalFacts = loadReadonlyTemporalFactsForLag({
    projectPath: options.projectPath,
    projectId: options.projectId,
    allowAdult: options.allowAdult,
    ...(scope.targetChapterId ? { targetChapterId: scope.targetChapterId } : {}),
    ...(scope.orderedChapterIds.length > 0 ? { orderedChapterIds: scope.orderedChapterIds } : {}),
    ...(options.adultChapterIds ? { adultChapterIds: options.adultChapterIds } : {}),
  });
  return { ...scope, temporalFacts };
}

export interface ChainArtifactWorldPatch extends WorldPatch {
  readonly subjectLabel?: string;
  readonly chapterId?: string;
  readonly episodeId?: string;
  readonly ratingScope: 'general' | 'adult_only';
  readonly supersedesFactId?: string;
}

export interface LoadReadonlyWorldPatchesForChainArtifactOptions
  extends LoadReadonlyTemporalFactsForLagOptions {
  readonly targetOrdinal?: number;
  readonly isSandbox?: boolean;
}

const VALID_AXES = new Set<string>([
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
]);
const VALID_OPS = new Set<string>(['replace', 'increment', 'remove', 'append']);
const SANDBOX_PATH_MARKER = 'showcase-sandbox/magical-girl-rice-shower';

function isReadonlySandboxPath(projectPath: string, projectId?: string): boolean {
  if (projectId === '00000') return true;
  const norm = path.resolve(projectPath).replace(/\\/g, '/').toLowerCase();
  return norm.includes(`/${SANDBOX_PATH_MARKER}`) || norm.endsWith(SANDBOX_PATH_MARKER);
}

function readOrdinalLookup(projectPath: string, orderedChapterIds?: readonly string[]) {
  const ordinalById = new Map<string, number>();
  const chapterByEp = new Map<string, string>();
  if (orderedChapterIds?.length)
    for (const [id, ord] of resolveNarrativeOrderMap(orderedChapterIds)) ordinalById.set(id, ord);
  const doc = readProjectDocumentRecordReadonlyCached(projectPath) as TemporalLagDocLike | null;
  if (!doc) return { ordinalById, chapterByEp };
  try {
    const scope = resolveTemporalLagChapterScope(doc);
    scope.orderedChapterIds.forEach((id, idx) => {
      if (!ordinalById.has(id)) ordinalById.set(id, idx);
    });
    for (const ch of doc?.novel?.chapters ?? []) {
      const cid = nonEmptyString(ch?.id);
      if (!cid) continue;
      const ord = ordinalById.get(cid);
      const epRef = nonEmptyString((ch as { episode_ref?: unknown }).episode_ref);
      const refs = [...(epRef ? [epRef] : []), ...(ch?.episodeRefs ?? [])];
      for (const r of refs) {
        const ref = nonEmptyString(r);
        if (!ref) continue;
        if (ord !== undefined && !ordinalById.has(ref)) ordinalById.set(ref, ord);
        if (!chapterByEp.has(ref)) chapterByEp.set(ref, cid);
      }
    }
    const eps = [...(doc?.episode_outlines ?? [])].sort(
      (a, b) => (a?.index ?? Number.MAX_SAFE_INTEGER) - (b?.index ?? Number.MAX_SAFE_INTEGER),
    );
    eps.forEach((ep, idx) => {
      const id = nonEmptyString(ep?.id);
      if (id && !ordinalById.has(id)) ordinalById.set(id, idx);
      if (id && !chapterByEp.has(id) && scope.orderedChapterIds[idx])
        chapterByEp.set(id, scope.orderedChapterIds[idx]!);
    });
  } catch {
    // Best-effort narrative order lookup.
  }
  return { ordinalById, chapterByEp };
}

function parsePatchJsonValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Strictly read-only central DB loader for `world_patches_snapshot` chain pre-injection. */
export function loadReadonlyWorldPatchesForChainArtifact(
  options: LoadReadonlyWorldPatchesForChainArtifactOptions,
): ChainArtifactWorldPatch[] {
  const trimmedPath = options.projectPath?.trim();
  if (!trimmedPath || options.isSandbox || isReadonlySandboxPath(trimmedPath, options.projectId))
    return [];
  const allowAdult = options.allowAdult === true;
  try {
    const db = getDb();
    const hasTbl = (n: string) =>
      Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(n));
    if (!hasTbl('closure_world_patch') || !hasTbl('closure_world_slice')) return [];
    const pid = options.projectId?.trim() || getProject(path.resolve(trimmedPath))?.projectId;
    const candidates = resolveProjectIdReadCandidates(trimmedPath, pid);
    if (candidates.length === 0) return [];
    const colsOf = (t: string) =>
      new Set(
        (db.pragma(`table_info("${t}")`) as Array<{ name?: string }>).map((c) => c.name ?? ''),
      );
    const pCols = colsOf('closure_world_patch');
    const sCols = colsOf('closure_world_slice');
    const hasSub = hasTbl('closure_world_subject');
    const optP = (c: string) => (pCols.has(c) ? `p.${c}` : `NULL AS ${c}`);
    const optS = (c: string) => (sCols.has(c) ? `s.${c} AS slice_${c}` : `NULL AS slice_${c}`);
    const sel =
      'p.id,p.slice_id,p.subject_id,p.path,p.op,p.value,p.axis,p.source,p.summary,s.story_time,s.episode_id,' +
      `${optP('evidence_scene_id')},${optP('epistemic_meta_json')},${optP('rating_scope')},${optP('chapter_id')},${optP('supersedes_fact_id')},` +
      `${optS('rating_scope')},${optS('chapter_id')},${hasSub ? 'sub.name AS subject_name' : 'NULL AS subject_name'}`;
    const scopeSql = allowAdult
      ? ''
      : `${pCols.has('rating_scope') ? "AND COALESCE(p.rating_scope,'general')='general' " : ''}${sCols.has('rating_scope') ? "AND COALESCE(s.rating_scope,'general')='general'" : ''}`;
    const joinSub = hasSub
      ? 'LEFT JOIN closure_world_subject sub ON sub.project_id=p.project_id AND sub.id=p.subject_id '
      : '';
    const rows = db
      .prepare(
        `SELECT ${sel} FROM closure_world_patch p JOIN closure_world_slice s ON s.project_id=p.project_id AND s.id=p.slice_id ${joinSub}WHERE p.project_id IN (${candidates.map(() => '?').join(',')}) ${scopeSql} ORDER BY s.story_time ASC, CASE WHEN p.source='derived' THEN 0 ELSE 1 END ASC, p.rowid ASC`,
      )
      .all(...candidates) as Record<string, unknown>[];
    const { ordinalById, chapterByEp } = readOrdinalLookup(trimmedPath, options.orderedChapterIds);
    const targetOrdinal =
      typeof options.targetOrdinal === 'number' && Number.isFinite(options.targetOrdinal)
        ? options.targetOrdinal
        : options.targetChapterId
          ? ordinalById.get(options.targetChapterId.trim())
          : undefined;
    const adultIds = allowAdult ? undefined : collectAdultProjectEpisodeIds(trimmedPath);
    const out: ChainArtifactWorldPatch[] = [];
    for (const row of rows) {
      const id = nonEmptyString(row.id);
      const sliceId = nonEmptyString(row.slice_id);
      const subjectId = nonEmptyString(row.subject_id);
      const patchPath = nonEmptyString(row.path);
      const axis = nonEmptyString(row.axis) as WorldPatchAxis | undefined;
      const op = nonEmptyString(row.op) as WorldPatchOp | undefined;
      const storyTime =
        typeof row.story_time === 'number' && Number.isFinite(row.story_time)
          ? row.story_time
          : undefined;
      if (
        !id ||
        !sliceId ||
        !subjectId ||
        !patchPath ||
        !axis ||
        !VALID_AXES.has(axis) ||
        !op ||
        !VALID_OPS.has(op) ||
        storyTime === undefined
      )
        continue;
      const epPrefix = sliceId.includes(':')
        ? nonEmptyString(sliceId.slice(0, sliceId.indexOf(':')))
        : undefined;
      const episodeId = nonEmptyString(row.episode_id) ?? epPrefix;
      const chapterId =
        nonEmptyString(row.chapter_id) ??
        nonEmptyString(row.slice_chapter_id) ??
        (episodeId ? chapterByEp.get(episodeId) : undefined) ??
        (episodeId && ordinalById.has(episodeId) ? episodeId : undefined);
      const patchOrd =
        (chapterId ? ordinalById.get(chapterId) : undefined) ??
        (episodeId ? ordinalById.get(episodeId) : undefined);
      if (targetOrdinal !== undefined && patchOrd !== undefined && patchOrd > targetOrdinal)
        continue;
      const value = parsePatchJsonValue(row.value);
      const summary = nonEmptyString(row.summary);
      const subjectLabel = nonEmptyString(row.subject_name) ?? subjectId;
      const isRowAdult =
        row.rating_scope === 'adult_only' ||
        row.slice_rating_scope === 'adult_only' ||
        Boolean(
          adultIds &&
            ((episodeId && adultIds.has(episodeId)) || (chapterId && adultIds.has(chapterId))),
        );
      if (
        !allowAdult &&
        (isRowAdult ||
          containsEpistemicAdultSignal([subjectId, subjectLabel, patchPath, value, summary]))
      )
        continue;
      const epistemicMeta = decodeEpistemicMetaJson(row.epistemic_meta_json);
      const evidenceSceneId = nonEmptyString(row.evidence_scene_id);
      const supersedesFactId = nonEmptyString(row.supersedes_fact_id);
      out.push({
        id,
        sliceId,
        subjectId,
        subjectLabel,
        axis,
        path: patchPath,
        op,
        value,
        storyTime,
        source: row.source === 'amendment' ? 'amendment' : 'derived',
        ratingScope: isRowAdult ? 'adult_only' : 'general',
        ...(summary ? { summary } : {}),
        ...(evidenceSceneId ? { evidenceSceneId } : {}),
        ...(epistemicMeta ? { epistemicMeta } : {}),
        ...(chapterId ? { chapterId } : {}),
        ...(episodeId ? { episodeId } : {}),
        ...(supersedesFactId ? { supersedesFactId } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}
