import { useEffect, useId, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { DiscoveredModel, ModelConfig, ModelRef } from '@closure/shared-contracts';
import { Button, FluentIcon, Select } from '../../shared/components/fluent';
import type { FluentIconName } from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { canaryProbeVisionModel } from '../../shared/api/researchConfig';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useAppStore } from '../../shared/store/appStore';
import { useLocalEmbeddingStore } from '../../shared/store/localEmbeddingStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  groupEnabledModelsByCapability,
  isEmbeddingModel,
  isRerankModel,
  isVisionModel,
} from '../../shared/model/novelModel';
import { isLocalEmbeddingAvailableOrActive } from '../kb-index/sdkNwmController';
import { refValue, retrievalModelKeys, staleOption, type RolesT } from './rolesModel';
import type { CliModelDiscoveries } from './useCliModelDiscovery';
import { hasDesktopMethod } from '../../shared/api/callDesktop';
import { FieldError } from '../../shared/components/feedback';

type Props = {
  t: RolesT;
  modelConfig: ModelConfig;
  /** await + 失败回滚由页面提供（useRolesSave）；返回是否保存成功。 */
  save: (next: ModelConfig) => Promise<boolean>;
  cliDiscoveries?: CliModelDiscoveries;
  bridgeAuthorized?: boolean;
};

type CanaryState =
  | { status: 'idle' }
  | { status: 'probing' }
  | { status: 'ok'; answer: string }
  | { status: 'strip'; message: string }
  | { status: 'fail'; message: string };

/** 下拉值 → ref（首个 `::` 切分）；「自动 / 未配置」或畸形值 → undefined（清除指派）。 */
function parseRef(value: string): ModelRef | undefined {
  const sepIdx = value.indexOf('::');
  return sepIdx > 0
    ? { keyId: value.slice(0, sepIdx), modelId: value.slice(sepIdx + 2) }
    : undefined;
}

/**
 * 按能力分组的指派下拉（W9 design §14.3）：「自动 / 未配置」+ 失效指派（CR-006：保持可选并
 * 明示，不伪装成自动）+ 能力匹配的模型（按供应商分组）+「其他已启用模型」组。没有任何已启用
 * 模型且无指派时显示一行指路文字。
 */
function CapabilitySelect({
  t,
  id,
  config,
  label,
  emptyLabel,
  hint,
  hintTone = 'default',
  designation,
  matches,
  capability,
  cliDiscoveries,
  bridgeAuthorized = false,
  onChange,
}: {
  t: RolesT;
  id: string;
  config: ModelConfig;
  label: string;
  emptyLabel: string;
  hint: string;
  hintTone?: 'default' | 'ready';
  designation: ModelRef | undefined;
  matches: (model: DiscoveredModel) => boolean;
  capability: 'embedding' | 'rerank' | 'vision';
  cliDiscoveries: CliModelDiscoveries;
  bridgeAuthorized?: boolean;
  onChange: (event: ChangeEvent<HTMLSelectElement>) => void;
}) {
  const eligibleKeys = retrievalModelKeys(
    config.keys,
    capability,
    cliDiscoveries,
    bridgeAuthorized,
  );
  const grouped = groupEnabledModelsByCapability(eligibleKeys, matches);
  const value = designation ? refValue(designation) : '';
  const known =
    grouped.matching.some((g) => g.options.some((o) => o.value === value)) ||
    grouped.others.some((o) => o.value === value);
  const stale = designation && !known ? staleOption(t, designation) : null;
  if (grouped.matching.length === 0 && grouped.others.length === 0 && !stale) {
    if (hintTone === 'ready') {
      return (
        <span
          className="model-roles-hint model-roles-hint--ready"
          data-testid="embedding-local-ready-hint"
        >
          <FluentIcon name="check" className="model-roles-hint__icon" />
          <span>{hint}</span>
        </span>
      );
    }
    return <span className="model-roles-hint">{hint}</span>;
  }
  return (
    <Select
      id={id}
      className="model-roles-capability-select"
      aria-label={label}
      value={value}
      onChange={(event) => {
        const next = event.target.value;
        const allowed =
          !next ||
          grouped.matching.some((group) => group.options.some((option) => option.value === next)) ||
          grouped.others.some((option) => option.value === next);
        if (allowed) onChange(event);
      }}
    >
      <option value="">{emptyLabel}</option>
      {stale ? <option value={stale.value}>{stale.label}</option> : null}
      {grouped.matching.map((group) => (
        <optgroup key={group.keyId} label={group.keyName}>
          {group.options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.alias}
            </option>
          ))}
        </optgroup>
      ))}
      {grouped.others.length > 0 ? (
        <optgroup label={t('modelRoles.otherModelsGroup')}>
          {grouped.others.map((opt) => (
            <option key={opt.value} value={opt.value}>{`${opt.keyName} - ${opt.alias}`}</option>
          ))}
        </optgroup>
      ) : null}
    </Select>
  );
}

/**
 * 「检索与识图」组：向量模型（更换前确认——会在后台重建全部知识库索引）、重排模型、视觉模型
 * （从联网研究页迁来：选中即保存并自动跑一次探针；「测试」按钮；结果灯；手动模式说明）。
 * 指派仍即时保存（await + 失败回滚）。
 */
export function RolesRetrievalGroup({
  t,
  modelConfig,
  save,
  cliDiscoveries = {},
  bridgeAuthorized = false,
}: Props) {
  const showToast = useToastStore((s) => s.showToast);
  const localEmbeddingStatus = useLocalEmbeddingStore((s) => s.localEmbeddingStatus);
  const readLocalEmbedding = useLocalEmbeddingStore((s) => s.readLocalEmbedding);
  const [canary, setCanary] = useState<CanaryState>({ status: 'idle' });
  const embeddingId = useId();
  const rerankId = useId();
  const visionId = useId();

  useEffect(() => {
    if (localEmbeddingStatus) return;
    if (typeof window === 'undefined' || !hasDesktopMethod('localMl', 'embeddingRead')) {
      return;
    }
    void readLocalEmbedding();
  }, [localEmbeddingStatus, readLocalEmbedding]);

  const isLocalVectorServing =
    !modelConfig.embeddingModel &&
    (modelConfig.embeddingBackend !== 'remote' ||
      localEmbeddingStatus?.activeBackend === 'local') &&
    isLocalEmbeddingAvailableOrActive(localEmbeddingStatus, null);
  const embeddingEligibleKeys = retrievalModelKeys(
    modelConfig.keys,
    'embedding',
    cliDiscoveries,
    bridgeAuthorized,
  );
  const embeddingGrouped = groupEnabledModelsByCapability(embeddingEligibleKeys, isEmbeddingModel);
  const hasEmbeddingSelectChoices =
    embeddingGrouped.matching.length > 0 ||
    embeddingGrouped.others.length > 0 ||
    Boolean(modelConfig.embeddingModel);

  async function onEmbeddingChange(event: ChangeEvent<HTMLSelectElement>) {
    const next = parseRef(event.target.value);
    const current = modelConfig.embeddingModel;
    const unchanged = next && current ? refValue(next) === refValue(current) : next === current;
    if (unchanged) return;
    // 更换向量指派会触发 shell 后台全量重建（configIpc save 副作用）——先确认；取消保持原值
    // （受控下拉在事件后自动回到原值）。
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('modelRoles.embeddingConfirmTitle'),
      message: t('modelRoles.embeddingConfirmMessage'),
      confirmLabel: t('modelRoles.embeddingConfirmAction'),
    });
    if (!confirmed) return;
    // 确认框 await 期间 modelConfig 可能已被他处保存更新——从 store 取新值做基线，
    // 不用渲染闭包里的 prop（否则把刚写入的变更静默滚回去）。
    void save({ ...useAppStore.getState().modelConfig, embeddingModel: next });
  }

  function onRerankChange(event: ChangeEvent<HTMLSelectElement>) {
    void save({ ...modelConfig, rerankModel: parseRef(event.target.value) });
  }

  /**
   * 一次视觉探针（P23）：更新行内结果灯并 toast——手动「测试」与指派变更后的自动探针共用
   * （D4「保存时发」：新指派的模型立刻探一次，静默剥图的中转在指派时就暴露）。
   */
  async function runCanaryProbe(ref: ModelRef): Promise<void> {
    setCanary({ status: 'probing' });
    const result = await canaryProbeVisionModel(ref);
    if (!result) {
      setCanary({ status: 'fail', message: t('modelRoles.visionProbeUnavailable') });
      showToast(t('modelRoles.visionProbeUnavailable'), 'error');
      return;
    }
    if (result.ok) {
      setCanary({ status: 'ok', answer: result.answer });
      showToast(t('modelRoles.visionProbeAutoOk', { answer: result.answer }), 'success');
    } else if (result.reason === 'silent-strip') {
      setCanary({ status: 'strip', message: result.message });
      showToast(result.message, 'error');
    } else {
      setCanary({ status: 'fail', message: result.message });
      showToast(result.message, 'error');
    }
  }

  async function onVisionChange(event: ChangeEvent<HTMLSelectElement>) {
    const ref = parseRef(event.target.value);
    if (!ref) {
      setCanary({ status: 'idle' });
      await save({ ...modelConfig, visionModel: undefined });
      return;
    }
    // 保存成功后才自动探针（失败已回滚，探的会是没落盘的指派）。
    if (await save({ ...modelConfig, visionModel: ref })) void runCanaryProbe(ref);
  }

  function card(icon: FluentIconName, headerKey: string, descKey: string, labelFor: string) {
    return {
      icon: <FluentIcon name={icon} />,
      header: t(headerKey),
      description: t(descKey),
      labelFor,
    };
  }

  return (
    <SettingsGroup
      className="model-roles-retrieval"
      title={t('modelRoles.retrievalTitle')}
      description={t('modelRoles.retrievalDescription')}
    >
      <SettingsCard
        className="model-roles-sidecar"
        {...card('library', 'settings.embeddingModel', 'modelRoles.embeddingDesc', embeddingId)}
        action={
          <CapabilitySelect
            t={t}
            id={embeddingId}
            config={modelConfig}
            capability="embedding"
            cliDiscoveries={cliDiscoveries}
            label={t('settings.embeddingModel')}
            emptyLabel={t('settings.embeddingModelAuto')}
            hint={
              isLocalVectorServing
                ? t('modelRoles.embeddingLocalReadyHint')
                : t('settings.embeddingModelHint')
            }
            hintTone={isLocalVectorServing ? 'ready' : 'default'}
            designation={modelConfig.embeddingModel}
            matches={isEmbeddingModel}
            onChange={(event) => void onEmbeddingChange(event)}
          />
        }
      >
        {isLocalVectorServing && hasEmbeddingSelectChoices ? (
          <span
            className="model-roles-hint model-roles-hint--ready"
            data-testid="embedding-local-ready-hint"
          >
            <FluentIcon name="check" className="model-roles-hint__icon" />
            <span>{t('modelRoles.embeddingLocalReadyHint')}</span>
          </span>
        ) : null}
      </SettingsCard>
      <SettingsCard
        className="model-roles-sidecar"
        {...card('search', 'settings.rerankModel', 'modelRoles.rerankDesc', rerankId)}
        action={
          <CapabilitySelect
            t={t}
            id={rerankId}
            config={modelConfig}
            capability="rerank"
            cliDiscoveries={cliDiscoveries}
            label={t('settings.rerankModel')}
            emptyLabel={t('settings.rerankModelAuto')}
            hint={t('settings.rerankModelHint')}
            designation={modelConfig.rerankModel}
            matches={isRerankModel}
            onChange={onRerankChange}
          />
        }
      />
      <SettingsCard
        className="model-roles-sidecar model-roles-vision"
        {...card('eye', 'modelRoles.visionModel', 'modelRoles.visionDesc', visionId)}
        action={
          <>
            <CapabilitySelect
              t={t}
              id={visionId}
              config={modelConfig}
              capability="vision"
              cliDiscoveries={cliDiscoveries}
              bridgeAuthorized={bridgeAuthorized}
              label={t('modelRoles.visionModel')}
              emptyLabel={t('modelRoles.visionNone')}
              hint={t('modelRoles.visionHint')}
              designation={modelConfig.visionModel}
              matches={isVisionModel}
              onChange={(event) => void onVisionChange(event)}
            />
            <Button
              type="button"
              onClick={() => {
                if (modelConfig.visionModel) void runCanaryProbe(modelConfig.visionModel);
              }}
              disabled={!modelConfig.visionModel || canary.status === 'probing'}
            >
              {canary.status === 'probing'
                ? t('modelRoles.visionTesting')
                : t('modelRoles.visionTest')}
            </Button>
          </>
        }
      >
        {canary.status === 'ok' ? (
          <span className="research-status is-ok" role="status">
            <span className="research-status-dot is-ok" aria-hidden="true" />
            {t('modelRoles.visionProbeOk', { answer: canary.answer })}
          </span>
        ) : null}
        {canary.status === 'strip' || canary.status === 'fail' ? (
          <FieldError className="research-status is-fail" role="alert">
            <span className="research-status-dot is-fail" aria-hidden="true" />
            {canary.message}
          </FieldError>
        ) : null}
        <span className="model-roles-hint">
          {modelConfig.visionModel
            ? t('modelRoles.visionProbeNote')
            : t('modelRoles.visionManualNote')}
        </span>
      </SettingsCard>
    </SettingsGroup>
  );
}
