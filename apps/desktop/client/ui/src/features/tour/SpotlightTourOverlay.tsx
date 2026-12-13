import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useModalStackRegistration, useModalStackStore } from '../../shared/store/modalStackStore';
import {
  TOUR_STEPS,
  TOUR_STEP_I18N_KEY_MAP,
  getTourCopy,
  type TourPlacementSide,
  type TourStepDefinition,
} from './tourSteps';
import { isSandboxShowcaseProject, useTourStore } from './tourStore';
import './SpotlightTourOverlay.css';

export interface CutoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PopoverPosition {
  mode: 'anchored' | 'centered';
  left?: number;
  top?: number;
  side: TourPlacementSide;
}

export interface InspectorBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const VIEWPORT_MARGIN = 12;
const SPOTLIGHT_TOUR_MODAL_ID = 'spotlight-tour-overlay';
const POPOVER_GAP = 14;
const DEFAULT_POPOVER_WIDTH = 368;
const DEFAULT_POPOVER_HEIGHT = 248;
const RIGHT_INSPECTOR_SELECTOR =
  '[data-scene-detail], .scene-detail-pane, .closure-detail-pane, [class*="detail-pane"]';
const STRUCTURE_CH4_ANCHOR_SELECTOR =
  '[data-tour-target="tour-structure-ch4-anchor"], [data-tour-target="tour-structure-ch04-node"], [data-node-id="node-ch04-belltower"]';

function isElementVisiblyMounted(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden || el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return true;
}

function safeScrollIntoView(el: HTMLElement | null): void {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    el.scrollIntoView({
      behavior: 'instant' as ScrollBehavior,
      block: 'nearest',
      inline: 'center',
    });
  } catch {
    el.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
}

function findStepTargetElement(step: TourStepDefinition): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  for (const selector of step.selectors) {
    const candidates = document.querySelectorAll(selector);
    for (const candidate of candidates) {
      if (!isElementVisiblyMounted(candidate)) continue;
      const rect = candidate.getBoundingClientRect();
      if (rect.width > 4 && rect.height > 4) {
        return candidate;
      }
    }
  }
  return null;
}

function scrollStepTargetIntoView(step: TourStepDefinition): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const target = findStepTargetElement(step);
  if (target) {
    safeScrollIntoView(target);
  }
  if (step.id === 'structure-cockpit' || step.activePage === 'structure') {
    const scopeRoot = target ?? document;
    const ch4Anchor =
      scopeRoot.querySelector(STRUCTURE_CH4_ANCHOR_SELECTOR) ??
      document.querySelector(STRUCTURE_CH4_ANCHOR_SELECTOR);
    if (ch4Anchor && isElementVisiblyMounted(ch4Anchor)) {
      safeScrollIntoView(ch4Anchor);
    }
  }
  return target;
}

export function findOpenRightInspectorRect(
  target: HTMLElement | null,
  vw: number,
  vh: number,
): InspectorBounds | null {
  if (typeof document === 'undefined' || vw <= 0 || vh <= 0) return null;
  const candidates = document.querySelectorAll(RIGHT_INSPECTOR_SELECTOR);
  let chosen: InspectorBounds | null = null;
  const minRightDockLeft = Math.min(200, vw * 0.25);

  for (const candidate of candidates) {
    if (!isElementVisiblyMounted(candidate)) continue;
    if (target && (candidate.contains(target) || target.contains(candidate))) continue;
    const rect = candidate.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 80) continue;
    if (rect.left < minRightDockLeft || rect.left >= vw - 32) continue;
    if (rect.right < vw - 120) continue;
    if (!chosen || rect.left < chosen.left) {
      chosen = {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    }
  }
  return chosen;
}

function isScrollOrClipAncestor(el: HTMLElement): boolean {
  if (
    el.matches(
      '.structure-main, .structure-page, .workspace-panel-content, [data-tour-scroll-viewport]',
    )
  ) {
    return true;
  }
  const style = window.getComputedStyle(el);
  const clipValues = new Set(['auto', 'scroll', 'hidden', 'clip']);
  return clipValues.has(style.overflowX) || clipValues.has(style.overflowY);
}

export function computeCutoutBox(
  target: HTMLElement | null,
  padding: number,
  vw: number,
  vh: number,
  rightInspector: InspectorBounds | null = null,
): CutoutBox | null {
  if (!target || vw <= 0 || vh <= 0) return null;
  const raw = target.getBoundingClientRect();
  if (raw.width <= 4 || raw.height <= 4) return null;

  let clipLeft = 4;
  let clipTop = 4;
  let clipRight = vw - 4;
  let clipBottom = vh - 4;

  let ancestor = target.parentElement;
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    if (isScrollOrClipAncestor(ancestor)) {
      const ancRect = ancestor.getBoundingClientRect();
      if (ancRect.width > 16 && ancRect.height > 16) {
        clipLeft = Math.max(clipLeft, ancRect.left);
        clipTop = Math.max(clipTop, ancRect.top);
        clipRight = Math.min(clipRight, ancRect.right);
        clipBottom = Math.min(clipBottom, ancRect.bottom);
      }
    }
    ancestor = ancestor.parentElement;
  }

  if (rightInspector && !target.closest(RIGHT_INSPECTOR_SELECTOR)) {
    clipRight = Math.min(clipRight, rightInspector.left - 4);
  }

  if (
    !target.matches('.structure-main, .structure-page, [data-tour-target="tour-structure-cockpit"]')
  ) {
    const structureMain = target.closest<HTMLElement>('.structure-main');
    if (structureMain) {
      const pinRight = structureMain.querySelector('.structure-pin-right');
      if (pinRight && isElementVisiblyMounted(pinRight) && !pinRight.contains(target)) {
        const pinRect = pinRight.getBoundingClientRect();
        if (pinRect.width > 16 && pinRect.left > clipLeft + 120) {
          clipRight = Math.min(clipRight, pinRect.left - 4);
        }
      }
    }
  }

  const visibleLeft = Math.max(clipLeft, raw.left);
  const visibleTop = Math.max(clipTop, raw.top);
  const visibleRight = Math.min(clipRight, raw.right);
  const visibleBottom = Math.min(clipBottom, raw.bottom);
  const visibleWidth = visibleRight - visibleLeft;
  const visibleHeight = visibleBottom - visibleTop;

  // Anti-sliver guard: never highlight a squished / half-occluded edge sliver (e.g. "1 编排 0")
  const minHealthyWidth = Math.min(96, raw.width * 0.6);
  if (visibleWidth < Math.max(12, minHealthyWidth) || visibleHeight <= 8) {
    const fallbackContainer = target.closest<HTMLElement>(
      '[data-tour-target="tour-structure-cockpit"], .structure-main',
    );
    if (fallbackContainer && fallbackContainer !== target) {
      return computeCutoutBox(fallbackContainer, padding, vw, vh, rightInspector);
    }
    return null;
  }

  const maxRightWithPad = rightInspector ? Math.min(vw - 4, rightInspector.left - 4) : vw - 4;
  const left = Math.max(4, Math.max(clipLeft - padding, visibleLeft - padding));
  const top = Math.max(4, Math.max(clipTop - padding, visibleTop - padding));
  const right = Math.min(maxRightWithPad, Math.min(clipRight + padding, visibleRight + padding));
  const bottom = Math.min(vh - 4, Math.min(clipBottom + padding, visibleBottom + padding));
  if (right - left <= 8 || bottom - top <= 8) return null;

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  };
}

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, val));
}

function rectOverlapArea(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): number {
  const ox = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const oy = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  return ox * oy;
}

export function computePopoverPosition(
  cutout: CutoutBox | null,
  preferredSide: Exclude<TourPlacementSide, 'center'>,
  popW: number,
  popH: number,
  vw: number,
  vh: number,
  minTopBound = VIEWPORT_MARGIN,
  rightInspector: InspectorBounds | null = null,
  avoidRects: readonly InspectorBounds[] = [],
): PopoverPosition {
  if (!cutout || vw < 320 || vh < 260) {
    return { mode: 'centered', side: 'center' };
  }

  const effectiveMinTop = Math.max(VIEWPORT_MARGIN, minTopBound);
  const maxTop = Math.max(effectiveMinTop, vh - popH - VIEWPORT_MARGIN);
  const canvasRightLimit = rightInspector
    ? Math.max(VIEWPORT_MARGIN + 40, rightInspector.left - POPOVER_GAP)
    : vw - VIEWPORT_MARGIN;
  const maxLeft = Math.max(
    VIEWPORT_MARGIN,
    Math.min(vw - popW - VIEWPORT_MARGIN, canvasRightLimit - popW),
  );

  const totalAvoidOverlap = (lx: number, ty: number): number => {
    let sum = 0;
    for (const avoid of avoidRects) {
      sum += rectOverlapArea(lx, ty, popW, popH, avoid.left, avoid.top, avoid.width, avoid.height);
    }
    return sum;
  };

  const spaceTop = cutout.y - effectiveMinTop;
  const spaceBottom = vh - (cutout.y + cutout.height) - VIEWPORT_MARGIN;
  const spaceLeft = cutout.x - VIEWPORT_MARGIN;
  const spaceRight = canvasRightLimit - (cutout.x + cutout.width);

  const orderMap: Record<
    Exclude<TourPlacementSide, 'center'>,
    Array<Exclude<TourPlacementSide, 'center'>>
  > = {
    bottom: ['bottom', 'top', 'right', 'left'],
    top: ['top', 'bottom', 'right', 'left'],
    left: ['left', 'right', 'bottom', 'top'],
    right: ['right', 'left', 'bottom', 'top'],
  };

  const fitsSide = (side: Exclude<TourPlacementSide, 'center'>): boolean => {
    switch (side) {
      case 'bottom':
        return spaceBottom >= popH + POPOVER_GAP;
      case 'top':
        return spaceTop >= popH + POPOVER_GAP;
      case 'left':
        return spaceLeft >= popW + POPOVER_GAP;
      case 'right':
        return spaceRight >= popW + POPOVER_GAP;
    }
  };

  let chosen: Exclude<TourPlacementSide, 'center'> | null = null;
  for (const candidate of orderMap[preferredSide]) {
    if (fitsSide(candidate)) {
      chosen = candidate;
      break;
    }
  }

  // When spotlighted panel fills most of the workspace or right inspector is open,
  // pick a safe zone in the left/bottom-left canvas that NEVER covers the open right
  // DetailPane / SceneDetailPane and minimizes overlap with the cutout (and avoidRects).
  if (!chosen) {
    const safeLeftAnchor = clamp(
      cutout.x <= 140 ? cutout.x + 16 : VIEWPORT_MARGIN + 8,
      VIEWPORT_MARGIN,
      maxLeft,
    );
    const bottomDockTop = clamp(vh - popH - VIEWPORT_MARGIN - 12, effectiveMinTop, maxTop);
    const centerDockTop = clamp(
      Math.round((effectiveMinTop + maxTop) / 2),
      effectiveMinTop,
      maxTop,
    );
    const topDockTop = clamp(effectiveMinTop + 8, effectiveMinTop, maxTop);

    const candidates: Array<{
      left: number;
      top: number;
      side: Exclude<TourPlacementSide, 'center'>;
    }> =
      rightInspector || preferredSide === 'left'
        ? [
            { left: safeLeftAnchor, top: bottomDockTop, side: 'left' },
            { left: safeLeftAnchor, top: centerDockTop, side: 'left' },
            { left: safeLeftAnchor, top: topDockTop, side: 'left' },
            { left: maxLeft, top: bottomDockTop, side: 'bottom' },
          ]
        : [
            {
              left: clamp(maxLeft - 8, VIEWPORT_MARGIN, maxLeft),
              top: bottomDockTop,
              side: preferredSide,
            },
            {
              left: clamp(maxLeft - 8, VIEWPORT_MARGIN, maxLeft),
              top: topDockTop,
              side: preferredSide,
            },
            { left: safeLeftAnchor, top: bottomDockTop, side: preferredSide },
            { left: safeLeftAnchor, top: topDockTop, side: preferredSide },
          ];

    let best = candidates[0];
    let bestScore = Infinity;
    for (const cand of candidates) {
      const cutoutOverlap = rectOverlapArea(
        cand.left,
        cand.top,
        popW,
        popH,
        cutout.x,
        cutout.y,
        cutout.width,
        cutout.height,
      );
      const score = cutoutOverlap + totalAvoidOverlap(cand.left, cand.top) * 2;
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }

    return {
      mode: 'anchored',
      left: Math.round(best.left),
      top: Math.round(best.top),
      side: best.side,
    };
  }

  let left = VIEWPORT_MARGIN;
  let top = effectiveMinTop;

  if (chosen === 'bottom') {
    left = cutout.x + cutout.width / 2 - popW / 2;
    top = cutout.y + cutout.height + POPOVER_GAP;
  } else if (chosen === 'top') {
    left = cutout.x + cutout.width / 2 - popW / 2;
    top = cutout.y - popH - POPOVER_GAP;
  } else if (chosen === 'left') {
    left = cutout.x - popW - POPOVER_GAP;
    top = cutout.y + Math.min(32, Math.max(0, (cutout.height - popH) / 2));
  } else {
    left = cutout.x + cutout.width + POPOVER_GAP;
    top = cutout.y + Math.min(32, Math.max(0, (cutout.height - popH) / 2));
  }

  const clampedLeft = clamp(left, VIEWPORT_MARGIN, maxLeft);
  const clampedTop = clamp(top, effectiveMinTop, maxTop);

  // M-P2-22: When avoidRects (e.g. Overview hero cover/title) are supplied and the
  // default centered position overlaps them, prefer a right-docked or bottom-right
  // anchor that keeps the book cover & title cleanly uncovered.
  if (avoidRects.length > 0 && totalAvoidOverlap(clampedLeft, clampedTop) > 0) {
    const rightAlignedLeft = clamp(cutout.x + cutout.width - popW, VIEWPORT_MARGIN, maxLeft);
    const altCandidates: Array<{
      left: number;
      top: number;
      side: Exclude<TourPlacementSide, 'center'>;
    }> = [
      { left: clampedLeft, top: clampedTop, side: chosen },
      { left: rightAlignedLeft, top: clampedTop, side: chosen },
      { left: maxLeft, top: clampedTop, side: chosen },
      { left: maxLeft, top: maxTop, side: 'bottom' },
    ];
    let bestAlt = altCandidates[0];
    let bestAltScore = Infinity;
    for (const cand of altCandidates) {
      const avoidArea = totalAvoidOverlap(cand.left, cand.top);
      const cutArea = rectOverlapArea(
        cand.left,
        cand.top,
        popW,
        popH,
        cutout.x,
        cutout.y,
        cutout.width,
        cutout.height,
      );
      const score = avoidArea * 4 + cutArea;
      if (score < bestAltScore) {
        bestAltScore = score;
        bestAlt = cand;
      }
    }
    return {
      mode: 'anchored',
      left: Math.round(bestAlt.left),
      top: Math.round(bestAlt.top),
      side: bestAlt.side,
    };
  }

  return {
    mode: 'anchored',
    left: Math.round(clampedLeft),
    top: Math.round(clampedTop),
    side: chosen,
  };
}

export function SpotlightTourOverlay() {
  const active = useTourStore((s) => s.active);
  const stepIndex = useTourStore((s) => s.stepIndex);
  const nextStep = useTourStore((s) => s.nextStep);
  const prevStep = useTourStore((s) => s.prevStep);
  const goToStep = useTourStore((s) => s.goToStep);
  const skipTour = useTourStore((s) => s.skipTour);
  const completeTourAndStay = useTourStore((s) => s.completeTourAndStay);
  const exitShowcaseAndCreateProject = useTourStore((s) => s.exitShowcaseAndCreateProject);
  const setAtlasOrGraphSubpage = useTourStore((s) => s.setAtlasOrGraphSubpage);

  const activePage = useAppStore((s) => s.activePage);
  const currentProject = useAppStore((s) => s.currentProject);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectDocumentHydrated = useAppStore((s) => s.projectDocumentHydrated);
  const inNonSandboxProject = currentProject !== null && !isSandboxShowcaseProject(currentProject);
  const effectiveActive = active && !inNonSandboxProject;
  useModalStackRegistration(SPOTLIGHT_TOUR_MODAL_ID, effectiveActive, 'onboarding', skipTour);

  const maskId = `spotlight-mask-${useId().replace(/:/g, '')}`;
  const popoverRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(() => ({
    vw: typeof window === 'undefined' ? 1280 : window.innerWidth,
    vh: typeof window === 'undefined' ? 800 : window.innerHeight,
  }));
  const [cutout, setCutout] = useState<CutoutBox | null>(null);
  const [bannerBox, setBannerBox] = useState<CutoutBox | null>(null);
  const [placement, setPlacement] = useState<PopoverPosition>({ mode: 'centered', side: 'center' });

  const step = TOUR_STEPS[stepIndex] ?? TOUR_STEPS[0];
  const isFinalStep = stepIndex === TOUR_STEPS.length - 1;
  const { t } = useI18n(resolvedLocale);
  const copy = getTourCopy(resolvedLocale);

  const measure = useCallback(() => {
    if (typeof window === 'undefined') return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    setViewport((prev) => (prev.vw === vw && prev.vh === vh ? prev : { vw, vh }));

    const bannerEl =
      typeof document !== 'undefined' ? document.querySelector('.showcase-sandbox-banner') : null;
    const nextBanner =
      bannerEl && isElementVisiblyMounted(bannerEl)
        ? (() => {
            const r = bannerEl.getBoundingClientRect();
            return r.width > 4 && r.height > 4
              ? {
                  x: Math.round(r.left),
                  y: Math.round(r.top),
                  width: Math.round(r.width),
                  height: Math.round(r.height),
                }
              : null;
          })()
        : null;
    setBannerBox((prev) => {
      if (!prev && !nextBanner) return null;
      if (
        prev &&
        nextBanner &&
        prev.x === nextBanner.x &&
        prev.y === nextBanner.y &&
        prev.width === nextBanner.width &&
        prev.height === nextBanner.height
      ) {
        return prev;
      }
      return nextBanner;
    });

    const currentStep = TOUR_STEPS[stepIndex] ?? TOUR_STEPS[0];
    const target = findStepTargetElement(currentStep);
    const rightInspector = findOpenRightInspectorRect(target, vw, vh);
    const nextCutout = computeCutoutBox(
      target,
      currentStep.cutoutPadding ?? 8,
      vw,
      vh,
      rightInspector,
    );
    setCutout((prev) => {
      if (!prev && !nextCutout) return null;
      if (
        prev &&
        nextCutout &&
        prev.x === nextCutout.x &&
        prev.y === nextCutout.y &&
        prev.width === nextCutout.width &&
        prev.height === nextCutout.height
      ) {
        return prev;
      }
      return nextCutout;
    });

    const popRect = popoverRef.current?.getBoundingClientRect();
    const popW =
      popRect && popRect.width > 40
        ? popRect.width
        : Math.min(DEFAULT_POPOVER_WIDTH, vw - VIEWPORT_MARGIN * 2);
    const popH = popRect && popRect.height > 40 ? popRect.height : DEFAULT_POPOVER_HEIGHT;
    const minTopBound = nextBanner ? nextBanner.y + nextBanner.height + 8 : VIEWPORT_MARGIN;
    const avoidRects: InspectorBounds[] = [];
    if (currentStep.id === 'overview-guardrails' && typeof document !== 'undefined') {
      const heroEl = document.querySelector('.overview-hero');
      if (heroEl && isElementVisiblyMounted(heroEl)) {
        const hr = heroEl.getBoundingClientRect();
        if (hr.width > 40 && hr.height > 40) {
          avoidRects.push({
            left: hr.left,
            top: hr.top,
            right: hr.right,
            bottom: hr.bottom,
            width: hr.width,
            height: hr.height,
          });
        }
      }
    }
    const nextPlacement = computePopoverPosition(
      nextCutout,
      currentStep.preferredSide,
      popW,
      popH,
      vw,
      vh,
      minTopBound,
      rightInspector,
      avoidRects,
    );
    setPlacement((prev) => {
      if (
        prev.mode === nextPlacement.mode &&
        prev.left === nextPlacement.left &&
        prev.top === nextPlacement.top &&
        prev.side === nextPlacement.side
      ) {
        return prev;
      }
      return nextPlacement;
    });
  }, [stepIndex]);

  useLayoutEffect(() => {
    if (!effectiveActive) return undefined;
    const currentStep = TOUR_STEPS[stepIndex] ?? TOUR_STEPS[0];
    scrollStepTargetIntoView(currentStep);
    measure();

    let rafId = 0;
    const scheduleMeasure = (shouldRecenter = false) => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (shouldRecenter) {
          scrollStepTargetIntoView(TOUR_STEPS[stepIndex] ?? TOUR_STEPS[0]);
        }
        measure();
      });
    };

    const handleResize = () => scheduleMeasure(true);
    const handleScrollOrMutate = () => scheduleMeasure(false);

    window.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleScrollOrMutate, true);

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handleResize) : null;
    if (resizeObserver && document.body) {
      resizeObserver.observe(document.body);
      const target = findStepTargetElement(currentStep);
      if (target) resizeObserver.observe(target);
    }

    const mutationObserver =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(handleScrollOrMutate) : null;
    if (mutationObserver && document.body) {
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden', 'class', 'data-tour-target', 'aria-hidden'],
      });
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleScrollOrMutate, true);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [effectiveActive, stepIndex, activePage, projectDocumentHydrated, measure]);

  // Re-center once async page children mount after route transitions
  useEffect(() => {
    if (!effectiveActive) return undefined;
    const timer = setTimeout(() => {
      scrollStepTargetIntoView(TOUR_STEPS[stepIndex] ?? TOUR_STEPS[0]);
      measure();
    }, 60);
    return () => clearTimeout(timer);
  }, [effectiveActive, stepIndex, activePage, projectDocumentHydrated, measure]);

  // Keyboard shortcuts: ArrowRight / ArrowLeft / Escape (modalStackStore top-only)
  useEffect(() => {
    if (!effectiveActive) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !useModalStackStore.getState().isTopModal(SPOTLIGHT_TOUR_MODAL_ID))
        return;
      if (e.key === 'Escape') {
        if (document.querySelector('[role="alertdialog"], [role="listbox"], [role="menu"]')) return;
        e.preventDefault();
        skipTour();
        return;
      }
      const targetTag = (e.target as HTMLElement | null)?.tagName;
      if (
        targetTag === 'INPUT' ||
        targetTag === 'TEXTAREA' ||
        targetTag === 'SELECT' ||
        (e.target as HTMLElement | null)?.isContentEditable
      )
        return;
      if (e.key === 'ArrowRight' && stepIndex < TOUR_STEPS.length - 1) {
        e.preventDefault();
        nextStep();
      } else if (e.key === 'ArrowLeft' && stepIndex > 0) {
        e.preventDefault();
        prevStep();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [effectiveActive, stepIndex, nextStep, prevStep, skipTour]);

  if (!effectiveActive) return null;

  const popoverStyle: CSSProperties | undefined =
    placement.mode === 'anchored'
      ? {
          left: `${placement.left ?? VIEWPORT_MARGIN}px`,
          top: `${placement.top ?? VIEWPORT_MARGIN}px`,
        }
      : undefined;

  return (
    <div
      className="spotlight-tour-root"
      data-testid="spotlight-tour-overlay"
      data-tour-step={step.id}
      data-tour-step-index={stepIndex}
    >
      {/* Full-viewport SVG <mask> backdrop: spotlight hole stays visually bright & pointer-transparent */}
      <svg
        className="spotlight-tour-svg"
        width={viewport.vw}
        height={viewport.vh}
        viewBox={`0 0 ${viewport.vw} ${viewport.vh}`}
        aria-hidden="true"
      >
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width={viewport.vw} height={viewport.vh} fill="#ffffff" />
            {bannerBox && (
              <rect
                x={bannerBox.x}
                y={bannerBox.y}
                width={bannerBox.width}
                height={bannerBox.height}
                fill="#000000"
                data-testid="spotlight-banner-hole"
              />
            )}
            {cutout && (
              <rect
                x={cutout.x}
                y={cutout.y}
                width={cutout.width}
                height={cutout.height}
                rx="10"
                ry="10"
                fill="#000000"
                data-testid="spotlight-cutout-hole"
              />
            )}
          </mask>
        </defs>
        <rect
          className="spotlight-tour-backdrop"
          x="0"
          y="0"
          width={viewport.vw}
          height={viewport.vh}
          mask={`url(#${maskId})`}
        />
        {cutout && (
          <rect
            className="spotlight-tour-ring closure-spotlight-tour-ring"
            x={cutout.x}
            y={cutout.y}
            width={cutout.width}
            height={cutout.height}
            rx="10"
            ry="10"
          />
        )}
      </svg>

      {/* Surround hit-shields block stray outside clicks while leaving the cutout and ShowcaseSandboxBanner interactive */}
      {cutout ? (
        <>
          {bannerBox && bannerBox.y > 0 ? (
            <div
              className="spotlight-tour-blocker"
              data-blocker="top-above-banner"
              style={{ left: 0, top: 0, width: viewport.vw, height: Math.max(0, bannerBox.y) }}
            />
          ) : null}
          <div
            className="spotlight-tour-blocker"
            data-blocker="top"
            style={{
              left: 0,
              top: bannerBox ? bannerBox.y + bannerBox.height : 0,
              width: viewport.vw,
              height: Math.max(0, cutout.y - (bannerBox ? bannerBox.y + bannerBox.height : 0)),
            }}
          />
          <div
            className="spotlight-tour-blocker"
            data-blocker="bottom"
            style={{
              left: 0,
              top: cutout.y + cutout.height,
              width: viewport.vw,
              height: Math.max(0, viewport.vh - (cutout.y + cutout.height)),
            }}
          />
          <div
            className="spotlight-tour-blocker"
            data-blocker="left"
            style={{ left: 0, top: cutout.y, width: Math.max(0, cutout.x), height: cutout.height }}
          />
          <div
            className="spotlight-tour-blocker"
            data-blocker="right"
            style={{
              left: cutout.x + cutout.width,
              top: cutout.y,
              width: Math.max(0, viewport.vw - (cutout.x + cutout.width)),
              height: cutout.height,
            }}
          />
        </>
      ) : null}

      {/* Following Coachmark Card */}
      <section
        ref={popoverRef}
        role="dialog"
        aria-modal="false"
        aria-label={copy.dialogAriaLabel}
        data-testid="spotlight-coachmark"
        data-placement={placement.side}
        className={`spotlight-tour-popover${placement.mode === 'centered' ? ' spotlight-tour-popover--centered' : ''}`}
        style={popoverStyle}
      >
        <div className="spotlight-tour-popover__top">
          <span className="spotlight-tour-popover__badge">
            {copy.stepCounter(stepIndex + 1, TOUR_STEPS.length)}
          </span>
          <Button
            size="small"
            appearance="subtle"
            className="spotlight-tour-popover__skip"
            data-testid="spotlight-skip-btn"
            onClick={skipTour}
          >
            {copy.skip}
          </Button>
        </div>

        <h3 className="spotlight-tour-popover__title">
          {t(`guide.tour.steps.${TOUR_STEP_I18N_KEY_MAP[step.id]}.title`)}
        </h3>
        <p className="spotlight-tour-popover__body">
          {t(`guide.tour.steps.${TOUR_STEP_I18N_KEY_MAP[step.id]}.body`)}
        </p>
        {cutout ? (
          <p className="spotlight-tour-popover__hint" data-testid="spotlight-tour-hint">
            <FluentIcon name="info" className="spotlight-tour-popover__hint-icon" />
            <span>{t(`guide.tour.steps.${TOUR_STEP_I18N_KEY_MAP[step.id]}.hint`)}</span>
          </p>
        ) : !projectDocumentHydrated ? (
          <p className="spotlight-tour-popover__hint" data-testid="spotlight-tour-locating-hint">
            <FluentIcon name="info" className="spotlight-tour-popover__hint-icon" />
            <span>{t('guide.tour.preparingView')}</span>
          </p>
        ) : null}

        {step.supportsAtlasGraphToggle && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="refresh" />}
            className="spotlight-tour-popover__subswitch"
            data-testid="spotlight-atlas-graph-toggle"
            onClick={() =>
              setAtlasOrGraphSubpage(
                activePage === 'character_graph' ? 'world_map' : 'character_graph',
              )
            }
          >
            {activePage === 'character_graph'
              ? copy.switchToWorldAtlas
              : copy.switchToCharacterGraph}
          </Button>
        )}

        <div
          className="spotlight-tour-popover__dots"
          role="tablist"
          aria-label={copy.dialogAriaLabel}
        >
          {TOUR_STEPS.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={idx === stepIndex}
              aria-label={copy.stepCounter(idx + 1, TOUR_STEPS.length)}
              className={`spotlight-tour-popover__dot${idx === stepIndex ? ' is-active' : ''}${idx < stepIndex ? ' is-visited' : ''}`}
              onClick={() => goToStep(idx)}
            />
          ))}
        </div>

        {isFinalStep ? (
          <div className="spotlight-tour-popover__footer spotlight-tour-popover__footer--final">
            <Button
              appearance="primary"
              icon={<FluentIcon name="add" />}
              className="spotlight-tour-btn spotlight-tour-btn--primary spotlight-tour-btn--full"
              data-testid="spotlight-finish-create-btn"
              onClick={() => {
                void exitShowcaseAndCreateProject();
              }}
            >
              {copy.finishPrimaryCta}
            </Button>
            <div className="spotlight-tour-popover__final-row">
              <Button
                appearance="secondary"
                className="spotlight-tour-btn"
                data-testid="spotlight-prev-btn"
                onClick={prevStep}
              >
                {copy.prev}
              </Button>
              <Button
                appearance="secondary"
                className="spotlight-tour-btn"
                data-testid="spotlight-finish-stay-btn"
                onClick={completeTourAndStay}
              >
                {copy.finishSecondaryCta}
              </Button>
            </div>
          </div>
        ) : (
          <div className="spotlight-tour-popover__footer">
            <Button
              appearance="secondary"
              className="spotlight-tour-btn"
              data-testid="spotlight-prev-btn"
              disabled={stepIndex === 0}
              onClick={prevStep}
            >
              {copy.prev}
            </Button>
            <Button
              appearance="primary"
              className="spotlight-tour-btn spotlight-tour-btn--primary"
              data-testid="spotlight-next-btn"
              onClick={nextStep}
            >
              {copy.next}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
