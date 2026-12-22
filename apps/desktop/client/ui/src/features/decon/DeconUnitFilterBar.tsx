import { memo } from 'react';
import { FluentIcon, Input, Select } from '../../shared/components/fluent';
import type { DeconTranslateFn } from './DeconCanonBrowserView';

export type DeconUnitStatusFilter = 'all' | 'skipped' | 'done';

export interface DeconArcOption {
  readonly id: string;
  readonly index: number;
  readonly chapterStart: number;
  readonly chapterEnd: number;
  readonly label?: string;
}

export function parseDeconArcOptions(
  p3bRows: readonly { unit: string; payload: unknown }[] | undefined,
): DeconArcOption[] {
  if (!p3bRows || p3bRows.length === 0) return [];
  const arcsRow = p3bRows.find((r) => r.unit === 'arcs');
  if (!arcsRow || arcsRow.payload === null || typeof arcsRow.payload !== 'object') return [];
  const payload = arcsRow.payload as Record<string, unknown>;
  const rawArcs = Array.isArray(payload.arcs) ? payload.arcs : [];
  const result: DeconArcOption[] = [];
  for (let i = 0; i < rawArcs.length; i += 1) {
    const raw = rawArcs[i];
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const start =
      typeof rec.fromChapter === 'number'
        ? rec.fromChapter
        : typeof rec.startChapter === 'number'
          ? rec.startChapter
          : typeof rec.chapterStart === 'number'
            ? rec.chapterStart
            : typeof rec.from === 'number'
              ? rec.from
              : typeof rec.start === 'number'
                ? rec.start
                : null;
    const end =
      typeof rec.toChapter === 'number'
        ? rec.toChapter
        : typeof rec.endChapter === 'number'
          ? rec.endChapter
          : typeof rec.chapterEnd === 'number'
            ? rec.chapterEnd
            : typeof rec.to === 'number'
              ? rec.to
              : typeof rec.end === 'number'
                ? rec.end
                : null;
    if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end)) {
      continue;
    }
    const label =
      typeof rec.title === 'string' && rec.title.trim().length > 0
        ? rec.title.trim()
        : typeof rec.label === 'string' && rec.label.trim().length > 0
          ? rec.label.trim()
          : undefined;
    result.push({
      id: `arc:${i}`,
      index: i + 1,
      chapterStart: Math.min(start, end),
      chapterEnd: Math.max(start, end),
      label,
    });
  }
  return result;
}

export function extractUnitChapterRange(unit: string): { start: number; end: number } | null {
  if (/^[0-9]+$/.test(unit)) {
    const n = Number(unit);
    return { start: n, end: n };
  }
  const rangeMatch = /^ch:([0-9]+)-([0-9]+)$/.exec(unit);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    return { start: Math.min(a, b), end: Math.max(a, b) };
  }
  if (/^ch:[0-9]+$/.test(unit)) {
    const n = Number(unit.slice(3));
    return { start: n, end: n };
  }
  return null;
}

export function extractUnitChapterIndex(unit: string): number | null {
  return extractUnitChapterRange(unit)?.start ?? null;
}

export interface DeconUnitFilterBarProps {
  filterText: string;
  onFilterTextChange: (value: string) => void;
  statusFilter: DeconUnitStatusFilter;
  onStatusFilterChange: (value: DeconUnitStatusFilter) => void;
  arcFilter: string;
  onArcFilterChange: (value: string) => void;
  arcs: readonly DeconArcOption[];
  showStatusFilter?: boolean;
  t: DeconTranslateFn;
}

export const DeconUnitFilterBar = memo(function DeconUnitFilterBar({
  filterText,
  onFilterTextChange,
  statusFilter,
  onStatusFilterChange,
  arcFilter,
  onArcFilterChange,
  arcs,
  showStatusFilter = true,
  t,
}: DeconUnitFilterBarProps) {
  return (
    <div className="decon-unit-filter-bar" data-decon-unit-filter-bar="true">
      <Input
        size="small"
        className="decon-unit-filter"
        contentBefore={<FluentIcon name="search" />}
        placeholder={t('decon.output.filterUnits')}
        value={filterText}
        onChange={(_e, data) => onFilterTextChange(data.value)}
      />
      {(showStatusFilter || arcs.length > 0) && (
        <div className="decon-unit-filter-selects">
          {showStatusFilter && (
            <Select
              size="small"
              aria-label={t('decon.filter.statusAria')}
              value={statusFilter}
              data-decon-filter="status"
              onChange={(_e, data) => onStatusFilterChange(data.value as DeconUnitStatusFilter)}
            >
              <option value="all">{t('decon.filter.statusAll')}</option>
              <option value="skipped">{t('decon.filter.statusSkipped')}</option>
              <option value="done">{t('decon.filter.statusDone')}</option>
            </Select>
          )}
          {arcs.length > 0 && (
            <Select
              size="small"
              aria-label={t('decon.filter.arcAria')}
              value={arcFilter}
              data-decon-filter="arc"
              onChange={(_e, data) => onArcFilterChange(data.value)}
            >
              <option value="all">{t('decon.filter.arcAll')}</option>
              {arcs.map((arc) => (
                <option key={arc.id} value={arc.id}>
                  {arc.label
                    ? t('decon.filter.arcNamed', { index: arc.index, title: arc.label })
                    : t('decon.filter.arcRange', {
                        index: arc.index,
                        start: arc.chapterStart + 1,
                        end: arc.chapterEnd + 1,
                      })}
                </option>
              ))}
            </Select>
          )}
        </div>
      )}
    </div>
  );
});
