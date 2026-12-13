import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  normalizeCreativePhilosophyArchetypes,
  type BoxScriptBudget,
  type CanonicalCreativePhilosophyArchetype,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import {
  MAX_SEGMENT_LENS_ARCHETYPES,
  PhilosophyLensOverrideRow,
} from './PhilosophyLensOverrideRow';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const MAX_HEAVY_FOCUS_SCENES = 4;
const MIN_CAST_CAPACITY = 1;
const MAX_CAST_CAPACITY = 30;

export interface BoxScriptSceneOption {
  id: string;
  title: string;
}

export interface PhaseBoxScriptBudgetSectionProps {
  scope: 'phase' | 'unit';
  budget: BoxScriptBudget | undefined;
  estimatedChapters?: number;
  sceneOptions?: ReadonlyArray<BoxScriptSceneOption>;
  locked: boolean;
  onChangeBudget: (next: BoxScriptBudget | undefined) => void;
  t: Translate;
}

type BoxScriptTextKey =
  | 'volumePhilosophyMix'
  | 'lensShiftReason'
  | 'dipBeforeRise'
  | 'functionalSummaryNotes'
  | 'characterCausalBridges';

function cleanStr(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Preserve raw text (spaces/newlines) while typing; omit only empty strings. */
function buildLiveBoxScriptBudget(raw: BoxScriptBudget): BoxScriptBudget | undefined {
  const activePhilosophyLens = normalizeCreativePhilosophyArchetypes(
    raw.activePhilosophyLens,
  ).slice(0, MAX_SEGMENT_LENS_ARCHETYPES);
  const heavyFocusSceneIds = Array.isArray(raw.heavyFocusSceneIds)
    ? [...new Set(raw.heavyFocusSceneIds.map((id) => id.trim()).filter(Boolean))].slice(
        0,
        MAX_HEAVY_FOCUS_SCENES,
      )
    : [];
  const castCapacityMax =
    typeof raw.castCapacityMax === 'number' && Number.isFinite(raw.castCapacityMax)
      ? Math.min(MAX_CAST_CAPACITY, Math.max(MIN_CAST_CAPACITY, Math.floor(raw.castCapacityMax)))
      : undefined;

  const next: BoxScriptBudget = {
    ...(raw.volumePhilosophyMix ? { volumePhilosophyMix: raw.volumePhilosophyMix } : {}),
    ...(activePhilosophyLens.length > 0 ? { activePhilosophyLens } : {}),
    ...(raw.lensShiftReason ? { lensShiftReason: raw.lensShiftReason } : {}),
    ...(raw.dipBeforeRise ? { dipBeforeRise: raw.dipBeforeRise } : {}),
    ...(heavyFocusSceneIds.length > 0 ? { heavyFocusSceneIds } : {}),
    ...(raw.functionalSummaryNotes ? { functionalSummaryNotes: raw.functionalSummaryNotes } : {}),
    ...(raw.characterCausalBridges ? { characterCausalBridges: raw.characterCausalBridges } : {}),
    ...(castCapacityMax !== undefined ? { castCapacityMax } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Normalize a partial BoxScriptBudget, returning `undefined` when all fields are empty. */
export function normalizeBoxScriptBudget(
  raw: BoxScriptBudget | undefined,
): BoxScriptBudget | undefined {
  if (!raw) return undefined;
  const volumePhilosophyMix = cleanStr(raw.volumePhilosophyMix);
  const activePhilosophyLens = normalizeCreativePhilosophyArchetypes(
    raw.activePhilosophyLens,
  ).slice(0, MAX_SEGMENT_LENS_ARCHETYPES);
  const lensShiftReason = cleanStr(raw.lensShiftReason)?.slice(0, 300);
  const dipBeforeRise = cleanStr(raw.dipBeforeRise);
  const functionalSummaryNotes = cleanStr(raw.functionalSummaryNotes);
  const characterCausalBridges = cleanStr(raw.characterCausalBridges);
  const heavyFocusSceneIds = Array.isArray(raw.heavyFocusSceneIds)
    ? [...new Set(raw.heavyFocusSceneIds.map((id) => id.trim()).filter(Boolean))].slice(
        0,
        MAX_HEAVY_FOCUS_SCENES,
      )
    : [];
  const castCapacityMax =
    typeof raw.castCapacityMax === 'number' && Number.isFinite(raw.castCapacityMax)
      ? Math.min(MAX_CAST_CAPACITY, Math.max(MIN_CAST_CAPACITY, Math.floor(raw.castCapacityMax)))
      : undefined;

  const next: BoxScriptBudget = {
    ...(volumePhilosophyMix ? { volumePhilosophyMix } : {}),
    ...(activePhilosophyLens.length > 0 ? { activePhilosophyLens } : {}),
    ...(lensShiftReason ? { lensShiftReason } : {}),
    ...(dipBeforeRise ? { dipBeforeRise } : {}),
    ...(heavyFocusSceneIds.length > 0 ? { heavyFocusSceneIds } : {}),
    ...(functionalSummaryNotes ? { functionalSummaryNotes } : {}),
    ...(characterCausalBridges ? { characterCausalBridges } : {}),
    ...(castCapacityMax !== undefined ? { castCapacityMax } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Count how many distinct fields are populated on a BoxScriptBudget. */
export function countFilledBoxScriptBudgetFields(budget: BoxScriptBudget | undefined): number {
  if (!budget) return 0;
  let count = 0;
  if (cleanStr(budget.volumePhilosophyMix)) count += 1;
  if (normalizeCreativePhilosophyArchetypes(budget.activePhilosophyLens).length > 0) count += 1;
  if (cleanStr(budget.lensShiftReason)) count += 1;
  if (cleanStr(budget.dipBeforeRise)) count += 1;
  if (Array.isArray(budget.heavyFocusSceneIds) && budget.heavyFocusSceneIds.length > 0) count += 1;
  if (cleanStr(budget.functionalSummaryNotes)) count += 1;
  if (cleanStr(budget.characterCausalBridges)) count += 1;
  if (typeof budget.castCapacityMax === 'number' && Number.isFinite(budget.castCapacityMax))
    count += 1;
  return count;
}

/**
 * Wave 19C: Collapsible Box-Script & Pacing Budget editor shared by `PhaseDetailPane`
 * (Volume/Phase) and `StoryUnitInspectorPane` (StoryUnit). Silent-by-default: collapsed
 * initially, showing a subtle count badge only when at least one field is populated.
 */
export const PhaseBoxScriptBudgetSection = memo(function PhaseBoxScriptBudgetSection({
  scope,
  budget,
  estimatedChapters,
  sceneOptions = [],
  locked,
  onChangeBudget,
  t,
}: PhaseBoxScriptBudgetSectionProps) {
  const [expanded, setExpanded] = useState(false);
  const [manualSceneDraft, setManualSceneDraft] = useState('');
  const [rawTextDraft, setRawTextDraft] = useState<Partial<Record<BoxScriptTextKey, string>>>({});
  const activeTextKeyRef = useRef<BoxScriptTextKey | null>(null);
  const baseId = useId();
  const fieldId = (name: string) => `${baseId}-${name}`;

  useEffect(() => {
    if (activeTextKeyRef.current === null) {
      setRawTextDraft({});
    }
  }, [budget]);

  const current = budget ?? {};
  const activeLens = useMemo(
    () => normalizeCreativePhilosophyArchetypes(current.activePhilosophyLens),
    [current.activePhilosophyLens],
  );
  const heavyIds = current.heavyFocusSceneIds ?? [];
  const filledCount = countFilledBoxScriptBudgetFields(budget);

  const sceneTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of sceneOptions) {
      map.set(item.id, item.title);
    }
    return map;
  }, [sceneOptions]);

  const selectableScenes = useMemo(
    () => sceneOptions.filter((item) => !heavyIds.includes(item.id)),
    [sceneOptions, heavyIds],
  );

  const mergedWithDraft = (patch: Partial<BoxScriptBudget>): BoxScriptBudget => ({
    ...current,
    ...rawTextDraft,
    ...patch,
  });

  const patchBudget = (patch: Partial<BoxScriptBudget>) => {
    if (locked) return;
    onChangeBudget(normalizeBoxScriptBudget(mergedWithDraft(patch)));
  };

  const handleTextChange = (key: BoxScriptTextKey, value: string) => {
    if (locked) return;
    activeTextKeyRef.current = key;
    setRawTextDraft((prev) => ({ ...prev, [key]: value }));
    onChangeBudget(buildLiveBoxScriptBudget(mergedWithDraft({ [key]: value })));
  };

  const handleTextBlur = (key: BoxScriptTextKey, value: string) => {
    if (activeTextKeyRef.current === key) activeTextKeyRef.current = null;
    setRawTextDraft((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (locked) return;
    onChangeBudget(normalizeBoxScriptBudget(mergedWithDraft({ [key]: value })));
  };

  const textValueOf = (key: BoxScriptTextKey): string => rawTextDraft[key] ?? current[key] ?? '';

  const handleAddHeavyScene = (rawId: string) => {
    if (locked) return;
    const clean = rawId.trim();
    if (!clean || heavyIds.includes(clean) || heavyIds.length >= MAX_HEAVY_FOCUS_SCENES) return;
    patchBudget({ heavyFocusSceneIds: [...heavyIds, clean] });
  };

  const handleRemoveHeavyScene = (targetId: string) => {
    if (locked) return;
    const next = heavyIds.filter((id) => id !== targetId);
    patchBudget({ heavyFocusSceneIds: next.length > 0 ? next : undefined });
  };

  const handleToggleLens = (arch: CanonicalCreativePhilosophyArchetype) => {
    if (locked) return;
    const exists = activeLens.includes(arch);
    if (!exists && activeLens.length >= MAX_SEGMENT_LENS_ARCHETYPES) return;
    const next = exists ? activeLens.filter((item) => item !== arch) : [...activeLens, arch];
    patchBudget({ activePhilosophyLens: next.length > 0 ? next : undefined });
  };

  const handleClearLens = () => {
    if (locked) return;
    setRawTextDraft((prev) => {
      if (!('lensShiftReason' in prev)) return prev;
      const next = { ...prev };
      delete next.lensShiftReason;
      return next;
    });
    patchBudget({ activePhilosophyLens: undefined, lensShiftReason: undefined });
  };

  const titleKey =
    scope === 'phase'
      ? 'outlinePage.screenwriting.boxScript.phaseTitle'
      : 'outlinePage.screenwriting.boxScript.unitTitle';

  return (
    <div className="outline-box-script-block" data-testid={`box-script-budget-${scope}`}>
      <div className="outline-box-script-head">
        <div className="outline-box-script-head__left">
          <FluentIcon name="book" width={14} height={14} />
          <span className="outline-box-script-title">{t(titleKey)}</span>
          {filledCount > 0 && (
            <Badge
              size="small"
              appearance="tint"
              color="informative"
              data-testid={`box-script-filled-badge-${scope}`}
            >
              {t('outlinePage.screenwriting.boxScript.filledBadge', { count: filledCount })}
            </Badge>
          )}
        </div>
        <Button
          size="small"
          appearance="subtle"
          icon={
            <FluentIcon
              name="chevronDown"
              className={`outline-collapse-chevron-down${expanded ? ' is-open' : ''}`}
            />
          }
          iconPosition="after"
          aria-expanded={expanded}
          aria-controls={expanded ? fieldId('body') : undefined}
          data-testid={`box-script-toggle-${scope}`}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? t('outlinePage.screenwriting.boxScript.collapse')
            : t('outlinePage.screenwriting.boxScript.expand')}
        </Button>
      </div>

      <SpringCollapse open={expanded} id={fieldId('body')} className="outline-collapse-motion">
        <div className="outline-box-script-body" data-testid={`box-script-body-${scope}`}>
          {scope === 'phase' && typeof estimatedChapters === 'number' && estimatedChapters > 0 && (
            <p className="outline-box-script-ref">
              {t('outlinePage.screenwriting.boxScript.chapterRef', { chapters: estimatedChapters })}
            </p>
          )}

          <PhilosophyLensOverrideRow
            activeLens={activeLens}
            lensShiftReason={textValueOf('lensShiftReason')}
            locked={locked}
            testIdPrefix={`box-script-lens-${scope}`}
            i18nPrefix="outlinePage.screenwriting.boxScript"
            resetKey={scope}
            onToggleArchetype={handleToggleLens}
            onClearLens={handleClearLens}
            onReasonChange={(val) => handleTextChange('lensShiftReason', val)}
            onReasonBlur={(val) => handleTextBlur('lensShiftReason', val)}
            t={t}
          />

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={fieldId('philosophy-mix')}>
              {t('outlinePage.screenwriting.boxScript.volumePhilosophyMixLabel')}
            </label>
            <AutoGrowTextarea
              id={fieldId('philosophy-mix')}
              size="small"
              rows={2}
              maxLength={800}
              readOnly={locked}
              textareaClassName="outline-pane-textarea"
              data-testid={`box-script-philosophy-${scope}`}
              value={textValueOf('volumePhilosophyMix')}
              placeholder={t('outlinePage.screenwriting.boxScript.volumePhilosophyMixPlaceholder')}
              onChange={(e) => handleTextChange('volumePhilosophyMix', e.target.value)}
              onBlur={(e) => handleTextBlur('volumePhilosophyMix', e.target.value)}
            />
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={fieldId('dip-before-rise')}>
              {t('outlinePage.screenwriting.boxScript.dipBeforeRiseLabel')}
            </label>
            <AutoGrowTextarea
              id={fieldId('dip-before-rise')}
              size="small"
              rows={2}
              maxLength={800}
              readOnly={locked}
              textareaClassName="outline-pane-textarea"
              data-testid={`box-script-dip-${scope}`}
              value={textValueOf('dipBeforeRise')}
              placeholder={t('outlinePage.screenwriting.boxScript.dipBeforeRisePlaceholder')}
              onChange={(e) => handleTextChange('dipBeforeRise', e.target.value)}
              onBlur={(e) => handleTextBlur('dipBeforeRise', e.target.value)}
            />
          </div>

          <div className="outline-pane-field">
            <div className="outline-box-script-field-head">
              <label className="outline-pane-label" htmlFor={fieldId('heavy-scenes')}>
                {t('outlinePage.screenwriting.boxScript.heavyFocusScenesLabel')}
              </label>
              <span className="outline-box-script-counter">
                {t('outlinePage.screenwriting.boxScript.heavyFocusScenesLimit', {
                  count: heavyIds.length,
                  max: MAX_HEAVY_FOCUS_SCENES,
                })}
              </span>
            </div>
            {heavyIds.length > 0 ? (
              <div
                className="outline-box-script-chips"
                data-testid={`box-script-heavy-list-${scope}`}
              >
                {heavyIds.map((sceneId) => {
                  const label = sceneTitleById.get(sceneId) ?? sceneId;
                  return (
                    <span
                      key={sceneId}
                      className="outline-box-script-chip"
                      data-heavy-scene-id={sceneId}
                    >
                      <span className="outline-box-script-chip__label">{label}</span>
                      {!locked && (
                        <Button
                          appearance="subtle"
                          size="small"
                          className="outline-box-script-chip__remove"
                          icon={<FluentIcon name="close" />}
                          aria-label={t(
                            'outlinePage.screenwriting.boxScript.heavyFocusScenesRemoveAria',
                            {
                              name: label,
                            },
                          )}
                          onClick={() => handleRemoveHeavyScene(sceneId)}
                        />
                      )}
                    </span>
                  );
                })}
              </div>
            ) : (
              <p className="outline-pane-empty">
                {t('outlinePage.screenwriting.boxScript.heavyFocusScenesEmpty')}
              </p>
            )}
            {!locked &&
              heavyIds.length < MAX_HEAVY_FOCUS_SCENES &&
              (selectableScenes.length > 0 ? (
                <Select
                  id={fieldId('heavy-scenes')}
                  size="small"
                  data-testid={`box-script-heavy-select-${scope}`}
                  aria-label={t(
                    'outlinePage.screenwriting.boxScript.heavyFocusScenesAddPlaceholder',
                  )}
                  value=""
                  onChange={(e) => {
                    if (e.target.value) handleAddHeavyScene(e.target.value);
                  }}
                >
                  <option value="">
                    {t('outlinePage.screenwriting.boxScript.heavyFocusScenesAddPlaceholder')}
                  </option>
                  {selectableScenes.map((scene) => (
                    <option key={scene.id} value={scene.id}>
                      {scene.title}
                    </option>
                  ))}
                </Select>
              ) : (
                <div className="outline-box-script-manual-row">
                  <Input
                    id={fieldId('heavy-scenes')}
                    size="small"
                    className="outline-box-script-manual-input"
                    data-testid={`box-script-heavy-input-${scope}`}
                    value={manualSceneDraft}
                    placeholder={t(
                      'outlinePage.screenwriting.boxScript.heavyFocusScenesManualPlaceholder',
                    )}
                    onChange={(e) => setManualSceneDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddHeavyScene(manualSceneDraft);
                        setManualSceneDraft('');
                      }
                    }}
                  />
                  <Button
                    size="small"
                    appearance="secondary"
                    data-testid={`box-script-heavy-add-${scope}`}
                    disabled={!manualSceneDraft.trim()}
                    onClick={() => {
                      handleAddHeavyScene(manualSceneDraft);
                      setManualSceneDraft('');
                    }}
                  >
                    {t('outlinePage.screenwriting.boxScript.heavyFocusScenesAddBtn')}
                  </Button>
                </div>
              ))}
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={fieldId('summary-notes')}>
              {t('outlinePage.screenwriting.boxScript.functionalSummaryNotesLabel')}
            </label>
            <AutoGrowTextarea
              id={fieldId('summary-notes')}
              size="small"
              rows={2}
              maxLength={1000}
              readOnly={locked}
              textareaClassName="outline-pane-textarea"
              data-testid={`box-script-summary-notes-${scope}`}
              value={textValueOf('functionalSummaryNotes')}
              placeholder={t(
                'outlinePage.screenwriting.boxScript.functionalSummaryNotesPlaceholder',
              )}
              onChange={(e) => handleTextChange('functionalSummaryNotes', e.target.value)}
              onBlur={(e) => handleTextBlur('functionalSummaryNotes', e.target.value)}
            />
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={fieldId('causal-bridges')}>
              {t('outlinePage.screenwriting.boxScript.characterCausalBridgesLabel')}
            </label>
            <AutoGrowTextarea
              id={fieldId('causal-bridges')}
              size="small"
              rows={2}
              maxLength={1000}
              readOnly={locked}
              textareaClassName="outline-pane-textarea"
              data-testid={`box-script-causal-bridges-${scope}`}
              value={textValueOf('characterCausalBridges')}
              placeholder={t(
                'outlinePage.screenwriting.boxScript.characterCausalBridgesPlaceholder',
              )}
              onChange={(e) => handleTextChange('characterCausalBridges', e.target.value)}
              onBlur={(e) => handleTextBlur('characterCausalBridges', e.target.value)}
            />
          </div>

          <div className="outline-pane-field outline-pane-field--narrow">
            <label className="outline-pane-label" htmlFor={fieldId('cast-cap')}>
              {t('outlinePage.screenwriting.boxScript.castCapacityMaxLabel')}
            </label>
            <Input
              id={fieldId('cast-cap')}
              size="small"
              type="number"
              min={MIN_CAST_CAPACITY}
              max={MAX_CAST_CAPACITY}
              step={1}
              readOnly={locked}
              data-testid={`box-script-cast-cap-${scope}`}
              placeholder={t('outlinePage.screenwriting.boxScript.castCapacityMaxPlaceholder')}
              contentAfter={
                <span className="outline-story-unit-eps-unit">
                  {t('outlinePage.screenwriting.boxScript.castCapacityMaxUnit')}
                </span>
              }
              value={current.castCapacityMax === undefined ? '' : String(current.castCapacityMax)}
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (!raw) {
                  patchBudget({ castCapacityMax: undefined });
                  return;
                }
                const parsed = Number(raw);
                if (!Number.isFinite(parsed)) return;
                patchBudget({
                  castCapacityMax: Math.min(
                    MAX_CAST_CAPACITY,
                    Math.max(MIN_CAST_CAPACITY, Math.floor(parsed)),
                  ),
                });
              }}
            />
          </div>
        </div>
      </SpringCollapse>
    </div>
  );
});
