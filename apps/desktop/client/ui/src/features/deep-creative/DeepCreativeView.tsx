import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon, MessageBar, MessageBarBody } from '../../shared/components/fluent';
import { ContentTransition } from '../../shared/components/motion';
import { PanelBody, PanelEmpty, PanelLoading, PanelShell } from '../../shared/components/panel';
import { DeepCreativeModeHeader } from './DeepCreativeModeHeader';
import { hasDeepInquiryBridge, isDeepInquiryRunArchived } from '../../shared/api/deepInquiryApi';
import {
  ensureDeepInquiryEventSubscription,
  useDeepInquiryStore,
} from '../../shared/store/deepInquiryStore';
import { DeepInquiryWorkbench } from './v2/DeepInquiryWorkbench';
import { DeepInquiryRunListCard } from './v2/DeepInquiryRunListCard';
import { DeepCreativeRunTabs } from './v2/DeepCreativeRunTabs';
import type {
  DeepInquiryControlResult,
  DeepInquiryRunSummary,
  DeleteDeepInquiryRunResult,
} from '@closure/shared-contracts';
import './deep-creative.css';

type Props = { onClose: () => void };

type DcTranslator = (key: string, params?: Record<string, string | number>) => string;

/**
 * Archived Deep Inquiry view (also displays legacy V1 activities converted to read-only archived runs).
 */
function DeepInquiryArchiveView({
  archivedRuns,
  runsLoading,
  runsError,
  onOpenRun,
  onArchiveRun,
  onUnarchiveRun,
  onDeleteRun,
  t,
}: {
  archivedRuns: DeepInquiryRunSummary[];
  runsLoading: boolean;
  runsError: string | null;
  onOpenRun: (runId: string) => void;
  onArchiveRun: (runId: string) => Promise<DeepInquiryControlResult | null>;
  onUnarchiveRun: (runId: string) => Promise<DeepInquiryControlResult | null>;
  onDeleteRun: (runId: string) => Promise<DeleteDeepInquiryRunResult | null>;
  t: DcTranslator;
}) {
  const isInitialLoading = runsLoading && archivedRuns.length === 0;
  const isEmpty = !isInitialLoading && archivedRuns.length === 0 && !runsError;

  return (
    <div className="di-workbench di-archive-page" data-testid="di-archive-view">
      {runsError && (
        <MessageBar intent="error">
          <MessageBarBody>{runsError}</MessageBarBody>
        </MessageBar>
      )}

      {isInitialLoading ? (
        <PanelLoading label={t('deepCreative.view.loading')} twoLine />
      ) : isEmpty ? (
        <PanelEmpty
          decorated={false}
          title={t('deepCreative.v2.archive.emptyTitle')}
          description={t('deepCreative.v2.archive.emptyDescription')}
        />
      ) : (
        <section className="di-runs-section di-archive-section" data-testid="di-archived-runs-list">
          <div className="di-runs-section__head">
            <h3 className="di-section-title">
              {t('deepCreative.v2.archive.runsSectionTitle', { count: archivedRuns.length })}
            </h3>
          </div>
          <div className="di-run-list">
            {archivedRuns.map((run) => (
              <DeepInquiryRunListCard
                key={run.runId}
                run={run}
                onOpen={onOpenRun}
                onArchive={onArchiveRun}
                onUnarchive={onUnarchiveRun}
                onDelete={onDeleteRun}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function DeepCreativeView(_props: Props) {
  const { resolvedLocale, projectPath } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      projectPath: s.currentProject?.path ?? null,
    })),
  );
  const {
    diWorkbenchMode,
    diSetWorkbenchMode,
    diRuns,
    diRunsLoading,
    diRunsError,
    diCurrentRunId,
    diCurrentDetail,
    diHydrateOpenTabs,
    diLoadRuns,
    diLoadReadingSessions,
    diOpenRun,
    diCloseRun,
    diRefreshCurrentRun,
    diArchiveRun,
    diUnarchiveRun,
    diDeleteRun,
  } = useDeepInquiryStore(
    useShallow((s) => ({
      diWorkbenchMode: s.diWorkbenchMode,
      diSetWorkbenchMode: s.diSetWorkbenchMode,
      diRuns: s.diRuns,
      diRunsLoading: s.diRunsLoading,
      diRunsError: s.diRunsError,
      diCurrentRunId: s.diCurrentRunId,
      diCurrentDetail: s.diCurrentDetail,
      diHydrateOpenTabs: s.diHydrateOpenTabs,
      diLoadRuns: s.diLoadRuns,
      diLoadReadingSessions: s.diLoadReadingSessions,
      diOpenRun: s.diOpenRun,
      diCloseRun: s.diCloseRun,
      diRefreshCurrentRun: s.diRefreshCurrentRun,
      diArchiveRun: s.diArchiveRun,
      diUnarchiveRun: s.diUnarchiveRun,
      diDeleteRun: s.diDeleteRun,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const [refreshTick, setRefreshTick] = useState(0);
  const v2Available = hasDeepInquiryBridge();
  const showV2 = v2Available && diWorkbenchMode !== 'legacy';
  const headerMode = v2Available ? diWorkbenchMode : 'legacy';

  useEffect(() => {
    if (!v2Available) return;
    ensureDeepInquiryEventSubscription(useDeepInquiryStore);
  }, [v2Available]);

  useEffect(() => {
    if (!v2Available || !projectPath) return;
    diHydrateOpenTabs();
    void diLoadReadingSessions();
  }, [v2Available, projectPath, diHydrateOpenTabs, diLoadReadingSessions]);

  useEffect(() => {
    if (!v2Available || showV2 || !projectPath) return;
    void diLoadRuns();
  }, [v2Available, showV2, projectPath, diLoadRuns]);

  const archivedRuns = useMemo(
    () => (Array.isArray(diRuns) ? diRuns.filter((run) => isDeepInquiryRunArchived(run)) : []),
    [diRuns],
  );
  const activeRun =
    diCurrentDetail?.run ?? diRuns.find((run) => run.runId === diCurrentRunId) ?? null;
  const backLabel = isDeepInquiryRunArchived(activeRun)
    ? t('deepCreative.v2.modeLegacyArchive')
    : t('deepCreative.v2.backToLauncher');

  return (
    <PanelShell as="div" className="deep-creative">
      <PanelBody stateKey={!projectPath ? 'no-project' : 'ready'}>
        {!projectPath ? (
          <PanelEmpty title={t('deepCreative.view.noProject')} />
        ) : (
          <div className="di-workbench-shell">
            <DeepCreativeModeHeader
              mode={headerMode}
              className={headerMode === 'legacy' ? 'di-legacy-switch-bar' : undefined}
              onSelectMode={(mode) => diSetWorkbenchMode(mode)}
              actions={
                <>
                  {showV2 && diWorkbenchMode === 'inquiry' && diCurrentRunId && (
                    <Button
                      size="small"
                      appearance="subtle"
                      className="di-detail-back-btn"
                      icon={<FluentIcon name="back" />}
                      aria-label={backLabel}
                      title={backLabel}
                      data-testid="di-detail-back-btn"
                      onClick={() => {
                        const returnToArchive = isDeepInquiryRunArchived(activeRun);
                        diCloseRun();
                        if (returnToArchive) {
                          diSetWorkbenchMode('legacy');
                        }
                      }}
                    >
                      <span className="di-detail-back-btn__label">{backLabel}</span>
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="refresh" />}
                    aria-label={t('deepCreative.v2.refreshBtn')}
                    title={t('deepCreative.v2.refreshBtn')}
                    onClick={() => {
                      if (showV2 && diCurrentRunId) void diRefreshCurrentRun();
                      else void diLoadRuns();
                      setRefreshTick((n) => n + 1);
                    }}
                  />
                </>
              }
            />
            {showV2 && <DeepCreativeRunTabs />}
            <ContentTransition
              transitionKey={showV2 ? 'v2' : 'archive'}
              distance={0}
              className="di-workbench-stage"
            >
              {showV2 ? (
                <DeepInquiryWorkbench
                  key={projectPath}
                  refreshTick={refreshTick}
                  onSwitchLegacy={() => diSetWorkbenchMode('legacy')}
                />
              ) : (
                <DeepInquiryArchiveView
                  key={projectPath}
                  archivedRuns={archivedRuns}
                  runsLoading={diRunsLoading}
                  runsError={diRunsError}
                  onOpenRun={(runId) => void diOpenRun(runId)}
                  onArchiveRun={diArchiveRun}
                  onUnarchiveRun={diUnarchiveRun}
                  onDeleteRun={diDeleteRun}
                  t={t}
                />
              )}
            </ContentTransition>
          </div>
        )}
      </PanelBody>
    </PanelShell>
  );
}
