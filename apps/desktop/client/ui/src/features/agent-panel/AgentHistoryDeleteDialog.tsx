import './agent-history.css';
import { useCallback, useRef, useState } from 'react';
import { Checkbox } from '../../shared/components/fluent';
import { DeleteConfirmDialog } from '../model-settings/DeleteConfirmDialog';
import {
  getSessionDeletePreview,
  listAgentSessions,
  type AgentSessionMeta,
} from '../../shared/api/agent';
import { estimateCascadeChildCount } from '../../shared/store/projectRunBusy';

export type PendingSessionDelete = {
  id: string;
  title: string;
  derived: 'child' | 'stub' | null;
  cascadeCount: number;
  cascadeChecked: boolean;
  cascadeLoading: boolean;
  draftCount: number;
  draftTitles: string[];
  deleteDraftsChecked: boolean;
  draftPreviewLoading: boolean;
};

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export function useAgentHistoryDelete(options: {
  sessions: AgentSessionMeta[];
  projectPath: string | undefined;
  deleteAgentSession: (
    sessionId: string,
    opts?: { cascade?: boolean; deleteDrafts?: boolean },
  ) => Promise<void>;
  t: TranslateFn;
}) {
  const { sessions, projectPath, deleteAgentSession, t } = options;
  const [pendingDelete, setPendingDelete] = useState<PendingSessionDelete | null>(null);
  const draftPreviewSeqRef = useRef(0);

  const fetchDraftPreview = useCallback(
    (sessionId: string, targetProjectPath: string | undefined, cascade: boolean) => {
      const reqSeq = ++draftPreviewSeqRef.current;
      if (!targetProjectPath) {
        setPendingDelete((prev) =>
          prev && prev.id === sessionId
            ? { ...prev, draftCount: 0, draftTitles: [], draftPreviewLoading: false }
            : prev,
        );
        return;
      }
      void getSessionDeletePreview(
        sessionId,
        targetProjectPath,
        cascade ? { cascade: true } : undefined,
      )
        .then((preview) => {
          if (draftPreviewSeqRef.current !== reqSeq) return;
          const draftCount =
            preview?.ok && typeof preview.draftCount === 'number' && preview.draftCount > 0
              ? preview.draftCount
              : 0;
          const draftTitles =
            preview?.ok && Array.isArray(preview.draftTitles)
              ? preview.draftTitles.filter(
                  (title: unknown): title is string =>
                    typeof title === 'string' && title.trim().length > 0,
                )
              : [];
          setPendingDelete((prev) =>
            prev && prev.id === sessionId
              ? {
                  ...prev,
                  draftCount,
                  draftTitles,
                  draftPreviewLoading: false,
                }
              : prev,
          );
        })
        .catch(() => {
          if (draftPreviewSeqRef.current !== reqSeq) return;
          setPendingDelete((prev) =>
            prev && prev.id === sessionId
              ? { ...prev, draftCount: 0, draftTitles: [], draftPreviewLoading: false }
              : prev,
          );
        });
    },
    [],
  );

  const openDeleteDialog = useCallback(
    (s: { id: string; title: string }, derivedKind: 'child' | 'stub' | null) => {
      const needsCascadeScan = derivedKind === null && Boolean(projectPath);
      const initialCascade = derivedKind === null;
      setPendingDelete({
        id: s.id,
        title: s.title || t('agent.untitledSession'),
        derived: derivedKind,
        cascadeCount: derivedKind === null ? estimateCascadeChildCount(s.id, sessions) : 0,
        cascadeChecked: true,
        cascadeLoading: needsCascadeScan,
        draftCount: 0,
        draftTitles: [],
        deleteDraftsChecked: true,
        draftPreviewLoading: Boolean(projectPath),
      });
      fetchDraftPreview(s.id, projectPath, initialCascade);
      if (!needsCascadeScan || !projectPath) return;
      void listAgentSessions(projectPath, { includeAllRoles: true })
        .then((allRows) => {
          setPendingDelete((prev) =>
            prev && prev.id === s.id && prev.derived === null
              ? {
                  ...prev,
                  cascadeCount: estimateCascadeChildCount(s.id, allRows),
                  cascadeLoading: false,
                }
              : prev,
          );
        })
        .catch(() => {
          setPendingDelete((prev) =>
            prev && prev.id === s.id && prev.derived === null
              ? { ...prev, cascadeLoading: false }
              : prev,
          );
        });
    },
    [fetchDraftPreview, projectPath, sessions, t],
  );

  const handleConfirmDelete = useCallback(() => {
    if (!pendingDelete || pendingDelete.cascadeLoading || pendingDelete.draftPreviewLoading) return;
    const cascade =
      pendingDelete.derived === null &&
      pendingDelete.cascadeChecked &&
      pendingDelete.cascadeCount > 0;
    const deleteOpts: { cascade?: boolean; deleteDrafts?: boolean } = {};
    if (cascade) deleteOpts.cascade = true;
    if (pendingDelete.draftCount > 0) {
      deleteOpts.deleteDrafts = pendingDelete.deleteDraftsChecked;
    }
    void deleteAgentSession(
      pendingDelete.id,
      Object.keys(deleteOpts).length > 0 ? deleteOpts : undefined,
    );
    draftPreviewSeqRef.current += 1;
    setPendingDelete(null);
  }, [deleteAgentSession, pendingDelete]);

  const handleCancelDelete = useCallback(() => {
    draftPreviewSeqRef.current += 1;
    setPendingDelete(null);
  }, []);

  const handleCascadeChange = useCallback(
    (nextCascade: boolean) => {
      if (!pendingDelete) return;
      const targetId = pendingDelete.id;
      setPendingDelete((prev) =>
        prev && prev.id === targetId
          ? {
              ...prev,
              cascadeChecked: nextCascade,
              draftPreviewLoading: Boolean(projectPath),
            }
          : prev,
      );
      fetchDraftPreview(targetId, projectPath, nextCascade);
    },
    [fetchDraftPreview, pendingDelete, projectPath],
  );

  const handleDeleteDraftsChange = useCallback((checked: boolean) => {
    setPendingDelete((prev) => (prev ? { ...prev, deleteDraftsChecked: checked } : prev));
  }, []);

  return {
    pendingDelete,
    openDeleteDialog,
    handleConfirmDelete,
    handleCancelDelete,
    handleCascadeChange,
    handleDeleteDraftsChange,
  };
}

export function AgentHistoryDeleteDialog(props: {
  pendingDelete: PendingSessionDelete | null;
  t: TranslateFn;
  onConfirm: () => void;
  onCancel: () => void;
  onCascadeChange: (checked: boolean) => void;
  onDeleteDraftsChange: (checked: boolean) => void;
}) {
  const { pendingDelete, t, onConfirm, onCancel, onCascadeChange, onDeleteDraftsChange } = props;
  return (
    <DeleteConfirmDialog
      open={pendingDelete !== null}
      title={t('agent.deleteSession')}
      description={
        pendingDelete
          ? pendingDelete.derived !== null
            ? t('agent.deleteDerivedSessionConfirm', {
                kind: t(
                  pendingDelete.derived === 'child' ? 'agent.childSessionBadge' : 'agent.chainStub',
                ),
                title: pendingDelete.title,
              })
            : t('agent.deleteSessionConfirm', { title: pendingDelete.title })
          : ''
      }
      confirmLabel={t('agent.deleteSessionAction')}
      cancelLabel={t('projects.cancel')}
      confirmDisabled={Boolean(pendingDelete?.cascadeLoading || pendingDelete?.draftPreviewLoading)}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      {pendingDelete !== null && pendingDelete.cascadeLoading && (
        <p className="agent-history-cascade-loading" data-testid="delete-session-cascade-loading">
          {t('agent.deleteSessionCheckingChildren')}
        </p>
      )}
      {pendingDelete !== null &&
        !pendingDelete.cascadeLoading &&
        pendingDelete.draftPreviewLoading && (
          <p className="agent-history-cascade-loading" data-testid="delete-session-drafts-loading">
            {t('agent.deleteSessionCheckingDrafts')}
          </p>
        )}
      {pendingDelete !== null &&
        pendingDelete.derived === null &&
        pendingDelete.cascadeCount > 0 && (
          <Checkbox
            className="delete-confirm-cascade"
            checked={pendingDelete.cascadeChecked}
            disabled={pendingDelete.cascadeLoading}
            onChange={(_, data) => onCascadeChange(data.checked === true)}
            label={t('agent.deleteSessionCascadeOption', { count: pendingDelete.cascadeCount })}
          />
        )}
      {pendingDelete !== null && pendingDelete.draftCount > 0 && (
        <div className="agent-history-delete-drafts" data-testid="delete-session-drafts-section">
          <Checkbox
            className="delete-confirm-drafts"
            checked={pendingDelete.deleteDraftsChecked}
            disabled={pendingDelete.cascadeLoading || pendingDelete.draftPreviewLoading}
            onChange={(_, data) => onDeleteDraftsChange(data.checked === true)}
            label={t('agent.deleteSessionDraftsOption', { count: pendingDelete.draftCount })}
          />
          <p className="agent-history-delete-drafts-hint">{t('agent.deleteSessionDraftsHint')}</p>
          {pendingDelete.draftTitles.length > 0 && (
            <ul
              className="agent-history-delete-drafts-list"
              data-testid="delete-session-drafts-list"
            >
              {pendingDelete.draftTitles.slice(0, 3).map((title, idx) => (
                <li
                  key={`${idx}-${title}`}
                  className="agent-history-delete-drafts-item"
                  title={title}
                >
                  {title}
                </li>
              ))}
              {pendingDelete.draftCount > Math.min(3, pendingDelete.draftTitles.length) && (
                <li className="agent-history-delete-drafts-more">
                  {t('agent.deleteSessionDraftsMore', {
                    count: pendingDelete.draftCount - Math.min(3, pendingDelete.draftTitles.length),
                  })}
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </DeleteConfirmDialog>
  );
}
