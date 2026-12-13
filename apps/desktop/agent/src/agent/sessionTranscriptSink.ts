import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
/**
 * SessionTranscriptSink — MR-1 单一 awaited 会话 transcript 权威（mr1-transcript，v2）。
 *
 * 依据：task research/durable-run-store.md「消息主源与 outbox」段 +
 * review/implementation-contract-freeze.md「单一消息 sink 与费用」段 +
 * review/integration-interface-corrections.md #2/#3（v2 follow-up）。
 *
 * 不变式：
 * - JSONL（`<projectPath>/.orison/sessions/<sessionId>.jsonl`）仍是消息真相源；outbox 只是
 *   投递暂存（注入式 source seam，agent 不 import shell——mirror setGenerateTextFn 注入先例）。
 * - 每个 (projectPath, sessionId) 进程内**共享单实例**（模块缓存，无淘汰——v2 去掉 LRU：
 *   淘汰会造成同文件双权威/陈旧 dedupe·配对状态）。所有 append / rewrite / delete 经它。
 *   调用方留存的旧引用与后续 get 得到的是同一对象；`dispose*` 显式终结实例（此后一切
 *   变更请求返回 `disposed` 拒绝，不能覆盖新生命周期）。
 * - 写即耐久：append = short-write 循环写满 + fsync，完成才返回/resolve。rewrite 经
 *   atomicWriteFileSync（tmp write+fsync → rename）。sidecar / 截尾 / marker 均 fsync。
 * - 尾部损坏（无 `\n` 残片 / 最后一条完整行解析失败）：残片原字节保存到 `<file>.corrupt[.N]`
 *   sidecar 后仅截除尾部（fd 截断 + fsync）；**中段坏行不动**。attach 只在读/修复**成功后**
 *   标记（I/O 失败 → attached 保持 false，下次操作重试修复）。
 * - tombstone（v2 持久化）：deleteTranscriptSync **先**耐久写 `<file>.deleted` marker 再
 *   unlink JSONL；每次 attach（含新进程冷启、dispose 后 re-get）强制执行 marker（fail-closed：
 *   marker 损坏同样按已删除处理；marker 在而 JSONL 也在 → 幂等补完 unlink）。pending outbox
 *   不得复活已删会话（drain 返回 `session-deleted`，行留 store）。`resetTranscriptSink`
 *   （createSession）是唯一显式新生命周期入口：删 marker、清 tombstone。
 * - dedupe（仅 outbox 投递路径开启）：messageId + canonical payload hash。同 id 同 payload →
 *   duplicate no-op + 补 ack；同 id 不同 payload → conflict，不覆盖不 ack。legacy 直写不去重。
 * - 配对（v2 occurrence FIFO）：assistant 的每条 toolCall 登记独立 pending occurrence
 *   （toolCallId + sourceMessageId）；tool result 按登记序（最老未决优先）消解同 callId 的
 *   occurrence——**provider call id 跨消息复用合法**（后一轮次复用已完成的 id 各自登记各自
 *   消解）。`duplicate-call` 仅指同一条消息内重复 call id。校验观测性、不阻断 append。
 * - outbox seam（v2 project-scoped）：listPending 入参携带 canonical project root；
 *   entry/ack 必填 projectPath。drain 逐行校验 identity（projectPath/sessionId/messageId）、
 *   形态与 sequence（整数 ≥0、本批不重复），mismatched/invalid 行**中止本轮**（不跳过、
 *   不 ack、不静默越进）——异项目行视为 scope 泄漏拒收。
 *
 * 宿主合同：同一项目的 agent 运行时单进程拥有 sink 权威；跨进程并发写同一 JSONL 不在合同内
 * （跨进程**读**正是持久 marker 保护的面）。
 *
 * 兼容性：appendMessageToFile / overwriteMessagesFile / deletePersistedSession（persistence.ts）
 * 已路由进本 sink，签名与同步可见性不变。行格式不变。marker（`<id>.jsonl.deleted`）对
 * listSessions 文件回退惰性（只认 .jsonl/.meta.json）。
 */
import {
  closeSync,
  existsSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { logger } from '../logger';
import type { SessionMessage } from '../types';

export interface ProjectPersistenceHold {
  drain(): Promise<void>;
  assertSealed(): void;
  release(): void;
}
interface ProjectPersistenceWork {
  readonly pending: Set<Promise<unknown>>;
  seal?: { readonly failures: unknown[] };
}
const projectPersistenceWork = new Map<string, ProjectPersistenceWork>();
const persistenceAdmission = new AsyncLocalStorage<{
  key: string;
  entry: ProjectPersistenceWork;
  active: boolean;
}>();
/** Physical aliases share one existing project resource boundary; an unavailable seal target refuses. */
export function projectPersistenceKey(projectPath: string, requireExisting = false): string {
  let resolved = path.resolve(projectPath);
  try {
    resolved = realpathSync.native(resolved);
  } catch (error) {
    if (requireExisting) throw error;
  }
  return foldPathForDenyOrKey(resolved);
}
export function isProjectPersistenceSealed(projectPath: string): boolean {
  return projectPersistenceWork.get(projectPersistenceKey(projectPath))?.seal !== undefined;
}
export function assertProjectPersistenceWritable(projectPath: string): void {
  const key = projectPersistenceKey(projectPath),
    entry = projectPersistenceWork.get(key),
    admitted = persistenceAdmission.getStore();
  if (entry?.seal && !(admitted?.active && admitted.key === key && admitted.entry === entry))
    throw new Error('project-restore-in-progress');
}
/** Resource admission only: the actual pre-seal run promise owns its final persistence, never a session id or serialized grant. */
export async function withProjectPersistenceAdmission<T>(
  projectPath: string,
  work: () => Promise<T>,
): Promise<T> {
  assertProjectPersistenceWritable(projectPath);
  const key = projectPersistenceKey(projectPath),
    entry = projectPersistenceWork.get(key) ?? { pending: new Set<Promise<unknown>>() };
  projectPersistenceWork.set(key, entry);
  const token = { key, entry, active: true };
  const result = persistenceAdmission.run(token, async () => {
    try {
      return await work();
    } finally {
      token.active = false;
    }
  });
  entry.pending.add(result);
  const clear = () => {
    entry.pending.delete(result);
    if (!entry.pending.size && !entry.seal) projectPersistenceWork.delete(key);
  };
  result.then(clear, (error) => {
    if (entry.seal) entry.seal.failures.push(error);
    clear();
  });
  return result;
}
export function sealProjectTranscriptResources(projectPath: string): ProjectPersistenceHold {
  const key = projectPersistenceKey(projectPath, true),
    entry = projectPersistenceWork.get(key) ?? { pending: new Set<Promise<unknown>>() };
  if (entry.seal) throw new Error('project-restore-busy');
  const seal = { failures: [] as unknown[] };
  entry.seal = seal;
  projectPersistenceWork.set(key, entry);
  const accepted = [...entry.pending];
  const assertSealed = () => {
    if (
      projectPersistenceWork.get(key) !== entry ||
      entry.seal !== seal ||
      projectPersistenceKey(projectPath, true) !== key
    )
      throw new Error('restore-persistence-owner-changed');
  };
  return {
    assertSealed,
    async drain() {
      assertSealed();
      await Promise.allSettled(accepted);
      // Only descendants of an actual still-live admitted run can join after the seal.
      while (entry.pending.size) await Promise.allSettled([...entry.pending]);
      if (seal.failures.length)
        throw new AggregateError(seal.failures, 'restore-persistence-drain-failed');
      const sinks = [...sinkCache.values()].filter((sink) => sink.matchesProject(key));
      const results = await Promise.allSettled(sinks.map((sink) => sink.flushForRestore()));
      const failed = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failed.length)
        throw new AggregateError(
          failed.map((result) => result.reason),
          'restore-transcript-drain-failed',
        );
      assertSealed();
    },
    release() {
      assertSealed();
      entry.seal = undefined;
      if (!entry.pending.size) projectPersistenceWork.delete(key);
    },
  };
}

// ── 公共类型 ──

export interface PendingProtocolCall {
  /** provider call id（ToolCall.id / ToolCallResult.toolCallId；跨消息复用合法，见类头）。 */
  toolCallId: string;
  /** 登记该 occurrence 的 assistant SessionMessage.id。 */
  sourceMessageId: string;
  toolName: string;
}

export interface PairingAnomaly {
  kind: 'unknown-call-result' | 'duplicate-call' | 'result-reflow';
  toolCallId: string;
  sourceMessageId?: string;
  toolMessageId?: string;
}

export interface TranscriptAppendOptions {
  /** true = 按 messageId 幂等去重（outbox 重投递用）。缺省 false = legacy 直写。 */
  dedupe?: boolean;
}

export type TranscriptAppendOutcome =
  | { ok: true; appended: true; messageId: string; pendingProtocolResults: number }
  | { ok: true; appended: false; reason: 'duplicate'; messageId: string }
  | { ok: false; reason: 'conflict'; messageId: string; detail: string }
  | { ok: false; reason: 'session-deleted'; messageId: string }
  | { ok: false; reason: 'disposed'; messageId: string };

export interface TranscriptOutboxScope {
  /** canonical project root（path.resolve 后）。source 必须只返回绑定到该项目的行。 */
  projectPath: string;
  sessionId: string;
}

export interface TranscriptOutboxEntry {
  /** 行所属 canonical project root（drain 校验 == scope.projectPath）。 */
  projectPath: string;
  sessionId: string;
  /** durable store 行 id，对 sink 不透明。 */
  outboxId: string;
  /** 稳定消息 id（幂等键，须 == message.id）。 */
  messageId: string;
  /** per-session 单调序（≥0 整数），drain 按此排序投递。 */
  sequence: number;
  /** 已解析的完整消息 payload。 */
  message: SessionMessage;
}

export interface TranscriptOutboxAck {
  projectPath: string;
  sessionId: string;
  outboxId: string;
  messageId: string;
  sequence: number;
}

export interface TranscriptOutboxSource {
  listPending(scope: TranscriptOutboxScope): Promise<readonly TranscriptOutboxEntry[]>;
  /**
   * 仅在对应消息完整 append+fsync 之后被调用（duplicate 命中也 ack——消息确已在盘）。
   * 不得从「已发出」推断 delivered。ack 携带项目身份，source 侧可复核归属。
   */
  acknowledge(ack: TranscriptOutboxAck): Promise<void>;
}

export interface OutboxDrainInvalidRow {
  outboxId: string;
  messageId: string;
  sequence?: number;
  reason: 'scope-mismatch' | 'id-mismatch' | 'malformed-entry' | 'duplicate-sequence';
}

export interface OutboxDrainReport {
  sessionId: string;
  status:
    | 'completed'
    | 'conflict'
    | 'invalid-entry'
    | 'session-deleted'
    | 'no-source'
    | 'disposed'
    | 'error';
  /** 本次实际 append 的条数。 */
  delivered: number;
  /** 已在盘、幂等跳过并 ack 的条数（append-before-ack 崩溃窗口的重启补投递）。 */
  duplicates: number;
  acknowledged: number;
  /** 消息已耐久但 ack 失败（留 pending，下次 drain 幂等去重）。 */
  ackFailures: number;
  conflicts: ReadonlyArray<{
    outboxId: string;
    messageId: string;
    sequence: number;
    detail: string;
  }>;
  /** identity/shape 校验失败的行——本轮就此中止（不跳过、不 ack、不越进）。 */
  invalid: ReadonlyArray<OutboxDrainInvalidRow>;
  /** conflict / invalid-entry / session-deleted 中止处的 sequence。 */
  stoppedAtSequence?: number;
  error?: string;
}

export interface SessionTranscriptSink {
  readonly projectPath: string;
  readonly sessionId: string;
  appendMessage(
    message: SessionMessage,
    opts?: TranscriptAppendOptions,
  ): Promise<TranscriptAppendOutcome>;
  appendMessageSync(
    message: SessionMessage,
    opts?: TranscriptAppendOptions,
  ): TranscriptAppendOutcome;
  rewriteMessagesSync(
    messages: SessionMessage[],
  ): { ok: true } | { ok: false; reason: 'session-deleted' | 'disposed' };
  /** 耐久写 marker → unlink JSONL → 终结本实例状态（防复活，含跨进程重启）。 */
  deleteTranscriptSync(): { ok: true } | { ok: false; reason: 'disposed' };
  /** barrier：等待进行中的 outbox drain 收尾（append 类操作在提交时点即已同步完成）。 */
  flush(): Promise<void>;
  pendingProtocolResults(): readonly PendingProtocolCall[];
  hasPendingProtocolResults(): boolean;
  /** pending 清零时 resolve(true)；timeout 到期 resolve(false)；session 删除/重置亦 resolve(true)。 */
  waitForProtocolSettled(opts?: { timeoutMs?: number }): Promise<boolean>;
  pairingAnomalies(): readonly PairingAnomaly[];
  drainPendingOutbox(): Promise<OutboxDrainReport>;
}

// ── 内部工具 ──

const MAX_ANOMALIES = 100;

/** canonical JSON（对象键排序、忽略 undefined）——dedupe hash 与序列化键序解耦。 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`);
  return `{${entries.join(',')}}`;
}

function canonicalHashOf(message: SessionMessage): string {
  return createHash('sha1').update(canonicalize(message)).digest('hex');
}

/** 与 loadMessagesFromFile 逐行守卫同口径：parse 成功 + 对象 + 含 role 键。 */
function isMessageLineParsable(line: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  return (
    parsed !== null && typeof parsed === 'object' && 'role' in (parsed as Record<string, unknown>)
  );
}

function isMessageShape(value: unknown): value is SessionMessage {
  return (
    !!value && typeof value === 'object' && typeof (value as { role?: unknown }).role === 'string'
  );
}

/** short-write 循环：写满 buffer 才返回（writeSync 允许部分写）。 */
function writeAllSync(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(
        `transcript write made no progress (wrote ${written} of ${buffer.length} bytes)`,
      );
    }
    offset += written;
  }
}

// ── sink 实现 ──

/** drain 内部可变形态（conflicts/invalid 逐条累积；返回时按接口只读暴露）。 */
type MutableDrainReport = Omit<OutboxDrainReport, 'conflicts' | 'invalid'> & {
  conflicts: Array<{ outboxId: string; messageId: string; sequence: number; detail: string }>;
  invalid: Array<OutboxDrainInvalidRow>;
};

class SessionTranscriptSinkImpl implements SessionTranscriptSink {
  readonly projectPath: string;
  readonly sessionId: string;
  private readonly canonicalProjectPath: string;
  private readonly originalProjectKey: string;
  private lastDrainFailure: OutboxDrainReport | undefined;
  private lastDrainError: unknown;
  private readonly dir: string;
  private readonly filePath: string;
  private readonly markerPath: string;

  /** 首次操作时 attach（marker 执行 + 尾部修复 + 索引/配对状态构建）；仅在成功后置 true。 */
  private attached = false;
  /** 上一次耐久写中途失败（可能有裂尾在盘）→ 下次变更前强制重附修复（attach 只跑一次修复）。 */
  private tailSuspect = false;
  private tombstoned = false;
  /** dispose 后终结：一切变更请求拒绝（re-get 会产生从盘重建的新实例/新权威）。 */
  private disposed = false;
  /** 删除世代（每次 delete/reset 递增；写入 marker 作证据，不作为跨进程写授权）。 */
  private generation = 0;
  /** messageId → 行 canonical hash 列表（历史同 id 重复合法，故为列表）。 */
  private readonly idHashes = new Map<string, string[]>();
  /** pending occurrences，登记序（FIFO：结果消解最老未决的同 callId occurrence）。 */
  private pendingCalls: PendingProtocolCall[] = [];
  /** 本状态构建期内登记过的全部 call id（区分 unknown-call-result / result-reflow）。 */
  private readonly everSeenCalls = new Set<string>();
  private anomalies: PairingAnomaly[] = [];
  private droppedAnomalyCount = 0;
  private settledWaiters: Array<{ resolve: (v: boolean) => void }> = [];
  /** 串行化 outbox drain（多次调用排队执行；ack 等外部 await 不占文件操作序）。 */
  private activeDrain: Promise<void> | null = null;

  constructor(projectPath: string, sessionId: string) {
    this.projectPath = projectPath;
    this.originalProjectKey = projectPersistenceKey(projectPath);
    this.canonicalProjectPath = path.resolve(projectPath);
    this.sessionId = sessionId;
    this.dir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
    this.filePath = path.join(this.dir, `${sessionId}.jsonl`);
    this.markerPath = `${this.filePath}.deleted`;
  }

  matchesProject(key: string): boolean {
    return this.originalProjectKey === key;
  }
  private assertWritable(): void {
    if (projectPersistenceKey(this.projectPath) !== this.originalProjectKey)
      throw new Error('transcript-project-alias-changed');
    assertProjectPersistenceWritable(this.projectPath);
  }
  async flushForRestore(): Promise<void> {
    await this.flush();
    if (this.lastDrainFailure || this.lastDrainError || this.tailSuspect)
      throw new Error('restore-transcript-delivery-unsettled');
    if (existsSync(this.markerPath) && existsSync(this.filePath))
      throw new Error('restore-transcript-deletion-unsettled');
    if (existsSync(this.filePath)) {
      const bytes = readFileSync(this.filePath);
      if (
        bytes.length &&
        (bytes.at(-1) !== 0x0a ||
          !isMessageLineParsable(bytes.toString('utf8').trimEnd().split('\n').at(-1)!))
      )
        throw new Error('restore-transcript-tail-unsettled');
    }
    this.attached = false;
    if (!(await this.waitForProtocolSettled({ timeoutMs: 1_000 })))
      throw new Error('restore-transcript-protocol-unsettled');
    if (existsSync(this.filePath)) {
      const fd = openSync(this.filePath, 'r+');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  }

  // ── append ──

  appendMessage(
    message: SessionMessage,
    opts?: TranscriptAppendOptions,
  ): Promise<TranscriptAppendOutcome> {
    try {
      // 同步 fast-path：提交即执行（单线程内所有文件操作原子、按提交序）；await 边界诚实
      // （resolve 时 write+fsync 已完成）。
      return Promise.resolve(this.appendMessageSync(message, opts));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  appendMessageSync(
    message: SessionMessage,
    opts?: TranscriptAppendOptions,
  ): TranscriptAppendOutcome {
    this.assertWritable();
    if (this.disposed) {
      return { ok: false, reason: 'disposed', messageId: message.id };
    }
    if (this.tailSuspect) {
      // 本实例此前一次耐久写中途失败（可能裂尾在盘）——修复先行，再追加（新行不黏裂尾）。
      this.tailSuspect = false;
      this.attached = false;
    }
    this.attach();
    if (this.tombstoned) {
      return { ok: false, reason: 'session-deleted', messageId: message.id };
    }
    const hash = canonicalHashOf(message);
    if (opts?.dedupe) {
      const existing = this.idHashes.get(message.id);
      if (existing) {
        if (existing.includes(hash)) {
          return { ok: true, appended: false, reason: 'duplicate', messageId: message.id };
        }
        return {
          ok: false,
          reason: 'conflict',
          messageId: message.id,
          detail: `messageId ${message.id} 已存在且 payload 不同（refusing overwrite）`,
        };
      }
    }
    this.writeLineDurable(JSON.stringify(message));
    this.ingestStateForMessage(message, hash);
    this.checkSettled();
    return {
      ok: true,
      appended: true,
      messageId: message.id,
      pendingProtocolResults: this.pendingCalls.length,
    };
  }

  private writeLineDurable(line: string): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    const fd = openSync(this.filePath, 'a');
    try {
      writeAllSync(fd, Buffer.from(`${line}\n`, 'utf-8'));
      fsyncSync(fd);
    } catch (err) {
      // 写/fsync 中途失败：可能有部分字节在盘（裂尾）。标记疑尾——下次变更先修复再追加。
      this.tailSuspect = true;
      throw err;
    } finally {
      closeSync(fd);
    }
  }

  /** 新文件耐久写（marker / sidecar 证据）：open('w') → 写满 → fsync → close。 */
  private writeBufferDurable(filePath: string, buffer: Buffer): void {
    const fd = openSync(filePath, 'w');
    try {
      writeAllSync(fd, buffer);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  // ── rewrite（truncate / compaction / fork restore）──

  rewriteMessagesSync(
    messages: SessionMessage[],
  ): { ok: true } | { ok: false; reason: 'session-deleted' | 'disposed' } {
    this.assertWritable();
    if (this.disposed) {
      return { ok: false, reason: 'disposed' };
    }
    this.attach();
    if (this.tombstoned) {
      logger.warn(
        { sessionId: this.sessionId },
        'transcript rewrite rejected: session deleted (tombstone)',
      );
      return { ok: false, reason: 'session-deleted' };
    }
    const body = messages.map((message) => JSON.stringify(message)).join('\n');
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    // atomicWriteFileSync：tmp write+fsync → rename（原子替换；已核共享实现含 fsync）。
    atomicWriteFileSync(this.filePath, body ? `${body}\n` : '', 'utf-8');
    this.tailSuspect = false; // 整文件已原子替换，疑尾不复存在
    // 全量重写后状态按参数重建（消息序不重排；不重读盘——内容即 messages）。
    this.rebuildStateFrom(messages.map((message) => [message, canonicalHashOf(message)] as const));
    return { ok: true };
  }

  // ── delete / reset（生命周期）──

  deleteTranscriptSync(): { ok: true } | { ok: false; reason: 'disposed' } {
    this.assertWritable();
    if (this.disposed) {
      return { ok: false, reason: 'disposed' };
    }
    this.attach();
    this.tombstoned = true;
    this.generation += 1;
    // 顺序合同：marker 先耐久落盘，JSONL 后 unlink——两步之间崩溃时下次 attach 幂等补完
    // （marker 在 → 已删除，决不让重开/迟到的 outbox 投递复活历史）。
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    this.writeBufferDurable(
      this.markerPath,
      Buffer.from(
        JSON.stringify({
          v: 1,
          sessionId: this.sessionId,
          projectPath: this.canonicalProjectPath,
          generation: this.generation,
          deletedAt: new Date().toISOString(),
        }),
        'utf-8',
      ),
    );
    // check 评审修复（Blind B15）：JSONL unlink 失败（Windows 短时 EPERM/EBUSY）不抛——
    // marker 已耐久落盘（上面的顺序合同），下次 attach 幂等补完 unlink（marker 在 → 已
    // 删除语义已成立），静默降级为可恢复的迟到清理而非把 createSession/删除路径炸穿。
    if (existsSync(this.filePath)) {
      try {
        unlinkSync(this.filePath);
      } catch (err) {
        console.warn(
          `[sessionTranscriptSink] JSONL unlink after tombstone marker failed (attach will idempotently complete): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    this.tailSuspect = false; // 文件已移除（unlink 失败时语义同样成立——marker 先行）
    this.resetState();
    this.resolveSettledWaiters();
    return { ok: true };
  }

  /** createSession 显式新生命周期（模块 resetTranscriptSink 唯一调用）：删 marker + 清
   *  tombstone + 状态下次 attach 重建。普通 attach 永不解除 tombstone。 */
  resetLifecycle(): void {
    this.assertWritable();
    if (this.disposed) return;
    if (existsSync(this.markerPath)) unlinkSync(this.markerPath);
    this.tombstoned = false;
    this.attached = false;
    this.tailSuspect = false;
    this.generation += 1;
    this.resetState();
    this.resolveSettledWaiters();
  }

  markDisposed(): void {
    this.assertWritable();
    this.disposed = true;
  }

  // ── barrier ──

  async flush(): Promise<void> {
    // append/rewrite 类操作在提交时点即同步完成（含 fsync）；flush 等待进行中的 drain 收尾。
    const drain = this.activeDrain;
    if (drain) await drain;
  }

  // ── 配对 / terminal 门 ──

  pendingProtocolResults(): readonly PendingProtocolCall[] {
    this.attach(true);
    return [...this.pendingCalls];
  }

  hasPendingProtocolResults(): boolean {
    this.attach(true);
    return this.pendingCalls.length > 0;
  }

  waitForProtocolSettled(opts?: { timeoutMs?: number }): Promise<boolean> {
    this.attach(true);
    if (this.pendingCalls.length === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = { resolve };
      this.settledWaiters.push(waiter);
      const timeoutMs = opts?.timeoutMs;
      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timer = setTimeout(() => {
          const idx = this.settledWaiters.indexOf(waiter);
          if (idx !== -1) {
            this.settledWaiters.splice(idx, 1);
            resolve(false);
          }
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  pairingAnomalies(): readonly PairingAnomaly[] {
    this.attach(true);
    return [...this.anomalies];
  }

  private checkSettled(): void {
    if (this.pendingCalls.length === 0) {
      this.resolveSettledWaiters();
    }
  }

  private resolveSettledWaiters(): void {
    const waiters = this.settledWaiters.splice(0);
    for (const waiter of waiters) waiter.resolve(true);
  }

  // ── outbox drain ──

  drainPendingOutbox(): Promise<OutboxDrainReport> {
    this.assertWritable();
    const run = async (): Promise<OutboxDrainReport> => {
      const report: MutableDrainReport = {
        sessionId: this.sessionId,
        status: 'completed',
        delivered: 0,
        duplicates: 0,
        acknowledged: 0,
        ackFailures: 0,
        conflicts: [],
        invalid: [],
      };
      if (this.disposed) {
        report.status = 'disposed';
        return report;
      }
      const source = getTranscriptOutboxSource();
      if (!source) {
        report.status = 'no-source';
        return report;
      }
      let entries: readonly TranscriptOutboxEntry[];
      try {
        entries = await source.listPending({
          projectPath: this.canonicalProjectPath,
          sessionId: this.sessionId,
        });
      } catch (err) {
        report.status = 'error';
        report.error = err instanceof Error ? err.message : String(err);
        return report;
      }
      const sorted = [...entries].sort((a, b) => a.sequence - b.sequence);
      const seenSequences = new Set<number>();
      for (const entry of sorted) {
        // ── 逐行前置校验：mismatched/invalid → 中止本轮（不跳过、不 ack、不越进）──
        const row = entry as unknown;
        if (!row || typeof row !== 'object') {
          return this.stopInvalid(report, {
            outboxId: '?',
            messageId: '?',
            reason: 'malformed-entry',
          });
        }
        const e = row as Partial<TranscriptOutboxEntry>;
        const scopeMatch =
          typeof e.projectPath === 'string' &&
          path.resolve(e.projectPath) === this.canonicalProjectPath &&
          e.sessionId === this.sessionId;
        if (!scopeMatch) {
          return this.stopInvalid(report, {
            outboxId: typeof e.outboxId === 'string' ? e.outboxId : '?',
            messageId: typeof e.messageId === 'string' ? e.messageId : '?',
            sequence: typeof e.sequence === 'number' ? e.sequence : undefined,
            reason: 'scope-mismatch',
          });
        }
        const shapeOk =
          typeof e.outboxId === 'string' &&
          e.outboxId.length > 0 &&
          typeof e.messageId === 'string' &&
          e.messageId.length > 0 &&
          Number.isInteger(e.sequence) &&
          (e.sequence as number) >= 0 &&
          isMessageShape(e.message);
        if (!shapeOk) {
          return this.stopInvalid(report, {
            outboxId: e.outboxId ?? '?',
            messageId: e.messageId ?? '?',
            sequence: typeof e.sequence === 'number' ? e.sequence : undefined,
            reason: 'malformed-entry',
          });
        }
        if (e.message!.id !== e.messageId) {
          return this.stopInvalid(report, {
            outboxId: e.outboxId!,
            messageId: e.messageId!,
            sequence: e.sequence,
            reason: 'id-mismatch',
          });
        }
        if (seenSequences.has(e.sequence!)) {
          return this.stopInvalid(report, {
            outboxId: e.outboxId!,
            messageId: e.messageId!,
            sequence: e.sequence,
            reason: 'duplicate-sequence',
          });
        }
        seenSequences.add(e.sequence!);

        let outcome: TranscriptAppendOutcome;
        try {
          outcome = await this.appendMessage(e.message!, { dedupe: true });
        } catch (err) {
          // I/O 失败：消息未确认在盘，停止本轮（不 ack——下次 drain 重试）。
          report.status = 'error';
          report.error = err instanceof Error ? err.message : String(err);
          return report;
        }
        if (outcome.ok && outcome.appended) {
          report.delivered++;
        } else if (outcome.ok && !outcome.appended) {
          report.duplicates++;
        } else if (!outcome.ok && outcome.reason === 'conflict') {
          report.status = 'conflict';
          report.conflicts.push({
            outboxId: e.outboxId!,
            messageId: e.messageId!,
            sequence: e.sequence!,
            detail: outcome.detail,
          });
          report.stoppedAtSequence = e.sequence;
          return report;
        } else if (!outcome.ok && outcome.reason === 'session-deleted') {
          // 生命周期已终结（持久 marker）：pending 行留 store，sink 决不复活已删历史。
          report.status = 'session-deleted';
          report.stoppedAtSequence = e.sequence;
          return report;
        } else {
          // disposed（drain 进行中实例被终结）：中止，不 ack。
          report.status = 'disposed';
          report.stoppedAtSequence = e.sequence;
          return report;
        }
        try {
          await source.acknowledge({
            projectPath: this.canonicalProjectPath,
            sessionId: this.sessionId,
            outboxId: e.outboxId!,
            messageId: e.messageId!,
            sequence: e.sequence!,
          });
          report.acknowledged++;
        } catch {
          // 消息已耐久；entry 留 pending，下次 drain 幂等去重后补 ack。
          report.ackFailures++;
        }
      }
      return report;
    };
    // 串行化本 sink 的多次 drain；文件操作本身同步原子，不与 live 写入互锁。
    const prior = this.activeDrain ?? Promise.resolve();
    const chained = withProjectPersistenceAdmission(this.projectPath, async () => {
      await prior;
      try {
        const report = await run();
        this.lastDrainFailure =
          report.status === 'completed' && report.ackFailures === 0 ? undefined : report;
        this.lastDrainError = undefined;
        return report;
      } catch (error) {
        this.lastDrainError = error;
        throw error;
      }
    });
    this.activeDrain = chained.then(
      () => undefined,
      () => undefined,
    );
    return chained;
  }

  private stopInvalid(report: MutableDrainReport, row: OutboxDrainInvalidRow): OutboxDrainReport {
    report.status = 'invalid-entry';
    report.invalid.push(row);
    if (typeof row.sequence === 'number') report.stoppedAtSequence = row.sequence;
    return report;
  }

  // ── attach / marker 执行 / 尾部修复 / 状态构建 ──

  private attach(readOnly = false): void {
    if (this.attached || this.disposed) return;
    // marker 优先（fail-closed）：存在即已删除——即使 JSON.parse 失败、即使 JSONL 仍在。
    if (existsSync(this.markerPath)) {
      this.tombstoned = true;
      if (!readOnly && existsSync(this.filePath)) {
        // marker 写成与 unlink 之间崩溃的幂等补完（删除已被授权，绝不回头）。
        unlinkSync(this.filePath);
      }
      this.resetState();
      this.attached = !readOnly;
      return;
    }
    if (!existsSync(this.filePath)) {
      this.attached = !readOnly;
      return;
    }
    const buf = readFileSync(this.filePath);
    if (buf.length === 0) {
      this.attached = !readOnly;
      return;
    }
    let keepEnd = buf.length;
    const fragments: Buffer[] = [];
    // (a) 尾部无 '\n' 残片（append 非原子的崩溃窗口）。
    if (buf[buf.length - 1] !== 0x0a) {
      const lastNl = buf.lastIndexOf(0x0a);
      const fragStart = lastNl + 1; // -1 → 0（整文件无换行）
      fragments.push(buf.subarray(fragStart, keepEnd));
      keepEnd = fragStart;
    }
    // (b) 最后一条完整行解析失败/形态坏（与 loader 逐行守卫同口径）。文件序在其前，unshift 保持残片字节序。
    if (keepEnd >= 1) {
      const prevNl = keepEnd >= 2 ? buf.lastIndexOf(0x0a, keepEnd - 2) : -1;
      const lineStart = prevNl + 1;
      const lastLine = buf.subarray(lineStart, keepEnd - 1).toString('utf-8');
      if (!isMessageLineParsable(lastLine)) {
        fragments.unshift(buf.subarray(lineStart, keepEnd));
        keepEnd = lineStart;
      }
    }
    if (!readOnly && fragments.length > 0) {
      const fragment = Buffer.concat(fragments);
      if (fragment.length > 0) {
        const sidecar = this.nextCorruptSidecarPath();
        // 证据先耐久保存，再截尾（截尾失败 → 下次 attach 重试，sidecar 可能成对出现——字节重复好过丢失）。
        this.writeBufferDurable(sidecar, fragment);
        this.truncateDurable(keepEnd);
        logger.warn(
          { sessionId: this.sessionId, sidecar, bytes: fragment.length },
          'session transcript tail repaired: damaged fragment preserved to sidecar',
        );
      }
    }
    // 索引/配对状态从保留区域重建（中段坏行保留在盘、索引侧 skip——mirror loader）。
    // attached 仅在全部成功后置 true：任何 I/O 异常 → 保持未 attach，下次操作重试。
    if (keepEnd > 0) {
      const text = buf.subarray(0, keepEnd).toString('utf-8');
      const rebuilt: Array<[SessionMessage, string]> = [];
      for (const line of text.split('\n')) {
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isMessageShape(parsed)) continue;
        rebuilt.push([parsed, canonicalHashOf(parsed)]);
      }
      this.rebuildStateFrom(rebuilt);
    } else {
      this.resetState();
    }
    this.attached = !readOnly;
  }

  /** fd 截断 + fsync（Windows fsync 需写句柄）。 */
  private truncateDurable(keepEnd: number): void {
    const fd = openSync(this.filePath, 'r+');
    try {
      ftruncateSync(fd, keepEnd);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private nextCorruptSidecarPath(): string {
    let candidate = `${this.filePath}.corrupt`;
    let n = 2;
    while (existsSync(candidate)) {
      candidate = `${this.filePath}.corrupt.${n}`;
      n++;
    }
    return candidate;
  }

  private resetState(): void {
    this.idHashes.clear();
    this.pendingCalls = [];
    this.everSeenCalls.clear();
    this.anomalies = [];
    this.droppedAnomalyCount = 0;
  }

  private rebuildStateFrom(entries: ReadonlyArray<readonly [SessionMessage, string]>): void {
    this.resetState();
    for (const [message, hash] of entries) {
      this.ingestStateForMessage(message, hash);
    }
    this.checkSettled();
  }

  private ingestStateForMessage(message: SessionMessage, hash: string): void {
    const hashes = this.idHashes.get(message.id);
    if (hashes) hashes.push(hash);
    else this.idHashes.set(message.id, [hash]);
    // occurrence 登记：call id 跨消息复用合法（每条 assistant 消息各自登记）；
    // duplicate-call 仅指同一条消息内重复 id（登记一次，其余记异常）。
    const lineCallIds = new Set<string>();
    for (const call of message.toolCalls ?? []) {
      if (lineCallIds.has(call.id)) {
        this.recordAnomaly({
          kind: 'duplicate-call',
          toolCallId: call.id,
          sourceMessageId: message.id,
        });
        continue;
      }
      lineCallIds.add(call.id);
      this.everSeenCalls.add(call.id);
      this.pendingCalls.push({
        toolCallId: call.id,
        sourceMessageId: message.id,
        toolName: call.name,
      });
    }
    // 结果消解：FIFO——最老未决的同 callId occurrence 先配（顺序 call/result 组正确配对）。
    for (const result of message.toolResults ?? []) {
      const idx = this.pendingCalls.findIndex(
        (pending) => pending.toolCallId === result.toolCallId,
      );
      if (idx !== -1) {
        this.pendingCalls.splice(idx, 1);
      } else if (this.everSeenCalls.has(result.toolCallId)) {
        this.recordAnomaly({
          kind: 'result-reflow',
          toolCallId: result.toolCallId,
          toolMessageId: message.id,
        });
      } else {
        this.recordAnomaly({
          kind: 'unknown-call-result',
          toolCallId: result.toolCallId,
          toolMessageId: message.id,
        });
      }
    }
  }

  private recordAnomaly(anomaly: PairingAnomaly): void {
    if (this.anomalies.length >= MAX_ANOMALIES) {
      this.droppedAnomalyCount++;
      return;
    }
    this.anomalies.push(anomaly);
  }
}

// ── 模块级 sink 缓存（共享单实例——无淘汰；仅 dispose*/reset* 改变成员）──
// v2 决策：去掉 v1 的 32-cap LRU。淘汰会让调用方留存的旧引用与 re-get 新实例构成同文件
// 双权威（陈旧 dedupe/配对状态）；「并发不会超过 32」不是可依赖的安全假设。内存代价：
// 状态随 session 数线性（idHashes 随消息数）；显式 dispose*/delete 路径覆盖回收。

const sinkCache = new Map<string, SessionTranscriptSinkImpl>();

function cacheKey(projectPath: string, sessionId: string): string {
  return path.join(
    projectPersistenceKey(projectPath),
    WORKSPACE_DIRECTORY_NAME,
    'sessions',
    `${sessionId}.jsonl`,
  );
}

export function getSessionTranscriptSink(
  projectPath: string,
  sessionId: string,
): SessionTranscriptSink {
  const key = cacheKey(projectPath, sessionId);
  const existing = sinkCache.get(key);
  if (existing) return existing; // 同 key 恒同一实例：留存引用与新 get 共享同一权威/状态
  const sink = new SessionTranscriptSinkImpl(projectPath, sessionId);
  sinkCache.set(key, sink);
  return sink;
}

export function resetTranscriptSink(projectPath: string, sessionId: string): void {
  assertProjectPersistenceWritable(projectPath);
  const key = cacheKey(projectPath, sessionId);
  let sink = sinkCache.get(key);
  if (!sink) {
    sink = new SessionTranscriptSinkImpl(projectPath, sessionId);
    sinkCache.set(key, sink);
  }
  sink.resetLifecycle();
}

export function disposeSessionTranscriptSink(projectPath: string, sessionId: string): void {
  const key = cacheKey(projectPath, sessionId);
  const sink = sinkCache.get(key);
  if (!sink) return;
  sinkCache.delete(key);
  sink.markDisposed();
}

export function disposeAllSessionTranscriptSinks(): void {
  for (const sink of sinkCache.values()) sink.markDisposed();
  sinkCache.clear();
}

// ── outbox source 注入缝（生产由 shell 从 durable store 装配注入；agent 不 import shell）──

let outboxSource: TranscriptOutboxSource | null = null;

export function setTranscriptOutboxSource(source: TranscriptOutboxSource | null): void {
  outboxSource = source;
}

export function getTranscriptOutboxSource(): TranscriptOutboxSource | null {
  return outboxSource;
}

export function drainSessionTranscriptOutbox(
  projectPath: string,
  sessionId: string,
): Promise<OutboxDrainReport> {
  return getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
}
