import { useEffect, useId, useMemo, useState } from 'react';
import { Badge, Button, FluentIcon, Select, Tooltip } from '../../../../shared/components/fluent';
import { CollapseMotion } from '../../../../shared/components/motion';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import {
  computeLocalNodeDiff,
  type EvolutionBranchSummary,
  type EvolutionGraphNode,
  type ProjectEvolutionGraphResult,
} from './studioEvolutionBridge';

export interface ImageStudioCompactEvolutionStripProps {
  projectPath: string;
  graph: ProjectEvolutionGraphResult | null;
  activeNodeId: string | null;
  onSelectNode: (node: EvolutionGraphNode) => void;
  onForkFromNode: (node: EvolutionGraphNode) => void;
  onOpenBranchCanvas: () => void;
  onOpenCompare?: (left: EvolutionGraphNode, right: EvolutionGraphNode) => void;
  onOpenPickModal?: (node: EvolutionGraphNode, siblings: readonly EvolutionGraphNode[]) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

function adoptionBadgeLabel(
  badge: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (badge === 'cover') return t('imageStudio.workbench.evolutionStrip.adoptedCover');
  if (badge === 'portrait') return t('imageStudio.workbench.evolutionStrip.adoptedPortrait');
  return t('imageStudio.workbench.evolutionStrip.adoptedScene');
}

/**
 * Compact collapsible Single-Image Evolution Strip tailored for Closure's 700–960px center pane:
 * - Branch selector + branch/version/image stats
 * - Horizontal miniature version rail with active focus red dot, adoption badges, and hover diff summary
 * - Click any older node to switch focus & fork in-place
 * - One-click expansion into the full-window interactive Branch Canvas
 */
export function ImageStudioCompactEvolutionStrip({
  projectPath,
  graph,
  activeNodeId,
  onSelectNode,
  onForkFromNode,
  onOpenBranchCanvas,
  onOpenCompare,
  onOpenPickModal,
  t,
}: ImageStudioCompactEvolutionStripProps) {
  const [collapsed, setCollapsed] = useState(false);
  const bodyId = useId();
  const [selectedBranchId, setSelectedBranchId] = useState<string>('all');

  useEffect(() => {
    setSelectedBranchId('all');
  }, [projectPath]);

  const nodes = graph?.nodes ?? [];
  const branches: readonly EvolutionBranchSummary[] = graph?.branches ?? [];
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const effectiveActiveId = activeNodeId ?? nodes[nodes.length - 1]?.id ?? null;
  const activeNode = effectiveActiveId ? (nodeById.get(effectiveActiveId) ?? null) : null;

  const visibleNodes = useMemo(() => {
    if (selectedBranchId === 'all') return nodes;
    return nodes.filter((n) => (n.branchId ?? 'main') === selectedBranchId);
  }, [nodes, selectedBranchId]);

  const siblingCandidates = useMemo(() => {
    if (!activeNode) return [] as EvolutionGraphNode[];
    if (!activeNode.parentId) return [activeNode];
    const sibs = nodes.filter((n) => n.parentId === activeNode.parentId);
    return sibs.length > 0 ? sibs : [activeNode];
  }, [activeNode, nodes]);

  const activeParent = activeNode?.parentId ? (nodeById.get(activeNode.parentId) ?? null) : null;

  const statsText = graph?.layout?.stats
    ? t('imageStudio.workbench.evolutionStrip.stats', {
        branches: graph.layout.stats.branchCount,
        versions: graph.layout.stats.totalNodes,
        images: graph.layout.stats.totalImages,
      })
    : '';

  return (
    <section
      className="vs-evo-strip"
      aria-label={t('imageStudio.workbench.evolutionStrip.title')}
      data-testid="vs-compact-evolution-strip"
    >
      <div className="vs-evo-strip__header">
        <div className="vs-evo-strip__title-group">
          <Button
            size="small"
            appearance="subtle"
            icon={
              <FluentIcon
                name="chevronRight"
                className={`vs-collapse-chevron-right${!collapsed ? ' is-open' : ''}`}
              />
            }
            aria-expanded={!collapsed}
            aria-controls={!collapsed ? bodyId : undefined}
            aria-label={t(
              collapsed
                ? 'imageStudio.workbench.evolutionStrip.expand'
                : 'imageStudio.workbench.evolutionStrip.collapse',
            )}
            data-testid="vs-evo-strip-toggle"
            onClick={() => setCollapsed((v) => !v)}
          />
          <FluentIcon name="branch" />
          <strong className="vs-capsule-label">
            {t('imageStudio.workbench.evolutionStrip.title')}
          </strong>
          {statsText && <span className="vs-muted">{statsText}</span>}
        </div>

        <div className="vs-evo-strip__actions">
          {branches.length > 1 && !collapsed && (
            <Select
              size="small"
              className="vs-evo-strip__branch-select"
              aria-label={t('imageStudio.workbench.evolutionStrip.branchSelect')}
              value={selectedBranchId}
              data-testid="vs-evo-strip-branch-select"
              onChange={(event) => setSelectedBranchId(event.target.value)}
            >
              <option value="all">{t('imageStudio.workbench.evolutionStrip.allBranches')}</option>
              {branches.map((br) => (
                <option key={br.branchId} value={br.branchId}>
                  {`${br.branchName} (${br.nodeCount})`}
                </option>
              ))}
            </Select>
          )}
          {activeNode && onOpenPickModal && siblingCandidates.length > 0 && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="grid" />}
              data-testid="vs-evo-strip-pick-btn"
              onClick={() => onOpenPickModal(activeNode, siblingCandidates)}
            >
              {t('imageStudio.workbench.evolutionStrip.pickBtn', {
                count: siblingCandidates.length,
              })}
            </Button>
          )}
          {activeNode && activeParent && onOpenCompare && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="splitHorizontal" />}
              data-testid="vs-evo-strip-compare-btn"
              onClick={() => onOpenCompare(activeParent, activeNode)}
            >
              {t('imageStudio.workbench.evolutionStrip.compareBtn')}
            </Button>
          )}
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="openInNew" />}
            data-testid="vs-evo-strip-expand-canvas-btn"
            onClick={onOpenBranchCanvas}
          >
            {t('imageStudio.workbench.evolutionStrip.expandCanvas')}
          </Button>
        </div>
      </div>

      <CollapseMotion visible={!collapsed}>
        <div id={bodyId} className="vs-collapse-motion">
          <div className="vs-evo-strip__body">
            {visibleNodes.length === 0 ? (
              <p className="vs-muted vs-evo-strip__empty">
                {t('imageStudio.workbench.evolutionStrip.empty')}
              </p>
            ) : (
              <>
                <div className="vs-evo-strip__rail" role="list" data-testid="vs-evo-strip-rail">
                  {visibleNodes.map((node, index) => {
                    const isFocused = node.id === effectiveActiveId;
                    const parentNode = node.parentId ? (nodeById.get(node.parentId) ?? null) : null;
                    const diffSummary = parentNode
                      ? computeLocalNodeDiff(parentNode, node).summary
                      : t('imageStudio.workbench.evolutionStrip.diffNone');
                    const thumbSrc = node.relativePath
                      ? studioMediaUrl(projectPath, node.relativePath)
                      : null;
                    const versionLabel = node.label || `v${index + 1}`;
                    return (
                      <Tooltip key={node.id} label={`${versionLabel} · ${diffSummary}`}>
                        <Button
                          appearance="transparent"
                          size="small"
                          type="button"
                          role="listitem"
                          className={[
                            'vs-evo-strip__node',
                            isFocused ? 'vs-evo-strip__node--active' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          aria-current={isFocused ? 'true' : undefined}
                          data-testid={`vs-evo-strip-node-${node.id}`}
                          onClick={() => onSelectNode(node)}
                        >
                          <div className="vs-evo-strip__thumb">
                            {thumbSrc ? (
                              <SafeVisualImage
                                compact
                                src={thumbSrc}
                                alt={versionLabel}
                                rail={node.rail}
                                scopeKey={`evo-strip-${projectPath}-${node.id}`}
                                className="vs-evo-thumb-safe"
                                t={t}
                              />
                            ) : (
                              <FluentIcon name="image" />
                            )}
                            {isFocused && (
                              <span
                                className="vs-evo-focus-dot"
                                aria-label={t('imageStudio.workbench.evolutionStrip.currentNode')}
                              />
                            )}
                          </div>
                          <div className="vs-evo-strip__meta">
                            <span className="vs-evo-strip__label">{versionLabel}</span>
                            {node.adoptionBadges.length > 0 && (
                              <span className="vs-evo-strip__badges">
                                {node.adoptionBadges.map((b) => (
                                  <Badge key={b} size="small" appearance="tint" color="brand">
                                    {adoptionBadgeLabel(b, t)}
                                  </Badge>
                                ))}
                              </span>
                            )}
                          </div>
                        </Button>
                      </Tooltip>
                    );
                  })}
                </div>

                {activeNode && (
                  <div className="vs-evo-strip__footer">
                    <span
                      className="vs-muted vs-evo-strip__diff-line"
                      data-testid="vs-evo-strip-active-diff"
                    >
                      {activeParent
                        ? computeLocalNodeDiff(activeParent, activeNode).summary
                        : t('imageStudio.workbench.evolutionStrip.diffNone')}
                    </span>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="branch" />}
                      data-testid="vs-evo-strip-fork-btn"
                      onClick={() => onForkFromNode(activeNode)}
                    >
                      {t('imageStudio.workbench.evolutionStrip.forkFromHere')}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </CollapseMotion>
    </section>
  );
}
