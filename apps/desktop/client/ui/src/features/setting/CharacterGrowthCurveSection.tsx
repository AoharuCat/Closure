import type { RefObject } from 'react';
import {
  applyGrowthCurveActions,
  growthCurveFieldSchema,
  growthCurveSchema,
  type CharacterAssetCard,
  type CharacterTier,
  type GrowthCurve,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import type { Translate } from './fieldSpec';
import { FormTextControl } from './formControls';
import {
  GrowthCurveFourBeatEditor,
  buildNextFourBeatJourney,
  type FourBeatKey,
} from './GrowthCurveFourBeatEditor';
import { GrowthCurveMilestonesEditor } from './GrowthCurveMilestonesEditor';
import './characterPipelineRadar.css';

export function normalizeGrowthCurveList(raw: unknown): GrowthCurve[] {
  if (!raw || typeof raw !== 'object') return [];
  const fullParsed = growthCurveFieldSchema.safeParse(raw);
  if (fullParsed.success) return fullParsed.data;
  if (Array.isArray(raw)) {
    const out: GrowthCurve[] = [];
    for (const item of raw) {
      const single = growthCurveSchema.safeParse(item);
      if (single.success) out.push(single.data);
    }
    return out;
  }
  return [];
}

export function findCharacterGrowthCurve(raw: unknown, cardId: string): GrowthCurve | null {
  const curves = normalizeGrowthCurveList(raw);
  return curves.find((c) => c.character_id === cardId) ?? null;
}

export function coerceEpisodeSuggestions(raw: unknown): Array<{ value: string; gloss: string }> {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { episodes?: unknown }).episodes)
      ? (raw as { episodes: unknown[] }).episodes
      : [];
  const out: Array<{ value: string; gloss: string }> = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : '';
    if (!id) continue;
    const title =
      typeof rec.title === 'string' && rec.title.trim().length > 0 ? rec.title.trim() : undefined;
    out.push({ value: id, gloss: title ? `${id} · ${title}` : id });
  }
  return out;
}

export interface CharacterGrowthCurveSectionProps {
  card: CharacterAssetCard;
  effectiveTier: CharacterTier;
  growthCurveRaw?: unknown;
  matchedCurve: GrowthCurve | null;
  growthCurveReadOnly: boolean;
  effectiveGrowthCurveLocked: boolean;
  episodeSuggestions?: ReadonlyArray<{ value: string; gloss: string }>;
  onSaveGrowthCurve?: (nextCurves: GrowthCurve[]) => void;
  sectionRef?: RefObject<HTMLDivElement | null>;
  t: Translate;
}

export function CharacterGrowthCurveSection({
  card,
  effectiveTier,
  growthCurveRaw,
  matchedCurve,
  growthCurveReadOnly,
  effectiveGrowthCurveLocked,
  episodeSuggestions,
  onSaveGrowthCurve,
  sectionRef,
  t,
}: CharacterGrowthCurveSectionProps) {
  if (effectiveTier !== 'S' && effectiveTier !== 'A') return null;

  const isDisabled = growthCurveReadOnly || !onSaveGrowthCurve;
  const baseCurves = normalizeGrowthCurveList(growthCurveRaw);

  const handleInitGrowthCurve = () => {
    if (isDisabled) return;
    const seedStart =
      (typeof card.summary === 'string' && card.summary.trim().length > 0
        ? card.summary.trim()
        : card.name.trim()) || card.id;
    const next = applyGrowthCurveActions(baseCurves, [
      {
        op: 'add_curve',
        curve: {
          character_id: card.id,
          start_state: seedStart,
          ...(card.desireAndBottomline?.coreDesire?.trim()
            ? { desire: card.desireAndBottomline.coreDesire.trim() }
            : {}),
        },
      },
    ]);
    onSaveGrowthCurve(next);
  };

  const commitGrowthCurveField = (
    field: 'start_state' | 'wound_or_lack' | 'desire' | 'need' | 'end_state',
    rawValue: string,
  ) => {
    if (isDisabled || !matchedCurve) return;
    const trimmed = rawValue.trim();
    if (field === 'start_state' && !trimmed) return;
    const next = applyGrowthCurveActions(baseCurves, [
      {
        op: 'update_curve',
        character_id: card.id,
        patch: {
          [field]: field === 'start_state' ? trimmed : trimmed || undefined,
        },
      },
    ]);
    onSaveGrowthCurve(next);
  };

  const commitFourBeatField = (beat: FourBeatKey, rawValue: string) => {
    if (isDisabled || !matchedCurve) return;
    const nextFourBeat = buildNextFourBeatJourney(matchedCurve.fourBeatJourney, beat, rawValue);
    const next = applyGrowthCurveActions(baseCurves, [
      {
        op: 'update_curve',
        character_id: card.id,
        patch: {
          fourBeatJourney: nextFourBeat,
        },
      },
    ]);
    onSaveGrowthCurve(next);
  };

  const titleKey =
    effectiveTier === 'S'
      ? 'settingPage.characterTier.growthCurveTitle'
      : 'settingPage.characterTier.growthCurveTitleSA';
  const emptyKey =
    effectiveTier === 'S'
      ? 'settingPage.characterTier.growthCurveEmpty'
      : 'settingPage.characterTier.growthCurveEmptyA';

  return (
    <div ref={sectionRef} className="card-form-char-growth" data-character-growth-curve>
      <div className="card-form-custom-head">
        <span className="card-form-sect-title">{t(titleKey)}</span>
        {!matchedCurve && !isDisabled && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            data-character-init-growth-curve
            onClick={handleInitGrowthCurve}
          >
            {t('settingPage.characterTier.growthCurveInitBtn')}
          </Button>
        )}
      </div>

      {!matchedCurve ? (
        <p className="card-form-custom-hint" data-character-growth-curve-empty>
          {t(emptyKey)}
        </p>
      ) : (
        <>
          <div className="card-form-fields" data-character-growth-curve-fields>
            <div className="card-form-field">
              <span className="card-form-field-label">
                {t('settingPage.characterTier.growthCurveStart')}
              </span>
              <FormTextControl
                label={t('settingPage.characterTier.growthCurveStart')}
                value={matchedCurve.start_state}
                readOnly={isDisabled}
                rejectEmpty
                onCommit={(raw) => {
                  commitGrowthCurveField('start_state', raw);
                }}
              />
            </div>
            <div className="card-form-field">
              <span className="card-form-field-label">
                {t('settingPage.characterTier.growthCurveWound')}
              </span>
              <FormTextControl
                label={t('settingPage.characterTier.growthCurveWound')}
                value={matchedCurve.wound_or_lack ?? ''}
                readOnly={isDisabled}
                onCommit={(raw) => {
                  commitGrowthCurveField('wound_or_lack', raw);
                }}
              />
            </div>
            <div className="card-form-field">
              <span className="card-form-field-label">
                {t('settingPage.characterTier.growthCurveDesire')}
              </span>
              <FormTextControl
                label={t('settingPage.characterTier.growthCurveDesire')}
                value={matchedCurve.desire ?? ''}
                readOnly={isDisabled}
                onCommit={(raw) => {
                  commitGrowthCurveField('desire', raw);
                }}
              />
            </div>
            <div className="card-form-field">
              <span className="card-form-field-label">
                {t('settingPage.characterTier.growthCurveNeed')}
              </span>
              <FormTextControl
                label={t('settingPage.characterTier.growthCurveNeed')}
                value={matchedCurve.need ?? ''}
                readOnly={isDisabled}
                onCommit={(raw) => {
                  commitGrowthCurveField('need', raw);
                }}
              />
            </div>
            <div className="card-form-field card-form-field--full">
              <span className="card-form-field-label">
                {t('settingPage.characterTier.growthCurveEnd')}
              </span>
              <FormTextControl
                label={t('settingPage.characterTier.growthCurveEnd')}
                value={matchedCurve.end_state ?? ''}
                readOnly={isDisabled}
                onCommit={(raw) => {
                  commitGrowthCurveField('end_state', raw);
                }}
              />
            </div>
          </div>

          <GrowthCurveFourBeatEditor
            fourBeatJourney={matchedCurve.fourBeatJourney}
            disabled={isDisabled}
            locked={effectiveGrowthCurveLocked}
            onCommitBeat={commitFourBeatField}
            t={t}
          />

          <GrowthCurveMilestonesEditor
            cardId={card.id}
            curve={matchedCurve}
            baseCurves={baseCurves}
            episodeSuggestions={episodeSuggestions}
            disabled={isDisabled}
            onSaveGrowthCurve={onSaveGrowthCurve}
            t={t}
          />
        </>
      )}
    </div>
  );
}
