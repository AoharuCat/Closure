import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  InquiryConsultationView,
  InquirySisterCardView,
  InquirySteerReceiptView,
  SteerIntentKind,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { sisterStreamKey } from '../../../shared/store/deepInquirySlice';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  Composer,
  FluentIcon,
  Input,
  Select,
  Tab,
  TabList,
  Tooltip,
} from '../../../shared/components/fluent';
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
  stripInquiryCardTrailingJson,
  stripSisterToolCallTags,
} from './inquiryStatusFormat';
import { receiptLabelKey, STEER_INTENTS } from './deepInquiryUiHelpers';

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
  const {
    resolvedLocale,
    liveDelta,
    cardDraft,
    diSendSteer,
    diRefreshCurrentRun,
    diConsultCard,
    diPromoteConsultation,
    diPatchCardDraft,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      liveDelta: s.diStreamingByCard[sisterStreamKey(runId, card.cardId)],
      cardDraft: s.diCardDraftByKey[sisterStreamKey(runId, card.cardId)],
      diSendSteer: s.diSendSteer,
      diRefreshCurrentRun: s.diRefreshCurrentRun,
      diConsultCard: s.diConsultCard,
      diPromoteConsultation: s.diPromoteConsultation,
      diPatchCardDraft: s.diPatchCardDraft,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const steerText = cardDraft?.steerText ?? '';
  const steerIntent: SteerIntentKind = cardDraft?.steerIntent ?? 'follow_up';
  const consultText = cardDraft?.consultText ?? '';
  const setSteerText = (v: string) => diPatchCardDraft(runId, card.cardId, { steerText: v });
  const setSteerIntent = (v: SteerIntentKind) =>
    diPatchCardDraft(runId, card.cardId, { steerIntent: v });
  const setConsultText = (v: string) => diPatchCardDraft(runId, card.cardId, { consultText: v });
  const [steerSubmitting, setSteerSubmitting] = useState(false);
  const [steerRejectedNotice, setSteerRejectedNotice] = useState<string | null>(null);
  useEffect(() => {
    setSteerRejectedNotice(null);
  }, [runId, card.cardId]);

  const [consultSubmitting, setConsultSubmitting] = useState(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);

  const fallbackBody = card.sealedBodyMarkdown || card.streamingText || card.summaryExcerpt || '';
  const rawBody = card.status !== 'completed' && liveDelta !== undefined ? liveDelta : fallbackBody;
  const combinedBody = useMemo(() => {
    const cleaned = stripInquiryCardTrailingJson(stripSisterToolCallTags(rawBody));
    return cleaned || (card.summaryExcerpt ? stripSisterToolCallTags(card.summaryExcerpt) : '');
  }, [rawBody, card.summaryExcerpt]);
  const bodyHtml = useMemo(
    () => (combinedBody ? renderAgentMessageMarkdown(combinedBody) : ''),
    [combinedBody],
  );
  const aggregatedToolTraces = useMemo(
    () =>
      card.toolTraceSummary && card.toolTraceSummary.length > 0
        ? aggregateInquiryToolTraces(card.toolTraceSummary, t)
        : [],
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

  const isTerminal = isTerminalCardStatus(card.status);
  const isRetrying = card.status === 'retrying';
  const isError = card.status === 'error';
  const isCompleted = card.status === 'completed';
  const isSteerable = !isTerminal;
  const retryRemainingSeconds = useRetryCountdownSeconds(
    isRetrying ? card.retryState?.nextRetryAt : null,
  );
  const personaDisplayName = formatCardPersonaName(card.sisterPersona);
  const friendlyErrorText = isError ? formatInquiryErrorDisplay(card.errorReason, t) : null;

  const handleSteerSubmit = async (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed || steerSubmitting || !isSteerable) return;
    setSteerSubmitting(true);
    setSteerRejectedNotice(null);
    try {
      const res = await diSendSteer({
        runId,
        targetCardId: card.cardId,
        targetNodeId: card.nodeId,
        intent: steerIntent,
        message: trimmed,
      });
      if (res?.ok) {
        setSteerText('');
      } else if (res?.errorCode === 'card-already-terminated') {
        setSteerRejectedNotice(t('deepCreative.v2.sisters.steerDisabledStopped'));
        void diRefreshCurrentRun();
      } else if (res?.error) {
        setSteerRejectedNotice(formatInquiryErrorDisplay(res.error, t));
      }
    } finally {
      setSteerSubmitting(false);
    }
  };

  const handleConsultSubmit = async () => {
    const trimmed = consultText.trim();
    if (!trimmed || consultSubmitting) return;
    setConsultSubmitting(true);
    try {
      const res = await diConsultCard({
        runId,
        cardId: card.cardId,
        question: trimmed,
      });
      if (res?.ok) setConsultText('');
    } finally {
      setConsultSubmitting(false);
    }
  };

  const handlePromote = async (consultationId: string) => {
    if (promotingId) return;
    setPromotingId(consultationId);
    try {
      await diPromoteConsultation({ runId, consultationId });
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
          <strong className="di-sister-pane__persona">{personaDisplayName}</strong>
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
        <div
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
        </div>
      )}

      {isError && friendlyErrorText && (
        <div className="di-card-error-box" role="alert" data-testid="di-card-error-box">
          <FluentIcon name="warning" />
          <span>{friendlyErrorText}</span>
        </div>
      )}

      {bodyHtml ? (
        <div
          className="di-sister-pane__stream agent-msg-md"
          dangerouslySetInnerHTML={{ __html: bodyHtml }}
        />
      ) : !isError ? (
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
            <div
              className="di-steer-disabled-notice"
              role="alert"
              data-testid="di-sister-steer-rejected"
            >
              {steerRejectedNotice}
            </div>
          )}
          <Composer
            value={steerText}
            onChange={setSteerText}
            onSubmit={(val) => void handleSteerSubmit(val)}
            label={t('deepCreative.v2.sisters.steerLabel')}
            placeholder={t('deepCreative.v2.sisters.steerPlaceholder')}
            submitLabel={t('deepCreative.v2.sisters.steerSend')}
            modeLabel={t('deepCreative.v2.sisters.steerLabel')}
            mode={steerIntent}
            modes={steerModes}
            onModeChange={(val) => setSteerIntent(val as SteerIntentKind)}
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
                    onClick={() => setSteerIntent(intent.value)}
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
              onChange={(_, d) => setConsultText(d.value)}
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

export function SisterStreamInspector({
  runId,
  cards,
  consultations,
  steerReceipts,
  filterNodeId,
  filterCardIds,
  nodeFilterFallbackNotice,
  focusedCardId,
}: SisterStreamInspectorProps) {
  const { resolvedLocale, setActivePage } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      setActivePage: s.setActivePage,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const filteredCards = useMemo(() => {
    if (!filterNodeId) return cards;
    const idSet = filterCardIds && filterCardIds.length > 0 ? new Set(filterCardIds) : null;
    return cards.filter((c) => c.nodeId === filterNodeId || (idSet ? idSet.has(c.cardId) : false));
  }, [cards, filterNodeId, filterCardIds]);
  const isNodeFallback = Boolean(
    cards.length > 0 && (nodeFilterFallbackNotice || (filterNodeId && filteredCards.length === 0)),
  );
  const displayCards = filteredCards.length > 0 ? filteredCards : cards;

  const [splitMode, setSplitMode] = useState<'single' | 'two-up'>('single');
  const [primaryId, setPrimaryId] = useState<string | null>(
    focusedCardId ?? displayCards[0]?.cardId ?? null,
  );
  const [secondaryId, setSecondaryId] = useState<string | null>(displayCards[1]?.cardId ?? null);
  const [appliedFocusId, setAppliedFocusId] = useState<string | null>(focusedCardId ?? null);

  useEffect(() => {
    if (!focusedCardId) {
      if (appliedFocusId !== null) setAppliedFocusId(null);
      return;
    }
    if (focusedCardId !== appliedFocusId && displayCards.some((c) => c.cardId === focusedCardId)) {
      setAppliedFocusId(focusedCardId);
      setPrimaryId(focusedCardId);
    }
  }, [focusedCardId, appliedFocusId, displayCards]);

  useEffect(() => {
    if (displayCards.length === 0) {
      setPrimaryId(null);
      setSecondaryId(null);
      return;
    }
    if (!primaryId || !displayCards.some((c) => c.cardId === primaryId)) {
      setPrimaryId(displayCards[0].cardId);
    }
    if (!secondaryId || !displayCards.some((c) => c.cardId === secondaryId)) {
      const alt = displayCards.find((c) => c.cardId !== (primaryId ?? displayCards[0].cardId));
      setSecondaryId(alt?.cardId ?? displayCards[0].cardId);
    }
  }, [displayCards, primaryId, secondaryId]);

  if (displayCards.length === 0) {
    return <p className="di-empty-hint">{t('deepCreative.v2.sisters.emptyCards')}</p>;
  }

  const primaryCard = displayCards.find((c) => c.cardId === primaryId) ?? displayCards[0];
  const secondaryCard =
    displayCards.find((c) => c.cardId === secondaryId && c.cardId !== primaryCard.cardId) ??
    displayCards.find((c) => c.cardId !== primaryCard.cardId) ??
    null;

  const handleLocateInTree = () => {
    setActivePage('writing');
  };

  return (
    <section className="di-sisters-section" data-testid="di-sister-inspector">
      {isNodeFallback && (
        <div
          className="di-sisters-fallback-notice"
          role="status"
          data-testid="di-sisters-fallback-notice"
        >
          <FluentIcon name="info" />
          <span>{t('deepCreative.v2.sisters.nodeNoCardsFallback')}</span>
        </div>
      )}
      <div className="di-sisters-toolbar">
        <TabList
          size="small"
          appearance="subtle"
          className="di-pill-row di-sister-tablist"
          aria-label={t('deepCreative.v2.tabs.sisters')}
          selectedValue={primaryCard.cardId}
          onTabSelect={(_, data) => setPrimaryId(String(data.value))}
        >
          {displayCards.map((card) => {
            const active = card.cardId === primaryCard.cardId;
            const statusMod =
              card.status === 'error'
                ? ' di-sister-tab--error'
                : card.status === 'retrying'
                  ? ' di-sister-tab--retrying'
                  : '';
            return (
              <Tab
                key={card.cardId}
                value={card.cardId}
                className={`di-sister-tab${active ? ' is-active' : ''}${statusMod}`}
              >
                {formatCardPersonaName(card.sisterPersona)}
              </Tab>
            );
          })}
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
        <SingleCardPane
          key={`${runId}:${primaryCard.cardId}`}
          runId={runId}
          card={primaryCard}
          consultations={consultations}
          steerReceipts={steerReceipts}
          onLocateInTree={handleLocateInTree}
        />
        {splitMode === 'two-up' && secondaryCard && (
          <SingleCardPane
            key={`${runId}:${secondaryCard.cardId}`}
            runId={runId}
            card={secondaryCard}
            consultations={consultations}
            steerReceipts={steerReceipts}
            onLocateInTree={handleLocateInTree}
          />
        )}
      </ContentTransition>
    </section>
  );
}
