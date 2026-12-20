// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  ModelCapabilityProbeProfile,
  UsageDrilldownResponse,
} from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import UsageDrilldownSection from '../src/features/usage/UsageDrilldownSection';
import { computeVerifiedCacheHitRate } from '../src/features/usage/usageFormatters';
import {
  formatCost,
  formatLatency,
  formatTime,
  isEnhancedUsageTaskType,
} from '../src/features/usage/UsageSettingsPage';
import { ModelCapabilityProbeControl } from '../src/features/model-settings/ModelCapabilityProbeControl';
import { ProviderModelList } from '../src/features/model-settings/ProviderModelList';
import { keyToDraft } from '../src/features/model-settings/utils';

const t = (key: string, vars?: Record<string, string | number>) => {
  if (!vars) return key;
  return `${key}:${Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join(',')}`;
};

function makeDrilldownResponse(
  overrides: Partial<UsageDrilldownResponse> = {},
): UsageDrilldownResponse {
  return {
    window: 'last7d',
    cacheSummary: {
      reportedCalls: 4,
      unavailableCalls: 2,
      invalidCalls: 1,
      cacheReadTokens: 2500,
      cacheWriteTokens: 500,
      inputTokens: 10000,
    },
    projects: [
      {
        projectId: 'proj-a',
        projectLabel: 'Book Alpha',
        calls: 5,
        failedCalls: 0,
        inputTokens: 10000,
        outputTokens: 2000,
        thinkingTokens: null,
        cacheReadTokens: 2500,
        cacheWriteTokens: 500,
        totalTokens: 12000,
      },
      {
        projectId: null,
        projectLabel: 'Unattributed',
        calls: 2,
        failedCalls: 0,
        inputTokens: null,
        outputTokens: null,
        thinkingTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        totalTokens: null,
      },
    ],
    chapters: [],
    ...overrides,
  };
}

function makeProfile(
  overrides: Partial<ModelCapabilityProbeProfile> = {},
): ModelCapabilityProbeProfile {
  return {
    profileKey: 'openai-compatible::key-1::gpt-test::api.example.com',
    keyId: 'key-1',
    modelId: 'gpt-test',
    protocol: 'openai-compatible',
    baseUrlHost: 'api.example.com',
    staticOffLegal: true,
    probedAt: '2026-12-20T12:00:00.000Z',
    jsonOutput: 'supported',
    thinkingOff: 'unsupported',
    requestedTokenBudget: 512,
    diagnostics: [],
    ...overrides,
  };
}

describe('UI-3 UsageDrilldownSection and formatters', () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      models: {
        usageDrilldown: vi.fn(async () => makeDrilldownResponse()),
      },
    };
  });

  it('re-exports pure usage formatters from UsageSettingsPage', () => {
    expect(formatCost(0.1234)).toBe('0.1234');
    expect(formatCost(2)).toBe('2');
    expect(formatLatency(420)).toBe('420ms');
    expect(formatLatency(1500)).toBe('1.5s');
    expect(formatTime(new Date(2026, 0, 2, 3, 4).getTime())).toBe('2026-01-02 03:04');
    expect(isEnhancedUsageTaskType('enhanced-decision:plan')).toBe(true);
    expect(isEnhancedUsageTaskType('write')).toBe(false);
  });

  it('never fakes unavailable or null cache hit rates as 0%', () => {
    expect(
      computeVerifiedCacheHitRate({ reportedCalls: 0, cacheReadTokens: 0, inputTokens: 1000 }),
    ).toBeNull();
    expect(
      computeVerifiedCacheHitRate({ reportedCalls: 2, cacheReadTokens: null, inputTokens: 1000 }),
    ).toBeNull();
    expect(
      computeVerifiedCacheHitRate({ reportedCalls: 2, cacheReadTokens: 500, inputTokens: null }),
    ).toBeNull();
    expect(
      computeVerifiedCacheHitRate({ reportedCalls: 2, cacheReadTokens: 0, inputTokens: 1000 }),
    ).toBe('0.0%');
    expect(
      computeVerifiedCacheHitRate({ reportedCalls: 2, cacheReadTokens: 2500, inputTokens: 10000 }),
    ).toBe('25.0%');
  });

  it('renders tri-state cache summary and preserves null token cells', async () => {
    const usageDrilldown = vi.fn(async () => makeDrilldownResponse());
    (
      window as unknown as { closureDesktop: { models: { usageDrilldown: typeof usageDrilldown } } }
    ).closureDesktop.models.usageDrilldown = usageDrilldown;

    render(<UsageDrilldownSection t={t} />);

    const reported = await screen.findByTestId('usage-cache-reported');
    expect(reported.textContent).toContain('25.0%');
    expect(reported.textContent).toContain('2,500');
    expect(reported.textContent).toContain('500');

    expect(screen.getByTestId('usage-cache-unavailable').textContent).toContain('2');
    const invalid = screen.getByTestId('usage-cache-invalid');
    expect(invalid.textContent).toContain('1');
    expect(invalid.className).toContain('usage-cache-card--invalid');

    const projectsTable = screen.getByTestId('usage-drilldown-projects-table');
    const rows = within(projectsTable).getAllByRole('row');
    expect(rows[2]?.textContent).toContain('usagePanel.tokensUnreported');
    expect(within(rows[2]!).queryByRole('button')).toBeNull();
  });

  it('drills into chapters, clears project filter, and switches windows', async () => {
    const usageDrilldown = vi.fn(
      async ({ window: win, projectId }: { window: string; projectId?: string }) =>
        makeDrilldownResponse({
          window: win as UsageDrilldownResponse['window'],
          projectId,
          chapters: projectId
            ? [
                {
                  projectId,
                  chapterId: 'ch-001',
                  calls: 3,
                  failedCalls: 0,
                  inputTokens: 6000,
                  outputTokens: 1200,
                  thinkingTokens: null,
                  cacheReadTokens: 1500,
                  cacheWriteTokens: 300,
                  totalTokens: 7200,
                },
              ]
            : [],
        }),
    );
    (
      window as unknown as { closureDesktop: { models: { usageDrilldown: typeof usageDrilldown } } }
    ).closureDesktop.models.usageDrilldown = usageDrilldown;

    render(<UsageDrilldownSection t={t} />);
    const projBtn = await screen.findByTestId('usage-drilldown-project-proj-a');
    fireEvent.click(projBtn);

    await waitFor(() => {
      expect(usageDrilldown).toHaveBeenCalledWith({ window: 'last7d', projectId: 'proj-a' });
    });
    expect(await screen.findByTestId('usage-drilldown-chapters-table')).toBeInTheDocument();
    expect(screen.getByText('ch-001')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('usage-drilldown-clear-project'));
    await waitFor(() => {
      expect(screen.queryByTestId('usage-drilldown-chapters-table')).toBeNull();
    });

    fireEvent.click(screen.getByRole('radio', { name: 'usagePanel.drilldown.windowAll' }));
    await waitFor(() => {
      expect(usageDrilldown).toHaveBeenCalledWith({ window: 'all' });
    });
  });

  it('renders EmptyState and hides fake 0% when no cache calls are reported', async () => {
    const usageDrilldown = vi.fn(async () =>
      makeDrilldownResponse({
        cacheSummary: {
          reportedCalls: 0,
          unavailableCalls: 0,
          invalidCalls: 0,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          inputTokens: null,
        },
        projects: [],
        chapters: [],
      }),
    );
    (
      window as unknown as { closureDesktop: { models: { usageDrilldown: typeof usageDrilldown } } }
    ).closureDesktop.models.usageDrilldown = usageDrilldown;

    render(<UsageDrilldownSection t={t} />);
    expect(await screen.findByText('usagePanel.drilldown.emptyTitle')).toBeInTheDocument();
    const reported = screen.getByTestId('usage-cache-reported');
    expect(reported.textContent).toContain('usagePanel.drilldown.cacheRateUnavailable');
    expect(reported.textContent).not.toContain('0%');
    expect(reported.textContent).not.toContain('0.0%');
  });
});

describe('UI-4 ModelCapabilityProbeControl and ProviderModelList', () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-real',
        name: 'Real Book',
        path: '/tmp/real-book',
        lastOpened: '',
      },
      creativeFields: {},
    });
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      models: {
        listCapabilityProbes: vi.fn(async () => ({
          schemaVersion: 1,
          updatedAt: '2026-12-20T12:00:00.000Z',
          profiles: {},
        })),
        probeCapabilities: vi.fn(async () => ({ ok: true, profile: makeProfile() })),
      },
    };
  });

  it('disables probe for unsaved draft, 00000 sandbox, CLI, and non-local when localModelOnly is enabled', () => {
    const base = {
      savedKeyId: 'key-1' as string | null,
      dirty: false,
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://api.example.com/v1',
      modelId: 'gpt-test',
      profile: null,
      onProfileUpdated: vi.fn(),
      t,
    };

    const { rerender } = render(<ModelCapabilityProbeControl {...base} dirty />);
    expect(screen.getByTestId('model-capability-probe-btn')).toBeDisabled();
    expect(screen.getByTestId('model-capability-probe-blocked-notice').textContent).toContain(
      'modelRoles.capabilityProbe.saveFirst',
    );

    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: '00000',
          name: 'Showcase',
          path: '/tmp/showcase',
          lastOpened: '',
          isSandboxShowcase: true,
        },
      });
    });
    rerender(<ModelCapabilityProbeControl {...base} />);
    expect(screen.getByTestId('model-capability-probe-btn')).toBeDisabled();
    expect(screen.getByTestId('model-capability-probe-blocked-notice').textContent).toContain(
      'modelRoles.capabilityProbe.sandboxBlocked',
    );

    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'proj-real',
          name: 'Real Book',
          path: '/tmp/real-book',
          lastOpened: '',
        },
      });
      useAppStore.setState({
        creativeFields: { creative_preferences: { localModelOnly: true } },
      });
    });
    rerender(<ModelCapabilityProbeControl {...base} />);
    expect(screen.getByTestId('model-capability-probe-btn')).toBeDisabled();
    expect(
      screen.getByTestId('model-capability-probe-local-notice').getAttribute('data-notice-intent'),
    ).toBe('warning');

    rerender(<ModelCapabilityProbeControl {...base} baseUrl="http://127.0.0.1:11434/v1" />);
    expect(screen.getByTestId('model-capability-probe-btn')).not.toBeDisabled();

    act(() => {
      useAppStore.setState({ creativeFields: {} });
    });
    rerender(<ModelCapabilityProbeControl {...base} protocol="antigravity-cli" />);
    expect(screen.getByTestId('model-capability-probe-btn')).toBeDisabled();
    expect(screen.getByTestId('model-capability-probe-blocked-notice').textContent).toContain(
      'modelRoles.capabilityProbe.unsupportedProtocol',
    );
  });

  it('probes explicitly and sanitizes error responses without leaking secrets', async () => {
    const probeCapabilities = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        code: 'probe-failed',
        message: 'sk-secret-9999 stack trace',
      })
      .mockResolvedValueOnce({ ok: true, profile: makeProfile() });
    (
      window as unknown as {
        closureDesktop: { models: { probeCapabilities: typeof probeCapabilities } };
      }
    ).closureDesktop.models.probeCapabilities = probeCapabilities;

    const onProfileUpdated = vi.fn();
    render(
      <ModelCapabilityProbeControl
        savedKeyId="key-1"
        dirty={false}
        protocol="openai-compatible"
        baseUrl="https://api.example.com/v1"
        modelId="gpt-test"
        profile={null}
        onProfileUpdated={onProfileUpdated}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('model-capability-probe-btn'));
    const err = await screen.findByTestId('model-capability-probe-error');
    expect(err.textContent).toContain('modelRoles.capabilityProbe.errorFailed');
    expect(err.textContent).not.toContain('sk-secret-9999');

    fireEvent.click(screen.getByTestId('model-capability-probe-btn'));
    await waitFor(() => {
      expect(probeCapabilities).toHaveBeenLastCalledWith({
        explicitTrigger: true,
        keyId: 'key-1',
        modelId: 'gpt-test',
      });
      expect(onProfileUpdated).toHaveBeenCalledTimes(1);
    });
  });

  it('fetches listCapabilityProbes once for multiple text models and displays matched badges', async () => {
    const profile = makeProfile({ modelId: 'model-a' });
    const listCapabilityProbes = vi.fn(async () => ({
      schemaVersion: 1,
      updatedAt: '2026-12-20T12:00:00.000Z',
      profiles: { [profile.profileKey]: profile },
    }));
    (
      window as unknown as {
        closureDesktop: { models: { listCapabilityProbes: typeof listCapabilityProbes } };
      }
    ).closureDesktop.models.listCapabilityProbes = listCapabilityProbes;

    const draft = keyToDraft({
      id: 'key-1',
      name: 'Example',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      models: [
        { id: 'model-a', alias: 'Model A', capability: 'text', enabled: true },
        { id: 'model-b', alias: 'Model B', capability: 'text', enabled: true },
        { id: 'img-1', alias: 'Image 1', capability: 'image', enabled: true },
      ],
    });

    render(
      <ProviderModelList
        draft={draft}
        isCli={false}
        refreshing={false}
        refreshError={null}
        notice={null}
        onDismissNotice={vi.fn()}
        onRefresh={vi.fn(async () => {})}
        onUpdateModel={vi.fn()}
        onRemoveModel={vi.fn()}
        savedKeyId="key-1"
        dirty={false}
        t={t}
      />,
    );

    await waitFor(() => {
      expect(listCapabilityProbes).toHaveBeenCalledTimes(1);
    });
    const expandButtons = screen.getAllByRole('button', { expanded: false });
    for (const btn of expandButtons) {
      fireEvent.click(btn);
    }
    expect(screen.getAllByTestId('model-capability-probe-control')).toHaveLength(2);
    expect(screen.getByTestId('model-capability-probe-json-badge').textContent).toContain(
      'modelRoles.capabilityProbe.outcomeSupported',
    );
    expect(screen.getByTestId('model-capability-probe-thinking-badge').textContent).toContain(
      'modelRoles.capabilityProbe.outcomeUnsupported',
    );
  });
});
