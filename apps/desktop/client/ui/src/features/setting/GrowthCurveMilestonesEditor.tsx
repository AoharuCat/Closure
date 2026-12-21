import { useRef, type ChangeEvent } from 'react';
import {
  ONION_REVEAL_LAYERS,
  applyGrowthCurveActions,
  type GrowthCurve,
  type OnionRevealLayer,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Select } from '../../shared/components/fluent';
import type { Translate } from './fieldSpec';
import { FormChipsControl, FormTextControl } from './formControls';

type TurningPoint = GrowthCurve['turning_points'][number];

export const ONION_LAYER_LABEL_KEYS: Readonly<Record<OnionRevealLayer, string>> = {
  L1_hook: 'settingPage.onionLayer.L1_hook',
  L2_daily: 'settingPage.onionLayer.L2_daily',
  L3_vulnerability: 'settingPage.onionLayer.L3_vulnerability',
  L4_pressure_choice: 'settingPage.onionLayer.L4_pressure_choice',
  L5_resonance: 'settingPage.onionLayer.L5_resonance',
};

export const ONION_LAYER_SHORT_LABEL_KEYS: Readonly<Record<OnionRevealLayer, string>> = {
  L1_hook: 'settingPage.onionLayer.short_L1_hook',
  L2_daily: 'settingPage.onionLayer.short_L2_daily',
  L3_vulnerability: 'settingPage.onionLayer.short_L3_vulnerability',
  L4_pressure_choice: 'settingPage.onionLayer.short_L4_pressure_choice',
  L5_resonance: 'settingPage.onionLayer.short_L5_resonance',
};

function isOnionRevealLayer(raw: string): raw is OnionRevealLayer {
  return (ONION_REVEAL_LAYERS as readonly string[]).includes(raw);
}

function useStableRowKeys(scopeKey: string, prefix: string, length: number) {
  const scopeRef = useRef(scopeKey);
  const seqRef = useRef(0);
  const keysRef = useRef<string[]>([]);

  if (scopeRef.current !== scopeKey) {
    scopeRef.current = scopeKey;
    keysRef.current = [];
  }

  const nextKey = () => {
    seqRef.current += 1;
    return `${prefix}-${seqRef.current}`;
  };

  while (keysRef.current.length < length) {
    keysRef.current.push(nextKey());
  }
  if (keysRef.current.length > length) {
    keysRef.current.length = length;
  }

  return {
    keys: keysRef.current,
    swap(a: number, b: number) {
      if (a < 0 || b < 0 || a >= keysRef.current.length || b >= keysRef.current.length) return;
      const tmp = keysRef.current[a];
      keysRef.current[a] = keysRef.current[b];
      keysRef.current[b] = tmp;
    },
    removeAt(index: number) {
      if (index < 0 || index >= keysRef.current.length) return;
      keysRef.current.splice(index, 1);
    },
    append() {
      keysRef.current.push(nextKey());
    },
  };
}

export interface GrowthCurveMilestonesEditorProps {
  cardId: string;
  curve: GrowthCurve;
  baseCurves: GrowthCurve[];
  episodeSuggestions?: ReadonlyArray<{ value: string; gloss: string }>;
  disabled?: boolean;
  onSaveGrowthCurve?: (nextCurves: GrowthCurve[]) => void;
  t: Translate;
}

export function GrowthCurveMilestonesEditor({
  cardId,
  curve,
  baseCurves,
  episodeSuggestions,
  disabled = false,
  onSaveGrowthCurve,
  t,
}: GrowthCurveMilestonesEditorProps) {
  const isLocked = disabled || !onSaveGrowthCurve;
  const turningPoints = curve.turning_points ?? [];
  const regressions = curve.regressions ?? [];

  const tpRowKeys = useStableRowKeys(cardId, 'tp', turningPoints.length);
  const regRowKeys = useStableRowKeys(cardId, 'reg', regressions.length);

  const commitTurningPoints = (nextPoints: TurningPoint[]) => {
    if (isLocked) return;
    const nextCurves = applyGrowthCurveActions(baseCurves, [
      {
        op: 'update_curve',
        character_id: cardId,
        patch: { turning_points: nextPoints },
      },
    ]);
    onSaveGrowthCurve(nextCurves);
  };

  const commitRegressions = (nextRegressions: string[]) => {
    if (isLocked) return;
    const nextCurves = applyGrowthCurveActions(baseCurves, [
      {
        op: 'update_curve',
        character_id: cardId,
        patch: { regressions: nextRegressions },
      },
    ]);
    onSaveGrowthCurve(nextCurves);
  };

  const handleAddTurningPoint = () => {
    if (isLocked) return;
    tpRowKeys.append();
    commitTurningPoints([...turningPoints, { turning_point: '', linked_episode_ids: [] }]);
  };

  const handleUpdateTurningPoint = (index: number, nextPoint: TurningPoint) => {
    if (isLocked) return;
    commitTurningPoints(turningPoints.map((tp, i) => (i === index ? nextPoint : tp)));
  };

  const handleMoveTurningPoint = (index: number, delta: -1 | 1) => {
    if (isLocked) return;
    const target = index + delta;
    if (target < 0 || target >= turningPoints.length) return;
    tpRowKeys.swap(index, target);
    const next = [...turningPoints];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    commitTurningPoints(next);
  };

  const handleDeleteTurningPoint = (index: number) => {
    if (isLocked) return;
    tpRowKeys.removeAt(index);
    commitTurningPoints(turningPoints.filter((_, i) => i !== index));
  };

  const handleLayerChange = (index: number, e: ChangeEvent<HTMLSelectElement>) => {
    const raw = e.target.value;
    const current = turningPoints[index];
    if (!current) return;
    if (!raw) {
      const { revealLayer: _removed, ...rest } = current;
      handleUpdateTurningPoint(index, rest);
      return;
    }
    if (!isOnionRevealLayer(raw)) return;
    handleUpdateTurningPoint(index, { ...current, revealLayer: raw });
  };

  const handleAddRegression = () => {
    if (isLocked) return;
    regRowKeys.append();
    commitRegressions([...regressions, '']);
  };

  const handleUpdateRegression = (index: number, raw: string) => {
    if (isLocked) return;
    commitRegressions(regressions.map((item, i) => (i === index ? raw.trim() : item)));
  };

  const handleDeleteRegression = (index: number) => {
    if (isLocked) return;
    regRowKeys.removeAt(index);
    commitRegressions(regressions.filter((_, i) => i !== index));
  };

  const tpLayerLabel = t('settingPage.characterTier.turningPointLayerLabel');
  const tpEpisodesLabel = t('settingPage.characterTier.turningPointEpisodesLabel');
  const tpPlaceholder = t('settingPage.characterTier.turningPointPlaceholder');
  const tpMoveUpAria = t('settingPage.characterTier.turningPointMoveUpAria');
  const tpMoveDownAria = t('settingPage.characterTier.turningPointMoveDownAria');
  const tpDeleteAria = t('settingPage.characterTier.turningPointDeleteAria');
  const regPlaceholder = t('settingPage.characterTier.regressionPlaceholder');
  const regDeleteAria = t('settingPage.characterTier.regressionDeleteAria');

  return (
    <div className="gc-milestones" data-growth-curve-milestones>
      <div className="gc-milestones__block" data-turning-points-section>
        <div className="card-form-custom-head">
          <span className="card-form-sect-title">
            {t('settingPage.characterTier.turningPointsTitle')}
          </span>
          {!isLocked && (
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="add" />}
              data-turning-point-add
              onClick={handleAddTurningPoint}
            >
              {t('settingPage.characterTier.turningPointAddBtn')}
            </Button>
          )}
        </div>

        {turningPoints.length === 0 ? (
          <p className="card-form-custom-hint" data-turning-points-empty>
            {t('settingPage.characterTier.turningPointsEmpty')}
          </p>
        ) : (
          <div className="gc-milestones__list">
            {turningPoints.map((tp, idx) => {
              const rowKey = tpRowKeys.keys[idx] ?? `tp-fallback-${idx}`;
              const hasUnknownLayer =
                typeof tp.revealLayer === 'string' && !isOnionRevealLayer(tp.revealLayer);
              return (
                <div key={rowKey} className="gc-milestones__card" data-turning-point-index={idx}>
                  <div className="gc-milestones__card-top">
                    <div className="gc-milestones__meta">
                      <span className="gc-milestones__index">#{idx + 1}</span>
                      <div className="gc-milestones__layer-select">
                        <Select
                          size="small"
                          aria-label={`${tpLayerLabel} #${idx + 1}`}
                          value={tp.revealLayer ?? ''}
                          disabled={isLocked}
                          data-turning-point-layer={idx}
                          onChange={(e) => handleLayerChange(idx, e)}
                        >
                          <option value="">{t('settingPage.onionLayer.unset')}</option>
                          {ONION_REVEAL_LAYERS.map((layer) => (
                            <option key={layer} value={layer}>
                              {t(ONION_LAYER_LABEL_KEYS[layer])}
                            </option>
                          ))}
                          {hasUnknownLayer && tp.revealLayer && (
                            <option value={tp.revealLayer}>{tp.revealLayer}</option>
                          )}
                        </Select>
                      </div>
                    </div>

                    {!isLocked && (
                      <div className="gc-milestones__actions">
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="chevronUp" />}
                          disabled={idx === 0}
                          aria-label={tpMoveUpAria}
                          title={tpMoveUpAria}
                          data-turning-point-move-up={idx}
                          onClick={() => handleMoveTurningPoint(idx, -1)}
                        />
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="chevronDown" />}
                          disabled={idx === turningPoints.length - 1}
                          aria-label={tpMoveDownAria}
                          title={tpMoveDownAria}
                          data-turning-point-move-down={idx}
                          onClick={() => handleMoveTurningPoint(idx, 1)}
                        />
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="delete" />}
                          aria-label={tpDeleteAria}
                          title={tpDeleteAria}
                          data-turning-point-delete={idx}
                          onClick={() => handleDeleteTurningPoint(idx)}
                        />
                      </div>
                    )}
                  </div>

                  <div className="card-form-field card-form-field--full">
                    <FormTextControl
                      multiline
                      rows={2}
                      label={`${tpPlaceholder} #${idx + 1}`}
                      placeholder={tpPlaceholder}
                      value={tp.turning_point}
                      readOnly={isLocked}
                      onCommit={(raw) => {
                        handleUpdateTurningPoint(idx, {
                          ...tp,
                          turning_point: raw.trim(),
                        });
                      }}
                    />
                  </div>

                  <div className="card-form-field card-form-field--full">
                    <span className="card-form-field-label">{tpEpisodesLabel}</span>
                    <FormChipsControl
                      label={`${tpEpisodesLabel} #${idx + 1}`}
                      value={tp.linked_episode_ids}
                      suggestions={episodeSuggestions}
                      disabled={isLocked}
                      t={t}
                      onAdd={(item) => {
                        const trimmed = item.trim();
                        if (!trimmed || tp.linked_episode_ids.includes(trimmed)) return;
                        handleUpdateTurningPoint(idx, {
                          ...tp,
                          linked_episode_ids: [...tp.linked_episode_ids, trimmed],
                        });
                      }}
                      onRemove={(item) => {
                        handleUpdateTurningPoint(idx, {
                          ...tp,
                          linked_episode_ids: tp.linked_episode_ids.filter((id) => id !== item),
                        });
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="gc-milestones__block" data-regressions-section>
        <div className="card-form-custom-head">
          <span className="card-form-sect-title">
            {t('settingPage.characterTier.regressionsTitle')}
          </span>
          {!isLocked && (
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="add" />}
              data-regression-add
              onClick={handleAddRegression}
            >
              {t('settingPage.characterTier.regressionAddBtn')}
            </Button>
          )}
        </div>
        <p className="card-form-custom-hint">{t('settingPage.characterTier.regressionsHint')}</p>

        {regressions.length === 0 ? (
          <p className="card-form-custom-hint" data-regressions-empty>
            {t('settingPage.characterTier.regressionsEmpty')}
          </p>
        ) : (
          <div className="gc-milestones__list">
            {regressions.map((item, idx) => {
              const rowKey = regRowKeys.keys[idx] ?? `reg-fallback-${idx}`;
              return (
                <div
                  key={rowKey}
                  className="gc-milestones__regression-row"
                  data-regression-index={idx}
                >
                  <span className="gc-milestones__index">#{idx + 1}</span>
                  <div className="gc-milestones__regression-input">
                    <FormTextControl
                      label={`${regPlaceholder} #${idx + 1}`}
                      placeholder={regPlaceholder}
                      value={item}
                      readOnly={isLocked}
                      onCommit={(raw) => handleUpdateRegression(idx, raw)}
                    />
                  </div>
                  {!isLocked && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      aria-label={regDeleteAria}
                      title={regDeleteAria}
                      data-regression-delete={idx}
                      onClick={() => handleDeleteRegression(idx)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
