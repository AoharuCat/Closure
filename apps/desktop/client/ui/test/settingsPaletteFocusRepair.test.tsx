import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 10-02 设置输入焦点缺陷回归（路径 C/D，真机诊断见任务
 * research/settings-focus-deep-diagnostic.md）：
 *
 * 设置对话框开着时打开命令面板（Ctrl+Shift+P），随后——
 * - C：执行「设置」命令：openSettings 无条件 trigger?.focus() 把焦点送到顶栏
 *   视图钮（模态外），而已开态 setSettingsDialogOpen(true) 无状态变化、不重挂，
 *   没有 autoFocus 收回焦点；
 * - D：Esc 关闭面板：面板退场动画结束时其表面仍持焦，卸载瞬间 Fluent/Restorer
 *   把焦点裸还原到 rail 设置钮（非程序化路径），tabster 活跃模态滞留死去的
 *   面板、设置表面遗留孤儿 aria-hidden="true"——此后每次点击设置内输入框都被
 *   _restoreModalizerFocus 的 100ms 计时器程序化抢焦，文本输入全废。
 *
 * 修复（2026-10-02 晚矫正轮，真机 RUN2/V3 单变量红→绿）= ① openSettings 已开
 * 守卫 + ② closePalette **同步**焦点交还（settingsDialogFocus.ts）：在
 * `set({ paletteOpen: false })` 之前、面板表面仍挂载仍持焦时，把焦点
 * programmatic 地交给设置内记忆元素（目标断连回退设置搜索框）——真机由
 * tabster setActive → hiddenUpdate 自愈孤儿 aria-hidden/activeId。
 *
 * jsdom 边界（同 confirmDialogFocusRepair 谱）：无 tabster 运行时，aria-hidden
 * 的自愈不可测；此处锁定「我们**不手动剥** aria-hidden」（面板仍开时那层是
 * 活动模态的合法隔离状态，手动剥有误剥风险——CR-…-2 教训）与状态路径
 * （store action → helper → 焦点去向）。真机时序验收见任务 evidence/。
 */

const api = vi.hoisted(() => ({
  readDirectory: vi.fn(),
  readFile: vi.fn(),
  readFileBinary: vi.fn(),
}));
vi.mock('../src/shared/api/filesystem', () => api);

import { CommandPalette } from '../src/features/command-palette/CommandPalette';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { Dialog, DialogSurface } from '../src/shared/components/fluent';
import {
  rememberSettingsDialogOpener,
  restoreSettingsDialogOpener,
} from '../src/shared/components/settingsDialogFocus';

function Harness() {
  // 设置表面替身：真实根类名（closure-settings-dialog）+ 真实 role=dialog 表面，
  // 开态走真实 store 标志（与 TopBar 相同的单源）。搜索框在前 = 同步交还的
  // 默认落点；Base URL 在后 = 记忆目标。面板命令开的新对话框同构。
  const settingsOpen = useAppStore((s) => s.settingsDialogOpen);
  const newProjectOpen = useAppStore((s) => s.newProjectDialogOpen);
  return (
    <ClosureFluentProvider>
      <button type="button" data-settings-focus-trigger="">
        view trigger
      </button>
      <button type="button" data-testid="sidebar-settings">
        sidebar settings
      </button>
      <button type="button" data-testid="outside">
        outside
      </button>
      {settingsOpen && (
        <Dialog open modalType="modal">
          <DialogSurface className="settings-dialog closure-settings-dialog">
            <div data-testid="settings-content">
              {/* 真实 SettingsDialog 的头部关闭钮排在导航搜索框**之前**（A4 轮2）：
                  回退落点必须按「input 优先」选搜索框，不能按文档序选到关闭钮。 */}
              <button type="button" data-testid="settings-close">
                关闭设置
              </button>
              <input data-testid="settings-search" aria-label="搜索设置页面" />
              <input data-testid="settings-input" aria-label="Base URL" />
            </div>
          </DialogSurface>
        </Dialog>
      )}
      {newProjectOpen && (
        <Dialog open modalType="modal">
          <DialogSurface>
            <input data-testid="new-project-input" aria-label="Project name" />
          </DialogSurface>
        </Dialog>
      )}
      <CommandPalette />
    </ClosureFluentProvider>
  );
}

function settingsSurface(): HTMLElement {
  return screen.getByTestId('settings-content').closest<HTMLElement>('[role="dialog"]')!;
}

/** 设置退出窗口替身（CR-…-E2 轮2）：setSettingsDialogOpen(false) 后表面仍在退场
 *  动画中挂载 ~250ms 的真机形态——表面在场但 store 标志已 false。 */
function ExitWindowHarness() {
  return (
    <ClosureFluentProvider>
      <button type="button" data-testid="outside">
        outside
      </button>
      <div className="closure-settings-dialog" role="dialog" aria-label="设置">
        <input data-testid="settings-search" aria-label="搜索设置页面" />
      </div>
      <CommandPalette />
    </ClosureFluentProvider>
  );
}

/** 面板开启期给设置表面挂 aria-hidden，模拟嵌套模态清扫的合法隔离状态。 */
function markLegalHidden() {
  settingsSurface().setAttribute('aria-hidden', 'true');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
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
    currentProject: null,
    paletteOpen: false,
    paletteMode: 'commands',
    settingsDialogOpen: false,
    settingsSectionTarget: null,
    newProjectDialogOpen: false,
  } as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('命令面板叠设置开启/关闭的焦点修复（10-02 路径 C/D，同步交还契约）', () => {
  it('路径 C：设置已开时执行「Settings」命令——同步交还把焦点留在设置内，trigger 不被聚焦，合法 aria-hidden 不被手剥', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    markLegalHidden();
    fireEvent.click(screen.getByRole('option', { name: 'Settings', hidden: true }));

    // executeCommand 先 close() 再 handler()：close 的同步交还在命令执行前已把
    // 焦点收回设置（真机：面板卸载瞬间无焦可还原，Restorer 不再送出模态）
    expect(input).toHaveFocus();
    const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]')!;
    expect(trigger).not.toHaveFocus();
    // 自愈归 tabster（真机 hiddenUpdate）；我们不动这层属性
    expect(settingsSurface().getAttribute('aria-hidden')).toBe('true');
    expect(useAppStore.getState().paletteOpen).toBe(false);
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
  });

  it('路径 D：closePalette（Esc 与命令执行共同咽喉）——set 之前同步交还，焦点即刻回到设置内记忆元素', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    markLegalHidden();

    // 同步契约：不等待任何帧——closePalette 返回时焦点已在设置内（等一帧的
    // 旧实现落在退场动画之内，随后被卸载时刻的裸还原覆盖 = 用户真机复现）
    act(() => useAppStore.getState().closePalette());
    expect(useAppStore.getState().paletteOpen).toBe(false);
    expect(input).toHaveFocus();
    // 不手动剥 aria-hidden：合法/孤儿二态由 tabster 管理，jsdom 只锁「未触碰」
    expect(settingsSurface().getAttribute('aria-hidden')).toBe('true');
  });

  it('交还目标断连（设置内部重挂）时回退设置搜索框，仍落在设置表面内', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    // 记忆后目标被设置内部重渲染卸载（表面仍在）
    act(() => input.remove());

    act(() => useAppStore.getState().closePalette());
    const search = screen.getByTestId('settings-search') as HTMLInputElement;
    expect(search).toHaveFocus();
    expect(document.activeElement?.closest('.closure-settings-dialog')).not.toBeNull();
  });

  it('opener 契约：已开态重跑设置命令不覆写 opener——常规关闭仍还原到真正开设置的入口', async () => {
    render(<Harness />);
    // 侧栏入口开设置的真实序列（SideNav.tsx:121）：记 opener + 开 dialog
    const sidebar = screen.getByTestId('sidebar-settings') as HTMLElement;
    act(() => {
      rememberSettingsDialogOpener(sidebar);
      useAppStore.getState().setSettingsDialogOpen(true);
    });
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    fireEvent.click(screen.getByRole('option', { name: 'Settings', hidden: true }));
    expect(input).toHaveFocus(); // 路径 C 修复把焦点留在设置

    // TopBar 常规关闭序列（TopBar.tsx:315）：关 dialog + opener 还原
    act(() => {
      useAppStore.getState().setSettingsDialogOpen(false);
      restoreSettingsDialogOpener();
    });
    await waitFor(() => expect(sidebar).toHaveFocus()); // 还原到侧栏入口，不是被覆写的顶栏 trigger
    const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]')!;
    expect(trigger).not.toHaveFocus();
  });

  it('从关到开契约：设置关闭时执行「Settings」命令仍记住 trigger 作 opener 并打开设置', async () => {
    render(<Harness />);
    const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]')!;
    act(() => (screen.getByTestId('outside') as HTMLElement).focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    fireEvent.click(screen.getByRole('option', { name: 'Settings', hidden: true }));

    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(await screen.findByTestId('settings-input')).toBeInTheDocument();
    // opener 被记为 trigger：常规关闭后还原到它
    act(() => {
      useAppStore.getState().setSettingsDialogOpen(false);
      restoreSettingsDialogOpener();
    });
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('不误抢新模态焦点：面板命令开启另一对话框后，其合法焦点与隔离状态不受交还影响', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    fireEvent.click(screen.getByRole('option', { name: /New Project/, hidden: true }));
    // 新对话框已挂载并（真机由 autoFocus）持有焦点——显式聚焦等价复现
    const newProjectInput = await screen.findByTestId('new-project-input');
    act(() => (newProjectInput as HTMLInputElement).focus());
    // 新模态的嵌套隔离给设置表面挂的 aria-hidden 是合法隔离状态，不得被剥
    markLegalHidden();

    // 同步交还发生在 close()（新对话框开启之前），此刻焦点已归新模态：不再有
    // 在途恢复回调，无抢焦窗口
    expect(newProjectInput).toHaveFocus();
    expect(input).not.toHaveFocus();
    expect(settingsSurface().getAttribute('aria-hidden')).toBe('true');
  });

  it('关闭后立即重开（快捷键重入/模式切换）：记忆按设置内焦点重算，再次关闭仍交还设置', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    // 第一次关闭：同步交还 → 焦点回到设置内（无在途回调可被重开作废——同步化
    // 后 epoch 机制随之退役）
    act(() => useAppStore.getState().closePalette());
    expect(input).toHaveFocus();

    // 重开（此刻焦点在设置内 = 重算记忆的合法来源），再关闭：仍交还设置
    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    act(() => useAppStore.getState().closePalette());
    expect(input).toHaveFocus();
  });

  it('非设置上方关闭：设置未开时交还整体 no-op，不劫持焦点', async () => {
    render(<Harness />);
    const outside = screen.getByTestId('outside') as HTMLElement;
    act(() => outside.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    act(() => useAppStore.getState().closePalette());

    // jsdom 卸载面板后焦点回落 body（无 Fluent 还原运行时）；设置未开 →
    // 交还整体 no-op，焦点不被劫到任何设置相关入口（普通关闭契约不被扰动）
    expect([document.body, outside]).toContain(document.activeElement);
  });

  it('交还后设置被常规关闭：opener 还原链不受影响', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    act(() => useAppStore.getState().closePalette());
    expect(input).toHaveFocus(); // 同步交还已完成

    // 随后常规关闭设置（表面卸载 + opener 还原）：链条正常，无残留竞争
    const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]')!;
    act(() => {
      useAppStore.getState().setSettingsDialogOpen(false);
      restoreSettingsDialogOpener();
    });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByTestId('settings-input')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  // ---- 2026-10-02 晚二轮审核补充（CR-…-A1/A2/E2/E7/E4/B3 轮2）----

  it('A1 复现路径：面板已开时重入 openPalette（面板输入持焦）不覆写设置记忆，关闭仍交还设置内元素', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    const combobox = await screen.findByRole('combobox', { hidden: true });
    // TopBar 'p'/'Shift+p' 全局快捷键在面板持焦时照常触发的重入形态：此刻
    // activeElement 已在面板内——无边沿守卫会把记忆重算成 null（CR-…-1）
    act(() => (combobox as HTMLInputElement).focus());
    act(() => useAppStore.getState().openPalette());
    act(() => useAppStore.getState().closePalette());

    expect(input).toHaveFocus(); // 记忆保住了设置内元素，不是回退落点
    expect(screen.getByTestId('settings-search')).not.toHaveFocus();
  });

  it('A2 无设置侧记忆（面板开启时焦点不在设置内）→ 关闭整体 no-op：不把焦点凭空送进设置层', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    // 场景：面板命令开了新模态（叠在设置上）后再用全局快捷钥叠开面板——面板
    // 开启时焦点在那个对话框里，不在设置内
    const outside = screen.getByTestId('outside') as HTMLElement;
    act(() => outside.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    act(() => useAppStore.getState().closePalette());

    // 无记忆 → 不强行落进设置（此刻设置之上还有别的对话框时，落进设置=把焦点
    // 送进非顶层模态）；交还归 Fluent 自己的还原
    expect(screen.getByTestId('settings-search')).not.toHaveFocus();
    expect(document.activeElement?.closest('.closure-settings-dialog')).toBeNull();
  });

  it('E2 设置退出窗口：标志已 false 但表面仍在退场动画中挂载——closePalette 不交还，不把焦点送进垂死表面', async () => {
    render(<ExitWindowHarness />);
    useAppStore.setState({ settingsDialogOpen: false } as never);
    const outside = screen.getByTestId('outside') as HTMLElement;
    const search = screen.getByTestId('settings-search') as HTMLInputElement;

    // 记忆在设置内（表面在场时先聚焦搜索框再开面板），随后标志翻 false（表面
    // 仍在退场动画中挂载）且焦点已移走——若无退出窗口守卫，此刻 closePalette
    // 会把焦点 programmatic 落进垂死表面，表面卸载瞬间 Restorer 裸还原即复现
    // 路径 D（真机机理）
    act(() => search.focus());
    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    act(() => outside.focus());
    act(() => useAppStore.getState().closePalette());

    expect(search).not.toHaveFocus(); // 交还被跳过
    expect(outside).toHaveFocus();
  });

  it('E7 幂等：已关状态下重放 closePalette 不重放交还，不凭空抢焦点', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    act(() => useAppStore.getState().closePalette());
    expect(input).toHaveFocus();

    // 第二次关闭（防御性重入）：焦点已移走后不得再被抢回设置
    const outside = screen.getByTestId('outside') as HTMLElement;
    act(() => outside.focus());
    act(() => useAppStore.getState().closePalette());
    expect(outside).toHaveFocus();
  });

  it('B3 防御守卫行：关闭时刻外来对话框已合法持焦（非面板/非设置）→ 不抢其焦点', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    // 模拟「面板未关而新对话框已持焦」的防御排序（执行序 close→handler 一般
    // 不达此处，守卫兜底）：新模态拿到焦点后 closePalette 才执行
    act(() => useAppStore.getState().setNewProjectDialogOpen(true));
    const foreign = await screen.findByTestId('new-project-input');
    act(() => (foreign as HTMLInputElement).focus());
    act(() => useAppStore.getState().closePalette());

    expect(foreign).toHaveFocus(); // 新模态焦点不被交还抢走
    expect(input).not.toHaveFocus();
  });

  it('E4 回退落点跳过禁用控件并保持 input 优先：搜索框禁用时落到表面内下一个可用控件', async () => {
    render(<Harness />);
    act(() => useAppStore.getState().setSettingsDialogOpen(true));
    const input = screen.getByTestId('settings-input') as HTMLInputElement;
    act(() => input.focus());

    act(() => useAppStore.getState().openPalette());
    await screen.findByRole('combobox', { hidden: true });
    // 记忆目标断连 + 默认落点（搜索框）被禁用：input 档无可用元素 → 回退跳过
    // 禁用控件落到 button 档（关闭钮），而不是对禁用控件静默 no-op（E4/E5 轮2：
    // disabled 上 focus() 是静默 no-op，会让回退整体失效）
    act(() => {
      input.remove();
      (screen.getByTestId('settings-search') as HTMLInputElement).disabled = true;
    });

    act(() => useAppStore.getState().closePalette());
    expect(input).not.toBeInTheDocument();
    expect(screen.getByTestId('settings-close')).toHaveFocus(); // 跳过禁用 input 落到可用按钮
  });
});
