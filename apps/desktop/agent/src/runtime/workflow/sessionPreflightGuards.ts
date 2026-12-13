import type { AgentRunPhaseEvent } from '@closure/shared-contracts';
import { logger } from '../../logger';
import { executeRemoteTool } from '../../tool/remote';
import type { NativeTurnReference } from '../../types';

/** 本地前置预检辅助调用（hindsight_read_summary 等）的保守短超时，超时即降级放行主对话。 */
export const PREFLIGHT_LOCAL_TOOL_TIMEOUT_MS = 8_000;

export interface HindsightPreflightProviderQuery {
  readonly projectPath: string;
  readonly chapterId?: string | null;
  readonly maxChars?: number;
}

export type HindsightPreflightProvider = (
  query: HindsightPreflightProviderQuery,
) => Promise<string | null | undefined> | string | null | undefined;

export async function runBoundedPreflightCall<T>(opts: {
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  readonly label: string;
  readonly run: (linkedSignal: AbortSignal) => Promise<T>;
}): Promise<{ readonly timedOut: boolean; readonly value: T | undefined }> {
  opts.signal.throwIfAborted();
  const timeoutMs = opts.timeoutMs ?? PREFLIGHT_LOCAL_TOOL_TIMEOUT_MS;
  const controller = new AbortController();
  const timedOut = Symbol('preflight-local-timeout');
  const aborted = Symbol('preflight-local-aborted');
  let resolveTimeout!: (v: typeof timedOut) => void;
  let resolveAbort!: (v: typeof aborted) => void;
  const timeoutPromise = new Promise<typeof timedOut>((resolve) => {
    resolveTimeout = resolve;
  });
  const abortPromise = new Promise<typeof aborted>((resolve) => {
    resolveAbort = resolve;
  });
  const onExternalAbort = () => {
    controller.abort(opts.signal.reason);
    resolveAbort(aborted);
  };
  opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`${opts.label} timed out`, 'AbortError'));
    resolveTimeout(timedOut);
  }, timeoutMs);
  try {
    if (opts.signal.aborted) onExternalAbort();
    const raced = await Promise.race([opts.run(controller.signal), timeoutPromise, abortPromise]);
    if (raced === aborted || opts.signal.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (raced === timedOut) {
      logger.warn(
        { label: opts.label, timeoutMs },
        'session preflight local tool timed out → degraded',
      );
      return { timedOut: true, value: undefined };
    }
    return { timedOut: false, value: raced as T };
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener('abort', onExternalAbort);
  }
}

export async function loadHindsightSummaryForNote(opts: {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly signal: AbortSignal;
  readonly nativeTurnReference?: NativeTurnReference;
  readonly provider: HindsightPreflightProvider | null;
  readonly timeoutMs?: number;
  readonly onRunPhase?: (event: AgentRunPhaseEvent) => void;
}): Promise<string> {
  opts.signal.throwIfAborted();
  opts.onRunPhase?.({
    phase: 'preflight',
    detailKey: 'memory_summary',
    startedAtMs: Date.now(),
  });
  try {
    if (opts.provider) {
      const provider = opts.provider;
      const res = await runBoundedPreflightCall({
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        label: 'hindsight_opinions_provider',
        run: () =>
          Promise.resolve(
            provider({
              projectPath: opts.projectPath,
              chapterId: opts.targetChapterId ?? null,
              maxChars: 1600,
            }),
          ),
      });
      return res.timedOut ? '' : (res.value ?? '');
    }
    const res = await runBoundedPreflightCall({
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      label: 'hindsight_read_summary',
      run: (linkedSignal) =>
        executeRemoteTool(
          'hindsight_read_summary',
          {
            ...(opts.targetChapterId ? { chapterId: opts.targetChapterId } : {}),
            maxChars: 1600,
          },
          {
            sessionId: opts.sessionId,
            projectPath: opts.projectPath,
            abort: linkedSignal,
            ...(opts.nativeTurnReference ? { nativeTurnReference: opts.nativeTurnReference } : {}),
          },
        ),
    });
    if (res.timedOut || !res.value) return '';
    const hsRes = res.value;
    return hsRes.metadata?.ok !== false &&
      hsRes.metadata?.hasHindsightData !== false &&
      hsRes.output.trim()
      ? hsRes.output.trim()
      : '';
  } catch (err) {
    if (opts.signal.aborted) throw opts.signal.reason ?? err;
    logger.warn(
      {
        projectPath: opts.projectPath,
        err: err instanceof Error ? err.message : String(err),
      },
      'session preflight: hindsight_read_summary failed → degraded to empty',
    );
    return '';
  }
}
