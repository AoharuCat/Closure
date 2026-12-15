/**
 * W7b（09-29 UI 美化，R5.7）浮层扫尾回归锁：
 *
 * - 菜单色块：W1 真机看到菜单项是「一格格带间隙的独立深色块」。根因 = Fluent MenuItem 的
 *   reset 样式给每个项铺不透明 colorNeutralBackground1，MenuList 项间 2px 间隙露出亚克力。
 *   修法在 materials.css：亚克力表面内菜单项静止透明，hover / 键盘焦点 / 按下 / 子菜单展开
 *   才有圆角填充，特异性 ≥ (0,3,0) 压过 Fluent 的 (0,2,0) :hover。jsdom 不跑 Griffel 级联，
 *   这里锁规则本身的性质（选择器 + 声明），真机复核归主控。
 * - Tooltip / Toast 卡片挂共享亚克力类；Toast 成功级别带一颗装饰星芒（aria-hidden，不进播报）。
 * - ContextMenu 危险项带 closure-menu-item--danger 钩子（悬停错误色填充由 materials.css 给出）。
 * - 用户「动画效果」关（html[data-motion="reduced"]）时菜单 / Popover 去掉 Fluent 的表面动效
 *   仍能正常打开、聚焦首项、Escape 关闭。
 * - 命令面板：亚克力表面 + 结果项错峰类 + 错峰关键帧被减少动态总闸覆盖。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Button, MenuItem, MenuList, MenuTrigger } from '@fluentui/react-components';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { ContextMenu } from '../src/shared/components/ContextMenu';
import { Tooltip } from '../src/shared/components/Tooltip';
import { Toast } from '../src/shared/components/Toast';
import { Menu, MenuPopover } from '../src/shared/components/fluent/overlays';

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return { useAppStore: create(() => ({ theme: 'light', resolvedLocale: 'en-US' })) };
});

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) =>
  readFileSync(resolve(here, '../src', rel), 'utf8')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');

const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');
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
  bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
  offsetParent.mockImplementation(function (this: HTMLElement) {
    return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
  });
  useAppStore.setState({ theme: 'light', resolvedLocale: 'en-US' });
  useToastStore.setState({ toasts: [] });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe('W7b overlay surfaces', () => {
  it('tooltip content wears the shared acrylic + fade class', async () => {
    render(
      <ClosureFluentProvider>
        <Tooltip label="Helpful description" delay={0}>
          <Button>Help</Button>
        </Tooltip>
      </ClosureFluentProvider>,
    );
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', keyCode: 9 });
    act(() => screen.getByRole('button', { name: 'Help' }).focus());
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveClass('closure-acrylic', 'closure-tooltip');
  });

  it('toast cards are acrylic; only success toasts carry one aria-hidden sparkle', async () => {
    render(
      <ClosureFluentProvider>
        <Toast />
      </ClosureFluentProvider>,
    );
    act(() =>
      useToastStore.setState({
        toasts: [
          { id: 'ok', message: 'Saved draft', level: 'success', duration: 60000 },
          { id: 'warn', message: 'Check settings', level: 'warning', duration: 60000 },
        ],
      }),
    );
    const saved = (await screen.findByText('Saved draft')).closest('.fui-Toast') as HTMLElement;
    const warned = (await screen.findByText('Check settings')).closest('.fui-Toast') as HTMLElement;
    expect(saved).toHaveClass('closure-acrylic', 'closure-toast');
    expect(warned).toHaveClass('closure-acrylic', 'closure-toast');
    const sparkle = saved.querySelector('.closure-toast-sparkle');
    expect(sparkle).not.toBeNull();
    expect(sparkle).toHaveAttribute('aria-hidden', 'true');
    expect(warned.querySelector('.closure-toast-sparkle')).toBeNull();
  });

  it('context menu danger items carry the acrylic danger-hover hook; ordinary items do not', async () => {
    render(
      <ClosureFluentProvider>
        <ContextMenu
          x={10}
          y={10}
          onClose={() => {}}
          items={[
            { type: 'item', label: 'Rename', onClick: () => {} },
            { type: 'item', label: 'Remove permanently', danger: true, onClick: () => {} },
          ]}
        />
      </ClosureFluentProvider>,
    );
    const rename = await screen.findByRole('menuitem', { name: 'Rename' });
    const danger = screen.getByRole('menuitem', { name: 'Remove permanently' });
    expect(danger).toHaveClass('closure-menu-item--danger');
    expect(rename).not.toHaveClass('closure-menu-item--danger');
    expect(rename.closest('.fui-MenuPopover')).toHaveClass('closure-acrylic');
  });

  it('with the user animation switch off, menus still open, focus the first item and close on Escape', async () => {
    document.documentElement.dataset.motion = 'reduced';
    const onOpenChange = vi.fn();
    render(
      <ClosureFluentProvider>
        <Menu onOpenChange={onOpenChange}>
          <MenuTrigger disableButtonEnhancement>
            <Button>More</Button>
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem>First</MenuItem>
              <MenuItem>Second</MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const first = await screen.findByRole('menuitem', { name: 'First' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'First' })).toBeNull());
    expect(onOpenChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ open: false }),
    );
  });
});

describe('W7b menu item / command palette CSS contracts', () => {
  const materials = readSrc('shared/styles/materials.css');
  const components = readSrc('shared/styles/base/components.css');

  it('acrylic menu items are transparent at rest (beats Fluent reset + :hover)', () => {
    expect(materials).toMatch(
      /\.closure-acrylic\.closure-acrylic :is\(\.fui-MenuItem, \.fui-Option\) \{ background-color: transparent; \}/,
    );
  });

  it('only hover / keyboard focus / open submenu get the subtle fill, never disabled items', () => {
    expect(materials).toContain(
      '.closure-acrylic.closure-acrylic :is(.fui-MenuItem, .fui-Option):not([aria-disabled="true"]):is(:hover, [data-fui-focus-visible], [aria-expanded="true"]) { background-color: var(--menu-item-hover); }',
    );
    expect(materials).toMatch(
      /\.fui-MenuItem\.closure-menu-item--danger:not\(\[aria-disabled="true"\]\):is\(:hover, \[data-fui-focus-visible\]\) \{ background-color: color-mix\(in srgb, var\(--error\) 12%, transparent\); \}/,
    );
  });

  it('command palette selection is a rounded fill over acrylic, and its stagger obeys reduced motion', () => {
    expect(components).toContain(
      '.cmd-palette.closure-acrylic .cmd-palette-item:is(:hover, .is-selected) { background: var(--menu-item-hover); }',
    );
    expect(components).toMatch(/\.closure-cmd-palette-item \{ animation: closure-cmd-item-in /);
    // the animated element's class carries the closure- prefix → motion.css reduced switch applies
    expect(readSrc('shared/styles/motion.css')).toMatch(
      /html\[data-motion="reduced"\] :is\(\[class\*="closure-"\]/,
    );
  });
});
