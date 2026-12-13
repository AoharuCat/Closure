/**
 * Tool Notification - pushes events to the renderer when tools modify state.
 */
import { BrowserWindow } from 'electron';
import type { ProjectQuarantineInfo } from '../sync';
import type { StyleInputRequestedEvent } from '@closure/shared-contracts';
import { getLogger } from '../logger';

export type ToolEvent =
  // Project-scoped events always carry a projectPath (the project they belong to).
  | ({ projectPath: string } & (
      | { type: 'file:changed'; path: string; paths?: string[] }
      | { type: 'chapter:changed'; chapterId: string }
      | { type: 'outline:changed' }
      | { type: 'image:created'; paths: string[] }
      | { type: 'git:changed' }
      | { type: 'memory:changed' }
      | { type: 'hindsight:changed' }
      // 风格卡片 MVP（08-28 C 路）：leader request_style_input 工具的 UI 请求——renderer
      // 弹风格片段对话框（StyleInputDialog）。payload 契约单源 shared-contracts
      // StyleInputRequestedEvent（projectPath 由本 union 外层统一携带）。
      | Omit<StyleInputRequestedEvent, 'projectPath'>
      // Story 2.7: setting-card (asset_cards) backfill outcome. Always project-
      // scoped (the useToolEvents handler guards on projectPath). F4
      // (BLIND-2=ACCEPT-2): the craft KB rebuild has NO closure:indexed event - it
      // goes through the kb-index slice (synchronous CraftRebuildResult, 模式 A) +
      // its own toast, so a kind:'craft' variant was dead (never emitted, and even
      // if emitted it lacks projectPath -> dropped by the project-match guard).
      // Removed.
      | {
          type: 'closure:indexed';
          kind: 'asset_cards';
          count: number;
          status: 'success' | 'error';
          message?: string;
        }
      // quarantine-notify (2026-08-27): loadProject judged project.yaml corrupt and
      // renamed it aside (`.corrupt-<timestamp>` backup). Emitted from every
      // user-facing load IPC site (project open chain + in-session meta/field
      // writes); the renderer notification center dedupes per project per session
      // (useToolEvents), so multi-site emission is safe. Unlike other tool events
      // it is handled BEFORE the current-project match guard - quarantine can fire
      // during cold-start project listing, before any project is open.
      | {
          type: 'project:quarantined';
          backupPath: string | null;
          reason: string;
          recovered: boolean;
        }
      // C4.2 W1 自动备份（main/ipc/backupScheduler）：自动节拍 flush 结果如实广播（成功带
      // 文件数/tag 与否，失败带错误文案——运行阶段可见性原则）。W1 仅发射；W2 的 Timeline
      // 可辨识经消息前缀「自动备份 ·」结构化达成（listCommits 既有展示），本事件的 renderer
      // 轻提示消费未接（dogfood 后议——成功每次弹 = 噪声，失败提示是否要 toast 待真实使用
      // 定夺；shell 侧失败已有 logger.warn + 本事件双通道如实）。reason = debounce 常规防抖
      // 窗 / close 项目关闭兜底 / quit 退出兜底。projectPath 由本 union 外层 project-scoped
      // cross 统一携带（C4.2 CR-9：renderer 定型消费面依赖此字段——成员不得移出 cross）。
      | {
          type: 'backup:auto';
          status: 'committed' | 'failed';
          files: number;
          tagged: boolean;
          reason: 'debounce' | 'close' | 'quit';
          message?: string;
        }
    ))
  // 09-19 CLI 白名单（W4）：纯文本车道挂 --agent 的 turn 仍出现内置工具 step → 本
  // turn 已自动以无 agent 车道重跑（γ 反工具硬化兜底恒在）。⚠️ 归因 2026-09-25 W2
  // Gate A 订正：text agent 声明 `tools: []` 面清零后，工具 step 反是 agent 未加载/
  // 回退的强证据（除 manage_task 等疑似强制注入件外，W1 未定谳）。
  // 机器级事件（无 projectPath，other machine-level notifications 同族）；shell 侧进程级只推一次（agentIpc
  // 事件面单点旗——多会话链每会话首 turn 各触发一次降级带，一次性 toast 语义在此收敛），
  // renderer 只弹不二次去重。
  | { type: 'cli:text-agent-fallback' }
  // 09-25 工作区通道切换（复审 F-04 拍板：进 toast）：prepareCwd 写 `<临时 cwd>/
  // .agents/agents/<布局段>/agent.md` 失败（typed）→ driver 软降级（无 agent 重跑恰
  // 一次）——整条 agent 车道当 turn 失去 persona 是用户可感事件。机器级（无
  // projectPath）+ 进程级只推一次（与上条共用 agentIpc 事件面单点旗），renderer 只弹
  // 不二次去重。
  | { type: 'cli:text-agent-workspace-write-failed' };

/**
 * shell 主进程内部事件订阅面。`notifyUI` 此前只推 renderer（webContents.send），shell
 * 侧模块没有内部总线；C4.2 备份调度器要按 chapter:changed / file:changed 写盘事件并面
 * 触发（发射点分散在 chapterHandlers/projectFileIpc 等，逐点埋调用 = 多份纪律），故在
 * 广播单点 fan-out 内部监听。listener 抛错不影响其他订阅者与 renderer 推送（mirror
 * subscribeProjectSaved 的旁路语义）。
 */
const internalEventListeners = new Set<(event: ToolEvent) => void>();

type ShadowWorkspacePathChecker = (projectPath: string) => boolean;

/**
 * Registers the authoritative shadow-workspace path checker (`resolveShadowWorkspaceContext(p) !== null`)
 * without statically pulling `better-sqlite3` / `isomorphic-git` / `electron.app` into lightweight unit tests.
 * Uses `globalThis[Symbol.for(...)]` inline so ESM circular initialization never hits a TDZ.
 */
export function registerShadowWorkspaceNotifyChecker(
  checker: ShadowWorkspacePathChecker | null,
): void {
  (globalThis as Record<symbol, unknown>)[Symbol.for('closure.shadowWorkspaceNotifyChecker')] =
    checker;
}

function hasShadowWorkspacePathShape(projectPath: string): boolean {
  const normalized = projectPath.replace(/\\/g, '/');
  return /(?:^|\/)inquiry-workspaces\/[^/]+\/[^/]+(?:\/|$)/i.test(normalized);
}

function isSuppressedShadowNotifyPath(projectPath: string): boolean {
  const trimmed = projectPath.trim();
  if (!trimmed) return false;
  const g = globalThis as Record<symbol, unknown>;
  const checker = g[Symbol.for('closure.shadowWorkspaceNotifyChecker')] as
    | ShadowWorkspacePathChecker
    | null
    | undefined;
  if (typeof checker === 'function') {
    try {
      return checker(trimmed);
    } catch {
      return false;
    }
  }
  if (!hasShadowWorkspacePathShape(trimmed)) return false;
  if (!g[Symbol.for('closure.shadowWorkspaceNotifyPrimed')]) {
    g[Symbol.for('closure.shadowWorkspaceNotifyPrimed')] = true;
    void import('../runtime/deepInquiry/branchShadowWorkspace')
      .then((mod) => {
        if (
          !g[Symbol.for('closure.shadowWorkspaceNotifyChecker')] &&
          typeof mod.resolveShadowWorkspaceContext === 'function'
        ) {
          registerShadowWorkspaceNotifyChecker(
            (dirPath: string) => mod.resolveShadowWorkspaceContext(dirPath) !== null,
          );
        }
      })
      .catch(() => {
        // Lightweight non-Electron / mocked unit test environment.
      });
  }
  return true;
}

export function subscribeToolEventsInternal(listener: (event: ToolEvent) => void): () => void {
  internalEventListeners.add(listener);
  return () => {
    internalEventListeners.delete(listener);
  };
}

export function notifyUI(event: ToolEvent) {
  if (
    'projectPath' in event &&
    typeof event.projectPath === 'string' &&
    isSuppressedShadowNotifyPath(event.projectPath)
  ) {
    return;
  }
  for (const listener of internalEventListeners) {
    try {
      listener(event);
    } catch (err) {
      // C4.2 CR-10：内部 listener 失败走 logger（与模块其余日志单源；console 直呼绕过
      // pino 落盘——logs/ 目录查不到）。
      getLogger().warn({ eventType: event.type, err }, 'toolNotify internal event listener failed');
    }
  }
  const windows =
    typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [];
  for (const w of windows) {
    if (!w || w.isDestroyed?.() || !w.webContents || w.webContents.isDestroyed?.()) continue;
    try {
      w.webContents.send('tool:event', event);
    } catch {
      // Ignore concurrent window/webContents teardown races during broadcast.
    }
  }
}

/**
 * quarantine-notify：把 loadProject 判腐隔离事实推给 renderer 通知中心
 * （复用 tool:event 既有推送通道，不新造通知通道——PRD 硬约束 1）。
 */
export function notifyProjectQuarantined(projectPath: string, quarantine: ProjectQuarantineInfo) {
  notifyUI({
    type: 'project:quarantined',
    projectPath,
    backupPath: quarantine.backupPath,
    reason: quarantine.reason,
    recovered: quarantine.recovered,
  });
}
