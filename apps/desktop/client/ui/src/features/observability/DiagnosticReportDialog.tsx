import './observability-dialog.css';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  OBSERVABILITY_LIMITS,
  OBSERVABILITY_POLICY_VERSION,
  type DiagnosticAttachmentView,
  type DiagnosticDraft,
} from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { canUseObservability } from '../../shared/api/observability';
import { useAppStore } from '../../shared/store/appStore';
import { useEnhancedGenerationRuntimeStore } from '../../shared/store/enhancedGenerationRuntimeStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  deriveEnhancedGoalState,
  deriveEnhancedModeCapsuleState,
  resolveProjectEnhancedPolicyTrack,
} from '../../shared/components/enhanced';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Textarea,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import {
  DiagnosticSurfaceFocusLifecycle,
  ensureDiagnosticFocusSubscription,
} from './diagnosticDialogFocus';
import {
  formatAttachmentKind,
  formatBytes,
  formatCommandError,
  formatObservationCode,
  formatObservationSource,
} from './observabilityFormatters';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DESCRIPTION_CHARS = 4096;

let primaryDialogHostCount = 0;

export function isPrimaryDiagnosticDialogMounted(): boolean {
  return primaryDialogHostCount > 0;
}

type Props = {
  isFallbackHost?: boolean;
};

const EMPTY_STAGED_ATTACHMENTS: readonly DiagnosticAttachmentView[] = [];

/**
 * Diagnostic Report Edit → Preview → Confirm Dialog.
 *
 * Security & consent invariants:
 * 1. Every staged attachment starts UNCHECKED (`selectedAttachmentIds = []`).
 *    Staging files (`select-files`, `stage-safe-logs`, `add-environment`) never checks them automatically.
 * 2. Any edit after preparing (`userDescription`, `includeSafeEvents`, attachment checkbox toggle,
 *    staging new files, removing a file, or changing target incident) IMMEDIATELY discards `draft`
 *    locally and dispatches `discard-draft` so stale bytes can never be approved (Anti-TOCTOU).
 * 3. Manual confirmation grants `once` ONLY by default; `diagnosticsEnabled` stays untouched unless
 *    the user explicitly checks `alsoEnableOngoing` (unchecked by default).
 * 4. When `connection === 'unconfigured'`, never claims the report will be sent over the network;
 *    promotes local file export (`export-draft`) and labels queuing honestly as local saving.
 */
export function DiagnosticReportDialog({ isFallbackHost = false }: Props) {
  const {
    snapshot,
    open,
    reportIncidentId,
    resolvedLocale,
    currentProject,
    projectWritingRulesByPath,
    projectPath,
    modelConfig,
    refreshObservability,
    runObservabilityCommand,
    closeDiagnosticReport,
  } = useAppStore(
    useShallow((s) => ({
      snapshot: s.observabilitySnapshot,
      open: s.reportDialogOpen,
      reportIncidentId: s.reportIncidentId,
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      projectPath: s.currentProject?.path ?? null,
      modelConfig: s.modelConfig,
      refreshObservability: s.refreshObservability,
      runObservabilityCommand: s.runObservabilityCommand,
      closeDiagnosticReport: s.closeDiagnosticReport,
    })),
  );
  const enhancedEntries = useEnhancedGenerationRuntimeStore((s) => s.entries);
  const enhancedPolicyTrack = useMemo(
    () =>
      resolveProjectEnhancedPolicyTrack(
        currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );
  const enhancedContextCounts = useMemo(() => {
    let running = 0;
    let paused = 0;
    const projectGoals = [];
    for (const entry of Object.values(enhancedEntries)) {
      if (projectPath && !sameProjectPath(entry.goal.ref.operation.projectPath, projectPath))
        continue;
      projectGoals.push(entry.goal);
      const state = deriveEnhancedGoalState(entry.goal, entry.busy);
      if (state.isRunning) {
        running += 1;
      } else if (
        (state.isPaused && !state.isTerminalGoalIncompleteAfterEffects) ||
        state.canContinueOriginalWorkflow
      ) {
        paused += 1;
      }
    }
    const capsule = deriveEnhancedModeCapsuleState(modelConfig, projectGoals, enhancedPolicyTrack);
    const modeKey =
      capsule === 'running-tvd'
        ? 'enhancedRuntime.capsule.runningTvd'
        : capsule === 'running-direct'
          ? 'enhancedRuntime.capsule.runningDirect'
          : capsule === 'tvd'
            ? 'enhancedRuntime.capsule.tvd'
            : capsule === 'direct'
              ? 'enhancedRuntime.capsule.direct'
              : 'enhancedRuntime.capsule.standby';
    return { active: running + paused, running, paused, modeKey };
  }, [enhancedEntries, projectPath, modelConfig, enhancedPolicyTrack]);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const titleId = useId();
  const motion = useDialogMotion(open);
  useModalStackRegistration(
    isFallbackHost ? 'diagnostic-report-dialog-fallback' : 'diagnostic-report-dialog',
    open && (!isFallbackHost || !isPrimaryDiagnosticDialogMounted()),
    'dialog',
    closeDiagnosticReport,
  );

  useLayoutEffect(() => {
    ensureDiagnosticFocusSubscription();
    if (isFallbackHost) return;
    primaryDialogHostCount += 1;
    return () => {
      primaryDialogHostCount = Math.max(0, primaryDialogHostCount - 1);
    };
  }, [isFallbackHost]);

  const [includeSafeEvents, setIncludeSafeEvents] = useState(true);
  const [userDescription, setUserDescription] = useState('');
  const [selectedAttachmentIds, setSelectedAttachmentIds] = useState<string[]>([]);
  const [collapsedPreviews, setCollapsedPreviews] = useState<Record<string, boolean>>({});
  const [alsoEnableOngoing, setAlsoEnableOngoing] = useState(false);
  const [draft, setDraft] = useState<DiagnosticDraft | null>(null);
  const [draftInvalidated, setDraftInvalidated] = useState(false);
  const [payloadExpanded, setPayloadExpanded] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const draftRef = useRef<DiagnosticDraft | null>(null);
  draftRef.current = draft;

  const wasOpenRef = useRef(false);
  const prevIncidentRef = useRef<string | undefined>(undefined);

  const invalidateDraft = useCallback(() => {
    const activeDraft = draftRef.current;
    if (!activeDraft) return;
    draftRef.current = null;
    setDraft(null);
    setDraftInvalidated(true);
    setPayloadExpanded(false);
    void runObservabilityCommand({ type: 'discard-draft', draftId: activeDraft.draftId });
  }, [runObservabilityCommand]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setIncludeSafeEvents(true);
      setUserDescription('');
      setSelectedAttachmentIds([]);
      setCollapsedPreviews({});
      setAlsoEnableOngoing(false);
      setDraft(null);
      setDraftInvalidated(false);
      setPayloadExpanded(false);
      setLocalError(null);
      setBusyAction(null);
      prevIncidentRef.current = reportIncidentId;
      if (!snapshot && canUseObservability()) {
        void refreshObservability();
      }
    } else if (open && prevIncidentRef.current !== reportIncidentId) {
      prevIncidentRef.current = reportIncidentId;
      invalidateDraft();
      setLocalError(null);
    } else if (!open && wasOpenRef.current) {
      const stale = draftRef.current;
      if (stale) {
        draftRef.current = null;
        setDraft(null);
        void runObservabilityCommand({ type: 'discard-draft', draftId: stale.draftId });
      }
    }
    wasOpenRef.current = open;
  }, [
    open,
    reportIncidentId,
    snapshot,
    refreshObservability,
    invalidateDraft,
    runObservabilityCommand,
  ]);

  const stagedAttachments = snapshot?.stagedAttachments ?? EMPTY_STAGED_ATTACHMENTS;

  // Prune any selected IDs that are no longer in stagedAttachments.
  useEffect(() => {
    if (selectedAttachmentIds.length === 0) return;
    const stagedSet = new Set(stagedAttachments.map((item) => item.attachmentId));
    const filtered = selectedAttachmentIds.filter((id) => stagedSet.has(id));
    if (filtered.length !== selectedAttachmentIds.length) {
      setSelectedAttachmentIds(filtered);
    }
  }, [stagedAttachments, selectedAttachmentIds]);

  const selectedSet = useMemo(() => new Set(selectedAttachmentIds), [selectedAttachmentIds]);

  const selectedAttachments = useMemo(
    () => stagedAttachments.filter((item) => selectedSet.has(item.attachmentId)),
    [stagedAttachments, selectedSet],
  );

  const selectedBytes = useMemo(
    () => selectedAttachments.reduce((total, item) => total + item.bytes, 0),
    [selectedAttachments],
  );

  const overBundleLimit =
    selectedAttachments.length > OBSERVABILITY_LIMITS.files ||
    selectedBytes > OBSERVABILITY_LIMITS.bundleBytes;

  const linkedIncident = useMemo(() => {
    if (!reportIncidentId || !snapshot) return undefined;
    return snapshot.incidents.find((item) => item.incidentId === reportIncidentId);
  }, [reportIncidentId, snapshot]);

  const validIncidentId = snapshot
    ? linkedIncident?.incidentId
    : reportIncidentId && UUID_RE.test(reportIncidentId)
      ? reportIncidentId
      : undefined;

  const handleClose = () => {
    const activeDraft = draftRef.current;
    if (activeDraft) {
      draftRef.current = null;
      setDraft(null);
      void runObservabilityCommand({ type: 'discard-draft', draftId: activeDraft.draftId });
    }
    closeDiagnosticReport();
  };

  const handleToggleAttachment = (attachmentId: string, checked: boolean) => {
    invalidateDraft();
    setLocalError(null);
    setSelectedAttachmentIds((prev) => {
      if (checked) {
        return prev.includes(attachmentId) ? prev : [...prev, attachmentId];
      }
      return prev.filter((id) => id !== attachmentId);
    });
  };

  const handleStageCommand = async (
    key: string,
    command:
      | { type: 'select-files'; acknowledgeSensitive?: boolean }
      | { type: 'stage-safe-logs' }
      | { type: 'add-environment' },
  ) => {
    if (busyAction) return;
    setBusyAction(key);
    setLocalError(null);
    const beforeCount = stagedAttachments.length;
    try {
      const res = await runObservabilityCommand(command);
      if (!res.ok) {
        if (res.error !== 'cancelled') {
          setLocalError(formatCommandError(t, res.error));
        }
        return;
      }
      if (res.snapshot.stagedAttachments.length !== beforeCount) {
        invalidateDraft();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveAttachment = async (attachmentId: string) => {
    if (busyAction) return;
    invalidateDraft();
    setSelectedAttachmentIds((prev) => prev.filter((id) => id !== attachmentId));
    setBusyAction(`remove:${attachmentId}`);
    setLocalError(null);
    try {
      const res = await runObservabilityCommand({ type: 'remove-file', attachmentId });
      if (!res.ok) {
        setLocalError(formatCommandError(t, res.error));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleNoticeChoiceInDialog = async (keepBasic: boolean) => {
    if (busyAction) return;
    setBusyAction('notice');
    setLocalError(null);
    try {
      if (!keepBasic) {
        const prefRes = await runObservabilityCommand({
          type: 'set-preferences',
          basicEnabled: false,
        });
        if (!prefRes.ok) {
          setLocalError(formatCommandError(t, prefRes.error));
          return;
        }
      }
      const ackRes = await runObservabilityCommand({
        type: 'acknowledge-notice',
        policyVersion: OBSERVABILITY_POLICY_VERSION,
      });
      if (!ackRes.ok) {
        setLocalError(formatCommandError(t, ackRes.error));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handlePrepare = async () => {
    if (busyAction || overBundleLimit) return;
    setBusyAction('prepare');
    setLocalError(null);
    try {
      const activeDraft = draftRef.current;
      if (activeDraft) {
        draftRef.current = null;
        setDraft(null);
        await runObservabilityCommand({ type: 'discard-draft', draftId: activeDraft.draftId });
      }
      const res = await runObservabilityCommand({
        type: 'prepare-report',
        ...(validIncidentId ? { incidentId: validIncidentId } : {}),
        attachmentIds: selectedAttachmentIds,
        includeSafeEvents,
        ...(userDescription.length > 0 ? { userDescription } : {}),
      });
      if (!res.ok || !res.draft) {
        setLocalError(formatCommandError(t, !res.ok ? res.error : 'fallback'));
        return;
      }
      draftRef.current = res.draft;
      setDraft(res.draft);
      setDraftInvalidated(false);
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportLocal = async () => {
    if (busyAction || !draft) return;
    setBusyAction('export');
    setLocalError(null);
    try {
      const res = await runObservabilityCommand({
        type: 'export-draft',
        draftId: draft.draftId,
      });
      if (!res.ok) {
        setLocalError(formatCommandError(t, res.error));
        return;
      }
      if (res.exported) {
        showToast(t('observability.toast.draftExported'), 'success');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprove = async () => {
    if (busyAction || !draft) return;
    setBusyAction('approve');
    setLocalError(null);
    try {
      if (alsoEnableOngoing && !snapshot?.preferences.diagnosticsEnabled) {
        const prefRes = await runObservabilityCommand({
          type: 'set-preferences',
          diagnosticsEnabled: true,
        });
        if (!prefRes.ok) {
          setLocalError(formatCommandError(t, prefRes.error));
          return;
        }
      }
      const res = await runObservabilityCommand({
        type: 'approve-report',
        draftId: draft.draftId,
        digest: draft.digest,
        ...(draft.manifestDigest ? { manifestDigest: draft.manifestDigest } : {}),
      });
      if (!res.ok) {
        setLocalError(formatCommandError(t, res.error));
        if (res.error === 'approval-mismatch' || res.error === 'not-found') {
          draftRef.current = null;
          setDraft(null);
          setDraftInvalidated(true);
        }
        return;
      }
      if (linkedIncident && !linkedIncident.read) {
        void runObservabilityCommand({ type: 'mark-read', incidentId: linkedIncident.incidentId });
      }
      draftRef.current = null;
      setDraft(null);
      closeDiagnosticReport();
      showToast(
        res.snapshot.connection === 'unconfigured'
          ? t('observability.toast.reportSavedLocalQueue')
          : t('observability.toast.reportQueued'),
        'success',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const connection = snapshot?.connection;
  const isUnconfigured = connection === 'unconfigured';
  const storageFailed = snapshot?.localFault === 'storage-failed';
  const ongoingAlreadyOn = Boolean(snapshot?.preferences.diagnosticsEnabled);

  const approveLabel =
    busyAction === 'approve'
      ? t('observability.dialog.approvingBtn')
      : isUnconfigured
        ? alsoEnableOngoing && !ongoingAlreadyOn
          ? t('observability.dialog.approveLocalQueueAndEnableBtn')
          : t('observability.dialog.approveLocalQueueOnceBtn')
        : alsoEnableOngoing && !ongoingAlreadyOn
          ? t('observability.dialog.approveAndEnableBtn')
          : t('observability.dialog.approveOnceBtn');

  const draftAttachmentBytes = draft
    ? draft.attachments.reduce((sum, item) => sum + item.bytes, 0)
    : 0;

  return (
    <Dialog
      open={open}
      modalType="modal"
      onOpenChange={(_, data) => {
        if (!data.open) handleClose();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--xl observability-report-dialog"
        aria-labelledby={titleId}
        {...motion.surface}
      >
        <DiagnosticSurfaceFocusLifecycle />
        <DialogBody className="observability-report-body">
          <div className="observability-report-header">
            <div className="observability-report-header__text">
              <DialogTitle id={titleId}>{t('observability.dialog.title')}</DialogTitle>
              <p className="observability-report-subtitle">
                {linkedIncident
                  ? t('observability.dialog.subtitleIncident', {
                      code: formatObservationCode(t, linkedIncident.code),
                      source: formatObservationSource(t, linkedIncident.source),
                    })
                  : t('observability.dialog.subtitleManual')}
              </p>
            </div>
            <Button
              appearance="subtle"
              aria-label={t('observability.dialog.closeAriaLabel')}
              icon={<FluentIcon name="close" />}
              onClick={handleClose}
            />
          </div>

          <DialogContent className="observability-report-content">
            {storageFailed && (
              <MessageBar intent="error" layout="multiline" className="observability-message-bar">
                <MessageBarBody>{t('observability.connection.storageFailedBanner')}</MessageBarBody>
              </MessageBar>
            )}

            {isUnconfigured && (
              <MessageBar intent="warning" layout="multiline" className="observability-message-bar">
                <MessageBarBody>{t('observability.connection.unconfiguredBanner')}</MessageBarBody>
              </MessageBar>
            )}

            {connection === 'offline' && (
              <MessageBar intent="info" layout="multiline" className="observability-message-bar">
                <MessageBarBody>{t('observability.connection.offlineBanner')}</MessageBarBody>
              </MessageBar>
            )}

            {snapshot?.noticeRequired && (
              <MessageBar intent="info" layout="multiline" className="observability-message-bar">
                <MessageBarBody>
                  <div className="observability-dialog-notice-gate">
                    <span>{t('observability.dialog.noticeGateBanner')}</span>
                    <div className="observability-dialog-notice-gate__actions">
                      {snapshot.preferences.basicEnabled && (
                        <Button
                          size="small"
                          appearance="secondary"
                          disabled={busyAction !== null}
                          onClick={() => {
                            void handleNoticeChoiceInDialog(false);
                          }}
                        >
                          {t('observability.dialog.noticeTurnOffBasicAck')}
                        </Button>
                      )}
                      <Button
                        size="small"
                        appearance="primary"
                        disabled={busyAction !== null}
                        onClick={() => {
                          void handleNoticeChoiceInDialog(true);
                        }}
                      >
                        {t('observability.dialog.noticeKeepBasicAck')}
                      </Button>
                    </div>
                  </div>
                </MessageBarBody>
              </MessageBar>
            )}

            {localError && (
              <MessageBar intent="error" layout="multiline" className="observability-message-bar">
                <MessageBarBody>{localError}</MessageBarBody>
              </MessageBar>
            )}

            {/* Section 1: Issue Details */}
            <section className="observability-report-section">
              <h4 className="observability-report-section__title">
                {t('observability.dialog.contextSection')}
              </h4>
              <Checkbox
                checked={includeSafeEvents}
                disabled={busyAction !== null}
                onChange={(_, data) => {
                  invalidateDraft();
                  setIncludeSafeEvents(Boolean(data.checked));
                }}
                label={t('observability.dialog.includeSafeEvents')}
              />
              {enhancedContextCounts.active > 0 && (
                <p
                  className="observability-ongoing-note"
                  data-testid="observability-enhanced-context-note"
                >
                  {t('enhancedRuntime.globalStatus.observabilityDialogNote', {
                    mode: t(enhancedContextCounts.modeKey),
                    running: enhancedContextCounts.running,
                    paused: enhancedContextCounts.paused,
                  })}
                </p>
              )}
              <Field
                label={t('observability.dialog.descriptionLabel')}
                hint={t('observability.dialog.descriptionCount', { count: userDescription.length })}
              >
                <Textarea
                  rows={3}
                  resize="vertical"
                  maxLength={MAX_DESCRIPTION_CHARS}
                  value={userDescription}
                  disabled={busyAction !== null}
                  placeholder={t('observability.dialog.descriptionPlaceholder')}
                  onChange={(_, data) => {
                    invalidateDraft();
                    setUserDescription(data.value.slice(0, MAX_DESCRIPTION_CHARS));
                  }}
                />
              </Field>
            </section>

            {/* Section 2: Per-file Opt-in Attachments */}
            <section className="observability-report-section">
              <div className="observability-report-section__head">
                <h4 className="observability-report-section__title">
                  {t('observability.dialog.attachmentsSection')}
                </h4>
                <Badge appearance="outline">
                  {t('observability.dialog.attachmentsSummary', {
                    selected: selectedAttachments.length,
                    maxFiles: OBSERVABILITY_LIMITS.files,
                    bytes: formatBytes(selectedBytes),
                    maxBytes: formatBytes(OBSERVABILITY_LIMITS.bundleBytes),
                  })}
                </Badge>
              </div>

              <div className="observability-stage-toolbar">
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="attach" />}
                  disabled={busyAction !== null || storageFailed}
                  onClick={() => {
                    void handleStageCommand('select-files', {
                      type: 'select-files',
                      acknowledgeSensitive: true,
                    });
                  }}
                >
                  {t('observability.dialog.selectFilesBtn')}
                </Button>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="document" />}
                  disabled={busyAction !== null || storageFailed}
                  onClick={() => {
                    void handleStageCommand('stage-safe-logs', { type: 'stage-safe-logs' });
                  }}
                >
                  {t('observability.dialog.stageSafeLogsBtn')}
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="code" />}
                  disabled={busyAction !== null || storageFailed}
                  onClick={() => {
                    void handleStageCommand('stage-env', { type: 'add-environment' });
                  }}
                >
                  {t('observability.dialog.stageEnvBtn')}
                </Button>
              </div>

              {overBundleLimit && (
                <MessageBar intent="error" layout="multiline" className="observability-message-bar">
                  <MessageBarBody>
                    {t('observability.dialog.bundleLimitExceeded', {
                      maxFiles: OBSERVABILITY_LIMITS.files,
                      maxBytes: formatBytes(OBSERVABILITY_LIMITS.bundleBytes),
                    })}
                  </MessageBarBody>
                </MessageBar>
              )}

              {stagedAttachments.length === 0 ? (
                <p className="observability-staged-empty">
                  {t('observability.dialog.noStagedFiles')}
                </p>
              ) : (
                <div className="observability-attachment-list" role="list">
                  {stagedAttachments.map((att) => {
                    const isChecked = selectedSet.has(att.attachmentId);
                    const isPreviewCollapsed = Boolean(collapsedPreviews[att.attachmentId]);
                    return (
                      <div
                        key={att.attachmentId}
                        className={`observability-attachment-card${isChecked ? ' is-selected' : ''}`}
                        role="listitem"
                      >
                        <div className="observability-attachment-card__header">
                          <Checkbox
                            checked={isChecked}
                            disabled={busyAction !== null}
                            onChange={(_, data) =>
                              handleToggleAttachment(att.attachmentId, Boolean(data.checked))
                            }
                            label={
                              <span className="observability-attachment-card__name">
                                {att.displayName}
                              </span>
                            }
                          />
                          <div className="observability-attachment-card__meta">
                            <Badge appearance="tint" color={isChecked ? 'informative' : 'subtle'}>
                              {isChecked
                                ? t('observability.dialog.checkedHint')
                                : t('observability.dialog.uncheckedHint')}
                            </Badge>
                            <span>{formatAttachmentKind(t, att.kind)}</span>
                            <span>{formatBytes(att.bytes)}</span>
                          </div>
                          <div className="observability-attachment-card__actions">
                            <Button
                              size="small"
                              appearance="subtle"
                              onClick={() =>
                                setCollapsedPreviews((prev) => ({
                                  ...prev,
                                  [att.attachmentId]: !prev[att.attachmentId],
                                }))
                              }
                            >
                              {isPreviewCollapsed
                                ? t('observability.dialog.togglePreviewShow')
                                : t('observability.dialog.togglePreviewHide')}
                            </Button>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="delete" />}
                              disabled={busyAction !== null}
                              onClick={() => {
                                void handleRemoveAttachment(att.attachmentId);
                              }}
                            >
                              {t('observability.dialog.removeAttachment')}
                            </Button>
                          </div>
                        </div>

                        {!isPreviewCollapsed && (
                          <div className="observability-attachment-card__preview">
                            {att.previewDataUrl ? (
                              <div className="observability-image-preview-wrap">
                                <img
                                  src={att.previewDataUrl}
                                  alt={att.displayName}
                                  className="observability-attachment-image"
                                />
                              </div>
                            ) : att.previewText !== undefined ? (
                              <div className="observability-text-preview-wrap">
                                {att.previewTruncated && (
                                  <div className="observability-truncated-banner">
                                    <Badge appearance="tint" color="warning">
                                      {t('observability.dialog.textTruncatedBadge', {
                                        bytes: formatBytes(att.bytes),
                                      })}
                                    </Badge>
                                  </div>
                                )}
                                <pre className="observability-attachment-text">
                                  {att.previewText}
                                </pre>
                              </div>
                            ) : (
                              <p className="observability-preview-fallback">
                                {t('observability.dialog.previewUnavailable')}
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Section 3: Preview & Confirm */}
            <section className="observability-report-section">
              <h4 className="observability-report-section__title">
                {t('observability.dialog.sealSection')}
              </h4>

              {draftInvalidated && !draft && (
                <MessageBar
                  intent="warning"
                  layout="multiline"
                  className="observability-message-bar"
                >
                  <MessageBarBody>
                    {t('observability.dialog.draftInvalidatedBanner')}
                  </MessageBarBody>
                </MessageBar>
              )}

              {!draft ? (
                <div className="observability-seal-placeholder">
                  <p>{t('observability.dialog.sealNotPrepared')}</p>
                </div>
              ) : (
                <div className="observability-seal-card">
                  <div className="observability-seal-card__header">
                    <Badge appearance="tint" color="success">
                      {t('observability.dialog.sealReadyTitle')}
                    </Badge>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="code" />}
                      onClick={() => setPayloadExpanded((prev) => !prev)}
                    >
                      {payloadExpanded
                        ? t('observability.dialog.togglePayloadHide')
                        : t('observability.dialog.togglePayloadShow')}
                    </Button>
                  </div>

                  <div className="observability-seal-card__facts">
                    <p>
                      {t('observability.dialog.sealIncludedSummary', {
                        events: draft.report.events.length,
                        logs: draft.report.logs?.length ?? 0,
                        desc: draft.report.userDescription
                          ? t('observability.dialog.sealDescIncluded')
                          : t('observability.dialog.sealDescNone'),
                      })}
                    </p>
                    <p>
                      {draft.attachments.length > 0
                        ? t('observability.dialog.sealAttachmentsMeta', {
                            count: draft.attachments.length,
                            bytes: formatBytes(draftAttachmentBytes),
                          })
                        : t('observability.dialog.sealNoAttachmentsMeta')}
                    </p>
                    {isUnconfigured && (
                      <p className="observability-seal-card__dest">
                        {t('observability.dialog.sealDestinationUnconfigured')}
                      </p>
                    )}
                  </div>

                  {payloadExpanded && (
                    <pre className="observability-json-preview">{draft.payloadPreview}</pre>
                  )}
                </div>
              )}

              <div className="observability-ongoing-box">
                {ongoingAlreadyOn ? (
                  <p className="observability-ongoing-note">
                    {t('observability.dialog.ongoingAlreadyEnabled')}
                  </p>
                ) : (
                  <Checkbox
                    checked={alsoEnableOngoing}
                    disabled={busyAction !== null}
                    onChange={(_, data) => setAlsoEnableOngoing(Boolean(data.checked))}
                    label={t('observability.dialog.alsoEnableOngoing')}
                  />
                )}
              </div>
            </section>
          </DialogContent>

          <p className="observability-dialog-privacy-hint">
            {t('observability.dialog.privacyNotice')}
          </p>

          <DialogActions className="observability-report-footer">
            <Button appearance="subtle" disabled={busyAction !== null} onClick={handleClose}>
              {t('observability.dialog.cancelBtn')}
            </Button>
            <div className="observability-report-footer__right">
              <Button
                appearance="secondary"
                disabled={busyAction !== null || overBundleLimit || storageFailed}
                onClick={() => {
                  void handlePrepare();
                }}
              >
                {busyAction === 'prepare'
                  ? t('observability.dialog.preparingBtn')
                  : draft
                    ? t('observability.dialog.reprepareBtn')
                    : t('observability.dialog.prepareBtn')}
              </Button>
              <Button
                appearance={isUnconfigured ? 'primary' : 'secondary'}
                icon={<FluentIcon name="download" />}
                disabled={busyAction !== null || !draft}
                onClick={() => {
                  void handleExportLocal();
                }}
              >
                {t('observability.dialog.exportLocalBtn')}
              </Button>
              <Button
                appearance={isUnconfigured ? 'secondary' : 'primary'}
                icon={<FluentIcon name="send" />}
                disabled={
                  busyAction !== null ||
                  !draft ||
                  storageFailed ||
                  Boolean(snapshot?.noticeRequired)
                }
                onClick={() => {
                  void handleApprove();
                }}
              >
                {approveLabel}
              </Button>
            </div>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/**
 * Fallback host rendered inside `ErrorBoundary` when the root `<App />` itself crashed and unmounted.
 * Renders nothing whenever `<App />`'s primary `<DiagnosticReportDialog />` is mounted.
 */
export function ErrorBoundaryDiagnosticHost() {
  const reportDialogOpen = useAppStore((s) => s.reportDialogOpen);
  const initObservability = useAppStore((s) => s.initObservability);
  const [needsFallbackHost, setNeedsFallbackHost] = useState(
    () => !isPrimaryDiagnosticDialogMounted(),
  );

  useEffect(() => {
    const standalone = !isPrimaryDiagnosticDialogMounted();
    setNeedsFallbackHost(standalone);
    if (!standalone || !reportDialogOpen) return;
    return initObservability();
  }, [reportDialogOpen, initObservability]);

  if (!needsFallbackHost || !reportDialogOpen) {
    return null;
  }
  return <DiagnosticReportDialog isFallbackHost />;
}
