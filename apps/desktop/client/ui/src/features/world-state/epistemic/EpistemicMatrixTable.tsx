import { useMemo } from 'react';
import type {
  EpistemicAcquisitionTier,
  WorldEpistemicEntryDto,
  WorldEpistemicSummaryResult,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { EmptyState } from '../../../shared/components/EmptyState';
import { EpistemicTierBadge } from '../WorldEpistemicOverlay';
import type { Translate } from '../worldLabels';
import {
  formatEpistemicTierLabel,
  resolveEpistemicFactTitle,
  type EpistemicTranslateOr,
} from '../worldEpistemicModel';

export interface SelectedEpistemicCell {
  factKey: string;
  characterId: string;
}

export interface EpistemicMatrixTableProps {
  summary: WorldEpistemicSummaryResult | null;
  tierFilter: EpistemicAcquisitionTier | 'all';
  search: string;
  onlyGaps: boolean;
  selectedCell: SelectedEpistemicCell | null;
  onSelectCell: (cell: SelectedEpistemicCell | null) => void;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onFocusGraph: (actorId?: string) => void;
  onJumpSubject: (subjectId: string) => void;
  t: Translate;
  tOr: EpistemicTranslateOr;
}

const normKey = (raw: string) => raw.trim().replace(/^\/+/, '').toLowerCase();

export function EpistemicMatrixTable({
  summary,
  tierFilter,
  search,
  onlyGaps,
  selectedCell,
  onSelectCell,
  resolveSubjectName,
  onFocusGraph,
  onJumpSubject,
  t,
  tOr,
}: EpistemicMatrixTableProps) {
  const { characters, factRows, cellMap, conflictKeys, outdatedKeys } = useMemo(() => {
    const entries = summary?.entries ?? [];
    const conflicts = new Set<string>();
    const outdated = new Set<string>();
    for (const r of summary?.conflictRumors ?? []) {
      conflicts.add(`${r.characterId}:${normKey(r.factPath)}`);
    }
    for (const o of summary?.outdatedNpcAwareness ?? []) {
      outdated.add(`${o.characterId}:${normKey(o.predicate)}`);
    }

    const q = search.trim().toLowerCase();
    const charCounts = new Map<string, { id: string; name: string; count: number }>();
    const rowMeta = new Map<
      string,
      { key: string; label: string; factPath: string; hasGap: boolean }
    >();
    const map = new Map<string, WorldEpistemicEntryDto>();

    for (const e of entries) {
      const fk = normKey(e.factPath || e.factKey);
      const cellKey = `${e.characterId}:${fk}`;
      map.set(cellKey, e);
      const isGap =
        e.acquisitionTier === 'RUMOR_FALSE' ||
        e.conflictRumorCount > 0 ||
        conflicts.has(cellKey) ||
        outdated.has(`${e.characterId}:${normKey(e.factKey)}`) ||
        outdated.has(cellKey);

      const existingRow = rowMeta.get(fk);
      if (existingRow) {
        if (isGap) existingRow.hasGap = true;
      } else {
        rowMeta.set(fk, {
          key: fk,
          label: resolveEpistemicFactTitle(e.factPath, e.factKey, summary, tOr),
          factPath: e.factPath,
          hasGap: isGap,
        });
      }

      const prevChar = charCounts.get(e.characterId);
      if (prevChar) prevChar.count += 1;
      else charCounts.set(e.characterId, { id: e.characterId, name: e.characterName, count: 1 });
    }

    const chars = [...charCounts.values()]
      .filter(
        (c) =>
          !q ||
          c.name.toLowerCase().includes(q) ||
          entries.some(
            (e) =>
              e.characterId === c.id &&
              (e.factKey.toLowerCase().includes(q) || e.valuePreview.toLowerCase().includes(q)),
          ),
      )
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const rows = [...rowMeta.values()].filter((row) => {
      if (onlyGaps && !row.hasGap) return false;
      if (tierFilter !== 'all') {
        const hasTier = chars.some(
          (c) => map.get(`${c.id}:${row.key}`)?.acquisitionTier === tierFilter,
        );
        if (!hasTier) return false;
      }
      if (!q) return true;
      if (row.label.toLowerCase().includes(q) || row.factPath.toLowerCase().includes(q))
        return true;
      return chars.some((c) => {
        const cell = map.get(`${c.id}:${row.key}`);
        return (
          cell &&
          (c.name.toLowerCase().includes(q) ||
            cell.valuePreview.toLowerCase().includes(q) ||
            cell.factKey.toLowerCase().includes(q))
        );
      });
    });

    return {
      characters: chars,
      factRows: rows,
      cellMap: map,
      conflictKeys: conflicts,
      outdatedKeys: outdated,
    };
  }, [summary, tierFilter, search, onlyGaps, tOr]);

  const activeEntry = selectedCell
    ? (cellMap.get(`${selectedCell.characterId}:${selectedCell.factKey}`) ?? null)
    : null;

  return (
    <section className="ws-matrix-pane" data-world-epistemic-strip="true">
      {factRows.length === 0 || characters.length === 0 ? (
        <div className="ws-scroll-pane">
          <EmptyState
            decorated={false}
            title={tOr('worldSandbox.epistemic.matrixEmptyTitle', '暂无人物信息差记录')}
            description={tOr(
              'worldSandbox.epistemic.matrixEmptyDesc',
              '写作并提取剧情事实后，这里会对照展示每个角色掌握到哪一层。',
            )}
          />
        </div>
      ) : (
        <div className="ws-matrix-scroll">
          <table className="ws-matrix-table">
            <thead>
              <tr>
                <th>{tOr('worldSandbox.epistemic.matrixCorner', '关键事实 \\ 角色')}</th>
                {characters.map((ch) => (
                  <th key={ch.id}>
                    <Button
                      size="small"
                      appearance="transparent"
                      onClick={() => onJumpSubject(ch.id)}
                    >
                      {ch.name}
                    </Button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {factRows.map((row) => (
                <tr key={row.key}>
                  <td>
                    <div
                      className="ws-card__title ws-fact-title"
                      style={{ fontSize: 'var(--fontSizeBase200)' }}
                      title={row.factPath}
                    >
                      {row.label}
                    </div>
                  </td>
                  {characters.map((ch) => {
                    const cellKey = `${ch.id}:${row.key}`;
                    const entry = cellMap.get(cellKey);
                    const isSelected =
                      selectedCell?.characterId === ch.id && selectedCell.factKey === row.key;
                    const isFalse =
                      entry &&
                      (entry.acquisitionTier === 'RUMOR_FALSE' || conflictKeys.has(cellKey));
                    const isOutdated =
                      entry &&
                      (outdatedKeys.has(`${ch.id}:${normKey(entry.factKey)}`) ||
                        outdatedKeys.has(cellKey));
                    if (!entry) {
                      return (
                        <td key={ch.id}>
                          <span className="ws-card__muted">—</span>
                        </td>
                      );
                    }
                    return (
                      <td
                        key={ch.id}
                        className={isSelected ? 'ws-matrix-cell--selected' : undefined}
                      >
                        <Button
                          size="small"
                          appearance="subtle"
                          className="ws-matrix-cell-btn"
                          data-world-epistemic-entry={entry.factKey}
                          onClick={() => onSelectCell({ factKey: row.key, characterId: ch.id })}
                        >
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 'var(--space-3xs)',
                              flexWrap: 'wrap',
                            }}
                          >
                            <EpistemicTierBadge
                              tier={entry.acquisitionTier}
                              isDefaultTier={entry.isDefaultTier}
                              conflictRumorCount={entry.conflictRumorCount}
                              tOr={tOr}
                            />
                            {isFalse && (
                              <Badge shape="rounded" appearance="tint" color="danger" size="small">
                                {tOr('worldSandbox.epistemic.badgeFalse', '误信')}
                              </Badge>
                            )}
                            {!isFalse && isOutdated && (
                              <Badge shape="rounded" appearance="tint" color="warning" size="small">
                                {tOr('worldSandbox.epistemic.badgeOutdated', '过时')}
                              </Badge>
                            )}
                          </span>
                          <span className="ws-matrix-cell__preview">{entry.valuePreview}</span>
                        </Button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="ws-matrix-inspector" data-world-epistemic-inspector="true">
        {!activeEntry ? (
          <span className="ws-card__muted">
            {tOr(
              'worldSandbox.epistemic.inspectorPlaceholder',
              '点击矩阵中任意格子查看认知来源与依据。',
            )}
          </span>
        ) : (
          <>
            <div className="ws-card__top">
              <div className="ws-card__title" style={{ fontSize: 'var(--fontSizeBase200)' }}>
                {activeEntry.characterName} ×{' '}
                {resolveEpistemicFactTitle(activeEntry.factPath, activeEntry.factKey, summary, tOr)}
              </div>
              <div className="ws-card__actions" style={{ paddingTop: 0 }}>
                <EpistemicTierBadge
                  tier={activeEntry.acquisitionTier}
                  isDefaultTier={activeEntry.isDefaultTier}
                  conflictRumorCount={activeEntry.conflictRumorCount}
                  tOr={tOr}
                />
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="people" />}
                  onClick={() => onFocusGraph(activeEntry.characterId)}
                >
                  {tOr('worldSandbox.epistemic.inspectorFocusGraph', '核对来源')}
                </Button>
              </div>
            </div>
            <div className="ws-card__desc">{activeEntry.valuePreview}</div>
            <div className="ws-card__meta">
              <span>
                {tOr('worldSandbox.epistemic.inspectorSource', '来源：{tier}', {
                  tier: formatEpistemicTierLabel(activeEntry.acquisitionTier, tOr),
                })}
              </span>
              {activeEntry.factKey && (
                <span>
                  {resolveEpistemicFactTitle(
                    activeEntry.factPath,
                    activeEntry.factKey,
                    summary,
                    tOr,
                  )}
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
