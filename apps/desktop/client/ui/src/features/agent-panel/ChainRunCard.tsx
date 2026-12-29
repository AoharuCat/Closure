import './agent-chain-review.css';
import { useId, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Badge, Button, FluentIcon, ProgressBar } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  resolveChainNodeOrder,
  resolveChainPreparingLabelKey,
  resolveObservedChainPostWriteMode,
  type ChainRunState,
} from '../../shared/store/chainStreamBuffer';
import { nodeDisplayName } from '../writing/chainTimelineView';
import { fallbackReasonLabel, modelRouteLabel } from '../../shared/model/modelDisplay';
import { extractChainDraftView } from './chainEnvelope';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { AgentFluentIcon } from './fluentAgentIcons';
import { humanizeChainNodeId } from './interruptedWorkFormat';
import {
  canContinueChainFromCheckpoint,
  isBrokenCurrentCheckpointErrorLine,
  isTerminalUnresumableErrorLine,
} from '../writing/chainOutcomeProjection';
import {
  BrokenCheckpointResetAction,
  getTimelineCheckpointErrorFlags,
} from './BrokenCheckpointResetAction';
import { resolveChainTerminalNode } from './chainRunTerminalNode';

// ─────────────────────────────────────────────────────────────────────────────
// dogfood T1 Stage 6（design §4 / §7.5，r1）：写章链运行卡。
//
// AgentMessages 尾部统一挂载（leader write_chapter / dogfood 链 IPC 两入口的事件都在
// parentSessionId 会话下广播——卡片对当前视图会话挂载即两入口统一，r1 备选「tool 消息内
// 嵌卡」因 dogfood 路径无 tool 消息不取）。数据源 chainRunBySession[currentSessionId]
//（chainStreamBuffer 维护）：
// - 头部：节点步进条（实心 success / 当前 accent 呼吸 / 未来 outline-variant 空心三态点；
//   chain-node-done 驱动推进）。
// - 正文：draft-writer 阶段二流式正文（store 每 250/500ms flush 一次 streamText——本组件按
//   flush 节流渲染 marked+DOMPurify，复用 leader 流式 MD 双轨的产物形态 + caret）；JSON
//   节点期间显示当前节点名 + 三点 loading（不流裸 JSON，r1 甄别）。
// - paused：降级为仅步进条（checkpoint pause 让位 ChapterReviewPanel，design §7.5「不叠加
//   两卡」）；aborted / error：warning「已中断」/ error「失败」标 + 已累积文本保留 + 重试钮
//   （mirror S4 重试钮样式——重发末条 user 消息）。
// ─────────────────────────────────────────────────────────────────────────────

type Props = {
  run: ChainRunState;
  sessionId?: string;
  onRetry?: () => void;
  /**
   * dogfood T1 CR-T1-048（decision 2A）：paused 态的 resume 入口——dogfood 链车道 pause 无
   * ChapterReviewPanel 承载（stub 会话无 chapter_review 事件面），链卡是唯一可见面。leader
   * 路径 pausedReview 在时 caller 不传（面板承载三动作，design §7.5「不叠加」）。
   */
  onResume?: () => void;
  onContinueFromCheckpoint?: () => void;
  onAbortChain?: () => void;
};

function renderMarkdown(content: string): string {
  // Sanitize（mirror AgentMessageItem.renderMarkdown——链正文是模型原始输出，renderer 持 IPC 面）。
  const html = marked.parse(content, { async: false }) as string;
  return DOMPurify.sanitize(html);
}

export function ChainRunCard({
  run,
  sessionId,
  onRetry,
  onResume,
  onContinueFromCheckpoint,
  onAbortChain,
}: Props) {
  const {
    resolvedLocale,
    modelConfigForCard,
    activeSessionId,
    timelineTerminalUnresumable,
    timelineBrokenCheckpoint,
  } = useAppStore(
    useShallow((s) => {
      const targetSid = sessionId ?? s.agentSessionId ?? run.sessionId ?? undefined;
      const flags = getTimelineCheckpointErrorFlags(
        targetSid ? s.chainTimelineBySession?.[targetSid] : undefined,
      );
      return {
        resolvedLocale: s.resolvedLocale,
        modelConfigForCard: s.modelConfig as
          | import('@closure/shared-contracts').ModelConfig
          | undefined,
        activeSessionId: s.agentSessionId ?? undefined,
        timelineTerminalUnresumable: flags.terminalUnresumable,
        timelineBrokenCheckpoint: flags.brokenCheckpoint,
      };
    }),
  );
  const { reviewContinue, reviewAbort, resumeBusy, resumeError } = useChapterReviewStore(
    useShallow((s) => {
      const targetSid = sessionId ?? activeSessionId ?? run.sessionId ?? undefined;
      return {
        reviewContinue: s.reviewContinue,
        reviewAbort: s.reviewAbort,
        resumeBusy: Boolean(targetSid && s.reviewResumingBySession?.[targetSid]),
        resumeError: targetSid ? s.reviewResumeErrorBySession?.[targetSid] : undefined,
      };
    }),
  );
  const { t } = useI18n(resolvedLocale);
  const targetSessionId = sessionId ?? activeSessionId ?? run.sessionId;
  const switchReasonLabel = run.modelSwitch ? fallbackReasonLabel(run.modelSwitch.reason, t) : '';

  const [open, setOpen] = useState(false);
  const stepsId = useId();
  const compact = run.status === 'paused';
  const interrupted = run.status === 'aborted' || run.status === 'interrupted';
  const failed = run.status === 'error';
  const completedStepCount = run.completedNodeCount ?? run.completedNodes?.length ?? 0;
  const terminalUnresumable =
    timelineTerminalUnresumable ||
    isTerminalUnresumableErrorLine(run.errorMessage ?? '') ||
    isTerminalUnresumableErrorLine(resumeError?.message ?? '');
  const canResetBrokenCheckpoint =
    timelineBrokenCheckpoint ||
    isBrokenCurrentCheckpointErrorLine(run.errorMessage ?? '') ||
    isBrokenCurrentCheckpointErrorLine(resumeError?.message ?? '');
  const canContinueFromCheckpoint = canContinueChainFromCheckpoint({ run, terminalUnresumable });
  const nextStepIndex = completedStepCount + 1;
  const continueLabel = resumeBusy
    ? t('agent.reviewResuming')
    : completedStepCount > 0
      ? t('agent.chainCard.continueFromStep', { step: nextStepIndex })
      : t('agent.chainCard.continueChapter');

  // 步进条：按观测到的写后模式解析权威节点序（精简链 11 步 / 全量五轴 23 步）；事件里出现但
  // 不在序表中的节点（未来加节点 / 哨兵除外）追加在尾部防丢步。兼容持久化快照缺省
  // currentNodeId / errorNodeId（undefined）与 failedNodeId。
  const completedNodesList = run.completedNodes ?? [];
  const effectiveCurrentNodeId = run.currentNodeId ?? null;
  const effectiveErrorNodeId = run.errorNodeId ?? run.failedNodeId ?? null;
  const baseNodeOrder = useMemo(
    () =>
      resolveChainNodeOrder(
        [...completedNodesList, effectiveCurrentNodeId, effectiveErrorNodeId, run.streamNodeId],
        run.totalNodeCount,
      ),
    [
      completedNodesList,
      effectiveCurrentNodeId,
      effectiveErrorNodeId,
      run.streamNodeId,
      run.totalNodeCount,
    ],
  );
  const orderedNodes = useMemo(() => {
    const known = new Set(baseNodeOrder);
    const extra = Array.from(
      new Set(
        [...completedNodesList, effectiveCurrentNodeId, effectiveErrorNodeId].filter(
          (id): id is string => typeof id === 'string' && id.length > 0 && !known.has(id),
        ),
      ),
    );
    return [...baseNodeOrder, ...extra];
  }, [baseNodeOrder, completedNodesList, effectiveCurrentNodeId, effectiveErrorNodeId]);
  const syncMode = useMemo(
    () =>
      resolveObservedChainPostWriteMode(
        [...completedNodesList, effectiveCurrentNodeId, effectiveErrorNodeId, run.streamNodeId],
        run.totalNodeCount,
      ),
    [
      completedNodesList,
      effectiveCurrentNodeId,
      effectiveErrorNodeId,
      run.streamNodeId,
      run.totalNodeCount,
    ],
  );

  const doneCount = Math.max(completedNodesList.length, completedStepCount);
  const totalCount = Math.max(orderedNodes.length, run.totalNodeCount ?? 0);
  const progressRatio = totalCount > 0 ? Math.min(1, doneCount / totalCount) : 0;

  // 正文 MD 快照：store flush 即节流（250/500ms），此处只按 flush 节奏解析（mirror
  // AgentMessageItem streaming 轨——本组件无 typewriter，直出终态与流式同路径零跳变）。
  // dogfood T1 CR-T1-047：streamText 是**原始累积**（含 JSON 信封/转义/尾部标记）——先经
  // extractChainDraftView 解出 text 值（锚点前与 text 闭合后的 wordCount/<DRAFT_READY>
  // 一概不渲；转义流前 unescape；非信封形态 fallback 原样）再渲染；持久化快照兼容 draftText。
  const rawChainDraft = run.streamText || run.draftText || '';
  const draftText = useMemo(
    () => (rawChainDraft ? extractChainDraftView(rawChainDraft).text : ''),
    [rawChainDraft],
  );
  const bodyHtml = useMemo(() => (draftText ? renderMarkdown(draftText) : null), [draftText]);

  const currentLabel = effectiveCurrentNodeId ? nodeDisplayName(effectiveCurrentNodeId, t) : null;
  const streamLabel = run.streamNodeId ? nodeDisplayName(run.streamNodeId, t) : null;

  // 中断/失败归因优先取真实报错/在流未完成节点；规划审核刚完成即中断时锚定 brief-reviewer-node，
  // 且顺延待跑节点时跳过从未进入的条件分支（revision-optimizer-node / revision-guard-agent）。
  const terminalNode = useMemo(
    () =>
      resolveChainTerminalNode({
        orderedNodes,
        completedNodes: completedNodesList,
        currentNodeId: effectiveCurrentNodeId,
        errorNodeId: effectiveErrorNodeId,
        streamNodeId: run.streamNodeId ?? null,
        terminal: interrupted || failed,
      }),
    [
      completedNodesList,
      effectiveCurrentNodeId,
      effectiveErrorNodeId,
      failed,
      interrupted,
      orderedNodes,
      run.streamNodeId,
    ],
  );
  const terminalLabel = terminalNode ? nodeDisplayName(terminalNode, t) : null;
  const summaryNodeLabel = interrupted || failed ? (terminalLabel ?? currentLabel) : currentLabel;
  // 占位符文案按 run.status 分流（loading 三点 :151 已分 status，文案漏了同款门——中断/失败
  // 态显「正在进行：{node}」与头部「已中断/失败」tag 同卡矛盾）。paused 不渲染正文区（compact
  // 现状）、completed 不渲染卡（挂载门现状），均不进此分流。
  const preparingText = t(resolveChainPreparingLabelKey(run.preparingLabel));
  const placeholderText = interrupted
    ? terminalLabel
      ? t('agent.chainInterruptedAt', { node: terminalLabel })
      : t('agent.chainInterruptedNoNode')
    : failed
      ? terminalLabel
        ? t('agent.chainFailedAt', { node: terminalLabel })
        : t('agent.chainFailedNoNode')
      : currentLabel
        ? t('agent.chainWorking', { node: currentLabel })
        : preparingText;

  return (
    <div
      className={[
        'chain-run-card',
        open ? 'is-open' : '',
        compact ? 'chain-run-card--compact' : '',
        interrupted ? 'chain-run-card--interrupted' : '',
        failed ? 'chain-run-card--failed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-status={run.status}
    >
      <div className="chain-run-card-header">
        <button
          type="button"
          className="chain-run-card-toggle"
          aria-expanded={open}
          aria-controls={stepsId}
          onClick={() => setOpen((v) => !v)}
        >
          <FluentIcon name="chevronRight" className="chain-run-card-chevron" />
          <AgentFluentIcon name="account_tree" className="chain-run-card-icon" />
          <span className="chain-run-card-title">{t('agent.chainRunTitle')}</span>
          {syncMode !== null && (
            <Badge
              appearance="tint"
              color={syncMode === 'compact' ? 'informative' : 'brand'}
              size="small"
              shape="rounded"
              className="chain-run-card-mode-badge"
              data-chain-sync-mode={syncMode}
            >
              {t(
                syncMode === 'compact' ? 'writing.run.syncModeCompact' : 'writing.run.syncModeFull',
              )}
            </Badge>
          )}
          <span className="chain-run-card-summary">
            {summaryNodeLabel
              ? `${summaryNodeLabel} · `
              : run.status === 'running' && run.preparingLabel
                ? `${preparingText} · `
                : ''}
            {doneCount}/{totalCount}
          </span>
          {interrupted && (
            <span className="chain-run-card-tag chain-run-card-tag--warning">
              {t('agent.chainInterrupted')}
            </span>
          )}
          {failed && (
            <span className="chain-run-card-tag chain-run-card-tag--error">
              {t('agent.chainFailed')}
            </span>
          )}
          {run.status === 'running' && (
            <StatusIndicator
              status="running"
              className="chain-run-card-running"
              aria-label={t('agent.generating')}
            />
          )}
        </button>
        {run.status === 'running' && (
          <ProgressBar
            className="chain-run-card-progress"
            thickness="medium"
            value={progressRatio}
            max={1}
          />
        )}
      </div>
      <SpringCollapse open={open} keepMounted id={stepsId} className="agent-collapse-host">
        <div className="chain-run-card-steps" role="list">
          {orderedNodes.map((nodeId) => {
            const done = completedNodesList.includes(nodeId);
            const current = !done && nodeId === effectiveCurrentNodeId;
            const errored = !compact && nodeId === effectiveErrorNodeId;
            // 实际请求过的模型事实（native-frozen-selection / 恢复快照）：仅展示已观测环节，旧链缺省不伪造。
            const stepModels = Array.from(
              new Set(
                (run.modelSelections ?? [])
                  .filter((selection) => selection.nodeId === nodeId)
                  .map((selection) => modelRouteLabel(modelConfigForCard, selection.modelRef))
                  .filter((label) => label.length > 0),
              ),
            );
            return (
              <span key={nodeId} className="chain-run-card-step" role="listitem">
                <StatusIndicator
                  status={
                    errored
                      ? 'error'
                      : done
                        ? 'success'
                        : current
                          ? compact
                            ? 'warning'
                            : 'running'
                          : 'idle'
                  }
                  static
                  className={[
                    'chain-run-card-step-status',
                    errored ? 'chain-run-card-step-dot--error' : '',
                    done ? 'chain-run-card-step-dot--done' : '',
                    current ? 'chain-run-card-step-dot--current' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                />
                <span
                  className={[
                    'chain-run-card-step-label',
                    current || errored ? 'chain-run-card-step-label--current' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {nodeDisplayName(nodeId, t)}
                </span>
                {stepModels.length > 0 && (
                  <span
                    className="chain-run-card-step-model"
                    data-chain-step-model={nodeId}
                    title={stepModels.join(' · ')}
                  >
                    {t('agent.chainStepModel', { model: stepModels.join(' · ') })}
                  </span>
                )}
              </span>
            );
          })}
        </div>
      </SpringCollapse>
      {run.modelSwitch ? (
        <InlineNotice
          intent="info"
          compact
          className="chain-run-card-model-switch"
          iconName="refresh"
        >
          {t('agent.chainModelSwitch', {
            node: run.modelSwitch.nodeId
              ? humanizeChainNodeId(run.modelSwitch.nodeId, t)
              : run.modelSwitch.nodeLabel,
            from: modelRouteLabel(modelConfigForCard, run.modelSwitch.from),
            to: modelRouteLabel(modelConfigForCard, run.modelSwitch.to),
          })}
          {switchReasonLabel &&
            ` · ${t('agent.chainModelSwitchReason', { reason: switchReasonLabel })}`}
        </InlineNotice>
      ) : null}
      {!compact && (
        <div className="chain-run-card-body">
          {bodyHtml && (run.streaming || interrupted || failed) ? (
            <div
              className={`agent-msg-md${run.streaming ? ' agent-msg-md--streaming' : ''}`}
              dangerouslySetInnerHTML={{ __html: bodyHtml }}
            />
          ) : (
            <div className="chain-run-card-placeholder">
              {run.status === 'running' && (
                <StatusIndicator status="running" static className="chain-run-card-running" />
              )}
              <span className="chain-run-card-placeholder-label">{placeholderText}</span>
            </div>
          )}
          {streamLabel && bodyHtml && run.streaming && (
            <div className="chain-run-card-stream-meta">
              {t('agent.chainStreaming', { node: streamLabel })}
            </div>
          )}
          {(interrupted || failed) &&
            (canContinueFromCheckpoint || canResetBrokenCheckpoint || onRetry) && (
              <div className="chain-run-card-actions">
                {canResetBrokenCheckpoint && !canContinueFromCheckpoint && (
                  <BrokenCheckpointResetAction
                    sessionId={targetSessionId}
                    testId="chain-run-card-reset-checkpoint-btn"
                  />
                )}
                {canContinueFromCheckpoint && (
                  <>
                    <Button
                      appearance="primary"
                      size="small"
                      className="chain-run-card__continue-btn"
                      icon={<AgentFluentIcon name="play_arrow" />}
                      disabled={resumeBusy}
                      aria-busy={resumeBusy || undefined}
                      aria-label={continueLabel}
                      onClick={() => {
                        if (onContinueFromCheckpoint) {
                          onContinueFromCheckpoint();
                        } else {
                          void reviewContinue(targetSessionId);
                        }
                      }}
                    >
                      {continueLabel}
                    </Button>
                    <Button
                      appearance="subtle"
                      size="small"
                      className="chain-run-card__abort-btn"
                      disabled={resumeBusy}
                      onClick={() => {
                        if (onAbortChain) {
                          onAbortChain();
                        } else {
                          void reviewAbort(targetSessionId);
                        }
                      }}
                    >
                      {t('agent.chainCard.abortChapter')}
                    </Button>
                  </>
                )}
                {onRetry && !canResetBrokenCheckpoint && (
                  <Button
                    appearance="secondary"
                    size="small"
                    className="agent-message-error-retry"
                    onClick={onRetry}
                  >
                    {t('agent.retry')}
                  </Button>
                )}
              </div>
            )}
          {(interrupted || failed) && (resumeError?.message || (failed && run.errorMessage)) && (
            <AlertBanner intent="error" compact className="chain-run-card-feedback">
              {renderAgentErrorMessage(resumeError?.message ?? run.errorMessage ?? '', t)}
            </AlertBanner>
          )}
        </div>
      )}
      {compact && onResume && (
        <div className="chain-run-card-actions">
          <Button
            appearance="primary"
            size="small"
            className="agent-message-error-retry"
            onClick={onResume}
          >
            {t('agent.chainResume')}
          </Button>
        </div>
      )}
    </div>
  );
}
