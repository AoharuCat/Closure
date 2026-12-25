import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  assetCardsSchema,
  episodeOutlinesSchema,
  hasExplicitR18Tag,
  isAdultOnlyAssetCard,
  relationshipGraphSchema,
  resolveEffectiveCharacterTier,
  type ActorAgendaClock,
  type AssetCard,
  type CardSchemaSpec,
  type CharacterGraphGetDualTrackSnapshotInput,
  type CharacterTier,
  type DramaticDiscrepancy,
  type DualTrackGraphEdge,
  type DualTrackGraphNode,
  type DualTrackGraphViewMode,
  type RelationshipGraph,
  type WorldPatch,
  type WorldSimEdge,
  type WorldSimPatch,
  type WorldSlice,
} from '@closure/shared-contracts';
import type {
  GraphBudget,
  GraphContext,
  GraphRequest,
  QualifiedGraphResult,
} from '@closure/shared-contracts/contracts/character-graph';
import { resolveAssetCardRatingScope } from '@closure/storage-engine/db/assetCardRepresentation';
import { getDb } from '@closure/storage-engine/db';
import { NarrativeReadScope } from '../db/narrativeReadQualification';
import { getProject, getProjectById } from '@closure/storage-engine/db/projectRepository';
import {
  collectAdultProjectEpisodeIds,
  listWorldSlices,
  listWorldSubjects,
  parseEpisodeIdFromSliceId,
} from '../db/worldStateRepository';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import { narrowDualTrackDocSchema, narrowGraphContextDocSchema } from '@closure/creative-domains/characterGraph/readonlyGraphState';
import { graphSelectionProjection } from '@closure/creative-domains/characterGraph/selectionIdentity';

export const CHARACTER_GRAPH_LIMITS = Object.freeze({
  maxAnchors: 8,
  maxNodes: 60,
  maxEdges: 160,
  maxDepth: 2,
  maxWork: 1200,
});

export class CharacterGraphUnavailable extends Error {
  constructor(readonly reason: string) {
    super(`character-graph-unavailable:${reason}`);
    this.name = 'CharacterGraphUnavailable';
  }
}
export class CharacterGraphBudgetExceeded extends Error {
  constructor() {
    super('character-graph-work-budget');
    this.name = 'CharacterGraphBudgetExceeded';
  }
}
/** The supplier must charge at its actual reads and traversal, before doing work. */
export class GraphWorkBudget {
  readonly work: QualifiedGraphResult['work'] = {
    sourceReads: 0,
    visitedNodes: 0,
    examinedEdges: 0,
  };
  constructor(
    readonly limit: number,
    readonly signal: AbortSignal,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > CHARACTER_GRAPH_LIMITS.maxWork)
      throw new Error('character-graph-invalid-work-budget');
  }
  get remaining(): number {
    return this.limit - this.work.sourceReads - this.work.visitedNodes - this.work.examinedEdges;
  }
  charge(kind: keyof QualifiedGraphResult['work']): void {
    this.signal.throwIfAborted();
    if (this.remaining === 0) throw new CharacterGraphBudgetExceeded();
    this.work[kind]++;
  }
  read<T>(read: () => T): T {
    this.charge('sourceReads');
    return read();
  }
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const graphProjectSourceRevision = (
  source: ReturnType<typeof readNativeChapterProjectDocumentWithShaReadonly>['source'],
) => hash(source);

/** Exactly the reviewed consumer's matching key. It is never an authority. */
export function graphContextKey(context: GraphContext): string {
  return JSON.stringify([
    context.projectId,
    context.mode,
    context.horizonRef,
    context.storyTimeRef,
    context.povRef,
    context.sourceRevision,
    context.projectionRevision,
    context.semanticRevision,
  ]);
}

export function boundedGraphRequest(request: GraphRequest): GraphBudget {
  if (
    !request.requestId ||
    request.cursor !== undefined ||
    !Array.isArray(request.focusNodeIds) ||
    request.focusNodeIds.length > CHARACTER_GRAPH_LIMITS.maxAnchors ||
    request.focusNodeIds.some((id) => typeof id !== 'string' || !id || id.length > 1024) ||
    new Set(request.focusNodeIds).size !== request.focusNodeIds.length ||
    !['outgoing', 'incoming', 'both'].includes(request.direction)
  )
    throw new Error('character-graph-invalid-request');
  const budget = request.budget;
  for (const key of ['maxNodes', 'maxEdges', 'maxDepth', 'maxWork'] as const) {
    if (
      !Number.isSafeInteger(budget[key]) ||
      budget[key] < (key === 'maxNodes' || key === 'maxWork' ? 1 : 0) ||
      budget[key] > CHARACTER_GRAPH_LIMITS[key]
    )
      throw new Error('character-graph-invalid-budget');
  }
  if (request.focusNodeIds.length > budget.maxNodes)
    throw new Error('character-graph-anchor-budget');
  return { ...budget };
}

/** Main-only host input: native already owns the actual original request or manual action. */
export async function openCharacterGraphContext(
  projectId: string,
  mode: GraphContext['mode'],
  host: ToolHandlerContext,
  meter: GraphWorkBudget,
) {
  const registered = meter.read(() => getProjectById(projectId));
  if (
    !registered?.path ||
    registered.deletedAt ||
    registered.identityBackfillPending ||
    path.resolve(registered.path) !== path.resolve(host.projectDir)
  )
    throw new CharacterGraphUnavailable('registered-project-mismatch');
  assertSafePath(registered.path);
  const qualifiedHost = { ...host, abort: AbortSignal.any([host.abort, meter.signal]) };
  const scope = await meter.read(() => NarrativeReadScope.open(projectId, qualifiedHost, meter));
  if (mode === 'authored' && !scope.planning)
    throw new CharacterGraphUnavailable('authored-requires-native-author-plan');
  if (
    mode === 'history' &&
    (scope.context.pov.kind === 'character' ||
      !['ordinal-bound', 'actual-ordinal-bound'].includes(scope.context.t.kind))
  )
    throw new CharacterGraphUnavailable('history-scope-unavailable');
  if (
    mode === 'belief' &&
    (scope.context.pov.kind !== 'character' ||
      !['ordinal-bound', 'actual-ordinal-bound'].includes(scope.context.t.kind))
  )
    throw new CharacterGraphUnavailable('belief-scope-unavailable');
  if (!['authored', 'history', 'belief'].includes(mode))
    throw new CharacterGraphUnavailable('mode-unavailable');
  const read = meter.read(() => readNativeChapterProjectDocumentWithShaReadonly(registered.path!));
  const document = narrowGraphContextDocSchema.parse(read.doc);
  const parsedGraph =
    read.doc.relationship_graph === undefined
      ? undefined
      : relationshipGraphSchema.parse(read.doc.relationship_graph);
  const parsedCards = assetCardsSchema.parse(read.doc.asset_cards ?? []);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectId, projectPath: registered.path! }) &&
    scope.effectiveRatingTrack.allowAdult;
  const filtered = filterCardsAndGraphForRatingTrack({
    projectPath: registered.path!,
    allowAdult,
    cards: parsedCards,
    rawAssetCards: read.doc.asset_cards,
    graph: parsedGraph,
    rawRelationshipGraph: read.doc.relationship_graph,
  });
  const { graph, cards } = filtered;
  const sourceRevision = graphProjectSourceRevision(read.source);
  const context: GraphContext = {
    projectId,
    mode,
    horizonRef: hash([scope.context.h, scope.context.presentationOrder]),
    storyTimeRef: hash(scope.context.t),
    povRef: hash(scope.context.pov),
    sourceRevision,
    projectionRevision:
      graphSelectionProjection(scope.context) ??
      hash([scope.context.contextSha256, sourceRevision]),
    semanticRevision: document.field_metadata?.relationship_graph?.version ?? 0,
  };
  const assertCurrent = async () => {
    meter.signal.throwIfAborted();
    const currentProject = meter.read(() => getProjectById(projectId));
    if (
      !currentProject?.path ||
      currentProject.deletedAt ||
      currentProject.identityBackfillPending ||
      path.resolve(currentProject.path) !== path.resolve(registered.path!)
    )
      throw new Error('character-graph-registration-changed');
    await meter.read(() => scope.revalidate());
    const current = meter.read(() =>
      readNativeChapterProjectDocumentWithShaReadonly(registered.path!),
    );
    if (JSON.stringify(current.source) !== JSON.stringify(read.source))
      throw new Error('character-graph-source-changed');
    scope.assertSourcesCurrent();
    meter.signal.throwIfAborted();
  };
  return {
    context,
    scope,
    allowAdult,
    host: qualifiedHost,
    graph,
    cards,
    excludedEdgeIds: filtered.excludedEdgeIds,
    assertCurrent,
    work: meter,
  };
}
export type CharacterGraphContext = Awaited<ReturnType<typeof openCharacterGraphContext>>;

export function assertGraphContextLocator(expected: GraphContext, actual: GraphContext): void {
  if (graphContextKey(expected) !== graphContextKey(actual))
    throw new CharacterGraphUnavailable('context-changed');
}

// ── Wave 9A：明暗双局图谱只读投影上下文（100% 向后兼容，不改既有 authored/history/belief 契约）──

type CharacterAssetCard = Extract<AssetCard, { type: 'character' }>;

export interface DualTrackActorInfo {
  readonly actorId: string;
  readonly name: string;
  readonly tier: CharacterTier;
  readonly visibility: NonNullable<AssetCard['visibility']> | 'known';
  readonly subjectId?: string;
  readonly graphNodeId?: string;
  readonly card: CharacterAssetCard;
}

export interface DualTrackGraphContext {
  readonly projectId: string;
  readonly projectPath: string;
  readonly allowAdult: boolean;
  readonly adultActorIds: ReadonlySet<string>;
  readonly adultEpisodeIds: ReadonlySet<string>;
  readonly viewMode: DualTrackGraphViewMode;
  readonly includeUndercurrent: boolean;
  readonly asOfEpisodeId?: string;
  readonly asOfStoryTime?: number;
  readonly observerId?: string;
  readonly observerSubjectId?: string;
  readonly availableEpisodeIds: readonly string[];
  readonly graph: RelationshipGraph | undefined;
  readonly actorsById: ReadonlyMap<string, DualTrackActorInfo>;
  readonly subjectToActorId: ReadonlyMap<string, string>;
  readonly nodeToActorId: ReadonlyMap<string, string>;
  readonly episodeOrderById: ReadonlyMap<string, number>;
  readonly normalizeActorId: (rawId: string | undefined) => string | undefined;
  readonly isEpisodeWithinHorizon: (episodeId: string | undefined) => boolean;
}

const DUAL_TRACK_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function hasAdultTextMarker(text: string | undefined): boolean {
  return Boolean(text && stripRestrictedTextBlocks(text, DUAL_TRACK_ADULT_PRUNE) !== text);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readCardSchemaSafe(projectPath: string): CardSchemaSpec | null {
  try {
    return readCardSchemaOptionalSync(projectPath);
  } catch {
    return null;
  }
}

export function isAdultOnlyCharacterCard(
  card: AssetCard | Record<string, unknown>,
  rawCard?: unknown,
  cardSchema?: CardSchemaSpec | null,
): boolean {
  const rawRec = isPlainObject(rawCard) ? rawCard : undefined;
  const rec = card as unknown as Record<string, unknown>;
  const targets = rawRec && rawRec !== rec ? [rawRec, rec] : [rec];
  for (const target of targets) {
    if (isAdultOnlyAssetCard(target, cardSchema)) return true;
    if (resolveAssetCardRatingScope(target, cardSchema) === 'adult_only') return true;
    if (isRestrictedJsonRecord(target, DUAL_TRACK_ADULT_PRUNE)) return true;
    const tags = Array.isArray(target.tags)
      ? target.tags.filter((t): t is string => typeof t === 'string')
      : undefined;
    if (tags && hasExplicitR18Tag(tags)) return true;
    if (typeof target.name === 'string' && hasAdultTextMarker(target.name)) return true;
    if (
      typeof target.summary === 'string' &&
      hasAdultTextMarker(target.summary) &&
      !stripRestrictedTextBlocks(target.summary, DUAL_TRACK_ADULT_PRUNE)
    )
      return true;
    if (Array.isArray(target.legacyFields)) {
      for (const f of target.legacyFields) {
        if (!isPlainObject(f)) continue;
        const p = typeof f.path === 'string' ? f.path.toLowerCase() : '';
        if ((p.endsWith('ratingscope') || p.endsWith('rating_scope')) && f.value === 'adult_only')
          return true;
        if ((p.endsWith('adult_only') || p.endsWith('adultonly')) && f.value === true) return true;
        if (
          (p.endsWith('distributionmode') || p.endsWith('distribution_mode')) &&
          f.value === 'internal_unlocked'
        )
          return true;
      }
    }
  }
  return false;
}

export interface RatingTrackGraphFilterResult {
  readonly cards: AssetCard[];
  readonly graph: RelationshipGraph | undefined;
  readonly adultCardIds: ReadonlySet<string>;
  readonly adultNodeIds: ReadonlySet<string>;
  readonly excludedEdgeIds: ReadonlySet<string>;
}

/** Filter parsed `asset_cards` and `relationship_graph` when `!allowAdult`, checking pre-Zod raw records & `cardSchema`. */
export function filterCardsAndGraphForRatingTrack(input: {
  readonly projectPath: string;
  readonly allowAdult: boolean;
  readonly cards: readonly AssetCard[];
  readonly rawAssetCards: unknown;
  readonly graph: RelationshipGraph | undefined;
  readonly rawRelationshipGraph?: unknown;
}): RatingTrackGraphFilterResult {
  if (input.allowAdult) {
    return {
      cards: [...input.cards],
      graph: input.graph,
      adultCardIds: new Set<string>(),
      adultNodeIds: new Set<string>(),
      excludedEdgeIds: new Set<string>(),
    };
  }
  const cardSchema = readCardSchemaSafe(input.projectPath);
  const rawCards = Array.isArray(input.rawAssetCards) ? input.rawAssetCards : [];
  const rawCardsById = new Map<string, unknown[]>();
  for (const raw of rawCards) {
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id) continue;
    const list = rawCardsById.get(raw.id) ?? [];
    list.push(raw);
    rawCardsById.set(raw.id, list);
  }
  const adultCardIds = new Set<string>();
  const keptCards: AssetCard[] = [];
  for (let i = 0; i < input.cards.length; i += 1) {
    const card = input.cards[i]!;
    const rawCandidates: unknown[] = [];
    const positional = i < rawCards.length ? rawCards[i] : undefined;
    if (
      isPlainObject(positional) &&
      (positional.id === card.id || rawCards.length === input.cards.length)
    ) {
      rawCandidates.push(positional);
    }
    for (const candidate of rawCardsById.get(card.id) ?? []) {
      if (!rawCandidates.includes(candidate)) rawCandidates.push(candidate);
    }
    const isAdult =
      rawCandidates.length > 0
        ? rawCandidates.some((raw) => isAdultOnlyCharacterCard(card, raw, cardSchema))
        : isAdultOnlyCharacterCard(card, undefined, cardSchema);
    if (isAdult) {
      adultCardIds.add(card.id);
      continue;
    }
    keptCards.push(card);
  }

  const graph = input.graph;
  if (!graph) {
    return {
      cards: keptCards,
      graph: undefined,
      adultCardIds,
      adultNodeIds: new Set<string>(),
      excludedEdgeIds: new Set<string>(),
    };
  }

  const rawGraphObj = isPlainObject(input.rawRelationshipGraph)
    ? input.rawRelationshipGraph
    : undefined;
  const indexRawById = (items: unknown): Map<string, Record<string, unknown>> => {
    const map = new Map<string, Record<string, unknown>>();
    if (!Array.isArray(items)) return map;
    for (const item of items) {
      if (isPlainObject(item) && typeof item.id === 'string' && item.id) map.set(item.id, item);
    }
    return map;
  };
  const rawNodeById = indexRawById(rawGraphObj?.nodes);
  const rawEdgeById = indexRawById(rawGraphObj?.edges);

  const nodeToCardId = new Map<string, string>();
  const adultNodeIds = new Set<string>();
  const keptNodes: RelationshipGraph['nodes'] = [];
  for (const node of graph.nodes) {
    nodeToCardId.set(node.id, node.assetCardId);
    const rawNode = rawNodeById.get(node.id);
    if (
      adultCardIds.has(node.assetCardId) ||
      (rawNode !== undefined &&
        (isAdultOnlyAssetCard(rawNode, cardSchema) ||
          isRestrictedJsonRecord(rawNode, DUAL_TRACK_ADULT_PRUNE))) ||
      isRestrictedJsonRecord(node as unknown as Record<string, unknown>, DUAL_TRACK_ADULT_PRUNE) ||
      hasAdultTextMarker(node.label)
    ) {
      adultNodeIds.add(node.id);
      adultCardIds.add(node.assetCardId);
      continue;
    }
    keptNodes.push(node);
  }

  const excludedEdgeIds = new Set<string>();
  const sanitizedEdges = pruneRestrictedJsonValue(
    graph.edges.filter((edge) => {
      const fromCard = nodeToCardId.get(edge.from) ?? edge.from;
      const toCard = nodeToCardId.get(edge.to) ?? edge.to;
      const rawEdge = rawEdgeById.get(edge.id);
      const rawEdgeTags =
        rawEdge && Array.isArray(rawEdge.tags)
          ? rawEdge.tags.filter((t): t is string => typeof t === 'string')
          : undefined;
      const excluded =
        adultNodeIds.has(edge.from) ||
        adultNodeIds.has(edge.to) ||
        adultCardIds.has(edge.from) ||
        adultCardIds.has(edge.to) ||
        adultCardIds.has(fromCard) ||
        adultCardIds.has(toCard) ||
        Boolean(edge.perspectiveCardId && adultCardIds.has(edge.perspectiveCardId)) ||
        Boolean(
          rawEdge &&
            (isAdultOnlyAssetCard(rawEdge, cardSchema) ||
              isRestrictedJsonRecord(rawEdge, DUAL_TRACK_ADULT_PRUNE) ||
              (rawEdgeTags && hasExplicitR18Tag(rawEdgeTags))),
        ) ||
        isRestrictedJsonRecord(
          edge as unknown as Record<string, unknown>,
          DUAL_TRACK_ADULT_PRUNE,
        ) ||
        Boolean(
          edge.label &&
            hasAdultTextMarker(edge.label) &&
            !stripRestrictedTextBlocks(edge.label, DUAL_TRACK_ADULT_PRUNE),
        );
      if (excluded) {
        excludedEdgeIds.add(edge.id);
        return false;
      }
      return true;
    }),
    DUAL_TRACK_ADULT_PRUNE,
  );

  let sanitizedLayout = graph.layout;
  const cgLayout = graph.layout?.characterGraph;
  if (isPlainObject(cgLayout)) {
    const blocked = (id: string) => adultNodeIds.has(id) || adultCardIds.has(id);
    const nextCg: Record<string, unknown> = { ...cgLayout };
    if (isPlainObject(cgLayout.positions)) {
      nextCg.positions = Object.fromEntries(
        Object.entries(cgLayout.positions).filter(([id]) => !blocked(id)),
      );
    }
    if (Array.isArray(cgLayout.collapsedNodeIds)) {
      nextCg.collapsedNodeIds = cgLayout.collapsedNodeIds.filter(
        (id) => typeof id !== 'string' || !blocked(id),
      );
    }
    if (Array.isArray(cgLayout.hiddenNodeIds)) {
      nextCg.hiddenNodeIds = cgLayout.hiddenNodeIds.filter(
        (id) => typeof id !== 'string' || !blocked(id),
      );
    }
    sanitizedLayout = { ...graph.layout, characterGraph: nextCg };
  }

  return {
    cards: keptCards.filter((c) => !adultCardIds.has(c.id)),
    graph: {
      ...graph,
      ...(sanitizedLayout !== undefined ? { layout: sanitizedLayout } : {}),
      nodes: keptNodes,
      edges: sanitizedEdges,
    },
    adultCardIds,
    adultNodeIds,
    excludedEdgeIds,
  };
}

function parseEpisodeOrdinalFallback(episodeId: string): number | undefined {
  const match = /(?:ep|ch|chapter|episode)[-_]?0*(\d+)/i.exec(episodeId);
  if (match?.[1]) return Number(match[1]);
  const leading = /^0*(\d+)/.exec(episodeId);
  if (leading?.[1]) return Number(leading[1]);
  const cn = /第\s*(\d+)\s*[章节回话]/.exec(episodeId);
  if (cn?.[1]) return Number(cn[1]);
  return undefined;
}

export function openDualTrackGraphContext(
  input: CharacterGraphGetDualTrackSnapshotInput,
): DualTrackGraphContext {
  const projectPath = path.resolve(input.projectPath);
  assertSafePath(projectPath);

  const read = readNativeChapterProjectDocumentWithShaReadonly(projectPath);
  const document = narrowDualTrackDocSchema.parse(read.doc);
  const graph =
    read.doc.relationship_graph === undefined
      ? undefined
      : relationshipGraphSchema.parse(read.doc.relationship_graph);
  const cards = assetCardsSchema.parse(read.doc.asset_cards ?? []);
  const episodesParsed = episodeOutlinesSchema.safeParse(read.doc.episode_outlines ?? []);
  const episodeOutlines = episodesParsed.success ? episodesParsed.data : [];

  let registeredProjectId: string | undefined;
  try {
    registeredProjectId = getProject(projectPath)?.projectId;
  } catch {
    registeredProjectId = undefined;
  }
  const metaRec = (document.meta ?? {}) as { project_id?: string; id?: string };
  const projectId =
    registeredProjectId?.trim() ||
    (typeof metaRec.project_id === 'string' && metaRec.project_id.trim()
      ? metaRec.project_id.trim()
      : '') ||
    (typeof metaRec.id === 'string' && metaRec.id.trim() ? metaRec.id.trim() : '');
  if (!projectId) {
    throw new CharacterGraphUnavailable('dual-track-project-id-unavailable');
  }

  let slices: ReturnType<typeof listWorldSlices> = [];
  let subjects: ReturnType<typeof listWorldSubjects> = [];
  try {
    // Only query SQLite if initialized and tables exist.
    getDb();
    slices = listWorldSlices(projectId);
    subjects = listWorldSubjects(projectId);
  } catch {
    slices = [];
    subjects = [];
  }

  const asOfEpisodeId = input.asOfEpisodeId?.trim() || undefined;
  const allowAdult =
    !isShowcaseSandboxTarget({ projectId, projectPath }) &&
    resolveProjectEffectiveRatingTrack(projectPath, {
      ...(asOfEpisodeId ? { targetEpisodeId: asOfEpisodeId } : {}),
    }).allowAdult;
  const adultEpisodeIds = allowAdult
    ? new Set<string>()
    : collectAdultProjectEpisodeIds(projectPath);

  const availableEpisodeIds: string[] = [];
  const episodeOrderById = new Map<string, number>();
  const pushEpisode = (epId: string | undefined): void => {
    const clean = epId?.trim();
    if (!clean || episodeOrderById.has(clean)) return;
    if (!allowAdult && adultEpisodeIds.has(clean)) return;
    episodeOrderById.set(clean, availableEpisodeIds.length);
    availableEpisodeIds.push(clean);
  };
  const sortedOutlines = [...episodeOutlines].sort((a, b) => a.index - b.index);
  for (const ep of sortedOutlines) {
    pushEpisode(ep.id);
  }
  const sortedSlices = [...slices].sort((a, b) => a.storyTime - b.storyTime);
  for (const slice of sortedSlices) {
    pushEpisode(slice.episodeId);
  }

  const cutoffOrder =
    asOfEpisodeId !== undefined
      ? (episodeOrderById.get(asOfEpisodeId) ?? parseEpisodeOrdinalFallback(asOfEpisodeId))
      : undefined;

  const isEpisodeWithinHorizon = (episodeId: string | undefined): boolean => {
    const clean = episodeId?.trim();
    if (!allowAdult && clean && adultEpisodeIds.has(clean)) return false;
    if (asOfEpisodeId === undefined) return true;
    if (!clean) return true;
    if (clean === asOfEpisodeId) return true;
    const targetKnownIdx = episodeOrderById.get(clean);
    const cutoffKnownIdx = episodeOrderById.get(asOfEpisodeId);
    if (targetKnownIdx !== undefined && cutoffKnownIdx !== undefined) {
      return targetKnownIdx <= cutoffKnownIdx;
    }
    const targetOrd = parseEpisodeOrdinalFallback(clean);
    if (targetOrd !== undefined && cutoffOrder !== undefined) {
      return targetOrd <= cutoffOrder;
    }
    // Fail-closed: unknown episode outside ordered timeline does not leak before cutoff.
    return false;
  };

  let asOfStoryTime = input.asOfStoryTime;
  if (asOfStoryTime === undefined && asOfEpisodeId !== undefined) {
    let maxEligibleTime: number | undefined;
    for (const slice of sortedSlices) {
      if (slice.episodeId && isEpisodeWithinHorizon(slice.episodeId)) {
        maxEligibleTime =
          maxEligibleTime === undefined
            ? slice.storyTime
            : Math.max(maxEligibleTime, slice.storyTime);
      }
    }
    if (maxEligibleTime !== undefined) {
      asOfStoryTime = maxEligibleTime;
    } else if (cutoffOrder !== undefined) {
      asOfStoryTime = cutoffOrder + 1;
    }
  }

  const nodeToActorId = new Map<string, string>();
  const cardToNodeId = new Map<string, string>();
  for (const node of graph?.nodes ?? []) {
    if (node.type === 'character') {
      nodeToActorId.set(node.id, node.assetCardId);
      if (!cardToNodeId.has(node.assetCardId)) {
        cardToNodeId.set(node.assetCardId, node.id);
      }
    }
  }

  const subjectToActorId = new Map<string, string>();
  const cardToSubjectId = new Map<string, string>();
  for (const subject of subjects) {
    if (subject.type !== 'character') continue;
    const mappedCardId = subject.sourceCardId?.trim() || subject.id;
    subjectToActorId.set(subject.id, mappedCardId);
    if (subject.sourceCardId?.trim() && !cardToSubjectId.has(subject.sourceCardId.trim())) {
      cardToSubjectId.set(subject.sourceCardId.trim(), subject.id);
    }
  }

  const filtered = filterCardsAndGraphForRatingTrack({
    projectPath,
    allowAdult,
    cards,
    rawAssetCards: read.doc.asset_cards,
    graph,
    rawRelationshipGraph: read.doc.relationship_graph,
  });
  const adultActorIds = new Set<string>([...filtered.adultCardIds, ...filtered.adultNodeIds]);
  for (const cardId of filtered.adultCardIds) {
    const nodeId = cardToNodeId.get(cardId);
    if (nodeId) adultActorIds.add(nodeId);
    const subId = cardToSubjectId.get(cardId);
    if (subId) adultActorIds.add(subId);
  }
  const actorsById = new Map<string, DualTrackActorInfo>();
  const growthCurves = read.doc.growth_curve;
  for (const card of filtered.cards) {
    if (card.type !== 'character') continue;
    const tier = resolveEffectiveCharacterTier(card, growthCurves);
    actorsById.set(card.id, {
      actorId: card.id,
      name: card.name,
      tier,
      visibility: card.visibility ?? 'known',
      ...(cardToSubjectId.get(card.id) ? { subjectId: cardToSubjectId.get(card.id) } : {}),
      ...(cardToNodeId.get(card.id) ? { graphNodeId: cardToNodeId.get(card.id) } : {}),
      card,
    });
  }

  const sanitizedGraph: RelationshipGraph | undefined = filtered.graph;

  const normalizeActorId = (rawId: string | undefined): string | undefined => {
    if (!rawId) return undefined;
    let cleaned = rawId.trim();
    if (!cleaned) return undefined;
    if (cleaned.startsWith('subject://')) {
      cleaned = cleaned.slice('subject://'.length).trim();
    }
    if (actorsById.has(cleaned)) return cleaned;
    const fromNode = nodeToActorId.get(cleaned);
    if (fromNode) return fromNode;
    const fromSubject = subjectToActorId.get(cleaned);
    if (fromSubject) return fromSubject;
    return cleaned;
  };

  const viewMode: DualTrackGraphViewMode =
    input.viewMode ?? (input.observerId ? 'observer_belief_diff' : 'actual_with_undercurrent');
  const includeUndercurrent =
    input.includeUndercurrent !== undefined ? input.includeUndercurrent : viewMode !== 'authored';
  const rawObserverId = normalizeActorId(input.observerId);
  const observerId =
    rawObserverId && !allowAdult && adultActorIds.has(rawObserverId) ? undefined : rawObserverId;
  const observerSubjectId = observerId
    ? (actorsById.get(observerId)?.subjectId ??
      subjects.find((s) => s.id === observerId || s.sourceCardId === observerId)?.id)
    : undefined;

  return {
    projectId,
    projectPath,
    allowAdult,
    adultActorIds,
    adultEpisodeIds,
    viewMode,
    includeUndercurrent,
    ...(asOfEpisodeId !== undefined ? { asOfEpisodeId } : {}),
    ...(asOfStoryTime !== undefined ? { asOfStoryTime } : {}),
    ...(observerId !== undefined ? { observerId } : {}),
    ...(observerSubjectId !== undefined ? { observerSubjectId } : {}),
    availableEpisodeIds,
    graph: sanitizedGraph,
    actorsById,
    subjectToActorId,
    nodeToActorId,
    episodeOrderById,
    normalizeActorId,
    isEpisodeWithinHorizon,
  };
}

export function isDualTrackAdultActor(
  ctx: DualTrackGraphContext,
  rawId: string | undefined,
): boolean {
  if (ctx.allowAdult || !rawId) return false;
  if (ctx.adultActorIds.has(rawId)) return true;
  const norm = ctx.normalizeActorId(rawId);
  return Boolean(norm && ctx.adultActorIds.has(norm));
}

export function filterDualTrackRuntimeInputsForTrack(
  ctx: DualTrackGraphContext,
  inputs: {
    slices: readonly WorldSlice[];
    worldPatches: readonly WorldPatch[];
    actorClocks: readonly ActorAgendaClock[];
    simEdgesHistory: readonly WorldSimEdge[];
    simEdgesBelief: readonly WorldSimEdge[];
    simPatches: readonly WorldSimPatch[];
  },
): {
  worldPatches: WorldPatch[];
  actorClocks: ActorAgendaClock[];
  simEdgesHistory: WorldSimEdge[];
  simEdgesBelief: WorldSimEdge[];
  simPatches: WorldSimPatch[];
} {
  if (ctx.allowAdult) {
    return {
      worldPatches: [...inputs.worldPatches],
      actorClocks: [...inputs.actorClocks],
      simEdgesHistory: [...inputs.simEdgesHistory],
      simEdgesBelief: [...inputs.simEdgesBelief],
      simPatches: [...inputs.simPatches],
    };
  }
  const adultSliceIds = new Set<string>();
  for (const s of inputs.slices) {
    const ep = s.episodeId?.trim() || parseEpisodeIdFromSliceId(s.id);
    if (
      (ep && ctx.adultEpisodeIds.has(ep)) ||
      hasAdultTextMarker(s.title) ||
      hasAdultTextMarker(s.summary)
    ) {
      adultSliceIds.add(s.id);
    }
  }
  const worldPatches = inputs.worldPatches.flatMap((p) => {
    if (adultSliceIds.has(p.sliceId) || isDualTrackAdultActor(ctx, p.subjectId)) return [];
    const ep = parseEpisodeIdFromSliceId(p.sliceId);
    if (ep && ctx.adultEpisodeIds.has(ep)) return [];
    if (
      p.value &&
      typeof p.value === 'object' &&
      !Array.isArray(p.value) &&
      isRestrictedJsonRecord(p.value as Record<string, unknown>, DUAL_TRACK_ADULT_PRUNE)
    )
      return [];
    if (hasAdultTextMarker(p.path)) return [];
    const pruned = pruneRestrictedJsonValue(p, DUAL_TRACK_ADULT_PRUNE);
    if (
      typeof p.value === 'string' &&
      p.value.trim() &&
      typeof pruned.value === 'string' &&
      !pruned.value.trim()
    )
      return [];
    if (
      p.summary &&
      hasAdultTextMarker(p.summary) &&
      !pruned.summary?.trim() &&
      p.value === undefined
    )
      return [];
    return [pruned];
  });
  const actorClocks = inputs.actorClocks.flatMap((clock) => {
    if (
      isDualTrackAdultActor(ctx, clock.actorId) ||
      isRestrictedJsonRecord(clock as unknown as Record<string, unknown>, DUAL_TRACK_ADULT_PRUNE)
    ) {
      return [];
    }
    const pruned = pruneRestrictedJsonValue(clock, DUAL_TRACK_ADULT_PRUNE);
    const recentMoves = (pruned.recentMoves ?? []).filter(
      (m) =>
        (!m.asOfEpisodeId || !ctx.adultEpisodeIds.has(m.asOfEpisodeId)) &&
        m.summary.trim().length > 0 &&
        !(m.involvedActorIds ?? []).some((id) => isDualTrackAdultActor(ctx, id)),
    );
    return [{ ...pruned, recentMoves }];
  });
  const filterSimEdges = (edges: readonly WorldSimEdge[]): WorldSimEdge[] =>
    edges.flatMap((e) => {
      if (
        isDualTrackAdultActor(ctx, e.fromActorId) ||
        isDualTrackAdultActor(ctx, e.toActorId) ||
        isDualTrackAdultActor(ctx, e.observerId)
      )
        return [];
      if (e.asOfEpisodeId && ctx.adultEpisodeIds.has(e.asOfEpisodeId)) return [];
      if (isRestrictedJsonRecord(e as unknown as Record<string, unknown>, DUAL_TRACK_ADULT_PRUNE))
        return [];
      const pruned = pruneRestrictedJsonValue(e, DUAL_TRACK_ADULT_PRUNE);
      if (!pruned.summary?.trim() || !pruned.relationType?.trim()) return [];
      return [pruned];
    });
  const simPatches = inputs.simPatches.flatMap((p) => {
    if (isDualTrackAdultActor(ctx, p.subjectId)) return [];
    if (p.asOfEpisodeId && ctx.adultEpisodeIds.has(p.asOfEpisodeId)) return [];
    if (isRestrictedJsonRecord(p as unknown as Record<string, unknown>, DUAL_TRACK_ADULT_PRUNE))
      return [];
    if (
      p.value &&
      typeof p.value === 'object' &&
      !Array.isArray(p.value) &&
      isRestrictedJsonRecord(p.value as Record<string, unknown>, DUAL_TRACK_ADULT_PRUNE)
    )
      return [];
    const pruned = pruneRestrictedJsonValue(p, DUAL_TRACK_ADULT_PRUNE);
    if (
      typeof p.value === 'string' &&
      p.value.trim() &&
      typeof pruned.value === 'string' &&
      !pruned.value.trim()
    )
      return [];
    if (
      p.summary &&
      hasAdultTextMarker(p.summary) &&
      !pruned.summary?.trim() &&
      p.value === undefined
    )
      return [];
    return [pruned];
  });
  return {
    worldPatches,
    actorClocks,
    simEdgesHistory: filterSimEdges(inputs.simEdgesHistory),
    simEdgesBelief: filterSimEdges(inputs.simEdgesBelief),
    simPatches,
  };
}

export function sanitizeDualTrackSnapshotOutputsForTrack(
  ctx: DualTrackGraphContext,
  payload: {
    nodes: DualTrackGraphNode[];
    actualEdges: DualTrackGraphEdge[];
    beliefEdges: DualTrackGraphEdge[];
    dramaticDiscrepancies: DramaticDiscrepancy[];
  },
): {
  nodes: DualTrackGraphNode[];
  actualEdges: DualTrackGraphEdge[];
  beliefEdges: DualTrackGraphEdge[];
  dramaticDiscrepancies: DramaticDiscrepancy[];
} {
  if (ctx.allowAdult) return payload;
  const nodes = payload.nodes.flatMap((node) => {
    if (isDualTrackAdultActor(ctx, node.actorId)) return [];
    const pruned = pruneRestrictedJsonValue(node, DUAL_TRACK_ADULT_PRUNE);
    if (!pruned.name?.trim()) return [];
    const recentMoves = (pruned.recentMoves ?? []).filter(
      (m) =>
        (!m.asOfEpisodeId || !ctx.adultEpisodeIds.has(m.asOfEpisodeId)) &&
        m.summary.trim().length > 0 &&
        !(m.involvedActorIds ?? []).some((id) => isDualTrackAdultActor(ctx, id)),
    );
    const { recentMoves: _ignored, ...rest } = pruned;
    return [{ ...rest, ...(recentMoves.length > 0 ? { recentMoves } : {}) }];
  });
  const keptNodeIds = new Set(nodes.map((n) => n.actorId));
  const sanitizeEdges = (edges: DualTrackGraphEdge[]): DualTrackGraphEdge[] =>
    edges.flatMap((edge) => {
      if (
        isDualTrackAdultActor(ctx, edge.fromActorId) ||
        isDualTrackAdultActor(ctx, edge.toActorId)
      )
        return [];
      if (!keptNodeIds.has(edge.fromActorId) || !keptNodeIds.has(edge.toActorId)) return [];
      const pruned = pruneRestrictedJsonValue(edge, DUAL_TRACK_ADULT_PRUNE);
      if (!pruned.relationType?.trim()) return [];
      if (edge.summary && !pruned.summary?.trim()) return [];
      const cleanLabel = pruned.label?.trim();
      const cleanSummary = pruned.summary?.trim();
      const { label: _l, summary: _s, ...rest } = pruned;
      return [
        {
          ...rest,
          ...(cleanLabel ? { label: cleanLabel } : {}),
          ...(cleanSummary ? { summary: cleanSummary } : {}),
        },
      ];
    });
  const actualEdges = sanitizeEdges(payload.actualEdges);
  const beliefEdges = sanitizeEdges(payload.beliefEdges);
  const dramaticDiscrepancies = payload.dramaticDiscrepancies.flatMap((d) => {
    if (
      isDualTrackAdultActor(ctx, d.fromActorId) ||
      isDualTrackAdultActor(ctx, d.toActorId) ||
      isDualTrackAdultActor(ctx, d.observerId)
    ) {
      return [];
    }
    if (!keptNodeIds.has(d.fromActorId) || !keptNodeIds.has(d.toActorId)) return [];
    const pruned = pruneRestrictedJsonValue(d, DUAL_TRACK_ADULT_PRUNE);
    if (!pruned.actualRelationSummary?.trim() || !pruned.perceivedRelationSummary?.trim())
      return [];
    return [pruned];
  });
  const validDiscrepancyIds = new Set(dramaticDiscrepancies.map((d) => d.discrepancyId));
  const stripDanglingDiscrepancy = (edges: DualTrackGraphEdge[]): DualTrackGraphEdge[] =>
    edges.map((e) => {
      if (!e.discrepancyId || validDiscrepancyIds.has(e.discrepancyId)) return e;
      const { discrepancyId: _dropped, ...rest } = e;
      return rest;
    });
  return {
    nodes,
    actualEdges: stripDanglingDiscrepancy(actualEdges),
    beliefEdges: stripDanglingDiscrepancy(beliefEdges),
    dramaticDiscrepancies,
  };
}
