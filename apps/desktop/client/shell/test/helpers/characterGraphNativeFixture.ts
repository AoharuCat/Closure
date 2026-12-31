import path from 'node:path';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  assetCardTypeSchema,
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { GraphSemanticCommand } from '@closure/shared-contracts/contracts/character-graph';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  createEmptyProjectDocument,
  saveProject,
  upgradeNarrativeDomainProject,
} from '../../main/sync';
import { reindexRelationGraph } from '../../main/db/relationIndexer';
import { readCharacterGraphWriteState } from '../../main/characterGraph/commands';
import { installCharacterGraphNativeHost } from '../../main/characterGraph/nativeOwner';
import {
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  parseNativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import { readNativeChapterSourceReceiptsInTx } from '../../main/runtime/nativeChapterSourceReceipt';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from '../piDurable/piDurableFixture';

export async function createCharacterGraphNativeFixture(
  env: { home: string },
  homes: string[],
  runtimes: Set<ClosurePiDurableRuntime>,
  keepHome = false,
  noNodes = false,
  allCardTypes = false,
) {
  if (!keepHome) {
    env.home = mkdtempSync(path.join(tmpdir(), 'graph-native-owner-'));
    homes.push(env.home);
    mkdirSync(path.join(env.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  }
  const root = mkdtempSync(path.join(env.home, 'project-'));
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
  if (allCardTypes) {
    await withProjectLock(root, () => {
      document = upgradeNarrativeDomainProject(root, () => {
        if (!isProjectLockHeld(root)) throw new Error('fixture-lock-missing');
      })!;
    });
  }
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
