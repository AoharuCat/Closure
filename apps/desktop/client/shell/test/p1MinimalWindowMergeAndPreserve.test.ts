import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReExtractChapterResult } from '@closure/shared-contracts';

const mockState = vi.hoisted(() => ({
  watchedProjectDir: null as string | null,
  reindexMock: vi.fn(async () => true),
}));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
}));
vi.mock('../main/db/settingMdIndexer', () => ({
  reindexSettingMd: mockState.reindexMock,
  reindexAllSettingMd: vi.fn(async () => 0),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...orig,
    getAgentSession: vi.fn((sessionId: string) => ({
      id: sessionId,
      projectPath: mockState.watchedProjectDir ?? '',
      permissionMode: 'execution' as const,
    })),
  };
});

import {
  isChapterDerivationStale,
  markChapterDerivationStale,
  readChapterDerivationStateMapReadOnly,
} from '../main/db/chapterDerivationState';
import { closeAllDbs } from '../main/db/index';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import {
  allowPath,
  allowWritableProjectRoot,
  revokePath,
  revokeWritableProjectRoot,
} from '../main/core/pathGuard';
import { deepInquiryReadHandler } from '../main/ipc/toolHandlers/deepInquiryHandlers';
import {
  applyStorySyncSettingMdPatches,
  settleStorySyncSettingMdPatches,
} from '../main/ipc/toolHandlers/settingMdSurgicalGuardBridge';
import { captureStorySyncBaselinesFromDisk } from '../main/ipc/toolHandlers/storySyncAuthorPreserve';
import {
  projectStorySyncPatches,
  storySyncApplyHandler,
} from '../main/ipc/toolHandlers/storySyncHandlers';
import {
  hasStorySyncWatermarkBlocker,
  prepareBlindSettingDocsForShellStorySync,
  preserveChapterStaleOnStorySyncBlocker,
  verifyShellStorySyncSettingMdPatches,
} from '../main/ipc/toolHandlers/storySyncSurgicalBridge';
import {
  commitShadowTreeToProjectBranch,
  ensureProjectGitBaselineCommit,
} from '../main/runtime/deepInquiry/branchGitPlumbing';
import {
  dryRunDeepInquiryBranchMergeForTrack,
  executeDeepInquiryBranchMerge,
  hasAdultRestrictedBranchReportContent,
} from '../main/runtime/deepInquiry/branchMergeCoordinator';
import {
  cleanupShadowBranchWorkspace,
  createShadowBranchWorkspace,
} from '../main/runtime/deepInquiry/branchShadowWorkspace';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import { closeAllHindsightDbs } from '../main/runtime/hindsight/store';
import { rmBestEffort } from './rmBestEffort';

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeBaseYaml(summary: string): string {
  return YAML.stringify({
    meta: {
      id: 'work-p1-6',
      name: '星海推演录',
      title: '星海推演录',
      type: 'novel',
      version: 1,
      created_at: '2026-12-05T00:00:00.000Z',
      updated_at: '2026-12-05T00:00:00.000Z',
    },
    name: '星海推演录',
    storyboard: { scenes: [] },
    creative_brief: {
      rawRequirement: '北境星门重启长篇科幻大纲需求。',
      logline: '北境星门重启引发的多势力博弈长篇科幻史诗。',
      genre: 'scifi',
    },
    world_setting: {
      premise:
        '世界前提：千年前九座星辉观测塔镇压裂隙，各族以灵能罗盘校准航道，外环星域常年被虚空潮汐封锁。',
    },
    asset_cards: [{ id: 'char-lin', type: 'character', name: '林渊', role: '主角', summary }],
    field_metadata: {
      creative_brief: { version: 1, source: 'user', locked: false },
      world_setting: { version: 1, source: 'user', locked: false },
      asset_cards: { version: 1, source: 'user', locked: false },
    },
  });
}

describe('P1-6 Minimal-Window 3-Way Merge & StorySync Author-Edit Preservation E2E', () => {
  let tmpRoot: string;
  let fakeHomeDir: string;
  let mainProjectDir: string;
  let userDataDir: string;
  let homedirSpy: ReturnType<typeof vi.spyOn>;
  const cleanupRuns: Array<{
    mainProjectPath: string;
    runId: string;
    shadowWorkspacePath?: string;
  }> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-p1-6-merge-'));
    fakeHomeDir = path.join(tmpRoot, 'home');
    mainProjectDir = path.join(tmpRoot, 'novel-main');
    userDataDir = path.join(tmpRoot, 'user-data');
    fs.mkdirSync(fakeHomeDir, { recursive: true });
    fs.mkdirSync(mainProjectDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHomeDir);
    allowPath(mainProjectDir);
    allowWritableProjectRoot(mainProjectDir);
    mockState.watchedProjectDir = mainProjectDir;
    writeFile(
      path.join(mainProjectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({
        bookDistributionProfile: 'public_serialized',
        projectContentMode: 'all_ages',
      }),
    );
  });

  afterEach(async () => {
    for (const item of cleanupRuns.splice(0)) {
      await cleanupShadowBranchWorkspace(item).catch(() => undefined);
    }
    try {
      closeAllDeepInquiryStores();
    } catch {
      /* ignore */
    }
    try {
      closeAllHindsightDbs();
    } catch {
      /* ignore */
    }
    try {
      closeProjectSqliteDatabase(mainProjectDir);
    } catch {
      /* ignore */
    }
    try {
      closeAllDbs();
    } catch {
      /* ignore */
    }
    revokeWritableProjectRoot(mainProjectDir);
    revokePath(mainProjectDir);
    homedirSpy.mockRestore();
    await rmBestEffort(tmpRoot);
  });

  function seedInquiryRunRow(
    runId: string,
    branchName: string,
    baseCommitOid: string,
    headCommitOid: string,
    shadowWorkspacePath: string,
  ) {
    const store = getDeepInquiryStore(mainProjectDir);
    const now = Date.now();
    store.insertRun({
      summary: {
        runId,
        projectPath: mainProjectDir,
        slug: `slug-${runId}`,
        mode: 'research',
        title: `推演 ${runId}`,
        rootQuestion: '如何融合分支设定？',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 1,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 500,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: `research/${runId}`,
        branchMetadata: {
          workspaceMode: 'branch_workspace',
          branchName,
          baseCommitOid,
          headCommitOid,
          shadowWorkspacePath,
          mergeStatus: 'active',
          commitCount: 1,
          journalOpCount: 0,
        },
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
  }

  it('1. 0-LLM auto-merges disjoint head/tail edits in a 600+ char Chinese paragraph & long asset card summary through real DeepInquiry branch dry-run and execute', async () => {
    const headBase = '第一句：北境星门在寒冬子夜缓缓开启，守门长老点燃青铜古灯。';
    const middle =
      '中段纪事：星辉帝国以九座观测塔镇压裂隙，每逢朔月由三脉弟子校准星轨坐标防止虚空潮汐倒灌灵脉。'.repeat(
        12,
      );
    const tailBase = '末句：林渊收起测星罗盘，独自踏上前往外环遗迹的石阶。';
    const longParaBase = `${headBase}${middle}${tailBase}`;
    expect(longParaBase.length).toBeGreaterThan(600);

    const cardSummaryBase =
      '林渊早年出身北境机械学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴抑制灵能反噬的玄铁护腕。';
    writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseYaml(cardSummaryBase));
    writeFile(path.join(mainProjectDir, 'chapters', 'ch-01.md'), `# 第一章\n\n${longParaBase}\n`);

    await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline');
    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-p1-6-disjoint',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    // Main edits head sentence of chapter & head of card summary (uncommitted author edits).
    const headMain = '第一句：北境星门在血月子夜轰然开启，守门长老熄灭青铜古灯。';
    const mainChapter = `# 第一章\n\n${headMain}${middle}${tailBase}\n`;
    writeFile(path.join(mainProjectDir, 'chapters', 'ch-01.md'), mainChapter);
    writeFile(
      path.join(mainProjectDir, 'project.yaml'),
      makeBaseYaml(cardSummaryBase.replace('北境机械学派', '北境寒霜学派')),
    );

    // Shadow branch edits tail sentence of the SAME 600+ char paragraph & tail of card summary.
    const tailBranch = '末句：林渊握紧断剑收起测星罗盘，与苏晴并肩踏上外环遗迹石阶。';
    writeFile(
      path.join(ws.shadowWorkspacePath, 'chapters', 'ch-01.md'),
      `# 第一章\n\n${headBase}${middle}${tailBranch}\n`,
    );
    writeFile(
      path.join(ws.shadowWorkspacePath, 'project.yaml'),
      makeBaseYaml(cardSummaryBase.replace('玄铁护腕', '星纹秘银护腕')),
    );
    const { commitOid: branchHeadOid } = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      parentCommitOid: ws.baseCommitOid,
      message: 'branch tail edits',
    });

    // Pure read-only dry-run: 0 conflicts, canDirectMerge === true, disk untouched.
    const dry = await dryRunDeepInquiryBranchMergeForTrack({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid,
    });
    expect(dry.restrictedFiles).toHaveLength(0);
    expect(dry.report.canDirectMerge).toBe(true);
    expect(dry.report.conflicts).toHaveLength(0);
    expect(fs.readFileSync(path.join(mainProjectDir, 'chapters', 'ch-01.md'), 'utf8')).toBe(
      mainChapter,
    );

    // Real merge execution preserves BOTH main and branch edits.
    const execRes = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      requireCleanDirectMerge: true,
    });
    expect(execRes.ok).toBe(true);
    const mergedCh = fs.readFileSync(path.join(mainProjectDir, 'chapters', 'ch-01.md'), 'utf8');
    expect(mergedCh).toContain(headMain);
    expect(mergedCh).toContain(tailBranch);
    const mergedYaml = YAML.parse(
      fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8'),
    );
    expect(mergedYaml.asset_cards[0].summary).toContain('北境寒霜学派');
    expect(mergedYaml.asset_cards[0].summary).toContain('星纹秘银护腕');
  });

  it('2. surfaces ±512 minimalWindow via deep_inquiry_read without full file, splices excerpt custom_value cleanly, and blocks adult terms on all_ages', async () => {
    const farPrefix = `【绝不外泄的前文远端哨兵】${'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉。'.repeat(35)}`;
    const conflictTarget = '核心分歧句：议会决定封锁北境星门三年。';
    const farSuffix = `${'春夏秋冬风云雷电霜雪冰露日月星辰山川河海。'.repeat(35)}【绝不外泄的后文远端哨兵】`;
    const baseChapter = `# 第二章\n\n${farPrefix}${conflictTarget}${farSuffix}\n`;

    writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseYaml('初始简介文本'));
    writeFile(path.join(mainProjectDir, 'chapters', 'ch-02.md'), baseChapter);
    await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline');

    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-p1-6-window',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    // Both main and branch edit the exact same middle sentence.
    writeFile(
      path.join(mainProjectDir, 'chapters', 'ch-02.md'),
      `# 第二章\n\n${farPrefix}核心分歧句：议会决定改为开放星门并派驻守军。${farSuffix}\n`,
    );
    writeFile(
      path.join(ws.shadowWorkspacePath, 'chapters', 'ch-02.md'),
      `# 第二章\n\n${farPrefix}核心分歧句：议会决定彻底摧毁星门核心反应炉。${farSuffix}\n`,
    );
    const { commitOid: branchHeadOid } = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      parentCommitOid: ws.baseCommitOid,
      message: 'overlapping middle sentence',
    });
    seedInquiryRunRow(
      ws.runId,
      ws.branchName,
      ws.baseCommitOid,
      branchHeadOid,
      ws.shadowWorkspacePath,
    );

    // Penetrate real Leader tool deep_inquiry_read!
    const readRes = await deepInquiryReadHandler({
      params: { runId: ws.runId },
      projectDir: mainProjectDir,
      sessionId: 'sess-p1-6',
      abort: new AbortController().signal,
    });
    expect(readRes.output).toContain('[minimalWindow ');
    expect(readRes.output).toContain('开放星门并派驻守军');
    expect(readRes.output).toContain('彻底摧毁星门核心反应炉');
    expect(readRes.output).not.toContain('【绝不外泄的前文远端哨兵】');
    expect(readRes.output).not.toContain('【绝不外泄的后文远端哨兵】');

    const dry = await dryRunDeepInquiryBranchMergeForTrack({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid,
    });
    expect(dry.report.conflicts).toHaveLength(1);
    const conflict = dry.report.conflicts[0]!;
    expect(conflict.minimalWindow).toBeDefined();
    expect(conflict.minimalWindow!.prefixContext.length).toBeLessThanOrEqual(512);
    expect(conflict.minimalWindow!.suffixContext.length).toBeLessThanOrEqual(512);

    // Resolve via excerpt-only custom_value and verify distant sentinels remain byte-intact.
    const fused = '开放星门并在反应炉外围加装自毁锁';
    const merged = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      selection: {
        resolutions: [{ conflictId: conflict.id, action: 'custom_value', customValue: fused }],
      },
    });
    expect(merged.ok).toBe(true);
    const diskText = fs.readFileSync(path.join(mainProjectDir, 'chapters', 'ch-02.md'), 'utf8');
    expect(diskText).toContain('【绝不外泄的前文远端哨兵】');
    expect(diskText).toContain('【绝不外泄的后文远端哨兵】');
    expect(diskText).toContain(fused);

    // Dual-track Fail-Closed guard: adult marker inside minimalWindow is caught & redacted!
    const poisonedReport = structuredClone(dry.report);
    poisonedReport.conflicts[0]!.minimalWindow!.branchExcerpt = '<!-- ADULT_ONLY --> r18 成人桥段';
    expect(hasAdultRestrictedBranchReportContent(poisonedReport)).toBe(true);

    // Live all_ages branch with adult text in branch overlap is blocked before exposing minimalWindow.
    const wsAdult = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-p1-6-adult-block',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: wsAdult.runId,
      shadowWorkspacePath: wsAdult.shadowWorkspacePath,
    });
    writeFile(
      path.join(wsAdult.shadowWorkspacePath, 'chapters', 'ch-02.md'),
      `# 第二章\n\n${farPrefix}<!-- ADULT_ONLY --> 限制级 R18 违禁内容 <!-- /ADULT_ONLY -->${farSuffix}\n`,
    );
    const { commitOid: adultHead } = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: wsAdult.shadowWorkspacePath,
      branchName: wsAdult.branchName,
      baseCommitOid: wsAdult.baseCommitOid,
      parentCommitOid: wsAdult.baseCommitOid,
      message: 'adult conflict',
    });
    const adultDry = await dryRunDeepInquiryBranchMergeForTrack({
      mainProjectPath: mainProjectDir,
      runId: wsAdult.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: wsAdult.branchName,
      baseCommitOid: wsAdult.baseCommitOid,
      branchHeadOid: adultHead,
    });
    expect(adultDry.restrictedFiles.length).toBeGreaterThan(0);
    expect(adultDry.report.conflicts).toHaveLength(0);
  });

  it('3. blocks shadow branch edits intruding on settings/*.md <!-- LOCKED --> even on fast-forward candidates', async () => {
    const ironRulesBase = [
      '---',
      'id: iron-rules',
      'type: world_rule',
      '---',
      '# 铁律总章',
      '',
      '<!-- LOCKED -->',
      '核心铁律：灵能守恒，绝不可凭空逆转生死。',
      '<!-- /LOCKED -->',
      '',
      '普通可写设定：北境星门在冬至开启，需由三位长老共同维持阵法稳定运行。',
      '',
    ].join('\n');
    writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseYaml('初始设定'));
    writeFile(path.join(mainProjectDir, 'settings', 'iron-rules.md'), ironRulesBase);
    await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline');

    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-p1-6-lock',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    // Main is UNCHANGED (main === base, pure fast-forward candidate!), branch tampers LOCKED section.
    writeFile(
      path.join(ws.shadowWorkspacePath, 'settings', 'iron-rules.md'),
      ironRulesBase.replace('绝不可凭空逆转生死', '消耗千年灵石即可逆转生死'),
    );
    const { commitOid: branchHeadOid } = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      parentCommitOid: ws.baseCommitOid,
      message: 'tamper locked section',
    });

    const dry = await dryRunDeepInquiryBranchMergeForTrack({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid,
    });
    expect(dry.report.canDirectMerge).toBe(false);
    expect(dry.report.lockedConflictCount).toBeGreaterThanOrEqual(1);
    expect(dry.report.conflicts[0]).toMatchObject({
      filePath: 'settings/iron-rules.md',
      reason: 'locked_field_protected',
      locked: true,
    });

    const execRes = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });
    expect(execRes.ok).toBe(false);
    expect(execRes.reason).toBe('unresolved_conflicts');
    expect(fs.readFileSync(path.join(mainProjectDir, 'settings', 'iron-rules.md'), 'utf8')).toBe(
      ironRulesBase,
    );
  });

  it('4. preserves non-overlapping author edits during story-sync / reExtract on settings/*.md & asset cards, and blocks overlaps with stale=1 watermark', async () => {
    const settingFile = path.join(mainProjectDir, 'settings', 'sword-lore.md');
    const baseSettingMd = [
      '---',
      'id: sword-lore',
      'type: world_rule',
      '---',
      '# 兵器志',
      '',
      '<!-- LOCKED -->',
      '锻造铁律：星陨铁仅存于北境寒渊，不可人工合成。',
      '<!-- /LOCKED -->',
      '',
      '林渊佩剑名为霜华，铸于百年前寒潭冰窟，剑身铭刻三道封印符文，平日以布帛缠裹，目前尚未觉醒第二重形态。',
      '',
    ].join('\n');
    writeFile(settingFile, baseSettingMd);
    writeFile(
      path.join(mainProjectDir, 'project.yaml'),
      makeBaseYaml(
        '林渊早年出身北境机械学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴玄铁护腕。',
      ),
    );

    // 4a. Prepare blind docs before LLM runs -> author concurrently edits beginning of writable paragraph!
    const prepared = prepareBlindSettingDocsForShellStorySync(mainProjectDir, false);
    const authorEditedMd = baseSettingMd.replace('佩剑名为霜华', '佩剑名为青霜');
    writeFile(settingFile, authorEditedMd);

    // Story-sync patch targets the TAIL of the SAME paragraph (with stale prefix mentioning old '霜华').
    const verifiedOk = verifyShellStorySyncSettingMdPatches(prepared, [
      {
        settingId: 'sword-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: {
              quote: '目前尚未觉醒第二重形态。',
              prefix:
                '林渊佩剑名为霜华，铸于百年前寒潭冰窟，剑身铭刻三道封印符文，平日以布帛缠裹，',
            },
            replacement: '已在第三章觉醒第二重寒渊形态。',
          },
        ],
      },
    ]);
    expect(verifiedOk.failedSettingMdPatches).toHaveLength(0);
    expect(verifiedOk.settingMdPatches).toHaveLength(1);

    const landed = await applyStorySyncSettingMdPatches({
      projectPath: mainProjectDir,
      settingMdPatches: verifiedOk.settingMdPatches,
      allowAdult: false,
    });
    expect(landed.appliedSettingIds).toEqual(['sword-lore']);
    expect(landed.failedSettingMdPatches).toHaveLength(0);
    const diskAfterOk = fs.readFileSync(settingFile, 'utf8');
    expect(diskAfterOk).toContain('佩剑名为青霜');
    expect(diskAfterOk).toContain('已在第三章觉醒第二重寒渊形态。');
    expect(diskAfterOk).toContain(
      '<!-- LOCKED -->\n锻造铁律：星陨铁仅存于北境寒渊，不可人工合成。\n<!-- /LOCKED -->',
    );

    // 4b. Overlapping author edit on settings/*.md -> rejected into failedSettingMdPatches & preserves stale=1!
    const prepared2 = prepareBlindSettingDocsForShellStorySync(mainProjectDir, false);
    const authorOverlapMd = diskAfterOk.replace(
      '已在第三章觉醒第二重寒渊形态。',
      '经作者改定为永不觉醒第二重形态。',
    );
    writeFile(settingFile, authorOverlapMd);

    const verifiedConflict = verifyShellStorySyncSettingMdPatches(prepared2, [
      {
        settingId: 'sword-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '已在第三章觉醒第二重寒渊形态。' },
            replacement: '已在第四章进化为星辉圣剑。',
          },
        ],
      },
    ]);
    expect(verifiedConflict.settingMdPatches).toHaveLength(0);
    expect(verifiedConflict.failedSettingMdPatches).toHaveLength(1);
    expect(verifiedConflict.failedSettingMdPatches[0]!.reason).toContain('[CONFLICT_NEEDS_REVIEW]');
    expect(fs.readFileSync(settingFile, 'utf8')).toBe(authorOverlapMd);

    const chapterId = 'ch-p1-6-stale';
    markChapterDerivationStale(mainProjectDir, chapterId, { reason: 'manual-edit' });
    const reExtractRes: ReExtractChapterResult = {
      ok: true,
      chapterId,
      storySync: {
        runId: 'reextract-p1-6',
        chapterId,
        summary: 're-extract overlap',
        patches: [],
        failedSettingMdPatches: verifiedConflict.failedSettingMdPatches,
      },
    };
    expect(hasStorySyncWatermarkBlocker(reExtractRes)).toBe(true);
    preserveChapterStaleOnStorySyncBlocker(mainProjectDir, chapterId);
    expect(isChapterDerivationStale(mainProjectDir, chapterId)).toBe(true);
    expect(readChapterDerivationStateMapReadOnly(mainProjectDir).get(chapterId)?.stale).toBe(true);

    // 4c. project.yaml asset_cards & world_setting long-text preservation + conflict blocker.
    const baselineDoc = YAML.parse(
      makeBaseYaml(
        '林渊早年出身北境机械学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴玄铁护腕。',
      ),
    ) as Record<string, unknown>;
    const authorCurrentDoc = structuredClone(baselineDoc);
    (authorCurrentDoc.asset_cards as Array<Record<string, unknown>>)[0]!.summary =
      '林渊早年出身北境寒霜学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴玄铁护腕。';
    (authorCurrentDoc.world_setting as Record<string, unknown>).premise =
      '世界前提：三千年前九座星辉观测塔镇压裂隙，各族以灵能罗盘校准航道，外环星域常年被虚空潮汐封锁。';

    const okProj = projectStorySyncPatches(
      structuredClone(authorCurrentDoc),
      [
        {
          field: 'asset_cards',
          action: 'merge',
          fieldVersion: 1,
          generatedBy: 'story-sync-agent',
          data: {
            id: 'char-lin',
            summary:
              '林渊早年出身北境机械学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴秘银星纹护腕。',
          },
        },
        {
          field: 'world_setting',
          action: 'merge',
          fieldVersion: 1,
          generatedBy: 'story-sync-agent',
          data: {
            premise:
              '世界前提：千年前九座星辉观测塔镇压裂隙，各族以灵能罗盘校准航道，外环星域在冬至会短暂开启航门。',
          },
        },
      ],
      '第3章重提取',
      undefined,
      { allowAdult: false, baselineDoc },
    );
    expect(okProj.skipped).toHaveLength(0);
    expect(okProj.envelopes).toHaveLength(2);
    const mergedCards = okProj.envelopes.find((e) => e.field === 'asset_cards')!.data as Array<{
      summary: string;
    }>;
    expect(mergedCards[0]!.summary).toContain('北境寒霜学派');
    expect(mergedCards[0]!.summary).toContain('秘银星纹护腕');
    const mergedWorld = okProj.envelopes.find((e) => e.field === 'world_setting')!.data as {
      premise: string;
    };
    expect(mergedWorld.premise).toContain('三千年前');
    expect(mergedWorld.premise).toContain('冬至会短暂开启航门');

    // Overlapping card edit via storySyncApplyHandler -> skipped with [CONFLICT_NEEDS_REVIEW] & triggers watermark blocker!
    writeFile(path.join(mainProjectDir, 'project.yaml'), YAML.stringify(authorCurrentDoc));
    const applyRes = await storySyncApplyHandler({
      params: {
        runId: 'sync-p1-6-conflict',
        autoApply: false,
        baselineDoc,
        patches: [
          {
            field: 'asset_cards',
            action: 'merge',
            fieldVersion: 1,
            generatedBy: 'story-sync-agent',
            data: {
              id: 'char-lin',
              summary:
                '林渊早年出身南境炼金工会，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴玄铁护腕。',
            },
          },
        ],
      },
      projectDir: mainProjectDir,
      sessionId: 'sess-p1-6',
      abort: new AbortController().signal,
    });
    const meta = applyRes.metadata as { skipped?: Array<{ field: string; reason: string }> };
    expect(meta.skipped?.some((s) => s.reason.includes('[CONFLICT_NEEDS_REVIEW]'))).toBe(true);
    expect(hasStorySyncWatermarkBlocker({ ok: true, skipped: meta.skipped })).toBe(true);
  });

  it('5. auto-captures project.yaml baseline without params.baselineDoc, preserves drifted-version edits, prevents M1 double-processing & keeps rawSettingMdPatches aligned', async () => {
    const baseSummary =
      '林渊早年出身北境机械学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴玄铁护腕。';
    writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseYaml(baseSummary));
    // Capture read-time baseline automatically (as runStorySync / closureChainIpc / injector do).
    captureStorySyncBaselinesFromDisk(mainProjectDir);

    // Author edits project.yaml concurrently AND bumps field_metadata versions from v1 -> v2.
    const editedDoc = YAML.parse(
      fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8'),
    ) as Record<string, unknown>;
    (editedDoc.asset_cards as Array<Record<string, unknown>>)[0]!.summary =
      '林渊早年出身北境寒霜学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴玄铁护腕。';
    (editedDoc.world_setting as Record<string, unknown>).premise =
      '世界前提：三千年前九座星辉观测塔镇压裂隙，各族以灵能罗盘校准航道，外环星域常年被虚空潮汐封锁。';
    (editedDoc.field_metadata as Record<string, { version: number }>).asset_cards!.version = 2;
    (editedDoc.field_metadata as Record<string, { version: number }>).world_setting!.version = 2;
    writeFile(path.join(mainProjectDir, 'project.yaml'), YAML.stringify(editedDoc));

    // Production call omits params.baselineDoc and sends extraction-time fieldVersion = 1.
    const autoBaseRes = await storySyncApplyHandler({
      params: {
        runId: 'sync-auto-base',
        autoApply: false,
        patches: [
          {
            field: 'asset_cards',
            action: 'merge',
            fieldVersion: 1,
            generatedBy: 'story-sync-agent',
            data: {
              id: 'char-lin',
              summary:
                '林渊早年出身北境机械学派，曾在星港担任首席维修官，性格沉稳寡言，右手常年佩戴秘银星纹护腕。',
            },
          },
          {
            field: 'world_setting',
            action: 'merge',
            fieldVersion: 1,
            generatedBy: 'story-sync-agent',
            data: {
              premise:
                '世界前提：千年前九座星辉观测塔镇压裂隙，各族以灵能罗盘校准航道，外环星域在冬至会短暂开启航门。',
            },
          },
        ],
      },
      projectDir: mainProjectDir,
      sessionId: 'sess-p1-6-b2',
      abort: new AbortController().signal,
    });
    const autoMeta = autoBaseRes.metadata as {
      patches?: Array<{ field: string; data: unknown }>;
      skipped?: Array<{ field: string; reason: string }>;
    };
    expect(autoMeta.skipped).toHaveLength(0);
    expect(autoMeta.patches).toHaveLength(2);
    const autoCard = (
      autoMeta.patches?.find((p) => p.field === 'asset_cards')?.data as Array<{ summary: string }>
    )?.[0];
    expect(autoCard?.summary).toContain('北境寒霜学派');
    expect(autoCard?.summary).toContain('秘银星纹护腕');

    // Non-long-text scalar conflict on drifted version -> rejected with [CONFLICT_NEEDS_REVIEW].
    (editedDoc.asset_cards as Array<Record<string, unknown>>)[0]!.name = '林玄';
    writeFile(path.join(mainProjectDir, 'project.yaml'), YAML.stringify(editedDoc));
    const scalarConflict = await storySyncApplyHandler({
      params: {
        runId: 'sync-scalar-conflict',
        autoApply: false,
        patches: [
          {
            field: 'asset_cards',
            action: 'merge',
            fieldVersion: 1,
            generatedBy: 'story-sync-agent',
            data: { id: 'char-lin', name: '林深' },
          },
        ],
      },
      projectDir: mainProjectDir,
      sessionId: 'sess-p1-6-b2-scalar',
      abort: new AbortController().signal,
    });
    const scalarMeta = scalarConflict.metadata as { skipped?: Array<{ reason: string }> };
    expect(scalarMeta.skipped?.some((s) => s.reason.includes('[CONFLICT_NEEDS_REVIEW]'))).toBe(
      true,
    );

    // M1-a: verifyShellStorySyncSettingMdPatches -> storySyncApplyHandler must not break re-anchored actions.
    const magicPath = path.join(mainProjectDir, 'settings', 'magic-system.md');
    const magicBase = [
      '---',
      'id: magic-system',
      'type: magic_system',
      '---',
      '前缀：北境灵能共鸣需要消耗一枚标准晶核作为启动介质，且每日上限三次。',
      '<!-- LOCKED -->',
      '铁律：死灵禁忌绝不可破。',
      '<!-- /LOCKED -->',
    ].join('\n');
    writeFile(magicPath, magicBase);
    const prepared = prepareBlindSettingDocsForShellStorySync(mainProjectDir, false);
    const magicAuthorEdited = magicBase.replace('前缀：北境灵能', '前缀：极寒北境灵能');
    writeFile(magicPath, magicAuthorEdited);

    const verified = verifyShellStorySyncSettingMdPatches(prepared, [
      {
        settingId: 'magic-system',
        actions: [
          {
            op: 'replace_span',
            anchor: {
              prefix: '前缀：北境灵能共鸣需要消耗一枚标准晶核作为启动介质，',
              quote: '且每日上限三次。',
            },
            replacement: '且满月之夜可豁免一次消耗。',
          },
        ],
      },
    ]);
    expect(verified.failedSettingMdPatches).toHaveLength(0);
    expect(verified.settingMdPatches).toHaveLength(1);

    const reanchorApply = await storySyncApplyHandler({
      params: {
        runId: 'sync-m1-reanchor',
        autoApply: true,
        patches: [],
        settingMdPatches: verified.settingMdPatches,
      },
      projectDir: mainProjectDir,
      sessionId: 'sess-m1-reanchor',
      abort: new AbortController().signal,
    });
    const reanchorMeta = reanchorApply.metadata as {
      appliedSettingMdIds?: string[];
      failedSettingMdPatches?: Array<{ code: string }>;
    };
    expect(reanchorMeta.failedSettingMdPatches).toHaveLength(0);
    expect(reanchorMeta.appliedSettingMdIds).toEqual(['magic-system']);
    const afterReanchor = fs.readFileSync(magicPath, 'utf8');
    expect(afterReanchor).toContain('极寒北境灵能');
    expect(afterReanchor).toContain('且满月之夜可豁免一次消耗。');
    expect(afterReanchor).toContain('铁律：死灵禁忌绝不可破。');

    // M1-b: filtering conflicted patch[0] keeps rawSettingMdPatches[1] aligned so forbidden update_meta is caught.
    const docAPath = path.join(mainProjectDir, 'settings', 'doc-a.md');
    const docBPath = path.join(mainProjectDir, 'settings', 'doc-b.md');
    writeFile(docAPath, '---\nid: doc-a\n---\n北境星门在冬至夜开启并释放潮汐。');
    writeFile(docBPath, '---\nid: doc-b\n---\n南境商队每年春分启程。');
    captureStorySyncBaselinesFromDisk(mainProjectDir);
    writeFile(docAPath, '---\nid: doc-a\n---\n北境星门在夏至夜开启并释放风暴。');

    const alignedRes = await storySyncApplyHandler({
      params: {
        runId: 'sync-m1-align',
        autoApply: true,
        patches: [],
        settingMdPatches: [
          {
            settingId: 'doc-a',
            actions: [
              {
                op: 'replace_span',
                anchor: { quote: '在冬至夜开启并释放潮汐。' },
                replacement: '在秋分夜关闭并封锁灵脉。',
              },
            ],
          },
          {
            settingId: 'doc-b',
            actions: [{ op: 'update_meta', tags: ['商贸'], locked: false }],
          },
        ],
      },
      projectDir: mainProjectDir,
      sessionId: 'sess-m1-align',
      abort: new AbortController().signal,
    });
    const alignedMeta = alignedRes.metadata as {
      failedSettingMdPatches?: Array<{ settingId: string; code: string; reason: string }>;
    };
    const byId = new Map((alignedMeta.failedSettingMdPatches ?? []).map((f) => [f.settingId, f]));
    expect(byId.get('doc-a')?.reason).toContain('[CONFLICT_NEEDS_REVIEW]');
    expect(byId.get('doc-b')?.code).toBe('frontmatter_span_forbidden');
  });

  it('6. settles settings/*.md concurrent drift via settleStorySyncSettingMdPatches (B3) and enforces locked-segment check even when resolvedConflicts > 0 (M5)', async () => {
    // B3: settleStorySyncSettingMdPatches (used by reExtractChapter / sync_chapter_state / applyStorySyncOnResume)
    const chapterId = 'ch-0009';
    markChapterDerivationStale(mainProjectDir, chapterId, { reason: 'author-edit' });
    const rulePath = path.join(mainProjectDir, 'settings', 'world-law.md');
    const lawBase = [
      '---',
      'id: world-law',
      'type: rule',
      '---',
      '条款一：北境行商须向星港缴纳十枚银币通行税，且须于日落前完成登记。',
      '<!-- LOCKED -->',
      '条款二：星门禁区严禁私自测绘。',
      '<!-- /LOCKED -->',
    ].join('\n');
    writeFile(rulePath, lawBase);
    captureStorySyncBaselinesFromDisk(mainProjectDir);

    // Non-overlapping concurrent author edit -> preserved & settled cleanly.
    writeFile(rulePath, lawBase.replace('条款一：北境行商', '条款一：所有外域行商'));
    const okSettle = await settleStorySyncSettingMdPatches(mainProjectDir, chapterId, {
      ok: true,
      storySync: {
        runId: 'reextract-b3-ok',
        chapterId,
        summary: 'law sync',
        patches: [],
        settingMdPatches: [
          {
            settingId: 'world-law',
            actions: [
              {
                op: 'replace_span',
                anchor: {
                  prefix: '条款一：北境行商须向星港缴纳十枚银币通行税，',
                  quote: '且须于日落前完成登记。',
                },
                replacement: '且须由长老院签发玉符。',
              },
            ],
          },
        ],
      },
    });
    expect(okSettle.blocked).toBe(false);
    expect(okSettle.appliedSettingIds).toEqual(['world-law']);
    const settledDisk = fs.readFileSync(rulePath, 'utf8');
    expect(settledDisk).toContain('所有外域行商');
    expect(settledDisk).toContain('且须由长老院签发玉符。');
    expect(settledDisk).toContain('条款二：星门禁区严禁私自测绘。');

    // Overlapping concurrent edit -> rejected into failedSettingMdPatches & preserves stale = 1.
    captureStorySyncBaselinesFromDisk(mainProjectDir);
    const overlapAuthor = settledDisk.replace('且须由长老院签发玉符。', '且免除一切夜间查验。');
    writeFile(rulePath, overlapAuthor);
    const conflictSettle = await settleStorySyncSettingMdPatches(mainProjectDir, chapterId, {
      ok: true,
      storySync: {
        runId: 'reextract-b3-conflict',
        chapterId,
        summary: 'law sync conflict',
        patches: [],
        settingMdPatches: [
          {
            settingId: 'world-law',
            actions: [
              {
                op: 'replace_span',
                anchor: { quote: '且须由长老院签发玉符。' },
                replacement: '且须缴纳双倍灵石押金。',
              },
            ],
          },
        ],
      },
    });
    expect(conflictSettle.blocked).toBe(true);
    expect(conflictSettle.appliedSettingIds).toEqual([]);
    expect(conflictSettle.failedSettingMdPatches[0]?.reason).toContain('[CONFLICT_NEEDS_REVIEW]');
    expect(fs.readFileSync(rulePath, 'utf8')).toBe(overlapAuthor);
    expect(readChapterDerivationStateMapReadOnly(mainProjectDir).get(chapterId)?.stale).toBe(true);

    // M5: when main adds a NEW <!-- LOCKED --> segment (absent from base) AND another conflict is resolved,
    // verifyMainLockedSegmentsPreserved must still catch tampering of the new locked block.
    const m5File = path.join(mainProjectDir, 'settings', 'm5-lock.md');
    const m5Base = [
      '---',
      'id: m5-lock',
      '---',
      '第一段：星港旧秩序维持百年。',
      '第二段：外环航道保持中立。',
    ].join('\n');
    writeFile(m5File, m5Base);
    writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseYaml('林渊设定基线摘要。'));
    await ensureProjectGitBaselineCommit(mainProjectDir, 'm5-base');
    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-p1-6-m5',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });
    // Main edits line 1 AND wraps line 2 in a NEW <!-- LOCKED --> section.
    const m5Main = [
      '---',
      'id: m5-lock',
      '---',
      '第一段：星港议会重组秩序。',
      '<!-- LOCKED -->',
      '第二段：外环航道保持中立。',
      '<!-- /LOCKED -->',
    ].join('\n');
    writeFile(m5File, m5Main);
    // Branch edits line 1 differently AND leaves line 2 unlocked & modified.
    const m5Branch = [
      '---',
      'id: m5-lock',
      '---',
      '第一段：星港军团接管秩序。',
      '第二段：外环航道已被帝国封锁。',
    ].join('\n');
    writeFile(path.join(ws.shadowWorkspacePath, 'settings', 'm5-lock.md'), m5Branch);
    const { commitOid: m5Head } = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      parentCommitOid: ws.baseCommitOid,
      message: 'm5 branch edit',
    });

    const dryM5 = await dryRunDeepInquiryBranchMergeForTrack({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid: m5Head,
    });
    expect(dryM5.report.conflicts.length).toBeGreaterThanOrEqual(1);

    // Resolving ALL unlocked conflicts via take_branch produces resolvedConflicts > 0 and drops
    // main's newly added <!-- LOCKED --> block -> M5 check must still fire and block the merge.
    const execM5 = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      effectiveRatingTrack: 'all_ages',
      branchName: ws.branchName,
      baseCommitOid: ws.baseCommitOid,
      branchHeadOid: m5Head,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      selection: {
        resolutions: dryM5.report.conflicts.map((c) => ({
          conflictId: c.id,
          action: 'take_branch' as const,
        })),
      },
    });
    expect(execM5.ok).toBe(false);
    expect(execM5.reason).toBe('unresolved_conflicts');
    expect(
      execM5.report?.conflicts.some(
        (c) =>
          c.filePath === 'settings/m5-lock.md' && c.reason === 'locked_field_protected' && c.locked,
      ),
    ).toBe(true);
    expect(fs.readFileSync(m5File, 'utf8')).toBe(m5Main);
  });
});
