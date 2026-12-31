// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  capturePreTurnStaleChain,
  clearPreTurnStaleChain,
  isPreTurnStaleChainRun,
} from '../src/shared/store/agentSessionHelpers';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import {
  resolveWritingSidebarLayout,
  runFocusShortcutAction,
} from '../src/widgets/layout/workspaceLayoutModel';
import {
  applyInlineReviewReplacement,
  isPausedInPlanningStage,
  isStaleHistoricalChainIssue,
  isSuppressedOwnChainRun,
  resolveOpenChapterSyncState,
} from '../src/features/writing/writingDirectorTypes';
import {
  clampDockedDirectorWidth,
  deriveWritingLayoutSnapshot,
  deriveWritingStages,
  resolveWorkbenchDockedBeside,
  resolveWritingBaselineWidth,
  resolveWritingLayoutTier,
  useAuxDrawerEscapeClose,
} from '../src/features/writing/writingLayoutPolicy';

describe('Wave #28-B: writing sidebar & director layout coordination', () => {
  it('temporarily narrows the nav rail at 1440-1599px when the global workbench opens without mutating prefs', () => {
    const res1440 = resolveWritingSidebarLayout(1440, true, false, 260, true, 380, null, null);
    expect(res1440.layout.navWidth).toBe(48);
    expect(res1440.layout.singleSurface).toBe(false);
    // Net WritingPage width at 1440px: 1440 - 48 - 380 = 1012 (Tier 2 with chapter sidebar!).
    expect(1440 - res1440.layout.navWidth - res1440.layout.agentWidth).toBeGreaterThanOrEqual(946);

    // Explicit user override (navigationExpanded = true) is respected.
    const manualWide = resolveWritingSidebarLayout(1440, true, false, 260, true, 380, null, true);
    expect(manualWide.layout.navWidth).toBe(184);

    // Outside 1440-1599px (e.g. 1640px) keeps auto-wide rail when tree is closed.
    const wide1640 = resolveWritingSidebarLayout(1640, true, false, 260, true, 380, null, null);
    expect(wide1640.layout.navWidth).toBe(184);

    // Focus mode always narrows the rail in derived layout only.
    const focused = resolveWritingSidebarLayout(
      1700,
      true,
      false,
      260,
      false,
      380,
      null,
      true,
      true,
    );
    expect(focused.layout.navWidth).toBe(48);
  });

  it('enforces symmetric 16px hysteresis across Tier 3 / Tier 2 / Tier 1 boundaries', () => {
    expect(resolveWritingLayoutTier(1120, null)).toBe(3);
    expect(resolveWritingLayoutTier(1119, null)).toBe(2);
    expect(resolveWritingLayoutTier(920, null)).toBe(2);
    expect(resolveWritingLayoutTier(919, null)).toBe(1);

    // Tier 3 holds down to 1104px, leaves at 1103px.
    expect(resolveWritingLayoutTier(1104, 3)).toBe(3);
    expect(resolveWritingLayoutTier(1103, 3)).toBe(2);

    // Tier 2 holds up to 1135px and down to 904px.
    expect(resolveWritingLayoutTier(1135, 2)).toBe(2);
    expect(resolveWritingLayoutTier(1136, 2)).toBe(3);
    expect(resolveWritingLayoutTier(904, 2)).toBe(2);
    expect(resolveWritingLayoutTier(903, 2)).toBe(1);

    // Tier 1 holds up to 935px, releases to Tier 2 at 936px (or Tier 3 at 1136px).
    expect(resolveWritingLayoutTier(935, 1)).toBe(1);
    expect(resolveWritingLayoutTier(936, 1)).toBe(2);
    expect(resolveWritingLayoutTier(1136, 1)).toBe(3);

    // Idempotent fixed points.
    for (const w of [820, 910, 930, 1000, 1110, 1130, 1300]) {
      const first = resolveWritingLayoutTier(w, null);
      expect(resolveWritingLayoutTier(w, first)).toBe(first);
    }
  });

  it('guarantees center prose net width >= 520px across Tier 3 widths when clamping director width', () => {
    for (const hostW of [1104, 1120, 1200, 1280, 1440, 1680]) {
      for (const preferred of [260, 300, 360, 420, 500]) {
        const clamped = clampDockedDirectorWidth(preferred, hostW, 196);
        const centerW = hostW - 196 - clamped - 16;
        expect(clamped).toBeGreaterThanOrEqual(300);
        expect(clamped).toBeLessThanOrEqual(420);
        expect(centerW).toBeGreaterThanOrEqual(520);
      }
    }
  });

  it('keeps userPref and autoParked orthogonal without force-opening manually closed panels', () => {
    // Open by user in Tier 3 -> auto-parked in Tier 2 -> seamlessly restored in Tier 3.
    const tier2Parked = deriveWritingLayoutSnapshot({
      writingHostWidth: 1000,
      previousTier: 3,
      hasChapters: true,
      chaptersUserOpen: true,
      directorUserOpen: true,
      directorOverlayOpen: false,
      focusMode: false,
    });
    expect(tier2Parked.tier).toBe(2);
    expect(tier2Parked.autoParked).toEqual({ chapters: false, director: true });
    expect(tier2Parked.chaptersVisible).toBe(true);
    expect(tier2Parked.directorVisible).toBe(false);

    const restored = deriveWritingLayoutSnapshot({
      writingHostWidth: 1280,
      previousTier: 2,
      hasChapters: true,
      chaptersUserOpen: true,
      directorUserOpen: true,
      directorOverlayOpen: false,
      focusMode: false,
    });
    expect(restored.tier).toBe(3);
    expect(restored.directorVisible).toBe(true);
    expect(restored.directorMode).toBe('docked');

    // Manually closed director stays closed after returning to Tier 3.
    const staysClosed = deriveWritingLayoutSnapshot({
      writingHostWidth: 1280,
      previousTier: 2,
      hasChapters: true,
      chaptersUserOpen: true,
      directorUserOpen: false,
      directorOverlayOpen: false,
      focusMode: false,
    });
    expect(staysClosed.directorVisible).toBe(false);

    // Tier 1 auto-parks both left chapters and right director.
    const tier1 = deriveWritingLayoutSnapshot({
      writingHostWidth: 880,
      previousTier: null,
      hasChapters: true,
      chaptersUserOpen: true,
      directorUserOpen: true,
      directorOverlayOpen: true,
      focusMode: false,
    });
    expect(tier1.tier).toBe(1);
    expect(tier1.autoParked).toEqual({ chapters: true, director: true });
    expect(tier1.chaptersVisible).toBe(false);
    expect(tier1.directorMode).toBe('overlay');

    // Focus mode hides both panels without touching user prefs.
    const focus = deriveWritingLayoutSnapshot({
      writingHostWidth: 1440,
      previousTier: 3,
      hasChapters: true,
      chaptersUserOpen: true,
      directorUserOpen: true,
      directorOverlayOpen: true,
      focusMode: true,
    });
    expect(focus.chaptersVisible).toBe(false);
    expect(focus.directorVisible).toBe(false);
    expect(focus.directorMode).toBe('hidden');
  });

  it('detects docked workbench beside WritingPage using enclosing .workspace-body width', () => {
    const body = document.createElement('div');
    body.className = 'workspace-body';
    const host = document.createElement('div');
    body.appendChild(host);
    body.getBoundingClientRect = () => ({ width: 1440 }) as DOMRect;
    host.getBoundingClientRect = () => ({ width: 1000 }) as DOMRect;

    expect(resolveWorkbenchDockedBeside(host, true, false)).toBe(true);
    expect(resolveWorkbenchDockedBeside(host, false, false)).toBe(false);
    expect(resolveWorkbenchDockedBeside(host, true, true)).toBe(false);

    body.getBoundingClientRect = () => ({ width: 1100 }) as DOMRect;
    expect(resolveWorkbenchDockedBeside(host, true, false)).toBe(false);
  });

  it('suppresses stale historical error/aborted dots from prior sessions on the stage bar', () => {
    const staleError = deriveWritingStages({
      hasOpenChapter: true,
      observedRunStatus: 'error',
      isStaleHistoricalIssue: true,
      observedRunProgress: null,
      hasPausedChapterEnhancedGoal: false,
      openChapterReExtracting: false,
      postWritePendingCount: 0,
      directorTab: 'reference',
    });
    expect(staleError.stages.find((s) => s.id === 'drafting')?.state).toBe('idle');

    const activeError = deriveWritingStages({
      hasOpenChapter: true,
      observedRunStatus: 'error',
      isStaleHistoricalIssue: false,
      observedRunProgress: null,
      hasPausedChapterEnhancedGoal: false,
      openChapterReExtracting: false,
      postWritePendingCount: 0,
      directorTab: 'live',
    });
    expect(activeError.stages.find((s) => s.id === 'drafting')?.state).toBe('error');
  });

  it('resets focus mode, overrides, and workbenchFocusSeq cleanly on project reset', () => {
    const st = useAppStore.getState();
    st.setWritingFocusMode(true);
    st.setFocusModeWorkbenchOverride(true);
    st.setTier1WorkbenchYielded(true);
    st.setDirectorTab('postwrite');
    st.setDirectorUserOpen(false);
    st.setChaptersUserOpen(false);
    st.setDirectorOverlayOpen(true);
    st.requestWorkbenchInputFocus();

    expect(useAppStore.getState().writingFocusMode).toBe(true);
    expect(useAppStore.getState().focusModeWorkbenchOverride).toBe(true);
    expect(useAppStore.getState().workbenchFocusSeq).toBeGreaterThan(0);

    runProjectResets({
      reason: 'switch',
      previousProjectPath: '/a',
      nextProjectPath: '/b',
      previousIsSandbox: false,
      nextIsSandbox: false,
      openEpoch: 1,
      resetEpoch: 1,
    });
    const after = useAppStore.getState();
    expect(after.writingFocusMode).toBe(false);
    expect(after.focusModeWorkbenchOverride).toBeNull();
    expect(after.tier1WorkbenchYielded).toBe(false);
    expect(after.directorTab).toBe('reference');
    expect(after.directorUserOpen).toBe(true);
    expect(after.chaptersUserOpen).toBe(true);
    expect(after.directorOverlayOpen).toBe(false);
    expect(after.workbenchFocusSeq).toBe(0);
  });

  it('distinguishes stale edits from missing summary in post-write sync state', () => {
    const missing = resolveOpenChapterSyncState({
      inStaleList: false,
      derivation: { stale: false, summaryPresent: false },
      reExtracting: false,
      staleCount: 0,
    });
    expect(missing.hasStaleEdits).toBe(false);
    expect(missing.summaryMissing).toBe(true);
    expect(missing.postWritePendingCount).toBe(1);

    const stale = resolveOpenChapterSyncState({
      inStaleList: true,
      derivation: { stale: true, summaryPresent: true },
      reExtracting: false,
      staleCount: 2,
    });
    expect(stale.hasStaleEdits).toBe(true);
    expect(stale.postWritePendingCount).toBe(2);
  });

  it('prevents Tier 1 director overlay self-destruct oscillation when workbench yields and expands host', () => {
    // 1280px window with 360px workbench leaves ~872px WritingPage (Tier 1).
    const initial = deriveWritingLayoutSnapshot({
      writingHostWidth: 872,
      previousTier: null,
      hasChapters: true,
      chaptersUserOpen: true,
      chaptersOverlayOpen: false,
      directorUserOpen: true,
      directorOverlayOpen: false,
      focusMode: false,
      tier1WorkbenchYielded: false,
      yieldedWorkbenchReservePx: 386,
    });
    expect(initial.tier).toBe(1);
    expect(initial.autoParked.director).toBe(true);

    // Clicking Director yields the workbench, swelling host width 872px -> 1196px.
    // Baseline width subtracts the yielded reserve (1196 - 386 = 810 < 936), so tier MUST stay 1.
    expect(resolveWritingBaselineWidth(1196, true, 386)).toBe(810);
    const afterYield = deriveWritingLayoutSnapshot({
      writingHostWidth: 1196,
      previousTier: 1,
      hasChapters: true,
      chaptersUserOpen: true,
      chaptersOverlayOpen: false,
      directorUserOpen: true,
      directorOverlayOpen: true,
      focusMode: false,
      tier1WorkbenchYielded: true,
      yieldedWorkbenchReservePx: 386,
    });
    expect(afterYield.tier).toBe(1);
    expect(afterYield.directorVisible).toBe(true);
    expect(afterYield.directorMode).toBe('overlay');

    // Truly widening window so un-yielded width >= 936px (1360 - 386 = 974) releases back to Tier 2.
    const widened = deriveWritingLayoutSnapshot({
      writingHostWidth: 1360,
      previousTier: 1,
      hasChapters: true,
      chaptersUserOpen: true,
      chaptersOverlayOpen: false,
      directorUserOpen: true,
      directorOverlayOpen: true,
      focusMode: false,
      tier1WorkbenchYielded: true,
      yieldedWorkbenchReservePx: 386,
    });
    expect(widened.tier).toBe(2);

    // Non-focus Ctrl+Shift+A while Tier 1 yielded restores workbench without flipping persisted agentPanelOpen.
    let yielded = true;
    let overlay = true;
    let persistedToggled = false;
    runFocusShortcutAction({
      focusActive: false,
      tier1WorkbenchYielded: true,
      focusModeWorkbenchOverride: null,
      agentPanelOpen: true,
      singleSurface: false,
      setTier1WorkbenchYielded: (v) => {
        yielded = v;
      },
      setDirectorOverlayOpen: (v) => {
        overlay = v;
      },
      setAgentPanelOpen: () => {
        persistedToggled = true;
      },
      setFocusModeWorkbenchOverride: () => {},
      setTemporaryWorkbench: () => {},
    });
    expect(yielded).toBe(false);
    expect(overlay).toBe(false);
    expect(persistedToggled).toBe(false);
  });

  it('opens Tier 1 chapters as a transient overlay without mutating chaptersUserOpen', () => {
    const st = useAppStore.getState();
    st.setChaptersUserOpen(true);
    st.setChaptersOverlayOpen(true);

    const snap = deriveWritingLayoutSnapshot({
      writingHostWidth: 872,
      previousTier: 1,
      hasChapters: true,
      chaptersUserOpen: useAppStore.getState().chaptersUserOpen,
      chaptersOverlayOpen: useAppStore.getState().chaptersOverlayOpen,
      directorUserOpen: true,
      directorOverlayOpen: false,
      focusMode: false,
    });
    expect(snap.tier).toBe(1);
    expect(snap.autoParked.chapters).toBe(true);
    expect(snap.chaptersVisible).toBe(true);
    expect(snap.chaptersMode).toBe('overlay');
    expect(useAppStore.getState().chaptersUserOpen).toBe(true);

    // Focus mode resets transient chaptersOverlayOpen cleanly.
    st.setWritingFocusMode(true);
    expect(useAppStore.getState().chaptersOverlayOpen).toBe(false);
    st.setWritingFocusMode(false);
  });

  it('returns structured statuses and preserves CRLF in applyInlineReviewReplacement', () => {
    expect(applyInlineReviewReplacement('hello world', '   ', 'x')).toEqual({ status: 'no-quote' });
    expect(applyInlineReviewReplacement('hello world', 'missing', 'x')).toEqual({
      status: 'not-found',
    });
    expect(applyInlineReviewReplacement('foo bar foo', 'foo', 'baz')).toEqual({
      status: 'ambiguous',
    });

    const crlfDoc = 'line1\r\nold quote\r\nline3\r\n';
    const applied = applyInlineReviewReplacement(crlfDoc, 'old quote', 'new\nline');
    expect(applied).toEqual({
      status: 'applied',
      content: 'line1\r\nnew\r\nline\r\nline3\r\n',
    });
  });

  it('hides Director while sourceUpdatesOpen is true without clobbering directorUserOpen', () => {
    const withSourceOpen = deriveWritingLayoutSnapshot({
      writingHostWidth: 1440,
      previousTier: 3,
      hasChapters: true,
      chaptersUserOpen: true,
      directorUserOpen: true,
      directorOverlayOpen: true,
      focusMode: false,
      sourceUpdatesOpen: true,
    });
    expect(withSourceOpen.tier).toBe(3);
    expect(withSourceOpen.autoParked.director).toBe(true);
    expect(withSourceOpen.directorVisible).toBe(false);
    expect(withSourceOpen.directorMode).toBe('hidden');

    const afterSourceClosed = deriveWritingLayoutSnapshot({
      writingHostWidth: 1440,
      previousTier: 3,
      hasChapters: true,
      chaptersUserOpen: true,
      directorUserOpen: true,
      directorOverlayOpen: false,
      focusMode: false,
      sourceUpdatesOpen: false,
    });
    expect(afterSourceClosed.directorVisible).toBe(true);
    expect(afterSourceClosed.directorMode).toBe('docked');
  });

  it('treats interrupted/error/aborted as stale only cross-session or when matching pre-turn snapshot', () => {
    expect(isStaleHistoricalChainIssue('s1', 's2', 'interrupted')).toBe(true);
    expect(isStaleHistoricalChainIssue('s1', 's1', 'interrupted', false)).toBe(false);
    expect(isStaleHistoricalChainIssue('s1', 's1', 'aborted', true, true)).toBe(true);
    expect(isStaleHistoricalChainIssue('s1', 's1', 'interrupted', true, true)).toBe(true);
    expect(isStaleHistoricalChainIssue('s1', 's1', 'error', true, true)).toBe(true);
    // Brand-new current-turn chain failures while running must stay visible.
    expect(isStaleHistoricalChainIssue('s1', 's1', 'error', true, false)).toBe(false);
    expect(isStaleHistoricalChainIssue('s1', 's1', 'aborted', true)).toBe(false);
    expect(isStaleHistoricalChainIssue('s1', 's1', 'running', true, true)).toBe(false);
    expect(isStaleHistoricalChainIssue(null, 's1', 'error', true, true)).toBe(false);

    const oldRun = { runId: 'r1', status: 'aborted' as const, updatedAt: 200 };
    const newRun = { runId: 'r2', status: 'error' as const, updatedAt: 400 };
    const captured = capturePreTurnStaleChain({ s1: oldRun }, {}, 's1');
    expect(isPreTurnStaleChainRun(oldRun, captured?.s1)).toBe(true);
    expect(isPreTurnStaleChainRun({ ...oldRun }, captured?.s1)).toBe(true);
    expect(isPreTurnStaleChainRun(newRun, captured?.s1)).toBe(false);
    expect(clearPreTurnStaleChain(captured, 's1')?.s1).toBeUndefined();
    expect(
      isSuppressedOwnChainRun(oldRun as any, captured?.s1 as any, false, [
        { role: 'user', createdAt: 100 },
      ]),
    ).toBe(false);
    expect(
      isSuppressedOwnChainRun(oldRun as any, captured?.s1 as any, true, [
        { role: 'user', createdAt: 100 },
      ]),
    ).toBe(true);
    expect(
      isSuppressedOwnChainRun(oldRun as any, undefined, false, [
        { role: 'user', createdAt: 100 },
        { role: 'user', createdAt: 300 },
      ]),
    ).toBe(true);
  });

  it('closes overlay drawer on capture-phase Escape even when a document listener calls preventDefault', () => {
    const onClose = vi.fn();
    const { unmount } = renderHook(() => useAuxDrawerEscapeClose(true, onClose));
    const tooltipSwallow = (e: KeyboardEvent) => {
      if (e.key === 'Escape') e.preventDefault();
    };
    document.addEventListener('keydown', tooltipSwallow, true);
    try {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      window.dispatchEvent(ev);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', tooltipSwallow, true);
      unmount();
    }
  });

  it('keeps Stage 3 review idle and highlights Stage 2 drafting during pre-draft planning pauses', () => {
    expect(
      isPausedInPlanningStage({ observedRunStatus: 'paused', escalateSource: 'plan-review' }),
    ).toBe(true);
    expect(isPausedInPlanningStage({ observedRunStatus: 'paused', pausedStage: 'brief' })).toBe(
      true,
    );
    expect(isPausedInPlanningStage({ observedRunStatus: 'paused', activeSegment: 'plan' })).toBe(
      true,
    );
    expect(
      isPausedInPlanningStage({
        observedRunStatus: 'paused',
        escalateSource: 'reader-audit',
        pausedStage: 'final',
        activeSegment: 'loop',
      }),
    ).toBe(false);

    const planPause = deriveWritingStages({
      hasOpenChapter: true,
      observedRunStatus: 'paused',
      isStaleHistoricalIssue: false,
      pausedInPlanning: true,
      observedRunProgress: null,
      hasPausedChapterEnhancedGoal: false,
      openChapterReExtracting: false,
      postWritePendingCount: 0,
      directorTab: 'live',
    });
    expect(planPause.stages.find((s) => s.id === 'drafting')?.state).toBe('waiting');
    expect(planPause.stages.find((s) => s.id === 'review')?.state).toBe('idle');
    expect(planPause.activeStageId).toBe('drafting');

    const prosePause = deriveWritingStages({
      hasOpenChapter: true,
      observedRunStatus: 'paused',
      isStaleHistoricalIssue: false,
      pausedInPlanning: false,
      observedRunProgress: null,
      hasPausedChapterEnhancedGoal: false,
      openChapterReExtracting: false,
      postWritePendingCount: 0,
      directorTab: 'live',
    });
    expect(prosePause.stages.find((s) => s.id === 'drafting')?.state).toBe('done');
    expect(prosePause.stages.find((s) => s.id === 'review')?.state).toBe('waiting');
    expect(prosePause.activeStageId).toBe('review');
  });
});
