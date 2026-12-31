import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { layoutVersionTree, type VersionTreeLayoutNode } from '@closure/novelai-core/versionTree';
import type { EvolutionAdoptionBadge } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input } from '../../../../shared/components/fluent';
import { AppDialog } from '../../../../shared/components/shells';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import {
  computeLocalNodeDiff,
  type EvolutionGraphNode,
  type ProjectEvolutionGraphResult,
} from './studioEvolutionBridge';
import { ImageStudioBranchInspector } from './ImageStudioBranchInspector';
import { AlertBanner } from '../../../../shared/components/feedback';

type ZoomLod = 'compact' | 'medium' | 'detail';

interface CameraState {
  x: number;
  y: number;
  zoom: number;
}

const MIN_ZOOM = 0.22;
const MAX_ZOOM = 2.4;
const MINIMAP_W = 196;
const MINIMAP_H = 124;

function resolveZoomLod(zoom: number): ZoomLod {
  if (zoom < 0.42) return 'compact';
  if (zoom < 0.85) return 'medium';
  return 'detail';
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function adoptionBadgeLabel(
  badge: EvolutionAdoptionBadge,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (badge === 'cover') return t('imageStudio.workbench.evolutionStrip.adoptedCover');
  if (badge === 'portrait') return t('imageStudio.workbench.evolutionStrip.adoptedPortrait');
  return t('imageStudio.workbench.evolutionStrip.adoptedScene');
}

export interface ImageStudioBranchCanvasModalProps {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectPath: string;
  graph: ProjectEvolutionGraphResult | null;
  activeNodeId: string | null;
  isSandboxShowcase?: boolean;
  onSelectNode: (node: EvolutionGraphNode) => void;
  onForkFromNode: (node: EvolutionGraphNode) => Promise<void> | void;
  onOpenCompare: (left: EvolutionGraphNode, right: EvolutionGraphNode) => void;
  onGraphMutated?: () => Promise<void> | void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Full-window Single-Image Branch Evolution Canvas (`ImageStudioBranchCanvasModal`):
 * - Horizontal swimlane Git-style tree (`layoutVersionTree`)
 * - 3-tier Zoom LOD + 60–120Hz camera ref localization (pointer-centered wheel zoom & drag pan)
 * - Draggable bottom-right Mini-map
 * - Subtree folding + Tag/Branch search filtering + Hover structured diff
 * - Asset adoption badges (`cover` / `portrait` / `scene`) + branch rename/delete
 * - `Ctrl/Cmd + click` any two versions to enter Cross-Branch Comparison directly
 */
export function ImageStudioBranchCanvasModal({
  open,
  onClose,
  projectId,
  projectPath,
  graph,
  activeNodeId,
  isSandboxShowcase = false,
  onSelectNode,
  onForkFromNode,
  onOpenCompare,
  onGraphMutated,
  t,
}: ImageStudioBranchCanvasModalProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<string[]>([]);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [compareAnchorId, setCompareAnchorId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(activeNodeId);
  const [zoomLod, setZoomLod] = useState<ZoomLod>('detail');
  const [zoomPct, setZoomPct] = useState(100);
  const [notice, setNotice] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  const viewportRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const minimapRectRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef<CameraState>({ x: 24, y: 24, zoom: 1 });
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    camX: number;
    camY: number;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    camX: 0,
    camY: 0,
  });
  const minimapDragRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) {
      setSelectedId(activeNodeId ?? graph?.nodes[graph.nodes.length - 1]?.id ?? null);
      setCompareAnchorId(null);
      setNotice(null);
    }
  }, [open, activeNodeId, graph?.nodes]);

  const rawNodes = graph?.nodes ?? [];
  const nodeById = useMemo(() => new Map(rawNodes.map((n) => [n.id, n])), [rawNodes]);

  const layout = useMemo(
    () =>
      layoutVersionTree(rawNodes, {
        activeNodeId: selectedId ?? activeNodeId,
        collapsedIds,
        searchQuery: searchQuery.trim() || null,
        keepAncestorsOnSearch: true,
        nodeWidth: 188,
        nodeHeight: 98,
        gapX: 54,
        gapY: 26,
        padding: 28,
      }),
    [rawNodes, selectedId, activeNodeId, collapsedIds, searchQuery],
  );

  const canvasW = Math.max(400, layout.stats.canvasWidth);
  const canvasH = Math.max(240, layout.stats.canvasHeight);

  const minimapScale = useMemo(
    () => Math.min((MINIMAP_W - 12) / canvasW, (MINIMAP_H - 12) / canvasH),
    [canvasW, canvasH],
  );

  const syncCameraDom = useCallback(() => {
    const cam = cameraRef.current;
    if (worldRef.current) {
      worldRef.current.style.transform = `translate3d(${cam.x}px, ${cam.y}px, 0) scale(${cam.zoom})`;
    }
    const vp = viewportRef.current;
    const mm = minimapRectRef.current;
    if (vp && mm) {
      const vpW = vp.clientWidth || 800;
      const vpH = vp.clientHeight || 500;
      const viewLeft = (-cam.x / cam.zoom) * minimapScale;
      const viewTop = (-cam.y / cam.zoom) * minimapScale;
      const viewW = (vpW / cam.zoom) * minimapScale;
      const viewH = (vpH / cam.zoom) * minimapScale;
      mm.style.transform = `translate3d(${clamp(viewLeft, 0, MINIMAP_W - 16)}px, ${clamp(viewTop, 0, MINIMAP_H - 12)}px, 0)`;
      mm.style.width = `${clamp(viewW, 18, MINIMAP_W)}px`;
      mm.style.height = `${clamp(viewH, 12, MINIMAP_H)}px`;
    }
  }, [minimapScale]);

  const scheduleCameraPaint = useCallback(
    (syncZoomReadout = false) => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
      }
      const flush = () => {
        rafRef.current = null;
        syncCameraDom();
        const nextLod = resolveZoomLod(cameraRef.current.zoom);
        setZoomLod((prev) => (prev === nextLod ? prev : nextLod));
        if (syncZoomReadout) {
          setZoomPct(Math.round(cameraRef.current.zoom * 100));
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        rafRef.current = requestAnimationFrame(flush);
      } else {
        flush();
      }
    },
    [syncCameraDom],
  );

  useEffect(() => {
    if (!open) return;
    syncCameraDom();
    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, [open, syncCameraDom, canvasW, canvasH]);

  const applyZoomAtPoint = useCallback(
    (nextZoomRaw: number, clientX?: number, clientY?: number) => {
      const cam = cameraRef.current;
      const nextZoom = clamp(nextZoomRaw, MIN_ZOOM, MAX_ZOOM);
      const vp = viewportRef.current;
      if (vp && clientX !== undefined && clientY !== undefined) {
        const rect = vp.getBoundingClientRect();
        const px = clientX - rect.left;
        const py = clientY - rect.top;
        const worldX = (px - cam.x) / cam.zoom;
        const worldY = (py - cam.y) / cam.zoom;
        cameraRef.current = {
          x: px - worldX * nextZoom,
          y: py - worldY * nextZoom,
          zoom: nextZoom,
        };
      } else {
        cameraRef.current = { ...cam, zoom: nextZoom };
      }
      scheduleCameraPaint(true);
    },
    [scheduleCameraPaint],
  );

  const handleFitView = useCallback(() => {
    const vp = viewportRef.current;
    const vpW = vp?.clientWidth || 920;
    const vpH = vp?.clientHeight || 520;
    const fitZoom = clamp(Math.min((vpW - 40) / canvasW, (vpH - 40) / canvasH, 1), MIN_ZOOM, 1.2);
    cameraRef.current = {
      x: Math.max(16, (vpW - canvasW * fitZoom) / 2),
      y: Math.max(16, (vpH - canvasH * fitZoom) / 2),
      zoom: fitZoom,
    };
    scheduleCameraPaint(true);
  }, [canvasW, canvasH, scheduleCameraPaint]);

  useEffect(() => {
    setCollapsedIds([]);
    setSearchQuery('');
    setCompareAnchorId(null);
    setHoveredNodeId(null);
  }, [projectId, projectPath]);

  useEffect(() => {
    if (!open) return undefined;
    const el = viewportRef.current;
    if (!el) return undefined;
    const onNativeWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 0.89;
      applyZoomAtPoint(cameraRef.current.zoom * factor, event.clientX, event.clientY);
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, [open, applyZoomAtPoint]);

  const handleViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button, input, [data-branch-node]')) return;
    dragRef.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      camX: cameraRef.current.x,
      camY: cameraRef.current.y,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleViewportPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    cameraRef.current = {
      ...cameraRef.current,
      x: dragRef.current.camX + (event.clientX - dragRef.current.startX),
      y: dragRef.current.camY + (event.clientY - dragRef.current.startY),
    };
    scheduleCameraPaint(false);
  };

  const handleViewportPointerUp = () => {
    dragRef.current.active = false;
  };

  const panFromMinimap = (clientX: number, clientY: number, el: HTMLDivElement) => {
    const rect = el.getBoundingClientRect();
    const vp = viewportRef.current;
    const vpW = vp?.clientWidth || 800;
    const vpH = vp?.clientHeight || 500;
    const worldX = (clientX - rect.left) / minimapScale;
    const worldY = (clientY - rect.top) / minimapScale;
    const z = cameraRef.current.zoom;
    cameraRef.current = {
      ...cameraRef.current,
      x: vpW / 2 - worldX * z,
      y: vpH / 2 - worldY * z,
    };
    scheduleCameraPaint(false);
  };

  const toggleSubtreeCollapse = (nodeId: string) => {
    setCollapsedIds((prev) =>
      prev.includes(nodeId) ? prev.filter((id) => id !== nodeId) : [...prev, nodeId],
    );
  };

  const handleNodeClick = (
    node: EvolutionGraphNode,
    event: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      if (!compareAnchorId) {
        setCompareAnchorId(node.id);
        return;
      }
      if (compareAnchorId === node.id) {
        setCompareAnchorId(null);
        return;
      }
      const leftNode = nodeById.get(compareAnchorId);
      if (leftNode) {
        setCompareAnchorId(null);
        onOpenCompare(leftNode, node);
      }
      return;
    }
    setSelectedId(node.id);
    onSelectNode(node);
  };

  const selectedNode = selectedId ? (nodeById.get(selectedId) ?? null) : null;
  const hoveredNode = hoveredNodeId ? (nodeById.get(hoveredNodeId) ?? null) : null;
  const inspectedNode = hoveredNode ?? selectedNode;
  const inspectedParent = inspectedNode?.parentId
    ? (nodeById.get(inspectedNode.parentId) ?? null)
    : null;
  const inspectedDiff = useMemo(
    () =>
      inspectedNode && inspectedParent
        ? computeLocalNodeDiff(inspectedParent, inspectedNode)
        : null,
    [inspectedNode, inspectedParent],
  );

  const compareAnchorNode = compareAnchorId ? (nodeById.get(compareAnchorId) ?? null) : null;
  const statsLabel = t('imageStudio.workbench.evolutionStrip.stats', {
    branches: layout.stats.branchCount,
    versions: layout.stats.totalNodes,
    images: layout.stats.totalImages,
  });

  const renderNodeCard = (ln: VersionTreeLayoutNode<EvolutionGraphNode>) => {
    const { node } = ln;
    const isCompareA = compareAnchorId === node.id;
    const thumbSrc = node.relativePath ? studioMediaUrl(projectPath, node.relativePath) : null;
    const label = node.label || node.id;

    return (
      <div
        key={ln.id}
        className={[
          'vs-branch-node-wrap',
          `vs-branch-node-wrap--${zoomLod}`,
          ln.isActive ? 'vs-branch-node-wrap--active' : '',
          ln.matched ? 'vs-branch-node-wrap--matched' : '',
          isCompareA ? 'vs-branch-node-wrap--compare-a' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{
          left: `${ln.x}px`,
          top: `${ln.y}px`,
          width: `${ln.width}px`,
          height: `${ln.height}px`,
        }}
        data-branch-node={ln.id}
        onMouseEnter={() => setHoveredNodeId(ln.id)}
        onMouseLeave={() => setHoveredNodeId((cur) => (cur === ln.id ? null : cur))}
      >
        <button
          type="button"
          className="vs-branch-node-btn"
          aria-pressed={ln.isActive}
          data-testid={`vs-branch-canvas-node-${ln.id}`}
          onClick={(e) => handleNodeClick(node, e)}
        >
          {zoomLod === 'compact' ? (
            <div className="vs-branch-node-compact">
              {ln.isActive && <span className="vs-evo-focus-dot" />}
              <span className="vs-branch-node-title">{label}</span>
            </div>
          ) : (
            <div className="vs-branch-node-rich">
              <div className="vs-branch-node-thumb">
                {thumbSrc ? (
                  <SafeVisualImage
                    compact
                    src={thumbSrc}
                    alt={label}
                    rail={node.rail}
                    scopeKey={`branch-node-${projectPath}-${node.id}`}
                    className="vs-evo-thumb-safe"
                    t={t}
                  />
                ) : (
                  <FluentIcon name="image" />
                )}
                {ln.isActive && <span className="vs-evo-focus-dot" />}
              </div>
              <div className="vs-branch-node-info">
                <span className="vs-branch-node-title">{label}</span>
                {zoomLod === 'detail' && (
                  <span className="vs-branch-node-sub">
                    {`${node.branchName || t('imageStudio.workbench.branchCanvas.mainBranch')} · ${t('imageStudio.workbench.branchCanvas.imageCountBadge', { count: Math.max(1, node.imageCount ?? 1) })}`}
                  </span>
                )}
                {node.adoptionBadges.length > 0 && (
                  <div className="vs-branch-node-badges">
                    {node.adoptionBadges.map((b) => (
                      <Badge key={b} size="small" appearance="tint" color="brand">
                        {adoptionBadgeLabel(b, t)}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </button>

        {ln.childCount > 0 && (
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="vs-branch-collapse-pill"
            data-testid={`vs-branch-collapse-${ln.id}`}
            aria-label={t(
              ln.collapsed
                ? 'imageStudio.workbench.branchCanvas.expandSubtree'
                : 'imageStudio.workbench.branchCanvas.collapseSubtree',
              { count: ln.collapsed ? ln.hiddenDescendantCount : ln.childCount },
            )}
            onClick={(e) => {
              e.stopPropagation();
              toggleSubtreeCollapse(ln.id);
            }}
          >
            {ln.collapsed ? `+${ln.hiddenDescendantCount}` : '−'}
          </Button>
        )}
      </div>
    );
  };

  return (
    <AppDialog
      modalId="visual-branch-evolution-canvas"
      open={open}
      onClose={onClose}
      size="wide"
      iconName="branch"
      title={t('imageStudio.workbench.branchCanvas.title')}
      subtitle={`${statsLabel} · ${t('imageStudio.workbench.branchCanvas.subtitle')}`}
      className="vs-branch-canvas-dialog"
      contentClassName="vs-branch-canvas-content"
      data-testid="vs-branch-canvas-modal"
      headerActions={
        <div className="vs-row vs-compact-row">
          <Button
            size="small"
            appearance="subtle"
            aria-label={t('imageStudio.workbench.branchCanvas.zoomOut')}
            onClick={() => applyZoomAtPoint(cameraRef.current.zoom * 0.82)}
          >
            −
          </Button>
          <span className="vs-pill" data-testid="vs-branch-zoom-readout">
            {`${zoomPct}%`}
          </span>
          <Button
            size="small"
            appearance="subtle"
            aria-label={t('imageStudio.workbench.branchCanvas.zoomIn')}
            onClick={() => applyZoomAtPoint(cameraRef.current.zoom * 1.22)}
          >
            +
          </Button>
          <Button size="small" appearance="subtle" onClick={handleFitView}>
            {t('imageStudio.workbench.branchCanvas.fitView')}
          </Button>
        </div>
      }
    >
      <div className="vs-branch-canvas-shell">
        {/* Top Filter & Compare Selection Bar */}
        <div className="vs-row-between vs-branch-canvas-toolbar">
          <Input
            size="small"
            className="vs-branch-canvas-search"
            contentBefore={<FluentIcon name="search" />}
            value={searchQuery}
            placeholder={t('imageStudio.workbench.branchCanvas.searchPlaceholder')}
            data-testid="vs-branch-canvas-search"
            onChange={(_, data) => setSearchQuery(data.value)}
          />
          {compareAnchorNode && (
            <div className="vs-row vs-compact-row" data-testid="vs-branch-compare-banner">
              <span className="vs-pill vs-pill--director">
                {t('imageStudio.workbench.branchCanvas.compareHint', {
                  label: compareAnchorNode.label || compareAnchorNode.id,
                })}
              </span>
              <Button size="small" appearance="subtle" onClick={() => setCompareAnchorId(null)}>
                {t('imageStudio.workbench.branchCanvas.clearCompare')}
              </Button>
            </div>
          )}
        </div>

        {notice && (
          <AlertBanner intent={notice.intent} data-testid="vs-branch-canvas-notice">
            {notice.text}
          </AlertBanner>
        )}

        {/* Interactive Swimlane Canvas Viewport */}
        <div
          ref={viewportRef}
          className="vs-branch-viewport"
          data-testid="vs-branch-canvas-viewport"
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
        >
          {rawNodes.length === 0 ? (
            <p className="vs-muted vs-branch-empty">
              {t('imageStudio.workbench.branchCanvas.noNodes')}
            </p>
          ) : layout.nodes.length === 0 ? (
            <p className="vs-muted vs-branch-empty">
              {t('imageStudio.workbench.branchCanvas.noMatch', { query: searchQuery })}
            </p>
          ) : (
            <div
              ref={worldRef}
              className="vs-branch-world"
              style={{ width: `${canvasW}px`, height: `${canvasH}px` }}
            >
              <svg
                className="vs-branch-edges-svg"
                width={canvasW}
                height={canvasH}
                aria-hidden="true"
              >
                {layout.edges.map((edge) => (
                  <path
                    key={edge.id}
                    d={edge.pathD}
                    className={
                      edge.isAncestorEdge
                        ? 'vs-branch-edge vs-branch-edge--ancestor'
                        : 'vs-branch-edge'
                    }
                  />
                ))}
              </svg>
              {layout.nodes.map(renderNodeCard)}
            </div>
          )}

          {/* Draggable Bottom-Right Mini-map */}
          {layout.nodes.length > 0 && (
            <div
              className="vs-branch-minimap"
              style={{ width: `${MINIMAP_W}px`, height: `${MINIMAP_H}px` }}
              aria-label={t('imageStudio.workbench.branchCanvas.minimapTitle')}
              data-testid="vs-branch-canvas-minimap"
              onPointerDown={(e) => {
                minimapDragRef.current = true;
                e.currentTarget.setPointerCapture?.(e.pointerId);
                panFromMinimap(e.clientX, e.clientY, e.currentTarget);
              }}
              onPointerMove={(e) => {
                if (!minimapDragRef.current) return;
                panFromMinimap(e.clientX, e.clientY, e.currentTarget);
              }}
              onPointerUp={() => {
                minimapDragRef.current = false;
              }}
              onPointerCancel={() => {
                minimapDragRef.current = false;
              }}
            >
              {layout.nodes.map((ln) => (
                <span
                  key={ln.id}
                  className={
                    ln.isActive
                      ? 'vs-branch-minimap-dot vs-branch-minimap-dot--active'
                      : 'vs-branch-minimap-dot'
                  }
                  style={{
                    left: `${Math.round(ln.x * minimapScale)}px`,
                    top: `${Math.round(ln.y * minimapScale)}px`,
                    width: `${Math.max(4, Math.round(ln.width * minimapScale))}px`,
                    height: `${Math.max(3, Math.round(ln.height * minimapScale))}px`,
                  }}
                />
              ))}
              <div ref={minimapRectRef} className="vs-branch-minimap-viewport" />
            </div>
          )}
        </div>

        <ImageStudioBranchInspector
          projectId={projectId}
          projectPath={projectPath}
          selectedNode={selectedNode}
          visible={Boolean(selectedNode)}
          inspectedDiffSummary={inspectedDiff?.summary ?? null}
          isSandboxShowcase={isSandboxShowcase}
          onForkFromNode={onForkFromNode}
          onGraphMutated={onGraphMutated}
          onNotice={setNotice}
          t={t}
        />
      </div>
    </AppDialog>
  );
}
