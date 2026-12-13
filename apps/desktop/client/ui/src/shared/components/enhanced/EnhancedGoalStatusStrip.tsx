import { useEffect, useMemo, useState } from 'react';
import type {
  EnhancedRuntimeBudgetUnits,
  EnhancedRuntimeGoal,
  EnhancedRuntimeRatingsResult,
  ModelConfig,
  PersistedContentRatingTag,
} from '@closure/shared-contracts';
import { Badge, Button, DangerButton, FluentIcon } from '../fluent';
import { FieldError, InlineNotice, StatusIndicator } from '../feedback';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import {
  formatEnhancedRuntimeError,
  getEnhancedGoalProcessMeta,
  type EnhancedRuntimeEntryError,
} from '../../api/enhancedGenerationRuntime';
import { ContentRatingBadge } from './ContentRatingBadge';
import {
  deriveEnhancedGoalState,
  KNOWN_ENHANCED_GOAL_FAMILIES,
  resolveEnhancedModelDisplayName,
} from './enhancedGoalState';
import {
  dismissEnhancedGoalId,
  getEnhancedGoalIdentity,
  isEnhancedGoalBudgetTriggered,
} from './enhancedGoalVisibility';
import {
  BUDGET_COUNT_DIMENSIONS,
  EnhancedGoalBudgetSection,
  extractBudgetDimensions,
  hasAnyBudgetUnits,
  parseBudgetDeltaInputs,
  parsePositiveMoneyMajorToMicros,
  type BudgetCountDimension,
} from './EnhancedGoalBudgetSection';
import './enhanced.css';

export { parsePositiveMoneyMajorToMicros };

const KNOWN_REASON_CODES = new Set([
  'budget-paused',
  'classification-pending',
  'enhancement-not-effective',
  'publication-uncertain',
  'evaluator-fault',
  'host-fault',
  'no-progress',
  'yield',
  'cancelled',
  'goal-incomplete',
]);

export type EnhancedGoalView = Omit<EnhancedRuntimeGoal, 'running'> & {
  running?: boolean;
};

export interface FallbackPersistedRatingItem {
  id: string;
  tag: PersistedContentRatingTag;
  sourceDomain?: string;
  isStale?: boolean;
}

export interface EnhancedGoalStripEntry {
  goal: EnhancedGoalView;
  ratings?: EnhancedRuntimeRatingsResult;
  busy: 'continue' | 'cancel' | null;
  error?: EnhancedRuntimeEntryError;
  onContinue(additionalBudget?: EnhancedRuntimeBudgetUnits): Promise<void>;
  onCancel(): Promise<void>;
}

export interface EnhancedGoalStatusStripProps {
  entry: EnhancedGoalStripEntry;
  fallbackPersistedRatings?: readonly FallbackPersistedRatingItem[];
  locale?: string;
  compact?: boolean;
  className?: string;
  onOpenDetails?: () => void;
  onDismiss?: () => void;
}

/**
 * Controlled author-facing runtime card for an Enhanced Generation goal.
 * - Uses `.agent-card` and §23 feedback/badge primitives.
 * - Only expands the budget section on `budget-paused` / violation (or explicit user expand on non-failed pauses).
 * - Non-budget failures never surface budget/Token ledger details in the card body.
 */
export function EnhancedGoalStatusStrip({
  entry,
  fallbackPersistedRatings,
  locale,
  compact = false,
  className,
  onOpenDetails,
  onDismiss,
}: EnhancedGoalStatusStripProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale);
  const modelConfig = useAppStore(
    (s) => (s as { modelConfig?: ModelConfig | null }).modelConfig ?? null,
  );
  const activeLocale = locale ?? storeLocale;
  const { t } = useI18n(activeLocale);

  const { goal, ratings, busy, error } = entry;
  const refIdentity = `${goal.ref.operation.projectPath}\0${goal.ref.operation.sessionId}\0${goal.ref.operation.originalRequestId}\0${goal.ref.goalKey}`;

  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [manualBudgetExpand, setManualBudgetExpand] = useState(false);
  const [deltaInputs, setDeltaInputs] = useState<Record<string, string>>({});

  const {
    isCompleted,
    isCancelled,
    hasOriginalWorkflowPending,
    canContinueOriginalWorkflow,
    isRunning,
    isPaused,
    isTerminalFailed,
  } = deriveEnhancedGoalState(goal, busy);

  useEffect(() => {
    setConfirmingCancel(false);
    setManualBudgetExpand(false);
    setDeltaInputs({});
  }, [refIdentity]);

  useEffect(() => {
    if (isCompleted || isCancelled || isTerminalFailed) {
      setConfirmingCancel(false);
      setManualBudgetExpand(false);
    }
  }, [isCompleted, isCancelled, isTerminalFailed]);

  const familyLabel = KNOWN_ENHANCED_GOAL_FAMILIES.has(goal.family)
    ? t(`enhancedRuntime.families.${goal.family}`)
    : goal.family;

  const stageLabel = useMemo(() => {
    if (isCompleted) {
      if (hasOriginalWorkflowPending) {
        return busy === 'continue'
          ? t('enhancedRuntime.actions.continuing')
          : t('enhancedRuntime.stages.originalWorkflowPending');
      }
      return t('enhancedRuntime.stages.published');
    }
    if (isCancelled) return t('enhancedRuntime.stages.cancelled');
    if (isTerminalFailed) return t('enhancedRuntime.stages.unverified');
    if (busy === 'continue' && goal.stage === 'resource-paused')
      return t('enhancedRuntime.actions.continuing');
    if (goal.stage === 'resource-paused') return t('enhancedRuntime.stages.resource-paused');
    return t(`enhancedRuntime.stages.${goal.stage}`);
  }, [isCompleted, hasOriginalWorkflowPending, isCancelled, isTerminalFailed, busy, goal.stage, t]);

  const reasonText = useMemo(() => {
    if (!goal.reasonCode) return null;
    if (isCancelled && goal.reasonCode === 'cancelled') {
      return t('enhancedRuntime.reasonCodes.cancelled');
    }
    return KNOWN_REASON_CODES.has(goal.reasonCode)
      ? t(`enhancedRuntime.reasonCodes.${goal.reasonCode}`)
      : t('enhancedRuntime.reasonCodes.fallback');
  }, [goal.reasonCode, isCancelled, t]);

  const isBudgetPaused = isEnhancedGoalBudgetTriggered(goal);

  const singleHoldNotice = useMemo(() => {
    if (isCompleted || isCancelled || isTerminalFailed) return null;
    const hasHeld = hasAnyBudgetUnits(goal.budget?.held);
    const budgetUncertain = isBudgetPaused && (goal.budget?.hasUnknown === true || hasHeld);
    const pubUncertain = goal.publication === 'unknown';
    if (budgetUncertain && pubUncertain) return t('enhancedRuntime.notices.holdAndUnknown');
    if (budgetUncertain) return t('enhancedRuntime.notices.budgetHoldOnly');
    if (pubUncertain) return t('enhancedRuntime.notices.publicationUnknownOnly');
    return null;
  }, [
    isCompleted,
    isCancelled,
    isTerminalFailed,
    isBudgetPaused,
    goal.budget,
    goal.publication,
    t,
  ]);

  const budgetDimensions = useMemo(() => extractBudgetDimensions(goal.budget), [goal.budget]);

  const showCancelButton = !isCompleted && !isCancelled && !isTerminalFailed;
  const showContinueButton =
    !isCancelled &&
    !isTerminalFailed &&
    (isCompleted
      ? canContinueOriginalWorkflow
      : isPaused || goal.canContinue || busy === 'continue');
  const showDismissButton = onDismiss !== undefined && !isRunning;
  const hasActionControls = showContinueButton || showCancelButton || showDismissButton;
  const canExpandBudgetDelta =
    !isCompleted &&
    !isTerminalFailed &&
    showContinueButton &&
    busy !== 'continue' &&
    (isBudgetPaused || (goal.stage === 'resource-paused' && goal.reasonCode === 'yield')) &&
    (goal.budget !== undefined || isBudgetPaused);
  const showBudgetDeltaForm = canExpandBudgetDelta && (isBudgetPaused || manualBudgetExpand);

  const editableDimensions = useMemo(() => {
    if (!showBudgetDeltaForm)
      return { counts: [] as BudgetCountDimension[], currencies: [] as string[] };
    const cappedCounts = BUDGET_COUNT_DIMENSIONS.filter(
      (dim) => goal.budget?.caps[dim] !== undefined,
    );
    const cappedCurrencies = Object.keys(goal.budget?.caps.moneyMicros ?? {})
      .filter((code) => /^[A-Z]{3}$/.test(code))
      .sort();
    if (cappedCounts.length > 0 || cappedCurrencies.length > 0) {
      return { counts: cappedCounts, currencies: cappedCurrencies };
    }
    if (budgetDimensions.counts.length > 0 || budgetDimensions.currencies.length > 0) {
      return budgetDimensions;
    }
    return { counts: ['tokens'] as BudgetCountDimension[], currencies: [] as string[] };
  }, [showBudgetDeltaForm, goal.budget, budgetDimensions]);

  const parsedDelta = useMemo(
    () => parseBudgetDeltaInputs(editableDimensions, deltaInputs),
    [editableDimensions, deltaInputs],
  );
  const budgetAdditionRequired = isBudgetPaused && !isCompleted;

  const processChips = useMemo(() => {
    const meta = getEnhancedGoalProcessMeta(goal as EnhancedRuntimeGoal);
    const chips: Array<{ key: string; label: string; highlight?: boolean }> = [];
    if (meta.executionMode === 'tvd') {
      chips.push({ key: 'mode', label: t('enhancedRuntime.process.modeTvd'), highlight: true });
    } else if (meta.executionMode === 'tagged-direct') {
      chips.push({ key: 'mode', label: t('enhancedRuntime.process.modeDirect'), highlight: true });
    }
    const resolvedModel = resolveEnhancedModelDisplayName(meta.activeModelLabel, modelConfig);
    if (resolvedModel) {
      chips.push({
        key: 'model',
        label: t('enhancedRuntime.process.modelLabel', { model: resolvedModel }),
      });
    }
    if (meta.attemptOrdinal !== undefined && meta.attemptOrdinal >= 1) {
      chips.push({
        key: 'attempt',
        label: t('enhancedRuntime.process.attemptLabel', { attempt: meta.attemptOrdinal }),
      });
    }
    if (meta.triggerReason) {
      const triggerText = t(`enhancedRuntime.process.triggers.${meta.triggerReason}`);
      chips.push({
        key: 'trigger',
        label: t('enhancedRuntime.process.triggerLabel', { reason: triggerText }),
      });
    }
    if (meta.validationProgress) {
      chips.push({
        key: 'validation',
        label: t('enhancedRuntime.process.validationProgress', {
          passed: meta.validationProgress.passed,
          total: meta.validationProgress.total,
        }),
      });
    }
    return chips;
  }, [goal, modelConfig, t]);

  const candidateSummaryText = useMemo(() => {
    if (!ratings || ratings.status !== 'available' || ratings.candidateSummaries.length === 0) {
      return null;
    }
    const list = ratings.candidateSummaries;
    if (list.some((item) => item.status === 'unknown')) {
      return t('enhancedRuntime.candidates.checking');
    }
    if (list.some((item) => item.status === 'error' || item.status === 'stale')) {
      return t('enhancedRuntime.candidates.incomplete');
    }
    if (list.some((item) => !item.complete)) {
      return t('enhancedRuntime.candidates.partial', { count: list.length });
    }
    return t('enhancedRuntime.candidates.checked', { count: list.length });
  }, [ratings, t]);

  const sourceRatings = ratings?.status === 'available' ? ratings.sources : [];

  const toneModifier = isCompleted
    ? 'enhanced-goal-strip--completed'
    : isTerminalFailed
      ? 'enhanced-goal-strip--failed'
      : isRunning || busy === 'continue'
        ? 'enhanced-goal-strip--running'
        : 'enhanced-goal-strip--paused';

  const indicatorStatus = isCompleted
    ? ('success' as const)
    : isTerminalFailed
      ? ('error' as const)
      : isRunning || busy === 'continue'
        ? ('running' as const)
        : ('warning' as const);

  const handleContinueClick = async () => {
    if (
      !showContinueButton ||
      !goal.canContinue ||
      busy !== null ||
      parsedDelta.hasInvalid ||
      (budgetAdditionRequired && !parsedDelta.hasPositive)
    ) {
      return;
    }
    try {
      if (!isCompleted && parsedDelta.hasPositive) {
        await entry.onContinue(parsedDelta.units);
      } else {
        await entry.onContinue();
      }
      setDeltaInputs({});
      setManualBudgetExpand(false);
    } catch {
      // Store captures `entry.error`.
    }
  };

  const handleConfirmCancel = async () => {
    if (!showCancelButton || busy === 'cancel') return;
    try {
      await entry.onCancel();
      setConfirmingCancel(false);
    } catch {
      // Store captures `entry.error`.
    }
  };

  const rootClasses = [
    'agent-card',
    'enhanced-goal-strip',
    toneModifier,
    compact ? 'enhanced-goal-strip--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const hasBudgetMetrics =
    goal.budget !== undefined &&
    (budgetDimensions.counts.length > 0 ||
      budgetDimensions.currencies.length > 0 ||
      goal.budget.hasViolation);
  const showBudgetMetrics =
    hasBudgetMetrics &&
    (isBudgetPaused || (!isTerminalFailed && !isCancelled && !isCompleted && manualBudgetExpand));
  const showBudgetBlock = showBudgetMetrics || showBudgetDeltaForm;

  return (
    <article
      className={rootClasses}
      aria-label={t('enhancedRuntime.stripAriaLabel')}
      data-testid="enhanced-goal-status-strip"
      data-goal-family={goal.family}
      data-goal-stage={goal.stage}
      data-goal-completed={String(isCompleted)}
    >
      <div className="enhanced-goal-strip__header">
        <div className="enhanced-goal-strip__identity">
          <StatusIndicator
            status={indicatorStatus}
            static={!isRunning && busy !== 'continue'}
            className="enhanced-goal-strip__status"
          />
          <Badge
            size="small"
            shape="rounded"
            appearance="tint"
            color="subtle"
            className="enhanced-goal-strip__family"
          >
            {familyLabel}
          </Badge>
          <span className="enhanced-goal-strip__stage">{stageLabel}</span>
        </div>

        {isCompleted ? (
          <Badge
            size="small"
            shape="rounded"
            appearance="tint"
            color="success"
            icon={<FluentIcon name="check" />}
            className="enhanced-goal-strip__verdict enhanced-goal-strip__verdict--completed"
            data-testid="enhanced-goal-verdict"
          >
            {t('enhancedRuntime.verdicts.completed')}
          </Badge>
        ) : isTerminalFailed ? (
          <Badge
            size="small"
            shape="rounded"
            appearance="tint"
            color="danger"
            icon={<FluentIcon name="error" />}
            className="enhanced-goal-strip__verdict enhanced-goal-strip__verdict--failed"
            data-testid="enhanced-goal-verdict"
          >
            {t('enhancedRuntime.verdicts.failed')}
          </Badge>
        ) : null}
      </div>

      {processChips.length > 0 && (
        <div className="enhanced-goal-strip__meta-row" data-testid="enhanced-goal-process-meta">
          {processChips.map((chip) => (
            <span
              key={chip.key}
              className={
                chip.highlight
                  ? 'enhanced-goal-strip__meta-chip enhanced-goal-strip__meta-chip--mode'
                  : 'enhanced-goal-strip__meta-chip'
              }
            >
              {chip.label}
            </span>
          ))}
        </div>
      )}

      {reasonText && <p className="enhanced-goal-strip__reason">{reasonText}</p>}

      {hasOriginalWorkflowPending && (
        <InlineNotice
          intent="info"
          compact
          animated={false}
          className="enhanced-goal-strip__notice"
          data-testid="enhanced-original-workflow-notice"
        >
          {t('enhancedRuntime.notices.originalWorkflowPending')}
        </InlineNotice>
      )}

      {singleHoldNotice && (
        <InlineNotice
          intent="info"
          compact
          animated={false}
          className="enhanced-goal-strip__notice"
          data-testid="enhanced-goal-hold-notice"
        >
          {singleHoldNotice}
        </InlineNotice>
      )}

      {showBudgetBlock && (
        <EnhancedGoalBudgetSection
          goal={goal}
          refIdentity={refIdentity}
          activeLocale={activeLocale}
          compact={compact}
          busy={busy}
          isBudgetPaused={isBudgetPaused}
          showBudgetMetrics={showBudgetMetrics}
          canExpandBudgetDelta={canExpandBudgetDelta}
          manualBudgetExpand={manualBudgetExpand}
          showBudgetDeltaForm={showBudgetDeltaForm}
          budgetAdditionRequired={budgetAdditionRequired}
          budgetDimensions={budgetDimensions}
          editableDimensions={editableDimensions}
          deltaInputs={deltaInputs}
          parsedDelta={parsedDelta}
          onToggleManualExpand={() =>
            setManualBudgetExpand((prev) => {
              if (prev) setDeltaInputs({});
              return !prev;
            })
          }
          onChangeDeltaInput={(fieldKey, value) =>
            setDeltaInputs((prev) => ({ ...prev, [fieldKey]: value }))
          }
          t={t}
        />
      )}

      {(sourceRatings.length > 0 ||
        (fallbackPersistedRatings && fallbackPersistedRatings.length > 0) ||
        candidateSummaryText !== null) &&
        !compact && (
          <div className="enhanced-goal-strip__ratings-row">
            {sourceRatings.length > 0 ? (
              <>
                <span className="enhanced-goal-strip__ratings-label">
                  {t('enhancedRuntime.sourcesRowLabel')}
                </span>
                {sourceRatings.map((obs) => (
                  <ContentRatingBadge
                    key={obs.observationId}
                    rating={obs}
                    density="header"
                    locale={activeLocale}
                  />
                ))}
              </>
            ) : fallbackPersistedRatings && fallbackPersistedRatings.length > 0 ? (
              <>
                <span className="enhanced-goal-strip__ratings-label">
                  {t('enhancedRuntime.sourcesRowLabel')}
                </span>
                {fallbackPersistedRatings.map((item) => (
                  <ContentRatingBadge
                    key={item.id}
                    persistedTag={item.tag}
                    sourceDomain={item.sourceDomain}
                    isStale={item.isStale}
                    density="header"
                    locale={activeLocale}
                  />
                ))}
              </>
            ) : null}
            {candidateSummaryText !== null && (
              <Badge
                size="small"
                shape="rounded"
                appearance="outline"
                color="subtle"
                className="enhanced-goal-strip__candidate-pill"
                data-testid="enhanced-candidate-summary"
              >
                {candidateSummaryText}
              </Badge>
            )}
          </div>
        )}

      {error && (
        <FieldError className="enhanced-goal-strip__error">
          {formatEnhancedRuntimeError(error, t)}
        </FieldError>
      )}

      {(hasActionControls ||
        onOpenDetails !== undefined ||
        (canExpandBudgetDelta && !isBudgetPaused && !compact && !manualBudgetExpand)) && (
        <div className="enhanced-goal-strip__footer">
          {confirmingCancel && showCancelButton ? (
            <div
              className="enhanced-goal-strip__cancel-confirm"
              data-testid="enhanced-cancel-confirm"
            >
              <span className="enhanced-goal-strip__cancel-prompt">
                {t('enhancedRuntime.actions.cancelConfirmPrompt')}
              </span>
              <div className="enhanced-goal-strip__actions">
                <DangerButton
                  size="small"
                  disabled={busy === 'cancel'}
                  onClick={() => {
                    void handleConfirmCancel();
                  }}
                >
                  {busy === 'cancel'
                    ? t('enhancedRuntime.actions.cancelling')
                    : t('enhancedRuntime.actions.confirmCancel')}
                </DangerButton>
                <Button
                  appearance="subtle"
                  size="small"
                  disabled={busy === 'cancel'}
                  onClick={() => setConfirmingCancel(false)}
                >
                  {t('enhancedRuntime.actions.keepPaused')}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="enhanced-goal-strip__actions">
                {showContinueButton && (
                  <Button
                    appearance="primary"
                    size="small"
                    disabled={
                      !goal.canContinue ||
                      busy !== null ||
                      parsedDelta.hasInvalid ||
                      (budgetAdditionRequired && !parsedDelta.hasPositive)
                    }
                    onClick={() => {
                      void handleContinueClick();
                    }}
                  >
                    {busy === 'continue'
                      ? t('enhancedRuntime.actions.continuing')
                      : hasOriginalWorkflowPending
                        ? t('enhancedRuntime.actions.continueWorkflow')
                        : parsedDelta.hasPositive
                          ? t('enhancedRuntime.actions.addBudgetAndContinue')
                          : t('enhancedRuntime.actions.continue')}
                  </Button>
                )}
                {showCancelButton && (
                  <Button
                    appearance="subtle"
                    size="small"
                    disabled={busy === 'cancel'}
                    onClick={() => setConfirmingCancel(true)}
                  >
                    {busy === 'cancel'
                      ? t('enhancedRuntime.actions.cancelling')
                      : t('enhancedRuntime.actions.cancel')}
                  </Button>
                )}
                {canExpandBudgetDelta && !isBudgetPaused && !compact && !manualBudgetExpand && (
                  <Button
                    appearance="subtle"
                    size="small"
                    className="enhanced-goal-strip__budget-toggle"
                    aria-expanded={false}
                    onClick={() => setManualBudgetExpand(true)}
                  >
                    {t('enhancedRuntime.budget.showAddAction')}
                  </Button>
                )}
                {onOpenDetails && (
                  <Button appearance="subtle" size="small" onClick={onOpenDetails}>
                    {t('enhancedRuntime.actions.openDetails')}
                  </Button>
                )}
                {showDismissButton && (
                  <Button
                    appearance="subtle"
                    size="small"
                    data-testid="enhanced-goal-dismiss-btn"
                    onClick={onDismiss}
                  >
                    {t('agent.turnResume.dismissNotice')}
                  </Button>
                )}
              </div>
              {!isCompleted &&
                showContinueButton &&
                !goal.canContinue &&
                busy === null &&
                goal.stage === 'resource-paused' && (
                  <span className="enhanced-goal-strip__hint">
                    {t('enhancedRuntime.actions.reconcilingHint')}
                  </span>
                )}
              {budgetAdditionRequired &&
                showContinueButton &&
                goal.canContinue &&
                busy === null &&
                !parsedDelta.hasPositive &&
                !parsedDelta.hasInvalid && (
                  <span
                    className="enhanced-goal-strip__hint"
                    data-testid="enhanced-budget-addition-hint"
                  >
                    {t('enhancedRuntime.budget.additionRequiredHint')}
                  </span>
                )}
            </>
          )}
        </div>
      )}
    </article>
  );
}

export interface EnhancedGoalStripListProps {
  entries: readonly EnhancedGoalStripEntry[];
  projectPath?: string | null;
  fallbackPersistedRatings?: readonly FallbackPersistedRatingItem[];
  locale?: string;
}

export function EnhancedGoalStripList({
  entries,
  projectPath,
  fallbackPersistedRatings,
  locale,
}: EnhancedGoalStripListProps) {
  return (
    <>
      {entries.map((entry) => (
        <EnhancedGoalStatusStrip
          key={`${entry.goal.ref.operation.originalRequestId}:${entry.goal.ref.goalKey}`}
          entry={entry}
          fallbackPersistedRatings={fallbackPersistedRatings}
          locale={locale}
          onDismiss={
            !deriveEnhancedGoalState(entry.goal, entry.busy).isRunning
              ? () => dismissEnhancedGoalId(projectPath, getEnhancedGoalIdentity(entry.goal))
              : undefined
          }
        />
      ))}
    </>
  );
}
