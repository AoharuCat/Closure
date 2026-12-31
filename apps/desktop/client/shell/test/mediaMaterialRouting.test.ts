import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const root =
    process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ||
    require('node:fs').mkdtempSync(
      require('node:path').join(require('node:os').tmpdir(), 'closure-media-routing-'),
    );
  return root + '/media-routing';
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const scoped = { ...actual, homedir: () => home };
  return { ...scoped, default: scoped };
});
// A large video is allowed at the IPC boundary, but never as a whole-file memory read.
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const readFileSync = (...args: Parameters<typeof actual.readFileSync>) => {
    if (
      typeof args[0] === 'string' &&
      args[0].endsWith('.mp4') &&
      actual.statSync(args[0]).size > 50 * 1024 * 1024
    ) {
      throw new Error('whole-video-sync-read-forbidden');
    }
    return actual.readFileSync(...args);
  };
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  const readFile = async (...args: Parameters<typeof actual.readFile>) => {
    if (
      typeof args[0] === 'string' &&
      args[0].endsWith('.mp4') &&
      (await actual.stat(args[0])).size > 50 * 1024 * 1024
    ) {
      throw new Error('whole-video-async-read-forbidden');
    }
    return actual.readFile(...args);
  };
  return { ...actual, readFile, default: { ...actual, readFile } };
});
vi.mock('electron', () => ({
  app: { getPath: () => home, isPackaged: false },
  ipcMain: { handle() {} },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('no real model');
  },
}));
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  bindGlobalMaterialOwner,
  getMaterialRow,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import { allowPath, issueTransientFileGrant, revokePath } from '@closure/shell-core/core/pathGuard';
import { findMediaExecutable } from '@closure/media-research/research/media/mediaProcess';
import { registerMediaToolHandlers } from '../main/research/media/mediaToolHandlers';
import type { ToolHandler } from '../main/ipc/toolHandlers/types';
import {
  DEFAULT_MEDIA_LIMITS,
  LOCAL_VIDEO_MAX_FILE_BYTES,
  MEDIA_IMAGE_MAX_OUTPUT_BYTES,
  type MediaObservation,
} from '@closure/shared-contracts/contracts/media-evidence';
import { LocalMediaRuntime } from '@closure/media-research/research/media/localMediaRuntime';
import { rmBestEffort } from './rmBestEffort';
import { boot, mainFrame, readDb } from './piDurable/globalMaterialOwnerFixture';

const project = path.join(home, 'project');
const executables = {
  node: process.execPath,
  worker: path.resolve('main/research/media/mediaWorker.mjs'),
  ffmpeg: findMediaExecutable('ffmpeg'),
  ffprobe: findMediaExecutable('ffprobe'),
};
beforeAll(() => {
  mkdirSync(project, { recursive: true });
  allowPath(home);
  allowPath(project);
  ensureProject({
    name: 'Synthetic media',
    type: 'novel',
    localFingerprint: project,
    path: project,
  });
});
afterAll(() => {
  closeDb();
  revokePath(project);
  revokePath(home);
  rmBestEffort(home);
});

it('normal IPC import/reingest/get/delete registers real video, dispatches by materialId, and retains frozen evidence in history', async () => {
  const source = path.join(home, 'lesson.mkv');
  const render = (color: string) =>
    execFileSync(
      executables.ffmpeg,
      [
        '-hide_banner',
        '-nostdin',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=' + color + ':s=160x100:r=5:d=1',
        '-c:v',
        'ffv1',
        source,
      ],
      { windowsHide: true, timeout: 60_000 },
    );
  render('red');
  const projectId = getProject(project)!.projectId;
  const handlers = createMaterialIpcHandlers({
    notify: () => {},
    media: { mediaExecutables: executables },
  });
  issueTransientFileGrant(source, { purpose: 'material-import', maxUses: 1 });
  const imported = await handlers.importMaterials({
    scope: 'project',
    projectId,
    absolutePaths: [source],
  });
  expect(imported.ok).toBe(true);
  if (!imported.ok) return;
  expect(imported.failed).toEqual([]);
  expect(imported.imported).toHaveLength(1);
  const materialId = imported.imported[0].materialId!;
  const material = getMaterialRow(materialId)!;
  expect(material.kind).toBe('media');
  expect(material.format).toBe('mkv');
  expect(material.chunkSpans).toEqual([]);
  expect(material.quality.mediaEvidence).toBeTruthy();
  expect(
    getDb().prepare("SELECT count(*) AS n FROM closure_entry WHERE source_kind='material'").get(),
  ).toEqual({ n: 0 });
  const detail = await handlers.getMaterial({ materialId, projectId });
  expect(detail?.derivedAbsPath).toBeNull();
  expect(existsSync(detail!.sourceAbsPath!)).toBe(true);
  const registered = new Map<string, ToolHandler>();
  const packaged: MediaObservation[] = [];
  const controller = new AbortController();
  registerMediaToolHandlers(
    (id, handler) => registered.set(id, handler),
    () => ({
      projectPath: project,
      projectId,
      parentId: 'owned-synthetic-parent',
      signal: controller.signal,
      assertCurrent: () => {},
      executables,
      packageObservation(observation) {
        packaged.push(observation);
        return { title: 'synthetic', output: JSON.stringify(observation) };
      },
    }),
  );
  const context = {
    params: { materialId, range: { startMs: 0, endMs: 1000 }, mode: 'frames', timesMs: [0] },
    projectDir: project,
    sessionId: 'owned-synthetic-parent',
    abort: controller.signal,
  };
  await registered.get('media_observe')!(context);
  expect(packaged[0].frames[0]).toMatchObject({ timestampBasis: 'decoded-pts', actualMs: 0 });
  expect(existsSync(path.join(project, packaged[0].frames[0].imagePath))).toBe(true);
  await expect(
    registered.get('media_subtitles')!({
      ...context,
      params: { materialId, range: { startMs: 0, endMs: 1000 }, maxCues: 10, maxBytes: 100_000 },
    }),
  ).rejects.toThrow('temporal-evidence-unavailable');
  expect(await handlers.reingestMaterial({ materialId, projectId })).toMatchObject({
    ok: true,
    outcome: 'reused',
  });
  render('blue');
  writeFileSync(detail!.sourceAbsPath!, readFileSync(source));
  expect(await handlers.reingestMaterial({ materialId, projectId })).toMatchObject({
    ok: true,
    outcome: 'registered',
  });
  expect(getMaterialRow(materialId)!.quality.mediaEvidence!.sourceByteHash).not.toBe(
    material.quality.mediaEvidence!.sourceByteHash,
  );
  const unrelated = path.join(project, 'materials', '.derived', 'lesson.md');
  writeFileSync(unrelated, 'not a video derivative');
  expect(await handlers.deleteMaterial({ materialId, projectId })).toMatchObject({
    ok: true,
    removedSourceFile: true,
  });
  expect(getMaterialRow(materialId)).toBeNull();
  expect(existsSync(detail!.sourceAbsPath!)).toBe(false);
  expect(readFileSync(unrelated, 'utf8')).toBe('not a video derivative');
  expect(existsSync(path.join(project, 'materials', '.derived', '.media', materialId))).toBe(false);
  await expect(registered.get('media_observe')!(context)).rejects.toThrow('material-not-available');
}, 180_000);

it('normal authorized global subtitle import publishes independent cue effects before the prose receipt and reuses exact facts', async () => {
  const dataDir = resolveClosureDataDir({ homedir: home });
  const roots = {
    registryStateRoot: path.join(dataDir, 'data'),
    materialsRoot: path.join(dataDir, 'materials'),
  };
  mkdirSync(roots.registryStateRoot, { recursive: true });
  const owner = await boot(roots);
  bindGlobalMaterialOwner(owner);
  try {
    const source = path.join(home, 'global-caption.srt');
    writeFileSync(source, '1\n00:00:01,200 --> 00:00:02,400\n原始字幕证据。\n');
    const frame = mainFrame();
    const handlers = createMaterialIpcHandlers({ event: frame.event, notify() {} });
    issueTransientFileGrant(source, {
      senderId: frame.event.sender.id,
      purpose: 'material-import',
      maxUses: 1,
    });
    const imported = await handlers.importMaterials({ scope: 'global', absolutePaths: [source] });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.failed).toEqual([]);
    expect(imported.imported).toHaveLength(1);
    const materialId = imported.imported[0].materialId!;
    const reference = getMaterialRow(materialId)!.quality.transcriptEvidence!;
    expect(reference.mappingArtifact).toBeTruthy();
    expect(
      JSON.parse(readFileSync(path.join(roots.materialsRoot, reference.rawArtifact), 'utf8'))
        .cues[0].startMs,
    ).toBe(1200);
    const records = () =>
      readDb(owner.dbPath, (db) =>
        (db.prepare('SELECT record FROM entries ORDER BY id').all() as { record: string }[]).map(
          (row) => JSON.parse(row.record),
        ),
      );
    const facts = records();
    const rawComplete = facts.findIndex(
      (entry) =>
        entry.kind === 'closure.global-material-cue-artifact-complete' &&
        entry.data.packet.cueArtifact.relativePath === reference.rawArtifact,
    );
    const proseAdmission = facts.findIndex(
      (entry) => entry.kind === 'closure.global-material-parser-source',
    );
    const proseComplete = facts.findIndex(
      (entry) => entry.kind === 'closure.global-material-publication-complete',
    );
    expect(rawComplete).toBeGreaterThanOrEqual(0);
    expect(proseAdmission).toBeGreaterThan(rawComplete);
    expect(proseComplete).toBeGreaterThan(proseAdmission);
    expect(await handlers.reingestMaterial({ materialId })).toMatchObject({ ok: true });
    const cueFacts = (entries: typeof facts) =>
      entries.filter((entry) => entry.kind.startsWith('closure.global-material-cue-artifact-'));
    expect(cueFacts(records())).toEqual(cueFacts(facts));
    expect(getMaterialRow(materialId)!.quality.transcriptEvidence!.transcriptRevisionId).toBe(
      reference.transcriptRevisionId,
    );
    expect(
      readDb(owner.dbPath, (db) =>
        db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get(),
      ),
    ).toEqual({ n: 0 });
  } finally {
    await owner.closeForMaintenance();
  }
}, 90_000);

it('large-video IPC import and reingest use a streamed 512MiB input budget while text and subtitle remain 50MiB', async () => {
  expect(DEFAULT_MEDIA_LIMITS.maxBytes).toBe(LOCAL_VIDEO_MAX_FILE_BYTES);
  expect(DEFAULT_MEDIA_LIMITS.maxOutputBytes).toBe(MEDIA_IMAGE_MAX_OUTPUT_BYTES);
  const source = path.join(home, 'large-video.mp4');
  execFileSync(
    executables.ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=64x64:r=5:d=1',
      '-c:v',
      'mpeg4',
      source,
    ],
    { windowsHide: true, timeout: 60_000 },
  );
  const previousSize = statSync(source).size,
    padding = 64 * 1024 * 1024;
  const header = Buffer.alloc(8);
  header.writeUInt32BE(padding, 0);
  header.write('free', 4, 'ascii');
  const fd = openSync(source, 'r+');
  try {
    writeSync(fd, header, 0, header.length, previousSize);
    ftruncateSync(fd, previousSize + padding);
  } finally {
    closeSync(fd);
  }
  const oversized = ['oversized.txt', 'oversized.srt'].map((name) => path.join(home, name));
  for (const file of oversized) {
    const handle = openSync(file, 'w');
    try {
      ftruncateSync(handle, 50 * 1024 * 1024 + 1);
    } finally {
      closeSync(handle);
    }
  }
  const projectId = getProject(project)!.projectId;
  const handlers = createMaterialIpcHandlers({
    notify() {},
    media: { mediaExecutables: executables },
  });
  for (const f of [source, ...oversized])
    issueTransientFileGrant(f, { purpose: 'material-import', maxUses: 1 });
  const imported = await handlers.importMaterials({
    scope: 'project',
    projectId,
    absolutePaths: [source, ...oversized],
  });
  expect(imported.ok).toBe(true);
  if (!imported.ok) return;
  expect(imported.failed).toEqual([]);
  expect(imported.imported).toHaveLength(1);
  expect(imported.rejected).toEqual(
    oversized.map((file) => ({ name: path.basename(file), kind: 'too-large' })),
  );
  const materialId = imported.imported[0].materialId!;
  expect(getMaterialRow(materialId)!.kind).toBe('media');
  expect(await handlers.reingestMaterial({ materialId, projectId })).toMatchObject({
    ok: true,
    outcome: 'reused',
  });
  const lowerBudget = createMaterialIpcHandlers({
    notify() {},
    media: {
      mediaExecutables: executables,
      mediaLimits: { ...DEFAULT_MEDIA_LIMITS, maxBytes: statSync(source).size - 1 },
    },
  });
  issueTransientFileGrant(source, { purpose: 'material-import', maxUses: 1 });
  expect(
    await lowerBudget.importMaterials({ scope: 'project', projectId, absolutePaths: [source] }),
  ).toMatchObject({
    ok: true,
    imported: [],
    rejected: [{ name: 'large-video.mp4', kind: 'too-large' }],
  });
  expect(await lowerBudget.reingestMaterial({ materialId, projectId })).toMatchObject({
    ok: false,
    error: 'operation-failed',
  });
  expect(await handlers.deleteMaterial({ materialId, projectId })).toMatchObject({
    ok: true,
    removedSourceFile: true,
  });
}, 180_000);

it('subtitle track selection requires an exact revision for multiple tracks and discloses embedded tracks skipped by explicit subtitles', async () => {
  const a = path.join(project, 'materials', 'track-a.srt'),
    b = path.join(project, 'materials', 'track-b.srt');
  mkdirSync(path.dirname(a), { recursive: true });
  writeFileSync(a, '1\n00:00:00,100 --> 00:00:00,800\nFirst language source.\n');
  writeFileSync(b, '1\n00:00:00,100 --> 00:00:00,800\n第二语言来源。\n');
  execFileSync(
    executables.ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=64x64:r=5:d=1',
      '-i',
      a,
      '-i',
      b,
      '-map',
      '0:v',
      '-map',
      '1:0',
      '-map',
      '2:0',
      '-metadata:s:s:0',
      'language=eng',
      '-metadata:s:s:1',
      'language=zho',
      '-c:v',
      'ffv1',
      '-c:s',
      'srt',
      '-t',
      '1',
      path.join(project, 'materials', 'multi.mkv'),
    ],
    { windowsHide: true, timeout: 60_000 },
  );
  const projectId = getProject(project)!.projectId;
  const runtime = new LocalMediaRuntime({
    projectPath: project,
    projectId,
    parentId: 'track-intake',
    executables,
    assertCurrent() {},
    onRegistered: async (material) => {
      upsertMaterialRow(material);
    },
  });
  const controller = new AbortController();
  const handlers = new Map<string, ToolHandler>();
  registerMediaToolHandlers(
    (id, handler) => handlers.set(id, handler),
    () => ({
      projectPath: project,
      projectId,
      parentId: 'track-reader',
      signal: controller.signal,
      assertCurrent() {},
      executables,
      packageObservation() {
        throw new Error('subtitles do not need image packaging');
      },
    }),
  );
  const read = async (materialId: string, transcriptRevisionId?: string) =>
    JSON.parse(
      (
        await handlers.get('media_subtitles')!({
          projectDir: project,
          sessionId: 'track-reader',
          abort: controller.signal,
          params: {
            materialId,
            range: { startMs: 0, endMs: 1000 },
            maxCues: 20,
            maxBytes: 100_000,
            transcriptRevisionId,
          },
        })
      ).output,
    );
  try {
    const imported = await runtime.importLocalVideo('multi.mkv', {
      ...DEFAULT_MEDIA_LIMITS,
      deadlineMs: 180_000,
    });
    expect(imported.transcripts).toHaveLength(2);
    const unresolved = await read(imported.material.materialId);
    expect(unresolved).toMatchObject({ selectionRequired: true, tracks: [] });
    expect(
      unresolved.availableTracks.map(
        (track: { transcriptRevisionId: string }) => track.transcriptRevisionId,
      ),
    ).toEqual(imported.transcripts.map((track) => track.transcriptRevisionId));
    const selected = await read(
      imported.material.materialId,
      imported.transcripts[1].transcriptRevisionId,
    );
    expect(selected.selectionRequired).toBe(false);
    expect(selected.tracks).toHaveLength(1);
    expect(selected.tracks[0].cues[0].text).toBe('第二语言来源。');
    expect(selected.unselectedTracks).toHaveLength(1);
    expect(selected.limitations.join(' ')).toContain('未分析');
    expect(await read(imported.material.materialId, 'sha256:' + '0'.repeat(64))).toMatchObject({
      selectionRequired: true,
      reason: 'transcript-revision-not-available',
      tracks: [],
    });
    const explicit = await runtime.importLocalVideo('multi.mkv', DEFAULT_MEDIA_LIMITS, {
      subtitleRelativePath: 'track-a.srt',
    });
    expect(explicit.transcripts).toHaveLength(1);
    expect(explicit.notes.join(' ')).toContain('未分析嵌入字幕轨');
    const result = await read(explicit.material.materialId);
    expect(result.tracks[0].revision.sourceKind).toBe('explicit');
    expect(result.limitations.join(' ')).toContain('未分析嵌入字幕轨');
  } finally {
    await runtime.close();
  }
}, 240_000);
