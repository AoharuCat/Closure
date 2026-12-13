/**
 * F6（2026-09-28 §7.4 空态口径）：TimelineEmptyState 双态测试。
 *
 *   - 无任何大纲数据：维持 1.5 期单 CTA（打开 Agent 面板）。
 *   - 已有大纲、尚未编排场景（episode_outlines/outline 实存而 scene_graph 空）：
 *     如实文案 + 大纲/讨论双入口（真导航，非假动作）。
 *
 * Run: `cd apps/desktop/client/ui && pnpm test structureEmptyState`
 * (never repo-root npx vitest — jsdom env lost — testing-discipline)
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimelineEmptyState } from '../src/features/structure/TimelineEmptyState';
import { useAppStore } from '../src/shared/store/appStore';

describe('F6 TimelineEmptyState — two honest variants', () => {
  beforeEach(() => {
    useAppStore.setState({
      creativeFields: {},
      resolvedLocale: 'en-US',
      setAgentPanelOpen: vi.fn(),
      setActivePage: vi.fn(),
    } as any);
  });
  afterEach(() => cleanup());

  it('no outline data → "no structure" variant with the single agent CTA', () => {
    const { container } = render(<TimelineEmptyState />);
    const root = container.querySelector('.structure-empty') as HTMLElement;
    expect(root.getAttribute('data-empty-variant')).toBe('none');
    expect(root.textContent).toContain('No narrative structure yet');
    // 单 CTA：仅 agent 入口（无大纲入口——没有可去的大纲内容，不假承诺）。
    expect(container.querySelector('[data-empty-action="open-outline"]')).toBeNull();
    const cta = container.querySelector('[data-empty-action="open-agent"]') as HTMLButtonElement;
    fireEvent.click(cta);
    expect(useAppStore.getState().setAgentPanelOpen).toHaveBeenCalledWith(true);
  });

  it('outline exists (episodes) while scene_graph is empty → "outline, scenes unarranged" + two real entries', () => {
    useAppStore.setState({
      creativeFields: { episode_outlines: [{ id: 'e0', index: 0, title: 'Chapter 1' }] },
    } as any);
    const { container } = render(<TimelineEmptyState />);
    const root = container.querySelector('.structure-empty') as HTMLElement;
    expect(root.getAttribute('data-empty-variant')).toBe('outline');
    expect(root.textContent).toContain('Outline exists — scenes not arranged yet');
    // 双入口：打开大纲（真页面导航）+ 与工作台讨论（agent 面板）。
    const outlineBtn = container.querySelector(
      '[data-empty-action="open-outline"]',
    ) as HTMLButtonElement;
    fireEvent.click(outlineBtn);
    expect(useAppStore.getState().setActivePage).toHaveBeenCalledWith('outline');
    const agentBtn = container.querySelector(
      '[data-empty-action="open-agent"]',
    ) as HTMLButtonElement;
    fireEvent.click(agentBtn);
    expect(useAppStore.getState().setAgentPanelOpen).toHaveBeenCalledWith(true);
  });

  it('outline with phases (no episodes) also counts as "outline exists"', () => {
    useAppStore.setState({
      creativeFields: { outline: { phases: [{ id: 'p1', title: 'Volume 1' }] } },
    } as any);
    const { container } = render(<TimelineEmptyState />);
    expect(
      (container.querySelector('.structure-empty') as HTMLElement).getAttribute(
        'data-empty-variant',
      ),
    ).toBe('outline');
  });
});
