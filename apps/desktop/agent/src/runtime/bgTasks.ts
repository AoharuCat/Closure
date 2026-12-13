import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { logger } from '../logger';
import {
  MAX_BG_AUTO_RESUME_ATTEMPTS,
  type BgNotifyChannel,
  type BgTaskHandle,
  type BgTaskInitiator,
  type ResumeBgTaskResult,
} from '../types';
import {
  assertProjectPersistenceWritable,
  isProjectPersistenceSealed,
  withProjectPersistenceAdmission,
} from '../agent/sessionTranscriptSink';

/** 每项目同时在跑的后台任务上限（design D5：常量非配置，V1；超帽 BgCapacityError 响亮拒绝不排队）。 */
export const MAX_BG_PER_PROJECT = 3;

/** 每项目保留的终态记录数（completed/failed/aborted/interrupted 合计；mirror batches.json cap 10）。 */
export const BG_TASK_RECORD_CAP = 10;

/** 后台任务看门狗超时（CR-6，30min）：running 超时无终态则强制 settle failed 释放槽位；自触发 abort 不覆写，仅未续跑/对账前迟到真 completed 可补录并清 error。 */
export const BG_TASK_TIMEOUT_MS = 30 * 60 * 1000;

export type BgTaskStatus = 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';

/** 子 run 终态（dispatchBackground 的 outcome 承诺：永不 reject，终态经 status 表达）。 */
export interface BgTaskOutcome {
  status: 'completed' | 'failed' | 'aborted';
  content?: string;
  error?: string;
}

export interface BgTaskRecord {
  taskId: string;
  /** leader（派发方）会话 id。 */
  parentSessionId: string;
  /** 子会话 id（不即弃——检视图 / 结果引用 / 计量归因键）。 */
  childSessionId: string;
  role: string;
  projectPath: string;
  /** 派发 prompt 首 120 字（UI/日志/摘要段用）。 */
  promptDigest: string;
  /** 完整初始派发 prompt（供断点续跑时回溯原始任务目标，向后兼容旧记录可选）。 */
  prompt?: string;
  status: BgTaskStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  interruptedAt?: number;
  resumedAt?: number;
  resumedBy?: BgTaskInitiator;
  /** 主力 Agent 自动拉起计数（默认 0，熔断上限 MAX_BG_AUTO_RESUME_ATTEMPTS = 2）。 */
  autoResumeCount?: number;
  /** 仅 completed 且未到淘汰线时在（SubagentResult.content——上下文隔离纪律：只 content）。 */
  result?: { content: string };
  error?: string;
  /** 结果送达通道（spawn 时 leader 选，缺省 toast——R3；消费面在 W2）。 */
  notify: BgNotifyChannel;
  /** toast 通道摘要段的领取标记（claim 语义 = bg_task_result 调用，纯代码记账不猜 LLM 是否看过）。 */
  claimed?: boolean;
}

const bgTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  parentSessionId: z.string().min(1),
  childSessionId: z.string().min(1),
  role: z.string(),
  projectPath: z.string().min(1),
  promptDigest: z.string(),
  prompt: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed', 'aborted', 'interrupted']),
  startedAt: z.number(),
  updatedAt: z.number(),
  endedAt: z.number().optional(),
  interruptedAt: z.number().optional(),
  resumedAt: z.number().optional(),
  resumedBy: z.enum(['author', 'leader']).optional(),
  autoResumeCount: z.number().int().nonnegative().optional(),
  result: z.object({ content: z.string() }).optional(),
  error: z.string().optional(),
  notify: z.enum(['toast', 'wake', 'silent']),
  claimed: z.boolean().optional(),
});

export class BgCapacityError extends Error {
  constructor(
    public readonly projectPath: string,
    public readonly runningCount: number,
    public readonly limit: number = MAX_BG_PER_PROJECT,
  ) {
    super(
      `background task capacity reached for project "${projectPath}": ${runningCount}/${limit} running`,
    );
    this.name = 'BgCapacityError';
  }
}

// ── 落盘镜像（mirror batch-state.ts 形态：三态 graceful + per-element filter + 原子写）──

const BOM_CHAR_CODE = 0xfeff;

/**
 * 路径比较归一（CR-7）：win32 大小写不敏感 + 正斜杠归一——mirror shell pathGuard
 * normalizeProjectKey 词表 duck-type（agent 包零 import shell 纪律，spec module-boundaries；
 * 平台条件同款）。词法归一非 realpath（与 shell 同款论证：注册表/列表比较只需确定性，无安全
 * 语义）；path.resolve 段落归一省略——本项目路径恒为绝对规范形态（shell 侧传入前已 resolve），
 * 仅做比较面必要部分（分隔符 + 大小写 + 尾斜杠）。
 */
function normalizeProjectPathForCompare(p: string): string {
  return foldPathForDenyOrKey(p);
}

export function isSameBgProjectPath(a: string, b: string): boolean {
  return normalizeProjectPathForCompare(a) === normalizeProjectPathForCompare(b);
}

/**
 * 终态保留帽策略（CR-2 单源纯函数——内存 registry 与磁盘镜像共用，防两处漂移）：
 * 按updatedAt 最新在前排序后，**claimed !== true（未领取）的终态记录永不淘汰**（「结果不丢」
 * 破约防护）；帽溢出只淘汰已领记录（最老优先）。已领全部淘汰仍超帽（全未领超帽族）→ 全保
 * 不淘汰（kept 超帽，caller 负责警告）。返 kept（帽内 + 未领豁免）与 evicted（被淘汰记录）。
 */
export function applyBgTaskRecordCap(terminal: BgTaskRecord[]): {
  kept: BgTaskRecord[];
  evicted: BgTaskRecord[];
} {
  const sorted = [...terminal].sort((a, b) => b.updatedAt - a.updatedAt);
  const overflow = sorted.length - BG_TASK_RECORD_CAP;
  if (overflow <= 0) return { kept: sorted, evicted: [] };
  // 已领池（可淘汰）：updatedAt 最老优先（池内 LRU 同序——sorted 已按最新在前，取池尾）。
  const evictable = sorted.filter((r) => r.claimed === true);
  const evictCount = Math.min(overflow, evictable.length);
  if (evictCount === 0) return { kept: sorted, evicted: [] };
  const toEvict = evictable.slice(evictable.length - evictCount);
  const evictIds = new Set(toEvict.map((r) => r.taskId));
  return { kept: sorted.filter((r) => !evictIds.has(r.taskId)), evicted: toEvict };
}

function bgTasksFilePath(projectPath: string): string {
  return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'bg-tasks.json');
}

/**
 * 读后台任务记录数组（per-element safeParse：坏条目 drop + warn，好条目保留）。
 *
 * graceful 三态（mirror loadBatchRuns CR-008 约定）：
 * - 文件不存在 → []（合法「从未派发过后台任务」）；
 * - 损坏（非 JSON / 非数组）→ null（caller 降级，不崩——删文件即清态）；
 * - 读错（EBUSY/EPERM 等瞬时 IO）→ null 同态。caller（reconcileInterrupted）对 null **不回写**，
 *   防瞬时不可读时热覆写丢全部记录（CR-008 教训：`?? []` 重建 = 静默丢账）。
 */
export function loadBgTaskRecords(projectPath: string): BgTaskRecord[] | null {
  const filePath = bgTasksFilePath(projectPath);
  if (!existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'bg-tasks: bg-tasks.json unreadable (transient IO error) → null; caller must refuse overwrite',
    );
    return null;
  }
  const bomStripped = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bomStripped);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'bg-tasks: bg-tasks.json malformed JSON → null (delete file to reset)',
    );
    return null;
  }
  if (!Array.isArray(parsed)) {
    logger.warn(
      { projectPath },
      'bg-tasks: bg-tasks.json not an array → null (delete file to reset)',
    );
    return null;
  }
  const records: BgTaskRecord[] = [];
  let dropped = 0;
  for (const entry of parsed) {
    const result = bgTaskRecordSchema.safeParse(entry);
    if (result.success) {
      records.push(result.data);
    } else {
      dropped++;
    }
  }
  if (dropped > 0) {
    logger.warn(
      { projectPath, dropped, total: parsed.length },
      'bg-tasks: dropped malformed bg task records (per-element parse)',
    );
  }
  return records;
}

/** 写后台任务记录数组（原子写 + 终态保留帽〔CR-2：未领永不淘汰，shared 纯函数单源〕；mkdir .orison 防御——mirror saveBatchRuns）。 */
export function saveBgTaskRecords(projectPath: string, records: BgTaskRecord[]): void {
  assertProjectPersistenceWritable(projectPath);
  const running = records.filter((r) => r.status === 'running');
  const { kept } = applyBgTaskRecordCap(records.filter((r) => r.status !== 'running'));
  const dir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(
    bgTasksFilePath(projectPath),
    JSON.stringify([...running, ...kept], null, 2),
    'utf-8',
  );
}

type BgTaskRollbackSnapshot = Pick<
  BgTaskRecord,
  | 'parentSessionId'
  | 'status'
  | 'endedAt'
  | 'error'
  | 'claimed'
  | 'resumedAt'
  | 'resumedBy'
  | 'autoResumeCount'
  | 'updatedAt'
>;

// ── 注册表（进程内单例——mirror getDefaultRunStateStore 姿态）──

export class BgTaskRegistry {
  private readonly records = new Map<string, BgTaskRecord>();
  /** taskId → 取消句柄（仅 running 存在；终态即删——controller 是取消通道非状态真相源）。 */
  private readonly controllers = new Map<string, AbortController>();
  /** taskId → 看门狗定时器（CR-6；仅 running 存在，settleTask 清——unref 不驻留事件循环）。 */
  private readonly watchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  /** taskId → 执行轮次代际号（resumeBg / reconcileInterrupted 递增，防止旧悬挂 promise 覆盖新一轮状态）。 */
  private readonly taskEpochs = new Map<string, number>();
  /** 测试重置代际号（__clearForTest 递增，隔离重置前悬挂协程）。 */
  private registryEpoch = 0;

  /**
   * 登记并启动一个后台任务。`input.start` 同步调用（内部建 child session + beginRun + 起飞
   * promise 不 await），返 childSessionId 与终态 outcome promise（**约定永不 reject**——终态经
   * BgTaskOutcome.status 表达，dispatchBackground 保证）。start 同步抛错（如父会话缺失）不登记
   * 直接上抛，不留僵尸 running 行。
   *
   * 容量：同项目 running ≥ MAX_BG_PER_PROJECT → 抛 BgCapacityError（响亮拒绝不排队，V1）。
   * 帽检查与登记同在一个同步段（单线程无 interleaving），不会超发。
   */
  dispatchBg(input: {
    parentSessionId: string;
    projectPath: string;
    role: string;
    prompt: string;
    notify: BgNotifyChannel;
    start: (args: { taskId: string; signal: AbortSignal }) => {
      childSessionId: string;
      outcome: Promise<BgTaskOutcome>;
    };
    /** Actual registry settlement precedes notification; its returned tail belongs to this accepted resource. */
    onSettled?: (args: {
      taskId: string;
      childSessionId: string;
      outcome: BgTaskOutcome;
    }) => Promise<void>;
  }): BgTaskHandle {
    if (isProjectPersistenceSealed(input.projectPath))
      throw new Error('project-restore-in-progress');
    assertProjectPersistenceWritable(input.projectPath);
    const runningCount = this.listByProject(input.projectPath).filter(
      (r) => r.status === 'running',
    ).length;
    if (runningCount >= MAX_BG_PER_PROJECT) {
      throw new BgCapacityError(input.projectPath, runningCount);
    }

    const taskId = `bg_${randomUUID()}`;
    const controller = new AbortController();
    // start 同步段：建 child session + beginRun + promise 起飞。同步抛错 → 无登记无残留（上面）。
    const started = input.start({ taskId, signal: controller.signal });

    const now = Date.now();
    const record: BgTaskRecord = {
      taskId,
      parentSessionId: input.parentSessionId,
      childSessionId: started.childSessionId,
      role: input.role,
      projectPath: input.projectPath,
      promptDigest: input.prompt.slice(0, 120),
      prompt: input.prompt,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      autoResumeCount: 0,
      notify: input.notify,
    };
    this.records.set(taskId, record);
    this.launchAdmittedTask({
      taskId,
      projectPath: input.projectPath,
      role: input.role,
      childSessionId: started.childSessionId,
      outcome: started.outcome,
      controller,
      onSettled: input.onSettled,
      watchdogMessage:
        'bg-tasks: task exceeded watchdog timeout → settle failed (stuck slot protection, CR-6)',
      settlementFailMessage:
        'bg-tasks: actual settlement failed; restore cannot treat an in-flight tail as drained',
    });

    return { taskId, childSessionId: started.childSessionId, role: input.role, status: 'running' };
  }

  get(taskId: string): BgTaskRecord | undefined {
    return this.records.get(taskId);
  }

  /** 某 leader 会话名下的全部任务（登记序——派发顺序）。 */
  listByParent(parentSessionId: string): BgTaskRecord[] {
    return [...this.records.values()].filter((r) => r.parentSessionId === parentSessionId);
  }

  /** 某项目的全部任务（含内存中 hydrated 的重启前历史；登记序）。**比较面归一（CR-7）**：
   * shell agent:bg-tasks handler / cancelBgTasksForProject / 容量帽检查全经本方法——win32
   * 大小写/分隔符漂移路径不再漏匹配（normalizeProjectPathForCompare 词表 mirror shell）。 */
  listByProject(projectPath: string): BgTaskRecord[] {
    const key = normalizeProjectPathForCompare(projectPath);
    return [...this.records.values()].filter(
      (r) => normalizeProjectPathForCompare(r.projectPath) === key,
    );
  }

  /** 全部任务（CR-5：childSessionId 反查面——被删会话可能本身是某后台任务的子会话）。 */
  listAll(): BgTaskRecord[] {
    return [...this.records.values()];
  }

  /**
   * 取消一个后台任务：abort 取消句柄（经 beginRun 链入 runState store controller → child runLoop
   * 既有 abort 路径）。终态由 outcome 链回写（settleTask）——此处**不改状态**，避免与 runLoop 真实
   * 终态竞态双写。已完成/失败/已取消任务取消 → 类型化 already-terminal（AC：响亮不做 no-op）。
   */
  cancel(taskId: string): { ok: true } | { ok: false; reason: 'not-found' | 'already-terminal' } {
    const record = this.records.get(taskId);
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.status !== 'running') return { ok: false, reason: 'already-terminal' };
    this.controllers.get(taskId)?.abort(new DOMException('Aborted', 'AbortError'));
    return { ok: true };
  }

  /**
   * 标记结果已领取（claim 语义 = bg_task_result 调用；幂等——重复领取返 alreadyClaimed:true 不报错，
   * leader 重复查询结果面更友好）。仅 completed 可领（running 未有结果 / 失败取消无「领取」语义）。
   */
  markClaimed(
    taskId: string,
  ):
    | { ok: true; alreadyClaimed: boolean; record: BgTaskRecord }
    | { ok: false; reason: 'not-found' | 'not-completed' } {
    const record = this.records.get(taskId);
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.status !== 'completed') return { ok: false, reason: 'not-completed' };
    assertProjectPersistenceWritable(record.projectPath);
    const alreadyClaimed = record.claimed === true;
    record.claimed = true;
    record.updatedAt = Date.now();
    this.persistProject(record.projectPath);
    return { ok: true, alreadyClaimed, record };
  }

  /**
   * 非破坏性加载项目磁盘上的后台任务记录到内存（不改写正在本进程运行的 running 记录）。
   * 供主力 Agent 状态快照感知与按需 resume 查询使用。
   */
  hydrateProject(projectPath: string): BgTaskRecord[] {
    const disk = loadBgTaskRecords(projectPath);
    if (disk === null) return this.listByProject(projectPath);
    for (const record of disk) {
      if (!this.records.has(record.taskId)) {
        this.records.set(record.taskId, record);
      }
    }
    return this.listByProject(projectPath);
  }

  /**
   * 从断点恢复一个 interrupted / failed（或作者显式指定的 aborted）后台任务：
   * - initiatedBy === 'leader' 时严禁恢复作者取消（aborted）的任务，且强制校验 autoResumeCount < 2 熔断上限；
   * - 复用原 taskId 与原 childSessionId，继续落盘与结算通知生命周期。
   */
  resumeBg(input: {
    taskId: string;
    projectPath?: string;
    initiatedBy?: BgTaskInitiator;
    newParentSessionId?: string;
    start: (args: { taskId: string; record: BgTaskRecord; signal: AbortSignal }) => {
      childSessionId: string;
      outcome: Promise<BgTaskOutcome>;
    };
    onSettled?: (args: {
      taskId: string;
      childSessionId: string;
      outcome: BgTaskOutcome;
    }) => Promise<void>;
  }): ResumeBgTaskResult {
    if (input.projectPath && !this.records.has(input.taskId)) {
      this.hydrateProject(input.projectPath);
    }
    const record = this.records.get(input.taskId);
    if (!record) {
      return {
        ok: false,
        code: 'not-found',
        error: `找不到后台任务 "${input.taskId}"`,
      };
    }
    const initiatedBy: BgTaskInitiator = input.initiatedBy ?? 'author';
    if (record.status === 'aborted' && initiatedBy === 'leader') {
      return {
        ok: false,
        code: 'aborted-by-author',
        error: '该后台任务由作者主动取消，禁止主力 Agent 自动拉起',
        task: { ...record },
      };
    }
    const resumableStatuses: BgTaskStatus[] =
      initiatedBy === 'leader' ? ['interrupted', 'failed'] : ['interrupted', 'failed', 'aborted'];
    if (!resumableStatuses.includes(record.status)) {
      return {
        ok: false,
        code: 'invalid-state',
        error: `后台任务当前状态为 "${record.status}"，不可执行断点续跑`,
        task: { ...record },
      };
    }
    const currentAutoCount = record.autoResumeCount ?? 0;
    if (initiatedBy === 'leader' && currentAutoCount >= MAX_BG_AUTO_RESUME_ATTEMPTS) {
      return {
        ok: false,
        code: 'auto-resume-limit',
        error: `后台任务自动恢复次数已达熔断上限（${currentAutoCount}/${MAX_BG_AUTO_RESUME_ATTEMPTS}），请由作者手动检查或恢复`,
        task: { ...record },
      };
    }
    if (isProjectPersistenceSealed(record.projectPath)) {
      return {
        ok: false,
        code: 'operation-failed',
        error: 'project-restore-in-progress',
        task: { ...record },
      };
    }
    try {
      assertProjectPersistenceWritable(record.projectPath);
    } catch (err) {
      return {
        ok: false,
        code: 'operation-failed',
        error: err instanceof Error ? err.message : String(err),
        task: { ...record },
      };
    }
    const runningCount = this.listByProject(record.projectPath).filter(
      (r) => r.status === 'running',
    ).length;
    if (runningCount >= MAX_BG_PER_PROJECT) {
      return {
        ok: false,
        code: 'capacity-exceeded',
        error: `当前项目并行后台任务已满（${runningCount}/${MAX_BG_PER_PROJECT}），请等待已有任务结束后再恢复`,
        task: { ...record },
      };
    }

    const controller = new AbortController();
    let started: { childSessionId: string; outcome: Promise<BgTaskOutcome> };
    try {
      started = input.start({ taskId: record.taskId, record, signal: controller.signal });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isMissingSession = msg.includes('session-missing') || msg.includes('not found');
      return {
        ok: false,
        code: isMissingSession ? 'session-missing' : 'operation-failed',
        error: msg,
        task: { ...record },
      };
    }

    const prevSnapshot: BgTaskRollbackSnapshot = {
      parentSessionId: record.parentSessionId,
      status: record.status,
      endedAt: record.endedAt,
      error: record.error,
      claimed: record.claimed,
      resumedAt: record.resumedAt,
      resumedBy: record.resumedBy,
      autoResumeCount: record.autoResumeCount,
      updatedAt: record.updatedAt,
    };
    const now = Date.now();
    const reboundParent = input.newParentSessionId?.trim();
    if (reboundParent) record.parentSessionId = reboundParent;
    record.status = 'running';
    record.endedAt = undefined;
    record.error = undefined;
    record.claimed = undefined;
    record.resumedAt = now;
    record.resumedBy = initiatedBy;
    if (initiatedBy === 'leader') record.autoResumeCount = currentAutoCount + 1;
    else if (record.autoResumeCount === undefined) record.autoResumeCount = 0;
    record.updatedAt = now;
    const prevWatchdog = this.watchdogs.get(record.taskId);
    if (prevWatchdog !== undefined) {
      clearTimeout(prevWatchdog);
      this.watchdogs.delete(record.taskId);
    }

    const initialPersistError = this.launchAdmittedTask({
      taskId: record.taskId,
      projectPath: record.projectPath,
      role: record.role,
      childSessionId: started.childSessionId,
      outcome: started.outcome,
      controller,
      onSettled: input.onSettled,
      rollbackSnapshot: prevSnapshot,
      watchdogMessage: 'bg-tasks: resumed task exceeded watchdog timeout → settle failed',
      settlementFailMessage: 'bg-tasks: resumed task settlement failed',
    });

    if (initialPersistError !== undefined) {
      return {
        ok: false,
        code: 'operation-failed',
        error:
          initialPersistError instanceof Error
            ? initialPersistError.message
            : String(initialPersistError),
        task: { ...record },
      };
    }

    const handle: BgTaskHandle = {
      taskId: record.taskId,
      childSessionId: started.childSessionId,
      role: record.role,
      status: 'running',
    };
    return { ok: true, handle, task: { ...record } };
  }

  /**
   * 启动对账（app 重启后 shell 侧逐项目调，W3 接线；形态 mirror reconcileStaleProjectRuns 时序）：
   * 磁盘 running 行改 interrupted 回写（不谎报 running，保留断点供一键恢复或主力 Agent 自动拉起）+
   * 全部记录 hydrate 进内存（completed/failed/aborted 行照常可查——「历史可检视」）。读失败（null）→
   * 不回写不动文件（CR-008：瞬时不可读不热覆写）。返被标 interrupted 的记录。
   */
  reconcileInterrupted(projectPath: string): BgTaskRecord[] {
    assertProjectPersistenceWritable(projectPath);
    const disk = loadBgTaskRecords(projectPath);
    if (disk === null) return [];
    const interrupted: BgTaskRecord[] = [];
    for (const record of disk) {
      if (record.status === 'running' && !this.controllers.has(record.taskId)) {
        const now = Date.now();
        record.status = 'interrupted';
        record.interruptedAt = now;
        record.endedAt = now;
        record.updatedAt = now;
        record.error = record.error ?? '应用重启或异常退出时后台任务未完成，可从断点继续运行';
        interrupted.push(record);
      }
      // 全量 hydrate（若内存中已有活跃 running 控制器则保留内存实时态）。
      if (!this.controllers.has(record.taskId)) {
        this.records.set(record.taskId, record);
        this.taskEpochs.set(record.taskId, (this.taskEpochs.get(record.taskId) ?? 0) + 1);
      }
    }
    if (interrupted.length > 0) {
      this.persistProject(projectPath);
      logger.info(
        { projectPath, count: interrupted.length },
        'bg-tasks: reconciled in-flight bg tasks to interrupted after restart',
      );
    }
    return interrupted;
  }

  /**
   * 作者在恢复横幅显式点击「忽略/放弃」时，安全将 interrupted 记录归档为 aborted 并走统一落盘帽逻辑。
   * 仅允许转写 status === 'interrupted'，绝不误伤正在 running 或已完成记录。
   */
  dismissInterrupted(
    taskId: string,
  ):
    | { ok: true }
    | { ok: false; reason: 'not-found' | 'not-interrupted' | 'operation-failed'; error: string } {
    const record = this.records.get(taskId);
    if (!record) return { ok: false, reason: 'not-found', error: 'bg-task-not-found' };
    if (record.status !== 'interrupted')
      return {
        ok: false,
        reason: 'not-interrupted',
        error: `bg-task-not-interrupted:${record.status}`,
      };
    try {
      assertProjectPersistenceWritable(record.projectPath);
    } catch (err) {
      return {
        ok: false,
        reason: 'operation-failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const now = Date.now();
    record.status = 'aborted';
    record.endedAt = now;
    record.updatedAt = now;
    this.taskEpochs.set(taskId, (this.taskEpochs.get(taskId) ?? 0) + 1);
    this.persistProject(record.projectPath);
    return { ok: true };
  }

  /** 受准入保护的启动与结算单源：先落盘 running 行，成功后再挂 controller 与 30 分钟看门狗；失败即清零残留。 */
  private launchAdmittedTask(args: {
    taskId: string;
    projectPath: string;
    role: string;
    childSessionId: string;
    outcome: Promise<BgTaskOutcome>;
    controller: AbortController;
    onSettled?: (args: {
      taskId: string;
      childSessionId: string;
      outcome: BgTaskOutcome;
    }) => Promise<void>;
    rollbackSnapshot?: BgTaskRollbackSnapshot;
    watchdogMessage: string;
    settlementFailMessage: string;
  }): unknown {
    const { taskId, projectPath, role, childSessionId, controller, rollbackSnapshot } = args;
    const expectedRegistryEpoch = this.registryEpoch;
    const attemptEpoch = (this.taskEpochs.get(taskId) ?? 0) + 1;
    this.taskEpochs.set(taskId, attemptEpoch);
    let initialPersistError: unknown;
    const settlement = withProjectPersistenceAdmission(projectPath, async () => {
      try {
        this.persistProject(projectPath);
      } catch (err) {
        initialPersistError = err;
        this.cleanupFailedLaunch(
          taskId,
          expectedRegistryEpoch,
          attemptEpoch,
          controller,
          err,
          rollbackSnapshot,
        );
        void args.outcome.catch(() => undefined);
        throw err;
      }
      this.controllers.set(taskId, controller);
      let watchdogEpoch: number | undefined;
      let watchdogNotified: Promise<void> | undefined;
      const watchdog = setTimeout(
        AsyncLocalStorage.bind(() => {
          if (
            this.registryEpoch !== expectedRegistryEpoch ||
            this.taskEpochs.get(taskId) !== attemptEpoch
          )
            return;
          watchdogEpoch = attemptEpoch + 1;
          this.taskEpochs.set(taskId, watchdogEpoch);
          logger.warn(
            { taskId, role, projectPath, timeoutMs: BG_TASK_TIMEOUT_MS },
            args.watchdogMessage,
          );
          this.controllers.get(taskId)?.abort(new DOMException('Aborted', 'AbortError'));
          const timeoutOutcome: BgTaskOutcome = {
            status: 'failed',
            error: `后台任务超过 ${Math.round(BG_TASK_TIMEOUT_MS / 60000)} 分钟无终态，已按超时收尾（看门狗强制结算）`,
          };
          try {
            if (!this.settleTask(taskId, timeoutOutcome)) return;
          } catch (err) {
            logger.warn(
              { taskId, projectPath, err: err instanceof Error ? err.message : String(err) },
              'bg-tasks: watchdog settle failed',
            );
            return;
          }
          watchdogNotified = Promise.resolve()
            .then(() => args.onSettled?.({ taskId, childSessionId, outcome: timeoutOutcome }))
            .catch((err: unknown) => {
              logger.warn(
                { taskId, projectPath, err: err instanceof Error ? err.message : String(err) },
                'bg-tasks: watchdog onSettled failed',
              );
            });
        }),
        BG_TASK_TIMEOUT_MS,
      );
      watchdog.unref?.();
      this.watchdogs.set(taskId, watchdog);

      const outcome = await args.outcome.catch(
        (err): BgTaskOutcome => ({
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      if (this.registryEpoch !== expectedRegistryEpoch) return;
      const currentEpoch = this.taskEpochs.get(taskId);
      if (currentEpoch !== attemptEpoch) {
        // 看门狗自身 abort 绝不覆写 failed→aborted 且不二次触发 onSettled；仅未 resume/reconcile 且真终态为 completed 时补录并通知。
        if (
          watchdogEpoch === undefined ||
          currentEpoch !== watchdogEpoch ||
          outcome.status !== 'completed'
        ) {
          if (watchdogNotified) await watchdogNotified;
          return;
        }
        if (watchdogNotified) {
          await watchdogNotified;
          if (
            this.registryEpoch !== expectedRegistryEpoch ||
            this.taskEpochs.get(taskId) !== watchdogEpoch
          )
            return;
        }
      }
      this.settleTask(taskId, outcome, true);
      await args.onSettled?.({ taskId, childSessionId, outcome });
    });
    // The resource boundary retains a rejection for a concurrent restore drain; no unhandled rejection.
    void settlement.catch((error: unknown) => {
      if (initialPersistError === undefined) {
        this.cleanupFailedLaunch(
          taskId,
          expectedRegistryEpoch,
          attemptEpoch,
          controller,
          error,
          rollbackSnapshot,
          true,
        );
      }
      logger.warn(
        { taskId, projectPath, err: error instanceof Error ? error.message : String(error) },
        args.settlementFailMessage,
      );
    });
    return initialPersistError;
  }

  /** 启动阶段落盘失败清理：清看门狗、释放并中止 controller、递增代际并回滚或标记 failed（绝不卡死 running 槽位）。 */
  private cleanupFailedLaunch(
    taskId: string,
    expectedRegistryEpoch: number,
    attemptEpoch: number,
    controller: AbortController,
    err: unknown,
    rollbackSnapshot?: BgTaskRollbackSnapshot,
    onlyIfStillRunning = false,
  ): void {
    if (
      this.registryEpoch !== expectedRegistryEpoch ||
      this.taskEpochs.get(taskId) !== attemptEpoch
    )
      return;
    const record = this.records.get(taskId);
    if (onlyIfStillRunning && record?.status !== 'running') return;
    const watchdog = this.watchdogs.get(taskId);
    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      this.watchdogs.delete(taskId);
    }
    if (this.controllers.get(taskId) === controller) this.controllers.delete(taskId);
    try {
      controller.abort(new DOMException('Aborted', 'AbortError'));
    } catch {
      /* ignore */
    }
    this.taskEpochs.set(taskId, attemptEpoch + 1);
    if (!record) return;
    if (rollbackSnapshot) {
      Object.assign(record, rollbackSnapshot);
    } else {
      const now = Date.now();
      record.status = 'failed';
      record.endedAt = now;
      record.updatedAt = now;
      record.error = err instanceof Error ? err.message : String(err);
    }
  }

  /** 终态回写（outcome 链 / 看门狗唯一调用点）：清看门狗 + 更新记录（互斥清理 result/error）+ 释放取消句柄 + 落盘。
   * 看门狗先行 settle failed 后不接受自触发 abort 覆写，仅未发生 resumeBg/reconcile 前的迟到真 completed 可补录并清空旧 error。 */
  private settleTask(taskId: string, outcome: BgTaskOutcome, strictPersistence = false): boolean {
    const record = this.records.get(taskId);
    if (!record) return false;
    const watchdog = this.watchdogs.get(taskId);
    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      this.watchdogs.delete(taskId);
    }
    this.controllers.delete(taskId);
    const now = Date.now();
    record.status = outcome.status;
    record.endedAt = now;
    record.updatedAt = now;
    record.result = outcome.status === 'completed' ? { content: outcome.content ?? '' } : undefined;
    record.error = outcome.status === 'failed' ? outcome.error : undefined;
    this.persistProject(record.projectPath, strictPersistence);
    return true;
  }

  /** 落盘本项目的内存记录切片（终态超帽先裁内存再写盘——内存/磁盘同帽不漂移）。写失败 graceful。 */
  private persistProject(projectPath: string, strict = false): void {
    assertProjectPersistenceWritable(projectPath);
    const all = this.listByProject(projectPath);
    const running = all.filter((r) => r.status === 'running');
    const { kept, evicted } = applyBgTaskRecordCap(all.filter((r) => r.status !== 'running'));
    for (const record of evicted) {
      this.records.delete(record.taskId);
      logger.warn(
        { taskId: record.taskId, role: record.role, projectPath },
        'bg-tasks: evicted claimed terminal record (LRU cap) — unclaimed records are never evicted (CR-2)',
      );
    }
    if (kept.length > BG_TASK_RECORD_CAP) {
      logger.warn(
        { projectPath, kept: kept.length, cap: BG_TASK_RECORD_CAP },
        'bg-tasks: unclaimed terminal records exceed cap — kept all (results must not be lost, CR-2)',
      );
    }
    try {
      saveBgTaskRecords(projectPath, [...running, ...kept]);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath },
        'bg-tasks: failed to persist bg-tasks.json (in-memory registry unaffected)',
      );
      if (strict) throw err;
    }
  }

  /** Test-only reset（mirror tool/registry __clearForTest——单测隔离模块单例状态）。 */
  __clearForTest(): void {
    this.registryEpoch += 1;
    for (const watchdog of this.watchdogs.values()) clearTimeout(watchdog);
    this.watchdogs.clear();
    this.records.clear();
    this.controllers.clear();
    this.taskEpochs.clear();
  }
}

const defaultBgTaskRegistry = new BgTaskRegistry();

export function getBgTaskRegistry(): BgTaskRegistry {
  return defaultBgTaskRegistry;
}

/** 删 leader 会话级联：abort 该会话名下全部 running 后台任务，返取消数（终态回写走 outcome 链）。 */
export function cancelBgTasksForParent(parentSessionId: string): number {
  const registry = getBgTaskRegistry();
  let cancelled = 0;
  for (const record of registry.listByParent(parentSessionId)) {
    if (registry.cancel(record.taskId).ok) cancelled++;
  }
  return cancelled;
}

/**
 * 删会话级联补面（CR-5）：被删会话可能本身是某后台任务的「子会话」（agent:delete-session 直指
 * child sid——UI 检视图删除入口）——按 childSessionId 匹配 cancel，防「删了子会话其后台 run 仍跑」。
 * listAll 全扫（记录量有界：running ≤ 3/项目 + 终态帽 10，线性扫无性能面）。
 */
export function cancelBgTasksForChildSession(childSessionId: string): number {
  const registry = getBgTaskRegistry();
  let cancelled = 0;
  for (const record of registry.listAll()) {
    if (record.childSessionId === childSessionId && registry.cancel(record.taskId).ok) cancelled++;
  }
  return cancelled;
}

/**
 * 项目关闭/删除级联：abort 该项目全部 running 后台任务，返取消数。生产挂接点在 shell 项目
 * 生命周期（W3 接线——agent 包无项目关闭钩子可挂，能力面先行 + 测试钉语义）。比较面归一
 * （CR-7：经 listByProject 的 normalizeProjectPathForCompare——shell 传大小写/分隔符漂移路径
 * 同样命中）。
 */
export function cancelBgTasksForProject(projectPath: string): number {
  const registry = getBgTaskRegistry();
  let cancelled = 0;
  for (const record of registry.listByProject(projectPath)) {
    if (registry.cancel(record.taskId).ok) cancelled++;
  }
  return cancelled;
}
