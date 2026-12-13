import { isReducedMotion } from './reducedMotion';

/**
 * Global hover & keyboard-focus marquee for single-line ellipsized text.
 *
 * Zero DOM mutation inside React-owned subtrees: instead of injecting wrapper
 * `<span>` nodes (which can break React reconciliation), we toggle a transient
 * CSS class (`closure-marquee-active`) on overflowing pure-text leaf elements
 * and smoothly drive native `element.scrollLeft` via `requestAnimationFrame`.
 *
 * When reduced motion is active (`isReducedMotion() === true`) or when the
 * overflowing element is a mixed container (icons + bare text that cannot be
 * scrolled without moving icons), we fall back to a singleton `.closure-acrylic`
 * tooltip appended transiently to `document.body`.
 */

export const MARQUEE_HOVER_DELAY_MS = 240;
export const MARQUEE_OVERFLOW_THRESHOLD_PX = 2;
export const MARQUEE_SCROLL_SPEED_PX_PER_SEC = 40;
export const MARQUEE_END_PAUSE_MS = 900;
export const MARQUEE_START_PAUSE_MS = 700;

const MARQUEE_ACTIVE_CLASS = 'closure-marquee-active';
const MARQUEE_EDGE_ATTR = 'data-marquee-edge';
const MARQUEE_TOOLTIP_ATTR = 'data-closure-marquee-tooltip';

const RETURN_SPEED_PX_PER_SEC = 56;
const MIN_RETURN_DURATION_SEC = 0.35;
const MAX_RETURN_DURATION_SEC = 1.4;
const MAX_DESCENDANT_SCAN = 64;
const TOOLTIP_EDGE_MARGIN_PX = 8;
const TOOLTIP_GAP_PX = 6;

const EXCLUDE_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '.tiptap',
  '.ProseMirror',
  '[data-marquee-ignore]',
  `[${MARQUEE_TOOLTIP_ATTR}]`,
].join(', ');

const INTERACTIVE_HOST_SELECTOR = [
  'button',
  '[role="button"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="tab"]',
  '[role="treeitem"]',
  '.atlas-row',
  '.closure-panel-row',
  '.fui-Select',
  '.fui-Dropdown',
  '.fui-Combobox',
].join(', ');

const FLUENT_SELECT_WRAPPER_SELECTOR = '.fui-Select, .fui-Dropdown, .fui-Combobox';

const PREFERRED_TEXT_LEAF_SELECTOR = [
  '.atlas-row__title',
  '.closure-select__value',
  '.closure-option__text',
  '.fui-MenuItem__content',
  '.fui-Tab__content:not(.fui-Tab__content--reserved-space)',
  '.fui-TreeItemLayout__main',
  '.closure-panel-row__label',
  '.closure-panel-row__description',
].join(', ');

const NON_TEXT_CHILD_SELECTOR = [
  'svg',
  'img',
  'canvas',
  'video',
  'audio',
  'iframe',
  'button',
  'input',
  'select',
  'textarea',
  '[role="img"]',
  '[aria-hidden="true"]',
  '.fui-Button__icon',
  '.fui-Option__checkIcon',
  '.fui-MenuItem__icon',
  '.fui-MenuItem__checkmark',
  '.fui-MenuItem__submenuIndicator',
  '.fui-Dropdown__expandIcon',
  '.fui-Tab__icon',
  '.fui-TreeItemLayout__iconBefore',
  '.fui-TreeItemLayout__iconAfter',
  '.closure-panel-row__icon',
  '.closure-panel-row__actions',
].join(', ');

const NAVIGATION_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

type TriggerSource = 'pointer' | 'focus';
type MarqueeEdge = 'right' | 'both' | 'left';
type MarqueePhase = 'forward' | 'pause-end' | 'backward' | 'pause-start';

interface ResolvedTarget {
  readonly kind: 'marquee' | 'tooltip';
  readonly element: HTMLElement;
  readonly host: HTMLElement;
  readonly text: string;
  readonly useEdgeMask: boolean;
}

interface PendingTrigger {
  triggerEl: HTMLElement;
  host: HTMLElement | null;
  source: TriggerSource;
  timerId: ReturnType<typeof setTimeout>;
}

interface ActiveMarqueeSession {
  readonly kind: 'marquee';
  readonly element: HTMLElement;
  readonly host: HTMLElement;
  readonly source: TriggerSource;
  readonly useEdgeMask: boolean;
  readonly suppressedNodes: HTMLElement[];
  rafId: number | null;
  phase: MarqueePhase;
  phaseElapsedMs: number;
  virtualScrollLeft: number;
  maxScroll: number;
  returnStartScroll: number;
  returnDurationSec: number;
  lastTimestamp: number | null;
  currentEdge: MarqueeEdge | null;
}

interface ActiveTooltipSession {
  readonly kind: 'tooltip';
  readonly element: HTMLElement;
  readonly host: HTMLElement;
  readonly source: TriggerSource;
  readonly suppressedNodes: HTMLElement[];
  readonly tooltipEl: HTMLDivElement;
}

type ActiveSession = ActiveMarqueeSession | ActiveTooltipSession;

function toHtmlElement(node: EventTarget | Node | null): HTMLElement | null {
  if (!node || typeof node !== 'object') return null;
  if ('nodeType' in node) {
    let cur: Node | null = node as Node;
    while (cur) {
      if (cur.nodeType === 1 && cur instanceof HTMLElement) {
        return cur;
      }
      cur = cur.parentNode;
    }
  }
  return null;
}

function isExcluded(el: HTMLElement): boolean {
  return Boolean(el.closest(EXCLUDE_SELECTOR));
}

function findInteractiveHost(el: HTMLElement): HTMLElement | null {
  const host = el.closest<HTMLElement>(INTERACTIVE_HOST_SELECTOR);
  if (!host) return null;
  if (host.classList.contains('fui-Dropdown__button')) {
    const wrapper = host.closest<HTMLElement>(FLUENT_SELECT_WRAPPER_SELECTOR);
    if (wrapper) return wrapper;
  }
  return host;
}

function isTransparentColor(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (!v || v === 'transparent' || v === 'none') return true;
  if (/^rgba?\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(v)) return true;
  if (/^rgba?\([^)]*\/\s*0(?:\.0+)?%?\s*\)$/.test(v)) return true;
  return false;
}

function hasOwnPaintedBox(style: CSSStyleDeclaration): boolean {
  if (!isTransparentColor(style.backgroundColor)) return true;
  if (style.backgroundImage && style.backgroundImage !== 'none') return true;
  const blw = parseFloat(style.borderLeftWidth || '0');
  const brw = parseFloat(style.borderRightWidth || '0');
  if (blw > 0 && style.borderLeftStyle !== 'none' && !isTransparentColor(style.borderLeftColor)) {
    return true;
  }
  if (brw > 0 && style.borderRightStyle !== 'none' && !isTransparentColor(style.borderRightColor)) {
    return true;
  }
  return false;
}

function isSingleLineEllipsis(el: HTMLElement, win: Window): CSSStyleDeclaration | null {
  if (!el.isConnected || isExcluded(el)) return null;
  const style = win.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return null;
  if (style.whiteSpace !== 'nowrap') return null;
  const overflowX = style.overflowX || style.overflow;
  if (overflowX !== 'hidden') return null;
  if (!style.textOverflow || !style.textOverflow.includes('ellipsis')) return null;
  const lineClamp = style.getPropertyValue('-webkit-line-clamp').trim();
  if (lineClamp && lineClamp !== 'none' && lineClamp !== '0' && lineClamp !== '1') {
    return null;
  }
  return style;
}

function isOverflowing(el: HTMLElement): boolean {
  return el.scrollWidth - el.clientWidth >= MARQUEE_OVERFLOW_THRESHOLD_PX;
}

function isSafePureTextLeaf(el: HTMLElement, style: CSSStyleDeclaration): boolean {
  if (el.childElementCount === 0) return true;
  if (/^(?:inline-)?(?:flex|grid)$/.test(style.display)) return false;
  if (el.querySelector(NON_TEXT_CHILD_SELECTOR) !== null) return false;
  return true;
}

function collectVisibleText(node: Node, chunks: string[]): void {
  if (node.nodeType === 3) {
    if (node.nodeValue) chunks.push(node.nodeValue);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === 'svg' || tag === 'style' || tag === 'script') return;
  if (el.getAttribute('aria-hidden') === 'true') return;
  for (let child = el.firstChild; child; child = child.nextSibling) {
    collectVisibleText(child, chunks);
  }
}

function extractReadableText(el: HTMLElement): string {
  if (el.childElementCount === 0) {
    return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
  const chunks: string[] = [];
  collectVisibleText(el, chunks);
  return chunks.join('').replace(/\s+/g, ' ').trim();
}

function hasActiveTextSelection(win: Window): boolean {
  try {
    const sel = win.getSelection?.();
    if (!sel) return false;
    if (sel.isCollapsed === true) return false;
    return sel.toString().trim().length > 0;
  } catch {
    return false;
  }
}

function isKeyboardFocusVisible(el: HTMLElement, lastInputWasKeyboard: boolean): boolean {
  if (
    el.hasAttribute('data-fui-focus-visible') ||
    el.hasAttribute('data-activedescendant-focusvisible')
  ) {
    return true;
  }
  try {
    if (el.matches(':focus-visible')) return true;
  } catch {
    // Some jsdom versions reject :focus-visible; fall back to recent keyboard input.
  }
  return lastInputWasKeyboard;
}

function resolveCandidateFromLeaf(
  el: HTMLElement,
  host: HTMLElement,
  win: Window,
): ResolvedTarget | null {
  const style = isSingleLineEllipsis(el, win);
  if (!style) return null;
  if (!isOverflowing(el)) return null;
  const text = extractReadableText(el);
  if (!text) return null;

  if (isSafePureTextLeaf(el, style)) {
    return {
      kind: 'marquee',
      element: el,
      host,
      text,
      useEdgeMask: !hasOwnPaintedBox(style),
    };
  }
  return {
    kind: 'tooltip',
    element: el,
    host,
    text,
    useEdgeMask: false,
  };
}

function findBestLeafInsideHost(host: HTMLElement, win: Window): ResolvedTarget | null {
  // 1. Check known text leaf slots first (e.g. .atlas-row__title, .closure-select__value,
  //    .closure-option__text, .fui-MenuItem__content, .fui-Tab__content, .closure-panel-row__label).
  const preferred = host.querySelectorAll<HTMLElement>(PREFERRED_TEXT_LEAF_SELECTOR);
  for (let i = 0; i < preferred.length; i++) {
    const leaf = preferred[i];
    if (isExcluded(leaf)) continue;
    const hit = resolveCandidateFromLeaf(leaf, host, win);
    if (hit && hit.kind === 'marquee') return hit;
  }

  // 2. Fallback scan inside host for any safe pure-text single-line ellipsis leaf.
  const descendants = host.querySelectorAll<HTMLElement>('*');
  const limit = Math.min(descendants.length, MAX_DESCENDANT_SCAN);
  for (let i = 0; i < limit; i++) {
    const child = descendants[i];
    if (child.matches(NON_TEXT_CHILD_SELECTOR) || isExcluded(child)) continue;
    const hit = resolveCandidateFromLeaf(child, host, win);
    if (hit && hit.kind === 'marquee') return hit;
  }

  // 3. Finally check the host itself (pure text button scrolls; mixed icon+text button falls back to tooltip).
  return resolveCandidateFromLeaf(host, host, win);
}

function resolveEllipsisTarget(triggerEl: HTMLElement, win: Window): ResolvedTarget | null {
  if (!triggerEl.isConnected || isExcluded(triggerEl)) return null;

  const interactiveHost = findInteractiveHost(triggerEl);

  // Step 1: Walk upward from triggerEl looking for a direct single-line ellipsis leaf.
  let cur: HTMLElement | null = triggerEl;
  let mixedFallback: ResolvedTarget | null = null;
  while (
    cur &&
    cur !== triggerEl.ownerDocument.body &&
    cur !== triggerEl.ownerDocument.documentElement
  ) {
    if (isExcluded(cur)) return null;
    const style = isSingleLineEllipsis(cur, win);
    if (style && isOverflowing(cur)) {
      const text = extractReadableText(cur);
      if (text) {
        const host = interactiveHost && interactiveHost.contains(cur) ? interactiveHost : cur;
        if (isSafePureTextLeaf(cur, style)) {
          return {
            kind: 'marquee',
            element: cur,
            host,
            text,
            useEdgeMask: !hasOwnPaintedBox(style),
          };
        }
        // Mixed container (contains icon/control children alongside text):
        // check whether a safe pure-text leaf exists inside it before falling back to tooltip.
        const inner = findBestLeafInsideHost(cur, win);
        if (inner && inner.kind === 'marquee') {
          return { ...inner, host };
        }
        if (!mixedFallback) {
          mixedFallback = {
            kind: 'tooltip',
            element: cur,
            host,
            text,
            useEdgeMask: false,
          };
        }
      }
    }
    if (cur === interactiveHost) break;
    cur = cur.parentElement;
  }

  // Step 2: If hovered an icon, button padding, or interactive container, locate the primary
  // overflowing pure-text leaf inside that interactive host.
  if (interactiveHost && !isExcluded(interactiveHost)) {
    const fromHost = findBestLeafInsideHost(interactiveHost, win);
    if (fromHost) return fromHost;
  }

  return mixedFallback;
}

class HoverEllipsisController {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly suppressedTitles = new WeakMap<HTMLElement, string>();
  private pending: PendingTrigger | null = null;
  private active: ActiveSession | null = null;
  private lastInputWasKeyboard = false;
  private destroyed = false;

  constructor(doc: Document) {
    this.doc = doc;
    this.win = doc.defaultView ?? window;
    this.bindEvents();
  }

  private bindEvents(): void {
    this.doc.addEventListener('pointerover', this.onPointerOver, true);
    this.doc.addEventListener('pointerout', this.onPointerOut, true);
    this.doc.addEventListener('pointerdown', this.onPointerDown, true);
    this.doc.addEventListener('wheel', this.onWheel, { capture: true, passive: true });
    this.doc.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    this.doc.addEventListener('focusin', this.onFocusIn, true);
    this.doc.addEventListener('focusout', this.onFocusOut, true);
    this.doc.addEventListener('keydown', this.onKeyDown, true);
    this.doc.addEventListener('selectionchange', this.onSelectionChange);
    this.doc.addEventListener('visibilitychange', this.onVisibilityChange);
    this.win.addEventListener('blur', this.onWindowBlur);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelPending();
    this.stopActive();
    this.doc.removeEventListener('pointerover', this.onPointerOver, true);
    this.doc.removeEventListener('pointerout', this.onPointerOut, true);
    this.doc.removeEventListener('pointerdown', this.onPointerDown, true);
    this.doc.removeEventListener('wheel', this.onWheel, true);
    this.doc.removeEventListener('scroll', this.onScroll, true);
    this.doc.removeEventListener('focusin', this.onFocusIn, true);
    this.doc.removeEventListener('focusout', this.onFocusOut, true);
    this.doc.removeEventListener('keydown', this.onKeyDown, true);
    this.doc.removeEventListener('selectionchange', this.onSelectionChange);
    this.doc.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.win.removeEventListener('blur', this.onWindowBlur);
  }

  private cancelPending(): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timerId);
    this.pending = null;
  }

  private restoreSuppressedTitles(nodes: HTMLElement[]): void {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const saved = this.suppressedTitles.get(node);
      if (saved !== undefined) {
        this.suppressedTitles.delete(node);
        if (!node.hasAttribute('title')) {
          node.setAttribute('title', saved);
        }
      }
    }
  }

  private suppressDuplicateTitles(
    element: HTMLElement,
    host: HTMLElement,
    text: string,
  ): HTMLElement[] {
    const normalizedTarget = text.trim();
    if (!normalizedTarget) return [];
    const suppressed: HTMLElement[] = [];

    const trySuppress = (node: HTMLElement) => {
      if (this.suppressedTitles.has(node)) return;
      const rawTitle = node.getAttribute('title');
      if (rawTitle === null) return;
      const trimmedTitle = rawTitle.trim();
      if (!trimmedTitle) return;
      if (trimmedTitle === normalizedTarget || trimmedTitle.includes(normalizedTarget)) {
        this.suppressedTitles.set(node, rawTitle);
        node.removeAttribute('title');
        suppressed.push(node);
      }
    };

    let cur: HTMLElement | null = element;
    while (cur && cur !== this.doc.body && cur !== this.doc.documentElement) {
      trySuppress(cur);
      if (cur === host) break;
      cur = cur.parentElement;
    }
    if (host !== element) {
      trySuppress(host);
    }
    const selectWrapper = host.closest<HTMLElement>(FLUENT_SELECT_WRAPPER_SELECTOR);
    if (selectWrapper && selectWrapper !== host) {
      trySuppress(selectWrapper);
    }

    return suppressed;
  }

  private stopActive(): void {
    const session = this.active;
    if (!session) return;
    this.active = null;

    if (session.kind === 'marquee') {
      if (session.rafId !== null) {
        this.win.cancelAnimationFrame(session.rafId);
        session.rafId = null;
      }
      session.element.scrollLeft = 0;
      session.element.classList.remove(MARQUEE_ACTIVE_CLASS);
      session.element.removeAttribute(MARQUEE_EDGE_ATTR);
    } else {
      session.tooltipEl.remove();
    }

    this.restoreSuppressedTitles(session.suppressedNodes);
  }

  private schedule(triggerEl: HTMLElement, source: TriggerSource): void {
    if (this.destroyed) return;
    if (isExcluded(triggerEl)) {
      this.cancelPending();
      this.stopActive();
      return;
    }
    if (hasActiveTextSelection(this.win)) {
      this.cancelPending();
      this.stopActive();
      return;
    }

    const host = findInteractiveHost(triggerEl);

    // Keep an already-running session uninterrupted when moving within the same host/element.
    if (this.active && this.active.source === source) {
      if (
        triggerEl === this.active.element ||
        this.active.element.contains(triggerEl) ||
        (host !== null &&
          host === this.active.host &&
          !this.isDistinctPreferredLeaf(triggerEl, this.active.element))
      ) {
        return;
      }
      this.stopActive();
    } else if (this.active) {
      this.stopActive();
    }

    // Keep an existing dwell timer if moving between icon/padding/text inside the same interactive host.
    if (this.pending && this.pending.source === source) {
      if (
        this.pending.triggerEl === triggerEl ||
        (host !== null &&
          host === this.pending.host &&
          !this.isDistinctPreferredLeaf(triggerEl, this.pending.triggerEl))
      ) {
        this.pending.triggerEl = triggerEl;
        return;
      }
    }

    this.cancelPending();

    const timerId = setTimeout(() => {
      const currentPending = this.pending;
      if (!currentPending || currentPending.timerId !== timerId) return;
      this.pending = null;
      this.activateFromTrigger(currentPending.triggerEl, currentPending.source);
    }, MARQUEE_HOVER_DELAY_MS);

    this.pending = {
      triggerEl,
      host,
      source,
      timerId,
    };
  }

  private isDistinctPreferredLeaf(candidate: HTMLElement, current: HTMLElement): boolean {
    if (candidate === current || current.contains(candidate)) return false;
    return candidate.matches(PREFERRED_TEXT_LEAF_SELECTOR);
  }

  private activateFromTrigger(triggerEl: HTMLElement, source: TriggerSource): void {
    if (this.destroyed || !triggerEl.isConnected) return;
    if (hasActiveTextSelection(this.win)) return;

    const resolved = resolveEllipsisTarget(triggerEl, this.win);
    if (!resolved) return;

    this.stopActive();

    if (isReducedMotion() || resolved.kind === 'tooltip') {
      this.startTooltip(resolved, source);
      return;
    }
    this.startMarquee(resolved, source);
  }

  private setEdge(session: ActiveMarqueeSession, edge: MarqueeEdge): void {
    if (!session.useEdgeMask) return;
    if (session.currentEdge === edge) return;
    session.currentEdge = edge;
    session.element.setAttribute(MARQUEE_EDGE_ATTR, edge);
  }

  private computeEdge(scrollLeft: number, maxScroll: number): MarqueeEdge {
    if (scrollLeft <= 1) return 'right';
    if (scrollLeft >= maxScroll - 1) return 'left';
    return 'both';
  }

  private startMarquee(target: ResolvedTarget, source: TriggerSource): void {
    const maxScroll = target.element.scrollWidth - target.element.clientWidth;
    if (maxScroll < MARQUEE_OVERFLOW_THRESHOLD_PX) return;

    const suppressedNodes = this.suppressDuplicateTitles(target.element, target.host, target.text);
    target.element.classList.add(MARQUEE_ACTIVE_CLASS);
    target.element.scrollLeft = 0;

    const session: ActiveMarqueeSession = {
      kind: 'marquee',
      element: target.element,
      host: target.host,
      source,
      useEdgeMask: target.useEdgeMask,
      suppressedNodes,
      rafId: null,
      phase: 'forward',
      phaseElapsedMs: 0,
      virtualScrollLeft: 0,
      maxScroll,
      returnStartScroll: maxScroll,
      returnDurationSec: Math.min(
        MAX_RETURN_DURATION_SEC,
        Math.max(MIN_RETURN_DURATION_SEC, maxScroll / RETURN_SPEED_PX_PER_SEC),
      ),
      lastTimestamp: null,
      currentEdge: null,
    };

    this.setEdge(session, 'right');
    this.active = session;

    const step = (timestamp: number) => {
      if (this.destroyed || this.active !== session) return;
      if (!session.element.isConnected || hasActiveTextSelection(this.win) || isReducedMotion()) {
        this.stopActive();
        return;
      }

      if (session.lastTimestamp === null) {
        session.lastTimestamp = timestamp;
        session.rafId = this.win.requestAnimationFrame(step);
        return;
      }

      const rawDtMs = Math.max(0, timestamp - session.lastTimestamp);
      const dtMs = Math.min(100, rawDtMs);
      const dtSec = dtMs / 1000;
      session.lastTimestamp = timestamp;

      if (session.phase === 'forward') {
        session.virtualScrollLeft += MARQUEE_SCROLL_SPEED_PX_PER_SEC * dtSec;
        if (session.virtualScrollLeft >= session.maxScroll) {
          session.virtualScrollLeft = session.maxScroll;
          session.phase = 'pause-end';
          session.phaseElapsedMs = 0;
        }
        session.element.scrollLeft = session.virtualScrollLeft;
        this.setEdge(session, this.computeEdge(session.virtualScrollLeft, session.maxScroll));
      } else if (session.phase === 'pause-end') {
        session.phaseElapsedMs += dtMs;
        if (session.phaseElapsedMs >= MARQUEE_END_PAUSE_MS) {
          session.phase = 'backward';
          session.phaseElapsedMs = 0;
          session.returnStartScroll = session.virtualScrollLeft;
          session.returnDurationSec = Math.min(
            MAX_RETURN_DURATION_SEC,
            Math.max(MIN_RETURN_DURATION_SEC, session.returnStartScroll / RETURN_SPEED_PX_PER_SEC),
          );
        }
      } else if (session.phase === 'backward') {
        session.phaseElapsedMs += dtMs;
        const progress = Math.min(1, session.phaseElapsedMs / (session.returnDurationSec * 1000));
        // Smooth cosine ease-in-out return to start
        const eased = 0.5 - 0.5 * Math.cos(Math.PI * progress);
        session.virtualScrollLeft = session.returnStartScroll * (1 - eased);
        if (progress >= 1 || session.virtualScrollLeft <= 0.25) {
          session.virtualScrollLeft = 0;
          session.phase = 'pause-start';
          session.phaseElapsedMs = 0;
        }
        session.element.scrollLeft = session.virtualScrollLeft;
        this.setEdge(session, this.computeEdge(session.virtualScrollLeft, session.maxScroll));
      } else {
        session.phaseElapsedMs += dtMs;
        if (session.phaseElapsedMs >= MARQUEE_START_PAUSE_MS) {
          const freshMax = session.element.scrollWidth - session.element.clientWidth;
          if (freshMax < MARQUEE_OVERFLOW_THRESHOLD_PX) {
            this.stopActive();
            return;
          }
          session.maxScroll = freshMax;
          session.phase = 'forward';
          session.phaseElapsedMs = 0;
        }
      }

      session.rafId = this.win.requestAnimationFrame(step);
    };

    session.rafId = this.win.requestAnimationFrame(step);
  }

  private startTooltip(target: ResolvedTarget, source: TriggerSource): void {
    const body = this.doc.body;
    if (!body) return;

    const suppressedNodes = this.suppressDuplicateTitles(target.element, target.host, target.text);
    const tooltipEl = this.doc.createElement('div');
    tooltipEl.className = 'closure-marquee-tooltip closure-acrylic closure-tooltip';
    tooltipEl.setAttribute('role', 'tooltip');
    tooltipEl.setAttribute(MARQUEE_TOOLTIP_ATTR, 'true');
    tooltipEl.textContent = target.text;
    tooltipEl.style.visibility = 'hidden';
    tooltipEl.style.left = '0px';
    tooltipEl.style.top = '0px';
    body.appendChild(tooltipEl);

    const anchorRect = target.element.getBoundingClientRect();
    const tipRect = tooltipEl.getBoundingClientRect();
    const vw = this.win.innerWidth || this.doc.documentElement.clientWidth || 1280;
    const vh = this.win.innerHeight || this.doc.documentElement.clientHeight || 800;

    const maxLeft = Math.max(TOOLTIP_EDGE_MARGIN_PX, vw - tipRect.width - TOOLTIP_EDGE_MARGIN_PX);
    const left = Math.min(maxLeft, Math.max(TOOLTIP_EDGE_MARGIN_PX, anchorRect.left));

    const aboveTop = anchorRect.top - tipRect.height - TOOLTIP_GAP_PX;
    let top: number;
    if (aboveTop >= TOOLTIP_EDGE_MARGIN_PX) {
      top = aboveTop;
      tooltipEl.dataset.placement = 'top';
    } else {
      const belowTop = anchorRect.bottom + TOOLTIP_GAP_PX;
      const maxTop = Math.max(TOOLTIP_EDGE_MARGIN_PX, vh - tipRect.height - TOOLTIP_EDGE_MARGIN_PX);
      top = Math.min(maxTop, Math.max(TOOLTIP_EDGE_MARGIN_PX, belowTop));
      tooltipEl.dataset.placement = 'bottom';
    }

    tooltipEl.style.left = `${Math.round(left)}px`;
    tooltipEl.style.top = `${Math.round(top)}px`;
    tooltipEl.style.visibility = '';

    this.active = {
      kind: 'tooltip',
      element: target.element,
      host: target.host,
      source,
      suppressedNodes,
      tooltipEl,
    };
  }

  private readonly onPointerOver = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    const targetEl = toHtmlElement(event.target);
    if (!targetEl) return;
    this.schedule(targetEl, 'pointer');
  };

  private readonly onPointerOut = (event: PointerEvent): void => {
    const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;

    if (this.pending && this.pending.source === 'pointer') {
      const keepPending =
        related !== null &&
        ((this.pending.host !== null && this.pending.host.contains(related)) ||
          (this.pending.host === null && this.pending.triggerEl.contains(related)));
      if (!keepPending) {
        this.cancelPending();
      }
    }

    if (this.active && this.active.source === 'pointer') {
      const keepActive = related !== null && this.active.host.contains(related);
      if (!keepActive) {
        this.stopActive();
      }
    }
  };

  private readonly onPointerDown = (): void => {
    this.lastInputWasKeyboard = false;
    this.cancelPending();
    this.stopActive();
  };

  private readonly onWheel = (): void => {
    this.cancelPending();
    this.stopActive();
  };

  private readonly onScroll = (event: Event): void => {
    const scrollSource = event.target;
    if (this.active && scrollSource === this.active.element) {
      // Ignore scroll events emitted by our own rAF `scrollLeft` updates.
      return;
    }
    if (
      this.active &&
      (scrollSource === this.doc ||
        (scrollSource instanceof Node && scrollSource.contains(this.active.element)))
    ) {
      this.cancelPending();
      this.stopActive();
    }
  };

  private readonly onFocusIn = (event: FocusEvent): void => {
    const targetEl = toHtmlElement(event.target);
    if (!targetEl) return;
    if (isExcluded(targetEl)) {
      this.cancelPending();
      this.stopActive();
      return;
    }
    if (!isKeyboardFocusVisible(targetEl, this.lastInputWasKeyboard)) return;
    this.schedule(targetEl, 'focus');
  };

  private readonly onFocusOut = (event: FocusEvent): void => {
    const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;

    if (this.pending && this.pending.source === 'focus') {
      const keepPending =
        related !== null &&
        ((this.pending.host !== null && this.pending.host.contains(related)) ||
          (this.pending.host === null && this.pending.triggerEl.contains(related)));
      if (!keepPending) {
        this.cancelPending();
      }
    }

    if (this.active && this.active.source === 'focus') {
      const keepActive = related !== null && this.active.host.contains(related);
      if (!keepActive) {
        this.stopActive();
      }
    }
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      this.cancelPending();
      this.stopActive();
      return;
    }
    if (NAVIGATION_KEYS.has(event.key)) {
      this.lastInputWasKeyboard = true;
    }
  };

  private readonly onSelectionChange = (): void => {
    if (hasActiveTextSelection(this.win)) {
      this.cancelPending();
      this.stopActive();
    }
  };

  private readonly onVisibilityChange = (): void => {
    if (this.doc.visibilityState === 'hidden') {
      this.cancelPending();
      this.stopActive();
    }
  };

  private readonly onWindowBlur = (): void => {
    this.cancelPending();
    this.stopActive();
  };
}

interface MountedRecord {
  count: number;
  controller: HoverEllipsisController;
}

const mountedByDocument = new WeakMap<Document, MountedRecord>();

/**
 * Installs the singleton delegated hover/focus ellipsis scroll controller on `doc`.
 * Reference-counted per `Document` so StrictMode double-mounts or nested providers
 * share one listener set and cleanly tear down on final unmount.
 */
export function installHoverEllipsisScroll(doc?: Document): () => void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) return () => {};

  let record = mountedByDocument.get(targetDoc);
  if (!record) {
    record = {
      count: 0,
      controller: new HoverEllipsisController(targetDoc),
    };
    mountedByDocument.set(targetDoc, record);
  }
  record.count += 1;

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = mountedByDocument.get(targetDoc);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      mountedByDocument.delete(targetDoc);
      current.controller.destroy();
    }
  };
}
