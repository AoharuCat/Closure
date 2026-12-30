import type { AgentMessageNativeOutcome } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { AlertBanner } from '../../shared/components/feedback';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { renderNativeOutcomeErrorMessage } from '../../shared/utils/agentErrorDisplay';
import {
  isBrokenCurrentCheckpointErrorLine,
  isTerminalUnresumableErrorLine,
} from '../writing/chainOutcomeProjection';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { isToolErrorOutput, stripToolOutputHarnessShell } from './toolMeta';
import { isToolMetadataFailure } from './toolNarrativePresentation';

function extractMetadataErrorText(metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return '';
  const record = metadata as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.error === 'string') parts.push(record.error);
  if (typeof record.message === 'string') parts.push(record.message);
  if (typeof record.code === 'string') parts.push(record.code);
  if (typeof record.reason === 'string') parts.push(record.reason);
  return parts.join('\n');
}

function isBrokenCheckpointFailureEnvelope(result: {
  output?: string;
  metadata?: unknown;
}): boolean {
  if (isToolErrorOutput(result.output) || isToolMetadataFailure(result.metadata)) return true;
  if (
    result.metadata !== null &&
    typeof result.metadata === 'object' &&
    !Array.isArray(result.metadata) &&
    (result.metadata as { type?: unknown }).type === 'workbench-chapter-recovery'
  ) {
    return true;
  }
  if (typeof result.output === 'string') {
    const normalized = stripToolOutputHarnessShell(result.output)
      .trimStart()
      .replace(/^\[(?:error|warn|info)\]:?\s*/i, '');
    if (/^(?:Chapter chain failed:|admission-authority\s*\()/i.test(normalized)) {
      return true;
    }
  }
  return false;
}

export function getTimelineCheckpointErrorFlags(
  tl:
    | {
        errorMessage?: string;
        entries?: ReadonlyArray<{
          status?: string;
          summary?: { kind?: string; line?: string };
        }>;
      }
    | undefined,
): { terminalUnresumable: boolean; brokenCheckpoint: boolean } {
  if (!tl) return { terminalUnresumable: false, brokenCheckpoint: false };
  const lines = [
    tl.errorMessage ?? '',
    ...(tl.entries ?? [])
      .filter((e) => (e.status === 'error' || e.status === 'blocked') && e.summary?.kind === 'line')
      .map((e) => e.summary?.line ?? ''),
  ];
  return {
    terminalUnresumable: lines.some(isTerminalUnresumableErrorLine),
    brokenCheckpoint: lines.some(isBrokenCurrentCheckpointErrorLine),
  };
}

/**
 * Returns true when a failed tool result carries a broken/terminal chapter checkpoint error
 * that can only be cleared by resetting the abnormal checkpoint.
 */
export function isBrokenCheckpointToolResult(result: {
  toolId?: string;
  toolName?: string;
  output?: string;
  metadata?: unknown;
}): boolean {
  if (!isBrokenCheckpointFailureEnvelope(result)) return false;
  return (
    isBrokenCurrentCheckpointErrorLine(result.output ?? '') ||
    isBrokenCurrentCheckpointErrorLine(extractMetadataErrorText(result.metadata))
  );
}

export type BrokenCheckpointResetActionProps = {
  sessionId?: string;
  appearance?: 'primary' | 'secondary';
  className?: string;
  testId?: string;
  onSuccess?: () => void;
};

/**
 * Single-source recovery button for `native-chapter-checkpoint-(current-unavailable|terminal)`.
 * Always passes `{ omitExpectedRunId: true }` so stale UI runIds cannot block tombstoning.
 */
export function BrokenCheckpointResetAction({
  sessionId,
  appearance = 'primary',
  className,
  testId = 'reset-broken-checkpoint-btn',
  onSuccess,
}: BrokenCheckpointResetActionProps) {
  const { resolvedLocale, activeSessionId, agentViewReadonly, isSandbox } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      activeSessionId: s.agentSessionId ?? undefined,
      agentViewReadonly: Boolean(s.agentViewReadonly),
      isSandbox: isSandboxShowcaseMeta(s.currentProject),
    })),
  );
  const targetSessionId = sessionId || activeSessionId;
  const resumeBusy = useChapterReviewStore((s) =>
    Boolean(targetSessionId && s.reviewResumingBySession?.[targetSessionId]),
  );
  const { t } = useI18n(resolvedLocale);
  const disabled = resumeBusy || agentViewReadonly || isSandbox || !targetSessionId;
  const buttonLabel = resumeBusy
    ? t('agent.reviewResuming')
    : t('writing.outcome.resetBrokenCheckpoint');

  return (
    <Button
      type="button"
      appearance={appearance}
      size="small"
      icon={<FluentIcon name="refresh" />}
      className={className}
      data-testid={testId}
      disabled={disabled}
      aria-label={buttonLabel}
      aria-busy={resumeBusy || undefined}
      onClick={() => {
        if (!targetSessionId || disabled) return;
        void useChapterReviewStore
          .getState()
          .reviewAbort(targetSessionId, undefined, { omitExpectedRunId: true })
          .then((res) => {
            if (res && typeof res === 'object' && res.status === 'retained') return;
            if (onSuccess) {
              onSuccess();
              return;
            }
            const app = useAppStore.getState();
            if (
              app.agentSessionId === targetSessionId &&
              (isBrokenCurrentCheckpointErrorLine(app.agentError ?? '') ||
                app.agentSessionStatus === 'interrupted')
            ) {
              app.clearAgentError?.();
            }
          })
          .catch(() => {
            /* reviewAbort reports failures via toast */
          });
      }}
    >
      {buttonLabel}
    </Button>
  );
}

export function NativeOutcomeAlertBanner({
  outcome,
  sessionId,
  t,
}: {
  outcome: AgentMessageNativeOutcome;
  sessionId?: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const showReset =
    outcome.status !== 'unavailable' &&
    isBrokenCurrentCheckpointErrorLine(outcome.errorMessage ?? '');

  return (
    <AlertBanner
      intent={outcome.status === 'failed' ? 'error' : 'warning'}
      compact
      title={t(
        outcome.status === 'failed'
          ? 'agent.nativeResponseFailed'
          : outcome.status === 'aborted'
            ? 'agent.nativeResponseAborted'
            : 'agent.nativeResponseUnavailable',
      )}
      className="agent-message-native-outcome"
      extraActions={
        showReset ? (
          <BrokenCheckpointResetAction
            sessionId={sessionId}
            testId="agent-message-reset-checkpoint-btn"
          />
        ) : undefined
      }
    >
      {outcome.status !== 'unavailable'
        ? renderNativeOutcomeErrorMessage(outcome.errorMessage, t)
        : null}
    </AlertBanner>
  );
}
