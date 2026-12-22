import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { DeconStyleExemplarPack } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { InlineNotice } from '../../../shared/components/feedback';
import { Collapsible } from '../../../shared/components/Collapsible';
import {
  hasStyleExemplarsBridge,
  loadDeconStyleExemplarPack,
  mutateStyleExemplars,
} from '../../../shared/api/styleExemplarsApi';
import { useToastStore } from '../../../shared/store/toastStore';
import { StyleExemplarLibraryPanel } from './StyleExemplarLibraryPanel';

export interface StyleExemplarDeconHostProps {
  jobId?: string;
  materialRef?: string;
  projectPath?: string;
  currentProjectName: string | null;
  isStyleOnly: boolean;
  legacyStyleBlock: ReactNode;
  onOpenWritingRules?: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function StyleExemplarDeconHost({
  jobId,
  materialRef,
  projectPath,
  currentProjectName,
  isStyleOnly,
  legacyStyleBlock,
  onOpenWritingRules,
  t,
}: StyleExemplarDeconHostProps) {
  const showToast = useToastStore((s) => s.showToast);
  const [exemplarPack, setExemplarPack] = useState<DeconStyleExemplarPack | null>(null);
  const [hiddenByTrack, setHiddenByTrack] = useState(false);
  const [binding, setBinding] = useState(false);
  const [justBound, setJustBound] = useState(false);

  useEffect(() => {
    setJustBound(false);
  }, [jobId, projectPath]);

  const loadPack = useCallback(async () => {
    if (!jobId || !hasStyleExemplarsBridge()) {
      setExemplarPack(null);
      setHiddenByTrack(false);
      return;
    }
    const res = await loadDeconStyleExemplarPack(jobId, projectPath);
    if (res.ok) {
      setExemplarPack(res.exemplarPack);
      setHiddenByTrack(res.hiddenByTrack);
    }
  }, [jobId, projectPath]);

  useEffect(() => {
    void loadPack();
  }, [loadPack]);

  const mutatePack = async (nextExemplars: DeconStyleExemplarPack['exemplars']) => {
    if (!jobId || !exemplarPack) return;
    setExemplarPack({ ...exemplarPack, exemplars: nextExemplars });
    const res = await mutateStyleExemplars({
      action: 'mutate_decon_exemplars',
      jobId,
      ...(projectPath ? { projectPath } : {}),
      exemplars: nextExemplars,
    });
    if (!res.ok) {
      showToast(res.error ?? t('decon.exemplars.mutateFailed'), 'error');
      await loadPack();
      return;
    }
    if (res.exemplarPack) setExemplarPack(res.exemplarPack);
  };

  const handleBind = async () => {
    if (!jobId || !projectPath || binding) return;
    setBinding(true);
    try {
      const res = await mutateStyleExemplars({
        action: 'bind_from_decon',
        jobId,
        projectPath,
      });
      if (res.ok) {
        setJustBound(true);
        showToast(t('decon.exemplars.bindDone'), 'success');
      } else showToast(res.error ?? t('decon.exemplars.bindFailed'), 'error');
    } finally {
      setBinding(false);
    }
  };

  const hasSurface = Boolean(exemplarPack) || hiddenByTrack;

  return (
    <>
      {justBound && (
        <InlineNotice intent="success" compact data-testid="decon-style-bound-notice">
          <Badge size="small" appearance="tint" color="success">
            {t('decon.style.boundBadge')}
          </Badge>
          {onOpenWritingRules && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="openInNew" />}
              onClick={onOpenWritingRules}
              data-decon-action="open-writing-rules"
            >
              {t('decon.style.openWritingRules')}
            </Button>
          )}
        </InlineNotice>
      )}
      {hasSurface && (
        <StyleExemplarLibraryPanel
          mode="decon"
          bookTitle={exemplarPack?.bookTitle ?? null}
          materialRef={exemplarPack?.materialRef ?? materialRef}
          jobId={jobId}
          projectPath={projectPath}
          currentProjectName={currentProjectName}
          hiddenByTrack={hiddenByTrack}
          exemplars={exemplarPack?.exemplars ?? []}
          sourceProperNouns={exemplarPack?.sourceProperNouns ?? []}
          binding={binding}
          onBindToProject={handleBind}
          onTogglePin={(id, nextPinned) => {
            if (!exemplarPack) return;
            void mutatePack(
              exemplarPack.exemplars.map((item) =>
                item.id === id ? { ...item, pinned: nextPinned } : item,
              ),
            );
          }}
          onExclude={(id) => {
            if (!exemplarPack) return;
            void mutatePack(
              exemplarPack.exemplars.map((item) =>
                item.id === id ? { ...item, excluded: true, pinned: false } : item,
              ),
            );
          }}
          onRestore={(id) => {
            if (!exemplarPack) return;
            void mutatePack(
              exemplarPack.exemplars.map((item) =>
                item.id === id ? { ...item, excluded: false } : item,
              ),
            );
          }}
          onRefreshAfterPick={loadPack}
          t={t}
        />
      )}
      {isStyleOnly && hasSurface ? (
        <Collapsible
          className="se-collapsible"
          headerClassName="se-collapsible-trigger"
          bodyClassName="se-collapsible-body"
          header={t('decon.exemplars.statsOverviewToggle')}
          data-testid="decon-style-only-stats-collapse"
        >
          {legacyStyleBlock}
        </Collapsible>
      ) : (
        legacyStyleBlock
      )}
    </>
  );
}
