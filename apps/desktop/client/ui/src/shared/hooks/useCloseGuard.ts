import {
  prepareCloseSaveParticipants,
  discardCloseSaveParticipants,
} from './closeSaveParticipants';
import { useEffect } from 'react';
import { useAppStore } from '../store/appStore';
import {
  discardUnresolvedPendingEditFailures,
  flushAllPendingEdits,
  hasPendingEdits,
} from '../store/pendingEditCoordinator';
import { useToastStore } from '../store/toastStore';
import { requestConfirm } from '../components/shells/requestConfirm';
import { translate, translateOr } from '../i18n/useI18n';

export const FLUSH_PENDING_EDITS_EVENT = 'closure:flush-pending-edits';

/**
 * Flush any currently focused form input/textarea whose edits only commit on
 * `onBlur` (e.g. Setting CardForm, ProvenanceForm, CraftCardDetail) and notify
 * debounced editors listening to `closure:flush-pending-edits`.
 */
export function flushFocusedEditableElement(options?: { restoreFocus?: boolean }): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(FLUSH_PENDING_EDITS_EVENT));
  }
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) {
    return;
  }
  if (active.disabled || active.readOnly || active.getAttribute('role') === 'combobox') {
    return;
  }
  const start = active.selectionStart;
  const end = active.selectionEnd;
  active.blur();
  if (options?.restoreFocus && document.contains(active)) {
    try {
      active.focus({ preventScroll: true });
      if (start !== null && end !== null) {
        active.setSelectionRange(start, end);
      }
    } catch {
      // Ignore selection range errors on non-text input types (e.g. number)
    }
  }
}

export async function flushAllBeforeSaveOrCommit(options?: { restoreFocus?: boolean }): Promise<{
  failed: string[];
  participantFailures: string[];
  pendingEditFailures: string[];
  error?: string;
}> {
  flushFocusedEditableElement(options);
  const participantFailures = await prepareCloseSaveParticipants();
  const pendingReceipt = await flushAllPendingEdits({ throwOnError: false });
  const { failed, error } = await useAppStore.getState().flushDirty();
  const pendingEditFailures = [...pendingReceipt.failedKeys];
  const combinedError =
    error ?? (pendingReceipt.errors.length > 0 ? pendingReceipt.errors.join('; ') : undefined);
  return { failed, participantFailures, pendingEditFailures, error: combinedError };
}

/**
 * App-window close guard. R5 + Wave 2 CRUD #10 + W4A PendingEditCoordinator：先触发聚焦控件失焦、
 * 注册的 `closeSaveParticipants` 与 `pendingEditCoordinator` 刷盘，再走统一 `flushDirty`
 * （文本 tab + 章节元数据 + 项目 meta + 场景图的同一失败契约）。保存失败默认留窗：关窗丢稿必须是一次显式选择。
 */
export function useCloseGuard() {
  useEffect(() => {
    const api = window.closureDesktop;
    if (!api?.system?.onBeforeClose) return;

    let preparing = false;
    const unsubscribe = api.system.onBeforeClose(async (payload) => {
      // Immediately acknowledge renderer liveness so main cancels its dead-renderer watchdog
      // before slow flushes or blocking `window.confirm` prompts run.
      try {
        api.system.ackBeforeClose?.();
      } catch {
        // Ignore bridge errors so close guard can still flush and prompt cleanly.
      }
      if (preparing) return;
      preparing = true;
      let confirmed = false;
      const state = useAppStore.getState();
      const t = (key: string, vars?: Record<string, string | number>) =>
        translate(state.resolvedLocale, key, vars);
      const tOr = (key: string, fallback: string, vars?: Record<string, string | number>) =>
        translateOr(state.resolvedLocale, key, fallback, vars);
      try {
        const {
          failed,
          participantFailures: studioFailed,
          pendingEditFailures,
          error,
        } = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
        const latest = useAppStore.getState();
        const hasRunningDecon =
          typeof payload?.hasActiveDecon === 'boolean'
            ? payload.hasActiveDecon
            : (latest.deconJobs ?? []).some((j) => j.status === 'running') ||
              Object.values(latest.deconProgress ?? {}).some((e) => e.status === 'running');
        const confirmDeconIfNeeded = async (): Promise<boolean> => {
          if (!hasRunningDecon || payload?.activeWorkQuitConfirmed) return true;
          return requestConfirm({
            title: t('decon.title'),
            message: t('fileEditor.deconRunningOnClose'),
            variant: 'warning',
          });
        };
        const ordinaryPending = latest.hasUnsavedProjectChanges() || hasPendingEdits();
        if (
          failed.length === 0 &&
          !error &&
          studioFailed.length === 0 &&
          pendingEditFailures.length === 0 &&
          !ordinaryPending
        ) {
          if (!(await confirmDeconIfNeeded())) return;
          api.system.confirmClose();
          confirmed = true;
          return;
        }
        const names = [
          ...failed.map((p: string) => p.split(/[\\/]/).pop()),
          ...studioFailed.map((key) => t(key)),
          ...pendingEditFailures.map((key) => tOr(key, key)),
        ].join(', ');
        const hasNamedFailures =
          failed.length > 0 || studioFailed.length > 0 || pendingEditFailures.length > 0;
        const message = hasNamedFailures
          ? t('fileEditor.saveFailedOnClose', { names })
          : t('fileEditor.projectUnsavedOnClose');
        if (window.confirm(message)) {
          if (!(await confirmDeconIfNeeded())) return;
          discardCloseSaveParticipants();
          discardUnresolvedPendingEditFailures();
          api.system.confirmClose();
          confirmed = true;
        } else {
          useToastStore
            .getState()
            .showToast(
              hasNamedFailures
                ? t('fileEditor.saveFailedToast', { names })
                : t('fileEditor.projectUnsavedToast'),
              'error',
            );
        }
      } catch {
        useToastStore.getState().showToast(t('fileEditor.projectUnsavedToast'), 'error');
      } finally {
        preparing = false;
        if (!confirmed) {
          try {
            api.system.cancelClose?.();
          } catch {
            // Ignore bridge errors when notifying main that close was cancelled.
          }
        }
      }
    });

    return unsubscribe;
  }, []);
}
