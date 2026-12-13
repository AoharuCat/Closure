import { ImageStudioBranchCanvasModal } from './ImageStudioBranchCanvasModal';
import { ImageStudioCompareModal } from './ImageStudioCompareModal';
import { ImageStudioPickModal } from './ImageStudioPickModal';
import type { EvolutionGraphNode, ProjectEvolutionGraphResult } from './studioEvolutionBridge';

export interface ComposerEvolutionModalsProps {
  projectId: string;
  projectPath: string;
  isSandboxShowcase: boolean;
  graph: ProjectEvolutionGraphResult;
  activeNodeId: string | null;
  branchCanvasOpen: boolean;
  onCloseBranchCanvas: () => void;
  comparePair: { left: EvolutionGraphNode; right: EvolutionGraphNode } | null;
  onCloseCompare: () => void;
  onOpenCompareFromCanvas: (left: EvolutionGraphNode, right: EvolutionGraphNode) => void;
  pickCandidates: readonly EvolutionGraphNode[] | null;
  onClosePick: () => void;
  onSelectNode: (node: EvolutionGraphNode) => void;
  onForkFromNode: (node: EvolutionGraphNode) => void;
  onGraphMutated: () => Promise<void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function ComposerEvolutionModals({
  projectId,
  projectPath,
  isSandboxShowcase,
  graph,
  activeNodeId,
  branchCanvasOpen,
  onCloseBranchCanvas,
  comparePair,
  onCloseCompare,
  onOpenCompareFromCanvas,
  pickCandidates,
  onClosePick,
  onSelectNode,
  onForkFromNode,
  onGraphMutated,
  t,
}: ComposerEvolutionModalsProps) {
  return (
    <>
      <ImageStudioBranchCanvasModal
        open={branchCanvasOpen}
        onClose={onCloseBranchCanvas}
        projectId={projectId}
        projectPath={projectPath}
        graph={graph}
        activeNodeId={activeNodeId}
        isSandboxShowcase={isSandboxShowcase}
        onSelectNode={onSelectNode}
        onForkFromNode={onForkFromNode}
        onOpenCompare={onOpenCompareFromCanvas}
        onGraphMutated={onGraphMutated}
        t={t}
      />

      <ImageStudioCompareModal
        open={Boolean(comparePair)}
        onClose={onCloseCompare}
        projectId={projectId}
        projectPath={projectPath}
        leftNode={comparePair?.left ?? null}
        rightNode={comparePair?.right ?? null}
        allNodes={graph.nodes}
        onPickNode={(node) => {
          onSelectNode(node);
          onCloseCompare();
        }}
        t={t}
      />

      <ImageStudioPickModal
        open={Boolean(pickCandidates)}
        onClose={onClosePick}
        projectId={projectId}
        projectPath={projectPath}
        candidates={pickCandidates ?? []}
        activeNodeId={activeNodeId}
        isSandboxShowcase={isSandboxShowcase}
        onSelectFocus={onSelectNode}
        onMutated={onGraphMutated}
        t={t}
      />
    </>
  );
}
