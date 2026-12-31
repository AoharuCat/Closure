import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { useToastStore } from '../src/shared/store/toastStore';

// ── 09-12 子3 W4 → W9（design §14.2）：供应商详情的参数面——连接「高级」（超时 / 流式 /
// 证书 / 自定义请求头）+ 模型卡展开的参数区（常用直出 + 「高级」）/ CLI 形态隐藏 + 保存前
// 校验与 schema 拒收的提示（底部操作条上方）。──

const baseKey: ApiKeyEntry = {
  id: 'key_001',
  name: 'GPT-4o',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.openai.com',
  apiKey: '',
  customHeaders: { 'X-Route-Tag': 'closure' },
  models: [
    {
      id: 'gpt-4o',
      alias: 'GPT-4o Omni',
      capability: 'text',
      enabled: true,
      defaults: { temperature: 0.7 },
    },
  ],
};

const cliKey: ApiKeyEntry = {
  id: 'key_agy',
  name: 'Antigravity',
  protocol: 'antigravity-cli',
  cliExecutable: 'C:/agy/bin/agy.exe',
  models: [
    { id: 'gemini-3.8-pro-high', alias: 'Gemini 3.8 Pro', capability: 'text', enabled: true },
  ],
};

function buildConfig(keys: ApiKeyEntry[]): ModelConfig {
  return { keys };
}

const tFake = (key: string) => key;

async function openProvider(name: string) {
  await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${name}`) }));
}

/** 连接组「高级」展开钮（模型卡参数区里还有一个同名的，按所在组区分）。 */
function connectionAdvancedToggle() {
  const group = screen.getByRole('region', { name: 'settings.connectionSection' });
  return within(group).getByRole('button', { name: 'settings.advancedSettings' });
}

/** 展开模型卡（展开钮以模型显示名命名）。 */
async function expandModel(title: string) {
  await userEvent.click(screen.getByRole('button', { name: title, expanded: false }));
}

describe('model-settings params face (09-12 子3 W4 / W9)', () => {
  beforeEach(() => {
    useAppStore.setState({ outputEntries: [], appendOutputEntry: vi.fn() } as any);
    useToastStore.setState({ toasts: [] });
    (window as any).closureDesktop = {
      models: {
        listRemoteModels: vi.fn().mockResolvedValue([]),
        listCliModels: vi
          .fn()
          .mockResolvedValue({ ok: true, resolvedExecutable: 'C:/agy/bin/agy.exe', models: [] }),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([baseKey, cliKey])(
    'exposes one author vision declaration for $protocol and saves explicit false',
    async (key) => {
      const setModelConfig = vi
        .fn<(config: ModelConfig) => Promise<void>>()
        .mockResolvedValue(undefined);
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig([key])}
          setModelConfig={setModelConfig}
        />,
      );
      await openProvider(key.name);
      await expandModel(key.models[0].alias);
      const declaration = screen.getByLabelText('settings.modelVisionDeclaration');
      expect(declaration).toHaveValue('');
      expect(screen.getByText('settings.modelVisionDeclarationHint')).toBeInTheDocument();
      await userEvent.selectOptions(declaration, 'true');
      expect(declaration).toHaveValue('true');
      await userEvent.selectOptions(declaration, 'false');
      await userEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(setModelConfig).toHaveBeenCalledOnce());
      expect(setModelConfig.mock.calls[0][0].keys[0].models[0].defaults?.vision).toBe(false);
    },
  );

  it('自定义请求头（连接「高级」内）：既有 header 成行渲染，添加/删除行直接驱动草稿', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('GPT-4o');
    // 已有自定义项：「高级」头部标出「已自定义」。
    expect(screen.getByText('settings.customized')).toBeInTheDocument();
    await userEvent.click(connectionAdvancedToggle());

    expect(screen.getByText('settings.customHeadersSection')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.customHeaderName')).toHaveValue('X-Route-Tag');
    expect(screen.getByLabelText('settings.customHeaderValue')).toHaveValue('closure');

    await userEvent.click(screen.getByRole('button', { name: 'settings.customHeaderAdd' }));
    expect(screen.getAllByLabelText('settings.customHeaderName')).toHaveLength(2); // 新增空行

    await userEvent.click(
      screen.getAllByRole('button', { name: 'settings.customHeaderRemove' })[1]!,
    );
    expect(screen.getAllByLabelText('settings.customHeaderName')).toHaveLength(1);
  });

  it('连接「高级」：默认收起，展开后超时 / 禁用流式 / 跳过证书校验三项 + 开启后的提示', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('GPT-4o');

    const fold = connectionAdvancedToggle();
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('settings.keyTimeoutSeconds')).toBeNull(); // 默认收起
    await userEvent.click(fold);

    expect(screen.getByLabelText('settings.keyTimeoutSeconds')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.keyTimeoutSeconds')).toHaveValue('');
    expect(screen.queryByText('settings.keyStreamingDisabledHint')).toBeNull(); // 未开启无提示
    const streaming = screen.getByLabelText('settings.keyStreamingDisabled');
    expect(streaming).toHaveAttribute('role', 'switch');
    await userEvent.click(streaming);
    expect(screen.getByText('settings.keyStreamingDisabledHint')).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText('settings.keyVerifySsl'));
    expect(screen.getByText('settings.keyVerifySslHint')).toBeInTheDocument();
  });

  it('模型卡展开 → 参数区：常用直出随机性 + 三种单价，「高级」展开后 Top P / 双惩罚 / 窗口 / 上限 / 附加请求体', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('GPT-4o');

    expect(screen.queryByLabelText('settings.modelTemperature')).toBeNull(); // 卡片默认收起
    await expandModel('GPT-4o Omni');
    // 常用区直出（temperature 持久化默认 0.7 的 string 中间态）。
    expect(screen.getByLabelText('settings.modelTemperature')).toHaveValue('0.7');
    expect(screen.getByLabelText('settings.pricingInput')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.pricingOutput')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.pricingCachedInput')).toBeInTheDocument();
    // 高级区默认收起。
    expect(screen.queryByLabelText('settings.modelTopP')).toBeNull();

    // 参数区内的「高级」（与连接组的「高级」同名——以参数区 group 收窄查询域）。
    const panel = screen.getByRole('group', { name: 'settings.modelDefaultsSection' });
    await userEvent.click(within(panel).getByRole('button', { name: 'settings.advancedSettings' }));
    expect(screen.getByLabelText('settings.modelTopP')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.modelFrequencyPenalty')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.modelPresencePenalty')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.modelContextWindow')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.modelMaxOutputTokens')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.modelExtraBody')).toHaveAttribute(
      'placeholder',
      '{ "safe_prompt": true }',
    );
  });

  it('CLI 形态：连接「高级」与采样字段隐藏，参数区仅上下文窗口', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig([cliKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('Antigravity');

    // 传输面（连接「高级」：请求头 / 超时 / 流式 / 证书）不渲染。
    expect(screen.queryByText('settings.customHeadersSection')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.advancedSettings' })).toBeNull();

    await expandModel('Gemini 3.8 Pro');
    expect(screen.getByLabelText('settings.modelContextWindow')).toBeInTheDocument();
    expect(screen.queryByLabelText('settings.modelTemperature')).toBeNull();
    expect(screen.queryByLabelText('settings.modelTopP')).toBeNull();
    expect(screen.queryByLabelText('settings.modelMaxOutputTokens')).toBeNull();
    expect(screen.queryByPlaceholderText('{ "safe_prompt": true }')).toBeNull();
  });

  it('保存前校验：坏 JSON 附加请求体 → 操作条上方提示且不触达 setModelConfig', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('GPT-4o');
    await expandModel('GPT-4o Omni');
    const panel = screen.getByRole('group', { name: 'settings.modelDefaultsSection' });
    await userEvent.click(within(panel).getByRole('button', { name: 'settings.advancedSettings' }));

    fireEvent.change(within(panel).getByLabelText('settings.modelExtraBody'), {
      target: { value: '{"broken":' },
    });

    await userEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    const message = await screen.findByText('settings.extraBodyInvalid');
    expect(message.closest('[role="alert"]')).not.toBeNull();
    expect(setModelConfig).not.toHaveBeenCalled();
  });

  it('schema 拒收 → 操作条上方错误提示 + 输出日志（不再另发 toast）', async () => {
    const setModelConfig = vi.fn().mockRejectedValue(new Error('Schema validation failed'));
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('GPT-4o');

    const nameInput = screen.getByLabelText('settings.profileName');
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, 'Renamed');

    await userEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    const message = await screen.findByText('settings.modelSaveRejected');
    // 提示就在固定操作条里（「保存」按钮正上方，始终可见）。
    expect(message.closest('.provider-action-dock')).not.toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    // 诊断 detail 落输出日志。
    await waitFor(() =>
      expect((useAppStore.getState() as any).appendOutputEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'model',
          level: 'error',
          detail: 'Schema validation failed',
        }),
      ),
    );
    // 关闭提示。
    await userEvent.click(screen.getByRole('button', { name: 'settings.dismiss' }));
    expect(screen.queryByText('settings.modelSaveRejected')).toBeNull();
  });
});

// ── R10（dogfood F14）：越界值保存被拦下必须「看得见」。W9 起提示在底部固定操作条正上方
// （始终在视口内），合法值路径零变化（回归锚）。──
describe('R10 保存被拒可见反馈', () => {
  const tReal = (key: string, vars?: Record<string, string | number>): string =>
    translate('zh-CN', key, vars);

  beforeEach(() => {
    useAppStore.setState({ outputEntries: [], appendOutputEntry: vi.fn() } as any);
    useToastStore.setState({ toasts: [] });
    (window as any).closureDesktop = {
      models: {
        listRemoteModels: vi.fn().mockResolvedValue([]),
        listCliModels: vi
          .fn()
          .mockResolvedValue({ ok: true, resolvedExecutable: 'C:/agy/bin/agy.exe', models: [] }),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('越界随机性（99）→ 可见提示（含模型 / 字段标签 / 合法范围）且不落盘', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tReal}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('GPT-4o');
    await expandModel('GPT-4o Omni');

    fireEvent.change(screen.getByLabelText(tReal('settings.modelTemperature')), {
      target: { value: '99' },
    });
    await userEvent.click(screen.getByRole('button', { name: tReal('settings.applyChanges') }));

    const alert = await waitFor(() => {
      const found = document.querySelector('.provider-save-error') as HTMLElement | null;
      expect(found).not.toBeNull();
      return found!;
    });
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toContain('gpt-4o');
    // 字段用界面标签「随机性（temperature）」，不是裸字段名。
    expect(alert.textContent).toContain(tReal('settings.modelTemperature'));
    expect(alert.textContent).toContain('0 到 2');
    // 被拒 = 不落盘。
    expect(setModelConfig).not.toHaveBeenCalled();
  });

  it('合法随机性（1.2）→ 照常保存且零错误反馈（回归锚）', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tReal}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('GPT-4o');
    await expandModel('GPT-4o Omni');

    fireEvent.change(screen.getByLabelText(tReal('settings.modelTemperature')), {
      target: { value: '1.2' },
    });
    await userEvent.click(screen.getByRole('button', { name: tReal('settings.applyChanges') }));

    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    const saved = setModelConfig.mock.calls[0]![0] as ModelConfig;
    expect(saved.keys[0]!.models[0]!.defaults?.temperature).toBe(1.2);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(document.querySelector('.provider-save-error')).toBeNull();
  });
});

describe('global request timeout policy & per-provider override UI', () => {
  const tReal = (key: string, vars?: Record<string, string | number>): string =>
    translate('zh-CN', key, vars);

  beforeEach(() => {
    useAppStore.setState({ outputEntries: [], appendOutputEntry: vi.fn() } as any);
    useToastStore.setState({ toasts: [] });
    (window as any).closureDesktop = {
      models: {
        listRemoteModels: vi.fn().mockResolvedValue([]),
        listCliModels: vi
          .fn()
          .mockResolvedValue({ ok: true, resolvedExecutable: 'C:/agy/bin/agy.exe', models: [] }),
        getChatGPTSnapshot: vi.fn().mockResolvedValue({
          ok: true,
          snapshot: {
            planNoticeRequired: false,
            connections: [],
            catalog: { status: 'idle', models: [] },
          },
        }),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('switches global requestTimeoutPolicy immediately and warns only on unlimited', async () => {
    const setModelConfig = vi.fn<(config: ModelConfig) => Promise<void>>().mockResolvedValue();
    const { rerender } = render(
      <ModelSettingsPage
        t={tReal}
        modelConfig={buildConfig([baseKey])}
        setModelConfig={setModelConfig}
      />,
    );

    const select = screen.getByLabelText(tReal('settings.requestTimeoutPolicyTitle'));
    expect(select).toHaveValue('standard');
    expect(screen.queryByText(tReal('settings.requestTimeoutPolicyUnlimitedHint'))).toBeNull();

    await userEvent.selectOptions(select, 'extended');
    await waitFor(() =>
      expect(setModelConfig).toHaveBeenCalledWith(
        expect.objectContaining({ requestTimeoutPolicy: 'extended' }),
      ),
    );

    rerender(
      <ModelSettingsPage
        t={tReal}
        modelConfig={{ ...buildConfig([baseKey]), requestTimeoutPolicy: 'unlimited' }}
        setModelConfig={setModelConfig}
      />,
    );
    expect(
      screen.getByText(tReal('settings.requestTimeoutPolicyUnlimitedHint')),
    ).toBeInTheDocument();
  });

  it('rolls back optimistic store state and surfaces an error banner when saving policy fails', async () => {
    const initial = buildConfig([baseKey]);
    useAppStore.setState({ modelConfig: initial } as any);
    const setModelConfig = vi.fn<(config: ModelConfig) => Promise<void>>(async (next) => {
      useAppStore.setState({ modelConfig: next } as any);
      throw new Error('disk write failed');
    });
    render(<ModelSettingsPage t={tReal} modelConfig={initial} setModelConfig={setModelConfig} />);
    await userEvent.selectOptions(
      screen.getByLabelText(tReal('settings.requestTimeoutPolicyTitle')),
      'unlimited',
    );
    await waitFor(() =>
      expect(screen.getByText(tReal('settings.modelSaveRejected'))).toBeInTheDocument(),
    );
    expect(useAppStore.getState().modelConfig).toEqual(initial);
    expect((useAppStore.getState() as any).appendOutputEntry).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'model', level: 'error', detail: 'disk write failed' }),
    );
  });

  it('updates placeholder for standard/extended and disables input while preserving value on unlimited', async () => {
    const keyWithTimeout: ApiKeyEntry = { ...baseKey, timeoutSeconds: 240 };
    const { rerender } = render(
      <ModelSettingsPage
        t={tReal}
        modelConfig={{ keys: [keyWithTimeout], requestTimeoutPolicy: 'standard' }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('GPT-4o');
    const group = screen.getByRole('region', { name: tReal('settings.connectionSection') });
    await userEvent.click(
      within(group).getByRole('button', { name: tReal('settings.advancedSettings') }),
    );
    const input = screen.getByLabelText(tReal('settings.keyTimeoutSeconds'));
    expect(input).toHaveAttribute('placeholder', '180');
    expect(input).not.toBeDisabled();
    expect(input).toHaveValue('240');

    rerender(
      <ModelSettingsPage
        t={tReal}
        modelConfig={{ keys: [keyWithTimeout], requestTimeoutPolicy: 'extended' }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByLabelText(tReal('settings.keyTimeoutSeconds'))).toHaveAttribute(
      'placeholder',
      '300',
    );
    expect(
      screen.getByText(tReal('settings.keyTimeoutSecondsDesc', { seconds: 300 })),
    ).toBeInTheDocument();

    rerender(
      <ModelSettingsPage
        t={tReal}
        modelConfig={{ keys: [keyWithTimeout], requestTimeoutPolicy: 'unlimited' }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const disabledInput = screen.getByLabelText(tReal('settings.keyTimeoutSeconds'));
    expect(disabledInput).toBeDisabled();
    expect(disabledInput).toHaveValue('240');
    expect(screen.getByText(tReal('settings.keyTimeoutSecondsOverriddenHint'))).toBeInTheDocument();
  });

  it('exposes the per-provider timeout input on Google and ChatGPT connection views', async () => {
    const googleKey: ApiKeyEntry = {
      id: 'google_1',
      name: 'Gemini Dev',
      protocol: 'google-generative-ai',
      google: { channel: 'gemini-developer', identity: 'dev' },
      models: [
        { id: 'gemini-2.5-pro', alias: 'Gemini 2.5 Pro', capability: 'text', enabled: true },
      ],
    };
    const chatgptKey: ApiKeyEntry = {
      id: 'chatgpt_1',
      name: 'ChatGPT Plan',
      protocol: 'openai-chatgpt',
      models: [{ id: 'gpt-5', alias: 'GPT-5', capability: 'text', enabled: true }],
    };

    const view = render(
      <ModelSettingsPage
        t={tReal}
        modelConfig={{ keys: [googleKey, chatgptKey], requestTimeoutPolicy: 'extended' }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('Gemini Dev');
    expect(screen.getByLabelText(tReal('settings.keyTimeoutSeconds'))).toHaveAttribute(
      'placeholder',
      '300',
    );
    view.unmount();

    render(
      <ModelSettingsPage
        t={tReal}
        modelConfig={{ keys: [googleKey, chatgptKey], requestTimeoutPolicy: 'standard' }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('ChatGPT Plan');
    expect(screen.getByLabelText(tReal('settings.keyTimeoutSeconds'))).toHaveAttribute(
      'placeholder',
      '180',
    );
  });
});
