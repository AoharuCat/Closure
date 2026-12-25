import './observability-bar.css';
import { useEffect, useRef, useState } from 'react';
import { OBSERVABILITY_POLICY_VERSION } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { claimDiagnosticPrompt } from '../../shared/store/observabilitySlice';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { formatCommandError, formatObservationCode } from './observabilityFormatters';
import { FieldError } from '../../shared/components/feedback';

/**
 * Non-blocking first-run privacy & basic statistics notice bar.
 *
 * Invariants:
 * - Mounting or unmounting NEVER auto-acknowledges `noticeSeenVersion`.
 * - Hidden while `GuideHub` is open so first-run surfaces never stack.
 * - Clicking "Turn off basic statistics" MUST `await set-preferences({ basicEnabled: false })`
 *   first, and ONLY if that succeeds, `await acknowledge-notice({ policyVersion: 1 })`.
 * - Preserves an upgraded user's `basicEnabled === false` choice with honest copy.
 */
export function ObservabilityNoticeBar() {
  const { snapshot, guideOpen, resolvedLocale, runObservabilityCommand, openSettingsSection } =
    useAppStore(
      useShallow((s) => ({
        snapshot: s.observabilitySnapshot,
        guideOpen: s.guideOpen,
        resolvedLocale: s.resolvedLocale,
        runObservabilityCommand: s.runObservabilityCommand,
        openSettingsSection: s.openSettingsSection,
      })),
    );
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const [busyAction, setBusyAction] = useState<'off' | 'ack' | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);

  if (!snapshot || !snapshot.noticeRequired || guideOpen) {
    return null;
  }

  const basicEnabled = snapshot.preferences.basicEnabled;

  const handleTurnOffBasic = async () => {
    if (busyAction) return;
    setBusyAction('off');
    setInlineError(null);
    try {
      const prefRes = await runObservabilityCommand({
        type: 'set-preferences',
        basicEnabled: false,
      });
      if (!prefRes.ok) {
        const msg = formatCommandError(t, prefRes.error);
        setInlineError(msg);
        showToast(t('observability.notice.saveFailed'), 'error');
        return;
      }
      const ackRes = await runObservabilityCommand({
        type: 'acknowledge-notice',
        policyVersion: OBSERVABILITY_POLICY_VERSION,
      });
      if (!ackRes.ok) {
        const msg = formatCommandError(t, ackRes.error);
        setInlineError(msg);
        showToast(t('observability.notice.saveFailed'), 'error');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleAcknowledge = async () => {
    if (busyAction) return;
    setBusyAction('ack');
    setInlineError(null);
    try {
      const ackRes = await runObservabilityCommand({
        type: 'acknowledge-notice',
        policyVersion: OBSERVABILITY_POLICY_VERSION,
      });
      if (!ackRes.ok) {
        const msg = formatCommandError(t, ackRes.error);
        setInlineError(msg);
        showToast(t('observability.notice.saveFailed'), 'error');
      }
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section
      className="observability-notice-bar"
      role="region"
      aria-label={t('observability.notice.title')}
    >
      <div className="observability-notice-bar__body">
        <span className="observability-notice-bar__icon" aria-hidden="true">
          <FluentIcon name="shield" />
        </span>
        <div className="observability-notice-bar__text">
          <span className="observability-notice-bar__title">{t('observability.notice.title')}</span>
          <span className="observability-notice-bar__desc">
            {basicEnabled
              ? t('observability.notice.bodyDefaultOn')
              : t('observability.notice.bodyRetainedOff')}
          </span>
          {inlineError && (
            <FieldError className="observability-notice-bar__error" role="alert">
              {inlineError}
            </FieldError>
          )}
        </div>
      </div>
      <div className="observability-notice-bar__actions">
        <Button
          size="small"
          appearance="subtle"
          disabled={busyAction !== null}
          onClick={() => openSettingsSection('privacy')}
        >
          {t('observability.notice.openSettings')}
        </Button>
        {basicEnabled && (
          <Button
            size="small"
            appearance="secondary"
            disabled={busyAction !== null}
            onClick={() => {
              void handleTurnOffBasic();
            }}
          >
            {t('observability.notice.turnOffBasic')}
          </Button>
        )}
        <Button
          size="small"
          appearance="primary"
          disabled={busyAction !== null}
          onClick={() => {
            void handleAcknowledge();
          }}
        >
          {t('observability.notice.acknowledge')}
        </Button>
      </div>
    </section>
  );
}

/**
 * Non-blocking fault toast subscriber.
 * When `diagnosticsEnabled === false` and a new unread `error`/`fatal` incident arrives,
 * surfaces at most one rate-limited toast offering to open the sealed report preview dialog.
 */
export function ObservabilityIncidentPrompts() {
  const { snapshot, reportDialogOpen, resolvedLocale, openDiagnosticReport } = useAppStore(
    useShallow((s) => ({
      snapshot: s.observabilitySnapshot,
      reportDialogOpen: s.reportDialogOpen,
      resolvedLocale: s.resolvedLocale,
      openDiagnosticReport: s.openDiagnosticReport,
    })),
  );
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const initializedRef = useRef(false);
  const seenCountsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (!snapshot) return;
    if (!initializedRef.current) {
      initializedRef.current = true;
      const initial = new Map<string, number>();
      for (const item of snapshot.incidents) {
        initial.set(item.incidentId, item.count);
      }
      seenCountsRef.current = initial;
      return;
    }

    const previous = seenCountsRef.current;
    const nextMap = new Map<string, number>();
    let candidate = undefined as (typeof snapshot.incidents)[number] | undefined;

    for (const incident of snapshot.incidents) {
      const prevCount = previous.get(incident.incidentId);
      nextMap.set(incident.incidentId, incident.count);
      const isNewOrIncremented = prevCount === undefined || incident.count > prevCount;
      if (
        !candidate &&
        isNewOrIncremented &&
        !incident.read &&
        (incident.severity === 'error' || incident.severity === 'fatal')
      ) {
        candidate = incident;
      }
    }
    seenCountsRef.current = nextMap;

    if (!candidate || snapshot.preferences.diagnosticsEnabled || reportDialogOpen) {
      return;
    }
    if (!claimDiagnosticPrompt(candidate)) {
      return;
    }

    const targetId = candidate.incidentId;
    showToast(
      t('observability.toast.incidentPrompt', { code: formatObservationCode(t, candidate.code) }),
      'warning',
      8000,
      {
        label: t('observability.toast.reviewAndReport'),
        onClick: () => openDiagnosticReport(targetId),
      },
    );
  }, [snapshot, reportDialogOpen, openDiagnosticReport, showToast, t]);

  return null;
}
