// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChapterSwipesSnapshot } from '@closure/shared-contracts';
import { MotionProvider } from '../src/shared/components/motion';
import { loadLocale } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { registerEditorContentFlush } from '../src/shared/store/editorContentFlush';
import { ChapterSwipeSwitcher } from '../src/features/writing/ChapterSwipeSwitcher';
import { computeCharLcsDiff } from '../src/features/writing/charLcsDiff';
import { computeCharLcsDiff as reexportedCharLcsDiff } from '../src/features/writing/AuditRescueDrawer';

function setDesktopBridge(value: unknown) {
  Object.defineProperty(window, 'closureDesktop', {
    value,
    configurable: true,
    writable: true,
  });
}

function makeSnapshot(
  swipes: ChapterSwipesSnapshot['swipes'],
  activeSwipeId: string | null,
): ChapterSwipesSnapshot {
  return {
    chapterId: 'ch-1',
    activeSwipeId,
    maxSwipes: 6,
    swipes,
  };
}

const SWIPE_1 = {
  swipeId: 'sw-1',
  index: 1,
  source: 'pre_revision' as const,
  createdAtIso: '2026-12-05T10:00:00.000Z',
  charCount: 1200,
  sha256: 'sha-1',
  bodyMarkdown: '雨水打湿窗台，沈砚缓缓收剑。',
  ratingScope: 'general' as const,
};

const SWIPE_2 = {
  swipeId: 'sw-2',
  index: 2,
  source: 'revised' as const,
  label: '精修稿',
  createdAtIso: '2026-12-05T10:15:00.000Z',
  charCount: 1320,
  sha256: 'sha-2',
  bodyMarkdown: '雨水拍打窗台，沈砚骤然收剑。',
  ratingScope: 'general' as const,
};

const SWIPE_3 = {
  swipeId: 'sw-3',
  index: 3,
  source: 'partial_aborted' as const,
  createdAtIso: '2026-12-05T10:30:00.000Z',
  charCount: 420,
  sha256: 'sha-3',
  bodyMarkdown: '夜风灌入廊下，灯火猛地一晃。',
  ratingScope: 'general' as const,
};

function renderSwitcher(props: React.ComponentProps<typeof ChapterSwipeSwitcher>) {
  return render(
    React.createElement(MotionProvider, null, React.createElement(ChapterSwipeSwitcher, props)),
  );
}

describe('ChapterSwipeSwitcher & charLcsDiff', () => {
  const originalDesktop = (window as { closureDesktop?: unknown }).closureDesktop;
  const originalOpenFiles = useAppStore.getState().openFiles;
  const originalSaveFile = useAppStore.getState().saveFile;

  beforeEach(async () => {
    await loadLocale('zh-CN');
    useAppStore.setState({ resolvedLocale: 'zh-CN', openFiles: [] });
    setDesktopBridge(undefined);
  });

  afterEach(() => {
    cleanup();
    setDesktopBridge(originalDesktop);
    useAppStore.setState({ openFiles: originalOpenFiles, saveFile: originalSaveFile });
    vi.restoreAllMocks();
  });

  it('keeps charLcsDiff pure and re-exported from AuditRescueDrawer', () => {
    expect(reexportedCharLcsDiff).toBe(computeCharLcsDiff);
    const diff = computeCharLcsDiff('雨水打湿窗台', '雨水拍打窗台');
    expect(diff.some((s) => s.op === 'equal' && s.text.includes('雨水'))).toBe(true);
    expect(diff.some((s) => s.op === 'delete')).toBe(true);
    expect(diff.some((s) => s.op === 'insert')).toBe(true);
  });

  it('stays Silent-by-Default (returns null) when bridge missing or swipes < 2', async () => {
    const listChapterSwipes = vi.fn().mockResolvedValue(makeSnapshot([SWIPE_1], 'sw-1'));
    const switchChapterSwipe = vi.fn();
    setDesktopBridge({ chapter: { listChapterSwipes, switchChapterSwipe } });

    const { container } = renderSwitcher({ projectPath: 'C:/books/demo', chapterId: 'ch-1' });
    await waitFor(() => expect(listChapterSwipes).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('chapter-swipe-switcher')).toBeNull();
  });

  it('renders compact capsule for >=2 swipes, opens Popover, and shows charLcsDiff preview', async () => {
    const listChapterSwipes = vi.fn().mockResolvedValue(makeSnapshot([SWIPE_1, SWIPE_2], 'sw-2'));
    const switchChapterSwipe = vi.fn();
    setDesktopBridge({ chapter: { listChapterSwipes, switchChapterSwipe } });

    renderSwitcher({ projectPath: 'C:/books/demo', chapterId: 'ch-1' });
    const trigger = await screen.findByTestId('chapter-swipe-trigger');
    expect(trigger).toHaveTextContent('稿 2/2');
    expect(screen.getByTestId('chapter-swipe-next-btn')).toBeDisabled();
    expect(screen.getByTestId('chapter-swipe-prev-btn')).not.toBeDisabled();

    fireEvent.click(trigger);
    await screen.findByTestId('chapter-swipe-popover');
    expect(screen.getByTestId('chapter-swipe-item-sw-1')).toHaveTextContent('修改前原稿');
    expect(screen.getByTestId('chapter-swipe-item-sw-2')).toHaveTextContent('精修稿');
    expect(screen.getByTestId('chapter-swipe-item-sw-2')).toHaveTextContent('当前稿');

    fireEvent.click(screen.getByTestId('chapter-swipe-compare-sw-1'));
    const diffBox = await screen.findByTestId('chapter-swipe-diff-preview');
    expect(diffBox.querySelector('ins')).not.toBeNull();
    expect(diffBox.querySelector('del')).not.toBeNull();
  });

  it('flushes pending edits and dirty tab before switching swipe and notifies onSwitched', async () => {
    const callOrder: string[] = [];
    const unregister = registerEditorContentFlush(() => callOrder.push('flush'));
    const manuscriptPath = 'C:/books/demo/chapters/ch-1.md';
    const saveFile = vi.fn(async () => {
      callOrder.push('saveFile');
      useAppStore.setState({
        openFiles: [
          {
            id: 'f1',
            path: manuscriptPath,
            name: 'ch-1.md',
            kind: 'text',
            content: 'saved',
            savedContent: 'saved',
          } as never,
        ],
      });
      return true;
    });
    useAppStore.setState({
      openFiles: [
        {
          id: 'f1',
          path: manuscriptPath,
          name: 'ch-1.md',
          kind: 'text',
          content: 'dirty-unsaved',
          savedContent: 'old',
        } as never,
      ],
      saveFile,
    });

    const listChapterSwipes = vi.fn().mockResolvedValue(makeSnapshot([SWIPE_1, SWIPE_2], 'sw-2'));
    const switchChapterSwipe = vi.fn(async () => {
      callOrder.push('switchChapterSwipe');
      return {
        ok: true,
        chapterId: 'ch-1',
        activeSwipeId: 'sw-1',
        writtenRelativePath: 'chapters/ch-1.md',
        charCount: 1200,
        snapshot: makeSnapshot([SWIPE_1, SWIPE_2], 'sw-1'),
      };
    });
    setDesktopBridge({ chapter: { listChapterSwipes, switchChapterSwipe } });
    const onSwitched = vi.fn();

    try {
      renderSwitcher({
        projectPath: 'C:/books/demo',
        chapterId: 'ch-1',
        manuscriptPath,
        onSwitched,
      });
      const prevBtn = await screen.findByTestId('chapter-swipe-prev-btn');
      fireEvent.click(prevBtn);

      await waitFor(() => expect(onSwitched).toHaveBeenCalledWith('chapters/ch-1.md'));
      expect(callOrder).toEqual(['flush', 'saveFile', 'switchChapterSwipe']);
      expect(switchChapterSwipe).toHaveBeenCalledWith({
        projectPath: 'C:/books/demo',
        chapterId: 'ch-1',
        swipeId: 'sw-1',
        manuscriptPath,
      });
      expect(screen.getByTestId('chapter-swipe-trigger')).toHaveTextContent('稿 1/2');
    } finally {
      unregister();
    }
  });

  it('refreshes swipes on same-project file:changed events and blocks switching in readOnly mode', async () => {
    const listChapterSwipes = vi
      .fn()
      .mockResolvedValueOnce(makeSnapshot([SWIPE_1, SWIPE_2], 'sw-2'))
      .mockResolvedValueOnce(makeSnapshot([SWIPE_1, SWIPE_2, SWIPE_3], 'sw-2'));
    const switchChapterSwipe = vi.fn();
    setDesktopBridge({ chapter: { listChapterSwipes, switchChapterSwipe } });

    renderSwitcher({ projectPath: 'C:/books/demo', chapterId: 'ch-1', readOnly: true });
    const trigger = await screen.findByTestId('chapter-swipe-trigger');
    expect(trigger).toHaveTextContent('稿 2/2');

    // Read-only sandbox blocks switching
    fireEvent.click(screen.getByTestId('chapter-swipe-prev-btn'));
    expect(switchChapterSwipe).not.toHaveBeenCalled();

    // Unrelated project event is ignored
    window.dispatchEvent(
      new CustomEvent('closure:tool-event', {
        detail: { type: 'file:changed', projectPath: 'C:/books/other' },
      }),
    );
    expect(listChapterSwipes).toHaveBeenCalledTimes(1);

    // Same-project file:changed triggers refresh
    window.dispatchEvent(
      new CustomEvent('closure:tool-event', {
        detail: { type: 'file:changed', projectPath: 'C:\\books\\demo' },
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('chapter-swipe-trigger')).toHaveTextContent('稿 2/3');
    });
  });
});
