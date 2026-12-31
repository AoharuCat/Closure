import {
  assetCardsSchema,
  relationshipGraphSchema,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { observeSourceLive, qualifySource } from '../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithShaReadonly } from '@closure/storage-engine/fs/nativeProjectDocument';
import { getDb } from '@closure/storage-engine/db';
import type { NarrativeReadScope, NarrativeReadWork } from './narrativeReadQualification';
import { assertRelationIndexBasisCurrent, relationIndexBasisSchema } from './relationIndexBasis';
import { relationGraphRows, registeredRelationAssets } from './relationIndexer';
import { qualifySettingLinkIndex } from './settingLinkQualification';
import {
  settingLinkProofBytes,
  MAX_SETTING_LINK_PROOF_BYTES,
} from '@closure/storage-engine/db/settingLinkSource';

/** Character selection is structural: exact persisted node/card identities and
 * types. Names, aliases and author prose never determine membership. */
export function authoredCharacterSelection(
  graph: RelationshipGraph | undefined,
  cards: ReturnType<typeof assetCardsSchema.parse>,
) {
  const nodeRows = new Map<string, NonNullable<typeof graph>['nodes']>();
  const cardRows = new Map<string, typeof cards>();
  const cardNodes = new Map<string, NonNullable<typeof graph>['nodes']>();
  for (const card of cards) cardRows.set(card.id, [...(cardRows.get(card.id) ?? []), card]);
  for (const node of graph?.nodes ?? []) {
    nodeRows.set(node.id, [...(nodeRows.get(node.id) ?? []), node]);
    cardNodes.set(node.assetCardId, [...(cardNodes.get(node.assetCardId) ?? []), node]);
  }
  const endpoint = (id: string) => {
    const nodes = nodeRows.get(id),
      node = nodes?.length === 1 ? nodes[0] : undefined;
    const cards = node && cardRows.get(node.assetCardId),
      card = cards?.length === 1 ? cards[0] : undefined;
    if (!node || !card || node.type !== card.type || cardNodes.get(card.id)?.length !== 1) return;
    return { node, card };
  };
  const classify = (edge: NonNullable<typeof graph>['edges'][number]) => {
    const from = endpoint(edge.from),
      to = endpoint(edge.to);
    if (!from || !to) return 'missing';
    return from.card.type === 'character' && to.card.type === 'character' ? 'character' : 'other';
  };
  return { endpoint, classify };
}

async function assertGraphBasisCurrent(
  scope: NarrativeReadScope,
  basis: ReturnType<typeof relationIndexBasisSchema.parse>,
  work?: NarrativeReadWork,
) {
  const { projectId, host } = scope;
  work?.charge('sourceReads');
  assertRelationIndexBasisCurrent(host.projectDir, projectId, basis);
  work?.charge('sourceReads');
  const source = await qualifySource({
    projectPath: host.projectDir,
    ref: basis.sourceRef,
    signal: host.abort,
  });
  if (source.status !== 'current') throw new Error(`relation-source-${source.status}`);
  if (!(await scope.qualifyRefs([basis.sourceRef])))
    throw new Error('relation-source-outside-read-scope');
  work?.charge('sourceReads');
  assertRelationIndexBasisCurrent(host.projectDir, projectId, basis);
}

export interface RelationDerivationQualification {
  status: 'current' | 'stale' | 'unverified';
  reason: string;
  /** Current here proves deterministic author-graph materialization only. */
  domain: 'author-plan-reference';
  historicalQualification: 'unverified';
}

/** Existing-table, read-only projection. It never refreshes a writer, replays native work or deletes curated graph data. */
export async function qualifyRelationGraphIndex(scope: NarrativeReadScope) {
  const { projectId, host } = scope;
  host.abort.throwIfAborted();
  const db = getDb();
  const readRows = () =>
    db
      .transaction(
        () =>
          db
            .prepare(`SELECT relation_id,src_entry_id,tgt_entry_id,relation_type,polarity,visibility,strength,
    source_refs,source,${
      settingLinkProofBytes(db, projectId) > MAX_SETTING_LINK_PROOF_BYTES
        ? "CASE WHEN source='setting_link' THEN NULL ELSE basis_json END AS basis_json"
        : 'basis_json'
    }
    FROM closure_relation WHERE project_id=? ORDER BY relation_id LIMIT 4097`)
            .all(projectId) as Array<{
            relation_id: string;
            src_entry_id: string;
            tgt_entry_id: string;
            relation_type: string;
            polarity: string | null;
            visibility: string | null;
            strength: number | null;
            source_refs: string | null;
            source: string;
            basis_json: string | null;
          }>,
      )
      .deferred();
  const rows = readRows();
  const qualifications = new Map<string, RelationDerivationQualification>();
  const assertions: Array<() => void> = [];
  const make = (
    status: RelationDerivationQualification['status'],
    reason: string,
  ): RelationDerivationQualification => ({
    status,
    reason,
    domain: 'author-plan-reference',
    historicalQualification: 'unverified',
  });
  const memo = new Map<string, RelationDerivationQualification>();
  const settingLinks = qualifySettingLinkIndex(db, host.projectDir, projectId, host.abort);
  for (const basis of settingLinks.bases) {
    if (!(await scope.qualifyRefs([basis.projectRef]))) {
      const denied = make('unverified', 'setting-link-source-outside-read-scope');
      settingLinks.documentQualifications.set(basis.input.entryId, denied);
      for (const edge of basis.edges) settingLinks.qualifications.set(edge.relation_id, denied);
    }
  }
  settingLinks.assertCurrent();
  for (const row of rows) {
    host.abort.throwIfAborted();
    if (rows.length > 4096) {
      qualifications.set(row.relation_id, make('unverified', 'relation-source-work-limit'));
      continue;
    }
    if (row.source !== 'graph') {
      qualifications.set(
        row.relation_id,
        settingLinks.qualifications.get(row.relation_id) ??
          make('unverified', 'setting-link-producer-basis-missing'),
      );
      continue;
    }
    if (!row.basis_json || row.basis_json.length > 4 * 1024 * 1024) {
      qualifications.set(row.relation_id, make('unverified', 'producer-basis-missing'));
      continue;
    }
    let qualified = memo.get(row.basis_json);
    if (!qualified) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.basis_json);
      } catch {
        /* Corrupt historical proof stays unverified. */
      }
      const decoded = relationIndexBasisSchema.safeParse(parsed);
      if (!decoded.success) {
        qualified = make('unverified', 'producer-basis-invalid');
        memo.set(row.basis_json, qualified);
        qualifications.set(row.relation_id, qualified);
        continue;
      }
      try {
        const basis = decoded.data;
        await assertGraphBasisCurrent(scope, basis);
        assertions.push(() => assertRelationIndexBasisCurrent(host.projectDir, projectId, basis));
        qualified = make('current', 'deterministic-author-graph-current');
      } catch (error) {
        host.abort.throwIfAborted();
        qualified = make(
          'stale',
          error instanceof Error ? error.message : 'relation-source-unavailable',
        );
      }
      memo.set(row.basis_json, qualified);
    }
    qualifications.set(row.relation_id, qualified);
  }
  let materialization: RelationDerivationQualification;
  try {
    const snapshot = readNativeChapterProjectDocumentWithShaReadonly(host.projectDir);
    const graph =
      snapshot.doc.relationship_graph === undefined
        ? undefined
        : relationshipGraphSchema.parse(snapshot.doc.relationship_graph);
    const assets = registeredRelationAssets(db, projectId, snapshot.doc.asset_cards ?? []);
    assertions.push(() => {
      if (
        JSON.stringify([
          ...registeredRelationAssets(db, projectId, snapshot.doc.asset_cards ?? []),
        ]) !== JSON.stringify([...assets])
      )
        throw new Error('relation-asset-source-changed');
    });
    const expected = new Map(
      relationGraphRows(graph, projectId, assets).map(({ rating_scope: _rs, ...row }) => [
        row.relation_id,
        row,
      ]),
    );
    const graphRows = rows.filter((row) => row.source === 'graph');
    const presentGraphIds = new Set(graphRows.map((row) => row.relation_id));
    const incomplete = [...expected.keys()].some((id) => !presentGraphIds.has(id));
    for (const row of graphRows) {
      if (qualifications.get(row.relation_id)?.status !== 'current') continue;
      const actual = {
        relation_id: row.relation_id,
        src_entry_id: row.src_entry_id,
        tgt_entry_id: row.tgt_entry_id,
        relation_type: row.relation_type,
        polarity: row.polarity,
        visibility: row.visibility,
        strength: row.strength,
        source_refs: row.source_refs,
      };
      if (JSON.stringify(actual) !== JSON.stringify(expected.get(row.relation_id)))
        qualifications.set(row.relation_id, make('stale', 'relation-materialization-changed'));
      else if (incomplete)
        qualifications.set(
          row.relation_id,
          make('unverified', 'relation-materialization-incomplete'),
        );
    }
    const states = graphRows.map((row) => qualifications.get(row.relation_id)!);
    materialization =
      rows.length > 4096
        ? make('unverified', 'relation-source-work-limit')
        : graphRows.length === 0
          ? make(
              'unverified',
              expected.size > 0
                ? 'relation-materialization-missing'
                : 'relation-empty-materialization-proof-missing',
            )
          : (states.find((value) => value.status === 'stale') ??
            (incomplete
              ? make('unverified', 'relation-materialization-incomplete')
              : (states.find((value) => value.status === 'unverified') ??
                make('current', 'deterministic-author-graph-current'))));
  } catch (error) {
    host.abort.throwIfAborted();
    materialization = make(
      'stale',
      error instanceof Error ? error.message : 'relation-source-unavailable',
    );
    for (const row of rows)
      if (row.source === 'graph' && qualifications.get(row.relation_id)?.status === 'current')
        qualifications.set(row.relation_id, materialization);
  }
  const assertCurrent = () => {
    host.abort.throwIfAborted();
    settingLinks.assertCurrent();
    for (const assert of assertions) assert();
    if (JSON.stringify(readRows()) !== JSON.stringify(rows))
      throw new Error('relation-index-changed-during-read');
  };
  assertCurrent();
  return { qualifications, materialization, settingLinks, assertCurrent };
}

/** Bounded graph-only selection over the SAME original producer/schema/materialization
 * checks. No setting-link scan, project-wide derived-index read or refresh occurs. */
export async function qualifySelectedRelationGraphIndex(
  scope: NarrativeReadScope,
  relationIds: readonly string[],
  work: NarrativeReadWork,
) {
  if (!scope.planning || scope.work !== work) throw new Error('relation-graph-scope-mismatch');
  const { projectId, host } = scope;
  work.charge('sourceReads');
  const snapshot = readNativeChapterProjectDocumentWithShaReadonly(host.projectDir);
  const graph = relationshipGraphSchema.parse(snapshot.doc.relationship_graph);
  const cards = assetCardsSchema.parse(snapshot.doc.asset_cards ?? []);
  const selection = authoredCharacterSelection(graph, cards);
  const characters = cards.filter((card) => card.type === 'character');
  const characterGraph = {
    ...graph,
    nodes: graph.nodes.filter((node) => selection.endpoint(node.id)?.card.type === 'character'),
    edges: graph.edges.filter((edge) => selection.classify(edge) === 'character'),
  };
  const byId = new Map(graph.edges.map((edge) => [`${projectId}:graph:${edge.id}`, edge]));
  const selectedIds = relationIds.filter((id) => {
    const edge = byId.get(id);
    return !edge || selection.classify(edge) !== 'other';
  });
  if (selectedIds.length > 160 || new Set(selectedIds).size !== selectedIds.length)
    throw new Error('relation-graph-selection-limit');
  // Only the character projection participates in character-view work budgets.
  for (const _node of characterGraph.nodes) work.charge('sourceReads');
  for (const _edge of characterGraph.edges) work.charge('sourceReads');
  for (const _card of characters) work.charge('sourceReads');
  const cardIds = new Set(characters.map((card) => card.id));
  if (cardIds.size !== characters.length) throw new Error('relation-graph-card-id-ambiguous');
  const expected = new Map(
    relationGraphRows(characterGraph, projectId).map(({ rating_scope: _rs, ...row }) => [
      row.relation_id,
      row,
    ]),
  );
  work.charge('sourceReads');
  const source = observeSourceLive(
    host.projectDir,
    {
      work: { namespace: 'project', registryId: projectId, workId: scope.context.workId },
      domain: 'project-document',
      sourceId: 'project.yaml',
    },
    host.abort,
  );
  if (
    !source.ok ||
    source.observation.ref.contentHash !== snapshot.sha256 ||
    !(await scope.qualifyRefs([source.observation.ref]))
  )
    throw new Error('relation-graph-original-source-unqualified');
  const sql = `SELECT relation_id,src_entry_id,tgt_entry_id,relation_type,polarity,visibility,strength,source_refs,source,basis_json
    FROM closure_relation WHERE project_id=? AND source='graph' AND relation_id IN (SELECT value FROM json_each(?))
      AND src_entry_id IN (SELECT value FROM json_each(?)) AND tgt_entry_id IN (SELECT value FROM json_each(?))
    ORDER BY relation_id LIMIT 160`;
  const bindings = [
    projectId,
    JSON.stringify(selectedIds),
    JSON.stringify([...cardIds]),
    JSON.stringify([...cardIds]),
  ];
  const read = () => {
    work.charge('sourceReads');
    return getDb()
      .prepare(sql)
      .all(...bindings) as Array<
      ReturnType<typeof relationGraphRows>[number] & { source: string; basis_json: string | null }
    >;
  };
  const rows = read(),
    bases = new Map<string, ReturnType<typeof relationIndexBasisSchema.parse>>();
  for (const row of rows) {
    work.charge('sourceReads');
    const { source: _source, basis_json, ...actual } = row;
    if (
      !cardIds.has(row.src_entry_id) ||
      !cardIds.has(row.tgt_entry_id) ||
      JSON.stringify(actual) !== JSON.stringify(expected.get(row.relation_id))
    )
      throw new Error('relation-materialization-changed');
    if (!basis_json) throw new Error('relation-producer-basis-missing');
    if (!bases.has(basis_json)) {
      const basis = relationIndexBasisSchema.parse(JSON.parse(basis_json));
      await assertGraphBasisCurrent(scope, basis, work);
      bases.set(basis_json, basis);
    }
  }
  const assertCurrent = () => {
    for (const basis of bases.values()) {
      work.charge('sourceReads');
      assertRelationIndexBasisCurrent(host.projectDir, projectId, basis);
    }
    work.charge('sourceReads');
    if (
      JSON.stringify(readNativeChapterProjectDocumentWithShaReadonly(host.projectDir).source) !==
      JSON.stringify(snapshot.source)
    )
      throw new Error('relation-source-file-changed');
    if (JSON.stringify(read()) !== JSON.stringify(rows))
      throw new Error('relation-index-changed-during-read');
  };
  assertCurrent();
  return {
    rows,
    graph,
    cards,
    sourceRef: source.observation.ref,
    expected,
    selectedRowsComplete: rows.length === selectedIds.length,
    assertCurrent,
  };
}
