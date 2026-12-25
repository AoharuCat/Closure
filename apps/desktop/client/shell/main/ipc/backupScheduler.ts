/**
 * BackupScheduler — automatic debounced Git backup scheduler for project changes
 * (`project.yaml`, chapters, settings, materials). Runs top-level under `withProjectLock`;
 * flush failures never block writing and retry on the next change window.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import fs, { readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import git from 'isomorphic-git';
import { ensureOrisonGitIgnore } from '../fs/localHistory';
import { withProjectLock } from '../fs/projectWriteLock';
import { getLogger } from '../logger';
import { emitRuntimeIncident } from '../observability/incidentSink';
import { createNode as createNodeImpl, isGitRepo, statusCount as statusCountImpl } from './gitIpc';
import { projectWriteKey } from '../fs/projectWriteLock';
import type { NativeRestoreWriteOwner } from '../runtime/piDurable/nativeRestoreAuthorWrite';
import { notifyUI, subscribeToolEventsInternal } from '../core/toolNotify';
import { registerProjectBackupFlusher } from '../core/backupHooks';
import { isShowcaseSandboxTarget } from '../core/showcaseExecutionPolicy';
import { readCachedRawProjectYamlWithSha, subscribeProjectSaved } from '../sync';
/* ── 参数面（design §1.2：V1 无 UI 配置，硬编码合理默认；配置需求 dogfood 后议）── */
/**
 * 防抖窗 = 2 分钟（1–5 分钟量级带中点）：commit 成本全树重哈希亚秒级、写作流无感；
 * 窗内突发（编辑器 1.5s autosave 连发 / 一章链 3–5 次 saveProject）合并为一次节点，
 * Timeline 自动节点密度有界。漏保窗口上限 = 本窗 + maxWait 封顶（分钟级，design 原则）。
 */
export const AUTO_BACKUP_DEBOUNCE_MS = 2 * 60_000;

/**
 * maxWait = 5 分钟：纯防抖在连发变更下会被无限重置（1.5s autosave 不断推迟 flush），
 * 首个挂起变更最多等这么久必须落盘——防饥饿上界（lodash debounce maxWait 同型）。
 */
export const AUTO_BACKUP_MAX_WAIT_MS = 5 * 60_000;

/** 里程碑间隔：每 10 章一个 `milestone/ch-N` tag（epic 口径继承，design D4）。 */
export const AUTO_BACKUP_MILESTONE_EVERY_CHAPTERS = 10;

/**
 * 自动节点消息前缀——W2 Timeline「自动备份可辨识」依赖此约定（design §2.2 / D6），
 * 改前缀须与 W2 消费面对齐。
 */
export const AUTO_BACKUP_MESSAGE_PREFIX = '自动备份 · ';

/** 里程碑 tag 命名（design §1.1：`milestone/ch-N`，N = 章数）。 */
export const AUTO_BACKUP_TAG_PREFIX = 'milestone/ch-';

/** app 退出兜底的有界等待预算（design §1.1：上限 ~2s，超时放弃不强拖退出）。 */
export const AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS = 2_000;

export type BackupFlushReason = 'debounce' | 'close' | 'quit';
type FlushOutcome = 'committed' | 'clean' | 'failed' | 'skipped';

/* ── 可注入时钟（mirror circuitBreaker `_setBreakerClockForTest` 先例）── */

let clock: () => number = () => Date.now();

/** 测试注缝：注入确定性时钟（防抖/maxWait 判定用）；undefined 回落真实时间。 */
export function _setBackupSchedulerClockForTest(fn: (() => number) | undefined): void {
  clock = fn ?? (() => Date.now());
}

/* ── git 依赖注缝（测试替换 + 失败注入；生产 = gitIpc 直调）── */

export interface BackupSchedulerGitDeps {
  isGitRepo(dir: string): Promise<boolean>;
  statusCount(dir: string): Promise<number>;
  createNode(dir: string, message: string, tag?: string): Promise<{ oid: string }>;
  /** CR-1：里程碑 tag 前置存在检查（restore 回退后重越边界防撞号）。 */
  tagExists(dir: string, tag: string): Promise<boolean>;
}

/**
 * 生产 tagExists：isomorphic-git listTags 简查（本模块内小 helper，不在 gitIpc 造大面）；
 * 仅在 isGitRepo 判真后调用（非 repo 会 throw，由调用面的 catch 兜住）。
 */
async function tagExistsImpl(dir: string, tag: string): Promise<boolean> {
  const tags = await git.listTags({ fs, dir });
  return tags.includes(tag);
}

const defaultGitDeps = (): BackupSchedulerGitDeps => ({
  isGitRepo,
  statusCount: statusCountImpl,
  createNode: createNodeImpl,
  tagExists: tagExistsImpl,
});
let gitDeps: BackupSchedulerGitDeps = defaultGitDeps();

/** 测试注缝：替换 git 依赖（慢 flush 模拟 / createNode 失败注入）；无参恢复生产实现。 */
export function _setBackupSchedulerDepsForTest(overrides?: Partial<BackupSchedulerGitDeps>): void {
  gitDeps = overrides ? { ...defaultGitDeps(), ...overrides } : defaultGitDeps();
}

/* ── 会话内状态（per-project）── */

type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * 模块顶层捕获的干净根 AsyncLocalStorage 快照：
 * `noteProjectDataChange` 在 `saveProject` 持锁路径同步武装 `setTimeout`（以及 `performFlush`
 * `finally` 持锁重排）时，借此与父 `withProjectLock` 的 ALS 上下文脱钩，避免定时器在锁尚未
 * 退出前触发时误撞 `project-write-lock-reentrant-deadlock`（同时 100% 保持真实重入死锁保护）。
 */
const runInCleanAsyncContext = AsyncLocalStorage.snapshot();

function scheduleDetachedTimeout(fn: () => void, delayMs: number): TimerHandle {
  const handle = runInCleanAsyncContext(() =>
    setTimeout(() => {
      runInCleanAsyncContext(fn);
    }, delayMs),
  );
  // 不让备份 timer 阻塞进程退出（will-quit 兜底负责 flush，见 main/index 接线）。
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

interface ProjectBackupState {
  /**
   * fs/锁操作路径（首见 raw 的 `path.resolve` 形态，保留大小写）——withProjectLock 键与
   * saveProject / gitHandlers / restoreVersion 的原形态锁对齐（键归一双轨制，见文件头）。
   */
  fsPath: string;
  /** 防抖 timer 句柄（null = 未武装）。 */
  timer: TimerHandle | null;
  /** 本窗首个挂起变更时刻（null = 无挂起变更）——maxWait 判定锚点。 */
  firstPendingAt: number | null;
  /** flush 在途（同步置位，防 timer/兜底/手动重入——同一项目 flush 串行）。 */
  flushing: boolean;
  /** 在途 flush 期间到达的变更：flush 收尾后重开一窗（下窗重试语义）。 */
  pendingAfterFlush: boolean;
  /**
   * 里程碑基线：本会话已评估过的最高章数。锚定 = noteProjectOpened（项目打开时读
   * 当前章数）；未锚定则首 flush 惰性锚定（既有章不产里程碑——防重启后重复打 tag）。
   */
  milestoneBaseline: number | null;
  restoreOwner?: NativeRestoreWriteOwner;
  tail?: Promise<FlushOutcome>;
}

const states = new Map<string, ProjectBackupState>();
/** Stops only this existing scheduler entry. Pending dirty data is protected by the coordinator's real Git node. */
export function sealBackupSchedulerForRestore(owner: NativeRestoreWriteOwner): void {
  const key = projectWriteKey(owner.projectPath);
  const state = states.get(key) ?? {
    fsPath: owner.projectPath,
    timer: null,
    firstPendingAt: null,
    flushing: false,
    pendingAfterFlush: false,
    milestoneBaseline: null,
  };
  if (state.restoreOwner) throw new Error('backup-project-restore-busy');
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.restoreOwner = owner;
  states.set(key, state);
  owner.attach('backup', {
    assertSealed() {
      if (states.get(key) !== state || state.restoreOwner !== owner)
        throw new Error('backup-restore-owner-changed');
    },
    async drain() {
      const result = await state.tail;
      if (result === 'failed') throw new Error('backup-existing-flush-failed');
      if (state.flushing) throw new Error('backup-flush-unjoined');
    },
    release() {
      state.restoreOwner = undefined;
      if (state.firstPendingAt !== null || state.pendingAfterFlush) {
        state.pendingAfterFlush = false;
        noteProjectDataChange(state.fsPath);
      }
    },
  });
}

/* ── 章数读取（里程碑判据）── */

/**
 * project.yaml `novel.chapters` 长度（章 index 是章数权威源——research §3）。刻意**不走
 * local-bff `loadProject`**：它判腐时会改名让位 + 抢救回写（quarantine 副作用）——备份
 * 路径零副作用纪律（备份例程绝不改动项目数据），这里只要一个宽松的长度读：读失败 /
 * 解析失败 → null（本 flush 不打 tag，不失败）。
 */
function readChapterCountLenient(projectPath: string): number | null {
  try {
    const cachedRaw = readCachedRawProjectYamlWithSha(projectPath);
    if (cachedRaw) {
      const chapters = (cachedRaw.doc as { novel?: { chapters?: unknown } }).novel?.chapters;
      return Array.isArray(chapters) ? chapters.length : 0;
    }
    const raw = readFileSync(path.join(projectPath, 'project.yaml'), 'utf8');
    const doc = yaml.parse(raw) as { novel?: { chapters?: unknown } } | null;
    const chapters = doc?.novel?.chapters;
    return Array.isArray(chapters) ? chapters.length : 0;
  } catch {
    return null;
  }
}

function isShowcaseSandboxPath(rawProjectPath: string): boolean {
  try {
    return isShowcaseSandboxTarget(rawProjectPath);
  } catch {
    return false;
  }
}

function hasEnoentError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === 'object') {
      if ((current as { code?: unknown }).code === 'ENOENT') return true;
      const message = (current as { message?: unknown }).message;
      if (typeof message === 'string' && /\bENOENT\b/.test(message)) return true;
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === 'string') {
      return /\bENOENT\b/.test(current);
    } else {
      break;
    }
  }
  return false;
}

function isMissingProjectDirError(err: unknown, fsPath: string): boolean {
  if (!fs.existsSync(fsPath)) return true;
  return hasEnoentError(err);
}

/* ── 触发面入口 ── */

/**
 * 记一次项目数据变更（saveProject 汇聚点 + chapter:changed / file:changed 事件面共用）。
 * **同步、零 await、零 git 调用**——saveProject 的 listener 在持锁路径内触发，这里只
 * 记账 + 武装防抖 timer，git 动作全部推迟到 timer 回调的独立异步链（锁红线，见文件头）。
 */
export function noteProjectDataChange(rawProjectPath: string): void {
  // 空值守卫（CR-4）：resolve('')=cwd 会把 dev 仓当项目（自 commit 事故先例）——零动作零 state。
  if (typeof rawProjectPath !== 'string' || rawProjectPath.trim() === '') return;
  if (isShowcaseSandboxPath(rawProjectPath)) return;
  const key = projectWriteKey(rawProjectPath);
  const fsPath = path.resolve(rawProjectPath);
  const now = clock();
  let state = states.get(key);
  if (!state) {
    state = {
      fsPath,
      timer: null,
      firstPendingAt: null,
      flushing: false,
      pendingAfterFlush: false,
      milestoneBaseline: null,
    };
    states.set(key, state);
  }
  if (state.restoreOwner) {
    state.pendingAfterFlush = true;
    return;
  }
  if (state.flushing) {
    // flush 在途（timer/兜底链已启动）：变更记旗，flush 收尾重开一窗——不与在途 commit 竞写。
    state.pendingAfterFlush = true;
    return;
  }
  if (state.firstPendingAt === null) state.firstPendingAt = now;
  const elapsed = now - state.firstPendingAt;
  if (elapsed >= AUTO_BACKUP_MAX_WAIT_MS) {
    // maxWait 到点：放弃剩余窗口立即 flush（防纯防抖被连发变更无限推迟）——但 defer 到
    // 下个宏任务 tick（CR-5）：listener 同步段保持「零 await、零 git 调用」不变式
    // （saveProject 持锁路径内不同步踢出 IO）；经干净根 ALS 快照脱钩，unref 不阻进程退出。
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = scheduleDetachedTimeout(() => {
      const cur = states.get(key);
      if (!cur) return;
      cur.timer = null;
      void runFlush(key, cur.fsPath, 'debounce');
    }, 0);
    return;
  }
  // 防抖：窗内新变更重置窗口；同时被 maxWait 封顶（remaining 不会越过 maxWait 死线）。
  if (state.timer !== null) clearTimeout(state.timer);
  const remaining = Math.min(AUTO_BACKUP_DEBOUNCE_MS, AUTO_BACKUP_MAX_WAIT_MS - elapsed);
  state.timer = scheduleDetachedTimeout(() => {
    const cur = states.get(key);
    // state 已被 close 逐 key 摘除（CR-3）：不再 flush——已关项目零 zombie commit。
    if (!cur) return;
    cur.timer = null;
    void runFlush(key, cur.fsPath, 'debounce');
  }, remaining);
}

/**
 * 项目打开（project:watch 挂点）：重置会话状态 + 锚定里程碑基线（当前章数）。基线读
 * 失败（如 project.yaml 未就绪）→ null，首 flush 惰性锚定。同步小文件读（毫秒级）。
 *
 * C4.2 W2（design §2.1 / D3）：打开期幂等确保 `.orison/.gitignore='*'` 在位——.orison
 * 整体排除在 git 备份面外（D3 覆盖面），localHistory 首快照才懒建的旧语义升级为打开期
 * 确保（research 实测三真机项目「两无一有」的不一致由此统一修复；防 sessions jsonl 入树，
 * R2 #26 形态）。幂等写，重复调用零副作用（已有 `*` 不改 mtime）；失败不阻塞打开。
 */
export function noteProjectOpened(rawProjectPath: string, knownChapterCount?: number): void {
  // 空值守卫（CR-4）：同 noteProjectDataChange——零动作零 state 零 ignore 写。
  if (typeof rawProjectPath !== 'string' || rawProjectPath.trim() === '') return;
  if (isShowcaseSandboxPath(rawProjectPath)) return;
  const key = projectWriteKey(rawProjectPath);
  const fsPath = path.resolve(rawProjectPath);
  const prev = states.get(key);
  if (prev?.restoreOwner) throw new Error('backup-project-restore-sealed');
  ensureOrisonGitIgnore(fsPath);
  const baseline =
    typeof knownChapterCount === 'number' &&
    Number.isFinite(knownChapterCount) &&
    knownChapterCount >= 0
      ? Math.floor(knownChapterCount)
      : readChapterCountLenient(fsPath);
  if (prev) {
    const hadPending =
      prev.timer !== null || prev.firstPendingAt !== null || prev.pendingAfterFlush;
    if (prev.timer !== null) {
      clearTimeout(prev.timer);
      prev.timer = null;
    }
    prev.fsPath = fsPath;
    prev.firstPendingAt = null;
    prev.milestoneBaseline = baseline;
    if (prev.flushing) {
      // 保留在途 flushing / tail 防重入锁状态，绝不以 flushing:false 新对象覆盖导致并发双 flush。
      if (hadPending) prev.pendingAfterFlush = true;
      return;
    }
    prev.pendingAfterFlush = false;
    if (hadPending) {
      // 重 watch 时旧 state 有挂起变更（CR-8）：在原 state 上 fire-and-forget 即时 flush（不阻塞打开），
      // 挂起变更不丢且 flushing/tail 锁留在同一 state 上。
      void flushProjectNow(rawProjectPath, 'close');
    }
    return;
  }
  states.set(key, {
    fsPath,
    timer: null,
    firstPendingAt: null,
    flushing: false,
    pendingAfterFlush: false,
    milestoneBaseline: baseline,
  });
}

/**
 * Wave 7 M9: Called when a semantic milestone / safety-anchor / surgical checkpoint commit
 * has just staged and committed the current working tree. Clears any armed debounce timer
 * and pending window so BackupScheduler does not emit a redundant mechanical auto-backup
 * node 2 minutes later (while respecting in-flight flushes and restore seals).
 */
export function noteSemanticCheckpointCommitted(
  rawProjectPath: string,
  committedChapterCount?: number,
): void {
  if (typeof rawProjectPath !== 'string' || rawProjectPath.trim() === '') return;
  if (isShowcaseSandboxPath(rawProjectPath)) return;
  const key = projectWriteKey(rawProjectPath);
  const state = states.get(key);
  if (!state || state.restoreOwner) return;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (!state.flushing) {
    state.firstPendingAt = null;
    state.pendingAfterFlush = false;
  }
  const nextCount =
    typeof committedChapterCount === 'number' &&
    Number.isFinite(committedChapterCount) &&
    committedChapterCount >= 0
      ? Math.floor(committedChapterCount)
      : readChapterCountLenient(state.fsPath);
  if (nextCount !== null) {
    state.milestoneBaseline = nextCount;
  }
}

/* ── flush ── */

/**
 * flush 核心：dirty 前置检查（无变更不动作——不虚发）→ 里程碑判定 → 锁内 createNode
 * → 事件如实。全捕获：失败只发事件 + 日志，绝不上抛（备份不阻塞写作流，design §5）。
 */
async function runFlush(
  key: string,
  fsPath: string,
  reason: BackupFlushReason,
  commitNote?: string,
): Promise<FlushOutcome> {
  if (isShowcaseSandboxPath(fsPath)) return 'skipped';
  let state = states.get(key);
  if (!state) {
    state = {
      fsPath,
      timer: null,
      firstPendingAt: null,
      flushing: false,
      pendingAfterFlush: false,
      milestoneBaseline: null,
    };
    states.set(key, state);
  }
  if (state.restoreOwner || state.flushing) return 'skipped';
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.firstPendingAt = null;
  // 同步置位（首个 await 之前）：noteProjectDataChange 的重入判定无竞态窗口。
  state.flushing = true;
  // Admission precedes the first async repo/status read. Existing accepted work can then drain under a later restore seal.
  const exec = withProjectLock(state.fsPath, () =>
    performFlush(key, state!.fsPath, state!, reason, commitNote),
  ).catch((error): FlushOutcome => {
    state!.flushing = false;
    if (isMissingProjectDirError(error, state!.fsPath)) {
      return 'skipped';
    }
    const message = error instanceof Error ? error.message : String(error);
    notifyBackupEvent(state!.fsPath, {
      status: 'failed',
      files: 0,
      tagged: false,
      reason,
      message,
    });
    return 'failed';
  });
  state.tail = exec;
  inflightFlushes.add(exec);
  try {
    return await exec;
  } finally {
    inflightFlushes.delete(exec);
    if (state.tail === exec) state.tail = undefined;
  }
}

/** 在途 flush 集（测试确定性收口用——timer 回调的 void 链由此可 await）。 */
const inflightFlushes = new Set<Promise<FlushOutcome>>();

/** 测试注缝：等待全部在途 flush 落定（真实 fs/git IO 不受 fake timer 控制，断言前收口）。 */
export async function _waitForBackupFlushSettleForTest(): Promise<void> {
  while (inflightFlushes.size > 0) {
    await Promise.all([...inflightFlushes]);
  }
}

async function performFlush(
  key: string,
  fsPath: string,
  state: ProjectBackupState,
  reason: BackupFlushReason,
  commitNote?: string,
): Promise<FlushOutcome> {
  try {
    // 若项目目录已删除/不存在（如退出临时或已删除项目），按 skipped 静默收口，不上报失败告警。
    if (!fs.existsSync(fsPath)) return 'skipped';

    // 版本管理未开（opt-in 前的存量/导入目录）= 常态跳过，不算失败。
    let isRepo = false;
    try {
      isRepo = await gitDeps.isGitRepo(fsPath);
    } catch {
      isRepo = false;
    }
    if (!isRepo) return 'clean';

    let dirty: number;
    try {
      dirty = await gitDeps.statusCount(fsPath);
    } catch (err) {
      if (isMissingProjectDirError(err, fsPath)) return 'skipped';
      throw new Error(`git status 检查失败: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    if (dirty <= 0) return 'clean'; // 无变更不动作（不虚发）

    // 里程碑判定（commit 前，CR-1+CR-2）：基线惰性锚定 → **floor 越界比较**——跨过
    // 10 章边界即打跨线处的 tag（straddle 跳窗 8→13 也补打 ch-10，不要求精确命中 %10）。
    const chapters = readChapterCountLenient(fsPath);
    if (state.milestoneBaseline === null) state.milestoneBaseline = chapters;
    let tag: string | undefined;
    if (
      chapters !== null &&
      state.milestoneBaseline !== null &&
      chapters > 0 &&
      Math.floor(chapters / AUTO_BACKUP_MILESTONE_EVERY_CHAPTERS) >
        Math.floor(state.milestoneBaseline / AUTO_BACKUP_MILESTONE_EVERY_CHAPTERS)
    ) {
      tag = `${AUTO_BACKUP_TAG_PREFIX}${Math.floor(chapters / AUTO_BACKUP_MILESTONE_EVERY_CHAPTERS) * AUTO_BACKUP_MILESTONE_EVERY_CHAPTERS}`;
      // tag 前置存在检查（CR-1）：restore 回退后再越同一边界时 tag 已在——isomorphic-git
      // git.tag 撞号 throw 会让整个 createNode 失败、baseline 不前进 → 每次 flush 撞号
      // 死循环。已存在 → 跳过 tag 照常 commit。
      let tagAlreadyExists = false;
      try {
        tagAlreadyExists = await gitDeps.tagExists(fsPath, tag);
      } catch (err) {
        // 存在性查询失败：保守照打（撞号由 createNode 失败面如实上报，不静默吞）。
        getLogger().warn(
          { projectPath: fsPath, tag, err: err instanceof Error ? err.message : String(err) },
          'backup scheduler: milestone tag existence check failed (attempting tag anyway)',
        );
      }
      if (tagAlreadyExists) {
        getLogger().info(
          { projectPath: fsPath, skippedTag: tag, reason },
          'backup scheduler: milestone tag already exists — committing without tag (restore re-cross?)',
        );
        tag = undefined;
      }
    }

    const note = commitNote?.trim();
    const message = note
      ? `${AUTO_BACKUP_MESSAGE_PREFIX}${note}（${dirty} 个文件变更）`
      : `${AUTO_BACKUP_MESSAGE_PREFIX}${dirty} 个文件变更`;
    // 顶级获取项目写锁（独立异步链，不嵌套于 saveProject 持锁路径——无重入死锁）；
    // 与 agent git_commit / Timeline createNode 串行，防并发 commit 孤儿化（gitHandlers
    // gitCommitHandler 同款纪律）。
    await gitDeps.createNode(fsPath, message, tag);
    if (chapters !== null) state.milestoneBaseline = chapters;
    getLogger().info(
      { projectPath: fsPath, files: dirty, tagged: tag ?? null, reason },
      'backup scheduler: auto backup node committed',
    );
    notifyBackupEvent(fsPath, {
      status: 'committed',
      files: dirty,
      tagged: tag !== undefined,
      reason,
    });
    return 'committed';
  } catch (err) {
    if (isMissingProjectDirError(err, fsPath)) {
      getLogger().info(
        { projectPath: fsPath, reason },
        'backup scheduler: project directory no longer exists — auto backup skipped',
      );
      return 'skipped';
    }
    const message = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { projectPath: fsPath, err: message, reason },
      'backup scheduler: auto backup failed (writing flow unaffected, retries next window)',
    );
    emitRuntimeIncident({
      projectPath: fsPath,
      subsystem: 'backup',
      category: 'degraded',
      tier: 'C',
      dedupeKey: 'backup:auto-failed',
      title: '定时自动备份失败',
      summary: message,
      errorMessage: message,
    });
    notifyBackupEvent(fsPath, { status: 'failed', files: 0, tagged: false, reason, message });
    return 'failed';
  } finally {
    state.flushing = false;
    if (state.pendingAfterFlush && !state.restoreOwner) {
      state.pendingAfterFlush = false;
      // 重排守卫（CR-3）：仅当 state 仍是登记态且目录仍存在才重开一窗——已关/已删项目零 zombie timer。
      if (states.get(key) === state && fs.existsSync(fsPath)) noteProjectDataChange(state.fsPath);
    }
  }
}

/** 事件发射（备份动作结果如实——运行阶段可见性原则）。发射失败只记日志，不影响 flush 结果。 */
function notifyBackupEvent(
  key: string,
  payload: {
    status: 'committed' | 'failed';
    files: number;
    tagged: boolean;
    reason: BackupFlushReason;
    message?: string;
  },
): void {
  try {
    notifyUI({ type: 'backup:auto', projectPath: key, ...payload });
  } catch (err) {
    getLogger().warn({ projectPath: key, err }, 'backup scheduler: event emit failed');
  }
}

/** 即时 flush（放弃防抖窗）：项目关闭 / app 退出 / maxWait 到点走这里。 */
export async function flushProjectNow(
  rawProjectPath: string,
  reason: BackupFlushReason,
): Promise<FlushOutcome> {
  // 空值守卫（CR-4）：resolve('')=cwd 会把 dev 仓当项目自 commit——显式 skipped。
  if (typeof rawProjectPath !== 'string' || rawProjectPath.trim() === '') return 'skipped';
  if (isShowcaseSandboxPath(rawProjectPath)) return 'skipped';
  const key = projectWriteKey(rawProjectPath);
  const fsPath = path.resolve(rawProjectPath);
  const state = states.get(key);
  if (state) {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.firstPendingAt = null;
  }
  return runFlush(key, fsPath, reason);
}

/**
 * 写前瞬时 Git 检查点：跳过 2 分钟防抖，在非 00000 沙盒且存在未提交改动时立即打一次本地 checkpoint。
 * 静默容错，绝不抛错阻塞后续写盘。
 */
export async function flushProjectBackupNow(projectPath: string, reason: string): Promise<void> {
  try {
    if (typeof projectPath !== 'string' || projectPath.trim() === '') return;
    if (isShowcaseSandboxPath(projectPath)) return;
    const key = projectWriteKey(projectPath);
    const fsPath = path.resolve(projectPath);
    const state = states.get(key);
    if (state?.restoreOwner) return;
    if (state?.tail) {
      await state.tail.catch(() => undefined);
    }
    await runFlush(key, fsPath, 'debounce', reason);
  } catch (err) {
    getLogger().warn(
      { projectPath, reason, err: err instanceof Error ? err.message : String(err) },
      'backup scheduler: pre-write instant checkpoint failed silently',
    );
  }
}

/**
 * 项目关闭/切换兜底（project:unwatch 挂点）：逐项目即时 flush（放弃防抖窗），flush 完
 * **逐 key 摘除**该项目会话状态（CR-3：替代尾部整表 clear——快照建立后循环内新到的项目
 * state 不被误清〔Edge#3，下一轮照常〕；被摘项目的残留武装 timer 经回调的存在性守卫
 * 失效 → 已关项目零 zombie commit）。串行执行（单项目亚秒级，项目数小）。
 */
async function drainAndFlushState(
  key: string,
  state: ProjectBackupState,
  reason: BackupFlushReason,
  shouldAbort?: () => boolean,
): Promise<void> {
  if (state.restoreOwner || shouldAbort?.()) return;
  let sawInflight = false;
  let hadPending = state.pendingAfterFlush;
  while (state.flushing && state.tail && !state.restoreOwner) {
    sawInflight = true;
    await state.tail.catch(() => undefined);
    if (shouldAbort?.()) return;
    if (state.pendingAfterFlush || state.timer !== null || state.firstPendingAt !== null) {
      hadPending = true;
    }
  }
  if (state.restoreOwner || shouldAbort?.()) return;
  if (
    !sawInflight ||
    hadPending ||
    state.pendingAfterFlush ||
    state.timer !== null ||
    state.firstPendingAt !== null
  ) {
    state.pendingAfterFlush = false;
    await runFlush(key, state.fsPath, reason);
  }
}

export async function flushAllPendingForClose(): Promise<void> {
  for (const [key, state] of [...states]) {
    await drainAndFlushState(key, state, 'close');
    if (!state.restoreOwner) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      states.delete(key);
    }
  }
}

/** will-quit 判定：是否有待 flush 的备份面（挂起变更 / 在途 flush / 武装 timer）。 */
export function hasBackupSchedulerPendingWork(): boolean {
  for (const state of states.values()) {
    if (
      state.flushing ||
      state.pendingAfterFlush ||
      state.timer !== null ||
      state.firstPendingAt !== null
    )
      return true;
  }
  return false;
}

/**
 * app 退出兜底 flush：有界等待（预算内跑完或超时放弃——丢失的那次由下次启动后首个
 * 触发窗补拍，design §5）。返回的 promise 恒 resolve（内部全捕获），绝不拖住退出链。
 */
export function flushAllForQuitWithBudget(
  budgetMs: number = AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS,
): Promise<void> {
  let timedOut = false;
  const flushAll = (async () => {
    for (const [key, state] of [...states]) {
      if (timedOut) break;
      await drainAndFlushState(key, state, 'quit', () => timedOut);
    }
  })();
  let budgetTimer: TimerHandle | null = null;
  const budget = new Promise<void>((resolve) => {
    budgetTimer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, budgetMs);
  });
  return Promise.race([flushAll.catch(() => undefined), budget]).finally(() => {
    if (budgetTimer !== null) {
      clearTimeout(budgetTimer);
      budgetTimer = null;
    }
  });
}

/* ── 接线与测试复位 ── */

let wired = false;
const unwireFns: Array<() => void> = [];

/**
 * 生产接线（main/index.ts registerAllIpc 恰调一次，幂等守卫）：
 * - saveProject 汇聚点（规划数据变更主面——手编 / agent patch / 派生全覆盖）；
 * - toolNotify 内部事件面（chapter:changed / file:changed——章正文与编辑器写盘并面；
 *   其他事件类型忽略——git:changed 是备份动作自身的后果，消费会自触发成环）。
 */
export function wireBackupScheduler(): void {
  if (wired) return;
  wired = true;
  unwireFns.push(subscribeProjectSaved((projectPath) => noteProjectDataChange(projectPath)));
  unwireFns.push(
    subscribeToolEventsInternal((event) => {
      if (event.type === 'chapter:changed' || event.type === 'file:changed') {
        noteProjectDataChange(event.projectPath);
      }
    }),
  );
}

/** 测试复位：清状态/timer/注缝 + 撤接线。 */
export function stopBackupSchedulerForTest(): void {
  for (const state of states.values()) {
    if (state.timer !== null) clearTimeout(state.timer);
  }
  states.clear();
  gitDeps = defaultGitDeps();
  _setBackupSchedulerClockForTest(undefined);
  while (unwireFns.length > 0) {
    unwireFns.pop()?.();
  }
  wired = false;
}
registerProjectBackupFlusher(flushProjectBackupNow);
