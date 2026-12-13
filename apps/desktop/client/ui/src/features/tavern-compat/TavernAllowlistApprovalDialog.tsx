import { useCallback, useEffect, useRef, useState } from 'react';
import type { TavernAllowlistDecision } from '@closure/shared-contracts';
import { Button, CounterBadge, DangerButton, Spinner } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { CopyIconButton } from '../../shared/components/motion';
import { AppDialog, showAppToast } from '../../shared/components/shells';
import { tavernResolveAllowlist } from '../../shared/api/tavernCompatApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { isSameCanonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import {
  useTavernCompatStore,
  type TavernAllowlistPrompt,
} from '../../shared/store/tavernCompatStore';
import { TAVERN_MODAL_IDS } from './tavernCompatConstants';
import { getTavernErrorMessage } from './tavernCompatI18n';

const MAX_DISPLAY_PATH_LEN = 120;

function truncatePath(rawPath: string): string {
  if (rawPath.length <= MAX_DISPLAY_PATH_LEN) return rawPath;
  return `${rawPath.slice(0, MAX_DISPLAY_PATH_LEN - 1)}…`;
}

/**
 * App-level blocking approval dialog for sandbox plugin outbound network requests.
 * Priority `'confirm'` ensures it rises above `SettingsDialog`, `TavernWorkbenchDialog`,
 * and triggers `TavernSandboxPanelDrawer`'s `isTopModal` auto-suspend so native
 * `WebContentsView` layers never occlude the user's security decision.
 */
export function TavernAllowlistApprovalDialog() {
  const queue = useTavernCompatStore((s) => s.pendingAllowlistQueue);
  const dequeueAllowlistRequest = useTavernCompatStore((s) => s.dequeueAllowlistRequest);
  const currentProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  const head = queue[0] ?? null;
  const open = head !== null;

  // Retain the last displayed item while closing so `AppDialog` exit motion never flashes empty.
  const [retained, setRetained] = useState<TavernAllowlistPrompt | null>(head);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    if (head) {
      setRetained(head);
    }
  }, [head]);

  useEffect(() => {
    setErrorMessage(null);
  }, [head?.requestId]);

  const decide = useCallback(
    async (decision: TavernAllowlistDecision) => {
      const target = useTavernCompatStore.getState().pendingAllowlistQueue[0];
      if (!target || busyRef.current) return;

      const initialApp = useAppStore.getState();
      const projectPath = initialApp.currentProject?.path ?? '';
      const capturedEpoch = initialApp.projectOpenEpoch;
      if (!projectPath) {
        dequeueAllowlistRequest(target.requestId);
        return;
      }

      busyRef.current = true;
      setBusy(true);
      setErrorMessage(null);
      try {
        const result = await tavernResolveAllowlist({
          action: 'resolve_pending',
          requestId: target.requestId,
          projectPath,
          scriptId: target.scriptId,
          hostname: target.hostname,
          decision,
        });
        const latestApp = useAppStore.getState();
        const stillSameProject =
          latestApp.projectOpenEpoch === capturedEpoch &&
          isSameCanonicalProjectPath(latestApp.currentProject?.path ?? null, projectPath);
        if (!stillSameProject) {
          return;
        }
        if (!result.ok) {
          const localizedError = getTavernErrorMessage(t, result.code, result.error);
          setErrorMessage(localizedError);
          showAppToast({ level: 'error', message: localizedError });
          dequeueAllowlistRequest(target.requestId);
          return;
        }
        useTavernCompatStore.setState({ allowlistEntries: result.entries });
        dequeueAllowlistRequest(target.requestId);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [dequeueAllowlistRequest, t],
  );

  const active = head ?? retained;
  const displayPath = active ? truncatePath(active.path || '/') : '/';
  const copyUrl = active ? `${active.method} https://${active.hostname}${active.path || '/'}` : '';
  const hasMultiple = queue.length > 1;
  const canSubmit = Boolean(head && currentProjectPath && !busy);

  return (
    <AppDialog
      modalId={TAVERN_MODAL_IDS.allowlist}
      open={open}
      onClose={() => {
        // Alert modal: explicit user decision required so main-process webRequest promise never hangs.
      }}
      priority="confirm"
      modalType="alert"
      size="md"
      tone="warning"
      iconName="globe"
      closeOnBackdropClick={false}
      closeOnEscape={false}
      showCloseButton={false}
      title={t('tavernCompat.allowlist.dialogTitle')}
      headerActions={
        hasMultiple ? (
          <CounterBadge
            appearance="filled"
            color="important"
            count={queue.length}
            size="small"
            aria-label={t('tavernCompat.allowlist.queueBadge', { index: 1, total: queue.length })}
          />
        ) : undefined
      }
      data-testid="tavern-allowlist-approval-dialog"
      footer={
        <>
          <DangerButton
            type="button"
            appearance="secondary"
            disabled={!canSubmit}
            data-testid="tavern-allowlist-deny-btn"
            onClick={() => void decide('deny_permanent')}
          >
            {t('tavernCompat.allowlist.btnDenyPermanent')}
          </DangerButton>
          <Button
            type="button"
            appearance="secondary"
            disabled={!canSubmit}
            data-testid="tavern-allowlist-once-btn"
            onClick={() => void decide('allow_once')}
          >
            {t('tavernCompat.allowlist.btnAllowOnce')}
          </Button>
          <Button
            type="button"
            appearance="primary"
            disabled={!canSubmit}
            data-testid="tavern-allowlist-permanent-btn"
            icon={busy ? <Spinner size="extra-tiny" /> : undefined}
            onClick={() => void decide('allow_permanent')}
          >
            {t('tavernCompat.allowlist.btnAllowPermanent')}
          </Button>
        </>
      }
    >
      <div className="closure-stack--md">
        {errorMessage ? (
          <AlertBanner intent="error" compact data-testid="tavern-allowlist-error">
            {errorMessage}
          </AlertBanner>
        ) : null}

        {active ? (
          <div
            className="closure-surface--subtle closure-stack--tight"
            style={{ padding: 'var(--space-sm) var(--space-md)' }}
          >
            <div className="closure-row--between" style={{ flexWrap: 'wrap' }}>
              <span className="closure-muted">{t('tavernCompat.allowlist.scriptLabel')}</span>
              <span className="closure-truncate" data-testid="tavern-allowlist-script-name">
                {t('tavernCompat.allowlist.scriptValue', { script: active.scriptName })}
              </span>
            </div>
            <div className="closure-row--between" style={{ flexWrap: 'wrap' }}>
              <span className="closure-muted">{t('tavernCompat.allowlist.hostnameLabel')}</span>
              <strong
                className="closure-mono"
                style={{ overflowWrap: 'anywhere' }}
                data-testid="tavern-allowlist-hostname"
              >
                {t('tavernCompat.allowlist.hostnameValue', { hostname: active.hostname })}
              </strong>
            </div>
            <div className="closure-row--between">
              <span className="closure-muted">{t('tavernCompat.allowlist.requestLabel')}</span>
              <div
                className="closure-row--tight"
                style={{ minWidth: 0, flex: '1 1 auto', justifyContent: 'flex-end' }}
              >
                <code
                  className="closure-mono closure-truncate"
                  title={`${active.method} ${active.path || '/'}`}
                  data-testid="tavern-allowlist-request-path"
                >
                  {t('tavernCompat.allowlist.requestValue', {
                    method: active.method,
                    path: displayPath,
                  })}
                </code>
                <CopyIconButton
                  text={copyUrl}
                  label={t('tavernCompat.allowlist.copyRequestTooltip')}
                />
              </div>
            </div>
          </div>
        ) : null}

        <InlineNotice intent="info" iconName="shield" compact animated={false}>
          {t('tavernCompat.allowlist.securityBoundaryNotice')}
        </InlineNotice>
      </div>
    </AppDialog>
  );
}
