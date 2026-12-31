import { memo, type CSSProperties } from 'react';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { lineHueIndex } from '../linePalette';
import type { StreamModel } from './streamModel';

const MAX_RIBBON_CHAPTERS = 14;

export type BirdsEyeRibbonViewProps = {
  model: StreamModel;
  onJumpToChapter: (chapterIndex: number, volumeId?: string) => void;
  onSwitchToTracks: () => void;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

export const BirdsEyeRibbonView = memo(function BirdsEyeRibbonView({
  model,
  onJumpToChapter,
  onSwitchToTracks,
  tOr,
}: BirdsEyeRibbonViewProps) {
  const volumes = model.volumes;
  const gridTemplateColumns = `168px repeat(${Math.max(1, volumes.length)}, minmax(140px, 1fr))`;

  return (
    <div className="stream-viewport" data-testid="stream-ribbon-view">
      <div className="ribbon-view">
        <div className="ribbon-intro">
          <div>
            <strong>{tOr('structure.v3.ribbonTitle', '全书鸟瞰色带')}</strong>
            <span className="stream-gutter-hdr__meta" style={{ marginLeft: 8 }}>
              {tOr('structure.v3.ribbonSub', '点任意分卷或色块即刻下钻至对应多轨章节')}
            </span>
          </div>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="back" width={12} height={12} />}
            onClick={onSwitchToTracks}
          >
            {tOr('structure.v3.modeTracks', '多轨乐谱')}
          </Button>
        </div>

        <div className="ribbon-board">
          {/* Volume header row with aligned chapter number ticks */}
          <div className="ribbon-grid-row" style={{ gridTemplateColumns }}>
            <div className="ribbon-label-cell">
              {tOr('structure.v3.ribbonLineHeader', '剧情线 × 分卷')}
            </div>
            {volumes.map((vol) => {
              const volRows = vol.units.flatMap((u) => u.rows).slice(0, MAX_RIBBON_CHAPTERS);
              const colCount = Math.max(1, volRows.length);
              return (
                <div
                  key={vol.id}
                  role="button"
                  tabIndex={0}
                  className="ribbon-vol-hdr"
                  data-ribbon-volume={vol.id}
                  onClick={() => onJumpToChapter(vol.chapterFrom, vol.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onJumpToChapter(vol.chapterFrom, vol.id);
                    }
                  }}
                >
                  <div className="ribbon-vol-hdr__top">
                    <span className="stream-col-hdr__title">{vol.title}</span>
                    <span className="stream-col-hdr__meta">
                      {tOr('structure.v3.unitRange', '第 {from}–{to} 章', {
                        from: vol.chapterFrom + 1,
                        to: vol.chapterTo + 1,
                      })}
                    </span>
                  </div>
                  <div className="ribbon-ticks-row" aria-hidden="true">
                    <div
                      className="ribbon-ticks"
                      style={{ '--ribbon-cols': String(colCount) } as CSSProperties}
                    >
                      {volRows.map((row) => (
                        <span key={row.chapterIndex} className="ribbon-tick">
                          {row.chapterIndex + 1}
                        </span>
                      ))}
                    </div>
                    <span className="ribbon-ticks-spacer" />
                  </div>
                </div>
              );
            })}
          </div>

          {/* One row per plotline */}
          {model.allLines.map((line) => {
            const hueClass = `lane-hue--c${lineHueIndex(line.id)}`;
            return (
              <div key={line.id} className="ribbon-grid-row" style={{ gridTemplateColumns }}>
                <div className={`ribbon-label-cell ${hueClass}`}>
                  <span className="stream-line-swatch" aria-hidden="true" />
                  <span className="stream-col-hdr__title">{line.name}</span>
                </div>
                {volumes.map((vol) => {
                  const volRows = vol.units.flatMap((u) => u.rows).slice(0, MAX_RIBBON_CHAPTERS);
                  const cell = model.ribbonCells.find(
                    (c) => c.volumeId === vol.id && c.lineId === line.id,
                  );
                  const count = cell?.sceneCount ?? 0;
                  const bars = (cell?.chapterBars ?? []).slice(0, MAX_RIBBON_CHAPTERS);
                  const colCount = Math.max(1, bars.length);
                  const maxBar = Math.max(1, ...bars);
                  return (
                    <div
                      key={`${line.id}:${vol.id}`}
                      role="button"
                      tabIndex={0}
                      className={`ribbon-cell ${hueClass}`}
                      data-ribbon-cell={`${line.id}:${vol.id}`}
                      onClick={() => onJumpToChapter(vol.chapterFrom, vol.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onJumpToChapter(vol.chapterFrom, vol.id);
                        }
                      }}
                    >
                      <div
                        className="ribbon-bars"
                        style={{ '--ribbon-cols': String(colCount) } as CSSProperties}
                        aria-hidden="true"
                      >
                        {bars.map((val, i) => {
                          const chNum = (volRows[i]?.chapterIndex ?? vol.chapterFrom + i) + 1;
                          const ratio = val / maxBar;
                          const slotTitle = `${tOr('structure.v3.chapterNum', '第 {n} 章', {
                            n: chNum,
                          })} · ${val}`;
                          return (
                            <span
                              key={chNum}
                              className={`ribbon-bar-slot${val === 0 ? ' ribbon-bar-slot--empty' : ''}`}
                              title={slotTitle}
                            >
                              <span
                                className={`ribbon-bar-seg${val === 0 ? ' ribbon-bar-seg--empty' : ''}`}
                                style={
                                  val > 0
                                    ? {
                                        height: `${Math.max(30, Math.round(ratio * 100))}%`,
                                        opacity: 0.58 + ratio * 0.37,
                                      }
                                    : undefined
                                }
                              />
                            </span>
                          );
                        })}
                      </div>
                      <Badge
                        size="small"
                        appearance={count > 0 ? 'tint' : 'outline'}
                        color={count > 0 ? 'brand' : 'subtle'}
                        className="stream-badge-xs ribbon-count-badge"
                      >
                        {count}
                      </Badge>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});
