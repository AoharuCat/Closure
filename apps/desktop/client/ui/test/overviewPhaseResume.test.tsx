import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

// AC3 truthfulness: the overview phase derives from real document state
// (hydration → outline → chapters) and the resume target only appears when the
// currently open file actually belongs to a chapter. Narrative chapter order is
// never presented as edit recency.
const baseProject = { projectId: 'p1', name: 'Project', path: '/project-a', type: 'novel' };

function setState(partial: Record<string, unknown>) {
  useAppStore.setState({
    currentProject: baseProject,
    resolvedLocale: 'en-US',
    creativeFields: {},
    novelChapters: [],
    openFiles: [],
    projectWordCount: 0,
    projectDocumentHydrated: true,
    activeFilePath: null,
    ...partial,
  } as never);
}

function resumeSection() {
  const section = document.querySelector('.overview-resume');
  expect(section).toBeTruthy();
  return within(section as HTMLElement);
}

describe('Overview phase and resume truthfulness', () => {
  beforeEach(() => {
    localStorage.clear();
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      project: { saveProjectMeta: vi.fn(async () => ({ ok: true })) },
      fs: { wordCount: vi.fn(async () => 0) },
    };
    useToastStore.setState({ toasts: [] });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the loading phase without a resume CTA while the project document hydrates', () => {
    setState({ projectDocumentHydrated: false });
    render(<OverviewPage />);
    expect(screen.getByText('Loading project')).toBeTruthy();
    expect(resumeSection().queryByRole('button')).toBeNull();
  });

  it('shows the brief phase for a hydrated project without outline or chapters', () => {
    setState({});
    render(<OverviewPage />);
    expect(screen.getByText('Start shaping the story')).toBeTruthy();
    expect(screen.getByText('Start with the outline to define your story.')).toBeTruthy();
    expect(resumeSection().getByRole('button', { name: 'Open outline' })).toBeTruthy();
  });

  it('shows the setting phase when characters or premise exist without outline or chapters', () => {
    setState({
      creativeFields: {
        asset_cards: [{ id: 'c1', type: 'character', name: 'Hero' }],
      },
      projectWordCount: 1200,
    });
    render(<OverviewPage />);
    expect(screen.getByText('Settings underway — ready to outline')).toBeTruthy();
    expect(screen.queryByText('Start shaping the story')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Open outline' })).toHaveLength(1);
  });

  it('treats outline content with zero chapters as the outline phase, not a fresh project', () => {
    setState({ creativeFields: { outline: { phases: [{ title: 'Act I' }] } } });
    render(<OverviewPage />);
    expect(screen.getByText('Outline ready')).toBeTruthy();
    expect(
      screen.getByText('The outline has content; you can now organize chapters.'),
    ).toBeTruthy();
    expect(screen.queryByText('Start shaping the story')).toBeNull();

    fireEvent.click(resumeSection().getByRole('button', { name: 'Open outline' }));
    expect(useAppStore.getState().activePage).toBe('outline');
  });

  it('manuscript without a matching open file claims no recent edit', () => {
    setState({
      novelChapters: [
        { id: 'c1', title: 'One', sortOrder: 2, sections: [{ contentFile: 'chapters/ch-1.md' }] },
        { id: 'c2', title: 'Two', sortOrder: 1, sections: [{ contentFile: 'chapters/ch-2.md' }] },
      ],
    });
    render(<OverviewPage />);
    expect(screen.getByText('Manuscript in progress')).toBeTruthy();
    expect(screen.getByText('Choose an existing chapter to continue.')).toBeTruthy();
    expect(screen.queryByText('Continue the open chapter.')).toBeNull();
    expect(resumeSection().getByRole('button', { name: 'Open first chapter' })).toBeTruthy();
  });

  it('offers to continue the actually open chapter when its file matches', () => {
    setState({
      activeFilePath: '/project-a/chapters/ch-1.md',
      novelChapters: [
        { id: 'c1', title: 'One', sortOrder: 2, sections: [{ contentFile: 'chapters/ch-1.md' }] },
      ],
    });
    render(<OverviewPage />);
    expect(screen.getByText('Continue the open chapter.')).toBeTruthy();
    expect(resumeSection().getByRole('button', { name: 'Continue writing' })).toBeTruthy();
  });
});
