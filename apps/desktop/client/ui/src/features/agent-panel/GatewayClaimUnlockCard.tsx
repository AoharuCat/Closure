import './agent-narrative-incidents.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Badge, Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import {
  hasResourceBlockedSignal,
  listGatewayClaims,
  releaseGatewayClaim,
  type GatewayBlockedClaimItem,
} from '../../shared/api/gatewayClaims';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { toolLabel } from './toolMeta';

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

function formatResourceScope(resourceId: string, t: TranslateFn): string {
  const trimmed = resourceId.trim();
  if (trimmed.startsWith('mutation:')) return t('agent.gatewayClaimUnlock.scopeProjectMutation');
  if (trimmed.startsWith('file:'))
    return t('agent.gatewayClaimUnlock.scopeFile', { path: trimmed.slice('file:'.length) });
  if (trimmed.startsWith('field:'))
    return t('agent.gatewayClaimUnlock.scopeField', { field: trimmed.slice('field:'.length) });
  if (trimmed.startsWith('batch:')) return t('agent.gatewayClaimUnlock.scopeBatch');
  if (trimmed.startsWith('media:')) return t('agent.gatewayClaimUnlock.scopeMedia');
  return t('agent.gatewayClaimUnlock.scopeGeneric', { resource: trimmed });
}
function formatClaimTimestamp(raw: string, locale: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return trimmed;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(parsed));
  } catch {
    return trimmed;
  }
}
function formatClaimDetail(detail: string, t: TranslateFn): string {
  const trimmed = detail.trim();
  if (!trimmed) return t('agent.gatewayClaimUnlock.reasonGeneric');
  if (/unproven-builtin-effect/i.test(trimmed))
    return t('agent.gatewayClaimUnlock.reasonUnprovenBuiltin');
  const localized = renderAgentErrorMessage(trimmed, (k) => t(k));
  if (localized !== trimmed) return localized;
  if (/^[a-z0-9_-]+:[a-z0-9_:-]+/i.test(trimmed))
    return t('agent.gatewayClaimUnlock.reasonGeneric');
  return trimmed;
}

export function GatewayClaimUnlockCard() {
  const s = useAppStore(
    useShallow((st) => ({
      projectPath: st.currentProject?.path,
      projectOpenEpoch: st.projectOpenEpoch,
      isSandboxShowcase: Boolean(
        (st.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
      ),
      agentSessionId: st.agentSessionId,
      agentError: st.agentError,
      runtimeIncidentCards: st.runtimeIncidentCards,
      agentMessages: st.agentMessages,
      resolvedLocale: st.resolvedLocale,
    })),
  );
  const { t } = useI18n(s.resolvedLocale);
  const [claims, setClaims] = useState<GatewayBlockedClaimItem[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [unlockingId, setUnlockingId] = useState<string | null>(null);
  const [errorByResource, setErrorByResource] = useState<Record<string, string>>({});
  const mountedRef = useRef(true);
  const projectScopeRef = useRef(0);
  const reqSeqRef = useRef(0);
  const unlockInFlightRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      projectScopeRef.current += 1;
      reqSeqRef.current += 1;
      unlockInFlightRef.current = null;
    };
  }, []);

  const blockedSignalKey = useMemo(() => {
    let count = 0;
    if (hasResourceBlockedSignal(s.agentError)) count += 1;
    for (const card of s.runtimeIncidentCards ?? []) {
      if (hasResourceBlockedSignal(card.summary)) count += 1;
    }
    for (const msg of s.agentMessages.slice(-8)) {
      const nativeErr =
        msg.nativeOutcome && 'errorMessage' in msg.nativeOutcome
          ? msg.nativeOutcome.errorMessage
          : undefined;
      if (hasResourceBlockedSignal(nativeErr)) count += 1;
      for (const tr of msg.toolResults ?? []) {
        if (hasResourceBlockedSignal(tr.output)) count += 1;
      }
    }
    return count;
  }, [s.agentError, s.runtimeIncidentCards, s.agentMessages]);

  const loadClaims = useCallback(async () => {
    if (!s.projectPath || s.isSandboxShowcase) {
      setClaims([]);
      setErrorByResource({});
      return;
    }
    const scopeId = projectScopeRef.current;
    const seq = ++reqSeqRef.current;
    setRefreshing(true);
    try {
      const next = await listGatewayClaims();
      if (!mountedRef.current || projectScopeRef.current !== scopeId || reqSeqRef.current !== seq)
        return;
      setClaims(next);
      setErrorByResource((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        const activeIds = new Set(next.map((item) => item.resourceId));
        return Object.fromEntries(Object.entries(prev).filter(([key]) => activeIds.has(key)));
      });
    } finally {
      if (mountedRef.current && projectScopeRef.current === scopeId && reqSeqRef.current === seq)
        setRefreshing(false);
    }
  }, [s.projectPath, s.isSandboxShowcase]);
  useEffect(() => {
    projectScopeRef.current += 1;
    reqSeqRef.current += 1;
    unlockInFlightRef.current = null;
    setClaims([]);
    setUnlockingId(null);
    setErrorByResource({});
    setRefreshing(false);
  }, [s.projectPath, s.projectOpenEpoch, s.isSandboxShowcase]);
  useEffect(() => {
    void loadClaims();
  }, [
    s.projectPath,
    s.projectOpenEpoch,
    s.isSandboxShowcase,
    s.agentSessionId,
    blockedSignalKey,
    loadClaims,
  ]);
  const handleUnlock = async (claim: GatewayBlockedClaimItem) => {
    if (unlockInFlightRef.current !== null) return;
    const scopeId = projectScopeRef.current;
    unlockInFlightRef.current = claim.resourceId;
    setUnlockingId(claim.resourceId);
    setErrorByResource((prev) => {
      if (!(claim.resourceId in prev)) return prev;
      const { [claim.resourceId]: _, ...rest } = prev;
      return rest;
    });
    try {
      const res = await releaseGatewayClaim({
        resourceId: claim.resourceId,
        reason: 'author-verified-unlock',
      });
      if (!mountedRef.current || projectScopeRef.current !== scopeId) return;
      if (res.ok) {
        useToastStore
          .getState()
          .showToast(t('agent.gatewayClaimUnlock.unlockSuccess'), 'success', 3500);
        const refreshSeq = ++reqSeqRef.current;
        const refreshed = await listGatewayClaims();
        if (!mountedRef.current || projectScopeRef.current !== scopeId) return;
        if (reqSeqRef.current === refreshSeq) {
          reqSeqRef.current += 1;
          setClaims(refreshed.filter((item) => item.resourceId !== claim.resourceId));
        } else {
          setClaims((prev) => prev.filter((item) => item.resourceId !== claim.resourceId));
        }
        return;
      }
      const localizedErr =
        res.error === 'unavailable'
          ? t('agent.gatewayClaimUnlock.unavailable')
          : renderAgentErrorMessage(res.error ?? '', (k) => t(k)) ||
            t('agent.gatewayClaimUnlock.reasonGeneric');
      const fullError = t('agent.gatewayClaimUnlock.unlockFailed', { error: localizedErr });
      setErrorByResource((prev) => ({ ...prev, [claim.resourceId]: fullError }));
      useToastStore.getState().showToast(fullError, 'error', 5000);
    } finally {
      if (mountedRef.current && projectScopeRef.current === scopeId) {
        unlockInFlightRef.current = null;
        setUnlockingId(null);
      }
    }
  };

  if (claims.length === 0) return null;

  return (
    <section
      className="runtime-incident-stack gateway-claim-stack"
      role="region"
      aria-label={t('agent.gatewayClaimUnlock.regionLabel')}
      data-testid="gateway-claim-unlock-stack"
    >
      {claims.map((claim) => {
        const friendlyTool = claim.toolId ? toolLabel(claim.toolId, (k) => t(k)) : '';
        const formattedTime = formatClaimTimestamp(claim.updatedAt, s.resolvedLocale);
        const inlineError = errorByResource[claim.resourceId];
        const isUnlocking = unlockingId === claim.resourceId;
        const busy = unlockingId !== null;
        return (
          <article
            key={claim.resourceId}
            className="agent-card runtime-incident-card runtime-incident-card--warning"
            data-testid="gateway-claim-unlock-card"
            data-resource-id={claim.resourceId}
          >
            <div className="ri-card-head">
              <span className="ri-card-icon" aria-hidden="true">
                <FluentIcon name="warning" filled />
              </span>
              <div className="ri-card-heading">
                <span className="ri-card-title">{t('agent.gatewayClaimUnlock.title')}</span>
                <span className="ri-card-sub">{t('agent.gatewayClaimUnlock.subtitle')}</span>
              </div>
              {friendlyTool && (
                <div className="ri-card-badges">
                  <Badge
                    appearance="tint"
                    size="small"
                    color="warning"
                    data-testid="gateway-claim-tool-badge"
                  >
                    {friendlyTool}
                  </Badge>
                </div>
              )}
            </div>
            <p className="ri-card-summary">{formatClaimDetail(claim.detail, t)}</p>
            <div className="ri-card-progress" data-testid="gateway-claim-scope">
              <span className="ri-card-progress-label">
                {t('agent.gatewayClaimUnlock.scopeLabel')}
              </span>
              <span className="ri-card-progress-val">
                {formatResourceScope(claim.resourceId, t)}
              </span>
              {formattedTime && (
                <>
                  <span className="ri-card-progress-label">
                    {t('agent.gatewayClaimUnlock.updatedAtLabel')}
                  </span>
                  <span className="ri-card-progress-val">{formattedTime}</span>
                </>
              )}
            </div>
            <p className="ri-card-summary">{t('agent.gatewayClaimUnlock.hint')}</p>
            {inlineError && (
              <InlineNotice intent="warning" compact animated={false} className="ri-card-feedback">
                {inlineError}
              </InlineNotice>
            )}
            <div className="ri-card-actions">
              <Button
                type="button"
                size="small"
                appearance="secondary"
                disabled={busy}
                data-testid="gateway-claim-unlock-btn"
                icon={isUnlocking ? <Spinner size="extra-tiny" /> : <FluentIcon name="key" />}
                onClick={() => void handleUnlock(claim)}
              >
                {isUnlocking
                  ? t('agent.gatewayClaimUnlock.unlocking')
                  : t('agent.gatewayClaimUnlock.unlockAction')}
              </Button>
              <Button
                type="button"
                size="small"
                appearance="subtle"
                disabled={busy || refreshing}
                data-testid="gateway-claim-refresh-btn"
                icon={<FluentIcon name="refresh" />}
                onClick={() => void loadClaims()}
              >
                {t('agent.gatewayClaimUnlock.refreshAction')}
              </Button>
            </div>
          </article>
        );
      })}
    </section>
  );
}
