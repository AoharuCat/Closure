import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgyTextAgentStatusView } from '@closure/shared-contracts';
import { AgyTextAgentSection } from '../src/features/model-settings/AgyTextAgentSection';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

// ── 09-25 工作区通道切换：「Closure 文本 Agent」简化卡（开关 + 披露三条）行为测试 ──
//
// 消费面 = shell agyTextAgentIpc 三通道（纯同意翻转——enable/disable 无文件副作用）。
// 测试经 mock `window.orisonDesktop` 注入（ui 测试纪律：不触碰真实 IPC/FS）。t 用真
// zh-CN 词表（translate）——披露文案按「真实中文呈现」断言，不测键名。旧全局通道面
//（四态徽章/冲突块/遮蔽块/立即写入/路径行）测试已随通道退役删除。

const t = (key: string, vars?: Record<string, string | number>): string =>
  translate('zh-CN', key, vars);

function viewOf(overrides: Partial<AgyTextAgentStatusView>): AgyTextAgentStatusView {
  return {
    enabled: true,
    cliKeyPresent: true,
    consentFilePath: 'C:/Users/u/.orison/agy-text-agent/consent.json',
    ...overrides,
  };
}

const ENABLED_VIEW = viewOf({});

function getTextAgentSwitch(): HTMLInputElement {
  return screen.getByRole('switch', { name: t('agyTextAgent.sectionTitle') }) as HTMLInputElement;
}

describe('AgyTextAgentSection（工作区通道简化卡）', () => {
  let statusMock: ReturnType<typeof vi.fn>;
  let enableMock: ReturnType<typeof vi.fn>;
  let disableMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    statusMock = vi.fn(async () => ENABLED_VIEW);
    enableMock = vi.fn(async () => ({ ok: true, view: ENABLED_VIEW }));
    disableMock = vi.fn(async () => ({ ok: true, view: viewOf({ enabled: false }) }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      models: {
        agyTextAgentStatus: statusMock,
        agyTextAgentEnable: enableMock,
        agyTextAgentDisable: disableMock,
      },
    };
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('挂载拉一次 status（无轮询），渲染标题 + InfoLabel 披露三条 + 无回声芯片 + 右侧开启拨动开关', async () => {
    const user = userEvent.setup();
    render(<AgyTextAgentSection t={t} />);
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getTextAgentSwitch()).toBeEnabled());
    expect(document.querySelector('.agy-text-agent-section.closure-settings-card')).toBeTruthy();
    expect(screen.getByText(t('agyTextAgent.sectionTitle'))).toBeTruthy();
    // 开关旁不再重复回声「已开启 / 已关闭」徽标，也不再平铺关闭说明。
    expect(screen.queryByText(t('agyTextAgent.stateEnabled'))).toBeNull();
    expect(screen.queryByText(t('agyTextAgent.stateDisabled'))).toBeNull();
    expect(screen.queryByText(t('agyTextAgent.disabledNote'))).toBeNull();
    // 默认开启（无 declined 记录 = 开启），开关为开启可用。
    const toggle = getTextAgentSwitch();
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(screen.queryByRole('button', { name: t('agyTextAgent.disable') })).toBeNull();
    // 三条技术披露收纳在标题旁的 Fluent InfoLabel 浮层内，点击即可查看。
    const infoBtn = document.querySelector('.fui-InfoLabel__infoButton') as HTMLButtonElement;
    expect(infoBtn).toBeTruthy();
    await user.click(infoBtn);
    await waitFor(() => expect(screen.getByText(t('agyTextAgent.disclosureScope'))).toBeTruthy());
    expect(screen.getByText(t('agyTextAgent.disclosureWorkspace'))).toBeTruthy();
    expect(screen.getByText(t('agyTextAgent.disclosureIndependent'))).toBeTruthy();
    // 稳定后不再有第二次 status 拉取（无轮询）。
    await new Promise((r) => setTimeout(r, 20));
    expect(statusMock).toHaveBeenCalledTimes(1);
  });

  it('开启态拨关开关 → 调 disable（无 confirm 直翻）+ 回显视图翻转 + info toast（无多余关闭说明）', async () => {
    const user = userEvent.setup();
    render(<AgyTextAgentSection t={t} />);
    await waitFor(() => expect(getTextAgentSwitch()).toBeEnabled());
    await user.click(getTextAgentSwitch());
    await waitFor(() => expect(disableMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getTextAgentSwitch()).not.toBeChecked());
    expect(screen.queryByText(t('agyTextAgent.stateDisabled'))).toBeNull();
    expect(screen.queryByText(t('agyTextAgent.disabledNote'))).toBeNull();
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].level).toBe('info');
    expect(toasts[0].message).toBe(t('agyTextAgent.disableDone'));
  });

  it('关闭态拨开开关 → 调 enable + 开关翻至开启 + success toast', async () => {
    const user = userEvent.setup();
    statusMock = vi.fn(async () => viewOf({ enabled: false }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      models: {
        agyTextAgentStatus: statusMock,
        agyTextAgentEnable: enableMock,
        agyTextAgentDisable: disableMock,
      },
    };
    render(<AgyTextAgentSection t={t} />);
    await waitFor(() => expect(getTextAgentSwitch()).toBeEnabled());
    expect(getTextAgentSwitch()).not.toBeChecked();
    await user.click(getTextAgentSwitch());
    await waitFor(() => expect(enableMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getTextAgentSwitch()).toBeChecked());
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].level).toBe('success');
    expect(toasts[0].message).toBe(t('agyTextAgent.enableDone'));
  });

  it('处理中禁用开关防连点，完成后恢复可用', async () => {
    const user = userEvent.setup();
    let resolveDisable!: (value: { ok: true; view: AgyTextAgentStatusView }) => void;
    disableMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDisable = resolve;
        }),
    );
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      models: {
        agyTextAgentStatus: statusMock,
        agyTextAgentEnable: enableMock,
        agyTextAgentDisable: disableMock,
      },
    };
    render(<AgyTextAgentSection t={t} />);
    await waitFor(() => expect(getTextAgentSwitch()).toBeEnabled());

    await user.click(getTextAgentSwitch());
    expect(getTextAgentSwitch()).toBeDisabled();
    await user.click(getTextAgentSwitch());
    expect(disableMock).toHaveBeenCalledTimes(1);

    resolveDisable({ ok: true, view: viewOf({ enabled: false }) });
    await waitFor(() => expect(getTextAgentSwitch()).toBeEnabled());
    expect(getTextAgentSwitch()).not.toBeChecked();
  });

  it('enable 失败（operation-failed）→ 错误 toast + 重拉状态收敛', async () => {
    const user = userEvent.setup();
    enableMock = vi.fn(async () => ({ ok: false, error: 'operation-failed' }));
    statusMock = vi.fn(async () => viewOf({ enabled: false }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      models: {
        agyTextAgentStatus: statusMock,
        agyTextAgentEnable: enableMock,
        agyTextAgentDisable: disableMock,
      },
    };
    render(<AgyTextAgentSection t={t} />);
    await waitFor(() => expect(getTextAgentSwitch()).toBeEnabled());
    await user.click(getTextAgentSwitch());
    await waitFor(() => expect(enableMock).toHaveBeenCalledTimes(1));
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].level).toBe('error');
    expect(toasts[0].message).toBe(t('agyTextAgent.enableFailed'));
    // 失败不带视图 → 组件重拉 status——卡面收敛到盘上真相（仍关闭态）。
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(2));
    expect(getTextAgentSwitch()).not.toBeChecked();
    expect(getTextAgentSwitch()).toBeEnabled();
  });

  it('status 读取失败 → 开关禁用 + 失败块 + 重新检测可恢复', async () => {
    const user = userEvent.setup();
    statusMock = vi.fn(async () => null);
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      models: {
        agyTextAgentStatus: statusMock,
        agyTextAgentEnable: enableMock,
        agyTextAgentDisable: disableMock,
      },
    };
    render(<AgyTextAgentSection t={t} />);
    await waitFor(() => expect(screen.getByText(t('agyTextAgent.statusFailed'))).toBeTruthy());
    expect(getTextAgentSwitch()).not.toBeChecked();
    expect(getTextAgentSwitch()).toBeDisabled();
    statusMock.mockImplementation(async () => ENABLED_VIEW);
    await user.click(screen.getByRole('button', { name: t('agyTextAgent.recheck') }));
    await waitFor(() => expect(getTextAgentSwitch()).toBeChecked());
    expect(getTextAgentSwitch()).toBeEnabled();
  });

  it('旧全局通道死面零残留：无「立即写入」钮 / 无四态徽章键渲染（键已删——t 回落键名，界面上不存在）', async () => {
    render(<AgyTextAgentSection t={t} />);
    await waitFor(() => expect(statusMock).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: t('agyTextAgent.writeNow') })).toBeNull();
    expect(screen.queryByText(t('agyTextAgent.stateCurrent'))).toBeNull();
    expect(screen.queryByText(t('agyTextAgent.foreignTitle'))).toBeNull();
    expect(screen.queryByText(t('agyTextAgent.shadowTitle'))).toBeNull();
  });
});
