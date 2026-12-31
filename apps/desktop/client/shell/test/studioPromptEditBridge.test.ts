import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EffectiveRatingTrackDecision,
  VisualStudioDraftPatchedEvent,
  VisualStudioLiveDraftSnapshot,
  VisualStylePack,
} from '@closure/shared-contracts';
import { STUDIO_PROMPT_EDIT_TOOL_ID, registerBuiltinTools, registry } from '@closure/desktop-agent';
import {
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  buildProgressiveMcpToolSurface,
  classifyDisclosureDomain,
  getToolDisclosureThreshold,
  listDeferredDomainCatalog,
} from '../../../agent/src/tool/progressiveDisclosure';
import { toolInputJsonSchema } from '../../../agent/src/tool/jsonSchema';
import {
  LiveStudioDraftMirror,
  LiveStudioDraftMirrorError,
  applyPromptTagEdits,
  readLockedStylePackSummaryForProject,
  readRecentVisualAssetsForProject,
} from '../main/imageStudio/liveStudioDraftMirror';
import { getDb } from '@closure/storage-engine/db';
import * as projectRepositoryMod from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { createStudioPromptEditHandler } from '../main/ipc/toolHandlers/studioPromptEditHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { listRegisteredTools } from '../main/ipc/toolExecution';
import { workbenchEffectTargets } from '@closure/shell-core/core/workbenchEffects';
import { getIpcChannelPolicy } from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';

vi.mock('@closure/storage-engine/db', () => ({
  closeDb: vi.fn(),
  getDb: vi.fn(),
  isDbOpen: () => false,
  registerManagedDbCloser: vi.fn(),
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  app: { getPath: vi.fn(() => 'C:/tmp/closure-test-userdata'), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}));

const ALL_AGES_TRACK: EffectiveRatingTrackDecision = {
  track: 'all_ages',
  allowAdult: false,
  ratingScope: 'general',
  source: 'book_profile',
  reason: 'book-public-serialized',
};

const ADULT_TRACK: EffectiveRatingTrackDecision = {
  track: 'adult_only',
  allowAdult: true,
  ratingScope: 'adult_only',
  source: 'book_profile',
  reason: 'book-adult-native-r18',
};

function makeSnapshot(projectPath = 'C:/tmp/projects/demo-book'): VisualStudioLiveDraftSnapshot {
  return {
    projectPath,
    activeTabId: 'tab-1',
    tabs: [
      {
        tabId: 'tab-1',
        title: '图1·默认',
        activeNodeId: 'node-root',
        positive: '1girl, 1.2::silver hair::, blue eyes, sunset sky',
        negative: 'lowres, bad anatomy',
        engine: 'novelai_v5_full',
        sizeKey: '832x1216',
        steps: 28,
        seed: 123456,
        charPoints: [
          {
            id: 'char-1',
            label: '沈砚',
            genderTag: '1girl',
            dna: 'silver hair, blue eyes',
            outfit: 'school uniform',
            x: 0.5,
            y: 0.5,
          },
        ],
        sceneAtmosphere: 'golden hour rooftop',
        updatedAt: 1700000000000,
      },
    ],
  };
}

function makeCtx(
  params: Record<string, unknown>,
  projectDir = 'C:/tmp/projects/demo-book',
): ToolHandlerContext {
  return {
    params,
    projectDir,
    sessionId: 'sess-studio-coedit',
    abort: new AbortController().signal,
  };
}

describe('Visual Studio live draft mirror & studio_prompt_edit bridge', () => {
  const tempDirs: string[] = [];
  beforeEach(() => {
    registerBuiltinTools();
  });
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      revokePath(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers guarded IPC/event channels in channelRegistry and exposes studio_prompt_edit as Level-2 visual_media tool within < 18 KiB Level-1 budget', () => {
    expect(getIpcChannelPolicy('visual-studio:sync-live-draft')).toMatchObject({
      channel: 'visual-studio:sync-live-draft',
      domain: 'visual-studio',
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
      transport: 'invoke',
    });
    expect(getIpcChannelPolicy('visual-studio:draft-patched')).toMatchObject({
      channel: 'visual-studio:draft-patched',
      domain: 'visual-studio',
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
      transport: 'event',
    });
    expect(listRegisteredTools()).toContain(STUDIO_PROMPT_EDIT_TOOL_ID);
    expect(workbenchEffectTargets(STUDIO_PROMPT_EDIT_TOOL_ID, { action: 'patch' })).toEqual([
      { domain: 'derived', id: 'visual-studio:live-draft' },
    ]);
    const tool = registry.getPublic(STUDIO_PROMPT_EDIT_TOOL_ID);
    expect(tool).toBeDefined();
    expect(getToolDisclosureThreshold(STUDIO_PROMPT_EDIT_TOOL_ID)).toBe(1);
    expect(classifyDisclosureDomain(STUDIO_PROMPT_EDIT_TOOL_ID)).toBe('visual_media');
    const jsonSchema = toolInputJsonSchema(tool!.parameters);
    expect(jsonSchema.type).toBe('object');
    expect(jsonSchema.allOf).toBeUndefined();
    const catalog = listDeferredDomainCatalog(registry.all(), { domain: 'visual_media' });
    expect(catalog.some((entry) => entry.id === STUDIO_PROMPT_EDIT_TOOL_ID)).toBe(true);

    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(surface.entries.some((e) => e.name === STUDIO_PROMPT_EDIT_TOOL_ID)).toBe(false);
  });

  it('supports read, patch (addTags/removeTags/negative/charPoints/params), create_tab, and switch_tab with live push payload', async () => {
    const mirror = new LiveStudioDraftMirror();
    const pushedEvents: VisualStudioDraftPatchedEvent[] = [];
    const projectDir = 'C:/tmp/projects/demo-book';
    mirror.upsertSnapshot(makeSnapshot(projectDir));

    const handler = createStudioPromptEditHandler({
      mirror,
      resolveSessionMode: () => 'execution',
      resolveRatingTrack: () => ALL_AGES_TRACK,
      sendEvent: (evt) => pushedEvents.push(evt),
    });

    // 1. read
    const readRes = await handler(makeCtx({ action: 'read' }, projectDir));
    expect(readRes.metadata?.ok).toBe(true);
    expect(readRes.output).toContain('tab-1');
    expect(readRes.output).toContain('silver hair');
    expect(readRes.output).toContain('沈砚');

    // 2. patch with addTags / removeTags (weight + case insensitive) / charPointsPatch / params
    const patchRes = await handler(
      makeCtx(
        {
          action: 'patch',
          summary: '强化夜景雨幕氛围并调整构图',
          removeTags: ['SILVER_HAIR', 'sunset sky'],
          addTags: ['blue eyes', 'rainy night', 'cinematic lighting'],
          negative: 'lowres, bad anatomy, nsfw, nude',
          sceneAtmosphere: 'neon alley rain',
          sizeKey: '1216x832',
          steps: 24,
          engine: 'novelai_v4_5_full',
          charPointsPatch: [
            { id: 'char-1', outfit: 'black trench coat', x: 0.3, y: 0.6 },
            {
              label: '路人甲',
              genderTag: '1boy',
              dna: 'short black hair',
              outfit: 'hoodie',
              x: 0.75,
              y: 0.55,
            },
          ],
        },
        projectDir,
      ),
    );
    expect(patchRes.metadata?.ok).toBe(true);
    expect(patchRes.metadata?.billedAnlas).toBe(0);
    expect(pushedEvents).toHaveLength(1);
    expect(pushedEvents[0]).toMatchObject({
      action: 'patch',
      targetTabId: 'tab-1',
      summary: '强化夜景雨幕氛围并调整构图',
    });
    expect(pushedEvents[0]!.patchId).toMatch(/^vs-patch-/);
    expect(pushedEvents[0]!.tab?.positive).toBe(
      '1girl, blue eyes, rainy night, cinematic lighting',
    );
    expect(pushedEvents[0]!.tab?.negative).toBe('lowres, bad anatomy, nsfw, nude');
    expect(pushedEvents[0]!.tab?.sizeKey).toBe('1216x832');
    expect(pushedEvents[0]!.tab?.steps).toBe(24);
    expect(pushedEvents[0]!.tab?.engine).toBe('novelai_v4_5_full');
    expect(pushedEvents[0]!.tab?.charPoints).toHaveLength(2);
    expect(pushedEvents[0]!.tab?.charPoints?.[0]?.outfit).toBe('black trench coat');

    // 3. create_tab
    const createRes = await handler(
      makeCtx(
        {
          action: 'create_tab',
          targetTabId: 'tab-contrast',
          title: '雪夜对比方案',
          summary: '新开雪夜配色对比标签',
          positive: '1girl, snowing, winter coat, soft moonlight',
          sizeKey: '1024x1024',
        },
        projectDir,
      ),
    );
    expect(createRes.metadata?.ok).toBe(true);
    expect(createRes.metadata?.tabCount).toBe(2);
    expect(pushedEvents).toHaveLength(2);
    expect(pushedEvents[1]).toMatchObject({
      action: 'create_tab',
      targetTabId: 'tab-contrast',
      title: '雪夜对比方案',
    });

    // 4. switch_tab back to tab-1
    const switchRes = await handler(
      makeCtx(
        {
          action: 'switch_tab',
          targetTabId: 'tab-1',
          summary: '切回默认标签页',
        },
        projectDir,
      ),
    );
    expect(switchRes.metadata?.ok).toBe(true);
    expect(mirror.getSnapshot(projectDir)?.activeTabId).toBe('tab-1');
    expect(pushedEvents).toHaveLength(3);
    expect(pushedEvents[2]).toMatchObject({ action: 'switch_tab', targetTabId: 'tab-1' });
  });

  it('blocks writes in discussion/readonly/suggest modes with actionable guidance while allowing read and execution/auto parity', async () => {
    const mirror = new LiveStudioDraftMirror();
    const projectDir = 'C:/tmp/projects/demo-book';
    mirror.upsertSnapshot(makeSnapshot(projectDir));

    for (const blockedMode of ['discussion', 'readonly', 'suggest'] as const) {
      const pushed: VisualStudioDraftPatchedEvent[] = [];
      const handler = createStudioPromptEditHandler({
        mirror,
        resolveSessionMode: () => blockedMode,
        resolveRatingTrack: () => ALL_AGES_TRACK,
        sendEvent: (evt) => pushed.push(evt),
      });

      const readRes = await handler(makeCtx({ action: 'read' }, projectDir));
      expect(readRes.metadata?.ok).toBe(true);

      const patchRes = await handler(
        makeCtx({ action: 'patch', addTags: ['dramatic shadows'], summary: '加光影' }, projectDir),
      );
      expect(patchRes.metadata?.ok).toBe(false);
      expect(patchRes.metadata?.reason).toBe('workbench-execution-required');
      expect(patchRes.metadata?.currentMode).toBe(blockedMode);
      expect(patchRes.output).toContain('执行');
      expect(pushed).toHaveLength(0);
    }

    // auto mode has full parity with execution
    const autoPushed: VisualStudioDraftPatchedEvent[] = [];
    const autoHandler = createStudioPromptEditHandler({
      mirror,
      resolveSessionMode: () => 'auto',
      resolveRatingTrack: () => ALL_AGES_TRACK,
      sendEvent: (evt) => autoPushed.push(evt),
    });
    const autoRes = await autoHandler(
      makeCtx(
        { action: 'patch', addTags: ['dramatic shadows'], summary: '自动模式加光影' },
        projectDir,
      ),
    );
    expect(autoRes.metadata?.ok).toBe(true);
    expect(autoPushed).toHaveLength(1);
  });

  it('Fail-Closed blocks 00000 showcase sandbox writes while keeping read available', async () => {
    const mirror = new LiveStudioDraftMirror();
    const sandboxDir = 'C:/tmp/showcase-sandbox/magical-girl-rice-shower';
    mirror.upsertSnapshot(makeSnapshot(sandboxDir));

    const pushed: VisualStudioDraftPatchedEvent[] = [];
    const handler = createStudioPromptEditHandler({
      mirror,
      resolveSessionMode: () => 'execution',
      resolveRatingTrack: () => ALL_AGES_TRACK,
      sendEvent: (evt) => pushed.push(evt),
    });

    const readRes = await handler(makeCtx({ action: 'read' }, sandboxDir));
    expect(readRes.metadata?.ok).toBe(true);

    const writeRes = await handler(
      makeCtx({ action: 'patch', addTags: ['rain'], summary: '尝试修改示范书' }, sandboxDir),
    );
    expect(writeRes.metadata?.ok).toBe(false);
    expect(writeRes.metadata?.reason).toBe('showcase-sandbox-readonly');
    expect(pushed).toHaveLength(0);

    expect(() =>
      mirror.applyAgentPatch(
        {
          projectPath: sandboxDir,
          action: 'patch',
          summary: 'direct bypass attempt',
          patch: { addTags: ['rain'] },
        },
        { resolveRatingTrack: () => ALL_AGES_TRACK, sendEvent: (e) => pushed.push(e) },
      ),
    ).toThrow(LiveStudioDraftMirrorError);
  });

  it('Fail-Closed blocks R18/NSFW tags on all-ages projects while permitting them on adult_only projects', async () => {
    const mirror = new LiveStudioDraftMirror();
    const projectDir = 'C:/tmp/projects/all-ages-book';
    mirror.upsertSnapshot(makeSnapshot(projectDir));

    const pushed: VisualStudioDraftPatchedEvent[] = [];
    const allAgesHandler = createStudioPromptEditHandler({
      mirror,
      resolveSessionMode: () => 'execution',
      resolveRatingTrack: () => ALL_AGES_TRACK,
      sendEvent: (evt) => pushed.push(evt),
    });

    // Weight-wrapped NSFW tag in positive prompt must be blocked
    const weightedNsfw = await allAgesHandler(
      makeCtx(
        { action: 'patch', positive: '1girl, 1.4::nude::, moonlight', summary: '测试违规' },
        projectDir,
      ),
    );
    expect(weightedNsfw.metadata?.ok).toBe(false);
    expect(weightedNsfw.metadata?.reason).toBe('ADULT_CONTENT_BLOCKED_ON_ALL_AGES');

    // NSFW tag in addTags / charPointsPatch must be blocked
    const charNsfw = await allAgesHandler(
      makeCtx(
        {
          action: 'patch',
          summary: '测试角色违规',
          charPointsPatch: [{ id: 'char-1', outfit: 'completely_nude, r18' }],
        },
        projectDir,
      ),
    );
    expect(charNsfw.metadata?.ok).toBe(false);
    expect(charNsfw.metadata?.reason).toBe('ADULT_CONTENT_BLOCKED_ON_ALL_AGES');
    expect(pushed).toHaveLength(0);

    // Putting nsfw in negative exclusion prompt is legitimate and allowed on all-ages
    const negativeExclusion = await allAgesHandler(
      makeCtx(
        { action: 'patch', negative: 'nsfw, nude, explicit', summary: '加固全龄负向排除词' },
        projectDir,
      ),
    );
    expect(negativeExclusion.metadata?.ok).toBe(true);
    expect(pushed).toHaveLength(1);

    // adult_only project permits adult tags
    const adultHandler = createStudioPromptEditHandler({
      mirror,
      resolveSessionMode: () => 'execution',
      resolveRatingTrack: () => ADULT_TRACK,
      sendEvent: (evt) => pushed.push(evt),
    });
    const adultRes = await adultHandler(
      makeCtx({ action: 'patch', addTags: ['nsfw'], summary: '成人轨添加标签' }, projectDir),
    );
    expect(adultRes.metadata?.ok).toBe(true);
    expect(pushed).toHaveLength(2);
  });

  it('auto-clears previous project on sender switch and clears on sender destroyed + deduplicates tags accurately', () => {
    const mirror = new LiveStudioDraftMirror();
    let destroyCb: (() => void) | undefined;
    const fakeSender = {
      id: 42,
      once: (_evt: string, cb: () => void) => {
        destroyCb = cb;
      },
    } as never;

    mirror.upsertSnapshot(makeSnapshot('C:/tmp/projects/book-a'), { sender: fakeSender });
    expect(mirror.getSnapshot('C:/tmp/projects/book-a')).not.toBeNull();

    // Switching the same window to book-b evicts book-a
    mirror.upsertSnapshot(makeSnapshot('C:/tmp/projects/book-b'), { sender: fakeSender });
    expect(mirror.getSnapshot('C:/tmp/projects/book-a')).toBeNull();
    expect(mirror.getSnapshot('C:/tmp/projects/book-b')).not.toBeNull();

    // Destroying the sender window evicts book-b
    destroyCb?.();
    expect(mirror.getSnapshot('C:/tmp/projects/book-b')).toBeNull();

    // Pure tag edit helper dedupes weighted/underscored variants
    expect(
      applyPromptTagEdits('1girl, {silver_hair}, (sunset sky:1.2)', {
        removeTags: ['SILVER HAIR'],
        addTags: ['sunset_sky', 'starry night'],
      }),
    ).toBe('1girl, (sunset sky:1.2), starry night');
  });

  it('#347: read returns lockedStylePack (NSFW-filtered on all-ages) + recentAssets, and patch/create_tab preserves lineage fields', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'closure-studio-coedit-'));
    tempDirs.push(projectDir);
    allowPath(projectDir);
    const imagesDir = path.join(projectDir, 'assets', 'images');
    mkdirSync(imagesDir, { recursive: true });

    const generalLockedPack: VisualStylePack = {
      packId: 'pack-watercolor-1',
      formatVersion: 1,
      name: '清透水彩赛璐珞',
      description: '全书统一清透厚涂风格',
      scope: 'project',
      ratingScope: 'general',
      projectId: '00001',
      targetPrimaryEngine: 'novelai',
      genreTags: ['light-novel'],
      novelAiConfig: {
        defaultModel: 'nai-diffusion-5-full',
        artistString: '0.85::artist:demo_a::, 0.5::artist:demo_b::',
        artistWeights: [{ artistId: 'artist:demo_a', weight: 0.85, role: 'primary' }],
        eraAndMediumTags: ['watercolor (medium)', 'soft lighting'],
        qualityPrefix: 'masterpiece, best quality',
        negativeGuardUc: 'lowres, bad anatomy',
        antiSplitMode: 'anti_split',
        sampler: 'k_euler_ancestral',
        steps: 28,
        cfgScale: 5,
        cfgRescale: 0,
        decrisper: false,
        vibeEncodings: [],
      },
      naturalLanguageStyleGuide: {
        medium: 'anime watercolor illustration',
        lighting: 'soft golden backlighting',
        palette: 'pastel teal and amber',
        brushworkAndTexture: 'clean lineart',
        cameraLanguage: 'cinematic medium shot',
        avoidances: ['muddy colors'],
      },
      motifCardIds: [],
      previewAssetIds: [],
      lockedForBook: true,
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    };

    const styleStorePath = path.join(imagesDir, 'visual-style-packs.json');
    writeFileSync(styleStorePath, JSON.stringify([generalLockedPack], null, 2), 'utf8');

    // General locked pack is readable on all-ages
    const loadedGeneral = readLockedStylePackSummaryForProject(projectDir, false);
    expect(loadedGeneral).toMatchObject({
      id: 'pack-watercolor-1',
      name: '清透水彩赛璐珞',
      artistString: '0.85::artist:demo_a::, 0.5::artist:demo_b::',
      qualityPrefix: 'masterpiece, best quality',
      eraAndMediumTags: ['watercolor (medium)', 'soft lighting'],
      negativeGuardUc: 'lowres, bad anatomy',
    });

    // Adult/NSFW locked style pack is hidden Fail-Closed on all-ages, visible on adult_only
    const nsfwLockedPack: VisualStylePack = {
      ...generalLockedPack,
      packId: 'pack-nsfw-locked',
      novelAiConfig: {
        ...generalLockedPack.novelAiConfig,
        qualityPrefix: 'masterpiece, nude, explicit',
      },
    };
    writeFileSync(styleStorePath, JSON.stringify([nsfwLockedPack], null, 2), 'utf8');
    expect(readLockedStylePackSummaryForProject(projectDir, false)).toBeUndefined();
    expect(readLockedStylePackSummaryForProject(projectDir, true)?.id).toBe('pack-nsfw-locked');

    // Restore general pack and test handler read + lineage patch
    writeFileSync(styleStorePath, JSON.stringify([generalLockedPack], null, 2), 'utf8');
    const mirror = new LiveStudioDraftMirror();
    mirror.upsertSnapshot(makeSnapshot(projectDir));
    const pushed: VisualStudioDraftPatchedEvent[] = [];

    const mockAssets = [
      {
        assetId: 'vis-draft-1',
        relativePath: 'assets/images/draft-1.png',
        label: '沈砚初稿',
        prompt: '1girl, long silver hair, school uniform',
        negativePrompt: 'lowres',
        seed: 987654,
        model: 'novelai_v5_full',
        branchId: 'branch-main',
        createdAt: '2026-11-28T12:00:00.000Z',
      },
    ];

    const handler = createStudioPromptEditHandler({
      mirror,
      resolveSessionMode: () => 'execution',
      resolveRatingTrack: () => ALL_AGES_TRACK,
      sendEvent: (evt) => pushed.push(evt),
      readRecentAssets: () => mockAssets,
    });

    const readRes = await handler(makeCtx({ action: 'read' }, projectDir));
    expect(readRes.metadata?.ok).toBe(true);
    expect(readRes.metadata?.lockedStylePack).toMatchObject({ id: 'pack-watercolor-1' });
    expect(readRes.metadata?.recentAssets).toEqual(mockAssets);
    expect(readRes.output).toContain('清透水彩赛璐珞');
    expect(readRes.output).toContain('vis-draft-1');
    expect(readRes.output).toContain('long silver hair');

    // Create a branch iteration tab preserving parentAssetId / branchId / sourceProposalId
    const forkTabRes = await handler(
      makeCtx(
        {
          action: 'create_tab',
          title: '短发精调版',
          summary: '基于初稿 vis-draft-1 将长发改为短发',
          positive: '1girl, short silver hair, school uniform',
          parentAssetId: 'vis-draft-1',
          branchId: 'branch-short-hair',
          sourceProposalId: 'prop-director-1',
        },
        projectDir,
      ),
    );
    expect(forkTabRes.metadata?.ok).toBe(true);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.patch).toMatchObject({
      parentAssetId: 'vis-draft-1',
      branchId: 'branch-short-hair',
      sourceProposalId: 'prop-director-1',
    });
    expect(pushed[0]!.tab).toMatchObject({
      parentAssetId: 'vis-draft-1',
      branchId: 'branch-short-hair',
      sourceProposalId: 'prop-director-1',
    });

    // Verify real readRecentVisualAssetsForProject enforces SQL + metadata adult_only filtering on all-ages
    const getProjectSpy = vi.spyOn(projectRepositoryMod, 'getProject').mockReturnValue({
      projectId: '00001',
      path: projectDir,
      deletedAt: null,
    } as never);
    const dbRows = [
      {
        asset_id: 'vis-gen-1',
        relative_path: 'assets/images/gen-1.png',
        seed: 101,
        rating_scope: 'general',
        metadata_json: JSON.stringify({
          label: '全龄初稿',
          compiledPrompt: '1girl, blue sky, smile',
          negativePrompt: 'lowres',
          model: 'novelai_v5_full',
          branchId: 'br-1',
        }),
        created_at: '2026-11-28T12:01:00.000Z',
      },
      {
        asset_id: 'vis-adult-1',
        relative_path: 'assets/images/adult-1.png',
        seed: 202,
        rating_scope: 'adult_only',
        metadata_json: JSON.stringify({
          label: '成人初稿',
          compiledPrompt: '1girl, nsfw, nude',
          model: 'novelai_v5_full',
        }),
        created_at: '2026-11-28T12:02:00.000Z',
      },
    ];
    let capturedSql = '';
    vi.mocked(getDb).mockReturnValue({
      prepare: (sql: string) => ({
        get: () => ({ '1': 1 }),
        all: () => {
          capturedSql = sql;
          return sql.includes("rating_scope = 'general'")
            ? dbRows.filter((r) => r.rating_scope === 'general')
            : dbRows;
        },
      }),
    } as never);
    try {
      const allAgesAssets = readRecentVisualAssetsForProject(projectDir, false, 5);
      expect(capturedSql).toContain("rating_scope = 'general'");
      expect(allAgesAssets).toHaveLength(1);
      expect(allAgesAssets[0]).toMatchObject({
        assetId: 'vis-gen-1',
        label: '全龄初稿',
        prompt: '1girl, blue sky, smile',
        seed: 101,
        model: 'novelai_v5_full',
        branchId: 'br-1',
      });

      const adultAssets = readRecentVisualAssetsForProject(projectDir, true, 5);
      expect(adultAssets).toHaveLength(2);
    } finally {
      getProjectSpy.mockRestore();
    }
  });

  it('8) multi-window project switch preserves previous project snapshot when still owned by another sender', () => {
    const projectA = path.join(tmpdir(), 'closure-vs-multi-a');
    const projectB = path.join(tmpdir(), 'closure-vs-multi-b');
    const mirror = new LiveStudioDraftMirror();
    const sender1 = { id: 101, once: vi.fn() };
    const sender2 = { id: 202, once: vi.fn() };

    mirror.upsertSnapshot(
      {
        projectPath: projectA,
        activeTabId: 'tab-a',
        tabs: [
          {
            tabId: 'tab-a',
            title: 'A',
            positive: '1girl, morning light',
            negative: '',
            engine: 'novelai_v5_full',
            sizeKey: '832x1216',
            steps: 28,
            updatedAt: Date.now(),
          },
        ],
      },
      { sender: sender1 },
    );
    mirror.upsertSnapshot(
      {
        projectPath: projectA,
        activeTabId: 'tab-a',
        tabs: [
          {
            tabId: 'tab-a',
            title: 'A',
            positive: '1girl, morning light',
            negative: '',
            engine: 'novelai_v5_full',
            sizeKey: '832x1216',
            steps: 28,
            updatedAt: Date.now(),
          },
        ],
      },
      { sender: sender2 },
    );

    // sender1 switches to projectB -> projectA is still owned by sender2, must NOT be deleted
    mirror.upsertSnapshot(
      {
        projectPath: projectB,
        activeTabId: 'tab-b',
        tabs: [
          {
            tabId: 'tab-b',
            title: 'B',
            positive: '1boy, library',
            negative: '',
            engine: 'novelai_v5_full',
            sizeKey: '832x1216',
            steps: 28,
            updatedAt: Date.now(),
          },
        ],
      },
      { sender: sender1 },
    );
    expect(mirror.getSnapshot(projectA)?.activeTabId).toBe('tab-a');
    expect(mirror.getSnapshot(projectB)?.activeTabId).toBe('tab-b');

    // sender2 also switches to projectB -> no sender owns projectA anymore, now cleaned up
    mirror.upsertSnapshot(
      {
        projectPath: projectB,
        activeTabId: 'tab-b',
        tabs: [
          {
            tabId: 'tab-b',
            title: 'B',
            positive: '1boy, library',
            negative: '',
            engine: 'novelai_v5_full',
            sizeKey: '832x1216',
            steps: 28,
            updatedAt: Date.now(),
          },
        ],
      },
      { sender: sender2 },
    );
    expect(mirror.getSnapshot(projectA)).toBeNull();
    expect(mirror.getSnapshot(projectB)?.activeTabId).toBe('tab-b');
  });
});
