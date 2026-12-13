import { Button, FluentIcon, Input, Textarea } from '../../../shared/components/fluent';
import { Collapsible } from '../../../shared/components/Collapsible';
import { parseDrawingPoints } from '../editorModel';
import type { AtlasMessages } from '../messages';
import { pretty } from './atlasEditorTypes';
import type { useAtlasGeometryEditing } from './useAtlasGeometryEditing';

export interface AtlasEditorDrawStripProps {
  geo: ReturnType<typeof useAtlasGeometryEditing>;
  toolLabel: string;
  blocked: boolean;
  editable: boolean;
  canDraw: boolean;
  busy: boolean;
  m: AtlasMessages;
}

export function AtlasEditorDrawStrip({
  geo,
  toolLabel,
  blocked,
  editable,
  canDraw,
  busy,
  m,
}: AtlasEditorDrawStripProps) {
  const {
    tool,
    text,
    setText,
    coordinate,
    setCoordinate,
    brush,
    setBrush,
    vertex,
    setVertex,
    drawing,
    setDrawing,
    drawingInput,
    setDrawingInput,
    geometryStale,
    brushAtCoordinate: onBrushAtCoordinate,
    applyVertex: onApplyVertex,
    addCoordinatePoint: onAddCoordinatePoint,
    applyDrawing: onApplyDrawing,
    clearDrawing: onClearDrawing,
  } = geo;
  return (
    <div className="atlas-draw-strip" role="region" aria-label={toolLabel}>
      <div className="atlas-draw-strip__row">
        <Input
          size="small"
          aria-label={m.label}
          placeholder={m.label}
          value={text}
          disabled={blocked}
          onChange={(_, data) => setText(data.value)}
        />
        <Input
          size="small"
          type="number"
          className="atlas-compact-spin"
          aria-label={m.x}
          value={coordinate.x}
          disabled={blocked}
          onChange={(_, data) => setCoordinate((old) => ({ ...old, x: data.value }))}
        />
        <Input
          size="small"
          type="number"
          className="atlas-compact-spin"
          aria-label={m.y}
          value={coordinate.y}
          disabled={blocked}
          onChange={(_, data) => setCoordinate((old) => ({ ...old, y: data.value }))}
        />
        {tool === 'terrain' ? (
          <>
            <Input
              size="small"
              type="number"
              className="atlas-compact-spin"
              aria-label={m.radius}
              value={brush.radius}
              disabled={blocked}
              onChange={(_, data) => setBrush((old) => ({ ...old, radius: data.value }))}
            />
            <Input
              size="small"
              type="number"
              className="atlas-compact-spin"
              aria-label={m.brush}
              value={brush.amount}
              disabled={blocked}
              onChange={(_, data) => setBrush((old) => ({ ...old, amount: data.value }))}
            />
            <Button
              size="small"
              appearance="primary"
              disabled={!editable || geometryStale}
              onClick={onBrushAtCoordinate}
            >
              {m.brushApply}
            </Button>
          </>
        ) : tool === 'vertex' ? (
          <>
            <Input
              size="small"
              type="number"
              className="atlas-compact-spin"
              aria-label={m.ring}
              value={vertex.ring}
              disabled={blocked}
              onChange={(_, data) => setVertex((old) => ({ ...old, ring: data.value }))}
            />
            <Input
              size="small"
              type="number"
              className="atlas-compact-spin"
              aria-label={m.vertex}
              value={vertex.index}
              disabled={blocked}
              onChange={(_, data) => setVertex((old) => ({ ...old, index: data.value }))}
            />
            <Button
              size="small"
              appearance="primary"
              disabled={!editable || geometryStale}
              onClick={onApplyVertex}
            >
              {m.applyVertex}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="small"
              icon={<FluentIcon name="add" />}
              disabled={!canDraw}
              onClick={onAddCoordinatePoint}
            >
              {m.addPoint}
            </Button>
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="check" />}
              disabled={!canDraw || !drawing.length}
              onClick={onApplyDrawing}
            >
              {m.finish}
            </Button>
            <Button
              size="small"
              icon={<FluentIcon name="close" />}
              disabled={busy}
              onClick={onClearDrawing}
            >
              {m.clear}
            </Button>
          </>
        )}
      </div>
      {tool !== 'terrain' && tool !== 'vertex' && (
        <Collapsible
          className="atlas-collapsible"
          headerClassName="atlas-collapsible__header"
          bodyClassName="atlas-collapsible__body"
          header={m.points}
        >
          <Textarea
            aria-label={m.points}
            value={drawingInput ?? pretty(drawing)}
            disabled={!canDraw}
            onChange={(_, data) => {
              setDrawingInput(data.value);
              try {
                setDrawing(parseDrawingPoints(data.value));
              } catch {
                /* Retain incomplete input until apply. */
              }
            }}
          />
        </Collapsible>
      )}
    </div>
  );
}
