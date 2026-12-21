import { useMemo } from 'react';
import {
  CHARACTER_DESIGN_SCHOOL_IDS,
  recommendCharacterDesignSchools,
  type CharacterDesignSchoolId,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, ToggleButton } from '../../shared/components/fluent';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { MAX_CHARACTER_DESIGN_SCHOOLS } from './creativePhilosophyModel';
import './characterDesignSchoolPicker.css';

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

interface CharacterSchoolKeyBundle {
  readonly name: string;
  readonly ref: string;
  readonly focus: string;
  readonly ops: string;
}

export const CHARACTER_SCHOOL_I18N_KEYS: Readonly<
  Record<CharacterDesignSchoolId, CharacterSchoolKeyBundle>
> = {
  daily_bond_charm: {
    name: 'overview.philosophy.charSchool.daily_bond_charm_name',
    ref: 'overview.philosophy.charSchool.daily_bond_charm_ref',
    focus: 'overview.philosophy.charSchool.daily_bond_charm_focus',
    ops: 'overview.philosophy.charSchool.daily_bond_charm_ops',
  },
  mythic_curse_bond: {
    name: 'overview.philosophy.charSchool.mythic_curse_bond_name',
    ref: 'overview.philosophy.charSchool.mythic_curse_bond_ref',
    focus: 'overview.philosophy.charSchool.mythic_curse_bond_focus',
    ops: 'overview.philosophy.charSchool.mythic_curse_bond_ops',
  },
  structural_wound_dossier: {
    name: 'overview.philosophy.charSchool.structural_wound_dossier_name',
    ref: 'overview.philosophy.charSchool.structural_wound_dossier_ref',
    focus: 'overview.philosophy.charSchool.structural_wound_dossier_focus',
    ops: 'overview.philosophy.charSchool.structural_wound_dossier_ops',
  },
  catharsis_contrast_stage: {
    name: 'overview.philosophy.charSchool.catharsis_contrast_stage_name',
    ref: 'overview.philosophy.charSchool.catharsis_contrast_stage_ref',
    focus: 'overview.philosophy.charSchool.catharsis_contrast_stage_focus',
    ops: 'overview.philosophy.charSchool.catharsis_contrast_stage_ops',
  },
  toxic_defense_surgery: {
    name: 'overview.philosophy.charSchool.toxic_defense_surgery_name',
    ref: 'overview.philosophy.charSchool.toxic_defense_surgery_ref',
    focus: 'overview.philosophy.charSchool.toxic_defense_surgery_focus',
    ops: 'overview.philosophy.charSchool.toxic_defense_surgery_ops',
  },
  classic_dramatic_web: {
    name: 'overview.philosophy.charSchool.classic_dramatic_web_name',
    ref: 'overview.philosophy.charSchool.classic_dramatic_web_ref',
    focus: 'overview.philosophy.charSchool.classic_dramatic_web_focus',
    ops: 'overview.philosophy.charSchool.classic_dramatic_web_ops',
  },
};

function sameSchoolOrder(
  a: readonly CharacterDesignSchoolId[],
  b: readonly CharacterDesignSchoolId[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface CharacterDesignSchoolPickerProps {
  selectedSchools: readonly CharacterDesignSchoolId[];
  genre?: string;
  genreTags?: readonly string[];
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  onChange: (next: CharacterDesignSchoolId[] | undefined) => void;
  t: TranslateFn;
}

export function CharacterDesignSchoolPicker({
  selectedSchools,
  genre,
  genreTags,
  isSandboxShowcase,
  resolvedLocale,
  onChange,
  t,
}: CharacterDesignSchoolPickerProps) {
  const recommended = useMemo(
    () => recommendCharacterDesignSchools({ genre, genreTags }),
    [genre, genreTags],
  );
  const recommendedSet = useMemo(() => new Set(recommended), [recommended]);
  const showApplyRecommended =
    !isSandboxShowcase && recommended.length > 0 && !sameSchoolOrder(selectedSchools, recommended);

  const handleToggle = (schoolId: CharacterDesignSchoolId) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const existingIdx = selectedSchools.indexOf(schoolId);
    if (existingIdx >= 0) {
      const next = selectedSchools.filter((id) => id !== schoolId);
      onChange(next.length > 0 ? next : undefined);
      return;
    }
    if (selectedSchools.length >= MAX_CHARACTER_DESIGN_SCHOOLS) return;
    onChange([...selectedSchools, schoolId]);
  };

  const handleApplyRecommended = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    onChange(recommended.length > 0 ? [...recommended] : undefined);
  };

  const handleClear = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    onChange(undefined);
  };

  return (
    <div className="overview-philosophy__block" data-testid="philosophy-char-school-picker">
      <div className="overview-philosophy__label-row">
        <span className="overview-contract-label">{t('overview.philosophy.charSchool.label')}</span>
        <div className="char-school-picker__head-actions">
          <span className="char-school-picker__count" data-testid="philosophy-char-school-count">
            {t('overview.philosophy.charSchool.countHint', {
              count: selectedSchools.length,
              max: MAX_CHARACTER_DESIGN_SCHOOLS,
            })}
          </span>
          {showApplyRecommended && (
            <Button
              size="small"
              appearance="subtle"
              data-testid="philosophy-char-school-apply-recommended"
              icon={<FluentIcon name="sparkle" />}
              onClick={handleApplyRecommended}
            >
              {t('overview.philosophy.charSchool.applyRecommendedBtn')}
            </Button>
          )}
          {selectedSchools.length > 0 && !isSandboxShowcase && (
            <Button
              size="small"
              appearance="subtle"
              data-testid="philosophy-char-school-clear"
              onClick={handleClear}
            >
              {t('overview.philosophy.charSchool.clearBtn')}
            </Button>
          )}
        </div>
      </div>

      <div
        className="char-school-picker__grid"
        role="group"
        aria-label={t('overview.philosophy.charSchool.label')}
      >
        {CHARACTER_DESIGN_SCHOOL_IDS.map((schoolId) => {
          const keys = CHARACTER_SCHOOL_I18N_KEYS[schoolId];
          const selectedIdx = selectedSchools.indexOf(schoolId);
          const isSelected = selectedIdx >= 0;
          const isPrimary = selectedIdx === 0;
          const isSecondary = selectedIdx === 1;
          const isRecommended = !isSelected && recommendedSet.has(schoolId);
          const limitReached =
            !isSelected && selectedSchools.length >= MAX_CHARACTER_DESIGN_SCHOOLS;
          const refText = t(keys.ref);

          return (
            <ToggleButton
              key={schoolId}
              size="small"
              checked={isSelected}
              appearance={isSelected ? 'primary' : 'outline'}
              disabled={isSandboxShowcase || limitReached}
              className="char-school-card"
              data-testid={`philosophy-char-school-${schoolId}`}
              data-school-role={isPrimary ? 'primary' : isSecondary ? 'secondary' : undefined}
              onClick={() => handleToggle(schoolId)}
            >
              <span className="char-school-card__inner">
                <span className="char-school-card__head">
                  <span className="char-school-card__title">{t(keys.name)}</span>
                  {isPrimary ? (
                    <Badge
                      size="small"
                      shape="rounded"
                      appearance="tint"
                      color="brand"
                      className="char-school-card__badge"
                    >
                      {t('overview.philosophy.charSchool.primaryBadge')}
                    </Badge>
                  ) : isSecondary ? (
                    <Badge
                      size="small"
                      shape="rounded"
                      appearance="tint"
                      color="informative"
                      className="char-school-card__badge"
                    >
                      {t('overview.philosophy.charSchool.secondaryBadge')}
                    </Badge>
                  ) : isRecommended ? (
                    <Badge
                      size="small"
                      shape="rounded"
                      appearance="outline"
                      color="subtle"
                      className="char-school-card__badge"
                    >
                      {t('overview.philosophy.charSchool.recommendedBadge')}
                    </Badge>
                  ) : null}
                </span>
                <span className="char-school-card__focus">{t(keys.focus)}</span>
                <span className="char-school-card__ref">
                  {t('overview.philosophy.charSchool.refPrefix', { ref: refText })}
                </span>
              </span>
            </ToggleButton>
          );
        })}
      </div>

      <p className="overview-philosophy__hint">{t('overview.philosophy.charSchool.hint')}</p>

      {selectedSchools.length > 0 && (
        <div className="overview-philosophy__ops-box" data-testid="philosophy-char-school-ops">
          <span className="overview-philosophy__ops-title">
            {t('overview.philosophy.charSchool.opsLabel')}
          </span>
          <ul className="overview-philosophy__ops-list">
            {selectedSchools.map((schoolId, idx) => {
              const keys = CHARACTER_SCHOOL_I18N_KEYS[schoolId];
              const roleBadge =
                idx === 0
                  ? t('overview.philosophy.charSchool.primaryBadge')
                  : t('overview.philosophy.charSchool.secondaryBadge');
              return (
                <li key={schoolId} data-testid={`philosophy-char-school-ops-${schoolId}`}>
                  <span className="char-school-picker__ops-label">{`${roleBadge} · `}</span>
                  {t(keys.ops)}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
