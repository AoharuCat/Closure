import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CraftDistillLedger, Material } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  const fs = require('node:fs');
  const p = require('node:path');
  const o = require('node:os');
  return fs.realpathSync.native(fs.mkdtempSync(p.join(o.tmpdir(), 'closure-round11-mat-craft-')));
});
const scopePrefsState = vi.hoisted(() => ({ includeLocalAdultRail: false }));
const watchedBySender = vi.hoisted(() => new Map<number, string>());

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

import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  getGlobalMaterialsRoot,
  getMaterialRow,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import { upsertCraftDistillLedger } from '../main/db/closureCraftDistillRepository';
import {
  allowPath,
  clearTransientFileGrants,
  issueTransientFileGrant,
  revokePath,
} from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import { createCraftIpcHandlers } from '../main/ipc/craftIpc';
import { __clearCraftDistillInflightForTest } from '../main/ipc/toolHandlers/craftDistillPipeline';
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
const SOURCES_DIR = path.join(TEST_HOME, 'external-sources');

const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const DERIVED_HASH = `sha256:${'b'.repeat(64)}`;
const NOW_ISO = '2026-11-26T00:00:00.000Z';

const MAT_GLOBAL_GEN = 'mat-000000001101';
const MAT_GLOBAL_ADULT = 'mat-000000001102';
const MAT_ALLAGES_GEN = 'mat-000000001103';
const MAT_ALLAGES_ADULT = 'mat-000000001104';
const MAT_R18_ADULT = 'mat-000000001105';
const MAT_OTHER_GEN = 'mat-000000001106';

const SENDER_ALL_AGES = 11001;
const SENDER_R18 = 11002;
const SENDER_GLOBAL = 11003;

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
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 1200,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: [
      {
        index: 0,
        title: '第1章',
        charStart: 0,
        charEnd: 1200,
        paraStart: 0,
        paraEnd: 4,
        confidence: 'high',
        method: 'regex',
      },
    ],
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
}

function mkLedger(materialId: string): CraftDistillLedger {
  return {
    materialId,
    contentHash: CONTENT_HASH,
    derivedHash: DERIVED_HASH,
    status: 'done',
    stats: {
      claims: 2,
      anchored: 2,
      droppedNoAnchor: 0,
      droppedMalformed: 0,
      droppedNoCategory: 0,
      mergedAuto: 0,
      mergeReviews: 0,
      newCards: 2,
      disputes: 0,
    },
    phase: null,
    error: null,
    distilledAt: NOW_ISO,
  };
}

describe.skipIf(!sqliteUsable)(
  'Round 11: Macro P1-1 (materials:import grant/sensitive/buffers) & Macro P1-3 (material 4 mutations + craft 2 distill channels)',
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

      allowPath(PROJ_ALL_AGES);
      allowPath(PROJ_R18);
      allowPath(PROJ_OTHER);

      ensureProject({
        name: 'AllAges',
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
        name: 'OtherR18',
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
      clearTransientFileGrants();
      __clearCraftDistillInflightForTest();
      await globalOwner?.close();
      globalOwner = undefined;
      closeDb();
      resetSqliteVecState();
      revokePath(PROJ_ALL_AGES);
      revokePath(PROJ_R18);
      revokePath(PROJ_OTHER);
      rmBestEffort(TEST_HOME);
    });

    beforeEach(() => {
      scopePrefsState.includeLocalAdultRail = false;
      clearTransientFileGrants();
      __clearCraftDistillInflightForTest();
      watchedBySender.clear();
      watchedBySender.set(SENDER_ALL_AGES, PROJ_ALL_AGES);
      watchedBySender.set(SENDER_R18, PROJ_R18);
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));

      const db = getDb();
      db.exec('DELETE FROM closure_craft_distill');
      db.exec('DELETE FROM closure_material');
      db.exec("DELETE FROM closure_entry WHERE source_kind='material'");
      db.exec("DELETE FROM closure_craft_entry WHERE source_kind='material_chunk'");

      rmBestEffort(SOURCES_DIR);
      mkdirSync(SOURCES_DIR, { recursive: true });
      const globalRoot = getGlobalMaterialsRoot();
      mkdirSync(path.join(globalRoot, '.derived'), { recursive: true });
      rmBestEffort(path.join(globalRoot, 'ch01.md'));
      rmBestEffort(path.join(PROJ_ALL_AGES, 'materials'));
      rmBestEffort(path.join(PROJ_R18, 'materials'));
      rmBestEffort(path.join(PROJ_OTHER, 'materials'));
      mkdirSync(path.join(PROJ_ALL_AGES, 'materials', '.derived'), { recursive: true });
      mkdirSync(path.join(PROJ_R18, 'materials', '.derived'), { recursive: true });
      mkdirSync(path.join(PROJ_OTHER, 'materials', '.derived'), { recursive: true });

      writeFileSync(
        path.join(globalRoot, 'global-general.txt'),
        '第1章 全局全龄\n\n全局全龄参考正文。'.repeat(20),
        'utf-8',
      );
      writeFileSync(
        path.join(globalRoot, '.derived', 'global-general.md'),
        '# 全局全龄\n\n正文。',
        'utf-8',
      );
      writeFileSync(
        path.join(globalRoot, 'global-adult.txt'),
        '第1章 全局成人\n\n全局成人资料正文。'.repeat(20),
        'utf-8',
      );
      writeFileSync(
        path.join(globalRoot, '.derived', 'global-adult.md'),
        '# 全局成人\n\n成人正文。',
        'utf-8',
      );

      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', 'safe.txt'),
        '第1章 全龄普通\n\n全龄项目普通参考材料。'.repeat(20),
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', '.derived', 'safe.md'),
        '# 全龄普通\n\n安全内容。',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', 'leaked-adult.txt'),
        '第1章 遗留成人\n\n全龄目录遗留成人文本。'.repeat(20),
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', '.derived', 'leaked-adult.md'),
        '# 遗留成人\n\n隐藏内容。',
        'utf-8',
      );

      writeFileSync(
        path.join(PROJ_R18, 'materials', 'r18-own.txt'),
        '第1章 R18自有\n\nR18 项目自有成人材料。'.repeat(20),
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_R18, 'materials', '.derived', 'r18-own.md'),
        '# R18自有\n\n自有正文。',
        'utf-8',
      );

      writeFileSync(
        path.join(PROJ_OTHER, 'materials', 'other-secret.txt'),
        '第1章 他书私有\n\n其他项目私有材料正文。'.repeat(20),
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_OTHER, 'materials', '.derived', 'other-secret.md'),
        '# 他书私有\n\n他书正文。',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_OTHER, 'chapters', 'ch01.md'),
        '# 第一章\n\n他书 R18 章节机密正文。'.repeat(15),
        'utf-8',
      );

      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_GEN,
          scope: 'global',
          projectId: null,
          name: '全局全龄参考',
          sourcePath: 'global-general.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_ADULT,
          scope: 'global',
          projectId: null,
          name: '全局成人参考',
          sourcePath: 'global-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_ALLAGES_GEN,
          scope: 'project',
          projectId: pidAllAges,
          name: '全龄普通材料',
          sourcePath: 'materials/safe.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_ALLAGES_ADULT,
          scope: 'project',
          projectId: pidAllAges,
          name: '全龄目录遗留成人材料',
          sourcePath: 'materials/leaked-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_R18_ADULT,
          scope: 'project',
          projectId: pidR18,
          name: 'R18 自有成人材料',
          sourcePath: 'materials/r18-own.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_OTHER_GEN,
          scope: 'project',
          projectId: pidOther,
          name: '他书私有材料',
          sourcePath: 'materials/other-secret.txt',
          ratingScope: 'general',
        }),
      );

      for (const id of [
        MAT_GLOBAL_GEN,
        MAT_GLOBAL_ADULT,
        MAT_ALLAGES_GEN,
        MAT_ALLAGES_ADULT,
        MAT_R18_ADULT,
        MAT_OTHER_GEN,
      ]) {
        upsertCraftDistillLedger(mkLedger(id));
      }
    });

    afterEach(() => {
      registerShowcaseSenderProjectResolver(null);
      clearTransientFileGrants();
    });

    it('Macro P1-1: rejects ungranted absolutePaths, wrong sender/purpose grants, and accepts single-use grantId/path grants', async () => {
      const src = path.join(SOURCES_DIR, 'reference.txt');
      writeFileSync(src, '第1章 参考\n\n这是一段普通参考材料正文。'.repeat(20), 'utf-8');

      const allAgesHandlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_ALL_AGES),
        notify: () => {},
      });

      // 1. Bare ungranted absolutePath -> rejected without copying
      const ungranted = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        absolutePaths: [src],
      });
      expect(ungranted.ok).toBe(true);
      if (!ungranted.ok) return;
      expect(ungranted.imported).toEqual([]);
      expect(ungranted.rejected).toEqual([{ name: 'reference.txt', kind: 'sensitive' }]);
      expect(existsSync(path.join(PROJ_ALL_AGES, 'materials', 'reference.txt'))).toBe(false);

      // 2. Grant issued for wrong sender or wrong purpose ('cover-image') -> rejected
      const wrongSenderGrant = issueTransientFileGrant(src, {
        senderId: SENDER_R18,
        purpose: 'import-file',
        maxUses: 1,
      });
      const wrongPurposeGrant = issueTransientFileGrant(src, {
        senderId: SENDER_ALL_AGES,
        purpose: 'cover-image',
        maxUses: 1,
      });
      const badGrants = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        absolutePaths: [wrongSenderGrant.grantId, wrongPurposeGrant.grantId],
      });
      expect(badGrants.ok).toBe(true);
      if (!badGrants.ok) return;
      expect(badGrants.imported).toEqual([]);
      expect(badGrants.rejected).toHaveLength(2);
      expect(badGrants.rejected.every((r) => r.kind === 'sensitive')).toBe(true);

      // 3. Valid grantId from native picker -> succeeds once; replay is rejected
      const validGrant = issueTransientFileGrant(src, {
        senderId: SENDER_ALL_AGES,
        purpose: 'import-file',
        maxUses: 1,
      });
      const okViaGrantId = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        absolutePaths: [validGrant.grantId],
      });
      expect(okViaGrantId.ok).toBe(true);
      if (!okViaGrantId.ok) return;
      expect(okViaGrantId.failed).toEqual([]);
      expect(okViaGrantId.imported).toHaveLength(1);
      expect(okViaGrantId.imported[0]!.name).toBe('reference.txt');

      const replay = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        absolutePaths: [validGrant.grantId],
      });
      expect(replay.ok).toBe(true);
      if (!replay.ok) return;
      expect(replay.imported).toEqual([]);
      expect(replay.rejected).toEqual([{ name: validGrant.grantId, kind: 'sensitive' }]);

      // 4. Valid path-backed grant ('material-import') -> succeeds
      issueTransientFileGrant(src, {
        senderId: SENDER_ALL_AGES,
        purpose: 'material-import',
        maxUses: 1,
      });
      const okViaPath = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        absolutePaths: [src],
      });
      expect(okViaPath.ok).toBe(true);
      if (!okViaPath.ok) return;
      expect(okViaPath.imported).toHaveLength(1);
      expect(okViaPath.imported[0]!.relPath).toBe('reference-1.txt');
    });

    it('Macro P1-1: blocks ~/.orison, ~/.codex, ~/.claude, .env, and other registered R18 project dirs even with grants', async () => {
      const orisonSecret = path.join(TEST_HOME, '.orison', 'keys', 'vault.txt');
      const codexSecret = path.join(TEST_HOME, '.codex', 'config.txt');
      const claudeSecret = path.join(TEST_HOME, '.claude', 'settings.txt');
      const otherBookChapter = path.join(PROJ_OTHER, 'chapters', 'ch01.md');
      for (const f of [orisonSecret, codexSecret, claudeSecret]) {
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, 'secret content', 'utf-8');
      }
      const symlinkToOtherBook = path.join(SOURCES_DIR, 'innocent-link.md');
      symlinkSync(otherBookChapter, symlinkToOtherBook);

      const targets = [
        orisonSecret,
        codexSecret,
        claudeSecret,
        otherBookChapter,
        symlinkToOtherBook,
      ];
      const allAgesHandlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_ALL_AGES),
        notify: () => {},
      });

      // Even if grants are issued, single-source sensitive + cross-book guard blocks all of them
      const grantsForProject = targets.map(
        (t) =>
          issueTransientFileGrant(t, {
            senderId: SENDER_ALL_AGES,
            purpose: 'import-file',
            maxUses: 1,
          }).grantId,
      );
      const resProj = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        absolutePaths: grantsForProject,
      });
      expect(resProj.ok).toBe(true);
      if (!resProj.ok) return;
      expect(resProj.imported).toEqual([]);
      expect(resProj.rejected).toHaveLength(targets.length);
      expect(resProj.rejected.every((r) => r.kind === 'sensitive')).toBe(true);
      expect(existsSync(path.join(PROJ_ALL_AGES, 'materials', 'ch01.md'))).toBe(false);
      expect(existsSync(path.join(PROJ_ALL_AGES, 'materials', 'innocent-link.md'))).toBe(false);

      // Importing ANY registered book's chapter into global material library is also blocked
      const globalHandlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_GLOBAL),
        notify: () => {},
      });
      const globalGrant = issueTransientFileGrant(otherBookChapter, {
        senderId: SENDER_GLOBAL,
        purpose: 'import-file',
        maxUses: 1,
      });
      const resGlobal = await globalHandlers.importMaterials({
        scope: 'global',
        absolutePaths: [globalGrant.grantId],
      });
      expect(resGlobal.ok).toBe(true);
      if (!resGlobal.ok) return;
      expect(resGlobal.imported).toEqual([]);
      expect(resGlobal.rejected).toEqual([{ name: 'ch01.md', kind: 'sensitive' }]);
      expect(existsSync(path.join(getGlobalMaterialsRoot(), 'ch01.md'))).toBe(false);
    });

    it('Macro P1-1: supports safe drag-drop buffers import, rejects disguised executables/traversal/oversize, and enforces project & ratingScope guards', async () => {
      const allAgesHandlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_ALL_AGES),
        notify: () => {},
      });
      const r18Handlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_R18),
        notify: () => {},
      });

      // Cross-project import from all-ages window into R18 project -> refused
      const crossProj = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidR18,
        buffers: [{ name: 'note.txt', bytes: new TextEncoder().encode('hello') }],
      });
      expect(crossProj).toMatchObject({
        ok: false,
        error: 'operation-failed',
        message: 'material-import-project-mismatch',
      });

      // All-ages window requesting ratingScope: 'adult_only' -> refused
      const adultDenied = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        ratingScope: 'adult_only',
        buffers: [{ name: 'note.txt', bytes: new TextEncoder().encode('hello') }],
      });
      expect(adultDenied).toMatchObject({
        ok: false,
        error: 'operation-failed',
        message: 'adult-rail-restricted',
      });

      // Safe buffer import + malicious buffers rejected
      const fakePeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
      const bufRes = await allAgesHandlers.importMaterials({
        scope: 'project',
        projectId: pidAllAges,
        buffers: [
          {
            name: 'dropped-note.txt',
            bytes: new TextEncoder().encode('第1章 拖入素材\n\n安全拖拽导入正文。'.repeat(15)),
          },
          { name: 'disguised.txt', bytes: fakePeBytes },
          { name: '../escape.txt', bytes: new TextEncoder().encode('nope') },
          { name: 'payload.ps1', bytes: new TextEncoder().encode('Write-Host hi') },
          { name: 'huge.txt', bytes: new Uint8Array(0), declaredSize: 60 * 1024 * 1024 },
        ],
      });
      expect(bufRes.ok).toBe(true);
      if (!bufRes.ok) return;
      expect(bufRes.failed).toEqual([]);
      expect(bufRes.imported.map((i) => i.name)).toEqual(['dropped-note.txt']);
      expect(bufRes.rejected).toEqual([
        { name: 'disguised.txt', kind: 'unsupported-format' },
        { name: 'escape.txt', kind: 'unsupported-format' },
        { name: 'payload.ps1', kind: 'unsupported-format' },
        { name: 'huge.txt', kind: 'too-large' },
      ]);

      // R18 window importing with ratingScope: 'adult_only' succeeds & persists adult_only
      const r18Import = await r18Handlers.importMaterials({
        scope: 'project',
        projectId: pidR18,
        ratingScope: 'adult_only',
        buffers: [
          {
            name: 'r18-ref.txt',
            bytes: new TextEncoder().encode('第1章 参考\n\nR18 合法导入。'.repeat(15)),
          },
        ],
      });
      expect(r18Import.ok).toBe(true);
      if (!r18Import.ok) return;
      expect(r18Import.imported).toHaveLength(1);
      expect(getMaterialRow(r18Import.imported[0]!.materialId!)?.ratingScope).toBe('adult_only');
    });

    it('Macro P1-3: blocks cross-project & adult_only mutations across delete/reingest/update-provenance/update-name without leaking material DTOs', async () => {
      const notifySpy = vi.fn();
      const allAgesHandlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_ALL_AGES),
        notify: notifySpy,
      });
      const r18Handlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_R18),
        notify: notifySpy,
      });

      // All-ages window cannot mutate global adult, own legacy adult, or other project's material
      for (const blockedId of [MAT_GLOBAL_ADULT, MAT_ALLAGES_ADULT, MAT_OTHER_GEN]) {
        const del = await allAgesHandlers.deleteMaterial({ materialId: blockedId });
        expect(del).toEqual({ ok: false, error: 'not-found' });
        const rei = await allAgesHandlers.reingestMaterial({ materialId: blockedId });
        expect(rei).toEqual({ ok: false, error: 'not-found' });
        const prov = await allAgesHandlers.updateProvenance({
          materialId: blockedId,
          patch: { author: 'hijacked' },
        });
        expect(prov).toEqual({ ok: false, error: 'not-found' });
        expect('material' in prov).toBe(false);
        const ren = await allAgesHandlers.updateName({
          materialId: blockedId,
          name: 'hijacked-name',
        });
        expect(ren).toEqual({ ok: false, error: 'not-found' });
        expect('material' in ren).toBe(false);
      }
      expect(notifySpy).not.toHaveBeenCalled();
      expect(getMaterialRow(MAT_GLOBAL_ADULT)?.name).toBe('全局成人参考');
      expect(getMaterialRow(MAT_OTHER_GEN)?.name).toBe('他书私有材料');
      expect(existsSync(path.join(PROJ_OTHER, 'materials', 'other-secret.txt'))).toBe(true);

      // R18 window STILL cannot mutate another project's material
      expect(await r18Handlers.deleteMaterial({ materialId: MAT_OTHER_GEN })).toEqual({
        ok: false,
        error: 'not-found',
      });
      expect(await r18Handlers.updateName({ materialId: MAT_OTHER_GEN, name: 'x' })).toEqual({
        ok: false,
        error: 'not-found',
      });
      expect(
        await r18Handlers.updateProvenance({ materialId: MAT_OTHER_GEN, patch: { author: 'x' } }),
      ).toEqual({ ok: false, error: 'not-found' });
      expect(await r18Handlers.reingestMaterial({ materialId: MAT_OTHER_GEN })).toEqual({
        ok: false,
        error: 'not-found',
      });

      // Legitimate mutations succeed: all-ages on own general, R18 on own adult & global adult
      const okAllAgesRename = await allAgesHandlers.updateName({
        materialId: MAT_ALLAGES_GEN,
        name: '全龄重命名',
      });
      expect(okAllAgesRename.ok).toBe(true);
      const okR18Prov = await r18Handlers.updateProvenance({
        materialId: MAT_R18_ADULT,
        patch: { author: 'R18作者' },
      });
      expect(okR18Prov.ok).toBe(true);
      const r18Imported = await r18Handlers.importMaterials({
        scope: 'project',
        projectId: pidR18,
        ratingScope: 'adult_only',
        buffers: [
          {
            name: 'r18-reingest.txt',
            bytes: new TextEncoder().encode('第1章 重摄取\n\nR18 重摄取验证正文。'.repeat(15)),
          },
        ],
      });
      expect(r18Imported.ok).toBe(true);
      if (!r18Imported.ok) return;
      const r18ImportedId = r18Imported.imported[0]!.materialId!;
      const okR18Reingest = await r18Handlers.reingestMaterial({ materialId: r18ImportedId });
      expect(okR18Reingest).toMatchObject({ ok: true, materialId: r18ImportedId });
      const okR18Del = await r18Handlers.deleteMaterial({ materialId: MAT_R18_ADULT });
      expect(okR18Del.ok).toBe(true);
      expect(getMaterialRow(MAT_R18_ADULT)).toBeNull();
    });

    it('Macro P1-3: craft:distill-run & craft:distill-status enforce authoritative project ownership and EffectiveRatingTrack', async () => {
      const runBatch = vi.fn(async (_materialIds: readonly string[]) => []);
      const craft = createCraftIpcHandlers({ runBatch });
      const evAllAges = makeSenderEvent(SENDER_ALL_AGES);
      const evR18 = makeSenderEvent(SENDER_R18);
      const evGlobal = makeSenderEvent(SENDER_GLOBAL);

      // 1. All-ages window: distill-run blocks global adult, own legacy adult, and other project (even with forged allowAdult: true)
      const aaRun = await craft.distillRun(
        {
          materialIds: [MAT_GLOBAL_GEN, MAT_GLOBAL_ADULT, MAT_ALLAGES_ADULT, MAT_OTHER_GEN],
          allowAdult: true,
        },
        evAllAges,
      );
      expect(aaRun).toEqual({
        ok: true,
        queued: [MAT_GLOBAL_GEN],
        skipped: [
          { materialId: MAT_GLOBAL_ADULT, reason: 'not-found' },
          { materialId: MAT_ALLAGES_ADULT, reason: 'not-found' },
          { materialId: MAT_OTHER_GEN, reason: 'not-found' },
        ],
      });
      expect(runBatch).toHaveBeenCalledTimes(1);
      expect(runBatch.mock.calls[0]![0]).toEqual([MAT_GLOBAL_GEN]);
      __clearCraftDistillInflightForTest();
      runBatch.mockClear();

      // All-ages distill-status filters out adult_only & other projects
      const aaStatus = await craft.distillStatus({ allowAdult: true }, evAllAges);
      expect(aaStatus.map((l) => l.materialId).sort()).toEqual(
        [MAT_ALLAGES_GEN, MAT_GLOBAL_GEN].sort(),
      );

      // 2. R18 window: allows own adult + global adult, still blocks other project
      const r18Run = await craft.distillRun(
        { materialIds: [MAT_R18_ADULT, MAT_GLOBAL_ADULT, MAT_OTHER_GEN] },
        evR18,
      );
      expect(r18Run).toEqual({
        ok: true,
        queued: [MAT_R18_ADULT, MAT_GLOBAL_ADULT],
        skipped: [{ materialId: MAT_OTHER_GEN, reason: 'not-found' }],
      });
      expect(runBatch).toHaveBeenCalledTimes(1);
      expect(runBatch.mock.calls[0]![0]).toEqual([MAT_R18_ADULT, MAT_GLOBAL_ADULT]);
      __clearCraftDistillInflightForTest();
      runBatch.mockClear();

      const r18Status = await craft.distillStatus({}, evR18);
      expect(r18Status.map((l) => l.materialId).sort()).toEqual(
        [MAT_GLOBAL_GEN, MAT_GLOBAL_ADULT, MAT_R18_ADULT].sort(),
      );

      // 3. Global unbound window: respects main-process includeLocalAdultRail, hides private project ledgers
      scopePrefsState.includeLocalAdultRail = false;
      expect(
        (await craft.distillStatus({ allowAdult: true }, evGlobal)).map((l) => l.materialId),
      ).toEqual([MAT_GLOBAL_GEN]);
      expect(
        await craft.distillRun(
          { materialIds: [MAT_GLOBAL_ADULT, MAT_OTHER_GEN], allowAdult: true },
          evGlobal,
        ),
      ).toEqual({
        ok: true,
        queued: [],
        skipped: [
          { materialId: MAT_GLOBAL_ADULT, reason: 'not-found' },
          { materialId: MAT_OTHER_GEN, reason: 'not-found' },
        ],
      });
      expect(runBatch).not.toHaveBeenCalled();

      scopePrefsState.includeLocalAdultRail = true;
      expect((await craft.distillStatus({}, evGlobal)).map((l) => l.materialId).sort()).toEqual(
        [MAT_GLOBAL_GEN, MAT_GLOBAL_ADULT].sort(),
      );
      const globalAdultRun = await craft.distillRun(
        { materialIds: [MAT_GLOBAL_ADULT, MAT_OTHER_GEN] },
        evGlobal,
      );
      expect(globalAdultRun).toEqual({
        ok: true,
        queued: [MAT_GLOBAL_ADULT],
        skipped: [{ materialId: MAT_OTHER_GEN, reason: 'not-found' }],
      });
      __clearCraftDistillInflightForTest();
    });
  },
);
