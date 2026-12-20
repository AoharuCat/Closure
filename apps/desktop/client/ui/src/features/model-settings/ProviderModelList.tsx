import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { CliDiscoveryResult, ModelCapabilityProbeProfile } from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod } from '../../shared/api/callDesktop';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Select,
  Spinner,
  Switch,
} from '../../shared/components/fluent';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
} from '../../shared/components/settings/SettingsCard';
import { ModelCapabilityProbeControl } from './ModelCapabilityProbeControl';
import { ModelDefaultsPanel } from './ModelDefaultsPanel';
import { CAPABILITY_LABEL_KEYS } from './providerLabels';
import type { KeyDraft, KeyDraftModel } from './utils';
import { cliModelOutputLimitSupported } from './utils';

/** 超过此数出现筛选框（大供应商几十个模型；dogfood 2026-08-21 起的折叠阈值沿用）。 */
export const MODEL_FILTER_THRESHOLD = 10;

type Props = {
  draft: KeyDraft;
  isCli: boolean;
  cliDiscovery?: CliDiscoveryResult | null;
  refreshing: boolean;
  refreshError: string | null;
  notice: string | null;
  onDismissNotice: () => void;
  onRefresh: () => Promise<void>;
  onUpdateModel: (index: number, values: Partial<KeyDraftModel>) => void;
  onRemoveModel: (index: number) => void;
  onFillNovelAiPreset?: () => void;
  onAddDecisionModel?: (id: string, alias: string) => void;
  savedKeyId?: string | null;
  dirty?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/**
 * 供应商详情 ›「模型」组（W9 design §14.2）：组头动作「获取模型列表」，模型多时出现
 * 筛选框；每个模型一张可展开卡片——启用开关、显示名 + id、能力徽标、移除；展开为参数区。
 * 卡片保留 `.model-entry-row`（列表 `.model-entry-list`）作测试与自动化锚点。
 */
export function ProviderModelList({
  draft,
  isCli,
  cliDiscovery,
  refreshing,
  refreshError,
  notice,
  onDismissNotice,
  onRefresh,
  onUpdateModel,
  onRemoveModel,
  onFillNovelAiPreset,
  onAddDecisionModel,
  savedKeyId = null,
  dirty = false,
  t,
}: Props) {
  const [filter, setFilter] = useState('');
  const [decisionModelId, setDecisionModelId] = useState('');
  const [decisionModelAlias, setDecisionModelAlias] = useState('');
  const [decisionAddError, setDecisionAddError] = useState<string | null>(null);
  const [probeProfiles, setProbeProfiles] = useState<
    Readonly<Record<string, ModelCapabilityProbeProfile>>
  >({});
  const imageApiId = useId();
  const decisionModelIdInputId = useId();
  const decisionModelAliasInputId = useId();
  const isDecision = Boolean(draft.decision);
  const hasTextModels = !isDecision && draft.models.some((m) => m.capability === 'text');

  useEffect(() => {
    if (!savedKeyId || !hasTextModels || !hasDesktopMethod('models', 'listCapabilityProbes'))
      return;
    let cancelled = false;
    void callDesktop('models', 'listCapabilityProbes')
      .then((res) => {
        if (!cancelled) setProbeProfiles(res.profiles);
      })
      .catch(() => {
        /* non-blocking: stale/empty probe cache leaves button usable */
      });
    return () => {
      cancelled = true;
    };
  }, [savedKeyId, hasTextModels]);

  const handleProbeUpdated = useCallback((profile: ModelCapabilityProbeProfile) => {
    setProbeProfiles((prev) => ({ ...prev, [profile.profileKey]: profile }));
  }, []);

  const resolveProbeProfile = (modelId: string): ModelCapabilityProbeProfile | null => {
    if (!savedKeyId) return null;
    const candidates = Object.values(probeProfiles).filter(
      (p) => p.keyId === savedKeyId && p.modelId === modelId,
    );
    if (candidates.length === 0) return null;
    let host: string | undefined;
    try {
      const parsed = new URL(draft.baseUrl.trim());
      host = parsed.host ? parsed.host.toLowerCase() : undefined;
    } catch {
      host = undefined;
    }
    return (
      candidates.find((p) => p.protocol === draft.protocol && (!host || p.baseUrlHost === host)) ??
      candidates.find((p) => p.protocol === draft.protocol) ??
      candidates[0] ??
      null
    );
  };

  const handleAddDecisionModel = () => {
    const trimmedId = decisionModelId.trim();
    if (!trimmedId) return;
    if (draft.models.some((m) => m.id === trimmedId)) {
      setDecisionAddError(t('settings.decisionDuplicateModel', { id: trimmedId }));
      return;
    }
    onAddDecisionModel?.(trimmedId, decisionModelAlias.trim());
    setDecisionModelId('');
    setDecisionModelAlias('');
    setDecisionAddError(null);
  };

  // 展示顺序：启用在前（组内保持发现序，稳定排序）。只在花名册变化（切供应商 / 获取
  // 模型）时重排——拨动开关不当场跳动。排序只作用于渲染映射，草稿原序不动。
  const rosterSignature = draft.models.map((m) => m.id).join('\n');
  const orderedIndices = useMemo(() => {
    const arr = draft.models;
    return arr
      .map((_, i) => i)
      .sort((a, b) => Number(Boolean(arr[b]!.enabled)) - Number(Boolean(arr[a]!.enabled)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.id, rosterSignature]);

  // CR-12：模型行 identity key——id 优先（重复 id 回落 id-index 消歧，空 id 回落序号），
  // 删中间行后幸存行的键（以及展开态）不漂移。
  const modelRowKeys: string[] = (() => {
    const seen = new Set<string>();
    return draft.models.map((m, i) => {
      const base = m.id.trim() || `model-${i}`;
      const key = seen.has(base) ? `${base}-${i}` : base;
      seen.add(base);
      return key;
    });
  })();

  const showFilter = draft.models.length > MODEL_FILTER_THRESHOLD;
  const query = showFilter ? filter.trim().toLowerCase() : '';
  const visibleIndices = query
    ? orderedIndices.filter((i) => {
        const m = draft.models[i]!;
        return m.id.toLowerCase().includes(query) || m.alias.toLowerCase().includes(query);
      })
    : orderedIndices;
  const enabledCount = draft.models.filter((m) => m.enabled).length;

  return (
    <SettingsGroup
      className="provider-models"
      title={t('settings.modelsSection')}
      description={
        draft.models.length > 0
          ? t('settings.modelsSummary', { enabled: enabledCount, total: draft.models.length })
          : undefined
      }
      actions={
        <>
          {showFilter ? (
            <Input
              className="provider-model-filter"
              type="search"
              value={filter}
              aria-label={t('settings.modelFilter')}
              placeholder={t('settings.modelFilter')}
              contentBefore={<FluentIcon name="search" />}
              onChange={(_, data) => setFilter(data.value)}
            />
          ) : null}
          {!isDecision && draft.protocol === 'openai-compatible' && onFillNovelAiPreset ? (
            <Button
              type="button"
              appearance="secondary"
              className="provider-novelai-preset"
              icon={<FluentIcon name="sparkle" />}
              onClick={onFillNovelAiPreset}
            >
              {t('settings.fillNovelAiPreset')}
            </Button>
          ) : null}
          {!isDecision ? (
            <Button
              type="button"
              className="provider-refresh-models"
              icon={refreshing ? <Spinner size="tiny" /> : <FluentIcon name="refresh" />}
              disabled={refreshing}
              onClick={() => void onRefresh()}
            >
              {t('settings.refreshModels')}
            </Button>
          ) : null}
        </>
      }
    >
      {refreshError ? (
        <MessageBar layout="multiline" intent="error" role="alert" className="provider-message">
          <MessageBarBody>{`${t('settings.refreshFailedBanner')} — ${refreshError}`}</MessageBarBody>
        </MessageBar>
      ) : null}
      {notice ? (
        <MessageBar
          layout="multiline"
          intent={isCli ? 'info' : 'success'}
          role="status"
          className="provider-message"
        >
          <MessageBarBody>{notice}</MessageBarBody>
          <MessageBarActions
            containerAction={
              <Button
                appearance="transparent"
                size="small"
                icon={<FluentIcon name="close" />}
                aria-label={t('settings.dismiss')}
                onClick={onDismissNotice}
              />
            }
          />
        </MessageBar>
      ) : null}
      {isCli &&
      draft.models.some((model) => {
        if (!model.enabled) return false;
        if (!cliDiscovery) return true;
        const current = cliDiscovery.models.find((item) => item.id === model.id);
        if (cliDiscovery.status === 'ready') return current?.availability !== 'available';
        if (cliDiscovery.status === 'catalog') {
          return current?.availability !== 'catalog' && current?.availability !== 'available';
        }
        return true;
      }) ? (
        <MessageBar layout="multiline" intent="warning" role="status" className="provider-message">
          <MessageBarBody>{t('settings.cliSavedModelsNeedCheck')}</MessageBarBody>
        </MessageBar>
      ) : null}

      {isDecision ? (
        <SettingsCard
          className="provider-decision-manual-add"
          icon={<FluentIcon name="add" />}
          header={t('settings.decisionManualModelTitle')}
          description={t('settings.decisionManualModelsOnly')}
        >
          <div className="provider-decision-manual-grid">
            <div className="provider-param-field">
              <label className="provider-param-label" htmlFor={decisionModelIdInputId}>
                {t('settings.decisionModelIdLabel')}
              </label>
              <Input
                id={decisionModelIdInputId}
                className="provider-param-input"
                value={decisionModelId}
                placeholder={t('settings.decisionModelIdPlaceholder')}
                onChange={(e) => {
                  setDecisionModelId(e.target.value);
                  setDecisionAddError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddDecisionModel();
                  }
                }}
              />
            </div>
            <div className="provider-param-field">
              <label className="provider-param-label" htmlFor={decisionModelAliasInputId}>
                {t('settings.decisionModelAliasLabel')}
              </label>
              <Input
                id={decisionModelAliasInputId}
                className="provider-param-input"
                value={decisionModelAlias}
                placeholder={t('settings.decisionModelAliasPlaceholder')}
                onChange={(e) => setDecisionModelAlias(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddDecisionModel();
                  }
                }}
              />
            </div>
            <div className="provider-param-field provider-param-field--action">
              <Button
                type="button"
                appearance="secondary"
                icon={<FluentIcon name="add" />}
                disabled={!decisionModelId.trim()}
                onClick={handleAddDecisionModel}
              >
                {t('settings.decisionAddModelAction')}
              </Button>
            </div>
          </div>
          {decisionAddError ? (
            <p className="provider-param-hint provider-decision-manual-error" role="alert">
              {decisionAddError}
            </p>
          ) : null}
        </SettingsCard>
      ) : null}

      {draft.models.length === 0 ? (
        <SettingsCard
          className="provider-models-empty"
          description={t(isDecision ? 'settings.decisionNoModelsHint' : 'settings.noModelsHint')}
          icon={<FluentIcon name="info" />}
        />
      ) : (
        <div className="model-entry-list provider-model-list">
          {visibleIndices
            .filter(
              (index) =>
                draft.protocol !== 'codex-cli' || draft.models[index]?.capability === 'image',
            )
            .map((index) => {
              const entry = draft.models[index]!;
              const rowKey = modelRowKeys[index]!;
              const title = entry.alias.trim() || entry.id;
              const discovered = cliDiscovery?.models.find((model) => model.id === entry.id);
              const available =
                !isCli ||
                (!refreshing &&
                  cliDiscovery?.status === 'ready' &&
                  discovered?.availability === 'available');
              const selectable =
                !isCli || (!refreshing && discovered?.availability === 'catalog') || available;
              const availabilityKey =
                !cliDiscovery || refreshing
                  ? 'settings.cliModelUnchecked'
                  : available
                    ? 'settings.cliModelAvailable'
                    : discovered?.availability === 'catalog'
                      ? 'settings.cliModelCatalog'
                      : 'settings.cliModelUnavailable';
              return (
                <SettingsExpander
                  key={rowKey}
                  className="model-entry-row provider-model-card"
                  data-model-id={entry.id}
                  header={title}
                  description={
                    <span className="provider-model-meta">
                      {title !== entry.id ? (
                        <span className="provider-model-id">{entry.id}</span>
                      ) : null}
                      <Badge
                        className={`provider-cap-badge provider-cap-badge--${entry.capability}`}
                        appearance="tint"
                        color={entry.capability === 'text' ? 'brand' : 'informative'}
                        size="small"
                      >
                        {t(CAPABILITY_LABEL_KEYS[entry.capability] ?? entry.capability)}
                      </Badge>
                      {entry.imageApi === 'novelai' ? (
                        <Badge appearance="tint" color="important" size="small">
                          {'NovelAI'}
                        </Badge>
                      ) : null}
                      {isCli ? (
                        <Badge appearance="outline" size="small">
                          {t(availabilityKey)}
                        </Badge>
                      ) : null}
                    </span>
                  }
                  action={
                    <>
                      <Switch
                        className="provider-model-switch"
                        checked={entry.enabled}
                        disabled={!selectable && !entry.enabled}
                        aria-label={t('settings.enableModel', { id: entry.id })}
                        onChange={(_, data) => onUpdateModel(index, { enabled: data.checked })}
                      />
                      <Button
                        type="button"
                        appearance="subtle"
                        className="provider-model-remove"
                        icon={<FluentIcon name="delete" />}
                        onClick={() => onRemoveModel(index)}
                        aria-label={t('settings.removeModel')}
                        title={t('settings.removeModel')}
                      />
                    </>
                  }
                >
                  {!isDecision &&
                  draft.protocol === 'openai-compatible' &&
                  entry.capability === 'image' ? (
                    <div className="provider-param-field">
                      <label className="provider-param-label" htmlFor={`${imageApiId}-${index}`}>
                        {t('settings.modelImageApi')}
                      </label>
                      <Select
                        id={`${imageApiId}-${index}`}
                        value={entry.imageApi ?? ''}
                        onChange={(event) => {
                          const value = event.target.value;
                          if (value === '' || value === 'novelai')
                            onUpdateModel(index, { imageApi: value || undefined });
                        }}
                      >
                        <option value="">{t('settings.modelImageApiDefault')}</option>
                        <option value="novelai">{t('settings.modelImageApiNovelAI')}</option>
                      </Select>
                    </div>
                  ) : null}
                  <ModelDefaultsPanel
                    model={entry}
                    isCli={isCli}
                    isDecision={isDecision}
                    cliOutputLimitSupported={
                      !refreshing && cliModelOutputLimitSupported(draft, entry.id, cliDiscovery)
                    }
                    onChange={(values) => onUpdateModel(index, values)}
                    t={t}
                  />
                  {!isDecision && entry.capability === 'text' ? (
                    <ModelCapabilityProbeControl
                      savedKeyId={savedKeyId}
                      dirty={dirty}
                      protocol={draft.protocol}
                      baseUrl={draft.baseUrl}
                      localService={draft.localService}
                      modelId={entry.id}
                      profile={resolveProbeProfile(entry.id)}
                      onProfileUpdated={handleProbeUpdated}
                      t={t}
                    />
                  ) : null}
                </SettingsExpander>
              );
            })}
          {query && visibleIndices.length === 0 ? (
            <p className="provider-models-no-match">{t('settings.modelFilterEmpty')}</p>
          ) : null}
        </div>
      )}
    </SettingsGroup>
  );
}
