import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  DEEP_INQUIRY_CHANNELS,
  WORKSPACE_DIRECTORY_NAME,
  type DeepInquiryDetailResult,
  type DeepInquiryListResult,
  type DeepReadingDetailResult,
  type DeepReadingListResult,
} from '@closure/shared-contracts';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '@closure/desktop-agent';

const ipcState = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>(),
  removed: [] as string[],
  registryStateRootOverride: null as string | null,
}));

vi.mock('@closure/storage-engine/db/registryStateRoot', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/storage-engine/db/registryStateRoot')>();
  return {
    ...actual,
    resolveRegistryStateRoot: () =>
      ipcState.registryStateRootOverride ?? actual.resolveRegistryStateRoot(),
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: {
    handle: (
      ch: string,
      fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>,
    ) => {
      ipcState.handlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      ipcState.handlers.delete(ch);
      ipcState.removed.push(ch);
    },
    on: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

const mockCustomTables = vi.hoisted(() => ({
  listCalls: [] as Array<{
    projectId: string;
    opts?: { allowAdult?: boolean; adultSubjectIds?: ReadonlySet<string> };
  }>,
  getCalls: [] as Array<{
    projectId: string;
    tableId: string;
    opts?: { allowAdult?: boolean; adultSubjectIds?: ReadonlySet<string> };
  }>,
  tables: [] as Array<{
    tableId: string;
    name: string;
    category: string;
    ownerSubjectId?: string;
    adultOnly?: boolean;
    rowValue: string;
  }>,
}));

vi.mock('@closure/storage-engine/db/worldCustomTablesRepository', () => ({
  listCustomWorldTables: (
    projectId: string,
    opts?: { allowAdult?: boolean; adultSubjectIds?: ReadonlySet<string> },
  ) => {
    mockCustomTables.listCalls.push({ projectId, opts });
    const allowAdult = opts?.allowAdult !== false;
    return mockCustomTables.tables
      .filter((t) => {
        if (allowAdult) return true;
        if (t.adultOnly) return false;
        if (t.ownerSubjectId && opts?.adultSubjectIds?.has(t.ownerSubjectId)) return false;
        return true;
      })
      .map((t) => ({
        tableId: t.tableId,
        def: {
          tableId: t.tableId,
          name: t.name,
          category: t.category,
          mode: 'ledger',
          promptTier: 'core',
          ...(t.ownerSubjectId ? { ownerSubjectId: t.ownerSubjectId } : {}),
          columns: [],
          invariants: [],
          updatedAt: '2026-11-27T00:00:00.000Z',
        },
        rowCount: 1,
        deltaCount: 0,
        updatedAt: '2026-11-27T00:00:00.000Z',
        latestStoryTime: null,
      }));
  },
  getCustomWorldTable: (
    projectId: string,
    tableId: string,
    opts?: { allowAdult?: boolean; adultSubjectIds?: ReadonlySet<string> },
  ) => {
    mockCustomTables.getCalls.push({ projectId, tableId, opts });
    const allowAdult = opts?.allowAdult !== false;
    const found = mockCustomTables.tables.find((t) => t.tableId === tableId);
    if (!found) return null;
    if (
      !allowAdult &&
      (found.adultOnly ||
        (found.ownerSubjectId && opts?.adultSubjectIds?.has(found.ownerSubjectId)))
    ) {
      return null;
    }
    return {
      projectId,
      tableId: found.tableId,
      def: {
        tableId: found.tableId,
        name: found.name,
        category: found.category,
        mode: 'ledger',
        promptTier: 'core',
        ...(found.ownerSubjectId ? { ownerSubjectId: found.ownerSubjectId } : {}),
        columns: [],
        invariants: [],
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
      rows: [{ rowKey: 'row-1', values: { note: found.rowValue } }],
      recentDeltas: [],
      updatedAt: '2026-11-27T00:00:00.000Z',
    };
  },
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getProject: () => null,
  listProjects: () => [],
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { isDbOpen, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { registerDeepInquiryIpc, unregisterDeepInquiryIpc } from '../../main/ipc/deepInquiryIpc';
import {
  deepInquiryReadHandler,
  deepInquiryStartHandler,
} from '../../main/ipc/toolHandlers/deepInquiryHandlers';
import {
  collectDeepInquiryAdultScope,
  createInquiryRun,
  getInquiryRunDetail,
  listInquiryRuns,
  matchesAdultMaterialRef,
  waitForInquiryRunIdle,
} from '../../main/runtime/deepInquiry/inquiryGraphV20';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  getDeepReadingDetail,
  listDeepReadingSessions,
} from '../../main/runtime/deepInquiry/readingEngine';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  resolveInquiryDbPath,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempDir(prefix: string, allow = true): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  if (allow) allowPath(dir);
  return dir;
}

function makeShowcaseSandboxDir(): string {
  const parent = makeTempDir('closure-showcase-parent-', false);
  const sandbox = path.join(parent, 'showcase-sandbox', 'magical-girl-rice-shower');
  mkdirSync(sandbox, { recursive: true });
  allowPath(sandbox);
  tempDirs.push(sandbox);
  return sandbox;
}

function makeMainFrameEvent(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 42, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function writeProjectBookProfile(
  projectDir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  extra?: {
    chapterOverrides?: Record<
      string,
      { distributionMode: 'public_serialized' | 'internal_unlocked' }
    >;
    assetCards?: unknown[];
    cardSchema?: Record<string, unknown>;
  },
): void {
  const settingsDir = path.join(projectDir, 'settings');
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    path.join(settingsDir, 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
  if (extra?.chapterOverrides) {
    writeFileSync(
      path.join(settingsDir, 'chapter-rule-overrides.json'),
      JSON.stringify(extra.chapterOverrides, null, 2),
      'utf8',
    );
  }
  if (extra?.cardSchema) {
    const schemaPath = path.join(projectDir, CARD_SCHEMA_RELATIVE_PATH);
    mkdirSync(path.dirname(schemaPath), { recursive: true });
    writeFileSync(schemaPath, yaml.stringify(extra.cardSchema), 'utf8');
  }
  const doc = createEmptyProjectDocument('双轨测试作品', 'novel') as unknown as Record<
    string,
    unknown
  >;
  (doc.meta as Record<string, unknown>).project_id = 'proj-dual-01';
  doc.novel = {
    ...((doc.novel as Record<string, unknown> | undefined) ?? {}),
    chapters: [
      {
        id: 'ch-public',
        title: '第一章 晨雾',
        sort_order: 1,
        episodeRefs: ['ep-public'],
        sections: [],
      },
      {
        id: 'ch-adult',
        title: '第二章 暗夜私约',
        sort_order: 2,
        episodeRefs: ['ep-adult'],
        sections: [],
      },
    ],
  };
  doc.episode_outlines = [
    {
      id: 'ep-public',
      index: 1,
      title: '公开集',
      character_progressions: [],
      emotional_beats: [],
      pacing_beats: [],
      foreshadowing: [],
      status: 'planned',
    },
    {
      id: 'ep-adult',
      index: 2,
      title: '成人集',
      character_progressions: [],
      emotional_beats: [],
      pacing_beats: [],
      foreshadowing: [],
      status: 'planned',
    },
  ];
  doc.asset_cards = extra?.assetCards ?? [];
  saveProject(projectDir, doc as never);
}

afterEach(() => {
  unregisterDeepInquiryIpc();
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
  mockCustomTables.listCalls.length = 0;
  mockCustomTables.getCalls.length = 0;
  mockCustomTables.tables.length = 0;
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp lock race.
    }
  }
});

describe('Round 22 DeepInquiry Sandbox Zero-Write, Effect Evidence & Dual-Track Isolation', () => {
  it('P1-1: blocks 00000 showcase sandbox & unwritable paths in deepInquiryStartHandler/createInquiryRun and emits effectApplied on success', async () => {
    const driverCalls = vi.fn();
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        driverCalls(input);
        return {
          text: JSON.stringify({ subtasks: [] }),
          inputTokens: 10,
          outputTokens: 10,
          totalTokens: 20,
          modelLabel: 'mock',
          supportsVision: false,
        };
      },
    });

    const showcaseDir = makeShowcaseSandboxDir();
    await expect(
      deepInquiryStartHandler({
        params: { rootQuestion: '示范书越权推演' },
        projectDir: showcaseDir,
        sessionId: 'sess-00000',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');

    await expect(
      createInquiryRun({
        projectPath: showcaseDir,
        rootQuestion: '示范书直调建库',
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');

    expect(hasInquiryDbOnDisk(showcaseDir)).toBe(false);
    expect(existsSync(path.join(showcaseDir, WORKSPACE_DIRECTORY_NAME, 'inquiry'))).toBe(false);
    expect(driverCalls).not.toHaveBeenCalled();

    const unwritableDir = makeTempDir('closure-unwritable-', false);
    await expect(
      createInquiryRun({
        projectPath: unwritableDir,
        rootQuestion: '越界路径建库',
      }),
    ).rejects.toThrow(/Path outside writable scope/i);
    expect(hasInquiryDbOnDisk(unwritableDir)).toBe(false);

    const normalDir = makeTempDir('closure-start-ok-');
    const invalidRes = await deepInquiryStartHandler({
      params: { rootQuestion: '' },
      projectDir: normalDir,
      sessionId: 'sess-normal',
      abort: new AbortController().signal,
    });
    expect((invalidRes.metadata as { ok: boolean }).ok).toBe(false);
    expect(invalidRes.effectEvidence).toBeUndefined();

    const okRes = await deepInquiryStartHandler({
      params: {
        rootQuestion: '测试正常推演启动回执',
        scalePreset: 'light',
        depth: 1,
        sisterParallel: 1,
      },
      projectDir: normalDir,
      sessionId: 'sess-normal',
      abort: new AbortController().signal,
    });
    expect((okRes.metadata as { ok: boolean }).ok).toBe(true);
    expect(okRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'deep_inquiry_start',
    });
    const runId = (okRes.metadata as { runId: string }).runId;
    await waitForInquiryRunIdle(normalDir, runId);
  });

  it('P1-2: 4 read IPCs & runtime readers create zero inquiry.sqlite/WAL/SHM on clean projects and 00000 sandbox, and getInquiryRunDetail performs zero writes on existing DB', async () => {
    registerDeepInquiryIpc();
    const mainEvent = makeMainFrameEvent();

    for (const dir of [makeTempDir('closure-clean-read-'), makeShowcaseSandboxDir()]) {
      const listRunsRes = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.listRuns)!(mainEvent, {
        projectPath: dir,
      })) as DeepInquiryListResult;
      expect(listRunsRes).toEqual({ ok: true, runs: [] });

      const detailRunRes = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.getRunDetail)!(
        mainEvent,
        { projectPath: dir, runId: 'inq-missing-1' },
      )) as DeepInquiryDetailResult;
      expect(detailRunRes.ok).toBe(false);

      const listReadRes = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.listReadingSessions)!(
        mainEvent,
        { projectPath: dir },
      )) as DeepReadingListResult;
      expect(listReadRes).toEqual({ ok: true, sessions: [] });

      const detailReadRes = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.getReadingDetail)!(
        mainEvent,
        { projectPath: dir, sessionId: 'read-missing-1' },
      )) as DeepReadingDetailResult;
      expect(detailReadRes.ok).toBe(false);

      expect(hasInquiryDbOnDisk(dir)).toBe(false);
      expect(existsSync(path.join(dir, WORKSPACE_DIRECTORY_NAME, 'inquiry'))).toBe(false);
    }

    // Pre-existing DB in a normal project with an unverified source citation + narrative report:
    // getInquiryRunDetail MUST enrich sources in-memory ONLY (zero DB writes, zero REPORT.md writes).
    const seededDir = makeTempDir('closure-readonly-detail-');
    const derivedDir = path.join(seededDir, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'lore-source.md'),
      '# 城邦律法考\n[印刷 p.3]\n城邦议会规定凡未获许可之炼金炉不得入城。\n',
      'utf8',
    );
    const store = getDeepInquiryStore(seededDir);
    store.insertRun({
      summary: {
        runId: 'inq-ro-1',
        projectPath: seededDir,
        slug: '20261127-ro',
        mode: 'research',
        title: '只读零写盘验证',
        rootQuestion: '城邦律法如何约束炼金炉？',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 120,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/20261127-ro',
        createdAtMs: 1000,
        updatedAtMs: 1000,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.updateRun('inq-ro-1', {
      narrativeReportMarkdown: '# 总报告\n城邦律法考正文。',
      auditReportMarkdown: '# 原始审计报告',
    });
    store.upsertSource('inq-ro-1', {
      citationId: 'cit-1',
      docId: 'lore-source',
      docTitle: 'mat-raw-001',
      quoteExcerpt: '城邦议会规定凡未获许可之炼金炉不得入城。',
      verifyStatus: 'no_document',
      claimedPage: 3,
    });
    closeAllDeepInquiryStores();

    const dbPath = resolveInquiryDbPath(seededDir);
    const dbHashBefore = sha256(dbPath);
    const walPath = `${dbPath}-wal`;
    const reportDiskPath = path.join(seededDir, 'research', '20261127-ro', 'REPORT.md');
    expect(existsSync(reportDiskPath)).toBe(false);

    const detail = getInquiryRunDetail({ projectPath: seededDir, runId: 'inq-ro-1' });
    expect(detail.ok).toBe(true);
    expect(detail.sources[0]?.docTitle).not.toBe('mat-raw-001');
    expect(detail.sources[0]?.verifyStatus).not.toBe('no_document');
    expect(sha256(dbPath)).toBe(dbHashBefore);
    // SQLite WAL reader protocol may touch a 0-byte -wal file, but ZERO WAL frames or DB rows may be written.
    expect(existsSync(walPath) ? statSync(walPath).size : 0).toBe(0);
    expect(existsSync(reportDiskPath)).toBe(false);
    // Confirm the stored SQLite source row and audit report were NOT mutated on disk
    const verifyStore = getDeepInquiryStore(seededDir, { reconcileOrphansOnOpen: false });
    expect(verifyStore.listSources('inq-ro-1')[0]?.verifyStatus).toBe('no_document');
    expect(verifyStore.listSources('inq-ro-1')[0]?.docTitle).toBe('mat-raw-001');
    expect(verifyStore.getRunReports('inq-ro-1').auditReportMarkdown).toBe('# 原始审计报告');
  });

  it('P1-3a: world-sandbox excludes adult character cards (including card-schema adultOnly) and passes { allowAdult, adultSubjectIds } to custom world tables', async () => {
    const projectDir = makeTempDir('closure-sandbox-dualtrack-');
    writeProjectBookProfile(projectDir, 'public_serialized', {
      cardSchema: {
        customCategories: [
          { id: 'secret_adult_cat', label: '成人私密档案', baseType: 'character', adultOnly: true },
        ],
      },
      assetCards: [
        {
          id: 'char-public-1',
          type: 'character',
          name: '沈清漪',
          status: 'active',
          tier: 'core',
          summary: '守城书记官',
        },
        {
          id: 'char-public-2',
          type: 'character',
          name: '周砚',
          status: 'active',
          tier: 'core',
          summary: '港务督察',
        },
        {
          id: 'char-adult-schema',
          type: 'character',
          name: '红绡夫人',
          status: 'active',
          tier: 'core',
          customCategory: 'secret_adult_cat',
          summary: 'SCHEMA_ADULT_CHARACTER_SECRET',
        },
        {
          id: 'char-adult-tag',
          type: 'character',
          name: '夜魅',
          status: 'active',
          tier: 'core',
          tags: ['r18'],
          summary: 'TAG_ADULT_CHARACTER_SECRET',
        },
      ],
    });

    mockCustomTables.tables.push(
      {
        tableId: 'tbl-public',
        name: '港务税率表',
        category: 'economy',
        rowValue: 'PUBLIC_TAX_RATE_15',
      },
      {
        tableId: 'tbl-adult-flag',
        name: '里界密录表',
        category: 'custom',
        adultOnly: true,
        rowValue: 'ADULT_TABLE_LEAK_1',
      },
      {
        tableId: 'tbl-adult-owner',
        name: '红绡私账',
        category: 'custom',
        ownerSubjectId: 'char-adult-schema',
        rowValue: 'ADULT_OWNER_TABLE_LEAK_2',
      },
    );

    const seenPrompts: string[] = [];
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        seenPrompts.push(`${input.systemPrompt}\n${input.userPrompt}`);
        if (input.role === 'research') {
          return {
            text: '```json\n{"privateMonologue":"暗算","publicAction":"巡视港口","covertMove":"核查税簿","summary":"推进"}\n```',
            inputTokens: 50,
            outputTokens: 50,
            totalTokens: 100,
            modelLabel: 'mock:actor',
            supportsVision: false,
          };
        }
        return {
          text: '```json\n{"roundSummary":"回合收敛","exposedPublicFacts":[],"delayedRipples":[],"edgeChanges":[],"clockUpdates":[]}\n```',
          inputTokens: 50,
          outputTokens: 50,
          totalTokens: 100,
          modelLabel: 'mock:referee',
          supportsVision: false,
        };
      },
    });

    const created = await createInquiryRun({
      projectPath: projectDir,
      scenarioId: 'world-sandbox',
      rootQuestion: '灰霜港税制冲突沙盘推演',
      worldSandbox: {
        sandboxPreset: 'multi-actor-sandbox',
        rounds: 2,
        actorIds: ['char-public-1', 'char-public-2', 'char-adult-schema', 'char-adult-tag'],
      },
    });
    expect(created.ok).toBe(true);
    await waitForInquiryRunIdle(projectDir, created.run!.runId);

    const joined = seenPrompts.join('\n---\n');
    expect(joined).toContain('沈清漪');
    expect(joined).toContain('PUBLIC_TAX_RATE_15');
    expect(joined).not.toContain('红绡夫人');
    expect(joined).not.toContain('夜魅');
    expect(joined).not.toContain('SCHEMA_ADULT_CHARACTER_SECRET');
    expect(joined).not.toContain('TAG_ADULT_CHARACTER_SECRET');
    expect(joined).not.toContain('ADULT_TABLE_LEAK_1');
    expect(joined).not.toContain('ADULT_OWNER_TABLE_LEAK_2');

    expect(mockCustomTables.listCalls.length).toBeGreaterThan(0);
    for (const call of mockCustomTables.listCalls) {
      expect(call.opts?.allowAdult).toBe(false);
      expect(call.opts?.adultSubjectIds?.has('char-adult-schema')).toBe(true);
      expect(call.opts?.adultSubjectIds?.has('char-adult-tag')).toBe(true);
    }
    for (const call of mockCustomTables.getCalls) {
      expect(call.opts?.allowAdult).toBe(false);
    }
  });

  it('P1-3b: 4 read IPCs and deep_inquiry_read enforce dual-track isolation (readContext-aware, zero-oracle) across public_serialized and dual_track_hybrid', async () => {
    registerDeepInquiryIpc();
    const mainEvent = makeMainFrameEvent();
    const projectDir = makeTempDir('closure-dualtrack-reads-');
    writeProjectBookProfile(projectDir, 'dual_track_hybrid', {
      chapterOverrides: {
        'ch-public': { distributionMode: 'public_serialized' },
        'ch-adult': { distributionMode: 'internal_unlocked' },
      },
      assetCards: [
        { id: 'card-pub', type: 'character', name: '林澄', status: 'active' },
        { id: 'card-r18', type: 'character', name: '绯樱', status: 'active', tags: ['r18'] },
      ],
    });

    const store = getDeepInquiryStore(projectDir);
    const mkRun = (
      runId: string,
      title: string,
      narrative: string,
      cfgExtra: Record<string, unknown> = {},
    ) => {
      store.insertRun({
        summary: {
          runId,
          projectPath: projectDir,
          slug: `20261127-${runId}`,
          mode: 'research',
          title,
          rootQuestion: `${title}问题`,
          genrePreset: 'worldbuilding-progressive',
          scalePreset: 'light',
          status: 'completed',
          currentPhase: 'report',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 100,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: `research/20261127-${runId}`,
          createdAtMs: 1000,
          updatedAtMs: 1000,
        },
        config: {
          depth: 1,
          sisterParallel: 1,
          materialDocIds: [],
          budget: { unlimitedCeiling: true },
          roleModels: {},
          ...cfgExtra,
        },
      });
      store.updateRun(runId, { narrativeReportMarkdown: narrative });
    };

    mkRun('run-clean', '公开推演', '# 公开推演正文\n普通航运线分析。', {
      asOfEpisodeId: 'ep-public',
    });
    mkRun(
      'run-adult-block',
      '含标记推演',
      '# 报告\n<adult_only>ADULT_SECRET_PAYLOAD</adult_only>',
      { asOfEpisodeId: 'ep-public' },
    );
    mkRun('run-adult-ep', '成人章推演', '# 成人章剧情推演', { asOfEpisodeId: 'ep-adult' });
    mkRun('run-adult-card', '成人卡视角推演', '# 角色视角推演', { povCharacterId: 'card-r18' });

    store.insertReadingSession({
      sessionId: 'read-clean',
      projectPath: projectDir,
      slug: '20261127-rc',
      title: '公开共读',
      docIds: ['materials/public-doc.md'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: 'reading/20261127-rc',
      createdAtMs: 1000,
      updatedAtMs: 1000,
    });
    store.insertReadingTurn(
      {
        turnId: 't-clean',
        sessionId: 'read-clean',
        actionKind: 'overview',
        notesMarkdown: '公开税制笔记',
        citations: [],
        createdAtMs: 1000,
      },
      1,
    );

    store.insertReadingSession({
      sessionId: 'read-adult',
      projectPath: projectDir,
      slug: '20261127-ra',
      title: '成人共读',
      docIds: ['materials/r18/secret.md'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: 'reading/20261127-ra',
      createdAtMs: 1000,
      updatedAtMs: 1000,
    });
    store.insertReadingTurn(
      {
        turnId: 't-adult',
        sessionId: 'read-adult',
        actionKind: 'overview',
        notesMarkdown: '<adult_only>ADULT_READING_SECRET</adult_only>',
        citations: [],
        createdAtMs: 1000,
      },
      1,
    );

    // Book-level IPCs on dual_track_hybrid without adult chapter context are Fail-Closed (!allowAdult)
    const listedRuns = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.listRuns)!(mainEvent, {
      projectPath: projectDir,
    })) as DeepInquiryListResult;
    expect(listedRuns.runs.map((r) => r.runId)).toEqual(['run-clean']);

    const missingDetail = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.getRunDetail)!(
      mainEvent,
      { projectPath: projectDir, runId: 'run-does-not-exist' },
    )) as DeepInquiryDetailResult;
    const blockedDetail = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.getRunDetail)!(
      mainEvent,
      { projectPath: projectDir, runId: 'run-adult-block' },
    )) as DeepInquiryDetailResult;
    expect(blockedDetail.ok).toBe(false);
    expect(blockedDetail.run).toBeUndefined();
    expect(blockedDetail.error?.replace('run-adult-block', 'X')).toBe(
      missingDetail.error?.replace('run-does-not-exist', 'X'),
    );

    const listedRead = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.listReadingSessions)!(
      mainEvent,
      { projectPath: projectDir },
    )) as DeepReadingListResult;
    expect(listedRead.sessions.map((s) => s.sessionId)).toEqual(['read-clean']);

    const blockedRead = (await ipcState.handlers.get(DEEP_INQUIRY_CHANNELS.getReadingDetail)!(
      mainEvent,
      { projectPath: projectDir, sessionId: 'read-adult' },
    )) as DeepReadingDetailResult;
    expect(blockedRead.ok).toBe(false);
    expect(blockedRead.session).toBeUndefined();

    // deep_inquiry_read with public chapter readContext: denies adult runs with zero oracle!
    const publicReadCtx = {
      target: { chapterId: 'ch-public', episodeId: 'ep-public' },
    } as unknown as Parameters<typeof deepInquiryReadHandler>[0]['readContext'];
    const adultReadCtx = {
      target: { chapterId: 'ch-adult', episodeId: 'ep-adult' },
    } as unknown as Parameters<typeof deepInquiryReadHandler>[0]['readContext'];

    for (const restrictedId of ['run-adult-block', 'run-adult-ep', 'run-adult-card']) {
      const denied = await deepInquiryReadHandler({
        params: { runId: restrictedId },
        projectDir,
        sessionId: 'sess-pub',
        readContext: publicReadCtx,
        abort: new AbortController().signal,
      });
      expect((denied.metadata as { ok: boolean }).ok).toBe(false);
      expect(denied.output).not.toContain('ADULT_SECRET_PAYLOAD');
      expect(denied.output).toBe(`未找到深度推演运行：${restrictedId}`);
    }

    // Same deep_inquiry_read under authorized adult chapter readContext: succeeds!
    const allowed = await deepInquiryReadHandler({
      params: { runId: 'run-adult-block' },
      projectDir,
      sessionId: 'sess-adult',
      readContext: adultReadCtx,
      abort: new AbortController().signal,
    });
    expect((allowed.metadata as { ok: boolean }).ok).toBe(true);
    expect(allowed.output).toContain('ADULT_SECRET_PAYLOAD');

    // Public run remains readable under public readContext
    const cleanRead = await deepInquiryReadHandler({
      params: { runId: 'run-clean' },
      projectDir,
      sessionId: 'sess-pub',
      readContext: publicReadCtx,
      abort: new AbortController().signal,
    });
    expect((cleanRead.metadata as { ok: boolean }).ok).toBe(true);
    expect(cleanRead.output).toContain('普通航运线分析');

    // Direct runtime calls also respect allowAdult
    expect(
      listInquiryRuns({ projectPath: projectDir, readContext: publicReadCtx }).runs.map(
        (r) => r.runId,
      ),
    ).toEqual(['run-clean']);
    expect(
      listInquiryRuns({ projectPath: projectDir, readContext: adultReadCtx }).runs.length,
    ).toBe(4);
    expect(
      listDeepReadingSessions({ projectPath: projectDir, readContext: publicReadCtx }).sessions.map(
        (s) => s.sessionId,
      ),
    ).toEqual(['read-clean']);
    expect(
      getDeepReadingDetail({
        projectPath: projectDir,
        sessionId: 'read-adult',
        readContext: publicReadCtx,
      }).ok,
    ).toBe(false);
  });

  it('P1-3c (review fix): aligns derived-media-id: prefix and reads projects.db readonly when main DB is closed (!isDbOpen)', () => {
    const stateRoot = makeTempDir('closure-ro-reg-state-', false);
    const projectDir = makeTempDir('closure-ro-mat-proj-');
    writeProjectBookProfile(projectDir, 'public_serialized');

    // Create a standalone projects.db on disk without opening the singleton main DB (`!isDbOpen()`).
    const regDbPath = path.join(stateRoot, 'projects.db');
    const regDb = openManagedSqliteDatabase(regDbPath, { trackForShutdown: false });
    regDb.exec(`
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        local_fingerprint TEXT NOT NULL,
        path TEXT,
        deleted_at TEXT
      );
      CREATE TABLE closure_material (
        material_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id TEXT,
        source_path TEXT,
        provenance_json TEXT,
        rating_scope TEXT NOT NULL
      );
    `);
    regDb
      .prepare(
        'INSERT INTO projects (project_id, local_fingerprint, path, deleted_at) VALUES (?, ?, ?, NULL)',
      )
      .run('00077', projectDir, projectDir);
    regDb
      .prepare(
        'INSERT INTO closure_material (material_id, scope, project_id, source_path, provenance_json, rating_scope) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        'mat-secret-99',
        'project',
        '00077',
        'materials/private-dossier.md',
        JSON.stringify({ derivedPath: 'materials/.derived/private-dossier.md' }),
        'adult_only',
      );
    regDb.close();

    const store = getDeepInquiryStore(projectDir);
    store.insertRun({
      summary: {
        runId: 'run-mat-adult',
        projectPath: projectDir,
        slug: '20261127-mat-adult',
        mode: 'research',
        title: '看似普通标题',
        rootQuestion: '材料考据',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 50,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/20261127-mat-adult',
        createdAtMs: 1000,
        updatedAtMs: 1000,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: ['project:00077:mat-secret-99'],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.insertReadingSession({
      sessionId: 'read-mat-adult',
      projectPath: projectDir,
      slug: '20261127-rm',
      title: '看似普通共读',
      docIds: ['mat-secret-99'],
      status: 'active',
      turnCount: 0,
      artifactDirRelPath: 'reading/20261127-rm',
      createdAtMs: 1000,
      updatedAtMs: 1000,
    });

    const prevOverride = ipcState.registryStateRootOverride;
    ipcState.registryStateRootOverride = stateRoot;
    try {
      expect(isDbOpen()).toBe(false);
      const scope = collectDeepInquiryAdultScope(projectDir);
      // Reading projects.db readonly must NOT lazily open the writable singleton DB
      expect(isDbOpen()).toBe(false);
      expect(scope.adultMaterialKeys.has('derived-media-id:mat-secret-99')).toBe(true);
      expect(matchesAdultMaterialRef('mat-secret-99', scope.adultMaterialKeys)).toBe(true);
      expect(matchesAdultMaterialRef('project:00077:mat-secret-99', scope.adultMaterialKeys)).toBe(
        true,
      );
      expect(
        matchesAdultMaterialRef(
          'materials/.derived/.media/mat-secret-99/p1.png',
          scope.adultMaterialKeys,
        ),
      ).toBe(true);
      expect(matchesAdultMaterialRef('materials/private-dossier.md', scope.adultMaterialKeys)).toBe(
        true,
      );

      expect(listInquiryRuns({ projectPath: projectDir }).runs).toEqual([]);
      expect(getInquiryRunDetail({ projectPath: projectDir, runId: 'run-mat-adult' }).ok).toBe(
        false,
      );
      expect(listDeepReadingSessions({ projectPath: projectDir }).sessions).toEqual([]);
      expect(
        getDeepReadingDetail({ projectPath: projectDir, sessionId: 'read-mat-adult' }).ok,
      ).toBe(false);
    } finally {
      ipcState.registryStateRootOverride = prevOverride;
    }
  });
});
