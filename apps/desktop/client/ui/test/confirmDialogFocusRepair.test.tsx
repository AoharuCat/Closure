import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Button, Dialog, DialogSurface } from '../src/shared/components/fluent';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

/**
 * 10-02 真机发现 #3 回归：设置内嵌套离开确认取消后，焦点逃到顶栏入口、外层
 * 对话框表面遗留孤儿 aria-hidden="true"（无障碍树里对话框隐形、工作区可达）。
 * 修复 = 确认框关闭后把焦点还给发起元素，并移除其所属对话框表面的孤儿
 * aria-hidden。真机机理（Fluent 嵌套还原链 + tabster 簿记级联）见
 * src/shared/store/confirmFocus.ts 注释；此处锁定修复契约本身。
 */

function Harness({ invokingMounted = true }: { invokingMounted?: boolean } = {}) {
  return (
    <ClosureFluentProvider>
      <Dialog open modalType="modal">
        <DialogSurface>
          <div data-testid="parent-dialog-content">Parent surface</div>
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
        </DialogSurface>
      </Dialog>
      <Button>Outside</Button>
      <ConfirmDialog />
    </ClosureFluentProvider>
  );
}

async function openConfirm() {
  fireEvent.click(screen.getByTestId('invoking'));
  return screen.findByRole('alertdialog', { name: '放弃更改？' });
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

describe('确认框关闭后的焦点与 aria-hidden 修复（10-02 真机发现 #3）', () => {
  it('取消后焦点还原给发起控件，且发起方对话框表面的孤儿 aria-hidden 被移除', async () => {
    render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    const confirm = await openConfirm();
    // 模拟嵌套 modal 清扫遗留：发起方所在表面被标 aria-hidden（真机由 tabster 设置）
    const parentSurface = screen.getByTestId('parent-dialog-content').closest('[role="dialog"]');
    parentSurface?.setAttribute('aria-hidden', 'true');
    const cancel = Array.from(confirm.querySelectorAll('button')).find(
      (b) => b.textContent === '继续编辑',
    )!;
    fireEvent.click(cancel);
    await waitFor(() => expect(invoking).toHaveFocus());
    await waitFor(() => expect(parentSurface?.getAttribute('aria-hidden')).toBeNull());
  });

  it('确认路径同样还原焦点（放弃更改后仍在发起方对话框内）', async () => {
    render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    const confirm = await openConfirm();
    const confirmBtn = Array.from(confirm.querySelectorAll('button')).find(
      (b) => b.textContent === '放弃更改',
    )!;
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(invoking).toHaveFocus());
  });

  it('发起元素已卸载且表面内无可聚焦落点时安全跳过，不抛错不劫持焦点（有落点时的表面内回退见 confirmFocusDiscardFallback.test.tsx）', async () => {
    const { rerender } = render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus(); // CR-PC-B1：必须真实记入 invoking，isConnected 卸载守卫才被行使
    const confirm = await openConfirm();
    rerender(<Harness invokingMounted={false} />);
    expect(screen.queryByTestId('invoking')).not.toBeInTheDocument();
    const cancel = Array.from(confirm.querySelectorAll('button')).find(
      (b) => b.textContent === '继续编辑',
    )!;
    expect(() => fireEvent.click(cancel)).not.toThrow();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    // 等一帧让 restore 的 rAF 回调真正执行后再断（CR-PC-TF-5：restore 回调含
    // isConnected 卸载守卫，断言须落在 rAF 之后才有判别力）。
    await new Promise((r) => setTimeout(r, 30));
    // 卸载守卫：焦点不被劫持到已卸载元素（仍在文档体内，不逃出）
    expect(document.activeElement).not.toBe(invoking);
    expect(document.contains(document.activeElement)).toBe(true);
  });

  it('resolve 后同帧链开下一个确认（CR-PC-E3）：旧 restore 一帧回调作废，不误摘新表面的 aria-hidden、不抢焦点', async () => {
    render(<Harness />);
    const invoking = screen.getByTestId('invoking');
    invoking.focus();
    await openConfirm();
    const parentSurface = screen.getByTestId('parent-dialog-content').closest('[role="dialog"]');
    // 取消 A，并在同一帧（rAF 前）程序化链开 B（模拟微任务续体里的链式确认）
    const cancelA = Array.from(document.querySelectorAll('[role="alertdialog"] button')).find(
      (b) => b.textContent === '继续编辑',
    )!;
    fireEvent.click(cancelA);
    // rAF 尚未执行时发起 B：remember 使 A 的在途 restore 作废
    void useConfirmStore
      .getState()
      .requestConfirm({ title: '第二步', message: 'x', cancelLabel: '继续编辑' });
    const confirmB = await screen.findByRole('alertdialog', { name: '第二步' });
    expect(confirmB).toBeInTheDocument();
    // 模拟 B 开启时外层表面的合法模态清扫（真机由 tabster 设置；CR-PC-TF-2：
    // 不带守卫时 A 的旧回调会把这层合法 aria-hidden 误摘——此断言锁该半边）。
    parentSurface?.setAttribute('aria-hidden', 'true');
    // 让一帧过去：A 的 restore 回调应已作废——焦点不在 invoking 上（未被 A 的纠正劫持），
    // B 的合法 aria-hidden 也未被 A 的旧回调摘除。
    await new Promise((r) => setTimeout(r, 60));
    expect(document.activeElement).not.toBe(invoking);
    expect(parentSurface?.getAttribute('aria-hidden')).toBe('true');
    const cancelB = Array.from(confirmB.querySelectorAll('button')).find(
      (b) => b.textContent === '继续编辑',
    )!;
    fireEvent.click(cancelB);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('非聚焦发起（程序化调用）时不做焦点还原', async () => {
    render(<Harness />);
    // 页面无焦点（body）时程序化发起（promise 由点击取消解决，这里不 await）
    (document.activeElement as HTMLElement)?.blur();
    void useConfirmStore
      .getState()
      .requestConfirm({ title: '放弃更改？', message: 'x', cancelLabel: '继续编辑' });
    const confirm = await screen.findByRole('alertdialog');
    const cancel = Array.from(confirm.querySelectorAll('button')).find(
      (b) => b.textContent === '继续编辑',
    )!;
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    // 不劫持：修复路径对 body 发起是 no-op，不抛错、不移动焦点
    expect(document.activeElement).toBe(document.body);
  });
});
