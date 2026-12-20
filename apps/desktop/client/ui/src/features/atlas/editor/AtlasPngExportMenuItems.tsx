import { useState } from 'react';
import {
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Select,
  makeStyles,
} from '../../../shared/components/fluent';
import { useConfirmStore } from '../../../shared/store/confirmStore';
import { hasActiveBlockingModal, useModalStackStore } from '../../../shared/store/modalStackStore';
import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  DEFAULT_ATLAS_PNG_EXPORT_OPTIONS,
  type AtlasPngExportMode,
  type AtlasPngExportOptions,
  type AtlasPngExportScale,
  type AtlasPngLayerFilter,
} from './atlasPngExport';

export const useAtlasFilesMenuStyles = makeStyles({
  popoverSurface: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: '196px',
    padding: 'var(--space-2xs)',
  },
});

export function isAtlasMenuEscapeBlocked(event?: { defaultPrevented?: boolean }): boolean {
  return (
    Boolean(event?.defaultPrevented) ||
    useModalStackStore.getState().hasAnyModal() ||
    useConfirmStore.getState().confirmOpen ||
    hasActiveBlockingModal()
  );
}

const useStyles = makeStyles({
  panel: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-2xs)',
    padding: 'var(--space-xs)',
    borderTop: '1px solid var(--colorNeutralStroke2)',
    minWidth: '216px',
  },
  layers: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: '2px',
  },
  runBtn: {
    marginTop: '2px',
  },
});

export interface AtlasPngExportMenuItemsProps {
  disabled: boolean;
  onExport: (options: AtlasPngExportOptions) => void;
}

export function AtlasPngExportMenuItems({ disabled, onExport }: AtlasPngExportMenuItemsProps) {
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const styles = useStyles();
  const [expanded, setExpanded] = useState(false);
  const [options, setOptions] = useState<AtlasPngExportOptions>(DEFAULT_ATLAS_PNG_EXPORT_OPTIONS);

  const setMode = (mode: AtlasPngExportMode) => {
    setOptions((prev) => ({
      ...prev,
      mode,
      scale: mode === 'viewport' ? 1 : prev.scale === 1 ? 2 : prev.scale,
      transparentBackdrop: mode === 'layered' ? true : prev.transparentBackdrop,
      hideGrid: mode === 'layered' ? true : prev.hideGrid,
    }));
  };

  const toggleLayer = (key: keyof AtlasPngLayerFilter, checked: boolean) => {
    setOptions((prev) => ({ ...prev, layers: { ...prev.layers, [key]: checked } }));
  };

  return (
    <>
      <Button
        size="small"
        appearance="subtle"
        className="atlas-files-menu-item"
        data-testid="atlas-png-export-options-toggle"
        icon={<FluentIcon name={expanded ? 'chevronDown' : 'chevronRight'} />}
        aria-expanded={expanded}
        disabled={disabled}
        onClick={() => setExpanded((v) => !v)}
      >
        {t('atlas.files.export.toggle')}
      </Button>
      {expanded && (
        <div className={styles.panel} data-testid="atlas-png-export-options">
          <Field label={t('atlas.files.export.mode')} size="small">
            <Select
              size="small"
              value={options.mode}
              disabled={disabled}
              onChange={(_, data) => {
                const value = data.value;
                if (value === 'viewport' || value === 'full' || value === 'layered') setMode(value);
              }}
            >
              <option value="viewport">{t('atlas.files.export.modeViewport')}</option>
              <option value="full">{t('atlas.files.export.modeFull')}</option>
              <option value="layered">{t('atlas.files.export.modeLayered')}</option>
            </Select>
          </Field>
          {options.mode !== 'viewport' && (
            <Field label={t('atlas.files.export.scale')} size="small">
              <Select
                size="small"
                value={String(options.scale)}
                disabled={disabled}
                onChange={(_, data) => {
                  const parsed = Number(data.value) as AtlasPngExportScale;
                  if (parsed === 1 || parsed === 2 || parsed === 4) {
                    setOptions((prev) => ({ ...prev, scale: parsed }));
                  }
                }}
              >
                <option value="1">1×</option>
                <option value="2">2×</option>
                <option value="4">4×</option>
              </Select>
            </Field>
          )}
          <Checkbox
            size="medium"
            checked={options.hideGrid}
            disabled={disabled}
            label={t('atlas.files.export.hideGrid')}
            onChange={(_, data) =>
              setOptions((prev) => ({ ...prev, hideGrid: Boolean(data.checked) }))
            }
          />
          <Checkbox
            size="medium"
            checked={options.transparentBackdrop}
            disabled={disabled}
            label={t('atlas.files.export.transparentBackdrop')}
            onChange={(_, data) =>
              setOptions((prev) => ({ ...prev, transparentBackdrop: Boolean(data.checked) }))
            }
          />
          {options.mode === 'layered' && (
            <div className={styles.layers}>
              <Checkbox
                size="medium"
                checked={options.layers.terrain}
                disabled={disabled}
                label={t('atlas.files.export.layerTerrain')}
                onChange={(_, data) => toggleLayer('terrain', Boolean(data.checked))}
              />
              <Checkbox
                size="medium"
                checked={options.layers.water}
                disabled={disabled}
                label={t('atlas.files.export.layerWater')}
                onChange={(_, data) => toggleLayer('water', Boolean(data.checked))}
              />
              <Checkbox
                size="medium"
                checked={options.layers.routes}
                disabled={disabled}
                label={t('atlas.files.export.layerRoutes')}
                onChange={(_, data) => toggleLayer('routes', Boolean(data.checked))}
              />
              <Checkbox
                size="medium"
                checked={options.layers.labels}
                disabled={disabled}
                label={t('atlas.files.export.layerLabels')}
                onChange={(_, data) => toggleLayer('labels', Boolean(data.checked))}
              />
            </div>
          )}
          <Button
            size="small"
            appearance="primary"
            className={styles.runBtn}
            data-testid="atlas-png-export-run-btn"
            icon={<FluentIcon name="download" />}
            disabled={disabled}
            onClick={() => onExport(options)}
          >
            {t('atlas.files.export.run')}
          </Button>
        </div>
      )}
    </>
  );
}
