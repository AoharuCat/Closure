import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { DeepInquiryRunSummary, DeepReadingSessionSummary } from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  countActiveShadowBranches,
  DI_SHADOW_BRANCH_SLOT_CAP,
  isBranchMergeReadyRun,
} from '../../../shared/store/deepInquiryMultiOpenHelpers';
import { isDeepInquiryRunArchived } from '../../../shared/api/deepInquiryApi';
import { Badge, Button, FluentIcon, Tooltip } from '../../../shared/components/fluent';
import { StatusIndicator } from '../../../shared/components/feedback';

export interface DeepCreativeRunTabsProps {
  onNewSession?: () => void;
}

type TabStatusKind = 'running' | 'warning' | 'success' | 'error' | 'idle';

function resolveRunTabStatus(run: DeepInquiryRunSummary | undefined): TabStatusKind {
  if (!run) return 'idle';
  if (run.status === 'awaiting-author') return 'warning';
  if (run.status === 'error' || run.status === 'interrupted') return 'error';
  if (run.status === 'running' || run.status === 'pending') {
    if ((run.failedCardsCount ?? 0) > 0) return 'error';
    if ((run.retryingCardsCount ?? 0) > 0) return 'warning';
    return 'running';
  }
  if (run.branchMetadata?.mergeStatus === 'ready_conflict') return 'warning';
  if (isBranchMergeReadyRun(run) || run.status === 'completed') return 'success';
  return 'idle';
}

function resolveReadingTabStatus(
  session: DeepReadingSessionSummary | undefined,
  busy: boolean,
): TabStatusKind {
  if (busy || session?.status === 'running') return 'running';
  if (session?.status === 'interrupted') return 'error';
  if (session?.status === 'completed') return 'success';
  return 'idle';
}

/**
 * Multi-open run & reading session tab strip for Deep Creative Workspace (U1).
 * Allows keeping multiple Deep Inquiry runs and Deep Reading sessions open side-by-side
 * with live status indicators, instant cached switching, close-tab, and shadow-slot usage.
 */
export function DeepCreativeRunTabs({ onNewSession }: DeepCreativeRunTabsProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const {
    diWorkbenchMode,
    diRuns,
    diShadowSlotUsage,
    diOpenRunIds,
    diCurrentRunId,
    diReadingSessions,
    diOpenReadingIds,
    diCurrentReadingId,
    diReadingActionBusyBySessionId,
    diOpenRun,
    diCloseRun,
    diCloseRunTab,
    diOpenReadingSession,
    diCloseReadingSession,
    diCloseReadingTab,
  } = useDeepInquiryStore(
    useShallow((s) => ({
      diWorkbenchMode: s.diWorkbenchMode,
      diRuns: s.diRuns,
      diShadowSlotUsage: s.diShadowSlotUsage,
      diOpenRunIds: s.diOpenRunIds,
      diCurrentRunId: s.diCurrentRunId,
      diReadingSessions: s.diReadingSessions,
      diOpenReadingIds: s.diOpenReadingIds,
      diCurrentReadingId: s.diCurrentReadingId,
      diReadingActionBusyBySessionId: s.diReadingActionBusyBySessionId,
      diOpenRun: s.diOpenRun,
      diCloseRun: s.diCloseRun,
      diCloseRunTab: s.diCloseRunTab,
      diOpenReadingSession: s.diOpenReadingSession,
      diCloseReadingSession: s.diCloseReadingSession,
      diCloseReadingTab: s.diCloseReadingTab,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const runById = useMemo(() => {
    const map = new Map<string, DeepInquiryRunSummary>();
    for (const run of diRuns) map.set(run.runId, run);
    return map;
  }, [diRuns]);

  const readingById = useMemo(() => {
    const map = new Map<string, DeepReadingSessionSummary>();
    for (const sess of diReadingSessions) map.set(sess.sessionId, sess);
    return map;
  }, [diReadingSessions]);

  const visibleRunIds = useMemo(() => {
    const ids = new Set<string>(diOpenRunIds);
    if (diCurrentRunId) ids.add(diCurrentRunId);
    return Array.from(ids).filter((id) => {
      const run = runById.get(id);
      if (run && isDeepInquiryRunArchived(run) && id !== diCurrentRunId) return false;
      return Boolean(run) || id === diCurrentRunId;
    });
  }, [diOpenRunIds, diCurrentRunId, runById]);

  const visibleReadingIds = useMemo(() => {
    const ids = new Set<string>(diOpenReadingIds);
    if (diCurrentReadingId) ids.add(diCurrentReadingId);
    return Array.from(ids).filter(
      (id) => Boolean(readingById.get(id)) || id === diCurrentReadingId,
    );
  }, [diOpenReadingIds, diCurrentReadingId, readingById]);

  const clientShadowBranches = useMemo(() => countActiveShadowBranches(diRuns), [diRuns]);
  const activeShadowBranches = diShadowSlotUsage
    ? diShadowSlotUsage.activeCount
    : clientShadowBranches;
  const shadowSlotCap = diShadowSlotUsage
    ? diShadowSlotUsage.maxConcurrent
    : DI_SHADOW_BRANCH_SLOT_CAP;
  const hasActiveSurface = Boolean(
    (diWorkbenchMode === 'inquiry' && diCurrentRunId) ||
      (diWorkbenchMode === 'read' && diCurrentReadingId),
  );
  const totalVisibleTabs = visibleRunIds.length + visibleReadingIds.length;

  if (totalVisibleTabs === 0 || (!hasActiveSurface && totalVisibleTabs < 2)) {
    return null;
  }

  const handleNewClick = () => {
    if (onNewSession) {
      onNewSession();
      return;
    }
    if (diWorkbenchMode === 'read') {
      diCloseReadingSession();
    } else {
      diCloseRun();
    }
  };

  return (
    <div className="di-open-tabs-bar" data-testid="di-open-tabs-bar">
      <div
        className="di-open-tabs-bar__list"
        role="tablist"
        aria-label={t('deepCreative.v2.tabsStrip.ariaLabel')}
      >
        {visibleRunIds.map((runId) => {
          const run = runById.get(runId);
          const isActive = diWorkbenchMode === 'inquiry' && diCurrentRunId === runId;
          const statusKind = resolveRunTabStatus(run);
          const title = run?.title?.trim() || runId;
          return (
            <div
              key={`run:${runId}`}
              className={`di-open-tab${isActive ? ' is-active' : ''}`}
              data-testid={`di-open-tab-run-${runId}`}
              data-active={isActive ? 'true' : 'false'}
              data-status={statusKind}
            >
              <Button
                size="small"
                appearance="subtle"
                role="tab"
                aria-selected={isActive}
                className="di-open-tab__trigger"
                title={title}
                onClick={() => void diOpenRun(runId)}
              >
                <StatusIndicator status={statusKind} />
                <FluentIcon name="sparkle" width={12} height={12} />
                <span className="di-open-tab__label">{title}</span>
              </Button>
              <Button
                size="small"
                appearance="subtle"
                className="di-open-tab__close"
                icon={<FluentIcon name="close" width={11} height={11} />}
                aria-label={t('deepCreative.v2.tabsStrip.closeTabAria', { title })}
                title={t('deepCreative.v2.tabsStrip.closeTabAria', { title })}
                data-testid={`di-open-tab-close-run-${runId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  diCloseRunTab(runId);
                }}
              />
            </div>
          );
        })}

        {visibleReadingIds.map((sessionId) => {
          const session = readingById.get(sessionId);
          const isActive = diWorkbenchMode === 'read' && diCurrentReadingId === sessionId;
          const busy = Boolean(diReadingActionBusyBySessionId[sessionId]);
          const statusKind = resolveReadingTabStatus(session, busy);
          const title = session?.title?.trim() || sessionId;
          return (
            <div
              key={`read:${sessionId}`}
              className={`di-open-tab di-open-tab--reading${isActive ? ' is-active' : ''}`}
              data-testid={`di-open-tab-reading-${sessionId}`}
              data-active={isActive ? 'true' : 'false'}
              data-status={statusKind}
            >
              <Button
                size="small"
                appearance="subtle"
                role="tab"
                aria-selected={isActive}
                className="di-open-tab__trigger"
                title={title}
                onClick={() => void diOpenReadingSession(sessionId)}
              >
                <StatusIndicator status={statusKind} />
                <FluentIcon name="book" width={12} height={12} />
                <span className="di-open-tab__label">{title}</span>
              </Button>
              <Button
                size="small"
                appearance="subtle"
                className="di-open-tab__close"
                icon={<FluentIcon name="close" width={11} height={11} />}
                aria-label={t('deepCreative.v2.tabsStrip.closeTabAria', { title })}
                title={t('deepCreative.v2.tabsStrip.closeTabAria', { title })}
                data-testid={`di-open-tab-close-reading-${sessionId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  diCloseReadingTab(sessionId);
                }}
              />
            </div>
          );
        })}
      </div>

      <div className="di-open-tabs-bar__meta">
        {activeShadowBranches > 0 && (
          <Tooltip
            label={t('deepCreative.v2.tabsStrip.shadowSlotsTooltip', {
              used: activeShadowBranches,
              max: shadowSlotCap,
            })}
          >
            <Badge
              appearance="outline"
              size="small"
              color={activeShadowBranches >= shadowSlotCap ? 'warning' : 'informative'}
              data-testid="di-shadow-slots-badge"
            >
              {t('deepCreative.v2.tabsStrip.shadowSlots', {
                used: activeShadowBranches,
                max: shadowSlotCap,
              })}
            </Badge>
          </Tooltip>
        )}
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="add" width={12} height={12} />}
          data-testid="di-open-tabs-new-btn"
          onClick={handleNewClick}
        >
          {t('deepCreative.v2.tabsStrip.newTabBtn')}
        </Button>
      </div>
    </div>
  );
}
