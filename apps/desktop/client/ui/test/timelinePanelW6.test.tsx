/**
 * W6（design §12.1 / prd R10.1）：版本历史专项视觉的行为契约。
 *
 *   - 提交图配色走主题预设 CSS 类（timeline-lane--c{n}），不再在 TSX 写颜色属性；
 *   - HEAD 行：光晕环 + 当前分支胶囊；合并节点 = 空心圆类；
 *   - 提交行双行（说明 / 时间 · 作者 · 变更数），行尾操作收在 hover 区；
 *   - 变更列表状态 = 图标 + 文字（不只靠颜色）；
 *   - 新提交（顶部新增）挂一次入场类；首次加载 / 无新增不挂。
 * git 调用、恢复预检、确认流程不在此测（timelineRestoreRunGuard 已覆盖）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOW = Math.floor(Date.now() / 1000);
const BASE_LOG = [
  {
    oid: 'c3merge000000000',
    parents: ['c2aaaaaaaaaaaaaa', 'b1bbbbbbbbbbbbbb'],
    message: '合并支线',
    author: 'Ann',
    timestamp: NOW,
    tag: 'v1',
  },
  {
    oid: 'c2aaaaaaaaaaaaaa',
    parents: ['c1aaaaaaaaaaaaaa'],
    message: '第二版\n详细说明',
    author: 'Ann',
    timestamp: NOW - 60,
  },
  {
    oid: 'b1bbbbbbbbbbbbbb',
    parents: ['c1aaaaaaaaaaaaaa'],
    message: '支线尝试',
    author: 'Bo',
    timestamp: NOW - 120,
  },
  {
    oid: 'c1aaaaaaaaaaaaaa',
    parents: [],
    message: '项目创建',
    author: 'Closure',
    timestamp: NOW - 180,
  },
];

const apiMocks = vi.hoisted(() => ({
  gitIsRepo: vi.fn(async () => true),
  gitLog: vi.fn(async () => [] as unknown[]),
  gitListBranches: vi.fn(async () => ['main', 'side']),
  gitCurrentBranch: vi.fn(async () => 'main'),
  gitCommitDiff: vi.fn(async () => [
    { filepath: 'chapters/01.md', status: 'modified' },
    { filepath: 'chapters/02.md', status: 'added' },
    { filepath: 'old.md', status: 'deleted' },
  ]),
  gitCreateNode: vi.fn(async () => ({ oid: 'x' })),
  gitCheckoutBranch: vi.fn(async () => {}),
  gitCreateBranch: vi.fn(async () => {}),
  gitInit: vi.fn(async () => ({ initialized: true })),
  gitStatusCount: vi.fn(async () => 0),
  gitRestoreVersion: vi.fn(async () => ({ oid: 'newoid1' })),
  gitFileAtCommit: vi.fn(async () => null),
}));
vi.mock('../src/shared/api/git', () => apiMocks);

import { TimelinePanel, computeGraph } from '../src/features/timeline/TimelinePanel';
import { formatCommitDisplayTitle } from '../src/features/timeline/timelineCommitLabel';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

let toolEventListener: ((data: { type: string }) => void) | null = null;

describe('W6 version history visuals', () => {
  beforeEach(() => {
    apiMocks.gitLog.mockResolvedValue(BASE_LOG);
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'P', path: '/proj', type: 'novel' },
      agentRunStates: {},
      resolvedLocale: 'zh-CN',
    } as never);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        onToolEvent: (cb: (data: { type: string }) => void) => {
          toolEventListener = cb;
          return () => {
            toolEventListener = null;
          };
        },
      },
    };
  });

  afterEach(() => {
    cleanup();
    toolEventListener = null;
  });

  async function renderList() {
    const view = render(<TimelinePanel />);
    await screen.findByText('第二版');
    return view;
  }

  it('graph colours come from preset lane classes (no inline stroke/fill colours)', async () => {
    const { container } = await renderList();
    const lines = container.querySelectorAll('.timeline-graph-line');
    expect(lines.length).toBeGreaterThan(0);
    lines.forEach((el) => {
      expect(el.getAttribute('stroke')).toBeNull();
      expect([...el.classList].some((c) => /^timeline-lane--c\d$/.test(c))).toBe(true);
    });
    container.querySelectorAll('.timeline-graph-node').forEach((el) => {
      expect(el.getAttribute('fill')).toBeNull();
    });
  });

  it('HEAD row: halo ring + current-branch pill; merge commit renders a hollow node', async () => {
    const { container } = await renderList();
    const rows = container.querySelectorAll('.timeline-commit');
    expect(rows[0]?.classList.contains('is-head')).toBe(true);
    expect(rows[0]?.querySelector('.timeline-graph-halo')).not.toBeNull();
    expect(rows[0]?.querySelector('.timeline-branch-pill')?.textContent).toBe('main');
    expect(rows[0]?.querySelector('.timeline-graph-node--merge')).not.toBeNull();
    expect(rows[1]?.querySelector('.timeline-graph-halo')).toBeNull();
    expect(rows[1]?.querySelector('.timeline-graph-node--merge')).toBeNull();
  });

  it('two-line row: first message line + "time · author"; actions sit in the hover area', async () => {
    const { container } = await renderList();
    const row = container.querySelectorAll('.timeline-commit')[1] as HTMLElement;
    expect(row.querySelector('.timeline-commit-text')?.textContent).toBe('第二版');
    expect(row.querySelector('.timeline-commit-meta')?.textContent).toBe('1分钟前 · Ann');
    const actions = row.querySelector('.timeline-commit-actions') as HTMLElement;
    expect(actions.querySelector('[aria-label="查看这个版本的改动"]')).not.toBeNull();
    expect(actions.querySelector('[aria-label="从此处分支"]')).not.toBeNull();
  });

  it('selecting shows status icon + text per file and the change count in the meta line', async () => {
    const { container } = await renderList();
    const row = container.querySelectorAll('.timeline-commit')[1] as HTMLElement;
    fireEvent.click(row.querySelector('[aria-label="查看这个版本的改动"]') as HTMLElement);
    await screen.findByText('chapters/02.md');
    const statuses = [...container.querySelectorAll('.timeline-diff-status')].map(
      (el) => el.textContent,
    );
    expect(statuses).toEqual(['修改', '新增', '删除']);
    container.querySelectorAll('.timeline-diff-status').forEach((el) => {
      expect(el.querySelector('svg')).not.toBeNull();
    });
    expect(row.dataset.selected).toBe('true');
    expect(row.querySelector('.timeline-commit-meta')?.textContent).toBe(
      '1分钟前 · Ann · 3 个文件变更',
    );
  });

  it('a commit added on top slides in once; the initial load does not', async () => {
    const { container } = await renderList();
    expect(container.querySelector('.closure-timeline-commit--fresh')).toBeNull();

    apiMocks.gitLog.mockResolvedValue([
      {
        oid: 'c4newnewnewnewne',
        parents: ['c3merge000000000'],
        message: '新节点',
        author: 'Ann',
        timestamp: NOW,
      },
      ...BASE_LOG,
    ]);
    await act(async () => {
      toolEventListener?.({ type: 'git:changed' });
    });
    await waitFor(() => expect(screen.getByText('新节点')).toBeTruthy());
    const fresh = container.querySelectorAll('.closure-timeline-commit--fresh');
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.textContent).toContain('新节点');
  });

  it('4-commit linear history: HEAD starts at midY (26..52), interior rows span 0..52, and root ends at midY (0..26)', async () => {
    apiMocks.gitLog.mockResolvedValue([
      {
        oid: 'c4aaaaaaaaaaaaaa',
        parents: ['c3aaaaaaaaaaaaaa'],
        message: '第四版',
        author: 'Ann',
        timestamp: NOW,
      },
      {
        oid: 'c3aaaaaaaaaaaaaa',
        parents: ['c2aaaaaaaaaaaaaa'],
        message: '第三版',
        author: 'Ann',
        timestamp: NOW - 60,
      },
      {
        oid: 'c2aaaaaaaaaaaaaa',
        parents: ['c1aaaaaaaaaaaaaa'],
        message: '第二版',
        author: 'Ann',
        timestamp: NOW - 120,
      },
      {
        oid: 'c1aaaaaaaaaaaaaa',
        parents: [],
        message: '项目创建',
        author: 'Closure',
        timestamp: NOW - 180,
      },
    ]);
    const { container } = render(<TimelinePanel />);
    await screen.findByText('项目创建');

    const rows = [...container.querySelectorAll('.timeline-commit')];
    expect(rows).toHaveLength(4);

    const lineCoords = rows.map((row) =>
      [...row.querySelectorAll('.timeline-graph-svg line')].map((l) => ({
        x1: l.getAttribute('x1'),
        y1: l.getAttribute('y1'),
        x2: l.getAttribute('x2'),
        y2: l.getAttribute('y2'),
      })),
    );
    expect(lineCoords).toEqual([
      [{ x1: '9', y1: '26', x2: '9', y2: '52' }], // HEAD: no stray antenna above dot
      [{ x1: '9', y1: '0', x2: '9', y2: '52' }],
      [{ x1: '9', y1: '0', x2: '9', y2: '52' }],
      [{ x1: '9', y1: '0', x2: '9', y2: '26' }], // Root 项目创建: connects from above, zero gap
    ]);
    rows.forEach((row) => {
      expect(row.querySelectorAll('.timeline-graph-svg path')).toHaveLength(0);
    });
  });

  it('single-commit history: renders commit dot only with zero vertical lines or curves', async () => {
    apiMocks.gitLog.mockResolvedValue([
      {
        oid: 'c1only0000000000',
        parents: [],
        message: '项目创建',
        author: 'Closure',
        timestamp: NOW,
      },
    ]);
    const { container } = render(<TimelinePanel />);
    await screen.findByText('项目创建');

    const rows = container.querySelectorAll('.timeline-commit');
    expect(rows).toHaveLength(1);
    const svg = rows[0]!.querySelector('.timeline-graph-svg')!;
    expect(svg.querySelectorAll('line')).toHaveLength(0);
    expect(svg.querySelectorAll('path')).toHaveLength(0);
    const dot = svg.querySelector('.timeline-graph-node');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute('cx')).toBe('9');
    expect(dot?.getAttribute('cy')).toBe('26');
  });

  it('branch fork & converge: curves smoothly into common ancestor and frees the extra column slot', async () => {
    apiMocks.gitLog.mockResolvedValue([
      {
        oid: 'c4merge000000000',
        parents: ['c3main0000000000', 'b2side0000000000'],
        message: '合并支线',
        author: 'Ann',
        timestamp: NOW,
      },
      {
        oid: 'c3main0000000000',
        parents: ['c1base0000000000'],
        message: '主线推进',
        author: 'Ann',
        timestamp: NOW - 60,
      },
      {
        oid: 'b2side0000000000',
        parents: ['c1base0000000000'],
        message: '支线推进',
        author: 'Bo',
        timestamp: NOW - 120,
      },
      {
        oid: 'c1base0000000000',
        parents: ['c0root0000000000'],
        message: '分叉起点',
        author: 'Ann',
        timestamp: NOW - 180,
      },
      {
        oid: 'c0root0000000000',
        parents: [],
        message: '项目创建',
        author: 'Closure',
        timestamp: NOW - 240,
      },
    ]);
    const { container } = render(<TimelinePanel />);
    await screen.findByText('项目创建');

    const rows = [...container.querySelectorAll('.timeline-commit')];
    expect(rows).toHaveLength(5);

    // Row 0 (merge HEAD): col 0 goes 26->52, merge curve 27,52 -> 9,26, NO phantom 0->52 line on col 1
    expect(
      [...rows[0]!.querySelectorAll('.timeline-graph-svg line')].map((l) => [
        l.getAttribute('x1'),
        l.getAttribute('y1'),
        l.getAttribute('y2'),
      ]),
    ).toEqual([['9', '26', '52']]);
    const mergePaths = [...rows[0]!.querySelectorAll('.timeline-graph-svg path')];
    expect(mergePaths).toHaveLength(1);
    expect(mergePaths[0]?.getAttribute('d')).toBe('M27,52 C27,26 9,26 9,26');
    expect(mergePaths[0]?.classList.contains('timeline-graph-merge')).toBe(true);

    // Rows 1 & 2: both col 0 (x=9) and col 1 (x=27) span 0->52
    for (const r of [rows[1]!, rows[2]!]) {
      const xs = [...r.querySelectorAll('.timeline-graph-svg line')]
        .map((l) => `${l.getAttribute('x1')}:${l.getAttribute('y1')}->${l.getAttribute('y2')}`)
        .sort();
      expect(xs).toEqual(['27:0->52', '9:0->52']);
    }

    // Row 3 (common ancestor): col 0 spans 0->52, col 1 converges (27,0 -> 9,26) and stops
    expect(
      [...rows[3]!.querySelectorAll('.timeline-graph-svg line')].map(
        (l) => `${l.getAttribute('x1')}:${l.getAttribute('y1')}->${l.getAttribute('y2')}`,
      ),
    ).toEqual(['9:0->52']);
    const convergePaths = [...rows[3]!.querySelectorAll('.timeline-graph-svg path')];
    expect(convergePaths).toHaveLength(1);
    expect(convergePaths[0]?.getAttribute('d')).toBe('M27,0 C27,26 9,26 9,26');
    expect(convergePaths[0]?.classList.contains('timeline-graph-fork')).toBe(true);
    expect(convergePaths[0]?.classList.contains('timeline-lane--c1')).toBe(true);

    // Row 4 (root below common ancestor): col 1 is freed — zero leaked straight line, col 0 ends at 0->26
    expect(
      [...rows[4]!.querySelectorAll('.timeline-graph-svg line')].map(
        (l) => `${l.getAttribute('x1')}:${l.getAttribute('y1')}->${l.getAttribute('y2')}`,
      ),
    ).toEqual(['9:0->26']);
    expect(rows[4]!.querySelectorAll('.timeline-graph-svg path')).toHaveLength(0);

    // Direct topology check: a second merge after convergence reuses freed slot 1 instead of allocating col 2
    const reused = computeGraph([
      { oid: 'm2', parents: ['a2', 'b2'], message: 'm2', author: 'A', timestamp: 6 },
      { oid: 'a2', parents: ['base1'], message: 'a2', author: 'A', timestamp: 5 },
      { oid: 'b2', parents: ['base1'], message: 'b2', author: 'B', timestamp: 4 },
      { oid: 'base1', parents: ['m1'], message: 'base1', author: 'A', timestamp: 3 },
      { oid: 'm1', parents: ['a1', 'b1'], message: 'm1', author: 'A', timestamp: 2 },
      { oid: 'a1', parents: ['root'], message: 'a1', author: 'A', timestamp: 1 },
      { oid: 'b1', parents: ['root'], message: 'b1', author: 'B', timestamp: 1 },
      { oid: 'root', parents: [], message: 'root', author: 'A', timestamp: 0 },
    ]);
    const maxColUsed = Math.max(
      ...reused.flatMap((n) => [n.col, ...n.lines.flatMap((l) => [l.fromCol, l.toCol])]),
    );
    expect(maxColUsed).toBe(1);
  });

  it('keeps create-node and create-branch forms mutually exclusive instead of stacking drawers', async () => {
    const { container } = await renderList();
    const createNodeBtn = container.querySelector('.timeline-action-btn') as HTMLElement;
    fireEvent.click(createNodeBtn);
    expect(container.querySelectorAll('.timeline-create-form')).toHaveLength(1);

    const branchFromBtn = container.querySelector('[aria-label="从此处分支"]') as HTMLElement;
    fireEvent.click(branchFromBtn);
    expect(container.querySelectorAll('.timeline-create-form')).toHaveLength(1);
    expect(createNodeBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('localizes legacy persisted English AI task end suffixes in commit titles', () => {
    const map: Record<string, string> = {
      'timeline.commitStatus.aiTaskEnded': 'AI 任务结束',
      'timeline.commitStatus.error': '出错',
      'timeline.commitStatus.completed': '已完成',
      'timeline.commitStatus.aborted': '已中止',
    };
    const tMock = (key: string) => map[key] ?? key;
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · error' }, tMock)).toBe(
      'AI 任务结束 · 出错',
    );
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · completed' }, tMock)).toBe(
      'AI 任务结束 · 已完成',
    );
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · aborted' }, tMock)).toBe(
      'AI 任务结束 · 已中止',
    );
  });

  it('localizes persisted Chinese AI task end suffixes under en-US', () => {
    const tEn = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · 已完成' }, tEn)).toBe(
      'AI task ended · Completed',
    );
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · 未完成' }, tEn)).toBe(
      'AI task ended · Error',
    );
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · 已中止' }, tEn)).toBe(
      'AI task ended · Aborted',
    );
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · 已中断' }, tEn)).toBe(
      'AI task ended · Interrupted',
    );
    expect(formatCommitDisplayTitle({ message: 'AI任务结束 · 已暂停' }, tEn)).toBe(
      'AI task ended · Paused',
    );
  });
});
