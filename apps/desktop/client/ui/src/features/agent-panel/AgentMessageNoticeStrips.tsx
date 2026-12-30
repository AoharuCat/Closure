import type { ModelConfig } from '@closure/shared-contracts';
import { InlineNotice } from '../../shared/components/feedback';
import { fallbackKindLabelKey, modelDisplayName } from '../../shared/model/modelDisplay';
import type {
  BridgeNotice,
  ModelFallbackNotice,
  ModelSelectionNotice,
} from '../../shared/store/agentEvents';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import type { CouncilMemberState } from './councilMemberState';
import { roleLabel } from './toolMeta';
import { bridgeNoticePresentationOf } from './workbenchMessageHelpers';

type StripT = (k: string, v?: Record<string, string | number>) => string;

const MODEL_SELECTION_NOTICE_KEYS: Record<CouncilMemberState['status'], string> = {
  queued: 'agent.modelSelectionNotice',
  running: 'agent.modelSelectionNoticeRunning',
  completed: 'agent.modelSelectionNoticeCompleted',
  partial: 'agent.modelSelectionNoticePartial',
  failed: 'agent.modelSelectionNoticeFailed',
  aborted: 'agent.modelSelectionNoticeAborted',
  unknown: 'agent.modelSelectionNoticeHistorical',
};

const modelSelectionNoticeKey = (s: CouncilMemberState['status'] | undefined) =>
  (s && MODEL_SELECTION_NOTICE_KEYS[s]) || 'agent.modelSelectionNoticeHistorical';

export function ModelFallbackNoticeStrip({
  notice,
  t,
  modelConfig,
}: {
  notice: ModelFallbackNotice;
  t: StripT;
  modelConfig: ModelConfig | undefined;
}) {
  const kindKey = fallbackKindLabelKey(notice.reason);
  const reasonLabel = kindKey ? t(kindKey) : notice.reason.split(':')[0]?.trim() || notice.reason;
  return (
    <InlineNotice
      intent="info"
      iconName="refresh"
      compact
      role="status"
      className="agent-fallback-notice"
    >
      {t('agent.modelFallbackNotice', {
        from: modelDisplayName(modelConfig, notice.from),
        to: modelDisplayName(modelConfig, notice.to),
        reason: reasonLabel,
      })}
      {notice.scopeLabel && (
        <span className="agent-fallback-notice-scope"> · {notice.scopeLabel}</span>
      )}
    </InlineNotice>
  );
}

export function ModelSelectionNoticeStrip({
  notice,
  councilState,
  t,
  modelConfig,
}: {
  notice: ModelSelectionNotice & { childSessionId?: string };
  councilState?: CouncilMemberState;
  t: StripT;
  modelConfig: ModelConfig | undefined;
}) {
  const rawRole = notice.scopeLabel ?? councilState?.role;
  const parts = rawRole?.split('·') ?? [];
  let scopeText = rawRole
    ? roleLabel(
        parts.length >= 2 && parts[1] === notice.modelId
          ? [parts[0], ...parts.slice(2)].join('·')
          : rawRole,
        t,
      )
    : undefined;
  const perspective = councilState?.perspective?.trim();
  if (perspective && !scopeText?.includes(perspective))
    scopeText = scopeText ? `${scopeText} · ${perspective}` : perspective;
  const status = councilState?.status;
  const mainCopy = t(modelSelectionNoticeKey(status), {
    model: modelDisplayName(modelConfig, { keyId: notice.keyId, modelId: notice.modelId }),
  });
  const reason = councilState?.reason?.trim();
  const reasonText = reason
    ? t('agent.councilStatusReason', { reason: renderAgentErrorMessage(reason, t) })
    : undefined;
  const noticeIntent =
    status === 'failed' || status === 'aborted' || status === 'partial'
      ? 'warning'
      : status === 'completed'
        ? 'success'
        : 'neutral';
  const statusClass = status ? ` agent-fallback-notice--${status}` : '';
  return (
    <div
      className={`agent-fallback-notice-host${statusClass}`}
      data-council-status={status ?? 'historical'}
      title={reasonText ? `${mainCopy} — ${reasonText}` : mainCopy}
    >
      <InlineNotice
        intent={noticeIntent}
        iconName="people"
        compact
        role="status"
        className={`agent-fallback-notice${statusClass}`}
      >
        {mainCopy}
        {scopeText && <span className="agent-fallback-notice-scope"> · {scopeText}</span>}
        {reasonText && <span className="agent-fallback-notice-reason"> · {reasonText}</span>}
      </InlineNotice>
    </div>
  );
}

/** Single bridge runtime notice strip. */
export function BridgeNoticeStrip({ notice, t }: { notice: BridgeNotice; t: StripT }) {
  const meta = bridgeNoticePresentationOf(notice.notice);
  return (
    <InlineNotice
      intent={meta.tone === 'warn' ? 'warning' : 'neutral'}
      iconName={meta.tone === 'warn' ? 'warning' : 'info'}
      compact
      role="status"
      className={`agent-bridge-notice agent-bridge-notice--${meta.tone}`}
    >
      {t(meta.key)}
      {notice.toolName && <span className="agent-bridge-notice-scope"> · {notice.toolName}</span>}
      {notice.count !== undefined && notice.count > 1 && (
        <span className="agent-bridge-notice-scope">
          {' '}
          {t('agent.bridgeNoticeRepeatSuffix', { n: notice.count })}
        </span>
      )}
    </InlineNotice>
  );
}
