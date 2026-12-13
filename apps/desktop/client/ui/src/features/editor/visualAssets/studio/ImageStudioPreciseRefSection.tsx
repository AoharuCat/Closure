import { useState } from 'react';
import {
  MAX_PRECISE_REFERENCES,
  PRECISE_REFERENCE_ANLAS_COST,
  V45_PRECISE_STRENGTH_MAX,
  V5_PRECISE_STRENGTH_MAX,
  type PreciseReferenceUiKind,
} from '@closure/novelai-core/preciseReference';
import type { VisualAssetRecord, VisualProviderEngine } from '@closure/shared-contracts';
import { Button, Checkbox, FluentIcon, Select, Slider } from '../../../../shared/components/fluent';
import { Collapsible } from '../../../../shared/components/Collapsible';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';

export interface ComposerPreciseRefItem {
  readonly id: string;
  readonly assetId: string;
  readonly name: string;
  readonly relativePath: string;
  readonly kind: 'character' | 'style' | 'character&style' | 'outfit';
  readonly keepOriginalOutfit: boolean;
  readonly strength: number;
  readonly fidelity: number;
}

export interface ImageStudioPreciseRefSectionProps {
  projectPath: string;
  engine: VisualProviderEngine;
  availableAssets: readonly VisualAssetRecord[];
  items: readonly ComposerPreciseRefItem[];
  onChange: (next: ComposerPreciseRefItem[]) => void;
  defaultOpen?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Compact collapsible V5 / V4.5 Precise Reference strip (`ImageStudioPreciseRefSection`):
 * - Supports `character` (with `keepOriginalOutfit` toggle), `style`, `character&style`, and `outfit`
 * - Up to 16 references (`MAX_PRECISE_REFERENCES`), strength 0..5 on V5 (0..1 on V4.5)
 * - Complements Closure's existing Character DNA cards without replacing them
 */
export function ImageStudioPreciseRefSection({
  projectPath,
  engine,
  availableAssets,
  items,
  onChange,
  defaultOpen = false,
  t,
}: ImageStudioPreciseRefSectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [pickAssetId, setPickAssetId] = useState('');

  const isV5 = engine.startsWith('novelai_v5');
  const strengthMax = isV5 ? V5_PRECISE_STRENGTH_MAX : V45_PRECISE_STRENGTH_MAX;
  const activeAssets = availableAssets.filter((a) => a.deletedAt === null);

  const handleAddSelected = () => {
    if (!pickAssetId || items.length >= MAX_PRECISE_REFERENCES) return;
    const asset = activeAssets.find((a) => a.assetId === pickAssetId);
    if (!asset) return;
    const nextItem: ComposerPreciseRefItem = {
      id: `pref-${Date.now()}-${items.length + 1}`,
      assetId: asset.assetId,
      name: asset.assetId,
      relativePath: asset.relativePath,
      kind: 'character',
      keepOriginalOutfit: true,
      strength: 1,
      fidelity: 1,
    };
    onChange([...items, nextItem]);
    setPickAssetId('');
  };

  const updateItem = (id: string, patch: Partial<ComposerPreciseRefItem>) => {
    onChange(items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const removeItem = (id: string) => {
    onChange(items.filter((item) => item.id !== id));
  };

  const extraCostPerImage = items.length * PRECISE_REFERENCE_ANLAS_COST;

  return (
    <Collapsible
      open={open}
      onToggle={setOpen}
      className="vs-pro-deck"
      headerClassName="vs-pro-deck-header"
      bodyClassName="vs-pro-deck-content"
      header={
        <div className="vs-row-between vs-flex-grow" data-testid="vs-precise-ref-toggle">
          <span>
            {t('imageStudio.workbench.preciseRef.toggleTitle', {
              count: items.length,
              max: MAX_PRECISE_REFERENCES,
            })}
          </span>
          {extraCostPerImage > 0 && (
            <span className="vs-muted">
              {t('imageStudio.workbench.preciseRef.extraPoints', { count: extraCostPerImage })}
            </span>
          )}
        </div>
      }
    >
      <div className="vs-stack-sm" data-testid="vs-precise-ref-body">
        <p className="vs-muted">{t('imageStudio.workbench.preciseRef.hint')}</p>

        <div className="vs-row vs-compact-row">
          <Select
            size="small"
            className="vs-flex-grow"
            aria-label={t('imageStudio.workbench.preciseRef.addFromAsset')}
            value={pickAssetId}
            disabled={items.length >= MAX_PRECISE_REFERENCES || activeAssets.length === 0}
            data-testid="vs-precise-ref-asset-select"
            onChange={(event) => setPickAssetId(event.target.value)}
          >
            <option value="">{t('imageStudio.workbench.preciseRef.pickAssetPlaceholder')}</option>
            {activeAssets.map((a) => (
              <option key={a.assetId} value={a.assetId}>
                {`${a.assetId} (${a.width}×${a.height})`}
              </option>
            ))}
          </Select>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            disabled={!pickAssetId || items.length >= MAX_PRECISE_REFERENCES}
            data-testid="vs-precise-ref-add-btn"
            onClick={handleAddSelected}
          >
            {t('imageStudio.workbench.preciseRef.addFromAsset')}
          </Button>
        </div>

        {items.length === 0 ? (
          <p className="vs-muted">{t('imageStudio.workbench.preciseRef.empty')}</p>
        ) : (
          <div className="vs-stack-sm">
            {items.map((item) => {
              const thumbUrl = studioMediaUrl(projectPath, item.relativePath);
              const matchedAsset = availableAssets.find((a) => a.assetId === item.assetId);
              const showKeepOutfit =
                isV5 && (item.kind === 'character' || item.kind === 'character&style');
              return (
                <div
                  key={item.id}
                  className="vs-surface-subtle vs-precise-ref-row"
                  data-testid={`vs-precise-ref-item-${item.id}`}
                >
                  <div className="vs-row-between">
                    <div className="vs-row vs-compact-row">
                      <SafeVisualImage
                        compact
                        src={thumbUrl}
                        alt={item.name}
                        rail={matchedAsset?.rail ?? 'general'}
                        blurOverride={matchedAsset?.blurOverride ?? 'auto'}
                        scopeKey={`pref-${projectPath}-${item.id}`}
                        className="vs-precise-ref-thumb"
                        t={t}
                      />
                      <Select
                        size="small"
                        aria-label={item.name}
                        value={item.kind}
                        onChange={(event) => {
                          const next = event.target.value as PreciseReferenceUiKind;
                          if (
                            next === 'character' ||
                            next === 'style' ||
                            next === 'character&style' ||
                            next === 'outfit'
                          ) {
                            updateItem(item.id, { kind: next });
                          }
                        }}
                      >
                        <option value="character">
                          {t('imageStudio.workbench.preciseRef.kindCharacter')}
                        </option>
                        <option value="style">
                          {t('imageStudio.workbench.preciseRef.kindStyle')}
                        </option>
                        <option value="character&style">
                          {t('imageStudio.workbench.preciseRef.kindCharacterStyle')}
                        </option>
                        {isV5 && (
                          <option value="outfit">
                            {t('imageStudio.workbench.preciseRef.kindOutfit')}
                          </option>
                        )}
                      </Select>
                    </div>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      aria-label={t('imageStudio.workbench.preciseRef.remove')}
                      onClick={() => removeItem(item.id)}
                    />
                  </div>

                  <div className="vs-two-col">
                    <label className="vs-stack-sm">
                      <span className="vs-muted">
                        {t('imageStudio.workbench.preciseRef.strengthLabel', {
                          value: item.strength.toFixed(1),
                        })}
                      </span>
                      <Slider
                        min={0}
                        max={strengthMax}
                        step={0.1}
                        value={Math.min(strengthMax, item.strength)}
                        onChange={(_, d) => updateItem(item.id, { strength: d.value })}
                      />
                    </label>
                    <label className="vs-stack-sm">
                      <span className="vs-muted">
                        {t('imageStudio.workbench.preciseRef.fidelityLabel', {
                          value: item.fidelity.toFixed(2),
                        })}
                      </span>
                      <Slider
                        min={0}
                        max={1}
                        step={0.05}
                        value={item.fidelity}
                        onChange={(_, d) => updateItem(item.id, { fidelity: d.value })}
                      />
                    </label>
                  </div>

                  {showKeepOutfit && (
                    <Checkbox
                      checked={item.keepOriginalOutfit}
                      label={t('imageStudio.workbench.preciseRef.keepOriginalOutfit')}
                      onChange={(_, d) =>
                        updateItem(item.id, { keepOriginalOutfit: d.checked === true })
                      }
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Collapsible>
  );
}
