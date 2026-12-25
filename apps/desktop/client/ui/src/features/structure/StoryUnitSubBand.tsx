import { useMemo } from 'react';
import {
  collectAllStoryUnits,
  episodeOutlineSchema,
  INTENTIONAL_VARIANCE_BADGE_PREFIX,
  normalizeUnitPhase,
  outlineV2Schema,
  resolveEpisodeUnitRef,
  type EpisodeOutline,
  type ResolvedStoryUnit,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip, controlSize } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { jumpToOutlineFromStructure } from './outlineJumpBridge';

type StoryUnitSpan = {
  unit: ResolvedStoryUnit;
  fromCol: number;
  toCol: number;
  phases: Array<'setup' | 'escalate' | 'climax' | 'harvest'>;
  hasSupply: boolean;
  isFreeform: boolean;
};

const PHASE_CHAR: Record<'setup' | 'escalate' | 'climax' | 'harvest', string> = {
  setup: '起',
  escalate: '承',
  climax: '转',
  harvest: '合',
};

type StoryUnitSubBandProps = {
  chapterTrackCount: number;
};

/**
 * Collapsible StoryUnit sub-band rendered as a DIRECT child of `.structure-canvas`
 * using CSS `subgrid` so every StoryUnit span aligns 1:1 with the chapter tracks.
 */
export function StoryUnitSubBand({ chapterTrackCount }: StoryUnitSubBandProps) {
  const rawOutline = useAppStore((s) => s.creativeFields.outline);
  const rawEpisodes = useAppStore((s) => s.creativeFields.episode_outlines);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const activeFocusUnitId = useStructureStore((s) => s.structureChapterFocus?.unitId ?? null);
  const setStructureChapterFocus = useStructureStore((s) => s.setStructureChapterFocus);
  const { t } = useI18n(resolvedLocale);

  const spans = useMemo<StoryUnitSpan[]>(() => {
    const parsedOutline = outlineV2Schema.safeParse(rawOutline);
    if (!parsedOutline.success) return [];
    const units = collectAllStoryUnits(parsedOutline.data);
    if (units.length === 0) return [];

    const episodes: EpisodeOutline[] = [];
    if (Array.isArray(rawEpisodes)) {
      for (const item of rawEpisodes) {
        const p = episodeOutlineSchema.safeParse(item);
        if (p.success) episodes.push(p.data);
      }
    }

    const epsByUnit = new Map<string, EpisodeOutline[]>();
    for (const ep of episodes) {
      const uRef = resolveEpisodeUnitRef(ep);
      if (!uRef) continue;
      const list = epsByUnit.get(uRef) ?? [];
      list.push(ep);
      epsByUnit.set(uRef, list);
    }

    const maxCol = Math.max(0, chapterTrackCount - 1);
    let fallbackCursor = 0;
    const out: StoryUnitSpan[] = [];

    for (const unit of units) {
      const unitEps = (epsByUnit.get(unit.id) ?? []).sort((a, b) => a.index - b.index);
      let fromCol: number;
      let toCol: number;
      const phaseSet = new Set<'setup' | 'escalate' | 'climax' | 'harvest'>();

      if (unitEps.length > 0) {
        fromCol = Math.max(0, Math.min(maxCol, unitEps[0]!.index));
        toCol = Math.max(fromCol, Math.min(maxCol, unitEps[unitEps.length - 1]!.index));
        for (const ep of unitEps) {
          const ph = normalizeUnitPhase(ep.unit_phase);
          if (ph) phaseSet.add(ph);
        }
        fallbackCursor = Math.min(maxCol, toCol + 1);
      } else {
        const est = Math.max(1, unit.estimated_episodes ?? 2);
        fromCol = Math.min(maxCol, fallbackCursor);
        toCol = Math.min(maxCol, fromCol + est - 1);
        fallbackCursor = Math.min(maxCol, toCol + 1);
      }

      const orderedPhases: Array<'setup' | 'escalate' | 'climax' | 'harvest'> = (
        ['setup', 'escalate', 'climax', 'harvest'] as const
      ).filter((p) => phaseSet.has(p));

      out.push({
        unit,
        fromCol,
        toCol,
        phases: orderedPhases,
        hasSupply: (unit.supplies_prerequisite_for?.length ?? 0) > 0,
        isFreeform: Boolean(
          unit.freeform_override === true ||
            (unit.intentional_variance_reason &&
              unit.intentional_variance_reason.trim().length > 0),
        ),
      });
    }

    return out;
  }, [rawOutline, rawEpisodes, chapterTrackCount]);

  return (
    <section
      className="structure-subgrid-band structure-story-units-band"
      data-subgrid-band="storyUnits"
      aria-label={t('structure.bands.storyUnits')}
    >
      <div className="structure-subgrid-band__label" style={{ gridColumn: 1, gridRow: 1 }}>
        <span className="structure-subgrid-band__title">{t('structure.bands.storyUnits')}</span>
        <span className="structure-subgrid-band__count">{spans.length}</span>
      </div>

      {spans.length === 0 ? (
        <div
          className="structure-subgrid-band__empty"
          style={{ gridColumn: `2 / ${Math.max(3, chapterTrackCount + 2)}`, gridRow: 1 }}
        >
          {t('structure.storyUnitsBand.empty')}
        </div>
      ) : (
        spans.map((span, idx) => {
          const isFocused = activeFocusUnitId === span.unit.id;
          const chapterRangeLabel =
            span.fromCol === span.toCol
              ? t('structure.workbench.chapterColumn', { n: span.fromCol + 1 })
              : t('structure.focus.chapterRangeShort', {
                  from: span.fromCol + 1,
                  to: span.toCol + 1,
                });

          const focusStoryUnit = () =>
            setStructureChapterFocus({
              phaseId: span.unit.phase_ref,
              unitId: span.unit.id,
              chapterFrom: span.fromCol,
              chapterTo: span.toCol,
              label: span.unit.title,
            });

          return (
            <div
              key={span.unit.id}
              className={`structure-story-unit-chip${isFocused ? ' structure-story-unit-chip--focused' : ''}${span.isFreeform ? ' structure-story-unit-chip--freeform' : ''}`}
              style={{
                gridColumn: `${span.fromCol + 2} / ${span.toCol + 3}`,
                gridRow: 1,
              }}
              role="button"
              tabIndex={0}
              aria-pressed={isFocused}
              data-story-unit-id={span.unit.id}
              data-story-unit-index={idx}
              onClick={focusStoryUnit}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  focusStoryUnit();
                }
              }}
            >
              <div className="structure-story-unit-chip__head">
                <span className="structure-story-unit-chip__title" title={span.unit.title}>
                  {span.hasSupply && <FluentIcon name="key" width={12} height={12} />}
                  {span.unit.title}
                </span>
                <span className="structure-story-unit-chip__range">{chapterRangeLabel}</span>
              </div>
              <div className="structure-story-unit-chip__meta">
                {span.unit.plot_mode && (
                  <span className="structure-story-unit-chip__tag">{span.unit.plot_mode}</span>
                )}
                {span.phases.length > 0 && (
                  <span className="structure-story-unit-chip__phases">
                    {span.phases.map((p) => PHASE_CHAR[p]).join('·')}
                  </span>
                )}
                {span.isFreeform && (
                  <Tooltip
                    label={
                      span.unit.intentional_variance_reason
                        ? `${INTENTIONAL_VARIANCE_BADGE_PREFIX}：${span.unit.intentional_variance_reason}`
                        : INTENTIONAL_VARIANCE_BADGE_PREFIX
                    }
                  >
                    <span
                      className="structure-reservoir-override-pill"
                      data-freeform-override="true"
                    >
                      <FluentIcon name="sparkle" width={12} height={12} />
                    </span>
                  </Tooltip>
                )}
                <Button
                  size={controlSize.compact}
                  appearance="subtle"
                  className="structure-story-unit-chip__jump"
                  data-action="story-unit-jump-outline"
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpToOutlineFromStructure({
                      section: 'storyUnit',
                      phaseId: span.unit.phase_ref,
                      unitId: span.unit.id,
                    });
                  }}
                >
                  {t('structure.storyUnitsBand.openInOutline')}
                </Button>
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}
