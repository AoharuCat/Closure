import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelConfig } from '@closure/shared-contracts';
import { Button, FluentIcon, Tab, TabList } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { ContentTransition } from '../../shared/components/motion';
import { useSettingsScrollReset } from '../../shared/components/settings/settingsScroll';
import { useAppStore } from '../../shared/store/appStore';
import { useAgyBridgeStore } from '../../shared/store/agyBridgeStore';
import { RolesDecisionRoutingGroup } from './RolesDecisionRoutingGroup';
import { RolesEnhancedGenerationGroup } from './RolesEnhancedGenerationGroup';
import { RolesPoolGroup } from './RolesPoolGroup';
import { RolesPresetCard } from './RolesPresetCard';
import { RolesRetrievalGroup } from './RolesRetrievalGroup';
import { RolesWritingGroup } from './RolesWritingGroup';
import { buildTaskModelOptions, type RolesT } from './rolesModel';
import { useRolesSave } from './useRolesSave';
import { useCliModelDiscovery } from './useCliModelDiscovery';

/**
 * 「模型分工」页主体（W9 design §14.3，0.5.0 M-P1-42 拆分为三子 Tab 消除 3,600px 长墙）：
 * - 基础写作与检索（预设 / 写作流程 / 检索与识图）
 * - 增强生成与尺度策略（增强生成 / 决策模型路由）
 * - 多模型讨论池（模型池）
 */
export type ModelRolesSubTab = 'writing' | 'enhanced' | 'pool';

type Props = {
  t: RolesT;
  modelConfig: ModelConfig;
  setModelConfig: (config: ModelConfig) => Promise<void>;
  reloadConfig?: () => Promise<ModelConfig | void>;
  enhancedFocusRequest?: number;
};

const MemoRolesPresetCard = memo(RolesPresetCard);
const MemoRolesWritingGroup = memo(RolesWritingGroup);
const MemoRolesRetrievalGroup = memo(RolesRetrievalGroup);

export function ModelAssignmentSections({
  t,
  modelConfig,
  setModelConfig,
  reloadConfig,
  enhancedFocusRequest = 0,
}: Props) {
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);

  const resetSettingsScroll = useSettingsScrollReset();
  const [subTab, setSubTab] = useState<ModelRolesSubTab>(() =>
    enhancedFocusRequest > 0 ? 'enhanced' : 'writing',
  );

  useEffect(() => {
    if (enhancedFocusRequest > 0) {
      setSubTab('enhanced');
    }
  }, [enhancedFocusRequest]);

  const reloadAfterMutation = useCallback(
    () => (reloadConfig ? reloadConfig() : useAppStore.getState().loadModelConfig()),
    [reloadConfig],
  );
  const persist = useRolesSave(t, setModelConfig);
  const cliDiscoveries = useCliModelDiscovery(modelConfig.keys);

  // U7：CLI 形态徽标按桥授权态分两态；挂载即拉一次（store 缺席时静默维持原快照）。
  const bridgeAuthorized = useAgyBridgeStore((s) => s.status?.state === 'ok');
  const refreshBridgeStatus = useAgyBridgeStore((s) => s.refreshStatus);
  useEffect(() => {
    void refreshBridgeStatus();
  }, [refreshBridgeStatus]);
  const taskModelOptions = useMemo(
    () => buildTaskModelOptions(modelConfig, t, bridgeAuthorized, cliDiscoveries),
    [bridgeAuthorized, cliDiscoveries, modelConfig, t],
  );

  /** 以本次渲染的配置为回滚基准的即时保存。 */
  const save = useCallback(
    (next: ModelConfig) => persist(next, modelConfig),
    [modelConfig, persist],
  );
  const saveVoid = useCallback(
    (next: ModelConfig) => {
      void save(next);
    },
    [save],
  );

  return (
    <>
      {modelConfig.keys.some(
        (key) =>
          key.protocol === 'codex-cli' && key.models.some((model) => model.capability !== 'image'),
      ) ? (
        <SettingsCard description={t('settings.codexRetiredHint')} />
      ) : null}
      {/* dogfood #43 + M-P1-42：无供应商时合并为单一清晰指路卡，附一键跳转「模型」主操作。 */}
      {modelConfig.keys.length === 0 ? (
        <SettingsCard
          className="model-roles-empty"
          icon={<FluentIcon name="cloud" />}
          description={t('modelRoles.noProviderHint')}
          action={
            <Button
              type="button"
              size="small"
              appearance="primary"
              icon={<FluentIcon name="add" />}
              data-testid="model-roles-goto-models-btn"
              onClick={() => openSettingsSection?.('model')}
            >
              {t('modelRoles.goAddProvider')}
            </Button>
          }
        />
      ) : null}

      <TabList
        className="model-roles-subtabs"
        selectedValue={subTab}
        onTabSelect={(_, data) => {
          if (data.value === 'writing' || data.value === 'enhanced' || data.value === 'pool') {
            setSubTab(data.value);
            resetSettingsScroll();
          }
        }}
        aria-label={t('settings.agent')}
      >
        <Tab value="writing" data-testid="model-roles-subtab-writing">
          {t('modelRoles.subtabWriting')}
        </Tab>
        <Tab value="enhanced" data-testid="model-roles-subtab-enhanced">
          {t('modelRoles.subtabEnhanced')}
        </Tab>
        <Tab value="pool" data-testid="model-roles-subtab-pool">
          {t('modelRoles.subtabPool')}
        </Tab>
      </TabList>

      <ContentTransition transitionKey={subTab}>
        {subTab === 'writing' ? (
          <>
            <MemoRolesPresetCard
              t={t}
              activePreset={modelConfig.activePreset}
              reloadConfig={reloadAfterMutation}
            />
            <MemoRolesWritingGroup
              t={t}
              modelConfig={modelConfig}
              save={saveVoid}
              taskModelOptions={taskModelOptions}
              cliDiscoveries={cliDiscoveries}
            />
            <MemoRolesRetrievalGroup
              t={t}
              modelConfig={modelConfig}
              save={save}
              cliDiscoveries={cliDiscoveries}
              bridgeAuthorized={bridgeAuthorized}
            />
          </>
        ) : null}

        {subTab === 'enhanced' ? (
          <>
            <RolesEnhancedGenerationGroup
              t={t}
              modelConfig={modelConfig}
              save={persist}
              cliDiscoveries={cliDiscoveries}
              bridgeAuthorized={bridgeAuthorized}
            />
            <RolesDecisionRoutingGroup t={t} modelConfig={modelConfig} save={persist} />
          </>
        ) : null}

        {subTab === 'pool' ? (
          <RolesPoolGroup
            t={t}
            modelConfig={modelConfig}
            save={persist}
            enabledOptions={taskModelOptions}
          />
        ) : null}
      </ContentTransition>
    </>
  );
}
