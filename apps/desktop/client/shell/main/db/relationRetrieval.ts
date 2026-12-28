import type { RelationHit, WorldPatch } from '@closure/shared-contracts';
import type { WorldFieldGenerationWitness } from '@closure/shared-contracts/contracts/world-field-evidence';
import { getDb } from '@closure/storage-engine/db';
import { registeredAssetEntryId } from '@closure/storage-engine/db/registeredAssetIdentity';
import { getLogger } from '@closure/shell-core/logger';
import { readQualifiedWorld, readCharacterRelationSubjectIds } from './qualifiedWorldRead';
import { NarrativeReadScope, type NarrativeReadWork } from './narrativeReadQualification';
import { resolveReadCharacterSubject } from '@closure/storage-engine/db/retrievalIdentity';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import type { RelationDerivationQualification } from './relationIndexQualification';
import type { GraphActualTimeRead } from '../characterGraph/actualTime';

export interface SearchRelationsOpts {
  depth: number;
  budget: number;
  relationType?: string;
  visibility?: 'public' | 'secret' | 'one_sided';
  allowAdult?: boolean;
  signal?: AbortSignal;
  eligibleEntryIds?: ReadonlySet<string>;
  /** Only explicit whole-book author mode can traverse the author-designed graph. */
  planning?: boolean;
  entryAliases?: ReadonlyMap<string, string>;
  maxNodes?: number;
  maxEdges?: number;
  graphQualifications?: ReadonlyMap<string, RelationDerivationQualification>;
  graphProjection?: {
    seeds: readonly string[];
    direction: 'outgoing' | 'incoming' | 'both';
    work: NarrativeReadWork;
    scope: NarrativeReadScope;
    characterCardIds?: readonly string[];
    actualTime?: GraphActualTimeRead;
  };
}

/** Backward raw aliases for eligible registered assets; exact public IDs still win in the resolver. */
export function relationEntryAliases(
  projectId: string,
  eligibleIds: readonly string[],
): Map<string, string> {
  const eligible = new Set(eligibleIds);
  const aliases = new Map(
    eligibleIds
      .filter((id) => id.startsWith(`${projectId}:`))
      .map((id) => [id.slice(projectId.length + 1), id]),
  );
  const assets = getDb()
    .prepare('SELECT asset_id FROM project_assets WHERE project_id=?')
    .all(projectId) as Array<{ asset_id: string }>;
  for (const { asset_id } of assets) {
    const canonical = registeredAssetEntryId(projectId, asset_id);
    if (eligible.has(canonical)) aliases.set(asset_id, canonical);
  }
  return aliases;
}

/** Existing revision-qualified world records form an evidence graph, not a new graph store. */
export async function searchQualifiedWorldRelations(
  projectId: string,
  seedId: string,
  host: ToolHandlerContext,
  opts: Pick<
    SearchRelationsOpts,
    'depth' | 'budget' | 'maxEdges' | 'maxNodes' | 'graphProjection'
  > & { axis?: WorldPatch['axis'] },
) {
  const edgeCap = Math.min(16384, opts.maxEdges ?? Math.max(128, opts.budget * 32));
  const nodeCap = Math.min(4096, opts.maxNodes ?? Math.max(32, opts.budget * 4));
  const graph = opts.graphProjection;
  const scope = graph?.scope ?? (await NarrativeReadScope.open(projectId, host));
  if (scope.projectId !== projectId || scope.host !== host || (graph && scope.work !== graph.work))
    throw new Error('relation-graph-scope-mismatch');
  const read = <T>(query: () => T): T => {
    graph?.work.charge('sourceReads');
    return query();
  };
  if (graph && !graph.characterCardIds)
    throw new Error('relation-graph-character-candidates-required');
  const characterSubjects = graph
    ? new Set(readCharacterRelationSubjectIds(scope, graph.characterCardIds!))
    : undefined;
  const seedSubjects = new Map<string, string>();
  for (const id of graph?.seeds ?? [seedId]) {
    const rawCardId = id.startsWith(`${projectId}:`) ? id.slice(projectId.length + 1) : id;
    const bridgeSql =
      'SELECT id FROM closure_world_subject WHERE project_id=? AND source_card_id=? LIMIT 2';
    const bridgeBindings = [projectId, rawCardId];
    const rows = read(() =>
      getDb()
        .prepare(bridgeSql)
        .all(...bridgeBindings),
    ) as Array<{ id: string }>;
    scope.pinWorldSelection(bridgeSql, bridgeBindings, rows);
    let seed = graph
      ? rows.length === 1
        ? rows[0].id
        : undefined
      : (resolveReadCharacterSubject(projectId, rawCardId) ?? seedId);
    if (graph && !seed) {
      const subjectSql = 'SELECT id FROM closure_world_subject WHERE project_id=? AND id=? LIMIT 1';
      const subjectBindings = [projectId, id];
      const subjects = read(() =>
        getDb()
          .prepare(subjectSql)
          .all(...subjectBindings),
      ) as Array<{ id: string }>;
      scope.pinWorldSelection(subjectSql, subjectBindings, subjects);
      seed = subjects[0]?.id;
    }
    if (seed && (!characterSubjects || characterSubjects.has(seed))) seedSubjects.set(id, seed);
  }
  if (graph && (!seedSubjects.size || graph.seeds.length > 8))
    throw new Error('relation-graph-seed-subject-unavailable');
  const seeds = [...new Set(seedSubjects.values())];
  type Link = {
    from: string;
    to: string;
    kind: 'event-evidence' | 'explicit-reference';
    patchId: string;
  };
  const links: Link[] = [];
  const patches = new Map<string, WorldPatch>();
  const witnesses = new Map<string, WorldFieldGenerationWitness>();
  const fieldHistory = new Map<string, Set<string>>();
  const eventHistory = new Map<string, Set<string>>();
  const fieldKey = (patch: WorldPatch) => JSON.stringify([patch.subjectId, patch.axis, patch.path]);
  const eventKey = (patch: WorldPatch) => JSON.stringify([patch.subjectId, patch.sliceId]);
  let work = 0;
  let truncated = false;
  let sourcePartial = false;
  let at: number | undefined;
  const refs = (value: unknown, found: Set<string>, depth = 0): void => {
    graph?.work.charge('sourceReads');
    if (++work > edgeCap * 8 || depth > 12) {
      truncated = true;
      return;
    }
    host.abort.throwIfAborted();
    if (typeof value === 'string' && value.startsWith('subject://') && value.length > 10) {
      const subjectId = value.slice(10);
      if (!characterSubjects || characterSubjects.has(subjectId)) found.add(subjectId);
    } else if (Array.isArray(value))
      for (const item of value) {
        if (work > edgeCap * 8) break;
        refs(item, found, depth + 1);
      }
    else if (value && typeof value === 'object')
      for (const item of Object.values(value)) {
        if (work > edgeCap * 8) break;
        refs(item, found, depth + 1);
      }
  };
  const adjacency = new Map<string, Link[]>();
  const addLink = (link: Link) => {
    if (links.length >= edgeCap) {
      truncated = true;
      return;
    }
    graph?.work.charge('sourceReads');
    links.push(link);
    for (const id of [link.from, link.to]) {
      const neighbors = adjacency.get(id);
      if (neighbors) neighbors.push(link);
      else adjacency.set(id, [link]);
    }
  };
  for (const _seed of seeds) graph?.work.charge('visitedNodes');
  const visited = new Set<string>(seeds);
  const selectedLinks: Link[] = [];
  const selected = new Set<Link>();
  const pendingHits: Array<{
    id: string;
    depth: number;
    viaPath: string[];
    edge: Link;
    pathEdges: Link[];
  }> = [];
  const queue = seeds.map((seed) => ({
    id: seed,
    depth: 0,
    path: [seed],
    pathEdges: [] as Link[],
  }));
  const traversed = new Set<Link>();
  let edgeWork = 0;
  for (let head = 0; head < queue.length; ) {
    host.abort.throwIfAborted();
    const depth = queue[head].depth;
    if (depth >= Math.min(5, opts.depth)) break;
    let end = head;
    while (end < queue.length && queue[end].depth === depth) end++;
    // Event nodes carry evidence, never a route through co-occurring subjects.
    const frontier = queue.slice(head, end).filter((node) => !node.id.startsWith('event:'));
    if (frontier.length) {
      const remaining = edgeCap - patches.size;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const qualified = await readQualifiedWorld(projectId, host, {
        scope,
        ...(graph?.actualTime ? { actualTime: graph.actualTime } : {}),
        ...(graph ? { characterRelations: { cardIds: graph.characterCardIds! } } : {}),
        relatedSubjectIds: frontier.map((node) => node.id),
        excludePatchIds: [...patches.keys()],
        maxPatches: remaining,
        allowPartial: true,
        ...(opts.axis ? { axis: opts.axis } : {}),
      });
      at = qualified.at;
      sourcePartial ||= qualified.completeness !== 'qualified-sources';
      truncated ||= qualified.truncated;
      for (const patch of qualified.patches) {
        if (patches.has(patch.id)) continue;
        patches.set(patch.id, patch);
        witnesses.set(patch.id, qualified.patchWitnesses.get(patch.id)!);
        for (const [index, key] of [
          [fieldHistory, fieldKey(patch)],
          [eventHistory, eventKey(patch)],
        ] as const) {
          const history = index.get(key) ?? new Set<string>();
          history.add(patch.id);
          index.set(key, history);
        }
        if (!graph)
          addLink({
            from: patch.subjectId,
            to: `event:${patch.sliceId}`,
            kind: 'event-evidence',
            patchId: patch.id,
          });
        const referenced = new Set<string>();
        refs(patch.value, referenced);
        for (const id of referenced)
          addLink({ from: patch.subjectId, to: id, kind: 'explicit-reference', patchId: patch.id });
      }
    }
    for (const node of frontier) {
      for (const edge of adjacency.get(node.id) ?? []) {
        if (
          (graph?.direction === 'outgoing' && edge.from !== node.id) ||
          (graph?.direction === 'incoming' && edge.to !== node.id)
        )
          continue;
        if (graph && edgeWork >= edgeCap) {
          truncated = true;
          break;
        }
        graph?.work.charge('examinedEdges');
        if (graph) edgeWork++;
        if (traversed.size >= edgeCap) {
          truncated = true;
          break;
        }
        traversed.add(edge);
        const next = edge.from === node.id ? edge.to : edge.from;
        if (graph && !selected.has(edge) && (visited.has(next) || visited.size < nodeCap)) {
          selected.add(edge);
          selectedLinks.push(edge);
        }
        if (visited.has(next)) continue;
        if (visited.size >= nodeCap || pendingHits.length >= opts.budget) {
          truncated = true;
          break;
        }
        graph?.work.charge('visitedNodes');
        visited.add(next);
        const viaPath = [...node.path, next];
        const pathEdges = [...node.pathEdges, edge];
        pendingHits.push({ id: next, depth: node.depth + 1, viaPath, edge, pathEdges });
        queue.push({ id: next, depth: node.depth + 1, path: viaPath, pathEdges });
      }
    }
    head = end;
    if (
      visited.size >= nodeCap ||
      pendingHits.length >= opts.budget ||
      (graph ? edgeWork : traversed.size) >= edgeCap
    ) {
      truncated = true;
      break;
    }
  }
  const hits = pendingHits.map(({ pathEdges, ...hit }) => {
    const supportingPatchIds = [
      ...new Set(
        pathEdges.flatMap((edge) => {
          const patch = patches.get(edge.patchId)!;
          return [
            ...(edge.kind === 'event-evidence'
              ? eventHistory.get(eventKey(patch))!
              : fieldHistory.get(fieldKey(patch))!),
          ];
        }),
      ),
    ];
    return {
      ...hit,
      supportingPatchIds,
      domain: supportingPatchIds.some((id) => patches.get(id)!.axis === 'cognitive')
        ? 'character-belief'
        : 'source-recorded-event',
    };
  });
  await scope.revalidate();
  const used = new Set([
    ...hits.flatMap((hit) => hit.supportingPatchIds),
    ...selectedLinks.flatMap((edge) => {
      const patch = patches.get(edge.patchId)!;
      return [
        ...(edge.kind === 'event-evidence'
          ? eventHistory.get(eventKey(patch))!
          : fieldHistory.get(fieldKey(patch))!),
      ];
    }),
  ]);
  const assertSupportingSourcesCurrent = () => {
    scope.assertSourcesCurrent();
    graph?.actualTime?.assertCurrent();
  };
  const assertArchiveSupportingSourcesCurrent = (signal?: AbortSignal) => {
    scope.assertArchiveSourcesCurrent(signal);
    graph?.actualTime?.assertSourcesCurrent();
  };
  assertSupportingSourcesCurrent();
  return {
    hits,
    support: [...patches.values()].filter((patch) => used.has(patch.id)),
    supportWitnesses: new Map([...witnesses].filter(([id]) => used.has(id))),
    assertSupportingSourcesCurrent,
    assertArchiveSupportingSourcesCurrent,
    ...(graph
      ? {
          projection: {
            links: selectedLinks,
            subjectIds: [...visited].filter((id) => !id.startsWith('event:')),
            seedSubjects,
          },
        }
      : {}),
    diagnostics: {
      visited: visited.size,
      edgesWalked: traversed.size,
      edgesPrepared: links.length,
      valueWork: work,
      truncated,
      exclusions: scope.diagnostics.exclusions,
      unverified: ['mention-producer-binding', 'promise-plan-not-event', 'arc-plan-not-event'],
    },
    completeness:
      truncated || sourcePartial ? ('partial-unverified' as const) : ('qualified-sources' as const),
    sourceCompleteness: sourcePartial
      ? ('partial-unverified' as const)
      : ('qualified-sources' as const),
    at,
  };
}
export interface RelationDiagnostics {
  /** Qualified existing entries admitted to the traversal, including the seed. */
  visited: number;
  edgesWalked: number;
  truncated: boolean;
  orphanEntryIds: string[];
  seedEligible: boolean;
  excluded: number;
  error?: string;
}
export interface SearchRelationsResult {
  hits: Array<
    RelationHit & {
      derivation?: RelationDerivationQualification;
      settingLinkDerivation?: RelationDerivationQualification;
    }
  >;
  diagnostics: RelationDiagnostics;
  projection?: { rows: EdgeRow[]; visitedEntryIds: string[]; expandedEntryIds: string[] };
}
export type EdgeRow = {
  relation_id: string;
  src_entry_id: string;
  tgt_entry_id: string;
  relation_type: string;
  source: string;
  polarity: string | null;
  visibility: string | null;
  strength: number | null;
  source_refs: string | null;
  basis_json: string | null;
};
type EntryRow = { entry_id: string; entry_type: string; name: string; body_text: string };

/** Indexed adjacency queries and budgets apply during traversal, not after loading the whole graph. */
export function searchRelations(
  projectId: string,
  seedEntryId: string,
  opts: SearchRelationsOpts,
): SearchRelationsResult {
  const diagnostics: RelationDiagnostics = {
    visited: 0,
    edgesWalked: 0,
    truncated: false,
    orphanEntryIds: [],
    seedEligible: false,
    excluded: 0,
  };
  const hits: SearchRelationsResult['hits'] = [];
  const graph = opts.graphProjection;
  const projection: NonNullable<SearchRelationsResult['projection']> = {
    rows: [],
    visitedEntryIds: [],
    expandedEntryIds: [],
  };
  const selected = new Set<string>();
  const finish = (): SearchRelationsResult => ({
    hits,
    diagnostics,
    ...(graph ? { projection } : {}),
  });
  const readEntry = (query: () => unknown) => {
    graph?.work.charge('sourceReads');
    return query();
  };
  try {
    opts.signal?.throwIfAborted();
    const db = getDb();
    const nodeCap = Math.max(1, Math.min(4096, opts.maxNodes ?? Math.max(32, opts.budget * 4)));
    const edgeCap = Math.max(
      graph ? 0 : 1,
      Math.min(16384, opts.maxEdges ?? Math.max(128, opts.budget * 32)),
    );
    const depthCap = Math.max(graph ? 0 : 1, Math.min(5, opts.depth));
    const resultCap = Math.max(1, Math.min(100, opts.budget));
    if (graph && !opts.eligibleEntryIds)
      throw new Error('relation-graph-character-candidates-required');
    const graphCandidates = graph ? JSON.stringify([...opts.eligibleEntryIds!]) : undefined;
    const allowAdult = opts.allowAdult === true;
    const gate = (t: string) =>
      !allowAdult &&
      (db.pragma(`table_info(${t})`) as Array<{ name: string }>).some(
        (c) => c.name === 'rating_scope',
      )
        ? " AND COALESCE(rating_scope,'general')='general'"
        : '';
    const relRatingGate = gate('closure_relation');
    const entry = db.prepare(
      `SELECT entry_id,entry_type,name,body_text FROM closure_entry WHERE project_id=? AND entry_id=?${gate('closure_entry')}`,
    );
    const qualified = (id: string) =>
      opts.eligibleEntryIds === undefined || opts.eligibleEntryIds.has(id);
    const alias = (id: string) =>
      graph
        ? id
        : readEntry(() => entry.get(projectId, id))
          ? id
          : (opts.entryAliases?.get(id) ?? id);
    const seed = alias(seedEntryId);
    if (!qualified(seed) || (!graph && !readEntry(() => entry.get(projectId, seed))))
      return finish();
    diagnostics.seedEligible = true;
    if (opts.planning === false) return (diagnostics.excluded++, finish());
    const filter =
      (opts.relationType ? ' AND relation_type=?' : '') +
      (opts.visibility ? ' AND visibility=?' : '');
    const direction = graph?.direction ?? 'both';
    const adjacent =
      direction === 'outgoing'
        ? 'src_entry_id IN (SELECT value FROM json_each(?))'
        : direction === 'incoming'
          ? 'tgt_entry_id IN (SELECT value FROM json_each(?))'
          : '(src_entry_id IN (SELECT value FROM json_each(?)) OR tgt_entry_id IN (SELECT value FROM json_each(?)))';
    const neighbors =
      db.prepare(`SELECT relation_id,src_entry_id,tgt_entry_id,relation_type,source,polarity,visibility,strength,source_refs,basis_json FROM closure_relation
      WHERE project_id=? AND ${adjacent}${relRatingGate}${graph ? " AND source='graph' AND src_entry_id IN (SELECT value FROM json_each(?)) AND tgt_entry_id IN (SELECT value FROM json_each(?))" : ''}${filter}
      ORDER BY relation_id LIMIT ?`);
    const reverseAliases = new Map<string, string[]>();
    for (const [raw, canonical] of opts.entryAliases ?? [])
      if (alias(raw) === canonical)
        reverseAliases.set(canonical, [...(reverseAliases.get(canonical) ?? []), raw]);
    const seeds = graph ? [...new Set(graph.seeds)] : [seed];
    if (graph && (seeds.length > 8 || !seeds.length || seeds.some((id) => !qualified(id))))
      throw new Error('relation-graph-invalid-seeds');
    const visited = new Set<string>();
    for (const id of seeds) {
      graph?.work.charge('visitedNodes');
      visited.add(id);
    }
    projection.visitedEntryIds = [...visited];
    const queue: Array<{
      id: string;
      depth: number;
      path: string[];
      derivation?: RelationDerivationQualification;
      settingLinkDerivation?: RelationDerivationQualification;
    }> = seeds.map((id) => ({ id, depth: 0, path: [id] }));
    diagnostics.visited = visited.size;
    for (let head = 0; head < queue.length; head++) {
      opts.signal?.throwIfAborted();
      const current = queue[head];
      if (current.depth >= depthCap) continue;
      const keys = JSON.stringify([current.id, ...(reverseAliases.get(current.id) ?? [])]);
      const remaining = edgeCap - diagnostics.edgesWalked;
      if (remaining <= 0) {
        diagnostics.truncated = true;
        break;
      }
      const limit = graph
        ? Math.min(remaining, Math.floor(Math.max(0, graph.work.remaining - 1) / 3))
        : remaining + 1;
      if (limit < 1) {
        diagnostics.truncated = true;
        break;
      }
      graph?.work.charge('sourceReads');
      const bindings = [
        projectId,
        keys,
        ...(direction === 'both' ? [keys] : []),
        ...(graph ? [graphCandidates!, graphCandidates!] : []),
        ...(opts.relationType ? [opts.relationType] : []),
        ...(opts.visibility ? [opts.visibility] : []),
        limit,
      ];
      const rows = neighbors.all(...bindings) as EdgeRow[];
      if (graph) {
        graph.scope.pinWorldSelection(neighbors.source, bindings, rows);
        projection.expandedEntryIds.push(current.id);
      }
      if (graph && rows.length === limit) diagnostics.truncated = true;
      if (rows.length > remaining) diagnostics.truncated = true;
      for (const edge of rows.slice(0, remaining)) {
        opts.signal?.throwIfAborted();
        graph?.work.charge('examinedEdges');
        diagnostics.edgesWalked++;
        const target = alias(
          alias(edge.src_entry_id) === current.id ? edge.tgt_entry_id : edge.src_entry_id,
        );
        if (
          graph &&
          !selected.has(edge.relation_id) &&
          qualified(edge.src_entry_id) &&
          qualified(edge.tgt_entry_id) &&
          (visited.has(target) || visited.size < nodeCap)
        ) {
          selected.add(edge.relation_id);
          projection.rows.push(edge);
        }
        if (visited.has(target)) continue;
        if (!qualified(target)) {
          diagnostics.excluded++;
          continue;
        }
        if (visited.size >= nodeCap || hits.length >= resultCap) {
          diagnostics.truncated = true;
          break;
        }
        const row = graph ? undefined : (entry.get(projectId, target) as EntryRow | undefined);
        if (!row && !graph) {
          diagnostics.orphanEntryIds.push(target);
          continue;
        }
        graph?.work.charge('visitedNodes');
        visited.add(target);
        if (graph) projection.visitedEntryIds.push(target);
        diagnostics.visited = visited.size;
        const path = [...current.path, target];
        const edgeQualification = opts.graphQualifications?.get(edge.relation_id) ?? {
          status: 'unverified' as const,
          reason: 'relation-source-work-limit',
          domain: 'author-plan-reference' as const,
          historicalQualification: 'unverified' as const,
        };
        const mergeQual = (
          prev: RelationDerivationQualification | undefined,
        ): RelationDerivationQualification =>
          prev?.status === 'stale'
            ? prev
            : edgeQualification.status === 'stale'
              ? edgeQualification
              : prev?.status === 'unverified'
                ? prev
                : edgeQualification;
        const derivation = opts.graphQualifications ? mergeQual(current.derivation) : undefined;
        const settingLinkDerivation =
          edge.source !== 'setting_link' || !opts.graphQualifications
            ? current.settingLinkDerivation
            : mergeQual(current.settingLinkDerivation);
        if (row)
          hits.push({
            entryId: target,
            projectId,
            entryType: row.entry_type,
            name: row.name,
            bodyText: row.body_text,
            relationType: edge.relation_type,
            depth: current.depth + 1,
            viaPath: path,
            ...(derivation ? { derivation } : {}),
            ...(settingLinkDerivation ? { settingLinkDerivation } : {}),
          });
        queue.push({
          id: target,
          depth: current.depth + 1,
          path,
          ...(derivation ? { derivation } : {}),
          ...(settingLinkDerivation ? { settingLinkDerivation } : {}),
        });
      }
      if (diagnostics.truncated) break;
    }
    opts.signal?.throwIfAborted();
    return finish();
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (graph) throw error;
    const message = error instanceof Error ? error.message : String(error);
    getLogger().warn({ err: message, projectId, seedEntryId }, 'relation retrieval failed');
    return { hits: [], diagnostics: { ...diagnostics, error: message } };
  }
}
