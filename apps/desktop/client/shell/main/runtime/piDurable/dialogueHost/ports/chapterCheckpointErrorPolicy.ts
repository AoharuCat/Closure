import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { NativeDialoguePorts, RunChapterChainSummary } from '@closure/shared-contracts';

const TERMINAL_UNRECOVERABLE_CHAPTER_ERROR_RE =
  /native-enhanced-chapter-original-mismatch|native-one-shot-original-live-record-corrupt|native-chapter-checkpoint-|read-context-checkpoint-scope-changed|admission-authority\(/i;

export function isTerminalUnrecoverableChapterErrorSnapshot(snapshot: unknown): boolean {
  if (!isPlainObject(snapshot) || snapshot.status !== 'error') return false;
  if (snapshot.resumable !== true) return true;
  if (!Array.isArray(snapshot.errors)) return false;
  return snapshot.errors.some(
    (entry) => typeof entry === 'string' && TERMINAL_UNRECOVERABLE_CHAPTER_ERROR_RE.test(entry),
  );
}

export function formatTerminalChapterErrorRefusal(errors?: unknown): string {
  const details = Array.isArray(errors)
    ? errors
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .slice(0, 2)
        .join('；')
    : '';
  return details
    ? `chapter_chain_terminal_error: 该写章任务因错误已终止，无法继续续跑（${details}）。请重新发起写章。`
    : 'chapter_chain_terminal_error: 该写章任务因错误已终止，无法继续续跑，请重新发起写章。';
}

export async function refuseTerminalErrorSnapshotResume(input: {
  projectPath: string;
  sessionId: string;
  action: string;
  snap:
    | {
        status: string;
        runId: string;
        resumable?: boolean;
        escalatePause?: boolean;
        currentNodeId?: string | null;
        completedNodes?: unknown;
        artifacts?: unknown;
        errors?: unknown;
      }
    | undefined;
  ports: Pick<
    NativeDialoguePorts,
    'readNativeChapterCheckpoint' | 'persistNativeChapterCheckpoint'
  >;
  clearChainSnapshot: () => void;
  emitSentinel: (status: 'error' | 'aborted') => void;
  logger: {
    warn: (meta: Record<string, unknown>, msg: string) => void;
    info: (meta: Record<string, unknown>, msg: string) => void;
  };
}): Promise<RunChapterChainSummary | undefined> {
  const { snap, action, ports, projectPath, sessionId, logger } = input;
  if (!snap || !Array.isArray(snap.completedNodes) || !isPlainObject(snap.artifacts)) {
    logger.warn(
      { projectPath, sessionId, action },
      'closure:resume-chapter-chain: no paused chain to resume (chainSnapshot absent) → error',
    );
    return { status: 'error', errors: ['no paused chain to resume (chainSnapshot absent)'] };
  }
  if (
    snap.status === 'error' &&
    (action !== 'continue' || isTerminalUnrecoverableChapterErrorSnapshot(snap))
  ) {
    if (
      isTerminalUnrecoverableChapterErrorSnapshot(snap) &&
      ports.readNativeChapterCheckpoint &&
      ports.persistNativeChapterCheckpoint
    ) {
      try {
        const saved = await ports.readNativeChapterCheckpoint({
          projectPath,
          parentSessionId: sessionId,
          expectedRunId: snap.runId,
          forCancellation: true,
        });
        if (saved && isPlainObject(saved.snapshot) && saved.snapshot.status === 'error') {
          await ports.persistNativeChapterCheckpoint({
            projectPath,
            parentSessionId: sessionId,
            operation: saved.operation,
            previous: saved.ref,
            snapshot: { ...saved.snapshot, resumable: false },
          });
        }
      } catch (sealErr) {
        logger.warn(
          {
            err: sealErr instanceof Error ? sealErr.message : String(sealErr),
            projectPath,
            sessionId,
            runId: snap.runId,
          },
          'closure:resume-chapter-chain: best-effort terminal error checkpoint seal skipped',
        );
      }
    }
    input.clearChainSnapshot();
    input.emitSentinel('error');
    return {
      status: 'error',
      runId: snap.runId,
      errors: [formatTerminalChapterErrorRefusal(snap.errors)],
    };
  }
  const isLegacyVerdictPause =
    snap.status === 'paused' &&
    snap.escalatePause !== true &&
    snap.currentNodeId === 'route-agent' &&
    Object.prototype.hasOwnProperty.call(snap.artifacts, 'chapter_accept');
  if (isLegacyVerdictPause) {
    input.clearChainSnapshot();
    logger.info(
      { projectPath, sessionId, action, currentNodeId: snap.currentNodeId },
      'closure:resume-chapter-chain: legacy verdict pause → snapshot discarded + rerun prompt（旧停点废弃拦截）',
    );
    input.emitSentinel('aborted');
    return {
      status: 'error',
      errors: [
        '该暂停链停在旧 verdict 停点（链流程重排后已退役）——快照已废弃，请重新发起写章（write_chapter / run-chapter-chain）生成新链。',
      ],
    };
  }
  return undefined;
}

export async function tryHandleTerminalCheckpointResumeError(input: {
  message: string;
  projectPath: string;
  sessionId: string;
  expectedRunId?: string;
  ports: Pick<NativeDialoguePorts, 'readNativeChapterCheckpoint'>;
  clearChainSnapshot: () => void;
  emitErrorSentinel: () => void;
}): Promise<RunChapterChainSummary | undefined> {
  const { message, projectPath, sessionId, expectedRunId, ports } = input;
  if (message.includes('native-chapter-checkpoint-terminal')) {
    input.clearChainSnapshot();
    input.emitErrorSentinel();
    return {
      status: 'error',
      ...(expectedRunId ? { runId: expectedRunId } : {}),
      errors: [formatTerminalChapterErrorRefusal(['native-chapter-checkpoint-terminal'])],
    };
  }
  if (
    !message.includes('native-chapter-checkpoint-not-paused') ||
    !ports.readNativeChapterCheckpoint
  ) {
    return undefined;
  }
  try {
    const saved = await ports.readNativeChapterCheckpoint({
      projectPath,
      parentSessionId: sessionId,
      expectedRunId,
      forCancellation: true,
    });
    const savedSnap = saved && isPlainObject(saved.snapshot) ? saved.snapshot : undefined;
    if (savedSnap?.status !== 'error') return undefined;
    input.clearChainSnapshot();
    input.emitErrorSentinel();
    return {
      status: 'error',
      ...(typeof savedSnap.runId === 'string' ? { runId: savedSnap.runId } : {}),
      errors: [
        formatTerminalChapterErrorRefusal(
          Array.isArray(savedSnap.errors) && savedSnap.errors.length > 0
            ? savedSnap.errors
            : ['native-chapter-checkpoint-not-paused'],
        ),
      ],
    };
  } catch {
    return undefined;
  }
}
