import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FUNCTIONAL_CHARACTER_ROLE_VOCAB,
  PERSONA_APPROACH_VOCAB,
  applyGrowthCurveActions,
  checkCharacterTierCompleteness,
  dramaticMisalignmentSchema,
  growthCurveFieldSchema,
  growthCurveSchema,
  isAssetCardLocked,
  resolveEffectiveCharacterTier,
  type AssetCard,
  type CharacterAssetCard,
  type CharacterTier,
  type DramaticMisalignment,
  type DramaticMisalignmentKind,
  type GrowthCurve,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { isReducedMotion } from '../../shared/components/motion';
import { promoteCharacterToActiveActor } from '../../shared/api/worldSim';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  CHARACTER_TIER_VALUES,
  DRAMATIC_MISALIGNMENT_KIND_VALUES,
  characterTierLabelFor,
  dramaticMisalignmentKindLabelFor,
  labelFor,
  vocabFor,
  type Translate,
} from './fieldSpec';
import { commitTextField, getPathValue, setPathValue } from './formCardOps';
import { FormChipsControl, FormSelectControl, FormTextControl } from './formControls';
import { formatCharacterTierAnchorLabel } from './characterTierI18n';
import {
  GrowthCurveFourBeatEditor,
  buildNextFourBeatJourney,
  type FourBeatKey,
} from './GrowthCurveFourBeatEditor';

export const CHARACTER_PROMOTION_ORDER: Record<CharacterTier, CharacterTier | null> = {
  C: 'B',
  B: 'A',
  A: 'S',
  S: null,
};

export function promoteCharacterCardTier(
  card: CharacterAssetCard,
  currentEffectiveTier: CharacterTier,
): CharacterAssetCard | null {
  const nextTier = CHARACTER_PROMOTION_ORDER[currentEffectiveTier];
  if (!nextTier) return null;
  let updated = setPathValue(card, 'characterTier', nextTier) as CharacterAssetCard | null;
  if (!updated) {
    updated = { ...card, characterTier: nextTier };
  }
  if ((nextTier === 'S' || nextTier === 'A') && updated.tier === 'micro') {
    updated = { ...updated, tier: 'core' };
  }
  return updated;
}

export function normalizeGrowthCurveList(raw: unknown): GrowthCurve[] {
  if (!raw || typeof raw !== 'object') return [];
  const fullParsed = growthCurveFieldSchema.safeParse(raw);
  if (fullParsed.success) return fullParsed.data;
  if (Array.isArray(raw)) {
    const out: GrowthCurve[] = [];
    for (const item of raw) {
      const single = growthCurveSchema.safeParse(item);
      if (single.success) out.push(single.data);
    }
    return out;
  }
  return [];
}

export function findCharacterGrowthCurve(raw: unknown, cardId: string): GrowthCurve | null {
  const curves = normalizeGrowthCurveList(raw);
  return curves.find((c) => c.character_id === cardId) ?? null;
}

function resolveGroupKeyForSuggestedPath(path: string): string {
  if (path === 'growth_curve') return 'characterTierStudio';
  if (path === 'summary') return 'summary';
  if (path === 'name') return 'summary';
  return path.split('.')[0] || 'personality';
}

type DramaticMisalignmentDraft = {
  kind: DramaticMisalignmentKind;
  innerTraitOrSkill: string;
  outerRoleOrContext: string;
  triggerSceneCues: string[];
  expectedIronyPayoff: string;
};

function createMisalignmentDraft(raw: DramaticMisalignment | undefined): DramaticMisalignmentDraft {
  return {
    kind: raw?.kind ?? 'skill_scene_mismatch',
    innerTraitOrSkill: raw?.innerTraitOrSkill ?? '',
    outerRoleOrContext: raw?.outerRoleOrContext ?? '',
    triggerSceneCues: Array.isArray(raw?.triggerSceneCues) ? [...raw.triggerSceneCues] : [],
    expectedIronyPayoff: raw?.expectedIronyPayoff ?? '',
  };
}

export interface CharacterTierStudioSectionProps {
  card: CharacterAssetCard;
  growthCurveRaw?: unknown;
  readOnly?: boolean;
  growthCurveLocked?: boolean;
  cTierExpanded: boolean;
  onToggleCTierExpanded: () => void;
  onSaveCard: (next: AssetCard | null) => void;
  onSaveGrowthCurve?: (nextCurves: GrowthCurve[]) => void;
  onJumpToGroup?: (groupKey: string) => void;
  projectPath?: string;
  chessAgendaSectionRef?: (el: HTMLElement | null) => void;
  t: Translate;
}

export function CharacterTierStudioSection({
  card,
  growthCurveRaw,
  readOnly = false,
  growthCurveLocked,
  cTierExpanded,
  onToggleCTierExpanded,
  onSaveCard,
  onSaveGrowthCurve,
  onJumpToGroup,
  projectPath,
  chessAgendaSectionRef,
  t,
}: CharacterTierStudioSectionProps) {
  const effectiveTier = useMemo(
    () => resolveEffectiveCharacterTier(card, growthCurveRaw),
    [card, growthCurveRaw],
  );
  const completeness = useMemo(
    () => checkCharacterTierCompleteness(card, growthCurveRaw),
    [card, growthCurveRaw],
  );
  const matchedCurve = useMemo(
    () => findCharacterGrowthCurve(growthCurveRaw, card.id),
    [growthCurveRaw, card.id],
  );
  const growthSectionRef = useRef<HTMLDivElement | null>(null);

  const worldSimDashboard = useAppStore((s) => s.worldSimDashboard);
  const storeProjectPath = useAppStore((s) => s.currentProject?.path);
  const storeGrowthCurveLocked = useAppStore((s) => s.fieldMetadata.growth_curve?.locked === true);
  const storeIsSandboxShowcase = useAppStore((s) =>
    Boolean((s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase),
  );
  const effectiveGrowthCurveLocked = growthCurveLocked ?? storeGrowthCurveLocked;
  const growthCurveReadOnly = readOnly || effectiveGrowthCurveLocked || storeIsSandboxShowcase;
  const promoteActorToActive = useAppStore((s) => s.promoteActorToActive);
  const loadWorldSimDashboard = useAppStore((s) => s.loadWorldSimDashboard);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const setProjectTreeOpen = useAppStore((s) => s.setProjectTreeOpen);
  const setWorldActiveTab = useAppStore((s) => s.setWorldActiveTab);
  const openCharacterGraph = useAppStore((s) => s.openCharacterGraph);

  const effectiveProjectPath = projectPath ?? storeProjectPath;
  const isActivePlayerTier = effectiveTier === 'S' || effectiveTier === 'A';
  const isCardLocked = isAssetCardLocked(card);

  const matchedActorClock = useMemo(
    () => worldSimDashboard?.activeActorClocks.find((c) => c.actorId === card.id) ?? null,
    [worldSimDashboard, card.id],
  );
  const matchedPromotion = useMemo(
    () =>
      isActivePlayerTier
        ? null
        : (worldSimDashboard?.promotionRecommendations.find((r) => r.characterId === card.id) ??
          null),
    [isActivePlayerTier, worldSimDashboard, card.id],
  );
  const promotionReasonText = useMemo(() => {
    if (!matchedPromotion) return '';
    const parts: string[] = [];
    if (matchedPromotion.sTierCausalEdgeCount > 0)
      parts.push(
        t('settingLocksTimeline.chessCard.promoteReasonSTierEdges', {
          count: matchedPromotion.sTierCausalEdgeCount,
        }),
      );
    if (matchedPromotion.presentChapters > 0)
      parts.push(
        t('settingLocksTimeline.chessCard.promoteReasonChapters', {
          count: matchedPromotion.presentChapters,
        }),
      );
    if (matchedPromotion.stateChangedChapters > 0)
      parts.push(
        t('settingLocksTimeline.chessCard.promoteReasonStateChanges', {
          count: matchedPromotion.stateChangedChapters,
        }),
      );
    if (parts.length === 0 && matchedPromotion.totalCoarseMentions > 0)
      parts.push(
        t('settingLocksTimeline.chessCard.promoteReasonMentions', {
          count: matchedPromotion.totalCoarseMentions,
        }),
      );
    if (parts.length === 0) return t('settingLocksTimeline.chessCard.promoteDefaultReason');
    return t('settingLocksTimeline.chessCard.promoteReasonTemplate', {
      name: matchedPromotion.characterName || card.name,
      tier: matchedPromotion.fromTier,
      reasons: parts.join(t('settingLocksTimeline.chessCard.promoteReasonSeparator')),
    });
  }, [matchedPromotion, card.name, t]);

  const [misalignmentOpen, setMisalignmentOpen] = useState(Boolean(card.dramaticMisalignment));
  const [misalignmentDraft, setMisalignmentDraft] = useState<DramaticMisalignmentDraft>(() =>
    createMisalignmentDraft(card.dramaticMisalignment),
  );
  const [promoteConfirmOpen, setPromoteConfirmOpen] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [dismissedPromotionIds, setDismissedPromotionIds] = useState<Record<string, true>>({});

  useEffect(() => {
    setMisalignmentOpen(Boolean(card.dramaticMisalignment));
    setMisalignmentDraft(createMisalignmentDraft(card.dramaticMisalignment));
    setPromoteConfirmOpen(false);
  }, [card.id]);

  useEffect(() => {
    if (card.dramaticMisalignment) {
      setMisalignmentOpen(true);
      setMisalignmentDraft(createMisalignmentDraft(card.dramaticMisalignment));
    }
  }, [card.dramaticMisalignment]);

  const misalignmentComplete = useMemo(
    () =>
      dramaticMisalignmentSchema.safeParse({
        kind: misalignmentDraft.kind,
        innerTraitOrSkill: misalignmentDraft.innerTraitOrSkill.trim(),
        outerRoleOrContext: misalignmentDraft.outerRoleOrContext.trim(),
        triggerSceneCues: misalignmentDraft.triggerSceneCues
          .map((c) => c.trim())
          .filter(Boolean)
          .slice(0, 6),
        expectedIronyPayoff: misalignmentDraft.expectedIronyPayoff.trim(),
      }).success,
    [misalignmentDraft],
  );

  const updateMisalignmentDraft = (patch: Partial<DramaticMisalignmentDraft>) => {
    if (readOnly) return;
    const next: DramaticMisalignmentDraft = {
      ...misalignmentDraft,
      ...patch,
    };
    setMisalignmentDraft(next);
    const parsed = dramaticMisalignmentSchema.safeParse({
      kind: next.kind,
      innerTraitOrSkill: next.innerTraitOrSkill.trim(),
      outerRoleOrContext: next.outerRoleOrContext.trim(),
      triggerSceneCues: next.triggerSceneCues
        .map((c) => c.trim())
        .filter(Boolean)
        .slice(0, 6),
      expectedIronyPayoff: next.expectedIronyPayoff.trim(),
    });
    if (parsed.success) {
      onSaveCard(setPathValue(card, 'dramaticMisalignment', parsed.data));
    }
  };

  const handleClearMisalignment = () => {
    if (readOnly) return;
    setMisalignmentOpen(false);
    setMisalignmentDraft(createMisalignmentDraft(undefined));
    if (card.dramaticMisalignment !== undefined) {
      onSaveCard(setPathValue(card, 'dramaticMisalignment', undefined));
    }
  };

  const handleOpenUndercurrentClock = () => {
    setProjectTreeOpen(true);
    setActiveSidebarPanel('world');
    setWorldActiveTab('undercurrent');
    void loadWorldSimDashboard();
  };

  const handleOpenCharacterGraph = () => {
    if (!effectiveProjectPath) return;
    openCharacterGraph(effectiveProjectPath, card.id);
  };

  const handleConfirmPromoteToActiveActor = async () => {
    if (readOnly || isCardLocked || promoting) return;
    setPromoting(true);
    try {
      const payload = {
        characterId: card.id,
        confirmedByAuthor: true as const,
        ...(card.npcAutonomy?.independentAgenda?.trim()
          ? { initialAgendaTitle: card.npcAutonomy.independentAgenda.trim() }
          : {}),
      };
      const res = storeProjectPath
        ? await promoteActorToActive(payload)
        : effectiveProjectPath
          ? await promoteCharacterToActiveActor({ ...payload, projectPath: effectiveProjectPath })
          : { ok: false, error: 'no active project' };
      if (res.blockedByLock) {
        useToastStore
          .getState()
          .showToast(t('settingLocksTimeline.chessCard.promoteBlockedToast'), 'warning');
        setPromoteConfirmOpen(false);
        return;
      }
      if (!res.ok) {
        useToastStore
          .getState()
          .showToast(t('settingLocksTimeline.chessCard.promoteFailedToast'), 'error');
        return;
      }
      let nextCard = setPathValue(card, 'characterTier', 'A') as CharacterAssetCard;
      if (nextCard.tier === 'micro') {
        nextCard = { ...nextCard, tier: 'core' };
      }
      onSaveCard(nextCard);
      setPromoteConfirmOpen(false);
      useToastStore
        .getState()
        .showToast(
          t('settingLocksTimeline.chessCard.promoteSuccessToast', { name: card.name }),
          'success',
        );
    } finally {
      setPromoting(false);
    }
  };

  const latestOffstageSummary = useMemo(() => {
    if (!matchedActorClock) return null;
    const moves = matchedActorClock.recentMoves;
    if (moves && moves.length > 0) {
      return moves[moves.length - 1]?.summary ?? null;
    }
    return matchedActorClock.nextCollisionHint ?? matchedActorClock.privateScheme ?? null;
  }, [matchedActorClock]);

  const scrollToGrowthCurveSection = () => {
    const el = growthSectionRef.current;
    if (!el) return;
    el.scrollIntoView?.({
      block: 'center',
      behavior: isReducedMotion() ? 'auto' : 'smooth',
    });
    const focusTarget = el.querySelector<HTMLElement>(
      '[data-character-init-growth-curve], input, textarea, button',
    );
    focusTarget?.focus?.({ preventScroll: true });
  };

  const explicitTier = card.characterTier;
  const nextPromoteTier = CHARACTER_PROMOTION_ORDER[effectiveTier];
  const isCTierMinimal = explicitTier === 'C' && !cTierExpanded;

  const currentFunctionalRole =
    typeof card.basics?.functionalRole === 'string' ? card.basics.functionalRole.trim() : '';
  const currentPersonaApproach =
    typeof card.personality?.personaApproach === 'string'
      ? card.personality.personaApproach.trim()
      : '';

  const handleSelectTier = (tier: CharacterTier) => {
    if (readOnly) return;
    if (explicitTier === tier) return;
    onSaveCard(setPathValue(card, 'characterTier', tier));
  };

  const handleResetAuto = () => {
    if (readOnly || explicitTier === undefined) return;
    onSaveCard(setPathValue(card, 'characterTier', undefined));
  };

  const handlePromote = () => {
    if (readOnly || !nextPromoteTier) return;
    const promoted = promoteCharacterCardTier(card, effectiveTier);
    if (promoted) {
      onSaveCard(promoted);
    }
  };

  const handleQuickFunctionalRole = (roleValue: string) => {
    if (readOnly) return;
    const nextVal = currentFunctionalRole === roleValue ? '' : roleValue;
    onSaveCard(commitTextField(card, 'basics.functionalRole', nextVal));
  };

  const handleQuickPersonaApproach = (approachValue: string) => {
    if (readOnly) return;
    const nextVal = currentPersonaApproach === approachValue ? '' : approachValue;
    onSaveCard(commitTextField(card, 'personality.personaApproach', nextVal));
  };

  const handleInitGrowthCurve = () => {
    if (growthCurveReadOnly || !onSaveGrowthCurve) return;
    const baseCurves = normalizeGrowthCurveList(growthCurveRaw);
    const seedStart =
      (typeof card.summary === 'string' && card.summary.trim().length > 0
        ? card.summary.trim()
        : card.name.trim()) || card.id;
    const next = applyGrowthCurveActions(baseCurves, [
      {
        op: 'add_curve',
        curve: {
          character_id: card.id,
          start_state: seedStart,
          ...(card.desireAndBottomline?.coreDesire?.trim()
            ? { desire: card.desireAndBottomline.coreDesire.trim() }
            : {}),
        },
      },
    ]);
    onSaveGrowthCurve(next);
  };

  const commitGrowthCurveField = (
    field: 'start_state' | 'wound_or_lack' | 'desire' | 'need' | 'end_state',
    rawValue: string,
  ) => {
    if (growthCurveReadOnly || !onSaveGrowthCurve || !matchedCurve) return;
    const trimmed = rawValue.trim();
    if (field === 'start_state' && !trimmed) return;
    const baseCurves = normalizeGrowthCurveList(growthCurveRaw);
    const next = applyGrowthCurveActions(baseCurves, [
      {
        op: 'update_curve',
        character_id: card.id,
        patch: {
          [field]: field === 'start_state' ? trimmed : trimmed || undefined,
        },
      },
    ]);
    onSaveGrowthCurve(next);
  };

  const commitFourBeatField = (beat: FourBeatKey, rawValue: string) => {
    if (growthCurveReadOnly || !onSaveGrowthCurve || !matchedCurve) return;
    const nextFourBeat = buildNextFourBeatJourney(matchedCurve.fourBeatJourney, beat, rawValue);
    const baseCurves = normalizeGrowthCurveList(growthCurveRaw);
    const next = applyGrowthCurveActions(baseCurves, [
      {
        op: 'update_curve',
        character_id: card.id,
        patch: {
          fourBeatJourney: nextFourBeat,
        },
      },
    ]);
    onSaveGrowthCurve(next);
  };

  return (
    <section
      className={`card-form-sect card-form-sect-char-tier is-tier-${effectiveTier}`}
      data-character-tier-studio
      data-effective-character-tier={effectiveTier}
      data-explicit-character-tier={explicitTier ?? 'auto'}
    >
      <div className="card-form-char-tier-top">
        <div className="card-form-char-tier-title-wrap">
          <span className="card-form-sect-title">{labelFor('character', 'characterTier', t)}</span>
          {explicitTier === undefined && (
            <span className="card-form-char-tier-auto-badge" data-character-tier-auto-badge>
              {t('settingPage.characterTier.autoBadge', { tier: effectiveTier })}
            </span>
          )}
          <span
            className={`card-form-char-tier-completeness${completeness.complete ? ' is-complete' : ''}`}
            data-character-tier-completeness={`${completeness.satisfiedCount}/${completeness.requiredCount}`}
            data-character-tier-complete={completeness.complete ? 'true' : 'false'}
          >
            {completeness.complete
              ? t('settingPage.characterTier.completenessReady')
              : t('settingPage.characterTier.completenessLabel', {
                  satisfied: completeness.satisfiedCount,
                  required: completeness.requiredCount,
                })}
          </span>
        </div>

        <div className="card-form-char-tier-actions">
          {nextPromoteTier ? (
            <Button
              size="small"
              appearance="primary"
              disabled={readOnly}
              icon={<FluentIcon name="sparkle" />}
              data-character-tier-promote={nextPromoteTier}
              onClick={handlePromote}
            >
              {t('settingPage.characterTier.promoteTo', { tier: nextPromoteTier })}
            </Button>
          ) : (
            <span
              className={`card-form-char-tier-max${completeness.complete ? '' : ' is-pending'}`}
              data-character-tier-max={completeness.complete ? 'complete' : 'incomplete'}
            >
              {completeness.complete
                ? t('settingPage.characterTier.maxTierReached')
                : t('settingPage.characterTier.tierSIncomplete')}
            </span>
          )}
          {explicitTier !== undefined && !readOnly && (
            <Button
              size="small"
              appearance="subtle"
              data-character-tier-reset-auto
              onClick={handleResetAuto}
            >
              {t('settingPage.characterTier.resetAuto')}
            </Button>
          )}
        </div>
      </div>

      {/* S / A / B / C 档位胶囊（button + aria-pressed，零额外 radio/combobox 角色） */}
      <div
        className="card-form-pill-group card-form-char-tier-pills"
        role="group"
        aria-label={labelFor('character', 'characterTier', t)}
      >
        {CHARACTER_TIER_VALUES.map((tier) => {
          const active = effectiveTier === tier;
          const isExplicit = explicitTier === tier;
          return (
            <button
              key={tier}
              type="button"
              aria-pressed={isExplicit}
              disabled={readOnly}
              className={`card-form-pill-btn card-form-char-tier-pill${active ? ' is-checked' : ''}${isExplicit ? ' is-explicit' : ''}`}
              data-character-tier-option={tier}
              onClick={() => handleSelectTier(tier)}
            >
              {characterTierLabelFor(tier, t)}
            </button>
          );
        })}
      </div>

      {/* Wave 9A Batch 9A.3：S/A 级顶置活棋手独立议程与底线卡片（与底部第 9 组去重互斥） */}
      {isActivePlayerTier && (
        <div
          ref={chessAgendaSectionRef}
          className="card-form-chess-agenda"
          data-character-chess-agenda
          data-tier={effectiveTier}
        >
          <div className="card-form-chess-agenda__head">
            <div className="card-form-chess-agenda__title-group">
              <h4 className="card-form-chess-agenda__title">
                {t('settingLocksTimeline.chessCard.title')}
              </h4>
              <span className="card-form-chess-agenda__pill" data-chess-tier-pill={effectiveTier}>
                {effectiveTier === 'S'
                  ? t('settingLocksTimeline.chessCard.tierBadgeS')
                  : t('settingLocksTimeline.chessCard.tierBadgeA')}
              </span>
              {matchedActorClock && (
                <span className="card-form-chess-agenda__pill card-form-chess-agenda__pill--active">
                  {t('settingLocksTimeline.chessCard.activeBadge')}
                </span>
              )}
              {isCardLocked && (
                <span className="card-form-chess-agenda__pill card-form-chess-agenda__pill--locked">
                  <FluentIcon name="shield" />
                  {t('settingLocksTimeline.chessCard.lockedBadge')}
                </span>
              )}
            </div>
            <div className="card-form-chess-agenda__links">
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="history" />}
                data-chess-open-undercurrent
                onClick={handleOpenUndercurrentClock}
              >
                {t('settingLocksTimeline.chessCard.openUndercurrentBtn')}
              </Button>
              {effectiveProjectPath && (
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="people" />}
                  data-chess-open-graph
                  onClick={handleOpenCharacterGraph}
                >
                  {t('settingLocksTimeline.chessCard.openGraphBtn')}
                </Button>
              )}
            </div>
          </div>

          <p className="card-form-chess-agenda__clock-status" data-chess-clock-status>
            {latestOffstageSummary
              ? t('settingLocksTimeline.chessCard.clockStatus', { summary: latestOffstageSummary })
              : t('settingLocksTimeline.chessCard.clockPending')}
          </p>

          <div className="card-form-chess-agenda__grid">
            <div className="card-form-chess-agenda__field card-form-chess-agenda__field--full">
              <span className="card-form-chess-agenda__label">
                {labelFor('character', 'npcAutonomy.independentAgenda', t)}
              </span>
              <FormTextControl
                multiline
                rows={2}
                label={labelFor('character', 'npcAutonomy.independentAgenda', t)}
                value={getPathValue(card, 'npcAutonomy.independentAgenda')}
                disabled={readOnly}
                onCommit={(raw) => {
                  onSaveCard(commitTextField(card, 'npcAutonomy.independentAgenda', raw));
                }}
              />
            </div>

            <div className="card-form-chess-agenda__field">
              <span className="card-form-chess-agenda__label">
                {labelFor('character', 'npcAutonomy.localSuperiority', t)}
              </span>
              <FormTextControl
                label={labelFor('character', 'npcAutonomy.localSuperiority', t)}
                value={getPathValue(card, 'npcAutonomy.localSuperiority')}
                disabled={readOnly}
                onCommit={(raw) => {
                  onSaveCard(commitTextField(card, 'npcAutonomy.localSuperiority', raw));
                }}
              />
            </div>

            <div className="card-form-chess-agenda__field">
              <span className="card-form-chess-agenda__label">
                {labelFor('character', 'npcAutonomy.resourceCeiling', t)}
              </span>
              <FormTextControl
                label={labelFor('character', 'npcAutonomy.resourceCeiling', t)}
                value={getPathValue(card, 'npcAutonomy.resourceCeiling')}
                disabled={readOnly}
                onCommit={(raw) => {
                  onSaveCard(commitTextField(card, 'npcAutonomy.resourceCeiling', raw));
                }}
              />
            </div>

            <div className="card-form-chess-agenda__field card-form-chess-agenda__field--full">
              <span className="card-form-chess-agenda__label">
                {labelFor('character', 'npcAutonomy.flipPrerequisites', t)}
              </span>
              <FormTextControl
                multiline
                rows={2}
                label={labelFor('character', 'npcAutonomy.flipPrerequisites', t)}
                value={getPathValue(card, 'npcAutonomy.flipPrerequisites')}
                disabled={readOnly}
                onCommit={(raw) => {
                  onSaveCard(commitTextField(card, 'npcAutonomy.flipPrerequisites', raw));
                }}
              />
            </div>
          </div>

          {/* 可选戏剧错位配置区（dramaticMisalignment） */}
          <div className="card-form-misalignment" data-character-dramatic-misalignment>
            <div className="card-form-misalignment__head">
              <span className="card-form-misalignment__title">
                {t('settingLocksTimeline.chessCard.misalignmentTitle')}
              </span>
              {!misalignmentOpen ? (
                <Button
                  size="small"
                  appearance="subtle"
                  disabled={readOnly}
                  data-misalignment-open
                  onClick={() => setMisalignmentOpen(true)}
                >
                  {t('settingLocksTimeline.chessCard.misalignmentAddBtn')}
                </Button>
              ) : (
                <Button
                  size="small"
                  appearance="subtle"
                  disabled={readOnly}
                  data-misalignment-clear
                  onClick={handleClearMisalignment}
                >
                  {t('settingLocksTimeline.chessCard.misalignmentClearBtn')}
                </Button>
              )}
            </div>

            {!misalignmentOpen ? (
              <p className="card-form-misalignment__hint">
                {t('settingLocksTimeline.chessCard.misalignmentHint')}
              </p>
            ) : (
              <div className="card-form-chess-agenda__grid" data-misalignment-editor>
                <div className="card-form-chess-agenda__field card-form-chess-agenda__field--full">
                  <span className="card-form-chess-agenda__label">
                    {t('settingLocksTimeline.chessCard.misalignmentKindLabel')}
                  </span>
                  <div
                    className="card-form-pill-group"
                    role="group"
                    aria-label={t('settingLocksTimeline.chessCard.misalignmentKindLabel')}
                  >
                    {DRAMATIC_MISALIGNMENT_KIND_VALUES.map((kind) => {
                      const active = misalignmentDraft.kind === kind;
                      return (
                        <button
                          key={kind}
                          type="button"
                          aria-pressed={active}
                          disabled={readOnly}
                          className={`card-form-pill-btn${active ? ' is-checked' : ''}`}
                          data-misalignment-kind={kind}
                          onClick={() => updateMisalignmentDraft({ kind })}
                        >
                          {dramaticMisalignmentKindLabelFor(kind, t)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="card-form-chess-agenda__field">
                  <span className="card-form-chess-agenda__label">
                    {labelFor('character', 'dramaticMisalignment.innerTraitOrSkill', t)}
                  </span>
                  <FormTextControl
                    label={labelFor('character', 'dramaticMisalignment.innerTraitOrSkill', t)}
                    value={misalignmentDraft.innerTraitOrSkill}
                    disabled={readOnly}
                    onCommit={(raw) => updateMisalignmentDraft({ innerTraitOrSkill: raw })}
                  />
                </div>

                <div className="card-form-chess-agenda__field">
                  <span className="card-form-chess-agenda__label">
                    {labelFor('character', 'dramaticMisalignment.outerRoleOrContext', t)}
                  </span>
                  <FormTextControl
                    label={labelFor('character', 'dramaticMisalignment.outerRoleOrContext', t)}
                    value={misalignmentDraft.outerRoleOrContext}
                    disabled={readOnly}
                    onCommit={(raw) => updateMisalignmentDraft({ outerRoleOrContext: raw })}
                  />
                </div>

                <div className="card-form-chess-agenda__field card-form-chess-agenda__field--full">
                  <span className="card-form-chess-agenda__label">
                    {labelFor('character', 'dramaticMisalignment.triggerSceneCues', t)}
                  </span>
                  <FormChipsControl
                    label={labelFor('character', 'dramaticMisalignment.triggerSceneCues', t)}
                    value={misalignmentDraft.triggerSceneCues}
                    disabled={readOnly}
                    t={t}
                    onAdd={(item) => {
                      const trimmed = item.trim();
                      if (!trimmed || misalignmentDraft.triggerSceneCues.includes(trimmed)) return;
                      updateMisalignmentDraft({
                        triggerSceneCues: [...misalignmentDraft.triggerSceneCues, trimmed].slice(
                          0,
                          6,
                        ),
                      });
                    }}
                    onRemove={(item) => {
                      updateMisalignmentDraft({
                        triggerSceneCues: misalignmentDraft.triggerSceneCues.filter(
                          (c) => c !== item,
                        ),
                      });
                    }}
                  />
                </div>

                <div className="card-form-chess-agenda__field card-form-chess-agenda__field--full">
                  <span className="card-form-chess-agenda__label">
                    {labelFor('character', 'dramaticMisalignment.expectedIronyPayoff', t)}
                  </span>
                  <FormTextControl
                    multiline
                    rows={2}
                    label={labelFor('character', 'dramaticMisalignment.expectedIronyPayoff', t)}
                    value={misalignmentDraft.expectedIronyPayoff}
                    disabled={readOnly}
                    onCommit={(raw) => updateMisalignmentDraft({ expectedIronyPayoff: raw })}
                  />
                </div>

                {!misalignmentComplete && (
                  <p className="card-form-misalignment__hint card-form-chess-agenda__field--full">
                    {t('settingLocksTimeline.chessCard.misalignmentIncompleteHint')}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* B/C 级角色保持零噪音；仅命中 promotionRecommendation 时才浮现柔和晋升带 */}
      {!isActivePlayerTier && matchedPromotion && !dismissedPromotionIds[card.id] && (
        <div className="card-form-promote-banner" data-character-promotion-banner>
          <div className="card-form-promote-banner__row">
            <div className="card-form-promote-banner__copy">
              <span className="card-form-promote-banner__title">
                {t('settingLocksTimeline.chessCard.promoteTitle')}
              </span>
              <p className="card-form-promote-banner__desc">{promotionReasonText}</p>
              {isCardLocked && (
                <p className="card-form-promote-banner__lock-note" data-promotion-lock-notice>
                  {t('settingLocksTimeline.chessCard.promoteLockedNotice')}
                </p>
              )}
            </div>
            <div className="card-form-promote-banner__actions">
              <Button
                size="small"
                appearance="primary"
                disabled={readOnly || isCardLocked || promoting}
                data-character-promote-active-actor
                onClick={() => setPromoteConfirmOpen(true)}
              >
                {t('settingLocksTimeline.chessCard.promoteBtn')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                disabled={promoting}
                data-character-promote-dismiss
                onClick={() => setDismissedPromotionIds((prev) => ({ ...prev, [card.id]: true }))}
              >
                {t('settingLocksTimeline.chessCard.promoteDismissBtn')}
              </Button>
            </div>
          </div>

          {promoteConfirmOpen && !isCardLocked && (
            <div className="card-form-promote-banner__confirm" data-character-promote-confirm-box>
              <span className="card-form-promote-banner__title">
                {t('settingLocksTimeline.chessCard.promoteConfirmTitle', { name: card.name })}
              </span>
              <p className="card-form-promote-banner__desc">
                {t('settingLocksTimeline.chessCard.promoteConfirmHint')}
              </p>
              <div className="card-form-promote-banner__actions">
                <Button
                  size="small"
                  appearance="primary"
                  disabled={readOnly || promoting}
                  data-character-promote-confirm-btn
                  onClick={() => {
                    void handleConfirmPromoteToActiveActor();
                  }}
                >
                  {t('settingLocksTimeline.chessCard.promoteConfirmAction')}
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  disabled={promoting}
                  onClick={() => setPromoteConfirmOpen(false)}
                >
                  {t('settingLocksTimeline.chessCard.promoteCancelAction')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 缺失锚点直达导航 */}
      {!completeness.complete && completeness.missingDetails.length > 0 && (
        <div className="card-form-char-tier-missing" data-character-tier-missing-list>
          <span className="card-form-char-tier-missing-label">
            {t('settingPage.characterTier.missingPrefix')}
          </span>
          {completeness.missingDetails.map((issue) => {
            const firstPath = issue.suggestedFieldPaths[0] ?? 'personality';
            const groupKey = resolveGroupKeyForSuggestedPath(firstPath);
            return (
              <button
                key={issue.anchorKey}
                type="button"
                className="card-form-missing-anchor-chip"
                data-character-missing-anchor={issue.anchorKey}
                onClick={() => {
                  if (issue.anchorKey === 'growth_curve') {
                    scrollToGrowthCurveSection();
                    return;
                  }
                  onJumpToGroup?.(groupKey);
                }}
              >
                {formatCharacterTierAnchorLabel(
                  completeness.tier,
                  issue.anchorKey,
                  issue.labelZh, // i18n-guard-allow: fallback arg for localized formatter
                  t,
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* 功能人物定位快选（8 类定位胶囊） */}
      <div className="card-form-char-quick-block" data-character-quick-functional-role>
        <span className="card-form-field-label">
          {t('settingPage.characterTier.quickFunctionalRole')}
        </span>
        <div className="card-form-pill-group">
          {FUNCTIONAL_CHARACTER_ROLE_VOCAB.map((entry) => {
            const selected = currentFunctionalRole === entry.value;
            return (
              <button
                key={entry.value}
                type="button"
                aria-pressed={selected}
                disabled={readOnly}
                title={entry.gloss}
                className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                data-functional-role-chip={entry.value}
                onClick={() => {
                  handleQuickFunctionalRole(entry.value);
                }}
              >
                {entry.value}
              </button>
            );
          })}
        </div>
      </div>

      {/* C 级极简模式：默认仅露 3 项最小字段（名称 + 功能人物定位 + 摘要），支持一键展开或一键晋升 */}
      {explicitTier === 'C' && (
        <div className="card-form-c-tier-bar" data-character-c-tier-bar>
          <span className="card-form-c-tier-notice">
            {t('settingPage.characterTier.cTierMinimalNotice')}
          </span>
          <Button
            size="small"
            appearance="subtle"
            data-character-c-expand
            onClick={onToggleCTierExpanded}
          >
            {cTierExpanded
              ? t('settingPage.characterTier.cTierCollapse')
              : t('settingPage.characterTier.cTierExpandAll')}
          </Button>
        </div>
      )}

      {isCTierMinimal ? (
        <div className="card-form-field" data-character-c-minimal-role>
          <span className="card-form-field-label">
            {labelFor('character', 'basics.functionalRole', t)}
          </span>
          <FormSelectControl
            label={labelFor('character', 'basics.functionalRole', t)}
            value={getPathValue(card, 'basics.functionalRole')}
            suggestions={vocabFor('FUNCTIONAL_CHARACTER_ROLE')}
            disabled={readOnly}
            t={t}
            onCommit={(raw) => {
              onSaveCard(commitTextField(card, 'basics.functionalRole', raw));
            }}
          />
        </div>
      ) : (
        <div className="card-form-char-quick-block" data-character-quick-persona-approach>
          <span className="card-form-field-label">
            {t('settingPage.characterTier.quickPersonaApproach')}
          </span>
          <div className="card-form-pill-group">
            {PERSONA_APPROACH_VOCAB.map((entry) => {
              const selected = currentPersonaApproach === entry.value;
              return (
                <button
                  key={entry.value}
                  type="button"
                  aria-pressed={selected}
                  disabled={readOnly}
                  title={entry.gloss}
                  className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                  data-persona-approach-chip={entry.value}
                  onClick={() => {
                    handleQuickPersonaApproach(entry.value);
                  }}
                >
                  {entry.value}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* S 级专属：独立人物成长曲线（growth_curve）创建与内联编辑 */}
      {effectiveTier === 'S' && (
        <div ref={growthSectionRef} className="card-form-char-growth" data-character-growth-curve>
          <div className="card-form-custom-head">
            <span className="card-form-sect-title">
              {t('settingPage.characterTier.growthCurveTitle')}
            </span>
            {!matchedCurve && onSaveGrowthCurve && !growthCurveReadOnly && (
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="add" />}
                data-character-init-growth-curve
                onClick={handleInitGrowthCurve}
              >
                {t('settingPage.characterTier.growthCurveInitBtn')}
              </Button>
            )}
          </div>
          {!matchedCurve ? (
            <p className="card-form-custom-hint" data-character-growth-curve-empty>
              {t('settingPage.characterTier.growthCurveEmpty')}
            </p>
          ) : (
            <>
              <div className="card-form-fields" data-character-growth-curve-fields>
                <div className="card-form-field">
                  <span className="card-form-field-label">
                    {t('settingPage.characterTier.growthCurveStart')}
                  </span>
                  <FormTextControl
                    label={t('settingPage.characterTier.growthCurveStart')}
                    value={matchedCurve.start_state}
                    disabled={growthCurveReadOnly || !onSaveGrowthCurve}
                    rejectEmpty
                    onCommit={(raw) => {
                      commitGrowthCurveField('start_state', raw);
                    }}
                  />
                </div>
                <div className="card-form-field">
                  <span className="card-form-field-label">
                    {t('settingPage.characterTier.growthCurveWound')}
                  </span>
                  <FormTextControl
                    label={t('settingPage.characterTier.growthCurveWound')}
                    value={matchedCurve.wound_or_lack ?? ''}
                    disabled={growthCurveReadOnly || !onSaveGrowthCurve}
                    onCommit={(raw) => {
                      commitGrowthCurveField('wound_or_lack', raw);
                    }}
                  />
                </div>
                <div className="card-form-field">
                  <span className="card-form-field-label">
                    {t('settingPage.characterTier.growthCurveDesire')}
                  </span>
                  <FormTextControl
                    label={t('settingPage.characterTier.growthCurveDesire')}
                    value={matchedCurve.desire ?? ''}
                    disabled={growthCurveReadOnly || !onSaveGrowthCurve}
                    onCommit={(raw) => {
                      commitGrowthCurveField('desire', raw);
                    }}
                  />
                </div>
                <div className="card-form-field">
                  <span className="card-form-field-label">
                    {t('settingPage.characterTier.growthCurveNeed')}
                  </span>
                  <FormTextControl
                    label={t('settingPage.characterTier.growthCurveNeed')}
                    value={matchedCurve.need ?? ''}
                    disabled={growthCurveReadOnly || !onSaveGrowthCurve}
                    onCommit={(raw) => {
                      commitGrowthCurveField('need', raw);
                    }}
                  />
                </div>
                <div className="card-form-field card-form-field--full">
                  <span className="card-form-field-label">
                    {t('settingPage.characterTier.growthCurveEnd')}
                  </span>
                  <FormTextControl
                    label={t('settingPage.characterTier.growthCurveEnd')}
                    value={matchedCurve.end_state ?? ''}
                    disabled={growthCurveReadOnly || !onSaveGrowthCurve}
                    onCommit={(raw) => {
                      commitGrowthCurveField('end_state', raw);
                    }}
                  />
                </div>
              </div>
              <GrowthCurveFourBeatEditor
                fourBeatJourney={matchedCurve.fourBeatJourney}
                disabled={growthCurveReadOnly || !onSaveGrowthCurve}
                locked={effectiveGrowthCurveLocked}
                onCommitBeat={commitFourBeatField}
                t={t}
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}
