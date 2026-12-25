import './agent-diff.css';
import { useEffect, useId, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import {
  nativeProfileCardKey,
  nativeProfileDetailKey,
} from '../../shared/store/authorProfilePatchSlice';
import { isProjectRunActive } from '../../shared/store/agentSessionHelpers';
import { useI18n } from '../../shared/i18n/useI18n';
import { useToastStore } from '../../shared/store/toastStore';
import { decideAuthorProposal } from '../../shared/api/researchAuthorApplication';
import { applyNativeAuthorProfileNote } from '../../shared/api/authorProfile';
import { randomUUID } from '../../shared/util/id';
import { FluentIcon, Button } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { toolPresentation } from './toolMeta';
import { CardFluentIcon } from './fluentCardIcons';
import { InlineNotice } from '../../shared/components/feedback';

export interface AuthorProfilePatchMeta {
  note: string;
  before: string;
  after: string;
  filePath?: string;
  authorProposal?: { proposalId: string; version: number; manifestHash: string };
}
type ToolResultLike = {
  toolCallId?: string;
  toolId?: string;
  toolName?: string;
  output?: string;
  metadata?: unknown;
};

export function extractAuthorProfilePatch(metadata: unknown): AuthorProfilePatchMeta | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = metadata as Record<string, unknown>;
  if (
    raw.type !== 'author_profile_patch' ||
    typeof raw.note !== 'string' ||
    !raw.note.trim() ||
    raw.note.length > 4000 ||
    typeof raw.before !== 'string' ||
    typeof raw.after !== 'string'
  )
    return null;
  const ref = raw.authorProposal as Record<string, unknown> | undefined;
  const authorProposal =
    ref &&
    typeof ref.proposalId === 'string' &&
    ref.proposalId &&
    Number.isSafeInteger(ref.version) &&
    (ref.version as number) > 0 &&
    typeof ref.manifestHash === 'string' &&
    /^[0-9a-f]{64}$/.test(ref.manifestHash)
      ? {
          proposalId: ref.proposalId,
          version: ref.version as number,
          manifestHash: ref.manifestHash,
        }
      : undefined;
  return {
    note: raw.note,
    before: raw.before,
    after: raw.after,
    ...(typeof raw.filePath === 'string' ? { filePath: raw.filePath } : {}),
    ...(authorProposal ? { authorProposal } : {}),
  };
}
export function authorProfilePatchCardKey(
  result: ToolResultLike,
  meta: AuthorProfilePatchMeta,
): string {
  const project = useAppStore.getState().currentProject?.path;
  return project && meta.authorProposal
    ? nativeProfileCardKey(project, meta.authorProposal.proposalId, meta.authorProposal.version)
    : `unsupported-author-profile:${result.toolCallId ?? 'missing'}`;
}
export function isAuthorProfilePatchResolved(
  result: ToolResultLike,
  resolved: Readonly<Record<string, 'applied' | 'rejected'>> | undefined,
): boolean {
  const meta = extractAuthorProfilePatch(result.metadata);
  return (
    !meta ||
    !meta.authorProposal ||
    resolved?.[authorProfilePatchCardKey(result, meta)] !== undefined
  );
}
export function pendingAuthorProfilePatchResults(
  messages: Iterable<{ toolResults?: readonly ToolResultLike[] }> | undefined,
  resolved: Readonly<Record<string, 'applied' | 'rejected'>> | undefined,
): ToolResultLike[] {
  return [...(messages ?? [])].flatMap((message) =>
    (message.toolResults ?? []).filter((result) => !isAuthorProfilePatchResolved(result, resolved)),
  );
}

export function AuthorProfilePatchCard({ result }: { result: ToolResultLike }) {
  const meta = extractAuthorProfilePatch(result.metadata);
  const {
    resolvedLocale,
    currentProject,
    agentLoading,
    resolvedAuthorProfilePatches,
    nativeAuthorProfileDetails,
    refreshAuthorProfileProposal,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      agentLoading: isProjectRunActive(s),
      resolvedAuthorProfilePatches: s.resolvedAuthorProfilePatches,
      nativeAuthorProfileDetails: s.nativeAuthorProfileDetails,
      refreshAuthorProfileProposal: s.refreshAuthorProfileProposal,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [showReviewed, setShowReviewed] = useState(false);
  const noteId = useId();
  const project = currentProject?.path;
  const proposalId = meta?.authorProposal?.proposalId;
  useEffect(() => {
    if (!project || !proposalId) return;
    let current = true;
    setError(undefined);
    void refreshAuthorProfileProposal(project, proposalId).catch((reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      current = false;
    };
  }, [project, proposalId, refreshAuthorProfileProposal]);
  if (!meta) return null;
  const view =
    project && proposalId
      ? nativeAuthorProfileDetails[nativeProfileDetailKey(project, proposalId)]
      : undefined;
  const ref = meta.authorProposal;
  const proposal = view?.versions.find(
    (version) =>
      version.version === ref?.version &&
      version.manifestHash === ref.manifestHash &&
      version.sourceRefs.some(
        (source) => source.kind === 'native-tool' && source.projectPath === project,
      ),
  );
  const target = proposal?.targets.find(
    (candidate) => candidate.targetKind === 'author-profile-note',
  );
  const exact =
    target?.targetKind === 'author-profile-note' &&
    target.note === meta.note &&
    proposal?.targets.length === 1;
  const outcome = resolvedAuthorProfilePatches[authorProfilePatchCardKey(result, meta)];
  const waiting = view?.receipts.some(
    (receipt) =>
      receipt.targetId === 'author_profile' && receipt.status === 'reconciliation-waiting',
  );
  const conflict = view?.receipts.some(
    (receipt) => receipt.targetId === 'author_profile' && receipt.status === 'rejected-conflict',
  );
  const stale = view?.staleDisclosure.map((finding) => finding.reason).join('; ');
  const canAct = exact && !waiting && !conflict && !stale && !outcome;

  const act = async (decision: 'approved' | 'rejected') => {
    if (busy || !project || !proposal || !ref || !canAct) return;
    setBusy(true);
    setError(undefined);
    const previous = view?.decisions.find(
      (choice) =>
        choice.decision === 'approved' &&
        choice.proposalVersion === ref.version &&
        choice.selectedTargetIds.includes('author_profile'),
    );
    const actionKey =
      decision === 'approved' && previous ? previous.actionKey : `author-profile:${randomUUID()}`;
    try {
      const chosen = await decideAuthorProposal({
        projectPath: project,
        proposalId: proposal.proposalId,
        proposalVersion: ref.version,
        actionKey,
        decision,
        selectedTargetIds: ['author_profile'],
      });
      if (chosen.status !== 'accepted') throw new Error(chosen.reason);
      if (decision === 'approved') {
        const applied = await applyNativeAuthorProfileNote({
          projectPath: project,
          proposalId: proposal.proposalId,
          proposalVersion: ref.version,
          manifestHash: ref.manifestHash,
          actionKey,
        });
        if (!applied.ok) throw new Error(applied.reason);
      }
      await refreshAuthorProfileProposal(project, proposal.proposalId);
    } catch (reason) {
      const text = reason instanceof Error ? reason.message : String(reason);
      setError(text);
      useToastStore
        .getState()
        .showToast(t('agent.authorProfile.applyFailed', { reason: text }), 'error');
      await refreshAuthorProfileProposal(project, proposal.proposalId).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const { icon } = toolPresentation(result.toolName ?? result.toolId ?? '');
  const noteVisible = !outcome || showReviewed;
  return (
    <div className="agent-card agent-diff-card">
      <div className="agent-diff-card-header">
        <CardFluentIcon name={icon} />
        <span className="agent-diff-card-name">{t('agent.authorProfile.cardTitle')}</span>
        {outcome === 'applied' && (
          <span className="agent-diff-card-status">
            <FluentIcon name="check" width={12} height={12} /> {t('agent.applied')}
          </span>
        )}
        {outcome === 'rejected' && (
          <span className="agent-diff-card-status">
            <FluentIcon name="close" width={12} height={12} /> {t('agent.discarded')}
          </span>
        )}
      </div>
      {outcome && (
        <button
          type="button"
          className="agent-diff-btn"
          aria-expanded={showReviewed}
          aria-controls={noteVisible ? noteId : undefined}
          onClick={() => setShowReviewed((shown) => !shown)}
        >
          {t(
            showReviewed ? 'agent.authorProfile.hideReviewed' : 'agent.authorProfile.showReviewed',
          )}
        </button>
      )}
      <CollapseMotion visible={noteVisible}>
        <div id={noteId} className="agent-collapse-host">
          <div className="agent-author-profile-note-block">
            <span className="agent-author-profile-note-label">
              {t('agent.authorProfile.noteLabel')}
            </span>
            <p className="agent-author-profile-note">
              {exact && target?.targetKind === 'author-profile-note' ? target.note : meta.note}
            </p>
            <p className="agent-diff-card-body">{t('agent.authorProfile.appendCurrent')}</p>
          </div>
        </div>
      </CollapseMotion>
      {!outcome && (
        <div className="agent-diff-card-actions">
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="agent-diff-btn agent-diff-btn-accept"
            disabled={!canAct || agentLoading || busy}
            onClick={() => void act('approved')}
          >
            {t('agent.accept')}
          </Button>
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="agent-diff-btn agent-diff-btn-reject"
            disabled={!canAct || busy}
            onClick={() => void act('rejected')}
          >
            {t('agent.reject')}
          </Button>
        </div>
      )}
      {!ref && <div className="agent-diff-card-body">{t('agent.authorProfile.unsupported')}</div>}
      {proposalId && !view && !error && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-diff-card-body"
          role="status"
        >
          {t('agent.authorProfile.loading')}
        </InlineNotice>
      )}
      {(error || stale || waiting || conflict || (view && !exact)) && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-diff-card-body"
          role="status"
        >
          {t('agent.authorProfile.needsAttention', {
            reason:
              error ||
              stale ||
              (waiting
                ? 'shared-effect-unresolved'
                : conflict
                  ? 'effect-conflict'
                  : 'exact-publication-unavailable'),
          })}
        </InlineNotice>
      )}
      {error && proposalId && project && (
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="agent-diff-btn"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void refreshAuthorProfileProposal(project, proposalId)
              .then(
                () => setError(undefined),
                (reason: unknown) =>
                  setError(reason instanceof Error ? reason.message : String(reason)),
              )
              .finally(() => setBusy(false));
          }}
        >
          {t('agent.authorProfile.retry')}
        </Button>
      )}
      {result.output && <div className="agent-diff-card-body">{result.output}</div>}
    </div>
  );
}
