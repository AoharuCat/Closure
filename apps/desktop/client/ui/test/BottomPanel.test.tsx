import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BottomPanel } from '../src/features/bottom-panel/BottomPanel';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';

describe('BottomPanel de-stacking, WAI-ARIA tablist & TaskFeedPanel', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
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
      resolvedLocale: 'en-US',
      activeBottomTab: 'output',
      bottomPanelOpen: true,
      outputEntries: [],
      bgTasks: [],
      currentProject: null,
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders WAI-ARIA tablist/tab/tabpanel semantics with roving ArrowLeft/ArrowRight/Home/End navigation', () => {
    render(
      <ClosureFluentProvider>
        <BottomPanel />
      </ClosureFluentProvider>,
    );

    const tablist = screen.getByRole('tablist', { name: 'Bottom Panel Tabs' });
    expect(tablist).toBeInTheDocument();

    const outputTab = screen.getByRole('tab', { name: 'Output' });
    const tasksTab = screen.getByRole('tab', { name: 'Tasks' });
    const lintTab = screen.getByRole('tab', { name: 'AI Lint' });

    expect(outputTab).toHaveAttribute('aria-selected', 'true');
    expect(outputTab).not.toHaveAttribute('aria-pressed');
    expect(tasksTab).toHaveAttribute('aria-selected', 'false');
    expect(tasksTab).toHaveAttribute('tabindex', '-1');

    const tabpanel = screen.getByRole('tabpanel');
    expect(tabpanel).toHaveAttribute('id', outputTab.getAttribute('aria-controls'));

    fireEvent.keyDown(outputTab, { key: 'ArrowRight' });
    expect(useAppStore.getState().activeBottomTab).toBe('tasks');
    expect(tasksTab).toHaveAttribute('aria-selected', 'true');
    expect(tasksTab).toHaveFocus();

    fireEvent.keyDown(tasksTab, { key: 'End' });
    expect(useAppStore.getState().activeBottomTab).toBe('lint');
    expect(lintTab).toHaveFocus();

    fireEvent.keyDown(lintTab, { key: 'Home' });
    expect(useAppStore.getState().activeBottomTab).toBe('output');
    expect(outputTab).toHaveFocus();
  });

  it('lifts Output clear action into BottomPanel header and eliminates stacked .output-console-toolbar', () => {
    useAppStore.setState({
      activeBottomTab: 'output',
      outputEntries: [
        {
          id: 'o1',
          timestamp: 1_700_000_000_000,
          source: 'Build',
          text: 'Compiled cleanly',
          level: 'info',
        },
      ],
    } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <BottomPanel />
      </ClosureFluentProvider>,
    );

    expect(container.querySelector('.output-console-toolbar')).toBeNull();
    const headerActions = container.querySelector('.closure-panel__actions')!;
    const clearBtn = screen.getByRole('button', { name: 'Clear output' });
    expect(headerActions.contains(clearBtn)).toBe(true);
    expect(clearBtn).not.toBeDisabled();

    fireEvent.click(clearBtn);
    expect(useAppStore.getState().outputEntries).toEqual([]);
    expect(screen.getByRole('button', { name: 'Clear output' })).toBeDisabled();
  });

  it('lifts Tasks clear-completed action into BottomPanel header and renders PanelEmpty when empty', () => {
    useAppStore.setState({
      activeBottomTab: 'tasks',
      bgTasks: [],
    } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <BottomPanel />
      </ClosureFluentProvider>,
    );

    expect(container.querySelector('.closure-panel-empty.task-feed-empty')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear completed' })).toBeNull();

    act(() => {
      useAppStore.setState({
        bgTasks: [
          { id: 't1', label: 'Running index', status: 'running', createdAt: 1_700_000_000_000 },
          { id: 't2', label: 'Finished export', status: 'completed', createdAt: 1_700_000_001_000 },
        ],
      } as any);
    });

    const headerActions = container.querySelector('.closure-panel__actions')!;
    const clearDoneBtn = screen.getByRole('button', { name: 'Clear completed' });
    expect(headerActions.contains(clearDoneBtn)).toBe(true);
    // TaskFeedPanel body itself must not render a second toolbar row.
    expect(container.querySelector('.task-feed')?.querySelectorAll('button').length).toBe(2); // cancel + dismiss row icons only

    fireEvent.click(clearDoneBtn);
    expect(useAppStore.getState().bgTasks.map((t) => t.id)).toEqual(['t1']);
    expect(screen.queryByRole('button', { name: 'Clear completed' })).toBeNull();
  });

  it('cssLock: TaskFeedPanel.css and LintPanel.css enforce >= 12px typography floor', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const taskCss = readFileSync(
      resolve(here, '../src/features/tasks/TaskFeedPanel.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    const lintCss = readFileSync(
      resolve(here, '../src/features/bottom-panel/LintPanel.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');

    for (const css of [taskCss, lintCss]) {
      expect(css).not.toMatch(/font-size:\s*(10|11)px/);
      expect(css).not.toMatch(/--text-2xs/);
      expect(css).not.toMatch(/--text-xs\b/);
    }
  });
});
