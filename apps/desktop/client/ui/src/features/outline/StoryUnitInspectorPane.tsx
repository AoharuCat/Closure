import {
  resolveSceneChapterIndices,
  resolveSceneEpisodeIds,
} from '@closure/shared-contracts/renderer';
import { useId, useMemo, useState } from 'react';
import {
  CAPABILITY_SOLUTION_SOURCE_VOCAB,
  CONFLICT_CATEGORY_VOCAB,
  FUNCTIONAL_CHARACTER_ROLE_VOCAB,
  INFO_SOLUTION_SOURCE_VOCAB,
  normalizeStoryUnitSixSteps,
  OBSTACLE_CATEGORY_VOCAB,
  PLOT_LINE_FUNCTION_VOCAB,
  PLOT_MODE_VOCAB,
  SOLUTION_SOURCE_VOCAB,
  type EpisodeOutline,
  type ResolvedStoryUnit,
  type StoryUnit,
  type StoryUnitAntiBlockLock,
  type StoryUnitAntiDeflationRenewal,
  type StoryUnitFunctionalCastMember,
  type StoryUnitRenewalType,
  type StoryUnitSixSteps,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
  Switch,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { DetailPane } from '../../shared/components/detail-pane';
import { PanelHeaderAction } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import { inspectStoryUnitSignals, updateNormalizedSixSteps } from '../editor/outlinePanelModel';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import { PhaseBoxScriptBudgetSection } from './PhaseBoxScriptBudgetSection';
import { isOutlineBlankTarget } from './PhaseDetailPane';
import { phaseDetailPaneStore } from './phaseDetailPaneState';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const RENEWAL_TYPES: readonly StoryUnitRenewalType[] = [
  'escalate_goal',
  'new_threat',
  'unlock_higher_map',
  'unsolved_cost',
  'mystery_deepen',
];

const PLOT_MODE_SET = new Set<string>(PLOT_MODE_VOCAB.map((v) => v.value));
const LINE_ROLE_SET = new Set<string>(PLOT_LINE_FUNCTION_VOCAB.map((v) => v.value));
const CONFLICT_CAT_SET = new Set<string>(CONFLICT_CATEGORY_VOCAB.map((v) => v.value));
const OBSTACLE_CAT_SET = new Set<string>(OBSTACLE_CATEGORY_VOCAB.map((v) => v.value));
const SOLUTION_SRC_SET = new Set<string>(SOLUTION_SOURCE_VOCAB.map((v) => v.value));

interface AssetCardLite {
  id: string;
  type?: string;
  name?: string;
}

function formatCastEntry(
  member: StoryUnitFunctionalCastMember,
  cards?: readonly AssetCardLite[],
): { primary: string; role?: string; purpose?: string } {
  if (typeof member === 'string') return { primary: member.trim() || '—' };
  const matched = member.characterId
    ? cards?.find((c) => c.id === member.characterId)?.name?.trim()
    : undefined;
  const primary = member.name?.trim() || matched || member.characterId?.trim() || '—';
  return {
    primary,
    role: member.functionalRole?.trim() || undefined,
    purpose: member.purpose?.trim() || undefined,
  };
}

export interface StoryUnitInspectorPaneProps {
  unit: ResolvedStoryUnit;
  unitIndex: number;
  phaseIndex: number;
  allUnits: readonly ResolvedStoryUnit[];
  unitEpisodes: readonly EpisodeOutline[];
  sceneGraph: unknown;
  open: boolean;
  locked: boolean;
  canFocusAtlas: boolean;
  onExited: () => void;
  onClose: () => void;
  onUpdateUnit: (unit: ResolvedStoryUnit, patch: Partial<StoryUnit>) => void;
  onRemoveUnit: (unit: ResolvedStoryUnit) => void;
  onJumpStructureLane: (unit: ResolvedStoryUnit) => void;
  onFocusAtlasRoute: (unit: ResolvedStoryUnit) => void;
  t: Translate;
}

/**
 * Wave 8A V3：右侧单层 DetailPane — 故事单元六步对偶推演检视器（Zero Nested Cards）。
 */
export function StoryUnitInspectorPane({
  unit,
  unitIndex,
  phaseIndex,
  allUnits,
  unitEpisodes,
  sceneGraph,
  open,
  locked,
  canFocusAtlas,
  onExited,
  onClose,
  onUpdateUnit,
  onRemoveUnit,
  onJumpStructureLane,
  onFocusAtlasRoute,
  t,
}: StoryUnitInspectorPaneProps) {
  const { width } = phaseDetailPaneStore.useState();
  const baseId = useId();
  const restoreFocusTarget = useRestoreFocusTarget();

  const assetCards = useAppStore(
    (s) => s.creativeFields.asset_cards as readonly AssetCardLite[] | undefined,
  );
  const characterCards = useMemo(
    () => (assetCards ?? []).filter((c) => c.type === 'character' && typeof c.id === 'string'),
    [assetCards],
  );

  const sceneLines = useMemo(() => {
    const rawLines = (sceneGraph as { lines?: unknown } | null | undefined)?.lines;
    if (!Array.isArray(rawLines)) return [];
    return rawLines
      .filter((l): l is { id: string; name?: string } =>
        Boolean(l && typeof l === 'object' && typeof (l as { id?: unknown }).id === 'string'),
      )
      .map((l) => ({
        id: l.id,
        name: typeof l.name === 'string' && l.name.trim() ? l.name.trim() : l.id,
      }));
  }, [sceneGraph]);

  const unitSceneOptions = useMemo(() => {
    const rawNodes = (sceneGraph as { nodes?: unknown } | null | undefined)?.nodes;
    if (!Array.isArray(rawNodes)) return [];
    const epIds = new Set(unitEpisodes.map((e) => e.id));
    const epChapters = new Set(unitEpisodes.map((e) => e.index));
    const matched: Array<{ id: string; title: string }> = [];
    const fallback: Array<{ id: string; title: string }> = [];
    for (const n of rawNodes) {
      if (!n || typeof n !== 'object') continue;
      const rec = n as { id?: unknown; title?: unknown };
      if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
      const opt = {
        id: rec.id,
        title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : rec.id,
      };
      const nodeEpIds = resolveSceneEpisodeIds(n as never, unitEpisodes);
      const nodeChapters = resolveSceneChapterIndices(n as never, unitEpisodes);
      if (nodeEpIds.some((id) => epIds.has(id)) || nodeChapters.some((ch) => epChapters.has(ch))) {
        matched.push(opt);
      } else {
        fallback.push(opt);
      }
    }
    return matched.length > 0 ? matched : fallback;
  }, [sceneGraph, unitEpisodes]);

  const [castNameDraft, setCastNameDraft] = useState('');
  const [castCharIdDraft, setCastCharIdDraft] = useState('');
  const [castRoleDraft, setCastRoleDraft] = useState<string>(
    FUNCTIONAL_CHARACTER_ROLE_VOCAB[0].value,
  );
  const [castPurposeDraft, setCastPurposeDraft] = useState('');

  const sixSteps = useMemo(() => normalizeStoryUnitSixSteps(unit) ?? {}, [unit]);
  const signals = useMemo(
    () => inspectStoryUnitSignals(unit, unitEpisodes, allUnits),
    [unit, unitEpisodes, allUnits],
  );
  const otherUnits = useMemo(() => allUnits.filter((u) => u.id !== unit.id), [allUnits, unit.id]);

  const lock = unit.anti_block_lock ?? {};
  const renewal = unit.anti_deflation_renewal ?? {};
  const supplySet = new Set(unit.supplies_prerequisite_for ?? []);
  const castList = unit.functional_cast ?? [];

  const updateSixStep = (key: keyof StoryUnitSixSteps, value: string) => {
    if (locked) return;
    onUpdateUnit(unit, { six_steps: updateNormalizedSixSteps(unit, key, value) });
  };

  const updateAntiBlockLock = (patch: Partial<StoryUnitAntiBlockLock>) => {
    if (locked) return;
    const next: StoryUnitAntiBlockLock = { ...lock, ...patch };
    const hasAny = Boolean(
      next.conflict_category?.trim() ||
        next.obstacle_category?.trim() ||
        next.solution_source?.trim() ||
        (next.solution_asset_refs && next.solution_asset_refs.length > 0),
    );
    onUpdateUnit(unit, { anti_block_lock: hasAny ? next : undefined });
  };

  const updateRenewal = (patch: Partial<StoryUnitAntiDeflationRenewal>) => {
    if (locked) return;
    const next: StoryUnitAntiDeflationRenewal = { ...renewal, ...patch };
    const hasAny = Boolean(
      next.continuous_line_ref?.trim() || next.next_desire_seed?.trim() || next.renewal_type,
    );
    onUpdateUnit(unit, { anti_deflation_renewal: hasAny ? next : undefined });
  };

  const toggleSupplyTarget = (targetUnitId: string) => {
    if (locked) return;
    const current = unit.supplies_prerequisite_for ?? [];
    const next = current.includes(targetUnitId)
      ? current.filter((id) => id !== targetUnitId)
      : [...current, targetUnitId];
    onUpdateUnit(unit, { supplies_prerequisite_for: next.length > 0 ? next : undefined });
  };

  const handleAddCast = () => {
    if (locked) return;
    const selectedChar = castCharIdDraft
      ? characterCards.find((c) => c.id === castCharIdDraft)
      : undefined;
    const trimmedName = castNameDraft.trim() || selectedChar?.name?.trim() || '';
    if (!trimmedName && !castCharIdDraft) return;
    const nextEntry: StoryUnitFunctionalCastMember = {
      ...(selectedChar ? { characterId: selectedChar.id } : {}),
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(castRoleDraft ? { functionalRole: castRoleDraft } : {}),
      ...(castPurposeDraft.trim() ? { purpose: castPurposeDraft.trim() } : {}),
    };
    onUpdateUnit(unit, { functional_cast: [...castList, nextEntry] });
    setCastNameDraft('');
    setCastCharIdDraft('');
    setCastPurposeDraft('');
  };

  const handleRemoveCast = (idx: number) => {
    if (locked) return;
    const next = castList.filter((_, i) => i !== idx);
    onUpdateUnit(unit, { functional_cast: next.length > 0 ? next : undefined });
  };

  const plotModeVal = unit.plot_mode?.trim() ?? '';
  const lineRoleVal = unit.line_role?.trim() ?? '';
  const conflictCatVal = lock.conflict_category?.trim() ?? '';
  const obstacleCatVal = lock.obstacle_category?.trim() ?? '';
  const solutionSrcVal = lock.solution_source?.trim() ?? '';
  const isFreeform = unit.freeform_override === true;

  const meta = t('outlinePage.v3.unitPaneMeta', {
    index: unitIndex >= 0 ? unitIndex + 1 : 1,
    phaseIndex: phaseIndex >= 0 ? phaseIndex + 1 : 1,
    count: unitEpisodes.length,
  });

  return (
    <DetailPane
      className="outline-unit-inspector-pane"
      data-outline-inspector="storyUnit"
      data-story-unit-pane-id={unit.id}
      open={open}
      onExited={onExited}
      onClose={onClose}
      label={t('outlinePage.v3.unitPaneLabel')}
      closeLabel={t('outlinePage.pane.close')}
      resizeLabel={t('outlinePage.pane.resize')}
      width={width}
      onResize={phaseDetailPaneStore.resizeBy}
      isBlankTarget={isOutlineBlankTarget}
      meta={meta}
      title={
        <Input
          className="closure-detail-pane__title-input"
          appearance="filled-lighter"
          readOnly={locked}
          value={unit.title ?? ''}
          placeholder={t('outlinePage.storyUnits.unitTitlePlaceholder')}
          aria-label={t('outlinePage.storyUnits.unitTitlePlaceholder')}
          onChange={(e) => onUpdateUnit(unit, { title: e.target.value })}
        />
      }
      actions={
        <>
          <PanelHeaderAction
            icon={<FluentIcon name="openInNew" />}
            label={t('outlinePage.v3.unitStructureBtn')}
            data-testid="unit-inspector-jump-structure"
            onClick={() => onJumpStructureLane(unit)}
          />
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <PanelHeaderAction
                {...restoreFocusTarget}
                icon={<FluentIcon name="more" />}
                label={t('outlinePage.pane.more')}
              />
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  icon={<FluentIcon name="openInNew" />}
                  disabled={!canFocusAtlas}
                  onClick={() => onFocusAtlasRoute(unit)}
                >
                  {t('outlinePage.v3.unitAtlasRouteBtn')}
                </MenuItem>
                <MenuDivider />
                <MenuItem
                  icon={<FluentIcon name="delete" />}
                  className="closure-menu-item--danger"
                  disabled={locked}
                  onClick={() => onRemoveUnit(unit)}
                >
                  {t('outlinePage.remove')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        </>
      }
    >
      {/* 1. 单元定位 */}
      <section className="outline-inspector-section" data-section="unit-framing">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.unitBasicSection')}</h3>
        <div className="outline-inspector-grid">
          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-eps`}>
              {t('outlinePage.storyUnits.estimatedEpisodesLabel')}
            </label>
            <Input
              id={`${baseId}-eps`}
              size="small"
              type="number"
              min={1}
              max={30}
              readOnly={locked}
              contentAfter={
                <span className="outline-story-unit-eps-unit">
                  {t('outlinePage.storyUnits.episodesUnitShort')}
                </span>
              }
              value={unit.estimated_episodes === undefined ? '' : String(unit.estimated_episodes)}
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (!raw) {
                  onUpdateUnit(unit, { estimated_episodes: undefined });
                  return;
                }
                const n = Math.max(1, Math.floor(Number(raw)));
                if (Number.isFinite(n)) onUpdateUnit(unit, { estimated_episodes: n });
              }}
            />
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-plot-mode`}>
              {t('outlinePage.storyUnits.plotModeLabel')}
            </label>
            <Select
              id={`${baseId}-plot-mode`}
              size="small"
              disabled={locked}
              value={plotModeVal}
              onChange={(e) => onUpdateUnit(unit, { plot_mode: e.target.value || undefined })}
            >
              <option value="">{t('outlinePage.storyUnits.plotModeUnset')}</option>
              {plotModeVal && !PLOT_MODE_SET.has(plotModeVal) && (
                <option value={plotModeVal}>
                  {t('outlinePage.storyUnits.customCurrentValueOption', { value: plotModeVal })}
                </option>
              )}
              {PLOT_MODE_VOCAB.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.value}
                </option>
              ))}
            </Select>
          </div>

          <div className="outline-pane-field outline-inspector-grid--wide">
            <label className="outline-pane-label" htmlFor={`${baseId}-line-role`}>
              {t('outlinePage.storyUnits.lineRoleLabel')}
            </label>
            <Select
              id={`${baseId}-line-role`}
              size="small"
              disabled={locked}
              value={lineRoleVal}
              onChange={(e) => onUpdateUnit(unit, { line_role: e.target.value || undefined })}
            >
              <option value="">{t('outlinePage.storyUnits.lineRoleUnset')}</option>
              {lineRoleVal && !LINE_ROLE_SET.has(lineRoleVal) && (
                <option value={lineRoleVal}>
                  {t('outlinePage.storyUnits.customCurrentValueOption', { value: lineRoleVal })}
                </option>
              )}
              {PLOT_LINE_FUNCTION_VOCAB.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.value}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </section>

      {/* 2. 六步对偶推演（起·立欲 → 阻碍⟷解法配对 → 高潮与反转 → 结算续命钩） */}
      <section className="outline-inspector-section" data-section="unit-six-steps">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.unitSixStepsSection')}</h3>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-step-incident`}>
            {t('outlinePage.storyUnits.step_incident')}
          </label>
          <AutoGrowTextarea
            id={`${baseId}-step-incident`}
            size="small"
            rows={1}
            readOnly={locked}
            data-testid="unit-inspector-step-incident"
            value={sixSteps.incident ?? ''}
            placeholder="—"
            onChange={(e) => updateSixStep('incident', e.target.value)}
          />
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-step-desire`}>
            {t('outlinePage.storyUnits.step_desire')}
          </label>
          <AutoGrowTextarea
            id={`${baseId}-step-desire`}
            size="small"
            rows={1}
            readOnly={locked}
            data-testid="unit-inspector-step-desire"
            value={sixSteps.desire ?? ''}
            placeholder="—"
            onChange={(e) => updateSixStep('desire', e.target.value)}
          />
        </div>

        {/* 阻碍 ⟷ 解法对偶配对带（扁平左色条区分，不套嵌套卡片） */}
        <div className="outline-dual-lock-strip" data-lock-status={signals.obstacleSolutionStatus}>
          <div className="outline-dual-lock-strip__head">
            <span className="outline-pane-label">{t('outlinePage.v3.unitDualLockTitle')}</span>
            {signals.obstacleSolutionStatus === 'paired' && (
              <span
                className="outline-signal-pill outline-signal-pill--paired"
                data-testid="unit-lock-paired-pill"
              >
                <FluentIcon name="shield" width={12} height={12} />
                <span className="outline-signal-pill__text">
                  {t('outlinePage.v3.unitSignalPaired')}
                </span>
              </span>
            )}
            {signals.obstacleSolutionStatus === 'missing_solution' && (
              <span
                className="outline-signal-pill outline-signal-pill--alert"
                data-testid="unit-lock-missing-pill"
              >
                <FluentIcon name="warning" width={12} height={12} />
                <span className="outline-signal-pill__text">
                  {t('outlinePage.v3.unitSignalMissingSolution')}
                </span>
              </span>
            )}
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-conflict-cat`}>
              {t('outlinePage.v3.conflictCategoryLabel')}
            </label>
            <Select
              id={`${baseId}-conflict-cat`}
              size="small"
              disabled={locked}
              value={conflictCatVal}
              onChange={(e) =>
                updateAntiBlockLock({ conflict_category: e.target.value || undefined })
              }
            >
              <option value="">{t('outlinePage.v3.conflictCategoryUnset')}</option>
              {conflictCatVal && !CONFLICT_CAT_SET.has(conflictCatVal) && (
                <option value={conflictCatVal}>
                  {t('outlinePage.storyUnits.customCurrentValueOption', { value: conflictCatVal })}
                </option>
              )}
              {CONFLICT_CATEGORY_VOCAB.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.value}
                </option>
              ))}
            </Select>
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-obstacle-cat`}>
              {t('outlinePage.v3.obstacleCategoryLabel')}
            </label>
            <Select
              id={`${baseId}-obstacle-cat`}
              size="small"
              disabled={locked}
              data-testid="unit-inspector-obstacle-category"
              value={obstacleCatVal}
              onChange={(e) =>
                updateAntiBlockLock({ obstacle_category: e.target.value || undefined })
              }
            >
              <option value="">{t('outlinePage.v3.obstacleCategoryUnset')}</option>
              {obstacleCatVal && !OBSTACLE_CAT_SET.has(obstacleCatVal) && (
                <option value={obstacleCatVal}>
                  {t('outlinePage.storyUnits.customCurrentValueOption', { value: obstacleCatVal })}
                </option>
              )}
              {OBSTACLE_CATEGORY_VOCAB.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.value}
                </option>
              ))}
            </Select>
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-step-obstacle`}>
              {t('outlinePage.storyUnits.step_obstacle')}
            </label>
            <AutoGrowTextarea
              id={`${baseId}-step-obstacle`}
              size="small"
              rows={2}
              readOnly={locked}
              data-testid="unit-inspector-step-obstacle"
              value={sixSteps.obstacle ?? ''}
              placeholder="—"
              onChange={(e) => updateSixStep('obstacle', e.target.value)}
            />
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-solution-src`}>
              {t('outlinePage.v3.solutionSourceLabel')}
            </label>
            <Select
              id={`${baseId}-solution-src`}
              size="small"
              disabled={locked}
              data-testid="unit-inspector-solution-source"
              value={solutionSrcVal}
              onChange={(e) =>
                updateAntiBlockLock({ solution_source: e.target.value || undefined })
              }
            >
              <option value="">{t('outlinePage.v3.solutionSourceUnset')}</option>
              {solutionSrcVal && !SOLUTION_SRC_SET.has(solutionSrcVal) && (
                <option value={solutionSrcVal}>
                  {t('outlinePage.storyUnits.customCurrentValueOption', { value: solutionSrcVal })}
                </option>
              )}
              <optgroup label={t('outlinePage.v3.solutionGroupCapability')}>
                {CAPABILITY_SOLUTION_SOURCE_VOCAB.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {entry.value}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t('outlinePage.v3.solutionGroupInfo')}>
                {INFO_SOLUTION_SOURCE_VOCAB.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {entry.value}
                  </option>
                ))}
              </optgroup>
            </Select>
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-step-solution`}>
              {t('outlinePage.storyUnits.step_solution')}
            </label>
            <AutoGrowTextarea
              id={`${baseId}-step-solution`}
              size="small"
              rows={2}
              readOnly={locked}
              data-testid="unit-inspector-step-solution"
              value={sixSteps.solution ?? ''}
              placeholder="—"
              onChange={(e) => updateSixStep('solution', e.target.value)}
            />
          </div>
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-step-climax`}>
            {t('outlinePage.storyUnits.step_climax_twist')}
          </label>
          <p className="outline-inspector-tip">{t('outlinePage.v3.climaxSelectivityReminder')}</p>
          <AutoGrowTextarea
            id={`${baseId}-step-climax`}
            size="small"
            rows={2}
            readOnly={locked}
            data-testid="unit-inspector-step-climax"
            value={sixSteps.climax_twist ?? ''}
            placeholder="—"
            onChange={(e) => updateSixStep('climax_twist', e.target.value)}
          />
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-step-harvest`}>
            {t('outlinePage.storyUnits.step_harvest_hook')}
          </label>
          <AutoGrowTextarea
            id={`${baseId}-step-harvest`}
            size="small"
            rows={2}
            readOnly={locked}
            data-testid="unit-inspector-step-harvest"
            value={sixSteps.harvest_hook ?? ''}
            placeholder="—"
            onChange={(e) => updateSixStep('harvest_hook', e.target.value)}
          />
        </div>
      </section>

      {/* 3. 因果供能与防贤者时间续命钩 */}
      <section className="outline-inspector-section" data-section="unit-supply-renewal">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.supplySection')}</h3>

        <div className="outline-pane-field">
          <span className="outline-pane-label">{t('outlinePage.v3.suppliesForLabel')}</span>
          {otherUnits.length === 0 ? (
            <p className="outline-pane-empty">{t('outlinePage.v3.suppliesForEmpty')}</p>
          ) : (
            <div className="outline-ep-chip-group" data-testid="unit-inspector-supplies-group">
              {otherUnits.map((target) => {
                const active = supplySet.has(target.id);
                return (
                  <button
                    key={target.id}
                    type="button"
                    disabled={locked}
                    aria-pressed={active}
                    data-supply-target={target.id}
                    className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                    onClick={() => toggleSupplyTarget(target.id)}
                  >
                    <FluentIcon name="key" width={12} height={12} />
                    <span>{target.title}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="outline-inspector-grid">
          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-renewal-type`}>
              {t('outlinePage.v3.renewalTypeLabel')}
            </label>
            <Select
              id={`${baseId}-renewal-type`}
              size="small"
              disabled={locked}
              data-testid="unit-inspector-renewal-type"
              value={renewal.renewal_type ?? ''}
              onChange={(e) =>
                updateRenewal({
                  renewal_type: (e.target.value || undefined) as StoryUnitRenewalType | undefined,
                })
              }
            >
              <option value="">{t('outlinePage.v3.renewalTypeUnset')}</option>
              {RENEWAL_TYPES.map((rt) => (
                <option key={rt} value={rt}>
                  {t(`outlinePage.v3.renewal_${rt}`)}
                </option>
              ))}
            </Select>
          </div>

          {sceneLines.length > 0 && (
            <div className="outline-pane-field">
              <label className="outline-pane-label" htmlFor={`${baseId}-cont-line`}>
                {t('outlinePage.v3.continuousLineRefLabel')}
              </label>
              <Select
                id={`${baseId}-cont-line`}
                size="small"
                disabled={locked}
                value={renewal.continuous_line_ref ?? ''}
                onChange={(e) =>
                  updateRenewal({ continuous_line_ref: e.target.value || undefined })
                }
              >
                <option value="">{t('outlinePage.v3.continuousLineRefUnset')}</option>
                {sceneLines.map((line) => (
                  <option key={line.id} value={line.id}>
                    {line.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-next-desire`}>
            {t('outlinePage.v3.nextDesireSeedLabel')}
          </label>
          <AutoGrowTextarea
            id={`${baseId}-next-desire`}
            size="small"
            rows={1}
            readOnly={locked}
            data-testid="unit-inspector-next-desire-seed"
            value={renewal.next_desire_seed ?? ''}
            placeholder={t('outlinePage.v3.nextDesireSeedPlaceholder')}
            onChange={(e) => updateRenewal({ next_desire_seed: e.target.value || undefined })}
          />
        </div>
      </section>

      {/* 4. 8 类功能角色点将（含缺围观 / 缺伪装者温和提示） */}
      <section className="outline-inspector-section" data-section="unit-functional-cast">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.castSection')}</h3>

        {signals.missingBystander && (
          <p className="outline-gentle-advisory" data-testid="cast-hint-missing-bystander">
            {t('outlinePage.v3.castMissingBystander')}
          </p>
        )}
        {signals.missingMasquerader && (
          <p className="outline-gentle-advisory" data-testid="cast-hint-missing-masquerader">
            {t('outlinePage.v3.castMissingMasquerader')}
          </p>
        )}

        {castList.length > 0 ? (
          <div className="outline-story-unit-cast-chips" data-testid="unit-inspector-cast-chips">
            {castList.map((member, idx) => {
              const info = formatCastEntry(member, assetCards);
              return (
                <span
                  key={`${unit.id}-ic-${idx}`}
                  className="outline-story-unit-cast-chip"
                  title={info.purpose}
                >
                  <span className="outline-story-unit-cast-chip__name">{info.primary}</span>
                  {info.role && (
                    <span className="outline-story-unit-cast-chip__role">· {info.role}</span>
                  )}
                  {!locked && (
                    <Button
                      appearance="transparent"
                      size="small"
                      type="button"
                      className="outline-story-unit-cast-chip__remove"
                      aria-label={t('outlinePage.storyUnits.functionalCastRemoveAria', {
                        name: info.primary,
                      })}
                      onClick={() => handleRemoveCast(idx)}
                    >
                      ×
                    </Button>
                  )}
                </span>
              );
            })}
          </div>
        ) : (
          <p className="outline-pane-empty">{t('outlinePage.storyUnits.functionalCastEmpty')}</p>
        )}

        {!locked && (
          <div className="outline-cast-add-form">
            <div className="outline-inspector-grid">
              <Select
                size="small"
                aria-label={t('outlinePage.v3.castRoleSelectAria')}
                data-testid="unit-inspector-cast-role-select"
                value={castRoleDraft}
                onChange={(e) => setCastRoleDraft(e.target.value)}
              >
                {FUNCTIONAL_CHARACTER_ROLE_VOCAB.map((entry) => (
                  <option key={entry.value} value={entry.value} title={entry.gloss}>
                    {entry.value}
                  </option>
                ))}
              </Select>
              {characterCards.length > 0 ? (
                <Select
                  size="small"
                  aria-label={t('outlinePage.v3.castCharSelectPlaceholder')}
                  value={castCharIdDraft}
                  onChange={(e) => {
                    const id = e.target.value;
                    setCastCharIdDraft(id);
                    const matched = characterCards.find((c) => c.id === id);
                    if (matched?.name) setCastNameDraft(matched.name);
                  }}
                >
                  <option value="">{t('outlinePage.v3.castCharSelectPlaceholder')}</option>
                  {characterCards.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name?.trim() || c.id}
                    </option>
                  ))}
                </Select>
              ) : null}
            </div>
            <div className="outline-story-unit-cast-add-row">
              <Input
                size="small"
                className="outline-story-unit-cast-input"
                data-testid="unit-inspector-cast-name-input"
                value={castNameDraft}
                placeholder={t('outlinePage.storyUnits.functionalCastAddPlaceholder')}
                onChange={(e) => setCastNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCast();
                  }
                }}
              />
              <Button
                size="small"
                appearance="secondary"
                data-testid="unit-inspector-cast-add-btn"
                onClick={handleAddCast}
              >
                {t('outlinePage.storyUnits.functionalCastAddBtn')}
              </Button>
            </div>
            <Input
              size="small"
              value={castPurposeDraft}
              placeholder={t('outlinePage.v3.castPurposePlaceholder')}
              onChange={(e) => setCastPurposeDraft(e.target.value)}
            />
          </div>
        )}
      </section>

      {/* 4b. Wave 19C：中观单元盒剧本与详略预算 */}
      <section className="outline-inspector-section" data-section="unit-box-script">
        <PhaseBoxScriptBudgetSection
          scope="unit"
          budget={unit.boxScriptBudget}
          sceneOptions={unitSceneOptions}
          locked={locked}
          onChangeBudget={(next) => onUpdateUnit(unit, { boxScriptBudget: next })}
          t={t}
        />
      </section>

      {/* 5. 反套路与刻意破格 */}
      <section className="outline-inspector-section" data-section="unit-freeform">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.freeformSection')}</h3>
        <Switch
          checked={isFreeform}
          disabled={locked}
          data-testid="unit-inspector-freeform-switch"
          label={t('outlinePage.v3.freeformToggleLabel')}
          onChange={(_, data) =>
            onUpdateUnit(unit, {
              freeform_override: data.checked ? true : undefined,
              ...(!data.checked ? { intentional_variance_reason: undefined } : {}),
            })
          }
        />
        {(isFreeform || Boolean(unit.intentional_variance_reason?.trim())) && (
          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-variance-reason`}>
              {t('outlinePage.v3.freeformReasonLabel')}
            </label>
            <Input
              id={`${baseId}-variance-reason`}
              size="small"
              readOnly={locked}
              data-testid="unit-inspector-variance-reason"
              value={unit.intentional_variance_reason ?? ''}
              placeholder={t('outlinePage.v3.freeformReasonPlaceholder')}
              onChange={(e) =>
                onUpdateUnit(unit, {
                  freeform_override: true,
                  intentional_variance_reason: e.target.value || undefined,
                })
              }
            />
          </div>
        )}
      </section>
    </DetailPane>
  );
}
