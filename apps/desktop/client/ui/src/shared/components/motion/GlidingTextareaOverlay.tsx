import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { GlidingStreamCaret, type GlidingStreamCaretEffect } from './GlidingStreamCaret';
import { useTypingRevealEnabled } from './reducedMotion';

export const TYPING_OVERLAY_MAX_TEXT_LENGTH = 1500;
export const TYPING_REVEAL_MAX_DELTA_CHARS = 16;
const TYPING_REVEAL_SETTLE_MS = 270;
const MAX_ACTIVE_REVEAL_SEGMENTS = 8;

const WORD_JOINER = '\u2060';

const MIRROR_STYLE_PROPS = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'lineHeight',
  'letterSpacing',
  'wordSpacing',
  'textIndent',
  'textTransform',
  'textAlign',
  'tabSize',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'wordBreak',
  'overflowWrap',
  'direction',
] as const;

type MirrorStyleProp = (typeof MIRROR_STYLE_PROPS)[number];

interface OverlayGeometry {
  left: number;
  top: number;
  width: number;
  height: number;
  mirrorStyle: Partial<Record<MirrorStyleProp, string>>;
}

export interface TypingRevealSegment {
  id: number;
  from: number;
  to: number;
  expiresAt: number;
}

export interface GlidingTextareaOverlayProps {
  /** Ref to the underlying native `<textarea>` element. */
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Controlled text value when known (helps detect programmatic clears/replacements). */
  value?: string;
  /** Disable overlay explicitly (e.g. `disableTypingReveal` prop). */
  disabled?: boolean;
  /** Read-only textarea automatically degrades to native. */
  readOnly?: boolean;
  /** Optional caret visual tone harmonization. */
  effect?: GlidingStreamCaretEffect;
  /** Optional extra class name on the overlay host. */
  className?: string;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Compute a clean single-insertion delta `[from, to]` in `next`.
 * Returns `null` for deletions, replacements, empty diffs, or pastes exceeding `TYPING_REVEAL_MAX_DELTA_CHARS`.
 */
export function computeSingleInsertDelta(
  prev: string,
  next: string,
  caretEnd?: number,
): { from: number; to: number } | null {
  const insertedLen = next.length - prev.length;
  if (insertedLen <= 0 || insertedLen > TYPING_REVEAL_MAX_DELTA_CHARS) return null;

  if (typeof caretEnd === 'number' && caretEnd >= insertedLen && caretEnd <= next.length) {
    const start = caretEnd - insertedLen;
    if (
      prev.slice(0, start) === next.slice(0, start) &&
      prev.slice(start) === next.slice(caretEnd)
    ) {
      return { from: start, to: caretEnd };
    }
  }

  let prefix = 0;
  const maxPrefix = Math.min(prev.length, next.length);
  while (prefix < maxPrefix && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = Math.min(prev.length - prefix, next.length - prefix);
  while (
    suffix < maxSuffix &&
    prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  const deletedLen = prev.length - prefix - suffix;
  if (deletedLen !== 0) return null;
  const from = prefix;
  const to = next.length - suffix;
  if (to <= from || to - from > TYPING_REVEAL_MAX_DELTA_CHARS) return null;
  return { from, to };
}

function shiftSegmentsForInsert(
  segments: readonly TypingRevealSegment[],
  insertFrom: number,
  insertLen: number,
  now: number,
): TypingRevealSegment[] {
  const next: TypingRevealSegment[] = [];
  for (const seg of segments) {
    if (seg.expiresAt <= now) continue;
    if (seg.to <= insertFrom) {
      next.push(seg);
    } else if (seg.from >= insertFrom) {
      next.push({ ...seg, from: seg.from + insertLen, to: seg.to + insertLen });
    }
    // Segments split in the middle by an insertion settle immediately to avoid jagged overlap.
  }
  return next;
}

function measureTextareaGeometry(ta: HTMLTextAreaElement): OverlayGeometry | null {
  const rect = ta.getBoundingClientRect();
  const width = ta.clientWidth > 0 ? ta.clientWidth : Math.round(rect.width);
  const height = ta.clientHeight > 0 ? ta.clientHeight : Math.round(rect.height);
  // In jsdom (unmocked) or hidden display:none trees all dimensions are 0 -> degrade silently.
  if (width <= 0 && height <= 0) return null;

  const mirrorStyle: Partial<Record<MirrorStyleProp, string>> = {};
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const computed = window.getComputedStyle(ta);
    for (const prop of MIRROR_STYLE_PROPS) {
      const val = computed[prop];
      if (typeof val === 'string' && val.length > 0) {
        mirrorStyle[prop] = val;
      }
    }
  }

  return {
    left: ta.offsetLeft + ta.clientLeft,
    top: ta.offsetTop + ta.clientTop,
    width,
    height,
    mirrorStyle,
  };
}

function renderTextRangeWithSegments(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  segments: readonly TypingRevealSegment[],
): ReactNode[] {
  if (rangeEnd <= rangeStart) return [];
  const nodes: ReactNode[] = [];
  let cursor = rangeStart;
  for (const seg of segments) {
    const s = Math.max(seg.from, rangeStart);
    const e = Math.min(seg.to, rangeEnd);
    if (e <= s) continue;
    if (s > cursor) {
      nodes.push(text.slice(cursor, s));
    }
    nodes.push(
      <span
        key={`r-${seg.id}`}
        className="closure-typing-mirror__fresh closure-stream-reveal"
        data-typing-reveal-chunk="true"
      >
        {text.slice(s, e)}
      </span>,
    );
    cursor = e;
  }
  if (cursor < rangeEnd) {
    nodes.push(text.slice(cursor, rangeEnd));
  }
  return nodes;
}

/**
 * Shared mirror overlay + gliding rectangular caret for native & Fluent `<textarea>` inputs.
 *
 * Strictly enforces 5 degradation invariants:
 * 1. Chinese/CJK IME composition (`compositionstart` -> `compositionend`): immediately restores
 *    native textarea text & caret so IME underlines/candidates stay 100% native; plays one L->R
 *    reveal sweep on the committed phrase upon `compositionend`.
 * 2. Non-collapsed range selection (`selectionStart !== selectionEnd`): hides mirror & custom caret
 *    so native `::selection` highlight remains crisp.
 * 3. Paste / undo / redo / deletion / large text (`value.length > 1500` or delta `> 16` chars):
 *    skips reveal animation (and fully degrades to native past 1500 chars).
 * 4. Geometry & scroll sync: `ResizeObserver` tracks `clientWidth`/`clientHeight` (excluding
 *    scrollbars), and `scroll` syncs `scrollTop`/`scrollLeft`.
 * 5. Unfocused / `readOnly` / `disabled` / `data-motion="reduced"` / `data-typing-reveal="off"` /
 *    unlaid-out `jsdom`: renders `null` and leaves `<textarea>` completely untouched.
 */
export function GlidingTextareaOverlay({
  textareaRef,
  value: controlledValue,
  disabled = false,
  readOnly = false,
  effect = 'glow',
  className,
}: GlidingTextareaOverlayProps) {
  const typingRevealEnabled = useTypingRevealEnabled();
  const baseEligible = typingRevealEnabled && !disabled && !readOnly;

  const overlayHostRef = useRef<HTMLDivElement>(null);
  const nextSegmentIdRef = useRef(1);
  const prevValueRef = useRef<string>(controlledValue ?? '');
  const composingRef = useRef(false);
  const compositionBaseRef = useRef<{ value: string; selStart: number; selEnd: number } | null>(
    null,
  );
  const pendingCompositionCommitRef = useRef<string | null>(null);
  const skipNextRevealRef = useRef(false);
  const settleTimerRef = useRef<number | null>(null);

  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [textValue, setTextValue] = useState<string>(controlledValue ?? '');
  const [selStart, setSelStart] = useState<number>(0);
  const [selEnd, setSelEnd] = useState<number>(0);
  const [scrollPos, setScrollPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [geometry, setGeometry] = useState<OverlayGeometry | null>(null);
  const [segments, setSegments] = useState<TypingRevealSegment[]>([]);
  const [measureTick, setMeasureTick] = useState(0);

  const hasRangeSelection = selStart !== selEnd;
  const tooLong = textValue.length > TYPING_OVERLAY_MAX_TEXT_LENGTH;
  const active =
    baseEligible && focused && !composing && !hasRangeSelection && !tooLong && geometry !== null;

  const scheduleSettlePrune = useCallback((list: readonly TypingRevealSegment[]) => {
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (list.length === 0) return;
    const now = nowMs();
    const earliestExpiry = Math.min(...list.map((s) => s.expiresAt));
    const delay = Math.max(16, Math.ceil(earliestExpiry - now + 12));
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      const cutoff = nowMs();
      setSegments((prev) => {
        const remaining = prev.filter((s) => s.expiresAt > cutoff);
        if (remaining.length > 0) scheduleSettlePrune(remaining);
        return remaining.length === prev.length ? prev : remaining;
      });
    }, delay);
  }, []);

  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    },
    [],
  );

  const syncGeometry = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) {
      setGeometry(null);
      return;
    }
    const next = measureTextareaGeometry(ta);
    setGeometry((prev) => {
      if (!next) return prev === null ? prev : null;
      if (
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.height === next.height &&
        prev.mirrorStyle.fontSize === next.mirrorStyle.fontSize &&
        prev.mirrorStyle.lineHeight === next.mirrorStyle.lineHeight &&
        prev.mirrorStyle.paddingLeft === next.mirrorStyle.paddingLeft &&
        prev.mirrorStyle.paddingTop === next.mirrorStyle.paddingTop &&
        prev.mirrorStyle.paddingRight === next.mirrorStyle.paddingRight
      ) {
        return prev;
      }
      return next;
    });
  }, [textareaRef]);

  const applyValueUpdate = useCallback(
    (
      ta: HTMLTextAreaElement,
      allowReveal: boolean,
      explicitRange?: { from: number; to: number } | null,
    ) => {
      const nextVal = ta.value;
      const prevVal = prevValueRef.current;
      const start = ta.selectionStart ?? nextVal.length;
      const end = ta.selectionEnd ?? start;
      prevValueRef.current = nextVal;

      setTextValue(nextVal);
      setSelStart(start);
      setSelEnd(end);
      setScrollPos({ left: ta.scrollLeft, top: ta.scrollTop });

      if (nextVal.length > TYPING_OVERLAY_MAX_TEXT_LENGTH) {
        setSegments([]);
        return;
      }

      if (!allowReveal || skipNextRevealRef.current) {
        skipNextRevealRef.current = false;
        setSegments([]);
        return;
      }

      const delta =
        explicitRange !== undefined
          ? explicitRange
          : computeSingleInsertDelta(prevVal, nextVal, start);

      if (
        !delta ||
        delta.to <= delta.from ||
        delta.to - delta.from > TYPING_REVEAL_MAX_DELTA_CHARS
      ) {
        if (nextVal !== prevVal) setSegments([]);
        return;
      }

      const now = nowMs();
      const id = nextSegmentIdRef.current++;
      const insertedLen = delta.to - delta.from;
      setSegments((prev) => {
        const shifted = shiftSegmentsForInsert(prev, delta.from, insertedLen, now);
        const nextList = [
          ...shifted,
          { id, from: delta.from, to: delta.to, expiresAt: now + TYPING_REVEAL_SETTLE_MS },
        ].slice(-MAX_ACTIVE_REVEAL_SEGMENTS);
        scheduleSettlePrune(nextList);
        return nextList;
      });
    },
    [scheduleSettlePrune],
  );

  // Attach DOM listeners to the native textarea.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || !baseEligible) {
      setFocused(false);
      setComposing(false);
      setSegments([]);
      return;
    }

    prevValueRef.current = ta.value;
    setTextValue(ta.value);
    setSelStart(ta.selectionStart ?? ta.value.length);
    setSelEnd(ta.selectionEnd ?? ta.value.length);
    setScrollPos({ left: ta.scrollLeft, top: ta.scrollTop });

    const isFocusedNow = typeof document !== 'undefined' && document.activeElement === ta;
    setFocused(isFocusedNow);
    if (isFocusedNow) {
      syncGeometry();
    }

    const handleFocus = () => {
      prevValueRef.current = ta.value;
      setTextValue(ta.value);
      setSelStart(ta.selectionStart ?? ta.value.length);
      setSelEnd(ta.selectionEnd ?? ta.value.length);
      setScrollPos({ left: ta.scrollLeft, top: ta.scrollTop });
      setFocused(true);
      syncGeometry();
      setMeasureTick((n) => n + 1);
    };

    const handleBlur = () => {
      composingRef.current = false;
      compositionBaseRef.current = null;
      pendingCompositionCommitRef.current = null;
      setComposing(false);
      setFocused(false);
      setSegments([]);
    };

    const handleBeforeInput = (e: Event) => {
      const inputType = (e as InputEvent).inputType;
      if (!inputType) return;
      if (
        inputType === 'insertFromPaste' ||
        inputType === 'insertFromDrop' ||
        inputType === 'historyUndo' ||
        inputType === 'historyRedo' ||
        inputType.startsWith('delete')
      ) {
        skipNextRevealRef.current = true;
      }
    };

    const handlePaste = () => {
      skipNextRevealRef.current = true;
    };

    const handleCompositionStart = () => {
      composingRef.current = true;
      compositionBaseRef.current = {
        value: ta.value,
        selStart: ta.selectionStart ?? ta.value.length,
        selEnd: ta.selectionEnd ?? ta.value.length,
      };
      pendingCompositionCommitRef.current = null;
      setComposing(true);
      setSegments([]);
    };

    const handleCompositionEnd = (e: CompositionEvent) => {
      composingRef.current = false;
      setComposing(false);
      const committedData = typeof e.data === 'string' ? e.data : '';
      const base = compositionBaseRef.current;
      compositionBaseRef.current = null;
      syncGeometry();

      const nextVal = ta.value;
      const caret = ta.selectionStart ?? nextVal.length;
      if (
        committedData.length > 0 &&
        committedData.length <= TYPING_REVEAL_MAX_DELTA_CHARS &&
        caret >= committedData.length &&
        nextVal.slice(caret - committedData.length, caret) === committedData
      ) {
        prevValueRef.current = base ? base.value : nextVal;
        applyValueUpdate(ta, true, { from: caret - committedData.length, to: caret });
        setMeasureTick((n) => n + 1);
        return;
      }

      if (base && nextVal !== base.value) {
        const baseWithoutSelection =
          base.value.slice(0, base.selStart) + base.value.slice(base.selEnd);
        const delta = computeSingleInsertDelta(baseWithoutSelection, nextVal, caret);
        prevValueRef.current = baseWithoutSelection;
        applyValueUpdate(ta, true, delta);
        setMeasureTick((n) => n + 1);
        return;
      }

      // Some browsers fire `input` right after `compositionend` with the committed string.
      if (committedData.length > 0 && committedData.length <= TYPING_REVEAL_MAX_DELTA_CHARS) {
        pendingCompositionCommitRef.current = committedData;
      }
      if (base) {
        prevValueRef.current = base.value.slice(0, base.selStart) + base.value.slice(base.selEnd);
      }
      setMeasureTick((n) => n + 1);
    };

    const handleInput = () => {
      if (composingRef.current) return;
      syncGeometry();
      const pending = pendingCompositionCommitRef.current;
      pendingCompositionCommitRef.current = null;
      if (pending) {
        const caret = ta.selectionStart ?? ta.value.length;
        if (caret >= pending.length && ta.value.slice(caret - pending.length, caret) === pending) {
          applyValueUpdate(ta, true, { from: caret - pending.length, to: caret });
          setMeasureTick((n) => n + 1);
          return;
        }
      }
      applyValueUpdate(ta, true);
      setMeasureTick((n) => n + 1);
    };

    const syncSelection = () => {
      if (composingRef.current) return;
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? start;
      setSelStart((prev) => (prev === start ? prev : start));
      setSelEnd((prev) => (prev === end ? prev : end));
      setScrollPos((prev) =>
        prev.left === ta.scrollLeft && prev.top === ta.scrollTop
          ? prev
          : { left: ta.scrollLeft, top: ta.scrollTop },
      );
    };

    const handleScroll = () => {
      setScrollPos({ left: ta.scrollLeft, top: ta.scrollTop });
      setMeasureTick((n) => n + 1);
    };

    const handleDocSelectionChange = () => {
      if (document.activeElement === ta) syncSelection();
    };

    ta.addEventListener('focus', handleFocus);
    ta.addEventListener('blur', handleBlur);
    ta.addEventListener('beforeinput', handleBeforeInput);
    ta.addEventListener('paste', handlePaste);
    ta.addEventListener('compositionstart', handleCompositionStart);
    ta.addEventListener('compositionend', handleCompositionEnd);
    ta.addEventListener('input', handleInput);
    ta.addEventListener('change', handleInput);
    ta.addEventListener('keyup', syncSelection);
    ta.addEventListener('mouseup', syncSelection);
    ta.addEventListener('select', syncSelection);
    ta.addEventListener('scroll', handleScroll, { passive: true });
    document.addEventListener('selectionchange', handleDocSelectionChange);

    return () => {
      ta.removeEventListener('focus', handleFocus);
      ta.removeEventListener('blur', handleBlur);
      ta.removeEventListener('beforeinput', handleBeforeInput);
      ta.removeEventListener('paste', handlePaste);
      ta.removeEventListener('compositionstart', handleCompositionStart);
      ta.removeEventListener('compositionend', handleCompositionEnd);
      ta.removeEventListener('input', handleInput);
      ta.removeEventListener('change', handleInput);
      ta.removeEventListener('keyup', syncSelection);
      ta.removeEventListener('mouseup', syncSelection);
      ta.removeEventListener('select', syncSelection);
      ta.removeEventListener('scroll', handleScroll);
      document.removeEventListener('selectionchange', handleDocSelectionChange);
    };
  }, [textareaRef, baseEligible, syncGeometry, applyValueUpdate]);

  // Reconcile programmatic controlled value changes (e.g. submit clear, /skill completion, undo).
  useLayoutEffect(() => {
    if (!baseEligible || controlledValue === undefined) return;
    if (composingRef.current) return;
    if (controlledValue === prevValueRef.current) return;
    const ta = textareaRef.current;
    prevValueRef.current = controlledValue;
    setTextValue(controlledValue);
    setSegments([]);
    if (ta) {
      setSelStart(ta.selectionStart ?? controlledValue.length);
      setSelEnd(ta.selectionEnd ?? controlledValue.length);
      setScrollPos({ left: ta.scrollLeft, top: ta.scrollTop });
      if (focused) {
        syncGeometry();
        setMeasureTick((n) => n + 1);
      }
    }
  }, [baseEligible, controlledValue, focused, syncGeometry, textareaRef]);

  // Keep geometry synchronized with ResizeObserver while focused.
  useEffect(() => {
    if (!baseEligible || !focused) return;
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    const ro = new ResizeObserver(() => {
      if (rafId !== 0) return;
      rafId =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(() => {
              rafId = 0;
              syncGeometry();
              setMeasureTick((n) => n + 1);
            })
          : 0;
      if (rafId === 0) {
        syncGeometry();
        setMeasureTick((n) => n + 1);
      }
    });
    ro.observe(ta);
    if (ta.offsetParent instanceof HTMLElement) {
      ro.observe(ta.offsetParent);
    }
    return () => {
      ro.disconnect();
      if (rafId !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [baseEligible, focused, textareaRef, syncGeometry]);

  // Toggle masking attribute on the native textarea cleanly (zero mutation when degraded).
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (!active) {
      ta.removeAttribute('data-typing-overlay');
      return;
    }
    ta.setAttribute('data-typing-overlay', textValue.length === 0 ? 'empty' : 'active');
    return () => {
      ta.removeAttribute('data-typing-overlay');
    };
  }, [textareaRef, active, textValue.length]);

  if (!active || !geometry) return null;

  const caretPos = Math.max(0, Math.min(textValue.length, selStart));
  const beforeNodes = renderTextRangeWithSegments(textValue, 0, caretPos, segments);
  const afterNodes = renderTextRangeWithSegments(textValue, caretPos, textValue.length, segments);
  const trailingFiller =
    textValue.endsWith('\n') && caretPos < textValue.length ? WORD_JOINER : null;

  const hostStyle: CSSProperties = {
    left: geometry.left,
    top: geometry.top,
    width: geometry.width,
    height: geometry.height,
  };

  const contentStyle: CSSProperties = {
    ...(geometry.mirrorStyle as CSSProperties),
    transform: `translate3d(${-scrollPos.left}px, ${-scrollPos.top}px, 0)`,
  };

  const measureKey = `${textValue.length}:${caretPos}:${scrollPos.top}:${scrollPos.left}:${geometry.width}:${geometry.height}:${measureTick}`;
  const classes = ['closure-typing-overlay', className ?? ''].filter(Boolean).join(' ');

  return (
    <div
      ref={overlayHostRef}
      aria-hidden="true"
      className={classes}
      data-typing-overlay-mirror="active"
      style={hostStyle}
    >
      <div className="closure-typing-mirror" style={contentStyle}>
        {beforeNodes}
        <span data-stream-caret-anchor="true" className="closure-typing-caret-anchor">
          {WORD_JOINER}
        </span>
        {afterNodes}
        {trailingFiller}
      </div>
      <GlidingStreamCaret
        containerRef={overlayHostRef}
        active
        measureKey={measureKey}
        effect={effect}
        caretSource="typing"
        horizontalGap={0}
        clipToContainer
        className="closure-typing-gliding-caret"
      />
    </div>
  );
}
