// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import {
  __clearAgentRunPhases,
  beginSessionRunPhase,
  noteSessionRunActivity,
  readSessionRunPhaseSnapshot,
  recordSessionRunPhase,
  STREAM_STALL_EXTENDED_MS,
  STREAM_STALL_MS,
  STREAM_STALL_PROSE_MS,
} from '../src/shared/store/agentRunPhaseTracker';
import {
  __clearAgentStreamBuffers,
  bufferStreamDelta,
  readAgentStreamSummarySnapshot,
} from '../src/shared/store/agentStreamBuffer';
import { useAppStore } from '../src/shared/store/appStore';
import { useKbIndexStore } from '../src/shared/store/kbIndexStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import { Step2ModelConnect } from '../src/features/onboarding/steps/Step2ModelConnect';
import type { GuideReadinessItem } from '../src/features/onboarding/readiness';
import { KbIndexSettingsPage } from '../src/features/kb-index/KbIndexSettingsPage';
import { CreativePhilosophySection } from '../src/features/overview/CreativePhilosophySection';
import { presetHubApi } from '../src/shared/api/presetHubApi';

const tZh = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params);

function makeReadinessMap(
  entries: Array<[string, GuideReadinessItem['state']]>,
): ReadonlyMap<string, GuideReadinessItem> {
  const map = new Map<string, GuideReadinessItem>();
  for (const [id, state] of entries) {
    map.set(id, { id, state } as GuideReadinessItem);
  }
  return map;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
  __clearAgentRunPhases();
  __clearAgentStreamBuffers();
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agentSessionId: 'sess-ux',
    agentMessages: [],
    currentProject: {
      projectId: 'p-ux',
      name: 'UX Test',
      path: 'C:/tmp/ux-test',
      type: 'novel',
    },
    modelConfig: { keys: [], taskModels: {} },
  } as never);
});

afterEach(() => {
  cleanup();
  __clearAgentRunPhases();
  __clearAgentStreamBuffers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('BUG-005 phase-aware stall watchdog thresholds & instant recovery', () => {
  it('uses 180s for tool_running and reasoning phases, 90s for prose idle, and clears stalled on activity', () => {
    beginSessionRunPhase('s-tool', { reset: true });
    recordSessionRunPhase('s-tool', {
      phase: 'tool_running',
      detailKey: 'tool_call',
      toolName: 'search_craft',
      startedAtMs: Date.now(),
    });
    vi.advanceTimersByTime(STREAM_STALL_MS + 10_000);
    expect(readSessionRunPhaseSnapshot('s-tool').stalled).toBe(false);
    vi.advanceTimersByTime(STREAM_STALL_EXTENDED_MS - STREAM_STALL_MS - 11_000);
    expect(readSessionRunPhaseSnapshot('s-tool').stalled).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(readSessionRunPhaseSnapshot('s-tool').stalled).toBe(true);
    noteSessionRunActivity('s-tool', { channel: 'tool' });
    expect(readSessionRunPhaseSnapshot('s-tool').stalled).toBe(false);

    // Reasoning buffer stays healthy past 60s and stalls only at 180s.
    useAppStore.setState({ agentSessionId: 's-reason' });
    beginSessionRunPhase('s-reason', { reset: true });
    bufferStreamDelta(useAppStore, 's-reason', 'm-r1', 'reasoning', '思考中…');
    vi.advanceTimersByTime(STREAM_STALL_PROSE_MS);
    expect(readSessionRunPhaseSnapshot('s-reason').stalled).toBe(false);
    expect(readAgentStreamSummarySnapshot('s-reason').stalled).toBe(false);
    vi.advanceTimersByTime(STREAM_STALL_EXTENDED_MS - STREAM_STALL_PROSE_MS);
    expect(readAgentStreamSummarySnapshot('s-reason').stalled).toBe(true);
    bufferStreamDelta(useAppStore, 's-reason', 'm-r1', 'reasoning', '继续思考');
    expect(readAgentStreamSummarySnapshot('s-reason').stalled).toBe(false);

    // Prose idle keeps 90s threshold after text delta.
    useAppStore.setState({ agentSessionId: 's-prose' });
    beginSessionRunPhase('s-prose', { reset: true });
    bufferStreamDelta(useAppStore, 's-prose', 'm-t1', 'text', '正文开头');
    vi.advanceTimersByTime(STREAM_STALL_MS);
    expect(readSessionRunPhaseSnapshot('s-prose').stalled).toBe(false);
    vi.advanceTimersByTime(STREAM_STALL_PROSE_MS - STREAM_STALL_MS);
    expect(readSessionRunPhaseSnapshot('s-prose').stalled).toBe(true);
    noteSessionRunActivity('s-prose', { channel: 'text' });
    expect(readSessionRunPhaseSnapshot('s-prose').stalled).toBe(false);
  });
});

describe('UX-003 Step2ModelConnect ready contradiction & consistent CLI button borders', () => {
  it('hides localDecisionNotice when a writing model is ready and keeps Antigravity/Claude buttons secondary', () => {
    const readyMap = makeReadinessMap([
      ['localLlama', 'ready'],
      ['antigravity', 'ready'],
      ['claude', 'unconfigured'],
    ]);
    const { rerender } = render(
      <Step2ModelConnect t={tZh} byId={readyMap} onOpenSettings={vi.fn()} onRefresh={vi.fn()} />,
    );
    expect(screen.queryByTestId('onboarding-local-decision-notice')).toBeNull();
    const agyBtn = document.querySelector('[data-provider-card="antigravity"]');
    const claudeBtn = document.querySelector('[data-provider-card="claude"]');
    expect(agyBtn).not.toBeNull();
    expect(claudeBtn).not.toBeNull();
    expect(agyBtn?.className).toBe(claudeBtn?.className);

    const onlyLocalMap = makeReadinessMap([
      ['localLlama', 'ready'],
      ['antigravity', 'unconfigured'],
      ['claude', 'unconfigured'],
    ]);
    rerender(
      <Step2ModelConnect
        t={tZh}
        byId={onlyLocalMap}
        onOpenSettings={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByTestId('onboarding-local-decision-notice')).not.toBeNull();
  });
});

describe('UX-004 KbIndexSettingsPage shows indexed / total while craft indexing lags behind', () => {
  it('renders 37 / 39 instead of bare 37 when overview total exceeds indexed count', async () => {
    vi.useRealTimers();
    vi.spyOn(presetHubApi, 'isCraftKbAvailable').mockReturnValue(true);
    vi.spyOn(presetHubApi, 'isPresetHubAvailable').mockReturnValue(false);
    vi.spyOn(presetHubApi, 'listDocs').mockResolvedValue({
      docs: Array.from({ length: 39 }, (_, i) => ({
        id: `g-${i}`,
        source: 'bundled',
      })) as never,
      overlayCount: 0,
    } as never);
    useKbIndexStore.setState({
      indexStatus: {
        embeddingConfiguredModelId: 'embed-m',
        craft: { count: 37, pending: 2, model: 'embed-m', degraded: false },
        story: {
          projectId: null,
          projectAssets: 0,
          assetCards: 0,
          settingMd: 0,
          chapterChunks: 0,
          chapterSummaries: 0,
          pending: 0,
          model: null,
          degraded: false,
        },
      },
      indexLoading: false,
      indexError: null,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => {}),
    } as never);

    render(<KbIndexSettingsPage t={tZh} />);
    await waitFor(() => {
      expect(screen.getByText('37 / 39')).not.toBeNull();
    });
  });
});

describe('UX-008 CreativePhilosophySection summary school badge contrast class', () => {
  it('applies high-contrast overview-philosophy-summary-school class to the second capsule', () => {
    render(
      <CreativePhilosophySection
        philosophy={{
          archetypes: ['plot_drive'],
          characterDesignSchools: ['daily_bond_charm'],
        }}
        isSandboxShowcase={false}
        resolvedLocale="zh-CN"
        onChange={vi.fn()}
      />,
    );
    const schoolBadge = screen.getByTestId('philosophy-summary-schools');
    expect(schoolBadge.classList.contains('overview-philosophy-summary-school')).toBe(true);
  });
});

describe('UX-015 chapterDerivationSlice reExtractChapter emits warning toast on partial/incomplete axes', () => {
  it('shows warning toast and keeps stale state when incompleteAxes or worldWriteErrors are returned', async () => {
    vi.useRealTimers();
    const reExtractMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, incompleteAxes: ['world', 'promises'] })
      .mockResolvedValueOnce({ ok: true, stats: { worldWriteErrors: 1 } })
      .mockResolvedValueOnce({ ok: true });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      chapter: {
        reExtractChapter: reExtractMock,
        chapterDerivationStatus: vi.fn(async () => ({ ok: true, entries: [] })),
      },
    };

    useAppStore.setState({
      chapterDerivationByChapter: {
        'ch-1': { chapterId: 'ch-1', synopsisStale: true, stale: true, summaryPresent: false },
      },
      staleChapters: [{ chapterId: 'ch-1', title: 'Ch1', reasons: ['edited'] }],
    } as never);

    await act(async () => useAppStore.getState().reExtractChapterDerivation('ch-1'));
    expect(useToastStore.getState().toasts.at(-1)?.level).toBe('warning');
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe(
      tZh('writing.derivation.partial', { count: 2 }),
    );
    expect(useAppStore.getState().staleChapters).toHaveLength(1);

    await act(async () => useAppStore.getState().reExtractChapterDerivation('ch-1'));
    expect(useToastStore.getState().toasts.at(-1)?.level).toBe('warning');
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe(
      tZh('writing.derivation.partial', { count: 1 }),
    );

    await act(async () => useAppStore.getState().reExtractChapterDerivation('ch-1'));
    expect(useToastStore.getState().toasts.at(-1)?.level).toBe('success');
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe(tZh('writing.derivation.done'));
    expect(useAppStore.getState().staleChapters).toHaveLength(0);
  });
});
