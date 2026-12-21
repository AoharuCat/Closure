// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeIncidentCardPayload } from '@closure/shared-contracts';
import { RuntimeIncidentCard } from '../src/features/agent-panel/RuntimeIncidentCard';
import { GatewayClaimUnlockCard } from '../src/features/agent-panel/GatewayClaimUnlockCard';
import { ChildInspectHeader } from '../src/features/agent-panel/BgTaskBar';
import { ChainOutcome } from '../src/features/writing/ChainOutcome';
import { humanizeToolErrorSlug } from '../src/features/agent-panel/toolMeta';
import { renderAgentErrorMessage } from '../src/shared/utils/agentErrorDisplay';
import {
  formatModelTerminalError,
  tryFormatModelTerminalError,
} from '../src/shared/utils/modelRetryDisplay';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  RUNTIME_INCIDENT_CARD_CAP,
} from '../src/shared/store/agentEvents';
import { _seedI18nMessagesForTest, translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import enAgentRaw from '../src/shared/i18n/en-US/agent.yaml?raw';

const PROJECT_PATH = '/proj/runtime-incident-ui';
const OTHER_PROJECT_PATH = '/proj/other-book';
const SESSION_ID = 'sess-main-1';
const initialState = useAppStore.getState();

function seedI18n() {
  _seedI18nMessagesForTest('zh-CN', loadYamlDocument(zhAgentRaw) as Record<string, unknown>);
  _seedI18nMessagesForTest('en-US', loadYamlDocument(enAgentRaw) as Record<string, unknown>);
}

function makeCard(overrides: Partial<RuntimeIncidentCardPayload> = {}): RuntimeIncidentCardPayload {
  return {
    incidentId: 'inc-1',
    projectPath: PROJECT_PATH,
    sessionId: SESSION_ID,
    subsystem: 'deep-inquiry',
    tier: 'D',
    severity: 'error',
    category: 'quota',
    title: 'Fallback title',
    summary: '当前模型网关触发限流，深度推演已暂停。',
    runId: 'run-di-1',
    occurrences: 1,
    artifactProgress: '已完成 4/8 节点（01-plan.md 已落盘）',
    autoResumeState: 'exhausted',
    actions: ['resume_deep_inquiry', 'open_model_settings', 'dismiss'],
    createdAtMs: 1_760_000_000_000,
    ...overrides,
  };
}

function wireActiveSession(overrides: Partial<ReturnType<typeof useAppStore.getState>> = {}) {
  // Set currentProject + projectOpenEpoch together first so projectSubscription's
  // resetAgentForProjectSwitch settles before binding the active session.
  useAppStore.setState({
    ...initialState,
    resolvedLocale: 'zh-CN',
    projectOpenEpoch: 1,
    currentProject: {
      id: 'proj-1',
      name: 'Test Book',
      path: PROJECT_PATH,
    } as ReturnType<typeof useAppStore.getState>['currentProject'],
  });
  useAppStore.setState({
    agentSessionId: SESSION_ID,
    runtimeIncidentCards: [],
    settingsDialogOpen: false,
    settingsSectionTarget: null,
    activePage: 'writing',
    ...overrides,
  });
}

describe('RuntimeIncidentCard behavior & agentEvents state isolation', () => {
  const prevDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;

  beforeEach(() => {
    seedI18n();
    __clearAgentEventTracks();
    useToastStore.setState({ toasts: [] });
    wireActiveSession();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        abort: vi.fn(async () => ({ ok: true })),
        resumeChapterChain: vi.fn(async () => ({ status: 'completed', errors: [] })),
      },
      deepInquiry: {
        controlRun: vi.fn(async () => ({ ok: true, runId: 'run-di-1', status: 'running' })),
      },
      decon: {
        deconStart: vi.fn(async () => ({ ok: true, noop: false })),
      },
    };
  });

  afterEach(() => {
    cleanup();
    __clearAgentEventTracks();
    useAppStore.setState(initialState, true);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
  });

  it('returns null with zero DOM footprint when there are no incident cards (silent-by-default)', () => {
    const { container } = render(<RuntimeIncidentCard />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('runtime-incident-stack')).toBeNull();
  });

  it('renders localized card with artifactProgress, autoResumeState badge and occurrence count upon runtime_incident_card event', () => {
    render(<RuntimeIncidentCard />);
    const card = makeCard({
      occurrences: 3,
      autoResumeState: 'retrying',
    });

    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        projectOpenEpoch: 1,
        card,
      });
    });

    expect(screen.getByTestId('runtime-incident-stack')).toBeTruthy();
    const el = screen.getByTestId('runtime-incident-card');
    expect(el.getAttribute('data-incident-id')).toBe('inc-1');
    expect(el.getAttribute('data-incident-severity')).toBe('error');
    expect(el.textContent).toContain('额度或频率受限');
    expect(el.textContent).toContain('深度推演');
    expect(el.textContent).toContain(card.summary);
    expect(screen.getByTestId('runtime-incident-progress').textContent).toContain(
      '已完成 4/8 节点（01-plan.md 已落盘）',
    );
    expect(screen.getByTestId('runtime-incident-auto-resume-badge').textContent).toBe(
      '已自动拉起续跑',
    );
    expect(screen.getByTestId('runtime-incident-occurrences-badge').textContent).toBe('×3');

    // Switch locale to en-US and verify 10-locale rendering updates cleanly
    act(() => {
      useAppStore.setState({ resolvedLocale: 'en-US' });
    });
    expect(screen.getByTestId('runtime-incident-card').textContent).toContain(
      'Rate or quota limited',
    );
    expect(screen.getByTestId('runtime-incident-auto-resume-badge').textContent).toBe(
      'Auto-resuming',
    );
  });

  it('upserts idempotently by incidentId and runId, and truncates to CAP = 5', () => {
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        projectOpenEpoch: 1,
        card: makeCard({
          incidentId: 'inc-a',
          runId: 'run-shared',
          summary: '第一次失败',
          autoResumeState: 'retrying',
          occurrences: 1,
        }),
      });
      // Same incidentId updates in place
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        projectOpenEpoch: 1,
        card: makeCard({
          incidentId: 'inc-a',
          runId: 'run-shared',
          summary: '自动续跑耗尽',
          autoResumeState: 'exhausted',
          occurrences: 2,
        }),
      });
      // Different incidentId with same runId overwrites idempotently
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        projectOpenEpoch: 1,
        card: makeCard({
          incidentId: 'inc-a-v2',
          runId: 'run-shared',
          summary: '最终状态',
          autoResumeState: 'forbidden',
          occurrences: 3,
        }),
      });
    });

    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(1);
    expect(useAppStore.getState().runtimeIncidentCards[0]).toMatchObject({
      incidentId: 'inc-a-v2',
      summary: '最终状态',
      autoResumeState: 'forbidden',
      occurrences: 3,
    });

    // Push 6 more distinct cards -> total 7 events, capped to latest 5
    act(() => {
      for (let i = 1; i <= 6; i += 1) {
        handleAgentStreamEvent(useAppStore, {
          type: 'runtime_incident_card',
          projectPath: PROJECT_PATH,
          sessionId: SESSION_ID,
          projectOpenEpoch: 1,
          card: makeCard({
            incidentId: `inc-cap-${i}`,
            runId: `run-cap-${i}`,
            summary: `故障 #${i}`,
          }),
        });
      }
    });

    const cards = useAppStore.getState().runtimeIncidentCards;
    expect(cards).toHaveLength(RUNTIME_INCIDENT_CARD_CAP);
    expect(cards.map((c) => c.incidentId)).toEqual([
      'inc-cap-2',
      'inc-cap-3',
      'inc-cap-4',
      'inc-cap-5',
      'inc-cap-6',
    ]);
  });

  it('isolates cards by sessionId, projectPath, and projectOpenEpoch while allowing sessionless project D-tier cards', () => {
    act(() => {
      // Mismatched sessionId -> dropped
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        sessionId: 'sess-other',
        projectOpenEpoch: 1,
        card: makeCard({ incidentId: 'inc-wrong-session', sessionId: 'sess-other' }),
      });
      // Mismatched projectPath -> dropped
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: OTHER_PROJECT_PATH,
        sessionId: SESSION_ID,
        projectOpenEpoch: 1,
        card: makeCard({ incidentId: 'inc-wrong-project', projectPath: OTHER_PROJECT_PATH }),
      });
      // Stale projectOpenEpoch -> dropped
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        projectOpenEpoch: 0,
        card: makeCard({ incidentId: 'inc-stale-epoch' }),
      });
      // Sessionless project-level D-tier card -> accepted
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        projectOpenEpoch: 1,
        card: makeCard({
          incidentId: 'inc-project-d',
          sessionId: undefined,
          subsystem: 'provider',
          category: 'auth',
          actions: ['open_model_settings', 'dismiss'],
        }),
      });
    });

    const cards = useAppStore.getState().runtimeIncidentCards;
    expect(cards).toHaveLength(1);
    expect(cards[0].incidentId).toBe('inc-project-d');
  });

  it('wires dismiss, open_model_settings, open_network_settings, and gates retry_manual to dialogue/provider cards only', () => {
    const onRetryManual = vi.fn();
    useAppStore.setState({
      runtimeIncidentCards: [
        makeCard({
          incidentId: 'inc-act-img',
          subsystem: 'image-studio',
          actions: ['open_model_settings', 'open_network_settings', 'retry_manual', 'dismiss'],
        }),
      ],
    });

    const { container } = render(<RuntimeIncidentCard onRetryManual={onRetryManual} />);

    fireEvent.click(screen.getByTestId('runtime-incident-action-open_model_settings'));
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(useAppStore.getState().settingsSectionTarget?.section).toBe('model');

    fireEvent.click(screen.getByTestId('runtime-incident-action-open_network_settings'));
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(useAppStore.getState().settingsSectionTarget?.section).toBe('research');

    // Non-chat subsystem (image-studio) must NOT resend the last chat message on retry_manual
    fireEvent.click(screen.getByTestId('runtime-incident-action-retry_manual'));
    expect(onRetryManual).not.toHaveBeenCalled();
    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(0);
    expect(useToastStore.getState().toasts.some((item) => item.message.includes('输入框'))).toBe(
      true,
    );
    expect(container.firstChild).toBeNull();

    // Dialogue card DOES invoke onRetryManual
    act(() => {
      useAppStore.setState({
        runtimeIncidentCards: [
          makeCard({
            incidentId: 'inc-act-dialogue',
            subsystem: 'dialogue',
            actions: ['retry_manual', 'dismiss'],
          }),
        ],
      });
    });
    fireEvent.click(screen.getByTestId('runtime-incident-action-retry_manual'));
    expect(onRetryManual).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(0);
    expect(container.firstChild).toBeNull();

    // Test direct dismiss removes card
    act(() => {
      useAppStore.setState({
        runtimeIncidentCards: [makeCard({ incidentId: 'inc-act-2', actions: ['dismiss'] })],
      });
    });
    expect(screen.getByTestId('runtime-incident-card')).toBeTruthy();
    fireEvent.click(screen.getByTestId('runtime-incident-action-dismiss'));
    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(0);
    expect(container.firstChild).toBeNull();
  });

  it('prefers human-readable message over raw error code when resume_decon fails', async () => {
    const deconStartMock = vi.fn(async () => ({
      ok: false,
      error: 'operation-failed',
      message: '拆书队列正忙，请稍后重试',
    }));
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      ...(window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop,
      decon: { deconStart: deconStartMock },
    };
    useAppStore.setState({
      runtimeIncidentCards: [
        makeCard({
          incidentId: 'inc-decon-1',
          subsystem: 'decon',
          runId: 'job-decon-1',
          actions: ['resume_decon', 'dismiss'],
        }),
      ],
    });

    render(<RuntimeIncidentCard />);
    fireEvent.click(screen.getByTestId('runtime-incident-action-resume_decon'));
    await waitFor(() => {
      expect(deconStartMock).toHaveBeenCalledWith({ jobId: 'job-decon-1' });
      expect(screen.getByTestId('runtime-incident-card').textContent).toContain(
        '拆书队列正忙，请稍后重试',
      );
    });
    expect(screen.getByTestId('runtime-incident-card').textContent).not.toContain(
      'operation-failed',
    );
  });

  it('folds consecutive provider + dialogue D-tier cards of the same category into a single card', () => {
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectOpenEpoch: 1,
        card: makeCard({
          incidentId: 'inc-provider-401',
          subsystem: 'provider',
          tier: 'D',
          category: 'auth',
          sessionId: undefined,
          projectPath: undefined,
          runId: undefined,
          summary: 'API Key 鉴权失败',
          occurrences: 1,
          actions: ['open_model_settings', 'dismiss'],
        }),
      });
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        projectOpenEpoch: 1,
        card: makeCard({
          incidentId: 'inc-dialogue-401',
          subsystem: 'dialogue',
          tier: 'D',
          category: 'auth',
          sessionId: SESSION_ID,
          projectPath: PROJECT_PATH,
          runId: undefined,
          summary: '主对话请求鉴权失败（HTTP 401），请检查模型密钥配置。',
          occurrences: 2,
          actions: ['open_model_settings', 'retry_manual', 'dismiss'],
        }),
      });
    });

    const cards = useAppStore.getState().runtimeIncidentCards;
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      category: 'auth',
      sessionId: SESSION_ID,
      projectPath: PROJECT_PATH,
      summary: '主对话请求鉴权失败（HTTP 401），请检查模型密钥配置。',
      occurrences: 2,
      actions: ['open_model_settings', 'retry_manual', 'dismiss'],
    });
  });

  it('invokes deepInquiry controlRun on resume_deep_inquiry and surfaces inline error if backend rejects', async () => {
    const controlRunMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'provider-circuit-open' })
      .mockResolvedValueOnce({ ok: true, runId: 'run-di-1', status: 'running' });
    const diLoadRunsMock = vi.fn(async () => {});
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      ...(window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop,
      deepInquiry: { controlRun: controlRunMock },
    };
    useAppStore.setState({
      diLoadRuns: diLoadRunsMock,
      runtimeIncidentCards: [
        makeCard({
          incidentId: 'inc-di',
          runId: 'run-di-1',
          actions: ['resume_deep_inquiry', 'dismiss'],
        }),
      ],
    });

    render(<RuntimeIncidentCard />);

    // First click fails -> card stays visible and renders inline warning notice
    fireEvent.click(screen.getByTestId('runtime-incident-action-resume_deep_inquiry'));
    await waitFor(() => {
      expect(controlRunMock).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        runId: 'run-di-1',
        action: 'resume',
      });
      expect(screen.getByTestId('runtime-incident-card').textContent).toContain(
        'provider-circuit-open',
      );
    });
    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(1);

    // Second click succeeds -> refreshes runs, shows toast, dismisses card
    fireEvent.click(screen.getByTestId('runtime-incident-action-resume_deep_inquiry'));
    await waitFor(() => {
      expect(controlRunMock).toHaveBeenCalledTimes(2);
      expect(diLoadRunsMock).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(0);
    });
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
  });

  it('invokes onResumeChapterChain fallback when runId is absent and clears cards on resetAgentForProjectSwitch', () => {
    const onResumeChapterChain = vi.fn();
    useAppStore.setState({
      runtimeIncidentCards: [
        makeCard({
          incidentId: 'inc-ch-1',
          subsystem: 'chapter-chain',
          runId: undefined,
          actions: ['resume_chapter_chain', 'dismiss'],
        }),
      ],
    });

    render(<RuntimeIncidentCard onResumeChapterChain={onResumeChapterChain} />);
    fireEvent.click(screen.getByTestId('runtime-incident-action-resume_chapter_chain'));
    expect(onResumeChapterChain).toHaveBeenCalledTimes(1);

    // Project switch wipes runtimeIncidentCards to prevent cross-project leakage
    act(() => {
      useAppStore.getState().resetAgentForProjectSwitch();
    });
    expect(useAppStore.getState().runtimeIncidentCards).toEqual([]);
    expect(screen.queryByTestId('runtime-incident-stack')).toBeNull();
  });

  it('never leaks raw internal slugs across RuntimeIncidentCard, renderAgentErrorMessage, modelRetryDisplay, and toolMeta', () => {
    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const tEn = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    const rawCases = [
      {
        raw: 'cli-native-input-media-not-admitted',
        forbidden: 'cli-native-input-media-not-admitted',
        zhMustNotContain: '自动重试后仍未成功',
        zhMustContain: '中断',
      },
      {
        raw: 'claude-cli-not-authenticated',
        forbidden: 'claude-cli-not-authenticated',
        zhMustContain: 'Claude CLI',
      },
      {
        raw: 'claude-cli-billing-error',
        forbidden: 'claude-cli-billing-error',
        zhMustContain: 'Claude CLI',
      },
      {
        raw: 'cli-acp-location-unsupported',
        forbidden: 'cli-acp-location-unsupported',
        zhMustContain: '代理',
        zhAlsoContain: '节点',
        enMustContain: 'proxy',
      },
      {
        raw: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
        forbidden: 'FAILED_PRECONDITION',
        zhMustContain: '代理',
        zhAlsoContain: '节点',
        enMustContain: 'proxy',
      },
      {
        raw: 'Fallback chain exhausted: [k1/m1] location-unsupported',
        forbidden: 'location-unsupported',
        zhMustContain: '代理',
        zhAlsoContain: '节点',
        enMustContain: 'proxy',
      },
      {
        raw: 'resource-blocked-unknown:mutation:00001',
        forbidden: 'resource-blocked-unknown',
        zhMustContain: '写入锁',
      },
      {
        raw: 'effect-intent-record-failed:resource-blocked-unknown:mutation:00001',
        forbidden: 'effect-intent-record-failed',
        zhMustContain: '写入锁',
      },
    ];

    for (const tc of rawCases) {
      const zh = renderAgentErrorMessage(tc.raw, tZh);
      const en = renderAgentErrorMessage(tc.raw, tEn);
      expect(zh).not.toContain(tc.forbidden);
      expect(en).not.toContain(tc.forbidden);
      expect(zh).toContain(tc.zhMustContain);
      if (tc.zhAlsoContain) expect(zh).toContain(tc.zhAlsoContain);
      if (tc.zhMustNotContain) expect(zh).not.toContain(tc.zhMustNotContain);
      if (tc.enMustContain) expect(en.toLowerCase()).toContain(tc.enMustContain);

      const humanizedZh = humanizeToolErrorSlug(tc.raw, tZh);
      expect(humanizedZh).not.toContain(tc.forbidden);
      expect(humanizedZh).toContain(tc.zhMustContain);
      if (tc.zhAlsoContain) expect(humanizedZh).toContain(tc.zhAlsoContain);
    }
    expect(
      humanizeToolErrorSlug('Fallback chain exhausted: [k1/m1] location-unsupported', tZh),
    ).toBe(tZh('agent.errorAcpLocationUnsupported'));

    // Dedicated location-unsupported retry terminal copy reminds user to check proxy and switch node
    const locTerminalZh = formatModelTerminalError('location-unsupported', tZh);
    const locTerminalEn = formatModelTerminalError('cli-acp-location-unsupported', tEn);
    expect(locTerminalZh).toContain('代理');
    expect(locTerminalZh).toContain('节点');
    expect(locTerminalZh).not.toContain('location-unsupported');
    expect(locTerminalEn.toLowerCase()).toContain('proxy');
    expect(locTerminalEn.toLowerCase()).toContain('node');
    expect(tryFormatModelTerminalError('claude-cli-not-authenticated', tZh)).not.toBeNull();
    expect(tryFormatModelTerminalError('claude-cli-not-authenticated', tZh)).not.toContain(
      'claude-cli-not-authenticated',
    );

    // Stream idle timeout maps to dedicated stalled-output copy (never false network-timeout/proxy blame)
    const rawIdleErr = 'pi one-shot: cli-acp-stream-idle-timeout:post-text:90000ms';
    const idleTerminalZh = formatModelTerminalError(rawIdleErr, tZh);
    const idleTerminalEn = formatModelTerminalError(rawIdleErr, tEn);
    const idleIncidentZh = renderAgentErrorMessage(rawIdleErr, tZh);
    expect(idleTerminalZh).toContain('长时间无响应');
    expect(idleTerminalZh).not.toContain('网络连接多次超时');
    expect(idleTerminalZh).not.toContain('cli-acp-stream-idle-timeout');
    expect(idleIncidentZh).toBe(idleTerminalZh);
    expect(idleTerminalEn.toLowerCase()).toContain('stopped responding');
    expect(idleTerminalEn).not.toContain('cli-acp-stream-idle-timeout');

    // RuntimeIncidentCard renders localized summaries for raw slugs without leaking them
    useAppStore.setState({
      runtimeIncidentCards: rawCases.slice(0, 5).map((tc, idx) =>
        makeCard({
          incidentId: `inc-raw-${idx}`,
          runId: `run-raw-${idx}`,
          summary: tc.raw,
          actions: ['dismiss'],
        }),
      ),
    });
    render(<RuntimeIncidentCard />);
    const stackText = screen.getByTestId('runtime-incident-stack').textContent ?? '';
    for (const tc of rawCases.slice(0, 5)) {
      expect(stackText).not.toContain(tc.forbidden);
    }
    expect(stackText).toContain('代理');
    expect(stackText).toContain('节点');

    // Workbench checkpoint, host closed/shutdown, and arbitrary workbench-* slugs never leak raw English
    const workbenchCases = [
      {
        raw: 'workbench-checkpoint-post-failed',
        expectedKey: 'agent.errorWorkbenchCheckpointPostFailed',
        expectRetryGuard: true,
      },
      {
        raw: 'workbench-checkpoint-pre-failed',
        expectedKey: 'agent.errorWorkbenchCheckpointPreFailed',
        expectRetryGuard: true,
      },
      {
        raw: 'native-project-host-closed',
        expectedKey: 'agent.errorRuntimeStorageClosed',
        expectRetryGuard: true,
      },
      {
        raw: 'pi-dialogue-host-shutdown',
        expectedKey: 'agent.errorRuntimeStorageClosed',
        expectRetryGuard: true,
      },
      {
        raw: 'workbench-foo-bar',
        expectedKey: 'agent.errorNativeDialogueInterrupted',
        expectRetryGuard: false,
      },
    ];
    for (const tc of workbenchCases) {
      const zh = renderAgentErrorMessage(tc.raw, tZh);
      const en = renderAgentErrorMessage(tc.raw, tEn);
      expect(zh).toBe(tZh(tc.expectedKey));
      expect(en).toBe(tEn(tc.expectedKey));
      expect(zh).not.toContain(tc.raw);
      expect(en).not.toContain(tc.raw);
      expect(humanizeToolErrorSlug(tc.raw, tZh)).toBe(zh);
      expect(humanizeToolErrorSlug(tc.raw, tEn)).toBe(en);
      if (tc.expectRetryGuard) {
        const retryZh = tryFormatModelTerminalError(tc.raw, tZh);
        expect(retryZh).not.toBeNull();
        expect(retryZh).not.toContain(tc.raw);
      }
    }
    expect(renderAgentErrorMessage('workbench-ancestor-conversation-cancelled', tZh)).toBe(
      tZh('agent.errorAuthorityRevoked'),
    );
    cleanup();
    useAppStore.setState({
      runtimeIncidentCards: workbenchCases.map((tc, idx) =>
        makeCard({
          incidentId: `inc-wb-${idx}`,
          runId: `run-wb-${idx}`,
          summary: tc.raw,
          actions: ['dismiss'],
        }),
      ),
    });
    render(<RuntimeIncidentCard />);
    const wbStackText = screen.getByTestId('runtime-incident-stack').textContent ?? '';
    for (const tc of workbenchCases) {
      expect(wbStackText).not.toContain(tc.raw);
    }
    expect(wbStackText).toContain(tZh('agent.errorWorkbenchCheckpointPostFailed'));
    expect(wbStackText).toContain(tZh('agent.errorWorkbenchCheckpointPreFailed'));
  });

  it('keeps expanded virtualized user bubbles centered inside the reading column CSS rule', () => {
    const agentPanelCssRaw = fs.readFileSync(
      path.resolve(__dirname, '../src/features/agent-panel/agent-panel.css'),
      'utf8',
    );
    expect(agentPanelCssRaw).toMatch(
      /\.agent-panel--expanded\s+\.agent-messages\s*>\s*\[data-index\]/,
    );
  });

  it('invokes resumeAgentBgTask on resume_bg_task action and supports failed bg task resume in ChildInspectHeader & ChainOutcome', async () => {
    const resumeAgentBgTask = vi.fn(async () => ({ ok: true as const, task: {} as never }));
    const sendAgentMessage = vi.fn(async () => true);
    useAppStore.setState({
      resumeAgentBgTask: resumeAgentBgTask as never,
      sendAgentMessage: sendAgentMessage as never,
      runtimeIncidentCards: [
        makeCard({
          incidentId: 'inc-bg-1',
          subsystem: 'bg-agent',
          category: 'network',
          taskId: 'bg-task-42',
          summary: 'cli-acp-location-unsupported',
          actions: ['resume_bg_task', 'open_network_settings', 'dismiss'],
        }),
      ],
    });

    const { unmount } = render(<RuntimeIncidentCard />);
    const cardText = screen.getByTestId('runtime-incident-card').textContent ?? '';
    expect(cardText).toContain('代理');
    expect(cardText).not.toContain('cli-acp-location-unsupported');
    const resumeBtn = screen.getByTestId('runtime-incident-action-resume_bg_task');
    expect(resumeBtn.textContent).toContain('继续后台任务');
    fireEvent.click(resumeBtn);
    await waitFor(() => {
      expect(resumeAgentBgTask).toHaveBeenCalledWith({
        taskId: 'bg-task-42',
        initiatedBy: 'author',
      });
    });
    unmount();

    // ChildInspectHeader allows resuming failed background tasks and localizes raw proxy error
    useAppStore.setState({
      agentSessionId: 'child-bg-fail',
      agentViewReadonly: true,
      agentViewSessionRole: 'child',
      bgTasksByChildSession: {
        'child-bg-fail': {
          taskId: 'bg-task-99',
          childSessionId: 'child-bg-fail',
          parentSessionId: SESSION_ID,
          role: 'reader-audit-agent',
          projectPath: PROJECT_PATH,
          status: 'failed',
          notify: 'toast',
          error: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
          startedAt: Date.now() - 5000,
          updatedAt: Date.now(),
        },
      },
      resumingBgTaskIds: [],
    });
    const childView = render(<ChildInspectHeader />);
    const errEl = screen.getByTestId('child-inspect-error');
    expect(errEl.textContent).toContain('代理');
    expect(errEl.textContent).not.toContain('FAILED_PRECONDITION');
    const childResumeBtn = childView.container.querySelector('.agent-child-inspect-resume');
    expect(childResumeBtn).not.toBeNull();
    fireEvent.click(childResumeBtn!);
    expect(resumeAgentBgTask).toHaveBeenCalledWith({
      taskId: 'bg-task-99',
      initiatedBy: 'author',
    });
    childView.unmount();

    // ChainOutcome localizes location-unsupported error and exposes retry button on first-node failure
    useAppStore.setState({
      agentSessionId: SESSION_ID,
      agentViewReadonly: false,
      agentViewSessionRole: undefined,
      activeSessionRunning: false,
      sessionSwitching: false,
      agentMessages: [
        {
          id: 'u-write-1',
          role: 'user',
          content: '写第12章',
          timestamp: Date.now(),
        },
      ],
    });
    const chainView = render(
      <ChainOutcome
        sessionId={SESSION_ID}
        run={
          {
            sessionId: SESSION_ID,
            status: 'error',
            resumable: false,
            completedNodes: [],
            currentNodeId: 'brief-compiler-node',
            errorNodeId: 'brief-compiler-node',
            streamNodeId: null,
            streamRole: null,
            streamPhase: null,
            streamText: '',
            streaming: false,
            updatedAt: Date.now(),
          } as never
        }
        timeline={{
          sessionId: SESSION_ID,
          updatedAt: Date.now(),
          entries: [
            {
              nodeId: 'brief-compiler-node',
              seq: 0,
              status: 'error',
              summary: {
                kind: 'line',
                line: '节点失败：FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
              },
              tools: [],
              reasoning: [],
              at: Date.now(),
            },
          ],
        }}
      />,
    );
    expect(chainView.container.textContent).toContain('代理');
    expect(chainView.container.textContent).not.toContain('FAILED_PRECONDITION');
    fireEvent.click(screen.getByTestId('writing-outcome-retry-btn'));
    expect(sendAgentMessage).toHaveBeenCalledWith('写第12章', {
      projectPath: PROJECT_PATH,
      sessionId: SESSION_ID,
      messageId: 'u-write-1',
    });
  });
});

describe('GatewayClaimUnlockCard behavior', () => {
  const prevDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;

  beforeEach(() => {
    seedI18n();
    useToastStore.setState({ toasts: [] });
    wireActiveSession();
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
  });

  it('stays completely silent with zero DOM footprint when there are no blocked claims', async () => {
    const listGatewayClaims = vi.fn(async () => []);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        listGatewayClaims,
        releaseGatewayClaim: vi.fn(async () => ({ ok: true, releasedCount: 0 })),
      },
    };

    const { container } = render(<GatewayClaimUnlockCard />);
    await waitFor(() => {
      expect(listGatewayClaims).toHaveBeenCalledTimes(1);
    });
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('gateway-claim-unlock-stack')).toBeNull();
  });

  it('displays localized tool label and unlocks blocked claim on click, then removes card', async () => {
    const blockedClaim = {
      resourceId: 'mutation:00001',
      toolId: 'configure_writing_style_and_rules',
      holderInvocationId: 'inv-5c291e54',
      updatedAt: '2026-12-06T21:22:56.517+08:00',
      detail: 'unproven-builtin-effect:no-application-evidence:empty-presets',
      effects: ['write'],
    };
    const listGatewayClaims = vi
      .fn()
      .mockResolvedValueOnce([blockedClaim])
      .mockResolvedValueOnce([]);
    const releaseGatewayClaim = vi.fn(async () => ({ ok: true, releasedCount: 1 }));
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { listGatewayClaims, releaseGatewayClaim },
    };

    const { container } = render(<GatewayClaimUnlockCard />);
    await waitFor(() => {
      expect(screen.getByTestId('gateway-claim-unlock-card')).toBeTruthy();
    });

    const cardText = screen.getByTestId('gateway-claim-unlock-card').textContent ?? '';
    expect(cardText).toContain('配置文风与尺度规则');
    expect(cardText).not.toContain('configure_writing_style_and_rules');
    expect(cardText).not.toContain('unproven-builtin-effect');
    expect(cardText).toContain('当前项目全部写入操作');

    fireEvent.click(screen.getByTestId('gateway-claim-unlock-btn'));
    await waitFor(() => {
      expect(releaseGatewayClaim).toHaveBeenCalledWith({
        resourceId: 'mutation:00001',
        reason: 'author-verified-unlock',
      });
      expect(container.firstChild).toBeNull();
    });
    expect(useToastStore.getState().toasts.some((toast) => toast.level === 'success')).toBe(true);
  });

  it('keeps card visible and surfaces localized error when unlock fails', async () => {
    const blockedClaim = {
      resourceId: 'field:relationship_graph',
      toolId: 'relationship_graph_update',
      holderInvocationId: 'inv-99',
      updatedAt: '2026-12-06T21:28:43.385+08:00',
      detail: 'resource-blocked-unknown:field:relationship_graph',
      effects: ['write'],
    };
    const listGatewayClaims = vi.fn(async () => [blockedClaim]);
    const releaseGatewayClaim = vi.fn(async () => ({
      ok: false,
      releasedCount: 0,
      error: 'cli-native-owner-unavailable',
    }));
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { listGatewayClaims, releaseGatewayClaim },
    };

    render(<GatewayClaimUnlockCard />);
    await waitFor(() => {
      expect(screen.getByTestId('gateway-claim-unlock-card')).toBeTruthy();
    });
    expect(screen.getByTestId('gateway-claim-tool-badge').textContent).toBe('更新人物关系图');

    fireEvent.click(screen.getByTestId('gateway-claim-unlock-btn'));
    await waitFor(() => {
      expect(releaseGatewayClaim).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('gateway-claim-unlock-card').textContent).toContain('解锁失败');
    });
    expect(screen.getByTestId('gateway-claim-unlock-card').textContent).not.toContain(
      'cli-native-owner-unavailable',
    );
  });

  it('immediately clears stale claims on project switch before new load settles and ignores old project in-flight unlock', async () => {
    const oldClaim = {
      resourceId: 'field:relationship_graph',
      toolId: 'relationship_graph_update',
      holderInvocationId: 'inv-old',
      updatedAt: '2026-12-06T21:22:56.517+08:00',
      detail: 'resource-blocked-unknown:field:relationship_graph',
      effects: ['write'],
    };
    let resolveNewProjectList: (items: unknown[]) => void = () => {};
    let resolveOldUnlock: (res: { ok: boolean; releasedCount: number }) => void = () => {};
    const listGatewayClaims = vi
      .fn()
      .mockResolvedValueOnce([oldClaim])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNewProjectList = resolve;
          }),
      );
    const releaseGatewayClaim = vi.fn(
      () =>
        new Promise<{ ok: boolean; releasedCount: number }>((resolve) => {
          resolveOldUnlock = resolve;
        }),
    );
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { listGatewayClaims, releaseGatewayClaim },
    };

    const { container } = render(<GatewayClaimUnlockCard />);
    await waitFor(() => {
      expect(screen.getByTestId('gateway-claim-unlock-card')).toBeTruthy();
    });

    // Start unlock in project A, then immediately switch to project B while unlock & new list are pending
    fireEvent.click(screen.getByTestId('gateway-claim-unlock-btn'));
    expect(releaseGatewayClaim).toHaveBeenCalledTimes(1);

    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p2', name: 'Other', path: OTHER_PROJECT_PATH } as never,
        projectOpenEpoch: 2,
      });
    });

    // Stale claim from project A MUST disappear immediately (never briefly clickable in project B)
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('gateway-claim-unlock-card')).toBeNull();

    // Even when old project's unlock resolves later, it must NOT toast or mutate project B state
    await act(async () => {
      resolveOldUnlock({ ok: true, releasedCount: 1 });
      await Promise.resolve();
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);

    await act(async () => {
      resolveNewProjectList([]);
      await Promise.resolve();
    });
    expect(container.firstChild).toBeNull();
  });

  it('keeps same-project in-flight unlock alive across blocked messages, prevents double-click re-entry, and drops stale list responses', async () => {
    const claim = {
      resourceId: 'file:settings/writing-rules.json',
      toolId: 'configure_writing_style_and_rules',
      holderInvocationId: 'inv-same',
      updatedAt: '2026-12-06T21:22:56.517+08:00',
      detail: 'resource-blocked-unknown:file:settings/writing-rules.json',
      effects: ['write'],
    };
    let resolveStaleMidFlightList: (items: unknown[]) => void = () => {};
    let resolveUnlock: (res: { ok: boolean; releasedCount: number }) => void = () => {};
    const listGatewayClaims = vi
      .fn()
      .mockResolvedValueOnce([claim])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleMidFlightList = resolve;
          }),
      )
      .mockResolvedValueOnce([]);
    const releaseGatewayClaim = vi.fn(
      () =>
        new Promise<{ ok: boolean; releasedCount: number }>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { listGatewayClaims, releaseGatewayClaim },
    };

    const { container } = render(<GatewayClaimUnlockCard />);
    await waitFor(() => {
      expect(screen.getByTestId('gateway-claim-unlock-card')).toBeTruthy();
    });

    // Double click rapidly before React re-renders: unlockInFlightRef ensures single IPC call
    const btn = screen.getByTestId('gateway-claim-unlock-btn');
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(releaseGatewayClaim).toHaveBeenCalledTimes(1);

    // Same-project new blocked message arrives while unlock is in flight -> triggers 2nd listGatewayClaims
    act(() => {
      useAppStore.setState({
        agentError: 'resource-blocked-unknown:file:settings/writing-rules.json',
      });
    });
    await waitFor(() => {
      expect(listGatewayClaims).toHaveBeenCalledTimes(2);
    });

    // Unlock finishes and refreshes cleanly -> removes card and shows success toast
    await act(async () => {
      resolveUnlock({ ok: true, releasedCount: 1 });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(container.firstChild).toBeNull();
    });
    expect(useToastStore.getState().toasts.some((toast) => toast.level === 'success')).toBe(true);

    // Stale 2nd listGatewayClaims (started before unlock resolved) finally resolves with old claim -> MUST be ignored!
    await act(async () => {
      resolveStaleMidFlightList([claim]);
      await Promise.resolve();
    });
    expect(container.firstChild).toBeNull();
  });
});
