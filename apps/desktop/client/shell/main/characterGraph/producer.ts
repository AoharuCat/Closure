import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  GraphContext,
  GraphDiagnostic,
  GraphEdge,
  GraphNode,
  GraphProducerPort,
  GraphRequest,
  QualifiedGraphResult,
} from '@closure/shared-contracts/contracts/character-graph';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import {
  canonicalSourceRefJson,
  DRAMATIC_DISCREPANCY_LABELS,
  dualTrackCharacterGraphSnapshotSchema,
  sourceLifecycleRefSchema,
  WORLD_OVERLAY_PRIORITY,
  worldSimEdgeSchema,
  type ActorAgendaClock,
  type ActorOffstageMove,
  type CardTemporalStateRequest,
  type CardTemporalStateResult,
  type CharacterGraphGetDualTrackSnapshotInput,
  type CharacterGraphGetDualTrackSnapshotResult,
  type DramaticDiscrepancy,
  type DramaticDiscrepancyKind,
  type DualTrackCharacterGraphSnapshot,
  type DualTrackGraphEdge,
  type DualTrackGraphNode,
  type DualTrackGraphViewMode,
  type WorldDisplayOrigin,
  type WorldPatch,
  type WorldSimEdge,
  type WorldSimPatch,
} from '@closure/shared-contracts';
import { readCardTemporalState } from './cardTemporalState';
import { getDb } from '../db/index';
import type { GraphActualTimeRead } from './actualTime';
import { readCharacterGraphAvatars } from './avatars';
import { bindCharacterGraphAvatarStudio } from './avatarStudio';
import {
  authoredCharacterSelection,
  qualifySelectedRelationGraphIndex,
} from '../db/relationIndexQualification';
import { SHOWCASE_SANDBOX_PROJECT_ID } from '../db/projectRepository';
import { searchRelations, searchQualifiedWorldRelations } from '../db/relationRetrieval';
import { listWorldPatches, listWorldSlices } from '../db/worldStateRepository';
import {
  getLatestCommittedSimTick,
  listActorAgendaClocks,
  listWorldSimEdges,
  listWorldSimPatches,
} from '../db/worldSimV2Repository';
import type { GraphNavigationResult } from '@closure/shared-contracts/contracts/character-graph-bridge';
import {
  createCharacterGraphNavigation,
  graphSourceRevision,
  type CharacterGraphNavigationTarget,
} from './navigation';
import {
  assertGraphContextLocator,
  boundedGraphRequest,
  CharacterGraphBudgetExceeded,
  CharacterGraphUnavailable,
  CHARACTER_GRAPH_LIMITS,
  filterDualTrackRuntimeInputsForTrack,
  graphContextKey,
  GraphWorkBudget,
  isDualTrackAdultActor,
  openCharacterGraphContext,
  openDualTrackGraphContext,
  sanitizeDualTrackSnapshotOutputsForTrack,
  type CharacterGraphContext,
} from './context';

/** Native supplier boundary over the existing traversal/qualification owner.
 * The supplier must charge actual reads, node admission and examined edges
 * through work before executing them; all views consume this one projection.
 */
export interface CharacterGraphTraversalPort {
  read(input: {
    current: CharacterGraphContext;
    request: GraphRequest;
    work: GraphWorkBudget;
  }): Promise<{
    nodes: readonly GraphNode[];
    edges: readonly GraphEdge[];
    completeness: QualifiedGraphResult['completeness'];
    diagnostics: readonly GraphDiagnostic[];
    /** Actual selected-source/selection guards, called after the final await. */
    assertCurrent(): void;
  }>;
}

export interface CharacterGraphNativeHost {
  /** Main-owned actual native original/manual-action qualifier. No renderer scope or path input. */
  resolveHost(
    projectId: string,
    options: { signal: AbortSignal; work?: GraphWorkBudget; context?: GraphContext },
  ): Promise<ToolHandlerContext>;
  traversal?: CharacterGraphTraversalPort;
  openNavigation?: (
    target: CharacterGraphNavigationTarget,
    options: { signal: AbortSignal },
  ) => Promise<GraphNavigationResult>;
  readActualTimes?: (
    current: CharacterGraphContext,
    work: GraphWorkBudget,
  ) => Promise<GraphActualTimeRead>;
}

/** Hydrate selected authored IDs from the real index and original source. The
 * existing traversal supplies IDs; this performs no graph walk of its own.
 */
export async function readAuthoredCharacterGraphEdges(
  current: CharacterGraphContext,
  relationIds: readonly string[],
  work: GraphWorkBudget,
  budget: GraphRequest['budget'],
) {
  if (current.context.mode !== 'authored' || !current.scope.planning)
    throw new CharacterGraphUnavailable('authored-scope-required');
  const graph = current.graph;
  if (!graph) throw new CharacterGraphUnavailable('authored-source-unavailable');
  const excludedRelationIds = new Set(
    [...(current.excludedEdgeIds ?? [])].map(
      (edgeId) => `${current.context.projectId}:graph:${edgeId}`,
    ),
  );
  const byEdge = new Map(
    graph.edges.map((edge) => [`${current.context.projectId}:graph:${edge.id}`, edge]),
  );
  const selection = authoredCharacterSelection(current.graph, current.cards);
  const selectedIds = relationIds.filter((id) => {
    if (excludedRelationIds.has(id)) return false;
    const edge = byEdge.get(id);
    return !edge || selection.classify(edge) !== 'other';
  });
  if (selectedIds.length > budget.maxEdges) throw new Error('character-graph-selected-edge-budget');
  const selected = await qualifySelectedRelationGraphIndex(current.scope, selectedIds, work);
  const nodes = new Map<string, GraphNode>(),
    edges: GraphEdge[] = [],
    diagnostics: GraphDiagnostic[] = [];
  const key = graphContextKey(current.context);
  const node = (nodeId: string) => {
    const previous = nodes.get(nodeId);
    if (previous) return previous;
    const resolved = selection.endpoint(nodeId);
    if (!resolved || resolved.card.type !== 'character') return;
    const { node: original, card } = resolved;
    if (nodes.size >= budget.maxNodes) throw new Error('character-graph-selected-node-budget');
    const value: GraphNode = {
      id: original.id,
      assetCardId: card.id,
      label: card.name,
      type: card.type,
      aliases: [...new Set([...(card.identity?.aliases ?? []), ...(card.basics?.aliases ?? [])])],
      status: card.status === 'deprecated' ? 'deprecated' : 'available',
      locked: original.locked || card.status === 'locked' || card.locked === true,
      qualificationKey: key,
    };
    nodes.set(nodeId, value);
    return value;
  };
  const rowsById = new Map(selected.rows.map((row) => [row.relation_id, row]));
  for (const id of selectedIds) {
    const row = rowsById.get(id);
    if (!row) continue;
    const original = byEdge.get(row.relation_id);
    if (!original) throw new CharacterGraphUnavailable('authored-index-basis-missing');
    if (!node(original.from) || !node(original.to)) {
      diagnostics.push({
        code: 'authored-endpoint-missing',
        message: 'authored-endpoint-missing',
        edgeId: original.id,
      });
      continue;
    }
    const actuality =
      'actuality' in original &&
      (original.actuality === 'established' || original.actuality === 'planned')
        ? original.actuality
        : 'unknown';
    edges.push({
      ...original,
      sourceRefs: [...original.sourceRefs],
      qualificationKey: key,
      domain: 'authored',
      actuality,
      evidenceState: 'supported',
      evidence: [
        {
          id: `${row.relation_id}:author-source`,
          sourceRef: canonicalSourceRefJson(selected.sourceRef),
          sourceRevision: current.context.sourceRevision,
          qualificationKey: key,
          role: 'support',
          status: 'current',
          reason: 'author-setting-source-not-chapter-evidence',
        },
        ...original.sourceRefs.map((sourceRef, index) => {
          work.charge('sourceReads');
          return {
            id: `${row.relation_id}:reference:${index}`,
            sourceRef,
            sourceRevision: current.context.sourceRevision,
            qualificationKey: key,
            role: 'context' as const,
            status: 'missing' as const,
            reason: 'reference-has-no-versioned-navigation-proof',
          };
        }),
      ],
    });
  }
  if (!selected.selectedRowsComplete)
    diagnostics.push({ code: 'authored-index-row-missing', message: 'authored-index-row-missing' });
  return {
    nodes: [...nodes.values()],
    edges,
    diagnostics,
    selectedRowsComplete: selected.selectedRowsComplete && diagnostics.length === 0,
    source: selected,
    assertCurrent: selected.assertCurrent,
  };
}

/** The optional graph mode extends the existing two source traversals. This adapter
 * projects their selected rows/links; it never performs another neighborhood walk. */
export function createNativeCharacterGraphTraversal(
  navigation: ReturnType<typeof createCharacterGraphNavigation>,
  readActualTimes?: CharacterGraphNativeHost['readActualTimes'],
): CharacterGraphTraversalPort {
  return {
    async read({ current, request, work }) {
      const key = graphContextKey(current.context),
        budget = request.budget;
      if (!request.focusNodeIds.length) throw new CharacterGraphUnavailable('focus-required');
      const selection = authoredCharacterSelection(current.graph, current.cards);
      const byNode = new Map<string, NonNullable<typeof current.graph>['nodes'][number]>();
      const byCard = new Map<string, (typeof current.cards)[number]>();
      for (const node of current.graph?.nodes ?? [])
        if (node.type === 'character' && selection.endpoint(node.id)?.card.type === 'character') {
          work.charge('sourceReads');
          byNode.set(node.id, node);
        }
      for (const card of current.cards)
        if (card.type === 'character') {
          work.charge('sourceReads');
          byCard.set(card.id, card);
        }
      const seeds = request.focusNodeIds.map((id) => byNode.get(id)?.assetCardId ?? id);
      const graphProjection = {
        seeds,
        direction: request.direction,
        work,
        scope: current.scope,
        characterCardIds: [...byCard.keys()],
      };
      if (current.context.mode === 'authored') {
        if (!current.graph) throw new CharacterGraphUnavailable('authored-source-unavailable');
        const eligible = new Set(
          [...byNode.values()]
            .filter((node) => byCard.get(node.assetCardId)?.type === 'character')
            .map((node) => node.assetCardId),
        );
        if (seeds.some((id) => !eligible.has(id)))
          throw new CharacterGraphUnavailable('authored-focus-unavailable');
        if (current.context.projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
          const nodes = new Map<string, GraphNode>();
          const edges: GraphEdge[] = [];
          const diagnostics: GraphDiagnostic[] = [];
          let truncated = false;
          const makeGraphNode = (node: NonNullable<typeof current.graph>['nodes'][number]) => {
            const card = byCard.get(node.assetCardId);
            if (!card || card.type !== 'character') return undefined;
            return {
              id: node.id,
              assetCardId: card.id,
              label: card.name,
              type: card.type,
              aliases: [
                ...new Set([...(card.identity?.aliases ?? []), ...(card.basics?.aliases ?? [])]),
              ],
              status:
                card.status === 'deprecated' ? ('deprecated' as const) : ('available' as const),
              locked: node.locked || card.status === 'locked' || card.locked === true,
              qualificationKey: key,
            };
          };
          const queue: Array<{ nodeId: string; depth: number }> = [];
          for (const id of request.focusNodeIds) {
            const node =
              byNode.get(id) ?? [...byNode.values()].find((item) => item.assetCardId === id);
            const graphNode = node && makeGraphNode(node);
            if (!node || !graphNode)
              throw new CharacterGraphUnavailable('authored-focus-unavailable');
            if (!nodes.has(node.id)) {
              work.charge('visitedNodes');
              nodes.set(node.id, graphNode);
              queue.push({ nodeId: node.id, depth: 0 });
            }
          }
          const seenEdges = new Set<string>();
          while (queue.length > 0) {
            const currentStep = queue.shift()!;
            if (currentStep.depth >= budget.maxDepth) continue;
            for (const original of current.graph.edges) {
              if (seenEdges.has(original.id)) continue;
              const matchesDirection =
                request.direction === 'outgoing'
                  ? original.from === currentStep.nodeId
                  : request.direction === 'incoming'
                    ? original.to === currentStep.nodeId
                    : original.from === currentStep.nodeId || original.to === currentStep.nodeId;
              if (!matchesDirection) continue;
              work.charge('examinedEdges');
              const kind = selection.classify(original);
              if (kind === 'other') continue;
              if (kind === 'missing') {
                diagnostics.push({
                  code: 'authored-endpoint-missing',
                  message: 'authored-endpoint-missing',
                  edgeId: original.id,
                });
                continue;
              }
              const fromNode = byNode.get(original.from);
              const toNode = byNode.get(original.to);
              if (!fromNode || !toNode) continue;
              const neighbor = original.from === currentStep.nodeId ? toNode : fromNode;
              if (!nodes.has(neighbor.id)) {
                if (nodes.size >= budget.maxNodes) {
                  truncated = true;
                  continue;
                }
                const neighborGraphNode = makeGraphNode(neighbor);
                if (!neighborGraphNode) continue;
                work.charge('visitedNodes');
                nodes.set(neighbor.id, neighborGraphNode);
                queue.push({ nodeId: neighbor.id, depth: currentStep.depth + 1 });
              }
              if (edges.length >= budget.maxEdges) {
                truncated = true;
                continue;
              }
              seenEdges.add(original.id);
              const actuality =
                'actuality' in original &&
                (original.actuality === 'established' || original.actuality === 'planned')
                  ? original.actuality
                  : 'unknown';
              edges.push({
                ...original,
                sourceRefs: [...original.sourceRefs],
                qualificationKey: key,
                domain: 'authored',
                actuality,
                evidenceState: 'supported',
                evidence: original.sourceRefs.map((sourceRef, index) => {
                  work.charge('sourceReads');
                  return {
                    id: `${current.context.projectId}:graph:${original.id}:reference:${index}`,
                    sourceRef,
                    sourceRevision: current.context.sourceRevision,
                    qualificationKey: key,
                    role: 'context' as const,
                    status: 'current' as const,
                  };
                }),
              });
            }
          }
          return {
            nodes: [...nodes.values()],
            edges,
            completeness: truncated ? 'truncated' : diagnostics.length ? 'partial' : 'complete',
            diagnostics,
            assertCurrent: () => {},
          };
        }
        const traversed = searchRelations(current.context.projectId, seeds[0], {
          depth: budget.maxDepth,
          budget: budget.maxEdges,
          maxNodes: budget.maxNodes,
          maxEdges: budget.maxEdges,
          planning: true,
          signal: work.signal,
          eligibleEntryIds: eligible,
          graphProjection,
        });
        if (!traversed.projection || !traversed.diagnostics.seedEligible)
          throw new CharacterGraphUnavailable('authored-traversal-unavailable');
        const selectedIds = traversed.projection.rows.map((row) => row.relation_id);
        const selected = await readAuthoredCharacterGraphEdges(current, selectedIds, work, budget);
        const nodes = new Map(selected.nodes.map((node) => [node.id, node]));
        for (const id of request.focusNodeIds) {
          const node =
            byNode.get(id) ?? [...byNode.values()].find((node) => node.assetCardId === id);
          const card = node && byCard.get(node.assetCardId);
          if (!node || !card || card.type !== 'character')
            throw new CharacterGraphUnavailable('authored-focus-unavailable');
          nodes.set(node.id, {
            id: node.id,
            assetCardId: card.id,
            label: card.name,
            type: card.type,
            aliases: [
              ...new Set([...(card.identity?.aliases ?? []), ...(card.basics?.aliases ?? [])]),
            ],
            status: card.status === 'deprecated' ? 'deprecated' : 'available',
            locked: node.locked || card.status === 'locked' || card.locked === true,
            qualificationKey: key,
          });
        }
        const excludedRelationIds = new Set(
          [...(current.excludedEdgeIds ?? [])].map(
            (edgeId) => `${current.context.projectId}:graph:${edgeId}`,
          ),
        );
        const expanded = new Set(traversed.projection.expandedEntryIds),
          present = new Set(selectedIds);
        let missing = false;
        for (const [id, row] of selected.source.expected) {
          work.charge('sourceReads');
          if (excludedRelationIds.has(id)) continue;
          const relevant =
            request.direction === 'outgoing'
              ? expanded.has(row.src_entry_id)
              : request.direction === 'incoming'
                ? expanded.has(row.tgt_entry_id)
                : expanded.has(row.src_entry_id) || expanded.has(row.tgt_entry_id);
          if (
            relevant &&
            eligible.has(row.src_entry_id) &&
            eligible.has(row.tgt_entry_id) &&
            !present.has(id)
          )
            missing = true;
        }
        if (missing)
          selected.diagnostics.push({
            code: 'authored-local-materialization-incomplete',
            message: 'authored-local-materialization-incomplete',
          });
        const expandedNodes = new Set(
          [...byNode.values()]
            .filter((node) => expanded.has(node.assetCardId))
            .map((node) => node.id),
        );
        for (const edge of current.graph.edges) {
          if (selection.classify(edge) !== 'missing') continue;
          const relevant =
            request.direction === 'outgoing'
              ? expandedNodes.has(edge.from)
              : request.direction === 'incoming'
                ? expandedNodes.has(edge.to)
                : expandedNodes.has(edge.from) || expandedNodes.has(edge.to);
          if (relevant && !selected.diagnostics.some((item) => item.edgeId === edge.id)) {
            work.charge('sourceReads');
            selected.diagnostics.push({
              code: 'authored-endpoint-missing',
              message: 'authored-endpoint-missing',
              edgeId: edge.id,
            });
          }
        }
        return {
          nodes: [...nodes.values()],
          edges: selected.edges,
          completeness: traversed.diagnostics.truncated
            ? 'truncated'
            : missing || !selected.selectedRowsComplete || selected.diagnostics.length
              ? 'partial'
              : 'complete',
          diagnostics: selected.diagnostics,
          assertCurrent: selected.assertCurrent,
        };
      }
      if (current.scope.context.t.kind === 'actual-ordinal-bound' && !readActualTimes)
        throw new CharacterGraphUnavailable('actual-time-native-publisher-unavailable');
      const actualTime =
        current.scope.context.t.kind === 'actual-ordinal-bound'
          ? await readActualTimes!(current, work)
          : undefined;
      const history = await searchQualifiedWorldRelations(
        current.context.projectId,
        seeds[0],
        current.host,
        {
          depth: budget.maxDepth,
          budget: budget.maxNodes,
          maxEdges: budget.maxEdges,
          maxNodes: budget.maxNodes,
          graphProjection: { ...graphProjection, ...(actualTime ? { actualTime } : {}) },
          axis: current.context.mode === 'belief' ? 'cognitive' : 'relational',
        },
      );
      if (!history.projection || !history.support.length)
        throw new CharacterGraphUnavailable('qualified-relation-history-unavailable');
      const nodes = new Map<string, GraphNode>(),
        diagnostics: GraphDiagnostic[] = [],
        edges: GraphEdge[] = [];
      const reopenEvidence = actualTime
        ? async (reopened: CharacterGraphContext) => {
            const proof = await readActualTimes!(reopened, reopened.work);
            return proof.assertSourcesCurrent;
          }
        : undefined;
      if (actualTime)
        for (const code of Object.keys(history.diagnostics.exclusions)) {
          if (code.includes('time')) diagnostics.push({ code, message: code });
        }
      const subjectSql =
        'SELECT id,source_card_id,type FROM closure_world_subject WHERE project_id=? AND id=? LIMIT 2';
      for (const subjectId of history.projection.subjectIds) {
        const bindings = [current.context.projectId, subjectId];
        const rows = work.read(() =>
          getDb()
            .prepare(subjectSql)
            .all(...bindings),
        ) as Array<{ id: string; source_card_id: string | null; type: string }>;
        current.scope.pinWorldSelection(subjectSql, bindings, rows);
        const subject = rows.length === 1 ? rows[0] : undefined;
        if (subject && subject.type !== 'character') continue;
        if (!subject?.source_card_id) {
          diagnostics.push({
            code: 'history-character-card-unavailable',
            message: 'history-character-card-unavailable',
            nodeId: subjectId,
          });
          continue;
        }
        // The current author card's prose/name is not a historical or POV disclosure.
        nodes.set(subjectId, {
          id: subjectId,
          assetCardId: subject.source_card_id,
          subjectId,
          label: subjectId,
          type: 'character',
          aliases: [],
          status: 'available',
          locked: true,
          qualificationKey: key,
        });
      }
      for (const link of history.projection.links) {
        if (link.kind !== 'explicit-reference' || !nodes.has(link.from) || !nodes.has(link.to))
          continue;
        const origin = history.support.find((patch) => patch.id === link.patchId);
        if (!origin) throw new Error('character-graph-history-support-missing');
        const support = history.support.filter(
          (patch) =>
            patch.subjectId === origin.subjectId &&
            patch.axis === origin.axis &&
            patch.path === origin.path,
        );
        const evidence: GraphEdge['evidence'][number][] = [];
        for (const patch of support) {
          const witness = history.supportWitnesses.get(patch.id);
          if (!witness) throw new Error('character-graph-history-witness-missing');
          const role =
            patch.id === link.patchId ? ('support' as const) : ('counterevidence' as const);
          const refs = [witness.sourceRef, ...(witness.basis.sourceRefs ?? [])];
          for (const [index, raw] of refs.entries()) {
            work.charge('sourceReads');
            const source = sourceLifecycleRefSchema.parse(raw);
            const id = `${link.patchId}:${patch.id}:${index}`;
            const projected =
              source.domain === 'chapter-file' && current.scope.context.pov.kind !== 'character'
                ? await navigation.issueEvidence(
                    current,
                    source,
                    { id, role },
                    history.assertArchiveSupportingSourcesCurrent,
                    reopenEvidence,
                  )
                : {
                    id,
                    sourceRef: canonicalSourceRefJson(source),
                    sourceRevision: graphSourceRevision(source),
                    qualificationKey: key,
                    role,
                    status: 'current' as const,
                  };
            evidence.push(projected);
          }
        }
        edges.push({
          id: `${link.patchId}:${link.from}:${link.to}`,
          from: link.from,
          to: link.to,
          relationType: 'custom',
          label: origin.path,
          sourceRefs: evidence.map((item) => item.sourceRef),
          locked: true,
          qualificationKey: key,
          domain: current.context.mode,
          actuality: 'unknown',
          evidenceState: support.length > 1 ? 'conflicting' : 'supported',
          evidence,
        });
      }
      if (!edges.length)
        throw new CharacterGraphUnavailable('qualified-character-links-unavailable');
      return {
        nodes: [...nodes.values()],
        edges,
        diagnostics,
        completeness: history.diagnostics.truncated
          ? 'truncated'
          : history.completeness !== 'qualified-sources' || diagnostics.length
            ? 'partial'
            : 'complete',
        assertCurrent: history.assertSupportingSourcesCurrent,
      };
    },
  };
}

export interface NativeCharacterGraphProducer extends GraphProducerPort {
  readCardTemporalState(
    request: CardTemporalStateRequest,
    options: { signal: AbortSignal },
  ): Promise<CardTemporalStateResult>;
  query(request: GraphRequest, options: { signal: AbortSignal }): Promise<QualifiedGraphResult>;
  resolveContext(
    projectId: string,
    mode: GraphContext['mode'],
    options: { signal: AbortSignal },
  ): Promise<GraphContext>;
  navigation: ReturnType<typeof createCharacterGraphNavigation>['port'];
}

/** Concrete traversal by default; host resolution still requires the actual native owner. */
export function createCharacterGraphProducer(
  native: CharacterGraphNativeHost,
): NativeCharacterGraphProducer {
  const open = async (
    projectId: string,
    mode: GraphContext['mode'],
    work: GraphWorkBudget,
    context?: GraphContext,
  ) => {
    const host = await work.read(() =>
      native.resolveHost(projectId, { signal: work.signal, work, context }),
    );
    work.signal.throwIfAborted();
    return openCharacterGraphContext(projectId, mode, host, work);
  };

  const navigation = createCharacterGraphNavigation(
    (context, signal) =>
      open(
        context.projectId,
        context.mode,
        new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, signal),
        context,
      ),
    native.openNavigation ?? (async () => ({ status: 'unavailable' })),
  );
  const traversal =
    native.traversal ?? createNativeCharacterGraphTraversal(navigation, native.readActualTimes);
  return {
    navigation: navigation.port,
    async readCardTemporalState(input, { signal }) {
      const request = structuredClone(input);
      const work = new GraphWorkBudget(request.budget.maxWork, signal);
      try {
        const current = await open(
          request.context.projectId,
          request.context.mode,
          work,
          request.context,
        );
        assertGraphContextLocator(request.context, current.context);
        const read = await readCardTemporalState(
          current,
          request,
          native.readActualTimes,
          navigation,
        );
        read.assertCurrent();
        signal.throwIfAborted();
        const { result } = read;
        result.work = { ...work.work };
        return result;
      } catch (error) {
        if (
          !(error instanceof CharacterGraphUnavailable) &&
          !(error instanceof CharacterGraphBudgetExceeded)
        )
          throw error;
        return {
          requestId: request.requestId,
          context: request.context,
          status: 'unavailable',
          reason: error instanceof CharacterGraphUnavailable ? error.reason : 'card-work-budget',
          work: { ...work.work },
        };
      }
    },
    async resolveContext(projectId, mode, { signal }) {
      const current = await open(
        projectId,
        mode,
        new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, signal),
      );
      await current.assertCurrent();
      return { ...current.context };
    },
    async query(input, { signal }): Promise<QualifiedGraphResult> {
      const budget = boundedGraphRequest(input);
      // Capture inputs before native awaits. A renderer mutation cannot silently
      // alter the scope, anchors or budget already used by this request.
      const request: GraphRequest = {
        ...input,
        context: { ...input.context },
        budget,
        focusNodeIds: [...input.focusNodeIds],
      };
      const work = new GraphWorkBudget(budget.maxWork, signal);
      const current = await open(
        request.context.projectId,
        request.context.mode,
        work,
        request.context,
      );
      assertGraphContextLocator(request.context, current.context);
      const read = await traversal.read({ current, request, work });
      signal.throwIfAborted();
      const key = graphContextKey(current.context);
      // This seam is main-only. These checks catch supplier integration defects;
      // they do not qualify sources or replace the supplier's real source guards.
      if (read.nodes.length > budget.maxNodes || read.edges.length > budget.maxEdges)
        throw new Error('character-graph-supplier-exceeded-budget');
      const nodeIds = new Set(read.nodes.map((node) => node.id));
      if (
        nodeIds.size !== read.nodes.length ||
        new Set(read.edges.map((edge) => edge.id)).size !== read.edges.length ||
        read.nodes.some((node) => node.qualificationKey !== key) ||
        read.edges.some(
          (edge) =>
            edge.qualificationKey !== key ||
            !nodeIds.has(edge.from) ||
            !nodeIds.has(edge.to) ||
            edge.evidence.some((evidence) => evidence.qualificationKey !== key),
        )
      )
        throw new Error('character-graph-supplier-identity-mismatch');
      const domain = current.context.mode;
      if (read.edges.some((edge) => edge.domain !== domain))
        throw new CharacterGraphUnavailable('source-domain-mismatch');
      const avatarRead = readCharacterGraphAvatars(
        {
          context: current.context,
          projectPath: current.host.projectDir,
          workId: current.scope.context.workId,
          cards: current.cards,
        },
        read.nodes,
        bindCharacterGraphAvatarStudio(current),
        work,
      );
      // Preserve every qualified direction/multiedge and evidence item. There is
      // no endpoint-pair deduplication, second traversal or post-read graph slice.
      const result: QualifiedGraphResult = {
        requestId: request.requestId,
        context: { ...current.context },
        qualification: { kind: 'producer-qualified', contextKey: key },
        scope: { kind: 'local', focusNodeIds: request.focusNodeIds, depth: budget.maxDepth },
        completeness: read.completeness,
        nodes: avatarRead.nodes,
        edges: read.edges,
        diagnostics: [...read.diagnostics, ...avatarRead.diagnostics],
        work: { ...work.work },
      };
      await current.assertCurrent();
      read.assertCurrent();
      avatarRead.assertCurrent();
      signal.throwIfAborted();
      result.work = { ...work.work };
      return result;
    },
  };
}

// ── Wave 9A：CharacterGraph 明暗双局投影与四类戏剧反差纯代码计算 ──

const POSITIVE_RELATION_RE =
  /(allied|ally|friend|trusted|trust|lover|mentor|family|loyal|patron|comrade|同盟|盟友|信任|亲信|师徒|友好|恋人|手足|效忠|结盟)/i;
const NEGATIVE_RELATION_RE =
  /(hostile|betrayed|betray|enemy|rival|nemesis|hatred|ambush|assassin|antagonist|kill|敌对|背叛|死敌|反目|仇敌|暗算|刺杀|决裂|宿敌|算计)/i;
const SECRET_MANEUVER_RE =
  /(secret_pact|secret|covert|conspiracy|scheme|collude|hidden_ally|undercover|密约|暗盟|密谋|暗度陈仓|私通|潜伏|暗中结盟|幕后交易)/i;
const COMPLEX_TENSE_RE =
  /(tense|suspicious|uneasy|complicated|cautious|strained|wary|猜忌|紧张|防备|试探|微妙|复杂|裂痕)/i;

export function inferRelationPolarity(
  relationType: string,
  sentiment?: string,
  summary?: string,
): NonNullable<DualTrackGraphEdge['polarity']> {
  const sentimentText = sentiment?.trim() ?? '';
  if (sentimentText === 'allied') return 'positive';
  if (sentimentText === 'hostile' || sentimentText === 'betrayed') return 'negative';
  if (sentimentText === 'secret_pact' || sentimentText === 'tense') return 'complex';
  if (sentimentText === 'neutral') return 'neutral';

  const combined = `${relationType} ${summary ?? ''}`;
  if (NEGATIVE_RELATION_RE.test(combined)) return 'negative';
  if (SECRET_MANEUVER_RE.test(combined) || COMPLEX_TENSE_RE.test(combined)) return 'complex';
  if (POSITIVE_RELATION_RE.test(combined)) return 'positive';
  return 'neutral';
}

function isSecretManeuverEdge(edge: DualTrackGraphEdge): boolean {
  const combined = `${edge.relationType} ${edge.label ?? ''} ${edge.summary ?? ''}`;
  return SECRET_MANEUVER_RE.test(combined);
}

function directedPairKey(fromActorId: string, toActorId: string): string {
  return `${fromActorId}\u0000${toActorId}`;
}

function undirectedPairKey(a: string, b: string): string {
  return a <= b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

export interface ComputeDramaticDiscrepanciesInput {
  readonly actualEdges: DualTrackGraphEdge[];
  readonly beliefEdges: DualTrackGraphEdge[];
  readonly observerId?: string;
  readonly viewMode: DualTrackGraphViewMode;
}

/**
 * 纯代码比对客观真实局势（`actualEdges`）与观察者认知视图（`beliefEdges`），
 * 确定性检出四类戏剧反差：
 * - `ally_in_name_enemy_in_fact`（明盟暗敌）
 * - `secret_maneuver`（暗度陈仓）
 * - `one_way_misjudgment`（单向误判）
 * - `offstage_undercurrent`（幕后暗流）
 */
export function computeDramaticDiscrepancies(
  input: ComputeDramaticDiscrepanciesInput,
): DramaticDiscrepancy[] {
  if (input.viewMode === 'authored') {
    return [];
  }

  const discrepancies: DramaticDiscrepancy[] = [];
  const beliefByDirected = new Map<string, DualTrackGraphEdge>();
  const beliefByUndirected = new Map<string, DualTrackGraphEdge>();
  for (const edge of input.beliefEdges) {
    beliefByDirected.set(directedPairKey(edge.fromActorId, edge.toActorId), edge);
    const uKey = undirectedPairKey(edge.fromActorId, edge.toActorId);
    if (!beliefByUndirected.has(uKey)) {
      beliefByUndirected.set(uKey, edge);
    }
  }

  const matchedBeliefIds = new Set<string>();
  const seenPairs = new Set<string>();
  let seq = 0;

  const pushDiscrepancy = (params: {
    actual?: DualTrackGraphEdge;
    belief?: DualTrackGraphEdge;
    fromActorId: string;
    toActorId: string;
    kind: DramaticDiscrepancyKind;
    actualSummary: string;
    perceivedSummary: string;
    displayOrigin: WorldDisplayOrigin;
    severity: DramaticDiscrepancy['severity'];
  }): void => {
    seq += 1;
    const discrepancyId = `disc-${params.kind}-${seq}`;
    if (params.actual) {
      params.actual.discrepancyId = discrepancyId;
    }
    if (params.belief) {
      params.belief.discrepancyId = discrepancyId;
      matchedBeliefIds.add(params.belief.edgeId);
    }
    discrepancies.push({
      discrepancyId,
      fromActorId: params.fromActorId,
      toActorId: params.toActorId,
      ...(input.observerId ? { observerId: input.observerId } : {}),
      kind: params.kind,
      badgeLabel: DRAMATIC_DISCREPANCY_LABELS[params.kind],
      actualRelationSummary: params.actualSummary,
      perceivedRelationSummary: params.perceivedSummary,
      displayOrigin: params.displayOrigin,
      severity: params.severity,
    });
  };

  for (const actual of input.actualEdges) {
    const dKey = directedPairKey(actual.fromActorId, actual.toActorId);
    const uKey = undirectedPairKey(actual.fromActorId, actual.toActorId);
    const belief = beliefByDirected.get(dKey) ?? beliefByUndirected.get(uKey);
    const actualPolarity =
      actual.polarity ?? inferRelationPolarity(actual.relationType, undefined, actual.summary);
    const actualSummary =
      actual.summary?.trim() ||
      `${actual.relationType}${actual.label ? `（${actual.label}）` : ''}`;

    if (belief) {
      matchedBeliefIds.add(belief.edgeId);
      const beliefPolarity =
        belief.polarity ?? inferRelationPolarity(belief.relationType, undefined, belief.summary);
      const perceivedSummary =
        belief.summary?.trim() ||
        `${belief.relationType}${belief.label ? `（${belief.label}）` : ''}`;

      // 1. 明盟暗敌：客观敌对/背叛，主观仍信为盟友/正向
      if (actualPolarity === 'negative' && beliefPolarity === 'positive') {
        seenPairs.add(dKey);
        pushDiscrepancy({
          actual,
          belief,
          fromActorId: actual.fromActorId,
          toActorId: actual.toActorId,
          kind: 'ally_in_name_enemy_in_fact',
          actualSummary,
          perceivedSummary,
          displayOrigin: actual.displayOrigin,
          severity: 'critical',
        });
        continue;
      }

      // 2. 暗度陈仓：客观密约/暗盟，而主观视其为敌对/中立/猜忌或毫不知情密约
      if (
        (isSecretManeuverEdge(actual) && !isSecretManeuverEdge(belief)) ||
        (actual.displayOrigin === 'undercurrent' &&
          actualPolarity === 'positive' &&
          beliefPolarity === 'negative')
      ) {
        seenPairs.add(dKey);
        pushDiscrepancy({
          actual,
          belief,
          fromActorId: actual.fromActorId,
          toActorId: actual.toActorId,
          kind: 'secret_maneuver',
          actualSummary,
          perceivedSummary,
          displayOrigin: actual.displayOrigin,
          severity: 'critical',
        });
        continue;
      }

      // 3. 单向误判：其余极性或关系类型实质背离
      const relationTypeChanged =
        actualPolarity !== beliefPolarity ||
        (actual.relationType.toLowerCase() !== belief.relationType.toLowerCase() &&
          actualSummary !== perceivedSummary);
      if (relationTypeChanged) {
        seenPairs.add(dKey);
        pushDiscrepancy({
          actual,
          belief,
          fromActorId: actual.fromActorId,
          toActorId: actual.toActorId,
          kind: 'one_way_misjudgment',
          actualSummary,
          perceivedSummary,
          displayOrigin: actual.displayOrigin,
          severity: 'notable',
        });
      }
      continue;
    }

    // 无对应认知边（观察者不知情，或全局 actual_with_undercurrent 视图下的暗流变化）
    if (isSecretManeuverEdge(actual)) {
      seenPairs.add(dKey);
      pushDiscrepancy({
        actual,
        fromActorId: actual.fromActorId,
        toActorId: actual.toActorId,
        kind: 'secret_maneuver',
        actualSummary,
        perceivedSummary: input.observerId
          ? `观察者（${input.observerId}）尚未察觉此隐秘勾连`
          : '台面公开记录中未见此隐秘密约',
        displayOrigin: actual.displayOrigin,
        severity: 'critical',
      });
      continue;
    }

    if (actual.displayOrigin === 'undercurrent') {
      seenPairs.add(dKey);
      pushDiscrepancy({
        actual,
        fromActorId: actual.fromActorId,
        toActorId: actual.toActorId,
        kind: 'offstage_undercurrent',
        actualSummary,
        perceivedSummary: input.observerId
          ? `观察者（${input.observerId}）尚未获知此幕后暗流变动`
          : '仅在幕后暗流演化中发生，尚未在正文显化',
        displayOrigin: 'undercurrent',
        severity: actualPolarity === 'negative' ? 'notable' : 'info',
      });
    }
  }

  // 4. 观察者凭空误判（信念中存在但客观关系已消失或无客观支撑）
  if (input.observerId) {
    for (const belief of input.beliefEdges) {
      if (matchedBeliefIds.has(belief.edgeId)) continue;
      const dKey = directedPairKey(belief.fromActorId, belief.toActorId);
      if (seenPairs.has(dKey)) continue;
      const perceivedSummary =
        belief.summary?.trim() ||
        `${belief.relationType}${belief.label ? `（${belief.label}）` : ''}`;
      pushDiscrepancy({
        belief,
        fromActorId: belief.fromActorId,
        toActorId: belief.toActorId,
        kind: 'one_way_misjudgment',
        actualSummary: '客观局势中暂无对应有效关系支撑',
        perceivedSummary,
        displayOrigin: belief.displayOrigin,
        severity: 'notable',
      });
    }
  }

  return discrepancies;
}

interface ExtractedPatchEdge {
  readonly fromActorId: string;
  readonly toActorId: string;
  readonly relationType: string;
  readonly label?: string;
  readonly sentiment?: string;
  readonly summary: string;
  readonly isUnaware: boolean;
}

function extractRelationEdgeFromPatchValue(input: {
  subjectId: string;
  path: string;
  value: unknown;
  summary?: string;
  normalizeActorId: (raw: string | undefined) => string | undefined;
}): ExtractedPatchEdge | null {
  const val = input.value;
  const rec =
    val && typeof val === 'object' && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : undefined;

  const beliefStatus =
    typeof rec?.beliefStatus === 'string'
      ? rec.beliefStatus
      : typeof rec?.belief_status === 'string'
        ? rec.belief_status
        : typeof rec?.status === 'string'
          ? rec.status
          : undefined;
  const isUnaware = beliefStatus === 'unaware';

  let rawFrom =
    typeof rec?.fromActorId === 'string'
      ? rec.fromActorId
      : typeof rec?.from === 'string'
        ? rec.from
        : input.subjectId;
  let rawTo =
    typeof rec?.toActorId === 'string'
      ? rec.toActorId
      : typeof rec?.to === 'string'
        ? rec.to
        : typeof rec?.targetActorId === 'string'
          ? rec.targetActorId
          : typeof rec?.target === 'string'
            ? rec.target
            : typeof rec?.targetId === 'string'
              ? rec.targetId
              : typeof rec?.about === 'string'
                ? rec.about
                : undefined;

  if (!rawTo && typeof val === 'string' && val.includes('subject://')) {
    const match = /subject:\/\/([^\s,;，；]+)/.exec(val);
    if (match?.[1]) rawTo = match[1];
  }
  if (!rawTo) {
    const segments = input.path
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      segments.length >= 2 &&
      /^(rel|relation|relations|belief|beliefs|cognition|stance)$/i.test(segments[0]!)
    ) {
      const targetSeg = segments[1]!;
      if (targetSeg.includes('->')) {
        const [f, t] = targetSeg.split('->');
        if (f?.trim() && t?.trim()) {
          rawFrom = f.trim();
          rawTo = t.trim();
        }
      } else {
        rawTo = targetSeg;
      }
    }
  }

  const fromActorId = input.normalizeActorId(rawFrom);
  const toActorId = input.normalizeActorId(rawTo);
  if (!fromActorId || !toActorId || fromActorId === toActorId) {
    return null;
  }

  const relationType =
    (typeof rec?.relationType === 'string' && rec.relationType.trim()) ||
    (typeof rec?.relation_type === 'string' && rec.relation_type.trim()) ||
    (typeof rec?.stance === 'string' && rec.stance.trim()) ||
    (typeof rec?.sentiment === 'string' && rec.sentiment.trim()) ||
    (typeof rec?.kind === 'string' && rec.kind.trim()) ||
    (typeof val === 'string' && val.trim() ? val.trim().slice(0, 32) : 'custom');

  const sentiment =
    typeof rec?.sentiment === 'string' && rec.sentiment.trim()
      ? rec.sentiment.trim()
      : typeof rec?.stance === 'string' && rec.stance.trim()
        ? rec.stance.trim()
        : undefined;

  const label = typeof rec?.label === 'string' && rec.label.trim() ? rec.label.trim() : undefined;

  const summary =
    (typeof rec?.summary === 'string' && rec.summary.trim()) ||
    input.summary?.trim() ||
    label ||
    relationType;

  return {
    fromActorId,
    toActorId,
    relationType,
    ...(label ? { label } : {}),
    ...(sentiment ? { sentiment } : {}),
    summary,
    isUnaware,
  };
}

type DualTrackMergePriority = -1 | 0 | 1 | 2;
const AUTHORED_BASELINE_PRIORITY: DualTrackMergePriority = -1;
const SHOWCASE_WORLD_SEED_RELATIVE_PATH = path.join('.closure', 'showcase-world-seed.json');

interface PrioritizedDualTrackEdge {
  readonly edge: DualTrackGraphEdge;
  readonly priority: DualTrackMergePriority;
  readonly order: number;
}

function mergePrioritizedEdge(
  bucket: Map<string, PrioritizedDualTrackEdge>,
  edge: DualTrackGraphEdge,
  order: number,
  priorityOverride?: DualTrackMergePriority,
): void {
  const key = directedPairKey(edge.fromActorId, edge.toActorId);
  const priority: DualTrackMergePriority =
    priorityOverride ?? WORLD_OVERLAY_PRIORITY[edge.displayOrigin];
  const existing = bucket.get(key);
  if (
    !existing ||
    priority > existing.priority ||
    (priority === existing.priority && order >= existing.order)
  ) {
    bucket.set(key, { edge, priority, order });
  }
}

function normalizeAuthoredEdgePolarity(
  authoredPolarity: string | undefined,
  relationType: string,
  label: string | undefined,
): NonNullable<DualTrackGraphEdge['polarity']> {
  if (
    authoredPolarity === 'positive' ||
    authoredPolarity === 'negative' ||
    authoredPolarity === 'neutral'
  ) {
    return authoredPolarity;
  }
  if (authoredPolarity === 'ambivalent' || authoredPolarity === 'complex') {
    return 'complex';
  }
  return inferRelationPolarity(relationType, undefined, label);
}

/**
 * 读取示范书/克隆世界种子（`.closure/showcase-world-seed.json`）中的 `worldSim.edges` 兜底基线：
 * 仅在 SQLite `world_sim_edges` 尚为空时启用，并复用同一套 `worldSimEdgeSchema` 校验、
 * `asOfEpisodeId` 时间线防剧透裁剪与 `observerId` 严格 POV 隔离规则。
 */
function loadShowcaseSeedWorldSimEdges(projectPath: string): {
  tickId?: string;
  edges: WorldSimEdge[];
} {
  const seedPath = path.join(projectPath, SHOWCASE_WORLD_SEED_RELATIVE_PATH);
  if (!fs.existsSync(seedPath)) {
    return { edges: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(seedPath, 'utf-8')) as {
      worldSim?: { tickId?: unknown; edges?: unknown };
    };
    const rawEdges = Array.isArray(raw?.worldSim?.edges) ? raw.worldSim.edges : [];
    const edges: WorldSimEdge[] = [];
    for (const item of rawEdges) {
      const parsed = worldSimEdgeSchema.safeParse(item);
      if (parsed.success && parsed.data.status === 'active') {
        edges.push(parsed.data);
      }
    }
    const tickId =
      typeof raw?.worldSim?.tickId === 'string' && raw.worldSim.tickId.trim()
        ? raw.worldSim.tickId.trim()
        : undefined;
    return { ...(tickId ? { tickId } : {}), edges };
  } catch {
    return { edges: [] };
  }
}

/**
 * 读取并构建 Wave 9A「明暗双局」关系图谱快照（`characterGraph:getDualTrackSnapshot` 核心服务）：
 * - `authored` 模式严格守住作者蓝图防剧透边界（默认不混入暗流秘密）；
 * - `actual_with_undercurrent` / `observer_belief_diff` 执行四层双轨合并协议：
 *   1. **Layer 0 · Authored Baseline（priority `-1`）**：以作者蓝图已成立边（排除 `actuality === 'planned'` 远期大纲剧透）作为最低优先级基线，确保新书/示范书永不黑屏清零；
 *   2. **Layer 1 · Derived / Amendment（priority `0` / `2`）**：正文演化派生关系与作者修订裁决；
 *   3. **Layer 2 · Undercurrent（priority `1`）**：幕后暗流演化边与补丁（支持示范书世界种子兜底）；
 *   4. **Layer 3 · Observer Mask**：严格遵守 `CognitionGraph` `unaware` 物理遮蔽、`secret`/`author_only` 隔离与他方私密信念隔离；
 * - 纯代码产出 `dramaticDiscrepancies[]` 与按时态裁切的 `ActorOffstageMove[]`（挂载于 `nodes[].recentMoves`）。
 */
export function readDualTrackCharacterGraphSnapshot(
  input: CharacterGraphGetDualTrackSnapshotInput,
): CharacterGraphGetDualTrackSnapshotResult {
  try {
    const ctx = openDualTrackGraphContext(input);
    const nowIso = new Date().toISOString();

    let actorClocks: ActorAgendaClock[] = [];
    let latestSimTickId: string | undefined;
    let simEdgesHistory: WorldSimEdge[] = [];
    let simEdgesBelief: WorldSimEdge[] = [];
    let simPatches: WorldSimPatch[] = [];
    let worldPatches: WorldPatch[] = [];
    let loadedSlices: ReturnType<typeof listWorldSlices> = [];
    const sliceEpisodeById = new Map<string, string | undefined>();

    const shouldReadRuntimeLayers = ctx.viewMode !== 'authored' || ctx.includeUndercurrent;
    if (shouldReadRuntimeLayers) {
      try {
        loadedSlices = listWorldSlices(ctx.projectId);
        for (const s of loadedSlices) sliceEpisodeById.set(s.id, s.episodeId);
        worldPatches = listWorldPatches(ctx.projectId, undefined, ctx.asOfStoryTime, [
          'relational',
          'cognitive',
        ]);
      } catch {
        worldPatches = [];
      }

      if (ctx.includeUndercurrent) {
        const observerKeys = ctx.observerId
          ? new Set<string>([
              ctx.observerId,
              ...(ctx.observerSubjectId ? [ctx.observerSubjectId] : []),
            ])
          : null;
        const matchesObserver = (rawObserverId: string | undefined): boolean =>
          Boolean(
            ctx.observerId &&
              observerKeys &&
              rawObserverId !== undefined &&
              (observerKeys.has(rawObserverId) ||
                ctx.normalizeActorId(rawObserverId) === ctx.observerId),
          );

        try {
          actorClocks = listActorAgendaClocks(ctx.projectId);
          latestSimTickId = getLatestCommittedSimTick(ctx.projectId)?.tickId;
          simEdgesHistory = listWorldSimEdges(ctx.projectId, {
            status: 'active',
            track: 'history',
          }).filter((e) => ctx.isEpisodeWithinHorizon(e.asOfEpisodeId));
          if (ctx.observerId) {
            const rawBeliefEdges = listWorldSimEdges(ctx.projectId, {
              status: 'active',
              track: 'belief',
            });
            simEdgesBelief = rawBeliefEdges.filter(
              (e) => matchesObserver(e.observerId) && ctx.isEpisodeWithinHorizon(e.asOfEpisodeId),
            );
          }
          simPatches = listWorldSimPatches(ctx.projectId, {
            status: 'active',
            ...(ctx.asOfStoryTime !== undefined ? { maxStoryTime: ctx.asOfStoryTime } : {}),
          }).filter((p) => ctx.isEpisodeWithinHorizon(p.asOfEpisodeId));
        } catch {
          actorClocks = [];
          simEdgesHistory = [];
          simEdgesBelief = [];
          simPatches = [];
        }

        if (simEdgesHistory.length === 0 && simEdgesBelief.length === 0) {
          const seeded = loadShowcaseSeedWorldSimEdges(ctx.projectPath);
          if (seeded.edges.length > 0) {
            if (!latestSimTickId && seeded.tickId) latestSimTickId = seeded.tickId;
            simEdgesHistory = seeded.edges.filter(
              (e) => e.track === 'history' && ctx.isEpisodeWithinHorizon(e.asOfEpisodeId),
            );
            if (ctx.observerId) {
              simEdgesBelief = seeded.edges.filter(
                (e) =>
                  e.track === 'belief' &&
                  matchesObserver(e.observerId) &&
                  ctx.isEpisodeWithinHorizon(e.asOfEpisodeId),
              );
            }
          }
        }
      }

      const filteredInputs = filterDualTrackRuntimeInputsForTrack(ctx, {
        slices: loadedSlices,
        worldPatches,
        actorClocks,
        simEdgesHistory,
        simEdgesBelief,
        simPatches,
      });
      worldPatches = filteredInputs.worldPatches;
      actorClocks = filteredInputs.actorClocks;
      simEdgesHistory = filteredInputs.simEdgesHistory;
      simEdgesBelief = filteredInputs.simEdgesBelief;
      simPatches = filteredInputs.simPatches;
    }

    const clockByActorId = new Map<string, ActorAgendaClock>();
    for (const clock of actorClocks) {
      const normalizedId = ctx.normalizeActorId(clock.actorId) ?? clock.actorId;
      if (!clockByActorId.has(normalizedId)) {
        clockByActorId.set(normalizedId, clock);
      }
    }

    const actualEdgesBucket = new Map<string, PrioritizedDualTrackEdge>();
    const beliefEdgesBucket = new Map<string, PrioritizedDualTrackEdge>();
    const observerUnawarePairs = new Set<string>();
    let orderSeq = 0;

    if (ctx.viewMode === 'authored') {
      // 作者蓝图模式：仅投影 authored relationship_graph 边（防剧透隔离，默认不含暗流秘密）
      for (const edge of ctx.graph?.edges ?? []) {
        const fromActorId = ctx.normalizeActorId(edge.from);
        const toActorId = ctx.normalizeActorId(edge.to);
        if (!fromActorId || !toActorId) continue;
        if (!ctx.actorsById.has(fromActorId) || !ctx.actorsById.has(toActorId)) continue;
        const polarity = normalizeAuthoredEdgePolarity(
          edge.polarity,
          edge.relationType,
          edge.label,
        );
        mergePrioritizedEdge(
          actualEdgesBucket,
          {
            edgeId: `authored:${edge.id}`,
            fromActorId,
            toActorId,
            track: 'authored',
            relationType: edge.relationType,
            ...(edge.label ? { label: edge.label } : {}),
            polarity,
            displayOrigin: 'amendment',
            ...(edge.label ? { summary: edge.label } : {}),
          },
          ++orderSeq,
        );
      }
    } else {
      // 四层双轨协议：Authored Baseline(-1) → Derived(0) → Undercurrent(1) → Amendment(2) → Observer Mask
      // Layer 0 · Authored Baseline（最低优先级 -1）：投影作者蓝图已成立边（严禁泄露 actuality === 'planned' 远期大纲剧透）
      const publicAuthoredBaselineEdges: DualTrackGraphEdge[] = [];
      const subjectiveAuthoredEdgesByPerspective: Array<{
        perspectiveActorId: string;
        edge: DualTrackGraphEdge;
      }> = [];
      for (const authoredEdge of ctx.graph?.edges ?? []) {
        if (authoredEdge.actuality === 'planned') continue;
        const fromActorId = ctx.normalizeActorId(authoredEdge.from);
        const toActorId = ctx.normalizeActorId(authoredEdge.to);
        if (!fromActorId || !toActorId || fromActorId === toActorId) continue;
        if (!ctx.actorsById.has(fromActorId) || !ctx.actorsById.has(toActorId)) continue;
        const polarity = normalizeAuthoredEdgePolarity(
          authoredEdge.polarity,
          authoredEdge.relationType,
          authoredEdge.label,
        );
        const baselineEdge: DualTrackGraphEdge = {
          edgeId: `authored-baseline:${authoredEdge.id}`,
          fromActorId,
          toActorId,
          track: 'history',
          relationType: authoredEdge.relationType,
          ...(authoredEdge.label ? { label: authoredEdge.label } : {}),
          polarity,
          displayOrigin: 'derived',
          summary: authoredEdge.label?.trim() || authoredEdge.relationType,
        };
        mergePrioritizedEdge(
          actualEdgesBucket,
          baselineEdge,
          ++orderSeq,
          AUTHORED_BASELINE_PRIORITY,
        );

        const rawVisibility = authoredEdge.visibility as string | undefined;
        const isPrivateAuthored =
          rawVisibility === 'secret' ||
          rawVisibility === 'author_only' ||
          isSecretManeuverEdge(baselineEdge);
        if (authoredEdge.assertionKind === 'subjective') {
          const perspectiveActorId = ctx.normalizeActorId(authoredEdge.perspectiveCardId);
          if (perspectiveActorId) {
            subjectiveAuthoredEdgesByPerspective.push({ perspectiveActorId, edge: baselineEdge });
          }
        } else if (!isPrivateAuthored) {
          publicAuthoredBaselineEdges.push(baselineEdge);
        }
      }

      // Layer 1 · Derived / Amendment（derived(0) / amendment(2)）
      const eligibleWorldPatches = worldPatches.filter((p) => {
        const epId = sliceEpisodeById.get(p.sliceId);
        return ctx.isEpisodeWithinHorizon(epId);
      });

      const derivedRelationalEdges: DualTrackGraphEdge[] = [];
      for (const patch of eligibleWorldPatches) {
        if (patch.axis !== 'relational') continue;
        const extracted = extractRelationEdgeFromPatchValue({
          subjectId: patch.subjectId,
          path: patch.path,
          value: patch.value,
          summary: patch.summary,
          normalizeActorId: ctx.normalizeActorId,
        });
        if (!extracted || extracted.isUnaware) continue;
        const origin: WorldDisplayOrigin = patch.source === 'amendment' ? 'amendment' : 'derived';
        const epId = sliceEpisodeById.get(patch.sliceId);
        const edge: DualTrackGraphEdge = {
          edgeId: `${origin}:${patch.id}`,
          fromActorId: extracted.fromActorId,
          toActorId: extracted.toActorId,
          track: 'history',
          relationType: extracted.relationType,
          ...(extracted.label ? { label: extracted.label } : {}),
          polarity: inferRelationPolarity(
            extracted.relationType,
            extracted.sentiment,
            extracted.summary,
          ),
          displayOrigin: origin,
          summary: extracted.summary,
          ...(epId ? { asOfEpisodeId: epId } : {}),
        };
        mergePrioritizedEdge(actualEdgesBucket, edge, ++orderSeq);
        if (origin === 'derived' && !isSecretManeuverEdge(edge)) {
          derivedRelationalEdges.push(edge);
        }
      }

      // Layer 2 · Undercurrent（priority 1，active，history）
      if (ctx.includeUndercurrent) {
        for (const simPatch of simPatches) {
          if (simPatch.axis !== 'relational') continue;
          const extracted = extractRelationEdgeFromPatchValue({
            subjectId: simPatch.subjectId,
            path: simPatch.fieldKey,
            value: simPatch.value,
            summary: simPatch.summary,
            normalizeActorId: ctx.normalizeActorId,
          });
          if (!extracted || extracted.isUnaware) continue;
          mergePrioritizedEdge(
            actualEdgesBucket,
            {
              edgeId: `undercurrent-patch:${simPatch.simPatchId}`,
              fromActorId: extracted.fromActorId,
              toActorId: extracted.toActorId,
              track: 'history',
              relationType: extracted.relationType,
              ...(extracted.label ? { label: extracted.label } : {}),
              polarity: inferRelationPolarity(
                extracted.relationType,
                extracted.sentiment,
                extracted.summary,
              ),
              displayOrigin: 'undercurrent',
              summary: extracted.summary,
              ...(simPatch.asOfEpisodeId ? { asOfEpisodeId: simPatch.asOfEpisodeId } : {}),
            },
            ++orderSeq,
          );
        }

        for (const simEdge of simEdgesHistory) {
          const fromActorId = ctx.normalizeActorId(simEdge.fromActorId) ?? simEdge.fromActorId;
          const toActorId = ctx.normalizeActorId(simEdge.toActorId) ?? simEdge.toActorId;
          mergePrioritizedEdge(
            actualEdgesBucket,
            {
              edgeId: `undercurrent-edge:${simEdge.simEdgeId}`,
              fromActorId,
              toActorId,
              track: 'history',
              relationType: simEdge.relationType,
              label: simEdge.summary.slice(0, 48),
              polarity: inferRelationPolarity(
                simEdge.relationType,
                simEdge.sentiment,
                simEdge.summary,
              ),
              displayOrigin: 'undercurrent',
              summary: simEdge.summary,
              ...(simEdge.asOfEpisodeId ? { asOfEpisodeId: simEdge.asOfEpisodeId } : {}),
            },
            ++orderSeq,
          );
        }
      }

      // Layer 3 · Observer Mask（观察者认知轨：严格遵守 CognitionGraph 隐私/未知隔离，仅当 observerId 存在时构建）
      if (ctx.observerId) {
        const observerId = ctx.observerId;
        const isObserverSubject = (subjectId: string): boolean =>
          subjectId === observerId ||
          (ctx.observerSubjectId !== undefined && subjectId === ctx.observerSubjectId) ||
          ctx.normalizeActorId(subjectId) === observerId;

        // 3a. 先收集 observer 显式认知补丁（含 unaware 标记，用于物理遮蔽）
        const cognitiveDerivedAndAmendment: Array<{
          patch: WorldPatch;
          extracted: ExtractedPatchEdge;
          origin: WorldDisplayOrigin;
        }> = [];
        for (const patch of eligibleWorldPatches) {
          if (patch.axis !== 'cognitive') continue;
          if (!isObserverSubject(patch.subjectId)) continue;
          const extracted = extractRelationEdgeFromPatchValue({
            subjectId: patch.subjectId,
            path: patch.path,
            value: patch.value,
            summary: patch.summary,
            normalizeActorId: ctx.normalizeActorId,
          });
          if (!extracted) continue;
          if (extracted.isUnaware) {
            observerUnawarePairs.add(directedPairKey(extracted.fromActorId, extracted.toActorId));
            observerUnawarePairs.add(undirectedPairKey(extracted.fromActorId, extracted.toActorId));
            continue;
          }
          const origin: WorldDisplayOrigin = patch.source === 'amendment' ? 'amendment' : 'derived';
          cognitiveDerivedAndAmendment.push({ patch, extracted, origin });
        }

        const isMaskedUnaware = (fromActorId: string, toActorId: string): boolean =>
          observerUnawarePairs.has(directedPairKey(fromActorId, toActorId)) ||
          observerUnawarePairs.has(undirectedPairKey(fromActorId, toActorId));

        // 3b. Layer 0 公开作者蓝图基线 + 观察者自身视角主观蓝图边（priority -1，排除 unaware 与他方秘密）
        for (const baseEdge of publicAuthoredBaselineEdges) {
          if (isMaskedUnaware(baseEdge.fromActorId, baseEdge.toActorId)) continue;
          mergePrioritizedEdge(
            beliefEdgesBucket,
            {
              ...baseEdge,
              edgeId: `belief-authored-base:${baseEdge.edgeId}`,
              track: 'belief',
              observerId,
            },
            ++orderSeq,
            AUTHORED_BASELINE_PRIORITY,
          );
        }
        for (const item of subjectiveAuthoredEdgesByPerspective) {
          if (item.perspectiveActorId !== observerId) continue;
          if (isMaskedUnaware(item.edge.fromActorId, item.edge.toActorId)) continue;
          mergePrioritizedEdge(
            beliefEdgesBucket,
            {
              ...item.edge,
              edgeId: `belief-authored-pov:${item.edge.edgeId}`,
              track: 'belief',
              observerId,
            },
            ++orderSeq,
            AUTHORED_BASELINE_PRIORITY,
          );
        }

        // 3c. 公开已发生的 derived 关系作为默认基底（priority 0，排除被 observer 标记 unaware 的对子，且绝不泄露任何 secret/undercurrent）
        for (const pubEdge of derivedRelationalEdges) {
          if (isMaskedUnaware(pubEdge.fromActorId, pubEdge.toActorId)) continue;
          mergePrioritizedEdge(
            beliefEdgesBucket,
            {
              ...pubEdge,
              edgeId: `belief-base:${pubEdge.edgeId}`,
              track: 'belief',
              observerId,
            },
            ++orderSeq,
          );
        }

        // 3d. observer 自身 derived/amendment 认知补丁（amendment 权重 2 压过暗流与 derived）
        for (const item of cognitiveDerivedAndAmendment) {
          const epId = sliceEpisodeById.get(item.patch.sliceId);
          mergePrioritizedEdge(
            beliefEdgesBucket,
            {
              edgeId: `belief-${item.origin}:${item.patch.id}`,
              fromActorId: item.extracted.fromActorId,
              toActorId: item.extracted.toActorId,
              track: 'belief',
              observerId,
              relationType: item.extracted.relationType,
              ...(item.extracted.label ? { label: item.extracted.label } : {}),
              polarity: inferRelationPolarity(
                item.extracted.relationType,
                item.extracted.sentiment,
                item.extracted.summary,
              ),
              displayOrigin: item.origin,
              summary: item.extracted.summary,
              ...(epId ? { asOfEpisodeId: epId } : {}),
            },
            ++orderSeq,
          );
        }

        // 3e. observer 专属 undercurrent(belief) 补丁与边（权重 1，绝不混入他方 belief 或 history 密谋）
        if (ctx.includeUndercurrent) {
          for (const simPatch of simPatches) {
            if (simPatch.axis !== 'cognitive') continue;
            if (!isObserverSubject(simPatch.subjectId)) continue;
            const extracted = extractRelationEdgeFromPatchValue({
              subjectId: simPatch.subjectId,
              path: simPatch.fieldKey,
              value: simPatch.value,
              summary: simPatch.summary,
              normalizeActorId: ctx.normalizeActorId,
            });
            if (!extracted || extracted.isUnaware) continue;
            mergePrioritizedEdge(
              beliefEdgesBucket,
              {
                edgeId: `belief-undercurrent-patch:${simPatch.simPatchId}`,
                fromActorId: extracted.fromActorId,
                toActorId: extracted.toActorId,
                track: 'belief',
                observerId,
                relationType: extracted.relationType,
                ...(extracted.label ? { label: extracted.label } : {}),
                polarity: inferRelationPolarity(
                  extracted.relationType,
                  extracted.sentiment,
                  extracted.summary,
                ),
                displayOrigin: 'undercurrent',
                summary: extracted.summary,
                ...(simPatch.asOfEpisodeId ? { asOfEpisodeId: simPatch.asOfEpisodeId } : {}),
              },
              ++orderSeq,
            );
          }

          for (const simEdge of simEdgesBelief) {
            const fromActorId = ctx.normalizeActorId(simEdge.fromActorId) ?? simEdge.fromActorId;
            const toActorId = ctx.normalizeActorId(simEdge.toActorId) ?? simEdge.toActorId;
            mergePrioritizedEdge(
              beliefEdgesBucket,
              {
                edgeId: `belief-undercurrent-edge:${simEdge.simEdgeId}`,
                fromActorId,
                toActorId,
                track: 'belief',
                observerId,
                relationType: simEdge.relationType,
                label: simEdge.summary.slice(0, 48),
                polarity: inferRelationPolarity(
                  simEdge.relationType,
                  simEdge.sentiment,
                  simEdge.summary,
                ),
                displayOrigin: 'undercurrent',
                summary: simEdge.summary,
                ...(simEdge.asOfEpisodeId ? { asOfEpisodeId: simEdge.asOfEpisodeId } : {}),
              },
              ++orderSeq,
            );
          }
        }
      }
    }

    const actualEdges = Array.from(actualEdgesBucket.values()).map((x) => x.edge);
    const beliefEdges = Array.from(beliefEdgesBucket.values()).map((x) => x.edge);
    const dramaticDiscrepancies = computeDramaticDiscrepancies({
      actualEdges,
      beliefEdges,
      observerId: ctx.observerId,
      viewMode: ctx.viewMode,
    });

    // 收集节点（包含所有卡片角色以及活跃时钟/边涉及的角色），并按时态裁切 recentMoves（防剧透）
    const nodeActorIds = new Set<string>();
    for (const [actorId, info] of ctx.actorsById.entries()) {
      // 在非 authored 模式下，若卡片显式标记为 author_only/secret 且既无活跃时钟也无可见边，不主动剧透曝光
      if (
        ctx.viewMode !== 'authored' &&
        (info.visibility === 'author_only' ||
          info.visibility === 'secret' ||
          info.visibility === 'hidden') &&
        !clockByActorId.has(actorId) &&
        !actualEdges.some((e) => e.fromActorId === actorId || e.toActorId === actorId) &&
        !beliefEdges.some((e) => e.fromActorId === actorId || e.toActorId === actorId)
      ) {
        continue;
      }
      nodeActorIds.add(actorId);
    }
    for (const e of [...actualEdges, ...beliefEdges]) {
      if (!isDualTrackAdultActor(ctx, e.fromActorId)) nodeActorIds.add(e.fromActorId);
      if (!isDualTrackAdultActor(ctx, e.toActorId)) nodeActorIds.add(e.toActorId);
    }
    for (const actorId of clockByActorId.keys()) {
      if (!isDualTrackAdultActor(ctx, actorId)) nodeActorIds.add(actorId);
    }

    const rawNodes: DualTrackGraphNode[] = [];
    for (const actorId of nodeActorIds) {
      if (isDualTrackAdultActor(ctx, actorId)) continue;
      const info = ctx.actorsById.get(actorId);
      const clock = clockByActorId.get(actorId);
      const eligibleMoves: ActorOffstageMove[] =
        ctx.includeUndercurrent && clock?.recentMoves
          ? clock.recentMoves.filter((m) => ctx.isEpisodeWithinHorizon(m.asOfEpisodeId))
          : [];
      rawNodes.push({
        actorId,
        name: info?.name ?? clock?.actorName ?? actorId,
        ...(info?.tier ? { tier: info.tier } : clock?.tier ? { tier: clock.tier } : {}),
        hasActiveClock: Boolean(clock),
        ...(clock ? { flipPressure: clock.flipThreshold.currentPressure } : {}),
        ...(eligibleMoves.length > 0 ? { recentMoves: eligibleMoves } : {}),
      });
    }
    const sanitized = sanitizeDualTrackSnapshotOutputsForTrack(ctx, {
      nodes: rawNodes,
      actualEdges,
      beliefEdges,
      dramaticDiscrepancies,
    });

    const snapshot: DualTrackCharacterGraphSnapshot = dualTrackCharacterGraphSnapshotSchema.parse({
      projectId: ctx.projectId,
      viewMode: ctx.viewMode,
      ...(ctx.asOfEpisodeId !== undefined ? { asOfEpisodeId: ctx.asOfEpisodeId } : {}),
      ...(ctx.asOfStoryTime !== undefined ? { asOfStoryTime: ctx.asOfStoryTime } : {}),
      ...(ctx.observerId !== undefined ? { observerId: ctx.observerId } : {}),
      availableEpisodeIds: [...ctx.availableEpisodeIds],
      nodes: sanitized.nodes,
      actualEdges: sanitized.actualEdges,
      beliefEdges: sanitized.beliefEdges,
      dramaticDiscrepancies: sanitized.dramaticDiscrepancies,
      ...(latestSimTickId ? { latestSimTickId } : {}),
      generatedAt: nowIso,
    });

    return { ok: true, snapshot };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
