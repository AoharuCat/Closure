import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
  WORLD_SIM_V2_CHANGED_CHANNEL,
  createDefaultWritingRulesConfig,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () =>
    (process.env.TEMP ?? process.cwd()) +
    (process.platform === 'win32' ? '\\' : '/') +
    `test-tmp-round8-shell-biz-${process.pid}`,
);

const testState = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  sentEvents: [] as Array<{ channel: string; payload: unknown }>,
  senderProjectById: new Map<number, string>(),
}));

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
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => {
            testState.sentEvents.push({ channel, payload });
          },
        },
      },
    ],
  },
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      testState.ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      testState.ipcHandlers.delete(channel);
    }),
  },
  ipcRenderer: {
    invoke: vi.fn(),
    send: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  webUtils: { getPathForFile: vi.fn() },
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
import { ensureProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import {
  _setCraftKbBundledDirForTest,
  _setCraftKbUserDirForTest,
  getCraftKbOverlayDir,
} from '../main/db/craftKbPaths';
import { setScopePrefs } from '../main/imageStudio/communityDictionaryDownloader';
import {
  _setPresetHubDirForTest,
  getPresetHubPacksDir,
  registerCraftKbAndPresetHubIpc,
} from '../main/ipc/craftKbAndPresetHubIpc';
import { adoptSandboxBranchToUndercurrent } from '../main/ipc/deepInquiryIpc';
import { allowPath, allowReadableStaticRoot, revokePath } from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import {
  _setClosureUserHomeForTest,
  configureWritingStyleAndRulesHandler,
  registerWritingRulesAndBatchIpc,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import {
  closeDeepInquiryStoreForProject,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

let sqliteUsable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const USER_CRAFT_DIR = path.join(TEST_HOME, 'user-craft-kb');
const PRESET_HUB_DIR = path.join(TEST_HOME, 'preset-hub');
const ALL_AGES_DIR = path.join(TEST_HOME, 'projects', 'all-ages-book');
const R18_DIR = path.join(TEST_HOME, 'projects', 'r18-book');
const READONLY_STATIC_DIR = path.join(TEST_HOME, 'readonly-static-book');
const SHOWCASE_DIR = path.join(TEST_HOME, SHOWCASE_SANDBOX_SUBDIR);

const mainFrame = { isDestroyed: () => false };
function makeMainEvent(senderId = 1) {
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function seedProject(
  dir: string,
  title: string,
  profile: 'public_serialized' | 'adult_native_r18',
  extraDoc?: Record<string, unknown>,
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const doc = {
    ...createEmptyProjectDocument(title, 'novel'),
    ...(extraDoc ?? {}),
  };
  saveProject(dir, doc as never);
  const rules = createDefaultWritingRulesConfig({
    bookDistributionProfile: profile,
  });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(rules, null, 2)}\n`,
    'utf-8',
  );
  writeFileSync(
    path.join(dir, 'chapters', 'ch01.md'),
    '---\ntitle: 第一章\n---\n正常测试正文。',
    'utf-8',
  );
}

function resetFixtureEnv(): void {
  closeDeepInquiryStoreForProject(ALL_AGES_DIR);
  closeDeepInquiryStoreForProject(R18_DIR);
  closeDb();
  resetSqliteVecState();
  testState.sentEvents.length = 0;
  testState.senderProjectById.clear();
  _setCraftKbBundledDirForTest(undefined);
  _setCraftKbUserDirForTest(USER_CRAFT_DIR);
  _setPresetHubDirForTest(PRESET_HUB_DIR);
  _setClosureUserHomeForTest(TEST_HOME);

  rmBestEffort(TEST_HOME);
  mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
  mkdirSync(USER_CRAFT_DIR, { recursive: true });
  mkdirSync(PRESET_HUB_DIR, { recursive: true });

  seedProject(ALL_AGES_DIR, '全龄连载书', 'public_serialized');
  seedProject(R18_DIR, '原生成人书', 'adult_native_r18');
  seedProject(READONLY_STATIC_DIR, '只读静态目录', 'public_serialized');
  seedProject(SHOWCASE_DIR, '示范书沙盒', 'public_serialized');

  allowPath(ALL_AGES_DIR);
  allowPath(R18_DIR);
  revokePath(READONLY_STATIC_DIR);
  allowReadableStaticRoot(READONLY_STATIC_DIR);
  allowReadableStaticRoot(SHOWCASE_DIR);
}

describe.skipIf(!sqliteUsable)('Round 8 Shell Business Fixes (P1-1/P1-2/P1-3/P1-4/P1-7)', () => {
  let unregisterCraft: (() => void) | undefined;

  beforeAll(() => {
    resetFixtureEnv();
    registerShowcaseSenderProjectResolver((sid) => testState.senderProjectById.get(sid));
    registerWritingRulesAndBatchIpc();
    unregisterCraft = registerCraftKbAndPresetHubIpc();
  });

  beforeEach(() => {
    resetFixtureEnv();
  });

  afterAll(() => {
    unregisterCraft?.();
    registerShowcaseSenderProjectResolver(null);
    closeDeepInquiryStoreForProject(ALL_AGES_DIR);
    closeDeepInquiryStoreForProject(R18_DIR);
    closeDb();
    resetSqliteVecState();
    _setCraftKbUserDirForTest(null);
    _setCraftKbBundledDirForTest(undefined);
    _setPresetHubDirForTest(null);
    _setClosureUserHomeForTest(null);
    revokePath(ALL_AGES_DIR);
    revokePath(R18_DIR);
    revokePath(READONLY_STATIC_DIR);
    revokePath(SHOWCASE_DIR);
    rmBestEffort(TEST_HOME);
  });

  it('1. [P1-3] upgrades writing-rules:save, init-content-mode, leader-persona:save-project, and audit-rescue:run to assertWritableSafePath', async () => {
    const loadRules = testState.ipcHandlers.get('writing-rules:load')!;
    const saveRules = testState.ipcHandlers.get('writing-rules:save')!;
    const initMode = testState.ipcHandlers.get('writing-rules:init-content-mode')!;
    const savePersona = testState.ipcHandlers.get('leader-persona:save-project')!;
    const runRescue = testState.ipcHandlers.get('audit-rescue:run')!;

    // Readable-only static root still permits read-only load
    await expect(loadRules(makeMainEvent(), READONLY_STATIC_DIR)).resolves.toBeTruthy();

    // All 4 write/billing handlers MUST reject readable-only static root
    await expect(saveRules(makeMainEvent(), READONLY_STATIC_DIR, {})).rejects.toThrow(
      /Path outside writable scope/i,
    );
    await expect(initMode(makeMainEvent(), READONLY_STATIC_DIR, 'all_ages')).rejects.toThrow(
      /Path outside writable scope/i,
    );
    await expect(
      savePersona(makeMainEvent(), READONLY_STATIC_DIR, { mode: 'inherit_global' }),
    ).rejects.toThrow(/Path outside writable scope/i);
    await expect(
      runRescue(makeMainEvent(), READONLY_STATIC_DIR, { chapterId: 'ch01' }),
    ).rejects.toThrow(/Path outside writable scope/i);

    // Showcase 00000 directory is also blocked on all 4 handlers
    await expect(saveRules(makeMainEvent(), SHOWCASE_DIR, {})).rejects.toThrow(
      /showcase-sandbox-readonly|Path outside writable scope/i,
    );
    await expect(initMode(makeMainEvent(), SHOWCASE_DIR, 'all_ages')).rejects.toThrow(
      /showcase-sandbox-readonly|Path outside writable scope/i,
    );
    await expect(
      savePersona(makeMainEvent(), SHOWCASE_DIR, { mode: 'inherit_global' }),
    ).rejects.toThrow(/showcase-sandbox-readonly|Path outside writable scope/i);
    await expect(runRescue(makeMainEvent(), SHOWCASE_DIR, { chapterId: 'ch01' })).rejects.toThrow(
      /showcase-sandbox-readonly|Path outside writable scope/i,
    );
  });

  it('2. [P1-1/P1-2] enforces authoritative dual-track isolation & strict SAFE_PRESET_ID_RE on writing-presets:*', async () => {
    const listPresets = testState.ipcHandlers.get('writing-presets:list')!;
    const loadPreset = testState.ipcHandlers.get('writing-presets:load')!;
    const savePreset = testState.ipcHandlers.get('writing-presets:save')!;
    const deletePreset = testState.ipcHandlers.get('writing-presets:delete')!;

    // 2A. Valid ASCII presetId with Chinese display name succeeds in all-ages project
    const savedGeneral = (await savePreset(
      makeMainEvent(),
      { presetId: 'preset-custom-cn-01', name: '古风权谋节奏预设', isAdultR18Only: false },
      { projectDir: ALL_AGES_DIR },
    )) as { presetId: string; name: string };
    expect(savedGeneral.presetId).toBe('preset-custom-cn-01');
    expect(savedGeneral.name).toBe('古风权谋节奏预设');

    // Invalid Chinese/traversal presetIds are rejected with clear Invalid presetId error
    await expect(
      savePreset(
        makeMainEvent(),
        { presetId: 'preset-中文名', name: '中文' },
        { projectDir: ALL_AGES_DIR },
      ),
    ).rejects.toThrow(/Invalid presetId/);
    await expect(
      savePreset(
        makeMainEvent(),
        { presetId: '../escape', name: 'Bad' },
        { projectDir: ALL_AGES_DIR },
      ),
    ).rejects.toThrow(/Invalid presetId/);

    // 2B. All-ages project rejects saving R18 preset or non-empty adultIntimacy even if renderer forges allowAdult: true
    await expect(
      savePreset(
        makeMainEvent(),
        { presetId: 'r18-pack-01', name: 'R18预设', isAdultR18Only: true },
        { projectDir: ALL_AGES_DIR, allowAdult: true },
      ),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);

    await expect(
      savePreset(
        makeMainEvent(),
        {
          presetId: 'smuggled-intimacy-01',
          name: '伪装全龄成人引擎预设',
          isAdultR18Only: false,
          adultIntimacy: { whiteBoxPreferencePrompt: 'explicit' },
        },
        { projectDir: ALL_AGES_DIR, allowAdult: true },
      ),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);

    // 2C. R18 project permits saving adult presets
    await savePreset(
      makeMainEvent(),
      { presetId: 'r18-pack-01', name: 'R18张力预设', isAdultR18Only: true },
      { projectDir: R18_DIR },
    );
    await savePreset(
      makeMainEvent(),
      {
        presetId: 'r18-intimacy-only',
        name: '含成人引擎配置预设',
        isAdultR18Only: false,
        adultIntimacy: { whiteBoxPreferencePrompt: 'tension' },
      },
      { projectDir: R18_DIR },
    );

    // All-ages project list/load/delete MUST filter & block adult presets (ignoring forged allowAdult: true)
    const allAgesList = (await listPresets(makeMainEvent(), {
      projectDir: ALL_AGES_DIR,
      allowAdult: true,
    })) as Array<{ presetId: string }>;
    expect(allAgesList.map((p) => p.presetId)).toEqual(['preset-custom-cn-01']);

    await expect(
      loadPreset(makeMainEvent(), 'r18-pack-01', { projectDir: ALL_AGES_DIR, allowAdult: true }),
    ).resolves.toBeNull();
    await expect(
      deletePreset(makeMainEvent(), 'r18-pack-01', { projectDir: ALL_AGES_DIR, allowAdult: true }),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);
    expect(existsSync(path.join(getPresetHubPacksDir(), 'r18-pack-01.json'))).toBe(true);

    // Global locked state ignores forged allowAdult: true
    const globalLocked = (await listPresets(makeMainEvent(), { allowAdult: true })) as Array<{
      presetId: string;
    }>;
    expect(globalLocked.map((p) => p.presetId)).toEqual(['preset-custom-cn-01']);

    // R18 project & unlocked global mode expose all presets and allow deletion
    const r18List = (await listPresets(makeMainEvent(), { projectDir: R18_DIR })) as Array<{
      presetId: string;
    }>;
    expect(r18List.map((p) => p.presetId).sort()).toEqual([
      'preset-custom-cn-01',
      'r18-intimacy-only',
      'r18-pack-01',
    ]);

    setScopePrefs({ includeLocalAdultRail: true });
    const globalUnlocked = (await listPresets(makeMainEvent(), { allowAdult: true })) as Array<{
      presetId: string;
    }>;
    expect(globalUnlocked.map((p) => p.presetId).sort()).toEqual([
      'preset-custom-cn-01',
      'r18-intimacy-only',
      'r18-pack-01',
    ]);
    await expect(
      deletePreset(makeMainEvent(), 'r18-pack-01', { projectDir: R18_DIR }),
    ).resolves.toEqual({
      deleted: true,
    });
  });

  it('2B. [Round 8 Review P1-1/P1-2] enforces saveAsPreset dual-track handling and blocks R18 fiveStageStyle sourceSuiteId & legacy aliases', async () => {
    const listPresets = testState.ipcHandlers.get('writing-presets:list')!;
    const loadPreset = testState.ipcHandlers.get('writing-presets:load')!;
    const savePreset = testState.ipcHandlers.get('writing-presets:save')!;
    const deletePreset = testState.ipcHandlers.get('writing-presets:delete')!;

    // P1-1A: configureWritingStyleAndRulesHandler saveAsPreset succeeds in all-ages project and omits adultIntimacy
    const allAgesToolRes = await configureWritingStyleAndRulesHandler({
      params: {
        saveAsPreset: {
          presetId: 'agent-all-ages-preset',
          name: '全龄Agent保存预设',
          description: '全龄自动落盘预设',
        },
      },
      projectDir: ALL_AGES_DIR,
      sessionId: 'sess-all-ages',
      abort: new AbortController().signal,
    });
    expect(allAgesToolRes.metadata?.ok).toBe(true);
    const savedAllAges = allAgesToolRes.metadata?.savedPreset as {
      presetId: string;
      isAdultR18Only: boolean;
      adultIntimacy?: unknown;
    };
    expect(savedAllAges?.presetId).toBe('agent-all-ages-preset');
    expect(savedAllAges?.isAdultR18Only).toBe(false);
    expect(savedAllAges?.adultIntimacy).toBeUndefined();

    const allAgesListed = (await listPresets(makeMainEvent(), {
      projectDir: ALL_AGES_DIR,
    })) as Array<{ presetId: string }>;
    expect(allAgesListed.map((p) => p.presetId)).toContain('agent-all-ages-preset');

    // P1-1B: configureWritingStyleAndRulesHandler saveAsPreset succeeds in R18 project with adultIntimacy & stays isolated from all-ages
    const r18ToolRes = await configureWritingStyleAndRulesHandler({
      params: {
        saveAsPreset: {
          presetId: 'agent-r18-preset',
          name: 'R18Agent保存预设',
        },
      },
      projectDir: R18_DIR,
      sessionId: 'sess-r18',
      abort: new AbortController().signal,
    });
    expect(r18ToolRes.metadata?.ok).toBe(true);
    const savedR18 = r18ToolRes.metadata?.savedPreset as {
      presetId: string;
      isAdultR18Only: boolean;
      adultIntimacy?: unknown;
    };
    expect(savedR18?.presetId).toBe('agent-r18-preset');
    expect(savedR18?.isAdultR18Only).toBe(true);
    expect(savedR18?.adultIntimacy).toBeDefined();

    const allAgesAfterR18 = (await listPresets(makeMainEvent(), {
      projectDir: ALL_AGES_DIR,
    })) as Array<{ presetId: string }>;
    expect(allAgesAfterR18.map((p) => p.presetId)).not.toContain('agent-r18-preset');
    const r18AfterR18 = (await listPresets(makeMainEvent(), { projectDir: R18_DIR })) as Array<{
      presetId: string;
    }>;
    expect(r18AfterR18.map((p) => p.presetId)).toContain('agent-r18-preset');

    // P1-2A: All-ages project rejects saving preset carrying R18 sourceSuiteId (canonical or legacy alias) even when card.isAdultR18Only is false
    for (const suiteId of [
      'suite-11-r18-taboo-power-tension',
      'suite-12-r18-sensory-world-immersion',
      'suite-12-adult-r18-sensory',
    ]) {
      await expect(
        savePreset(
          makeMainEvent(),
          {
            presetId: `smuggled-${suiteId.slice(0, 12)}`,
            name: '伪装全龄套件卡',
            isAdultR18Only: false,
            fiveStageStyle: {
              proseNarrative: {
                cardId: 'card-spoof',
                slot: 'proseNarrative',
                label: '伪装卡',
                sourceSuiteId: suiteId,
                isAdultR18Only: false,
                actionDirectives: ['test'],
                antiPatterns: [],
              },
            },
          },
          { projectDir: ALL_AGES_DIR, allowAdult: true },
        ),
      ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);
    }

    // P1-2B: Disk-seeded preset with legacy alias sourceSuiteId (without isAdultR18Only/adultIntimacy) is filtered/blocked in all-ages mode
    const presetsDir = path.join(TEST_HOME, '.closure', 'writing-presets');
    mkdirSync(presetsDir, { recursive: true });
    const legacyAliasFile = path.join(presetsDir, 'legacy-alias-r18.json');
    writeFileSync(
      legacyAliasFile,
      JSON.stringify({
        presetId: 'legacy-alias-r18',
        name: '旧别名R18预设',
        isAdultR18Only: false,
        fiveStageStyle: {
          proseNarrative: {
            cardId: 'card-legacy',
            slot: 'proseNarrative',
            label: '旧版卡',
            sourceSuiteId: 'suite-12-adult-r18-sensory',
            isAdultR18Only: false,
            actionDirectives: ['test'],
            antiPatterns: [],
          },
        },
      }),
      'utf-8',
    );

    const listInAllAges = (await listPresets(makeMainEvent(), {
      projectDir: ALL_AGES_DIR,
      allowAdult: true,
    })) as Array<{ presetId: string }>;
    expect(listInAllAges.map((p) => p.presetId)).not.toContain('legacy-alias-r18');
    await expect(
      loadPreset(makeMainEvent(), 'legacy-alias-r18', {
        projectDir: ALL_AGES_DIR,
        allowAdult: true,
      }),
    ).resolves.toBeNull();
    await expect(
      deletePreset(makeMainEvent(), 'legacy-alias-r18', {
        projectDir: ALL_AGES_DIR,
        allowAdult: true,
      }),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);
    expect(existsSync(legacyAliasFile)).toBe(true);

    // P1-2C: Malformed JSON preset file (fails schema, has legacy alias in fiveStageStyle) still blocks overwrite/delete in all-ages mode via fallback
    const malformedFile = path.join(presetsDir, 'malformed-r18-fallback.json');
    writeFileSync(
      malformedFile,
      JSON.stringify({
        presetId: 'malformed-r18-fallback',
        fiveStageStyle: {
          proseNarrative: { sourceSuiteId: 'suite-12-adult-r18-sensory' },
        },
      }),
      'utf-8',
    );
    await expect(
      savePreset(
        makeMainEvent(),
        { presetId: 'malformed-r18-fallback', name: '试图覆盖畸形R18文件', isAdultR18Only: false },
        { projectDir: ALL_AGES_DIR },
      ),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);
    await expect(
      deletePreset(makeMainEvent(), 'malformed-r18-fallback', { projectDir: ALL_AGES_DIR }),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);
    expect(existsSync(malformedFile)).toBe(true);
  });

  it('3. [P1-4] reads doc.world_sim_v2 (and creative_preferences fallback) and broadcasts WorldSimV2ChangedEvent payload', async () => {
    const db = getDb();
    expect(db).toBeTruthy();

    const runAdoptionCase = async (
      dir: string,
      title: string,
      extraDoc: Record<string, unknown>,
      expectedMode: 'sandbox_emergent' | 'undercurrent_auto',
    ) => {
      seedProject(dir, title, 'public_serialized', extraDoc);
      allowPath(dir);
      const reg = ensureProject({
        name: title,
        type: 'novel',
        localFingerprint: path.resolve(dir),
        path: path.resolve(dir),
      });
      const store = getDeepInquiryStore(dir);
      const runId = `inq-r8-${expectedMode}`;
      const nowMs = Date.now();
      store.insertRun({
        summary: {
          runId,
          projectPath: dir,
          slug: runId,
          mode: 'research',
          title: '推演势力暗流',
          rootQuestion: '推演势力暗流',
          genrePreset: 'auto',
          scalePreset: 'standard',
          status: 'completed',
          currentPhase: 'report',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 0,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: `.closure/inquiry/runs/${runId}`,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        },
        config: {
          projectPath: dir,
          mode: 'research',
          rootQuestion: '推演势力暗流',
          genrePreset: 'auto',
          scalePreset: 'standard',
          worldSandboxBranches: [
            {
              branchId: 'branch-alpha',
              title: '北境暗桩反水',
              summary: '北境暗桩提前引爆粮仓事件',
              pros: ['节奏拉升'],
              cons: ['资源收紧'],
              actorAgendaPlans: [
                {
                  actorId: 'actor-lin',
                  actorName: '林墨',
                  tier: 'S',
                  agendaTitle: '夺回粮仓密印',
                  publicStance: '表面按兵不动',
                  privateScheme: '暗中调动夜卫',
                  steps: [
                    {
                      stepId: 'step-1',
                      order: 1,
                      title: '潜入北境账房',
                      defaultUnmannedAction: '夜卫潜入账房窃取密印',
                      triggerCondition: {},
                      status: 'pending',
                    },
                  ],
                },
              ],
              factionClocks: [],
              causalRipples: [],
              simEdges: [],
            },
          ],
        } as never,
      });

      testState.sentEvents.length = 0;
      const res = await adoptSandboxBranchToUndercurrent(
        {
          projectPath: dir,
          runId,
          branchId: 'branch-alpha',
          confirmedByAuthor: true,
        },
        {
          createCheckpoint: async () => ({
            committed: true,
            skipped: false,
            oid: 'deadbeef1234',
            headOid: 'deadbeef1234',
            label: 'safety-anchor',
          }),
        },
      );

      expect(res.ok).toBe(true);
      expect(res.tick?.autonomyMode).toBe(expectedMode);
      expect(res.dashboard?.configuredAutonomyMode).toBe(expectedMode);
      expect(res.dashboard?.effectiveAutonomyMode).toBe(expectedMode);
      expect(res.dashboard?.isLegacySilentFallback).toBe(false);

      const changedEvent = testState.sentEvents.find(
        (e) => e.channel === WORLD_SIM_V2_CHANGED_CHANNEL,
      );
      expect(changedEvent?.payload).toEqual({
        projectId: reg.projectId,
        projectPath: path.resolve(dir),
        kind: 'tick-committed',
        tickId: res.tick?.tickId,
      });
      expect((changedEvent?.payload as Record<string, unknown>).reason).toBeUndefined();
      closeDeepInquiryStoreForProject(dir);
    };

    const projectA = path.join(TEST_HOME, 'projects', 'world-sim-v2-explicit');
    await runAdoptionCase(
      projectA,
      '世界模拟显式配置',
      { world_sim_v2: { enabled: true, autonomyMode: 'sandbox_emergent' } },
      'sandbox_emergent',
    );

    const projectB = path.join(TEST_HOME, 'projects', 'world-sim-v2-fallback');
    await runAdoptionCase(
      projectB,
      '创作偏好回退配置',
      { creative_preferences: { worldSimAutonomyMode: 'undercurrent_auto' } },
      'undercurrent_auto',
    );
  });

  it('4. [P1-7] enforces pre-write/pre-delete dual-track auth on craft-kb & preset-hub and fixes global adult resetOverlay with locale', async () => {
    const saveOverlay = testState.ipcHandlers.get(CRAFT_KB_IPC_CHANNELS.saveOverlay)!;
    const resetOverlay = testState.ipcHandlers.get(CRAFT_KB_IPC_CHANNELS.resetOverlay)!;
    const savePack = testState.ipcHandlers.get(PRESET_HUB_IPC_CHANNELS.savePack)!;
    const deletePack = testState.ipcHandlers.get(PRESET_HUB_IPC_CHANNELS.deletePack)!;

    // 4A. All-ages project blocks saveOverlay on adult_only doc (even with forged allowAdult: true)
    testState.senderProjectById.set(10, ALL_AGES_DIR);
    const blockedOverlaySave = (await saveOverlay(makeMainEvent(10), {
      id: 'r18-high-tension-taboo-romance',
      ratingScope: 'general',
      allowAdult: true,
      markdown: '# Forged all-ages attempt',
    })) as { ok: boolean; error?: string };
    expect(blockedOverlaySave).toEqual({ ok: false, error: 'adult-restricted' });
    const adultOverlayFile = path.join(getCraftKbOverlayDir(), 'r18-high-tension-taboo-romance.md');
    expect(existsSync(adultOverlayFile)).toBe(false);

    // 4B. Seed an overlay on disk under unlocked global adult rail
    setScopePrefs({ includeLocalAdultRail: true });
    const savedAdultOverlay = (await saveOverlay(makeMainEvent(20), {
      id: 'r18-high-tension-taboo-romance',
      markdown: '# Custom R18 Overlay',
      ratingScope: 'adult_only',
    })) as { ok: boolean; doc?: { ratingScope: string } };
    expect(savedAdultOverlay.ok).toBe(true);
    expect(savedAdultOverlay.doc?.ratingScope).toBe('adult_only');
    expect(existsSync(adultOverlayFile)).toBe(true);

    // 4C. All-ages project resetOverlay MUST fail closed BEFORE deleting overlay file on disk!
    const blockedResetInAllAges = (await resetOverlay(makeMainEvent(10), {
      id: 'r18-high-tension-taboo-romance',
      allowAdult: true,
      locale: 'en-US',
    })) as { ok: boolean; removedOverlay: boolean; error?: string; doc?: unknown };
    expect(blockedResetInAllAges).toEqual({
      ok: false,
      removedOverlay: false,
      error: 'adult-restricted',
    });
    expect(existsSync(adultOverlayFile)).toBe(true);

    // Global locked state MUST also fail closed BEFORE deleting overlay file on disk
    setScopePrefs({ includeLocalAdultRail: false });
    const blockedResetGlobalLocked = (await resetOverlay(makeMainEvent(20), {
      id: 'r18-high-tension-taboo-romance',
      allowAdult: true,
      locale: 'en-US',
    })) as { ok: boolean; removedOverlay: boolean; error?: string; doc?: unknown };
    expect(blockedResetGlobalLocked).toEqual({
      ok: false,
      removedOverlay: false,
      error: 'adult-restricted',
    });
    expect(existsSync(adultOverlayFile)).toBe(true);

    // 4D. Global unlocked adult state with allowAdult: true & locale: 'en-US' resets overlay and returns localized bundled doc
    setScopePrefs({ includeLocalAdultRail: true });
    const globalResetOk = (await resetOverlay(makeMainEvent(20), {
      id: 'r18-high-tension-taboo-romance',
      allowAdult: true,
      locale: 'en-US',
    })) as {
      ok: boolean;
      removedOverlay: boolean;
      doc?: { id: string; title: string; ratingScope: string; source: string };
    };
    expect(globalResetOk.ok).toBe(true);
    expect(globalResetOk.removedOverlay).toBe(true);
    expect(existsSync(adultOverlayFile)).toBe(false);
    expect(globalResetOk.doc?.id).toBe('r18-high-tension-taboo-romance');
    expect(globalResetOk.doc?.ratingScope).toBe('adult_only');
    expect(globalResetOk.doc?.source).toBe('bundled');
    expect(globalResetOk.doc?.title).toMatch(/[A-Za-z]/);

    // 4E. savePack & deletePack dual-track pre-check
    const blockedPackSave = (await savePack(makeMainEvent(10), {
      packId: 'r18-pack-hub',
      kind: 'writing_rules',
      name: 'R18 包',
      ratingScope: 'adult_only',
      allowAdult: true,
      payload: { test: 1 },
    })) as { ok: boolean; error?: string };
    expect(blockedPackSave).toEqual({ ok: false, error: 'adult-restricted' });
    const adultPackFile = path.join(getPresetHubPacksDir(), 'r18-pack-hub.json');
    expect(existsSync(adultPackFile)).toBe(false);

    // Save adult pack in global unlocked state (no explicit allowAdult needed on write)
    const okPackSave = (await savePack(makeMainEvent(20), {
      packId: 'r18-pack-hub',
      kind: 'writing_rules',
      name: 'R18 包',
      ratingScope: 'adult_only',
      payload: { test: 1 },
    })) as { ok: boolean };
    expect(okPackSave.ok).toBe(true);
    expect(existsSync(adultPackFile)).toBe(true);

    // All-ages project MUST NOT overwrite or delete existing adult pack
    const blockedPackOverwrite = (await savePack(makeMainEvent(10), {
      packId: 'r18-pack-hub',
      kind: 'writing_rules',
      name: '试图降级覆盖',
      ratingScope: 'general',
      payload: { test: 2 },
    })) as { ok: boolean; error?: string };
    expect(blockedPackOverwrite).toEqual({ ok: false, error: 'adult-restricted' });

    const blockedPackDelete = (await deletePack(makeMainEvent(10), {
      packId: 'r18-pack-hub',
      allowAdult: true,
    })) as { ok: boolean; deleted: boolean; packId: string; error?: string };
    expect(blockedPackDelete).toEqual({
      ok: false,
      deleted: false,
      packId: 'r18-pack-hub',
      error: 'adult-restricted',
    });
    expect(existsSync(adultPackFile)).toBe(true);

    // R18 project CAN delete existing adult pack
    testState.senderProjectById.set(30, R18_DIR);
    const okPackDelete = (await deletePack(makeMainEvent(30), {
      packId: 'r18-pack-hub',
    })) as { ok: boolean; deleted: boolean; packId: string };
    expect(okPackDelete).toEqual({ ok: true, deleted: true, packId: 'r18-pack-hub' });
    expect(existsSync(adultPackFile)).toBe(false);
  });
});
