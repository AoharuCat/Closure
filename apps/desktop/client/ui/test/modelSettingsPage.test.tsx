import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import {
  antigravityAcpDiagnosticMessage,
  deriveAntigravityChannelState,
} from '../src/features/model-settings/antigravityAcpError';
import {
  PRIMARY_TASK_SLOTS,
  buildTaskModelOptions,
} from '../src/features/model-settings/rolesModel';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import {
  __resetAgyBridgeStoreForTest,
  useAgyBridgeStore,
} from '../src/shared/store/agyBridgeStore';
import {
  SettingsLeaveGuardContext,
  type SettingsLeaveGuard,
} from '../src/shared/components/settings/settingsLeaveGuard';
import {
  __resetAntigravityAutoProvisionForTest,
  clearAntigravityAutoProvisionDismissed,
  markAntigravityAutoProvisionDismissed,
} from '../src/features/model-settings/useAntigravityAutoProvision';
import { translate } from '../src/shared/i18n/useI18n';
import type { AgyBridgeStatusView } from '@closure/shared-contracts';

const baseKey: ApiKeyEntry = {
  id: 'key_001',
  name: 'GPT-4o',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.openai.com',
  apiKey: '',
  models: [
    {
      id: 'gpt-4o',
      alias: 'GPT-4o Omni',
      capability: 'text',
      enabled: true,
    },
  ],
};

function buildConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { keys: overrides.keys ?? [baseKey], ...overrides };
}

const tFake = (key: string) => key;
const tVars = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}|${JSON.stringify(vars)}` : key;
const tReal = (key: string, vars?: Record<string, string | number>): string =>
  translate('zh-CN', key, vars);

/** 列表视图里的供应商卡片（整卡是 button，以供应商名开头命名）。 */
function providerCard(name: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(`^${name}`) });
}

async function openProvider(name: string) {
  await userEvent.click(providerCard(name));
}

// W9（design §14.2）：「模型」页 = 供应商列表 → 详情子页（面包屑返回）+ 底部固定操作条。
// 「哪个环节用哪个模型」在「模型分工」页（test/agentSettingsPage.test.tsx）。

describe('ModelSettingsPage', () => {
  beforeEach(() => {
    useAppStore.setState({ outputEntries: [], appendOutputEntry: vi.fn() } as any);
    useConfirmStore.getState().resolveConfirm(false);
    (window as any).closureDesktop = {
      models: {
        listRemoteModels: vi.fn().mockResolvedValue([
          { id: 'gpt-4o', capability: 'text', alias: 'GPT-4o Omni' },
          { id: 'gpt-image-1', capability: 'image', alias: 'GPT Image 1' },
        ]),
        listCliModels: vi.fn().mockResolvedValue({
          ok: true,
          resolvedExecutable: 'C:/agy/bin/agy.exe',
          models: [],
        }),
        discoverCliProvider: vi.fn(async (input) => {
          const result = await window.closureDesktop.models.listCliModels({
            cliExecutable: input.executable ?? '',
          });
          return {
            protocol: input.protocol,
            status: result.ok
              ? 'ready'
              : result.error === 'not-logged-in'
                ? 'not-authenticated'
                : result.error === 'executable-not-found'
                  ? 'not-installed'
                  : 'unavailable',
            checkedAt: 1,
            ...(result.ok ? { executable: result.resolvedExecutable } : { detail: result.detail }),
            models: result.ok
              ? result.models.map((model) => ({
                  id: model.id,
                  name: model.alias,
                  availability: 'available',
                }))
              : [],
          };
        }),
        getCliBridgeConsent: vi.fn(async (protocol) => ({
          protocol,
          state: 'missing-consent',
          conflicts: [],
        })),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearAntigravityAutoProvisionDismissed();
    __resetAntigravityAutoProvisionForTest();
    useConfirmStore.getState().resolveConfirm(false);
  });

  it('renders empty state when no keys exist', () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );
    expect(screen.getByText('settings.emptyTitle')).toBeTruthy();
    expect(screen.getByText('settings.emptyHint')).toBeTruthy();
    // Oil UI：空态只保留一处添加入口，已有列表仍使用页首入口。
    expect(screen.getByRole('button', { name: 'settings.emptyAction' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.addProvider' })).toBeNull();
  });

  it('opens the provider detail from the empty state add action', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));

    expect(screen.getByLabelText('settings.profileName')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.modelProtocol')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.baseUrl')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('sk-...')).toBeInTheDocument();
    // 新建：面包屑显示「新供应商」，无「删除供应商」页级动作。
    expect(screen.getByText('settings.newProvider')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.deleteProvider' })).toBeNull();
  });

  it('list cards show protocol, enabled-model count and key status', () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tVars} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    const card = providerCard('GPT-4o');
    expect(card.textContent).toContain('settings.protocolOpenAICompatible');
    expect(card.textContent).toContain('settings.providerEnabledCount|{"count":1}');
    expect(card.textContent).toContain('settings.providerKeyConfigured');
  });

  it('list → detail → breadcrumb back (no changes, no confirm)', async () => {
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('GPT-4o');

    expect(screen.getByLabelText('settings.profileName')).toHaveValue('GPT-4o');
    expect(screen.getByRole('navigation', { name: 'settings.breadcrumb' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'settings.modelConfig' }));

    expect(useConfirmStore.getState().confirmOpen).toBe(false);
    expect(screen.queryByLabelText('settings.profileName')).toBeNull();
    expect(providerCard('GPT-4o')).toBeInTheDocument();
  });

  it('selecting a key and saving a name change persists via setModelConfig', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await openProvider('GPT-4o');

    const saveButton = screen.getByRole('button', { name: 'settings.applyChanges' });
    expect(saveButton.hasAttribute('disabled')).toBe(true); // 不脏时禁用

    const nameInput = screen.getByLabelText('settings.profileName');
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, 'Renamed');

    expect(saveButton.hasAttribute('disabled')).toBe(false);
    await userEvent.click(saveButton);

    await waitFor(() => expect(setModelConfig).toHaveBeenCalled());
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.keys[0].name).toBe('Renamed');
    // HTTP 键留空密钥 = 沿用已存（'' 哨兵原样上送）。
    expect(arg.keys[0].apiKey).toBe('');
  });

  it('opens delete confirm dialog and persists deletion on confirm, then returns to the list', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await openProvider('GPT-4o');

    await userEvent.click(screen.getByRole('button', { name: 'settings.deleteProvider' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('settings.deleteConfirmTitle')).toBeTruthy();
    expect(within(dialog).getByText('settings.deleteConfirmDesc')).toBeTruthy();

    await userEvent.click(
      within(dialog).getByRole('button', { name: 'settings.deleteConfirmAction' }),
    );

    await waitFor(() => expect(setModelConfig).toHaveBeenCalled());
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.keys).toHaveLength(0);
    await waitFor(() => expect(screen.queryByLabelText('settings.profileName')).toBeNull());
  });

  it('delete keeps other designations (they become stale, not cleared)', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    const config = buildConfig({ embeddingModel: { keyId: 'key_001', modelId: 'gpt-4o' } });
    render(<ModelSettingsPage t={tFake} modelConfig={config} setModelConfig={setModelConfig} />);
    await openProvider('GPT-4o');
    await userEvent.click(screen.getByRole('button', { name: 'settings.deleteProvider' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'settings.deleteConfirmAction',
      }),
    );
    await waitFor(() => expect(setModelConfig).toHaveBeenCalled());
    expect((setModelConfig.mock.calls[0][0] as ModelConfig).embeddingModel).toEqual({
      keyId: 'key_001',
      modelId: 'gpt-4o',
    });
  });

  it('refreshing models merges discovered entries into the draft', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await openProvider('GPT-4o');

    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    await waitFor(() => {
      expect((window as any).closureDesktop.models.listRemoteModels).toHaveBeenCalled();
      // The newly discovered image model is added to the editor's model list.
      expect(screen.getByText('gpt-image-1')).toBeInTheDocument();
    });
  });

  it('refreshing a new anthropic-compatible key forwards the selected protocol', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'anthropic-compatible',
    );
    await userEvent.type(screen.getByLabelText('settings.baseUrl'), 'https://api.anthropic.com');
    await userEvent.type(screen.getByLabelText('settings.apiKey'), 'sk-ant-test');

    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    await waitFor(() => {
      expect((window as any).closureDesktop.models.listRemoteModels).toHaveBeenCalledWith({
        protocol: 'anthropic-compatible',
        apiKey: 'sk-ant-test',
        baseUrl: 'https://api.anthropic.com',
      });
    });
  });

  it('refresh failure surfaces an error message bar with the error message', async () => {
    (window as any).closureDesktop.models.listRemoteModels = vi
      .fn()
      .mockRejectedValue(new Error('Network down'));
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await openProvider('GPT-4o');

    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    await waitFor(() => {
      const banner = screen.getByRole('alert');
      expect(banner.textContent).toContain('Network down');
    });
  });

  it('cancelling delete dialog leaves config unchanged', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await openProvider('GPT-4o');
    await userEvent.click(screen.getByRole('button', { name: 'settings.deleteProvider' }));

    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'projects.cancel' }));

    expect(setModelConfig).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  // dogfood #43：本页不渲染任务模型/向量/重排选择器（在「模型分工」页）。
  it('dogfood #43：模型分工三段已迁走——本页不再渲染任务模型/向量/重排选择器', () => {
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByLabelText('settings.embeddingModel')).toBeNull();
    expect(screen.queryByLabelText('settings.rerankModel')).toBeNull();
    expect(screen.queryByLabelText('settings.taskSlotDialogue')).toBeNull();
    expect(screen.queryByText('settings.taskModels')).toBeNull();
  });

  // dogfood #41：重新拉取刷新既有条目的派生字段（alias/capability），保留 enabled。
  it('refreshing models heals stale derived fields of existing entries (alias/capability), keeps enabled', async () => {
    (window as any).closureDesktop.models.listRemoteModels = vi.fn().mockResolvedValue([
      { id: 'gpt-4o', capability: 'embedding', alias: 'GPT-4o Omni v2' },
      { id: 'gpt-image-1', capability: 'image', alias: 'GPT Image 1' },
    ]);
    const staleConfig = buildConfig({
      keys: [
        {
          ...baseKey,
          // 旧 registry 时代的脏数据形态：截断 alias + 错标 capability（盘上实录）。
          models: [{ id: 'gpt-4o', alias: 'Embedding gpt-4', capability: 'text', enabled: true }],
        },
      ],
    });
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={staleConfig} setModelConfig={setModelConfig} />,
    );

    await openProvider('GPT-4o');
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    // 既有条目的 alias 换新（截断形态消失），能力徽标修正为「向量」。
    await waitFor(() => expect(screen.getByText('GPT-4o Omni v2')).toBeInTheDocument());
    const entryList = document.querySelector('.model-entry-list') as HTMLElement;
    expect(entryList).toBeTruthy();
    expect(within(entryList).queryByText('Embedding gpt-4')).toBeNull();
    expect(within(entryList).getByText('settings.capabilityEmbedding')).toBeInTheDocument();
    // enabled 保留：gpt-4o 行的启用开关不被重置（新发现的 gpt-image-1 默认关闭）。
    const row = screen
      .getByText('GPT-4o Omni v2')
      .closest('.model-entry-row') as HTMLElement | null;
    expect(row).toBeTruthy();
    expect((row!.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
    const newRow = screen
      .getByText('GPT Image 1')
      .closest('.model-entry-row') as HTMLElement | null;
    expect((newRow!.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(
      false,
    );
    // 启用开关沿用「启用 {id}」可访问名。
    expect(
      within(newRow!).getByRole('switch', { name: 'settings.enableModel' }),
    ).toBeInTheDocument();
  });

  // ── W9：能力徽标中文化 ──
  it('capability badges are localized (文本 / 图像 / 向量 / 重排)', async () => {
    const key: ApiKeyEntry = {
      ...baseKey,
      models: [
        { id: 'chat', alias: 'Chat', capability: 'text', enabled: true },
        { id: 'img', alias: 'Img', capability: 'image', enabled: true },
        { id: 'emb', alias: 'Emb', capability: 'embedding', enabled: true },
        { id: 'rr', alias: 'Rr', capability: 'rerank', enabled: false },
      ],
    };
    render(
      <ModelSettingsPage
        t={tReal}
        modelConfig={{ keys: [key] }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('GPT-4o');
    const list = document.querySelector('.model-entry-list') as HTMLElement;
    for (const label of ['文本', '图像', '向量', '重排']) {
      expect(within(list).getByText(label)).toBeInTheDocument();
    }
    expect(list.textContent).not.toMatch(/\b(embedding|rerank)\b/);
  });

  // ── W9：API 密钥「已配置」徽标 ──
  it('saved HTTP provider shows the 「已配置」 key badge and keep-placeholder; typing a new key hides it', async () => {
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('GPT-4o');

    expect(screen.getByText('settings.apiKeyConfigured')).toBeInTheDocument();
    const keyInput = screen.getByLabelText('settings.apiKey');
    expect(keyInput).toHaveAttribute('placeholder', 'settings.apiKeyKeepPlaceholder');
    expect(keyInput).toHaveAttribute('type', 'password');

    await userEvent.click(screen.getByRole('button', { name: 'settings.showKey' }));
    expect(screen.getByLabelText('settings.apiKey')).toHaveAttribute('type', 'text');

    await userEvent.type(screen.getByLabelText('settings.apiKey'), 'sk-new');
    expect(screen.queryByText('settings.apiKeyConfigured')).toBeNull();
  });

  it('new provider has no 「已配置」 badge', async () => {
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={{ keys: [] }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    expect(screen.queryByText('settings.apiKeyConfigured')).toBeNull();
  });

  // ── W9：底部固定操作条（脏态提示 / 放弃 / 保存 / 已保存）──
  it('sticky action bar: dirty hint, discard reverts, save shows 「已保存」', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await openProvider('GPT-4o');

    const bar = document.querySelector('.provider-action-bar') as HTMLElement;
    const discard = within(bar).getByRole('button', { name: 'settings.discardChanges' });
    expect(discard.hasAttribute('disabled')).toBe(true);
    expect(within(bar).queryByText('settings.unsavedHint')).toBeNull();

    const nameInput = screen.getByLabelText('settings.profileName');
    await userEvent.type(nameInput, ' X');
    expect(within(bar).getByText('settings.unsavedHint')).toBeInTheDocument();

    await userEvent.click(discard);
    expect(screen.getByLabelText('settings.profileName')).toHaveValue('GPT-4o');
    expect(within(bar).queryByText('settings.unsavedHint')).toBeNull();

    await userEvent.type(screen.getByLabelText('settings.profileName'), ' Y');
    await userEvent.click(within(bar).getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
  });

  it('after a successful save of a new provider the bar reports 「已保存」', async () => {
    (window as any).closureDesktop.models.listCliModels = vi.fn().mockResolvedValue({
      ok: true,
      resolvedExecutable: 'C:/agy/bin/agy.exe',
      models: [{ id: 'gemini-3.8-pro-high', capability: 'text', alias: 'Gemini 3.8 Pro (High)' }],
    });
    let config: ModelConfig = { keys: [] };
    const setModelConfig = vi.fn(async (next: ModelConfig) => {
      config = next;
    });
    const { rerender } = render(
      <ModelSettingsPage t={tFake} modelConfig={config} setModelConfig={setModelConfig} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'antigravity-cli',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));
    await waitFor(() => expect(screen.getByText('gemini-3.8-pro-high')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    rerender(<ModelSettingsPage t={tFake} modelConfig={config} setModelConfig={setModelConfig} />);
    const bar = document.querySelector('.provider-action-bar') as HTMLElement;
    await waitFor(() => expect(within(bar).getByText('settings.saved')).toBeInTheDocument());
    expect(within(bar).queryByText('settings.unsavedHint')).toBeNull();
    // 保存后成为已存供应商：页级「删除供应商」出现。
    expect(screen.getByRole('button', { name: 'settings.deleteProvider' })).toBeInTheDocument();
  });

  // ── W9：脏态离开保护 ──
  describe('dirty leave protection', () => {
    it('breadcrumb back while dirty asks to discard; cancel keeps the draft, confirm returns to the list', async () => {
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig()}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      await openProvider('GPT-4o');
      await userEvent.type(screen.getByLabelText('settings.profileName'), '!');

      await userEvent.click(screen.getByRole('button', { name: 'settings.modelConfig' }));
      expect(useConfirmStore.getState().confirmOpen).toBe(true);
      expect(useConfirmStore.getState().confirmOptions?.title).toBe('settings.discardConfirmTitle');
      await act(async () => {
        useConfirmStore.getState().resolveConfirm(false);
      });
      expect(screen.getByLabelText('settings.profileName')).toHaveValue('GPT-4o!');

      await userEvent.click(screen.getByRole('button', { name: 'settings.modelConfig' }));
      await act(async () => {
        useConfirmStore.getState().resolveConfirm(true);
      });
      await waitFor(() => expect(screen.queryByLabelText('settings.profileName')).toBeNull());
      expect(providerCard('GPT-4o')).toBeInTheDocument();
    });

    it('registers a settings leave guard only while the detail is dirty', async () => {
      const holder: { guard: SettingsLeaveGuard | null } = { guard: null };
      const register = vi.fn((next: SettingsLeaveGuard | null) => {
        holder.guard = next;
      });
      render(
        <SettingsLeaveGuardContext.Provider value={register}>
          <ModelSettingsPage
            t={tFake}
            modelConfig={buildConfig()}
            setModelConfig={vi.fn().mockResolvedValue(undefined)}
          />
        </SettingsLeaveGuardContext.Provider>,
      );
      expect(holder.guard).toBeNull();
      await openProvider('GPT-4o');
      expect(holder.guard).toBeNull(); // 打开但未改动：可直接离开

      await userEvent.type(screen.getByLabelText('settings.profileName'), '!');
      expect(holder.guard).toBeTypeOf('function');

      let answer: boolean | undefined;
      const pending = Promise.resolve(holder.guard!()).then((ok) => {
        answer = ok;
      });
      expect(useConfirmStore.getState().confirmOpen).toBe(true);
      await act(async () => {
        useConfirmStore.getState().resolveConfirm(false);
        await pending;
      });
      expect(answer).toBe(false);

      const pending2 = Promise.resolve(holder.guard!()).then((ok) => {
        answer = ok;
      });
      await act(async () => {
        useConfirmStore.getState().resolveConfirm(true);
        await pending2;
      });
      expect(answer).toBe(true);

      // 放弃更改后不再登记守卫。
      await userEvent.click(screen.getByRole('button', { name: 'settings.discardChanges' }));
      expect(holder.guard).toBeNull();
    });
  });

  // ── W9：模型多时出现筛选框 ──
  it('shows a model filter when a provider has more than 10 models', async () => {
    const many: ApiKeyEntry = {
      ...baseKey,
      models: Array.from({ length: 12 }, (_, i) => ({
        id: `model-${i}`,
        alias: `Model ${i}`,
        capability: 'text' as const,
        enabled: i < 2,
      })),
    };
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={{ keys: [many] }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('GPT-4o');
    expect(document.querySelectorAll('.model-entry-row')).toHaveLength(12);
    await userEvent.type(screen.getByLabelText('settings.modelFilter'), 'model 1');
    // 「Model 1」「Model 10」「Model 11」
    expect(document.querySelectorAll('.model-entry-row')).toHaveLength(3);
    await userEvent.clear(screen.getByLabelText('settings.modelFilter'));
    await userEvent.type(screen.getByLabelText('settings.modelFilter'), 'zzz');
    expect(screen.getByText('settings.modelFilterEmpty')).toBeInTheDocument();
  });

  it('few models: no filter box', async () => {
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await openProvider('GPT-4o');
    expect(screen.queryByLabelText('settings.modelFilter')).toBeNull();
  });

  // ── W9：校验文案的字段名换成界面标签 ──
  it('validation messages name the field by its UI label, not the raw field name', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tReal} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await openProvider('GPT-4o');
    await userEvent.click(screen.getByRole('button', { name: tReal('settings.advancedSettings') }));
    fireEvent.change(screen.getByLabelText(tReal('settings.keyTimeoutSeconds')), {
      target: { value: 'abc' },
    });
    await userEvent.click(screen.getByRole('button', { name: tReal('settings.applyChanges') }));

    const message = await screen.findByText(/不是有效数字/);
    expect(message.textContent).toContain(tReal('settings.keyTimeoutSeconds'));
    expect(message.textContent).not.toContain('timeoutSeconds');
    expect(setModelConfig).not.toHaveBeenCalled();
  });

  // ── 09-12 agy provider W4：CLI 形态（Antigravity CLI）设置面 ──

  it('switching to the CLI protocol swaps the form: path field in, baseUrl/apiKey out, risk note visible', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'antigravity-cli',
    );

    expect(screen.getByLabelText('settings.cliExecutable')).toBeInTheDocument();
    expect(screen.queryByLabelText('settings.baseUrl')).toBeNull();
    expect(screen.queryByLabelText('settings.apiKey')).toBeNull();
    // ToS 灰区风险备注行（用户拍板；文案单源 settings.cliTosRiskNote）。
    expect(screen.getByText('settings.cliTosRiskNote')).toBeInTheDocument();
  });

  it('fetching CLI models shows the detected executable separately and saves automatic installation selection', async () => {
    (window as any).closureDesktop.models.listCliModels = vi.fn().mockResolvedValue({
      ok: true,
      resolvedExecutable: 'C:/Users/u/AppData/Local/agy/bin/agy.exe',
      models: [
        { id: 'gemini-3.8-pro-high', capability: 'text', alias: 'Gemini 3.8 Pro (High)' },
        { id: 'claude-sonnet-4-6', capability: 'text', alias: 'Claude Sonnet 4.6' },
      ],
    });
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tVars} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'antigravity-cli',
    );
    // 留空路径 = 自动探测；检测到的安装只是只读状态，不成为用户填写的覆盖路径。
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenCalledWith({
      protocol: 'antigravity-cli',
      forceRefresh: true,
    });
    await waitFor(() => {
      expect(screen.getByText('gemini-3.8-pro-high')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('');
    expect(
      screen.getByText(
        'settings.cliDetectedExecutable|{"path":"C:/Users/u/AppData/Local/agy/bin/agy.exe"}',
      ),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(setModelConfig).toHaveBeenCalled());
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    const key = arg.keys[0]!;
    expect(key.protocol).toBe('antigravity-cli');
    expect(key).not.toHaveProperty('cliExecutable');
    // 形态互斥载荷：CLI 键不带 baseUrl；apiKey 走 save-face '' 哨兵。
    expect(key.baseUrl).toBeUndefined();
    expect(key.apiKey).toBe('');
    expect(key.models.map((m) => m.id)).toEqual(['gemini-3.8-pro-high', 'claude-sonnet-4-6']);
  });

  it('editing an existing CLI key loads the form in CLI mode with its executable', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    const cliKey: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity',
      protocol: 'antigravity-cli',
      cliExecutable: 'C:/agy/bin/agy.exe',
      models: [
        {
          id: 'gemini-3.8-pro-high',
          alias: 'Gemini 3.8 Pro (High)',
          capability: 'text',
          enabled: true,
        },
      ],
    };
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={{ keys: [cliKey] }}
        setModelConfig={setModelConfig}
      />,
    );

    await openProvider('Antigravity');
    expect((screen.getByLabelText('settings.cliExecutable') as HTMLInputElement).value).toBe(
      'C:/agy/bin/agy.exe',
    );
    expect(screen.queryByLabelText('settings.baseUrl')).toBeNull();
    expect(screen.getByText('settings.cliTosRiskNote')).toBeInTheDocument();
    // CLI 没有密钥：不出「已配置」徽标。
    expect(screen.queryByText('settings.apiKeyConfigured')).toBeNull();
  });

  it('not-logged-in discovery shows the inline login hint without an error alert', async () => {
    (window as any).closureDesktop.models.listCliModels = vi
      .fn()
      .mockResolvedValue({ ok: false, error: 'not-logged-in' });
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'antigravity-cli',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    await waitFor(() => {
      expect(screen.getByText('settings.cliLoginProviderHint')).toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('executable-not-found discovery surfaces a readable error alert', async () => {
    (window as any).closureDesktop.models.listCliModels = vi.fn().mockResolvedValue({
      ok: false,
      error: 'executable-not-found',
      detail: 'tried: D:/x/agy.exe',
    });
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'antigravity-cli',
    );
    await userEvent.type(screen.getByLabelText('settings.cliExecutable'), 'D:/x/agy.exe');
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    await waitFor(() => {
      const banner = screen.getByRole('alert');
      expect(banner.textContent).toContain('settings.cliExecutableNotFound');
    });
    expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('D:/x/agy.exe');
    expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenLastCalledWith({
      protocol: 'antigravity-cli',
      executable: 'D:/x/agy.exe',
      forceRefresh: true,
    });
  });

  it('clearing a stored CLI executable saves automatic selection without pinning the detected path', async () => {
    (window as any).closureDesktop.models.listCliModels = vi.fn().mockResolvedValue({
      ok: true,
      resolvedExecutable: 'C:/agy/bin/agy.exe',
      models: [{ id: 'gemini-3.8-pro-high', capability: 'text', alias: 'Gemini 3.8 Pro (High)' }],
    });
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    const cliKey: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity',
      protocol: 'antigravity-cli',
      cliExecutable: 'D:/selected/agy.exe',
      models: [
        {
          id: 'gemini-3.8-pro-high',
          capability: 'text',
          alias: 'Gemini 3.8 Pro (High)',
          enabled: true,
        },
      ],
    };
    render(
      <ModelSettingsPage
        t={tVars}
        modelConfig={{ keys: [cliKey] }}
        setModelConfig={setModelConfig}
      />,
    );

    await openProvider('Antigravity');
    await screen.findByText('settings.cliDetectedExecutable|{"path":"C:/agy/bin/agy.exe"}');
    expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('D:/selected/agy.exe');
    expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenLastCalledWith({
      protocol: 'antigravity-cli',
      executable: 'D:/selected/agy.exe',
    });

    // 清除已存的显式覆盖代表回到自动选择；即使检测结果有实际路径，保存仍不固定它。
    await userEvent.clear(screen.getByLabelText('settings.cliExecutable'));
    await waitFor(() =>
      expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenLastCalledWith({
        protocol: 'antigravity-cli',
      }),
    );
    await screen.findByText('settings.cliDetectedExecutable|{"path":"C:/agy/bin/agy.exe"}');
    expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));

    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    const key = (setModelConfig.mock.calls[0][0] as ModelConfig).keys[0]!;
    expect(key).not.toHaveProperty('cliExecutable');
    expect(key.models).toEqual(cliKey.models);
    expect(screen.queryByText('settings.cliExecutableMissing')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // ── CR-10（09-12 agy provider CR 批）：发现回填不覆盖用户并发输入 ──
  it('CLI discovery in flight: concurrent model-list edits survive the backfill merge (CR-10)', async () => {
    let resolveDiscovery!: (value: unknown) => void;
    (window as any).closureDesktop.models.listCliModels = vi.fn(
      () =>
        new Promise((res) => {
          resolveDiscovery = res;
        }),
    );
    const cliKey: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity',
      protocol: 'antigravity-cli',
      cliExecutable: 'C:/agy/bin/agy.exe',
      models: [
        {
          id: 'gemini-3.8-pro-high',
          alias: 'Gemini 3.8 Pro (High)',
          capability: 'text',
          enabled: true,
        },
      ],
    };
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={{ keys: [cliKey] }}
        setModelConfig={setModelConfig}
      />,
    );
    await openProvider('Antigravity');

    // 发现请求发出后保持挂起——期间用户关掉既有模型（并发输入）。
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));
    const toggle = document.querySelector(
      '.model-entry-row input[type="checkbox"]',
    ) as HTMLInputElement;
    await userEvent.click(toggle);
    expect(toggle.checked).toBe(false);

    // 发现结算：同一模型被「重新发现」——合并基线必须是 updater 的 prev（用户的关闭存活）。
    await act(async () => {
      resolveDiscovery({
        ok: true,
        resolvedExecutable: 'C:/agy/bin/agy.exe',
        models: [{ id: 'gemini-3.8-pro-high', capability: 'text', alias: 'Gemini 3.8 Pro (High)' }],
      });
    });
    await waitFor(() => {
      const row = screen
        .getByText('gemini-3.8-pro-high')
        .closest('.model-entry-row') as HTMLElement;
      expect((row.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false);
    });
    expect((screen.getByLabelText('settings.cliExecutable') as HTMLInputElement).value).toBe(
      'C:/agy/bin/agy.exe',
    );
  });

  // ── CR-25（09-12 agy provider CR 批）：IPC 原始错误不透进本地化提示 ──
  it('discovery-failed detail stays out of the alert; raw detail lands in the output log (CR-25)', async () => {
    (window as any).closureDesktop.models.listCliModels = vi.fn().mockResolvedValue({
      ok: false,
      error: 'discovery-failed',
      detail: 'boom: something broke',
    });
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tFake} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'antigravity-cli',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    await waitFor(() => {
      const banner = screen.getByRole('alert');
      expect(banner.textContent).toContain('settings.cliUnavailable');
      expect(banner.textContent).not.toContain('boom');
    });
    expect(useAppStore.getState().appendOutputEntry).toHaveBeenCalledWith(
      expect.objectContaining({ detail: 'boom: something broke' }),
    );
  });

  it('models-refreshed notice uses native {count} interpolation (CR-25)', async () => {
    (window as any).closureDesktop.models.listCliModels = vi.fn().mockResolvedValue({
      ok: true,
      resolvedExecutable: 'C:/agy/bin/agy.exe',
      models: [
        { id: 'gemini-3.8-pro-high', capability: 'text', alias: 'Gemini 3.8 Pro (High)' },
        { id: 'claude-sonnet-4-6', capability: 'text', alias: 'Claude Sonnet 4.6' },
      ],
    });
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage t={tVars} modelConfig={{ keys: [] }} setModelConfig={setModelConfig} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    await userEvent.selectOptions(
      screen.getByLabelText('settings.modelProtocol'),
      'antigravity-cli',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));

    expect(await screen.findByText('settings.cliCatalogRefreshed|{"count":2}')).toBeInTheDocument();
  });

  // ── CR-19（子3 CR 批）：工具桥卡渲染条件含授权状态（防孤儿授权的入口收回） ──
  describe('CR-19: AgyBridgeSection render gate', () => {
    const bridgeStatusView = (state: AgyBridgeStatusView['state']): AgyBridgeStatusView => ({
      state,
      conflicts: [],
      consent:
        state === 'missing-consent' ? undefined : state === 'declined' ? 'declined' : 'allowed',
      homeRoot: 'C:/home/.orison/agy-bridge/home',
      consentFilePath: 'C:/home/.orison/agy-bridge/consent.json',
    });

    beforeEach(() => {
      __resetAgyBridgeStoreForTest();
      (window as any).closureDesktop.models.agyBridgeStatus = vi
        .fn()
        .mockResolvedValue(bridgeStatusView('ok'));
    });

    afterEach(() => {
      __resetAgyBridgeStoreForTest();
    });

    it('无 CLI 供应商但授权已记录（ok）→ 工具桥卡直接平铺一级界面且可查可关', async () => {
      useAgyBridgeStore.setState({ status: bridgeStatusView('ok') });
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig()}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      expect(screen.getByText('settings.modelConfig')).toBeTruthy();
      expect(document.querySelector('.agy-bridge-section')).toBeTruthy();
      // 作者拍板：直接平铺在「本机 CLI 接入」一级界面，不套折叠器也不套内层 SettingsGroup。
      expect(document.querySelector('details')).toBeNull();
      expect(screen.queryByRole('region', { name: 'settings.agyToolsGroup' })).toBeNull();
      // 没有 CLI 供应商时只显示工具桥卡。
      expect(document.querySelector('.agy-probe-section')).toBeNull();
      expect(document.querySelector('.agy-text-agent-section')).toBeNull();
    });

    it('无 CLI 供应商且状态读取失败（null）→ 不伪造授权', async () => {
      vi.mocked(window.closureDesktop.models.agyBridgeStatus).mockResolvedValue(null as any);
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig()}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      await waitFor(() => expect(window.closureDesktop.models.agyBridgeStatus).toHaveBeenCalled());
      expect(document.querySelector('.agy-bridge-section')).toBeNull();
      expect(screen.queryByRole('region', { name: 'settings.agyToolsGroup' })).toBeNull();
    });

    it('无 CLI 供应商且 missing-consent（无授权记录）→ 不渲染', async () => {
      vi.mocked(window.closureDesktop.models.agyBridgeStatus).mockResolvedValue(
        bridgeStatusView('missing-consent'),
      );
      useAgyBridgeStore.setState({ status: bridgeStatusView('missing-consent') });
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig()}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      await waitFor(() => expect(window.closureDesktop.models.agyBridgeStatus).toHaveBeenCalled());
      expect(document.querySelector('.agy-bridge-section')).toBeNull();
    });

    it('proactively discovers recorded consent from an empty store on mount with no CLI connection', async () => {
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig()}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const bridgeSwitch = await screen.findByRole('switch', { name: 'agyBridge.sectionTitle' });
      expect(bridgeSwitch).toBeInTheDocument();
      expect(bridgeSwitch).toBeChecked();
      expect(window.closureDesktop.models.agyBridgeStatus).toHaveBeenCalled();
    });
  });

  // ── 「本机 CLI 接入」组：CLI 行卡片正下方平铺工具桥与文本 Agent，仅存在 CLI 供应商时出现文本 Agent ──
  describe('Antigravity CLI group wiring', () => {
    const cliKey: ApiKeyEntry = {
      id: 'key_agy',
      name: 'Antigravity',
      protocol: 'antigravity-cli',
      cliExecutable: 'C:/agy/bin/agy.exe',
      models: [
        { id: 'gemini-3.8-pro-high', alias: 'Gemini 3.8 Pro', capability: 'text', enabled: true },
      ],
    };

    beforeEach(() => {
      __resetAgyBridgeStoreForTest();
    });

    it('CLI tools retain bridge and text-agent controls directly on first level without mounting or querying the retired generation probe', async () => {
      const status = vi.fn().mockResolvedValue({});
      const run = vi.fn();
      (window as any).closureDesktop.models.cliProbeStatus = status;
      (window as any).closureDesktop.models.cliProbeRun = run;
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig({ keys: [cliKey] })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const bridge = await waitFor(() => {
        const el = document.querySelector('.agy-bridge-section');
        expect(el).not.toBeNull();
        return el as Element;
      });
      const textAgent = document.querySelector('.agy-text-agent-section');
      expect(textAgent).not.toBeNull();
      expect(
        bridge.compareDocumentPosition(textAgent!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(document.querySelector('.agy-probe-section')).toBeNull();
      expect(status).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('CLI card subtitle keeps protocol/model facts and cannot display an old probe authentication verdict', async () => {
      const status = vi.fn().mockResolvedValue({
        key_agy: { keyId: 'key_agy', status: 'auth-dead', probedAt: '2026-09-19T00:30:00.000Z' },
      });
      (window as any).closureDesktop.models.cliProbeStatus = status;
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig({ keys: [cliKey] })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      expect(providerCard('Antigravity').textContent).toContain('settings.protocolAntigravityCli');
      expect(providerCard('Antigravity').textContent).toContain('settings.providerEnabledCount');
      expect(providerCard('Antigravity').textContent).not.toMatch(/cliProbe|providerCliOk/);
      expect(status).not.toHaveBeenCalled();
    });

    it('详情视图里不显示 Antigravity CLI 组', async () => {
      (window as any).closureDesktop.models.cliProbeStatus = vi.fn().mockResolvedValue({});
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig({ keys: [cliKey] })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      await openProvider('Antigravity');
      expect(document.querySelector('.agy-bridge-section')).toBeNull();
      expect(document.querySelector('.agy-probe-section')).toBeNull();
    });

    it('仅 HTTP 供应商 → 连接测试卡不渲染', () => {
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={buildConfig()}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      expect(document.querySelector('.agy-probe-section')).toBeNull();
    });
  });

  // ── Stage 3 Part A.3：ACP 通道状态胶囊、14 码白名单诊断与内置 Gemini 免 Key 指引 ──
  describe('Antigravity ACP channel status, 14-code diagnostics & keyless guide', () => {
    it('translates all 14 whitelisted ACP error codes and sanitizes unknown errors to undefined', () => {
      const cases: Array<[string, string]> = [
        ['cli-auth-reference-invalid', 'settings.agyAcpDiag.authReferenceInvalid'],
        ['cli-acp-tool-isolation-unverified', 'settings.agyAcpDiag.toolIsolationUnverified'],
        [
          'cli-tool-isolation-qualification-required',
          'settings.agyAcpDiag.toolIsolationUnverified',
        ],
        [
          'cli-acp-catalog-qualification-required',
          'settings.agyAcpDiag.catalogQualificationRequired',
        ],
        [
          'cli-native-launch-metadata-source-unqualified',
          'settings.agyAcpDiag.launchMetadataUnqualified',
        ],
        ['cli-native-auth-source-changed', 'settings.agyAcpDiag.authSourceChanged'],
        ['cli-native-auth-owned-changed', 'settings.agyAcpDiag.authOwnedChanged'],
        ['cli-native-auth-cleanup-failed', 'settings.agyAcpDiag.authCleanupFailed'],
        ['cli-native-launch-source-changed', 'settings.agyAcpDiag.launchSourceChanged'],
        ['cli-native-launch-metadata-failed', 'settings.agyAcpDiag.launchMetadataFailed'],
        ['cli-native-launch-deadline-exceeded', 'settings.agyAcpDiag.launchDeadlineExceeded'],
        ['cli-native-launch-close-timeout', 'settings.agyAcpDiag.launchCloseTimeout'],
        ['cli-catalog-empty', 'settings.agyAcpDiag.catalogEmpty'],
        [
          'cli-acp-catalog-source-contract-unqualified',
          'settings.agyAcpDiag.catalogDiscoveryFailed',
        ],
        ['cli-acp-catalog-discovery-failed', 'settings.agyAcpDiag.catalogDiscoveryFailed'],
      ];
      for (const [detail, expectedKey] of cases) {
        expect(antigravityAcpDiagnosticMessage(detail, tFake)).toBe(expectedKey);
        expect(antigravityAcpDiagnosticMessage(detail, tReal)).not.toBe(expectedKey);
        expect(antigravityAcpDiagnosticMessage(detail, (k) => translate('en-US', k))).not.toBe(
          expectedKey,
        );
      }
      // Unknown raw stack/exception strings MUST NOT leak through whitelist (CR-25).
      expect(
        antigravityAcpDiagnosticMessage('boom: something broke at C:/secret/token', tFake),
      ).toBeUndefined();
      expect(antigravityAcpDiagnosticMessage(undefined, tFake)).toBeUndefined();
      expect(
        deriveAntigravityChannelState('unavailable', 'cli-tool-isolation-qualification-required'),
      ).toBe('upgrade-needed');
    });

    it('renders ACP ready badge, quick re-detect button, and collapsible keyless Gemini 3-step guide', async () => {
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={{ keys: [] }}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
      await userEvent.selectOptions(
        screen.getByLabelText('settings.modelProtocol'),
        'antigravity-cli',
      );

      expect(await screen.findByText('settings.agyChannelAcpReady')).toBeInTheDocument();
      const redetectBtn = screen.getByRole('button', { name: 'settings.agyRedetectNow' });
      expect(redetectBtn).toBeInTheDocument();

      const guideToggle = screen.getByRole('button', { name: 'settings.agyKeylessGuideToggle' });
      expect(guideToggle).toHaveAttribute('aria-expanded', 'false');
      await userEvent.click(guideToggle);
      expect(guideToggle).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('settings.agyKeylessStep1')).toBeVisible();
      expect(screen.getByText('settings.agyKeylessStep2')).toBeVisible();
      expect(screen.getByText('settings.agyKeylessStep3')).toBeVisible();

      const callsBefore = vi.mocked(window.closureDesktop.models.discoverCliProvider).mock.calls
        .length;
      await userEvent.click(redetectBtn);
      await waitFor(() => {
        expect(
          vi.mocked(window.closureDesktop.models.discoverCliProvider).mock.calls.length,
        ).toBeGreaterThan(callsBefore);
      });
    });

    it('renders calm catalog note on status=catalog without role="alert" or settings.cliUnavailable', async () => {
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockResolvedValue({
        protocol: 'antigravity-cli',
        executable: 'C:/agy/bin/agy.exe',
        version: '0.9.0',
        status: 'catalog',
        detail: 'cli-authenticated-catalog-generation-pending',
        checkedAt: 100,
        models: [
          { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon High', availability: 'catalog' },
        ],
      });
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={{ keys: [] }}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      await userEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
      await userEvent.selectOptions(
        screen.getByLabelText('settings.modelProtocol'),
        'antigravity-cli',
      );

      expect(await screen.findByText('settings.agyAcpDiag.catalogPending')).toBeInTheDocument();
      expect(screen.getByText('settings.agyChannelAcpReady')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('settings.cliUnavailable')).toBeNull();
    });

    it('surfaces auto-discovered CLI in top ProviderList with badges and never falsely marks detail dirty on auto-probe', async () => {
      // Prevent the 250ms background auto-provision timer from firing before the slow-CI click
      // enters the unsaved discovered-card detail flow; manual apply clears this flag on save.
      markAntigravityAutoProvisionDismissed();
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockImplementation(
        async (input) => ({
          protocol: input.protocol,
          executable: input.protocol === 'antigravity-cli' ? 'C:/agy/bin/agy.exe' : undefined,
          version: input.protocol === 'antigravity-cli' ? '0.9.2' : undefined,
          status: input.protocol === 'antigravity-cli' ? 'ready' : 'not-installed',
          checkedAt: 200,
          models:
            input.protocol === 'antigravity-cli'
              ? [
                  {
                    id: 'gemini-4-carbon-high',
                    name: 'Gemini 4 Carbon High',
                    availability: 'available',
                  },
                ]
              : [],
        }),
      );

      let persisted: ModelConfig = { keys: [] };
      const setModelConfig = vi.fn(async (next: ModelConfig) => {
        persisted = next;
      });
      render(
        <ModelSettingsPage t={tFake} modelConfig={persisted} setModelConfig={setModelConfig} />,
      );

      // Auto-discovered Antigravity CLI card appears directly in top ProviderList with badges
      const discoveredCard = await screen.findByRole('button', {
        name: /^settings\.protocolAntigravityCli/,
      });
      expect(discoveredCard.textContent).toContain('settings.cliAutoDiscoveredBadge');
      expect(discoveredCard.textContent).toContain('settings.cliBadgeReady');

      // Opening the unsaved discovered CLI card and waiting for 250ms auto-probe MUST NOT falsely set dirty=true
      await userEvent.click(discoveredCard);
      await screen.findByText('Gemini 4 Carbon High');
      const bar = document.querySelector('.provider-action-bar') as HTMLElement;
      expect(within(bar).queryByText('settings.unsavedHint')).toBeNull();
      expect(document.querySelector('.cli-connection-meta-grid')).not.toBeNull();

      // 3B-1 pre-enables high-tier Gemini models while keeping dirty=false; toggling marks dirty=true, and saving with enabled model auto-fills blank primary taskModels slots!
      const toggle = document.querySelector(
        '.model-entry-row input[type="checkbox"]',
      ) as HTMLInputElement;
      expect(toggle.checked).toBe(true);
      await userEvent.click(toggle);
      expect(within(bar).getByText('settings.unsavedHint')).toBeInTheDocument();
      await userEvent.click(toggle);
      expect(toggle.checked).toBe(true);

      await userEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
      for (const slot of PRIMARY_TASK_SLOTS) {
        expect(persisted.taskModels?.[slot]).toEqual({
          keyId: 'key_001',
          modelId: 'gemini-4-carbon-high',
        });
      }
    });

    it('opening a saved CLI provider with newly discovered catalog models keeps dirty=false, and unauthenticated CLI stays out of buildTaskModelOptions', async () => {
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockResolvedValue({
        protocol: 'antigravity-cli',
        executable: 'C:/agy/bin/agy.exe',
        version: '0.9.2',
        status: 'ready',
        checkedAt: 300,
        models: [
          { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon High', availability: 'available' },
          {
            id: 'gemini-4-hydrogen-xhigh',
            name: 'Gemini 4 Hydrogen XHigh',
            availability: 'available',
          },
        ],
      });
      const savedCli: ApiKeyEntry = {
        id: 'key_agy',
        name: 'Antigravity CLI',
        protocol: 'antigravity-cli',
        models: [
          {
            id: 'gemini-4-carbon-high',
            alias: 'Gemini 4 Carbon High',
            capability: 'text',
            enabled: true,
          },
        ],
      };
      render(
        <ModelSettingsPage
          t={tFake}
          modelConfig={{ keys: [savedCli] }}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );

      await openProvider('Antigravity CLI');
      await screen.findByText('gemini-4-hydrogen-xhigh');
      const bar = document.querySelector('.provider-action-bar') as HTMLElement;
      expect(within(bar).queryByText('settings.unsavedHint')).toBeNull();

      // Breadcrumb back requires NO discard confirmation because auto-probe did not dirty the draft
      await userEvent.click(screen.getByRole('button', { name: 'settings.modelConfig' }));
      expect(useConfirmStore.getState().confirmOpen).toBe(false);

      // Unauthenticated CLI discovery excludes the CLI models from task-model options when bridge is not authorized
      const unauthOptions = buildTaskModelOptions({ keys: [savedCli] }, tFake, false, {
        key_agy: {
          protocol: 'antigravity-cli',
          status: 'not-authenticated',
          checkedAt: 400,
          models: [
            { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon High', availability: 'catalog' },
          ],
        },
      });
      expect(unauthOptions).toEqual([]);
    });
  });
});
