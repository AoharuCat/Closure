import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ALL_AGES_TRACK_POLICY,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  DEFAULT_R18_TRACK_POLICY,
  modelConfigSaveSchema,
  type ApiKeyEntry,
  type ModelConfig,
} from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { localizeEnhancedGenerationIssue } from '../src/features/model-settings/providerLabels';
import { AgentSettingsPage } from '../src/shared/components/settings/AgentSettingsPage';
import { translate } from '../src/shared/i18n/useI18n';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';

const tZh = (key: string, vars?: Record<string, string | number>): string =>
  translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>): string =>
  translate('en-US', key, vars);

const NEW_SETTINGS_KEYS: Array<{ key: string; vars?: Record<string, string | number> }> = [
  { key: 'settings.capabilityDecision' },
  { key: 'settings.providerTag' },
  { key: 'settings.providerTagDesc' },
  { key: 'settings.providerTagNone' },
  { key: 'settings.providerTagLowModeration' },
  { key: 'settings.providerTagUnmoderated' },
  { key: 'settings.connectionKind' },
  { key: 'settings.connectionKindDesc' },
  { key: 'settings.connectionKindStandard' },
  { key: 'settings.connectionKindDecision' },
  { key: 'settings.decisionConnectionShort' },
  { key: 'settings.decisionBackend' },
  { key: 'settings.decisionBackendDesc' },
  { key: 'settings.decisionBackendGoogle' },
  { key: 'settings.decisionBackendLiquid' },
  { key: 'settings.decisionBackendTypesafe' },
  { key: 'settings.decisionBackendLlama' },
  { key: 'settings.decisionBackendSemif' },
  { key: 'settings.decisionScopeNote' },
  { key: 'settings.decisionSemifExecutable' },
  { key: 'settings.decisionSemifExecutableHint' },
  { key: 'settings.decisionSemifModelPath' },
  { key: 'settings.decisionSemifModelPathHint' },
  { key: 'settings.decisionSemifModelPathPlaceholder' },
  { key: 'settings.decisionEndpoint' },
  { key: 'settings.decisionEndpointHttpsHint' },
  { key: 'settings.decisionEndpointLoopbackHint' },
  { key: 'settings.decisionOptionalApiKey' },
  { key: 'settings.decisionOptionalKeyPlaceholder' },
  { key: 'settings.decisionLoopbackKeyHint' },
  { key: 'settings.decisionLoopbackKeyStoredHint' },
  { key: 'settings.decisionHostedKeyHint' },
  { key: 'settings.decisionAdvancedDesc' },
  { key: 'settings.decisionManualModelTitle' },
  { key: 'settings.decisionManualModelsOnly' },
  { key: 'settings.decisionModelIdLabel' },
  { key: 'settings.decisionModelIdPlaceholder' },
  { key: 'settings.decisionModelAliasLabel' },
  { key: 'settings.decisionModelAliasPlaceholder' },
  { key: 'settings.decisionAddModelAction' },
  { key: 'settings.decisionDuplicateModel', vars: { id: 'gemma-judge' } },
  { key: 'settings.decisionNoModelsHint' },
  { key: 'settings.decisionVisionHint' },
  { key: 'settings.decisionConfigInvalid' },
  { key: 'settings.decisionModelInvalid' },
  { key: 'settings.decisionApiKeyRequired' },
  { key: 'settings.pricingMode' },
  { key: 'settings.pricingModeLegacy' },
  { key: 'settings.pricingModeComponents' },
  { key: 'settings.pricingCurrency' },
  { key: 'settings.pricingCurrencyHint' },
  { key: 'settings.pricingComponentsSection' },
  { key: 'settings.pricingComponentUnit' },
  { key: 'settings.pricingComponentPer' },
  { key: 'settings.pricingComponentAmount' },
  { key: 'settings.pricingComponentAdd' },
  { key: 'settings.pricingComponentRemove' },
  { key: 'settings.pricingComponentsHint' },
  { key: 'settings.pricingUnitInputTokens' },
  { key: 'settings.pricingUnitOutputTokens' },
  { key: 'settings.pricingUnitThinkingTokens' },
  { key: 'settings.pricingUnitCachedInputTokens' },
  { key: 'settings.pricingUnitRequests' },
  { key: 'settings.pricingUnitDecisions' },
  { key: 'settings.modelPricingInvalid', vars: { model: 'gpt-4o' } },
];

const NEW_MODEL_ROLES_KEYS: Array<{ key: string; vars?: Record<string, string | number> }> = [
  { key: 'modelRoles.enhancedGenerationInvalid' },
  { key: 'modelRoles.enhancedTitle' },
  { key: 'modelRoles.enhancedDescription' },
  { key: 'modelRoles.enhancedResetDefault' },
  { key: 'modelRoles.enhancedScopeNote', vars: { rubric: 'closure-content-v1' } },
  { key: 'modelRoles.enhancedValidationPending' },
  { key: 'modelRoles.enhancedDiscardDraft' },
  { key: 'modelRoles.enhancedReadyToSaveHint' },
  { key: 'modelRoles.enhancedTriggersHeading' },
  { key: 'modelRoles.enhancedManualTitle' },
  { key: 'modelRoles.enhancedManualDesc' },
  { key: 'modelRoles.sexAutoTitle' },
  { key: 'modelRoles.sexAutoDesc' },
  { key: 'modelRoles.sexAutoThresholdLabel' },
  { key: 'modelRoles.violenceAutoTitle' },
  { key: 'modelRoles.violenceAutoDesc' },
  { key: 'modelRoles.violenceAutoThresholdLabel' },
  { key: 'modelRoles.sexLevelS0' },
  { key: 'modelRoles.sexLevelS1' },
  { key: 'modelRoles.sexLevelS2' },
  { key: 'modelRoles.sexLevelS3' },
  { key: 'modelRoles.sexLevelS4' },
  { key: 'modelRoles.violenceLevelV0' },
  { key: 'modelRoles.violenceLevelV1' },
  { key: 'modelRoles.violenceLevelV2' },
  { key: 'modelRoles.violenceLevelV3' },
  { key: 'modelRoles.enhancedJudgesHeading' },
  { key: 'modelRoles.enhancedNoDecisionModelsHint' },
  { key: 'modelRoles.judgeRequiredBadge' },
  { key: 'modelRoles.judgeUnassigned' },
  { key: 'modelRoles.evaluatorTitle' },
  { key: 'modelRoles.evaluatorDesc' },
  { key: 'modelRoles.classifierTitle' },
  { key: 'modelRoles.classifierDesc' },
  { key: 'modelRoles.enhancedRoutingHeading' },
  { key: 'modelRoles.taggedRetryTitle' },
  { key: 'modelRoles.taggedRetryDesc' },
  { key: 'modelRoles.noTaggedModelsHint' },
  { key: 'modelRoles.enhancedAddCandidate' },
  { key: 'modelRoles.tvdModelTitle' },
  { key: 'modelRoles.tvdModelDesc' },
  { key: 'modelRoles.tvdModeOriginal' },
  { key: 'modelRoles.tvdModeSpecific' },
  { key: 'modelRoles.tvdModeTagged' },
  { key: 'modelRoles.tvdSpecificModelLabel' },
  { key: 'modelRoles.tvdTaggedIndependentHint' },
  { key: 'modelRoles.tvdCopyFromTaggedRetry' },
  { key: 'modelRoles.issueEvaluatorRequired' },
  { key: 'modelRoles.issueClassifierRequired' },
  { key: 'modelRoles.issueClassifierModelInvalid' },
  { key: 'modelRoles.issueClassifierBackendInvalid' },
  { key: 'modelRoles.issueEvaluatorModelInvalid' },
  { key: 'modelRoles.issueEvaluatorBackendInvalid' },
  { key: 'modelRoles.issueTaggedRetryModelInvalid' },
  { key: 'modelRoles.issueTaggedRetryTagRequired' },
  { key: 'modelRoles.issueTvdModelInvalid' },
  { key: 'modelRoles.issueTvdTagRequired' },
  { key: 'modelRoles.issueDuplicateCandidate' },
  { key: 'modelRoles.issueTaggedRetryEmpty' },
  { key: 'modelRoles.issueTvdTaggedEmpty' },
  { key: 'modelRoles.issueTvdSpecificRequired' },
];

const standardKey: ApiKeyEntry = {
  id: 'key_std',
  name: 'Main OpenAI',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
};

const taggedKeyA: ApiKeyEntry = {
  id: 'key_tag_a',
  name: 'OpenRouter LowMod',
  protocol: 'openai-compatible',
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKey: '',
  providerTag: 'low-moderation',
  models: [{ id: 'glm-5.2', alias: 'GLM 5.2', capability: 'text', enabled: true }],
};

const taggedKeyB: ApiKeyEntry = {
  id: 'key_tag_b',
  name: 'SelfHosted Unmod',
  protocol: 'openai-compatible',
  baseUrl: 'https://llm.example.com/v1',
  apiKey: '',
  providerTag: 'unmoderated',
  models: [{ id: 'deepseek-v4', alias: 'DeepSeek V4', capability: 'text', enabled: true }],
};

const decisionKey: ApiKeyEntry = {
  id: 'key_dec',
  name: 'Gemma Judge',
  protocol: 'openai-compatible',
  apiKey: '',
  decision: {
    backend: 'google-decisions',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
  },
  models: [
    { id: 'gemma-evaluator', alias: 'Gemma Evaluator', capability: 'decision', enabled: true },
    { id: 'gemma-classifier', alias: 'Gemma Classifier', capability: 'decision', enabled: true },
    { id: 'gemma-disabled', alias: 'Disabled Judge', capability: 'decision', enabled: false },
  ],
};

function renderStatefulModelSettings(initial: ModelConfig) {
  const saves: ModelConfig[] = [];
  function Wrapper() {
    const [cfg, setCfg] = useState<ModelConfig>(initial);
    return (
      <ModelSettingsPage
        t={tZh}
        modelConfig={cfg}
        setModelConfig={async (next) => {
          expect(modelConfigSaveSchema.safeParse(next).success).toBe(true);
          saves.push(structuredClone(next));
          setCfg(next);
        }}
      />
    );
  }
  const utils = render(<Wrapper />);
  return { ...utils, saves };
}

function renderStatefulAgentSettings(initial: ModelConfig) {
  const saves: ModelConfig[] = [];
  function Wrapper() {
    const [cfg, setCfg] = useState<ModelConfig>(initial);
    return (
      <AgentSettingsPage
        t={tZh}
        modelConfig={cfg}
        setModelConfig={async (next) => {
          expect(modelConfigSaveSchema.safeParse(next).success).toBe(true);
          saves.push(structuredClone(next));
          setCfg(next);
        }}
      />
    );
  }
  const utils = render(<Wrapper />);
  return { ...utils, saves };
}

async function openProviderByName(name: string) {
  const regex = new RegExp(`^${name}`);
  if (!screen.queryByRole('button', { name: regex })) {
    await userEvent.click(screen.getByRole('button', { name: tZh('settings.chatgpt.advanced') }));
  }
  await userEvent.click(screen.getByRole('button', { name: regex }));
}

describe('Enhanced Generation & Decision & Pricing Settings UI', () => {
  beforeEach(() => {
    useAppStore.setState({ outputEntries: [], appendOutputEntry: vi.fn() } as never);
    useConfirmStore.getState().resolveConfirm(false);
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      models: {
        listRemoteModels: vi.fn().mockResolvedValue([]),
        listCliModels: vi
          .fn()
          .mockResolvedValue({ ok: true, resolvedExecutable: 'agy', models: [] }),
        discoverCliProvider: vi.fn().mockResolvedValue({
          protocol: 'antigravity-cli',
          status: 'ready',
          checkedAt: 1,
          models: [],
        }),
        getCliBridgeConsent: vi.fn().mockResolvedValue({
          protocol: 'antigravity-cli',
          state: 'missing-consent',
          conflicts: [],
        }),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    __resetAgyBridgeStoreForTest();
    useConfirmStore.getState().resolveConfirm(false);
  });

  describe('i18n dictionary parity and issue localization', () => {
    it('resolves every new settings.* and modelRoles.* key in both zh-CN and en-US without raw keys', () => {
      for (const { key, vars } of [...NEW_SETTINGS_KEYS, ...NEW_MODEL_ROLES_KEYS]) {
        const zh = tZh(key, vars);
        const en = tEn(key, vars);
        expect(zh, `zh-CN missing ${key}`).not.toBe(key);
        expect(en, `en-US missing ${key}`).not.toBe(key);
        expect(zh.trim().length).toBeGreaterThan(0);
        expect(en.trim().length).toBeGreaterThan(0);
        expect(zh).not.toMatch(/\{[a-zA-Z]+\}/);
        expect(en).not.toMatch(/\{[a-zA-Z]+\}/);
      }

      // 能力范围语义守卫：覆盖通用受支持生成任务与原始任务要求，不把增强生成窄化为仅写作请求，也不把 TVD 窄化为仅文字改写。
      expect(tZh('modelRoles.enhancedManualDesc')).toContain('生成任务');
      expect(tZh('modelRoles.enhancedManualDesc')).not.toContain('写作生成请求');
      expect(tZh('modelRoles.evaluatorDesc')).toContain('原始任务要求');
      expect(tZh('modelRoles.evaluatorDesc')).not.toContain('写作指令');
      expect(tZh('modelRoles.tvdModelTitle')).not.toContain('改写');
      expect(tZh('modelRoles.tvdModelDesc')).not.toContain('改写');
      expect(tEn('modelRoles.enhancedManualDesc')).toContain('generation tasks');
      expect(tEn('modelRoles.enhancedManualDesc')).not.toContain('writing requests');
      expect(tEn('modelRoles.evaluatorDesc')).toContain('original task requirements');
      expect(tEn('modelRoles.tvdModelDesc')).not.toContain('rewriting');
    });

    it('maps contract enhancedGenerationConfigIssues messages and zod paths to localized copy', () => {
      expect(
        localizeEnhancedGenerationIssue(
          {
            path: ['enhancedGeneration'],
            message: 'evaluator: required while enhanced generation is armed',
          },
          tZh,
        ),
      ).toBe(tZh('modelRoles.issueEvaluatorRequired'));
      expect(
        localizeEnhancedGenerationIssue(
          { path: ['taggedRetry', 'models'], message: 'Too small' },
          tEn,
        ),
      ).toBe(tEn('modelRoles.issueTaggedRetryEmpty'));
      expect(
        localizeEnhancedGenerationIssue(
          { path: ['tvdModel', 'models'], message: 'Too small' },
          tZh,
        ),
      ).toBe(tZh('modelRoles.issueTvdTaggedEmpty'));
    });
  });

  describe('Provider moderation tag (providerTag)', () => {
    it('edits and saves low-moderation, unmoderated, and none without leaking into request config', async () => {
      const { saves } = renderStatefulModelSettings({ keys: [standardKey] });
      await openProviderByName('Main OpenAI');

      expect(screen.getByText(tZh('settings.providerTagDesc'))).toBeInTheDocument();
      const noneRadio = screen.getByRole('radio', { name: tZh('settings.providerTagNone') });
      const lowRadio = screen.getByRole('radio', {
        name: tZh('settings.providerTagLowModeration'),
      });
      const unmodRadio = screen.getByRole('radio', {
        name: tZh('settings.providerTagUnmoderated'),
      });

      expect(noneRadio).toBeChecked();

      await userEvent.click(lowRadio);
      expect(lowRadio).toBeChecked();
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0]!.keys[0]!.providerTag).toBe('low-moderation');

      await userEvent.click(unmodRadio);
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(saves).toHaveLength(2));
      expect(saves[1]!.keys[0]!.providerTag).toBe('unmoderated');

      // 返回供应商列表确认副标题展示用户声明的标签
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.modelConfig') }));
      const card = screen.getByRole('button', { name: /^Main OpenAI/ });
      expect(card.textContent).toContain(tZh('settings.providerTagUnmoderated'));

      // 再次进入切回「不标记」→ providerTag 从保存载荷中移除
      await userEvent.click(card);
      await userEvent.click(screen.getByRole('radio', { name: tZh('settings.providerTagNone') }));
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(saves).toHaveLength(3));
      expect(saves[2]!.keys[0]).not.toHaveProperty('providerTag');
    });
  });

  describe('Dedicated Decision connections (key.decision)', () => {
    it('configures hosted HTTPS, loopback, and semif Decision backends with manual decision models only', async () => {
      const { saves } = renderStatefulModelSettings({ keys: [] });

      await userEvent.click(screen.getByRole('button', { name: tZh('settings.emptyAction') }));
      await userEvent.type(screen.getByLabelText(tZh('settings.profileName')), 'Dedicated Judge');

      // 切换到「专用判定连接（Decision）」
      await userEvent.selectOptions(
        screen.getByLabelText(tZh('settings.connectionKind')),
        'decision',
      );

      // 不适用的常规生成控件必须全部隐藏
      expect(screen.queryByLabelText(tZh('settings.modelProtocol'))).toBeNull();
      expect(screen.queryByLabelText(tZh('settings.baseUrl'))).toBeNull();
      expect(screen.queryByRole('radiogroup', { name: tZh('settings.providerTag') })).toBeNull();
      expect(screen.queryByRole('button', { name: tZh('settings.refreshModels') })).toBeNull();
      expect(screen.queryByRole('button', { name: tZh('settings.fillNovelAiPreset') })).toBeNull();
      expect(screen.getByText(tZh('settings.decisionScopeNote'))).toBeInTheDocument();

      // 展开高级设置：确认无「禁用流式输出」开关
      const advToggle = screen.getByRole('button', { name: tZh('settings.advancedSettings') });
      await userEvent.click(advToggle);
      expect(screen.queryByText(tZh('settings.keyStreamingDisabled'))).toBeNull();

      // 1) google-decisions：必填 https:// 端点 + API 密钥，手动添加判定模型
      await userEvent.type(
        screen.getByLabelText(tZh('settings.decisionEndpoint')),
        'https://generativelanguage.googleapis.com/v1beta/decisions',
      );
      await userEvent.type(
        screen.getByLabelText(tZh('settings.decisionModelIdLabel')),
        'gemma-judge-1',
      );
      await userEvent.type(
        screen.getByLabelText(tZh('settings.decisionModelAliasLabel')),
        'Gemma Judge 1',
      );
      await userEvent.click(
        screen.getByRole('button', { name: tZh('settings.decisionAddModelAction') }),
      );

      // 重复 ID 拦截
      await userEvent.type(
        screen.getByLabelText(tZh('settings.decisionModelIdLabel')),
        'gemma-judge-1',
      );
      await userEvent.click(
        screen.getByRole('button', { name: tZh('settings.decisionAddModelAction') }),
      );
      expect(
        screen.getByText(tZh('settings.decisionDuplicateModel', { id: 'gemma-judge-1' })),
      ).toBeInTheDocument();

      // 展开判定模型卡片：确认不展示随机性（temperature）与 extraBody
      const modelRow = document.querySelector('[data-model-id="gemma-judge-1"]') as HTMLElement;
      expect(modelRow).toBeTruthy();
      fireEvent.click(within(modelRow).getByRole('button', { name: 'Gemma Judge 1' }));
      expect(within(modelRow).queryByLabelText(tZh('settings.modelTemperature'))).toBeNull();
      expect(within(modelRow).queryByLabelText(tZh('settings.modelExtraBody'))).toBeNull();
      expect(
        within(modelRow).getByLabelText(tZh('settings.modelVisionDeclaration')),
      ).toBeInTheDocument();

      // 未填密钥时拦截保存
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      expect(saves).toHaveLength(0);
      expect(screen.getByText(tZh('settings.decisionApiKeyRequired'))).toBeInTheDocument();

      // 填写密钥后保存成功
      await userEvent.type(screen.getByLabelText(tZh('settings.apiKey')), 'sk-decision-secret');
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0]!.keys[0]).toMatchObject({
        name: 'Dedicated Judge',
        protocol: 'openai-compatible',
        apiKey: 'sk-decision-secret',
        decision: {
          backend: 'google-decisions',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        },
        models: [
          { id: 'gemma-judge-1', alias: 'Gemma Judge 1', capability: 'decision', enabled: true },
        ],
      });
      expect(saves[0]!.keys[0]).not.toHaveProperty('baseUrl');

      // 2) 切换到 llama-systemone：本机回环地址，API 密钥可选（留空可保存）
      await userEvent.selectOptions(
        screen.getByLabelText(tZh('settings.decisionBackend')),
        'llama-systemone',
      );
      await userEvent.type(
        screen.getByLabelText(tZh('settings.decisionEndpoint')),
        'http://127.0.0.1:8080/v1/systemone',
      );
      await userEvent.clear(screen.getByLabelText(tZh('settings.decisionModelIdLabel')));
      await userEvent.type(
        screen.getByLabelText(tZh('settings.decisionModelIdLabel')),
        'local-systemone',
      );
      await userEvent.click(
        screen.getByRole('button', { name: tZh('settings.decisionAddModelAction') }),
      );
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(saves).toHaveLength(2));
      expect(saves[1]!.keys[0]!.decision).toEqual({
        backend: 'llama-systemone',
        endpoint: 'http://127.0.0.1:8080/v1/systemone',
      });
      expect(saves[1]!.keys[0]!.apiKey).toBe('');

      // 3) 切换到 semif：仅 executable + 可选 modelPath（留空不落键），隐藏 HTTP API 密钥
      await userEvent.selectOptions(
        screen.getByLabelText(tZh('settings.decisionBackend')),
        'semif',
      );
      expect(screen.queryByLabelText(tZh('settings.apiKey'))).toBeNull();
      expect(screen.queryByLabelText(tZh('settings.decisionOptionalApiKey'))).toBeNull();
      await userEvent.type(screen.getByLabelText(tZh('settings.decisionSemifExecutable')), 'semif');
      const modelPathInput = screen.getByLabelText(tZh('settings.decisionSemifModelPath'));
      await userEvent.type(modelPathInput, '   ');
      await userEvent.clear(screen.getByLabelText(tZh('settings.decisionModelIdLabel')));
      await userEvent.type(
        screen.getByLabelText(tZh('settings.decisionModelIdLabel')),
        'semif-local',
      );
      await userEvent.click(
        screen.getByRole('button', { name: tZh('settings.decisionAddModelAction') }),
      );
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(saves).toHaveLength(3));
      expect(saves[2]!.keys[0]!.decision).toEqual({
        backend: 'semif',
        executable: 'semif',
      });
      expect(saves[2]!.keys[0]).not.toHaveProperty('apiKey');
    });
  });

  describe('Mixed-unit component pricing (pricing.components)', () => {
    it('edits unique unit components with explicit 3-letter currency and blocks invalid pricing', async () => {
      const { saves } = renderStatefulModelSettings({ keys: [standardKey] });
      await openProviderByName('Main OpenAI');

      const modelRow = document.querySelector('[data-model-id="gpt-4o"]') as HTMLElement;
      fireEvent.click(within(modelRow).getByRole('button', { name: 'GPT-4o' }));

      // 切换到多量纲组合单价
      await userEvent.selectOptions(
        within(modelRow).getByLabelText(tZh('settings.pricingMode')),
        'components',
      );
      expect(within(modelRow).queryByLabelText(tZh('settings.pricingInput'))).toBeNull();
      expect(within(modelRow).getByText(tZh('settings.pricingComponentsHint'))).toBeInTheDocument();

      // 非法币种（2 位字母）拦截保存
      const currencyInput = within(modelRow).getByLabelText(tZh('settings.pricingCurrency'));
      await userEvent.clear(currencyInput);
      await userEvent.type(currencyInput, 'us');
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      expect(saves).toHaveLength(0);
      expect(
        screen.getByText(tZh('settings.modelPricingInvalid', { model: 'gpt-4o' })),
      ).toBeInTheDocument();

      // 修正为 USD，输入小数单价 0.25，并新增第二个不重复量纲（decisions）
      await userEvent.clear(currencyInput);
      await userEvent.type(currencyInput, 'usd');
      expect(currencyInput).toHaveValue('USD');

      const amountInputs = within(modelRow).getAllByLabelText(
        tZh('settings.pricingComponentAmount'),
      );
      await userEvent.clear(amountInputs[0]!);
      await userEvent.type(amountInputs[0]!, '0.25');

      await userEvent.click(
        within(modelRow).getByRole('button', { name: tZh('settings.pricingComponentAdd') }),
      );
      const unitSelects = within(modelRow).getAllByLabelText(
        tZh('settings.pricingComponentUnit'),
      ) as HTMLSelectElement[];
      expect(unitSelects).toHaveLength(2);
      // 第一行已占用的 input-tokens 在第二行下拉中处于 disabled
      const disabledInSecond = Array.from(unitSelects[1]!.options)
        .filter((opt) => opt.disabled)
        .map((opt) => opt.value);
      expect(disabledInSecond).toContain('input-tokens');

      await userEvent.selectOptions(unitSelects[1]!, 'decisions');
      const updatedPerInputs = within(modelRow).getAllByLabelText(
        tZh('settings.pricingComponentPer'),
      );
      const updatedAmountInputs = within(modelRow).getAllByLabelText(
        tZh('settings.pricingComponentAmount'),
      );
      await userEvent.clear(updatedPerInputs[1]!);
      await userEvent.type(updatedPerInputs[1]!, '10');
      await userEvent.clear(updatedAmountInputs[1]!);
      await userEvent.type(updatedAmountInputs[1]!, '0.05');

      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(saves).toHaveLength(1));

      expect(saves[0]!.keys[0]!.models[0]!.pricing).toEqual({
        currency: 'USD',
        components: [
          { unit: 'input-tokens', per: 1_000_000, amount: 0.25 },
          { unit: 'decisions', per: 10, amount: 0.05 },
        ],
      });
    });
  });

  describe('Enhanced Generation & Content Rating in AgentSettingsPage', () => {
    it('enforces independent judges, filters decision/tagged models, reorders queues, and explicitly resets to all-off', async () => {
      const initial: ModelConfig = {
        keys: [standardKey, taggedKeyA, taggedKeyB, decisionKey],
        enhancedGeneration: {
          ...structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG),
          executionMode: 'tvd',
          tracks: {
            allAges: { ...structuredClone(DEFAULT_ALL_AGES_TRACK_POLICY), executionMode: 'tvd' },
            r18: { ...structuredClone(DEFAULT_R18_TRACK_POLICY), executionMode: 'tvd' },
          },
        },
      };
      const { saves } = renderStatefulAgentSettings(initial);
      fireEvent.click(screen.getByTestId('model-roles-subtab-enhanced'));

      const section = screen.getByRole('region', { name: tZh('modelRoles.enhancedTitle') });
      const rubricInfoBtn = section.querySelector(
        '.fui-InfoLabel__infoButton',
      ) as HTMLButtonElement;
      expect(rubricInfoBtn).toBeTruthy();
      await userEvent.click(rubricInfoBtn);
      expect(
        await screen.findByText(
          tZh('modelRoles.enhancedScopeNote', { rubric: 'closure-content-v1' }),
        ),
      ).toBeInTheDocument();
      await userEvent.click(rubricInfoBtn);

      // 1) evaluator / classifier 仅列出启用中的专用判定模型（排除常规文本模型与已禁用判定模型）
      const evaluatorSelect = within(section).getByRole('combobox', {
        name: tZh('modelRoles.evaluatorTitle'),
      }) as HTMLSelectElement;
      const evaluatorValues = Array.from(evaluatorSelect.options).map((o) => o.value);
      expect(evaluatorValues).toEqual([
        '',
        'key_dec::gemma-evaluator',
        'key_dec::gemma-classifier',
      ]);

      // 2) 开启「手动强制开启增强生成」但尚未选 evaluator → 本地保留草稿并内联提示，不调用 setModelConfig
      const manualSwitch = within(section).getByRole('switch', {
        name: tZh('modelRoles.enhancedManualTitle'),
      });
      await userEvent.click(manualSwitch);
      expect(saves).toHaveLength(0);
      expect(
        within(section).getByText(tZh('modelRoles.issueEvaluatorRequired')),
      ).toBeInTheDocument();

      // 补齐 evaluator 后自动落盘
      await userEvent.selectOptions(evaluatorSelect, 'key_dec::gemma-evaluator');
      await waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0]!.enhancedGeneration).toMatchObject({
        manualEnabled: true,
        evaluator: { keyId: 'key_dec', modelId: 'gemma-evaluator' },
      });

      // 3) 开启成人 S3 与暴力 V2 自动触发 → 未选 classifier 时先内联拦截，补齐 classifier 后落盘
      await userEvent.selectOptions(
        within(section).getByRole('combobox', { name: tZh('modelRoles.sexAutoThresholdLabel') }),
        'S3',
      );
      await waitFor(() => expect(saves).toHaveLength(2));
      await userEvent.click(
        within(section).getByRole('switch', { name: tZh('modelRoles.sexAutoTitle') }),
      );
      expect(saves).toHaveLength(2);
      expect(
        within(section).getByText(tZh('modelRoles.issueClassifierRequired')),
      ).toBeInTheDocument();

      await userEvent.selectOptions(
        within(section).getByRole('combobox', {
          name: tZh('modelRoles.violenceAutoThresholdLabel'),
        }),
        'V2',
      );
      await userEvent.click(
        within(section).getByRole('switch', { name: tZh('modelRoles.violenceAutoTitle') }),
      );

      const classifierSelect = within(section).getByRole('combobox', {
        name: tZh('modelRoles.classifierTitle'),
      });
      await userEvent.selectOptions(classifierSelect, 'key_dec::gemma-classifier');
      await waitFor(() => expect(saves).toHaveLength(3));
      expect(saves[2]!.enhancedGeneration).toMatchObject({
        sexAuto: { enabled: true, threshold: 'S3' },
        violenceAuto: { enabled: true, threshold: 'V2' },
        classifier: { keyId: 'key_dec', modelId: 'gemma-classifier' },
      });

      // 4) 开启前置标签供应商顺序重试：仅包含已声明标签的供应商文本模型，支持追加、排序与思考档位
      const taggedRetrySwitch = within(section).getByRole('switch', {
        name: tZh('modelRoles.taggedRetryTitle'),
      });
      await userEvent.click(taggedRetrySwitch);
      await waitFor(() => expect(saves).toHaveLength(4));
      expect(saves[3]!.enhancedGeneration!.taggedRetry).toEqual({
        enabled: true,
        models: [{ keyId: 'key_tag_a', modelId: 'glm-5.2' }],
      });

      // 校验候选下拉中不含未标记的 Main OpenAI
      const firstCandidateSelect = within(section).getByRole('combobox', {
        name: `${tZh('settings.fallbackEntryModel')} 1`,
      }) as HTMLSelectElement;
      const candidateValues = Array.from(firstCandidateSelect.options).map((o) => o.value);
      expect(candidateValues).toEqual(['key_tag_a::glm-5.2', 'key_tag_b::deepseek-v4']);

      // 设置第 1 个候选模型的思考强度为 high，追加第 2 个候选模型并上移交换顺序
      const thinkingSelects = within(section).getAllByLabelText(tZh('settings.thinkingLevel'));
      await userEvent.selectOptions(thinkingSelects[0]!, 'high');
      await waitFor(() => expect(saves).toHaveLength(5));

      await userEvent.click(
        within(section).getByRole('button', { name: tZh('modelRoles.enhancedAddCandidate') }),
      );
      await waitFor(() => expect(saves).toHaveLength(6));

      const moveUpButtons = within(section).getAllByRole('button', {
        name: tZh('settings.fallbackMoveUp'),
      });
      await userEvent.click(moveUpButtons[1]!);
      await waitFor(() => expect(saves).toHaveLength(7));
      expect(saves[6]!.enhancedGeneration!.taggedRetry).toEqual({
        enabled: true,
        models: [
          { keyId: 'key_tag_b', modelId: 'deepseek-v4' },
          { keyId: 'key_tag_a', modelId: 'glm-5.2', thinking: 'high' },
        ],
      });

      // 5) TVD 改写模型：切换 specific（允许选未标记常规文本模型）→ 再切 tagged（独立列表 + 一键同步复制）
      const tvdModeSelect = within(section).getByRole('combobox', {
        name: tZh('modelRoles.tvdModelTitle'),
      });
      await userEvent.selectOptions(tvdModeSelect, 'specific');
      await waitFor(() => expect(saves).toHaveLength(8));
      expect(saves[7]!.enhancedGeneration!.tvdModel).toEqual({
        mode: 'specific',
        model: { keyId: 'key_std', modelId: 'gpt-4o' },
      });

      await userEvent.selectOptions(tvdModeSelect, 'tagged');
      await waitFor(() => expect(saves).toHaveLength(9));
      expect(saves[8]!.enhancedGeneration!.tvdModel).toEqual({
        mode: 'tagged',
        models: [
          { keyId: 'key_tag_b', modelId: 'deepseek-v4' },
          { keyId: 'key_tag_a', modelId: 'glm-5.2', thinking: 'high' },
        ],
      });

      // 6) 点击「恢复默认关闭」：显式写入完整全关 DEFAULT_ENHANCED_GENERATION_CONFIG（绝非 undefined，确保覆盖已持久化配置）
      await userEvent.click(
        within(section).getByRole('button', { name: tZh('modelRoles.enhancedResetDefault') }),
      );
      await waitFor(() => expect(saves).toHaveLength(10));
      expect(saves[9]!.enhancedGeneration).toEqual(DEFAULT_ENHANCED_GENERATION_CONFIG);
      expect(saves[9]!.enhancedGeneration).not.toBeUndefined();
    });
  });
});
