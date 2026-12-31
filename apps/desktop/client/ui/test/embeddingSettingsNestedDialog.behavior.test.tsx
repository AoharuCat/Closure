// Real nested Fluent regression: closing retrieval confirmation must preserve
// the actual SettingsDialog accessibility/focus and the unloaded Models panel.
import { useState } from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  EmbeddingSettingsDesktopApi,
  IndexStatus,
  ModelConfig,
} from '@closure/shared-contracts';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import { useRestoreFocusTarget } from '../src/shared/components/fluent';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import {
  embeddingStatus,
  unconfiguredGlobalBudget,
  uninitializedGlobalBudgetUpdate,
} from './localEmbeddingFixtures';

const original = useAppStore.getState();
const closed = vi.fn();
const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');
let status: ReturnType<typeof embeddingStatus>;
let bridge: EmbeddingSettingsDesktopApi;
let save: ReturnType<typeof vi.fn<(config: ModelConfig) => Promise<void>>>;

function Host() {
  const [open, setOpen] = useState(false);
  const restore = useRestoreFocusTarget();
  return (
    <>
      <button {...restore} onClick={() => setOpen(true)}>
        打开设置
      </button>
      <SettingsDialog
        open={open}
        onClose={() => {
          closed();
          setOpen(false);
        }}
      />
    </>
  );
}
beforeEach(() => {
  closed.mockClear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 900 }));
  offsetParent.mockImplementation(function (this: HTMLElement) {
    return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
  });
  useAppStore.setState({
    currentProject: null,
    resolvedLocale: 'zh-CN',
    theme: 'light',
    animationEffects: false,
    modelConfig: { keys: [], embeddingBackend: 'remote' },
    settingsSectionTarget: { section: 'model', requestId: 1 },
    localEmbeddingStatus: null,
    localEmbeddingReading: false,
    localEmbeddingAction: null,
    localEmbeddingError: null,
    indexStatus: null,
    indexLoading: false,
    indexError: null,
    indexRebuilding: null,
    setModelConfig: original.setModelConfig,
    readLocalEmbedding: original.readLocalEmbedding,
    watchLocalEmbedding: original.watchLocalEmbedding,
    runLocalEmbeddingCommand: original.runLocalEmbeddingCommand,
    fetchIndexStatus: original.fetchIndexStatus,
  });
  status = embeddingStatus();
  status.artifacts = {
    ...status.artifacts,
    phase: 'downloaded',
    verifiedFiles: 12,
    receivedBytes: 541822049,
  };
  bridge = {
    read: vi.fn(async () => status),
    command: vi.fn(async () => ({ ok: true as const, status })),
    onChanged: vi.fn(() => vi.fn()),
    readGlobalBudget: vi.fn(async () => unconfiguredGlobalBudget()),
    updateGlobalBudget: vi.fn(async () => uninitializedGlobalBudgetUpdate()),
  };
  save = vi.fn(async (config: ModelConfig) => {
    status = {
      ...status,
      backend: config.embeddingBackend ?? 'remote',
      selectionRevision: 'nested-selection-2',
      activation: { phase: 'pending', errorCode: null },
    };
  });
  const index: IndexStatus = {
    embeddingConfiguredModelId: null,
    craft: { count: 0, pending: 6, model: null, degraded: false },
    story: {
      projectId: null,
      projectAssets: 0,
      assetCards: 0,
      settingMd: 0,
      chapterChunks: 0,
      chapterSummaries: 0,
      pending: 0,
      model: null,
      degraded: false,
    },
  };
  Object.assign(window, {
    closureDesktop: {
      localMl: {
        ...(bridge?.read !== undefined ? { embeddingRead: bridge.read } : {}),
        ...(bridge?.command !== undefined ? { embeddingCommand: bridge.command } : {}),
        ...(bridge?.readGlobalBudget !== undefined
          ? { embeddingReadGlobalBudget: bridge.readGlobalBudget }
          : {}),
        ...(bridge?.updateGlobalBudget !== undefined
          ? { embeddingUpdateGlobalBudget: bridge.updateGlobalBudget }
          : {}),
        ...(bridge?.onChanged !== undefined ? { embeddingOnChanged: bridge.onChanged } : {}),
      },
      settings: { saveModelConfig: save },
      chapter: { getIndexStatus: vi.fn(async () => index) },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useConfirmStore.setState({
    confirmOpen: false,
    confirmOptions: null,
    confirmResolve: null,
    confirmChoiceResolve: null,
  });
  bodyRect.mockReset();
  offsetParent.mockReset();
  vi.unstubAllGlobals();
});

/**
 * 模态遮罩定位（不触碰 Fluent 私有类名）：沿用 newProjectDialogCreate.test.tsx 的
 * 公共契约，role="dialog" 表面在 portal 中的前一个兄弟即 aria-hidden 的遮罩
 *（Fluent 渲染序 [backdrop, surface]；motion 可能包一层，故向内下探 aria-hidden 节点）。
 * 指针事件须真实落在遮罩上才能驱动 Fluent 的 backdropClick 关闭通道。
 */
function dialogBackdrop(surface: HTMLElement): HTMLElement {
  let node: Element | null = surface.previousElementSibling;
  while (
    node &&
    node.getAttribute('aria-hidden') !== 'true' &&
    !node.querySelector('[aria-hidden="true"]')
  ) {
    node = node.previousElementSibling;
  }
  if (!node) throw new Error('Fluent dialog backdrop not found before role=dialog surface');
  return node.querySelector<HTMLElement>('[aria-hidden="true"]') ?? (node as HTMLElement);
}

it('keeps the provider draft editable after cancelling a backdrop dismissal (#5)', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  render(
    <ClosureFluentProvider>
      <Host />
      <ConfirmDialog />
    </ClosureFluentProvider>,
  );
  await user.click(screen.getByRole('button', { name: '打开设置' }));
  const settings = await screen.findByRole('dialog', { name: '设置' });
  await user.click(await within(settings).findByRole('button', { name: '添加供应商' }));
  const name = await within(settings).findByLabelText('供应商名称');
  await user.type(name, 'Draft');

  await user.click(dialogBackdrop(settings));
  const confirm = await screen.findByRole('alertdialog', { name: '放弃未保存的更改？' });
  await user.click(within(confirm).getByRole('button', { name: '继续编辑' }));
  await waitFor(() => expect(confirm.isConnected).toBe(false));
  await waitFor(() => expect(name).toHaveFocus());
  await user.keyboard(' 2');
  expect(name).toHaveValue('Draft 2');

  // 等过 Tabster 的延迟隐藏簿记窗口（假时钟确定性推进，零真实 sleep）。
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(name).toHaveFocus();
  expect(settings.getAttribute('aria-hidden')).not.toBe('true');

  const protocol = within(settings).getByLabelText('协议');
  await user.click(protocol);
  expect(protocol).toHaveFocus();
  await user.selectOptions(protocol, 'anthropic-compatible');
  expect(protocol).toHaveValue('anthropic-compatible');
  expect(closed).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it.each([
  ['confirm', 'reduced'],
  ['cancel', 'reduced'],
  ['escape', 'reduced'],
  ['confirm', 'full'],
  ['cancel', 'full'],
  ['escape', 'full'],
] as const)(
  'real nested retrieval %s (%s motion) preserves Settings, focus and manual activation',
  async (action, motion) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    useAppStore.setState({ animationEffects: motion === 'full' });
    render(
      <ClosureFluentProvider>
        <Host />
      </ClosureFluentProvider>,
    );
    await user.click(screen.getByRole('button', { name: '打开设置' }));
    const parent = await screen.findByRole('dialog', { name: '设置' });
    await user.click(await within(parent).findByRole('tab', { name: '本地模型与离线引擎' }));
    await within(parent).findByText('已就绪 · 待机');
    const local = within(parent).getByRole('radio', { name: '本地' });
    await user.click(local);
    const child = await screen.findByRole('dialog', { name: '切换到本地检索？' });
    if (action === 'confirm')
      await user.click(within(child).getByRole('button', { name: '切换检索后端' }));
    else if (action === 'cancel')
      await user.click(within(child).getByRole('button', { name: '保留当前后端' }));
    else await user.keyboard('{Escape}');
    await waitFor(() => expect(child.isConnected).toBe(false));
    // restoreInvokingFocus schedules focus restoration via jsdom's requestAnimationFrame,
    // which uses the host realm's setTimeout outside vi.useFakeTimers in vmForks.
    await waitFor(() => expect(local).toHaveFocus());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const trace = {
      closeRequests: closed.mock.calls.length,
      connected: parent.isConnected,
      hidden: parent.getAttribute('aria-hidden'),
      focusedRole: document.activeElement?.getAttribute('role'),
      focusedLabel: document.activeElement?.getAttribute('aria-label'),
      focusedText: document.activeElement?.textContent?.slice(0, 80),
      childConnected: child.isConnected,
    };
    expect(closed, JSON.stringify(trace)).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '设置' }), JSON.stringify(trace)).toBe(parent);
    expect(within(parent).getByRole('navigation')).toBeTruthy();
    expect(local, JSON.stringify(trace)).toHaveFocus();
    expect(within(parent).getByText('已就绪 · 待机')).toBeTruthy();
    expect(within(parent).getAllByText('高级诊断与详情').length).toBeGreaterThanOrEqual(1);
    expect(bridge.command).not.toHaveBeenCalled();
    if (action === 'confirm') {
      expect(save).toHaveBeenCalledExactlyOnceWith({ keys: [], embeddingBackend: 'local' });
      expect(within(parent).getByRole('radio', { name: '本地' })).toBeChecked();
      expect(within(parent).getByRole('button', { name: '立即加载' })).toBeEnabled();
    } else {
      expect(save).not.toHaveBeenCalled();
      expect(within(parent).getByRole('radio', { name: '云端' })).toBeChecked();
    }
    // A second Escape is the parent's own dismissal, proving child Escape did
    // not globally disable the original Fluent parent close contract.
    if (action === 'escape') {
      await user.keyboard('{Escape}');
      await waitFor(() => expect(closed).toHaveBeenCalledOnce());
    }
  },
);

it('local-to-remote confirm restores invoking Remote after delayed public readback', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  useAppStore.setState({ modelConfig: { keys: [], embeddingBackend: 'local' } });
  status = { ...status, backend: 'local' };
  render(
    <ClosureFluentProvider>
      <Host />
    </ClosureFluentProvider>,
  );
  await user.click(screen.getByRole('button', { name: '打开设置' }));
  const parent = await screen.findByRole('dialog', { name: '设置' });
  await user.click(await within(parent).findByRole('tab', { name: '本地模型与离线引擎' }));
  await within(parent).findByText('已就绪 · 待机');
  const remote = within(parent).getByRole('radio', { name: '云端' });
  await user.click(remote);
  const child = await screen.findByRole('dialog', { name: '切换到云端检索？' });
  let finishRead!: (value: ReturnType<typeof embeddingStatus>) => void;
  const pendingRead = new Promise<ReturnType<typeof embeddingStatus>>((resolve) => {
    finishRead = resolve;
  });
  let readPending = false;
  vi.mocked(bridge.read).mockImplementationOnce(() => {
    readPending = true;
    return pendingRead;
  });
  await user.click(within(child).getByRole('button', { name: '切换检索后端' }));
  await waitFor(() => expect(child.isConnected).toBe(false));
  expect(readPending).toBe(true);
  expect(remote).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(remote).toBeDisabled();
  await act(async () => {
    finishRead(status);
    await pendingRead;
  });
  await waitFor(() => expect(remote).toBeEnabled());
  // restoreInvokingFocus schedules focus restoration via jsdom's requestAnimationFrame,
  // which uses the host realm's setTimeout outside vi.useFakeTimers in vmForks.
  // Match test #1: wait for focus restoration first, then advance past Tabster's
  // 500ms deferred hidden-update window and re-assert focus synchronously.
  await waitFor(() => {
    const trace = {
      activeTag: document.activeElement?.tagName,
      activeText: document.activeElement?.textContent?.slice(0, 100),
      disabled: (remote as HTMLInputElement).disabled,
    };
    expect(remote, JSON.stringify(trace)).toHaveFocus();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(closed).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: '设置' })).toBe(parent);
  expect(bridge.command).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledExactlyOnceWith({ keys: [], embeddingBackend: 'remote' });
  expect(remote).toBeChecked();
  expect(within(parent).getByText('已就绪 · 待机')).toBeTruthy();
  expect(within(parent).getAllByText('高级诊断与详情').length).toBeGreaterThanOrEqual(1);
  expect(within(parent).getByRole('button', { name: '连接云端检索' })).toBeEnabled();
  const trace = {
    activeTag: document.activeElement?.tagName,
    activeText: document.activeElement?.textContent?.slice(0, 100),
    disabled: (remote as HTMLInputElement).disabled,
  };
  expect(remote, JSON.stringify(trace)).toHaveFocus();
});
