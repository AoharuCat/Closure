import './agent-diff.css';
import { useEffect, useId, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  settingMdActionSchema,
  type SettingMdAction,
  type AuthorProposalDetailView,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import {
  nativeSettingCardKey,
  nativeSettingDetailKey,
} from '../../shared/store/settingMdPatchSlice';
import { isProjectRunActive } from '../../shared/store/agentSessionHelpers';
import { useI18n } from '../../shared/i18n/useI18n';
import { useToastStore } from '../../shared/store/toastStore';
import {
  decideAuthorProposal,
  applyAuthorProposal,
} from '../../shared/api/researchAuthorApplication';
import { randomUUID } from '../../shared/util/id';
import { FluentIcon, Button } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { SideBySideDiff } from './SideBySideDiff';
import { toolPresentation, toolLabel } from './toolMeta';
import { CardFluentIcon } from './fluentCardIcons';
import { InlineNotice } from '../../shared/components/feedback';

export interface SettingMdPatchMeta {
  settingId: string;
  actions: SettingMdAction[];
  before: string;
  after: string;
  summary?: string;
  authorProposal?: { proposalId: string; version: number; manifestHash: string };
}
type ToolResultLike = {
  toolCallId?: string;
  toolId?: string;
  toolName?: string;
  output?: string;
  metadata?: unknown;
};

/** Damaged historical envelopes can be displayed, but never acquire native author authority. */
export function extractSettingMdPatch(metadata: unknown): SettingMdPatchMeta | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = metadata as Record<string, unknown>;
  if (
    raw.type !== 'setting_md_patch' ||
    typeof raw.settingId !== 'string' ||
    !raw.settingId ||
    !Array.isArray(raw.actions) ||
    !raw.actions.length ||
    typeof raw.before !== 'string' ||
    typeof raw.after !== 'string'
  )
    return null;
  const actions: SettingMdAction[] = [];
  for (const action of raw.actions) {
    const parsed = settingMdActionSchema.safeParse(action);
    if (!parsed.success) return null;
    actions.push(parsed.data);
  }
  const ref = raw.authorProposal as Record<string, unknown> | undefined;
  const authorProposal =
    ref &&
    typeof ref.proposalId === 'string' &&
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
    settingId: raw.settingId,
    actions,
    before: raw.before,
    after: raw.after,
    ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
    ...(authorProposal ? { authorProposal } : {}),
  };
}

export function settingMdPatchCardKey(result: ToolResultLike, meta: SettingMdPatchMeta): string {
  const projectPath = useAppStore.getState().currentProject?.path;
  if (meta.authorProposal && projectPath)
    return nativeSettingCardKey(
      projectPath,
      meta.authorProposal.proposalId,
      meta.authorProposal.version,
      meta.settingId,
    );
  return `unsupported-setting-md:${result.toolCallId ?? meta.settingId}`;
}
export function isSettingMdPatchResolved(
  result: ToolResultLike,
  resolved: Readonly<Record<string, 'applied' | 'rejected'>> | undefined,
): boolean {
  const meta = extractSettingMdPatch(result.metadata);
  return (
    !meta || !meta.authorProposal || resolved?.[settingMdPatchCardKey(result, meta)] !== undefined
  );
}
export function pendingSettingMdPatchResults(
  messages: Iterable<{ toolResults?: readonly ToolResultLike[] }> | undefined,
  resolved: Readonly<Record<string, 'applied' | 'rejected'>> | undefined,
): ToolResultLike[] {
  return [...(messages ?? [])].flatMap((message) =>
    (message.toolResults ?? []).filter((result) => !isSettingMdPatchResolved(result, resolved)),
  );
}

function exactSettingProposal(
  view: AuthorProposalDetailView | undefined,
  meta: SettingMdPatchMeta,
  projectPath: string | undefined,
) {
  const proposal = view?.versions[0];
  const ref = meta.authorProposal;
  if (
    !view ||
    !proposal ||
    !ref ||
    proposal.proposalId !== ref.proposalId ||
    proposal.version !== ref.version ||
    proposal.manifestHash !== ref.manifestHash ||
    !proposal.sourceRefs.some(
      (source) => source.kind === 'native-tool' && source.projectPath === projectPath,
    )
  )
    return undefined;
  const target = proposal.targets.find(
    (target) => target.targetKind === 'setting-md' && target.targetId === meta.settingId,
  );
  return target?.targetKind === 'setting-md' && target.preview ? { proposal, target } : undefined;
}

export function SettingMdPatchCard({ result }: { result: ToolResultLike }) {
  const meta = extractSettingMdPatch(result.metadata);
  const {
    resolvedLocale,
    agentLoading,
    currentProject,
    resolvedSettingMdPatches,
    nativeSettingMdDetails,
    refreshSettingMdProposal,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      agentLoading: isProjectRunActive(s),
      currentProject: s.currentProject,
      resolvedSettingMdPatches: s.resolvedSettingMdPatches,
      nativeSettingMdDetails: s.nativeSettingMdDetails,
      refreshSettingMdProposal: s.refreshSettingMdProposal,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [showReviewed, setShowReviewed] = useState(false);
  const diffId = useId();
  const projectPath = currentProject?.path;
  const proposalId = meta?.authorProposal?.proposalId;
  useEffect(() => {
    if (!projectPath || !proposalId) return;
    let current = true;
    setError(undefined);
    void refreshSettingMdProposal(projectPath, proposalId).catch((reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      current = false;
    };
  }, [projectPath, proposalId, refreshSettingMdProposal]);
  if (!meta) return null;
  const view =
    projectPath && proposalId
      ? nativeSettingMdDetails[nativeSettingDetailKey(projectPath, proposalId)]
      : undefined;
  const exact = exactSettingProposal(view, meta, projectPath);
  const outcome = resolvedSettingMdPatches[settingMdPatchCardKey(result, meta)];
  const waiting = view?.receipts.some(
    (receipt) => receipt.targetId === meta.settingId && receipt.status === 'reconciliation-waiting',
  );
  const conflict = view?.receipts.find(
    (receipt) => receipt.targetId === meta.settingId && receipt.status === 'rejected-conflict',
  );
  const stale = view?.staleDisclosure.map((finding) => finding.reason).join('; ');
  const applied = view?.receipts.find(
    (receipt) => receipt.targetId === meta.settingId && receipt.status === 'applied',
  );
  const indexPending =
    applied?.outcome?.status === 'applied' &&
    applied.outcome.indexObservation.kind === 'setting-md' &&
    !applied.outcome.indexObservation.indexed;
  const canAccept = exact && !waiting && !conflict && !stale && !error;

  const act = async (decision: 'approved' | 'rejected') => {
    if (!projectPath || !proposalId || busy || !exact) return;
    setBusy(true);
    setError(undefined);
    try {
      const fresh = await refreshSettingMdProposal(projectPath, proposalId);
      const authorized = exactSettingProposal(fresh, meta, projectPath);
      if (!authorized || useAppStore.getState().currentProject?.path !== projectPath)
        throw new Error('native-author-exact-publication-unavailable');
      const approvals = fresh.decisions.filter(
        (item) =>
          item.decision === 'approved' &&
          item.proposalVersion === authorized.proposal.version &&
          item.manifestHash === authorized.proposal.manifestHash &&
          item.selectedTargetIds.includes(meta.settingId),
      );
      if (approvals.length > 1) throw new Error('competing-author-decisions');
      const actionKey =
        decision === 'approved' ? (approvals[0]?.actionKey ?? randomUUID()) : randomUUID();
      const input = {
        projectPath,
        proposalId,
        proposalVersion: authorized.proposal.version,
        actionKey,
      };
      if (decision === 'rejected' || !approvals.length) {
        const receipt = await decideAuthorProposal({
          ...input,
          decision,
          selectedTargetIds: [meta.settingId],
        });
        if (receipt.status !== 'accepted') throw new Error(receipt.reason);
      }
      if (decision === 'approved') {
        const receipt = await applyAuthorProposal(input);
        if (receipt.status !== 'applied')
          throw new Error('reason' in receipt ? receipt.reason : receipt.status);
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      useToastStore
        .getState()
        .showToast(t('agent.settingMd.reapplyFailed', { reason: message }), 'error');
    } finally {
      try {
        await refreshSettingMdProposal(projectPath, proposalId);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
      setBusy(false);
    }
  };
  const toolId = result.toolName ?? result.toolId ?? '';
  const { icon } = toolPresentation(toolId);
  const diffVisible = !outcome || !exact || showReviewed;
  return (
    <div className="agent-card agent-diff-card">
      <div className="agent-diff-card-header">
        <CardFluentIcon name={icon} />
        <span className="agent-diff-card-name">
          {toolLabel(toolId, t)} · {meta.settingId}
        </span>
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
      {outcome && exact && (
        <button
          type="button"
          className="agent-diff-btn"
          aria-expanded={showReviewed}
          aria-controls={diffVisible ? diffId : undefined}
          onClick={() => setShowReviewed((shown) => !shown)}
        >
          {t(showReviewed ? 'agent.settingMd.hideReviewed' : 'agent.settingMd.showReviewed')}
        </button>
      )}
      <CollapseMotion visible={diffVisible}>
        <div id={diffId} className="agent-collapse-host">
          <SideBySideDiff
            oldContent={exact?.target.preview?.before ?? meta.before}
            newContent={exact?.target.preview?.after ?? meta.after}
            readonly
            fileName={`settings/${meta.settingId}.md`}
          />
        </div>
      </CollapseMotion>
      {!outcome && (
        <div className="agent-diff-card-actions">
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="agent-diff-btn agent-diff-btn-accept"
            disabled={!canAccept || agentLoading || busy}
            onClick={() => void act('approved')}
          >
            {t('agent.accept')}
          </Button>
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="agent-diff-btn agent-diff-btn-reject"
            disabled={!exact || waiting || busy}
            onClick={() => void act('rejected')}
          >
            {t('agent.reject')}
          </Button>
        </div>
      )}
      {!meta.authorProposal && (
        <div className="agent-diff-card-body">{t('agent.settingMd.unsupported')}</div>
      )}
      {proposalId && projectPath && error && (
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="agent-diff-btn"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void refreshSettingMdProposal(projectPath, proposalId)
              .then(
                () => setError(undefined),
                (reason: unknown) =>
                  setError(reason instanceof Error ? reason.message : String(reason)),
              )
              .finally(() => setBusy(false));
          }}
        >
          {t('agent.settingMd.retry')}
        </Button>
      )}
      {proposalId && !view && !error && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-diff-card-body"
          role="status"
        >
          {t('agent.settingMd.loading')}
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
          {t('agent.settingMd.needsAttention', {
            reason:
              error ||
              stale ||
              (waiting
                ? 'native-effect-unsettled'
                : conflict?.outcome?.status === 'rejected-conflict'
                  ? conflict.outcome.reason
                  : !exact
                    ? 'native-author-exact-publication-unavailable'
                    : 'native-effect-conflict'),
          })}
        </InlineNotice>
      )}
      {indexPending && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-diff-card-body"
          role="status"
        >
          {t('agent.settingMd.indexPending')}
        </InlineNotice>
      )}
      {result.output && <div className="agent-diff-card-body">{result.output}</div>}
    </div>
  );
}
