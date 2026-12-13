/**
 * 9.8 创作模式 W1：模型池编辑面 UI 测试。
 *
 * 覆盖（implement.md W1「设置页池编辑面」）：
 * - i18n 键位守卫（zh/en 双 locale——CR-1 防键误挂子块）；
 * - 添加池 round-trip（名字校验 + 重名 + 首个可选模型起步）；
 * - 成员增删 + 已选禁用去重 + 最后一个成员移除 = 整池删除（.min(1) 二态）；
 * - 失效成员保持可选 + 「已失效」明示（CR-006 同款）。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';
import { AgentSettingsPage } from '../src/shared/components/settings/AgentSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
// CR-1 同款：真 yaml 装配的 t（fake t 测不出键误挂）。
import { translate } from '../src/shared/i18n/useI18n';

const apiMocks = vi.hoisted(() => ({
  resumeChapterChain: vi.fn(async () => ({ status: 'paused', errors: [] })),
}));
vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/shared/api/agent')>();
  return { ...original, ...apiMocks };
});

const twoModelKey: ApiKeyEntry = {
  id: 'key_001',
  name: '主中转',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.com',
  apiKey: 'sk-test',
  models: [
    { id: 'gpt-4o', alias: 'GPT 4o', capability: 'text', enabled: true },
    { id: 'glm-5.3', alias: 'GLM 5.3', capability: 'text', enabled: true },
    { id: 'deepseek-chat', alias: 'DeepSeek', capability: 'text', enabled: true },
    { id: 'kimi-k3', alias: 'Kimi K3', capability: 'text', enabled: true },
  ],
};

function buildConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { keys: overrides.keys ?? [twoModelKey], ...overrides };
}

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

afterEach(() => cleanup());

// ═══ 0. i18n 键位守卫（CR-1 防再犯）═══

describe('模型池 i18n 键位守卫（CR-1）', () => {
  const MODEL_POOL_KEYS = [
    'modelPools',
    'modelPoolsHint',
    'modelPoolsEmptyHint',
    'modelPoolNameLabel',
    'modelPoolNamePlaceholder',
    'modelPoolAddAction',
    'modelPoolNameInvalid',
    'modelPoolNameExists',
    'modelPoolRename',
    'modelPoolRenameSave',
    'modelPoolRenameCancel',
    'modelPoolDelete',
    'modelPoolMemberModel',
    'modelPoolMemberAdd',
    'modelPoolMemberRemove',
  ] as const;

  it.each(['zh-CN', 'en-US'])(
    '%s：模型池键必须挂在 settings 根级可解析（误挂子块 → 渲染原始键串）',
    (locale) => {
      for (const key of MODEL_POOL_KEYS) {
        expect(translate(locale, `settings.${key}`), `${locale} settings.${key}`).not.toBe(
          `settings.${key}`,
        );
      }
    },
  );
});

/**
 * W9：每个模型池是默认收起的 SettingsExpander——展开全部后成员行才进入 DOM。
 */
function renderPage(ui: Parameters<typeof render>[0]) {
  const result = render(ui);
  const poolTab = screen.queryByTestId('model-roles-subtab-pool');
  if (poolTab) fireEvent.click(poolTab);
  for (let pass = 0; pass < 5; pass += 1) {
    const closed = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        'button.closure-settings-expander__toggle[aria-expanded="false"]',
      ),
    );
    if (closed.length === 0) break;
    closed.forEach((button) => fireEvent.click(button));
  }
  return result;
}

// ═══ 1. 池编辑 round-trip（AgentSettingsPage → ModelAssignmentSections → 池段）═══

describe('模型池编辑器（9.8 W1 design §1.2）', () => {
  it('空态渲染引导 hint；添加池以首个可选模型起步（空池是 schema 非法态）', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage t={tZh} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    expect(
      screen.getByText(translate('zh-CN', 'settings.modelPoolsEmptyHint')),
    ).toBeInTheDocument();

    await userEvent.type(
      screen.getByPlaceholderText(translate('zh-CN', 'settings.modelPoolNamePlaceholder')),
      'council',
    );
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolAddAction') }),
    );

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.pools).toEqual({ council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] });
  });

  it('非法池名（点号）→ 错误提示且不发保存；重名 → 错误提示', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({ pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] } })}
        setModelConfig={setModelConfig}
      />,
    );
    const input = screen.getByPlaceholderText(
      translate('zh-CN', 'settings.modelPoolNamePlaceholder'),
    );

    await userEvent.type(input, 'bad.name');
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolAddAction') }),
    );
    expect(
      screen.getByText(translate('zh-CN', 'settings.modelPoolNameInvalid')),
    ).toBeInTheDocument();
    expect(setModelConfig).not.toHaveBeenCalled();

    await userEvent.clear(input);
    await userEvent.type(input, 'council');
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolAddAction') }),
    );
    expect(
      screen.getByText(translate('zh-CN', 'settings.modelPoolNameExists')),
    ).toBeInTheDocument();
    expect(setModelConfig).not.toHaveBeenCalled();
  });

  it('添加成员模型：取首个未选模型追加（已选的不重复）', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({ pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] } })}
        setModelConfig={setModelConfig}
      />,
    );
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolMemberAdd') }),
    );

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.pools?.council).toEqual([
      { keyId: 'key_001', modelId: 'gpt-4o' },
      { keyId: 'key_001', modelId: 'glm-5.3' },
    ]);
  });

  it('已选成员在其它成员的 select 中 disabled（本条目自身保持选中可回显）', () => {
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={{
          keys: [twoModelKey],
          pools: {
            council: [
              { keyId: 'key_001', modelId: 'gpt-4o' },
              { keyId: 'key_001', modelId: 'glm-5.3' },
            ],
          },
        }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const selects = screen.getAllByLabelText(
      translate('zh-CN', 'settings.modelPoolMemberModel'),
    ) as HTMLSelectElement[];
    expect(selects).toHaveLength(2);
    // 成员 2 的 select：gpt-4o（成员 1 已选）disabled，自身 glm-5.3 可回显。
    // 值锚断言（option 显示名是 `${keyName} - ${alias}` 形态——名锚脆，值锚稳）。
    const second = selects[1]!;
    const optionFor = (value: string) => Array.from(second.options).find((o) => o.value === value);
    expect(optionFor('key_001::gpt-4o')?.disabled).toBe(true);
    expect(optionFor('key_001::glm-5.3')?.disabled).toBe(false);
    expect(second.value).toBe('key_001::glm-5.3');
  });

  it('移除最后一个成员 = 整池删除（pools: undefined——空数组属 schema 非法态不落盘）', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({ pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] } })}
        setModelConfig={setModelConfig}
      />,
    );
    await userEvent.click(
      screen.getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolMemberRemove')}: council 1`,
      }),
    );

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.pools).toBeUndefined();
  });

  it('多成员移除中位成员：其余成员保留', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={{
          keys: [twoModelKey],
          pools: {
            council: [
              { keyId: 'key_001', modelId: 'gpt-4o' },
              { keyId: 'key_001', modelId: 'glm-5.3' },
              { keyId: 'key_001', modelId: 'deepseek-chat' },
            ],
          },
        }}
        setModelConfig={setModelConfig}
      />,
    );
    await userEvent.click(
      screen.getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolMemberRemove')}: council 2`,
      }),
    );

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.pools?.council).toEqual([
      { keyId: 'key_001', modelId: 'gpt-4o' },
      { keyId: 'key_001', modelId: 'deepseek-chat' },
    ]);
  });

  it('删除池按钮：整池移除（其它池保留）', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={{
          keys: [twoModelKey],
          pools: {
            council: [{ keyId: 'key_001', modelId: 'gpt-4o' }],
            灵感: [{ keyId: 'key_001', modelId: 'kimi-k3' }],
          },
        }}
        setModelConfig={setModelConfig}
      />,
    );
    await userEvent.click(
      screen.getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolDelete')}: council`,
      }),
    );

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.pools).toEqual({ 灵感: [{ keyId: 'key_001', modelId: 'kimi-k3' }] });
  });

  it('失效成员（模型已停用/key 删除）保持可选 + 「已失效」明示（CR-006）', () => {
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({
          pools: { council: [{ keyId: 'key_gone', modelId: 'vanished-model' }] },
        })}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const select = screen.getByLabelText(
      translate('zh-CN', 'settings.modelPoolMemberModel'),
    ) as HTMLSelectElement;
    expect(select.value).toBe('key_gone::vanished-model');
    // 值锚 + 文本锚：该值对应的 option 在场且文案标「已失效」（不让 select 看起来空）。
    const staleOption = Array.from(select.options).find(
      (o) => o.value === 'key_gone::vanished-model',
    );
    expect(staleOption).toBeDefined();
    expect(staleOption?.textContent).toContain(translate('zh-CN', 'settings.taskModelStale'));
  });
});

// ── CR-09-23-e9-8-16：池成员源限文本生成档 ──
// 池是「写作讨论选模来源」——图片/向量等非文本生成档进池只产废位（save 面 schema 对
// ref 无能力校验：ref 是纯引用，能力住在 key 文件里），编辑器源（buildTaskModelOptions
// → listNovelTextModelRefs capability==='text'）是唯一收口，用测试钉死。

describe('池成员源限文本生成档（CR-09-23-e9-8-16）', () => {
  const keyWithNonText: ApiKeyEntry = {
    id: 'key_001',
    name: '主中转',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    models: [
      { id: 'gpt-image-1', alias: 'GPT Image 1', capability: 'image', enabled: true },
      { id: 'text-embed-4', alias: 'Embed 4', capability: 'embedding', enabled: true },
      { id: 'gpt-4o', alias: 'GPT 4o', capability: 'text', enabled: true },
    ],
  };

  it('图片/向量模型不出现在池成员 select 选项', () => {
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({
          keys: [keyWithNonText],
          pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] },
        })}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const select = screen.getByLabelText(
      translate('zh-CN', 'settings.modelPoolMemberModel'),
    ) as HTMLSelectElement;
    const values = Array.from(select.options).map((o) => o.value);
    expect(values).toContain('key_001::gpt-4o');
    expect(values).not.toContain('key_001::gpt-image-1');
    expect(values).not.toContain('key_001::text-embed-4');
  });

  it('新建池的首个自动候选跳过非文本模型（enabledOptions[0] 是文本档）', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({ keys: [keyWithNonText] })}
        setModelConfig={setModelConfig}
      />,
    );
    await userEvent.type(
      screen.getByPlaceholderText(translate('zh-CN', 'settings.modelPoolNamePlaceholder')),
      'council',
    );
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolAddAction') }),
    );

    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(arg.pools?.council).toEqual([{ keyId: 'key_001', modelId: 'gpt-4o' }]);
  });

  it('唯一文本模型已被选时添加钮禁用（非文本档不充当自动候选）', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({
          keys: [keyWithNonText],
          pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] },
        })}
        setModelConfig={setModelConfig}
      />,
    );
    const add = screen.getByRole('button', {
      name: translate('zh-CN', 'settings.modelPoolMemberAdd'),
    });
    expect(add).toBeDisabled();
    await userEvent.click(add);
    expect(setModelConfig).not.toHaveBeenCalled();
  });
});

// ── CR-09-23-e9-8-8：池编辑双改不丢更新 ──
// 池写入是异步 setModelConfig（乐观 set + IPC 落盘）：快速连点时第二个 handler 闭包
// 里的 modelConfig prop 还是旧渲染快照，各自从同一 stale 快照组装会互相覆盖。修复 =
// 串行链 + 最新配置 ref（第二次编辑基于第一次的结果重算、在第一次落盘后才派发）。

describe('池编辑串行化（CR-09-23-e9-8-8）', () => {
  it('快速双改：第二次编辑基于第一次的结果重算，两次都落盘（后写包含先写）', async () => {
    let releaseSave: () => void = () => {};
    const setModelConfig = vi.fn().mockImplementation(
      () =>
        new Promise<void>((res) => {
          releaseSave = res;
        }),
    );
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({ pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] } })}
        setModelConfig={setModelConfig}
      />,
    );

    // 编辑 1（在途）：改成员 1 的模型 gpt-4o → deepseek-chat。
    const select = screen.getByLabelText(
      translate('zh-CN', 'settings.modelPoolMemberModel'),
    ) as HTMLSelectElement;
    await userEvent.selectOptions(select, 'key_001::deepseek-chat');
    expect(setModelConfig).toHaveBeenCalledTimes(1);

    // 编辑 2（编辑 1 仍在途）：追加成员——须基于编辑 1 之后的池重算，且串行在编辑 1
    // 落盘后才派发。
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolMemberAdd') }),
    );
    expect(setModelConfig).toHaveBeenCalledTimes(1);

    releaseSave();
    await new Promise((res) => setTimeout(res, 0));
    expect(setModelConfig).toHaveBeenCalledTimes(2);

    const first = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(first.pools?.council).toEqual([{ keyId: 'key_001', modelId: 'deepseek-chat' }]);
    // 旧 bug：编辑 2 从 stale 快照（[gpt-4o]）重算 → 覆盖成 [gpt-4o, …]，编辑 1 丢失。
    // 修复：基于最新态（[deepseek-chat]）重算 → 后写包含先写。
    const second = setModelConfig.mock.calls[1][0] as ModelConfig;
    expect(second.pools?.council).toEqual([
      { keyId: 'key_001', modelId: 'deepseek-chat' },
      { keyId: 'key_001', modelId: 'gpt-4o' },
    ]);
  });

  it('写失败不折断串行链：失败的写之后，后续编辑照常派发', async () => {
    let calls = 0;
    const setModelConfig = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error('ipc gone');
      return undefined;
    });
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({ pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o' }] } })}
        setModelConfig={setModelConfig}
      />,
    );

    // 编辑 1（将失败）：移除唯一成员 = 整池删除。
    await userEvent.click(
      screen.getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolMemberRemove')}: council 1`,
      }),
    );
    // 编辑 2（链上继续）：重建池（名字合法、stale pools 快照里已无此名 → 不撞重名）。
    await userEvent.type(
      screen.getByPlaceholderText(translate('zh-CN', 'settings.modelPoolNamePlaceholder')),
      'council2',
    );
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolAddAction') }),
    );

    await new Promise((res) => setTimeout(res, 0));
    expect(setModelConfig).toHaveBeenCalledTimes(2);
  });
});

// App store mock hygiene：AgentSettingsPage 挂载可能触发 store 副作用——引用一下保持
// import 有消费（mirror modelFallbackChainUI.test.tsx 的 useAppStore import 形态）。
void useAppStore;

// ── W9（design §14.3）：每个池一张 SettingsExpander（头部池名 + 成员数 + 删除），默认收起 ──
describe('模型池分组外观（W9）', () => {
  it('池卡头部 = 池名 + 成员数 + 删除钮；默认收起，展开后才出成员行', async () => {
    render(
      <AgentSettingsPage
        t={tZh}
        modelConfig={buildConfig({
          pools: {
            council: [
              { keyId: 'key_001', modelId: 'gpt-4o' },
              { keyId: 'key_001', modelId: 'glm-5.3' },
            ],
          },
        })}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    fireEvent.click(screen.getByTestId('model-roles-subtab-pool'));
    const group = screen.getByRole('region', { name: translate('zh-CN', 'modelRoles.poolsTitle') });
    const toggle = within(group).getByRole('button', { name: 'council' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(
      within(group).getByText(translate('zh-CN', 'modelRoles.poolMemberCount', { n: 2 })),
    ).toBeInTheDocument();
    expect(
      within(group).getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolDelete')}: council`,
      }),
    ).toBeInTheDocument();
    expect(
      within(group).queryByLabelText(translate('zh-CN', 'settings.modelPoolMemberModel')),
    ).toBeNull();

    await userEvent.click(toggle);
    expect(
      within(group).getAllByLabelText(translate('zh-CN', 'settings.modelPoolMemberModel')),
    ).toHaveLength(2);
    // 成员行不再渲染多余的「模型」小字标签（.form-field-input-label），但 Select 仍保有 aria-label。
    expect(group.querySelectorAll('.model-roles-pool-body .form-field-input-label')).toHaveLength(
      0,
    );
    // 底部内联「新建模型池」。
    expect(
      within(group).getByText(translate('zh-CN', 'modelRoles.poolNewTitle')),
    ).toBeInTheDocument();
  });

  it('重命名模型池：保留池内成员与顺序、保留其它池；支持 Enter 确认与 Escape/取消退出', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={{
          keys: [twoModelKey],
          pools: {
            council: [
              { keyId: 'key_001', modelId: 'gpt-4o' },
              { keyId: 'key_001', modelId: 'glm-5.3' },
            ],
            灵感: [{ keyId: 'key_001', modelId: 'kimi-k3' }],
          },
        }}
        setModelConfig={setModelConfig}
      />,
    );

    const renameBtn = screen.getByRole('button', {
      name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
    });
    await userEvent.click(renameBtn);

    const renameInput = screen.getByRole('textbox', {
      name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
    });
    expect(renameInput).toHaveValue('council');

    // Escape 取消编辑态，不触发保存
    await userEvent.type(renameInput, '_draft{Escape}');
    expect(
      screen.queryByRole('textbox', {
        name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
      }),
    ).toBeNull();
    expect(setModelConfig).not.toHaveBeenCalled();

    // 再次进入编辑态，修改名称并保存（同时测试中文池名与成员顺序保持不变）
    await userEvent.click(
      screen.getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
      }),
    );
    const renameInputAgain = screen.getByRole('textbox', {
      name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
    });
    await userEvent.clear(renameInputAgain);
    await userEvent.type(renameInputAgain, '主力讨论池');
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolRenameSave') }),
    );

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(Object.keys(arg.pools ?? {})).toEqual(['主力讨论池', '灵感']);
    expect(arg.pools?.['主力讨论池']).toEqual([
      { keyId: 'key_001', modelId: 'gpt-4o' },
      { keyId: 'key_001', modelId: 'glm-5.3' },
    ]);
    expect(arg.pools?.['灵感']).toEqual([{ keyId: 'key_001', modelId: 'kimi-k3' }]);
  });

  it('重命名模型池校验：名称未变直接退出不落盘；非法池名或与其它池重名报错且不落盘', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    renderPage(
      <AgentSettingsPage
        t={tZh}
        modelConfig={{
          keys: [twoModelKey],
          pools: {
            council: [{ keyId: 'key_001', modelId: 'gpt-4o' }],
            灵感: [{ keyId: 'key_001', modelId: 'kimi-k3' }],
          },
        }}
        setModelConfig={setModelConfig}
      />,
    );

    // 1. 名称未变（含首尾空格）→ 直接退出编辑态且不写盘
    await userEvent.click(
      screen.getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
      }),
    );
    const unchangedInput = screen.getByRole('textbox', {
      name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
    });
    await userEvent.clear(unchangedInput);
    await userEvent.type(unchangedInput, '  council  {Enter}');
    expect(
      screen.queryByRole('textbox', {
        name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
      }),
    ).toBeNull();
    expect(setModelConfig).not.toHaveBeenCalled();

    // 2. 非法池名 → 提示 modelPoolNameInvalid 且不写盘
    await userEvent.click(
      screen.getByRole('button', {
        name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
      }),
    );
    const invalidInput = screen.getByRole('textbox', {
      name: `${translate('zh-CN', 'settings.modelPoolRename')}: council`,
    });
    await userEvent.clear(invalidInput);
    await userEvent.type(invalidInput, 'bad.name{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent(
      translate('zh-CN', 'settings.modelPoolNameInvalid'),
    );
    expect(setModelConfig).not.toHaveBeenCalled();

    // 3. 与已有其它池重名 → 提示 modelPoolNameExists 且不写盘
    await userEvent.clear(invalidInput);
    await userEvent.type(invalidInput, '灵感{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent(
      translate('zh-CN', 'settings.modelPoolNameExists'),
    );
    expect(setModelConfig).not.toHaveBeenCalled();

    // 4. 点击取消按钮退出编辑态
    await userEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.modelPoolRenameCancel') }),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
