import './agent-chain-review.css';
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import type { AgentMessage } from '../../shared/store/agentSlice';
import { AgentMessageItem } from './AgentMessageItem';
import { ChildExecutionGroup } from './ChildExecutionGroup';
import { Collapsible } from '../../shared/components/Collapsible';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { isViewingWritingRunForSession, openWritingRunView } from '../writing/writingRunNavigation';
import { groupChildTags } from './messageGrouping';
import { batchProgressFrom, latestBatchMeta } from './batchMeta';
// F4（fluent2 §5）：Material 字形 → Fluent SVG 的域内翻译层（图标单源）。
import { AgentFluentIcon } from './fluentAgentIcons';

type Props = {
  batchId: string;
  messages: AgentMessage[];
  /** The group contains the stream's last message (tail-reveal gating). */
  isLastOverall: boolean;
  agentLoading: boolean;
  /** dogfood R2 #9：全流已落地 toolCallId 集（AgentMessages 单源计算传入）——调用徽标去重。 */
  resolvedToolCallIds?: ReadonlySet<string>;
};

/**
 * Story 3.5 Step 8 (design §5.2): consecutive same-batchId progress messages,
 * collapsed by default (kills the batch fire-hose). Header = mechanical
 * progress row (n/N scenes · current scene id · gear badge) derived from the
 * most recent batch tool-result metadata in the group — no metadata → degrade
 * to a message count (no invented N). Body nests the existing render paths
 * (AgentMessageItem / ChildExecutionGroup) — nothing is re-implemented.
 *
 * Folded state lives in panelsSlice (`agentBatchExpanded`, project-scoped,
 * cleared by registerProjectReset) — the grouping itself stays pure derived
 * state over the message stream (no new store source of truth).
 */
export function BatchGroupBody({
  messages,
  isLastOverall,
  resolvedToolCallIds,
  onInspectChild,
}: {
  messages: AgentMessage[];
  isLastOverall: boolean;
  resolvedToolCallIds?: ReadonlySet<string>;
  onInspectChild?: (childSessionId: string) => void;
}) {
  const inner = useMemo(() => groupChildTags(messages), [messages]);
  const tail = messages[messages.length - 1];
  return (
    <>
      {inner.map((group, gi) =>
        group.type === 'single' ? (
          <AgentMessageItem
            key={group.message.id}
            message={group.message}
            isLatest={isLastOverall && group.message === tail}
            resolvedToolCallIds={resolvedToolCallIds}
          />
        ) : (
          <ChildExecutionGroup
            key={`child-${gi}-${group.source}-${group.role}`}
            source={group.source}
            role={group.role}
            depth={group.depth}
            messages={group.messages}
            resolvedToolCallIds={resolvedToolCallIds}
            isLatestGroup={isLastOverall && group.messages[group.messages.length - 1] === tail}
            onInspectChild={onInspectChild}
          />
        ),
      )}
    </>
  );
}

export function BatchGroup({
  batchId,
  messages,
  isLastOverall,
  agentLoading,
  resolvedToolCallIds,
}: Props) {
  const {
    resolvedLocale,
    expanded,
    setAgentBatchExpanded,
    targetChainSessionId,
    targetChainNonTerminal,
    viewingTargetRun,
  } = useAppStore(
    useShallow((s) => {
      const projectPath = s.currentProject?.path;
      const anchorSid = projectPath
        ? s.chainRunAnchorByProject?.[normalizeProjectPathForCompare(projectPath)]
        : undefined;
      const activeSid = s.agentSessionId ?? undefined;
      const chainRuns = s.chainRunBySession ?? {};
      const activeRun = activeSid ? chainRuns[activeSid] : undefined;
      const anchorRun = anchorSid ? chainRuns[anchorSid] : undefined;
      const nonTerminal = (r: { status?: string } | undefined) =>
        r?.status === 'running' || r?.status === 'paused' || r?.status === 'interrupted';
      const resolvedSid = nonTerminal(activeRun)
        ? activeSid
        : nonTerminal(anchorRun)
          ? anchorSid
          : activeRun
            ? activeSid
            : anchorRun
              ? anchorSid
              : undefined;
      const resolvedRun = resolvedSid ? chainRuns[resolvedSid] : undefined;
      return {
        resolvedLocale: s.resolvedLocale,
        expanded: s.agentBatchExpanded[batchId] ?? false,
        setAgentBatchExpanded: s.setAgentBatchExpanded,
        targetChainSessionId: resolvedSid ?? null,
        targetChainNonTerminal: nonTerminal(resolvedRun),
        viewingTargetRun: isViewingWritingRunForSession(s, resolvedSid),
      };
    }),
  );
  const { t } = useI18n(resolvedLocale);

  const inner = useMemo(() => groupChildTags(messages), [messages]);
  const hasWriteChapterCall = useMemo(
    () =>
      messages.some(
        (m) =>
          m.toolCalls?.some((tc) => tc.name === 'write_chapter') ||
          m.toolResults?.some((tr) => (tr.toolName ?? tr.toolId) === 'write_chapter'),
      ),
    [messages],
  );
  const progress = useMemo(() => {
    const meta = latestBatchMeta(messages);
    return meta ? batchProgressFrom(meta) : null;
  }, [messages]);

  const tail = messages[messages.length - 1];

  // Consultation visibility (AC1): the leader stops mid-batch by ending its
  // turn with a question (turn break). That stop message is the group's tail —
  // when the leader is NOT streaming, reveal it below the collapsed group so
  // the author can actually read and answer it. While streaming the progress
  // row alone is shown (that's the anti-fire-hose point). When expanded the
  // tail already renders inside the body — no duplicate.
  const revealTail = !expanded && isLastOverall && !agentLoading && tail !== undefined;

  return (
    <>
      <Collapsible
        open={expanded}
        onToggle={(next) => setAgentBatchExpanded(batchId, next)}
        className="agent-batch-group"
        headerClassName="agent-batch-group-header"
        headerRowClassName="agent-batch-group-header-row"
        bodyClassName="agent-batch-group-body"
        chevron="end"
        chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
        chevronClassName="agent-batch-group-chevron"
        headerExtra={
          targetChainSessionId &&
          !viewingTargetRun &&
          isLastOverall &&
          (targetChainNonTerminal || hasWriteChapterCall) ? (
            <Button
              appearance="subtle"
              size="small"
              className="agent-batch-group-open-run-btn"
              data-testid="batch-group-open-run-btn"
              icon={<FluentIcon name="openInNew" width={12} height={12} />}
              title={t('writing.run.openRunViewTooltip')}
              onClick={() => openWritingRunView(targetChainSessionId)}
            >
              {t('writing.run.openRunView')}
            </Button>
          ) : undefined
        }
        header={
          <>
            <StatusIndicator
              status={isLastOverall && agentLoading ? 'running' : 'success'}
              static
              className="agent-trace-status"
            />
            <AgentFluentIcon name="stacks" className="agent-batch-group-icon" />
            <span className="agent-batch-group-title">{t('agent.batchGroupTitle')}</span>
            {progress ? (
              <>
                <span className="agent-batch-group-progress">
                  {t('agent.batchProgressScenes', { done: progress.done, total: progress.total })}
                </span>
                {progress.currentSceneId !== undefined && (
                  <span className="agent-batch-group-scene" title={progress.currentSceneId}>
                    {t('agent.batchCurrentScene', { scene: progress.currentSceneId })}
                  </span>
                )}
              </>
            ) : (
              <span className="agent-batch-group-progress">
                {t('agent.batchMessagesCount', { count: messages.length })}
              </span>
            )}
            <span className="agent-batch-group-count">{messages.length}</span>
          </>
        }
      >
        {inner.map((group, gi) =>
          group.type === 'single' ? (
            <AgentMessageItem
              key={group.message.id}
              message={group.message}
              isLatest={isLastOverall && group.message === tail}
              resolvedToolCallIds={resolvedToolCallIds}
            />
          ) : (
            <ChildExecutionGroup
              key={`child-${gi}-${group.source}-${group.role}`}
              source={group.source}
              role={group.role}
              depth={group.depth}
              messages={group.messages}
              resolvedToolCallIds={resolvedToolCallIds}
              isLatestGroup={isLastOverall && group.messages[group.messages.length - 1] === tail}
            />
          ),
        )}
      </Collapsible>
      {revealTail && tail && (
        <AgentMessageItem message={tail} isLatest resolvedToolCallIds={resolvedToolCallIds} />
      )}
    </>
  );
}
