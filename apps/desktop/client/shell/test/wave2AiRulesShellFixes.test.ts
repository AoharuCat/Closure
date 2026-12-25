import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';
import { setLeaderPersonaProvider } from '@closure/desktop-agent';
import { rmBestEffort } from './rmBestEffort';

const mockSearchCraft = vi.hoisted(() => vi.fn());
const mockWriteNativeWorkbenchDraft = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../main/db/index', () => ({
  closeDb: vi.fn(),
  isDbOpen: () => false,
  getDb: () => {
    throw new Error('Isolated unit test without SQLite instance');
  },
}));

vi.mock('../main/db/projectRepository', () => ({
  getProject: () => null,
}));

vi.mock('../main/db/closureCraftRetrieval', () => ({
  searchCraft: mockSearchCraft,
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: {
    writeNativeWorkbenchDraft: mockWriteNativeWorkbenchDraft,
  },
  captureNativeOperationForAuthor: vi.fn(),
  captureResearchToolParentForProject: vi.fn(),
}));

import { allowPath } from '../main/core/pathGuard';
import { queryNovelTemporalContext } from '../main/runtime/deepInquiry/novelContextTools';
import { WorkbenchDraftStore } from '../main/runtime/piDurable/workbenchDrafts';
import { workbenchWriteDraftHandler } from '../main/ipc/toolHandlers/workbenchHandlers';
import { extractCraftRatingScope } from '../main/db/closureCraftIndexer';
import { queryCraftHandler } from '../main/ipc/toolHandlers/closureCraftHandlers';

describe('Wave 2 Shell Fixes — DeepInquiry Dual-Track + Draft Sanitizer + Craft Adult Gate', () => {
  let projectDir = '';

  beforeEach(() => {
    projectDir = mkdtempSync(path.join(tmpdir(), 'closure-wave2-shell-'));
    allowPath(projectDir);
    mockSearchCraft.mockReset();
    mockWriteNativeWorkbenchDraft.mockReset();
  });

  afterEach(() => {
    setLeaderPersonaProvider(undefined);
    rmBestEffort(projectDir);
  });

  it('BUG A1 (DeepInquiry): novelContextTools compiles readable writing-rules + style.md summary and enforces dual-track 12.5 isolation', async () => {
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });

    const rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
      publicPlatformCeiling: { sex: 'S2', violence: 'V2' },
    });
    rules.cameraDiscipline.pov.mode = 'first_person_limited';
    rules.cameraDiscipline.rhetoric.projectCustomLexicon = ['绝对禁用测试词'];
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings/style.md'),
      '清冷克制的百合电影镜头感，注重雨水与呼吸留白。',
      'utf-8',
    );

    writeFileSync(
      path.join(projectDir, 'chapters/ch-12.md'),
      '第十二章主线：沈栖月与苏晚凝在停电的钟楼顶层达成同盟。',
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters/ch-12-5.md'),
      [
        '---',
        'chapter_kind: interlude_bonus',
        'distribution_mode: internal_unlocked',
        'canon_memory_policy: facts_only_sanitized',
        'sanitized_fact_summary: 钟楼夜雨后两人彻底解开心结，交换随身玉佩定下生死契。',
        '---',
        '12.5番外未删减私密原文：滚烫呼吸交缠在钟楼暗室，绝不可泄露进公开主线。',
      ].join('\n'),
      'utf-8',
    );

    // 1. Public mainline inquiry isolates raw 12.5 body while keeping sanitized bridge fact + full compiled rules
    const publicCtx = await queryNovelTemporalContext({
      projectPath: projectDir,
      query: '钟楼',
      limit: 10,
    });
    expect(publicCtx.formattedContextMarkdown).toContain('双轨记忆硬隔离已启用');
    expect(publicCtx.formattedContextMarkdown).toContain('第十二章主线');
    expect(publicCtx.formattedContextMarkdown).not.toContain('12.5番外未删减私密原文');
    expect(publicCtx.formattedContextMarkdown).toContain('交换随身玉佩定下生死契');
    expect(publicCtx.formattedContextMarkdown).toContain(
      '【项目文风与尺度创作规则（硬约束摘要）】',
    );
    expect(publicCtx.formattedContextMarkdown).toContain('绝对禁用测试词');
    expect(publicCtx.formattedContextMarkdown).toContain('清冷克制的百合电影镜头感');

    // 2. Inquiry explicitly targeting internal_unlocked ch-12-5 can read ch-12-5 directly
    const unlockedCtx = await queryNovelTemporalContext({
      projectPath: projectDir,
      query: '钟楼',
      asOfEpisodeId: 'ch-12-5',
      limit: 10,
    });
    expect(unlockedCtx.formattedContextMarkdown).toContain('12.5番外未删减私密原文');
  });

  it('BUG B1 (WorkbenchDraft): WorkbenchDraftStore and workbenchWriteDraftHandler mechanically strip cat-girl persona quirks while keeping cat prose intact', async () => {
    setLeaderPersonaProvider(async () => ({
      enabled: true,
      presetId: 'neko_liuli',
      authorTitle: '铲屎官',
      quirkLevel: 'lively',
    }));

    mockWriteNativeWorkbenchDraft.mockImplementation(async (input) => ({
      ...input.draft,
      workId: 'w-1',
      sessionId: input.sessionId,
      version: 1,
      updatedAtMs: Date.now(),
    }));

    await workbenchWriteDraftHandler({
      projectDir,
      sessionId: 'sess-neko',
      abort: new AbortController().signal,
      params: {
        draft: {
          id: 'draft-outline-1',
          title: '第一卷细纲草案喵~',
          body: '好的铲屎官，本喵帮你整理好了喵~：\n## 第一章\n沈栖月推开木门喵。屋檐下的黑猫喵了一声。\n快夸夸本喵给草莓味小鱼干喵！',
          status: 'candidate',
          deleted: false,
          excluded: false,
          discussionRefs: [],
        },
        expectedVersion: 0,
      },
    });

    expect(mockWriteNativeWorkbenchDraft).toHaveBeenCalledTimes(1);
    const passed = mockWriteNativeWorkbenchDraft.mock.calls[0]![0];
    expect(passed.draft.title).toBe('第一卷细纲草案');
    expect(passed.draft.body).not.toContain('本喵');
    expect(passed.draft.body).not.toContain('铲屎官');
    expect(passed.draft.body).not.toContain('草莓味小鱼干');
    expect(passed.draft.body).toContain('沈栖月推开木门。屋檐下的黑猫喵了一声。');

    // Also test WorkbenchDraftStore.write directly
    const rows = new Map<string, string>();
    const fakeTx = {
      getSync: () => ({ version: 0 }),
      runSync: (_sql: string, ...args: unknown[]) => {
        if (typeof args[4] === 'string') {
          rows.set(`${args[2]}@${args[3]}`, args[4]);
        }
      },
      allSync: () => [],
    };
    const store = new WorkbenchDraftStore('work-1', () => 1000);
    const written = store.write(fakeTx as never, 'sess-neko', {
      expectedVersion: 0,
      draft: {
        id: 'draft-2',
        title: '人物小传喵！',
        body: '本喵觉得苏晚凝表面清冷实则偏执喵~',
        status: 'candidate',
        deleted: false,
        excluded: false,
        discussionRefs: [],
      },
    });
    expect(written.title).toBe('人物小传！');
    expect(written.body).toBe('苏晚凝表面清冷实则偏执');
  });

  it('BUG D2: extractCraftRatingScope parses adult_only and queryCraftHandler delegates native allowAdult to searchCraft across public, 12.5 chapter, and R18 projects', async () => {
    expect(
      extractCraftRatingScope('---\nid: r18-test\nrating_scope: adult_only\n---\n# Title'),
    ).toBe('adult_only');
    expect(
      extractCraftRatingScope(
        `${String.fromCodePoint(0xfeff)}---\nid: r18-bom\nrating_scope: adult_only\n---\n# BOM`,
      ),
    ).toBe('adult_only');
    expect(extractCraftRatingScope('---\nid: normal\ncraft_type: playbook\n---\n# Normal')).toBe(
      'general',
    );

    const allHits = [
      {
        craftId: 'r18-high-tension-taboo-romance',
        craftType: 'playbook',
        sourceKind: 'bundled',
        name: '高张力禁忌拉扯',
        bodyText: '双女主纯百合体面剥落张力',
        score: 0.92,
      },
      {
        craftId: 'suspense-pacing',
        craftType: 'playbook',
        sourceKind: 'bundled',
        name: '悬疑节奏推进',
        bodyText: '线索与悬念铺设',
        score: 0.85,
      },
    ];
    mockSearchCraft.mockImplementation(async (_query: string, opts?: { allowAdult?: boolean }) =>
      opts?.allowAdult === true ? allHits : allHits.filter((h) => !h.craftId.startsWith('r18-')),
    );

    // 1. Public project -> filters out r18-high-tension-taboo-romance
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
        null,
        2,
      ),
      'utf-8',
    );

    const publicRes = await queryCraftHandler({
      projectDir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
      params: { query: '高张力拉扯', k: 5 },
    });
    expect(publicRes.output).not.toContain('高张力禁忌拉扯');
    expect(publicRes.output).toContain('悬疑节奏推进');

    // 2. Dual-track project on an internal_unlocked 12.5 chapter -> unlocks adult_only playbook
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
        null,
        2,
      ),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings/chapter-rule-overrides.json'),
      JSON.stringify(
        {
          'ch-12-5': {
            distributionPolicy: {
              chapterKind: 'interlude_bonus',
              distributionMode: 'internal_unlocked',
              canonMemoryPolicy: 'facts_only_sanitized',
            },
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const unlockedRes = await queryCraftHandler({
      projectDir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
      readContext: { targetChapterId: 'ch-12-5' } as never,
      params: { query: '高张力拉扯', k: 5 },
    });
    expect(unlockedRes.output).toContain('高张力禁忌拉扯');

    // 3. Native R18 project -> unlocks adult_only playbook globally
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
        null,
        2,
      ),
      'utf-8',
    );
    const r18Res = await queryCraftHandler({
      projectDir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
      params: { query: '高张力拉扯', k: 5 },
    });
    expect(r18Res.output).toContain('高张力禁忌拉扯');
  });
});
