import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { StudioMediaAsset } from '@closure/shared-contracts/contracts/image-studio';
import type { GraphContext } from '@closure/shared-contracts/contracts/character-graph';

const external = vi.hoisted(() => ({ home: '', decoded: false, decode: vi.fn() }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => external.home,
    default: { ...actual, homedir: () => external.home },
  };
});
// Electron's native decoder is the only image boundary replaced in this fixture.
// Main MIME sniffing, managed state, ordinary/bounded reads and safe FD/hash
// checks remain real. This does not claim a real Electron GUI decoder/App run.
vi.mock('electron', () => ({
  app: { getPath: () => external.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => {
      external.decode(bytes);
      external.decoded = true;
      return { isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) };
    },
  },
}));

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { reindexRelationGraph } from '../main/db/relationIndexer';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { publishWorldGeneration, upsertWorldSubject } from '../main/db/worldStateRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { CHARACTER_GRAPH_LIMITS } from '../main/characterGraph/context';
import {
  CHARACTER_GRAPH_ACTION_KIND,
  installCharacterGraphNativeHost,
} from '../main/characterGraph/nativeOwner';
import * as studioFiles from '@closure/media-research/imageStudio/imageStudioFiles';
import * as imageSource from '../main/fs/imageAssetSource';
import { STUDIO_STATE_RELATIVE, type StudioState } from '@closure/media-research/imageStudio/store';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from './piDurable/piDurableFixture';
import { rmBestEffort } from './rmBestEffort';

let runtime: ClosurePiDurableRuntime | undefined, root: string | undefined;
const signal = () => new AbortController().signal;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  if (root) revokePath(root);
  closeDb();
  resetSqliteVecState();
  vi.restoreAllMocks();
  if (external.home) rmBestEffort(external.home);
  external.decode.mockClear();
  external.decoded = false;
});

/** Existing native owner/selected-read fixture pattern. No read context or
 * positive Graph port is constructed by the test; native author actions issue it. */
async function fixture(history = false) {
  external.home = mkdtempSync(path.join(tmpdir(), 'graph-avatar-native-'));
  mkdirSync(path.join(external.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  root = path.join(external.home, 'project');
  allowPath(root);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  const projectPath = root;
  const document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Avatar native owner'),
    episode_outlines: history
      ? [
          { id: 'ep-a', index: 0, title: 'A' },
          { id: 'ep-b', index: 1, title: 'B' },
        ]
      : [],
    novel: {
      chapters: history
        ? ['a', 'b'].map((id, index) => ({
            id: `ch-${id}`,
            title: id,
            sort_order: index,
            sections: [{ id: `s-${id}`, sort_order: 0, content_file: `chapters/ch-${id}.md` }],
          }))
        : [],
    },
    asset_cards: ['a', 'b'].map((id) => ({ id, name: id, type: 'character', status: 'active' })),
    relationship_graph: {
      version: 1,
      nodes: ['a', 'b'].map((id) => ({
        id: `node-${id}`,
        assetCardId: id,
        label: id,
        type: 'character',
      })),
      edges: [{ id: 'peer', from: 'node-a', to: 'node-b', relationType: 'alliance' }],
    },
  });
  saveProject(projectPath, document);
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
  });
  reindexRelationGraph(document.relationship_graph, projectId);
  if (history) {
    for (const id of ['a', 'b']) {
      writeFileSync(path.join(projectPath, `chapters/ch-${id}.md`), `Actual chapter ${id}.`);
      upsertWorldSubject(projectId, {
        id: `world-${id}`,
        type: 'character',
        sourceCardId: id,
        firstSeenStoryTime: 0,
      });
    }
    const source = observeSourceLive(projectPath, {
      work: { namespace: 'project', registryId: projectId, workId: document.meta.id },
      domain: 'chapter-file',
      sourceId: 'ch-a',
    });
    if (!source.ok) throw new Error(source.message);
    publishWorldGeneration(
      projectId,
      'ep-a',
      [
        {
          slice: { id: 'record-one', episodeId: 'ep-a', storyTime: 1, title: 'Source' },
          subjects: [],
          patches: (['relational', 'cognitive'] as const).map((axis) => ({
            subjectId: 'world-a',
            path: '/peer',
            op: 'replace' as const,
            value: 'subject://world-b',
            axis,
          })),
        },
      ],
      {
        physical: { outcome: 'succeeded' },
        cognitive: { outcome: 'succeeded' },
        emotional: { outcome: 'succeeded' },
        relational: { outcome: 'succeeded' },
        factional: { outcome: 'succeeded' },
      },
      { basis: { sourceRefs: [source.observation.ref] } },
    );
  }
  const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  runtime = await openClosurePiDurableRuntime({
    dbPath,
    openMode: 'create',
    ownerId: 'avatar-native-owner',
    actor: 'graph-author',
    projectPath,
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  });
  let atOwnerAfterDecode: (() => void) | undefined;
  const host = installCharacterGraphNativeHost({
    runtime,
    projectId,
    actor: 'graph-author',
    capture: {
      projectPath,
      assertCurrent() {
        if (external.decoded && atOwnerAfterDecode) {
          const effect = atOwnerAfterDecode;
          atOwnerAfterDecode = undefined;
          effect();
        }
      },
    },
  });
  const context = await host.producer.resolveContext(projectId, 'authored', { signal: signal() });
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFksAAAAASUVORK5CYII=',
    'base64',
  );
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const media: StudioMediaAsset = {
    assetId: 'native-avatar',
    version: 1,
    novelId: document.meta.id,
    registryId: projectId,
    relativePath: `assets/images/studio-${sha256}.png`,
    sha256,
    mimeType: 'image/png',
    width: 1,
    height: 1,
    provenance: {
      kind: 'import',
      sourceName: 'one-pixel.png',
      receivedAt: '2026-11-03T00:00:00.000Z',
      upstreamVersionId: null,
    },
    stage: 'bound',
    error: null,
  };
  const state: StudioState = {
    format: 1,
    novelId: document.meta.id,
    registryId: projectId,
    revision: 1,
    workbench: { version: 2, tabs: [], activeTabId: '' },
    versions: [],
    media: [media],
    uses: [
      {
        target: { kind: 'character-avatar', subjectId: 'a', slot: 'avatar' },
        assetId: media.assetId,
        revision: 3,
      },
    ],
  };
  const statePath = path.join(projectPath, STUDIO_STATE_RELATIVE),
    imagePath = path.join(projectPath, media.relativePath);
  const saveState = () => {
    mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state));
  };
  const saveMedia = () => {
    mkdirSync(path.dirname(imagePath), { recursive: true });
    writeFileSync(imagePath, bytes);
    saveState();
  };
  const query = (selected = context, maxWork = 1200) =>
    host.producer.query(
      {
        requestId: 'native-avatar-read',
        context: selected,
        focusNodeIds: [selected.mode === 'authored' ? 'node-a' : 'world-a'],
        direction: 'both',
        budget: { ...CHARACTER_GRAPH_LIMITS, maxWork },
      },
      { signal: signal() },
    );
  return {
    projectPath,
    projectId,
    document,
    host,
    context,
    state,
    media,
    statePath,
    imagePath,
    saveState,
    saveMedia,
    query,
    atOwnerAfterDecode(effect: () => void) {
      atOwnerAfterDecode = effect;
    },
    async select(mode: 'history' | 'belief'): Promise<GraphContext> {
      const initial = await host.readSelectionOptions({ mode }, { signal: signal() });
      const horizon = initial.horizons.find(
        (item) => item.episodeId === 'ep-b' && item.boundary === 'before-episode',
      )!;
      const options = await host.readSelectionOptions(
        { mode, horizonId: horizon.id },
        { signal: signal() },
      );
      const selected = await host.selectContext(
        {
          projectId,
          requestId: mode,
          mode,
          sourceRevision: options.sourceRevision,
          optionsRevision: options.optionsRevision,
          horizonId: horizon.id,
          timeId: options.times.find(
            (item) => item.kind === 'legacy-record-order' && item.ceiling === 1,
          )!.id,
          viewpointId: options.viewpoints.find(
            (item) => item.kind === 'reader' || item.cardId === 'a',
          )!.id,
        },
        { signal: signal() },
      );
      if (selected.status !== 'available') throw new Error(selected.reason);
      return selected.context;
    },
  };
}

it('mounts a real same-work avatar on the actual native author projection and meters its reads', async () => {
  const f = await fixture(),
    text = await f.query();
  f.saveMedia();
  const result = await f.query();
  expect(result.nodes.find((node) => node.assetCardId === 'a')?.avatar).toEqual({
    assetId: f.media.assetId,
    version: 1,
    useRevision: 3,
    relativePath: f.media.relativePath,
    sha256: f.media.sha256,
  });
  expect(result.nodes.find((node) => node.assetCardId === 'b')?.avatar).toBeUndefined();
  expect(result.edges).toEqual(text.edges);
  expect(external.decode).toHaveBeenCalled();
  expect(result.work.sourceReads).toBeGreaterThan(text.work.sourceReads);
  const total = Object.values(result.work).reduce((sum, count) => sum + count, 0);
  expect(total).toBeLessThanOrEqual(1200);
  await expect(f.query(f.context, total - 1)).rejects.toThrow('character-graph-work-budget');
  const native = await runtime!.adapter.transactionSyncQueued((tx) => ({
    originals: tx.allSync(
      "SELECT 1 FROM entries WHERE json_extract(record,'$.kind')=? AND json_extract(record,'$.data.event.kind')='author-read'",
      CHARACTER_GRAPH_ACTION_KIND,
    ),
    models: tx.allSync('SELECT 1 FROM closure_pi_attempts'),
  }));
  expect(native.originals.length).toBeGreaterThan(0);
  expect(native.models).toHaveLength(0);
});

it('keeps the full text graph for foreign and missing optional media', async () => {
  const f = await fixture();
  f.saveMedia();
  f.state.media[0].registryId = '99999';
  f.saveState();
  const foreign = await f.query();
  expect(foreign.nodes).toHaveLength(2);
  expect(foreign.edges).toHaveLength(1);
  expect(foreign.nodes.every((node) => !node.avatar)).toBe(true);
  expect(external.decode).not.toHaveBeenCalled();
  f.state.media[0].registryId = f.projectId;
  f.saveState();
  unlinkSync(f.imagePath);
  const missing = await f.query();
  expect(missing.nodes).toHaveLength(2);
  expect(missing.edges).toEqual(foreign.edges);
  expect(missing.nodes.every((node) => !node.avatar)).toBe(true);
  expect(missing.diagnostics.some((item) => item.code === 'avatar-media-unavailable')).toBe(true);
});

it('refuses a changed Studio use snapshot during the final native owner await', async () => {
  const f = await fixture();
  f.saveMedia();
  f.atOwnerAfterDecode(() => {
    f.state.revision++;
    f.state.uses[0].revision++;
    f.saveState();
  });
  await expect(f.query()).rejects.toThrow('graph avatar use source changed');
});

it('preserves native original/source refusal after avatar reading', async () => {
  const f = await fixture();
  f.saveMedia();
  f.atOwnerAfterDecode(() => {
    f.document.meta.name = 'Changed during delivery';
    saveProject(f.projectPath, f.document);
  });
  await expect(f.query()).rejects.toThrow(/changed/);
});

it.each(['history', 'belief'] as const)(
  'performs zero current Studio/media/decoder reads for native %s',
  async (mode) => {
    const f = await fixture(true);
    f.saveMedia();
    const context = await f.select(mode);
    const stateReads = vi.spyOn(studioFiles, 'readBounded'),
      mediaReads = vi.spyOn(imageSource, 'readImageAssetFile');
    external.decode.mockClear();
    const result = await f.query(context);
    expect(result.edges).toHaveLength(1);
    expect(result.nodes).toHaveLength(2);
    expect(result.nodes.every((node) => !node.avatar)).toBe(true);
    expect(stateReads).not.toHaveBeenCalled();
    expect(mediaReads).not.toHaveBeenCalled();
    expect(external.decode).not.toHaveBeenCalled();
  },
);
