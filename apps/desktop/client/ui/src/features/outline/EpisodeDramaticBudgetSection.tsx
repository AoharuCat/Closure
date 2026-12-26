import {
  resolveSceneChapterIndices,
  resolveSceneEpisodeIds,
} from '@closure/shared-contracts/renderer';
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  DRAMATIC_BUDGETS,
  normalizeCreativePhilosophyArchetypes,
  type CanonicalCreativePhilosophyArchetype,
  type DramaticBudget,
  type EpisodeOutline,
  type SceneCraftBlueprint,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Select, ToggleButton } from '../../shared/components/fluent';
import type { EpisodeUpdatePatch } from '../editor/outlinePanelModel';
import {
  MAX_SEGMENT_LENS_ARCHETYPES,
  PhilosophyLensOverrideRow,
} from './PhilosophyLensOverrideRow';
import { AuthorPulseControl } from '../structure/AuthorPulseControl';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

interface SceneOptionLite {
  id: string;
  title: string;
  matchedEpisode: boolean;
  craftWeight?: DramaticBudget;
}

export interface EpisodeDramaticBudgetSectionProps {
  episode: EpisodeOutline;
  sceneGraph: unknown;
  locked: boolean;
  onUpdateEpisode: (episodeId: string, patch: EpisodeUpdatePatch) => void;
  onJumpToScene?: (sceneId: string) => void;
  t: Translate;
}

function extractSceneOptions(sceneGraph: unknown, episode: EpisodeOutline): SceneOptionLite[] {
  const rawNodes = (sceneGraph as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(rawNodes)) return [];
  const out: SceneOptionLite[] = [];
  for (const item of rawNodes) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown> & {
      id?: unknown;
      title?: unknown;
      craftBlueprint?: SceneCraftBlueprint;
    };
    if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : rec.id;
    const matchedEpisode =
      resolveSceneEpisodeIds(rec as never, [episode]).includes(episode.id) ||
      resolveSceneChapterIndices(rec as never, [episode]).includes(episode.index);
    out.push({
      id: rec.id,
      title,
      matchedEpisode,
      craftWeight: rec.craftBlueprint?.weight,
    });
  }
  return out;
}

/**
 * Wave 19C: Episode-level Dramatic Budget & explicit `sceneRefs` linkage inside
 * `EpisodeTacticalPane`. Writes through the canonical `onUpdateEpisode` (`applyEpisodeActions`)
 * channel without duplicating inputs already shown in neighboring sections.
 */
export const EpisodeDramaticBudgetSection = memo(function EpisodeDramaticBudgetSection({
  episode,
  sceneGraph,
  locked,
  onUpdateEpisode,
  onJumpToScene,
  t,
}: EpisodeDramaticBudgetSectionProps) {
  const baseId = useId();
  const activeBudget = episode.dramaticBudget;
  const activeLens = useMemo(
    () => normalizeCreativePhilosophyArchetypes(episode.activePhilosophyLens),
    [episode.activePhilosophyLens],
  );
  const [reasonDraft, setReasonDraft] = useState(episode.lensShiftReason ?? '');
  const reasonFocusedRef = useRef(false);
  const prevEpIdRef = useRef(episode.id);

  useEffect(() => {
    if (prevEpIdRef.current !== episode.id) {
      prevEpIdRef.current = episode.id;
      reasonFocusedRef.current = false;
      setReasonDraft(episode.lensShiftReason ?? '');
      return;
    }
    if (!reasonFocusedRef.current) {
      setReasonDraft(episode.lensShiftReason ?? '');
    }
  }, [episode.id, episode.lensShiftReason]);
  const linkedRefs = useMemo(
    () => (Array.isArray(episode.sceneRefs) ? episode.sceneRefs.filter(Boolean) : []),
    [episode.sceneRefs],
  );
  const linkedSet = useMemo(() => new Set(linkedRefs), [linkedRefs]);

  const allScenes = useMemo(() => extractSceneOptions(sceneGraph, episode), [sceneGraph, episode]);
  const sceneById = useMemo(() => new Map(allScenes.map((s) => [s.id, s] as const)), [allScenes]);

  const unlinkedMatched = useMemo(
    () => allScenes.filter((s) => s.matchedEpisode && !linkedSet.has(s.id)),
    [allScenes, linkedSet],
  );
  const unlinkedOther = useMemo(
    () => allScenes.filter((s) => !s.matchedEpisode && !linkedSet.has(s.id)),
    [allScenes, linkedSet],
  );

  const handleToggleBudget = (tier: DramaticBudget) => {
    if (locked) return;
    onUpdateEpisode(episode.id, {
      dramaticBudget: activeBudget === tier ? null : tier,
    });
  };

  const handleToggleLens = (arch: CanonicalCreativePhilosophyArchetype) => {
    if (locked) return;
    const exists = activeLens.includes(arch);
    if (!exists && activeLens.length >= MAX_SEGMENT_LENS_ARCHETYPES) return;
    const next = exists ? activeLens.filter((item) => item !== arch) : [...activeLens, arch];
    onUpdateEpisode(episode.id, {
      activePhilosophyLens: next.length > 0 ? next : null,
    });
  };

  const handleClearLens = () => {
    if (locked) return;
    reasonFocusedRef.current = false;
    setReasonDraft('');
    onUpdateEpisode(episode.id, {
      activePhilosophyLens: null,
      lensShiftReason: null,
    });
  };

  const handleReasonChange = (value: string) => {
    if (locked) return;
    reasonFocusedRef.current = true;
    setReasonDraft(value);
  };

  const handleReasonBlur = (value: string) => {
    reasonFocusedRef.current = false;
    const trimmed = value.trim().slice(0, 300);
    setReasonDraft(trimmed);
    if (locked) return;
    const current = (episode.lensShiftReason ?? '').trim();
    if (trimmed !== current) {
      onUpdateEpisode(episode.id, { lensShiftReason: trimmed || null });
    }
  };

  const handleAddSceneRef = (sceneId: string) => {
    if (locked) return;
    const clean = sceneId.trim();
    if (!clean || linkedSet.has(clean)) return;
    onUpdateEpisode(episode.id, {
      sceneRefs: [...linkedRefs, clean],
    });
  };

  const handleRemoveSceneRef = (sceneId: string) => {
    if (locked) return;
    const next = linkedRefs.filter((id) => id !== sceneId);
    onUpdateEpisode(episode.id, {
      sceneRefs: next.length > 0 ? next : null,
    });
  };

  const hookText = episode.hook?.trim() ?? '';
  const turnText = episode.conflict_chain?.twist_type?.trim() ?? '';
  const hasPivotPreview = Boolean(hookText || turnText);

  return (
    <section
      className="outline-inspector-section"
      data-section="ep-dramatic-budget"
      data-testid="ep-dramatic-budget-section"
    >
      <h3 className="outline-pane-section-title">
        {t('outlinePage.screenwriting.episodeBudget.sectionTitle')}
      </h3>
      <p className="outline-inspector-tip">
        {t('outlinePage.screenwriting.episodeBudget.sectionHint')}
      </p>

      {/* Budget Level 3-tier Toggle Group */}
      <div className="outline-pane-field">
        <span className="outline-pane-label">
          {t('outlinePage.screenwriting.episodeBudget.budgetLevelLabel')}
        </span>
        <div
          className="outline-ep-budget-tiers"
          role="group"
          aria-label={t('outlinePage.screenwriting.episodeBudget.budgetLevelLabel')}
          data-testid="ep-dramatic-budget-tiers"
        >
          {DRAMATIC_BUDGETS.map((tier) => {
            const active = activeBudget === tier;
            return (
              <ToggleButton
                key={tier}
                size="small"
                appearance={active ? 'primary' : 'outline'}
                checked={active}
                disabled={locked}
                data-budget-tier={tier}
                data-testid={`ep-budget-tier-${tier}`}
                onClick={() => handleToggleBudget(tier)}
              >
                {t(`outlinePage.screenwriting.episodeBudget.level_${tier}`)}
              </ToggleButton>
            );
          })}
        </div>
        {activeBudget && (
          <p className="outline-inspector-tip" data-testid="ep-budget-active-desc">
            {t(`outlinePage.screenwriting.episodeBudget.desc_${activeBudget}`)}
          </p>
        )}
      </div>

      <AuthorPulseControl
        unit="episode"
        refId={episode.id}
        episodeIndex={episode.index}
        dramaticBudget={activeBudget}
        locked={locked}
        testIdPrefix="ep-author-pulse"
        t={t}
      />

      {/* Silent-by-Default per-episode philosophy lens override */}
      <PhilosophyLensOverrideRow
        activeLens={activeLens}
        lensShiftReason={reasonDraft}
        locked={locked}
        testIdPrefix="ep-lens"
        i18nPrefix="outlinePage.screenwriting.episodeBudget"
        resetKey={episode.id}
        onToggleArchetype={handleToggleLens}
        onClearLens={handleClearLens}
        onReasonChange={handleReasonChange}
        onReasonBlur={handleReasonBlur}
        t={t}
      />

      {/* Silent-by-default alignment summary when hook or turn is present */}
      {hasPivotPreview && (
        <div className="outline-ep-pivot-summary" data-testid="ep-budget-pivot-summary">
          <span className="outline-ep-pivot-summary__label">
            {t('outlinePage.screenwriting.episodeBudget.pivotSummaryLabel')}
          </span>
          {turnText && (
            <span className="outline-ep-pivot-summary__item">
              {t('outlinePage.screenwriting.episodeBudget.pivotTurnPrefix')}
              {turnText}
            </span>
          )}
          {hookText && (
            <span className="outline-ep-pivot-summary__item">
              {t('outlinePage.screenwriting.episodeBudget.pivotHookPrefix')}
              {hookText}
            </span>
          )}
        </div>
      )}

      {/* Explicit sceneRefs linkage */}
      <div className="outline-pane-field">
        <label className="outline-pane-label" htmlFor={`${baseId}-scene-ref-select`}>
          {t('outlinePage.screenwriting.episodeBudget.sceneRefsLabel')}
        </label>

        {linkedRefs.length > 0 ? (
          <ul className="outline-ep-scene-ref-list" data-testid="ep-scene-refs-list">
            {linkedRefs.map((refId) => {
              const info = sceneById.get(refId);
              const title = info?.title ?? refId;
              return (
                <li key={refId} className="outline-ep-scene-ref-row" data-scene-ref-id={refId}>
                  <span className="outline-ep-scene-ref-row__title">{title}</span>
                  {info?.craftWeight && (
                    <Badge
                      size="small"
                      appearance="tint"
                      color={info.craftWeight === 'heavy_dramatize' ? 'brand' : 'subtle'}
                    >
                      {t(`structure.craftBadge.weight_${info.craftWeight}`)}
                    </Badge>
                  )}
                  <div className="outline-ep-scene-ref-row__actions">
                    {onJumpToScene && (
                      <Button
                        size="small"
                        appearance="subtle"
                        className="outline-box-script-chip__remove"
                        icon={<FluentIcon name="openInNew" />}
                        aria-label={t('outlinePage.screenwriting.episodeBudget.sceneRefsJumpAria', {
                          title,
                        })}
                        onClick={() => onJumpToScene(refId)}
                      />
                    )}
                    {!locked && (
                      <Button
                        size="small"
                        appearance="subtle"
                        className="outline-box-script-chip__remove"
                        icon={<FluentIcon name="close" />}
                        aria-label={t(
                          'outlinePage.screenwriting.episodeBudget.sceneRefsRemoveAria',
                          { title },
                        )}
                        data-testid={`ep-scene-ref-remove-${refId}`}
                        onClick={() => handleRemoveSceneRef(refId)}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="outline-pane-empty">
            {t('outlinePage.screenwriting.episodeBudget.sceneRefsEmpty')}
          </p>
        )}

        {!locked && unlinkedMatched.length > 0 && (
          <div className="outline-ep-scene-ref-suggestions" data-testid="ep-scene-refs-suggestions">
            {unlinkedMatched.slice(0, 3).map((scene) => (
              <Button
                key={scene.id}
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="add" />}
                data-testid={`ep-scene-ref-suggest-${scene.id}`}
                onClick={() => handleAddSceneRef(scene.id)}
              >
                {t('outlinePage.screenwriting.episodeBudget.sceneRefsLinkSuggested', {
                  title: scene.title,
                })}
              </Button>
            ))}
          </div>
        )}

        {!locked && (unlinkedMatched.length > 0 || unlinkedOther.length > 0) && (
          <Select
            id={`${baseId}-scene-ref-select`}
            size="small"
            data-testid="ep-scene-ref-select"
            aria-label={t('outlinePage.screenwriting.episodeBudget.sceneRefsAddPlaceholder')}
            value=""
            onChange={(e) => {
              if (e.target.value) handleAddSceneRef(e.target.value);
            }}
          >
            <option value="">
              {t('outlinePage.screenwriting.episodeBudget.sceneRefsAddPlaceholder')}
            </option>
            {unlinkedMatched.length > 0 && (
              <optgroup label={t('outlinePage.screenwriting.episodeBudget.sceneRefsGroupMatched')}>
                {unlinkedMatched.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </optgroup>
            )}
            {unlinkedOther.length > 0 && (
              <optgroup label={t('outlinePage.screenwriting.episodeBudget.sceneRefsGroupOther')}>
                {unlinkedOther.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
        )}
      </div>
    </section>
  );
});
