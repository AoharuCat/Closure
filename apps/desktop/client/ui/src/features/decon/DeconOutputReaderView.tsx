import { memo } from 'react';
import {
  isDeconStyleOnlyJob,
  type DeconReportMeta,
  type DeconReportRow,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Tab, TabList, Tooltip } from '../../shared/components/fluent';
import { PanelEmpty } from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import { StyleExemplarDeconHost } from '../writing-rules/exemplars/StyleExemplarDeconHost';
import {
  DeconCanonBrowserView,
  type DeconCanonEntryList,
  type DeconTranslateFn,
} from './DeconCanonBrowserView';
import type { DeconJobData } from './DeconGateAndProgressView';

export type DeconOutputTabId = 'reading' | 'chapters' | 'scenes' | 'style' | 'canon';

export type DeconStyleStatsSummary = {
  sentenceChars: { count: number; avg: number; max: number };
  paragraphChars: { count: number; avg: number; max: number };
  dialogueLineRatio: number;
};

const OUTPUT_TABS: ReadonlyArray<{ id: DeconOutputTabId; labelKey: string }> = [
  { id: 'reading', labelKey: 'decon.output.tabReading' },
  { id: 'chapters', labelKey: 'decon.output.tabChapters' },
  { id: 'scenes', labelKey: 'decon.output.tabScenes' },
  { id: 'style', labelKey: 'decon.output.tabStyle' },
  { id: 'canon', labelKey: 'decon.output.tabCanon' },
];

export interface DeconOutputReaderViewProps {
  job: DeconJobData | null;
  outputTab: DeconOutputTabId;
  onSelectOutputTab: (tab: DeconOutputTabId) => void;
  tabCounts: Record<DeconOutputTabId, number>;
  tabMetas: (tab: string) => DeconReportMeta[];
  styleMetas: DeconReportMeta[];
  styleStats: DeconStyleStatsSummary | null;
  activeTabReport: DeconReportRow | null;
  reportContentKey: string | null;
  reportContentLoading: boolean;
  reportHtml: string | null;
  unitFilter: string;
  onChangeUnitFilter: (value: string) => void;
  onOpenReport: (meta: DeconReportMeta, force?: boolean) => void;
  onAnchorJump: (anchor: DeconReportRow['anchors'][number]) => void;
  chapterText: (chapterIndex: number) => string;
  reportText: (meta: DeconReportMeta) => string;
  kindText: (kind: string) => string;
  canon: DeconCanonEntryList;
  canonDomainFilter: string;
  onSelectCanonDomainFilter: (domain: string) => void;
  canonAiView: boolean;
  onToggleCanonAiView: () => void;
  currentProjectName: string | null;
  projectPath?: string;
  onExportStyle: () => void;
  craftCount: number | null;
  materialId: string | null;
  onJumpCraft: () => void;
  savingPack: boolean;
  onSavePresetPack: () => void;
  t: DeconTranslateFn;
}

export const DeconOutputReaderView = memo(function DeconOutputReaderView({
  job,
  outputTab,
  onSelectOutputTab,
  tabCounts,
  tabMetas,
  styleMetas,
  styleStats,
  activeTabReport,
  reportContentKey,
  reportContentLoading,
  reportHtml,
  unitFilter,
  onChangeUnitFilter,
  onOpenReport,
  onAnchorJump,
  chapterText,
  reportText,
  kindText,
  canon,
  canonDomainFilter,
  onSelectCanonDomainFilter,
  canonAiView,
  onToggleCanonAiView,
  currentProjectName,
  projectPath,
  onExportStyle,
  craftCount,
  materialId,
  onJumpCraft,
  savingPack,
  onSavePresetPack,
  t,
}: DeconOutputReaderViewProps) {
  const isStyleOnly = isDeconStyleOnlyJob(job);
  const renderReportBody = (fallbackHintKey: string) => {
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

  /** 自适应单/双栏报告阅读器（单篇全书报告收起左侧 220px 空栏，居中展开 76ch 书页）。 */
  const renderAdaptiveReportReader = (
    metas: readonly DeconReportMeta[],
    labelForMeta: (meta: DeconReportMeta) => string,
    fallbackHintKey: string,
  ) => {
    const isSingleWholeBook = metas.length === 1 && metas[0]?.unit === 'all';
    const normalizedFilter = unitFilter.trim().toLowerCase();
    const visibleMetas =
      !isSingleWholeBook && normalizedFilter !== ''
        ? metas.filter((m) => {
            const label = labelForMeta(m).toLowerCase();
            return (
              label.includes(normalizedFilter) || m.unit.toLowerCase().includes(normalizedFilter)
            );
          })
        : metas;

    return (
      <div className={`decon-reportview${isSingleWholeBook ? ' decon-reportview--single' : ''}`}>
        <div className={`decon-reportlist${isSingleWholeBook ? ' decon-reportlist--inline' : ''}`}>
          {!isSingleWholeBook && metas.length >= 2 && (
            <Input
              size="small"
              className="decon-unit-filter"
              contentBefore={<FluentIcon name="search" />}
              placeholder={t('decon.output.filterUnits')}
              value={unitFilter}
              onChange={(_e, data) => onChangeUnitFilter(data.value)}
            />
          )}
          <div className="decon-reportlist-items">
            {visibleMetas.map((meta) => {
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
            })}
            {!isSingleWholeBook && visibleMetas.length === 0 && (
              <div className="materials-empty decon-filter-empty">
                {t('decon.output.filterEmpty')}
              </div>
            )}
          </div>
        </div>
        <div className="decon-reportbody">{renderReportBody(fallbackHintKey)}</div>
      </div>
    );
  };

  const renderTabContent = () => {
    switch (outputTab) {
      case 'canon':
        return (
          <DeconCanonBrowserView
            canon={canon}
            canonDomainFilter={canonDomainFilter}
            onSelectDomainFilter={onSelectCanonDomainFilter}
            canonAiView={canonAiView}
            onToggleAiView={onToggleCanonAiView}
            t={t}
          />
        );
      case 'style': {
        const legacyStyleBlock =
          styleMetas.length === 0 ? (
            styleStats !== null ? (
              <div className="decon-stylestats" data-decon-style-stats="true">
                <div className="craft-grouphead">
                  <span className="craft-grouphead-name">{t('decon.output.styleStatsTitle')}</span>
                </div>
                <div className="decon-stylestats-grid">
                  <div className="decon-stylestat-card" data-decon-style-stat="sentence">
                    <span className="decon-canonfield-label">
                      {t('decon.output.styleSentenceLabel')}
                    </span>
                    <span className="decon-canonfield-value decon-tabular">
                      {t('decon.output.styleDistribution', {
                        count: styleStats.sentenceChars.count,
                        avg: Math.round(styleStats.sentenceChars.avg),
                        max: styleStats.sentenceChars.max,
                      })}
                    </span>
                  </div>
                  <div className="decon-stylestat-card" data-decon-style-stat="paragraph">
                    <span className="decon-canonfield-label">
                      {t('decon.output.styleParagraphLabel')}
                    </span>
                    <span className="decon-canonfield-value decon-tabular">
                      {t('decon.output.styleDistribution', {
                        count: styleStats.paragraphChars.count,
                        avg: Math.round(styleStats.paragraphChars.avg),
                        max: styleStats.paragraphChars.max,
                      })}
                    </span>
                  </div>
                  <div className="decon-stylestat-card" data-decon-style-stat="dialogue">
                    <span className="decon-canonfield-label">
                      {t('decon.output.styleDialogueLabel')}
                    </span>
                    <span className="decon-canonfield-value decon-tabular">
                      {t('decon.output.styleDialogueRatio', {
                        ratio: Math.round(styleStats.dialogueLineRatio * 100),
                      })}
                    </span>
                  </div>
                </div>
                <div className="materials-form-loading" data-decon-style-needs-fine="true">
                  {t('decon.output.styleNeedsFine')}
                </div>
              </div>
            ) : (
              <PanelEmpty
                className="materials-state"
                data-decon-tab-empty="style"
                iconName="edit"
                decorated={false}
                title={t('decon.output.styleEmpty')}
              />
            )
          ) : (
            renderAdaptiveReportReader(
              styleMetas,
              (meta) => kindText(meta.kind),
              'decon.output.selectStyle',
            )
          );
        return (
          <>
            <StyleExemplarDeconHost
              jobId={job?.jobId}
              materialRef={job?.materialRef}
              projectPath={projectPath}
              currentProjectName={currentProjectName}
              isStyleOnly={isStyleOnly}
              legacyStyleBlock={legacyStyleBlock}
              t={t}
            />
            <div className="decon-callout decon-styleexport" data-decon-style-export="true">
              <div className="decon-callout-info">
                <FluentIcon name="sparkle" />
                {currentProjectName === null ? (
                  <span className="materials-form-loading">
                    {t('decon.output.styleExportNoProject')}
                  </span>
                ) : (
                  <span className="decon-callout-title">{currentProjectName}</span>
                )}
              </div>
              <Button
                size="small"
                appearance="secondary"
                disabled={currentProjectName === null}
                title={
                  currentProjectName === null ? t('decon.output.styleExportNoProject') : undefined
                }
                onClick={onExportStyle}
                data-decon-action="export-style"
              >
                {t('decon.output.styleExport')}
              </Button>
            </div>
          </>
        );
      }
      case 'reading':
      case 'chapters':
      case 'scenes': {
        const metas = tabMetas(outputTab);
        if (metas.length === 0) {
          const emptyKey =
            outputTab === 'reading'
              ? 'decon.output.readingEmpty'
              : outputTab === 'chapters'
                ? 'decon.output.chaptersEmpty'
                : 'decon.output.scenesEmpty';
          return (
            <PanelEmpty
              className="materials-state"
              data-decon-tab-empty={outputTab}
              iconName="document"
              decorated={false}
              title={t(emptyKey)}
              description={
                job?.tier === 'coarse' && (outputTab === 'chapters' || outputTab === 'scenes') ? (
                  <span data-decon-coarse-locked="true">{t('decon.output.coarseLockedHint')}</span>
                ) : undefined
              }
            />
          );
        }
        const hintKey =
          outputTab === 'reading'
            ? 'decon.output.selectReport'
            : outputTab === 'chapters'
              ? 'decon.output.selectChapter'
              : 'decon.output.selectScene';
        return renderAdaptiveReportReader(metas, reportText, hintKey);
      }
    }
  };

  return (
    <>
      {/* 产出阅读五 tab（Fluent TabList + 保留各 tab 阅读记忆与计数徽标）。 */}
      <TabList
        size="small"
        className="materials-scopetabs decon-output-tabs"
        selectedValue={outputTab}
        onTabSelect={(_e, data) => {
          const nextTab = data.value as DeconOutputTabId;
          if (outputTab !== nextTab) onSelectOutputTab(nextTab);
        }}
      >
        {OUTPUT_TABS.map((tab) => {
          const count = tabCounts[tab.id];
          return (
            <Tab
              key={tab.id}
              value={tab.id}
              className={`materials-scopetab decon-output-tab${outputTab === tab.id ? ' is-active' : ''}`}
              data-decon-tab={tab.id}
            >
              <span className="decon-output-tab-label">
                <span>{t(tab.labelKey)}</span>
                {count > 0 && <span className="decon-tab-count">{count}</span>}
              </span>
            </Tab>
          );
        })}
      </TabList>
      <ContentTransition transitionKey={outputTab}>{renderTabContent()}</ContentTransition>

      {/* 手艺卡审阅跳转卡（仅完整拆书展示）。 */}
      {!isStyleOnly && (
        <div className="decon-callout decon-craftzone" data-decon-craft-zone="true">
          <div className="decon-callout-info">
            <span className="craft-grouphead-name">{t('decon.output.craftZoneTitle')}</span>
            {craftCount !== null ? (
              <span className="materials-chip">
                {t('decon.output.craftZoneCount', { count: craftCount })}
              </span>
            ) : (
              <span className="materials-form-loading">{t('decon.output.craftZoneEmpty')}</span>
            )}
          </div>
          {craftCount !== null && (
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="openInNew" />}
              disabled={materialId === null}
              onClick={onJumpCraft}
              data-decon-action="jump-craft"
            >
              {t('decon.output.craftZoneJump')}
            </Button>
          )}
        </div>
      )}

      {job?.status === 'done' && (
        <div className="decon-callout decon-preset-pack" data-decon-preset-pack="true">
          <div className="decon-callout-info">
            <span className="craft-grouphead-name">{t('decon.output.savePackTitle')}</span>
            <span className="materials-form-loading">{t('decon.output.savePackHint')}</span>
          </div>
          <Button
            type="button"
            size="small"
            appearance="primary"
            icon={<FluentIcon name="archive" />}
            disabled={savingPack}
            onClick={onSavePresetPack}
            data-decon-action="save-preset-pack"
          >
            {t(savingPack ? 'decon.output.savePackSaving' : 'decon.output.savePackAction')}
          </Button>
        </div>
      )}
    </>
  );
});
