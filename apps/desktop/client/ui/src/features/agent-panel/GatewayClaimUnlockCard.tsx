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

const FIELD_LABEL_KEYS: Readonly<Record<string, string>> = {
  arc_registry: 'agent.gatewayClaimUnlock.fieldLabels.arc_registry',
  promise_registry: 'agent.gatewayClaimUnlock.fieldLabels.promise_registry',
  relationship_graph: 'agent.gatewayClaimUnlock.fieldLabels.relationship_graph',
  chapter_summary: 'agent.gatewayClaimUnlock.fieldLabels.chapter_summary',
  outline: 'agent.gatewayClaimUnlock.fieldLabels.outline',
  episode_outlines: 'agent.gatewayClaimUnlock.fieldLabels.episode_outlines',
  world_setting: 'agent.gatewayClaimUnlock.fieldLabels.world_setting',
  creative_brief: 'agent.gatewayClaimUnlock.fieldLabels.creative_brief',
  creative_preferences: 'agent.gatewayClaimUnlock.fieldLabels.creative_preferences',
  story_decisions: 'agent.gatewayClaimUnlock.fieldLabels.story_decisions',
  asset_cards: 'agent.gatewayClaimUnlock.fieldLabels.asset_cards',
  scene_graph: 'agent.gatewayClaimUnlock.fieldLabels.scene_graph',
  writing_rules: 'agent.gatewayClaimUnlock.fieldLabels.writing_rules',
};

function formatResourceScope(resourceId: string, t: TranslateFn): string {
  const trimmed = resourceId.trim();
  if (trimmed.startsWith('mutation:')) return t('agent.gatewayClaimUnlock.scopeProjectMutation');
  if (trimmed.startsWith('file:'))
    return t('agent.gatewayClaimUnlock.scopeFile', { path: trimmed.slice('file:'.length) });
  if (trimmed.startsWith('derived:')) {
    const rest = trimmed.slice('derived:'.length).trim();
    const epMatch = /^(?:ep|chapter)-(\d+)$/i.exec(rest);
    if (epMatch)
      return t('agent.gatewayClaimUnlock.scopeDerivedChapter', { n: Number(epMatch[1]) });
    return t('agent.gatewayClaimUnlock.scopeDerived');
  }
  if (trimmed.startsWith('field:')) {
    const fieldKey = trimmed.slice('field:'.length).trim();
    const labelKey = FIELD_LABEL_KEYS[fieldKey];
    return t('agent.gatewayClaimUnlock.scopeField', { field: labelKey ? t(labelKey) : fieldKey });
  }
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
  const [unlockingAll, setUnlockingAll] = useState(false);
  const [expanded, setExpanded] = useState(true);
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
    setUnlockingAll(false);
    setExpanded(true);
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
  const resolveReleaseError = (rawError: string | undefined): string => {
    const localizedErr =
      rawError === 'unavailable'
        ? t('agent.gatewayClaimUnlock.unavailable')
        : renderAgentErrorMessage(rawError ?? '', (k) => t(k)) ||
          t('agent.gatewayClaimUnlock.reasonGeneric');
    return t('agent.gatewayClaimUnlock.unlockFailed', { error: localizedErr });
  };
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
      const fullError = resolveReleaseError(res.error);
      setErrorByResource((prev) => ({ ...prev, [claim.resourceId]: fullError }));
      useToastStore.getState().showToast(fullError, 'error', 5000);
    } finally {
      if (mountedRef.current && projectScopeRef.current === scopeId) {
        unlockInFlightRef.current = null;
        setUnlockingId(null);
      }
    }
  };
  const handleUnlockAll = async () => {
    if (unlockInFlightRef.current !== null || claims.length === 0) return;
    const scopeId = projectScopeRef.current;
    const snapshot = [...claims];
    unlockInFlightRef.current = '__all__';
    setUnlockingAll(true);
    setErrorByResource({});
    const unlockedIds = new Set<string>();
    const nextErrors: Record<string, string> = {};
    try {
      for (const claim of snapshot) {
        if (!mountedRef.current || projectScopeRef.current !== scopeId) return;
        setUnlockingId(claim.resourceId);
        const res = await releaseGatewayClaim({
          resourceId: claim.resourceId,
          reason: 'author-verified-unlock',
        });
        if (!mountedRef.current || projectScopeRef.current !== scopeId) return;
        if (res.ok) unlockedIds.add(claim.resourceId);
        else nextErrors[claim.resourceId] = resolveReleaseError(res.error);
      }
      const refreshSeq = ++reqSeqRef.current;
      const refreshed = await listGatewayClaims();
      if (!mountedRef.current || projectScopeRef.current !== scopeId) return;
      if (reqSeqRef.current === refreshSeq) {
        reqSeqRef.current += 1;
        setClaims(refreshed.filter((item) => !unlockedIds.has(item.resourceId)));
      } else {
        setClaims((prev) => prev.filter((item) => !unlockedIds.has(item.resourceId)));
      }
      setErrorByResource(nextErrors);
      const succeeded = unlockedIds.size;
      const failed = Object.keys(nextErrors).length;
      if (failed === 0) {
        useToastStore
          .getState()
          .showToast(
            t('agent.gatewayClaimUnlock.unlockAllSuccess', { count: succeeded }),
            'success',
            3500,
          );
      } else if (succeeded > 0) {
        useToastStore
          .getState()
          .showToast(
            t('agent.gatewayClaimUnlock.unlockAllPartial', { succeeded, failed }),
            'warning',
            5000,
          );
      } else {
        const firstErr = Object.values(nextErrors)[0] ?? resolveReleaseError(undefined);
        useToastStore.getState().showToast(firstErr, 'error', 5000);
      }
    } finally {
      if (mountedRef.current && projectScopeRef.current === scopeId) {
        unlockInFlightRef.current = null;
        setUnlockingId(null);
        setUnlockingAll(false);
      }
    }
  };

  if (claims.length === 0) return null;

  const isMulti = claims.length > 1;
  const busy = unlockingId !== null || unlockingAll;
  const showList = !isMulti || expanded;

  return (
    <section
      className="runtime-incident-stack gateway-claim-stack"
      role="region"
      aria-label={t('agent.gatewayClaimUnlock.regionLabel')}
      data-testid="gateway-claim-unlock-stack"
    >
      {isMulti && (
        <div className="gateway-claim-summary" data-testid="gateway-claim-summary">
          <div className="gateway-claim-summary__info">
            <FluentIcon name="warning" filled />
            <span>{t('agent.gatewayClaimUnlock.multiSummary', { count: claims.length })}</span>
          </div>
          <div className="gateway-claim-summary__actions">
            <Button
              type="button"
              size="small"
              appearance="primary"
              disabled={busy}
              data-testid="gateway-claim-unlock-all-btn"
              icon={unlockingAll ? <Spinner size="extra-tiny" /> : <FluentIcon name="key" />}
              onClick={() => void handleUnlockAll()}
            >
              {unlockingAll
                ? t('agent.gatewayClaimUnlock.unlocking')
                : t('agent.gatewayClaimUnlock.unlockAllAction')}
            </Button>
            <Button
              type="button"
              size="small"
              appearance="subtle"
              aria-expanded={expanded}
              data-testid="gateway-claim-toggle-btn"
              icon={<FluentIcon name={expanded ? 'chevronUp' : 'chevronDown'} />}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded
                ? t('agent.gatewayClaimUnlock.collapseAction')
                : t('agent.gatewayClaimUnlock.expandAction')}
            </Button>
          </div>
        </div>
      )}
      {showList && (
        <div
          className={isMulti ? 'gateway-claim-scroll' : 'gateway-claim-list'}
          data-testid="gateway-claim-scroll-container"
        >
          {claims.map((claim) => {
            const friendlyTool = claim.toolId ? toolLabel(claim.toolId, (k) => t(k)) : '';
            const formattedTime = formatClaimTimestamp(claim.updatedAt, s.resolvedLocale);
            const inlineError = errorByResource[claim.resourceId];
            const isUnlocking = unlockingId === claim.resourceId;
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
                  <InlineNotice
                    intent="warning"
                    compact
                    animated={false}
                    className="ri-card-feedback"
                  >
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
        </div>
      )}
    </section>
  );
}
