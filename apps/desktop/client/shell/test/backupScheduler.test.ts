/**
 * C4.2 W1：BackupScheduler（自动备份节拍）——全部注入时钟（fake timers + 可注缝
 * clock），不睡真实时间。真 repo 夹具走 os.tmpdir()（cwd 在 Closure 仓库内会让
 * findRoot 攀到外层 repo——mirror gitCreateNodeDeletion.test.ts）。
 *
 * statusMatrix 无 racy-git 防御（同尺寸同秒改写误报未变——gitIpc stageAllChanges
 * 注释实钉），本文件的变更写法一律**改尺寸**（追加/增删行），防 dirty 前置检查误判
 * clean 把测试前提掏空。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

// backupScheduler 静态 import subscribeProjectSaved——mock 掉 local-bff（避免整包
// 加载），捕获 listener 供 saveProject 汇聚点测试驱动。
const hoisted = vi.hoisted(() => ({
  savedListeners: new Set<(projectPath: string) => void>(),
}));
vi.mock('../main/sync', () => ({
  readCachedRawProjectYamlWithSha: () => null,
  subscribeProjectSaved: (listener: (projectPath: string) => void) => {
    hoisted.savedListeners.add(listener);
    return () => {
      hoisted.savedListeners.delete(listener);
    };
  },
}));

import {
  createNode as realCreateNode,
  initRepo,
  isGitRepo as realIsGitRepo,
} from '../main/ipc/gitIpc';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  notifyUI,
  subscribeToolEventsInternal,
  type ToolEvent,
} from '@closure/shell-core/core/toolNotify';
import {
  AUTO_BACKUP_DEBOUNCE_MS,
  AUTO_BACKUP_MAX_WAIT_MS,
  AUTO_BACKUP_MESSAGE_PREFIX,
  AUTO_BACKUP_TAG_PREFIX,
  flushProjectBackupNow,
  _setBackupSchedulerClockForTest,
  _setBackupSchedulerDepsForTest,
  _waitForBackupFlushSettleForTest,
  flushAllForQuitWithBudget,
  flushAllPendingForClose,
  flushProjectNow,
  hasBackupSchedulerPendingWork,
  noteProjectDataChange,
  noteProjectOpened,
  stopBackupSchedulerForTest,
  wireBackupScheduler,
} from '../main/ipc/backupScheduler';

const TEST_ROOT = path.join(os.tmpdir(), 'closure-backup-scheduler');

/** 写 project.yaml（chapters 数量决定 novel.chapters 长度；junk 追加用于纯脏化改尺寸）。 */
function writeProjectYaml(dir: string, chapters: number, junk = ''): void {
  const list = Array.from(
    { length: chapters },
    (_, i) => `    - title: ch${i + 1}\n      status: draft`,
  );
  const body = `meta:\n  name: t\nnovel:\n  chapters:\n${list.join('\n')}${junk}`;
  writeFileSync(path.join(dir, 'project.yaml'), body, 'utf8');
}

function makeProject(name: string, chapters: number): string {
  const dir = path.join(TEST_ROOT, name);
  mkdirSync(dir, { recursive: true });
  writeProjectYaml(dir, chapters);
  return dir;
}

async function commitCount(dir: string): Promise<number> {
  return git.log({ fs, dir, depth: 100 }).then((l) => l.length);
}

async function headMessage(dir: string): Promise<string> {
  const log = await git.log({ fs, dir, depth: 1 });
  return log[0].commit.message;
}

async function listTags(dir: string): Promise<string[]> {
  return git.listTags({ fs, dir });
}

describe('BackupScheduler（C4.2 W1 自动备份节拍）', () => {
  const events: ToolEvent[] = [];
  let unsubscribeEvents: (() => void) | undefined;

  beforeEach(() => {
    rmRootSafe();
    mkdirSync(TEST_ROOT, { recursive: true });
    events.length = 0;
    unsubscribeEvents = subscribeToolEventsInternal((e) => events.push(e));
    vi.useFakeTimers();
  });

  afterEach(async () => {
    unsubscribeEvents?.();
    unsubscribeEvents = undefined;
    await _waitForBackupFlushSettleForTest();
    stopBackupSchedulerForTest();
    vi.useRealTimers();
    rmRootSafe();
  });

  function rmRootSafe(): void {
    try {
      fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    } catch {
      /* best-effort（Windows 句柄竞态，tmpdir 残留无害） */
    }
  }

  /** fake timers 下推进窗口并等真实 git IO 落定（advanceTimersByTimeAsync 只让微任务， */
  /** 真实 fs 回调需要额外收口——_waitForBackupFlushSettleForTest 是确定性等待）。 */
  async function advanceAndSettle(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await _waitForBackupFlushSettleForTest();
  }

  it('防抖窗到点自动 commit——消息带「自动备份 · 」前缀（W2 Timeline 辨识约定）', async () => {
    const dir = makeProject('debounce-basic', 3);
    await initRepo(dir);
    writeProjectYaml(dir, 3, '\n# touched'); // 改尺寸脏化
    noteProjectDataChange(dir);
    expect(hasBackupSchedulerPendingWork()).toBe(true);
    expect(await commitCount(dir)).toBe(1); // 窗未到：只有 initRepo 首节点

    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);

    expect(await commitCount(dir)).toBe(2);
    expect(await headMessage(dir)).toContain(AUTO_BACKUP_MESSAGE_PREFIX);
    const backupEvents = events.filter((e) => e.type === 'backup:auto');
    expect(backupEvents).toHaveLength(1);
    const evt = backupEvents[0] as Extract<ToolEvent, { type: 'backup:auto' }>;
    expect(evt.status).toBe('committed');
    expect(evt.files).toBe(1);
    expect(evt.reason).toBe('debounce');
    expect(evt.projectPath).toBe(path.resolve(dir));
  });

  it('窗内突发合并——多次变更只产生一个自动节点', async () => {
    const dir = makeProject('debounce-merge', 2);
    await initRepo(dir);
    for (let i = 1; i <= 3; i++) {
      writeProjectYaml(dir, 2, `\n# burst-${i}`);
      noteProjectDataChange(dir);
      await vi.advanceTimersByTimeAsync(10_000); // 窗内间隔（< 2min），窗口被重置
    }
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(2); // init + 1 个自动节点
  });

  it('防抖重置——窗内新变更推迟 flush（纯防抖语义）', async () => {
    const dir = makeProject('debounce-reset', 1);
    await initRepo(dir);
    writeProjectYaml(dir, 1, '\n# a');
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS - 5_000);
    expect(await commitCount(dir)).toBe(1); // 未到窗

    writeProjectYaml(dir, 1, '\n# a\n# b');
    noteProjectDataChange(dir); // 重置窗口
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS - 4_000);
    expect(await commitCount(dir)).toBe(1); // 距第二次变更 < 窗

    await advanceAndSettle(5_000);
    expect(await commitCount(dir)).toBe(2);
  });

  it('maxWait 防饥饿——连发变更下首个挂起变更到 maxWait 必 flush', async () => {
    const dir = makeProject('max-wait', 1);
    await initRepo(dir);
    let fakeNow = 0;
    _setBackupSchedulerClockForTest(() => fakeNow);

    writeProjectYaml(dir, 1, '\n# first');
    noteProjectDataChange(dir);
    // 连发：每 45s 一次变更（< 2min 防抖窗——纯防抖会被无限推迟），fakeNow 与 fake
    // timers 同步推进。
    for (let i = 1; i <= 6; i++) {
      fakeNow += 45_000;
      await advanceAndSettle(45_000);
      writeProjectYaml(dir, 1, `\n# burst-${i}`);
      noteProjectDataChange(dir);
    }
    expect(await commitCount(dir)).toBe(1); // 270s < maxWait(300s)：仍挂起

    fakeNow += 45_000; // 315s ≥ maxWait(300s)
    writeProjectYaml(dir, 1, '\n# burst-7');
    // 此刻 noteChange 判 elapsed ≥ maxWait → defer 到下个宏任务 tick 再 flush（同步段
    // 零 git 调用——CR-5；armed debounce timer 同时被 defer 句柄替换）。
    noteProjectDataChange(dir);
    await vi.advanceTimersByTimeAsync(1);
    await _waitForBackupFlushSettleForTest();
    expect(await commitCount(dir)).toBe(2);
    expect(AUTO_BACKUP_MAX_WAIT_MS).toBe(5 * 60_000);
  });

  it('maxWait 到点 defer 化——listener 同步段零 git 调用，下个宏任务 tick 才 flush（CR-5）', async () => {
    const dir = makeProject('maxwait-defer', 1);
    await initRepo(dir);
    let fakeNow = 0;
    _setBackupSchedulerClockForTest(() => fakeNow);
    let isGitRepoCalls = 0;
    _setBackupSchedulerDepsForTest({
      isGitRepo: async (d) => {
        isGitRepoCalls += 1;
        return realIsGitRepo(d);
      },
    });

    writeProjectYaml(dir, 1, '\n# first');
    noteProjectDataChange(dir); // firstPendingAt = 0（armed timer 同步建立）
    fakeNow = AUTO_BACKUP_MAX_WAIT_MS;
    writeProjectYaml(dir, 1, '\n# first\n# second');
    expect(isGitRepoCalls).toBe(0);
    noteProjectDataChange(dir); // elapsed ≥ maxWait → defer 分支
    expect(isGitRepoCalls).toBe(0); // 同步段零 git 调用（红线恢复——内联 flush 时代此处已 >0）

    await vi.advanceTimersByTimeAsync(1); // 下个宏任务 tick
    await _waitForBackupFlushSettleForTest();
    expect(isGitRepoCalls).toBe(1); // flush 恰跑一次
    expect(await commitCount(dir)).toBe(2);
  });

  it('不虚发——dirty 为零不动作（无 commit、无失败事件）', async () => {
    const dir = makeProject('no-op-clean', 2);
    await initRepo(dir);
    noteProjectDataChange(dir); // 无任何真实变更（如事件噪声）
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(1);
    expect(events.filter((e) => e.type === 'backup:auto')).toHaveLength(0);
  });

  it('版本管理未开（非 repo）——常态静默跳过，不算失败', async () => {
    const dir = makeProject('no-repo', 1); // 不 initRepo
    writeProjectYaml(dir, 1, '\n# dirty');
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(events.filter((e) => e.type === 'backup:auto')).toHaveLength(0);
  });

  it('milestone——会话内新章 floor 越界打 milestone/ch-N tag（10 章整点位）', async () => {
    const dir = makeProject('milestone-new', 9);
    await initRepo(dir);
    noteProjectOpened(dir); // 基线 = 9
    writeProjectYaml(dir, 10); // 新章（多一行，尺寸必变）
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(2);
    expect(await listTags(dir)).toContain(`${AUTO_BACKUP_TAG_PREFIX}10`);
    const evt = events.find((e) => e.type === 'backup:auto') as Extract<
      ToolEvent,
      { type: 'backup:auto' }
    >;
    expect(evt.tagged).toBe(true);
  });

  it('milestone straddle 跳窗——8→13→18→23 每跳补打跨过的 tag，未越界跳零 tag（CR-2）', async () => {
    const dir = makeProject('milestone-straddle', 8);
    await initRepo(dir);
    noteProjectOpened(dir); // 基线 = 8

    // 8→13：floor(13/10)=1 > floor(8/10)=0 → 补打跨过的 ch-10（不要求精确命中 %10）
    writeProjectYaml(dir, 13);
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await listTags(dir)).toContain(`${AUTO_BACKUP_TAG_PREFIX}10`);

    // 13→18：floor 1 = 1（同十位段内）→ 不打 tag、不重复
    writeProjectYaml(dir, 18);
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect((await listTags(dir)).sort()).toEqual([`${AUTO_BACKUP_TAG_PREFIX}10`]);

    // 18→23：floor(23/10)=2 > 1 → 补打 ch-20
    writeProjectYaml(dir, 23);
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect((await listTags(dir)).sort()).toEqual([
      `${AUTO_BACKUP_TAG_PREFIX}10`,
      `${AUTO_BACKUP_TAG_PREFIX}20`,
    ]);
    expect(await commitCount(dir)).toBe(4); // init + 3 次自动节点
  });

  it('tag 已存在——commit 成功、零新 tag、零失败事件（CR-1 防撞号死循环）', async () => {
    const dir = makeProject('milestone-tag-exists', 9);
    await initRepo(dir);
    // 模拟 restore 回退后重越边界：milestone/ch-10 已在库（轻量 ref 直写，防撞号 throw 形态）
    const headOid = await git.resolveRef({ fs, dir, ref: 'HEAD' });
    await git.writeRef({ fs, dir, ref: `refs/tags/${AUTO_BACKUP_TAG_PREFIX}10`, value: headOid });
    noteProjectOpened(dir); // 基线 = 9
    writeProjectYaml(dir, 10);
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);

    expect(await commitCount(dir)).toBe(2); // commit 照常（不因 tag 撞号失败）
    expect(await headMessage(dir)).toContain(AUTO_BACKUP_MESSAGE_PREFIX);
    expect(await listTags(dir)).toEqual([`${AUTO_BACKUP_TAG_PREFIX}10`]); // 零新 tag（跳过而非重复打）
    const backupEvents = events.filter((e) => e.type === 'backup:auto') as Array<
      Extract<ToolEvent, { type: 'backup:auto' }>
    >;
    expect(backupEvents).toHaveLength(1);
    expect(backupEvents[0].status).toBe('committed');
    expect(backupEvents[0].tagged).toBe(false); // 跳过 tag 照常 commit
    expect(events.filter((e) => e.type === 'backup:auto' && e.status === 'failed')).toHaveLength(0);
  });

  it('milestone——floor 未越界不打 tag（同十位段内编辑）；真越界再打', async () => {
    const dir = makeProject('milestone-flat', 10);
    await initRepo(dir);
    noteProjectOpened(dir); // 基线 = 10
    writeProjectYaml(dir, 10, '\n# edit-only'); // 脏但章数不变
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(2); // committed
    expect(await listTags(dir)).not.toContain(`${AUTO_BACKUP_TAG_PREFIX}10`); // floor 1 = 1 → 无 tag

    writeProjectYaml(dir, 20); // 新章到 20
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await listTags(dir)).toContain(`${AUTO_BACKUP_TAG_PREFIX}20`);
  });

  it('会话基线惰性锚定——未经 noteProjectOpened 时既有章不产里程碑', async () => {
    const dir = makeProject('milestone-lazy', 10);
    await initRepo(dir);
    // 刻意不调 noteProjectOpened：首 flush 惰性锚定基线 = 当前 10 → 10 > 10 假 → 无 tag
    writeProjectYaml(dir, 10, '\n# no-open');
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(2);
    expect(await listTags(dir)).toHaveLength(0);
  });

  it('项目关闭兜底——放弃防抖窗即时 flush 并清会话状态', async () => {
    const dir = makeProject('close-flush', 2);
    await initRepo(dir);
    writeProjectYaml(dir, 2, '\n# pending');
    noteProjectDataChange(dir);
    expect(hasBackupSchedulerPendingWork()).toBe(true);

    await flushAllPendingForClose(); // 不推进 timer——兜底即时 flush
    expect(await commitCount(dir)).toBe(2);
    expect(hasBackupSchedulerPendingWork()).toBe(false);
  });

  it('close flush 在途到变更——close 后零 zombie timer commit（CR-3）', async () => {
    const dir = makeProject('close-zombie', 2);
    await initRepo(dir);
    let release!: (v: number) => void;
    const gate = new Promise<number>((resolve) => {
      release = resolve;
    });
    _setBackupSchedulerDepsForTest({ statusCount: () => gate });
    writeProjectYaml(dir, 2, '\n# pre-close');
    noteProjectDataChange(dir);

    const closing = flushAllPendingForClose(); // close flush 卡在 statusCount 门
    // 在途期间到变更：flushing → pendingAfterFlush（旧实现下 finally 重排会留下 2min
    // zombie timer，对已关项目再 commit）。
    writeProjectYaml(dir, 2, '\n# pre-close\n# during-close');
    noteProjectDataChange(dir);
    release(1);
    await closing;
    await _waitForBackupFlushSettleForTest();
    expect(await commitCount(dir)).toBe(2); // close flush 本身提交

    // zombie 窗：若重排守卫/timer 回调守卫失效，此窗内会出现第 3 个 commit。
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + AUTO_BACKUP_MAX_WAIT_MS + 5_000);
    expect(await commitCount(dir)).toBe(2); // 零 zombie commit
    expect(events.filter((e) => e.type === 'backup:auto' && e.reason === 'debounce')).toHaveLength(
      0,
    );
  });

  it('close 逐 key 摘除——循环内新到的 B 项目 state（含里程碑基线）不被误清（CR-3 Edge#3）', async () => {
    const dirA = makeProject('close-loop-a', 2);
    await initRepo(dirA);
    let release!: (v: number) => void;
    const gate = new Promise<number>((resolve) => {
      release = resolve;
    });
    _setBackupSchedulerDepsForTest({ statusCount: () => gate });
    writeProjectYaml(dirA, 2, '\n# a-dirty');
    noteProjectDataChange(dirA);

    const closing = flushAllPendingForClose(); // 快照只含 A；A flush 卡在门
    // 循环内新到的 B：state 建立 + 基线锚定 = 5——旧实现尾部 states.clear() 会把它误清。
    const dirB = makeProject('close-loop-b', 5);
    await initRepo(dirB);
    noteProjectOpened(dirB); // baseline B = 5
    writeProjectYaml(dirB, 5, '\n# b-dirty');
    noteProjectDataChange(dirB);

    release(1);
    await closing;
    await _waitForBackupFlushSettleForTest();
    expect(await commitCount(dirA)).toBe(2); // A close flush 完成

    // B 存活证据：基线 5 保留 → 5→10 floor 越界打 ch-10 tag（若 B 被误清：
    // state 摘除后 timer 回调守卫直接跳过 → 零 commit 零 tag）。
    writeProjectYaml(dirB, 10);
    noteProjectDataChange(dirB);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dirB)).toBe(2);
    expect(await listTags(dirB)).toContain(`${AUTO_BACKUP_TAG_PREFIX}10`);
  });

  it('will-quit 有界等待——flush 卡死时预算到点放弃（不强拖退出）', async () => {
    const dir = makeProject('quit-budget', 2);
    await initRepo(dir);
    let releaseStatusCount!: () => void;
    const gate = new Promise<number>((resolve) => {
      releaseStatusCount = () => resolve(1);
    });
    _setBackupSchedulerDepsForTest({ statusCount: () => gate });
    writeProjectYaml(dir, 2, '\n# quit');
    noteProjectDataChange(dir);
    expect(hasBackupSchedulerPendingWork()).toBe(true);

    const quitFlush = flushAllForQuitWithBudget(300);
    await vi.advanceTimersByTimeAsync(301); // 预算到点：race 选 budget，flush 被放弃
    await quitFlush; // resolve 而非悬挂 = 「超时放弃」语义
    expect(await commitCount(dir)).toBe(1); // 没有产生节点
    // 放弃 ≠ 失败：无失败事件（可见性单源 = backup:auto 事件 + 日志）。
    expect(events.filter((e) => e.type === 'backup:auto' && e.status === 'failed')).toHaveLength(0);

    releaseStatusCount();
    await _waitForBackupFlushSettleForTest();
  });

  it('will-quit 无挂起——hasBackupSchedulerPendingWork 为 false 零延迟路径', async () => {
    const dir = makeProject('quit-idle', 1);
    await initRepo(dir);
    expect(hasBackupSchedulerPendingWork()).toBe(false);
  });

  it('失败不阻塞——createNode 抛错只发失败事件，下窗重试成功', async () => {
    const dir = makeProject('fail-retry', 2);
    await initRepo(dir);
    let shouldFail = true;
    _setBackupSchedulerDepsForTest({
      createNode: (d, message, tag) => {
        if (shouldFail) return Promise.reject(new Error('boom'));
        return realCreateNode(d, message, tag);
      },
    });
    writeProjectYaml(dir, 2, '\n# fail');
    noteProjectDataChange(dir);
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(1); // 没有节点
    const evt = events.find((e) => e.type === 'backup:auto') as Extract<
      ToolEvent,
      { type: 'backup:auto' }
    >;
    expect(evt.status).toBe('failed');
    expect(evt.message).toContain('boom');

    // 下窗重试（无自主重试定时器——下一次触发是变更事件本身）
    shouldFail = false;
    writeProjectYaml(dir, 2, '\n# fail\n# retry');
    expect(() => noteProjectDataChange(dir)).not.toThrow();
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(2);
    const committed = events.filter((e) => e.type === 'backup:auto' && e.status === 'committed');
    expect(committed).toHaveLength(1); // 失败后下窗成功——两态事件都如实
  });

  it('内部事件并面——chapter:changed / file:changed 触发，git:changed / outline:changed 不触发', async () => {
    wireBackupScheduler(); // 事件过滤订阅在接线内（mirror 生产 wiring）
    const dirA = makeProject('event-chapter', 1);
    await initRepo(dirA);
    writeProjectYaml(dirA, 1, '\n# via-chapter-event');
    notifyUI({ type: 'chapter:changed', projectPath: dirA, chapterId: 'c1' });
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dirA)).toBe(2);

    const dirB = makeProject('event-file', 1);
    await initRepo(dirB);
    writeProjectYaml(dirB, 1, '\n# via-file-event');
    notifyUI({ type: 'file:changed', projectPath: dirB, path: '/project.yaml' });
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dirB)).toBe(2);

    // 自触发环防御：git:changed 是备份动作自身的后果；outline:changed 与 saveProject
    // 订阅重复——两者都必须被过滤。
    notifyUI({ type: 'git:changed', projectPath: dirA });
    notifyUI({ type: 'outline:changed', projectPath: dirA });
    expect(hasBackupSchedulerPendingWork()).toBe(false);
  });

  it('saveProject 汇聚点接线——wireBackupScheduler 注册 listener 且幂等', async () => {
    const dir = makeProject('wire-save', 2);
    await initRepo(dir);
    wireBackupScheduler();
    wireBackupScheduler(); // 幂等：第二次不重复订阅
    expect(hoisted.savedListeners.size).toBe(1);

    writeProjectYaml(dir, 2, '\n# via-save');
    for (const listener of [...hoisted.savedListeners]) listener(path.resolve(dir));
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(await commitCount(dir)).toBe(2);
    expect(await headMessage(dir)).toContain(AUTO_BACKUP_MESSAGE_PREFIX);
  });

  it('项目打开期 ignore 确保——noteProjectOpened 幂等写 .closure/.gitignore=*（W2 D3）', () => {
    const dir = makeProject('open-ensure-ignore', 1);
    expect(fs.existsSync(path.join(dir, '.closure', '.gitignore'))).toBe(false);

    noteProjectOpened(dir);
    expect(fs.readFileSync(path.join(dir, '.closure', '.gitignore'), 'utf8')).toBe('*\n');

    noteProjectOpened(dir); // 幂等重放：不复制行
    expect(fs.readFileSync(path.join(dir, '.closure', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('键归一——尾斜杠/盘符大小写漂移两形态同 key 单 state 单 flush（CR-4）', async () => {
    const dir = makeProject('key-norm', 1);
    await initRepo(dir);
    let createNodeCalls = 0;
    _setBackupSchedulerDepsForTest({
      isGitRepo: async () => true,
      statusCount: async () => 1,
      createNode: async (d, m, t) => {
        createNodeCalls += 1;
        return realCreateNode(d, m, t);
      },
    });

    const withSep = dir.endsWith(path.sep) ? dir : dir + path.sep;
    noteProjectDataChange(withSep); // 尾斜杠形态
    if (process.platform === 'win32') {
      // 盘符大小写漂移形态（win32 折叠面）——若键不归一会开第二个 state → 双 flush 双 commit
      const drifted = dir.replace(/^([a-zA-Z]):/, (m) => m.toLowerCase());
      noteProjectDataChange(drifted);
    }
    expect(normalizeProjectKey(withSep)).toBe(normalizeProjectKey(dir));

    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);
    expect(createNodeCalls).toBe(1); // 同 key 单 state 单 flush
    expect(await commitCount(dir)).toBe(2);
  });

  it('空串/whitespace 守卫——零动作零 state 创建，flushProjectNow 返 skipped（CR-4）', async () => {
    expect(() => noteProjectDataChange('')).not.toThrow();
    expect(() => noteProjectDataChange('   ')).not.toThrow();
    expect(() => noteProjectOpened('')).not.toThrow();
    expect(hasBackupSchedulerPendingWork()).toBe(false);
    expect(await flushProjectNow('', 'close')).toBe('skipped');
    expect(await flushProjectNow('  ', 'quit')).toBe('skipped');

    // 防 resolve('')=cwd 的 dev 仓自 commit（终检同型事故）：推进全窗零事件零动作
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + AUTO_BACKUP_MAX_WAIT_MS + 5_000);
    expect(events.filter((e) => e.type === 'backup:auto')).toHaveLength(0);
  });

  it('重 watch pending 保护——旧 state 有挂起变更先 fire-and-forget flush 且保留 flushing 锁不丢变更（CR-8）', async () => {
    const dir = makeProject('rewatch-pending', 2);
    await initRepo(dir);
    writeProjectYaml(dir, 2, '\n# pending-before-rewatch');
    noteProjectDataChange(dir); // 挂起（timer 武装）
    expect(hasBackupSchedulerPendingWork()).toBe(true);

    noteProjectOpened(dir); // 重 watch：pending → 即时 flush（异步链）+ 原 state 保留 flushing 防重入锁
    expect(hasBackupSchedulerPendingWork()).toBe(true);
    await _waitForBackupFlushSettleForTest();
    expect(hasBackupSchedulerPendingWork()).toBe(false); // flush 落定后干净
    expect(await commitCount(dir)).toBe(2); // 挂起变更没丢——flush 已发生
  });

  it('00000 示范沙盒路径彻底短路——noteProjectOpened/noteProjectDataChange/flushProjectNow 绝不写 .gitignore 或触发 git 备份', async () => {
    const showcaseDir = path.join(TEST_ROOT, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(showcaseDir, { recursive: true });
    writeProjectYaml(showcaseDir, 3);

    const isGitRepoSpy = vi.fn(async () => true);
    const createNodeSpy = vi.fn(async () => ({ oid: 'never' }));
    _setBackupSchedulerDepsForTest({
      isGitRepo: isGitRepoSpy,
      createNode: createNodeSpy,
    });

    noteProjectOpened(showcaseDir);
    noteProjectDataChange(showcaseDir);
    expect(hasBackupSchedulerPendingWork()).toBe(false);
    expect(fs.existsSync(path.join(showcaseDir, '.closure', '.gitignore'))).toBe(false);

    const outcome = await flushProjectNow(showcaseDir, 'close');
    expect(outcome).toBe('skipped');
    await advanceAndSettle(AUTO_BACKUP_DEBOUNCE_MS + 5_000);

    expect(isGitRepoSpy).not.toHaveBeenCalled();
    expect(createNodeSpy).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'backup:auto')).toHaveLength(0);
  });

  it('noteProjectOpened 保留在途 flushing 防重入锁——重复打开或并发 flush 不触发双 commit', async () => {
    const dir = makeProject('preserve-flushing-lock', 2);
    await initRepo(dir);
    let releaseStatus!: (count: number) => void;
    const statusGate = new Promise<number>((resolve) => {
      releaseStatus = resolve;
    });
    let createNodeCalls = 0;
    _setBackupSchedulerDepsForTest({
      statusCount: () => statusGate,
      createNode: async (d, message, tag) => {
        createNodeCalls += 1;
        return realCreateNode(d, message, tag);
      },
    });

    writeProjectYaml(dir, 2, '\n# inflight-dirty');
    noteProjectDataChange(dir);
    const firstFlush = flushProjectNow(dir, 'close');

    // 在途 flush 未完成时重入 noteProjectOpened：不得以 flushing:false 覆盖锁
    noteProjectOpened(dir);
    expect(hasBackupSchedulerPendingWork()).toBe(true);

    // 紧接着再触发一次 flushProjectNow：必须因 flushing 锁在位直接 skipped，绝不并发双 flush
    expect(await flushProjectNow(dir, 'close')).toBe('skipped');

    releaseStatus(1);
    expect(await firstFlush).toBe('committed');
    await _waitForBackupFlushSettleForTest();
    expect(createNodeCalls).toBe(1);
    expect(await commitCount(dir)).toBe(2);
    expect(events.filter((e) => e.type === 'backup:auto' && e.status === 'failed')).toHaveLength(0);
  });

  it('项目目录已删除（ENOENT）——performFlush 静默返回 skipped，不上报 backup:auto(failed)', async () => {
    const dir = makeProject('deleted-dir-enoent', 2);
    await initRepo(dir);
    writeProjectYaml(dir, 2, '\n# dirty-before-delete');
    noteProjectDataChange(dir);

    // 1) flush 前目录已被删除
    fs.rmSync(dir, { recursive: true, force: true });
    expect(await flushProjectNow(dir, 'close')).toBe('skipped');
    expect(events.filter((e) => e.type === 'backup:auto' && e.status === 'failed')).toHaveLength(0);

    // 2) flush 过程中遇到 ENOENT（并发删目录竞态）
    const dir2 = makeProject('deleted-mid-flush', 2);
    await initRepo(dir2);
    _setBackupSchedulerDepsForTest({
      statusCount: async () => {
        const err = Object.assign(new Error('ENOENT: no such file or directory'), {
          code: 'ENOENT',
        });
        throw err;
      },
    });
    expect(await flushProjectNow(dir2, 'close')).toBe('skipped');
    expect(events.filter((e) => e.type === 'backup:auto' && e.status === 'failed')).toHaveLength(0);
  });

  it('ALS 脱钩——在 withProjectLock 持锁路径同步武装的 maxWait(0ms) 与 debounce 定时器不继承父锁 ALS，不误撞重入死锁且保持真实重入拦截', async () => {
    const dir = makeProject('als-detach-lock', 2);
    await initRepo(dir);
    let fakeNow = 0;
    _setBackupSchedulerClockForTest(() => fakeNow);

    // 1. 先记录首次挂起变更，再推进至 maxWait 到点，模拟在 withProjectLock 持锁路径内同步触发
    //    saveProject -> noteProjectDataChange（0ms defer 定时器在锁尚未释放前触发）
    writeProjectYaml(dir, 2, '\n# pre-lock');
    noteProjectDataChange(dir);
    fakeNow = AUTO_BACKUP_MAX_WAIT_MS;

    let releaseOuterLock!: () => void;
    const outerHold = new Promise<void>((resolve) => {
      releaseOuterLock = resolve;
    });
    let notifyOuterReady!: () => void;
    const outerReady = new Promise<void>((resolve) => {
      notifyOuterReady = resolve;
    });
    const order: string[] = [];

    const outer = withProjectLock(dir, async () => {
      order.push('outer:enter');
      // 确认真实重入死锁保护 100% 严格不变
      await expect(withProjectLock(dir, async () => 'nope')).rejects.toThrow(
        /project-write-lock-reentrant-deadlock/,
      );
      writeProjectYaml(dir, 2, '\n# pre-lock\n# inside-lock-maxwait');
      // 同步武装 maxWait 0ms 定时器（发生在持锁 ALS 内）
      noteProjectDataChange(dir);
      notifyOuterReady();
      await outerHold;
      order.push('outer:exit');
    });

    await outerReady;
    // 在外层锁仍持有时推进时钟让 0ms 定时器触发：runFlush 应排队等待外层锁而非误撞重入死锁
    await vi.advanceTimersByTimeAsync(5);
    order.push('after-timer-before-release');
    releaseOuterLock();
    await outer;
    await _waitForBackupFlushSettleForTest();

    expect(order).toEqual(['outer:enter', 'after-timer-before-release', 'outer:exit']);
    expect(await commitCount(dir)).toBe(2);
    expect(events.filter((e) => e.type === 'backup:auto' && e.status === 'failed')).toHaveLength(0);

    // 2. 同样验证常规 debounce 定时器在持锁路径武装并在持锁期间到点时也能干净排队提交
    let releaseSecondLock!: () => void;
    const secondHold = new Promise<void>((resolve) => {
      releaseSecondLock = resolve;
    });
    let notifySecondReady!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      notifySecondReady = resolve;
    });
    const outer2 = withProjectLock(dir, async () => {
      writeProjectYaml(dir, 2, '\n# pre-lock\n# inside-lock-maxwait\n# inside-lock-debounce');
      noteProjectDataChange(dir);
      notifySecondReady();
      await secondHold;
    });
    await secondReady;
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS + 100);
    releaseSecondLock();
    await outer2;
    await _waitForBackupFlushSettleForTest();

    expect(await commitCount(dir)).toBe(3);
    expect(events.filter((e) => e.type === 'backup:auto' && e.status === 'failed')).toHaveLength(0);
  });

  it('flushProjectBackupNow 跳过 2 分钟防抖立即打点，00000 沙盒静默跳过且失败绝不抛错阻塞写盘', async () => {
    const dir = makeProject('pre-write-checkpoint', 2);
    await initRepo(dir);
    writeProjectYaml(dir, 2, '\n# pre-write-dirty-change');
    noteProjectDataChange(dir);

    await flushProjectBackupNow(dir, '写前检查点 · chapter_write');
    expect(await commitCount(dir)).toBe(2);
    const commits = await git.log({ fs, dir, depth: 1 });
    expect(commits[0].commit.message).toContain('写前检查点 · chapter_write');

    // 00000 示范书沙盒项目：无条件跳过，不产生 commit
    const sandboxRoot = makeProject('sandbox-skip', 1);
    const sandboxDir = path.join(sandboxRoot, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    writeProjectYaml(sandboxDir, 1);
    await initRepo(sandboxDir);
    writeProjectYaml(sandboxDir, 1, '\n# sandbox-dirty');
    await flushProjectBackupNow(sandboxDir, '写前检查点 · chapter_write');
    expect(await commitCount(sandboxDir)).toBe(1);

    // 失败静默容错：createNode 抛错时 flushProjectBackupNow 仍正常 resolve
    writeProjectYaml(dir, 2, '\n# pre-write-dirty-change\n# second-dirty');
    _setBackupSchedulerDepsForTest({
      createNode: () => Promise.reject(new Error('disk full')),
    });
    await expect(flushProjectBackupNow(dir, '写前检查点 · file_write')).resolves.toBeUndefined();
  });
});
