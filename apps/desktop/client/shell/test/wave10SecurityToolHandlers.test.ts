import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '@closure/desktop-agent';

const mockSessions = vi.hoisted(() => new Map<string, Partial<SessionState>>());

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    getAgentSession: (sessionId: string) =>
      mockSessions.get(sessionId) ?? actual.getAgentSession(sessionId),
  };
});

import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { SHOWCASE_SANDBOX_SUBDIR } from '../main/core/showcaseExecutionPolicy';
import {
  buildUrlCacheKey,
  getResearchCacheEntry,
  listResearchCacheEntries,
  promoteResearchCacheToMaterial,
  searchResearchCachePool,
  upsertResearchCacheEntry,
} from '../main/research/researchCachePool';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import { createPromoteResearchCacheHandler } from '../main/ipc/toolHandlers/researchCacheHandlers';
import {
  deepInquiryApplyHandler,
  deepInquiryStartHandler,
  executeDeepInquiryDirectApply,
} from '../main/ipc/toolHandlers/deepInquiryHandlers';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import { outlineUpdateHandler } from '../main/ipc/toolHandlers/outlineHandlers';
import { episodeOutlinesUpdateHandler } from '../main/ipc/toolHandlers/episodeOutlinesHandlers';
import { sceneGraphUpdateHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';
import { promiseLedgerUpdateHandler } from '../main/ipc/toolHandlers/promiseLedgerHandlers';
import { storyDecisionsUpdateHandler } from '../main/ipc/toolHandlers/storyDecisionHandlers';
import { genreContractUpdateHandler } from '../main/ipc/toolHandlers/genreContractHandlers';
import { creativeBriefUpdateHandler } from '../main/ipc/toolHandlers/creativeBriefHandlers';
import {
  growthCurveUpdateHandler,
  pacingCurveUpdateHandler,
} from '../main/ipc/toolHandlers/curveHandlers';
import { infoReleaseMapUpdateHandler } from '../main/ipc/toolHandlers/infoReleaseHandlers';
import { arcLedgerUpdateHandler } from '../main/ipc/toolHandlers/arcLedgerHandlers';
import { emotionCurveUpdateHandler } from '../main/ipc/toolHandlers/emotionCurveHandlers';
import { creativePreferencesUpdateHandler } from '../main/ipc/toolHandlers/creativePreferencesHandlers';
import { overviewUpdateHandler } from '../main/ipc/toolHandlers/overviewHandlers';
import { materialLibraryReadHandler } from '../main/ipc/toolHandlers/fileHandlers';
import { projectStorySyncPatches } from '../main/ipc/toolHandlers/storySyncHandlers';
import { collectProjectAdultIsolationScope } from '../main/ipc/toolHandlers/creativeFieldDualTrackGuard';
import { memoryUpdateHandler, projectMetaHandler } from '../main/ipc/toolHandlers/projectHandlers';
import { proposeVisualGenerationHandler } from '../main/ipc/toolHandlers/imageHandlers';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function seedDualTrackProject(projectDir: string): void {
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }, null, 2),
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
    JSON.stringify({ 'ch-adult': { distributionMode: 'internal_unlocked' } }, null, 2),
    'utf-8',
  );
  const doc = createEmptyProjectDocument('Wave 10 双轨测试', 'novel') as unknown as Record<
    string,
    unknown
  >;
  (doc.meta as Record<string, unknown>).project_id = 'proj-w10-01';
  doc.novel = {
    chapters: [
      {
        id: 'ch-public',
        title: '第一章 晴空',
        sort_order: 1,
        episodeRefs: ['ep-public'],
        sections: [],
      },
      {
        id: 'ch-adult',
        title: '第二章 隐秘夜宴',
        sort_order: 2,
        episodeRefs: ['ep-adult'],
        sections: [],
      },
    ],
    story_decisions: [
      {
        id: 'dec-user-locked',
        summary: '主角不得背叛同伴',
        reason: '作者定调',
        risk: '破坏核心人设',
        status: 'decided',
        source: 'user',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
      {
        id: 'dec-adult-secret',
        summary: '[ADULT_ONLY] 成人线秘密决议',
        reason: '成人线专用',
        risk: '成人支线风险',
        status: 'decided',
        source: 'workbench',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
  };
  doc.episode_outlines = [
    {
      id: 'ep-public',
      index: 1,
      title: '公开第一集',
      character_progressions: [],
      emotional_beats: [],
      pacing_beats: [],
      foreshadowing: [],
      status: 'planned',
    },
    {
      id: 'ep-adult',
      index: 2,
      title: '成人隐藏集',
      character_progressions: [],
      emotional_beats: [],
      pacing_beats: [],
      foreshadowing: [],
      status: 'planned',
    },
  ];
  doc.outline_v2 = {
    main_goal: '守护星海',
    central_conflict: '旧神复苏',
    phases: [
      { id: 'phase-public', title: '第一卷 启程', summary: '公开主线' },
      {
        id: 'phase-adult',
        title: '[ADULT_ONLY] 隐藏里卷',
        summary: '成人支线',
        episode_refs: ['ep-adult'],
      },
    ],
    major_turning_points: [
      { label: '公开转折', type: 'core-anchor', description: '学院危机' },
      { label: '[ADULT_ONLY] 里卷转折', type: 'fork-point', description: '成人支线转折' },
    ],
    constraints: [],
  };
  doc.asset_cards = [
    {
      id: 'card-public',
      type: 'character',
      name: '林雾',
      summary: '主角',
      status: 'locked',
      locked: true,
      lockScope: 'full_card',
      basics: { aliases: ['阿雾'] },
      relationships: [],
      tags: [],
      details: {},
    },
    {
      id: 'card-adult',
      type: 'character',
      name: '夜魅',
      summary: '里线角色',
      status: 'active',
      locked: false,
      ratingScope: 'adult_only',
      relationships: [],
      tags: ['r18'],
      details: {},
    },
  ];
  doc.scene_graph = {
    version: 1,
    lines: [{ id: 'line-main', name: '主线' }],
    nodes: [
      {
        id: 'sc-public',
        episodeId: 'ep-public',
        storyTime: 1,
        presentationOrder: { chapter: 1, pos: 0 },
        title: '公开场景',
        summary: '晨间训练',
        characterIds: ['card-public'],
      },
      {
        id: 'sc-adult',
        episodeId: 'ep-adult',
        storyTime: 2,
        presentationOrder: { chapter: 2, pos: 0 },
        title: '里线场景',
        summary: '隐藏成人剧情',
        characterIds: ['card-adult'],
      },
    ],
    edges: [],
  };
  doc.promise_registry = {
    version: 1,
    promises: [
      { id: 'prom-public', title: '古剑之谜', summary: '公开伏笔', status: 'open' },
      { id: 'prom-adult', title: '[ADULT_ONLY] 隐秘誓约', summary: '成人伏笔', status: 'open' },
    ],
    beats: [
      {
        id: 'beat-adult-1',
        promiseId: 'prom-adult',
        sceneRef: 'sc-adult',
        episodeId: 'ep-adult',
        kind: 'plant',
      },
    ],
  };
  doc.world_setting = {
    premise: '双轨奇幻世界',
    world_guardrails: {
      powerAndMapGuard: { enabled: true },
    },
  };
  saveProject(projectDir, doc as never);
}

describe('Wave 10 Line 1A: Shell Tool Handlers Security, Dual-Track Isolation & Sync', () => {
  let tmpRoot: string;
  let projectDir: string;

  beforeEach(() => {
    mockSessions.clear();
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w10-1a-'));
    projectDir = path.join(tmpRoot, 'book-w10');
    mkdirSync(projectDir, { recursive: true });
    allowPath(projectDir);
    seedDualTrackProject(projectDir);
  });

  afterEach(() => {
    mockSessions.clear();
    try {
      closeAllDeepInquiryStores();
    } catch {
      /* ignore */
    }
    try {
      closeProjectSqliteDatabase(projectDir);
    } catch {
      /* ignore */
    }
    revokePath(projectDir);
    rmBestEffort(tmpRoot);
  });

  // ── S1-P0-1 ──
  it('S1-P0-1: workbenchEffectTargets registers world_setting for genre_contract_update({ world_guardrails }) and promotes research cache', () => {
    const targetsOnlyGuardrails = workbenchEffectTargets('genre_contract_update', {
      world_guardrails: { economyCap: { enabled: true } },
    });
    expect(targetsOnlyGuardrails).toEqual([{ domain: 'field', id: 'world_setting' }]);

    const targetsCombined = workbenchEffectTargets('genre_contract_update', {
      genre_tags: ['奇幻'],
      world_guardrails: { economyCap: { enabled: true } },
    });
    expect(targetsCombined).toEqual([
      { domain: 'field', id: 'creative_brief' },
      { domain: 'field', id: 'world_setting' },
    ]);

    const promoteTargets = workbenchEffectTargets('promote_research_cache', {
      cacheKey: 'url:https://example.com/a',
    });
    expect(promoteTargets).toEqual([{ domain: 'file', id: 'materials' }]);
  });

  // ── S1-P0-2 & S1-P0-6 (deep_inquiry) ──
  it.skipIf(!sqliteUsable)(
    'S1-P0-2 & S1-P0-6: deep_inquiry_apply blocks 00000 sandbox, dual-track adult bypass, LLM override_with_audit/force, merges world_guardrails, and deep_inquiry_start blocks readonly sessions',
    async () => {
      // 1) deep_inquiry_start rejects readonly session
      const readonlySid = `w10-readonly-${Date.now()}`;
      mockSessions.set(readonlySid, {
        id: readonlySid,
        projectPath: projectDir,
        permissionMode: 'readonly',
      });
      const startRes = await deepInquiryStartHandler({
        params: { rootQuestion: '只读模式测试' },
        projectDir,
        sessionId: readonlySid,
        abort: new AbortController().signal,
      });
      expect(startRes.metadata).toMatchObject({ ok: false, error: 'readonly-session-forbidden' });

      // Seed a public inquiry run and an adult inquiry run
      const store = getDeepInquiryStore(projectDir);
      const now = Date.now();
      store.insertRun({
        summary: {
          runId: 'run-public-1',
          projectPath: projectDir,
          slug: 'public-run',
          mode: 'research',
          title: '公开推演',
          rootQuestion: '梳理世界护栏',
          genrePreset: 'worldbuilding-progressive',
          scalePreset: 'standard',
          status: 'completed',
          currentPhase: 'report',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 10,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: '.closure/inquiry/runs/run-public-1',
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
      store.insertRun({
        summary: {
          runId: 'run-adult-1',
          projectPath: projectDir,
          slug: 'adult-run',
          mode: 'research',
          title: '[ADULT_ONLY] 里线推演',
          rootQuestion: 'r18 秘密推演',
          genrePreset: 'worldbuilding-progressive',
          scalePreset: 'standard',
          status: 'completed',
          currentPhase: 'report',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 10,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: '.closure/inquiry/runs/run-adult-1',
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

      // 2) 00000 showcase sandbox is hard-rejected
      const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
      mkdirSync(showcaseDir, { recursive: true });
      await expect(
        executeDeepInquiryDirectApply({
          projectDir: showcaseDir,
          params: { runId: 'run-public-1', selectedCandidateIds: [] },
        }),
      ).rejects.toThrow('showcase-sandbox-readonly');

      // 3) Public track cannot apply hidden adult run (zero existence oracle)
      const adultRunApply = await deepInquiryApplyHandler({
        params: {
          runId: 'run-adult-1',
          selectedCandidateIds: [],
          domainOverrides: { world_setting: { era: '近代' } },
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(adultRunApply.metadata).toMatchObject({ ok: false });
      expect(String(adultRunApply.output)).toContain('未找到推演运行');

      // 4) Public track cannot touch hidden adult card or write settings/r18/*
      const adultCardBypass = await deepInquiryApplyHandler({
        params: {
          runId: 'run-public-1',
          selectedCandidateIds: [],
          lockPolicy: 'override_with_audit',
          domainOverrides: {
            asset_cards: { actions: [{ op: 'remove_card', cardId: 'card-adult' }] },
          },
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(adultCardBypass.metadata).toMatchObject({ ok: false });

      const r18SettingBypass = await deepInquiryApplyHandler({
        params: {
          runId: 'run-public-1',
          selectedCandidateIds: [],
          domainOverrides: {
            setting_md: [
              { filePath: 'settings/r18/leak.md', title: '泄露', markdown: '# 泄露\n\n内容' },
            ],
          },
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(r18SettingBypass.metadata).toMatchObject({ ok: false });
      expect(existsSync(path.join(projectDir, 'settings', 'r18', 'leak.md'))).toBe(false);

      // 5) LLM override_with_audit & story_decisions force:true cannot break author locks
      const lockedAttempt = await deepInquiryApplyHandler({
        params: {
          runId: 'run-public-1',
          selectedCandidateIds: [],
          lockPolicy: 'override_with_audit',
          auditOverrideReason: 'llm-spoof',
          domainOverrides: {
            asset_cards: {
              actions: [
                { op: 'update_card', cardId: 'card-public', patch: { summary: '被越权篡改' } },
              ],
            },
            world_setting: {
              world_guardrails: { presetPackId: 'pack-w10' },
            },
            story_decisions: {
              force: true,
              actions: [
                {
                  op: 'register',
                  decision: {
                    id: 'dec-user-locked',
                    summary: '尝试覆写作者决策',
                    reason: '越权测试',
                    risk: '无',
                    status: 'decided',
                    source: 'workbench',
                  },
                },
              ],
            },
          },
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(lockedAttempt.metadata).toMatchObject({ ok: false });
      const docAfterBlocked = loadProject(projectDir)!;
      expect(docAfterBlocked.asset_cards?.find((c) => c.id === 'card-public')?.summary).toBe(
        '主角',
      );
      expect(
        docAfterBlocked.novel?.story_decisions?.find((d) => d.id === 'dec-user-locked')?.summary,
      ).toBe('主角不得背叛同伴');

      // 6) Valid public apply merges world_guardrails & preserves existing powerCeiling while skipping locked card-public
      const validApply = await deepInquiryApplyHandler({
        params: {
          runId: 'run-public-1',
          selectedCandidateIds: [],
          lockPolicy: 'override_with_audit',
          domainOverrides: {
            asset_cards: {
              actions: [
                { op: 'update_card', cardId: 'card-public', patch: { summary: '不能覆盖锁卡' } },
              ],
            },
            world_setting: {
              world_guardrails: { presetPackId: 'pack-w10' },
            },
          },
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(validApply.metadata).toMatchObject({ ok: true });
      const docAfterValid = loadProject(projectDir)!;
      expect(docAfterValid.asset_cards?.find((c) => c.id === 'card-public')?.summary).toBe('主角');
      expect(
        (docAfterValid.world_setting as Record<string, unknown>)?.world_guardrails,
      ).toMatchObject({
        powerAndMapGuard: { enabled: true },
        presetPackId: 'pack-w10',
      });
    },
  );

  // ── S1-P0-3 ──
  it.skipIf(!sqliteUsable)(
    'S1-P0-3: researchCachePool isolates adult_only entries across get/list/search/promote and promote_research_cache enforces session permission mode',
    async () => {
      const adultKey = buildUrlCacheKey('https://example.com/r18/secret');
      const publicKey = buildUrlCacheKey('https://example.com/lore/public');

      const insertedAdult = upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: adultKey,
        sourceKind: 'web',
        url: 'https://example.com/r18/secret',
        title: '成人向考据秘密',
        contentMarkdown: '这是 r18 成人向限制级考据正文，绝对不能泄露给全龄轨。',
        ratingScope: 'adult_only',
        allowAdult: true,
      });
      expect(insertedAdult?.ratingScope).toBe('adult_only');

      const insertedPublic = upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: publicKey,
        sourceKind: 'web',
        url: 'https://example.com/lore/public',
        title: '公开建筑考据',
        contentMarkdown: '哥特式拱顶与飞扶壁建筑力学公开资料。',
        allowAdult: false,
      });
      expect(insertedPublic?.ratingScope).toBe('general');

      expect(getResearchCacheEntry({ projectPath: projectDir, cacheKey: adultKey })).toBeNull();
      expect(listResearchCacheEntries({ projectPath: projectDir }).map((e) => e.cacheKey)).toEqual([
        publicKey,
      ]);
      expect(searchResearchCachePool({ projectPath: projectDir, query: '考据秘密' })).toEqual([]);
      const promoAdultDenied = await promoteResearchCacheToMaterial({
        projectPath: projectDir,
        cacheKey: adultKey,
        allowAdult: false,
      });
      expect(promoAdultDenied.ok).toBe(false);

      expect(
        getResearchCacheEntry({ projectPath: projectDir, cacheKey: adultKey, allowAdult: true })
          ?.cacheKey,
      ).toBe(adultKey);

      const promoteHandler = createPromoteResearchCacheHandler();
      const discussionSid = `w10-discuss-${Date.now()}`;
      mockSessions.set(discussionSid, {
        id: discussionSid,
        projectPath: projectDir,
        permissionMode: 'discussion',
      });
      const discussRes = await promoteHandler({
        params: { cacheKey: publicKey },
        projectDir,
        sessionId: discussionSid,
        abort: new AbortController().signal,
      });
      expect(discussRes.metadata).toMatchObject({
        ok: false,
        error: 'permission-mode-forbidden',
        mode: 'discussion',
      });
    },
  );

  // ── S1-P0-4 & S1-P1-1 ──
  it('S1-P0-4 & S1-P1-1: outline_update preserves hidden adult phases/turning points, creative field writers enforce dual-track, and story_sync_apply guards all domains', async () => {
    // 1) outline_update full-set in public track preserves hidden adult phase & turning point!
    const outlineRes = await outlineUpdateHandler({
      params: {
        outline: {
          main_goal: '守护星海（更新）',
          central_conflict: '旧神复苏',
          phases: [{ id: 'phase-public', title: '第一卷 启程（修订）', summary: '公开主线更新' }],
          major_turning_points: [
            { label: '公开转折', type: 'core-anchor', description: '学院危机升级' },
          ],
          constraints: [],
        },
      },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    const outlineData = (
      outlineRes.metadata as {
        data: { phases: Array<{ id: string }>; major_turning_points: Array<{ label: string }> };
      }
    ).data;
    expect(outlineData.phases.map((p) => p.id)).toEqual(['phase-public', 'phase-adult']);
    expect(outlineData.major_turning_points.map((tp) => tp.label)).toEqual([
      '公开转折',
      '[ADULT_ONLY] 里卷转折',
    ]);

    // 2) outline_update rejects targeting hidden adult phase via actions
    const outlineActionDenied = await outlineUpdateHandler({
      params: { actions: [{ op: 'remove_phase', phaseId: 'phase-adult' }] },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(outlineActionDenied.metadata).toMatchObject({
      ok: false,
      reason: 'dual-track-isolated',
    });

    // 3) All sibling creative field writers reject adult targets / [ADULT_ONLY] injection
    const epDenied = await episodeOutlinesUpdateHandler({
      params: { actions: [{ op: 'remove_episode', episodeId: 'ep-adult' }] },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(epDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const scDenied = await sceneGraphUpdateHandler({
      params: { actions: [{ op: 'remove_scene', id: 'sc-adult' }] },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(scDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const promDenied = await promiseLedgerUpdateHandler({
      params: { actions: [{ type: 'remove_promise', promiseId: 'prom-adult' }] },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(promDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const decDenied = await storyDecisionsUpdateHandler({
      params: { actions: [{ op: 'drop', id: 'dec-adult-secret', reason: '试图删除成人决议' }] },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(decDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const genreDenied = await genreContractUpdateHandler({
      params: { world_constitution: ['[ADULT_ONLY] 禁止泄露条款'] },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(genreDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const briefDenied = await creativeBriefUpdateHandler({
      params: { updates: { theme: 'r18 成人向主题' } },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(briefDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const growthDenied = await growthCurveUpdateHandler({
      params: {
        actions: [{ op: 'add_curve', curve: { character_id: 'card-adult', start_state: '潜伏' } }],
      },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(growthDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const pacingDenied = await pacingCurveUpdateHandler({
      params: { actions: [{ op: 'add_point', point: { refId: 'ep-adult', intensity: 8 } }] },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(pacingDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const infoDenied = await infoReleaseMapUpdateHandler({
      params: {
        actions: [{ op: 'add_entry', entry: { id: 'ir-1', sceneRef: 'sc-adult', info: '测试' } }],
      },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(infoDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    const arcDenied = await arcLedgerUpdateHandler({
      params: {
        actions: [
          {
            type: 'add_beat',
            beat: {
              episodeId: 'ep-adult',
              episodeIndex: 2,
              arcRef: 'phase-public',
              arcKind: 'volume',
              action: 'advance',
            },
          },
        ],
      },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(arcDenied.metadata).toMatchObject({ reason: 'dual-track-isolated' });

    // 4) story_sync_apply guards growth_curve & world_setting & preserves hidden adult outline phases
    const doc = loadProject(projectDir) as unknown as Record<string, unknown>;
    const syncRes = projectStorySyncPatches(
      structuredClone(doc),
      [
        {
          field: 'growth_curve',
          action: 'merge',
          data: { character_id: 'card-adult', start_state: '试图篡改成人角色' },
          fieldVersion: 1,
          generatedBy: 'story-sync',
        },
        {
          field: 'world_setting',
          action: 'merge',
          data: { premise: '[ADULT_ONLY] 成人世界设定' },
          fieldVersion: 1,
          generatedBy: 'story-sync',
        },
        {
          field: 'outline',
          action: 'merge',
          data: { phases: [{ id: 'phase-public', title: '公开卷同步更新' }] },
          fieldVersion: 1,
          generatedBy: 'story-sync',
        },
      ],
      '第 1 章同步',
      undefined,
      { allowAdult: false },
    );
    expect(syncRes.skipped.some((s) => s.field === 'growth_curve')).toBe(true);
    expect(syncRes.skipped.some((s) => s.field === 'world_setting')).toBe(true);
    const outlineEnv = syncRes.envelopes.find((e) => e.field === 'outline');
    expect((outlineEnv?.data as { phases: Array<{ id: string }> }).phases.map((p) => p.id)).toEqual(
      ['phase-public', 'phase-adult'],
    );
  });

  // ── S1-P0-5, S1-P0-6 (visual), S1-P1-6 (memory_update) ──
  it('S1-P0-5, S1-P0-6 & S1-P1-6: project_meta strips adult assets, memory_update preserves hidden adult entries & blocks R18 writes, and propose_visual_generation blocks readonly sessions', async () => {
    const metaRes = await projectMetaHandler({
      params: {},
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(metaRes.output).toContain('林雾');
    expect(metaRes.output).not.toContain('夜魅');
    expect(metaRes.output).not.toContain('card-adult');
    expect(metaRes.output).not.toContain('ch-adult');
    expect(metaRes.output).not.toContain('ep-adult');
    expect(metaRes.output).not.toContain('phase-adult');
    expect(metaRes.output).not.toContain('prom-adult');
    expect(metaRes.output).not.toContain('dec-adult-secret');

    const memPath = path.join(projectDir, 'story-memory.yaml');
    writeFileSync(
      memPath,
      yaml.stringify({
        entries: [
          { id: 'm1', summary: '公开线索' },
          { id: 'm2', episodeId: 'ep-adult', rating_scope: 'adult_only', summary: '成人秘密记忆' },
        ],
      }),
      'utf-8',
    );

    const memDenied = await memoryUpdateHandler({
      params: { content: 'entries:\n  - summary: "[ADULT_ONLY] 注入成人记忆"\n' },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(memDenied.metadata).toMatchObject({ ok: false, reason: 'dual-track-isolated' });

    const memOk = await memoryUpdateHandler({
      params: { content: yaml.stringify({ entries: [{ id: 'm1', summary: '公开线索更新' }] }) },
      projectDir,
      sessionId: 'sess-pub',
      abort: new AbortController().signal,
    });
    expect(memOk.effectEvidence?.applied).toBe(true);
    const savedMem = yaml.parse(readFileSync(memPath, 'utf-8')) as {
      entries: Array<{ id: string }>;
    };
    expect(savedMem.entries.map((e) => e.id)).toEqual(['m1', 'm2']);

    const readonlySid = `w10-vis-ro-${Date.now()}`;
    mockSessions.set(readonlySid, {
      id: readonlySid,
      projectPath: projectDir,
      permissionMode: 'readonly',
    });
    const visRes = await proposeVisualGenerationHandler({
      params: {
        operationKind: 'character_portrait',
        engine: 'novelai',
        targetSubjectKind: 'character',
        targetSubjectId: 'card-public',
        targetSlot: 'portrait',
        prompt: 'anime girl standing under clear sky',
      },
      projectDir,
      sessionId: readonlySid,
      abort: new AbortController().signal,
    });
    expect(visRes.metadata).toMatchObject({
      ok: false,
      executed: false,
      error: 'readonly-session-forbidden',
    });
  });

  // ── Verifier BLOCKER-1, BLOCKER-2, BLOCKER-3 & deepInquiry lastSyncedAt ──
  it.skipIf(!sqliteUsable)(
    'BLOCKER-1/2/3 regressions: guards emotion_curve/creative_preferences/overview, preserves nested phase.story_units & curve/infoRelease adult entries in story_sync, enforces 00000 sandbox in researchCachePool, and passes readContext in material_library_read',
    async () => {
      // BLOCKER-1: emotion_curve_update, creative_preferences_update, overview_update reject adult targets/content on public track
      const emoDenied = await emotionCurveUpdateHandler({
        params: {
          actions: [{ op: 'add_point', point: { refId: 'sc-adult', sceneMood: '暗流涌动' } }],
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(emoDenied.metadata).toMatchObject({ ok: false, reason: 'dual-track-isolated' });

      const emoCharDenied = await emotionCurveUpdateHandler({
        params: {
          actions: [
            {
              op: 'add_point',
              point: {
                refId: 'sc-public',
                sceneMood: '表面平静',
                characters: [{ characterId: 'card-adult', emotion: '警惕' }],
              },
            },
          ],
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(emoCharDenied.metadata).toMatchObject({ ok: false, reason: 'dual-track-isolated' });

      const prefDenied = await creativePreferencesUpdateHandler({
        params: { updates: { note: '[ADULT_ONLY] 隐藏偏好备注' } },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(prefDenied.metadata).toMatchObject({ ok: false, reason: 'dual-track-isolated' });

      const overviewDenied = await overviewUpdateHandler({
        params: { logline: 'r18 成人向暗夜秘密故事' },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(overviewDenied.metadata).toMatchObject({ ok: false, reason: 'dual-track-isolated' });

      // BLOCKER-2: storySyncHandlers preserveHiddenAdultArrayEntriesInSync preserves phase.story_units, emotion_curve.points (by refId and characters[].characterId), pacing_curve.points, info_release_map.entries
      const doc = loadProject(projectDir) as unknown as Record<string, unknown>;
      const fm = (doc.field_metadata ?? {}) as Record<string, { version?: number } | undefined>;
      const verOf = (field: string): number =>
        typeof fm[field]?.version === 'number' ? fm[field]!.version! : 0;
      doc.outline_v2 = {
        ...(doc.outline_v2 as Record<string, unknown>),
        phases: [
          {
            id: 'phase-public',
            title: '第一卷 启程',
            story_units: [
              { id: 'unit-pub', title: '公开单元' },
              { id: 'unit-adult', title: '[ADULT_ONLY] 里线隐藏单元' },
            ],
          },
          { id: 'phase-adult', title: '[ADULT_ONLY] 隐藏里卷' },
        ],
      };
      doc.emotion_curve = {
        unit: 'scene',
        points: [
          { refId: 'sc-public', sceneMood: '平静', characters: [] },
          { refId: 'sc-adult', sceneMood: '激烈', characters: [] },
          {
            refId: 'sc-public-with-adult-char',
            sceneMood: '克制',
            characters: [{ characterId: 'card-adult', emotion: '冷冽' }],
          },
        ],
      };
      doc.pacing_curve = {
        unit: 'episode',
        points: [
          { refId: 'ep-public', intensity: 4 },
          { refId: 'ep-adult', intensity: 9 },
        ],
      };
      doc.info_release_map = {
        version: 1,
        entries: [
          { id: 'ir-pub', sceneRef: 'sc-public', reveal: ['公开线索'] },
          { id: 'ir-adult', sceneRef: 'sc-adult', reveal: ['里线秘密'] },
        ],
      };
      const adultScope = collectProjectAdultIsolationScope(projectDir, doc);
      const syncRes = projectStorySyncPatches(
        structuredClone(doc),
        [
          {
            field: 'outline',
            action: 'merge',
            data: {
              phases: [
                {
                  id: 'phase-public',
                  title: '第一卷 启程（同步）',
                  story_units: [{ id: 'unit-pub', title: '公开单元（更新）' }],
                },
              ],
            },
            fieldVersion: verOf('outline'),
            generatedBy: 'story-sync',
          },
          {
            field: 'emotion_curve',
            action: 'merge',
            data: { points: [{ refId: 'sc-public', sceneMood: '紧张', characters: [] }] },
            fieldVersion: verOf('emotion_curve'),
            generatedBy: 'story-sync',
          },
          {
            field: 'pacing_curve',
            action: 'merge',
            data: { points: [{ refId: 'ep-public', intensity: 7 }] },
            fieldVersion: verOf('pacing_curve'),
            generatedBy: 'story-sync',
          },
          {
            field: 'info_release_map',
            action: 'merge',
            data: { entries: [{ id: 'ir-pub', sceneRef: 'sc-public', reveal: ['公开线索更新'] }] },
            fieldVersion: verOf('info_release_map'),
            generatedBy: 'story-sync',
          },
        ],
        '第 1 章同步',
        undefined,
        { allowAdult: false, adultScope },
      );
      expect(syncRes.skipped).toEqual([]);
      const outlineEnv = syncRes.envelopes.find((e) => e.field === 'outline')?.data as {
        phases: Array<{ id: string; story_units?: Array<{ id: string }> }>;
      };
      expect(outlineEnv.phases.map((p) => p.id)).toEqual(['phase-public', 'phase-adult']);
      expect(
        outlineEnv.phases.find((p) => p.id === 'phase-public')?.story_units?.map((u) => u.id),
      ).toEqual(['unit-pub', 'unit-adult']);
      const emoEnv = syncRes.envelopes.find((e) => e.field === 'emotion_curve')?.data as {
        points: Array<{ refId: string }>;
      };
      expect(emoEnv.points.map((p) => p.refId)).toEqual([
        'sc-public',
        'sc-adult',
        'sc-public-with-adult-char',
      ]);
      const pacingEnv = syncRes.envelopes.find((e) => e.field === 'pacing_curve')?.data as {
        points: Array<{ refId: string }>;
      };
      expect(pacingEnv.points.map((p) => p.refId)).toEqual(['ep-public', 'ep-adult']);
      const infoEnv = syncRes.envelopes.find((e) => e.field === 'info_release_map')?.data as {
        entries: Array<{ id: string }>;
      };
      expect(infoEnv.entries.map((e) => e.id)).toEqual(['ir-pub', 'ir-adult']);

      // BLOCKER-3a: 00000 showcase sandbox stays Fail-Closed even if caller passes allowAdult: true
      const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
      mkdirSync(showcaseDir, { recursive: true });
      const adultCacheKey = buildUrlCacheKey('https://example.com/r18/chapter2-lore');
      expect(
        upsertResearchCacheEntry({
          projectPath: showcaseDir,
          cacheKey: adultCacheKey,
          sourceKind: 'web',
          url: 'https://example.com/r18/chapter2-lore',
          title: '沙盒拒写测试',
          contentMarkdown: 'r18 成人向沙盒拒写',
          ratingScope: 'adult_only',
          allowAdult: true,
        }),
      ).toBeNull();
      expect(
        getResearchCacheEntry({
          projectPath: showcaseDir,
          cacheKey: adultCacheKey,
          allowAdult: true,
        }),
      ).toBeNull();

      // BLOCKER-3b: material_library_read passes allowAdult/readContext so authorized adult chapter CAN read adult cache, while public chapter CANNOT
      upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: adultCacheKey,
        sourceKind: 'web',
        url: 'https://example.com/r18/chapter2-lore',
        title: '暗夜夜宴考据',
        contentMarkdown: '这是 r18 成人向暗夜夜宴专属考据资料。',
        ratingScope: 'adult_only',
        allowAdult: true,
      });

      const publicRead = await materialLibraryReadHandler({
        params: { action: 'read', materialPath: adultCacheKey },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(publicRead.metadata).toMatchObject({ ok: false, reason: 'cache-entry-not-found' });

      const adultReadContext = {
        pov: { kind: 'author' },
        h: { kind: 'chapter-bounded', targetOrdinal: 1 },
        presentationOrder: { orderedEpisodeIds: ['ep-public', 'ep-adult'] },
        target: { chapterId: 'ch-adult', episodeId: 'ep-adult' },
      } as unknown as import('@closure/shared-contracts').NativeReadContext;

      const adultDirectRead = await materialLibraryReadHandler({
        params: { action: 'read', materialPath: adultCacheKey },
        projectDir,
        sessionId: 'sess-adult',
        readContext: adultReadContext,
        abort: new AbortController().signal,
      });
      expect(adultDirectRead.output).toContain('暗夜夜宴专属考据资料');

      const adultSearch = await materialLibraryReadHandler({
        params: { action: 'search', query: '暗夜夜宴' },
        projectDir,
        sessionId: 'sess-adult',
        readContext: adultReadContext,
        abort: new AbortController().signal,
      });
      expect(adultSearch.output).toContain('暗夜夜宴考据');

      const publicSearch = await materialLibraryReadHandler({
        params: { action: 'search', query: '暗夜夜宴' },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(publicSearch.output).not.toContain('暗夜夜宴考据');
    },
  );
});
