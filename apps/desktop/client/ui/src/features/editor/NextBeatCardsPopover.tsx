import type { NextBeatCardDto } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import type { SelectionInfo } from '../../shared/types/editorSelection';

export interface NextBeatCardsState {
  status: 'loading' | 'ready' | 'error';
  cards: readonly NextBeatCardDto[];
  errorMessage?: string;
  baselineText?: string;
  selectionSnapshot?: SelectionInfo;
}

export interface NextBeatCardsPopoverProps {
  state: NextBeatCardsState;
  characterNameById?: ReadonlyMap<string, string>;
  hookTitleById?: ReadonlyMap<string, string>;
  canScenarioPivot: boolean;
  onContinueWithCard: (card: NextBeatCardDto) => void;
  onScenarioPivot?: (card: NextBeatCardDto) => void;
  onClose: () => void;
  t: (key: string, vars?: TranslateVars) => string;
}

export function NextBeatCardsPopover({
  state,
  characterNameById,
  hookTitleById,
  canScenarioPivot,
  onContinueWithCard,
  onScenarioPivot,
  onClose,
  t,
}: NextBeatCardsPopoverProps) {
  const resolveCharLabel = (id: string) => characterNameById?.get(id) ?? id;
  const resolveHookLabel = (card: NextBeatCardDto): string | null => {
    if (!card.hookPromiseId) return null;
    const inlineTitle = (card as { hookPromiseTitle?: unknown }).hookPromiseTitle;
    const resolvedTitle =
      (typeof inlineTitle === 'string' && inlineTitle.trim()) ||
      hookTitleById?.get(card.hookPromiseId)?.trim() ||
      '';
    return resolvedTitle
      ? t('editor.nextBeatsHookBadge', { hook: resolvedTitle })
      : t('editor.nextBeatsHookLinked');
  };

  return (
    <div
      className="inline-ai-preview-bar next-beat-cards-bar"
      role="region"
      aria-label={t('editor.nextBeatsTitle')}
      data-testid="next-beat-cards-popover"
      data-next-beats-status={state.status}
    >
      <div className="inline-ai-preview-head">
        <span className="inline-ai-preview-title">
          <FluentIcon name="branch" width={14} height={14} />
          <span>{t('editor.nextBeatsTitle')}</span>
        </span>
        <div className="inline-ai-preview-actions">
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            aria-label={t('editor.aiCancel')}
            data-testid="next-beat-cards-close-btn"
            onClick={onClose}
          >
            {t('editor.aiCancel')}
          </Button>
        </div>
      </div>

      {state.status === 'loading' ? (
        <div className="closure-row--tight next-beat-cards-loading">
          <Spinner size="extra-tiny" />
          <p className="inline-ai-preview-status">{t('editor.nextBeatsLoading')}</p>
        </div>
      ) : null}

      {state.status === 'error' ? (
        <InlineNotice
          intent="warning"
          iconName="warning"
          compact
          animated={false}
          data-testid="next-beat-cards-error"
        >
          {state.errorMessage || t('editor.nextBeatsEmpty')}
        </InlineNotice>
      ) : null}

      {state.status === 'ready' && state.cards.length === 0 ? (
        <InlineNotice
          intent="info"
          iconName="info"
          compact
          animated={false}
          data-testid="next-beat-cards-empty"
        >
          {t('editor.nextBeatsEmpty')}
        </InlineNotice>
      ) : null}

      {state.status === 'ready' && state.cards.length > 0 ? (
        <div className="next-beat-cards-grid" data-testid="next-beat-cards-list">
          {state.cards.slice(0, 5).map((card, idx) => {
            const unknownList = (card.unknownCharactersFlagged ?? []).map(resolveCharLabel);
            const hookLabel = resolveHookLabel(card);
            const hasPacingWarn = !card.respectsAdvanceCap;
            const hasUnknownWarn = unknownList.length > 0;
            const warningBadgeCount = (hasPacingWarn ? 1 : 0) + (hasUnknownWarn ? 1 : 0);
            const showEmotionAsBadge = Boolean(card.emotionShift) && warningBadgeCount < 2;
            return (
              <div
                key={`${card.title}-${idx}`}
                className="next-beat-card"
                data-testid={`next-beat-card-${idx}`}
              >
                <div className="next-beat-card__head">
                  <strong className="next-beat-card__title">{card.title}</strong>
                  {card.emotionShift ? (
                    showEmotionAsBadge ? (
                      <Badge appearance="tint" color="brand" size="small">
                        {card.emotionShift}
                      </Badge>
                    ) : (
                      <span className="next-beat-card__emotion-meta" title={card.emotionShift}>
                        {card.emotionShift}
                      </span>
                    )
                  ) : null}
                </div>

                <p className="next-beat-card__summary">{card.beatSummary}</p>

                <div className="next-beat-card__meta">
                  {card.involvedCharacterIds.map((charId) => (
                    <span key={charId} className="closure-chip">
                      {resolveCharLabel(charId)}
                    </span>
                  ))}
                  {hookLabel ? (
                    <span
                      className="next-beat-card__meta-item"
                      data-testid={`next-beat-hook-${idx}`}
                      title={hookLabel}
                    >
                      <FluentIcon name="pin" width={12} height={12} />
                      <span>{hookLabel}</span>
                    </span>
                  ) : null}
                  {hasPacingWarn ? (
                    <Badge
                      appearance="tint"
                      color="warning"
                      size="small"
                      data-testid={`next-beat-pacing-warn-${idx}`}
                    >
                      {t('editor.nextBeatsPacingWarn')}
                    </Badge>
                  ) : null}
                  {hasUnknownWarn ? (
                    <Badge
                      appearance="tint"
                      color="warning"
                      size="small"
                      data-testid={`next-beat-unknown-chars-${idx}`}
                    >
                      {t('editor.nextBeatsUnknownCharsWarn', {
                        chars: unknownList.join(', '),
                      })}
                    </Badge>
                  ) : null}
                </div>

                <div className="next-beat-card__actions">
                  <Button
                    size="small"
                    appearance="primary"
                    icon={<FluentIcon name="sparkle" />}
                    data-testid={`next-beat-continue-${idx}`}
                    onClick={() => onContinueWithCard(card)}
                  >
                    {t('editor.nextBeatsContinueAction')}
                  </Button>
                  {canScenarioPivot && onScenarioPivot ? (
                    <Button
                      size="small"
                      appearance="subtle"
                      data-testid={`next-beat-pivot-${idx}`}
                      onClick={() => onScenarioPivot(card)}
                    >
                      {t('editor.nextBeatsScenarioPivotAction')}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** Compact toolbar button beside "Continue" that triggers N4 next-beat card generation. */
export function NextBeatCardsTriggerButton({
  busy,
  onClick,
  t,
}: {
  busy: boolean;
  onClick: () => void;
  t: (key: string, vars?: TranslateVars) => string;
}) {
  return (
    <Button
      appearance="subtle"
      size="small"
      className="tiptap-toolbar-ai-fluent-btn"
      data-testid="tiptap-ai-next-beats-btn"
      disabled={busy}
      icon={<FluentIcon name="branch" width={13} height={13} />}
      title={t('editor.nextBeatsTooltip')}
      onClick={onClick}
    >
      {t('editor.nextBeatsBtn')}
    </Button>
  );
}
