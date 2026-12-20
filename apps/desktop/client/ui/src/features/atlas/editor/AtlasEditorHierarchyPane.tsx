import { useId, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { Button, Checkbox, FluentIcon, Input, Select } from '../../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelHeader,
  PanelShell,
  type PanelAction,
} from '../../../shared/components/panel';
import { CollapseMotion } from '../../../shared/components/motion';
import type {
  AtlasWorkspace,
  MapDocument,
  MapFeature,
  MapLayer,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import type { WorkspaceMomentProjection } from '../editorModel';
import type { AtlasOverlayVisibility } from '../paintAtlas';
import type { AtlasMessages } from '../messages';
import { OBJECT_KIND_ICONS, type AtlasFloor, type AtlasTranslateFn } from './atlasEditorTypes';

function Pane({
  title,
  actions,
  children,
  className = '',
}: {
  title: string;
  actions?: PanelAction[];
  children: ReactNode;
  className?: string;
}) {
  const titleId = useId();
  return (
    <PanelShell surface="layer" className={`atlas-pane ${className}`} aria-labelledby={titleId}>
      <PanelHeader title={title} titleId={titleId} actions={actions} />
      <PanelBody className="atlas-pane-body">{children}</PanelBody>
    </PanelShell>
  );
}

export interface AtlasEditorHierarchyPaneProps {
  workspace: AtlasWorkspace;
  maps: readonly MapDocument[];
  map: MapDocument | undefined;
  mapFloors: readonly AtlasFloor[];
  floorId: string;
  layers: readonly MapLayer[];
  layer: MapLayer | undefined;
  mapObjects: readonly SpatialObject[];
  features: readonly MapFeature[];
  momentProjection: WorkspaceMomentProjection | undefined;
  overlays: Required<AtlasOverlayVisibility>;
  selection: readonly string[];
  multi: boolean;
  setMulti: Dispatch<SetStateAction<boolean>>;
  addingSection: 'map' | 'floor' | 'layer' | null;
  setAddingSection: Dispatch<SetStateAction<'map' | 'floor' | 'layer' | null>>;
  newMap: string;
  setNewMap: Dispatch<SetStateAction<string>>;
  newFloor: string;
  setNewFloor: Dispatch<SetStateAction<string>>;
  newLayer: string;
  setNewLayer: Dispatch<SetStateAction<string>>;
  demoReadOnly: boolean;
  blocked: boolean;
  displayName?: (object: SpatialObject) => string;
  onSubmitNewMap: () => void;
  onSubmitNewFloor: () => void;
  onSubmitNewLayer: () => void;
  onSwitchMap: (mapId: string) => void;
  onSwitchFloor: (floorId: string) => void;
  onSelectLayer: (layerId: string) => void;
  onToggleLayerVisible: (entry: MapLayer, visible: boolean) => void;
  onToggleLayerLocked: (entry: MapLayer, locked: boolean) => void;
  onChoose: (ids: string[]) => void;
  onInitializeRegion: () => void;
  m: AtlasMessages;
  t: AtlasTranslateFn;
}

export function AtlasEditorHierarchyPane({
  workspace,
  maps,
  map,
  mapFloors,
  floorId,
  layers,
  layer,
  mapObjects,
  features,
  momentProjection,
  overlays,
  selection,
  multi,
  setMulti,
  addingSection,
  setAddingSection,
  newMap,
  setNewMap,
  newFloor,
  setNewFloor,
  newLayer,
  setNewLayer,
  demoReadOnly,
  blocked,
  displayName,
  onSubmitNewMap,
  onSubmitNewFloor,
  onSubmitNewLayer,
  onSwitchMap,
  onSwitchFloor,
  onSelectLayer,
  onToggleLayerVisible,
  onToggleLayerLocked,
  onChoose,
  onInitializeRegion,
  m,
  t,
}: AtlasEditorHierarchyPaneProps) {
  const addFormBaseId = useId();
  return (
    <Pane
      title={m.maps}
      className="atlas-hierarchy"
      actions={
        !demoReadOnly
          ? [
              {
                key: 'toggle-add-map',
                label: `${m.maps} +`,
                icon: (
                  <FluentIcon
                    name="add"
                    className={`atlas-collapse-plus${addingSection === 'map' ? ' is-open' : ''}`}
                  />
                ),
                pressed: addingSection === 'map',
                onClick: () => setAddingSection((old) => (old === 'map' ? null : 'map')),
              },
            ]
          : undefined
      }
    >
      {!demoReadOnly && (
        <CollapseMotion visible={addingSection === 'map'} unmountOnExit={false}>
          <div id={`${addFormBaseId}-map`} className="atlas-collapse-motion">
            <div
              className={`atlas-inline-add ${addingSection !== 'map' ? 'atlas-drawer-body--collapsed' : ''}`}
              onFocusCapture={() => {
                if (addingSection !== 'map') setAddingSection('map');
              }}
            >
              <Input
                size="small"
                aria-label={m.newMap}
                placeholder={m.newMap}
                value={newMap}
                disabled={blocked}
                onChange={(_, data) => setNewMap(data.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    onSubmitNewMap();
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    setAddingSection(null);
                  }
                }}
              />
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="add" />}
                disabled={blocked || !newMap.trim() || !Object.keys(workspace.domains).length}
                onClick={onSubmitNewMap}
              >
                {m.addMap}
              </Button>
            </div>
          </div>
        </CollapseMotion>
      )}
      {maps.map((entry) => (
        <Button
          className="atlas-row"
          key={entry.mapId}
          appearance="subtle"
          icon={<FluentIcon name="globe" />}
          aria-pressed={map?.mapId === entry.mapId}
          title={entry.title}
          onClick={() => onSwitchMap(entry.mapId)}
        >
          <span className="atlas-row__title" title={entry.title}>
            {entry.title}
          </span>
        </Button>
      ))}
      {!maps.length && (
        <PanelEmpty
          decorated={false}
          title={m.empty}
          primaryAction={{ label: m.initialize, disabled: blocked, onClick: onInitializeRegion }}
        />
      )}
      <div
        className={`atlas-hierarchy-sections ${!maps.length ? 'atlas-drawer-body--collapsed' : ''}`}
      >
        <div className="atlas-section-heading">
          <h3>{m.floor}</h3>
          {!demoReadOnly && (
            <Button
              size="small"
              appearance="subtle"
              className="atlas-section-add-btn"
              icon={
                <FluentIcon
                  name="add"
                  className={`atlas-collapse-plus${addingSection === 'floor' ? ' is-open' : ''}`}
                />
              }
              aria-label={`${m.floor} +`}
              aria-expanded={addingSection === 'floor'}
              aria-controls={`${addFormBaseId}-floor`}
              onClick={() => setAddingSection((old) => (old === 'floor' ? null : 'floor'))}
            />
          )}
        </div>
        <Select
          size="small"
          aria-label={m.floor}
          value={floorId}
          onChange={(_, data) => {
            onSwitchFloor(data.value);
          }}
        >
          <option value="">{m.mapScope}</option>
          {mapFloors.map((entry) => (
            <option key={entry.floorId} value={entry.floorId}>
              {entry.title}
            </option>
          ))}
        </Select>
        {!demoReadOnly && (
          <CollapseMotion visible={addingSection === 'floor'} unmountOnExit={false}>
            <div id={`${addFormBaseId}-floor`} className="atlas-collapse-motion">
              <div
                className={`atlas-inline-add ${addingSection !== 'floor' ? 'atlas-drawer-body--collapsed' : ''}`}
                onFocusCapture={() => {
                  if (addingSection !== 'floor') setAddingSection('floor');
                }}
              >
                <Input
                  size="small"
                  aria-label={m.newFloor}
                  placeholder={m.newFloor}
                  value={newFloor}
                  disabled={blocked}
                  onChange={(_, data) => setNewFloor(data.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      onSubmitNewFloor();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      setAddingSection(null);
                    }
                  }}
                />
                <Button
                  size="small"
                  appearance="primary"
                  icon={<FluentIcon name="add" />}
                  disabled={blocked || !newFloor.trim() || !map?.frameId}
                  onClick={onSubmitNewFloor}
                >
                  {m.addFloor}
                </Button>
              </div>
            </div>
          </CollapseMotion>
        )}
        <div className="atlas-section-heading">
          <h3>{m.layers}</h3>
          {!demoReadOnly && (
            <Button
              size="small"
              appearance="subtle"
              className="atlas-section-add-btn"
              icon={
                <FluentIcon
                  name="add"
                  className={`atlas-collapse-plus${addingSection === 'layer' ? ' is-open' : ''}`}
                />
              }
              aria-label={`${m.layers} +`}
              aria-expanded={addingSection === 'layer'}
              aria-controls={`${addFormBaseId}-layer`}
              onClick={() => setAddingSection((old) => (old === 'layer' ? null : 'layer'))}
            />
          )}
        </div>
        {!demoReadOnly && (
          <CollapseMotion visible={addingSection === 'layer'} unmountOnExit={false}>
            <div id={`${addFormBaseId}-layer`} className="atlas-collapse-motion">
              <div
                className={`atlas-inline-add ${addingSection !== 'layer' ? 'atlas-drawer-body--collapsed' : ''}`}
                onFocusCapture={() => {
                  if (addingSection !== 'layer') setAddingSection('layer');
                }}
              >
                <Input
                  size="small"
                  aria-label={m.newLayer}
                  placeholder={m.newLayer}
                  value={newLayer}
                  disabled={blocked}
                  onChange={(_, data) => setNewLayer(data.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      onSubmitNewLayer();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      setAddingSection(null);
                    }
                  }}
                />
                <Button
                  size="small"
                  appearance="primary"
                  icon={<FluentIcon name="add" />}
                  disabled={blocked || !map || !newLayer.trim()}
                  onClick={onSubmitNewLayer}
                >
                  {m.addLayer}
                </Button>
              </div>
            </div>
          </CollapseMotion>
        )}
        {layers.map((entry) => (
          <div className="atlas-layer" key={entry.layerId}>
            <Button
              size="small"
              appearance="subtle"
              className="atlas-layer__btn"
              aria-pressed={layer?.layerId === entry.layerId}
              title={entry.title}
              onClick={() => onSelectLayer(entry.layerId)}
            >
              <span className="atlas-row__title" title={entry.title}>
                {entry.title}
              </span>
            </Button>
            <Checkbox
              label={m.visible}
              checked={entry.visible}
              disabled={blocked}
              onChange={(_, data) => onToggleLayerVisible(entry, data.checked === true)}
            />
            {!demoReadOnly && (
              <Checkbox
                label={m.locked}
                checked={entry.locked}
                disabled={blocked}
                onChange={(_, data) => onToggleLayerLocked(entry, data.checked === true)}
              />
            )}
          </div>
        ))}
        <div className="atlas-section-heading">
          <h3>{m.objects}</h3>
        </div>
        <Checkbox
          label={m.multi}
          checked={multi}
          onChange={(_, data) => setMulti(data.checked === true)}
        />
        <div role="group" aria-label={m.objects} className="atlas-object-list">
          {mapObjects.map((object) => {
            const feature = features.find((entry) => entry.objectId === object.objectId);
            const id = feature?.featureId ?? `object:${object.objectId}`;
            const iconName = OBJECT_KIND_ICONS[object.kind] ?? 'pin';
            const fogMeta = momentProjection?.objectMeta[object.objectId]?.fog;
            const displayTitle =
              overlays.fogLayer &&
              (fogMeta?.state === 'secret-hidden' ||
                (fogMeta?.state === 'rumored' && Boolean(fogMeta.facadeTitle)))
                ? fogMeta.facadeTitle || t('atlas.fog.unknownArea')
                : (displayName?.(object) ?? object.title);
            return (
              <Button
                key={object.objectId}
                data-atlas-object="true"
                className="atlas-row"
                appearance="subtle"
                icon={<FluentIcon name={iconName} />}
                aria-pressed={selection.includes(id)}
                aria-label={m.objectLabel(displayTitle, m[object.adoption])}
                title={displayTitle}
                onClick={() =>
                  onChoose(
                    multi
                      ? selection.includes(id)
                        ? selection.filter((entry) => entry !== id)
                        : [...selection, id]
                      : [id],
                  )
                }
              >
                <span className="atlas-row__title" title={displayTitle}>
                  {displayTitle}
                </span>
                {object.adoption !== 'adopted' && (
                  <span className="atlas-row__status" data-adoption={object.adoption}>
                    {m[object.adoption]}
                  </span>
                )}
              </Button>
            );
          })}
          {features
            .filter((feature) => !feature.objectId)
            .map((feature) => {
              const featLabel = feature.presentation.label || feature.annotation || m.annotations;
              const geomType = feature.presentation.geometry?.type;
              const featIcon =
                geomType === 'polyline'
                  ? 'merge'
                  : geomType === 'polygon'
                    ? 'grid'
                    : geomType === 'point'
                      ? 'pin'
                      : 'documentText';
              return (
                <Button
                  key={feature.featureId}
                  className="atlas-row"
                  appearance="subtle"
                  icon={<FluentIcon name={featIcon} />}
                  aria-pressed={selection.includes(feature.featureId)}
                  title={featLabel}
                  onClick={() => onChoose([feature.featureId])}
                >
                  <span className="atlas-row__title" title={featLabel}>
                    {featLabel}
                  </span>
                </Button>
              );
            })}
        </div>
        {maps.length > 0 && !mapObjects.length && !features.length && (
          <PanelEmpty decorated={false} title={m.noObjects} />
        )}
      </div>
    </Pane>
  );
}
