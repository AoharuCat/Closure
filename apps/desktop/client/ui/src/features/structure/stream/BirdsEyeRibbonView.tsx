import { memo } from 'react';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { lineHueIndex } from '../linePalette';
import type { StreamModel } from './streamModel';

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
  const gridTemplateColumns = `168px repeat(${Math.max(1, volumes.length)}, minmax(120px, 1fr))`;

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
          {/* Volume header row */}
          <div className="ribbon-grid-row" style={{ gridTemplateColumns }}>
            <div className="ribbon-label-cell">
              {tOr('structure.v3.ribbonLineHeader', '剧情线 × 分卷')}
            </div>
            {volumes.map((vol) => (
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
                <div className="stream-col-hdr__title">{vol.title}</div>
                <div className="stream-col-hdr__meta">
                  {tOr('structure.v3.unitRange', '第 {from}–{to} 章', {
                    from: vol.chapterFrom + 1,
                    to: vol.chapterTo + 1,
                  })}
                </div>
              </div>
            ))}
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
                  const cell = model.ribbonCells.find(
                    (c) => c.volumeId === vol.id && c.lineId === line.id,
                  );
                  const count = cell?.sceneCount ?? 0;
                  const bars = (cell?.chapterBars ?? []).slice(0, 14);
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
                      <div className="ribbon-bars" aria-hidden="true">
                        {bars.map((val, i) => (
                          <span
                            key={i}
                            className="ribbon-bar-seg"
                            style={{
                              height: `${Math.max(val > 0 ? 22 : 6, Math.round((val / maxBar) * 100))}%`,
                              opacity: val > 0 ? 0.85 : 0.16,
                            }}
                          />
                        ))}
                      </div>
                      <Badge size="small" appearance="ghost" className="stream-badge-xs">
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
