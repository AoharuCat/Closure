import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import {
  resolveGenrePresetBundle,
  type CraftCardSummary,
  type CraftKbDocSummary,
} from '@closure/shared-contracts';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { STORAGE_KEYS } from '../../../shared/store/storage';
import { Button, FluentIcon, InfoLabel } from '../../../shared/components/fluent';
import { SlideIn, SpringCollapse } from '../../../shared/components/motion';
import { PanelBody, PanelShell } from '../../../shared/components/panel';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { listCraftCards } from '../../../shared/api/craft';
import { presetHubApi } from '../../../shared/api/presetHubApi';
import { randomUUID } from '../../../shared/util/id';
import { characterGraphNavigationRoute } from '../../characterGraph/characterGraphNavigation';
import {
  getEffectiveRuleEnumChips,
  useAuxDrawerEscapeClose,
  useAuxDrawerResize,
  WritingAuxDrawerHeader,
  type WritingAuxDrawerMode,
} from '../WritingAuxDrawerHeader';
import { SpatialMiniRadarCard } from './SpatialMiniRadarCard';
import { WritingVisualAnchorCard } from './WritingVisualAnchorCard';
import type {
  ChapterAlignedReferenceResult,
  ReferenceHorizonMode,
} from './useChapterAlignedReference';
import { callDesktop, hasDesktopMethod } from '../../../shared/api/callDesktop';
import { FieldError } from '../../../shared/components/feedback';

const DRAWER_WIDTH_STORAGE_KEY = STORAGE_KEYS.writingReferenceDrawerWidth;
const DRAWER_WIDTH_DEFAULT = 328;
const DRAWER_WIDTH_MIN = 260;
const DRAWER_WIDTH_MAX = 480;

function PinBriefButton({
  pinned,
  disabled,
  testId,
  pinLabel,
  unpinLabel,
  onToggle,
}: {
  pinned: boolean;
  disabled: boolean;
  testId: string;
  pinLabel: string;
  unpinLabel: string;
  onToggle: () => void;
}) {
  return (
    <Button
      appearance={pinned ? 'primary' : 'subtle'}
      size="small"
      className={`writing-ref-pin-btn writing-ref-pin-btn${pinned ? ' is-pinned' : ''}`}
      data-testid={testId}
      aria-pressed={pinned}
      disabled={disabled}
      onClick={onToggle}
    >
      {pinned ? unpinLabel : pinLabel}
    </Button>
  );
}

export interface WritingReferenceDrawerProps {
  open: boolean;
  onClose: () => void;
  onSelectTab?: (tab: WritingAuxDrawerMode) => void;
  canUseChapterTools?: boolean;
  reference: ChapterAlignedReferenceResult;
  chapterId?: string;
  chapterTitle?: string;
}

export function WritingReferenceDrawer({
  open,
  onClose,
  onSelectTab,
  canUseChapterTools = false,
  reference,
  chapterId,
  chapterTitle,
}: WritingReferenceDrawerProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const activeProjectId = useAppStore((s) => s.currentProject?.projectId ?? null);
  const activeProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const rawCreativeBrief = useAppStore((s) => s.creativeFields.creative_brief) as
    | {
        genre_tags?: unknown;
        core_selling_point?: string;
        reader_desire_substitute?: string;
        primary_plot_modes?: unknown;
      }
    | undefined;
  const presetDraft = useAppStore((s) => s.presetDraft);
  const setAgentPanelOpen = useAppStore((s) => s.setAgentPanelOpen);
  const { t } = useI18n(resolvedLocale);

  const { width, dragging, handleResizePointerDown, handleResizeKeyDown } = useAuxDrawerResize(
    DRAWER_WIDTH_STORAGE_KEY,
    DRAWER_WIDTH_DEFAULT,
    DRAWER_WIDTH_MIN,
    DRAWER_WIDTH_MAX,
  );
  const [card4Expanded, setCard4Expanded] = useState(true);
  const [expandedSubtextIds, setExpandedSubtextIds] = useState<Record<string, boolean>>({});
  const idPrefix = useId();
  const card4BodyId = `${idPrefix}-card4-body`;
  const [activeCraftCards, setActiveCraftCards] = useState<CraftCardSummary[]>([]);
  const [craftKbDocs, setCraftKbDocs] = useState<CraftKbDocSummary[]>([]);

  const projectGenreTags = useMemo(
    () =>
      Array.isArray(rawCreativeBrief?.genre_tags)
        ? rawCreativeBrief.genre_tags.filter(
            (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0,
          )
        : [],
    [rawCreativeBrief?.genre_tags],
  );
  const primaryPlotModes = useMemo(
    () =>
      Array.isArray(rawCreativeBrief?.primary_plot_modes)
        ? rawCreativeBrief.primary_plot_modes.filter(
            (m): m is string => typeof m === 'string' && m.trim().length > 0,
          )
        : [],
    [rawCreativeBrief?.primary_plot_modes],
  );
  const effectiveAllowAdult =
    reference.effectiveRulesSummary.bookDistributionProfile === 'adult_native_r18' ||
    reference.effectiveRulesSummary.bookDistributionProfile === 'dual_track_hybrid';
  const matchedGenreBundle = useMemo(
    () =>
      resolveGenrePresetBundle(
        projectGenreTags,
        reference.effectiveRulesSummary.bookDistributionProfile,
      ),
    [projectGenreTags, reference.effectiveRulesSummary.bookDistributionProfile],
  );

  // Wave 10.2: Load active verified craft cards & genre-matched built-in craft-kb Playbooks for Card 4
  useEffect(() => {
    if (!open || !card4Expanded) return;
    let cancelled = false;
    void (async () => {
      try {
        const cards = await listCraftCards({ status: 'verified' });
        if (!cancelled) setActiveCraftCards(cards.slice(0, 6));
      } catch {
        if (!cancelled) setActiveCraftCards([]);
      }
      const kbRes = await presetHubApi.listDocs({
        allowAdult: effectiveAllowAdult,
        locale: resolvedLocale,
        ...(projectGenreTags.length > 0 ? { genreTags: projectGenreTags } : {}),
      });
      if (!cancelled) {
        const preferredIds = new Set(matchedGenreBundle.playbookIds);
        const sortedDocs = [...kbRes.docs].sort((a, b) => {
          const aHit = preferredIds.has(a.id) ? 0 : 1;
          const bHit = preferredIds.has(b.id) ? 0 : 1;
          return aHit - bHit;
        });
        setCraftKbDocs(sortedDocs.slice(0, 5));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    card4Expanded,
    activeProjectId,
    effectiveAllowAdult,
    resolvedLocale,
    projectGenreTags,
    matchedGenreBundle.playbookIds,
  ]);

  useAuxDrawerEscapeClose(open, onClose);

  const {
    hasActiveChapter,
    chapterInfo,
    horizonMode,
    setHorizonMode,
    maxChapterOrdinal,
    dualTrackSanitizedActive,
    fullCanonMergeActive,
    alignedCharacters,
    alignedRelationships,
    activeSuppressions,
    alignedPropsAndLocations,
    pendingPromises,
    activeGuardrails,
    effectiveRulesSummary,
    pinnedCardIds = [],
    pinnedPromiseIds = [],
    togglePinnedCard,
    togglePinnedPromise,
  } = reference;

  const pinnedCardSet = new Set(pinnedCardIds);
  const pinnedPromiseSet = new Set(pinnedPromiseIds);

  const handleAskClosure = () => {
    if (!chapterInfo) return;
    const draft = t('writingReferenceDrawer.askClosureDraft', {
      chapterTitle: chapterTitle || `#${chapterInfo.displayNumber}`,
      ordinal: chapterInfo.displayNumber,
      maxOrdinal:
        horizonMode === 'pre_chapter_baseline' ? maxChapterOrdinal : chapterInfo.displayNumber,
    });
    presetDraft(draft);
    setAgentPanelOpen(true);
  };

  const handleHorizonSwitch = (mode: ReferenceHorizonMode) => {
    setHorizonMode(mode);
  };

  const profileLabel =
    effectiveRulesSummary.bookDistributionProfile === 'adult_native_r18'
      ? t('writingReferenceDrawer.cardGuardrailsAndStyle.profileNativeR18')
      : effectiveRulesSummary.bookDistributionProfile === 'dual_track_hybrid'
        ? t('writingReferenceDrawer.cardGuardrailsAndStyle.profileDualTrack')
        : t('writingReferenceDrawer.cardGuardrailsAndStyle.profilePublic');

  const formatStyleSlot = (
    slot:
      | {
          label?: string;
          actionDirectives?: string[];
        }
      | undefined,
  ) => {
    if (!slot) return t('writingReferenceDrawer.cardGuardrailsAndStyle.styleUnset');
    const label = slot.label?.trim();
    const firstDirective = slot.actionDirectives?.[0]?.trim();
    if (label && firstDirective) return `${label} · ${firstDirective}`;
    if (label) return label;
    if (firstDirective) return firstDirective;
    return t('writingReferenceDrawer.cardGuardrailsAndStyle.styleUnset');
  };

  const antiSpoilerExplanation = chapterInfo
    ? horizonMode === 'pre_chapter_baseline'
      ? maxChapterOrdinal === 0
        ? t('writingReferenceDrawer.alignedBannerZero')
        : t('writingReferenceDrawer.alignedBannerBaseline', {
            ordinal: maxChapterOrdinal,
            chapter: maxChapterOrdinal + 1,
          })
      : t('writingReferenceDrawer.alignedBannerCurrent', {
          ordinal: chapterInfo.displayNumber,
        })
    : '';

  return (
    <SlideIn visible={open} from="right" unmountOnExit>
      <aside
        className={`closure-detail-pane writing-aux-drawer writing-ref-drawer${dragging ? ' is-resizing' : ''}`}
        style={
          { width: `${width}px`, '--closure-detail-pane-width': `${width}px` } as CSSProperties
        }
        aria-label={t('writingReferenceDrawer.drawerAriaLabel')}
        data-testid="writing-reference-drawer"
        data-horizon-mode={horizonMode}
        data-max-chapter-ordinal={maxChapterOrdinal}
        inert={!open}
        aria-hidden={!open || undefined}
      >
        <div
          className="writing-ref-resize-handle"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('writingReferenceDrawer.resizeHandleAria')}
          aria-valuemin={DRAWER_WIDTH_MIN}
          aria-valuemax={DRAWER_WIDTH_MAX}
          aria-valuenow={width}
          onPointerDown={handleResizePointerDown}
          onKeyDown={handleResizeKeyDown}
        />

        <PanelShell
          as="div"
          surface="layer"
          className="closure-detail-pane__shell writing-aux-drawer__shell"
        >
          <WritingAuxDrawerHeader
            activeTab="reference"
            canSwitchTab={Boolean(onSelectTab)}
            canRescue={Boolean(canUseChapterTools && hasActiveChapter)}
            canReview={Boolean(canUseChapterTools && hasActiveChapter)}
            onSelectTab={onSelectTab}
            fallbackTitle={t('writingReferenceDrawer.headerTitle')}
            fallbackIcon="book"
            closeLabel={t('writingReferenceDrawer.collapseDrawer')}
            onClose={onClose}
            className="writing-ref-header"
          />

          <PanelBody
            className="closure-detail-pane__body writing-ref-scroll"
            stateKey={hasActiveChapter && chapterInfo ? 'reference' : 'empty'}
          >
            {!hasActiveChapter || !chapterInfo ? (
              <div className="writing-ref-empty-chapter">
                <p className="writing-ref-empty-title">
                  {t('writingReferenceDrawer.noActiveChapterTitle')}
                </p>
                <p className="writing-ref-empty-hint">
                  {t('writingReferenceDrawer.noActiveChapterHint')}
                </p>
              </div>
            ) : (
              <>
                {/* Anti-Spoiler Horizon Control Banner */}
                <div className="writing-ref-horizon-box">
                  <div className="writing-ref-horizon-top">
                    <SegmentedControl<ReferenceHorizonMode>
                      variant="compact"
                      size="md"
                      className="writing-ref-horizon-tabs"
                      optionClassName="writing-ref-horizon-tab"
                      activeOptionClassName="is-active"
                      aria-label={t('writingReferenceDrawer.horizonGroupAria')}
                      value={horizonMode}
                      onChange={handleHorizonSwitch}
                      options={[
                        {
                          value: 'pre_chapter_baseline',
                          label: t('writingReferenceDrawer.horizonPriorState'),
                          buttonProps: { 'data-horizon-option': 'pre_chapter_baseline' },
                        },
                        {
                          value: 'include_current_chapter',
                          label: t('writingReferenceDrawer.horizonIncludeCurrentDraft'),
                          buttonProps: { 'data-horizon-option': 'include_current_chapter' },
                        },
                      ]}
                    />
                    <InfoLabel
                      size="small"
                      className="writing-ref-horizon-info"
                      info={<span data-testid="anti-spoiler-banner">{antiSpoilerExplanation}</span>}
                      infoButton={{
                        'aria-label': antiSpoilerExplanation,
                        ...({ 'data-testid': 'anti-spoiler-info-btn' } as Record<string, string>),
                      }}
                    />
                  </div>

                  <div className="writing-ref-horizon-meta">
                    {effectiveAllowAdult && dualTrackSanitizedActive && (
                      <span
                        className="writing-ref-policy-badge is-sanitized"
                        data-testid="dual-track-sanitized-badge"
                      >
                        {t('writingReferenceDrawer.dualTrackSanitizedBadge')}
                      </span>
                    )}
                    {effectiveAllowAdult && fullCanonMergeActive && (
                      <span
                        className="writing-ref-policy-badge is-full-canon"
                        data-testid="full-canon-merge-badge"
                      >
                        {t('writingReferenceDrawer.nativeFullMergeBadge')}
                      </span>
                    )}
                    <Button appearance="subtle" size="small" onClick={handleAskClosure}>
                      <FluentIcon name="sparkle" width={12} height={12} />
                      <span>{t('writingReferenceDrawer.askClosureBtn')}</span>
                    </Button>
                  </div>
                </div>

                {/* Wave 8B: Collapsible Spatial Tactical Mini Radar (1-line capsule by default) */}
                <SpatialMiniRadarCard
                  chapterId={chapterId}
                  chapterTitle={chapterTitle}
                  reference={reference}
                />

                {/* Wave 9B: Right-drawer-only visual anchors & silent 1-line director hint (0 images in editor body) */}
                <WritingVisualAnchorCard
                  projectPath={activeProjectPath}
                  projectId={activeProjectId}
                  chapterId={chapterId}
                  alignedCharacters={alignedCharacters}
                  alignedPropsAndLocations={alignedPropsAndLocations}
                />

                {/* Card 1: Present Characters & Masquerade Knowledge Matrix */}
                <section className="writing-ref-card" data-testid="ref-card-characters">
                  <header className="writing-ref-card-head">
                    <FluentIcon name="people" width={14} height={14} />
                    <h4 className="writing-ref-card-title">
                      {t('writingReferenceDrawer.cardCharacters.title')}
                    </h4>
                    <span className="writing-ref-card-count">{alignedCharacters.length}</span>
                  </header>

                  {alignedCharacters.length === 0 ? (
                    <p className="writing-ref-card-empty">
                      {t('writingReferenceDrawer.cardCharacters.empty')}
                    </p>
                  ) : (
                    <ul className="writing-ref-char-list">
                      {alignedCharacters.map((char) => (
                        <li key={char.id} className="writing-ref-char-item" data-char-id={char.id}>
                          <div className="writing-ref-char-top">
                            <span className="writing-ref-char-name">{char.name}</span>
                            <div className="writing-ref-char-badges">
                              {char.inText && (
                                <span className="writing-ref-tag is-accent">
                                  {t('writingReferenceDrawer.cardCharacters.inTextBadge')}
                                </span>
                              )}
                              {!char.inText && char.inOutline && (
                                <span className="writing-ref-tag">
                                  {t('writingReferenceDrawer.cardCharacters.inOutlineBadge')}
                                </span>
                              )}
                              {char.lockMode === 'full_card' && (
                                <span className="writing-ref-tag is-locked">
                                  <FluentIcon name="shield" width={11} height={11} />
                                  {t('writingReferenceDrawer.cardCharacters.lockFull')}
                                </span>
                              )}
                              {char.lockMode === 'core_identity' && (
                                <span className="writing-ref-tag is-locked">
                                  <FluentIcon name="shield" width={11} height={11} />
                                  {t('writingReferenceDrawer.cardCharacters.lockCore')}
                                </span>
                              )}
                              {char.isSanitizedFromInterlude && (
                                <span className="writing-ref-tag is-sanitized">
                                  {t('writingReferenceDrawer.cardCharacters.sanitizedFactTag')}
                                </span>
                              )}
                              <PinBriefButton
                                pinned={pinnedCardSet.has(char.id)}
                                disabled={!togglePinnedCard}
                                testId={`pin-card-${char.id}`}
                                pinLabel={t('writingReferenceDrawer.pinToBriefBtn')}
                                unpinLabel={t('writingReferenceDrawer.unpinFromBriefBtn')}
                                onToggle={() => {
                                  void togglePinnedCard?.(char.id);
                                }}
                              />
                            </div>
                          </div>

                          <p className="writing-ref-char-state">
                            <span className="writing-ref-label">
                              {t('writingReferenceDrawer.cardCharacters.baselineStateLabel')}：
                            </span>
                            {char.stateAtHorizon ||
                              t('writingReferenceDrawer.cardCharacters.baselineFallback')}
                          </p>

                          {char.speechAndBottomLine && (
                            <p className="writing-ref-char-sub">
                              <span className="writing-ref-label">
                                {t('writingReferenceDrawer.cardCharacters.speechBottomlineLabel')}：
                              </span>
                              {char.speechAndBottomLine}
                            </p>
                          )}

                          {char.agendaSubtext &&
                            (() => {
                              const subtext = char.agendaSubtext;
                              const isExpanded = Boolean(expandedSubtextIds[char.id]);
                              const subtextBodyId = `${idPrefix}-subtext-${char.id}`;
                              return (
                                <div
                                  className="writing-ref-subtext"
                                  data-testid={`char-subtext-${char.id}`}
                                  data-subtext-expanded={isExpanded ? 'true' : 'false'}
                                >
                                  <Button
                                    type="button"
                                    size="small"
                                    appearance="subtle"
                                    className="writing-ref-subtext__toggle"
                                    aria-expanded={isExpanded}
                                    aria-controls={isExpanded ? subtextBodyId : undefined}
                                    aria-label={t(
                                      'writingReferenceDrawer.cardCharacters.subtextToggleAria',
                                      {
                                        name: char.name,
                                      },
                                    )}
                                    data-testid={`char-subtext-toggle-${char.id}`}
                                    onClick={() =>
                                      setExpandedSubtextIds((prev) => ({
                                        ...prev,
                                        [char.id]: !prev[char.id],
                                      }))
                                    }
                                  >
                                    <span className="writing-ref-subtext__summary">
                                      <span className="writing-ref-subtext__title">
                                        {t('writingReferenceDrawer.cardCharacters.subtextHeader')}
                                      </span>
                                      <span className="writing-ref-subtext__inline-preview">
                                        {`${t('writingReferenceDrawer.cardCharacters.subtextPublicLabel')}：${
                                          subtext.publicStance ||
                                          t('writingReferenceDrawer.cardCharacters.subtextUnset')
                                        } / ${t('writingReferenceDrawer.cardCharacters.subtextPrivateLabel')}：${
                                          subtext.privateScheme ||
                                          t('writingReferenceDrawer.cardCharacters.subtextUnset')
                                        }`}
                                      </span>
                                    </span>
                                    <span className="writing-ref-subtext__badges">
                                      {subtext.blindSpots.length > 0 && (
                                        <span
                                          className="writing-ref-subtext__pill writing-ref-subtext__pill--blindspot"
                                          data-testid={`char-subtext-blindspots-${char.id}`}
                                        >
                                          {t(
                                            'writingReferenceDrawer.cardCharacters.subtextBlindSpotsBadge',
                                            {
                                              count: subtext.blindSpots.length,
                                            },
                                          )}
                                        </span>
                                      )}
                                      {subtext.dramaticMisalignmentCue && (
                                        <span
                                          className="writing-ref-subtext__pill writing-ref-subtext__pill--misalignment"
                                          data-testid={`char-subtext-misalignment-${char.id}`}
                                        >
                                          {t(
                                            'writingReferenceDrawer.cardCharacters.subtextMisalignmentBadge',
                                          )}
                                        </span>
                                      )}
                                      <FluentIcon
                                        name="chevronRight"
                                        width={12}
                                        height={12}
                                        className={`writing-chevron--right${isExpanded ? ' is-open' : ''}`}
                                      />
                                    </span>
                                  </Button>

                                  <SpringCollapse
                                    open={isExpanded}
                                    id={subtextBodyId}
                                    className="writing-collapse-host"
                                  >
                                    <div
                                      className="writing-ref-subtext__body"
                                      data-testid={`char-subtext-body-${char.id}`}
                                    >
                                      <p className="writing-ref-subtext__row">
                                        <span className="writing-ref-subtext__key">
                                          {t(
                                            'writingReferenceDrawer.cardCharacters.subtextPublicLabel',
                                          )}
                                          ：
                                        </span>
                                        {subtext.publicStance ||
                                          t('writingReferenceDrawer.cardCharacters.subtextUnset')}
                                      </p>
                                      <p className="writing-ref-subtext__row">
                                        <span className="writing-ref-subtext__key">
                                          {t(
                                            'writingReferenceDrawer.cardCharacters.subtextPrivateLabel',
                                          )}
                                          ：
                                        </span>
                                        {subtext.privateScheme ||
                                          t('writingReferenceDrawer.cardCharacters.subtextUnset')}
                                      </p>
                                      {subtext.localSuperiorityCards.length > 0 && (
                                        <p className="writing-ref-subtext__row">
                                          <span className="writing-ref-subtext__key">
                                            {t(
                                              'writingReferenceDrawer.cardCharacters.subtextSuperiorityLabel',
                                            )}
                                            ：
                                          </span>
                                          {subtext.localSuperiorityCards.join(' · ')}
                                        </p>
                                      )}
                                      {subtext.blindSpots.length > 0 && (
                                        <p className="writing-ref-subtext__blindspots">
                                          {t(
                                            'writingReferenceDrawer.cardCharacters.subtextBlindSpotsDetail',
                                            {
                                              items: subtext.blindSpots.join('；'),
                                            },
                                          )}
                                        </p>
                                      )}
                                      {subtext.dramaticMisalignmentCue && (
                                        <p className="writing-ref-subtext__misalignment-note">
                                          <span className="writing-ref-subtext__key">
                                            {t(
                                              'writingReferenceDrawer.cardCharacters.subtextMisalignmentLabel',
                                            )}
                                            ：
                                          </span>
                                          {subtext.dramaticMisalignmentCue}
                                        </p>
                                      )}
                                    </div>
                                  </SpringCollapse>
                                </div>
                              );
                            })()}

                          {char.masquerades.length > 0 && (
                            <div className="writing-ref-masq-list">
                              {char.masquerades.map((masq) => (
                                <div
                                  key={masq.id}
                                  className={`writing-ref-masq-box${masq.isExposedAtHorizon ? ' is-exposed' : ''}`}
                                  data-testid={`masquerade-${masq.codename}`}
                                >
                                  <div className="writing-ref-masq-head">
                                    <span className="writing-ref-masq-code">
                                      {t('writingReferenceDrawer.cardCharacters.masqueradeTitle', {
                                        codename: masq.codename,
                                      })}
                                    </span>
                                    <span className="writing-ref-masq-status">
                                      {masq.isExposedAtHorizon
                                        ? t(
                                            'writingReferenceDrawer.cardCharacters.masqueradeExposed',
                                            {
                                              ordinal:
                                                masq.exposedChapterOrdinal ?? maxChapterOrdinal,
                                            },
                                          )
                                        : t(
                                            'writingReferenceDrawer.cardCharacters.masqueradeActive',
                                            {
                                              ordinal: maxChapterOrdinal,
                                            },
                                          )}
                                    </span>
                                  </div>
                                  {masq.publicPersona && (
                                    <p className="writing-ref-masq-persona">{masq.publicPersona}</p>
                                  )}
                                  <div className="writing-ref-masq-matrix">
                                    <span className="writing-ref-masq-known">
                                      <b>
                                        {t('writingReferenceDrawer.cardCharacters.knownByLabel')}：
                                      </b>
                                      {masq.knownByNames.length > 0
                                        ? masq.knownByNames.join('、')
                                        : t('writingReferenceDrawer.cardCharacters.noneList')}
                                    </span>
                                    <span className="writing-ref-masq-unknown">
                                      <b>
                                        {t('writingReferenceDrawer.cardCharacters.unknownToLabel')}
                                        ：
                                      </b>
                                      {masq.unknownToNames.length > 0
                                        ? masq.unknownToNames.join('、')
                                        : t('writingReferenceDrawer.cardCharacters.noneList')}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {/* Card 2: Present Character Relationships */}
                <section className="writing-ref-card" data-testid="ref-card-relations">
                  <header className="writing-ref-card-head">
                    <FluentIcon name="link" width={14} height={14} />
                    <h4 className="writing-ref-card-title">
                      {t('writingReferenceDrawer.cardRelations.title')}
                    </h4>
                    <span className="writing-ref-card-count">{alignedRelationships.length}</span>
                  </header>

                  {alignedRelationships.length === 0 ? (
                    <p className="writing-ref-card-empty">
                      {t('writingReferenceDrawer.cardRelations.empty')}
                    </p>
                  ) : (
                    <ul className="writing-ref-rel-list">
                      {alignedRelationships.map((rel) => (
                        <li key={rel.id} className="writing-ref-rel-item">
                          <div className="writing-ref-rel-top">
                            <span className="writing-ref-rel-pair">
                              {rel.fromName} ↔ {rel.toName}
                            </span>
                            <span className="writing-ref-tag is-accent">{rel.relationLabel}</span>
                            {rel.chapterDisplay && (
                              <span className="writing-ref-rel-ch">
                                {t('writingReferenceDrawer.cardRelations.chapterSource', {
                                  ordinal: rel.chapterDisplay,
                                })}
                              </span>
                            )}
                          </div>
                          {rel.summary && <p className="writing-ref-rel-summary">{rel.summary}</p>}
                          {rel.isSanitizedFromInterlude && (
                            <p className="writing-ref-rel-sanitized">
                              {t('writingReferenceDrawer.cardRelations.sanitizedNote')}
                            </p>
                          )}
                          {((rel.graphContext &&
                            rel.graphEvidence?.navigationRef &&
                            hasDesktopMethod('characterGraph', 'openCharacterGraphEvidence')) ||
                            Boolean(rel.sourceChapterId)) && (
                            <Button
                              type="button"
                              size="small"
                              appearance="subtle"
                              className="writing-ref-evidence-link"
                              onClick={() => {
                                if (
                                  rel.graphContext &&
                                  rel.graphEvidence?.navigationRef &&
                                  hasDesktopMethod('characterGraph', 'openCharacterGraphEvidence')
                                ) {
                                  const ctx = rel.graphContext;
                                  const ev = rel.graphEvidence;
                                  void (async () => {
                                    try {
                                      const navRes = await callDesktop(
                                        'characterGraph',
                                        'openCharacterGraphEvidence',
                                        {
                                          requestId: randomUUID(),
                                          context: ctx,
                                          evidence: ev,
                                        },
                                      );
                                      if (navRes && activeProjectId && activeProjectPath) {
                                        characterGraphNavigationRoute(
                                          activeProjectId,
                                          activeProjectPath,
                                        )(
                                          navRes,
                                          { kind: 'chapter', evidence: ev },
                                          new AbortController().signal,
                                        );
                                      }
                                    } catch {
                                      // Ignore canceled or unavailable navigation response
                                    }
                                  })();
                                } else if (rel.sourceChapterId) {
                                  useAppStore.getState().selectWritingChapter(rel.sourceChapterId);
                                }
                              }}
                            >
                              <FluentIcon name="openInNew" width={11} height={11} />
                              <span>{t('writingReferenceDrawer.cardRelations.jumpEvidence')}</span>
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {/* Card 3: Props, Locations, Golden-Finger Suppression & Pending Foreshadowing */}
                <section className="writing-ref-card" data-testid="ref-card-props-promises">
                  <header className="writing-ref-card-head">
                    <FluentIcon name="key" width={14} height={14} />
                    <h4 className="writing-ref-card-title">
                      {t('writingReferenceDrawer.cardPropsAndPromises.title')}
                    </h4>
                  </header>

                  {activeSuppressions.length > 0 && (
                    <div
                      className="writing-ref-suppression-list"
                      data-testid="suppression-hard-alert"
                    >
                      {activeSuppressions.map((alert) => (
                        <FieldError
                          key={alert.id}
                          className="writing-ref-suppression-banner"
                          role="alert"
                        >
                          <div className="writing-ref-suppression-head">
                            <FluentIcon name="warning" width={14} height={14} />
                            <strong>
                              {t(
                                'writingReferenceDrawer.cardPropsAndPromises.suppressionAlertTitle',
                                {
                                  name: alert.arcName,
                                },
                              )}
                            </strong>
                          </div>
                          <p className="writing-ref-suppression-line">
                            {t('writingReferenceDrawer.cardPropsAndPromises.suppressionRange', {
                              range: alert.rangeLabel,
                            })}
                          </p>
                          {alert.reason && (
                            <p className="writing-ref-suppression-line">
                              {t('writingReferenceDrawer.cardPropsAndPromises.suppressionReason', {
                                reason: alert.reason,
                              })}
                            </p>
                          )}
                          {alert.recoveryCondition && (
                            <p className="writing-ref-suppression-line">
                              {t(
                                'writingReferenceDrawer.cardPropsAndPromises.suppressionRecovery',
                                {
                                  condition: alert.recoveryCondition,
                                },
                              )}
                            </p>
                          )}
                        </FieldError>
                      ))}
                    </div>
                  )}

                  <div className="writing-ref-subblock">
                    <h5 className="writing-ref-subheading">
                      {t('writingReferenceDrawer.cardPropsAndPromises.propsSubheading')}
                    </h5>
                    {alignedPropsAndLocations.length === 0 ? (
                      <p className="writing-ref-card-empty">
                        {t('writingReferenceDrawer.cardPropsAndPromises.propsEmpty')}
                      </p>
                    ) : (
                      <ul className="writing-ref-compact-list">
                        {alignedPropsAndLocations.map((item) => {
                          const isPinned = pinnedCardSet.has(item.id);
                          return (
                            <li key={item.id} className="writing-ref-compact-item">
                              <div className="writing-ref-compact-main">
                                <span className="writing-ref-compact-name">{item.name}</span>
                                {item.inText && (
                                  <span className="writing-ref-tag is-accent">
                                    {t('writingReferenceDrawer.cardCharacters.inTextBadge')}
                                  </span>
                                )}
                                {item.stateSummary && (
                                  <span className="writing-ref-compact-desc">
                                    {item.stateSummary}
                                  </span>
                                )}
                              </div>
                              <PinBriefButton
                                pinned={isPinned}
                                disabled={!togglePinnedCard}
                                testId={`pin-card-${item.id}`}
                                pinLabel={t('writingReferenceDrawer.pinToBriefBtn')}
                                unpinLabel={t('writingReferenceDrawer.unpinFromBriefBtn')}
                                onToggle={() => {
                                  void togglePinnedCard?.(item.id);
                                }}
                              />
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>

                  <div className="writing-ref-subblock">
                    <h5 className="writing-ref-subheading">
                      {t('writingReferenceDrawer.cardPropsAndPromises.promisesSubheading')}
                    </h5>
                    {pendingPromises.length === 0 ? (
                      <p className="writing-ref-card-empty">
                        {t('writingReferenceDrawer.cardPropsAndPromises.promisesEmpty')}
                      </p>
                    ) : (
                      <ul className="writing-ref-compact-list">
                        {pendingPromises.map((pr) => {
                          const isPinned = pinnedPromiseSet.has(pr.id);
                          return (
                            <li key={pr.id} className="writing-ref-compact-item">
                              <div className="writing-ref-compact-main">
                                <span
                                  className={`writing-ref-tag${pr.kind === 'payoff_due' ? ' is-warning' : ''}`}
                                >
                                  {pr.kind === 'payoff_due'
                                    ? t('writingReferenceDrawer.cardPropsAndPromises.promisePayoff')
                                    : t(
                                        'writingReferenceDrawer.cardPropsAndPromises.promisePlanted',
                                      )}
                                </span>
                                <span className="writing-ref-compact-desc">{pr.content}</span>
                              </div>
                              <PinBriefButton
                                pinned={isPinned}
                                disabled={!togglePinnedPromise}
                                testId={`pin-promise-${pr.id}`}
                                pinLabel={t('writingReferenceDrawer.pinToBriefBtn')}
                                unpinLabel={t('writingReferenceDrawer.unpinFromBriefBtn')}
                                onToggle={() => {
                                  void togglePinnedPromise?.(pr.id);
                                }}
                              />
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </section>

                {/* Card 4: Core Guardrails & Five-Stage Style */}
                <section className="writing-ref-card" data-testid="ref-card-guardrails-style">
                  <header className="writing-ref-card-head is-clickable">
                    <FluentIcon name="shield" width={14} height={14} />
                    <h4 className="writing-ref-card-title">
                      {t('writingReferenceDrawer.cardGuardrailsAndStyle.title')}
                    </h4>
                    <Button
                      type="button"
                      size="small"
                      appearance="subtle"
                      className="writing-ref-card-toggle"
                      aria-expanded={card4Expanded}
                      aria-controls={card4Expanded ? card4BodyId : undefined}
                      onClick={() => setCard4Expanded((v) => !v)}
                    >
                      {card4Expanded
                        ? t('writingReferenceDrawer.cardGuardrailsAndStyle.collapse')
                        : t('writingReferenceDrawer.cardGuardrailsAndStyle.expand')}
                    </Button>
                  </header>

                  <SpringCollapse
                    open={card4Expanded}
                    id={card4BodyId}
                    className="writing-collapse-host"
                  >
                    <div className="writing-ref-card-body">
                      <div className="writing-ref-subblock">
                        <h5 className="writing-ref-subheading">
                          {t('writingReferenceDrawer.cardGuardrailsAndStyle.guardrailsSubheading', {
                            count: activeGuardrails.length,
                          })}
                        </h5>
                        {activeGuardrails.length === 0 ? (
                          <p className="writing-ref-card-empty">
                            {t('writingReferenceDrawer.cardGuardrailsAndStyle.guardrailsEmpty')}
                          </p>
                        ) : (
                          <ul className="writing-ref-compact-list">
                            {activeGuardrails.map((g) => (
                              <li key={g.id} className="writing-ref-compact-item">
                                <span
                                  className={`writing-ref-tag${g.severity === 'hard_gate' ? ' is-locked' : ' is-warning'}`}
                                >
                                  {g.severity === 'hard_gate'
                                    ? t(
                                        'writingReferenceDrawer.cardGuardrailsAndStyle.severityHard',
                                      )
                                    : t(
                                        'writingReferenceDrawer.cardGuardrailsAndStyle.severityWarn',
                                      )}
                                </span>
                                <span className="writing-ref-compact-name">{g.title}</span>
                                {g.description && (
                                  <span className="writing-ref-compact-desc">{g.description}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      <div className="writing-ref-subblock">
                        <h5 className="writing-ref-subheading">
                          {t('writingReferenceDrawer.cardGuardrailsAndStyle.styleSubheading')}
                        </h5>
                        <div className="writing-ref-style-chips">
                          {effectiveAllowAdult && (
                            <span className="writing-ref-tag is-accent">{profileLabel}</span>
                          )}
                          {getEffectiveRuleEnumChips(effectiveRulesSummary, t).map((chip) => (
                            <span key={chip.key} className="writing-ref-tag">
                              {chip.label}
                            </span>
                          ))}
                        </div>
                        <dl className="writing-ref-style-grid">
                          <div>
                            <dt>
                              {t('writingReferenceDrawer.cardGuardrailsAndStyle.stageOpening')}
                            </dt>
                            <dd>{formatStyleSlot(effectiveRulesSummary.fiveStageStyle.opening)}</dd>
                          </div>
                          <div>
                            <dt>
                              {t('writingReferenceDrawer.cardGuardrailsAndStyle.stageArcTree')}
                            </dt>
                            <dd>{formatStyleSlot(effectiveRulesSummary.fiveStageStyle.arcTree)}</dd>
                          </div>
                          <div>
                            <dt>
                              {t('writingReferenceDrawer.cardGuardrailsAndStyle.stageChapterTitle')}
                            </dt>
                            <dd>
                              {formatStyleSlot(effectiveRulesSummary.fiveStageStyle.chapterTitle)}
                            </dd>
                          </div>
                          <div>
                            <dt>{t('writingReferenceDrawer.cardGuardrailsAndStyle.stageProse')}</dt>
                            <dd>
                              {formatStyleSlot(effectiveRulesSummary.fiveStageStyle.proseNarrative)}
                            </dd>
                          </div>
                          <div>
                            <dt>
                              {t('writingReferenceDrawer.cardGuardrailsAndStyle.stagePolish')}
                            </dt>
                            <dd>
                              {formatStyleSlot(effectiveRulesSummary.fiveStageStyle.polishRevision)}
                            </dd>
                          </div>
                        </dl>
                      </div>

                      {/* Wave 10.2: Card 4 扩展 —— 生效手艺卡 + 流派内置指南 (craft-kb) + Wave 7 理论提示 */}
                      <div
                        className="writing-ref-subblock"
                        data-testid="ref-card4-craft-and-playbooks"
                      >
                        <h5 className="writing-ref-subheading">
                          {t('writingReferenceDrawer.cardGuardrailsAndStyle.craftCardsSubheading', {
                            count: activeCraftCards.length,
                          })}
                        </h5>
                        {activeCraftCards.length === 0 ? (
                          <p className="writing-ref-card-empty">
                            {t('writingReferenceDrawer.cardGuardrailsAndStyle.craftCardsEmpty')}
                          </p>
                        ) : (
                          <ul
                            className="writing-ref-compact-list"
                            data-testid="ref-card4-craft-list"
                          >
                            {activeCraftCards.map((card) => (
                              <li key={card.cardId} className="writing-ref-compact-item">
                                <span className="writing-ref-tag is-accent">{card.category}</span>
                                <span className="writing-ref-compact-name">{card.title}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      <div className="writing-ref-subblock" data-testid="ref-card4-playbooks-block">
                        <h5 className="writing-ref-subheading">
                          {t('writingReferenceDrawer.cardGuardrailsAndStyle.playbooksSubheading', {
                            count:
                              craftKbDocs.length > 0
                                ? craftKbDocs.length
                                : matchedGenreBundle.playbookIds.length,
                          })}
                        </h5>
                        {craftKbDocs.length > 0 ? (
                          <ul
                            className="writing-ref-compact-list"
                            data-testid="ref-card4-craft-kb-list"
                          >
                            {craftKbDocs.map((doc) => (
                              <li key={doc.id} className="writing-ref-compact-item">
                                <span className="writing-ref-tag">{doc.craftType}</span>
                                <span className="writing-ref-compact-name">{doc.title}</span>
                                {doc.summary && (
                                  <span className="writing-ref-compact-desc">{doc.summary}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <div
                            className="writing-ref-style-chips"
                            data-testid="ref-card4-playbook-fallback"
                          >
                            {matchedGenreBundle.playbookIds.map((pid) => (
                              <span key={pid} className="writing-ref-tag">
                                {pid}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="writing-ref-subblock" data-testid="ref-card4-wave7-theory">
                        <h5 className="writing-ref-subheading">
                          {t('writingReferenceDrawer.cardGuardrailsAndStyle.wave7TheorySubheading')}
                        </h5>
                        <p className="writing-ref-compact-desc">
                          {rawCreativeBrief?.core_selling_point
                            ? t(
                                'writingReferenceDrawer.cardGuardrailsAndStyle.wave7SellingPointLine',
                                {
                                  point: rawCreativeBrief.core_selling_point,
                                },
                              )
                            : t(
                                'writingReferenceDrawer.cardGuardrailsAndStyle.wave7TheoryDefaultHint',
                              )}
                        </p>
                        {primaryPlotModes.length > 0 && (
                          <div className="writing-ref-style-chips">
                            {primaryPlotModes.map((mode) => (
                              <span key={mode} className="writing-ref-tag is-accent">
                                {mode}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </SpringCollapse>
                </section>
              </>
            )}
          </PanelBody>
        </PanelShell>
      </aside>
    </SlideIn>
  );
}
