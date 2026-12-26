import { useState } from 'react';
import type {
  EpistemicAcquisitionTier,
  WorldEpistemicSummaryResult,
} from '@closure/shared-contracts';
import { FluentIcon, Input, Switch } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { PanelError, PanelLoading } from '../../../shared/components/panel';
import {
  TIER_ORDER,
  formatEpistemicTierLabel,
  type EpistemicTranslateOr,
} from '../worldEpistemicModel';
import type { Translate } from '../worldLabels';
import { EpistemicAlertsRail } from './EpistemicAlertsRail';
import { EpistemicMatrixTable, type SelectedEpistemicCell } from './EpistemicMatrixTable';

export interface EpistemicTabProps {
  summary: WorldEpistemicSummaryResult | null;
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onJumpSubject: (subjectId: string) => void;
  onFocusGraph: (actorId?: string) => void;
  t: Translate;
  tOr: EpistemicTranslateOr;
}

export function EpistemicTab({
  summary,
  loading,
  error = null,
  onRetry,
  resolveSubjectName,
  onJumpSubject,
  onFocusGraph,
  t,
  tOr,
}: EpistemicTabProps) {
  const [tierFilter, setTierFilter] = useState<EpistemicAcquisitionTier | 'all'>('all');
  const [search, setSearch] = useState('');
  const [onlyGaps, setOnlyGaps] = useState(false);
  const [selectedCell, setSelectedCell] = useState<SelectedEpistemicCell | null>(null);

  const totalCount = summary?.entries.length ?? 0;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
      }}
      data-testid="world-sandbox-epistemic"
    >
      <div className="ws-context-bar">
        <div className="ws-context-bar__group">
          <SegmentedControl
            size="sm"
            variant="compact"
            value={tierFilter}
            onChange={(v) => setTierFilter(v as EpistemicAcquisitionTier | 'all')}
            options={[
              {
                value: 'all',
                label: `${tOr('worldSandbox.epistemic.filterAll', '全部')} ${totalCount}`,
              },
              ...TIER_ORDER.map((tier) => ({
                value: tier,
                label: `${formatEpistemicTierLabel(tier, tOr)} ${summary?.tierCounts[tier] ?? 0}`,
              })),
            ]}
          />
        </div>
        <div className="ws-context-bar__group">
          <Input
            size="small"
            contentBefore={<FluentIcon name="search" />}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={tOr('worldSandbox.epistemic.searchPlaceholder', '搜索角色或事实…')}
          />
          <Switch
            checked={onlyGaps}
            onChange={(_, data) => setOnlyGaps(data.checked)}
            label={tOr('worldSandbox.epistemic.onlyGapSwitch', '仅看存在认知差')}
          />
        </div>
      </div>

      {loading && !summary ? (
        <PanelLoading rows={5} label={t('worldState.loading')} />
      ) : error && !summary ? (
        <PanelError
          title={t('worldState.errorTitle')}
          message={error}
          onRetry={onRetry}
          retryLabel={t('worldState.retry')}
        />
      ) : (
        <div className="ws-epistemic-split">
          <EpistemicAlertsRail
            summary={summary}
            highlightedFactKey={selectedCell?.factKey ?? null}
            resolveSubjectName={resolveSubjectName}
            onHighlightFact={(factKey, characterId) => setSelectedCell({ factKey, characterId })}
            onFocusGraph={onFocusGraph}
            onJumpSubject={onJumpSubject}
            t={t}
            tOr={tOr}
          />
          <EpistemicMatrixTable
            summary={summary}
            tierFilter={tierFilter}
            search={search}
            onlyGaps={onlyGaps}
            selectedCell={selectedCell}
            onSelectCell={setSelectedCell}
            resolveSubjectName={resolveSubjectName}
            onFocusGraph={onFocusGraph}
            onJumpSubject={onJumpSubject}
            t={t}
            tOr={tOr}
          />
        </div>
      )}
    </div>
  );
}
