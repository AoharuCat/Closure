import { z } from 'zod';
import {
  collectionNames,
  cloneJson,
  extractAtlasBindingTargetId,
  type AtlasDelta,
  type AtlasWorkspace,
  type AuthorityRef,
  type CollectionName,
  type HistoryEntry,
  type MapDocument,
  type SpatialObject,
} from '../atlas';
import type { GrowthCurve } from './creativeFields/curvesAndInfoRelease';
import type { ScenePlacement } from './creativeFields/sceneGraph';
import { resolveSceneEpisodeIds } from './narrativeAccessors';

export const deleteTargetKindSchema = z.enum([
  'chapter',
  'setting_card',
  'volume',
  'story_unit',
  'episode',
  'scene',
  'storyline',
  'atlas_entity',
  'promise',
  'arc',
  'growth_curve',
  'info_release',
  'story_decision',
  'workbench_draft',
  'deep_inquiry_run',
  'visual_asset',
  'material',
  'project',
]);
export type DeleteTargetKind = z.infer<typeof deleteTargetKindSchema>;

export const atlasCollectionNameSchema = z.enum([
  'domains',
  'frames',
  'floors',
  'objects',
  'connections',
  'maps',
  'layers',
  'features',
  'bindings',
  'assets',
]);

export const deleteTargetSchema = z.object({
  kind: deleteTargetKindSchema,
  id: z.string().min(1),
  /** Optional collection disambiguation when `kind === 'atlas_entity'`. */
  collection: atlasCollectionNameSchema.optional(),
  label: z.string().optional(),
});
export type DeleteTarget = z.infer<typeof deleteTargetSchema>;

export const chapterRollbackPolicySchema = z.enum([
  'rollback_latest_keep_episode',
  'rollback_latest_with_episode',
  'intermediate_clear_keep_numbering',
  'intermediate_remove_shift_numbering',
]);
export type ChapterRollbackPolicy = z.infer<typeof chapterRollbackPolicySchema>;

export const deleteImpactRefSchema = z.object({
  scope: z.string().min(1),
  path: z.string().min(1),
  entityId: z.string().optional(),
  summary: z.string().min(1),
  detail: z.string().optional(),
});
export type DeleteImpactRef = z.infer<typeof deleteImpactRefSchema>;

export const recommendedSoftActionSchema = z.object({
  action: z.string().min(1),
  summaryZh: z.string().min(1),
});
export type RecommendedSoftAction = z.infer<typeof recommendedSoftActionSchema>;

export interface AtlasCascadeDeletePlan {
  seedIds: Array<{ collection: CollectionName; id: string }>;
  removedIds: Array<{ collection: CollectionName; id: string }>;
  updatedIds: Array<{ collection: CollectionName; id: string }>;
  deltas: AtlasDelta[];
  blockedByLocks: DeleteImpactRef[];
}

export interface DeleteImpactReport {
  target: DeleteTarget;
  basisRevision: string;
  exists: boolean;
  autoCleanableRefs: DeleteImpactRef[];
  reassignableRefs: DeleteImpactRef[];
  hardNarrativeConflicts: DeleteImpactRef[];
  recommendedSoftAction?: RecommendedSoftAction;
  blockedReason?: string;
  recommendedChapterPolicy?: ChapterRollbackPolicy;
  atlasCascadePlan?: AtlasCascadeDeletePlan;
  summaryZh: string;
}

interface SafeDeleteStoryUnit {
  id: string;
  phase_ref?: string;
  title?: string;
  supplies_prerequisite_for?: string[];
  spatial_trajectory?: {
    originObjectId?: string;
    waypointObjectIds?: string[];
    destinationObjectId?: string;
    locationRefs?: string[];
    prerequisiteExpedition?: {
      targetLineId?: string;
      objectiveKind?: string;
      returnRequired?: boolean;
    };
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export interface DeleteAnalysisSignals {
  basisRevision?: string;
  proseMentions?: Array<{
    chapterId: string;
    chapterSortOrder?: number;
    mentionCount: number;
    excerpt?: string;
  }>;
  chapterHasProse?: Record<string, boolean>;
  visualAssetUsageCount?: Record<string, number>;
  visualAssetAliases?: string[];
  workbenchDrafts?: Array<{
    id: string;
    entityId?: string;
    targetEpisodeId?: string;
    status?: string;
  }>;
  deepInquiryRuns?: Array<{
    id: string;
    topic?: string;
    status?: string;
  }>;
  materials?: Array<{
    id: string;
    title?: string;
    linkedIds?: string[];
  }>;
  sqliteDerivedRefCounts?: Record<string, number>;
  confirmUnlockLocked?: boolean;
  allowNonLatestChapterRemove?: boolean;
}

export interface DeleteCascadeOptions {
  chapterPolicy?: ChapterRollbackPolicy;
  confirmUnlockLocked?: boolean;
  forceHardConflicts?: boolean;
  dryRun?: boolean;
  reassignments?: {
    fallbackPhaseId?: string;
    fallbackLocationId?: string;
    fallbackLineId?: string;
    fallbackChapterId?: string;
  };
}

export interface ExternalCleanupHint {
  store:
    | 'atlas'
    | 'sqlite_cognition'
    | 'sqlite_world_state'
    | 'sqlite_custom_tables'
    | 'sqlite_arc_summary'
    | 'file_prose'
    | 'file_visual_assets'
    | 'workbench_drafts'
    | 'deep_inquiry_runs'
    | 'materials';
  action: string;
  ids: string[];
}

export interface DeleteCascadeResult<TProject extends SafeDeleteProjectInput> {
  applied: boolean;
  dryRun: boolean;
  report: DeleteImpactReport;
  nextProject: TProject;
  removedRefs: string[];
  updatedRefs: string[];
  externalCleanupHints: ExternalCleanupHint[];
}

/** Structural project surface for safe-delete impact analysis and YAML cascade. */
export interface SafeDeleteProjectInput {
  meta?: {
    id?: string;
    name?: string;
    cover_image?: string;
    version?: number;
  };
  novel?: {
    chapters?: Array<{
      id: string;
      title: string;
      sort_order: number;
      summary?: string;
      summary_source?: 'ai' | 'user';
      status?: string;
      word_count?: number;
      last_run_id?: string;
      generated_at?: string;
      display_number?: string;
      content_rating?: unknown;
      sanitized_fact_summary?: string;
      source_mainline_chapter_id?: string;
      episodeRefs?: string[];
      sceneSpanBindings?: Array<{ sceneId: string; spanPos?: number; spanRole?: string }>;
      sections?: Array<{ id: string; content_file: string; word_count?: number }>;
    }>;
    story_decisions?: Array<{
      id: string;
      question?: string;
      status?: string;
      episodeId?: string;
      relatedEpisodeId?: string;
      scopeRef?: string;
      linkedEntityIds?: string[];
      [k: string]: unknown;
    }>;
  };
  script?: {
    scenes?: Array<{
      id: string;
      title?: string;
      location_id?: string;
      dialogues?: Array<{ id: string; character_id: string }>;
    }>;
  };
  storyboard?: {
    shots?: Array<{
      id: string;
      source_ref?: { module: string; entity_id: string };
      image_url?: string;
    }>;
  };
  video?: {
    clips?: Array<{
      id: string;
      shot_id: string;
    }>;
  };
  assets?: {
    characters?: Array<{
      id: string;
      name?: string;
      relationships?: Array<{ character_id: string; relation: string }>;
    }>;
    locations?: Array<{ id: string; name?: string }>;
    props?: Array<{ id: string; name?: string }>;
  };
  outline_v2?: {
    phases?: Array<{
      id: string;
      title?: string;
      map_location_refs?: string[];
      spatial_anchor?: {
        primaryDomainId?: string;
        primaryMapId?: string;
        primaryRegionObjectId?: string;
        mapTierRank?: number;
        transitionPrecursors?: Array<{ kind: string; summary: string; targetEpisodeId?: string }>;
        freeformOverride?: { enabled: boolean; reason: string };
      };
      story_units?: SafeDeleteStoryUnit[];
      [k: string]: unknown;
    }>;
    story_units?: SafeDeleteStoryUnit[];
    [k: string]: unknown;
  };
  episode_outlines?: Array<{
    id: string;
    index: number;
    title?: string;
    phase_ref?: string;
    unit_ref?: string;
    story_unit_id?: string;
    dependsOn?: string[];
    character_progressions?: Array<{ characterId: string; from: string; to: string }>;
  }>;
  asset_cards?: Array<{
    id: string;
    type: string;
    name: string;
    locked?: boolean;
    status?: string;
    relationships?: Array<{ targetId: string; relationType: string; label?: string }>;
    basics?: { headquarters?: string; [k: string]: unknown } | null;
    masqueradeIdentities?: Array<{
      personaId: string;
      knownByCharacterIds?: string[];
      plannedRevealEpisodeRef?: string;
    }>;
    suppressionArcs?: Array<{
      arcId: string;
      phaseRef?: string;
      fromEpisodeId?: string;
      toEpisodeId?: string;
    }>;
    [k: string]: unknown;
  }>;
  relationship_graph?: {
    nodes?: Array<{ id: string; assetCardId: string; label?: string }>;
    edges?: Array<{
      id: string;
      from: string;
      to: string;
      perspectiveCardId?: string;
    }>;
  };
  promise_registry?: {
    promises?: Array<{
      id: string;
      title?: string;
      status?: string;
      resolvedChapter?: string;
      deadlineEpisodeId?: string;
      related_asset_ids?: string[];
      related_promise_ids?: string[];
      milestones?: Array<{
        id: string;
        track?: string;
        beat?: string;
        episodeId?: string;
        sceneId?: string;
        chapterIndex?: number;
      }>;
    }>;
    beats?: Array<{
      id: string;
      promiseId: string;
      sceneRef: string;
      episodeId?: string;
    }>;
    arrangements?: Array<{
      id: string;
      promiseId: string;
      episodeId: string;
      sceneRef?: string;
    }>;
    occurrences?: Array<{
      id: string;
      promiseId: string;
      episodeId: string;
      sceneRef?: string;
      kind?: string;
    }>;
  };
  info_release_map?: {
    entries?: Array<{
      id: string;
      sceneRef: string;
      episodeId?: string;
    }>;
  };
  growth_curve?: GrowthCurve[] | GrowthCurve | Record<string, GrowthCurve>;
  pacing_curve?: {
    points?: Array<{ refId: string }>;
  };
  emotion_curve?: {
    points?: Array<{
      refId: string;
      characters?: Array<{ characterId: string }>;
    }>;
  };
  scene_graph?: {
    nodes?: Array<{
      id: string;
      title?: string;
      episodeId?: string;
      lineTags?: string[];
      presentationSpans?: Array<{ episodeId: string; pos: number }>;
      placement?: ScenePlacement;
      assetRefs?: string[];
      locationIds?: string[];
      location_refs?: string[];
      origin_ref?: string;
    }>;
    edges?: Array<{ id: string; from: string; to: string }>;
    lines?: Array<{
      id: string;
      name?: string;
      phase_ref?: string;
      thread_ref?: string;
      convergence_target?: string;
      visibility?: { status: string; target?: string };
    }>;
  };
  arc_registry?: {
    beats?: Array<{
      id: string;
      episodeId: string;
      episodeIndex?: number;
      arcRef: string;
      arcKind: string;
      action: string;
    }>;
  };
}

function normalizeGrowthCurves(raw: SafeDeleteProjectInput['growth_curve']): GrowthCurve[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof (raw as GrowthCurve).character_id === 'string') {
    return [raw as GrowthCurve];
  }
  return Object.entries(raw as Record<string, GrowthCurve>).map(([k, v]) => ({
    ...v,
    character_id: v.character_id || k,
  }));
}

function isCardLocked(card: { locked?: boolean; status?: string }): boolean {
  return card.locked === true || (card.locked !== false && card.status === 'locked');
}

function chapterHasLandedProse(
  chapter: NonNullable<NonNullable<SafeDeleteProjectInput['novel']>['chapters']>[number],
  signals?: DeleteAnalysisSignals,
): boolean {
  if (signals?.chapterHasProse?.[chapter.id] !== undefined) {
    return signals.chapterHasProse[chapter.id];
  }
  if ((chapter.word_count ?? 0) > 0) return true;
  return (chapter.sections?.length ?? 0) > 0;
}

function pushRef(
  list: DeleteImpactRef[],
  scope: string,
  path: string,
  summary: string,
  entityId?: string,
  detail?: string,
): void {
  list.push({
    scope,
    path,
    summary,
    ...(entityId !== undefined ? { entityId } : {}),
    ...(detail !== undefined ? { detail } : {}),
  });
}

type OutlineStoryUnitEntry = NonNullable<
  NonNullable<SafeDeleteProjectInput['outline_v2']>['story_units']
>[number];

function collectAllOutlineStoryUnits(project: SafeDeleteProjectInput): Array<{
  unit: OutlineStoryUnitEntry;
  pathPrefix: string;
  phaseId?: string;
}> {
  const results: Array<{ unit: OutlineStoryUnitEntry; pathPrefix: string; phaseId?: string }> = [];
  for (const phase of project.outline_v2?.phases ?? []) {
    for (const unit of phase.story_units ?? []) {
      results.push({
        unit,
        pathPrefix: `outline_v2.phases.${phase.id}.story_units.${unit.id}`,
        phaseId: phase.id,
      });
    }
  }
  for (const unit of project.outline_v2?.story_units ?? []) {
    results.push({
      unit,
      pathPrefix: `outline_v2.story_units.${unit.id}`,
      ...(unit.phase_ref ? { phaseId: unit.phase_ref } : {}),
    });
  }
  return results;
}

function normalizePosixAssetToken(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

function buildVisualAssetTokenSet(targetId: string, aliases?: readonly string[]): Set<string> {
  const tokens = new Set<string>();
  const addToken = (raw: string | undefined) => {
    if (!raw) return;
    const norm = normalizePosixAssetToken(raw);
    if (!norm) return;
    tokens.add(raw);
    tokens.add(norm);
    if (norm.startsWith('maps/')) {
      tokens.add(norm.slice('maps/'.length));
    } else if (norm.startsWith('assets/')) {
      tokens.add(`maps/${norm}`);
    }
  };
  addToken(targetId);
  for (const alias of aliases ?? []) {
    addToken(alias);
  }
  return tokens;
}

const OBJECT_VISUAL_ASSET_PROP_KEYS = [
  'visualAssetId',
  'visualAssetPath',
  'imageAssetId',
  'conceptImageRef',
] as const;

function matchesIdOrPrefixed(
  value: string | undefined,
  ids: ReadonlySet<string>,
  prefixes: readonly string[] = [],
): boolean {
  if (typeof value !== 'string' || !value) return false;
  if (ids.has(value)) return true;
  for (const prefix of prefixes) {
    if (value.startsWith(prefix) && ids.has(value.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

function spatialTrajectoryReferencesAny(
  traj: OutlineStoryUnitEntry['spatial_trajectory'],
  ids: ReadonlySet<string>,
  prefixes: readonly string[] = [],
): boolean {
  if (!traj) return false;
  if (matchesIdOrPrefixed(traj.originObjectId, ids, prefixes)) return true;
  if (matchesIdOrPrefixed(traj.destinationObjectId, ids, prefixes)) return true;
  if (traj.waypointObjectIds?.some((id) => matchesIdOrPrefixed(id, ids, prefixes))) return true;
  if (traj.locationRefs?.some((id) => matchesIdOrPrefixed(id, ids, prefixes))) return true;
  return false;
}

function stripSpatialTrajectoryRefs(
  unit: OutlineStoryUnitEntry,
  ids: ReadonlySet<string>,
  prefixes: readonly string[] = [],
): boolean {
  const traj = unit.spatial_trajectory;
  if (!traj) return false;
  let changed = false;
  if (matchesIdOrPrefixed(traj.originObjectId, ids, prefixes)) {
    delete traj.originObjectId;
    changed = true;
  }
  if (matchesIdOrPrefixed(traj.destinationObjectId, ids, prefixes)) {
    delete traj.destinationObjectId;
    changed = true;
  }
  if (traj.waypointObjectIds?.some((id) => matchesIdOrPrefixed(id, ids, prefixes))) {
    const nextWaypoints = traj.waypointObjectIds.filter(
      (id) => !matchesIdOrPrefixed(id, ids, prefixes),
    );
    if (nextWaypoints.length > 0) {
      traj.waypointObjectIds = nextWaypoints;
    } else {
      delete traj.waypointObjectIds;
    }
    changed = true;
  }
  if (traj.locationRefs?.some((id) => matchesIdOrPrefixed(id, ids, prefixes))) {
    const nextLocRefs = traj.locationRefs.filter((id) => !matchesIdOrPrefixed(id, ids, prefixes));
    if (nextLocRefs.length > 0) {
      traj.locationRefs = nextLocRefs;
    } else {
      delete traj.locationRefs;
    }
    changed = true;
  }
  if (changed) {
    const remainingKeys = Object.keys(traj).filter(
      (k) => (traj as Record<string, unknown>)[k] !== undefined,
    );
    if (remainingKeys.length === 0) {
      delete unit.spatial_trajectory;
    }
  }
  return changed;
}

function matchesAuthorityRefForPhaseOrUnit(
  ref: AuthorityRef | undefined,
  phaseIds: ReadonlySet<string>,
  unitIds: ReadonlySet<string>,
): boolean {
  if (!ref) return false;
  const auth = typeof ref.authority === 'string' ? ref.authority.toLowerCase() : '';
  const id = typeof ref.id === 'string' ? ref.id.trim() : '';

  for (const pid of phaseIds) {
    if (id === `phase:${pid}` || id === `volume:${pid}`) return true;
    if (
      id === pid &&
      (auth.includes('phase') || auth.includes('volume') || auth.includes('outline'))
    ) {
      return true;
    }
  }
  for (const uid of unitIds) {
    if (id === `story_unit:${uid}` || id === `story-unit:${uid}` || id === `unit:${uid}`) {
      return true;
    }
    if (
      id === uid &&
      (auth.includes('story_unit') ||
        auth.includes('story-unit') ||
        auth.includes('unit') ||
        auth.includes('outline'))
    ) {
      return true;
    }
  }

  const payload = ref.payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>;
    const pPhase = rec.phaseId ?? rec.phase_ref ?? rec.volumeId;
    if (typeof pPhase === 'string' && phaseIds.has(pPhase)) return true;
    const pUnit = rec.storyUnitId ?? rec.story_unit_id ?? rec.unitId;
    if (typeof pUnit === 'string' && unitIds.has(pUnit)) return true;
    if (typeof rec.kind === 'string' && typeof rec.id === 'string') {
      const k = rec.kind.toLowerCase();
      if ((k === 'phase' || k === 'volume') && phaseIds.has(rec.id)) return true;
      if ((k === 'story_unit' || k === 'story-unit' || k === 'unit') && unitIds.has(rec.id)) {
        return true;
      }
    }
  }
  return false;
}

function matchesPropertiesForPhaseOrUnit(
  props: Record<string, unknown> | undefined,
  phaseIds: ReadonlySet<string>,
  unitIds: ReadonlySet<string>,
): boolean {
  if (!props) return false;
  for (const key of ['phaseId', 'phase_ref', 'volumeId'] as const) {
    const v = props[key];
    if (typeof v === 'string' && phaseIds.has(v)) return true;
  }
  for (const key of ['storyUnitId', 'story_unit_id', 'unitId'] as const) {
    const v = props[key];
    if (typeof v === 'string' && unitIds.has(v)) return true;
  }
  return false;
}

/** Extracts episode/chapter IDs referenced by an Atlas `HistoryEntry`. */
export function extractAtlasHistoryEpisodeIds(entry: HistoryEntry): string[] {
  const ids = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    ids.add(trimmed);
    for (const prefix of ['episode:', 'chapter:'] as const) {
      if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
        ids.add(trimmed.slice(prefix.length));
      }
    }
  };

  const eventRef = entry.eventRef;
  if (eventRef) {
    if (
      eventRef.payload &&
      typeof eventRef.payload === 'object' &&
      !Array.isArray(eventRef.payload)
    ) {
      const rec = eventRef.payload as Record<string, unknown>;
      add(rec.episodeId);
      add(rec.chapterId);
    }
    const auth = typeof eventRef.authority === 'string' ? eventRef.authority.toLowerCase() : '';
    if (
      auth === 'closure:episode' ||
      auth === 'closure:chapter' ||
      auth.startsWith('closure:episode') ||
      auth.startsWith('closure:chapter')
    ) {
      add(eventRef.id);
    }
  }

  if (ids.size === 0 && entry.qualificationRef?.payload) {
    const payload = entry.qualificationRef.payload;
    if (typeof payload === 'object' && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>;
      add(rec.episodeId);
      add(rec.chapterId);
    }
  }

  return [...ids];
}

/** Active `story_change` entries matching `targetIds`, ordered newest-first. */
export function findActiveAtlasStoryChangeEntriesForTargets(
  workspace: AtlasWorkspace | null | undefined,
  targetIds: ReadonlySet<string>,
): HistoryEntry[] {
  if (
    !workspace ||
    targetIds.size === 0 ||
    !Array.isArray(workspace.history) ||
    workspace.history.length === 0
  ) {
    return [];
  }
  const latestByRoot = new Map<string, HistoryEntry>();
  for (const h of workspace.history) {
    const root = h.undoOf ?? h.redoOf ?? h.operationId;
    latestByRoot.set(root, h);
  }
  const matched: HistoryEntry[] = [];
  for (let i = workspace.history.length - 1; i >= 0; i -= 1) {
    const entry = workspace.history[i];
    if (!entry || entry.intent !== 'story_change' || entry.undoOf !== undefined) continue;
    const root = entry.redoOf ?? entry.operationId;
    if (latestByRoot.get(root)?.operationId !== entry.operationId) continue;
    const entryIds = extractAtlasHistoryEpisodeIds(entry);
    if (entryIds.some((id) => targetIds.has(id))) {
      matched.push(entry);
    }
  }
  return matched;
}

export interface PlanAtlasCascadeOptions {
  /** Extra story_unit IDs owned by a deleted volume/phase so their plan/candidate elements are also swept. */
  ownedStoryUnitIds?: readonly string[];
  /** Additional aliases (e.g. Studio assetId + relativePath) when deleting a `visual_asset`. */
  visualAssetAliases?: readonly string[];
}

function resolveAtlasSeeds(
  workspace: AtlasWorkspace,
  target: DeleteTarget,
  options?: PlanAtlasCascadeOptions,
): Array<{ collection: CollectionName; id: string }> {
  if (target.kind === 'atlas_entity') {
    if (target.collection) {
      const rec = workspace[target.collection] as Record<string, unknown>;
      return Object.hasOwn(rec, target.id)
        ? [{ collection: target.collection, id: target.id }]
        : [];
    }
    const found: Array<{ collection: CollectionName; id: string }> = [];
    for (const collection of collectionNames) {
      const rec = workspace[collection] as Record<string, unknown>;
      if (Object.hasOwn(rec, target.id)) {
        found.push({ collection, id: target.id });
      }
    }
    return found;
  }

  // Indirect binding / plan / asset cleanup when deleting story entities or assets.
  const seeds: Array<{ collection: CollectionName; id: string }> = [];
  const seen = new Set<string>();
  const addSeed = (collection: CollectionName, id: string) => {
    const key = `${collection}:${id}`;
    if (!seen.has(key)) {
      seen.add(key);
      seeds.push({ collection, id });
    }
  };

  if (target.kind === 'setting_card' || target.kind === 'scene') {
    const matchKinds =
      target.kind === 'scene' ? new Set(['scene']) : new Set(['setting', 'location']);
    for (const binding of Object.values(workspace.bindings)) {
      if (!matchKinds.has(binding.targetKind)) continue;
      if (extractAtlasBindingTargetId(binding, binding.targetKind) === target.id) {
        addSeed('bindings', binding.bindingId);
      }
    }
  } else if (target.kind === 'visual_asset') {
    const tokens = buildVisualAssetTokenSet(target.id, options?.visualAssetAliases);
    for (const asset of Object.values(workspace.assets)) {
      if (
        tokens.has(asset.assetId) ||
        tokens.has(asset.relativePath) ||
        tokens.has(`maps/${normalizePosixAssetToken(asset.relativePath)}`)
      ) {
        addSeed('assets', asset.assetId);
      }
    }
  } else if (target.kind === 'volume' || target.kind === 'story_unit') {
    const phaseIds = target.kind === 'volume' ? new Set([target.id]) : new Set<string>();
    const unitIds =
      target.kind === 'story_unit'
        ? new Set([target.id])
        : new Set(options?.ownedStoryUnitIds ?? []);

    for (const obj of Object.values(workspace.objects)) {
      if (obj.adoption !== 'plan' && obj.adoption !== 'candidate') continue;
      const mounted =
        obj.sourceRefs.some((ref) => matchesAuthorityRefForPhaseOrUnit(ref, phaseIds, unitIds)) ||
        matchesAuthorityRefForPhaseOrUnit(obj.validityRef, phaseIds, unitIds) ||
        matchesAuthorityRefForPhaseOrUnit(obj.eventRef, phaseIds, unitIds) ||
        matchesPropertiesForPhaseOrUnit(obj.properties, phaseIds, unitIds);
      if (mounted) {
        addSeed('objects', obj.objectId);
      }
    }

    for (const conn of Object.values(workspace.connections)) {
      if (conn.adoption !== 'plan' && conn.adoption !== 'candidate') continue;
      const mounted =
        conn.sourceRefs.some((ref) => matchesAuthorityRefForPhaseOrUnit(ref, phaseIds, unitIds)) ||
        matchesAuthorityRefForPhaseOrUnit(conn.validityRef, phaseIds, unitIds);
      if (mounted) {
        addSeed('connections', conn.connectionId);
      }
    }

    for (const binding of Object.values(workspace.bindings)) {
      if (!matchesAuthorityRefForPhaseOrUnit(binding.target, phaseIds, unitIds)) continue;
      addSeed('bindings', binding.bindingId);
      const boundObj = workspace.objects[binding.objectId];
      if (boundObj && (boundObj.adoption === 'plan' || boundObj.adoption === 'candidate')) {
        addSeed('objects', boundObj.objectId);
      }
    }
  }
  return seeds;
}

function postOrderIds(
  selectedIds: Set<string>,
  parentOf: (id: string) => string | undefined,
): string[] {
  const childrenMap = new Map<string, string[]>();
  const roots: string[] = [];
  for (const id of selectedIds) {
    const parent = parentOf(id);
    if (parent && selectedIds.has(parent) && parent !== id) {
      const list = childrenMap.get(parent) ?? [];
      list.push(id);
      childrenMap.set(parent, list);
    } else {
      roots.push(id);
    }
  }
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const child of childrenMap.get(id) ?? []) {
      visit(child);
    }
    ordered.push(id);
  };
  for (const r of roots) visit(r);
  for (const id of selectedIds) visit(id);
  return ordered;
}

/** Plans bottom-up FK-safe Atlas deltas satisfying `validateAtlasWorkspace`. */
export function planAtlasCascadeDeleteDeltas(
  workspace: AtlasWorkspace | null | undefined,
  target: DeleteTarget,
  options?: PlanAtlasCascadeOptions,
): AtlasCascadeDeletePlan {
  if (!workspace) {
    return { seedIds: [], removedIds: [], updatedIds: [], deltas: [], blockedByLocks: [] };
  }

  const seedIds = resolveAtlasSeeds(workspace, target, options);
  const toDelete: Record<CollectionName, Set<string>> = {
    domains: new Set(),
    frames: new Set(),
    floors: new Set(),
    objects: new Set(),
    connections: new Set(),
    maps: new Set(),
    layers: new Set(),
    features: new Set(),
    bindings: new Set(),
    assets: new Set(),
  };

  for (const seed of seedIds) {
    toDelete[seed.collection].add(seed.id);
  }

  // Fixed-point propagation across FK dependencies (bottom-up discovery).
  let changed = seedIds.length > 0;
  while (changed) {
    changed = false;
    const mark = (c: CollectionName, id: string) => {
      if (!toDelete[c].has(id)) {
        toDelete[c].add(id);
        changed = true;
      }
    };

    for (const frame of Object.values(workspace.frames)) {
      if (
        toDelete.domains.has(frame.domainId) ||
        (frame.parentFrameId && toDelete.frames.has(frame.parentFrameId))
      ) {
        mark('frames', frame.frameId);
      }
    }

    for (const floor of Object.values(workspace.floors)) {
      if (
        toDelete.domains.has(floor.domainId) ||
        toDelete.frames.has(floor.frameId) ||
        (floor.buildingObjectId && toDelete.objects.has(floor.buildingObjectId))
      ) {
        mark('floors', floor.floorId);
      }
    }

    for (const obj of Object.values(workspace.objects)) {
      if (
        toDelete.domains.has(obj.domainId) ||
        (obj.frameId && toDelete.frames.has(obj.frameId)) ||
        (obj.floorId && toDelete.floors.has(obj.floorId)) ||
        (obj.parentObjectId && toDelete.objects.has(obj.parentObjectId)) ||
        (obj.placement &&
          (toDelete.domains.has(obj.placement.domainId) ||
            toDelete.frames.has(obj.placement.frameId)))
      ) {
        mark('objects', obj.objectId);
      }
    }

    for (const conn of Object.values(workspace.connections)) {
      if (
        toDelete.objects.has(conn.from.objectId) ||
        (conn.destination.kind === 'object' && toDelete.objects.has(conn.destination.objectId))
      ) {
        mark('connections', conn.connectionId);
      }
    }

    for (const map of Object.values(workspace.maps)) {
      if (
        toDelete.domains.has(map.domainId) ||
        (map.frameId && toDelete.frames.has(map.frameId)) ||
        (map.floorId && toDelete.floors.has(map.floorId)) ||
        (map.baseImagePlacement &&
          (toDelete.frames.has(map.baseImagePlacement.frameId) ||
            (map.baseImagePlacement.floorId &&
              toDelete.floors.has(map.baseImagePlacement.floorId))))
      ) {
        mark('maps', map.mapId);
      }
    }

    for (const layer of Object.values(workspace.layers)) {
      if (toDelete.maps.has(layer.mapId)) {
        mark('layers', layer.layerId);
      }
    }

    for (const feat of Object.values(workspace.features)) {
      if (
        toDelete.maps.has(feat.mapId) ||
        toDelete.layers.has(feat.layerId) ||
        (feat.objectId && toDelete.objects.has(feat.objectId)) ||
        (feat.floorId && toDelete.floors.has(feat.floorId))
      ) {
        mark('features', feat.featureId);
      }
    }

    for (const binding of Object.values(workspace.bindings)) {
      if (toDelete.objects.has(binding.objectId)) {
        mark('bindings', binding.bindingId);
      }
    }
  }

  const deltas: AtlasDelta[] = [];
  const updatedIds: Array<{ collection: CollectionName; id: string }> = [];
  const removedIds: Array<{ collection: CollectionName; id: string }> = [];
  const blockedByLocks: DeleteImpactRef[] = [];

  // Check author locks & locked layers across entities slated for mutation/removal.
  for (const objId of toDelete.objects) {
    const obj = workspace.objects[objId];
    if (obj?.locks?.length) {
      pushRef(
        blockedByLocks,
        'atlas.objects',
        `objects.${objId}`,
        `空间对象 "${obj.title}" 带有作者锁（${obj.locks.length} 项）`,
        objId,
      );
    }
  }
  for (const connId of toDelete.connections) {
    const conn = workspace.connections[connId];
    if (conn?.locks?.length) {
      pushRef(
        blockedByLocks,
        'atlas.connections',
        `connections.${connId}`,
        `空间通路 "${connId}" 带有作者锁`,
        connId,
      );
    }
  }
  for (const featId of toDelete.features) {
    const feat = workspace.features[featId];
    const layer = feat ? workspace.layers[feat.layerId] : undefined;
    if (layer?.locked) {
      pushRef(
        blockedByLocks,
        'atlas.layers',
        `layers.${layer.layerId}`,
        `图层 "${layer.title}" 已锁定，需先解锁后才能清理其要素 "${featId}"`,
        layer.layerId,
      );
    }
  }

  // 1. Clean references on SURVIVING maps & objects first via `put` deltas.
  for (const map of Object.values(workspace.maps)) {
    if (toDelete.maps.has(map.mapId)) continue;
    const nextLinks = map.submapLinks.filter(
      (link) => !toDelete.maps.has(link.mapId) && !toDelete.objects.has(link.objectId),
    );
    const clearBaseImage = map.baseImageRef !== undefined && toDelete.assets.has(map.baseImageRef);
    if (nextLinks.length !== map.submapLinks.length || clearBaseImage) {
      const updatedMap: MapDocument = cloneJson(map);
      updatedMap.submapLinks = nextLinks;
      if (clearBaseImage) {
        delete updatedMap.baseImageRef;
        delete updatedMap.baseImagePlacement;
      }
      deltas.push({ op: 'put', collection: 'maps', id: map.mapId, value: updatedMap });
      updatedIds.push({ collection: 'maps', id: map.mapId });
    }
  }

  const updatedObjectIds = new Set<string>();
  if (target.kind === 'setting_card') {
    for (const obj of Object.values(workspace.objects)) {
      if (toDelete.objects.has(obj.objectId)) continue;
      if (obj.locationId === target.id) {
        const updatedObj: SpatialObject = cloneJson(obj);
        delete updatedObj.locationId;
        deltas.push({ op: 'put', collection: 'objects', id: obj.objectId, value: updatedObj });
        updatedIds.push({ collection: 'objects', id: obj.objectId });
        updatedObjectIds.add(obj.objectId);
      }
    }
  }

  if (target.kind === 'visual_asset' || toDelete.assets.size > 0) {
    const removedAssetTokens = buildVisualAssetTokenSet(
      target.kind === 'visual_asset' ? target.id : '',
      options?.visualAssetAliases,
    );
    for (const assetId of toDelete.assets) {
      removedAssetTokens.add(assetId);
      const asset = workspace.assets[assetId];
      if (asset) {
        const normRel = normalizePosixAssetToken(asset.relativePath);
        removedAssetTokens.add(asset.relativePath);
        removedAssetTokens.add(normRel);
        if (normRel.startsWith('assets/')) {
          removedAssetTokens.add(`maps/${normRel}`);
        }
      }
    }
    for (const obj of Object.values(workspace.objects)) {
      if (toDelete.objects.has(obj.objectId) || updatedObjectIds.has(obj.objectId)) continue;
      if (!obj.properties) continue;
      const matchedKeys = OBJECT_VISUAL_ASSET_PROP_KEYS.filter((key) => {
        const val = obj.properties?.[key];
        return (
          typeof val === 'string' &&
          (removedAssetTokens.has(val) || removedAssetTokens.has(normalizePosixAssetToken(val)))
        );
      });
      if (matchedKeys.length > 0) {
        const updatedObj: SpatialObject = cloneJson(obj);
        if (updatedObj.properties) {
          for (const key of matchedKeys) {
            delete updatedObj.properties[key];
          }
          if (Object.keys(updatedObj.properties).length === 0) {
            delete updatedObj.properties;
          }
        }
        deltas.push({ op: 'put', collection: 'objects', id: obj.objectId, value: updatedObj });
        updatedIds.push({ collection: 'objects', id: obj.objectId });
        updatedObjectIds.add(obj.objectId);
      }
    }
  }

  // 2. Emit `remove` deltas strictly bottom-up so every intermediate workspace stays FK-valid.
  const emitRemove = (collection: CollectionName, id: string) => {
    deltas.push({ op: 'remove', collection, id });
    removedIds.push({ collection, id });
  };

  for (const id of toDelete.bindings) emitRemove('bindings', id);
  for (const id of toDelete.features) emitRemove('features', id);
  for (const id of toDelete.layers) emitRemove('layers', id);
  for (const id of toDelete.connections) emitRemove('connections', id);
  for (const id of toDelete.maps) emitRemove('maps', id);

  const orderedObjects = postOrderIds(
    toDelete.objects,
    (id) => workspace.objects[id]?.parentObjectId,
  );
  for (const id of orderedObjects) emitRemove('objects', id);

  for (const id of toDelete.floors) emitRemove('floors', id);

  const orderedFrames = postOrderIds(toDelete.frames, (id) => workspace.frames[id]?.parentFrameId);
  for (const id of orderedFrames) emitRemove('frames', id);

  for (const id of toDelete.domains) emitRemove('domains', id);
  for (const id of toDelete.assets) emitRemove('assets', id);

  return { seedIds, removedIds, updatedIds, deltas, blockedByLocks };
}

/** Pure read-only impact scanner across `project.yaml`, `maps/atlas.json`, and optional signals. */
export function analyzeProjectDeleteImpact(
  project: SafeDeleteProjectInput,
  atlas: AtlasWorkspace | null | undefined,
  targetInput: DeleteTarget,
  extraSignals?: DeleteAnalysisSignals,
): DeleteImpactReport {
  const target = deleteTargetSchema.parse(targetInput);
  const basisRevision =
    extraSignals?.basisRevision ??
    `project:${project.meta?.version ?? 0}|atlas:${atlas?.revision ?? 0}`;

  const autoCleanableRefs: DeleteImpactRef[] = [];
  const reassignableRefs: DeleteImpactRef[] = [];
  const hardNarrativeConflicts: DeleteImpactRef[] = [];
  let exists = false;
  let recommendedSoftAction: RecommendedSoftAction | undefined;
  let blockedReason: string | undefined;
  let recommendedChapterPolicy: ChapterRollbackPolicy | undefined;
  let atlasCascadePlan: AtlasCascadeDeletePlan | undefined;
  const applyAtlasCascadeRefs = (
    plan: AtlasCascadeDeletePlan,
    removedPrefix: string,
    skipSeeds = false,
  ) => {
    atlasCascadePlan = plan;
    for (const lockRef of plan.blockedByLocks) hardNarrativeConflicts.push(lockRef);
    if (plan.blockedByLocks.length > 0 && !extraSignals?.confirmUnlockLocked)
      blockedReason = plan.blockedByLocks[0].summary;
    for (const r of plan.removedIds) {
      if (skipSeeds && plan.seedIds.some((s) => s.collection === r.collection && s.id === r.id))
        continue;
      pushRef(
        autoCleanableRefs,
        'atlas',
        `atlas.${r.collection}.${r.id}`,
        `${removedPrefix} ${r.collection}:${r.id}`,
        r.id,
      );
    }
    for (const u of plan.updatedIds) {
      pushRef(
        reassignableRefs,
        'atlas',
        `atlas.${u.collection}.${u.id}`,
        `图谱实体 ${u.collection}:${u.id} 将清理失效引用`,
        u.id,
      );
    }
  };

  const cards = project.asset_cards ?? [];
  const chapters = project.novel?.chapters ?? [];
  const episodes = project.episode_outlines ?? [];
  const scenes = project.scene_graph?.nodes ?? [];
  const edges = project.scene_graph?.edges ?? [];
  const lines = project.scene_graph?.lines ?? [];
  const promises = project.promise_registry?.promises ?? [];
  const promiseBeats = project.promise_registry?.beats ?? [];
  const arrangements = project.promise_registry?.arrangements ?? [];
  const occurrences = project.promise_registry?.occurrences ?? [];
  const infoEntries = project.info_release_map?.entries ?? [];
  const growthCurves = normalizeGrowthCurves(project.growth_curve);
  const arcBeats = project.arc_registry?.beats ?? [];
  const decisions = project.novel?.story_decisions ?? [];
  const shots = project.storyboard?.shots ?? [];
  const clips = project.video?.clips ?? [];

  switch (target.kind) {
    case 'setting_card': {
      const card = cards.find((c) => c.id === target.id);
      const legacyChar = project.assets?.characters?.find((c) => c.id === target.id);
      const legacyLoc = project.assets?.locations?.find((l) => l.id === target.id);
      const legacyProp = project.assets?.props?.find((p) => p.id === target.id);
      exists = Boolean(card || legacyChar || legacyLoc || legacyProp);

      if (card && isCardLocked(card)) {
        pushRef(
          hardNarrativeConflicts,
          'asset_cards',
          `asset_cards.${card.id}`,
          `设定卡 "${card.name}" 处于锁定保护态`,
          card.id,
        );
        if (!extraSignals?.confirmUnlockLocked) {
          blockedReason = `设定卡 "${card.name}" 已锁定，需先解锁或显式确认解锁后再操作。`;
        }
      }

      for (const other of cards) {
        if (other.id === target.id) continue;
        if (other.relationships?.some((r) => r.targetId === target.id)) {
          pushRef(
            autoCleanableRefs,
            'asset_cards',
            `asset_cards.${other.id}.relationships`,
            `设定卡 "${other.name}" 的关系列表中引用了目标`,
            other.id,
          );
        }
        if (other.basics?.headquarters === target.id) {
          pushRef(
            reassignableRefs,
            'asset_cards',
            `asset_cards.${other.id}.basics.headquarters`,
            `组织卡 "${other.name}" 将目标设为总部地点，可改绑至其他地点`,
            other.id,
          );
        }
        if (other.masqueradeIdentities?.some((m) => m.knownByCharacterIds?.includes(target.id))) {
          pushRef(
            autoCleanableRefs,
            'asset_cards',
            `asset_cards.${other.id}.masqueradeIdentities`,
            `角色 "${other.name}" 的马甲知情人列表中包含目标`,
            other.id,
          );
        }
      }

      for (const node of project.relationship_graph?.nodes ?? []) {
        if (node.assetCardId === target.id || node.id === target.id) {
          pushRef(
            autoCleanableRefs,
            'relationship_graph',
            `relationship_graph.nodes.${node.id}`,
            `关系网节点 "${node.label ?? node.id}" 指向目标`,
            node.id,
          );
        }
      }
      for (const edge of project.relationship_graph?.edges ?? []) {
        if (
          edge.from === target.id ||
          edge.to === target.id ||
          edge.perspectiveCardId === target.id
        ) {
          pushRef(
            autoCleanableRefs,
            'relationship_graph',
            `relationship_graph.edges.${edge.id}`,
            `关系网连线 "${edge.id}" 引用了目标`,
            edge.id,
          );
        }
      }

      for (const sc of scenes) {
        if (
          sc.assetRefs?.includes(target.id) ||
          sc.locationIds?.includes(target.id) ||
          sc.location_refs?.includes(target.id)
        ) {
          const field = sc.assetRefs?.includes(target.id)
            ? 'assetRefs'
            : sc.locationIds?.includes(target.id)
              ? 'locationIds'
              : 'location_refs';
          pushRef(
            autoCleanableRefs,
            'scene_graph',
            `scene_graph.nodes.${sc.id}.${field}`,
            `场景 "${sc.title ?? sc.id}" 出场/关联设定包含目标`,
            sc.id,
          );
        }
      }
      for (const line of lines) {
        if (line.thread_ref === target.id) {
          pushRef(
            reassignableRefs,
            'scene_graph',
            `scene_graph.lines.${line.id}.thread_ref`,
            `故事线 "${line.name ?? line.id}" 的线索锚点指向目标`,
            line.id,
          );
        }
      }
      for (const ep of episodes) {
        if (ep.character_progressions?.some((p) => p.characterId === target.id)) {
          pushRef(
            autoCleanableRefs,
            'episode_outlines',
            `episode_outlines.${ep.id}.character_progressions`,
            `第 ${ep.index} 集 "${ep.title ?? ep.id}" 的角色推进轨迹包含目标`,
            ep.id,
          );
        }
      }
      if (growthCurves.some((g) => g.character_id === target.id)) {
        pushRef(
          autoCleanableRefs,
          'growth_curve',
          `growth_curve.${target.id}`,
          '目标存在角色成长曲线',
          target.id,
        );
      }
      for (const pt of project.emotion_curve?.points ?? []) {
        if (pt.characters?.some((c) => c.characterId === target.id)) {
          pushRef(
            autoCleanableRefs,
            'emotion_curve',
            `emotion_curve.points.${pt.refId}`,
            `情绪曲线点 "${pt.refId}" 引用目标角色`,
            pt.refId,
          );
        }
      }
      for (const pr of promises) {
        if (pr.related_asset_ids?.includes(target.id)) {
          pushRef(
            autoCleanableRefs,
            'promise_registry',
            `promise_registry.promises.${pr.id}.related_asset_ids`,
            `伏笔 "${pr.title ?? pr.id}" 关联了目标`,
            pr.id,
          );
        }
      }
      if (arcBeats.some((b) => b.arcRef === `growth:${target.id}`)) {
        pushRef(
          autoCleanableRefs,
          'arc_registry',
          `arc_registry.beats[growth:${target.id}]`,
          '弧账本存在该角色的成长弧节拍',
        );
      }
      for (const sc of project.script?.scenes ?? []) {
        if (sc.location_id === target.id) {
          pushRef(
            reassignableRefs,
            'script',
            `script.scenes.${sc.id}.location_id`,
            `剧本场景 "${sc.id}" 使用目标作为地点`,
            sc.id,
          );
        }
        if (sc.dialogues?.some((d) => d.character_id === target.id)) {
          pushRef(
            hardNarrativeConflicts,
            'script',
            `script.scenes.${sc.id}.dialogues`,
            `剧本场景 "${sc.id}" 中包含目标角色的台词`,
            sc.id,
          );
        }
      }
      for (const shot of shots) {
        if (shot.source_ref?.entity_id === target.id) {
          pushRef(
            hardNarrativeConflicts,
            'storyboard',
            `storyboard.shots.${shot.id}`,
            `分镜 "${shot.id}" 引用了目标`,
            shot.id,
          );
        }
      }
      for (const d of decisions) {
        if (d.linkedEntityIds?.includes(target.id)) {
          pushRef(
            autoCleanableRefs,
            'story_decisions',
            `novel.story_decisions.${d.id}`,
            `创作决策 "${d.id}" 关联了目标`,
            d.id,
          );
        }
      }

      const locTargetIds = new Set([target.id]);
      for (const phase of project.outline_v2?.phases ?? []) {
        if (
          phase.map_location_refs?.some((id) =>
            matchesIdOrPrefixed(id, locTargetIds, ['location:']),
          )
        ) {
          pushRef(
            autoCleanableRefs,
            'outline_v2',
            `outline_v2.phases.${phase.id}.map_location_refs`,
            `分卷 "${phase.title ?? phase.id}" 的关联地图地点列表引用了目标`,
            phase.id,
          );
        }
        if (
          matchesIdOrPrefixed(phase.spatial_anchor?.primaryRegionObjectId, locTargetIds, [
            'location:',
          ])
        ) {
          pushRef(
            autoCleanableRefs,
            'outline_v2',
            `outline_v2.phases.${phase.id}.spatial_anchor.primaryRegionObjectId`,
            `分卷 "${phase.title ?? phase.id}" 的空间主锚点引用了目标`,
            phase.id,
          );
        }
      }
      for (const { unit, pathPrefix } of collectAllOutlineStoryUnits(project)) {
        if (spatialTrajectoryReferencesAny(unit.spatial_trajectory, locTargetIds, ['location:'])) {
          pushRef(
            autoCleanableRefs,
            'outline_v2',
            `${pathPrefix}.spatial_trajectory`,
            `故事单元 "${unit.title ?? unit.id}" 的空间路线轨迹引用了目标`,
            unit.id,
          );
        }
      }

      // Check prose mentions from external signal or chapter summary fallback.
      const cardName = card?.name ?? legacyChar?.name ?? legacyLoc?.name ?? legacyProp?.name;
      for (const mention of extraSignals?.proseMentions ?? []) {
        if (mention.mentionCount > 0) {
          pushRef(
            hardNarrativeConflicts,
            'prose',
            `novel.chapters.${mention.chapterId}`,
            `章节 "${mention.chapterId}" 正文中提及目标 ${mention.mentionCount} 次`,
            mention.chapterId,
            mention.excerpt,
          );
        }
      }
      if (!extraSignals?.proseMentions?.length && cardName) {
        for (const ch of chapters) {
          if (chapterHasLandedProse(ch, extraSignals) && ch.summary?.includes(cardName)) {
            pushRef(
              hardNarrativeConflicts,
              'prose_summary',
              `novel.chapters.${ch.id}`,
              `已写章节 "${ch.title}" 摘要提及 "${cardName}"`,
              ch.id,
            );
          }
        }
      }

      atlasCascadePlan = planAtlasCascadeDeleteDeltas(atlas, target);
      for (const r of atlasCascadePlan.removedIds) {
        pushRef(
          autoCleanableRefs,
          'atlas',
          `atlas.${r.collection}.${r.id}`,
          `图谱绑定 "${r.id}" 将同步清理`,
          r.id,
        );
      }
      for (const u of atlasCascadePlan.updatedIds) {
        pushRef(
          reassignableRefs,
          'atlas',
          `atlas.${u.collection}.${u.id}`,
          `图谱对象 "${u.id}" 的设定映射将解绑`,
          u.id,
        );
      }

      if (hardNarrativeConflicts.length > 0 && !recommendedSoftAction) {
        recommendedSoftAction = {
          action: 'archive_instead_of_delete',
          summaryZh:
            '目标设定已在正文/分镜中被引用或处于锁定状态，建议归档为废弃（deprecated）保留历史一致性，避免直接物理删除破坏叙事连贯性。',
        };
      }
      break;
    }

    case 'chapter': {
      const ch = chapters.find((c) => c.id === target.id);
      exists = Boolean(ch);
      if (ch) {
        const maxSort = Math.max(...chapters.map((c) => c.sort_order));
        const isLatest = ch.sort_order === maxSort;
        const hasProse = chapterHasLandedProse(ch, extraSignals);
        recommendedChapterPolicy = isLatest
          ? 'rollback_latest_keep_episode'
          : 'intermediate_clear_keep_numbering';

        if (hasProse) {
          pushRef(
            hardNarrativeConflicts,
            'novel.chapters',
            `novel.chapters.${ch.id}`,
            `第 ${ch.sort_order} 章 "${ch.title}" 已有落盘正文（${ch.word_count ?? '未知'} 字）`,
            ch.id,
          );
        }
        for (const other of chapters) {
          if (other.id !== ch.id && other.source_mainline_chapter_id === ch.id) {
            pushRef(
              reassignableRefs,
              'novel.chapters',
              `novel.chapters.${other.id}.source_mainline_chapter_id`,
              `番外章节 "${other.title}" 挂载在此主线章之下`,
              other.id,
            );
          }
        }
        for (const pr of promises) {
          if (pr.resolvedChapter === ch.id) {
            pushRef(
              autoCleanableRefs,
              'promise_registry',
              `promise_registry.promises.${pr.id}.resolvedChapter`,
              `伏笔 "${pr.title ?? pr.id}" 的兑现章指向本章`,
              pr.id,
            );
          }
        }
        for (const shot of shots) {
          if (shot.source_ref?.module === 'novel' && shot.source_ref.entity_id === ch.id) {
            pushRef(
              hardNarrativeConflicts,
              'storyboard',
              `storyboard.shots.${shot.id}`,
              `分镜 "${shot.id}" 来源指向本章`,
              shot.id,
            );
          }
        }
        if (ch.episodeRefs?.length) {
          for (const epId of ch.episodeRefs) {
            pushRef(
              reassignableRefs,
              'episode_outlines',
              `episode_outlines.${epId}`,
              `章节绑定集纲 "${epId}"（回滚末章时可选择保留集纲）`,
              epId,
            );
          }
        }
        const rollbackTargetIds = new Set<string>([ch.id, ...(ch.episodeRefs ?? [])]);
        if (!ch.episodeRefs?.length) {
          const fallbackEp = episodes.find((e) => e.index === ch.sort_order);
          if (fallbackEp) rollbackTargetIds.add(fallbackEp.id);
        }
        for (const entry of findActiveAtlasStoryChangeEntriesForTargets(atlas, rollbackTargetIds)) {
          pushRef(
            autoCleanableRefs,
            'atlas',
            `atlas.history.${entry.operationId}`,
            `图谱剧情演变历史 "${entry.operationId}" 将按选择性逆操作精确回退`,
            entry.operationId,
          );
        }
        recommendedSoftAction = isLatest
          ? {
              action: 'rollback_latest_keep_episode',
              summaryZh:
                '当前章为末章，推荐“回滚末章并保留集纲槽位”以便重生成；若无需该集规划，可选用连同集纲一起回滚。',
            }
          : {
              action: 'intermediate_clear_keep_numbering',
              summaryZh:
                '删除中间章节会影响后续章节序号与正文引用，推荐清空本章正文保留编号槽位重稿。',
            };
      }
      break;
    }

    case 'volume': {
      const phase = project.outline_v2?.phases?.find((p) => p.id === target.id);
      exists = Boolean(phase);
      const boundEpisodes = episodes.filter((ep) => ep.phase_ref === target.id);
      for (const ep of boundEpisodes) {
        pushRef(
          reassignableRefs,
          'episode_outlines',
          `episode_outlines.${ep.id}.phase_ref`,
          `第 ${ep.index} 集 "${ep.title ?? ep.id}" 归属于该卷`,
          ep.id,
        );
        const writtenChapter = chapters.find(
          (ch) =>
            (ch.episodeRefs?.includes(ep.id) || ch.sort_order === ep.index) &&
            chapterHasLandedProse(ch, extraSignals),
        );
        if (writtenChapter) {
          pushRef(
            hardNarrativeConflicts,
            'novel.chapters',
            `novel.chapters.${writtenChapter.id}`,
            `该卷下第 ${ep.index} 集对应章节 "${writtenChapter.title}" 已有落盘正文`,
            writtenChapter.id,
          );
        }
      }
      for (const line of lines) {
        if (line.phase_ref === target.id) {
          pushRef(
            reassignableRefs,
            'scene_graph',
            `scene_graph.lines.${line.id}.phase_ref`,
            `故事线 "${line.name ?? line.id}" 归属于该卷`,
            line.id,
          );
        }
      }
      if (arcBeats.some((b) => b.arcRef === target.id)) {
        pushRef(
          autoCleanableRefs,
          'arc_registry',
          `arc_registry.beats[${target.id}]`,
          '弧账本存在该卷弧节拍记录',
        );
      }
      const ownedStoryUnitIds = [
        ...(phase?.story_units ?? []).map((u) => u.id),
        ...(project.outline_v2?.story_units ?? [])
          .filter((u) => u.phase_ref === target.id)
          .map((u) => u.id),
      ];
      const volAtlasPlan = planAtlasCascadeDeleteDeltas(atlas, target, { ownedStoryUnitIds });
      if (
        volAtlasPlan.removedIds.length ||
        volAtlasPlan.updatedIds.length ||
        volAtlasPlan.blockedByLocks.length
      ) {
        applyAtlasCascadeRefs(volAtlasPlan, '分卷挂载的图谱规划/候选元素将同步清理');
      }
      if (hardNarrativeConflicts.length > 0) {
        recommendedSoftAction = {
          action: 'reassign_episodes_before_remove_volume',
          summaryZh: '卷下已有落盘正文章节，建议先将对应集纲重分配至保留卷，再移除空卷。',
        };
      }
      break;
    }

    case 'story_unit': {
      const allUnits = collectAllOutlineStoryUnits(project);
      const matchedUnit = allUnits.find((entry) => entry.unit.id === target.id);
      exists = Boolean(matchedUnit);
      for (const { unit, pathPrefix } of allUnits) {
        if (unit.id !== target.id && unit.supplies_prerequisite_for?.includes(target.id)) {
          pushRef(
            autoCleanableRefs,
            'outline_v2',
            `${pathPrefix}.supplies_prerequisite_for`,
            `故事单元 "${unit.title ?? unit.id}" 的前置供能目标指向本单元`,
            unit.id,
          );
        }
      }
      for (const ep of episodes) {
        if (ep.unit_ref === target.id || ep.story_unit_id === target.id) {
          pushRef(
            autoCleanableRefs,
            'episode_outlines',
            `episode_outlines.${ep.id}.unit_ref`,
            `集纲 "${ep.title ?? ep.id}" 关联此故事单元`,
            ep.id,
          );
        }
      }
      const unitAtlasPlan = planAtlasCascadeDeleteDeltas(atlas, target);
      if (
        unitAtlasPlan.removedIds.length ||
        unitAtlasPlan.updatedIds.length ||
        unitAtlasPlan.blockedByLocks.length
      ) {
        applyAtlasCascadeRefs(unitAtlasPlan, '故事单元挂载的图谱规划/候选元素将同步清理');
      }
      break;
    }

    case 'episode': {
      const ep = episodes.find((e) => e.id === target.id);
      exists = Boolean(ep);
      for (const ch of chapters) {
        const matches = ch.episodeRefs?.includes(target.id) || (ep && ch.sort_order === ep.index);
        if (matches) {
          const hasProse = chapterHasLandedProse(ch, extraSignals);
          pushRef(
            hasProse ? hardNarrativeConflicts : reassignableRefs,
            'novel.chapters',
            `novel.chapters.${ch.id}`,
            `章节 "${ch.title}" 绑定或对应本集`,
            ch.id,
          );
        }
      }
      for (const other of episodes) {
        if (other.id !== target.id && other.dependsOn?.includes(target.id)) {
          pushRef(
            reassignableRefs,
            'episode_outlines',
            `episode_outlines.${other.id}.dependsOn`,
            `第 ${other.index} 集依赖本集`,
            other.id,
          );
        }
      }
      for (const sc of scenes) {
        if (resolveSceneEpisodeIds(sc).includes(target.id)) {
          pushRef(
            autoCleanableRefs,
            'scene_graph',
            `scene_graph.nodes.${sc.id}`,
            `场景 "${sc.title ?? sc.id}" 挂接或跨章呈现于本集`,
            sc.id,
          );
        }
      }
      for (const pr of promises) {
        if (pr.deadlineEpisodeId === target.id) {
          pushRef(
            reassignableRefs,
            'promise_registry',
            `promise_registry.promises.${pr.id}.deadlineEpisodeId`,
            `伏笔 "${pr.title ?? pr.id}" 将本集设为最后兑现期限`,
            pr.id,
          );
        }
      }
      if (
        promiseBeats.some((b) => b.episodeId === target.id) ||
        arrangements.some((a) => a.episodeId === target.id) ||
        occurrences.some((o) => o.episodeId === target.id) ||
        promises.some((pr) => pr.milestones?.some((m) => m.episodeId === target.id))
      ) {
        pushRef(
          autoCleanableRefs,
          'promise_registry',
          'promise_registry',
          '存在绑定本集的伏笔安排或发生记录',
        );
      }
      if (infoEntries.some((e) => e.episodeId === target.id)) {
        pushRef(
          autoCleanableRefs,
          'info_release_map',
          'info_release_map.entries',
          '信息释放表存在绑定本集的条目',
        );
      }
      if (arcBeats.some((b) => b.episodeId === target.id)) {
        pushRef(
          autoCleanableRefs,
          'arc_registry',
          'arc_registry.beats',
          '弧账本存在本集的节拍记录',
        );
      }
      for (const entry of findActiveAtlasStoryChangeEntriesForTargets(
        atlas,
        new Set([target.id]),
      )) {
        pushRef(
          autoCleanableRefs,
          'atlas',
          `atlas.history.${entry.operationId}`,
          `图谱剧情演变历史 "${entry.operationId}" 将按选择性逆操作精确回退`,
          entry.operationId,
        );
      }
      break;
    }

    case 'scene': {
      const scNode = scenes.find((s) => s.id === target.id);
      const scriptScene = project.script?.scenes?.find((s) => s.id === target.id);
      exists = Boolean(scNode || scriptScene);

      for (const edge of edges) {
        if (edge.from === target.id || edge.to === target.id) {
          pushRef(
            autoCleanableRefs,
            'scene_graph',
            `scene_graph.edges.${edge.id}`,
            `因果/悬念边 "${edge.id}" 连接该场景`,
            edge.id,
          );
        }
      }
      for (const line of lines) {
        if (
          line.convergence_target === target.id ||
          (line.visibility?.status === 'hidden-until' && line.visibility.target === target.id)
        ) {
          pushRef(
            reassignableRefs,
            'scene_graph',
            `scene_graph.lines.${line.id}`,
            `故事线 "${line.name ?? line.id}" 将该场设为收束或显露锚点`,
            line.id,
          );
        }
      }
      for (const ch of chapters) {
        if (ch.sceneSpanBindings?.some((b) => b.sceneId === target.id)) {
          const hasProse = chapterHasLandedProse(ch, extraSignals);
          pushRef(
            hasProse ? hardNarrativeConflicts : autoCleanableRefs,
            'novel.chapters',
            `novel.chapters.${ch.id}.sceneSpanBindings`,
            `章节 "${ch.title}" 绑定了本场景段落`,
            ch.id,
          );
        }
      }
      for (const b of promiseBeats) {
        if (b.sceneRef === target.id) {
          pushRef(
            autoCleanableRefs,
            'promise_registry',
            `promise_registry.beats.${b.id}`,
            '伏笔节拍锚定本场景',
            b.id,
          );
        }
      }
      for (const a of arrangements) {
        if (a.sceneRef === target.id) {
          pushRef(
            autoCleanableRefs,
            'promise_registry',
            `promise_registry.arrangements.${a.id}`,
            '伏笔安排锚定本场景',
            a.id,
          );
        }
      }
      for (const o of occurrences) {
        if (o.sceneRef === target.id) {
          pushRef(
            hardNarrativeConflicts,
            'promise_registry',
            `promise_registry.occurrences.${o.id}`,
            '已落盘正文伏笔发生记录锚定本场景',
            o.id,
          );
        }
      }
      for (const pr of promises) {
        for (const m of pr.milestones ?? []) {
          if (m.sceneId !== target.id) continue;
          pushRef(
            m.track === 'manuscript_verified' ? hardNarrativeConflicts : autoCleanableRefs,
            'promise_registry',
            `promise_registry.promises.${pr.id}.milestones.${m.id}`,
            m.track === 'manuscript_verified'
              ? '已核验正文伏笔里程碑锚定本场景'
              : '伏笔里程碑锚定本场景',
            m.id,
          );
        }
      }
      for (const e of infoEntries) {
        if (e.sceneRef === target.id) {
          pushRef(
            autoCleanableRefs,
            'info_release_map',
            `info_release_map.entries.${e.id}`,
            '信息释放计划挂接本场景',
            e.id,
          );
        }
      }
      if (project.pacing_curve?.points?.some((p) => p.refId === target.id)) {
        pushRef(
          autoCleanableRefs,
          'pacing_curve',
          `pacing_curve.points.${target.id}`,
          '节奏曲线点指向本场景',
        );
      }
      if (project.emotion_curve?.points?.some((p) => p.refId === target.id)) {
        pushRef(
          autoCleanableRefs,
          'emotion_curve',
          `emotion_curve.points.${target.id}`,
          '情绪曲线点指向本场景',
        );
      }
      for (const shot of shots) {
        if (shot.source_ref?.module === 'script' && shot.source_ref.entity_id === target.id) {
          pushRef(
            hardNarrativeConflicts,
            'storyboard',
            `storyboard.shots.${shot.id}`,
            `分镜 "${shot.id}" 引用了本剧本场景`,
            shot.id,
          );
        }
      }
      atlasCascadePlan = planAtlasCascadeDeleteDeltas(atlas, target);
      for (const r of atlasCascadePlan.removedIds) {
        pushRef(
          autoCleanableRefs,
          'atlas',
          `atlas.${r.collection}.${r.id}`,
          `图谱场景绑定 "${r.id}" 将同步清理`,
          r.id,
        );
      }
      break;
    }

    case 'storyline': {
      const line = lines.find((l) => l.id === target.id);
      exists = Boolean(line);
      for (const sc of scenes) {
        if (sc.lineTags?.includes(target.id)) {
          const exclusive = sc.lineTags.length === 1;
          pushRef(
            exclusive ? reassignableRefs : autoCleanableRefs,
            'scene_graph',
            `scene_graph.nodes.${sc.id}.lineTags`,
            `场景 "${sc.title ?? sc.id}" 属于该故事线`,
            sc.id,
          );
        }
      }
      if (arcBeats.some((b) => b.arcRef === target.id && b.arcKind === 'line')) {
        pushRef(
          autoCleanableRefs,
          'arc_registry',
          `arc_registry.beats[${target.id}]`,
          '弧账本存在该故事线的线弧节拍',
        );
      }
      break;
    }

    case 'atlas_entity': {
      const plan = planAtlasCascadeDeleteDeltas(atlas, target);
      exists = plan.seedIds.length > 0;
      applyAtlasCascadeRefs(plan, '关联图谱实体将按拓扑依赖级联移除', true);
      const removedAtlasIds = new Set(plan.removedIds.map((r) => r.id));
      if (removedAtlasIds.size > 0) {
        for (const phase of project.outline_v2?.phases ?? []) {
          if (phase.map_location_refs?.some((id) => removedAtlasIds.has(id))) {
            pushRef(
              autoCleanableRefs,
              'outline_v2',
              `outline_v2.phases.${phase.id}.map_location_refs`,
              `分卷 "${phase.title ?? phase.id}" 的关联地图地点列表引用了待删图谱实体`,
              phase.id,
            );
          }
          const sa = phase.spatial_anchor;
          if (
            (sa?.primaryDomainId && removedAtlasIds.has(sa.primaryDomainId)) ||
            (sa?.primaryMapId && removedAtlasIds.has(sa.primaryMapId)) ||
            (sa?.primaryRegionObjectId && removedAtlasIds.has(sa.primaryRegionObjectId))
          ) {
            pushRef(
              autoCleanableRefs,
              'outline_v2',
              `outline_v2.phases.${phase.id}.spatial_anchor`,
              `分卷 "${phase.title ?? phase.id}" 的空间主锚点引用了待删图谱实体`,
              phase.id,
            );
          }
        }
        for (const { unit, pathPrefix } of collectAllOutlineStoryUnits(project)) {
          if (spatialTrajectoryReferencesAny(unit.spatial_trajectory, removedAtlasIds)) {
            pushRef(
              autoCleanableRefs,
              'outline_v2',
              `${pathPrefix}.spatial_trajectory`,
              `故事单元 "${unit.title ?? unit.id}" 的空间路线轨迹引用了待删图谱实体`,
              unit.id,
            );
          }
        }
      }
      break;
    }

    case 'promise': {
      const pr = promises.find((p) => p.id === target.id);
      exists = Boolean(pr);
      for (const b of promiseBeats) {
        if (b.promiseId === target.id) {
          pushRef(
            autoCleanableRefs,
            'promise_registry',
            `promise_registry.beats.${b.id}`,
            '伏笔遗留节拍将一并移除',
            b.id,
          );
        }
      }
      for (const a of arrangements) {
        if (a.promiseId === target.id) {
          pushRef(
            autoCleanableRefs,
            'promise_registry',
            `promise_registry.arrangements.${a.id}`,
            '伏笔规划安排将一并移除',
            a.id,
          );
        }
      }
      for (const o of occurrences) {
        if (o.promiseId === target.id) {
          pushRef(
            hardNarrativeConflicts,
            'promise_registry',
            `promise_registry.occurrences.${o.id}`,
            `伏笔 "${pr?.title ?? target.id}" 已在正文产生 ${o.kind} 锚定记录`,
            o.id,
          );
        }
      }
      for (const other of promises) {
        if (other.id !== target.id && other.related_promise_ids?.includes(target.id)) {
          pushRef(
            autoCleanableRefs,
            'promise_registry',
            `promise_registry.promises.${other.id}.related_promise_ids`,
            `其他伏笔 "${other.title ?? other.id}" 引用了本伏笔`,
            other.id,
          );
        }
      }
      if (pr?.status === 'open' && hardNarrativeConflicts.length > 0) {
        recommendedSoftAction = {
          action: 'abandon_or_pause_promise',
          summaryZh:
            '该伏笔已在已写正文中埋设，建议改为“废弃（abandoned）”或“暂缓”以保留追溯记录。',
        };
      }
      break;
    }

    case 'arc': {
      const matchingBeats = arcBeats.filter((b) => b.arcRef === target.id);
      exists = matchingBeats.length > 0;
      for (const b of matchingBeats) {
        pushRef(
          b.action === 'close' ? hardNarrativeConflicts : autoCleanableRefs,
          'arc_registry',
          `arc_registry.beats.${b.id}`,
          `第 ${b.episodeIndex} 集存在该弧的 ${b.action} 节拍`,
          b.id,
        );
      }
      for (const d of decisions) {
        if (d.scopeRef === target.id || d.linkedEntityIds?.includes(target.id)) {
          pushRef(
            reassignableRefs,
            'story_decisions',
            `novel.story_decisions.${d.id}`,
            `创作决策 "${d.id}" 指向该弧`,
            d.id,
          );
        }
      }
      break;
    }

    case 'growth_curve': {
      exists = growthCurves.some((g) => g.character_id === target.id);
      const charCard = cards.find((c) => c.id === target.id);
      if (charCard && isCardLocked(charCard)) {
        pushRef(
          hardNarrativeConflicts,
          'asset_cards',
          `asset_cards.${charCard.id}`,
          `对应角色卡 "${charCard.name}" 处于锁定保护态`,
          charCard.id,
        );
      }
      if (arcBeats.some((b) => b.arcRef === `growth:${target.id}` || b.arcRef === target.id)) {
        pushRef(
          autoCleanableRefs,
          'arc_registry',
          `arc_registry.beats[growth:${target.id}]`,
          '弧账本中关联成长弧节拍将一并移除',
        );
      }
      break;
    }

    case 'info_release': {
      exists = infoEntries.some((e) => e.id === target.id);
      break;
    }

    case 'story_decision': {
      const decision = decisions.find((d) => d.id === target.id);
      exists = Boolean(decision);
      if (decision?.status === 'decided') {
        pushRef(
          hardNarrativeConflicts,
          'story_decisions',
          `novel.story_decisions.${decision.id}`,
          '该创作决策已获作者确认，直接删除会丢失历史决策依据',
          decision.id,
        );
        recommendedSoftAction = {
          action: 'supersede_story_decision',
          summaryZh: '建议将已确认的创作决策标记为 superseded（被取代），而非物理删除。',
        };
      }
      break;
    }

    case 'workbench_draft': {
      const draft = extraSignals?.workbenchDrafts?.find((d) => d.id === target.id);
      exists = Boolean(draft);
      if (draft?.status === 'applied') {
        pushRef(
          hardNarrativeConflicts,
          'workbench_drafts',
          `workbench_drafts.${draft.id}`,
          '该工作台草稿已应用落盘，删除草稿记录不影响已写入正文',
          draft.id,
        );
      }
      break;
    }

    case 'deep_inquiry_run': {
      const run = extraSignals?.deepInquiryRuns?.find((r) => r.id === target.id);
      exists = Boolean(run);
      break;
    }

    case 'visual_asset': {
      const shotMatches = shots.filter((s) => s.image_url === target.id);
      const isCover = project.meta?.cover_image === target.id;
      const visualAtlasPlan = planAtlasCascadeDeleteDeltas(atlas, target, {
        visualAssetAliases: extraSignals?.visualAssetAliases,
      });
      const hasAtlasVisualRefs =
        visualAtlasPlan.removedIds.length > 0 || visualAtlasPlan.updatedIds.length > 0;
      const extCount = extraSignals?.visualAssetUsageCount?.[target.id] ?? 0;
      exists = shotMatches.length > 0 || isCover || hasAtlasVisualRefs || extCount > 0;

      if (isCover) {
        pushRef(reassignableRefs, 'project.meta', 'meta.cover_image', '该图片当前被设为书籍封面');
      }
      for (const s of shotMatches) {
        pushRef(
          hardNarrativeConflicts,
          'storyboard',
          `storyboard.shots.${s.id}`,
          `分镜 "${s.id}" 正在使用该视觉资产`,
          s.id,
        );
        for (const clip of clips) {
          if (clip.shot_id === s.id) {
            pushRef(
              hardNarrativeConflicts,
              'video',
              `video.clips.${clip.id}`,
              `视频片段 "${clip.id}" 依赖分镜 "${s.id}"`,
              clip.id,
            );
          }
        }
      }
      if (hasAtlasVisualRefs) {
        atlasCascadePlan = visualAtlasPlan;
        for (const r of visualAtlasPlan.removedIds) {
          pushRef(
            autoCleanableRefs,
            'atlas',
            `atlas.${r.collection}.${r.id}`,
            `图谱视觉资产条目 "${r.id}" 将同步清理`,
            r.id,
          );
        }
        for (const u of visualAtlasPlan.updatedIds) {
          pushRef(
            reassignableRefs,
            'atlas',
            `atlas.${u.collection}.${u.id}`,
            u.collection === 'maps'
              ? `图谱地图 "${u.id}" 使用了该底图，移除后将清除底图绑定`
              : `图谱地标对象 "${u.id}" 引用了该概念图，移除后将清除视觉引用`,
            u.id,
          );
        }
      }
      break;
    }

    case 'material': {
      const mat = extraSignals?.materials?.find((m) => m.id === target.id);
      exists = Boolean(mat);
      for (const linkedId of mat?.linkedIds ?? []) {
        pushRef(
          autoCleanableRefs,
          'materials',
          `materials.${target.id}.linkedIds`,
          `参考资料关联至实体 "${linkedId}"`,
          linkedId,
        );
      }
      break;
    }

    case 'project': {
      exists = Boolean(project.meta?.id === target.id || project.meta);
      const writtenCount = chapters.filter((c) => chapterHasLandedProse(c, extraSignals)).length;
      if (writtenCount > 0 || cards.length > 0) {
        pushRef(
          hardNarrativeConflicts,
          'project',
          `project.${target.id}`,
          `项目 "${project.meta?.name ?? target.id}" 包含 ${writtenCount} 个已写章节与 ${cards.length} 张设定卡，删除整本作品不可恢复`,
          target.id,
        );
        blockedReason =
          '删除整本作品属于高危不可逆操作，必须经过明确确认并同时清理正文、图谱与派生索引。';
      }
      break;
    }
  }

  const totalRefs =
    autoCleanableRefs.length + reassignableRefs.length + hardNarrativeConflicts.length;
  const summaryZh = !exists
    ? `未在当前项目中找到目标 ${target.kind}:${target.id}。`
    : `影响扫描完成：发现 ${hardNarrativeConflicts.length} 项硬叙事/锁定冲突、${reassignableRefs.length} 项可重绑定引用、${autoCleanableRefs.length} 项可自动级联清理引用（共 ${totalRefs} 处）。`;

  return {
    target,
    basisRevision,
    exists,
    autoCleanableRefs,
    reassignableRefs,
    hardNarrativeConflicts,
    ...(recommendedSoftAction ? { recommendedSoftAction } : {}),
    ...(blockedReason ? { blockedReason } : {}),
    ...(recommendedChapterPolicy ? { recommendedChapterPolicy } : {}),
    ...(atlasCascadePlan ? { atlasCascadePlan } : {}),
    summaryZh,
  };
}

// ── Project YAML Cascade Executor ─────────────────────────────────────────

function cloneProjectForDelete<T extends SafeDeleteProjectInput>(project: T): T {
  return structuredClone(project);
}

function addExternalHint(
  hints: ExternalCleanupHint[],
  store: ExternalCleanupHint['store'],
  action: string,
  ids: string[],
): void {
  if (ids.length === 0) return;
  hints.push({ store, action, ids });
}

function unbindEpisodeReferences(
  next: SafeDeleteProjectInput,
  episodeId: string,
  removedRefs: string[],
  updatedRefs: string[],
): void {
  if (next.novel?.chapters) {
    for (const ch of next.novel.chapters) {
      if (ch.episodeRefs?.includes(episodeId)) {
        ch.episodeRefs = ch.episodeRefs.filter((id) => id !== episodeId);
        updatedRefs.push(`novel.chapters.${ch.id}.episodeRefs`);
      }
    }
  }
  if (next.episode_outlines) {
    for (const ep of next.episode_outlines) {
      if (ep.dependsOn?.includes(episodeId)) {
        ep.dependsOn = ep.dependsOn.filter((id) => id !== episodeId);
        updatedRefs.push(`episode_outlines.${ep.id}.dependsOn`);
      }
    }
  }
  if (next.scene_graph?.nodes) {
    for (const sc of next.scene_graph.nodes) {
      if (sc.episodeId === episodeId) {
        delete sc.episodeId;
        updatedRefs.push(`scene_graph.nodes.${sc.id}.episodeId`);
      }
      if (sc.presentationSpans?.some((sp) => sp.episodeId === episodeId)) {
        const filtered = sc.presentationSpans.filter((sp) => sp.episodeId !== episodeId);
        if (filtered.length > 0) sc.presentationSpans = filtered;
        else delete sc.presentationSpans;
        updatedRefs.push(`scene_graph.nodes.${sc.id}.presentationSpans`);
      }
      if (sc.placement?.status === 'scheduled' && sc.placement.episodeIds.includes(episodeId)) {
        const remaining = sc.placement.episodeIds.filter((id) => id !== episodeId);
        sc.placement =
          remaining.length > 0
            ? {
                ...sc.placement,
                episodeIds: remaining,
                ...(sc.placement.span ? { span: remaining.length > 1 ? 'multi' : 'single' } : {}),
              }
            : { status: 'unscheduled' };
        updatedRefs.push(`scene_graph.nodes.${sc.id}.placement`);
      }
    }
  }
  if (next.promise_registry) {
    for (const pr of next.promise_registry.promises ?? []) {
      if (pr.deadlineEpisodeId === episodeId) {
        delete pr.deadlineEpisodeId;
        updatedRefs.push(`promise_registry.promises.${pr.id}.deadlineEpisodeId`);
      }
      if (pr.milestones?.some((m) => m.episodeId === episodeId)) {
        pr.milestones = pr.milestones.filter((m) => m.episodeId !== episodeId);
        updatedRefs.push(`promise_registry.promises.${pr.id}.milestones`);
      }
    }
    const prevBeats = next.promise_registry.beats?.length ?? 0;
    if (next.promise_registry.beats) {
      next.promise_registry.beats = next.promise_registry.beats.filter(
        (b) => b.episodeId !== episodeId,
      );
      if (next.promise_registry.beats.length !== prevBeats)
        removedRefs.push('promise_registry.beats');
    }
    const prevArr = next.promise_registry.arrangements?.length ?? 0;
    if (next.promise_registry.arrangements) {
      next.promise_registry.arrangements = next.promise_registry.arrangements.filter(
        (a) => a.episodeId !== episodeId,
      );
      if (next.promise_registry.arrangements.length !== prevArr) {
        removedRefs.push('promise_registry.arrangements');
      }
    }
    const prevOcc = next.promise_registry.occurrences?.length ?? 0;
    if (next.promise_registry.occurrences) {
      next.promise_registry.occurrences = next.promise_registry.occurrences.filter(
        (o) => o.episodeId !== episodeId,
      );
      if (next.promise_registry.occurrences.length !== prevOcc) {
        removedRefs.push('promise_registry.occurrences');
      }
    }
  }
  if (next.info_release_map?.entries) {
    const before = next.info_release_map.entries.length;
    next.info_release_map.entries = next.info_release_map.entries.filter(
      (e) => e.episodeId !== episodeId,
    );
    if (next.info_release_map.entries.length !== before) {
      removedRefs.push('info_release_map.entries');
    }
  }
  if (next.growth_curve !== undefined) {
    const curves = normalizeGrowthCurves(next.growth_curve);
    let touched = false;
    for (const g of curves) {
      if (g.linked_episode_ids?.includes(episodeId)) {
        g.linked_episode_ids = g.linked_episode_ids.filter((id) => id !== episodeId);
        touched = true;
      }
      for (const tp of g.turning_points ?? []) {
        if (tp.linked_episode_ids?.includes(episodeId)) {
          tp.linked_episode_ids = tp.linked_episode_ids.filter((id) => id !== episodeId);
          touched = true;
        }
      }
    }
    if (touched) {
      next.growth_curve = curves;
      updatedRefs.push('growth_curve');
    }
  }
  if (next.arc_registry?.beats) {
    const before = next.arc_registry.beats.length;
    next.arc_registry.beats = next.arc_registry.beats.filter((b) => b.episodeId !== episodeId);
    if (next.arc_registry.beats.length !== before) removedRefs.push('arc_registry.beats');
  }
  for (const card of next.asset_cards ?? []) {
    for (const mask of card.masqueradeIdentities ?? []) {
      if (mask.plannedRevealEpisodeRef === episodeId) {
        delete mask.plannedRevealEpisodeRef;
        updatedRefs.push(`asset_cards.${card.id}.masqueradeIdentities`);
      }
    }
    for (const arc of card.suppressionArcs ?? []) {
      if (arc.fromEpisodeId === episodeId) {
        delete arc.fromEpisodeId;
        updatedRefs.push(`asset_cards.${card.id}.suppressionArcs`);
      }
      if (arc.toEpisodeId === episodeId) {
        delete arc.toEpisodeId;
        updatedRefs.push(`asset_cards.${card.id}.suppressionArcs`);
      }
    }
  }
  if (next.novel?.story_decisions) {
    for (const d of next.novel.story_decisions) {
      if (d.episodeId === episodeId) {
        delete d.episodeId;
        updatedRefs.push(`novel.story_decisions.${d.id}.episodeId`);
      }
      if (d.relatedEpisodeId === episodeId) {
        delete d.relatedEpisodeId;
        updatedRefs.push(`novel.story_decisions.${d.id}.relatedEpisodeId`);
      }
    }
  }
}

function unbindSceneReferences(
  next: SafeDeleteProjectInput,
  sceneId: string,
  removedRefs: string[],
  updatedRefs: string[],
): void {
  if (next.scene_graph?.edges) {
    const before = next.scene_graph.edges.length;
    next.scene_graph.edges = next.scene_graph.edges.filter(
      (e) => e.from !== sceneId && e.to !== sceneId,
    );
    if (next.scene_graph.edges.length !== before) removedRefs.push('scene_graph.edges');
  }
  if (next.scene_graph?.lines) {
    for (const line of next.scene_graph.lines) {
      if (line.convergence_target === sceneId) {
        delete line.convergence_target;
        updatedRefs.push(`scene_graph.lines.${line.id}.convergence_target`);
      }
      if (line.visibility?.status === 'hidden-until' && line.visibility.target === sceneId) {
        line.visibility = { status: 'open' };
        updatedRefs.push(`scene_graph.lines.${line.id}.visibility`);
      }
    }
  }
  for (const ch of next.novel?.chapters ?? []) {
    if (ch.sceneSpanBindings?.some((b) => b.sceneId === sceneId)) {
      ch.sceneSpanBindings = ch.sceneSpanBindings.filter((b) => b.sceneId !== sceneId);
      updatedRefs.push(`novel.chapters.${ch.id}.sceneSpanBindings`);
    }
  }
  if (next.promise_registry) {
    for (const key of ['beats', 'arrangements', 'occurrences'] as const) {
      const arr = next.promise_registry[key];
      if (!arr) continue;
      const filtered = arr.filter((row) => row.sceneRef !== sceneId);
      if (filtered.length !== arr.length) {
        (next.promise_registry as Record<string, unknown>)[key] = filtered;
        removedRefs.push(`promise_registry.${key}`);
      }
    }
    for (const pr of next.promise_registry.promises ?? []) {
      if (pr.milestones?.some((m) => m.sceneId === sceneId)) {
        pr.milestones = pr.milestones.filter((m) => m.sceneId !== sceneId);
        updatedRefs.push(`promise_registry.promises.${pr.id}.milestones`);
      }
    }
  }
  if (next.info_release_map?.entries) {
    const before = next.info_release_map.entries.length;
    next.info_release_map.entries = next.info_release_map.entries.filter(
      (e) => e.sceneRef !== sceneId,
    );
    if (next.info_release_map.entries.length !== before)
      removedRefs.push('info_release_map.entries');
  }
  if (next.pacing_curve?.points) {
    const before = next.pacing_curve.points.length;
    next.pacing_curve.points = next.pacing_curve.points.filter((p) => p.refId !== sceneId);
    if (next.pacing_curve.points.length !== before) removedRefs.push('pacing_curve.points');
  }
  if (next.emotion_curve?.points) {
    const before = next.emotion_curve.points.length;
    next.emotion_curve.points = next.emotion_curve.points.filter((p) => p.refId !== sceneId);
    if (next.emotion_curve.points.length !== before) removedRefs.push('emotion_curve.points');
  }
  if (next.storyboard?.shots) {
    for (const shot of next.storyboard.shots) {
      if (shot.source_ref?.module === 'script' && shot.source_ref.entity_id === sceneId) {
        delete shot.source_ref;
        updatedRefs.push(`storyboard.shots.${shot.id}.source_ref`);
      }
    }
  }
}

/**
 * Applies a safe cascading deletion over `project.yaml` structures and emits
 * structured external cleanup hints for Atlas/SQLite/disk layers.
 */
export function applyProjectDeleteCascade<TProject extends SafeDeleteProjectInput>(
  project: TProject,
  targetInput: DeleteTarget,
  options: DeleteCascadeOptions = {},
  atlas?: AtlasWorkspace | null,
  extraSignals?: DeleteAnalysisSignals,
): DeleteCascadeResult<TProject> {
  const report = analyzeProjectDeleteImpact(project, atlas, targetInput, {
    ...extraSignals,
    confirmUnlockLocked: options.confirmUnlockLocked ?? extraSignals?.confirmUnlockLocked,
  });
  const target = report.target;
  const next = cloneProjectForDelete(project);
  const removedRefs: string[] = [];
  const updatedRefs: string[] = [];
  const externalCleanupHints: ExternalCleanupHint[] = [];

  if (options.dryRun || !report.exists) {
    return {
      applied: false,
      dryRun: Boolean(options.dryRun),
      report,
      nextProject: next,
      removedRefs,
      updatedRefs,
      externalCleanupHints,
    };
  }

  // Enforce lock & explicit confirmation guards unless overridden cleanly.
  if (report.blockedReason && !options.forceHardConflicts) {
    if (target.kind === 'setting_card' && options.confirmUnlockLocked) {
      // Explicit unlock confirmed by author: proceed unless project-level delete.
    } else {
      return {
        applied: false,
        dryRun: false,
        report,
        nextProject: next,
        removedRefs,
        updatedRefs,
        externalCleanupHints,
      };
    }
  }

  switch (target.kind) {
    case 'setting_card': {
      if (next.asset_cards) {
        const before = next.asset_cards.length;
        next.asset_cards = next.asset_cards.filter((c) => c.id !== target.id);
        if (next.asset_cards.length !== before) removedRefs.push(`asset_cards.${target.id}`);
        for (const card of next.asset_cards) {
          if (card.relationships?.some((r) => r.targetId === target.id)) {
            card.relationships = card.relationships.filter((r) => r.targetId !== target.id);
            updatedRefs.push(`asset_cards.${card.id}.relationships`);
          }
          if (card.basics && card.basics.headquarters === target.id) {
            if (options.reassignments?.fallbackLocationId) {
              card.basics.headquarters = options.reassignments.fallbackLocationId;
            } else {
              delete card.basics.headquarters;
            }
            updatedRefs.push(`asset_cards.${card.id}.basics.headquarters`);
          }
          for (const mask of card.masqueradeIdentities ?? []) {
            if (mask.knownByCharacterIds?.includes(target.id)) {
              mask.knownByCharacterIds = mask.knownByCharacterIds.filter((id) => id !== target.id);
              updatedRefs.push(`asset_cards.${card.id}.masqueradeIdentities`);
            }
          }
        }
      }
      if (next.assets) {
        for (const group of ['characters', 'locations', 'props'] as const) {
          const list = next.assets[group];
          if (!list) continue;
          const before = list.length;
          (next.assets as Record<string, unknown>)[group] = list.filter((x) => x.id !== target.id);
          if ((next.assets[group]?.length ?? 0) !== before) {
            removedRefs.push(`assets.${group}.${target.id}`);
          }
        }
        for (const ch of next.assets.characters ?? []) {
          if (ch.relationships?.some((r) => r.character_id === target.id)) {
            ch.relationships = ch.relationships.filter((r) => r.character_id !== target.id);
            updatedRefs.push(`assets.characters.${ch.id}.relationships`);
          }
        }
      }
      if (next.relationship_graph) {
        const removedNodeIds = new Set<string>([target.id]);
        if (next.relationship_graph.nodes) {
          next.relationship_graph.nodes = next.relationship_graph.nodes.filter((n) => {
            if (n.assetCardId === target.id || n.id === target.id) {
              removedNodeIds.add(n.id);
              return false;
            }
            return true;
          });
          removedRefs.push('relationship_graph.nodes');
        }
        if (next.relationship_graph.edges) {
          const before = next.relationship_graph.edges.length;
          next.relationship_graph.edges = next.relationship_graph.edges.filter(
            (e) =>
              !removedNodeIds.has(e.from) &&
              !removedNodeIds.has(e.to) &&
              e.perspectiveCardId !== target.id,
          );
          if (next.relationship_graph.edges.length !== before) {
            removedRefs.push('relationship_graph.edges');
          }
        }
      }
      for (const sc of next.scene_graph?.nodes ?? []) {
        if (sc.assetRefs?.includes(target.id)) {
          sc.assetRefs = sc.assetRefs.filter((id) => id !== target.id);
          updatedRefs.push(`scene_graph.nodes.${sc.id}.assetRefs`);
        }
        if (sc.locationIds?.includes(target.id)) {
          sc.locationIds = sc.locationIds.filter((id) => id !== target.id);
          updatedRefs.push(`scene_graph.nodes.${sc.id}.locationIds`);
        }
        if (sc.location_refs?.includes(target.id)) {
          sc.location_refs = sc.location_refs.filter((id) => id !== target.id);
          updatedRefs.push(`scene_graph.nodes.${sc.id}.location_refs`);
        }
      }
      for (const line of next.scene_graph?.lines ?? []) {
        if (line.thread_ref === target.id) {
          delete line.thread_ref;
          updatedRefs.push(`scene_graph.lines.${line.id}.thread_ref`);
        }
      }
      for (const ep of next.episode_outlines ?? []) {
        if (ep.character_progressions?.some((p) => p.characterId === target.id)) {
          ep.character_progressions = ep.character_progressions.filter(
            (p) => p.characterId !== target.id,
          );
          updatedRefs.push(`episode_outlines.${ep.id}.character_progressions`);
        }
      }
      if (next.growth_curve !== undefined) {
        const curves = normalizeGrowthCurves(next.growth_curve);
        const filtered = curves.filter((g) => g.character_id !== target.id);
        if (filtered.length !== curves.length) {
          next.growth_curve = filtered;
          removedRefs.push(`growth_curve.${target.id}`);
        }
      }
      for (const pt of next.emotion_curve?.points ?? []) {
        if (pt.characters?.some((c) => c.characterId === target.id)) {
          pt.characters = pt.characters.filter((c) => c.characterId !== target.id);
          updatedRefs.push(`emotion_curve.points.${pt.refId}`);
        }
      }
      for (const pr of next.promise_registry?.promises ?? []) {
        if (pr.related_asset_ids?.includes(target.id)) {
          pr.related_asset_ids = pr.related_asset_ids.filter((id) => id !== target.id);
          updatedRefs.push(`promise_registry.promises.${pr.id}`);
        }
      }
      if (next.arc_registry?.beats) {
        const before = next.arc_registry.beats.length;
        next.arc_registry.beats = next.arc_registry.beats.filter(
          (b) => b.arcRef !== `growth:${target.id}`,
        );
        if (next.arc_registry.beats.length !== before) removedRefs.push('arc_registry.beats');
      }
      for (const d of next.novel?.story_decisions ?? []) {
        if (d.linkedEntityIds?.includes(target.id)) {
          d.linkedEntityIds = d.linkedEntityIds.filter((id) => id !== target.id);
          updatedRefs.push(`novel.story_decisions.${d.id}`);
        }
      }
      for (const sc of next.script?.scenes ?? []) {
        if (sc.location_id === target.id) {
          delete sc.location_id;
          updatedRefs.push(`script.scenes.${sc.id}.location_id`);
        }
        if (sc.dialogues?.some((d) => d.character_id === target.id)) {
          sc.dialogues = sc.dialogues.filter((d) => d.character_id !== target.id);
          updatedRefs.push(`script.scenes.${sc.id}.dialogues`);
        }
      }
      const locTargetIds = new Set([target.id]);
      for (const phase of next.outline_v2?.phases ?? []) {
        if (
          phase.map_location_refs?.some((id) =>
            matchesIdOrPrefixed(id, locTargetIds, ['location:']),
          )
        ) {
          phase.map_location_refs = phase.map_location_refs.filter(
            (id) => !matchesIdOrPrefixed(id, locTargetIds, ['location:']),
          );
          updatedRefs.push(`outline_v2.phases.${phase.id}.map_location_refs`);
        }
        if (
          matchesIdOrPrefixed(phase.spatial_anchor?.primaryRegionObjectId, locTargetIds, [
            'location:',
          ])
        ) {
          delete phase.spatial_anchor!.primaryRegionObjectId;
          updatedRefs.push(`outline_v2.phases.${phase.id}.spatial_anchor.primaryRegionObjectId`);
        }
      }
      for (const { unit, pathPrefix } of collectAllOutlineStoryUnits(next)) {
        if (stripSpatialTrajectoryRefs(unit, locTargetIds, ['location:'])) {
          updatedRefs.push(`${pathPrefix}.spatial_trajectory`);
        }
      }
      addExternalHint(externalCleanupHints, 'sqlite_cognition', 'delete_subject_facts', [
        target.id,
      ]);
      addExternalHint(externalCleanupHints, 'sqlite_world_state', 'delete_subject_state', [
        target.id,
      ]);
      break;
    }

    case 'chapter': {
      const chapters = next.novel?.chapters;
      if (!chapters) break;
      const idx = chapters.findIndex((c) => c.id === target.id);
      if (idx < 0) break;
      const ch = chapters[idx];
      const maxSort = Math.max(...chapters.map((c) => c.sort_order));
      const isLatest = ch.sort_order === maxSort;
      const policy =
        options.chapterPolicy ?? report.recommendedChapterPolicy ?? 'rollback_latest_keep_episode';

      if (!isLatest && policy.startsWith('rollback_latest_') && !options.forceHardConflicts) {
        return {
          applied: false,
          dryRun: false,
          report: {
            ...report,
            blockedReason:
              '非末章不能按末章回滚策略删除，请选择 intermediate_clear_keep_numbering 或 intermediate_remove_shift_numbering。',
          },
          nextProject: cloneProjectForDelete(project),
          removedRefs: [],
          updatedRefs: [],
          externalCleanupHints: [],
        };
      }

      const contentFiles = (ch.sections ?? []).map((s) => s.content_file);
      addExternalHint(externalCleanupHints, 'file_prose', 'delete_chapter_sections', contentFiles);
      addExternalHint(externalCleanupHints, 'sqlite_world_state', 'rollback_chapter_patches', [
        ch.id,
      ]);
      addExternalHint(externalCleanupHints, 'sqlite_cognition', 'rollback_chapter_facts', [ch.id]);
      const rollbackAtlasIds = new Set<string>([ch.id, ...(ch.episodeRefs ?? [])]);
      if (!ch.episodeRefs?.length) {
        const fallbackEp = next.episode_outlines?.find((e) => e.index === ch.sort_order);
        if (fallbackEp) rollbackAtlasIds.add(fallbackEp.id);
      }
      const matchedAtlasOps = findActiveAtlasStoryChangeEntriesForTargets(
        atlas,
        rollbackAtlasIds,
      ).map((h) => h.operationId);
      addExternalHint(externalCleanupHints, 'atlas', 'undo_atlas_story_changes', matchedAtlasOps);

      if (policy === 'intermediate_clear_keep_numbering') {
        ch.sections = [];
        ch.word_count = 0;
        ch.status = 'draft';
        delete ch.summary;
        delete ch.summary_source;
        delete ch.last_run_id;
        delete ch.generated_at;
        delete ch.content_rating;
        delete ch.sanitized_fact_summary;
        updatedRefs.push(`novel.chapters.${ch.id}`);
      } else {
        const deletedSortOrder = ch.sort_order;
        const linkedEpIds = new Set(ch.episodeRefs ?? []);
        if (linkedEpIds.size === 0) {
          const fallbackEp = next.episode_outlines?.find((e) => e.index === ch.sort_order);
          if (fallbackEp) linkedEpIds.add(fallbackEp.id);
        }

        chapters.splice(idx, 1);
        removedRefs.push(`novel.chapters.${ch.id}`);

        if (policy === 'intermediate_remove_shift_numbering') {
          for (const other of chapters) {
            if (other.sort_order > deletedSortOrder) {
              const oldNum = String(other.sort_order);
              other.sort_order -= 1;
              if (other.display_number === oldNum) {
                other.display_number = String(other.sort_order);
              }
              updatedRefs.push(`novel.chapters.${other.id}.sort_order`);
            }
          }
        }

        for (const other of chapters) {
          if (other.source_mainline_chapter_id === ch.id) {
            if (options.reassignments?.fallbackChapterId) {
              other.source_mainline_chapter_id = options.reassignments.fallbackChapterId;
            } else {
              delete other.source_mainline_chapter_id;
            }
            updatedRefs.push(`novel.chapters.${other.id}.source_mainline_chapter_id`);
          }
        }
        for (const pr of next.promise_registry?.promises ?? []) {
          if (pr.resolvedChapter === ch.id) {
            delete pr.resolvedChapter;
            if (pr.status === 'fulfilled') pr.status = 'open';
            updatedRefs.push(`promise_registry.promises.${pr.id}.resolvedChapter`);
          }
        }
        const chPromiseEpTargets = new Set<string>([
          ch.id,
          ...[...linkedEpIds].filter(
            (epId) => !chapters.some((c) => c.episodeRefs?.includes(epId)),
          ),
        ]);
        if (next.promise_registry?.beats) {
          const beforeBeats = next.promise_registry.beats.length;
          next.promise_registry.beats = next.promise_registry.beats.filter((b) => {
            const br = b as {
              episodeId?: string;
              chapterId?: string;
              sceneRef?: string;
              groundingRef?: { chapterId?: string };
            };
            return (
              br.episodeId !== ch.id &&
              br.chapterId !== ch.id &&
              br.sceneRef !== ch.id &&
              br.groundingRef?.chapterId !== ch.id &&
              !(br.episodeId && chPromiseEpTargets.has(br.episodeId))
            );
          });
          if (next.promise_registry.beats.length !== beforeBeats)
            removedRefs.push('promise_registry.beats');
        }
        if (next.promise_registry?.occurrences) {
          const beforeOcc = next.promise_registry.occurrences.length;
          next.promise_registry.occurrences = next.promise_registry.occurrences.filter((o) => {
            const or = o as {
              episodeId?: string;
              chapterId?: string;
              groundingRef?: { chapterId?: string };
            };
            return (
              or.episodeId !== ch.id &&
              or.chapterId !== ch.id &&
              or.groundingRef?.chapterId !== ch.id &&
              !(or.episodeId && chPromiseEpTargets.has(or.episodeId))
            );
          });
          if (next.promise_registry.occurrences.length !== beforeOcc)
            removedRefs.push('promise_registry.occurrences');
        }
        for (const pr of next.promise_registry?.promises ?? []) {
          if (
            pr.milestones?.some(
              (m) =>
                m.episodeId === ch.id ||
                m.sceneId === ch.id ||
                (m.episodeId !== undefined && chPromiseEpTargets.has(m.episodeId)),
            )
          ) {
            pr.milestones = pr.milestones.filter(
              (m) =>
                m.episodeId !== ch.id &&
                m.sceneId !== ch.id &&
                !(m.episodeId && chPromiseEpTargets.has(m.episodeId)),
            );
            updatedRefs.push(`promise_registry.promises.${pr.id}.milestones`);
          }
        }
        for (const shot of next.storyboard?.shots ?? []) {
          if (shot.source_ref?.module === 'novel' && shot.source_ref.entity_id === ch.id) {
            delete shot.source_ref;
            updatedRefs.push(`storyboard.shots.${shot.id}.source_ref`);
          }
        }

        if (policy === 'rollback_latest_with_episode' && next.episode_outlines) {
          for (const epId of linkedEpIds) {
            const shared = chapters.some((c) => c.episodeRefs?.includes(epId));
            if (shared) continue;
            const beforeEp = next.episode_outlines.length;
            next.episode_outlines = next.episode_outlines.filter((e) => e.id !== epId);
            if (next.episode_outlines.length !== beforeEp) {
              removedRefs.push(`episode_outlines.${epId}`);
              unbindEpisodeReferences(next, epId, removedRefs, updatedRefs);
            }
          }
        }
      }
      break;
    }

    case 'volume': {
      if (next.outline_v2?.phases) {
        const before = next.outline_v2.phases.length;
        next.outline_v2.phases = next.outline_v2.phases.filter((p) => p.id !== target.id);
        if (next.outline_v2.phases.length !== before)
          removedRefs.push(`outline_v2.phases.${target.id}`);
      }
      for (const ep of next.episode_outlines ?? []) {
        if (ep.phase_ref === target.id) {
          if (options.reassignments?.fallbackPhaseId)
            ep.phase_ref = options.reassignments.fallbackPhaseId;
          else delete ep.phase_ref;
          updatedRefs.push(`episode_outlines.${ep.id}.phase_ref`);
        }
      }
      for (const line of next.scene_graph?.lines ?? []) {
        if (line.phase_ref === target.id) {
          if (options.reassignments?.fallbackPhaseId)
            line.phase_ref = options.reassignments.fallbackPhaseId;
          else delete line.phase_ref;
          updatedRefs.push(`scene_graph.lines.${line.id}.phase_ref`);
        }
      }
      for (const card of next.asset_cards ?? []) {
        for (const arc of card.suppressionArcs ?? []) {
          if (arc.phaseRef === target.id) {
            if (options.reassignments?.fallbackPhaseId)
              arc.phaseRef = options.reassignments.fallbackPhaseId;
            else delete arc.phaseRef;
            updatedRefs.push(`asset_cards.${card.id}.suppressionArcs`);
          }
        }
      }
      if (next.arc_registry?.beats) {
        const before = next.arc_registry.beats.length;
        next.arc_registry.beats = next.arc_registry.beats.filter((b) => b.arcRef !== target.id);
        if (next.arc_registry.beats.length !== before) removedRefs.push('arc_registry.beats');
      }
      for (const unit of next.outline_v2?.story_units ?? []) {
        if (unit.phase_ref === target.id) {
          if (options.reassignments?.fallbackPhaseId)
            unit.phase_ref = options.reassignments.fallbackPhaseId;
          else delete unit.phase_ref;
          updatedRefs.push(`outline_v2.story_units.${unit.id}.phase_ref`);
        }
      }
      break;
    }

    case 'story_unit': {
      for (const phase of next.outline_v2?.phases ?? []) {
        if (phase.story_units) {
          const before = phase.story_units.length;
          phase.story_units = phase.story_units.filter((u) => u.id !== target.id);
          if (phase.story_units.length !== before) {
            removedRefs.push(`outline_v2.phases.${phase.id}.story_units.${target.id}`);
          }
        }
      }
      if (next.outline_v2?.story_units) {
        const before = next.outline_v2.story_units.length;
        next.outline_v2.story_units = next.outline_v2.story_units.filter((u) => u.id !== target.id);
        if (next.outline_v2.story_units.length !== before) {
          removedRefs.push(`outline_v2.story_units.${target.id}`);
        }
      }
      for (const { unit, pathPrefix } of collectAllOutlineStoryUnits(next)) {
        if (unit.supplies_prerequisite_for?.includes(target.id)) {
          unit.supplies_prerequisite_for = unit.supplies_prerequisite_for.filter(
            (id) => id !== target.id,
          );
          updatedRefs.push(`${pathPrefix}.supplies_prerequisite_for`);
        }
      }
      for (const ep of next.episode_outlines ?? []) {
        if (ep.unit_ref === target.id) {
          delete ep.unit_ref;
          updatedRefs.push(`episode_outlines.${ep.id}.unit_ref`);
        }
        if (ep.story_unit_id === target.id) {
          delete ep.story_unit_id;
          updatedRefs.push(`episode_outlines.${ep.id}.story_unit_id`);
        }
      }
      break;
    }

    case 'episode': {
      if (next.episode_outlines) {
        const before = next.episode_outlines.length;
        next.episode_outlines = next.episode_outlines.filter((e) => e.id !== target.id);
        if (next.episode_outlines.length !== before)
          removedRefs.push(`episode_outlines.${target.id}`);
      }
      unbindEpisodeReferences(next, target.id, removedRefs, updatedRefs);
      const matchedAtlasOps = findActiveAtlasStoryChangeEntriesForTargets(
        atlas,
        new Set([target.id]),
      ).map((h) => h.operationId);
      addExternalHint(externalCleanupHints, 'atlas', 'undo_atlas_story_changes', matchedAtlasOps);
      break;
    }

    case 'scene': {
      if (next.scene_graph?.nodes) {
        const before = next.scene_graph.nodes.length;
        next.scene_graph.nodes = next.scene_graph.nodes.filter((n) => n.id !== target.id);
        if (next.scene_graph.nodes.length !== before)
          removedRefs.push(`scene_graph.nodes.${target.id}`);
      }
      if (next.script?.scenes) {
        const before = next.script.scenes.length;
        next.script.scenes = next.script.scenes.filter((s) => s.id !== target.id);
        if (next.script.scenes.length !== before) removedRefs.push(`script.scenes.${target.id}`);
      }
      unbindSceneReferences(next, target.id, removedRefs, updatedRefs);
      break;
    }

    case 'storyline': {
      if (next.scene_graph?.lines) {
        const before = next.scene_graph.lines.length;
        next.scene_graph.lines = next.scene_graph.lines.filter((l) => l.id !== target.id);
        if (next.scene_graph.lines.length !== before)
          removedRefs.push(`scene_graph.lines.${target.id}`);
      }
      for (const sc of next.scene_graph?.nodes ?? []) {
        if (sc.lineTags?.includes(target.id)) {
          const nextTags = sc.lineTags.filter((id) => id !== target.id);
          if (nextTags.length === 0 && options.reassignments?.fallbackLineId) {
            nextTags.push(options.reassignments.fallbackLineId);
          }
          sc.lineTags = nextTags;
          updatedRefs.push(`scene_graph.nodes.${sc.id}.lineTags`);
        }
      }
      if (next.arc_registry?.beats) {
        const before = next.arc_registry.beats.length;
        next.arc_registry.beats = next.arc_registry.beats.filter(
          (b) => !(b.arcRef === target.id && b.arcKind === 'line'),
        );
        if (next.arc_registry.beats.length !== before) removedRefs.push('arc_registry.beats');
      }
      break;
    }

    case 'atlas_entity': {
      const removedAtlasIds = new Set((report.atlasCascadePlan?.removedIds ?? []).map((r) => r.id));
      if (removedAtlasIds.size > 0) {
        for (const phase of next.outline_v2?.phases ?? []) {
          if (phase.map_location_refs?.some((id) => removedAtlasIds.has(id))) {
            phase.map_location_refs = phase.map_location_refs.filter(
              (id) => !removedAtlasIds.has(id),
            );
            updatedRefs.push(`outline_v2.phases.${phase.id}.map_location_refs`);
          }
          const sa = phase.spatial_anchor;
          if (sa) {
            let anchorChanged = false;
            if (sa.primaryDomainId && removedAtlasIds.has(sa.primaryDomainId)) {
              delete sa.primaryDomainId;
              anchorChanged = true;
            }
            if (sa.primaryMapId && removedAtlasIds.has(sa.primaryMapId)) {
              delete sa.primaryMapId;
              anchorChanged = true;
            }
            if (sa.primaryRegionObjectId && removedAtlasIds.has(sa.primaryRegionObjectId)) {
              delete sa.primaryRegionObjectId;
              anchorChanged = true;
            }
            if (anchorChanged) {
              updatedRefs.push(`outline_v2.phases.${phase.id}.spatial_anchor`);
            }
          }
        }
        for (const { unit, pathPrefix } of collectAllOutlineStoryUnits(next)) {
          if (stripSpatialTrajectoryRefs(unit, removedAtlasIds)) {
            updatedRefs.push(`${pathPrefix}.spatial_trajectory`);
          }
        }
      }
      addExternalHint(externalCleanupHints, 'atlas', 'apply_atlas_cascade_deltas', [target.id]);
      break;
    }

    case 'promise': {
      if (next.promise_registry) {
        const reg = next.promise_registry;
        const beforePromises = reg.promises?.length ?? 0;
        if (reg.promises) {
          reg.promises = reg.promises.filter((p) => p.id !== target.id);
          if (reg.promises.length !== beforePromises)
            removedRefs.push(`promise_registry.promises.${target.id}`);
          for (const other of reg.promises) {
            if (other.related_promise_ids?.includes(target.id)) {
              other.related_promise_ids = other.related_promise_ids.filter(
                (id) => id !== target.id,
              );
              updatedRefs.push(`promise_registry.promises.${other.id}.related_promise_ids`);
            }
          }
        }
        for (const key of ['beats', 'arrangements', 'occurrences'] as const) {
          const arr = reg[key];
          if (!arr) continue;
          const filtered = arr.filter((row) => row.promiseId !== target.id);
          if (filtered.length !== arr.length) {
            (reg as Record<string, unknown>)[key] = filtered;
            removedRefs.push(`promise_registry.${key}`);
          }
        }
      }
      break;
    }

    case 'arc': {
      if (next.arc_registry?.beats) {
        const before = next.arc_registry.beats.length;
        next.arc_registry.beats = next.arc_registry.beats.filter((b) => b.arcRef !== target.id);
        if (next.arc_registry.beats.length !== before) removedRefs.push('arc_registry.beats');
      }
      addExternalHint(externalCleanupHints, 'sqlite_arc_summary', 'delete_arc_summary', [
        target.id,
      ]);
      break;
    }

    case 'growth_curve': {
      if (next.growth_curve !== undefined) {
        const curves = normalizeGrowthCurves(next.growth_curve);
        const filtered = curves.filter((g) => g.character_id !== target.id);
        if (filtered.length !== curves.length) {
          next.growth_curve = filtered;
          removedRefs.push(`growth_curve.${target.id}`);
        }
      }
      if (next.arc_registry?.beats) {
        const before = next.arc_registry.beats.length;
        next.arc_registry.beats = next.arc_registry.beats.filter(
          (b) => b.arcRef !== `growth:${target.id}` && b.arcRef !== target.id,
        );
        if (next.arc_registry.beats.length !== before) removedRefs.push('arc_registry.beats');
      }
      break;
    }

    case 'info_release': {
      if (next.info_release_map?.entries) {
        const before = next.info_release_map.entries.length;
        next.info_release_map.entries = next.info_release_map.entries.filter(
          (e) => e.id !== target.id,
        );
        if (next.info_release_map.entries.length !== before) {
          removedRefs.push(`info_release_map.entries.${target.id}`);
        }
      }
      break;
    }

    case 'story_decision': {
      if (next.novel?.story_decisions) {
        const before = next.novel.story_decisions.length;
        next.novel.story_decisions = next.novel.story_decisions.filter((d) => d.id !== target.id);
        if (next.novel.story_decisions.length !== before) {
          removedRefs.push(`novel.story_decisions.${target.id}`);
        }
      }
      break;
    }

    case 'workbench_draft': {
      removedRefs.push(`workbench_drafts.${target.id}`);
      addExternalHint(externalCleanupHints, 'workbench_drafts', 'delete_draft', [target.id]);
      break;
    }

    case 'deep_inquiry_run': {
      removedRefs.push(`deep_inquiry_runs.${target.id}`);
      addExternalHint(externalCleanupHints, 'deep_inquiry_runs', 'delete_run', [target.id]);
      break;
    }

    case 'visual_asset': {
      if (next.meta?.cover_image === target.id) {
        delete next.meta.cover_image;
        updatedRefs.push('meta.cover_image');
      }
      for (const shot of next.storyboard?.shots ?? []) {
        if (shot.image_url === target.id) {
          delete shot.image_url;
          updatedRefs.push(`storyboard.shots.${shot.id}.image_url`);
        }
      }
      removedRefs.push(`visual_assets.${target.id}`);
      addExternalHint(externalCleanupHints, 'file_visual_assets', 'delete_asset_file', [target.id]);
      break;
    }

    case 'material': {
      removedRefs.push(`materials.${target.id}`);
      addExternalHint(externalCleanupHints, 'materials', 'delete_material', [target.id]);
      break;
    }

    case 'project': {
      removedRefs.push(`project.${target.id}`);
      addExternalHint(externalCleanupHints, 'file_prose', 'delete_project_dir', [target.id]);
      addExternalHint(externalCleanupHints, 'atlas', 'delete_atlas_file', [target.id]);
      addExternalHint(externalCleanupHints, 'sqlite_cognition', 'delete_project_rows', [target.id]);
      addExternalHint(externalCleanupHints, 'sqlite_world_state', 'delete_project_rows', [
        target.id,
      ]);
      addExternalHint(externalCleanupHints, 'sqlite_custom_tables', 'delete_project_rows', [
        target.id,
      ]);
      addExternalHint(externalCleanupHints, 'sqlite_arc_summary', 'delete_project_rows', [
        target.id,
      ]);
      break;
    }
  }

  if (
    report.atlasCascadePlan &&
    report.atlasCascadePlan.deltas.length > 0 &&
    target.kind !== 'atlas_entity'
  ) {
    addExternalHint(
      externalCleanupHints,
      'atlas',
      'apply_atlas_cascade_deltas',
      report.atlasCascadePlan.deltas.map((d) => `${d.collection}:${d.id}`),
    );
  }

  return {
    applied: true,
    dryRun: false,
    report,
    nextProject: next,
    removedRefs,
    updatedRefs,
    externalCleanupHints,
  };
}
