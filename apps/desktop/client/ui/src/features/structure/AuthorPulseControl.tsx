import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AUTHOR_PULSES,
  DUAL_CLIMAX_IN_CHAPTER_MODES,
  type AuthorPulse,
  type DualClimaxInChapterMode,
  type EmotionCurve,
  type EmotionPoint,
} from '@closure/shared-contracts';
import { Input, Switch, ToggleButton } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useAppStore } from '../../shared/store/appStore';
import {
  findEmotionPointForEpisode,
  findEmotionPointForScene,
  isDualClimaxNode,
  resolveEffectivePlotSignificance,
  upsertEmotionPointAuthorialPatch,
} from './authorPulseHelpers';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface AuthorPulseControlProps {
  unit: EmotionCurve['unit'];
  refId: string;
  episodeIndex?: number;
  dramaticBudget?: string;
  locked: boolean;
  testIdPrefix: string;
  t: Translate;
}

/**
 * Shared silent-by-default 4-tier author pulse (`skip`/`craft`/`fond`/`obsessed`),
 * 1-sentence impulse note, and conditional dual-focus in-chapter override
 * (strictly excluding `two_chapter_relay`). Reused in Outline and Structure panels.
 */
export const AuthorPulseControl = memo(function AuthorPulseControl({
  unit,
  refId,
  episodeIndex,
  dramaticBudget,
  locked,
  testIdPrefix,
  t,
}: AuthorPulseControlProps) {
  const localId = useId();
  const rawEmotionCurve = useAppStore((s) => s.creativeFields.emotion_curve);
  const updateField = useAppStore((s) => s.updateField);

  const existingPoint: EmotionPoint | undefined = useMemo(() => {
    if (unit === 'episode' && typeof episodeIndex === 'number') {
      return findEmotionPointForEpisode(rawEmotionCurve, { id: refId, index: episodeIndex });
    }
    return findEmotionPointForScene(rawEmotionCurve, refId);
  }, [rawEmotionCurve, unit, refId, episodeIndex]);

  const effectivePulse: AuthorPulse = existingPoint?.authorPulse ?? 'craft';
  const effectiveSignificance = resolveEffectivePlotSignificance(existingPoint, dramaticBudget);
  const showDualClimax = isDualClimaxNode(effectiveSignificance, effectivePulse);

  const [noteDraft, setNoteDraft] = useState(existingPoint?.authorImpulseNote ?? '');
  const focusedRef = useRef(false);
  const prevRefIdRef = useRef(refId);

  useEffect(() => {
    if (prevRefIdRef.current !== refId) {
      prevRefIdRef.current = refId;
      focusedRef.current = false;
      setNoteDraft(existingPoint?.authorImpulseNote ?? '');
      return;
    }
    if (!focusedRef.current) {
      setNoteDraft(existingPoint?.authorImpulseNote ?? '');
    }
  }, [refId, existingPoint?.authorImpulseNote]);

  const commitPatch = (patch: Parameters<typeof upsertEmotionPointAuthorialPatch>[1]['patch']) => {
    if (locked) return;
    const nextCurve = upsertEmotionPointAuthorialPatch(rawEmotionCurve, {
      unit,
      refId,
      existingPoint,
      patch,
    });
    updateField('emotion_curve', nextCurve);
  };

  const handleSelectPulse = (pulse: AuthorPulse) => {
    const nextIsDual = isDualClimaxNode(effectiveSignificance, pulse);
    commitPatch({
      authorPulse: pulse,
      ...(nextIsDual ? {} : { clearDualClimax: true }),
    });
  };

  const handleNoteBlur = () => {
    focusedRef.current = false;
    const trimmed = noteDraft.trim().slice(0, 400);
    const current = (existingPoint?.authorImpulseNote ?? '').trim();
    if (trimmed !== current) {
      commitPatch({ authorImpulseNote: trimmed });
    }
  };

  return (
    <div className="outline-pane-field" data-testid={testIdPrefix}>
      <span className="outline-pane-label">
        {t('outlinePage.screenwriting.episodeBudget.pulseLabel')}
      </span>
      <div
        className="outline-ep-budget-tiers"
        role="group"
        aria-label={t('outlinePage.screenwriting.episodeBudget.pulseLabel')}
        data-testid={`${testIdPrefix}-tiers`}
      >
        {AUTHOR_PULSES.map((pulse) => {
          const active = effectivePulse === pulse;
          return (
            <ToggleButton
              key={pulse}
              size="small"
              appearance={active ? 'primary' : 'outline'}
              checked={active}
              disabled={locked}
              data-author-pulse={pulse}
              data-testid={`${testIdPrefix}-${pulse}`}
              onClick={() => handleSelectPulse(pulse)}
            >
              {t(`outlinePage.screenwriting.episodeBudget.pulse_${pulse}`)}
            </ToggleButton>
          );
        })}
      </div>

      <label className="outline-pane-label" htmlFor={`${localId}-impulse-note`}>
        {t('outlinePage.screenwriting.episodeBudget.impulseNoteLabel')}
      </label>
      <Input
        id={`${localId}-impulse-note`}
        size="small"
        maxLength={400}
        readOnly={locked}
        data-testid={`${testIdPrefix}-note`}
        value={noteDraft}
        placeholder={t('outlinePage.screenwriting.episodeBudget.impulseNotePlaceholder')}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(_, d) => setNoteDraft(d.value)}
        onBlur={handleNoteBlur}
      />

      {showDualClimax && (
        <div className="outline-ep-pivot-summary" data-testid={`${testIdPrefix}-dual-climax`}>
          <span className="outline-ep-pivot-summary__label">
            {t('outlinePage.screenwriting.episodeBudget.dualClimaxTitle')}
          </span>
          <SegmentedControl
            size="sm"
            aria-label={t('outlinePage.screenwriting.episodeBudget.dualClimaxTitle')}
            value={existingPoint?.dualClimaxInChapterMode ?? 'split_beats'}
            onChange={(mode: DualClimaxInChapterMode) =>
              commitPatch({ dualClimaxInChapterMode: mode })
            }
            options={DUAL_CLIMAX_IN_CHAPTER_MODES.map((mode) => ({
              value: mode,
              disabled: locked,
              label: t(`outlinePage.screenwriting.episodeBudget.dualClimax_${mode}`),
              testId: `${testIdPrefix}-dual-${mode}`,
            }))}
          />
          <Switch
            checked={existingPoint?.expandWordBudget === true}
            disabled={locked}
            data-testid={`${testIdPrefix}-expand-budget`}
            label={t('outlinePage.screenwriting.episodeBudget.expandWordBudgetLabel')}
            onChange={(_, d) => commitPatch({ expandWordBudget: d.checked })}
          />
        </div>
      )}
    </div>
  );
});
