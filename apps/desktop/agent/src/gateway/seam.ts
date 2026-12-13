import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import type { DurableRunsMode, ToolGatewayMode } from '@closure/shared-contracts';
import type { ToolEffect } from '@closure/shared-contracts';
import type { ToolCallOrigin } from './types';

/**
 * gateway 注入缝（mirror setGenerateTextFn 先例）：agent 侧 gateway 的 shell 服务注入。
 * 未装配（null）= 库形态/测试：gatewayMode 按 legacy、durableMode 按 off 解析——
 * 零新增检查、零 durable 副作用，旧行为字节级保持。
 *
 * 装配点唯一：shell agentIpc 启动时 installGatewayServices（run 开始前固化，
 * run-frozen 语义——运行中不重装；B4：一旦有运行被接纳（首次 granted 执行），
 * 重装被拒，测试重置只能经 __clearGatewayServicesForTest）。
 */
export interface GatewayEffectRecord {
  /** 宿主 envelope identity：同 invocation 重投递不重复记录。 */
  invocationId: string;
  toolId: string;
  origin: ToolCallOrigin;
  sessionId: string;
  /** 效果归属项目根（shell facade 据此解析 per-project durable store；ctx 缺省路径时缺省）。 */
  projectPath?: string;
  /** tier 强制后的最终有效参数。 */
  params: unknown;
  /** 本次调用判定的持久化效果面（write/destructive/external-mutation/diff-autoApply）。 */
  effects: readonly ToolEffect[];
  /** workflow grant 引用（链阶段程序化授权来源；模型来源缺省）。 */
  grant?: { workflowId: string; stage: string };
  /**
   * check 评审修订（Acceptance A6）：工具内容/适配指纹——外部件 = manifest 内容摘要
   * （`manifest-sha256:<hex>`）；builtin = registry 内容指纹 + adapter 版本
   * （`builtin-registry-sha256:<hex>@builtin-adapter-vN`，dispatch 侧计算）。
   * 宿主落账时**不得**再以工具名 placeholder 充当 revision。
   */
  manifestRevision?: string;
}

export interface GatewayEffectSettlement {
  invocationId: string;
  /**
   * 应用证据判定（dispatch.executeGrantedTool 计算后传入）：true = 宿主已采信效果实际
   * 发生的证据（resolved 且非 error-as-data 惯例形态）；false = 失败形态（throw /
   * metadata.ok===false / 'Error: ' 前缀输出）——应用不可证明，落账侧保守按 unknown
   * 处置（resource claims 转 blocked-unknown，AC-04）。不表示「效果未发生」。
   */
  ok: boolean;
  /** First-party settlement disposition (`failed-no-effect` releases locks without marking unknown). */
  disposition?: 'confirmed' | 'failed-no-effect' | 'unknown';
  /** 工具输出摘要（成功时）或错误文本（失败时）。 */
  detail?: string;
  /**
   * B5b（MR-1 修复轮）：结算路由投影——settleIndex 驱逐/跨重启后，宿主按
   * projectPath/sessionId 从 store 恢复该 invocation 的精确效果/属主上下文再结算。
   * dispatch 侧从 ToolContext 投影；两字段都缺省时仅走 settleIndex（旧形态）。
   */
  projectPath?: string;
  sessionId?: string;
}

/**
 * A1/A8（MR-1 修复轮）：调用方呈现的稳定 occurrence 身份 → 宿主在**执行前**铸造/
 * 复用 durable invocationId。同一 occurrence 重投递得同一 invocationId；args/工具
 * revision/工具身份/会话维度不相容 → typed conflict（**不执行 handler**）。会话
 * 维度（CR-96/97/101）：键族嵌 sessionId 的（model/bridge/vm）异会话即异 key；
 * chain 键族按 governing run 判定——**宿主首铸持久化的 origin === 'workflow-node'**
 * 才适用 run 锚定放行（CR-101：键串对宿主不透明，不解析键判族；非链车道行即便
 * 带 run 锚也维持硬冲突）；同 run 的 resume 新 child 会话重投递合法，异 run 才
 * conflict。
 */
export interface GatewayInvocationBeginRequest {
  /**
   * 调用方稳定 occurrence key（宿主侧唯一化命名空间由调用方保证）：
   * - model 车道（A1 残余修复）：`model:${sessionId || `proj:${projectPath}`}:msg:${sourceMessageId}:call:${callIndex}`
   *   ——**宿主持久化源消息身份**（loop 预分配并随 assistant 消息落盘的 id）+ 批内
   *   call 序。provider callId 仅会话内唯一且可合法重复（transcript 语义），不再是
   *   身份源；同源消息重投递 = 同 occurrence（复用），不同 assistant 消息带同
   *   callId = 新合法操作（不同 key，各自执行一次）。
   * - bridge 车道：`bridge:boot:${bridgeBootId}:${sessionId}:${seq}`（宿主 per-boot id
   *   命名空间 + per-(boot,sessionId) 单调序——与实现一致，含 boot 段防跨进程同会话撞键）
   * - VM/chain 车道：`vm|chain:boot:${occurrenceBootId}:${sessionId || `proj:${projectPath}`}:${seq}`
   *   ——进程内执行序单增，且以宿主 per-boot id（occurrenceBootId）命名空间隔离：
   *   新进程/重装 = 新 boot = 新 key（重启后计数器归零不与旧进程撞键）；同进程内
   *   计数器永不重置（重置即身份伪造），测试重置只能经 __clearLaneSequencesForTest。
   * - 链节点执行内（A1 终检轮，vm/chain 车道均可命中）：`chain:run:${runId}:node:
   *   ${nodeId}:attempt:${attempt}:${seq}`——durableRunBridge 解析的跨进程稳定身份
   *   （崩溃-确认效果-未 checkpoint 重投递同 key → receipt 零新 I/O；有意重入新 attempt；
   *   CR-97/101 前提 = 首铸 origin 为 workflow-node 且重投递会话解析到同一 governing
   *   run——resume 派发新 child 会话合法，异车道/异 run/无锚 = 不可证 replay，
   *   fail-closed conflict）；
   *   无 durable 身份（off/未装/接棒失败）降级 boot-lane key（不宣称跨进程去重）。
   *   新会话（生产 resume）重投递的 run 解析前提（CR-103）：run 可接棒——优雅退出
   *   （handoff 释放租约）或硬崩溃残留租约 TTL（LEASE_TTL_MS）过期后 claimRunLease
   *   接棒成立；**within-TTL 硬崩溃窗内**新会话 bind 失败 → session-mismatch
   *   conflict（fail-closed，不重执行；该窗内无活跃链 scope 的 workflow-node 效果
   *   本就被 E16 硬拒，两姿态一致）。同会话重投递零租约依赖（纯读复用）。
   */
  occurrenceKey: string;
  toolId: string;
  origin: ToolCallOrigin;
  sessionId: string;
  projectPath?: string;
  /** tier 强制后的最终有效参数（宿主据此计算 canonical args hash 做绑定校验）。 */
  params: unknown;
  /** 本次调用判定的持久化效果面。 */
  effects: readonly ToolEffect[];
  grant?: { workflowId: string; stage: string };
  manifestRevision?: string;
}

export type GatewayInvocationBeginResult =
  | { status: 'started'; invocationId: string }
  /** 同 occurrence 已有已结算 durable 结果 → 附着/复用（不重执行 handler）。 */
  | { status: 'reused'; invocationId: string; ok: boolean; detail?: string }
  /** 同 occurrence 上一执行仍未结算（dispatching）→ 不得重复执行，交上层保守处置。 */
  | { status: 'in-flight'; invocationId: string }
  | {
      status: 'conflict';
      invocationId: string;
      reason: 'args-mismatch' | 'session-mismatch' | 'tool-revision-mismatch' | 'tool-mismatch';
      detail: string;
    };

/** 宿主侧 invocation 可见性/巡检投影（host gateway v1 inspection 基础，无 UI）。 */
export interface GatewayInvocationView {
  invocationId: string;
  occurrenceKey: string;
  toolId: string;
  origin: ToolCallOrigin;
  sessionId: string;
  /** open | confirmed | unknown | failed（store 结算态投影）。 */
  state: string;
  argsHash: string;
  toolRevision?: string;
  outcomeDetail?: string;
  createdAt?: number;
  /**
   * A1/B7（MR-1 终检轮）：begin 首铸时绑定的 governing run 快照投影（链 run / dialogue
   * 信封；链外 workflow-node = 缺省——无 run 绑定即无 durable run 身份，诚实呈现）。
   * runInputHash/runCancelGeneration 供宿主巡检呈现 run 修订/取消代事实。
   */
  runId?: string;
  runInputHash?: string;
  runCancelGeneration?: number;
}

/**
 * 外部工具确认决定缝（MR-1 check 第三轮补 + B7/F09 修复轮绑定强化）：manifest.confirmation
 * ='always'/'host-grant' 的已登记外部件在**任何效果前**必须有宿主确认决定（frozen 合同：
 * 无交互通道 → 真实「未开始」拒绝，绝不自动批准，也不得伪造 approved/pending）。
 *
 * B7/F09：决定**绑定**到单次 invocation（occurrence + canonical effective args hash +
 * manifest revision + session/actor/project）——未绑定的批准字串不得授权任意调用。
 * 决定在宿主侧持久化（revision 校验），派发时按当前调用重评。
 */
export interface ExternalConfirmationBinding {
  invocationId: string;
  occurrenceKey: string;
  /** canonical effective args hash（gateway canonicalArgsHash 单源计算）。 */
  argsHash: string;
  manifestRevision?: string;
  sessionId: string;
  /**
   * B7（MR-1 残余修复）：调用上下文项目根——决定记录与派发重评双侧按宿主 canonical
   * root 比对（错项目决定不得授权本项目调用）。缺省 = 无项目上下文（宿主侧按不可证拒）。
   */
  projectPath?: string;
}

export interface ExternalConfirmationRequest {
  toolId: string;
  confirmation: 'always' | 'host-grant';
  /** 调用上下文项目根（与 scope 门同源输入；缺省 = 无项目上下文）。 */
  projectPath?: string;
  /** B7/F09：本调用的 invocation 绑定（必填——未绑定请求一律拒）。 */
  binding: ExternalConfirmationBinding;
}

export interface ExternalConfirmationDecision {
  status: 'approved' | 'denied' | 'unavailable';
  /** approved 时宿主审批记录/授权引用（host-grant 必填——grant 身份可指涉）。 */
  approvalRef?: string;
  /** denied/unavailable 的人话原因（落拒绝文案）。 */
  reason?: string;
}

export interface GatewayShellServices {
  /** 工具门模式（run-frozen）。 */
  gatewayMode: ToolGatewayMode;
  /** durable 运行模式（run-frozen）。 */
  durableMode: DurableRunsMode;
  /**
   * shell toolExecution 注册表的工具 id 清单——builtin 已知集的 shell 侧成员
   * （agent registry 未含而 shell handler 有的 id）。未注入 = fail-open 维持旧行为。
   */
  shellToolIds?: readonly string[];
  /**
   * A1（MR-1 残余修复）：宿主 per-boot 唯一 id（shell facade ownerInstanceId）——
   * VM/chain 车道 occurrence key 的进程命名空间。缺省时（终检轮 Edge-E8）：services
   * 面在但未注入 → lanes 铸进程级随机 boot 兜底（两进程必异 key 空间）；无 services
   * 的库形态 = 'no-boot-id'（key 仅作日志投影）。
   */
  occurrenceBootId?: string;
  /**
   * A2（MR-1 残余修复）：宿主登记的**可信 application-evidence adapter** 清单——
   * effect 结算 confirmed 的唯一采信面（builtin 分支仅认第一方 adapter，外部件仅认
   * 宿主显式为它登记的专用 adapter）。缺省/未登记 = 一切 mutating 效果落保守 unknown。
   */
  applicationEvidenceAdapters?: readonly string[];
  /**
   * A6（MR-1 残余修复）：shell 侧逐工具版本化 descriptor（id → 稳定串）——shell
   * handler 无 schema 目录时的显式宿主声明面；缺省 = dispatch 侧保守常量
   * `shell-handlers@v1`（版本随 handler 语义演进手工递增）。
   */
  shellToolDescriptors?: Readonly<Record<string, string>>;
  /**
   * A1/A8：occurrence → durable invocation 铸造/复用/冲突判定（执行前）。
   * durableMode ≠ off 时必装（dispatch 对有持久化效果的调用强依赖本缝——缺失 = 抛错停，
   * 不静默本地铸 ID）。
   */
  beginInvocation?(request: GatewayInvocationBeginRequest): Promise<GatewayInvocationBeginResult>;
  /** host gateway v1 巡检：按项目列 invocation 概览（最新在前）。 */
  listInvocations?(query: { projectPath: string; limit?: number }): GatewayInvocationView[];
  /** host gateway v1 巡检：单 invocation 详情。 */
  readInvocation?(query: {
    projectPath: string;
    invocationId: string;
  }): GatewayInvocationView | null;
  /**
   * 外部工具确认决定缝（见 ExternalConfirmationRequest 文档）。未装 = always/host-grant
   * 外部件一律拒（fail-closed）；legacy 档 / legacy-contextual 件不消费本缝（零行为变化）。
   */
  resolveExternalConfirmation?(request: ExternalConfirmationRequest): ExternalConfirmationDecision;
  /**
   * durable effect intent 记录缝：持久化效果执行**前**调用（prepared→dispatching）。
   * 抛错 = store 不可用 → 效果不执行（合同：store 失败副作用前停，无静默 JSON fallback）。
   */
  recordEffectIntent?(record: GatewayEffectRecord): Promise<void>;
  /**
   * effect 结算缝：执行后调用（成功/失败都调）。结算失败不顶替工具结果——
   * intent 留在 dispatching 态，恢复路径按 unknown 处置（只 warn 不抛）。
   */
  settleEffect?(settlement: GatewayEffectSettlement): Promise<void>;
}

let installedServices: GatewayShellServices | null = null;
/** B4：装配代数（每次成功 install +1；run 接纳后冻结）。 */
let registrationGeneration = 0;
/** B4：执行边界闩——首次 granted 执行即视为有运行被接纳，此后拒绝重装。 */
let runAdmitted = false;

/**
 * shell 装配唯一入口（agentIpc 启动期；测试间 __clear 后可重装）。
 * B4 run-frozen：已有运行被接纳后重装 = 抛错拒绝（服务快照在执行边界固化）。
 */
export function installGatewayServices(services: GatewayShellServices): void {
  if (runAdmitted) {
    throw new Error(
      `gateway-services-frozen: generation ${registrationGeneration} already admitted a run; ` +
        'reinstalling gateway services mid-run is rejected (reset via __clearGatewayServicesForTest only)',
    );
  }
  registrationGeneration += 1;
  installedServices = services;
}

export function getGatewayServices(): GatewayShellServices | null {
  return installedServices;
}

/** B4：执行边界标记（dispatch.executeGrantedTool 首次执行时调用；仅装配态下闩锁）。 */
export function markGatewayRunAdmitted(): void {
  if (installedServices !== null) runAdmitted = true;
}

/** B4：当前装配代数（诊断/测试断言用）。 */
export function getGatewayRegistrationGeneration(): number {
  return registrationGeneration;
}

export function __clearGatewayServicesForTest(): void {
  installedServices = null;
  runAdmitted = false;
}

const GATEWAY_ENV_VALUES: readonly ToolGatewayMode[] = ['legacy', 'compat', 'enforce'];
const DURABLE_ENV_VALUES: readonly DurableRunsMode[] = ['off', 'record', 'recover'];

/** 环境旗标解析结果：B6/A4——非法**显式**值不再静默回落，交装配方停接纳。 */
export type GatewayEnvResolution<T extends string> =
  | { ok: true; value: T }
  | { ok: false; kind: 'invalid-env-flag'; flag: string; raw: string; allowed: readonly T[] };

/**
 * ORISON_TOOL_GATEWAY=legacy|compat|enforce。缺省（未设）= legacy 迁移缺省；
 * 显式非法值 = `{ok:false}` 判别结果（B6/A4：装配方须诊断并停接纳，不得回落 legacy）。
 * 不读取之外的任何全局环境、不改写 process.env。
 */
export function resolveGatewayModeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): GatewayEnvResolution<ToolGatewayMode> {
  const raw = readNamespaceEnvironment('TOOL_GATEWAY', env);
  if (raw === undefined) return { ok: true, value: 'legacy' };
  if ((GATEWAY_ENV_VALUES as readonly string[]).includes(raw))
    return { ok: true, value: raw as ToolGatewayMode };
  return {
    ok: false,
    kind: 'invalid-env-flag',
    flag: 'CLOSURE_TOOL_GATEWAY',
    raw,
    allowed: GATEWAY_ENV_VALUES,
  };
}

/**
 * ORISON_DURABLE_RUNS=off|record|recover。缺省（未设）= off 迁移缺省；
 * 显式非法值 = `{ok:false}` 判别结果（B6/A4：装配方须诊断并停接纳，不得回落 off）。
 */
export function resolveDurableRunsModeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): GatewayEnvResolution<DurableRunsMode> {
  const raw = readNamespaceEnvironment('DURABLE_RUNS', env);
  if (raw === undefined) return { ok: true, value: 'off' };
  if ((DURABLE_ENV_VALUES as readonly string[]).includes(raw))
    return { ok: true, value: raw as DurableRunsMode };
  return {
    ok: false,
    kind: 'invalid-env-flag',
    flag: 'CLOSURE_DURABLE_RUNS',
    raw,
    allowed: DURABLE_ENV_VALUES,
  };
}
