import { Fragment, type Dispatch, type SetStateAction } from 'react';
import {
  Button,
  Checkbox,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  ToggleButton,
  Tooltip,
  makeStyles,
} from '../../../shared/components/fluent';
import type { Camera2, MapDocument } from '@closure/shared-contracts/atlas';
import type { AtlasCameraStore } from '../atlasCameraStore';
import { AtlasCameraStageControls } from '../AtlasCameraControls';
import type { EditorTool } from '../editorModel';
import type { AtlasOverlayVisibility } from '../paintAtlas';
import type { TopologyLayoutAlgorithm } from '../topologyLayout';
import type { AtlasMessages } from '../messages';
import { TOOL_ICONS, type AtlasFloor, type AtlasTranslateFn } from './atlasEditorTypes';

const useToolstripStyles = makeStyles({
  overlayPopover: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: '210px',
    padding: 'var(--space-xs) var(--space-sm)',
  },
});

export interface AtlasEditorToolstripProps {
  directoryOpen: boolean;
  onToggleDirectory: () => void;
  visibleTools: readonly EditorTool[];
  tool: EditorTool;
  onSelectTool: (entry: EditorTool) => void;
  toolDisplayLabel: (entry: EditorTool) => string;
  canDraw: boolean;
  demoReadOnly: boolean;
  viewMode: 'region' | 'topology' | 'floor';
  mapsCount: number;
  map: MapDocument | undefined;
  mapFloors: readonly AtlasFloor[];
  floorId: string;
  layoutMenuOpen: boolean;
  setLayoutMenuOpen: Dispatch<SetStateAction<boolean>>;
  onApplyAutoLayout: (algorithm: TopologyLayoutAlgorithm) => void;
  onSwitchMapViewKind: (nextKind: MapDocument['viewKind']) => void;
  onSwitchFloor: (floorId: string) => void;
  cornerAlignActive: boolean;
  hasAuthorImage: boolean;
  onToggleCornerAlign: () => void;
  showGestureActions: boolean;
  blocked: boolean;
  playbackLocked: boolean;
  busy: boolean;
  geometryStale: boolean;
  onApplyPreviews: () => void;
  onClearPreviews: () => void;
  undercurrentOpen: boolean;
  onToggleUndercurrent: () => void;
  overlayMenuOpen: boolean;
  setOverlayMenuOpen: Dispatch<SetStateAction<boolean>>;
  overlays: Required<AtlasOverlayVisibility>;
  setOverlays: Dispatch<SetStateAction<Required<AtlasOverlayVisibility>>>;
  cameraStore: AtlasCameraStore;
  onSetCamera: Dispatch<SetStateAction<Camera2>>;
  onFitAll: () => void;
  onLocateSelection: () => void;
  hasSelection: boolean;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  scaleChipText: string;
  m: AtlasMessages;
  t: AtlasTranslateFn;
}

export function AtlasEditorToolstrip({
  directoryOpen,
  onToggleDirectory,
  visibleTools,
  tool,
  onSelectTool,
  toolDisplayLabel,
  canDraw,
  demoReadOnly,
  viewMode,
  mapsCount,
  map,
  mapFloors,
  floorId,
  layoutMenuOpen,
  setLayoutMenuOpen,
  onApplyAutoLayout,
  onSwitchMapViewKind,
  onSwitchFloor,
  cornerAlignActive,
  hasAuthorImage,
  onToggleCornerAlign,
  showGestureActions,
  blocked,
  playbackLocked,
  busy,
  geometryStale,
  onApplyPreviews,
  onClearPreviews,
  undercurrentOpen,
  onToggleUndercurrent,
  overlayMenuOpen,
  setOverlayMenuOpen,
  overlays,
  setOverlays,
  cameraStore,
  onSetCamera,
  onFitAll,
  onLocateSelection,
  hasSelection,
  inspectorOpen,
  onToggleInspector,
  scaleChipText,
  m,
  t,
}: AtlasEditorToolstripProps) {
  const styles = useToolstripStyles();
  return (
    <div className="atlas-toolstrip" role="toolbar" aria-label={m.map}>
      <div className="atlas-toolstrip__tools">
        <Tooltip label={t('atlas.sandbox.toggleDirectory')}>
          <ToggleButton
            size="small"
            appearance={directoryOpen ? 'secondary' : 'subtle'}
            checked={directoryOpen}
            icon={<FluentIcon name="panelLeft" />}
            aria-label={t('atlas.sandbox.toggleDirectory')}
            title={t('atlas.sandbox.toggleDirectory')}
            onClick={onToggleDirectory}
          />
        </Tooltip>
        <span className="atlas-toolstrip__divider" aria-hidden="true" />
        {visibleTools.map((entry) => (
          <Fragment key={entry}>
            <ToggleButton
              size="small"
              checked={tool === entry}
              icon={<FluentIcon name={TOOL_ICONS[entry]} />}
              appearance={tool === entry ? 'primary' : 'subtle'}
              disabled={entry !== 'select' && entry !== 'pan' && !canDraw}
              onClick={() => onSelectTool(entry)}
            >
              {toolDisplayLabel(entry)}
            </ToggleButton>
            {!demoReadOnly && (entry === 'pan' || entry === 'terrain') && (
              <span className="atlas-toolstrip__divider" aria-hidden="true" />
            )}
          </Fragment>
        ))}

        {/* Mode B Auto-layout menu */}
        {!demoReadOnly && (viewMode === 'topology' || viewMode === 'floor') && mapsCount > 0 && (
          <div className="atlas-files-menu-wrap">
            <Menu
              open={layoutMenuOpen}
              onOpenChange={(_, data) => setLayoutMenuOpen(data.open)}
              positioning={{ position: 'below', align: 'start' }}
            >
              <MenuTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="sparkle" />}
                  aria-expanded={layoutMenuOpen}
                  disabled={blocked || playbackLocked}
                >
                  {t('atlas.viewMode.autoLayout')}
                </Button>
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem onClick={() => onApplyAutoLayout('force')}>
                    {t('atlas.viewMode.autoLayoutForce')}
                  </MenuItem>
                  <MenuItem onClick={() => onApplyAutoLayout('grid')}>
                    {t('atlas.viewMode.autoLayoutGrid')}
                  </MenuItem>
                  <MenuItem onClick={() => onApplyAutoLayout('hierarchy')}>
                    {t('atlas.viewMode.autoLayoutHierarchy')}
                  </MenuItem>
                </MenuList>
              </MenuPopover>
            </Menu>
          </div>
        )}

        {/* Map Form Switcher (region / topology / floor) */}
        {!demoReadOnly && map && (
          <Select
            size="small"
            className="atlas-view-mode-select"
            aria-label={t('atlas.viewMode.label')}
            value={map.viewKind}
            disabled={blocked || playbackLocked}
            onChange={(_, data) => {
              const next = data.value as MapDocument['viewKind'];
              if (next === 'region' || next === 'topology' || next === 'floor') {
                onSwitchMapViewKind(next);
              }
            }}
          >
            <option value="region">{t('atlas.viewMode.regionShort')}</option>
            <option value="topology">{t('atlas.viewMode.topologyShort')}</option>
            <option value="floor">{t('atlas.viewMode.floorShort')}</option>
          </Select>
        )}

        {/* Quick Floor Switcher Pills when floors exist */}
        {mapFloors.length > 0 && (
          <div
            className="atlas-floor-pills"
            role="group"
            aria-label={t('atlas.viewMode.floorSwitcher')}
          >
            <ToggleButton
              size="small"
              checked={!floorId}
              appearance={!floorId ? 'primary' : 'subtle'}
              onClick={() => onSwitchFloor('')}
            >
              {m.mapScope}
            </ToggleButton>
            {mapFloors.map((fl) => (
              <ToggleButton
                key={fl.floorId}
                size="small"
                checked={floorId === fl.floorId}
                appearance={floorId === fl.floorId ? 'primary' : 'subtle'}
                onClick={() => onSwitchFloor(fl.floorId)}
              >
                {fl.title}
              </ToggleButton>
            ))}
          </div>
        )}

        {/* Base image visual 4-corner align button */}
        {!demoReadOnly && map?.baseImageRef && (
          <ToggleButton
            size="small"
            checked={cornerAlignActive}
            appearance={cornerAlignActive ? 'primary' : 'subtle'}
            icon={<FluentIcon name="image" />}
            disabled={blocked || !hasAuthorImage}
            onClick={onToggleCornerAlign}
          >
            {t('atlas.evolution.baseImageDragAlign')}
          </ToggleButton>
        )}
      </div>

      {showGestureActions && (
        <div className="atlas-gesture-actions">
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="check" />}
            disabled={blocked || geometryStale}
            onClick={onApplyPreviews}
          >
            {m.apply}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            disabled={busy}
            onClick={onClearPreviews}
          >
            {m.clear}
          </Button>
        </div>
      )}

      <div className="atlas-toolstrip__stage">
        {/* Wave 9A Batch 9A.3: Read-only WorldSim V2 Undercurrent Overlay Toggle (default OFF) */}
        <ToggleButton
          size="small"
          appearance="subtle"
          className="atlas-undercurrent-toggle"
          checked={undercurrentOpen}
          icon={<FluentIcon name="history" />}
          data-atlas-undercurrent-toggle="editor"
          title={t('atlas.undercurrent.toggleTooltip')}
          onClick={onToggleUndercurrent}
        >
          {t('atlas.undercurrent.toggleBtn')}
        </ToggleButton>

        {/* View Overlays Popover */}
        <div className="atlas-files-menu-wrap">
          <Popover
            open={overlayMenuOpen}
            onOpenChange={(_, data) => setOverlayMenuOpen(data.open)}
            positioning={{ position: 'below', align: 'end' }}
          >
            <PopoverTrigger disableButtonEnhancement>
              <Button
                size="small"
                appearance={overlayMenuOpen ? 'secondary' : 'subtle'}
                icon={<FluentIcon name="eye" />}
                aria-expanded={overlayMenuOpen}
              >
                {t('atlas.overlays.menuTitle')}
              </Button>
            </PopoverTrigger>
            <PopoverSurface
              className={styles.overlayPopover}
              role="group"
              aria-label={t('atlas.overlays.menuTitle')}
            >
              {(
                [
                  ['pawns', 'atlas.overlays.pawns'],
                  ['rivalThreat', 'atlas.overlays.rivalThreat'],
                  ['battleDamage', 'atlas.overlays.battleDamage'],
                  ['factionTerritory', 'atlas.overlays.factionTerritory'],
                  ['unitFootprint', 'atlas.overlays.unitFootprint'],
                  ['systemMetrics', 'atlas.overlays.systemMetrics'],
                  ['fogLayer', 'atlas.overlays.fogLayer'],
                ] as const
              ).map(([key, labelKey]) => (
                <Checkbox
                  key={key}
                  label={t(labelKey)}
                  checked={overlays[key]}
                  onChange={(_, data) =>
                    setOverlays((old) => ({ ...old, [key]: data.checked === true }))
                  }
                />
              ))}
            </PopoverSurface>
          </Popover>
        </div>

        <AtlasCameraStageControls
          cameraStore={cameraStore}
          onSetCamera={onSetCamera}
          zoomLabel={m.zoom}
          rotationLabel={m.rotation}
        />
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="selectAll" />}
          onClick={onFitAll}
        >
          {m.fit}
        </Button>
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="pin" />}
          disabled={!hasSelection}
          onClick={onLocateSelection}
        >
          {m.locate}
        </Button>
        <Tooltip label={m.properties}>
          <ToggleButton
            size="small"
            appearance={inspectorOpen ? 'secondary' : 'subtle'}
            checked={inspectorOpen}
            icon={<FluentIcon name="sidebar" />}
            aria-label={m.properties}
            title={m.properties}
            onClick={onToggleInspector}
          />
        </Tooltip>
        <span className="atlas-scale-chip">{scaleChipText}</span>
      </div>
    </div>
  );
}
