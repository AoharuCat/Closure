import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeconJob, Material } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-decon-local-export',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: { handle: () => undefined },
}));

import { closeDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  replaceDeconEntities,
  upsertDeconEntityOverride,
  upsertDeconJob,
  upsertDeconProduct,
  upsertDeconReport,
} from '@closure/storage-engine/db/closure-decon';
import { replaceDeconCanonEntries } from '@closure/storage-engine/db/closure-canon';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import {
  createDeconLocalExportHandlers,
  type DeconLocalExportDeps,
} from '../main/ipc/deconLocalExport';

const HASH_A = 'sha256:' + 'a'.repeat(64);
const HASH_B = 'sha256:' + 'b'.repeat(64);
const MAT_GEN = 'mat-001122334455';
const MAT_ADULT = 'mat-ffeeddccbbaa';
const JOB_GEN = 'decon-001122334455';
const JOB_ADULT = 'decon-ffeeddccbbaa';
const EXPORT_DIR = path.join(TEST_HOME, 'exports');
const SHOWCASE_DIR = path.join(TEST_HOME, 'showcase-sandbox', 'magical-girl-rice-shower');
const PROJECT_DIR = path.join(TEST_HOME, 'projects', 'book-00001');

function makeMaterial(id: string, ratingScope: 'general' | 'adult_only'): Material {
  return {
    materialId: id,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: ratingScope === 'adult_only' ? '成人参考书' : '长篇合成样本',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: `materials/${id}.txt`,
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: '2026-12-22T00:00:00.000Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    status: 'ready',
    ratingScope,
    contentHash: HASH_A,
    chapters: [
      {
        index: 0,
        title: '第1章',
        charStart: 0,
        charEnd: 100,
        paraStart: 0,
        paraEnd: 0,
        confidence: 'high',
        method: 'regex',
      },
    ],
    chunkSpans: [],
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 100,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
  };
}

function makeJob(jobId: string, materialId: string): DeconJob {
  return {
    jobId,
    materialRef: `global:${materialId}`,
    tier: 'coarse',
    dimensions: [],
    status: 'done',
    budget: { totalTokens: null, perPass: {} },
    cost: { totalTokens: 1200, calls: 4, estimated: false, byPass: {} },
    materialContentHash: HASH_A,
    derivedHash: HASH_B,
    error: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
  };
}

function makeDeps(allowAdult: boolean, targetPath: string | null): DeconLocalExportDeps {
  return {
    resolveAuthoritativeContext: () => ({
      ok: true,
      allowedProjectId: '00001',
      activeProjectDir: PROJECT_DIR,
      allowAdult,
    }),
    authorizeJob: (_job, ctx) => {
      if (!ctx.allowAdult && _job.jobId === JOB_ADULT) {
        return { ok: false, reason: 'adult-restricted' };
      }
      return {
        ok: true,
        material: makeMaterial(
          _job.jobId === JOB_ADULT ? MAT_ADULT : MAT_GEN,
          _job.jobId === JOB_ADULT ? 'adult_only' : 'general',
        ),
      };
    },
    isMaterialAdultRestricted: (m) => m?.ratingScope === 'adult_only',
    showSaveDialog: async () =>
      targetPath ? { canceled: false, filePath: targetPath } : { canceled: true, filePath: '' },
    now: () => new Date('2026-12-22T01:00:00.000Z'),
  };
}

describe('decon:export-local streaming writer & 5-gate path safety', () => {
  let owner: BoundTestGlobalMaterialOwner | undefined;
  beforeAll(async () => {
    rmBestEffort(TEST_HOME);
    mkdirSync(EXPORT_DIR, { recursive: true });
    mkdirSync(path.join(SHOWCASE_DIR, 'out'), { recursive: true });
    mkdirSync(path.join(PROJECT_DIR, '.closure'), { recursive: true });
    owner = await bindTestGlobalMaterialOwner(TEST_HOME);
    upsertMaterialRow(makeMaterial(MAT_GEN, 'general'));
    upsertMaterialRow(makeMaterial(MAT_ADULT, 'adult_only'));
    upsertDeconJob(makeJob(JOB_GEN, MAT_GEN));
    upsertDeconJob(makeJob(JOB_ADULT, MAT_ADULT));

    replaceDeconEntities(`global:${MAT_GEN}`, HASH_B, [
      {
        materialRef: `global:${MAT_GEN}`,
        derivedHash: HASH_B,
        canonicalName: '沈砚',
        type: 'person',
        aliases: ['阿砚'],
        mentions: [{ chapterIndex: 0, count: 5 }],
        audit: {},
      },
    ]);
    upsertDeconEntityOverride({
      materialRef: `global:${MAT_GEN}`,
      sourceCanonical: '沈砚',
      op: 'rename',
      targetName: '沈砚之',
      updatedAt: '2026-12-22T00:10:00.000Z',
    });
    upsertDeconProduct({
      jobId: JOB_GEN,
      pass: 'p3b',
      unit: 'stats',
      payload: {
        book: {
          chapterCount: 250,
          charCount: 500000,
          chapterChars: { count: 250, min: 1000, avg: 2000, max: 3000, sigma: 200 },
          highlightCount: 20,
          highlightChars: { count: 20, min: 200, avg: 400, max: 600, sigma: 50 },
          highlightIntervalChapters: { count: 19, min: 5, avg: 10, max: 18, sigma: 3 },
          hooksByType: { suspense: 10 },
          transitionsByType: {},
          emotionalBeatsByType: {},
          infoGapsByType: {},
        },
        arcs: [],
      },
      updatedAt: '2026-12-22T00:05:00.000Z',
    });
    for (let i = 0; i < 250; i += 1) {
      upsertDeconReport({
        jobId: JOB_GEN,
        kind: 'chapter_review',
        unit: `ch:${i}`,
        contentMd: `第 ${i + 1} 章剖析内容。`,
        anchors: [],
        dimension: null,
        updatedAt: '2026-12-22T00:05:00.000Z',
      });
    }
    replaceDeconCanonEntries(JOB_GEN, 'world', [
      {
        jobId: JOB_GEN,
        domain: 'world',
        name: '天枢阁',
        payload: { evidence: 'exact', note: '核心势力' },
        anchors: [{ chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 0 }],
        provenance: { source: 'decon', materialId: MAT_GEN, bookTitle: '长篇合成样本' },
      },
    ]);
  });

  afterAll(async () => {
    await owner?.close();
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
  });

  it('rejects adult_only export on all-ages track before opening save dialog', async () => {
    const showSaveDialog = vi.fn();
    const handlers = createDeconLocalExportHandlers({
      ...makeDeps(false, path.join(EXPORT_DIR, 'blocked.md')),
      showSaveDialog,
    });
    const res = await handlers.exportLocal({ jobId: JOB_ADULT, format: 'markdown_bundle' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('adult-restricted');
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it('returns cancelled cleanly when user dismisses save dialog', async () => {
    const handlers = createDeconLocalExportHandlers(makeDeps(true, null));
    const res = await handlers.exportLocal({ jobId: JOB_GEN, format: 'markdown_bundle' });
    expect(res).toEqual({ ok: true, outcome: 'cancelled' });
  });

  it('enforces 5-gate path safety (project.yaml, .closure/, showcase sandbox, disallowed ext)', async () => {
    const badTargets = [
      path.join(EXPORT_DIR, 'project.yaml'),
      path.join(PROJECT_DIR, '.closure', 'dump.json'),
      path.join(SHOWCASE_DIR, 'out', 'leak.md'),
      path.join(EXPORT_DIR, 'evil.exe'),
    ];
    for (const target of badTargets) {
      const format = target.endsWith('.md') ? 'markdown_bundle' : 'canon_json';
      const handlers = createDeconLocalExportHandlers(makeDeps(true, target));
      const res = await handlers.exportLocal({ jobId: JOB_GEN, format });
      expect(res.ok).toBe(false);
    }
  });

  it('streams 250+ chapter markdown_bundle, canon_json (with overrides), and full_archive_json with zero .tmp left', async () => {
    const mdTarget = path.join(EXPORT_DIR, 'bundle.md');
    const canonTarget = path.join(EXPORT_DIR, 'canon.json');
    const fullTarget = path.join(EXPORT_DIR, 'archive.json');

    const mdRes = await createDeconLocalExportHandlers(makeDeps(true, mdTarget)).exportLocal({
      jobId: JOB_GEN,
      format: 'markdown_bundle',
    });
    expect(mdRes.ok).toBe(true);
    if (mdRes.ok) {
      expect(mdRes.outcome).toBe('saved');
      expect((mdRes.bytesWritten ?? 0) > 1000).toBe(true);
    }
    const mdText = readFileSync(mdTarget, 'utf8');
    expect(mdText).toContain('### ch:0');
    expect(mdText).toContain('### ch:249');
    expect(mdText).toContain('天枢阁');

    const canonRes = await createDeconLocalExportHandlers(makeDeps(true, canonTarget)).exportLocal({
      jobId: JOB_GEN,
      format: 'canon_json',
    });
    expect(canonRes.ok).toBe(true);
    const canonParsed = JSON.parse(readFileSync(canonTarget, 'utf8')) as {
      entityOverrides: { overrideCount: number };
      entities: Array<{ canonicalName: string }>;
      canon: Array<{ name: string }>;
      reports?: unknown;
    };
    expect(canonParsed.entityOverrides.overrideCount).toBe(1);
    expect(canonParsed.entities[0]?.canonicalName).toBe('沈砚之');
    expect(canonParsed.canon[0]?.name).toBe('天枢阁');
    expect(canonParsed.reports).toBeUndefined();

    const fullRes = await createDeconLocalExportHandlers(makeDeps(true, fullTarget)).exportLocal({
      jobId: JOB_GEN,
      format: 'full_archive_json',
    });
    expect(fullRes.ok).toBe(true);
    const fullParsed = JSON.parse(readFileSync(fullTarget, 'utf8')) as {
      reports: Array<{ unit: string }>;
    };
    expect(fullParsed.reports).toHaveLength(250);

    const leftovers = readdirSync(EXPORT_DIR).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
    expect(existsSync(fullTarget)).toBe(true);
  });

  it('catches WriteStream errors cleanly without crashing and sanitizes malformed JSON columns', async () => {
    const missingDirTarget = path.join(EXPORT_DIR, 'no-such-subdir', 'crash-test.json');
    const failRes = await createDeconLocalExportHandlers(
      makeDeps(true, missingDirTarget),
    ).exportLocal({ jobId: JOB_GEN, format: 'canon_json' });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) expect(failRes.error).toBe('export-write-failed');

    const { getDb } = await import('@closure/storage-engine/db');
    getDb()
      .prepare(
        'INSERT INTO closure_canon_entry (job_id, domain, name, payload_json, anchors_json, provenance_json) VALUES (?,?,?,?,?,?)',
      )
      .run(JOB_GEN, 'world', '坏JSON测试', '{bad json', 'nope', '');
    try {
      const target = path.join(EXPORT_DIR, 'sanitized.json');
      const res = await createDeconLocalExportHandlers(makeDeps(true, target)).exportLocal({
        jobId: JOB_GEN,
        format: 'canon_json',
      });
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as {
        canon: Array<{ name: string; payload: unknown; anchors: unknown[]; provenance: object }>;
      };
      const badRow = parsed.canon.find((c) => c.name === '坏JSON测试');
      expect(badRow).toEqual({
        domain: 'world',
        name: '坏JSON测试',
        payload: null,
        anchors: [],
        provenance: {},
      });
    } finally {
      getDb()
        .prepare('DELETE FROM closure_canon_entry WHERE job_id = ? AND name = ?')
        .run(JOB_GEN, '坏JSON测试');
    }
  });
});
