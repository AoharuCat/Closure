import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { parse as loadYaml } from 'yaml';
import {
  PAYOFF_SETTLEMENT_VOCAB,
  TWIST_MECHANISM_VOCAB,
  type DeleteImpactReport,
  type ExecuteChapterRollbackResult,
  type ExecuteSafeDeleteResult,
  type PreWriteReadinessIpcResult,
  type TrashManifest,
} from '@closure/shared-contracts';
import zhOverviewSetupRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enOverviewSetupRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhOutlinePageRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enOutlinePageRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import enAgentRaw from '../src/shared/i18n/en-US/agent.yaml?raw';

const TEST_HERE = dirname(fileURLToPath(import.meta.url));
const safeDeleteCssRaw = readFileSync(
  resolve(TEST_HERE, '../src/features/safe-delete/safeDelete.css'),
  'utf8',
);
const outlineMirrorPrecheckCssRaw = readFileSync(
  resolve(TEST_HERE, '../src/features/outline/outlineMirrorPrecheck.css'),
  'utf8',
);
const timelineW7CssRaw = readFileSync(
  resolve(TEST_HERE, '../src/features/timeline/timeline-w7.css'),
  'utf8',
);
const detailPaneCssRaw = readFileSync(
  resolve(TEST_HERE, '../src/shared/components/detail-pane/detail-pane.css'),
  'utf8',
);
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { SAFE_DELETE_PROPOSAL_TOOLS, WRITE_TOOLS } from '../src/shared/store/agentDiffSlice';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { resetActivePhaseTracking } from '../src/features/editor/outlinePanelModel';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';
import { openOrCreateChapterForEpisode } from '../src/features/outline/episodeWritingBridge';
import {
  PreWriteReadinessModal,
  unmountPreWriteReadinessPortal,
} from '../src/features/outline/PreWriteReadinessModal';
import { usePreWriteReadinessStore } from '../src/features/outline/preWriteReadinessStore';
import {
  SafeDeleteHost,
  unmountSafeDeletePortal,
  useSafeDeleteStore,
} from '../src/features/safe-delete';
import { ProjectTreeContextMenu } from '../src/features/project-tree/ProjectTreeContextMenu';
import {
  SafeDeleteProposalCard,
  extractSafeDeleteProposal,
} from '../src/features/agent-panel/SafeDeleteProposalCard';
import { toolIconNames, toolLabel, toolSummary } from '../src/features/agent-panel/toolMeta';
import { hasExplicitIconMapping } from '../src/features/agent-panel/fluentAgentIcons';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

vi.mock('../src/features/editor/TiptapEditor', () => ({
  TiptapEditor: ({ content = '', editable = true }: { content?: string; editable?: boolean }) => (
    <textarea aria-label="Mock Tiptap" value={content} readOnly data-editable={String(editable)} />
  ),
}));

declare global {
  interface Window {
    closureDesktop: any;
  }
}

function flattenLeaves(node: unknown, prefix: string, out: Map<string, unknown>): void {
  if (node && typeof node === 'object' && !Array.isArray(node)) {
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        flattenLeaves(val, nextPath, out);
      } else {
        out.set(nextPath, val);
      }
    }
  }
}

const DEFAULT_OUTLINE_VIEW = {
  selectedPhaseId: null,
  detailOpen: false,
  draftsOpen: { characters: false, arc: false, pacing: false },
};

const makeEpisode = (
  id: string,
  index: number,
  title: string,
  phase_ref: string,
  extra: Record<string, unknown> = {},
) => ({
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
  phase_ref,
  status: 'planned' as const,
  ...extra,
});

function setupWorkspace(
  overrides: Record<string, unknown> = {},
  desktopOverrides: Record<string, unknown> = {},
) {
  useAppStore.setState({
    currentProject: {
      projectId: 'proj-w7',
      name: 'Wave 7 Demo',
      path: '/w7-project',
      type: 'novel',
    },
    projectDocumentHydrated: true,
    creativeFields: {},
    fieldMetadata: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    novelChapters: [],
    openFiles: [],
    activeFilePath: null,
    writingChapterId: null,
    activePage: 'outline',
    activeSidebarPanel: 'files',
    agentPanelOpen: false,
    agentRunStates: {},
    resolvedLocale: 'zh-CN',
    outlineView: DEFAULT_OUTLINE_VIEW,
    outlineViewHydratedPath: null,
    outlineFocusTarget: null,
    sendAgentMessage: vi.fn(async () => undefined),
    setAgentPanelOpen: vi.fn((open: boolean) => {
      useAppStore.setState({ agentPanelOpen: open } as any);
    }),
    setActivePage: vi.fn((page: string) => {
      useAppStore.setState({ activePage: page } as any);
    }),
    setActiveSidebarPanel: vi.fn((panel: string) => {
      useAppStore.setState({ activeSidebarPanel: panel } as any);
    }),
    updateField: vi.fn((field: string, data: unknown) => {
      useAppStore.setState(
        (s) =>
          ({
            creativeFields: { ...s.creativeFields, [field]: data },
          }) as any,
      );
    }),
    saveProjectMeta: vi.fn(async () => ({ ok: true })),
    flushChaptersMeta: vi.fn(async () => ({ ok: true })),
    refreshWordCount: vi.fn(async () => undefined),
    closeFilesUnder: vi.fn(),
    ...overrides,
  } as any);

  (globalThis.window as any) = globalThis.window ?? {};
  const pick = (keys: string[]) =>
    Object.fromEntries(
      keys.filter((k) => k in desktopOverrides).map((k) => [k, desktopOverrides[k]]),
    );
  (window as any).closureDesktop = {
    listDir: vi.fn(async () => []),
    ...desktopOverrides,
    setting: {
      syncField: vi.fn(async () => undefined),
      ...pick(['syncField']),
      ...((desktopOverrides?.setting as Record<string, unknown> | undefined) ?? {}),
    },
    project: {
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
      ...pick(['saveProjectMeta']),
      ...((desktopOverrides?.project as Record<string, unknown> | undefined) ?? {}),
    },
    chapter: {
      ...pick(['checkPreWriteReadiness']),
      ...((desktopOverrides?.chapter as Record<string, unknown> | undefined) ?? {}),
    },
    fs: {
      wordCount: vi.fn(async () => 0),
      readDirectory: vi.fn(async () => []),
      createEntry: vi.fn(async () => true),
      writeFile: vi.fn(async () => true),
      readFile: vi.fn(async () => ''),
      ...pick([
        'wordCount',
        'readDirectory',
        'createEntry',
        'writeFile',
        'readFile',
        'previewDeleteImpact',
        'executeSafeDelete',
        'rollbackLatestChapter',
        'listDeleteTrash',
        'restoreDeleteTrash',
      ]),
      ...((desktopOverrides?.fs as Record<string, unknown> | undefined) ?? {}),
    },
    git: {
      ...pick(['gitRestoreVersion']),
      ...((desktopOverrides?.git as Record<string, unknown> | undefined) ?? {}),
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset.motion = 'reduced';
  resetActivePhaseTracking();
  phaseDetailPaneStore.reset();
  useToastStore.setState({ toasts: [] });
  useSafeDeleteStore.getState().reset();
  usePreWriteReadinessStore.getState().reset();
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  unmountSafeDeletePortal();
  unmountPreWriteReadinessPortal();
  useSafeDeleteStore.getState().reset();
  usePreWriteReadinessStore.getState().reset();
  vi.restoreAllMocks();
});

describe('Wave 7 Batch 4C — i18n 双语 1:1 对齐与工具图标映射完备性', () => {
  it('overviewSetup / outlinePage / agent 新增双语叶子键 1:1 对称且无空白或裸键泄漏', () => {
    for (const [zhRaw, enRaw, ns] of [
      [zhOverviewSetupRaw, enOverviewSetupRaw, 'overviewSetup'],
      [zhOutlinePageRaw, enOutlinePageRaw, 'outlinePage'],
      [zhAgentRaw, enAgentRaw, 'agent'],
    ] as const) {
      const zhDoc = loadYaml(zhRaw) as Record<string, unknown>;
      const enDoc = loadYaml(enRaw) as Record<string, unknown>;
      expect(zhDoc).toHaveProperty(ns);
      expect(enDoc).toHaveProperty(ns);

      const zhLeaves = new Map<string, unknown>();
      const enLeaves = new Map<string, unknown>();
      flattenLeaves(zhDoc[ns], ns, zhLeaves);
      flattenLeaves(enDoc[ns], ns, enLeaves);

      expect([...zhLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());
      for (const [k, v] of zhLeaves) {
        expect(typeof v, `${k} in zh-CN`).toBe('string');
        expect(String(v).trim().length, `${k} in zh-CN non-empty`).toBeGreaterThan(0);
      }
      for (const [k, v] of enLeaves) {
        expect(typeof v, `${k} in en-US`).toBe('string');
        expect(String(v).trim().length, `${k} in en-US non-empty`).toBeGreaterThan(0);
      }
    }
  });

  it('toolMeta 全集图标在 fluentAgentIcons 均有显式映射，且 Wave 6/7 工具双语标签与摘要完整', () => {
    for (const icon of toolIconNames()) {
      expect(hasExplicitIconMapping(icon), `icon "${icon}" must map explicitly`).toBe(true);
    }

    const wave7Tools = [
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
      'deep_inquiry_start',
      'deep_inquiry_read',
      'deep_inquiry_apply',
      'request_deep_research',
      'consult_plot_council',
      'workbench_update_draft',
      'world_table_define',
      'world_table_mutate',
      'query_world_tables',
      'card_schema_read',
      'card_schema_update',
      'relationship_graph_update',
      'git_create_checkpoint',
      'propose_git_restore',
      'delete_impact_preview',
      'propose_safe_delete',
      'propose_chapter_rollback',
    ];

    for (const id of wave7Tools) {
      const zh = toolLabel(id, (k) => translate('zh-CN', k));
      const en = toolLabel(id, (k) => translate('en-US', k));
      expect(zh, `${id} zh label should not fall back to raw id`).not.toBe(id);
      expect(en, `${id} en label should not fall back to raw id`).not.toBe(id);
      expect(zh).not.toContain('agent.tool.');
      expect(en).not.toContain('agent.tool.');
    }

    expect(
      toolSummary({
        toolName: 'propose_safe_delete',
        metadata: { target: { kind: 'chapter', id: 'ch-02', label: '第二章' } },
      }),
    ).toBe('chapter:第二章');
    expect(
      toolSummary({
        toolName: 'propose_git_restore',
        metadata: { shortOid: 'a1b2c3d', targetMessage: '保存第三章定稿' },
      }),
    ).toBe('a1b2c3d · 保存第三章定稿');

    expect(WRITE_TOOLS).toEqual(
      expect.arrayContaining([
        'card_schema_update',
        'relationship_graph_update',
        'world_table_define',
        'world_table_mutate',
        'git_create_checkpoint',
      ]),
    );
    expect(SAFE_DELETE_PROPOSAL_TOOLS).toEqual([
      'propose_safe_delete',
      'propose_chapter_rollback',
      'propose_git_restore',
    ]);
  });
});

describe('Wave 7 M7 — episodeWritingBridge 开写前就绪阀门与双轨补齐弹窗', () => {
  const blockedValveResult: PreWriteReadinessIpcResult = {
    passed: false,
    nextAction: 'MIXED_REMEDIATE_AND_ASK',
    checks: [],
    failedChecks: [
      {
        checkId: 'plot.chapter_brief_goal',
        domain: 'plot_hierarchy',
        passed: false,
        summaryZh: '第 1 集缺少核心事件与集尾钩子细纲',
        remediationTrack: 'auto_remediable_by_leader',
        suggestedTools: ['episode_outlines_update'],
      },
      {
        checkId: 'foundation.creative_brief_core',
        domain: 'book_foundation',
        passed: false,
        summaryZh: '项目尚未锁定核心卖点与视角契约',
        remediationTrack: 'requires_author_input',
        suggestedTools: [],
        authorQuestionHint: '请先在总览页确认人称视角与核心卖点标签',
      },
    ],
    autoRemediableChecks: [
      {
        checkId: 'plot.chapter_brief_goal',
        domain: 'plot_hierarchy',
        passed: false,
        summaryZh: '第 1 集缺少核心事件与集尾钩子细纲',
        remediationTrack: 'auto_remediable_by_leader',
        suggestedTools: ['episode_outlines_update'],
      },
    ],
    authorInputChecks: [
      {
        checkId: 'foundation.creative_brief_core',
        domain: 'book_foundation',
        passed: false,
        summaryZh: '项目尚未锁定核心卖点与视角契约',
        remediationTrack: 'requires_author_input',
        suggestedTools: [],
        authorQuestionHint: '请先在总览页确认人称视角与核心卖点标签',
      },
    ],
    summaryZh: '共 2 项开写前条件未就绪',
  };

  it('阀门未通过时严禁创建空白孤儿 .md 或派发 ai_draft，弹出双轨阀门并支持一键交总编补齐与直跳总览', async () => {
    const checkPreWriteReadiness = vi.fn(async () => blockedValveResult);
    const createEntry = vi.fn(async () => true);
    const writeFile = vi.fn(async () => true);
    const chainEvents: CustomEvent[] = [];
    const onChain = (e: Event) => chainEvents.push(e as CustomEvent);
    window.addEventListener('closure:run-chapter-chain', onChain);

    setupWorkspace({}, { checkPreWriteReadiness, createEntry, writeFile });
    render(<PreWriteReadinessModal />);

    const ep = makeEpisode('ep-1', 0, '雨夜叩门', 'phase-1');
    await act(async () => {
      await openOrCreateChapterForEpisode({
        episode: ep as any,
        action: 'ai_draft',
        t: (k, v) => translate('zh-CN', k, v),
      });
    });

    expect(checkPreWriteReadiness).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w7-project',
        episodeId: 'ep-1',
        targetChapterNumber: 1,
      }),
    );
    // Zero orphan .md files created and zero AI draft chain events dispatched!
    expect(createEntry).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(chainEvents).toHaveLength(0);

    const dialog = await screen.findByTestId('prewrite-readiness-valve-modal');
    expect(dialog).toBeTruthy();
    expect(screen.getByTestId('valve-auto-remediable-section')).toBeTruthy();
    expect(screen.getByTestId('valve-author-input-section')).toBeTruthy();

    // Jump to Overview for author decision check
    fireEvent.click(screen.getByTestId('valve-jump-foundation.creative_brief_core'));
    expect(useAppStore.getState().activePage).toBe('overview');

    // First-chapter style gate jumps directly to Writing Rules page with localized copy
    const styleGateResult: PreWriteReadinessIpcResult = {
      passed: false,
      nextAction: 'ASK_AUTHOR_FIRST',
      checks: [],
      failedChecks: [
        {
          checkId: 'foundation.writing_style_established',
          domain: 'book_foundation',
          passed: false,
          summaryZh: '第 1 章开写前尚未确立本书文风',
          remediationTrack: 'requires_author_input',
          suggestedTools: ['ask_author', 'configure_writing_style_and_rules'],
          authorQuestionHint: '请先选定本书文风',
        },
      ],
      autoRemediableChecks: [],
      authorInputChecks: [
        {
          checkId: 'foundation.writing_style_established',
          domain: 'book_foundation',
          passed: false,
          summaryZh: '第 1 章开写前尚未确立本书文风',
          remediationTrack: 'requires_author_input',
          suggestedTools: ['ask_author', 'configure_writing_style_and_rules'],
          authorQuestionHint: '请先选定本书文风',
        },
      ],
      summaryZh: '共 1 项开写前条件未就绪',
    };
    act(() => {
      usePreWriteReadinessStore.getState().openValveModal({
        projectPath: '/w7-project',
        episode: ep as any,
        action: 'ai_draft',
        result: styleGateResult,
      });
    });
    const styleJumpBtn = await screen.findByTestId(
      'valve-jump-foundation.writing_style_established',
    );
    expect(styleJumpBtn.textContent).toContain(
      translate('zh-CN', 'outlinePage.readinessValve.jumpWritingRules'),
    );
    fireEvent.click(styleJumpBtn);
    expect(useAppStore.getState().activePage).toBe('writing_rules');

    // Re-open valve and test 1-click Auto-Remediate by Leader
    await act(async () => {
      await openOrCreateChapterForEpisode({
        episode: ep as any,
        action: 'create',
        t: (k, v) => translate('zh-CN', k, v),
      });
    });

    fireEvent.click(await screen.findByTestId('valve-auto-remediate-btn'));
    expect(useAppStore.getState().agentPanelOpen).toBe(true);
    expect(useAppStore.getState().sendAgentMessage).toHaveBeenCalledWith(
      expect.stringContaining('ep-1'),
    );

    window.removeEventListener('closure:run-chapter-chain', onChain);
  });

  it('在阀门弹窗点击「重新体检并继续开写」通过后，自动创建章节并进入写作页', async () => {
    let passNow = false;
    const checkPreWriteReadiness = vi.fn(async () =>
      passNow
        ? ({
            passed: true,
            nextAction: 'PASS',
            checks: [],
            failedChecks: [],
            autoRemediableChecks: [],
            authorInputChecks: [],
            summaryZh: '开写条件全部就绪',
          } satisfies PreWriteReadinessIpcResult)
        : blockedValveResult,
    );
    const createEntry = vi.fn(async () => true);
    const writeFile = vi.fn(async () => true);

    setupWorkspace({}, { checkPreWriteReadiness, createEntry, writeFile });
    render(<PreWriteReadinessModal />);

    const ep = makeEpisode('ep-2', 1, '破庙拔剑', 'phase-1');
    await act(async () => {
      await openOrCreateChapterForEpisode({
        episode: ep as any,
        action: 'create',
        t: (k, v) => translate('zh-CN', k, v),
      });
    });
    expect(createEntry).not.toHaveBeenCalled();

    passNow = true;
    await act(async () => {
      fireEvent.click(await screen.findByTestId('valve-recheck-btn'));
    });

    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith(
        '/w7-project/chapters/第02章.md',
        expect.stringContaining('破庙拔剑'),
      );
    });
    expect(useAppStore.getState().activePage).toBe('writing');
  });
});

describe('Wave 7 M8 — SafeDeleteModal、章节双策略、末章回退、回收站还原与右键菜单', () => {
  const sampleImpact: DeleteImpactReport = {
    target: { kind: 'chapter', id: 'ch-02', label: '第二章 暗流' },
    allowed: true,
    recommendedChapterPolicy: 'intermediate_clear_keep_numbering',
    autoCleanableRefs: [
      { scope: 'scene_graph', path: 'scene_graph.nodes[1]', summary: '场景 sc-2 章节绑定' },
      { scope: 'episode_outlines', path: 'episode_outlines[1]', summary: '集纲 ep-2 状态回退' },
      { scope: 'promise_ledger', path: 'promise_ledger[0]', summary: '伏笔 pr-1 回收锚点' },
      {
        scope: 'relationship_graph',
        path: 'relationship_graph.edges[0]',
        summary: '关系边 edge-1',
      },
      { scope: 'sqlite', path: 'chapter_summaries.ch-02', summary: 'SQLite 章节摘要 1 行' },
    ],
    reassignableRefs: [],
    hardNarrativeConflicts: [],
    atlasCascadePlan: {
      removedIds: [{ collection: 'anchors', id: 'anc-2' }],
      clearedRefs: [],
      orphanedWarnings: [],
    },
    summaryZh: '涉及 6 处跨模块关联引用',
  };

  it('中间章节安全删除展示 6 域爆炸半径与双策略选择器（保留空位序号 vs 顺移重编号）并按所选策略执行', async () => {
    const previewDeleteImpact = vi.fn(async () => sampleImpact);
    const executeSafeDelete = vi.fn(
      async (): Promise<ExecuteSafeDeleteResult> => ({
        ok: true,
        opId: 'delop_002',
        trashDir: '/w7-project/.closure/trash/delop_002',
        preDeleteGitCommitOid: '1234567abcdef',
        report: sampleImpact,
        appliedCleanups: ['chapters/ch-02.md'],
      }),
    );

    setupWorkspace(
      {
        novelChapters: [
          { id: 'ch-01', title: '第一章', sortOrder: 1 },
          { id: 'ch-02', title: '第二章 暗流', sortOrder: 2 },
          { id: 'ch-03', title: '第三章', sortOrder: 3 },
        ],
      },
      { previewDeleteImpact, executeSafeDelete },
    );

    render(<SafeDeleteHost />);

    await act(async () => {
      useSafeDeleteStore.getState().openSafeDelete({
        projectPath: '/w7-project',
        target: { kind: 'chapter', id: 'ch-02', label: '第二章 暗流' },
      });
    });

    expect(await screen.findByTestId('safe-delete-modal')).toBeTruthy();
    expect(screen.getByTestId('safe-delete-blast-radius')).toBeTruthy();
    expect(screen.getByTestId('intermediate-chapter-policy-group')).toBeTruthy();

    // Default is preserve_gap_freeze; switch to renumber_shift
    const preserveBtn = screen.getByTestId('policy-preserve-gap-freeze');
    const renumberBtn = screen.getByTestId('policy-renumber-shift');
    expect(preserveBtn.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(renumberBtn);
    expect(renumberBtn.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      fireEvent.click(screen.getByTestId('safe-delete-confirm-btn'));
    });

    expect(executeSafeDelete).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w7-project',
        target: { kind: 'chapter', id: 'ch-02', label: '第二章 暗流' },
        chapterPolicy: 'renumber_shift',
        dryRun: false,
      }),
    );
  });

  it('末章干净回退展示双策略选择器与精确 SQLite + .md 清理预览并完成回退', async () => {
    const dryRollback: ExecuteChapterRollbackResult = {
      ok: true,
      opId: 'rb_dry',
      chapterId: 'ch-03',
      episodeIds: ['ep-3'],
      policy: 'rollback_latest_keep_episode',
      trashDir: '/w7-project/.closure/trash/rb_dry',
      removedRefs: ['chapters/ch-03.md'],
      updatedRefs: ['episode_outlines.ep-3.status->planned'],
      sqliteSummary: {
        removedChunkAndSummaryEntries: 4,
        removedChapterSummaries: 1,
        removedWorldPatches: 2,
        removedWorldSlices: 1,
        removedWorldGenerations: 1,
        rolledBackCustomDeltas: 3,
        removedMentions: 5,
        removedFeedbackRows: 1,
      },
    };
    const rollbackLatestChapter = vi.fn(async (req: any) => ({
      ...dryRollback,
      opId: req.dryRun ? 'rb_dry' : 'rb_live_003',
      policy: req.policy,
    }));
    const previewDeleteImpact = vi.fn(async () => ({
      ...sampleImpact,
      target: { kind: 'chapter' as const, id: 'ch-03', label: '第三章' },
    }));

    setupWorkspace(
      {
        novelChapters: [
          { id: 'ch-01', title: '第一章', sortOrder: 1 },
          { id: 'ch-03', title: '第三章', sortOrder: 3 },
        ],
      },
      { rollbackLatestChapter, previewDeleteImpact },
    );

    render(<SafeDeleteHost />);

    await act(async () => {
      useSafeDeleteStore.getState().openChapterRollback({
        projectPath: '/w7-project',
        chapterId: 'ch-03',
      });
    });

    expect(await screen.findByTestId('latest-rollback-policy-group')).toBeTruthy();
    expect(await screen.findByTestId('rollback-sqlite-preview')).toBeTruthy();

    fireEvent.click(screen.getByTestId('policy-rollback-with-episode'));

    await waitFor(() => {
      expect(rollbackLatestChapter).toHaveBeenCalledWith(
        expect.objectContaining({
          policy: 'rollback_latest_with_episode',
          dryRun: true,
        }),
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('safe-delete-confirm-btn'));
    });

    expect(rollbackLatestChapter).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w7-project',
        chapterId: 'ch-03',
        policy: 'rollback_latest_with_episode',
        dryRun: false,
      }),
    );
  });

  it('TrashRestoreDrawer 列出 .closure/trash/<opId> 快照并支持一键从回收站还原，ProjectTreeContextMenu 挂载入口完备', async () => {
    const trashEntries: TrashManifest[] = [
      {
        opId: 'op_trash_01',
        createdAt: '2026-11-19T12:00:00.000Z',
        projectPath: '/w7-project',
        operationKind: 'chapter_rollback',
        target: { kind: 'chapter', id: 'ch-03', label: '第三章' },
        preDeleteGitCommitOid: 'abcdef1234567',
        backedUpFiles: [{ relativePath: 'chapters/ch-03.md', trashFileName: '0_ch-03.md' }],
        backedUpSqliteRows: [{ table: 'chapter_summaries', rows: [{ chapter_id: 'ch-03' }] }],
        summaryZh: '回退第三章快照',
      },
    ];
    const listDeleteTrash = vi.fn(async () => ({ entries: trashEntries }));
    const restoreDeleteTrash = vi.fn(async () => ({
      ok: true,
      opId: 'op_trash_01',
      restoredFiles: ['chapters/ch-03.md'],
      restoredSqliteRows: 1,
    }));

    setupWorkspace(
      {
        novelChapters: [
          { id: 'ch-01', title: '第一章', sortOrder: 1 },
          { id: 'ch-03', title: '第三章', sortOrder: 3 },
        ],
      },
      { listDeleteTrash, restoreDeleteTrash },
    );

    const onClose = vi.fn();
    render(
      <>
        <SafeDeleteHost />
        <ProjectTreeContextMenu
          x={24}
          y={24}
          entryPath="/chapters/ch-03.md"
          items={[]}
          onClose={onClose}
        />
      </>,
    );

    // Latest chapter context menu exposes Safe Delete, Rollback Latest Chapter, and Trash Drawer
    expect(await screen.findByTestId('ctx-safe-delete-chapter')).toBeTruthy();
    expect(screen.getByTestId('ctx-rollback-latest-chapter')).toBeTruthy();
    const openTrashItem = screen.getByTestId('ctx-open-trash-drawer');

    await act(async () => {
      fireEvent.click(openTrashItem);
    });
    expect(onClose).toHaveBeenCalled();

    expect(await screen.findByTestId('trash-restore-drawer')).toBeTruthy();
    expect(await screen.findByTestId('trash-entry-op_trash_01')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('trash-restore-btn-op_trash_01'));
    });

    expect(restoreDeleteTrash).toHaveBeenCalledWith({
      projectPath: '/w7-project',
      opId: 'op_trash_01',
    });
  });

  it('SafeDeleteProposalCard 支持 propose_safe_delete / propose_chapter_rollback / propose_git_restore 确认与取消', async () => {
    const executeSafeDelete = vi.fn(async () => ({
      ok: true,
      opId: 'prop_exec_1',
      trashDir: '/w7-project/.closure/trash/prop_exec_1',
      report: sampleImpact,
      appliedCleanups: [],
    }));
    const gitRestoreVersion = vi.fn(async () => ({ state: 'restored' }));

    setupWorkspace(
      {
        novelChapters: [
          { id: 'ch-01', title: '第一章', sortOrder: 1 },
          { id: 'ch-02', title: '第二章', sortOrder: 2 },
        ],
      },
      { executeSafeDelete, gitRestoreVersion },
    );

    const delEnv = extractSafeDeleteProposal({
      toolName: 'propose_safe_delete',
      metadata: {
        proposalType: 'safe_delete_proposal',
        proposalId: 'p_del_1',
        ok: true,
        target: { kind: 'chapter', id: 'ch-01', label: '第一章' },
        chapterPolicy: 'preserve_gap_freeze',
        reason: '作者要求清空第一章重写',
        report: sampleImpact,
      },
    });
    expect(delEnv?.kind).toBe('safe_delete_proposal');

    const gitEnv = extractSafeDeleteProposal({
      toolName: 'propose_git_restore',
      metadata: {
        proposalType: 'git_restore_proposal',
        proposalId: 'p_git_1',
        ok: true,
        targetOid: '9876543210abcdef',
        shortOid: '9876543',
        targetMessage: '第二章定稿存档',
        currentBranch: 'main',
        dirtyFileCount: 2,
        affectedFiles: [{ filepath: 'chapters/ch-02.md', status: 'modified' }],
        affectedChapterIds: ['ch-02'],
        touchesProjectYaml: true,
        touchesAtlas: false,
        reason: '回退到第二章存档点',
      },
    });
    expect(gitEnv?.kind).toBe('git_restore_proposal');

    const view = render(
      <div>
        <SafeDeleteProposalCard proposal={delEnv!} />
        <SafeDeleteProposalCard proposal={gitEnv!} />
      </div>,
    );

    // Confirm safe_delete_proposal after switching intermediate chapter policy
    const policySelect = screen.getByTestId('proposal-intermediate-policy-select');
    fireEvent.change(policySelect, { target: { value: 'renumber_shift' } });

    const confirmButtons = screen.getAllByTestId('safe-delete-proposal-confirm-btn');
    await act(async () => {
      fireEvent.click(confirmButtons[0]!);
    });
    expect(executeSafeDelete).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w7-project',
        operationId: 'p_del_1',
        chapterPolicy: 'renumber_shift',
      }),
    );

    // Confirm git_restore_proposal
    const remainingConfirmBtn = screen.getByTestId('safe-delete-proposal-confirm-btn');
    await act(async () => {
      fireEvent.click(remainingConfirmBtn);
    });
    expect(gitRestoreVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w7-project',
        targetOid: '9876543210abcdef',
      }),
    );
    expect(view.queryAllByTestId('safe-delete-proposal-executed')).toHaveLength(2);
  });
});

describe('Wave 7 M10 — OverviewPage.tsx:727 phase_ref 修复与大纲页 story_units / 四重兑现 / 期待锚 / 反转规划', () => {
  it('OverviewPage 删除仅含 episode_outlines.phase_ref 关联集纲的分卷时，触发危险确认弹窗而非静默秒删', async () => {
    const requestConfirmSpy = vi
      .spyOn(useConfirmStore.getState(), 'requestConfirm')
      .mockResolvedValue(false);

    setupWorkspace({
      creativeFields: {
        outline: {
          phases: [{ id: 'phase-1', title: '第一卷 潜龙', estimated_chapters: 20 }],
        },
        episode_outlines: [makeEpisode('ep-1', 0, '初入青云', 'phase-1')],
      },
      novelChapters: [],
    });

    render(<OverviewPage />);
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    const deleteBtn = screen.getByRole('button', {
      name: translate('zh-CN', 'overviewSetup.volumeDeleteAria', { title: '第一卷 潜龙' }),
    });
    await act(async () => {
      fireEvent.click(deleteBtn);
    });

    expect(requestConfirmSpy).toHaveBeenCalledTimes(1);
    // Because confirm returned false, phase-1 remains intact!
    const phasesAfter = (useAppStore.getState().creativeFields.outline as any)?.phases ?? [];
    expect(phasesAfter).toHaveLength(1);
    expect(phasesAfter[0].id).toBe('phase-1');
  });

  it('骨架模式（skeleton）默认折叠空 story_units 不增加视觉噪音；展开后支持编辑小故事单元与集纲四重兑现 / 11 类期待锚 / 9 种反转', async () => {
    setupWorkspace({
      creativeFields: {
        creative_preferences: { outline_depth: 'skeleton' },
        outline: {
          phases: [{ id: 'phase-1', title: '第一卷 北境风雪', estimated_chapters: 30 }],
        },
        episode_outlines: [makeEpisode('ep-1', 0, '风雪夜归人', 'phase-1')],
      },
      outlineView: {
        selectedPhaseId: 'phase-1',
        detailOpen: true,
        draftsOpen: { characters: false, arc: false, pacing: false },
      },
      outlineViewHydratedPath: '/w7-project',
    });

    const view = render(<OutlineEditor />);

    // In skeleton mode with 0 units, StoryUnitsSection collapses into a single opt-in pill
    expect(screen.getByTestId('story-units-skeleton-collapsed')).toBeTruthy();

    fireEvent.click(screen.getByTestId('story-units-skeleton-toggle'));
    expect(screen.getByTestId('story-units-section')).toBeTruthy();

    // Add a 3-10 episode StoryUnit
    fireEvent.click(screen.getByTestId('add-story-unit-btn'));

    // Unmount or flush check on phase story_units
    const unitCards = document.querySelectorAll('[data-story-unit-id]');
    expect(unitCards.length).toBe(1);
    const createdUnitId = unitCards[0]!.getAttribute('data-story-unit-id')!;

    // Open 6-step loop editor
    fireEvent.click(screen.getByTestId(`toggle-six-steps-${createdUnitId}`));
    expect(screen.getByTestId(`unit-six-steps-${createdUnitId}`)).toBeTruthy();

    // Switch PhaseDetailPane to 'episodes' tab to test craft drawer while keeping .outline-ep-form button-free!
    act(() => {
      phaseDetailPaneStore.setTab('episodes');
    });

    // Click episode edit button to expand inline edit form
    const editBtn = document.querySelector('.outline-ep-edit') as HTMLButtonElement | null;
    expect(editBtn).toBeTruthy();
    fireEvent.click(editBtn!);

    const epForm = document.querySelector('.outline-ep-form');
    expect(epForm).toBeTruthy();
    // Invariant from outlinePanelUpgrade.test.tsx: .outline-ep-form MUST contain zero buttons!
    expect(epForm!.querySelector('button')).toBeNull();

    // Expand sibling craft planning drawer (must start collapsed by default — Wave 8 P0-10a Tier 0)
    const craftToggleBtn = screen.getByTestId('toggle-ep-craft-ep-1');
    expect(craftToggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('ep-unit-select-ep-1')).toBeNull();
    fireEvent.click(craftToggleBtn);
    expect(craftToggleBtn.getAttribute('aria-expanded')).toBe('true');

    // Bind episode to story unit, unit_phase, twist_type, payoff settlement & expectation anchor
    fireEvent.change(screen.getByTestId('ep-unit-select-ep-1'), {
      target: { value: createdUnitId },
    });
    fireEvent.change(screen.getByTestId('ep-unit-phase-select-ep-1'), {
      target: { value: 'climax' },
    });
    const targetTwistVal = TWIST_MECHANISM_VOCAB[0]!.value;
    fireEvent.change(screen.getByTestId('ep-twist-select-ep-1'), {
      target: { value: targetTwistVal },
    });

    const payoffGroup = screen.getByTestId('ep-payoff-chips-ep-1');
    const allPayoffButtons = payoffGroup.querySelectorAll('button[data-payoff-tag]');
    expect(allPayoffButtons.length).toBe(4);
    const targetPayoffVal = PAYOFF_SETTLEMENT_VOCAB[0]!.value;
    fireEvent.click(allPayoffButtons[0]!);

    const anchorGroup = screen.getByTestId('ep-anchor-chips-ep-1');
    const allAnchorButtons = anchorGroup.querySelectorAll('button[data-anchor-tag]');
    expect(allAnchorButtons.length).toBe(11);
    fireEvent.click(anchorGroup.querySelector('button[data-anchor-tag="人前显圣钩"]')!);

    const updatedEps = useAppStore.getState().creativeFields.episode_outlines as any[];
    expect(updatedEps[0].unit_ref).toBe(createdUnitId);
    expect(updatedEps[0].unit_phase).toBe('climax');
    expect(updatedEps[0].conflict_chain?.twist_type).toBe(targetTwistVal);
    expect(updatedEps[0].payoffs).toContain(targetPayoffVal);
    // Wave 8 P0-10a: expectation anchors persist to dedicated expectation_anchor_refs, never polluting foreshadowing
    expect(updatedEps[0].expectation_anchor_refs).toContain('人前显圣钩');
    expect(updatedEps[0].foreshadowing).not.toContain('人前显圣钩');

    // Unmount flushes pending outline debounce so phases[0].story_units is persisted to store
    view.unmount();
    const persistedOutline = useAppStore.getState().creativeFields.outline as any;
    expect(persistedOutline.phases[0].story_units).toHaveLength(1);
    expect(persistedOutline.phases[0].story_units[0].id).toBe(createdUnitId);
  });

  it('Wave 8 P0-10a：非骨架模式下即使单章已填满单元/转折/爽点标签，打开编辑时工艺卡仍默认折叠（Tier 0），可主动点开且关闭重开后恢复折叠', () => {
    setupWorkspace({
      creativeFields: {
        creative_preferences: { outline_depth: 'chapter' },
        outline: {
          phases: [
            {
              id: 'phase-1',
              title: '第一卷 青牛镇',
              estimated_chapters: 30,
              story_units: [
                { id: 'u-1', phase_ref: 'phase-1', title: '黑山采药', estimated_episodes: 6 },
              ],
            },
          ],
        },
        episode_outlines: [
          makeEpisode('ep-rich', 0, '雨夜破局', 'phase-1', {
            unit_ref: 'u-1',
            unit_phase: 'climax',
            conflict_chain: { twist_type: TWIST_MECHANISM_VOCAB[0]!.value },
            payoffs: [PAYOFF_SETTLEMENT_VOCAB[0]!.value],
          }),
        ],
      },
      outlineView: {
        selectedPhaseId: 'phase-1',
        detailOpen: true,
        draftsOpen: { characters: false, arc: false, pacing: false },
      },
      outlineViewHydratedPath: '/w7-project',
    });

    render(<OutlineEditor />);
    act(() => {
      phaseDetailPaneStore.setTab('episodes');
    });

    // Tier 0: row is collapsed, no inline form or craft panel mounted initially
    expect(document.querySelector('.outline-ep-form')).toBeNull();
    expect(screen.queryByTestId('episode-craft-panel-ep-rich')).toBeNull();

    // Open episode edit -> core 5-field form opens, sibling craft drawer stays collapsed by default
    const editBtn = document.querySelector('.outline-ep-edit') as HTMLButtonElement;
    fireEvent.click(editBtn);
    expect(document.querySelector('.outline-ep-form')).toBeTruthy();
    const craftPanel = screen.getByTestId('episode-craft-panel-ep-rich');
    expect(craftPanel.getAttribute('data-craft-expanded')).toBe('false');
    const toggleBtn = screen.getByTestId('toggle-ep-craft-ep-rich');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('ep-unit-select-ep-rich')).toBeNull();

    // Author explicitly expands craft drawer -> controls appear
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(craftPanel.getAttribute('data-craft-expanded')).toBe('true');
    expect(screen.getByTestId('ep-unit-select-ep-rich')).toBeTruthy();

    // Close & re-open episode edit -> craft drawer returns to collapsed Tier 0 default
    fireEvent.click(editBtn);
    expect(document.querySelector('.outline-ep-form')).toBeNull();
    fireEvent.click(editBtn);
    expect(screen.getByTestId('toggle-ep-craft-ep-rich').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(screen.queryByTestId('ep-unit-select-ep-rich')).toBeNull();
  });

  it('Wave 8 P0-10a：11 类期待锚与 promise_registry 挂载独立落盘至 expectation_anchor_refs，兼容读取并自然清理历史 foreshadowing 枚举污染且保真自由文本伏笔', () => {
    setupWorkspace({
      creativeFields: {
        outline: {
          phases: [{ id: 'phase-1', title: '第一卷 迷雾初起', estimated_chapters: 24 }],
        },
        promise_registry: {
          version: 1,
          updatedBy: 'user',
          promises: [
            {
              id: 'pr-jade',
              title: '血参玉简之谜',
              summary: '玉简中隐藏太虚宗古修传承坐标',
              status: 'open',
              category: 'setup_payoff',
              cadenceChapters: 5,
            },
            {
              id: 'pr-closed',
              title: '已兑现旧约',
              summary: '已收束的承诺不应在活跃挂接区出现',
              status: 'fulfilled',
            },
          ],
          beats: [],
          arrangements: [],
          occurrences: [],
        },
        episode_outlines: [
          // Case 1: clean episode with free-text foreshadowing only
          makeEpisode('ep-clean', 0, '初入黑市', 'phase-1', {
            foreshadowing: ['赵虎怀中搜出黑风寨密信'],
          }),
          // Case 2: legacy episode with mixed free-text foreshadowing + old polluted anchor enum
          makeEpisode('ep-legacy', 1, '宗门大比', 'phase-1', {
            foreshadowing: ['玉佩渗出淡金雾气', '人前显圣钩'],
          }),
        ],
      },
      outlineView: {
        selectedPhaseId: 'phase-1',
        detailOpen: true,
        draftsOpen: { characters: false, arc: false, pacing: false },
      },
      outlineViewHydratedPath: '/w7-project',
    });

    render(<OutlineEditor />);
    act(() => {
      phaseDetailPaneStore.setTab('episodes');
    });

    // Legacy episode displays anchor count = 1 (reads legacy '人前显圣钩' without counting free text)
    expect(screen.getByTestId('ep-anchor-badge-ep-legacy').textContent).toContain('1');
    expect(screen.queryByTestId('ep-anchor-badge-ep-clean')).toBeNull();

    // Edit clean episode: toggle 1 canonical anchor + 1 open promise -> writes ONLY to expectation_anchor_refs
    const editButtons = document.querySelectorAll<HTMLButtonElement>('.outline-ep-edit');
    fireEvent.click(editButtons[0]!);
    fireEvent.click(screen.getByTestId('toggle-ep-craft-ep-clean'));

    const cleanAnchors = screen.getByTestId('ep-anchor-chips-ep-clean');
    fireEvent.click(cleanAnchors.querySelector('button[data-anchor-tag="被迫压力钩"]')!);

    const promiseLinks = screen.getByTestId('ep-promise-links-ep-clean');
    expect(promiseLinks.querySelector('button[data-promise-ref="pr-jade"]')).toBeTruthy();
    expect(promiseLinks.querySelector('button[data-promise-ref="pr-closed"]')).toBeNull();
    fireEvent.click(promiseLinks.querySelector('button[data-promise-ref="pr-jade"]')!);

    let eps = useAppStore.getState().creativeFields.episode_outlines as any[];
    expect(eps[0].expectation_anchor_refs).toEqual(['被迫压力钩', 'promise:pr-jade']);
    // Free-text foreshadowing stays 100% untouched!
    expect(eps[0].foreshadowing).toEqual(['赵虎怀中搜出黑风寨密信']);

    // Edit legacy episode: legacy '人前显圣钩' renders pressed; toggling another anchor migrates cleanly without losing free text
    fireEvent.click(editButtons[1]!);
    fireEvent.click(screen.getByTestId('toggle-ep-craft-ep-legacy'));

    const legacyAnchors = screen.getByTestId('ep-anchor-chips-ep-legacy');
    const legacyActiveBtn = legacyAnchors.querySelector('button[data-anchor-tag="人前显圣钩"]')!;
    expect(legacyActiveBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(legacyAnchors.querySelector('button[data-anchor-tag="未知悬疑钩"]')!);

    eps = useAppStore.getState().creativeFields.episode_outlines as any[];
    expect(eps[1].expectation_anchor_refs).toEqual(['人前显圣钩', '未知悬疑钩']);
    expect(eps[1].foreshadowing).toEqual(['玉佩渗出淡金雾气']);
  });
});

describe('Wave 7 Phase 1 QA Fixes — P1-11 / P1-12 / P2-1 回归锁', () => {
  it('P1-11：末章回退命中硬冲突时渲染强制勾选框与禁用原因提示，勾选后解除死锁并执行回退；CSS 保留双类提权', async () => {
    expect(safeDeleteCssRaw).toContain('.safe-delete-content.safe-delete-content');
    expect(safeDeleteCssRaw).toContain('.safe-delete-actions.safe-delete-actions');

    const conflictImpact: DeleteImpactReport = {
      target: { kind: 'chapter', id: 'ch-002', label: '第二章 霜剑临门' },
      basisRevision: 'rev-2',
      exists: true,
      autoCleanableRefs: [],
      reassignableRefs: [],
      hardNarrativeConflicts: [
        {
          scope: 'promise_registry',
          path: 'promise_registry.beats[0]',
          summary: '末章包含已兑现伏笔锚点',
        },
      ],
      summaryZh: '发现 1 项硬叙事冲突',
    };
    const rollbackLatestChapter = vi.fn(
      async (req: any): Promise<ExecuteChapterRollbackResult> => ({
        ok: true,
        rolledBack: !req.dryRun,
        dryRun: Boolean(req.dryRun),
        opId: req.dryRun ? 'rb_dry_002' : 'rb_live_002',
        chapterId: 'ch-002',
        episodeIds: [],
        policy: req.policy ?? 'rollback_latest_keep_episode',
        removedRefs: ['chapters/ch-002.md'],
        updatedRefs: [],
        sqliteSummary: {
          removedChunkAndSummaryEntries: 0,
          removedChapterSummaries: 0,
          removedWorldPatches: 0,
          removedWorldSlices: 0,
          removedWorldGenerations: 0,
          rolledBackCustomDeltas: 0,
          removedMentions: 0,
          removedFeedbackRows: 0,
        },
      }),
    );
    const previewDeleteImpact = vi.fn(async () => conflictImpact);

    setupWorkspace(
      { novelChapters: [{ id: 'ch-002', title: '第二章 霜剑临门', sortOrder: 2 }] },
      { rollbackLatestChapter, previewDeleteImpact },
    );

    render(<SafeDeleteHost />);

    await act(async () => {
      useSafeDeleteStore.getState().openChapterRollback({
        projectPath: '/w7-project',
        chapterId: 'ch-002',
      });
    });

    const confirmBtn = (await screen.findByTestId('safe-delete-confirm-btn')) as HTMLButtonElement;
    // Before checking forceHardConflicts, confirm button is disabled with clear inline reason
    expect(confirmBtn.disabled).toBe(true);
    expect(screen.getByTestId('safe-delete-disabled-hint')).toBeTruthy();

    const checkboxWrap = screen.getByTestId('safe-delete-force-conflicts-checkbox');
    const checkboxInput = checkboxWrap.querySelector('input[type="checkbox"]') ?? checkboxWrap;
    fireEvent.click(checkboxInput);

    // Deadlock resolved: button enables and executes rollback cleanly
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));
    expect(screen.queryByTestId('safe-delete-disabled-hint')).toBeNull();

    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    expect(rollbackLatestChapter).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w7-project',
        chapterId: 'ch-002',
        dryRun: false,
      }),
    );
  });

  it('P1-12：StoryUnitsSection 双行头部 + 集数单位 + 保留自定义 plot_mode/line_role + 渲染 functional_cast + detail-pane 1440px 停靠分栏', () => {
    expect(detailPaneCssRaw).toContain('@container closure-detail-host (max-width: 899.98px)');
    expect(detailPaneCssRaw).toContain(
      '@container closure-detail-host (min-width: 720px) and (max-width: 899.98px)',
    );

    setupWorkspace({
      creativeFields: {
        asset_cards: [{ id: 'char-1', type: 'character', name: '沈清河', tags: [] }],
        outline: {
          phases: [
            {
              id: 'phase-1',
              title: '第一卷 外山微尘',
              estimated_chapters: 36,
              plot_mode: '求生破局 + 职场权谋',
              story_units: [
                {
                  id: 'u-custom-1',
                  phase_ref: 'phase-1',
                  title: '小故事单元一：矿井暗账死局反杀',
                  estimated_episodes: 6,
                  plot_mode: '求生破局 + 职场权谋',
                  line_role: '主线推进',
                  functional_cast: [
                    { characterId: 'char-1', functionalRole: '破局主角', purpose: '查清暗账' },
                    '赵无涯·反派矿监',
                  ],
                },
              ],
            },
          ],
        },
        episode_outlines: [],
      },
      outlineView: {
        selectedPhaseId: 'phase-1',
        detailOpen: true,
        draftsOpen: { characters: false, arc: false, pacing: false },
      },
      outlineViewHydratedPath: '/w7-project',
    });

    render(<OutlineEditor />);

    // Two-row StoryUnit header & episode unit suffix ("集")
    expect(document.querySelector('.outline-story-unit-card__title-row')).toBeTruthy();
    expect(document.querySelector('.outline-story-unit-card__controls-row')).toBeTruthy();
    expect(document.querySelector('.outline-story-unit-eps-unit')?.textContent).toBe('集');

    // Custom plot_mode & line_role values preserved instead of silently masked as unset
    const phasePlotSelect = screen.getByTestId('phase-plot-mode-select') as HTMLSelectElement;
    expect(phasePlotSelect.value).toBe('求生破局 + 职场权谋');
    const unitPlotSelect = screen.getByTestId('unit-plot-mode-u-custom-1') as HTMLSelectElement;
    expect(unitPlotSelect.value).toBe('求生破局 + 职场权谋');
    const unitLineSelect = screen.getByTestId('unit-line-role-u-custom-1') as HTMLSelectElement;
    expect(unitLineSelect.value).toBe('主线推进');

    // Functional cast renders both resolved character card + role and string cast member
    const castBlock = screen.getByTestId('unit-functional-cast-u-custom-1');
    expect(castBlock.textContent).toContain('沈清河');
    expect(castBlock.textContent).toContain('破局主角');
    expect(castBlock.textContent).toContain('赵无涯·反派矿监');
  });

  it('P2-1：TrashRestoreDrawer 优先展示可读实体名并将 opId 与 SQLite 细节下沉至技术折叠区', async () => {
    const trashEntries: TrashManifest[] = [
      {
        opId: 'del_1795106109495_331a82c1',
        createdAt: '2026-11-20T00:35:09.000Z',
        projectPath: '/w7-project',
        operationKind: 'safe_delete',
        target: { kind: 'setting_card', id: 'prop-trash-1', label: '黑曜残玉' },
        preDeleteGitCommitOid: '3c11410abcdef',
        backedUpFiles: [{ relativePath: 'project.yaml', trashFileName: '0_project.yaml' }],
        backedUpSqliteRows: [],
        summaryZh: '已安全移除设定卡并完成关联引用清理。',
      },
    ];
    const listDeleteTrash = vi.fn(async () => ({ entries: trashEntries }));

    setupWorkspace({}, { listDeleteTrash });
    render(<SafeDeleteHost />);

    await act(async () => {
      useSafeDeleteStore.getState().openTrashDrawer({ projectPath: '/w7-project' });
    });

    const titleEl = await screen.findByTestId('trash-entry-title-del_1795106109495_331a82c1');
    expect(titleEl.textContent).toBe('黑曜残玉');

    // Technical IDs and SQLite details live inside the collapsible technical details block
    const techDetails = screen.getByTestId('trash-tech-details-del_1795106109495_331a82c1');
    const techToggle = techDetails.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(techToggle).not.toBeNull();
    expect(techToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(techToggle);
    expect(techDetails.textContent).toContain('del_1795106109495_331a82c1');
    expect(techDetails.textContent).toContain('prop-trash-1');
    expect(techDetails.textContent).toContain('3c11410');
  });

  it('P1-NEW-1：中文锁定阻断文案（已锁定，需先解锁或显式确认解锁后再操作）渲染临时解锁复选框并透传 confirmUnlockLocked: true', async () => {
    expect(safeDeleteCssRaw).toContain('.safe-delete-content > .fui-MessageBar');

    const previewDeleteImpact = vi.fn(
      async (req: any): Promise<DeleteImpactReport> => ({
        target: { kind: 'setting_card', id: 'char-s-1', label: '沈清河' },
        basisRevision: 'rev-locked',
        exists: true,
        autoCleanableRefs: [],
        reassignableRefs: [],
        hardNarrativeConflicts: [
          {
            scope: 'asset_cards',
            path: 'asset_cards.char-s-1',
            summary: '设定卡 "沈清河" 处于锁定保护态',
            entityId: 'char-s-1',
          },
        ],
        ...(req.confirmUnlockLocked
          ? {}
          : { blockedReason: '设定卡 "沈清河" 已锁定，需先解锁或显式确认解锁后再操作。' }),
        summaryZh: '发现 1 项硬叙事/锁定冲突',
      }),
    );

    const executeSafeDelete = vi.fn(
      async (): Promise<ExecuteSafeDeleteResult> => ({
        ok: true,
        applied: true,
        dryRun: false,
        opId: 'del_locked_01',
        report: {
          target: { kind: 'setting_card', id: 'char-s-1', label: '沈清河' },
          basisRevision: 'rev-locked',
          exists: true,
          autoCleanableRefs: [],
          reassignableRefs: [],
          hardNarrativeConflicts: [],
          summaryZh: '已安全移除',
        },
        removedRefs: ['asset_cards.char-s-1'],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
      }),
    );

    setupWorkspace({}, { previewDeleteImpact, executeSafeDelete });
    render(<SafeDeleteHost />);

    await act(async () => {
      useSafeDeleteStore.getState().openSafeDelete({
        projectPath: '/w7-project',
        target: { kind: 'setting_card', id: 'char-s-1', label: '沈清河' },
      });
    });

    const unlockWrap = await screen.findByTestId('safe-delete-unlock-checkbox');
    const conflictWrap = screen.getByTestId('safe-delete-force-conflicts-checkbox');
    const confirmBtn = screen.getByTestId('safe-delete-confirm-btn') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(screen.getByTestId('safe-delete-disabled-hint')).toBeTruthy();

    // Check temporary unlock -> re-previews with confirmUnlockLocked: true and keeps checkbox visible
    const unlockInput = unlockWrap.querySelector('input[type="checkbox"]') ?? unlockWrap;
    await act(async () => {
      fireEvent.click(unlockInput);
    });
    await waitFor(() => {
      expect(previewDeleteImpact).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/w7-project',
          confirmUnlockLocked: true,
        }),
      );
    });
    expect(screen.getByTestId('safe-delete-unlock-checkbox')).toBeTruthy();

    // Check hard conflict acknowledgement -> confirm button unlocks and passes confirmUnlockLocked: true
    const conflictInput = conflictWrap.querySelector('input[type="checkbox"]') ?? conflictWrap;
    fireEvent.click(conflictInput);
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));

    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    expect(executeSafeDelete).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w7-project',
        target: { kind: 'setting_card', id: 'char-s-1', label: '沈清河' },
        confirmUnlockLocked: true,
        forceHardConflicts: true,
        dryRun: false,
      }),
    );
  });

  it('Minor 1：SafeDeleteModal 在安全删除与末章回退 IPC reject 时捕获错误并展示可读错误横幅与 toast，且按钮恢复可重试', async () => {
    const cleanImpact: DeleteImpactReport = {
      target: { kind: 'setting_card', id: 'card-err-1', label: '玄铁令牌' },
      basisRevision: 'rev-err',
      exists: true,
      autoCleanableRefs: [],
      reassignableRefs: [],
      hardNarrativeConflicts: [],
      summaryZh: '未检测到冲突',
    };
    const previewDeleteImpact = vi.fn(async () => cleanImpact);
    const executeSafeDelete = vi.fn(async () => {
      throw new Error('EPERM: sqlite database is locked');
    });

    setupWorkspace({}, { previewDeleteImpact, executeSafeDelete });
    render(<SafeDeleteHost />);

    await act(async () => {
      useSafeDeleteStore.getState().openSafeDelete({
        projectPath: '/w7-project',
        target: { kind: 'setting_card', id: 'card-err-1', label: '玄铁令牌' },
      });
    });

    const confirmBtn = (await screen.findByTestId('safe-delete-confirm-btn')) as HTMLButtonElement;
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));

    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    const errBanner = await screen.findByTestId('safe-delete-error-banner');
    expect(errBanner.getAttribute('role')).toBe('alert');
    expect(errBanner.textContent).toContain('EPERM: sqlite database is locked');
    expect(screen.getByTestId('safe-delete-modal')).toBeTruthy();
    expect(confirmBtn.disabled).toBe(false);
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (toast) =>
            toast.level === 'error' && toast.message.includes('EPERM: sqlite database is locked'),
        ),
    ).toBe(true);

    // Also verify chapter_rollback IPC reject path
    useToastStore.setState({ toasts: [] });
    const rollbackLatestChapter = vi.fn(async (req: any): Promise<ExecuteChapterRollbackResult> => {
      if (req.dryRun) {
        return {
          ok: true,
          rolledBack: false,
          dryRun: true,
          opId: 'rb_dry_err',
          chapterId: 'ch-05',
          episodeIds: [],
          policy: req.policy ?? 'rollback_latest_keep_episode',
          removedRefs: ['chapters/ch-05.md'],
          updatedRefs: [],
          sqliteSummary: {
            removedChunkAndSummaryEntries: 0,
            removedChapterSummaries: 0,
            removedWorldPatches: 0,
            removedWorldSlices: 0,
            removedWorldGenerations: 0,
            rolledBackCustomDeltas: 0,
            removedMentions: 0,
            removedFeedbackRows: 0,
          },
        };
      }
      throw new Error('IPC channel closed during rollback');
    });

    (window as any).closureDesktop.fs.rollbackLatestChapter = rollbackLatestChapter;

    await act(async () => {
      useSafeDeleteStore.getState().openChapterRollback({
        projectPath: '/w7-project',
        chapterId: 'ch-05',
      });
    });

    const rbConfirmBtn = (await screen.findByTestId(
      'safe-delete-confirm-btn',
    )) as HTMLButtonElement;
    await waitFor(() => expect(rbConfirmBtn.disabled).toBe(false));

    await act(async () => {
      fireEvent.click(rbConfirmBtn);
    });

    const rbErrBanner = await screen.findByTestId('safe-delete-error-banner');
    expect(rbErrBanner.textContent).toContain('IPC channel closed during rollback');
    expect(rbConfirmBtn.disabled).toBe(false);
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (toast) =>
            toast.level === 'error' && toast.message.includes('IPC channel closed during rollback'),
        ),
    ).toBe(true);
  });

  it('Minor 1：TrashRestoreDrawer 在 restoreDeleteTrash IPC reject 时捕获错误、展示错误横幅与 toast，且按钮恢复可重试', async () => {
    const trashEntries: TrashManifest[] = [
      {
        opId: 'op_trash_reject_01',
        createdAt: '2026-11-20T01:00:00.000Z',
        projectPath: '/w7-project',
        operationKind: 'safe_delete',
        target: { kind: 'chapter', id: 'ch-04', label: '第四章 霜雪' },
        backedUpFiles: [{ relativePath: 'chapters/ch-04.md', trashFileName: '0_ch-04.md' }],
        backedUpSqliteRows: [],
        summaryZh: '第四章删除快照',
      },
    ];
    const listDeleteTrash = vi.fn(async () => ({ entries: trashEntries }));
    const restoreDeleteTrash = vi.fn(async () => {
      throw new Error('EIO: snapshot archive unreadable');
    });

    setupWorkspace({}, { listDeleteTrash, restoreDeleteTrash });
    render(<SafeDeleteHost />);

    await act(async () => {
      useSafeDeleteStore.getState().openTrashDrawer({ projectPath: '/w7-project' });
    });

    const restoreBtn = (await screen.findByTestId(
      'trash-restore-btn-op_trash_reject_01',
    )) as HTMLButtonElement;
    expect(restoreBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    const errBanner = await screen.findByTestId('trash-restore-error-banner');
    expect(errBanner.getAttribute('role')).toBe('alert');
    expect(errBanner.textContent).toContain('EIO: snapshot archive unreadable');
    expect(screen.getByTestId('trash-restore-drawer')).toBeTruthy();
    expect(restoreBtn.disabled).toBe(false);
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (toast) =>
            toast.level === 'error' && toast.message.includes('EIO: snapshot archive unreadable'),
        ),
    ).toBe(true);
  });

  it('Minor 2 & Minor 4：Wave 7 样式守卫（>=12px 字号地板 + 双类 Dialog 提权）与 timeline switchBranchConfirmMsg 双语占位符一致', () => {
    expect(safeDeleteCssRaw).toContain('.safe-delete-dialog.safe-delete-dialog');
    expect(safeDeleteCssRaw).toContain('.safe-delete-trash-dialog.safe-delete-trash-dialog');
    expect(outlineMirrorPrecheckCssRaw).toContain('.outline-valve-dialog.outline-valve-dialog');

    for (const [name, css] of [
      ['safeDelete.css', safeDeleteCssRaw],
      ['outlineMirrorPrecheck.css', outlineMirrorPrecheckCssRaw],
      ['timeline-w7.css', timelineW7CssRaw],
    ] as const) {
      const sub12Matches = [...css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)].filter(
        (m) => Number(m[1]) < 12,
      );
      expect(sub12Matches, `${name} must not contain font-size < 12px`).toEqual([]);
    }

    const zhSwitch = translate('zh-CN', 'timeline.switchBranchConfirmMsg', {
      from: 'main',
      to: 'if/alt',
    });
    const enSwitch = translate('en-US', 'timeline.switchBranchConfirmMsg', {
      from: 'main',
      to: 'if/alt',
    });
    expect(zhSwitch).toContain('main');
    expect(zhSwitch).toContain('if/alt');
    expect(enSwitch).toContain('main');
    expect(enSwitch).toContain('if/alt');
    expect(enSwitch.match(/main/g)).toHaveLength(1);
  });
});
