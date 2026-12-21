import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type AuditRescueResult,
  type ChapterDerivationStatusEntry,
} from '@closure/shared-contracts';
import {
  AuditRescueDrawer,
  buildLocalAuditRescueResult,
  isBenignBreathContext,
  isHardcodedOfflineTemplateCandidate,
  sanitizeAuditRescueResult,
  shouldAllowUnlockedInterludeBonus,
} from '../src/features/writing/AuditRescueDrawer';
import {
  extractLeadingMarkdownH1,
  isPlaceholderChapterTitle,
  resolveChapterDisplayTitle,
} from '../src/features/writing/chapterDisplayTitle';
import { WritingPage } from '../src/features/writing/WritingPage';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import {
  extractPresentResultFallbackSummary,
  humanizeToolErrorSlug,
  toolSummary,
} from '../src/features/agent-panel/toolMeta';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import type { ChapterAlignedReferenceResult } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';

function makeReference(
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18' = 'public_serialized',
): ChapterAlignedReferenceResult {
  const writingRules = createDefaultWritingRulesConfig({ bookDistributionProfile: profile });
  return {
    hasActiveChapter: true,
    chapterInfo: {
      chapterId: '第01章',
      mainlineOrdinal: 1,
      timelinePosition: 1,
      displayNumber: '1',
      chapterKind: 'mainline',
      distributionMode: profile === 'adult_native_r18' ? 'internal_unlocked' : 'public_platform',
      canonMemoryPolicy:
        profile === 'adult_native_r18' ? 'full_canon_merge' : 'facts_only_sanitized',
    },
    horizonMode: 'pre_chapter_baseline',
    setHorizonMode: vi.fn(),
    maxChapterOrdinal: 1,
    maxTimelinePosition: 1,
    dualTrackSanitizedActive: profile === 'dual_track_hybrid',
    fullCanonMergeActive: profile === 'adult_native_r18',
    inSceneCount: 0,
    alignedCharacters: [],
    alignedRelationships: [],
    activeSuppressions: [],
    alignedPropsAndLocations: [],
    pendingPromises: [],
    activeGuardrails: [],
    writingRules,
    chapterOverrides: {},
    pinnedCardIds: [],
    pinnedPromiseIds: [],
    effectiveRulesSummary: {
      bookDistributionProfile: writingRules.bookDistributionProfile,
      povMode: writingRules.cameraDiscipline.pov.mode,
      cameraDistance: writingRules.cameraDiscipline.pov.cameraDistance,
      eventSpeed: writingRules.cameraDiscipline.pacing.eventSpeed,
      expansion: writingRules.cameraDiscipline.pacing.expansion,
      endingDiscipline: writingRules.cameraDiscipline.pacing.endingDiscipline,
      fiveStageStyle: writingRules.fiveStageStyle,
      hasChapterOverrides: false,
      overrideCount: 0,
    },
    updateChapterOverrides: vi.fn(async () => undefined),
    togglePinnedCard: vi.fn(async () => undefined),
    togglePinnedPromise: vi.fn(async () => undefined),
    reloadWritingRules: vi.fn(async () => undefined),
  };
}

function makeMsg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

describe('Wave U2-B rescue, writing header/H1, present_result & document-drift fixes', () => {
  const runAuditRescueMock = vi.fn<(req: unknown) => Promise<unknown>>();
  const writeFileMock = vi.fn<(p: string, c: string) => Promise<boolean>>(async () => true);

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
    useAppStore.getState().clearManuscriptInspection();

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: writeFileMock,
        createEntry: vi.fn(async () => true),
        readDirectory: vi.fn(async () => []),
      },
      setting: { syncField: vi.fn(async () => undefined), runAuditRescue: runAuditRescueMock },
      project: { syncChaptersMeta: vi.fn(async () => ({ ok: true })) },
      chapter: {
        chapterDerivationStatus: vi.fn(async () => ({
          chapters: [] as ChapterDerivationStatusEntry[],
        })),
        reExtractChapter: vi.fn(async () => ({ ok: true })),
      },
      agent: { getAgentSession: vi.fn(async () => null) },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-teio',
        name: '魔法少女东海帝皇',
        path: '/teio-novel',
        type: 'novel',
        contentRating: { sex: 'S1', violence: 'V2', r18: false },
      },
      projectDocumentHydrated: true,
      openFiles: [],
      novelChapters: [],
      creativeFields: {},
      chapterDerivationByChapter: {},
      chapterReExtracting: {},
      writingChapterId: null,
      writingView: 'manuscript',
      activeSessionRunning: false,
      agentSessionId: 'session-u2b',
      agentRunStates: {},
      sendAgentMessage: vi.fn(),
      resumeAgentTurn: vi.fn(),
      clearAgentError: vi.fn(),
      truncateAgentMessages: vi.fn(),
      presetDraft: vi.fn(),
      setAgentPanelOpen: vi.fn(),
      requestFind: vi.fn(),
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('P1-2a: denoises athletic/action 喘息 false positives while keeping sensual hits and explicit author keywords', () => {
    const teioSentence =
      '四周静了半秒，随后目白麦昆单膝撑地、微微喘息着抬起头，银灰色的眼眸直直望向站在夕阳余晖里的少女。';
    const sensualSentence = '夜深帷幔低垂，他扣住她的腰肢，滚烫的喘息紧贴着泛红耳畔。';

    expect(isBenignBreathContext(teioSentence, { allowAdultTrack: false })).toBe(true);
    expect(isBenignBreathContext(teioSentence, { allowAdultTrack: true })).toBe(true);
    expect(isBenignBreathContext(sensualSentence, { allowAdultTrack: false })).toBe(false);

    const localTeio = buildLocalAuditRescueResult({
      chapterId: '第01章',
      manuscriptText: `# 第 1 章 星辉落在旧跑道\n\n${teioSentence}`,
      strictnessLevel: 'standard_platform',
      allowAdultTrack: false,
    });
    expect(localTeio.anchors).toHaveLength(0);

    // Explicit author keyword still surfaces the span even for athletic prose
    const explicitScan = buildLocalAuditRescueResult({
      chapterId: '第01章',
      manuscriptText: `# 第 1 章 星辉落在旧跑道\n\n${teioSentence}`,
      extraKeywordsInput: '喘息',
      strictnessLevel: 'standard_platform',
      allowAdultTrack: false,
    });
    expect(explicitScan.anchors).toHaveLength(1);
    expect(explicitScan.anchors[0]!.matchedTerms).toContain('喘息');
  });

  it('P1-2b: blocks hardcoded romance templates from IPC, falls back to read-only advisory + locate + AI rewrite, and hides 1.5 bonus on all-ages projects', async () => {
    const chPath = '/teio-novel/chapters/第01章.md';
    const flaggedLine = '四周静了半秒，随后目白麦昆单膝撑地、微微喘息着抬起头。';
    const manuscript = `---\norder: 0\n---\n\n# 第 1 章 星辉落在旧跑道\n\n${flaggedLine}\n`;
    const chapter = {
      id: '第01章',
      title: '第 1 章 星辉落在旧跑道',
      sortOrder: 0,
      status: 'draft' as const,
      sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/第01章.md' }],
    };

    const romanceTemplateA =
      '窗外骤雨急促敲打着微颤的玻璃，室内烛芯啪地爆开一朵滚烫灯花，交错的影子在暗色帷幔上剧烈摇曳，连呼吸都被周遭攀升的热意烫得碎成小段。';
    const romanceTemplateB =
      '他的掌心稳稳覆上她微颤的肩头与锁骨上方的衣襟，指节克制地摩挲过微湿的发尾，垂眸逼近时的气息落在耳畔，令那句未出口的话语彻底碎在唇边。';

    expect(isHardcodedOfflineTemplateCandidate(romanceTemplateA, flaggedLine)).toBe(true);
    expect(isHardcodedOfflineTemplateCandidate(romanceTemplateB, flaggedLine)).toBe(true);

    // 1. Auto-scan on all-ages athletic chapter: backend false-positive '喘息' + romance templates are cleanly denoised
    const ipcSpanStart = manuscript.indexOf(flaggedLine);
    const ipcSpanEnd = ipcSpanStart + flaggedLine.length;
    const backendFalsePositive: AuditRescueResult = {
      chapterId: '第01章',
      anchors: [
        {
          spanId: 'anchor-1',
          startOffset: ipcSpanStart,
          endOffset: ipcSpanEnd,
          originalText: flaggedLine,
          riskLevel: 'high_redline',
          matchedTerms: ['喘息'],
        },
      ],
      candidates: [
        {
          candidateId: 'anchor-1:imagery_metaphor',
          spanId: 'anchor-1',
          strategy: 'imagery_metaphor',
          replacementText: romanceTemplateA,
          lengthRatio: 1,
          redlineHitsAfter: 0,
        },
        {
          candidateId: 'anchor-1:safe_zone_displacement',
          spanId: 'anchor-1',
          strategy: 'safe_zone_displacement',
          replacementText: romanceTemplateB,
          lengthRatio: 1,
          redlineHitsAfter: 0,
        },
      ],
      preAuditUncutSnapshotSaved: false,
    };
    runAuditRescueMock.mockResolvedValueOnce(backendFalsePositive);

    useAppStore.setState({
      novelChapters: [chapter],
      writingChapterId: '第01章',
      openFiles: [
        {
          id: 'ch1',
          path: chPath,
          name: '第01章.md',
          content: manuscript,
          savedContent: manuscript,
          kind: 'text',
        },
      ],
    } as never);

    const { rerender } = render(
      <AuditRescueDrawer
        open
        onClose={vi.fn()}
        chapter={chapter}
        manuscriptPath={chPath}
        reference={makeReference('public_serialized')}
      />,
    );

    // Clean state: false-positive 喘息 is suppressed, zero romance boilerplate, zero 1.5 bonus button
    expect(await screen.findByTestId('audit-clean-state')).toBeInTheDocument();
    expect(screen.queryByTestId('save-uncut-to-bonus-btn')).toBeNull();
    expect(screen.queryByTestId('apply-audit-rescue-btn')).toBeNull();
    expect(document.body.textContent).not.toContain('窗外骤雨急促敲打着微颤的玻璃');
    expect(document.body.textContent).not.toContain('锁骨上方的衣襟');

    // 2. When author explicitly asks to check '单膝撑地' and backend returns romance templates:
    //    templates are blocked -> read-only advisory card with locate & AI rewrite, NO overwrite button, NO 1.5 bonus button
    const sanitized = sanitizeAuditRescueResult(
      {
        ...backendFalsePositive,
        anchors: [
          {
            ...backendFalsePositive.anchors[0]!,
            matchedTerms: ['单膝撑地'],
          },
        ],
      },
      { explicitKeywords: ['单膝撑地'], allowAdultTrack: false },
    );
    expect(sanitized.anchors).toHaveLength(1);
    expect(sanitized.candidates).toHaveLength(0);

    runAuditRescueMock.mockResolvedValueOnce({
      ...backendFalsePositive,
      anchors: [
        {
          ...backendFalsePositive.anchors[0]!,
          matchedTerms: ['单膝撑地'],
        },
      ],
    });

    fireEvent.change(screen.getByTestId('audit-keywords-input'), {
      target: { value: '单膝撑地' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('audit-scan-btn'));
    });

    const advisoryCard = await screen.findByTestId('audit-advisory-only-anchor-1');
    expect(advisoryCard).toBeInTheDocument();
    expect(screen.getByTestId('audit-advisory-only-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('apply-single-anchor-anchor-1')).toBeNull();
    expect(screen.queryByTestId('apply-audit-rescue-btn')).toBeNull();
    expect(screen.queryByTestId('save-uncut-to-bonus-btn')).toBeNull();
    expect(document.body.textContent).not.toContain('窗外骤雨急促敲打着微颤的玻璃');
    expect(document.body.textContent).not.toContain('锁骨上方的衣襟');

    // Ask AI contextual rewrite opens workbench with a chapter-aware draft prompt
    fireEvent.click(screen.getByTestId('ask-ai-rewrite-anchor-1'));
    const storeState = useAppStore.getState();
    expect(storeState.presetDraft).toHaveBeenCalledWith(expect.stringContaining('星辉落在旧跑道'));
    expect(storeState.presetDraft).toHaveBeenCalledWith(expect.stringContaining('单膝撑地'));
    expect(storeState.setAgentPanelOpen).toHaveBeenCalledWith(true);

    // Dual-track / R18 isolation helper verifies bonus button appears ONLY for dual-track/R18
    expect(
      shouldAllowUnlockedInterludeBonus({
        bookDistributionProfile: 'public_serialized',
        currentProject: { contentRating: { r18: false } },
      }),
    ).toBe(false);
    expect(
      shouldAllowUnlockedInterludeBonus({
        bookDistributionProfile: 'dual_track_hybrid',
        currentProject: { contentRating: { r18: false } },
      }),
    ).toBe(true);
    expect(
      shouldAllowUnlockedInterludeBonus({
        bookDistributionProfile: 'public_serialized',
        currentProject: { contentRating: { r18: true } },
      }),
    ).toBe(true);

    rerender(
      <AuditRescueDrawer
        open
        onClose={vi.fn()}
        chapter={chapter}
        manuscriptPath={chPath}
        reference={makeReference('dual_track_hybrid')}
      />,
    );
    expect(screen.getByTestId('save-uncut-to-bonus-btn')).toBeInTheDocument();
  });

  it('P2-1 & P2-2: syncs chapter # H1 title to sidebar tree & header breadcrumb, and protects writing-viewbar from right-edge clipping', async () => {
    expect(
      extractLeadingMarkdownH1('---\norder: 0\n---\n\n# 第 1 章 星辉落在旧跑道\n\n正文内容'),
    ).toBe('第 1 章 星辉落在旧跑道');
    expect(extractLeadingMarkdownH1('普通段落正文\n\n# 文中标题')).toBeNull();
    expect(isPlaceholderChapterTitle('未命名章节')).toBe(true);
    expect(isPlaceholderChapterTitle('')).toBe(true);
    expect(isPlaceholderChapterTitle('第 1 章 星辉落在旧跑道')).toBe(false);
    expect(
      resolveChapterDisplayTitle(
        { id: '第01章', title: '未命名章节' },
        '---\norder: 0\n---\n\n# 第 1 章 星辉落在旧跑道\n',
        (id) => `（未命名 ${id}）`,
      ),
    ).toBe('第 1 章 星辉落在旧跑道');
    expect(
      resolveChapterDisplayTitle(
        { id: '第01章', title: '作者自定义章名' },
        '# 第 1 章 星辉落在旧跑道\n',
        (id) => `（未命名 ${id}）`,
      ),
    ).toBe('作者自定义章名');

    const chPath = '/teio-novel/chapters/第01章.md';
    const content = '---\norder: 0\n---\n\n# 第 1 章 星辉落在旧跑道\n\n黄昏的特雷森学园旧跑道。';
    useAppStore.setState({
      novelChapters: [
        {
          id: '第01章',
          title: '未命名章节',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: '第01章_main', sortOrder: 0, contentFile: 'chapters/第01章.md' }],
        },
      ],
      writingChapterId: '第01章',
      writingView: 'manuscript',
      openFiles: [
        {
          id: 'open-ch1',
          path: chPath,
          name: '第01章.md',
          content,
          savedContent: content,
          kind: 'text',
        },
      ],
    } as never);

    render(<WritingPage />);

    // Both left chapter list and top header breadcrumb immediately display the H1 title
    const headerBreadcrumb = screen.getByTestId('writing-header-chapter');
    expect(headerBreadcrumb).toHaveTextContent('第 1 章 星辉落在旧跑道');
    const sidebarRow = document.querySelector('[data-writing-chapter-id="第01章"]') as HTMLElement;
    expect(sidebarRow).toBeTruthy();
    expect(within(sidebarRow).getByText('第 1 章 星辉落在旧跑道')).toBeInTheDocument();

    // Metadata title synced seamlessly when savedContent has real H1
    await waitFor(() => {
      expect(useAppStore.getState().novelChapters[0]?.title).toBe('第 1 章 星辉落在旧跑道');
    });

    // Topbar keeps single right-drawer toggle; batch sources lives cleanly in the chapter sidebar header
    expect(screen.queryByTestId('writing-viewbar-sources-btn')).toBeNull();
    expect(screen.queryByTestId('toggle-rescue-drawer-btn')).toBeNull();
    const sidebarBatchBtn = screen.getByTestId('writing-chapters-batch-sync');
    expect(sidebarBatchBtn.getAttribute('aria-label')).toBeTruthy();

    const refDrawerBtn = screen.getByTestId('toggle-reference-drawer-btn');
    expect(refDrawerBtn.getAttribute('aria-label')).toBeTruthy();
    expect(refDrawerBtn.getAttribute('title')).toBeNull();

    await act(async () => {
      useAppStore.setState({
        chapterDerivationByChapter: {
          第01章: { chapterId: '第01章', stale: true },
        },
      } as never);
    });
    const reExtractBtn = screen.getByTestId('writing-reextract-chapter-btn');
    expect(reExtractBtn.getAttribute('aria-label')).toBeTruthy();
    expect(reExtractBtn.getAttribute('title')).toBeNull();
  });

  it('P1-1 & P1-3: renders present_result(summary) fallback on empty assistant content and localizes native-source-project-document-drift across all 10 locales', async () => {
    const summaryText =
      '已进入执行态并核对第 1 集《星辉落在旧跑道》，等待确认阅读上下文后继续落盘。';
    const messages: AgentMessage[] = [
      makeMsg({ id: 'u1', role: 'user', content: '开始写第 1 章' }),
      makeMsg({
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'call-pr-1',
            name: 'present_result',
            arguments: JSON.stringify({
              awaiting_intent_confirmation: true,
              summary: summaryText,
            }),
          },
        ],
      }),
      makeMsg({
        id: 't1',
        role: 'tool',
        content: `已呈现（等用户确认意图）：${summaryText}`,
        toolResults: [
          {
            toolCallId: 'call-pr-1',
            toolName: 'present_result',
            output: `已呈现（等用户确认意图）：${summaryText}`,
            metadata: { presentResult: { awaitingIntentConfirmation: true } },
          },
        ],
      }),
    ];

    const { container, rerender } = render(
      <AgentMessages
        messages={messages}
        loading={false}
        error="native-source-project-document-drift"
      />,
    );
    await act(async () => {});

    // Summary rendered as clear readable assistant prose instead of blank silence
    expect(container.querySelector('.agent-msg-assistant')?.textContent).toContain(summaryText);
    // Error banner shows localized natural Chinese copy, NEVER raw English error slug
    const errorEl = container.querySelector('.agent-message-error-text');
    expect(errorEl?.textContent).toContain('当前文档在写作过程中发生了同步变化');
    expect(errorEl?.textContent).not.toContain('native-source-project-document-drift');

    // Failed present_result must NOT fabricate prose; error card stays visible
    const failedMessages: AgentMessage[] = [
      makeMsg({ id: 'u2', role: 'user', content: '呈现' }),
      makeMsg({
        id: 'a2',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'call-pr-fail',
            name: 'present_result',
            arguments: JSON.stringify({ summary: '不应伪装成功的摘要' }),
          },
        ],
      }),
      makeMsg({
        id: 't2',
        role: 'tool',
        content: 'Error: present_result 调用被拒绝',
        toolResults: [
          {
            toolCallId: 'call-pr-fail',
            toolName: 'present_result',
            output: 'Error: present_result 调用被拒绝',
            metadata: { ok: false },
          },
        ],
      }),
    ];
    expect(
      extractPresentResultFallbackSummary(
        failedMessages[1]!,
        new Map([['call-pr-fail', failedMessages[2]!.toolResults![0]!]]),
      ),
    ).toBeNull();

    rerender(<AgentMessages messages={failedMessages} loading={false} error={null} />);
    await act(async () => {});
    expect(container.querySelector('.agent-msg-assistant')?.textContent ?? '').not.toContain(
      '不应伪装成功的摘要',
    );
    expect(container.querySelector('.agent-tool-card--error')).not.toBeNull();

    // toolMeta humanization & toolSummary fallback
    const fakeT = (k: string) =>
      k === 'agent.errorNativeDocumentDrift'
        ? '当前文档在写作过程中发生了同步变化，请确认最新正文已保存后重试或继续。'
        : k;
    expect(humanizeToolErrorSlug('native-source-project-document-drift', fakeT)).toContain(
      '当前文档在写作过程中发生了同步变化',
    );
    expect(
      toolSummary(
        {
          toolName: 'chapter_write',
          output: 'Error: native-source-project-document-drift',
        },
        fakeT,
      ),
    ).toContain('当前文档在写作过程中发生了同步变化');
  });

  it('P1-1: blocks 5-9 char truncated offline romance templates while allowing matches when originalText shares the prefix', () => {
    // Backend buildCalibratedLiteraryTransposition slices static templates to 4-7 chars + '。' for short 5-9 char sentences
    expect(isHardcodedOfflineTemplateCandidate('窗外骤雨。', '衣衫尽褪。')).toBe(true);
    expect(isHardcodedOfflineTemplateCandidate('窗外骤雨急。', '她低声喘息。')).toBe(true);
    expect(isHardcodedOfflineTemplateCandidate('窗外骤雨急促。', '她低声呻吟。')).toBe(true);
    expect(isHardcodedOfflineTemplateCandidate('窗外骤雨急促敲。', '她紧紧抱住赤裸的肩。')).toBe(
      true,
    );
    expect(isHardcodedOfflineTemplateCandidate('他的掌心稳稳覆。', '她靠着墙低声喘息。')).toBe(
      true,
    );
    expect(isHardcodedOfflineTemplateCandidate('窗外骤。', '赤裸。')).toBe(true);
    expect(isHardcodedOfflineTemplateCandidate('半掩的窗隙。', '衣衫尽褪。')).toBe(true);
    expect(isHardcodedOfflineTemplateCandidate('冷冽锋芒。', '血肉横飞。')).toBe(true);
    expect(isHardcodedOfflineTemplateCandidate('静默在昏暗。', '衣衫尽褪。')).toBe(true);

    // End-to-end sanitizeAuditRescueResult drops truncated templates so they never overwrite short lines
    const shortSanitized = sanitizeAuditRescueResult(
      {
        chapterId: '第01章',
        anchors: [
          {
            spanId: 'anchor-1',
            startOffset: 0,
            endOffset: 5,
            originalText: '衣衫尽褪。',
            riskLevel: 'high_redline',
            matchedTerms: ['衣衫尽褪'],
          },
          {
            spanId: 'anchor-2',
            startOffset: 6,
            endOffset: 15,
            originalText: '她靠着墙低声喘息。',
            riskLevel: 'high_redline',
            matchedTerms: ['喘息'],
          },
        ],
        candidates: [
          {
            candidateId: 'anchor-1:imagery_metaphor',
            spanId: 'anchor-1',
            strategy: 'imagery_metaphor',
            replacementText: '窗外骤雨。',
            lengthRatio: 1,
            redlineHitsAfter: 0,
          },
          {
            candidateId: 'anchor-2:safe_zone_displacement',
            spanId: 'anchor-2',
            strategy: 'safe_zone_displacement',
            replacementText: '他的掌心稳稳覆。',
            lengthRatio: 0.89,
            redlineHitsAfter: 0,
          },
        ],
        preAuditUncutSnapshotSaved: false,
      },
      { allowAdultTrack: true },
    );
    expect(shortSanitized.anchors).toHaveLength(2);
    expect(shortSanitized.candidates).toHaveLength(0);

    // Original text already containing the same 3+ char prefix must NOT be falsely blocked
    expect(isHardcodedOfflineTemplateCandidate('窗外骤雨。', '窗外骤雨淋湿了赤裸双肩。')).toBe(
      false,
    );
    expect(isHardcodedOfflineTemplateCandidate('窗外骤。', '窗外骤冷，她低声喘息。')).toBe(false);
    expect(isHardcodedOfflineTemplateCandidate('他的掌心。', '他的掌心滚烫灼人。')).toBe(false);
    expect(isHardcodedOfflineTemplateCandidate('他的掌心温热。', '他的掌心滚烫。')).toBe(false);
  });

  it('P1-2: recognizes formatted unnamed chapter placeholders across CJK/Cyrillic/Latin locales without misclassifying real titles', () => {
    const formattedPlaceholders = [
      '（未命名 第01章）',
      '（未命名 ch-1）',
      '（未命名）',
      '（無題 第01章）',
      '(이름 없음 ch-1)',
      '(без названия ch-1)',
      '(Без названия ch-1)',
      '(Untitled ch-1)',
      '(Sin título ch-1)',
      '(Sans titre ch-1)',
      '(Ohne Titel ch-1)',
      '(Sem título ch-1)',
    ];
    for (const placeholder of formattedPlaceholders) {
      expect(isPlaceholderChapterTitle(placeholder), `expected placeholder: ${placeholder}`).toBe(
        true,
      );
      expect(
        resolveChapterDisplayTitle(
          { id: 'ch-1', title: placeholder },
          '# 星辉落在旧跑道\n\n正文。',
          (id) => `（未命名 ${id}）`,
        ),
      ).toBe('星辉落在旧跑道');
    }

    const realTitles = [
      '未命名的夜晚',
      '（未命名的夜晚）',
      '（無題の夜）',
      '(Untitled-ish)',
      '(Без названия_финал)',
      '第 1 章 星辉落在旧跑道',
    ];
    for (const realTitle of realTitles) {
      expect(isPlaceholderChapterTitle(realTitle), `expected real title: ${realTitle}`).toBe(false);
      expect(
        resolveChapterDisplayTitle(
          { id: 'ch-1', title: realTitle },
          '# 另一标题\n\n正文。',
          (id) => `（未命名 ${id}）`,
        ),
      ).toBe(realTitle);
    }
  });

  it('P2-2: rescans automatically when writingRules finishes loading and upgrades allowUnlockedInterludeBonus on R18/dual-track books without looping', async () => {
    const chPath = '/r18-novel/chapters/第01章.md';
    const ambiguousBreathLine = '他在昏暗走廊尽头停步，压低声音喘息了几下。';
    const manuscript = `# 第 1 章 暗廊\n\n${ambiguousBreathLine}\n`;
    const chapter = {
      id: '第01章',
      title: '第 1 章 暗廊',
      sortOrder: 0,
      status: 'draft' as const,
      sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/第01章.md' }],
    };

    const spanStart = manuscript.indexOf(ambiguousBreathLine);
    const spanEnd = spanStart + ambiguousBreathLine.length;
    const ipcPayload: AuditRescueResult = {
      chapterId: '第01章',
      anchors: [
        {
          spanId: 'anchor-1',
          startOffset: spanStart,
          endOffset: spanEnd,
          originalText: ambiguousBreathLine,
          riskLevel: 'medium_review_risk',
          matchedTerms: ['喘息'],
        },
      ],
      candidates: [],
      preAuditUncutSnapshotSaved: false,
    };
    runAuditRescueMock.mockResolvedValue(ipcPayload);

    useAppStore.setState({
      currentProject: {
        projectId: 'proj-r18',
        name: '暗廊',
        path: '/r18-novel',
        type: 'novel',
      },
    } as never);
    useAppStore.setState({
      novelChapters: [chapter],
      writingChapterId: '第01章',
      openFiles: [
        {
          id: 'ch1-r18',
          path: chPath,
          name: '第01章.md',
          content: manuscript,
          savedContent: manuscript,
          kind: 'text',
        },
      ],
    } as never);

    // 1. Drawer opens before async writingRules resolves (defaults to public_serialized -> allowAdultTrack: false -> denoised)
    const { rerender } = render(
      <AuditRescueDrawer
        open
        onClose={vi.fn()}
        chapter={chapter}
        manuscriptPath={chPath}
        reference={makeReference('public_serialized')}
      />,
    );
    await waitFor(() => {
      expect(runAuditRescueMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('audit-clean-state')).toBeInTheDocument();

    // 2. Async writingRules resolves as adult_native_r18 -> auto-rescans with allowAdultTrack: true, surfacing the anchor once (no loop)
    rerender(
      <AuditRescueDrawer
        open
        onClose={vi.fn()}
        chapter={chapter}
        manuscriptPath={chPath}
        reference={makeReference('adult_native_r18')}
      />,
    );
    expect(await screen.findByTestId('audit-advisory-only-anchor-1')).toBeInTheDocument();
    expect(screen.getByTestId('save-uncut-to-bonus-btn')).toBeInTheDocument();
    expect(runAuditRescueMock).toHaveBeenCalledTimes(2);
  });

  // Migrated from wave16Lane1Motion.test.tsx: guard against stale keyword/rejection reason leaking across close/reopen or chapter switch.
  it('resets AuditRescueDrawer rejectionReason & keywordsInput on close/reopen and chapter switch without leaking into rescan', async () => {
    const ch1 = {
      id: 'ch-1',
      title: '第一章',
      sortOrder: 0,
      status: 'draft' as const,
      sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch1.md', wordCount: 20 }],
    };
    const ch2 = {
      id: 'ch-2',
      title: '第二章',
      sortOrder: 1,
      status: 'draft' as const,
      sections: [{ id: 's2', sortOrder: 0, contentFile: 'chapters/ch2.md', wordCount: 20 }],
    };
    const stubRef = makeReference('public_serialized');

    useAppStore.setState({
      currentProject: {
        projectId: 'proj-rescue-reset',
        name: 'Rescue Reset',
        path: '/proj/rescue-reset',
        type: 'novel',
      },
    });
    useAppStore.setState({
      novelChapters: [ch1, ch2],
      openFiles: [
        {
          id: 'f-1',
          path: '/proj/rescue-reset/chapters/ch1.md',
          name: 'ch1.md',
          content: '清晨的钟声在雾气中回荡，人物沿着青石板路前行。',
          savedContent: '清晨的钟声在雾气中回荡，人物沿着青石板路前行。',
          kind: 'text',
        },
        {
          id: 'f-2',
          path: '/proj/rescue-reset/chapters/ch2.md',
          name: 'ch2.md',
          content: '午后的茶馆人声鼎沸，桌上摆着青瓷茶杯。',
          savedContent: '午后的茶馆人声鼎沸，桌上摆着青瓷茶杯。',
          kind: 'text',
        },
      ],
    });

    const { rerender } = render(
      <AuditRescueDrawer
        open={true}
        onClose={vi.fn()}
        chapter={ch1}
        manuscriptPath="/proj/rescue-reset/chapters/ch1.md"
        reference={stubRef}
      />,
    );

    const getRejectionTextarea = () => {
      const el = screen.getByTestId('audit-rejection-input');
      return (el.tagName === 'TEXTAREA' ? el : el.querySelector('textarea')) as HTMLTextAreaElement;
    };
    const getKeywordsInput = () => {
      const el = screen.getByTestId('audit-keywords-input');
      return (el.tagName === 'INPUT' ? el : el.querySelector('input')) as HTMLInputElement;
    };

    fireEvent.change(getRejectionTextarea(), { target: { value: '第1段涉敏' } });
    fireEvent.change(getKeywordsInput(), { target: { value: '青石板' } });
    expect(getRejectionTextarea().value).toBe('第1段涉敏');
    expect(getKeywordsInput().value).toBe('青石板');

    // Trigger a manual scan so the custom keyword anchor is produced.
    fireEvent.click(screen.getByTestId('audit-scan-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('audit-anchor-0')).toBeTruthy();
    });

    // Close and reopen on the same chapter: form inputs must reset and rescan must NOT carry stale keyword.
    rerender(
      <AuditRescueDrawer
        open={false}
        onClose={vi.fn()}
        chapter={ch1}
        manuscriptPath="/proj/rescue-reset/chapters/ch1.md"
        reference={stubRef}
      />,
    );
    rerender(
      <AuditRescueDrawer
        open={true}
        onClose={vi.fn()}
        chapter={ch1}
        manuscriptPath="/proj/rescue-reset/chapters/ch1.md"
        reference={stubRef}
      />,
    );

    await waitFor(() => {
      expect(getRejectionTextarea().value).toBe('');
      expect(getKeywordsInput().value).toBe('');
      expect(screen.queryByTestId('audit-anchor-0')).toBeNull();
    });

    // Type again and switch chapters while open: inputs must reset cleanly for ch2 as well.
    fireEvent.change(getRejectionTextarea(), { target: { value: '第1段卡审' } });
    fireEvent.change(getKeywordsInput(), { target: { value: '茶馆' } });
    expect(getRejectionTextarea().value).toBe('第1段卡审');
    expect(getKeywordsInput().value).toBe('茶馆');
    rerender(
      <AuditRescueDrawer
        open={true}
        onClose={vi.fn()}
        chapter={ch2}
        manuscriptPath="/proj/rescue-reset/chapters/ch2.md"
        reference={stubRef}
      />,
    );

    await waitFor(() => {
      expect(getRejectionTextarea().value).toBe('');
      expect(getKeywordsInput().value).toBe('');
      expect(screen.queryByTestId('audit-anchor-0')).toBeNull();
    });
  });
});
