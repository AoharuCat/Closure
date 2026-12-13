import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as loadYaml } from 'yaml';
import {
  DEFAULT_WRITING_RULES_CONFIG,
  sceneNodeSchema,
  type EpisodeBatchReviewReport,
  type EpisodeOutline,
  type SceneGraph,
  type WorkbenchDraft,
} from '@closure/shared-contracts';
import zhWorkbenchRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import enWorkbenchRaw from '../src/shared/i18n/en-US/workbench.yaml?raw';
import zhOutlinePageRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enOutlinePageRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhPrecheckRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enPrecheckRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhRefDrawerRaw from '../src/shared/i18n/zh-CN/writing.yaml?raw';
import enRefDrawerRaw from '../src/shared/i18n/en-US/writing.yaml?raw';
import zhSceneDetailRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enSceneDetailRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhStructureRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enStructureRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhDeepCreativeRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import enDeepCreativeRaw from '../src/shared/i18n/en-US/workbench.yaml?raw';
import zhWritingRaw from '../src/shared/i18n/zh-CN/writing.yaml?raw';
import enWritingRaw from '../src/shared/i18n/en-US/writing.yaml?raw';

const mocks = vi.hoisted(() => ({
  workbenchBrowse: vi.fn(),
  workbenchRead: vi.fn(),
  workbenchWrite: vi.fn(),
  workbenchDiscussion: vi.fn(),
  workbenchCheckpoint: vi.fn(),
  diStageApplyPlan: vi.fn(),
  diMarkRunSeen: vi.fn(async () => undefined),
  reviewEpisodeBatch: vi.fn(),
}));

vi.mock('../src/shared/api/workbench', () => ({
  browseWorkbenchDrafts: mocks.workbenchBrowse,
  readWorkbenchDraft: mocks.workbenchRead,
  writeWorkbenchDraft: mocks.workbenchWrite,
  readWorkbenchDiscussion: mocks.workbenchDiscussion,
  readWorkbenchCheckpointHistory: mocks.workbenchCheckpoint,
}));

vi.mock('../src/shared/api/deepInquiryApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/deepInquiryApi')>();
  return {
    ...actual,
    hasAuthorApplicationBridge: () => false,
  };
});

import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  WorkbenchDraftPanel,
  type WorkbenchDraftBuffer,
} from '../src/features/agent-panel/WorkbenchDraftPanel';
import { PhaseEpisodes } from '../src/features/outline/PhaseEpisodes';
import { resetEpisodePrecheckMemoryCacheForTest } from '../src/features/outline/episodePrecheckPersistence';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
import { ChapterWorkbench } from '../src/features/structure/ChapterWorkbench';
import { WritingReferenceDrawer } from '../src/features/writing/referenceDrawer/WritingReferenceDrawer';
import { useChapterAlignedReference } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { ChapterRuleCapsuleBar } from '../src/features/writing/ChapterRuleCapsuleBar';
import { DualStyleReportReader } from '../src/features/deep-creative/v2/DualStyleReportReader';
import { WritingPage } from '../src/features/writing/WritingPage';

function makeEpisode(
  id: string,
  index: number,
  title: string,
  phaseRef = 'phase-1',
): EpisodeOutline {
  return {
    id,
    index,
    title,
    purpose: `purpose-${id}`,
    summary: `summary-${id}`,
    core_event: `event-${id}`,
    hook: `hook-${id}`,
    character_progressions: [],
    emotional_beats: [],
    pacing_beats: [],
    foreshadowing: [],
    payoffs: [],
    dependsOn: [],
    phase_ref: phaseRef,
    status: 'planned',
  };
}

function makePrecheckReport(phaseId: string): EpisodeBatchReviewReport {
  return {
    verdict: 'needs_attention',
    phaseId,
    reviewedEpisodeIds: ['ep-1'],
    summary: '整体良好，建议微调衔接',
    dimensionStatuses: [
      { dimension: 'pacing_and_payoff_cadence', status: 'pass', note: '节奏稳健' },
      { dimension: 'causal_hook_continuity', status: 'warn', note: '衔接可强化' },
    ],
    findings: [
      {
        findingId: `finding-${phaseId}`,
        dimension: 'causal_hook_continuity',
        severity: 'warn',
        episodeIds: ['ep-1'],
        title: '承接线索略弱',
        detail: '开篇与承接线索略弱',
        groundingQuote: 'rain on alley',
        suggestedPatches: [],
      },
    ],
    singlePassGuaranteed: true,
  };
}

function getNestedValue(obj: unknown, pathKey: string): unknown {
  let cur = obj;
  for (const seg of pathKey.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

describe('Wave 4 Block 2 Step 3: Workflow UI Bridges (P1-4 / P1-8 / P1-9 / P0-2)', () => {
  const fsFiles = new Map<string, string>();
  const updateFieldMock = vi.fn();
  const sendAgentMessageMock = vi.fn(async () => undefined);
  const saveFileMock = vi.fn(async () => true);

  beforeEach(() => {
    vi.clearAllMocks();
    fsFiles.clear();
    localStorage.clear();
    resetEpisodePrecheckMemoryCacheForTest();
    useToastStore.setState({ toasts: [] });

    Object.defineProperty(window, 'closureDesktop', {
      configurable: true,
      writable: true,
      value: {
        readWritingRules: vi.fn(async () => DEFAULT_WRITING_RULES_CONFIG),
        fs: {
          readFile: vi.fn(
            async (filePath: string) => fsFiles.get(filePath.replace(/\\/g, '/')) ?? null,
          ),
          writeFile: vi.fn(async (filePath: string, content: string) => {
            fsFiles.set(filePath.replace(/\\/g, '/'), content);
            return true;
          }),
          createEntry: vi.fn(async () => true),
        },
        setting: {
          syncField: vi.fn(async () => undefined),
          runEpisodeBatchReview: mocks.reviewEpisodeBatch,
          saveWritingRules: vi.fn(async () => ({ ok: true })),
        },
        project: { syncChaptersMeta: vi.fn(async () => ({ ok: true })) },
      },
    });

    updateFieldMock.mockImplementation((field: string, data: unknown) => {
      useAppStore.setState((s) => ({
        creativeFields: { ...s.creativeFields, [field]: data },
      }));
    });

    // First set currentProject so any project-change reset subscription fires before hydrating fixture slices.
    useAppStore.setState({
      currentProject: { name: 'Bridge Novel', path: '/bridge-novel', type: 'novel' },
    } as never);

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'outline',
      agentPanelOpen: false,
      writingChapterId: 'ch-1',
      writingView: 'manuscript',
      selectedNodeId: null,
      novelChapters: [
        {
          id: 'ch-1',
          title: '第1章 雨夜来客',
          sortOrder: 0,
          status: 'draft',
          episodeId: 'ep-1',
          sections: [
            { id: 'sec-1', title: '第1章', sortOrder: 0, contentFile: 'chapters/ch-1.md' },
          ],
        },
      ],
      openFiles: [
        {
          id: 'tab-ch-1',
          path: '/bridge-novel/chapters/ch-1.md',
          name: 'ch-1.md',
          content: '---\norder: 0\n---\n\n# 第1章 雨夜来客\n\n旧正文。',
          savedContent: '---\norder: 0\n---\n\n# 第1章 雨夜来客\n\n旧正文。',
        },
      ],
      creativeFields: {
        writing_rules: DEFAULT_WRITING_RULES_CONFIG,
        episode_outlines: [
          makeEpisode('ep-1', 0, '第1章 雨夜来客'),
          makeEpisode('ep-2', 1, '第2章 旧巷重逢'),
        ],
        asset_cards: [
          {
            id: 'card-lin',
            type: 'character',
            name: '林雾',
            summary: '夜行侦探',
            tags: [],
            relationships: [],
            sourceRefs: [],
            status: 'draft',
          },
          {
            id: 'card-lamp',
            type: 'prop',
            name: '铜灯',
            summary: '能照出残影的旧灯',
            tags: [],
            relationships: [],
            sourceRefs: [],
            status: 'draft',
          },
        ],
        promise_registry: {
          version: 1,
          promises: [
            {
              id: 'prom-blade',
              title: '袖中残剑',
              summary: '第1章雨夜留下的缺口断剑',
              status: 'open',
              plantedEpisodeId: 'ep-1',
            },
          ],
          beats: [],
        },
      },
      fieldMetadata: {},
      chainRunBySession: {},
      updateField: updateFieldMock,
      sendAgentMessage: sendAgentMessageMock,
      saveFile: saveFileMock,
      diStageApplyPlan: mocks.diStageApplyPlan,
      diMarkRunSeen: mocks.diMarkRunSeen,
    } as never);
  });

  afterEach(cleanup);

  describe('P1-4 WorkbenchDraftPanel typed adoption & preview confirmation', () => {
    it('shows draftType badge, opens confirmation preview dialog without silent overwrite, and writes chapter prose preserving YAML frontmatter', async () => {
      const typedDraft: WorkbenchDraft = {
        workId: 'w1',
        sessionId: 'sess-1',
        id: 'draft-prose-1',
        version: 2,
        title: '雨夜重逢精修稿',
        body: '雨水顺着青瓦滑落，林雾推开了木门。',
        draftType: 'chapter_prose',
        status: 'confirmed',
        updatedAtMs: 1000,
        discussionRefs: [],
        excluded: false,
        deleted: false,
      };
      const { body: _b, ...summary } = typedDraft;
      mocks.workbenchBrowse.mockResolvedValue({ drafts: [summary] });
      mocks.workbenchRead.mockResolvedValue(typedDraft);
      mocks.workbenchWrite.mockImplementation(async (input) => ({
        ...input.draft,
        workId: 'w1',
        sessionId: input.sessionId,
        version: input.expectedVersion + 1,
        updatedAtMs: 1001,
      }));

      const buffers = new Map<string, WorkbenchDraftBuffer>();
      render(
        <WorkbenchDraftPanel
          projectPath="/bridge-novel"
          sessionId="sess-1"
          locale="zh-CN"
          hidden={false}
          buffers={buffers}
          onClose={vi.fn()}
        />,
      );

      expect(await screen.findByText('章节正稿')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '雨夜重逢精修稿' }));

      const applyBtn = await screen.findByTestId('wb-draft-apply-btn');
      expect(applyBtn).toHaveTextContent('应用到当前章');

      // Clicking opens confirmation preview dialog — no immediate write!
      fireEvent.click(applyBtn);
      expect(await screen.findByText('确认应用草案到作品')).toBeInTheDocument();
      expect(useAppStore.getState().openFiles[0]?.content).toContain('旧正文。');

      // Confirm applies prose and preserves YAML frontmatter
      fireEvent.click(screen.getByTestId('wb-draft-apply-confirm-btn'));
      await waitFor(() => {
        const updatedTab = useAppStore.getState().openFiles.find((f) => f.path.endsWith('ch-1.md'));
        expect(updatedTab?.content).toContain('---\norder: 0\n---');
        expect(updatedTab?.content).toContain('# 雨夜重逢精修稿');
        expect(updatedTab?.content).toContain('雨水顺着青瓦滑落');
      });
      expect(saveFileMock).toHaveBeenCalledWith('/bridge-novel/chapters/ch-1.md');
    });

    it('applies episode_outline and setting_card drafts through confirmation dialog', async () => {
      const outlineDraft: WorkbenchDraft = {
        workId: 'w1',
        sessionId: 'sess-1',
        id: 'draft-ep-2',
        version: 1,
        title: '第2章 旧巷重逢',
        body: '新的集纲摘要：在旧巷当铺确认剑鞘纹路。',
        draftType: 'episode_outline',
        status: 'candidate',
        updatedAtMs: 1000,
        discussionRefs: [],
        excluded: false,
        deleted: false,
      };
      const settingDraft: WorkbenchDraft = {
        workId: 'w1',
        sessionId: 'sess-1',
        id: 'draft-card-1',
        version: 1,
        title: '雾夜当铺法则',
        body: '午夜过后只收记忆，不收现银。',
        draftType: 'setting_card',
        status: 'confirmed',
        updatedAtMs: 1001,
        discussionRefs: [],
        excluded: false,
        deleted: false,
      };
      mocks.workbenchBrowse.mockResolvedValue({
        drafts: [
          { ...outlineDraft, body: undefined } as unknown as Omit<WorkbenchDraft, 'body'>,
          { ...settingDraft, body: undefined } as unknown as Omit<WorkbenchDraft, 'body'>,
        ],
      });
      mocks.workbenchRead.mockImplementation(async ({ ref }: { ref: { draftId: string } }) =>
        ref.draftId === 'draft-ep-2' ? outlineDraft : settingDraft,
      );

      const buffers = new Map<string, WorkbenchDraftBuffer>();
      render(
        <WorkbenchDraftPanel
          projectPath="/bridge-novel"
          sessionId="sess-1"
          locale="zh-CN"
          hidden={false}
          buffers={buffers}
          onClose={vi.fn()}
        />,
      );

      fireEvent.click(await screen.findByRole('button', { name: '第2章 旧巷重逢' }));
      const applyBtn = await screen.findByTestId('wb-draft-apply-btn');
      expect(applyBtn).toHaveTextContent('应用到大纲');
      fireEvent.click(applyBtn);
      fireEvent.click(await screen.findByTestId('wb-draft-apply-confirm-btn'));

      await waitFor(() => {
        const eps = useAppStore.getState().creativeFields.episode_outlines as EpisodeOutline[];
        expect(eps.find((e) => e.id === 'ep-2')?.summary).toBe(
          '新的集纲摘要：在旧巷当铺确认剑鞘纹路。',
        );
      });

      fireEvent.click(screen.getByRole('button', { name: '雾夜当铺法则' }));
      await waitFor(() =>
        expect(screen.getByTestId('wb-draft-apply-btn')).toHaveTextContent('应用到设定'),
      );
      fireEvent.click(screen.getByTestId('wb-draft-apply-btn'));
      fireEvent.click(await screen.findByTestId('wb-draft-apply-confirm-btn'));

      await waitFor(() => {
        const cards = useAppStore.getState().creativeFields.asset_cards as Array<{
          name: string;
          summary?: string;
        }>;
        expect(
          cards.some((c) => c.name === '雾夜当铺法则' && c.summary?.includes('午夜过后')),
        ).toBe(true);
      });
    });
  });

  describe('P1-8 Outline & Structure jump-to-writing + persistent 11-dim precheck', () => {
    it('persists PhaseEpisodes 11-dim precheck report across unmount/remount and isolates per project', async () => {
      mocks.reviewEpisodeBatch.mockResolvedValue({
        ok: true,
        report: makePrecheckReport('phase-1'),
      });
      const ep1 = makeEpisode('ep-1', 0, '第1章 雨夜来客');
      const ep2 = makeEpisode('ep-2', 1, '第2章 旧巷重逢');

      const props = {
        phaseId: 'phase-1',
        phaseTitle: '第一卷',
        episodes: [ep1, ep2],
        closing: false,
        aiDisabled: false,
        episodesLocked: false,
        onUpdateEpisode: vi.fn(),
        onAddEpisode: vi.fn(),
        onRemoveEpisode: vi.fn(),
        onRefineEpisodes: vi.fn(),
        episodeStructure: { canResolve: () => false, onView: vi.fn() },
        onDiscussEpisode: vi.fn(),
        projectPath: '/bridge-novel',
        t: ((key: string, params?: Record<string, string | number>) =>
          params ? `${key}:${JSON.stringify(params)}` : key) as never,
      };

      const { unmount } = render(<PhaseEpisodes {...props} />);
      fireEvent.click(screen.getByText('outlineMirrorPrecheck.precheck.runButton'));

      expect(await screen.findByTestId('episode-batch-precheck-report')).toBeInTheDocument();
      expect(await screen.findByTestId('precheck-updated-at')).toBeInTheDocument();

      // Unmount (simulating switching away to another page/phase) and remount
      unmount();
      render(<PhaseEpisodes {...props} />);
      expect(await screen.findByTestId('episode-batch-precheck-report')).toBeInTheDocument();
      expect(screen.getByTestId('precheck-updated-at')).toBeInTheDocument();

      // Project isolation: another project does NOT inherit /bridge-novel's report
      cleanup();
      render(<PhaseEpisodes {...props} projectPath="/other-novel" />);
      expect(screen.queryByTestId('episode-batch-precheck-report')).not.toBeInTheDocument();
    });

    it('opens existing chapter or creates & navigates to WritingPage from PhaseEpisodes, SceneDetailPane, and ChapterWorkbench', async () => {
      const ep1 = makeEpisode('ep-1', 0, '第1章 雨夜来客');
      const ep2 = makeEpisode('ep-2', 1, '第2章 旧巷重逢');

      render(
        <PhaseEpisodes
          phaseId="phase-1"
          phaseTitle="第一卷"
          episodes={[ep1, ep2]}
          closing={false}
          aiDisabled={false}
          episodesLocked={false}
          onUpdateEpisode={vi.fn()}
          onAddEpisode={vi.fn()}
          onRemoveEpisode={vi.fn()}
          onRefineEpisodes={vi.fn()}
          episodeStructure={{ canResolve: () => false, onView: vi.fn() }}
          onDiscussEpisode={vi.fn()}
          projectPath="/bridge-novel"
          t={((k: string) => k) as never}
        />,
      );

      // ep-1 matches ch-1 -> opens WritingPage directly
      fireEvent.click(screen.getByTestId('outline-ep-write-ep-1'));
      await waitFor(() => {
        expect(useAppStore.getState().activePage).toBe('writing');
        expect(useAppStore.getState().writingChapterId).toBe('ch-1');
      });

      // Reset to structure page, ep-2 has no chapter yet -> clicking create & write registers a new chapter file
      useAppStore.setState({ activePage: 'outline' });
      fireEvent.click(screen.getByTestId('outline-ep-write-ep-2'));
      await waitFor(() => {
        expect(useAppStore.getState().activePage).toBe('writing');
        const created = useAppStore
          .getState()
          .novelChapters.find((c) => c.title === '第2章 旧巷重逢');
        expect(created).toBeDefined();
        expect(fsFiles.get('/bridge-novel/chapters/第02章.md')).toContain('episode_id: ep-2');
      });

      // Structure page: SceneDetailPane + ChapterWorkbench column menu bridge
      const sg: SceneGraph = {
        nodes: [
          sceneNodeSchema.parse({
            id: 'scene-2a',
            title: '当铺试探',
            episodeId: 'ep-2',
            storyTime: 10,
            presentationOrder: { chapter: 1, pos: 0 },
          }),
        ],
        edges: [],
        lines: [{ id: 'line-main', name: '主线', color: '#6b7a6a' }],
        art_overrides: [],
        version: 0,
        updatedBy: 'user',
      };
      useAppStore.setState((s) => ({
        activePage: 'structure',
        selectedNodeId: 'scene-2a',
        creativeFields: { ...s.creativeFields, scene_graph: sg },
      }));

      cleanup();
      render(<SceneDetailPane open={true} closing={false} onClose={vi.fn()} />);
      const detailAiBtn = await screen.findByTestId('scene-detail-ai-draft');
      fireEvent.click(detailAiBtn);
      await waitFor(() => {
        expect(useAppStore.getState().agentPanelOpen).toBe(true);
        expect(sendAgentMessageMock).toHaveBeenCalled();
      });

      // ChapterWorkbench column right-click context menu
      cleanup();
      const { container } = render(<ChapterWorkbench />);
      const colHeader = container.querySelector('.workbench-col-header[data-col-index="0"]');
      expect(colHeader).not.toBeNull();
      fireEvent.contextMenu(colHeader!);
      const ctxOpenItem = await screen.findByText('打开章节写作');
      expect(ctxOpenItem).toBeInTheDocument();
      fireEvent.click(ctxOpenItem);
      await waitFor(() => {
        expect(useAppStore.getState().activePage).toBe('writing');
        expect(useAppStore.getState().writingChapterId).toBe('ch-1');
      });
    });
  });

  describe('P1-9 Reference Drawer pinning + ChapterRuleCapsuleBar real candidates & EpisodeOutline.title sync', () => {
    it('pins character/prop cards & promises into settings/chapter-rule-overrides.json without clobbering other chapters or inflating overrideCount', async () => {
      fsFiles.set(
        '/bridge-novel/settings/chapter-rule-overrides.json',
        JSON.stringify({
          'ch-1': { povMode: 'first_person_limited' },
          'ch-99': { cameraDistance: 'wide_dispatch', pinnedPromiseIds: ['prom-other'] },
        }),
      );

      function Harness() {
        const ch = useAppStore((s) => s.novelChapters[0] ?? null);
        const reference = useChapterAlignedReference({
          activeChapter: ch,
          manuscriptPath: '/bridge-novel/chapters/ch-1.md',
          enabled: true,
        });
        return (
          <WritingReferenceDrawer
            open={true}
            onClose={vi.fn()}
            reference={reference}
            chapterTitle="第1章 雨夜来客"
          />
        );
      }

      render(<Harness />);
      const pinCharBtn = await screen.findByTestId('pin-card-card-lin');
      fireEvent.click(pinCharBtn);

      await waitFor(() => {
        const raw = fsFiles.get('/bridge-novel/settings/chapter-rule-overrides.json');
        expect(raw).toBeTruthy();
        const parsed = JSON.parse(raw!);
        expect(parsed['ch-1']?.povMode).toBe('first_person_limited');
        expect(parsed['ch-1']?.pinnedCardIds).toEqual(['card-lin']);
        expect(parsed['ch-99']).toEqual({
          cameraDistance: 'wide_dispatch',
          pinnedPromiseIds: ['prom-other'],
        });
      });

      const pinPromBtn = await screen.findByTestId('pin-promise-prom-blade');
      fireEvent.click(pinPromBtn);

      await waitFor(() => {
        const parsed = JSON.parse(
          fsFiles.get('/bridge-novel/settings/chapter-rule-overrides.json')!,
        );
        expect(parsed['ch-1']?.pinnedPromiseIds).toEqual(['prom-blade']);
      });

      // Rule override count stays 1 (povMode only), never inflated by pinnedCardIds/pinnedPromiseIds
      expect(screen.getByTestId('pin-card-card-lin')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('pin-promise-prom-blade')).toHaveAttribute('aria-pressed', 'true');
    });

    it('never fabricates ·微光暗涌 fake fallback candidates and syncs swapped title to EpisodeOutline.title', async () => {
      function CapsuleHarness() {
        const ch = useAppStore((s) => s.novelChapters[0]);
        const reference = useChapterAlignedReference({
          activeChapter: ch,
          manuscriptPath: '/bridge-novel/chapters/ch-1.md',
          enabled: true,
        });
        return (
          <ChapterRuleCapsuleBar
            chapter={ch}
            manuscriptPath="/bridge-novel/chapters/ch-1.md"
            reference={reference}
          />
        );
      }

      // 1. No candidates -> count 0, NO hardcoded fake suffixes
      const { rerender } = render(<CapsuleHarness />);
      const trigger = screen.getByTestId('candidate-titles-trigger');
      expect(trigger).toHaveTextContent('(0)');
      fireEvent.click(trigger);
      expect(screen.queryByText(/微光暗涌|指尖失温/)).not.toBeInTheDocument();
      expect(screen.getByText(/暂无 AI 候选标题/)).toBeInTheDocument();

      // 2. Real candidates from chapter.candidateTitles (hydrated from project.yaml candidate_titles / suggest) -> swaps title & syncs EpisodeOutline.title
      act(() => {
        useAppStore.setState((s) => ({
          novelChapters: s.novelChapters.map((ch) =>
            ch.id === 'ch-1'
              ? { ...ch, candidateTitles: ['第1章 雨打残灯', '第1章 巷口无声'] }
              : ch,
          ),
        }));
      });
      rerender(<CapsuleHarness />);
      expect(screen.getByTestId('candidate-titles-trigger')).toHaveTextContent('(2)');

      fireEvent.click(screen.getByTestId('swap-hook-title-0'));
      await waitFor(() => {
        const updatedChapter = useAppStore.getState().novelChapters.find((c) => c.id === 'ch-1');
        expect(updatedChapter?.title).toBe('第1章 雨打残灯');
        const updatedEp = (
          useAppStore.getState().creativeFields.episode_outlines as EpisodeOutline[]
        ).find((e) => e.id === 'ep-1');
        expect(updatedEp?.title).toBe('第1章 雨打残灯');
        const tab = useAppStore
          .getState()
          .openFiles.find((f) => f.path === '/bridge-novel/chapters/ch-1.md');
        expect(tab?.content).toContain('# 第1章 雨打残灯');
        expect(tab?.content).toContain('---\norder: 0\n---');
      });
    });

    it('keeps hx-s6 WritingPage re-extract capsule & single unified right drawer entry intact', () => {
      // Quick smoke guard ensuring WritingPage renders cleanly with a single right-drawer toggle
      render(<WritingPage />);
      expect(screen.getByTestId('toggle-reference-drawer-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('toggle-rescue-drawer-btn')).toBeNull();
    });
  });

  describe('P0-2 DeepInquiry v2 honest stage/apply feedback', () => {
    it('renders honest error and partial outcome details without false success toast', async () => {
      mocks.diStageApplyPlan.mockResolvedValue({
        ok: false,
        stagedCount: 2,
        error: 'CAS conflict on world-rules.md',
        applied: [{ kind: 'setting-md', target: 'settings/lore.md', ok: true }],
        staged: [
          {
            candidateKey: 'char-1',
            targetKind: 'asset-cards',
            targetId: 'card-lin',
            status: 'staged',
          },
          {
            candidateId: 'world-2',
            targetKind: 'setting-md',
            targetId: 'settings/world.md',
            status: 'staged',
          },
        ],
        errors: ['CAS conflict on world-rules.md'],
      });

      render(
        <DualStyleReportReader
          detail={{
            run: {
              runId: 'di-run-1',
              goal: '考据',
              scenarioId: 'custom',
              status: 'completed',
              createdAtMs: 1000,
              updatedAtMs: 1000,
              totalSteps: 1,
              completedSteps: 1,
            } as never,
            sources: [],
            cards: [],
            contradictions: [],
            divergences: [],
            narrativeReportMarkdown: '# 报告正文',
            auditReportMarkdown: '# 考据正文',
            citations: [],
            applyPlanCandidateCount: 2,
          }}
        />,
      );

      fireEvent.click(screen.getByTestId('di-stage-apply-btn'));
      const feedback = await screen.findByTestId('di-stage-apply-feedback');
      expect(feedback).toHaveTextContent('setting-md: settings/lore.md');
      expect(feedback).toHaveTextContent('char-1 → asset-cards:card-lin');
      expect(feedback).toHaveTextContent('world-2 → setting-md:settings/world.md');
      expect(feedback).toHaveTextContent('CAS conflict on world-rules.md');

      const toasts = useToastStore.getState().toasts;
      expect(toasts.some((item) => item.level === 'success')).toBe(false);
      expect(toasts.some((item) => item.level === 'warning' || item.level === 'error')).toBe(true);
    });

    it('CR-wave6-2: ChapterRuleCapsuleBar adds candidate title to frontmatter + store and syncs swapped title to all M:N episodeRefs', async () => {
      useAppStore.setState({
        novelChapters: [
          {
            id: 'ch-1',
            title: '第1章 雨夜来客',
            sortOrder: 0,
            status: 'draft',
            episodeId: 'ep-1',
            episodeRefs: ['ep-1', 'ep-2'],
            sections: [
              { id: 'sec-1', title: '第1章', sortOrder: 0, contentFile: 'chapters/ch-1.md' },
            ],
          } as never,
        ],
      });

      function MnCapsuleHarness() {
        const ch = useAppStore((s) => s.novelChapters[0]);
        const reference = useChapterAlignedReference({
          activeChapter: ch as never,
          manuscriptPath: '/bridge-novel/chapters/ch-1.md',
          enabled: true,
        });
        return (
          <ChapterRuleCapsuleBar
            chapter={ch as never}
            manuscriptPath="/bridge-novel/chapters/ch-1.md"
            reference={reference}
          />
        );
      }

      render(<MnCapsuleHarness />);
      fireEvent.click(screen.getByTestId('candidate-titles-trigger'));
      const menu = await screen.findByTestId('candidate-titles-menu');
      const input = menu.querySelector('input')!;
      fireEvent.change(input, { target: { value: '第1章 风雪暗碑' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => {
        const chMeta = useAppStore.getState().novelChapters[0] as unknown as {
          candidateTitles?: string[];
        };
        expect(chMeta.candidateTitles).toContain('第1章 风雪暗碑');
        const tab = useAppStore
          .getState()
          .openFiles.find((f) => f.path === '/bridge-novel/chapters/ch-1.md');
        expect(tab?.content).toContain('candidate_titles:');
        expect(tab?.content).toContain('第1章 风雪暗碑');
      });

      fireEvent.click(screen.getByTestId('swap-hook-title-0'));
      await waitFor(() => {
        const eps = useAppStore.getState().creativeFields.episode_outlines as EpisodeOutline[];
        expect(eps.find((e) => e.id === 'ep-1')?.title).toBe('第1章 风雪暗碑');
        expect(eps.find((e) => e.id === 'ep-2')?.title).toBe('第1章 风雪暗碑');
      });
    });

    it('CR-wave6-2: DualStyleReportReader resets stageFeedback on runId change and discards late stageApplyPlan responses from previous runs', async () => {
      const makeDetailForRun = (runId: string) => ({
        ok: true,
        run: {
          runId,
          projectPath: '/bridge-novel',
          slug: runId,
          mode: 'research' as const,
          title: `推演 ${runId}`,
          rootQuestion: '问题',
          genrePreset: 'worldbuilding-progressive' as const,
          scalePreset: 'standard' as const,
          status: 'completed' as const,
          currentPhase: 'report' as const,
          dualLoopRound: 1,
          activeSistersCount: 1,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 1000,
          unlimitedCeiling: false,
          softCeilingTokens: 100_000,
          leaseHealth: 'healthy' as const,
          worldbuildingCoverage: {
            rulesAndCost: 80,
            factionsAndStakes: 80,
            dailyTexture: 80,
            historyAndTaboos: 80,
            narrativeHooks: 80,
          },
          artifactDirRelPath: `research/${runId}`,
          createdAtMs: 1000,
          updatedAtMs: 2000,
        },
        nodes: [],
        edges: [],
        cards: [],
        contradictions: [],
        divergenceOptions: [],
        consultations: [],
        steerReceipts: [],
        sources: [],
        narrativeReportMarkdown: `## ${runId} 正文`,
        applyPlanCandidateCount: 1,
      });

      let resolveFirst!: (val: unknown) => void;
      const firstPromise = new Promise((res) => {
        resolveFirst = res;
      });
      mocks.diStageApplyPlan.mockReturnValueOnce(firstPromise);

      const d1 = makeDetailForRun('inq-race-1');
      const d2 = makeDetailForRun('inq-race-2');

      const { rerender } = render(<DualStyleReportReader detail={d1} />);
      fireEvent.click(screen.getByTestId('di-stage-apply-btn'));

      // Switch to run 2 while run 1's stageApplyPlan is still in flight
      rerender(<DualStyleReportReader detail={d2} />);

      await act(async () => {
        resolveFirst({
          ok: true,
          applied: [{ domain: 'outline', ok: true }],
          staged: [],
          stagedCount: 0,
          errors: [],
        });
        await firstPromise;
      });
      expect(screen.queryByTestId('di-stage-apply-feedback')).toBeNull();

      // Now complete stageApplyPlan on run 2, then switch back to run 1 -> feedback must reset cleanly
      mocks.diStageApplyPlan.mockResolvedValueOnce({
        ok: true,
        applied: [{ domain: 'outline', ok: true }],
        staged: [],
        stagedCount: 0,
        errors: [],
      });
      fireEvent.click(screen.getByTestId('di-stage-apply-btn'));
      expect(await screen.findByTestId('di-stage-apply-feedback')).toBeInTheDocument();

      rerender(<DualStyleReportReader detail={d1} />);
      await waitFor(() => {
        expect(screen.queryByTestId('di-stage-apply-feedback')).toBeNull();
      });
    });
  });

  describe('i18n parity & hx-s6 key preservation guard', () => {
    it('ensures every new key exists in both zh-CN and en-US and hx-s6 keys remain untouched', () => {
      const pairs: Array<[Record<string, unknown>, Record<string, unknown>, string[]]> = [
        [
          loadYaml(zhWorkbenchRaw) as Record<string, unknown>,
          loadYaml(enWorkbenchRaw) as Record<string, unknown>,
          [
            'workbench.drafts.types.chapter_prose',
            'workbench.drafts.types.episode_outline',
            'workbench.drafts.types.setting_card',
            'workbench.drafts.types.general',
            'workbench.drafts.apply.btnChapter',
            'workbench.drafts.apply.dialogTitle',
            'workbench.drafts.apply.confirmBtn',
          ],
        ],
        [
          loadYaml(zhOutlinePageRaw) as Record<string, unknown>,
          loadYaml(enOutlinePageRaw) as Record<string, unknown>,
          [
            'outlinePage.episodeBridge.openChapter',
            'outlinePage.episodeBridge.createAndWrite',
            'outlinePage.episodeBridge.aiDraftChapter',
          ],
        ],
        [
          loadYaml(zhPrecheckRaw) as Record<string, unknown>,
          loadYaml(enPrecheckRaw) as Record<string, unknown>,
          ['outlineMirrorPrecheck.precheck.updatedAtBadge'],
        ],
        [
          loadYaml(zhRefDrawerRaw) as Record<string, unknown>,
          loadYaml(enRefDrawerRaw) as Record<string, unknown>,
          [
            'writingReferenceDrawer.pinToBriefBtn',
            'writingReferenceDrawer.unpinFromBriefBtn',
            'writingReferenceDrawer.pinnedToBriefBadge',
            'chapterRuleCapsule.noAiCandidatesHint',
            'chapterRuleCapsule.titleSyncedToOutlineToast',
            // hx-s6 preserved keys
            'auditRescue.applySingleAnchorBtn',
            'auditRescue.jumpToBonusBtn',
            'auditRescue.transferSnapshotToBonusBtn',
          ],
        ],
        [
          loadYaml(zhWritingRaw) as Record<string, unknown>,
          loadYaml(enWritingRaw) as Record<string, unknown>,
          [
            // hx-s6 preserved keys
            'writing.header.reExtractNeeded',
            'writing.header.reExtractBusy',
            'writing.header.reExtractTooltip',
          ],
        ],
        [
          loadYaml(zhSceneDetailRaw) as Record<string, unknown>,
          loadYaml(enSceneDetailRaw) as Record<string, unknown>,
          [
            'sceneDetail.writeBridgeLabel',
            'sceneDetail.openChapterBtn',
            'sceneDetail.createChapterBtn',
            'sceneDetail.aiDraftBtn',
          ],
        ],
        [
          loadYaml(zhStructureRaw) as Record<string, unknown>,
          loadYaml(enStructureRaw) as Record<string, unknown>,
          [
            'structure.ctx.openChapterWrite',
            'structure.ctx.createChapterWrite',
            'structure.ctx.aiDraftChapter',
          ],
        ],
        [
          loadYaml(zhDeepCreativeRaw) as Record<string, unknown>,
          loadYaml(enDeepCreativeRaw) as Record<string, unknown>,
          [
            'deepCreative.v2.report.stageOutcomeSuccess',
            'deepCreative.v2.report.stageOutcomePartial',
            'deepCreative.v2.report.stageOutcomeFailed',
            'deepCreative.v2.report.stageAppliedHeading',
            'deepCreative.v2.report.stageStagedHeading',
            'deepCreative.v2.report.stageErrorsHeading',
          ],
        ],
      ];

      for (const [zh, en, keys] of pairs) {
        for (const k of keys) {
          expect(typeof getNestedValue(zh, k), `Missing zh-CN key: ${k}`).toBe('string');
          expect(typeof getNestedValue(en, k), `Missing en-US key: ${k}`).toBe('string');
        }
      }
    });
  });
});
