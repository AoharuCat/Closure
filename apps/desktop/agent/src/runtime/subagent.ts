import { createHash } from 'node:crypto';
import type { PermissionService } from './permission';
import { createChildSession } from './sessionTree';
import type { WorkflowRuntime } from './workflow';
import type { SessionState } from '../types';
import type { RunStateStore } from './runState';
import { getDefaultRunStateStore } from './runState';
import type { BgTaskOutcome } from './bgTasks';
import type { ModelRef } from '@closure/shared-contracts';
import { evictSession, registerSessionDeleteListener, updateStatus } from '../agent/session';
import { isAbortLikeError } from '../context/summarizer';
import {
  assertProjectPersistenceWritable,
  isProjectPersistenceSealed,
  withProjectPersistenceAdmission,
} from '../agent/sessionTranscriptSink';

export interface SubagentDispatchInput {
  parentSessionId: string;
  role: string;
  prompt: string;
  /**
   * Optional task-specific fingerprint mixed into the sync retry receipt key without mutating
   * `prompt` (used by `runAgentWithExplicitSystem`, which keeps `prompt: ''` so first attempts
   * do not inject synthetic suffix text while still isolating distinct tasks of the same role).
   */
  retryKeySalt?: string;
  /**
   * 9.8 W2：complete 可附加 `resolvedModelRef`（modelOverride 池随机 pick 的实收 ref）——
   * additive optional，同步 dispatch 原样透传到 SubagentResult（bg 车道 outcome 不承载）。
   */
  complete: (context: {
    session: SessionState;
    permission: PermissionService;
    prompt: string;
    role: string;
  }) => Promise<{ content: string; resolvedModelRef?: ModelRef }>;
}

export interface SubagentResult {
  childSessionId: string;
  role: string;
  content: string;
  status: 'completed';
  /** 9.8 W2：modelOverride（pool:<名>/显式 ref）实收 ref——缺省不落键（二态展开纪律）。 */
  resolvedModelRef?: ModelRef;
}

export interface SubagentDispatchOutput {
  session: SessionState;
  permission: PermissionService;
  result: SubagentResult;
}

export interface SubagentDispatchBackgroundInput {
  parentSessionId: string;
  role: string;
  prompt: string;
  /** 独立取消信号（BgTaskRegistry 持有的 controller；非 leader turn ctx.abort——见上 🔑）。 */
  signal: AbortSignal;
  complete: (context: {
    session: SessionState;
    permission: PermissionService;
    prompt: string;
    role: string;
    /** runState.beginRun 返回的运行信号——runLoop 必须用它（store 链 abort-run 通道可达）。 */
    signal: AbortSignal;
  }) => Promise<{ content: string }>;
}

/** 后台子 run 终态（outcome 承诺永不 reject——错误/取消都折进 status，与 BgTaskOutcome 对齐）。 */
export type SubagentBackgroundOutcome = BgTaskOutcome;

export interface SubagentBackgroundHandle {
  session: SessionState;
  permission: PermissionService;
  childSessionId: string;
  /** 子 run 终态 promise（resolved with outcome，永不 reject）。 */
  outcome: Promise<SubagentBackgroundOutcome>;
}

export interface SubagentResumeBackgroundInput {
  childSession: SessionState;
  parentSession?: SessionState;
  role: string;
  prompt: string;
  signal: AbortSignal;
  complete: (context: {
    session: SessionState;
    permission: PermissionService;
    prompt: string;
    role: string;
    signal: AbortSignal;
  }) => Promise<{ content: string }>;
}

export interface SubagentRuntime {
  dispatch(input: SubagentDispatchInput): Promise<SubagentDispatchOutput>;
  /** 后台派发（additive，design §1.2）：同步返 handle，子 run 不阻塞调用方、完成不 evict。 */
  dispatchBackground(input: SubagentDispatchBackgroundInput): SubagentBackgroundHandle;
  /** 后台任务断点续跑：复用原 childSession 及其已落盘消息历史继续执行剩余回合。 */
  resumeBackground(input: SubagentResumeBackgroundInput): SubagentBackgroundHandle;
}

export interface SubagentRuntimeOptions {
  runtime: WorkflowRuntime;
  narrowPermission: (parentSession: SessionState) => PermissionService;
  /**
   * 子 run 生命周期 store（D2：beginRun/completeRun 走 child 自身 sessionId）。缺省
   * getDefaultRunStateStore()——既有测试构造（不传）零回归。
   */
  runState?: RunStateStore;
}

// 单源复用 context/summarizer.ts 的 isAbortLikeError（同步覆盖 DOMException(AbortError) 与
// 普通 Error 子类 name==='AbortError'，如 CodexCancellationError / createCliAbortError / ChainAbortedError）。
function isAbortError(error: unknown): boolean {
  return isAbortLikeError(error);
}

interface RetainedSyncSubagentAttempt {
  parentSessionId: string;
  childSessionId: string;
  role: string;
  receiptSummary: string;
  failedAt: number;
}

export const SYNC_RECEIPT_RETENTION_TTL_MS = 30 * 60 * 1000;
export const SYNC_RECEIPT_MAX_ENTRIES = 64;
const SYNC_RECEIPT_MAX_CHARS = 12_000;

type RetainedSyncReceiptMap = Map<string, RetainedSyncSubagentAttempt>;
const sessionReceiptStores = new Map<string, Set<RetainedSyncReceiptMap>>();
let sessionDeleteCleanupRegistered = false;

function ensureSessionDeleteCleanupRegistered(): void {
  if (sessionDeleteCleanupRegistered) return;
  if (typeof registerSessionDeleteListener === 'function') {
    registerSessionDeleteListener(clearRetainedSyncReceiptsForSession);
    sessionDeleteCleanupRegistered = true;
  }
}

function normalizePromptForSyncReceiptKey(prompt: string): string {
  return prompt.replace(/\r\n/g, '\n').trim();
}

export function buildSyncReceiptRetryKey(
  parentSessionId: string,
  role: string,
  prompt: string,
): string {
  const promptHash = createHash('sha256')
    .update(normalizePromptForSyncReceiptKey(prompt), 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `${parentSessionId}::${role}::${promptHash}`;
}

function unregisterStoreIfSessionEmpty(
  store: RetainedSyncReceiptMap,
  parentSessionId: string,
): void {
  for (const entry of store.values()) {
    if (entry.parentSessionId === parentSessionId) return;
  }
  const stores = sessionReceiptStores.get(parentSessionId);
  if (!stores) return;
  stores.delete(store);
  if (stores.size === 0) {
    sessionReceiptStores.delete(parentSessionId);
  }
}

function deleteRetainedSyncReceipt(store: RetainedSyncReceiptMap, key: string): void {
  const existing = store.get(key);
  if (!existing) return;
  store.delete(key);
  unregisterStoreIfSessionEmpty(store, existing.parentSessionId);
}

function pruneExpiredSyncReceipts(store: RetainedSyncReceiptMap, now: number): void {
  for (const [key, entry] of store) {
    if (now - entry.failedAt > SYNC_RECEIPT_RETENTION_TTL_MS) {
      deleteRetainedSyncReceipt(store, key);
    }
  }
}

function takeRetainedSyncReceipt(
  store: RetainedSyncReceiptMap,
  key: string,
  now: number,
): RetainedSyncSubagentAttempt | undefined {
  pruneExpiredSyncReceipts(store, now);
  const existing = store.get(key);
  if (!existing) return undefined;
  // One-time consumption: delete immediately so concurrent or subsequent dispatches never reuse it.
  deleteRetainedSyncReceipt(store, key);
  if (now - existing.failedAt > SYNC_RECEIPT_RETENTION_TTL_MS) return undefined;
  return existing;
}

function saveRetainedSyncReceipt(
  store: RetainedSyncReceiptMap,
  key: string,
  entry: RetainedSyncSubagentAttempt,
  now: number,
): void {
  pruneExpiredSyncReceipts(store, now);
  if (store.has(key)) {
    deleteRetainedSyncReceipt(store, key);
  }
  while (store.size >= SYNC_RECEIPT_MAX_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    deleteRetainedSyncReceipt(store, oldestKey);
  }
  store.set(key, entry);
  let stores = sessionReceiptStores.get(entry.parentSessionId);
  if (!stores) {
    stores = new Set<RetainedSyncReceiptMap>();
    sessionReceiptStores.set(entry.parentSessionId, stores);
  }
  stores.add(store);
  ensureSessionDeleteCleanupRegistered();
}

/** Clear all retained sync subagent retry receipts owned by `sessionId` (e.g. on session delete). */
export function clearRetainedSyncReceiptsForSession(sessionId: string): number {
  const stores = sessionReceiptStores.get(sessionId);
  if (!stores) return 0;
  let removed = 0;
  for (const store of stores) {
    for (const [key, entry] of store) {
      if (entry.parentSessionId === sessionId) {
        store.delete(key);
        removed += 1;
      }
    }
  }
  sessionReceiptStores.delete(sessionId);
  return removed;
}

export function buildSyncToolReceiptDigest(
  session: SessionState,
  maxChars: number = SYNC_RECEIPT_MAX_CHARS,
): string | undefined {
  const lines: string[] = [];
  for (const msg of session.messages) {
    if (msg.role === 'tool' && msg.toolResults && msg.toolResults.length > 0) {
      for (const tr of msg.toolResults) {
        const snippet = (tr.output ?? '').slice(0, 1500);
        lines.push(`- [${tr.toolName}] ${snippet}${tr.output.length > 1500 ? '…' : ''}`);
      }
    } else if (
      msg.role === 'assistant' &&
      msg.content.trim().length > 0 &&
      msg.kind !== 'aborted_partial'
    ) {
      lines.push(`- [assistant_progress] ${msg.content.trim().slice(0, 800)}`);
    }
  }
  if (lines.length === 0) return undefined;
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;

  // Tail-keep: preserve the most recent steps closest to failure so retries never lose the latest receipts.
  const NOTICE_RESERVE = 72;
  const effectiveBudget = Math.max(128, maxChars - NOTICE_RESERVE);
  const keptReversed: string[] = [];
  let usedChars = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const sep = keptReversed.length > 0 ? 1 : 0;
    if (usedChars + sep + line.length <= effectiveBudget) {
      keptReversed.push(line);
      usedChars += sep + line.length;
    } else if (keptReversed.length === 0) {
      keptReversed.push(line.slice(-effectiveBudget));
      usedChars = effectiveBudget;
      break;
    } else {
      break;
    }
  }
  const omittedCount = Math.max(0, lines.length - keptReversed.length);
  const kept = keptReversed.reverse();
  if (omittedCount === 0) return kept.join('\n').slice(-maxChars);
  const header = `[... ${omittedCount} earlier step(s) omitted; showing latest receipts ...]`;
  const combined = `${header}\n${kept.join('\n')}`;
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
}

export function createSubagentRuntime(options: SubagentRuntimeOptions): SubagentRuntime {
  const retainedSyncReceipts: RetainedSyncReceiptMap = new Map<
    string,
    RetainedSyncSubagentAttempt
  >();

  return {
    async dispatch(input) {
      const parentSession = options.runtime.getSession(input.parentSessionId);
      if (!parentSession) {
        throw new Error(`session "${input.parentSessionId}" not found`);
      }

      const keyPayload =
        input.retryKeySalt !== undefined
          ? `${input.prompt}\u0000${input.retryKeySalt}`
          : input.prompt;
      const retryKey = buildSyncReceiptRetryKey(parentSession.id, input.role, keyPayload);
      const priorAttempt = takeRetainedSyncReceipt(retainedSyncReceipts, retryKey, Date.now());
      let effectivePrompt = input.prompt;
      if (priorAttempt) {
        effectivePrompt = `${input.prompt}\n\n<recovered_prior_tool_receipts childSessionId="${priorAttempt.childSessionId}">\n上一轮同角色子代理因网络或超时未完成，以下是已落盘的工具执行回执，请直接复用已有结论继续推进，避免重复调用相同工具：\n${priorAttempt.receiptSummary}\n</recovered_prior_tool_receipts>`;
      }

      const childSession = createChildSession({
        parentId: parentSession.id,
        agentName: input.role,
      });

      const permission = options.narrowPermission(parentSession);
      let completed: { content: string; resolvedModelRef?: ModelRef };
      try {
        completed = await input.complete({
          session: childSession,
          permission,
          prompt: effectivePrompt,
          role: input.role,
        });
        deleteRetainedSyncReceipt(retainedSyncReceipts, retryKey);
      } catch (err) {
        if (!isAbortError(err)) {
          const receiptSummary = buildSyncToolReceiptDigest(childSession);
          if (receiptSummary) {
            const now = Date.now();
            saveRetainedSyncReceipt(
              retainedSyncReceipts,
              retryKey,
              {
                parentSessionId: parentSession.id,
                childSessionId: childSession.id,
                role: input.role,
                receiptSummary,
                failedAt: now,
              },
              now,
            );
          }
        }
        throw err;
      } finally {
        evictSession(childSession.id);
      }

      return {
        session: childSession,
        permission,
        result: {
          childSessionId: childSession.id,
          role: input.role,
          content: completed.content,
          status: 'completed',
          ...(completed.resolvedModelRef ? { resolvedModelRef: completed.resolvedModelRef } : {}),
        },
      };
    },

    dispatchBackground(input) {
      const parentSession = options.runtime.getSession(input.parentSessionId);
      if (!parentSession) {
        throw new Error(`session "${input.parentSessionId}" not found`);
      }
      // Starting a new child is distinct from settling a child accepted before the seal.
      if (isProjectPersistenceSealed(parentSession.projectPath))
        throw new Error('project-restore-in-progress');
      assertProjectPersistenceWritable(parentSession.projectPath);

      const childSession = createChildSession({
        parentId: parentSession.id,
        agentName: input.role,
      });

      const permission = options.narrowPermission(parentSession);
      const runState = options.runState ?? getDefaultRunStateStore();
      // D2：子 run 走自身 sessionId 生命周期。beginRun 把 caller 的独立信号链入 store controller
      // （外部 abort → store 跟随），runLoop 用 store 返回信号（store.abortRun 亦可独立停）。
      // beginRun 冲突不可能：新 child session id 唯一（design §1.2）。
      const runAbortSignal = runState.beginRun(childSession.id, input.signal);
      // session 级 status 置 running：LRU「running 永不淘汰」护住后台子会话内存驻留 + 会话元数据如实。
      updateStatus(childSession.id, 'running');

      const outcome = withProjectPersistenceAdmission(
        parentSession.projectPath,
        async (): Promise<SubagentBackgroundOutcome> => {
          try {
            const completed = await input.complete({
              session: childSession,
              permission,
              prompt: input.prompt,
              role: input.role,
              signal: runAbortSignal,
            });
            runState.completeRun(childSession.id);
            updateStatus(childSession.id, 'completed');
            return { status: 'completed', content: completed.content };
          } catch (err) {
            if (isAbortError(err)) {
              runState.markAborted(childSession.id);
              updateStatus(childSession.id, 'aborted');
              return { status: 'aborted' };
            }
            const message = err instanceof Error ? err.message : String(err);
            runState.failRun(childSession.id, message);
            updateStatus(childSession.id, 'error', message);
            return { status: 'failed', error: message };
          }
        },
      );

      return {
        session: childSession,
        permission,
        childSessionId: childSession.id,
        outcome,
      };
    },

    resumeBackground(input) {
      const { childSession } = input;
      if (isProjectPersistenceSealed(childSession.projectPath)) {
        throw new Error('project-restore-in-progress');
      }
      assertProjectPersistenceWritable(childSession.projectPath);

      const permissionBasis = input.parentSession ?? childSession;
      const permission = options.narrowPermission(permissionBasis);
      const runState = options.runState ?? getDefaultRunStateStore();
      const runAbortSignal = runState.beginRun(childSession.id, input.signal);
      updateStatus(childSession.id, 'running');

      const outcome = withProjectPersistenceAdmission(
        childSession.projectPath,
        async (): Promise<SubagentBackgroundOutcome> => {
          try {
            const completed = await input.complete({
              session: childSession,
              permission,
              prompt: input.prompt,
              role: input.role,
              signal: runAbortSignal,
            });
            runState.completeRun(childSession.id);
            updateStatus(childSession.id, 'completed');
            return { status: 'completed', content: completed.content };
          } catch (err) {
            if (isAbortError(err)) {
              runState.markAborted(childSession.id);
              updateStatus(childSession.id, 'aborted');
              return { status: 'aborted' };
            }
            const message = err instanceof Error ? err.message : String(err);
            runState.failRun(childSession.id, message);
            updateStatus(childSession.id, 'error', message);
            return { status: 'failed', error: message };
          }
        },
      );

      return {
        session: childSession,
        permission,
        childSessionId: childSession.id,
        outcome,
      };
    },
  };
}
