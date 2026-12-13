import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Button, Dialog, DialogSurface } from '../src/shared/components/fluent';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

/**
 * 10-02 无命令面板路径（放弃更改）回归——真机 D1 RED / V3 干预绿（任务
 * research/settings-focus-deep-diagnostic.md §12）：
 *
 * 用户序列：供应商草稿 → 顶部「模型」面包屑 → 「放弃更改」→ 新建供应商 →
 * 点击输入框焦点被抢。机制：resolveConfirm 先调度 restore 的 rAF，随后
 * confirmResolve 的微任务 `.then(ok => backToList())` 先行提交卸载详情视图
 * （含发起面包屑）→ rAF 到达时 `!target.isConnected` 整体 bail → 焦点交接被
 * 竞态吃掉 → 确认表面卸载时持焦 → Restorer 裸还原到设置外 rail 按钮 →
 * tabster 活跃模态滞留 + 设置表面孤儿 aria-hidden → 每次点击输入框被 100ms
 * 抢焦计时器夺焦。
 *
 * 修复 = confirmFocus.ts 的 invokingSurface 回退：发起元素断连但其所在对话框
 * 表面仍挂载 → 聚焦表面内默认可聚焦元素（programmatic → 真机由 tabster
 * setActive 自愈簿记；jsdom 无 tabster，此处锁状态路径：焦点落点在表面内、
 * 不手动剥 aria-hidden、新模态持焦时不抢、epoch 作废、表面也没了则 no-op）。
 *
 * 时序复刻：resolveConfirm 内 restore 先调度 rAF、微任务后卸载发起元素——
 * 测试用真实 store resolveConfirm + `.then()` 重挂（同 ModelSettingsPage.goBack
 * 的微任务卸载），让 rAF 落在卸载之后，与真机同序。
 */

function Harness({
  invokingMounted = true,
  foreignMounted = false,
  paletteMounted = false,
}: {
  invokingMounted?: boolean;
  foreignMounted?: boolean;
  paletteMounted?: boolean;
} = {}) {
  return (
    <ClosureFluentProvider>
      {/* 发起方所在对话框表面（= 设置替身）：搜索框在前 = 回退默认落点；alt 输入
          在后 = 默认落点被禁用时的下一个可用档（E5 轮2）。 */}
      <Dialog open modalType="modal">
        <DialogSurface>
          <div data-testid="parent-dialog-content">
            <input data-testid="surface-search" aria-label="搜索设置页面" />
            {invokingMounted && (
              <Button
                data-testid="invoking"
                onClick={() => {
                  void useConfirmStore.getState().requestConfirm({
                    title: '放弃更改？',
                    message: '未保存的修改将丢失。',
                    confirmLabel: '放弃更改',
                    cancelLabel: '继续编辑',
                    variant: 'danger',
                  });
                }}
              >
                触发确认
              </Button>
            )}
            <input data-testid="surface-alt" aria-label="备注" />
          </div>
        </DialogSurface>
      </Dialog>
      {foreignMounted && (
        <Dialog open modalType="modal">
          <DialogSurface>
            <input data-testid="foreign-input" aria-label="Project name" />
          </DialogSurface>
        </Dialog>
      )}
      {/* 面板替身（B5 轮2 组合形态）：真实 .cmd-palette 根类 + role=dialog——
          确认在面板内发起（invokingSurface 记为面板表面）后面板关闭卸载。 */}
      {paletteMounted && (
        <div className="cmd-palette" role="dialog" aria-label="命令面板">
          <input data-testid="palette-input" aria-label="搜索命令" />
        </div>
      )}
      <Button data-testid="outside">Outside</Button>
      <ConfirmDialog />
    </ClosureFluentProvider>
  );
}

async function openConfirm() {
  fireEvent.click(screen.getByTestId('invoking'));
  return screen.findByRole('alertdialog', { name: '放弃更改？' });
}

function confirmButton(label: string) {
  const dialog = document.querySelector('[role="alertdialog"]');
  return Array.from(dialog?.querySelectorAll('button') ?? []).find((b) => b.textContent === label)!;
}

function parentSurface(): HTMLElement {
  return screen.getByTestId('parent-dialog-content').closest<HTMLElement>('[role="dialog"]')!;
}

async function nextFrame() {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

beforeEach(() => {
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
});
afterEach(() => {
  cleanup();
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  vi.unstubAllGlobals();
});

describe('放弃更改路径：发起元素被微任务卸载后的表面内焦点回退（10-02 无命令面板缺陷）', () => {
  it('核心时序：resolve 微任务先卸载发起元素（同 goBack），rAF 回退聚焦表面内默认落点，不手动剥 aria-hidden', async () => {
    const { rerender } = render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();
    markOrphanHidden();

    // 真实序列：resolveConfirm → restore 调度 rAF → confirmResolve 微任务里
    // backToList 卸载详情（发起元素随之卸载）→ rAF 落在卸载之后
    fireEvent.click(confirmButton('放弃更改'));
    rerender(<Harness invokingMounted={false} />);
    expect(screen.queryByTestId('invoking')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    await nextFrame();
    // 回退：焦点落在仍挂载表面的默认可聚焦元素（搜索框），不逃到 body/表面外
    const search = screen.getByTestId('surface-search') as HTMLInputElement;
    expect(search).toHaveFocus();
    expect(document.activeElement?.closest('[role="dialog"]')).toBe(parentSurface());
    // 不手动剥 aria-hidden：孤儿回收归真机 tabster hiddenUpdate（V3 首采样即愈），
    // jsdom 锁「未触碰」
    expect(parentSurface().getAttribute('aria-hidden')).toBe('true');
  });

  it('继续编辑路径（目标存活）行为不变：焦点仍还原发起元素', async () => {
    render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();
    fireEvent.click(confirmButton('继续编辑'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await nextFrame();
    expect(invoking).toHaveFocus();
  });

  it('表面也一起卸载（设置同步被关）：整体 no-op，不抛错不劫持焦点', async () => {
    const { rerender } = render(<Harness invokingMounted />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();
    const outside = screen.getByTestId('outside') as HTMLElement;

    fireEvent.click(confirmButton('放弃更改'));
    // 微任务里连发起方表面一起卸载（极端：设置对话框同步关闭）
    rerender(<div data-testid="bare" />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await nextFrame();
    expect(outside).not.toHaveFocus();
    expect(document.contains(document.activeElement)).toBe(true);
  });

  it('新模态已合法持焦（resolve 微任务里开了别的对话框）：回退不抢', async () => {
    const { rerender } = render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();
    markOrphanHidden();

    fireEvent.click(confirmButton('放弃更改'));
    // 微任务里卸载发起元素 + 开新对话框，新模态 autoFocus 持焦（显式聚焦复现）
    rerender(<Harness invokingMounted={false} foreignMounted />);
    const foreign = await screen.findByTestId('foreign-input');
    (foreign as HTMLInputElement).focus();
    await nextFrame();
    expect(foreign).toHaveFocus();
    expect(screen.queryByTestId('surface-search')).not.toHaveFocus();
    // 新模态对旧表面的合法隔离状态未被剥（CR-…-2 半边）
    expect(parentSurface().getAttribute('aria-hidden')).toBe('true');
  });

  it('rAF 前又有新 requestConfirm（epoch）：旧回退整体作废，不动焦点不剥属性', async () => {
    render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();
    markOrphanHidden();

    fireEvent.click(confirmButton('放弃更改'));
    // rAF 执行前链开下一个确认（remember 递增 epoch 作废旧回退）
    void useConfirmStore
      .getState()
      .requestConfirm({ title: '第二步', message: 'x', cancelLabel: '继续编辑' });
    await screen.findByRole('alertdialog', { name: '第二步' });
    await nextFrame();
    const search = screen.getByTestId('surface-search') as HTMLInputElement;
    expect(search).not.toHaveFocus();
    expect(parentSurface().getAttribute('aria-hidden')).toBe('true');
  });

  // ---- 2026-10-02 晚二轮审核补充（CR-…-E1/E5/E6/B5 轮2）----

  it('E1 目标仍连接但外来新模态已合法持焦：不抢其焦点、不误剥合法隔离（守卫上提到连接路径）', async () => {
    const { rerender } = render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();
    // 模拟新模态对发起方表面的合法隔离（真机由 tabster 清扫设置）
    markOrphanHidden();

    // 继续编辑路径（发起元素仍连接）+ resolve 微任务里开了别的对话框并持焦：
    // 旧实现的连接路径无外来模态守卫——会先剥这层合法 aria-hidden 再把焦点拽出
    fireEvent.click(confirmButton('继续编辑'));
    rerender(<Harness foreignMounted />);
    const foreign = await screen.findByTestId('foreign-input');
    (foreign as HTMLInputElement).focus();
    await nextFrame();

    expect(foreign).toHaveFocus(); // 新模态焦点不被抢
    expect(invoking).not.toHaveFocus();
    expect(parentSurface().getAttribute('aria-hidden')).toBe('true'); // 合法隔离未被剥
  });

  it('E6 发起元素被禁用（disabled 上 focus() 静默 no-op）：视同不可用走表面回退', async () => {
    render(<Harness />);
    const invoking = screen.getByTestId('invoking') as HTMLButtonElement;
    invoking.focus();
    await openConfirm();

    // 焦点移到表面外（若禁用目标被错误地就地 no-op，焦点会停留在这里——
    // 断言「回退落点被聚焦」即可区分 no-op 与回退）
    const outside = screen.getByTestId('outside') as HTMLElement;
    outside.focus();
    invoking.disabled = true;
    fireEvent.click(confirmButton('继续编辑'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await nextFrame();

    // 禁用目标不可聚焦 → 回退表面默认落点（搜索框），不是对禁用钮静默 no-op
    expect(invoking).not.toHaveFocus();
    expect(outside).not.toHaveFocus();
    expect(screen.getByTestId('surface-search')).toHaveFocus();
  });

  it('E5 表面默认落点被禁用：逐档跳过禁用控件，落到下一个可用输入', async () => {
    const { rerender } = render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();

    fireEvent.click(confirmButton('放弃更改'));
    rerender(<Harness invokingMounted={false} />);
    (screen.getByTestId('surface-search') as HTMLInputElement).disabled = true;
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await nextFrame();

    // input 档第一个可用元素 = alt 输入（搜索框被禁用被跳过）
    expect(screen.getByTestId('surface-alt')).toHaveFocus();
  });

  it('B5 组合形态：确认在面板内发起（invokingSurface=面板表面），面板随后关闭卸载——回退整体 no-op 不抛错不劫持', async () => {
    const { rerender } = render(<Harness paletteMounted />);
    (screen.getByTestId('palette-input') as HTMLInputElement).focus();
    // requestConfirm 的 promise 只在 resolve 时 settle——此处不 await（本测只关
    // 记忆/回退路径，不消费其结果）
    void useConfirmStore
      .getState()
      .requestConfirm({ title: '放弃更改？', message: 'x', cancelLabel: '继续编辑' });
    await screen.findByRole('alertdialog');

    // 面板先关闭卸载（其自身关闭链与 confirmFocus 互不干扰），确认随后 resolve：
    // 目标与表面皆随面板断连 → no-op
    rerender(<Harness />);
    fireEvent.click(confirmButton('继续编辑'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await nextFrame();

    expect(document.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(screen.getByTestId('surface-search'));
    expect(document.activeElement).not.toBe(screen.getByTestId('surface-alt'));
  });
});

function markOrphanHidden() {
  // 模拟嵌套清扫在确认开启期给发起方表面挂的隔离状态（真机由 tabster 设置）
  parentSurface().setAttribute('aria-hidden', 'true');
}
