import type { PromiseMilestone, PromiseMilestoneBeat } from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { useI18n } from '../../../shared/i18n/useI18n';
import { CAT_META, type ParsedPromiseRow } from './promiseLedgerModel';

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
  const beatSegs: Array<{ key: PromiseMilestoneBeat; short: string }> = [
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
        rows.map((row) => (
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
                {row.customTag && <span className="pa-cat-badge">{row.customTag}</span>}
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
                  const hits = row.milestones.filter((m) =>
                    seg.key === 'hint'
                      ? m.beat === 'hint' || m.beat === 'twist'
                      : m.beat === seg.key,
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
                    {`Ch${(m.chapterIndex ?? 0) + 1} ${m.beat}`}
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
        ))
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

  return (
    <div className="pa-gantt-board" data-testid="promise-gantt-board">
      <div className="pa-gantt-row pa-gantt-row--header">
        <div className="pa-gantt-label">
          {tOr('structure.v3.promise.ganttTitle', '伏笔跨章甘特图')}
        </div>
        <div className="pa-gantt-track">
          <span className="pa-gantt-tick" style={{ left: `${toPct(minCh)}%` }}>
            {`Ch${minCh + 1}`}
          </span>
          <span className="pa-gantt-tick" style={{ left: `${curPct}%` }}>
            {tOr('structure.v3.promise.writeHead', '写至 Ch{n}', { n: currentChapter + 1 })}
          </span>
          <span className="pa-gantt-tick" style={{ left: `${toPct(maxCh)}%` }}>
            {`Ch${maxCh + 1}`}
          </span>
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="pa-empty-box">
          {tOr('structure.v3.promise.empty', '暂无符合条件的伏笔条目。')}
        </div>
      ) : (
        rows.map((row) => {
          const first = row.milestones[0];
          const last = row.milestones[row.milestones.length - 1];
          const allVer =
            row.milestones.length > 0 &&
            row.milestones.every((m) => m.track === 'manuscript_verified');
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
                {first && last && first !== last && (
                  <div
                    className={`pa-gantt-line${allVer ? ' pa-gantt-line--verified' : ''}`}
                    style={{
                      left: `${toPct(first.chapterIndex ?? 0)}%`,
                      width: `${Math.max(1, toPct(last.chapterIndex ?? 0) - toPct(first.chapterIndex ?? 0))}%`,
                    }}
                  />
                )}
                {last &&
                  row.statusInfo.kind === 'overdue' &&
                  curPct > toPct(last.chapterIndex ?? 0) && (
                    <div
                      className="pa-gantt-overdue-tail"
                      style={{
                        left: `${toPct(last.chapterIndex ?? 0)}%`,
                        width: `${curPct - toPct(last.chapterIndex ?? 0)}%`,
                      }}
                    />
                  )}
                {row.milestones.map((m) => (
                  <Button
                    key={m.id}
                    size="small"
                    appearance="subtle"
                    aria-label={`${row.entry.title} Ch${(m.chapterIndex ?? 0) + 1} ${m.beat}`}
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
                ))}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
