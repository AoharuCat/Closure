import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  BranchDryRunMergeReport,
  BranchFileDiffSummary,
  BranchJournalOpKind,
  DeepInquiryBranchMetadata,
  DeepInquiryBranchMergeStatus,
  DeepInquiryRunSummary,
  StructuredMergeConflictReason,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { isShowcaseSandboxProjectLike } from '../../../shared/store/deepInquiryRunActions';
import { useI18n, type TranslateVars } from '../../../shared/i18n/useI18n';
import { Badge, Button, DangerButton, FluentIcon } from '../../../shared/components/fluent';
import { AlertBanner, StatusIndicator } from '../../../shared/components/feedback';
import { SpringCollapse } from '../../../shared/components/motion';
import { dispatchDeepCreativeHandoff, resolveRunHandoffTrackMeta } from './deepCreativeHandoff';
import { localizeMergeDomain } from './DeepCreativeTrackField';
import './branch-merge-bar.css';

export interface BranchMergeActionBarProps {
  run: DeepInquiryRunSummary;
  branchMetadata?: DeepInquiryBranchMetadata | null;
  compact?: boolean;
}

function resolveEffectiveMergeStatus(
  meta: DeepInquiryBranchMetadata,
  report: BranchDryRunMergeReport | null,
): DeepInquiryBranchMergeStatus {
  if (
    meta.mergeStatus === 'ready_clean' &&
    report &&
    report.status !== 'empty' &&
    (report.conflicts.length > 0 || report.lockedConflictCount > 0 || !report.canDirectMerge)
  ) {
    return 'ready_conflict';
  }
  return meta.mergeStatus;
}

function fileStatusColor(
  status: BranchFileDiffSummary['status'],
): 'success' | 'informative' | 'danger' {
  return status === 'added' ? 'success' : status === 'deleted' ? 'danger' : 'informative';
}

interface BranchSummaryBodyProps {
  report: BranchDryRunMergeReport | null;
  busyKind: 'dry_run' | 'merging' | 'discarding' | null;
  hasError: boolean;
  expandedDiffPaths: Record<string, boolean>;
  onToggleDiff: (filePath: string) => void;
  onRecheck: () => void;
  t: (key: string, vars?: TranslateVars) => string;
}

function BranchSummaryBody({
  report,
  busyKind,
  hasError,
  expandedDiffPaths,
  onToggleDiff,
  onRecheck,
  t,
}: BranchSummaryBodyProps) {
  if (busyKind === 'dry_run' && !report) {
    return (
      <StatusIndicator
        status="running"
        label={t('deepInquiryPanorama.branchMerge.checkingChanges')}
      />
    );
  }
  const recheckFooter = (
    <div className="di-branch-merge__summary-foot">
      <Button
        size="small"
        appearance="subtle"
        icon={<FluentIcon name="refresh" />}
        disabled={Boolean(busyKind)}
        data-testid="di-branch-recheck-btn"
        onClick={onRecheck}
      >
        {t('deepInquiryPanorama.branchMerge.refreshDryRunBtn')}
      </Button>
    </div>
  );
  if (!report) {
    return (
      <>
        {!hasError && (
          <p className="di-branch-merge__empty" data-testid="di-branch-empty-hint">
            {t('deepInquiryPanorama.branchMerge.emptySummaryHint')}
          </p>
        )}
        {recheckFooter}
      </>
    );
  }
  const hasAny =
    report.conflicts.length > 0 ||
    report.domainChanges.length > 0 ||
    report.changedFiles.length > 0 ||
    report.journalOpsSummary.length > 0;

  return (
    <>
      {report.conflicts.length > 0 && (
        <div className="di-branch-merge__section" data-testid="di-branch-conflicts-list">
          <span className="di-branch-merge__section-title">
            {t('deepInquiryPanorama.branchMerge.conflictsTitle', {
              count: report.conflicts.length,
            })}
          </span>
          <ul className="di-branch-merge__list">
            {report.conflicts.map((conflict) => (
              <li
                key={conflict.id}
                className="di-branch-merge__conflict-item"
                data-testid={`di-branch-conflict-${conflict.id}`}
              >
                <div className="di-branch-merge__item-head">
                  <code className="di-branch-merge__code">{conflict.filePath}</code>
                  <Badge
                    appearance="outline"
                    size="small"
                    shape="rounded"
                    data-testid={`di-branch-conflict-domain-${conflict.id}`}
                  >
                    {localizeMergeDomain(conflict.domain, t)}
                  </Badge>
                  {conflict.fieldPath && (
                    <code className="di-branch-merge__code">{conflict.fieldPath}</code>
                  )}
                  {conflict.locked && (
                    <Badge appearance="tint" color="danger" size="small" shape="rounded">
                      {t('deepInquiryPanorama.branchMerge.conflictLockedTag')}
                    </Badge>
                  )}
                </div>
                <div className="di-branch-merge__item-desc">
                  {t(
                    `deepInquiryPanorama.branchMerge.conflictReason_${conflict.reason as StructuredMergeConflictReason}`,
                  )}
                </div>
                {(conflict.mainSummary || conflict.branchSummary) && (
                  <div className="di-branch-merge__conflict-compare">
                    {conflict.mainSummary && (
                      <span>
                        <strong>{t('deepInquiryPanorama.branchMerge.conflictMainLabel')}</strong>
                        {conflict.mainSummary}
                      </span>
                    )}
                    {conflict.branchSummary && (
                      <span>
                        <strong>{t('deepInquiryPanorama.branchMerge.conflictBranchLabel')}</strong>
                        {conflict.branchSummary}
                      </span>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {report.domainChanges.length > 0 && (
        <div className="di-branch-merge__section" data-testid="di-branch-domains-list">
          <span className="di-branch-merge__section-title">
            {t('deepInquiryPanorama.branchMerge.domainsTitle')}
          </span>
          <div className="di-branch-merge__chips">
            {report.domainChanges.map((dom) => (
              <div key={dom.domain} className="di-branch-merge__domain-chip">
                <Badge
                  appearance="outline"
                  size="small"
                  shape="rounded"
                  data-testid={`di-branch-domain-badge-${dom.domain}`}
                >
                  {localizeMergeDomain(dom.domain, t)}
                </Badge>
                <span className="di-branch-merge__delta">
                  {t('deepInquiryPanorama.branchMerge.domainDelta', {
                    added: dom.added,
                    modified: dom.modified,
                    deleted: dom.deleted,
                  })}
                </span>
                {dom.summary && <span className="di-branch-merge__item-desc">{dom.summary}</span>}
              </div>
            ))}
          </div>
        </div>
      )}

      {report.changedFiles.length > 0 && (
        <div className="di-branch-merge__section" data-testid="di-branch-files-list">
          <span className="di-branch-merge__section-title">
            {t('deepInquiryPanorama.branchMerge.filesTitle', { count: report.changedFiles.length })}
          </span>
          <ul className="di-branch-merge__list">
            {report.changedFiles.map((file) => {
              const diffOpen = Boolean(expandedDiffPaths[file.filePath]);
              return (
                <li key={file.filePath} className="di-branch-merge__file-item">
                  <div className="di-branch-merge__item-head">
                    <Badge
                      appearance="tint"
                      color={fileStatusColor(file.status)}
                      size="small"
                      shape="rounded"
                    >
                      {t(`deepInquiryPanorama.branchMerge.fileStatus_${file.status}`)}
                    </Badge>
                    <code className="di-branch-merge__code">{file.filePath}</code>
                    <span className="di-branch-merge__delta">{`+${file.addedLines} / -${file.removedLines}`}</span>
                    {file.previewUnifiedDiff && (
                      <Button
                        size="small"
                        appearance="subtle"
                        aria-expanded={diffOpen}
                        data-testid={`di-branch-diff-toggle-${file.filePath}`}
                        onClick={() => onToggleDiff(file.filePath)}
                      >
                        {t(
                          diffOpen
                            ? 'deepInquiryPanorama.branchMerge.diffPreviewToggleHide'
                            : 'deepInquiryPanorama.branchMerge.diffPreviewToggleShow',
                        )}
                      </Button>
                    )}
                  </div>
                  {file.previewUnifiedDiff && diffOpen && (
                    <pre
                      className="di-branch-merge__diff-pre"
                      data-testid={`di-branch-diff-preview-${file.filePath}`}
                    >
                      {file.previewUnifiedDiff}
                    </pre>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {report.journalOpsSummary.length > 0 && (
        <div className="di-branch-merge__section" data-testid="di-branch-journal-ops-list">
          <span className="di-branch-merge__section-title">
            {t('deepInquiryPanorama.branchMerge.journalOpsTitle', {
              count: report.journalOpsSummary.length,
            })}
          </span>
          <ul className="di-branch-merge__list">
            {report.journalOpsSummary.map((op) => (
              <li key={op.opId} className="di-branch-merge__journal-item">
                <Badge appearance="outline" size="small" shape="rounded">
                  {t(
                    `deepInquiryPanorama.branchMerge.journalKind_${op.kind as BranchJournalOpKind}`,
                  )}
                </Badge>
                {op.summary && <span className="di-branch-merge__item-desc">{op.summary}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {!hasAny && (
        <p className="di-branch-merge__empty" data-testid="di-branch-empty-hint">
          {t('deepInquiryPanorama.branchMerge.emptySummaryHint')}
        </p>
      )}

      {recheckFooter}
    </>
  );
}

/**
 * Silent-by-default shadow branch merge action bar for DeepInquiry runs.
 * Renders null whenever the run is not a shadow `branch_workspace` or `mergeStatus === 'none'`.
 * Mounted in both DeepInquiryWorkbench (full) and DeepInquiryFocusStrip (compact).
 */
export function BranchMergeActionBar({
  run,
  branchMetadata,
  compact = false,
}: BranchMergeActionBarProps) {
  const { resolvedLocale, currentProject } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
    })),
  );
  const {
    liveReport,
    busyKind,
    branchError,
    diBranchDryRun,
    diDirectMergeInquiryBranch,
    diDiscardInquiryBranch,
    diClearBranchError,
  } = useDeepInquiryStore(
    useShallow((s) => ({
      liveReport: s.diBranchDryRunByRunId[run.runId] ?? null,
      busyKind: s.diBranchBusyByRunId[run.runId] ?? null,
      branchError: s.diBranchErrorByRunId[run.runId] ?? null,
      diBranchDryRun: s.diBranchDryRun,
      diDirectMergeInquiryBranch: s.diDirectMergeInquiryBranch,
      diDiscardInquiryBranch: s.diDiscardInquiryBranch,
      diClearBranchError: s.diClearBranchError,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const [summaryOpen, setSummaryOpen] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [expandedDiffPaths, setExpandedDiffPaths] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setSummaryOpen(false);
    setConfirmingDiscard(false);
    setExpandedDiffPaths({});
  }, [run.runId]);

  const meta = branchMetadata ?? run.branchMetadata ?? null;
  if (!meta || meta.workspaceMode !== 'branch_workspace' || meta.mergeStatus === 'none')
    return null;

  const report = liveReport ?? meta.mergeReport ?? null;
  const effectiveStatus = resolveEffectiveMergeStatus(meta, report);
  const branchLabel = meta.branchName?.trim() || `di/${run.runId.slice(0, 8)}`;
  const isSandbox = isShowcaseSandboxProjectLike(currentProject);
  const conflictCount = report?.conflicts.length ?? 0;
  const lockedConflictCount = report?.lockedConflictCount ?? 0;
  const isEmptyReport = effectiveStatus === 'ready_clean' && report?.status === 'empty';
  const canDirectMerge =
    effectiveStatus === 'ready_clean' && !isEmptyReport && (report ? report.canDirectMerge : true);
  const hasActions =
    effectiveStatus === 'ready_clean' ||
    effectiveStatus === 'ready_conflict' ||
    effectiveStatus === 'failed';
  const hasSummary = effectiveStatus === 'ready_clean' || effectiveStatus === 'ready_conflict';

  const handleToggleSummary = () => {
    const nextOpen = !summaryOpen;
    setSummaryOpen(nextOpen);
    if (nextOpen && !report && !busyKind) void diBranchDryRun({ runId: run.runId });
  };

  const handleDirectMerge = async () => {
    if (busyKind || isSandbox) return;
    setConfirmingDiscard(false);
    await diDirectMergeInquiryBranch({ runId: run.runId, requireCleanDirectMerge: true });
  };

  const handleDiscardConfirm = async () => {
    if (busyKind || isSandbox) return;
    const res = await diDiscardInquiryBranch({ runId: run.runId });
    if (res?.ok) {
      setConfirmingDiscard(false);
      setSummaryOpen(false);
    }
  };

  const handleHandoffToLeader = () => {
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      runId: run.runId,
      ...resolveRunHandoffTrackMeta(run),
      sourceLabel: branchLabel,
      prompt: t('deepInquiryPanorama.branchMerge.leaderHandoffPrompt', {
        runTitle: run.title,
        runId: run.runId,
        branchName: branchLabel,
        conflictCount: Math.max(conflictCount, effectiveStatus === 'ready_conflict' ? 1 : 0),
        lockedCount: lockedConflictCount,
      }),
    });
  };

  const rootClassName = [
    'di-branch-merge-bar',
    compact ? 'di-branch-merge-bar--compact' : '',
    `di-branch-merge-bar--${effectiveStatus}`,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section
      className={rootClassName}
      data-testid={compact ? 'di-branch-merge-bar-compact' : 'di-branch-merge-bar'}
      data-branch-merge-status={effectiveStatus}
      data-branch-run-id={run.runId}
    >
      <div className="di-branch-merge-bar__row">
        <div className="di-branch-merge-bar__status">
          {effectiveStatus === 'active' && (
            <Badge
              appearance="tint"
              color="informative"
              size="small"
              shape="rounded"
              icon={<FluentIcon name="branch" />}
              data-testid="di-branch-status-badge"
              title={branchLabel}
            >
              {t('deepInquiryPanorama.branchMerge.statusActiveBadge', {
                branch: branchLabel,
                commits: meta.commitCount,
              })}
            </Badge>
          )}
          {effectiveStatus === 'ready_clean' && isEmptyReport && (
            <Badge
              appearance="tint"
              color="subtle"
              size="small"
              shape="rounded"
              icon={<FluentIcon name="branch" />}
              data-testid="di-branch-status-badge"
              title={branchLabel}
            >
              {t('deepInquiryPanorama.branchMerge.statusEmptyBadge', { branch: branchLabel })}
            </Badge>
          )}
          {effectiveStatus === 'ready_clean' && !isEmptyReport && (
            <>
              <Badge
                appearance="tint"
                color="success"
                size="small"
                shape="rounded"
                icon={<FluentIcon name="branch" />}
                data-testid="di-branch-status-badge"
                title={branchLabel}
              >
                {t('deepInquiryPanorama.branchMerge.statusReadyCleanBadge', {
                  branch: branchLabel,
                })}
              </Badge>
              {!compact && report && (
                <span className="di-branch-merge-bar__meta" data-testid="di-branch-clean-meta">
                  {t('deepInquiryPanorama.branchMerge.statusReadyCleanMeta', {
                    files: report.changedFiles.length,
                    ops: report.journalOpCount,
                  })}
                </span>
              )}
            </>
          )}
          {effectiveStatus === 'ready_conflict' && (
            <>
              <Badge
                appearance="tint"
                color="warning"
                size="small"
                shape="rounded"
                icon={<FluentIcon name="warning" />}
                data-testid="di-branch-status-badge"
                title={branchLabel}
              >
                {conflictCount > 0
                  ? t('deepInquiryPanorama.branchMerge.statusReadyConflictBadge', {
                      count: conflictCount,
                    })
                  : t('deepInquiryPanorama.branchMerge.statusReadyConflictGeneric', {
                      branch: branchLabel,
                    })}
              </Badge>
              {lockedConflictCount > 0 && (
                <Badge
                  appearance="tint"
                  color="danger"
                  size="small"
                  shape="rounded"
                  icon={<FluentIcon name="shield" />}
                  data-testid="di-branch-locked-conflict-badge"
                >
                  {t('deepInquiryPanorama.branchMerge.statusLockedConflictBadge', {
                    count: lockedConflictCount,
                  })}
                </Badge>
              )}
            </>
          )}
          {effectiveStatus === 'merged' && (
            <Badge
              appearance="tint"
              color="success"
              size="small"
              shape="rounded"
              icon={<FluentIcon name="check" />}
              data-testid="di-branch-status-badge"
              title={branchLabel}
            >
              {t('deepInquiryPanorama.branchMerge.statusMergedBadge')}
            </Badge>
          )}
          {effectiveStatus === 'discarded' && (
            <Badge
              appearance="tint"
              color="subtle"
              size="small"
              shape="rounded"
              icon={<FluentIcon name="branch" />}
              data-testid="di-branch-status-badge"
              title={branchLabel}
            >
              {t('deepInquiryPanorama.branchMerge.statusDiscardedBadge')}
            </Badge>
          )}
          {effectiveStatus === 'failed' && (
            <Badge
              appearance="tint"
              color="danger"
              size="small"
              shape="rounded"
              icon={<FluentIcon name="error" />}
              data-testid="di-branch-status-badge"
              title={branchLabel}
            >
              {t('deepInquiryPanorama.branchMerge.statusFailedBadge', { branch: branchLabel })}
            </Badge>
          )}
        </div>

        {hasActions && (
          <div className="di-branch-merge-bar__actions">
            {effectiveStatus === 'ready_clean' && canDirectMerge && (
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="check" />}
                disabled={Boolean(busyKind) || isSandbox}
                data-testid="di-branch-direct-merge-btn"
                onClick={() => void handleDirectMerge()}
              >
                {busyKind === 'merging'
                  ? t('deepInquiryPanorama.branchMerge.mergingBtn')
                  : t('deepInquiryPanorama.branchMerge.directMergeBtn')}
              </Button>
            )}
            {(effectiveStatus === 'ready_conflict' || effectiveStatus === 'failed') && (
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="chat" />}
                disabled={Boolean(busyKind)}
                data-testid="di-branch-handoff-leader-btn"
                onClick={handleHandoffToLeader}
              >
                {t('deepInquiryPanorama.branchMerge.handoffLeaderBtn')}
              </Button>
            )}
            {hasSummary && (
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name={summaryOpen ? 'chevronUp' : 'chevronDown'} />}
                aria-expanded={summaryOpen}
                data-testid="di-branch-toggle-summary-btn"
                onClick={handleToggleSummary}
              >
                {effectiveStatus === 'ready_conflict'
                  ? t(
                      summaryOpen
                        ? 'deepInquiryPanorama.branchMerge.hideConflictsBtn'
                        : 'deepInquiryPanorama.branchMerge.viewConflictsBtn',
                    )
                  : t(
                      summaryOpen
                        ? 'deepInquiryPanorama.branchMerge.hideSummaryBtn'
                        : 'deepInquiryPanorama.branchMerge.viewSummaryBtn',
                    )}
              </Button>
            )}
            {confirmingDiscard ? (
              <div
                className="di-branch-merge__discard-confirm"
                data-testid="di-branch-discard-confirm-strip"
              >
                {!compact && (
                  <span className="di-branch-merge__discard-hint">
                    {t('deepInquiryPanorama.branchMerge.discardConfirmPrompt')}
                  </span>
                )}
                <DangerButton
                  size="small"
                  appearance="primary"
                  disabled={Boolean(busyKind) || isSandbox}
                  data-testid="di-branch-discard-confirm-btn"
                  onClick={() => void handleDiscardConfirm()}
                >
                  {busyKind === 'discarding'
                    ? t('deepInquiryPanorama.branchMerge.discardingBtn')
                    : t('deepInquiryPanorama.branchMerge.discardConfirmBtn')}
                </DangerButton>
                <Button
                  size="small"
                  appearance="subtle"
                  disabled={Boolean(busyKind)}
                  data-testid="di-branch-discard-cancel-btn"
                  onClick={() => setConfirmingDiscard(false)}
                >
                  {t('deepInquiryPanorama.branchMerge.cancelBtn')}
                </Button>
              </div>
            ) : (
              <DangerButton
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="delete" />}
                disabled={Boolean(busyKind) || isSandbox}
                data-testid="di-branch-discard-btn"
                onClick={() => setConfirmingDiscard(true)}
              >
                {t('deepInquiryPanorama.branchMerge.discardBtn')}
              </DangerButton>
            )}
          </div>
        )}
      </div>

      {branchError && (
        <AlertBanner
          intent={effectiveStatus === 'ready_conflict' ? 'warning' : 'error'}
          compact
          onDismiss={() => diClearBranchError(run.runId)}
          data-testid="di-branch-error-banner"
        >
          {branchError}
        </AlertBanner>
      )}

      {hasSummary && (
        <SpringCollapse open={summaryOpen} data-testid="di-branch-summary-collapse">
          <div className="di-branch-merge__summary" data-testid="di-branch-summary-body">
            <BranchSummaryBody
              report={report}
              busyKind={busyKind}
              hasError={Boolean(branchError)}
              expandedDiffPaths={expandedDiffPaths}
              onToggleDiff={(filePath) =>
                setExpandedDiffPaths((prev) => ({ ...prev, [filePath]: !prev[filePath] }))
              }
              onRecheck={() => void diBranchDryRun({ runId: run.runId })}
              t={t}
            />
          </div>
        </SpringCollapse>
      )}
    </section>
  );
}
