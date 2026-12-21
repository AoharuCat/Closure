import path from 'node:path';
import { captureAuthorizedNativeProject } from './nativeProjectAuthority';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
  resolveSenderActiveProjectScope,
} from './showcaseExecutionPolicy';
import {
  liveStudioDraftMirror,
  readLockedStylePackSummaryForProject,
} from '../imageStudio/liveStudioDraftMirror';
import { runWithGuardedChatObservers, runWithoutRunPhaseObserver } from '../model/runPhaseContext';
import { registerGuardedIpc } from '../security/guardedIpc';
import { getProject } from '../db/projectRepository';
import { registerWorkbenchLocalSessionIpc } from './workbenchLocalSessionIpc';
import { registerWorkbenchRecallIpc } from './workbenchRecallIpc';
import { registerGatewayClaimsIpc } from './gatewayClaimsIpc';
import { workbenchRecallService } from './workbenchRecallService';
import { resolveSessionAttachmentsForMessage } from './toolHandlers/sessionRecallHandlers';
import { workbenchRecallSendRejectionSchema } from '@closure/shared-contracts';
import {
  WORKBENCH_DISCUSSION_QUESTION_PREFIX,
  workbenchDiscussionPlanRefSchema,
  workbenchChildRoundTargetSchema,
} from '@closure/shared-contracts';
import { BrowserWindow } from 'electron';
import {
  createWorkflowRuntime,
  withProjectPersistenceAdmission,
  setGenerateTextFn,
  setTaskSlotResolver,
  setSessionTitleModelResolver,
  selectSessionTitleModel,
  setModelPoolResolver,
  setModelPoolCatalogResolver,
  setContextPolicyProvider,
  setLeaderPersonaProvider,
  setExecuteToolFn,
  registerBuiltinTools,
  listSkillPackages,
  setPackageEnabled,
  setSkillEnabled,
  updateSessionStatus,
  closeProjectSessionDb,
  type WorkflowRuntime,
  type CreateSessionInput,
  type ExecuteSkillRequest,
  type GenerateTextFn,
  type ManualCompactionOptions,
  type GenerateTextRequest,
  type ExecuteToolFn,
  assignmentContextWindowTokens,
  setBridgeTurnFn,
  setAgyBridgeModeResolver,
  getBgTaskRegistry,
  cancelBgTasksForProject,
  drainPendingLeaderWakeupsForProject,
  MAX_BG_PER_PROJECT,
} from '@closure/desktop-agent';
import {
  buildProjectWorkStateSummary,
  resolveOrLoadSessionForWakeupWithRuntime,
} from './projectWorkStateSummary';
import {
  agyBridgeProductionDeps,
  createAgyBridgeLaneModeResolver,
  createAgyBridgeTurnProduction,
} from './agyBridgeIpc';
import { installAntigravityCliAdapter } from '../runtime/cliBridge/antigravityAdapter';
import { extractSafeCliErrorInfo } from '../runtime/cliBridge/antigravityAcpDiagnostics';
import { registerCodexLoginIpc } from './codexLoginIpc';
import { installClaudeCodeCliAdapter } from '../runtime/cliBridge/claudeCode/adapter';
import { getCliProviderAdapter, qualifyCliExecution } from '../runtime/cliBridge/providerRegistry';
import { isCliProtocol, formatCliBridgeConsentError } from '@closure/shared-contracts';
import { readCliBridgeConsent } from '../runtime/cliBridge/consent';
import { abortBridgeSession } from './agyBridge';
import { ProtocolNotImplementedError } from '@closure/model-protocols';
import {
  enrichSlotAssignment,
  resolveDefaultNativeModelRef,
  resolveModel,
} from './modelGatewayIpc';
import * as localPolicy from '../runtime/modelGateway/localOnlyPolicy';
import { resolveNativeModelRefForProject } from '../runtime/modelGateway/localOnlyAdapters';
import { installAgentImagePartsCore } from './agentImageParts';
import {
  cleanupIncidentStateForDeletedSessions,
  installAgentIncidentBridge,
} from './agentIncidentBridge';
import { enrichNativeSessionPresentation } from './nativeSessionPresentation';
import { readCurrentChapterReview } from '../runtime/piDurable/currentChapterReview';
import {
  cleanupWorkbenchDraftsForDeletedSessions,
  previewWorkbenchDraftsForSessions,
} from '../runtime/piDurable/workbenchDrafts';
import { prepareOriginalVisionImage, prepareVisionImage } from '../research/visionAnalysis';
import {
  readModelConfigFromDisk,
  readTaskModelSlots,
  readTaskModelPools,
  readUserPreferencesFromDisk,
} from './configIpc';
import { handleToolExecute } from './toolExecution';
import { installWorldSimV2ChainArtifactInjector } from './worldSimV2Ipc';
import { resolveProjectEffectiveLeaderPersona } from './toolHandlers/writingRulesAndBatchHandlers';
import { assertSafePath, assertWritableSafePath, normalizeProjectKey } from './pathGuard';
import { assertProjectRestoreAdmissionOpen, projectWriteKey } from '../fs/projectWriteLock';
import { workspaceMigrationNeedsRecovery } from '../fs/identityMigrationProof';
import { admitRegisteredProjectIdentity } from '../bootstrap/identityMigrationStartup';
import type { NativeRestoreWriteOwner } from '../runtime/piDurable/nativeRestoreAuthorWrite';
import { createManualCompactionGeneration } from './manualCompactionGeneration';
import { createMethodologyMaintenanceRead } from './methodologyMaintenance';
import * as projectIpc from './projectIpc';
import {
  clearDeferredChaptersMetaSync,
  flushDeferredChaptersMetaSync,
  setProjectMetaLeaderRunChecker,
} from './projectMetaRunGate';
const { getSenderWatchedProjectDir } = projectIpc;
function assertAgentSenderBound(
  event: unknown,
  projectDir: string | undefined,
  channel: string,
): void {
  if (typeof projectDir === 'string' && projectDir.trim())
    assertSenderBoundToProject(event as { sender?: { id?: number } } | null | undefined, {
      projectDir,
      channel,
    });
}
function sendStreamEventIfAlive(
  getWin: () => BrowserWindow | null,
  payload: Record<string, unknown>,
): void {
  const win = getWin();
  if (
    !win ||
    (typeof win.isDestroyed === 'function' && win.isDestroyed()) ||
    !win.webContents ||
    (typeof win.webContents.isDestroyed === 'function' && win.webContents.isDestroyed())
  )
    return;
  win.webContents.send('agent:stream-event', payload);
}
import { getLogger } from '../logger';
// Native dialogue/child/card ports (per-project pi-durable host seam).
import {
  nativeDialoguePorts,
  prepareOrdinaryAuthorRunPlan,
  readSessionPresentationHistory,
} from '../runtime/piDurable/dialogueHostRegistry';
import { createNativeChapterSourceValidator } from '../runtime/nativeChapterSourceReceipt';
// Native one-shot routing (T->N eligibility single source).
import {
  extractOneShotPayload,
  mapThinkingControlToNative,
  oneShotResultToTextResponse,
  runRoutedNativeOneShot,
  runRoutedNativePreparationOneShot,
  readRoutedNativeOperationSourceReceipts,
  readRoutedNativeOperationSourceRevisions,
} from '../runtime/piDurable/nativeOneShotRouting';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import { AGENT_RESUMABILITY_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { notifyUI, type ToolEvent } from './toolNotify';
import {
  WORKSPACE_DIRECTORY_NAME,
  stripChapterFrontmatter,
  generateTextPayloadSchema,
  resumeTurnInputSchema,
  resumeBgTaskInputSchema,
  listInterruptedWorkInputSchema,
  recoverInterruptedWorkInputSchema,
  // 9.3 强制选择互动（W3）：提问通道回传载荷契约（resolve-question handler 入参单源）。
  type ResolveQuestionAnswer,
  // MR-3 D2：native dialogue 端口类型 + modelRef 缺省解析的返回形（装配点包装）。
  type ModelRef,
  type NativeDialoguePorts,
  type PiNativeRecoveredAuthorQuestion,
  // MR-3 D5：单发路由的载荷形状提取入参（agent 侧 request 结构 cast 单源）。
  type TextGenerationRequest,
  type ResumeTurnInput,
  type ResumeBgTaskResult,
  type InterruptedWorkItem,
  type ListInterruptedWorkResult,
  type RecoverInterruptedWorkFailure,
  type RecoverInterruptedWorkResult,
  type PlanWorldBackfillPort,
  type PublishWorldGenerationRequest,
  type ChainModelHistory,
} from '@closure/shared-contracts';
const logger = getLogger();
// CLI text-agent degradation warn -> once-per-family UI toast markers (cross-checked by agentIpcTextAgentWiring.test.ts).
const TEXT_AGENT_DEGRADED_WARN_PREFIX = '[antigravity-cli] text agent ';
const TEXT_AGENT_DEGRADED_WARN_MARKER = 'built-in tool step';
const TEXT_AGENT_WORKSPACE_WRITE_WARN_MARKER = 'workspace write failed';
let textAgentToolStepNotified = false;
let textAgentWorkspaceWriteNotified = false;
let textAgentDegradationFaceInstalled = false;
/** 降级 toast 投递前提探测：零窗口时不消费单次旗，探测失败按有窗处理。 */
function hasWindowTargetForTextAgentToast(): boolean {
  try {
    return BrowserWindow.getAllWindows().length > 0;
  } catch {
    return true;
  }
}
/**
 * 安装文本 Agent 降级事件面（registerAgentIpc 装配恰一次）。返回还原函数（测试用；
 * 生产忽略）。通知面失败不阻断原 warn（best-effort 事件面——降级已自愈，toast 只是
 * 知情面）。CR-3 幂等守卫：已安装状态下重复安装直接返回 no-op restore——防 registerAgentIpc
 * 双跑 / 多装配点把 console.warn wrapper 层层堆叠（每层都拦一遍 + restore 只剥顶层）。
 */
export function installTextAgentDegradationEventFace(
  notify: (event: ToolEvent) => void,
): () => void {
  if (textAgentDegradationFaceInstalled) {
    return () => {}; // 幂等：单例 wrapper 已在位，不再堆叠（restore 也无从还原——没动过）
  }
  const originalWarn = console.warn.bind(console);
  const patchedWarn = (...args: unknown[]) => {
    try {
      const first = args[0];
      if (
        hasWindowTargetForTextAgentToast() &&
        typeof first === 'string' &&
        first.startsWith(TEXT_AGENT_DEGRADED_WARN_PREFIX)
      ) {
        // 双 marker 分族单次旗（CR 拆旗 P1）：sawToolStep 降级带（built-in tool step）与
        // prepareCwd 工作区写失败（workspace write failed，09-25 通道切换新增）各自独立
        // 进程级一次——互不掩蔽（各族首现各 toast 一次），同族后续收敛 log-only（蒸馏/
        // 拆书链连发不刷屏）；事件类型按 marker 分流。
        if (!textAgentToolStepNotified && first.includes(TEXT_AGENT_DEGRADED_WARN_MARKER)) {
          textAgentToolStepNotified = true;
          try {
            notify({ type: 'cli:text-agent-fallback' });
          } catch {
            // 通知面抛错吞掉——原 warn 必须原样出去
          }
        }
        if (
          !textAgentWorkspaceWriteNotified &&
          first.includes(TEXT_AGENT_WORKSPACE_WRITE_WARN_MARKER)
        ) {
          textAgentWorkspaceWriteNotified = true;
          try {
            notify({ type: 'cli:text-agent-workspace-write-failed' });
          } catch {
            // 通知面抛错吞掉——原 warn 必须原样出去
          }
        }
      }
    } finally {
      originalWarn(...args);
    }
  };
  console.warn = patchedWarn;
  textAgentDegradationFaceInstalled = true;
  return () => {
    console.warn = originalWarn;
    textAgentDegradationFaceInstalled = false;
  };
}
/** wiring 测试探针：事件面已安装（agentIpc 装配行被删 = false → 红）。 */
export function __isTextAgentDegradationFaceInstalledForTest(): boolean {
  return textAgentDegradationFaceInstalled;
}
/** 测试缝：复位两族单次旗（module-level state 不得跨测试泄漏）。 */
export function _resetTextAgentDegradationFaceForTest(): void {
  textAgentToolStepNotified = false;
  textAgentWorkspaceWriteNotified = false;
}
// ── W5（task 09-25 agy 内置纪律强化）：桥 notice 宿主日志留痕 ──
//
// 桥车道路径 A 的协议系 notice（sendback 族 / soft-denied / builtin-tool-*，W4 增
// stall-nudged）此前只发 IPC 到 UI、主进程日志零留痕——「模型调了、日志全零」取证盲区
// （dogfood R5 F-505）。agent 包 logger 是裸 pino（stdout-only，打包态无处可看——research
// notice-chain §3 实证），落盘必须走本文件既有 shell getLogger()（写
// ~/.orison/logs/desktop-*.log）。两过滤点 = sendEvent 闭包（dialogue 主车道）+
// onRuntimeEvent 泵（chain/bg 完成报告轮走完整 streamMessage 含桥分支，会真产 notice）；
// 同一 notice 实例只走两路由之一（互斥），零双记。skill-narrow-denied 走 agyBridgeIpc
// 自有发送器不经此，且闸口 agyBridge.ts 已留 warn——不过本 helper，防双写。
// 分档单源 = spec vendor-integration「拒绝留痕」：拒绝/失败类 warn，流程提示类 info；
// 未知 kind 按 warn 保守（取证盲区优先）。kind 字符串面与 agent 包 AgyBridgeNoticeData
// 联合（types.ts）保持同步——helper 收 unknown 不 import 该联合（两过滤点入参类型异构）；
// 未来新 kind 未同步时降级为「未知通知」warn 兜底，不静默。

/** info 档（流程提示非失败——mirror agyBridge 自审闸 info 语义）。 */
const BRIDGE_NOTICE_INFO_KINDS: ReadonlySet<string> = new Set([
  'sendback',
  'sendback-missed',
  'builtin-tool-started',
]);
/**
 * kind → 中文说明（日志 msg 用，mirror agyBridge 闸拒绝日志的人话形态）。
 * ⚠️ `skill-narrow-denied` 条目为**穷尽性**（表镜像 agent 包 AgyBridgeNoticeData 联合）
 * 非**可达性**：该 kind 走路径 B（agyBridgeIpc 自有发送器直发 webContents），结构性不
 * 经本文件两过滤点，且闸口 agyBridge.ts 已自有 warn 留痕——补条目防未来路由改动时
 * 「未知通知」warn 误导噪音（CR-6）。
 */
const BRIDGE_NOTICE_KIND_LABELS: Readonly<Record<string, string>> = {
  sendback: 'present_result 打回（纠正行已注入续跑）',
  'sendback-missed': 'present_result 二次未调，接受首轮结果',
  'soft-denied': 'MCP 工具权限软拒（预授权缺失）',
  'builtin-tool-started': '模型发起内置工具调用',
  'builtin-tool-denied': '内置工具调用被权限系统拦下',
  'skill-narrow-denied': 'skill 收窄期面外工具调用被闸拦下',
  'stall-nudged': '合规停摆检测命中，已注入继续轻推',
};
/**
 * 桥 notice 单行宿主日志（两过滤点共用）。data 收 unknown——sendEvent 闭包签名
 * `data: unknown`，onRuntimeEvent 侧为已窄化 union，两端同参零转换；畸形载荷缺字段按
 * 缺失处理不硬解。toolName 缺席时 tool 字段不出现（二态字段纪律）。
 */
function logBridgeNotice(sessionId: string, data: unknown): void {
  const notice =
    typeof data === 'object' && data !== null && 'notice' in data
      ? (data as { notice?: unknown }).notice
      : undefined;
  const kind = typeof notice === 'string' ? notice : '';
  const rawTool =
    typeof data === 'object' && data !== null && 'toolName' in data
      ? (data as { toolName?: unknown }).toolName
      : undefined;
  const toolName = typeof rawTool === 'string' ? rawTool : undefined;
  const fields = {
    component: 'agy-bridge',
    sessionId,
    kind,
    ...(toolName !== undefined ? { tool: toolName } : {}),
  };
  const label =
    BRIDGE_NOTICE_KIND_LABELS[kind] ??
    (kind === '' ? 'kind 缺失的畸形通知' : `未知通知（${kind}）`);
  const msg = `[agy-bridge] 桥车道通知：${label}${toolName !== undefined ? `（工具 ${toolName}）` : ''}`;
  if (BRIDGE_NOTICE_INFO_KINDS.has(kind)) {
    logger.info(fields, msg);
  } else {
    logger.warn(fields, msg);
  }
}
let runtime: WorkflowRuntime;
/**
 * Story 4.0：expose the singleton agent runtime so co-registered dogfood IPC
 * (closure:run-chapter-chain) can call `runChapterChain` without re-creating it.
 * Lazily resolved inside handler invocation — registerAgentIpc runs before any
 * invoke (registerAllIpc order), so the runtime is initialised by then.
 */
export function getAgentRuntime(): WorkflowRuntime {
  if (!runtime) {
    throw new Error('agent runtime not initialised — registerAgentIpc must run first');
  }
  return runtime;
}
/**
 * In-flight stream abort controllers, keyed by sessionId, for agent:abort-run.
 *
 * dogfood T1 CR-T1-022：值是 **Set**（同 session 重叠 invoke 各持一个 controller）——旧单槽
 * `Map<sessionId, AbortController>` 在第二次 invoke 时覆盖、先退者 delete，幸存 run 失 abort
 * 通道。abort-run abort 全部；finally 只删自己的那个（空集才删键——启动对账的
 * `has(sessionId)`「活跃流」判据语义不变：非空集 = 活跃）。
 */
const streamAbortControllers = new Map<string, Set<AbortController>>();
export function registerStreamAbortController(
  sessionId: string,
  controller: AbortController,
): void {
  const set = streamAbortControllers.get(sessionId);
  if (set) set.add(controller);
  else streamAbortControllers.set(sessionId, new Set([controller]));
}
export function unregisterStreamAbortController(
  sessionId: string,
  controller: AbortController,
): void {
  const set = streamAbortControllers.get(sessionId);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) streamAbortControllers.delete(sessionId);
}
export function hasActiveStreamAbortController(sessionId: string): boolean {
  return streamAbortControllers.has(sessionId);
}

// ─── dogfood T1 Stage 3（design §5.4 D4）：per-project 单 run 注册表 ───
//
// 同项目同时只允许一个 run（两会话同项目 run 竞争 project.yaml/章节文件/git 提交 +
// 渲染层键控前的单槽互顶雷区）；跨项目自由并行。key = normalizeProjectKey(projectPath)
// （pathGuard 同款 resolve + win32 大小写归一——防 `C:\a` / `c:/a/` 双 key 漏闸）。
// 闸点 = agent:stream-message + closureChainIpc 两链 IPC 入口 + agent:execute-skill（子
// agent 派发经父 run 同项目，不另拦）+ agent:compact-session（手动压缩也发 LLM 摘要调用，
// trellis-check 补接——占用时 false + warn 而非结构化 rejected，布尔契约通道）；**释放 =
// 各入口 handler 的 finally（经 acquire 返回的 handle.release）**。注册表纯内存——崩溃后
// 随进程消亡，无持久锁死。
//
// dogfood T1 CR-T1-012/021（租约引用计数）：旧「同 sessionId 即放行 + release 按
// sessionId 整键删除」两缺陷——① 同 session 重叠 invoke（cancelAgent 后立刻重发 /
// write_chapter paused → resume 与 leader 收尾并发）先退者的 finally 会释放后者的租约；
// ② runState.beginRun 抛错路的 finally 仍释放第一路租约。现改为 **handle 记账**：
// acquire 返 `{ok:true, release}`，内部按 (projectKey, leaseId) 引用计数；同 sessionId
// 重入 refCount+1；release 幂等只衰减一次，归零才真删键。调用方一律 `finally { release() }`，
// 不再持 sessionId 二次释放。

// U-501 W2（task 09-25 / design §3 分支①）：additive 回填位——链入口（run / re-extract）
// createSession 后把 stub 会话 id 回填进租约，作 delete-session 守卫判据（chainLeaseId 是
// uuid 形态**非** stub id，守卫须能从租约反查 stub 会话）。缺省 ABSENT = 非链形态 / 未回填
//（resume 形态刻意不回填——它用真实 sessionId acquire，守卫分支②词表判定覆盖）。
type ProjectRunLease = { sessionId: string; projectPath: string; stubSessionId?: string };

// 09-21-subagent-bg-decouple W3（design §4.1 / D7）：租约**车道化**——值结构扩双桶。
// - leader 车道（stream-message / execute-skill / compact / 链两车道）：`lease` + `refCount`
//   语义**字节级不变**（同项目 leader 车道互斥、同 sessionId 重入引用计数、幂等 release）。
//   bg-only 期间（后台子会话在跑、无 leader run）`lease` 为 null。
// - bg 车道：`bgSessions`（childSessionId → 引用计数）独立计数，帽 MAX_BG_PER_PROJECT——
//   与 leader 车道/彼此并存，互不触发对方拒绝。
// 写安全依据（research/write-safety-anchors.md）：并发写防护的真不变量在 fs 层 withProjectLock
// （project.yaml 读-改-写全锚）+ 章节原子写 + git_commit 补闸（gitHandlers.ts）——租约是粗粒度
// 前置闸，bg 车道豁免 leader 互斥不破写安全。
type ProjectRunLeaseEntry = {
  /** leader 车道租约；null = 仅 bg 车道占键（后台子会话存活、无 leader run）。 */
  lease: ProjectRunLease | null;
  /** leader 车道活跃句柄数（同 sessionId 重叠 invoke 各持一个）——归零且 bg 空才删键。 */
  refCount: number;
  /** bg 车道：后台子会话引用计数（childSessionId → count），帽 = MAX_BG_PER_PROJECT（distinct sessions）。 */
  bgSessions: Map<string, number>;
  restoreOwner?: NativeRestoreWriteOwner;
  restoreWaiters?: Array<() => void>;
};

const projectActiveRuns = new Map<string, ProjectRunLeaseEntry>();
function settleRestoreRunWaiters(entry: ProjectRunLeaseEntry): void {
  if (entry.refCount > 0 || entry.bgSessions.size) return;
  const waiters = entry.restoreWaiters ?? [];
  entry.restoreWaiters = [];
  for (const done of waiters) done();
}
/** Completion is the existing leader/bg finally release, never a status reset. */
export function sealAgentRunsForRestore(owner: NativeRestoreWriteOwner): void {
  const key = projectWriteKey(owner.projectPath);
  const entry: ProjectRunLeaseEntry = projectActiveRuns.get(key) ?? {
    lease: null,
    refCount: 0,
    bgSessions: new Map(),
  };
  if (entry.restoreOwner) throw new Error('project-restore-busy');
  entry.restoreOwner = owner;
  projectActiveRuns.set(key, entry);
  clearDeferredChaptersMetaSync(owner.projectPath);
  owner.attach('agent', {
    assertSealed() {
      if (projectActiveRuns.get(key) !== entry || entry.restoreOwner !== owner)
        throw new Error('restore-run-owner-changed');
    },
    async drain() {
      try {
        if (typeof cancelBgTasksForProject === 'function')
          cancelBgTasksForProject(owner.projectPath);
      } catch {
        /* bg registry optional in partial mocks */
      }
      const sessions = new Set([
        ...entry.bgSessions.keys(),
        ...(entry.lease ? [entry.lease.stubSessionId ?? entry.lease.sessionId] : []),
      ]);
      for (const id of sessions) {
        for (const controller of streamAbortControllers.get(id) ?? []) controller.abort();
        abortBridgeSession(id);
        runtime.abortRun(id);
      }
      if (entry.refCount > 0 || entry.bgSessions.size)
        await new Promise<void>((resolve) => {
          (entry.restoreWaiters ??= []).push(resolve);
        });
    },
    release() {
      if (entry.restoreOwner !== owner) throw new Error('restore-run-owner-changed');
      clearDeferredChaptersMetaSync(owner.projectPath);
      entry.restoreOwner = undefined;
      if (!entry.refCount && !entry.bgSessions.size) projectActiveRuns.delete(key);
    },
  });
}

/**
 * 链 IPC（closure:run-chapter-chain）的租约 id 前缀——dogfood 路径无 leader 会话，stub
 * parent 在 gate 之后才创建（拒绝时不留半成品 session）。CR-T1-020：**每次 invoke 生成
 * 唯一 id**（`${CHAIN_RUN_LEASE_ID}:${uuid}`）——旧常量 id 会让同项目两条并发链第二路
 * 恒放行 + 先完成者 finally 删掉后者租约。前缀保留（`chain-run:closure:`）供 UI 识别
 * 「链占用」形态（toast 换文案不提供跳转钮——stub 会话不在会话列表，跳转必失败）。
 */
export const CHAIN_RUN_LEASE_ID = 'chain-run:closure';

/**
 * W4（09-21-subagent-bg-decouple U6 存量债）：会话列表可列判定（`agent:list-sessions`
 * 默认过滤）。排除两类非用户会话：
 * ① sessionRole='child'——子会话检视只经钻取/后台任务条进入（防空壳/后台行污染列表）；
 * ② 链 stub parent——closureChainIpc 两入口建的 dogfood/重提取桩（非视图会话；spec
 *    ipc-handlers「stub 会话不在会话列表」的既定意图）。字面量与创建点耦合（closureChainIpc.ts
 *    :885/:1668），mirror :1432 既有字面量判断形态——新增 stub agentName 须两处同步。
 * undefined/null role = 旧 primary 会话（sessionRole 列后加的历史行）——照列。
 */
const STUB_CHAIN_AGENT_NAMES = new Set(['chapter-chain-dogfood', 'chapter-reextract']);

export function isListableSession(s: { sessionRole?: string | null; agentName: string }): boolean {
  if (s.sessionRole === 'child') return false;
  return !STUB_CHAIN_AGENT_NAMES.has(s.agentName);
}

export type ProjectRunGateResult =
  | { ok: true; release: () => void }
  | { ok: false; held: ProjectRunLease };

/** bg 车道闸结果（mirror ProjectRunGateResult 句柄形态；拒绝族新成员 `bg_capacity`）。 */
export type BgRunGateResult =
  | { ok: true; release: () => void }
  | { ok: false; code: 'bg_capacity'; runningCount: number; cap: number; projectPath: string };

/** 无项目归属（不应发生）时的空句柄——不闸，保持既有行为。 */
function noopRelease(): void {
  /* no-op */
}

function onLeaderLeaseReleased(projectPath: string, restoreOwner: unknown): void {
  if (restoreOwner) return;
  if (typeof projectIpc.consumeDeferredUnwatchHostClose === 'function') {
    projectIpc.consumeDeferredUnwatchHostClose(projectPath);
  }
  void flushDeferredChaptersMetaSync(projectPath).catch((err) => {
    getLogger().warn(
      { projectPath, err: err instanceof Error ? err.message : String(err) },
      'flushDeferredChaptersMetaSync failed',
    );
  });
  if (typeof drainPendingLeaderWakeupsForProject === 'function') {
    drainPendingLeaderWakeupsForProject(projectPath);
  }
}

export function acquireProjectRun(
  projectPath: string | undefined,
  sessionId: string,
): ProjectRunGateResult {
  if (projectPath) assertProjectRestoreAdmissionOpen(projectPath);
  if (!projectPath) return { ok: true, release: noopRelease };
  const key = projectWriteKey(projectPath);
  const entry = projectActiveRuns.get(key);
  // leader 车道互斥只看 leader 桶——bg 会话在场不拦 leader（车道并存，W3）。
  if (entry && entry.lease && entry.lease.sessionId !== sessionId) {
    return { ok: false, held: entry.lease };
  }
  if (entry && entry.lease) {
    entry.refCount += 1;
  } else if (entry) {
    // bg-only 键：leader 车道空置——收编租约（语义等价新建）。
    entry.lease = { sessionId, projectPath };
    entry.refCount = 1;
  } else {
    projectActiveRuns.set(key, {
      lease: { sessionId, projectPath },
      refCount: 1,
      bgSessions: new Map(),
    });
  }
  let released = false;
  return {
    ok: true,
    // CR-T1-021：句柄幂等（双 finally / 手滑双调不二次衰减）+ 只衰减自己那一份。
    release: () => {
      if (released) return;
      released = true;
      const current = projectActiveRuns.get(key);
      if (!current || current.lease?.sessionId !== sessionId) return;
      current.refCount -= 1;
      if (current.refCount <= 0) {
        current.lease = null;
        settleRestoreRunWaiters(current);
        if (current.bgSessions.size === 0 && !current.restoreOwner) projectActiveRuns.delete(key);
        onLeaderLeaseReleased(projectPath, current.restoreOwner);
      }
    },
  };
}

/**
 * bg 车道闸（W3，design §4.1）：后台子会话 per-project 独立计数，帽 MAX_BG_PER_PROJECT
 * （与 agent 包 BgTaskRegistry.dispatchBg 的 BgCapacityError 同常量对齐——agent 侧是工具面
 * 权威拒绝（spawn_agent_bg 超帽响亮拒绝），本闸是 shell 侧结构化记账面 + 拒绝族
 * `bg_capacity|heldBy=...` 形态 mirror）。与 leader 车道/彼此并存。
 *
 * 挂接：onRuntimeEvent 泵（本文件）在首个 bg 子会话事件登记、`bg-update` 终态事件释放——
 * agent 包 dispatchBackground 无 IPC 入口，shell 经运行时事件泵感知 bg 子会话生命周期。
 */
export function acquireBgRun(
  projectPath: string | undefined,
  childSessionId: string,
): BgRunGateResult {
  if (projectPath) assertProjectRestoreAdmissionOpen(projectPath);
  if (!projectPath) return { ok: true, release: noopRelease };
  const key = projectWriteKey(projectPath);
  let entry = projectActiveRuns.get(key);
  if (!entry) {
    entry = { lease: null, refCount: 0, bgSessions: new Map() };
    projectActiveRuns.set(key, entry);
  }
  const prev = entry.bgSessions.get(childSessionId) ?? 0;
  if (prev === 0 && entry.bgSessions.size >= MAX_BG_PER_PROJECT) {
    return {
      ok: false,
      code: 'bg_capacity',
      runningCount: entry.bgSessions.size,
      cap: MAX_BG_PER_PROJECT,
      projectPath,
    };
  }
  entry.bgSessions.set(childSessionId, prev + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      releaseBgRun(projectPath, childSessionId);
    },
  };
}

/** bg 车道释放（幂等；bg-only 键随最后一个 bg 会话释放删除——mirror leader 车道句柄语义）。 */
export function releaseBgRun(projectPath: string | undefined, childSessionId: string): void {
  if (!projectPath) return;
  const key = projectWriteKey(projectPath);
  const entry = projectActiveRuns.get(key);
  if (!entry) return;
  const count = (entry.bgSessions.get(childSessionId) ?? 0) - 1;
  if (count <= 0) entry.bgSessions.delete(childSessionId);
  else entry.bgSessions.set(childSessionId, count);
  settleRestoreRunWaiters(entry);
  if (entry.bgSessions.size === 0 && !entry.lease && !entry.restoreOwner)
    projectActiveRuns.delete(key);
}

/**
 * 诊断/测试：强制释放某项目键上该会话的**全部**引用（整键删除）。正常路径一律走
 * `acquire().release`——本函数只用于测试复位与对账兜底。W3：仅摘 leader 桶（bg 桶不动，
 * bg 空且无 leader 租约才整键删）。
 */
export function releaseProjectRun(projectPath: string | undefined, sessionId: string): void {
  if (!projectPath) return;
  const key = projectWriteKey(projectPath);
  const entry = projectActiveRuns.get(key);
  if (entry && entry.lease?.sessionId === sessionId) {
    entry.lease = null;
    entry.refCount = 0;
    settleRestoreRunWaiters(entry);
    if (entry.bgSessions.size === 0 && !entry.restoreOwner) projectActiveRuns.delete(key);
    onLeaderLeaseReleased(projectPath, entry.restoreOwner);
  }
}

/**
 * U-501 W2（design §3 分支①）：链 stub 回填——closureChainIpc 两入口（run / re-extract）
 * createSession 后把 stub 会话 id 记进在途租约（delete-session 守卫判据；mirror
 * releaseProjectRun/getProjectActiveRuns/isProjectLeaderRunActive 的导出操作面先例）。
 * 防伪：仅当租约仍归 leaseSessionId 持有才回填（invoke 已释放 / bg-only 收编后被对账清位
 * 时不写死数据）。幂等（同值覆写）。resume 入口刻意不调——lease.sessionId 本就是 stub id，
 * 守卫分支②覆盖。
 */
export function setChainRunStubSession(
  projectPath: string | undefined,
  leaseSessionId: string,
  stubSessionId: string,
): void {
  if (!projectPath) return;
  const entry = projectActiveRuns.get(projectWriteKey(projectPath));
  if (entry?.lease?.sessionId === leaseSessionId) entry.lease.stubSessionId = stubSessionId;
}

/** 测试/诊断：当前注册表快照（只读；值为 {lease|null, refCount, bgSessions} 结构）。 */
export function getProjectActiveRuns(): ReadonlyMap<string, ProjectRunLeaseEntry> {
  return projectActiveRuns;
}

/**
 * C4.2 W2（design §2.2 / D5）：该项目 leader 车道是否有在途 run（只读查询）。Timeline
 * restore 拦截的 shell 权威判据——口径绑 leader 租约（bg 子会话在场不拦恢复，mirror
 * UI isProjectRunActive 语义绑 leader：bg 与恢复并存是目标态，bg 子 agent 的写入冲突
 * 由 fs 层锁 + git ref 串行兜住，粗粒度恢复闸不做双车道）。生产装配经 gitIpc 注入缝
 * setRestoreProjectRunChecker 消费（gitIpc 保持叶模块不反向依赖本文件的重注册表图）。
 */
export function isProjectLeaderRunActive(projectPath: string | undefined): boolean {
  if (!projectPath) return false;
  const entry = projectActiveRuns.get(projectWriteKey(projectPath));
  return entry?.lease != null;
}

if (typeof projectIpc.setUnwatchProjectRunChecker === 'function') {
  projectIpc.setUnwatchProjectRunChecker(isProjectLeaderRunActive);
}
setProjectMetaLeaderRunChecker(isProjectLeaderRunActive);

/**
 * U-501 W2（design §3 双分支守卫）：该会话是否是**在途链 run 的 stub parent**——
 * ① `lease.stubSessionId === sessionId`：run / re-extract 入口 createSession 后的回填位
 *   （setChainRunStubSession）；
 * ② `lease.sessionId === sessionId ∧ agentName ∈ 链 stub 词表`：resume 形态——
 *   closure:resume-chapter-chain 刻意用真实 sessionId acquire（CR-T1-021 重入语义），分支①
 *   够不到；agentName 单源 runtime.listSessions（磁盘真相，不猜）。
 * dialogue leader（lease.sessionId = 真会话 id 且非 stub 词表）不命中 = 删除维持现行为
 * （design §3 显式非目标——本守卫只守链 stub）。stub 词表复用 isListableSession 同一
 * 模块级 STUB_CHAIN_AGENT_NAMES 单源（:333），不引第二副本。
 */
function isChainStubSessionUnderActiveRun(projectPath: string, sessionId: string): boolean {
  const lease = projectActiveRuns.get(projectWriteKey(projectPath))?.lease;
  if (!lease) return false;
  if (lease.stubSessionId === sessionId) return true;
  if (lease.sessionId === sessionId) {
    const agentName = runtime
      .listSessions(projectPath)
      .sessions.find((s) => s.id === sessionId)?.agentName;
    // CR-9（三层 CR）：sessionId 直等命中但 agentName 查不到（会话行不在磁盘列表）→ 守卫
    // fail-open（返 false 放行）。可听性兜底：warn 记档——该形态下租约仍被此 id 持有而会话
    // 已不可解析，静默放行会让「守卫为何没拦」无从排查。
    if (agentName === undefined) {
      logger.warn(
        { sessionId, projectPath },
        'delete-session guard: lease.sessionId matches but session unresolvable — guard fail-open',
      );
    }
    return agentName !== undefined && STUB_CHAIN_AGENT_NAMES.has(agentName);
  }
  return false;
}

/**
 * D4 启动对账：注册表在内存（启动恒空，无持久锁死）；磁盘 status='running' 的崩溃残留
 * 会话会让 runtime 的 mode-setter 永拒（`session.status === 'running'` guard）+ UI 磁盘
 * 兜底误显运行——逐项目核对归位 idle 并清非活跃注册表项。registerAgentIpc 时异步跑
 * （vitest 环境跳过——测试直调本函数驱动，避免测试进程触真实 machine db）。
 *
 * W3 扩双车道（design §4.1/§4.2）：
 * - bg-tasks.json 启动对账——`getBgTaskRegistry().reconcileInterrupted(project.path)` 把
 *   磁盘 running 行改 interrupted 回写 + 全量 hydrate 进内存（completed/failed/aborted 行
 *   照常可查——「历史可检视」；不复活不谎报 running，design D6/R7）。
 * - 子会话面覆盖——W1 起 bg 子会话有真 running 磁盘态（dispatchBackground updateStatus），
 *   下方逐会话循环天然覆盖 child role（listSessions 无 role 过滤在此恰是正确行为）。
 * - 注册表清扫扩 bg 桶：bg 条目以 streamAbortControllers(childSid)（onRuntimeEvent 登记，
 *   本进程活体判据同 leader 车道）为准——无活体的 stale 条目清除。
 */
function isUninitialisedSqliteError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('database connection is not open') ||
    msg.includes('not initialized') ||
    msg.includes('uninitialized') ||
    msg.includes('uninitialised') ||
    msg.includes('not open') ||
    msg.includes('without sqlite') ||
    msg.includes('has no db') ||
    msg.includes('unowned global/machine db') ||
    msg.includes('must not open machine db') ||
    msg.includes('sqlite_cantopen') ||
    msg.includes('unable to open database file')
  );
}

export async function reconcileStaleProjectRuns(): Promise<void> {
  try {
    const { listProjects } = await import('../db/projectRepository');
    const projects = listProjects().filter((p) => p.path && !p.deletedAt);
    const openProjectKeys = new Set<string>();
    try {
      for (const win of typeof BrowserWindow?.getAllWindows === 'function'
        ? BrowserWindow.getAllWindows()
        : []) {
        const sid = win?.webContents?.id;
        const watched =
          typeof sid === 'number' && typeof getSenderWatchedProjectDir === 'function'
            ? getSenderWatchedProjectDir(sid)
            : undefined;
        if (watched) openProjectKeys.add(projectWriteKey(watched));
      }
    } catch {
      /* ignore in mocked window environments */
    }
    for (const project of projects) {
      const pKey = projectWriteKey(project.path!);
      if (projectActiveRuns.get(pKey)?.restoreOwner) continue;
      // Session discovery opens sessions/index.db; migrate before this first writer.
      if (workspaceMigrationNeedsRecovery(project.path!, 'project'))
        await admitRegisteredProjectIdentity(project.path!);
      // W3：后台任务注册表启动对账（先于会话循环——同 reconcile 时序，逐项目幂等）。
      try {
        getBgTaskRegistry().reconcileInterrupted(project.path!);
      } catch (bgErr) {
        logger.warn(
          {
            err: bgErr instanceof Error ? bgErr.message : String(bgErr),
            projectPath: project.path,
          },
          'projectRunGate: bg-tasks reconciliation failed (non-fatal)',
        );
      }
      let hasActiveStream = false;
      try {
        for (const s of runtime.listSessions(project.path!).sessions) {
          if (s.status !== 'running') continue;
          if (streamAbortControllers.has(s.id)) {
            hasActiveStream = true;
            continue;
          }
          const live = runtime.getSession(s.id, project.path!);
          if (live && live.status === 'running') {
            updateSessionStatus(s.id, 'interrupted');
            logger.info(
              { sessionId: s.id, projectPath: project.path },
              'projectRunGate: stale running session reconciled to interrupted',
            );
          }
        }
      } finally {
        const runEntry = projectActiveRuns.get(pKey);
        const keepOpen =
          openProjectKeys.has(pKey) ||
          hasActiveStream ||
          Boolean(runEntry?.lease) ||
          (runEntry?.bgSessions.size ?? 0) > 0;
        if (!keepOpen && typeof closeProjectSessionDb === 'function') {
          try {
            closeProjectSessionDb(project.path!);
          } catch {
            /* best effort */
          }
        }
      }
    }
    try {
      const { reconcileOrphanCraftDistills } = await import('./craftIpc');
      reconcileOrphanCraftDistills();
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'craft distill: startup ledger reconciliation failed (non-fatal)',
        );
      }
    }
    try {
      const { reconcileOrphanDeconJobs } = await import('./deconIpc');
      reconcileOrphanDeconJobs();
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'decon: stale-job startup reconciliation failed (non-fatal)',
        );
      }
    }
    for (const [key, entry] of [...projectActiveRuns]) {
      if (entry.restoreOwner) continue;
      if (entry.lease && !streamAbortControllers.has(entry.lease.sessionId)) {
        entry.lease = null;
        entry.refCount = 0;
      }
      for (const sid of [...entry.bgSessions.keys()]) {
        if (!streamAbortControllers.has(sid)) entry.bgSessions.delete(sid);
      }
      if (!entry.lease && entry.bgSessions.size === 0) projectActiveRuns.delete(key);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: msg }, 'projectRunGate: stale-run reconciliation failed (non-fatal)');
  }
}

// ─── W3：bg 子会话 shell 侧生命周期记账（design §4.1 车道化挂接 + §5 事件泵） ───
//
// agent 包 dispatchBackground 无 IPC 入口（bg 子 run 全程在 agent 包内进程执行）——shell 经
// onRuntimeEvent 泵（createWorkflowRuntime 装配回调）感知 bg 子会话生命周期：
// - 首个 child 车道事件（sessionRole='child'，bg 子会话专属通道——同步子代理事件冒泡进
//   leader sendEvent 不经此泵）→ acquireBgRun 登记 bg 桶 + 注册 shell AbortController
//   （streamAbortControllers：① 对账「本进程活跃流」判据承认活体 bg 子会话，防 stale 归位
//   误杀；② agent:abort-run 的 IPC 控制器循环可达。子 runLoop 实际停止走 D2 store 链
//   （runtime.abortRun(childSid)）与 registry.cancel——此 controller 是生命周期可见性面）。
// - `bg-update` 终态事件（任务终态恰一次，W2 outcome 链发射）→ 释放 bg 桶 + 注销 controller。
//
// 容量：帽 MAX_BG_PER_PROJECT 与 agent 包 BgCapacityError 同常量；泵路径满帽（理论不可达——
// agent 侧工具面先行拒绝）降级 warn 不破事件流。
const bgChildAbortControllers = new Map<string, AbortController>();

/**
 * CR-4：bg 桶登记时记 childSid → projectPath 映射（模块级）。bg-update 到达时父会话可能已删
 * / 现查 getSession 拿不到 projectPath——释放兜底用登记映射，防 bgSessions 桶泄漏（泄漏槽位
 * 永久占用 bg 车道帽直至重启）。随终态释放 / 测试复位一并清。
 */
const bgChildProjectPaths = new Map<string, string>();

/**
 * bg 子会话运行时事件记账（onRuntimeEvent 泵调用点；导出供测试直驱）。
 * 非子会话事件（leader / bg-update 载荷自身的 parent sid）只走 bg-update 终态分支。
 */
export function noteBgChildRuntimeEvent(
  sessionId: string,
  event: { type: string; data: unknown },
  session?: { sessionRole?: string; projectPath?: string },
): void {
  try {
    if (event.type === 'bg-update') {
      const data = event.data as { childSessionId?: string } | undefined;
      const childSessionId = data?.childSessionId;
      if (childSessionId) {
        // 终态信号 = 清账点：controller 登记与 projectPath 映射都清（controller 缺席〔漂移态/
        // 登记被拒〕不阻碍释放——releaseBgRun 幂等，多减下探为删除）。
        const controller = bgChildAbortControllers.get(childSessionId);
        if (controller) {
          bgChildAbortControllers.delete(childSessionId);
          unregisterStreamAbortController(childSessionId, controller);
        }
        // 反查项目键：终态载荷带 parent 的 projectPath——同键释放（bg-only 键随释放删除）。
        // CR-4 兜底：父会话已删/现查无 projectPath 时用登记映射（登记时值），防桶泄漏。
        const projectPath = session?.projectPath ?? bgChildProjectPaths.get(childSessionId);
        if (projectPath) releaseBgRun(projectPath, childSessionId);
        bgChildProjectPaths.delete(childSessionId);
      }
      return;
    }
    if (event.type !== 'child') return;
    if (session?.sessionRole !== 'child') return;
    if (bgChildAbortControllers.has(sessionId)) return; // 已登记（每子会话首事件登记一次）。
    const gate = acquireBgRun(session?.projectPath, sessionId);
    if (!gate.ok) {
      logger.warn(
        {
          childSessionId: sessionId,
          projectPath: session?.projectPath,
          runningCount: gate.runningCount,
          cap: gate.cap,
        },
        'bgRunGate: bg lane capacity full at runtime-event registration (agent-side cap should have rejected earlier)',
      );
      return;
    }
    // ⚠ acquire 内部已计数——上面的 gate.release 若被调会错释放；此处只持有不释放
    // （释放唯一入口 = bg-update 终态分支）。为句柄语义正确，登记即视为长期持有。
    const controller = new AbortController();
    bgChildAbortControllers.set(sessionId, controller);
    if (session?.projectPath) bgChildProjectPaths.set(sessionId, session.projectPath);
    registerStreamAbortController(sessionId, controller);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('project-restore-in-progress')) {
      try {
        if (session?.projectPath && typeof cancelBgTasksForProject === 'function')
          cancelBgTasksForProject(session.projectPath);
      } catch {
        /* best-effort */
      }
      try {
        const reg = typeof getBgTaskRegistry === 'function' ? getBgTaskRegistry() : undefined;
        const d = event.data as { bgTaskId?: string; taskId?: string } | undefined;
        const tid = d?.bgTaskId ?? d?.taskId;
        if (tid) reg?.cancel(tid);
        else if (session?.projectPath) {
          for (const r of reg?.listByProject(session.projectPath) ?? [])
            if (r.childSessionId === sessionId) reg?.cancel(r.taskId);
        }
        runtime.abortRun(sessionId);
      } catch {
        /* best-effort */
      }
    }
    logger.warn({ err: msg, sessionId }, 'bgRunGate: runtime-event bookkeeping failed (non-fatal)');
  }
}

/** 测试/诊断：清空 bg 子会话记账（mirror 各注册表测试复位形态）。 */
export function _resetBgChildBookkeepingForTest(): void {
  for (const [childSessionId, controller] of [...bgChildAbortControllers]) {
    unregisterStreamAbortController(childSessionId, controller);
  }
  bgChildAbortControllers.clear();
  bgChildProjectPaths.clear();
  for (const [key, entry] of [...projectActiveRuns]) {
    entry.bgSessions.clear();
    if (!entry.lease) projectActiveRuns.delete(key);
  }
}

/**
 * 测试专用（CR-15 双簿记偏差场景构造）：摘除某 bg 子会话的 shell abort controller 登记而不清
 * bg 桶——模拟「bg-update 事件丢失且 controller 生命周期面已消失」的漂移态，供 reconcile
 * 收敛路径断言（偏差必经启动对账清扫收敛）。
 */
export function _unregisterBgChildControllerForTest(childSessionId: string): void {
  const controller = bgChildAbortControllers.get(childSessionId);
  if (!controller) return;
  bgChildAbortControllers.delete(childSessionId);
  unregisterStreamAbortController(childSessionId, controller);
}

let registered = false;

/**
 * CR-16（09-12 子2 CR 批）：agent 缝 body 的 schema 校验门——此前 `as any` 直传使畸形
 * 载荷（坏 thinking 投影的回退链条目等）绕过 generateTextPayloadSchema 直达协议层
 * （schema 存在但从未 parse 真实载荷）。校验语义（校验-only 门，非改写管线）：
 * - 严格 safeParse 直接过 → **原 body 原样过缝**（引用/未知键零改写——快径字节级语义
 *   不变；sessionKey 等两态归一 agent 装配侧已做，parse 产物不取代原 body）。
 * - 缝上载荷可含**指针形态 image part**（`{type:'image', image:{path, b64hash}}`——
 *   agent 零 FS，b64/转述归一在网关 resolveImageParts，generationPartSchema 只认归一
 *   后的 b64Json/mimeType 形态）：首轮失败后把 content 数组里的 image part 置为最小
 *   合法占位复跑一次——复跑成功 = 偏差仅在图片载荷 → 原样放行（指针必须存活到
 *   resolveImageParts；图片 part 自身的畸形由该层 degrade 语义兜底，非本门职责）。
 * - 仍失败 = 真畸形 → 抛（走既有错误路径：reject 上抛，agent 侧 generate 调用点 /
 *   runLoop catch 面不变）。
 */
function assertAgentGenerateBodyValid(body: GenerateTextRequest): void {
  const strict = generateTextPayloadSchema.safeParse(body);
  if (strict.success) return;
  const request = body.request;
  const probe = {
    ...body,
    ...(request === undefined
      ? {}
      : {
          request: {
            ...request,
            ...(Array.isArray(request.messages)
              ? { messages: request.messages.map(placeholderImageParts) }
              : {}),
          },
        }),
  };
  const retried = generateTextPayloadSchema.safeParse(probe);
  if (retried.success) return;
  throw new Error(
    `agent generate body failed schema validation: ${retried.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ')}`,
  );
}

/** CR-16：图片 part 占位化——image part 的载荷整体换成最小合法形态（只用于复跑甄别，不进真实载荷）。 */
function placeholderImageParts(message: unknown): unknown {
  if (
    !message ||
    typeof message !== 'object' ||
    !Array.isArray((message as { content?: unknown }).content)
  ) {
    return message;
  }
  return {
    ...message,
    content: (message as { content: unknown[] }).content.map((part) =>
      part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'image'
        ? {
            type: 'image',
            image: { b64Json: '__placeholder__', mimeType: 'application/octet-stream' },
          }
        : part,
    ),
  };
}

export function registerAgentIpc(getWin: () => BrowserWindow | null) {
  if (typeof projectIpc.setUnwatchProjectRunChecker === 'function') {
    projectIpc.setUnwatchProjectRunChecker(isProjectLeaderRunActive);
  }
  setProjectMetaLeaderRunChecker(isProjectLeaderRunActive);
  // Handlers register once for the app lifetime; a recreated window is resolved
  // lazily via getWin. Re-registering the same channel would throw.
  if (registered) {
    return;
  }
  registered = true;

  // Dogfood T1 Stage 1（流式缝）：按 callbacks 有无分派。只有显式传 onDelta 的
  // Agent text generation routes through native one-shot with schema validation and lane priority.
  const generateTextImpl: GenerateTextFn = async (body, abort, callbacks) => {
    assertAgentGenerateBodyValid(body);
    const request = body.request;
    const sessionId = request.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new ProtocolNotImplementedError('pi one-shot: session-project-unassociated');
    }
    const session = getAgentRuntime().getSession(sessionId);
    const projectPath = session?.projectPath;
    assertNotShowcaseSandboxBilling({ projectPath });
    if (typeof projectPath !== 'string' || projectPath.length === 0) {
      throw new ProtocolNotImplementedError('pi one-shot: session-project-unassociated');
    }
    const modelConfig = localPolicy.isProjectLocalOnly(projectPath)
      ? readModelConfigFromDisk()
      : undefined;
    if (modelConfig)
      localPolicy.assertRefLocalForProject(projectPath, modelConfig, body.ref, 'generate');
    const fallbacks = modelConfig
      ? localPolicy.filterLocalFallbacks(projectPath, modelConfig, body.fallbacks)
      : body.fallbacks;
    const payload = extractOneShotPayload(request as unknown as TextGenerationRequest);
    if (payload === undefined || (request.tools?.length ?? 0) > 0) {
      throw new ProtocolNotImplementedError('pi one-shot: request-shape-unsupported');
    }
    const thinkingLevel = mapThinkingControlToNative(request.thinking);
    const rawInvocationKey = request.invocation?.invocationKey?.trim() ?? '';
    const invocation =
      request.invocation !== undefined && rawInvocationKey.length > 0
        ? { invocationKey: rawInvocationKey, attempt: request.invocation.attempt ?? 1 }
        : { invocationKey: `adhoc:${sessionId}:${randomUUID()}`, attempt: 1 };
    const oneShotLane = request.lane ?? 'dialogue';
    const invokeOneShot = () =>
      runRoutedNativeOneShot({
        projectPath,
        source: 'agent-generate',
        invocationKey: invocation.invocationKey,
        attempt: invocation.attempt,
        modelRef: body.ref,
        system: payload.system,
        history: payload.history,
        user: payload.user,
        thinkingLevel,
        fallbacks,
        maxOutputTokens: request.maxTokens,
        ...(callbacks?.onDelta === undefined
          ? { apiDefaults: { generation: { responseMode: 'json' } } }
          : {}),
        generation: {
          ...(callbacks?.onDelta !== undefined ? { responseMode: 'stream' as const } : {}),
          ...(request.thinking !== undefined ? { thinking: request.thinking } : {}),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.cacheControl !== undefined ? { cacheControl: request.cacheControl } : {}),
        },
        onDelta: undefined,
        ...(callbacks?.onDelta !== undefined ? { onGenerationDelta: callbacks.onDelta } : {}),
        ...(callbacks?.onFallback !== undefined ? { onFallback: callbacks.onFallback } : {}),
        origin: { sessionId, lane: oneShotLane },
        priorityHint: oneShotLane === 'dialogue' ? 'P1' : 'P2',
        abortSignal: abort,
      });
    const routed = await (oneShotLane === 'dialogue'
      ? invokeOneShot()
      : runWithoutRunPhaseObserver(invokeOneShot));
    return oneShotResultToTextResponse(routed);
  };
  setGenerateTextFn(generateTextImpl);

  // Wire CLI bridge adapters and dialogue lane resolvers with injected runtime deps.
  const agyBridgeDeps = agyBridgeProductionDeps({ agentRuntime: getAgentRuntime, getWin });
  installAntigravityCliAdapter(agyBridgeDeps);
  registerCodexLoginIpc();
  installClaudeCodeCliAdapter();
  setAgyBridgeModeResolver(createAgyBridgeLaneModeResolver(agyBridgeDeps));
  setBridgeTurnFn(createAgyBridgeTurnProduction(agyBridgeDeps));

  // 09-19 CLI 白名单 W4：降级带 warn → 事件面上浮安装（一次性 toast 的 shell 补线——
  // 拦截 console.warn 降级签名串；wiring 测试钉死漏安装）。
  installTextAgentDegradationEventFace(notifyUI);

  // 09-01 附件 B3（design §2.3）：agentImageParts 防环注入内核装配——prepareImage
  // （visionAnalysis）/ resolveModelRef（modelGatewayIpc）/ readModelConfig（configIpc）
  // 三者都在既有依赖环上，经此处装配（mirror setGenerateTextFn 注入形态；wiring 由
  // agentIpcStreamDispatch.test 钉死）。CR-003a（决议 a）：转述进度广播发射器——mirror
  // notifyUI 的全窗 webContents.send 广播形态，专用通道 'image-relay-progress'、载荷
  // { current, total }（单窗口 app 无需 session 定向）；直传路/缓存全命中不发，UI 消费
  // 面后置按此载荷形态接入。
  installAgentImagePartsCore({
    prepareImage: prepareVisionImage,
    prepareOriginalImage: prepareOriginalVisionImage,
    resolveModelRef: resolveModel,
    readModelConfig: readModelConfigFromDisk,
    nativeRelay: async (input) => {
      const payload = extractOneShotPayload(input.request);
      if (payload === undefined)
        throw new ProtocolNotImplementedError('native image relay: request-shape-unsupported');
      return oneShotResultToTextResponse(
        await runRoutedNativePreparationOneShot({
          projectPath: input.projectPath,
          source: 'vision-relay',
          invocationKey: `${input.witness.conversationId}:${input.witness.taskId}:image:${input.imageHash}:target:${JSON.stringify(input.targetRef)}`,
          witness: input.witness,
          attempt: 1,
          systemPrompt: payload.system,
          userContent: payload.user,
          abort: input.signal,
        }),
      );
    },
    notifyRelayProgress: (progress) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w || w.isDestroyed?.() || !w.webContents || w.webContents.isDestroyed?.()) continue;
        try {
          w.webContents.send('image-relay-progress', progress);
        } catch {}
      }
    },
  });

  // C3.2 task-model routing: inject the slot resolver next to the generate
  // seam (mirror of setGenerateTextFn — the agent runtime never reads disk
  // config itself). The closure queries readTaskModelSlots per resolve — an
  // mtime+size-gated read (CR-004) whose semantics stay "fresh": a slot change
  // in settings rewrites the sidecar and takes effect on the next dialogue
  // turn / next chain assembly without a restart. A missing/invalid sidecar
  // yields undefined → provider default sentinel → shell auto-pick (the
  // pre-routing path).
  // 09-12 子3 §4.4：闭包上叠 enrichSlotAssignment——key 级 defaults.contextWindow
  // 覆盖注入 assignment.contextWindowTokens（runtime-only，sidecar 永不落盘此字段；
  // 无值恒等返回——零配置键行为逐字节不变）。
  setTaskSlotResolver((slot) => enrichSlotAssignment(readTaskModelSlots()?.[slot]));
  setSessionTitleModelResolver(() => {
    try {
      const config = readModelConfigFromDisk();
      const slots = readTaskModelSlots();
      const fallbackRefs: ModelRef[] = [];
      for (const key of config.keys) {
        if (key.decision || isCliProtocol(key.protocol)) continue;
        for (const model of key.models) {
          if (model.enabled !== false && model.capability === 'text') {
            fallbackRefs.push({ keyId: key.id, modelId: model.id });
          }
        }
      }
      return selectSessionTitleModel({
        resolveSlot: (slot) => slots?.[slot],
        resolveModelMeta: (ref) => {
          try {
            const resolved = resolveModel(ref, config);
            return {
              keyId: resolved.keyId,
              modelId: resolved.modelId,
              protocol: resolved.protocol,
              capability: resolved.capability,
              enabled: true,
            };
          } catch {
            return undefined;
          }
        },
        fallbackRefs,
      });
    } catch {
      return undefined;
    }
  });

  // 9.8 创作模式 W1（design §1.2）：模型池注入缝——mirror setTaskSlotResolver 形态
  //（agent 运行时按 ADR-2 不读盘，shell 注入 sidecar 现读闭包）。readTaskModelPools
  // 无 mtime 缓存直读盘——池解析按议会派发频次触发（低频），改池配置下一次派发生效。
  // 池成员即 ModelRef[]（`pools.<名>.N.*` flat 键的读侧形态），原样透传；未知池名 →
  // undefined → agent 派发面 warn + 回落 slot 路由（多样性降级非可用性降级）。
  setModelPoolResolver((name) => readTaskModelPools()?.[name]);
  setModelPoolCatalogResolver(() => readTaskModelPools());

  // S4b（task 08-25 design §4.1，thinking-controls）：压缩红线策略注入——mirror
  // setTaskSlotResolver 的注入形态（agent 运行时按 ADR-2 不读盘，shell 注入现读闭包）。
  // readUserPreferencesFromDisk 每次现读（configIpc 现有读法，无进程级缓存）→ 用户改红线
  // 下一次 send 生效；preferences 缺 contextCompaction 时读路径回默认 95（configIpc 归一）。
  setContextPolicyProvider(() => readUserPreferencesFromDisk().contextCompaction);
  setLeaderPersonaProvider((ctx) => resolveProjectEffectiveLeaderPersona(ctx?.projectPath));

  const executeToolImpl: ExecuteToolFn = async (toolId, params, ctx) => {
    return handleToolExecute({
      toolId,
      params: params as Record<string, unknown>,
      projectDir: ctx.projectDir,
      sessionId: ctx.sessionId,
      abort: ctx.abort,
      ...(ctx.nativeTurnReference !== undefined
        ? { nativeTurnReference: ctx.nativeTurnReference }
        : {}),
      // 2026-10-22 read-context：write_chapter 冻结的请求局部上下文随工具调用透传（条件展开键 ABSENT，
      // mirror nativeTurnReference；toolExecution 边界 safeParse 复核，坏形态丢弃 + warn 不崩）。
      ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
    });
  };
  setExecuteToolFn(executeToolImpl);

  registerBuiltinTools();
  // Wave 18B+18C glue: ensure `.closure/experts/*.md` custom profiles run through Hermes tiered security guard by default
  void import('../runtime/deepInquiry/genreSisterTemplates')
    .then(({ installDefaultHermesExpertSecurityScanner }) => {
      installDefaultHermesExpertSecurityScanner();
    })
    .catch(() => {
      // Non-fatal: genreSisterTemplates already initializes Hermes scanner at module load.
    });

  // S4b（task 08-25 design §3.2）：runtime 无 stream 车道的方法（manualCompactSession 的
  // compaction 事件）经 onRuntimeEvent 广播——mirror streamMessage 的 sendEvent 形态
  //（agent:stream-event + sessionId/projectPath 附加字段，UI 全局监听同一通道消费）。
  // projectPath 每事件现查（手动压缩低频，getSession 内存 LRU 查询零盘 IO）。
  //
  // Native dialogue/children use the project host; the external CLI bridge retains its executor.
  //
  // modelRef 缺省解析（装配点包装）：child/card 车道刻意不带 task-model 路由
  //（spawn_agent .md 子 agent 不入档；loop 车道 generate 走 provider default 哨兵
  // 由 shell 网关自动选键/模型），对话槽空的车道同理。native host 拒绝缺省
  // modelRef（model-unconfigured）——此处统一在注入前把 undefined 解析成
  // resolveModel default 哨兵产出的具体 {keyId, modelId}（首个启用键的首个启用
  // 模型，与 loop 车道 generate 路径同语义、同盘读新鲜度）。解析失败（零启用
  // 键/模型）不吞——ModelResolutionError 透传，与 loop 车道同等响亮。凭据/协议
  // 解析仍在 host 内经 gateway ensureModel（本包装只定身份，不碰 apiKey）。
  // D3 修正：default 哨兵可选中 CLI 键（首个启用键），native 车道不可执行 CLI 模型
  //（bridge 唯一执行器）——缺省解析限定非 CLI 键；仅 CLI 键/零键时与 legacy 同族
  // ModelResolutionError（消费面先行 supportsNativeModel 门，拒绝后不派发）。
  const resolveNativeModelRef = resolveNativeModelRefForProject;
  const plannedBackfillProjectsByEpisode = new Map<string, Set<string>>();
  let lastPlannedBackfillProject: string | undefined;
  const planWorldBackfill: PlanWorldBackfillPort = async (rawProjectPath, opts) => {
    const resolvedDir = resolvePath(rawProjectPath);
    const [{ getProject, SHOWCASE_SANDBOX_PROJECT_ID }, { planWorldBackfillGaps }] =
      await Promise.all([import('../db/projectRepository'), import('../db/worldStateBackfill')]);
    const proj = getProject(resolvedDir);
    const isShowcase =
      isShowcaseSandboxTarget({
        projectId: proj?.projectId,
        projectDir: resolvedDir,
        projectPath: resolvedDir,
      }) || proj?.projectId === SHOWCASE_SANDBOX_PROJECT_ID;
    if (!isShowcase) lastPlannedBackfillProject = resolvedDir;
    if (!proj) {
      return {
        scannedEpisodes: 0,
        completeCount: 0,
        unverifiedCount: 0,
        limit: opts?.limit ?? 50,
        gaps: [],
      };
    }
    const plan = await planWorldBackfillGaps(proj.projectId, resolvedDir, opts);
    if (!isShowcase) {
      for (const gap of plan.gaps) {
        let dirs = plannedBackfillProjectsByEpisode.get(gap.episodeId);
        if (!dirs) {
          dirs = new Set<string>();
          plannedBackfillProjectsByEpisode.set(gap.episodeId, dirs);
        }
        dirs.add(resolvedDir);
      }
    }
    return {
      scannedEpisodes: plan.scannedEpisodes,
      completeCount: plan.completeCount,
      unverifiedCount: plan.unverifiedCount,
      limit: plan.limit,
      gaps: plan.gaps,
    };
  };
  const publishWorldGeneration = async (
    req: PublishWorldGenerationRequest & { projectPath?: string },
  ) => {
    const [
      { listProjects, getProject: getRegisteredProject, SHOWCASE_SANDBOX_PROJECT_ID },
      { readEpisodeProse },
      { publishWorldGenerationForBackfill },
    ] = await Promise.all([
      import('../db/projectRepository'),
      import('../db/worldStateBackfill'),
      import('./toolHandlers/worldStateHandlers'),
    ]);
    const { projectPath: rawExplicitProjectPath, ...cleanReq } = req;
    const isShowcaseDir = (dir: string, projectId?: string): boolean =>
      projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
      getRegisteredProject(dir)?.projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
      isShowcaseSandboxTarget({ projectId, projectDir: dir, projectPath: dir });
    if (typeof rawExplicitProjectPath === 'string' && rawExplicitProjectPath.trim()) {
      const explicitDir = resolvePath(rawExplicitProjectPath.trim());
      if (isShowcaseDir(explicitDir)) {
        return {
          published: false,
          generationStatus: 'failed' as const,
          detail:
            'showcase-sandbox-readonly: publishWorldGeneration refused on 00000 showcase sandbox',
        };
      }
      return publishWorldGenerationForBackfill(explicitDir, cleanReq);
    }
    const candidateByKey = new Map<string, string>();
    const addCandidate = (dir?: string | null, projectId?: string) => {
      if (!dir || !dir.trim()) return;
      const resolved = resolvePath(dir);
      if (isShowcaseDir(resolved, projectId)) return;
      const key = projectWriteKey(resolved);
      if (!candidateByKey.has(key)) candidateByKey.set(key, resolved);
    };
    for (const dir of plannedBackfillProjectsByEpisode.get(cleanReq.generation.episodeId) ?? [])
      addCandidate(dir);
    addCandidate(lastPlannedBackfillProject);
    for (const s of runtime.listSessions().sessions) addCandidate(s.projectPath);
    for (const p of listProjects()) {
      if (!p.deletedAt) addCandidate(p.path, p.projectId);
    }
    const candidates = [...candidateByKey.values()];
    let targetDir: string | undefined;
    const draftSha256 = cleanReq.generation.basis?.draftSha256;
    const matchedDirs: string[] = [];
    for (const dir of candidates) {
      const ep = await readEpisodeProse(dir, cleanReq.generation.episodeId);
      if (!ep) continue;
      if (!draftSha256) {
        matchedDirs.push(dir);
        continue;
      }
      const wholeSha = createHash('sha256').update(ep.prose, 'utf8').digest('hex');
      const bodySha = createHash('sha256')
        .update(stripChapterFrontmatter(ep.prose), 'utf8')
        .digest('hex');
      if (wholeSha === draftSha256 || bodySha === draftSha256) matchedDirs.push(dir);
    }
    if (matchedDirs.length === 1) {
      targetDir = matchedDirs[0];
    } else if (matchedDirs.length === 0 && !draftSha256) {
      const plannedForEp = [
        ...(plannedBackfillProjectsByEpisode.get(cleanReq.generation.episodeId) ?? []),
      ].filter((d) => !isShowcaseDir(d));
      if (plannedForEp.length === 1) targetDir = plannedForEp[0];
    }
    if (!targetDir) {
      const reason =
        matchedDirs.length > 1
          ? `ambiguous projectDir for publishWorldGeneration (${matchedDirs.length} projects matched episode ${cleanReq.generation.episodeId})`
          : `unable to resolve projectDir for publishWorldGeneration (no exact match for episode ${cleanReq.generation.episodeId})`;
      return { published: false, generationStatus: 'failed' as const, detail: reason };
    }
    return publishWorldGenerationForBackfill(targetDir, cleanReq);
  };
  const nativeDialogueWithDefaults: NativeDialoguePorts & {
    readonly supportsExternalModelForProject?: (
      ref: ModelRef | undefined,
      projectPath?: string,
    ) => Promise<boolean>;
  } = {
    ...nativeDialoguePorts,
    planWorldBackfill,
    captureNativeAuthorOperation: (input) =>
      nativeDialoguePorts.captureNativeAuthorOperation?.(input),
    createNativeChapterSourceValidator: (input) =>
      createNativeChapterSourceValidator({
        ...input,
        readReceipts: readRoutedNativeOperationSourceReceipts,
        readOriginalSourceRevisions: readRoutedNativeOperationSourceRevisions,
      }),
    runNativeTurn: (input, executeTool) =>
      nativeDialoguePorts.runNativeTurn(
        { ...input, modelRef: resolveNativeModelRef(input.modelRef, input.projectPath) },
        executeTool,
      ),
    runNativeChild: (input, executeTool) =>
      runWithoutRunPhaseObserver(() =>
        nativeDialoguePorts.runNativeChild(
          input.operation || input.origin
            ? input
            : { ...input, modelRef: resolveNativeModelRef(input.modelRef, input.projectPath) },
          executeTool,
        ),
      ),
    runNativeCard: (input, executeTool) =>
      runWithoutRunPhaseObserver(() =>
        nativeDialoguePorts.runNativeCard(
          { ...input, modelRef: resolveNativeModelRef(input.modelRef, input.projectPath) },
          executeTool,
        ),
      ),
    sealCardRun: nativeDialoguePorts.sealCardRun,
    cancelCardRuns: nativeDialoguePorts.cancelCardRuns,
    recordExternalTurn: nativeDialoguePorts.recordExternalTurn,
    supportsExternalModel: async (ref) => {
      const resolved = resolveModel(ref ?? { keyId: 'default', modelId: 'default' });
      if (!isCliProtocol(resolved.protocol)) return false;
      const adapter = getCliProviderAdapter(resolved.protocol);
      if (!adapter) return false;
      const { capabilities } = await qualifyCliExecution(adapter, resolved, undefined, undefined, {
        captureArtifacts: false,
      });
      return capabilities.text && capabilities.toolIsolation === 'verified';
    },
    supportsExternalModelForProject: async (ref, projectPath) => {
      if (projectPath && localPolicy.isProjectLocalOnly(projectPath)) return false;
      return nativeDialogueWithDefaults.supportsExternalModel!(ref);
    },
    resolveExternalTurnMode: async (ref, hasTools) => {
      const modelRef = ref ?? { keyId: 'default', modelId: 'default' };
      const resolved = resolveModel(modelRef);
      if (!isCliProtocol(resolved.protocol)) return undefined;
      if (!hasTools) return 'text-only';
      if (resolved.protocol === 'antigravity-cli') {
        const mode = createAgyBridgeLaneModeResolver(agyBridgeDeps)({ modelRef });
        if (mode.mode === 'rejected')
          throw new Error(
            formatCliBridgeConsentError({
              protocol: resolved.protocol,
              state: mode.state,
              conflicts: mode.conflicts,
            }),
          );
        return mode.mode === 'bridge' ? 'closure-tools' : 'text-only';
      }
      const consent = readCliBridgeConsent(resolved.protocol);
      if (consent.state === 'ok') return 'closure-tools';
      if (consent.state === 'declined' || consent.state === 'revoked') return 'text-only';
      throw new Error(formatCliBridgeConsentError(consent));
    },
    // MR-3 D5：per-project 激活问询（native 为正常安装默认）——直通 registry 单源实现，
    // 零 host 构造/零 SQLite，历史安装/项目选择器不再参与。
    isProjectNativeActive: (projectPath) => nativeDialoguePorts.isProjectNativeActive(projectPath),
    // MR-3 D5：单发 one-shot 车道（T→N 消费面）。与 turn/child/card 同族缺省解析包装；
    // 生产消费面经 nativeOneShotRouting（自行 resolveRoutableModelRef 后调 registry facade），
    // 本包装服务注入契约完整性 + agent 侧潜在直调。
    runNativeOneShot: (input) =>
      nativeDialoguePorts.runNativeOneShot({
        ...input,
        modelRef: resolveNativeModelRef(input.modelRef, input.projectPath),
      }),
    // D5 run-budget：当前 run 取消/吊销端口——纯委托（无 modelRef 维度，session_map
    // 在 host 侧单源解析）。
    cancelNativeRun: nativeDialoguePorts.cancelNativeRun,
    supportsNativeModel: nativeDialoguePorts.supportsNativeModel,
    dispatchDeepCardBoard: nativeDialoguePorts.dispatchDeepCardBoard,
    consultCompletedCard: nativeDialoguePorts.consultCompletedCard,
  };
  const createBackgroundRerankIdentity = (input: {
    projectPath: string | undefined;
    requestId: string;
    logicalQueryId: string;
    signal: AbortSignal;
  }): import('../model/localReranker/types').RerankRequestIdentity | undefined => {
    if (!input.projectPath || !input.projectPath.trim()) return undefined;
    if (
      isShowcaseSandboxTarget({ projectPath: input.projectPath, projectDir: input.projectPath })
    ) {
      return undefined;
    }
    try {
      const project = getProject(path.resolve(input.projectPath));
      if (
        project?.projectId &&
        !isShowcaseSandboxTarget({ projectId: project.projectId, projectPath: input.projectPath })
      ) {
        return {
          projectId: project.projectId,
          requestId: input.requestId,
          logicalQueryId: input.logicalQueryId,
          priority: 'background',
          signal: input.signal,
        };
      }
    } catch {
      // Unregistered/mocked DB keeps rerankIdentity optional.
    }
    return undefined;
  };
  runtime = createWorkflowRuntime({
    nativeDialogue: nativeDialogueWithDefaults,
    planWorldBackfill,
    publishWorldGeneration,
    runLeaderEventTurn: async ({
      sessionId,
      projectPath: rawProjectPath,
      kind,
      abortController,
      sendEvent,
      executeStream,
    }) => {
      const candidateProjectPath =
        typeof rawProjectPath === 'string' && rawProjectPath.trim()
          ? rawProjectPath
          : runtime.getSession(sessionId)?.projectPath;
      const resolvedProjectPath =
        typeof candidateProjectPath === 'string' && candidateProjectPath.trim()
          ? candidateProjectPath
          : undefined;
      assertNotShowcaseSandboxBilling({ projectPath: resolvedProjectPath });

      let gateRelease: (() => void) | null = null;
      if (resolvedProjectPath) {
        const gate = acquireProjectRun(resolvedProjectPath, sessionId);
        if (!gate.ok) {
          logger.info(
            { projectPath: resolvedProjectPath, sessionId, kind, heldBy: gate.held.sessionId },
            'leader event turn deferred: another run active in this project',
          );
          throw new Error(`project_run_active|heldBy=${gate.held.sessionId}`);
        }
        gateRelease = gate.release;
      }

      registerStreamAbortController(sessionId, abortController);
      let leaderTerminalSent = false;
      try {
        const execute = async () => {
          const ordinaryRunPlan =
            resolvedProjectPath !== undefined
              ? prepareOrdinaryAuthorRunPlan(resolvedProjectPath)
              : undefined;
          const backgroundRerankIdentity = createBackgroundRerankIdentity({
            projectPath: resolvedProjectPath,
            requestId: `leader-event:${kind}:${sessionId}`,
            logicalQueryId: `leader-event:${kind}:${sessionId}`,
            signal: abortController.signal,
          });
          await runWithGuardedChatObservers(
            {
              targetId: sessionId,
              signal: abortController.signal,
              isTerminated: () => leaderTerminalSent,
              sendEvent,
            },
            () =>
              withRetrievalQuerySession(
                () =>
                  executeStream({
                    ...(ordinaryRunPlan !== undefined ? { runPlan: ordinaryRunPlan } : {}),
                    abortSignal: abortController.signal,
                  }),
                backgroundRerankIdentity,
              ),
          );
        };
        if (resolvedProjectPath) {
          await withProjectPersistenceAdmission(resolvedProjectPath, execute);
        } else {
          await execute();
        }
      } finally {
        leaderTerminalSent = true;
        gateRelease?.();
        unregisterStreamAbortController(sessionId, abortController);
      }
    },
    listStaleChapters: async (projPath) => {
      try {
        const { listStaleChaptersForProject } = await import('./closureChainIpc');
        return typeof listStaleChaptersForProject === 'function'
          ? await listStaleChaptersForProject(projPath)
          : [];
      } catch {
        return [];
      }
    },
    getLiveStudioDraftSummary: (projPath) => {
      try {
        const snapshot = liveStudioDraftMirror.getSnapshot(projPath);
        const tabCount = snapshot?.tabs.length ?? 0;
        const activeTab =
          snapshot?.tabs.find((t) => t.tabId === snapshot.activeTabId) ?? snapshot?.tabs[0];
        let lockedStylePackName: string | undefined;
        try {
          lockedStylePackName = readLockedStylePackSummaryForProject(
            projPath,
            resolveProjectEffectiveRatingTrack(projPath).allowAdult,
          )?.name;
        } catch {}
        if (tabCount === 0 && !lockedStylePackName) return null;
        return {
          tabCount,
          ...(activeTab?.title ? { activeTabTitle: activeTab.title } : {}),
          ...(lockedStylePackName ? { lockedStylePackName } : {}),
        };
      } catch {
        return null;
      }
    },
    getLiveInquiryTreeSummary: async (projPath) => {
      try {
        if (!projPath?.trim() || isShowcaseSandboxTarget({ projectDir: projPath })) return null;
        const [graphMod, treeMod, readMod] = await Promise.all([
          import('../runtime/deepInquiry/inquiryGraphV20'),
          import('../runtime/deepInquiry/livingGapTree'),
          import('../runtime/deepInquiry/readingEngine'),
        ]);
        const snapshots = graphMod.listActiveLivingGapTreesForProject({
          projectPath: projPath,
          maxRuns: 3,
        });
        const reading = readMod.projectActiveReadingGraphSnapshot(projPath);
        const hasReading = reading.summaryLines.length > 0;
        if (snapshots.length === 0 && !hasReading) return null;
        return {
          activeRunCount: snapshots.length,
          runs: snapshots.map((snap) => treeMod.projectLivingGapTreeBriefForLeader(snap)),
          ...(hasReading
            ? {
                readingGraph: {
                  totalSessions: reading.totalSessions,
                  totalTurns: reading.totalTurns,
                  summaryLines: reading.summaryLines.slice(0, 4),
                },
              }
            : {}),
        };
      } catch {
        return null;
      }
    },
    getProjectWorkStateSummary: (projPath, currentSessionId) =>
      buildProjectWorkStateSummary(projPath, currentSessionId, {
        listSessions: (p) => runtime.listSessions(p).sessions,
        getRunState: (sid) => runtime.getRunState(sid),
        hasActiveStream: hasActiveStreamAbortController,
      }),
    resolveOrLoadSessionForWakeup: (targetSessionId, projPath) =>
      resolveOrLoadSessionForWakeupWithRuntime(runtime, targetSessionId, projPath),
    onRuntimeEvent: (sessionId, event) => {
      try {
        // W5：桥 notice 宿主日志留痕（报告车道过滤点——留痕先于广播，不破事件流）。
        if (event.type === 'bridge-notice') {
          logBridgeNotice(sessionId, event.data);
        }
        const session = runtime.getSession(sessionId);
        const projectPath = session?.projectPath;
        // W3：bg 子会话 shell 侧生命周期记账（bg 车道桶 + abort 可达面）——先于广播，
        // 失败不破事件流（函数内自容错）。
        noteBgChildRuntimeEvent(sessionId, event, session);
        sendStreamEventIfAlive(getWin, {
          ...event,
          sessionId,
          projectPath,
          ...(session?.sessionRole ? { sessionRole: session.sessionRole } : {}),
        });
      } catch {
        // Window may have been closed — mirror sendEvent 容错
      }
    },
  });
  installWorldSimV2ChainArtifactInjector(runtime);
  installStyleRevisionPairsChainArtifactInjector(runtime);
  installAgentIncidentBridge({
    getRuntime: () => runtime,
    isProjectLeaderRunActive,
    emitStreamEvent: (payload) => sendStreamEventIfAlive(getWin, payload),
  });
  if (process.env.NODE_ENV !== 'test') {
    void reconcileStaleProjectRuns();
  }

  // ─── Request/Response handlers ───

  registerWorkbenchLocalSessionIpc({ runtime: () => runtime });
  registerWorkbenchRecallIpc();
  registerGatewayClaimsIpc();
  registerGuardedIpc<[CreateSessionInput]>('agent:create-session', {
    frame: 'main',
    extractSandboxTarget: (input) => ({ projectPath: input?.projectPath }),
    handler: async (event, input: CreateSessionInput) => {
      assertNotShowcaseSandboxWrite({ projectPath: input?.projectPath, event });
      assertAgentSenderBound(event, input?.projectPath, 'agent:create-session');
      if (typeof input?.projectPath === 'string' && input.projectPath.trim()) {
        assertWritableSafePath(input.projectPath);
      }
      const { coerceCreateSessionInputTrackScope } = await import('./dualTrackShellHelpers');
      const coerced = coerceCreateSessionInputTrackScope(input);
      const session = runtime.createSession(coerced);
      if (!session.trackScope) session.trackScope = coerced.trackScope;
      if (coerced.boundChapterId && !session.boundChapterId)
        session.boundChapterId = coerced.boundChapterId;
      if (
        session.projectPath &&
        (session.permissionMode === 'execution' || session.permissionMode === 'discussion') &&
        session.capabilityMode !== 'readonly' &&
        session.capabilityMode !== 'discuss' &&
        !isShowcaseSandboxTarget({ projectPath: session.projectPath }) &&
        nativeDialoguePorts.setNativeWorkbenchMode
      ) {
        try {
          await nativeDialoguePorts.setNativeWorkbenchMode({
            projectPath: session.projectPath,
            sessionId: session.id,
            state: session.permissionMode,
          });
        } catch (err) {
          logger.debug(
            { err, sessionId: session.id },
            'best-effort native workbench mode bootstrap skipped on create-session',
          );
        }
      }
      return session;
    },
  });

  const reconcileStaleSessionRunningStatus = async <
    T extends { id: string; status?: string; projectPath?: string },
  >(
    session: T,
    expectedProjectPath?: string,
  ): Promise<T> => {
    if (session.status !== 'running' || streamAbortControllers.has(session.id)) {
      return session;
    }
    const rawTargetPath = expectedProjectPath ?? session.projectPath;
    const resolvedTargetPath =
      typeof rawTargetPath === 'string' && rawTargetPath.trim()
        ? resolvePath(rawTargetPath.trim())
        : undefined;
    // Keep live-process liveness aligned with interrupted-entry collection.
    if (resolvedTargetPath) {
      if (projectActiveRuns.get(projectWriteKey(resolvedTargetPath))?.restoreOwner) {
        return session;
      }
      try {
        const { isNativeChapterChainLiveInProcess } = await import(
          '../runtime/piDurable/dialogueHost'
        );
        if (isNativeChapterChainLiveInProcess(resolvedTargetPath, session.id)) {
          return session;
        }
      } catch {
        // Non-fatal if dialogueHost module is unavailable in minimal unit mocks
      }
    }
    // Skip disk writes on readonly showcase sandboxes; reconcile the returned view only.
    const isSandbox = resolvedTargetPath
      ? isShowcaseSandboxTarget({ projectPath: resolvedTargetPath })
      : false;
    if (!isSandbox) {
      updateSessionStatus(session.id, 'interrupted');
      const cached = runtime.getSession(session.id);
      if (cached && cached.status === 'running') {
        cached.status = 'interrupted';
      }
    }
    session.status = 'interrupted';
    return session;
  };

  registerGuardedIpc<[string, string?]>('agent:get-session', {
    frame: 'main',
    handler: async (event, id: string, projectPath?: string) => {
      assertAgentSenderBound(event, projectPath, 'agent:get-session');
      const cached = runtime.getSession(id);
      const selectedPath = projectPath === undefined ? undefined : resolvePath(projectPath);
      if (
        cached &&
        selectedPath !== undefined &&
        normalizeProjectKey(cached.projectPath) !== normalizeProjectKey(selectedPath)
      )
        return null;
      const session = cached ?? runtime.getSession(id, selectedPath);
      if (!session) return null;
      assertAgentSenderBound(event, session.projectPath, 'agent:get-session');
      // BUG-P1-01: Cold-start stale `running` (e.g. unanswered waiting-for-question from a
      // previous process) must never be returned as `running` when no live stream exists in
      // this process, otherwise UI locks out creating/sending in new sessions.
      await reconcileStaleSessionRunningStatus(session, selectedPath);
      // Resolve path aliases before the first cold cache insertion; presentation reads never open a host.
      const view = { ...session, projectPath: resolvePath(session.projectPath) };
      const enriched = await enrichNativeSessionPresentation(view, readSessionPresentationHistory);
      // Recovery cards carry locators only. No dead promise or original native grant is restored.
      session.pendingQuestions = enriched.pendingQuestions;
      const isNonPrimaryOrStub =
        session.sessionRole === 'child' ||
        session.sessionRole === 'fork' ||
        session.agentName === 'chapter-chain-dogfood' ||
        session.agentName === 'chapter-reextract';
      const review = isNonPrimaryOrStub
        ? { review: null, unavailable: null }
        : readCurrentChapterReview({ projectPath: view.projectPath, sessionId: view.id });
      let hydratedChainModelHistory: ChainModelHistory[] | undefined = enriched.chainModelHistory;
      if (!isNonPrimaryOrStub) {
        try {
          const mod = await import('../runtime/piDurable/interruptedChapterChains');
          const progress =
            typeof mod.readLatestChapterCheckpointProgressDetached === 'function'
              ? mod.readLatestChapterCheckpointProgressDetached({
                  projectPath: view.projectPath,
                  sessionId: view.id,
                })
              : null;
          if (progress) {
            const existingList = Array.isArray(enriched.chainModelHistory)
              ? enriched.chainModelHistory
              : [];
            const progressFields = {
              completedNodes: progress.completedNodes,
              completedNodeCount: progress.completedNodeCount,
              ...(progress.totalNodeCount !== undefined
                ? { totalNodeCount: progress.totalNodeCount }
                : {}),
              ...(progress.failedNodeId !== undefined
                ? { failedNodeId: progress.failedNodeId }
                : {}),
              resumable: progress.resumable,
              partialDraftSaved: progress.partialDraftSaved,
            };
            const matchIdx = existingList.findIndex((item) => item.runId === progress.runId);
            if (matchIdx >= 0) {
              const matched = existingList[matchIdx]!;
              hydratedChainModelHistory = existingList.map((item, idx) =>
                idx === matchIdx
                  ? {
                      ...matched,
                      ...(progress.updatedAt !== undefined && matched.updatedAt === undefined
                        ? { updatedAt: progress.updatedAt }
                        : {}),
                      ...progressFields,
                    }
                  : item,
              );
            } else {
              const synthesized: ChainModelHistory = {
                projectPath: view.projectPath,
                sessionId: view.id,
                runId: progress.runId,
                status: progress.status,
                ...(progress.updatedAt !== undefined ? { updatedAt: progress.updatedAt } : {}),
                modelSelections: [],
                modelFallbacks: [],
                ...progressFields,
              };
              hydratedChainModelHistory = [...existingList, synthesized];
            }
          }
        } catch {
          // Best-effort detached progress hydration; never break session presentation reads.
        }
      }
      return {
        ...enriched,
        ...(hydratedChainModelHistory !== undefined
          ? { chainModelHistory: hydratedChainModelHistory }
          : {}),
        currentChapterReview: review.review,
        currentChapterReviewUnavailable: review.unavailable,
      };
    },
  });

  registerGuardedIpc<
    [string, string | undefined, 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto']
  >('agent:set-session-mode', {
    frame: 'main',
    extractSandboxTarget: (sessionId, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
    }),
    handler: async (event, sessionId, projectPath, mode) => {
      const session = runtime.getSession(sessionId, projectPath);
      assertNotShowcaseSandboxWrite({ projectPath: projectPath ?? session?.projectPath, event });
      assertAgentSenderBound(event, projectPath, 'agent:set-session-mode');
      assertAgentSenderBound(event, session?.projectPath, 'agent:set-session-mode');
      if (
        !session ||
        session.status === 'running' ||
        (mode !== 'discussion' && mode !== 'execution')
      )
        return { ok: false };
      if (
        mode === 'execution' &&
        (session.permissionMode === 'readonly' || session.capabilityMode === 'readonly')
      )
        return { ok: false };
      if (nativeDialoguePorts.setNativeWorkbenchMode) {
        try {
          const authority = await nativeDialoguePorts.setNativeWorkbenchMode({
            projectPath: session.projectPath,
            sessionId,
            state: mode,
          });
          return {
            ok: runtime.setSessionPermissionMode(sessionId, authority.state),
            mode: authority.state,
          };
        } catch (err) {
          if (isShowcaseSandboxReadonlyError(err)) throw err;
          return { ok: false };
        }
      }
      return { ok: runtime.setSessionPermissionMode(sessionId, mode) };
    },
  });

  registerGuardedIpc<[string, string | undefined, 'normal' | 'discuss' | 'plan']>(
    'agent:set-session-behavior-mode',
    {
      frame: 'main',
      extractSandboxTarget: (sessionId, projectPath) => ({
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
      }),
      handler: async (event, sessionId, projectPath, behaviorMode) => {
        assertNotShowcaseSandboxWrite({
          projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
          event,
        });
        assertAgentSenderBound(event, projectPath, 'agent:set-session-behavior-mode');
        if (behaviorMode !== 'normal' && behaviorMode !== 'discuss' && behaviorMode !== 'plan')
          return { ok: false };
        const session = runtime.getSession(sessionId, projectPath);
        assertAgentSenderBound(event, session?.projectPath, 'agent:set-session-behavior-mode');
        if (!session) return { ok: false };
        return { ok: runtime.setSessionBehaviorMode(sessionId, behaviorMode) };
      },
    },
  );

  registerGuardedIpc<[string, string | undefined, boolean]>('agent:set-session-creation-mode', {
    frame: 'main',
    extractSandboxTarget: (sessionId, projectPath) => {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return undefined;
      if (
        projectPath !== undefined &&
        (typeof projectPath !== 'string' || projectPath.trim() === '')
      )
        return undefined;
      return {
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
      };
    },
    handler: async (event, sessionId, projectPath, creationMode) => {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        assertNotShowcaseSandboxWrite({ event });
        return { ok: false };
      }
      if (
        projectPath !== undefined &&
        (typeof projectPath !== 'string' || projectPath.trim() === '')
      ) {
        assertNotShowcaseSandboxWrite({ event });
        return { ok: false };
      }
      assertNotShowcaseSandboxWrite({
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
        event,
      });
      assertAgentSenderBound(event, projectPath, 'agent:set-session-creation-mode');
      if (typeof creationMode !== 'boolean') return { ok: false };
      const session = runtime.getSession(sessionId, projectPath);
      assertAgentSenderBound(event, session?.projectPath, 'agent:set-session-creation-mode');
      if (!session) return { ok: false };
      return { ok: runtime.setSessionCreationMode(sessionId, creationMode) };
    },
  });

  registerGuardedIpc<
    [
      string,
      string | undefined,
      string,
      { balancedAskCategories?: string[]; trustAdjudication?: boolean }?,
    ]
  >('agent:set-session-participation-gear', {
    frame: 'main',
    extractSandboxTarget: (sessionId, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
    }),
    handler: async (event, sessionId, projectPath, gear, options) => {
      assertNotShowcaseSandboxWrite({
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
        event,
      });
      assertAgentSenderBound(event, projectPath, 'agent:set-session-participation-gear');
      const VALID_GEARS = ['smart', 'steer', 'balanced', 'hands_off'];
      const VALID_CATEGORIES = ['protagonist_safety', 'information_gap', 'direction_turn'];
      if (typeof gear !== 'string' || !VALID_GEARS.includes(gear)) return { ok: false };
      if (
        options?.balancedAskCategories !== undefined &&
        (!Array.isArray(options.balancedAskCategories) ||
          options.balancedAskCategories.length < 1 ||
          !options.balancedAskCategories.every(
            (c) => typeof c === 'string' && VALID_CATEGORIES.includes(c),
          ))
      )
        return { ok: false };
      if (
        options?.trustAdjudication !== undefined &&
        typeof options.trustAdjudication !== 'boolean'
      )
        return { ok: false };
      const session = runtime.getSession(sessionId, projectPath);
      assertAgentSenderBound(event, session?.projectPath, 'agent:set-session-participation-gear');
      if (!session) return { ok: false };
      return {
        ok: runtime.setSessionParticipationGear(
          sessionId,
          gear as 'smart' | 'steer' | 'balanced' | 'hands_off',
          options as
            | {
                balancedAskCategories?: (
                  | 'protagonist_safety'
                  | 'information_gap'
                  | 'direction_turn'
                )[];
                trustAdjudication?: boolean;
              }
            | undefined,
        ),
      };
    },
  });

  registerGuardedIpc<[string?, { includeAllRoles?: boolean }?]>('agent:list-sessions', {
    frame: 'main',
    handler: async (event, projectPath?: string, opts?: { includeAllRoles?: boolean }) => {
      assertAgentSenderBound(event, projectPath, 'agent:list-sessions');
      const effectiveProjectPath =
        typeof projectPath === 'string' && projectPath.trim()
          ? projectPath
          : resolveSenderActiveProjectScope(event)?.watchedDir;
      if (
        effectiveProjectPath &&
        !isShowcaseSandboxTarget({ projectPath: effectiveProjectPath }) &&
        workspaceMigrationNeedsRecovery(effectiveProjectPath, 'project')
      ) {
        await admitRegisteredProjectIdentity(effectiveProjectPath);
      }
      const { sessions } = runtime.listSessions(effectiveProjectPath);
      for (const s of sessions) {
        await reconcileStaleSessionRunningStatus(s, effectiveProjectPath);
      }
      return { sessions: opts?.includeAllRoles ? sessions : sessions.filter(isListableSession) };
    },
  });

  registerGuardedIpc<[string?]>('agent:bg-tasks', {
    frame: 'main',
    handler: async (event, projectPath?: string) => {
      assertAgentSenderBound(event, projectPath, 'agent:bg-tasks');
      if (projectPath) {
        try {
          getBgTaskRegistry()?.hydrateProject?.(projectPath);
        } catch (err) {
          if (!isUninitialisedSqliteError(err)) {
            logger.warn(
              { err: err instanceof Error ? err.message : String(err), projectPath },
              'list-interrupted-work: bg-tasks hydrate/reconcile failed (non-fatal)',
            );
          }
        }
      }
      return {
        tasks: projectPath ? (getBgTaskRegistry()?.listByProject?.(projectPath) ?? []) : [],
      };
    },
  });

  registerGuardedIpc<[unknown], ResumeBgTaskResult>(AGENT_RESUMABILITY_CHANNELS.resumeBgTask, {
    frame: 'main',
    extractSandboxTarget: (raw) => {
      const rec =
        raw && typeof raw === 'object'
          ? (raw as { projectPath?: unknown; taskId?: unknown })
          : undefined;
      const projectPath =
        typeof rec?.projectPath === 'string' && rec.projectPath.trim()
          ? rec.projectPath
          : typeof rec?.taskId === 'string'
            ? getBgTaskRegistry()?.get?.(rec.taskId)?.projectPath
            : undefined;
      return { projectPath };
    },
    handler: async (event, raw: unknown): Promise<ResumeBgTaskResult> => {
      const parsed = resumeBgTaskInputSchema.parse(raw);
      const taskProjectPath = getBgTaskRegistry().get(parsed.taskId)?.projectPath;
      const resolvedProjectPath = parsed.projectPath
        ? resolvePath(parsed.projectPath)
        : taskProjectPath;
      assertNotShowcaseSandboxBilling({ projectPath: resolvedProjectPath, event });
      assertAgentSenderBound(event, resolvedProjectPath, AGENT_RESUMABILITY_CHANNELS.resumeBgTask);
      assertAgentSenderBound(event, taskProjectPath, AGENT_RESUMABILITY_CHANNELS.resumeBgTask);
      if (resolvedProjectPath) {
        assertWritableSafePath(resolvedProjectPath);
      }
      const exec = () =>
        runtime.resumeBgTask(parsed.taskId, {
          ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
          initiatedBy: parsed.initiatedBy ?? 'author',
          ...(parsed.additionalPrompt !== undefined
            ? { additionalPrompt: parsed.additionalPrompt }
            : {}),
        });
      return resolvedProjectPath
        ? withProjectPersistenceAdmission(resolvedProjectPath, exec)
        : exec();
    },
  });

  type CollectedInterruptedEntry = {
    item: InterruptedWorkItem;
    runId?: string;
  };

  // Per-project sequential queue for foreground-lane recoveries (chapter-chain / dialogue-turn)
  // so batch "Resume All" returns promptly to the renderer while never colliding on acquireProjectRun,
  // and queuedForegroundRecoveryKeys prevents duplicate concurrent recovery of already-queued items.
  const projectForegroundRecoveryChains = new Map<string, Promise<void>>();
  const queuedForegroundRecoveryKeys = new Set<string>();
  const foregroundRecoveryItemKey = (
    projectPath: string,
    kind: InterruptedWorkItem['kind'],
    id: string,
  ): string => `${projectWriteKey(projectPath)}\0${kind}\0${id}`;

  const normalizeComparableProjectPath = (rawPath: string): string => {
    const trimmed = rawPath.trim();
    const slashNormalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
    if (/^[a-z]:/i.test(slashNormalized)) {
      return slashNormalized.toLowerCase();
    }
    return normalizeProjectKey(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
  };

  const isSameInterruptedProjectPath = (
    candidate: string | undefined | null,
    targetResolvedPath: string,
  ): boolean => {
    if (!candidate || !candidate.trim()) return false;
    return (
      normalizeComparableProjectPath(candidate) ===
      normalizeComparableProjectPath(targetResolvedPath)
    );
  };

  const collectInterruptedEntriesForProject = async (
    rawProjectPath: string,
    opts?: { includeAdultRestricted?: boolean },
  ): Promise<CollectedInterruptedEntry[]> => {
    if (!rawProjectPath || !rawProjectPath.trim()) return [];
    const resolvedPath = resolvePath(rawProjectPath.trim());
    if (projectActiveRuns.get(projectWriteKey(resolvedPath))?.restoreOwner) {
      return [];
    }
    const isSandbox = isShowcaseSandboxTarget({ projectPath: resolvedPath });
    if (!isSandbox && workspaceMigrationNeedsRecovery(resolvedPath, 'project')) {
      await admitRegisteredProjectIdentity(resolvedPath);
    }

    // 1) Reconcile / hydrate bg-tasks without disturbing live in-process bg runs (skip disk writes for showcase sandbox).
    try {
      const registry = getBgTaskRegistry();
      const activeEntry = projectActiveRuns.get(projectWriteKey(resolvedPath));
      const hasLiveBgInProject = [...(activeEntry?.bgSessions.keys() ?? [])].some((sid) =>
        streamAbortControllers.has(sid),
      );
      if (
        !isSandbox &&
        !hasLiveBgInProject &&
        typeof registry.reconcileInterrupted === 'function'
      ) {
        registry.reconcileInterrupted(resolvedPath);
      } else {
        registry.hydrateProject?.(resolvedPath);
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
        'list-interrupted-work: bg-tasks hydrate/reconcile failed (non-fatal)',
      );
    }

    // 2) Reconcile stale running sessions on disk to interrupted when not live in process (skip disk writes for showcase sandbox).
    let allProjectSessions: ReturnType<typeof runtime.listSessions>['sessions'] = [];
    try {
      allProjectSessions = runtime.listSessions(resolvedPath).sessions;
      for (const s of allProjectSessions) {
        if (
          s.projectPath !== undefined &&
          !isSameInterruptedProjectPath(s.projectPath, resolvedPath)
        ) {
          continue;
        }
        if (s.status === 'running' && !streamAbortControllers.has(s.id)) {
          const live = runtime.getSession(s.id, resolvedPath);
          if (
            live &&
            live.status === 'running' &&
            (live.projectPath === undefined ||
              isSameInterruptedProjectPath(live.projectPath, resolvedPath))
          ) {
            if (!isSandbox) updateSessionStatus(s.id, 'interrupted');
            s.status = 'interrupted';
          }
        }
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
        'list-interrupted-work: session listing/reconcile failed (non-fatal)',
      );
    }

    const collected: CollectedInterruptedEntry[] = [];

    // Kind A: bg-task (status === 'interrupted' | 'failed')
    try {
      const bgRecords = getBgTaskRegistry()?.listByProject?.(resolvedPath) ?? [];
      for (const r of bgRecords) {
        if (r.status !== 'interrupted' && r.status !== 'failed') continue;
        if (!isSameInterruptedProjectPath(r.projectPath, resolvedPath)) continue;
        const detail =
          r.status === 'failed' ? r.error || r.promptDigest : r.promptDigest || r.error;
        collected.push({
          item: {
            kind: 'bg-task',
            id: r.taskId,
            projectPath: resolvedPath,
            sessionId: r.parentSessionId,
            title: `后台子代理 · ${r.role}`,
            ...(detail ? { detail } : {}),
            status: r.status,
            updatedAt: r.updatedAt,
            ...(r.autoResumeCount !== undefined ? { autoResumeCount: r.autoResumeCount } : {}),
            resumable: true,
          },
        });
      }
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
          'list-interrupted-work: bg-tasks hydrate/reconcile failed (non-fatal)',
        );
      }
    }

    // Kind B: chapter-chain (orphan running / interrupted / resumable error)
    const chapterChainSessionIds = new Set<string>();
    try {
      const [
        { listInterruptedChapterChainEntriesDetached },
        { isNativeChapterChainLiveInProcess },
      ] = await Promise.all([
        import('../runtime/piDurable/interruptedChapterChains'),
        import('../runtime/piDurable/dialogueHost'),
      ]);
      const chainEntries = listInterruptedChapterChainEntriesDetached({
        projectPath: resolvedPath,
        isSessionRunning: (sid) =>
          streamAbortControllers.has(sid) || isNativeChapterChainLiveInProcess(resolvedPath, sid),
      });
      for (const ce of chainEntries) {
        if (!isSameInterruptedProjectPath(ce.item.projectPath, resolvedPath)) continue;
        if (ce.item.sessionId) chapterChainSessionIds.add(ce.item.sessionId);
        if (
          queuedForegroundRecoveryKeys.has(
            foregroundRecoveryItemKey(resolvedPath, 'chapter-chain', ce.item.id),
          )
        ) {
          continue;
        }
        collected.push({
          runId: ce.runId,
          item: { ...ce.item, projectPath: resolvedPath },
        });
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
        'list-interrupted-work: chapter-chain scan failed (non-fatal)',
      );
    }

    // Kind C: dialogue-turn (listable primary/fork sessions in 'interrupted' state, excluding sessions already listed as chapter-chain)
    for (const s of allProjectSessions) {
      if (!isListableSession(s)) continue;
      if (s.status !== 'interrupted') continue;
      if (s.projectPath !== undefined && !isSameInterruptedProjectPath(s.projectPath, resolvedPath))
        continue;
      if (streamAbortControllers.has(s.id)) continue;
      if (chapterChainSessionIds.has(s.id)) continue;
      if (
        queuedForegroundRecoveryKeys.has(
          foregroundRecoveryItemKey(resolvedPath, 'dialogue-turn', s.id),
        )
      ) {
        continue;
      }
      const rawUpdated = (s as { updatedAt?: unknown }).updatedAt;
      const updatedAt =
        typeof rawUpdated === 'number' && Number.isFinite(rawUpdated)
          ? rawUpdated
          : typeof rawUpdated === 'string'
            ? Date.parse(rawUpdated) || 0
            : 0;
      collected.push({
        item: {
          kind: 'dialogue-turn',
          id: s.id,
          projectPath: resolvedPath,
          sessionId: s.id,
          title: s.title || '未命名对话',
          detail: '对话回合异常中断，可从断点继续回复',
          status: 'interrupted',
          updatedAt,
          resumable: true,
        },
      });
    }

    // Kind D & E: decon & craft-distill (skip for showcase sandbox to avoid global SQLite reconciliation writes)
    if (!isSandbox) {
      try {
        const { listInterruptedDeconJobs } = await import('./deconIpc');
        for (const deconItem of listInterruptedDeconJobs(resolvedPath, opts)) {
          if (!isSameInterruptedProjectPath(deconItem.projectPath, resolvedPath)) continue;
          collected.push({ item: { ...deconItem, projectPath: resolvedPath } });
        }
      } catch (err) {
        if (!isUninitialisedSqliteError(err)) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
            'decon: stale-job startup reconciliation failed (non-fatal)',
          );
        }
      }

      try {
        const { listInterruptedCraftDistills } = await import('./craftIpc');
        for (const distillItem of listInterruptedCraftDistills(resolvedPath, opts)) {
          if (!isSameInterruptedProjectPath(distillItem.projectPath, resolvedPath)) continue;
          collected.push({ item: { ...distillItem, projectPath: resolvedPath } });
        }
      } catch (err) {
        if (!isUninitialisedSqliteError(err)) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
            'craft distill: startup ledger reconciliation failed (non-fatal)',
          );
        }
      }
    }

    // Kind F: deep-inquiry & deep-read (Stage 2 L5 Resumability)
    try {
      const { listInterruptedDeepWorkForProject } = await import(
        '../runtime/deepInquiry/resumabilityBridge'
      );
      for (const deepItem of listInterruptedDeepWorkForProject(resolvedPath)) {
        if (!isSameInterruptedProjectPath(deepItem.projectPath, resolvedPath)) continue;
        collected.push({ item: { ...deepItem, projectPath: resolvedPath } });
      }
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
          'deep inquiry: startup reconciliation failed (non-fatal)',
        );
      }
    }

    return collected.sort((a, b) => b.item.updatedAt - a.item.updatedAt);
  };

  const resolveInterruptedTargetProjects = async (
    event: unknown,
    explicitProjectPath: string | undefined,
    wasExplicitlyBlank: boolean,
    channel: string,
  ): Promise<string[]> => {
    if (wasExplicitlyBlank) return [];
    if (explicitProjectPath !== undefined) {
      const trimmed = explicitProjectPath.trim();
      if (!trimmed) return [];
      const resolved = resolvePath(trimmed);
      assertSafePath(resolved);
      assertSenderBoundToProject(event as { sender?: { id?: number } } | null | undefined, {
        projectDir: resolved,
        channel,
      });
      return [resolved];
    }
    const activeWatched = resolveSenderActiveProjectScope(
      event as { sender?: { id?: number } } | null | undefined,
    )?.watchedDir;
    if (activeWatched) return [resolvePath(activeWatched)];
    if (typeof getSenderWatchedProjectDir === 'function' && event && typeof event === 'object') {
      try {
        const senderId = (event as { sender?: { id?: unknown } }).sender?.id;
        if (typeof senderId === 'number') {
          const watchedDir = getSenderWatchedProjectDir(senderId);
          if (typeof watchedDir === 'string' && watchedDir.trim().length > 0)
            return [resolvePath(watchedDir.trim())];
        }
      } catch {
        /* ignore */
      }
    }
    return [];
  };

  registerGuardedIpc<[unknown?], ListInterruptedWorkResult>(
    AGENT_RESUMABILITY_CHANNELS.listInterruptedWork,
    {
      frame: 'main',
      handler: async (event, raw?: unknown): Promise<ListInterruptedWorkResult> => {
        const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        const explicitlyBlank =
          typeof rawObj.projectPath === 'string' && rawObj.projectPath.trim().length === 0;
        const sanitizedRaw = explicitlyBlank ? { ...rawObj, projectPath: undefined } : rawObj;
        const parsed = listInterruptedWorkInputSchema.parse(sanitizedRaw);
        const targetProjects = await resolveInterruptedTargetProjects(
          event,
          parsed.projectPath,
          explicitlyBlank,
          AGENT_RESUMABILITY_CHANNELS.listInterruptedWork,
        );
        const allEntries: CollectedInterruptedEntry[] = [];
        for (const projPath of targetProjects) {
          const projEntries = await collectInterruptedEntriesForProject(projPath);
          allEntries.push(...projEntries);
        }
        allEntries.sort((a, b) => b.item.updatedAt - a.item.updatedAt);
        return { items: allEntries.map((e) => e.item) };
      },
    },
  );

  const enqueueForegroundRecovery = (
    projectPath: string,
    recoveryItemKey: string,
    task: () => Promise<unknown>,
  ): void => {
    const key = projectWriteKey(projectPath);
    queuedForegroundRecoveryKeys.add(recoveryItemKey);
    const prev = projectForegroundRecoveryChains.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const result = await task();
        if (
          result &&
          typeof result === 'object' &&
          (result as { status?: unknown }).status === 'error'
        ) {
          const errors = Array.isArray((result as { errors?: unknown }).errors)
            ? (result as { errors: unknown[] }).errors.map(String)
            : [];
          logger.error(
            { projectPath, recoveryItemKey, errors },
            'recover-interrupted-work: foreground continuation returned error status',
          );
        }
      })
      .catch((err) => {
        logger.error(
          { projectPath, err: err instanceof Error ? err.message : String(err) },
          'recover-interrupted-work: foreground continuation failed',
        );
      })
      .finally(() => {
        queuedForegroundRecoveryKeys.delete(recoveryItemKey);
        if (projectForegroundRecoveryChains.get(key) === next) {
          projectForegroundRecoveryChains.delete(key);
        }
      });
    projectForegroundRecoveryChains.set(key, next);
  };

  registerGuardedIpc<[unknown], RecoverInterruptedWorkResult>(
    AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork,
    {
      frame: 'main',
      extractSandboxTarget: (raw) => ({
        projectPath:
          raw && typeof raw === 'object'
            ? (raw as { projectPath?: unknown }).projectPath
            : undefined,
      }),
      handler: async (event, raw: unknown): Promise<RecoverInterruptedWorkResult> => {
        const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        assertNotShowcaseSandboxBilling({ projectPath: rawObj.projectPath, event });
        const explicitlyBlank =
          typeof rawObj.projectPath === 'string' && rawObj.projectPath.trim().length === 0;
        const sanitizedRaw = explicitlyBlank ? { ...rawObj, projectPath: undefined } : rawObj;
        const parsed = recoverInterruptedWorkInputSchema.parse(sanitizedRaw);
        const action = parsed.action ?? 'resume';
        const targetProjects = await resolveInterruptedTargetProjects(
          event,
          parsed.projectPath,
          explicitlyBlank,
          AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork,
        );
        const discovered: CollectedInterruptedEntry[] = [];
        for (const projPath of targetProjects) {
          discovered.push(
            ...(await collectInterruptedEntriesForProject(projPath, {
              includeAdultRestricted: action === 'dismiss',
            })),
          );
        }

        const byId = new Map<string, CollectedInterruptedEntry>();
        for (const entry of discovered) {
          if (!byId.has(entry.item.id)) byId.set(entry.item.id, entry);
        }

        const resumedIds: string[] = [];
        const dismissedIds: string[] = [];
        const failed: RecoverInterruptedWorkFailure[] = [];

        const selectedEntries: CollectedInterruptedEntry[] = [];
        if (parsed.itemIds && parsed.itemIds.length > 0) {
          for (const requestedId of parsed.itemIds) {
            const found = byId.get(requestedId);
            if (!found) {
              const alreadyQueued = targetProjects.some(
                (projPath) =>
                  queuedForegroundRecoveryKeys.has(
                    foregroundRecoveryItemKey(projPath, 'chapter-chain', requestedId),
                  ) ||
                  queuedForegroundRecoveryKeys.has(
                    foregroundRecoveryItemKey(projPath, 'dialogue-turn', requestedId),
                  ),
              );
              failed.push({
                id: requestedId,
                error: alreadyQueued ? 'already-recovering' : 'interrupted-item-not-found',
              });
            } else {
              selectedEntries.push(found);
            }
          }
        } else {
          selectedEntries.push(...discovered);
        }

        // Order: background lanes first (bg-task, decon, craft-distill, deep-inquiry, deep-read), then chapter-chain, then dialogue-turn.
        const kindPriority: Record<InterruptedWorkItem['kind'], number> = {
          'bg-task': 0,
          decon: 1,
          'craft-distill': 2,
          'deep-inquiry': 3,
          'deep-read': 4,
          'chapter-chain': 5,
          'dialogue-turn': 6,
        };
        selectedEntries.sort((a, b) => kindPriority[a.item.kind] - kindPriority[b.item.kind]);

        for (const entry of selectedEntries) {
          const { item, runId } = entry;
          const projPath =
            item.projectPath ?? (parsed.projectPath ? resolvePath(parsed.projectPath) : undefined);
          if (projPath) {
            assertNotShowcaseSandboxBilling({ projectPath: projPath, event });
            assertAgentSenderBound(
              event,
              projPath,
              AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork,
            );
            assertWritableSafePath(projPath);
          }

          try {
            if (action === 'dismiss') {
              if (item.kind === 'bg-task') {
                const rec = getBgTaskRegistry().get(item.id);
                if (!rec) {
                  failed.push({ id: item.id, kind: item.kind, error: 'bg-task-not-found' });
                  continue;
                }
                if (projPath && !isSameInterruptedProjectPath(rec.projectPath, projPath)) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-scope-mismatch' });
                  continue;
                }
                const targetProj = resolvePath(rec.projectPath);
                const dismissRes = await withProjectPersistenceAdmission(targetProj, async () =>
                  getBgTaskRegistry().dismissInterrupted(item.id),
                );
                if (!dismissRes.ok) {
                  failed.push({ id: item.id, kind: item.kind, error: dismissRes.error });
                  continue;
                }
                dismissedIds.push(item.id);
                continue;
              }

              if (item.kind === 'dialogue-turn') {
                const sid = item.sessionId ?? item.id;
                if (projPath) runtime.getSession(sid, projPath);
                updateSessionStatus(sid, 'idle');
                dismissedIds.push(item.id);
                continue;
              }

              if (item.kind === 'chapter-chain') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const sid = item.sessionId ?? item.id;
                const { invokeResumeChapterChain } = await import('./closureChainIpc');
                const abortRes = await invokeResumeChapterChain(event, {
                  projectPath: projPath,
                  sessionId: sid,
                  ...(runId ? { expectedRunId: runId } : {}),
                  ...(item.chapterId ? { chapterId: item.chapterId } : {}),
                  action: 'abort',
                });
                if (
                  abortRes.status === 'error' &&
                  abortRes.errors.includes('closure-chain-ipc-not-registered')
                ) {
                  await runtime.cancelChapterOperation(sid, projPath, runId);
                  runtime.clearChainSnapshot(sid);
                } else if (abortRes.status === 'error') {
                  failed.push({
                    id: item.id,
                    kind: item.kind,
                    error: abortRes.errors.join('; ') || 'abort-failed',
                  });
                  continue;
                }
                const live = runtime.getSession(sid, projPath);
                if (live && live.status === 'interrupted') {
                  updateSessionStatus(sid, 'idle');
                }
                dismissedIds.push(item.id);
                continue;
              }

              if (item.kind === 'decon') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const { recoverInterruptedDeconJobs } = await import('./deconIpc');
                const res = await recoverInterruptedDeconJobs({
                  projectPath: projPath,
                  itemIds: [item.id],
                  action: 'dismiss',
                });
                dismissedIds.push(...res.dismissedIds);
                failed.push(...res.failed);
                continue;
              }

              if (item.kind === 'craft-distill') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const { recoverInterruptedCraftDistills } = await import('./craftIpc');
                const res = await recoverInterruptedCraftDistills({
                  projectPath: projPath,
                  itemIds: [item.id],
                  action: 'dismiss',
                });
                dismissedIds.push(...res.dismissedIds);
                failed.push(...res.failed);
                continue;
              }

              if (item.kind === 'deep-inquiry' || item.kind === 'deep-read') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const { recoverInterruptedDeepWork } = await import(
                  '../runtime/deepInquiry/resumabilityBridge'
                );
                const res = await recoverInterruptedDeepWork({
                  projectPath: projPath,
                  itemIds: [item.id],
                  kind: item.kind,
                  action: 'dismiss',
                });
                dismissedIds.push(...res.dismissedIds);
                failed.push(...res.failed);
                continue;
              }
            } else {
              // action === 'resume'
              if (item.kind === 'bg-task') {
                const rec = getBgTaskRegistry().get(item.id);
                if (rec && projPath && !isSameInterruptedProjectPath(rec.projectPath, projPath)) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-mismatch' });
                  continue;
                }
                const res = await (projPath
                  ? withProjectPersistenceAdmission(projPath, () =>
                      runtime.resumeBgTask(item.id, {
                        projectPath: projPath,
                        initiatedBy: 'author',
                      }),
                    )
                  : runtime.resumeBgTask(item.id, { initiatedBy: 'author' }));
                if (res.ok) {
                  resumedIds.push(item.id);
                } else {
                  failed.push({ id: item.id, kind: item.kind, error: res.error });
                }
                continue;
              }

              if (item.kind === 'decon') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const { recoverInterruptedDeconJobs } = await import('./deconIpc');
                const res = await recoverInterruptedDeconJobs({
                  projectPath: projPath,
                  itemIds: [item.id],
                  action: 'resume',
                });
                resumedIds.push(...res.resumedIds);
                failed.push(...res.failed);
                continue;
              }

              if (item.kind === 'craft-distill') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const { recoverInterruptedCraftDistills } = await import('./craftIpc');
                const res = await recoverInterruptedCraftDistills({
                  projectPath: projPath,
                  itemIds: [item.id],
                  action: 'resume',
                });
                resumedIds.push(...res.resumedIds);
                failed.push(...res.failed);
                continue;
              }

              if (item.kind === 'deep-inquiry' || item.kind === 'deep-read') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const { recoverInterruptedDeepWork } = await import(
                  '../runtime/deepInquiry/resumabilityBridge'
                );
                const res = await recoverInterruptedDeepWork({
                  projectPath: projPath,
                  itemIds: [item.id],
                  kind: item.kind,
                  action: 'resume',
                });
                resumedIds.push(...res.resumedIds);
                failed.push(...res.failed);
                continue;
              }

              if (item.kind === 'chapter-chain') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const recoveryKey = foregroundRecoveryItemKey(projPath, 'chapter-chain', item.id);
                if (queuedForegroundRecoveryKeys.has(recoveryKey)) {
                  failed.push({ id: item.id, kind: item.kind, error: 'already-recovering' });
                  continue;
                }
                if (
                  isProjectLeaderRunActive(projPath) &&
                  !projectForegroundRecoveryChains.has(projectWriteKey(projPath))
                ) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project_run_active' });
                  continue;
                }
                const sid = item.sessionId ?? item.id;
                const closureChainMod = await import('./closureChainIpc');
                const { invokeResumeChapterChain } = closureChainMod;
                // P2-3: Synchronous pre-flight authority verification BEFORE pushing resumedIds.
                // Rejects discussion / non-execution sessions cleanly so the UI recovery banner
                // stays visible and can offer discussion fallback or switch to execution mode.
                const checkAuthorityFn = (() => {
                  try {
                    return typeof closureChainMod.checkResumeChapterChainAuthority === 'function'
                      ? closureChainMod.checkResumeChapterChainAuthority
                      : undefined;
                  } catch {
                    return undefined;
                  }
                })();
                const authCheck = checkAuthorityFn
                  ? await checkAuthorityFn(projPath, sid)
                  : (() => {
                      const liveSession = runtime.getSession(sid, projPath);
                      const mode = liveSession?.permissionMode;
                      if (mode !== undefined && mode !== 'execution' && mode !== 'auto') {
                        return {
                          ok: false as const,
                          error:
                            mode === 'discussion'
                              ? 'authority-revoked:discussion-mode'
                              : `authority-revoked:${mode}-mode`,
                        };
                      }
                      return { ok: true as const };
                    })();
                if (!authCheck.ok) {
                  failed.push({ id: item.id, kind: item.kind, error: authCheck.error });
                  continue;
                }
                resumedIds.push(item.id);
                const emitRecoveryError = (targetSid: string, targetProj: string, msg: string) => {
                  sendStreamEventIfAlive(getWin, {
                    type: 'error',
                    sessionId: targetSid,
                    projectPath: targetProj,
                    data: { message: msg },
                  });
                };
                enqueueForegroundRecovery(projPath, recoveryKey, async () => {
                  try {
                    const res = await invokeResumeChapterChain(event, {
                      projectPath: projPath,
                      sessionId: sid,
                      ...(runId ? { expectedRunId: runId } : {}),
                      ...(item.chapterId ? { chapterId: item.chapterId } : {}),
                      action: 'continue',
                    });
                    if (res && res.status === 'error') {
                      logger.error(
                        {
                          projectPath: projPath,
                          sessionId: sid,
                          itemId: item.id,
                          errors: res.errors,
                        },
                        'recover-interrupted-work: chapter-chain continuation returned error',
                      );
                      emitRecoveryError(
                        sid,
                        projPath,
                        res.errors?.join('; ') || 'chapter-chain-resume-failed',
                      );
                    }
                    return res;
                  } catch (err) {
                    emitRecoveryError(
                      sid,
                      projPath,
                      err instanceof Error ? err.message : String(err),
                    );
                    throw err;
                  }
                });
                continue;
              }

              if (item.kind === 'dialogue-turn') {
                if (!projPath) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
                  continue;
                }
                const recoveryKey = foregroundRecoveryItemKey(projPath, 'dialogue-turn', item.id);
                if (queuedForegroundRecoveryKeys.has(recoveryKey)) {
                  failed.push({ id: item.id, kind: item.kind, error: 'already-recovering' });
                  continue;
                }
                if (
                  isProjectLeaderRunActive(projPath) &&
                  !projectForegroundRecoveryChains.has(projectWriteKey(projPath))
                ) {
                  failed.push({ id: item.id, kind: item.kind, error: 'project_run_active' });
                  continue;
                }
                const sid = item.sessionId ?? item.id;
                if (!runtime.getSession(sid, projPath)) {
                  failed.push({ id: item.id, kind: item.kind, error: 'session-not-found' });
                  continue;
                }
                resumedIds.push(item.id);
                enqueueForegroundRecovery(projPath, recoveryKey, async () => {
                  const emitErr = (msg: string) => {
                    sendStreamEventIfAlive(getWin, {
                      type: 'error',
                      sessionId: sid,
                      projectPath: projPath,
                      data: { message: msg },
                    });
                  };
                  try {
                    const res = await streamMessage(event, {
                      sessionId: sid,
                      content: '',
                      resumeTurn: { mode: 'continue' },
                    });
                    if (
                      res &&
                      typeof res === 'object' &&
                      (res as { status?: unknown }).status === 'rejected'
                    ) {
                      const rej = res as { code?: unknown; reason?: unknown };
                      emitErr(
                        typeof rej.reason === 'string' && rej.reason.trim()
                          ? rej.reason
                          : typeof rej.code === 'string' && rej.code.trim()
                            ? rej.code
                            : 'dialogue-recovery-rejected',
                      );
                    }
                    return res;
                  } catch (err) {
                    emitErr(err instanceof Error ? err.message : String(err));
                    throw err;
                  }
                });
                continue;
              }
            }
          } catch (err) {
            if (isShowcaseSandboxReadonlyError(err)) throw err;
            failed.push({
              id: item.id,
              kind: item.kind,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        return {
          ok: failed.length === 0,
          resumedIds,
          dismissedIds,
          failed,
        };
      },
    },
  );

  registerGuardedIpc<
    [string, string?, { cascade?: boolean }?],
    import('@closure/shared-contracts').SessionDeletePreviewResult
  >('agent:session-delete-preview', {
    frame: 'main',
    extractSandboxTarget: (id, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(id)?.projectPath,
    }),
    handler: async (event, id: string, projectPath?: string, opts?: { cascade?: boolean }) => {
      const sessionProjectPath = runtime.getSession(id)?.projectPath;
      assertAgentSenderBound(event, projectPath, 'agent:session-delete-preview');
      assertAgentSenderBound(event, sessionProjectPath, 'agent:session-delete-preview');
      if (typeof id !== 'string' || !id.trim()) {
        return { ok: true, draftCount: 0, draftTitles: [] };
      }
      const effectiveProjectPath =
        typeof projectPath === 'string' && projectPath.trim() ? projectPath : sessionProjectPath;
      if (!effectiveProjectPath) {
        return { ok: true, draftCount: 0, draftTitles: [] };
      }
      const targetSessionIds = opts?.cascade
        ? [id, ...runtime.listChildDescendants(id, effectiveProjectPath)]
        : [id];
      return previewWorkbenchDraftsForSessions(effectiveProjectPath, targetSessionIds);
    },
  });

  // U-501：链 stub 拒删守卫 + 级联透传（任一命中整体拒 `{ok:false, reason:'chain-run-active'}`）。
  registerGuardedIpc<[string, string?, { cascade?: boolean; deleteDrafts?: boolean }?]>(
    'agent:delete-session',
    {
      frame: 'main',
      extractSandboxTarget: (id, projectPath) => ({
        projectPath: projectPath ?? runtime.getSession(id)?.projectPath,
      }),
      handler: async (
        event,
        id: string,
        projectPath?: string,
        opts?: { cascade?: boolean; deleteDrafts?: boolean },
      ) => {
        const sessionProjectPath = runtime.getSession(id)?.projectPath;
        assertNotShowcaseSandboxWrite({ projectPath: projectPath ?? sessionProjectPath, event });
        assertAgentSenderBound(event, projectPath, 'agent:delete-session');
        assertAgentSenderBound(event, sessionProjectPath, 'agent:delete-session');
        // CR-8（三层 CR）：cascade 强制而无 projectPath → 定谳为降级单删（runtime 级联分支以
        // projectPath 为门；守卫天然不命中——内存态删除无项目面）。warn 记档防静默语义漂移
        //（调用方本意级联却只得单删，无日志无从对账）。
        if (opts?.cascade && !projectPath) {
          logger.warn(
            { sessionId: id, cascade: true },
            'agent:delete-session: cascade requested without projectPath — degrading to single delete',
          );
        }
        if (projectPath) {
          const guardIds = opts?.cascade
            ? [id, ...runtime.listChildDescendants(id, projectPath)]
            : [id];
          if (guardIds.some((guardId) => isChainStubSessionUnderActiveRun(projectPath, guardId))) {
            logger.info(
              { sessionId: id, projectPath, cascade: opts?.cascade === true },
              'agent:delete-session rejected: chain run active on stub session',
            );
            return { ok: false, reason: 'chain-run-active' as const };
          }
        }
        const { deleted } = runtime.deleteSession(id, projectPath, {
          cascadeChildren: opts?.cascade,
        });
        const effectiveProjectPath =
          typeof projectPath === 'string' && projectPath.trim() ? projectPath : sessionProjectPath;
        if (deleted.length > 0) cleanupIncidentStateForDeletedSessions(deleted);
        if (effectiveProjectPath && deleted.length > 0) {
          try {
            cleanupWorkbenchDraftsForDeletedSessions(effectiveProjectPath, deleted, {
              deleteDrafts: opts?.deleteDrafts,
            });
          } catch (err) {
            logger.warn(
              {
                sessionId: id,
                projectPath: effectiveProjectPath,
                deleteDrafts: opts?.deleteDrafts !== false,
                err: err instanceof Error ? err.message : String(err),
              },
              'agent:delete-session: failed to reconcile workbench drafts for deleted sessions',
            );
          }
        }
        return { ok: true as const, deleted };
      },
    },
  );

  registerGuardedIpc<
    [string, string, string?],
    import('@closure/shared-contracts').RenameAgentSessionResult
  >('agent:rename-session', {
    frame: 'main',
    extractSandboxTarget: (id, _title, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(id)?.projectPath,
    }),
    handler: async (event, id: string, title: string, projectPath?: string) => {
      if (typeof id !== 'string' || !id.trim()) {
        return { ok: false as const, reason: 'not-found' as const };
      }
      if (typeof title !== 'string' || !title.trim()) {
        return { ok: false as const, reason: 'invalid-title' as const };
      }
      const sessionProjectPath = runtime.getSession(id)?.projectPath;
      const effectiveProjectPath =
        typeof projectPath === 'string' && projectPath.trim() ? projectPath : sessionProjectPath;
      assertNotShowcaseSandboxWrite({ projectPath: effectiveProjectPath, event });
      assertAgentSenderBound(event, projectPath, 'agent:rename-session');
      assertAgentSenderBound(event, sessionProjectPath, 'agent:rename-session');
      if (effectiveProjectPath) {
        assertWritableSafePath(effectiveProjectPath);
      }
      const exec = () => runtime.renameSession(id, title, effectiveProjectPath);
      return effectiveProjectPath
        ? await withProjectPersistenceAdmission(effectiveProjectPath, async () => exec())
        : exec();
    },
  });

  // 从此截断（dogfood 2026-08-21）：丢弃 messageId 及其后全部（内存+JSONL+索引）。
  // 纯对话尾巴闸门在 runtime 内核（session.ts）——含工具痕迹/运行中拒绝。
  registerGuardedIpc<[string, string]>('agent:truncate-session', {
    frame: 'main',
    extractSandboxTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (event, sessionId, messageId) => {
      const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: sessionProjectPath, event });
      assertAgentSenderBound(event, sessionProjectPath, 'agent:truncate-session');
      return runtime.truncateSessionFromMessage(sessionId, messageId);
    },
  });

  registerGuardedIpc<[string, string, boolean]>('agent:resolve-confirmation', {
    frame: 'main',
    extractSandboxTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (event, sessionId, callId, approved) => {
      const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: sessionProjectPath, event });
      assertAgentSenderBound(event, sessionProjectPath, 'agent:resolve-confirmation');
      return runtime.resolveConfirmation(sessionId, callId, approved);
    },
  });

  // ── 9.3 强制选择互动：ask_author 提问通道回传面 ──
  const recoveredSubmissions = new Map<
    string,
    { answer: string; result: Promise<{ fallback: boolean }> }
  >();
  registerGuardedIpc<[string, string, ResolveQuestionAnswer, string?]>('agent:resolve-question', {
    frame: 'main',
    extractSandboxTarget: (_sessionId, _questionId, _answer, projectPath) => ({
      ...(projectPath !== undefined ? { projectPath } : {}),
    }),
    handler: async (event, sessionId, questionId, answer, projectPath) => {
      assertNotShowcaseSandboxWrite({ projectPath, event });
      assertAgentSenderBound(event, projectPath, 'agent:resolve-question');
      const kind = (answer as { kind?: unknown } | null | undefined)?.kind;
      if (kind !== 'candidate' && kind !== 'write') {
        throw new Error(`invalid answer: kind must be "candidate" or "write", got ${String(kind)}`);
      }
      const index = (answer as { index?: unknown }).index;
      const text = (answer as { text?: unknown }).text;
      if (
        kind === 'candidate' &&
        (typeof index !== 'number' || !Number.isInteger(index) || index < 0)
      ) {
        throw new Error(
          `invalid answer: candidate index must be a non-negative integer, got ${String(index)}`,
        );
      }
      if (kind === 'write' && (typeof text !== 'string' || !text.trim()))
        throw new Error('invalid answer: write text must be a non-empty string');
      const answerKey = JSON.stringify(kind === 'candidate' ? { kind, index } : { kind, text });
      const cached = runtime.getSession(sessionId);
      const selected = projectPath === undefined ? undefined : resolvePath(projectPath);
      if (
        cached &&
        selected !== undefined &&
        normalizeProjectKey(cached.projectPath) !== normalizeProjectKey(selected)
      )
        throw new Error('native-question-project-mismatch');
      const session = cached ?? runtime.getSession(sessionId, selected);
      if (!session) throw new Error('session not found');
      assertNotShowcaseSandboxWrite({ projectPath: session.projectPath, event });
      assertAgentSenderBound(event, session.projectPath, 'agent:resolve-question');
      const manualAnswerAssociation = sessionId.startsWith('manual-chapter-')
        ? captureAuthorizedNativeProject(event, session.projectPath)
        : undefined;
      const key = `${normalizeProjectKey(session.projectPath)}\0${sessionId}\0${questionId}`;
      const previous = recoveredSubmissions.get(key);
      if (previous) {
        if (previous.answer !== answerKey) throw new Error('native-question-answer-conflict');
        return previous.result;
      }
      const view = await enrichNativeSessionPresentation(session, readSessionPresentationHistory);
      const raced = recoveredSubmissions.get(key);
      if (raced) {
        if (raced.answer !== answerKey) throw new Error('native-question-answer-conflict');
        return raced.result;
      }
      const recovered = view.pendingQuestions?.find(
        (question) => question.questionId === questionId && question.nativeRecovery !== undefined,
      );
      if (questionId.startsWith('native-recovery:') && !recovered)
        throw new Error('native-question-recovery-expired');
      let payload:
        | { kind: 'candidate'; index: number; text: string }
        | { kind: 'write'; text: string };
      if (kind === 'candidate') {
        const headline = view.pendingQuestions?.find(
          (question) => question.questionId === questionId,
        )?.candidates?.[index as number]?.headline;
        if (headline === undefined)
          throw new Error(
            `invalid answer: candidate index ${index} not resolvable for question "${questionId}"`,
          );
        payload = { kind: 'candidate', index: index as number, text: headline };
      } else payload = { kind: 'write', text: text as string };
      const readContextQuestion = view.pendingQuestions?.find(
        (question) => question.questionId === questionId,
      )?.readContextQuestion;
      if (readContextQuestion && !recovered) {
        if (payload.kind !== 'candidate' || !nativeDialoguePorts.answerNativeReadContextQuestion)
          throw new Error('read-context-exact-candidate-required');
        await nativeDialoguePorts.answerNativeReadContextQuestion({
          projectPath: session.projectPath,
          sessionId,
          ref: readContextQuestion,
          answer: payload,
        });
        const resolved = await runtime.resolveQuestion(
          sessionId,
          questionId,
          payload,
          session.projectPath,
        );
        if (resolved.fallback) throw new Error('read-context-answer-recorded-new-input-required');
        return { fallback: false };
      }
      if (questionId.startsWith(WORKBENCH_DISCUSSION_QUESTION_PREFIX)) {
        const pending = view.pendingQuestions?.find(
          (question) => question.questionId === questionId,
        );
        if (
          !pending?.discussionPlan ||
          payload.kind !== 'candidate' ||
          ![0, 1].includes(payload.index)
        )
          throw new Error('workbench-discussion-exact-candidate-required');
        const plan = workbenchDiscussionPlanRefSchema.parse(pending.discussionPlan);
        if (
          plan.projectPath !== session.projectPath ||
          plan.sessionId !== sessionId ||
          questionId !== `${WORKBENCH_DISCUSSION_QUESTION_PREFIX}${plan.id}`
        )
          throw new Error('workbench-discussion-answer-target-mismatch');
        if (!nativeDialoguePorts.answerNativeDiscussionPlan)
          throw new Error('workbench-discussion-port-unavailable');
        await nativeDialoguePorts.answerNativeDiscussionPlan({
          projectPath: session.projectPath,
          sessionId,
          plan,
          questionId,
          answerId: `candidate:${plan.entryId}:${payload.index}`,
          answer: { kind: 'candidate', index: payload.index as 0 | 1, text: payload.text },
        });
        const resolved = await runtime.resolveQuestion(
          sessionId,
          questionId,
          payload,
          session.projectPath,
        );
        if ((resolved as { fallback?: boolean }).fallback === true)
          throw new Error('workbench-discussion-answer-recorded-explicit-continuation-required');
        return { fallback: false };
      }
      if (recovered?.nativeRecovery) {
        session.pendingQuestions = view.pendingQuestions;
        if (readContextQuestion && payload.kind !== 'candidate')
          throw new Error('read-context-exact-candidate-required');
        const continuation = {
          ...structuredClone(recovered.nativeRecovery.reference),
          ...(readContextQuestion && payload.kind === 'candidate'
            ? { readContext: { question: readContextQuestion, answer: payload } }
            : {}),
        };
        const operation = (async () => {
          if (session.status === 'running' || isProjectLeaderRunActive(session.projectPath))
            throw new Error('run already active for session');
          await runtime.resolveQuestion(sessionId, questionId, payload, session.projectPath);
          const authorMessage = session.messages.at(-1);
          if (
            !authorMessage ||
            authorMessage.role !== 'user' ||
            authorMessage.nativeRecovery === undefined
          )
            throw new Error('native-question-answer-not-persisted');
          // Submit is author intent to continue. Reuse the normal lease/abort/event path once.
          const result = streamMessage(
            null,
            { sessionId, content: authorMessage.content },
            continuation,
          );
          void result.catch((error) =>
            logger.error(
              { sessionId, err: error instanceof Error ? error.message : String(error) },
              'native recovered author continuation failed',
            ),
          );
          return { fallback: false };
        })();
        recoveredSubmissions.set(key, { answer: answerKey, result: operation });
        try {
          return await operation;
        } catch (error) {
          recoveredSubmissions.delete(key);
          throw error;
        }
      }
      if (manualAnswerAssociation && questionId.startsWith('chapter-content:')) {
        manualAnswerAssociation.assertCurrent();
        if (!nativeDialoguePorts.answerNativeManualChapterQuestion)
          throw new Error('native-manual-chapter-answer-port-unavailable');
        const committed = await nativeDialoguePorts.answerNativeManualChapterQuestion({
          projectPath: session.projectPath,
          sessionId,
          questionId,
          answer: payload,
        });
        manualAnswerAssociation.assertCurrent();
        if (!committed) throw new Error('native-manual-chapter-question-unavailable');
        const resolved = runtime.resolveQuestion(
          sessionId,
          questionId,
          payload,
          session.projectPath,
        );
        return { fallback: resolved.fallback === true };
      }
      const resolved = (await runtime.resolveQuestion(
        sessionId,
        questionId,
        payload,
        session.projectPath,
      )) as unknown;
      return {
        fallback: (resolved as { fallback?: unknown } | null | undefined)?.fallback === true,
      };
    },
  });

  // 9.3 W3 / D10：待答提问对账查询（断点恢复重显卡读侧入口；W4 消费）。
  registerGuardedIpc<[string, string?]>('agent:list-pending-questions', {
    frame: 'main',
    handler: async (event, sessionId, projectPath) => {
      assertAgentSenderBound(event, projectPath, 'agent:list-pending-questions');
      const cached = runtime.getSession(sessionId);
      const selected = projectPath === undefined ? undefined : resolvePath(projectPath);
      if (
        cached &&
        selected !== undefined &&
        normalizeProjectKey(cached.projectPath) !== normalizeProjectKey(selected)
      )
        return [];
      const session = cached ?? runtime.getSession(sessionId, selected);
      if (!session) return [];
      assertAgentSenderBound(event, session.projectPath, 'agent:list-pending-questions');
      const view = await enrichNativeSessionPresentation(session, readSessionPresentationHistory);
      session.pendingQuestions = view.pendingQuestions;
      return runtime.listPendingQuestions(sessionId, session.projectPath);
    },
  });

  registerGuardedIpc<[string]>('agent:list-skills', {
    frame: 'main',
    handler: async (_event, projectPath) => {
      const skills = await runtime.listSkills(projectPath);
      const { existsSync, lstatSync, readFileSync } = await import('node:fs');
      return skills.map((skill) => {
        if (skill.learned === true) return skill;
        if (!skill.location) return skill;
        const skillMdPath = path.join(skill.location, 'SKILL.md');
        if (!existsSync(skillMdPath)) return skill;
        try {
          const stat = lstatSync(skillMdPath);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65_536) return skill;
          const raw = readFileSync(skillMdPath, 'utf8')
            .replace(/^\uFEFF/, '')
            .replace(/\r\n/g, '\n');
          if (!raw.startsWith('---\n')) return skill;
          const endIdx = raw.indexOf('\n---', 3);
          if (endIdx < 0) return skill;
          if (/^[ \t]*learned[ \t]*:[ \t]*true[ \t]*(?:#.*)?$/im.test(raw.slice(4, endIdx))) {
            return { ...skill, learned: true };
          }
        } catch {
          // Ignore optional learned frontmatter read failures.
        }
        return skill;
      });
    },
  });

  // 9.5 W3（design §4 D5）：方法论动态推荐拉取——per-project 最新成功判定（只读，
  // 不触发判定；判定挂 leader turn 装配，无 leader 会话恒 null）。D6：未判定过 / 判定
  // 降级 → null，Picker 推荐位零占位。
  registerGuardedIpc<[string, string?]>('agent:get-methodology-recommendation', {
    frame: 'main',
    handler: async (event, projectPath, sessionId) => {
      const selected = getSenderWatchedProjectDir(event.sender.id);
      if (!selected || normalizeProjectKey(selected) !== normalizeProjectKey(projectPath))
        return null;
      if (!sessionId) return runtime.getMethodologyRecommendation(projectPath);
      const assertRequestCurrent = () => {
        const current = getSenderWatchedProjectDir(event.sender.id);
        if (!current || normalizeProjectKey(current) !== normalizeProjectKey(projectPath))
          throw new Error('native-methodology-maintenance-project-unassociated');
      };
      return runtime.getMethodologyRecommendation(
        projectPath,
        createMethodologyMaintenanceRead({
          runtime,
          projectPath,
          sessionId,
          assertRequestCurrent,
          isBusy: () => isProjectLeaderRunActive(projectPath),
          registerAbort: (controller) => registerStreamAbortController(sessionId, controller),
          unregisterAbort: (controller) => unregisterStreamAbortController(sessionId, controller),
          resolveExternalTurnMode: nativeDialogueWithDefaults.resolveExternalTurnMode,
        }),
      );
    },
  });

  // dogfood T1 CR-T1-032：第四 run 车道补 D4 同款闸（skill 执行也是同项目 run——与
  // stream-message/链入口共享 projectActiveRuns 注册表，防孤儿键绕闸）。会话缺失时不闸
  // （既有 'session not found' throw 路径不变）。拒绝形态 mirror stream-message 的
  // 结构化拒绝（status:'rejected' + code + 占用者）。
  registerGuardedIpc<[string, string, (string | ExecuteSkillRequest)?]>('agent:execute-skill', {
    frame: 'main',
    extractSandboxTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (event, sessionId, skillName, request) => {
      const session = runtime.getSession(sessionId);
      assertNotShowcaseSandboxBilling({ projectPath: session?.projectPath, event });
      assertAgentSenderBound(event, session?.projectPath, 'agent:execute-skill');
      const gate = session
        ? acquireProjectRun(session.projectPath, sessionId)
        : { ok: true as const, release: noopRelease };
      if (!gate.ok) {
        logger.info(
          { projectPath: session?.projectPath, sessionId, heldBy: gate.held.sessionId },
          'agent execute-skill rejected: another run active in this project',
        );
        return {
          status: 'rejected',
          code: 'project_run_active',
          heldBySessionId: gate.held.sessionId,
          projectPath: gate.held.projectPath,
        };
      }
      try {
        const execute = () => runtime.executeSkillByName(sessionId, skillName, request);
        return await (session?.projectPath
          ? withProjectPersistenceAdmission(session.projectPath, execute)
          : execute());
      } finally {
        gate.release();
      }
    },
  });

  registerGuardedIpc<[string, { cursor?: string; limit?: number }?]>('agent:native-history', {
    frame: 'main',
    handler: async (event, sessionId, options) => {
      if (typeof sessionId !== 'string' || !sessionId.trim())
        throw new Error('native-session-history:invalid-session');
      assertAgentSenderBound(
        event,
        runtime.getSession(sessionId)?.projectPath,
        'agent:native-history',
      );
      if (
        options !== undefined &&
        (!options ||
          typeof options !== 'object' ||
          (options.cursor !== undefined && typeof options.cursor !== 'string') ||
          (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)))
      ) {
        throw new Error('native-session-history:invalid-options');
      }
      return runtime.readNativeSessionHistory(sessionId, options);
    },
  });

  registerGuardedIpc<[string, string]>('agent:native-fork', {
    frame: 'main',
    extractSandboxTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (event, sessionId, nativeEntryId) => {
      if (
        typeof sessionId !== 'string' ||
        !sessionId.trim() ||
        typeof nativeEntryId !== 'string' ||
        !nativeEntryId.trim()
      ) {
        throw new Error('native-session-fork:invalid-input');
      }
      const session = runtime.getSession(sessionId);
      assertNotShowcaseSandboxWrite({ projectPath: session?.projectPath, event });
      assertAgentSenderBound(event, session?.projectPath, 'agent:native-fork');
      if (!session) throw new Error('session not found');
      const gate = acquireProjectRun(session.projectPath, sessionId);
      if (!gate.ok) throw new Error(`project_run_active|heldBy=${gate.held.sessionId}`);
      try {
        const fork = () => runtime.forkNativeSession(sessionId, nativeEntryId);
        return await (session.projectPath
          ? withProjectPersistenceAdmission(session.projectPath, fork)
          : fork());
      } finally {
        gate.release();
      }
    },
  });

  registerGuardedIpc<[string]>('agent:list-continuations', {
    frame: 'main',
    handler: async (event, sessionId) => {
      assertAgentSenderBound(
        event,
        runtime.getSession(sessionId)?.projectPath,
        'agent:list-continuations',
      );
      return runtime.listContinuations(sessionId);
    },
  });

  registerGuardedIpc<[string, string]>('agent:restore-continuation', {
    frame: 'main',
    extractSandboxTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (event, sessionId, continuationId) => {
      const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: sessionProjectPath, event });
      assertAgentSenderBound(event, sessionProjectPath, 'agent:restore-continuation');
      return runtime.restoreContinuation(sessionId, continuationId);
    },
  });

  registerGuardedIpc<[string]>('agent:abort-run', {
    frame: 'main',
    extractSandboxTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (event, sessionId) => {
      const abortProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: abortProjectPath, event });
      assertAgentSenderBound(event, abortProjectPath, 'agent:abort-run');
      logger.info({ sessionId }, 'agent:abort-run requested (UI stop)');
      for (const controller of streamAbortControllers.get(sessionId) ?? []) controller.abort();
      if (abortBridgeSession(sessionId)) {
        logger.info(
          { sessionId },
          'agent:abort-run: aborted in-flight agy bridge session (local tool execution)',
        );
      }
      // Best-effort durable cancel-basis revocation alongside live abort.
      try {
        const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
        if (
          sessionProjectPath !== undefined &&
          (await nativeDialoguePorts.isProjectNativeActive(sessionProjectPath))
        ) {
          const cancelled = await nativeDialoguePorts.cancelNativeRun({
            projectPath: sessionProjectPath,
            sessionId,
            reason: 'ui-stop',
          });
          if (cancelled.cancelledConversations.length > 0) {
            logger.info(
              { sessionId, conversations: cancelled.cancelledConversations.length },
              'agent:abort-run: durable native cancel-basis revoked (held reservations retained)',
            );
          }
        }
      } catch (err) {
        logger.warn(
          { sessionId, err: err instanceof Error ? err.message : String(err) },
          'agent:abort-run: durable native cancel-basis consumption failed (live abort unchanged)',
        );
      }
      return runtime.abortRun(sessionId);
    },
  });

  registerGuardedIpc<[string]>('agent:compact-session', {
    frame: 'main',
    extractSandboxTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (event, sessionId) => {
      const session = runtime.getSession(sessionId);
      assertNotShowcaseSandboxBilling({ projectPath: session?.projectPath, event });
      assertAgentSenderBound(event, session?.projectPath, 'agent:compact-session');
      const COMPACT_REASONS = new Set([
        'session-not-found',
        'session-running',
        'project-busy',
        'no-compactable-messages',
        'native-compaction-refused',
        'error',
      ]);
      const rt = runtime as {
        manualCompactSessionWithOutcome?: (sid: string, opts?: ManualCompactionOptions) => unknown;
        manualCompactSession?: (sid: string, opts?: ManualCompactionOptions) => unknown;
      };
      const compactFn = rt.manualCompactSessionWithOutcome ?? rt.manualCompactSession;
      if (typeof compactFn !== 'function') {
        logger.warn(
          { sessionId },
          'agent compact-session: runtime manualCompactSession not wired up — returning false',
        );
        return { ok: false, reason: 'error' as const, detail: 'manual-compaction-not-wired' };
      }
      if (session?.status === 'running') return { ok: false, reason: 'session-running' as const };
      const gate = session
        ? acquireProjectRun(session.projectPath, sessionId)
        : { ok: true as const, release: noopRelease };
      if (!gate.ok) {
        logger.warn(
          { projectPath: session?.projectPath, sessionId, heldBy: gate.held.sessionId },
          'agent compact-session rejected: another run active in this project — returning false',
        );
        return {
          ok: false,
          reason: gate.held.sessionId === sessionId ? 'session-running' : 'project-busy',
        };
      }
      const controller = new AbortController();
      let maintenance: ReturnType<typeof createManualCompactionGeneration> | undefined;
      registerStreamAbortController(sessionId, controller);
      try {
        const execute = async () => {
          try {
            const windowTokens = assignmentContextWindowTokens(
              enrichSlotAssignment(readTaskModelSlots()?.dialogue),
            );
            if (session)
              maintenance = createManualCompactionGeneration(runtime, sessionId, controller.signal);
            const compactOpts = maintenance
              ? { ...maintenance.options, ...(windowTokens === undefined ? {} : { windowTokens }) }
              : windowTokens !== undefined
                ? { windowTokens }
                : undefined;
            const res = await compactFn.call(runtime, sessionId, compactOpts);
            if (typeof res === 'boolean') return { ok: res };
            if (
              res &&
              typeof res === 'object' &&
              typeof (res as { ok?: unknown }).ok === 'boolean'
            ) {
              const r = res as Record<string, unknown>;
              const out: {
                ok: boolean;
                compactedCount?: number;
                reason?: string;
                detail?: string;
              } = { ok: r.ok as boolean };
              if (typeof r.compactedCount === 'number' && Number.isFinite(r.compactedCount))
                out.compactedCount = r.compactedCount;
              if (typeof r.reason === 'string' && COMPACT_REASONS.has(r.reason))
                out.reason = r.reason;
              if (typeof r.detail === 'string' && r.detail.trim()) out.detail = r.detail;
              return out;
            }
            logger.warn(
              { sessionId },
              'agent compact-session: runtime manualCompactSession returned a non-boolean — treating as not wired',
            );
            return { ok: false, reason: 'error', detail: 'invalid-compaction-outcome' };
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            logger.warn(
              { sessionId, err: detail },
              'agent compact-session: runtime manualCompactSession threw — returning false',
            );
            return { ok: false, reason: 'error', ...(detail ? { detail } : {}) };
          } finally {
            await maintenance?.finish().catch((error) => {
              logger.warn(
                { sessionId, err: error instanceof Error ? error.message : String(error) },
                'agent compact-session: owned maintenance cleanup failed',
              );
            });
          }
        };
        return await (session?.projectPath
          ? withProjectPersistenceAdmission(session.projectPath, execute)
          : execute());
      } finally {
        unregisterStreamAbortController(sessionId, controller);
        gate.release();
      }
    },
  });

  // ─── Skill package management ───

  registerGuardedIpc<[string?]>('agent:list-skill-packages', {
    frame: 'main',
    handler: async (_event, projectPath) => {
      return listSkillPackages(projectPath);
    },
  });

  registerGuardedIpc<[string, boolean]>('agent:set-package-enabled', {
    frame: 'main',
    handler: async (_event, packageName, enabled) => {
      await setPackageEnabled(packageName, enabled);
      return { ok: true };
    },
  });

  registerGuardedIpc<[string, string, boolean]>('agent:set-skill-enabled', {
    frame: 'main',
    handler: async (_event, packageName, skillName, enabled) => {
      await setSkillEnabled(packageName, skillName, enabled);
      return { ok: true };
    },
  });

  // ─── Streaming handler ───

  const streamMessage = async (
    _event: unknown,
    input: {
      sessionId: string;
      content: string;
      attachments?: unknown[];
      childRoundActionId?: string;
      childRoundTarget?: import('@closure/shared-contracts').WorkbenchChildRoundTarget;
      resumeTurn?: ResumeTurnInput;
    },
    recovery?: PiNativeRecoveredAuthorQuestion,
  ) => {
    if (input.childRoundTarget === undefined && input.childRoundActionId !== undefined) {
      throw new Error('workbench-child-round-action-target-required');
    }
    if (input.childRoundTarget !== undefined) {
      if (
        typeof input.childRoundActionId !== 'string' ||
        !input.childRoundActionId ||
        input.childRoundActionId.length > 256
      ) {
        throw new Error('workbench-child-round-stable-action-required');
      }
      const target = workbenchChildRoundTargetSchema.parse(input.childRoundTarget);
      if (
        target.leaderSessionId !== input.sessionId ||
        recovery !== undefined ||
        input.resumeTurn !== undefined
      ) {
        throw new Error('workbench-child-round-author-target-mismatch');
      }
      input = { ...input, childRoundTarget: target };
    }
    const parsedResumeTurn =
      input.resumeTurn !== undefined ? resumeTurnInputSchema.parse(input.resumeTurn) : undefined;
    const abortController = new AbortController();

    // dogfood T1 Stage 2（design §3.1 / r7 坑 2）：事件 payload 补 projectPath——store 级全局
    // 监听项目隔离的硬前提。会话不在内存时尝试按当前窗口 watched 项目懒加载，避免冷重启尚未
    // get-session 即触发「继续回复」时找不到会话。
    let session = runtime.getSession(input.sessionId);
    if (
      !session &&
      typeof getSenderWatchedProjectDir === 'function' &&
      _event &&
      typeof _event === 'object'
    ) {
      try {
        const senderId = (_event as { sender?: { id?: unknown } }).sender?.id;
        if (typeof senderId === 'number') {
          const watchedDir = getSenderWatchedProjectDir(senderId);
          if (watchedDir) {
            session = runtime.getSession(input.sessionId, watchedDir);
          }
        }
      } catch {
        // Best-effort cold session lookup.
      }
    }
    const projectPath = session?.projectPath;
    assertNotShowcaseSandboxBilling({
      projectPath,
      event: _event as { sender?: { id?: number } } | null | undefined,
    });
    assertAgentSenderBound(_event, projectPath, 'agent:stream-message');

    // Cross-restart ask_author seamless continuation:
    // - If `landFallbackQuestionAnswer` recorded a `nativeRecovery`-stamped user answer in `session.messages.at(-1)`
    //   and the caller invokes `resumeTurn: { mode: 'continue' }` (with empty or matching content), promote it to
    //   the native recovered author continuation automatically.
    // - If `landFallbackQuestionAnswer` recorded a plain `fallback: true` user answer (`作者对提问的回答：...`),
    //   `parsedResumeTurn` (`mode: 'continue'`) forwards directly into `runtime.streamMessage`, which reuses that
    //   last user message via `isExplicitContinue` without duplicating it.
    let effectiveRecovery = recovery;
    let effectiveContent = input.content;
    let effectiveResumeTurn = parsedResumeTurn;
    if (
      effectiveRecovery === undefined &&
      parsedResumeTurn?.mode === 'continue' &&
      session?.messages?.length
    ) {
      const lastMsg = session.messages.at(-1);
      if (
        lastMsg?.role === 'user' &&
        lastMsg.nativeRecovery?.reference !== undefined &&
        (input.content.trim() === '' || input.content === lastMsg.content)
      ) {
        effectiveRecovery = structuredClone(lastMsg.nativeRecovery.reference);
        effectiveContent = lastMsg.content;
        effectiveResumeTurn = undefined;
      }
    }

    // 同项目单 run 闸（引用计数 handle 在 finally 释放，会话缺失时不闸）。
    let gateRelease: (() => void) | null = null;
    if (session) {
      const gate = acquireProjectRun(projectPath, input.sessionId);
      if (!gate.ok) {
        logger.info(
          { projectPath, sessionId: input.sessionId, heldBy: gate.held.sessionId },
          'agent stream rejected: another run active in this project',
        );
        return {
          status: 'rejected',
          code: 'project_run_active',
          heldBySessionId: gate.held.sessionId,
          projectPath: gate.held.projectPath,
        };
      }
      gateRelease = gate.release;
    }

    // Track per session so agent:abort-run can cancel in-flight streams (post-gate registration).
    registerStreamAbortController(input.sessionId, abortController);
    try {
      let terminalEventSent = false;
      let abortedTerminalEventSent = false;
      const sendEvent = (event: { type: string; data: unknown }) => {
        if (event.type === 'done' || event.type === 'error') terminalEventSent = true;
        if (event.type === 'done' && (event.data as { status?: unknown })?.status === 'aborted')
          abortedTerminalEventSent = true;
        try {
          if (event.type === 'bridge-notice') logBridgeNotice(input.sessionId, event.data);
          sendStreamEventIfAlive(getWin, { ...event, sessionId: input.sessionId, projectPath });
        } catch {
          /* Window may have been closed */
        }
      };

      const execute = async () => {
        try {
          const recallAttachments = input.attachments?.some(
            (value) =>
              value !== null && typeof value === 'object' && Object.hasOwn(value, 'recallEvidence'),
          );
          let attachments = input.attachments;
          if (recallAttachments) {
            try {
              if (
                !session ||
                !projectPath ||
                effectiveRecovery !== undefined ||
                input.childRoundTarget !== undefined
              )
                throw new Error('recall-attachment-session-invalid');
              const authorization = captureAuthorizedNativeProject(
                _event as import('electron').IpcMainInvokeEvent,
                projectPath,
              );
              attachments = await workbenchRecallService.attachments(
                projectPath,
                input.sessionId,
                input.attachments,
                abortController.signal,
                () => {
                  authorization.assertCurrent();
                  abortController.signal.throwIfAborted();
                  const current = runtime.getSession(input.sessionId);
                  if (
                    !current ||
                    current !== session ||
                    normalizeProjectKey(current.projectPath) !== normalizeProjectKey(projectPath)
                  )
                    throw new Error('recall-attachment-session-changed');
                },
              );
            } catch (error) {
              const reason =
                error instanceof Error && /^[a-z][a-z0-9:.-]{0,179}$/.test(error.message)
                  ? error.message
                  : 'recall-evidence-validation-failed';
              return workbenchRecallSendRejectionSchema.parse({
                status: 'rejected',
                code: 'recall_evidence_rejected',
                admission: 'not-started',
                reason,
                projectPath: projectPath ?? '',
              });
            }
          }
          if (
            Array.isArray(attachments) &&
            attachments.some(
              (value) =>
                value !== null &&
                typeof value === 'object' &&
                (value as { type?: unknown }).type === 'session',
            )
          ) {
            attachments = resolveSessionAttachmentsForMessage(projectPath, attachments, {
              currentSessionId: input.sessionId,
            });
          }
          const ordinaryRunPlan =
            projectPath !== undefined ? prepareOrdinaryAuthorRunPlan(projectPath) : undefined;
          const backgroundRerankIdentity = createBackgroundRerankIdentity({
            projectPath,
            requestId: `stream:${input.sessionId}`,
            logicalQueryId: `stream:${input.sessionId}`,
            signal: abortController.signal,
          });
          await runWithGuardedChatObservers(
            {
              targetId: input.sessionId,
              signal: abortController.signal,
              isTerminated: () => terminalEventSent,
              sendEvent,
            },
            () =>
              withRetrievalQuerySession(
                () =>
                  runAgentStreamTurnWithCocreationHooks(
                    {
                      sessionId: input.sessionId,
                      projectPath,
                      turnId: `stream:${input.sessionId}:${Date.now()}`,
                      content: effectiveContent,
                    },
                    (steeredContent) =>
                      runtime.streamMessage({
                        sessionId: input.sessionId,
                        content: steeredContent,
                        attachments: attachments as Parameters<
                          typeof runtime.streamMessage
                        >[0]['attachments'],
                        ...(input.childRoundTarget
                          ? {
                              childRoundTarget: input.childRoundTarget,
                              childRoundActionId: input.childRoundActionId,
                            }
                          : {}),
                        abortSignal: abortController.signal,
                        sendEvent,
                        ...(ordinaryRunPlan !== undefined ? { runPlan: ordinaryRunPlan } : {}),
                        ...(effectiveRecovery === undefined
                          ? {}
                          : { recoveredAuthorQuestion: effectiveRecovery }),
                        ...(effectiveResumeTurn === undefined
                          ? {}
                          : { resumeTurn: effectiveResumeTurn }),
                      }),
                  ),
                backgroundRerankIdentity,
              ),
          );
          const opinionReceiptPill = tryAutoRetainAuthorFeedbackForTurn({
            projectPath,
            userMessage: effectiveContent,
            sessionId: input.sessionId,
            permissionMode: session?.permissionMode,
            isResumeTurn: effectiveResumeTurn !== undefined,
            senderEvent: _event as { sender?: { id?: number } } | null | undefined,
            emitEvent: sendEvent,
          });
          if (!terminalEventSent) sendEvent({ type: 'done', data: { status: 'completed' } });
          return opinionReceiptPill
            ? { status: 'completed', opinionReceiptPill }
            : { status: 'completed' };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (isAbortError(err) && (abortController.signal.aborted || abortedTerminalEventSent)) {
            if (!terminalEventSent) sendEvent({ type: 'done', data: { status: 'aborted' } });
            return { status: 'aborted', message };
          }
          // Overlapping invoke on active session returns structured busy result without error event.
          if (message.startsWith('run already active for session')) {
            logger.info(
              { sessionId: input.sessionId },
              'agent stream rejected: session already has an active run (overlapping invoke)',
            );
            return {
              status: 'rejected',
              code: 'session_run_active',
              heldBySessionId: input.sessionId,
              projectPath,
            };
          }
          const safeDiag = extractSafeCliErrorInfo(err);
          logger.error(
            {
              ...(err instanceof Error ? { err } : {}),
              sessionId: input.sessionId,
              errorCode: safeDiag.errorCode,
              failureKind: safeDiag.failureKind,
              providerKind: safeDiag.providerKind,
              stage: safeDiag.stage,
              ...(safeDiag.cleanupErrorCode ? { cleanupErrorCode: safeDiag.cleanupErrorCode } : {}),
            },
            'agent stream error',
          );
          sendEvent({ type: 'error', data: { message } });
          return { status: 'error', message };
        }
      };
      return await (projectPath
        ? withProjectPersistenceAdmission(projectPath, execute)
        : execute());
    } finally {
      gateRelease?.();
      unregisterStreamAbortController(input.sessionId, abortController);
    }
  };
  registerGuardedIpc<[Parameters<typeof streamMessage>[1]]>('agent:stream-message', {
    frame: 'main',
    extractSandboxTarget: (input) => ({
      projectPath:
        input && typeof input === 'object' && typeof input.sessionId === 'string'
          ? runtime.getSession(input.sessionId)?.projectPath
          : undefined,
    }),
    handler: (event, input) => streamMessage(event, input),
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError';
}
import { withRetrievalQuerySession } from '../db/retrievalQuerySession';
import {
  installStyleRevisionPairsChainArtifactInjector,
  runAgentStreamTurnWithCocreationHooks,
} from '../runtime/cocreationRuntimeHooks';
import { tryAutoRetainAuthorFeedbackForTurn } from '../runtime/hindsight/authorFeedbackAutoRetain';
