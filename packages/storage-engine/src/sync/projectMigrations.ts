import type { z } from 'zod';
import {
  isSceneUnscheduled,
  normalizePromiseCategory,
  requireProjectDocumentLenient,
  resolveEffectivePromiseRatingScope,
  resolvePromiseLockedFields,
  resolvePromiseMilestones,
  resolvePromiseVolumeId,
  resolveSceneEpisodeIds,
  resolveSceneLiteraryTime,
  resolveSceneLocationIds,
  type CreativeFieldKey,
  type EpisodeAccessorInput,
  type PromiseRegistry,
  type SceneNodeAccessorInput,
  type projectDocumentSchema,
} from '@closure/shared-contracts';
import { normalizePromiseProjectInput } from '@closure/shared-contracts/server';

export type ProjectDocument = z.infer<typeof projectDocumentSchema>;

export const FIELD_TO_KEY: Record<CreativeFieldKey, string> = {
  creative_brief: 'creative_brief',
  world_setting: 'world_setting',
  outline: 'outline_v2',
  episode_outlines: 'episode_outlines',
  growth_curve: 'growth_curve',
  pacing_curve: 'pacing_curve',
  emotion_curve: 'emotion_curve',
  asset_cards: 'asset_cards',
  relationship_graph: 'relationship_graph',
  promise_registry: 'promise_registry',
  info_release_map: 'info_release_map',
  scene_graph: 'scene_graph',
  arc_registry: 'arc_registry',
  creative_preferences: 'creative_preferences',
};

const PYAML_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?: ?(?:\+00:00|Z))?$/;

export class NarrativeDomainMigrationError extends Error {
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(`narrative-domain-migration: ${reason}`, options);
  }
}

export function createEmptyProjectDocument(
  name: string,
  type: 'novel' | 'script' = 'novel',
  extraMeta: Record<string, string> = {},
): ProjectDocument {
  const now = new Date().toISOString();
  return requireProjectDocumentLenient(
    {
      meta: {
        id: crypto.randomUUID(),
        name,
        type,
        version: 1,
        created_at: now,
        updated_at: now,
        ...extraMeta,
      },
      storyboard: {
        shots: [],
      },
    },
    'createEmptyProjectDocument',
  );
}

export function normalizeMetaTimestamp(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const m = PYAML_TIMESTAMP_RE.exec(value);
  if (!m) return value;
  const [, date, time, frac] = m;
  const ms = frac === undefined ? '' : frac.padEnd(3, '0').slice(0, 3);
  return `${date}T${time}${ms ? `.${ms}` : ''}Z`;
}

export function applyInMemoryProjectMigrations(parsed: any): any {
  if (!parsed.meta || typeof parsed.meta !== 'object' || Array.isArray(parsed.meta)) {
    parsed.meta = {};
  }

  if (!parsed.outline_v2 && parsed.outline) {
    const legacyOutline = parsed.outline;
    const acts = Array.isArray(legacyOutline.acts) ? legacyOutline.acts : [];
    const actSummaries = acts
      .map((act: any) => [act.title, act.summary].filter(Boolean).join('：'))
      .filter(Boolean);
    const turningPoints = acts
      .map((act: any) => act.turning_point ?? act.title)
      .filter((x: any): x is string => typeof x === 'string' && x.trim() !== '')
      .map((label: string) => ({ type: 'core-anchor', label }));

    if (!parsed.meta.logline && legacyOutline.logline) parsed.meta.logline = legacyOutline.logline;
    if (!parsed.meta.synopsis && (legacyOutline.synopsis || actSummaries.length > 0)) {
      parsed.meta.synopsis = legacyOutline.synopsis ?? actSummaries.join('\n');
    }
    if (!parsed.meta.theme && legacyOutline.theme) parsed.meta.theme = legacyOutline.theme;
    if (!parsed.meta.genre && legacyOutline.genre) parsed.meta.genre = legacyOutline.genre;

    parsed.outline_v2 = {
      central_conflict: legacyOutline.central_conflict,
      major_turning_points: turningPoints,
      ending_direction: legacyOutline.ending_direction,
      constraints: [],
    };
  }

  delete parsed.outline;
  delete parsed.detailed_outline;

  if (parsed.novel?.chapters && Array.isArray(parsed.novel.chapters)) {
    for (const ch of parsed.novel.chapters) {
      if (!ch.sections && ch.content_file) {
        ch.sections = [
          {
            id: `${ch.id}_s1`,
            sort_order: 0,
            content_file: ch.content_file,
            word_count: ch.word_count,
          },
        ];
        delete ch.content_file;
        delete ch.bridge_notes;
      }
      delete ch.act_id;
    }
  }

  if (parsed.script?.scenes && Array.isArray(parsed.script.scenes)) {
    for (const sc of parsed.script.scenes) {
      delete sc.act_id;
    }
  }

  if (parsed.assets?.characters && !parsed.asset_cards) {
    parsed.asset_cards = parsed.assets.characters.map((c: any, i: number) => ({
      id: c.id ?? `imported_char_${i}`,
      type: 'character',
      name: c.name,
      summary: [c.appearance, c.personality].filter(Boolean).join('；') || undefined,
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      locked: false,
    }));
  }

  if (parsed.outline_v2) {
    if (!parsed.meta.logline && parsed.outline_v2.logline)
      parsed.meta.logline = parsed.outline_v2.logline;
    if (!parsed.meta.synopsis && parsed.outline_v2.synopsis)
      parsed.meta.synopsis = parsed.outline_v2.synopsis;
    if (!parsed.meta.theme && parsed.outline_v2.theme) parsed.meta.theme = parsed.outline_v2.theme;
    if (!parsed.meta.genre && parsed.outline_v2.genre) parsed.meta.genre = parsed.outline_v2.genre;
    delete parsed.outline_v2.title;
    delete parsed.outline_v2.logline;
    delete parsed.outline_v2.synopsis;
    delete parsed.outline_v2.theme;
    delete parsed.outline_v2.genre;
  }

  if (parsed.outline_v2?.acts) {
    delete parsed.outline_v2.acts;
  }

  if (parsed.outline_v2) {
    const ov = parsed.outline_v2 as Record<string, unknown>;
    if (typeof ov.growth_curve === 'string' && !ov.arc_design_notes) {
      ov.arc_design_notes = ov.growth_curve;
    }
    if (typeof ov.pacing_curve_text === 'string' && !ov.pacing_design_notes) {
      ov.pacing_design_notes = ov.pacing_curve_text;
    }
    delete ov.growth_curve;
    delete ov.pacing_curve_text;
  }

  if (Array.isArray(parsed.outline_v2?.major_turning_points)) {
    parsed.outline_v2!.major_turning_points = parsed.outline_v2!.major_turning_points.map(
      (tp: any) => (typeof tp === 'string' ? { type: 'core-anchor', label: tp } : tp),
    );
  }
  if (Array.isArray(parsed.scene_graph?.lines)) {
    for (const line of parsed.scene_graph!.lines) {
      if (typeof (line as any).visibility === 'string') {
        (line as any).visibility = { status: 'open' };
      }
    }
  }
  if (Array.isArray(parsed.scene_graph?.edges)) {
    parsed.scene_graph!.edges = parsed.scene_graph!.edges.filter(
      (e: any) => e?.type === 'CAUSAL' || e?.type === 'SUSPENSE',
    );
  }

  migrateSceneGraphNodesInMemory(parsed);
  // Promote raw rating_scope / malformed meta comments BEFORE Zod strips unknown keys inside normalizePromiseProjectInput.
  promoteRawPromiseRatingScopeFailClosed(parsed.promise_registry);

  parsed = normalizePromiseProjectInput(parsed);

  if (parsed.promise_registry && typeof parsed.promise_registry === 'object') {
    migratePromiseRegistryInMemory(parsed.promise_registry as Record<string, unknown>);
  }

  if (parsed.meta && typeof parsed.meta === 'object') {
    const meta = parsed.meta as Record<string, unknown>;
    for (const key of ['created_at', 'updated_at'] as const) {
      meta[key] = normalizeMetaTimestamp(meta[key]);
    }
  }

  return parsed;
}

export function repairMetaDefaults(doc: Record<string, any>): void {
  const now = new Date().toISOString();
  if (!doc.meta || typeof doc.meta !== 'object') doc.meta = {};
  const m = doc.meta;
  if (typeof m.id !== 'string' || !m.id) m.id = crypto.randomUUID();
  if (typeof m.name !== 'string' || !m.name) m.name = 'Untitled';
  if (m.type !== 'script' && m.type !== 'novel') m.type = 'novel';
  if (typeof m.version !== 'number') m.version = 0;
  if (typeof m.created_at !== 'string') m.created_at = now;
  if (typeof m.updated_at !== 'string') m.updated_at = now;
  if (!doc.storyboard || typeof doc.storyboard !== 'object') doc.storyboard = { shots: [] };
  if (!Array.isArray(doc.storyboard.shots)) doc.storyboard.shots = [];
}

function collectLocationCardIds(parsed: Record<string, unknown>): ReadonlySet<string> {
  const ids = new Set<string>();
  const cards = parsed.asset_cards;
  if (!Array.isArray(cards)) return ids;
  for (const card of cards) {
    if (
      card &&
      typeof card === 'object' &&
      (card as { type?: unknown }).type === 'location' &&
      typeof (card as { id?: unknown }).id === 'string'
    ) {
      const id = (card as { id: string }).id.trim();
      if (id) ids.add(id);
    }
  }
  return ids;
}

function collectEpisodeAccessors(parsed: Record<string, unknown>): EpisodeAccessorInput[] {
  const rawEpisodes = parsed.episode_outlines;
  if (!Array.isArray(rawEpisodes)) return [];
  const out: EpisodeAccessorInput[] = [];
  for (const ep of rawEpisodes) {
    if (!ep || typeof ep !== 'object') continue;
    const rec = ep as { id?: unknown; index?: unknown };
    if (typeof rec.id === 'string' && rec.id.trim() && typeof rec.index === 'number') {
      out.push({ id: rec.id.trim(), index: rec.index });
    }
  }
  return out;
}

function migrateSceneNodePlacement(
  node: Record<string, unknown>,
  episodes: readonly EpisodeAccessorInput[],
): void {
  if (node.placement && typeof node.placement === 'object' && !Array.isArray(node.placement)) {
    return;
  }
  const rawChapterIndex =
    typeof node.chapterIndex === 'number' && Number.isInteger(node.chapterIndex)
      ? node.chapterIndex
      : undefined;
  const rawOrder =
    node.presentationOrder &&
    typeof node.presentationOrder === 'object' &&
    !Array.isArray(node.presentationOrder)
      ? (node.presentationOrder as { chapter?: unknown; pos?: unknown })
      : undefined;
  const effectiveChapter =
    typeof rawOrder?.chapter === 'number' && Number.isInteger(rawOrder.chapter)
      ? rawOrder.chapter
      : rawChapterIndex;
  const accessorInput: SceneNodeAccessorInput = {
    presentationSpans: Array.isArray(node.presentationSpans)
      ? (node.presentationSpans as SceneNodeAccessorInput['presentationSpans'])
      : undefined,
    episodeId: typeof node.episodeId === 'string' ? node.episodeId : undefined,
    presentationOrder:
      effectiveChapter !== undefined
        ? {
            chapter: effectiveChapter,
            pos: typeof rawOrder?.pos === 'number' ? rawOrder.pos : 0,
          }
        : undefined,
  };
  if (isSceneUnscheduled(accessorInput)) {
    node.placement = { status: 'unscheduled' };
    return;
  }
  const episodeIds = resolveSceneEpisodeIds(accessorInput, episodes);
  if (episodeIds.length === 0) return;
  const spanPos =
    Array.isArray(accessorInput.presentationSpans) &&
    typeof accessorInput.presentationSpans[0]?.pos === 'number' &&
    Number.isInteger(accessorInput.presentationSpans[0].pos) &&
    accessorInput.presentationSpans[0].pos >= 0
      ? accessorInput.presentationSpans[0].pos
      : undefined;
  const orderPos =
    typeof rawOrder?.pos === 'number' && Number.isInteger(rawOrder.pos) && rawOrder.pos >= 0
      ? rawOrder.pos
      : undefined;
  const orderInChapter = spanPos ?? orderPos;
  const isMulti =
    episodeIds.length > 1 ||
    (Array.isArray(accessorInput.presentationSpans) && accessorInput.presentationSpans.length > 1);
  node.placement = {
    status: 'scheduled',
    episodeIds,
    ...(orderInChapter !== undefined ? { orderInChapter } : {}),
    span: isMulti ? 'multi' : 'single',
  };
}

function migrateSceneNodeLocations(
  node: Record<string, unknown>,
  locationCardIds: ReadonlySet<string>,
): void {
  const hasDirect =
    Array.isArray(node.locationIds) &&
    node.locationIds.some((id) => typeof id === 'string' && id.trim().length > 0);
  if (hasDirect) return;
  const legacyRefs: Array<string | null | undefined> = [];
  if (Array.isArray(node.location_refs)) {
    for (const ref of node.location_refs) {
      if (typeof ref === 'string') legacyRefs.push(ref);
    }
  }
  if (typeof node.locationId === 'string' && node.locationId.trim().length > 0) {
    legacyRefs.push(node.locationId);
  }
  const resolved = resolveSceneLocationIds(
    {
      location_refs: legacyRefs,
      assetRefs: Array.isArray(node.assetRefs)
        ? (node.assetRefs as SceneNodeAccessorInput['assetRefs'])
        : undefined,
    },
    locationCardIds.size > 0 ? { locationCardIds } : undefined,
  );
  if (resolved.length > 0) {
    node.locationIds = resolved;
  }
}

function migrateSceneNodeLiteraryTime(node: Record<string, unknown>): void {
  if (
    node.literaryTime &&
    typeof node.literaryTime === 'object' &&
    !Array.isArray(node.literaryTime)
  ) {
    return;
  }
  const rawPlanObj =
    node.timePlanRef && typeof node.timePlanRef === 'object' && !Array.isArray(node.timePlanRef)
      ? (node.timePlanRef as { planId?: unknown })
      : undefined;
  const timePlanRef =
    typeof rawPlanObj?.planId === 'string' && rawPlanObj.planId.trim().length > 0
      ? { planId: rawPlanObj.planId }
      : undefined;
  const storyTimeLabel = typeof node.storyTimeLabel === 'string' ? node.storyTimeLabel : undefined;
  const storyTime =
    typeof node.storyTime === 'number' && Number.isFinite(node.storyTime)
      ? node.storyTime
      : undefined;
  if (!timePlanRef && !(storyTimeLabel && storyTimeLabel.trim()) && storyTime === undefined) {
    return;
  }
  node.literaryTime = resolveSceneLiteraryTime({ timePlanRef, storyTimeLabel, storyTime });
}

function migrateSceneGraphNodesInMemory(parsed: Record<string, unknown>): void {
  const graph = parsed.scene_graph;
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return;
  const nodes = (graph as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return;
  const episodes = collectEpisodeAccessors(parsed);
  const locationCardIds = collectLocationCardIds(parsed);
  for (const rawNode of nodes) {
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
    const node = rawNode as Record<string, unknown>;
    migrateSceneNodePlacement(node, episodes);
    migrateSceneNodeLocations(node, locationCardIds);
    migrateSceneNodeLiteraryTime(node);
  }
}

function promoteRawPromiseRatingScopeFailClosed(rawRegistry: unknown): void {
  if (!rawRegistry || typeof rawRegistry !== 'object' || Array.isArray(rawRegistry)) return;
  const promises = (rawRegistry as { promises?: unknown }).promises;
  if (!Array.isArray(promises)) return;
  for (const rawEntry of promises) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    entry.ratingScope = resolveEffectivePromiseRatingScope(
      entry as {
        ratingScope?: string | null;
        rating_scope?: string | null;
        notes?: string | null;
      },
    );
  }
}

function migratePromiseRegistryInMemory(registry: Record<string, unknown>): void {
  const promises = registry.promises;
  if (!Array.isArray(promises)) return;
  const typedRegistry = registry as unknown as Pick<
    PromiseRegistry,
    'promises' | 'beats' | 'arrangements' | 'occurrences'
  >;
  for (const rawEntry of promises) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';

    // Keep notes untouched (legacy HTML comments stay for dual-read compatibility).
    entry.ratingScope = resolveEffectivePromiseRatingScope(
      entry as {
        ratingScope?: string | null;
        rating_scope?: string | null;
        notes?: string | null;
      },
    );

    if (!Array.isArray(entry.lockedFields)) {
      const locked = resolvePromiseLockedFields(entry as { notes?: string | null });
      if (locked.length > 0) entry.lockedFields = locked;
    }

    if (typeof entry.volumeId !== 'string' || !entry.volumeId.trim()) {
      const volumeId = resolvePromiseVolumeId(entry as { notes?: string | null });
      if (volumeId) entry.volumeId = volumeId;
    }

    const norm = normalizePromiseCategory(
      typeof entry.category === 'string' ? entry.category : undefined,
      typeof entry.customTag === 'string' ? entry.customTag : undefined,
    );
    entry.category = norm.category;
    if (norm.customTag !== undefined) entry.customTag = norm.customTag;

    if (id && (!Array.isArray(entry.milestones) || entry.milestones.length === 0)) {
      const milestones = resolvePromiseMilestones(typedRegistry, id);
      if (milestones.length > 0) entry.milestones = milestones;
    }
  }
}
