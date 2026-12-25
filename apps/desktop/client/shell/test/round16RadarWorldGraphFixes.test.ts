import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  WORLD_SIM_V2_IPC_CHANNELS,
  projectDocumentSchema,
  type AssetCard,
  type WorldOverview,
  type WorldSliceDetail,
  type WorldSubjectDetail,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home || actual.homedir(),
    default: { ...actual, homedir: () => state.home || actual.homedir() },
  };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      getPath: () => state.home || tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
          state.handlers.set(ch, fn);
        },
      ),
      removeHandler: vi.fn((ch: string) => {
        state.handlers.delete(ch);
      }),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

import { closeDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import {
  insertWorldSlice,
  resolveWorldRadarStoryTime,
  summarizeWorldStateWithAmendmentsForRadar,
} from '../main/db/worldStateRepository';
import {
  mutateCustomWorldTable,
  summarizeCustomWorldTablesForRadar,
  upsertCustomWorldTable,
} from '../main/db/worldCustomTablesRepository';
import { commitSimTick, upsertActorAgendaClock } from '../main/db/worldSimV2Repository';
import {
  DeepInquirySqliteStore,
  closeAllDeepInquiryStores,
} from '../main/runtime/deepInquiry/sqliteStore';
import { summarizeDeepInquiryForRadar } from '../main/runtime/deepInquiry/novelContextTools';
import { allowPath } from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import { registerCharacterGraphIpc } from '../main/characterGraph/registration';
import { readDualTrackCharacterGraphSnapshot } from '../main/characterGraph/producer';
import {
  openDualTrackGraphContext,
  sanitizeDualTrackSnapshotOutputsForTrack,
} from '../main/characterGraph/context';

const createdDirs: string[] = [];

function setupFreshHome(prefix: string): string {
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-home-`));
  state.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  return homeDir;
}

function makeMainEvent(senderId = 701): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function writeDualTrackProject(
  homeDir: string,
  name: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  extraDoc?: Record<string, unknown>,
): { projectDir: string; projectId: string } {
  const projectDir = mkdtempSync(path.join(homeDir, `${name}-`));
  allowPath(projectDir);
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-1.md'),
    '---\ntitle: 第一章\n---\n普通主线正文。',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-12-5.md'),
    '---\ntitle: 番外\ndistribution_mode: internal_unlocked\ncanon_memory_policy: isolated_if_branch\n---\n成人轨正文。',
    'utf8',
  );
  const base = createEmptyProjectDocument(name, 'novel');
  const doc = projectDocumentSchema.parse({
    ...base,
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一章' },
      { id: 'ep-2', index: 1, title: '第二章' },
      { id: 'ep-12-5', index: 2, title: '成人间章' },
    ],
    ...extraDoc,
  });
  saveProject(projectDir, doc);
  // Add chapter metadata in project.yaml for dual-track chapter map
  const yamlPath = path.join(projectDir, 'project.yaml');
  const parsed = yaml.parse(yaml.stringify(doc)) as Record<string, unknown>;
  parsed.novel = {
    chapters: [
      {
        id: 'ch-1',
        title: '第一章',
        sort_order: 0,
        episodeRefs: ['ep-1'],
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
      },
      {
        id: 'ch-2',
        title: '第二章',
        sort_order: 1,
        episodeRefs: ['ep-2'],
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
      },
      {
        id: 'ch-12-5',
        title: '成人间章',
        sort_order: 2,
        episodeRefs: ['ep-12-5'],
        distribution_mode: 'internal_unlocked',
        canon_memory_policy: 'isolated_if_branch',
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-12-5.md' }],
      },
    ],
  };
  writeFileSync(yamlPath, yaml.stringify(parsed), 'utf8');
  const { projectId } = ensureProject({
    name,
    type: 'novel',
    path: projectDir,
    localFingerprint: projectDir,
  });
  return { projectDir, projectId };
}

afterEach(() => {
  registerShowcaseSenderProjectResolver(null);
  closeAllDeepInquiryStores();
  closeDb();
  state.handlers.clear();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  closeDb();
  for (const d of createdDirs) rmBestEffort(d);
});

describe('Round 16 Macro P1-1: LiveStoryRadar causal storyTime, POV isolation, and dual-track filtering', () => {
  it('maps episodeId / chapterOrdinal to real storyTime timestamps and enforces POV + !allowAdult filtering in worldStateRepository', () => {
    const homeDir = setupFreshHome('r16-world-radar');
    const { projectDir, projectId } = writeDualTrackProject(
      homeDir,
      'radar-book',
      'public_serialized',
    );

    // Non-1,2,3 real narrative storyTimes (100, 250, 400)
    insertWorldSlice(
      projectId,
      { id: 'ep-1:100', storyTime: 100, title: '第一日启程', episodeId: 'ep-1' },
      [
        {
          subjectId: 'character:hero',
          path: '/location',
          op: 'replace',
          value: '王城正门',
          axis: 'physical',
        },
        {
          subjectId: 'character:hero',
          path: '/secret',
          op: 'replace',
          value: '主角自知身世',
          axis: 'cognitive',
        },
        {
          subjectId: 'character:rival',
          path: '/plot',
          op: 'replace',
          value: '反派暗杀密谋',
          axis: 'cognitive',
        },
        {
          subjectId: 'character:hero',
          path: '/note',
          op: 'replace',
          value: '公开线索 <!-- ADULT_ONLY -->成人隐秘段<!-- /ADULT_ONLY -->',
          axis: 'emotional',
        },
      ],
      [
        {
          id: 'character:hero',
          type: 'character',
          name: '主角',
          sourceCardId: 'hero',
          firstSeenStoryTime: 100,
        },
        {
          id: 'character:rival',
          type: 'character',
          name: '反派',
          sourceCardId: 'rival',
          firstSeenStoryTime: 100,
        },
      ],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ep-2:250', storyTime: 250, title: '第二日会盟', episodeId: 'ep-2' },
      [
        {
          subjectId: 'character:hero',
          path: '/location',
          op: 'replace',
          value: '议会大厅',
          axis: 'physical',
        },
      ],
      [],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ep-12-5:400', storyTime: 400, title: '成人间章切片', episodeId: 'ep-12-5' },
      [
        {
          subjectId: 'character:hero',
          path: '/adult_event',
          op: 'replace',
          value: '成人专属进展',
          axis: 'relational',
        },
      ],
      [],
      'derived',
    );

    // Real causal storyTime mapping (never returns raw 1, 2!)
    expect(resolveWorldRadarStoryTime(projectId, projectDir, { episodeId: 'ep-1' })).toBe(100);
    expect(resolveWorldRadarStoryTime(projectId, projectDir, { chapterOrdinal: 1 })).toBe(100);
    expect(resolveWorldRadarStoryTime(projectId, projectDir, { chapterOrdinal: 2 })).toBe(250);
    // Unmapped future ordinal safely keeps all slices instead of truncating with 1/2/3
    expect(resolveWorldRadarStoryTime(projectId, projectDir, { chapterOrdinal: 99 })).toBe(400);

    // Character POV + all-ages at ep-1 (storyTime=100)
    const heroPov = summarizeWorldStateWithAmendmentsForRadar(projectId, {
      at: 100,
      allowAdult: false,
      pov: 'character:hero',
      projectPath: projectDir,
    });
    expect(heroPov.promptText).toContain('王城正门');
    expect(heroPov.promptText).toContain('主角自知身世');
    expect(heroPov.promptText).not.toContain('反派暗杀密谋');
    expect(heroPov.promptText).not.toContain('议会大厅');
    expect(heroPov.promptText).not.toContain('成人隐秘段');
    expect(heroPov.promptText).not.toContain('成人专属进展');

    // Reader POV excludes ALL cognitive patches
    const readerPov = summarizeWorldStateWithAmendmentsForRadar(projectId, {
      at: 400,
      allowAdult: false,
      pov: 'reader',
      projectPath: projectDir,
    });
    expect(readerPov.promptText).toContain('议会大厅');
    expect(readerPov.promptText).not.toContain('主角自知身世');
    expect(readerPov.promptText).not.toContain('反派暗杀密谋');
    expect(readerPov.promptText).not.toContain('成人专属进展');

    // Author POV + allowAdult: true includes adult slice & rival cognitive
    const adultAuthor = summarizeWorldStateWithAmendmentsForRadar(projectId, {
      at: 400,
      allowAdult: true,
      pov: 'author',
      projectPath: projectDir,
    });
    expect(adultAuthor.promptText).toContain('成人专属进展');
    expect(adultAuthor.promptText).toContain('反派暗杀密谋');
  });

  it('filters adult runs/contradictions/reports/reading sessions in summarizeDeepInquiryForRadar when !allowAdult', () => {
    const homeDir = setupFreshHome('r16-inquiry-radar');
    const { projectDir } = writeDualTrackProject(homeDir, 'inq-book', 'public_serialized');

    const store = new DeepInquirySqliteStore(projectDir, { reconcileOrphansOnOpen: false });
    const nowMs = Date.now();
    const baseBudget = { softCeilingTokens: 50_000, unlimitedCeiling: false };
    const baseRoleModels = {};
    const makeRunSummary = (overrides: {
      runId: string;
      slug: string;
      title: string;
      rootQuestion: string;
      pendingAuthorDecisionCount?: number;
    }) => ({
      runId: overrides.runId,
      projectPath: projectDir,
      slug: overrides.slug,
      mode: 'research' as const,
      title: overrides.title,
      rootQuestion: overrides.rootQuestion,
      genrePreset: 'auto' as const,
      scalePreset: 'standard' as const,
      status: 'running' as const,
      currentPhase: 'cards' as const,
      dualLoopRound: 1,
      activeSistersCount: 1,
      unreadResults: 0,
      pendingAuthorDecisionCount: overrides.pendingAuthorDecisionCount ?? 0,
      tokensSettled: 0,
      unlimitedCeiling: false,
      softCeilingTokens: 50_000,
      leaseHealth: 'healthy' as const,
      artifactDirRelPath: `.closure/inquiry/artifacts/${overrides.runId}`,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });

    store.insertRun({
      summary: makeRunSummary({
        runId: 'run-safe',
        slug: 'safe',
        title: '城防机制考据',
        rootQuestion: '王城护城河如何运转？ <!-- ADULT_ONLY -->成人附注<!-- /ADULT_ONLY -->',
        pendingAuthorDecisionCount: 1,
      }),
      config: {
        depth: 1,
        sisterParallel: 2,
        materialDocIds: [],
        asOfEpisodeId: 'ep-1',
        budget: baseBudget,
        roleModels: baseRoleModels,
      },
    });
    store.upsertContradiction({
      contradictionId: 'c-1',
      runId: 'run-safe',
      nodeId: 'node-1',
      category: 'fact_error',
      title: '闸门开关时间冲突',
      claimA: { text: '黎明开启' },
      claimB: { text: '子夜开启 <!-- ADULT_ONLY -->禁区内容<!-- /ADULT_ONLY -->' },
      severity: 'high',
      recommendedDisposition: 'escalate_to_author',
    });
    store.updateRun('run-safe', {
      narrativeReportMarkdown:
        '公开考据结论。\n\n<!-- ADULT_ONLY -->成人报告私密段落<!-- /ADULT_ONLY -->',
    });

    // Adult-sourced run (asOfEpisodeId = ep-12-5)
    store.insertRun({
      summary: makeRunSummary({
        runId: 'run-adult-ep',
        slug: 'adult-ep',
        title: '成人间章推演',
        rootQuestion: '番外剧情走向？',
      }),
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        asOfEpisodeId: 'ep-12-5',
        budget: baseBudget,
        roleModels: baseRoleModels,
      },
    });

    // Adult-marked run
    store.insertRun({
      summary: makeRunSummary({
        runId: 'run-adult-tag',
        slug: 'adult-tag',
        title: '[adult_only] 隐秘推演',
        rootQuestion: '[adult_only] 成人限定问题',
      }),
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: baseBudget,
        roleModels: baseRoleModels,
      },
    });

    store.insertReadingSession({
      sessionId: 'rs-safe',
      projectPath: projectDir,
      slug: 'rs-safe',
      title: '主线共读',
      docIds: ['ch-1'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: '.closure/inquiry/reading/rs-safe',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    store.insertReadingSession({
      sessionId: 'rs-adult',
      projectPath: projectDir,
      slug: 'rs-adult',
      title: '[adult_only] 成人共读',
      docIds: ['ch-12-5'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: '.closure/inquiry/reading/rs-adult',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    store.insertReadingSession({
      sessionId: 'rs-adult-unlabeled-id',
      projectPath: projectDir,
      slug: 'rs-adult-unlabeled-id',
      title: '普通标题共读A',
      docIds: ['ch-12-5'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: '.closure/inquiry/reading/rs-adult-unlabeled-id',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    store.insertReadingSession({
      sessionId: 'rs-adult-unlabeled-path',
      projectPath: projectDir,
      slug: 'rs-adult-unlabeled-path',
      title: '普通标题共读B',
      docIds: ['chapters/ch-12-5.md'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: '.closure/inquiry/reading/rs-adult-unlabeled-path',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    store.close();

    const allAges = summarizeDeepInquiryForRadar(projectDir, { allowAdult: false });
    expect(allAges.hasStore).toBe(true);
    expect(allAges.totalRuns).toBe(1);
    expect(allAges.activeRuns.map((r) => r.runId)).toEqual(['run-safe']);
    expect(allAges.activeRuns[0].rootQuestion).not.toContain('成人附注');
    expect(allAges.pendingDecisions[0].detail).toContain('黎明开启');
    expect(allAges.pendingDecisions[0].detail).not.toContain('禁区内容');
    expect(allAges.keyAppliedInsights[0].summary).toContain('公开考据结论');
    expect(allAges.keyAppliedInsights[0].summary).not.toContain('成人报告私密段落');
    expect(allAges.activeReadingSessions.map((s) => s.sessionId)).toEqual(['rs-safe']);

    const adultAllowed = summarizeDeepInquiryForRadar(projectDir, { allowAdult: true });
    expect(adultAllowed.totalRuns).toBe(3);
    expect(adultAllowed.activeReadingSessions.map((s) => s.sessionId)).toEqual(
      expect.arrayContaining([
        'rs-safe',
        'rs-adult',
        'rs-adult-unlabeled-id',
        'rs-adult-unlabeled-path',
      ]),
    );
  });

  it('projects custom world tables at causal asOfStoryTime and strips adult tables/rows when !allowAdult', () => {
    const homeDir = setupFreshHome('r16-custom-tables');
    const { projectId } = writeDualTrackProject(homeDir, 'tables-book', 'public_serialized');

    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'sys-ledger',
        name: '灵石账本',
        category: 'inventory_ledger',
        mode: 'singleton_kv',
        columns: [
          { key: 'id', label: 'ID', type: 'text', defaultValue: 'main' },
          { key: 'gold', label: '灵石', type: 'currency', min: 0, max: 1000, defaultValue: 0 },
          { key: 'note', label: '备注', type: 'text', defaultValue: '' },
        ],
      },
      [{ rowKey: 'main', values: { id: 'main', gold: 50, note: '初始储备' } }],
    );
    mutateCustomWorldTable({
      projectId,
      tableId: 'sys-ledger',
      storyTime: 100,
      op: { op: 'set', rowKey: 'main', column: 'gold', value: 120 },
    });
    mutateCustomWorldTable({
      projectId,
      tableId: 'sys-ledger',
      storyTime: 300,
      op: [
        { op: 'set', rowKey: 'main', column: 'gold', value: 999 },
        {
          op: 'set',
          rowKey: 'main',
          column: 'note',
          value: '未来暴富 <!-- ADULT_ONLY -->成人注记<!-- /ADULT_ONLY -->',
        },
      ],
    });
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'adult-affection',
        name: '[adult_only] 成人亲密表',
        category: 'system_panel',
        mode: 'singleton_kv',
        columns: [{ key: 'id', label: 'ID', type: 'text', defaultValue: 'r1' }],
      },
      [{ rowKey: 'r1', values: { id: 'r1' } }],
    );

    const asOf100 = summarizeCustomWorldTablesForRadar(projectId, {
      atStoryTime: 100,
      allowAdult: false,
    });
    expect(asOf100.tableCount).toBe(1);
    expect(asOf100.tables.map((t) => t.tableId)).toEqual(['sys-ledger']);
    expect(asOf100.tables[0].compactPreview).toContain('120');
    expect(asOf100.tables[0].compactPreview).not.toContain('999');
    expect(asOf100.promptText).not.toContain('成人亲密表');

    const latestAllAges = summarizeCustomWorldTablesForRadar(projectId, { allowAdult: false });
    expect(latestAllAges.tables[0].compactPreview).toContain('999');
    expect(latestAllAges.tables[0].compactPreview).not.toContain('成人注记');
    expect(latestAllAges.tableCount).toBe(1);

    // [NIT-2] Filter adult tables BEFORE maxTables slicing so visible tables beyond index 12 backfill cleanly
    for (let i = 1; i <= 12; i += 1) {
      upsertCustomWorldTable(
        projectId,
        {
          tableId: `vis-${String(i).padStart(2, '0')}`,
          name: `公开表-${i}`,
          category: 'system_panel',
          mode: 'singleton_kv',
          columns: [{ key: 'id', label: 'ID', type: 'text', defaultValue: 'r1' }],
        },
        [{ rowKey: 'r1', values: { id: 'r1' } }],
      );
    }
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'aa-adult-first',
        name: '[adult_only] 靠前成人表',
        category: 'system_panel',
        mode: 'singleton_kv',
        columns: [{ key: 'id', label: 'ID', type: 'text', defaultValue: 'r1' }],
      },
      [{ rowKey: 'r1', values: { id: 'r1' } }],
    );
    const backfilled = summarizeCustomWorldTablesForRadar(projectId, {
      maxTables: 12,
      allowAdult: false,
    });
    expect(backfilled.tables).toHaveLength(12);
    expect(backfilled.tableCount).toBe(13);
    expect(backfilled.tables.every((t) => !t.name.includes('成人'))).toBe(true);
  });
});

describe('Round 16 Macro P1-2: characterGraph:getDualTrackSnapshot sender binding and dual-track isolation', () => {
  it('enforces assertSenderBoundToProject on characterGraph:getDualTrackSnapshot IPC handler', async () => {
    const homeDir = setupFreshHome('r16-cg-sender');
    const projA = writeDualTrackProject(homeDir, 'proj-a', 'public_serialized');
    const projB = writeDualTrackProject(homeDir, 'proj-b', 'public_serialized');

    registerShowcaseSenderProjectResolver((senderId) =>
      senderId === 801 ? projA.projectDir : undefined,
    );
    const dispose = registerCharacterGraphIpc({
      getMainWindow: () => null,
      rendererDocumentUrl: 'file:///index.html',
    });
    try {
      const handler = state.handlers.get(WORLD_SIM_V2_IPC_CHANNELS.getDualTrackSnapshot)!;
      expect(handler).toBeTypeOf('function');

      await expect(handler(makeMainEvent(801), { projectPath: projB.projectDir })).rejects.toThrow(
        'cross-project access denied',
      );

      const okRes = (await handler(makeMainEvent(801), { projectPath: projA.projectDir })) as {
        ok: boolean;
      };
      expect(okRes.ok).toBe(true);
    } finally {
      dispose();
    }
  });

  it('strips adult character cards, orphan edges, clocks, sim edges/patches, and adult text when !allowAdult', () => {
    const homeDir = setupFreshHome('r16-cg-dualtrack');
    const cards: AssetCard[] = [
      {
        id: 'char-a',
        type: 'character',
        name: '林夜',
        summary: '主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-b',
        type: 'character',
        name: '苏晴',
        summary: '搭档',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '夜魅',
        summary: '成人线角色',
        tags: ['R18'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    const { projectDir, projectId } = writeDualTrackProject(
      homeDir,
      'cg-book',
      'public_serialized',
      {
        asset_cards: cards,
        relationship_graph: {
          version: 1,
          nodes: [
            { id: 'n-a', assetCardId: 'char-a', label: '林夜', type: 'character', locked: false },
            { id: 'n-b', assetCardId: 'char-b', label: '苏晴', type: 'character', locked: false },
            {
              id: 'n-r18',
              assetCardId: 'char-r18',
              label: '夜魅',
              type: 'character',
              locked: false,
            },
          ],
          edges: [
            {
              id: 'e-ab',
              from: 'n-a',
              to: 'n-b',
              relationType: 'alliance',
              label: '公开同盟 <!-- ADULT_ONLY -->私密补充<!-- /ADULT_ONLY -->',
              visibility: 'public',
              actuality: 'established',
              assertionKind: 'objective',
              locked: false,
              sourceRefs: [],
            },
            {
              id: 'e-ar18',
              from: 'n-a',
              to: 'n-r18',
              relationType: 'romance',
              label: '成人羁绊',
              visibility: 'public',
              actuality: 'established',
              assertionKind: 'objective',
              locked: false,
              sourceRefs: [],
            },
          ],
        },
      },
    );

    const now = new Date().toISOString();
    upsertActorAgendaClock({
      clockId: 'clk-r18',
      projectId,
      actorId: 'char-r18',
      actorName: '夜魅',
      tier: 'A',
      agendaTitle: '成人密谋',
      publicStance: '中立',
      privateScheme: '成人线计划',
      unmannedOutcome: '触发成人结局',
      steps: [
        {
          stepId: 'st-1',
          order: 1,
          title: '步骤1',
          status: 'pending',
          defaultUnmannedAction: '推进',
          triggerCondition: {},
        },
      ],
      flipThreshold: { currentPressure: 50, triggered: false, ruleSummary: '压力达标' },
      activeSuperiorityChips: [],
      recentMoves: [
        {
          moveId: 'mv-r18',
          simTickId: 't-1',
          interactionKind: 'step_advance',
          summary: '暗中接触',
          createdAt: now,
          involvedActorIds: ['char-r18'],
        },
      ],
      authorOverride: 'none',
      origin: 'auto_sim_tick',
      updatedAt: now,
    });
    upsertActorAgendaClock({
      clockId: 'clk-b',
      projectId,
      actorId: 'char-b',
      actorName: '苏晴',
      tier: 'S',
      agendaTitle: '调查古钟塔',
      publicStance: '盟友',
      privateScheme: '寻找钥匙',
      unmannedOutcome: '独行探塔',
      steps: [
        {
          stepId: 'st-1',
          order: 1,
          title: '步骤1',
          status: 'pending',
          defaultUnmannedAction: '推进',
          triggerCondition: {},
        },
      ],
      flipThreshold: { currentPressure: 30, triggered: false, ruleSummary: '常规' },
      activeSuperiorityChips: [],
      recentMoves: [
        {
          moveId: 'mv-safe',
          simTickId: 't-1',
          interactionKind: 'step_advance',
          asOfEpisodeId: 'ep-1',
          summary: '公开调查 <!-- ADULT_ONLY -->隐秘句<!-- /ADULT_ONLY -->',
          createdAt: now,
          involvedActorIds: ['char-b'],
        },
        {
          moveId: 'mv-adult',
          simTickId: 't-1',
          interactionKind: 'step_advance',
          asOfEpisodeId: 'ep-12-5',
          summary: '成人间章行动',
          createdAt: now,
          involvedActorIds: ['char-b'],
        },
      ],
      authorOverride: 'none',
      origin: 'auto_sim_tick',
      updatedAt: now,
    });
    commitSimTick({
      projectId,
      tickId: 'tick-1',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 2, blockedCount: 0, warningCount: 0, safetyAnchorSaved: false },
      createdAt: now,
      edges: [
        {
          simEdgeId: 'se-r18',
          projectId,
          simTickId: 'tick-1',
          fromActorId: 'char-a',
          toActorId: 'char-r18',
          track: 'history',
          relationType: 'secret_ally',
          summary: '与成人角色密约',
          status: 'active',
          asOfEpisodeId: 'ep-1',
          createdAt: now,
        },
        {
          simEdgeId: 'se-ab',
          projectId,
          simTickId: 'tick-1',
          fromActorId: 'char-b',
          toActorId: 'char-a',
          track: 'history',
          relationType: 'betrayal',
          summary: '背刺计划 <!-- ADULT_ONLY -->成人密语<!-- /ADULT_ONLY -->',
          status: 'active',
          asOfEpisodeId: 'ep-1',
          createdAt: now,
        },
      ],
      patches: [
        {
          simPatchId: 'sp-r18',
          projectId,
          simTickId: 'tick-1',
          subjectId: 'char-r18',
          axis: 'relational',
          fieldKey: '/rel/char-a',
          value: { toActorId: 'char-a', relationType: 'lover', summary: '成人补丁' },
          summary: '成人关系暗流',
          status: 'active',
          storyTime: 100,
          asOfEpisodeId: 'ep-1',
          createdAt: now,
        },
      ],
    });

    const res = readDualTrackCharacterGraphSnapshot({
      projectPath: projectDir,
      viewMode: 'observer_belief_diff',
      observerId: 'char-a',
      includeUndercurrent: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok || !res.snapshot) return;
    const snap = res.snapshot;
    expect(snap.nodes.map((n) => n.actorId)).not.toContain('char-r18');
    expect(snap.availableEpisodeIds).not.toContain('ep-12-5');
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('char-r18');
    expect(serialized).not.toContain('夜魅');
    expect(serialized).not.toContain('私密补充');
    expect(serialized).not.toContain('隐秘句');
    expect(serialized).not.toContain('成人间章行动');
    expect(serialized).not.toContain('成人密语');
    expect(
      snap.actualEdges.some((e) => e.fromActorId === 'char-b' && e.toActorId === 'char-a'),
    ).toBe(true);

    // [NIT-1] Dropping a pruned dramaticDiscrepancy strips dangling discrepancyId from retained edges
    const ctx = openDualTrackGraphContext({
      projectPath: projectDir,
      viewMode: 'actual_with_undercurrent',
    });
    const prunedOut = sanitizeDualTrackSnapshotOutputsForTrack(ctx, {
      nodes: [
        { actorId: 'char-a', name: '林夜', hasActiveClock: false },
        { actorId: 'char-b', name: '苏晴', hasActiveClock: false },
      ],
      actualEdges: [
        {
          edgeId: 'e1',
          fromActorId: 'char-a',
          toActorId: 'char-b',
          track: 'history',
          relationType: 'alliance',
          polarity: 'positive',
          displayOrigin: 'derived',
          summary: '公开盟友',
          discrepancyId: 'disc-dropped',
        },
      ],
      beliefEdges: [],
      dramaticDiscrepancies: [
        {
          discrepancyId: 'disc-dropped',
          fromActorId: 'char-a',
          toActorId: 'char-b',
          kind: 'secret_maneuver',
          badgeLabel: '暗度陈仓',
          actualRelationSummary: '[adult_only] 纯成人摘要',
          perceivedRelationSummary: '公开摘要',
          displayOrigin: 'undercurrent',
          severity: 'critical',
        },
      ],
    });
    expect(prunedOut.dramaticDiscrepancies).toHaveLength(0);
    expect(prunedOut.actualEdges[0].discrepancyId).toBeUndefined();
  });
});

describe('Round 16 Macro P1-3: world:overview / slice-detail / subject-detail dual-track undercurrent isolation', () => {
  it('excludes adult slices/undercurrent patches, prunes effectiveEntries, and recalculates undercurrent counts when !allowAdult', async () => {
    const homeDir = setupFreshHome('r16-world-ipc');
    const { projectId } = writeDualTrackProject(homeDir, 'world-ipc-book', 'public_serialized');

    insertWorldSlice(
      projectId,
      { id: 'ep-1:10', storyTime: 10, title: '第一章状态', episodeId: 'ep-1' },
      [
        {
          subjectId: 'character:hero',
          path: '/status',
          op: 'replace',
          value: '健康',
          axis: 'physical',
        },
      ],
      [
        { id: 'character:hero', type: 'character', name: '主角', firstSeenStoryTime: 10 },
        { id: 'character:side', type: 'character', name: '配角', firstSeenStoryTime: 10 },
      ],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ep-12-5:20', storyTime: 20, title: '成人间章状态', episodeId: 'ep-12-5' },
      [
        {
          subjectId: 'character:hero',
          path: '/adult_mark',
          op: 'replace',
          value: '成人印记',
          axis: 'relational',
        },
      ],
      [],
      'derived',
    );

    const now = new Date().toISOString();
    commitSimTick({
      projectId,
      tickId: 'wtick-1',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 3, blockedCount: 0, warningCount: 0, safetyAnchorSaved: false },
      createdAt: now,
      patches: [
        {
          simPatchId: 'uc-safe-mixed',
          projectId,
          simTickId: 'wtick-1',
          subjectId: 'character:hero',
          axis: 'physical',
          fieldKey: '/status',
          value: '轻伤 <!-- ADULT_ONLY -->成人伤痕<!-- /ADULT_ONLY -->',
          summary: '暗流变化 <!-- ADULT_ONLY -->成人注记<!-- /ADULT_ONLY -->',
          status: 'active',
          storyTime: 10,
          asOfEpisodeId: 'ep-1',
          createdAt: now,
        },
        {
          simPatchId: 'uc-adult-only-side',
          projectId,
          simTickId: 'wtick-1',
          subjectId: 'character:side',
          axis: 'relational',
          fieldKey: '/secret',
          value: { rating_scope: 'adult_only', detail: '成人密事' },
          summary: '[adult_only] 成人暗流',
          status: 'active',
          storyTime: 10,
          asOfEpisodeId: 'ep-1',
          createdAt: now,
        },
        {
          simPatchId: 'uc-adult-ep',
          projectId,
          simTickId: 'wtick-1',
          subjectId: 'character:hero',
          axis: 'relational',
          fieldKey: '/bond',
          value: '成人间章羁绊',
          summary: '来自成人间章',
          status: 'active',
          storyTime: 20,
          asOfEpisodeId: 'ep-12-5',
          createdAt: now,
        },
      ],
    });

    registerWorldIpc();
    const event = makeMainEvent(901);
    const overviewHandler = state.handlers.get('world:overview')!;
    const sliceDetailHandler = state.handlers.get('world:slice-detail')!;
    const subjectDetailHandler = state.handlers.get('world:subject-detail')!;

    // world:overview
    const overview = (await overviewHandler(event, { projectId })) as WorldOverview;
    expect(overview.anchors.map((a) => a.t)).toEqual([10]);
    expect(overview.activeUndercurrentCount).toBe(1);
    expect(overview.subjects.find((s) => s.id === 'character:hero')?.hasActiveUndercurrent).toBe(
      true,
    );
    expect(
      overview.subjects.find((s) => s.id === 'character:side')?.hasActiveUndercurrent,
    ).toBeUndefined();
    expect(JSON.stringify(overview)).not.toContain('成人');

    // world:slice-detail at t=10
    const slice10 = (await sliceDetailHandler(event, { projectId, t: 10 })) as WorldSliceDetail;
    expect(slice10.anchor.undercurrentPatchCount).toBe(1);
    expect(slice10.groups.map((g) => g.subject.id)).toEqual(['character:hero']);
    const heroGroup = slice10.groups[0];
    // [P2-1] Subject header stats in slice-detail MUST exclude adult slice ep-12-5:20 patches
    expect(heroGroup.subject).toMatchObject({
      patchCount: 1,
      lastStoryTime: 10,
      axes: ['physical'],
    });
    expect(heroGroup.undercurrentPatches).toHaveLength(1);
    expect(JSON.stringify(heroGroup.undercurrentPatches)).not.toContain('成人伤痕');
    expect(JSON.stringify(heroGroup.effectiveEntries)).not.toContain('成人伤痕');
    expect(JSON.stringify(heroGroup.effectiveEntries)).toContain('轻伤');

    // world:slice-detail at t=20 (adult-only slice & undercurrent)
    const slice20 = (await sliceDetailHandler(event, { projectId, t: 20 })) as WorldSliceDetail;
    expect(slice20.groups).toEqual([]);
    expect(slice20.anchor.patchCount).toBe(0);
    expect(slice20.anchor.undercurrentPatchCount).toBeUndefined();

    // world:subject-detail
    const subjectHero = (await subjectDetailHandler(event, {
      projectId,
      subjectId: 'character:hero',
    })) as WorldSubjectDetail;
    expect(subjectHero.patches.map((p) => p.sliceId)).toEqual(['ep-1:10']);
    expect(subjectHero.undercurrentPatches?.map((p) => p.simPatchId)).toEqual(['uc-safe-mixed']);
    expect(JSON.stringify(subjectHero)).not.toContain('成人伤痕');
    expect(JSON.stringify(subjectHero)).not.toContain('成人印记');
    expect(JSON.stringify(subjectHero)).not.toContain('成人间章羁绊');
  });

  it('[P2-1] excludes patch-level adult entries inside mainline slices from world:overview and slice-detail subject stats', async () => {
    const homeDir = setupFreshHome('r16-world-mainline-patch');
    const { projectId } = writeDualTrackProject(
      homeDir,
      'mainline-patch-book',
      'public_serialized',
    );

    // Only a mainline slice exists (no adult slice!), but it holds 1 safe patch + 1 patch-level adult entry
    insertWorldSlice(
      projectId,
      { id: 'ep-1:10', storyTime: 10, title: '主线切片', episodeId: 'ep-1' },
      [
        {
          subjectId: 'character:hero',
          path: '/status',
          op: 'replace',
          value: '正常',
          axis: 'physical',
        },
        {
          subjectId: 'character:hero',
          path: '/secret',
          op: 'replace',
          value: { rating_scope: 'adult_only', detail: '主线内成人条目' },
          axis: 'relational',
        },
      ],
      [{ id: 'character:hero', type: 'character', name: '主角', firstSeenStoryTime: 10 }],
      'derived',
    );

    registerWorldIpc();
    const event = makeMainEvent(902);
    const overview = (await state.handlers.get('world:overview')!(event, {
      projectId,
    })) as WorldOverview;
    expect(overview.patchTotal).toBe(1);
    expect(overview.anchors[0]).toMatchObject({ t: 10, patchCount: 1 });
    expect(overview.subjects.find((s) => s.id === 'character:hero')).toMatchObject({
      patchCount: 1,
      lastStoryTime: 10,
      axes: ['physical'],
    });

    const slice10 = (await state.handlers.get('world:slice-detail')!(event, {
      projectId,
      t: 10,
    })) as WorldSliceDetail;
    expect(slice10.anchor.patchCount).toBe(1);
    expect(slice10.groups[0].subject).toMatchObject({
      patchCount: 1,
      lastStoryTime: 10,
      axes: ['physical'],
    });
    expect(slice10.groups[0].patches).toHaveLength(1);
  });
});
