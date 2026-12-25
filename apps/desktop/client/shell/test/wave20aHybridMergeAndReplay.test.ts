import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BranchJournalFile, BranchJournalOp } from '@closure/shared-contracts';
import { closeAllDbs, getDb } from '../main/db/index';
import { readFeedbackLedger } from '../main/db/feedbackLedgerRepository';
import { ensureProject } from '../main/db/projectRepository';
import { getCustomWorldTable } from '../main/db/worldCustomTablesRepository';
import { listWorldPatches } from '../main/db/worldStateRepository';
import { allowWritableProjectRoot, revokeWritableProjectRoot } from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  isShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import { subscribeToolEventsInternal, type ToolEvent } from '../main/core/toolNotify';
import {
  commitShadowTreeToProjectBranch,
  ensureProjectGitBaselineCommit,
  readCommitFileMap,
} from '../main/runtime/deepInquiry/branchGitPlumbing';
import { replayBranchJournal } from '../main/runtime/deepInquiry/branchJournalReplay';
import {
  discardDeepInquiryBranch,
  dryRunDeepInquiryBranchMerge,
  executeDeepInquiryBranchMerge,
  findDualTrackRestrictedMergedFiles,
  hasAdultRestrictedBranchReportContent,
  hasBranchAdultRestrictedText,
  hasBranchAdultRestrictedValue,
  stripBenignNegativeAdultSchemaFlags,
} from '../main/runtime/deepInquiry/branchMergeCoordinator';
import {
  appendBranchJournalOp,
  cleanupShadowBranchWorkspace,
  createShadowBranchWorkspace,
} from '../main/runtime/deepInquiry/branchShadowWorkspace';
import {
  buildFileDiffSummary,
  mergeAtlasJsonThreeWay,
  mergeProjectYamlThreeWay,
  mergeTextThreeWay,
} from '../main/runtime/deepInquiry/branchStructuredMerge';
import { splitProjectDocumentIntoShards } from '../main/sync/projectCanonShards';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import {
  acquireGlobalHindsightDbForRead,
  acquireProjectHindsightDbForRead,
  closeAllHindsightDbs,
} from '../main/runtime/hindsight/store';

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeBaseProjectYaml(overrides: Record<string, unknown> = {}): string {
  return YAML.stringify({
    meta: { id: 'work-01', title: '星海纪元', version: 2, updated_at: '2026-12-01T00:00:00.000Z' },
    creative_brief: { logline: '原始一句话核心概念', genre: 'scifi' },
    asset_cards: [
      { id: 'char-a', type: 'character', name: '林渊', role: '主角', summary: '初始简介' },
      { id: 'char-b', type: 'character', name: '苏晴', role: '副手', summary: '领航员' },
    ],
    outline_v2: {
      main_goal: '寻找失落航标',
      phases: [{ id: 'phase-1', title: '第一卷：启航', summary: '初始卷纲' }],
      story_units: [{ id: 'unit-1', title: '单元一', summary: '初始单元' }],
    },
    episode_outlines: [{ id: 'ep-1', title: '第1集', goal: '逃离空间站' }],
    scene_graph: {
      nodes: [
        {
          id: 'sc-1',
          title: '机库对峙',
          summary: '旧场次摘要',
          craftBlueprint: { sceneWeight: 'standard', polarityIn: '-', polarityOut: '+' },
        },
      ],
      edges: [{ id: 'edge-1', from: 'sc-1', to: 'sc-2' }],
    },
    field_metadata: {
      creative_brief: { version: 1, source: 'user', locked: false },
      asset_cards: { version: 1, source: 'user', locked: false },
      outline: { version: 1, source: 'user', locked: false },
    },
    ...overrides,
  });
}

describe('Wave 20A Hybrid 3-Way Merge Engine, Journal Replay & Serial Branch Coordinator', () => {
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
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-w20a-merge-'));
    fakeHomeDir = path.join(tmpRoot, 'home');
    mainProjectDir = path.join(tmpRoot, 'novel-main');
    userDataDir = path.join(tmpRoot, 'user-data');
    fs.mkdirSync(fakeHomeDir, { recursive: true });
    fs.mkdirSync(mainProjectDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHomeDir);
    allowWritableProjectRoot(mainProjectDir);

    writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseProjectYaml());
    writeFile(
      path.join(mainProjectDir, 'chapters', 'ch-01.md'),
      ['# 第一章 启航', '', '机库灯光昏暗。', '', '林渊握紧钥匙。', '', '警报突然响起。'].join(
        '\n',
      ) + '\n',
    );
    writeFile(
      path.join(mainProjectDir, 'maps', 'atlas.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          projectId: 'p-1',
          revision: 1,
          history: [],
          receipts: {},
          domains: {},
          frames: {},
          floors: {},
          objects: {
            'obj-port': {
              objectId: 'obj-port',
              version: 0,
              kind: 'settlement',
              title: '旧港',
              domainId: 'd1',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          connections: {},
          maps: {},
          layers: {},
          features: {},
          bindings: {},
          assets: {},
        },
        null,
        2,
      ),
    );
  });

  afterEach(async () => {
    for (const item of cleanupRuns.splice(0, cleanupRuns.length)) {
      try {
        await cleanupShadowBranchWorkspace(item);
      } catch {
        /* ignore */
      }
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
      closeAllDbs();
    } catch {
      /* ignore */
    }
    homedirSpy.mockRestore();
    revokeWritableProjectRoot(mainProjectDir);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('1. merges disjoint project.yaml entity & nested craftBlueprint edits with 0 false conflicts and bumps meta.version', () => {
    const baseYaml = makeBaseProjectYaml();
    const mainDoc = YAML.parse(baseYaml);
    mainDoc.meta.version = 3;
    mainDoc.asset_cards[0].summary = '主线完善：林渊曾是前舰队首席工程师';
    mainDoc.scene_graph.nodes[0].craftBlueprint.sceneWeight = 'anchor';

    const branchDoc = YAML.parse(baseYaml);
    branchDoc.meta.version = 5;
    branchDoc.outline_v2.phases.push({
      id: 'phase-2',
      title: '第二卷：深空暗流',
      summary: '分支新增卷纲',
    });
    branchDoc.scene_graph.nodes[0].craftBlueprint.polarityOut = '++';
    branchDoc.scene_graph.nodes.push({ id: 'sc-2', title: '跃迁奇点', summary: '分支新增场景' });

    const res = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
    });
    expect(res.conflicts).toHaveLength(0);
    expect(res.changed).toBe(true);
    const merged = YAML.parse(res.mergedYaml);
    expect(merged.meta.version).toBe(6);
    expect(merged.asset_cards.find((c: { id: string }) => c.id === 'char-a').summary).toBe(
      '主线完善：林渊曾是前舰队首席工程师',
    );
    expect(merged.outline_v2.phases.map((p: { id: string }) => p.id)).toEqual([
      'phase-1',
      'phase-2',
    ]);
    const sc1 = merged.scene_graph.nodes.find((n: { id: string }) => n.id === 'sc-1');
    expect(sc1.craftBlueprint.sceneWeight).toBe('anchor');
    expect(sc1.craftBlueprint.polarityOut).toBe('++');
    expect(merged.scene_graph.nodes.some((n: { id: string }) => n.id === 'sc-2')).toBe(true);
  });

  it('2. emits exact StructuredMergeConflict on same-entity same-field edit and honors take_branch / keep_main / custom_value', () => {
    const baseYaml = makeBaseProjectYaml();
    const mainDoc = YAML.parse(baseYaml);
    mainDoc.asset_cards[0].summary = '主线设定：冷静克制的观察者';
    const branchDoc = YAML.parse(baseYaml);
    branchDoc.asset_cards[0].summary = '分支设定：孤注一掷的复仇者';

    const unresolved = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
    });
    expect(unresolved.conflicts).toHaveLength(1);
    const c = unresolved.conflicts[0]!;
    expect(c).toMatchObject({
      filePath: 'project.yaml',
      domain: 'asset_cards',
      entityId: 'char-a',
      fieldPath: 'summary',
      reason: 'both_modified',
    });

    const takeBranch = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
      selection: { resolutions: [{ conflictId: c.id, action: 'take_branch' }] },
    });
    expect(takeBranch.conflicts).toHaveLength(0);
    expect(YAML.parse(takeBranch.mergedYaml).asset_cards[0].summary).toBe(
      '分支设定：孤注一掷的复仇者',
    );

    const keepMain = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
      selection: { resolutions: [{ conflictId: c.id, action: 'keep_main' }] },
    });
    expect(keepMain.conflicts).toHaveLength(0);
    expect(YAML.parse(keepMain.mergedYaml).asset_cards[0].summary).toBe(
      '主线设定：冷静克制的观察者',
    );

    const custom = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
      selection: {
        resolutions: [
          {
            conflictId: c.id,
            action: 'custom_value',
            customValue: '融合版：外表克制但暗藏复仇火焰',
          },
        ],
      },
    });
    expect(custom.conflicts).toHaveLength(0);
    expect(YAML.parse(custom.mergedYaml).asset_cards[0].summary).toBe(
      '融合版：外表克制但暗藏复仇火焰',
    );
  });

  it('3. protects field_metadata.locked fields unless explicit resolution or allowLockedOverride is passed', () => {
    const baseYaml = makeBaseProjectYaml({
      field_metadata: { creative_brief: { version: 2, source: 'user', locked: true } },
    });
    const branchDoc = YAML.parse(baseYaml);
    branchDoc.creative_brief.logline = '分支企图改写被锁定的核心概念';

    const blocked = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml: YAML.stringify(branchDoc),
    });
    expect(blocked.conflicts).toHaveLength(1);
    const lockConflict = blocked.conflicts[0]!;
    expect(lockConflict).toMatchObject({
      reason: 'locked_field_protected',
      locked: true,
      recommendedResolution: 'keep_main',
    });
    expect(YAML.parse(blocked.mergedYaml).creative_brief.logline).toBe('原始一句话核心概念');

    const resolved = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml: YAML.stringify(branchDoc),
      selection: { resolutions: [{ conflictId: lockConflict.id, action: 'take_branch' }] },
    });
    expect(resolved.conflicts).toHaveLength(0);
    expect(YAML.parse(resolved.mergedYaml).creative_brief.logline).toBe(
      '分支企图改写被锁定的核心概念',
    );

    const overridden = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml: YAML.stringify(branchDoc),
      selection: { allowLockedOverride: true },
    });
    expect(overridden.conflicts).toHaveLength(0);
    expect(YAML.parse(overridden.mergedYaml).creative_brief.logline).toBe(
      '分支企图改写被锁定的核心概念',
    );
  });

  it('4. merges maps/atlas.json disjoint edits cleanly and detects same-object field conflicts', () => {
    const baseObj = {
      schemaVersion: 1,
      projectId: 'p-1',
      revision: 1,
      history: [],
      receipts: {},
      domains: {},
      frames: {},
      floors: {},
      connections: {},
      maps: {},
      layers: {},
      features: {},
      bindings: {},
      assets: {},
      objects: {
        'obj-1': {
          objectId: 'obj-1',
          version: 0,
          kind: 'settlement',
          title: '灰塔城',
          domainId: 'd1',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
    };
    const mainObj = structuredClone(baseObj);
    mainObj.revision = 2;
    (mainObj.objects as Record<string, unknown>)['obj-main'] = {
      objectId: 'obj-main',
      version: 0,
      kind: 'landmark',
      title: '主线新地标',
      domainId: 'd1',
      sourceRefs: [],
      adoption: 'adopted',
    };
    const branchObj = structuredClone(baseObj);
    branchObj.revision = 3;
    (branchObj.objects as Record<string, unknown>)['obj-branch'] = {
      objectId: 'obj-branch',
      version: 0,
      kind: 'building',
      title: '分支新据点',
      domainId: 'd1',
      sourceRefs: [],
      adoption: 'adopted',
    };

    const cleanRes = mergeAtlasJsonThreeWay({
      baseJson: JSON.stringify(baseObj),
      mainJson: JSON.stringify(mainObj),
      branchJson: JSON.stringify(branchObj),
    });
    expect(cleanRes.conflicts).toHaveLength(0);
    const parsed = JSON.parse(cleanRes.mergedJson);
    expect(parsed.revision).toBe(4);
    expect(parsed.objects['obj-main'].title).toBe('主线新地标');
    expect(parsed.objects['obj-branch'].title).toBe('分支新据点');

    mainObj.objects['obj-1'].title = '白塔城';
    branchObj.objects['obj-1'].title = '黑塔城';
    const conflictRes = mergeAtlasJsonThreeWay({
      baseJson: JSON.stringify(baseObj),
      mainJson: JSON.stringify(mainObj),
      branchJson: JSON.stringify(branchObj),
    });
    expect(conflictRes.conflicts).toHaveLength(1);
    expect(conflictRes.conflicts[0]).toMatchObject({
      filePath: 'maps/atlas.json',
      domain: 'atlas',
      entityId: 'objects:obj-1',
      fieldPath: 'title',
    });
  });

  it('5. performs pure-JS LCS 3-way Markdown line merge for disjoint edits and detects overlapping conflicts', () => {
    const baseText = ['第一段开场。', '第二段过渡。', '第三段发展。', '第四段结尾。', ''].join(
      '\n',
    );
    const mainText = [
      '第一段开场（主线润色）。',
      '第二段过渡。',
      '第三段发展。',
      '第四段结尾。',
      '',
    ].join('\n');
    const branchText = [
      '第一段开场。',
      '第二段过渡。',
      '第三段发展。',
      '第四段结尾（分支加悬念）。',
      '',
    ].join('\n');

    const clean = mergeTextThreeWay({
      baseText,
      mainText,
      branchText,
      filePath: 'chapters/ch-01.md',
    });
    expect(clean.conflicts).toHaveLength(0);
    expect(clean.mergedText).toContain('第一段开场（主线润色）。');
    expect(clean.mergedText).toContain('第四段结尾（分支加悬念）。');

    const mainOverlap = [
      '第一段开场。',
      '第二段主线改写。',
      '第三段发展。',
      '第四段结尾。',
      '',
    ].join('\n');
    const branchOverlap = [
      '第一段开场。',
      '第二段分支改写。',
      '第三段发展。',
      '第四段结尾。',
      '',
    ].join('\n');
    const conflict = mergeTextThreeWay({
      baseText,
      mainText: mainOverlap,
      branchText: branchOverlap,
      filePath: 'chapters/ch-01.md',
    });
    expect(conflict.conflicts).toHaveLength(1);
    expect(conflict.conflicts[0]!.reason).toBe('both_modified');

    const resolved = mergeTextThreeWay({
      baseText,
      mainText: mainOverlap,
      branchText: branchOverlap,
      filePath: 'chapters/ch-01.md',
      selection: {
        resolutions: [
          {
            conflictId: conflict.conflicts[0]!.id,
            action: 'custom_value',
            customValue: '第二段合流版。',
          },
        ],
      },
    });
    expect(resolved.conflicts).toHaveLength(0);
    expect(resolved.mergedText).toContain('第二段合流版。');
  });

  it('6. respects uncommitted working-tree edits on main during dry-run and preserves them in preMergeSnapshotOid', async () => {
    const baseline = await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline');
    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-uncommitted',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    writeFile(
      path.join(ws.shadowWorkspacePath, 'chapters', 'ch-01.md'),
      [
        '# 第一章 启航',
        '',
        '机库灯光昏暗。',
        '',
        '林渊握紧钥匙。',
        '',
        '警报突然响起，引擎轰鸣。',
      ].join('\n') + '\n',
    );
    const branchCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      parentCommitOid: baseline.headOid,
      message: 'branch ending',
    });

    // Uncommitted working-tree edit on main
    writeFile(
      path.join(mainProjectDir, 'chapters', 'ch-01.md'),
      [
        '# 第一章 启航（未提交主线改稿）',
        '',
        '机库灯光昏暗。',
        '',
        '林渊握紧钥匙。',
        '',
        '警报突然响起。',
      ].join('\n') + '\n',
    );

    const dry = await dryRunDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      branchHeadOid: branchCommit.commitOid,
    });
    expect(dry.status).toBe('clean');
    expect(dry.canDirectMerge).toBe(true);

    const execRes = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      branchHeadOid: branchCommit.commitOid,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      effectiveRatingTrack: 'all_ages',
    });
    expect(execRes.ok).toBe(true);
    expect(execRes.preMergeSnapshotOid).not.toBe(baseline.headOid);

    const preSnap = await readCommitFileMap({
      mainProjectPath: mainProjectDir,
      commitOid: execRes.preMergeSnapshotOid!,
    });
    expect(Buffer.from(preSnap.get('chapters/ch-01.md')!).toString('utf8')).toContain(
      '未提交主线改稿',
    );

    const finalText = fs.readFileSync(path.join(mainProjectDir, 'chapters', 'ch-01.md'), 'utf8');
    expect(finalText).toContain('未提交主线改稿');
    expect(finalText).toContain('引擎轰鸣');
  });

  it('7. merges 2 concurrent branches serially: Branch 1 merges cleanly, Branch 2 detects conflict vs updated main and resolves', async () => {
    const baseline = await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline');
    const ws1 = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-serial-1',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    const ws2 = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-serial-2',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push(
      {
        mainProjectPath: mainProjectDir,
        runId: ws1.runId,
        shadowWorkspacePath: ws1.shadowWorkspacePath,
      },
      {
        mainProjectPath: mainProjectDir,
        runId: ws2.runId,
        shadowWorkspacePath: ws2.shadowWorkspacePath,
      },
    );

    const doc1 = YAML.parse(
      fs.readFileSync(path.join(ws1.shadowWorkspacePath, 'project.yaml'), 'utf8'),
    );
    doc1.asset_cards[0].summary = '分支1改写：沉默寡言';
    writeFile(path.join(ws1.shadowWorkspacePath, 'project.yaml'), YAML.stringify(doc1));
    const c1 = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws1.shadowWorkspacePath,
      branchName: ws1.branchName,
      baseCommitOid: baseline.headOid,
      parentCommitOid: baseline.headOid,
      message: 'b1',
    });

    const doc2 = YAML.parse(
      fs.readFileSync(path.join(ws2.shadowWorkspacePath, 'project.yaml'), 'utf8'),
    );
    doc2.asset_cards[0].summary = '分支2改写：锋芒毕露';
    doc2.outline_v2.phases.push({ id: 'phase-b2', title: '分支2新卷', summary: '并行新增' });
    writeFile(path.join(ws2.shadowWorkspacePath, 'project.yaml'), YAML.stringify(doc2));
    const c2 = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws2.shadowWorkspacePath,
      branchName: ws2.branchName,
      baseCommitOid: baseline.headOid,
      parentCommitOid: baseline.headOid,
      message: 'b2',
    });

    const events: ToolEvent[] = [];
    const unsub = subscribeToolEventsInternal((e) => events.push(e));
    try {
      const m1 = await executeDeepInquiryBranchMerge({
        mainProjectPath: mainProjectDir,
        runId: ws1.runId,
        branchName: ws1.branchName,
        baseCommitOid: baseline.headOid,
        branchHeadOid: c1.commitOid,
        shadowWorkspacePath: ws1.shadowWorkspacePath,
        effectiveRatingTrack: 'all_ages',
      });
      expect(m1.ok).toBe(true);
      expect(fs.existsSync(ws1.shadowWorkspacePath)).toBe(false);
      expect(events.some((e) => e.type === 'outline:changed')).toBe(true);
      expect(events.some((e) => e.type === 'git:changed')).toBe(true);

      const m2Blocked = await executeDeepInquiryBranchMerge({
        mainProjectPath: mainProjectDir,
        runId: ws2.runId,
        branchName: ws2.branchName,
        baseCommitOid: baseline.headOid,
        branchHeadOid: c2.commitOid,
        shadowWorkspacePath: ws2.shadowWorkspacePath,
        effectiveRatingTrack: 'all_ages',
      });
      expect(m2Blocked.ok).toBe(false);
      expect(m2Blocked.reason).toBe('unresolved_conflicts');
      expect(
        YAML.parse(fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8'))
          .asset_cards[0].summary,
      ).toBe('分支1改写：沉默寡言');

      const m2Resolved = await executeDeepInquiryBranchMerge({
        mainProjectPath: mainProjectDir,
        runId: ws2.runId,
        branchName: ws2.branchName,
        baseCommitOid: baseline.headOid,
        branchHeadOid: c2.commitOid,
        shadowWorkspacePath: ws2.shadowWorkspacePath,
        effectiveRatingTrack: 'all_ages',
        selection: {
          resolutions: [
            {
              conflictId: m2Blocked.report.conflicts[0]!.id,
              action: 'custom_value',
              customValue: '融合：沉默却锋芒毕露',
            },
          ],
        },
      });
      expect(m2Resolved.ok).toBe(true);
      const finalDoc = YAML.parse(
        fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8'),
      );
      expect(finalDoc.asset_cards[0].summary).toBe('融合：沉默却锋芒毕露');
      expect(finalDoc.outline_v2.phases.some((p: { id: string }) => p.id === 'phase-b2')).toBe(
        true,
      );
    } finally {
      unsub();
    }
  });

  it('8. replays SQLite/Hindsight journal idempotently, rejects R18 ops on all_ages, never writes global DB, and blocks 00000 sandbox', () => {
    getDb();
    const reg = ensureProject({
      localFingerprint: mainProjectDir,
      path: mainProjectDir,
      name: '星海纪元',
      type: 'novel',
    });

    const ops: BranchJournalOp[] = [
      {
        opId: 'op-tbl-def',
        kind: 'world_table_define',
        createdAt: '2026-12-05T00:00:00.000Z',
        payload: {
          schema: {
            tableId: 'tbl-gold',
            name: '主角资产',
            category: 'inventory_ledger',
            mode: 'singleton_kv',
            columns: [{ key: 'gold', label: '星币', type: 'number', min: 0 }],
          },
          rows: [{ rowKey: 'hero', values: { gold: 100 } }],
        },
      },
      {
        opId: 'op-tbl-mut',
        kind: 'world_table_mutate',
        createdAt: '2026-12-05T00:00:01.000Z',
        payload: {
          tableId: 'tbl-gold',
          op: { op: 'add', rowKey: 'hero', column: 'gold', amount: 50 },
          storyTime: 1,
        },
      },
      {
        opId: 'op-world-ev',
        kind: 'write_world_events',
        createdAt: '2026-12-05T00:00:02.000Z',
        payload: {
          slice: { id: 'ep-1:sc-1', storyTime: 1, title: '机库事件', episodeId: 'ep-1' },
          subjects: [{ id: 'char-a', type: 'character', name: '林渊', firstSeenStoryTime: 1 }],
          patches: [
            {
              subjectId: 'char-a',
              path: '/location',
              op: 'replace',
              value: 'hangar',
              axis: 'physical',
            },
          ],
        },
      },
      {
        opId: 'op-fb',
        kind: 'feedback_ledger_write',
        createdAt: '2026-12-05T00:00:03.000Z',
        payload: {
          episodeId: 'ep-1',
          artifactKey: 'review.latest',
          payload: { score: 92, summary: '节奏紧凑' },
        },
      },
      {
        opId: 'op-hs-ok',
        kind: 'hindsight_retain_project',
        createdAt: '2026-12-05T00:00:04.000Z',
        payload: {
          domain: 'prose_style',
          source: 'author_explicit',
          scope: 'global',
          content: '描写飞船推进器时少用抽象比喻，多用触觉震动。',
        },
      },
      {
        opId: 'op-hs-r18',
        kind: 'hindsight_retain_project',
        createdAt: '2026-12-05T00:00:05.000Z',
        ratingTrack: 'adult_only',
        payload: {
          domain: 'prose_style',
          source: 'author_explicit',
          ratingScope: 'adult_only',
          content: 'R18 成人私密描写偏好',
        },
      },
      {
        opId: 'op-global-note',
        kind: 'global_proposal_note',
        createdAt: '2026-12-05T00:00:06.000Z',
        summary: '建议升格跨书通用原则',
        payload: { content: '开篇三章必须给出可验证目标', domain: 'narrative_craft' },
      },
    ];

    const journal: BranchJournalFile = {
      version: 1,
      runId: 'run-journal-1',
      branchName: 'di/run-journal-1',
      baseCommitOid: 'a'.repeat(40),
      ops,
    };

    const first = replayBranchJournal({
      mainProjectPath: mainProjectDir,
      journal,
      effectiveRatingTrack: 'all_ages',
    });
    expect(first.failedOps).toEqual([]);
    expect(first.ok).toBe(true);
    expect(first.appliedOpIds).toEqual([
      'op-tbl-def',
      'op-tbl-mut',
      'op-world-ev',
      'op-fb',
      'op-hs-ok',
    ]);
    expect(first.rejectedOps).toHaveLength(1);
    expect(first.rejectedOps[0]).toMatchObject({
      opId: 'op-hs-r18',
      reason: 'dual_track_adult_rejected',
    });
    expect(first.globalProposalsToSurface).toHaveLength(1);
    expect(first.hindsightChanged).toBe(true);
    expect(first.worldChanged).toBe(true);

    expect(getCustomWorldTable(reg.projectId, 'tbl-gold')?.rows[0]?.values.gold).toBe(150);
    expect(listWorldPatches(reg.projectId, 'char-a').length).toBeGreaterThanOrEqual(1);
    expect(readFeedbackLedger(reg.projectId, 'ep-1', 'review.latest')?.payload).toEqual({
      score: 92,
      summary: '节奏紧凑',
    });
    expect(acquireGlobalHindsightDbForRead()).toBeNull();
    const hsReader = acquireProjectHindsightDbForRead(mainProjectDir);
    expect(hsReader).not.toBeNull();
    expect(
      (hsReader!.db.prepare('SELECT COUNT(*) as c FROM hs_memory_units').get() as { c: number }).c,
    ).toBe(1);
    hsReader!.dispose();

    // Idempotency: re-running exact same journal does NOT double-add gold (+50) or duplicate Hindsight row
    const second = replayBranchJournal({
      mainProjectPath: mainProjectDir,
      journal,
      effectiveRatingTrack: 'all_ages',
    });
    expect(second.appliedOpIds).toHaveLength(0);
    expect(second.skippedDuplicateOpIds).toContain('op-tbl-mut');
    expect(second.skippedDuplicateOpIds).toContain('op-hs-ok');
    expect(getCustomWorldTable(reg.projectId, 'tbl-gold')?.rows[0]?.values.gold).toBe(150);

    // 00000 showcase sandbox rejection
    const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    fs.mkdirSync(showcaseDir, { recursive: true });
    let caughtErr: unknown;
    try {
      replayBranchJournal({
        mainProjectPath: showcaseDir,
        journal,
        effectiveRatingTrack: 'all_ages',
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(isShowcaseSandboxReadonlyError(caughtErr)).toBe(true);
  });

  it('9. discards branch ref + shadow dir cleanly with zero mutation to main and updates inquiry.sqlite', async () => {
    const baseline = await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline');
    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-discard-1',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    writeFile(path.join(ws.shadowWorkspacePath, 'settings', 'temp-idea.md'), '# 临时点子\n');
    await appendBranchJournalOp(ws.shadowWorkspacePath, {
      opId: 'op-discard-note',
      kind: 'global_proposal_note',
      createdAt: '2026-12-05T00:00:00.000Z',
      payload: { content: '废弃提案' },
    });
    const brCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      parentCommitOid: baseline.headOid,
      message: 'temp',
    });

    const now = Date.now();
    const store = getDeepInquiryStore(mainProjectDir);
    store.insertRun({
      summary: {
        runId: ws.runId,
        projectPath: mainProjectDir,
        slug: `20261205-${ws.runId}`,
        mode: 'research',
        title: '测试废弃分支',
        rootQuestion: '探索分支方向',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'running',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 1,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 100,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: `research/20261205-${ws.runId}`,
        createdAtMs: now,
        updatedAtMs: now,
        branchMetadata: {
          workspaceMode: 'branch_workspace',
          branchName: ws.branchName,
          baseCommitOid: baseline.headOid,
          headCommitOid: brCommit.commitOid,
          shadowWorkspacePath: ws.shadowWorkspacePath,
          mergeStatus: 'active',
          commitCount: 1,
          journalOpCount: 1,
        },
      },
      config: {
        depth: 5,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
        workspaceMode: 'branch_workspace',
      },
    });

    const mainHeadBefore = await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' });
    const discardRes = await discardDeepInquiryBranch({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
    });

    expect(discardRes).toEqual({ ok: true, branchName: ws.branchName, refDeleted: true });
    expect(fs.existsSync(ws.shadowWorkspacePath)).toBe(false);
    expect(fs.existsSync(path.join(mainProjectDir, 'settings', 'temp-idea.md'))).toBe(false);
    expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(mainHeadBefore);
    expect(await git.listBranches({ fs, dir: mainProjectDir })).not.toContain(ws.branchName);

    const metaAfter = store.getRunBranchMetadata(ws.runId);
    expect(metaAfter?.mergeStatus).toBe('discarded');
    expect(metaAfter?.shadowWorkspacePath).toBeUndefined();
  });

  // ── Verifier Regression Tests (P0-1, P0-3, P1-3, P1-4, P2-1b) ──

  it('10. [P0-1] preserves real <main>/materials/* files intact after merge even without passing preservedTopLevelDirs', async () => {
    writeFile(
      path.join(mainProjectDir, 'materials', 'lore-ref.md'),
      '# 珍贵参考资料\n绝不可被删。\n',
    );
    const baseline = await ensureProjectGitBaselineCommit(
      mainProjectDir,
      'baseline-with-materials',
    );
    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-mat-safe',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    writeFile(path.join(ws.shadowWorkspacePath, 'settings', 'new-note.md'), '# 分支新设定\n');
    const brCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      parentCommitOid: baseline.headOid,
      message: 'branch note without explicit preservedTopLevelDirs',
    });

    const mergeRes = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      branchHeadOid: brCommit.commitOid,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      effectiveRatingTrack: 'all_ages',
    });
    expect(mergeRes.ok).toBe(true);
    expect(fs.existsSync(path.join(mainProjectDir, 'materials', 'lore-ref.md'))).toBe(true);
    expect(
      fs.readFileSync(path.join(mainProjectDir, 'materials', 'lore-ref.md'), 'utf8'),
    ).toContain('绝不可被删');
    expect(fs.existsSync(path.join(mainProjectDir, 'settings', 'new-note.md'))).toBe(true);
  });

  it('11. [P0-3] enforces nested field_metadata.locked, entity-scoped locks, entity lockLevel & locked entity deletion when main is unchanged', () => {
    const baseYaml = makeBaseProjectYaml({
      creative_brief: { logline: '原始核心', controllingIdea: '自由须付出代价' },
      asset_cards: [
        {
          id: 'char-a',
          type: 'character',
          name: '林渊',
          lockLevel: 'full_card',
          summary: '锁定主角',
        },
        { id: 'char-b', type: 'character', name: '苏晴', summary: '副手原简介' },
      ],
      field_metadata: {
        'creative_brief.controllingIdea': { version: 1, source: 'user', locked: true },
        'asset_cards.char-b.summary': { version: 1, source: 'user', locked: true },
      },
    });

    // Branch edits locked nested field, edits unlocked sibling, deletes locked char-a, edits entity-scoped locked char-b.summary
    const branchDoc = YAML.parse(baseYaml);
    branchDoc.creative_brief.controllingIdea = '分支篡改主旨';
    branchDoc.creative_brief.logline = '分支更新未锁定核心';
    branchDoc.asset_cards = [
      { id: 'char-b', type: 'character', name: '苏晴', summary: '分支篡改副手简介' },
    ];

    const res = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml: YAML.stringify(branchDoc),
    });
    expect(res.conflicts.length).toBe(3);
    expect(
      res.conflicts.every((c) => c.reason === 'locked_field_protected' && c.locked === true),
    ).toBe(true);
    const merged = YAML.parse(res.mergedYaml);
    expect(merged.creative_brief.controllingIdea).toBe('自由须付出代价');
    expect(merged.creative_brief.logline).toBe('分支更新未锁定核心');
    expect(merged.asset_cards.some((c: { id: string }) => c.id === 'char-a')).toBe(true);
    expect(merged.asset_cards.find((c: { id: string }) => c.id === 'char-b').summary).toBe(
      '副手原简介',
    );

    // Atlas entity lock with unchanged main
    const baseAtlas = JSON.stringify({
      schemaVersion: 1,
      projectId: 'p-1',
      revision: 1,
      history: [],
      receipts: {},
      domains: {},
      frames: {},
      floors: {},
      connections: {},
      maps: {},
      layers: {},
      features: {},
      bindings: {},
      assets: {},
      objects: {
        'obj-lock': {
          objectId: 'obj-lock',
          version: 0,
          kind: 'landmark',
          title: '圣殿',
          domainId: 'd1',
          sourceRefs: [],
          adoption: 'adopted',
          locks: [{ ownerId: 'author', reason: 'pin' }],
        },
      },
    });
    const brAtlas = JSON.parse(baseAtlas);
    brAtlas.objects['obj-lock'].title = '篡改圣殿';
    const atlasRes = mergeAtlasJsonThreeWay({
      baseJson: baseAtlas,
      mainJson: baseAtlas,
      branchJson: JSON.stringify(brAtlas),
    });
    expect(atlasRes.conflicts).toHaveLength(1);
    expect(atlasRes.conflicts[0]!.reason).toBe('locked_field_protected');
    expect(JSON.parse(atlasRes.mergedJson).objects['obj-lock'].title).toBe('圣殿');
  });

  it('12. [P1-3] blocks projectIdOverride=00000, blocks R18 file merge on all_ages, and avoids SQLite LIKE wildcard false dedupe', async () => {
    const baseline = await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline-sec');
    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-r18-block',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    // projectIdOverride: '00000' blocked on both replayBranchJournal and executeDeepInquiryBranchMerge
    expect(() =>
      replayBranchJournal({
        mainProjectPath: mainProjectDir,
        journal: null,
        effectiveRatingTrack: 'all_ages',
        projectIdOverride: '00000',
      }),
    ).toThrow(/showcase-sandbox-readonly/);

    writeFile(
      path.join(ws.shadowWorkspacePath, 'settings', 'r18', 'secret.md'),
      '---\nrating_scope: adult_only\n---\n受限内容\n',
    );
    const brCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      parentCommitOid: baseline.headOid,
      message: 'r18 file',
    });

    await expect(
      executeDeepInquiryBranchMerge({
        mainProjectPath: mainProjectDir,
        runId: ws.runId,
        branchName: ws.branchName,
        baseCommitOid: baseline.headOid,
        branchHeadOid: brCommit.commitOid,
        shadowWorkspacePath: ws.shadowWorkspacePath,
        effectiveRatingTrack: 'all_ages',
        projectIdOverride: '00000',
      }),
    ).rejects.toThrow(/showcase-sandbox-readonly/);

    // all_ages blocks merging R18 file without mutating main
    const blocked = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      branchHeadOid: brCommit.commitOid,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      effectiveRatingTrack: 'all_ages',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe('dual_track_adult_rejected');
    expect(fs.existsSync(path.join(mainProjectDir, 'settings', 'r18', 'secret.md'))).toBe(false);

    // SQLite LIKE wildcard opId test: 'op_a_1' must NOT false-dedupe 'opXaX1' (even if JSON ledger cleared)
    const j1: BranchJournalFile = {
      version: 1,
      runId: 'run-wild-1',
      branchName: 'di/run-wild-1',
      baseCommitOid: 'a'.repeat(40),
      ops: [
        {
          opId: 'opXaX1',
          kind: 'hindsight_retain_project',
          createdAt: '2026-12-05T00:00:00.000Z',
          payload: {
            domain: 'prose_style',
            source: 'author_explicit',
            content: '第一条风格记忆：短句收尾。',
          },
        },
      ],
    };
    const r1 = replayBranchJournal({
      mainProjectPath: mainProjectDir,
      journal: j1,
      effectiveRatingTrack: 'all_ages',
    });
    expect(r1.appliedOpIds).toEqual(['opXaX1']);

    // Clear JSON ledger so SQLite json_each lookup is exercised directly with wildcard opId 'op_a_1'
    const ledgerFile = path.join(
      mainProjectDir,
      '.closure',
      'inquiry',
      'replayed-journal-ops.json',
    );
    if (fs.existsSync(ledgerFile)) fs.unlinkSync(ledgerFile);
    const j2: BranchJournalFile = {
      version: 1,
      runId: 'run-wild-2',
      branchName: 'di/run-wild-2',
      baseCommitOid: 'a'.repeat(40),
      ops: [
        {
          opId: 'op_a_1',
          kind: 'hindsight_retain_project',
          createdAt: '2026-12-05T00:00:01.000Z',
          payload: {
            domain: 'narrative_craft',
            source: 'author_explicit',
            content: '第二条节奏记忆：中段拉紧。',
          },
        },
      ],
    };
    const r2 = replayBranchJournal({
      mainProjectPath: mainProjectDir,
      journal: j2,
      effectiveRatingTrack: 'all_ages',
    });
    expect(r2.appliedOpIds).toEqual(['op_a_1']);
  });

  it('13. [P1-4] honors project and outline/arc_ledger domain aliases in includeDomains and excludeDomains', () => {
    const baseYaml = makeBaseProjectYaml();
    const branchDoc = YAML.parse(baseYaml);
    branchDoc.outline_v2.phases.push({ id: 'phase-new', title: '新卷', summary: '新增' });
    branchDoc.asset_cards.push({ id: 'char-c', type: 'character', name: '新角色', summary: '新' });
    const branchYaml = YAML.stringify(branchDoc);

    const exProj = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml,
      selection: { excludeDomains: ['project'] },
    });
    expect(exProj.changed).toBe(false);

    const inProj = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml,
      selection: { includeDomains: ['project'] },
    });
    expect(inProj.changed).toBe(true);
    expect(
      YAML.parse(inProj.mergedYaml).asset_cards.some((c: { id: string }) => c.id === 'char-c'),
    ).toBe(true);

    const inOutline = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml,
      selection: { includeDomains: ['outline'] },
    });
    const inOutlineDoc = YAML.parse(inOutline.mergedYaml);
    expect(inOutlineDoc.outline_v2.phases.some((p: { id: string }) => p.id === 'phase-new')).toBe(
      true,
    );
    expect(inOutlineDoc.asset_cards.some((c: { id: string }) => c.id === 'char-c')).toBe(false);

    const exOutline = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml,
      selection: { excludeDomains: ['outline'] },
    });
    const exOutlineDoc = YAML.parse(exOutline.mergedYaml);
    expect(exOutlineDoc.outline_v2.phases.some((p: { id: string }) => p.id === 'phase-new')).toBe(
      false,
    );
    expect(exOutlineDoc.asset_cards.some((c: { id: string }) => c.id === 'char-c')).toBe(true);
  });

  it('14. [P2-1b] returns ok=false and preserves branch ref + shadow dir when journalReplay fails', async () => {
    const baseline = await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline-jfail');
    const ws = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'run-jfail',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      shadowWorkspacePath: ws.shadowWorkspacePath,
    });

    await appendBranchJournalOp(ws.shadowWorkspacePath, {
      opId: 'op-bad-tbl',
      kind: 'world_table_mutate',
      createdAt: '2026-12-05T00:00:00.000Z',
      payload: {
        tableId: 'nonexistent-table',
        op: { op: 'add', rowKey: 'hero', column: 'gold', amount: 1 },
      },
    });
    const brCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      parentCommitOid: baseline.headOid,
      message: 'bad journal op',
    });

    const res = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: ws.runId,
      branchName: ws.branchName,
      baseCommitOid: baseline.headOid,
      branchHeadOid: brCommit.commitOid,
      shadowWorkspacePath: ws.shadowWorkspacePath,
      effectiveRatingTrack: 'all_ages',
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('journal_replay_failed');
    expect(fs.existsSync(ws.shadowWorkspacePath)).toBe(true);
    expect(await git.listBranches({ fs, dir: mainProjectDir })).toContain(ws.branchName);
  });

  it('15. [W20C-R18-FP] preserves meta key order at top of project.yaml with zero spurious r18: false diff churn and distinguishes r18: false vs r18: true / adult prose', () => {
    const baseYaml = YAML.stringify({
      meta: {
        id: 'work-all-ages',
        title: '星海纪元',
        content_rating: {
          sex: 'S0',
          violence: 'V0',
          r18: false,
          rubricVersion: 'closure-content-v1',
          origin: 'automatic',
        },
        version: 2,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      creative_brief: { logline: '原始一句话核心概念', genre: 'scifi' },
      asset_cards: [{ id: 'char-a', type: 'character', name: '林渊', summary: '初始简介' }],
      field_metadata: { creative_brief: { version: 1, source: 'user', locked: false } },
    });

    const branchDoc = YAML.parse(baseYaml);
    branchDoc.creative_brief.logline = '分支完善后的星际航行核心概念';
    branchDoc.story_notes = { theme: '探索与羁绊' };
    const mergedRes = mergeProjectYamlThreeWay({
      baseYaml,
      mainYaml: baseYaml,
      branchYaml: YAML.stringify(branchDoc),
    });

    expect(mergedRes.changed).toBe(true);
    expect(mergedRes.conflicts).toHaveLength(0);
    // `meta` stays at index 0 (not relocated to bottom), `field_metadata` stays in original slot, new key appended at end
    expect(Object.keys(mergedRes.mergedDoc)).toEqual([
      'meta',
      'creative_brief',
      'asset_cards',
      'field_metadata',
      'story_notes',
    ]);
    expect(Object.keys(mergedRes.mergedDoc.meta as Record<string, unknown>)).toEqual([
      'id',
      'title',
      'content_rating',
      'version',
      'updated_at',
    ]);
    expect(mergedRes.mergedYaml.startsWith('meta:\n')).toBe(true);

    const diffSummary = buildFileDiffSummary({
      filePath: 'project.yaml',
      beforeText: baseYaml,
      afterText: mergedRes.mergedYaml,
      domain: 'project',
    });
    expect(diffSummary.previewUnifiedDiff ?? '').not.toContain('r18: false');

    // `findDualTrackRestrictedMergedFiles` MUST allow benign negative `r18: false` / `"r18": false`
    const enc = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'));
    const mainMap = new Map<string, Uint8Array>([['project.yaml', enc(baseYaml)]]);
    const cleanMergedMap = new Map<string, Uint8Array | null>([
      ['project.yaml', enc(mergedRes.mergedYaml)],
      [
        'settings/sample.json',
        enc(JSON.stringify({ content_rating: { r18: false }, nsfw: false })),
      ],
    ]);
    const fakeBenignDiffReport = {
      runId: 'run-clean',
      branchName: 'di/run-clean',
      baseCommitOid: 'a'.repeat(40),
      mainHeadOid: 'a'.repeat(40),
      branchHeadOid: 'b'.repeat(40),
      status: 'clean' as const,
      canDirectMerge: true,
      changedFiles: [
        {
          filePath: 'project.yaml',
          status: 'modified' as const,
          domain: 'project',
          addedLines: 1,
          removedLines: 1,
          previewUnifiedDiff:
            '--- a/project.yaml\n+++ b/project.yaml\n@@ -1,2 +1,2 @@\n-    r18: false\n+    r18: false\n',
        },
      ],
      domainChanges: [],
      journalOpCount: 0,
      journalOpsSummary: [],
      conflicts: [],
      lockedConflictCount: 0,
      generatedAt: '2026-12-05T00:00:00.000Z',
    };
    expect(
      findDualTrackRestrictedMergedFiles(
        cleanMergedMap,
        mainMap,
        cleanMergedMap,
        fakeBenignDiffReport,
      ),
    ).toEqual([]);

    // `findDualTrackRestrictedMergedFiles` MUST still block `r18: true` in project.yaml
    const r18TrueDoc = YAML.parse(baseYaml);
    r18TrueDoc.meta.content_rating.r18 = true;
    const r18TrueMap = new Map<string, Uint8Array | null>([
      ['project.yaml', enc(YAML.stringify(r18TrueDoc))],
    ]);
    expect(findDualTrackRestrictedMergedFiles(r18TrueMap, mainMap)).toContain('project.yaml');

    // `findDualTrackRestrictedMergedFiles` MUST still block `"r18": true` in JSON and explicit adult prose in markdown
    const adultProseMap = new Map<string, Uint8Array | null>([
      ['chapters/ch-02.md', enc('r18: false\n# 第二章\n含 R18 限制级成人向床戏描写。\n')],
      ['settings/bad.json', enc(JSON.stringify({ content_rating: { r18: true } }))],
    ]);
    const blockedFiles = findDualTrackRestrictedMergedFiles(adultProseMap, mainMap);
    expect(blockedFiles).toContain('chapters/ch-02.md');
    expect(blockedFiles).toContain('settings/bad.json');
  });

  it('16. [W20C-SEC] blocks token-gluing, adult YAML/JSON object keys, allow_adult=true, >16-deep nesting, and uncapped dual_track_hybrid additions Fail-Closed', () => {
    const enc = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'));

    // P1 #2: Token-gluing word-boundary erasure must NOT bypass conservative detector
    expect(stripBenignNegativeAdultSchemaFlags('hentai"r18": "false"plot')).toContain(' ');
    expect(hasBranchAdultRestrictedText('hentai"r18": "false"plot')).toBe(true);
    expect(hasBranchAdultRestrictedText('r18"r18": "false"chapter')).toBe(true);
    expect(hasBranchAdultRestrictedText('meta:\n  content_rating:\n    r18: false\n')).toBe(false);

    // P1 #1: Object-key blindspot + allow_adult / allowAdult truthy flags
    expect(hasBranchAdultRestrictedValue({ allow_adult: true })).toBe(true);
    expect(hasBranchAdultRestrictedValue({ allowAdult: true })).toBe(true);
    expect(
      hasBranchAdultRestrictedValue({ allow_adult: false, allowAdult: false, r18: false }),
    ).toBe(false);
    expect(hasBranchAdultRestrictedValue({ story_notes: { 成人向床戏: '密室' } })).toBe(true);
    expect(hasBranchAdultRestrictedValue({ story_notes: { hentai: 'draft' } })).toBe(true);
    expect(hasBranchAdultRestrictedValue({ story_notes: { r18_scene: 'x' } })).toBe(true);
    expect(hasBranchAdultRestrictedValue({ objects: { 'r18-room': { title: '密室' } } })).toBe(
      true,
    );
    expect(hasBranchAdultRestrictedValue({ customValue: { 限制级肉文: 'ok' } })).toBe(true);

    // P1 #3: >16-level deep nesting must Fail-Closed (never silently return false)
    let deepAdult: Record<string, unknown> = { secret: 'r18_scene', note: '成人向限制级剧情' };
    let deepClean: Record<string, unknown> = { content_rating: { r18: false, sex: 'S0' } };
    for (let i = 0; i < 20; i++) {
      deepAdult = { [`layer${i}`]: deepAdult };
      deepClean = { [`layer${i}`]: deepClean };
    }
    expect(hasBranchAdultRestrictedValue(deepAdult)).toBe(true);
    expect(hasBranchAdultRestrictedValue(deepClean)).toBe(false);

    // P2: dual_track_hybrid main project.yaml already containing an isolated R18 card must still block
    // newly added adult lines beyond the 60-line previewUnifiedDiff cap
    const paddingLines = Array.from({ length: 80 }, (_, idx) => ({
      id: `char-pad-${idx}`,
      type: 'character',
      name: `路人${idx}`,
      summary: '普通背景角色',
    }));
    const mainHybridYaml = YAML.stringify({
      meta: {
        id: 'hybrid-1',
        title: '双轨作品',
        content_rating: { r18: false, sex: 'S0', violence: 'V0' },
      },
      asset_cards: [
        {
          id: 'card-preexisting-adult',
          type: 'character',
          name: '旧设定',
          tags: ['R18'],
          summary: '预存隔离卡',
        },
        ...paddingLines,
      ],
    });
    const branchCleanHybridDoc = YAML.parse(mainHybridYaml);
    branchCleanHybridDoc.meta.title = '双轨作品（全龄标题修订）';
    const branchCleanHybridYaml = YAML.stringify(branchCleanHybridDoc);
    const mainHybridMap = new Map<string, Uint8Array>([['project.yaml', enc(mainHybridYaml)]]);
    expect(
      findDualTrackRestrictedMergedFiles(
        new Map<string, Uint8Array | null>([['project.yaml', enc(branchCleanHybridYaml)]]),
        mainHybridMap,
      ),
    ).toEqual([]);

    const branchBadHybridDoc = YAML.parse(mainHybridYaml);
    branchBadHybridDoc.story_notes = { hentai: 'new adult line past line 60' };
    const branchBadHybridYaml = YAML.stringify(branchBadHybridDoc);
    expect(
      findDualTrackRestrictedMergedFiles(
        new Map<string, Uint8Array | null>([['project.yaml', enc(branchBadHybridYaml)]]),
        mainHybridMap,
      ),
    ).toContain('project.yaml');

    // P2: report guard also catches adult markers in mainSummary / entityId / domainChanges
    expect(
      hasAdultRestrictedBranchReportContent({
        runId: 'run-clean-id',
        branchName: 'di/run-clean-id',
        baseCommitOid: 'a'.repeat(40),
        mainHeadOid: 'a'.repeat(40),
        branchHeadOid: 'b'.repeat(40),
        status: 'conflict',
        canDirectMerge: false,
        changedFiles: [],
        domainChanges: [
          {
            domain: 'asset_cards',
            added: 1,
            modified: 0,
            deleted: 0,
            entityIds: ['r18-secret-card'],
          },
        ],
        journalOpCount: 0,
        journalOpsSummary: [],
        conflicts: [],
        lockedConflictCount: 0,
        generatedAt: '2026-12-05T00:00:00.000Z',
      }),
    ).toBe(true);
  });

  it('17. [Wave 23A P1] coordinator routes sharded project.yaml + canon/*.yaml through mergeShardedProjectThreeWay, enforces field_metadata.locked across shards, and recomputes canon_shards SHA-256', async () => {
    const shardedDir = path.join(tmpRoot, 'sharded-novel-main');
    fs.mkdirSync(shardedDir, { recursive: true });
    allowWritableProjectRoot(shardedDir);
    try {
      const baseRaw = YAML.parse(
        makeBaseProjectYaml({
          field_metadata: {
            creative_brief: { version: 1, source: 'user', locked: false },
            asset_cards: { version: 2, source: 'user', locked: true },
            outline: { version: 1, source: 'user', locked: false },
          },
        }),
      ) as Record<string, unknown>;
      const baseSplit = splitProjectDocumentIntoShards(baseRaw);
      writeFile(path.join(shardedDir, 'project.yaml'), baseSplit.rootYaml);
      writeFile(path.join(shardedDir, 'canon', 'outline.yaml'), baseSplit.shards.outline.yaml);
      writeFile(path.join(shardedDir, 'canon', 'scenes.yaml'), baseSplit.shards.scenes.yaml);
      writeFile(path.join(shardedDir, 'canon', 'cards.yaml'), baseSplit.shards.cards.yaml);
      writeFile(path.join(shardedDir, 'canon', 'promises.yaml'), baseSplit.shards.promises.yaml);

      const baseline = await ensureProjectGitBaselineCommit(shardedDir, 'sharded baseline');
      const ws = await createShadowBranchWorkspace({
        mainProjectPath: shardedDir,
        runId: 'run-sharded-lock',
        effectiveRatingTrack: 'all_ages',
        userDataDir,
      });
      cleanupRuns.push({
        mainProjectPath: shardedDir,
        runId: ws.runId,
        shadowWorkspacePath: ws.shadowWorkspacePath,
      });

      // Branch edits unlocked canon/scenes.yaml AND attempts to edit locked canon/cards.yaml!
      const branchScenes = YAML.parse(
        fs.readFileSync(path.join(ws.shadowWorkspacePath, 'canon', 'scenes.yaml'), 'utf8'),
      );
      branchScenes.scene_graph.nodes.push({
        id: 'sc-branch-shard',
        title: '分片新增场景',
        summary: '并行合流',
      });
      writeFile(
        path.join(ws.shadowWorkspacePath, 'canon', 'scenes.yaml'),
        YAML.stringify(branchScenes),
      );

      const branchCards = YAML.parse(
        fs.readFileSync(path.join(ws.shadowWorkspacePath, 'canon', 'cards.yaml'), 'utf8'),
      );
      branchCards.asset_cards[0].summary = '分支企图改写被锁定的角色卡';
      writeFile(
        path.join(ws.shadowWorkspacePath, 'canon', 'cards.yaml'),
        YAML.stringify(branchCards),
      );

      const branchCommit = await commitShadowTreeToProjectBranch({
        mainProjectPath: shardedDir,
        shadowWorkspacePath: ws.shadowWorkspacePath,
        branchName: ws.branchName,
        baseCommitOid: baseline.headOid,
        parentCommitOid: baseline.headOid,
        message: 'sharded branch edits',
      });

      // Dry-run & execute MUST detect the locked conflict in canon/cards.yaml via project.yaml:field_metadata!
      const dry = await dryRunDeepInquiryBranchMerge({
        mainProjectPath: shardedDir,
        runId: ws.runId,
        branchName: ws.branchName,
        baseCommitOid: baseline.headOid,
        branchHeadOid: branchCommit.commitOid,
      });
      expect(dry.status).toBe('conflict');
      expect(dry.lockedConflictCount).toBe(1);
      expect(dry.conflicts[0]).toMatchObject({
        filePath: 'canon/cards.yaml',
        domain: 'asset_cards',
        entityId: 'char-a',
        fieldPath: 'summary',
        reason: 'locked_field_protected',
        locked: true,
      });

      const blocked = await executeDeepInquiryBranchMerge({
        mainProjectPath: shardedDir,
        runId: ws.runId,
        branchName: ws.branchName,
        baseCommitOid: baseline.headOid,
        branchHeadOid: branchCommit.commitOid,
        shadowWorkspacePath: ws.shadowWorkspacePath,
        effectiveRatingTrack: 'all_ages',
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.reason).toBe('unresolved_conflicts');

      // Resolve locked conflict with keep_main -> scenes shard merges cleanly, cards stays protected, canon_shards SHA-256 recomputed!
      const merged = await executeDeepInquiryBranchMerge({
        mainProjectPath: shardedDir,
        runId: ws.runId,
        branchName: ws.branchName,
        baseCommitOid: baseline.headOid,
        branchHeadOid: branchCommit.commitOid,
        shadowWorkspacePath: ws.shadowWorkspacePath,
        effectiveRatingTrack: 'all_ages',
        selection: {
          resolutions: [{ conflictId: dry.conflicts[0]!.id, action: 'keep_main' }],
        },
      });
      expect(merged.ok).toBe(true);
      expect(merged.writtenPaths).toContain('canon/scenes.yaml');
      expect(merged.writtenPaths).toContain('project.yaml');

      const finalScenesText = fs.readFileSync(
        path.join(shardedDir, 'canon', 'scenes.yaml'),
        'utf8',
      );
      const finalScenes = YAML.parse(finalScenesText);
      expect(finalScenes.scene_graph.nodes.map((n: { id: string }) => n.id)).toEqual([
        'sc-1',
        'sc-branch-shard',
      ]);

      const finalCards = YAML.parse(
        fs.readFileSync(path.join(shardedDir, 'canon', 'cards.yaml'), 'utf8'),
      );
      expect(finalCards.asset_cards[0].summary).toBe('初始简介');

      const finalRoot = YAML.parse(fs.readFileSync(path.join(shardedDir, 'project.yaml'), 'utf8'));
      expect(finalRoot.canon_layout_version).toBe(2);
      expect(finalRoot.meta.version).toBe(3);
      const actualScenesSha = createHash('sha256')
        .update(Buffer.from(finalScenesText, 'utf8'))
        .digest('hex');
      expect(finalRoot.canon_shards.scenes).toBe(actualScenesSha);
    } finally {
      revokeWritableProjectRoot(shardedDir);
    }
  });
});
