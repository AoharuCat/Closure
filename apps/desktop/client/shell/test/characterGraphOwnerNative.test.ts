import path from 'node:path';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createEmptyProjectDocument,
  onFieldEdited,
  saveProject,
  upgradeNarrativeDomainProject,
} from '../main/sync';
import {
  assetCardTypeSchema,
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type {
  CardRelationCommand,
  GraphSemanticCommand,
} from '@closure/shared-contracts/contracts/character-graph';
const environment = vi.hoisted(() => ({ home: process.env.APPDATA ?? '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => environment.home,
    default: { ...actual, homedir: () => environment.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => environment.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  clearEphemeralShowcaseProject,
  ensureProject,
  registerEphemeralShowcaseProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import { reindexRelationGraph } from '../main/db/relationIndexer';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { withProjectLock, isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import {
  createCardRelationsPort,
  readCharacterGraphLayout,
  readCharacterGraphWriteState,
} from '../main/characterGraph/commands';
import {
  CHARACTER_GRAPH_ACTION_KIND,
  installCharacterGraphNativeHost,
} from '../main/characterGraph/nativeOwner';
import { createNativeAuthorActionWriter } from '../main/runtime/piDurable/nativeAuthorActionWrite';
import {
  nativeSourceHash,
  nativeSourceJson,
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
} from '../main/runtime/piDurable/nativeOperationTool';
import { readNativeChapterSourceReceiptsInTx } from '../main/runtime/nativeChapterSourceReceipt';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from './piDurable/piDurableFixture';
import { rmBestEffort } from './rmBestEffort';

const runtimes = new Set<ClosurePiDurableRuntime>(),
  homes: string[] = [];
afterEach(async () => {
  for (const runtime of runtimes) await runtime.close();
  runtimes.clear();
  closeDb();
  resetSqliteVecState();
  for (const home of homes.splice(0)) rmBestEffort(home);
});
async function fixture(keepHome = false, noNodes = false, allCardTypes = false) {
  if (!keepHome) {
    environment.home = mkdtempSync(path.join(tmpdir(), 'graph-native-owner-'));
    homes.push(environment.home);
    mkdirSync(path.join(environment.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  }
  const root = mkdtempSync(path.join(environment.home, 'project-'));
  allowPath(root);
  let document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Graph native'),
    episode_outlines: [{ id: 'ep-one', index: 0, title: 'First' }],
    asset_cards: ['a', 'b', 'hidden', 'nonlocal'].map((id) => ({
      id,
      name: id,
      type: 'character',
      summary: '',
      status: 'active',
    })),
    field_metadata: {
      relationship_graph: {
        version: 4,
        source: 'user',
        locked: false,
        stale: false,
        dependsOn: [],
      },
    },
    relationship_graph: {
      version: 33,
      nodes: ['a', 'b', 'hidden', 'nonlocal'].map((id) => ({
        id: `node-${id}`,
        assetCardId: id,
        label: id,
        type: 'character',
      })),
      edges: [
        {
          id: 'same-local-edge',
          from: 'node-a',
          to: 'node-b',
          relationType: 'mentor',
          label: 'before',
        },
        { id: 'parallel', from: 'node-a', to: 'node-b', relationType: 'alliance' },
        { id: 'reverse', from: 'node-b', to: 'node-a', relationType: 'rivalry' },
        { id: 'unshown', from: 'node-hidden', to: 'node-b', relationType: 'debt' },
      ],
    },
  });
  if (noNodes) {
    document.episode_outlines = [];
    document.asset_cards = document.asset_cards?.filter(
      (card) => card.id === 'a' || card.id === 'b',
    );
    document.relationship_graph!.nodes = [];
    document.relationship_graph!.edges = [];
  }
  if (allCardTypes) {
    document.episode_outlines = [];
    document = projectDocumentSchema.parse({
      ...document,
      asset_cards: [
        ...document.asset_cards!,
        ...assetCardTypeSchema.options
          .filter((type) => type !== 'character')
          .map((type) => ({ id: type, name: '同名合成卡', type })),
      ],
    });
  }
  saveProject(root, document);
  if (allCardTypes)
    await withProjectLock(root, () => {
      document = upgradeNarrativeDomainProject(root, () => {
        if (!isProjectLockHeld(root)) throw new Error('fixture-lock-missing');
      })!;
    });
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  reindexRelationGraph(document.relationship_graph, projectId);
  const runtimeOptions = {
    dbPath: path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    openMode: 'create' as const,
    ownerId: 'graph-owner',
    actor: 'graph-author',
    projectPath: root,
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  };
  mkdirSync(path.dirname(runtimeOptions.dbPath), { recursive: true });
  let runtime = await openClosurePiDurableRuntime(runtimeOptions);
  runtimes.add(runtime);
  let live = true;
  const install = () =>
    installCharacterGraphNativeHost({
      runtime,
      actor: runtimeOptions.actor,
      projectId,
      capture: {
        projectPath: root,
        assertCurrent() {
          if (!live) throw new Error('fixture-document-replaced');
        },
      },
    });
  let host = install();
  const current = () =>
    host.producer.resolveContext(projectId, 'authored', { signal: new AbortController().signal });
  return {
    root,
    projectId,
    current,
    get host() {
      return host;
    },
    get runtime() {
      return runtime;
    },
    invalidate() {
      live = false;
    },
    state: () => readCharacterGraphWriteState(projectId),
    async command(operationId = 'same-operation'): Promise<GraphSemanticCommand> {
      const context = await current();
      return {
        context,
        operationId,
        expectedSemanticRevision: context.semanticRevision,
        authority: { kind: 'user', actionId: `action:${operationId}` },
        delta: {
          op: 'update-edge',
          edgeId: 'same-local-edge',
          patch: { label: 'after', strength: 0, actuality: 'established' },
        },
      };
    },
    async qualifiedSourceReceipts() {
      return runtime.adapter.transactionSyncQueued((tx) => {
        const rows = tx.allSync<{ session_id: string; authority_json: string }>(
          "SELECT session_id,authority_json FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND status='confirmed'",
        );
        return rows.flatMap((row) => {
          const native = parseNativeToolProducer(
            JSON.parse(row.authority_json).revisions[NATIVE_TOOL_PRODUCER_REVISION],
          );
          return readNativeChapterSourceReceiptsInTx(tx, {
            operation: native.operation,
            actor: 'graph-author',
            projectPath: root,
            sessionIds: [row.session_id],
            qualifyOccurrence(occurrence) {
              const actual = parseNativeToolProducer(
                JSON.parse(occurrence.authority_json ?? '').revisions[
                  NATIVE_TOOL_PRODUCER_REVISION
                ],
              );
              host.owner.qualifyOriginalInTx(tx, actual);
              return nativeSourceHash(actual.operation) === nativeSourceHash(native.operation);
            },
          });
        });
      });
    },
    async cold() {
      await runtime.close();
      runtimes.delete(runtime);
      runtime = await openClosurePiDurableRuntime({ ...runtimeOptions, openMode: 'existing-only' });
      runtimes.add(runtime);
      host = install();
    },
  };
}

it('uses actual graph author authority for all card relations, retains stable mappings on reopen, and reconciles native receipts', async () => {
  const f = await fixture(false, false, true);
  const port = () => createCardRelationsPort(f.host.owner);
  const read = await port().read(f.projectId);
  expect(read.status).toBe('ready');
  if (read.status !== 'ready') throw new Error('expected generic author-card read');
  expect(read.cards.map((card) => card.type)).toEqual(
    expect.arrayContaining(assetCardTypeSchema.options),
  );
  const mapping = structuredClone(read.graph.nodes);
  const requests: CardRelationCommand[] = [];
  for (const type of assetCardTypeSchema.options.filter((type) => type !== 'character')) {
    const context = await f.current();
    const request: CardRelationCommand = {
      surface: 'card-relations',
      operationId: `native-card-${type}`,
      context,
      expectedSemanticRevision: context.semanticRevision,
      authority: { kind: 'user', actionId: `click:${type}` },
      delta: {
        op: 'add-relation',
        edgeId: `card-${type}`,
        fromCardId: 'a',
        toCardId: type,
        relation: {
          relationType: 'custom',
          originalRelationType: `原文 ${type}`,
          direction: 'directed',
          assertionKind: 'subjective',
          perspectiveCardId: 'b',
        },
      },
    };
    requests.push(request);
    expect(await port().apply(request)).toMatchObject({
      status: 'applied',
      semanticRevision: context.semanticRevision + 1,
    });
    expect(f.state().graph.edges.at(-1)).toMatchObject({
      from: 'node-a',
      to: `card-node:${type}`,
      actuality: 'unknown',
      relationType: 'custom',
      originalRelationType: `原文 ${type}`,
      direction: 'directed',
      assertionKind: 'subjective',
      perspectiveCardId: 'b',
    });
  }
  expect(f.state().graph.nodes).toEqual(mapping);
  expect(f.state().document.asset_cards!.every((card) => card.relationships.length === 0)).toBe(
    true,
  );
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  expect(await f.qualifiedSourceReceipts()).toHaveLength(7);
  expect((await f.host.readRecovery()).operations).toEqual([]);
  const final = requests.at(-1)!;
  const result = await port().reconcile({ projectId: f.projectId, operationId: final.operationId });
  await f.cold();
  expect(await port().apply(final)).toEqual(result);
  expect((await port().read(f.projectId)).status).toBe('ready');
  expect(f.state().graph.nodes).toEqual(mapping);
  if (result.status !== 'applied' || !result.undoToken) throw new Error('expected inverse receipt');
  expect(
    await port().undo({
      surface: 'card-relations',
      projectId: f.projectId,
      operationId: 'undo-native-card',
      originalOperationId: final.operationId,
      expectedSemanticRevision: f.state().semanticRevision,
      authority: { kind: 'user', actionId: 'undo-click' },
      undoToken: result.undoToken,
    }),
  ).toMatchObject({ status: 'applied' });
  expect(f.state().graph.edges.some((edge) => edge.id === `card-golden_finger`)).toBe(false);
  expect(f.state().graph.nodes).toEqual(mapping);
});

it('keeps character-only native commands narrow and refuses generic relations at a locked card', async () => {
  const f = await fixture(false, false, true);
  const context = await f.current();
  const role = await f.command('role-cannot-write-prop');
  role.delta = {
    op: 'add-edge',
    edge: {
      id: 'forbidden-role-edge',
      from: 'node-a',
      to: 'card-node:prop',
      relationType: 'custom',
      actuality: 'unknown',
      locked: false,
      sourceRefs: [],
    },
  };
  expect(await f.host.writes.apply(role)).toMatchObject({
    status: 'rejected',
    message: expect.stringContaining('endpoint-card-unavailable'),
  });
  await withProjectLock(f.root, () => {
    const state = f.state();
    state.document.asset_cards!.find((card) => card.id === 'prop')!.locked = true;
    saveProject(f.root, state.document);
  });
  const latest = await f.current(),
    port = createCardRelationsPort(f.host.owner);
  expect(
    await port.apply({
      surface: 'card-relations',
      operationId: 'locked-card-relation',
      context: latest,
      expectedSemanticRevision: latest.semanticRevision,
      authority: { kind: 'user', actionId: 'actual-click' },
      delta: {
        op: 'add-relation',
        edgeId: 'blocked',
        fromCardId: 'a',
        toCardId: 'prop',
        relation: { relationType: 'custom' },
      },
    }),
  ).toMatchObject({ status: 'rejected', message: expect.stringContaining('endpoint-locked') });
  expect(f.state().semanticRevision).toBe(context.semanticRevision);
  expect(
    f
      .state()
      .graph.edges.some((edge) => edge.id === 'blocked' || edge.id === 'forbidden-role-edge'),
  ).toBe(false);
  expect(
    await f.runtime.adapter.all(
      "SELECT status FROM closure_pi_occurrences WHERE origin='native-operation-tool'",
    ),
  ).toEqual([{ status: 'failed-no-effect' }, { status: 'failed-no-effect' }]);
});

it('commits a real graph author original/read scope and actual native delta receipt without a model attempt', async () => {
  const f = await fixture(),
    request = await f.command();
  expect(await f.current()).toEqual(request.context);
  expect(await f.host.bootstrap('authored', { signal: new AbortController().signal })).toEqual({
    status: 'available',
    projectId: f.projectId,
    context: request.context,
    options: {
      horizons: [{ ref: request.context.horizonRef, value: { kind: 'whole-book-author-plan' } }],
      times: [
        {
          ref: request.context.storyTimeRef,
          value: { kind: 'unknown', reason: 'author-story-time-unspecified' },
        },
      ],
      viewpoints: [{ ref: request.context.povRef, value: { kind: 'author' } }],
    },
  });
  expect(
    await f.host.readCharacters(request.context, { signal: new AbortController().signal }),
  ).toEqual({
    projectId: f.projectId,
    characters: ['a', 'b', 'hidden', 'nonlocal'].map((id) => ({
      nodeId: `node-${id}`,
      card: { id, name: id, type: 'character' },
    })),
    unmappedCharacters: [],
  });
  const projection = await f.host.producer.query(
    {
      requestId: 'real-authored-query',
      context: request.context,
      focusNodeIds: ['node-a'],
      direction: 'both',
      budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
    },
    { signal: new AbortController().signal },
  );
  expect(projection.completeness).toBe('complete');
  expect(projection.nodes.map((node) => node.id)).not.toContain('node-nonlocal');
  expect(
    projection.work.sourceReads + projection.work.visitedNodes + projection.work.examinedEdges,
  ).toBeLessThanOrEqual(1200);
  expect(projection.edges.map((edge) => edge.id)).toEqual(
    expect.arrayContaining(['same-local-edge', 'parallel', 'reverse', 'unshown']),
  );
  await expect(
    f.host.producer.query(
      {
        requestId: 'native-source-budget',
        context: request.context,
        focusNodeIds: ['node-a'],
        direction: 'both',
        budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1 },
      },
      { signal: new AbortController().signal },
    ),
  ).rejects.toThrow('character-graph-work-budget');
  const result = await f.host.writes.apply(request);
  expect(result).toMatchObject({ status: 'applied', semanticRevision: 5 });
  expect(f.state().graph.edges[0]).toMatchObject({
    label: 'after',
    strength: 0,
    actuality: 'established',
  });
  expect(
    f
      .state()
      .graph.edges.slice(1)
      .map((edge) => edge.id),
  ).toEqual(['parallel', 'reverse', 'unshown']);
  expect(f.state().graph.version).toBe(33);
  const entries = await f.runtime.adapter.all<{ record: string }>(
    "SELECT record FROM entries WHERE json_extract(record,'$.kind')=?",
    CHARACTER_GRAPH_ACTION_KIND,
  );
  const original = entries
    .map((row) => JSON.parse(row.record))
    .find((entry) => entry.data.event.kind === 'command');
  expect(original.data.event.readContext.provenance).toMatchObject({ source: 'character-graph' });
  expect(original.data.packet.budget).toBeNull();
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  expect(
    await f.runtime.adapter.all(
      "SELECT status,tool_id FROM closure_pi_occurrences WHERE origin='native-operation-tool'",
    ),
  ).toEqual([{ status: 'confirmed', tool_id: 'relationship_graph_apply' }]);
  expect((await f.qualifiedSourceReceipts()).map((receipt) => receipt.toolId)).toEqual([
    'relationship_graph_apply',
  ]);
  await f.cold();
  expect(await f.host.writes.apply(request)).toEqual(result);
  expect((await f.host.readRecovery()).operations).toEqual([{ request, outcome: result }]);
});

it('reports actual missing historical owners without manufacturing selectors', async () => {
  const f = await fixture();
  for (const mode of ['history', 'belief'] as const) {
    expect(await f.host.bootstrap(mode, { signal: new AbortController().signal })).toEqual({
      status: 'unavailable',
      projectId: f.projectId,
      mode,
      reason: 'historical-selection-required',
    });
  }
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  expect(await f.runtime.adapter.all('SELECT * FROM entries')).toEqual([]);
});

it('returns native stale semantic CAS conflict before a stale context can mask it', async () => {
  const f = await fixture(),
    request = await f.command();
  await withProjectLock(f.root, () => {
    const state = f.state();
    state.graph.edges[3].label = 'independent hidden edit';
    onFieldEdited(f.root, 'relationship_graph', state.graph);
  });
  expect(await f.host.writes.apply(request)).toMatchObject({
    status: 'conflict',
    semanticRevision: 5,
  });
  expect(f.state().graph.edges[0].label).toBe('before');
  expect(f.state().graph.edges[3].label).toBe('independent hidden edit');
  expect(
    await f.runtime.adapter.all(
      "SELECT status FROM closure_pi_occurrences WHERE origin='native-operation-tool'",
    ),
  ).toEqual([{ status: 'failed-no-effect' }]);
});

it('persists planned adds, independent layout CAS, and scoped inverse after unrelated hidden content changes', async () => {
  const f = await fixture(),
    add = await f.command('add');
  add.delta = {
    op: 'add-edge',
    edge: {
      id: 'new',
      from: 'node-a',
      to: 'node-b',
      relationType: 'alliance',
      actuality: 'planned',
      locked: false,
      sourceRefs: [],
    },
  };
  const applied = await f.host.writes.apply(add);
  expect(applied.status).toBe('applied');
  if (applied.status !== 'applied' || !applied.undoToken) throw new Error('expected native add');
  const layout = {
    projectId: f.projectId,
    operationId: 'layout',
    expectedLayoutRevision: 0,
    delta: {
      positions: { 'historical-subject': { x: 12, y: 34 } },
      hiddenNodeIds: { add: ['hidden'], remove: [] },
    },
  };
  expect(await f.host.writes.saveLayout(layout)).toMatchObject({
    status: 'saved',
    layoutRevision: 1,
  });
  expect(f.state().semanticRevision).toBe(5);
  expect(await f.host.writes.saveLayout({ ...layout, operationId: 'layout-stale' })).toMatchObject({
    status: 'conflict',
    layoutRevision: 1,
  });
  const hidden = await f.command('hidden');
  hidden.delta = { op: 'update-edge', edgeId: 'unshown', patch: { label: 'retained hidden edit' } };
  expect(await f.host.writes.apply(hidden)).toMatchObject({
    status: 'applied',
    semanticRevision: 6,
  });
  expect(
    await f.host.writes.undo({
      projectId: f.projectId,
      operationId: 'undo-add',
      originalOperationId: 'add',
      expectedSemanticRevision: 6,
      authority: { kind: 'user', actionId: 'undo-action' },
      undoToken: applied.undoToken,
    }),
  ).toMatchObject({ status: 'applied', semanticRevision: 7 });
  expect(f.state().graph.edges.map((edge) => edge.id)).toEqual([
    'same-local-edge',
    'parallel',
    'reverse',
    'unshown',
  ]);
  expect(f.state().graph.edges[3].label).toBe('retained hidden edit');
  expect((await f.qualifiedSourceReceipts()).map((receipt) => receipt.toolId)).toEqual(
    expect.arrayContaining([
      'relationship_graph_apply',
      'relationship_graph_undo',
      'relationship_graph_layout',
    ]),
  );
  expect(readCharacterGraphLayout(f.state())).toMatchObject({
    revision: 1,
    hiddenNodeIds: ['hidden'],
    positions: { 'historical-subject': { x: 12, y: 34 } },
  });
  await f.cold();
  expect(await f.host.writes.reconcileLayout(layout)).toMatchObject({
    status: 'saved',
    layoutRevision: 1,
  });
  expect((await f.host.readRecovery()).layouts).toHaveLength(2);
});

it('qualifies two registered native projects with the same local edge and operation IDs independently', async () => {
  const a = await fixture(),
    b = await fixture(true),
    ra = await a.command(),
    rb = await b.command();
  rb.delta = { op: 'update-edge', edgeId: 'same-local-edge', patch: { label: 'other project' } };
  expect(await a.host.writes.apply(ra)).toMatchObject({
    status: 'applied',
    projectId: a.projectId,
  });
  expect(await b.host.writes.apply(rb)).toMatchObject({
    status: 'applied',
    projectId: b.projectId,
  });
  expect(a.state().graph.edges[0].label).toBe('after');
  expect(b.state().graph.edges[0].label).toBe('other project');
  await expect(a.host.writes.apply(rb)).rejects.toThrow('mismatch');
  a.invalidate();
  await expect(a.current()).rejects.toThrow('document-replaced');
});

it('requires the closed graph qualifier and rejects a model budget before graph qualification', async () => {
  const f = await fixture();
  const artifact = { packet: { purpose: 'character-graph', projectPath: f.root, budget: null } };
  const conversation = await f.runtime.harness.createConversation(
    { ownership: { kind: 'ownerless' } },
    BACKGROUND_CONTEXT,
  );
  const authority = await f.runtime.authority.issueTurnAuthorityQueued({
    scope: 'conversation',
    scopeId: String(conversation.id),
    actor: 'graph-author',
    projectPath: f.root,
    role: 'character-graph',
    permissions: ['discussion'],
    revisions: { [CHARACTER_GRAPH_ACTION_KIND]: nativeSourceHash(artifact) },
  });
  if (!authority) throw new Error('actual fixture authority unavailable');
  const writer = createNativeAuthorActionWriter({
    adapter: f.runtime.adapter,
    authority: f.runtime.authority,
    gate: f.runtime.gate,
    services: f.runtime.services,
    actor: 'graph-author',
    projectPath: f.root,
  });
  await expect(
    writer.write(
      {
        purpose: 'character-graph',
        conversation,
        requestId: 'unqualified',
        artifact: nativeSourceJson(artifact),
        expectedAuthority: authority,
      },
      BACKGROUND_CONTEXT,
    ),
  ).rejects.toThrow('character-graph-unqualified');
  runtimes.delete(f.runtime);
  await expect(f.runtime.close()).rejects.toThrow('native-runtime-close-failed');
  const g = await fixture(true),
    budgetArtifact = {
      packet: {
        purpose: 'character-graph',
        projectPath: g.root,
        budget: { planId: 'forged-model-plan' },
      },
    };
  const modelConversation = await g.runtime.harness.createConversation(
    { ownership: { kind: 'ownerless' } },
    BACKGROUND_CONTEXT,
  );
  const modelAuthority = await g.runtime.authority.issueTurnAuthorityQueued({
    scope: 'conversation',
    scopeId: String(modelConversation.id),
    actor: 'graph-author',
    projectPath: g.root,
    role: 'character-graph',
    permissions: ['discussion'],
    revisions: { [CHARACTER_GRAPH_ACTION_KIND]: nativeSourceHash(budgetArtifact) },
  });
  if (!modelAuthority) throw new Error('actual fixture authority unavailable');
  const qualifier = vi.fn();
  const modelWriter = createNativeAuthorActionWriter({
    adapter: g.runtime.adapter,
    authority: g.runtime.authority,
    gate: g.runtime.gate,
    services: g.runtime.services,
    actor: 'graph-author',
    projectPath: g.root,
    qualifyCharacterGraph: qualifier,
  });
  await expect(
    modelWriter.write(
      {
        purpose: 'character-graph',
        conversation: modelConversation,
        requestId: 'model-forbidden',
        artifact: nativeSourceJson(budgetArtifact),
        expectedAuthority: modelAuthority,
      },
      BACKGROUND_CONTEXT,
    ),
  ).rejects.toThrow('character-graph-model-budget-forbidden');
  expect(qualifier).not.toHaveBeenCalled();
  runtimes.delete(g.runtime);
  await expect(g.runtime.close()).rejects.toThrow('native-runtime-close-failed');
});

it('recovers an admitted native original without an occurrence as unknown and never resends it', async () => {
  const f = await fixture(),
    request = await f.command('interrupted-before-occurrence');
  const begin = vi
    .spyOn(f.runtime.services, 'beginLeafOccurrenceQueued')
    .mockRejectedValueOnce(new Error('fixture-before-occurrence'));
  await expect(f.host.writes.apply(request)).rejects.toThrow('fixture-before-occurrence');
  expect(begin).toHaveBeenCalledOnce();
  begin.mockRestore();
  expect(f.state().semanticRevision).toBe(4);
  await f.cold();
  const recovery = await f.host.readRecovery();
  expect(recovery.operations).toEqual([
    {
      request,
      outcome: {
        projectId: f.projectId,
        operationId: request.operationId,
        status: 'unknown',
        message: 'Admitted native command has no settled receipt',
      },
    },
  ]);
  await expect(f.host.writes.apply(request)).rejects.toThrow('admitted-operation-outcome-unknown');
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_occurrences')).toEqual([]);
});

it('admits actual UUID mappings before the first edge and keeps node admission distinct from edge Undo', async () => {
  const f = await fixture(false, true);
  const bootstrap = await f.host.bootstrap('authored', { signal: new AbortController().signal });
  if (bootstrap.status !== 'available') throw new Error(bootstrap.reason);
  const before = bootstrap.context;
  expect(await f.current()).toEqual(before);
  expect(bootstrap.options.horizons).toEqual([
    { ref: before.horizonRef, value: { kind: 'whole-book-author-plan' } },
  ]);
  expect(bootstrap.options.times).toEqual([
    {
      ref: before.storyTimeRef,
      value: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    },
  ]);
  expect(bootstrap.options.viewpoints).toEqual([{ ref: before.povRef, value: { kind: 'author' } }]);
  expect(f.state().document.episode_outlines).toEqual([]);
  const available = await f.host.readCharacters(before, { signal: new AbortController().signal });
  expect(available.characters).toEqual([]);
  expect(available.unmappedCharacters).toEqual(
    ['a', 'b'].map((id) => ({ id, name: id, type: 'character' })),
  );
  const admission = {
    operationId: 'first-node-admission',
    context: before,
    expectedSemanticRevision: 4,
    authority: { kind: 'user' as const, actionId: 'choose-two-real-cards' },
    assetCardIds: ['a', 'b'],
  };
  expect(await f.host.characterAdmission.admit(admission)).toMatchObject({
    status: 'applied',
    semanticRevision: 5,
  });
  const originals = await f.runtime.adapter.all<{ record: string }>(
    "SELECT record FROM entries WHERE json_extract(record,'$.kind')=?",
    CHARACTER_GRAPH_ACTION_KIND,
  );
  const commandOriginal = originals
    .map((row) => JSON.parse(row.record))
    .find((entry) => entry.data.event.kind === 'command');
  expect(commandOriginal.data.event.readContext.target).toEqual({});
  expect(commandOriginal.data.event.readContext.provenance).toMatchObject({
    source: 'character-graph',
  });
  expect(commandOriginal.data.event.readContext.h).toEqual({ kind: 'whole-book-author-plan' });
  expect(commandOriginal.data.event.readContext.t).toEqual({
    kind: 'unknown',
    reason: 'author-story-time-unspecified',
  });
  expect(commandOriginal.data.event.readContext.pov).toEqual({ kind: 'author' });
  const current = await f.current(),
    choices = await f.host.readCharacters(current, { signal: new AbortController().signal });
  expect(choices.characters).toHaveLength(2);
  expect(choices.unmappedCharacters).toEqual([]);
  const a = choices.characters.find((item) => item.card.id === 'a'),
    b = choices.characters.find((item) => item.card.id === 'b');
  if (!a || !b) throw new Error('native admitted mappings unavailable');
  expect(a.nodeId).not.toBe(a.card.id);
  expect(b.nodeId).not.toBe(b.card.id);
  const applied = await f.host.writes.apply({
    operationId: 'first-edge',
    context: current,
    expectedSemanticRevision: 5,
    authority: { kind: 'user', actionId: 'first-relation' },
    delta: {
      op: 'add-edge',
      edge: {
        id: 'first',
        from: a.nodeId,
        to: b.nodeId,
        relationType: 'family',
        actuality: 'established',
        locked: false,
        sourceRefs: [],
      },
    },
  });
  if (applied.status !== 'applied' || !applied.undoToken)
    throw new Error('expected actual first relation');
  expect(
    await f.host.writes.undo({
      operationId: 'undo-first-edge',
      projectId: f.projectId,
      originalOperationId: 'first-edge',
      expectedSemanticRevision: 6,
      undoToken: applied.undoToken,
      authority: { kind: 'user', actionId: 'undo-edge-only' },
    }),
  ).toMatchObject({ status: 'applied', semanticRevision: 7 });
  expect(f.state().graph.edges).toEqual([]);
  expect(f.state().graph.nodes.map((node) => node.id)).toEqual([a.nodeId, b.nodeId]);
  await f.cold();
  expect(await f.host.characterAdmission.admit(admission)).toMatchObject({
    status: 'applied',
    semanticRevision: 5,
  });
  expect(f.state().graph.nodes).toHaveLength(2);
  expect((await f.host.readRecovery()).operations).toHaveLength(2);
});

/** Normal public project initialization omits outline data. This real native
 * fixture uses the same minimal document and canonical storage; no read context
 * or positive producer/authority port is supplied by the test. */
async function normalFirstUseFixture(declaredEmptyOutline = false) {
  environment.home = mkdtempSync(path.join(tmpdir(), 'graph-normal-first-use-'));
  homes.push(environment.home);
  mkdirSync(path.join(environment.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const projectPath = path.join(environment.home, 'project');
  mkdirSync(projectPath);
  allowPath(projectPath);
  const document = createEmptyProjectDocument('Normal Graph first use', 'novel');
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
  });
  document.meta.project_id = projectId;
  if (declaredEmptyOutline) document.episode_outlines = [];
  saveProject(projectPath, document);
  const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const runtime = await openClosurePiDurableRuntime({
    dbPath,
    openMode: 'create',
    ownerId: 'graph-normal-first-use',
    actor: 'graph-author',
    projectPath,
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  });
  runtimes.add(runtime);
  let current = true;
  const host = installCharacterGraphNativeHost({
    runtime,
    actor: 'graph-author',
    projectId,
    capture: {
      projectPath,
      assertCurrent() {
        if (!current) throw new Error('normal-first-use-owner-revoked');
      },
    },
  });
  return {
    document,
    projectPath,
    projectId,
    runtime,
    host,
    revoke() {
      current = false;
    },
  };
}

it('normal first use returns the semantic missing-outline state then bootstraps after real initialization', async () => {
  const f = await normalFirstUseFixture();
  expect(f.document.episode_outlines).toBeUndefined();
  expect(await f.host.bootstrap('authored', { signal: new AbortController().signal })).toEqual({
    status: 'unavailable',
    projectId: f.projectId,
    mode: 'authored',
    reason: 'author-plan-episode-unavailable',
  });
  const originals = () =>
    f.runtime.adapter.all<{ record: string }>(
      "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.character-graph-action'",
    );
  expect(await originals()).toEqual([]);
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  const initialized = projectDocumentSchema.parse({
    ...f.document,
    episode_outlines: [{ id: 'actual-outline-episode', index: 0, title: 'Actual outline' }],
    asset_cards: ['a', 'b'].map((id) => ({ id, name: id, type: 'character', status: 'active' })),
  });
  saveProject(f.projectPath, initialized);
  const opened = await f.host.bootstrap('authored', { signal: new AbortController().signal });
  if (opened.status !== 'available') throw new Error(opened.reason);
  expect(
    (
      await f.host.readCharacters(opened.context, { signal: new AbortController().signal })
    ).unmappedCharacters.map((card) => card.id),
  ).toEqual(['a', 'b']);
  const records = await originals();
  expect(records).toHaveLength(1);
  expect(JSON.parse(String(records[0].record)).data.event.targetEpisodeId).toBe(
    'actual-outline-episode',
  );
  f.revoke();
  await expect(
    f.host.bootstrap('authored', { signal: new AbortController().signal }),
  ).rejects.toThrow('normal-first-use-owner-revoked');
});

it('normal first use preserves the explicitly declared empty whole-work native author plan', async () => {
  const f = await normalFirstUseFixture(true);
  const opened = await f.host.bootstrap('authored', { signal: new AbortController().signal });
  if (opened.status !== 'available') throw new Error(opened.reason);
  expect(opened.options.horizons[0].value).toEqual({ kind: 'whole-book-author-plan' });
  expect(opened.options.times[0].value).toEqual({
    kind: 'unknown',
    reason: 'author-story-time-unspecified',
  });
  expect(opened.options.viewpoints[0].value).toEqual({ kind: 'author' });
  const records = await f.runtime.adapter.all<{ record: string }>(
    "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.character-graph-action'",
  );
  expect(records).toHaveLength(1);
  expect(JSON.parse(String(records[0].record)).data.event.targetEpisodeId).toBeUndefined();
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
});

it('synchronously keeps closure_relation current across 6 consecutive edge saves, layout saves, and external edits without stale query failures', async () => {
  const f = await fixture(false, true);
  // Seed 4 character cards matching the U2-A reproduction (focus + 3+ partners) without calling reindexRelationGraph manually.
  await withProjectLock(f.root, () => {
    const state = f.state();
    state.document.asset_cards = [
      {
        id: 'card-teio',
        name: '东海帝皇',
        type: 'character',
        summary: '',
        status: 'draft',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
      {
        id: 'card-rudolf',
        name: '鲁道夫象征',
        type: 'character',
        summary: '',
        status: 'draft',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
      {
        id: 'card-mcqueen',
        name: '目白麦昆',
        type: 'character',
        summary: '',
        status: 'draft',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
      {
        id: 'card-vespera',
        name: '维斯佩拉',
        type: 'character',
        summary: '',
        status: 'draft',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ];
    saveProject(f.root, state.document);
  });

  const signal = () => new AbortController().signal;
  const boot0 = await f.host.bootstrap('authored', { signal: signal() });
  if (boot0.status !== 'available') throw new Error(boot0.reason);

  const admitRes = await f.host.characterAdmission.admit({
    operationId: 'u2-admit-4',
    context: boot0.context,
    expectedSemanticRevision: boot0.context.semanticRevision,
    authority: { kind: 'user', actionId: 'u2-admit-4' },
    assetCardIds: ['card-teio', 'card-rudolf', 'card-mcqueen', 'card-vespera'],
  });
  expect(admitRes).toMatchObject({
    status: 'applied',
    semanticRevision: boot0.context.semanticRevision + 1,
  });

  const boot1 = await f.host.bootstrap('authored', { signal: signal() });
  if (boot1.status !== 'available') throw new Error(boot1.reason);
  const choices = await f.host.readCharacters(boot1.context, { signal: signal() });
  const nodeOf = (cardId: string) => {
    const found = choices.characters.find((item) => item.card.id === cardId);
    if (!found) throw new Error(`missing node for ${cardId}`);
    return found.nodeId;
  };
  const teio = nodeOf('card-teio');
  const rudolf = nodeOf('card-rudolf');
  const mcqueen = nodeOf('card-mcqueen');
  const vespera = nodeOf('card-vespera');

  const specs = [
    {
      id: 'e1',
      from: teio,
      to: rudolf,
      relationType: 'custom' as const,
      label: '最憧憬的皇帝前辈',
      actuality: 'established' as const,
    },
    {
      id: 'e2',
      from: teio,
      to: mcqueen,
      relationType: 'rivalry' as const,
      label: '赛场宿敌兼挚友',
      actuality: 'established' as const,
    },
    {
      id: 'e3',
      from: teio,
      to: vespera,
      relationType: 'custom' as const,
      label: '蚀界执事死敌',
      actuality: 'established' as const,
    },
    {
      id: 'e4',
      from: rudolf,
      to: teio,
      relationType: 'mentor' as const,
      label: '暗中守护者',
      actuality: 'established' as const,
    },
    {
      id: 'e5',
      from: mcqueen,
      to: vespera,
      relationType: 'alliance' as const,
      label: '试探对峙',
      actuality: 'planned' as const,
    },
    {
      id: 'e6',
      from: vespera,
      to: teio,
      relationType: 'secret' as const,
      label: '左后踝针对布阵',
      actuality: 'established' as const,
    },
  ];

  let expectedEdges = 0;
  for (const spec of specs) {
    const bootBefore = await f.host.bootstrap('authored', { signal: signal() });
    if (bootBefore.status !== 'available') throw new Error(bootBefore.reason);
    const applied = await f.host.writes.apply({
      operationId: `u2-add-${spec.id}`,
      context: bootBefore.context,
      expectedSemanticRevision: bootBefore.context.semanticRevision,
      authority: { kind: 'user', actionId: `u2-add-${spec.id}` },
      delta: { op: 'add-edge', edge: { ...spec, locked: false, sourceRefs: [] } },
    });
    expect(applied).toMatchObject({
      status: 'applied',
      semanticRevision: bootBefore.context.semanticRevision + 1,
    });
    expectedEdges += 1;

    // Immediately bootstrap + query (mirroring CharacterGraphPanel post-save refresh with 0ms delay, no watcher!).
    const bootAfter = await f.host.bootstrap('authored', { signal: signal() });
    if (bootAfter.status !== 'available') throw new Error(bootAfter.reason);
    const queried = await f.host.producer.query(
      {
        requestId: `u2-query-after-${spec.id}`,
        context: bootAfter.context,
        focusNodeIds: [teio],
        direction: 'both',
        budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
      },
      { signal: signal() },
    );
    expect(queried.completeness).toBe('complete');
    expect(queried.edges).toHaveLength(expectedEdges);
    expect(queried.edges.map((e) => e.id)).toContain(spec.id);
  }

  // Saving layout rewrites project.yaml; immediate bootstrap + query must remain 100% healthy.
  const layoutSaved = await f.host.writes.saveLayout({
    operationId: 'u2-layout-1',
    projectId: f.projectId,
    expectedLayoutRevision: 0,
    delta: { positions: { [teio]: { x: 100, y: 120, pinned: true } } },
  });
  expect(layoutSaved).toMatchObject({ status: 'saved', layoutRevision: 1 });
  const bootAfterLayout = await f.host.bootstrap('authored', { signal: signal() });
  if (bootAfterLayout.status !== 'available') throw new Error(bootAfterLayout.reason);
  const queriedAfterLayout = await f.host.producer.query(
    {
      requestId: 'u2-query-after-layout',
      context: bootAfterLayout.context,
      focusNodeIds: [teio],
      direction: 'both',
      budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
    },
    { signal: signal() },
  );
  expect(queriedAfterLayout.completeness).toBe('complete');
  expect(queriedAfterLayout.edges).toHaveLength(6);

  // External project.yaml edit (e.g. Overview/Outline save) before watcher debounce -> bootstrap catches up closure_relation.
  await withProjectLock(f.root, () => {
    const state = f.state();
    state.document.meta.logline = 'Updated outside character graph';
    saveProject(f.root, state.document);
  });
  const bootAfterExternal = await f.host.bootstrap('authored', { signal: signal() });
  if (bootAfterExternal.status !== 'available') throw new Error(bootAfterExternal.reason);
  const queriedAfterExternal = await f.host.producer.query(
    {
      requestId: 'u2-query-after-external',
      context: bootAfterExternal.context,
      focusNodeIds: [teio],
      direction: 'both',
      budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
    },
    { signal: signal() },
  );
  expect(queriedAfterExternal.completeness).toBe('complete');
  expect(queriedAfterExternal.edges).toHaveLength(6);
});

it('skips closure_relation index writes during authored bootstrap for SHOWCASE_SANDBOX_PROJECT_ID', async () => {
  environment.home = mkdtempSync(path.join(tmpdir(), 'graph-native-showcase-'));
  homes.push(environment.home);
  mkdirSync(path.join(environment.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = mkdtempSync(path.join(environment.home, 'showcase-'));
  allowPath(root);
  const document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Showcase demo'),
    episode_outlines: [{ id: 'ep-one', index: 0, title: 'First' }],
    asset_cards: ['a', 'b'].map((id) => ({
      id,
      name: id,
      type: 'character',
      summary: '',
      status: 'active',
    })),
    relationship_graph: {
      version: 1,
      nodes: ['a', 'b'].map((id) => ({
        id: `node-${id}`,
        assetCardId: id,
        label: id,
        type: 'character',
      })),
      edges: [
        { id: 'demo-edge', from: 'node-a', to: 'node-b', relationType: 'alliance', label: 'demo' },
      ],
    },
  });
  saveProject(root, document);
  const now = new Date().toISOString();
  registerEphemeralShowcaseProject({
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    name: document.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
    identityBackfillPending: false,
    createdAt: now,
    updatedAt: now,
  });
  const runtimeOptions = {
    dbPath: path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    openMode: 'create' as const,
    ownerId: 'graph-showcase-owner',
    actor: 'graph-showcase',
    projectPath: root,
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  };
  mkdirSync(path.dirname(runtimeOptions.dbPath), { recursive: true });
  const runtime = await openClosurePiDurableRuntime(runtimeOptions);
  runtimes.add(runtime);
  try {
    const host = installCharacterGraphNativeHost({
      runtime,
      actor: runtimeOptions.actor,
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      capture: { projectPath: root, assertCurrent() {} },
    });
    const signal = () => new AbortController().signal;
    const boot = await host.bootstrap('authored', { signal: signal() });
    if (boot.status !== 'available') throw new Error(boot.reason);
    const rowCount = getDb()
      .prepare('SELECT COUNT(*) AS cnt FROM closure_relation WHERE project_id = ?')
      .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number };
    expect(rowCount.cnt).toBe(0);

    const queried = await host.producer.query(
      {
        requestId: 'showcase-query-1',
        context: boot.context,
        focusNodeIds: ['node-a'],
        direction: 'both',
        budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
      },
      { signal: signal() },
    );
    expect(queried.completeness).toBe('complete');
    expect(queried.edges.map((e) => e.id)).toEqual(['demo-edge']);
  } finally {
    clearEphemeralShowcaseProject();
  }
});
