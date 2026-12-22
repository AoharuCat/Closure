import { memo } from 'react';
import type { DeconReportMeta, DeconReportRow } from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { VirtualList } from '../../shared/components/VirtualList';
import type { DeconTranslateFn } from './DeconCanonBrowserView';
import {
  DeconUnitFilterBar,
  extractUnitChapterRange,
  type DeconArcOption,
  type DeconUnitStatusFilter,
} from './DeconUnitFilterBar';

export interface DeconReportReaderPaneProps {
  metas: readonly DeconReportMeta[];
  labelForMeta: (meta: DeconReportMeta) => string;
  fallbackHintKey: string;
  outputTab: string;
  activeTabReport: DeconReportRow | null;
  reportContentKey: string | null;
  reportContentLoading: boolean;
  reportHtml: string | null;
  unitFilter: string;
  onChangeUnitFilter: (value: string) => void;
  unitStatusFilter: DeconUnitStatusFilter;
  onChangeUnitStatusFilter?: (value: DeconUnitStatusFilter) => void;
  unitArcFilter: string;
  onChangeUnitArcFilter?: (value: string) => void;
  arcs: readonly DeconArcOption[];
  skippedUnits?: ReadonlySet<string>;
  onOpenReport: (meta: DeconReportMeta, force?: boolean) => void;
  onAnchorJump: (anchor: DeconReportRow['anchors'][number]) => void;
  chapterText: (chapterIndex: number) => string;
  onPromoteScene?: (unit: string) => void;
  promotingScene?: boolean;
  canPromoteScene: boolean;
  t: DeconTranslateFn;
}

export const DeconReportReaderPane = memo(function DeconReportReaderPane({
  metas,
  labelForMeta,
  fallbackHintKey,
  outputTab,
  activeTabReport,
  reportContentKey,
  reportContentLoading,
  reportHtml,
  unitFilter,
  onChangeUnitFilter,
  unitStatusFilter,
  onChangeUnitStatusFilter,
  unitArcFilter,
  onChangeUnitArcFilter,
  arcs,
  skippedUnits,
  onOpenReport,
  onAnchorJump,
  chapterText,
  onPromoteScene,
  promotingScene = false,
  canPromoteScene,
  t,
}: DeconReportReaderPaneProps) {
  const isSingleWholeBook = metas.length === 1 && metas[0]?.unit === 'all';
  const q = unitFilter.trim().toLowerCase();
  const activeArc =
    unitArcFilter !== 'all' ? (arcs.find((a) => a.id === unitArcFilter) ?? null) : null;
  const isChapterOrScene = outputTab === 'chapters' || outputTab === 'scenes';
  const visibleMetas = isSingleWholeBook
    ? metas
    : metas.filter((m) => {
        if (q && !labelForMeta(m).toLowerCase().includes(q) && !m.unit.toLowerCase().includes(q)) {
          return false;
        }
        if (isChapterOrScene && unitStatusFilter !== 'all' && skippedUnits) {
          const isSkipped = skippedUnits.has(m.unit);
          if (unitStatusFilter === 'skipped' && !isSkipped) return false;
          if (unitStatusFilter === 'done' && isSkipped) return false;
        }
        if (isChapterOrScene && activeArc !== null) {
          const range = extractUnitChapterRange(m.unit);
          if (
            range !== null &&
            (range.end < activeArc.chapterStart || range.start > activeArc.chapterEnd)
          ) {
            return false;
          }
        }
        return true;
      });

  const renderBody = () => {
    if (reportContentLoading && activeTabReport === null) {
      return (
        <div className="materials-form-loading decon-reporthint">{t('decon.output.loading')}</div>
      );
    }
    if (activeTabReport === null) {
      return <div className="materials-empty decon-reporthint">{t(fallbackHintKey)}</div>;
    }
    return (
      <>
        {outputTab === 'scenes' && onPromoteScene && (
          <div className="decon-scene-actions">
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="sparkle" />}
              disabled={!canPromoteScene || promotingScene}
              onClick={() => onPromoteScene(activeTabReport.unit)}
              data-decon-action="promote-scene-exemplar"
            >
              {t('decon.scene.promoteExemplar')}
            </Button>
          </div>
        )}
        {activeTabReport.anchors.length > 0 && (
          <div className="decon-anchors" data-decon-report-anchors={activeTabReport.anchors.length}>
            <div className="craft-grouphead">
              <span className="craft-grouphead-name">{t('decon.output.anchorsTitle')}</span>
            </div>
            {activeTabReport.anchors.map((anchor, idx) => {
              const quote = (anchor as { quote?: unknown }).quote;
              return (
                <div key={idx} className="decon-anchor" data-decon-anchor={idx}>
                  <span className="decon-anchor-range">
                    {t('decon.output.anchorRow', {
                      chapter: chapterText(anchor.chapterIndex),
                      start: anchor.paraStart,
                      end: anchor.paraEnd,
                    })}
                    <Tooltip label={t('decon.output.anchorJumpHint')} placement="top">
                      <Button
                        type="button"
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="eye" />}
                        className="materials-iconbtn"
                        aria-label={`${t('decon.output.anchorJump')} · ${chapterText(anchor.chapterIndex)}`}
                        onClick={() => onAnchorJump(anchor)}
                        data-decon-anchor-jump={idx}
                      />
                    </Tooltip>
                  </span>
                  {typeof quote === 'string' && quote.length > 0 && (
                    <blockquote className="craft-compare-quote">{quote}</blockquote>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div
          className="decon-reportmd agent-msg-md"
          data-decon-report-md="true"
          dangerouslySetInnerHTML={{ __html: reportHtml ?? '' }}
        />
      </>
    );
  };

  return (
    <div className={`decon-reportview${isSingleWholeBook ? ' decon-reportview--single' : ''}`}>
      <div className={`decon-reportlist${isSingleWholeBook ? ' decon-reportlist--inline' : ''}`}>
        {!isSingleWholeBook &&
        isChapterOrScene &&
        onChangeUnitStatusFilter &&
        onChangeUnitArcFilter ? (
          <DeconUnitFilterBar
            filterText={unitFilter}
            onFilterTextChange={onChangeUnitFilter}
            statusFilter={unitStatusFilter}
            onStatusFilterChange={onChangeUnitStatusFilter}
            arcFilter={unitArcFilter}
            onArcFilterChange={onChangeUnitArcFilter}
            arcs={arcs}
            showStatusFilter={Boolean(skippedUnits)}
            t={t}
          />
        ) : (
          !isSingleWholeBook &&
          metas.length >= 2 && (
            <DeconUnitFilterBar
              filterText={unitFilter}
              onFilterTextChange={onChangeUnitFilter}
              statusFilter="all"
              onStatusFilterChange={() => {}}
              arcFilter="all"
              onArcFilterChange={() => {}}
              arcs={[]}
              showStatusFilter={false}
              t={t}
            />
          )
        )}
        <VirtualList
          className="decon-reportlist-items"
          items={visibleMetas}
          estimateSize={32}
          enableKeyboardNav
          scrollMode="self"
          getItemKey={(meta) => `${meta.kind}:${meta.unit}`}
          footer={
            !isSingleWholeBook && visibleMetas.length === 0 ? (
              <div className="materials-empty decon-filter-empty">
                {t('decon.output.filterEmpty')}
              </div>
            ) : undefined
          }
          renderItem={(meta) => {
            const rowKey = `${meta.kind}:${meta.unit}`;
            const isActive =
              activeTabReport !== null
                ? `${activeTabReport.kind}:${activeTabReport.unit}` === rowKey
                : reportContentKey === rowKey;
            return (
              <Button
                key={rowKey}
                type="button"
                size="small"
                appearance={isActive ? 'secondary' : 'subtle'}
                className={`decon-reportrow${isActive ? ' is-active' : ''}`}
                onClick={() => onOpenReport(meta, false)}
                data-decon-report-row={rowKey}
              >
                {labelForMeta(meta)}
              </Button>
            );
          }}
        />
      </div>
      <div className="decon-reportbody">{renderBody()}</div>
    </div>
  );
});
