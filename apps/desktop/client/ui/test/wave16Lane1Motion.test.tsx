import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WRITING_RULES_CONFIG } from '@closure/shared-contracts';
import {
  EDITOR_STATUS_METRIC_DEBOUNCE_MS,
  EditorStatusBar,
} from '../src/features/editor/file-editor/EditorStatusBar';
import { TurnTrace } from '../src/features/agent-panel/TurnTrace';
import { AuditRescueDrawer } from '../src/features/writing/AuditRescueDrawer';
import type {
  ChapterAlignedReferenceResult,
  ExtendedNovelChapterMeta,
} from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { useAppStore } from '../src/shared/store/appStore';

const initialStoreState = useAppStore.getState();

describe('Wave 16 Lane 1 motion & debounce behavior', () => {
  beforeEach(() => {
    useAppStore.setState(initialStoreState, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      showWordCount: true,
      wordCountGoal: 100,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('debounces EditorStatusBar AnimatedMetric updates while typing (~600ms) and updates immediately on chapter switch', () => {
    vi.useFakeTimers();

    const { rerender } = render(
      <EditorStatusBar content={'一二三四五六七八九十'} fileType="Markdown" scopeKey="ch-1" />,
    );

    const wordsMetric = () => screen.getByTestId('editor-status-words-metric');
    const pctMetric = () => screen.getByTestId('editor-status-goal-pct-metric');

    expect(wordsMetric().textContent).toBe('10');
    expect(pctMetric().textContent).toBe('10%');

    // Simulate rapid typing on the same chapter: metrics must NOT churn before the 600ms pause.
    rerender(
      <EditorStatusBar
        content={'一二三四五六七八九十一二三四五六七八九十'}
        fileType="Markdown"
        scopeKey="ch-1"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(EDITOR_STATUS_METRIC_DEBOUNCE_MS - 100);
    });
    expect(wordsMetric().textContent).toBe('10');
    expect(pctMetric().textContent).toBe('10%');

    // Another keystroke resets the 600ms debounce timer.
    rerender(
      <EditorStatusBar
        content={'一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'}
        fileType="Markdown"
        scopeKey="ch-1"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(EDITOR_STATUS_METRIC_DEBOUNCE_MS - 100);
    });
    expect(wordsMetric().textContent).toBe('10');
    expect(pctMetric().textContent).toBe('10%');

    // Once typing pauses for 600ms, AnimatedMetric settles to the new count & goal percentage.
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(wordsMetric().textContent).toBe('30');
    expect(pctMetric().textContent).toBe('30%');

    // Switching chapters (scopeKey changes) updates AnimatedMetric immediately without waiting 600ms.
    rerender(<EditorStatusBar content={'一二三四五'} fileType="Markdown" scopeKey="ch-2" />);
    expect(wordsMetric().textContent).toBe('5');
    expect(pctMetric().textContent).toBe('5%');
  });

  it('uses SpringCollapse keepMounted with inert/aria-hidden on TurnTrace', () => {
    const { container } = render(
      <TurnTrace steps={[{ key: 's1', status: 'done', verb: 'Read', object: 'Chapter 1' }]} />,
    );

    const toggle = container.querySelector('.agent-trace-summary-header') as HTMLButtonElement;
    const collapseHost = container.querySelector('.agent-collapse-host') as HTMLElement;
    expect(toggle).not.toBeNull();
    expect(collapseHost).not.toBeNull();
    expect(collapseHost.classList.contains('closure-spring-collapse')).toBe(true);
    expect(collapseHost.getAttribute('aria-hidden')).toBe('true');
    expect(collapseHost.hasAttribute('inert')).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(collapseHost.getAttribute('aria-hidden')).toBeNull();
    expect(collapseHost.hasAttribute('inert')).toBe(false);
  });

  it('resets AuditRescueDrawer rejectionReason & keywordsInput on close/reopen and chapter switch without leaking into rescan', async () => {
    const ch1: ExtendedNovelChapterMeta = {
      id: 'ch-1',
      title: '第一章',
      sortOrder: 0,
      sections: [{ id: 's1', title: 's1', contentFile: 'chapters/ch1.md', wordCount: 20 }],
    };
    const ch2: ExtendedNovelChapterMeta = {
      id: 'ch-2',
      title: '第二章',
      sortOrder: 1,
      sections: [{ id: 's2', title: 's2', contentFile: 'chapters/ch2.md', wordCount: 20 }],
    };
    const stubRef = {
      hasActiveChapter: true,
      chapterInfo: null,
      horizonMode: 'pre_chapter_baseline',
      setHorizonMode: vi.fn(),
      maxChapterOrdinal: 0,
      dualTrackSanitizedActive: false,
      fullCanonMergeActive: false,
      alignedCharacters: [],
      alignedRelationships: [],
      activeSuppressions: [],
      alignedPropsAndLocations: [],
      pendingPromises: [],
      activeGuardrails: [],
      writingRules: DEFAULT_WRITING_RULES_CONFIG,
      effectiveRulesSummary: {
        bookDistributionProfile: DEFAULT_WRITING_RULES_CONFIG.bookDistributionProfile,
        povMode: 'third_person',
        cameraDistance: 'medium',
        eventSpeed: 'standard',
        endingDiscipline: 'hook',
        fiveStageStyle: {},
      },
    } as unknown as ChapterAlignedReferenceResult;

    // Set currentProject first so projectSubscription finishes its reset before populating openFiles.
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-rescue-reset',
        name: 'Rescue Reset',
        path: '/proj/rescue-reset',
        type: 'novel',
      },
    });
    useAppStore.setState({
      novelChapters: [ch1, ch2],
      openFiles: [
        {
          id: 'f-1',
          path: '/proj/rescue-reset/chapters/ch1.md',
          name: 'ch1.md',
          content: '清晨的钟声在雾气中回荡，人物沿着青石板路前行。',
          savedContent: '清晨的钟声在雾气中回荡，人物沿着青石板路前行。',
          kind: 'text',
        },
        {
          id: 'f-2',
          path: '/proj/rescue-reset/chapters/ch2.md',
          name: 'ch2.md',
          content: '午后的茶馆人声鼎沸，桌上摆着青瓷茶杯。',
          savedContent: '午后的茶馆人声鼎沸，桌上摆着青瓷茶杯。',
          kind: 'text',
        },
      ],
    });

    const { rerender } = render(
      <AuditRescueDrawer
        open={true}
        onClose={vi.fn()}
        chapter={ch1}
        manuscriptPath="/proj/rescue-reset/chapters/ch1.md"
        reference={stubRef}
      />,
    );

    const getRejectionTextarea = () => {
      const el = screen.getByTestId('audit-rejection-input');
      return (el.tagName === 'TEXTAREA' ? el : el.querySelector('textarea')) as HTMLTextAreaElement;
    };
    const getKeywordsInput = () => {
      const el = screen.getByTestId('audit-keywords-input');
      return (el.tagName === 'INPUT' ? el : el.querySelector('input')) as HTMLInputElement;
    };

    fireEvent.change(getRejectionTextarea(), { target: { value: '第1段涉敏' } });
    fireEvent.change(getKeywordsInput(), { target: { value: '青石板' } });
    expect(getRejectionTextarea().value).toBe('第1段涉敏');
    expect(getKeywordsInput().value).toBe('青石板');

    // Trigger a manual scan so the custom keyword anchor is produced.
    fireEvent.click(screen.getByTestId('audit-scan-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('audit-anchor-0')).toBeTruthy();
    });

    // Close and reopen on the same chapter: form inputs must reset and rescan must NOT carry stale keyword.
    rerender(
      <AuditRescueDrawer
        open={false}
        onClose={vi.fn()}
        chapter={ch1}
        manuscriptPath="/proj/rescue-reset/chapters/ch1.md"
        reference={stubRef}
      />,
    );
    rerender(
      <AuditRescueDrawer
        open={true}
        onClose={vi.fn()}
        chapter={ch1}
        manuscriptPath="/proj/rescue-reset/chapters/ch1.md"
        reference={stubRef}
      />,
    );

    await waitFor(() => {
      expect(getRejectionTextarea().value).toBe('');
      expect(getKeywordsInput().value).toBe('');
      expect(screen.queryByTestId('audit-anchor-0')).toBeNull();
    });

    // Type again and switch chapters while open: inputs must reset cleanly for ch2 as well.
    fireEvent.change(getRejectionTextarea(), { target: { value: '第1段卡审' } });
    fireEvent.change(getKeywordsInput(), { target: { value: '茶馆' } });
    expect(getRejectionTextarea().value).toBe('第1段卡审');
    expect(getKeywordsInput().value).toBe('茶馆');
    rerender(
      <AuditRescueDrawer
        open={true}
        onClose={vi.fn()}
        chapter={ch2}
        manuscriptPath="/proj/rescue-reset/chapters/ch2.md"
        reference={stubRef}
      />,
    );

    await waitFor(() => {
      expect(getRejectionTextarea().value).toBe('');
      expect(getKeywordsInput().value).toBe('');
      expect(screen.queryByTestId('audit-anchor-0')).toBeNull();
    });
  });
});
