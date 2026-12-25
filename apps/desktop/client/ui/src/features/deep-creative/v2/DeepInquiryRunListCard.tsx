import { useCallback, useState, type MouseEvent } from 'react';
import type {
  DeepInquiryControlResult,
  DeepInquiryRunSummary,
  DeleteDeepInquiryRunResult,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { isDeepInquiryRunArchived } from '../../../shared/api/deepInquiryApi';
import {
  Badge,
  Button,
  DangerButton,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Tooltip,
} from '../../../shared/components/fluent';
import { ContextMenu, type ContextMenuItem } from '../../../shared/components/ContextMenu';
import { useDialogMotion } from '../../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../../shared/store/modalStackStore';
import { deriveRunStatusLamp } from './DeepInquiryWorkbench';

export interface DeepInquiryRunListCardProps {
  run: DeepInquiryRunSummary;
  onOpen: (runId: string) => void;
  onArchive: (runId: string) => Promise<DeepInquiryControlResult | null>;
  onUnarchive: (runId: string) => Promise<DeepInquiryControlResult | null>;
  onDelete: (runId: string) => Promise<DeleteDeepInquiryRunResult | null>;
}

function isJsdomEnv(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
}

export function DeepInquiryRunListCard({
  run,
  onOpen,
  onArchive,
  onUnarchive,
  onDelete,
}: DeepInquiryRunListCardProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);

  const archived = isDeepInquiryRunArchived(run);
  const lamp = deriveRunStatusLamp(run, t);
  const motion = useDialogMotion(deleteDialogOpen);

  const branchPill = (() => {
    const meta = run.branchMetadata;
    if (!meta || meta.workspaceMode !== 'branch_workspace') return null;
    if (meta.mergeStatus === 'active') {
      return {
        status: meta.mergeStatus,
        color: 'informative' as const,
        label: t('deepInquiryPanorama.branchMerge.listPillActive'),
        title: meta.branchName ?? run.runId,
      };
    }
    if (meta.mergeStatus === 'ready_clean') {
      return {
        status: meta.mergeStatus,
        color: 'success' as const,
        label: t('deepInquiryPanorama.branchMerge.listPillReadyClean'),
        title: meta.branchName ?? run.runId,
      };
    }
    if (meta.mergeStatus === 'ready_conflict') {
      return {
        status: meta.mergeStatus,
        color: 'warning' as const,
        label: t('deepInquiryPanorama.branchMerge.listPillReadyConflict'),
        title: meta.branchName ?? run.runId,
      };
    }
    return null;
  })();

  const closeDeleteDialog = useCallback(() => {
    if (!actionBusy) setDeleteDialogOpen(false);
  }, [actionBusy]);

  useModalStackRegistration(
    `di-delete-run-dialog-${run.runId}`,
    deleteDialogOpen,
    'confirm',
    closeDeleteDialog,
  );

  const handleToggleArchive = async () => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      if (archived) {
        await onUnarchive(run.runId);
      } else {
        await onArchive(run.runId);
      }
    } finally {
      setActionBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await onDelete(run.runId);
      if (res?.ok) {
        setDeleteDialogOpen(false);
      }
    } finally {
      setActionBusy(false);
    }
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setContextMenuPos({ x: event.clientX, y: event.clientY });
  };

  const contextMenuItems: ContextMenuItem[] = [
    {
      type: 'item',
      label: t('deepCreative.v2.runActions.open'),
      icon: 'open_in_new',
      onClick: () => onOpen(run.runId),
    },
    archived
      ? {
          type: 'item',
          label: t('deepCreative.v2.runActions.unarchive'),
          icon: 'refresh',
          disabled: actionBusy,
          onClick: () => void handleToggleArchive(),
        }
      : {
          type: 'item',
          label: t('deepCreative.v2.runActions.archive'),
          icon: 'history',
          disabled: actionBusy,
          onClick: () => void handleToggleArchive(),
        },
    { type: 'separator' },
    {
      type: 'item',
      label: t('deepCreative.v2.runActions.delete'),
      icon: 'delete',
      danger: true,
      disabled: actionBusy,
      onClick: () => setDeleteDialogOpen(true),
    },
  ];

  const dialogMotionProps = isJsdomEnv() ? { surfaceMotion: null as null } : motion.dialog;
  const surfaceMotionProps = isJsdomEnv() ? { backdropMotion: null as null } : motion.surface;
  const archiveLabel = archived
    ? t('deepCreative.v2.runActions.unarchive')
    : t('deepCreative.v2.runActions.archive');
  const deleteLabel = t('deepCreative.v2.runActions.delete');

  return (
    <>
      <div
        className="di-run-row"
        data-run-id={run.runId}
        data-lamp-tier={lamp.tier}
        data-archived={archived ? 'true' : 'false'}
        onContextMenu={handleContextMenu}
      >
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="di-run-row__trigger"
          onClick={() => onOpen(run.runId)}
        >
          <span className={lamp.lampClass} aria-hidden="true" />
          <div className="di-run-row__main">
            <strong className="di-run-row__title">{run.title}</strong>
            <span className="di-run-row__question">{run.rootQuestion}</span>
          </div>
          {branchPill && (
            <Badge
              appearance="tint"
              color={branchPill.color}
              size="small"
              shape="rounded"
              icon={<FluentIcon name="branch" />}
              className="di-run-row__branch-badge"
              data-testid={`di-run-branch-badge-${run.runId}`}
              data-branch-merge-status={branchPill.status}
              title={branchPill.title}
            >
              {branchPill.label}
            </Badge>
          )}
          <span className="di-run-row__status">{lamp.label}</span>
        </Button>

        <div className="di-run-row__actions">
          <Tooltip label={archiveLabel}>
            <Button
              type="button"
              size="small"
              appearance="subtle"
              disabled={actionBusy}
              icon={<FluentIcon name={archived ? 'undo' : 'archive'} />}
              aria-label={archiveLabel}
              data-testid={
                archived ? `di-run-unarchive-${run.runId}` : `di-run-archive-${run.runId}`
              }
              onClick={(event) => {
                event.stopPropagation();
                void handleToggleArchive();
              }}
            />
          </Tooltip>
          <Tooltip label={deleteLabel}>
            <DangerButton
              type="button"
              size="small"
              appearance="subtle"
              disabled={actionBusy}
              icon={<FluentIcon name="delete" />}
              aria-label={deleteLabel}
              data-testid={`di-run-delete-${run.runId}`}
              onClick={(event) => {
                event.stopPropagation();
                setDeleteDialogOpen(true);
              }}
            />
          </Tooltip>
        </div>
      </div>

      {contextMenuPos && (
        <ContextMenu
          x={contextMenuPos.x}
          y={contextMenuPos.y}
          items={contextMenuItems}
          onClose={() => setContextMenuPos(null)}
        />
      )}

      <Dialog
        open={deleteDialogOpen}
        modalType="alert"
        onOpenChange={(_, data) => {
          if (!data.open) closeDeleteDialog();
        }}
        {...dialogMotionProps}
      >
        <DialogSurface
          layer="confirm"
          className="closure-global-dialog closure-global-dialog--sm"
          data-testid={`di-delete-dialog-${run.runId}`}
          {...surfaceMotionProps}
        >
          <DialogBody>
            <DialogTitle>{t('deepCreative.v2.runActions.deleteConfirmTitle')}</DialogTitle>
            <DialogContent>
              <p className="closure-dialog-description">
                {t('deepCreative.v2.runActions.deleteConfirmMessage', { title: run.title })}
              </p>
            </DialogContent>
            <DialogActions>
              <Button
                type="button"
                appearance="secondary"
                disabled={actionBusy}
                onClick={closeDeleteDialog}
              >
                {t('deepCreative.controls.cancel')}
              </Button>
              <DangerButton
                type="button"
                appearance="primary"
                disabled={actionBusy}
                data-testid={`di-delete-confirm-${run.runId}`}
                onClick={() => void handleConfirmDelete()}
              >
                {actionBusy
                  ? t('deepCreative.v2.runActions.deleting')
                  : t('deepCreative.v2.runActions.deleteConfirmBtn')}
              </DangerButton>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}
