import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { ResolvedModel } from '@closure/shared-contracts';
import { projectDocumentSchema } from '@closure/shared-contracts';
import { chunkChapterNative as chunkChapter } from '@closure/native-core';
import { buildChunkIndexText } from '@closure/shared-contracts/server';
import {
  closeVectorIntegration,
  deterministicUnitVector,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';
// Every integration case has an independent owned-TEMP home/project/SQLite fixture.
// Keep all directories and original displaced files; no teardown filesystem cleanup.
const fixturePaths = vi.hoisted(() => ({
  home: process.env.HOME ?? process.env.USERPROFILE ?? '',
}));
let PROJECT_DIR: string;

// home 单源 = os.homedir()：与 electron getPath mock 同一 fixturePaths.home——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => fixturePaths.home };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => fixturePaths.home,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import {
  CHAPTER_SOURCE_KIND,
  chapterEntryId,
  reindexChapter,
  rebuildChapterChunks,
  truncateSynopsisForSummary,
} from '../main/db/chapterChunkIndexer';
import { chapterReadHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import { searchClosure } from '../main/db/closureRetrieval';
import { EMBED_DIM } from '../main/db/closureIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  isSqliteVecAvailable,
  loadSqliteVec,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';
import { publishWorldGeneration, upsertChapterSummary } from '../main/db/worldStateRepository';
import { observeSourceLive, resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { readNativeChapterProjectDocumentWithSha } from '../main/runtime/nativeChapterSourceReceipt';

// Probe the actual installed addon; native-unavailable cases remain explicit skips.
// The reviewed Node24 lane must execute every integration case, not claim skips as passes.
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

async function closeFixtureDb() {
  await closeVectorIntegration();
  closeDb();
  resetSqliteVecState();
}

function stubModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'text-embedding-3-test',
    protocol: 'openai-compatible',
    baseUrl: 'http://localhost:0',
    apiKey: 'stub',
    capability: 'embedding',
  };
}

function vec1024(slot = 0): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[slot] = 1.0;
  return v;
}

/** Genuine schema-valid episode/chapter mapping, saved through the existing project writer. */
function createFixtureDocument() {
  return projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Test', 'novel'),
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一集' },
      { id: 'ep-2', index: 1, title: '第二集' },
    ],
    novel: {
      chapters: [
        {
          id: 'ch_001',
          title: '第一章',
          sort_order: 0,
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch_001.md' }],
        },
        {
          id: 'ch_002',
          title: '第二章',
          sort_order: 1,
          sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch_002.md' }],
        },
      ],
    },
  });
}
let DOC: ReturnType<typeof createFixtureDocument>;

function saveFixtureDocument(document = DOC): void {
  const validated = projectDocumentSchema.parse(document);
  saveProject(PROJECT_DIR, validated);
  // Exercise the actual readonly parser, not loadProject's migration/quarantine path.
  expect(
    projectDocumentSchema.parse(readNativeChapterProjectDocumentWithSha(PROJECT_DIR).doc),
  ).toEqual(validated);
}

/** Model a genuinely missing source path while retaining its original bytes. */
function retainAsMissing(relativePath: string): void {
  const source = path.join(PROJECT_DIR, relativePath);
  const retained = source + '.retained-original';
  const original = readFileSync(source);
  renameSync(source, retained);
  expect(existsSync(source)).toBe(false);
  expect(readFileSync(retained)).toEqual(original);
}

const SYNOPSIS = '雨夜来客抱着祖传铁盒进当铺，掌柜认出她看死人的眼神。';

// 合成章文（S2 集成样本形态：标题段 / 短段 / 对话段 / 转场标记 / >500 超长段〔句读递归〕/ 短尾段）。
const LONG_PARA =
  '老周打开铁盒的手停在半空。'.padEnd(24, '补') +
  '盒底躺着半枚玉珏。'.padEnd(60, '句。') +
  Array.from(
    { length: 14 },
    (_, i) => `他想起${i}年前那个同样下雨的夜晚，同样的铁盒，同样的半个玉珏。`,
  ).join('');
const CHAPTER_TEXT = [
  '# 第一章 雨夜',
  '',
  '雨下了整夜，当铺的木门被敲响三下。',
  '',
  '「这么晚，谁还会来。」老周从柜台后抬起头，眯着眼看向门缝里渗进来的水光。他在这条街上当了三十年掌柜，听过各种敲门声，却没有听过这么急的。',
  '',
  '---',
  '',
  '来客是个年轻女人，浑身湿透，怀里抱着一只铁盒。她把铁盒放在柜台上，说里面是一件祖传的东西，当期三个月，死当。老周问她为什么不选活当，她没有回答，只是看着他，像是在看一个已经死去的名字。',
  '',
  LONG_PARA,
  '',
  '「盒底有字。」',
].join('\n');

/** 期望 chunk 单源：直接跑 S2 分块器（索引器必须与之一致）。 */
function expectedChunks(text: string) {
  return chunkChapter(text);
}

function writeChapter(chapterId: string, content: string): void {
  const dir = path.join(PROJECT_DIR, 'chapters');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${chapterId}.md`), content, 'utf-8');
}

function seedSummary(episodeId: string, synopsis: string): void {
  const work = resolveProjectWorkIdentity(PROJECT_DIR);
  if (!work.ok) throw new Error('fixture project work identity unavailable');
  const docObs = observeSourceLive(PROJECT_DIR, {
    work: work.identity,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!docObs.ok) throw new Error('fixture project document observation unavailable');
  publishWorldGeneration(
    PID!,
    episodeId,
    [],
    {
      cognitive: { outcome: 'not-run' },
      emotional: { outcome: 'not-run' },
      factional: { outcome: 'not-run' },
      physical: { outcome: 'not-run' },
      relational: { outcome: 'not-run' },
    },
    { basis: { sourceRefs: [docObs.observation.ref] } },
  );
  const wgObs = observeSourceLive(PROJECT_DIR, {
    work: work.identity,
    domain: 'world-generation',
    sourceId: episodeId,
  });
  if (!wgObs.ok) throw new Error('fixture world generation observation unavailable');
  upsertChapterSummary(PID!, {
    episodeId,
    episodeIndex: 0,
    storyTimeEnd: 100,
    summary: {
      episodeId,
      episodeIndex: 0,
      storyTimeStart: 100,
      storyTimeEnd: 100,
      characterEndStates: [],
      oracleDormant: [],
      relationshipChanges: [],
      foreshadowChanges: [],
      newEntities: [],
      openPromises: [],
      nextChapterPayoffs: [],
      truncated: false,
      synopsis,
    },
    tokenEstimate: 100,
    truncated: false,
    patchRowidHigh: 0,
    basis: { sourceRefs: [wgObs.observation.ref] },
  });
}

function chapterRows(chapterId?: string) {
  const db = getDb();
  const sql = chapterId
    ? "SELECT * FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id=? ORDER BY entry_id"
    : "SELECT * FROM closure_entry WHERE project_id=? AND source_kind='chapter' ORDER BY entry_id";
  return (chapterId ? db.prepare(sql).all(PID, chapterId) : db.prepare(sql).all(PID)) as Array<{
    entry_id: string;
    entry_type: string;
    source_kind: string;
    name: string;
    body_text: string;
    summary_text: string | null;
    content_hash: string | null;
    model: string | null;
    dim: number | null;
    chapter_id: string | null;
    chapter_index: number | null;
    char_start: number | null;
    char_end: number | null;
    para_start: number | null;
    para_end: number | null;
    index_text: string | null;
  }>;
}

function vecRows(entryPrefix: string) {
  const all = getDb()
    .prepare(
      `SELECT vector_id, entry_id, payload_json, owner_hash FROM closure_vector_payload
       WHERE lane='entry' AND retired=0 AND owner_hash IS NOT NULL`,
    )
    .all() as Array<{
    vector_id: string;
    entry_id: string;
    payload_json: string;
    owner_hash: string | null;
  }>;
  return all
    .filter((r) => r.entry_id.startsWith(entryPrefix))
    .map((r) => {
      const parsed = JSON.parse(r.payload_json) as { vectorKind?: string };
      return {
        vector_id: r.vector_id,
        entry_id: r.entry_id,
        vector_kind: parsed.vectorKind ?? '',
        status: '',
        visibility: 'known',
      };
    });
}

let PID: string | undefined;

// ── 纯函数（plain-Node 即跑，无 db）──

describe('truncateSynopsisForSummary（E7：160 边界不切 surrogate pair）', () => {
  it('undefined/空白 → null；≤160 原样；>160 截断加省略号', () => {
    expect(truncateSynopsisForSummary(undefined)).toBeNull();
    expect(truncateSynopsisForSummary('   ')).toBeNull();
    expect(truncateSynopsisForSummary('短梗概')).toBe('短梗概');
    expect(truncateSynopsisForSummary('A'.repeat(160))).toBe('A'.repeat(160));
    expect(truncateSynopsisForSummary('A'.repeat(161))).toBe(`${'A'.repeat(160)}…`);
  });

  it('160 位落高代理对首位 → 回退 159（不留孤立代理）', () => {
    // index 0-158 是 'A'（159 个），index 159 起是 😀（每对 2 code unit）——160 位恰是高代理。
    const synopsis = `${'A'.repeat(159)}${'😀'.repeat(8)}`;
    expect(synopsis.length).toBeGreaterThan(160);
    expect(truncateSynopsisForSummary(synopsis)).toBe(`${'A'.repeat(159)}…`);
    // BMP 边界（160 位是低代理的搭档场景不存在——高代理在前；正常 BMP 字照切 160）。
    expect(truncateSynopsisForSummary(`${'A'.repeat(159)}中`)).toBe(`${'A'.repeat(159)}中`);
  });
});

describe.skipIf(!sqliteUsable)('chapterChunkIndexer DB integration (Story 8.3 S3)', () => {
  afterEach(closeFixtureDb);
  beforeEach(() => {
    vi.clearAllMocks();
    fixturePaths.home = mkdtempSync(path.join(tmpdir(), 'chapter-chunk-indexer-'));
    mkdirSync(path.join(fixturePaths.home, '.closure', 'data'), { recursive: true });
    PROJECT_DIR = path.join(fixturePaths.home, 'my-project');
    mkdirSync(PROJECT_DIR);
    DOC = createFixtureDocument();
    saveFixtureDocument();
    ensureProject({
      name: DOC.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_DIR),
      path: path.resolve(PROJECT_DIR),
    });
    PID = getProject(path.resolve(PROJECT_DIR))!.projectId;
    getDb();
  });

  it('reindexChapter：行/span/index_text/vec 全链 + 批量 embed 单调用（input=chunk 数）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    seedSummary('ep-1', SYNOPSIS);
    const chunks = expectedChunks(CHAPTER_TEXT);
    expect(chunks.length).toBeGreaterThanOrEqual(4); // 标题段聚合 + 对话段 + 转场后段 + 超长段句读块 + 尾段

    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res.outcome).toBe('written');
    expect(res.chunkCount).toBe(chunks.length);
    // 🔑 批量 embed 单调用断言：一章一次调用、input 数 = chunk 数（design §2.3，非逐 chunk）。
    expect(owner.calls.map((c) => c.texts.length)).toEqual([chunks.length]);

    const rows = chapterRows('ch_001');
    expect(rows).toHaveLength(chunks.length);
    for (const chunk of chunks) {
      const row = rows.find((r) => r.entry_id === chapterEntryId(PID!, 'ch_001', chunk.index))!;
      expect(row.entry_type).toBe('chapter');
      expect(row.source_kind).toBe(CHAPTER_SOURCE_KIND);
      // 章序名：ep-1 index 0 → 第1章；段号 1 起。
      expect(row.name).toBe(`第1章·段${chunk.index + 1}`);
      // body_text = 原文正文（呈现/返回消费原文，mirror「回答 LLM 看原文」）。
      expect(row.body_text).toBe(chunk.text);
      expect(row.char_start).toBe(chunk.charStart);
      expect(row.char_end).toBe(chunk.charEnd);
      expect(row.para_start).toBe(chunk.paraStart);
      expect(row.para_end).toBe(chunk.paraEnd);
      expect(row.chapter_id).toBe('ch_001');
      expect(row.chapter_index).toBe(0);
      // index_text = contextual prefix（梗概+正文）组料——embed/FTS 双臂看 context+chunk。
      expect(row.index_text).toBe(buildChunkIndexText(chunk.text, SYNOPSIS));
      expect(row.content_hash).toHaveLength(64);
      expect(row.model).toBe(owner.descriptor.model);
      expect(row.dim).toBe(128);
      // 摘要层三级变焦：chunk 行 summary_text = synopsis 截断。
      expect(row.summary_text).toBe(SYNOPSIS);
    }

    const vecs = vecRows(`${PID}:ch_001`);
    expect(vecs).toHaveLength(chunks.length);
    for (const v of vecs) {
      expect(v.vector_id).toBe(v.entry_id); // chunk 向量 vector_id = entry_id（#c<n> 即 kind 标记）
      expect(v.vector_kind).toBe('chunk');
    }

    // FTS：正文原句命中 + 梗概语义词经 prefix 命中正文段（contextual prefix 的 FTS 路径）。
    const bodyHit = getDb()
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
      .all('三十年掌柜') as Array<{ entry_id: string }>;
    expect(bodyHit.map((h) => h.entry_id)).toContain(chapterEntryId(PID!, 'ch_001', 0));
    const prefixHit = getDb()
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
      .all('祖传铁盒') as Array<{ entry_id: string }>;
    expect(prefixHit.length).toBeGreaterThanOrEqual(chunks.length); // 每章 chunk 组料都带梗概 prefix
  });

  it('幂等 hash skip：同内容 + 同 synopsis 重跑 → no-op（零 embed）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    seedSummary('ep-1', SYNOPSIS);
    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(owner.calls).toHaveLength(1);
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res.outcome).toBe('hash-skip');
    expect(owner.calls).toHaveLength(1); // 零重嵌
  });

  it('synopsis 变更 → 重嵌（组料 hash 含 synopsis）：embed 恢复 + index_text 换 prefix', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    seedSummary('ep-1', SYNOPSIS);
    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    // 梗概重写（物化 synopsis 变更——正文未动）。
    const newSynopsis = '铁盒里是半枚玉珏，牵出旧年悬案。';
    seedSummary('ep-1', newSynopsis);
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res.outcome).toBe('written'); // 正文未变但组料变 → 重嵌（design 复审缺漏 #3）
    expect(owner.calls).toHaveLength(2);
    const first = chapterRows('ch_001')[0]!;
    expect(first.index_text).toBe(buildChunkIndexText(first.body_text, newSynopsis));
    expect(first.index_text).not.toContain(SYNOPSIS);
  });

  it('正文变更 → 重分块（chunk 数/span 随新文）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    const newText = ['# 别章', '', '短段。', '', '另一段，也短。', '', '第三段，同样短。'].join(
      '\n',
    );
    writeChapter('ch_001', newText);
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    const expected = expectedChunks(newText);
    expect(res.outcome).toBe('written');
    expect(res.chunkCount).toBe(expected.length);
    const rows = chapterRows('ch_001');
    expect(rows).toHaveLength(expected.length);
    expect(rows.map((r) => r.body_text)).toEqual(expected.map((c) => c.text));
  });

  it('章删除（文件不存在）→ outcome missing + 行清（entry + vec）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    expect(chapterRows('ch_001')).not.toHaveLength(0);
    retainAsMissing('chapters/ch_001.md');
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    expect(res.outcome).toBe('missing');
    expect(chapterRows('ch_001')).toHaveLength(0);
    if (isSqliteVecAvailable()) {
      expect(vecRows(`${PID}:ch_001`)).toHaveLength(0);
    }
  });

  it('rebuildChapterChunks：orphan 清理（db 有文件无的章）+ 未变章 hash skip 保留', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(owner.calls).toHaveLength(1);
    // ghost 章：db 有行、盘上无文件（外部删除章遗留）。
    getDb()
      .prepare(
        `INSERT INTO closure_entry
           (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, chapter_id, chapter_index)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        `${PID}:ghost#c0`,
        PID,
        'chapter',
        'chapter',
        'ghost·段1',
        '幽灵章正文',
        'known',
        'ghost',
        7,
      );

    const report = await rebuildChapterChunks(PID!, PROJECT_DIR);
    expect(report.orphaned).toBe(1);
    expect(report.reindexed).toBe(0); // ch_001 hash skip（未重嵌）
    expect(owner.calls).toHaveLength(1);
    expect(chapterRows('ghost')).toHaveLength(0);
    expect(chapterRows('ch_001')).toHaveLength(expectedChunks(CHAPTER_TEXT).length);
  });

  it('pending_embed：无模型 → FTS-only（content_hash NULL）+ 模型恢复补嵌', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res.outcome).toBe('written');
    const rows = chapterRows('ch_001');
    expect(rows).toHaveLength(expectedChunks(CHAPTER_TEXT).length);
    for (const row of rows) {
      expect(row.content_hash).toBeNull(); // pending_embed：向量未落不写 hash
      expect(row.model).toBeNull();
    }
    expect(vecRows(`${PID}:ch_001`)).toHaveLength(0);
    // FTS 仍可用（body 落 FTS——trigram 3+ 字查询）。
    const ftsHit = getDb()
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
      .all('当期三个月') as Array<{ entry_id: string }>;
    expect(ftsHit.length).toBeGreaterThan(0);
    // 模型恢复（hash NULL ≠ 新 hash → 不 skip → 补嵌）。
    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    const res2 = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res2.outcome).toBe('written');
    for (const row of chapterRows('ch_001')) {
      expect(row.content_hash).toHaveLength(64);
      expect(row.model).toBe(owner.descriptor.model);
    }
    expect(vecRows(`${PID}:ch_001`)).toHaveLength(expectedChunks(CHAPTER_TEXT).length);
  });

  it('空章（纯空白）→ outcome empty 清行（零 chunk 合法）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    expect(chapterRows('ch_001')).not.toHaveLength(0);
    writeChapter('ch_001', '\n\n  \n');
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    expect(res.outcome).toBe('empty');
    expect(chapterRows('ch_001')).toHaveLength(0);
  });

  it('BOM + CRLF 归一：分块基准 = 归一后文本（span 与归一串一一对应）', async () => {
    const raw = `${String.fromCharCode(0xfeff)}# 第一章 CRLF\r\n\r\n第一段，带行尾归一。\r\n\r\n第二段，也带。\r\n`;
    writeChapter('ch_002', raw);
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_002', {
      resolveModel: () => null,
    });
    const normalized = raw.replace(String.fromCharCode(0xfeff), '').replace(/\r\n/g, '\n');
    const expected = expectedChunks(normalized);
    expect(res.chunkCount).toBe(expected.length);
    expect(chapterRows('ch_002').map((r) => r.body_text)).toEqual(expected.map((c) => c.text));
    // 归一后串是 body 的切片基准（span 语义锚定）。
    for (const row of chapterRows('ch_002')) {
      expect(normalized.slice(row.char_start!, row.char_end!)).toBe(row.body_text);
    }
  });

  it('project.yaml 缺失 → unavailable 保留已发布章行而不调用模型', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    const seeded = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(seeded.outcome).toBe('written');
    const before = chapterRows('ch_001');
    expect(before.length).toBeGreaterThan(0);
    const vectorsBefore = vecRows(`${PID}:ch_001`);
    expect(vectorsBefore.length).toBeGreaterThan(0);
    owner.clearCalls();
    retainAsMissing('project.yaml');
    expect(await reindexChapter(PID!, PROJECT_DIR, 'ch_001')).toEqual({
      outcome: 'unavailable',
      chunkCount: 0,
    });
    expect(chapterRows('ch_001')).toEqual(before);
    expect(vecRows(`${PID}:ch_001`)).toEqual(vectorsBefore);
    expect(owner.calls).toHaveLength(0);
  });

  it('episode 映射失败 graceful：有效身份但映射缺失 → name 回退 chapterId、prefix 退化零编造', async () => {
    DOC.episode_outlines = [];
    saveFixtureDocument();
    writeChapter(
      'ch_001',
      '# 章\n\n一段正文，足以成块的内容长度需要超过五十个字符的长度要求，这里补足长度的填充文字继续补足。',
    );
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    expect(res.outcome).toBe('written');
    const row = chapterRows('ch_001')[0]!;
    expect(row.name).toBe('ch_001·段1'); // 无章序 → chapterId 回退
    expect(row.chapter_index).toBeNull();
    expect(row.index_text).toBe(row.body_text); // 无 synopsis → prefix 退化（不含 [梗概：）
    expect(row.index_text).not.toContain('梗概');
    expect(row.summary_text).toBeNull();
  });

  it('prevailing-model mismatch → FTS-only（content_hash NULL 防混空间向量）', async () => {
    // 项目里已有他模型向量行（prevailing）。
    getDb()
      .prepare(
        `INSERT INTO closure_entry
           (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, model, dim)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        `${PID}:prevail`,
        PID,
        'character',
        'asset_card',
        '占位',
        '占位',
        'known',
        'other-model',
        EMBED_DIM,
      );
    writeChapter(
      'ch_001',
      '# 章\n\n一段正文，足以成块的内容长度需要超过五十个字符的长度要求，这里补足长度的填充文字继续补足。',
    );
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(), // 与 prevailing 不同
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    const row = chapterRows('ch_001')[0]!;
    expect(row.content_hash).toBeNull();
    expect(row.model).toBeNull();
    if (isSqliteVecAvailable()) {
      expect(vecRows(`${PID}:ch_001`)).toHaveLength(0);
    }
  });

  // ── Story 8.3 S4 检索臂端到端：索引器灌库 → searchClosure 查正文（chunk 命中携全字段）──
  it('端到端：reindexChapter 落的 chunk 行经 searchClosure 查回（vec 臂 vectorKind=chunk + span/chapterId 透传 + FTS 正文命中 + status 过滤排除）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    seedSummary('ep-1', SYNOPSIS);
    installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
      embed: (texts, _ctx, inputs) =>
        texts.map((text, i) => {
          const v = new Array(128).fill(0);
          const slot = inputs[i]?.kind === 'query' ? 0 : i % 128;
          v[slot] = 1.0;
          return text ? v : deterministicUnitVector(text, 128);
        }),
    });
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    const chunkCount = chapterRows('ch_001').length;
    expect(chunkCount).toBeGreaterThanOrEqual(4);

    // 1. vec 臂（'*' → vec-only）：query embed slot 0 → 命中 c0，全字段透传。
    const vecHit = await searchClosure(PID!, '*', { k: 10 });
    const c0 = vecHit.find((h) => h.entryId === chapterEntryId(PID!, 'ch_001', 0));
    expect(c0).toBeDefined();
    expect(c0!.vectorKind).toBe('chunk');
    expect(c0!.sourceKind).toBe('chapter');
    expect(c0!.entryType).toBe('chapter');
    expect(c0!.chapterId).toBe('ch_001');
    expect(c0!.chapterIndex).toBe(0); // ep-1 index 0
    const dbRow = chapterRows('ch_001').find((r) => r.entry_id === c0!.entryId)!;
    expect(c0!.charStart).toBe(dbRow.char_start);
    expect(c0!.charEnd).toBe(dbRow.char_end);
    expect(c0!.paraStart).toBe(dbRow.para_start);
    expect(c0!.paraEnd).toBe(dbRow.para_end);
    // 同章多 chunk 各占席（per-chunk 独立——dedupe 双语义）：slot 1 定向命中 c1。
    const c1 = vecHit.find((h) => h.entryId === chapterEntryId(PID!, 'ch_001', 1));
    expect(c1).toBeDefined();
    expect(c1!.vectorKind).toBe('chunk');

    // 2. FTS 臂：正文原句命中（无模型 → FTS-only）。
    await closeVectorIntegration();
    const ftsHit = await searchClosure(PID!, '当期三个月', { k: 10 });
    expect(ftsHit.length).toBeGreaterThan(0);
    expect(ftsHit.every((h) => h.sourceKind === 'chapter')).toBe(true);
    expect(ftsHit[0].bodyText).not.toContain('梗概'); // 返回原文非组料

    // 3. status:'active' 不返正文段（chunk 行 closure status NULL / vec0 '' sentinel
    //    ——「查定稿卡」的过滤语义不含正文段落，S4 CR-005 对齐断言）。
    installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-2-${randomUUID()}`), {
      dimension: 128,
    });
    const activeOnly = await searchClosure(PID!, '*', { k: 10, status: 'active' });
    expect(activeOnly).toEqual([]);
  });

  // ── CR 2026-08-20 修复批 ──

  it('E5：entry 行已删但 vec 行残留（vec 扩展不可用窗口形态）→ reindex 前缀删自愈，不撞 PK', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    seedSummary('ep-1', SYNOPSIS);
    installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    const chunkCount = chapterRows('ch_001').length;
    expect(vecRows(`${PID}:ch_001`)).toHaveLength(chunkCount);
    getDb()
      .prepare(
        "DELETE FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id=?",
      )
      .run(PID, 'ch_001');

    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res.outcome).toBe('written'); // 不抛 PK 冲突
    expect(chapterRows('ch_001')).toHaveLength(chunkCount);
    expect(vecRows(`${PID}:ch_001`)).toHaveLength(chunkCount);
  });

  it('E5 转义：chapterId 含 `_` 的前缀删不误伤 `chX…` 同形异章（LIKE ESCAPE）', async () => {
    installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    const mk = (chapterId: string) => reindexChapter(PID!, PROJECT_DIR, chapterId);
    writeChapter('ch_1', '# 章\n\n' + '段落甲。'.repeat(20));
    writeChapter('chX1', '# 章\n\n' + '段落乙。'.repeat(20));
    await mk('ch_1');
    await mk('chX1');
    expect(vecRows(`${PID}:ch_1`).length).toBeGreaterThan(0);
    expect(vecRows(`${PID}:chX1`).length).toBeGreaterThan(0);
    // 触发 ch_1 的重索引（重写文件 → 非 hash-skip → 事务内前缀删）。
    writeChapter('ch_1', '# 章\n\n' + '段落丙，改写。'.repeat(20));
    await mk('ch_1');
    expect(vecRows(`${PID}:ch_1`).length).toBeGreaterThan(0);
    expect(vecRows(`${PID}:chX1`).length).toBeGreaterThan(0); // 未被 `_` 通配误删
    expect(chapterRows('chX1').length).toBeGreaterThan(0);
  });

  it('B3E3：episodeIndex（重排）变更 → hash 维度变化触发重嵌 + name/chapter_index 更新', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    seedSummary('ep-1', SYNOPSIS);
    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(owner.calls).toHaveLength(1);
    expect(chapterRows('ch_001')[0]!.name).toBe('第1章·段1'); // index 0

    // 大纲重排（插章）：ch_001 前插入 ch_000 → ch_001 的 sort_order 0→1 → 归属 ep-2（index 1）。
    // 先保存新大纲，再为 ep-2 写入与新 project.yaml 对齐的同一梗概——hash 变化唯一归因 chapterIndex 维度。
    saveFixtureDocument({
      ...DOC,
      novel: {
        chapters: [
          {
            id: 'ch_000',
            title: '插入章',
            sort_order: 0,
            sections: [{ id: 's0', sort_order: 0, content_file: 'chapters/ch_000.md' }],
          },
          {
            id: 'ch_001',
            title: '第一章',
            sort_order: 1,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch_001.md' }],
          },
        ],
      },
    });
    seedSummary('ep-2', SYNOPSIS);
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res.outcome).toBe('written'); // 章序维度入 hash → 不再 stale
    expect(owner.calls).toHaveLength(2); // 重嵌
    const row = chapterRows('ch_001')[0]!;
    expect(row.name).toBe('第2章·段1'); // 归属 ep-2（index 1）→ 第2章
    expect(row.chapter_index).toBe(1);
  });

  it('E1：向量投影失效 / content_hash 清空 → reindexChapter 补回向量（失配后重索引能恢复）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    seedSummary('ep-1', SYNOPSIS);
    const owner = installSyntheticVectorOwner(path.join(fixturePaths.home, `vec-${randomUUID()}`), {
      dimension: 128,
    });
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(owner.calls).toHaveLength(1);
    for (const row of chapterRows('ch_001')) expect(row.content_hash).toHaveLength(64);
    expect(vecRows(`${PID}:ch_001`)).toHaveLength(chapterRows('ch_001').length);

    // 模拟向量投影缺失 + content_hash 清 NULL（pending_embed 迁移态）。
    const db = getDb();
    db.prepare("DELETE FROM closure_vector_payload WHERE lane='entry' AND entry_id LIKE ?").run(
      `${PID}:ch_001%`,
    );
    db.prepare(
      "UPDATE closure_entry SET content_hash=NULL WHERE project_id=? AND source_kind='chapter' AND chapter_id=?",
    ).run(PID, 'ch_001');
    await closeVectorIntegration();
    closeDb();
    resetSqliteVecState();
    getDb();

    for (const row of chapterRows('ch_001')) expect(row.content_hash).toBeNull();
    expect(vecRows(`${PID}:ch_001`)).toHaveLength(0);

    // 重索引（无 force）→ NULL !== hash → 重嵌补回。
    const owner2 = installSyntheticVectorOwner(
      path.join(fixturePaths.home, `vec-e1-${randomUUID()}`),
      { dimension: 128 },
    );
    const res = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
    expect(res.outcome).toBe('written');
    expect(owner2.calls).toHaveLength(1);
    for (const row of chapterRows('ch_001')) {
      expect(row.content_hash).toHaveLength(64);
      expect(row.model).toBe(owner2.descriptor.model);
    }
    expect(vecRows(`${PID}:ch_001`)).toHaveLength(chapterRows('ch_001').length);
  });

  it('E6：chapter_read 走同款归一（BOM strip + CRLF→LF）——输出与 chunk charSpan 基准同一字符串', async () => {
    const raw = `${String.fromCharCode(0xfeff)}# 第一章 CRLF\r\n\r\n第一段，带行尾归一，补足长度到五十个字符以上的填充内容继续补足。\r\n\r\n第二段，也带，同样补足到足够的长度要求不再额外补充。\r\n`;
    writeChapter('ch_003', raw);
    await reindexChapter(PID!, PROJECT_DIR, 'ch_003', { resolveModel: () => null });

    const res = await chapterReadHandler({
      params: { chapterId: 'ch_003' },
      projectDir: PROJECT_DIR,
      sessionId: 's',
      abort: new AbortController().signal,
    });
    expect(res.title).toBe('chapter: ch_003');
    // 归一：无 BOM、LF 行尾（裸 readFileSync 会原样带回两者 → span 与 LLM 看到的文本错位）。
    expect(res.output.startsWith('# 第一章 CRLF\n')).toBe(true);
    expect(res.output).not.toContain('\r');
    expect(String.fromCharCode(0xfeff)).not.toBe(res.output[0]);

    // span 锚定对齐：chapter_read 输出的 [char_start, char_end) 切片 == chunk body 原文。
    for (const row of chapterRows('ch_003')) {
      expect(res.output.slice(row.char_start!, row.char_end!)).toBe(row.body_text);
    }
  });

  it('B7：章源 hit 的 NULL 章序字段键不出现（二态全兑现：有值键在 / 无值键不在）', async () => {
    DOC.episode_outlines = []; // 有效作品身份，缺少映射 → chapter_index NULL
    saveFixtureDocument();
    writeChapter(
      'ch_001',
      '# 章\n\n一段正文，足以成块的内容长度需要超过五十个字符的长度要求，这里补足长度的填充文字继续补足。',
    );
    await reindexChapter(PID!, PROJECT_DIR, 'ch_001', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map(() => vec1024()),
    });
    const hits = await searchClosure(
      PID!,
      '足以成块',
      { k: 5 },
      {
        resolveModel: () => null, // FTS-only
      },
    );
    expect(hits.length).toBeGreaterThan(0);
    const hit = hits.find((h) => h.sourceKind === 'chapter')!;
    expect(hit.chapterId).toBe('ch_001');
    expect('chapterIndex' in hit).toBe(false); // NULL → 键不出现（B7：非 undefined 键）
    expect(Object.keys(hit)).not.toContain('chapterIndex');
    expect(hit.charStart).toBeGreaterThanOrEqual(0); // 有值字段照常
    expect('charStart' in hit).toBe(true);
  });

  it('B1：并发 rebuild 经 in-flight 链串行收敛（chained 派生 promise 无 unhandled rejection）', async () => {
    writeChapter('ch_001', CHAPTER_TEXT);
    const deps = {
      resolveModel: () => stubModel(),
      embedBatch: async (_m: ResolvedModel, texts: string[]) => texts.map(() => vec1024()),
    };
    // 双并发 rebuild：第二个链到第一个之后（settle 后重扫）；两者都 resolve、清理后第三次照常。
    const [r1, r2] = await Promise.all([
      rebuildChapterChunks(PID!, PROJECT_DIR, deps),
      rebuildChapterChunks(PID!, PROJECT_DIR, deps),
    ]);
    expect(r1.orphaned).toBe(0);
    expect(r2.orphaned).toBe(0);
    const r3 = await rebuildChapterChunks(PID!, PROJECT_DIR, deps);
    expect(r3.orphaned).toBe(0); // in-flight 清理生效（第三次非 chained 残留路径）
  });
});
