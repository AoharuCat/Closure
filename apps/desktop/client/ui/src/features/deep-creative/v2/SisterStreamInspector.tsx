import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  InquiryConsultationView,
  InquirySisterCardView,
  InquirySteerReceiptView,
  SteerIntentKind,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import {
  sisterStreamKey,
  type DeepInquiryCardDraft,
  useDeepInquiryStore,
} from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  Composer,
  FluentIcon,
  Input,
  Select,
  Spinner,
  Tab,
  TabList,
  Tooltip,
} from '../../../shared/components/fluent';
import { FieldError, InlineNotice } from '../../../shared/components/feedback';
import { ContentTransition } from '../../../shared/components/motion';
import { renderAgentMessageMarkdown } from '../../../shared/utils/markdown';
import {
  formatModelRetryStatusMessage,
  useRetryCountdownSeconds,
} from '../../../shared/utils/modelRetryDisplay';
import {
  aggregateInquiryToolTraces,
  formatCardPersonaName,
  formatInquiryErrorDisplay,
  isTerminalCardStatus,
} from './inquiryStatusFormat';
import {
  DI_CARD_ERROR_ACTIONS_STYLE,
  DI_CARD_ERROR_BODY_STYLE,
  DI_WRAP_TEXT_STYLE,
  isRetryableErrorCard,
  receiptLabelKey,
  resolveInspectorCardSelection,
  resolveNextInspectorIds,
  resolveSisterCardBody,
  sisterTabStatusModifier,
  STEER_INTENTS,
} from './deepInquiryUiHelpers';

export interface SisterStreamInspectorProps {
  runId: string;
  cards: InquirySisterCardView[];
  consultations: InquiryConsultationView[];
  steerReceipts: InquirySteerReceiptView[];
  filterNodeId?: string | null;
  filterCardIds?: readonly string[];
  nodeFilterFallbackNotice?: boolean;
  focusedCardId?: string | null;
}

interface SingleCardPaneProps {
  runId: string;
  card: InquirySisterCardView;
  consultations: InquiryConsultationView[];
  steerReceipts: InquirySteerReceiptView[];
  onLocateInTree?: (relPath: string) => void;
}

function SingleCardPane({
  runId,
  card,
  consultations,
  steerReceipts,
  onLocateInTree,
}: SingleCardPaneProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const diStore = useDeepInquiryStore(
    useShallow((s) => ({
      liveDelta: s.diStreamingByCard[sisterStreamKey(runId, card.cardId)],
      cardDraft: s.diCardDraftByKey[sisterStreamKey(runId, card.cardId)],
      isCardRetrying: Boolean(
        s.diRetryingCardKeys[sisterStreamKey(runId, card.cardId)] ||
          s.diRetryingCardKeys[sisterStreamKey(runId, '*')],
      ),
      diControlRun: s.diControlRun,
      diSendSteer: s.diSendSteer,
      diRefreshCurrentRun: s.diRefreshCurrentRun,
      diConsultCard: s.diConsultCard,
      diPromoteConsultation: s.diPromoteConsultation,
      diPatchCardDraft: s.diPatchCardDraft,
    })),
  );
  const store = { resolvedLocale, ...diStore };
  const { t } = useI18n(store.resolvedLocale);
  const steerText = store.cardDraft?.steerText ?? '';
  const steerIntent: SteerIntentKind = store.cardDraft?.steerIntent ?? 'follow_up';
  const consultText = store.cardDraft?.consultText ?? '';
  const patchDraft = (p: Partial<DeepInquiryCardDraft>) =>
    store.diPatchCardDraft(runId, card.cardId, p);
  const [steerSubmitting, setSteerSubmitting] = useState(false);
  const [steerRejectedNotice, setSteerRejectedNotice] = useState<string | null>(null);
  const [retryCardError, setRetryCardError] = useState<string | null>(null);
  const [consultSubmitting, setConsultSubmitting] = useState(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  useEffect(() => {
    setSteerRejectedNotice(null);
    setRetryCardError(null);
  }, [runId, card.cardId]);

  const combinedBody = useMemo(
    () => resolveSisterCardBody(card, store.liveDelta),
    [card, store.liveDelta],
  );
  const bodyHtml = useMemo(
    () => (combinedBody ? renderAgentMessageMarkdown(combinedBody) : ''),
    [combinedBody],
  );
  const aggregatedToolTraces = useMemo(
    () =>
      card.toolTraceSummary?.length ? aggregateInquiryToolTraces(card.toolTraceSummary, t) : [],
    [card.toolTraceSummary, t],
  );
  const cardConsultations = useMemo(
    () => consultations.filter((c) => c.cardId === card.cardId),
    [consultations, card.cardId],
  );
  const cardReceipts = useMemo(
    () => steerReceipts.filter((r) => !r.targetCardId || r.targetCardId === card.cardId),
    [steerReceipts, card.cardId],
  );
  const steerModes = useMemo(
    () => STEER_INTENTS.map((item) => ({ value: item.value, label: t(item.labelKey) })),
    [t],
  );

  const isRetrying = card.status === 'retrying';
  const isError = card.status === 'error';
  const canRetryCard = isRetryableErrorCard(card);
  const isCompleted = card.status === 'completed';
  const isSteerable = !isTerminalCardStatus(card.status);
  const retryRemainingSeconds = useRetryCountdownSeconds(
    isRetrying ? card.retryState?.nextRetryAt : null,
  );
  const friendlyErrorText = isError ? formatInquiryErrorDisplay(card.errorReason, t) : null;
  const interruptedNoticeText =
    card.status === 'interrupted' && card.errorReason?.trim()
      ? formatInquiryErrorDisplay(card.errorReason, t)
      : null;

  const handleRetryCard = async () => {
    if (!canRetryCard || store.isCardRetrying) return;
    setRetryCardError(null);
    const res = await store.diControlRun({ runId, action: 'retry-card', cardId: card.cardId });
    if (!res?.ok && useDeepInquiryStore.getState().diCurrentRunId === runId) {
      setRetryCardError(
        t('deepCreative.v2.sisters.retryCardFailed', {
          reason: formatInquiryErrorDisplay(res?.error, t),
        }),
      );
    }
  };

  const handleSteerSubmit = async (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed || steerSubmitting || !isSteerable) return;
    setSteerSubmitting(true);
    setSteerRejectedNotice(null);
    try {
      const res = await store.diSendSteer({
        runId,
        targetCardId: card.cardId,
        targetNodeId: card.nodeId,
        intent: steerIntent,
        message: trimmed,
      });
      if (res?.ok) patchDraft({ steerText: '' });
      else if (res?.errorCode === 'card-already-terminated') {
        setSteerRejectedNotice(t('deepCreative.v2.sisters.steerDisabledStopped'));
        void store.diRefreshCurrentRun();
      } else if (res?.error) setSteerRejectedNotice(formatInquiryErrorDisplay(res.error, t));
    } finally {
      setSteerSubmitting(false);
    }
  };

  const handleConsultSubmit = async () => {
    const trimmed = consultText.trim();
    if (!trimmed || consultSubmitting) return;
    setConsultSubmitting(true);
    try {
      const res = await store.diConsultCard({ runId, cardId: card.cardId, question: trimmed });
      if (res?.ok) patchDraft({ consultText: '' });
    } finally {
      setConsultSubmitting(false);
    }
  };

  const handlePromote = async (consultationId: string) => {
    if (promotingId) return;
    setPromotingId(consultationId);
    try {
      await store.diPromoteConsultation({ runId, consultationId });
    } finally {
      setPromotingId(null);
    }
  };

  const shortSha = card.deliverySha256 ? card.deliverySha256.slice(0, 8) : null;

  return (
    <article
      className={`di-sister-pane${isError ? ' di-sister-pane--error' : isRetrying ? ' di-sister-pane--retrying' : ''}`}
      data-sister-card-id={card.cardId}
      data-card-status={card.status}
    >
      <header className="di-sister-pane__head">
        <div className="di-sister-pane__identity">
          <strong className="di-sister-pane__persona">
            {formatCardPersonaName(card.sisterPersona)}
          </strong>
          {isRetrying && (
            <Badge appearance="tint" color="warning" size="small" shape="rounded">
              {t('deepCreative.cardStatus.retrying')}
            </Badge>
          )}
          {isError && (
            <Badge appearance="tint" color="danger" size="small" shape="rounded">
              {t('deepCreative.cardStatus.error')}
            </Badge>
          )}
          {card.allyProvider && (
            <Badge appearance="tint" size="small">
              {card.allyProvider}
            </Badge>
          )}
        </div>
        <div className="di-sister-pane__badges">
          {shortSha && (
            <Tooltip
              label={t('deepCreative.v2.sisters.sealTooltip', {
                sha: card.deliverySha256 ?? shortSha,
                path: card.deliveryRelPath ?? '-',
              })}
            >
              <span className="di-seal-badge" data-testid="di-r52-seal">
                {t('deepCreative.v2.sisters.sealBadge', { sha: shortSha })}
              </span>
            </Tooltip>
          )}
          {card.deliveryRelPath && onLocateInTree && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="openFolder" />}
              onClick={() => onLocateInTree(card.deliveryRelPath!)}
            >
              {t('deepCreative.v2.sisters.locateInTree')}
            </Button>
          )}
        </div>
      </header>

      <div className="di-sister-pane__question">{card.question}</div>

      {aggregatedToolTraces.length > 0 && (
        <div className="di-tool-traces" aria-label={t('deepCreative.v2.sisters.toolTraceTitle')}>
          {aggregatedToolTraces.map((trace) => {
            if (!trace.label) return null;
            const chip = (
              <span
                key={trace.key}
                className="di-tool-trace-chip"
                data-tool-trace-group={trace.key}
                tabIndex={trace.hasDetailTooltip ? 0 : undefined}
              >
                {trace.label}
              </span>
            );
            return trace.hasDetailTooltip ? (
              <Tooltip key={trace.key} label={trace.details.join('\n')} multiline>
                {chip}
              </Tooltip>
            ) : (
              chip
            );
          })}
        </div>
      )}

      {isRetrying && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="di-card-retry-banner"
          role="status"
          aria-live="polite"
          data-testid="di-card-retry-banner"
        >
          <FluentIcon name="refresh" />
          <span>
            {card.retryState
              ? formatModelRetryStatusMessage(card.retryState, retryRemainingSeconds, t)
              : t('agent.modelRetry.retryingGeneric')}
          </span>
        </InlineNotice>
      )}

      {isError && friendlyErrorText && (
        <FieldError className="di-card-error-box" role="alert" data-testid="di-card-error-box">
          <FluentIcon name="warning" />
          <div style={DI_CARD_ERROR_BODY_STYLE}>
            <span style={DI_WRAP_TEXT_STYLE}>{friendlyErrorText}</span>
            {canRetryCard && (
              <div style={DI_CARD_ERROR_ACTIONS_STYLE}>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={
                    store.isCardRetrying ? (
                      <Spinner size="extra-tiny" />
                    ) : (
                      <FluentIcon name="refresh" />
                    )
                  }
                  disabled={store.isCardRetrying}
                  data-testid="di-retry-card-btn"
                  onClick={() => void handleRetryCard()}
                >
                  {store.isCardRetrying
                    ? t('deepCreative.v2.sisters.retryingCardBtn')
                    : t('deepCreative.v2.sisters.retryCardBtn')}
                </Button>
              </div>
            )}
          </div>
        </FieldError>
      )}
      {retryCardError && (
        <FieldError data-testid="di-retry-card-error">{retryCardError}</FieldError>
      )}
      {interruptedNoticeText && (
        <InlineNotice intent="info" animated={false} data-testid="di-card-interrupted-notice">
          {interruptedNoticeText}
        </InlineNotice>
      )}

      {bodyHtml ? (
        <div
          className="di-sister-pane__stream agent-msg-md"
          dangerouslySetInnerHTML={{ __html: bodyHtml }}
        />
      ) : !isError && !interruptedNoticeText ? (
        <p className="di-empty-hint">{t('deepCreative.cardStatus.' + card.status)}</p>
      ) : null}

      {cardReceipts.length > 0 && (
        <div className="di-steer-receipts" data-testid="di-steer-receipts">
          {cardReceipts.map((rcpt) => {
            const labelMeta = receiptLabelKey(rcpt.status, card.status);
            return (
              <div
                key={rcpt.steerId}
                className={`di-steer-receipt di-steer-receipt--${labelMeta.undelivered ? 'undelivered' : rcpt.status}`}
              >
                <span className="di-steer-receipt__msg">{rcpt.message}</span>
                <Badge
                  appearance="tint"
                  color={labelMeta.undelivered ? 'danger' : undefined}
                  size="small"
                  shape="rounded"
                >
                  {t(labelMeta.key)}
                </Badge>
              </div>
            );
          })}
        </div>
      )}

      {isSteerable ? (
        <div className="di-sister-pane__steer" data-testid="di-sister-steer-box">
          {steerRejectedNotice && (
            <FieldError
              className="di-steer-disabled-notice"
              role="alert"
              data-testid="di-sister-steer-rejected"
            >
              {steerRejectedNotice}
            </FieldError>
          )}
          <Composer
            value={steerText}
            onChange={(v) => patchDraft({ steerText: v })}
            onSubmit={(val) => void handleSteerSubmit(val)}
            label={t('deepCreative.v2.sisters.steerLabel')}
            placeholder={t('deepCreative.v2.sisters.steerPlaceholder')}
            submitLabel={t('deepCreative.v2.sisters.steerSend')}
            modeLabel={t('deepCreative.v2.sisters.steerLabel')}
            mode={steerIntent}
            modes={steerModes}
            onModeChange={(val) => patchDraft({ steerIntent: val as SteerIntentKind })}
            submitting={steerSubmitting}
            context={
              <div className="di-pill-row">
                {STEER_INTENTS.map((intent) => (
                  <button
                    key={intent.value}
                    type="button"
                    className={`di-pill-btn${steerIntent === intent.value ? ' is-active' : ''}`}
                    aria-pressed={steerIntent === intent.value}
                    data-steer-intent={intent.value}
                    onClick={() => patchDraft({ steerIntent: intent.value })}
                  >
                    {t(intent.labelKey)}
                  </button>
                ))}
              </div>
            }
          />
        </div>
      ) : !isCompleted ? (
        <div className="di-steer-disabled-notice" data-testid="di-sister-steer-disabled">
          {t('deepCreative.v2.sisters.steerDisabledStopped')}
        </div>
      ) : null}

      {isCompleted && (
        <div className="di-sister-pane__consult" data-testid="di-sister-consult-box">
          <div className="di-readonly-banner">{t('deepCreative.v2.sisters.readonlyBanner')}</div>
          <div className="di-consult-title">{t('deepCreative.v2.consultTitle')}</div>

          {cardConsultations.length > 0 && (
            <div className="di-consult-list">
              {cardConsultations.map((c) => (
                <div key={c.consultationId} className="di-consult-item">
                  <div className="di-consult-item__q">Q: {c.question}</div>
                  <div
                    className="di-consult-item__a agent-msg-md"
                    dangerouslySetInnerHTML={{
                      __html: renderAgentMessageMarkdown(c.answerMarkdown),
                    }}
                  />
                  <div className="di-consult-item__foot">
                    {c.promotedNodeId ? (
                      <Badge appearance="tint" color="success" shape="rounded">
                        {t('deepCreative.v2.sisters.consultPromotedBadge', {
                          nodeId: c.promotedNodeId,
                        })}
                      </Badge>
                    ) : (
                      <Button
                        size="small"
                        appearance="secondary"
                        disabled={promotingId === c.consultationId}
                        data-testid="di-promote-consultation-btn"
                        onClick={() => void handlePromote(c.consultationId)}
                      >
                        {t('deepCreative.v2.consultPromoteFork')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="di-consult-input-row">
            <Input
              value={consultText}
              onChange={(_, d) => patchDraft({ consultText: d.value })}
              placeholder={t('deepCreative.v2.sisters.consultPlaceholder')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleConsultSubmit();
                }
              }}
            />
            <Button
              appearance="primary"
              size="small"
              icon={<FluentIcon name="send" />}
              disabled={consultSubmitting || !consultText.trim()}
              data-testid="di-consult-send-btn"
              onClick={() => void handleConsultSubmit()}
            >
              {consultSubmitting
                ? t('deepCreative.v2.sisters.consultSending')
                : t('deepCreative.v2.sisters.consultSend')}
            </Button>
          </div>
        </div>
      )}
    </article>
  );
}

export function SisterStreamInspector(props: SisterStreamInspectorProps) {
  const { runId, cards, consultations, steerReceipts, focusedCardId } = props;
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const { t } = useI18n(resolvedLocale);
  const [splitMode, setSplitMode] = useState<'single' | 'two-up'>('single');
  const [primaryId, setPrimaryId] = useState<string | null>(
    focusedCardId ?? cards[0]?.cardId ?? null,
  );
  const [secondaryId, setSecondaryId] = useState<string | null>(cards[1]?.cardId ?? null);
  const [appliedFocusId, setAppliedFocusId] = useState<string | null>(focusedCardId ?? null);
  const tabToolbarRef = useRef<HTMLDivElement | null>(null);
  const { displayCards, isNodeFallback, primaryCard, secondaryCard } = useMemo(
    () => resolveInspectorCardSelection(props, primaryId, secondaryId),
    [props, primaryId, secondaryId],
  );

  useEffect(() => {
    if (!focusedCardId) {
      if (appliedFocusId !== null) setAppliedFocusId(null);
    } else if (
      focusedCardId !== appliedFocusId &&
      displayCards.some((c) => c.cardId === focusedCardId)
    ) {
      setAppliedFocusId(focusedCardId);
      setPrimaryId(focusedCardId);
    }
  }, [focusedCardId, appliedFocusId, displayCards]);

  useEffect(() => {
    const next = resolveNextInspectorIds(displayCards, primaryId, secondaryId);
    if (next.primaryId !== primaryId) setPrimaryId(next.primaryId);
    if (next.secondaryId !== secondaryId) setSecondaryId(next.secondaryId);
  }, [displayCards, primaryId, secondaryId]);

  useEffect(() => {
    tabToolbarRef.current
      ?.querySelector<HTMLElement>('.di-sister-tab.is-active')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [primaryCard?.cardId]);

  if (!primaryCard) {
    return <p className="di-empty-hint">{t('deepCreative.v2.sisters.emptyCards')}</p>;
  }

  const paneProps = {
    runId,
    consultations,
    steerReceipts,
    onLocateInTree: () => setActivePage('writing'),
  };

  return (
    <section className="di-sisters-section" data-testid="di-sister-inspector">
      {isNodeFallback && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="di-sisters-fallback-notice"
          role="status"
          data-testid="di-sisters-fallback-notice"
        >
          <FluentIcon name="info" />
          <span>{t('deepCreative.v2.sisters.nodeNoCardsFallback')}</span>
        </InlineNotice>
      )}
      <div className="di-sisters-toolbar" ref={tabToolbarRef}>
        <TabList
          size="small"
          appearance="subtle"
          className="di-pill-row di-sister-tablist"
          aria-label={t('deepCreative.v2.tabs.sisters')}
          selectedValue={primaryCard.cardId}
          onTabSelect={(_, data) => setPrimaryId(String(data.value))}
        >
          {displayCards.map((card) => (
            <Tab
              key={card.cardId}
              value={card.cardId}
              className={`di-sister-tab${card.cardId === primaryCard.cardId ? ' is-active' : ''}${sisterTabStatusModifier(card.status)}`}
            >
              {formatCardPersonaName(card.sisterPersona)}
            </Tab>
          ))}
        </TabList>

        {displayCards.length > 1 && (
          <div className="di-sisters-toolbar__right">
            <button
              type="button"
              className={`di-pill-btn${splitMode === 'single' ? ' is-active' : ''}`}
              aria-pressed={splitMode === 'single'}
              onClick={() => setSplitMode('single')}
            >
              {t('deepCreative.v2.splitSingle')}
            </button>
            <button
              type="button"
              className={`di-pill-btn${splitMode === 'two-up' ? ' is-active' : ''}`}
              aria-pressed={splitMode === 'two-up'}
              data-testid="di-split-two-up-btn"
              onClick={() => setSplitMode('two-up')}
            >
              {t('deepCreative.v2.splitTwoUp')}
            </button>
            {splitMode === 'two-up' && (
              <Select
                aria-label={t('deepCreative.v2.sisters.selectSecondCard')}
                value={secondaryCard?.cardId ?? ''}
                onChange={(_, d) => setSecondaryId(d.value)}
              >
                {displayCards
                  .filter((c) => c.cardId !== primaryCard.cardId)
                  .map((c) => (
                    <option key={c.cardId} value={c.cardId}>
                      {formatCardPersonaName(c.sisterPersona)}
                    </option>
                  ))}
              </Select>
            )}
          </div>
        )}
      </div>

      <ContentTransition
        transitionKey={`${primaryCard.cardId}:${splitMode}:${secondaryCard?.cardId ?? ''}`}
        distance={0}
        className={`di-sister-split${splitMode === 'two-up' && secondaryCard ? ' di-sister-split--two-up' : ''}`}
      >
        <SingleCardPane key={`${runId}:${primaryCard.cardId}`} card={primaryCard} {...paneProps} />
        {splitMode === 'two-up' && secondaryCard && (
          <SingleCardPane
            key={`${runId}:${secondaryCard.cardId}`}
            card={secondaryCard}
            {...paneProps}
          />
        )}
      </ContentTransition>
    </section>
  );
}
