import { useCallback, useEffect, useRef, useState } from 'react';
import type { RestoreTrashEntryResult, TrashManifest } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Spinner,
} from '../../shared/components/fluent';
import { listDeleteTrash, restoreDeleteTrash } from '../../shared/api/safeDelete';
import { Collapsible } from '../../shared/components/Collapsible';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { syncWorkspaceAfterSafeDeleteMutation, useSafeDeleteStore } from './safeDeleteStore';
import { formatTrashManifestSummary } from './safeDeleteI18n';
import './safeDelete.css';

type TrashEntryWithRiskMeta = TrashManifest & {
  isNonLatest?: boolean;
  newerEntriesCount?: number;
  willOverwriteWholeFiles?: string[];
  modifiedAfterArchiveFiles?: string[];
};

type RestoreTrashResultWithAnchor = RestoreTrashEntryResult & {
  isNonLatest?: boolean;
  newerEntriesCount?: number;
  willOverwriteWholeFiles?: string[];
  modifiedAfterArchiveFiles?: string[];
  preRestoreGitCommitOid?: string;
  preRestoreGitCheckpointWarning?: string;
};

interface RestoreSuccessFeedback {
  message: string;
  shortOid?: string;
  warning?: string;
}

function countSqliteRows(entry: TrashManifest): number {
  return (entry.backedUpSqliteRows ?? []).reduce(
    (sum, tbl) => sum + (Array.isArray(tbl.rows) ? tbl.rows.length : 0),
    0,
  );
}

function resolveHumanTargetTitle(
  entry: TrashManifest,
  lookup: {
    cards?: ReadonlyArray<{ id: string; name?: string }>;
    chapters?: ReadonlyArray<{ id: string; title?: string }>;
    phases?: ReadonlyArray<{ id: string; title?: string }>;
  },
): string {
  const rawLabel = entry.target.label?.trim();
  const rawId = entry.target.id?.trim() || '';
  if (rawLabel && rawLabel !== rawId) {
    return rawLabel;
  }
  if (entry.target.kind === 'setting_card') {
    const matched = lookup.cards?.find((c) => c.id === rawId);
    if (matched?.name?.trim()) return matched.name.trim();
  } else if (entry.target.kind === 'chapter') {
    const matched = lookup.chapters?.find((c) => c.id === rawId);
    if (matched?.title?.trim()) return matched.title.trim();
  } else if (entry.target.kind === 'volume') {
    const matched = lookup.phases?.find((p) => p.id === rawId);
    if (matched?.title?.trim()) return matched.title.trim();
  }
  return rawLabel || rawId;
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) {
    const trimmed = err.message.trim();
    if (trimmed) return trimmed;
  } else if (typeof err === 'string') {
    const trimmed = err.trim();
    if (trimmed) return trimmed;
  } else if (err != null) {
    const str = String(err).trim();
    if (str && str !== '[object Object]') return str;
  }
  return fallback;
}

export function TrashRestoreDrawer() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const fallbackProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const assetCards = useAppStore(
    (s) => s.creativeFields.asset_cards as ReadonlyArray<{ id: string; name?: string }> | undefined,
  );
  const novelChapters = useAppStore((s) => s.novelChapters);
  const outlinePhases = useAppStore(
    (s) =>
      (
        s.creativeFields.outline as
          | { phases?: ReadonlyArray<{ id: string; title?: string }> }
          | undefined
      )?.phases,
  );
  const { t } = useI18n(resolvedLocale);
  const open = useSafeDeleteStore((s) => s.trashDrawerOpen);
  const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
  const rawDialogMotion = useDialogMotion(open);
  const dialogMotion = isJsdom
    ? { dialog: { surfaceMotion: null as null }, surface: { backdropMotion: null as null } }
    : rawDialogMotion;
  const storeProjectPath = useSafeDeleteStore((s) => s.trashProjectPath);
  const refreshToken = useSafeDeleteStore((s) => s.trashRefreshToken);
  const closeTrashDrawer = useSafeDeleteStore((s) => s.closeTrashDrawer);
  useModalStackRegistration('trash-restore-drawer', open, 'dialog', closeTrashDrawer);
  const effectiveProjectPath = storeProjectPath ?? fallbackProjectPath;

  const [entries, setEntries] = useState<TrashEntryWithRiskMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [restoringOpId, setRestoringOpId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [restoreFeedback, setRestoreFeedback] = useState<RestoreSuccessFeedback | null>(null);
  const [pendingConfirmEntry, setPendingConfirmEntry] = useState<{
    entry: TrashEntryWithRiskMeta;
    displayTitle: string;
  } | null>(null);

  const confirmRetained = useRetainedOpenValue(pendingConfirmEntry);
  const confirmDialogOpen = confirmRetained.open;
  const rawConfirmMotion = useDialogMotion(confirmDialogOpen);
  const confirmMotion = isJsdom
    ? { dialog: { surfaceMotion: null as null }, surface: { backdropMotion: null as null } }
    : rawConfirmMotion;
  const closeConfirmDialog = useCallback(() => {
    if (!restoringOpId) setPendingConfirmEntry(null);
  }, [restoringOpId]);
  useModalStackRegistration(
    'trash-non-latest-confirm-dialog',
    confirmDialogOpen,
    'confirm',
    closeConfirmDialog,
  );

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const restoreSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      restoreSeqRef.current += 1;
    };
  }, []);

  const isCurrentContext = useCallback(
    (originProjectPath: string, originAppProjectPath: string | null) => {
      if (!mountedRef.current) return false;
      const safeState = useSafeDeleteStore.getState();
      if (!safeState.trashDrawerOpen) return false;
      const liveApp = useAppStore.getState().currentProject?.path ?? null;
      const liveEffective = safeState.trashProjectPath ?? liveApp;
      return (
        sameProjectPath(liveEffective, originProjectPath) &&
        sameProjectPath(liveApp, originAppProjectPath)
      );
    },
    [],
  );

  const loadEntries = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    if (!effectiveProjectPath) {
      setEntries([]);
      setLoading(false);
      return;
    }
    const originProjectPath = effectiveProjectPath;
    const originAppProjectPath = useAppStore.getState().currentProject?.path ?? null;
    const isStillLatest = () =>
      reqSeqRef.current === seq && isCurrentContext(originProjectPath, originAppProjectPath);
    setLoading(true);
    setErrorText(null);
    try {
      const res = await listDeleteTrash({ projectPath: originProjectPath, limit: 100 });
      if (!isStillLatest()) return;
      setEntries(Array.isArray(res.entries) ? (res.entries as TrashEntryWithRiskMeta[]) : []);
    } catch (err) {
      if (!isStillLatest()) return;
      const msg = extractErrorMessage(err, t('overviewSetup.safeDelete_unknownIpcError'));
      setErrorText(t('overviewSetup.safeDelete_operationFailedToast', { error: msg }));
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [effectiveProjectPath, isCurrentContext, t]);

  useEffect(() => {
    reqSeqRef.current += 1;
    restoreSeqRef.current += 1;
    setEntries([]);
    setLoading(false);
    setRestoringOpId(null);
    setErrorText(null);
    setRestoreFeedback(null);
    setPendingConfirmEntry(null);
  }, [effectiveProjectPath]);

  const prevOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      reqSeqRef.current += 1;
      restoreSeqRef.current += 1;
      setLoading(false);
      setRestoringOpId(null);
      setPendingConfirmEntry(null);
      return;
    }
    if (!wasOpen) {
      setEntries([]);
      setErrorText(null);
      setRestoreFeedback(null);
    }
    void loadEntries();
  }, [open, refreshToken, loadEntries]);

  const executeRestore = async (entry: TrashEntryWithRiskMeta) => {
    if (!effectiveProjectPath || restoringOpId) return;
    const originProjectPath = effectiveProjectPath;
    const originAppProjectPath = useAppStore.getState().currentProject?.path ?? null;
    const restoreSeq = ++restoreSeqRef.current;
    const isStillCurrent = () =>
      restoreSeqRef.current === restoreSeq &&
      isCurrentContext(originProjectPath, originAppProjectPath);
    setRestoringOpId(entry.opId);
    setErrorText(null);
    setRestoreFeedback(null);
    setPendingConfirmEntry(null);
    try {
      const res = (await restoreDeleteTrash({
        projectPath: originProjectPath,
        opId: entry.opId,
      })) as RestoreTrashResultWithAnchor;
      if (!isStillCurrent()) return;
      if (!res.ok) {
        const msg = res.error ?? t('overviewSetup.safeDelete_unknownIpcError');
        const bannerText = t('overviewSetup.safeDelete_trashRestoreFailedToast', { error: msg });
        setErrorText(bannerText);
        useToastStore.getState().showToast(bannerText, 'error');
        return;
      }
      await syncWorkspaceAfterSafeDeleteMutation({ projectPath: originProjectPath });
      if (!isStillCurrent()) return;
      const shortOid =
        typeof res.preRestoreGitCommitOid === 'string' && res.preRestoreGitCommitOid.trim()
          ? res.preRestoreGitCommitOid.trim().slice(0, 7)
          : '';
      const anchorWarnRaw =
        typeof res.preRestoreGitCheckpointWarning === 'string' &&
        res.preRestoreGitCheckpointWarning.trim()
          ? res.preRestoreGitCheckpointWarning.trim()
          : '';
      const successMessage = shortOid
        ? t('overviewSetup.safeDelete_trashRestoreSuccessWithAnchorToast', {
            opId: res.opId,
            files: res.restoredFiles.length,
            rows: res.restoredSqliteRows,
            oid: shortOid,
          })
        : t('overviewSetup.safeDelete_trashRestoreSuccessToast', {
            opId: res.opId,
            files: res.restoredFiles.length,
            rows: res.restoredSqliteRows,
          });
      setRestoreFeedback({
        message: successMessage,
        shortOid: shortOid || undefined,
        warning: anchorWarnRaw
          ? t('overviewSetup.safeDelete_trashRestoreAnchorWarnNote', { reason: anchorWarnRaw })
          : undefined,
      });
      useToastStore.getState().showToast(successMessage, 'success');
      await loadEntries();
    } catch (err) {
      if (!isStillCurrent()) return;
      const msg = extractErrorMessage(err, t('overviewSetup.safeDelete_unknownIpcError'));
      const bannerText = t('overviewSetup.safeDelete_trashRestoreFailedToast', { error: msg });
      setErrorText(bannerText);
      useToastStore.getState().showToast(bannerText, 'error');
    } finally {
      if (mountedRef.current && restoreSeqRef.current === restoreSeq) {
        setRestoringOpId((prev) => (prev === entry.opId ? null : prev));
      }
    }
  };

  const handleRestoreClick = (entry: TrashEntryWithRiskMeta, displayTitle: string) => {
    if (!effectiveProjectPath || restoringOpId) return;
    if (entry.isNonLatest === true) {
      setPendingConfirmEntry({ entry, displayTitle });
      return;
    }
    void executeRestore(entry);
  };

  return (
    <>
      <Dialog
        open={open}
        {...dialogMotion.dialog}
        onOpenChange={(_, data) => {
          if (!data.open && !restoringOpId && !pendingConfirmEntry) closeTrashDrawer();
        }}
      >
        <DialogSurface
          {...dialogMotion.surface}
          className="safe-delete-trash-dialog"
          data-testid="trash-restore-drawer"
        >
          <DialogBody>
            <DialogTitle>{t('overviewSetup.safeDelete_trashDrawerTitle')}</DialogTitle>
            <DialogContent className="safe-delete-content">
              <p className="safe-delete-safety-bar__desc">
                {t('overviewSetup.safeDelete_trashDrawerSubtitle')}
              </p>

              {restoreFeedback && (
                <MessageBar
                  intent="success"
                  layout="multiline"
                  role="status"
                  data-testid="trash-restore-success-banner"
                >
                  <MessageBarBody>
                    <span>{restoreFeedback.message}</span>
                    {restoreFeedback.shortOid && (
                      <>
                        {' '}
                        <Badge
                          appearance="tint"
                          color="informative"
                          data-testid="trash-restore-git-anchor-badge"
                        >
                          {t('overviewSetup.safeDelete_trashRestoreGitAnchorBadge', {
                            oid: restoreFeedback.shortOid,
                          })}
                        </Badge>
                      </>
                    )}
                  </MessageBarBody>
                </MessageBar>
              )}

              {restoreFeedback?.warning && (
                <MessageBar
                  intent="warning"
                  layout="multiline"
                  role="status"
                  data-testid="trash-restore-anchor-warning"
                >
                  <MessageBarBody>{restoreFeedback.warning}</MessageBarBody>
                </MessageBar>
              )}

              {errorText && (
                <MessageBar
                  intent="error"
                  layout="multiline"
                  role="alert"
                  data-testid="trash-restore-error-banner"
                >
                  <MessageBarBody>{errorText}</MessageBarBody>
                </MessageBar>
              )}

              {loading ? (
                <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Spinner size="tiny" />
                  <span>{t('overviewSetup.safeDelete_trashLoading')}</span>
                </div>
              ) : entries.length === 0 ? (
                <div className="safe-delete-safety-bar" data-testid="trash-empty-state">
                  <div className="safe-delete-safety-bar__head">
                    <FluentIcon name="archive" />
                    <span>{t('overviewSetup.safeDelete_trashEmptyTitle')}</span>
                  </div>
                  <p className="safe-delete-safety-bar__desc">
                    {t('overviewSetup.safeDelete_trashEmptyDesc')}
                  </p>
                </div>
              ) : (
                <div className="safe-delete-trash-list">
                  {entries.map((entry) => {
                    const fileCount = entry.backedUpFiles?.length ?? 0;
                    const tableCount = entry.backedUpSqliteRows?.length ?? 0;
                    const rowCount = countSqliteRows(entry);
                    const isRestoring = restoringOpId === entry.opId;
                    const createdLabel = entry.createdAt
                      ? new Date(entry.createdAt).toLocaleString(resolvedLocale)
                      : '';
                    const displayTitle = resolveHumanTargetTitle(entry, {
                      cards: assetCards,
                      chapters: novelChapters,
                      phases: outlinePhases,
                    });
                    const humanBackupSummary =
                      rowCount > 0
                        ? t('overviewSetup.safeDelete_trashFilesWithRowsSummary', {
                            files: fileCount,
                            rows: rowCount,
                          })
                        : t('overviewSetup.safeDelete_trashFilesSummary', {
                            files: fileCount,
                          });
                    return (
                      <div
                        key={entry.opId}
                        className="safe-delete-trash-item"
                        data-testid={`trash-entry-${entry.opId}`}
                      >
                        <div className="safe-delete-trash-item__head">
                          <Badge
                            appearance="tint"
                            color={
                              entry.operationKind === 'chapter_rollback' ? 'warning' : 'danger'
                            }
                          >
                            {t(
                              entry.operationKind === 'chapter_rollback'
                                ? 'overviewSetup.safeDelete_trashKindRollback'
                                : 'overviewSetup.safeDelete_trashKindSafeDelete',
                            )}
                          </Badge>
                          <Badge appearance="outline">
                            {t(`overviewSetup.safeDelete_targetKind_${entry.target.kind}`)}
                          </Badge>
                          <strong
                            className="safe-delete-trash-item__title"
                            data-testid={`trash-entry-title-${entry.opId}`}
                          >
                            {displayTitle}
                          </strong>
                          {entry.isNonLatest === true && (
                            <Badge
                              appearance="tint"
                              color="warning"
                              data-testid={`trash-non-latest-badge-${entry.opId}`}
                            >
                              {t('overviewSetup.safeDelete_trashNonLatestBadge')}
                            </Badge>
                          )}
                          {entry.restoredAt && (
                            <Badge appearance="tint" color="success">
                              {t('overviewSetup.safeDelete_trashRestoredBadge')}
                            </Badge>
                          )}
                        </div>

                        <p className="safe-delete-trash-item__summary">
                          {formatTrashManifestSummary(entry, displayTitle, t)}
                        </p>

                        {entry.isNonLatest === true && (
                          <p
                            className="safe-delete-disabled-hint"
                            data-testid={`trash-non-latest-hint-${entry.opId}`}
                          >
                            <FluentIcon name="warning" />
                            <span>{t('overviewSetup.safeDelete_trashNonLatestInlineHint')}</span>
                          </p>
                        )}

                        <div className="safe-delete-trash-item__footer">
                          <span>
                            {humanBackupSummary}
                            {createdLabel ? ` · ${createdLabel}` : ''}
                          </span>
                          <Button
                            size="small"
                            appearance="primary"
                            icon={<FluentIcon name="undo" />}
                            disabled={Boolean(restoringOpId)}
                            data-testid={`trash-restore-btn-${entry.opId}`}
                            onClick={() => {
                              handleRestoreClick(entry, displayTitle);
                            }}
                          >
                            {isRestoring
                              ? t('overviewSetup.safeDelete_trashRestoringBtn')
                              : t('overviewSetup.safeDelete_trashRestoreBtn')}
                          </Button>
                        </div>

                        <div
                          className="safe-delete-trash-item__tech"
                          data-testid={`trash-tech-details-${entry.opId}`}
                        >
                          <Collapsible
                            className="closure-disclosure"
                            headerClassName="safe-delete-trash-item__tech-trigger closure-disclosure__trigger"
                            bodyClassName="safe-delete-trash-item__tech-body"
                            chevron="start"
                            chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                            header={t('overviewSetup.safeDelete_trashTechDetailsToggle')}
                          >
                            <span>
                              {t('overviewSetup.safeDelete_trashTechOpIdLabel', {
                                opId: entry.opId,
                              })}
                            </span>
                            {entry.target.id && entry.target.id !== displayTitle && (
                              <span>
                                {t('overviewSetup.safeDelete_trashTechIdLabel', {
                                  id: entry.target.id,
                                })}
                              </span>
                            )}
                            {entry.preDeleteGitCommitOid && (
                              <span>
                                {t('overviewSetup.safeDelete_trashGitOidBadge', {
                                  oid: entry.preDeleteGitCommitOid.slice(0, 7),
                                })}
                              </span>
                            )}
                            <span>
                              {t('overviewSetup.safeDelete_trashTechSqliteLabel', {
                                tables: tableCount,
                                rows: rowCount,
                              })}
                            </span>
                          </Collapsible>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </DialogContent>

            <DialogActions fluid className="safe-delete-actions">
              <div className="safe-delete-actions-row">
                <Button
                  appearance="subtle"
                  className="safe-delete-actions__leading"
                  icon={<FluentIcon name="refresh" />}
                  disabled={loading || Boolean(restoringOpId)}
                  onClick={() => {
                    void loadEntries();
                  }}
                >
                  {t('overviewSetup.safeDelete_trashRefreshBtn')}
                </Button>
                <Button
                  appearance="secondary"
                  disabled={Boolean(restoringOpId)}
                  onClick={closeTrashDrawer}
                >
                  {t('overviewSetup.safeDelete_trashCloseBtn')}
                </Button>
              </div>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {confirmRetained.mounted && confirmRetained.value && (
        <Dialog
          open={confirmRetained.open}
          modalType="alert"
          {...confirmMotion.dialog}
          onOpenChange={(_, data) => {
            if (!data.open && !restoringOpId) setPendingConfirmEntry(null);
          }}
        >
          <DialogSurface
            {...confirmMotion.surface}
            className="closure-global-dialog closure-global-dialog--md"
            data-testid="trash-non-latest-confirm-dialog"
          >
            <DialogBody>
              <DialogTitle>{t('overviewSetup.safeDelete_trashNonLatestConfirmTitle')}</DialogTitle>
              <DialogContent className="safe-delete-content">
                <MessageBar intent="warning" layout="multiline" role="alert">
                  <MessageBarBody>
                    {t('overviewSetup.safeDelete_trashNonLatestConfirmLead', {
                      title: confirmRetained.value.displayTitle,
                    })}
                  </MessageBarBody>
                </MessageBar>

                {(confirmRetained.value.entry.newerEntriesCount ?? 0) > 0 && (
                  <p
                    className="safe-delete-safety-bar__desc"
                    data-testid="trash-non-latest-newer-count"
                  >
                    {t('overviewSetup.safeDelete_trashNonLatestNewerCount', {
                      count: confirmRetained.value.entry.newerEntriesCount ?? 0,
                    })}
                  </p>
                )}

                {(confirmRetained.value.entry.modifiedAfterArchiveFiles?.length ?? 0) > 0 && (
                  <p
                    className="safe-delete-safety-bar__desc"
                    data-testid="trash-non-latest-modified-count"
                  >
                    {t('overviewSetup.safeDelete_trashNonLatestModifiedAfter', {
                      count: confirmRetained.value.entry.modifiedAfterArchiveFiles?.length ?? 0,
                    })}
                  </p>
                )}

                {(confirmRetained.value.entry.willOverwriteWholeFiles?.length ?? 0) > 0 && (
                  <div
                    className="safe-delete-rollback-preview"
                    data-testid="trash-non-latest-overwrite-files"
                  >
                    <strong>{t('overviewSetup.safeDelete_trashNonLatestWholeFilesTitle')}</strong>
                    <ul>
                      {confirmRetained.value.entry.willOverwriteWholeFiles!.map((filePath) => (
                        <li key={filePath}>
                          <code>{filePath}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="safe-delete-safety-bar" data-testid="trash-non-latest-git-safety">
                  <div className="safe-delete-safety-bar__head">
                    <FluentIcon name="shield" />
                    <span>{t('overviewSetup.safeDelete_trashNonLatestGitSafetyNote')}</span>
                  </div>
                </div>
              </DialogContent>

              <DialogActions fluid className="safe-delete-actions">
                <div className="safe-delete-actions-row">
                  <Button
                    appearance="secondary"
                    disabled={Boolean(restoringOpId)}
                    data-testid="trash-non-latest-cancel-btn"
                    onClick={closeConfirmDialog}
                  >
                    {t('overviewSetup.safeDelete_cancelBtn')}
                  </Button>
                  <Button
                    appearance="primary"
                    icon={<FluentIcon name="undo" />}
                    disabled={Boolean(restoringOpId)}
                    data-testid="trash-non-latest-confirm-btn"
                    onClick={() => {
                      if (pendingConfirmEntry) void executeRestore(pendingConfirmEntry.entry);
                    }}
                  >
                    {t('overviewSetup.safeDelete_trashNonLatestConfirmBtn')}
                  </Button>
                </div>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </>
  );
}
