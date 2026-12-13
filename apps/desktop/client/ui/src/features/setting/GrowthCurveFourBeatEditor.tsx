import type { FourBeatJourney } from '@closure/shared-contracts';
import { InlineNotice } from '../../shared/components/feedback';
import type { Translate } from './fieldSpec';
import { FormTextControl } from './formControls';

export type FourBeatKey = keyof FourBeatJourney;

export const FOUR_BEAT_FIELDS: ReadonlyArray<{
  key: FourBeatKey;
  labelKey: string;
  placeholderKey: string;
}> = [
  {
    key: 'origin',
    labelKey: 'settingPage.characterTier.fourBeatOrigin',
    placeholderKey: 'settingPage.characterTier.fourBeatOriginPlaceholder',
  },
  {
    key: 'transition',
    labelKey: 'settingPage.characterTier.fourBeatTransition',
    placeholderKey: 'settingPage.characterTier.fourBeatTransitionPlaceholder',
  },
  {
    key: 'turn',
    labelKey: 'settingPage.characterTier.fourBeatTurn',
    placeholderKey: 'settingPage.characterTier.fourBeatTurnPlaceholder',
  },
  {
    key: 'destination',
    labelKey: 'settingPage.characterTier.fourBeatDestination',
    placeholderKey: 'settingPage.characterTier.fourBeatDestinationPlaceholder',
  },
];

export const FOUR_BEAT_MAX_LENGTH = 500;

/**
 * Pure helper to produce the next `fourBeatJourney` payload (trimmed, bounded to
 * `fourBeatJourneySchema`'s 500-char ceiling, returning `undefined` when all four
 * beats are cleared).
 */
export function buildNextFourBeatJourney(
  current: FourBeatJourney | undefined,
  beat: FourBeatKey,
  rawValue: string,
): FourBeatJourney | undefined {
  const trimmed = rawValue.trim().slice(0, FOUR_BEAT_MAX_LENGTH);
  const next: FourBeatJourney = { ...(current ?? {}) };
  if (trimmed) {
    next[beat] = trimmed;
  } else {
    delete next[beat];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export interface GrowthCurveFourBeatEditorProps {
  fourBeatJourney?: FourBeatJourney;
  disabled?: boolean;
  locked?: boolean;
  onCommitBeat: (beat: FourBeatKey, rawValue: string) => void;
  t: Translate;
}

export function GrowthCurveFourBeatEditor({
  fourBeatJourney,
  disabled = false,
  locked = false,
  onCommitBeat,
  t,
}: GrowthCurveFourBeatEditorProps) {
  return (
    <div
      className="card-form-char-four-beat"
      data-testid="growth-curve-four-beat-editor"
      data-growth-curve-locked={locked ? 'true' : 'false'}
    >
      <div className="card-form-custom-head">
        <span className="card-form-sect-title">{t('settingPage.characterTier.fourBeatTitle')}</span>
      </div>
      <p className="card-form-custom-hint">{t('settingPage.characterTier.fourBeatHint')}</p>
      {locked && (
        <InlineNotice intent="warning" data-testid="growth-curve-locked-notice">
          {t('settingPage.characterTier.growthCurveLockedNotice')}
        </InlineNotice>
      )}
      <div className="card-form-fields" data-four-beat-fields>
        {FOUR_BEAT_FIELDS.map(({ key, labelKey, placeholderKey }) => {
          const label = t(labelKey);
          return (
            <div key={key} className="card-form-field">
              <span className="card-form-field-label">{label}</span>
              <FormTextControl
                multiline
                rows={2}
                label={label}
                placeholder={t(placeholderKey)}
                value={fourBeatJourney?.[key] ?? ''}
                disabled={disabled || locked}
                onCommit={(raw) => {
                  onCommitBeat(key, raw);
                }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
