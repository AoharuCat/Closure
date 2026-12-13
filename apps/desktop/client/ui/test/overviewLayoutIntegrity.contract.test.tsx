import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VisualProductionPlan } from '@closure/shared-contracts';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { OverviewCoverDirectorBanner } from '../src/features/overview/OverviewCoverVisualAnchor';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

const PROJECT_PATH = 'C:/fixture/overview-integrity';
const PROJECT_ID = 'p-overview-integrity';

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

const LONG_SYNOPSIS = Array.from(
  { length: 10 },
  (_, idx) =>
    `第 ${idx + 1} 段：在迷雾港口的钟塔阴影下，年轻的修表匠发现每逢朔月，潮水都会带回一段被世界抹去的旧时光。`,
).join('\n');

function makeCoverPlan(opusFree: boolean): VisualProductionPlan {
  return {
    projectId: PROJECT_ID,
    generatedAt: '2026-12-13T00:00:00.000Z',
    policy: 'auto_propose',
    cadencePreset: 'balanced_webnovel',
    executionOrder: ['cand-cover-a'],
    candidates: [
      {
        candidateId: 'cand-cover-a',
        assetClass: 'book_cover',
        subjectKind: 'book',
        subjectId: PROJECT_ID,
        subjectLabel: '迷雾钟塔',
        decision: 'propose',
        score: 92,
        rationaleZh: '绝不应在英文界面直接裸出的中文理由',
        recommendedWidth: 832,
        recommendedHeight: 1216,
        estimatedAnlas: opusFree ? 0 : 18,
        opusZeroAnlasEligible: opusFree,
        coverSpec: { milestone: 'milestone_a_concept' },
        evidence: [{ signalKey: 'cover_milestone_a_concept', weight: 1, summaryZh: '立项完成' }],
      },
    ],
  } as unknown as VisualProductionPlan;
}

describe('Overview layout, copy, 4-phase and cover banner integrity contract (Phase 3)', () => {
  beforeEach(() => {
    localStorage.clear();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      project: { saveProjectMeta: vi.fn(async () => ({ ok: true })) },
      fs: { wordCount: vi.fn(async () => 4017) },
      visualStudio: {
        assetsList: vi.fn(async () => ({ assets: [] })),
        directorGetPlan: vi.fn(async () => ({
          projectId: PROJECT_ID,
          policy: 'auto_propose',
          cadencePreset: 'balanced_webnovel',
          plan: null,
        })),
        directorDismissCandidate: vi.fn(async () => ({ ok: true })),
      },
    };
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      currentProject: {
        projectId: PROJECT_ID,
        name: '迷雾钟塔',
        path: PROJECT_PATH,
        type: 'novel',
        logline: '修表匠在潮汐间打捞被删改的历史。',
        synopsis: LONG_SYNOPSIS,
      },
      resolvedLocale: 'zh-CN',
      creativeFields: {
        asset_cards: [
          { id: 'c1', type: 'character', name: '林栖' },
          { id: 'c2', type: 'character', name: '顾沉' },
          { id: 'c3', type: 'character', name: '苏砚' },
          { id: 'c4', type: 'character', name: '白鹭' },
        ],
      },
      novelChapters: [],
      openFiles: [],
      projectWordCount: 4017,
      projectDocumentHydrated: true,
      activeFilePath: null,
      visualDirectorPlan: makeCoverPlan(false),
      visualStudioProjectId: PROJECT_ID,
      visualDirectorPolicy: 'auto_propose',
    } as never);
    // Re-assert post-switch hydration state after projectSubscription reacts to currentProject change.
    useAppStore.setState({ projectDocumentHydrated: true } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows setting phase, deduplicates Open Outline CTA, clarifies total words, avoids jargon, and collapses long synopsis cleanly', () => {
    render(<OverviewPage />, { wrapper });

    const resumeSection = document.querySelector('.overview-resume');
    expect(resumeSection).toHaveAttribute('data-phase', 'setting');
    expect(resumeSection).toHaveTextContent('设定已起步，下一步梳理大纲');
    expect(screen.queryByText('开始构思作品')).toBeNull();

    // 2) Deduplicated "打开大纲" CTA across entire page (only 1 in hero resume card, hidden in quick actions)
    const openOutlineButtons = screen.getAllByRole('button', { name: '打开大纲' });
    expect(openOutlineButtons).toHaveLength(1);

    // 3) Words card explicitly labeled as total words with tooltip explaining manuscript + settings + outline
    const wordsCard = screen.getByTestId('overview-stat-words');
    expect(wordsCard).toHaveTextContent('项目总字数');
    expect(wordsCard.getAttribute('title')).toContain('设定集');

    // 4) Natural author-facing gap overview label (no internal "活体缺口树" jargon)
    const gapBtn = screen.getByTestId('overview-living-gap-tree-btn');
    expect(gapBtn).toHaveTextContent('设定缺口全景');
    expect(gapBtn.textContent ?? '').not.toContain('活体缺口树');

    // 5) Long synopsis collapses cleanly with expand/collapse Fluent button & auto-expands on focus
    const synopsisField = screen.getByTestId('overview-synopsis-field');
    expect(synopsisField).toHaveAttribute('data-collapsed', 'true');
    const toggleBtn = screen.getByTestId('overview-synopsis-toggle-btn');
    expect(toggleBtn).toHaveTextContent('展开全文');
    fireEvent.click(toggleBtn);
    expect(synopsisField).toHaveAttribute('data-collapsed', 'false');
    expect(toggleBtn).toHaveTextContent('收起');
    fireEvent.click(toggleBtn);
    expect(synopsisField).toHaveAttribute('data-collapsed', 'true');

    const synopsisTextarea = document.querySelector(
      'textarea.overview-synopsis-text',
    ) as HTMLTextAreaElement;
    expect(synopsisTextarea).toBeTruthy();
    fireEvent.focus(synopsisTextarea);
    expect(synopsisField).toHaveAttribute('data-collapsed', 'false');

    // Verify synopsis CSS enforces exact 6-line clamp (no line 7 peek), native surface fade, and unclipped expand
    const pagesCss = readFileSync(
      resolve(__dirname, '../src/shared/styles/layout/pages.css'),
      'utf8',
    );
    expect(pagesCss).toMatch(
      /\.overview-synopsis-wrap--collapsed\s*\{[^}]*max-height:\s*calc\(6 \* 1\.65em \+ 8px\)/,
    );
    expect(pagesCss).toMatch(
      /\.overview-synopsis-wrap--collapsed::after\s*\{[^}]*var\(--colorNeutralBackground1/,
    );
    expect(pagesCss).toMatch(
      /\.overview-synopsis-wrap--expanded\s*\{[^}]*max-height:\s*none;[^}]*overflow:\s*visible;/,
    );
  });

  it('fixes cover banner missing 面 typo, never leaks Chinese rationaleZh in en-US, restricts green Opus pill, and persists dismiss', () => {
    const { unmount } = render(
      <OverviewCoverDirectorBanner
        projectId={PROJECT_ID}
        projectName="迷雾钟塔"
        hasCoverImage={false}
        chapterCount={0}
        hasPremiseInfo={true}
      />,
      { wrapper },
    );

    const bannerZh = screen.getByTestId('overview-cover-director-hint');
    expect(bannerZh.textContent ?? '').toContain('立项概念封面');
    expect(bannerZh.textContent ?? '').not.toContain('立项概念封并');
    expect(bannerZh.textContent ?? '').not.toContain('绝不应在英文界面直接裸出的中文理由');
    // Non-Opus-free candidate must NOT apply green .overview-cover-director__opus class
    expect(bannerZh.querySelector('.overview-cover-director__opus')).toBeNull();
    unmount();

    // Switch to en-US with Opus-free candidate -> localized English text, zero Chinese leak, green Opus badge shown
    useAppStore.setState({
      resolvedLocale: 'en-US',
      visualDirectorPlan: makeCoverPlan(true),
    } as never);
    const { unmount: unmountEn } = render(
      <OverviewCoverDirectorBanner
        projectId={PROJECT_ID}
        projectName="Mist Belltower"
        hasCoverImage={false}
        chapterCount={0}
        hasPremiseInfo={true}
      />,
      { wrapper },
    );
    const bannerEn = screen.getByTestId('overview-cover-director-hint');
    expect(bannerEn.textContent ?? '').not.toMatch(/[\u4e00-\u9fff]/);
    expect(bannerEn.querySelector('.overview-cover-director__opus')).not.toBeNull();

    // Clicking Dismiss persists across unmount/remount for the same projectId
    fireEvent.click(screen.getByTestId('overview-cover-director-dismiss-btn'));
    expect(screen.queryByTestId('overview-cover-director-hint')).toBeNull();

    // Even after visualDirectorPlan removes the candidate (falling back to milestone_a_concept), banner MUST NOT resurrect
    useAppStore.setState({
      visualDirectorPlan: {
        ...makeCoverPlan(true),
        candidates: [],
        executionOrder: [],
      } as never,
    } as never);
    expect(screen.queryByTestId('overview-cover-director-hint')).toBeNull();
    unmountEn();

    const { rerender } = render(
      <OverviewCoverDirectorBanner
        projectId={PROJECT_ID}
        projectName="Mist Belltower"
        hasCoverImage={false}
        chapterCount={0}
        hasPremiseInfo={true}
      />,
      { wrapper },
    );
    expect(screen.queryByTestId('overview-cover-director-hint')).toBeNull();

    // Switching to another projectId immediately displays its banner on first render without leaking old dismissed state
    rerender(
      <OverviewCoverDirectorBanner
        projectId="p-other-project"
        projectName="Second Book"
        hasCoverImage={false}
        chapterCount={0}
        hasPremiseInfo={true}
      />,
    );
    expect(screen.getByTestId('overview-cover-director-hint')).toBeInTheDocument();
  });
});
