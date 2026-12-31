import { memo, useEffect } from 'react';
import type { AgentRunPhaseEvent } from '@closure/shared-contracts';
import { StatusIndicator } from '../../shared/components/feedback';
import { ShinyText } from '../../shared/components/react-bits/ShinyText';
import {
  beginSessionRunPhase,
  endPassiveSessionRunPhase,
  useSessionRunPhase,
} from '../../shared/store/agentRunPhaseTracker';
import { toolLabel } from './toolMeta';

export const RUN_PHASE_ELAPSED_THRESHOLD_SEC = 5;

export type RunPhaseTranslate = (key: string, params?: Record<string, string | number>) => string;

export function formatRunPhaseElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

export function resolveRunPhaseLabel(
  phase: AgentRunPhaseEvent | null,
  t: RunPhaseTranslate,
  opts?: { stalled?: boolean; silentSeconds?: number },
): string {
  if (opts?.stalled) {
    return t('agent.runPhase.stalledWarning', {
      seconds: Math.max(60, Math.floor(opts.silentSeconds ?? 60)),
    });
  }
  if (!phase) return t('agent.statusThinking');

  switch (phase.phase) {
    case 'preflight':
      if (phase.detailKey === 'methodology_precheck') {
        return t('agent.runPhase.preflightMethodology');
      }
      if (phase.detailKey === 'research_precheck') {
        return t('agent.runPhase.preflightResearch');
      }
      if (phase.detailKey === 'memory_summary') {
        return t('agent.runPhase.preflightMemory');
      }
      return t('agent.runPhase.preflight');
    case 'queued_slot':
      if (typeof phase.queuePosition === 'number' && phase.queuePosition > 0) {
        return t('agent.runPhase.queuedSlotWithPosition', { pos: phase.queuePosition });
      }
      return t('agent.runPhase.queuedSlot');
    case 'connecting':
      if (phase.detailKey === 'acp_seed') {
        return t('agent.runPhase.connectingSeed');
      }
      return t('agent.runPhase.connecting');
    case 'waiting_first_token':
      return t('agent.runPhase.waitingFirstToken');
    case 'retrying':
      return t('agent.runPhase.retrying');
    case 'tool_running': {
      const rawTool = phase.toolName?.trim();
      if (rawTool) {
        return t('agent.runPhase.toolRunningNamed', { name: toolLabel(rawTool, t) });
      }
      return t('agent.runPhase.toolRunning');
    }
    default:
      return t('agent.statusThinking');
  }
}

export interface AgentRunPhaseIndicatorProps {
  sessionId: string | null;
  active: boolean;
  t: RunPhaseTranslate;
  ariaLabel?: string;
}

/**
 * Compact inline run-phase & Pre-TTFT watchdog indicator mounted inside the
 * existing `.agent-turn-thinking-row` slot (never stacks extra banners or cards).
 */
export const AgentRunPhaseIndicator = memo(function AgentRunPhaseIndicator({
  sessionId,
  active,
  t,
  ariaLabel,
}: AgentRunPhaseIndicatorProps) {
  useEffect(() => {
    if (!sessionId || !active) return;
    beginSessionRunPhase(sessionId, { passive: true });
    return () => {
      endPassiveSessionRunPhase(sessionId);
    };
  }, [sessionId, active]);

  const snapshot = useSessionRunPhase(sessionId);
  const phaseKind = snapshot.phase?.phase ?? 'thinking';

  const resolvedAriaLabel = ariaLabel ?? t('agent.generating');

  if (snapshot.stalled) {
    const warningText = resolveRunPhaseLabel(snapshot.phase, t, {
      stalled: true,
      silentSeconds: snapshot.silentSeconds,
    });
    return (
      <span
        className="agent-run-phase-indicator agent-run-phase-indicator--warning"
        data-run-phase={phaseKind}
        data-stalled="true"
      >
        <StatusIndicator
          status="warning"
          visual="icon"
          role="status"
          aria-label={resolvedAriaLabel}
        />
        <span className="agent-run-phase-stalled-text" data-testid="agent-run-phase-stalled">
          {warningText}
        </span>
      </span>
    );
  }

  const label = resolveRunPhaseLabel(snapshot.phase, t);
  const showElapsed = snapshot.active && snapshot.elapsedSeconds >= RUN_PHASE_ELAPSED_THRESHOLD_SEC;

  return (
    <span className="agent-run-phase-indicator" data-run-phase={phaseKind} data-stalled="false">
      <StatusIndicator status="running" role="status" aria-label={resolvedAriaLabel} />
      <ShinyText text={label} />
      {showElapsed ? (
        <span className="agent-run-phase-elapsed" data-testid="agent-run-phase-elapsed">
          {formatRunPhaseElapsed(snapshot.elapsedSeconds)}
        </span>
      ) : null}
    </span>
  );
});
