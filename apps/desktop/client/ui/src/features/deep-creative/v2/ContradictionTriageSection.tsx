import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  ContradictionCategory,
  ContradictionDisposition,
  InquiryContradictionView,
  InquiryRunStatus,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Tooltip,
  type FluentIconName,
} from '../../../shared/components/fluent';
import { Collapsible } from '../../../shared/components/Collapsible';

export interface ContradictionTriageSectionProps {
  runId: string;
  contradictions: InquiryContradictionView[];
  runStatus?: InquiryRunStatus;
  onSubmitted?: () => void;
}

const CATEGORIES: ReadonlyArray<{ id: ContradictionCategory; labelKey: string }> = [
  { id: 'fact_error', labelKey: 'deepCreative.v2.contradiction.factError' },
  { id: 'dramatic_tension', labelKey: 'deepCreative.v2.contradiction.dramaticTension' },
  { id: 'subjective_cognition', labelKey: 'deepCreative.v2.contradiction.subjectiveCognition' },
  { id: 'poetic_ambiguity', labelKey: 'deepCreative.v2.contradiction.poeticAmbiguity' },
];

interface DispositionActionSpec {
  disposition: ContradictionDisposition;
  labelKey: string;
  descKey: string;
  icon: FluentIconName;
  muted?: boolean;
}

const PRIMARY_DISPOSITION_ACTIONS: readonly DispositionActionSpec[] = [
  {
    disposition: 'preserve_tension',
    labelKey: 'deepCreative.v2.contradiction.actionProtectTension',
    descKey: 'deepCreative.v2.contradiction.actionProtectTensionDesc',
    icon: 'shield',
  },
  {
    disposition: 'accept_and_revise',
    labelKey: 'deepCreative.v2.contradiction.actionRevise',
    descKey: 'deepCreative.v2.contradiction.actionReviseDesc',
    icon: 'edit',
  },
  {
    disposition: 'partition_cognition',
    labelKey: 'deepCreative.v2.contradiction.actionPartitionPov',
    descKey: 'deepCreative.v2.contradiction.actionPartitionPovDesc',
    icon: 'chat',
  },
];

const SECONDARY_DISPOSITION_ACTIONS: readonly DispositionActionSpec[] = [
  {
    disposition: 'concede_ambiguity',
    labelKey: 'deepCreative.v2.contradiction.actionKeepBlank',
    descKey: 'deepCreative.v2.contradiction.actionKeepBlankDesc',
    icon: 'eye',
  },
  {
    disposition: 'supplement_card',
    labelKey: 'deepCreative.v2.contradiction.actionSupplement',
    descKey: 'deepCreative.v2.contradiction.actionSupplementDesc',
    icon: 'search',
  },
  {
    disposition: 'escalate_to_author',
    labelKey: 'deepCreative.v2.contradiction.actionEscalate',
    descKey: 'deepCreative.v2.contradiction.actionEscalateDesc',
    icon: 'chevronRight',
    muted: true,
  },
];

const ALL_DISPOSITION_ACTIONS: readonly DispositionActionSpec[] = [
  ...PRIMARY_DISPOSITION_ACTIONS,
  ...SECONDARY_DISPOSITION_ACTIONS,
];

function domainHintKey(hint: NonNullable<InquiryContradictionView['nwmDomainHint']>): string {
  switch (hint) {
    case 'public_canon':
      return 'deepCreative.v2.contradiction.domainPublicCanon';
    case 'character_belief':
      return 'deepCreative.v2.contradiction.domainCharacterBelief';
    case 'unspoken_subtext':
      return 'deepCreative.v2.contradiction.domainUnspokenSubtext';
    case 'author_hidden_truth':
      return 'deepCreative.v2.contradiction.domainAuthorHiddenTruth';
  }
}

function categoryLabelKey(category: ContradictionCategory): string {
  switch (category) {
    case 'fact_error':
      return 'deepCreative.v2.contradiction.factError';
    case 'dramatic_tension':
      return 'deepCreative.v2.contradiction.dramaticTension';
    case 'subjective_cognition':
      return 'deepCreative.v2.contradiction.subjectiveCognition';
    case 'poetic_ambiguity':
      return 'deepCreative.v2.contradiction.poeticAmbiguity';
  }
}

function dispositionLabelKey(disposition: ContradictionDisposition): string {
  return (
    ALL_DISPOSITION_ACTIONS.find((a) => a.disposition === disposition)?.labelKey ??
    'deepCreative.v2.contradiction.actionEscalate'
  );
}

/**
 * Returns the natural common-choice disposition hinted by the contradiction category.
 * Never returns `escalate_to_author` so deferring is never promoted as a default choice.
 */
function naturalCategoryDisposition(category: ContradictionCategory): ContradictionDisposition {
  switch (category) {
    case 'dramatic_tension':
      return 'preserve_tension';
    case 'fact_error':
      return 'accept_and_revise';
    case 'subjective_cognition':
      return 'partition_cognition';
    case 'poetic_ambiguity':
      return 'concede_ambiguity';
  }
}

export function isBlockingContradiction(item: InquiryContradictionView): boolean {
  return !item.authorRuling && item.recommendedDisposition === 'escalate_to_author';
}

export function ContradictionTriageSection({
  runId,
  contradictions,
  runStatus,
  onSubmitted,
}: ContradictionTriageSectionProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const diSubmitDecision = useDeepInquiryStore((s) => s.diSubmitDecision);
  const { t } = useI18n(resolvedLocale);

  const [filter, setFilter] = useState<'all' | ContradictionCategory>('all');
  const [draftDispositions, setDraftDispositions] = useState<
    Record<string, ContradictionDisposition>
  >({});
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [expandedCardIds, setExpandedCardIds] = useState<Record<string, boolean>>({});
  const [submittingByRunId, setSubmittingByRunId] = useState<Record<string, boolean>>({});
  const submitting = Boolean(submittingByRunId[runId]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const activeRunIdRef = useRef(runId);
  activeRunIdRef.current = runId;

  useEffect(() => {
    setFilter('all');
    setDraftDispositions({});
    setNotesById({});
    setExpandedCardIds({});
    setSubmitError(null);
  }, [runId]);

  const blockingItems = useMemo(
    () => contradictions.filter((c) => isBlockingContradiction(c)),
    [contradictions],
  );
  const allAutoHandledItems = useMemo(
    () =>
      contradictions.filter(
        (c) => !c.authorRuling && c.recommendedDisposition !== 'escalate_to_author',
      ),
    [contradictions],
  );
  const allRuledItems = useMemo(
    () => contradictions.filter((c) => Boolean(c.authorRuling)),
    [contradictions],
  );

  const showCategoryFilter = contradictions.length > 6;
  const autoHandledItems = useMemo(
    () =>
      !showCategoryFilter || filter === 'all'
        ? allAutoHandledItems
        : allAutoHandledItems.filter((c) => c.category === filter),
    [allAutoHandledItems, filter, showCategoryFilter],
  );
  const ruledItems = useMemo(
    () =>
      !showCategoryFilter || filter === 'all'
        ? allRuledItems
        : allRuledItems.filter((c) => c.category === filter),
    [allRuledItems, filter, showCategoryFilter],
  );

  const pendingRulings = useMemo(() => {
    const out: Array<{
      contradictionId: string;
      disposition: ContradictionDisposition;
      note?: string;
    }> = [];
    for (const item of contradictions) {
      const id = item.contradictionId;
      const draftDisp = draftDispositions[id];
      const hasNoteDraft = Object.prototype.hasOwnProperty.call(notesById, id);
      const nextNote =
        (hasNoteDraft ? notesById[id] : (item.authorRuling?.note ?? ''))?.trim() ?? '';
      const prevNote = (item.authorRuling?.note ?? '').trim();
      const noteChanged = hasNoteDraft && nextNote !== prevNote;

      if (draftDisp) {
        out.push({
          contradictionId: id,
          disposition: draftDisp,
          note: nextNote || undefined,
        });
      } else if (item.authorRuling && noteChanged) {
        out.push({
          contradictionId: id,
          disposition: item.authorRuling.disposition,
          note: nextNote || undefined,
        });
      }
    }
    return out;
  }, [contradictions, draftDispositions, notesById]);

  const blockingIdSet = useMemo(
    () => new Set(blockingItems.map((c) => c.contradictionId)),
    [blockingItems],
  );
  const resolvedBlockingCount = useMemo(
    () => blockingItems.filter((c) => Boolean(draftDispositions[c.contradictionId])).length,
    [blockingItems, draftDispositions],
  );
  const stagedOverridesCount = useMemo(
    () => pendingRulings.filter((r) => !blockingIdSet.has(r.contradictionId)).length,
    [pendingRulings, blockingIdSet],
  );
  const allBlockingSelected =
    blockingItems.length === 0 || resolvedBlockingCount === blockingItems.length;
  const showConfirmBar = blockingItems.length > 0 || pendingRulings.length > 0;

  const toggleExpandedCard = (contradictionId: string) => {
    setExpandedCardIds((prev) => ({
      ...prev,
      [contradictionId]: !prev[contradictionId],
    }));
  };

  const handleStageDisposition = (
    contradictionId: string,
    disposition: ContradictionDisposition,
  ) => {
    setSubmitError(null);
    setDraftDispositions((prev) => ({
      ...prev,
      [contradictionId]: disposition,
    }));
  };

  const handleCancelDraft = (contradictionId: string) => {
    setDraftDispositions((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, contradictionId)) return prev;
      const next = { ...prev };
      delete next[contradictionId];
      return next;
    });
    setNotesById((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, contradictionId)) return prev;
      const next = { ...prev };
      delete next[contradictionId];
      return next;
    });
  };

  const handleConfirmSubmit = async () => {
    if (submitting || !allBlockingSelected || pendingRulings.length === 0) return;
    const targetRunId = runId;
    setSubmittingByRunId((prev) => ({ ...prev, [targetRunId]: true }));
    setSubmitError(null);
    const submittedIds = new Set(pendingRulings.map((r) => r.contradictionId));
    try {
      const res = await diSubmitDecision({
        runId: targetRunId,
        contradictionRulings: pendingRulings,
      });
      if (activeRunIdRef.current !== targetRunId) return;
      if (res?.ok) {
        const dropIds = <T,>(prev: Record<string, T>): Record<string, T> => {
          const next = { ...prev };
          for (const id of submittedIds) delete next[id];
          return next;
        };
        setDraftDispositions(dropIds);
        setNotesById(dropIds);
        setExpandedCardIds(dropIds);
        onSubmitted?.();
      } else {
        setSubmitError(
          t('deepCreative.v2.contradiction.submitFailedError', { reason: res?.error ?? '-' }),
        );
      }
    } finally {
      setSubmittingByRunId((prev) => ({ ...prev, [targetRunId]: false }));
    }
  };

  const renderDetailEditor = (
    item: InquiryContradictionView,
    tier: 'blocking' | 'auto' | 'ruled',
  ) => {
    const id = item.contradictionId;
    const draftDisp = draftDispositions[id];
    const selectedDisp =
      tier === 'ruled'
        ? (draftDisp ?? item.authorRuling?.disposition ?? null)
        : (draftDisp ?? null);
    const commonChoiceDisp = tier === 'blocking' ? naturalCategoryDisposition(item.category) : null;
    const aiProposedDisp =
      tier === 'auto' && item.recommendedDisposition !== 'escalate_to_author'
        ? item.recommendedDisposition
        : null;
    const hasDraftChanges =
      Boolean(draftDisp) ||
      (Object.prototype.hasOwnProperty.call(notesById, id) &&
        notesById[id]!.trim() !== (item.authorRuling?.note ?? '').trim());

    return (
      <div className="di-contradiction-detail-body">
        <div className="di-contradiction-claims">
          <div className="di-contradiction-claim">
            <span className="di-contradiction-claim__label">
              {t('deepCreative.v2.contradiction.claimALabel')}
              {item.claimA.sourceRef ? ` · ${item.claimA.sourceRef}` : ''}
            </span>
            <p className="di-contradiction-claim__text">{item.claimA.text}</p>
          </div>
          <div className="di-contradiction-claim">
            <span className="di-contradiction-claim__label">
              {t('deepCreative.v2.contradiction.claimBLabel')}
              {item.claimB.sourceRef ? ` · ${item.claimB.sourceRef}` : ''}
            </span>
            <p className="di-contradiction-claim__text">{item.claimB.text}</p>
          </div>
        </div>

        <div className="di-disposition-primary-grid" role="group" aria-label={item.title}>
          {PRIMARY_DISPOSITION_ACTIONS.map((act) => {
            const isSelected = selectedDisp === act.disposition;
            const isCommonChoice = commonChoiceDisp === act.disposition;
            const isAiProposed = aiProposedDisp === act.disposition;
            return (
              <button
                key={act.disposition}
                type="button"
                className={`di-disposition-option-card${isSelected ? ' is-selected' : ''}`}
                aria-pressed={isSelected}
                data-disposition={act.disposition}
                data-selected={isSelected ? 'true' : 'false'}
                disabled={submitting}
                onClick={() => handleStageDisposition(id, act.disposition)}
              >
                <div className="di-disposition-option-card__top">
                  <span className="di-disposition-option-card__title-row">
                    <FluentIcon name={act.icon} className="di-disposition-option-card__icon" />
                    <span className="di-disposition-option-card__title">{t(act.labelKey)}</span>
                  </span>
                  <span className="di-disposition-option-card__indicators">
                    {isCommonChoice && !isSelected && (
                      <Badge appearance="outline" size="small" shape="rounded">
                        {t('deepCreative.v2.contradiction.commonChoiceTag')}
                      </Badge>
                    )}
                    {isAiProposed && !isSelected && (
                      <Badge appearance="outline" size="small" shape="rounded">
                        {t('deepCreative.v2.contradiction.aiProposedTag')}
                      </Badge>
                    )}
                    {isSelected && (
                      <FluentIcon name="check" className="di-disposition-option-card__check" />
                    )}
                  </span>
                </div>
                <span className="di-disposition-option-card__desc">{t(act.descKey)}</span>
              </button>
            );
          })}
        </div>

        <div className="di-disposition-secondary-wrap">
          <span className="di-disposition-secondary-label">
            {t('deepCreative.v2.contradiction.secondaryActionsLabel')}
          </span>
          <div className="di-disposition-secondary-row">
            {SECONDARY_DISPOSITION_ACTIONS.map((act) => {
              const isSelected = selectedDisp === act.disposition;
              const isCommonChoice = commonChoiceDisp === act.disposition;
              const isAiProposed = aiProposedDisp === act.disposition;
              return (
                <Tooltip key={act.disposition} label={t(act.descKey)} multiline>
                  <button
                    type="button"
                    className={`di-disposition-secondary-btn${act.muted ? ' di-disposition-secondary-btn--defer' : ''}${isSelected ? ' is-selected' : ''}`}
                    aria-pressed={isSelected}
                    data-disposition={act.disposition}
                    data-selected={isSelected ? 'true' : 'false'}
                    disabled={submitting}
                    onClick={() => handleStageDisposition(id, act.disposition)}
                  >
                    <FluentIcon name={isSelected ? 'check' : act.icon} />
                    <span>{t(act.labelKey)}</span>
                    {isCommonChoice && !isSelected && (
                      <Badge appearance="outline" size="small" shape="rounded">
                        {t('deepCreative.v2.contradiction.commonChoiceTag')}
                      </Badge>
                    )}
                    {isAiProposed && !isSelected && (
                      <Badge appearance="outline" size="small" shape="rounded">
                        {t('deepCreative.v2.contradiction.aiProposedTag')}
                      </Badge>
                    )}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </div>

        <div className="di-contradiction-card__note-row">
          <Input
            size="small"
            className="di-contradiction-card__note-input"
            value={notesById[id] ?? item.authorRuling?.note ?? ''}
            onChange={(_, d) => setNotesById((prev) => ({ ...prev, [id]: d.value }))}
            placeholder={t('deepCreative.v2.contradiction.rulingNotePlaceholder')}
            disabled={submitting}
          />
          {tier !== 'blocking' && hasDraftChanges && (
            <Button
              size="small"
              appearance="subtle"
              disabled={submitting}
              onClick={() => handleCancelDraft(id)}
            >
              {t('deepCreative.v2.contradiction.cancelOverrideBtn')}
            </Button>
          )}
        </div>
      </div>
    );
  };

  if (contradictions.length === 0) {
    return (
      <section className="di-contradiction-section" data-testid="di-contradiction-triage">
        <header className="di-contradiction-section__header">
          <h3 className="di-section-title">{t('deepCreative.v2.contradiction.sectionTitle')}</h3>
        </header>
        <p className="di-empty-hint">{t('deepCreative.v2.contradiction.emptyHint')}</p>
      </section>
    );
  }

  const confirmBarStatusText =
    blockingItems.length > 0
      ? stagedOverridesCount > 0
        ? t('deepCreative.v2.contradiction.confirmBarProgressWithOverrides', {
            resolved: resolvedBlockingCount,
            total: blockingItems.length,
            overrides: stagedOverridesCount,
          })
        : t('deepCreative.v2.contradiction.confirmBarProgress', {
            resolved: resolvedBlockingCount,
            total: blockingItems.length,
          })
      : t('deepCreative.v2.contradiction.confirmBarStagedOverrides', {
          count: pendingRulings.length,
        });

  const confirmButtonLabel =
    blockingItems.length > 0
      ? submitting
        ? t('deepCreative.v2.contradiction.confirmingAndContinuingBtn')
        : t('deepCreative.v2.contradiction.confirmAndContinueBtn')
      : submitting
        ? t('deepCreative.v2.contradiction.savingRulingsBtn')
        : runStatus === 'completed'
          ? t('deepCreative.v2.contradiction.saveAndRefreshReportBtn')
          : t('deepCreative.v2.contradiction.saveRulingChangesBtn');

  return (
    <section className="di-contradiction-section" data-testid="di-contradiction-triage">
      <header className="di-contradiction-section__header">
        <h3 className="di-section-title">{t('deepCreative.v2.contradiction.sectionTitle')}</h3>
      </header>

      {/* Tier ①: Blocking items requiring author ruling (always pinned & expanded at top) */}
      {blockingItems.length > 0 && (
        <div
          className="di-contradiction-tier di-contradiction-tier--blocking"
          data-testid="di-contradiction-blocking-zone"
        >
          <div className="di-contradiction-tier__head">
            <h4 className="di-contradiction-tier__title">
              <FluentIcon name="warning" className="di-contradiction-tier__warn-icon" />
              <span>
                {t('deepCreative.v2.contradiction.blockingGroupTitle', {
                  count: blockingItems.length,
                })}
              </span>
            </h4>
            <p className="di-contradiction-tier__guide">
              {t('deepCreative.v2.contradiction.blockingGroupGuide', {
                count: blockingItems.length,
              })}
            </p>
          </div>

          <div className="di-contradiction-list">
            {blockingItems.map((item, idx) => (
              <article
                key={item.contradictionId}
                className="di-contradiction-card di-contradiction-card--blocking"
                data-contradiction-id={item.contradictionId}
                data-blocking-card="true"
                data-blocking-index={idx}
              >
                <div className="di-contradiction-card__head">
                  <Badge appearance="filled" color="warning" shape="rounded">
                    {t('deepCreative.v2.contradiction.blockingBadge')}
                  </Badge>
                  <span className="di-contradiction-card__category">
                    {t(categoryLabelKey(item.category))}
                  </span>
                  <strong className="di-contradiction-card__title">{item.title}</strong>
                  {item.nwmDomainHint && (
                    <Badge appearance="tint" shape="rounded">
                      {t(domainHintKey(item.nwmDomainHint))}
                    </Badge>
                  )}
                </div>

                {renderDetailEditor(item, 'blocking')}
              </article>
            ))}
          </div>
        </div>
      )}

      {/* Noise-reduced category filter: only shown above secondary collapsibles when total > 6 */}
      {showCategoryFilter && (allAutoHandledItems.length > 0 || allRuledItems.length > 0) && (
        <div
          className="di-pill-row di-contradiction-filter-row"
          role="group"
          aria-label={t('deepCreative.v2.contradiction.sectionTitle')}
          data-testid="di-contradiction-category-filter"
        >
          <button
            type="button"
            className={`di-pill-btn${filter === 'all' ? ' is-active' : ''}`}
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            {t('deepCreative.v2.contradiction.filterAll', { count: contradictions.length })}
          </button>
          {CATEGORIES.map((cat) => {
            const count = contradictions.filter((c) => c.category === cat.id).length;
            return (
              <button
                key={cat.id}
                type="button"
                className={`di-pill-btn${filter === cat.id ? ' is-active' : ''}`}
                aria-pressed={filter === cat.id}
                data-filter-category={cat.id}
                onClick={() => setFilter(cat.id)}
              >
                {t(cat.labelKey)} ({count})
              </button>
            );
          })}
        </div>
      )}

      {/* Tier ②: System auto-handled items (default collapsed via shared Collapsible) */}
      {autoHandledItems.length > 0 && (
        <div className="di-contradiction-tier" data-testid="di-contradiction-auto-zone">
          <Collapsible
            defaultOpen={false}
            className="di-contradiction-collapsible"
            headerClassName="di-contradiction-collapsible__header"
            bodyClassName="di-contradiction-collapsible__body"
            chevron="start"
            header={
              <span className="di-contradiction-collapsible__label">
                {t('deepCreative.v2.contradiction.autoGroupHeader', {
                  count: autoHandledItems.length,
                })}
              </span>
            }
          >
            <div className="di-contradiction-compact-list">
              {autoHandledItems.map((item) => {
                const expanded = Boolean(expandedCardIds[item.contradictionId]);
                const stagedDisp = draftDispositions[item.contradictionId];
                return (
                  <article
                    key={item.contradictionId}
                    className={`di-contradiction-compact-item di-contradiction-compact-item--${item.category}${expanded ? ' is-expanded' : ''}`}
                    data-contradiction-id={item.contradictionId}
                    data-testid={`di-auto-row-${item.contradictionId}`}
                  >
                    <div className="di-contradiction-compact-row">
                      <div className="di-contradiction-compact-row__main">
                        <strong className="di-contradiction-compact-row__title">
                          {item.title}
                        </strong>
                        {stagedDisp ? (
                          <Badge appearance="tint" color="brand" shape="rounded">
                            {t('deepCreative.v2.contradiction.stagedOverrideBadge', {
                              disposition: t(dispositionLabelKey(stagedDisp)),
                            })}
                          </Badge>
                        ) : (
                          <Badge appearance="tint" shape="rounded">
                            {t('deepCreative.v2.contradiction.autoProposedBadge', {
                              disposition: t(dispositionLabelKey(item.recommendedDisposition)),
                            })}
                          </Badge>
                        )}
                      </div>
                      <Button
                        size="small"
                        appearance="subtle"
                        data-testid={`di-auto-expand-${item.contradictionId}`}
                        aria-expanded={expanded}
                        onClick={() => toggleExpandedCard(item.contradictionId)}
                      >
                        {expanded
                          ? t('deepCreative.v2.contradiction.collapseDetailBtn')
                          : t('deepCreative.v2.contradiction.expandOrOverrideBtn')}
                      </Button>
                    </div>

                    {expanded && (
                      <div className="di-contradiction-compact-item__detail">
                        <div className="di-contradiction-card__head">
                          <span className="di-contradiction-card__category">
                            {t(categoryLabelKey(item.category))}
                          </span>
                          {item.nwmDomainHint && (
                            <Badge appearance="tint" shape="rounded">
                              {t(domainHintKey(item.nwmDomainHint))}
                            </Badge>
                          )}
                        </div>
                        {renderDetailEditor(item, 'auto')}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </Collapsible>
        </div>
      )}

      {/* Tier ③: Already ruled archive (default collapsed via shared Collapsible) */}
      {ruledItems.length > 0 && (
        <div className="di-contradiction-tier" data-testid="di-contradiction-ruled-zone">
          <Collapsible
            defaultOpen={false}
            className="di-contradiction-collapsible"
            headerClassName="di-contradiction-collapsible__header"
            bodyClassName="di-contradiction-collapsible__body"
            chevron="start"
            header={
              <span className="di-contradiction-collapsible__label">
                {t('deepCreative.v2.contradiction.ruledGroupHeader', {
                  count: ruledItems.length,
                })}
              </span>
            }
          >
            <div className="di-contradiction-compact-list">
              {ruledItems.map((item) => {
                const expanded = Boolean(expandedCardIds[item.contradictionId]);
                const stagedDisp = draftDispositions[item.contradictionId];
                const effectiveDisp = stagedDisp ?? item.authorRuling!.disposition;
                const notePreview = (
                  notesById[item.contradictionId] ??
                  item.authorRuling?.note ??
                  ''
                ).trim();
                return (
                  <article
                    key={item.contradictionId}
                    className={`di-contradiction-compact-item di-contradiction-compact-item--ruled${expanded ? ' is-expanded' : ''}`}
                    data-contradiction-id={item.contradictionId}
                    data-testid={`di-ruled-row-${item.contradictionId}`}
                  >
                    <div className="di-contradiction-compact-row">
                      <div className="di-contradiction-compact-row__main">
                        <strong className="di-contradiction-compact-row__title">
                          {item.title}
                        </strong>
                        <Badge
                          appearance={stagedDisp ? 'tint' : 'filled'}
                          color={stagedDisp ? 'brand' : 'success'}
                          shape="rounded"
                        >
                          {stagedDisp
                            ? t('deepCreative.v2.contradiction.stagedOverrideBadge', {
                                disposition: t(dispositionLabelKey(stagedDisp)),
                              })
                            : t('deepCreative.v2.contradiction.rulingRecorded', {
                                disposition: t(dispositionLabelKey(effectiveDisp)),
                              })}
                        </Badge>
                        {notePreview && (
                          <span className="di-contradiction-compact-row__note" title={notePreview}>
                            {notePreview}
                          </span>
                        )}
                      </div>
                      <Button
                        size="small"
                        appearance="subtle"
                        data-testid={`di-ruled-edit-${item.contradictionId}`}
                        aria-expanded={expanded}
                        onClick={() => toggleExpandedCard(item.contradictionId)}
                      >
                        {expanded
                          ? t('deepCreative.v2.contradiction.collapseDetailBtn')
                          : t('deepCreative.v2.contradiction.editRulingBtn')}
                      </Button>
                    </div>

                    {expanded && (
                      <div className="di-contradiction-compact-item__detail">
                        <div className="di-contradiction-card__head">
                          <span className="di-contradiction-card__category">
                            {t(categoryLabelKey(item.category))}
                          </span>
                          {item.nwmDomainHint && (
                            <Badge appearance="tint" shape="rounded">
                              {t(domainHintKey(item.nwmDomainHint))}
                            </Badge>
                          )}
                        </div>
                        {renderDetailEditor(item, 'ruled')}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </Collapsible>
        </div>
      )}

      {/* Scheme A: Sticky bottom confirmation bar (atomic batch submit) */}
      {showConfirmBar && (
        <div className="di-contradiction-confirm-bar" data-testid="di-contradiction-confirm-bar">
          {submitError && (
            <MessageBar intent="error" layout="multiline">
              <MessageBarBody>{submitError}</MessageBarBody>
            </MessageBar>
          )}
          <div className="di-contradiction-confirm-bar__row">
            <span
              className="di-contradiction-confirm-bar__status"
              data-testid="di-contradiction-confirm-status"
            >
              {confirmBarStatusText}
            </span>
            <Button
              appearance="primary"
              icon={<FluentIcon name="check" />}
              disabled={submitting || !allBlockingSelected || pendingRulings.length === 0}
              data-testid="di-contradiction-confirm-btn"
              onClick={() => void handleConfirmSubmit()}
            >
              {confirmButtonLabel}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
