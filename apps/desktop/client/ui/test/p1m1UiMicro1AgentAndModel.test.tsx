import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { create } from 'zustand';
import type { ModelConfig } from '@closure/shared-contracts';

const agentApiMocks = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  fetchAgentSession: vi.fn(),
  setAgentSessionMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionBehaviorMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionCreationMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionParticipationGear: vi.fn(async () => ({ ok: true })),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true, deleted: [id] })),
  listAgentSessions: vi.fn(async () => []),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
  abortAgentRun: vi.fn(async () => true),
  listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
  listInterruptedWork: vi.fn(async () => ({ items: [] })),
  recoverInterruptedWork: vi.fn(async () => ({
    ok: true,
    resumedIds: [],
    dismissedIds: [],
    failed: [],
  })),
}));

const generationMocks = vi.hoisted(() => ({
  loadRemoteModels: vi.fn(),
}));

const cocreationMocks = vi.hoisted(() => ({
  hasSteeringAndOverlayBridge: vi.fn(() => true),
  listPendingSteering: vi.fn(),
  enqueueSteering: vi.fn(),
  hasSafeRenameAndUndoBridge: vi.fn(() => true),
  listTurnWriteJournals: vi.fn(),
  executeTurnReverseUndo: vi.fn(),
}));

vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return { ...actual, ...agentApiMocks };
});
vi.mock('../src/shared/api/generation', () => generationMocks);
vi.mock('../src/shared/api/cocreationKernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/cocreationKernel')>();
  return { ...actual, ...cocreationMocks };
});

import { handleAgentStreamEvent, __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import { TurnReverseUndoAction } from '../src/features/cocreation/TurnReverseUndoAction';
import { ComposerSpeedMeter } from '../src/features/agent-panel/composer/ComposerSpeedMeter';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import {
  deriveGuideReadiness,
  isReadyTextModelKey,
  type GuideOwners,
} from '../src/features/onboarding/readiness';
import { deriveModelReadinessSummary } from '../src/features/onboarding/steps/Step2ModelConnect';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type AgentSliceTestState = AgentSessionSlice & {
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  fieldMetadata: Record<string, { version: number } | undefined>;
  resolvedLocale: string;
  setPendingToolConfirm: ReturnType<typeof vi.fn>;
  pushPendingDiff: ReturnType<typeof vi.fn>;
  setPausedReview: ReturnType<typeof vi.fn>;
  setPendingPatch: ReturnType<typeof vi.fn>;
  clearSessionPending: ReturnType<typeof vi.fn>;
};

const useAgentTestStore = create<AgentSliceTestState>()((...args) => ({
  currentProject: null,
  activeChapterId: null,
  fieldMetadata: {},
  resolvedLocale: 'zh-CN',
  setPendingToolConfirm: vi.fn(),
  pushPendingDiff: vi.fn(),
  setPausedReview: vi.fn(),
  setPendingPatch: vi.fn(),
  clearSessionPending: vi.fn(),
  ...createAgentSessionSlice(...args),
}));

describe('P1M1 UI Micro Batch 1 — Agent & Model fixes (#1-#8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __clearAgentEventTracks();
    useToastStore.setState({ toasts: [] });
    (window as any).closureDesktop = {
      agent: { abortAgentRun: vi.fn(async () => true) },
      models: { listRemoteModels: generationMocks.loadRemoteModels },
    };
    useAgentTestStore.setState({
      currentProject: { path: '/book-a' },
      agentSessionId: 'sess-1',
      agentMessages: [],
      agentSessions: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      agentSessionStatus: 'idle',
      pendingAttachments: [],
      runOutcomeBySession: {},
    });
    _seedI18nMessagesForTest('zh-CN', {
      settings: {
        unsavedHint: '有未保存的更改',
        missingUrlOrKey: '请先填写接口地址与 API 密钥。',
        refreshFailed: '获取模型列表失败',
        modelSaveRejected: '保存失败',
      },
      agent: {
        composerSpeedCalibratedTitle: '{rate} tok/s ({tokens} tokens / {seconds}s)',
        composerSpeedEstimatedTitle: '~{rate} tok/s',
      },
      cocreation: {
        common: { cancel: '取消', actionFailed: '操作失败' },
        steering: {
          ariaLabel: '运行中插话',
          title: '运行中插话',
          boundaryReady: '就绪',
          boundaryBusy: '忙碌',
          pendingCount: '{count} 条排队',
          placeholder: '输入插话',
          send: '发送',
          toast: { enqueued: '已入队 #{seq}' },
        },
        turnUndo: {
          button: '撤销本轮 ({count})',
          tooltip: '撤销本轮 {count} 项写盘',
          confirmTitle: '确认撤销',
          confirmMessage: '撤销 {count} 项',
          confirmAction: '撤销',
          toast: {
            allRestored: '已还原 {count}',
            partialWithSkips: '{restored}/{skipped}',
            failed: '{count}',
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('[#1 D1 #4] error event missing data wrapper never throws and clears activeSessionRunning', () => {
    useAgentTestStore.setState({ activeSessionRunning: true, agentSessionStatus: 'running' });
    useAgentTestStore
      .getState()
      .setAgentRunState('sess-1', { phase: 'running', projectPath: '/book-a' });

    expect(() =>
      handleAgentStreamEvent(
        useAgentTestStore as any,
        {
          type: 'error',
          sessionId: 'sess-1',
          projectPath: '/book-a',
          error: 'chapter-chain-recovery-failed',
        } as any,
      ),
    ).not.toThrow();

    const s = useAgentTestStore.getState();
    expect(s.activeSessionRunning).toBe(false);
    expect(s.agentError).toBe('chapter-chain-recovery-failed');
    expect(s.agentRunStates['sess-1']?.phase).toBe('error');
    expect(s.agentSessionStatus).toBe('error');
  });

  it('[#2 D1 #6] old Turn 1 .then() and .catch() do not overwrite active Turn 2 after fast cancel + resend', async () => {
    const turn1 = deferred<{ status: string }>();
    const turn2 = deferred<{ status: string }>();
    agentApiMocks.streamAgentMessage
      .mockReturnValueOnce(turn1.promise)
      .mockReturnValueOnce(turn2.promise);
    agentApiMocks.fetchAgentSession.mockResolvedValue(null);

    await useAgentTestStore.getState().sendAgentMessage('first prompt');
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('running');

    useAgentTestStore.getState().cancelAgent();
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('idle');

    await useAgentTestStore.getState().sendAgentMessage('second prompt');
    useAgentTestStore.setState({ activeSessionRunning: true });
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('running');

    // Old Turn 1 resolves late -> must NOT clobber Turn 2
    turn1.resolve({ status: 'aborted' });
    await Promise.resolve();
    await Promise.resolve();
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('running');
    expect(useAgentTestStore.getState().activeSessionRunning).toBe(true);

    // Now test late rejection path too
    const turn3 = deferred<{ status: string }>();
    const turn4 = deferred<{ status: string }>();
    agentApiMocks.streamAgentMessage
      .mockReturnValueOnce(turn3.promise)
      .mockReturnValueOnce(turn4.promise);
    useAgentTestStore.getState().cancelAgent();
    await useAgentTestStore.getState().sendAgentMessage('third prompt');
    useAgentTestStore.getState().cancelAgent();
    await useAgentTestStore.getState().sendAgentMessage('fourth prompt');
    useAgentTestStore.setState({ activeSessionRunning: true, agentError: null });

    turn3.reject(new Error('old-turn-aborted'));
    await Promise.resolve();
    await Promise.resolve();
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('running');
    expect(useAgentTestStore.getState().activeSessionRunning).toBe(true);
    expect(useAgentTestStore.getState().agentError).toBeNull();

    turn2.resolve({ status: 'completed' });
    turn4.resolve({ status: 'completed' });
    await Promise.resolve();
  });

  it('[#2 P1 review] mid-turn activity update does not block .then/.catch settlement, and terminal stream event is preserved', async () => {
    const turnA = deferred<{ status: string }>();
    const turnB = deferred<{ status: string }>();
    const turnC = deferred<{ status: string }>();
    agentApiMocks.streamAgentMessage
      .mockReturnValueOnce(turnA.promise)
      .mockReturnValueOnce(turnB.promise)
      .mockReturnValueOnce(turnC.promise);

    // 1) Activity update mid-turn, then IPC rejects -> .catch must still clear running & surface error
    await useAgentTestStore.getState().sendAgentMessage('activity then error');
    useAgentTestStore.setState({ activeSessionRunning: true, agentError: null });
    useAgentTestStore.getState().setAgentRunState('sess-1', { activity: 'chain-node-done' });
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('running');

    turnA.reject(new Error('ipc-crashed-after-activity'));
    await Promise.resolve();
    await Promise.resolve();
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('error');
    expect(useAgentTestStore.getState().activeSessionRunning).toBe(false);
    expect(useAgentTestStore.getState().agentError).toBe('ipc-crashed-after-activity');

    // 2) Activity update mid-turn, then IPC resolves without stream done event -> .then must settle to idle
    await useAgentTestStore.getState().sendAgentMessage('activity then resolve');
    useAgentTestStore.setState({ activeSessionRunning: true, agentError: null });
    useAgentTestStore.getState().setAgentRunState('sess-1', { activity: 'child-bg-update' });
    turnB.resolve({ status: 'completed' });
    await Promise.resolve();
    await Promise.resolve();
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('idle');
    expect(useAgentTestStore.getState().activeSessionRunning).toBe(false);

    // 3) Terminal error event arrived before .then -> .then must NOT overwrite 'error' phase back to 'idle'
    await useAgentTestStore.getState().sendAgentMessage('stream error before resolve');
    useAgentTestStore.setState({ activeSessionRunning: true });
    useAgentTestStore
      .getState()
      .setAgentRunState('sess-1', { phase: 'error', activity: undefined });
    turnC.resolve({ status: 'completed' });
    await Promise.resolve();
    await Promise.resolve();
    expect(useAgentTestStore.getState().agentRunStates['sess-1']?.phase).toBe('error');
    expect(useAgentTestStore.getState().activeSessionRunning).toBe(false);
  });

  it('[#3 D1 #13 & #5 D1 #8] switchAgentSession preserves usage, timing, and turnRequestId for ComposerSpeedMeter and Undo', async () => {
    agentApiMocks.fetchAgentSession.mockResolvedValue({
      id: 'sess-hist',
      status: 'idle',
      permissionMode: 'execution',
      messages: [
        { id: 'u1', role: 'user', content: 'hi', createdAt: 1000 },
        {
          id: 'a1',
          nativeEntryId: '42',
          turnRequestId: 'req-turn-uuid-99',
          role: 'assistant',
          content: 'done',
          usage: { completionTokens: 200, totalTokens: 500 },
          timing: { ttftMs: 120, durationMs: 2120, streamDurationMs: 2000 },
          createdAt: 2000,
        },
      ],
    });

    await useAgentTestStore.getState().switchAgentSession('sess-hist');
    const msgs = useAgentTestStore.getState().agentMessages;
    expect(msgs[1]?.turnRequestId).toBe('req-turn-uuid-99');
    expect(msgs[1]?.usage).toEqual({ completionTokens: 200, totalTokens: 500 });
    expect(msgs[1]?.timing).toEqual({ ttftMs: 120, durationMs: 2120, streamDurationMs: 2000 });

    render(<ComposerSpeedMeter sessionId="sess-hist" agentMessages={msgs} t={(k) => k} />);
    expect(screen.getByText('100 tok/s')).toBeInTheDocument();
  });

  it('[#5 D1 #8] agentEvents propagates turnRequestId and TurnReverseUndoAction queries with real turnRequestId', async () => {
    handleAgentStreamEvent(
      useAgentTestStore as any,
      {
        type: 'assistant',
        sessionId: 'sess-1',
        projectPath: '/book-a',
        data: {
          id: 'msg-1',
          nativeEntryId: '17',
          turnRequestId: 'turn:sess-1:req-777',
          content: 'updated chapter',
        },
      } as any,
    );

    const msg = useAgentTestStore.getState().agentMessages[0];
    expect(msg?.turnRequestId).toBe('turn:sess-1:req-777');

    cocreationMocks.listTurnWriteJournals.mockResolvedValue({
      entries: [{ entryId: 'e1', targetPath: 'chapters/ch1.md', existedBefore: true }],
    });

    render(
      <FluentProvider theme={webLightTheme}>
        <TurnReverseUndoAction
          projectPath="/book-a"
          sessionId="sess-1"
          turnId={msg.turnRequestId ?? msg.nativeEntryId ?? msg.id}
        />
      </FluentProvider>,
    );

    await waitFor(() => {
      expect(cocreationMocks.listTurnWriteJournals).toHaveBeenCalledWith({
        projectPath: '/book-a',
        sessionId: 'sess-1',
        turnId: 'turn:sess-1:req-777',
      });
    });
    expect(
      await screen.findByTestId('turn-reverse-undo-btn-turn:sess-1:req-777'),
    ).toBeInTheDocument();
  });

  it('[#6 D2 #8 & #7 D2 #9] useModelLibrary rolls back modelConfig on save/delete failure and forwards unsaved draft params + BASE_URL_CHANGED toast', async () => {
    const initialConfig: ModelConfig = {
      keys: [
        {
          id: 'k-existing',
          name: 'OpenAI Relay',
          protocol: 'openai-compatible',
          baseUrl: 'https://old.example.com/v1',
          apiKey: '',
          verifySsl: false,
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    };
    useAppStore.setState({ modelConfig: initialConfig, appendOutputEntry: vi.fn() } as any);

    const failingSetModelConfig = vi.fn(async (next: ModelConfig) => {
      useAppStore.setState({ modelConfig: next });
      throw new Error('disk-write-denied');
    });

    const t = (key: string) => key;
    const { result } = renderHook(() =>
      useModelLibrary({ modelConfig: initialConfig, setModelConfig: failingSetModelConfig, t }),
    );

    act(() => {
      result.current.selectKey(initialConfig.keys[0]!);
    });
    act(() => {
      result.current.updateDraft({
        name: 'Renamed Relay',
        protocol: 'anthropic-compatible',
        baseUrl: 'https://new.example.com/v1',
        verifySsl: true,
        customHeaders: [{ name: 'X-Custom', value: 'v1' }],
      });
    });

    // #7: refreshModels on existing key without re-entering apiKey passes unsaved draft fields
    generationMocks.loadRemoteModels.mockRejectedValueOnce(
      new Error('BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY'),
    );
    await act(async () => {
      await result.current.refreshModels();
    });
    expect(generationMocks.loadRemoteModels).toHaveBeenCalledWith({
      keyId: 'k-existing',
      protocol: 'anthropic-compatible',
      baseUrl: 'https://new.example.com/v1',
      customHeaders: { 'X-Custom': 'v1' },
      verifySsl: true,
    });
    expect(result.current.refreshError).toContain('settings.missingUrlOrKey');
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (toast) => toast.level === 'error' && toast.message.includes('settings.refreshFailed'),
        ),
    ).toBe(true);

    // #6: applyDraft failure rolls back Zustand modelConfig to initialConfig
    let ok = true;
    await act(async () => {
      ok = await result.current.applyDraft();
    });
    expect(ok).toBe(false);
    expect(useAppStore.getState().modelConfig).toBe(initialConfig);

    // #6: confirmDelete failure also rolls back Zustand modelConfig to initialConfig
    act(() => {
      result.current.requestDelete('k-existing');
    });
    await act(async () => {
      await result.current.confirmDelete();
    });
    expect(useAppStore.getState().modelConfig).toBe(initialConfig);
  });

  it('[#8 D2 #10] onboarding readiness requires real enabled non-decision text model and real connected+authorized ChatGPT', () => {
    const baseOwners = (): GuideOwners => ({
      models: { state: 'available', value: { keys: [] } },
      projects: { state: 'available', value: 0 },
      chatGPT: {
        state: 'available',
        value: {
          connections: [],
          planNoticeRequired: true,
          catalog: { status: 'idle', models: [] },
        },
      },
      embedding: { state: 'unavailable' },
      reranker: { state: 'unavailable' },
      localLlama: { state: 'unavailable' },
      parser: { state: 'unavailable' },
      images: { state: 'available', value: [] },
    });

    const nonTextConfig: ModelConfig = {
      keys: [
        {
          id: 'decision-or',
          name: 'OpenRouter Decision',
          protocol: 'openai-compatible',
          decision: { backend: 'openrouter', endpoint: 'https://openrouter.ai/api/v1' } as any,
          models: [{ id: 'judge', alias: 'Judge', capability: 'text', enabled: true }],
        },
        {
          id: 'img-only',
          name: 'NovelAI',
          protocol: 'openai-compatible',
          models: [{ id: 'nai-4', alias: 'NAI 4', capability: 'image', enabled: true }],
        },
        {
          id: 'disabled-text',
          name: 'Disabled OpenAI',
          protocol: 'openai-compatible',
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: false }],
        },
      ],
    };

    expect(nonTextConfig.keys.some(isReadyTextModelKey)).toBe(false);

    const disconnectedChatGpt = baseOwners();
    disconnectedChatGpt.models = { state: 'available', value: nonTextConfig };
    disconnectedChatGpt.chatGPT = {
      state: 'available',
      value: {
        selectedConnectionId: undefined,
        connections: [
          { connectionId: 'c1', label: 'old', status: 'disconnected', plan: 'authorized' } as any,
          {
            connectionId: 'c2',
            label: 'unauth',
            status: 'connected',
            plan: 'not-authorized',
          } as any,
        ],
        planNoticeRequired: false,
        catalog: { status: 'idle', models: [] },
      },
    };
    const rows = deriveGuideReadiness(disconnectedChatGpt);
    expect(rows.find((r) => r.id === 'api')?.state).toBe('unconfigured');
    expect(rows.find((r) => r.id === 'chatGPT')?.state).toBe('unconfigured');

    const summary = deriveModelReadinessSummary(new Map(rows.map((r) => [r.id, r])), nonTextConfig);
    expect(summary.isApiReady).toBe(false);
    expect(summary.isChatGptReady).toBe(false);
    expect(summary.ready).toBe(false);

    // Valid text key + valid connected & authorized ChatGPT -> both ready
    const readyConfig: ModelConfig = {
      keys: [
        {
          id: 'real-api',
          name: 'Real API',
          protocol: 'openai-compatible',
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    };
    const readyInput = baseOwners();
    readyInput.models = { state: 'available', value: readyConfig };
    readyInput.chatGPT = {
      state: 'available',
      value: {
        selectedConnectionId: undefined,
        connections: [
          { connectionId: 'c-ok', label: 'ok', status: 'connected', plan: 'authorized' } as any,
        ],
        planNoticeRequired: false,
        catalog: { status: 'idle', models: [] },
      },
    };
    const readyRows = deriveGuideReadiness(readyInput);
    expect(readyRows.find((r) => r.id === 'api')?.state).toBe('configured');
    expect(readyRows.find((r) => r.id === 'chatGPT')?.state).toBe('configured');
    const readySummary = deriveModelReadinessSummary(
      new Map(readyRows.map((r) => [r.id, r])),
      readyConfig,
    );
    expect(readySummary.isApiReady).toBe(true);
    expect(readySummary.isChatGptReady).toBe(true);
    expect(readySummary.ready).toBe(true);
  });
});
