import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearAtlasSyncConflicts,
  hasAtlasSyncConflictBridge,
  listAtlasSyncConflicts,
  resolveAtlasSyncConflict,
  type AtlasSyncConflictInboxStateDto,
  type AtlasSyncConflictItemDto,
  type AtlasSyncConflictReason,
} from '../../shared/api/atlasEcosystem';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { Badge, Button, FluentIcon, Spinner, Tab, TabList } from '../../shared/components/fluent';
import { AppDrawer, showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { notifySandboxReadonly } from '../tour/sandboxGuard';

type FilterTab = 'open' | 'all';

const REASON_KEY: Record<AtlasSyncConflictReason, string> = {
  'author-lock': 'atlas.syncConflict.reasons.authorLock',
  'hard-plot-conflict': 'atlas.syncConflict.reasons.hardPlotConflict',
  'spatial-conflict': 'atlas.syncConflict.reasons.spatialConflict',
  'review-uncertain': 'atlas.syncConflict.reasons.reviewUncertain',
  'preimage-or-validation-conflict': 'atlas.syncConflict.reasons.preimageConflict',
};

const REASON_COLOR: Record<AtlasSyncConflictReason, 'warning' | 'danger' | 'informative'> = {
  'author-lock': 'warning',
  'hard-plot-conflict': 'danger',
  'spatial-conflict': 'warning',
  'review-uncertain': 'informative',
  'preimage-or-validation-conflict': 'warning',
};

function formatTime(iso: string, locale: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export interface AtlasSyncConflictsDrawerProps {
  open: boolean;
  onClose: () => void;
  projectPath: string;
  locale: string;
  isDemoSandbox?: boolean;
  onOpenCountChange?: (openCount: number) => void;
  onInboxChanged?: () => void;
}

export function AtlasSyncConflictsDrawer({
  open,
  onClose,
  projectPath,
  locale,
  isDemoSandbox = false,
  onOpenCountChange,
  onInboxChanged,
}: AtlasSyncConflictsDrawerProps) {
  const { t } = useI18n(locale);
  const [filter, setFilter] = useState<FilterTab>('open');
  const [inbox, setInbox] = useState<AtlasSyncConflictInboxStateDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const bridgeAvailable = hasAtlasSyncConflictBridge();
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const activeProjectRef = useRef(projectPath);
  activeProjectRef.current = projectPath;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    setInbox(null);
    setLoading(false);
    setBusyId(null);
    setClearing(false);
    setConfirmClearAll(false);
    setErrorMessage(null);
  }, [projectPath]);

  const loadInbox = useCallback(
    async (target: FilterTab = filter) => {
      const reqSeq = ++requestSeqRef.current;
      const reqProject = projectPath;
      if (!reqProject || !bridgeAvailable) {
        setInbox(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setErrorMessage(null);
      try {
        const next = await listAtlasSyncConflicts(reqProject, target);
        if (
          !mountedRef.current ||
          requestSeqRef.current !== reqSeq ||
          activeProjectRef.current !== reqProject
        ) {
          return;
        }
        setInbox(next);
        onOpenCountChange?.(next.openCount);
      } catch {
        if (
          !mountedRef.current ||
          requestSeqRef.current !== reqSeq ||
          activeProjectRef.current !== reqProject
        ) {
          return;
        }
        setErrorMessage(t('atlas.syncConflict.loadFailed'));
      } finally {
        if (
          mountedRef.current &&
          requestSeqRef.current === reqSeq &&
          activeProjectRef.current === reqProject
        ) {
          setLoading(false);
        }
      }
    },
    [bridgeAvailable, filter, onOpenCountChange, projectPath, t],
  );

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      setLoading(false);
      setConfirmClearAll(false);
      return;
    }
    void loadInbox(filter);
  }, [open, filter, loadInbox]);

  const handleResolve = useCallback(
    async (item: AtlasSyncConflictItemDto, resolution: 'resolved' | 'dismissed') => {
      if (isDemoSandbox) return notifySandboxReadonly(locale);
      if (!bridgeAvailable || busyId || clearing) return;
      const reqProject = projectPath;
      setBusyId(item.id);
      setErrorMessage(null);
      try {
        await resolveAtlasSyncConflict(reqProject, item.id, resolution);
        if (!mountedRef.current || activeProjectRef.current !== reqProject) return;
        showAppToast({
          message: t(
            resolution === 'resolved'
              ? 'atlas.syncConflict.resolvedToast'
              : 'atlas.syncConflict.dismissedToast',
          ),
          level: 'success',
        });
        await loadInbox(filter);
        if (!mountedRef.current || activeProjectRef.current !== reqProject) return;
        onInboxChanged?.();
      } catch {
        if (!mountedRef.current || activeProjectRef.current !== reqProject) return;
        setErrorMessage(t('atlas.syncConflict.actionFailed'));
      } finally {
        if (mountedRef.current && activeProjectRef.current === reqProject) setBusyId(null);
      }
    },
    [
      bridgeAvailable,
      busyId,
      clearing,
      filter,
      isDemoSandbox,
      loadInbox,
      locale,
      onInboxChanged,
      projectPath,
      t,
    ],
  );

  const handleClear = useCallback(
    async (onlyClosed: boolean) => {
      if (isDemoSandbox) return notifySandboxReadonly(locale);
      if (!bridgeAvailable || busyId || clearing) return;
      const reqProject = projectPath;
      setClearing(true);
      setErrorMessage(null);
      try {
        const result = await clearAtlasSyncConflicts(reqProject, onlyClosed);
        if (!mountedRef.current || activeProjectRef.current !== reqProject) return;
        requestSeqRef.current += 1;
        setLoading(false);
        setConfirmClearAll(false);
        setInbox(result.inbox);
        onOpenCountChange?.(result.inbox.openCount);
        showAppToast({
          message: t('atlas.syncConflict.clearedToast', { count: result.clearedCount }),
          level: 'success',
        });
        onInboxChanged?.();
      } catch {
        if (!mountedRef.current || activeProjectRef.current !== reqProject) return;
        setErrorMessage(t('atlas.syncConflict.actionFailed'));
      } finally {
        if (mountedRef.current && activeProjectRef.current === reqProject) setClearing(false);
      }
    },
    [
      bridgeAvailable,
      busyId,
      clearing,
      isDemoSandbox,
      locale,
      onInboxChanged,
      onOpenCountChange,
      projectPath,
      t,
    ],
  );

  const items = inbox?.items ?? [];
  const openCount = inbox?.openCount ?? 0;
  const totalCount = inbox?.totalCount ?? 0;
  const closedCount = Math.max(0, totalCount - openCount);

  return (
    <AppDrawer
      modalId="atlas-sync-conflicts-drawer"
      open={open}
      onClose={onClose}
      title={t('atlas.syncConflict.inboxTitle')}
      subtitle={t('atlas.syncConflict.inboxSummary', { count: openCount })}
      iconName="warning"
      side="right"
      size="lg"
      data-testid="atlas-sync-conflicts-drawer"
      headerActions={
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="refresh" />}
          disabled={loading || clearing || !bridgeAvailable}
          aria-label={t('atlas.syncConflict.refresh')}
          onClick={() => void loadInbox(filter)}
        >
          {t('atlas.syncConflict.refresh')}
        </Button>
      }
      footer={
        <div className="atlas-sync-conflicts-footer">
          <Button
            appearance="secondary"
            size="small"
            icon={<FluentIcon name="delete" />}
            disabled={!bridgeAvailable || clearing || Boolean(busyId) || closedCount === 0}
            data-testid="atlas-sync-conflicts-clear-closed-btn"
            onClick={() => void handleClear(true)}
          >
            {t('atlas.syncConflict.clearClosed')}
          </Button>
          {confirmClearAll ? (
            <div className="atlas-sync-conflicts-confirm-inline">
              <span className="atlas-sync-conflicts-confirm-text">
                {t('atlas.syncConflict.clearAllConfirm')}
              </span>
              <Button
                appearance="primary"
                size="small"
                disabled={!bridgeAvailable || clearing || Boolean(busyId)}
                data-testid="atlas-sync-conflicts-clear-all-confirm-btn"
                onClick={() => void handleClear(false)}
              >
                {t('atlas.syncConflict.clearAllConfirmAction')}
              </Button>
              <Button
                appearance="subtle"
                size="small"
                disabled={clearing}
                onClick={() => setConfirmClearAll(false)}
              >
                {t('atlas.syncConflict.clearAllCancel')}
              </Button>
            </div>
          ) : (
            <Button
              appearance="subtle"
              size="small"
              disabled={!bridgeAvailable || clearing || Boolean(busyId) || totalCount === 0}
              data-testid="atlas-sync-conflicts-clear-all-btn"
              onClick={() =>
                isDemoSandbox ? notifySandboxReadonly(locale) : setConfirmClearAll(true)
              }
            >
              {t('atlas.syncConflict.clearAll')}
            </Button>
          )}
          <Button appearance="secondary" size="small" onClick={onClose}>
            {t('fluent.close')}
          </Button>
        </div>
      }
    >
      <div className="atlas-sync-conflicts-body">
        <div className="atlas-sync-conflicts-toolbar">
          <TabList
            size="small"
            selectedValue={filter}
            onTabSelect={(_, data) => {
              setFilter(data.value === 'all' ? 'all' : 'open');
              setConfirmClearAll(false);
            }}
          >
            <Tab value="open">{t('atlas.syncConflict.filterOpen', { count: openCount })}</Tab>
            <Tab value="all">{t('atlas.syncConflict.filterAll', { count: totalCount })}</Tab>
          </TabList>
        </div>
        {isDemoSandbox && (
          <InlineNotice intent="info" compact>
            {t('atlas.syncConflict.sandboxReadonlyHint')}
          </InlineNotice>
        )}
        {!bridgeAvailable && (
          <InlineNotice intent="warning" compact>
            {t('atlas.syncConflict.unavailable')}
          </InlineNotice>
        )}
        {errorMessage && (
          <AlertBanner intent="error" compact>
            {errorMessage}
          </AlertBanner>
        )}
        {loading && !inbox ? (
          <div className="atlas-sync-conflicts-loading">
            <Spinner size="small" label={t('atlas.loading')} />
          </div>
        ) : items.length === 0 ? (
          <InlineNotice intent={filter === 'open' ? 'success' : 'neutral'} compact>
            {t(filter === 'open' ? 'atlas.syncConflict.empty' : 'atlas.syncConflict.allEmpty')}
          </InlineNotice>
        ) : (
          <ul className="atlas-sync-conflicts-list" data-testid="atlas-sync-conflicts-list">
            {items.map((item) => (
              <li
                key={item.id}
                className="atlas-sync-conflicts-card"
                data-testid={`atlas-sync-conflict-item-${item.id}`}
              >
                <div className="atlas-sync-conflicts-card__head">
                  <div className="atlas-sync-conflicts-card__badges">
                    <Badge appearance="tint" color={REASON_COLOR[item.reason]} size="small">
                      {t(REASON_KEY[item.reason])}
                    </Badge>
                    {filter === 'all' && (
                      <Badge
                        appearance="outline"
                        color={item.status === 'open' ? 'warning' : 'subtle'}
                        size="small"
                      >
                        {t(`atlas.syncConflict.status.${item.status}`)}
                      </Badge>
                    )}
                  </div>
                  <span className="atlas-sync-conflicts-card__time">
                    {formatTime(item.updatedAt, locale)}
                  </span>
                </div>
                <p className="atlas-sync-conflicts-card__summary">{item.summary}</p>
                {(item.source.chapterId ||
                  item.targetIds.length > 0 ||
                  item.lockedTargetIds.length > 0) && (
                  <div className="atlas-sync-conflicts-card__meta">
                    {item.source.chapterId && (
                      <span>
                        {t('atlas.syncConflict.chapterTag', { chapter: item.source.chapterId })}
                      </span>
                    )}
                    {item.targetIds.length > 0 && (
                      <span>
                        {t('atlas.syncConflict.targetsCount', { count: item.targetIds.length })}
                      </span>
                    )}
                    {item.lockedTargetIds.length > 0 && (
                      <span>
                        {t('atlas.syncConflict.lockedTargetsCount', {
                          count: item.lockedTargetIds.length,
                        })}
                      </span>
                    )}
                  </div>
                )}
                {item.findings.length > 0 && (
                  <div className="atlas-sync-conflicts-card__findings">
                    <span className="atlas-sync-conflicts-card__findings-title">
                      {t('atlas.syncConflict.findingsLabel')}
                    </span>
                    <ul>
                      {item.findings.map((finding, idx) => (
                        <li key={`${item.id}-f-${idx}`}>{finding.message}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {item.resolutionNote && (
                  <p className="atlas-sync-conflicts-card__note">
                    {t('atlas.syncConflict.resolutionNoteLabel', { note: item.resolutionNote })}
                  </p>
                )}
                {item.status === 'open' && (
                  <div className="atlas-sync-conflicts-card__actions">
                    <Button
                      appearance="primary"
                      size="small"
                      icon={<FluentIcon name="check" />}
                      disabled={busyId === item.id || clearing}
                      data-testid={`atlas-sync-conflict-resolve-${item.id}`}
                      onClick={() => void handleResolve(item, 'resolved')}
                    >
                      {t('atlas.syncConflict.markResolved')}
                    </Button>
                    <Button
                      appearance="subtle"
                      size="small"
                      disabled={busyId === item.id || clearing}
                      data-testid={`atlas-sync-conflict-dismiss-${item.id}`}
                      onClick={() => void handleResolve(item, 'dismissed')}
                    >
                      {t('atlas.syncConflict.markDismissed')}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </AppDrawer>
  );
}
