import { useEffect, useRef, useState } from 'react';
import type { EvolutionAdoptionBadge } from '@closure/shared-contracts';
import { Button, FluentIcon, Input } from '../../../../shared/components/fluent';
import { SlideIn } from '../../../../shared/components/motion';
import { studioEvolutionBridge, type EvolutionGraphNode } from './studioEvolutionBridge';

function adoptionBadgeLabel(
  badge: EvolutionAdoptionBadge,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (badge === 'cover') return t('imageStudio.workbench.evolutionStrip.adoptedCover');
  if (badge === 'portrait') return t('imageStudio.workbench.evolutionStrip.adoptedPortrait');
  return t('imageStudio.workbench.evolutionStrip.adoptedScene');
}

export interface ImageStudioBranchInspectorProps {
  projectId: string;
  projectPath: string;
  selectedNode: EvolutionGraphNode | null;
  visible?: boolean;
  inspectedDiffSummary: string | null;
  isSandboxShowcase: boolean;
  onForkFromNode: (node: EvolutionGraphNode) => Promise<void> | void;
  onGraphMutated?: () => Promise<void> | void;
  onNotice: (notice: { intent: 'success' | 'error'; text: string } | null) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function ImageStudioBranchInspector({
  projectId,
  projectPath,
  selectedNode,
  visible,
  inspectedDiffSummary,
  isSandboxShowcase,
  onForkFromNode,
  onGraphMutated,
  onNotice,
  t,
}: ImageStudioBranchInspectorProps) {
  const [renamingBranchId, setRenamingBranchId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [mutating, setMutating] = useState(false);
  const lastNodeRef = useRef<EvolutionGraphNode | null>(selectedNode);
  if (selectedNode) {
    lastNodeRef.current = selectedNode;
  }
  const activeNode = selectedNode ?? lastNodeRef.current;
  const isVisible = visible ?? Boolean(selectedNode);
  const selectedNodeId = selectedNode?.id ?? null;

  useEffect(() => {
    setRenamingBranchId(null);
    setRenameDraft('');
  }, [selectedNodeId, isVisible]);

  const handleAdopt = async (badge: EvolutionAdoptionBadge) => {
    if (!isVisible || !activeNode?.assetId || isSandboxShowcase) return;
    setMutating(true);
    onNotice(null);
    try {
      const res = await studioEvolutionBridge.evolutionBranchMutate({
        action: 'adopt',
        projectId,
        projectPath,
        assetId: activeNode.assetId,
        badge,
      });
      if (!res.ok) {
        onNotice({ intent: 'error', text: res.error });
        return;
      }
      onNotice({
        intent: 'success',
        text: t('imageStudio.workbench.branchCanvas.adoptedSuccess', {
          badge: adoptionBadgeLabel(badge, t),
        }),
      });
      await onGraphMutated?.();
    } finally {
      setMutating(false);
    }
  };

  const handleCommitRename = async () => {
    if (!isVisible) return;
    const branchId = renamingBranchId;
    const trimmed = renameDraft.trim();
    if (!branchId || !trimmed || isSandboxShowcase) return;
    setMutating(true);
    onNotice(null);
    try {
      const res = await studioEvolutionBridge.evolutionBranchMutate({
        action: 'rename',
        projectId,
        projectPath,
        branchId,
        name: trimmed,
      });
      if (!res.ok) {
        onNotice({ intent: 'error', text: res.error });
        return;
      }
      setRenamingBranchId(null);
      onNotice({
        intent: 'success',
        text: t('imageStudio.workbench.branchCanvas.branchRenamed', { name: trimmed }),
      });
      await onGraphMutated?.();
    } finally {
      setMutating(false);
    }
  };

  const handleDeleteBranch = async () => {
    if (!isVisible || !activeNode?.branchId || isSandboxShowcase) return;
    setMutating(true);
    onNotice(null);
    const branchName = activeNode.branchName || activeNode.branchId;
    try {
      const res = await studioEvolutionBridge.evolutionBranchMutate({
        action: 'delete',
        projectId,
        projectPath,
        branchId: activeNode.branchId,
      });
      if (!res.ok) {
        onNotice({ intent: 'error', text: res.error });
        return;
      }
      onNotice({
        intent: 'success',
        text: t('imageStudio.workbench.branchCanvas.branchDeleted', { name: branchName }),
      });
      await onGraphMutated?.();
    } finally {
      setMutating(false);
    }
  };

  if (!activeNode) return null;

  return (
    <SlideIn visible={isVisible} from="right" unmountOnExit>
      <div
        className="vs-branch-inspector"
        data-testid="vs-branch-canvas-inspector"
        inert={!isVisible}
        aria-hidden={!isVisible || undefined}
      >
        <div className="vs-stack-sm vs-flex-grow">
          <div className="vs-row vs-compact-row">
            <strong>{activeNode.label || activeNode.id}</strong>
            {inspectedDiffSummary && (
              <span className="vs-muted" data-testid="vs-branch-hover-diff">
                {`${t('imageStudio.workbench.branchCanvas.diffHeader')}: ${inspectedDiffSummary}`}
              </span>
            )}
          </div>
          {renamingBranchId && (
            <div className="vs-row vs-compact-row">
              <Input
                size="small"
                value={renameDraft}
                placeholder={t('imageStudio.workbench.branchCanvas.renamePlaceholder')}
                data-testid="vs-branch-rename-input"
                onChange={(_, data) => setRenameDraft(data.value)}
              />
              <Button
                size="small"
                appearance="primary"
                disabled={mutating || !renameDraft.trim()}
                data-testid="vs-branch-rename-save-btn"
                onClick={() => void handleCommitRename()}
              >
                {t('imageStudio.workbench.branchCanvas.saveRename')}
              </Button>
            </div>
          )}
        </div>

        <div className="vs-row vs-compact-row">
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="branch" />}
            disabled={mutating || isSandboxShowcase}
            data-testid="vs-branch-fork-selected-btn"
            onClick={() => void onForkFromNode(activeNode)}
          >
            {t('imageStudio.workbench.branchCanvas.forkAction')}
          </Button>
          {activeNode.assetId && (
            <>
              <Button
                size="small"
                appearance="subtle"
                disabled={mutating || isSandboxShowcase}
                onClick={() => void handleAdopt('cover')}
              >
                {t('imageStudio.workbench.branchCanvas.adoptAsCover')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                disabled={mutating || isSandboxShowcase}
                onClick={() => void handleAdopt('portrait')}
              >
                {t('imageStudio.workbench.branchCanvas.adoptAsPortrait')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                disabled={mutating || isSandboxShowcase}
                onClick={() => void handleAdopt('scene')}
              >
                {t('imageStudio.workbench.branchCanvas.adoptAsScene')}
              </Button>
            </>
          )}
          {activeNode.branchId && (
            <>
              <Button
                size="small"
                appearance="subtle"
                disabled={mutating || isSandboxShowcase}
                onClick={() => {
                  setRenamingBranchId(activeNode.branchId ?? null);
                  setRenameDraft(activeNode.branchName ?? '');
                }}
              >
                {t('imageStudio.workbench.branchCanvas.renameBranch')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                disabled={mutating || isSandboxShowcase}
                onClick={() => void handleDeleteBranch()}
              >
                {t('imageStudio.workbench.branchCanvas.deleteBranch')}
              </Button>
            </>
          )}
        </div>
      </div>
    </SlideIn>
  );
}
