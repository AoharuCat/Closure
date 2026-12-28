import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { BrowserSessionView } from '@closure/shared-contracts/contracts/browser-research';
import { FluentIcon } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { ShinyText } from '../../shared/components/react-bits/ShinyText';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useI18n } from '../../shared/i18n/useI18n';
import type { AgentMessage } from '../../shared/store/agentSlice';
import { parseChildTag, type ChildGroupModel, type TurnStep } from './messageGrouping';
import { ManuscriptOriginContext, ReasoningFold } from './AgentMessageItem';
import { AgentToolCardBody, hasAgentToolCardDetail } from './AgentToolCard';
import { ChildExecutionGroup } from './ChildExecutionGroup';
import { isCouncilMemberRole, mergeCouncilChildGroups } from './councilGroupMerge';
import { BatchGroup } from './BatchGroup';
import { BatchReportCard } from './BatchReportCard';
import { DispatchDraftCard, dispatchDraftBadgeKey } from './DispatchDraftCard';
import { InlineCardOwnerBoard, extractCardBoardView } from './InlineCardOwnerBoard';
import { ReviewFindingsCard, extractReaderAuditFindings } from './ReviewFindingsCard';
import { SafeDeleteProposalCard, extractSafeDeleteProposal } from './SafeDeleteProposalCard';
import { ChapterManuscriptLink } from './ChapterManuscriptLink';
import {
  isToolErrorOutput,
  roleLabel,
  stripToolOutputHarnessShell,
  toolLabel,
  toolSummary,
} from './toolMeta';
import { useAgyBridgeLaneActive } from './useAgyBridgeLane';
import { subscribeBrowserResearchUpdates } from './browserResearchClient';
import { extractMultimodalToolEvidence, multimodalToolHeaderMeta } from './multimodalEvidence';
import { extractMultimodalAuxTool, summarizeMultimodalAuxTool } from './MultimodalAuxToolView';
import {
  deriveToolNarrativePresentation,
  ToolResultStatusBadges,
} from './toolNarrativePresentation';

/** 工作台 v2 过程调用行：状态点 + 动词 + 对象 + 行尾时长/状态，默认收起，最多显示 5 行。 */
export type TraceStatus = 'done' | 'running' | 'warning' | 'error';

export type TraceStep = {
  key: string;
  status: TraceStatus;
  verb?: ReactNode;
  object?: ReactNode;
  end?: ReactNode;
  /** 行尾常驻动作（在展开按钮之外，例如「打开章节」「查看子代理记录」）。 */
  action?: ReactNode;
  /** 展开后的详情；缺省 = 该行不可展开。 */
  detail?: () => ReactNode;
  /** 自带完整头部/折叠语义的步骤（ReasoningFold、ChildExecutionGroup、BatchGroup、交付物卡等）。 */
  custom?: () => ReactNode;
  /** 附加在 .agent-trace-step 上的类名（如 .agent-tool-card）。 */
  itemClassName?: string;
  /** 附加在 .agent-trace-row 上的类名（如 .agent-tool-card-header）。 */
  rowClassName?: string;
  /** 附加在 .agent-trace-panel 上的类名（如 .agent-tool-card-body）。 */
  panelClassName?: string;
  /** 受控展开（例如批量组的展开态由 store 持有，项目重置时一并清除）。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 非受控初始展开态（例如受控浏览器 waiting_user 需作者处理时默认展开）。 */
  defaultOpen?: boolean;
  /** 步骤需作者即时介入（例如 waiting_user 接管窗口），触发外层 TurnTrace 默认展开并在摘要头提示。 */
  needsUserAction?: boolean;
  /** 行被截断时的完整文字提示。 */
  title?: string;
  /** 独立展示的单步（如 ask_author 作者选择结果），不包外层「思考与执行 · 1 步」折叠头。 */
  standalone?: boolean;
};

function TraceRow({ step }: { step: TraceStep }) {
  const [localOpen, setLocalOpen] = useState(() => Boolean(step.defaultOpen));
  const panelId = useId();
  const prevDefaultOpenRef = useRef(Boolean(step.defaultOpen));
  useEffect(() => {
    const nextDefault = Boolean(step.defaultOpen);
    if (!prevDefaultOpenRef.current && nextDefault && step.open === undefined) {
      setLocalOpen(true);
    }
    prevDefaultOpenRef.current = nextDefault;
  }, [step.defaultOpen, step.open]);
  const open = step.open ?? localOpen;
  const expandable = step.detail !== undefined;
  const toggle = () => {
    const next = !open;
    if (step.open === undefined) setLocalOpen(next);
    step.onOpenChange?.(next);
  };
  if (step.custom) {
    return (
      <div
        className={`agent-trace-step agent-trace-step--${step.status}${step.itemClassName ? ` ${step.itemClassName}` : ''}`}
        role="listitem"
      >
        {step.custom()}
      </div>
    );
  }
  const indicatorStatus = step.status === 'done' ? 'success' : step.status;
  const content = (
    <>
      <StatusIndicator
        status={indicatorStatus}
        static={step.status === 'running'}
        className="agent-trace-status"
      />
      <span className="agent-trace-verb">{step.verb}</span>
      {step.object ? <span className="agent-trace-object">{step.object}</span> : null}
      {expandable ? <FluentIcon name="chevronRight" className="agent-trace-chevron" /> : null}
      {step.end ? <span className="agent-trace-end">{step.end}</span> : null}
    </>
  );
  return (
    <div
      className={`agent-trace-step agent-trace-step--${step.status}${open && expandable ? ' is-open' : ''}${step.itemClassName ? ` ${step.itemClassName}` : ''}`}
      role="listitem"
    >
      <div
        className={`agent-trace-row${step.rowClassName ? ` ${step.rowClassName}` : ''}`}
        onClick={
          expandable
            ? (e) => {
                if (
                  (e.target as HTMLElement | null)?.closest(
                    '.agent-trace-toggle, .agent-trace-action',
                  )
                )
                  return;
                toggle();
              }
            : undefined
        }
        onKeyDown={
          expandable
            ? (e) => {
                if (
                  (e.target as HTMLElement | null)?.closest(
                    '.agent-trace-toggle, .agent-trace-action',
                  )
                )
                  return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggle();
                }
              }
            : undefined
        }
      >
        {expandable ? (
          <button
            type="button"
            className="agent-trace-toggle"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            onClick={toggle}
            title={step.title}
          >
            {content}
          </button>
        ) : (
          <div className="agent-trace-toggle agent-trace-toggle--static" title={step.title}>
            {content}
          </div>
        )}
        {step.action ? <span className="agent-trace-action">{step.action}</span> : null}
      </div>
      {expandable ? (
        <SpringCollapse open={open} id={panelId} className="agent-collapse-host">
          <div
            className={`agent-trace-panel${step.panelClassName ? ` ${step.panelClassName}` : ''}`}
          >
            {step.detail!()}
          </div>
        </SpringCollapse>
      ) : null}
    </div>
  );
}

export function TurnTrace({
  steps,
  className,
  turnActive,
  activePhaseLabel,
  streamTailActive = false,
}: {
  steps: TraceStep[];
  className?: string;
  /** 唯一活跃轮状态（isLastTurn && sessionActive && !blockHasStreamingProse）。 */
  turnActive?: boolean;
  /** 当前活跃子阶段短文案（拼入折叠头，替代旧 .agent-tool-phase-hint 与重复「进行中」胶囊）。 */
  activePhaseLabel?: string;
  /** @deprecated 兼容既有测试入参，等价 turnActive。 */
  streamTailActive?: boolean;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const hasWaitingUser = steps.some((s) => !s.standalone && s.needsUserAction === true);
  const [traceOpen, setTraceOpen] = useState(() => hasWaitingUser);
  const listId = useId();
  const prevWaitingRef = useRef(hasWaitingUser);
  useEffect(() => {
    if (!prevWaitingRef.current && hasWaitingUser) {
      setTraceOpen(true);
    }
    prevWaitingRef.current = hasWaitingUser;
  }, [hasWaitingUser]);
  if (steps.length === 0) return null;

  const regularSteps = steps.filter((s) => !s.standalone);
  const standaloneSteps = steps.filter((s) => s.standalone);

  if (regularSteps.length === 0) {
    const allStalled = standaloneSteps.every((s) => s.itemClassName === 'agent-stream-stalled');
    const standaloneActive = Boolean(turnActive ?? streamTailActive) && !allStalled;
    return (
      <>
        <div className={`agent-trace is-open is-standalone${className ? ` ${className}` : ''}`}>
          <div className="agent-trace-list" role="list">
            {standaloneSteps.map((step) => (
              <TraceRow key={step.key} step={step} />
            ))}
          </div>
        </div>
        {standaloneActive ? (
          <div className="agent-turn-thinking-row closure-agent-thinking">
            <StatusIndicator
              status="running"
              role="status"
              aria-label={t('agent.generating')}
              label={
                <ShinyText
                  text={
                    activePhaseLabel
                      ? `${t('agent.statusThinking')} · ${activePhaseLabel}`
                      : t('agent.statusThinking')
                  }
                />
              }
            />
          </div>
        ) : null}
      </>
    );
  }

  const hasRunningStep = regularSteps.some((s) => s.status === 'running');
  const isRunning = hasRunningStep || Boolean(turnActive ?? streamTailActive);
  const baseLabel = isRunning
    ? t('agent.traceWorking', { count: regularSteps.length })
    : t('agent.traceWorked', { count: regularSteps.length });
  const summaryLabel =
    isRunning && activePhaseLabel ? `${baseLabel} · ${activePhaseLabel}` : baseLabel;

  const listNode = (
    <div className="agent-trace-list" role="list">
      {regularSteps.map((step) => (
        <TraceRow key={step.key} step={step} />
      ))}
    </div>
  );

  return (
    <>
      <div
        className={`agent-trace${traceOpen ? ' is-open' : ''}${isRunning ? ' is-running' : ''}${className ? ` ${className}` : ''}`}
      >
        <button
          type="button"
          className="agent-trace-summary-header"
          aria-expanded={traceOpen}
          aria-controls={listId}
          onClick={() => setTraceOpen((v) => !v)}
        >
          {isRunning ? (
            <StatusIndicator status="running" className="agent-trace-summary-indicator" />
          ) : null}
          <span className="agent-trace-summary-text">
            <ShinyText text={summaryLabel} disabled={!isRunning} />
          </span>
          {hasWaitingUser ? (
            <span
              className="agent-mm-pill agent-mm-pill--warn"
              data-testid="agent-trace-waiting-pill"
            >
              {t('agent.multimodal.sessionState_waiting_user')}
            </span>
          ) : null}
          <FluentIcon name="chevronRight" className="agent-trace-summary-chevron" />
        </button>
        <SpringCollapse open={traceOpen} keepMounted id={listId} className="agent-collapse-host">
          {listNode}
        </SpringCollapse>
      </div>
      {standaloneSteps.length > 0 ? (
        <div className={`agent-trace is-open is-standalone${className ? ` ${className}` : ''}`}>
          <div className="agent-trace-list" role="list">
            {standaloneSteps.map((step) => (
              <TraceRow key={step.key} step={step} />
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}

export type AssistantTurnTraceProps = {
  steps: TurnStep[];
  allMessages: AgentMessage[];
  lastMessage: AgentMessage | undefined;
  agentLoading: boolean;
  resolvedToolCallIds?: ReadonlySet<string>;
  foremostChildGroup?: ChildGroupModel | null;
  onInspectChild?: (childSessionId: string) => void;
  /** 唯一活跃轮状态（isLastTurn && sessionActive && !blockHasStreamingProse）。 */
  turnActive?: boolean;
  /** 当前活跃子阶段短文案（如工具名、子代理名、长工具计数或思考中）。 */
  activePhaseLabel?: string;
  /** @deprecated 兼容既有测试入参。 */
  showStreamTailToolRunActive?: boolean;
};

export function AssistantTurnTrace({
  steps,
  allMessages,
  lastMessage,
  agentLoading,
  resolvedToolCallIds,
  foremostChildGroup,
  onInspectChild,
  turnActive,
  activePhaseLabel,
  showStreamTailToolRunActive = false,
}: AssistantTurnTraceProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const { t } = useI18n(resolvedLocale);
  const originSessionId = useContext(ManuscriptOriginContext);
  const bridgeLaneActive = useAgyBridgeLaneActive();
  const [liveBrowserSessions, setLiveBrowserSessions] = useState<
    Record<string, BrowserSessionView>
  >({});

  useEffect(() => {
    setLiveBrowserSessions({});
  }, [projectPath]);

  useEffect(() => {
    return subscribeBrowserResearchUpdates((detail) => {
      if (!sameProjectPath(detail.projectPath, projectPath)) return;
      setLiveBrowserSessions((prev) => ({
        ...prev,
        [detail.sessionId]: detail.result.session,
      }));
    });
  }, [projectPath]);

  const extractedByStepKey = useMemo(() => {
    const mmMap = new Map<string, ReturnType<typeof extractMultimodalToolEvidence>>();
    const auxMap = new Map<string, ReturnType<typeof extractMultimodalAuxTool>>();
    for (const step of steps) {
      if (step.type === 'tool-result') {
        mmMap.set(step.key, extractMultimodalToolEvidence(step.result));
        auxMap.set(step.key, extractMultimodalAuxTool(step.result));
      }
    }
    return { mmMap, auxMap };
  }, [steps]);

  const traceSteps = useMemo((): TraceStep[] => {
    const latestBrowserBySession = new Map<
      string,
      { state: BrowserSessionView['state']; resultRef: unknown; toolCallId?: string }
    >();
    const scanSources =
      allMessages.length > 0
        ? allMessages.flatMap((m) => m.toolResults ?? [])
        : steps
            .filter(
              (s): s is Extract<TurnStep, { type: 'tool-result' }> => s.type === 'tool-result',
            )
            .map((s) => s.result);
    for (const tr of scanSources) {
      if (isToolErrorOutput(tr.output)) continue;
      const ext = extractMultimodalToolEvidence(tr);
      if (ext.kind !== 'browser') continue;
      if (ext.session?.sessionId) {
        latestBrowserBySession.set(ext.session.sessionId, {
          state: ext.session.state,
          resultRef: tr,
          toolCallId: tr.toolCallId,
        });
      }
      if (ext.sessions) {
        for (const entry of ext.sessions) {
          latestBrowserBySession.set(entry.session.sessionId, {
            state: entry.session.state,
            resultRef: tr,
            toolCallId: tr.toolCallId,
          });
        }
      }
    }

    const effectiveTurnActive = Boolean(turnActive ?? showStreamTailToolRunActive);
    const isInFlightStepActive = agentLoading || effectiveTurnActive;

    const out: TraceStep[] = [];
    for (let si = 0; si < steps.length; si++) {
      const step = steps[si]!;
      if (step.type === 'reasoning') {
        const msg = step.message;
        const isReasoningRunning = isInFlightStepActive && msg.streaming === true;
        out.push({
          key: step.key,
          status: isReasoningRunning ? 'running' : 'done',
          custom: () => (
            <ReasoningFold
              reasoning={msg.reasoning ?? ''}
              streaming={isReasoningRunning}
              defaultOpen={false}
            />
          ),
        });
        continue;
      }
      if (step.type === 'tool-call') {
        const label = toolLabel(step.call.name, t);
        const childTag = parseChildTag(step.message.content ?? '');
        const bridge = bridgeLaneActive && !childTag;
        out.push({
          key: step.key,
          status: isInFlightStepActive ? 'running' : 'done',
          itemClassName: 'agent-tool-call-badge',
          verb: label,
          title: bridge ? `${label} · ${t('agent.bridgeToolBadgeTitle')}` : undefined,
        });
        continue;
      }
      if (step.type === 'tool-calling') {
        const label = toolLabel(step.toolName, t);
        const childTag = parseChildTag(step.message.content ?? '');
        const bridge = bridgeLaneActive && !childTag;
        const callingText = t('agent.toolCalling', { name: label });
        out.push({
          key: step.key,
          status: isInFlightStepActive ? 'running' : 'done',
          itemClassName: 'agent-tool-call-badge agent-tool-call-badge--live',
          verb: callingText,
          title: bridge ? `${callingText} · ${t('agent.bridgeToolBadgeTitle')}` : undefined,
        });
        continue;
      }
      if (step.type === 'stalled') {
        out.push({
          key: step.key,
          status: 'warning',
          standalone: true,
          itemClassName: 'agent-stream-stalled',
          custom: () => (
            <InlineNotice intent="warning" compact className="agent-stream-stalled">
              {t('agent.streamStalled')}
            </InlineNotice>
          ),
        });
        continue;
      }
      if (step.type === 'tool-result') {
        const r = step.result;
        const msg = step.message;
        const isError = isToolErrorOutput(r.output);
        const childTagOnTool = parseChildTag(msg.content ?? '');
        const bridgeOnTool = bridgeLaneActive && !childTagOnTool;
        const mCtx =
          originSessionId && msg.nativeEntryId && r.toolCallId && !childTagOnTool
            ? { sessionId: originSessionId, entryId: msg.nativeEntryId, callId: r.toolCallId }
            : undefined;
        const cardBoard = extractCardBoardView(r);
        if (cardBoard) {
          out.push({
            key: step.key,
            status: isError ? 'error' : 'done',
            standalone: true,
            custom: () => <InlineCardOwnerBoard board={cardBoard} />,
          });
          continue;
        }
        const safeDeleteProposal = extractSafeDeleteProposal(r);
        if (safeDeleteProposal) {
          out.push({
            key: step.key,
            status: isError ? 'error' : 'warning',
            standalone: true,
            custom: () => <SafeDeleteProposalCard proposal={safeDeleteProposal} />,
          });
          continue;
        }
        if (dispatchDraftBadgeKey(r) !== null) {
          out.push({
            key: step.key,
            status: isError ? 'error' : 'done',
            custom: () => <DispatchDraftCard result={r} />,
          });
          continue;
        }
        if ((extractReaderAuditFindings(r.metadata)?.items.length ?? 0) > 0) {
          out.push({
            key: step.key,
            status: isError ? 'error' : 'done',
            custom: () => (
              <ReviewFindingsCard
                result={r}
                messageId={msg.id}
                manuscriptContext={mCtx}
                defaultOpen={false}
              />
            ),
          });
          continue;
        }
        const toolId = r.toolName ?? r.toolId ?? '';
        const mmExtract =
          extractedByStepKey.mmMap.get(step.key) ?? extractMultimodalToolEvidence(r);
        const mmHeader = multimodalToolHeaderMeta(toolId, mmExtract, t);
        const mmAux = extractedByStepKey.auxMap.get(step.key) ?? extractMultimodalAuxTool(r);
        const label = mmHeader?.label ?? toolLabel(toolId, t);
        const summary =
          mmHeader?.summary ?? summarizeMultimodalAuxTool(mmAux, t) ?? toolSummary(r, t);
        let isActiveWaitingUser = false;
        if (!isError && mmExtract.kind === 'browser') {
          if (mmExtract.session?.sessionId) {
            const sid = mmExtract.session.sessionId;
            const latest = latestBrowserBySession.get(sid);
            const isLatestForSession =
              !latest ||
              latest.resultRef === r ||
              (Boolean(r.toolCallId) && latest.toolCallId === r.toolCallId);
            const effectiveState =
              liveBrowserSessions[sid]?.state ?? latest?.state ?? mmExtract.session.state;
            isActiveWaitingUser = isLatestForSession && effectiveState === 'waiting_user';
          } else if (mmExtract.sessions && mmExtract.sessions.length > 0) {
            isActiveWaitingUser = mmExtract.sessions.some((entry) => {
              const sid = entry.session.sessionId;
              const latest = latestBrowserBySession.get(sid);
              const isLatestForSession =
                !latest ||
                latest.resultRef === r ||
                (Boolean(r.toolCallId) && latest.toolCallId === r.toolCallId);
              const effectiveState =
                liveBrowserSessions[sid]?.state ?? latest?.state ?? entry.session.state;
              return isLatestForSession && effectiveState === 'waiting_user';
            });
          }
        }
        const presentation = deriveToolNarrativePresentation(r, {
          isError,
          isWaitingUser: isActiveWaitingUser,
        });
        const { narrativeTone, isMetaRefused, cardToneClass } = presentation;
        const detailResult =
          typeof r.output === 'string'
            ? (() => {
                const cleaned = stripToolOutputHarnessShell(r.output);
                return cleaned !== r.output ? { ...r, output: cleaned } : r;
              })()
            : r;
        const hasDetail = hasAgentToolCardDetail(detailResult);
        out.push({
          key: step.key,
          status: isError
            ? 'error'
            : isActiveWaitingUser || isMetaRefused
              ? 'warning'
              : narrativeTone && narrativeTone !== 'available' && narrativeTone !== 'scope-pending'
                ? 'warning'
                : 'done',
          itemClassName: `agent-card agent-tool-card${cardToneClass}`,
          rowClassName: 'agent-tool-card-header',
          panelClassName: 'agent-tool-card-body',
          defaultOpen: isActiveWaitingUser,
          needsUserAction: isActiveWaitingUser,
          verb: (
            <>
              {childTagOnTool ? (
                <span className="agent-child-badge">
                  {childTagOnTool.source === 'skill'
                    ? t('agent.childSkill')
                    : t('agent.childSubagent')}
                  {' · '}
                  {roleLabel(childTagOnTool.role, (k) => t(k))}
                </span>
              ) : null}
              <span
                className="agent-tool-card-name"
                title={bridgeOnTool ? t('agent.bridgeToolBadgeTitle') : undefined}
              >
                {label}
              </span>
            </>
          ),
          object: summary ? (
            <span className="agent-tool-card-summary" title={summary}>
              {summary}
            </span>
          ) : undefined,
          end: (
            <ToolResultStatusBadges
              presentation={presentation}
              mmExtract={mmExtract}
              mmAux={mmAux}
              isError={isError}
              isWaitingUser={isActiveWaitingUser}
              t={t}
            />
          ),
          action: <ChapterManuscriptLink result={r} context={mCtx} />,
          detail: hasDetail ? () => <AgentToolCardBody result={detailResult} /> : undefined,
          title: (() => {
            const base = summary ? `${label} · ${summary}` : label;
            return bridgeOnTool ? `${base} · ${t('agent.bridgeToolBadgeTitle')}` : base;
          })(),
          standalone: toolId === 'ask_author',
        });
        continue;
      }
      if (step.type === 'children') {
        const merged = mergeCouncilChildGroups(step.groups);
        for (let gi = 0; gi < merged.length; gi++) {
          const g = merged[gi]!;
          const isCouncil = isCouncilMemberRole(g.role);
          const isLive = isInFlightStepActive && g.messages.some((m) => m.streaming === true);
          const stableKey = isCouncil
            ? (g.messages[0]?.childSource?.childSessionId ?? `${gi}-${g.role}`)
            : `${gi}-${g.role}`;
          out.push({
            key: `${step.key}-${g.source}-${stableKey}`,
            status: isLive ? 'running' : 'done',
            standalone: isCouncil,
            custom: () => (
              <ChildExecutionGroup
                source={g.source}
                role={g.role}
                depth={g.depth}
                messages={g.messages}
                resolvedToolCallIds={resolvedToolCallIds}
                isLatestGroup={g.messages[g.messages.length - 1] === lastMessage}
                isForemost={foremostChildGroup === g}
                onInspectChild={onInspectChild}
              />
            ),
          });
        }
        continue;
      }
      if (step.type === 'batch') {
        const g = step.group;
        const isLastOverall = g.messages[g.messages.length - 1] === lastMessage;
        out.push({
          key: step.key,
          status: isLastOverall && isInFlightStepActive ? 'running' : 'done',
          custom: () => (
            <BatchGroup
              batchId={g.batchId}
              messages={g.messages}
              isLastOverall={isLastOverall}
              agentLoading={isInFlightStepActive}
            />
          ),
        });
        continue;
      }
      if (step.type === 'batch-report') {
        out.push({
          key: step.key,
          status: 'done',
          custom: () => <BatchReportCard batchId={step.batchId} messages={allMessages} />,
        });
      }
    }
    return out;
  }, [
    steps,
    extractedByStepKey,
    t,
    bridgeLaneActive,
    originSessionId,
    turnActive,
    showStreamTailToolRunActive,
    resolvedToolCallIds,
    lastMessage,
    foremostChildGroup,
    onInspectChild,
    agentLoading,
    allMessages,
    liveBrowserSessions,
  ]);

  const effectiveTurnActive = Boolean(turnActive ?? showStreamTailToolRunActive);

  return (
    <TurnTrace
      steps={traceSteps}
      turnActive={effectiveTurnActive}
      activePhaseLabel={activePhaseLabel}
    />
  );
}
