import type { PromiseMilestone } from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  CAT_META,
  formatChapterLabel,
  formatPromiseBeatLabel,
  formatPromiseCustomTag,
  mapBeatToLifelineStage,
  type LifelineStage,
  type ParsedPromiseRow,
} from './promiseLedgerModel';

export interface PromiseLedgerTableProps {
  rows: readonly ParsedPromiseRow[];
  selectedId: string | null;
  allowAdult: boolean;
  resolvedLocale: string;
  onSelect: (id: string | null) => void;
  onJump: (ms: PromiseMilestone) => void;
}

export function PromiseLedgerTable({
  rows,
  selectedId,
  allowAdult,
  resolvedLocale,
  onSelect,
  onJump,
}: PromiseLedgerTableProps) {
  const { tOr } = useI18n(resolvedLocale);
  const catLabel = (k: keyof typeof CAT_META) =>
    tOr(`structure.v3.promise.cat.${k}`, CAT_META[k].label);
  const beatSegs: Array<{ key: LifelineStage; short: string }> = [
    { key: 'plant', short: tOr('structure.v3.promise.beatShortPlant', '埋') },
    { key: 'advance', short: tOr('structure.v3.promise.beatShortAdvance', '推') },
    { key: 'hint', short: tOr('structure.v3.promise.beatShortHint', '收') },
    { key: 'payoff', short: tOr('structure.v3.promise.beatShortPayoff', '兑') },
  ];

  return (
    <div className="pa-ledger-table">
      <div className="pa-ledger-thead">
        <div>{tOr('structure.v3.promise.colTopic', '伏笔主题与分类')}</div>
        <div>{tOr('structure.v3.promise.colLifeline', '三轨生命线（埋 · 推 · 收 · 兑）')}</div>
        <div>{tOr('structure.v3.promise.colChapters', '章节落点')}</div>
        <div className="pa-col-right">{tOr('structure.v3.promise.colStatus', '状态')}</div>
      </div>
      {rows.length === 0 ? (
        <div className="pa-empty-box">
          {tOr('structure.v3.promise.empty', '暂无符合条件的伏笔条目。')}
        </div>
      ) : (
        rows.map((row) => {
          const displayTag = formatPromiseCustomTag(row.customTag, row.category, tOr);
          return (
            <div
              key={row.entry.id}
              className={`pa-ledger-row${selectedId === row.entry.id ? ' pa-ledger-row--selected' : ''}`}
              data-testid={`promise-row-${row.entry.id}`}
            >
              <div className="pa-promise-topic">
                <div className="pa-promise-title-line">
                  <Button
                    size="small"
                    appearance="subtle"
                    className="pa-promise-title-btn"
                    onClick={() => onSelect(selectedId === row.entry.id ? null : row.entry.id)}
                  >
                    {row.entry.title}
                  </Button>
                  <span className={`pa-cat-badge ${CAT_META[row.category].tone}`}>
                    {catLabel(row.category)}
                  </span>
                  {displayTag && <span className="pa-cat-badge">{displayTag}</span>}
                  {row.volumeId && <span className="pa-cat-badge">{row.volumeId}</span>}
                  {allowAdult && row.scope === 'adult_only' && (
                    <Badge
                      appearance="tint"
                      color="danger"
                      size="small"
                      className="pa-badge-sm"
                      data-testid={`promise-scope-badge-${row.entry.id}`}
                    >
                      {tOr('structure.v3.promise.scopeAdultOnly', '仅限成人轨')}
                    </Badge>
                  )}
                  {row.locked.length > 0 && (
                    <span className="pa-lock-tag" title={row.locked.join(', ')}>
                      <FluentIcon name="shield" />
                      <span>{row.locked.length}</span>
                    </span>
                  )}
                </div>
                <div className="pa-promise-summary">{row.entry.summary}</div>
              </div>
              <div className="pa-lifeline-col">
                <div className="pa-lifeline-bar">
                  {beatSegs.map((seg) => {
                    const hits = row.milestones.filter(
                      (m) => mapBeatToLifelineStage(m.beat) === seg.key,
                    );
                    const hasV = hits.some((h) => h.track === 'manuscript_verified');
                    const hasC = hits.some((h) => h.track === 'manuscript_claimed');
                    const cls = !hits.length
                      ? ''
                      : hasV && hasC
                        ? ' pa-ll-seg--mixed'
                        : hasV
                          ? ' pa-ll-seg--verified'
                          : hasC
                            ? ' pa-ll-seg--claimed'
                            : ' pa-ll-seg--planned';
                    return (
                      <span key={seg.key} className={`pa-ll-seg${cls}`}>
                        {seg.short}
                      </span>
                    );
                  })}
                </div>
                <div className="pa-lifeline-caption">
                  {tOr('structure.v3.promise.milestoneSummary', '计划 {p} · 提及 {c} · 实证 {v}', {
                    p: row.milestones.filter((m) => m.track === 'planned').length,
                    c: row.milestones.filter((m) => m.track === 'manuscript_claimed').length,
                    v: row.milestones.filter((m) => m.track === 'manuscript_verified').length,
                  })}
                </div>
              </div>
              <div className="pa-ms-chips">
                {row.milestones.length === 0 ? (
                  <Button
                    size="small"
                    appearance="subtle"
                    className="pa-ms-chip"
                    onClick={() => onSelect(row.entry.id)}
                  >
                    {tOr('structure.v3.promise.addNodePrompt', '+ 添加节点')}
                  </Button>
                ) : (
                  row.milestones.slice(0, 4).map((m) => (
                    <Button
                      key={m.id}
                      size="small"
                      appearance="outline"
                      className={`pa-ms-chip${m.track === 'manuscript_verified' ? ' pa-ms-chip--verified' : m.track === 'manuscript_claimed' ? ' pa-ms-chip--claimed' : ''}`}
                      onClick={() => onJump(m)}
                    >
                      {`${formatChapterLabel(m.chapterIndex ?? 0, tOr)} · ${formatPromiseBeatLabel(m.beat, tOr)}`}
                    </Button>
                  ))
                )}
              </div>
              <div className="pa-status-col">
                <Badge
                  appearance="tint"
                  size="small"
                  className="pa-badge-sm pa-tabular"
                  color={
                    row.statusInfo.kind === 'resolved'
                      ? 'success'
                      : row.statusInfo.kind === 'overdue'
                        ? 'warning'
                        : row.statusInfo.kind === 'active'
                          ? 'informative'
                          : 'subtle'
                  }
                >
                  {row.statusInfo.kind === 'resolved'
                    ? tOr('structure.v3.promise.badgeResolved', '已兑现')
                    : row.statusInfo.kind === 'overdue'
                      ? tOr('structure.v3.promise.badgeOverdue', '逾期 {n} 章', {
                          n: row.statusInfo.overdueBy,
                        })
                      : row.statusInfo.kind === 'unscheduled'
                        ? tOr('structure.v3.promise.badgeUnscheduled', '待安排')
                        : tOr('structure.v3.promise.badgeActive', '推进中')}
                </Badge>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

export interface PromiseGanttBoardProps {
  rows: readonly ParsedPromiseRow[];
  allRows: readonly ParsedPromiseRow[];
  currentChapter: number;
  resolvedLocale: string;
  onJump: (ms: PromiseMilestone) => void;
}

export function PromiseGanttBoard({
  rows,
  allRows,
  currentChapter,
  resolvedLocale,
  onJump,
}: PromiseGanttBoardProps) {
  const { tOr } = useI18n(resolvedLocale);
  const allCh = [
    currentChapter,
    ...allRows.flatMap((r) => r.milestones.map((m) => m.chapterIndex ?? 0)),
  ];
  const minCh = Math.min(0, ...allCh);
  const maxCh = Math.max(minCh + 5, ...allCh);
  const toPct = (ch: number) =>
    Math.max(4, Math.min(96, 4 + ((ch - minCh) / Math.max(1, maxCh - minCh)) * 92));
  const curPct = toPct(currentChapter);
  const catLabel = (k: keyof typeof CAT_META) =>
    tOr(`structure.v3.promise.cat.${k}`, CAT_META[k].label);

  const chapterTicks: number[] = [];
  const span = maxCh - minCh + 1;
  const step = span <= 10 ? 1 : Math.ceil(span / 8);
  for (let ch = minCh; ch <= maxCh; ch += step) chapterTicks.push(ch);
  if (chapterTicks[chapterTicks.length - 1] !== maxCh) chapterTicks.push(maxCh);
  if (
    currentChapter >= minCh &&
    currentChapter <= maxCh &&
    !chapterTicks.includes(currentChapter)
  ) {
    chapterTicks.push(currentChapter);
    chapterTicks.sort((a, b) => a - b);
  }

  return (
    <div className="pa-gantt-board" data-testid="promise-gantt-board">
      <div className="pa-gantt-row pa-gantt-row--header">
        <div className="pa-gantt-label">
          {tOr('structure.v3.promise.ganttTitle', '伏笔跨章甘特图')}
        </div>
        <div className="pa-gantt-track">
          {chapterTicks.map((ch) => {
            const isNow = ch === currentChapter;
            return (
              <span
                key={ch}
                className={`pa-gantt-tick${isNow ? ' pa-gantt-tick--now' : ''}`}
                style={{ left: `${toPct(ch)}%` }}
              >
                {isNow
                  ? tOr('structure.v3.promise.writeHead', '写至第 {n} 章', { n: ch + 1 })
                  : formatChapterLabel(ch, tOr)}
              </span>
            );
          })}
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="pa-empty-box">
          {tOr('structure.v3.promise.empty', '暂无符合条件的伏笔条目。')}
        </div>
      ) : (
        rows.map((row) => {
          const ordered = [...row.milestones].sort(
            (a, b) => (a.chapterIndex ?? 0) - (b.chapterIndex ?? 0),
          );
          return (
            <div
              key={row.entry.id}
              className="pa-gantt-row"
              data-testid={`promise-gantt-row-${row.entry.id}`}
            >
              <div className="pa-gantt-label">
                <span className="pa-gantt-title">{row.entry.title}</span>
                <span className="pa-section-meta">{catLabel(row.category)}</span>
              </div>
              <div className="pa-gantt-track">
                <div className="pa-gantt-now-line" style={{ left: `${curPct}%` }} />
                {ordered.slice(1).map((curr, idx) => {
                  const prev = ordered[idx];
                  const fromCh = prev.chapterIndex ?? 0;
                  const toCh = curr.chapterIndex ?? 0;
                  const leftPct = toPct(fromCh);
                  const rightPct = toPct(toCh);
                  if (rightPct <= leftPct) return null;
                  const isPlannedSeg = curr.track === 'planned' || toCh > currentChapter;
                  const isVerifiedSeg =
                    !isPlannedSeg &&
                    prev.track === 'manuscript_verified' &&
                    curr.track === 'manuscript_verified';
                  const segCls = isPlannedSeg
                    ? ' pa-gantt-line--planned'
                    : isVerifiedSeg
                      ? ' pa-gantt-line--verified'
                      : ' pa-gantt-line--claimed';
                  return (
                    <div
                      key={`${prev.id}-${curr.id}`}
                      className={`pa-gantt-line${segCls}`}
                      style={{
                        left: `${leftPct}%`,
                        width: `${Math.max(1, rightPct - leftPct)}%`,
                      }}
                    />
                  );
                })}
                {ordered.length > 0 &&
                  row.statusInfo.kind === 'overdue' &&
                  curPct > toPct(ordered[ordered.length - 1].chapterIndex ?? 0) && (
                    <div
                      className="pa-gantt-overdue-tail"
                      style={{
                        left: `${toPct(ordered[ordered.length - 1].chapterIndex ?? 0)}%`,
                        width: `${curPct - toPct(ordered[ordered.length - 1].chapterIndex ?? 0)}%`,
                      }}
                    />
                  )}
                {ordered.map((m) => {
                  const chLabel = formatChapterLabel(m.chapterIndex ?? 0, tOr);
                  const beatLabel = formatPromiseBeatLabel(m.beat, tOr);
                  const nodeLabel = `${row.entry.title} ${chLabel} ${beatLabel}`;
                  return (
                    <Button
                      key={m.id}
                      size="small"
                      appearance="subtle"
                      aria-label={nodeLabel}
                      title={nodeLabel}
                      className={`pa-gantt-node pa-gantt-node--${
                        m.track === 'manuscript_verified'
                          ? 'verified'
                          : m.track === 'manuscript_claimed'
                            ? 'claimed'
                            : 'planned'
                      }`}
                      style={{ left: `${toPct(m.chapterIndex ?? 0)}%` }}
                      onClick={() => onJump(m)}
                    />
                  );
                })}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
