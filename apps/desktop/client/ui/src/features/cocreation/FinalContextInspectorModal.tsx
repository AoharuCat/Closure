import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Divider,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Tab,
  TabList,
} from '../../shared/components/fluent';
import {
  AppDialog,
  EmptyState,
  LoadingState,
  MarkdownView,
  requestConfirm,
  showAppToast,
} from '../../shared/components/shells';
import { ContentTransition } from '../../shared/components/motion';
import {
  clearFinalContextSnapshots,
  hasRecallPreviewBridge,
  listFinalContextSnapshots,
  type FinalContextSnapshotDto,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { clampPercent, localizeCocreationError, localizePruneReason } from './helpers';
import { DeliveryReceiptExemplarSummary } from './DeliveryReceiptExemplarSummary';
import './cocreation.css';

export interface FinalContextInspectorModalProps {
  open: boolean;
  onClose: () => void;
  projectPath?: string;
  sessionId?: string;
  readOnly?: boolean;
}

function resolveTierClass(tierName: string): string {
  const upper = tierName.toUpperCase();
  if (upper.startsWith('L0')) return 'cc-tier-fill--L0';
  if (upper.startsWith('L1')) return 'cc-tier-fill--L1';
  if (upper.startsWith('L2')) return 'cc-tier-fill--L2';
  if (upper.startsWith('L3')) return 'cc-tier-fill--L3';
  return '';
}

export function FinalContextInspectorModal({
  open,
  onClose,
  projectPath: explicitProjectPath,
  sessionId: explicitSessionId,
  readOnly = false,
}: FinalContextInspectorModalProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeSessionId = useAppStore((s) => s.agentSessionId ?? '');
  const { t } = useI18n(storeLocale);

  const projectPath = explicitProjectPath ?? storeProjectPath;
  const sessionId = explicitSessionId ?? storeSessionId;
  const bridgeReady = hasRecallPreviewBridge();

  const [maxSlots, setMaxSlots] = useState(5);
  const [slots, setSlots] = useState<readonly FinalContextSnapshotDto[]>([]);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const scopeEpochRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;

  const scopeKey = `${canonicalProjectKey(projectPath) ?? ''}\0${sessionId}`;
  const prevScopeKeyRef = useRef(scopeKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      scopeEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const scopeChanged = scopeKey !== prevScopeKeyRef.current;
    const justOpened = open && !wasOpenRef.current;
    const justClosed = !open && wasOpenRef.current;
    prevScopeKeyRef.current = scopeKey;
    wasOpenRef.current = open;

    if (scopeChanged || justClosed) {
      scopeEpochRef.current += 1;
      reqSeqRef.current += 1;
      setMaxSlots(5);
      setSlots([]);
      setSelectedSeq(null);
      setLoading(false);
      setClearing(false);
      setError(null);
      return;
    }

    if (justOpened) {
      setError(null);
    }
  }, [open, scopeKey]);

  const loadSnapshots = useCallback(async () => {
    if (!projectPath || !sessionId || !hasRecallPreviewBridge()) return;
    const reqSeq = ++reqSeqRef.current;
    const capturedScopeEpoch = scopeEpochRef.current;
    const capturedPath = projectPath;
    const capturedSessionId = sessionId;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    const startedWithStoreSession = Boolean(useAppStore.getState().agentSessionId);
    const isStillCurrent = () =>
      mountedRef.current &&
      openRef.current &&
      reqSeq === reqSeqRef.current &&
      capturedScopeEpoch === scopeEpochRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      activeSessionIdRef.current === capturedSessionId &&
      (!startedWithStoreProject ||
        explicitProjectPath !== undefined ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath)) &&
      (!startedWithStoreSession ||
        explicitSessionId !== undefined ||
        (useAppStore.getState().agentSessionId ?? '') === capturedSessionId);

    setLoading(true);
    setError(null);
    try {
      const res = await listFinalContextSnapshots({
        projectPath: capturedPath,
        sessionId: capturedSessionId,
      });
      if (!isStillCurrent()) return;
      setMaxSlots(res.maxSlots);
      setSlots(res.slots);
      setSelectedSeq((prev) => {
        if (prev !== null && res.slots.some((s) => s.slotSeq === prev)) return prev;
        return res.slots[0]?.slotSeq ?? null;
      });
    } catch (err) {
      if (!isStillCurrent()) return;
      setError(localizeCocreationError(err, t, 'cocreation.common.loadFailed'));
    } finally {
      if (isStillCurrent()) {
        setLoading(false);
      }
    }
  }, [explicitProjectPath, explicitSessionId, projectPath, sessionId, t]);

  useEffect(() => {
    if (open) {
      void loadSnapshots();
    }
  }, [loadSnapshots, open]);

  const activeSlot = useMemo(
    () => slots.find((s) => s.slotSeq === selectedSeq) ?? slots[0] ?? null,
    [selectedSeq, slots],
  );

  const handleClear = useCallback(async () => {
    if (!projectPath || !sessionId || readOnly) return;
    const capturedScopeEpoch = scopeEpochRef.current;
    const capturedPath = projectPath;
    const capturedSessionId = sessionId;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    const startedWithStoreSession = Boolean(useAppStore.getState().agentSessionId);
    const isScopeStillCurrent = () =>
      mountedRef.current &&
      openRef.current &&
      capturedScopeEpoch === scopeEpochRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      activeSessionIdRef.current === capturedSessionId &&
      (!startedWithStoreProject ||
        explicitProjectPath !== undefined ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath)) &&
      (!startedWithStoreSession ||
        explicitSessionId !== undefined ||
        (useAppStore.getState().agentSessionId ?? '') === capturedSessionId);

    const confirmed = await requestConfirm({
      title: t('cocreation.inspector.clearConfirmTitle'),
      message: t('cocreation.inspector.clearConfirmMessage'),
      confirmLabel: t('cocreation.inspector.clearAction'),
      cancelLabel: t('cocreation.common.cancel'),
      variant: 'warning',
    });
    if (!confirmed || !isScopeStillCurrent()) return;

    const reqSeq = ++reqSeqRef.current;
    const isRequestStillCurrent = () => isScopeStillCurrent() && reqSeq === reqSeqRef.current;

    setClearing(true);
    setError(null);
    try {
      await clearFinalContextSnapshots({
        projectPath: capturedPath,
        sessionId: capturedSessionId,
      });
      if (!isScopeStillCurrent()) return;
      if (isRequestStillCurrent()) {
        setSlots([]);
        setSelectedSeq(null);
      }
      showAppToast({
        level: 'success',
        message: t('cocreation.inspector.toast.cleared'),
      });
    } catch (err) {
      if (!isScopeStillCurrent()) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      if (isRequestStillCurrent()) {
        setError(msg);
      }
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (mountedRef.current && capturedScopeEpoch === scopeEpochRef.current) {
        setClearing(false);
      }
    }
  }, [explicitProjectPath, explicitSessionId, projectPath, readOnly, sessionId, t]);

  return (
    <AppDialog
      modalId="cocreation-final-context-modal"
      open={open}
      onClose={onClose}
      size="wide"
      iconName="code"
      title={t('cocreation.inspector.title')}
      subtitle={t('cocreation.inspector.subtitle', { maxSlots })}
      data-testid="cocreation-final-context-modal"
      headerActions={
        <>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="refresh" />}
            aria-label={t('cocreation.common.refresh')}
            disabled={loading || !bridgeReady || !projectPath || !sessionId}
            onClick={() => void loadSnapshots()}
          />
          {!readOnly && slots.length > 0 && (
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="delete" />}
              disabled={clearing}
              data-testid="inspector-clear-btn"
              onClick={() => void handleClear()}
            >
              {t('cocreation.inspector.clearAction')}
            </Button>
          )}
        </>
      }
      footer={
        <Button appearance="secondary" onClick={onClose}>
          {t('cocreation.common.close')}
        </Button>
      }
    >
      <div className="cc-stack">
        {error && (
          <MessageBar intent="error" layout="multiline" role="alert">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}

        {!bridgeReady || !projectPath || !sessionId ? (
          <EmptyState
            iconName="code"
            decorated={false}
            title={t('cocreation.inspector.noSessionTitle')}
            description={t('cocreation.inspector.noSessionDesc')}
          />
        ) : loading ? (
          <LoadingState
            variant="skeleton"
            rows={4}
            twoLine
            label={t('cocreation.common.loading')}
          />
        ) : slots.length === 0 || !activeSlot ? (
          <EmptyState
            iconName="code"
            decorated={false}
            title={t('cocreation.inspector.emptyTitle')}
            description={t('cocreation.inspector.emptyDesc', { maxSlots })}
          />
        ) : (
          <>
            <TabList
              size="small"
              appearance="subtle"
              className="cc-slot-strip"
              aria-label={t('cocreation.inspector.slotsAria')}
              selectedValue={String(activeSlot.slotSeq)}
              onTabSelect={(_, data) => {
                const parsed = Number(data.value);
                if (Number.isFinite(parsed)) setSelectedSeq(parsed);
              }}
            >
              {slots.map((slot) => (
                <Tab
                  key={slot.slotSeq}
                  value={String(slot.slotSeq)}
                  data-testid={`inspector-slot-tab-${slot.slotSeq}`}
                >
                  {t('cocreation.inspector.slotLabel', {
                    seq: slot.slotSeq,
                    percent: Math.round(slot.utilizationPercent),
                  })}
                </Tab>
              ))}
            </TabList>

            <ContentTransition transitionKey={activeSlot.slotSeq} className="cc-stack">
              <div className="cc-kpi-grid">
                <div className="cc-kpi-tile">
                  <span className="cc-kpi-label">{t('cocreation.inspector.kpi.utilization')}</span>
                  <span
                    className={`cc-kpi-value${activeSlot.utilizationPercent >= 85 ? ' cc-kpi-value--warning' : ' cc-kpi-value--accent'}`}
                  >
                    {Math.round(activeSlot.utilizationPercent)}%
                  </span>
                </div>
                <div className="cc-kpi-tile">
                  <span className="cc-kpi-label">{t('cocreation.inspector.kpi.tokens')}</span>
                  <span className="cc-kpi-value">
                    {activeSlot.totalEstimatedTokens} / {activeSlot.contextWindowTokens}
                  </span>
                </div>
                <div className="cc-kpi-tile">
                  <span className="cc-kpi-label">{t('cocreation.inspector.kpi.compaction')}</span>
                  <span className="cc-kpi-value">{activeSlot.compactionEpoch}</span>
                </div>
                <div className="cc-kpi-tile">
                  <span className="cc-kpi-label">{t('cocreation.inspector.kpi.redactions')}</span>
                  <span className="cc-kpi-value cc-kpi-value--success">
                    {activeSlot.redactionCount}
                  </span>
                </div>
              </div>

              <section className="cc-surface-card">
                <div className="cc-section-header">
                  <h3 className="cc-section-title">
                    <FluentIcon name="dataUsage" />
                    {t('cocreation.inspector.tierBreakdownTitle')}
                  </h3>
                  <span className="cc-mono cc-muted">
                    {t('cocreation.inspector.turnMeta', {
                      turnId: activeSlot.turnId,
                      sha: activeSlot.payloadSha256.slice(0, 12),
                    })}
                  </span>
                </div>

                <div className="cc-stacked-bar" aria-hidden="true">
                  {activeSlot.tiers.map((tier) => (
                    <div
                      key={tier.tier}
                      className={`cc-stacked-seg cc-tier-fill ${resolveTierClass(tier.tier)}`}
                      style={{ width: `${clampPercent(tier.sharePercent)}%` }}
                    />
                  ))}
                </div>

                <div className="cc-tier-bars">
                  {activeSlot.tiers.map((tier) => (
                    <div key={tier.tier} className="cc-tier-row">
                      <span className="cc-tier-name">{tier.tier}</span>
                      <div className="cc-tier-track" aria-hidden="true">
                        <div
                          className={`cc-tier-fill ${resolveTierClass(tier.tier)}`}
                          style={{ width: `${clampPercent(tier.sharePercent)}%` }}
                        />
                      </div>
                      <span className="cc-tier-stat">
                        {t('cocreation.inspector.tierStat', {
                          tokens: tier.tokens,
                          percent: Math.round(tier.sharePercent),
                          items: tier.itemCount,
                        })}
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              {activeSlot.prunedItems.length > 0 && (
                <section className="cc-surface-card">
                  <h3 className="cc-section-title">
                    <FluentIcon name="cut" />
                    {t('cocreation.inspector.prunedTitle', {
                      count: activeSlot.prunedItems.length,
                    })}
                  </h3>
                  <div className="cc-stack cc-stack--tight">
                    {activeSlot.prunedItems.map((item, idx) => (
                      <div
                        key={`${item.label}-${idx}`}
                        className="cc-row cc-row--between cc-row--wrap"
                      >
                        <span className="cc-mono">{item.label}</span>
                        <div className="cc-row">
                          <Badge size="small" appearance="tint" color="subtle">
                            {localizePruneReason(item.reason, t)}
                          </Badge>
                          <Badge size="small" appearance="tint" color="informative">
                            {t('cocreation.inspector.savedTokens', { tokens: item.savedTokens })}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <DeliveryReceiptExemplarSummary slot={activeSlot} t={t} />

              <section className="cc-surface-card cc-surface-card--opaque">
                <div className="cc-section-header">
                  <h3 className="cc-section-title">
                    <FluentIcon name="shield" />
                    {t('cocreation.inspector.payloadTitle')}
                  </h3>
                  <Badge size="small" appearance="tint" color="success">
                    {t('cocreation.inspector.sanitizedBadge')}
                  </Badge>
                </div>
                <Divider />
                <div
                  className="cc-scroll-box cc-scroll-box--tall"
                  data-testid="inspector-payload-view"
                >
                  <MarkdownView content={activeSlot.payloadDigest} compact />
                </div>
              </section>
            </ContentTransition>
          </>
        )}
      </div>
    </AppDialog>
  );
}

export default FinalContextInspectorModal;
