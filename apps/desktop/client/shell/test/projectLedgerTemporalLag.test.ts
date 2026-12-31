import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { computeTemporalCognitionLag } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-temporal-lag-worldsim',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => TEST_HOME;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  closeAllProjectDbs,
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
} from '@closure/storage-engine/db/projectDatabase';
import {
  confirmTemporalFact,
  proposeTemporalFactCandidate,
} from '@closure/storage-engine/db/projectLedgerTemporal';
import {
  loadReadonlyTemporalFactsForLag,
  loadReadonlyTemporalFactsForWorldSim,
  resolveTemporalLagChapterScope,
} from '../main/db/projectLedgerTemporalLag';
import { insertWorldSlice } from '../main/db/worldStateRepository';
import { executeGetEpistemicSummary } from '../main/ipc/worldEpistemicIpc';
import { createShellWorldClockEnginePorts } from '../main/ipc/worldSimV2Ipc';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const tempDirs: string[] = [];

function createTempProjectDir(prefix = 'closure-temporal-lag-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe.skipIf(!sqliteUsable)('projectLedgerTemporalLag', () => {
  afterEach(() => {
    closeAllProjectDbs();
  });

  afterAll(() => {
    closeAllProjectDbs();
    closeDb();
    rmBestEffort(TEST_HOME);
    for (const dir of tempDirs) rmBestEffort(dir);
  });

  it('returns empty array and performs zero filesystem writes when project.sqlite is absent (sandbox safe)', () => {
    const sandboxDir = createTempProjectDir('closure-sandbox-00000-');
    expect(readdirSync(sandboxDir)).toEqual([]);

    const rows = loadReadonlyTemporalFactsForLag({
      projectPath: sandboxDir,
      projectId: '00000',
      allowAdult: false,
      targetChapterId: 'ch-1',
      orderedChapterIds: ['ch-1', 'ch-2'],
    });

    expect(rows).toEqual([]);
    expect(existsSync(path.join(sandboxDir, '.closure'))).toBe(false);
    expect(readdirSync(sandboxDir)).toEqual([]);
  });

  it('loads supersession chains readonly, filters adult_only physically on all-ages track, and prevents spoilers', () => {
    const projectDir = createTempProjectDir();
    const projectId = '00042';
    const chapterOrder = ['ch-1', 'ch-2', 'ch-3'];

    const db = openProjectSqliteDatabase(projectDir);
    try {
      const f1 = proposeTemporalFactCandidate(db, {
        factId: 'tf-guard-1',
        projectId,
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '守将',
        factKind: 'state',
        value: '李校尉',
        validFromChapterId: 'ch-1',
        chapterOrder,
        ratingScope: 'general',
      });
      expect(
        confirmTemporalFact(db, { factId: f1.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);

      const f2 = proposeTemporalFactCandidate(db, {
        factId: 'tf-guard-2',
        projectId,
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '守将',
        factKind: 'state',
        value: '陈副将',
        validFromChapterId: 'ch-2',
        chapterOrder,
        ratingScope: 'general',
      });
      expect(
        confirmTemporalFact(db, { factId: f2.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);

      const f3Future = proposeTemporalFactCandidate(db, {
        factId: 'tf-guard-3',
        projectId,
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '守将',
        factKind: 'state',
        value: '赵统领',
        validFromChapterId: 'ch-3',
        chapterOrder,
        ratingScope: 'general',
      });
      expect(
        confirmTemporalFact(db, { factId: f3Future.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);

      const fAdult1 = proposeTemporalFactCandidate(db, {
        factId: 'tf-adult-1',
        projectId,
        subjectKey: 'secret_room',
        subjectName: '密室',
        predicate: '秘约',
        factKind: 'state',
        value: '旧约',
        validFromChapterId: 'ch-1',
        chapterOrder,
        ratingScope: 'adult_only',
      });
      expect(
        confirmTemporalFact(db, { factId: fAdult1.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);

      const fAdult2 = proposeTemporalFactCandidate(db, {
        factId: 'tf-adult-2',
        projectId,
        subjectKey: 'secret_room',
        subjectName: '密室',
        predicate: '秘约',
        factKind: 'state',
        value: '新约',
        validFromChapterId: 'ch-2',
        chapterOrder,
        ratingScope: 'adult_only',
      });
      expect(
        confirmTemporalFact(db, { factId: fAdult2.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);
    } finally {
      closeProjectSqliteDatabase(projectDir);
    }

    // All-ages + targetChapterId = ch-2: must exclude ch-3 future spoiler AND all adult_only rows.
    const allAgesAtCh2 = loadReadonlyTemporalFactsForLag({
      projectPath: projectDir,
      projectId,
      allowAdult: false,
      targetChapterId: 'ch-2',
      orderedChapterIds: chapterOrder,
    });
    expect(allAgesAtCh2.map((r) => r.factId)).toEqual(['tf-guard-1', 'tf-guard-2']);
    expect(allAgesAtCh2.every((r) => r.ratingScope === 'general')).toBe(true);
    expect(allAgesAtCh2.find((r) => r.factId === 'tf-guard-2')).toMatchObject({
      supersedesFactId: 'tf-guard-1',
      validFromChapterId: 'ch-2',
      validFromOrdinal: 1,
    });

    // Adult-allowed at ch-3: includes full general + adult_only supersession chains.
    const adultAtCh3 = loadReadonlyTemporalFactsForLag({
      projectPath: projectDir,
      projectId,
      allowAdult: true,
      targetChapterId: 'ch-3',
      orderedChapterIds: chapterOrder,
    });
    expect(adultAtCh3.map((r) => r.factId).sort()).toEqual(
      ['tf-guard-1', 'tf-guard-2', 'tf-guard-3', 'tf-adult-1', 'tf-adult-2'].sort(),
    );
    expect(adultAtCh3.find((r) => r.factId === 'tf-adult-2')?.supersedesFactId).toBe('tf-adult-1');

    // End-to-end temporal cognition lag compatibility check (all-ages track at ch-3).
    const allAgesAtCh3 = loadReadonlyTemporalFactsForLag({
      projectPath: projectDir,
      projectId,
      allowAdult: false,
      targetChapterId: 'ch-3',
      orderedChapterIds: chapterOrder,
    });
    const lagItems = computeTemporalCognitionLag({
      characters: [{ id: 'char-zhou', name: '周衡' }],
      knowledgeEvents: [
        {
          characterId: 'char-zhou',
          factId: 'tf-guard-1',
          subjectKey: 'south_gate',
          predicate: '守将',
          value: '李校尉',
          status: 'believes_true',
        },
        {
          characterId: 'char-zhou',
          factId: 'tf-adult-1',
          subjectKey: 'secret_room',
          predicate: '秘约',
          value: '旧约',
          status: 'believes_true',
        },
      ],
      temporalFacts: allAgesAtCh3,
      allowAdult: false,
      targetOrdinal: 2,
    });
    expect(lagItems).toHaveLength(1);
    expect(lagItems[0]).toMatchObject({
      characterId: 'char-zhou',
      staleFactId: 'tf-guard-1',
      staleBeliefValue: '李校尉',
      currentFactId: 'tf-guard-3',
      currentWorldValue: '赵统领',
      chainDepth: 2,
      sourceKind: 'temporal_ledger',
    });
  });

  it('degrades gracefully when project.sqlite lacks project_temporal_facts table', () => {
    const projectDir = createTempProjectDir('closure-legacy-v1-');
    const closureDir = path.join(projectDir, '.closure');
    mkdirSync(closureDir, { recursive: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require('better-sqlite3');
    const legacyDb = new Database(path.join(closureDir, 'project.sqlite'));
    try {
      legacyDb.exec('CREATE TABLE project_meta (singleton INTEGER PRIMARY KEY)');
    } finally {
      legacyDb.close();
    }

    const rows = loadReadonlyTemporalFactsForLag({
      projectPath: projectDir,
      projectId: '00099',
      allowAdult: false,
    });
    expect(rows).toEqual([]);
  });

  it('aligns novel.chapters sort_order when episodeId !== chapterId and propagates allowAdult + targetOrdinal in WorldSim loadState', async () => {
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    getDb();

    const projectDir = createTempProjectDir('closure-worldsim-temporal-');
    const projectId = '00077';
    const chapterOrder = ['ch-alpha', 'ch-beta', 'ch-gamma'];

    // Configure authorized adult track via canonical settings/writing-rules.json.
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      'utf8',
    );

    // Write project.yaml with episodeId !== chapterId.
    const doc = createEmptyProjectDocument('时态防剧透测试');
    doc.meta.id = projectId;
    doc.episode_outlines = [
      { id: 'ep-1', index: 1, title: '第一集' },
      { id: 'ep-2', index: 2, title: '第二集' },
      { id: 'ep-3', index: 3, title: '第三集' },
    ] as typeof doc.episode_outlines;
    doc.novel = {
      ...doc.novel,
      // Deliberately unsorted in YAML to verify sort_order sorting.
      chapters: [
        { id: 'ch-gamma', title: '第三章', sort_order: 2, episodeRefs: ['ep-3'] },
        { id: 'ch-alpha', title: '第一章', sort_order: 0, episodeRefs: ['ep-1'] },
        { id: 'ch-beta', title: '第二章', sort_order: 1, episodeRefs: ['ep-2'] },
      ] as NonNullable<typeof doc.novel>['chapters'],
    };
    saveProject(projectDir, doc);

    // Pure scope helper check: ep-2 -> ch-beta (ordinal 1), including index fallback without episodeRefs.
    const scopeViaRefs = resolveTemporalLagChapterScope(doc, { targetEpisodeId: 'ep-2' });
    expect(scopeViaRefs).toEqual({
      orderedChapterIds: ['ch-alpha', 'ch-beta', 'ch-gamma'],
      targetChapterId: 'ch-beta',
      targetOrdinal: 1,
    });
    const scopeViaIndex = resolveTemporalLagChapterScope(
      {
        episode_outlines: doc.episode_outlines,
        novel: {
          chapters: [
            { id: 'ch-gamma', sort_order: 2 },
            { id: 'ch-alpha', sort_order: 0 },
            { id: 'ch-beta', sort_order: 1 },
          ],
        },
      },
      { targetEpisodeId: 'ep-2' },
    );
    expect(scopeViaIndex).toEqual({
      orderedChapterIds: ['ch-alpha', 'ch-beta', 'ch-gamma'],
      targetChapterId: 'ch-beta',
      targetOrdinal: 1,
    });

    const db = openProjectSqliteDatabase(projectDir);
    try {
      const f1 = proposeTemporalFactCandidate(db, {
        factId: 'tf-ws-1',
        projectId,
        subjectKey: 'vault',
        subjectName: '地窖',
        predicate: '钥匙去向',
        factKind: 'state',
        value: '管家保管',
        validFromChapterId: 'ch-alpha',
        chapterOrder,
        ratingScope: 'general',
      });
      expect(
        confirmTemporalFact(db, { factId: f1.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);

      const f2Adult = proposeTemporalFactCandidate(db, {
        factId: 'tf-ws-2-adult',
        projectId,
        subjectKey: 'vault',
        subjectName: '地窖',
        predicate: '钥匙去向',
        factKind: 'state',
        value: '密室暗格',
        validFromChapterId: 'ch-beta',
        chapterOrder,
        ratingScope: 'adult_only',
      });
      expect(
        confirmTemporalFact(db, { factId: f2Adult.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);

      const f3Future = proposeTemporalFactCandidate(db, {
        factId: 'tf-ws-3-future',
        projectId,
        subjectKey: 'vault',
        subjectName: '地窖',
        predicate: '钥匙去向',
        factKind: 'state',
        value: '沉入护城河',
        validFromChapterId: 'ch-gamma',
        chapterOrder,
        ratingScope: 'general',
      });
      expect(
        confirmTemporalFact(db, { factId: f3Future.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);
    } finally {
      closeProjectSqliteDatabase(projectDir);
    }

    // Helper check with allowAdult=false drops adult_only and future ch-gamma.
    const generalScoped = loadReadonlyTemporalFactsForWorldSim({
      projectPath: projectDir,
      projectId,
      doc,
      allowAdult: false,
      targetEpisodeId: 'ep-2',
    });
    expect(generalScoped.targetOrdinal).toBe(1);
    expect(generalScoped.temporalFacts.map((r) => r.factId)).toEqual(['tf-ws-1']);

    // Full WorldSim v2 loadState check at asOfEpisodeId='ep-2':
    // 1) excludes future ch-gamma (anti-spoiler despite episodeId !== chapterId)
    // 2) propagates allowAdult=true and targetOrdinal=1 onto WorldSimEngineStateSnapshot
    // 3) retains authorized adult_only fact tf-ws-2-adult at ch-beta
    const ports = createShellWorldClockEnginePorts(projectDir);
    const snapshot = await ports.loadState(projectId, 'ep-2');
    expect(snapshot.allowAdult).toBe(true);
    expect(snapshot.targetOrdinal).toBe(1);
    expect(snapshot.temporalFacts?.map((r) => r.factId)).toEqual(['tf-ws-1', 'tf-ws-2-adult']);
  });

  it('P0-3: prevents internal_unlocked chapter temporal facts from leaking into world:get-epistemic-summary outdatedNpcAwareness on public track', () => {
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    getDb();

    const projectDir = createTempProjectDir('closure-epistemic-unlocked-');
    const projectId = '00088';
    const chapterOrder = ['ch-1', 'ch-2-unlocked'];
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });

    const doc = createEmptyProjectDocument('公开轨解限章防泄露测试');
    doc.meta.id = projectId;
    doc.asset_cards = [
      { id: 'char-lin', type: 'character', name: '林疏', tags: ['主角'] },
    ] as typeof doc.asset_cards;
    doc.novel = {
      ...doc.novel,
      chapters: [
        {
          id: 'ch-1',
          title: '第一章 公开章',
          sort_order: 1,
          sections: [
            { id: 'sec-1', title: '节1', sort_order: 1, content_file: 'chapters/ch-1.md' },
          ],
        },
        {
          id: 'ch-2-unlocked',
          title: '第二章 解限番外',
          sort_order: 2,
          distribution_mode: 'internal_unlocked',
          sections: [
            {
              id: 'sec-2',
              title: '节2',
              sort_order: 1,
              content_file: 'chapters/ch-2-unlocked.md',
            },
          ],
        },
      ] as NonNullable<typeof doc.novel>['chapters'],
    };
    saveProject(projectDir, doc);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-1.md'),
      '林疏听说南门由李校尉把守。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-2-unlocked.md'),
      '---\ndistribution_mode: internal_unlocked\n---\n南门守将换成了王统领。',
      'utf8',
    );

    insertWorldSlice(
      projectId,
      { id: 'ch-1:s1', storyTime: 1, title: 'ch-1', episodeId: 'ch-1' },
      [
        {
          subjectId: 'char-lin',
          path: '/knows/south_gate.守将',
          op: 'replace',
          value: '李校尉',
          axis: 'cognitive',
          summary: '林疏以为南门守将是李校尉',
        },
      ],
      [{ id: 'char-lin', type: 'character', name: '林疏', firstSeenStoryTime: 1 }],
      'derived',
    );

    const db = openProjectSqliteDatabase(projectDir);
    try {
      const f1 = proposeTemporalFactCandidate(db, {
        factId: 'tf-epi-1',
        projectId,
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '守将',
        factKind: 'state',
        value: '李校尉',
        validFromChapterId: 'ch-1',
        chapterOrder,
        ratingScope: 'general',
      });
      expect(
        confirmTemporalFact(db, { factId: f1.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);

      const f2 = proposeTemporalFactCandidate(db, {
        factId: 'tf-epi-2',
        projectId,
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '守将',
        factKind: 'state',
        value: '王统领',
        validFromChapterId: 'ch-2-unlocked',
        chapterOrder,
        ratingScope: 'general',
      });
      expect(
        confirmTemporalFact(db, { factId: f2.factId, projectId, chapterOrder }).confirmed,
      ).toBe(true);
    } finally {
      closeProjectSqliteDatabase(projectDir);
    }

    const publicSummary = executeGetEpistemicSummary(
      { projectId, projectPath: projectDir, allowAdult: false, isShowcaseSandbox: false },
      { projectPath: projectDir },
    );
    expect(publicSummary.outdatedNpcAwareness).toEqual([]);

    const adultSummary = executeGetEpistemicSummary(
      { projectId, projectPath: projectDir, allowAdult: true, isShowcaseSandbox: false },
      { projectPath: projectDir },
    );
    expect(adultSummary.outdatedNpcAwareness).toHaveLength(1);
    expect(adultSummary.outdatedNpcAwareness[0]).toMatchObject({
      characterId: 'char-lin',
      staleBeliefValue: '李校尉',
      currentWorldValue: '王统领',
      supersededAtChapterId: 'ch-2-unlocked',
    });
  });
});
