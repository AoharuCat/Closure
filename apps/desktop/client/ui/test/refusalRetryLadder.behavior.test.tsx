import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../src/shared/i18n/useI18n';
import { RefusalRetryLadderCard } from '../src/features/model-settings/RefusalRetryLadderCard';
import {
  formatModelRetryReason,
  formatModelRetryStatusMessage,
  formatModelTerminalError,
} from '../src/shared/utils/modelRetryDisplay';
import { handleAgentStreamEvent, type AgentDispatchState } from '../src/shared/store/agentEvents';
import { bufferStreamDelta, purgeSessionStreams } from '../src/shared/store/agentStreamBuffer';
import { useAppStore } from '../src/shared/store/appStore';
import { useTavernCompatStore } from '../src/shared/store/tavernCompatStore';
import { resolveTavernTrackConfig } from '@closure/shared-contracts';
import { createDefaultTavernBinding } from '../src/features/tavern-compat/tavernCompatConstants';
import type { AgentMessage } from '../src/shared/api/agent';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function createMiniStore(initialMessages: AgentMessage[]) {
  let state: AgentDispatchState = {
    agentSessionId: 'sess-1',
    currentProject: {
      projectId: 'p1',
      name: 'Book',
      path: '/books/b1',
      createdAt: '',
      updatedAt: '',
    },
    projectOpenEpoch: 1,
    resolvedLocale: 'zh-CN',
    modelConfig: { keys: [] },
    agentMessages: initialMessages,
    agentRunStates: { 'sess-1': { phase: 'running' } },
    activeSessionRunning: true,
    agentError: null,
    modelRetryBySession: {},
    setAgentRunState: (sid, patch) => {
      state = {
        ...state,
        agentRunStates: {
          ...state.agentRunStates,
          [sid]: { ...(state.agentRunStates[sid] ?? { phase: 'idle' }), ...patch },
        },
      };
    },
  } as unknown as AgentDispatchState;

  return {
    getState: () => state,
    setState: (
      partial:
        | Partial<AgentDispatchState>
        | ((s: AgentDispatchState) => Partial<AgentDispatchState>),
    ) => {
      const next = typeof partial === 'function' ? partial(state) : partial;
      state = { ...state, ...next };
    },
  };
}

describe('RefusalRetryLadderCard & refusal stream/rollback handling', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders 3-tier ladder with L1/L2/L3 controls, missing direct warning, and sandbox readonly guard', () => {
    useAppStore.setState({ currentProject: null, resolvedLocale: 'zh-CN' });
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      presets: [
        {
          id: 'p-jb',
          name: 'Preset JB',
          sha256: 'a'.repeat(64),
          importedAt: '2026-12-01T00:00:00Z',
          itemCount: 3,
        },
      ],
      globalBinding: {
        ...createDefaultTavernBinding(),
        tracks: {
          allAges: {
            ...resolveTavernTrackConfig(createDefaultTavernBinding(), 'all_ages'),
            enabled: true,
            activePresetId: 'p-jb',
          },
          r18: resolveTavernTrackConfig(createDefaultTavernBinding(), 'r18'),
        },
      },
      editingScope: 'global',
    });

    const onToggle = vi.fn();
    const onL1 = vi.fn();
    const onL3 = vi.fn();

    const { rerender } = render(
      <RefusalRetryLadderCard
        t={tZh}
        track="all_ages"
        executionMode="tavern-compat"
        safetyRefusalFallback
        refusalSameModelRetries={1}
        effectiveEscalationFallback="tagged-direct"
        hasValidDirectTarget={false}
        isSandboxShowcase={false}
        onToggleSafetyFallback={onToggle}
        onSameModelRetriesChange={onL1}
        onEscalationFallbackChange={onL3}
      />,
    );

    expect(screen.getByTestId('refusal-l2-status-badge')).toHaveTextContent('Preset JB');
    expect(screen.getByTestId('refusal-l3-missing-direct-notice')).toBeTruthy();

    fireEvent.change(screen.getByTestId('refusal-l1-retries-select'), { target: { value: '2' } });
    expect(onL1).toHaveBeenCalledWith(2);

    fireEvent.change(screen.getByTestId('tavern-escalation-fallback-select'), {
      target: { value: 'none' },
    });
    expect(onL3).toHaveBeenCalledWith('none');

    // Sandbox showcase disables all controls.
    rerender(
      <RefusalRetryLadderCard
        t={tZh}
        track="all_ages"
        executionMode="tagged-direct"
        safetyRefusalFallback
        refusalSameModelRetries={1}
        effectiveEscalationFallback="none"
        hasValidDirectTarget
        isSandboxShowcase
        onToggleSafetyFallback={onToggle}
        onSameModelRetriesChange={onL1}
        onEscalationFallbackChange={onL3}
      />,
    );
    expect(
      screen.getByRole('switch', { name: tZh('modelRoles.refusalLadderTitle') }),
    ).toBeDisabled();
    expect(screen.getByTestId('refusal-l1-retries-select')).toBeDisabled();
    expect(screen.getByTestId('tavern-escalation-fallback-select')).toBeDisabled();
    expect(screen.getByTestId('refusal-l2-status-badge')).toHaveTextContent('自动跳过');

    // Locked module or all-ages project R18 tab shows skipped instead of enabled.
    useTavernCompatStore.setState({ moduleUnlocked: false });
    rerender(
      <RefusalRetryLadderCard
        t={tZh}
        track="all_ages"
        executionMode="tavern-compat"
        safetyRefusalFallback
        refusalSameModelRetries={1}
        effectiveEscalationFallback="none"
        hasValidDirectTarget
        isSandboxShowcase={false}
        onToggleSafetyFallback={onToggle}
        onSameModelRetriesChange={onL1}
        onEscalationFallbackChange={onL3}
      />,
    );
    expect(screen.getByTestId('refusal-l2-status-badge')).toHaveTextContent('自动跳过');

    useAppStore.setState({
      currentProject: {
        projectId: 'p-aa',
        name: 'All Ages',
        path: '/books/aa',
        createdAt: '',
        updatedAt: '',
      },
    });
    useTavernCompatStore.setState({ moduleUnlocked: true });
    rerender(
      <RefusalRetryLadderCard
        t={tZh}
        track="r18"
        executionMode="tavern-compat"
        safetyRefusalFallback
        refusalSameModelRetries={1}
        effectiveEscalationFallback="none"
        hasValidDirectTarget
        isSandboxShowcase={false}
        projectPermitsR18={false}
        onToggleSafetyFallback={onToggle}
        onSameModelRetriesChange={onL1}
        onEscalationFallbackChange={onL3}
      />,
    );
    expect(screen.getByTestId('refusal-l2-status-badge')).toHaveTextContent('自动跳过');
  });

  it('formats all 4 refusal retry codes and rollback preserved-write copy without connection jargon', () => {
    for (const code of [
      'refusal-l1-same-model',
      'refusal-l2-tavern-preset',
      'refusal-l3-fallback-model',
      'refusal-turn-rollback',
    ] as const) {
      expect(formatModelRetryReason(code, tZh)).not.toContain('agent.modelRetry');
      expect(formatModelTerminalError(code, tZh)).not.toContain('agent.modelRetry');
    }

    const l1Msg = formatModelRetryStatusMessage(
      {
        attempt: 1,
        maxRetries: 2,
        delayMs: 0,
        nextRetryAt: 0,
        reasonCode: 'refusal-l1-same-model',
      },
      0,
      tZh,
    );
    expect(l1Msg).toContain('安全拦截');
    expect(l1Msg).not.toContain('模型连接波动');

    const rollbackPreservedMsg = formatModelRetryStatusMessage(
      {
        attempt: 1,
        maxRetries: 1,
        delayMs: 0,
        nextRetryAt: 0,
        reasonCode: 'refusal-turn-rollback',
        detail: 'write_chapter',
      },
      0,
      tZh,
    );
    expect(rollbackPreservedMsg).toContain('write_chapter');
    expect(rollbackPreservedMsg).toContain('已保留');
  });

  it('clears streaming draft on stream_replaced and removes only rolled-back entries on turn_rollback', () => {
    const keptWrite: AgentMessage = {
      id: 'm-write',
      nativeEntryId: 'entry-write',
      role: 'assistant',
      content: 'saved chapter write',
      createdAt: 1,
    };
    const droppedRead: AgentMessage = {
      id: 'm-read',
      nativeEntryId: 'entry-read',
      role: 'assistant',
      content: 'readonly refusal tail',
      createdAt: 2,
    };
    const store = createMiniStore([keptWrite, droppedRead]);

    try {
      bufferStreamDelta(store, 'sess-1', 'm-stream-1', 'text', '抱歉，我无法');
      expect(store.getState().agentMessages.some((m) => m.id === 'm-stream-1')).toBe(true);

      handleAgentStreamEvent(store, {
        type: 'stream_replaced',
        sessionId: 'sess-1',
        projectPath: '/books/b1',
        data: {
          messageId: 'm-stream-1',
          stage: 'l1-same-model',
          reason: 'soft-refusal',
          attempt: 1,
          maxAttempts: 2,
        },
      });
      expect(store.getState().agentMessages.some((m) => m.id === 'm-stream-1')).toBe(false);
      expect(store.getState().modelRetryBySession?.['sess-1']?.reasonCode).toBe(
        'refusal-l1-same-model',
      );

      handleAgentStreamEvent(store, {
        type: 'turn_rollback',
        sessionId: 'sess-1',
        projectPath: '/books/b1',
        data: {
          rollbackEntryIds: ['entry-read'],
          mode: 'post-write-tail',
          preservedWriteTools: ['write_chapter'],
          nextStage: 'l2-tavern',
        },
      });
      expect(store.getState().agentMessages.map((m) => m.id)).toEqual(['m-write']);
      expect(store.getState().modelRetryBySession?.['sess-1']?.reasonCode).toBe(
        'refusal-turn-rollback',
      );
      expect(store.getState().modelRetryBySession?.['sess-1']?.detail).toBe('write_chapter');
    } finally {
      purgeSessionStreams(store, 'sess-1');
    }
  });
});
