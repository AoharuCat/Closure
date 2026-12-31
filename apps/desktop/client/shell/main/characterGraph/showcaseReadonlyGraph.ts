import {
  buildNativeReadContext,
  projectDocumentSchema,
  resolveChapterIdForEpisode,
  shouldExcludeChapterFromTrack,
} from '@closure/shared-contracts';
import type { GraphLayout } from '@closure/shared-contracts/contracts/character-graph';
import { SHOWCASE_SANDBOX_PROJECT_ID } from '@closure/storage-engine/db/projectRepository';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import {
  buildProjectChapterTrackMap,
  SHOWCASE_SANDBOX_READONLY_ERROR,
  ShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { projectReadContextFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import {
  assertGraphContextLocator,
  boundedGraphRequest,
  type CharacterGraphContext,
  CharacterGraphUnavailable,
  filterCardsAndGraphForRatingTrack,
  graphContextKey,
  graphProjectSourceRevision,
  GraphWorkBudget,
} from './context';
import type { installCharacterGraphNativeHost } from './nativeOwner';
import { createNativeCharacterGraphTraversal } from './producer';

const NO_TIME = {
  status: 'unavailable' as const,
  reason: 'qualified-relation-actual-time-producer-unavailable' as const,
};
const ZERO_WORK = { sourceReads: 0, visitedNodes: 0, examinedEdges: 0 };
type NativeGraph = ReturnType<typeof installCharacterGraphNativeHost>;

/** Pure in-memory Character Graph host for 00000 showcase sandbox (0 SQLite, 0 disk writes, all-ages Fail-Closed). */
export function createShowcaseReadonlyNativeCharacterGraph(input: {
  projectId: string;
  workId: string;
  projectPath: string;
  signal: AbortSignal;
  assertCurrent(): void;
  openNavigation?: Parameters<typeof installCharacterGraphNativeHost>[0]['openNavigation'];
}): NativeGraph {
  const { projectId, workId, projectPath, signal, assertCurrent, openNavigation } = input;
  const checkLive = (a?: AbortSignal) => (
    signal.throwIfAborted(), a?.throwIfAborted(), assertCurrent()
  );
  const refreshOwner = async () => checkLive();
  const denySync = (): never => {
    throw new ShowcaseSandboxReadonlyError('write', projectPath);
  };
  const deny = async (): Promise<never> => denySync();
  const traversal = createNativeCharacterGraphTraversal(undefined as never);

  const loadSnap = (abort?: AbortSignal) => {
    checkLive(abort);
    assertSafePath(projectPath);
    const { doc: raw, source } = readNativeChapterProjectDocumentWithShaReadonly(projectPath);
    const parsed = projectDocumentSchema.safeParse(raw);
    if (!parsed.success) throw new CharacterGraphUnavailable('project-document-invalid');
    const doc = parsed.data;
    if (doc.meta.id !== workId) throw new CharacterGraphUnavailable('registered-work-changed');
    const filtered = filterCardsAndGraphForRatingTrack({
      projectPath,
      allowAdult: false,
      cards: doc.asset_cards ?? [],
      rawAssetCards: raw.asset_cards,
      graph: doc.relationship_graph,
      rawRelationshipGraph: raw.relationship_graph,
    });
    const { episodeOutlines: outlines, novelChapters: chapters } = projectReadContextFacts(raw);
    const chars = filtered.cards.filter((c) => c.type === 'character');
    const built = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
      projectPath,
      workId,
      sessionId: 'character-graph:showcase-readonly',
      originalRequestId: 'showcase-readonly',
      targetEpisodeId: outlines?.[0]?.id,
      episodeOutlines: outlines,
      novelChapters: chapters,
      storyTimeEndByEpisode: [],
      hash: nativeSourceHash,
      provenance: { source: 'character-graph', conversationId: '0', actionEntryId: '0' },
      characterCardIds: chars.map((c) => c.id),
    });
    if (!built.ok) throw new CharacterGraphUnavailable('read-context-build-failed');
    const rev = graphProjectSourceRevision(source);
    const rc = built.context;
    const h = nativeSourceHash;
    const context = {
      projectId,
      mode: 'authored' as const,
      sourceRevision: rev,
      horizonRef: h([rc.h, rc.presentationOrder]),
      storyTimeRef: h(rc.t),
      povRef: h(rc.pov),
      projectionRevision: h([rc.contextSha256, rev]),
      semanticRevision: doc.field_metadata?.relationship_graph?.version ?? 0,
    };
    const activeChars = chars.filter((c) => c.status !== 'deprecated');
    return { context, rc, outlines, chapters, activeChars, ...filtered };
  };

  const producer: NativeGraph['producer'] = {
    resolveContext: async (id, mode, { signal: a }) => {
      if (id !== projectId) throw new Error('character-graph-native:producer-project-mismatch');
      if (mode !== 'authored')
        throw new CharacterGraphUnavailable('historical-native-owner-unavailable');
      return { ...loadSnap(a).context };
    },
    readCardTemporalState: async ({ requestId, context }, { signal: a }) => (
      checkLive(a),
      { requestId, context, status: 'unavailable', reason: 'actual-time-required', work: ZERO_WORK }
    ),
    query: async (inputReq, { signal: abort }) => {
      const budget = boundedGraphRequest(inputReq);
      const work = new GraphWorkBudget(budget.maxWork, abort);
      const s = loadSnap(abort);
      assertGraphContextLocator(inputReq.context, s.context);
      if (s.context.projectId !== SHOWCASE_SANDBOX_PROJECT_ID)
        throw new CharacterGraphUnavailable('showcase-project-id-required');
      const focusNodeIds = [...inputReq.focusNodeIds];
      const ctx = { ...s.context };
      const req = { ...inputReq, context: ctx, budget, focusNodeIds };
      const cur = { ...s, allowAdult: false, work } as unknown as CharacterGraphContext;
      const { assertCurrent: _, ...rest } = await traversal.read({
        current: cur,
        request: req,
        work,
      });
      checkLive(abort);
      const qualification = {
        kind: 'producer-qualified' as const,
        contextKey: graphContextKey(ctx),
      };
      const scope = { kind: 'local' as const, focusNodeIds, depth: budget.maxDepth };
      return {
        ...rest,
        requestId: req.requestId,
        context: ctx,
        qualification,
        scope,
        work: { ...work.work },
      };
    },
    navigation: {
      openEvidence: async (_c, _e, { signal: a }) => (checkLive(a), { status: 'unavailable' }),
      openCharacter: async (ctx, assetCardId, { signal: a }) => {
        const s = loadSnap(a);
        const ok = graphContextKey(s.context) === graphContextKey(ctx);
        if (!ok || !s.cards.some((c) => c.id === assetCardId)) return { status: 'unavailable' };
        const target = { kind: 'character' as const, projectId, assetCardId };
        return openNavigation ? openNavigation(target, { signal: a }) : { status: 'ready', target };
      },
    },
  };

  return {
    projectId,
    projectPath,
    producer,
    refreshOwner,
    selectContext: deny,
    characterAdmission: { admit: deny, reconcile: deny },
    owner: {
      signal,
      assertCurrent: refreshOwner,
      resolveContext: (id) => producer.resolveContext(id, 'authored', { signal }),
      inspectAuthority: deny,
      run: deny,
      qualifyOriginalInTx: denySync,
      assertNotStartedInTx: denySync,
    },
    writes: {
      apply: deny,
      undo: deny,
      reconcile: deny,
      saveLayout: deny,
      reconcileLayout: deny,
      inspect: async () => ({
        projectId,
        semanticRevision: loadSnap().context.semanticRevision,
        fieldLocked: true,
        blockedByLock: false,
        authorized: false,
        targetDomain: 'authored',
        reason: SHOWCASE_SANDBOX_READONLY_ERROR,
      }),
    },
    readRecovery: async () => (
      checkLive(),
      { format: 'closure-character-graph-recovery', version: 1, operations: [], layouts: [] }
    ),
    readLayout: async ({ signal: a }) => {
      const s = loadSnap(a).graph?.layout?.characterGraph as GraphLayout | undefined;
      if (s?.version === 1 && s.projectId === projectId) return s;
      const empty = { positions: {}, collapsedNodeIds: [], hiddenNodeIds: [] };
      return { version: 1, projectId, revision: 0, ...empty, viewport: { x: 0, y: 0, zoom: 1 } };
    },
    readCharacters: async (ctx, { signal: a }) => {
      const s = loadSnap(a);
      assertGraphContextLocator(ctx, s.context);
      const byId = new Map(s.activeChars.map((c) => [c.id, c]));
      const mapped = new Set<string>();
      const toC = (c: { id: string; name: string }) => ({
        id: c.id,
        name: c.name,
        type: 'character' as const,
      });
      const characters = (s.graph?.nodes ?? []).flatMap((n) => {
        if (n.type !== 'character') return [];
        mapped.add(n.assetCardId);
        const c = byId.get(n.assetCardId);
        return c ? [{ nodeId: n.id, card: toC(c) }] : [];
      });
      const unmappedCharacters = s.activeChars
        .filter((c) => c.status !== 'locked' && !c.locked && !mapped.has(c.id))
        .map(toC);
      return { projectId, characters, unmappedCharacters };
    },
    bootstrap: async (mode, { signal: a }) => {
      checkLive(a);
      if (mode !== 'authored')
        return { status: 'unavailable', projectId, mode, reason: 'historical-selection-required' };
      try {
        const { context: c, rc } = loadSnap(a);
        const options = {
          horizons: [{ ref: c.horizonRef, value: rc.h }],
          times: [{ ref: c.storyTimeRef, value: rc.t }],
          viewpoints: [{ ref: c.povRef, value: rc.pov }],
        };
        return { status: 'available', projectId, context: c, options };
      } catch (err) {
        if (!(err instanceof CharacterGraphUnavailable)) throw err;
        return { status: 'unavailable', projectId, mode, reason: err.reason };
      }
    },
    readSelectionOptions: async ({ mode, horizonId }, { signal: a }) => {
      const s = loadSnap(a);
      const rev = s.context.sourceRevision;
      const oid = (d: Record<string, unknown>) =>
        nativeSourceHash({ projectId, sourceRevision: rev, ...d });
      const tracks = buildProjectChapterTrackMap(projectPath);
      const horizons = s.rc.presentationOrder.orderedEpisodeIds.flatMap((ep, ordinal) => {
        const ch = resolveChapterIdForEpisode(s.outlines, s.chapters, ep, undefined);
        if (!ch || shouldExcludeChapterFromTrack(tracks.get(ch), 'all_ages')) return [];
        const e = { episodeId: ep, chapterId: ch, ordinal, boundary: 'before-episode' as const };
        return [{ id: oid(e), ...e }];
      });
      const sel = horizonId ? horizons.find((x) => x.id === horizonId) : undefined;
      if (horizonId && !sel) throw new CharacterGraphUnavailable('selection-horizon-not-current');
      const viewpoints =
        mode === 'history'
          ? [{ id: oid({ pov: 'reader' }), kind: 'reader' as const }]
          : s.activeChars.map((c) => {
              const id = oid({ cardId: c.id, subjectId: c.id });
              return { id, kind: 'character' as const, cardId: c.id, subjectId: c.id };
            });
      const hErr = horizons.length
        ? 'selection-horizon-required'
        : 'selection-published-chapter-unavailable';
      const unavailable: Array<{ axis: 'horizon' | 'time' | 'viewpoint'; reason: string }> = [
        { axis: 'time', reason: 'selection-qualified-source-time-unavailable' },
      ];
      if (!sel) unavailable.unshift({ axis: 'horizon', reason: hErr });
      if (!viewpoints.length)
        unavailable.push({ axis: 'viewpoint', reason: 'selection-character-identity-unavailable' });
      const base = { projectId, mode, sourceRevision: rev, horizons, times: [], viewpoints };
      const optionsRevision = oid({ mode, horizon: sel, times: [], viewpoints });
      const selected = sel ? { selectedHorizonId: sel.id } : {};
      return { ...base, ...selected, optionsRevision, actualStoryTime: NO_TIME, unavailable };
    },
  };
}
