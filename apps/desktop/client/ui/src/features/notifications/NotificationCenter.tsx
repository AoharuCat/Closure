import '../../shared/styles/layout/notification-center.css';
import { bundleIcon, AlertFilled, AlertRegular } from '@fluentui/react-icons';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import type { ObservationIncident, ObservationUploadView } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { canUseObservability } from '../../shared/api/observability';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import {
  hasActiveBlockingModal,
  useModalStackRegistration,
  useModalStackStore,
} from '../../shared/store/modalStackStore';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Button,
  FluentIcon,
  Tab,
  TabList,
  type FluentIconName,
} from '../../shared/components/fluent';
import { PanelBody, PanelEmpty, PanelHeader, PanelShell } from '../../shared/components/panel';
import { AnimatedMetric, AnimatedShortList, SlideIn } from '../../shared/components/motion';
import { formatCommandError, isBellVisibleUpload } from '../observability/observabilityFormatters';
import { NotificationIncidentItem, NotificationUploadItem } from './NotificationFeedItems';
import { rememberDiagnosticInvokingFocus } from '../observability/diagnosticDialogFocus';
import { rememberSettingsDialogOpener } from '../../shared/components/settingsDialogFocus';
import './NotificationCenter.css';

/**
 * F4 + Observability fusion:
 * - Preserves existing session `notifications` projection, `quarantineNotification` deduplication,
 *   `role="dialog"`, `.notification-dropdown`, `.notification-clear-btn`, and quiet `PanelEmpty`.
 * - Integrates structured runtime `incidents` and `uploads` (separating report state vs attachment state)
 *   with roving-tabindex `All | Incidents | Transfers` tabs when observability records exist.
 */

const BellIcon = bundleIcon(AlertFilled, AlertRegular);

const notificationIconNames: Record<string, FluentIconName> = {
  info: 'info',
  warning: 'warning',
  error: 'error',
  success: 'check',
  check: 'check',
  check_circle: 'check',
};

function notificationIcon(name: string | undefined): FluentIconName | null {
  if (!name) return null;
  return notificationIconNames[name] ?? null;
}

type FeedTab = 'all' | 'incidents' | 'uploads';
const TAB_ORDER: readonly FeedTab[] = ['all', 'incidents', 'uploads'];
const NO_DRAG_STYLE = { WebkitAppRegion: 'no-drag' } as CSSProperties;

export function NotificationCenter() {
  const {
    notifications,
    unreadCount,
    notificationPanelOpen,
    toggleNotificationPanel,
    clearNotifications,
    resolvedLocale,
    snapshot,
    runObservabilityCommand,
    openDiagnosticReport,
    openSettingsSection,
  } = useAppStore(
    useShallow((s) => ({
      notifications: s.notifications,
      unreadCount: s.unreadCount,
      notificationPanelOpen: s.notificationPanelOpen,
      toggleNotificationPanel: s.toggleNotificationPanel,
      clearNotifications: s.clearNotifications,
      resolvedLocale: s.resolvedLocale,
      snapshot: s.observabilitySnapshot,
      runObservabilityCommand: s.runObservabilityCommand,
      openDiagnosticReport: s.openDiagnosticReport,
      openSettingsSection: s.openSettingsSection,
    })),
  );
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const panelRef = useRef<HTMLDivElement>(null);
  const bellRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Record<FeedTab, HTMLButtonElement | null>>({
    all: null,
    incidents: null,
    uploads: null,
  });
  const [activeTab, setActiveTab] = useState<FeedTab>('all');

  const closeNotificationPanel = useCallback(() => {
    if (useAppStore.getState().notificationPanelOpen) {
      toggleNotificationPanel();
    }
  }, [toggleNotificationPanel]);

  useModalStackRegistration(
    'notification-center',
    notificationPanelOpen,
    'dialog',
    closeNotificationPanel,
  );

  useEffect(() => {
    if (!notificationPanelOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (
        useConfirmStore.getState().confirmOpen ||
        !useModalStackStore.getState().isTopModal('notification-center')
      ) {
        return;
      }
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        closeNotificationPanel();
      }
    };
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        useConfirmStore.getState().confirmOpen ||
        !useModalStackStore.getState().isTopModal('notification-center') ||
        hasActiveBlockingModal({
          excludeSelector: '.notification-dropdown',
          excludeId: 'notification-center',
        })
      ) {
        return;
      }
      const focusInside = Boolean(
        panelRef.current &&
          document.activeElement &&
          panelRef.current.contains(document.activeElement),
      );
      e.stopPropagation();
      closeNotificationPanel();
      if (focusInside) {
        bellRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closeNotificationPanel, notificationPanelOpen]);

  const incidents = snapshot?.incidents ?? [];
  const uploads = useMemo(
    () => (snapshot?.uploads ?? []).filter(isBellVisibleUpload),
    [snapshot?.uploads],
  );
  const unreadIncidents = incidents.filter((item) => !item.read).length;
  const totalUnread = unreadCount + unreadIncidents;
  const hasObservabilityRecords = incidents.length > 0 || uploads.length > 0;
  const totalCount = notifications.length + incidents.length + uploads.length;
  const visibleTabs: readonly FeedTab[] = uploads.length > 0 ? TAB_ORDER : ['all', 'incidents'];
  const effectiveTab: FeedTab = !hasObservabilityRecords
    ? 'all'
    : activeTab === 'uploads' && uploads.length === 0
      ? 'all'
      : activeTab;
  const lastMarkedUnreadRef = useRef<string>('');

  useEffect(() => {
    if (!notificationPanelOpen) {
      lastMarkedUnreadRef.current = '';
      return;
    }
    if (unreadIncidents === 0) return;
    const unreadSig = incidents
      .filter((item) => !item.read)
      .map((item) => item.incidentId)
      .join(',');
    if (!unreadSig || lastMarkedUnreadRef.current === unreadSig) return;
    lastMarkedUnreadRef.current = unreadSig;
    if (!canUseObservability()) {
      useAppStore.setState((state) =>
        state.observabilitySnapshot
          ? {
              observabilitySnapshot: {
                ...state.observabilitySnapshot,
                incidents: state.observabilitySnapshot.incidents.map((inc) =>
                  inc.read ? inc : { ...inc, read: true },
                ),
              },
            }
          : state,
      );
      return;
    }
    void runObservabilityCommand({ type: 'mark-read' });
  }, [notificationPanelOpen, unreadIncidents, incidents, runObservabilityCommand]);

  useEffect(() => {
    if (effectiveTab !== activeTab) setActiveTab(effectiveTab);
  }, [effectiveTab, activeTab]);

  const visibleNotifications = effectiveTab === 'all' ? notifications : [];
  const visibleIncidents = effectiveTab === 'all' || effectiveTab === 'incidents' ? incidents : [];
  const visibleUploads =
    effectiveTab === 'all' ? uploads.slice(0, 10) : effectiveTab === 'uploads' ? uploads : [];
  const isFeedEmpty =
    visibleNotifications.length === 0 &&
    visibleIncidents.length === 0 &&
    visibleUploads.length === 0;

  const handleClearAll = async () => {
    if (effectiveTab === 'all' && (notifications.length > 0 || unreadCount > 0)) {
      clearNotifications();
    }
    const needClearIncidents =
      (effectiveTab === 'all' || effectiveTab === 'incidents') && incidents.length > 0;
    const needDismissUploads =
      (effectiveTab === 'all' || effectiveTab === 'uploads') && uploads.length > 0;
    if (!needClearIncidents && !needDismissUploads) {
      return;
    }
    const scope =
      effectiveTab === 'incidents' ? 'incidents' : effectiveTab === 'uploads' ? 'uploads' : 'all';
    if (!canUseObservability()) {
      useAppStore.setState((state) => {
        if (!state.observabilitySnapshot) return state;
        return {
          observabilitySnapshot: {
            ...state.observabilitySnapshot,
            incidents:
              scope === 'all' || scope === 'incidents' ? [] : state.observabilitySnapshot.incidents,
            uploads:
              scope === 'all' || scope === 'uploads'
                ? state.observabilitySnapshot.uploads.map((item) =>
                    item.dismissed ? item : { ...item, dismissed: true },
                  )
                : state.observabilitySnapshot.uploads,
          },
        };
      });
      return;
    }
    const res = await runObservabilityCommand({ type: 'clear-notifications', scope });
    if (!res.ok) {
      showToast(formatCommandError(t, res.error), 'error');
    }
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, current: FeedTab) => {
    const idx = visibleTabs.indexOf(current);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % visibleTabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = visibleTabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      const nextTab = visibleTabs[nextIdx];
      setActiveTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  };

  const handleIncidentReport = (incident: ObservationIncident, trigger?: HTMLElement | null) => {
    rememberDiagnosticInvokingFocus(trigger);
    toggleNotificationPanel();
    openDiagnosticReport(incident.incidentId);
  };

  const handleDismissIncident = async (incidentId: string) => {
    if (!canUseObservability()) {
      useAppStore.setState((state) =>
        state.observabilitySnapshot
          ? {
              observabilitySnapshot: {
                ...state.observabilitySnapshot,
                incidents: state.observabilitySnapshot.incidents.filter(
                  (item) => item.incidentId !== incidentId,
                ),
              },
            }
          : state,
      );
      return;
    }
    const res = await runObservabilityCommand({
      type: 'clear-notifications',
      scope: 'incidents',
      incidentId,
    });
    if (!res.ok) showToast(formatCommandError(t, res.error), 'error');
  };

  const handleUploadDelete = async (upload: ObservationUploadView) => {
    const confirmed = await requestConfirm({
      title: t('observability.settings.confirmDeleteSingleTitle'),
      message: t('observability.settings.confirmDeleteSingleBody'),
      confirmLabel: t('observability.settings.confirmDeleteSingleBtn'),
      cancelLabel: t('common.cancel'),
      variant: 'danger',
    });
    if (!confirmed) return;
    const res = await runObservabilityCommand({ type: 'delete', objectId: upload.objectId });
    if (!res.ok) {
      showToast(formatCommandError(t, res.error), 'error');
    } else {
      showToast(t('observability.toast.deleteRequested'), 'success');
    }
  };

  const handleUploadAction = async (command: { type: 'retry' | 'cancel'; objectId: string }) => {
    const res = await runObservabilityCommand(command);
    if (!res.ok) {
      showToast(formatCommandError(t, res.error), 'error');
    }
  };

  const showClearButton = !isFeedEmpty;
  const showQuickShortcuts = snapshot !== null;
  const headerExtra =
    showClearButton || showQuickShortcuts ? (
      <div className="notification-header-actions">
        {showQuickShortcuts && (
          <>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="send" />}
              className="notification-icon-btn"
              title={t('observability.notifications.newReportTooltip')}
              aria-label={t('observability.notifications.newReportTooltip')}
              onClick={(e) => {
                rememberDiagnosticInvokingFocus(e.currentTarget);
                toggleNotificationPanel();
                openDiagnosticReport();
              }}
            />
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="shield" />}
              className="notification-icon-btn"
              title={t('observability.notifications.privacySettingsTooltip')}
              aria-label={t('observability.notifications.privacySettingsTooltip')}
              onClick={() => {
                rememberSettingsDialogOpener(bellRef.current);
                toggleNotificationPanel();
                openSettingsSection('privacy');
              }}
            />
          </>
        )}
        {showClearButton && (
          <Button
            size="small"
            appearance="subtle"
            className="notification-clear-btn"
            onClick={() => {
              void handleClearAll();
            }}
          >
            {t('notifications.clearAll')}
          </Button>
        )}
      </div>
    ) : undefined;

  const feedEntries = useMemo(
    () => [
      ...visibleIncidents.map((incident) => ({
        kind: 'incident' as const,
        key: `inc:${incident.incidentId}`,
        incident,
      })),
      ...visibleUploads.map((upload) => ({
        kind: 'upload' as const,
        key: `upl:${upload.objectId}`,
        upload,
      })),
      ...visibleNotifications.map((notification) => ({
        kind: 'notification' as const,
        key: `notif:${notification.id}`,
        notification,
      })),
    ],
    [visibleIncidents, visibleUploads, visibleNotifications],
  );

  const emptyTitle =
    effectiveTab === 'incidents'
      ? t('observability.notifications.emptyIncidents')
      : effectiveTab === 'uploads'
        ? t('observability.notifications.emptyTransfers')
        : t('notifications.empty');

  return (
    <div className="notification-center" ref={panelRef} style={NO_DRAG_STYLE}>
      <button
        ref={bellRef}
        type="button"
        className="notification-bell"
        onClick={toggleNotificationPanel}
        aria-label={
          totalUnread > 0
            ? t('notifications.unreadAriaLabel', { count: totalUnread })
            : t('notifications.title')
        }
        aria-expanded={notificationPanelOpen}
      >
        <BellIcon style={{ fontSize: 18 }} />
        {totalUnread > 0 && (
          <span className="notification-badge" aria-hidden="true">
            {totalUnread > 9 ? (
              <AnimatedMetric value={9} suffix="+" />
            ) : (
              <AnimatedMetric value={totalUnread} />
            )}
          </span>
        )}
      </button>
      <SlideIn visible={notificationPanelOpen} unmountOnExit from="up" distance={8}>
        <PanelShell
          as="div"
          surface="floating"
          fill={false}
          className="notification-dropdown"
          style={NO_DRAG_STYLE}
          role="dialog"
          aria-label={t('notifications.title')}
          data-closing={notificationPanelOpen ? undefined : 'true'}
          inert={!notificationPanelOpen || undefined}
        >
          <PanelHeader
            className="notification-dropdown-header"
            titleAs="div"
            icon={<BellIcon />}
            title={t('notifications.title')}
            count={totalCount > 0 ? <AnimatedMetric value={totalCount} /> : undefined}
            extra={headerExtra}
          />

          {hasObservabilityRecords && (
            <TabList
              size="small"
              appearance="subtle"
              selectTabOnFocus
              className="notification-tabs"
              aria-label={t('observability.notifications.tabsLabel')}
              selectedValue={effectiveTab}
              onTabSelect={(_, data) => setActiveTab(data.value as FeedTab)}
            >
              {visibleTabs.map((tab) => {
                const selected = effectiveTab === tab;
                const label =
                  tab === 'all'
                    ? t('observability.notifications.tabAll')
                    : tab === 'incidents'
                      ? `${t('observability.notifications.tabIncidents')} (${incidents.length})`
                      : `${t('observability.notifications.tabTransfers')} (${uploads.length})`;
                return (
                  <Tab
                    key={tab}
                    ref={(el) => {
                      tabRefs.current[tab] = el;
                    }}
                    value={tab}
                    tabIndex={selected ? 0 : -1}
                    className={`notification-tab${selected ? ' is-selected' : ''}`}
                    onKeyDown={(e) => handleTabKeyDown(e, tab)}
                  >
                    {label}
                  </Tab>
                );
              })}
            </TabList>
          )}

          {isFeedEmpty ? (
            <PanelEmpty
              className="notification-empty"
              icon={<BellIcon />}
              decorated={false}
              title={emptyTitle}
            />
          ) : (
            <PanelBody className="notification-dropdown-list">
              <AnimatedShortList
                items={feedEntries}
                getKey={(entry) => entry.key}
                role="list"
                itemRole="listitem"
                renderItem={(entry) => {
                  if (entry.kind === 'incident') {
                    return (
                      <NotificationIncidentItem
                        incident={entry.incident}
                        resolvedLocale={resolvedLocale}
                        onReport={handleIncidentReport}
                        onDismiss={(id) => {
                          void handleDismissIncident(id);
                        }}
                        t={t}
                      />
                    );
                  }
                  if (entry.kind === 'upload') {
                    return (
                      <NotificationUploadItem
                        upload={entry.upload}
                        resolvedLocale={resolvedLocale}
                        onAction={(cmd) => {
                          void handleUploadAction(cmd);
                        }}
                        onDelete={(upl) => {
                          void handleUploadDelete(upl);
                        }}
                        t={t}
                      />
                    );
                  }
                  const n = entry.notification;
                  const icon = notificationIcon(n.icon);
                  return (
                    <div className="notification-item">
                      {icon && (
                        <FluentIcon
                          name={icon}
                          className="notification-item-icon"
                          style={{ fontSize: 18 }}
                        />
                      )}
                      <div className="notification-item-body">
                        <span className="notification-item-title">{n.title}</span>
                        {n.body && <span className="notification-item-desc">{n.body}</span>}
                        <span className="notification-item-time">{formatTime(n.timestamp)}</span>
                      </div>
                    </div>
                  );
                }}
              />
            </PanelBody>
          )}
        </PanelShell>
      </SlideIn>
    </div>
  );
}

function formatTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '<1m';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return new Date(ts).toLocaleDateString();
}
