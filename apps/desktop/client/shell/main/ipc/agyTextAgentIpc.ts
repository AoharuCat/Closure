import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  CLOSURE_TEXT_AGENT_LAYOUT,
  TextAgentWorkspaceWriteError,
  textAgentWorkspaceRelPath,
  type ResolveTextAgentFn,
  type TextAgentResolution,
} from '@closure/model-protocols';
import type {
  AgyTextAgentDisableResult,
  AgyTextAgentEnableResult,
  AgyTextAgentStatusView,
} from '@closure/shared-contracts';
import { readRedactedModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { getLogger } from '@closure/shell-core/logger';
import {
  buildTextAgentStatusView,
  getProductionAgyTextAgentConsentStore,
  migrateLegacyGlobalTextAgent,
  textAgentMarkdownCached,
  textAgentConsentEnabled,
  type AgyTextAgentConsentStore,
} from '@closure/shell-core/ipc/agyTextAgentConsent';

// ── Closure 文本 Agent IPC + 生产实现（09-19 CLI 白名单 W3；09-25 工作区通道切换收官）──
//
// 本文件 owns：
//   - `createTextAgentResolverProduction`：agentIpc 注入 model-protocols 驱动器的零工具
//     agent 解析器（工作区注入通道）：两道门（无 declined 记录 + 存在 agy CLI key）→
//     返回 { agentName, prepareCwd }——prepareCwd 闭包逐 spawn 现写临时 cwd 内
//     `.agents/agents/<布局段>/agent.md`（mkdir recursive + 原子写；构造上恒 current，
//     无文件态门；失败包 typed 上抛走 driver 软降级）。
//   - `migrateLegacyGlobalTextAgentProduction`：whenReady 一次性迁移（α 全局通道遗留
//     文件清理——验 Closure 尾标记才删；替换旧启动对账）。
//   - `registerAgyTextAgentIpc`：status / enable / disable 三通道（enable/disable = 纯
//     同意翻转，无文件副作用；四处同步：ipc.ts enum + 接口 + preload + 本 handler +
//     registerAllIpc 行）。
//
// 测试缝：deps（consentStore / cliKeyPresent / realHome）全注入——单测零真实 ~/.gemini
// 写（consent store 落 temp 根；工作区注入落在池临时 cwd）。

const logger = getLogger();

export interface AgyTextAgentProductionDeps {
  consentStore: () => AgyTextAgentConsentStore;
  /**
   * 任一 antigravity-cli provider key 存在（启用前提第二半；生产 = readModelConfigFromDisk
   * 现读——key 配置变更即时反映）。测试注入替身。
   */
  cliKeyPresent: () => boolean;
  /**
   * 真实用户 home（迁移遗留文件落点；测试传 temp 根）。getter 形态供 register-once
   * 场景逐用例换根（mirror agyBridgeIpc depsRealHome 先例）。
   */
  realHome?: string | (() => string);
}

function depsRealHome(deps: AgyTextAgentProductionDeps): string {
  const v = deps.realHome;
  if (typeof v === 'function') return v();
  return v ?? os.homedir();
}

/** 磁盘现读：存在任一 antigravity-cli provider key（读失败视同无 key——γ 兜底方向）。 */
export function hasConfiguredCliKeyFromDisk(): boolean {
  try {
    return readRedactedModelConfigFromDisk().keys.some((k) => k.protocol === 'antigravity-cli');
  } catch {
    return false;
  }
}

/** 生产 deps（懒建 store + 磁盘现读 key 前提；测试注入替身）。 */
export function agyTextAgentProductionDeps(
  overrides: Partial<AgyTextAgentProductionDeps> = {},
): AgyTextAgentProductionDeps {
  return {
    consentStore: getProductionAgyTextAgentConsentStore,
    cliKeyPresent: hasConfiguredCliKeyFromDisk,
    ...overrides,
  };
}

/**
 * 零工具 agent 解析器生产实现（agentIpc setAntigravityCliTextAgentResolver 注入；09-25
 * 通道切换后 = 工作区注入通道）。每 spawn 前现读两道门：无 CLI key → undefined（静默
 * ——无 CLI 车道本就无事可做）；declined / corrupt（CR-5 坏状态文件视同 declined）→
 * undefined（静默——用户 deliberate 态，不刷屏）。通过 → 返回 { agentName, prepareCwd }：
 * prepareCwd 闭包逐 spawn 现写 `<cwd>/.agents/agents/<布局段>/agent.md`（布局段经协议层
 * textAgentWorkspaceRelPath 单源；mkdir recursive + 原子写；每 spawn 现写 = 构造上恒
 * current，无陈旧/外来态）。任何异常包成 TextAgentWorkspaceWriteError 上抛——driver
 * 判型走软降级（无 agent 重跑恰一次）。
 */
export function createTextAgentResolverProduction(
  deps: AgyTextAgentProductionDeps = agyTextAgentProductionDeps(),
): ResolveTextAgentFn {
  return (): TextAgentResolution | undefined => {
    if (!deps.cliKeyPresent()) return undefined;
    if (!textAgentConsentEnabled(deps.consentStore().read())) return undefined;
    return {
      agentName: CLOSURE_TEXT_AGENT_LAYOUT.agentName,
      prepareCwd: async (cwd: string): Promise<void> => {
        // render 在 try 外（CR P15）：textAgentMarkdownCached 的 fail-fast（常量漂移
        // throw——frontmatter 纪律/渲染纪律用例的编程错误防线）不得被包成
        // TextAgentWorkspaceWriteError 每 turn 静默降级——按编程错误原样上抛（炸响可见）。
        const markdown = textAgentMarkdownCached();
        try {
          const file = path.join(cwd, textAgentWorkspaceRelPath());
          mkdirSync(path.dirname(file), { recursive: true });
          atomicWriteFileSync(file, markdown, 'utf8');
        } catch (err) {
          // cause 携带底层原因（CR P18）：写入期的用户 abort 等真因被包装后 name 已非
          // AbortError——driver 的 abort 判型沿 cause 链辨真因，命中直接上抛不降级。
          throw new TextAgentWorkspaceWriteError(
            `failed to write the workspace agent file under ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
      },
    };
  };
}

/**
 * whenReady 一次性迁移生产实现（main/index.ts 装配段调用；替换旧启动对账——09-25 工作
 * 区通道切换后无版本对账面，只剩 α 遗留全局文件清理）。best-effort——失败不阻启动。
 * 与 consent/CLI key 无关（declined 也清——遗留文件是旧通道写的，新通道永不写全局）。
 */
export function migrateLegacyGlobalTextAgentProduction(
  deps: AgyTextAgentProductionDeps = agyTextAgentProductionDeps(),
): void {
  migrateLegacyGlobalTextAgent({
    realHome: depsRealHome(deps),
    info: (message) => logger.info({ component: 'agy-text-agent' }, message),
    warn: (message) => logger.warn({ component: 'agy-text-agent' }, message),
  });
}

// ── IPC 三通道（registerAllIpc 恰一次；machine 级读写，无窗口面无 pathGuard 面）──

let registered = false;

export function registerAgyTextAgentIpc(
  deps: AgyTextAgentProductionDeps = agyTextAgentProductionDeps(),
): void {
  if (registered) return;
  registered = true;

  const statusView = (): AgyTextAgentStatusView => {
    const store = deps.consentStore();
    return buildTextAgentStatusView({
      // CR-5：corrupt（坏状态文件）视同 declined——状态面呈关闭态，卡片一键重开即自愈
      //（enable 的 clearDeclined 覆写新 store 文件）。
      declined: !textAgentConsentEnabled(store.read()),
      cliKeyPresent: deps.cliKeyPresent(),
      consentFilePath: store.filePath(),
    });
  };

  const domain = defineGuardedIpcDomain({
    domain: 'cli-bridge',
    idempotent: false,
    syncPrecheck: true,
  });

  domain.handle('agy-text-agent:status', (): AgyTextAgentStatusView => statusView());

  domain.handle('agy-text-agent:enable', (): AgyTextAgentEnableResult => {
    // 纯同意翻转（09-25 通道切换 R5）：无文件副作用——工作区注入由 resolver 在每次
    // spawn 前现写，开关即刻对新 spawn 生效。
    try {
      deps.consentStore().clearDeclined();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'agy-text-agent:enable consent store write failed',
      );
      return { ok: false, error: 'operation-failed' };
    }
    logger.info({ component: 'agy-text-agent' }, '文本 Agent 已开启（工作区注入随下次调用生效）');
    return { ok: true, view: statusView() };
  });

  domain.handle('agy-text-agent:disable', (): AgyTextAgentDisableResult => {
    // 纯同意翻转：记 declined（后续 spawn 恒走无 agent 车道——γ 反工具硬化兜底）。
    // 存储失败即整体失败（防「忘了 declined」半态）。
    try {
      deps.consentStore().markDeclined();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'agy-text-agent:disable consent store write failed',
      );
      return { ok: false, error: 'operation-failed' };
    }
    return { ok: true, view: statusView() };
  });
}
