import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FluentIcon, Button } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useCouncilMemberStates, type CouncilMemberState } from './councilMemberState';
import { useLeaderDisplayName } from './useLeaderDisplayName';

type Props = {
  onOpenDrafts?: () => void;
};

interface CouncilSeatSummary {
  key: string;
  perspective: string;
  modelId: string;
  status: CouncilMemberState['status'];
  reason?: string;
}

export function CouncilStatusBanner({ onOpenDrafts }: Props) {
  const {
    resolvedLocale,
    agentCreationMode,
    setAgentCreationMode,
    activeSessionRunning,
    modelConfig,
    loadModelConfig,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      agentCreationMode: s.agentCreationMode === true,
      setAgentCreationMode: s.setAgentCreationMode,
      activeSessionRunning: s.activeSessionRunning,
      modelConfig: s.modelConfig,
      loadModelConfig: s.loadModelConfig,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const leaderDisplayName = useLeaderDisplayName(t);
  const councilStates = useCouncilMemberStates();

  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const drawerId = useId();
  const loadedConfigRef = useRef(false);

  useEffect(() => {
    if (!agentCreationMode || loadedConfigRef.current) return;
    const hasPools = modelConfig?.pools && Object.keys(modelConfig.pools).length > 0;
    const hasKeys = Array.isArray(modelConfig?.keys) && modelConfig.keys.length > 0;
    if (!hasPools && !hasKeys && typeof loadModelConfig === 'function') {
      loadedConfigRef.current = true;
      void loadModelConfig();
    }
  }, [agentCreationMode, modelConfig, loadModelConfig]);

  const activePool = useMemo(() => {
    const pools = modelConfig?.pools ?? {};
    const entries = Object.entries(pools).filter(
      ([, refs]) => Array.isArray(refs) && refs.length > 0,
    );
    if (entries.length === 0) return null;
    const [poolName, refs] = entries[0]!;
    const keyNameMap = new Map<string, string>();
    for (const k of modelConfig?.keys ?? []) {
      if (k?.id && k?.name) keyNameMap.set(k.id, k.name);
    }
    return {
      name: poolName,
      items: refs.map((ref) => ({
        keyId: ref.keyId,
        providerLabel: keyNameMap.get(ref.keyId) ?? ref.keyId,
        modelId: ref.modelId,
      })),
    };
  }, [modelConfig]);

  const seats = useMemo<CouncilSeatSummary[]>(() => {
    if (!Array.isArray(councilStates) || councilStates.length === 0) return [];
    return councilStates.map((state, idx) => ({
      key:
        state.key ||
        state.childSessionId ||
        state.memberId ||
        state.planEntryId ||
        `${state.role ?? 'seat'}-${idx}`,
      perspective:
        state.perspective?.trim() || t('workbench.council.seatFallback', { index: idx + 1 }),
      modelId: state.modelId?.trim() || t('workbench.council.defaultModel'),
      status: state.status,
      reason: state.reason?.trim() || undefined,
    }));
  }, [councilStates, t]);

  const activeSeatCount = useMemo(
    () => seats.filter((s) => s.status === 'running' || s.status === 'queued').length,
    [seats],
  );
  const expanded = userExpanded ?? seats.length > 0;

  if (!agentCreationMode) return null;

  return (
    <section
      className={`wb-council-banner${expanded ? ' is-expanded' : ''}`}
      aria-label={t('workbench.council.title')}
    >
      <div className="wb-council-banner__bar">
        <div className="wb-council-banner__summary">
          <span className="wb-council-banner__badge">
            <span className="wb-council-banner__sparkle" aria-hidden="true">
              ✦
            </span>
            {t('workbench.council.title')}
          </span>
          <span className="wb-council-banner__pill">
            {activePool
              ? t('workbench.council.poolSummary', {
                  name: activePool.name,
                  count: activePool.items.length,
                })
              : t('workbench.council.defaultDispatchSlot')}
          </span>
          {seats.length > 0 && (
            <span className="wb-council-banner__pill wb-council-banner__pill--seats">
              <FluentIcon name="people" />
              {activeSeatCount > 0
                ? t('workbench.council.roundSummaryActive', {
                    active: activeSeatCount,
                    count: seats.length,
                  })
                : t('workbench.council.roundSummarySettled', { count: seats.length })}
            </span>
          )}
        </div>
        <div className="wb-council-banner__actions">
          <button
            type="button"
            className="wb-council-banner__btn"
            aria-expanded={expanded}
            aria-controls={expanded ? drawerId : undefined}
            onClick={() => setUserExpanded(!expanded)}
          >
            {expanded ? t('workbench.council.hideLineup') : t('workbench.council.showLineup')}
            <FluentIcon
              name="chevronDown"
              className={`agent-collapse-chevron${expanded ? ' is-open' : ''}`}
            />
          </button>
          {onOpenDrafts && (
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="wb-council-banner__btn"
              onClick={onOpenDrafts}
            >
              {t('workbench.council.viewDrafts')}
            </Button>
          )}
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="wb-council-banner__btn wb-council-banner__btn--close"
            disabled={activeSessionRunning}
            onClick={() => {
              void setAgentCreationMode(false);
            }}
            title={t('workbench.council.exitCreationMode')}
            aria-label={t('workbench.council.exitCreationMode')}
          >
            {t('workbench.council.offShort')}
            <FluentIcon name="close" />
          </Button>
        </div>
      </div>

      <SpringCollapse open={expanded} id={drawerId} className="agent-collapse-host">
        <div className="wb-council-banner__drawer">
          <div className="wb-council-banner__section">
            <div className="wb-council-banner__section-title">
              {t('workbench.council.activePoolLineupTitle')}
            </div>
            {activePool ? (
              <div className="wb-council-pool-list">
                {activePool.items.map((item, idx) => (
                  <span
                    key={`${item.keyId}-${item.modelId}-${idx}`}
                    className="wb-council-pool-chip"
                  >
                    <span className="wb-council-pool-chip__provider">{item.providerLabel}</span>
                    <span className="wb-council-pool-chip__sep">/</span>
                    <span className="wb-council-pool-chip__model">{item.modelId}</span>
                  </span>
                ))}
              </div>
            ) : (
              <div className="wb-council-empty-guide">{t('workbench.council.emptyPoolGuide')}</div>
            )}
          </div>

          <div className="wb-council-banner__section">
            <div className="wb-council-banner__section-title">
              {t('workbench.council.sessionSeatsTitle')}
            </div>
            {seats.length > 0 ? (
              <div
                className="wb-council-seat-grid"
                role="list"
                aria-label={t('workbench.council.seatsAriaLabel')}
              >
                {seats.map((seat) => {
                  const statusLabel = t(`workbench.council.status.${seat.status}`);
                  const reasonText = seat.reason
                    ? t('workbench.council.reasonLabel', { reason: seat.reason })
                    : undefined;
                  return (
                    <div
                      key={seat.key}
                      role="listitem"
                      className={`wb-council-seat-card is-${seat.status}${seat.status === 'running' ? ' is-speaking' : ''}`}
                      data-council-status={seat.status}
                      title={
                        reasonText
                          ? `${seat.perspective} · ${statusLabel} — ${reasonText}`
                          : `${seat.perspective} · ${statusLabel}`
                      }
                    >
                      <div className="wb-council-seat-card__role">
                        <FluentIcon name="people" />
                        <span>{seat.perspective}</span>
                      </div>
                      <div className="wb-council-seat-card__meta">
                        <span className="wb-council-seat-card__model">
                          <FluentIcon name="bot" />
                          <span className="wb-council-seat-card__model-text">{seat.modelId}</span>
                        </span>
                        <span
                          className={`wb-council-seat-card__status is-${seat.status}${seat.status === 'running' ? ' is-speaking' : ''}`}
                          data-council-status={seat.status}
                        >
                          {statusLabel}
                        </span>
                      </div>
                      {reasonText && (
                        <div className="wb-council-seat-card__reason" role="note">
                          {reasonText}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="wb-council-empty-guide">
                {t('workbench.council.emptySeatsGuide', { name: leaderDisplayName })}
              </div>
            )}
          </div>
        </div>
      </SpringCollapse>
    </section>
  );
}
