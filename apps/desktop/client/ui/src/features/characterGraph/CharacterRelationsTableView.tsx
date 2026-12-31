import { useMemo, useState } from 'react';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { PanelBody, PanelEmpty } from '../../shared/components/panel';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import type { QualifiedGraphResult } from './domain/types';
import { resolveDiscrepancyBadge, type DualTrackEnrichedEdge } from './GraphViewState';
import { tOr, type GraphTranslator } from './uiTypes';

type RelationFilter = 'all' | 'undercurrent' | 'discrepancy';

export interface CharacterRelationsTableViewProps {
  result: QualifiedGraphResult;
  selectedEdgeId: string | null;
  search: string;
  onSelectEdge: (edgeId: string) => void;
  t: GraphTranslator;
}

export function CharacterRelationsTableView({
  result,
  selectedEdgeId,
  search,
  onSelectEdge,
  t,
}: CharacterRelationsTableViewProps) {
  const [filter, setFilter] = useState<RelationFilter>('all');
  const nodeName = (id: string) => result.nodes.find((n) => n.id === id)?.label ?? id;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return result.edges.filter((raw) => {
      const item = raw as DualTrackEnrichedEdge;
      if (filter === 'undercurrent' && item.displayOrigin !== 'undercurrent') return false;
      if (filter === 'discrepancy' && !item.dramaticDiscrepancy) return false;
      if (!q) return true;
      const hay =
        `${nodeName(item.from)} ${nodeName(item.to)} ${item.label} ${t(`relation.${item.relationType}`)}`.toLowerCase();
      return hay.includes(q);
    });
  }, [result.edges, result.nodes, filter, search, t]);

  return (
    <div className="char-graph-table-view" data-cg-table-view="true">
      <div className="char-graph-table-toolbar">
        <SegmentedControl<RelationFilter>
          variant="compact"
          aria-label={tOr(t, 'v2.relationFilterLabel', '关系筛选')}
          value={filter}
          onChange={setFilter}
          options={[
            {
              value: 'all',
              label: tOr(t, 'v2.filterAll', `全部 (${result.edges.length})`, {
                count: result.edges.length,
              }),
            },
            { value: 'discrepancy', label: tOr(t, 'v2.filterDiscrepancy', '存在背离') },
            { value: 'undercurrent', label: tOr(t, 'v2.filterUndercurrent', '幕后暗流') },
          ]}
        />
        <span className="char-graph-table-count">
          {t('scope', { nodes: result.nodes.length, edges: filtered.length })}
        </span>
      </div>

      <PanelBody className="char-graph-table-body">
        {filtered.length === 0 ? (
          <PanelEmpty
            title={t(
              result.edges.length === 0
                ? result.completeness === 'complete'
                  ? 'emptyRelations'
                  : result.completeness
                : 'noMatches',
            )}
            decorated={false}
          />
        ) : (
          <ul
            className="closure-character-graph__relations char-graph-table-list"
            aria-label={t('relationships')}
          >
            <li className="char-graph-table-grid char-graph-table-head" aria-hidden="true">
              <span>{tOr(t, 'v2.colEndpoints', '关联角色')}</span>
              <span>{tOr(t, 'v2.colRelation', '关系与描述')}</span>
              <span>{tOr(t, 'v2.colTrack', '来源状态')}</span>
              <span />
            </li>
            {filtered.map((rawItem) => {
              const item = rawItem as DualTrackEnrichedEdge;
              const disc = item.dramaticDiscrepancy;
              const badge = disc ? resolveDiscrepancyBadge(disc.kind, t) : null;
              const fromLabel = nodeName(item.from);
              const toLabel = nodeName(item.to);
              const relText = item.label || t(`relation.${item.relationType}`);
              const isSelected = selectedEdgeId === item.id;
              return (
                <li key={item.id} className="char-graph-table-row">
                  <Button
                    appearance="subtle"
                    className={`char-graph-table-grid char-graph-table-row-btn${isSelected ? ' is-selected' : ''}`}
                    aria-pressed={isSelected}
                    onClick={() => onSelectEdge(item.id)}
                  >
                    <span
                      className="char-graph-table-cell char-graph-table-cell--endpoints"
                      title={t('endpoint', { from: fromLabel, to: toLabel })}
                    >
                      <span className="char-graph-table-endpoint-from">{fromLabel}</span>
                      <span className="char-graph-table-endpoint-to">→ {toLabel}</span>
                    </span>
                    <span className="char-graph-table-cell char-graph-table-cell--relation">
                      <span className="char-graph-table-rel-label" title={relText}>
                        {relText}
                      </span>
                      {badge && disc && (
                        <Badge
                          appearance="tint"
                          color={disc.kind === 'offstage_undercurrent' ? 'brand' : 'danger'}
                          data-list-discrepancy={disc.kind}
                        >
                          {badge}
                        </Badge>
                      )}
                      {item.displayOrigin === 'undercurrent' && (
                        <Badge appearance="ghost" color="brand">
                          {t('divergence.undercurrentOrigin')}
                        </Badge>
                      )}
                    </span>
                    <span className="char-graph-table-cell char-graph-table-cell--status">
                      <Badge appearance="tint" color="subtle">
                        {t(`domain.${item.domain}`)}
                      </Badge>
                      <span className="char-graph-table-status-text">
                        {t(`actualities.${item.actuality}`)} ·{' '}
                        {t(`evidenceState.${item.evidenceState}`)}
                      </span>
                    </span>
                    <span
                      className="char-graph-table-cell char-graph-table-cell--chevron"
                      aria-hidden="true"
                    >
                      <FluentIcon name="chevronRight" />
                    </span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </PanelBody>
    </div>
  );
}
