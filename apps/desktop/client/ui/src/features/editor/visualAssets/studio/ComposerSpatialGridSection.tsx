import { Badge, Button } from '../../../../shared/components/fluent';
import type { SpatialCharPoint } from './ComposerStudioWorkspace';
import { FieldError } from '../../../../shared/components/feedback';

export function computeMinCharDistance(chars: readonly SpatialCharPoint[]): number {
  let min = Infinity;
  for (let i = 0; i < chars.length; i++) {
    for (let j = i + 1; j < chars.length; j++) {
      const d = Math.hypot(chars[i].x - chars[j].x, chars[i].y - chars[j].y);
      if (d < min) min = d;
    }
  }
  return min;
}

export interface ComposerSpatialGridSectionProps {
  charPoints: readonly SpatialCharPoint[];
  activeCharId: string;
  slotPrefix: string;
  hasBleedRisk: boolean;
  onSelectChar: (charId: string) => void;
  onAddChar: () => void;
  onAutoSeparate: () => void;
  onCellClick: (col: number, row: number) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function ComposerSpatialGridSection({
  charPoints,
  activeCharId,
  hasBleedRisk,
  onSelectChar,
  onAddChar,
  onAutoSeparate,
  onCellClick,
  t,
}: ComposerSpatialGridSectionProps) {
  return (
    <div className="vs-surface-subtle" data-testid="vs-spatial-grid-panel">
      <div className="vs-row-between">
        <strong className="vs-capsule-label">
          {t('imageStudio.workbench.compose.coordsTitle')}
        </strong>
        <div className="vs-row">
          {charPoints.map((ch) => (
            <Button
              key={ch.id}
              size="small"
              appearance={activeCharId === ch.id ? 'primary' : 'subtle'}
              onClick={() => onSelectChar(ch.id)}
            >
              {`${ch.label} (${ch.x}, ${ch.y})`}
            </Button>
          ))}
          <Button
            size="small"
            appearance="subtle"
            disabled={charPoints.length >= 6}
            onClick={onAddChar}
          >
            {t('imageStudio.workbench.compose.addCharacterSlot')}
          </Button>
        </div>
      </div>

      {hasBleedRisk && (
        <FieldError className="vs-seam-warning" role="alert" data-testid="vs-bleed-warning">
          <div className="vs-row-between">
            <span>{t('imageStudio.workbench.compose.coordsBleedWarning')}</span>
            <Button size="small" appearance="secondary" onClick={onAutoSeparate}>
              {t('imageStudio.workbench.compose.coordsAutoSeparate')}
            </Button>
          </div>
        </FieldError>
      )}

      <div className="vs-spatial-grid">
        {Array.from({ length: 25 }, (_, cellIdx) => {
          const row = Math.floor(cellIdx / 5);
          const col = cellIdx % 5;
          const cx = Number(((col + 0.5) / 5).toFixed(2));
          const cy = Number(((row + 0.5) / 5).toFixed(2));
          const occupants = charPoints.filter(
            (c) => Math.abs(c.x - cx) < 0.11 && Math.abs(c.y - cy) < 0.11,
          );
          const cellLabel = `${String.fromCharCode(65 + col)}${row + 1}`;
          return (
            <Button
              appearance="transparent"
              size="small"
              key={cellLabel}
              type="button"
              className={[
                'vs-spatial-cell',
                occupants.length > 0 && 'vs-spatial-cell--occupied',
                occupants.length > 1 && 'vs-spatial-cell--bleed',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => onCellClick(col, row)}
            >
              <span>{cellLabel}</span>
              {occupants.length > 0 && (
                <Badge size="small" appearance="filled" color="brand">
                  {occupants.map((o) => o.label).join('/')}
                </Badge>
              )}
            </Button>
          );
        })}
      </div>
    </div>
  );
}
