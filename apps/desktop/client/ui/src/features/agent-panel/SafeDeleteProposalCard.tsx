import { useState } from 'react';
import type {
  DeleteImpactReport,
  DeleteTarget,
  ExecuteSafeDeleteInput,
  ExtendedChapterDeletePolicy,
} from '@closure/shared-contracts';
import { Badge, Button, DangerButton, FluentIcon, Select } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { executeSafeDelete, rollbackLatestChapter } from '../../shared/api/safeDelete';
import { useI18n } from '../../shared/i18n/useI18n';
import { isProjectRunActive } from '../../shared/store/agentSessionHelpers';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { randomUUID } from '../../shared/util/id';
import {
  ensureSafeDeletePortalMounted,
  syncWorkspaceAfterSafeDeleteMutation,
  useSafeDeleteStore,
} from '../safe-delete';
import { buildSafeDeleteTopSummary } from '../safe-delete/safeDeleteI18n';
import { classifyBlastRef } from '../safe-delete/SafeDeleteModal';
import '../safe-delete/safeDelete.css';
import { callDesktop, getDesktopNamespace } from '../../shared/api/callDesktop';

export type SafeDeleteProposalEnvelope =
  | {
      kind: 'safe_delete_proposal';
      proposalId: string;
      ok: boolean;
      target: DeleteTarget;
      chapterPolicy?: ExtendedChapterDeletePolicy;
      reassignments?: ExecuteSafeDeleteInput['reassignments'];
      confirmUnlockLocked?: boolean;
      reason?: string;
      report?: DeleteImpactReport;
      error?: string;
    }
  | {
      kind: 'chapter_rollback_proposal';
      proposalId: string;
      ok: boolean;
      chapterId?: string;
      episodeIds: string[];
      policy: 'rollback_latest_keep_episode' | 'rollback_latest_with_episode';
      removedRefs: string[];
      updatedRefs: string[];
      reason?: string;
      report?: DeleteImpactReport;
      error?: string;
    }
  | {
      kind: 'git_restore_proposal';
      proposalId: string;
      ok: boolean;
      targetOid: string;
      shortOid: string;
      targetMessage: string;
      targetTag?: string;
      currentBranch: string;
      dirtyFileCount: number;
      affectedFiles: Array<{ filepath: string; status: 'added' | 'modified' | 'deleted' }>;
      affectedChapterIds: string[];
      touchesProjectYaml: boolean;
      touchesAtlas: boolean;
      reason?: string;
      error?: string;
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function buildLocalizedProposalSummary(
  report: DeleteImpactReport,
  isVisualAssetTarget: boolean,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const seenKeys = new Set<string>();
  let visualBacklinkCount = 0;
  let totalBlastCount = 0;
  const allRefs = [
    ...report.hardNarrativeConflicts,
    ...report.reassignableRefs,
    ...report.autoCleanableRefs,
  ];
  for (const ref of allRefs) {
    const dedupeKey = `${ref.scope}|${ref.path}|${ref.summary}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    totalBlastCount += 1;
    if (classifyBlastRef(ref) === 'visual_assets') visualBacklinkCount += 1;
  }
  if (report.atlasCascadePlan) {
    for (const rem of report.atlasCascadePlan.removedIds) {
      const dedupeKey = `atlas|atlas.${rem.collection}.${rem.id}|${rem.collection}:${rem.id}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      totalBlastCount += 1;
      if (rem.collection === 'assets') visualBacklinkCount += 1;
    }
  }
  return buildSafeDeleteTopSummary(
    report,
    visualBacklinkCount,
    totalBlastCount,
    isVisualAssetTarget,
    t,
  );
}

/**
 * Extract a mandatory author-confirmation proposal envelope emitted by
 * `propose_safe_delete`, `propose_chapter_rollback`, or `propose_git_restore`.
 */
export function extractSafeDeleteProposal(result: {
  toolId?: string;
  toolName?: string;
  toolCallId?: string;
  metadata?: unknown;
}): SafeDeleteProposalEnvelope | null {
  const meta = isRecord(result.metadata) ? result.metadata : null;
  if (!meta) return null;

  const toolName = result.toolName ?? result.toolId ?? '';
  const pType =
    typeof meta.proposalType === 'string'
      ? meta.proposalType
      : typeof meta.type === 'string'
        ? meta.type
        : '';

  if (pType === 'safe_delete_proposal' || toolName === 'propose_safe_delete') {
    const rawTarget = isRecord(meta.target) ? meta.target : null;
    if (!rawTarget || typeof rawTarget.kind !== 'string' || typeof rawTarget.id !== 'string') {
      return null;
    }
    const rawReassign = isRecord(meta.reassignments) ? meta.reassignments : null;
    const parsedReassign: NonNullable<ExecuteSafeDeleteInput['reassignments']> = {};
    if (rawReassign) {
      if (typeof rawReassign.fallbackPhaseId === 'string' && rawReassign.fallbackPhaseId.trim()) {
        parsedReassign.fallbackPhaseId = rawReassign.fallbackPhaseId.trim();
      }
      if (
        typeof rawReassign.fallbackLocationId === 'string' &&
        rawReassign.fallbackLocationId.trim()
      ) {
        parsedReassign.fallbackLocationId = rawReassign.fallbackLocationId.trim();
      }
      if (typeof rawReassign.fallbackLineId === 'string' && rawReassign.fallbackLineId.trim()) {
        parsedReassign.fallbackLineId = rawReassign.fallbackLineId.trim();
      }
      if (
        typeof rawReassign.fallbackChapterId === 'string' &&
        rawReassign.fallbackChapterId.trim()
      ) {
        parsedReassign.fallbackChapterId = rawReassign.fallbackChapterId.trim();
      }
    }
    return {
      kind: 'safe_delete_proposal',
      proposalId:
        typeof meta.proposalId === 'string'
          ? meta.proposalId
          : (result.toolCallId ?? `delprop_${rawTarget.kind}_${rawTarget.id}`),
      ok: meta.ok !== false,
      target: {
        kind: rawTarget.kind as DeleteTarget['kind'],
        id: rawTarget.id,
        ...(typeof rawTarget.collection === 'string' && rawTarget.collection.trim()
          ? { collection: rawTarget.collection.trim() as DeleteTarget['collection'] }
          : {}),
        ...(typeof rawTarget.label === 'string' ? { label: rawTarget.label } : {}),
      },
      ...(typeof meta.chapterPolicy === 'string'
        ? { chapterPolicy: meta.chapterPolicy as ExtendedChapterDeletePolicy }
        : {}),
      ...(Object.keys(parsedReassign).length > 0 ? { reassignments: parsedReassign } : {}),
      ...(typeof meta.confirmUnlockLocked === 'boolean'
        ? { confirmUnlockLocked: meta.confirmUnlockLocked }
        : {}),
      ...(typeof meta.reason === 'string' && meta.reason.trim()
        ? { reason: meta.reason.trim() }
        : {}),
      ...(isRecord(meta.report) ? { report: meta.report as unknown as DeleteImpactReport } : {}),
      ...(typeof meta.error === 'string' ? { error: meta.error } : {}),
    };
  }

  if (pType === 'chapter_rollback_proposal' || toolName === 'propose_chapter_rollback') {
    const rawPolicy =
      meta.policy === 'rollback_latest_with_episode'
        ? 'rollback_latest_with_episode'
        : 'rollback_latest_keep_episode';
    return {
      kind: 'chapter_rollback_proposal',
      proposalId:
        typeof meta.proposalId === 'string'
          ? meta.proposalId
          : (result.toolCallId ?? 'rbprop_latest'),
      ok: meta.ok !== false,
      ...(typeof meta.chapterId === 'string' ? { chapterId: meta.chapterId } : {}),
      episodeIds: Array.isArray(meta.episodeIds)
        ? meta.episodeIds.filter((x): x is string => typeof x === 'string')
        : [],
      policy: rawPolicy,
      removedRefs: Array.isArray(meta.removedRefs)
        ? meta.removedRefs.filter((x): x is string => typeof x === 'string')
        : [],
      updatedRefs: Array.isArray(meta.updatedRefs)
        ? meta.updatedRefs.filter((x): x is string => typeof x === 'string')
        : [],
      ...(typeof meta.reason === 'string' && meta.reason.trim()
        ? { reason: meta.reason.trim() }
        : {}),
      ...(isRecord(meta.report) ? { report: meta.report as unknown as DeleteImpactReport } : {}),
      ...(typeof meta.error === 'string' ? { error: meta.error } : {}),
    };
  }

  if (pType === 'git_restore_proposal' || toolName === 'propose_git_restore') {
    const targetOid = typeof meta.targetOid === 'string' ? meta.targetOid : '';
    if (!targetOid && meta.ok !== false) return null;
    const affectedFiles = Array.isArray(meta.affectedFiles)
      ? meta.affectedFiles
          .filter(isRecord)
          .filter(
            (f): f is { filepath: string; status: 'added' | 'modified' | 'deleted' } =>
              typeof f.filepath === 'string' &&
              (f.status === 'added' || f.status === 'modified' || f.status === 'deleted'),
          )
      : [];
    return {
      kind: 'git_restore_proposal',
      proposalId:
        typeof meta.proposalId === 'string'
          ? meta.proposalId
          : (result.toolCallId ?? `gitprop_${targetOid.slice(0, 7)}`),
      ok: meta.ok !== false,
      targetOid,
      shortOid:
        typeof meta.shortOid === 'string' && meta.shortOid ? meta.shortOid : targetOid.slice(0, 7),
      targetMessage: typeof meta.targetMessage === 'string' ? meta.targetMessage : '',
      ...(typeof meta.targetTag === 'string' ? { targetTag: meta.targetTag } : {}),
      currentBranch: typeof meta.currentBranch === 'string' ? meta.currentBranch : 'main',
      dirtyFileCount: typeof meta.dirtyFileCount === 'number' ? meta.dirtyFileCount : 0,
      affectedFiles,
      affectedChapterIds: Array.isArray(meta.affectedChapterIds)
        ? meta.affectedChapterIds.filter((x): x is string => typeof x === 'string')
        : [],
      touchesProjectYaml: Boolean(meta.touchesProjectYaml),
      touchesAtlas: Boolean(meta.touchesAtlas),
      ...(typeof meta.reason === 'string' && meta.reason.trim()
        ? { reason: meta.reason.trim() }
        : {}),
      ...(typeof meta.error === 'string' ? { error: meta.error } : {}),
    };
  }

  return null;
}

export interface SafeDeleteProposalCardProps {
  proposal: SafeDeleteProposalEnvelope;
}

export function SafeDeleteProposalCard({ proposal }: SafeDeleteProposalCardProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const novelChapters = useAppStore((s) => s.novelChapters);
  const runBusy = useAppStore((s) => isProjectRunActive(s));
  const { t } = useI18n(resolvedLocale);

  const [status, setStatus] = useState<'idle' | 'executing' | 'executed' | 'dismissed'>('idle');
  const [executedOpId, setExecutedOpId] = useState<string>('');
  const [errorText, setErrorText] = useState<string | null>(
    proposal.ok ? null : (proposal.error ?? 'unavailable'),
  );
  const [showFiles, setShowFiles] = useState(false);

  const [chapterPolicy, setChapterPolicy] = useState<'renumber_shift' | 'preserve_gap_freeze'>(
    () => {
      if (
        proposal.kind === 'safe_delete_proposal' &&
        (proposal.chapterPolicy === 'renumber_shift' ||
          proposal.chapterPolicy === 'intermediate_remove_shift_numbering')
      ) {
        return 'renumber_shift';
      }
      return 'preserve_gap_freeze';
    },
  );

  const [rollbackPolicy, setRollbackPolicy] = useState<
    'rollback_latest_keep_episode' | 'rollback_latest_with_episode'
  >(() =>
    proposal.kind === 'chapter_rollback_proposal'
      ? proposal.policy
      : 'rollback_latest_keep_episode',
  );

  if (status === 'dismissed') {
    return (
      <aside
        className="safe-delete-proposal-card safe-delete-proposal-card--dismissed"
        data-testid="safe-delete-proposal-dismissed"
        data-proposal-id={proposal.proposalId}
      >
        <span>{t('agent.safeDeleteProposal.dismissedNotice')}</span>
      </aside>
    );
  }

  const isIntermediateChapter = (() => {
    if (proposal.kind !== 'safe_delete_proposal' || proposal.target.kind !== 'chapter')
      return false;
    if (novelChapters.length > 0) {
      const targetChapter = novelChapters.find((c) => c.id === proposal.target.id);
      if (targetChapter) {
        const maxOrder = Math.max(...novelChapters.map((c) => c.sortOrder));
        return targetChapter.sortOrder < maxOrder;
      }
    }
    const policy = proposal.chapterPolicy ?? proposal.report?.recommendedChapterPolicy;
    return (
      policy === 'renumber_shift' ||
      policy === 'preserve_gap_freeze' ||
      policy === 'intermediate_clear_keep_numbering' ||
      policy === 'intermediate_remove_shift_numbering'
    );
  })();

  const handleConfirm = async () => {
    if (!projectPath || status === 'executing' || !proposal.ok) return;
    setStatus('executing');
    setErrorText(null);

    try {
      if (proposal.kind === 'safe_delete_proposal') {
        const res = await executeSafeDelete({
          projectPath,
          target: proposal.target,
          operationId: proposal.proposalId,
          ...(isIntermediateChapter ? { chapterPolicy } : {}),
          ...(proposal.reassignments ? { reassignments: proposal.reassignments } : {}),
          ...(proposal.confirmUnlockLocked ? { confirmUnlockLocked: true } : {}),
          dryRun: false,
        });
        if (!res.ok) {
          setStatus('idle');
          setErrorText(res.error ?? res.report?.blockedReason ?? 'safe-delete-failed');
          return;
        }
        await syncWorkspaceAfterSafeDeleteMutation({
          projectPath,
          closedRelativePaths:
            proposal.target.kind === 'chapter' ? [`chapters/${proposal.target.id}.md`] : [],
        });
        setExecutedOpId(res.opId);
        setStatus('executed');
        return;
      }

      if (proposal.kind === 'chapter_rollback_proposal') {
        const res = await rollbackLatestChapter({
          projectPath,
          chapterId: proposal.chapterId,
          policy: rollbackPolicy,
          operationId: proposal.proposalId,
          dryRun: false,
        });
        if (!res.ok) {
          setStatus('idle');
          setErrorText(res.error ?? 'rollback-failed');
          return;
        }
        await syncWorkspaceAfterSafeDeleteMutation({
          projectPath,
          closedRelativePaths: res.chapterId ? [`chapters/${res.chapterId}.md`] : [],
        });
        setExecutedOpId(res.opId);
        setStatus('executed');
        return;
      }

      if (proposal.kind === 'git_restore_proposal') {
        if (runBusy) {
          setStatus('idle');
          setErrorText(t('agent.safeDeleteProposal.gitRunActiveBlocked'));
          return;
        }
        if (!getDesktopNamespace('git')?.gitRestoreVersion) {
          setStatus('idle');
          setErrorText('desktop-git-restore-unavailable');
          return;
        }
        const res = await callDesktop('git', 'gitRestoreVersion', {
          projectPath,
          targetOid: proposal.targetOid,
          actionId: `prop_${proposal.proposalId}_${randomUUID().slice(0, 8)}`,
          message: proposal.reason || `Restore to ${proposal.shortOid}`,
        });
        if (res.state !== 'restored') {
          setStatus('idle');
          setErrorText(res.error?.detail ?? res.state);
          return;
        }
        await syncWorkspaceAfterSafeDeleteMutation({ projectPath });
        setExecutedOpId(proposal.shortOid);
        setStatus('executed');
        useToastStore
          .getState()
          .showToast(
            t('agent.safeDeleteProposal.executedGitRestoreNotice', { oid: proposal.shortOid }),
            'success',
          );
      }
    } catch (err) {
      setStatus('idle');
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const kicker =
    proposal.kind === 'safe_delete_proposal'
      ? t('agent.safeDeleteProposal.safeDeleteKicker')
      : proposal.kind === 'chapter_rollback_proposal'
        ? t('agent.safeDeleteProposal.rollbackKicker')
        : t('agent.safeDeleteProposal.gitRestoreKicker');

  return (
    <aside
      className="safe-delete-proposal-card"
      data-testid={`safe-delete-proposal-card-${proposal.kind}`}
      data-proposal-id={proposal.proposalId}
    >
      <div className="safe-delete-proposal-card__head">
        <FluentIcon name={proposal.kind === 'safe_delete_proposal' ? 'delete' : 'undo'} />
        <span className="safe-delete-proposal-card__kicker">{kicker}</span>
        {status !== 'executed' && (
          <Badge appearance="tint" color="warning">
            {t('agent.safeDeleteProposal.awaitingAuthorBadge')}
          </Badge>
        )}
        <Badge appearance="outline">{t('agent.safeDeleteProposal.safetyAnchorBadge')}</Badge>
      </div>

      <div className="safe-delete-proposal-card__body">
        {proposal.kind === 'safe_delete_proposal' && (
          <>
            <div>
              <strong>
                {t(`overviewSetup.safeDelete_targetKind_${proposal.target.kind}`)}:{' '}
                {proposal.target.label || proposal.target.id}
              </strong>
              {proposal.report
                ? ` — ${buildLocalizedProposalSummary(
                    proposal.report,
                    String(proposal.target.kind) === 'visual_asset',
                    t,
                  )}`
                : ''}
            </div>
            {proposal.report && (
              <div className="safe-delete-blast-badges">
                <Badge appearance="tint" color="informative">
                  {t('agent.safeDeleteProposal.autoCleanCount', {
                    count: proposal.report.autoCleanableRefs.length,
                  })}
                </Badge>
                {proposal.report.reassignableRefs.length > 0 && (
                  <Badge appearance="tint" color="warning">
                    {t('agent.safeDeleteProposal.reassignCount', {
                      count: proposal.report.reassignableRefs.length,
                    })}
                  </Badge>
                )}
                {proposal.report.hardNarrativeConflicts.length > 0 && (
                  <Badge appearance="tint" color="danger">
                    {t('agent.safeDeleteProposal.hardConflictCount', {
                      count: proposal.report.hardNarrativeConflicts.length,
                    })}
                  </Badge>
                )}
              </div>
            )}
            {isIntermediateChapter && status !== 'executed' && (
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: 'block', marginBottom: 4 }}>
                  {t('agent.safeDeleteProposal.intermediatePolicyLabel')}
                </label>
                <Select
                  size="small"
                  aria-label={t('agent.safeDeleteProposal.intermediatePolicyLabel')}
                  data-testid="proposal-intermediate-policy-select"
                  value={chapterPolicy}
                  onChange={(e) =>
                    setChapterPolicy(e.target.value as 'renumber_shift' | 'preserve_gap_freeze')
                  }
                >
                  <option value="preserve_gap_freeze">
                    {t('agent.safeDeleteProposal.policyPreserveGap')}
                  </option>
                  <option value="renumber_shift">
                    {t('agent.safeDeleteProposal.policyRenumberShift')}
                  </option>
                </Select>
              </div>
            )}
          </>
        )}

        {proposal.kind === 'chapter_rollback_proposal' && (
          <>
            {proposal.chapterId && (
              <div>
                <strong>
                  {t('overviewSetup.safeDelete_rollbackTargetChapter', {
                    chapterId: proposal.chapterId,
                  })}
                </strong>
              </div>
            )}
            <div>
              {t('agent.safeDeleteProposal.rollbackRefsSummary', {
                removed: proposal.removedRefs.length,
                updated: proposal.updatedRefs.length,
              })}
            </div>
            {status !== 'executed' && proposal.ok && (
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: 'block', marginBottom: 4 }}>
                  {t('agent.safeDeleteProposal.rollbackPolicyLabel')}
                </label>
                <Select
                  size="small"
                  aria-label={t('agent.safeDeleteProposal.rollbackPolicyLabel')}
                  data-testid="proposal-rollback-policy-select"
                  value={rollbackPolicy}
                  onChange={(e) =>
                    setRollbackPolicy(
                      e.target.value as
                        | 'rollback_latest_keep_episode'
                        | 'rollback_latest_with_episode',
                    )
                  }
                >
                  <option value="rollback_latest_keep_episode">
                    {t('agent.safeDeleteProposal.rollbackKeepEpisode')}
                  </option>
                  <option value="rollback_latest_with_episode">
                    {t('agent.safeDeleteProposal.rollbackWithEpisode')}
                  </option>
                </Select>
              </div>
            )}
          </>
        )}

        {proposal.kind === 'git_restore_proposal' && (
          <>
            <div>
              <strong>
                {t('agent.safeDeleteProposal.gitTargetCommit', {
                  oid: proposal.shortOid,
                  message: proposal.targetMessage.split('\n')[0] || proposal.shortOid,
                })}
              </strong>
              {proposal.targetTag && (
                <>
                  {' '}
                  <Badge appearance="tint" color="brand">
                    {proposal.targetTag}
                  </Badge>
                </>
              )}
            </div>
            <div>
              {t('agent.safeDeleteProposal.gitBranchAndDirty', {
                branch: proposal.currentBranch,
                dirty: proposal.dirtyFileCount,
              })}
            </div>
            <div className="safe-delete-blast-badges">
              <Badge appearance="tint" color="informative">
                {t('agent.safeDeleteProposal.gitAffectedSummary', {
                  files: proposal.affectedFiles.length,
                  chapters: proposal.affectedChapterIds.length,
                })}
              </Badge>
              {proposal.touchesProjectYaml && (
                <Badge appearance="tint" color="warning">
                  {t('agent.safeDeleteProposal.gitTouchesYamlBadge')}
                </Badge>
              )}
              {proposal.touchesAtlas && (
                <Badge appearance="tint" color="warning">
                  {t('agent.safeDeleteProposal.gitTouchesAtlasBadge')}
                </Badge>
              )}
            </div>
            {proposal.affectedFiles.length > 0 && (
              <div>
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => setShowFiles((prev) => !prev)}
                >
                  {showFiles
                    ? t('agent.safeDeleteProposal.gitHideFiles')
                    : t('agent.safeDeleteProposal.gitShowFiles', {
                        count: proposal.affectedFiles.length,
                      })}
                </Button>
                {showFiles && (
                  <ul className="safe-delete-proposal-files">
                    {proposal.affectedFiles.map((f) => (
                      <li key={f.filepath}>
                        [{f.status}] {f.filepath}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}

        {proposal.reason && (
          <div>{t('agent.safeDeleteProposal.reasonLabel', { reason: proposal.reason })}</div>
        )}

        {errorText && (
          <AlertBanner intent="error" compact>
            {proposal.ok
              ? renderAgentErrorMessage(errorText, t)
              : t('agent.safeDeleteProposal.unavailableError', {
                  error: renderAgentErrorMessage(errorText, t),
                })}
          </AlertBanner>
        )}
      </div>

      <div className="safe-delete-proposal-card__actions">
        {status === 'executed' ? (
          <>
            <Badge appearance="tint" color="success" data-testid="safe-delete-proposal-executed">
              {proposal.kind === 'safe_delete_proposal'
                ? t('agent.safeDeleteProposal.executedSafeDeleteNotice', { opId: executedOpId })
                : proposal.kind === 'chapter_rollback_proposal'
                  ? t('agent.safeDeleteProposal.executedRollbackNotice', { opId: executedOpId })
                  : t('agent.safeDeleteProposal.executedGitRestoreNotice', { oid: executedOpId })}
            </Badge>
            {proposal.kind !== 'git_restore_proposal' && projectPath && (
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="history" />}
                data-testid="proposal-open-trash-btn"
                onClick={() => {
                  ensureSafeDeletePortalMounted();
                  useSafeDeleteStore.getState().openTrashDrawer({ projectPath });
                }}
              >
                {t('agent.safeDeleteProposal.openTrashBtn')}
              </Button>
            )}
          </>
        ) : (
          <>
            <DangerButton
              size="small"
              disabled={!proposal.ok || !projectPath || status === 'executing'}
              data-testid="safe-delete-proposal-confirm-btn"
              onClick={() => {
                void handleConfirm();
              }}
            >
              {status === 'executing'
                ? t('agent.safeDeleteProposal.executingBtn')
                : proposal.kind === 'safe_delete_proposal'
                  ? t('agent.safeDeleteProposal.confirmSafeDeleteBtn')
                  : proposal.kind === 'chapter_rollback_proposal'
                    ? t('agent.safeDeleteProposal.confirmRollbackBtn')
                    : t('agent.safeDeleteProposal.confirmGitRestoreBtn')}
            </DangerButton>

            {proposal.kind !== 'git_restore_proposal' && proposal.ok && projectPath && (
              <Button
                size="small"
                appearance="secondary"
                data-testid="safe-delete-proposal-inspect-btn"
                onClick={() => {
                  ensureSafeDeletePortalMounted();
                  if (proposal.kind === 'safe_delete_proposal') {
                    useSafeDeleteStore.getState().openSafeDelete({
                      projectPath,
                      target: proposal.target,
                      isIntermediateChapter,
                      initialChapterPolicy: chapterPolicy,
                      operationId: proposal.proposalId,
                      initialReport: proposal.report,
                      reason: proposal.reason,
                    });
                  } else {
                    useSafeDeleteStore.getState().openChapterRollback({
                      projectPath,
                      chapterId: proposal.chapterId,
                      initialPolicy: rollbackPolicy,
                      operationId: proposal.proposalId,
                      initialReport: proposal.report,
                      reason: proposal.reason,
                    });
                  }
                }}
              >
                {t('agent.safeDeleteProposal.inspectImpactBtn')}
              </Button>
            )}

            <Button
              size="small"
              appearance="subtle"
              disabled={status === 'executing'}
              data-testid="safe-delete-proposal-dismiss-btn"
              onClick={() => setStatus('dismissed')}
            >
              {t('agent.safeDeleteProposal.dismissBtn')}
            </Button>
          </>
        )}
      </div>
    </aside>
  );
}
