import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOW = Math.floor(Date.now() / 1000);
const SHOWCASE_LOG = [
  {
    oid: '50fe0e0aaaaaaaaa',
    parents: ['1111111bbbbbbbbb'],
    message: 'v3: 第三章旧钟楼修订稿',
    author: 'Closure',
    timestamp: NOW - 300,
    tag: 'ch03',
  },
  {
    oid: '1111111bbbbbbbbb',
    parents: [],
    message: 'v1: 示范书初始化',
    author: 'Closure',
    timestamp: NOW - 600,
  },
];

const apiMocks = vi.hoisted(() => ({
  gitIsRepo: vi.fn(async () => true),
  gitLog: vi.fn(async () => SHOWCASE_LOG),
  gitListBranches: vi.fn(async () => ['main']),
  gitCurrentBranch: vi.fn(async () => 'main'),
  gitCommitDiff: vi.fn(async () => [
    { filepath: '.closure/showcase-template-stamp.json', status: 'added' },
    { filepath: '.gitignore', status: 'added' },
    { filepath: 'chapters/ch03.md', status: 'modified' },
  ]),
  gitCreateNode: vi.fn(async () => ({ oid: 'new' })),
  gitCheckoutBranch: vi.fn(async () => {}),
  gitCreateBranch: vi.fn(async () => {}),
  gitInit: vi.fn(async () => ({ initialized: true })),
  gitStatusCount: vi.fn(async () => 0),
  gitRestoreVersion: vi.fn(async () => ({ state: 'restored' })),
  gitFileAtCommit: vi.fn(async () => '# 第三章'),
}));
vi.mock('../src/shared/api/git', () => apiMocks);

import { TimelinePanel, isHiddenInternalGitPath } from '../src/features/timeline/TimelinePanel';
import { useAppStore } from '../src/shared/store/appStore';

describe('TimelinePanel sandbox readonly & internal path filtering (M-P0-05 / P1-8)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.values(apiMocks).forEach((fn) => fn.mockClear());
    apiMocks.gitLog.mockResolvedValue(SHOWCASE_LOG);
    apiMocks.gitCommitDiff.mockResolvedValue([
      { filepath: '.closure/showcase-template-stamp.json', status: 'added' },
      { filepath: '.gitignore', status: 'added' },
      { filepath: 'chapters/ch03.md', status: 'modified' },
    ]);
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: '魔法少女米浴',
        path: '/sandbox/00000',
        type: 'novel',
        isSandboxShowcase: true,
      },
      agentRunStates: {},
      resolvedLocale: 'zh-CN',
    } as never);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { onToolEvent: () => () => {} },
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('identifies internal .closure/ and .gitignore paths accurately', () => {
    expect(isHiddenInternalGitPath('.closure/showcase-template-stamp.json')).toBe(true);
    expect(isHiddenInternalGitPath('.\\.closure\\meta.json')).toBe(true);
    expect(isHiddenInternalGitPath('.gitignore')).toBe(true);
    expect(isHiddenInternalGitPath('chapters/ch03.md')).toBe(false);
    expect(isHiddenInternalGitPath('project.yaml')).toBe(false);
  });

  it('disables write controls, hides .closure/ internal files, and preserves read-only diff inspection in 00000 sandbox', async () => {
    render(<TimelinePanel />);
    await screen.findByText('v3: 第三章旧钟楼修订稿');

    expect(screen.getByTestId('timeline-sandbox-readonly-notice')).toBeTruthy();
    expect(screen.getByTestId('timeline-header-create-if-btn')).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存进度' })).toBeDisabled();
    expect(screen.getByTestId('timeline-branch-select')).toBeDisabled();

    const branchButtons = screen.getAllByRole('button', { name: '从此处分支' });
    branchButtons.forEach((btn) => expect(btn).toBeDisabled());

    const compareButtons = screen.getAllByRole('button', { name: '查看这个版本的改动' });
    fireEvent.click(compareButtons[0]!);

    await screen.findByText('chapters/ch03.md');
    expect(screen.queryByText('.closure/showcase-template-stamp.json')).toBeNull();
    expect(screen.queryByText('.gitignore')).toBeNull();
    expect(screen.getByTestId('timeline-hidden-internal-hint').textContent).toContain('2');

    // Read-only diff inspection button stays enabled
    expect(screen.getByTestId('timeline-inspect-file-chapters/ch03.md')).not.toBeDisabled();

    // Restore button is disabled and shows read-only hint
    const restoreBtn = screen.getByRole('button', { name: '恢复到此版本' });
    expect(restoreBtn).toBeDisabled();
    expect(screen.getByTestId('timeline-restore-readonly-hint')).toBeTruthy();

    fireEvent.click(restoreBtn);
    await waitFor(() => {
      expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
    });
  });
});
