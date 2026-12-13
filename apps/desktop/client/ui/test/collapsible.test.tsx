import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Collapsible } from '../src/shared/components/Collapsible';

// ─────────────────────────────────────────────────────────────────────────────
// Story 3.5 Step 7：共享 <Collapsible> 原语——从 agent panel 四处手写折叠 idiom 抽取。
// 此处测原语本身；三处替换（AgentToolCard / ChildExecutionGroup / work-steps）由
// 既有组件测试覆盖（行为零变）。
// ─────────────────────────────────────────────────────────────────────────────

afterEach(() => cleanup());

describe('Collapsible primitive', () => {
  it('uncontrolled：默认折叠，点 header 展开/再折叠，aria-expanded 跟随', async () => {
    render(
      <Collapsible
        headerClassName="hdr"
        header={<span>Header</span>}
        chevronIcons={{ open: 'expand_less', closed: 'expand_more' }}
        chevronClassName="chev"
      >
        <p>Body</p>
      </Collapsible>,
    );

    expect(screen.queryByText('Body')).toBeNull();
    const header = screen.getByRole('button', { name: /Header/ });
    expect(header.getAttribute('aria-expanded')).toBe('false');

    await userEvent.click(header);
    expect(screen.getByText('Body')).toBeTruthy();
    expect(header.getAttribute('aria-expanded')).toBe('true');

    await userEvent.click(header);
    expect(screen.queryByText('Body')).toBeNull();
  });

  it('defaultOpen：初始展开（work-steps 语义）', () => {
    render(
      <Collapsible defaultOpen header={<span>H</span>}>
        <p>Body</p>
      </Collapsible>,
    );
    expect(screen.getByText('Body')).toBeTruthy();
  });

  it('controlled：open/onToggle（BatchGroup 用——折叠态入 panelsSlice）', async () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <Collapsible open={false} onToggle={onToggle} header={<span>H</span>}>
        <p>Body</p>
      </Collapsible>,
    );
    expect(screen.queryByText('Body')).toBeNull();

    // Click 只上报 next，不自行展开（controlled 语义）。
    await userEvent.click(screen.getByRole('button'));
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(screen.queryByText('Body')).toBeNull();

    rerender(
      <Collapsible open onToggle={onToggle} header={<span>H</span>}>
        <p>Body</p>
      </Collapsible>,
    );
    expect(screen.getByText('Body')).toBeTruthy();
  });

  it('chevron 位置与 class：start 放前、end 放后、none 不渲染', () => {
    // F4（fluent2 残余面）：chevron 呈现迁 Fluent SVG（材质字形退役）——结构性断言
    // 不变（位置/透传类/none 不渲染），字形断言改为 Fluent svg 存在性。
    const { container } = render(
      <Collapsible chevron="start" chevronClassName="my-chev" header={<span>H</span>}>
        <p>B</p>
      </Collapsible>,
    );
    const header = container.querySelector('button')!;
    const first = header.firstElementChild as SVGElement;
    expect(first.tagName.toLowerCase()).toBe('svg');
    expect(first.getAttribute('class')).toContain('my-chev');

    const end = render(
      <Collapsible chevron="end" header={<span>H</span>}>
        <p>B</p>
      </Collapsible>,
    );
    expect(end.container.querySelector('button')!.lastElementChild!.tagName.toLowerCase()).toBe(
      'svg',
    );

    const none = render(
      <Collapsible chevron="none" header={<span>H</span>}>
        <p>B</p>
      </Collapsible>,
    );
    expect(none.container.querySelector('button')!.children.length).toBe(1); // 只剩 header
  });

  it('单一旋转 chevron + aria-controls + 外层零 padding 容器（bodyClassName 落内层）', async () => {
    const { container } = render(
      <Collapsible
        headerClassName="hdr"
        bodyClassName="inner-body"
        chevron="start"
        chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
        chevronClassName="chev"
        header={<span>Toggle</span>}
      >
        <p>Inner</p>
      </Collapsible>,
    );

    const header = screen.getByRole('button', { name: /Toggle/ });
    const icon = header.querySelector('svg')!;
    expect(icon.getAttribute('class')).toContain('closure-collapsible__chevron--rot-90');
    expect(icon.getAttribute('class')).not.toContain('is-open');
    expect(header.getAttribute('aria-controls')).toBeNull();

    await userEvent.click(header);
    const bodyId = header.getAttribute('aria-controls');
    expect(bodyId).toBeTruthy();
    const motionWrap = container.querySelector(`#${CSS.escape(bodyId!)}`)!;
    expect(motionWrap.className).toContain('closure-collapsible__motion');
    expect(motionWrap.className).not.toContain('inner-body');
    expect(motionWrap.querySelector('.inner-body')?.textContent).toBe('Inner');
    // 单一图标原地旋转，DOM 节点保持同一 svg
    expect(header.querySelector('svg')).toBe(icon);
    expect(icon.getAttribute('class')).toContain('is-open');
  });

  it('motion=false 与 keepMounted=true 语义正确', async () => {
    const { container } = render(
      <Collapsible motion={false} header={<span>Instant</span>}>
        <p>InstantBody</p>
      </Collapsible>,
    );
    expect(screen.queryByText('InstantBody')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Instant/ }));
    expect(screen.getByText('InstantBody')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Instant/ }));
    expect(screen.queryByText('InstantBody')).toBeNull();

    cleanup();
    const kept = render(
      <Collapsible keepMounted bodyClassName="kept-body" header={<span>Kept</span>}>
        <p>KeptBody</p>
      </Collapsible>,
    );
    const btn = screen.getByRole('button', { name: /Kept/ });
    const ctrlId = btn.getAttribute('aria-controls')!;
    expect(ctrlId).toBeTruthy();
    const wrap = kept.container.querySelector(`#${CSS.escape(ctrlId)}`) as HTMLElement;
    expect(wrap.hidden).toBe(true);
    expect(wrap.querySelector('.kept-body')?.textContent).toBe('KeptBody');

    await userEvent.click(btn);
    expect(wrap.hidden).toBe(false);
    expect(container).toBeTruthy();
  });
});
