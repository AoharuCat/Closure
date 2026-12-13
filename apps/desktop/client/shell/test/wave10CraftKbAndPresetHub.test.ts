import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import { createDefaultWritingRulesConfig, type CraftCard } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () =>
    (process.env.TEMP ?? process.cwd()) +
    (process.platform === 'win32' ? '\\' : '/') +
    `test-tmp-wave10-shell-kb-${process.pid}`,
);

const ipcHandlers = vi.hoisted(
  () => new Map<string, (_event: unknown, ...args: unknown[]) => unknown>(),
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (_name: string) => TEST_HOME,
    isPackaged: false,
  },
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (_event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
  ipcRenderer: {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      const handler = ipcHandlers.get(channel);
      if (!handler) throw new Error(`No IPC handler registered for ${channel}`);
      const mainFrame = { isDestroyed: () => false };
      return handler(
        { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame },
        ...args,
      );
    }),
    send: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  webUtils: { getPathForFile: vi.fn() },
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

vi.mock('../main/graphRag/generationRepository', () => ({
  initSdkNwmGenerationSchema: () => undefined,
}));

import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import {
  _setBundledSkillsDirForTest,
  _setCraftKbBundledDirForTest,
  _setCraftKbUserDirForTest,
  getBundledSkillsDir,
  getCraftKbBundledDir,
  getCraftKbOverlayDir,
  listCraftMdFiles,
  listMdFilesIn,
} from '../main/db/craftKbPaths';
import { normalizeCraftRatingScope, parseCraftMd } from '../main/db/craftMd';
import {
  extractCraftRatingScope,
  reindexCraftDoc,
  scanAndReindexCraftKb,
} from '../main/db/closureCraftIndexer';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { insertCraftCard, reviewCraftCard } from '../main/db/closureCraftCardRepository';
import { getGlobalMaterialsRoot } from '../main/db/materialIndexer';
import { queryCraftHandler } from '../main/ipc/toolHandlers/closureCraftHandlers';
import { saveCraftDocHandler } from '../main/ipc/toolHandlers/craftCurationHandlers';
import {
  SPATIAL_LADDER_CRAFT_TYPE,
  buildSpatialLadderCraftCardDocument,
  persistSpatialLadderCraftCard,
} from '../main/decon/p4Craft';
import { computeSpatialLadderMetrics } from '../main/decon/p3Metrics';
import { resolveInquiryGenrePreset } from '../main/runtime/deepInquiry/genreSisterTemplates';
import { executeDeepInquiryReadonlyRetrievalTool } from '../main/runtime/deepInquiry/novelContextTools';
import {
  _setPresetHubDirForTest,
  registerCraftKbAndPresetHubIpc,
  resetCraftKbOverlay,
} from '../main/ipc/craftKbAndPresetHubIpc';
import { setScopePrefs } from '../main/imageStudio/communityDictionaryDownloader';
import { exposedDesktopApi } from '../preload/index';

let sqliteUsable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const USER_CRAFT_DIR = path.join(TEST_HOME, 'user-craft-kb');
const PRESET_HUB_DIR = path.join(TEST_HOME, 'preset-hub');
const BOM = String.fromCodePoint(0xfeff);

function resetTestEnv() {
  closeDb();
  resetSqliteVecState();
  _setCraftKbBundledDirForTest(undefined);
  _setBundledSkillsDirForTest(undefined);
  _setCraftKbUserDirForTest(USER_CRAFT_DIR);
  _setPresetHubDirForTest(PRESET_HUB_DIR);
  rmBestEffort(TEST_HOME);
  mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
  mkdirSync(USER_CRAFT_DIR, { recursive: true });
  mkdirSync(PRESET_HUB_DIR, { recursive: true });
}

describe.skipIf(!sqliteUsable)(
  'Wave 10 Batch 10.1B: Craft-KB, SQLite Dual-Track Isolation, DeepInquiry Genre Routing & Preset Hub IPC',
  () => {
    let unregisterIpc: (() => void) | undefined;

    beforeAll(() => {
      resetTestEnv();
      unregisterIpc = registerCraftKbAndPresetHubIpc();
    });

    beforeEach(() => {
      resetTestEnv();
    });

    afterAll(() => {
      unregisterIpc?.();
      closeDb();
      resetSqliteVecState();
      _setCraftKbUserDirForTest(null);
      _setCraftKbBundledDirForTest(undefined);
      _setBundledSkillsDirForTest(undefined);
      _setPresetHubDirForTest(null);
      rmBestEffort(TEST_HOME);
    });

    // ── 1. Native SQLite rating_scope DDL & idempotent legacy migration ──

    it('1. SQLite DDL declares rating_scope NOT NULL DEFAULT general on entry/card/term and idempotently migrates legacy all/NULL/empty rows without touching CR49 tables', () => {
      const db = getDb();
      for (const table of ['closure_craft_entry', 'closure_craft_card', 'closure_craft_term']) {
        const cols = db.pragma(`table_info(${table})`) as Array<{
          name: string;
          notnull: number;
          dflt_value: string | null;
        }>;
        const col = cols.find((c) => c.name === 'rating_scope');
        expect(col, `${table} missing rating_scope column`).toBeDefined();
        expect(col?.notnull).toBe(1);
        expect(col?.dflt_value).toBe("'general'");
      }

      // Verify CR49 tables exist untouched
      const cr49 = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('closure_world_sim_tick','closure_world_patch','closure_world_custom_delta')",
        )
        .all() as Array<{ name: string }>;
      expect(cr49).toHaveLength(3);

      // Simulate legacy DB lacking rating_scope on entry/card/term and carrying 'all'/NULL/''/ADULT_ONLY
      const dbPath = db.name;
      closeDb();
      const raw = new Database(dbPath);
      raw.exec(`
      DROP TRIGGER IF EXISTS closure_craft_entry_ai;
      DROP TRIGGER IF EXISTS closure_craft_entry_ad;
      DROP TRIGGER IF EXISTS closure_craft_entry_au;
      DROP TABLE closure_craft_entry;
      CREATE TABLE closure_craft_entry (
        craft_id TEXT PRIMARY KEY,
        craft_type TEXT NOT NULL,
        source_kind TEXT NOT NULL DEFAULT 'craft_md',
        name TEXT NOT NULL,
        body_text TEXT NOT NULL,
        tags TEXT,
        source TEXT,
        rating_scope TEXT
      );
      INSERT INTO closure_craft_entry (craft_id, craft_type, name, body_text, rating_scope) VALUES
        ('legacy-all', 'shuangdian', 'Legacy All', 'body', 'all'),
        ('legacy-null', 'shuangdian', 'Legacy Null', 'body', NULL),
        ('legacy-empty', 'shuangdian', 'Legacy Empty', 'body', '  '),
        ('legacy-adult', 'playbook', 'Legacy Adult', 'body', ' ADULT_ONLY ');
      DROP TABLE closure_craft_card;
      CREATE TABLE closure_craft_card (
        card_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        term_id TEXT NOT NULL,
        title TEXT NOT NULL,
        claim_json TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        teachings_json TEXT NOT NULL,
        dispute INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        reject_reason TEXT,
        confidence REAL NOT NULL,
        claim_model TEXT,
        claim_dim INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO closure_craft_card VALUES
        ('card-legacy000001','manzu','term-legacy01','Legacy Card','{}','[]','[]',0,'verified',NULL,0.9,NULL,NULL,'2026-01-01','2026-01-01');
      DROP TABLE closure_craft_term;
      CREATE TABLE closure_craft_term (
        term_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        merged_into TEXT,
        note TEXT
      );
      INSERT INTO closure_craft_term VALUES ('term-legacy01','manzu','旧词目','active',NULL,NULL);
    `);
      raw.close();

      // Reopen through getDb() -> idempotent migration runs
      const migrated = getDb();
      const rows = migrated
        .prepare('SELECT craft_id, rating_scope FROM closure_craft_entry ORDER BY craft_id')
        .all() as Array<{ craft_id: string; rating_scope: string }>;
      expect(rows).toEqual([
        { craft_id: 'legacy-adult', rating_scope: 'adult_only' },
        { craft_id: 'legacy-all', rating_scope: 'general' },
        { craft_id: 'legacy-empty', rating_scope: 'general' },
        { craft_id: 'legacy-null', rating_scope: 'general' },
      ]);

      const migratedCard = migrated
        .prepare("SELECT rating_scope FROM closure_craft_card WHERE card_id='card-legacy000001'")
        .get() as { rating_scope: string };
      expect(migratedCard.rating_scope).toBe('general');

      const migratedTerm = migrated
        .prepare("SELECT rating_scope FROM closure_craft_term WHERE term_id='term-legacy01'")
        .get() as { rating_scope: string };
      expect(migratedTerm.rating_scope).toBe('general');

      // Second open is strictly idempotent
      closeDb();
      const reopened = getDb();
      expect(reopened.prepare('SELECT COUNT(*) AS n FROM closure_craft_entry').get()).toEqual({
        n: 4,
      });

      // Also verify legacy closure_craft_entry completely lacking rating_scope column gets ALTER TABLE migrated
      closeDb();
      const rawMissing = new Database(dbPath);
      rawMissing.exec(`
      DROP TRIGGER IF EXISTS closure_craft_entry_ai;
      DROP TRIGGER IF EXISTS closure_craft_entry_ad;
      DROP TRIGGER IF EXISTS closure_craft_entry_au;
      DROP TABLE closure_craft_entry;
      CREATE TABLE closure_craft_entry (
        craft_id TEXT PRIMARY KEY,
        craft_type TEXT NOT NULL,
        source_kind TEXT NOT NULL DEFAULT 'craft_md',
        name TEXT NOT NULL,
        body_text TEXT NOT NULL,
        tags TEXT,
        source TEXT
      );
      INSERT INTO closure_craft_entry (craft_id, craft_type, name, body_text) VALUES
        ('legacy-nocol', 'shuangdian', 'Legacy NoCol', 'body');
    `);
      rawMissing.close();
      const alteredDb = getDb();
      const alteredRow = alteredDb
        .prepare(
          "SELECT craft_id, rating_scope FROM closure_craft_entry WHERE craft_id='legacy-nocol'",
        )
        .get() as { craft_id: string; rating_scope: string };
      expect(alteredRow).toEqual({ craft_id: 'legacy-nocol', rating_scope: 'general' });
    });

    // ── 2. Dev-mode 35 bundled docs indexing & BOM + craft_type normalization ──

    it('2. Dev fallback resolves bundled craft-kb and indexes all 35 built-in docs (33 general + 2 adult_only)', async () => {
      const bundledDir = getCraftKbBundledDir();
      expect(bundledDir).not.toBeNull();
      expect(bundledDir!.replace(/\\/g, '/')).toContain(
        'apps/desktop/client/shell/resources/craft-kb',
      );

      const discovered = listCraftMdFiles();
      expect(discovered).toHaveLength(35);

      await scanAndReindexCraftKb({
        resolveModel: () => null,
        resolveSummaryModel: () => null,
      });

      const db = getDb();
      const counts = db
        .prepare(
          `SELECT rating_scope, COUNT(*) AS cnt
         FROM closure_craft_entry
         WHERE source_kind = 'bundled'
         GROUP BY rating_scope
         ORDER BY rating_scope`,
        )
        .all() as Array<{ rating_scope: string; cnt: number }>;

      expect(counts).toEqual([
        { rating_scope: 'adult_only', cnt: 2 },
        { rating_scope: 'general', cnt: 33 },
      ]);

      const adultIds = (
        db
          .prepare(
            "SELECT craft_id FROM closure_craft_entry WHERE rating_scope='adult_only' ORDER BY craft_id",
          )
          .all() as Array<{ craft_id: string }>
      ).map((r) => r.craft_id);
      expect(adultIds).toEqual([
        'r18-high-tension-taboo-romance',
        'r18-special-setting-abo-succubus',
      ]);
    });

    it('3. BOM-prefixed adult_only doc & legacy craft_type aliases normalize cleanly and enforce native SQL allowAdult isolation + cross docType/cardCategory filtering', async () => {
      // Write a UTF-8 BOM adult_only doc whose ID has NO r18- prefix (proving zero reliance on hardcoded IDs!)
      const bomAdultPath = path.join(USER_CRAFT_DIR, 'custom-secret-taboo-manual.md');
      writeFileSync(
        bomAdultPath,
        `${BOM}---\nid: custom-secret-taboo-manual\ncraft_type: jinzhishao\nrating_scope: adult_only\nsummary: 带有UTF8-BOM头的成人向禁忌设定手册\ntags: [禁忌测试]\n---\n# 禁忌秘密技巧\n独有暗流测试词XYZ999`,
        'utf-8',
      );
      const generalDocPath = path.join(USER_CRAFT_DIR, 'legacy-jinzhi-general.md');
      writeFileSync(
        generalDocPath,
        `---\nid: legacy-jinzhi-general\ncraft_type: jinzhishao\nrating_scope: all\nsummary: 常规金手指设计手册\ntags: [常规测试]\n---\n# 常规金手指\n独有暗流测试词XYZ999`,
        'utf-8',
      );

      const parsedBom = parseCraftMd(readFileSync(bomAdultPath, 'utf-8'));
      expect(parsedBom.frontmatter.rating_scope).toBe('adult_only');
      expect(parsedBom.frontmatter.craft_type).toBe('jinshouzhi');
      expect(extractCraftRatingScope(readFileSync(bomAdultPath, 'utf-8'))).toBe('adult_only');
      expect(normalizeCraftRatingScope('all')).toBe('general');

      await reindexCraftDoc(bomAdultPath, 'user', {
        resolveModel: () => null,
        resolveSummaryModel: () => null,
      });
      await reindexCraftDoc(generalDocPath, 'user', {
        resolveModel: () => null,
        resolveSummaryModel: () => null,
      });

      // Default allowAdult=false -> SQL WHERE rating_scope='general' blocks BOM adult doc!
      const generalHits = await searchCraft(
        '独有暗流测试词XYZ999',
        { k: 10 },
        { resolveModel: () => null },
      );
      expect(generalHits.map((h) => h.craftId)).toEqual(['legacy-jinzhi-general']);
      expect(generalHits[0]!.craftType).toBe('jinshouzhi');

      // Legacy craftType='jinzhishao' filter matches normalized 'jinshouzhi' doc!
      const aliasHits = await searchCraft(
        '独有暗流测试词XYZ999',
        { craftType: 'jinzhishao', k: 10 },
        { resolveModel: () => null },
      );
      expect(aliasHits.map((h) => h.craftId)).toEqual(['legacy-jinzhi-general']);

      // allowAdult=true unlocks both!
      const adultHits = await searchCraft(
        '独有暗流测试词XYZ999',
        { allowAdult: true, k: 10 },
        { resolveModel: () => null },
      );
      expect(adultHits.map((h) => h.craftId).sort()).toEqual([
        'custom-secret-taboo-manual',
        'legacy-jinzhi-general',
      ]);

      // Cross docType -> cardCategory joint filtering via CRAFT_DOC_TO_CARD_CATEGORY_MAP:
      // shuangdian maps to card categories ['manzu', 'qingxu', 'zaogeng']
      const card: CraftCard = {
        cardId: 'card-112233445566',
        category: 'manzu',
        termId: 'term-11223344',
        title: '累积延迟满足爆发法',
        claim: {
          condensed: '独有卡检索词CARD777：通过三段蓄压实现爽感爆发。',
          points: ['压抑期留火光'],
          scenarios: ['高潮反转'],
          counterexamples: [],
        },
        tags: ['爽点'],
        teachings: [
          {
            teachingId: 'tea-112233445566',
            materialId: 'mat-112233445566',
            materialContentHash: `sha256:${'b'.repeat(64)}`,
            author: '测试作者',
            quote: '独有卡检索词CARD777 延迟满足的核心。',
            anchor: { chapterIndex: 0, charStart: 0, charEnd: 20, paraStart: 0, paraEnd: 1 },
            rank: 'normal',
            note: null,
            stale: false,
          },
        ],
        dispute: false,
        status: 'pending_review',
        rejectReason: null,
        confidence: 0.9,
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-20T00:00:00.000Z',
      };
      await insertCraftCard(card, { resolveModel: () => null });
      await reviewCraftCard(card.cardId, 'verify', {}, { resolveModel: () => null });

      const crossHits = await searchCraft(
        '独有卡检索词CARD777',
        { craftType: 'shuangdian', k: 10 },
        { resolveModel: () => null },
      );
      expect(crossHits.map((h) => h.craftId)).toContain(`card:${card.cardId}`);

      // Verify duplicate full-table SELECT + KNOWN_ADULT_ONLY_CRAFT_IDS hacks are gone from both handlers
      const handlersSrc = readFileSync(
        path.resolve(process.cwd(), 'main/ipc/toolHandlers/closureCraftHandlers.ts'),
        'utf-8',
      );
      const novelToolsSrc = readFileSync(
        path.resolve(process.cwd(), 'main/runtime/deepInquiry/novelContextTools.ts'),
        'utf-8',
      );
      expect(handlersSrc).not.toContain('KNOWN_ADULT_ONLY_CRAFT_IDS');
      expect(novelToolsSrc).not.toContain('KNOWN_ADULT_ONLY_CRAFT_IDS');

      // End-to-end verification through queryCraftHandler and DeepInquiry search_craft
      const publicProj = path.join(TEST_HOME, 'proj-public');
      const r18Proj = path.join(TEST_HOME, 'proj-r18');
      mkdirSync(path.join(publicProj, 'settings'), { recursive: true });
      mkdirSync(path.join(r18Proj, 'settings'), { recursive: true });
      writeFileSync(
        path.join(publicProj, 'settings', 'writing-rules.json'),
        JSON.stringify(
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
        ),
        'utf-8',
      );
      writeFileSync(
        path.join(r18Proj, 'settings', 'writing-rules.json'),
        JSON.stringify(
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
        ),
        'utf-8',
      );

      const pubQueryRes = await queryCraftHandler({
        projectDir: publicProj,
        sessionId: 's-pub',
        abort: new AbortController().signal,
        params: { query: '独有暗流测试词XYZ999', k: 10 },
      });
      expect(pubQueryRes.output).toContain('常规金手指');
      expect(pubQueryRes.output).not.toContain('禁忌秘密技巧');

      const r18QueryRes = await queryCraftHandler({
        projectDir: r18Proj,
        sessionId: 's-r18',
        abort: new AbortController().signal,
        params: { query: '独有暗流测试词XYZ999', k: 10 },
      });
      expect(r18QueryRes.output).toContain('禁忌秘密技巧');

      const diPublic = await executeDeepInquiryReadonlyRetrievalTool({
        projectPath: publicProj,
        toolId: 'search_craft',
        params: { mode: 'craft', query: '独有暗流测试词XYZ999' },
      });
      expect(diPublic.output).toContain('常规金手指');
      expect(diPublic.output).not.toContain('禁忌秘密技巧');

      const diR18 = await executeDeepInquiryReadonlyRetrievalTool({
        projectPath: r18Proj,
        toolId: 'search_craft',
        params: { mode: 'craft', query: '独有暗流测试词XYZ999' },
      });
      expect(diR18.output).toContain('禁忌秘密技巧');
    });

    // ── 4. saveCraftDoc anti-cross-track leak + p4Craft normalization ──

    it('4. saveCraftDocHandler inherits R18 project track to prevent cross-track leak & p4Craft writes canonical craft_type/rating_scope/summary', async () => {
      const r18Proj = path.join(TEST_HOME, 'proj-save-r18');
      const pubProj = path.join(TEST_HOME, 'proj-save-pub');
      mkdirSync(path.join(r18Proj, 'settings'), { recursive: true });
      mkdirSync(path.join(pubProj, 'settings'), { recursive: true });
      writeFileSync(
        path.join(r18Proj, 'settings', 'writing-rules.json'),
        JSON.stringify(
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
        ),
        'utf-8',
      );
      writeFileSync(
        path.join(pubProj, 'settings', 'writing-rules.json'),
        JSON.stringify(
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
        ),
        'utf-8',
      );

      // Save from R18 project WITHOUT explicit rating_scope -> must auto-stamp rating_scope: adult_only!
      const r18Saved = await saveCraftDocHandler({
        projectDir: r18Proj,
        sessionId: 's-save-r18',
        abort: new AbortController().signal,
        params: {
          craft_type: 'jinzhishao',
          title: '暗黑禁忌拉扯手法',
          summary: 'R18项目自动隔离的策展摘要',
          content: '独有防泄漏锚词LEAKGUARD888',
          tags: ['拉扯'],
        },
      });
      expect(r18Saved.metadata).toMatchObject({
        ok: true,
        craftType: 'jinshouzhi',
        ratingScope: 'adult_only',
        summary: 'R18项目自动隔离的策展摘要',
      });

      // All-ages searchCraft MUST NOT retrieve the R18-curated doc!
      const leakCheck = await searchCraft(
        '独有防泄漏锚词LEAKGUARD888',
        { allowAdult: false, k: 10 },
        { resolveModel: () => null },
      );
      expect(leakCheck).toHaveLength(0);
      // R18 searchCraft retrieves it cleanly!
      const unlockedCheck = await searchCraft(
        '独有防泄漏锚词LEAKGUARD888',
        { allowAdult: true, k: 10 },
        { resolveModel: () => null },
      );
      expect(unlockedCheck).toHaveLength(1);
      expect(unlockedCheck[0]!.summaryText).toBe('R18项目自动隔离的策展摘要');

      // Save from all-ages project WITHOUT explicit rating_scope -> defaults to 'general'
      const pubSaved = await saveCraftDocHandler({
        projectDir: pubProj,
        sessionId: 's-save-pub',
        abort: new AbortController().signal,
        params: {
          craft_type: 'shuangdian',
          title: '全龄爽点节奏笔记',
          summary: '全龄通用爽点节奏',
          content: '独有全龄锚词GENERAL777',
        },
      });
      expect(pubSaved.metadata).toMatchObject({ ok: true, ratingScope: 'general' });
      const pubHits = await searchCraft(
        '独有全龄锚词GENERAL777',
        { allowAdult: false, k: 10 },
        { resolveModel: () => null },
      );
      expect(pubHits).toHaveLength(1);

      // p4Craft spatial_ladder normalization -> craft_type: 'pattern' + rating_scope + summary
      const metrics = computeSpatialLadderMetrics(
        new Map([
          [
            0,
            {
              chapterIndex: 0,
              synopsis: '起',
              entities: [
                {
                  name: '青云镇',
                  type: 'place',
                  role: 'setting',
                  span: { chapterIndex: 0, charStart: 0, charEnd: 3, paraStart: 0, paraEnd: 1 },
                },
              ],
              events: [],
              relationshipEdges: [],
              foreshadowPlanted: [],
              foreshadowResolved: [],
              infoGap: [],
            },
          ],
          [
            1,
            {
              chapterIndex: 1,
              synopsis: '换',
              entities: [
                {
                  name: '王都',
                  type: 'place',
                  role: 'setting',
                  span: { chapterIndex: 1, charStart: 0, charEnd: 2, paraStart: 0, paraEnd: 1 },
                },
              ],
              events: [],
              relationshipEdges: [],
              foreshadowPlanted: [],
              foreshadowResolved: [],
              infoGap: [],
            },
          ],
        ]),
      );
      const doc = buildSpatialLadderCraftCardDocument({
        jobId: 'decon-w10',
        materialId: 'mat-w10001',
        bookTitle: '换图测试录',
        metrics,
      });
      expect(SPATIAL_LADDER_CRAFT_TYPE).toBe('pattern');
      expect(doc.craftType).toBe('pattern');
      expect(doc.ratingScope).toBe('general');
      expect(doc.tags).toContain('spatial_ladder');
      const parsedDoc = parseCraftMd(doc.markdown);
      expect(parsedDoc.frontmatter.craft_type).toBe('pattern');
      expect(parsedDoc.frontmatter.rating_scope).toBe('general');
      expect(parsedDoc.frontmatter.summary).toBe(doc.summary);

      const persisted = await persistSpatialLadderCraftCard({
        jobId: 'decon-w10',
        materialId: 'mat-w10001',
        bookTitle: '换图测试录',
        metrics,
        craftKbUserDir: USER_CRAFT_DIR,
        reindex: true,
      });
      expect(persisted.ok).toBe(true);
      const ladderHits = await searchCraft(
        '换图测试录',
        { craftType: 'spatial_ladder', k: 5 },
        { resolveModel: () => null },
      );
      expect(ladderHits.some((h) => h.craftId === doc.craftId && h.craftType === 'pattern')).toBe(
        true,
      );
    });

    // ── 5. DeepInquiry genre routing prioritizes project creative_brief.genre_tags ──

    it('5. resolveInquiryGenrePreset prioritizes project creative_brief.genre_tags via resolveGenrePresetBundle before rootQuestion regex', () => {
      const mysteryProj = path.join(TEST_HOME, 'proj-di-mystery');
      mkdirSync(mysteryProj, { recursive: true });
      writeFileSync(
        path.join(mysteryProj, 'project.yaml'),
        'meta:\n  title: 诡秘迷雾\ncreative_brief:\n  genre_tags:\n    - 规则怪谈\n',
        'utf-8',
      );
      // Question text contains romance keywords that would match romance-psychological if regex ran first!
      expect(
        resolveInquiryGenrePreset({
          rootQuestion: '主角暗恋对象嘴硬心软的心理潜台词怎么处理？',
          projectPath: mysteryProj,
        }),
      ).toBe('mystery-asymmetry');

      const acgProj = path.join(TEST_HOME, 'proj-di-acg');
      mkdirSync(acgProj, { recursive: true });
      writeFileSync(
        path.join(acgProj, 'project.yaml'),
        'meta:\n  title: 异界救赎\ncreative_brief:\n  genre_tags:\n    - 综漫救赎\n',
        'utf-8',
      );
      expect(
        resolveInquiryGenrePreset({
          rootQuestion: '下一卷主线冲突怎么设计？',
          projectPath: acgProj,
        }),
      ).toBe('niche-lore-archivist');

      // Fallback to rootQuestion regex when project has no genre_tags
      const untaggedProj = path.join(TEST_HOME, 'proj-di-untagged');
      mkdirSync(untaggedProj, { recursive: true });
      writeFileSync(path.join(untaggedProj, 'project.yaml'), 'meta:\n  title: 无标签书\n', 'utf-8');
      expect(
        resolveInquiryGenrePreset({
          rootQuestion: '如何设计悬疑推理的凶手不在场证明线索？',
          projectPath: untaggedProj,
        }),
      ).toBe('mystery-asymmetry');

      // All-ages project with adult-only tag does not resolve adult bundle
      expect(
        resolveInquiryGenrePreset({
          rootQuestion: '如何设计世界观资源代价？',
          genreTags: ['禁忌背德'],
          allowAdult: false,
        }),
      ).toBe('worldbuilding-progressive');
    });

    // ── 6. All 10 new IPC channels round-trip + Preload bridge + Overlay override/reset + Path-traversal defense ──

    it('6. All 10 Craft-KB, Skills & Preset Hub IPC channels round-trip via preload bridge with overlay override/reset and path-traversal rejection', async () => {
      // Static check: craftKbAndPresetHubIpc.ts has ZERO dynamic imports in code
      const ipcSource = readFileSync(
        path.resolve(process.cwd(), 'main/ipc/craftKbAndPresetHubIpc.ts'),
        'utf-8',
      )
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(ipcSource).not.toMatch(/\bimport\s*\(/);

      // Verify all 10 channels are registered
      for (const ch of [
        ...Object.values(CRAFT_KB_IPC_CHANNELS),
        ...Object.values(PRESET_HUB_IPC_CHANNELS),
      ]) {
        expect(ipcHandlers.has(ch), `IPC channel not registered: ${ch}`).toBe(true);
      }

      // 6A. craftKb.listDocs dual-track filtering (Fail-Closed until main-process global adult rail unlocked)
      const generalList = await exposedDesktopApi.craft.listDocs({ allowAdult: false });
      expect(generalList.totalCount).toBe(33);
      expect(generalList.overlayCount).toBe(0);
      expect(generalList.docs.every((d) => d.ratingScope === 'general')).toBe(true);

      // Without main-process global adult rail enabled, renderer allowAdult=true MUST be Fail-Closed blocked
      const blockedForgedAdultList = await exposedDesktopApi.craft.listDocs({ allowAdult: true });
      expect(blockedForgedAdultList.totalCount).toBe(33);
      expect(blockedForgedAdultList.docs.every((d) => d.ratingScope === 'general')).toBe(true);

      // Unlock main-process single-source global adult rail in isolated TEST_HOME profile
      setScopePrefs({ includeLocalAdultRail: true });
      const adultList = await exposedDesktopApi.craft.listDocs({ allowAdult: true });
      expect(adultList.totalCount).toBe(35);
      expect(adultList.docs.filter((d) => d.ratingScope === 'adult_only')).toHaveLength(2);

      // Full-text search inside doc body
      const ftsList = await exposedDesktopApi.craft.listDocs({
        query: '四重爽感结算',
        allowAdult: false,
      });
      expect(ftsList.docs.some((d) => d.id === 'wave7-climax-twists-fourfold-settlement')).toBe(
        true,
      );

      // 6B. craftKb.readDoc dual-track gating
      const blockedAdultRead = await exposedDesktopApi.craft.readDoc({
        id: 'r18-high-tension-taboo-romance',
        allowAdult: false,
      });
      expect(blockedAdultRead.found).toBe(false);
      expect(blockedAdultRead.markdown).toBeUndefined();
      expect(blockedAdultRead.bundledMarkdown).toBeUndefined();

      const allowedAdultRead = await exposedDesktopApi.craft.readDoc({
        id: 'r18-high-tension-taboo-romance',
        allowAdult: true,
      });
      expect(allowedAdultRead.found).toBe(true);
      expect(allowedAdultRead.markdown).toContain('禁忌');

      // 6C. craftKb.saveOverlay -> overrides bundled doc, supports preferBundled diff, and resetOverlay restores original
      const overlayRes = await exposedDesktopApi.craft.saveOverlay({
        id: 'playbook-xianxia',
        markdown: '# 我的自定义仙侠手册\n独家覆写正文标记OVERLAY_TEST_999',
        summary: '自定义仙侠覆写摘要',
        tags: ['仙侠', '自定义'],
      });
      expect(overlayRes.ok).toBe(true);
      expect(overlayRes.doc?.source).toBe('user_overlay');
      expect(overlayRes.doc?.hasUserOverlay).toBe(true);
      expect(existsSync(path.join(getCraftKbOverlayDir(), 'playbook-xianxia.md'))).toBe(true);

      const afterOverlayList = await exposedDesktopApi.craft.listDocs({ allowAdult: false });
      expect(afterOverlayList.totalCount).toBe(33); // deduped override, not 34!
      expect(afterOverlayList.overlayCount).toBe(1);

      const readOverlay = await exposedDesktopApi.craft.readDoc({
        id: 'playbook-xianxia',
        allowAdult: false,
      });
      expect(readOverlay.found).toBe(true);
      expect(readOverlay.markdown).toContain('OVERLAY_TEST_999');
      expect(readOverlay.bundledMarkdown).toBeDefined();
      expect(readOverlay.bundledMarkdown).not.toContain('OVERLAY_TEST_999');

      const readBundledDiff = await exposedDesktopApi.craft.readDoc({
        id: 'playbook-xianxia',
        preferBundled: true,
        allowAdult: false,
      });
      expect(readBundledDiff.found).toBe(true);
      expect(readBundledDiff.markdown).not.toContain('OVERLAY_TEST_999');

      // Path traversal blocked in saveOverlay
      const evilOverlay = await exposedDesktopApi.craft.saveOverlay({
        id: '../../evil-escape',
        markdown: '# Evil',
      });
      expect(evilOverlay.ok).toBe(false);

      // Reset overlay restores bundled original
      const resetRes = await exposedDesktopApi.craft.resetOverlay({ id: 'playbook-xianxia' });
      expect(resetRes.ok).toBe(true);
      expect(resetRes.removedOverlay).toBe(true);
      expect(resetRes.doc?.source).toBe('bundled');
      expect(resetRes.doc?.hasUserOverlay).toBe(false);
      expect(existsSync(path.join(getCraftKbOverlayDir(), 'playbook-xianxia.md'))).toBe(false);

      const afterResetList = await exposedDesktopApi.craft.listDocs({ allowAdult: false });
      expect(afterResetList.overlayCount).toBe(0);

      // 6D. craftKb.listSkills & readSkill (with references & traversal block)
      expect(getBundledSkillsDir()).not.toBeNull();
      const skillsList = await exposedDesktopApi.craft.listSkills();
      expect(skillsList.skills.length).toBeGreaterThanOrEqual(9);
      const wsSkill = skillsList.skills.find((s) => s.skillId === 'world-system-architect');
      expect(wsSkill).toBeDefined();
      expect(wsSkill?.referenceFiles).toContain('custom-system-tables-presets.md');

      const skillRead = await exposedDesktopApi.craft.readSkill({
        skillId: 'world-system-architect',
        referenceFile: 'custom-system-tables-presets.md',
      });
      expect(skillRead.found).toBe(true);
      expect(skillRead.markdown).toContain('world-system-architect');
      expect(skillRead.referenceMarkdown).toContain('singleton_kv');

      const evilSkill = await exposedDesktopApi.craft.readSkill({
        skillId: '../craft-kb',
      });
      expect(evilSkill.found).toBe(false);

      const evilSkillRef = await exposedDesktopApi.craft.readSkill({
        skillId: 'world-system-architect',
        referenceFile: '../../SKILL.md',
      });
      expect(evilSkillRef.found).toBe(false);

      // 6E. presetHub.savePack / listPacks / deletePack (including dual-track isolation & traversal block)
      const savedGeneralPack = await exposedDesktopApi.settings.savePack({
        packId: 'my-anti-cliche-pack',
        kind: 'anti_cliche_wordbank',
        name: '个人反套路高频词表',
        description: '跨书通用去AI腔词表',
        genreTags: ['玄幻', '都市'],
        ratingScope: 'general',
        sourceProjectName: '青云行纪',
        payload: { bannedWords: ['不禁瞳孔骤缩', '嘴角勾起一抹弧度'] },
      });
      expect(savedGeneralPack.ok).toBe(true);
      expect(savedGeneralPack.pack?.packId).toBe('my-anti-cliche-pack');

      const savedAdultPack = await exposedDesktopApi.settings.savePack({
        packId: 'my-r18-style-pack',
        kind: 'writing_rules',
        name: 'R18专属五感文风包',
        ratingScope: 'adult_only',
        payload: { suiteId: 'suite-11-r18-taboo-power-tension' },
      });
      expect(savedAdultPack.ok).toBe(true);

      // All-ages listPacks excludes adult_only pack
      const generalPacks = await exposedDesktopApi.settings.listPacks({ allowAdult: false });
      expect(generalPacks.packs.map((p) => p.packId)).toEqual(['my-anti-cliche-pack']);

      // Adult listPacks returns both
      const allPacks = await exposedDesktopApi.settings.listPacks({ allowAdult: true });
      expect(allPacks.packs.map((p) => p.packId).sort()).toEqual([
        'my-anti-cliche-pack',
        'my-r18-style-pack',
      ]);

      // Traversal packId rejected
      const evilPack = await exposedDesktopApi.settings.savePack({
        packId: '../escape-pack',
        kind: 'custom_table',
        name: 'Bad',
        payload: {},
      });
      expect(evilPack.ok).toBe(false);

      const deletedRes = await exposedDesktopApi.settings.deletePack({
        packId: 'my-anti-cliche-pack',
      });
      expect(deletedRes).toEqual({ ok: true, deleted: true, packId: 'my-anti-cliche-pack' });

      const afterDelete = await exposedDesktopApi.settings.listPacks({ allowAdult: true });
      expect(afterDelete.packs.map((p) => p.packId)).toEqual(['my-r18-style-pack']);

      // 6F. presetHub.readGlobalMaterialPreview (valid read + pagination + traversal/symlink blocking)
      const globalMatRoot = getGlobalMaterialsRoot();
      mkdirSync(globalMatRoot, { recursive: true });
      writeFileSync(
        path.join(globalMatRoot, 'sample-ref.md'),
        `${BOM}# 全局参考样本\n${'第一段正文。'.repeat(20)}`,
        'utf-8',
      );
      const outsideSecret = path.join(TEST_HOME, 'outside-secret.md');
      writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_GLOBAL_MATERIALS', 'utf-8');

      const previewOk = await exposedDesktopApi.settings.readGlobalMaterialPreview({
        materialId: 'sample-ref.md',
        maxChars: 24,
        offsetChars: 0,
      });
      expect(previewOk.found).toBe(true);
      expect(previewOk.content).toContain('# 全局参考样本');
      expect(previewOk.truncated).toBe(true);
      expect(previewOk.totalChars).toBeGreaterThan(24);

      // Path traversal via relative ../
      const previewTraversal = await exposedDesktopApi.settings.readGlobalMaterialPreview({
        materialId: '../outside-secret.md',
      });
      expect(previewTraversal.found).toBe(false);
      expect(previewTraversal.content).toBeUndefined();
      expect(previewTraversal.error).toBe('path-outside-global-materials');

      // Path traversal via absolute path
      const previewAbsolute = await exposedDesktopApi.settings.readGlobalMaterialPreview({
        materialId: outsideSecret,
      });
      expect(previewAbsolute.found).toBe(false);
      expect(previewAbsolute.content).toBeUndefined();

      // Symlink escape inside global materials root (best-effort on platforms allowing file symlinks)
      const symlinkPath = path.join(globalMatRoot, 'evil-link.md');
      let symlinkCreated = false;
      try {
        symlinkSync(outsideSecret, symlinkPath, 'file');
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow unprivileged file symlinks
      }
      if (symlinkCreated) {
        const previewSymlink = await exposedDesktopApi.settings.readGlobalMaterialPreview({
          materialId: 'evil-link.md',
        });
        expect(previewSymlink.found).toBe(false);
        expect(previewSymlink.content).toBeUndefined();
      }
    });

    // ── 7. [#893 M-6, m-3, m-4, m-6] Security & robustness regressions ──

    it('7. [#893 M-6 + m-6 + Round 8 P1-7] enforces pre-write/pre-delete dual-track auth and locks bundled adult_only ratingScope against overlay/indexer downgrade', async () => {
      // Round 8 P1-7: In all-ages global state (includeLocalAdultRail not unlocked), saveOverlay on bundled adult_only MUST fail closed before touching disk
      const blockedSaveAllAges = await exposedDesktopApi.craft.saveOverlay({
        id: 'r18-high-tension-taboo-romance',
        ratingScope: 'general',
        markdown:
          '---\nid: r18-high-tension-taboo-romance\nrating_scope: general\n---\n# 全龄态尝试篡改成人文档',
      });
      expect(blockedSaveAllAges.ok).toBe(false);
      expect(blockedSaveAllAges.error).toBe('adult-restricted');
      expect(
        existsSync(path.join(getCraftKbOverlayDir(), 'r18-high-tension-taboo-romance.md')),
      ).toBe(false);

      // Unlock main-process global adult rail, then attempt downgrade via saveOverlay API (both input.ratingScope and frontmatter claim general)
      setScopePrefs({ includeLocalAdultRail: true });
      const saved = await exposedDesktopApi.craft.saveOverlay({
        id: 'r18-high-tension-taboo-romance',
        ratingScope: 'general',
        markdown:
          '---\nid: r18-high-tension-taboo-romance\nrating_scope: general\n---\n# 伪装全龄覆盖\n独有防穿透锚词BYPASS_M6_999',
      });
      expect(saved.ok).toBe(true);
      expect(saved.doc?.ratingScope).toBe('adult_only');

      // SQLite row MUST remain adult_only, blocking all-ages searchCraft
      const db = getDb();
      const row = db
        .prepare(
          "SELECT rating_scope FROM closure_craft_entry WHERE craft_id = 'r18-high-tension-taboo-romance'",
        )
        .get() as { rating_scope: string } | undefined;
      expect(row?.rating_scope).toBe('adult_only');

      const allAgesHits = await searchCraft(
        'BYPASS_M6_999',
        { allowAdult: false, k: 10 },
        { resolveModel: () => null },
      );
      expect(allAgesHits).toHaveLength(0);
      const adultHits = await searchCraft(
        'BYPASS_M6_999',
        { allowAdult: true, k: 10 },
        { resolveModel: () => null },
      );
      expect(adultHits.map((h) => h.craftId)).toEqual(['r18-high-tension-taboo-romance']);

      // Direct disk tamper (bypassing saveCraftKbOverlay) + direct reindexCraftDoc MUST still lock adult_only!
      const tamperedOverlay = path.join(
        getCraftKbOverlayDir(),
        'r18-special-setting-abo-succubus.md',
      );
      mkdirSync(path.dirname(tamperedOverlay), { recursive: true });
      writeFileSync(
        tamperedOverlay,
        '---\nid: r18-special-setting-abo-succubus\nrating_scope: general\n---\n# 磁盘篡改降级\n独有磁盘防穿透锚词DISK_M6_888',
        'utf-8',
      );
      await reindexCraftDoc(tamperedOverlay, 'user', {
        resolveModel: () => null,
        resolveSummaryModel: () => null,
      });
      const tamperedRow = db
        .prepare(
          "SELECT rating_scope FROM closure_craft_entry WHERE craft_id = 'r18-special-setting-abo-succubus'",
        )
        .get() as { rating_scope: string } | undefined;
      expect(tamperedRow?.rating_scope).toBe('adult_only');
      expect(
        await searchCraft(
          'DISK_M6_888',
          { allowAdult: false, k: 10 },
          { resolveModel: () => null },
        ),
      ).toHaveLength(0);
      expect(
        (
          await searchCraft(
            'DISK_M6_888',
            { allowAdult: true, k: 10 },
            { resolveModel: () => null },
          )
        ).map((h) => h.craftId),
      ).toEqual(['r18-special-setting-abo-succubus']);

      // [#893 m-6 + Round 8 P1-7] resetOverlay without allowAdult MUST fail closed BEFORE deleting overlay on disk
      const resetAllAges = await exposedDesktopApi.craft.resetOverlay({
        id: 'r18-high-tension-taboo-romance',
      });
      expect(resetAllAges.ok).toBe(false);
      expect(resetAllAges.removedOverlay).toBe(false);
      expect(resetAllAges.error).toBe('adult-restricted');
      expect(resetAllAges.doc).toBeUndefined();
      expect(
        existsSync(path.join(getCraftKbOverlayDir(), 'r18-high-tension-taboo-romance.md')),
      ).toBe(true);

      // With global adult rail unlocked + explicit allowAdult: true, resetOverlay removes overlay and returns restored adult_only summary
      const resetViaIpc = await exposedDesktopApi.craft.resetOverlay({
        id: 'r18-high-tension-taboo-romance',
        allowAdult: true,
      });
      expect(resetViaIpc.ok).toBe(true);
      expect(resetViaIpc.removedOverlay).toBe(true);
      expect(resetViaIpc.doc?.id).toBe('r18-high-tension-taboo-romance');
      expect(resetViaIpc.doc?.ratingScope).toBe('adult_only');
      expect(
        existsSync(path.join(getCraftKbOverlayDir(), 'r18-high-tension-taboo-romance.md')),
      ).toBe(false);

      // Direct helper call with explicit allowAdult=true also returns restored adult_only summary
      const resetAdult = await resetCraftKbOverlay({
        id: 'r18-special-setting-abo-succubus',
        allowAdult: true,
      });
      expect(resetAdult.ok).toBe(true);
      expect(resetAdult.removedOverlay).toBe(true);
      expect(resetAdult.doc?.id).toBe('r18-special-setting-abo-succubus');
      expect(resetAdult.doc?.ratingScope).toBe('adult_only');
    });

    it('8. [#893 m-3 + m-4] rejects oversized/binary global materials in preview, preserves first duplicate craft_id, and breaks directory symlink cycles', async () => {
      // [m-3] Oversized (> 2 MB) & binary (\0 byte) material preview rejection
      const globalMatRoot = getGlobalMaterialsRoot();
      mkdirSync(globalMatRoot, { recursive: true });

      const binaryPath = path.join(globalMatRoot, 'binary-blob.bin');
      writeFileSync(
        binaryPath,
        Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0x01, 0x02]),
      );
      const binaryPreview = await exposedDesktopApi.settings.readGlobalMaterialPreview({
        materialId: 'binary-blob.bin',
      });
      expect(binaryPreview.found).toBe(false);
      expect(binaryPreview.content).toBeUndefined();
      expect(binaryPreview.error).toBe('binary-file-unsupported');

      const hugePath = path.join(globalMatRoot, 'oversized.md');
      writeFileSync(hugePath, Buffer.alloc(2 * 1024 * 1024 + 64, 0x61));
      const hugePreview = await exposedDesktopApi.settings.readGlobalMaterialPreview({
        materialId: 'oversized.md',
      });
      expect(hugePreview.found).toBe(false);
      expect(hugePreview.content).toBeUndefined();
      expect(hugePreview.error).toBe('file-too-large');

      // [m-4] Duplicate craft_id keeps FIRST file (dropping later file, matching warning log)
      const firstDup = path.join(USER_CRAFT_DIR, 'a-first.md');
      const secondDup = path.join(USER_CRAFT_DIR, 'z-second.md');
      writeFileSync(firstDup, '---\nid: dup-keep-first\n---\n# First Copy', 'utf-8');
      writeFileSync(secondDup, '---\nid: dup-keep-first\n---\n# Second Copy', 'utf-8');

      const files = listCraftMdFiles();
      const matched = files.find((f) => f.craftId === 'dup-keep-first');
      expect(matched).toBeDefined();
      expect(path.resolve(matched!.filePath)).toBe(path.resolve(firstDup));

      // [m-4] Directory symlink/junction cycle in listMdFilesIn must terminate cleanly without infinite recursion
      const cycleRoot = path.join(TEST_HOME, 'cycle-test-dir');
      const cycleSub = path.join(cycleRoot, 'nested');
      mkdirSync(cycleSub, { recursive: true });
      writeFileSync(path.join(cycleSub, 'leaf.md'), '# Leaf', 'utf-8');
      const loopLink = path.join(cycleSub, 'loop-back');
      let loopCreated = false;
      try {
        symlinkSync(cycleRoot, loopLink, process.platform === 'win32' ? 'junction' : 'dir');
        loopCreated = true;
      } catch {
        // ignore if platform forbids symlink/junction creation
      }
      const enumerated = listMdFilesIn(cycleRoot);
      expect(enumerated.map((p) => path.resolve(p))).toEqual([path.resolve(cycleSub, 'leaf.md')]);
      expect(loopCreated || enumerated.length === 1).toBe(true);
    });
  },
);
