import { memo, useMemo } from 'react';
import { useAppStore } from '../../../shared/store/appStore';
import { useAgentStreamSummary } from '../../../shared/store/agentStreamSummary';
import {
  computeCalibratedSpeed,
  type SessionSpeedMetric,
} from '../../../shared/store/agentStreamBuffer';
import type { AgentMessage } from '../../../shared/api/agent';
import { AnimatedMetric } from '../../../shared/components/motion';
import { AgentFluentIcon } from '../fluentAgentIcons';

export interface ComposerSpeedMeterProps {
  sessionId: string | null;
  agentMessages: AgentMessage[];
  /** Optional explicit running override (primarily for isolated tests). */
  running?: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
}

function formatRate(rate: number): string {
  return rate >= 100 ? `${Math.round(rate)}` : rate.toFixed(1);
}

/**
 * Displays real-time estimated output throughput (`~XX.X tok/s`) after >= 500ms
 * of active output streaming (excluding TTFT), switches to a restrained neutral
 * waiting state (`-- tok/s`) while a new turn is running before first-token flow
 * (never falling back to the previous turn's calibrated speed), and displays the
 * backend-calibrated exact `XX.X tok/s` once the turn settles into idle.
 */
export const ComposerSpeedMeter = memo(function ComposerSpeedMeter({
  sessionId,
  agentMessages,
  running,
  t,
}: ComposerSpeedMeterProps) {
  const summary = useAgentStreamSummary(sessionId, { granularity: 'coarse' });
  const storeRunning = useAppStore((s) => {
    if (!sessionId) return false;
    if ((s.pendingQuestionsBySession?.[sessionId]?.length ?? 0) > 0) return false;
    if (s.agentSessionId === sessionId) return Boolean(s.activeSessionRunning);
    return s.agentRunStates?.[sessionId]?.phase === 'running';
  });
  const isSessionRunning = running ?? storeRunning;

  const historyCalibrated = useMemo<SessionSpeedMetric | null>(() => {
    if (summary.lastCalibratedSpeed) return summary.lastCalibratedSpeed;
    for (let i = agentMessages.length - 1; i >= 0; i -= 1) {
      const msg = agentMessages[i];
      if (msg.role !== 'assistant' || msg.childSource || msg.streaming) continue;
      if (msg.usage || msg.timing) {
        const computed = computeCalibratedSpeed(msg.usage, msg.timing, msg.createdAt);
        if (computed) return computed;
      }
    }
    return null;
  }, [summary.lastCalibratedSpeed, agentMessages]);

  const liveRate = summary.isStreaming ? summary.liveTokPerSec : null;
  const isLive = liveRate !== null && liveRate > 0;

  if (isSessionRunning && !isLive) {
    if (!historyCalibrated) return null;
    const waitingTooltip = t('agent.composerSpeedWaitingTitle');
    return (
      <span
        className="composer-speed-meter is-waiting"
        title={waitingTooltip}
        aria-label={waitingTooltip}
        data-speed-mode="waiting"
      >
        <AgentFluentIcon name="speed" className="composer-speed-icon" />
        <span className="composer-speed-value">-- tok/s</span>
      </span>
    );
  }

  const calibrated = !isLive ? historyCalibrated : null;
  if (!isLive && !calibrated) return null;

  const rateValue = isLive ? liveRate : calibrated!.tokPerSec;
  const rateDecimals = rateValue >= 100 ? 0 : 1;

  const tooltip = isLive
    ? t('agent.composerSpeedEstimatedTitle', { rate: formatRate(liveRate) })
    : t('agent.composerSpeedCalibratedTitle', {
        rate: formatRate(calibrated!.tokPerSec),
        tokens: calibrated!.completionTokens.toLocaleString(),
        seconds: (calibrated!.streamDurationMs / 1000).toFixed(1),
      });

  return (
    <span
      className={`composer-speed-meter${isLive ? ' is-live' : ' is-calibrated'}`}
      title={tooltip}
      aria-label={tooltip}
      data-speed-mode={isLive ? 'estimated' : 'calibrated'}
    >
      <AgentFluentIcon name="speed" className="composer-speed-icon" />
      <AnimatedMetric
        value={rateDecimals === 0 ? Math.round(rateValue) : Number(rateValue.toFixed(1))}
        locales="en-US"
        format={{
          useGrouping: false,
          minimumFractionDigits: rateDecimals,
          maximumFractionDigits: rateDecimals,
        }}
        prefix={isLive ? '~' : undefined}
        suffix=" tok/s"
        className="composer-speed-value"
      />
    </span>
  );
});
