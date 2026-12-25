import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CraftCard,
  CraftMergeReview,
  CraftTerm,
  CraftTextTeaching,
  Material,
} from '@closure/shared-contracts';
import { getIpcChannelPolicy } from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  const fs = require('node:fs');
  const p = require('node:path');
  const o = require('node:os');
  return fs.realpathSync.native(fs.mkdtempSync(p.join(o.tmpdir(), 'closure-round12-craft-canon-')));
});
const scopePrefsState = vi.hoisted(() => ({ includeLocalAdultRail: false }));
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const fetchOnlineMock = vi.hoisted(() => vi.fn());

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'userData' ? path.join(TEST_HOME, 'user-data') : TEST_HOME,
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn(), removeHandler: vi.fn() },
}));

vi.mock('../main/imageStudio/communityDictionaryDownloader', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/imageStudio/communityDictionaryDownloader')>();
  return {
    ...actual,
    getScopePrefs: () => ({
      ...actual.getScopePrefs(),
      includeLocalAdultRail: scopePrefsState.includeLocalAdultRail,
    }),
  };
});

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

vi.mock('../main/ipc/projectIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/projectIpc')>();
  return {
    ...actual,
    getSenderWatchedProjectDir: (senderId: number) => watchedBySender.get(senderId),
  };
});

vi.mock('../main/ipc/toolHandlers/onlineMaterial', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/toolHandlers/onlineMaterial')>();
  return {
    ...actual,
    fetchOnlinePageAsMarkdown: (...args: unknown[]) => fetchOnlineMock(...args),
  };
});

import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  getGlobalMaterialsRoot,
  getMaterialRow,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import {
  appendCraftTeaching,
  cardCraftId,
  getCraftCard,
  getCraftCardRow,
  insertCraftCard,
  insertCraftCardRowSync,
} from '../main/db/closureCraftCardRepository';
import {
  getCraftTermRatingScope,
  insertCraftTerm,
  mergeCraftTerm,
  queryApprovedCraftTerms,
} from '../main/db/closureCraftTermRepository';
import { insertCraftMergeReview } from '../main/db/closureCraftMergeReviewRepository';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { searchGlobalMaterialsForRecall } from '../main/db/closureRetrieval';
import { queryDeconCanonEntries, replaceDeconCanonEntries } from '../main/db/closure-canon';
import {
  queryDeconReportSummaries,
  upsertDeconJob,
  upsertDeconProduct,
  upsertDeconReport,
} from '../main/db/closure-decon';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { createCraftIpcHandlers } from '../main/ipc/craftIpc';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import {
  distillMaterial,
  stageMediaCraftCandidatesForReview,
} from '../main/ipc/toolHandlers/craftDistillPipeline';
import { deconCanonReadHandler } from '../main/ipc/toolHandlers/closureCraftHandlers';
import { executeDeepInquiryReadonlyRetrievalTool } from '../main/runtime/deepInquiry/novelContextTools';
import { runDeconP6 } from '../main/decon/p6Craft';
import { sha256DeconContent } from '../main/decon/deconRun';
import { registerDeconNativeOperation } from '../main/decon/deconNativeOperation';
import type { NativePipelineOperation } from '../main/ipc/toolHandlers/nativePipelineOperation';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const PROJ_ALL_AGES = path.join(TEST_HOME, 'book-all-ages');
const PROJ_R18 = path.join(TEST_HOME, 'book-r18');
const PROJ_OTHER = path.join(TEST_HOME, 'book-other-r18');
const PROJ_UNREGISTERED = path.join(TEST_HOME, 'unregistered-temp-dir');
const PROJ_SHOWCASE = path.join(TEST_HOME, SHOWCASE_SANDBOX_SUBDIR);

const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const NOW_ISO = '2026-11-26T10:00:00.000Z';

const SENDER_ALL_AGES = 12001;
const SENDER_R18 = 12002;
const SENDER_OTHER = 12003;
const SENDER_SHOWCASE = 12004;

const MAT_GLOBAL_GEN = 'mat-000000001201';
const MAT_GLOBAL_ADULT = 'mat-000000001202';
const MAT_ALLAGES_GEN = 'mat-000000001203';
const MAT_R18_ADULT = 'mat-000000001204';
const MAT_OTHER_GEN = 'mat-000000001205';

function makeSenderEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function writeProjectTrack(dir: string, profile: 'public_serialized' | 'adult_native_r18') {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'materials', '.derived'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  saveProject(dir, createEmptyProjectDocument(path.basename(dir), 'novel'));
}

function mkMaterial(opts: {
  materialId: string;
  scope: 'global' | 'project';
  projectId: string | null;
  name: string;
  sourcePath: string;
  ratingScope: 'general' | 'adult_only';
  contentHash?: string;
}): Material {
  return {
    materialId: opts.materialId,
    scope: opts.scope,
    projectId: opts.projectId,
    kind: 'prose',
    name: opts.name,
    format: 'txt',
    ratingScope: opts.ratingScope,
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: opts.sourcePath,
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: NOW_ISO,
      author: '测试作者',
      lang: 'zh',
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 400,
      chapterDetection: { method: 'none', confidence: 'high', matchedFormats: [] },
    },
    chapters: [
      {
        index: 0,
        title: '第1章',
        charStart: 0,
        charEnd: 400,
        paraStart: 0,
        paraEnd: 2,
        confidence: 'high',
        method: 'none',
      },
    ],
    chunkSpans: [],
    contentHash: opts.contentHash ?? CONTENT_HASH,
    status: 'ready',
  };
}

function mkTeaching(over: Partial<CraftTextTeaching> = {}): CraftTextTeaching {
  return {
    teachingId: 'tea-000000001201',
    materialId: MAT_GLOBAL_GEN,
    materialContentHash: CONTENT_HASH,
    author: '测试作者',
    quote: '先立悬念再给反转，节奏自然紧绷。',
    anchor: { chapterIndex: 0, charStart: 0, charEnd: 16, paraStart: 0, paraEnd: 1 },
    rank: 'normal',
    note: null,
    stale: false,
    ...over,
  };
}

function mkCard(over: Partial<CraftCard> = {}): CraftCard {
  return {
    cardId: 'card-000000001201',
    category: 'qingxu',
    termId: 'term-00001201',
    title: '普通节奏招式',
    claim: {
      condensed: '开篇三段建立预期再轻微错位以制造张力',
      points: ['前置预期'],
      scenarios: ['开篇'],
      counterexamples: [],
    },
    tags: ['节奏'],
    teachings: [mkTeaching()],
    dispute: false,
    status: 'pending_review',
    rejectReason: null,
    confidence: 0.8,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...over,
  };
}

function mkReview(
  reviewId: string,
  existingCardId: string,
  materialId: string,
  quote: string,
): CraftMergeReview {
  return {
    reviewId,
    newClaim: {
      claim: {
        condensed: '对比候选主张：节奏推进控制',
        points: ['控制揭示时机'],
        scenarios: ['转折'],
        counterexamples: [],
      },
      quote,
      anchor: { chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 },
      materialId,
      materialContentHash: CONTENT_HASH,
      author: '作者',
      category: 'qingxu',
      termId: 'term-00001201',
      tags: ['节奏'],
      confidence: 0.75,
    },
    existingCardId,
    similarity: 0.9,
    resolution: null,
    createdAt: NOW_ISO,
  };
}

describe.skipIf(!sqliteUsable)(
  'Round 12: Macro P1-1 (craft rating_scope write-chain + 10 craft IPC guards), P1-2 (decon_canon_read cross-project isolation), P1-3 (materials:import-online guard)',
  () => {
    let pidAllAges = '';
    let pidR18 = '';
    let pidOther = '';
    let globalOwner: BoundTestGlobalMaterialOwner | undefined;

    beforeAll(async () => {
      closeDb();
      resetSqliteVecState();
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      writeProjectTrack(PROJ_ALL_AGES, 'public_serialized');
      writeProjectTrack(PROJ_R18, 'adult_native_r18');
      writeProjectTrack(PROJ_OTHER, 'adult_native_r18');
      writeProjectTrack(PROJ_SHOWCASE, 'public_serialized');
      mkdirSync(PROJ_UNREGISTERED, { recursive: true });

      for (const dir of [PROJ_ALL_AGES, PROJ_R18, PROJ_OTHER, PROJ_SHOWCASE, PROJ_UNREGISTERED])
        allowPath(dir);

      ensureProject({
        name: 'AllAgesBook',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_ALL_AGES),
        path: path.resolve(PROJ_ALL_AGES),
      });
      ensureProject({
        name: 'R18Book',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_R18),
        path: path.resolve(PROJ_R18),
      });
      ensureProject({
        name: 'OtherBook',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_OTHER),
        path: path.resolve(PROJ_OTHER),
      });
      pidAllAges = getProject(path.resolve(PROJ_ALL_AGES))!.projectId;
      pidR18 = getProject(path.resolve(PROJ_R18))!.projectId;
      pidOther = getProject(path.resolve(PROJ_OTHER))!.projectId;

      globalOwner = await bindTestGlobalMaterialOwner(TEST_HOME);
    });

    afterAll(async () => {
      registerShowcaseSenderProjectResolver(null);
      await globalOwner?.close();
      globalOwner = undefined;
      closeDb();
      resetSqliteVecState();
      for (const dir of [PROJ_ALL_AGES, PROJ_R18, PROJ_OTHER, PROJ_SHOWCASE, PROJ_UNREGISTERED])
        revokePath(dir);
      rmBestEffort(TEST_HOME);
    });

    beforeEach(() => {
      scopePrefsState.includeLocalAdultRail = false;
      fetchOnlineMock.mockReset();
      watchedBySender.clear();
      watchedBySender.set(SENDER_ALL_AGES, PROJ_ALL_AGES);
      watchedBySender.set(SENDER_R18, PROJ_R18);
      watchedBySender.set(SENDER_OTHER, PROJ_OTHER);
      watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));

      const db = getDb();
      db.exec('DELETE FROM closure_craft_card');
      db.exec('DELETE FROM closure_craft_term');
      db.exec('DELETE FROM closure_craft_merge_review');
      db.exec('DELETE FROM closure_craft_distill');
      db.exec('DELETE FROM closure_craft_entry');
      db.exec('DELETE FROM closure_canon_entry');
      db.exec('DELETE FROM closure_decon_report');
      db.exec('DELETE FROM closure_decon_product');
      db.exec('DELETE FROM closure_decon_pass_state');
      db.exec('DELETE FROM closure_decon_job');
      db.exec('DELETE FROM closure_material');

      const globalRoot = getGlobalMaterialsRoot();
      mkdirSync(path.join(globalRoot, '.derived'), { recursive: true });
      for (const dir of [PROJ_ALL_AGES, PROJ_R18, PROJ_OTHER]) {
        rmBestEffort(path.join(dir, 'materials'));
        mkdirSync(path.join(dir, 'materials', '.derived'), { recursive: true });
      }

      writeFileSync(path.join(globalRoot, 'global-gen.txt'), '全局普通正文', 'utf-8');
      writeFileSync(
        path.join(globalRoot, '.derived', 'global-gen.md'),
        '先立悬念再给反转，节奏自然紧绷。',
        'utf-8',
      );
      writeFileSync(path.join(globalRoot, 'global-adult.txt'), '全局成人正文', 'utf-8');
      writeFileSync(
        path.join(globalRoot, '.derived', 'global-adult.md'),
        '亲密拉扯张力控制与感官呼吸节奏。',
        'utf-8',
      );

      writeFileSync(path.join(PROJ_ALL_AGES, 'materials', 'proj-a.txt'), '作品A私有正文', 'utf-8');
      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', '.derived', 'proj-a.md'),
        '作品A专有节奏结构段落。',
        'utf-8',
      );
      writeFileSync(path.join(PROJ_R18, 'materials', 'proj-r18.txt'), 'R18自有正文', 'utf-8');
      writeFileSync(
        path.join(PROJ_R18, 'materials', '.derived', 'proj-r18.md'),
        '禁忌关系递进与氛围渲染段落。',
        'utf-8',
      );
      writeFileSync(path.join(PROJ_OTHER, 'materials', 'proj-b.txt'), '作品B机密正文', 'utf-8');
      writeFileSync(
        path.join(PROJ_OTHER, 'materials', '.derived', 'proj-b.md'),
        '作品B私有桥段机密原文段落。',
        'utf-8',
      );

      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_GEN,
          scope: 'global',
          projectId: null,
          name: '全局普通材料',
          sourcePath: 'global-gen.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_ADULT,
          scope: 'global',
          projectId: null,
          name: '全局成人材料',
          sourcePath: 'global-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_ALLAGES_GEN,
          scope: 'project',
          projectId: pidAllAges,
          name: '作品A材料',
          sourcePath: 'materials/proj-a.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_R18_ADULT,
          scope: 'project',
          projectId: pidR18,
          name: 'R18自有成人材料',
          sourcePath: 'materials/proj-r18.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_OTHER_GEN,
          scope: 'project',
          projectId: pidOther,
          name: '作品B私有材料',
          sourcePath: 'materials/proj-b.txt',
          ratingScope: 'general',
        }),
      );
    });

    const releaseDeconOps: Array<() => void> = [];

    afterEach(() => {
      for (const release of releaseDeconOps.splice(0)) release();
      registerShowcaseSenderProjectResolver(null);
    });

    it('Macro P1-1A: card/term rating_scope write-chain (insert, append upgrade + entry sync, term merge no-downgrade, distill & p6Craft)', async () => {
      const db = getDb();
      const T_GEN = 'term-00001201';
      const T_ADULT = 'term-00001202';
      const T_MERGE_TARGET = 'term-00001203';

      insertCraftTerm(
        {
          termId: T_GEN,
          category: 'qingxu',
          name: '普通节奏词',
          status: 'active',
          mergedInto: null,
          note: null,
        },
        'general',
      );
      insertCraftTerm(
        {
          termId: T_ADULT,
          category: 'qingxu',
          name: '禁忌张力词',
          status: 'active',
          mergedInto: null,
          note: null,
        },
        'adult_only',
      );
      insertCraftTerm(
        {
          termId: T_MERGE_TARGET,
          category: 'qingxu',
          name: '目标归并词',
          status: 'active',
          mergedInto: null,
          note: null,
        },
        'general',
      );

      expect(getCraftTermRatingScope(T_GEN)).toBe('general');
      expect(getCraftTermRatingScope(T_ADULT)).toBe('adult_only');
      expect(
        queryApprovedCraftTerms({ allowAdult: false }).terms.some((t) => t.termId === T_ADULT),
      ).toBe(false);
      expect(
        queryApprovedCraftTerms({ allowAdult: true }).terms.some((t) => t.termId === T_ADULT),
      ).toBe(true);

      // 1. insertCraftCardRowSync / insertCraftCard persists adult_only to card + verified entry, blocked in all-ages searchCraft
      const adultCardId = 'card-0000000012a1';
      insertCraftCardRowSync(
        mkCard({
          cardId: adultCardId,
          termId: T_ADULT,
          title: '高张力成人招式',
          claim: {
            condensed: '成人专属张力铺垫技巧',
            points: [],
            scenarios: [],
            counterexamples: [],
          },
          status: 'verified',
          teachings: [mkTeaching({ teachingId: 'tea-0000000012a1', materialId: MAT_GLOBAL_ADULT })],
        }),
        { vector: null, modelId: null },
        'adult_only',
      );
      expect(getCraftCardRow(adultCardId)?.ratingScope).toBe('adult_only');
      const entryScope = db
        .prepare('SELECT rating_scope FROM closure_craft_entry WHERE craft_id=?')
        .get(cardCraftId(adultCardId)) as { rating_scope: string } | undefined;
      expect(entryScope?.rating_scope).toBe('adult_only');
      expect(
        (await searchCraft('成人专属张力铺垫技巧', { allowAdult: false })).some(
          (h) => h.craftId === cardCraftId(adultCardId),
        ),
      ).toBe(false);
      expect(
        (await searchCraft('成人专属张力铺垫技巧', { allowAdult: true })).some(
          (h) => h.craftId === cardCraftId(adultCardId),
        ),
      ).toBe(true);

      // 2. appendCraftTeaching with adult_only upgrades existing general card + entry (both idempotent and normal append)
      const genCardId = 'card-0000000012a2';
      await insertCraftCard(
        mkCard({
          cardId: genCardId,
          termId: T_GEN,
          title: '常规情绪卡',
          claim: { condensed: '常规情绪铺垫技巧', points: [], scenarios: [], counterexamples: [] },
          status: 'verified',
          teachings: [mkTeaching({ teachingId: 'tea-0000000012a2', materialId: MAT_GLOBAL_GEN })],
        }),
        {},
        'general',
      );
      expect(getCraftCardRow(genCardId)?.ratingScope).toBe('general');
      // Idempotent append with adult_only upgrades both card and live entry row
      const idemRes = appendCraftTeaching(
        genCardId,
        mkTeaching({ teachingId: 'tea-0000000012a2', materialId: MAT_GLOBAL_GEN }),
        'adult_only',
      );
      expect(idemRes.ok).toBe(true);
      expect(getCraftCardRow(genCardId)?.ratingScope).toBe('adult_only');
      const upgradedEntry = db
        .prepare('SELECT rating_scope FROM closure_craft_entry WHERE craft_id=?')
        .get(cardCraftId(genCardId)) as { rating_scope: string } | undefined;
      expect(upgradedEntry?.rating_scope).toBe('adult_only');
      expect(
        (await searchCraft('常规情绪铺垫技巧', { allowAdult: false })).some(
          (h) => h.craftId === cardCraftId(genCardId),
        ),
      ).toBe(false);

      // Normal append of adult_only teaching onto a fresh general verified card upgrades card to adult_only and deletes entry
      const genCard2Id = 'card-0000000012a3';
      await insertCraftCard(
        mkCard({
          cardId: genCard2Id,
          termId: T_GEN,
          title: '待升级普通卡',
          status: 'verified',
          teachings: [mkTeaching({ teachingId: 'tea-0000000012a3', materialId: MAT_GLOBAL_GEN })],
        }),
        {},
        'general',
      );
      const appendRes = appendCraftTeaching(
        genCard2Id,
        mkTeaching({
          teachingId: 'tea-0000000012a4',
          materialId: MAT_GLOBAL_ADULT,
          quote: '追加的成人来源讲法',
        }),
        'adult_only',
      );
      expect(appendRes.ok).toBe(true);
      expect(getCraftCardRow(genCard2Id)?.ratingScope).toBe('adult_only');

      // 3. mergeCraftTerm prevents downgrading adult_only source term when merged into general target term
      const mergeRes = mergeCraftTerm(T_ADULT, T_MERGE_TARGET);
      expect(mergeRes.ok).toBe(true);
      expect(getCraftTermRatingScope(T_MERGE_TARGET)).toBe('adult_only');

      // 4. craftDistillPipeline: distilling an adult_only material writes adult_only to card & proposed pending term,
      //    upgrades reused pending term, and NEVER upgrades existing active shared general term (P2)
      const T_PEND_REUSE = 'term-00001209';
      insertCraftTerm(
        {
          termId: T_PEND_REUSE,
          category: 'qingxu',
          name: '待审复用词',
          status: 'pending',
          mergedInto: null,
          note: null,
        },
        'general',
      );
      writeFileSync(
        path.join(getGlobalMaterialsRoot(), '.derived', 'global-adult.md'),
        '亲密拉扯张力控制与感官呼吸节奏。\n\n低声克制对话让情绪悬而未决。\n\n留白段落延缓情绪爆发。',
        'utf-8',
      );
      const distillOp = {
        assertCurrent() {},
        cancel: async () => undefined,
      } as unknown as NativePipelineOperation;
      let llmCall = 0;
      const distillRes = await distillMaterial(MAT_GLOBAL_ADULT, {
        operationForMaterial: () => distillOp,
        generateText: async () => {
          llmCall += 1;
          if (llmCall === 1) {
            return {
              text: JSON.stringify([
                {
                  condensed: '通过感官留白与节奏递进塑造亲密张力',
                  points: ['留白节奏'],
                  scenarios: ['情感升级'],
                  counterexamples: [],
                  quote: '亲密拉扯张力控制与感官呼吸节奏。',
                  paraRange: { start: 0, end: 1 },
                  tags: ['氛围'],
                },
                {
                  condensed: '复用既有已核准通用词目名而不污染全局词表',
                  points: ['共享技法'],
                  scenarios: ['通用'],
                  counterexamples: [],
                  quote: '低声克制对话让情绪悬而未决。',
                  paraRange: { start: 1, end: 2 },
                  tags: ['对话'],
                },
                {
                  condensed: '复用既有待审词目并升格为成人限域',
                  points: ['待审升格'],
                  scenarios: ['情感'],
                  counterexamples: [],
                  quote: '留白段落延缓情绪爆发。',
                  paraRange: { start: 2, end: 3 },
                  tags: ['留白'],
                },
              ]),
              finishReason: 'stop',
            };
          }
          if (llmCall === 2) {
            return {
              text: JSON.stringify({
                proposedTerm: { category: 'qingxu', name: '感官呼吸递进' },
                confidence: 0.85,
              }),
              finishReason: 'stop',
            };
          }
          if (llmCall === 3) {
            return {
              text: JSON.stringify({
                proposedTerm: { category: 'qingxu', name: '普通节奏词' },
                confidence: 0.8,
              }),
              finishReason: 'stop',
            };
          }
          return {
            text: JSON.stringify({
              proposedTerm: { category: 'qingxu', name: '待审复用词' },
              confidence: 0.8,
            }),
            finishReason: 'stop',
          };
        },
      });
      expect(distillRes.ok).toBe(true);
      const distilledCards = db
        .prepare(
          'SELECT card_id, rating_scope, term_id FROM closure_craft_card WHERE teachings_json LIKE ?',
        )
        .all(`%${MAT_GLOBAL_ADULT}%`) as Array<{
        card_id: string;
        rating_scope: string;
        term_id: string;
      }>;
      const newlyDistilled = distilledCards.filter(
        (c) => c.card_id !== adultCardId && c.card_id !== genCard2Id,
      );
      expect(newlyDistilled.length).toBe(3);
      for (const c of newlyDistilled) expect(c.rating_scope).toBe('adult_only');
      // New proposed term & reused pending term -> adult_only; active shared general term T_GEN stays general!
      expect(getCraftTermRatingScope(T_PEND_REUSE)).toBe('adult_only');
      expect(getCraftTermRatingScope(T_GEN)).toBe('general');

      // 4b. stageMediaCraftCandidatesForReview (P1-2): adult_only media material lands card with rating_scope='adult_only'
      const mediaRoot = getGlobalMaterialsRoot();
      const imgRel = '.derived/r12-adult-frame.png';
      const analysisRel = '.derived/r12-adult-analysis.json';
      const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
      const imgHash = sha('adult-frame-bytes');
      writeFileSync(path.join(mediaRoot, imgRel), 'adult-frame-bytes', 'utf-8');
      const snapshotRaw = JSON.stringify({
        revisionId: 'rev-1',
        observationId: 'obs-1',
        screenshots: [{ path: imgRel, sha256: imgHash.slice(7) }],
      });
      const originalHash = sha(snapshotRaw);
      const derivedHash = sha('adult visible web text');
      const analysisRaw = JSON.stringify({ claimId: 'c-r12', observation: '成人影像构图分析' });
      writeFileSync(path.join(mediaRoot, analysisRel), analysisRaw, 'utf-8');
      writeFileSync(path.join(mediaRoot, 'global-adult-media.txt'), snapshotRaw, 'utf-8');
      writeFileSync(
        path.join(mediaRoot, '.derived', 'global-adult-media.md'),
        'adult visible web text',
        'utf-8',
      );
      const matMediaAdultId = 'mat-000000001299';
      upsertMaterialRow({
        ...mkMaterial({
          materialId: matMediaAdultId,
          scope: 'global',
          projectId: null,
          name: '全局成人媒体材料',
          sourcePath: 'global-adult-media.txt',
          ratingScope: 'adult_only',
          contentHash: derivedHash,
        }),
        sourceByteHash: originalHash,
      });
      const stagedMedia = stageMediaCraftCandidatesForReview(matMediaAdultId, {
        assertCurrent() {},
        candidates: [
          {
            claim: {
              condensed: '成人影像运镜与情绪留白',
              points: ['慢推镜头'],
              scenarios: ['私密场景'],
              counterexamples: [],
            },
            tags: ['运镜'],
            observation: '慢推镜头制造情感张力',
            category: 'qingxu',
            termId: T_GEN,
            confidence: 0.85,
            mediaEvidence: {
              source: {
                kind: 'web_snapshot',
                sourceId: 'src-r12-adult',
                revisionId: 'rev-1',
                originalHash,
                derivedHash,
                recipe: { id: 'closure-browser-visible-text', version: '1' },
              },
              analysis: {
                artifactPath: analysisRel,
                artifactHash: sha(analysisRaw),
                revisionId: 'an-1',
                claimId: 'c-r12',
                kind: 'craft_candidate',
                recipe: { id: 'synthetic-analysis', version: '1' },
                actualModalities: ['screenshots'],
                limitations: [],
              },
              anchors: [
                {
                  kind: 'web_screenshot',
                  observationId: 'obs-1',
                  artifactPath: imgRel,
                  imageHash: imgHash,
                },
              ],
            },
          },
        ],
      });
      expect(stagedMedia.ok).toBe(true);
      if (stagedMedia.ok) {
        expect(stagedMedia.createdCardIds).toHaveLength(1);
        expect(getCraftCardRow(stagedMedia.createdCardIds[0]!)?.ratingScope).toBe('adult_only');
      }

      // 5. decon/p6Craft: landing craft card from adult_only material writes adult_only to card & proposed term
      const p6JobId = 'decon-0000000012a6';
      const p6Derived = '禁忌关系递进与氛围渲染段落。';
      const p6DerivedHash = sha256DeconContent(p6Derived);
      upsertDeconJob({
        jobId: p6JobId,
        materialRef: `project:${pidR18}:${MAT_R18_ADULT}`,
        tier: 'fine',
        dimensions: ['qingxu'],
        status: 'running',
        budget: { totalTokens: 50000, perPass: {} },
        cost: { totalTokens: 0, calls: 0, byPass: {}, estimated: true },
        materialContentHash: CONTENT_HASH,
        derivedHash: p6DerivedHash,
        error: null,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      });
      expect(
        upsertDeconProduct({
          jobId: p6JobId,
          pass: 'p4:qingxu',
          unit: 'ch:0',
          payload: {
            findings: [
              {
                insight: '以克制互动拉长禁忌氛围张力',
                elaboration: '克制互动延迟释放张力',
                evidence: [
                  {
                    quote: '禁忌关系递进与氛围渲染段落。',
                    paraRange: { start: 0, end: 1 },
                  },
                ],
                craftHint: {
                  category: 'qingxu',
                  termHint: '禁忌氛围递进',
                },
              },
            ],
            synthesis: '',
          },
          updatedAt: NOW_ISO,
        }),
      ).toBe(true);
      releaseDeconOps.push(
        registerDeconNativeOperation(p6JobId, {
          assertCurrent: () => {},
        } as unknown as NativePipelineOperation),
      );
      const p6Res = await runDeconP6(p6JobId, {
        readDerivedText: () => p6Derived,
        generateText: async () => ({
          text: JSON.stringify({
            condensed: '用克制互动拉长禁忌关系的情感张力',
            points: ['克制交互'],
            scenarios: ['禁忌拉扯'],
            counterexamples: [],
            tags: ['张力'],
            confidence: 0.88,
            proposedTerm: {
              category: 'qingxu',
              name: '禁忌氛围递进',
            },
          }),
          finishReason: 'stop',
          usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
        }),
      });
      expect(p6Res.status).toBe('done');
      const p6Cards = db
        .prepare(
          'SELECT card_id, rating_scope, term_id FROM closure_craft_card WHERE teachings_json LIKE ?',
        )
        .all(`%${MAT_R18_ADULT}%`) as Array<{
        card_id: string;
        rating_scope: string;
        term_id: string;
      }>;
      expect(p6Cards.length).toBe(1);
      expect(p6Cards[0]?.rating_scope).toBe('adult_only');
      expect(getCraftTermRatingScope(p6Cards[0]!.term_id)).toBe('adult_only');
    });

    it('Macro P1-1B: channelRegistry 6 write channels = deny-showcase-write & 10 craft:* IPC channels enforce dual-track, cross-project, and 00000 sandbox guards', async () => {
      for (const channel of [
        'craft:card-patch',
        'craft:card-delete',
        'craft:card-review',
        'craft:merge-review-resolve',
        'craft:term-approve',
        'craft:term-merge',
      ] as const) {
        expect(getIpcChannelPolicy(channel)).toMatchObject({
          channel,
          risk: 'write',
          sandboxPolicy: 'deny-showcase-write',
          mainFrameOnly: true,
        });
      }

      const T_GEN = 'term-00001201';
      const T_ADULT_PEND = 'term-00001202';
      const T_OTHER_PEND = 'term-00001203';
      const T_GEN_PEND = 'term-00001204';
      insertCraftTerm(
        {
          termId: T_GEN,
          category: 'qingxu',
          name: '通用词目',
          status: 'active',
          mergedInto: null,
          note: null,
        },
        'general',
      );
      insertCraftTerm(
        {
          termId: T_ADULT_PEND,
          category: 'qingxu',
          name: '成人待审词目',
          status: 'pending',
          mergedInto: null,
          note: null,
        },
        'adult_only',
      );
      insertCraftTerm(
        {
          termId: T_OTHER_PEND,
          category: 'qingxu',
          name: '他书私有词目',
          status: 'pending',
          mergedInto: null,
          note: null,
        },
        'general',
      );
      insertCraftTerm(
        {
          termId: T_GEN_PEND,
          category: 'qingxu',
          name: '通用待审词目',
          status: 'pending',
          mergedInto: null,
          note: null,
        },
        'general',
      );

      const CARD_GLOBAL_GEN = 'card-0000000012b1';
      const CARD_GLOBAL_ADULT = 'card-0000000012b2';
      const CARD_OTHER_PRIV = 'card-0000000012b3';
      const CARD_R18_ADULT = 'card-0000000012b4';

      await insertCraftCard(
        mkCard({
          cardId: CARD_GLOBAL_GEN,
          termId: T_GEN,
          title: '全局通用卡',
          teachings: [mkTeaching({ teachingId: 'tea-0000000012b1', materialId: MAT_GLOBAL_GEN })],
        }),
        {},
        'general',
      );
      await insertCraftCard(
        mkCard({
          cardId: CARD_GLOBAL_ADULT,
          termId: T_ADULT_PEND,
          title: '全局成人卡',
          teachings: [mkTeaching({ teachingId: 'tea-0000000012b2', materialId: MAT_GLOBAL_ADULT })],
        }),
        {},
        'adult_only',
      );
      await insertCraftCard(
        mkCard({
          cardId: CARD_OTHER_PRIV,
          termId: T_OTHER_PEND,
          title: '作品B私有卡',
          teachings: [
            mkTeaching({
              teachingId: 'tea-0000000012b3',
              materialId: MAT_OTHER_GEN,
              quote: '作品B私有桥段机密原文段落。',
            }),
          ],
        }),
        {},
        'general',
      );
      await insertCraftCard(
        mkCard({
          cardId: CARD_R18_ADULT,
          termId: T_GEN,
          title: 'R18自有卡',
          teachings: [mkTeaching({ teachingId: 'tea-0000000012b4', materialId: MAT_R18_ADULT })],
        }),
        {},
        'adult_only',
      );

      const MREV_GEN = 'mrev-0000000012b1';
      const MREV_ADULT = 'mrev-0000000012b2';
      const MREV_OTHER = 'mrev-0000000012b3';
      insertCraftMergeReview(mkReview(MREV_GEN, CARD_GLOBAL_GEN, MAT_GLOBAL_GEN, '通用并排引文'));
      insertCraftMergeReview(
        mkReview(MREV_ADULT, CARD_GLOBAL_GEN, MAT_GLOBAL_ADULT, '成人并排引文'),
      );
      insertCraftMergeReview(
        mkReview(MREV_OTHER, CARD_GLOBAL_GEN, MAT_OTHER_GEN, '作品B机密并排引文'),
      );

      const handlers = createCraftIpcHandlers();
      const evAllAges = makeSenderEvent(SENDER_ALL_AGES);
      const evR18 = makeSenderEvent(SENDER_R18);
      const evShowcase = makeSenderEvent(SENDER_SHOWCASE);

      // 4 read channels under all-ages & 00000: ONLY global general visible; zero adult & zero Project B leak
      for (const ev of [evAllAges, evShowcase]) {
        expect((await handlers.cardList({}, ev)).map((c) => c.cardId)).toEqual([CARD_GLOBAL_GEN]);
        expect(await handlers.cardGet({ cardId: CARD_GLOBAL_GEN }, ev)).not.toBeNull();
        expect(await handlers.cardGet({ cardId: CARD_GLOBAL_ADULT }, ev)).toBeNull();
        expect(await handlers.cardGet({ cardId: CARD_OTHER_PRIV }, ev)).toBeNull();
        expect(await handlers.cardGet({ cardId: CARD_R18_ADULT }, ev)).toBeNull();
        expect((await handlers.mergeReviewList({}, ev)).map((r) => r.reviewId)).toEqual([MREV_GEN]);
        const terms = await handlers.termList({}, ev);
        expect(terms.some((t) => t.termId === T_GEN)).toBe(true);
        expect(terms.some((t) => t.termId === T_ADULT_PEND)).toBe(false);
        expect(terms.some((t) => t.termId === T_OTHER_PEND)).toBe(false);
      }

      // R18 project sees global general + global adult + own R18 adult, NEVER Project B private
      const r18List = (await handlers.cardList({}, evR18)).map((c) => c.cardId);
      expect(r18List).toContain(CARD_GLOBAL_GEN);
      expect(r18List).toContain(CARD_GLOBAL_ADULT);
      expect(r18List).toContain(CARD_R18_ADULT);
      expect(r18List).not.toContain(CARD_OTHER_PRIV);
      expect((await handlers.mergeReviewList({}, evR18)).map((r) => r.reviewId).sort()).toEqual([
        MREV_GEN,
        MREV_ADULT,
      ]);

      // 6 write channels under 00000 showcase sandbox: ALL throw showcase-sandbox-readonly
      await expect(
        handlers.cardPatch({ cardId: CARD_GLOBAL_GEN, patch: { title: '篡改' } }, evShowcase),
      ).rejects.toThrow('showcase-sandbox-readonly');
      await expect(handlers.cardDelete({ cardId: CARD_GLOBAL_GEN }, evShowcase)).rejects.toThrow(
        'showcase-sandbox-readonly',
      );
      await expect(
        handlers.cardReview({ cardId: CARD_GLOBAL_GEN, action: 'verify' }, evShowcase),
      ).rejects.toThrow('showcase-sandbox-readonly');
      await expect(
        handlers.mergeReviewResolve({ reviewId: MREV_GEN, action: 'dismiss' }, evShowcase),
      ).rejects.toThrow('showcase-sandbox-readonly');
      await expect(handlers.termApprove({ termId: T_GEN_PEND }, evShowcase)).rejects.toThrow(
        'showcase-sandbox-readonly',
      );
      await expect(
        handlers.termMerge({ termId: T_GEN_PEND, mergeIntoTermId: T_GEN }, evShowcase),
      ).rejects.toThrow('showcase-sandbox-readonly');

      // 6 write channels under all-ages: deny adult_only & Project B private cards/reviews/terms
      expect(
        await handlers.cardPatch(
          { cardId: CARD_GLOBAL_ADULT, patch: { title: '越权改' } },
          evAllAges,
        ),
      ).toMatchObject({ ok: false, error: 'not-found' });
      expect(
        await handlers.cardPatch(
          { cardId: CARD_OTHER_PRIV, patch: { title: '越权改' } },
          evAllAges,
        ),
      ).toMatchObject({ ok: false, error: 'not-found' });
      expect(await handlers.cardDelete({ cardId: CARD_GLOBAL_ADULT }, evAllAges)).toMatchObject({
        ok: false,
        error: 'not-found',
      });
      expect(await handlers.cardDelete({ cardId: CARD_OTHER_PRIV }, evAllAges)).toMatchObject({
        ok: false,
        error: 'not-found',
      });
      expect(
        await handlers.cardReview({ cardId: CARD_GLOBAL_ADULT, action: 'verify' }, evAllAges),
      ).toMatchObject({ ok: false, error: 'not-found' });
      expect(
        await handlers.cardReview({ cardId: CARD_OTHER_PRIV, action: 'verify' }, evAllAges),
      ).toMatchObject({ ok: false, error: 'not-found' });
      expect(
        await handlers.mergeReviewResolve(
          { reviewId: MREV_ADULT, action: 'independent' },
          evAllAges,
        ),
      ).toMatchObject({ ok: false, error: 'not-found' });
      expect(
        await handlers.mergeReviewResolve({ reviewId: MREV_OTHER, action: 'dismiss' }, evAllAges),
      ).toMatchObject({ ok: false, error: 'not-found' });
      expect(await handlers.termApprove({ termId: T_ADULT_PEND }, evAllAges)).toMatchObject({
        ok: false,
        error: 'not-found',
      });
      expect(await handlers.termApprove({ termId: T_OTHER_PEND }, evAllAges)).toMatchObject({
        ok: false,
        error: 'not-found',
      });
      expect(
        await handlers.termMerge({ termId: T_ADULT_PEND, mergeIntoTermId: T_GEN }, evAllAges),
      ).toMatchObject({ ok: false, error: 'not-found' });
      expect(
        await handlers.termMerge({ termId: T_OTHER_PEND, mergeIntoTermId: T_GEN }, evAllAges),
      ).toMatchObject({ ok: false, error: 'not-found' });
      // Verify none were mutated
      expect(getCraftCard(CARD_GLOBAL_ADULT)?.title).toBe('全局成人卡');
      expect(getCraftCard(CARD_OTHER_PRIV)?.title).toBe('作品B私有卡');

      // R18 session resolving adult merge review as independent persists rating_scope='adult_only'
      const resolvedAdult = await handlers.mergeReviewResolve(
        { reviewId: MREV_ADULT, action: 'independent' },
        evR18,
      );
      expect(resolvedAdult.ok).toBe(true);
      if (resolvedAdult.ok && resolvedAdult.createdCardId) {
        expect(getCraftCardRow(resolvedAdult.createdCardId)?.ratingScope).toBe('adult_only');
      }
      // R18 session still cannot mutate Project B private card
      expect(await handlers.cardDelete({ cardId: CARD_OTHER_PRIV }, evR18)).toMatchObject({
        ok: false,
        error: 'not-found',
      });

      // P1-3 positive: all-ages session CAN merge general pending term into shared general active term T_GEN (even when T_GEN also has an R18 card)
      const mergeGenRes = await handlers.termMerge(
        { termId: T_GEN_PEND, mergeIntoTermId: T_GEN },
        evAllAges,
      );
      expect(mergeGenRes.ok).toBe(true);
      expect(getCraftTermRatingScope(T_GEN)).toBe('general');
    });

    it('Macro P1-2: decon_canon_read enforces cross-project isolation (omitted projectId, spoofed foreign projectId, showcase/unregistered dir, and global-only scope)', async () => {
      const jobGlobal = 'decon-0000000012c1';
      const jobProjA = 'decon-0000000012c2';
      const jobProjB = 'decon-0000000012c3';

      for (const [jobId, materialRef, canonName, reportText] of [
        [jobGlobal, `global:${MAT_GLOBAL_GEN}`, '全局公开宇宙法则', '全局公开拆书报告'],
        [
          jobProjA,
          `project:${pidAllAges}:${MAT_ALLAGES_GEN}`,
          '作品A专属世界观',
          '作品A专属拆书报告',
        ],
        [
          jobProjB,
          `project:${pidOther}:${MAT_OTHER_GEN}`,
          '作品B机密私有设定',
          '作品B机密拆书报告',
        ],
      ] as const) {
        upsertDeconJob({
          jobId,
          materialRef,
          tier: 'fine',
          dimensions: ['world'],
          status: 'done',
          budget: { totalTokens: 10000, perPass: {} },
          cost: { totalTokens: 10, calls: 1, byPass: {}, estimated: true },
          materialContentHash: CONTENT_HASH,
          derivedHash: 'd-hash',
          error: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        });
        replaceDeconCanonEntries(jobId, 'world', [
          {
            jobId,
            domain: 'world',
            name: canonName,
            payload: { evidence: 'exact', description: canonName },
            anchors: [{ chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
            provenance: {
              source: 'decon',
              materialId: materialRef.split(':').at(-1)!,
              bookTitle: canonName,
            },
          },
        ]);
        upsertDeconReport({
          jobId,
          kind: 'book_reading',
          unit: 'all',
          contentMd: reportText,
          anchors: [],
          dimension: null,
          updatedAt: NOW_ISO,
        });
      }

      // 1. Project A omitting projectId -> sees ONLY Global + Project A, NEVER Project B
      const projAOmitted = await deconCanonReadHandler({
        params: {},
        projectDir: PROJ_ALL_AGES,
        sessionId: 's-r12',
        abort: new AbortController().signal,
      });
      expect(projAOmitted.metadata).toMatchObject({ ok: true });
      expect(projAOmitted.output).toContain('全局公开宇宙法则');
      expect(projAOmitted.output).toContain('作品A专属世界观');
      expect(projAOmitted.output).toContain('全局公开拆书报告');
      expect(projAOmitted.output).toContain('作品A专属拆书报告');
      expect(projAOmitted.output).not.toContain('作品B机密私有设定');
      expect(projAOmitted.output).not.toContain('作品B机密拆书报告');

      // 2. Project A spoofing foreign projectId=pidOther -> Fail-Closed denied
      const projASpoof = await deconCanonReadHandler({
        params: { projectId: pidOther },
        projectDir: PROJ_ALL_AGES,
        sessionId: 's-r12',
        abort: new AbortController().signal,
      });
      expect(projASpoof.metadata).toMatchObject({
        ok: false,
        reason: 'cross-project-denied',
        totalCanonMatched: 0,
        totalReportMatched: 0,
      });
      expect(projASpoof.output).not.toContain('作品B机密私有设定');

      // 3. Unregistered / 00000 showcase dir omitting projectId -> ONLY global, zero private projects
      for (const dir of [PROJ_UNREGISTERED, PROJ_SHOWCASE]) {
        const res = await deconCanonReadHandler({
          params: {},
          projectDir: dir,
          sessionId: 's-r12',
          abort: new AbortController().signal,
        });
        expect(res.metadata).toMatchObject({ ok: true });
        expect(res.output).toContain('全局公开宇宙法则');
        expect(res.output).toContain('全局公开拆书报告');
        expect(res.output).not.toContain('作品A专属世界观');
        expect(res.output).not.toContain('作品B机密私有设定');

        const spoof = await deconCanonReadHandler({
          params: { projectId: pidAllAges },
          projectDir: dir,
          sessionId: 's-r12',
          abort: new AbortController().signal,
        });
        expect(spoof.metadata).toMatchObject({ ok: false, reason: 'cross-project-denied' });
      }

      // 4. Direct DB query with scope: 'global' returns strictly global; unscoped {} never dumps private projects
      expect(
        queryDeconCanonEntries({ scope: 'global', allowedProjectId: pidAllAges }).entries.map(
          (e) => e.name,
        ),
      ).toEqual(['全局公开宇宙法则']);
      expect(
        queryDeconReportSummaries({ scope: 'global', allowedProjectId: pidAllAges }).reports.map(
          (r) => r.jobId,
        ),
      ).toEqual([jobGlobal]);
      expect(queryDeconCanonEntries({}).entries.map((e) => e.name)).toEqual(['全局公开宇宙法则']);
      expect(queryDeconReportSummaries({}).reports.map((r) => r.jobId)).toEqual([jobGlobal]);

      // 5. Deep Inquiry search_craft(mode='canon'|'all') passes allowedProjectId (hits both reports and closure_canon_entry; NEVER Project B)
      const diCanonA = await executeDeepInquiryReadonlyRetrievalTool({
        projectPath: PROJ_ALL_AGES,
        toolId: 'search_craft',
        params: { mode: 'canon', limit: 20 },
      });
      expect(diCanonA.ok).toBe(true);
      expect(diCanonA.output).toContain('全局公开拆书报告');
      expect(diCanonA.output).toContain('作品A专属拆书报告');
      expect(diCanonA.output).toContain('[canon:world] 全局公开宇宙法则');
      expect(diCanonA.output).toContain('[canon:world] 作品A专属世界观');
      expect(diCanonA.output).not.toContain('作品B机密拆书报告');
      expect(diCanonA.output).not.toContain('作品B机密私有设定');

      const diAllA = await executeDeepInquiryReadonlyRetrievalTool({
        projectPath: PROJ_ALL_AGES,
        toolId: 'search_craft',
        params: { mode: 'all', limit: 20 },
      });
      expect(diAllA.ok).toBe(true);
      expect(diAllA.output).toContain('[canon:world] 全局公开宇宙法则');
      expect(diAllA.output).toContain('[canon:world] 作品A专属世界观');
      expect(diAllA.output).not.toContain('作品B机密私有设定');

      // 6. Dual-track isolation: adult_only closure_canon_entry must NEVER leak into all-ages search_craft
      const jobGlobalAdult = 'decon-0000000012c4';
      upsertDeconJob({
        jobId: jobGlobalAdult,
        materialRef: `global:${MAT_GLOBAL_GEN}`,
        tier: 'fine',
        dimensions: ['world'],
        status: 'done',
        budget: { totalTokens: 10000, perPass: {} },
        cost: { totalTokens: 10, calls: 1, byPass: {}, estimated: true },
        materialContentHash: CONTENT_HASH,
        derivedHash: 'd-hash-adult',
        error: null,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      });
      replaceDeconCanonEntries(jobGlobalAdult, 'world', [
        {
          jobId: jobGlobalAdult,
          domain: 'world',
          name: '成人轨机密设定词条',
          payload: {
            evidence: 'exact',
            ratingScope: 'adult_only',
            description: '成人轨内容不应出现在全龄检索',
          },
          anchors: [{ chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
          provenance: {
            source: 'decon',
            materialId: MAT_GLOBAL_GEN,
            bookTitle: '成人轨样书',
            ratingScope: 'adult_only',
          },
        },
      ]);
      const diAllAgesNoAdult = await executeDeepInquiryReadonlyRetrievalTool({
        projectPath: PROJ_ALL_AGES,
        toolId: 'search_craft',
        params: { mode: 'canon', limit: 30 },
      });
      expect(diAllAgesNoAdult.ok).toBe(true);
      expect(diAllAgesNoAdult.output).not.toContain('成人轨机密设定词条');
      expect(diAllAgesNoAdult.output).not.toContain('成人轨内容不应出现在全龄检索');
    });

    it('Macro P1-3: materials:import-online blocks cross-project write, unauthorized adult_only rail, and 00000 sandbox before fetch', async () => {
      const url = 'https://example.test/r12-online-article';
      fetchOnlineMock.mockResolvedValue({
        ok: true,
        title: '在线参考文',
        content: '# 第1章 在线参考\n\n这是一段用于验证在线材料导入权限边界的正文内容。'.repeat(10),
        finalUrl: url,
        author: '在线作者',
        originDate: '2026-11-26',
        truncated: false,
        originalChars: 300,
        retainedChars: 300,
      });

      const allAgesMat = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_ALL_AGES),
        notify: () => {},
      });
      const r18Mat = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_R18),
        notify: () => {},
      });
      const showcaseMat = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_SHOWCASE),
        notify: () => {},
      });

      // 1. Cross-project write (Project A window targeting Project B projectId) -> denied, zero fetch, zero disk write
      const crossRes = await allAgesMat.importOnlineMaterial({
        url,
        scope: 'project',
        projectId: pidOther,
        category: 'other',
      });
      expect(crossRes).toMatchObject({
        ok: false,
        error: 'ingest-failed',
        message: 'material-import-project-mismatch',
      });
      expect(fetchOnlineMock).not.toHaveBeenCalled();
      expect(existsSync(path.join(PROJ_OTHER, 'materials', 'online'))).toBe(false);

      // 2. All-ages window requesting ratingScope: 'adult_only' (project & global) -> denied, zero fetch
      const adultDeniedProj = await allAgesMat.importOnlineMaterial({
        url,
        scope: 'project',
        projectId: pidAllAges,
        category: 'other',
        ratingScope: 'adult_only',
      });
      expect(adultDeniedProj).toMatchObject({
        ok: false,
        error: 'ingest-failed',
        message: 'adult-rail-restricted',
      });
      const adultDeniedGlobal = await allAgesMat.importOnlineMaterial({
        url,
        scope: 'global',
        category: 'other',
        ratingScope: 'adult_only',
      });
      expect(adultDeniedGlobal).toMatchObject({
        ok: false,
        error: 'ingest-failed',
        message: 'adult-rail-restricted',
      });
      expect(fetchOnlineMock).not.toHaveBeenCalled();

      // 3. 00000 showcase sandbox -> throws showcase-sandbox-readonly, zero fetch
      await expect(
        showcaseMat.importOnlineMaterial({ url, scope: 'global', category: 'other' }),
      ).rejects.toThrow('showcase-sandbox-readonly');
      expect(fetchOnlineMock).not.toHaveBeenCalled();

      // 4. Positive: Project A imports general into own projectId -> succeeds
      const okProjA = await allAgesMat.importOnlineMaterial({
        url,
        scope: 'project',
        projectId: pidAllAges,
        category: 'other',
      });
      expect(okProjA.ok).toBe(true);
      expect(fetchOnlineMock).toHaveBeenCalledTimes(1);

      // 5. Positive: R18 project imports adult_only into own projectId -> succeeds and persists rating_scope='adult_only'
      const okR18 = await r18Mat.importOnlineMaterial({
        url: 'https://example.test/r12-adult-article',
        scope: 'project',
        projectId: pidR18,
        category: 'other',
        ratingScope: 'adult_only',
      });
      expect(okR18.ok).toBe(true);
      if (okR18.ok) {
        expect(getMaterialRow(okR18.materialId)?.ratingScope).toBe('adult_only');
      }

      // 6. P1-1: Global adult_only import (online + buffers) atomically marks closure_material & closure_craft_entry adult_only
      //    and searchCraft(..., { allowAdult: false }) leaks ZERO chunks (plus closureCraftRetrieval defense-in-depth)!
      const uniqueOnlineToken = 'R12GlobalAdultOnlineSecretToken991';
      fetchOnlineMock.mockResolvedValueOnce({
        ok: true,
        title: '全局成人在线资料',
        content: `# 第1章 成人参考\n\n${uniqueOnlineToken}，这是普通词面的成人参考正文。`.repeat(8),
        finalUrl: 'https://example.test/r12-global-adult-online',
        author: '作者',
        originDate: '2026-11-26',
        truncated: false,
        originalChars: 300,
        retainedChars: 300,
      });
      const globalAdultOnline = await r18Mat.importOnlineMaterial({
        url: 'https://example.test/r12-global-adult-online',
        scope: 'global',
        category: 'other',
        ratingScope: 'adult_only',
      });
      expect(globalAdultOnline.ok).toBe(true);
      if (globalAdultOnline.ok) {
        const db = getDb();
        expect(getMaterialRow(globalAdultOnline.materialId)?.ratingScope).toBe('adult_only');
        const chunkRows = db
          .prepare(
            'SELECT chunk_id, rating_scope FROM closure_global_material_chunk WHERE material_id = ?',
          )
          .all(globalAdultOnline.materialId) as Array<{
          chunk_id: string;
          rating_scope: string;
        }>;
        expect(chunkRows.length).toBeGreaterThan(0);
        expect(chunkRows.every((r) => r.rating_scope === 'adult_only')).toBe(true);
        expect(await searchCraft(uniqueOnlineToken, { allowAdult: false })).toEqual([]);
        expect(await searchCraft(uniqueOnlineToken, { allowAdult: true })).toEqual([]);
        expect(
          searchGlobalMaterialsForRecall({ query: uniqueOnlineToken, allowAdult: false }),
        ).toEqual([]);
        expect(
          searchGlobalMaterialsForRecall({ query: uniqueOnlineToken, allowAdult: true }).map(
            (h) => h.materialId,
          ),
        ).toContain(globalAdultOnline.materialId);
        // Defense-in-depth: even if chunk rating_scope drifts to 'general', recall still blocks via closure_material.rating_scope='adult_only'.
        db.prepare(
          "UPDATE closure_global_material_chunk SET rating_scope='general' WHERE material_id = ?",
        ).run(globalAdultOnline.materialId);
        expect(
          searchGlobalMaterialsForRecall({ query: uniqueOnlineToken, allowAdult: false }),
        ).toEqual([]);
      }

      const uniqueBufToken = 'R12GlobalAdultBufferSecretToken992';
      const globalAdultBuf = await r18Mat.importMaterials({
        scope: 'global',
        ratingScope: 'adult_only',
        buffers: [
          {
            name: 'r12-global-adult-buf.txt',
            bytes: new TextEncoder().encode(
              `第1章 缓冲成人\n\n${uniqueBufToken}，普通词面的成人参考正文。`.repeat(8),
            ),
          },
        ],
      });
      expect(globalAdultBuf.ok).toBe(true);
      if (globalAdultBuf.ok && globalAdultBuf.imported[0]?.materialId) {
        expect(getMaterialRow(globalAdultBuf.imported[0].materialId)?.ratingScope).toBe(
          'adult_only',
        );
        expect(await searchCraft(uniqueBufToken, { allowAdult: false })).toEqual([]);
        expect(await searchCraft(uniqueBufToken, { allowAdult: true })).toEqual([]);
        expect(
          searchGlobalMaterialsForRecall({ query: uniqueBufToken, allowAdult: false }),
        ).toEqual([]);
        expect(
          searchGlobalMaterialsForRecall({ query: uniqueBufToken, allowAdult: true }).map(
            (h) => h.materialId,
          ),
        ).toContain(globalAdultBuf.imported[0].materialId);
      }
    });
  },
);
