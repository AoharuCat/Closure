// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SideNav } from '../src/features/side-nav/SideNav';
import { WorkspaceMainStage } from '../src/widgets/layout/WorkspaceMainStage';
import * as pagePreloader from '../src/widgets/layout/pagePreloader';
import { useProjectPersistedChapterRatings } from '../src/shared/components/enhanced/persistedContentRating';
import { useChapterAlignedReference } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import {
  clearAvatarDataUriCache,
  getCachedCircularAvatar,
  resolveCircularAvatar,
} from '../src/features/characterGraph/engine/avatarDataUri';
import { CHAPTER_SETTINGS_CHANGED_EVENT } from '../src/shared/hooks/useToolEvents';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

function PersistedRatingsProbe({
  projectPath,
  chapters,
}: {
  projectPath: string;
  chapters: readonly unknown[];
}) {
  const ratings = useProjectPersistedChapterRatings(projectPath, chapters, true);
  return <div data-testid="ratings-json">{JSON.stringify(ratings)}</div>;
}

function ReferenceGateProbe({ heavyIpcEnabled }: { heavyIpcEnabled: boolean }) {
  const res = useChapterAlignedReference({
    activeChapter: { id: 'ch-1', title: '第一章', sortOrder: 0, status: 'draft', sections: [] },
    manuscriptPath: '/proj/chapters/ch-1.md',
    enabled: true,
    heavyIpcEnabled,
  });
  return <div data-testid="ref-probe">{res.hasActiveChapter ? 'yes' : 'no'}</div>;
}

describe('P0/P1 async page switching, preloader, and IPC gating', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    clearAvatarDataUriCache();
    runProjectResets();
    useAppStore.setState({
      resolvedLocale: 'en-US',
      activePage: 'overview',
      mainView: 'page',
      projectWorktreeRevision: 1,
      currentProject: {
        projectId: 'p-async-1',
        name: 'Async Book',
        path: '/proj',
        type: 'novel',
      },
      novelChapters: [{ id: 'ch-1', title: '第一章', sortOrder: 0, status: 'draft', sections: [] }],
      creativeFields: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    clearAvatarDataUriCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('SideNav triggers preloadWorkspacePage on pointer enter and keyboard focus', () => {
    const spy = vi.spyOn(pagePreloader, 'preloadWorkspacePage').mockResolvedValue(undefined);
    render(
      <ClosureFluentProvider>
        <SideNav />
      </ClosureFluentProvider>,
    );
    const outlineBtn = screen.getByRole('button', { name: 'Outline' });
    fireEvent.pointerEnter(outlineBtn);
    expect(spy).toHaveBeenCalledWith('outline');

    const writingBtn = screen.getByRole('button', { name: 'Writing' });
    fireEvent.focus(writingBtn);
    expect(spy).toHaveBeenCalledWith('writing');
  });

  it('useChapterAlignedReference fires 0 characterGraph/worldSimV2 IPCs when heavyIpcEnabled=false', async () => {
    const readOptions = vi.fn(async () => null);
    const selectContext = vi.fn(async () => null);
    const getChapterSubtextPacket = vi.fn(async () => ({ ok: true, packet: null }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      characterGraph: {
        readCharacterGraphSelectionOptions: readOptions,
        selectCharacterGraphContext: selectContext,
      },
      worldSimV2: { getDashboardState: vi.fn(), getChapterSubtextPacket },
    };

    const { rerender } = render(<ReferenceGateProbe heavyIpcEnabled={false} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(readOptions).not.toHaveBeenCalled();
    expect(getChapterSubtextPacket).not.toHaveBeenCalled();

    rerender(<ReferenceGateProbe heavyIpcEnabled />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(readOptions).toHaveBeenCalledTimes(1);
    expect(getChapterSubtextPacket).toHaveBeenCalledTimes(1);
  });

  it('useProjectPersistedChapterRatings caches per (projectPath, worktreeRevision) and invalidates on chapter:changed', async () => {
    const loadProjectDocument = vi.fn(async () => ({
      novel: {
        chapters: [
          {
            id: 'ch-1',
            content_rating: {
              sex: 'S1',
              violence: 'V0',
              r18: false,
              rubricVersion: 'v1',
              origin: 'automatic',
            },
          },
        ],
      },
    }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      project: { loadProjectDocument },
    };
    const chapters = [{ id: 'ch-1', title: '第一章', sortOrder: 0 }];

    const first = render(<PersistedRatingsProbe projectPath="/proj" chapters={chapters} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ratings-json').textContent).toContain('"sex":"S1"');
    first.unmount();

    // Second mount in same worktree revision hits cache: 0 redundant loadProjectDocument IPCs.
    render(<PersistedRatingsProbe projectPath="/proj" chapters={chapters} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(1);

    // Tool event while mounted invalidates cache and refreshes once.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('closure:tool-event', { detail: { type: 'chapter:changed' } }),
      );
      await Promise.resolve();
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(2);
  });

  it('useProjectPersistedChapterRatings invalidates while unmounted and on CHAPTER_SETTINGS_CHANGED_EVENT without resurrecting cleared ratings', async () => {
    let rating: Record<string, unknown> | undefined = {
      sex: 'S2',
      violence: 'V1',
      r18: true,
      rubricVersion: 'v1',
      origin: 'manual',
    };
    const loadProjectDocument = vi.fn(async () => ({
      novel: { chapters: [rating ? { id: 'ch-1', content_rating: rating } : { id: 'ch-1' }] },
    }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      project: { loadProjectDocument },
    };
    const chapters = [{ id: 'ch-1', title: '第一章', sortOrder: 0 }];

    const view = render(<PersistedRatingsProbe projectPath="/proj" chapters={chapters} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ratings-json').textContent).toContain('"sex":"S2"');

    // Unmount (e.g. switched away from WritingPage), then rating is cleared while unmounted.
    view.unmount();
    rating = undefined;
    window.dispatchEvent(
      new CustomEvent(CHAPTER_SETTINGS_CHANGED_EVENT, {
        detail: { projectPath: '/proj', kind: 'all' },
      }),
    );

    // Remounting must re-read from disk and reflect cleared rating (never resurrect S2).
    const second = render(<PersistedRatingsProbe projectPath="/proj" chapters={chapters} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('ratings-json').textContent).toBe('{}');

    // Unmounted closure:tool-event also invalidates cache before remount.
    second.unmount();
    rating = { sex: 'S1', violence: 'V0', r18: false, rubricVersion: 'v1', origin: 'automatic' };
    window.dispatchEvent(
      new CustomEvent('closure:tool-event', { detail: { type: 'chapter:changed' } }),
    );
    const third = render(<PersistedRatingsProbe projectPath="/proj" chapters={chapters} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('ratings-json').textContent).toContain('"sex":"S1"');

    // Unrelated file:changed (maps/atlas.json) must NOT invalidate cache while unmounted.
    third.unmount();
    window.dispatchEvent(
      new CustomEvent('closure:tool-event', {
        detail: { type: 'file:changed', projectPath: '/proj', path: 'maps/atlas.json' },
      }),
    );
    const fourth = render(<PersistedRatingsProbe projectPath="/proj" chapters={chapters} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(3);

    // Real rating-write events (outline:changed, git:changed, project.yaml, canon\outline.yaml,
    // and omitted-path file:changed) MUST invalidate diskRatingsCache while unmounted.
    const invalidatingDetails: ReadonlyArray<Record<string, unknown>> = [
      { type: 'outline:changed', projectPath: '/proj' },
      { type: 'git:changed', projectPath: '/proj' },
      { type: 'file:changed', projectPath: '/proj', path: 'project.yaml' },
      { type: 'file:changed', projectPath: '/proj', paths: ['C:\\proj\\canon\\outline.yaml'] },
      { type: 'file:changed', projectPath: '/proj' },
    ];
    let currentView = fourth;
    let expectedCalls = 3;
    for (const detail of invalidatingDetails) {
      currentView.unmount();
      window.dispatchEvent(new CustomEvent('closure:tool-event', { detail }));
      currentView = render(<PersistedRatingsProbe projectPath="/proj" chapters={chapters} />);
      await act(async () => {
        await Promise.resolve();
      });
      expectedCalls += 1;
      expect(loadProjectDocument).toHaveBeenCalledTimes(expectedCalls);
    }
  });

  it('avatarDataUri epoch guard drops stale in-flight Image completions after clearAvatarDataUriCache and project reset', () => {
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'canvas') {
        return {
          width: 80,
          height: 80,
          getContext: () => ({ beginPath() {}, arc() {}, clip() {}, drawImage() {} }),
          toDataURL: () => 'data:image/png;base64,BBBB',
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    }) as typeof document.createElement);

    const images: Array<{
      onload: (() => void) | null;
      onerror: (() => void) | null;
      naturalWidth: number;
      naturalHeight: number;
    }> = [];
    class FakeImage {
      decoding = 'async';
      naturalWidth = 64;
      naturalHeight = 64;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        images.push(this);
      }
    }
    vi.stubGlobal('Image', FakeImage as unknown as typeof Image);

    const url = 'closure-file:///stale-avatar.png';
    const staleCb = vi.fn();
    resolveCircularAvatar(url, staleCb);
    expect(images).toHaveLength(1);
    const staleImg = images[0];

    // Clear cache while first Image is still in flight; register a fresh caller for the same URL.
    clearAvatarDataUriCache();
    const freshCb = vi.fn();
    resolveCircularAvatar(url, freshCb);
    expect(images).toHaveLength(2);
    const freshImg = images[1];

    // Stale Image finishes late: must NOT populate cache or invoke fresh/stale callbacks.
    staleImg.onload?.();
    expect(getCachedCircularAvatar(url)).toBeUndefined();
    expect(staleCb).not.toHaveBeenCalled();
    expect(freshCb).not.toHaveBeenCalled();

    // Fresh Image finishes: populates cache and notifies freshCb.
    freshImg.onload?.();
    expect(getCachedCircularAvatar(url)).toEqual({
      status: 'data-uri',
      dataUri: 'data:image/png;base64,BBBB',
    });
    expect(freshCb).toHaveBeenCalledTimes(1);

    // Project reset clears avatar cache automatically.
    runProjectResets();
    expect(getCachedCircularAvatar(url)).toBeUndefined();
  });

  it('avatarDataUri batches encoding at 3 avatars per animation frame in browser mode', () => {
    vi.spyOn(pagePreloader, 'isTestEnvironment').mockReturnValue(false);
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'canvas') {
        return {
          width: 80,
          height: 80,
          getContext: () => ({ beginPath() {}, arc() {}, clip() {}, drawImage() {} }),
          toDataURL: () => 'data:image/png;base64,AAAA',
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    }) as typeof document.createElement);

    const images: Array<{
      onload: (() => void) | null;
      naturalWidth: number;
      naturalHeight: number;
    }> = [];
    class FakeImage {
      decoding = 'async';
      naturalWidth = 64;
      naturalHeight = 64;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        images.push(this);
      }
    }
    vi.stubGlobal('Image', FakeImage as unknown as typeof Image);

    let readyCount = 0;
    for (let i = 0; i < 5; i++) {
      resolveCircularAvatar(`closure-file:///avatar-${i}.png`, () => {
        readyCount += 1;
      });
    }
    for (const img of images) img.onload?.();
    // Before rAF fires, nothing synchronously encoded.
    expect(readyCount).toBe(0);
    expect(rafCallbacks).toHaveLength(1);

    // Frame 1 drains at most 3 avatars and schedules Frame 2.
    rafCallbacks.shift()?.(16);
    expect(readyCount).toBe(3);
    expect(rafCallbacks).toHaveLength(1);

    // Frame 2 drains the remaining 2 avatars.
    rafCallbacks.shift()?.(32);
    expect(readyCount).toBe(5);
    expect(rafCallbacks).toHaveLength(0);
  });

  it('WorkspaceMainStage paints PageSkeleton on Frame 1 for cold switch in browser mode, then mounts on Frame 2 and flips instantly when warm', async () => {
    vi.spyOn(pagePreloader, 'isTestEnvironment').mockReturnValue(false);
    vi.spyOn(pagePreloader, 'scheduleIdlePagePreload').mockReturnValue(() => {});
    vi.spyOn(pagePreloader, 'preloadWorkspacePage').mockResolvedValue(undefined);
    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });
    const flushNextRaf = async (ts: number) => {
      const first = rafQueue.entries().next().value as [number, FrameRequestCallback] | undefined;
      if (first) {
        rafQueue.delete(first[0]);
        first[1](ts);
      }
      await new Promise((r) => setTimeout(r, 20));
    };

    useAppStore.setState({ activePage: 'overview', mainView: 'page' } as never);
    render(
      <ClosureFluentProvider>
        <WorkspaceMainStage isExpanded={false} />
      </ClosureFluentProvider>,
    );

    // Cold switch to world_sandbox -> Frame 1 paints skeleton immediately, NEVER frozen on overview.
    act(() => {
      useAppStore.setState({ activePage: 'world_sandbox' } as never);
    });
    expect(screen.getByTestId('workspace-page-skeleton')).toHaveAttribute(
      'data-pending-page',
      'world_sandbox',
    );
    expect(rafQueue.size).toBeGreaterThan(0);

    // Frame 2 (rAF -> setTimeout(0)) commits world_sandbox into keep-alive.
    await act(async () => {
      await flushNextRaf(16);
    });
    expect(screen.queryByTestId('workspace-page-skeleton')).toBeNull();
    expect(await screen.findByTestId('world-sandbox-page')).toBeInTheDocument();

    // Switch away to cold setting (Frame 1 paints skeleton), then switch BACK to warm world_sandbox:
    // warm keep-alive flips visible immediately with ZERO skeleton!
    act(() => {
      useAppStore.setState({ activePage: 'setting' } as never);
    });
    expect(screen.getByTestId('workspace-page-skeleton')).toHaveAttribute(
      'data-pending-page',
      'setting',
    );
    act(() => {
      useAppStore.setState({ activePage: 'world_sandbox' } as never);
    });
    expect(screen.queryByTestId('workspace-page-skeleton')).toBeNull();
    expect(screen.getByTestId('world-sandbox-page')).toBeVisible();

    // Returning to a standard page (overview) AFTER visiting warm world_sandbox must NOT treat
    // overview as still warm — Frame 1 must paint PageSkeleton and Frame 2 mounts asynchronously!
    act(() => {
      useAppStore.setState({ activePage: 'overview' } as never);
    });
    expect(screen.getByTestId('workspace-page-skeleton')).toHaveAttribute(
      'data-pending-page',
      'overview',
    );
    await act(async () => {
      await flushNextRaf(32);
    });
    expect(screen.queryByTestId('workspace-page-skeleton')).toBeNull();

    // Scope change (worktree revision bump) resets mountedPage so Frame 1 paints PageSkeleton.
    act(() => {
      useAppStore.setState({ projectWorktreeRevision: 2 } as never);
    });
    expect(screen.getByTestId('workspace-page-skeleton')).toHaveAttribute(
      'data-pending-page',
      'overview',
    );
    await act(async () => {
      await flushNextRaf(48);
    });
    expect(screen.queryByTestId('workspace-page-skeleton')).toBeNull();

    // Opening files view (showFiles=true) unmounts standard page; returning paints PageSkeleton.
    act(() => {
      useAppStore.setState({
        mainView: 'files',
        openFiles: [{ path: '/proj/chapters/ch-1.md', name: 'ch-1.md', content: '', dirty: false }],
        activeFilePath: '/proj/chapters/ch-1.md',
      } as never);
    });
    act(() => {
      useAppStore.setState({ mainView: 'page' } as never);
    });
    expect(screen.getByTestId('workspace-page-skeleton')).toHaveAttribute(
      'data-pending-page',
      'overview',
    );
  });
});
