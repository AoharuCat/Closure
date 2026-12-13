import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { VirtualListHandle } from '../../shared/components/VirtualList';
import type { AgentMessage } from '../../shared/store/agentSlice';
import { isAuthorUserMessage, type TurnBlock } from './messageGrouping';

export const PIN_BOTTOM_THRESHOLD_PX = 160;
const MAX_BOTTOM_SETTLE_FRAMES = 15;
const MAX_TURN_JUMP_FRAMES = 14;
const TURN_TOP_INSET_PX = 12;

export interface AgentMessagesScrollHandle {
  scrollToBottom: () => void;
  scrollToTurnMessage: (turnMessageId: string) => boolean;
}

export interface UseAgentMessageScrollOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  bottomRef: RefObject<HTMLDivElement | null>;
  virtualListRef: RefObject<VirtualListHandle | null>;
  scrollHandleRef?: RefObject<AgentMessagesScrollHandle | null>;
  turns: readonly TurnBlock[];
  messages: readonly AgentMessage[];
  agentSessionId: string | null;
  active: boolean;
  returnTrigger: number;
  pendingQuestionCount: number;
  followRevision: string;
  subtleRevision: string;
}

export function findTurnMessageNode(
  container: HTMLElement,
  turnMessageId: string,
): HTMLElement | null {
  const nodes = container.querySelectorAll<HTMLElement>('[data-turn-msg-id]');
  for (const node of nodes) {
    if (node.dataset.turnMsgId === turnMessageId) return node;
  }
  return null;
}

function isScrollCancelKey(key: string): boolean {
  return (
    key === 'ArrowUp' ||
    key === 'ArrowDown' ||
    key === 'PageUp' ||
    key === 'PageDown' ||
    key === 'Home' ||
    key === 'End' ||
    key === ' '
  );
}

function attachUserScrollInterrupt(el: HTMLElement, onInterrupt: () => void): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (isScrollCancelKey(event.key)) onInterrupt();
  };
  el.addEventListener('wheel', onInterrupt, { passive: true });
  el.addEventListener('pointerdown', onInterrupt, { passive: true });
  el.addEventListener('touchstart', onInterrupt, { passive: true });
  el.addEventListener('keydown', onKeyDown);
  return () => {
    el.removeEventListener('wheel', onInterrupt);
    el.removeEventListener('pointerdown', onInterrupt);
    el.removeEventListener('touchstart', onInterrupt);
    el.removeEventListener('keydown', onKeyDown);
  };
}

function scrollContainerToNode(
  container: HTMLElement,
  node: HTMLElement,
  smooth: boolean,
): { hasGeometry: boolean; deltaPx: number } {
  const containerRect = container.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  const hasGeometry =
    containerRect.height > 0 &&
    (nodeRect.height > 0 || nodeRect.top !== 0 || containerRect.top !== 0);
  if (hasGeometry) {
    const rawDelta = nodeRect.top - containerRect.top - TURN_TOP_INSET_PX;
    const targetTop = Math.max(0, container.scrollTop + rawDelta);
    if (smooth && typeof container.scrollTo === 'function') {
      container.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      container.scrollTop = targetTop;
    }
    return { hasGeometry: true, deltaPx: Math.abs(rawDelta) };
  }
  node.scrollIntoView?.({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  return { hasGeometry: false, deltaPx: 0 };
}

export function useAgentMessageScroll({
  containerRef,
  bottomRef,
  virtualListRef,
  scrollHandleRef,
  turns,
  messages,
  agentSessionId,
  active,
  returnTrigger,
  pendingQuestionCount,
  followRevision,
  subtleRevision,
}: UseAgentMessageScrollOptions): {
  showNewContentHint: boolean;
  handleNewContentHintClick: () => void;
  scrollToBottom: () => void;
  scrollToTurnMessage: (turnMessageId: string) => boolean;
} {
  const pinnedToBottomRef = useRef(true);
  const programmaticBottomTargetRef = useRef<number | null>(null);
  const activeTaskKindRef = useRef<'none' | 'bottom' | 'turn'>('none');
  const activeTaskCleanupRef = useRef<(() => void) | null>(null);
  const [showNewContentHint, setShowNewContentHint] = useState(false);

  const turnBlockIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < turns.length; i += 1) {
      const block = turns[i];
      if (block?.type === 'user') {
        map.set(block.message.id, i);
      }
    }
    return map;
  }, [turns]);

  const turnBlockIndexByIdRef = useRef(turnBlockIndexById);
  turnBlockIndexByIdRef.current = turnBlockIndexById;
  const turnsCountRef = useRef(turns.length);
  turnsCountRef.current = turns.length;

  const cancelActiveTask = useCallback(() => {
    activeTaskCleanupRef.current?.();
    activeTaskCleanupRef.current = null;
    activeTaskKindRef.current = 'none';
    programmaticBottomTargetRef.current = null;
  }, []);

  useEffect(() => () => cancelActiveTask(), [cancelActiveTask]);

  const settleScrollToBottom = useCallback(() => {
    cancelActiveTask();
    pinnedToBottomRef.current = true;
    setShowNewContentHint(false);
    const el = containerRef.current;
    if (!el) return;

    const writeBottom = (target: HTMLElement) => {
      const count = turnsCountRef.current;
      if (count > 0 && virtualListRef.current?.getRange().virtualized) {
        virtualListRef.current.scrollToIndex(count - 1, { align: 'end', behavior: 'auto' });
      }
      const heightBefore = target.scrollHeight;
      target.scrollTop = target.scrollHeight;
      const clampedMax = Math.max(0, target.scrollHeight - target.clientHeight);
      programmaticBottomTargetRef.current =
        heightBefore > 0 && clampedMax > 0 ? Math.max(target.scrollTop, clampedMax) : null;
    };

    activeTaskKindRef.current = 'bottom';
    writeBottom(el);

    let frames = 0;
    let lastHeight = el.scrollHeight;
    let raf = 0;
    let finished = false;
    let detachInterrupt: (() => void) | null = null;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      cancelAnimationFrame(raf);
      detachInterrupt?.();
      detachInterrupt = null;
      if (activeTaskCleanupRef.current === cleanup) {
        activeTaskCleanupRef.current = null;
        activeTaskKindRef.current = 'none';
        programmaticBottomTargetRef.current = null;
      }
    };

    detachInterrupt = attachUserScrollInterrupt(el, cleanup);
    activeTaskCleanupRef.current = cleanup;

    const tick = () => {
      if (finished) return;
      const cur = containerRef.current;
      if (!cur) {
        cleanup();
        return;
      }
      writeBottom(cur);
      const range = virtualListRef.current?.getRange();
      const count = turnsCountRef.current;
      const tailMounted = !range?.virtualized || count === 0 || range.endIndex >= count - 1;
      const hasLayout = cur.clientHeight > 0 || cur.scrollHeight > 0;
      const heightStable = lastHeight === cur.scrollHeight;
      lastHeight = cur.scrollHeight;
      if ((hasLayout && tailMounted && heightStable) || ++frames >= MAX_BOTTOM_SETTLE_FRAMES) {
        cleanup();
        return;
      }
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
  }, [cancelActiveTask, containerRef, virtualListRef]);

  const scrollToTurnMessage = useCallback(
    (turnMessageId: string): boolean => {
      const el = containerRef.current;
      if (!el) return false;
      const blockIndex = turnBlockIndexByIdRef.current.get(turnMessageId);
      const initialNode = findTurnMessageNode(el, turnMessageId);
      if (blockIndex === undefined && !initialNode) return false;

      cancelActiveTask();
      pinnedToBottomRef.current = false;

      const virtualized = virtualListRef.current?.getRange().virtualized === true;
      const reducedMotion =
        typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced';
      if (initialNode && !virtualized) {
        scrollContainerToNode(el, initialNode, !reducedMotion);
        return true;
      }

      if (blockIndex !== undefined && virtualListRef.current) {
        virtualListRef.current.scrollToIndex(blockIndex, { align: 'start', behavior: 'auto' });
      } else if (initialNode) {
        scrollContainerToNode(el, initialNode, false);
      }

      let frames = 0;
      let alignedFrames = 0;
      let raf = 0;
      let finished = false;
      let detachInterrupt: (() => void) | null = null;

      const cleanup = () => {
        if (finished) return;
        finished = true;
        cancelAnimationFrame(raf);
        detachInterrupt?.();
        detachInterrupt = null;
        if (activeTaskCleanupRef.current === cleanup) {
          activeTaskCleanupRef.current = null;
          activeTaskKindRef.current = 'none';
        }
      };

      detachInterrupt = attachUserScrollInterrupt(el, cleanup);
      activeTaskKindRef.current = 'turn';
      activeTaskCleanupRef.current = cleanup;

      const tick = () => {
        if (finished) return;
        const cur = containerRef.current;
        if (!cur) {
          cleanup();
          return;
        }
        pinnedToBottomRef.current = false;
        const node = findTurnMessageNode(cur, turnMessageId);
        if (!node) {
          if (blockIndex !== undefined && virtualListRef.current) {
            virtualListRef.current.scrollToIndex(blockIndex, { align: 'start', behavior: 'auto' });
          }
        } else {
          const { hasGeometry, deltaPx } = scrollContainerToNode(cur, node, false);
          if (!hasGeometry) {
            cleanup();
            return;
          }
          alignedFrames = deltaPx <= 2 ? alignedFrames + 1 : 0;
          if (alignedFrames >= 2) {
            cleanup();
            return;
          }
        }
        if (++frames >= MAX_TURN_JUMP_FRAMES) {
          cleanup();
          return;
        }
        raf = requestAnimationFrame(tick);
      };

      raf = requestAnimationFrame(tick);
      return true;
    },
    [cancelActiveTask, containerRef, virtualListRef],
  );

  useImperativeHandle(
    scrollHandleRef,
    () => ({
      scrollToBottom: settleScrollToBottom,
      scrollToTurnMessage,
    }),
    [settleScrollToBottom, scrollToTurnMessage],
  );

  useEffect(() => {
    if (!active) return;
    const el = containerRef.current;
    if (!el) return;
    const onScroll = () => {
      if (activeTaskKindRef.current === 'turn') {
        pinnedToBottomRef.current = false;
        return;
      }
      if (activeTaskKindRef.current === 'bottom') {
        const expectedTop = programmaticBottomTargetRef.current;
        if (expectedTop !== null && Math.abs(el.scrollTop - expectedTop) <= 2) {
          return;
        }
        cancelActiveTask();
      }
      const pinned = el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_BOTTOM_THRESHOLD_PX;
      pinnedToBottomRef.current = pinned;
      if (pinned) setShowNewContentHint(false);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [active, containerRef, cancelActiveTask]);

  // Jump to bottom on session switch and reset pin state.
  useEffect(() => {
    settleScrollToBottom();
    return () => cancelActiveTask();
  }, [agentSessionId, settleScrollToBottom, cancelActiveTask]);

  // Returning to the Dialogue surface (sub-tab switch, workbench reopen/expand) settles to bottom.
  const prevActiveRef = useRef(active);
  const prevReturnTriggerRef = useRef(returnTrigger);
  useEffect(() => {
    const becameActive = !prevActiveRef.current && active;
    const triggerAdvanced = returnTrigger !== prevReturnTriggerRef.current;
    prevActiveRef.current = active;
    prevReturnTriggerRef.current = returnTrigger;
    if (active && (becameActive || triggerAdvanced)) {
      settleScrollToBottom();
    }
  }, [active, returnTrigger, settleScrollToBottom]);

  // Follow new output while pinned; show unread pill if the author scrolled up.
  const prevFollowRevisionRef = useRef(followRevision);
  useEffect(() => {
    const revisionChanged = prevFollowRevisionRef.current !== followRevision;
    prevFollowRevisionRef.current = followRevision;
    const el = containerRef.current;
    if (!el || !active) return;
    if (!pinnedToBottomRef.current) {
      if (revisionChanged) setShowNewContentHint(true);
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [active, containerRef, followRevision]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !active || !pinnedToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [active, containerRef, subtleRevision]);

  // Force scroll to bottom when the author sends a new user message.
  const sendScrollCursorRef = useRef({ sid: agentSessionId, len: messages.length });
  useEffect(() => {
    const prev = sendScrollCursorRef.current;
    const sidChanged = prev.sid !== agentSessionId;
    sendScrollCursorRef.current = { sid: agentSessionId, len: messages.length };
    if (sidChanged || messages.length <= prev.len) return;
    for (let i = prev.len; i < messages.length; i += 1) {
      const m = messages[i];
      if (m && isAuthorUserMessage(m)) {
        cancelActiveTask();
        pinnedToBottomRef.current = true;
        setShowNewContentHint(false);
        if (active) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
        break;
      }
    }
  }, [messages, agentSessionId, active, bottomRef, cancelActiveTask]);

  // Force smooth scroll when an author question card first appears for the active session.
  const questionScrollCursorRef = useRef({ sid: agentSessionId, count: pendingQuestionCount });
  useEffect(() => {
    const prev = questionScrollCursorRef.current;
    const sidChanged = prev.sid !== agentSessionId;
    questionScrollCursorRef.current = { sid: agentSessionId, count: pendingQuestionCount };
    if (sidChanged) return;
    if (pendingQuestionCount > 0 && prev.count === 0) {
      cancelActiveTask();
      pinnedToBottomRef.current = true;
      setShowNewContentHint(false);
      if (active) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [pendingQuestionCount, agentSessionId, active, bottomRef, cancelActiveTask]);

  const handleNewContentHintClick = useCallback(() => {
    settleScrollToBottom();
  }, [settleScrollToBottom]);

  return {
    showNewContentHint,
    handleNewContentHintClick,
    scrollToBottom: settleScrollToBottom,
    scrollToTurnMessage,
  };
}
