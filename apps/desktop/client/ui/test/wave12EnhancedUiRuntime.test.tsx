// @vitest-environment jsdom
import type { ReactNode } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EnhancedGenerationRuntimeApi,
  EnhancedRuntimeGoal,
  ModelConfig,
  PersistedContentRatingTag,
  WorkbenchTaskView,
} from '@closure/shared-contracts';

vi.hoisted(() => {
  (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {};
});

import { loadYamlDocument } from '../src/shared/utils/yaml';
import { translate } from '../src/shared/i18n/useI18n';
import zhEnhancedRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import enEnhancedRaw from '../src/shared/i18n/en-US/agent.yaml?raw';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import enAgentRaw from '../src/shared/i18n/en-US/agent.yaml?raw';
import {
  enhancedGenerationRuntimeApi,
  extractEnhancedRuntimeControlErrorCode,
  getEnhancedGoalProcessMeta,
} from '../src/shared/api/enhancedGenerationRuntime';
import {
  createEnhancedGenerationRuntimeStore,
  enhancedRuntimeRefKey,
  enhancedRuntimeScopeKey,
  syncBusinessStateAfterEnhancedContinue,
  useEnhancedGenerationRuntimeStore,
} from '../src/shared/store/enhancedGenerationRuntimeStore';
import {
  computeNextEnhancedPollDelayMs,
  useEnhancedGenerationRuntime,
} from '../src/shared/hooks/useEnhancedGenerationRuntime';
import { useAppStore } from '../src/shared/store/appStore';
import {
  ContentRatingBadge,
  EnhancedGoalStatusStrip,
  EnhancedRuntimeErrorBanner,
  deriveEnhancedModeCapsuleState,
  navigateToEnhancedGoalWorkspace,
  parsePositiveMoneyMajorToMicros,
  type EnhancedGoalStripEntry,
} from '../src/shared/components/enhanced';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { InterruptedWorkBanner } from '../src/features/agent-panel/InterruptedWorkBanner';
import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import { WorkbenchTaskDetails } from '../src/features/agent-panel/WorkbenchTaskDetails';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { WritingPage } from '../src/features/writing/WritingPage';
import { DeepInquiryWorkbench } from '../src/features/deep-creative/v2/DeepInquiryWorkbench';
import { SourceUpdatesWorkspace } from '../src/features/source-updates/SourceUpdatesWorkspace';
import { TaskFeedPanel } from '../src/features/tasks/TaskFeedPanel';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { PrivacySettingsPage } from '../src/features/observability/PrivacySettingsPage';
import { DiagnosticReportDialog } from '../src/features/observability/DiagnosticReportDialog';
import { formatObservationCode } from '../src/features/observability/observabilityFormatters';
import { requestInlineAiGeneration } from '../src/features/editor/inlineAiEdit';

const initialAppState = useAppStore.getState();

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

const PROJECT_PATH = '/wave12-project';
const SESSION_ID = 'sid-wave12';

function makeGoal(
  goalKey: string,
  overrides: Partial<EnhancedRuntimeGoal> & Record<string, unknown> = {},
): EnhancedRuntimeGoal {
  return {
    ref: {
      operation: {
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        originalRequestId: `req-${goalKey}`,
      },
      goalKey,
    },
    family: 'chat',
    running: false,
    completed: false,
    stage: 'resource-paused',
    publication: 'pending',
    revision: 2,
    canContinue: true,
    reasonCode: 'yield',
    ...overrides,
  } as EnhancedRuntimeGoal;
}

function makeMockEnhancedApi(): EnhancedGenerationRuntimeApi & {
  resolveGoals: ReturnType<typeof vi.fn>;
  listGoals: ReturnType<typeof vi.fn>;
  readGoal: ReturnType<typeof vi.fn>;
  readContentRatings: ReturnType<typeof vi.fn>;
  continueGoal: ReturnType<typeof vi.fn>;
  cancelGoal: ReturnType<typeof vi.fn>;
} {
  return {
    resolveGoals: vi.fn(async () => ({ status: 'available' as const, goals: [] })),
    listGoals: vi.fn(async () => ({ status: 'available' as const, goals: [] })),
    readGoal: vi.fn(async ({ ref }) => ({
      status: 'available' as const,
      goal: makeGoal(ref.goalKey),
    })),
    readContentRatings: vi.fn(async ({ ref }) => ({
      status: 'available' as const,
      ref,
      sources: [],
      candidateSummaries: [],
    })),
    continueGoal: vi.fn(async ({ ref, expectedRevision }) => ({
      status: 'available' as const,
      goal: makeGoal(ref.goalKey, {
        ref,
        revision: expectedRevision + 1,
        running: true,
        stage: 'normal',
        canContinue: false,
      }),
    })),
    cancelGoal: vi.fn(async ({ ref, expectedRevision }) => ({
      status: 'available' as const,
      goal: makeGoal(ref.goalKey, {
        ref,
        revision: expectedRevision + 1,
        running: false,
        stage: 'cancelled',
        canContinue: false,
      }),
    })),
  };
}

function makeModelConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    keys: [
      {
        id: 'key-main',
        name: 'Primary Key',
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        models: [{ id: 'gpt-main', alias: '主写作模型', enabled: true, capability: 'text' }],
      },
      {
        id: 'key-direct',
        name: 'Direct Key',
        protocol: 'openai',
        baseUrl: 'https://direct.example.com/v1',
        models: [
          { id: 'uncensored-pro', alias: '直出增强模型', enabled: true, capability: 'text' },
        ],
      },
    ],
    taskModels: {
      dialogue: { keyId: 'key-main', modelId: 'gpt-main' },
      'writer-draft': { keyId: 'key-main', modelId: 'gpt-main' },
    },
    ...overrides,
  } as ModelConfig;
}

const persistedR18Tag: PersistedContentRatingTag = {
  sex: 'S3',
  violence: 'V2',
  r18: true,
  rubricVersion: 'closure-content-v1',
  origin: 'manual',
  updatedAt: '2026-11-21T08:00:00Z',
};

describe('Wave 12 Enhanced Generation UI Runtime P0+P1+P2', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    useEnhancedGenerationRuntimeStore.getState().reset();
    useAppStore.setState(initialAppState, true);
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {};
    // Set currentProject first so projectSubscription runs project resets before seeding session state.
    useAppStore.setState({
      currentProject: {
        projectId: 'p-w12',
        name: 'Wave12 Novel',
        path: PROJECT_PATH,
        type: 'novel',
      } as never,
    } as never);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectDocumentHydrated: true,
      agentSessionId: SESSION_ID,
      agentSessionStatus: 'idle',
      agentError: null,
      agentMessages: [],
      activeSessionRunning: false,
      draftSession: false,
      sessionSwitching: false,
      interruptedWorkItems: [],
      interruptedBannerDismissed: false,
      interruptedBannerDismissedByProject: {},
      novelChapters: [],
      bgTasks: [],
      bgTasksByChildSession: {},
      chainRunBySession: {},
      chainRunAnchorByProject: {},
      modelConfig: makeModelConfig(),
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps zh-CN and en-US enhancedRuntime.yaml 100% 1:1 symmetric with zero forbidden terms', () => {
    const zh = loadYamlDocument(zhEnhancedRaw) as Record<string, unknown>;
    const en = loadYamlDocument(enEnhancedRaw) as Record<string, unknown>;
    expect(flattenKeys(zh)).toEqual(flattenKeys(en));
    expect(JSON.stringify(zh.enhancedRuntime)).not.toMatch(/可露希尔|罗德岛|本总工/);
    const zhReasons = JSON.stringify((zh.enhancedRuntime as Record<string, unknown>).reasonCodes);
    const enReasons = JSON.stringify((en.enhancedRuntime as Record<string, unknown>).reasonCodes);
    expect(zhReasons).not.toContain('配额');
    expect(enReasons.toLowerCase()).not.toContain('quota');
  });

  it('[P0-1 + P1-3] extracts all 6 whitelisted control errors, preserves sanitized process meta, and still rejects private fields', async () => {
    const codes = [
      'budget-addition-required',
      'control-stale',
      'restorer-unavailable',
      'explicit-multi-unit-required',
      'model-changed',
      'writer-busy',
    ] as const;
    for (const code of codes) {
      const wrapped = new Error(
        `Error invoking remote method 'enhanced-generation:continue-goal': Error: enhanced-generation:${code}`,
      );
      expect(extractEnhancedRuntimeControlErrorCode(wrapped)).toBe(code);
    }
    expect(extractEnhancedRuntimeControlErrorCode(new Error('PRIVATE secret failure'))).toBeNull();

    const api = makeMockEnhancedApi();
    const goalWithMeta = makeGoal('meta-1', {
      executionMode: 'tvd',
      activeModelLabel: 'key-direct/uncensored-pro',
      attemptOrdinal: 2,
      triggerReason: 'explicit-r18-tag',
      validationProgress: { passed: 3, total: 4 },
    });
    api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [goalWithMeta] });
    api.readGoal.mockResolvedValueOnce({
      status: 'available',
      goal: { ...goalWithMeta, candidate: { body: 'SECRET' } } as unknown as EnhancedRuntimeGoal,
    });
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      window.closureDesktop;

    const listRes = await enhancedGenerationRuntimeApi.resolveGoals({
      projectPath: PROJECT_PATH,
      sessionId: SESSION_ID,
    });
    expect(listRes.status).toBe('available');
    if (listRes.status === 'available') {
      expect(getEnhancedGoalProcessMeta(listRes.goals[0])).toEqual({
        executionMode: 'tvd',
        activeModelLabel: 'key-direct/uncensored-pro',
        attemptOrdinal: 2,
        triggerReason: 'explicit-r18-tag',
        validationProgress: { passed: 3, total: 4 },
      });
    }
    // Private fields like `candidate` must still throw under strict schema validation.
    await expect(
      enhancedGenerationRuntimeApi.readGoal({ ref: goalWithMeta.ref }),
    ).rejects.toThrow();

    // Store maps Electron-wrapped whitelisted code without leaking raw error prose.
    const store = createEnhancedGenerationRuntimeStore(api, () => 'act-1');
    api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [goalWithMeta] });
    await store
      .getState()
      .refresh({ kind: 'session', projectPath: PROJECT_PATH, sessionId: SESSION_ID });
    api.continueGoal.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'x': Error: enhanced-generation:budget-addition-required PRIVATE",
      ),
    );
    await expect(store.getState().control(goalWithMeta.ref, 'continue')).rejects.toThrow(
      /^enhanced-generation:budget-addition-required$/,
    );
    const entry = store.getState().entries[enhancedRuntimeRefKey(goalWithMeta.ref)];
    expect(entry?.error).toBe('budget-addition-required');
    expect(JSON.stringify(store.getState())).not.toContain('PRIVATE');
  });

  it('[P0-2] syncs chat/chapter/world/research business views after continue and clears pending dialogue error', async () => {
    const getAgentSession = vi.fn(async () => ({
      id: SESSION_ID,
      status: 'completed',
      messages: [{ id: 'm-new', role: 'assistant', content: '续跑后的新回复' }],
    }));
    const listInterruptedWork = vi.fn(async () => ({ items: [] }));
    const reconcileChaptersMeta = vi.fn(async () => ({
      openEpoch: 1,
      chapters: [{ id: 'ch01', title: '第一章', sort_order: 0, status: 'draft' }],
      totalWordCount: 1200,
      changed: true,
    }));
    const chapterDerivationStatus = vi.fn(async () => ({ ok: true, entries: [] }));
    const loadWorldOverview = vi.fn(async () => {});
    const loadWorldDataForView = vi.fn();
    const diRefreshCurrentRun = vi.fn(async () => {});
    const diLoadRuns = vi.fn(async () => {});

    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{ getAgentSession, listInterruptedWork },
    }),
      ((window.closureDesktop as any).project = {
        ...((window.closureDesktop as any).project ?? {}),
        ...{ reconcileChaptersMeta },
      }),
      ((window.closureDesktop as any).chapter = {
        ...((window.closureDesktop as any).chapter ?? {}),
        ...{ chapterDerivationStatus },
      }),
      window.closureDesktop;
    useAppStore.setState({
      agentError: 'native-enhanced-dialogue-goal-pending',
      loadWorldOverview,
      loadWorldDataForView,
      diCurrentRunId: 'run-1',
      diRefreshCurrentRun,
      diLoadRuns,
    } as never);

    await syncBusinessStateAfterEnhancedContinue(
      makeGoal('chat-1', { family: 'chat', completed: true }),
    );
    expect(getAgentSession).toHaveBeenCalledWith(SESSION_ID, PROJECT_PATH);
    expect(useAppStore.getState().agentMessages).toHaveLength(1);
    expect(useAppStore.getState().agentMessages[0]?.content).toBe('续跑后的新回复');
    expect(useAppStore.getState().agentError).toBeNull();

    await syncBusinessStateAfterEnhancedContinue(
      makeGoal('write-1', { family: 'write', completed: true }),
    );
    expect(reconcileChaptersMeta).toHaveBeenCalled();
    expect(useAppStore.getState().novelChapters.map((c) => c.id)).toEqual(['ch01']);

    await syncBusinessStateAfterEnhancedContinue(
      makeGoal('world-1', { family: 'world-extraction', completed: true }),
    );
    expect(loadWorldDataForView).toHaveBeenCalled();
    expect(loadWorldOverview).toHaveBeenCalledWith(true);

    await syncBusinessStateAfterEnhancedContinue(
      makeGoal('res-1', { family: 'research', completed: true }),
    );
    expect(diRefreshCurrentRun).toHaveBeenCalled();
    expect(diLoadRuns).toHaveBeenCalled();
  });

  it('[P0-1 + P0-2 + P1-3] AgentMessages downgrades native-enhanced-dialogue-goal-pending, syncs running enhanced model chip, and renders read error banner', async () => {
    const api = makeMockEnhancedApi();
    const pausedChat = makeGoal('chat-paused', {
      family: 'chat',
      stage: 'resource-paused',
      canContinue: true,
      running: false,
    });
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [pausedChat] });
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      window.closureDesktop;

    const { rerender } = render(
      <AgentMessages
        messages={[{ id: 'u1', role: 'user', content: '继续写' }]}
        loading={false}
        error="native-enhanced-dialogue-goal-pending"
      />,
      { wrapper },
    );

    const strip = await screen.findByTestId('enhanced-goal-status-strip');
    expect(strip).toBeTruthy();
    // No raw English error text and no competing red error bar / second Continue button!
    expect(document.body.textContent).not.toContain('native-enhanced-dialogue-goal-pending');
    expect(screen.queryByTestId('enhanced-dialogue-pending-notice')).toBeNull();
    expect(screen.getAllByRole('button', { name: '继续' })).toHaveLength(1);

    // When active enhanced goal reports activeModelLabel, current model chip syncs to resolved friendly name.
    const runningChat = makeGoal('chat-running', {
      family: 'chat',
      stage: 'tvd',
      running: true,
      canContinue: false,
      activeModelLabel: 'key-direct/uncensored-pro',
    });
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [runningChat] });
    await act(async () => {
      await useEnhancedGenerationRuntimeStore.getState().refresh({
        kind: 'session',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      });
    });
    expect(document.querySelector('.agent-current-model-value')?.textContent).toBe('直出增强模型');

    // When strip has no live chat goal yet, pending dialogue error shows calm notice (no raw English).
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [] });
    await act(async () => {
      await useEnhancedGenerationRuntimeStore.getState().refresh({
        kind: 'session',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      });
    });
    rerender(
      <AgentMessages
        messages={[{ id: 'u1', role: 'user', content: '继续写' }]}
        loading={false}
        error="native-enhanced-dialogue-goal-pending"
      />,
    );
    expect(screen.getByTestId('enhanced-dialogue-pending-notice')).toHaveTextContent(
      '请在上方增强状态条中继续或取消',
    );
    expect(document.body.textContent).not.toContain('native-enhanced-dialogue-goal-pending');

    // Read failure surfaces EnhancedRuntimeErrorBanner visibly.
    api.resolveGoals.mockRejectedValueOnce(new Error('IPC read failed'));
    await act(async () => {
      await useEnhancedGenerationRuntimeStore.getState().refresh({
        kind: 'session',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      });
    });
    expect(screen.getByTestId('enhanced-runtime-error')).toBeInTheDocument();
  });

  it('[P0-5 + P1-2 + P1-3] EnhancedGoalStatusStrip enforces budget delta on budget-paused, converts decimal currency accurately, renders process chips and persisted rating fallback', async () => {
    expect(parsePositiveMoneyMajorToMicros('0.29')).toEqual({ state: 'valid', micros: 290_000 });
    expect(parsePositiveMoneyMajorToMicros('1.25')).toEqual({ state: 'valid', micros: 1_250_000 });
    expect(parsePositiveMoneyMajorToMicros('.5')).toEqual({ state: 'valid', micros: 500_000 });
    expect(parsePositiveMoneyMajorToMicros('0')).toEqual({ state: 'invalid' });
    expect(parsePositiveMoneyMajorToMicros('0.00')).toEqual({ state: 'invalid' });
    expect(parsePositiveMoneyMajorToMicros('-1.2')).toEqual({ state: 'invalid' });
    expect(parsePositiveMoneyMajorToMicros('1.1234567')).toEqual({ state: 'invalid' });

    const user = userEvent.setup();
    const onContinue = vi.fn(async () => {});
    const budgetGoal = makeGoal('budget-money', {
      family: 'write',
      reasonCode: 'budget-paused',
      canContinue: true,
      executionMode: 'tvd',
      activeModelLabel: 'key-direct/uncensored-pro',
      attemptOrdinal: 2,
      triggerReason: 'explicit-r18-tag',
      validationProgress: { passed: 2, total: 3 },
      budget: {
        caps: { moneyMicros: { USD: 1_000_000 } },
        known: { moneyMicros: { USD: 1_000_000 } },
        held: {},
        hasUnknown: false,
        hasViolation: true,
      },
    });
    const entry: EnhancedGoalStripEntry = {
      goal: budgetGoal,
      busy: null,
      error: 'budget-addition-required',
      onContinue,
      onCancel: vi.fn(async () => {}),
    };

    render(
      <EnhancedGoalStatusStrip
        entry={entry}
        fallbackPersistedRatings={[{ id: 'ch01', tag: persistedR18Tag }]}
        locale="zh-CN"
      />,
      { wrapper },
    );

    // Process chips & persisted rating fallback rendered cleanly.
    const metaRow = screen.getByTestId('enhanced-goal-process-meta');
    expect(metaRow).toHaveTextContent('TVD 验证');
    expect(metaRow).toHaveTextContent('直出增强模型');
    expect(metaRow).toHaveTextContent('第 2 轮尝试');
    expect(metaRow).toHaveTextContent('R18 标签直触');
    expect(metaRow).toHaveTextContent('已通过 2/3 项校验');
    expect(screen.getByTestId('content-rating-badge')).toHaveTextContent('性S3 · 暴V2');
    // Whitelisted error translated cleanly.
    expect(screen.getByRole('alert')).toHaveTextContent('已达本次预算上限');

    // Empty delta disables Continue on budget-paused!
    const continueBtn = screen.getByRole('button', { name: '继续', exact: true });
    expect(continueBtn).toBeDisabled();
    expect(screen.getByTestId('enhanced-budget-addition-hint')).toBeInTheDocument();

    // Enter decimal 0.29 USD -> exact 290_000 micros submitted.
    const usdInput = screen.getByRole('textbox', { name: '追加 费用（USD）' });
    await user.type(usdInput, '0.29');
    const addContinueBtn = screen.getByRole('button', { name: '追加预算并继续', exact: true });
    expect(addContinueBtn).toBeEnabled();
    await user.click(addContinueBtn);
    await waitFor(() =>
      expect(onContinue).toHaveBeenCalledExactlyOnceWith({ moneyMicros: { USD: 290_000 } }),
    );
  });

  it('[P0-3] InterruptedWorkBanner surfaces project-wide paused enhanced goals without nested buttons', async () => {
    const user = userEvent.setup();
    const api = makeMockEnhancedApi();
    const pausedYield = makeGoal('interrupted-yield', {
      family: 'write',
      stage: 'resource-paused',
      reasonCode: 'yield',
      canContinue: true,
    });
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [pausedYield] });
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      window.closureDesktop;

    const { container } = render(<InterruptedWorkBanner />, { wrapper });
    const banner = await screen.findByTestId('interrupted-work-banner');
    expect(banner).toHaveTextContent('增强生成任务');
    expect(api.resolveGoals).toHaveBeenCalledWith({ projectPath: PROJECT_PATH, sessionId: '*' });

    await user.click(within(banner).getByRole('button', { name: /查看明细|展开/ }));
    expect(screen.getByTestId('interrupted-enhanced-goal-item')).toBeInTheDocument();
    expect(container.querySelectorAll('button button')).toHaveLength(0);
  });

  it('[P0-3 + P1-2] WritingPage shows paused strip on Manuscript tab and post-restart Run tab, suppresses duplicate WritingPausedRun, and shows persisted content_rating badge', async () => {
    const api = makeMockEnhancedApi();
    const pausedChapterGoal = makeGoal('write-ch01', {
      family: 'write',
      stage: 'resource-paused',
      canContinue: true,
    });
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [pausedChapterGoal] });
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      ((window.closureDesktop as any).project = {
        ...((window.closureDesktop as any).project ?? {}),
        ...{
          loadProjectDocument: vi.fn(async () => ({
            novel: {
              chapters: [{ id: 'ch03', title: '旧钟楼', content_rating: persistedR18Tag }],
            },
          })),
        },
      }),
      window.closureDesktop;

    useAppStore.setState({
      activePage: 'writing',
      writingView: 'manuscript',
      writingChapterId: 'ch03',
      novelChapters: [
        {
          id: 'ch03',
          title: '旧钟楼',
          sortOrder: 2,
          status: 'draft',
          sections: [{ id: 'ch03_main', sortOrder: 0, contentFile: 'chapters/ch03.md' }],
        },
      ],
      openFiles: [
        {
          path: `${PROJECT_PATH}/chapters/ch03.md`,
          name: 'ch03.md',
          kind: 'text',
          content: '# 旧钟楼\n正文',
          savedContent: '# 旧钟楼\n正文',
        },
      ],
    } as never);

    render(<WritingPage />, { wrapper });
    // Manuscript tab top bar shows paused chapter goal strip + persisted content_rating badge!
    expect(await screen.findByTestId('writing-manuscript-enhanced-stack')).toBeInTheDocument();
    const badges = await screen.findAllByTestId('content-rating-badge');
    expect(badges.length).toBeGreaterThanOrEqual(2);
    expect(badges[0]).toHaveTextContent('性S3 · 暴V2');

    // Run tab still surfaces persisted paused chapter goal even when observedChainId === null (post-restart!).
    act(() => {
      useAppStore.setState({ writingView: 'run' } as never);
    });
    await waitFor(() => {
      expect(screen.getByTestId('enhanced-goal-status-strip')).toBeInTheDocument();
    });

    // WritingPausedRun suppresses duplicate pause card when suppressedByEnhancedGoal=true.
    const { container: suppressedContainer } = render(
      <WritingPausedRun
        sessionId={SESSION_ID}
        run={
          {
            runId: 'run-paused',
            status: 'paused',
            completedNodes: [],
            streamText: '',
            updatedAt: 1,
          } as never
        }
        suppressedByEnhancedGoal
      />,
      { wrapper },
    );
    expect(suppressedContainer.querySelector('[data-writing-paused-run]')).toBeNull();
    expect(suppressedContainer.textContent).toBe('');
  });

  it('[P0-4] DeepInquiryWorkbench v2 mounts EnhancedGoalStatusStrip for research goals', async () => {
    const api = makeMockEnhancedApi();
    const pausedResearch = makeGoal('research-v2', {
      family: 'research',
      stage: 'resource-paused',
      canContinue: true,
    });
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [pausedResearch] });
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      window.closureDesktop;

    useAppStore.setState({
      diWorkbenchMode: 'inquiry',
      diRuns: [],
      diCurrentRunId: null,
      diLoadRuns: vi.fn(async () => {}),
    } as never);

    render(<DeepInquiryWorkbench onSwitchLegacy={vi.fn()} />, { wrapper });
    const stack = await screen.findByTestId('di-enhanced-goal-stack');
    expect(within(stack).getByTestId('enhanced-goal-status-strip')).toHaveAttribute(
      'data-goal-family',
      'research',
    );
  });

  it('[P1-2] SourceUpdatesWorkspace renders persisted content_rating fallback in detail and batch rows', async () => {
    ((window.closureDesktop as any).project = {
      ...((window.closureDesktop as any).project ?? {}),
      ...{
        loadProjectDocument: vi.fn(async () => ({
          novel: {
            chapters: [{ id: 'ch01', title: '第一章', content_rating: persistedR18Tag }],
          },
        })),
      },
    }),
      window.closureDesktop;
    useAppStore.setState({
      sourceUpdatesMode: 'batch',
      sourceUpdatesDetailOpen: true,
      sourceUpdatesChapterId: 'ch01',
      sourceUpdatesTasks: [],
      novelChapters: [
        {
          id: 'ch01',
          title: '第一章',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 'ch01_main', sortOrder: 0, contentFile: 'chapters/ch01.md' }],
        },
      ],
      loadSourceUpdatesRows: vi.fn(async () => {}),
      loadSourceUpdatesTasks: vi.fn(async () => {}),
    } as never);

    render(<SourceUpdatesWorkspace />, { wrapper });
    const badges = await screen.findAllByTestId('content-rating-badge');
    expect(badges.length).toBeGreaterThanOrEqual(2);
    expect(badges[0]).toHaveTextContent('性S3 · 暴V2');
  });

  it('[P1-3] AgentPanel and StatusBar keep all-ages in neutral standby and light up active TVD/Direct on R18 track', () => {
    const openSettingsSection = vi.fn();
    const dualTrackConfig = makeModelConfig({
      enhancedGeneration: {
        executionMode: 'tvd',
        r18TagDirectTrigger: true,
        safetyRefusalFallback: true,
        postGenerationTagging: true,
        taggedRetry: { enabled: false },
        tvdModel: { mode: 'specific', model: { keyId: 'key-direct', modelId: 'uncensored-pro' } },
        evaluator: { keyId: 'key-main', modelId: 'gpt-main' },
        tracks: {
          allAges: {
            manualEnabled: false,
            sexAuto: { enabled: false, threshold: 'S4' },
            violenceAuto: { enabled: false, threshold: 'V3' },
            executionMode: 'tvd',
            postGenerationTagging: false,
            safetyRefusalFallback: true,
          },
          r18: {
            r18TagDirectTrigger: true,
            manualEnabled: false,
            sexAuto: { enabled: false, threshold: 'S4' },
            violenceAuto: { enabled: false, threshold: 'V3' },
            executionMode: 'tvd',
            postGenerationTagging: true,
            safetyRefusalFallback: true,
          },
        },
      } as never,
    });

    // 1) All-ages project (public_serialized): standalone enhanced capsule merged into silent-by-default WorkbenchTaskCapsule; pure helper stays standby.
    useAppStore.setState({
      openSettingsSection,
      loadAgentSkills: vi.fn(async () => {}),
      loadAgentBgTasks: vi.fn(async () => {}),
      loadInterruptedWork: vi.fn(async () => {}),
      projectWritingRulesByPath: {
        [PROJECT_PATH]: { bookDistributionProfile: 'public_serialized' } as never,
      },
      modelConfig: dualTrackConfig,
    } as never);

    expect(deriveEnhancedModeCapsuleState(dualTrackConfig, [], 'all_ages')).toBe('standby');
    const { unmount } = render(<AgentPanel />, { wrapper });
    expect(screen.queryByTestId('agent-enhanced-status-capsule')).toBeNull();
    unmount();

    // Idle all-ages StatusBar must NOT show an armed TVD pill.
    const { unmount: unmountBarAllAges } = render(<StatusBar />, { wrapper });
    expect(screen.queryByTestId('status-bar-enhanced-indicator')).toBeNull();
    unmountBarAllAges();

    // 2) R18 project (adult_native_r18) with TVD track -> deriveEnhancedModeCapsuleState returns tvd; idle AgentPanel & StatusBar stay silent.
    useAppStore.setState({
      projectWritingRulesByPath: {
        [PROJECT_PATH]: { bookDistributionProfile: 'adult_native_r18' } as never,
      },
    } as never);
    expect(deriveEnhancedModeCapsuleState(dualTrackConfig, [], 'r18')).toBe('tvd');
    const { unmount: unmountR18Tvd } = render(<AgentPanel />, { wrapper });
    expect(screen.queryByTestId('agent-enhanced-status-capsule')).toBeNull();
    unmountR18Tvd();

    // Idle StatusBar stays quiet even when R18 track is armed (only shows on active/paused/error)
    const { unmount: unmountBarR18Tvd } = render(<StatusBar />, { wrapper });
    expect(screen.queryByTestId('status-bar-enhanced-indicator')).toBeNull();
    unmountBarR18Tvd();

    // 3) R18 track switched independently to tagged-direct -> R18 derives direct, while all-ages stays standby!
    const r18DirectConfig = makeModelConfig({
      enhancedGeneration: {
        ...dualTrackConfig.enhancedGeneration,
        tracks: {
          ...dualTrackConfig.enhancedGeneration!.tracks,
          r18: {
            ...dualTrackConfig.enhancedGeneration!.tracks!.r18!,
            executionMode: 'tagged-direct',
          },
        },
      } as never,
    });
    expect(deriveEnhancedModeCapsuleState(r18DirectConfig, [], 'all_ages')).toBe('standby');
    expect(deriveEnhancedModeCapsuleState(r18DirectConfig, [], 'r18')).toBe('direct');
    expect(deriveEnhancedModeCapsuleState(makeModelConfig(), [], 'all_ages')).toBe('standby');

    useAppStore.setState({ modelConfig: r18DirectConfig } as never);
    const { unmount: unmountR18Direct } = render(<AgentPanel />, { wrapper });
    expect(screen.queryByTestId('agent-enhanced-status-capsule')).toBeNull();
    unmountR18Direct();

    const { unmount: unmountBarR18Direct } = render(<StatusBar />, { wrapper });
    expect(screen.queryByTestId('status-bar-enhanced-indicator')).toBeNull();
    unmountBarR18Direct();
  });

  it('[P0-3 + P2-1] WorkbenchTaskCapsule routes all 6 goal families accurately and WorkbenchTaskDetails renders linked operation goals', async () => {
    const actions = {
      setActivePage: vi.fn(),
      setWritingView: vi.fn(),
      setAgentExpanded: vi.fn(),
      setAgentPanelOpen: vi.fn(),
      setSelectedChainSessionId: vi.fn(),
      showSourceUpdates: vi.fn(),
      diRequestOpenWorkbench: vi.fn(),
      switchAgentSession: vi.fn(),
      openTaskCapsule: vi.fn(),
      agentSessionId: SESSION_ID,
    };

    navigateToEnhancedGoalWorkspace(makeGoal('w', { family: 'world-extraction' }), actions);
    expect(actions.setActivePage).toHaveBeenLastCalledWith('writing');
    expect(actions.showSourceUpdates).toHaveBeenLastCalledWith('batch');

    navigateToEnhancedGoalWorkspace(makeGoal('s', { family: 'setting-summary' }), actions);
    expect(actions.setAgentPanelOpen).toHaveBeenLastCalledWith(true);
    expect(actions.openTaskCapsule).toHaveBeenCalledTimes(1);

    navigateToEnhancedGoalWorkspace(makeGoal('r', { family: 'research' }), actions);
    expect(actions.setAgentPanelOpen).toHaveBeenLastCalledWith(true);
    expect(actions.diRequestOpenWorkbench).toHaveBeenLastCalledWith({ mode: 'inquiry' });

    // WorkbenchTaskCapsule falls back to sessionId='*' when agentSessionId is null.
    const api = makeMockEnhancedApi();
    const pausedWorld = makeGoal('world-cold', {
      family: 'world-extraction',
      stage: 'resource-paused',
      canContinue: true,
    });
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [pausedWorld] });
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      window.closureDesktop;
    useAppStore.setState({ agentSessionId: null } as never);

    render(
      <WorkbenchTaskCapsule
        locale="zh-CN"
        onInspectChild={vi.fn()}
        onOpenDeepCreative={vi.fn()}
        onShowAll={vi.fn()}
      />,
      { wrapper },
    );
    await waitFor(() =>
      expect(api.resolveGoals).toHaveBeenCalledWith({ projectPath: PROJECT_PATH, sessionId: '*' }),
    );

    // WorkbenchTaskDetails mounts linked enhanced goal section for view.operation.
    const opGoal = makeGoal('op-goal', {
      family: 'chat',
      stage: 'resource-paused',
      canContinue: true,
    });
    api.listGoals.mockResolvedValue({ status: 'available', goals: [opGoal] });
    const mockView = {
      projectPath: PROJECT_PATH,
      workId: 'w1',
      parentSessionId: 'p1',
      sessionId: SESSION_ID,
      conversationId: 'c1',
      operation: opGoal.ref.operation,
      observedAtMs: 1,
      consistency: 'sequential-reads',
      selection: 'current',
      ancestry: [],
      goal: { status: 'unavailable', reason: 'test' },
      boundary: { status: 'unavailable', reason: 'test' },
      current: { status: 'unavailable', reason: 'test' },
      tasks: [],
      unavailableTaskIds: [],
      recovery: { status: 'unavailable', reason: 'test' },
      usage: { status: 'unavailable', reason: 'test' },
    } as unknown as WorkbenchTaskView;

    render(
      <WorkbenchTaskDetails
        locale="zh-CN"
        view={mockView}
        loading={false}
        failed={false}
        onRefresh={vi.fn()}
      />,
      { wrapper },
    );
    await waitFor(() =>
      expect(api.listGoals).toHaveBeenCalledWith({ operation: opGoal.ref.operation }),
    );
    fireEvent.click(screen.getByRole('button', { name: /任务与执行/ }));
    fireEvent.click(screen.getByRole('button', { name: '关联增强生成目标' }));
    expect(screen.getByTestId('enhanced-goal-status-strip')).toBeInTheDocument();
  });

  it('[P2-4] useEnhancedGenerationRuntime stops polling on not-armed & terminal goals and backs off on empty/error', () => {
    expect(
      computeNextEnhancedPollDelayMs(
        { status: 'unavailable', reason: 'not-armed', refs: [] },
        {},
        0,
      ),
    ).toEqual({
      delayMs: null,
      nextIdleAttempts: 0,
    });
    expect(
      computeNextEnhancedPollDelayMs(
        { status: 'unavailable', reason: 'host-unavailable', refs: [] },
        {},
        0,
      ),
    ).toEqual({
      delayMs: null,
      nextIdleAttempts: 0,
    });
    const doneGoal = makeGoal('done-1', {
      completed: true,
      stage: 'normal',
      running: false,
      canContinue: false,
    });
    const doneKey = enhancedRuntimeRefKey(doneGoal.ref);
    expect(
      computeNextEnhancedPollDelayMs(
        { status: 'available', refs: [doneKey] },
        { [doneKey]: { goal: doneGoal, busy: null } },
        0,
      ),
    ).toEqual({ delayMs: null, nextIdleAttempts: 0 });

    // Empty available backs off 10s -> 20s -> 40s -> stop.
    expect(computeNextEnhancedPollDelayMs({ status: 'available', refs: [] }, {}, 0)).toEqual({
      delayMs: 10_000,
      nextIdleAttempts: 1,
    });
    expect(computeNextEnhancedPollDelayMs({ status: 'available', refs: [] }, {}, 1)).toEqual({
      delayMs: 20_000,
      nextIdleAttempts: 2,
    });
    expect(computeNextEnhancedPollDelayMs({ status: 'available', refs: [] }, {}, 2)).toEqual({
      delayMs: 40_000,
      nextIdleAttempts: 3,
    });
    expect(computeNextEnhancedPollDelayMs({ status: 'available', refs: [] }, {}, 3)).toEqual({
      delayMs: null,
      nextIdleAttempts: 3,
    });

    // Error banner renders & triggers retry callback.
    const retry = vi.fn();
    render(<EnhancedRuntimeErrorBanner onRetry={retry} locale="zh-CN" />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('[P2-6] TaskFeedPanel, StatusBar, PrivacySettingsPage, and DiagnosticReportDialog surface lightweight enhanced runtime awareness', async () => {
    const api = makeMockEnhancedApi();
    const pausedGoal = makeGoal('global-1', {
      family: 'write',
      stage: 'resource-paused',
      canContinue: true,
    });
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [pausedGoal] });
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      window.closureDesktop;

    const { unmount: unmountTasks } = render(<TaskFeedPanel />, { wrapper });
    expect(await screen.findByTestId('task-feed-enhanced-row')).toHaveTextContent('写章');
    unmountTasks();

    const { unmount: unmountBar } = render(<StatusBar />, { wrapper });
    const pill = screen.getByTestId('status-bar-enhanced-indicator');
    expect(pill).toHaveAttribute('data-enhanced-status', 'paused');
    expect(pill).toHaveTextContent('增强暂停 (1)');
    unmountBar();

    const t = (key: string) => `[${key}]`;
    expect(formatObservationCode(t, 'enhanced_generation_failed')).toBe(
      '[enhancedRuntime.globalStatus.observabilityCodeEnhanced]',
    );

    useAppStore.setState({
      observabilitySnapshot: {
        connection: 'offline',
        noticeRequired: false,
        preferences: { basicEnabled: false, diagnosticsEnabled: false },
        uploads: [],
        stagedAttachments: [],
        incidents: [],
      } as never,
      reportDialogOpen: true,
    } as never);

    const { unmount: unmountPrivacy } = render(<PrivacySettingsPage t={t} />, { wrapper });
    expect(screen.getByTestId('observability-enhanced-runtime-card')).toBeInTheDocument();
    unmountPrivacy();

    render(<DiagnosticReportDialog />, { wrapper });
    expect(await screen.findByTestId('observability-enhanced-context-note')).toHaveTextContent('1');
  });

  it('[P2 Inline AI] routes tagged-direct primary ref, invokes IPC generateText strictly once (delegating safety fallback to main), and maps terminal refusals', async () => {
    const req = {
      mode: 'rewrite' as const,
      targetText: '原段落',
      from: 0,
      to: 3,
      prefixContext: '',
      suffixContext: '',
    };
    const generateText = vi.fn();
    ((window.closureDesktop as any).models = {
      ...((window.closureDesktop as any).models ?? {}),
      ...{ generateText },
    }),
      window.closureDesktop;

    // 1. Armed tagged-direct mode routes directly to configured directModel in a single IPC call.
    const cfgDirect = makeModelConfig({
      enhancedGeneration: {
        manualEnabled: true,
        executionMode: 'tagged-direct',
        safetyRefusalFallback: true,
        directModel: { keyId: 'key-direct', modelId: 'uncensored-pro' },
        taggedRetry: { enabled: false, models: [] },
        tvdModel: { mode: 'specific', model: { keyId: 'key-direct', modelId: 'uncensored-pro' } },
      } as never,
    });
    generateText.mockResolvedValueOnce({ text: '直出改写段落。' });
    const directText = await requestInlineAiGeneration(req, {
      locale: 'zh-CN',
      modelConfig: cfgDirect,
    });
    expect(directText).toBe('直出改写段落。');
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(generateText.mock.calls[0]?.[0]?.ref).toEqual({
      keyId: 'key-direct',
      modelId: 'uncensored-pro',
    });

    // 2. Normal/TVD mode calls IPC strictly once and accepts backend single-layer safety fallback result.
    const cfgWithFallback = makeModelConfig({
      enhancedGeneration: {
        executionMode: 'tvd',
        safetyRefusalFallback: true,
        directModel: { keyId: 'key-direct', modelId: 'uncensored-pro' },
        taggedRetry: { enabled: false, models: [] },
        tvdModel: { mode: 'specific', model: { keyId: 'key-direct', modelId: 'uncensored-pro' } },
      } as never,
    });
    generateText.mockReset();
    generateText.mockResolvedValueOnce({
      text: '兜底改写后的自然段落。',
      safetyFallbackUsed: true,
    });
    const recoveredText = await requestInlineAiGeneration(req, {
      locale: 'zh-CN',
      modelConfig: cfgWithFallback,
    });
    expect(recoveredText).toBe('兜底改写后的自然段落。');
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(generateText.mock.calls[0]?.[0]?.ref).toEqual({
      keyId: 'key-main',
      modelId: 'gpt-main',
    });

    // 3. Terminal safety refusal does NOT trigger a second renderer retry; maps directly to localized error.
    generateText.mockReset();
    generateText.mockResolvedValueOnce({
      text: '',
      finishReason: 'content_filter',
      safetyFallbackUsed: true,
    });
    await expect(
      requestInlineAiGeneration(req, { locale: 'zh-CN', modelConfig: cfgWithFallback }),
    ).rejects.toThrow(/拒答|兜底|安全/);
    expect(generateText).toHaveBeenCalledTimes(1);

    // 4. Without fallback configured, terminal safety refusal throws friendly localized Chinese message without retry.
    generateText.mockReset();
    generateText.mockRejectedValueOnce(new Error('PROHIBITED_CONTENT'));
    await expect(
      requestInlineAiGeneration(req, { locale: 'zh-CN', modelConfig: makeModelConfig() }),
    ).rejects.toThrow(/内容安全策略拒答|无审查直出模型/);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it('keeps useEnhancedGenerationRuntime goals reference stable across rerenders and unrelated store updates', async () => {
    const api = makeMockEnhancedApi();
    const goalA = makeGoal('stable-a', {
      family: 'chat',
      stage: 'resource-paused',
      canContinue: true,
    });
    const goalB = makeGoal('other-b', {
      ref: {
        operation: {
          projectPath: PROJECT_PATH,
          sessionId: 'other-session',
          originalRequestId: 'req-b',
        },
        goalKey: 'other-b',
      },
      family: 'write',
      stage: 'resource-paused',
      canContinue: true,
    });
    api.resolveGoals.mockImplementation(async (input: { sessionId?: string }) => ({
      status: 'available' as const,
      goals: input.sessionId === SESSION_ID ? [goalA] : [goalB],
    }));
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ ...api },
    }),
      window.closureDesktop;

    const { result, rerender } = renderHook(
      ({ sid }: { sid: string }) =>
        useEnhancedGenerationRuntime({
          kind: 'session',
          projectPath: PROJECT_PATH,
          sessionId: sid,
        }),
      { initialProps: { sid: SESSION_ID } },
    );

    await waitFor(() => expect(result.current.goals).toHaveLength(1));
    const firstGoalsRef = result.current.goals;
    const firstResultRef = result.current;

    // Parent rerender with identical scope must keep exact goals & return object references.
    rerender({ sid: SESSION_ID });
    expect(result.current.goals).toBe(firstGoalsRef);
    expect(result.current).toBe(firstResultRef);

    // Updating an unrelated scope/entry in the same store must NOT invalidate this scope's goals array.
    await act(async () => {
      await useEnhancedGenerationRuntimeStore.getState().refresh({
        kind: 'session',
        projectPath: PROJECT_PATH,
        sessionId: 'other-session',
      });
    });
    expect(result.current.goals).toBe(firstGoalsRef);
    expect(result.current).toBe(firstResultRef);
  });

  it('defines agent.modeSwitchFailed symmetrically in zh-CN and en-US agent.yaml', () => {
    const zhAgent = loadYamlDocument(zhAgentRaw) as Record<string, unknown>;
    const enAgent = loadYamlDocument(enAgentRaw) as Record<string, unknown>;
    expect(flattenKeys(zhAgent)).toEqual(flattenKeys(enAgent));
    const zhText = translate('zh-CN', 'agent.modeSwitchFailed');
    const enText = translate('en-US', 'agent.modeSwitchFailed');
    expect(zhText).not.toBe('agent.modeSwitchFailed');
    expect(enText).not.toBe('agent.modeSwitchFailed');
    expect(zhText.length).toBeGreaterThan(0);
    expect(enText.length).toBeGreaterThan(0);
  });

  it('unused scope key sanity check for wildcard session scope', () => {
    expect(
      enhancedRuntimeScopeKey({ kind: 'session', projectPath: PROJECT_PATH, sessionId: '*' }),
    ).toBe(JSON.stringify(['session', PROJECT_PATH, '*']));
    expect(typeof useEnhancedGenerationRuntime).toBe('function');
  });
});
