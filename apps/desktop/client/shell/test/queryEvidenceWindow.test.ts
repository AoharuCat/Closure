import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  buildNativeReadContext,
  projectDocumentSchema,
  narrativeReadUsageSchema,
  type CraftCard,
  type CraftHit,
  type EntryHit,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { reindexChapter, chapterEntryId } from '../main/db/chapterChunkIndexer';
import { reindexCraftDoc } from '../main/db/closureCraftIndexer';
import {
  _setBundledSkillsDirForTest,
  getCraftKbUserDir,
} from '@closure/storage-engine/db/craftKbPaths';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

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

import { closeDb, getDb } from '@closure/storage-engine/db';
import { retrievalEvidenceWindow } from '../main/db/retrievalEvidenceWindow';
import { queryStoryHandler, formatHitsForLlm } from '../main/ipc/toolHandlers/closureHandlers';
import {
  queryCraftHandler,
  formatCraftHitsForLlm,
} from '../main/ipc/toolHandlers/closureCraftHandlers';

let projectDir: string;
let foreignDir: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const outlines = [
  { id: 'ep-local', index: 7, title: 'Source' },
  { id: 'ep-target', index: 20, title: 'Target' },
];
function ctx(
  params: Record<string, unknown>,
  directory = projectDir,
  pov: 'reader' | 'author' = 'reader',
): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov },
    projectPath: directory,
    workId: doc.meta.id,
    sessionId: 'fixture',
    originalRequestId: 'fixture',
    targetEpisodeId: 'ep-target',
    episodeOutlines: outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'qualified-handler-port' },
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
function sourcePart(excerpt: string): string {
  return excerpt.replace(/^…/, '').replace(/…$/, '');
}
function expectWindow(excerpt: string, source: string, cap: number): void {
  const original = sourcePart(excerpt);
  expect(source).toContain(original);
  expect(original.length).toBeLessThanOrEqual(cap);
  expect(excerpt.length).toBeLessThanOrEqual(cap + 2); // omission markers are not source characters
  for (const character of original) {
    if (character.length === 1)
      expect(character.charCodeAt(0) < 0xd800 || character.charCodeAt(0) > 0xdfff).toBe(true);
  }
}
function bodyOf(output: string): string {
  return output.slice(output.indexOf('\n') + 1, output.lastIndexOf('\n_相关性:'));
}
function storyHit(bodyText: string): EntryHit {
  return {
    entryId: 'local',
    projectId: '00001',
    entryType: 'chapter',
    sourceKind: 'chapter',
    name: 'Local',
    bodyText,
    visibility: 'known',
    score: 1 / 61,
    chapterId: 'chapter-local',
    chapterIndex: 7,
    charStart: 0,
    charEnd: bodyText.length,
    paraStart: 0,
    paraEnd: 9,
  };
}
function craftHit(bodyText: string, craftId = 'global-doc'): CraftHit {
  return {
    craftId,
    craftType: 'playbook',
    sourceKind: 'user',
    name: 'Global',
    bodyText,
    score: 1 / 61,
  };
}
afterAll(() => {
  _setBundledSkillsDirForTest(undefined);
  closeDb();
}); // fixture retained, no directory cleanup

describe('contiguous literal evidence window', () => {
  it('preserves short text exactly, including its original whitespace and punctuation', () => {
    const text = '短文\n  原字、原标点…😀';
    expect(retrievalEvidenceWindow(text, '原字', 500)).toBe(text);
  });

  it.each([
    { label: 'head', text: `needle ${'a'.repeat(80)}`, prefix: false, suffix: true },
    {
      label: 'middle',
      text: `${'a'.repeat(80)} needle ${'b'.repeat(80)}`,
      prefix: true,
      suffix: true,
    },
    { label: 'tail', text: `${'a'.repeat(80)} needle`, prefix: true, suffix: false },
  ])('shows a $label match and truthful omitted sides', ({ text, prefix, suffix }) => {
    const result = retrievalEvidenceWindow(text, 'needle', 30);
    expect(result).toContain('needle');
    expect(result.startsWith('…')).toBe(prefix);
    expect(result.endsWith('…')).toBe(suffix);
    expectWindow(result, text, 30);
  });

  it('chooses the first literal occurrence deterministically with nearby original context', () => {
    const text = `${'x'.repeat(80)} BEFORE needle FIRST ${'y'.repeat(80)} needle SECOND`;
    const result = retrievalEvidenceWindow(text, 'needle', 32);
    expect(result).toContain('BEFORE needle FIRST');
    expect(result).not.toContain('SECOND');
    expectWindow(result, text, 32);
  });

  it('uses the real FTS sanitizer while retaining original mixed-case characters', () => {
    const text = `${'x'.repeat(100)} before NEEDLE OPAL after ${'y'.repeat(100)}`;
    const result = retrievalEvidenceWindow(text, ' "needle*:  opal" ', 40);
    expect(result).toContain('before NEEDLE OPAL after');
    expectWindow(result, text, 40);
  });

  it('treats regexp punctuation as literal, not an expansion pattern', () => {
    const text = `${'axb0 '.repeat(30)} found A.B[0] here ${'z'.repeat(60)}`;
    const result = retrievalEvidenceWindow(text, 'a.b[0]', 30);
    expect(result).toContain('found A.B[0] here');
    expectWindow(result, text, 30);
  });

  it('keeps CJK paragraphs and newlines as contiguous original text', () => {
    const text = `${'前文'.repeat(80)}\n旧桥旁，青铜密钥仍在石缝。\n后文${'继续'.repeat(80)}`;
    const result = retrievalEvidenceWindow(text, '青铜密钥', 40);
    expect(result).toContain('\n旧桥旁，青铜密钥仍在石缝。\n');
    expectWindow(result, text, 40);
  });

  it('does not shift original offsets when Unicode lowercase changes prefix length', () => {
    const text = `${'İ'.repeat(100)} before TARGET after ${'z'.repeat(80)}`;
    const result = retrievalEvidenceWindow(text, 'target', 30);
    expect(result).toContain('before TARGET after');
    expectWindow(result, text, 30);
  });

  it('rounds window and head-fallback boundaries inside surrogate pairs', () => {
    for (const query of ['needle', 'missing']) {
      const text = `${'😀'.repeat(11)}needle${'😀'.repeat(11)}`;
      const result = retrievalEvidenceWindow(text, query, 17);
      expectWindow(result, text, 17);
      if (query === 'needle') expect(result).toContain('needle');
    }
  });

  it.each(['', '   ', '"*:', 'no literal match'])(
    'keeps an honest head fallback for query %j',
    (query) => {
      const text = `original head ${'z'.repeat(80)} semantic tail`;
      expect(retrievalEvidenceWindow(text, query, 24)).toBe(`${text.slice(0, 24)}…`);
    },
  );

  it('marks a query phrase longer than the cap as an incomplete original preview', () => {
    const phrase = 'needle'.repeat(15);
    const text = `${'x'.repeat(50)}${phrase}${'y'.repeat(50)}`;
    const result = retrievalEvidenceWindow(text, phrase, 20);
    expect(result).toBe(`…${phrase.slice(0, 20)}…`);
    expectWindow(result, text, 20);
    expect(retrievalEvidenceWindow(text, phrase, 0)).toBe('');
  });

  it('keeps semantic-only preview and enclosing chapter provenance without a fabricated match/anchor', () => {
    const text = `${'head '.repeat(150)}semantic evidence elsewhere`;
    const hit = { ...storyHit(text), vecDistance: 0.2 };
    const output = formatHitsForLlm('concept with no literal occurrence', [hit]);
    expect(bodyOf(output)).toBe(`${text.slice(0, 500)}…`);
    expect(output).toContain('出处：第8章 第1-9段');
    expect(hit.bodyText).toBe(text);
  });

  it('applies the window to fallback card docs while retaining explicit missing-card exclusion', () => {
    const text = `${'intro '.repeat(200)}EXACT TAIL evidence`;
    const hit = craftHit(text, 'card:unavailable-context');
    const output = formatCraftHitsForLlm('exact tail', [hit]);
    expect(bodyOf(output)).toContain('EXACT TAIL evidence');
    expectWindow(bodyOf(output), text, 800);
    expect(
      formatCraftHitsForLlm('exact tail', [hit], undefined, {
        notes: new Map(),
        materialNames: new Map(),
      }),
    ).toBe('命中的手艺卡已删除或审阅状态已变化，本次无可注入的手艺内容。');
  });

  it('preserves verified-card teaching ranks and existing source anchor rendering', () => {
    const anchor = { chapterIndex: 0, charStart: 30, charEnd: 60, paraStart: 2, paraEnd: 4 };
    const teachings = (['approved', 'normal', 'rejected'] as const).map((rank) => ({
      teachingId: rank,
      materialId: 'material',
      materialContentHash: 'fixture',
      author: null,
      quote: `${rank} original quote`,
      anchor,
      rank,
      note: null,
      stale: false,
    }));
    const card: CraftCard = {
      cardId: 'fixture',
      category: 'qingxu',
      termId: 'term',
      title: 'Title',
      claim: { condensed: 'Original claim', points: [], scenarios: [], counterexamples: [] },
      tags: ['tag'],
      teachings,
      dispute: false,
      status: 'verified',
      rejectReason: null,
      confidence: 0.8,
      createdAt: 'fixture',
      updatedAt: 'fixture',
    };
    const hit = craftHit('entry fallback', 'card:fixture');
    const result = formatCraftHitsForLlm('quote', [hit], undefined, {
      notes: new Map([[hit.craftId, { card, termName: 'Term', categoryGloss: 'Gloss' }]]),
      materialNames: new Map([['material', 'Original material']]),
    });
    expect(result).toContain('approved original quote');
    expect(result).not.toContain('normal original quote');
    expect(result).not.toContain('rejected original quote');
    expect(result).toContain('段落 2–4 · 字符 30–60');
    expect(result).toContain('材料「Original material」');
  });
});

describe('real SQLite FTS to existing query handlers', () => {
  beforeEach(() => {
    closeDb();
    fixture.home = mkdtempSync(path.join(process.env.TEMP || tmpdir(), 'evidence-window-'));
    projectDir = path.join(fixture.home, 'local-work');
    foreignDir = path.join(fixture.home, 'foreign-work');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    allowPath(projectDir);
    doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Window fixture', 'novel'),
      episode_outlines: outlines,
      novel: {
        chapters: ['chapter-local', 'chapter-target'].map((id, sort_order) => ({
          id,
          title: id,
          sort_order,
          sections: [{ id: `s-${id}`, sort_order: 0, content_file: `chapters/${id}.md` }],
        })),
      },
    });
    saveProject(projectDir, doc);
    const db = getDb();
    const seedProject = db.prepare(`INSERT INTO projects
      (project_id, project_name, project_type, local_fingerprint, project_path) VALUES (?, ?, 'novel', ?, ?)`);
    seedProject.run('00001', 'Local', projectDir, projectDir);
    seedProject.run('00002', 'Foreign', foreignDir, foreignDir);
  });

  it('delivers an original tail phrase/context through query_story without foreign-work text or metadata loss', async () => {
    const text = `${'开场散文。\n'.repeat(400)}旧桥旁，NEEDLE OPAL仍藏于石缝，附近守卫可以作证。\n${'尾声'.repeat(80)}`;
    writeFileSync(path.join(projectDir, 'chapters/chapter-local.md'), text);
    await reindexChapter('00001', projectDir, 'chapter-local', { resolveModel: () => null });
    getDb()
      .prepare(`INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text)
      VALUES ('foreign', '00002', 'chapter', 'chapter', 'Foreign', 'NEEDLE OPAL FOREIGN_SECRET_MARKER')`)
      .run();
    const query = ' "needle*:  opal" ';
    const request = ctx({ query });
    const result = await queryStoryHandler(request);
    expect(result.metadata?.count).toBe(1);
    expect(narrativeReadUsageSchema.parse(result.metadata?.narrativeReadUsage)).toMatchObject({
      kind: 'story',
      sourceCount: 1,
      actualTime: 'unverified',
      scope: {
        workId: request.readContext!.workId,
        contextSha256: request.readContext!.contextSha256,
        h: request.readContext!.h,
        t: request.readContext!.t,
        pov: request.readContext!.pov,
      },
    });
    const hits = result.metadata?.hits as EntryHit[];
    expect(hits[0]).toMatchObject({
      projectId: '00001',
      sourceKind: 'chapter',
      chapterId: 'chapter-local',
      chapterIndex: 7,
    });
    expect(
      hits[0].entryId.startsWith(chapterEntryId('00001', 'chapter-local', 0).split('#')[0]),
    ).toBe(true);
    expect(text.slice(hits[0].charStart!, hits[0].charEnd!)).toBe(hits[0].bodyText);
    expect(hits[0].bodyText.length).toBeLessThanOrEqual(1000);
    expect(hits[0].ftsRank).toBeDefined(); // actual SQL match, not a synthetic returned hit
    expect(result.output).toContain('旧桥旁，NEEDLE OPAL仍藏于石缝，附近守卫可以作证。');
    expect(result.output).not.toContain('FOREIGN_SECRET_MARKER');
    expect(result.output).toContain('"mode":"expand"');
    expect(result.output).toContain('"evidenceHandle"');
    expect(result.output).not.toContain('"evidence_handle"');
    expect(result.output).toContain('published-prose');
    expectWindow(hits[0].bodyText, text, 1000);
  });

  it('delivers a global craft tail phrase through query_craft, preserving full-body metadata and global/project isolation', async () => {
    _setBundledSkillsDirForTest(null);
    const text = `${'Introduction paragraph.\n'.repeat(160)}Before SAPPHIRE PHRASE after the decisive original context.\n${'ending '.repeat(30)}`;
    const source = path.join(getCraftKbUserDir(), 'global.md');
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(
      source,
      `---\nid: global\ncraft_type: playbook\nsummary: Neutral heading\n---\n${text}`,
    );
    await reindexCraftDoc(source, 'user', { resolveSummaryModel: () => null });
    getDb()
      .prepare(`INSERT INTO closure_entry
      (entry_id, project_id, entry_type, name, body_text) VALUES ('project-decoy', '00001', 'character', 'Project decoy', 'SAPPHIRE PHRASE PROJECT_ONLY_MARKER')`)
      .run();
    const result = await queryCraftHandler(ctx({ query: 'sapphire phrase' }, projectDir, 'author'));
    expect(result.metadata?.count).toBe(1);
    const hits = result.metadata?.hits as CraftHit[];
    expect(hits[0]).toMatchObject({ craftId: 'global', sourceKind: 'user', bodyText: text });
    expect(hits[0].ftsRank).toBeDefined();
    expect(result.output).toContain('Before SAPPHIRE PHRASE after the decisive original context.');
    expect(result.output).not.toContain('PROJECT_ONLY_MARKER');
    expectWindow(bodyOf(result.output), text, 800);
  });

  it('preserves existing no-data, invalid-parameter and unregistered-project results', async () => {
    const miss = await queryStoryHandler(ctx({ query: 'absent' }));
    expect(miss.output).toContain('未找到与“absent”相关的条目。');
    expect(miss.output).toContain(
      '图检索: unavailable (runtime-not-started)；本次仅交付既有检索的合格依据。',
    );
    expect(miss.metadata?.narrativeReadUsage).toMatchObject({
      sourceCount: 0,
      sdk: { state: 'unavailable', reason: 'runtime-not-started' },
    });
    expect((await queryCraftHandler(ctx({ query: 'absent' }, projectDir, 'author'))).output).toBe(
      '未找到与 "absent" 相关的 craft 文档。',
    );
    expect((await queryStoryHandler(ctx({ query: 4 }))).metadata).toMatchObject({
      ok: false,
      reason: 'retrieval-unavailable',
    });
    expect((await queryCraftHandler(ctx({ query: 4 }, projectDir, 'author'))).output).toBe(
      '检索参数无效，请提供查询文本。',
    );
    expect(
      (
        await queryStoryHandler(
          ctx({ query: 'absent' }, path.resolve(fixture.home, 'not-registered')),
        )
      ).metadata,
    ).toMatchObject({ ok: false, error: 'project-not-registered' });
  });
});
