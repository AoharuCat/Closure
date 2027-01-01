import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { closeDb, getDb } from '@closure/storage-engine/db';
import * as vectors from '../main/db/vectorIntegration';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';
import {
  vectorPayloadKey,
  type VectorBinding,
  type VectorPayload,
} from '@closure/storage-engine/db/vectorStore';
import {
  createRecipe,
  describeEmbeddingRecipe,
} from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { rebuildRegisteredVectorSources, vectorRebuildDiagnostics } from '../main/db/vectorRebuild';
import { reconcileEmbeddingIndexOnStartup } from '../main/db/embeddingIndexReconcile';
import {
  isEmbeddingSweepInflight,
  waitForEmbeddingSweepIdle,
} from '@closure/storage-engine/db/embeddingSweepGate';
import { registerClosureCraftIpc } from '../main/ipc/closureCraftIpc';
import { testIpcHandler } from './vectorIntegration.electron';
import { rmBestEffort } from './rmBestEffort';
import { buildIdentityText } from '@closure/storage-engine/db/docSummary';

const fixture = vi.hoisted(() => ({
  home: (process.env.CRAFT_RECONCILE_EVIDENCE ?? process.env.TEMP!) + '/collection',
  serial: 0,
}));
const sourceIo = vi.hoisted(() => ({
  openFiles: new Map<number, string>(),
  readFileCalls: 0,
  chapterReads: 0,
  opened: 0,
  closed: 0,
  openedTargets: [] as string[],
  closedTargets: [] as string[],
  afterFileRead: undefined as undefined | ((target: string, count: number) => void),
  afterChapterRead: undefined as undefined | ((target: string, count: number) => void),
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      sourceIo.openFiles.set(fd, String(args[0]));
      sourceIo.opened++;
      sourceIo.openedTargets.push(String(args[0]));
      return fd;
    },
    closeSync: (fd: number) => {
      const target = sourceIo.openFiles.get(fd);
      if (target) sourceIo.closedTargets.push(target);
      sourceIo.openFiles.delete(fd);
      sourceIo.closed++;
      return actual.closeSync(fd);
    },
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      const count = actual.readSync(...args);
      const target = sourceIo.openFiles.get(args[0]);
      if (target) {
        sourceIo.chapterReads++;
        sourceIo.afterChapterRead?.(target, sourceIo.chapterReads);
      }
      return count;
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const bytes = actual.readFileSync(...args);
      const target =
        typeof args[0] === 'number' ? sourceIo.openFiles.get(args[0]) : String(args[0]);
      if (target) {
        sourceIo.readFileCalls++;
        sourceIo.afterFileRead?.(target, sourceIo.readFileCalls);
      }
      return bytes;
    },
  };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const overridden = { ...actual, homedir: () => fixture.home };
  return { ...overridden, default: overridden };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));

const craftId = 'continuity';
let directory: string;
let file: string;
let calls: string[];
let unloads: number;
let pending: vectors.TargetVectorGeneration | undefined;
let resourcesDescriptor: PropertyDescriptor | undefined;
const cases = [
  'incremental preserves complete healthy persisted craft after cold owner restore',
  'explicit global force republishes through the real writer',
  'manual craft IPC keeps its default forced rebuild',
  'incremental repairs missing native body payload',
  'incremental repairs missing native identity payload',
  'incremental repairs changed source and identity input',
  'incremental repairs same-dimension recipe changes',
  'incremental repairs syntactically malformed derived source JSON',
  'bundled relocation preserves complete historical proof and payloads',
  'bundled relocation repairs changed current content',
  'bundled relocation rejects missing current content',
  'bundled relocation respects a current user override',
];
const materialGap = [
  { scope: 'global/material-originals', reason: 'Error: global-material-owner-unavailable' },
];
type PayloadRow = {
  payload_key: string;
  binding_json: string;
  payload_json: string;
  source_json: string;
  owner_hash: string | null;
  retired: number;
  effect_error: string | null;
};
function recipe(tag = 'a') {
  return createRecipe({
    mode: 'local',
    selectionRevision: 'synthetic',
    dimension: 128,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      provider: 'cpu',
      nativePayloadSha256: tag.repeat(64),
    },
  });
}
function syntheticVector(text: string, tag: string): number[] {
  const digest = createHash('sha256')
    .update(tag + '\0' + text)
    .digest();
  return Array.from({ length: 128 }, (_, i) => (digest[i % digest.length]! - 128) / 128);
}
const float32Bytes = (vector: number[]) =>
  Buffer.from(new Float32Array(vector).buffer).toString('hex');
function owner(tag = 'a'): vectors.VectorIntegrationOwner {
  const selected = recipe(tag);
  return {
    directory,
    selectionRevision: `synthetic-${tag}`,
    resources: createLocalResources(),
    assertCurrent() {},
    async unload() {
      unloads++;
    },
    provider: {
      descriptor: describeEmbeddingRecipe(selected),
      async embed(context, inputs) {
        // Synthetic deterministic in-process vectors; no model, HTTP or quality/cost claim.
        const output = inputs.map((input) => {
          if (input.kind !== 'document') throw new Error('test/document-only');
          calls.push(input.text);
          return syntheticVector(input.text, tag);
        });
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe: selected,
          vectors: output,
        };
      },
    },
  };
}
function rows(): PayloadRow[] {
  return getDb()
    .prepare('SELECT * FROM closure_vector_payload WHERE entry_id=? ORDER BY payload_key')
    .all(craftId) as PayloadRow[];
}
async function snapshot() {
  const persisted = rows();
  const native = [];
  for (const row of persisted.filter((row) => !row.retired && row.owner_hash !== null)) {
    const binding = JSON.parse(row.binding_json) as VectorBinding;
    const payload = JSON.parse(row.payload_json) as VectorPayload;
    expect(vectorPayloadKey(binding, payload)).toBe(row.payload_key);
    const store = await SqliteVecVectorStore.open(directory, binding, 'open');
    try {
      const record = (await store.get([row.payload_key])).get(row.payload_key);
      expect(record).toBeDefined();
      expect(record!.payload).toEqual(payload);
      expect(record!.vector).toHaveLength(binding.dimension);
      const bytes = float32Bytes(record!.vector);
      native.push({ key: row.payload_key, binding, payload: record!.payload, float32: bytes });
    } finally {
      store.close();
    }
  }
  expect(native.map((row) => row.payload.vectorKind).sort()).toEqual(['body', 'identity']);
  expect(native.every((row) => row.float32.length === 128 * 4 * 2)).toBe(true);
  return {
    entry: getDb().prepare('SELECT * FROM closure_craft_entry WHERE craft_id=?').get(craftId),
    rows: persisted,
    native,
    source: readFileSync(file, 'utf8'),
  };
}
function bytesByKind(image: Awaited<ReturnType<typeof snapshot>>) {
  return Object.fromEntries(image.native.map((row) => [row.payload.vectorKind, row.float32]));
}
async function seedChapterEntry(entryId = 'project:chapter:cancel') {
  const projectPath = path.join(fixture.home, 'cancel-project');
  const chapterId = 'cancel-chapter';
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(projectPath, 'chapters', chapterId + '.md'),
    '# Cancellation\n' + 'actual chapter bytes for the real chunked source read\n'.repeat(1600),
  );
  const document = createEmptyProjectDocument('Cancellation source');
  document.novel = {
    chapters: [
      {
        id: chapterId,
        title: 'Cancellation',
        sort_order: 0,
        sections: [
          {
            id: 'cancel-section',
            sort_order: 0,
            content_file: path.posix.join('chapters', chapterId + '.md'),
          },
        ],
      },
    ],
    story_decisions: [],
  };
  saveProject(projectPath, document);
  const registration = (await import('@closure/storage-engine/db/projectRepository')).ensureProject(
    {
      name: 'Cancellation source',
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    },
  );
  const source = await vectors.captureVectorSource(registration.projectId, [
    { domain: 'chapter-file', sourceId: chapterId },
  ]);
  vectors.initVectorProjection(getDb());
  getDb()
    .prepare(`INSERT INTO closure_entry
    (entry_id, project_id, entry_type, source_kind, name, body_text, source_proof_json)
    VALUES (?, ?, 'chapter', 'chapter', ?, ?, ?)`)
    .run(entryId, registration.projectId, chapterId, 'chapter body', JSON.stringify(source));
  return {
    projectPath,
    chapterId,
    entryId,
    chapterFile: path.join(projectPath, 'chapters', chapterId + '.md'),
  };
}
async function incremental() {
  await reconcileEmbeddingIndexOnStartup();
  const report = vectorRebuildDiagnostics()!;
  expect(report.registeredWorks).toEqual([]);
  expect(report.attempted).toContain('global/craft-documents-and-all-card-statuses');
  // This craft-only fixture grants no global material parsing authority.
  expect(report.gaps).toEqual(materialGap);
  expect(report.payloads).toMatchObject({ current: 2, unpublished: 0, errors: 0 });
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(true);
}
beforeEach(async (context) => {
  resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const root = process.env.CRAFT_RECONCILE_EVIDENCE;
  fixture.home = root
    ? path.join(root, 'f' + ++fixture.serial)
    : mkdtempSync(path.join(tmpdir(), 'craft-incremental-'));
  directory = path.join(fixture.home, 'v');
  file = context.task.name.startsWith('bundled ')
    ? path.join(fixture.home, 'resources', 'craft-kb', craftId + '.md')
    : path.join(resolveClosureDataDir({ homedir: fixture.home }), 'craft-kb', craftId + '.md');
  calls = [];
  unloads = 0;
  sourceIo.openFiles.clear();
  sourceIo.readFileCalls = 0;
  sourceIo.chapterReads = 0;
  sourceIo.opened = 0;
  sourceIo.closed = 0;
  sourceIo.openedTargets.length = 0;
  sourceIo.closedTargets.length = 0;
  sourceIo.afterFileRead = undefined;
  sourceIo.afterChapterRead = undefined;
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.join(fixture.home, 'resources', 'craft-kb'), { recursive: true });
  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: path.join(fixture.home, 'resources'),
  });
  writeFileSync(
    file,
    '---\nid: continuity\ncraft_type: plot\nsummary: 线索回收\ntags: [线索]\n---\n# 雨巷\n灯笼照亮雨巷，线索在后段回收。\n',
  );
  getDb();
  pending = vectors.prepareTargetVectorGeneration(owner(), {
    projectIds: [],
    craftDocumentIds: [craftId],
    craftCardIds: [],
    maxSnapshotBytes: 32 * 1024 * 1024,
    maxPayloads: 4,
  });
  expect((await pending.ready).state).toBe('qualified');
  expect((await pending.activate()).activationCommitted).toBe(true);
  pending = undefined;
  expect(calls).toHaveLength(2);
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(true);
  // Real persisted generation from a target writer, followed by ordinary cold installation.
  await vectors.closeVectorIntegration();
  closeDb();
  vectors.installVectorIntegration(owner());
  expect(unloads).toBe(1);
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(true);
});
afterEach(async () => {
  try {
    try {
      if (pending && !pending.receipt.activationCommitted) await pending.dispose();
      pending = undefined;
      await vectors.closeVectorIntegration();
      expect(unloads).toBeGreaterThanOrEqual(2);
    } finally {
      closeDb();
      const require = createRequire(import.meta.url);
      writeFileSync(
        path.join(fixture.home, 'native-runtime.json'),
        JSON.stringify(
          {
            versions: process.versions,
            addons: Object.keys(require.cache).filter((file) => file.endsWith('.node')),
            sharedObjects: (process.report.getReport() as { sharedObjects: string[] })
              .sharedObjects,
            sqliteClosed: true,
            syntheticEmbedding: true,
          },
          null,
          2,
        ),
      );
    }
  } finally {
    try {
      if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
      else Reflect.deleteProperty(process, 'resourcesPath');
      expect(Object.getOwnPropertyDescriptor(process, 'resourcesPath')).toEqual(
        resourcesDescriptor,
      );
    } finally {
      if (!process.env.CRAFT_RECONCILE_EVIDENCE) rmBestEffort(fixture.home);
    }
  }
});
it(cases[0]!, async () => {
  const before = await snapshot();
  await incremental();
  const after = await snapshot();
  writeFileSync(
    path.join(fixture.home, 'healthy-comparison.json'),
    JSON.stringify({ before, after }, null, 2),
  );
  expect(after).toEqual(before);
  expect(calls).toHaveLength(2);
});
async function expectForced(work: () => Promise<unknown>) {
  const before = await snapshot();
  await work();
  const after = await snapshot();
  expect(after.native.map((row) => row.binding.generation)).not.toEqual(
    before.native.map((row) => row.binding.generation),
  );
  expect(after.native.map((row) => row.key)).not.toEqual(before.native.map((row) => row.key));
  expect(
    after.rows.filter(
      (row) => !row.retired && before.native.some((old) => old.key === row.payload_key),
    ),
  ).toHaveLength(0);
  expect(bytesByKind(after)).toEqual(bytesByKind(before));
  expect(after.source).toBe(before.source);
  expect(calls).toHaveLength(2); // Existing force path may reuse same-input vector bytes.
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(true);
  writeFileSync(
    path.join(fixture.home, 'forced-comparison.json'),
    JSON.stringify({ before, after }, null, 2),
  );
}
it(cases[1]!, async () => {
  await expectForced(async () => {
    const result = await rebuildRegisteredVectorSources({ force: true });
    expect(result.gaps).toEqual(materialGap);
  });
});
it(cases[2]!, async () => {
  registerClosureCraftIpc();
  const mainFrame = { isDestroyed: () => false };
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  await expectForced(async () => {
    const result = await testIpcHandler('closure:rebuild-craft-kb')(mainEvent);
    expect(result).toMatchObject({ ok: true, reindexed: 0 });
    expect(isEmbeddingSweepInflight()).toBe(true);
    await waitForEmbeddingSweepIdle();
    expect(isEmbeddingSweepInflight()).toBe(false);
  });
});
for (const [index, kind] of ['body', 'identity'].entries()) {
  it(cases[index + 3]!, async () => {
    const before = await snapshot();
    const missing = before.native.find((row) => row.payload.vectorKind === kind)!;
    const store = await SqliteVecVectorStore.open(directory, missing.binding, 'open');
    try {
      await store.remove([missing.key]);
      expect((await store.get([missing.key])).size).toBe(0);
    } finally {
      store.close();
    }
    expect(
      await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
    ).toBe(false);
    await incremental();
    const after = await snapshot();
    expect(after.source).toBe(before.source);
    expect(bytesByKind(after)).toEqual(bytesByKind(before));
    expect(calls.length).toBeGreaterThan(2);
  });
}
it(cases[5]!, async () => {
  const before = await snapshot();
  writeFileSync(
    file,
    before.source.replace('线索回收', '星港伏笔').replace('灯笼照亮雨巷', '星港大门开启'),
  );
  await incremental();
  const after = await snapshot();
  expect(after.entry).toMatchObject({
    body_text: expect.stringContaining('星港大门开启'),
    summary_text: '星港伏笔',
  });
  expect(after.native.map((row) => row.key)).not.toEqual(before.native.map((row) => row.key));
  expect(bytesByKind(after)).not.toEqual(bytesByKind(before));
  expect(calls).toHaveLength(4);
});
it(cases[6]!, async () => {
  const before = await snapshot();
  await vectors.closeVectorIntegration();
  vectors.installVectorIntegration(owner('b'));
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(false);
  await incremental();
  const after = await snapshot();
  expect(after.native.map((row) => row.binding.spaceId)).not.toEqual(
    before.native.map((row) => row.binding.spaceId),
  );
  expect(after.native.every((row) => row.binding.dimension === 128)).toBe(true);
  expect(after.source).toBe(before.source);
  expect(calls).toHaveLength(4);
  const entry = after.entry as {
    body_text: string;
    name: string;
    craft_type: string;
    summary_text: string;
  };
  const expected = {
    body: float32Bytes(syntheticVector(entry.body_text, 'b')),
    identity: float32Bytes(
      syntheticVector(buildIdentityText(entry.name, entry.craft_type, entry.summary_text), 'b'),
    ),
  };
  expect(bytesByKind(after)).toEqual(expected);
  for (const kind of ['body', 'identity'])
    expect(bytesByKind(after)[kind]).not.toBe(bytesByKind(before)[kind]);
});
it(cases[7]!, async () => {
  const before = await snapshot();
  const body = before.native.find((row) => row.payload.vectorKind === 'body')!;
  getDb()
    .prepare('UPDATE closure_vector_payload SET source_json=? WHERE payload_key=?')
    .run('{', body.key);
  await incremental();
  const after = await snapshot();
  expect(bytesByKind(after)).toEqual(bytesByKind(before));
  expect(after.source).toBe(before.source);
  for (const row of after.rows.filter((row) => !row.retired)) {
    expect(JSON.parse(row.source_json).original).toMatchObject({
      kind: 'file',
      sourceKind: 'user',
      craftId,
    });
  }
  expect(calls).toHaveLength(2);
});
function relocateBundled() {
  const oldFile = file,
    oldResources = process.resourcesPath;
  const content = readFileSync(oldFile, 'utf8');
  const resources = path.join(fixture.home, 'B');
  file = path.join(resources, 'craft-kb', craftId + '.md');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources,
  });
  unlinkSync(oldFile);
  rmdirSync(path.dirname(oldFile));
  rmdirSync(oldResources);
  expect(existsSync(oldResources)).toBe(false);
}
it(cases[8]!, async () => {
  const before = await snapshot();
  expect(before.entry).toMatchObject({ source_kind: 'bundled' });
  relocateBundled();
  expect(await vectors.qualifyWriterEntries('craft', [craftId])).toEqual([craftId]);
  await incremental();
  const after = await snapshot();
  writeFileSync(
    path.join(fixture.home, 'bundled-comparison.json'),
    JSON.stringify({ before, after }, null, 2),
  );
  expect(after).toEqual(before);
  expect(calls).toHaveLength(2);
});
it(cases[9]!, async () => {
  const before = await snapshot();
  relocateBundled();
  writeFileSync(
    file,
    before.source.replace('线索回收', '星港伏笔').replace('灯笼照亮雨巷', '星港大门开启'),
  );
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(false);
  expect(await vectors.qualifyWriterEntries('craft', [craftId])).toEqual([]);
  await incremental();
  const after = await snapshot();
  expect(after.entry).toMatchObject({
    source_kind: 'bundled',
    body_text: expect.stringContaining('星港大门开启'),
  });
  expect(after.native.map((row) => row.key)).not.toEqual(before.native.map((row) => row.key));
  for (const kind of ['body', 'identity'])
    expect(bytesByKind(after)[kind]).not.toBe(bytesByKind(before)[kind]);
  expect(calls).toHaveLength(4);
});
it(cases[10]!, async () => {
  relocateBundled();
  unlinkSync(file);
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(false);
  expect(await vectors.qualifyWriterEntries('craft', [craftId])).toEqual([]);
  await reconcileEmbeddingIndexOnStartup();
  expect(
    getDb().prepare('SELECT * FROM closure_craft_entry WHERE craft_id=?').get(craftId),
  ).toBeUndefined();
  expect(rows().filter((row) => !row.retired)).toHaveLength(0);
  expect(vectorRebuildDiagnostics()!.gaps).toEqual(materialGap);
  expect(calls).toHaveLength(2);
});
it(cases[11]!, async () => {
  const before = await snapshot();
  relocateBundled();
  const userFile = path.join(
    resolveClosureDataDir({ homedir: fixture.home }),
    'craft-kb',
    craftId + '.md',
  );
  mkdirSync(path.dirname(userFile), { recursive: true });
  writeFileSync(userFile, before.source);
  expect(
    await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
  ).toBe(false);
  expect(await vectors.qualifyWriterEntries('craft', [craftId])).toEqual([]);
  await incremental();
  const after = await snapshot();
  expect(after.entry).toMatchObject({ source_kind: 'user' });
  for (const row of after.rows.filter((row) => !row.retired)) {
    expect(JSON.parse(row.source_json).original).toMatchObject({
      sourceKind: 'user',
      root: path.dirname(userFile),
    });
  }
  expect(after.native.map((row) => row.key)).not.toEqual(before.native.map((row) => row.key));
  expect(bytesByKind(after)).toEqual(bytesByKind(before));
  expect(calls).toHaveLength(2);
});

it('caller pre-abort rejects empty qualification and search fast paths with the exact reason', async () => {
  const reason = { kind: 'caller-pre-abort' };
  const controller = new AbortController();
  controller.abort(reason);
  sourceIo.readFileCalls = 0;
  sourceIo.chapterReads = 0;
  await expect(vectors.qualifyWriterEntries('craft', [], controller.signal)).rejects.toBe(reason);
  await expect(
    vectors.searchWriterVectors('', 'craft', [], 10, { signal: controller.signal }),
  ).rejects.toBe(reason);
  expect(sourceIo.readFileCalls).toBe(0);
  expect(sourceIo.chapterReads).toBe(0);
});

it('real chapter chunk abort rejects qualification with the exact reason and closes the descriptor', async () => {
  const source = await seedChapterEntry();
  const reason = { kind: 'caller-chapter-abort' };
  const controller = new AbortController();
  sourceIo.chapterReads = 0;
  sourceIo.opened = 0;
  sourceIo.closed = 0;
  sourceIo.openedTargets.length = 0;
  sourceIo.closedTargets.length = 0;
  let actualChapterReads = 0;
  // Touch mtime inside the racy-write guard window so chapterBytesStatCache cannot skip the real FD read.
  const now = new Date();
  utimesSync(source.chapterFile, now, now);
  sourceIo.afterChapterRead = (target) => {
    if (path.resolve(target) === path.resolve(source.chapterFile) && ++actualChapterReads === 1)
      controller.abort(reason);
  };
  await expect(
    vectors.qualifyWriterEntries('entry', [source.entryId], controller.signal),
  ).rejects.toBe(reason);
  expect(actualChapterReads).toBe(1);
  expect(
    sourceIo.openedTargets.filter(
      (target) => path.resolve(target) === path.resolve(source.chapterFile),
    ),
  ).toHaveLength(1);
  expect(
    sourceIo.closedTargets.filter(
      (target) => path.resolve(target) === path.resolve(source.chapterFile),
    ),
  ).toHaveLength(1);
  expect(sourceIo.openFiles.size).toBe(0);
});

it('real craft original read cancellation rejects with the exact reason', async () => {
  // Touch mtime so originalFileStatCache does not short-circuit the real disk read under test.
  const now = new Date();
  utimesSync(file, now, now);
  const reason = { kind: 'caller-original-abort' };
  const controller = new AbortController();
  let originalReads = 0;
  sourceIo.afterFileRead = (target) => {
    if (path.resolve(target) === path.resolve(file) && ++originalReads === 2)
      controller.abort(reason);
  };
  await expect(vectors.qualifyWriterEntries('craft', [craftId], controller.signal)).rejects.toBe(
    reason,
  );
  expect(originalReads).toBe(2);
});

it('captured final source callback cancellation rejects without hits', async () => {
  // Touch mtime so Pass 1 and Pass 2 (captured final callback) both exercise real disk reads.
  const now = new Date();
  utimesSync(file, now, now);
  const reason = { kind: 'caller-final-callback-abort' };
  const controller = new AbortController();
  let callbackReads = 0;
  sourceIo.afterFileRead = (target) => {
    if (path.resolve(target) === path.resolve(file) && ++callbackReads === 3)
      controller.abort(reason);
  };
  await expect(vectors.qualifyWriterEntries('craft', [craftId], controller.signal)).rejects.toBe(
    reason,
  );
  expect(callbackReads).toBe(3);
});
