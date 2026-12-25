import { useCallback, useEffect, useState } from 'react';
import { Badge, FluentIcon, Button } from '../../shared/components/fluent';
import { requestConfirm, showAppToast } from '../../shared/components/shells';
import {
  executeTurnReverseUndo,
  hasSafeRenameAndUndoBridge,
  listTurnWriteJournals,
  type ExecuteTurnReverseUndoIpcResult,
  type TurnWriteEntryDto,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { refreshProjectDocument } from '../../shared/store/projectSubscription';
import { normalizePath } from '../../shared/utils/paths';
import { localizeCocreationError } from './helpers';
import './cocreation.css';
import { AlertBanner } from '../../shared/components/feedback';

export interface TurnReverseUndoActionProps {
  projectPath?: string;
  sessionId?: string;
  turnId: string;
  disabled?: boolean;
  initialEntries?: readonly TurnWriteEntryDto[];
  onUndone?: (result: ExecuteTurnReverseUndoIpcResult) => void;
}

export function TurnReverseUndoAction({
  projectPath: explicitProjectPath,
  sessionId: explicitSessionId,
  turnId,
  disabled = false,
  initialEntries,
  onUndone,
}: TurnReverseUndoActionProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeSessionId = useAppStore((s) => s.agentSessionId ?? '');
  const { t } = useI18n(storeLocale);

  const projectPath = explicitProjectPath || storeProjectPath;
  const sessionId = explicitSessionId || storeSessionId;
  const bridgeReady = hasSafeRenameAndUndoBridge();

  const [entries, setEntries] = useState<readonly TurnWriteEntryDto[]>(() => initialEntries ?? []);
  const [busy, setBusy] = useState(false);
  const [undoReport, setUndoReport] = useState<ExecuteTurnReverseUndoIpcResult | null>(null);

  useEffect(() => {
    setUndoReport(null);
    if (!bridgeReady || !projectPath || !sessionId || !turnId || disabled) {
      setEntries([]);
      return;
    }
    if (initialEntries !== undefined) {
      setEntries(initialEntries);
      return;
    }
    let active = true;
    void listTurnWriteJournals({ projectPath, sessionId, turnId })
      .then((res) => {
        if (active) setEntries(res.entries);
      })
      .catch(() => {
        if (active) setEntries([]);
      });
    return () => {
      active = false;
    };
  }, [bridgeReady, disabled, initialEntries, projectPath, sessionId, turnId]);

  const handleReverseUndo = useCallback(async () => {
    if (!projectPath || !sessionId || !turnId || busy || entries.length === 0) return;
    const confirmed = await requestConfirm({
      title: t('cocreation.turnUndo.confirmTitle'),
      message: t('cocreation.turnUndo.confirmMessage', { count: entries.length }),
      confirmLabel: t('cocreation.turnUndo.confirmAction'),
      cancelLabel: t('cocreation.common.cancel'),
      variant: 'warning',
    });
    if (!confirmed) return;

    setBusy(true);
    try {
      const report = await executeTurnReverseUndo({
        projectPath,
        sessionId,
        turnId,
      });
      setUndoReport(report);
      if (report.restored.length > 0) {
        const state = useAppStore.getState();
        if (sameProjectPath(state.currentProject?.path, projectPath)) {
          const normProject = normalizePath(projectPath).replace(/\/+$/, '');
          for (const item of report.restored) {
            if (!item.targetPath) continue;
            const cleanRel = item.targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
            const fullPath = normalizePath(`${normProject}/${cleanRel}`);
            if (item.action === 'removed-created-file') {
              state.closeFilesUnder?.(fullPath);
            } else {
              const normTarget = normalizeProjectPathForCompare(fullPath);
              const openTab = state.openFiles?.find(
                (f) => normalizeProjectPathForCompare(f.path) === normTarget,
              );
              if (openTab) {
                await Promise.resolve(state.reloadFile?.(openTab.path)).catch(() => undefined);
              }
            }
          }
          await refreshProjectDocument(useAppStore, projectPath, {
            hydrate: false,
            forceFullReload: true,
          }).catch(() => undefined);
          await Promise.resolve(useAppStore.getState().refreshWordCount?.()).catch(() => undefined);
        }
      }
      onUndone?.(report);
      if (report.status === 'all_restored') {
        setEntries([]);
        showAppToast({
          level: 'success',
          message: t('cocreation.turnUndo.toast.allRestored', {
            count: report.restored.length,
          }),
        });
      } else if (report.status === 'partial_with_skips' || report.status === 'all_skipped') {
        showAppToast({
          level: 'warning',
          message: t('cocreation.turnUndo.toast.partialWithSkips', {
            restored: report.restored.length,
            skipped: report.skipped.length,
          }),
        });
      } else if (report.status === 'failed') {
        showAppToast({
          level: 'error',
          message: t('cocreation.turnUndo.toast.failed', { count: report.failed.length }),
        });
      }
    } catch (err) {
      showAppToast({
        level: 'error',
        message: localizeCocreationError(err, t, 'cocreation.common.actionFailed'),
      });
    } finally {
      setBusy(false);
    }
  }, [busy, entries.length, onUndone, projectPath, sessionId, t, turnId]);

  const hasSafeSkips =
    undoReport !== null &&
    (undoReport.status === 'partial_with_skips' || undoReport.status === 'all_skipped') &&
    undoReport.skipped.length > 0;

  if (!bridgeReady || (entries.length === 0 && !hasSafeSkips)) return null;

  return (
    <>
      {entries.length > 0 && (
        <span className="cc-turn-undo-wrap">
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="agent-msg-meta-btn"
            disabled={busy || disabled}
            data-testid={`turn-reverse-undo-btn-${turnId}`}
            title={t('cocreation.turnUndo.tooltip', { count: entries.length })}
            aria-label={t('cocreation.turnUndo.button', { count: entries.length })}
            onClick={() => void handleReverseUndo()}
          >
            <FluentIcon name="undo" width={12} height={12} />{' '}
            {t('cocreation.turnUndo.button', { count: entries.length })}
          </Button>
        </span>
      )}

      {hasSafeSkips && undoReport && (
        <div
          className="cc-turn-undo-notice"
          data-testid={`turn-reverse-undo-skip-notice-${turnId}`}
        >
          <AlertBanner
            intent="warning"
            role="status"
            title={
              <>
                {t('cocreation.turnUndo.skipNoticeTitle', {
                  skipped: undoReport.skipped.length,
                  restored: undoReport.restored.length,
                })}
              </>
            }
          >
            <span>{t('cocreation.turnUndo.skipNoticeDesc')}</span>
            <ul className="cc-turn-undo-skip-list">
              {undoReport.skipped.map((item) => (
                <li key={item.entryId}>
                  <span>{item.targetPath}</span>{' '}
                  <Badge size="small" appearance="tint" color="warning">
                    {t(`cocreation.turnUndo.skipReason.${item.reason}`)}
                  </Badge>
                </li>
              ))}
            </ul>
          </AlertBanner>
        </div>
      )}
    </>
  );
}

export default TurnReverseUndoAction;
