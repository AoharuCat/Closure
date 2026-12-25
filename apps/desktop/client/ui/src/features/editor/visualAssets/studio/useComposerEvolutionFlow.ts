import { useCallback, useEffect, useMemo, useState } from 'react';
import type { VisualAssetRecord, VisualProviderEngine } from '@closure/shared-contracts';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { studioMediaUrl } from './studioMediaUrl';
import { resolveProjectAllowedRail } from './visualStudioWave6Helpers';
import {
  buildLocalEvolutionGraphFromAssets,
  studioEvolutionBridge,
  type EvolutionGraphNode,
} from './studioEvolutionBridge';

export interface UseComposerEvolutionFlowInput {
  readonly projectId: string;
  readonly projectPath: string;
  readonly engine: VisualProviderEngine;
  readonly width: number;
  readonly height: number;
  readonly steps: number;
  readonly stopAnlas: number;
  readonly isSandboxShowcase: boolean;
  readonly onApplyNodePrompt: (
    prompt: string,
    negativePrompt?: string,
    lineage?: { readonly parentAssetId?: string | null; readonly branchId?: string | null },
  ) => void;
  readonly onNotice: (notice: { intent: 'success' | 'error'; message: string }) => void;
  readonly t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Coordinates single-image branch evolution graph, compact strip focus,
 * full-window branch canvas, cross-branch compare modal, and candidate picker.
 */
export function useComposerEvolutionFlow({
  projectId,
  projectPath,
  engine,
  width,
  height,
  steps,
  stopAnlas,
  isSandboxShowcase,
  onApplyNodePrompt,
  onNotice,
  t,
}: UseComposerEvolutionFlowInput) {
  const visualAssets = useVisualStudioStore((s) => s.visualAssets);
  const storeGraph = useVisualStudioStore((s) => s.visualEvolutionGraph);
  const storeActiveNodeId = useVisualStudioStore((s) => s.visualActiveEvolutionNodeId);
  const writingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const authoritativeAllowAdult = useVisualStudioStore((s) => s.visualAuthoritativeAllowAdult);
  const refreshVisualAssets = useVisualStudioStore((s) => s.refreshVisualAssets);
  const refreshVisualEvolutionGraph = useVisualStudioStore((s) => s.refreshVisualEvolutionGraph);
  const setVisualActiveEvolutionNodeId = useVisualStudioStore(
    (s) => s.setVisualActiveEvolutionNodeId,
  );

  const [localActiveNodeId, setLocalActiveNodeId] = useState<string | null>(storeActiveNodeId);
  const [branchCanvasOpen, setBranchCanvasOpen] = useState(false);
  const [comparePair, setComparePair] = useState<{
    left: EvolutionGraphNode;
    right: EvolutionGraphNode;
  } | null>(null);
  const [pickCandidates, setPickCandidates] = useState<readonly EvolutionGraphNode[] | null>(null);

  const allowedRail = useMemo(
    () => resolveProjectAllowedRail(writingRulesByPath, projectPath, authoritativeAllowAdult),
    [writingRulesByPath, projectPath, authoritativeAllowAdult],
  );

  useEffect(() => {
    if (projectId) {
      void refreshVisualEvolutionGraph?.({ projectId, projectPath });
    }
  }, [projectId, projectPath, refreshVisualEvolutionGraph]);

  const activeNodeId = localActiveNodeId ?? storeActiveNodeId;

  const effectiveGraph = useMemo(() => {
    if (storeGraph && storeGraph.projectId === projectId && storeGraph.nodes.length > 0) {
      return storeGraph;
    }
    return buildLocalEvolutionGraphFromAssets({
      projectId,
      assets: visualAssets ?? [],
      activeNodeId,
      mainBranchLabel: t('imageStudio.workbench.branchCanvas.mainBranch'),
    });
  }, [storeGraph, projectId, visualAssets, activeNodeId, t]);

  const focusedNode = useMemo(() => {
    if (!activeNodeId) return effectiveGraph.nodes[effectiveGraph.nodes.length - 1] ?? null;
    return (
      effectiveGraph.nodes.find((n) => n.id === activeNodeId) ??
      effectiveGraph.nodes[effectiveGraph.nodes.length - 1] ??
      null
    );
  }, [effectiveGraph.nodes, activeNodeId]);

  const focusedPreviewSrc = useMemo(() => {
    if (!focusedNode?.relativePath) return null;
    return studioMediaUrl(projectPath, focusedNode.relativePath);
  }, [focusedNode?.relativePath, projectPath]);

  const handleSelectNode = useCallback(
    (node: EvolutionGraphNode) => {
      setLocalActiveNodeId(node.id);
      setVisualActiveEvolutionNodeId?.(node.id);
      if (node.prompt) {
        onApplyNodePrompt(node.prompt, node.negativePrompt);
      }
    },
    [setVisualActiveEvolutionNodeId, onApplyNodePrompt],
  );

  const refreshGraphAndAssets = useCallback(async () => {
    await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
    await refreshVisualEvolutionGraph?.({ projectId, projectPath });
  }, [refreshVisualAssets, refreshVisualEvolutionGraph, projectId, projectPath, allowedRail]);

  const handleForkFromNode = useCallback(
    async (node: EvolutionGraphNode) => {
      if (isSandboxShowcase) return;
      handleSelectNode(node);
      const res = await studioEvolutionBridge.evolutionFork({
        projectId,
        projectPath,
        parentNodeId: node.id,
        prompt: node.prompt,
        negativePrompt: node.negativePrompt,
        derivationKind: 'variant',
        width,
        height,
        steps,
        engine,
        stopAnlas,
        createProposal: false,
      });
      if (!res.ok) {
        if (!res.unavailable) {
          onNotice({ intent: 'error', message: res.error });
        }
        return;
      }
      onApplyNodePrompt(node.prompt ?? '', node.negativePrompt, {
        parentAssetId: node.assetId ?? node.id,
        branchId: res.data.branchId ?? node.branchId ?? null,
      });
      onNotice({
        intent: 'success',
        message: t('imageStudio.workbench.branchCanvas.forkCreated', {
          name: res.data.branchName,
        }),
      });
      await refreshGraphAndAssets();
    },
    [
      isSandboxShowcase,
      handleSelectNode,
      onApplyNodePrompt,
      projectId,
      projectPath,
      width,
      height,
      steps,
      engine,
      stopAnlas,
      onNotice,
      t,
      refreshGraphAndAssets,
    ],
  );

  const handleToolCompleted = useCallback(
    async (created: VisualAssetRecord[]) => {
      await refreshGraphAndAssets();
      const first = created[0];
      if (first) {
        setLocalActiveNodeId(first.assetId);
        setVisualActiveEvolutionNodeId?.(first.assetId);
      }
    },
    [refreshGraphAndAssets, setVisualActiveEvolutionNodeId],
  );

  return {
    visualAssets: visualAssets ?? [],
    effectiveGraph,
    activeNodeId: focusedNode?.id ?? null,
    focusedNode,
    focusedPreviewSrc,
    hasExplicitFocus: Boolean(localActiveNodeId),
    branchCanvasOpen,
    setBranchCanvasOpen,
    comparePair,
    setComparePair,
    pickCandidates,
    setPickCandidates,
    handleSelectNode,
    handleForkFromNode,
    handleToolCompleted,
    refreshGraphAndAssets,
  };
}
