import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EnhancedGenerationGoalProjection,
  EnhancedGenerationRuntimeSnapshot,
  ModelConfig,
} from '@closure/shared-contracts';
import { OPEN_WORKBENCH_TASK_CAPSULE_EVENT } from '../src/shared/components/enhanced';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { ComposerModelMenu } from '../src/features/agent-panel/composer/ComposerModelMenu';
import { useAppStore } from '../src/shared/store/appStore';
import { useEnhancedGenerationRuntimeStore } from '../src/shared/store/enhancedGenerationRuntimeStore';
import { translate } from '../src/shared/i18n/useI18n';

const PROJECT_PATH = 'C:/fixture/composer-statusbar-contract';
const SESSION_ID = 'sess-composer-statusbar';

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

const TEST_MODEL_CONFIG: ModelConfig = {
  version: 2,
  keys: [
    {
      id: 'k-claude',
      name: 'Claude',
      provider: 'anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      models: ['claude-sonnet-4-6-20250929'],
      enabled: true,
    },
  ],
  activeModel: { keyId: 'k-claude', modelId: 'claude-sonnet-4-6-20250929' },
  taskModels: {
    dialogue: {
      keyId: 'k-claude',
      modelId: 'claude-sonnet-4-6-20250929',
    },
  },
} as unknown as ModelConfig;

describe('Composer model trigger & StatusBar layout/routing contract (Phase 1)', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      currentProject: {
        path: PROJECT_PATH,
        projectId: 'p-composer-statusbar',
        name: 'Layout Contract',
        type: 'novel',
      },
      resolvedLocale: 'zh-CN',
      agentSessionId: SESSION_ID,
      agentPanelOpen: false,
      activePage: 'overview',
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders StatusBar enhanced pill as Fluent Button and routes setting-summary clicks to AgentPanel + WorkbenchTaskCapsule instead of dead-end SettingPage', async () => {
    const pausedSummaryGoal: EnhancedGenerationGoalProjection = {
      ref: {
        goalKey: 'goal:setting-summary-1',
        operation: {
          originalRequestId: 'req-ss-1',
          projectPath: PROJECT_PATH,
          sessionId: SESSION_ID,
        },
      },
      family: 'setting-summary',
      stage: 'resource-paused',
      running: false,
      completed: false,
      canContinue: true,
      canCancel: true,
      publication: 'not-started',
      reasonCode: 'yield',
      revision: 1,
      updatedAt: '2026-12-13T00:00:00.000Z',
    } as EnhancedGenerationGoalProjection;

    const snapshot: EnhancedGenerationRuntimeSnapshot = {
      status: 'available',
      goals: [pausedSummaryGoal],
    };
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      git: {
        isRepo: vi.fn(async () => false),
      },
    };
    useEnhancedGenerationRuntimeStore.setState({
      entries: {
        'ss-1': {
          goal: pausedSummaryGoal,
          busy: null,
          error: null,
        } as never,
      },
      snapshots: {
        [PROJECT_PATH]: snapshot as never,
      },
    });

    const capsuleOpened = vi.fn();
    window.addEventListener(OPEN_WORKBENCH_TASK_CAPSULE_EVENT, capsuleOpened);
    try {
      render(<StatusBar />, { wrapper });
      const indicator = await screen.findByTestId('status-bar-enhanced-indicator');
      expect(indicator).toHaveClass('fui-Button');

      fireEvent.click(indicator);
      await waitFor(() => {
        expect(useAppStore.getState().agentPanelOpen).toBe(true);
      });
      expect(useAppStore.getState().activePage).toBe('overview');
      expect(capsuleOpened).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(OPEN_WORKBENCH_TASK_CAPSULE_EVENT, capsuleOpened);
      useEnhancedGenerationRuntimeStore.setState({ entries: {}, snapshots: {} });
    }
  });

  it('retries errored enhanced runtime snapshots on click instead of opening settings', async () => {
    const scopeKey = JSON.stringify(['session', PROJECT_PATH, SESSION_ID]);
    const refreshSpy = vi
      .spyOn(useEnhancedGenerationRuntimeStore.getState(), 'refresh')
      .mockResolvedValue(undefined);
    const openSettingsSpy = vi.spyOn(useAppStore.getState(), 'openSettingsSection');
    useAppStore.setState({
      currentProject: { path: PROJECT_PATH, name: 'Test Project' } as never,
      agentSessionId: SESSION_ID,
    });
    useEnhancedGenerationRuntimeStore.setState({
      entries: {},
      snapshots: { [scopeKey]: { status: 'error', error: 'read-failed', refs: [] } },
    });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      git: { isRepo: vi.fn(async () => false) },
    };
    try {
      render(<StatusBar />, { wrapper });
      const indicator = await screen.findByTestId('status-bar-enhanced-indicator');
      expect(indicator).toHaveAttribute('data-enhanced-status', 'error');
      fireEvent.click(indicator);
      expect(refreshSpy).toHaveBeenCalledWith({
        kind: 'session',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      });
      expect(openSettingsSpy).not.toHaveBeenCalled();
    } finally {
      refreshSpy.mockRestore();
      openSettingsSpy.mockRestore();
      useEnhancedGenerationRuntimeStore.setState({ entries: {}, snapshots: {} });
    }
  });

  it('renders ComposerModelMenu trigger as Fluent Button and uses natural assistant name in placeholder across locales', () => {
    const t = (key: string, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params);
    render(
      <ComposerModelMenu
        modelConfig={TEST_MODEL_CONFIG}
        agentMessages={[]}
        disabled={false}
        onSetModelConfig={vi.fn()}
        onLoadModelConfig={vi.fn()}
        onOpenSettingsPresets={vi.fn()}
        onNewConversation={vi.fn()}
        t={t}
      />,
      { wrapper },
    );

    const trigger = screen.getByRole('button', { name: /对话模型与预设/ });
    expect(trigger).toHaveClass('fui-Button', 'composer-model-trigger');

    expect(translate('zh-CN', 'agent.placeholder')).toContain('可露希尔');
    expect(translate('zh-CN', 'agent.placeholder')).not.toContain('Agent');
    expect(translate('en-US', 'agent.placeholder')).toContain('Closure');
    expect(translate('en-US', 'agent.placeholder')).not.toMatch(/\bagent\b/i);
  });
});
