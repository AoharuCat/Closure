/**
 * Round 21 (Convergence Round 17) Shell Read Tools Dual-Track, Anti-Spoiler & Metadata Boundary Tests:
 * - Macro P0-1: `parse_document` (`parseDocumentHandlers.ts` + `toolExecution.ts`)
 * - Macro P0-2: `git_status` / `git_log` / `git_diff` (`gitHandlers.ts` + `toolExecution.ts`)
 * - Macro P1-1: `recall_story(mode: 'materials')` (`fileHandlers.ts` + `restrictedBlockSanitizer.ts`)
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  projectDocumentSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const testState = vi.hoisted(() => ({
  home: '',
  readContextResult: undefined as
    | { status: 'qualified'; context: NativeReadContext }
    | { status: 'unavailable'; reason: string }
    | undefined,
  forceDbFail: false,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => testState.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.home,
    isPackaged: false,
    getVersion: () => '0.5.0',
  },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  safeStorage: { isEncryptionAvailable: () => false },
  session: { defaultSession: { setProxy: vi.fn().mockResolvedValue(undefined) } },
  net: { fetch: vi.fn() },
  shell: { trashItem: vi.fn(async () => undefined) },
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      readNativeReadContext: vi.fn(
        async () => testState.readContextResult ?? { status: 'unavailable', reason: 'unanswered' },
      ),
    },
  };
});

vi.mock('../main/db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/index')>();
  return {
    ...actual,
    getDb: () => {
      if (testState.forceDbFail) throw new Error('simulated-sqlite-failure');
      return actual.getDb();
    },
  };
});

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { ensureClosureMaterialRatingScopeColumn } from '../main/db/materialIndexer';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { allowPath, revokePath } from '../main/ipc/pathGuard';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { initRepo } from '../main/ipc/gitIpc';
import {
  listFilesHandler,
  readFileHandler,
  searchHandler,
} from '../main/ipc/toolHandlers/fileHandlers';
import {
  createParseDocumentHandler,
  parseDocumentToMarkdown,
} from '../main/ipc/toolHandlers/parseDocumentHandlers';
import {
  gitDiffHandler,
  gitLogHandler,
  gitStatusHandler,
  proposeGitRestoreHandler,
} from '../main/ipc/toolHandlers/gitHandlers';
import {
  hasRestrictedFrontmatterDocument,
  stripRestrictedTextBlocks,
} from '../main/ipc/toolHandlers/restrictedBlockSanitizer';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const tempRoots: string[] = [];

function makeReadCtx(
  projectDir: string,
  workId: string,
  doc: ReturnType<typeof projectDocumentSchema.parse>,
  opts: {
    mode: 'plan' | 'bounded' | 'unavailable';
    pov?: 'author' | 'reader' | 'character';
    targetEpisodeId?: string;
    includeTargetPreEdit?: boolean;
  },
): NativeReadContext {
  if (opts.mode === 'unavailable') {
    return {
      version: 1,
      projectPath: projectDir,
      sessionId: 'sess-r21',
      workId,
      originalRequestId: 'req-r21',
      target: {},
      h: { kind: 'unavailable', reason: 'scope-expired' },
      t: { kind: 'unknown', reason: 'unavailable' },
      pov: { kind: opts.pov ?? 'author' },
      presentationOrder: {
        orderedEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
        witnessSha256: 'a'.repeat(64),
      },
      sourceHash: 'b'.repeat(64),
      contextSha256: 'c'.repeat(64),
    } as unknown as NativeReadContext;
  }
  const pov = opts.pov ?? 'author';
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: opts.mode === 'plan' ? 'whole-book-author-plan' : 'target-chapter',
      pov,
      ...(pov === 'character' ? { characterSubjectId: 'char-pub' } : {}),
    },
    projectPath: projectDir,
    workId,
    sessionId: 'sess-r21',
    originalRequestId: 'req-r21',
    targetEpisodeId: opts.targetEpisodeId ?? 'ep-1',
    episodeOutlines: doc.episode_outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: ['char-pub'],
    characterSubjects: [{ cardId: 'char-pub', subjectId: 'subj-pub' }],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'r21-fixture' },
    hash: sha,
  });
  if (!built.ok) throw new Error(built.reason);
  const ctx = structuredClone(built.context);
  if (
    opts.mode === 'bounded' &&
    opts.includeTargetPreEdit !== undefined &&
    ctx.h.kind === 'chapter-bounded'
  ) {
    (ctx.h as { includeTargetPreEdit: boolean }).includeTargetPreEdit = opts.includeTargetPreEdit;
  }
  return ctx;
}

function seedFixtureProject(
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
) {
  const projectDir = path.join(
    testState.home,
    `proj-${profile}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings', 'r18'), { recursive: true });
  mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
  mkdirSync(path.join(projectDir, 'research'), { recursive: true });
  mkdirSync(path.join(projectDir, 'references'), { recursive: true });
  mkdirSync(path.join(projectDir, 'assets'), { recursive: true });
  mkdirSync(path.join(projectDir, '.closure', 'runtime'), { recursive: true });
  allowPath(projectDir);

  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
    JSON.stringify({
      'ch-2': { distributionMode: 'internal_unlocked', canonMemoryPolicy: 'isolated_if_branch' },
      'ep-2': { distributionMode: 'internal_unlocked', canonMemoryPolicy: 'isolated_if_branch' },
    }),
    'utf-8',
  );

  const base = createEmptyProjectDocument(`R21 ${profile}`, 'novel');
  const doc = projectDocumentSchema.parse({
    ...base,
    asset_cards: [
      { id: 'char-pub', name: '林青', type: 'character', details: { role: '主角' } },
      {
        id: 'char-r18',
        name: '魅魔夜姬',
        type: 'character',
        tags: ['r18'],
        details: { role: 'R18隐藏角色' },
      },
    ],
    episode_outlines: [
      { id: 'ep-1', index: 1, title: '第一集：公开初遇' },
      { id: 'ep-2', index: 2, title: '第二集：里番暗室' },
      { id: 'ep-3', index: 3, title: '第三集：终局真相' },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章公开',
          sort_order: 0,
          episodeRefs: ['ep-1'],
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
        },
        {
          id: 'ch-2',
          title: '第二章R18',
          sort_order: 1,
          episodeRefs: ['ep-2'],
          distribution_mode: 'internal_unlocked',
          sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
        },
        {
          id: 'ch-3',
          title: '第三章终局剧透',
          sort_order: 2,
          episodeRefs: ['ep-3'],
          sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/ch-3.md' }],
        },
      ],
    },
  });
  saveProject(projectDir, doc);

  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-1.md'),
    '# 第一章 公开初遇\n林青步入风雪古城。\n<adult_only>内联成人秘密段落_INLINE_R18_CH1</adult_only>\n<!-- AUTHOR_ONLY -->作者暗线备忘_AUTHOR_SECRET<!-- /AUTHOR_ONLY -->\n公开结尾段落。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-2.md'),
    '# 第二章 R18里番\n这是成人专属章节正文_CH2_R18_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-3.md'),
    '# 第三章 终局剧透\n幕后真凶竟然是师父_CH3_FUTURE_SPOILER。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'r18', 'secret-lore.md'),
    '# R18设定\n禁忌设定正文_R18_SETTING_SECRET\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'materials', 'public-ref.md'),
    '# 公开考据\n宋代建筑考据_PUBLIC_REF。\n<!-- ADULT_ONLY -->隐藏成人注释_INLINE_MAT_R18<!-- /ADULT_ONLY -->\n安全参考结论。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'materials', 'db-adult.md'),
    '# 数据库标记成人资料\n无frontmatter的R18材料正文_DB_ADULT_MAT_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'materials', 'db-adult-pdf.pdf'),
    '%PDF-1.4\nfake pdf',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'materials', 'db-adult-pdf.md'),
    '# 派生成人PDF文本\n派生出来的成人正文_DERIVED_ADULT_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'research', 'bom-adult.md'),
    '\uFEFF---\nrating_scope: adult_only\ntitle: 禁忌考据\n---\n\nBOM前置成人正文_BOM_FM_ADULT_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'references', 'r18-fm.md'),
    '---\ncontent_rating: r18\n---\n\n内容分级R18参考正文_CR_R18_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'materials', 'unlocked-fm.md'),
    '---\ndistribution_mode: internal_unlocked\nadultOnly: true\n---\n\n内部解限资料正文_DIST_UNLOCKED_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'assets', 'adult-cg.png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  writeFileSync(
    path.join(projectDir, '.closure', 'runtime', 'internal.txt'),
    'INTERNAL_CLOSURE_SECRET',
    'utf-8',
  );

  const reg = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: path.resolve(projectDir),
  });
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  const insertMat = db.prepare(`
    INSERT INTO closure_material (
      material_id, scope, project_id, kind, name, source_path, format,
      provenance_json, quality_json, chapters_json, chunk_spans_json,
      content_hash, char_count, status, rating_scope
    ) VALUES (?, 'project', ?, 'prose', ?, ?, ?, ?, '{}', '[]', '[]', 'hash', 100, 'ready', ?)
  `);
  insertMat.run(
    'mat-adult-md',
    reg.projectId,
    'db-adult',
    'materials/db-adult.md',
    'md',
    JSON.stringify({ sourcePath: 'materials/db-adult.md' }),
    'adult_only',
  );
  insertMat.run(
    'mat-adult-pdf',
    reg.projectId,
    'db-adult-pdf',
    'materials/db-adult-pdf.pdf',
    'pdf',
    JSON.stringify({ sourcePath: 'materials/db-adult-pdf.pdf' }),
    'adult_only',
  );
  insertMat.run(
    'mat-public-md',
    reg.projectId,
    'public-ref',
    'materials/public-ref.md',
    'md',
    JSON.stringify({ sourcePath: 'materials/public-ref.md' }),
    'general',
  );

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS closure_visual_assets (
        asset_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        rating_scope TEXT NOT NULL DEFAULT 'general'
      );
    `);
    db.prepare(
      "INSERT OR REPLACE INTO closure_visual_assets (asset_id, project_id, relative_path, rating_scope) VALUES (?, ?, ?, 'adult_only')",
    ).run('vis-adult-1', reg.projectId, 'assets/adult-cg.png');
  } catch {
    // if schema has additional NOT NULL columns in full DB migration, insert minimal valid row
    try {
      const cols = db.prepare('PRAGMA table_info("closure_visual_assets")').all() as Array<{
        name: string;
        notnull: number;
        dflt_value: unknown;
      }>;
      if (cols.length > 0) {
        const now = new Date().toISOString();
        const vals: Record<string, unknown> = {
          asset_id: 'vis-adult-1',
          id: 'vis-adult-1',
          project_id: reg.projectId,
          relative_path: 'assets/adult-cg.png',
          sha256: '0'.repeat(64),
          mime_type: 'image/png',
          byte_size: 8,
          width: 1,
          height: 1,
          rating_scope: 'adult_only',
          source_kind: 'generated',
          created_at: now,
          updated_at: now,
        };
        const chosen = cols.filter((c) => c.name in vals);
        db.prepare(
          `INSERT OR REPLACE INTO closure_visual_assets (${chosen.map((c) => c.name).join(', ')}) VALUES (${chosen.map(() => '?').join(', ')})`,
        ).run(...chosen.map((c) => vals[c.name]));
      }
    } catch {
      /* ignore */
    }
  }

  return { projectDir, projectId: reg.projectId, workId: doc.meta.id, doc };
}

beforeEach(() => {
  testState.forceDbFail = false;
  testState.readContextResult = undefined;
  const root = mkdtempSync(path.join(tmpdir(), 'r21-shell-reads-'));
  tempRoots.push(root);
  testState.home = root;
  mkdirSync(path.join(root, '.orison', 'data'), { recursive: true });
  closeDb();
  resetSqliteVecState();
});

afterEach(() => {
  testState.forceDbFail = false;
  testState.readContextResult = undefined;
  closeDb();
  resetSqliteVecState();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    revokePath(dir);
    rmBestEffort(dir);
  }
});

afterAll(() => {
  closeDb();
});

describe('Macro P1-1 — restrictedBlockSanitizer whole-doc frontmatter & inline block stripping', () => {
  it('detects BOM + adult/author frontmatter markers and suppresses whole document body instead of leaking body', () => {
    const bomDoc = '\uFEFF---\nrating_scope: adult_only\n---\n\nR18_BODY_MUST_NEVER_LEAK\n';
    const crDoc = '---\ncontent_rating: r18\n---\n\nR18_CR_BODY_MUST_NEVER_LEAK\n';
    const distDoc =
      '---\ndistribution_mode: internal_unlocked\nadultOnly: true\n---\n\nDIST_BODY_MUST_NEVER_LEAK\n';
    const safeDoc =
      '---\nrating_scope: general\n---\n\n公开正文。\n<adult_only>内联成人块</adult_only>\n<!-- ADULT_ONLY -->注释成人块<!-- /ADULT_ONLY -->\n[ADULT_ONLY]方括号成人块[/ADULT_ONLY]\n安全结尾。';

    expect(hasRestrictedFrontmatterDocument(bomDoc)).toBe(true);
    expect(hasRestrictedFrontmatterDocument(crDoc)).toBe(true);
    expect(hasRestrictedFrontmatterDocument(distDoc)).toBe(true);
    expect(hasRestrictedFrontmatterDocument(safeDoc)).toBe(false);

    expect(
      stripRestrictedTextBlocks(bomDoc, { stripAuthorOnly: false, stripAdultOnly: true }),
    ).toBe('');
    expect(stripRestrictedTextBlocks(crDoc, { stripAuthorOnly: false, stripAdultOnly: true })).toBe(
      '',
    );
    expect(
      stripRestrictedTextBlocks(distDoc, { stripAuthorOnly: false, stripAdultOnly: true }),
    ).toBe('');

    const sanitized = stripRestrictedTextBlocks(safeDoc, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(sanitized).toContain('公开正文');
    expect(sanitized).toContain('安全结尾');
    expect(sanitized).not.toContain('内联成人块');
    expect(sanitized).not.toContain('注释成人块');
    expect(sanitized).not.toContain('方括号成人块');
  });
});

describe('Macro P1-1 — fileHandlers (recall_story materials) SQLite rating_scope & frontmatter isolation', () => {
  it('hides SQLite adult_only materials, derived .md, BOM/frontmatter adult docs, and settings/r18 in list_files/search and rejects whole file in read_file', async () => {
    const fix = seedFixtureProject('dual_track_hybrid');
    const boundedAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'author',
      targetEpisodeId: 'ep-1',
    });
    const wholeBookAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'plan',
      pov: 'author',
    });

    for (const rc of [boundedAuthor, wholeBookAuthor]) {
      // list_files hides SQLite adult_only, derived adult .md, and frontmatter adult files without leaking names
      const matList = await listFilesHandler({
        params: { dirPath: 'materials', recursive: true },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: rc,
      });
      expect(matList.output).toContain('public-ref.md');
      expect(matList.output).not.toContain('db-adult.md');
      expect(matList.output).not.toContain('db-adult-pdf');
      expect(matList.output).not.toContain('unlocked-fm.md');

      const resList = await listFilesHandler({
        params: { dirPath: 'research', recursive: true },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: rc,
      });
      expect(resList.output).not.toContain('bom-adult.md');
      expect(resList.metadata?.count).toBe(0);

      // read_file rejects whole adult documents (never strips header and returns body!)
      for (const blockedPath of [
        'materials/db-adult.md',
        'materials/db-adult-pdf.md',
        'research/bom-adult.md',
        'references/r18-fm.md',
        'materials/unlocked-fm.md',
        'settings/r18/secret-lore.md',
      ]) {
        const res = await readFileHandler({
          params: { filePath: blockedPath },
          projectDir: fix.projectDir,
          sessionId: 's1',
          abort: new AbortController().signal,
          readContext: rc,
        });
        expect(res.metadata?.ok, blockedPath).toBe(false);
        expect(res.output, blockedPath).not.toMatch(/SECRET/);
      }

      // read_file allows public material and strips inline ADULT_ONLY comment blocks
      const pubRes = await readFileHandler({
        params: { filePath: 'materials/public-ref.md' },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: rc,
      });
      expect(pubRes.output).toContain('宋代建筑考据_PUBLIC_REF');
      expect(pubRes.output).toContain('安全参考结论');
      expect(pubRes.output).not.toContain('INLINE_MAT_R18');

      // search never hits hidden adult materials
      const searchRes = await searchHandler({
        params: { query: 'SECRET' },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: rc,
      });
      expect(searchRes.output).not.toContain('DB_ADULT_MAT_SECRET');
      expect(searchRes.output).not.toContain('BOM_FM_ADULT_SECRET');
      expect(searchRes.output).not.toContain('CR_R18_SECRET');
      expect(searchRes.output).not.toContain('R18_SETTING_SECRET');
    }

    // Symlink alias pointing to SQLite adult_only material is also rejected via realpath check
    const aliasPath = path.join(fix.projectDir, 'materials', 'innocent-alias.md');
    let symlinkCreated = false;
    try {
      symlinkSync(path.join(fix.projectDir, 'materials', 'db-adult.md'), aliasPath);
      symlinkCreated = true;
    } catch {
      /* Windows without symlink privilege */
    }
    if (symlinkCreated) {
      const symRes = await readFileHandler({
        params: { filePath: 'materials/innocent-alias.md' },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: wholeBookAuthor,
      });
      expect(symRes.metadata?.ok).toBe(false);
      expect(symRes.output).not.toContain('DB_ADULT_MAT_SECRET');
    }

    // Graceful degradation when SQLite throws: never crashes and frontmatter/path guard still blocks
    testState.forceDbFail = true;
    const degradedRes = await readFileHandler({
      params: { filePath: 'research/bom-adult.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(degradedRes.metadata?.ok).toBe(false);
    expect(degradedRes.output).not.toContain('BOM_FM_ADULT_SECRET');
  });

  it('allows adult_only materials when project profile is adult_native_r18 (allowAdult=true)', async () => {
    const fix = seedFixtureProject('adult_native_r18');
    const wholeBookAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'plan',
      pov: 'author',
    });
    const res = await readFileHandler({
      params: { filePath: 'research/bom-adult.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(res.output).toContain('BOM_FM_ADULT_SECRET');
  });
});

describe('Macro P0-1 — parse_document dual-track, anti-spoiler, POV & internal metadata isolation', () => {
  it('blocks .closure/.orison/.git, non-author POV, unavailable scope, R18/future chapters, adult materials & settings with zero existence oracle', async () => {
    const fix = seedFixtureProject('dual_track_hybrid');
    const parseDoc = createParseDocumentHandler({
      parseMineruPdf: async () => ({
        ok: true,
        kind: 'pdf',
        via: 'endpoint-mineru',
        pages: 1,
        content: 'PDF_ADULT_BODY_SECRET',
        notes: [],
      }),
    });
    const wholeBookAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'plan',
      pov: 'author',
    });
    const boundedAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'author',
      targetEpisodeId: 'ep-1',
    });
    const characterCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'character',
      targetEpisodeId: 'ep-1',
    });
    const readerCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'reader',
      targetEpisodeId: 'ep-2',
      includeTargetPreEdit: false,
    });
    const unavailableCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'unavailable',
      pov: 'author',
    });

    // 1. Internal metadata dirs always rejected before disk read
    mkdirSync(path.join(fix.projectDir, '.orison', 'runtime'), { recursive: true });
    writeFileSync(
      path.join(fix.projectDir, '.orison', 'runtime', 'legacy.txt'),
      'INTERNAL_ORISON_SECRET',
      'utf-8',
    );
    await expect(
      parseDoc({
        params: { filePath: '.closure/runtime/internal.txt' },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: wholeBookAuthor,
      }),
    ).rejects.toThrow();
    await expect(
      parseDoc({
        params: { filePath: '.orison/runtime/legacy.txt' },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: wholeBookAuthor,
      }),
    ).rejects.toThrow();
    await expect(
      parseDoc({
        params: { filePath: '.git/HEAD' },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: wholeBookAuthor,
      }),
    ).rejects.toThrow();

    // 2. Character POV Fail-Closed on all targets; unavailable chapter-horizon blocks chapters & adult materials while allowing public static reference dirs for author POV
    const charChRes = await parseDoc({
      params: { filePath: 'chapters/ch-1.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: characterCtx,
    });
    const charMatRes = await parseDoc({
      params: { filePath: 'materials/public-ref.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: characterCtx,
    });
    expect(charChRes.metadata?.ok).toBe(false);
    expect(charMatRes.metadata?.ok).toBe(false);
    expect(charChRes.output).toBe(charMatRes.output);

    const unavailChRes = await parseDoc({
      params: { filePath: 'chapters/ch-1.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: unavailableCtx,
    });
    const unavailAdultMatRes = await parseDoc({
      params: { filePath: 'materials/adult-ref.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: unavailableCtx,
    });
    expect(unavailChRes.metadata?.ok).toBe(false);
    expect(unavailAdultMatRes.metadata?.ok).toBe(false);
    expect(unavailChRes.output).toBe(unavailAdultMatRes.output);
    const unavailPublicMatRes = await parseDoc({
      params: { filePath: 'materials/public-ref.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: unavailableCtx,
    });
    expect(unavailPublicMatRes.metadata?.ok).not.toBe(false);

    // 3. Reader bounded POV: blocked on materials/R18/future; allowed on past ch-1 with BOTH author_only & adult_only stripped
    const readerMat = await parseDoc({
      params: { filePath: 'materials/public-ref.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: readerCtx,
    });
    expect(readerMat.metadata?.ok).toBe(false);
    const readerPast = await parseDoc({
      params: { filePath: 'chapters/ch-1.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: readerCtx,
    });
    expect(readerPast.output).toContain('林青步入风雪古城');
    expect(readerPast.output).not.toContain('INLINE_R18_CH1');
    expect(readerPast.output).not.toContain('AUTHOR_SECRET');

    // 4. Author bounded POV: blocks R18 chapter, future spoiler chapter, adult SQLite material/PDF, settings/r18, BOM frontmatter with identical refusal (no existence oracle)
    const r18Ch = await parseDoc({
      params: { filePath: 'chapters/ch-2.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    const futureCh = await parseDoc({
      params: { filePath: 'chapters/ch-3.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    const missingCh = await parseDoc({
      params: { filePath: 'chapters/ch-999.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    const adultPdf = await parseDoc({
      params: { filePath: 'materials/db-adult-pdf.pdf' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    const adultBom = await parseDoc({
      params: { filePath: 'research/bom-adult.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    const adultSetting = await parseDoc({
      params: { filePath: 'settings/r18/secret-lore.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });

    for (const r of [r18Ch, futureCh, missingCh, adultPdf, adultBom, adultSetting]) {
      expect(r.metadata?.ok).toBe(false);
      expect(r.output).toBe(r18Ch.output);
      expect(r.output).not.toMatch(/SECRET|SPOILER/);
    }

    // 5. Allowed public material & chapter have inline adult blocks stripped
    const okCh1 = await parseDoc({
      params: { filePath: 'chapters/ch-1.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(okCh1.output).toContain('林青步入风雪古城');
    expect(okCh1.output).not.toContain('INLINE_R18_CH1');
    const okMat = await parseDoc({
      params: { filePath: 'materials/public-ref.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(okMat.output).toContain('宋代建筑考据_PUBLIC_REF');
    expect(okMat.output).not.toContain('INLINE_MAT_R18');

    // 6. Through handleToolExecute: toolExecution injects host-qualified readContext & propagates source-changed
    testState.readContextResult = { status: 'qualified', context: characterCtx };
    const viaExecChar = await handleToolExecute({
      toolId: 'parse_document',
      params: { filePath: 'materials/public-ref.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 's1', originalRequestId: 'req-1' },
    });
    expect(viaExecChar.metadata?.ok).toBe(false);
    expect(viaExecChar.output).not.toContain('PUBLIC_REF');

    testState.readContextResult = { status: 'unavailable', reason: 'source-changed' };
    const viaExecDrift = await handleToolExecute({
      toolId: 'parse_document',
      params: { filePath: 'materials/public-ref.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 's1', originalRequestId: 'req-1' },
    });
    expect(viaExecDrift.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:source-changed',
    });
  });
});

describe('Macro P0-2 — git_status / git_log / git_diff dual-track, anti-spoiler & POV isolation', () => {
  it('blocks non-author/unavailable scope, filters restricted paths in status/diff, sanitizes inline adult diff, and hides/redacts restricted commits in log', async () => {
    const fix = seedFixtureProject('dual_track_hybrid');
    const author = { name: 'Author', email: 'author@closure.local' };

    // Initial commit with ch-1 + public-ref
    await initRepo(fix.projectDir);
    await git.add({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      filepath: 'chapters/ch-1.md',
    });
    await git.add({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      filepath: 'materials/public-ref.md',
    });
    await git.commit({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      message: 'feat: 第一章公开初遇定稿',
      author,
    });

    // Commit 2: R18-only commit
    await git.add({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      filepath: 'chapters/ch-2.md',
    });
    await git.commit({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      message: 'feat: ch-2 魅魔夜姬R18里番私密章',
      author,
    });

    // Commit 3: Future-only commit
    await git.add({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      filepath: 'chapters/ch-3.md',
    });
    await git.commit({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      message: 'feat: ch-3 第三章终局剧透真相',
      author,
    });

    // Commit 4: Mixed commit touching public ch-1 + R18 setting
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-1.md'),
      '# 第一章 公开初遇\n林青步入风雪古城（二校）。\n公开结尾段落。\n',
      'utf-8',
    );
    await git.add({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      filepath: 'chapters/ch-1.md',
    });
    await git.add({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      filepath: 'settings/r18/secret-lore.md',
    });
    await git.commit({
      fs: await import('node:fs'),
      dir: fix.projectDir,
      message: 'chore: 修订第一章与R18禁忌设定',
      author,
    });

    // Dirty working tree: modify ch-1 (adding both public edit and inline adult block), ch-2 (R18), ch-3 (future), db-adult.md, adult-cg.png, project.yaml
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-1.md'),
      '# 第一章 公开初遇\n林青步入风雪古城（三校公开修改）。\n<adult_only>工作区新增内联成人文本_WORKTREE_INLINE_R18</adult_only>\n公开结尾段落。\n',
      'utf-8',
    );
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-2.md'),
      '# 第二章 R18\n修改后的R18正文_CH2_DIRTY_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-3.md'),
      '# 第三章 未来\n修改后的未来剧透_CH3_DIRTY_SPOILER\n',
      'utf-8',
    );
    writeFileSync(
      path.join(fix.projectDir, 'materials', 'db-adult.md'),
      '修改后的成人资料_MAT_DIRTY_SECRET\n',
      'utf-8',
    );

    const boundedAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'author',
      targetEpisodeId: 'ep-1',
    });
    const characterCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'character',
      targetEpisodeId: 'ep-1',
    });
    const readerCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'reader',
      targetEpisodeId: 'ep-1',
    });
    const unavailableCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'unavailable',
      pov: 'author',
    });

    // 1. Non-author POV & unavailable scope Fail-Closed on git_status, git_log, git_diff
    for (const badCtx of [characterCtx, readerCtx, unavailableCtx]) {
      expect(
        (
          await gitStatusHandler({
            params: {},
            projectDir: fix.projectDir,
            sessionId: 's1',
            abort: new AbortController().signal,
            readContext: badCtx,
          })
        ).metadata?.ok,
      ).toBe(false);
      expect(
        (
          await gitLogHandler({
            params: {},
            projectDir: fix.projectDir,
            sessionId: 's1',
            abort: new AbortController().signal,
            readContext: badCtx,
          })
        ).metadata?.ok,
      ).toBe(false);
      expect(
        (
          await gitDiffHandler({
            params: {},
            projectDir: fix.projectDir,
            sessionId: 's1',
            abort: new AbortController().signal,
            readContext: badCtx,
          })
        ).metadata?.ok,
      ).toBe(false);
    }

    // 2. git_status under bounded public author: hides R18 ch-2, future ch-3, settings/r18, adult materials, adult visual asset, project.yaml
    const statusRes = await gitStatusHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(statusRes.output).toContain('chapters/ch-1.md');
    expect(statusRes.output).not.toContain('ch-2.md');
    expect(statusRes.output).not.toContain('ch-3.md');
    expect(statusRes.output).not.toContain('settings/r18');
    expect(statusRes.output).not.toContain('db-adult');
    expect(statusRes.output).not.toContain('bom-adult');
    expect(statusRes.output).not.toContain('adult-cg.png');
    expect(statusRes.output).not.toContain('project.yaml');

    // 3. git_diff explicit filepath on restricted paths -> Fail-Closed refused
    for (const restrictedFile of [
      'chapters/ch-2.md',
      'chapters/ch-3.md',
      'settings/r18/secret-lore.md',
      'materials/db-adult.md',
      'research/bom-adult.md',
      'project.yaml',
    ]) {
      const diffRestricted = await gitDiffHandler({
        params: { filepath: restrictedFile },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: boundedAuthor,
      });
      expect(diffRestricted.metadata?.ok, restrictedFile).toBe(false);
      expect(diffRestricted.output, restrictedFile).not.toMatch(/SECRET|SPOILER/);
    }

    // 4. Unscoped git_diff excludes all restricted files and strips inline adult block from ch-1 diff
    const unscopedDiff = await gitDiffHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(unscopedDiff.output).toContain('chapters/ch-1.md');
    expect(unscopedDiff.output).toContain('三校公开修改');
    expect(unscopedDiff.output).not.toContain('WORKTREE_INLINE_R18');
    expect(unscopedDiff.output).not.toContain('CH2_DIRTY_SECRET');
    expect(unscopedDiff.output).not.toContain('CH3_DIRTY_SPOILER');
    expect(unscopedDiff.output).not.toContain('MAT_DIRTY_SECRET');
    expect(unscopedDiff.output).not.toContain('project.yaml');

    // 5. git_log explicit restricted filepath -> Fail-Closed refused; unscoped log hides R18-only & future-only commits and redacts mixed commit message
    const logRestricted = await gitLogHandler({
      params: { filepath: 'chapters/ch-2.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(logRestricted.metadata?.ok).toBe(false);

    const logRes = await gitLogHandler({
      params: { depth: 20 },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(logRes.output).toContain('第一章公开初遇定稿');
    expect(logRes.output).toContain('（已脱敏版本节点）');
    expect(logRes.output).not.toContain('魅魔夜姬');
    expect(logRes.output).not.toContain('终局剧透');
    expect(logRes.output).not.toContain('R18禁忌设定');

    // 6. Through handleToolExecute: toolExecution wires git_diff / git_status / git_log into rawRead
    testState.readContextResult = { status: 'qualified', context: characterCtx };
    const execDiffChar = await handleToolExecute({
      toolId: 'git_diff',
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 's1', originalRequestId: 'req-git' },
    });
    expect(execDiffChar.metadata?.ok).toBe(false);

    testState.readContextResult = { status: 'unavailable', reason: 'source-changed' };
    const execStatusDrift = await handleToolExecute({
      toolId: 'git_status',
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 's1', originalRequestId: 'req-git' },
    });
    expect(execStatusDrift.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:source-changed',
    });
  });

  it('allows full-book author git_status / git_diff / git_log on adult_native_r18 project without false-blocking', async () => {
    const fix = seedFixtureProject('adult_native_r18');
    await initRepo(fix.projectDir);
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-2.md'),
      '# 第二章 R18\n作者全书修订版\n',
      'utf-8',
    );
    const wholeBookAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'plan',
      pov: 'author',
    });

    const statusRes = await gitStatusHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(statusRes.output).toContain('chapters/ch-2.md');

    const diffRes = await gitDiffHandler({
      params: { filepath: 'chapters/ch-2.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(diffRes.output).toContain('作者全书修订版');
  });
});

describe('Round 21 R1 Review Remediation (P1-1 / P1-2 / P1-3 / P2-7 / P2-8 / NIT-1)', () => {
  it('P1-1: mixed-case deleted/historical R18 chapter (Chapter02.md) stays blocked in git_status, git_diff, and git_log', async () => {
    const fix = seedFixtureProject('dual_track_hybrid');
    const fsMod = await import('node:fs');
    const author = { name: 'Author', email: 'author@closure.local' };

    // Add mixed-case R18 chapter Chapter02.md into project.yaml & overrides
    const updatedDoc = projectDocumentSchema.parse({
      ...fix.doc,
      novel: {
        chapters: [
          ...fix.doc.novel!.chapters,
          {
            id: 'Chapter02',
            title: '混合大小写成人章',
            sort_order: 3,
            distribution_mode: 'internal_unlocked',
            sections: [{ id: 's-mixed', sort_order: 0, content_file: 'chapters/Chapter02.md' }],
          },
        ],
      },
    });
    saveProject(fix.projectDir, updatedDoc);
    writeFileSync(
      path.join(fix.projectDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-2': { distributionMode: 'internal_unlocked', canonMemoryPolicy: 'isolated_if_branch' },
        Chapter02: {
          distributionMode: 'internal_unlocked',
          canonMemoryPolicy: 'isolated_if_branch',
        },
      }),
      'utf-8',
    );
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'Chapter02.md'),
      '# 混合大小写成人章\nMIXED_CASE_R18_SECRET\n',
      'utf-8',
    );

    await initRepo(fix.projectDir);
    await git.add({ fs: fsMod, dir: fix.projectDir, filepath: 'chapters/Chapter02.md' });
    await git.commit({
      fs: fsMod,
      dir: fix.projectDir,
      message: 'feat: add Chapter02 mixed case',
      author,
    });

    // Delete Chapter02.md from worktree so existsSync(fullPath) is false
    unlinkSync(path.join(fix.projectDir, 'chapters', 'Chapter02.md'));

    const wholeBookAuthor = makeReadCtx(fix.projectDir, fix.workId, updatedDoc, {
      mode: 'plan',
      pov: 'author',
    });

    const statusRes = await gitStatusHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(statusRes.output).not.toMatch(/Chapter02/i);

    const diffExact = await gitDiffHandler({
      params: { filepath: 'chapters/Chapter02.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(diffExact.metadata?.ok).toBe(false);
    expect(diffExact.output).not.toContain('MIXED_CASE_R18_SECRET');

    const diffLower = await gitDiffHandler({
      params: { filepath: 'chapters/chapter02.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(diffLower.metadata?.ok).toBe(false);

    const unscopedDiff = await gitDiffHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(unscopedDiff.output).not.toContain('MIXED_CASE_R18_SECRET');
    expect(unscopedDiff.output).not.toMatch(/Chapter02/i);

    const logRes = await gitLogHandler({
      params: { depth: 20 },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(logRes.output).not.toMatch(/Chapter02/i);
  });

  it('P1-2: propose_git_restore enforces scope/dual-track (including via toolExecution rawRead), and deleted frontmatter-only adult files stay hidden in git_status & git_log', async () => {
    const fix = seedFixtureProject('dual_track_hybrid');
    const fsMod = await import('node:fs');
    const author = { name: 'Author', email: 'author@closure.local' };

    await initRepo(fix.projectDir);
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-1.md'),
      '# 第一章 公开初遇\n初稿公开正文。\n',
      'utf-8',
    );
    await git.add({ fs: fsMod, dir: fix.projectDir, filepath: 'chapters/ch-1.md' });
    const baseOid = await git.commit({
      fs: fsMod,
      dir: fix.projectDir,
      message: 'feat: ch-1 公开初稿',
      author,
    });

    // Commit modifying frontmatter-only adult file (not in SQLite, not in settings/r18)
    writeFileSync(
      path.join(fix.projectDir, 'research', 'bom-adult.md'),
      '\uFEFF---\nrating_scope: adult_only\ntitle: 禁忌考据v2\n---\n\nBOM前置成人正文v2_BOM_FM_ADULT_SECRET。\n',
      'utf-8',
    );
    await git.add({ fs: fsMod, dir: fix.projectDir, filepath: 'research/bom-adult.md' });
    const adultFmOid = await git.commit({
      fs: fsMod,
      dir: fix.projectDir,
      message: 'feat: add secret research note',
      author,
    });

    // Commit modifying R18 chapter with tag
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-2.md'),
      '# 第二章 R18里番\n第二版R18私密正文_CH2_R18_V2。\n',
      'utf-8',
    );
    await git.add({ fs: fsMod, dir: fix.projectDir, filepath: 'chapters/ch-2.md' });
    const r18Oid = await git.commit({
      fs: fsMod,
      dir: fix.projectDir,
      message: 'feat: ch-2 魅魔夜姬R18里番',
      author,
    });
    await git.tag({ fs: fsMod, dir: fix.projectDir, ref: 'r18/ch-2-secret', object: r18Oid });

    // Delete frontmatter-only adult file in worktree
    unlinkSync(path.join(fix.projectDir, 'research', 'bom-adult.md'));
    // Modify ch-1 in worktree so baseOid restore still has a legitimate public affected file
    writeFileSync(
      path.join(fix.projectDir, 'chapters', 'ch-1.md'),
      '# 第一章 公开初遇\n修改版公开正文。\n',
      'utf-8',
    );

    const boundedAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'author',
      targetEpisodeId: 'ep-1',
    });
    const characterCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'character',
      targetEpisodeId: 'ep-1',
    });
    const unavailableCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'unavailable',
      pov: 'author',
    });

    // (B) Deleted frontmatter-only adult file must NOT leak in git_status or git_log
    const statusRes = await gitStatusHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(statusRes.output).toContain('chapters/ch-1.md');
    expect(statusRes.output).not.toContain('bom-adult.md');

    const logRes = await gitLogHandler({
      params: { depth: 20 },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(logRes.output).toContain('ch-1 公开初稿');
    expect(logRes.output).not.toContain('add secret research note');
    expect(logRes.output).not.toContain('r18/ch-2-secret');

    const logByFile = await gitLogHandler({
      params: { filepath: 'research/bom-adult.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(logByFile.metadata?.ok).toBe(false);

    // (A) propose_git_restore blocks character/unavailable directly AND via handleToolExecute (rawRead)
    for (const badCtx of [characterCtx, unavailableCtx]) {
      const res = await proposeGitRestoreHandler({
        params: { targetOid: baseOid },
        projectDir: fix.projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: badCtx,
      });
      expect(res.metadata?.ok).toBe(false);
    }
    testState.readContextResult = { status: 'qualified', context: characterCtx };
    const execPropChar = await handleToolExecute({
      toolId: 'propose_git_restore',
      params: { targetOid: baseOid },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 's1', originalRequestId: 'req-prop' },
    });
    expect(execPropChar.metadata?.ok).toBe(false);

    testState.readContextResult = { status: 'unavailable', reason: 'source-changed' };
    const execPropDrift = await handleToolExecute({
      toolId: 'propose_git_restore',
      params: { targetOid: baseOid },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 's1', originalRequestId: 'req-prop' },
    });
    expect(execPropDrift.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:source-changed',
    });

    // propose_git_restore targeting R18-only or frontmatter-adult-only commit OID -> Fail-Closed refused
    const propR18 = await proposeGitRestoreHandler({
      params: { targetOid: r18Oid },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(propR18.metadata?.ok).toBe(false);
    const propAdultFm = await proposeGitRestoreHandler({
      params: { targetOid: adultFmOid },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(propAdultFm.metadata?.ok).toBe(false);

    // propose_git_restore targeting valid public baseOid -> filters out restricted files/chapters/tags/dirty count
    const propBase = await proposeGitRestoreHandler({
      params: { targetOid: baseOid },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(propBase.metadata?.ok).toBe(true);
    const affectedList = (propBase.metadata?.affectedFiles as Array<{ filepath: string }>).map(
      (f) => f.filepath,
    );
    expect(affectedList).toContain('chapters/ch-1.md');
    expect(affectedList).not.toContain('chapters/ch-2.md');
    expect(affectedList).not.toContain('research/bom-adult.md');
    expect(affectedList).not.toContain('project.yaml');
    expect(propBase.metadata?.affectedChapterIds).toEqual(['ch-1']);
  });

  it('P1-3 & P2-8: adult visual assets and materials/.derived/.media/<adultMaterialId>/* are blocked across parse_document, fileHandlers, and gitHandlers', async () => {
    const fix = seedFixtureProject('dual_track_hybrid');
    const wholeBookAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'plan',
      pov: 'author',
    });

    // Seed adult derived media files under materials/.derived/.media/mat-adult-md/
    const derivedMediaDir = path.join(
      fix.projectDir,
      'materials',
      '.derived',
      '.media',
      'mat-adult-md',
    );
    mkdirSync(derivedMediaDir, { recursive: true });
    writeFileSync(
      path.join(derivedMediaDir, 'transcript.txt'),
      'ADULT_DERIVED_MEDIA_TRANSCRIPT_SECRET',
      'utf-8',
    );
    writeFileSync(
      path.join(derivedMediaDir, 'frame-01.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const ocrSpy = vi.fn(async () => 'OCR_ADULT_CG_SECRET');
    const parseDoc = createParseDocumentHandler({ ocrImage: ocrSpy });

    // P1-3: parse_document blocks OCR on adult visual asset in closure_visual_assets
    const ocrBlocked = await parseDoc({
      params: { filePath: 'assets/adult-cg.png' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(ocrBlocked.metadata?.ok).toBe(false);
    expect(ocrSpy).not.toHaveBeenCalled();

    // P1-3: list_files & read_file hide/reject adult visual asset
    const assetsList = await listFilesHandler({
      params: { dirPath: 'assets', recursive: true },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(assetsList.output).not.toContain('adult-cg.png');
    const readVisual = await readFileHandler({
      params: { filePath: 'assets/adult-cg.png' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(readVisual.metadata?.ok).toBe(false);

    // P2-8: adult derived media files under materials/.derived/.media/<adultMaterialId>/* blocked in read_file, parse_document, and git_status
    const readDerivedTxt = await readFileHandler({
      params: { filePath: 'materials/.derived/.media/mat-adult-md/transcript.txt' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(readDerivedTxt.metadata?.ok).toBe(false);
    expect(readDerivedTxt.output).not.toContain('ADULT_DERIVED_MEDIA_TRANSCRIPT_SECRET');

    const parseDerivedTxt = await parseDoc({
      params: { filePath: 'materials/.derived/.media/mat-adult-md/transcript.txt' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(parseDerivedTxt.metadata?.ok).toBe(false);
    expect(parseDerivedTxt.output).not.toContain('ADULT_DERIVED_MEDIA_TRANSCRIPT_SECRET');

    const parseDerivedFrame = await parseDoc({
      params: { filePath: 'materials/.derived/.media/mat-adult-md/frame-01.png' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(parseDerivedFrame.metadata?.ok).toBe(false);
    expect(ocrSpy).not.toHaveBeenCalled();

    await initRepo(fix.projectDir);
    const statusRes = await gitStatusHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: wholeBookAuthor,
    });
    expect(statusRes.output).not.toContain('mat-adult-md');
    expect(statusRes.output).not.toContain('adult-cg.png');
  });

  it('P2-7 & NIT-1: parseDocumentToMarkdown rejects .closure/inbox symlink escaping to .closure/runtime, and read_file authorizes before existsSync (zero existence oracle)', async () => {
    const fix = seedFixtureProject('dual_track_hybrid');
    const characterCtx = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'character',
      targetEpisodeId: 'ep-1',
    });
    const boundedAuthor = makeReadCtx(fix.projectDir, fix.workId, fix.doc, {
      mode: 'bounded',
      pov: 'author',
      targetEpisodeId: 'ep-1',
    });

    // NIT-1: nonexistent vs existing unauthorized paths return identical refusal (never throws ENOENT oracle)
    const missingChar = await readFileHandler({
      params: { filePath: 'chapters/does-not-exist.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: characterCtx,
    });
    const existingChar = await readFileHandler({
      params: { filePath: 'chapters/ch-1.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: characterCtx,
    });
    expect(missingChar.metadata?.ok).toBe(false);
    expect(missingChar.output).toBe(existingChar.output);

    const missingR18Setting = await readFileHandler({
      params: { filePath: 'settings/r18/nonexistent.md' },
      projectDir: fix.projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: boundedAuthor,
    });
    expect(missingR18Setting.metadata?.ok).toBe(false);

    // P2-7: symlink inside .closure/inbox/ pointing to .closure/runtime/internal.txt must throw
    const inboxDir = path.join(fix.projectDir, '.closure', 'inbox');
    mkdirSync(inboxDir, { recursive: true });
    const linkPath = path.join(inboxDir, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      symlinkSync(path.join(fix.projectDir, '.closure', 'runtime', 'internal.txt'), linkPath);
      symlinkCreated = true;
    } catch {
      /* Windows without symlink privilege */
    }
    if (symlinkCreated) {
      await expect(
        parseDocumentToMarkdown(fix.projectDir, '.closure/inbox/escape-link.txt'),
      ).rejects.toThrow();
    }
  });
});
