/**
 * 子4 W6（design §4.4/§8 E2E 清单）：设置页「MCP 工具桥」小节组件测试。
 *
 * - 状态机四态：ok（已授权 + 开关开启）/ missing-consent（未配置 + 开关关闭）/
 *   conflict（规则原文 + 指引 + 开关禁用 + 次级「重新检测」钮）/ declined（已拒绝 +
 *   纯文本降级说明 + 开关关闭可重新开启）。
 * - 拨开开关（missing-consent / declined）→ agy-bridge:consent(allowed) 写；写后视图与开关刷新。
 * - 拨关开关（ok）：confirm（danger）取消 → 不调 revoke 且开关保持开启；确认 → agy-bridge:revoke；
 *   active-sessions 拒绝 → 活动会话提示且开关保持开启（不静默失败）。
 * - 不把 legacy status.homeRoot 展示为当前运行的临时目录。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AgyBridgeSection,
  BRIDGE_SESSION_IDLE_TTL_MINUTES,
} from '../src/features/model-settings/AgyBridgeSection';
import { translate } from '../src/shared/i18n/useI18n';
import {
  __resetAgyBridgeStoreForTest,
  useAgyBridgeStore,
} from '../src/shared/store/agyBridgeStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import type {
  AgyBridgeConsentResult,
  AgyBridgeRevokeResult,
  AgyBridgeStatusView,
} from '@closure/shared-contracts';

const bridgeMocks = vi.hoisted(() => ({
  models: {
    agyBridgeStatus: vi.fn(),
    agyBridgeSetConsent: vi.fn(),
    agyBridgeRevoke: vi.fn(),
  },
}));

const t = (key: string, vars?: Record<string, string | number>): string =>
  translate('zh-CN', key, vars);

function view(overrides: Partial<AgyBridgeStatusView> = {}): AgyBridgeStatusView {
  return {
    state: 'ok',
    conflicts: [],
    consent: 'allowed',
    homeRoot: 'C:/Users/reader/.orison/agy-bridge/home',
    consentFilePath: 'C:/Users/reader/.orison/agy-bridge/consent.json',
    ...overrides,
  };
}

function getBridgeSwitch(): HTMLInputElement {
  return screen.getByRole('switch', { name: t('agyBridge.sectionTitle') }) as HTMLInputElement;
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  useConfirmStore.getState().resolveConfirm(false);
  useToastStore.setState({ toasts: [] });
  (window as unknown as { closureDesktop: unknown }).closureDesktop = bridgeMocks;
  bridgeMocks.models.agyBridgeStatus.mockReset().mockResolvedValue(view());
  bridgeMocks.models.agyBridgeSetConsent.mockReset();
  bridgeMocks.models.agyBridgeRevoke.mockReset();
});

afterEach(() => cleanup());

describe('AgyBridgeSection 状态机四态', () => {
  it('ok → 开关开启可用且不渲染多余「已授权」回声芯片（SettingsCard 统一样式，无旧矩形关闭钮）', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(view());
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());
    expect(document.querySelector('.agy-bridge-section.closure-settings-card')).toBeTruthy();
    expect(screen.queryByText(t('agyBridge.stateOk'))).toBeNull();
    expect(screen.queryByText('C:/Users/reader/.orison/agy-bridge/home')).toBeNull();
    const toggle = getBridgeSwitch();
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(screen.queryByRole('button', { name: t('agyBridge.revoke') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('agyBridge.authorize') })).toBeNull();
  });

  it('missing-consent → 开关关闭可用且不渲染多余「未配置」回声芯片', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(
      view({ state: 'missing-consent', consent: undefined }),
    );
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());
    expect(screen.queryByText(t('agyBridge.stateMissingConsent'))).toBeNull();
    const toggle = getBridgeSwitch();
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeEnabled();
  });

  it('conflict → 规则原文 + 指引 + 开关禁用 + 次级「重新检测」钮', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(
      view({
        state: 'conflict',
        consent: undefined,
        conflicts: ['mcp(novel-writing/*)', 'mcp(*)'],
      }),
    );
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(screen.getByText(t('agyBridge.stateConflict'))).toBeTruthy());
    const section = document.querySelector('.agy-bridge-section')!;
    expect(section.textContent).toContain('mcp(novel-writing/*)');
    expect(section.textContent).toContain('mcp(*)');
    expect(section.textContent).toContain('不会代你改动这些规则');
    const toggle = getBridgeSwitch();
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    expect(screen.getByRole('button', { name: t('agyBridge.recheck') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('agyBridge.authorize') })).toBeNull();
  });

  // ── CR-19（子3 CR 批）：空 conflicts 如实展示「原因不可用」——不伪造 ['mcp(*)'] 清单 ──
  it('CR-19: conflict 且 conflicts 空 → 「冲突原因不可用」态，不伪造 mcp(*) 规则展示', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(
      view({ state: 'conflict', consent: undefined, conflicts: [] }),
    );
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(screen.getByText(t('agyBridge.stateConflict'))).toBeTruthy());
    const section = document.querySelector('.agy-bridge-section')!;
    expect(section.textContent).toContain(t('agyBridge.conflictReasonUnavailable'));
    // 假清单防线：伪造的 mcp(*) 规则条目不得出现（真实规则存在与否是事实问题）。
    expect(section.querySelectorAll('.agy-bridge-conflict-rules li')).toHaveLength(0);
    expect(section.textContent).not.toContain('mcp(*)');
    expect(getBridgeSwitch()).toBeDisabled();
  });

  it('declined → 纯文本降级说明 + 开关关闭可重新开启（不渲染多余「已拒绝」回声芯片）', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(
      view({ state: 'declined', consent: 'declined' }),
    );
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());
    expect(screen.queryByText(t('agyBridge.stateDeclined'))).toBeNull();
    expect(document.querySelector('.agy-bridge-section')!.textContent).toContain('纯文本模式');
    const toggle = getBridgeSwitch();
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeEnabled();
  });

  it('状态读取失败（null）→ 开关禁用 + 提示 + 次级「重新检测」可恢复', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValueOnce(null);
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(screen.getByText(t('agyBridge.statusFailed'))).toBeTruthy());
    expect(getBridgeSwitch()).not.toBeChecked();
    expect(getBridgeSwitch()).toBeDisabled();

    bridgeMocks.models.agyBridgeStatus.mockResolvedValueOnce(view());
    fireEvent.click(screen.getByRole('button', { name: t('agyBridge.recheck') }));
    await waitFor(() => expect(getBridgeSwitch()).toBeChecked());
    expect(getBridgeSwitch()).toBeEnabled();
  });
});

describe('AgyBridgeSection 操作', () => {
  it('missing-consent 拨开开关 → agy-bridge:consent(allowed) 写并翻至开启', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(
      view({ state: 'missing-consent', consent: undefined }),
    );
    bridgeMocks.models.agyBridgeSetConsent.mockResolvedValue({
      ok: true,
      view: view(),
    } as AgyBridgeConsentResult);
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());

    fireEvent.click(getBridgeSwitch());
    await waitFor(() =>
      expect(bridgeMocks.models.agyBridgeSetConsent).toHaveBeenCalledWith({ consent: 'allowed' }),
    );
    await waitFor(() => expect(useAgyBridgeStore.getState().status?.state).toBe('ok'));
    expect(getBridgeSwitch()).toBeChecked();
  });

  it('declined 拨开开关 → 重新授权写 allowed 并翻至开启', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(
      view({ state: 'declined', consent: 'declined' }),
    );
    bridgeMocks.models.agyBridgeSetConsent.mockResolvedValue({
      ok: true,
      view: view(),
    } as AgyBridgeConsentResult);
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());

    fireEvent.click(getBridgeSwitch());
    await waitFor(() =>
      expect(bridgeMocks.models.agyBridgeSetConsent).toHaveBeenCalledWith({ consent: 'allowed' }),
    );
    await waitFor(() => expect(getBridgeSwitch()).toBeChecked());
  });

  it('ok 拨关开关 → confirm 取消 → 不调 revoke 且开关保持开启', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(view());
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeChecked());

    fireEvent.click(getBridgeSwitch());
    await waitFor(() => expect(useConfirmStore.getState().confirmOptions?.variant).toBe('danger'));
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    expect(bridgeMocks.models.agyBridgeRevoke).not.toHaveBeenCalled();

    useConfirmStore.getState().resolveConfirm(false);
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());
    expect(bridgeMocks.models.agyBridgeRevoke).not.toHaveBeenCalled();
    expect(getBridgeSwitch()).toBeChecked();
    expect(useAgyBridgeStore.getState().status?.state).toBe('ok');
  });

  it('ok 拨关开关 → confirm 确认 → agy-bridge:revoke；成功后状态与开关翻回未配置', async () => {
    bridgeMocks.models.agyBridgeStatus
      .mockResolvedValueOnce(view())
      .mockResolvedValue(view({ state: 'missing-consent', consent: undefined }));
    bridgeMocks.models.agyBridgeRevoke.mockResolvedValue({ ok: true } as AgyBridgeRevokeResult);
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeChecked());

    fireEvent.click(getBridgeSwitch());
    // confirm 未决 → revoke IPC 未发。
    await Promise.resolve();
    expect(bridgeMocks.models.agyBridgeRevoke).not.toHaveBeenCalled();
    useConfirmStore.getState().resolveConfirm(true);
    await waitFor(() => expect(bridgeMocks.models.agyBridgeRevoke).toHaveBeenCalled());
    await waitFor(() => expect(useAgyBridgeStore.getState().status?.state).toBe('missing-consent'));
    expect(getBridgeSwitch()).not.toBeChecked();
  });

  it('revoke 遇活动桥会话 → 活动会话提示且开关保持开启（不静默失败）', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(view());
    bridgeMocks.models.agyBridgeRevoke.mockResolvedValue({
      ok: false,
      error: 'active-sessions',
      activeSessions: ['sess-1'],
    } as AgyBridgeRevokeResult);
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeChecked());

    fireEvent.click(getBridgeSwitch());
    useConfirmStore.getState().resolveConfirm(true);
    await waitFor(() =>
      expect(
        useToastStore.getState().toasts.some((toast) => toast.message.includes('正在进行的桥会话')),
      ).toBe(true),
    );
    // 状态与开关保持 ok/开启（未翻转）。
    expect(useAgyBridgeStore.getState().status?.state).toBe('ok');
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());
    expect(getBridgeSwitch()).toBeChecked();
  });

  // ── R11（dogfood F15）：释放条件是 idle TTL 自动回收，不是「对话结束」——提示必须如实 ──
  it('R11: 活动会话提示如实说明释放条件（闲置 N 分钟自动释放），不含做不到的「先结束对话」指引', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(view());
    bridgeMocks.models.agyBridgeRevoke.mockResolvedValue({
      ok: false,
      error: 'active-sessions',
      activeSessions: ['sess-1'],
    } as AgyBridgeRevokeResult);
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeChecked());

    fireEvent.click(getBridgeSwitch());
    useConfirmStore.getState().resolveConfirm(true);
    const toast = await waitFor(() => {
      const found = useToastStore
        .getState()
        .toasts.find((item) => item.message.includes('正在进行的桥会话'));
      expect(found).toBeTruthy();
      return found!;
    });
    // 真实释放条件：闲置超时自动回收，且分钟数与 UI 常量（shell TTL 镜像）单源。
    expect(toast.message).toContain('自动释放');
    expect(toast.message).toContain(`${BRIDGE_SESSION_IDLE_TTL_MINUTES} 分钟`);
    // 旧文案的假出路（结束对话）不得再出现——照做关不掉（真机复现）。
    expect(toast.message).not.toContain('结束');
    expect(toast.message).not.toContain('对话');
  });

  // ── CR-19（子3 CR 批）：busy 复位 finally 化——失败路径开关不钉死 ──
  it('CR-19: authorize 失败（IPC null）→ 错误提示后开关恢复可用（busy 复位，可重试）', async () => {
    bridgeMocks.models.agyBridgeStatus.mockResolvedValue(
      view({ state: 'missing-consent', consent: undefined }),
    );
    bridgeMocks.models.agyBridgeSetConsent.mockResolvedValue(null);
    render(<AgyBridgeSection t={t} />);
    await waitFor(() => expect(getBridgeSwitch()).toBeEnabled());
    const toggle = getBridgeSwitch();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        useToastStore.getState().toasts.some((toast) => toast.message.includes('授权写入失败')),
      ).toBe(true),
    );
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    // 重试再发一次（busy 未死锁的最强证据）。
    fireEvent.click(toggle);
    await waitFor(() => expect(bridgeMocks.models.agyBridgeSetConsent).toHaveBeenCalledTimes(2));
  });
});
