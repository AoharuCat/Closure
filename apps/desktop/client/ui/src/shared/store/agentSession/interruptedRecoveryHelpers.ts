import type { InterruptedWorkItem, RecoverInterruptedWorkResult } from '../../api/agent';
import { translate } from '../../i18n/useI18n';
import { sameProjectPath } from '../projectRunBusy';
import { useToastStore } from '../toastStore';
import type { AgentSessionCoordinator } from './types';

export const isChainItemKind = (kind?: string) => kind === 'chapter-chain' || kind === 'chapter_chain';
export const isDiscussionModeRevokedErr = (err?: string) =>
  Boolean(err && /authority-revoked:discussion-mode/i.test(err));
export const isAuthorityRevokedErr = (err?: string) =>
  Boolean(
    err && /authority-revoked:|workbench-legacy-resume-execution-authority-required/i.test(err),
  );

export async function handleDiscussionBlockedChainsFallback(args: {
  coord: AgentSessionCoordinator;
  epoch: number;
  projectPath: string;
  projectKey: string;
  locale: string;
  currentProjectItems: InterruptedWorkItem[];
  failedList: NonNullable<RecoverInterruptedWorkResult['failed']>;
  discussionBlockedChains: NonNullable<RecoverInterruptedWorkResult['failed']>;
  nonExecutionBlockedChains: NonNullable<RecoverInterruptedWorkResult['failed']>;
}): Promise<void> {
  const {
    coord,
    epoch,
    projectPath,
    projectKey,
    locale,
    currentProjectItems,
    failedList,
    discussionBlockedChains,
    nonExecutionBlockedChains,
  } = args;
  const { get, set } = coord;

  const fallbackCandidate = discussionBlockedChains
    .map((failedEntry) => ({
      failedEntry,
      item: currentProjectItems.find((it) => it.id === failedEntry.id),
    }))
    .find((entry) => Boolean(entry.item?.sessionId));

  let fallbackDispatched = false;
  if (fallbackCandidate?.item?.sessionId) {
    const targetSid = fallbackCandidate.item.sessionId;
    if (get().agentSessionId !== targetSid) await get().switchAgentSession(targetSid);
    if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
    const latest = get();
    const canFallbackToChat =
      !latest.activeSessionRunning &&
      !latest.sessionSwitching &&
      !latest.agentViewReadonly &&
      latest.agentSessionId === targetSid &&
      sameProjectPath(latest.currentProject?.path, projectPath);
    if (canFallbackToChat) {
      const chainRun = latest.chainRunBySession?.[targetSid];
      const completedStepCount =
        chainRun?.completedNodeCount ?? chainRun?.completedNodes?.length ?? 0;
      const continuePrompt =
        completedStepCount > 0
          ? translate(locale, 'agent.chainCard.continueFromStep', { step: completedStepCount + 1 })
          : translate(locale, 'agent.chainCard.continueChapter');
      fallbackDispatched = await get().sendAgentMessage(continuePrompt);
      if (fallbackDispatched && coord.isCurrentProjectScope(epoch, projectPath)) {
        const remainingOtherFailed = failedList.length - 1;
        set((s) => ({
          interruptedWorkItems: s.interruptedWorkItems.filter(
            (it) =>
              !(
                Boolean(it?.projectPath) &&
                sameProjectPath(it.projectPath, projectPath) &&
                it.id === fallbackCandidate.item!.id
              ),
          ),
          interruptedRecoveryError:
            nonExecutionBlockedChains.length > 0
              ? translate(locale, 'agent.interruptedBanner.executionAuthorityRequiredHint')
              : remainingOtherFailed > 0
                ? translate(locale, 'agent.interruptedBanner.partialFailed', {
                    count: remainingOtherFailed,
                  })
                : null,
        }));
      }
    }
  }
  if (!fallbackDispatched && coord.isCurrentProjectScope(epoch, projectPath)) {
    const hint = translate(locale, 'agent.interruptedBanner.discussionModeHint');
    set((s) => {
      const nextByProject = { ...s.interruptedBannerDismissedByProject };
      delete nextByProject[projectKey];
      return {
        interruptedBannerDismissedByProject: nextByProject,
        interruptedBannerDismissed: false,
        interruptedRecoveryError: hint,
      };
    });
    useToastStore.getState().showToast(hint, 'warning', 6000);
  }
}
