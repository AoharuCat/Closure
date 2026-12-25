import './agent-chain-review.css';
import { useId, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  cardBoardRunViewSchema,
  type CardBoardRunView,
  type InquiryConsultationView,
  type InquirySisterCardView,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { sisterStreamKey, useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Badge, Button, FluentIcon, Input } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { renderAgentMessageMarkdown } from '../../shared/utils/markdown';

type ToolResultLike = {
  toolName?: string;
  toolId?: string;
  output?: string;
  content?: string;
  metadata?: unknown;
};

export function isCardBoardToolResult(result: ToolResultLike): boolean {
  const name = result.toolName ?? result.toolId ?? '';
  return name === 'card_board_dispatch';
}

export function extractCardBoardView(result: ToolResultLike): CardBoardRunView | null {
  if (!isCardBoardToolResult(result)) return null;

  const candidates: unknown[] = [];
  if (result.metadata && typeof result.metadata === 'object') {
    candidates.push(result.metadata);
    const nested =
      (result.metadata as { board?: unknown; result?: unknown }).board ??
      (result.metadata as { result?: unknown }).result;
    if (nested) candidates.push(nested);
  }
  const rawStr = result.output ?? result.content;
  if (typeof rawStr === 'string' && rawStr.trim().startsWith('{')) {
    try {
      candidates.push(JSON.parse(rawStr));
    } catch {
      // Ignore non-JSON tool output strings
    }
  }

  for (const cand of candidates) {
    const parsed = cardBoardRunViewSchema.safeParse(cand);
    if (parsed.success) return parsed.data;
  }
  return null;
}

export interface InlineCardOwnerBoardProps {
  board: CardBoardRunView;
}

export function InlineCardOwnerBoard({ board }: InlineCardOwnerBoardProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { liveBoard, streamingByCard, diConsultCard, diRequestOpenWorkbench } = useDeepInquiryStore(
    useShallow((s) => ({
      liveBoard: s.diCardBoardsByRunId[board.runId],
      streamingByCard: s.diStreamingByCard,
      diConsultCard: s.diConsultCard,
      diRequestOpenWorkbench: s.diRequestOpenWorkbench,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const effectiveBoard = liveBoard ?? board;
  const [expanded, setExpanded] = useState(true);
  const boardBodyId = useId();
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [consultInput, setConsultInput] = useState('');
  const [consultBusy, setConsultBusy] = useState(false);
  const [localConsultations, setLocalConsultations] = useState<
    Record<string, InquiryConsultationView[]>
  >({});

  const lanes = useMemo(() => {
    const pending: InquirySisterCardView[] = [];
    const running: InquirySisterCardView[] = [];
    const done: InquirySisterCardView[] = [];
    for (const card of effectiveBoard.cards) {
      if (card.status === 'pending') pending.push(card);
      else if (card.status === 'running') running.push(card);
      else done.push(card);
    }
    return { pending, running, done };
  }, [effectiveBoard.cards]);

  const completedCount = useMemo(
    () => effectiveBoard.cards.filter((c) => c.status === 'completed').length,
    [effectiveBoard.cards],
  );

  const selectedCard = effectiveBoard.cards.find((c) => c.cardId === selectedCardId) ?? null;

  const handleConsult = async () => {
    const q = consultInput.trim();
    if (!selectedCard || !q || consultBusy) return;
    setConsultBusy(true);
    try {
      const res = await diConsultCard({
        runId: effectiveBoard.runId,
        cardId: selectedCard.cardId,
        question: q,
      });
      if (res?.ok && res.consultation) {
        setLocalConsultations((prev) => ({
          ...prev,
          [selectedCard.cardId]: [...(prev[selectedCard.cardId] ?? []), res.consultation!],
        }));
        setConsultInput('');
      }
    } finally {
      setConsultBusy(false);
    }
  };

  const renderCardTile = (card: InquirySisterCardView) => {
    const isDone = card.status === 'completed';
    const isSelected = selectedCardId === card.cardId;
    const streamDelta = streamingByCard[sisterStreamKey(effectiveBoard.runId, card.cardId)];
    const preview = streamDelta || card.summaryExcerpt || card.streamingText || card.question;

    return (
      <Button
        appearance="transparent"
        size="small"
        key={card.cardId}
        type="button"
        className={`di-kanban-tile di-kanban-tile--${card.status}${isSelected ? ' is-selected' : ''}`}
        data-kanban-card-id={card.cardId}
        onClick={() => setSelectedCardId((prev) => (prev === card.cardId ? null : card.cardId))}
      >
        <div className="di-kanban-tile__head">
          <strong className="di-kanban-tile__persona">{card.sisterPersona}</strong>
          {isDone && card.deliverySha256 && (
            <span className="di-kanban-tile__seal">{card.deliverySha256.slice(0, 6)}</span>
          )}
        </div>
        <div className="di-kanban-tile__preview">{preview}</div>
      </Button>
    );
  };

  return (
    <section
      className="di-inline-kanban"
      data-testid="di-inline-card-board"
      data-board-run-id={effectiveBoard.runId}
    >
      <header className="di-inline-kanban__head">
        <div className="di-inline-kanban__title-wrap">
          <span className="di-inline-kanban__kicker">
            {t('agent.inlineKanbanTitle', {
              done: completedCount,
              total: effectiveBoard.cards.length,
            })}
          </span>
          <strong className="di-inline-kanban__title">{effectiveBoard.boardTitle}</strong>
          <Badge appearance="tint" size="small" shape="rounded">
            {effectiveBoard.cards.length}
          </Badge>
        </div>

        <div className="di-inline-kanban__actions">
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="openInNew" />}
            data-testid="di-kanban-open-workbench"
            onClick={() => diRequestOpenWorkbench({ mode: 'inquiry', runId: effectiveBoard.runId })}
          >
            {t('agent.inlineKanbanOpenWorkbench')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            aria-expanded={expanded}
            aria-controls={expanded ? boardBodyId : undefined}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? t('agent.inlineKanbanCollapse') : t('agent.inlineKanbanExpand')}
          </Button>
        </div>
      </header>

      <CollapseMotion visible={expanded}>
        <div id={boardBodyId} className="agent-collapse-host">
          <div className="di-inline-kanban__body">
            <div className="di-inline-kanban__lanes">
              <div className="di-kanban-lane" data-lane="pending">
                <div className="di-kanban-lane__head">
                  <span>{t('agent.inlineKanbanLanePending')}</span>
                  <span>{lanes.pending.length}</span>
                </div>
                {lanes.pending.length === 0 ? (
                  <div className="di-kanban-lane__empty">{t('agent.inlineKanbanEmptyLane')}</div>
                ) : (
                  lanes.pending.map(renderCardTile)
                )}
              </div>

              <div className="di-kanban-lane" data-lane="running">
                <div className="di-kanban-lane__head">
                  <span>{t('agent.inlineKanbanLaneRunning')}</span>
                  <span>{lanes.running.length}</span>
                </div>
                {lanes.running.length === 0 ? (
                  <div className="di-kanban-lane__empty">{t('agent.inlineKanbanEmptyLane')}</div>
                ) : (
                  lanes.running.map(renderCardTile)
                )}
              </div>

              <div className="di-kanban-lane" data-lane="done">
                <div className="di-kanban-lane__head">
                  <span>{t('agent.inlineKanbanLaneDone')}</span>
                  <span>{lanes.done.length}</span>
                </div>
                {lanes.done.length === 0 ? (
                  <div className="di-kanban-lane__empty">{t('agent.inlineKanbanEmptyLane')}</div>
                ) : (
                  lanes.done.map(renderCardTile)
                )}
              </div>
            </div>

            {selectedCard && (
              <div className="di-kanban-drawer" data-testid="di-kanban-card-drawer">
                <div className="di-kanban-drawer__head">
                  <strong>{selectedCard.sisterPersona}</strong>
                  <span className="di-kanban-drawer__q">{selectedCard.question}</span>
                </div>
                <div
                  className="di-kanban-drawer__body agent-msg-md"
                  dangerouslySetInnerHTML={{
                    __html: renderAgentMessageMarkdown(
                      selectedCard.summaryExcerpt ||
                        selectedCard.streamingText ||
                        t('agent.inlineKanbanSummaryFallback'),
                    ),
                  }}
                />

                {(localConsultations[selectedCard.cardId]?.length ?? 0) > 0 && (
                  <div className="di-kanban-drawer__consults">
                    {localConsultations[selectedCard.cardId].map((c) => (
                      <div key={c.consultationId} className="di-kanban-consult-reply">
                        <div className="di-kanban-consult-reply__q">Q: {c.question}</div>
                        <div
                          className="agent-msg-md"
                          dangerouslySetInnerHTML={{
                            __html: renderAgentMessageMarkdown(c.answerMarkdown),
                          }}
                        />
                      </div>
                    ))}
                  </div>
                )}

                {selectedCard.status === 'completed' && (
                  <div className="di-kanban-drawer__consult-row">
                    <Input
                      size="small"
                      value={consultInput}
                      onChange={(_, d) => setConsultInput(d.value)}
                      placeholder={t('agent.inlineKanbanConsultPlaceholder')}
                      data-testid="di-kanban-consult-input"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleConsult();
                        }
                      }}
                    />
                    <Button
                      size="small"
                      appearance="primary"
                      icon={<FluentIcon name="send" />}
                      disabled={consultBusy || !consultInput.trim()}
                      data-testid="di-kanban-consult-send"
                      onClick={() => void handleConsult()}
                    >
                      {consultBusy
                        ? t('agent.inlineKanbanConsultSending')
                        : t('agent.inlineKanbanConsultSend')}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </CollapseMotion>
    </section>
  );
}
