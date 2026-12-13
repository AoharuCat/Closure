import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  MANAGED_OPENROUTER_DECISION_KEY_ID,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  type ModelConfig,
  type OpenRouterDecisionModel,
  type OpenRouterDesktopApi,
  type OpenRouterErrorCode,
  type OpenRouterSnapshot,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Select,
  Spinner,
  Tooltip,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { createDefaultOpenRouterSnapshot, openRouterApi } from '../../shared/api/openrouter';
import { useAppStore } from '../../shared/store/appStore';
import { OAuthBrowserFallbackCard } from './OAuthBrowserFallbackCard';
import { formatTokenCount } from './rolesModel';

const OPENROUTER_SIGNIN_POLL_MS = 500;

export type OpenRouterOAuthSectionProps = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig;
  onReloadConfig?: () => Promise<ModelConfig | void>;
  onOpenAssignments?: () => void;
  api?: OpenRouterDesktopApi;
};

type ModelFilter = 'all' | 'free' | 'uncensored';

function formatUsdAmount(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  return `${sign}$${abs.toFixed(2)}`;
}

function pickRecommendedModelIds(models: readonly OpenRouterDecisionModel[]): string[] {
  const highlighted = models.filter((m) => m.isFree || m.uncensored).map((m) => m.id);
  if (highlighted.length > 0) return highlighted;
  return models.slice(0, 3).map((m) => m.id);
}

function pickPreferredDefaultModelId(
  models: readonly OpenRouterDecisionModel[],
  enabledIds: readonly string[],
): string {
  const enabledSet = new Set(enabledIds);
  const pool = models.filter((m) => enabledSet.has(m.id));
  const candidates = pool.length > 0 ? pool : models;
  const both = candidates.find((m) => m.isFree && m.uncensored);
  if (both) return both.id;
  const uncensored = candidates.find((m) => m.uncensored);
  if (uncensored) return uncensored.id;
  const free = candidates.find((m) => m.isFree);
  if (free) return free.id;
  return candidates[0]?.id ?? '';
}

function localizeOpenRouterError(
  errorCode: OpenRouterErrorCode | undefined,
  rawError: string | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (rawError === 'integration-unavailable') {
    return t('openrouter.errors.unavailable');
  }
  if (errorCode) {
    return t(`openrouter.errors.${errorCode}`);
  }
  return t('openrouter.errors.operation-failed');
}

export function OpenRouterOAuthSection({
  t,
  modelConfig,
  onReloadConfig,
  onOpenAssignments,
  api = openRouterApi,
}: OpenRouterOAuthSectionProps) {
  const defaultSelectId = useId();
  const reloadConfig = useMemo(
    () => onReloadConfig ?? (() => useAppStore.getState().loadModelConfig()),
    [onReloadConfig],
  );

  const [snapshot, setSnapshot] = useState<OpenRouterSnapshot>(() =>
    createDefaultOpenRouterSnapshot(),
  );
  const [loadingSnapshot, setLoadingSnapshot] = useState(true);
  const [signingIn, setSigningIn] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [filter, setFilter] = useState<ModelFilter>('all');
  const [customSelectedIds, setCustomSelectedIds] = useState<string[] | null>(null);
  const [customDefaultModelId, setCustomDefaultModelId] = useState<string | null>(null);
  const [bindJudges, setBindJudges] = useState(true);
  const [feedback, setFeedback] = useState<{
    intent: 'success' | 'error' | 'warning';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const signInSeqRef = useRef(0);

  const managedKeyId = snapshot.connectedKeyId ?? MANAGED_OPENROUTER_DECISION_KEY_ID;
  const savedManagedKey = useMemo(
    () => modelConfig.keys.find((key) => key.id === managedKeyId),
    [managedKeyId, modelConfig.keys],
  );

  useEffect(() => {
    mountedRef.current = true;
    setLoadingSnapshot(true);
    void api
      .getSnapshot()
      .then((next) => {
        if (!mountedRef.current) return;
        setSnapshot(next);
      })
      .finally(() => {
        if (mountedRef.current) setLoadingSnapshot(false);
      });
    return () => {
      mountedRef.current = false;
    };
  }, [api]);

  const availableIds = useMemo(() => new Set(snapshot.models.map((m) => m.id)), [snapshot.models]);

  const selectedModelIds = useMemo(() => {
    if (snapshot.models.length === 0) return [];
    if (customSelectedIds !== null) {
      return customSelectedIds.filter((id) => availableIds.has(id));
    }
    const savedEnabled = (savedManagedKey?.models ?? [])
      .filter((m) => m.enabled && availableIds.has(m.id))
      .map((m) => m.id);
    return savedEnabled.length > 0 ? savedEnabled : pickRecommendedModelIds(snapshot.models);
  }, [availableIds, customSelectedIds, savedManagedKey, snapshot.models]);

  const defaultModelId = useMemo(() => {
    if (snapshot.models.length === 0) return '';
    if (customDefaultModelId !== null) {
      if (customDefaultModelId === '' || availableIds.has(customDefaultModelId)) {
        return customDefaultModelId;
      }
      return pickPreferredDefaultModelId(snapshot.models, selectedModelIds);
    }
    const configuredDefault = modelConfig.decisionRouting?.defaultModel;
    const savedDefaultId =
      configuredDefault?.keyId === managedKeyId && availableIds.has(configuredDefault.modelId)
        ? configuredDefault.modelId
        : '';
    return savedDefaultId || pickPreferredDefaultModelId(snapshot.models, selectedModelIds);
  }, [
    availableIds,
    customDefaultModelId,
    managedKeyId,
    modelConfig.decisionRouting?.defaultModel,
    selectedModelIds,
    snapshot.models,
  ]);

  const isSigningIn = signingIn || snapshot.status === 'signing-in';
  const isConnected = snapshot.status === 'connected' || snapshot.hasStoredKey;
  const actionBusy = loadingSnapshot || refreshingModels || syncing || signingOut;
  const activeBrowserFallback =
    snapshot.status === 'signing-in' ? snapshot.browserFallback : undefined;

  useEffect(() => {
    if (!isSigningIn || cancelling || loadingSnapshot) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pollSeq = signInSeqRef.current;

    const poll = async () => {
      try {
        const next = await api.getSnapshot();
        if (stopped || !mountedRef.current || pollSeq !== signInSeqRef.current) return;
        if (next.status === 'signing-in') {
          setSnapshot(next);
          timer = setTimeout(() => void poll(), OPENROUTER_SIGNIN_POLL_MS);
          return;
        }
        if (signingIn) {
          timer = setTimeout(() => void poll(), OPENROUTER_SIGNIN_POLL_MS);
          return;
        }
        setSnapshot(next);
        if (next.status === 'connected') {
          void reloadConfig();
        }
      } catch {
        if (!stopped && mountedRef.current && pollSeq === signInSeqRef.current) {
          timer = setTimeout(() => void poll(), OPENROUTER_SIGNIN_POLL_MS);
        }
      }
    };

    timer = setTimeout(() => void poll(), OPENROUTER_SIGNIN_POLL_MS);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api, cancelling, isSigningIn, loadingSnapshot, reloadConfig, signingIn]);

  const filteredModels = useMemo(() => {
    if (filter === 'free') return snapshot.models.filter((m) => m.isFree);
    if (filter === 'uncensored') return snapshot.models.filter((m) => m.uncensored);
    return snapshot.models;
  }, [filter, snapshot.models]);

  const freeCount = useMemo(
    () => snapshot.models.filter((m) => m.isFree).length,
    [snapshot.models],
  );
  const uncensoredCount = useMemo(
    () => snapshot.models.filter((m) => m.uncensored).length,
    [snapshot.models],
  );

  const handleSignIn = useCallback(async () => {
    if (isSigningIn || actionBusy) return;
    const seq = ++signInSeqRef.current;
    setFeedback(null);
    setSigningIn(true);
    setSnapshot((prev) => ({
      ...prev,
      status: 'signing-in',
      browserFallback: undefined,
      error: undefined,
      errorCode: undefined,
    }));
    try {
      const result = await api.signIn({ autoSyncConnection: true });
      if (!mountedRef.current || seq !== signInSeqRef.current) return;
      if (result.snapshot) {
        setSnapshot(result.snapshot);
      }
      if (result.ok) {
        setCustomSelectedIds(null);
        setCustomDefaultModelId(null);
        await reloadConfig();
        if (!mountedRef.current || seq !== signInSeqRef.current) return;
        setFeedback({ intent: 'success', text: t('openrouter.signInSuccess') });
      } else if (result.cancelled || result.errorCode === 'cancelled') {
        if (!result.snapshot) {
          setSnapshot((prev) => ({
            ...prev,
            status: prev.hasStoredKey ? 'connected' : 'disconnected',
            attemptId: undefined,
            browserFallback: undefined,
          }));
        }
        setFeedback({ intent: 'warning', text: t('openrouter.cancelledNotice') });
      } else {
        if (!result.snapshot) {
          setSnapshot((prev) => ({
            ...prev,
            status: 'error',
            attemptId: undefined,
            browserFallback: undefined,
            errorCode: result.errorCode,
            error: result.error,
          }));
        }
        setFeedback({
          intent: 'error',
          text: localizeOpenRouterError(result.errorCode, result.error, t),
        });
      }
    } catch {
      if (!mountedRef.current || seq !== signInSeqRef.current) return;
      setSnapshot((prev) => ({
        ...prev,
        status: 'error',
        attemptId: undefined,
        browserFallback: undefined,
        errorCode: 'operation-failed',
        error: 'operation-failed',
      }));
      setFeedback({
        intent: 'error',
        text: t('openrouter.errors.operation-failed'),
      });
    } finally {
      if (mountedRef.current && seq === signInSeqRef.current) {
        setSigningIn(false);
      }
    }
  }, [actionBusy, api, isSigningIn, reloadConfig, t]);

  const handleCancelSignIn = useCallback(async () => {
    if (cancelling) return;
    signInSeqRef.current += 1;
    setCancelling(true);
    try {
      const res = await api.cancelSignIn(
        snapshot.attemptId ? { attemptId: snapshot.attemptId } : undefined,
      );
      if (!mountedRef.current) return;
      if (res.snapshot) {
        setSnapshot(res.snapshot);
      } else {
        setSnapshot((prev) => ({
          ...prev,
          status: prev.hasStoredKey ? 'connected' : 'disconnected',
          attemptId: undefined,
          browserFallback: undefined,
        }));
      }
      setSigningIn(false);
      setFeedback({ intent: 'warning', text: t('openrouter.cancelledNotice') });
    } finally {
      if (mountedRef.current) {
        setCancelling(false);
      }
    }
  }, [api, cancelling, snapshot.attemptId, t]);

  const handleRefreshModels = useCallback(async () => {
    if (actionBusy || isSigningIn) return;
    setFeedback(null);
    setRefreshingModels(true);
    try {
      const res = await api.listDecisionModels({ refresh: true });
      if (!mountedRef.current) return;
      if (res.ok) {
        setSnapshot((prev) => (res.snapshot ? res.snapshot : { ...prev, models: res.models }));
      } else {
        setFeedback({
          intent: 'error',
          text: localizeOpenRouterError(res.errorCode, res.error, t),
        });
      }
    } finally {
      if (mountedRef.current) setRefreshingModels(false);
    }
  }, [actionBusy, api, isSigningIn, t]);

  const handleToggleModel = (modelId: string, checked: boolean) => {
    const next = checked
      ? selectedModelIds.includes(modelId)
        ? selectedModelIds
        : [...selectedModelIds, modelId]
      : selectedModelIds.filter((id) => id !== modelId);
    setCustomSelectedIds(next);
    if (!checked && defaultModelId === modelId) {
      setCustomDefaultModelId(next[0] ?? '');
    } else if (checked && !defaultModelId) {
      setCustomDefaultModelId(modelId);
    }
  };

  const handleSyncConnection = useCallback(async () => {
    if (actionBusy || isSigningIn) return;
    setFeedback(null);
    setSyncing(true);
    const chosenDefault = defaultModelId.trim();
    const enabledSet = new Set(selectedModelIds);
    if (chosenDefault) enabledSet.add(chosenDefault);
    const enabledModelIds = Array.from(enabledSet);

    try {
      const shouldBindJudges = Boolean(chosenDefault && bindJudges);
      const res = await api.syncConnection({
        keyId: managedKeyId,
        endpoint: snapshot.endpoint || OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        enabledModelIds,
        ...(chosenDefault ? { bindDefaultDecisionModelId: chosenDefault } : {}),
        ...(shouldBindJudges
          ? {
              bindClassifierModelId: chosenDefault,
              bindEvaluatorModelId: chosenDefault,
            }
          : {}),
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setSnapshot(res.snapshot);
        await reloadConfig();
        if (!mountedRef.current) return;
        setFeedback({
          intent: 'success',
          text: t(
            shouldBindJudges
              ? 'modelRoles.openrouterSyncWithJudgesSuccess'
              : 'openrouter.syncSuccess',
            { count: res.enabledModelIds.length },
          ),
        });
      } else {
        if (res.snapshot) setSnapshot(res.snapshot);
        setFeedback({
          intent: 'error',
          text: localizeOpenRouterError(res.errorCode, res.error, t),
        });
      }
    } finally {
      if (mountedRef.current) setSyncing(false);
    }
  }, [
    actionBusy,
    api,
    bindJudges,
    defaultModelId,
    isSigningIn,
    managedKeyId,
    reloadConfig,
    selectedModelIds,
    snapshot.endpoint,
    t,
  ]);

  const handleSignOut = useCallback(async () => {
    if (actionBusy || isSigningIn) return;
    setFeedback(null);
    setSigningOut(true);
    try {
      const res = await api.signOut();
      if (!mountedRef.current) return;
      setSnapshot(res.snapshot);
      if (res.ok) {
        setCustomSelectedIds(null);
        setCustomDefaultModelId(null);
        await reloadConfig();
        if (!mountedRef.current) return;
        setFeedback({ intent: 'warning', text: t('openrouter.signedOutNotice') });
      } else {
        setFeedback({
          intent: 'error',
          text: localizeOpenRouterError(res.snapshot.errorCode, res.error, t),
        });
      }
    } finally {
      if (mountedRef.current) setSigningOut(false);
    }
  }, [actionBusy, api, isSigningIn, reloadConfig, t]);

  const statusBadgeColor =
    snapshot.status === 'connected'
      ? 'success'
      : snapshot.status === 'signing-in' || isSigningIn
        ? 'informative'
        : snapshot.status === 'error'
          ? 'danger'
          : 'subtle';

  const statusKey = isSigningIn ? 'signing-in' : snapshot.status;

  const creditText = useMemo(() => {
    if (snapshot.creditRemainingUsd !== undefined && snapshot.creditRemainingUsd !== null) {
      if (snapshot.creditLimitUsd !== undefined && snapshot.creditLimitUsd !== null) {
        return t('openrouter.creditsRemainingWithCap', {
          remaining: formatUsdAmount(snapshot.creditRemainingUsd),
          limit: formatUsdAmount(snapshot.creditLimitUsd),
        });
      }
      return t('openrouter.creditsRemainingOnly', {
        remaining: formatUsdAmount(snapshot.creditRemainingUsd),
      });
    }
    if (isConnected && snapshot.creditLimitUsd === null) {
      return t('openrouter.creditsUnlimited');
    }
    return null;
  }, [isConnected, snapshot.creditLimitUsd, snapshot.creditRemainingUsd, t]);

  const snapshotErrorMessage =
    !feedback && snapshot.status === 'error'
      ? localizeOpenRouterError(snapshot.errorCode, snapshot.error, t)
      : null;

  const hasConnectedMeta = Boolean(snapshot.keyLabel || creditText || snapshot.isFreeTier);

  return (
    <SettingsGroup
      className="openrouter-oauth-group"
      title={
        <span className="openrouter-group-title-wrap">
          <span>{t('openrouter.title')}</span>
          <Tooltip label={t('modelRoles.openrouterChannelDistinctionDesc')} multiline>
            <span
              className="openrouter-info-trigger"
              role="img"
              tabIndex={0}
              aria-label={t('modelRoles.openrouterChannelDistinctionTitle')}
              data-testid="openrouter-channel-distinction"
            >
              <FluentIcon name="info" />
            </span>
          </Tooltip>
        </span>
      }
      description={t('openrouter.description')}
    >
      {feedback ? (
        <MessageBar
          layout="multiline"
          intent={feedback.intent}
          role="status"
          className="provider-message"
        >
          <MessageBarBody>{feedback.text}</MessageBarBody>
          <MessageBarActions
            containerAction={
              <Button
                type="button"
                appearance="transparent"
                size="small"
                icon={<FluentIcon name="close" />}
                aria-label={t('settings.dismiss')}
                onClick={() => setFeedback(null)}
              />
            }
          />
        </MessageBar>
      ) : snapshotErrorMessage ? (
        <MessageBar layout="multiline" intent="error" role="alert" className="provider-message">
          <MessageBarBody>{snapshotErrorMessage}</MessageBarBody>
        </MessageBar>
      ) : null}

      <SettingsCard
        icon={<FluentIcon name="key" />}
        header={
          <span className="openrouter-card-header" role="status" aria-live="polite">
            <span>{t('openrouter.authCardTitle')}</span>
            <Badge appearance="tint" color={statusBadgeColor} size="small">
              {t(`openrouter.status.${statusKey}`)}
            </Badge>
          </span>
        }
        description={
          hasConnectedMeta ? (
            <span
              className="openrouter-oauth-meta"
              title={snapshot.endpoint || OPENROUTER_DECISIONS_DEFAULT_ENDPOINT}
            >
              {snapshot.keyLabel ? (
                <span className="openrouter-oauth-meta__label">{snapshot.keyLabel}</span>
              ) : null}
              {creditText ? (
                <Badge appearance="outline" color="brand" size="small">
                  {creditText}
                </Badge>
              ) : null}
              {snapshot.isFreeTier ? (
                <Badge appearance="tint" color="success" size="small">
                  {t('openrouter.freeTierBadge')}
                </Badge>
              ) : null}
            </span>
          ) : (
            <span title={snapshot.endpoint || OPENROUTER_DECISIONS_DEFAULT_ENDPOINT}>
              {t('openrouter.disconnectedHint')}
            </span>
          )
        }
        action={
          <div className="openrouter-oauth-actions">
            {isSigningIn ? (
              <>
                <Spinner size="tiny" label={t('openrouter.signingInHint')} />
                <Button
                  type="button"
                  appearance="secondary"
                  disabled={cancelling}
                  onClick={() => void handleCancelSignIn()}
                >
                  {t('openrouter.cancelSignIn')}
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  appearance="secondary"
                  icon={<FluentIcon name="openInNew" />}
                  disabled={actionBusy}
                  onClick={() => void handleSignIn()}
                >
                  {t(isConnected ? 'openrouter.reauthorize' : 'openrouter.signIn')}
                </Button>
                {isConnected ? (
                  <>
                    <Button
                      type="button"
                      appearance="secondary"
                      icon={<FluentIcon name="refresh" />}
                      disabled={actionBusy}
                      onClick={() => void handleRefreshModels()}
                    >
                      {t('openrouter.refreshModels')}
                    </Button>
                    <Button
                      type="button"
                      appearance="subtle"
                      disabled={actionBusy}
                      onClick={() => void handleSignOut()}
                    >
                      {t('openrouter.signOut')}
                    </Button>
                  </>
                ) : null}
              </>
            )}
          </div>
        }
      >
        {activeBrowserFallback ? (
          <OAuthBrowserFallbackCard browserFallback={activeBrowserFallback} t={t} />
        ) : null}
      </SettingsCard>

      {isConnected || snapshot.models.length > 0 ? (
        <SettingsCard
          icon={<FluentIcon name="sparkle" />}
          header={t('openrouter.modelsCardTitle')}
          description={t('openrouter.modelsCardDesc', {
            total: snapshot.models.length,
            free: freeCount,
            uncensored: uncensoredCount,
          })}
          layout="stacked"
        >
          {snapshot.models.length > 0 ? (
            <div className="openrouter-models-panel">
              <div
                className="openrouter-filter-bar"
                role="group"
                aria-label={t('openrouter.filterGroupLabel')}
              >
                <Button
                  type="button"
                  size="small"
                  appearance={filter === 'all' ? 'primary' : 'subtle'}
                  onClick={() => setFilter('all')}
                >
                  {t('openrouter.filterAll', { count: snapshot.models.length })}
                </Button>
                <Button
                  type="button"
                  size="small"
                  appearance={filter === 'free' ? 'primary' : 'subtle'}
                  onClick={() => setFilter('free')}
                >
                  {t('openrouter.filterFree', { count: freeCount })}
                </Button>
                <Button
                  type="button"
                  size="small"
                  appearance={filter === 'uncensored' ? 'primary' : 'subtle'}
                  onClick={() => setFilter('uncensored')}
                >
                  {t('openrouter.filterUncensored', { count: uncensoredCount })}
                </Button>
              </div>

              <div className="openrouter-model-list" role="list">
                {filteredModels.length === 0 ? (
                  <p className="openrouter-models-empty">{t('openrouter.filterEmpty')}</p>
                ) : (
                  filteredModels.map((model) => {
                    const checked = selectedModelIds.includes(model.id);
                    const isDefault = defaultModelId === model.id;
                    return (
                      <div
                        key={model.id}
                        role="listitem"
                        className={`openrouter-model-row${checked ? ' is-selected' : ''}`}
                      >
                        <Checkbox
                          checked={checked}
                          label={model.name}
                          aria-label={t('openrouter.selectModelAria', { name: model.name })}
                          onChange={(_, data) => handleToggleModel(model.id, data.checked === true)}
                        />
                        <span className="openrouter-model-row__id">{model.id}</span>
                        <span className="openrouter-model-row__badges">
                          {model.isFree ? (
                            <Badge appearance="tint" color="success" size="small">
                              {t('openrouter.badgeFree')}
                            </Badge>
                          ) : null}
                          {model.uncensored ? (
                            <Badge appearance="tint" color="warning" size="small">
                              {t('openrouter.badgeUncensored')}
                            </Badge>
                          ) : null}
                          {model.supportsImages ? (
                            <Badge appearance="outline" color="informative" size="small">
                              {t('openrouter.badgeVision')}
                            </Badge>
                          ) : null}
                          {model.contextLength ? (
                            <span className="openrouter-model-row__ctx">
                              {t('openrouter.contextShort', {
                                tokens: formatTokenCount(model.contextLength),
                              })}
                            </span>
                          ) : null}
                          {isDefault ? (
                            <Badge appearance="tint" color="brand" size="small">
                              {t('openrouter.badgeDefaultTarget')}
                            </Badge>
                          ) : null}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="openrouter-sync-bar">
                <label className="openrouter-sync-bar__field" htmlFor={defaultSelectId}>
                  <span className="openrouter-sync-bar__label">
                    {t('openrouter.defaultDecisionLabel')}
                  </span>
                  <Select
                    id={defaultSelectId}
                    className="openrouter-default-select"
                    aria-label={t('openrouter.defaultDecisionLabel')}
                    value={defaultModelId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setCustomDefaultModelId(nextId);
                      if (nextId && !selectedModelIds.includes(nextId)) {
                        setCustomSelectedIds([...selectedModelIds, nextId]);
                      }
                    }}
                  >
                    <option value="">{t('openrouter.defaultDecisionNone')}</option>
                    {snapshot.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} ({m.id})
                      </option>
                    ))}
                  </Select>
                </label>

                <div className="openrouter-bind-judges">
                  <Checkbox
                    data-testid="openrouter-bind-judges-checkbox"
                    checked={bindJudges}
                    disabled={!defaultModelId || actionBusy || isSigningIn}
                    label={t('modelRoles.openrouterBindJudgesLabel')}
                    onChange={(_, data) => setBindJudges(data.checked === true)}
                  />
                  <span className="openrouter-bind-judges__desc">
                    {t('modelRoles.openrouterBindJudgesDesc')}
                  </span>
                </div>

                <div className="openrouter-sync-bar__actions">
                  <Button
                    type="button"
                    appearance="primary"
                    icon={<FluentIcon name="check" />}
                    disabled={
                      actionBusy ||
                      isSigningIn ||
                      (selectedModelIds.length === 0 && !defaultModelId)
                    }
                    onClick={() => void handleSyncConnection()}
                  >
                    {t('openrouter.syncAndBindDefault')}
                  </Button>
                  {onOpenAssignments ? (
                    <Button type="button" appearance="secondary" onClick={onOpenAssignments}>
                      {t('openrouter.openAssignments')}
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          ) : (
            <p className="openrouter-models-empty">{t('openrouter.noModelsYet')}</p>
          )}
        </SettingsCard>
      ) : null}
    </SettingsGroup>
  );
}
