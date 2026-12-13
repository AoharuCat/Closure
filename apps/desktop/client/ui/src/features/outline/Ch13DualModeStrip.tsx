import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  OPENING_MODES,
  type CreativePhilosophy,
  type OpeningMode,
  type OutlinePhase,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  ProgressBar,
  ToggleButton,
} from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Reference benchmark matching `outline-quality-gates.ts`: ~50 milestones per 3M chars (~60k chars each). */
export const CAPACITY_REFERENCE_CHARS_PER_MILESTONE = 60_000;
export const CAPACITY_REFERENCE_DEFAULT_MILESTONES = 50;
export const CH13_AUTO_COLLAPSE_THRESHOLD = 3;
const CHARS_PER_ESTIMATED_CHAPTER = 3_000;

export type CapacityRulerStatus = 'balanced' | 'sparse' | 'dense' | 'unbounded';

export interface CapacityRulerSummary {
  milestoneCount: number;
  expectedMilestones: number;
  targetWordCount: number | undefined;
  progressRatio: number;
  status: CapacityRulerStatus;
}

export interface MapTransitionBridgeSummary {
  totalTransitions: number;
  bridgedCount: number;
  unbridgedPhases: Array<{ id: string; title: string }>;
}

/** Parse freeform length text (e.g. "300万字", "2.5M", "120w", "500,000") or fall back to estimated chapters. */
export function parseTargetWordCount(
  lengthText: string | undefined,
  estimatedChaptersTotal: number,
): number | undefined {
  if (typeof lengthText === 'string' && lengthText.trim().length > 0) {
    const clean = lengthText.replace(/[,_\s]/g, '').toLowerCase();
    const yi = /(\d+(?:\.\d+)?)亿/.exec(clean);
    if (yi) {
      const n = Number(yi[1]) * 100_000_000;
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
    const wan = /(\d+(?:\.\d+)?)(?:万|w\b)/.exec(clean);
    if (wan) {
      const n = Number(wan[1]) * 10_000;
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
    const millions = /(\d+(?:\.\d+)?)m\b/.exec(clean);
    if (millions) {
      const n = Number(millions[1]) * 1_000_000;
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
    const thousands = /(\d+(?:\.\d+)?)k\b/.exec(clean);
    if (thousands) {
      const n = Number(thousands[1]) * 1_000;
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
    const plain = /(\d{5,})/.exec(clean);
    if (plain) {
      const n = Number(plain[1]);
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
  }
  if (estimatedChaptersTotal >= 30) {
    return estimatedChaptersTotal * CHARS_PER_ESTIMATED_CHAPTER;
  }
  return undefined;
}

/** Pure capacity ruler evaluation aligned with `evaluateOutlineMapTransitionGates`. */
export function evaluateCapacityRuler(input: {
  phases: readonly OutlinePhase[];
  storyUnitsCount: number;
  turningPointsCount: number;
  lengthText?: string;
  structureStrictness?: string;
  openingMode?: OpeningMode;
}): CapacityRulerSummary {
  const estimatedChaptersTotal = input.phases.reduce(
    (sum, p) =>
      sum +
      (typeof p.estimated_chapters === 'number' && p.estimated_chapters > 0
        ? p.estimated_chapters
        : 0),
    0,
  );
  const targetWordCount = parseTargetWordCount(input.lengthText, estimatedChaptersTotal);
  const milestoneCount = Math.max(
    input.phases.length,
    input.storyUnitsCount,
    input.turningPointsCount,
  );
  const expectedMilestones = targetWordCount
    ? Math.max(1, Math.round(targetWordCount / CAPACITY_REFERENCE_CHARS_PER_MILESTONE))
    : CAPACITY_REFERENCE_DEFAULT_MILESTONES;

  let status: CapacityRulerStatus = 'unbounded';
  if (
    input.openingMode !== 'literary_freeform' &&
    input.structureStrictness !== 'literary_freeform' &&
    targetWordCount !== undefined &&
    milestoneCount > 0
  ) {
    const charsPerMilestone = targetWordCount / milestoneCount;
    if (charsPerMilestone > CAPACITY_REFERENCE_CHARS_PER_MILESTONE * 2.2) {
      status = 'sparse';
    } else if (
      targetWordCount >= 120_000 &&
      charsPerMilestone < CAPACITY_REFERENCE_CHARS_PER_MILESTONE * 0.3
    ) {
      status = 'dense';
    } else {
      status = 'balanced';
    }
  } else if (targetWordCount !== undefined && milestoneCount > 0) {
    status = 'unbounded';
  }

  const progressRatio = Math.min(1, milestoneCount / Math.max(1, expectedMilestones));
  return {
    milestoneCount,
    expectedMilestones,
    targetWordCount,
    progressRatio,
    status,
  };
}

function readPhaseMapSignature(phase: OutlinePhase): string | undefined {
  const anchor = phase.spatial_anchor;
  const primaryMap = anchor?.primaryMapId?.trim() ?? '';
  const primaryRegion = anchor?.primaryRegionObjectId?.trim() ?? '';
  const locRefs = Array.isArray(phase.map_location_refs)
    ? phase.map_location_refs
        .map((x) => x.trim())
        .filter(Boolean)
        .sort()
        .join(',')
    : '';
  const powerCeiling = phase.map_power_ceiling?.trim() ?? '';
  const sig = [primaryMap, primaryRegion, locRefs, powerCeiling].filter(Boolean).join('|');
  return sig || undefined;
}

/** Pure map-transition causal bridge check aligned with `evaluateOutlineMapTransitionGates`. */
export function evaluateMapTransitionBridges(
  phases: readonly OutlinePhase[],
): MapTransitionBridgeSummary {
  let totalTransitions = 0;
  let bridgedCount = 0;
  const unbridgedPhases: Array<{ id: string; title: string }> = [];

  for (let i = 1; i < phases.length; i += 1) {
    const prev = phases[i - 1]!;
    const cur = phases[i]!;
    if (cur.freeform_override === true || Boolean(cur.intentional_variance_reason?.trim()))
      continue;

    const prevSig = readPhaseMapSignature(prev);
    const curSig = readPhaseMapSignature(cur);
    const isTransition = Boolean(
      (prevSig && curSig && prevSig !== curSig) ||
        cur.map_transition_trigger?.trim() ||
        prev.map_change_precursors?.next_map_hint?.trim(),
    );
    if (!isTransition) continue;

    totalTransitions += 1;
    const hasCausalBridge = Boolean(cur.boxScriptBudget?.characterCausalBridges?.trim());
    const prevAntagonist = prev.antagonist?.trim() ?? '';
    const curText = `${cur.goal ?? ''} ${cur.antagonist ?? ''} ${cur.hook ?? ''}`;
    const carriesOverPriorTie = Boolean(prevAntagonist && curText.includes(prevAntagonist));

    if (hasCausalBridge || carriesOverPriorTie) {
      bridgedCount += 1;
    } else {
      unbridgedPhases.push({ id: cur.id, title: cur.title?.trim() || cur.id });
    }
  }

  return { totalTransitions, bridgedCount, unbridgedPhases };
}

export interface Ch13DualModeStripProps {
  phases: readonly OutlinePhase[];
  storyUnitsCount: number;
  turningPointsCount: number;
  chapterCount: number;
  projectScopeKey: string | null;
  locked: boolean;
  onOpenPhase?: (phaseId: string) => void;
  t: Translate;
}

/**
 * Wave 19C: Compact Ch1–3 Opening Mode, ~50-milestone/3M-char capacity ruler, and
 * map-transition causal bridge strip mounted in `OutlineEditor`.
 * Auto-collapses cleanly once a project has > 3 chapters (always expandable on demand).
 */
export const Ch13DualModeStrip = memo(function Ch13DualModeStrip({
  phases,
  storyUnitsCount,
  turningPointsCount,
  chapterCount,
  projectScopeKey,
  locked,
  onOpenPhase,
  t,
}: Ch13DualModeStripProps) {
  const bodyId = useId();
  const creativeBrief = useAppStore((s) => s.creativeFields.creative_brief) as
    | (Record<string, unknown> & {
        length?: string;
        rawRequirement?: string;
        structure_strictness?: string;
        creative_philosophy?: CreativePhilosophy;
      })
    | undefined;
  const briefLocked = useAppStore((s) => s.fieldMetadata.creative_brief?.locked ?? false);
  const currentProject = useAppStore((s) => s.currentProject);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const updateField = useAppStore((s) => s.updateField);

  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const modeEditDisabled = locked || briefLocked || isSandboxShowcase;

  const autoCollapse = chapterCount > CH13_AUTO_COLLAPSE_THRESHOLD;
  const [expanded, setExpanded] = useState<boolean>(() => !autoCollapse);
  const prevScopeRef = useRef<string | null>(projectScopeKey);
  const prevAutoCollapseRef = useRef<boolean>(autoCollapse);

  useEffect(() => {
    if (prevScopeRef.current !== projectScopeKey) {
      prevScopeRef.current = projectScopeKey;
      prevAutoCollapseRef.current = autoCollapse;
      setExpanded(!autoCollapse);
      return;
    }
    if (!prevAutoCollapseRef.current && autoCollapse) {
      setExpanded(false);
    }
    prevAutoCollapseRef.current = autoCollapse;
  }, [projectScopeKey, autoCollapse]);

  const openingMode = creativeBrief?.creative_philosophy?.openingMode;

  const capacity = useMemo(
    () =>
      evaluateCapacityRuler({
        phases,
        storyUnitsCount,
        turningPointsCount,
        lengthText: typeof creativeBrief?.length === 'string' ? creativeBrief.length : undefined,
        structureStrictness:
          typeof creativeBrief?.structure_strictness === 'string'
            ? creativeBrief.structure_strictness
            : undefined,
        openingMode,
      }),
    [
      phases,
      storyUnitsCount,
      turningPointsCount,
      creativeBrief?.length,
      creativeBrief?.structure_strictness,
      openingMode,
    ],
  );

  const bridges = useMemo(() => evaluateMapTransitionBridges(phases), [phases]);
  const missingBridgeCount = bridges.unbridgedPhases.length;

  const handleSelectOpeningMode = (mode: OpeningMode) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (modeEditDisabled) return;
    const prevPhilosophy = creativeBrief?.creative_philosophy ?? {};
    const nextMode: OpeningMode | undefined = openingMode === mode ? undefined : mode;
    const nextPhilosophy: CreativePhilosophy = {
      ...prevPhilosophy,
      ...(nextMode ? { openingMode: nextMode } : { openingMode: undefined }),
    };
    if (!nextMode) delete nextPhilosophy.openingMode;
    updateField('creative_brief', {
      ...(creativeBrief ?? {}),
      rawRequirement:
        typeof creativeBrief?.rawRequirement === 'string' ? creativeBrief.rawRequirement : '',
      creative_philosophy: Object.keys(nextPhilosophy).length > 0 ? nextPhilosophy : undefined,
    });
  };

  const capacityBadgeColor =
    capacity.status === 'sparse' || capacity.status === 'dense' ? 'warning' : 'informative';

  const firstUnbridged = bridges.unbridgedPhases[0];

  return (
    <section
      className="outline-ch13-strip"
      data-testid="outline-ch13-dual-mode-strip"
      data-expanded={expanded ? 'true' : 'false'}
      data-auto-collapsed={autoCollapse ? 'true' : 'false'}
      aria-label={t('outlinePage.screenwriting.ch13Strip.title')}
    >
      <div className="outline-ch13-strip__header">
        <div className="outline-ch13-strip__title-row">
          <FluentIcon name="dataUsage" width={14} height={14} />
          <span className="outline-ch13-strip__title">
            {t('outlinePage.screenwriting.ch13Strip.title')}
          </span>
          {openingMode && (
            <Badge
              size="small"
              appearance="tint"
              color="brand"
              data-testid="ch13-opening-mode-badge"
            >
              {t(`outlinePage.screenwriting.ch13Strip.mode_${openingMode}`)}
            </Badge>
          )}
          {!expanded && missingBridgeCount > 0 && (
            <Badge
              size="small"
              appearance="tint"
              color="warning"
              data-testid="ch13-collapsed-bridge-warn"
            >
              {t('outlinePage.screenwriting.ch13Strip.bridgeMissing', {
                missing: missingBridgeCount,
                total: bridges.totalTransitions,
              })}
            </Badge>
          )}
          {!expanded && autoCollapse && (
            <span className="outline-ch13-strip__muted" data-testid="ch13-auto-collapsed-hint">
              {t('outlinePage.screenwriting.ch13Strip.autoCollapsedHint', { count: chapterCount })}
            </span>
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
          aria-controls={expanded ? bodyId : undefined}
          data-testid="ch13-strip-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? t('outlinePage.screenwriting.ch13Strip.collapse')
            : t('outlinePage.screenwriting.ch13Strip.expand')}
        </Button>
      </div>

      <SpringCollapse open={expanded} id={bodyId} className="outline-collapse-motion">
        <div className="outline-ch13-strip__body" data-testid="ch13-strip-body">
          {/* 1. Opening Mode selector */}
          <div className="outline-ch13-strip__cell">
            <span className="outline-ch13-strip__label">
              {t('outlinePage.screenwriting.ch13Strip.openingModeLabel')}
            </span>
            <div
              className="outline-ch13-strip__modes"
              role="group"
              aria-label={t('outlinePage.screenwriting.ch13Strip.openingModeLabel')}
            >
              {OPENING_MODES.map((mode) => {
                const active = openingMode === mode;
                return (
                  <ToggleButton
                    key={mode}
                    size="small"
                    appearance={active ? 'primary' : 'outline'}
                    checked={active}
                    disabled={modeEditDisabled}
                    data-opening-mode={mode}
                    data-testid={`ch13-mode-${mode}`}
                    onClick={() => handleSelectOpeningMode(mode)}
                  >
                    {t(`outlinePage.screenwriting.ch13Strip.mode_${mode}`)}
                  </ToggleButton>
                );
              })}
            </div>
            {openingMode && (
              <p className="outline-ch13-strip__note">
                {t(`outlinePage.screenwriting.ch13Strip.modeDesc_${openingMode}`)}
              </p>
            )}
          </div>

          {/* 2. ~50-milestone / 3M-char capacity ruler */}
          <div className="outline-ch13-strip__cell" data-testid="ch13-capacity-ruler">
            <div className="outline-ch13-strip__cell-head">
              <span className="outline-ch13-strip__label">
                {t('outlinePage.screenwriting.ch13Strip.capacityLabel')}
              </span>
              <Badge
                size="small"
                appearance="tint"
                color={capacityBadgeColor}
                data-capacity-status={capacity.status}
              >
                {t(`outlinePage.screenwriting.ch13Strip.capacityStatus_${capacity.status}`)}
              </Badge>
            </div>
            <div className="outline-ch13-strip__metric-row">
              <span className="outline-ch13-strip__metric">
                {t('outlinePage.screenwriting.ch13Strip.capacityRatio', {
                  current: capacity.milestoneCount,
                  expected: capacity.expectedMilestones,
                })}
              </span>
              {capacity.targetWordCount !== undefined && (
                <span className="outline-ch13-strip__muted">
                  {t('outlinePage.screenwriting.ch13Strip.capacityTargetWords', {
                    wan: Math.max(1, Math.round(capacity.targetWordCount / 10_000)),
                  })}
                </span>
              )}
            </div>
            <ProgressBar
              thickness="medium"
              value={capacity.progressRatio}
              color={
                capacity.status === 'sparse' || capacity.status === 'dense' ? 'warning' : 'brand'
              }
            />
            <p className="outline-ch13-strip__note">
              {t('outlinePage.screenwriting.ch13Strip.capacityRefHint')}
            </p>
          </div>

          {/* 3. Map-transition causal bridge status */}
          <div className="outline-ch13-strip__cell" data-testid="ch13-bridge-status">
            <div className="outline-ch13-strip__cell-head">
              <span className="outline-ch13-strip__label">
                {t('outlinePage.screenwriting.ch13Strip.bridgeLabel')}
              </span>
              {bridges.totalTransitions === 0 ? (
                <span className="outline-ch13-strip__muted">
                  {t('outlinePage.screenwriting.ch13Strip.bridgeNone')}
                </span>
              ) : missingBridgeCount === 0 ? (
                <Badge size="small" appearance="tint" color="success">
                  {t('outlinePage.screenwriting.ch13Strip.bridgeAllLinked', {
                    linked: bridges.bridgedCount,
                    total: bridges.totalTransitions,
                  })}
                </Badge>
              ) : (
                <Badge size="small" appearance="tint" color="warning">
                  {t('outlinePage.screenwriting.ch13Strip.bridgeMissing', {
                    missing: missingBridgeCount,
                    total: bridges.totalTransitions,
                  })}
                </Badge>
              )}
            </div>
            {firstUnbridged && onOpenPhase && (
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="edit" />}
                data-testid={`ch13-bridge-jump-${firstUnbridged.id}`}
                onClick={() => onOpenPhase(firstUnbridged.id)}
              >
                {t('outlinePage.screenwriting.ch13Strip.bridgeJumpBtn', {
                  phase: firstUnbridged.title,
                })}
              </Button>
            )}
          </div>
        </div>
      </SpringCollapse>
    </section>
  );
});
