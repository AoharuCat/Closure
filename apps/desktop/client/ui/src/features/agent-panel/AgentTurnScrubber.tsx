import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { AgentMessage } from '../../shared/store/agentSlice';
import {
  Popover,
  PopoverSurface,
  PopoverTrigger,
  makeStyles,
  Button,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { isAuthorUserMessage, isHiddenSystemUserMessage } from './messageGrouping';
import { parseChildTag } from './toolMeta';
import { findTurnMessageNode, PIN_BOTTOM_THRESHOLD_PX } from './useAgentMessageScroll';

const useScrubberStyles = makeStyles({
  previewCard: {
    width: 'min(320px, 76vw)',
    padding: '11px 14px',
    borderRadius: 'var(--radius-lg)',
    pointerEvents: 'none',
  },
});

type TurnEntry = {
  id: string;
  userText: string;
  assistantSummary: string;
  timeLabel: string;
};

type Props = {
  messages: AgentMessage[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  locale?: string;
  active?: boolean;
  onJumpToTurn?: (turnId: string) => boolean;
};

function stripMarkdownPreview(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/[#>*_`~[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatTurnDateTime(createdAt: number | undefined, locale: string | undefined): string {
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0) return '';
  const ms = createdAt < 1e12 ? createdAt * 1000 : createdAt;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleString(locale ?? 'zh-CN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function AgentTurnScrubber({
  messages,
  scrollContainerRef,
  locale,
  active = true,
  onJumpToTurn,
}: Props) {
  const { t } = useI18n(locale ?? 'zh-CN');
  const styles = useScrubberStyles();
  const turns = useMemo<TurnEntry[]>(() => {
    const list: TurnEntry[] = [];
    let current: TurnEntry | null = null;

    for (const m of messages) {
      if (isHiddenSystemUserMessage(m)) continue;
      if (isAuthorUserMessage(m)) {
        const cleanUser = m.content.replace(/\s+/g, ' ').trim();
        if (!cleanUser) continue;
        current = {
          id: m.id,
          userText: cleanUser.slice(0, 140),
          assistantSummary: '',
          timeLabel: formatTurnDateTime(m.createdAt, locale),
        };
        list.push(current);
      } else if (m.role === 'assistant' && current) {
        const child = parseChildTag(m.content ?? '');
        const body = stripMarkdownPreview(child ? child.rest : (m.content ?? ''));
        if (body && !child) {
          current.assistantSummary = body.slice(0, 180);
        } else if (!current.assistantSummary && body) {
          current.assistantSummary = body.slice(0, 180);
        } else if (!current.assistantSummary && m.reasoning) {
          current.assistantSummary = t('workbench.turnRail.reasoning', {
            count: m.reasoning.length,
          });
        }
      }
    }
    return list;
  }, [messages, locale, t]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  useEffect(() => {
    if (turns.length === 0) {
      setActiveId(null);
      return;
    }
    if (!active) return;
    const container = scrollContainerRef.current;
    if (!container) {
      setActiveId(turns[turns.length - 1]?.id ?? null);
      return;
    }

    const updateActiveTurn = () => {
      const hasLayout = container.clientHeight > 0 || container.scrollHeight > 0;
      if (
        hasLayout &&
        container.scrollHeight - container.scrollTop - container.clientHeight <=
          PIN_BOTTOM_THRESHOLD_PX
      ) {
        setActiveId(turns[turns.length - 1]?.id ?? null);
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const threshold = containerRect.top + containerRect.height * 0.38;
      const nodeByTurnId = new Map<string, HTMLElement>();
      for (const el of container.querySelectorAll<HTMLElement>('[data-turn-msg-id]')) {
        const turnMsgId = el.dataset.turnMsgId;
        if (turnMsgId) nodeByTurnId.set(turnMsgId, el);
      }
      let firstMounted: string | null = null;
      let matched: string | null = null;
      for (const turn of turns) {
        const node = nodeByTurnId.get(turn.id);
        if (!node) continue;
        if (firstMounted === null) firstMounted = turn.id;
        const rect = node.getBoundingClientRect();
        if (rect.top <= threshold) {
          matched = turn.id;
        } else {
          break;
        }
      }
      if (matched !== null) {
        setActiveId(matched);
      } else if (firstMounted !== null) {
        setActiveId(firstMounted);
      }
    };

    updateActiveTurn();
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(updateActiveTurn) : 0;
    container.addEventListener('scroll', updateActiveTurn, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      container.removeEventListener('scroll', updateActiveTurn);
    };
  }, [turns, scrollContainerRef, active]);

  if (turns.length === 0) return null;

  const handleJump = (turnId: string) => {
    setHoveredIndex(null);
    setActiveId(turnId);
    if (onJumpToTurn) {
      onJumpToTurn(turnId);
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) return;
    const node = findTurnMessageNode(container, turnId);
    if (!node) return;
    const containerRect = container.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    if (containerRect.height > 0 && (nodeRect.height > 0 || nodeRect.top !== 0)) {
      const targetTop = Math.max(0, container.scrollTop + (nodeRect.top - containerRect.top) - 12);
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: targetTop, behavior: 'smooth' });
      } else {
        container.scrollTop = targetTop;
      }
    } else {
      node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <nav
      className="agent-turn-scrubber wb-turn-rail closure-glass"
      aria-label={t('workbench.turnRail.label')}
    >
      {turns.map((turn, idx) => {
        const isActive = turn.id === activeId || (activeId === null && idx === turns.length - 1);
        const isHovered = hoveredIndex === idx;
        return (
          <div
            key={turn.id}
            className={`agent-turn-scrubber-slot${isActive ? ' is-active' : ''}${isHovered ? ' is-hovered' : ''}`}
            onMouseEnter={() => setHoveredIndex(idx)}
            onMouseLeave={() => setHoveredIndex((prev) => (prev === idx ? null : prev))}
          >
            <Popover
              open={isHovered}
              trapFocus={false}
              onOpenChange={(_, data) => {
                if (!data.open) setHoveredIndex((prev) => (prev === idx ? null : prev));
              }}
              positioning={{ position: 'before', align: 'center', offset: 10 }}
            >
              <PopoverTrigger disableButtonEnhancement>
                <Button
                  appearance="transparent"
                  size="small"
                  type="button"
                  className="agent-turn-scrubber-btn"
                  aria-label={t('workbench.turnRail.turnOf', {
                    index: idx + 1,
                    text: turn.userText.slice(0, 40),
                  })}
                  data-testid={`agent-turn-scrubber-btn-${turn.id}`}
                  onFocus={() => setHoveredIndex(idx)}
                  onBlur={() => setHoveredIndex((prev) => (prev === idx ? null : prev))}
                  onClick={() => handleJump(turn.id)}
                >
                  <span className="agent-turn-scrubber-dot" />
                </Button>
              </PopoverTrigger>
              <PopoverSurface className={styles.previewCard} role="tooltip">
                <div className="agent-turn-scrubber-q">{turn.userText}</div>
                {turn.assistantSummary && (
                  <div className="agent-turn-scrubber-a">{turn.assistantSummary}</div>
                )}
                <div className="agent-turn-scrubber-meta">
                  <span>
                    {turn.timeLabel
                      ? `${t('workbench.turnRail.turn', { index: idx + 1 })} · ${turn.timeLabel}`
                      : t('workbench.turnRail.turn', { index: idx + 1 })}
                  </span>
                </div>
              </PopoverSurface>
            </Popover>
          </div>
        );
      })}
    </nav>
  );
}
