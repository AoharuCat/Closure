import { memo, useEffect, useId, useState } from 'react';
import {
  CREATIVE_PHILOSOPHY_ARCHETYPES,
  type CanonicalCreativePhilosophyArchetype,
} from '@closure/shared-contracts';
import { Badge, Button, Input, ToggleButton } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';

export const MAX_SEGMENT_LENS_ARCHETYPES = 3;

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface PhilosophyLensOverrideRowProps {
  activeLens: readonly CanonicalCreativePhilosophyArchetype[];
  lensShiftReason: string;
  locked: boolean;
  testIdPrefix: string;
  i18nPrefix: 'outlinePage.screenwriting.boxScript' | 'outlinePage.screenwriting.episodeBudget';
  resetKey?: string;
  onToggleArchetype: (arch: CanonicalCreativePhilosophyArchetype) => void;
  onClearLens: () => void;
  onReasonChange: (value: string) => void;
  onReasonBlur: (value: string) => void;
  t: Translate;
}

/**
 * Silent-by-Default multi-scale `activePhilosophyLens` + `lensShiftReason` override control
 * shared by Phase/Unit (`PhaseBoxScriptBudgetSection`) and Episode (`EpisodeDramaticBudgetSection`).
 */
export const PhilosophyLensOverrideRow = memo(function PhilosophyLensOverrideRow({
  activeLens,
  lensShiftReason,
  locked,
  testIdPrefix,
  i18nPrefix,
  resetKey,
  onToggleArchetype,
  onClearLens,
  onReasonChange,
  onReasonBlur,
  t,
}: PhilosophyLensOverrideRowProps) {
  const [open, setOpen] = useState(false);
  const localId = useId();

  useEffect(() => {
    setOpen(false);
  }, [resetKey]);

  const hasOverride = activeLens.length > 0;
  const showReasonField = hasOverride || lensShiftReason.length > 0;

  return (
    <div className="outline-lens-override" data-testid={testIdPrefix}>
      <div className="outline-lens-override__head">
        <span className="outline-pane-label">{t(`${i18nPrefix}.lensLabel`)}</span>
        <div className="outline-lens-override__head-right">
          {!hasOverride ? (
            <span
              className="outline-lens-override__inherited"
              data-testid={`${testIdPrefix}-inherited`}
            >
              {t(`${i18nPrefix}.lensInherited`)}
            </span>
          ) : !open ? (
            <Badge
              size="small"
              appearance="tint"
              color="brand"
              data-testid={`${testIdPrefix}-summary`}
            >
              {activeLens.map((a) => t(`overview.philosophy.archetype_${a}`)).join(' · ')}
            </Badge>
          ) : null}
          <Button
            size="small"
            appearance="subtle"
            aria-expanded={open}
            aria-controls={open ? `${localId}-body` : undefined}
            data-testid={`${testIdPrefix}-toggle`}
            onClick={() => setOpen((prev) => !prev)}
          >
            {open ? t(`${i18nPrefix}.lensCollapseBtn`) : t(`${i18nPrefix}.lensOverrideBtn`)}
          </Button>
        </div>
      </div>

      <SpringCollapse open={open} id={`${localId}-body`} className="outline-collapse-motion">
        <div className="outline-lens-override__body">
          <div className="outline-lens-override__meta">
            <span className="outline-box-script-counter">
              {t(`${i18nPrefix}.lensCountHint`, {
                count: activeLens.length,
                max: MAX_SEGMENT_LENS_ARCHETYPES,
              })}
            </span>
            {(hasOverride || lensShiftReason.trim().length > 0) && !locked && (
              <Button
                size="small"
                appearance="subtle"
                data-testid={`${testIdPrefix}-clear`}
                onClick={onClearLens}
              >
                {t(`${i18nPrefix}.lensClearBtn`)}
              </Button>
            )}
          </div>

          <div
            className="outline-lens-override__chips"
            role="group"
            aria-label={t(`${i18nPrefix}.lensLabel`)}
          >
            {CREATIVE_PHILOSOPHY_ARCHETYPES.map((arch) => {
              const active = activeLens.includes(arch);
              const limitReached = !active && activeLens.length >= MAX_SEGMENT_LENS_ARCHETYPES;
              return (
                <ToggleButton
                  key={arch}
                  size="small"
                  checked={active}
                  appearance={active ? 'primary' : 'subtle'}
                  disabled={locked || limitReached}
                  data-testid={`${testIdPrefix}-${arch}`}
                  title={t(`overview.philosophy.archetype_${arch}_desc`)}
                  onClick={() => onToggleArchetype(arch)}
                >
                  {t(`overview.philosophy.archetype_${arch}`)}
                </ToggleButton>
              );
            })}
          </div>

          {showReasonField && (
            <div className="outline-pane-field">
              <label className="outline-pane-label" htmlFor={`${localId}-reason`}>
                {t(`${i18nPrefix}.lensShiftReasonLabel`)}
              </label>
              <Input
                id={`${localId}-reason`}
                size="small"
                maxLength={300}
                readOnly={locked}
                data-testid={`${testIdPrefix}-reason`}
                value={lensShiftReason}
                placeholder={t(`${i18nPrefix}.lensShiftReasonPlaceholder`)}
                onChange={(e) => onReasonChange(e.target.value)}
                onBlur={(e) => onReasonBlur(e.target.value)}
              />
            </div>
          )}
        </div>
      </SpringCollapse>
    </div>
  );
});
