import {
  detectConservativeRatingScope,
  isAdultOnlyAssetCard,
  resolveSceneEpisodeIds,
  shouldExcludeChapterFromTrack,
  type PromiseRegistry,
  type RelationshipGraph,
  type SceneGraph,
  type SceneNodeAccessorInput,
} from '@closure/shared-contracts';

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const strOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

const tagsOf = (v: unknown): string[] | undefined =>
  Array.isArray(v)
    ? v.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : undefined;

export interface DualTrackBlockedIds {
  readonly blockedEpisodeIds: ReadonlySet<string>;
  readonly blockedSceneIds: ReadonlySet<string>;
  readonly blockedEntityIds: ReadonlySet<string>;
}

export interface DualTrackFilterContext extends DualTrackBlockedIds {
  readonly allowAdult: boolean;
}

const ADULT_TEXT_FIELD_KEYS = [
  'title',
  'name',
  'summary',
  'core_event',
  'description',
  'notes',
  'note',
  'label',
  'detail',
  'goal',
  'content',
  'rationale',
  'question',
  'decision',
  'changeSummary',
  'synopsis',
] as const;

export function isAdultTaggedRecord(
  value: unknown,
  blocked?: Partial<DualTrackBlockedIds>,
): boolean {
  const rec = asRec(value);
  if (!rec) {
    return typeof value === 'string'
      ? detectConservativeRatingScope({ text: value }) === 'adult_only'
      : false;
  }
  if (isAdultOnlyAssetCard(rec)) return true;
  if (
    shouldExcludeChapterFromTrack(
      {
        distributionMode: strOf(rec.distributionMode ?? rec.distribution_mode),
        canonMemoryPolicy: strOf(rec.canonMemoryPolicy ?? rec.canon_memory_policy),
        explicitAdult: rec.explicitAdult === true || rec.explicit_adult === true,
        ratingScope: strOf(rec.ratingScope ?? rec.rating_scope),
      },
      'dual_track_public',
    )
  ) {
    return true;
  }
  if (blocked?.blockedEpisodeIds?.size) {
    for (const k of [
      'episodeId',
      'episode_id',
      'chapterId',
      'chapter_id',
      'deadlineEpisodeId',
      'id',
    ] as const) {
      const id = strOf(rec[k]);
      if (id && blocked.blockedEpisodeIds.has(id)) return true;
    }
  }
  if (blocked?.blockedSceneIds?.size) {
    for (const k of ['sceneId', 'scene_id', 'sceneRef', 'id'] as const) {
      const id = strOf(rec[k]);
      if (id && blocked.blockedSceneIds.has(id)) return true;
    }
  }
  if (blocked?.blockedEntityIds?.size) {
    for (const k of [
      'from',
      'to',
      'assetCardId',
      'characterId',
      'subjectId',
      'entityId',
    ] as const) {
      const id = strOf(rec[k]);
      if (id && blocked.blockedEntityIds.has(id)) return true;
    }
  }
  const textParts: string[] = [];
  for (const k of ADULT_TEXT_FIELD_KEYS) {
    const s = strOf(rec[k]);
    if (s) textParts.push(s);
  }
  const tags = tagsOf(rec.tags);
  if (
    detectConservativeRatingScope({
      explicitScope: strOf(rec.ratingScope ?? rec.rating_scope),
      title: strOf(rec.title ?? rec.name),
      tags,
      contentRating: strOf(rec.contentRating ?? rec.content_rating),
      text: textParts.join('\n'),
    }) === 'adult_only'
  ) {
    return true;
  }
  return false;
}

export function collectBlockedAdultIds(
  source: Record<string, unknown>,
  options?: {
    extraChapters?: readonly Record<string, unknown>[];
    safeAssetCards?: unknown;
  },
): DualTrackBlockedIds {
  const blockedEpisodeIds = new Set<string>();
  const blockedSceneIds = new Set<string>();
  const blockedEntityIds = new Set<string>();

  const registerChapter = (ch: unknown) => {
    const rec = asRec(ch);
    if (!rec) return;
    if (isAdultTaggedRecord(rec)) {
      const id = strOf(rec.id ?? rec.chapterId ?? rec.chapter_id);
      const epId = strOf(rec.episodeId ?? rec.episode_id);
      if (id) blockedEpisodeIds.add(id);
      if (epId) blockedEpisodeIds.add(epId);
    }
  };

  for (const ch of options?.extraChapters ?? []) registerChapter(ch);
  if (Array.isArray(source.chapters)) source.chapters.forEach(registerChapter);
  if (Array.isArray(source.episode_outlines)) {
    for (const ep of source.episode_outlines) {
      const rec = asRec(ep);
      if (!rec) continue;
      if (isAdultTaggedRecord(rec, { blockedEpisodeIds })) {
        const id = strOf(rec.id);
        if (id) blockedEpisodeIds.add(id);
      }
    }
  }

  const safeCardIds = new Set<string>();
  if (Array.isArray(options?.safeAssetCards)) {
    for (const c of options.safeAssetCards) {
      const id = strOf(asRec(c)?.id);
      if (id) safeCardIds.add(id);
    }
  }
  if (Array.isArray(source.asset_cards)) {
    for (const card of source.asset_cards) {
      const rec = asRec(card);
      const id = strOf(rec?.id);
      if (!id) continue;
      if (
        isAdultOnlyAssetCard(rec) ||
        isAdultTaggedRecord(rec) ||
        (options?.safeAssetCards !== undefined && !safeCardIds.has(id))
      ) {
        blockedEntityIds.add(id);
      }
    }
  }

  const sg = asRec(source.scene_graph);
  if (Array.isArray(sg?.nodes)) {
    for (const node of sg.nodes) {
      const rec = asRec(node);
      const id = strOf(rec?.id);
      if (!id) continue;
      const assetRefs = tagsOf(rec?.assetRefs) ?? [];
      const spans = Array.isArray(rec?.presentationSpans) ? rec.presentationSpans : [];
      const hitsBlockedEp = [
        ...resolveSceneEpisodeIds(rec as SceneNodeAccessorInput),
        rec?.episodeId,
        ...spans.map((sp) => asRec(sp)?.episodeId),
        ...(tagsOf(asRec(rec?.placement)?.episodeIds) ?? []),
      ].some((ep) => {
        const epId = strOf(ep);
        return Boolean(epId && blockedEpisodeIds.has(epId));
      });
      if (
        hitsBlockedEp ||
        isAdultTaggedRecord(rec, { blockedEpisodeIds, blockedEntityIds }) ||
        assetRefs.some((ref) => blockedEntityIds.has(ref))
      ) {
        blockedSceneIds.add(id);
      }
    }
  }

  return { blockedEpisodeIds, blockedSceneIds, blockedEntityIds };
}

export function sanitizePromiseRegistryForTrack(
  registry: PromiseRegistry | undefined,
  ctx: DualTrackFilterContext,
): PromiseRegistry | undefined {
  if (!registry || ctx.allowAdult) return registry;
  const rawBeats = Array.isArray(registry.beats) ? registry.beats : [];
  const safeBeats = rawBeats.filter((b) => !isAdultTaggedRecord(b, ctx));
  const adultPromiseIds = new Set<string>();
  for (const b of rawBeats) {
    if (isAdultTaggedRecord(b, ctx) && typeof b?.promiseId === 'string') {
      if (b.kind === 'plant') adultPromiseIds.add(b.promiseId);
    }
  }
  const safePromises = (Array.isArray(registry.promises) ? registry.promises : []).filter(
    (p) => !adultPromiseIds.has(p.id) && !isAdultTaggedRecord(p, ctx),
  );
  const keptPromiseIds = new Set(safePromises.map((p) => p.id));
  const filteredBeats = safeBeats.filter((b) => keptPromiseIds.has(b.promiseId));
  const safeArrangements = Array.isArray(registry.arrangements)
    ? registry.arrangements.filter(
        (a) => keptPromiseIds.has(a.promiseId) && !isAdultTaggedRecord(a, ctx),
      )
    : undefined;
  return {
    ...registry,
    promises: safePromises,
    beats: filteredBeats,
    ...(safeArrangements !== undefined ? { arrangements: safeArrangements } : {}),
  };
}

export function sanitizeSceneGraphForTrack(
  sceneGraph: SceneGraph | undefined,
  ctx: DualTrackFilterContext,
): SceneGraph | undefined {
  if (!sceneGraph || ctx.allowAdult) return sceneGraph;
  const nodes = (Array.isArray(sceneGraph.nodes) ? sceneGraph.nodes : []).filter(
    (n) => !ctx.blockedSceneIds.has(n.id) && !isAdultTaggedRecord(n, ctx),
  );
  const keptIds = new Set(nodes.map((n) => n.id));
  const edges = (Array.isArray(sceneGraph.edges) ? sceneGraph.edges : []).filter(
    (e) => keptIds.has(e.from) && keptIds.has(e.to),
  );
  return { ...sceneGraph, nodes, edges };
}

export function sanitizeRelationshipGraphForTrack(
  graph: RelationshipGraph | undefined,
  ctx: DualTrackFilterContext,
): RelationshipGraph | undefined {
  if (!graph || ctx.allowAdult) return graph;
  const blockedNodeIds = new Set<string>();
  const nodes = (Array.isArray(graph.nodes) ? graph.nodes : []).filter((n) => {
    const blocked =
      ctx.blockedEntityIds.has(n.assetCardId) ||
      ctx.blockedEntityIds.has(n.id) ||
      isAdultTaggedRecord(n, ctx);
    if (blocked) blockedNodeIds.add(n.id);
    return !blocked;
  });
  const edges = (Array.isArray(graph.edges) ? graph.edges : []).filter((e) => {
    if (blockedNodeIds.has(e.from) || blockedNodeIds.has(e.to)) return false;
    if (ctx.blockedEntityIds.has(e.from) || ctx.blockedEntityIds.has(e.to)) return false;
    const refs = Array.isArray(e.sourceRefs) ? e.sourceRefs : [];
    if (refs.some((r) => ctx.blockedEpisodeIds.has(r))) return false;
    return !isAdultTaggedRecord(e, ctx);
  });
  return { ...graph, nodes, edges };
}

export function sanitizeUnknownValueForPublicTrack(
  value: unknown,
  blocked: DualTrackBlockedIds,
  depth = 0,
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return detectConservativeRatingScope({ text: value }) === 'adult_only' ? undefined : value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (isAdultTaggedRecord(item, blocked)) continue;
      const cleaned = sanitizeUnknownValueForPublicTrack(item, blocked, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  const rec = asRec(value);
  if (!rec) return value;
  if (isAdultTaggedRecord(rec, blocked)) return undefined;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === 'adultSecrets' || k === 'adult_only_notes' || k === 'r18Notes') continue;
    const cleaned = sanitizeUnknownValueForPublicTrack(v, blocked, depth + 1);
    if (cleaned !== undefined) next[k] = cleaned;
  }
  return next;
}

export function sanitizeAtlasForPublicTrack(
  atlasValue: unknown,
  blocked: DualTrackBlockedIds,
): unknown {
  const rec = asRec(atlasValue);
  if (!rec) return sanitizeUnknownValueForPublicTrack(atlasValue, blocked);
  if (rec.objects && typeof rec.objects === 'object' && !Array.isArray(rec.objects)) {
    const objects = rec.objects as Record<string, unknown>;
    const safeObjects: Record<string, unknown> = {};
    const droppedIds = new Set<string>();
    for (const [id, obj] of Object.entries(objects)) {
      if (isAdultTaggedRecord(obj, blocked)) {
        droppedIds.add(id);
      } else {
        const cleaned = sanitizeUnknownValueForPublicTrack(obj, blocked, 1);
        if (cleaned !== undefined) safeObjects[id] = cleaned;
      }
    }
    const rawConns = asRec(rec.connections);
    let safeConnections: Record<string, unknown> | undefined;
    if (rawConns) {
      safeConnections = {};
      for (const [cid, conn] of Object.entries(rawConns)) {
        const cRec = asRec(conn);
        const fromObj = strOf(asRec(cRec?.from)?.objectId);
        const toObj = strOf(asRec(cRec?.destination)?.objectId);
        if (
          (fromObj && droppedIds.has(fromObj)) ||
          (toObj && droppedIds.has(toObj)) ||
          isAdultTaggedRecord(cRec, blocked)
        ) {
          continue;
        }
        safeConnections[cid] = sanitizeUnknownValueForPublicTrack(conn, blocked, 1);
      }
    }
    return {
      ...rec,
      objects: safeObjects,
      ...(safeConnections ? { connections: safeConnections } : {}),
    };
  }
  return sanitizeUnknownValueForPublicTrack(atlasValue, blocked);
}

export function sanitizeProjectDocForPublicTrack(
  projectDoc: Record<string, unknown>,
  options: { allowAdult: boolean; safeAssetCards?: unknown },
): Record<string, unknown> {
  if (options.allowAdult) {
    return options.safeAssetCards !== undefined && options.safeAssetCards !== projectDoc.asset_cards
      ? { ...projectDoc, asset_cards: options.safeAssetCards }
      : projectDoc;
  }
  const blocked = collectBlockedAdultIds(projectDoc, { safeAssetCards: options.safeAssetCards });
  const ctx: DualTrackFilterContext = { allowAdult: false, ...blocked };
  const next: Record<string, unknown> = {
    ...projectDoc,
    ...(options.safeAssetCards !== undefined ? { asset_cards: options.safeAssetCards } : {}),
  };
  if (Array.isArray(projectDoc.episode_outlines)) {
    next.episode_outlines = projectDoc.episode_outlines.filter(
      (ep) => !isAdultTaggedRecord(ep, blocked),
    );
  }
  if (projectDoc.scene_graph) {
    next.scene_graph = sanitizeSceneGraphForTrack(projectDoc.scene_graph as SceneGraph, ctx);
  }
  if (projectDoc.relationship_graph) {
    next.relationship_graph = sanitizeRelationshipGraphForTrack(
      projectDoc.relationship_graph as RelationshipGraph,
      ctx,
    );
  }
  if (projectDoc.promise_registry) {
    next.promise_registry = sanitizePromiseRegistryForTrack(
      projectDoc.promise_registry as PromiseRegistry,
      ctx,
    );
  }
  for (const field of [
    'outline_v2',
    'world_setting',
    'growth_curve',
    'pacing_curve',
    'emotion_curve',
    'outline_phases',
    'story_units',
    'world_state_snapshot',
  ] as const) {
    if (projectDoc[field] !== undefined) {
      next[field] = sanitizeUnknownValueForPublicTrack(projectDoc[field], blocked);
    }
  }
  for (const atlasField of ['atlas', 'atlas_overview', '__atlas_workspace'] as const) {
    if (projectDoc[atlasField] !== undefined) {
      next[atlasField] = sanitizeAtlasForPublicTrack(projectDoc[atlasField], blocked);
    }
  }
  return next;
}

export function resolveChapterDistributionModeFromDoc(
  projectDoc: Record<string, unknown>,
  targetChapterId?: string,
  readContext?: unknown,
): string | undefined {
  const rc = asRec(readContext);
  const keys = new Set<string>();
  for (const v of [
    targetChapterId,
    rc?.targetChapterId,
    rc?.currentChapterId,
    rc?.chapterId,
    rc?.targetEpisodeId,
    rc?.episodeId,
  ]) {
    const s = strOf(v);
    if (s) keys.add(s);
  }
  if (keys.size === 0) return undefined;
  for (const list of [projectDoc.chapters, projectDoc.episode_outlines]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const rec = asRec(item);
      if (!rec) continue;
      const ids = [rec.id, rec.chapterId, rec.chapter_id, rec.episodeId, rec.episode_id]
        .map(strOf)
        .filter((s): s is string => Boolean(s));
      if (!ids.some((id) => keys.has(id))) continue;
      const mode = strOf(rec.distributionMode ?? rec.distribution_mode);
      if (mode) return mode;
    }
  }
  return undefined;
}

export function filterBriefInputsForRatingTrack<
  TEpisode extends Record<string, unknown>,
  TDecision extends Record<string, unknown>,
>(input: {
  allowAdult: boolean;
  artifacts: Record<string, unknown>;
  dualTrackChapters?: readonly Record<string, unknown>[];
  episodeOutlines: readonly TEpisode[];
  promiseRegistry?: PromiseRegistry;
  storyDecisions?: readonly TDecision[];
  sceneGraph?: SceneGraph;
}): {
  episodeOutlines: TEpisode[];
  promiseRegistry: PromiseRegistry | undefined;
  storyDecisions: TDecision[] | undefined;
  sceneGraph: SceneGraph | undefined;
  blocked: DualTrackBlockedIds;
} {
  if (input.allowAdult) {
    return {
      episodeOutlines: [...input.episodeOutlines],
      promiseRegistry: input.promiseRegistry,
      storyDecisions: input.storyDecisions ? [...input.storyDecisions] : undefined,
      sceneGraph: input.sceneGraph,
      blocked: {
        blockedEpisodeIds: new Set(),
        blockedSceneIds: new Set(),
        blockedEntityIds: new Set(),
      },
    };
  }
  const blocked = collectBlockedAdultIds(
    {
      ...input.artifacts,
      episode_outlines: input.episodeOutlines,
      ...(input.sceneGraph ? { scene_graph: input.sceneGraph } : {}),
    },
    { extraChapters: input.dualTrackChapters },
  );
  const ctx: DualTrackFilterContext = { allowAdult: false, ...blocked };
  return {
    episodeOutlines: input.episodeOutlines.filter((ep) => !isAdultTaggedRecord(ep, blocked)),
    promiseRegistry: sanitizePromiseRegistryForTrack(input.promiseRegistry, ctx),
    storyDecisions: input.storyDecisions?.filter((d) => !isAdultTaggedRecord(d, blocked)),
    sceneGraph: sanitizeSceneGraphForTrack(input.sceneGraph, ctx),
    blocked,
  };
}
