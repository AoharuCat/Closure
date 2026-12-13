import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ searchProject: vi.fn(), readFile: vi.fn() }));
vi.mock('../src/shared/api/filesystem', () => api);

import {
  buildHighlightedSnippetWindow,
  SearchPanel,
} from '../src/features/search-panel/SearchPanel';
import { useAppStore } from '../src/shared/store/appStore';

const openFile = vi.fn();
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: { projectId: 'p1', name: 'Novel', path: '/novel', type: 'novel' },
    openFile,
  } as never);
});
afterEach(() => cleanup());

describe('project search panel', () => {
  it('shows only the latest query and opens the exact hit with reveal coordinates', async () => {
    const first = pending<Array<{ path: string; line: number; text: string }>>();
    api.searchProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([{ path: 'chapters/two.md', line: 7, text: 'last hit' }]);
    api.readFile.mockResolvedValue('# Two\nlast hit');
    render(<SearchPanel />);
    const input = screen.getByRole('textbox', { name: 'Search project content…' });
    fireEvent.change(input, { target: { value: 'old' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.change(input, { target: { value: 'last' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const hitButton = await screen.findByRole('button', { name: /Line 7.*last hit/ });
    expect(hitButton.querySelector('mark.search-result-mark')?.textContent).toBe('last');
    await act(async () => first.resolve([{ path: 'notes/old.md', line: 1, text: 'old hit' }]));
    expect(screen.queryByText('old hit')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Chapters' })).toBeInTheDocument();
    expect(hitButton.classList.contains('fui-Button')).toBe(true);
    fireEvent.click(hitButton);
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith('/novel/chapters/two.md', 'two.md', '# Two\nlast hit', {
        reveal: { line: 7, text: 'last hit' },
      }),
    );
  });

  it('drops a stale project result after switching projects', async () => {
    const first = pending<Array<{ path: string; line: number; text: string }>>();
    api.searchProject.mockReturnValue(first.promise);
    render(<SearchPanel />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'scene' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    act(() =>
      useAppStore.setState({
        currentProject: { projectId: 'p2', name: 'Other', path: '/other', type: 'novel' },
      } as never),
    );
    await act(async () => first.resolve([{ path: 'chapters/one.md', line: 2, text: 'scene' }]));
    expect(screen.queryByText('scene', { selector: '.search-result-text' })).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
  });

  it('CR-14: reports a hit file that cannot be read instead of failing silently', async () => {
    api.searchProject.mockResolvedValue([{ path: 'chapters/gone.md', line: 3, text: 'lost hit' }]);
    api.readFile.mockResolvedValue(null);
    render(<SearchPanel />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'lost' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const lostButton = await screen.findByRole('button', { name: /Line 3.*lost hit/ });
    expect(lostButton.querySelector('mark.search-result-mark')?.textContent).toBe('lost');
    fireEvent.click(lostButton);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not open this file/);
    expect(openFile).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Line 3.*lost hit/ })).toBeInTheDocument();
  });

  it('CR-17 & WP-8B: keeps previous results with subtle stale state while typing, clears on empty/clear-button, and announces via status region', async () => {
    api.searchProject
      .mockResolvedValueOnce([
        { path: 'chapters/one.md', line: 1, text: 'alpha' },
        { path: 'notes/b.md', line: 2, text: 'beta' },
      ])
      .mockResolvedValueOnce([]);
    const { container } = render(<SearchPanel />);
    const results = container.querySelector('.search-panel-results')!;
    expect(results).not.toHaveAttribute('aria-live');

    const input = screen.getByRole('textbox', { name: 'Search project content…' });
    fireEvent.change(input, { target: { value: 'hit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2 results');
    expect(results).not.toHaveAttribute('data-stale');
    expect(container.querySelector('.search-result-path')?.getAttribute('title')).toBeNull();

    // Typing a new query before pressing Enter preserves previous results in stale state instead of wiping them.
    fireEvent.change(input, { target: { value: 'next' } });
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(results).toHaveAttribute('data-stale', 'true');

    // Submitting updates results and clears stale marker.
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('No matching content'),
    );
    expect(results).not.toHaveAttribute('data-stale');

    // Compact clear (×) button inside Input clears query, results, and status, and returns focus to input.
    const clearBtn = screen.getByRole('button', { name: 'Clear search' });
    fireEvent.click(clearBtn);
    expect((input as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(input).toHaveFocus();
  });

  it('pins chapters first, collapses project.yaml/JSON metadata at bottom, and wraps hits in <mark>', async () => {
    api.searchProject.mockResolvedValue([
      { path: 'assets\\images\\visual-meta.json', line: 4, text: '"palette": "blue rose"' },
      { path: 'project.yaml', line: 12, text: 'logline: blue rose' },
      { path: 'notes/ideas.md', line: 2, text: 'blue rose draft note' },
      { path: 'chapters/ch01.md', line: 9, text: 'She held a blue rose in silence.' },
    ]);
    const { container } = render(<SearchPanel />);
    const input = screen.getByRole('textbox', { name: 'Search project content…' });
    fireEvent.change(input, { target: { value: 'blue rose' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    await waitFor(() =>
      expect(container.querySelectorAll('.search-result-category').length).toBe(3),
    );
    const categories = Array.from(container.querySelectorAll('.search-result-category')).map((el) =>
      el.getAttribute('data-category'),
    );
    expect(categories).toEqual(['chapters', 'otherFiles', 'metadata']);

    // Chapter match is highlighted with <mark>
    const marks = Array.from(container.querySelectorAll('mark.search-result-mark')).map(
      (m) => m.textContent,
    );
    expect(marks).toContain('blue rose');

    // Technical metadata is collapsed by default and expands on click with normalized forward slashes
    const toggle = container.querySelector<HTMLButtonElement>('.search-result-category-toggle')!;
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('project.yaml')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen.getByText('project.yaml', { selector: '.search-result-path' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('assets/images/visual-meta.json', { selector: '.search-result-path' }),
    ).toBeInTheDocument();
  });

  it('centers mid/late-line matches into the leading snippet window with <mark> while keeping original reveal text', async () => {
    const longZhLine =
      '米浴蹲在最靠北侧的育苗架下，指尖轻轻拂过泥土边缘，终于看见那朵半透明的蓝蔷薇正沿着玻璃幕墙缓缓绽放。';
    const longEnLine =
      'Chapter three begins inside the abandoned rain-soaked conservatory where a glowing blue rose rests on the brass table.';

    const zhSnippet = buildHighlightedSnippetWindow(longZhLine, '蓝蔷薇');
    expect(zhSnippet.startsWith('…')).toBe(true);
    const zhKeyPos = zhSnippet.indexOf('蓝蔷薇');
    expect(zhKeyPos).toBeGreaterThan(0);
    expect(zhKeyPos).toBeLessThanOrEqual(14);
    expect(zhSnippet).toContain('蓝蔷薇正沿着玻璃幕墙');

    const enSnippet = buildHighlightedSnippetWindow(longEnLine, 'blue rose');
    expect(enSnippet.startsWith('…')).toBe(true);
    const enKeyPos = enSnippet.toLowerCase().indexOf('blue rose');
    expect(enKeyPos).toBeGreaterThan(0);
    expect(enKeyPos).toBeLessThanOrEqual(14);
    expect(enSnippet).toContain('blue rose rests');

    api.searchProject.mockResolvedValue([{ path: 'chapters/ch01.md', line: 13, text: longZhLine }]);
    api.readFile.mockResolvedValue(longZhLine);

    const { container } = render(<SearchPanel />);
    const input = screen.getByRole('textbox', { name: 'Search project content…' });
    fireEvent.change(input, { target: { value: '蓝蔷薇' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    const snippetEl = await waitFor(() => {
      const el = container.querySelector('.search-result-text');
      expect(el).not.toBeNull();
      return el!;
    });
    const markEl = snippetEl.querySelector('mark.search-result-mark');
    expect(markEl?.textContent).toBe('蓝蔷薇');
    const renderedText = snippetEl.textContent ?? '';
    expect(renderedText.startsWith('…')).toBe(true);
    expect(renderedText.indexOf('蓝蔷薇')).toBeLessThanOrEqual(14);

    // Clicking the trimmed result still passes the untruncated source line to openFile reveal
    fireEvent.click(snippetEl.closest('button')!);
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith('/novel/chapters/ch01.md', 'ch01.md', longZhLine, {
        reveal: { line: 13, text: longZhLine },
      }),
    );
  });
});
