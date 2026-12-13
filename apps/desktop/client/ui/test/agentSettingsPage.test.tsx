/**
 * Agent 设置页 = 「模型分工」（dogfood 2026-08-21 #43 迁自模型配置页；W9 2026-10-01 重做为
 * 预设卡 + 写作流程三段 + 检索与识图 + 模型池）：任务模型档位路由（C3.2 六档 + 09-13 R1b 审核族
 * 细档四档）+ 向量 / 重排 / 视觉指派。原「补丁模式」死开关已整链退役，不再有对应 UI。
 *
 * 纯 props 渲染（t + modelConfig + setModelConfig）+ 唯一 store 读（U7：agyBridgeStore
 * 桥授权态——CLI 徽标两态文案；jsdom 下桥缺席 fetch 返 null 不写状态，零 IPC 依赖）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';
import { AgentSettingsPage } from '../src/shared/components/settings/AgentSettingsPage';
import {
  __resetAgyBridgeStoreForTest,
  useAgyBridgeStore,
} from '../src/shared/store/agyBridgeStore';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

const baseKey: ApiKeyEntry = {
  id: 'key_001',
  name: 'GPT-4o',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.openai.com',
  apiKey: 'sk-test',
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

/**
 * W9（2026-10-01 重做）：每个环节是一张 SettingsExpander——头部下拉以环节名为可访问名，展开钮
 * 与展开区也以环节名命名（aria-labelledby），所以按 combobox 角色取下拉，不再用 getByLabelText。
 */
function slotSelect(labelKey: string): HTMLSelectElement {
  return screen.getByRole('combobox', { name: labelKey }) as HTMLSelectElement;
}

/** 展开页面上全部 SettingsExpander（含嵌套的「细分审核档」），让展开区控件进入 DOM。 */
function expandAll() {
  for (let pass = 0; pass < 5; pass += 1) {
    const closed = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        'button.closure-settings-expander__toggle[aria-expanded="false"]',
      ),
    );
    if (closed.length === 0) return;
    closed.forEach((button) => fireEvent.click(button));
  }
}

function renderPage(ui: Parameters<typeof render>[0]) {
  const result = render(ui);
  expandAll();
  return result;
}

// The task-routing slot label keys (C3.2 + 09-13 R1b 审核族细档), in DEFS order.
const TASK_SLOT_LABEL_KEYS = [
  'settings.taskSlotWriterSelfcheck',
  'settings.taskSlotWriterDraft',
  'settings.taskSlotReviewJudge',
  'settings.taskSlotPlanReview',
  'settings.taskSlotMultiReview',
  'settings.taskSlotRouteJudge',
  'settings.taskSlotRevisionGuard',
  'settings.taskSlotExtraction',
  'settings.taskSlotDispatch',
  'settings.taskSlotDialogue',
] as const;

afterEach(() => {
  cleanup();
  __resetAgyBridgeStoreForTest();
});

describe('AgentSettingsPage 模型分工（迁自模型配置页，dogfood #43）', () => {
  describe('task model slots', () => {
    it('renders ten slot selects (six + R1b fine review slots), each defaulting to Auto with an empty value', () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
      );

      expect(TASK_SLOT_LABEL_KEYS).toHaveLength(10);
      for (const labelKey of TASK_SLOT_LABEL_KEYS) {
        const select = slotSelect(labelKey);
        // "Auto" is the first option and carries the empty value.
        expect(select.options[0]?.value).toBe('');
        expect(select.value).toBe('');
      }
    });

    it('reflects an existing taskModels designation as the selected value', () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({
            taskModels: { 'writer-draft': { keyId: 'key_001', modelId: 'gpt-4o' } },
          })}
          setModelConfig={setModelConfig}
        />,
      );

      const draftSelect = slotSelect('settings.taskSlotWriterDraft') as HTMLSelectElement;
      expect(draftSelect.value).toBe('key_001::gpt-4o');
      const dialogueSelect = slotSelect('settings.taskSlotDialogue') as HTMLSelectElement;
      expect(dialogueSelect.value).toBe('');
    });

    it('selecting a model persists the parsed ref into taskModels', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
      );

      await userEvent.selectOptions(
        slotSelect('settings.taskSlotWriterSelfcheck'),
        'key_001::gpt-4o',
      );

      expect(setModelConfig).toHaveBeenCalledTimes(1);
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.taskModels).toEqual({
        'writer-selfcheck': { keyId: 'key_001', modelId: 'gpt-4o' },
      });
      // The rest of the config rides along untouched.
      expect(arg.keys).toHaveLength(1);
    });

    it('switching a slot back to Auto removes only that key, no empty entries', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({
            taskModels: {
              'writer-draft': { keyId: 'key_001', modelId: 'gpt-4o' },
              dialogue: { keyId: 'key_001', modelId: 'gpt-4o' },
            },
          })}
          setModelConfig={setModelConfig}
        />,
      );

      await userEvent.selectOptions(slotSelect('settings.taskSlotWriterDraft'), '');

      expect(setModelConfig).toHaveBeenCalledTimes(1);
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.taskModels).toEqual({
        dialogue: { keyId: 'key_001', modelId: 'gpt-4o' },
      });
    });

    it('picking Auto on an unset slot performs no write', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
      );

      await userEvent.selectOptions(slotSelect('settings.taskSlotDialogue'), '');

      expect(setModelConfig).not.toHaveBeenCalled();
    });

    // ── CR-006: dangling designation lifecycle ──

    it('CR-006: a designation whose model left the enabled options renders an explicit stale option (not a fake Auto)', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({
            taskModels: { 'writer-draft': { keyId: 'key_001', modelId: 'gpt-4o-mini' } }, // gpt-4o-mini not enabled
          })}
          setModelConfig={setModelConfig}
        />,
      );

      const draftSelect = slotSelect('settings.taskSlotWriterDraft') as HTMLSelectElement;
      // The select SHOWS the configured ref — not an empty value masquerading as Auto.
      expect(draftSelect.value).toBe('key_001::gpt-4o-mini');
      expect(
        screen.getByText('settings.taskModelStale: key_001 / gpt-4o-mini'),
      ).toBeInTheDocument();

      // Still changeable: clearing back to Auto writes the removal.
      await userEvent.selectOptions(draftSelect, '');
      expect(setModelConfig).toHaveBeenCalledTimes(1);
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.taskModels).toEqual({});
    });

    it('CR-006: with every key deleted the section stays rendered — dangling designations visible and clearable', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={{
            keys: [],
            taskModels: { dialogue: { keyId: 'key_001', modelId: 'gpt-4o' } },
          }}
          setModelConfig={setModelConfig}
        />,
      );

      // Section survived the empty key list (no silent vanish).
      expect(screen.getByText('modelRoles.writingTitle')).toBeInTheDocument();
      const dialogueSelect = slotSelect('settings.taskSlotDialogue') as HTMLSelectElement;
      expect(dialogueSelect.value).toBe('key_001::gpt-4o');
      expect(screen.getByText('settings.taskModelStale: key_001 / gpt-4o')).toBeInTheDocument();

      await userEvent.selectOptions(dialogueSelect, '');
      expect(setModelConfig).toHaveBeenCalledTimes(1);
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.taskModels).toEqual({});
    });

    // ── CR-007: malformed non-empty change values are ignored ──

    it('CR-007: a non-empty value without the :: separator is ignored — never written, never treated as Auto', () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({
            taskModels: { dialogue: { keyId: 'key_001', modelId: 'gpt-4o' } },
          })}
          setModelConfig={setModelConfig}
        />,
      );

      // Real options never emit a separator-less value, and the DOM sanitizes a
      // synthetic one back to '' — so inject a bogus <option> to make the change
      // event actually carry the malformed value into the handler. It must be
      // dropped entirely: not parsed as a designation, not treated as an Auto
      // clear (which would delete the existing dialogue designation).
      const select = slotSelect('settings.taskSlotDialogue') as HTMLSelectElement;
      const bogus = document.createElement('option');
      bogus.value = 'garbage-no-separator';
      bogus.textContent = 'bogus';
      select.appendChild(bogus);
      fireEvent.change(select, { target: { value: 'garbage-no-separator' } });

      expect(setModelConfig).not.toHaveBeenCalled();
    });

    // ── 09-12 agy provider W4：CLI（antigravity-cli）模型进任务档指派面 ──

    it('CLI model options carry the no-tools form badge and stay assignable to a slot', async () => {
      const cliKey: ApiKeyEntry = {
        id: 'key_cli',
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
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({ keys: [baseKey, cliKey] })}
          setModelConfig={setModelConfig}
        />,
      );

      const draftSelect = slotSelect('settings.taskSlotWriterDraft') as HTMLSelectElement;
      const cliOption = Array.from(draftSelect.options).find(
        (o) => o.value === 'key_cli::gemini-3.8-pro-high',
      );
      // 形态标识（H3 可见性的设置面防线）：指派时即知该形态无 Closure 工具面。
      expect(cliOption?.textContent).toBe(
        'Antigravity - Gemini 3.8 Pro (High) · settings.cliNoToolsBadge',
      );
      // HTTP 选项不带标识。
      const httpOption = Array.from(draftSelect.options).find((o) => o.value === 'key_001::gpt-4o');
      expect(httpOption?.textContent).toBe('GPT-4o - GPT-4o Omni');

      await userEvent.selectOptions(draftSelect, 'key_cli::gemini-3.8-pro-high');
      expect(setModelConfig).toHaveBeenCalledTimes(1);
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.taskModels).toEqual({
        'writer-draft': { keyId: 'key_cli', modelId: 'gemini-3.8-pro-high' },
      });
    });

    // ── U7（dogfood R4）：CLI 徽标按桥授权态两态渲染 ──
    // 桥已授权（同意态 ok）时 CLI 模型经 MCP 桥有写作工具面——「无工具调用」徽标与模型
    // 配置页桥小节「工具在模型自己的回合里执行」正对打架，改「工具经 MCP 桥」；未授权/
    // 缺席态维持原文。判定源 = agyBridgeStore 既有状态面（本处直接 seed，不接 IPC）。

    it('U7: bridge-authorized state swaps the CLI option badge to the via-bridge copy; unauthorized keeps the no-tools copy', () => {
      const cliKey: ApiKeyEntry = {
        id: 'key_cli',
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

      // 未授权（store 缺席 = 默认）：原文徽标。
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({ keys: [baseKey, cliKey] })}
          setModelConfig={setModelConfig}
        />,
      );
      const draftSelect = slotSelect('settings.taskSlotWriterDraft') as HTMLSelectElement;
      const cliOption = Array.from(draftSelect.options).find(
        (o) => o.value === 'key_cli::gemini-3.8-pro-high',
      );
      expect(cliOption?.textContent).toBe(
        'Antigravity - Gemini 3.8 Pro (High) · settings.cliNoToolsBadge',
      );
      cleanup();

      // 桥已授权（status.state = 'ok'）：徽标翻「工具经 MCP 桥」。
      useAgyBridgeStore.setState({
        status: {
          state: 'ok',
          conflicts: [],
          consent: 'allowed',
          homeRoot: 'C:/u/.orison/agy-bridge/home',
          consentFilePath: 'C:/u/.orison/agy-bridge/consent.json',
        },
      });
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({ keys: [baseKey, cliKey] })}
          setModelConfig={setModelConfig}
        />,
      );
      const draftSelect2 = slotSelect('settings.taskSlotWriterDraft') as HTMLSelectElement;
      const cliOption2 = Array.from(draftSelect2.options).find(
        (o) => o.value === 'key_cli::gemini-3.8-pro-high',
      );
      expect(cliOption2?.textContent).toBe(
        'Antigravity - Gemini 3.8 Pro (High) · settings.cliBridgeToolsBadge',
      );
      // HTTP 形态不受桥授权态影响（徽标只挂 CLI 模型）。
      const httpOption2 = Array.from(draftSelect2.options).find(
        (o) => o.value === 'key_001::gpt-4o',
      );
      expect(httpOption2?.textContent).toBe('GPT-4o - GPT-4o Omni');
    });
  });

  // ── thinking adapters task（S5，design §3.1）：档位思考策略选择器 ──
  // 模型能力轴经 renderer 直读 registry（resolveModelInfo + THINKING_PROFILES）：
  // 无档案模型控件隐藏；offLegal=false「关」灰置；gemini 仅 auto + 透传未确证说明；
  // 自定义值经 validateCustom 校验，非法不落盘不发送（PRD 验收 1/3）。
  describe('thinking policy controls (thinking adapters task)', () => {
    const mixedKey: ApiKeyEntry = {
      id: 'key_multi',
      name: 'Mixed',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      models: [
        { id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true },
        { id: 'glm-5.3', alias: 'GLM 5.3', capability: 'text', enabled: true },
        { id: 'glm-5.2', alias: 'GLM 5.2', capability: 'text', enabled: true },
        { id: 'glm-4.7', alias: 'GLM 4.7', capability: 'text', enabled: true },
        { id: 'deepseek-v4', alias: 'DeepSeek', capability: 'text', enabled: true },
        { id: 'gemini-3-pro', alias: 'Gemini 3 Pro', capability: 'text', enabled: true },
        { id: 'claude-opus-4-5', alias: 'Claude Opus 4.5', capability: 'text', enabled: true },
        { id: 'o3', alias: 'o3', capability: 'text', enabled: true },
      ],
    };
    // CR-006：claude 族也在 openai 兼容 key 上挂一份（中转场景）——同模型挂对/挂错
    // 协议的对照面；协议正确的指派走 key_anthropic。
    const anthropicKey: ApiKeyEntry = {
      id: 'key_anthropic',
      name: 'Anthropic relay',
      protocol: 'anthropic-compatible',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-test',
      models: [
        { id: 'claude-opus-4-5', alias: 'Claude Opus 4.5', capability: 'text', enabled: true },
      ],
    };

    function buildMixedConfig(taskModels: ModelConfig['taskModels']): ModelConfig {
      return { keys: [mixedKey, anthropicKey], taskModels };
    }

    function slotRow(labelKey: string): HTMLElement {
      const select = slotSelect(labelKey);
      return select.closest('.model-task-slot') as HTMLElement;
    }

    function thinkingSelect(row: HTMLElement): HTMLSelectElement {
      return within(row).getByLabelText('settings.thinkingLevel') as HTMLSelectElement;
    }

    /**
     * 状态回环 harness：真 store 里 setModelConfig 会更新 modelConfig prop、组件
     * 受控重渲染。vi.fn() 死 mock 不回写，select 值回弹 auto——「重选同档 no-op /
     * 回 auto 清策略 / 自定义值回显」这类写后读交互必须走真实回环。
     */
    function renderStateful(initial: ModelConfig) {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      function Harness() {
        const [config, setConfig] = useState<ModelConfig>(initial);
        return (
          <AgentSettingsPage
            t={tFake}
            modelConfig={config}
            setModelConfig={(next) => {
              setModelConfig(next);
              setConfig(next);
              return Promise.resolve();
            }}
          />
        );
      }
      renderPage(<Harness />);
      return { setModelConfig };
    }

    it('无思考档案的模型 / Auto 档：思考控件整行隐藏', () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      // 未指派（Auto 档）——全局无控件。
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig(undefined)}
          setModelConfig={setModelConfig}
        />,
      );
      expect(screen.queryByLabelText('settings.thinkingLevel')).toBeNull();

      // 指派了无档案模型（gpt-4o 无 registry thinking 条目）——该档行内无控件。
      cleanup();
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({ dialogue: { keyId: 'key_multi', modelId: 'gpt-4o' } })}
          setModelConfig={setModelConfig}
        />,
      );
      expect(
        within(slotRow('settings.taskSlotDialogue')).queryByLabelText('settings.thinkingLevel'),
      ).toBeNull();
    });

    it('offLegal=false（glm-5.3 强制思考）：「关」灰置带原因，选项 = auto + levels + 自定义', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({ dialogue: { keyId: 'key_multi', modelId: 'glm-5.3' } })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      const select = thinkingSelect(row);
      expect(select.value).toBe('auto');
      const optionValues = Array.from(select.options).map((o) => o.value);
      expect(optionValues).toEqual(['auto', 'off', 'low', 'medium', 'high', 'max', 'custom']);
      const offOption = Array.from(select.options).find((o) => o.value === 'off')!;
      expect(offOption.disabled).toBe(true);
      expect(offOption.title).toBe('settings.thinkingForcedReason');
      // 外显形态徽标（reasoning-field → 返回思考内容）+ 输出上限（默认顶满）。
      expect(row.textContent).toContain('settings.thinkingExternalReturns');
      expect(row.textContent).toContain('settings.thinkingOutputLimit');
    });

    it('offLegal=true（glm-5.2 动态可关）：「关」可选', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({ dialogue: { keyId: 'key_multi', modelId: 'glm-5.2' } })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const select = thinkingSelect(slotRow('settings.taskSlotDialogue'));
      expect(Array.from(select.options).find((o) => o.value === 'off')!.disabled).toBe(false);
    });

    it('gemini：levels 为空 → 仅 auto + 透传未确证说明；无外显徽标（unknown）但有输出上限', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_multi', modelId: 'gemini-3-pro' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      const select = thinkingSelect(row);
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['auto']);
      expect(within(row).getByText('settings.thinkingPassthroughUnverified')).toBeInTheDocument();
      expect(row.textContent).not.toContain('settings.thinkingExternalReturns');
      expect(row.textContent).not.toContain('settings.thinkingExternalNone');
      expect(row.textContent).toContain('settings.thinkingOutputLimit');
    });

    it('外显形态 none（o 系）：标「不返回思考内容」', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({ dialogue: { keyId: 'key_multi', modelId: 'o3' } })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      expect(row.textContent).toContain('settings.thinkingExternalNone');
      expect(row.textContent).not.toContain('settings.thinkingExternalReturns');
    });

    it('选统一档落 thinking 字段；回 auto 清策略位；重复选择不写', async () => {
      const { setModelConfig } = renderStateful(
        buildMixedConfig({ 'writer-draft': { keyId: 'key_multi', modelId: 'glm-5.2' } }),
      );
      const row = slotRow('settings.taskSlotWriterDraft');
      await userEvent.selectOptions(thinkingSelect(row), 'high');
      expect(setModelConfig).toHaveBeenCalledTimes(1);
      expect((setModelConfig.mock.calls[0][0] as ModelConfig).taskModels).toEqual({
        'writer-draft': { keyId: 'key_multi', modelId: 'glm-5.2', thinking: 'high' },
      });
      // 回环后 select 显示 high；重选同档 no-op（无 change 事件）。
      expect(thinkingSelect(row).value).toBe('high');
      await userEvent.selectOptions(thinkingSelect(row), 'high');
      expect(setModelConfig).toHaveBeenCalledTimes(1);

      // 回 auto：payload 只剩 ref（thinking/thinkingCustom 全清）。
      await userEvent.selectOptions(thinkingSelect(row), 'auto');
      expect(setModelConfig).toHaveBeenCalledTimes(2);
      expect((setModelConfig.mock.calls[1][0] as ModelConfig).taskModels).toEqual({
        'writer-draft': { keyId: 'key_multi', modelId: 'glm-5.2' },
      });
      expect(thinkingSelect(row).value).toBe('auto');
    });

    it('已存策略回显（含 custom 草稿值）；无效存量不标红', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_multi', modelId: 'deepseek-v4', thinkingCustom: 'xhigh' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      expect(thinkingSelect(row).value).toBe('custom');
      const input = within(row).getByLabelText('settings.thinkingCustomLabel') as HTMLInputElement;
      expect(input.value).toBe('xhigh');
      expect(within(row).queryByText('settings.thinkingCustomInvalid')).toBeNull();
      // enum 型 datalist 建议清单挂上（校验同源 customEnumValues）。
      const datalist = document.getElementById('thinking-custom-options-dialogue');
      expect(datalist).toBeTruthy();
      expect(datalist!.querySelectorAll('option').length).toBeGreaterThan(0);
    });

    it('enum 自定义：非法值不落盘（标红提示），合法厂商档名才保存', async () => {
      const { setModelConfig } = renderStateful(
        buildMixedConfig({ dialogue: { keyId: 'key_multi', modelId: 'deepseek-v4' } }),
      );
      const row = slotRow('settings.taskSlotDialogue');
      await userEvent.selectOptions(thinkingSelect(row), 'custom');
      const input = within(row).getByLabelText('settings.thinkingCustomLabel');
      expect(setModelConfig).not.toHaveBeenCalled();

      await userEvent.type(input, 'bogus');
      expect(setModelConfig).not.toHaveBeenCalled();
      expect(within(row).getByText('settings.thinkingCustomInvalid')).toBeInTheDocument();

      await userEvent.clear(input);
      await userEvent.type(input, 'xhigh');
      expect(setModelConfig).toHaveBeenCalledTimes(1);
      expect((setModelConfig.mock.calls[0][0] as ModelConfig).taskModels).toEqual({
        dialogue: { keyId: 'key_multi', modelId: 'deepseek-v4', thinkingCustom: 'xhigh' },
      });
      // 落盘后 select 仍停在 custom，输入回显已存值。
      expect(thinkingSelect(row).value).toBe('custom');
      expect(
        (within(row).getByLabelText('settings.thinkingCustomLabel') as HTMLInputElement).value,
      ).toBe('xhigh');
    });

    it('numeric 自定义：区间外数值拒收，区间内落 thinkingCustom 数字串', async () => {
      const { setModelConfig } = renderStateful(
        buildMixedConfig({ extraction: { keyId: 'key_anthropic', modelId: 'claude-opus-4-5' } }),
      );
      const row = slotRow('settings.taskSlotExtraction');
      await userEvent.selectOptions(thinkingSelect(row), 'custom');
      const input = within(row).getByLabelText('settings.thinkingCustomLabel') as HTMLInputElement;
      expect(input.type).toBe('number');
      // 未非法时展示数值区间提示。
      expect(within(row).getByText('settings.thinkingCustomNumericHint')).toBeInTheDocument();

      await userEvent.type(input, '500'); // < 1024 → 拒收
      expect(setModelConfig).not.toHaveBeenCalled();
      expect(within(row).getByText('settings.thinkingCustomInvalid')).toBeInTheDocument();

      await userEvent.clear(input);
      await userEvent.type(input, '8192');
      expect(setModelConfig).toHaveBeenCalledTimes(1);
      expect((setModelConfig.mock.calls[0][0] as ModelConfig).taskModels).toEqual({
        extraction: { keyId: 'key_anthropic', modelId: 'claude-opus-4-5', thinkingCustom: '8192' },
      });
    });

    it('换模型重置思考策略为 auto（策略合法性按模型，不留旧模型非法组合）', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_multi', modelId: 'glm-5.2', thinking: 'high' },
          })}
          setModelConfig={setModelConfig}
        />,
      );
      await userEvent.selectOptions(slotSelect('settings.taskSlotDialogue'), 'key_multi::gpt-4o');
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.taskModels).toEqual({ dialogue: { keyId: 'key_multi', modelId: 'gpt-4o' } });
    });

    // ── CR-006（UI 半）：kind × protocol 组合过滤——挂错协议时档位整组不可注入 ──

    it('CR-006: claude kind 挂 openai-compatible key → 仅 auto + 协议路径说明', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_multi', modelId: 'claude-opus-4-5' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      const select = thinkingSelect(row);
      // 档位（含自定义）整组不渲染——非法组合不可选，只有 auto 可发。
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['auto']);
      expect(within(row).getByText('settings.thinkingProtocolUnsupported')).toBeInTheDocument();
      // 不可注入的是协议路径——外显形态等模型元信息照常展示（claude-budget 无
      // limits 数据，输出上限一行本就不出）。
      expect(row.textContent).toContain('settings.thinkingExternalReturns');
    });

    it('CR-006: glm kind 挂 anthropic-compatible key → 同款拦截', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_anthropic', modelId: 'glm-5.2' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      expect(Array.from(thinkingSelect(row).options).map((o) => o.value)).toEqual(['auto']);
      expect(within(row).getByText('settings.thinkingProtocolUnsupported')).toBeInTheDocument();
    });

    it('CR-006: 协议正确（claude on anthropic）与双路径（deepseek on anthropic）→ 全选项', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_anthropic', modelId: 'claude-opus-4-5' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const claudeSelect = thinkingSelect(slotRow('settings.taskSlotDialogue'));
      expect(Array.from(claudeSelect.options).map((o) => o.value)).toEqual([
        'auto',
        'off',
        'low',
        'medium',
        'high',
        'max',
        'custom',
      ]);
      expect(
        within(slotRow('settings.taskSlotDialogue')).queryByText(
          'settings.thinkingProtocolUnsupported',
        ),
      ).toBeNull();

      cleanup();
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_anthropic', modelId: 'deepseek-v4' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const deepseekSelect = thinkingSelect(slotRow('settings.taskSlotDialogue'));
      expect(Array.from(deepseekSelect.options).map((o) => o.value)).toEqual([
        'auto',
        'off',
        'low',
        'medium',
        'high',
        'max',
        'custom',
      ]);
    });

    it('CR-006: 档位为空的 gemini 不进协议拦截——仍走透传未确证说明（两路径原因不同）', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_anthropic', modelId: 'gemini-3-pro' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      expect(Array.from(thinkingSelect(row).options).map((o) => o.value)).toEqual(['auto']);
      expect(within(row).getByText('settings.thinkingPassthroughUnverified')).toBeInTheDocument();
      expect(within(row).queryByText('settings.thinkingProtocolUnsupported')).toBeNull();
    });

    // ── CR-016（UI 半）：存量非法组合回显兜底（读侧丢键后的防御纵深） ──

    it('CR-016: 存量 off 挂强制思考模型 → select 回显 auto（不停在灰置项）+ 一次性提示', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_multi', modelId: 'glm-5.3', thinking: 'off' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      const select = thinkingSelect(row);
      expect(select.value).toBe('auto');
      expect(within(row).getByText('settings.thinkingStoredPolicyDropped')).toBeInTheDocument();
      // 「关」仍灰置（offLegal=false 的能力事实不变）。
      expect(Array.from(select.options).find((o) => o.value === 'off')!.disabled).toBe(true);
    });

    it('CR-016: customHint:none 模型的存量 custom → 回显 auto，不出「自定义」面', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildMixedConfig({
            dialogue: { keyId: 'key_multi', modelId: 'glm-4.7', thinkingCustom: '8192' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const row = slotRow('settings.taskSlotDialogue');
      const select = thinkingSelect(row);
      expect(select.value).toBe('auto');
      // 无 custom option、无自定义输入框、无「自定义…」标签——只有 auto 可见。
      expect(Array.from(select.options).map((o) => o.value)).toEqual([
        'auto',
        'off',
        'low',
        'medium',
        'high',
        'max',
      ]);
      expect(within(row).queryByLabelText('settings.thinkingCustomLabel')).toBeNull();
      expect(within(row).getByText('settings.thinkingStoredPolicyDropped')).toBeInTheDocument();
    });
  });

  // dogfood 2026-08-21（#40/#41）：KB sidecar 指派选择器（向量/重排）。
  describe('sidecar designation pickers (embedding / rerank)', () => {
    it('renders both pickers; rerank defaults to Auto and persists a parsed ref on select', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
      );

      const embed = screen.getByLabelText('settings.embeddingModel') as HTMLSelectElement;
      const rerank = screen.getByLabelText('settings.rerankModel') as HTMLSelectElement;
      expect(embed.value).toBe('');
      expect(rerank.value).toBe('');

      await userEvent.selectOptions(rerank, 'key_001::gpt-4o');
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.rerankModel).toEqual({ keyId: 'key_001', modelId: 'gpt-4o' });
      // 其余配置原样随行。
      expect(arg.keys).toHaveLength(1);
    });

    it('reflects an existing designation and clears it back to Auto', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({
            embeddingModel: { keyId: 'key_001', modelId: 'gpt-4o' },
            rerankModel: { keyId: 'key_001', modelId: 'gpt-4o' },
          })}
          setModelConfig={setModelConfig}
        />,
      );

      const embed = screen.getByLabelText('settings.embeddingModel') as HTMLSelectElement;
      const rerank = screen.getByLabelText('settings.rerankModel') as HTMLSelectElement;
      expect(embed.value).toBe('key_001::gpt-4o');
      expect(rerank.value).toBe('key_001::gpt-4o');

      await userEvent.selectOptions(rerank, '');
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.rerankModel).toBeUndefined();
      // 只动 rerank，embedding 指派不受牵连。
      expect(arg.embeddingModel).toEqual({ keyId: 'key_001', modelId: 'gpt-4o' });
    });

    // ── CR-006: dangling designation lifecycle（出生即带 + embedding 回填） ──

    it('CR-006: stale rerank designation renders an explicit stale option, not a fake Auto; still clearable', async () => {
      const setModelConfig = vi.fn().mockResolvedValue(undefined);
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({
            rerankModel: { keyId: 'key_001', modelId: 'bge-reranker-x' },
          })}
          setModelConfig={setModelConfig}
        />,
      );

      const rerank = screen.getByLabelText('settings.rerankModel') as HTMLSelectElement;
      // 显示脏 ref 本身——不是伪装成「自动」的空值。
      expect(rerank.value).toBe('key_001::bge-reranker-x');
      expect(
        screen.getByText('settings.taskModelStale: key_001 / bge-reranker-x'),
      ).toBeInTheDocument();

      await userEvent.selectOptions(rerank, '');
      const arg = setModelConfig.mock.calls[0][0] as ModelConfig;
      expect(arg.rerankModel).toBeUndefined();
    });

    it('CR-006: stale embedding designation renders an explicit stale option（回填同款缺陷）', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={buildConfig({
            embeddingModel: { keyId: 'key_001', modelId: 'gpt-4o-mini' },
          })}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );

      const embed = screen.getByLabelText('settings.embeddingModel') as HTMLSelectElement;
      expect(embed.value).toBe('key_001::gpt-4o-mini');
      expect(
        screen.getByText('settings.taskModelStale: key_001 / gpt-4o-mini'),
      ).toBeInTheDocument();
    });

    it('CR-006: picker survives an empty key list while a designation dangles', () => {
      renderPage(
        <AgentSettingsPage
          t={tFake}
          modelConfig={{ keys: [], embeddingModel: { keyId: 'key_001', modelId: 'gpt-4o' } }}
          setModelConfig={vi.fn().mockResolvedValue(undefined)}
        />,
      );

      // 段不随 key 清空而消失——悬空指派可见、可清除。
      const embed = screen.getByLabelText('settings.embeddingModel') as HTMLSelectElement;
      expect(embed.value).toBe('key_001::gpt-4o');
      expect(screen.getByText('settings.taskModelStale: key_001 / gpt-4o')).toBeInTheDocument();
    });
  });

  it('dogfood #43：原「补丁模式」死开关已退役——页面不再渲染补丁模式 UI', () => {
    renderPage(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByText('settings.agentPatchMode')).toBeNull();
    expect(screen.queryByText('settings.patchModeSuggest')).toBeNull();
    expect(screen.queryByText('settings.patchModeAuto')).toBeNull();
  });
});

/** 插值可见的 fake t（`key|{vars}`）——预设卡「当前：{name}」等需要断言插值内容。 */
const tVars = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}|${JSON.stringify(vars)}` : key;

// ── C3.2 W2 多套预设 → W9「预设」卡（当前 + 切换到… + 另存为… + 管理菜单）──
describe('AgentSettingsPage 预设卡（C3.2 W2 / W9）', () => {
  const PRESETS = [
    { name: 'cloud-quality', slotCount: 10, hasFallbacks: true },
    { name: 'all-localhost', slotCount: 3, hasFallbacks: false },
  ];

  function mockBridge(overrides: Partial<Record<string, unknown>> = {}) {
    (window as any).closureDesktop = {
      settings: {
        listTaskPresets: vi.fn().mockResolvedValue(PRESETS),
        saveTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
        applyTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
        deleteTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
        ...overrides,
        ...((overrides?.settings as Record<string, unknown> | undefined) ?? {}),
      },
    };
    return (window as any).closureDesktop;
  }

  /** 预设清单落地后「切换到…」下拉才可用。 */
  async function presetSwitch(): Promise<HTMLSelectElement> {
    const select = screen.getByRole('combobox', {
      name: 'modelRoles.presetSwitchLabel',
    }) as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());
    return select;
  }

  async function openSaveAs() {
    await userEvent.click(screen.getByRole('button', { name: 'modelRoles.presetSaveAs' }));
  }

  afterEach(() => {
    delete (window as any).closureDesktop;
  });

  it('无 activePreset 时显示「自定义」；有则显示预设名', () => {
    mockBridge();
    const reload = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <AgentSettingsPage
        t={tVars}
        modelConfig={buildConfig({ activePreset: undefined })}
        setModelConfig={vi.fn()}
        reloadConfig={reload}
      />,
    );
    expect(screen.getByText(/modelRoles\.presetCurrent/).textContent).toContain(
      'modelRoles.presetCustom',
    );

    rerender(
      <AgentSettingsPage
        t={tVars}
        modelConfig={buildConfig({ activePreset: 'cloud-quality' })}
        setModelConfig={vi.fn()}
        reloadConfig={reload}
      />,
    );
    expect(screen.getByText(/modelRoles\.presetCurrent/).textContent).toContain('cloud-quality');
  });

  it('挂载时拉取预设清单；「切换到…」选中即调 applyTaskPreset 并经 reloadConfig 重读（不走 setModelConfig 回写）', async () => {
    const bridge = mockBridge();
    const reload = vi.fn().mockResolvedValue(undefined);
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={setModelConfig}
        reloadConfig={reload}
      />,
    );

    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalled());
    const select = await presetSwitch();
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      '',
      'cloud-quality',
      'all-localhost',
    ]);
    await userEvent.selectOptions(select, 'cloud-quality');

    await waitFor(() =>
      expect(bridge.settings.applyTaskPreset).toHaveBeenCalledWith({ name: 'cloud-quality' }),
    );
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(setModelConfig).not.toHaveBeenCalled();
    // 选中即应用，下拉回到占位「切换到…」。
    expect(select.value).toBe('');
  });

  it('apply 返回类型化错误时显示对应提示，不触发重读', async () => {
    const bridge = mockBridge({
      applyTaskPreset: vi.fn().mockResolvedValue({ ok: false, error: 'not-found' }),
    });
    const reload = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn()}
        reloadConfig={reload}
      />,
    );

    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalled());
    await userEvent.selectOptions(await presetSwitch(), 'cloud-quality');

    expect(await screen.findByText('settings.presetNotFound')).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it('「另存为…」展开内联输入；保存把名称交给 saveTaskPreset；类型化错误显提示', async () => {
    const bridge = mockBridge({
      saveTaskPreset: vi.fn().mockResolvedValue({ ok: false, error: 'invalid-name' }),
    });
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn()}
        reloadConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalled());
    // 收起时没有名称输入框。
    expect(screen.queryByPlaceholderText('settings.presetNamePlaceholder')).toBeNull();
    await openSaveAs();
    expect(screen.getByRole('textbox', { name: 'modelRoles.presetNameLabel' })).toBeInTheDocument();
    await userEvent.type(
      screen.getByPlaceholderText('settings.presetNamePlaceholder'),
      'my-preset',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.presetSaveAction' }));

    await waitFor(() =>
      expect(bridge.settings.saveTaskPreset).toHaveBeenCalledWith({ name: 'my-preset' }),
    );
    expect(screen.getByText('settings.presetInvalidName')).toBeInTheDocument();
  });

  it('保存成功后收起内联输入并刷新清单', async () => {
    const bridge = mockBridge();
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn()}
        reloadConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalledTimes(1));
    await openSaveAs();
    await userEvent.type(
      screen.getByPlaceholderText('settings.presetNamePlaceholder'),
      'fresh-one',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.presetSaveAction' }));

    await waitFor(() =>
      expect(bridge.settings.saveTaskPreset).toHaveBeenCalledWith({ name: 'fresh-one' }),
    );
    await waitFor(() =>
      expect(screen.queryByPlaceholderText('settings.presetNamePlaceholder')).toBeNull(),
    );
    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalledTimes(2));
  });

  it('同名覆盖走两段式确认：第一次点只亮确认文案，第二次才落 saveTaskPreset', async () => {
    const bridge = mockBridge();
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn()}
        reloadConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await presetSwitch();
    await openSaveAs();
    await userEvent.type(
      screen.getByPlaceholderText('settings.presetNamePlaceholder'),
      'cloud-quality',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.presetSaveAction' }));

    expect(bridge.settings.saveTaskPreset).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'settings.presetOverwriteConfirm' }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'settings.presetOverwriteConfirm' }));
    await waitFor(() =>
      expect(bridge.settings.saveTaskPreset).toHaveBeenCalledWith({ name: 'cloud-quality' }),
    );
  });

  it('CR-4: 重名检查大小写不敏感——NTFS 大小写不敏感，覆盖确认不可绕过', async () => {
    const bridge = mockBridge();
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn()}
        reloadConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await presetSwitch();
    await openSaveAs();
    await userEvent.type(
      screen.getByPlaceholderText('settings.presetNamePlaceholder'),
      'CLOUD-QUALITY',
    );
    await userEvent.click(screen.getByRole('button', { name: 'settings.presetSaveAction' }));

    expect(bridge.settings.saveTaskPreset).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'settings.presetOverwriteConfirm' }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'settings.presetOverwriteConfirm' }));
    await waitFor(() =>
      expect(bridge.settings.saveTaskPreset).toHaveBeenCalledWith({ name: 'CLOUD-QUALITY' }),
    );
  });

  it('CR-15: 未传 reloadConfig 时经 store 兜底刷新（bridge.loadModelConfig 被调）', async () => {
    const bridge = mockBridge({
      loadModelConfig: vi.fn().mockResolvedValue(buildConfig({ activePreset: 'cloud-quality' })),
    });
    render(<AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={vi.fn()} />);

    await userEvent.selectOptions(await presetSwitch(), 'cloud-quality');

    await waitFor(() =>
      expect(bridge.settings.applyTaskPreset).toHaveBeenCalledWith({ name: 'cloud-quality' }),
    );
    await waitFor(() => expect(bridge.settings.loadModelConfig).toHaveBeenCalled());
  });

  it('「管理」菜单列出预设，删除走确认框；删的是活动档时触发重读', async () => {
    const bridge = mockBridge();
    const reload = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentSettingsPage
        t={tVars}
        modelConfig={buildConfig({ activePreset: 'cloud-quality' })}
        setModelConfig={vi.fn()}
        reloadConfig={reload}
      />,
    );

    const manage = screen.getByRole('button', { name: 'modelRoles.presetManage' });
    await waitFor(() => expect(manage).not.toBeDisabled());
    await userEvent.click(manage);
    const items = await screen.findAllByRole('menuitem');
    expect(items).toHaveLength(2);
    // 活动档带「（当前）」标记。
    expect(items[0]!.textContent).toContain('cloud-quality');
    expect(items[0]!.textContent).toContain('modelRoles.presetActiveMark');
    await userEvent.click(items[0]!);

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/settings\.presetDeleteConfirmTitle/)).toBeInTheDocument();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'settings.presetDeleteConfirmAction' }),
    );

    await waitFor(() =>
      expect(bridge.settings.deleteTaskPreset).toHaveBeenCalledWith({ name: 'cloud-quality' }),
    );
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it('没有预设时切换下拉与管理菜单都禁用', async () => {
    const bridge = mockBridge({ listTaskPresets: vi.fn().mockResolvedValue([]) });
    render(<AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={vi.fn()} />);
    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalled());
    expect(screen.getByRole('combobox', { name: 'modelRoles.presetSwitchLabel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'modelRoles.presetManage' })).toBeDisabled();
    expect(screen.getByRole('option', { name: 'modelRoles.presetEmpty' })).toBeInTheDocument();
  });
});

// ── W9（design §14.3）：页面结构——环节展开卡 / 细分审核档 / 检索与识图 / 保存失败回滚 ──
describe('AgentSettingsPage W9 页面结构', () => {
  afterEach(() => {
    delete (window as any).closureDesktop;
    useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
    useToastStore.setState({ toasts: [] });
  });

  it('环节 = SettingsExpander：头部带模型下拉，默认收起；未指定模型时展开区只有一行提示', async () => {
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const select = slotSelect('settings.taskSlotDialogue');
    const row = select.closest('.model-task-slot') as HTMLElement;
    expect(row).toHaveClass('closure-settings-expander');
    // 一句说明在头部。
    expect(within(row).getByText('modelRoles.slotDesc.dialogue')).toBeInTheDocument();
    const toggle = within(row).getByRole('button', { name: 'settings.taskSlotDialogue' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(row).queryByText('modelRoles.slotNeedsModel')).toBeNull();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(row).getByText('modelRoles.slotNeedsModel')).toBeInTheDocument();
    // 未指定模型：没有思考控件，也没有回退链。
    expect(within(row).queryByLabelText('settings.thinkingLevel')).toBeNull();
    expect(within(row).queryByText('settings.fallbackChain')).toBeNull();
  });

  it('三段小标题按「对话与规划 → 写作 → 审核」排列，环节归属正确', () => {
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig()}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const group = screen.getByRole('region', { name: 'modelRoles.writingTitle' });
    const headings = Array.from(group.querySelectorAll('.model-roles-subheading')).map(
      (h) => h.textContent,
    );
    expect(headings).toEqual([
      'modelRoles.sectionDialogue',
      'modelRoles.sectionWriting',
      'modelRoles.sectionReview',
    ]);
    const slotOrder = Array.from(group.querySelectorAll<HTMLElement>('.model-task-slot')).map(
      (el) => el.dataset.slot,
    );
    // 细档收起时不在 DOM 中。
    expect(slotOrder).toEqual([
      'dialogue',
      'dispatch',
      'writer-selfcheck',
      'writer-draft',
      'extraction',
      'review-judge',
    ]);
  });

  it('四个细审核档收在默认收起的「细分审核档」里；展开后可指派，并显示已单独指定数', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <AgentSettingsPage t={tVars} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    expect(screen.queryByRole('combobox', { name: 'settings.taskSlotPlanReview' })).toBeNull();
    expect(screen.getByText('modelRoles.reviewFineDescription')).toBeInTheDocument();
    expect(screen.queryByText(/modelRoles\.reviewFineCount/)).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'modelRoles.reviewFineTitle' }));
    for (const key of [
      'settings.taskSlotPlanReview',
      'settings.taskSlotMultiReview',
      'settings.taskSlotRouteJudge',
      'settings.taskSlotRevisionGuard',
    ]) {
      expect(slotSelect(key).value).toBe('');
    }
    await userEvent.selectOptions(slotSelect('settings.taskSlotRouteJudge'), 'key_001::gpt-4o');
    expect((setModelConfig.mock.calls[0][0] as ModelConfig).taskModels).toEqual({
      'route-judge': { keyId: 'key_001', modelId: 'gpt-4o' },
    });

    rerender(
      <AgentSettingsPage
        t={tVars}
        modelConfig={buildConfig({
          taskModels: { 'route-judge': { keyId: 'key_001', modelId: 'gpt-4o' } },
        })}
        setModelConfig={setModelConfig}
      />,
    );
    expect(screen.getByText(/modelRoles\.reviewFineCount/).textContent).toContain('"n":1');
  });

  it('收起态头部摘要：思考档与回退数', () => {
    render(
      <AgentSettingsPage
        t={tVars}
        modelConfig={{
          keys: [
            {
              ...baseKey,
              models: [
                ...baseKey.models,
                { id: 'glm-5.2', alias: 'GLM 5.2', capability: 'text', enabled: true },
              ],
            },
          ],
          taskModels: {
            'writer-draft': {
              keyId: 'key_001',
              modelId: 'glm-5.2',
              thinking: 'high',
              fallbacks: [{ keyId: 'key_001', modelId: 'gpt-4o' }],
            },
          },
        }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const row = slotSelect('settings.taskSlotWriterDraft').closest(
      '.model-task-slot',
    ) as HTMLElement;
    const summary = row.querySelector('.model-roles-slot-summary')!;
    expect(summary.textContent).toContain(
      'modelRoles.summaryThinking|{"level":"settings.thinkingHigh"}',
    );
    expect(summary.textContent).toContain('modelRoles.summaryFallbacks|{"n":1}');
  });

  it('向量 / 重排下拉按能力分组：匹配能力的在前，其余在「其他已启用模型」组', () => {
    const embedKey: ApiKeyEntry = {
      ...baseKey,
      id: 'key_emb',
      name: 'Embed host',
      models: [
        { id: 'bge-m3', alias: 'BGE M3', capability: 'embedding', enabled: true },
        { id: 'bge-reranker-v2', alias: 'BGE Reranker', capability: 'rerank', enabled: true },
      ],
    };
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={buildConfig({ keys: [baseKey, embedKey] })}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const embed = screen.getByLabelText('settings.embeddingModel') as HTMLSelectElement;
    const groups = Array.from(embed.querySelectorAll('optgroup')).map((g) => ({
      label: g.label,
      values: Array.from(g.querySelectorAll('option')).map((o) => o.value),
    }));
    expect(groups).toEqual([
      { label: 'Embed host', values: ['key_emb::bge-m3'] },
      {
        label: 'modelRoles.otherModelsGroup',
        values: ['key_001::gpt-4o', 'key_emb::bge-reranker-v2'],
      },
    ]);
    const rerank = screen.getByLabelText('settings.rerankModel') as HTMLSelectElement;
    expect(rerank.querySelector('optgroup')?.label).toBe('Embed host');
    expect(
      Array.from(rerank.querySelector('optgroup')!.querySelectorAll('option')).map((o) => o.value),
    ).toEqual(['key_emb::bge-reranker-v2']);
  });

  it('更换向量模型先确认：取消保持原值不写；确认才保存', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    const embed = screen.getByLabelText('settings.embeddingModel') as HTMLSelectElement;

    await userEvent.selectOptions(embed, 'key_001::gpt-4o');
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    expect(useConfirmStore.getState().confirmOptions?.message).toBe(
      'modelRoles.embeddingConfirmMessage',
    );
    // 受控下拉：等待确认期间显示的仍是原值。
    expect(embed.value).toBe('');
    useConfirmStore.getState().resolveConfirm(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(setModelConfig).not.toHaveBeenCalled();
    expect(embed.value).toBe('');

    await userEvent.selectOptions(embed, 'key_001::gpt-4o');
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    useConfirmStore.getState().resolveConfirm(true);
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    expect((setModelConfig.mock.calls[0][0] as ModelConfig).embeddingModel).toEqual({
      keyId: 'key_001',
      modelId: 'gpt-4o',
    });
  });

  it('重排模型更换不弹确认，直接保存', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentSettingsPage t={tFake} modelConfig={buildConfig()} setModelConfig={setModelConfig} />,
    );
    await userEvent.selectOptions(screen.getByLabelText('settings.rerankModel'), 'key_001::gpt-4o');
    expect(useConfirmStore.getState().confirmOpen).toBe(false);
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
  });

  it('视觉模型在本页：选中即保存并自动跑一次探针；「测试」按钮重跑；未配置时显示手动模式说明', async () => {
    const canaryProbeVision = vi.fn().mockResolvedValue({ ok: true, answer: '闭' });
    (window as any).closureDesktop = { models: { canaryProbeVision } };
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    const config = buildConfig();
    const { rerender } = render(
      <AgentSettingsPage t={tFake} modelConfig={config} setModelConfig={setModelConfig} />,
    );

    expect(screen.getByText('modelRoles.visionManualNote')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'modelRoles.visionTest' })).toBeDisabled();
    // gpt-4o 带注册表视觉标记 → 排在能力匹配组。
    const vision = screen.getByLabelText('modelRoles.visionModel') as HTMLSelectElement;
    expect(vision.querySelector('optgroup')?.label).toBe('GPT-4o');

    await userEvent.selectOptions(vision, 'key_001::gpt-4o');
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    const saved = setModelConfig.mock.calls[0][0] as ModelConfig;
    expect(saved.visionModel).toEqual({ keyId: 'key_001', modelId: 'gpt-4o' });
    expect(saved.keys).toBe(config.keys);
    await waitFor(() =>
      expect(canaryProbeVision).toHaveBeenCalledWith({ keyId: 'key_001', modelId: 'gpt-4o' }),
    );
    expect(await screen.findByText('modelRoles.visionProbeOk')).toBeInTheDocument();
    await waitFor(() =>
      expect(useToastStore.getState().toasts.at(-1)?.message).toBe('modelRoles.visionProbeAutoOk'),
    );

    rerender(<AgentSettingsPage t={tFake} modelConfig={saved} setModelConfig={setModelConfig} />);
    expect(screen.getByText('modelRoles.visionProbeNote')).toBeInTheDocument();
    canaryProbeVision.mockResolvedValueOnce({
      ok: false,
      reason: 'silent-strip',
      message: 'STRIP-WARNING',
    });
    await userEvent.click(screen.getByRole('button', { name: 'modelRoles.visionTest' }));
    expect(await screen.findByText('STRIP-WARNING')).toBeInTheDocument();
    expect(canaryProbeVision).toHaveBeenCalledTimes(2);
  });

  it('保存失败：toast「保存失败，已恢复」并把 store 回滚到保存前；视觉指派失败时不跑探针', async () => {
    const original = buildConfig();
    const saveModelConfig = vi.fn().mockRejectedValue(new Error('schema rejected'));
    const canaryProbeVision = vi.fn();
    (window as any).closureDesktop = {
      settings: { saveModelConfig },
      models: { canaryProbeVision },
    };
    useAppStore.setState({ modelConfig: original });

    function StoreBound() {
      const modelConfig = useAppStore((s) => s.modelConfig);
      const setModelConfig = useAppStore((s) => s.setModelConfig);
      return (
        <AgentSettingsPage t={tFake} modelConfig={modelConfig} setModelConfig={setModelConfig} />
      );
    }
    render(<StoreBound />);

    await userEvent.selectOptions(slotSelect('settings.taskSlotDialogue'), 'key_001::gpt-4o');
    await waitFor(() =>
      expect(useToastStore.getState().toasts.at(-1)?.message).toBe('modelRoles.saveFailedRestored'),
    );
    expect(saveModelConfig).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().modelConfig).toBe(original);
    expect(slotSelect('settings.taskSlotDialogue').value).toBe('');

    useToastStore.setState({ toasts: [] });
    await userEvent.selectOptions(
      screen.getByLabelText('modelRoles.visionModel'),
      'key_001::gpt-4o',
    );
    await waitFor(() =>
      expect(useToastStore.getState().toasts.at(-1)?.message).toBe('modelRoles.saveFailedRestored'),
    );
    expect(useAppStore.getState().modelConfig).toBe(original);
    expect(canaryProbeVision).not.toHaveBeenCalled();
  });

  it('没有供应商时顶部给一行指路', () => {
    render(
      <AgentSettingsPage
        t={tFake}
        modelConfig={{ keys: [] }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByText('modelRoles.noProviderHint')).toBeInTheDocument();
    expect(screen.getByText('settings.taskModelsHint')).toBeInTheDocument();
  });
});
