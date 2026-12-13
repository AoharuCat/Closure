import { useEffect, useState } from 'react';
import type { EvolutionAdoptionBadge } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  MessageBar,
  MessageBarBody,
} from '../../../../shared/components/fluent';
import { AppDialog } from '../../../../shared/components/shells';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import { invokeVisualAssetFavorite } from './visualStudioWave6Helpers';
import { studioEvolutionBridge, type EvolutionGraphNode } from './studioEvolutionBridge';

export interface ImageStudioPickModalProps {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectPath: string;
  candidates: readonly EvolutionGraphNode[];
  activeNodeId: string | null;
  isSandboxShowcase?: boolean;
  onSelectFocus: (node: EvolutionGraphNode) => void;
  onMutated?: () => Promise<void> | void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Multi-Candidate Quick Picker Modal (`ImageStudioPickModal`):
 * Lets the author scan all candidates in a version/sibling group, star favorites,
 * switch active focus, or adopt directly as Cover / Portrait / Scene.
 */
export function ImageStudioPickModal({
  open,
  onClose,
  projectId,
  projectPath,
  candidates,
  activeNodeId,
  isSandboxShowcase = false,
  onSelectFocus,
  onMutated,
  t,
}: ImageStudioPickModalProps) {
  const [starredOverrides, setStarredOverrides] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    setStarredOverrides({});
    setBusyId(null);
    setNotice(null);
  }, [projectId, projectPath]);

  const handleToggleStar = async (node: EvolutionGraphNode) => {
    if (!node.assetId || isSandboxShowcase) return;
    const current = starredOverrides[node.id] ?? Boolean(node.favorite);
    const next = !current;
    setBusyId(node.id);
    setNotice(null);
    try {
      const res = await invokeVisualAssetFavorite({
        projectId,
        assetId: node.assetId,
        favorite: next,
      });
      if (!res.ok || !res.data.ok) {
        setNotice({
          intent: 'error',
          text: !res.ok ? res.error : res.data.error || t('imageStudio.unknown'),
        });
        return;
      }
      setStarredOverrides((prev) => ({ ...prev, [node.id]: res.data.favorite }));
      await onMutated?.();
    } finally {
      setBusyId(null);
    }
  };

  const handleAdopt = async (node: EvolutionGraphNode, badge: EvolutionAdoptionBadge) => {
    if (!node.assetId || isSandboxShowcase) return;
    setBusyId(node.id);
    setNotice(null);
    try {
      const res = await studioEvolutionBridge.evolutionBranchMutate({
        action: 'adopt',
        projectId,
        projectPath,
        assetId: node.assetId,
        badge,
      });
      if (!res.ok) {
        setNotice({ intent: 'error', text: res.error });
        return;
      }
      const badgeText =
        badge === 'cover'
          ? t('imageStudio.workbench.evolutionStrip.adoptedCover')
          : badge === 'portrait'
            ? t('imageStudio.workbench.evolutionStrip.adoptedPortrait')
            : t('imageStudio.workbench.evolutionStrip.adoptedScene');
      setNotice({
        intent: 'success',
        text: t('imageStudio.workbench.branchCanvas.adoptedSuccess', { badge: badgeText }),
      });
      await onMutated?.();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <AppDialog
      modalId="visual-candidate-pick-modal"
      open={open}
      onClose={onClose}
      size="lg"
      iconName="grid"
      title={t('imageStudio.workbench.pickModal.title')}
      subtitle={`${t('imageStudio.workbench.pickModal.countLabel', { count: candidates.length })} · ${t('imageStudio.workbench.pickModal.subtitle')}`}
      data-testid="vs-pick-modal"
    >
      <div className="vs-stack">
        {notice && (
          <MessageBar intent={notice.intent} data-testid="vs-pick-modal-notice">
            <MessageBarBody>{notice.text}</MessageBarBody>
          </MessageBar>
        )}

        {candidates.length === 0 ? (
          <p className="vs-muted">{t('imageStudio.workbench.pickModal.empty')}</p>
        ) : (
          <div className="vs-three-col" data-testid="vs-pick-modal-grid">
            {candidates.map((node) => {
              const isFocused = node.id === activeNodeId;
              const isStarred = starredOverrides[node.id] ?? Boolean(node.favorite);
              const isBusy = busyId === node.id;
              const src = node.relativePath ? studioMediaUrl(projectPath, node.relativePath) : null;
              return (
                <article
                  key={node.id}
                  className={[
                    'vs-surface-subtle vs-pick-card',
                    isFocused ? 'vs-pick-card--focused' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  data-testid={`vs-pick-card-${node.id}`}
                >
                  <SafeVisualImage
                    src={src}
                    alt={node.label || node.id}
                    rail={node.rail}
                    blurOverride="auto"
                    scopeKey={`pick-${node.id}`}
                    t={t}
                  />
                  <div className="vs-row-between">
                    <strong>{node.label || node.id}</strong>
                    {node.width && node.height ? (
                      <span className="vs-muted">{`${node.width}×${node.height}`}</span>
                    ) : null}
                  </div>
                  {node.adoptionBadges.length > 0 && (
                    <div className="vs-row vs-compact-row">
                      {node.adoptionBadges.map((b) => (
                        <Badge key={b} size="small" appearance="tint" color="brand">
                          {b === 'cover'
                            ? t('imageStudio.workbench.evolutionStrip.adoptedCover')
                            : b === 'portrait'
                              ? t('imageStudio.workbench.evolutionStrip.adoptedPortrait')
                              : t('imageStudio.workbench.evolutionStrip.adoptedScene')}
                        </Badge>
                      ))}
                    </div>
                  )}
                  <div className="vs-row vs-compact-row">
                    <Button
                      size="small"
                      appearance={isFocused ? 'primary' : 'secondary'}
                      data-testid={`vs-pick-focus-${node.id}`}
                      onClick={() => {
                        onSelectFocus(node);
                        onClose();
                      }}
                    >
                      {t('imageStudio.workbench.pickModal.setFocus')}
                    </Button>
                    {node.assetId && (
                      <Button
                        size="small"
                        appearance={isStarred ? 'secondary' : 'subtle'}
                        aria-pressed={isStarred}
                        disabled={isBusy || isSandboxShowcase}
                        icon={<FluentIcon name="sparkle" filled={isStarred} />}
                        data-testid={`vs-pick-star-${node.id}`}
                        onClick={() => void handleToggleStar(node)}
                      >
                        {t(
                          isStarred
                            ? 'imageStudio.workbench.pickModal.starred'
                            : 'imageStudio.workbench.pickModal.star',
                        )}
                      </Button>
                    )}
                  </div>
                  {node.assetId && (
                    <div className="vs-row vs-compact-row">
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={isBusy || isSandboxShowcase}
                        onClick={() => void handleAdopt(node, 'cover')}
                      >
                        {t('imageStudio.workbench.pickModal.adoptCover')}
                      </Button>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={isBusy || isSandboxShowcase}
                        onClick={() => void handleAdopt(node, 'portrait')}
                      >
                        {t('imageStudio.workbench.pickModal.adoptPortrait')}
                      </Button>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={isBusy || isSandboxShowcase}
                        onClick={() => void handleAdopt(node, 'scene')}
                      >
                        {t('imageStudio.workbench.pickModal.adoptScene')}
                      </Button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </AppDialog>
  );
}
