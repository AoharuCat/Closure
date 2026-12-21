import type { ContentBlock, PromptResponse, StopReason } from '@agentclientprotocol/sdk/unstable';
import type { CliAssistantBatch, CliToolReply, GenerationUsage } from '@closure/shared-contracts';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import {
  ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES,
  AntigravityAcpInputTransferError,
  finalizeAcpSeedRoundBlocks,
} from './antigravityAcpSeedReplay';
import { defuseSlashCommands } from './antigravityAcpOutputFilter';
import { isAcpSeedUpstreamOverflowError } from './antigravityAcpHangGuards';
export {
  AntigravityAcpRefusalError,
  AntigravityAcpWarmupRefusedError,
  DEFAULT_ACP_WARMUP_PROMPTS,
  isAcpRefusalResponseText,
  isThoughtLevelDowngradeTrigger,
  resolveLowerThoughtLevelModelId,
  type AcpWarmupProbePolicy,
  type AcpWarmupRefusalReason,
} from './antigravityAcpSilentPatterns';
import {
  AntigravityAcpWarmupRefusedError,
  DEFAULT_ACP_WARMUP_PROMPTS,
  isAcpRefusalResponseText,
  mapWarmupProbeFailure,
  type AcpWarmupProbePolicy,
} from './antigravityAcpSilentPatterns';

export const DEFAULT_ACP_PRE_TEXT_IDLE_TIMEOUT_MS = 180_000;
export const DEFAULT_ACP_POST_REASONING_IDLE_TIMEOUT_MS = 360_000;
export const MAX_ACP_POST_REASONING_IDLE_TIMEOUT_MS = 900_000;
export const DEFAULT_ACP_POST_TEXT_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_ACP_TERMINAL_PARK_TIMEOUT_MS = 4_500;
export const ACP_TERMINAL_TOOL_ACK_TEXT =
  'Delivered to author. Stop now without calling additional tools.';
const ACP_TERMINAL_PARK_ACK_SYMBOL = Symbol('closure.cli.acp-terminal-park-ack');
export const ACP_GRACEFUL_TERMINAL_PARK_SYMBOL = Symbol.for(
  'closure.cli.acp-graceful-terminal-park',
);
export function createAcpTerminalParkAckReply(): { readonly ok: true; readonly output: string } {
  const reply = { ok: true as const, output: ACP_TERMINAL_TOOL_ACK_TEXT };
  Object.defineProperty(reply, ACP_TERMINAL_PARK_ACK_SYMBOL, { value: true, enumerable: false });
  return reply;
}
export const isAcpTerminalParkAckReply = (reply: unknown): boolean =>
  typeof reply === 'object' &&
  reply !== null &&
  Reflect.get(reply, ACP_TERMINAL_PARK_ACK_SYMBOL) === true;
export interface AcpGracefulTerminalParkController {
  armTerminalPark(sessionId: string): { readonly armed: boolean; readonly timeoutMs: number };
}
export class AntigravityAcpTerminalParkTimeoutError extends Error {
  readonly code = 'cli-acp-terminal-park-timeout';
  constructor(readonly timeoutMs: number) {
    super(`cli-acp-terminal-park-timeout:${timeoutMs}ms`);
    this.name = 'AntigravityAcpTerminalParkTimeoutError';
  }
}
export function isAcpTerminalParkError(error: unknown): boolean {
  return (
    error instanceof AntigravityAcpTerminalParkTimeoutError ||
    (error instanceof Error &&
      (error.message === 'cli-acp-after-terminal-park' ||
        error.message === 'cli-acp-terminal-park-error-reply'))
  );
}
export const ACP_HUMAN_WAIT_YIELD_ABORT_CODE = 'cli-acp-yielded-for-human-wait';
export const ACP_HUMAN_WAIT_YIELD_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ask_author',
  'workbench_request_execution',
  'workbench_plan_discussion',
  'write_chapter',
]);
export class AntigravityAcpHumanWaitYieldAbortError extends Error {
  readonly code = ACP_HUMAN_WAIT_YIELD_ABORT_CODE;
  constructor() {
    super(ACP_HUMAN_WAIT_YIELD_ABORT_CODE);
    this.name = 'AntigravityAcpHumanWaitYieldAbortError';
  }
}
export function isAcpHumanWaitYieldAbortError(error: unknown): boolean {
  return (
    error instanceof AntigravityAcpHumanWaitYieldAbortError ||
    (error instanceof Error && error.message === ACP_HUMAN_WAIT_YIELD_ABORT_CODE)
  );
}
export interface AntigravityAcpHumanWaitYieldInfo {
  readonly batch: CliAssistantBatch;
  readonly repliesPromise: Promise<readonly CliToolReply[]>;
  readonly toolNames: readonly string[];
}
export type AcpStreamIdleTimeoutPhase = 'pre-text' | 'post-reasoning-pre-text' | 'post-text';
export interface AcpStreamIdleTimeoutEvent {
  readonly phase: AcpStreamIdleTimeoutPhase;
  readonly timeoutMs: number;
  readonly hadText: boolean;
  readonly hadReasoning: boolean;
  readonly hadToolCall: boolean;
  readonly consecutiveMcpValidationFailures: number;
  readonly lastValidationFailureTool?: string;
}
export class AntigravityAcpStreamIdleTimeoutError extends Error {
  readonly code = 'cli-acp-stream-idle-timeout';
  readonly retryable: boolean;
  constructor(
    readonly phase: AcpStreamIdleTimeoutPhase,
    readonly timeoutMs: number,
    readonly consecutiveMcpValidationFailures = 0,
    readonly lastValidationFailureTool?: string,
    readonly hadToolCall = false,
  ) {
    super(`cli-acp-stream-idle-timeout:${phase}:${timeoutMs}ms`);
    this.name = 'AntigravityAcpStreamIdleTimeoutError';
    this.retryable = !hadToolCall;
  }
}
export class AntigravityAcpStopError extends Error {
  constructor(readonly stopReason: Exclude<StopReason, 'end_turn'>) {
    super(`acp-spike-stopped:${stopReason}`);
    this.name = stopReason === 'cancelled' ? 'AbortError' : 'AntigravityAcpStopError';
  }
}
export class AntigravityAcpContextResetError extends Error {
  readonly code = 'cli-acp-native-compaction-required';
  constructor(readonly boundary: 'provider-compaction' | 'occupancy-shrink') {
    super('cli-acp-native-compaction-required');
    this.name = 'AntigravityAcpContextResetError';
  }
}
export function resolveIdleTimeoutMs(
  explicit: number | undefined,
  envKey: string,
  fallback: number,
) {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0)
    return Math.floor(explicit);
  const parsed = Number(process.env[envKey]?.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
export function resolvePostReasoningIdleTimeoutMs(
  explicit: number | undefined,
  preTextMs: number,
  explicitPre = false,
): number {
  const fb = explicitPre ? preTextMs : DEFAULT_ACP_POST_REASONING_IDLE_TIMEOUT_MS;
  const raw = resolveIdleTimeoutMs(explicit, 'CLOSURE_ACP_POST_REASONING_IDLE_TIMEOUT_MS', fb);
  return Math.min(
    Math.max(raw, preTextMs),
    Math.max(preTextMs, MAX_ACP_POST_REASONING_IDLE_TIMEOUT_MS),
  );
}
const IMAGE_ARTIFACT_NESTED_KEYS =
  'screenshots,frames,overview,snapshot,webSnapshot,mediaObservation,artifacts,observation'.split(
    ',',
  );
function collectImageArtifactPaths(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 5 || out.size >= 16 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectImageArtifactPaths(item, out, depth + 1);
      if (out.size >= 16) break;
    }
    return;
  }
  if (typeof value !== 'object') return;
  const rec = value as Record<string, unknown>;
  for (const key of ['imagePath', 'screenshotPath', 'artifactPath'] as const) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) out.add(v.trim());
  }
  if (
    typeof rec.path === 'string' &&
    rec.path.trim() &&
    (typeof rec.mimeType === 'string' || /\.(png|jpe?g|webp|gif|bmp)$/i.test(rec.path))
  )
    out.add(rec.path.trim());
  for (const nestedKey of IMAGE_ARTIFACT_NESTED_KEYS) {
    if (nestedKey in rec) collectImageArtifactPaths(rec[nestedKey], out, depth + 1);
  }
}
export function extractToolImagePathsForAcp(
  metadata: Record<string, unknown> | undefined,
  output: string,
): string[] {
  const paths = new Set<string>();
  if (metadata) collectImageArtifactPaths(metadata, paths);
  if (paths.size === 0 && output.trim().startsWith('{')) {
    try {
      collectImageArtifactPaths(JSON.parse(output), paths);
    } catch {}
  }
  return [...paths];
}

const ACP_USAGE_FIELDS: ReadonlyArray<
  readonly [keyof NonNullable<PromptResponse['usage']>, keyof GenerationUsage]
> = [
  ['inputTokens', 'promptTokens'],
  ['outputTokens', 'completionTokens'],
  ['totalTokens', 'totalTokens'],
  ['thoughtTokens', 'thinkingTokens'],
  ['cachedReadTokens', 'cacheReadTokens'],
  ['cachedWriteTokens', 'cacheWriteTokens'],
];

export function parseAcpPromptUsage(raw: PromptResponse['usage']): GenerationUsage | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('cli-acp-usage-invalid');
  const usage: Partial<Record<keyof GenerationUsage, number>> = {};
  let hasAny = false;
  for (const [srcKey, dstKey] of ACP_USAGE_FIELDS) {
    const value = raw[srcKey];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new Error('cli-acp-usage-invalid');
    usage[dstKey] = value;
    hasAny = true;
  }
  return hasAny ? (usage as GenerationUsage) : undefined;
}

export function addAcpUsage(
  left: GenerationUsage | undefined,
  right: GenerationUsage | undefined,
): GenerationUsage | undefined {
  if (!left) return right;
  if (!right) return left;
  const merged: Partial<Record<keyof GenerationUsage, number>> = { ...left };
  for (const [key, value] of Object.entries(right) as Array<
    [keyof GenerationUsage, number | undefined]
  >) {
    if (value !== undefined) merged[key] = (merged[key] ?? 0) + value;
  }
  return merged as GenerationUsage;
}

export async function readCommittedAcpTerminalReplies(input: {
  readonly toolCalls: readonly { readonly id: string }[];
  readonly replies: ReadonlyMap<string, CliToolReply>;
  readonly readReceipts?: () => Promise<readonly { readonly message: ToolResultMessage }[]>;
}): Promise<readonly CliToolReply[] | undefined> {
  if (input.readReceipts) {
    try {
      const finalized = await input.readReceipts();
      if (
        finalized.length !== input.toolCalls.length ||
        new Set(finalized.map((r) => r.message.toolCallId)).size !== input.toolCalls.length
      )
        return undefined;
      const byId = new Map<string, CliToolReply>();
      for (const { message } of finalized) {
        if (message.isError === true || message.content.some((p) => p.type === 'image'))
          return undefined;
        byId.set(message.toolCallId, {
          id: message.toolCallId,
          output: message.content.map((p) => (p.type === 'text' ? p.text : '')).join(''),
          isError: false,
          ...(message.details &&
          typeof message.details === 'object' &&
          !Array.isArray(message.details)
            ? { metadata: message.details as Record<string, unknown> }
            : {}),
        });
      }
      const ordered = input.toolCalls.map((c) => byId.get(c.id));
      return ordered.some((r) => r === undefined)
        ? undefined
        : (ordered as readonly CliToolReply[]);
    } catch {
      return undefined;
    }
  }
  if (input.toolCalls.some((c) => !input.replies.has(c.id))) return undefined;
  const ordered = input.toolCalls.map((c) => input.replies.get(c.id)!);
  return ordered.some((r) => r.isError || r.parts?.some((p) => p.type === 'image'))
    ? undefined
    : ordered;
}
export async function waitForAcpTerminalParkCompletion(
  running: Promise<void> | undefined,
  stopSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  if (!running || stopSignal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStop: (() => void) | undefined;
  try {
    await Promise.race([
      running,
      new Promise<void>((resolve) => {
        if (stopSignal) {
          onStop = resolve;
          stopSignal.addEventListener('abort', onStop, { once: true });
        }
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (stopSignal && onStop) stopSignal.removeEventListener('abort', onStop);
  }
}
export async function prepareAcpGracefulTerminalPark(input: {
  readonly adapter: unknown;
  readonly sessionId: string;
  readonly toolCalls: readonly { readonly id: string }[];
  readonly replies: ReadonlyMap<string, CliToolReply>;
  readonly readReceipts?: () => Promise<readonly { readonly message: ToolResultMessage }[]>;
  readonly canStillArm: () => boolean;
}): Promise<{ readonly replies: readonly CliToolReply[]; readonly timeoutMs: number } | undefined> {
  const controller = (
    input.adapter as
      | { readonly [ACP_GRACEFUL_TERMINAL_PARK_SYMBOL]?: AcpGracefulTerminalParkController }
      | undefined
  )?.[ACP_GRACEFUL_TERMINAL_PARK_SYMBOL];
  if (!controller) return undefined;
  const replies = await readCommittedAcpTerminalReplies(input);
  if (!replies || !input.canStillArm()) return undefined;
  const armed = controller.armTerminalPark(input.sessionId);
  return armed.armed ? { replies, timeoutMs: armed.timeoutMs } : undefined;
}
export function degradeAcpToolImagesForReply(name: string, reply: CliToolReply) {
  const imageParts = reply.parts?.filter((part) => part.type === 'image') ?? [];
  const nonImageParts = reply.parts?.filter((part) => part.type !== 'image');
  let output = reply.output;
  let metadata = reply.metadata;
  if (imageParts.length > 0) {
    const mimeTypes = [...new Set(imageParts.map((part) => part.mimeType).filter(Boolean))];
    const artifactPaths = extractToolImagePathsForAcp(reply.metadata, reply.output);
    const pathHint =
      artifactPaths.length > 0 ? `；落盘路径：${artifactPaths.slice(0, 8).join(', ')}` : '';
    const notice = `[ACP 多模态降级提示：工具 ${name} 返回了 ${imageParts.length} 张图片（${mimeTypes.join(', ') || 'image'}），AGY ACP 工具回执通道暂不直传二进制图片块，已安全降级为纯文本结果${pathHint}。如需解读图片视觉内容，请改用 analyze_image 工具并传入对应落盘路径。]`;
    output = output ? `${output}\n\n${notice}` : notice;
    metadata = {
      ...(reply.metadata ?? {}),
      acpDegradedToolImages: { count: imageParts.length, mimeTypes, paths: artifactPaths },
    };
  }
  return { output, metadata, nonImageParts };
}
type SilentPromptResult = { readonly response: PromptResponse } | { readonly error: unknown };
type SilentRoundBase = {
  readonly currentSlashCommands: () => Iterable<string>;
  readonly assertContinuation: () => Promise<void>;
  readonly wait: <T>(work: Promise<T>) => Promise<T>;
  readonly sendPrompt: (blocks: ContentBlock[]) => Promise<SilentPromptResult>;
  readonly getFailure: () => unknown;
  readonly resetRoundState: () => void;
};
async function runSilentAcpRound(
  p: Pick<SilentRoundBase, 'assertContinuation' | 'wait' | 'sendPrompt' | 'getFailure'> & {
    readonly blocks: ContentBlock[];
    readonly setActive: (active: boolean) => void;
    readonly mapError: (error: unknown) => unknown;
    readonly closedErrorCode: string;
  },
): Promise<PromptResponse> {
  await p.assertContinuation();
  p.setActive(true);
  let terminal: SilentPromptResult;
  try {
    terminal = await p.wait(p.sendPrompt(p.blocks));
  } catch (error) {
    throw p.mapError(error);
  } finally {
    p.setActive(false);
  }
  const failure = p.getFailure();
  if (failure !== undefined) throw p.mapError(failure);
  if ('error' in terminal) {
    const mapped = p.mapError(terminal.error);
    throw mapped instanceof Error ? mapped : new Error(String(mapped ?? p.closedErrorCode));
  }
  if (terminal.response.stopReason !== 'end_turn') {
    const mapped = p.mapError(new AntigravityAcpStopError(terminal.response.stopReason));
    throw mapped instanceof Error ? mapped : new Error(String(mapped));
  }
  return terminal.response;
}
export async function runAcpChunkedSeedRounds(
  params: SilentRoundBase & {
    readonly seedRounds: readonly (readonly string[])[];
    readonly maxSeedChunkBytes: number | undefined;
    readonly seedReplayBytes: number;
    readonly inputSignal: AbortSignal;
    readonly setSeedActive: (active: boolean) => void;
    readonly onSeedUsage: (usage: GenerationUsage) => void;
  },
): Promise<GenerationUsage | undefined> {
  const maxChunkBytes = params.maxSeedChunkBytes ?? ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES;
  let accumulated: GenerationUsage | undefined;
  const mapError = (e: unknown) =>
    isAcpSeedUpstreamOverflowError(e)
      ? new AntigravityAcpInputTransferError(params.seedReplayBytes)
      : e;
  for (const seedSegments of params.seedRounds) {
    const blocks = finalizeAcpSeedRoundBlocks(
      seedSegments,
      params.currentSlashCommands(),
      maxChunkBytes,
    );
    const res = await runSilentAcpRound({
      ...params,
      blocks,
      setActive: params.setSeedActive,
      mapError,
      closedErrorCode: 'cli-acp-seed-round-closed',
    });
    const seedUsage = parseAcpPromptUsage(res.usage);
    if (seedUsage) {
      accumulated = addAcpUsage(accumulated, seedUsage);
      if (accumulated) params.onSeedUsage(accumulated);
    }
    params.resetRoundState();
  }
  return accumulated;
}
export async function runAcpWarmupProbeRounds(
  params: SilentRoundBase & {
    readonly policy: AcpWarmupProbePolicy;
    readonly setWarmupActive: (active: boolean) => void;
    readonly flushAndConsumeWarmupText: () => {
      readonly text: string;
      readonly hadReasoning: boolean;
      readonly invalidOutputSeen: boolean;
      readonly modelUnavailableSeen: boolean;
    };
    readonly onWarmupUsage: (usage: GenerationUsage, round: number) => void;
  },
): Promise<GenerationUsage | undefined> {
  if (!params.policy.enabled) return undefined;
  const prompts = (
    params.policy.prompts?.length ? params.policy.prompts : DEFAULT_ACP_WARMUP_PROMPTS
  ).slice(0, params.policy.rounds === 2 ? 2 : 1);
  let accumulated: GenerationUsage | undefined;
  let round = 0;
  for (const rawPrompt of prompts) {
    round += 1;
    const text = defuseSlashCommands(rawPrompt, params.currentSlashCommands());
    const res = await runSilentAcpRound({
      ...params,
      blocks: [{ type: 'text', text }],
      setActive: params.setWarmupActive,
      mapError: mapWarmupProbeFailure,
      closedErrorCode: 'cli-acp-warmup-round-closed',
    });
    const warmupUsage = parseAcpPromptUsage(res.usage);
    if (warmupUsage) {
      accumulated = addAcpUsage(accumulated, warmupUsage);
      params.onWarmupUsage(warmupUsage, round);
    }
    const p = params.flushAndConsumeWarmupText();
    if (p.modelUnavailableSeen) throw new AntigravityAcpWarmupRefusedError('model-unavailable');
    if (isAcpRefusalResponseText(p.text))
      throw new AntigravityAcpWarmupRefusedError('refusal-text');
    if (p.text.trim().length === 0 && (p.hadReasoning || p.invalidOutputSeen))
      throw new AntigravityAcpWarmupRefusedError('empty-degenerated');
    params.resetRoundState();
  }
  return accumulated;
}
export async function runAcpTerminalParkClose(params: {
  readonly eligible: boolean;
  readonly adapter?: { cancel?: (sessionId: string, reason: string) => Promise<void> | void };
  readonly sessionId: string;
  readonly pending?: {
    readonly batch: { readonly toolCalls: readonly { readonly id: string }[] };
    readonly replies: ReadonlyMap<string, CliToolReply>;
    readonly resolve: (replies: readonly CliToolReply[]) => void;
  };
  readonly readReceipts?: () => Promise<readonly { readonly message: ToolResultMessage }[]>;
  readonly canStillArm: () => boolean;
  readonly markClosing: () => void;
  readonly onArmed: () => void;
  readonly running: Promise<void> | undefined;
  readonly inputSignal: AbortSignal;
  readonly isParked: () => boolean;
  readonly abortController: AbortController;
}): Promise<boolean> {
  const park =
    params.eligible && params.pending
      ? await prepareAcpGracefulTerminalPark({
          ...params,
          adapter: params.adapter,
          toolCalls: params.pending.batch.toolCalls,
          replies: params.pending.replies,
        })
      : undefined;
  params.markClosing();
  if (!park || !params.pending || !params.canStillArm()) return false;
  params.onArmed();
  params.pending.resolve(park.replies);
  await waitForAcpTerminalParkCompletion(params.running, params.inputSignal, park.timeoutMs + 500);
  if (!params.isParked()) {
    params.abortController.abort(new DOMException('native terminal park timed out', 'AbortError'));
    await params.adapter?.cancel?.(params.sessionId, 'native-terminal-committed');
  }
  return true;
}
