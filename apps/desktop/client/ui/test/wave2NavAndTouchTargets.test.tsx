// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SideNav } from '../src/features/side-nav/SideNav';
import {
  EXTENDED_NAV_PAGE_IDS,
  extendedNavItems,
  primaryLibraryItems,
} from '../src/features/side-nav/navItems';
import { ProjectsWelcome } from '../src/widgets/projects/ProjectsWelcome';
import { Step2ModelConnect } from '../src/features/onboarding/steps/Step2ModelConnect';
import { WritingChapterSidebar } from '../src/features/writing/WritingChapterSidebar';
import { WritingVisualAnchorCard } from '../src/features/writing/referenceDrawer/WritingVisualAnchorCard';
import { AtlasTemporalBar } from '../src/features/atlas/AtlasTemporalBar';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const uiRoot = resolve(__dirname, '..');
const readSrc = (rel: string) => readFileSync(resolve(uiRoot, 'src', rel), 'utf8');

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
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    locale: 'zh-CN',
    activePage: 'overview',
    mainView: 'page',
    projectTreeOpen: false,
    agentPanelOpen: false,
    agentExpanded: false,
    settingsDialogOpen: false,
    modelConfig: { keys: [] },
    visualAssets: [],
    visualDirectorCandidates: [],
    onboarding: undefined,
  } as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Wave 2 Slice W2-B: SideNav progressive disclosure & M2 CSS', () => {
  it('folds 5 extended items under More Tools by default and opens on click', () => {
    expect(primaryLibraryItems.map((i) => i.id)).toEqual([
      'setting',
      'character_graph',
      'world_map',
    ]);
    expect(extendedNavItems.map((i) => i.id)).toEqual([
      'materials',
      'decon',
      'craft',
      'image_gen',
      'assets',
    ]);
    expect(EXTENDED_NAV_PAGE_IDS.has('materials')).toBe(true);

    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );

    const toggle = screen.getByTestId('sidenav-more-tools-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: translate('zh-CN', 'nav.materials') })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: translate('zh-CN', 'nav.materials') })).toBeTruthy();
    expect(screen.getByRole('button', { name: translate('zh-CN', 'nav.imageGen') })).toBeTruthy();
  });

  it('auto-expands More Tools when an extended page is active (both icon rail and labelled)', () => {
    useAppStore.setState({ activePage: 'image_gen', mainView: 'page' } as never);
    render(
      <ClosureFluentProvider>
        <SideNav labelled={false} />
      </ClosureFluentProvider>,
    );

    const toggle = screen.getByTestId('sidenav-more-tools-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const activeBtn = screen.getByRole('button', { name: translate('zh-CN', 'nav.imageGen') });
    expect(activeBtn).toHaveAttribute('aria-current', 'page');
  });

  it('allows collapsing and re-expanding More Tools while an extended page is active', () => {
    useAppStore.setState({ activePage: 'materials', mainView: 'page' } as never);
    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );

    const toggle = screen.getByTestId('sidenav-more-tools-toggle');
    const materialsLabel = translate('zh-CN', 'nav.materials');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute(
      'aria-label',
      translate('zh-CN', 'nav.moreToolsActiveAria', { count: extendedNavItems.length }),
    );
    expect(toggle).not.toHaveAttribute('aria-current');
    expect(toggle.className).not.toContain('icon-rail-more-toggle--has-active');
    expect(screen.getByRole('button', { name: materialsLabel })).toHaveAttribute(
      'aria-current',
      'page',
    );

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute(
      'aria-label',
      translate('zh-CN', 'nav.expandMoreTools', { count: extendedNavItems.length }),
    );
    expect(toggle).toHaveAttribute('aria-current', 'page');
    expect(toggle.className).toContain('icon-rail-more-toggle--has-active');
    expect(screen.queryByRole('button', { name: materialsLabel })).toBeNull();
    const hiddenMaterials = screen.getByRole('button', { name: materialsLabel, hidden: true });
    expect(hiddenMaterials).not.toHaveAttribute('aria-current');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute(
      'aria-label',
      translate('zh-CN', 'nav.moreToolsActiveAria', { count: extendedNavItems.length }),
    );
    expect(toggle).not.toHaveAttribute('aria-current');
    expect(toggle.className).not.toContain('icon-rail-more-toggle--has-active');
    expect(screen.getByRole('button', { name: materialsLabel })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('highlights icon-rail toggle when collapsed on active extended page and settles on transitionend', () => {
    useAppStore.setState({ activePage: 'materials', mainView: 'page' } as never);
    const { container } = render(
      <ClosureFluentProvider>
        <SideNav labelled={false} />
      </ClosureFluentProvider>,
    );

    const toggle = screen.getByTestId('sidenav-more-tools-toggle');
    const collapseEl = container.querySelector('.icon-rail-more-collapse')!;
    expect(collapseEl).toHaveAttribute('data-open', 'true');
    expect(collapseEl).toHaveAttribute('data-settled', 'true');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-current', 'page');
    expect(toggle.className).toContain('icon-rail-more-toggle--has-active');
    expect(toggle.className).toContain('icon-rail-btnActive');
    expect(collapseEl).toHaveAttribute('data-open', 'false');
    expect(collapseEl).not.toHaveAttribute('data-settled');

    fireEvent.click(toggle);
    expect(collapseEl).toHaveAttribute('data-open', 'true');
    expect(collapseEl).not.toHaveAttribute('data-settled');
    fireEvent.transitionEnd(collapseEl, { propertyName: 'grid-template-rows' });
    expect(collapseEl).toHaveAttribute('data-settled', 'true');
  });

  it('auto-expands More Tools again when navigating away to writing and back to materials', () => {
    useAppStore.setState({ activePage: 'materials', mainView: 'page' } as never);
    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );

    const toggle = screen.getByTestId('sidenav-more-tools-toggle');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    act(() => {
      useAppStore.setState({ activePage: 'writing', mainView: 'page' } as never);
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    act(() => {
      useAppStore.setState({ activePage: 'materials', mainView: 'page' } as never);
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen.getByRole('button', { name: translate('zh-CN', 'nav.materials') }),
    ).toHaveAttribute('aria-current', 'page');
  });

  it('stays consistent under rapid repeated toggle clicks', () => {
    const { container } = render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );

    const toggle = screen.getByTestId('sidenav-more-tools-toggle');
    const collapseEl = container.querySelector('.icon-rail-more-collapse')!;
    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(toggle);
    }
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(collapseEl).toHaveAttribute('data-open', 'true');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(collapseEl).toHaveAttribute('data-open', 'false');
  });

  it('preserves 2B hover reveal & Wave 1 clamp while disabling width transition under .icon-rail--motion', () => {
    const sidebarCss = readSrc('shared/styles/layout/sidebar.css');
    expect(sidebarCss).toContain('.icon-rail--motion .icon-rail-btn');
    expect(sidebarCss).toContain('@keyframes closure-nav-label-fade-in');
    expect(sidebarCss).toContain('width: calc(var(--nav-reveal-width) + 12px)');
    expect(sidebarCss).toContain('width: var(--nav-reveal-width);');
    expect(sidebarCss).toMatch(
      /\.icon-rail--motion \.icon-rail-btn\s*\{[^}]*transition:\s*background-color/,
    );
  });

  it('P1-4: gives collapsed More Tools collapse wrapper full 2B hover reveal runway without widening .icon-rail-bottom', () => {
    const sidebarCss = readSrc('shared/styles/layout/sidebar.css');
    expect(sidebarCss).toMatch(
      /\.icon-rail:not\(\.icon-rail--labelled\) \.icon-rail-group--more\s*\{[^}]*align-items:\s*flex-start;/,
    );
    expect(sidebarCss).toMatch(
      /\.icon-rail:not\(\.icon-rail--labelled\) \.icon-rail-more-collapse\s*\{[^}]*width:\s*calc\(var\(--nav-reveal-width\)\s*\+\s*12px\);/,
    );
    expect(sidebarCss).toMatch(
      /\.icon-rail:not\(\.icon-rail--labelled\) \.icon-rail-more-items\s*\{[^}]*align-items:\s*flex-start;/,
    );
    expect(sidebarCss).toMatch(
      /\.icon-rail\.icon-rail--motion:not\(\.icon-rail--labelled\) \.icon-rail-more-collapse\s*\{[^}]*width:\s*100%;/,
    );
    expect(sidebarCss).toMatch(
      /\.icon-rail:not\(\.icon-rail--labelled\) \.icon-rail-bottom\s*\{[^}]*width:\s*100%;/,
    );
  });
});

describe('Wave 2 Slice W2-B: ProjectsWelcome empty-shelf dedup', () => {
  it('hides showcase link when showShowcaseLink is false while defaulting to visible', () => {
    const { rerender } = render(
      <ClosureFluentProvider>
        <ProjectsWelcome
          greeting="你好"
          subtitle="欢迎"
          newLabel="新建"
          openLabel="打开"
          onNew={vi.fn()}
          onOpen={vi.fn()}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('welcome-open-showcase-btn')).toBeTruthy();

    rerender(
      <ClosureFluentProvider>
        <ProjectsWelcome
          greeting="你好"
          subtitle="欢迎"
          newLabel="新建"
          openLabel="打开"
          onNew={vi.fn()}
          onOpen={vi.fn()}
          showShowcaseLink={false}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('welcome-open-showcase-btn')).toBeNull();
  });
});

describe('Wave 2 Slice W2-B: Onboarding Step 2 & 24px step dots', () => {
  it('renders refresh inline in Step 2 header and hides idle offline status banner', () => {
    const onRefresh = vi.fn();
    render(
      <ClosureFluentProvider>
        <Step2ModelConnect
          t={(k, v) => translate('en-US', k, v)}
          byId={new Map()}
          onOpenSettings={vi.fn()}
          onRefresh={onRefresh}
        />
      </ClosureFluentProvider>,
    );

    expect(screen.queryByTestId('onboarding-model-readiness')).toBeNull();
    const refreshBtn = screen.getByRole('button', {
      name: translate('en-US', 'guide.v3.header.refreshStatus'),
    });
    expect(refreshBtn.closest('.closure-onb-step__header--row')).not.toBeNull();
    fireEvent.click(refreshBtn);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('expands .closure-onb-step-dot to 24px touch target and moves pill radius to ::after', () => {
    const css = readSrc('features/onboarding/OnboardingStage.css');
    expect(css).toMatch(
      /\.closure-onb-step-dot\s*\{[^}]*min-width:\s*24px;[^}]*min-height:\s*24px;/,
    );
    expect(css).toMatch(
      /\.closure-onb-step-dot::after\s*\{[^}]*border-radius:\s*var\(--radius-pill\);/,
    );
    const outerDotBlock = css.match(/\.closure-onb-step-dot\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(outerDotBlock).not.toContain('border-radius: var(--radius-pill)');
  });
});

describe('Wave 2 Slice W2-B: Writing sidebar, visual anchor rows & Atlas volume ribbon', () => {
  it('softens chapter sync counter badge and sets 28px minimum row height', () => {
    const { container } = render(
      <ClosureFluentProvider>
        <WritingChapterSidebar
          projectPath="/tmp/demo"
          novelChapters={[
            { id: 'ch-1', title: 'Chapter 1', sortOrder: 0, status: 'draft', sections: [] },
          ]}
          chapterPositionMap={new Map()}
          writingChapterId="ch-1"
          chapterDerivationByChapter={{ 'ch-1': { stale: true } }}
          chapterStorySyncDrafts={{}}
          observedPaused={false}
          chaptersTitle="Chapters"
          chaptersHint="Click to edit"
          staleLabel="Pending sync"
          storySyncDraftLabel="Sync draft"
          sourcesLabel="Sources"
          batchSyncTooltip="Batch sync"
          formatUnnamedChapter={(id) => id}
          onOpenChapter={vi.fn()}
          onOpenStorySyncDraft={vi.fn()}
          onShowChapterSources={vi.fn()}
          onShowBatchSources={vi.fn()}
        />
      </ClosureFluentProvider>,
    );

    const badge = container.querySelector('.writing-chapters-sync-count');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('1');
    expect(container.querySelector('.writing-chapter-stale')).not.toBeNull();
    const writingCss = readSrc('features/writing/writing.css');
    expect(writingCss).toMatch(/\.writing-chapter-open\s*\{[^}]*min-height:\s*28px;/);
  });

  it('keeps bound location thumbnail while rendering unbound locations as single-row buttons', () => {
    useAppStore.setState({
      visualAssets: [
        {
          assetId: 'loc-asset-1',
          projectId: 'p1',
          subjectType: 'location',
          subjectId: 'loc-bound',
          status: 'adopted',
          relativePath: 'visual/loc-bound.png',
          mimeType: 'image/png',
          width: 512,
          height: 256,
          createdAt: 1,
          updatedAt: 2,
          spoilerChapterOrdinal: null,
        },
      ],
    } as never);

    render(
      <ClosureFluentProvider>
        <WritingVisualAnchorCard
          projectPath="/tmp/p1"
          projectId="p1"
          chapterId="ch-1"
          alignedCharacters={[]}
          alignedPropsAndLocations={[
            {
              id: 'loc-bound',
              name: 'Moon Tower',
              cardType: 'location',
              summary: '',
              inOutline: true,
              inText: false,
            } as never,
            {
              id: 'loc-unbound',
              name: 'Old Pier',
              cardType: 'location',
              summary: '',
              inOutline: true,
              inText: false,
            } as never,
          ]}
        />
      </ClosureFluentProvider>,
    );

    const group = screen.getByTestId('writing-ref-location-anchors');
    const boundEl = group.querySelector('[data-writing-visual-location="loc-bound"]')!;
    const unboundEl = group.querySelector('[data-writing-visual-location="loc-unbound"]')!;
    expect(boundEl.querySelector('img')).not.toBeNull();
    expect(unboundEl.className).toContain('writing-ref-visual-loc-empty-row');
    expect(unboundEl.querySelector('img')).toBeNull();
    expect(within(unboundEl as HTMLElement).getByText('Old Pier')).toBeTruthy();
  });

  it('renders Atlas volume ribbon as accessible 18px Fluent buttons without pill radius', () => {
    const onAsOfChapterChange = vi.fn();
    render(
      <ClosureFluentProvider>
        <AtlasTemporalBar
          mode="playback"
          asOfChapterOrdinal={1}
          chapters={[
            { ordinal: 1, chapterId: 'c1', title: 'Ch 1', volumeIndex: 0 },
            { ordinal: 2, chapterId: 'c2', title: 'Ch 2', volumeIndex: 1 },
          ]}
          volumes={[
            { volumeIndex: 0, title: 'Volume One', startOrdinal: 1, endOrdinal: 1 },
            { volumeIndex: 1, title: 'Volume Two', startOrdinal: 2, endOrdinal: 2 },
          ]}
          eventTicks={[]}
          characters={[]}
          viewpointId={undefined}
          horizonMode="map_view"
          showLockedOutline={false}
          onModeChange={vi.fn()}
          onAsOfChapterChange={onAsOfChapterChange}
          onViewpointChange={vi.fn()}
          onHorizonModeChange={vi.fn()}
          onShowLockedOutlineChange={vi.fn()}
        />
      </ClosureFluentProvider>,
    );

    const ribbon = document.querySelector('.atlas-volume-ribbon')!;
    expect(ribbon).toHaveAttribute('role', 'group');
    expect(ribbon).not.toHaveAttribute('aria-hidden');
    const vol2Btn = screen.getByRole('button', { name: 'Volume Two' });
    expect(vol2Btn).not.toHaveAttribute('tabindex', '-1');
    fireEvent.click(vol2Btn);
    expect(onAsOfChapterChange).toHaveBeenCalledWith(2);

    const atlasCss = readSrc('features/atlas/atlas.css');
    expect(atlasCss).toMatch(/\.atlas-volume-ribbon\s*\{[^}]*height:\s*18px;/);
    const ribbonBlock = atlasCss.match(/\.atlas-volume-ribbon\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(ribbonBlock).not.toContain('border-radius: var(--radius-pill)');
    expect(atlasCss).toMatch(/\.atlas-volume-seg\.atlas-volume-seg::after\s*\{[^}]*height:\s*4px;/);
  });
});
