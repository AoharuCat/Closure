import { useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  CREATIVE_PHILOSOPHY_ARCHETYPES,
  RELATION_ADVANCE_CAP_LABELS,
  RELATION_ADVANCE_CAP_VALUES,
  type CanonicalCreativePhilosophyArchetype,
  type RelationAdvanceCap,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Select,
  ToggleButton,
} from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { MAX_SCENE_LENS_ARCHETYPES } from './sceneCraftBlueprintModel';
import { TwistFairnessCard } from './TwistFairnessCard';
import type { TwistFairnessAudit } from './twistFairnessModel';
import type { Translate } from './sceneDetailHelpers';

export function SceneCraftRelationCapGroup({
  cap,
  note,
  isSandboxShowcase,
  twistAudit,
  onBindDisguiser,
  onChangeCap,
  onChangeNote,
  onBlurNote,
  swallowEscape,
  fieldId,
  t,
}: {
  cap: RelationAdvanceCap | '';
  note: string;
  isSandboxShowcase: boolean;
  twistAudit?: TwistFairnessAudit;
  onBindDisguiser?: (characterId: string) => void;
  onChangeCap: (raw: string) => void;
  onChangeNote: (val: string) => void;
  onBlurNote: () => void;
  swallowEscape: (e: ReactKeyboardEvent) => void;
  fieldId: (name: string) => string;
  t: Translate;
}) {
  const [twistOpen, setTwistOpen] = useState(false);

  return (
    <>
      <div className="scene-detail-pane__field" data-testid="scene-craft-relation-cap">
        <label className="scene-detail-pane__label" htmlFor={fieldId('craft-relation-cap')}>
          {t('sceneDetail.craft.relationAdvanceCapLabel') ===
          'sceneDetail.craft.relationAdvanceCapLabel'
            ? '关系推进阀门'
            : t('sceneDetail.craft.relationAdvanceCapLabel')}
        </label>
        <Select
          id={fieldId('craft-relation-cap')}
          size="small"
          data-field="craft-relationAdvanceCap"
          disabled={isSandboxShowcase}
          value={cap}
          onChange={(e) => onChangeCap(e.target.value)}
        >
          <option value="">{t('sceneDetail.unset')}</option>
          {RELATION_ADVANCE_CAP_VALUES.map((val) => (
            <option key={val} value={val}>
              {RELATION_ADVANCE_CAP_LABELS[val]}
            </option>
          ))}
        </Select>
        {cap && (
          <Input
            id={fieldId('craft-relation-cap-note')}
            size="small"
            maxLength={400}
            data-field="craft-relationAdvanceCapNote"
            readOnly={isSandboxShowcase}
            value={note}
            placeholder={
              t('sceneDetail.craft.relationAdvanceCapNotePlaceholder') ===
              'sceneDetail.craft.relationAdvanceCapNotePlaceholder'
                ? '补充推进边界备注（可选）'
                : t('sceneDetail.craft.relationAdvanceCapNotePlaceholder')
            }
            onChange={(e) => onChangeNote(e.target.value)}
            onBlur={onBlurNote}
            onKeyDown={swallowEscape}
          />
        )}
      </div>
      {twistAudit?.isTwist && (
        <div className="scene-craft-group" data-craft-group="twistFairness">
          <Button
            appearance="subtle"
            size="small"
            className="scene-craft-group__trigger"
            aria-expanded={twistOpen}
            data-testid="scene-craft-toggle-twist"
            icon={
              <FluentIcon
                name="chevronDown"
                className={`scene-craft-group__chevron${twistOpen ? ' is-open' : ''}`}
              />
            }
            iconPosition="after"
            onClick={() => setTwistOpen((prev) => !prev)}
          >
            <span className="scene-craft-group__title">{t('sceneDetail.twistFairness.title')}</span>
          </Button>
          <SpringCollapse open={twistOpen}>
            <TwistFairnessCard
              audit={twistAudit}
              onBindDisguiser={onBindDisguiser}
              readOnly={isSandboxShowcase}
            />
          </SpringCollapse>
        </div>
      )}
    </>
  );
}

export function SceneCraftLensSection({
  localId,
  activeLens,
  lensOpen,
  isSandboxShowcase,
  onToggleOpen,
  onClearLens,
  onToggleLens,
  t,
}: {
  localId: string;
  activeLens: readonly CanonicalCreativePhilosophyArchetype[];
  lensOpen: boolean;
  isSandboxShowcase: boolean;
  onToggleOpen: () => void;
  onClearLens: () => void;
  onToggleLens: (arch: CanonicalCreativePhilosophyArchetype) => void;
  t: Translate;
}) {
  return (
    <div className="scene-craft-lens" data-testid="scene-craft-lens">
      <div className="scene-craft-lens__head">
        <span className="scene-detail-pane__label">{t('sceneDetail.craft.lensLabel')}</span>
        <div className="scene-craft-lens__head-right">
          {activeLens.length === 0 ? (
            <span className="scene-craft-lens__inherited" data-testid="scene-craft-lens-inherited">
              {t('sceneDetail.craft.lensInherited')}
            </span>
          ) : !lensOpen ? (
            <Badge
              size="small"
              appearance="tint"
              color="brand"
              data-testid="scene-craft-lens-summary"
            >
              {activeLens.map((a) => t(`overview.philosophy.archetype_${a}`)).join(' · ')}
            </Badge>
          ) : null}
          <Button
            size="small"
            appearance="subtle"
            aria-expanded={lensOpen}
            aria-controls={lensOpen ? `${localId}-lens` : undefined}
            data-testid="scene-craft-lens-toggle"
            onClick={onToggleOpen}
          >
            {lensOpen
              ? t('sceneDetail.craft.lensCollapseBtn')
              : t('sceneDetail.craft.lensOverrideBtn')}
          </Button>
        </div>
      </div>
      <SpringCollapse open={lensOpen} id={`${localId}-lens`}>
        <div className="scene-craft-lens__body">
          <div className="scene-craft-lens__meta">
            <span className="scene-craft-hint-note">
              {t('sceneDetail.craft.lensCountHint', {
                count: activeLens.length,
                max: MAX_SCENE_LENS_ARCHETYPES,
              })}
            </span>
            {activeLens.length > 0 && !isSandboxShowcase && (
              <Button
                size="small"
                appearance="subtle"
                data-testid="scene-craft-lens-clear"
                onClick={onClearLens}
              >
                {t('sceneDetail.craft.lensClearBtn')}
              </Button>
            )}
          </div>
          <div
            className="scene-craft-lens__chips"
            role="group"
            aria-label={t('sceneDetail.craft.lensLabel')}
          >
            {CREATIVE_PHILOSOPHY_ARCHETYPES.map((arch) => {
              const active = activeLens.includes(arch);
              const limitReached = !active && activeLens.length >= MAX_SCENE_LENS_ARCHETYPES;
              return (
                <ToggleButton
                  key={arch}
                  size="small"
                  checked={active}
                  appearance={active ? 'primary' : 'subtle'}
                  disabled={isSandboxShowcase || limitReached}
                  data-testid={`scene-craft-lens-${arch}`}
                  title={t(`overview.philosophy.archetype_${arch}_desc`)}
                  onClick={() => onToggleLens(arch)}
                >
                  {t(`overview.philosophy.archetype_${arch}`)}
                </ToggleButton>
              );
            })}
          </div>
        </div>
      </SpringCollapse>
    </div>
  );
}
