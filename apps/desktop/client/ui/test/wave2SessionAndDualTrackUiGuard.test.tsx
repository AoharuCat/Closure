import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { normalizeProjectPathForCompare } from '../src/shared/store/projectRunBusy';
import { useToastStore } from '../src/shared/store/toastStore';
import { AgentHistory } from '../src/features/agent-panel/AgentHistory';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { NewSessionTrackButton } from '../src/features/agent-panel/SessionTrackControls';
import { WorkbenchMessageReceipts } from '../src/features/agent-panel/WorkbenchMessageReceipts';
import { dispatchDeepCreativeHandoff } from '../src/features/deep-creative/v2/deepCreativeHandoff';
import {
  requestInlineAiGeneration,
  resolveChapterAwareEnhancedPolicyTrack,
} from '../src/features/editor/inlineAiEdit';
import { ChapterDualTrackOverrideFields } from '../src/features/writing/ChapterDualTrackOverrideFields';
import { ComposerProDeckDictionary } from '../src/features/editor/visualAssets/studio/ComposerProDeckDictionary';
import { VisualStudioTrackScopeBar } from '../src/features/editor/visualAssets/studio/VisualStudioTrackScopeBar';
import { visualStudioApi } from '../src/shared/api/visualStudioApi';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const HYBRID_PATH = 'C:/books/wave2-hybrid';
const HYBRID_KEY = normalizeProjectPathForCompare(HYBRID_PATH);

function wrapUi(ui: React.ReactElement) {
  return render(<ClosureFluentProvider>{ui}</ClosureFluentProvider>);
}

function seedHybridProjectStore() {
  useAppStore.getState().resetAgentForProjectSwitch();
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'p-hybrid',
      name: 'Hybrid Book',
      path: HYBRID_PATH,
      type: 'novel',
      isSandboxShowcase: false,
    } as never,
    projectWritingRulesByPath: {
      [HYBRID_KEY]: { bookDistributionProfile: 'dual_track_hybrid' },
    } as never,
    agentSessionId: 'sess-pub',
    agentSessionTrackScope: 'public',
    agentSessionBoundChapterId: null,
    activeSessionRunning: false,
    sessionSwitching: false,
    agentMessages: [],
    pendingAttachments: [],
    attachmentUploadStates: {},
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    pendingQuestionsBySession: {},
    agentViewReadonly: false,
    agentRunStates: {},
    agentSessions: [
      {
        id: 'sess-pub',
        title: '主线正文讨论',
        projectPath: HYBRID_PATH,
        createdAt: 100,
        updatedAt: 200,
        messageCount: 3,
        trackScope: 'public',
      },
      {
        id: 'sess-adult',
        title: '12.5 番外草稿',
        projectPath: HYBRID_PATH,
        createdAt: 100,
        updatedAt: 300,
        messageCount: 5,
        trackScope: 'adult',
      },
    ],
  } as never);
}

describe('Wave 2D-UI Anti-Fragmentation & Dual-Track Guardrails', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    seedHybridProjectStore();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1. dual_track_hybrid new-session picker offers public & adult, passes trackScope, and blocks adult->public quote in AgentHistory', async () => {
    const createSpy = vi.fn();
    const { rerender } = wrapUi(
      <NewSessionTrackButton isDualTrack={true} onCreateSession={createSpy} t={tZh} />,
    );

    fireEvent.click(screen.getByTestId('agent-new-session-btn'));
    const publicItem = await screen.findByTestId('agent-new-session-public');
    const adultItem = await screen.findByTestId('agent-new-session-adult');
    expect(publicItem).toBeInTheDocument();
    expect(adultItem).toBeInTheDocument();

    fireEvent.click(adultItem);
    expect(createSpy).toHaveBeenCalledWith('adult');

    // Non-hybrid project remains single-click without chooser menu.
    rerender(
      <ClosureFluentProvider>
        <NewSessionTrackButton isDualTrack={false} onCreateSession={createSpy} t={tZh} />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('agent-new-session-btn'));
    expect(createSpy).toHaveBeenLastCalledWith();

    // Store action forwards trackScope + boundChapterId into createAgentSession IPC.
    const createSessionMock = vi.fn(async (input: Record<string, unknown>) => ({
      id: 'sess-new-adult',
      agentName: 'writer',
      projectPath: HYBRID_PATH,
      status: 'idle',
      trackScope: input.trackScope,
      messages: [],
    }));
    const streamMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('closureDesktop', {
      agent: {
        createAgentSession: createSessionMock,
        streamAgentMessage: streamMock,
        listAgentSessions: vi.fn(async () => ({ sessions: [] })),
      },
    });
    await act(async () => {
      await useAppStore
        .getState()
        .newAgentSession({ trackScope: 'adult', boundChapterId: 'ch-12-5' });
    });
    expect(useAppStore.getState().agentSessionTrackScope).toBe('adult');
    expect(useAppStore.getState().agentSessionBoundChapterId).toBe('ch-12-5');
    await act(async () => {
      await useAppStore.getState().sendAgentMessage('写一段番外');
    });
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: HYBRID_PATH,
        trackScope: 'adult',
        boundChapterId: 'ch-12-5',
      }),
    );

    // AgentHistory shows track badges and disables quoting an adult session into a public session.
    seedHybridProjectStore();
    wrapUi(<AgentHistory onClose={vi.fn()} />);
    expect(screen.getByTestId('agent-history-track-sess-pub')).toHaveTextContent(
      tZh('agent.sessionTrackPublicBadge'),
    );
    expect(screen.getByTestId('agent-history-track-sess-adult')).toHaveTextContent(
      tZh('agent.sessionTrackAdultBadge'),
    );
    const quoteAdultBtn = screen.getByTestId('agent-history-quote-btn-sess-adult');
    expect(quoteAdultBtn).toBeDisabled();
    fireEvent.click(quoteAdultBtn);
    expect(useAppStore.getState().pendingAttachments).toHaveLength(0);
  });

  it('2. WorkbenchMessageReceipts renders zero duplicate sendFailed banners when items=[] & error=true, and distinguishes targetUnavailable', () => {
    const onRefresh = vi.fn();
    const onSync = vi.fn();
    const { rerender } = wrapUi(
      <WorkbenchMessageReceipts
        locale="zh-CN"
        items={[]}
        error={true}
        historyError={false}
        historyBusy={false}
        hasMore={false}
        onRefresh={onRefresh}
        onLoadMore={vi.fn()}
      />,
    );

    const sendFailedText = tZh('workbench.messages.sendFailed');
    expect(screen.getAllByText(sendFailedText)).toHaveLength(1);
    const sendFailedAlert = screen.getByRole('alert');
    expect(sendFailedAlert).toHaveTextContent(sendFailedText);
    expect(sendFailedAlert.closest('button')).toBeNull();

    rerender(
      <ClosureFluentProvider>
        <WorkbenchMessageReceipts
          locale="zh-CN"
          items={[]}
          error={true}
          targetUnavailable={true}
          historyError={false}
          historyBusy={false}
          hasMore={false}
          onRefresh={onRefresh}
          onSyncStaleSession={onSync}
          onLoadMore={vi.fn()}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByText(sendFailedText)).toBeNull();
    expect(screen.getAllByText(tZh('workbench.messages.targetUnavailable'))).toHaveLength(1);
    const targetAlert = screen.getByRole('alert');
    expect(targetAlert).toHaveTextContent(tZh('workbench.messages.targetUnavailable'));
    expect(targetAlert.closest('button')).toBeNull();
    fireEvent.click(screen.getByTestId('workbench-sync-stale-session-btn'));
    expect(onSync).toHaveBeenCalledTimes(1);

    // When items exist, the collapsible toggle button must NEVER nest live-region roles inside <button>.
    rerender(
      <ClosureFluentProvider>
        <WorkbenchMessageReceipts
          locale="zh-CN"
          items={[
            {
              input: {
                id: 'm1',
                text: '补一条线索',
                target: {
                  operation: { projectPath: '/p', sessionId: 's1', originalRequestId: 'r1' },
                  conversationId: '1',
                  taskId: '2',
                  attemptId: 'a1',
                  inputRevision: 1,
                },
              },
              receipt: {
                id: 'm1',
                target: {
                  operation: { projectPath: '/p', sessionId: 's1', originalRequestId: 'r1' },
                  conversationId: '1',
                  taskId: '2',
                  attemptId: 'a1',
                  inputRevision: 1,
                },
                submissionId: '10',
                state: 'queued',
                parentNotification: 'not-required',
              },
              unconfirmed: false,
            },
          ]}
          error={false}
          historyError={false}
          historyBusy={false}
          hasMore={false}
          onRefresh={onRefresh}
          onLoadMore={vi.fn()}
        />
      </ClosureFluentProvider>,
    );
    const toggleBtn = document.querySelector<HTMLButtonElement>('.workbench-queue-drawer__toggle');
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn!.querySelector('[role="alert"], [role="status"]')).toBeNull();
  });

  it('3. inlineAiEdit resolves chapter-aware track and forwards targetChapterId to models.generateText', async () => {
    const chapters = [
      { id: 'ch-12', distributionMode: 'public_platform', chapterKind: 'mainline' },
      { id: 'ch-12-5', distributionMode: 'internal_unlocked', chapterKind: 'interlude_bonus' },
    ];
    const project = { path: HYBRID_PATH, isSandboxShowcase: false };
    const rules = { [HYBRID_KEY]: { bookDistributionProfile: 'dual_track_hybrid' as const } };

    expect(resolveChapterAwareEnhancedPolicyTrack(project, rules, chapters, 'ch-12')).toBe(
      'all_ages',
    );
    expect(resolveChapterAwareEnhancedPolicyTrack(project, rules, chapters, 'ch-12-5')).toBe('r18');

    const generateTextMock = vi.fn(async () => ({ text: '月光落在窗棂上。' }));
    vi.stubGlobal('closureDesktop', { models: { generateText: generateTextMock } });

    const out = await requestInlineAiGeneration(
      {
        mode: 'continue',
        targetText: '夜色微凉。',
        from: 5,
        to: 5,
        prefixContext: '夜色微凉。',
        suffixContext: '',
      },
      {
        locale: 'zh-CN',
        modelConfig: {
          keys: [
            {
              id: 'k1',
              name: 'Default',
              baseUrl: 'https://api.example.com',
              apiKey: 'sk-test',
              models: [{ id: 'm1', alias: 'M1', capability: 'text', enabled: true }],
            },
          ],
        } as never,
        track: 'r18',
        targetChapterId: 'ch-12-5',
      },
    );
    expect(out).toBe('月光落在窗棂上。');
    expect(generateTextMock).toHaveBeenCalledWith(
      expect.objectContaining({ targetChapterId: 'ch-12-5' }),
    );
  });

  it('4. DeepCreativeHandoff blocks injecting dual_track_adult payload into a public session and offers one-click adult session switch', async () => {
    wrapUi(<AgentInput />);

    act(() => {
      dispatchDeepCreativeHandoff({
        target: 'leader_chat',
        runId: 'run-adult-1',
        effectiveRatingTrack: 'dual_track_adult',
        targetChapterId: 'ch-12-5',
        prompt: '番外私密场景推演结论',
      });
    });

    const guardBanner = await screen.findByTestId('agent-adult-handoff-guard-banner');
    expect(guardBanner).toHaveTextContent(tZh('agent.handoffBlockedAdultToPublic'));
    const textarea = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    expect(textarea.value).toBe('');

    fireEvent.click(screen.getByTestId('agent-adult-handoff-open-adult-btn'));
    await waitFor(() => expect(useAppStore.getState().agentSessionTrackScope).toBe('adult'));
    expect(useAppStore.getState().agentSessionBoundChapterId).toBe('ch-12-5');
    await waitFor(() => expect(textarea.value).toContain('番外私密场景推演结论'));
  });

  it('5. ComposerProDeckDictionary passes explicit scope.requestedRail and ChapterDualTrackOverrideFields coerces unlocked canon policy', async () => {
    vi.spyOn(visualStudioApi, 'hasBridge').mockReturnValue(true);
    const dictSpy = vi.spyOn(visualStudioApi, 'dictionarySearch').mockResolvedValue({
      ok: true,
      data: { tags: [], recipes: [], guides: [] },
    });

    const { rerender } = wrapUi(
      <ComposerProDeckDictionary
        activeStudioRail="adult_only"
        onAppendTag={vi.fn()}
        onReplaceTags={vi.fn()}
        t={tZh}
      />,
    );
    await waitFor(() =>
      expect(dictSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: { requestedRail: 'adult_only', projectAdultRailEnabled: true },
        }),
      ),
    );

    rerender(
      <ClosureFluentProvider>
        <ComposerProDeckDictionary
          activeStudioRail="general"
          onAppendTag={vi.fn()}
          onReplaceTags={vi.fn()}
          t={tZh}
        />
      </ClosureFluentProvider>,
    );
    await waitFor(() =>
      expect(dictSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: { requestedRail: 'general', projectAdultRailEnabled: false },
        }),
      ),
    );

    const onPolicyChange = vi.fn();
    wrapUi(
      <ChapterDualTrackOverrideFields
        visible={true}
        chapterKind="mainline"
        distributionMode="public_platform"
        canonMemoryPolicy="full_canon_merge"
        onChange={onPolicyChange}
        t={tZh}
      />,
    );
    fireEvent.change(screen.getByTestId('chapter-override-distribution-mode'), {
      target: { value: 'internal_unlocked' },
    });
    expect(onPolicyChange).toHaveBeenCalledWith({
      chapterKind: 'interlude_bonus',
      distributionMode: 'internal_unlocked',
      canonMemoryPolicy: 'facts_only_sanitized',
    });

    const onChapterScopeChange = vi.fn();
    wrapUi(
      <VisualStudioTrackScopeBar
        visible={true}
        activeRail="general"
        selectedChapterId=""
        chapters={[
          {
            id: 'ch-12-5',
            title: '番外夜谈',
            displayNumber: '12.5',
            chapterKind: 'interlude_bonus',
            distributionMode: 'internal_unlocked',
          },
        ]}
        onRailChange={vi.fn()}
        onChapterChange={onChapterScopeChange}
        t={tZh}
      />,
    );
    fireEvent.change(screen.getByTestId('vs-dual-track-chapter-select'), {
      target: { value: 'ch-12-5' },
    });
    expect(onChapterScopeChange).toHaveBeenCalledWith('ch-12-5', 'adult_only');
  });
});
