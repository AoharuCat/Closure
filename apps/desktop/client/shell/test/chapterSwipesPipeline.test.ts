import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import YAML from 'yaml';
import {
  CHAPTER_SWIPE_CHANNELS,
  DEFAULT_MAX_CHAPTER_SWIPES,
  type ChapterSwipesSnapshot,
  type NativeReadContext,
  type SwitchChapterSwipeResult,
} from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  appendChapterSwipe,
  getChapterSwipesRelativePath,
  readChapterSwipes,
  resolveChapterSwipesFilePath,
} from '@closure/storage-engine/fs/chapterSwipesStore';
import {
  captureAbortedPartialSwipeBestEffort,
  consumeEphemeralRevisionNoteForChapter,
} from '../main/fs/chapterSwipeCaptureHelper';
import {
  registerChapterSwipesIpc,
  switchChapterSwipeForProject,
} from '../main/ipc/chapterSwipesIpc';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { COPY_EXCLUDED_PATHS } from '../main/ipc/projectLifecycle';
import { executeSafeDelete } from '../main/ipc/safeDelete/executeEntityAndAssetDelete';
import { restoreTrashEntry } from '../main/ipc/safeDelete/trashListAndRestore';
import { acceptChapterCandidate } from '../main/sync/novelProjectRepository';
import { loadProject } from '@closure/storage-engine/sync/localProjectRepository';
import { isChapterDerivationStale } from '@closure/storage-engine/db/chapterDerivationState';
import { closeProjectSqliteDatabase } from '@closure/storage-engine/db/projectDatabase';
import { chapterWriteHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import { createCocreationKernelService } from '../main/runtime/cocreationKernelService';
import { reviewExistingChapterForProject } from '../main/ipc/closureChainIpc';
import * as agentRuntimeMod from '../main/ipc/agentIpc/runLeaseRegistry';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  registerShowcaseSenderProjectResolver,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

const tempDirs: string[] = [];

function createTestProject(opts: { projectId?: string; isShowcase?: boolean } = {}): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-swipes-test-'));
  tempDirs.push(root);
  const dir = opts.isShowcase
    ? path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower')
    : root;
  mkdirSync(dir, { recursive: true });
  allowPath(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });

  const projectDoc: Record<string, unknown> = {
    meta: {
      id: opts.projectId ?? '12345',
      name: '测试书目',
      type: 'novel',
      version: 1,
      created_at: '2026-12-05T10:00:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    },
    ...(opts.isShowcase ? { is_showcase_sandbox: true } : {}),
    storyboard: { scenes: [] },
    novel: {
      chapters: [
        {
          id: 'ch-0001',
          title: '第一章 雨夜钟楼',
          sort_order: 1,
          status: 'draft',
          word_count: 999,
          sections: [
            {
              id: 'sec-1',
              title: '第一节',
              sort_order: 1,
              content_file: 'chapters/ch-0001.md',
              word_count: 999,
            },
          ],
        },
      ],
    },
    asset_cards: [
      {
        id: 'char-linlan',
        type: 'character',
        name: '林岚',
        summary: '冷峻的调查员',
      },
    ],
  };
  writeFileSync(path.join(dir, 'project.yaml'), YAML.stringify(projectDoc), 'utf8');
  writeFileSync(
    path.join(dir, 'chapters', 'ch-0001.md'),
    '---\norder: 1\ntitle: 第一章 雨夜钟楼\n---\n\n雨点斜打在钟楼的铁窗上，林岚摸出怀里的铜钥匙，指腹蹭过冰冷的齿痕。\n',
    'utf8',
  );
  return dir;
}

function makeFakeMainFrameEvent(senderId = 777): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  return {
    sender: {
      id: senderId,
      isDestroyed: () => false,
      mainFrame: frame,
    },
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
}

function createMockIpc() {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  return {
    ipc: {
      handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    invoke: async <T>(
      channel: string,
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`handler not registered: ${channel}`);
      return (await fn(event, ...args)) as T;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  registerShowcaseSenderProjectResolver(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      closeProjectSqliteDatabase(dir);
    } catch {
      /* ignore */
    }
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

describe('Draft Swipes cross-layer production pipeline', () => {
  it('auto-captures swipes on acceptChapterCandidate, enforces MAX_SWIPES=6 evicting oldest non-active, and preserves frontmatter on switch', async () => {
    const projectDir = createTestProject();

    acceptChapterCandidate(projectDir, 'ch-0001', 'run-1', {
      title: '第一章 雨夜钟楼',
      content: '钟楼顶层的油灯晃了晃，林岚抬手挡住灌进来的寒风，把信封塞回风衣内袋。',
      summary: '改稿版本 1',
    });

    const afterFirst = readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false });
    expect(afterFirst.swipes).toHaveLength(2);
    expect(afterFirst.swipes[0]!.source).toBe('pre_revision');
    expect(afterFirst.swipes[0]!.bodyMarkdown).toContain('林岚摸出怀里的铜钥匙');
    expect(afterFirst.swipes[0]!.bodyMarkdown).not.toContain('order: 1');
    expect(afterFirst.swipes[1]!.source).toBe('revised');
    expect(afterFirst.activeSwipeId).toBe(afterFirst.swipes[1]!.swipeId);

    // Push 6 more unique drafts so total would exceed 6 -> capped at 6 evicting oldest non-active.
    const firstActive = afterFirst.swipes[0]!.swipeId;
    appendChapterSwipe({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      rawOrBodyMarkdown: afterFirst.swipes[0]!.bodyMarkdown,
      source: 'pre_revision',
      ratingScope: 'general',
      activate: true, // keep slot #0 active while appending more
    });
    for (let i = 2; i <= 7; i += 1) {
      appendChapterSwipe({
        projectPath: projectDir,
        chapterId: 'ch-0001',
        rawOrBodyMarkdown: `第 ${i} 版测试正文内容，用于验证单章 6 槽上限淘汰最旧非活跃槽。`,
        source: 'revised',
        ratingScope: 'general',
        activate: false,
      });
    }
    const capped = readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false });
    expect(capped.swipes).toHaveLength(DEFAULT_MAX_CHAPTER_SWIPES);
    expect(capped.activeSwipeId).toBe(firstActive);
    expect(capped.swipes.some((s) => s.swipeId === firstActive)).toBe(true);

    // Switch via 6-gate registerChapterSwipesIpc -> preserves frontmatter + fires derived bus + SDK-NWM + file:changed.
    const mockIpc = createMockIpc();
    const publishDerivedSourceFile = vi.fn(async () => undefined);
    const scheduleSdkNwmRefresh = vi.fn(async () => undefined);
    const notifyUiEvent = vi.fn();
    const onChapterWritten = vi.fn();
    registerShowcaseSenderProjectResolver(() => projectDir);
    registerChapterSwipesIpc({
      registrarDefaults: { ipc: mockIpc.ipc },
      deps: { publishDerivedSourceFile, scheduleSdkNwmRefresh, notifyUiEvent, onChapterWritten },
    });

    const event = makeFakeMainFrameEvent();
    const listed = await mockIpc.invoke<ChapterSwipesSnapshot>(CHAPTER_SWIPE_CHANNELS.list, event, {
      projectPath: projectDir,
      chapterId: 'ch-0001',
    });
    const targetSwipe = listed.swipes[listed.swipes.length - 1]!;
    const switched = await mockIpc.invoke<SwitchChapterSwipeResult>(
      CHAPTER_SWIPE_CHANNELS.switch,
      event,
      { projectPath: projectDir, chapterId: 'ch-0001', swipeId: targetSwipe.swipeId },
    );

    expect(switched.ok).toBe(true);
    expect(switched.activeSwipeId).toBe(targetSwipe.swipeId);
    const diskText = readFileSync(path.join(projectDir, 'chapters', 'ch-0001.md'), 'utf8');
    expect(diskText).toContain('order: 1');
    expect(diskText).toContain('title: 第一章 雨夜钟楼');
    expect(diskText).toContain('第 7 版测试正文内容');
    expect(onChapterWritten).toHaveBeenCalledWith(projectDir, 'ch-0001');
    expect(publishDerivedSourceFile).toHaveBeenCalledTimes(1);
    expect(scheduleSdkNwmRefresh).toHaveBeenCalledWith({
      projectPath: projectDir,
      reason: 'chapter_swipe_switch:ch-0001',
    });
    expect(notifyUiEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'file:changed', path: 'chapters/ch-0001.md' }),
    );
    // Verify post-switch sync: project.yaml word_count updated & chapter marked stale=1.
    const syncedProject = loadProject(projectDir) as {
      novel?: {
        chapters?: Array<{
          id?: string;
          word_count?: number;
          sections?: Array<{ word_count?: number }>;
        }>;
      };
    };
    const syncedCh = syncedProject.novel?.chapters?.find((c) => c.id === 'ch-0001');
    expect(syncedCh?.word_count).toBe(targetSwipe.charCount);
    expect(syncedCh?.sections?.[0]?.word_count).toBe(targetSwipe.charCount);
    expect(isChapterDerivationStale(projectDir, 'ch-0001')).toBe(true);
  });

  it('auto-captures swipes from chapterWriteHandler, selectDrawVariant, and aborted partial chain without overwriting disk', async () => {
    const projectDir = createTestProject();

    // 1) chapterWriteHandler
    await chapterWriteHandler({
      params: {
        chapterId: 'ch-0001',
        content: '雾气从河面漫过石桥，林岚按住腰间的左轮，在石栏边停了半步。',
      },
      projectDir,
      sessionId: 'sess-swipe-write',
      abort: new AbortController().signal,
    });
    const afterWrite = readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false });
    expect(afterWrite.swipes.map((s) => s.source)).toEqual(['pre_revision', 'revised']);

    // 2) selectDrawVariant
    const kernel = createCocreationKernelService({
      drawGenerator: async ({ direction }) =>
        `抽卡方向「${direction.label}」落稿：铁门在背后合拢，林岚盯着地面反光的积水。`,
    });
    const scope = {
      executionPolicy: { mode: 'normal' as const },
      effectivePermissionMode: 'execution' as const,
      ratingTrack: { track: 'all_ages' as const, allowAdult: false, reason: 'test' },
      readContext: undefined,
    };
    const drawSession = await kernel.runDrawVariants(
      {
        projectPath: projectDir,
        targetChapterId: 'ch-0001',
        mode: 'standard',
        variantCount: 2,
        basePrompt: '重写第一章雨夜场景',
        directions: [
          { id: 'dir-1', label: '冷峻压迫', stylePrompt: '强化冷峻悬疑与动作节拍' },
          { id: 'dir-2', label: '心理暗涌', stylePrompt: '突出克制心理张力与留白' },
        ],
      },
      scope as any,
    );
    await kernel.selectDrawVariant(
      {
        projectPath: projectDir,
        drawSessionId: drawSession.drawSessionId,
        winnerVariantId: drawSession.variants[0]!.variantId,
        targetChapterId: 'ch-0001',
      },
      scope as any,
    );
    const afterDraw = readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false });
    expect(afterDraw.swipes.some((s) => s.source === 'draw_adopt')).toBe(true);

    // 3) Aborted partial chain (< 80 chars skipped, >= 80 chars captured without modifying disk)
    const diskBeforeAbort = readFileSync(path.join(projectDir, 'chapters', 'ch-0001.md'), 'utf8');
    expect(
      captureAbortedPartialSwipeBestEffort({
        projectPath: projectDir,
        chapterId: 'ch-0001',
        partialMarkdown: '太短的半稿',
      }),
    ).toBe(false);

    const longPartial =
      '风声沿着钟楼螺旋楼梯往上灌，林岚一步跨上两级石阶，掌心抵住潮湿的砖墙，听见头顶的青铜钟摆发出一声极轻的金属摩擦声。他没有点灯，只借着窗外闪电划过的瞬间看清了墙角那半枚泥泞的靴印，鞋跟外侧缺了一块三角。';
    expect(
      captureAbortedPartialSwipeBestEffort({
        projectPath: projectDir,
        chapterId: 'ch-0001',
        artifacts: { 'draft.initial': { text: longPartial } },
      }),
    ).toBe(true);
    expect(readFileSync(path.join(projectDir, 'chapters', 'ch-0001.md'), 'utf8')).toBe(
      diskBeforeAbort,
    );
    const afterAbort = readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false });
    expect(afterAbort.swipes.some((s) => s.source === 'partial_aborted')).toBe(true);
  });

  it('integrates with COPY_EXCLUDED_PATHS and safeDeleteCoordinator delete + restore', async () => {
    expect(COPY_EXCLUDED_PATHS).toContain('.closure/chapter-swipes');
    const projectDir = createTestProject();
    appendChapterSwipe({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      rawOrBodyMarkdown: '原稿内容 A',
      source: 'pre_revision',
      ratingScope: 'general',
    });
    appendChapterSwipe({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      rawOrBodyMarkdown: '改稿内容 B',
      source: 'revised',
      ratingScope: 'general',
    });
    const swipeFile = resolveChapterSwipesFilePath(projectDir, 'ch-0001');
    expect(existsSync(swipeFile)).toBe(true);

    const deleted = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch-0001' },
      chapterPolicy: 'preserve_gap_freeze',
      allowAdult: false,
    });
    expect(deleted.ok).toBe(true);
    expect(existsSync(swipeFile)).toBe(false);

    const restored = await restoreTrashEntry({
      projectPath: projectDir,
      opId: deleted.opId,
      allowAdult: false,
    });
    expect(restored.ok).toBe(true);
    expect(existsSync(swipeFile)).toBe(true);
    expect(readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false }).swipes).toHaveLength(2);
    expect(getChapterSwipesRelativePath('ch-0001')).toBe('.closure/chapter-swipes/ch-0001.json');
  });

  it('enforces dual-track rating isolation and 00000 showcase sandbox fail-closed zero-write', async () => {
    const projectDir = createTestProject();
    const adultSnap = appendChapterSwipe({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      rawOrBodyMarkdown: '仅成人轨可见的亲密改稿版本。',
      source: 'revised',
      ratingScope: 'adult_only',
    })!;
    const adultSwipeId = adultSnap.swipes[0]!.swipeId;

    const mockIpc = createMockIpc();
    registerShowcaseSenderProjectResolver(() => projectDir);
    registerChapterSwipesIpc({ registrarDefaults: { ipc: mockIpc.ipc } });
    const event = makeFakeMainFrameEvent();

    const visibleAllAges = await mockIpc.invoke<ChapterSwipesSnapshot>(
      CHAPTER_SWIPE_CHANNELS.list,
      event,
      { projectPath: projectDir, chapterId: 'ch-0001' },
    );
    expect(visibleAllAges.swipes).toHaveLength(0);

    await expect(
      mockIpc.invoke(CHAPTER_SWIPE_CHANNELS.switch, event, {
        projectPath: projectDir,
        chapterId: 'ch-0001',
        swipeId: adultSwipeId,
      }),
    ).rejects.toThrow(/rating-track-blocked/);

    // Chapter marked adult_only in project.yaml (no adult frontmatter) must tag pre-switch manual_snapshot as adult_only.
    const yamlPath = path.join(projectDir, 'project.yaml');
    const yamlDoc = YAML.parse(readFileSync(yamlPath, 'utf8')) as {
      novel: { chapters: Array<Record<string, unknown>> };
    };
    yamlDoc.novel.chapters[0]!.ratingScope = 'adult_only';
    writeFileSync(yamlPath, YAML.stringify(yamlDoc), 'utf8');
    const switchedAdult = await switchChapterSwipeForProject(
      { projectPath: projectDir, chapterId: 'ch-0001', swipeId: adultSwipeId },
      { projectPath: projectDir, allowAdult: true, isShowcaseSandbox: false },
      {
        publishDerivedSourceFile: async () => undefined,
        scheduleSdkNwmRefresh: async () => undefined,
        notifyUiEvent: () => undefined,
        onChapterWritten: () => undefined,
      },
    );
    expect(switchedAdult.ok).toBe(true);
    const manualSnap = switchedAdult.snapshot.swipes.find((s) => s.source === 'manual_snapshot');
    expect(manualSnap?.ratingScope).toBe('adult_only');
    expect(readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false }).swipes).toHaveLength(0);

    // 00000 showcase sandbox: zero swipe write & fail-closed switch rejection & read-only ephemeral note.
    const sandboxDir = createTestProject({ projectId: '00000', isShowcase: true });
    writeFileSync(
      path.join(sandboxDir, 'settings', 'writing-rules.json'),
      JSON.stringify({
        schemaVersion: 1,
        ephemeralRevisionNote: {
          text: '示范书只读测试一次性意见',
          createdAtIso: '2026-12-05T10:00:00.000Z',
          targetChapterId: 'ch-0001',
        },
      }),
      'utf8',
    );
    expect(
      appendChapterSwipe({
        projectPath: sandboxDir,
        chapterId: 'ch-0001',
        rawOrBodyMarkdown: '示范书不应落盘的草稿',
        source: 'revised',
        ratingScope: 'general',
      }),
    ).toBeNull();
    expect(existsSync(path.join(sandboxDir, '.closure', 'chapter-swipes'))).toBe(false);

    const consumedInSandbox = await consumeEphemeralRevisionNoteForChapter(sandboxDir, 'ch-0001');
    expect(consumedInSandbox?.text).toBe('示范书只读测试一次性意见');
    const afterSandboxRules = JSON.parse(
      readFileSync(path.join(sandboxDir, 'settings', 'writing-rules.json'), 'utf8'),
    );
    expect(afterSandboxRules.ephemeralRevisionNote?.text).toBe('示范书只读测试一次性意见');

    registerShowcaseSenderProjectResolver(() => sandboxDir);
    await expect(
      mockIpc.invoke(CHAPTER_SWIPE_CHANNELS.switch, event, {
        projectPath: sandboxDir,
        chapterId: 'ch-0001',
        swipeId: 'swipe_fake',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
  });

  it('passes revisionScope and conditional feedback (characters, sceneTags, philosophyLenses) via toolExecution and E9 reviewExistingChapterForProject and atomically clears ephemeralRevisionNote once', async () => {
    const projectDir = createTestProject();
    const yamlPath = path.join(projectDir, 'project.yaml');
    const yamlDoc = YAML.parse(readFileSync(yamlPath, 'utf8')) as Record<string, unknown>;
    yamlDoc.creative_brief = {
      rawRequirement: '测试冷峻悬疑雨夜调查故事',
      creative_philosophy: { archetypes: ['character_study'] },
    };
    yamlDoc.episode_outlines = [
      {
        id: 'ep-0001',
        index: 1,
        title: '第一话 雨夜钟楼',
        summary: '林岚夜探雨夜钟楼',
        sceneRefs: ['sc-belltower'],
      },
    ];
    yamlDoc.scene_graph = {
      nodes: [
        {
          id: 'sc-belltower',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'core-anchor',
          title: '钟楼铁窗',
          location_refs: ['rainy-belltower'],
          assetRefs: ['char-linlan'],
        },
      ],
      edges: [],
    };
    writeFileSync(yamlPath, YAML.stringify(yamlDoc), 'utf8');
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({
        schemaVersion: 1,
        bookDistributionProfile: 'public_serialized',
        conditionalFeedbackRules: [
          {
            id: 'cf-linlan',
            title: '林岚动作克制',
            instruction: '林岚出场时压低台词密度，强化肢体停顿。',
            enabled: true,
            applyTo: ['review', 'revise'],
            condition: { characterIds: ['char-linlan'] },
            ratingScope: 'general',
            priority: 10,
          },
          {
            id: 'cf-scene-tag',
            title: '钟楼雨夜氛围',
            instruction: '雨夜钟楼场景强调铁锈、雨声与视线盲区。',
            enabled: true,
            applyTo: ['review'],
            condition: { sceneTags: ['rainy-belltower'] },
            ratingScope: 'general',
            priority: 9,
          },
          {
            id: 'cf-philosophy',
            title: '人物驱动重心',
            instruction: '保持角色动机主导推进，不靠外部巧合强推情节。',
            enabled: true,
            applyTo: ['review'],
            condition: { philosophyLenses: ['character_study'] },
            ratingScope: 'general',
            priority: 8,
          },
          {
            id: 'cf-adult',
            title: '成人轨专用意见',
            instruction: '严禁泄露到全龄重审。',
            enabled: true,
            applyTo: ['review'],
            condition: { always: true },
            ratingScope: 'adult_only',
            priority: 20,
          },
        ],
        ephemeralRevisionNote: {
          text: '本次整章重塑请把开篇的雨夜氛围缩短到三句以内。',
          createdAtIso: '2026-12-05T10:00:00.000Z',
          targetChapterId: 'ch-0001',
        },
      }),
      'utf8',
    );

    const capturedPayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(agentRuntimeMod, 'getAgentRuntime').mockReturnValue({
      runAgentWithExplicitSystem: vi.fn(
        async (_sid: string, _agent: string, payload: Record<string, unknown>) => {
          capturedPayloads.push(payload);
          return { content: '审读完成：已评估整章重塑节奏建议。' };
        },
      ),
    } as any);

    vi.spyOn(nativeDialoguePorts, 'readNativeReadContext').mockResolvedValue({
      status: 'qualified',
      context: {
        version: 1,
        contextSha256: 'a'.repeat(64),
        projectPath: projectDir,
        pov: { kind: 'author' },
        h: { kind: 'whole-book-author-plan' },
        t: { kind: 'whole-book-author-plan' },
        target: { episodeId: 'ep-0001', chapterId: 'ch-0001' },
        presentationOrder: {
          orderedEpisodeIds: ['ep-0001'],
          witnessSha256: 'b'.repeat(64),
        },
      } as unknown as NativeReadContext,
    });

    const firstToolRes = await handleToolExecute({
      toolId: 'review_existing_chapter',
      params: {
        chapterId: 'ch-0001',
        episodeId: 'ep-0001',
        revisionScope: 'whole_chapter_reshape',
      },
      projectDir,
      sessionId: 'sess-e9-1',
      abort: new AbortController().signal,
      nativeTurnReference: { originalRequestId: 'req-e9-1', sessionId: 'sess-e9-1' },
    });

    expect(firstToolRes.metadata?.ok).toBe(true);
    expect(firstToolRes.metadata?.revisionScope).toBe('whole_chapter_reshape');
    expect(firstToolRes.metadata?.consumedEphemeralNote).toBe(true);
    expect(capturedPayloads).toHaveLength(1);
    expect(capturedPayloads[0]!.revisionScope).toBe('whole_chapter_reshape');
    expect(String(capturedPayloads[0]!.conditionalFeedback)).toContain('林岚动作克制');
    expect(String(capturedPayloads[0]!.conditionalFeedback)).toContain('钟楼雨夜氛围');
    expect(String(capturedPayloads[0]!.conditionalFeedback)).toContain('人物驱动重心');
    expect(String(capturedPayloads[0]!.conditionalFeedback)).toContain(
      '把开篇的雨夜氛围缩短到三句以内',
    );
    expect(String(capturedPayloads[0]!.conditionalFeedback)).not.toContain('严禁泄露到全龄重审');
    expect(String(capturedPayloads[0]!.bookConstitution)).toContain('whole_chapter_reshape');

    const rulesAfterFirst = JSON.parse(
      readFileSync(path.join(projectDir, 'settings', 'writing-rules.json'), 'utf8'),
    );
    expect(rulesAfterFirst.ephemeralRevisionNote).toBeUndefined();
    expect(rulesAfterFirst.conditionalFeedbackRules).toHaveLength(4);

    // Second pass must not see the already-consumed ephemeral note.
    const second = await reviewExistingChapterForProject({
      projectPath: projectDir,
      sessionId: 'sess-e9-1',
      chapterId: 'ch-0001',
      episodeId: 'ep-0001',
    });
    expect(second.ok).toBe(true);
    expect(second.revisionScope).toBe('surgical');
    expect(second.consumedEphemeralNote).toBeUndefined();
    expect(String(capturedPayloads[1]!.conditionalFeedback)).toContain('林岚动作克制');
    expect(String(capturedPayloads[1]!.conditionalFeedback)).toContain('钟楼雨夜氛围');
    expect(String(capturedPayloads[1]!.conditionalFeedback)).toContain('人物驱动重心');
    expect(String(capturedPayloads[1]!.conditionalFeedback)).not.toContain(
      '把开篇的雨夜氛围缩短到三句以内',
    );
  });
});
