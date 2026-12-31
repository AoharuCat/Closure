import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWriting } from '../src/features/editor/openWriting';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

const CHAPTER = {
  id: 'ch-1',
  title: '第一章',
  sortOrder: 0,
  status: 'draft' as const,
  sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch1.md' }],
};

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
    fs: { readFile: vi.fn(async () => '# 第一章\n') },
    git: { isRepo: vi.fn(async () => false) },
  };
  useAppStore.setState({
    currentProject: { projectId: 'p-nav', name: 'Nav', path: '/proj-nav', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as never);
  useAppStore.setState({
    activePage: 'writing',
    mainView: 'page',
    novelChapters: [CHAPTER],
  } as never);
  useSourceUpdatesStore.setState({ sourceUpdatesMode: 'closed' });
});

afterEach(() => {
  cleanup();
  useSourceUpdatesStore.setState({ sourceUpdatesMode: 'closed' });
});

describe('sourceUpdates overlay auto-close and StatusBar label', () => {
  it('closes batch overlay on setActivePage and openWriting while preserving setActivePage -> showSourceUpdates order', async () => {
    useSourceUpdatesStore.setState({ sourceUpdatesMode: 'batch' });
    useAppStore.getState().setActivePage('outline');
    expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('closed');

    // CommandPalette sequence: setActivePage('writing') then showSourceUpdates('batch').
    useAppStore.getState().setActivePage('writing');
    useSourceUpdatesStore.getState().showSourceUpdates('batch');
    expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('batch');

    await openWriting(CHAPTER);
    expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('closed');
  });

  it('displays localized sourceUpdates.title in StatusBar when activePage is writing and sourceUpdatesMode is batch', () => {
    useSourceUpdatesStore.setState({ sourceUpdatesMode: 'batch' });
    const { container, rerender } = render(<StatusBar />, { wrapper });
    expect(container.querySelector('.status-bar-page')?.textContent).toBe(
      translate('zh-CN', 'sourceUpdates.title'),
    );

    useSourceUpdatesStore.setState({ sourceUpdatesMode: 'closed' });
    rerender(<StatusBar />);
    expect(container.querySelector('.status-bar-page')?.textContent).toBe(
      translate('zh-CN', 'nav.writing'),
    );
  });
});
