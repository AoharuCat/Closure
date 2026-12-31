import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNativeReadContext, projectDocumentSchema } from '@closure/shared-contracts';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import type { CraftHit, EntryHit } from '@closure/shared-contracts';

// Real-SQLite handler suite (mirror queryEvidenceWindow.test.ts harness): real
// closure_entry/FTS schema, real chapter fixture bytes, real tool handler calls.
// Source/fixture files are RETAINED (no directory cleanup per dispatch).
const fixture = vi.hoisted(() => ({ home: process.env.TEMP ?? '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const overridden = { ...actual, homedir: () => fixture.home };
  return { ...overridden, default: overridden };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { chapterEntryId, reindexChapter } from '../main/db/chapterChunkIndexer';
import { reindexCraftDoc } from '../main/db/closureCraftIndexer';
import {
  queryStoryHandler,
  formatHitsForLlm,
  renderEvidenceLine,
} from '../main/ipc/toolHandlers/closureHandlers';
import {
  fromStageQualification,
  resolveHitEvidence,
  serializeEvidence,
  type SourceEvidenceQualification,
} from '../main/db/retrievalSourceQualification';
import type { ChapterIndexStageQualification } from '../main/db/chapterIndexQualification';
import {
  queryCraftHandler,
  formatCraftHitsForLlm,
  MATERIAL_EVIDENCE_NOTE,
} from '../main/ipc/toolHandlers/closureCraftHandlers';

let projectDir: string;
let foreignDir: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const chapterIds = [
  'ch-current',
  'ch-stale',
  'ch-gone',
  'ch-legacy',
  'ch-mixed',
  'ch-local',
  'ch-quiet',
  'ch-target',
];
const outlines = chapterIds.map((id, index) => ({ id: `ep-${id}`, index, title: id }));
function ctx(
  params: Record<string, unknown>,
  directory = projectDir,
  pov: 'reader' | 'author' = 'reader',
): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov },
    projectPath: directory,
    sessionId: 'fixture',
    workId: doc.meta.id,
    originalRequestId: 'fixture',
    targetEpisodeId: 'ep-ch-target',
    episodeOutlines: outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'qualified-test-port' },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  return {
    params,
    projectDir: directory,
    sessionId: 'fixture',
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext: async () => undefined,
  };
}
function writeChapter(dir: string, chapterId: string, text: string): void {
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(path.join(dir, 'chapters', `${chapterId}.md`), text, 'utf-8');
}
/**
 * Publish real FTS rows and their source receipts through the production indexer.
 * `contentHash` override seeds drifted/legacy rows (NULL = pre-embed legacy row).
 */
async function seedChapterRows(
  projectId: string,
  dir: string,
  chapterId: string,
  text: string,
  contentHash?: string | null,
): Promise<{ chunkCount: number; hash: string | null }> {
  writeChapter(dir, chapterId, text);
  await reindexChapter(projectId, dir, chapterId, { resolveModel: () => null });
  // A null hash is the normal FTS-only state, with a genuine source receipt.
  // Use the qualifier's shared assembly hash when simulating a completed index.
  const { qualifyChapterIndexStage } = await import('../main/db/chapterIndexQualification');
  const stage = await qualifyChapterIndexStage(projectId, dir, chapterId);
  const hash = contentHash === undefined ? stage.expectedHash! : contentHash;
  getDb()
    .prepare(
      "UPDATE closure_entry SET content_hash=? WHERE project_id=? AND source_kind='chapter' AND chapter_id=?",
    )
    .run(hash, projectId, chapterId);
  return { chunkCount: stage.storedRowCount, hash };
}
const NEEDLE_TEXT = `第一段开场白。

旧桥旁，青铜密钥仍在石缝，OLD_VERSION_MARKER 守卫可以作证。

第三段收尾。`;

beforeEach(() => {
  closeDb();
  fixture.home = mkdtempSync(path.join(process.env.TEMP!, 'source-admission-'));
  projectDir = path.join(fixture.home, 'local-work');
  foreignDir = path.join(fixture.home, 'foreign-work');
  for (const directory of [projectDir, foreignDir]) {
    mkdirSync(directory, { recursive: true });
    allowPath(directory);
    const value = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Source fixture', 'novel'),
      episode_outlines: outlines,
      novel: {
        chapters: chapterIds.map((id, sort_order) => ({
          id,
          title: id,
          sort_order,
          sections: [{ id: `s-${id}`, sort_order: 0, content_file: `chapters/${id}.md` }],
        })),
      },
    });
    saveProject(directory, value);
    if (directory === projectDir) doc = value;
  }
  const db = getDb();
  const seedProject = db.prepare(`INSERT INTO projects
      (project_id, project_name, project_type, local_fingerprint, project_path) VALUES (?, ?, 'novel', ?, ?)`);
  seedProject.run('00001', 'Local', projectDir, projectDir);
  seedProject.run('00002', 'Foreign', foreignDir, foreignDir);
});
afterAll(closeDb); // fixture home + chapter files retained, no cleanup

describe('query_story current-source hydration and evidence qualification', () => {
  it('a current match qualifies as verified against the live chapter bytes, preserving spans and provenance', async () => {
    writeChapter(projectDir, 'ch-current', NEEDLE_TEXT);
    const seeded = await seedChapterRows('00001', projectDir, 'ch-current', NEEDLE_TEXT);
    expect(seeded.chunkCount).toBeGreaterThan(0);
    expect(typeof seeded.hash).toBe('string');
    const currentHash = createHash('sha256').update(NEEDLE_TEXT).digest('hex');

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    expect(result.metadata?.count).toBeGreaterThan(0);
    const evidence = result.metadata?.sourceEvidence as Record<
      string,
      { status: string; sourceRef?: { revision: string } }
    >;
    const hits = result.metadata?.hits as EntryHit[];
    for (const h of hits) {
      expect(evidence[h.entryId]).toMatchObject({
        status: 'verified-current',
        sourceRef: { revision: currentHash },
      });
    }
    expect(result.output).toContain('verified-current');
    expect(result.output).toContain(currentHash.slice(0, 12));
    // verified-current claims source freshness only — never narrative-time/POV authority.
    expect(result.output).toContain('尚未语义核实');
    // enclosing chapter span + 出处 header preserved through qualification.
    expect(hits[0]).toMatchObject({ chapterId: 'ch-current', sourceKind: 'chapter' });
    expect(typeof hits[0].charStart).toBe('number');
    expect(result.output).toContain('"mode":"expand"');
    expect(result.output).toContain('"evidenceHandle"');
    expect(result.output).not.toContain('"evidence_handle"');
  });

  it('a rewritten source after indexing is excluded before retrieval: neither old nor new text leaks', async () => {
    writeChapter(projectDir, 'ch-stale', NEEDLE_TEXT);
    await seedChapterRows('00001', projectDir, 'ch-stale', NEEDLE_TEXT);
    const rewritten = NEEDLE_TEXT.replace('OLD_VERSION_MARKER', 'NEWLY_REWRITTEN_SENTENCE');
    writeChapter(projectDir, 'ch-stale', rewritten);

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    expect(result.metadata).toMatchObject({ ok: true, count: 0, hits: [] });
    expect(result.metadata?.diagnostics).toMatchObject({
      qualification: { exclusions: { 'index-stale': 1 } },
    });
    expect(result.output).not.toContain('OLD_VERSION_MARKER');
    expect(result.output).not.toContain('NEWLY_REWRITTEN_SENTENCE');
  });

  it('an absent chapter file excludes the orphan and reports missing honestly', async () => {
    writeChapter(projectDir, 'ch-gone', NEEDLE_TEXT);
    await seedChapterRows('00001', projectDir, 'ch-gone', NEEDLE_TEXT);
    renameSync(
      path.join(projectDir, 'chapters', 'ch-gone.md'),
      path.join(projectDir, 'chapters', 'ch-gone.retained'),
    );

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    expect(result.metadata).toMatchObject({ ok: true, count: 0, hits: [] });
    expect(result.metadata?.diagnostics).toMatchObject({
      qualification: { exclusions: { 'index-missing': 1 } },
    });
    expect(result.output).not.toContain('OLD_VERSION_MARKER');
  });

  it('FTS rows without embedding completion may prove current bytes using real source and anchors', async () => {
    writeChapter(projectDir, 'ch-legacy', NEEDLE_TEXT);
    await seedChapterRows('00001', projectDir, 'ch-legacy', NEEDLE_TEXT, null);

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    const evidence = result.metadata?.sourceEvidence as Record<string, { status: string }>;
    expect(Object.values(evidence)[0].status).toBe('verified-current');
    expect(result.metadata?.count).toBeGreaterThan(0);
    expect(result.output).toContain('尚未语义核实');
    // FTS byte/anchor proof is independent of absent embedding completion.
  });

  it('heterogeneous stored hashes (partial reindex residue) are stale, not silently current', async () => {
    writeChapter(projectDir, 'ch-mixed', NEEDLE_TEXT);
    const seeded = await seedChapterRows('00001', projectDir, 'ch-mixed', NEEDLE_TEXT);
    // Residue simulation: one row re-written under a different assembly hash.
    if (seeded.chunkCount > 1) {
      getDb()
        .prepare('UPDATE closure_entry SET content_hash = ? WHERE entry_id = ?')
        .run('deadbeef', chapterEntryId('00001', 'ch-mixed', 1));
    } else {
      getDb()
        .prepare('UPDATE closure_entry SET content_hash = ? WHERE chapter_id = ?')
        .run('deadbeef', 'ch-mixed');
    }

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    expect(result.metadata).toMatchObject({ ok: true, count: 0 });
    expect(result.metadata?.diagnostics).toMatchObject({
      qualification: { exclusions: { 'index-stale': seeded.chunkCount } },
    });
    expect(result.output).not.toContain('OLD_VERSION_MARKER');
  });

  it('foreign-project rows never hydrate into this work: same needle, isolation kept', async () => {
    writeChapter(projectDir, 'ch-local', NEEDLE_TEXT);
    await seedChapterRows('00001', projectDir, 'ch-local', NEEDLE_TEXT);
    const foreignText = NEEDLE_TEXT.replace('OLD_VERSION_MARKER', 'FOREIGN_ONLY_SECRET_MARKER');
    writeChapter(foreignDir, 'ch-local', foreignText); // same chapterId in the foreign work
    await seedChapterRows('00002', foreignDir, 'ch-local', foreignText);

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    const hits = result.metadata?.hits as EntryHit[];
    expect(hits.length).toBeGreaterThan(0);
    expect(new Set(hits.map((h) => h.projectId))).toEqual(new Set(['00001']));
    expect(result.output).not.toContain('FOREIGN_ONLY_SECRET_MARKER');
    const evidence = result.metadata?.sourceEvidence as Record<string, { status: string }>;
    for (const h of hits) expect(evidence[h.entryId].status).toBe('verified-current');
  });

  it('non-chapter sources without disclosure closure are excluded with diagnostics', async () => {
    getDb()
      .prepare(`INSERT INTO closure_entry
      (entry_id, project_id, entry_type, source_kind, name, body_text)
      VALUES ('setting-1', '00001', 'setting', 'setting_md', '设定·石桥', ?)`)
      .run(NEEDLE_TEXT);
    getDb()
      .prepare(`INSERT INTO closure_entry
      (entry_id, project_id, entry_type, source_kind, name, body_text, chapter_id, chapter_index)
      VALUES ('summary-1', '00001', 'summary', 'chapter_summary', '第1章摘要', ?, NULL, NULL)`)
      .run(NEEDLE_TEXT);

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    expect(result.metadata).toMatchObject({ ok: true, count: 0 });
    expect(result.metadata?.diagnostics).toMatchObject({
      qualification: {
        exclusions: {
          'aggregate-disclosure-unverified': 1,
          'summary-source-identity-unverified': 1,
        },
      },
    });
    expect(result.output).not.toContain('OLD_VERSION_MARKER');
  });

  it('a pathological chapter hit without a chapterId anchor stays unverified (no chapter-ID-only upgrade)', async () => {
    getDb()
      .prepare(`INSERT INTO closure_entry
      (entry_id, project_id, entry_type, source_kind, name, body_text)
      VALUES ('chapter-noanchor', '00001', 'chapter', 'chapter', '无锚章块', ?)`)
      .run(NEEDLE_TEXT);

    const result = await queryStoryHandler(ctx({ query: '青铜密钥' }));
    expect(result.metadata).toMatchObject({ ok: true, count: 0 });
    expect(result.metadata?.diagnostics).toMatchObject({
      qualification: { exclusions: { 'chapter-outside-h': 1 } },
    });
    expect(result.output).not.toContain('OLD_VERSION_MARKER');
  });

  it('a genuine no-match reports the miss and unavailable SDK without invented evidence', async () => {
    writeChapter(projectDir, 'ch-quiet', NEEDLE_TEXT);
    await seedChapterRows('00001', projectDir, 'ch-quiet', NEEDLE_TEXT);

    const result = await queryStoryHandler(ctx({ query: '完全不存在的检索词组' }));
    expect(result.output).toContain('未找到与“完全不存在的检索词组”相关的条目。');
    expect(result.output).toContain(
      '图检索: unavailable (runtime-not-started)；本次仅交付既有检索的合格依据。',
    );
    expect(result.metadata?.narrativeReadUsage).toMatchObject({
      sourceCount: 0,
      sdk: { state: 'unavailable', reason: 'runtime-not-started' },
    });
    expect(result.metadata?.sourceEvidence).toEqual({});
  });

  it('qualification-infrastructure failure is distinguishable: check-failed line, hits still presented', async () => {
    // Formatter-level envelope check (the handler-level per-chapter catch is exercised
    // by the qualification module's own try/catch; here we pin the rendered outcome).
    const hit: EntryHit = {
      entryId: '00001:ch-x#c0',
      projectId: '00001',
      entryType: 'chapter',
      sourceKind: 'chapter',
      name: '第1章·段1',
      bodyText: NEEDLE_TEXT,
      visibility: 'known',
      score: 1 / 61,
      chapterId: 'ch-x',
      chapterIndex: 0,
      charStart: 0,
      charEnd: 40,
      paraStart: 0,
      paraEnd: 2,
    };
    const out = formatHitsForLlm(
      '青铜密钥',
      [hit],
      new Map([[hit.entryId, { status: 'check-failed', detail: '资格层不可用: fixture' }]]),
    );
    expect(out).toContain('资格核验失败（资格层不可用: fixture）');
    expect(out).toContain('本次不主张当前性');
    expect(out).toContain('OLD_VERSION_MARKER'); // the hit is still presented, never dropped
  });
});

describe('query_craft material-chunk evidence honesty', () => {
  it('legacy material chunks without a source receipt are excluded from delivery', async () => {
    const materialId = 'mat-0123456789ab';
    getDb()
      .prepare(`INSERT INTO closure_material
      (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json,
       chapters_json, chunk_spans_json, content_hash, source_byte_hash, char_count, status, updated_at)
      VALUES (?, 'global', NULL, 'md', 'Fixture material', 'fixture/source.md', 'md', '{}', '{}', '[]', '[]', ?, NULL, 100, 'ready', '2026-10-21T00:00:00Z')`)
      .run(materialId, 'sha256:fixture');
    getDb()
      .prepare(`INSERT INTO closure_craft_entry
      (craft_id, craft_type, source_kind, name, body_text)
      VALUES (?, 'material', 'material_chunk', 'Fixture material·段1', ?)`)
      .run(`mat:${materialId}.ch0#c0`, NEEDLE_TEXT);

    const result = await queryCraftHandler(ctx({ query: '青铜密钥' }, projectDir, 'author'));
    expect(result.metadata).toMatchObject({ count: 0, hits: [] });
    expect(result.output).not.toContain('OLD_VERSION_MARKER');
    expect(result.metadata?.sourceEvidence).toBeUndefined();
  });

  it('non-material craft docs stay unchanged; the evidence note is material-anchors only', async () => {
    const source = path.join(
      resolveClosureDataDir({ homedir: fixture.home }),
      'craft-kb',
      'global-doc.md',
    );
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(
      source,
      `---\nid: global-doc\ncraft_type: playbook\nsummary: Neutral doc\n---\n${NEEDLE_TEXT}`,
    );
    await reindexCraftDoc(source, 'user', { resolveSummaryModel: () => null });
    const result = await queryCraftHandler(ctx({ query: '青铜密钥' }, projectDir, 'author'));
    expect(result.metadata?.count).toBe(1);
    expect(result.output).not.toContain(MATERIAL_EVIDENCE_NOTE);
    expect(result.metadata?.sourceEvidence).toBeUndefined();
    // Pure formatter: a material doc with a span keeps BOTH the span note and the evidence line.
    const span = new Map([
      [
        'mat:mat-0123456789ab.ch0#c0',
        { chapterIndex: 0, chunkIndex: 0, paraStart: 3, paraEnd: 6, charStart: 120, charEnd: 480 },
      ],
    ]);
    const hit: CraftHit = {
      craftId: 'mat:mat-0123456789ab.ch0#c0',
      craftType: 'material',
      sourceKind: 'material',
      name: 'M',
      bodyText: NEEDLE_TEXT,
      score: 1 / 61,
    };
    const out = formatCraftHitsForLlm('青铜密钥', [hit], span, undefined, undefined, true);
    expect(out).toContain('原文定位: 段落 3–6 · 字符 120–480');
    expect(out).toContain(MATERIAL_EVIDENCE_NOTE);
  });
});

describe('review-fixes hardening (CR-3/CR-4/CR-5)', () => {
  it('a chapterId absent from the qualification map yields an explicit unverified entry, never silence', () => {
    // CR-3a：资格层未覆盖的章命中必须显式 unverified——「未分诊」与其它状态可区分。
    const hit: EntryHit = {
      entryId: '00001:ch-y#c0',
      projectId: '00001',
      entryType: 'chapter',
      sourceKind: 'chapter',
      name: '第1章·段1',
      bodyText: NEEDLE_TEXT,
      visibility: 'known',
      score: 1 / 61,
      chapterId: 'ch-y',
      chapterIndex: 0,
      charStart: 0,
      charEnd: 40,
      paraStart: 0,
      paraEnd: 2,
    };
    const byEntry = resolveHitEvidence([hit], new Map<string, SourceEvidenceQualification>());
    expect(byEntry.get(hit.entryId)).toMatchObject({
      status: 'unverified',
      reason: 'qualification-missing',
    });
  });

  it('fromStageQualification maps an unknown stage status to check-failed, never undefined', () => {
    // CR-3b：task2 S5 词汇演进/运行期分叉兜底——绝不静默失去证据行。
    const q = fromStageQualification({
      status: 'weird',
    } as unknown as ChapterIndexStageQualification);
    expect(q).toMatchObject({ status: 'check-failed' });
  });

  it('renderEvidenceLine renders an explicit fallback for an out-of-vocabulary status', () => {
    // CR-4：导出纯函数的 JS 直调面传非联合 status 时兜底，不渲染 undefined。
    const out = renderEvidenceLine({
      status: 'nonsense',
    } as unknown as SourceEvidenceQualification);
    expect(out).toContain('未核验·未知资格状态');
    expect(out).toContain('本次不主张当前性');
  });

  it('serializeEvidence keeps a __proto__ entryId as an own key (no prototype mutation)', () => {
    // CR-5：普通对象字面量会把 '__proto__' 写上原型（JSON 序列化静默丢行）；
    // null-prototype 宿主下它是一个自有键，正常 id 输出逐字节不变。
    const out = serializeEvidence(new Map([['__proto__', { status: 'stale' }]]));
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    const round = JSON.parse(JSON.stringify(out)) as Record<string, { status: string }>;
    expect(round['__proto__']).toMatchObject({ status: 'stale' });
  });
});
