import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  UsageCacheStatusSummary,
  UsageDrilldownResponse,
  UsageDrilldownWindow,
} from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod } from '../../shared/api/callDesktop';
import { EmptyState } from '../../shared/components/EmptyState';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { formatTokenCount } from '../../shared/utils/numberFormat';
import { computeVerifiedCacheHitRate, type UsageTranslateFn } from './usageFormatters';
import './usageDrilldown.css';

type Props = {
  t: UsageTranslateFn;
  defaultWindow?: UsageDrilldownWindow;
  refreshToken?: number;
};

type TokenRowMetrics = {
  calls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
};

function NullableTokenCell({ t, value }: { t: UsageTranslateFn; value: number | null }) {
  return value === null ? (
    <span className="usage-cell-null">{t('usagePanel.tokensUnreported')}</span>
  ) : (
    <>{formatTokenCount(value)}</>
  );
}

function BreakdownTableHead({ t, firstLabel }: { t: UsageTranslateFn; firstLabel: string }) {
  return (
    <thead>
      <tr>
        <th>{firstLabel}</th>
        <th className="usage-table-num">{t('usagePanel.callsColumn')}</th>
        <th className="usage-table-num">{t('usagePanel.input')}</th>
        <th className="usage-table-num">{t('usagePanel.output')}</th>
        <th className="usage-table-num">{t('usagePanel.cacheRead')}</th>
        <th className="usage-table-num">{t('usagePanel.drilldown.cacheWrite')}</th>
        <th className="usage-table-num">{t('usagePanel.tokens')}</th>
      </tr>
    </thead>
  );
}

function BreakdownTokenCells({ t, row }: { t: UsageTranslateFn; row: TokenRowMetrics }) {
  const vals = [
    row.inputTokens,
    row.outputTokens,
    row.cacheReadTokens,
    row.cacheWriteTokens,
    row.totalTokens,
  ];
  return (
    <>
      <td className="usage-table-num">{formatTokenCount(row.calls)}</td>
      {vals.map((val, i) => (
        <td key={i} className="usage-table-num">
          <NullableTokenCell t={t} value={val} />
        </td>
      ))}
    </>
  );
}

function CacheVerificationStrip({
  t,
  summary,
}: {
  t: UsageTranslateFn;
  summary: UsageCacheStatusSummary;
}) {
  const hitRate = computeVerifiedCacheHitRate(summary);
  const fmt = (v: number | null) =>
    v === null ? t('usagePanel.tokensUnreported') : formatTokenCount(v);
  return (
    <div
      className="usage-cache-summary"
      data-testid="usage-cache-summary"
      aria-label={t('usagePanel.drilldown.cacheSummaryLabel')}
    >
      <div
        className={`usage-cache-card${summary.reportedCalls > 0 ? ' usage-cache-card--reported' : ''}`}
        data-testid="usage-cache-reported"
      >
        <span className="usage-cache-card__label">{t('usagePanel.drilldown.cacheReported')}</span>
        <span className="usage-cache-card__value">
          {hitRate !== null ? hitRate : t('usagePanel.drilldown.cacheRateUnavailable')}
        </span>
        <span className="usage-cache-card__meta">
          <span>{t('usagePanel.calls', { n: formatTokenCount(summary.reportedCalls) })}</span>
          <span>{`${t('usagePanel.cacheRead')} ${fmt(summary.cacheReadTokens)}`}</span>
          <span>{`${t('usagePanel.drilldown.cacheWrite')} ${fmt(summary.cacheWriteTokens)}`}</span>
        </span>
      </div>
      <div className="usage-cache-card" data-testid="usage-cache-unavailable">
        <span className="usage-cache-card__label">
          {t('usagePanel.drilldown.cacheUnavailable')}
        </span>
        <span className="usage-cache-card__value">
          {formatTokenCount(summary.unavailableCalls)}
        </span>
        <span className="usage-cache-card__meta">
          <span>{t('usagePanel.drilldown.cacheUnavailableHint')}</span>
        </span>
      </div>
      <div
        className={`usage-cache-card${summary.invalidCalls > 0 ? ' usage-cache-card--invalid' : ''}`}
        data-testid="usage-cache-invalid"
      >
        <span className="usage-cache-card__label">{t('usagePanel.drilldown.cacheInvalid')}</span>
        <span className="usage-cache-card__value">{formatTokenCount(summary.invalidCalls)}</span>
        <span className="usage-cache-card__meta">
          <span>{t('usagePanel.drilldown.cacheInvalidHint')}</span>
        </span>
      </div>
    </div>
  );
}

/** Lazy-loaded project/chapter drilldown with tri-state prompt cache verification. */
export default function UsageDrilldownSection({
  t,
  defaultWindow = 'last7d',
  refreshToken = 0,
}: Props) {
  const [windowKey, setWindowKey] = useState<UsageDrilldownWindow>(defaultWindow);
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(undefined);
  const [data, setData] = useState<UsageDrilldownResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const windowOptions = useMemo<SegmentedOption<UsageDrilldownWindow>[]>(
    () => [
      { value: 'today', label: t('usagePanel.today') },
      { value: 'last7d', label: t('usagePanel.last7d') },
      { value: 'month', label: t('usageBilling.monthWindow') },
      { value: 'all', label: t('usagePanel.drilldown.windowAll') },
    ],
    [t],
  );

  const loadDrilldown = useCallback(
    async (win: UsageDrilldownWindow, projectId?: string) => {
      const seq = ++reqSeqRef.current;
      if (!hasDesktopMethod('models', 'usageDrilldown')) {
        setData(null);
        setError(t('usagePanel.drilldown.unavailable'));
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await callDesktop('models', 'usageDrilldown', {
          window: win,
          ...(projectId ? { projectId } : {}),
        });
        if (seq === reqSeqRef.current) setData(res);
      } catch {
        if (seq === reqSeqRef.current) setError(t('usagePanel.drilldown.loadFailed'));
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void refreshToken;
    void loadDrilldown(windowKey, selectedProjectId);
  }, [loadDrilldown, refreshToken, selectedProjectId, windowKey]);

  const selectedProjectLabel = selectedProjectId
    ? (data?.projects.find((p) => p.projectId === selectedProjectId)?.projectLabel ??
      selectedProjectId)
    : undefined;

  return (
    <section
      className="usage-drilldown-section"
      aria-label={t('usagePanel.drilldown.title')}
      data-testid="usage-drilldown-section"
    >
      <div className="usage-drilldown-header">
        <div className="usage-drilldown-title-wrap">
          <h3 className="settings-page-title">{t('usagePanel.drilldown.title')}</h3>
          <p className="usage-hint">{t('usagePanel.drilldown.subtitle')}</p>
        </div>
        <div className="usage-drilldown-controls">
          <SegmentedControl
            aria-label={t('usagePanel.drilldown.windowLabel')}
            size="sm"
            variant="compact"
            options={windowOptions}
            value={windowKey}
            onChange={(next) => {
              setSelectedProjectId(undefined);
              setWindowKey(next);
            }}
          />
          {loading ? (
            <span className="usage-drilldown-loading" aria-live="polite">
              <Spinner size="tiny" />
            </span>
          ) : null}
        </div>
      </div>

      {error ? (
        <AlertBanner
          intent="warning"
          compact
          action={{
            label: t('usagePanel.refresh'),
            onClick: () => void loadDrilldown(windowKey, selectedProjectId),
          }}
        >
          {error}
        </AlertBanner>
      ) : null}

      {data ? <CacheVerificationStrip t={t} summary={data.cacheSummary} /> : null}

      {data && data.projects.length === 0 ? (
        <EmptyState
          size="compact"
          decorated={false}
          iconName="dataUsage"
          title={t('usagePanel.drilldown.emptyTitle')}
          description={t('usagePanel.drilldown.emptyDesc')}
        />
      ) : data ? (
        <>
          <div
            className="usage-table-scroll"
            role="region"
            tabIndex={0}
            aria-label={t('usagePanel.drilldown.projectsTableLabel')}
          >
            <table className="usage-table" data-testid="usage-drilldown-projects-table">
              <BreakdownTableHead t={t} firstLabel={t('usagePanel.drilldown.projectColumn')} />
              <tbody>
                {data.projects.map((row) => {
                  const isAttributed = row.projectId !== null;
                  const isSelected = isAttributed && row.projectId === selectedProjectId;
                  return (
                    <tr
                      key={row.projectId ?? '__unattributed'}
                      className={isSelected ? 'usage-drilldown-row--selected' : undefined}
                    >
                      <td>
                        {isAttributed && row.projectId !== null ? (
                          <Button
                            type="button"
                            appearance="transparent"
                            size="small"
                            className="usage-drilldown-project-btn"
                            data-testid={`usage-drilldown-project-${row.projectId}`}
                            onClick={() => setSelectedProjectId(row.projectId!)}
                          >
                            {row.projectLabel}
                          </Button>
                        ) : (
                          <span className="usage-drilldown-project-muted">
                            {row.projectLabel || t('usagePanel.drilldown.unattributedProject')}
                          </span>
                        )}
                      </td>
                      <BreakdownTokenCells t={t} row={row} />
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {selectedProjectId ? (
            <>
              <div className="usage-drilldown-subbar">
                <h4 className="usage-drilldown-subtitle">
                  {t('usagePanel.drilldown.chaptersHeading', {
                    project: selectedProjectLabel ?? selectedProjectId,
                  })}
                </h4>
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  icon={<FluentIcon name="close" />}
                  data-testid="usage-drilldown-clear-project"
                  onClick={() => setSelectedProjectId(undefined)}
                >
                  {t('usagePanel.drilldown.clearProject')}
                </Button>
              </div>
              {data.chapters.length === 0 ? (
                <InlineNotice intent="neutral" compact>
                  {t('usagePanel.drilldown.chaptersEmpty')}
                </InlineNotice>
              ) : (
                <div
                  className="usage-table-scroll"
                  role="region"
                  tabIndex={0}
                  aria-label={t('usagePanel.drilldown.chaptersTableLabel')}
                >
                  <table className="usage-table" data-testid="usage-drilldown-chapters-table">
                    <BreakdownTableHead
                      t={t}
                      firstLabel={t('usagePanel.drilldown.chapterColumn')}
                    />
                    <tbody>
                      {data.chapters.map((row, idx) => (
                        <tr key={row.chapterId ?? `__unattributed_chapter_${idx}`}>
                          <td>
                            {row.chapterId ?? (
                              <span className="usage-drilldown-project-muted">
                                {t('usagePanel.drilldown.unattributedChapter')}
                              </span>
                            )}
                          </td>
                          <BreakdownTokenCells t={t} row={row} />
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
