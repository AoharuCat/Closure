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
const MAX_SETTLE_FRAMES = 30;
const MAX_TURN_JUMP_FRAMES = 14;
const TURN_TOP_INSET_PX = 12;

type TaskKind = 'none' | 'bottom' | 'restore' | 'turn';
interface SavedScrollState {
  pinned: boolean;
  scrollTop: number;
  anchorMessageId?: string;
  anchorOffset?: number;
}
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

export function findTurnMessageNode(container: HTMLElement, id: string): HTMLElement | null {
  for (const node of container.querySelectorAll<HTMLElement>('[data-turn-msg-id]')) {
    if (node.dataset.turnMsgId === id) return node;
  }
  return null;
}

const sessionKeyOf = (sid: string | null) => sid ?? '__none__';
const hasLayout = (el: HTMLElement) => el.clientHeight > 0 && el.scrollHeight > 0;
const hasRectGeo = (r: DOMRect) => r.height > 0 || r.top !== 0 || r.bottom !== 0;

function createStabilityProbe(el: HTMLElement) {
  let hadLayout = hasLayout(el);
  let lastH = el.scrollHeight;
  let lastCH = el.clientHeight;
  return (cur: HTMLElement): { ready: boolean; stable: boolean } => {
    const ready = hasLayout(cur);
    const stable = hadLayout && ready && lastH === cur.scrollHeight && lastCH === cur.clientHeight;
    hadLayout = ready;
    lastH = cur.scrollHeight;
    lastCH = cur.clientHeight;
    return { ready, stable };
  };
}

function captureVisibleAnchor(container: HTMLElement, preferredId?: string) {
  const cRect = container.getBoundingClientRect();
  if (cRect.height <= 0) return null;
  const preferred = preferredId ? findTurnMessageNode(container, preferredId) : null;
  if (preferred) {
    const rect = preferred.getBoundingClientRect();
    if (hasRectGeo(rect))
      return { anchorMessageId: preferredId!, anchorOffset: rect.top - cRect.top };
  }
  for (const node of container.querySelectorAll<HTMLElement>('[data-turn-msg-id]')) {
    const id = node.dataset.turnMsgId;
    const rect = id ? node.getBoundingClientRect() : null;
    if (id && rect && hasRectGeo(rect) && rect.bottom > cRect.top && rect.top < cRect.bottom) {
      return { anchorMessageId: id, anchorOffset: rect.top - cRect.top };
    }
  }
  return null;
}

function applySavedScrollPosition(el: HTMLElement, saved: SavedScrollState, forceTop: boolean) {
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const clampedTop = Math.max(0, Math.min(maxTop, saved.scrollTop));
  const node = saved.anchorMessageId ? findTurnMessageNode(el, saved.anchorMessageId) : null;
  const cRect = el.getBoundingClientRect();
  const nRect = node?.getBoundingClientRect();
  const canAnchor = Boolean(
    node && nRect && saved.anchorOffset !== undefined && cRect.height > 0 && hasRectGeo(nRect),
  );
  if (forceTop || !canAnchor || (el.scrollTop === 0 && clampedTop > 0)) {
    el.scrollTop = clampedTop;
  }
  if (!canAnchor || !node || saved.anchorOffset === undefined) {
    return { anchorFound: false, deltaPx: 0 };
  }
  const delta = node.getBoundingClientRect().top - cRect.top - saved.anchorOffset;
  if (Math.abs(delta) > 0.5) {
    el.scrollTop = Math.max(0, Math.min(maxTop, el.scrollTop + delta));
  }
  return { anchorFound: true, deltaPx: Math.abs(delta) };
}

const INTERRUPT_EVENTS = ['wheel', 'pointerdown', 'touchstart'] as const;
const CANCEL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
function attachUserScrollInterrupt(el: HTMLElement, onInterrupt: () => void): () => void {
  const onKey = (e: KeyboardEvent) => CANCEL_KEYS.has(e.key) && onInterrupt();
  for (const ev of INTERRUPT_EVENTS) el.addEventListener(ev, onInterrupt, { passive: true });
  el.addEventListener('keydown', onKey);
  return () => {
    for (const ev of INTERRUPT_EVENTS) el.removeEventListener(ev, onInterrupt);
    el.removeEventListener('keydown', onKey);
  };
}

function scrollContainerToNode(el: HTMLElement, node: HTMLElement, smooth: boolean) {
  const cRect = el.getBoundingClientRect();
  const nRect = node.getBoundingClientRect();
  if (cRect.height > 0 && (hasRectGeo(nRect) || cRect.top !== 0)) {
    const rawDelta = nRect.top - cRect.top - TURN_TOP_INSET_PX;
    const targetTop = Math.max(0, el.scrollTop + rawDelta);
    if (smooth && typeof el.scrollTo === 'function')
      el.scrollTo({ top: targetTop, behavior: 'smooth' });
    else el.scrollTop = targetTop;
    return { hasGeometry: true, deltaPx: Math.abs(rawDelta) };
  }
  node.scrollIntoView?.({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  return { hasGeometry: false, deltaPx: 0 };
}

const IDLE_TASK = {
  kind: 'none' as TaskKind,
  bottomTarget: null as number | null,
  ignoreSynthetic: false,
  cleanup: null as (() => void) | null,
};

export function useAgentMessageScroll(opts: UseAgentMessageScrollOptions) {
  const { containerRef, bottomRef, virtualListRef, agentSessionId, active, returnTrigger } = opts;
  const pinnedRef = useRef(true);
  const taskRef = useRef({ ...IDLE_TASK });
  const memoryRef = useRef(new Map<string, SavedScrollState>());
  const pendingUnreadRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const sessionIdRef = useRef(agentSessionId);
  sessionIdRef.current = agentSessionId;
  const [showNewContentHint, setShowNewContentHint] = useState(false);

  const turnBlockIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < opts.turns.length; i += 1) {
      const b = opts.turns[i];
      if (b?.type === 'user') map.set(b.message.id, i);
    }
    return map;
  }, [opts.turns]);
  const turnBlockIndexRef = useRef(turnBlockIndexById);
  turnBlockIndexRef.current = turnBlockIndexById;
  const turnsCountRef = useRef(opts.turns.length);
  turnsCountRef.current = opts.turns.length;

  const saveScrollState = useCallback((el: HTMLElement, pinned: boolean, anchorId?: string) => {
    if (!activeRef.current || !hasLayout(el)) return;
    const anchor = pinned ? null : captureVisibleAnchor(el, anchorId);
    memoryRef.current.set(sessionKeyOf(sessionIdRef.current), {
      pinned,
      scrollTop: Math.max(0, el.scrollTop),
      ...(anchor ?? {}),
    });
  }, []);

  const markPinned = useCallback(
    (sid: string | null) => {
      memoryRef.current.set(sessionKeyOf(sid), {
        pinned: true,
        scrollTop: containerRef.current?.scrollHeight ?? 0,
      });
    },
    [containerRef],
  );

  const cancelActiveTask = useCallback(() => {
    taskRef.current.cleanup?.();
    Object.assign(taskRef.current, IDLE_TASK);
  }, []);

  useEffect(() => () => cancelActiveTask(), [cancelActiveTask]);

  const startTaskLoop = useCallback(
    (
      kind: Exclude<TaskKind, 'none'>,
      el: HTMLElement,
      ignoreSynthetic: boolean,
      onTick: (cur: HTMLElement) => boolean,
    ) => {
      let raf = 0;
      let finished = false;
      let detach: (() => void) | null = null;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        cancelAnimationFrame(raf);
        detach?.();
        detach = null;
        if (taskRef.current.cleanup === cleanup) Object.assign(taskRef.current, IDLE_TASK);
      };
      detach = attachUserScrollInterrupt(el, cleanup);
      taskRef.current = {
        kind,
        bottomTarget: taskRef.current.bottomTarget,
        ignoreSynthetic,
        cleanup,
      };
      const tick = () => {
        if (finished) return;
        const cur = containerRef.current;
        if (!cur || !onTick(cur)) return cleanup();
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    },
    [containerRef],
  );

  const settleScrollToBottom = useCallback(
    (options?: { ignoreSyntheticScroll?: boolean }) => {
      cancelActiveTask();
      pinnedRef.current = true;
      pendingUnreadRef.current = false;
      setShowNewContentHint(false);
      const el = containerRef.current;
      if (!el) return;
      const sid = sessionIdRef.current;
      if (hasLayout(el)) markPinned(sid);
      const writeBottom = (target: HTMLElement) => {
        const count = turnsCountRef.current;
        if (count > 0 && virtualListRef.current?.getRange().virtualized) {
          virtualListRef.current.scrollToIndex(count - 1, { align: 'end', behavior: 'auto' });
        }
        const hBefore = target.scrollHeight;
        target.scrollTop = target.scrollHeight;
        const clampedMax = Math.max(0, target.scrollHeight - target.clientHeight);
        taskRef.current.bottomTarget =
          hBefore > 0 && clampedMax > 0 ? Math.max(target.scrollTop, clampedMax) : null;
      };
      writeBottom(el);
      const probe = createStabilityProbe(el);
      let frames = 0;
      startTaskLoop('bottom', el, options?.ignoreSyntheticScroll ?? true, (cur) => {
        writeBottom(cur);
        const { ready, stable } = probe(cur);
        const range = virtualListRef.current?.getRange();
        const count = turnsCountRef.current;
        const tailMounted = !range?.virtualized || count === 0 || range.endIndex >= count - 1;
        if (ready && tailMounted && stable) {
          markPinned(sid);
          return false;
        }
        return ++frames < MAX_SETTLE_FRAMES;
      });
    },
    [cancelActiveTask, containerRef, markPinned, startTaskLoop, virtualListRef],
  );

  const restoreSavedPosition = useCallback(
    (saved: SavedScrollState) => {
      cancelActiveTask();
      pinnedRef.current = false;
      const el = containerRef.current;
      if (!el) return;
      let didWriteInitial = hasLayout(el);
      if (didWriteInitial) applySavedScrollPosition(el, saved, true);
      const probe = createStabilityProbe(el);
      let frames = 0;
      let missingAnchorStable = 0;
      startTaskLoop('restore', el, true, (cur) => {
        const { ready, stable } = probe(cur);
        if (!ready) return ++frames < MAX_SETTLE_FRAMES;
        const { anchorFound, deltaPx } = applySavedScrollPosition(cur, saved, !didWriteInitial);
        didWriteInitial = true;
        if (stable) {
          if (!saved.anchorMessageId || (anchorFound && deltaPx <= 2)) return false;
          if (!anchorFound && ++missingAnchorStable >= 3) return false;
        } else {
          missingAnchorStable = 0;
        }
        return ++frames < MAX_SETTLE_FRAMES;
      });
    },
    [cancelActiveTask, containerRef, startTaskLoop],
  );

  const scrollToTurnMessage = useCallback(
    (turnMessageId: string): boolean => {
      const el = containerRef.current;
      if (!el) return false;
      const blockIndex = turnBlockIndexRef.current.get(turnMessageId);
      const initialNode = findTurnMessageNode(el, turnMessageId);
      if (blockIndex === undefined && !initialNode) return false;
      cancelActiveTask();
      pinnedRef.current = false;
      const virtualized = virtualListRef.current?.getRange().virtualized === true;
      const reduced =
        typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced';
      if (initialNode && !virtualized) {
        scrollContainerToNode(el, initialNode, !reduced);
        saveScrollState(el, false, turnMessageId);
        return true;
      }
      if (blockIndex !== undefined && virtualListRef.current) {
        virtualListRef.current.scrollToIndex(blockIndex, { align: 'start', behavior: 'auto' });
      } else if (initialNode) {
        scrollContainerToNode(el, initialNode, false);
      }
      let frames = 0;
      let aligned = 0;
      startTaskLoop('turn', el, true, (cur) => {
        pinnedRef.current = false;
        const node = findTurnMessageNode(cur, turnMessageId);
        if (!node) {
          if (blockIndex !== undefined) {
            virtualListRef.current?.scrollToIndex(blockIndex, { align: 'start', behavior: 'auto' });
          }
        } else {
          const { hasGeometry, deltaPx } = scrollContainerToNode(cur, node, false);
          if (!hasGeometry || (aligned = deltaPx <= 2 ? aligned + 1 : 0) >= 2) {
            saveScrollState(cur, false, turnMessageId);
            return false;
          }
        }
        if (++frames >= MAX_TURN_JUMP_FRAMES) {
          saveScrollState(cur, false, turnMessageId);
          return false;
        }
        return true;
      });
      return true;
    },
    [cancelActiveTask, containerRef, saveScrollState, startTaskLoop, virtualListRef],
  );

  const scrollToBottom = useCallback(
    () => settleScrollToBottom({ ignoreSyntheticScroll: true }),
    [settleScrollToBottom],
  );
  useImperativeHandle(opts.scrollHandleRef, () => ({ scrollToBottom, scrollToTurnMessage }), [
    scrollToBottom,
    scrollToTurnMessage,
  ]);

  useEffect(() => {
    if (!active) return;
    const el = containerRef.current;
    if (!el) return;
    const onScroll = () => {
      if (!activeRef.current || !hasLayout(el)) return;
      const t = taskRef.current;
      if (t.kind === 'turn' || t.kind === 'restore') {
        pinnedRef.current = false;
        return;
      }
      if (t.kind === 'bottom') {
        if (t.ignoreSynthetic) return;
        if (t.bottomTarget !== null && Math.abs(el.scrollTop - t.bottomTarget) <= 2) return;
        cancelActiveTask();
      }
      const pinned = el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_BOTTOM_THRESHOLD_PX;
      pinnedRef.current = pinned;
      if (pinned) {
        pendingUnreadRef.current = false;
        setShowNewContentHint(false);
      }
      saveScrollState(el, pinned);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [active, containerRef, cancelActiveTask, saveScrollState]);

  const prevSessionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const isInitialMount = prevSessionKeyRef.current === null;
    prevSessionKeyRef.current = sessionKeyOf(agentSessionId);
    pendingUnreadRef.current = false;
    pinnedRef.current = true;
    setShowNewContentHint(false);
    markPinned(agentSessionId);
    if (!activeRef.current) return () => cancelActiveTask();
    const el = containerRef.current;
    settleScrollToBottom({
      ignoreSyntheticScroll: !isInitialMount || (el ? hasLayout(el) : false),
    });
    return () => cancelActiveTask();
  }, [agentSessionId, containerRef, markPinned, settleScrollToBottom, cancelActiveTask]);

  const prevActiveRef = useRef(active);
  const prevReturnTriggerRef = useRef(returnTrigger);
  useEffect(() => {
    const becameActive = !prevActiveRef.current && active;
    const triggerAdvanced = returnTrigger !== prevReturnTriggerRef.current;
    prevActiveRef.current = active;
    prevReturnTriggerRef.current = returnTrigger;
    if (!active) {
      cancelActiveTask();
      return;
    }
    if (becameActive || triggerAdvanced) {
      const saved = memoryRef.current.get(sessionKeyOf(agentSessionId));
      if (saved && !saved.pinned) restoreSavedPosition(saved);
      else settleScrollToBottom({ ignoreSyntheticScroll: true });
    }
  }, [
    active,
    returnTrigger,
    agentSessionId,
    cancelActiveTask,
    restoreSavedPosition,
    settleScrollToBottom,
  ]);

  const prevFollowRef = useRef(opts.followRevision);
  useEffect(() => {
    const changed = prevFollowRef.current !== opts.followRevision;
    prevFollowRef.current = opts.followRevision;
    if (changed && !pinnedRef.current && !active) pendingUnreadRef.current = true;
    const el = containerRef.current;
    if (!el || !active) return;
    if (!pinnedRef.current) {
      if (changed || pendingUnreadRef.current) {
        pendingUnreadRef.current = false;
        setShowNewContentHint(true);
      }
      return;
    }
    pendingUnreadRef.current = false;
    el.scrollTop = el.scrollHeight;
  }, [active, containerRef, opts.followRevision]);

  useEffect(() => {
    const el = containerRef.current;
    if (el && active && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [active, containerRef, opts.subtleRevision]);

  const forceBottom = useCallback(() => {
    cancelActiveTask();
    pinnedRef.current = true;
    pendingUnreadRef.current = false;
    setShowNewContentHint(false);
    markPinned(agentSessionId);
    if (active) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [active, agentSessionId, bottomRef, cancelActiveTask, markPinned]);

  const sendCursorRef = useRef({ sid: agentSessionId, len: opts.messages.length });
  useEffect(() => {
    const prev = sendCursorRef.current;
    sendCursorRef.current = { sid: agentSessionId, len: opts.messages.length };
    if (prev.sid !== agentSessionId || opts.messages.length <= prev.len) return;
    for (let i = prev.len; i < opts.messages.length; i += 1) {
      if (opts.messages[i] && isAuthorUserMessage(opts.messages[i]!)) {
        forceBottom();
        break;
      }
    }
  }, [opts.messages, agentSessionId, forceBottom]);

  const questionCursorRef = useRef({ sid: agentSessionId, count: opts.pendingQuestionCount });
  useEffect(() => {
    const prev = questionCursorRef.current;
    questionCursorRef.current = { sid: agentSessionId, count: opts.pendingQuestionCount };
    if (prev.sid === agentSessionId && opts.pendingQuestionCount > 0 && prev.count === 0)
      forceBottom();
  }, [opts.pendingQuestionCount, agentSessionId, forceBottom]);

  return {
    showNewContentHint,
    handleNewContentHintClick: scrollToBottom,
    scrollToBottom,
    scrollToTurnMessage,
  };
}
