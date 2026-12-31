import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AssistantMessage, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import {
  WORKSPACE_DIRECTORY_NAME,
  type CliCapabilities,
  type CliTurnInput,
  type CliTurnQualification,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { computeAcpBinaryKey, isImageCapabilityKnownUnsupported } from './antigravityAcpHostPool';
import {
  ACP_GRACEFUL_TERMINAL_PARK_SYMBOL,
  DEFAULT_ACP_TERMINAL_PARK_TIMEOUT_MS,
  isAcpTerminalParkAckReply,
  type AcpGracefulTerminalParkController,
} from './antigravityAcpTurnHelpers';
import type { AcpWarmupProbePolicy } from './antigravityAcpTurn';
import type { AntigravityAcpDependencies } from './antigravityAcpRetry';
import type { AntigravityAcpNativeDispatch } from './antigravityAcpTurn';
import type { NativeReleasePhase } from './nativeReleaseGuard';

export const SINGLE_SESSION_EXECUTION_HORIZON_MS = 24 * 60 * 60_000;
const COMPACTION_SYSTEM_HINT =
  /context\s+summarization\s+assistant|compaction[-_\s]summary|context\s+checkpoint\s+summary|(?:compacted|summariz(?:e|ing|ation)).*<summary>|<summary>.*(?:compacted|summariz(?:e|ing|ation))/is;

export async function waitForAbortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('ACP turn aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function isCompactionSummaryTurn(input: CliTurnInput): boolean {
  if (
    input.mode !== 'text-only' ||
    input.tools.length > 0 ||
    input.generation?.outputSchema !== undefined
  ) {
    return false;
  }
  if (
    input.nativeReference?.entryId === undefined &&
    input.nativeReference?.attemptId &&
    input.projectPath
  ) {
    const dbPath = path.join(
      input.projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    if (existsSync(dbPath)) {
      let db: ReturnType<typeof openManagedSqliteDatabase> | undefined;
      try {
        db = openManagedSqliteDatabase(dbPath, { readonly: true });
        const attempt = db
          .prepare('SELECT phase FROM closure_pi_attempts WHERE attempt_id = ? LIMIT 1')
          .get(input.nativeReference.attemptId) as { phase?: unknown } | undefined;
        if (typeof attempt?.phase === 'string') return attempt.phase === 'compaction-summary';
      } catch {
        /* missing table or busy lock */
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    }
  }
  return typeof input.system === 'string' && COMPACTION_SYSTEM_HINT.test(input.system);
}

export async function resolveExecutableIdentityKey(
  canonicalExecutable: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const stat = await fs.lstat(canonicalExecutable, { bigint: true }).catch(() => undefined);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return undefined;
  return `${stat.size.toString(16)}-${stat.mtimeNs.toString(16)}`;
}

export function resolveImageCapabilities(
  modelVision: boolean | undefined,
  toolIsolation: CliTurnQualification['toolIsolation'],
  binaryKeys: readonly string[],
): Pick<CliCapabilities, 'vision' | 'nativeImageInput'> {
  if (modelVision === false) {
    return { vision: false, nativeImageInput: 'unsupported' };
  }
  if (modelVision === true && toolIsolation === 'verified') {
    if (binaryKeys.some((key) => isImageCapabilityKnownUnsupported(key))) {
      return { vision: false, nativeImageInput: 'unsupported' };
    }
    return { vision: true, nativeImageInput: 'supported' };
  }
  return { vision: false, nativeImageInput: 'unverified' };
}

export const ACP_ADAPTER_CAPABILITIES: CliCapabilities = {
  text: true,
  closureTools: true,
  streaming: true,
  structuredOutput: true,
  vision: false,
  nativeImageInput: 'unverified',
  toolIsolation: 'unverified',
  dynamicTools: 'rebuild',
  roundLimit: 'host-tool-boundary',
  usage: 'turn',
  exactResume: true,
  outputTokenLimit: false,
  thinkingLevels: [],
};

export class RebuildAcpSession extends Error {}

export const ACP_SUPPLEMENT_RETIRE_REASON = 'native-author-input-boundary';
export const ACP_BOUNDARY_ENDED_CANCEL_REASON = 'native-boundary-ended';
const ACP_BOUNDARY_RETIRE_BRAND = Symbol.for('closure.cli.acp-boundary-retire');

/**
 * Normal boundary retirement when a native supplement successor takes over from an
 * in-flight ACP invocation. Retires the old physical session/MCP resources cleanly
 * without marking the shared prepared source anchor as failed or closing its launch.
 */
export class AntigravityAcpBoundaryRetireError extends Error {
  readonly code = 'cli-acp-boundary-retired';
  readonly [ACP_BOUNDARY_RETIRE_BRAND] = true as const;
  constructor(message = ACP_SUPPLEMENT_RETIRE_REASON) {
    super(message);
    this.name = 'AbortError';
  }
}

export function isAcpBoundaryRetireError(error: unknown): boolean {
  if (error instanceof AntigravityAcpBoundaryRetireError) return true;
  if (!(error instanceof Error)) return false;
  const tagged = error as { code?: unknown; [ACP_BOUNDARY_RETIRE_BRAND]?: unknown };
  return tagged.code === 'cli-acp-boundary-retired' && tagged[ACP_BOUNDARY_RETIRE_BRAND] === true;
}

export const faceOf = (tools: readonly PiNativeToolSpec[]) =>
  tools.map((tool) => ({
    name: tool.id,
    description: tool.description,
    inputSchema: tool.parametersJson,
  }));

export function providerFailureText(error: unknown): string {
  let value = error;
  const seen = new Set<unknown>();
  for (
    let depth = 0;
    depth < 4 && value !== undefined && value !== null && !seen.has(value);
    ++depth
  ) {
    seen.add(value);
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'object') {
      const failure = value as { message?: unknown; errorMessage?: unknown; cause?: unknown };
      for (const message of [failure.message, failure.errorMessage])
        if (typeof message === 'string' && message.trim()) return message;
      value = failure.cause;
    } else break;
  }
  return 'cli-native-provider-failure-without-detail';
}

export function freezeHttpFact<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeHttpFact(child);
    Object.freeze(value);
  }
  return value;
}

export function attachAcpTerminalParkController(
  adapter: object,
  getCurrent: (sessionId: string) =>
    | {
        readonly terminalParkEligible: boolean;
        readonly rebuild: boolean;
        terminalParkArmed: boolean;
        readonly turn?: {
          armTerminalPark(): { readonly armed: boolean; readonly timeoutMs: number };
        };
      }
    | undefined,
  terminalParkTimeoutMs?: number,
): void {
  Object.defineProperty(adapter, ACP_GRACEFUL_TERMINAL_PARK_SYMBOL, {
    enumerable: false,
    value: {
      armTerminalPark(sessionId: string) {
        const current = getCurrent(sessionId);
        const fallbackTimeoutMs = terminalParkTimeoutMs ?? DEFAULT_ACP_TERMINAL_PARK_TIMEOUT_MS;
        if (
          !current ||
          !current.terminalParkEligible ||
          current.rebuild ||
          current.terminalParkArmed ||
          !current.turn
        ) {
          return { armed: false, timeoutMs: fallbackTimeoutMs };
        }
        const res = current.turn.armTerminalPark();
        if (res.armed) current.terminalParkArmed = true;
        return res;
      },
    } satisfies AcpGracefulTerminalParkController,
  });
}

export interface AcpEpochMcpGuardOptions {
  readonly signal: AbortSignal;
  readonly isInFlight: () => boolean;
  readonly isTerminalParked: () => boolean;
  readonly assertLeaseAlive: (checkPark?: boolean) => Promise<void>;
  readonly assertRelease: (phase?: NativeReleasePhase) => Promise<void>;
}

/**
 * Coordinates MCP HTTP ingress and post-dispatch release checks for one ACP epoch:
 * 1. When no tool owned by this turn is executing (`!isInFlight()`), `/mcp` ingress runs the full
 *    `assertRelease('current')` (authority/consent/settlement) and registers in `pendingIngress`,
 *    which `waitIngressBeforeTool` drains before `callbacks.onAssistant` can insert a `dispatching` row.
 * 2. While a tool is actively executing (`isInFlight()`), concurrent `/mcp` requests STILL run the
 *    complete `assertRelease('ingress-in-flight')` (authority, `cancel_generation`, `isLatched`,
 *    `qualifyConsent`, `assertCliExecutionFiles`, `assertPreparedCurrent`, lease, and deadline),
 *    only allowing live in-process `native-operation-tool` rows owned by this conversation to stay
 *    `dispatching` while still failing closed on `status='unknown'`, corrupt rows, or any revocation.
 * 3. After `drainQueue` resolves a regular tool call, `waitPostDispatch` holds the next queued
 *    tool until the resolved call's `assertPostDispatch` (full `assertRelease('current')`) completes,
 *    preventing the next tool's `dispatching` row from racing with the previous tool's release check.
 */
export function createAcpEpochMcpGuard(options: AcpEpochMcpGuardOptions) {
  const pendingIngress = new Set<Promise<void>>();
  const postDispatch = new Map<string, { p: Promise<void>; settle: (err?: unknown) => void }>();

  const flushPost = (id?: string, err?: unknown): void => {
    if (id === undefined) {
      postDispatch.forEach((item) => item.settle());
      postDispatch.clear();
      return;
    }
    postDispatch.get(id)?.settle(err);
    postDispatch.delete(id);
  };

  return {
    async assertIngress(): Promise<void> {
      if (options.isInFlight()) {
        await options.assertRelease('ingress-in-flight');
        return;
      }
      const check = options.assertRelease('current');
      pendingIngress.add(check);
      try {
        await check;
      } finally {
        pendingIngress.delete(check);
      }
    },
    async waitIngressBeforeTool(): Promise<void> {
      if (pendingIngress.size === 0) return;
      const settled = await waitForAbortable(
        Promise.allSettled([...pendingIngress]),
        options.signal,
      );
      const rejected = settled.find((item) => item.status === 'rejected');
      if (rejected?.status === 'rejected') throw rejected.reason;
      options.signal.throwIfAborted();
    },
    wrapDispatch(dispatch: AntigravityAcpNativeDispatch): AntigravityAcpNativeDispatch {
      return (id, name, args) => {
        flushPost(id);
        let settle!: (err?: unknown) => void;
        const p = new Promise<void>((resolve, reject) => {
          settle = (err) => (err === undefined ? resolve() : reject(err));
        });
        void p.catch(() => {});
        postDispatch.set(id, { p, settle });
        try {
          const reply = dispatch(id, name, args);
          void reply.catch(() => flushPost(id));
          return reply;
        } catch (error) {
          flushPost(id);
          throw error;
        }
      };
    },
    async assertPostDispatch(
      reply: Awaited<ReturnType<AntigravityAcpNativeDispatch>>,
      callId?: string,
    ): Promise<void> {
      try {
        if (options.isTerminalParked() && isAcpTerminalParkAckReply(reply)) {
          await options.assertLeaseAlive(false);
        } else {
          await options.assertRelease('current');
        }
        if (callId !== undefined) flushPost(callId);
      } catch (error) {
        if (callId !== undefined) flushPost(callId, error);
        throw error;
      }
    },
    waitPostDispatch(id: string): Promise<void> {
      return postDispatch.get(id)?.p ?? Promise.resolve();
    },
    flushPost,
  };
}

export const DEFAULT_ACP_MAX_DRAFT_STREAM_RETRIES = 3;

export interface AntigravityAcpResilienceTurnInputExt {
  readonly ephemeralAgentSystemOverlay?: string;
  readonly warmupProbePolicy?: AcpWarmupProbePolicy;
  readonly refusalRiskHint?: boolean;
}

export interface AntigravityAcpAdapterOptions extends AntigravityAcpDependencies {
  readonly resolveEphemeralAgentOverlay?: (input: CliTurnInput) => string | undefined;
  readonly resolveWarmupProbePolicy?: (input: CliTurnInput) => AcpWarmupProbePolicy | undefined;
  readonly maxDraftStreamRetries?: number;
  readonly recentRefusalTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Closes any currently open text/thinking block on the live Pi stream and swaps in a fresh
 * emitter so discarded uncommitted pure-text drafts never concatenate into retry output.
 */
export function discardNativeConsumerDraft<
  TModel,
  TEmitter extends { readonly partial: AssistantMessage },
>(
  consumer:
    | { readonly model: TModel; readonly stream: AssistantMessageEventStream; emitter: TEmitter }
    | undefined,
  eligible: boolean,
  makeEmitter: (stream: AssistantMessageEventStream, model: TModel) => TEmitter,
  onDiscarded?: () => void,
): boolean {
  if (!eligible || !consumer) return false;
  const oldPartial = consumer.emitter.partial;
  if (oldPartial.content.length === 0) return false;
  const lastIdx = oldPartial.content.length - 1;
  const lastBlock = oldPartial.content[lastIdx];
  if (lastBlock?.type === 'text') {
    consumer.stream.push({
      type: 'text_end',
      contentIndex: lastIdx,
      content: lastBlock.text,
      partial: oldPartial,
    });
  } else if (lastBlock?.type === 'thinking') {
    consumer.stream.push({
      type: 'thinking_end',
      contentIndex: lastIdx,
      content: lastBlock.thinking,
      partial: oldPartial,
    });
  }
  consumer.emitter = makeEmitter(consumer.stream, consumer.model);
  onDiscarded?.();
  return true;
}

export function buildNativeInterruptedPartial(params: {
  readonly content: readonly AssistantMessage['content'][number][];
  readonly taskId: string | undefined;
  readonly attemptId: string | undefined;
  readonly keyId: string;
  readonly modelId: string;
  readonly usage: import('@closure/shared-contracts').GenerationUsage | undefined;
  readonly stopReason: 'error' | 'aborted';
  readonly reportedModelIds: ReadonlySet<string>;
}) {
  let text = '';
  let reasoning = '';
  for (const part of params.content) {
    if (part.type === 'text') text += part.text;
    else if (part.type === 'thinking') reasoning += part.thinking;
  }
  if ((!text && !reasoning) || !params.taskId || !params.attemptId) return undefined;
  return {
    text,
    reasoning,
    modelRef: { keyId: params.keyId, modelId: params.modelId },
    taskId: params.taskId,
    attemptId: params.attemptId,
    usage: params.usage,
    stopReason: params.stopReason,
    ...(params.reportedModelIds.size
      ? {
          modelIdentity: {
            requestedModelId: params.modelId,
            reportedModelIds: [...params.reportedModelIds],
          },
        }
      : {}),
  };
}

export async function resolveAcpQualificationResult(params: {
  readonly executable: string;
  readonly probed: {
    readonly toolIsolation: CliTurnQualification['toolIsolation'];
    readonly executableVersion?: string;
  };
  readonly modelVision?: boolean;
  readonly capturedDigest?: string;
  readonly signal?: AbortSignal;
}): Promise<CliTurnQualification> {
  const binaryKeys: string[] = [];
  if (params.modelVision === true && params.probed.toolIsolation === 'verified') {
    const canonical = await fs.realpath(params.executable).catch(() => params.executable);
    if (params.capturedDigest !== undefined)
      binaryKeys.push(computeAcpBinaryKey(canonical, params.capturedDigest));
    const statId = await resolveExecutableIdentityKey(canonical, params.signal);
    if (statId !== undefined) binaryKeys.push(computeAcpBinaryKey(canonical, statId));
  }
  const ver =
    params.probed.executableVersion !== undefined
      ? { executableVersion: params.probed.executableVersion }
      : {};
  return {
    ...ACP_ADAPTER_CAPABILITIES,
    toolIsolation: params.probed.toolIsolation,
    ...ver,
    executableArtifacts: [params.executable],
    ...resolveImageCapabilities(params.modelVision, params.probed.toolIsolation, binaryKeys),
  };
}
