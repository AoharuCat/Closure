import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NarrativeReadUsage } from '@closure/shared-contracts';
import {
  NarrativeReadHeaderBadges,
  NarrativeReadUsageDetail,
  NarrativeTurnReadSummaryView,
} from '../src/features/agent-panel/NarrativeReadUsageView';
import type { TurnNarrativeReadSummary } from '../src/features/agent-panel/narrativeReadUsage';
import { useAppStore } from '../src/shared/store/appStore';

function buildIndexRequiredUsage(): NarrativeReadUsage {
  return {
    version: 1,
    kind: 'story',
    status: 'partial',
    actualTime: 'qualified',
    sdk: {
      state: 'index-required',
      reason: 'scope-not-indexed',
    },
    sourceCount: 3,
    assertionCount: 5,
    gaps: [],
  };
}

describe('NarrativeReadUsageView one-click SDK/NWM index action', () => {
  beforeEach(() => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      settingsDialogOpen: false,
      settingsSectionTarget: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders [data-narrative-sdk-open-index-action] in header badges & detail when sdkSummary.mode === index-required and opens kb-index settings', () => {
    const scrollIntoView = vi.fn();
    const anchor = document.createElement('div');
    anchor.id = 'kb-index-sdk-nwm-section';
    anchor.scrollIntoView = scrollIntoView;
    document.body.appendChild(anchor);

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const usage = buildIndexRequiredUsage();
    const { container } = render(
      <div>
        <NarrativeReadHeaderBadges extracted={{ kind: 'valid', usage }} />
        <NarrativeReadUsageDetail usage={usage} toolName="query_story" />
      </div>,
    );

    const actions = container.querySelectorAll('[data-narrative-sdk-open-index-action]');
    expect(actions.length).toBe(2);
    expect(actions[0]?.textContent).toContain('前往一键建图');

    fireEvent.click(actions[0] as HTMLButtonElement);
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(useAppStore.getState().settingsSectionTarget?.section).toBe('kb-index');
    expect(useAppStore.getState().settingsSectionTarget?.anchor).toBe('kb-index-sdk-nwm-section');
    expect(scrollIntoView).toHaveBeenCalled();

    anchor.remove();
  });

  it('renders [data-narrative-turn-sdk-open-index-action] in turn summary when degraded state is index-required', () => {
    const usage = buildIndexRequiredUsage();
    const summary: TurnNarrativeReadSummary = {
      turnId: 'turn-1',
      targetMessageId: 'msg-1',
      attachTargetKind: 'assistant-message',
      state: 'partial',
      evidenceDelivery: 'delivered',
      reads: [
        {
          messageId: 'tool-1',
          toolName: 'query_story',
          usage,
          tone: 'partial',
          sdkSummary: { mode: 'index-required', reason: 'scope-not-indexed' },
        },
      ],
      failedReads: [],
      legacyReads: [],
      pendingToolNames: [],
      canceledToolNames: [],
      kinds: ['story'],
      sdkOverview: {
        mode: 'degraded',
        state: 'index-required',
        reasons: ['scope-not-indexed'],
      },
      actualTimeOverview: 'qualified',
      establishedSources: { count: 3, hasUnestablished: false, anyEstablished: true },
      establishedAssertions: { count: 5, hasUnestablished: false, anyEstablished: true },
      totalGapCount: 0,
      hasExpandableDetails: true,
    };

    const { container } = render(<NarrativeTurnReadSummaryView summary={summary} />);
    const btn = container.querySelector('[data-narrative-turn-sdk-open-index-action]');
    expect(btn).not.toBeNull();

    fireEvent.click(btn as HTMLButtonElement);
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(useAppStore.getState().settingsSectionTarget?.section).toBe('kb-index');
  });
});
