import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  computeStructuredVersionDiff,
  type StructuredVersionDiff,
} from '@closure/novelai-core/versionDiff';
import { Badge, Button, FluentIcon } from '../../../../shared/components/fluent';
import { AppDialog } from '../../../../shared/components/shells';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import {
  nodeToDiffSnapshot,
  studioEvolutionBridge,
  type EvolutionGraphNode,
} from './studioEvolutionBridge';

export interface ImageStudioCompareModalProps {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectPath: string;
  leftNode: EvolutionGraphNode | null;
  rightNode: EvolutionGraphNode | null;
  allNodes?: readonly EvolutionGraphNode[];
  onPickNode?: (node: EvolutionGraphNode) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Cross-Branch Dual-Image Comparison Modal (`ImageStudioCompareModal`):
 * - Side-by-side & Curtain slider modes
 * - Synchronized zoom & pan across both panes (camera ref localized for smooth 60fps interaction)
 * - `ArrowLeft` / `ArrowRight` keyboard cycling through sibling candidates of the focused side
 * - Structured recipe diff tray at the bottom (positive/negative/character tags + parameters)
 */
export function ImageStudioCompareModal({
  open,
  onClose,
  projectId,
  projectPath,
  leftNode,
  rightNode,
  allNodes = [],
  onPickNode,
  t,
}: ImageStudioCompareModalProps) {
  const [mode, setMode] = useState<'side_by_side' | 'curtain'>('side_by_side');
  const [swapped, setSwapped] = useState(false);
  const [curtainRatio, setCurtainRatio] = useState(0.5);
  const [zoomPct, setZoomPct] = useState(100);
  const [activeSide, setActiveSide] = useState<'left' | 'right'>('right');
  const [leftCandidateIdx, setLeftCandidateIdx] = useState(0);
  const [rightCandidateIdx, setRightCandidateIdx] = useState(0);
  const [remoteDiff, setRemoteDiff] = useState<StructuredVersionDiff | null>(null);

  const camRef = useRef({ x: 0, y: 0, zoom: 1 });
  const dragRef = useRef<{ active: boolean; sx: number; sy: number; cx: number; cy: number }>({
    active: false,
    sx: 0,
    sy: 0,
    cx: 0,
    cy: 0,
  });
  const leftTransformRef = useRef<HTMLDivElement>(null);
  const rightTransformRef = useRef<HTMLDivElement>(null);
  const sideGridRef = useRef<HTMLDivElement>(null);
  const curtainDragRef = useRef(false);
  const curtainHostRef = useRef<HTMLDivElement>(null);
  const curtainRatioRef = useRef(0.5);
  const curtainClipRef = useRef<HTMLDivElement>(null);
  const curtainDividerRef = useRef<HTMLDivElement>(null);
  const curtainHandleRef = useRef<HTMLButtonElement>(null);

  const baseLeft = swapped ? rightNode : leftNode;
  const baseRight = swapped ? leftNode : rightNode;

  const leftCandidates = useMemo(() => {
    if (!baseLeft) return [] as EvolutionGraphNode[];
    if (!baseLeft.parentId) return [baseLeft];
    const sibs = allNodes.filter((n) => n.parentId === baseLeft.parentId);
    return sibs.length > 0 ? sibs : [baseLeft];
  }, [baseLeft, allNodes]);

  const rightCandidates = useMemo(() => {
    if (!baseRight) return [] as EvolutionGraphNode[];
    if (!baseRight.parentId) return [baseRight];
    const sibs = allNodes.filter((n) => n.parentId === baseRight.parentId);
    return sibs.length > 0 ? sibs : [baseRight];
  }, [baseRight, allNodes]);

  const paintCurtain = useCallback((ratio: number) => {
    const pct = `${Math.round(ratio * 100)}%`;
    if (curtainClipRef.current) curtainClipRef.current.style.clipPath = `inset(0 0 0 ${pct})`;
    if (curtainDividerRef.current) curtainDividerRef.current.style.left = pct;
    if (curtainHandleRef.current) curtainHandleRef.current.style.left = pct;
  }, []);

  useEffect(() => {
    if (!open) return;
    setSwapped(false);
    curtainRatioRef.current = 0.5;
    setCurtainRatio(0.5);
    camRef.current = { x: 0, y: 0, zoom: 1 };
    setZoomPct(100);
    const initialLeftList = leftNode?.parentId
      ? allNodes.filter((n) => n.parentId === leftNode.parentId)
      : leftNode
        ? [leftNode]
        : [];
    const initialRightList = rightNode?.parentId
      ? allNodes.filter((n) => n.parentId === rightNode.parentId)
      : rightNode
        ? [rightNode]
        : [];
    setLeftCandidateIdx(
      leftNode
        ? Math.max(
            0,
            initialLeftList.findIndex((n) => n.id === leftNode.id),
          )
        : 0,
    );
    setRightCandidateIdx(
      rightNode
        ? Math.max(
            0,
            initialRightList.findIndex((n) => n.id === rightNode.id),
          )
        : 0,
    );
  }, [open, leftNode?.id, rightNode?.id]);

  const handleToggleSwap = () => {
    const prevLeftIdx = leftCandidateIdx;
    const prevRightIdx = rightCandidateIdx;
    setSwapped((v) => !v);
    setLeftCandidateIdx(prevRightIdx);
    setRightCandidateIdx(prevLeftIdx);
    setActiveSide((side) => (side === 'left' ? 'right' : 'left'));
  };

  const currentLeft = leftCandidates[leftCandidateIdx] ?? baseLeft;
  const currentRight = rightCandidates[rightCandidateIdx] ?? baseRight;

  const paintTransform = useCallback(() => {
    const { x, y, zoom } = camRef.current;
    const tr = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
    if (leftTransformRef.current) leftTransformRef.current.style.transform = tr;
    if (rightTransformRef.current) rightTransformRef.current.style.transform = tr;
  }, []);

  const resetZoom = useCallback(() => {
    camRef.current = { x: 0, y: 0, zoom: 1 };
    setZoomPct(100);
    paintTransform();
  }, [paintTransform]);

  useEffect(() => {
    if (!open || !currentLeft || !currentRight) {
      setRemoteDiff(null);
      return;
    }
    let cancelled = false;
    void studioEvolutionBridge
      .evolutionDiff({
        projectId,
        projectPath,
        beforeNodeId: currentLeft.id,
        afterNodeId: currentRight.id,
      })
      .then((res) => {
        if (!cancelled && res.ok) setRemoteDiff(res.data.diff);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, projectPath, currentLeft?.id, currentRight?.id]);

  const structuredDiff = useMemo<StructuredVersionDiff | null>(() => {
    if (remoteDiff) return remoteDiff;
    if (!currentLeft || !currentRight) return null;
    return computeStructuredVersionDiff(
      nodeToDiffSnapshot(currentLeft),
      nodeToDiffSnapshot(currentRight),
    );
  }, [remoteDiff, currentLeft, currentRight]);

  // ArrowLeft / ArrowRight cycles candidates on active side
  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      if (activeSide === 'left' && leftCandidates.length > 1) {
        event.preventDefault();
        setLeftCandidateIdx((i) => (i + delta + leftCandidates.length) % leftCandidates.length);
      } else if (activeSide === 'right' && rightCandidates.length > 1) {
        event.preventDefault();
        setRightCandidateIdx((i) => (i + delta + rightCandidates.length) % rightCandidates.length);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, activeSide, leftCandidates.length, rightCandidates.length]);

  useEffect(() => {
    if (!open) return undefined;
    const el = mode === 'side_by_side' ? sideGridRef.current : curtainHostRef.current;
    if (!el) return undefined;
    const onNativeWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.14 : 0.88;
      const nextZoom = clamp(camRef.current.zoom * factor, 0.5, 4);
      camRef.current = { ...camRef.current, zoom: nextZoom };
      setZoomPct(Math.round(nextZoom * 100));
      paintTransform();
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, [open, mode, paintTransform]);

  const handlePanDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (curtainDragRef.current) return;
    if ((event.target as HTMLElement).closest('button')) return;
    dragRef.current = {
      active: true,
      sx: event.clientX,
      sy: event.clientY,
      cx: camRef.current.x,
      cy: camRef.current.y,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePanMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (curtainDragRef.current && curtainHostRef.current) {
      const rect = curtainHostRef.current.getBoundingClientRect();
      if (rect.width > 0) {
        const next = clamp((event.clientX - rect.left) / rect.width, 0.04, 0.96);
        curtainRatioRef.current = next;
        paintCurtain(next);
      }
      return;
    }
    if (!dragRef.current.active) return;
    camRef.current = {
      ...camRef.current,
      x: dragRef.current.cx + (event.clientX - dragRef.current.sx),
      y: dragRef.current.cy + (event.clientY - dragRef.current.sy),
    };
    paintTransform();
  };

  const handlePanUp = () => {
    if (curtainDragRef.current) {
      curtainDragRef.current = false;
      setCurtainRatio(curtainRatioRef.current);
    }
    dragRef.current.active = false;
  };

  const leftSrc = currentLeft?.relativePath
    ? studioMediaUrl(projectPath, currentLeft.relativePath)
    : null;
  const rightSrc = currentRight?.relativePath
    ? studioMediaUrl(projectPath, currentRight.relativePath)
    : null;

  return (
    <AppDialog
      modalId="visual-branch-compare-modal"
      open={open}
      onClose={onClose}
      size="wide"
      iconName="splitHorizontal"
      title={t('imageStudio.workbench.branchCompare.title')}
      className="vs-branch-compare-dialog"
      data-testid="vs-branch-compare-modal"
      headerActions={
        <div className="vs-row vs-compact-row">
          <Button
            size="small"
            appearance={mode === 'side_by_side' ? 'primary' : 'subtle'}
            aria-pressed={mode === 'side_by_side'}
            data-testid="vs-compare-mode-side"
            onClick={() => setMode('side_by_side')}
          >
            {t('imageStudio.workbench.branchCompare.sideBySide')}
          </Button>
          <Button
            size="small"
            appearance={mode === 'curtain' ? 'primary' : 'subtle'}
            aria-pressed={mode === 'curtain'}
            data-testid="vs-compare-mode-curtain"
            onClick={() => setMode('curtain')}
          >
            {t('imageStudio.workbench.branchCompare.curtain')}
          </Button>
          <Button size="small" appearance="subtle" onClick={handleToggleSwap}>
            {t('imageStudio.workbench.branchCompare.swapSides')}
          </Button>
          <Button size="small" appearance="subtle" onClick={resetZoom}>
            {`${zoomPct}%`}
          </Button>
        </div>
      }
    >
      <div className="vs-stack">
        {/* Candidate switcher headers */}
        <div className="vs-two-col">
          <div
            className={`vs-compare-side-bar${activeSide === 'left' ? ' vs-compare-side-bar--active' : ''}`}
            onClick={() => setActiveSide('left')}
          >
            <strong>{`${t('imageStudio.workbench.branchCompare.leftVersion')}: ${currentLeft?.label || currentLeft?.id || '—'}`}</strong>
            <div className="vs-row vs-compact-row">
              {leftCandidates.length > 1 && (
                <span className="vs-muted">
                  {t('imageStudio.workbench.branchCompare.candidateNav', {
                    index: leftCandidateIdx + 1,
                    total: leftCandidates.length,
                  })}
                </span>
              )}
              {currentLeft && onPickNode && (
                <Button size="small" appearance="subtle" onClick={() => onPickNode(currentLeft)}>
                  {t('imageStudio.workbench.branchCompare.pickLeft')}
                </Button>
              )}
            </div>
          </div>

          <div
            className={`vs-compare-side-bar${activeSide === 'right' ? ' vs-compare-side-bar--active' : ''}`}
            onClick={() => setActiveSide('right')}
          >
            <strong>{`${t('imageStudio.workbench.branchCompare.rightVersion')}: ${currentRight?.label || currentRight?.id || '—'}`}</strong>
            <div className="vs-row vs-compact-row">
              {rightCandidates.length > 1 && (
                <span className="vs-muted">
                  {t('imageStudio.workbench.branchCompare.candidateNav', {
                    index: rightCandidateIdx + 1,
                    total: rightCandidates.length,
                  })}
                </span>
              )}
              {currentRight && onPickNode && (
                <Button size="small" appearance="subtle" onClick={() => onPickNode(currentRight)}>
                  {t('imageStudio.workbench.branchCompare.pickRight')}
                </Button>
              )}
            </div>
          </div>
        </div>

        {/* Synchronized zoom/pan viewport */}
        {mode === 'side_by_side' ? (
          <div
            ref={sideGridRef}
            className="vs-branch-compare-grid"
            data-testid="vs-branch-compare-side-grid"
            onPointerDown={handlePanDown}
            onPointerMove={handlePanMove}
            onPointerUp={handlePanUp}
            onPointerCancel={handlePanUp}
          >
            <div className="vs-branch-compare-pane">
              {leftSrc ? (
                <div ref={leftTransformRef} className="vs-branch-compare-transform">
                  <SafeVisualImage
                    src={leftSrc}
                    alt={currentLeft?.label || 'A'}
                    rail={currentLeft?.rail ?? 'general'}
                    scopeKey={`compare-left-${projectPath}-${currentLeft?.id ?? 'none'}`}
                    className="vs-branch-compare-safe-img"
                    t={t}
                  />
                </div>
              ) : (
                <FluentIcon name="image" />
              )}
            </div>
            <div className="vs-branch-compare-pane">
              {rightSrc ? (
                <div ref={rightTransformRef} className="vs-branch-compare-transform">
                  <SafeVisualImage
                    src={rightSrc}
                    alt={currentRight?.label || 'B'}
                    rail={currentRight?.rail ?? 'general'}
                    scopeKey={`compare-right-${projectPath}-${currentRight?.id ?? 'none'}`}
                    className="vs-branch-compare-safe-img"
                    t={t}
                  />
                </div>
              ) : (
                <FluentIcon name="image" />
              )}
            </div>
          </div>
        ) : (
          <div
            ref={curtainHostRef}
            className="vs-branch-compare-curtain"
            data-testid="vs-branch-compare-curtain"
            onPointerDown={handlePanDown}
            onPointerMove={handlePanMove}
            onPointerUp={handlePanUp}
            onPointerCancel={handlePanUp}
          >
            <div className="vs-compare-layer">
              {leftSrc && (
                <div ref={leftTransformRef} className="vs-branch-compare-transform">
                  <SafeVisualImage
                    src={leftSrc}
                    alt={currentLeft?.label || 'A'}
                    rail={currentLeft?.rail ?? 'general'}
                    scopeKey={`compare-curtain-left-${projectPath}-${currentLeft?.id ?? 'none'}`}
                    className="vs-branch-compare-safe-img"
                    t={t}
                  />
                </div>
              )}
            </div>
            <div
              ref={curtainClipRef}
              className="vs-compare-layer"
              style={{ clipPath: `inset(0 0 0 ${Math.round(curtainRatio * 100)}%)` }}
            >
              {rightSrc && (
                <div ref={rightTransformRef} className="vs-branch-compare-transform">
                  <SafeVisualImage
                    src={rightSrc}
                    alt={currentRight?.label || 'B'}
                    rail={currentRight?.rail ?? 'general'}
                    scopeKey={`compare-curtain-right-${projectPath}-${currentRight?.id ?? 'none'}`}
                    className="vs-branch-compare-safe-img"
                    t={t}
                  />
                </div>
              )}
            </div>
            <div
              ref={curtainDividerRef}
              className="vs-compare-divider"
              style={{ left: `${Math.round(curtainRatio * 100)}%` }}
            />
            <button
              ref={curtainHandleRef}
              type="button"
              className="vs-compare-handle"
              style={{ left: `${Math.round(curtainRatio * 100)}%` }}
              aria-label={t('imageStudio.workbench.compare.sliderLabel')}
              onPointerDown={(e) => {
                e.stopPropagation();
                curtainDragRef.current = true;
              }}
            >
              ⇄
            </button>
          </div>
        )}

        {/* Structured Recipe Diff Tray */}
        <div className="vs-surface-subtle vs-stack-sm" data-testid="vs-branch-compare-diff">
          <strong className="vs-capsule-label">
            {t('imageStudio.workbench.branchCompare.diffTitle')}
          </strong>
          {!structuredDiff || structuredDiff.empty ? (
            <p className="vs-muted">{t('imageStudio.workbench.branchCompare.diffEmpty')}</p>
          ) : structuredDiff.orderOnlyChanged ? (
            <p className="vs-muted">{t('imageStudio.workbench.branchCompare.diffOrderOnly')}</p>
          ) : (
            <div className="vs-stack-sm">
              {structuredDiff.basePositiveChanges.length > 0 && (
                <div className="vs-row vs-compact-row">
                  <span className="vs-muted">
                    {t('imageStudio.workbench.branchCompare.diffPositive')}
                  </span>
                  {structuredDiff.basePositiveChanges.slice(0, 16).map((ch, idx) => (
                    <Badge
                      key={`${ch.tag}-${idx}`}
                      size="small"
                      appearance="tint"
                      color={
                        ch.kind === 'added'
                          ? 'success'
                          : ch.kind === 'removed'
                            ? 'danger'
                            : 'warning'
                      }
                    >
                      {ch.kind === 'added'
                        ? `+${ch.tag}`
                        : ch.kind === 'removed'
                          ? `−${ch.tag}`
                          : `${ch.tag} ${ch.fromWeight}→${ch.toWeight}`}
                    </Badge>
                  ))}
                </div>
              )}
              {structuredDiff.baseNegativeChanges.length > 0 && (
                <div className="vs-row vs-compact-row">
                  <span className="vs-muted">
                    {t('imageStudio.workbench.branchCompare.diffNegative')}
                  </span>
                  {structuredDiff.baseNegativeChanges.slice(0, 12).map((ch, idx) => (
                    <Badge
                      key={`neg-${ch.tag}-${idx}`}
                      size="small"
                      appearance="tint"
                      color={ch.kind === 'added' ? 'warning' : 'informative'}
                    >
                      {ch.kind === 'added' ? `+${ch.tag}` : `−${ch.tag}`}
                    </Badge>
                  ))}
                </div>
              )}
              {structuredDiff.parameterChanges.length > 0 && (
                <div className="vs-row vs-compact-row">
                  <span className="vs-muted">
                    {t('imageStudio.workbench.branchCompare.diffParams')}
                  </span>
                  {structuredDiff.parameterChanges.map((p) => (
                    <span key={p.field} className="vs-pill">
                      {`${p.label}: ${p.from} → ${p.to}`}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </AppDialog>
  );
}
