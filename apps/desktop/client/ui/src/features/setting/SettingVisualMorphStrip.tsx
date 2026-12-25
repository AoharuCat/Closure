import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  AssetCard,
  CardEvolutionStage,
  CharacterAssetCard,
  CharacterMasqueradeItem,
  VisualAssetRecord,
  VisualOpportunityCandidate,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { studioMediaUrl } from '../editor/visualAssets/studio/studioMediaUrl';
import { formatVisualDirectorCandidateRationale } from '../editor/visualAssets/studio/visualDirectorI18n';

export interface SettingVisualHeadAvatarProps {
  card: AssetCard;
  projectPath?: string;
}

export interface SettingVisualMorphStripProps {
  card: AssetCard;
  effectiveCharacterTier: 'S' | 'A' | 'B' | 'C' | null;
  projectPath?: string;
  projectId?: string;
}

function normalizeToken(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function isSafeHostVisualAsset(asset: VisualAssetRecord): boolean {
  return !asset.deletedAt && asset.blurOverride !== 'force_blur' && asset.rail !== 'adult_only';
}

function assetMatchesToken(asset: VisualAssetRecord, token: string): boolean {
  if (!token || !isSafeHostVisualAsset(asset)) return false;
  const hay = `${asset.assetId} ${asset.relativePath}`.toLowerCase();
  return hay.includes(token);
}

function matchAssetForSubject(
  assets: readonly VisualAssetRecord[],
  cardId: string,
  subToken?: string,
): VisualAssetRecord | null {
  const normCard = normalizeToken(cardId);
  const normSub = normalizeToken(subToken);
  if (normSub) {
    const exactBoth = assets.find(
      (a) =>
        isSafeHostVisualAsset(a) && assetMatchesToken(a, normCard) && assetMatchesToken(a, normSub),
    );
    if (exactBoth) return exactBoth;
    const bySub = assets.find((a) => isSafeHostVisualAsset(a) && assetMatchesToken(a, normSub));
    if (bySub) return bySub;
    return null;
  }
  const primary = assets.find((a) => isSafeHostVisualAsset(a) && assetMatchesToken(a, normCard));
  return primary ?? null;
}

function hasTurnaroundSheetAsset(assets: readonly VisualAssetRecord[], cardId: string): boolean {
  const normCard = normalizeToken(cardId);
  return assets.some((a) => {
    if (!isSafeHostVisualAsset(a)) return false;
    const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
    return (
      hay.includes(normCard) &&
      (hay.includes('sheet') ||
        hay.includes('turnaround') ||
        hay.includes('three_view') ||
        hay.includes('identity'))
    );
  });
}

function findDirectorCandidateForCard(
  candidates: readonly VisualOpportunityCandidate[] | undefined,
  cardId: string,
): VisualOpportunityCandidate | null {
  if (!candidates || candidates.length === 0) return null;
  const active = candidates.filter((c) => c.subjectId === cardId && c.decision !== 'skip');
  if (active.length === 0) return null;
  return (
    active.find((c) => c.assetClass === 'character_sheet_multi_view') ??
    active.find((c) => c.assetClass === 'character_portrait') ??
    active[0] ??
    null
  );
}

/**
 * C-tier character optional header avatar slot (compact, non-intrusive, zero morphology strip).
 */
export function SettingVisualHeadAvatar({ card, projectPath }: SettingVisualHeadAvatarProps) {
  useVisualHostHydration({ projectPath: projectPath ?? null });
  const { resolvedLocale, storeProjectPath, setActivePage } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      storeProjectPath: s.currentProject?.path,
      setActivePage: s.setActivePage,
    })),
  );
  const { visualAssets, setVisualActiveStudioTab } = useVisualStudioStore(
    useShallow((s) => ({
      visualAssets: s.visualAssets,
      setVisualActiveStudioTab: s.setVisualActiveStudioTab,
    })),
  );

  const { t } = useI18n(resolvedLocale);
  const effectivePath = projectPath ?? storeProjectPath;
  const matchedAsset = useMemo(
    () => matchAssetForSubject(visualAssets, card.id),
    [visualAssets, card.id],
  );
  const avatarUrl =
    matchedAsset && effectivePath
      ? studioMediaUrl(effectivePath, matchedAsset.relativePath)
      : undefined;
  const label = t('settingPage.visualMorph.optionalAvatarLabel');

  const handleOpenStudio = () => {
    setVisualActiveStudioTab('composer');
    setActivePage('image_gen');
  };

  return (
    <Tooltip label={label}>
      <Button
        appearance="transparent"
        size="small"
        type="button"
        className="card-visual-c-avatar"
        data-setting-visual-c-avatar={card.id}
        aria-label={label}
        onClick={handleOpenStudio}
      >
        {avatarUrl ? (
          <img
            src={avatarUrl}
            alt={card.name}
            loading="lazy"
            decoding="async"
            className="card-visual-c-avatar__img"
          />
        ) : (
          <FluentIcon name="image" width={14} height={14} />
        )}
      </Button>
    </Tooltip>
  );
}

/**
 * S/A/B-tier character compact single-row visual morphology strip:
 * leading "生成定妆三视图" CTA + evolution stage & masquerade portrait anchors +
 * 1-line silent Visual Director suggestion (click routes to Visual Studio, zero silent billing).
 */
export function SettingVisualMorphStrip({
  card,
  effectiveCharacterTier,
  projectPath,
  projectId,
}: SettingVisualMorphStripProps) {
  useVisualHostHydration({ projectId: projectId ?? null, projectPath: projectPath ?? null });
  const { resolvedLocale, storeProjectPath, storeProjectId, setActivePage } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      storeProjectPath: s.currentProject?.path,
      storeProjectId: s.currentProject?.projectId,
      setActivePage: s.setActivePage,
    })),
  );
  const {
    visualAssets,
    visualDirectorPlan,
    visualDirectorPolicy,
    setVisualActiveStudioTab,
    dismissVisualDirectorCandidate,
  } = useVisualStudioStore(
    useShallow((s) => ({
      visualAssets: s.visualAssets,
      visualDirectorPlan: s.visualDirectorPlan,
      visualDirectorPolicy: s.visualDirectorPolicy,
      setVisualActiveStudioTab: s.setVisualActiveStudioTab,
      dismissVisualDirectorCandidate: s.dismissVisualDirectorCandidate,
    })),
  );

  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const { t } = useI18n(resolvedLocale);
  const effectivePath = projectPath ?? storeProjectPath;
  const effectiveProjectId = projectId ?? storeProjectId ?? visualDirectorPlan?.projectId;

  const isEligibleCharacter =
    card.type === 'character' &&
    (effectiveCharacterTier === 'S' ||
      effectiveCharacterTier === 'A' ||
      effectiveCharacterTier === 'B');

  const charCard = isEligibleCharacter ? (card as CharacterAssetCard) : null;
  const stages = useMemo<readonly CardEvolutionStage[]>(
    () => (Array.isArray(charCard?.evolutionStages) ? charCard.evolutionStages : []),
    [charCard?.evolutionStages],
  );
  const masquerades = useMemo<readonly CharacterMasqueradeItem[]>(
    () => (Array.isArray(charCard?.masqueradeIdentities) ? charCard.masqueradeIdentities : []),
    [charCard?.masqueradeIdentities],
  );

  const baseAsset = useMemo(
    () => (isEligibleCharacter ? matchAssetForSubject(visualAssets, card.id) : null),
    [isEligibleCharacter, visualAssets, card.id],
  );
  const hasSheet = useMemo(
    () => (isEligibleCharacter ? hasTurnaroundSheetAsset(visualAssets, card.id) : false),
    [isEligibleCharacter, visualAssets, card.id],
  );

  const directorCandidate = useMemo(
    () =>
      isEligibleCharacter
        ? findDirectorCandidateForCard(visualDirectorPlan?.candidates, card.id)
        : null,
    [isEligibleCharacter, visualDirectorPlan?.candidates, card.id],
  );

  if (!isEligibleCharacter || !effectiveCharacterTier) return null;

  const baseThumbUrl =
    baseAsset && effectivePath ? studioMediaUrl(effectivePath, baseAsset.relativePath) : undefined;

  const fallbackHintId = `fallback:sheet:${card.id}`;
  const activeHintId = directorCandidate?.candidateId ?? fallbackHintId;
  const showDirectorHint =
    visualDirectorPolicy !== 'manual_only' &&
    !dismissedIds.has(activeHintId) &&
    (Boolean(directorCandidate) ||
      (effectiveCharacterTier === 'S' && !hasSheet) ||
      (effectiveCharacterTier === 'A' && !baseAsset));

  const directorHintText = directorCandidate
    ? formatVisualDirectorCandidateRationale(directorCandidate, t)
    : effectiveCharacterTier === 'S'
      ? t('settingPage.visualMorph.hintTierS')
      : t('settingPage.visualMorph.hintTierA');

  const isOpusFreeHint = directorCandidate
    ? directorCandidate.opusZeroAnlasEligible && directorCandidate.estimatedAnlas === 0
    : true;

  const openVisualStudio = (tab: 'composer' | 'director') => {
    setVisualActiveStudioTab(tab);
    setActivePage('image_gen');
  };

  const handleDismissHint = () => {
    setDismissedIds((prev) => new Set(prev).add(activeHintId));
    if (directorCandidate && effectiveProjectId) {
      void dismissVisualDirectorCandidate(effectiveProjectId, directorCandidate.candidateId);
    }
  };

  return (
    <section
      className="card-visual-morph-strip"
      data-setting-visual-strip={card.id}
      data-character-tier={effectiveCharacterTier}
      aria-label={t('settingPage.visualMorph.stripAriaLabel')}
    >
      <div className="card-visual-morph-strip__row">
        <Button
          size="small"
          appearance="secondary"
          icon={<FluentIcon name="image" />}
          data-setting-generate-sheet-btn={card.id}
          onClick={() => openVisualStudio('composer')}
        >
          {t('settingPage.visualMorph.generate3ViewBtn')}
        </Button>

        <div className="card-visual-morph-strip__anchors" data-setting-visual-anchors="true">
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className={`card-visual-anchor-chip${baseThumbUrl ? ' has-media' : ''}`}
            data-setting-base-anchor={card.id}
            onClick={() => openVisualStudio('composer')}
            title={t('settingPage.visualMorph.baseAnchorTitle')}
          >
            {baseThumbUrl ? (
              <img
                src={baseThumbUrl}
                alt={card.name}
                loading="lazy"
                decoding="async"
                className="card-visual-anchor-chip__thumb"
              />
            ) : (
              <FluentIcon name="people" width={14} height={14} />
            )}
            <span className="card-visual-anchor-chip__label">
              {t('settingPage.visualMorph.baseSheetLabel')}
            </span>
          </Button>

          {stages.slice(0, 4).map((stage) => {
            const stageAsset = matchAssetForSubject(visualAssets, card.id, stage.stageId);
            const stageUrl =
              stageAsset && effectivePath
                ? studioMediaUrl(effectivePath, stageAsset.relativePath)
                : undefined;
            return (
              <Button
                appearance="transparent"
                size="small"
                key={stage.stageId}
                type="button"
                className={`card-visual-anchor-chip${stageUrl ? ' has-media' : ''}`}
                data-setting-stage-anchor={stage.stageId}
                onClick={() => openVisualStudio('composer')}
                title={t('settingPage.visualMorph.stageAnchorTitle', { label: stage.label })}
              >
                {stageUrl ? (
                  <img
                    src={stageUrl}
                    alt={stage.label}
                    loading="lazy"
                    decoding="async"
                    className="card-visual-anchor-chip__thumb"
                  />
                ) : (
                  <FluentIcon name="history" width={14} height={14} />
                )}
                <span className="card-visual-anchor-chip__label">{stage.label}</span>
              </Button>
            );
          })}

          {masquerades.slice(0, 3).map((masq) => {
            const masqAsset = matchAssetForSubject(visualAssets, card.id, masq.personaId);
            const masqUrl =
              masqAsset && effectivePath
                ? studioMediaUrl(effectivePath, masqAsset.relativePath)
                : undefined;
            return (
              <Button
                appearance="transparent"
                size="small"
                key={masq.personaId}
                type="button"
                className={`card-visual-anchor-chip is-masquerade${masqUrl ? ' has-media' : ''}`}
                data-setting-masquerade-anchor={masq.personaId}
                onClick={() => openVisualStudio('composer')}
                title={t('settingPage.visualMorph.masqAnchorTitle', { codename: masq.codename })}
              >
                {masqUrl ? (
                  <img
                    src={masqUrl}
                    alt={masq.codename}
                    loading="lazy"
                    decoding="async"
                    className="card-visual-anchor-chip__thumb"
                  />
                ) : (
                  <FluentIcon name="eye" width={14} height={14} />
                )}
                <span className="card-visual-anchor-chip__label">
                  {t('settingPage.visualMorph.masqChipLabel', { codename: masq.codename })}
                </span>
              </Button>
            );
          })}
        </div>
      </div>

      {showDirectorHint && (
        <div
          className="card-visual-director-hint"
          data-setting-visual-director-hint={card.id}
          role="note"
        >
          <span className="card-visual-director-hint__lead">
            <FluentIcon name="sparkle" width={14} height={14} />
            <span className="card-visual-director-hint__text">{directorHintText}</span>
          </span>
          <div className="card-visual-director-hint__actions">
            {isOpusFreeHint && (
              <Badge size="small" appearance="tint" className="card-visual-opus-badge">
                {t('settingPage.visualMorph.opusFreeBadge')}
              </Badge>
            )}
            <Button
              size="small"
              appearance="subtle"
              data-setting-director-open-btn={card.id}
              onClick={() => openVisualStudio(directorCandidate ? 'director' : 'composer')}
            >
              {t('settingPage.visualMorph.openStudioBtn')}
            </Button>
            <Button
              size="small"
              appearance="transparent"
              data-setting-director-dismiss-btn={card.id}
              onClick={handleDismissHint}
            >
              {t('settingPage.visualMorph.dismissBtn')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
