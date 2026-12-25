import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { InquiryDivergenceOptionView, InquiryRunStatus } from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { sameProjectPath } from '../../../shared/store/projectRunBusy';
import { useI18n } from '../../../shared/i18n/useI18n';
import { Badge, Button, Checkbox, FluentIcon, Textarea } from '../../../shared/components/fluent';
import {
  AlertBanner,
  FieldError,
  InlineNotice,
  type AlertBannerAction,
} from '../../../shared/components/feedback';
import { EmptyState } from '../../../shared/components/shells/EmptyState';
import { formatInquiryErrorDisplay } from './inquiryStatusFormat';

export interface DivergenceRulingSectionProps {
  runId: string;
  projectPath: string | null;
  runStatus?: InquiryRunStatus;
  divergenceOptions: InquiryDivergenceOptionView[];
  savedOptionIds?: string[];
  savedNote?: string;
  blockingContradictionCount: number;
  displayBlockingCount: number;
  isAwaitingDispose: boolean;
  isActiveRunRunning: boolean;
  onJumpToContradictions: () => void;
  onJumpToTab: (tab: 'dag' | 'report') => void;
}

type Translator = (key: string, params?: Record<string, string | number>) => string;

function sameOptionIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

function buildSuccessFeedback(params: {
  runStatus?: InquiryRunStatus;
  prevStatus?: InquiryRunStatus;
  blockingContradictionCount: number;
  t: Translator;
  onJumpToTab: (tab: 'dag' | 'report') => void;
  onJumpToContradictions: () => void;
}): { title: string; body: string; action: AlertBannerAction } {
  const {
    runStatus,
    prevStatus,
    blockingContradictionCount,
    t,
    onJumpToTab,
    onJumpToContradictions,
  } = params;
  if (runStatus === 'completed') {
    return {
      title: t('deepCreative.v2.divergence.savedCompletedTitle'),
      body: t('deepCreative.v2.divergence.savedCompletedBody'),
      action: {
        label: t('deepCreative.v2.divergence.goToReportBtn'),
        icon: <FluentIcon name="documentText" />,
        appearance: 'primary',
        'data-testid': 'di-divergence-next-step-btn',
        onClick: () => onJumpToTab('report'),
      },
    };
  }
  if (runStatus === 'running' || runStatus === 'pending') {
    const resumed =
      prevStatus === 'awaiting-author' || prevStatus === 'partial' || prevStatus === 'paused';
    return {
      title: t(
        resumed
          ? 'deepCreative.v2.divergence.savedResumedTitle'
          : 'deepCreative.v2.divergence.savedRunningTitle',
      ),
      body: t(
        resumed
          ? 'deepCreative.v2.divergence.savedResumedBody'
          : 'deepCreative.v2.divergence.savedRunningBody',
      ),
      action: {
        label: t('deepCreative.v2.divergence.goToProgressBtn'),
        icon: <FluentIcon name="chevronRight" />,
        appearance: 'primary',
        'data-testid': 'di-divergence-next-step-btn',
        onClick: () => onJumpToTab('dag'),
      },
    };
  }
  if (runStatus === 'awaiting-author' && blockingContradictionCount > 0) {
    return {
      title: t('deepCreative.v2.divergence.savedGenericTitle'),
      body: t('deepCreative.v2.divergence.savedBlockedByContradictionsBody'),
      action: {
        label: t('deepCreative.v2.divergence.goToContradictionsBtn'),
        icon: <FluentIcon name="chevronRight" />,
        appearance: 'primary',
        'data-testid': 'di-divergence-next-step-btn',
        onClick: onJumpToContradictions,
      },
    };
  }
  return {
    title: t('deepCreative.v2.divergence.savedGenericTitle'),
    body: t('deepCreative.v2.divergence.savedGenericBody'),
    action: {
      label: t('deepCreative.v2.divergence.goToProgressBtn'),
      icon: <FluentIcon name="chevronRight" />,
      appearance: 'secondary',
      'data-testid': 'di-divergence-next-step-btn',
      onClick: () => onJumpToTab('dag'),
    },
  };
}

export function DivergenceRulingSection({
  runId,
  projectPath,
  runStatus,
  divergenceOptions,
  savedOptionIds,
  savedNote,
  blockingContradictionCount,
  displayBlockingCount,
  isAwaitingDispose,
  isActiveRunRunning,
  onJumpToContradictions,
  onJumpToTab,
}: DivergenceRulingSectionProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { diRunDraftByRunId, diSubmitDecision, diPatchRunDraft } = useDeepInquiryStore(
    useShallow((s) => ({
      diRunDraftByRunId: s.diRunDraftByRunId,
      diSubmitDecision: s.diSubmitDecision,
      diPatchRunDraft: s.diPatchRunDraft,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const [submittingByRunId, setSubmittingByRunId] = useState<Record<string, boolean>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [justSubmitted, setJustSubmitted] = useState<{
    runId: string;
    prevStatus?: InquiryRunStatus;
  } | null>(null);
  const submittingRunIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const latestRunIdRef = useRef(runId);
  latestRunIdRef.current = runId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSubmitError(null);
    setJustSubmitted(null);
  }, [runId, projectPath]);

  const submitting = Boolean(submittingByRunId[runId]);
  const currentDraft = diRunDraftByRunId[runId];
  const validOptionIdSet = useMemo(
    () => new Set(divergenceOptions.map((opt) => opt.optionId)),
    [divergenceOptions],
  );
  const normalizedSavedOptionIds = useMemo(
    () => Array.from(new Set((savedOptionIds ?? []).filter((id) => validOptionIdSet.has(id)))),
    [savedOptionIds, validOptionIdSet],
  );
  const normalizedSavedNote = savedNote ?? '';
  const hasSavedDecision =
    normalizedSavedOptionIds.length > 0 || normalizedSavedNote.trim().length > 0;
  const effectiveOptionIds = useMemo(() => {
    const raw =
      currentDraft?.selectedOptionIds !== undefined
        ? currentDraft.selectedOptionIds
        : normalizedSavedOptionIds;
    return Array.from(new Set(raw.filter((id) => validOptionIdSet.has(id))));
  }, [currentDraft?.selectedOptionIds, normalizedSavedOptionIds, validOptionIdSet]);
  const effectiveNote =
    currentDraft?.decisionNote !== undefined ? currentDraft.decisionNote : normalizedSavedNote;
  const hasUnsavedChanges =
    !sameOptionIdSet(effectiveOptionIds, normalizedSavedOptionIds) ||
    effectiveNote.trim() !== normalizedSavedNote.trim();
  const hasAnyInput = effectiveOptionIds.length > 0 || effectiveNote.trim().length > 0;
  const canSubmit = hasSavedDecision ? hasAnyInput && hasUnsavedChanges : hasAnyInput;
  const showSuccessBanner = Boolean(
    justSubmitted && justSubmitted.runId === runId && !hasUnsavedChanges && !submitError,
  );
  const savedRouteTitles = useMemo(() => {
    if (normalizedSavedOptionIds.length === 0) return [];
    const byId = new Map(divergenceOptions.map((opt) => [opt.optionId, opt.title]));
    return normalizedSavedOptionIds.map((id) => byId.get(id) ?? id);
  }, [divergenceOptions, normalizedSavedOptionIds]);

  const clearFeedback = () => {
    setSubmitError(null);
    setJustSubmitted(null);
  };

  const toggleOptionId = (optionId: string) => {
    if (submitting) return;
    clearFeedback();
    const next = effectiveOptionIds.includes(optionId)
      ? effectiveOptionIds.filter((id) => id !== optionId)
      : [...effectiveOptionIds, optionId];
    diPatchRunDraft(runId, { selectedOptionIds: next });
  };

  const handleSubmit = async () => {
    if (submitting || submittingRunIdsRef.current.has(runId) || !canSubmit) return;
    const submitRunId = runId;
    const submitProjectPath = projectPath;
    const prevStatus = runStatus;
    submittingRunIdsRef.current.add(submitRunId);
    setSubmittingByRunId((prev) => ({ ...prev, [submitRunId]: true }));
    clearFeedback();
    try {
      const trimmedNote = effectiveNote.trim();
      const res = await diSubmitDecision({
        runId: submitRunId,
        selectedOptionIds: effectiveOptionIds,
        authorNote: trimmedNote,
      });
      if (!sameProjectPath(useAppStore.getState().currentProject?.path, submitProjectPath)) return;
      if (res?.ok) {
        // Clear local draft overrides so the view seamlessly reflects persisted backend truth.
        diPatchRunDraft(submitRunId, { selectedOptionIds: undefined, decisionNote: undefined });
        if (mountedRef.current && latestRunIdRef.current === submitRunId) {
          setJustSubmitted({ runId: submitRunId, prevStatus });
        }
      } else if (mountedRef.current && latestRunIdRef.current === submitRunId) {
        const rawErr = res?.error ?? '-';
        setSubmitError(
          t('deepCreative.v2.divergence.submitFailedError', {
            reason: formatInquiryErrorDisplay(rawErr, t),
          }),
        );
      }
    } finally {
      submittingRunIdsRef.current.delete(submitRunId);
      if (mountedRef.current) {
        setSubmittingByRunId((prev) => ({ ...prev, [submitRunId]: false }));
      }
    }
  };

  const rehydratedAction: AlertBannerAction | undefined =
    runStatus === 'completed'
      ? {
          label: t('deepCreative.v2.divergence.goToReportBtn'),
          icon: <FluentIcon name="documentText" />,
          appearance: 'subtle',
          'data-testid': 'di-divergence-summary-next-btn',
          onClick: () => onJumpToTab('report'),
        }
      : runStatus === 'running' || runStatus === 'pending'
        ? {
            label: t('deepCreative.v2.divergence.goToProgressBtn'),
            icon: <FluentIcon name="chevronRight" />,
            appearance: 'subtle',
            'data-testid': 'di-divergence-summary-next-btn',
            onClick: () => onJumpToTab('dag'),
          }
        : undefined;

  const successFeedback =
    showSuccessBanner && justSubmitted
      ? buildSuccessFeedback({
          runStatus,
          prevStatus: justSubmitted.prevStatus,
          blockingContradictionCount,
          t,
          onJumpToTab,
          onJumpToContradictions,
        })
      : null;

  const noteOnly = effectiveOptionIds.length === 0 && effectiveNote.trim().length > 0;
  const submitButtonLabel = submitting
    ? t(
        hasSavedDecision
          ? 'deepCreative.v2.divergence.updatingDecisionBtn'
          : 'deepCreative.v2.divergence.submittingDecisionBtn',
      )
    : hasSavedDecision && !hasUnsavedChanges
      ? t('deepCreative.v2.divergence.alreadyRuledBtn')
      : hasSavedDecision
        ? noteOnly
          ? t('deepCreative.v2.divergence.updateNoteOnlyBtn')
          : t('deepCreative.v2.divergence.updateDecisionBtn', { count: effectiveOptionIds.length })
        : noteOnly
          ? t('deepCreative.v2.divergence.submitNoteOnlyBtn')
          : t('deepCreative.v2.divergence.submitDecisionBtn', { count: effectiveOptionIds.length });

  const actionHelperText = !hasAnyInput
    ? t('deepCreative.v2.divergence.selectAtLeastOneHint')
    : hasSavedDecision && !hasUnsavedChanges
      ? t('deepCreative.v2.divergence.editHintAfterRuled')
      : null;

  return (
    <section className="di-divergence-section" data-testid="di-divergence-section">
      <h3 className="di-section-title">{t('deepCreative.v2.divergence.sectionTitle')}</h3>
      {divergenceOptions.length === 0 ? (
        blockingContradictionCount > 0 || isAwaitingDispose ? (
          <EmptyState
            decorated={false}
            iconName="warning"
            data-testid="di-divergence-blocked-empty"
            title={t('deepCreative.v2.divergence.blockedByContradictionsTitle')}
            description={t('deepCreative.v2.divergence.blockedByContradictionsDesc', {
              count: displayBlockingCount,
            })}
            primaryAction={{
              label: t('deepCreative.v2.divergence.goToContradictionsBtn'),
              icon: <FluentIcon name="chevronRight" />,
              onClick: onJumpToContradictions,
            }}
          />
        ) : (
          <EmptyState
            decorated={false}
            iconName="branch"
            data-testid={isActiveRunRunning ? 'di-divergence-running-empty' : undefined}
            title={t(
              isActiveRunRunning
                ? 'deepCreative.v2.divergence.runningEmptyTitle'
                : 'deepCreative.v2.divergence.emptyTitle',
            )}
            description={t(
              isActiveRunRunning
                ? 'deepCreative.v2.divergence.runningEmptyDesc'
                : 'deepCreative.v2.divergence.emptyHint',
            )}
          />
        )
      ) : (
        <div className="di-divergence-list">
          {hasSavedDecision && !showSuccessBanner && (
            <InlineNotice
              intent="success"
              compact
              animated={false}
              className="di-divergence-ruled-notice"
              data-testid="di-divergence-ruled-summary"
              title={t('deepCreative.v2.divergence.ruledSummaryTitle')}
              action={rehydratedAction}
            >
              {savedRouteTitles.length > 0
                ? t('deepCreative.v2.divergence.ruledSummaryRoutes', {
                    routes: savedRouteTitles.join(' · '),
                  })
                : t('deepCreative.v2.divergence.ruledSummaryNoteOnly')}
            </InlineNotice>
          )}
          {divergenceOptions.map((opt) => {
            const checked = effectiveOptionIds.includes(opt.optionId);
            const isRuled = normalizedSavedOptionIds.includes(opt.optionId);
            const stateClass = checked ? (isRuled ? ' is-ruled' : ' is-selected') : '';
            return (
              <article
                key={opt.optionId}
                className={`di-divergence-card${stateClass}`}
                data-option-id={opt.optionId}
                data-ruled={isRuled ? 'true' : 'false'}
              >
                <div className="di-divergence-card__head">
                  <Checkbox
                    className="di-divergence-card__checkbox"
                    checked={checked}
                    disabled={submitting}
                    onChange={() => toggleOptionId(opt.optionId)}
                    label={opt.title}
                  />
                  {(isRuled || opt.recommended) && (
                    <div className="di-divergence-card__badges">
                      {isRuled && (
                        <Badge
                          appearance="filled"
                          color="success"
                          size="small"
                          shape="rounded"
                          className="di-divergence-ruled-badge"
                          data-testid={`di-divergence-ruled-badge-${opt.optionId}`}
                        >
                          {t('deepCreative.v2.divergence.ruledBadge')}
                        </Badge>
                      )}
                      {opt.recommended && (
                        <Badge appearance="tint" color="success" size="small" shape="rounded">
                          {t('deepCreative.v2.divergence.recommendedBadge')}
                        </Badge>
                      )}
                    </div>
                  )}
                </div>
                <p className="di-divergence-card__summary">{opt.summary}</p>
                {opt.affectedChaptersHint && (
                  <div className="di-muted-hint">
                    {t('deepCreative.v2.divergence.affectedChapters', {
                      hint: opt.affectedChaptersHint,
                    })}
                  </div>
                )}
              </article>
            );
          })}
          <Textarea
            className="di-divergence-note"
            rows={2}
            disabled={submitting}
            value={effectiveNote}
            onChange={(_, d) => {
              clearFeedback();
              diPatchRunDraft(runId, { decisionNote: d.value });
            }}
            placeholder={t('deepCreative.v2.divergence.notePlaceholder')}
          />
          <div className="di-divergence-footer">
            {submitError && (
              <FieldError data-testid="di-divergence-submit-error">{submitError}</FieldError>
            )}
            {successFeedback && (
              <AlertBanner
                intent="success"
                compact
                animated
                data-testid="di-divergence-submit-success"
                title={successFeedback.title}
                onDismiss={() => setJustSubmitted(null)}
                action={successFeedback.action}
              >
                {successFeedback.body}
              </AlertBanner>
            )}
            <div className="di-divergence-actions">
              {actionHelperText && (
                <span className="di-divergence-actions__hint" data-testid="di-divergence-hint">
                  {actionHelperText}
                </span>
              )}
              <div className="di-divergence-actions__buttons">
                {hasSavedDecision && hasUnsavedChanges && (
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={submitting}
                    className="di-divergence-reset-btn"
                    data-testid="di-reset-divergence-draft-btn"
                    onClick={() => {
                      if (submitting) return;
                      clearFeedback();
                      diPatchRunDraft(runId, {
                        selectedOptionIds: undefined,
                        decisionNote: undefined,
                      });
                    }}
                  >
                    {t('deepCreative.v2.divergence.resetDraftBtn')}
                  </Button>
                )}
                <Button
                  appearance="primary"
                  disabled={submitting || !canSubmit}
                  className="di-divergence-submit-btn"
                  data-testid="di-submit-divergence-btn"
                  onClick={() => void handleSubmit()}
                >
                  {submitButtonLabel}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
