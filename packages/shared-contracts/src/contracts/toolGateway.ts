import { z } from 'zod';

// ── Tool Execution Gateway 契约（MR-1）──
// 单源定义工具能力 manifest 词表、gateway 运行模式与错误码。
// 消费方：agent `src/gateway/`（权威 policy 管线）、shell 装配（mode 注入）、
// 未来 MR-2（MCP manifest 登记）/MR-3（Pi child 经同一 execute 入口）/MR-5（CodeMode leaf 门禁）。
// 实际执行协议在 agent 包 gateway 模块；此处只冻结跨包共享的封闭词表与形状。

/** JSON 值域（gateway 参数/结果的 wire 形状）。 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// ── 效果词表（封闭枚举：机械 dispatch 面）──

export const TOOL_EFFECTS = [
  'read',
  'propose-patch',
  'write',
  'destructive',
  'network-read',
  'external-mutation',
  'orchestrate',
] as const;
export type ToolEffect = (typeof TOOL_EFFECTS)[number];

export const REPLAY_POLICIES = ['safe-read', 'idempotent-with-receipt', 'never'] as const;
export type ReplayPolicy = (typeof REPLAY_POLICIES)[number];

export const TOOL_SCOPES = ['project', 'user-library', 'remote-resource'] as const;
export type ToolScope = (typeof TOOL_SCOPES)[number];

export const TOOL_CONCURRENCY = ['read-parallel', 'resource-serialized'] as const;
export type ToolConcurrency = (typeof TOOL_CONCURRENCY)[number];

export const TOOL_CONFIRMATION = ['legacy-contextual', 'always', 'host-grant'] as const;
export type ToolConfirmation = (typeof TOOL_CONFIRMATION)[number];

// ── 运行模式（run-frozen：每 run 固化，禁止中途热切）──

/** gateway 模式：legacy=零新增检查（字节级旧行为）；compat=+manifest 检疫；enforce=+封闭默认。 */
export const TOOL_GATEWAY_MODES = ['legacy', 'compat', 'enforce'] as const;
export type ToolGatewayMode = (typeof TOOL_GATEWAY_MODES)[number];

/** durable 运行模式：off=旧行为；record=落账；recover=恢复驱动。 */
export const DURABLE_RUNS_MODES = ['off', 'record', 'recover'] as const;
export type DurableRunsMode = (typeof DURABLE_RUNS_MODES)[number];

// ── 工具 manifest ──

/**
 * 工具能力 manifest。builtin 由 agent 网关注册表派生（trustedPolicyMetadata=true）；
 * 外部（MCP/CodeMode）工具必须显式登记，未登记 = quarantine（不展示、不执行）。
 * `id` 形态：builtin 用裸名（如 `write_file`，兼容既有 toolPolicy 面）；
 * 外部用 `mcp:<serverId>:<name>` 前缀（isExternalToolId 判定）。
 */
export interface ToolManifest {
  id: string;
  /** 绑定 schema/能力/adapter 的宿主摘要；builtin = registry 内容指纹。 */
  revision: string;
  effects: readonly ToolEffect[];
  allowedScope: ToolScope;
  inputSchema: Json;
  outputSchema?: Json;
  replay: ReplayPolicy;
  concurrency: ToolConcurrency;
  confirmation: ToolConfirmation;
  /** 仅宿主内建件可 true；外部 metadata 不可自证。 */
  trustedPolicyMetadata: boolean;
}

export const toolManifestSchema = z.object({
  id: z.string().min(1),
  revision: z.string().min(1),
  effects: z.array(z.enum(TOOL_EFFECTS)).min(1),
  allowedScope: z.enum(TOOL_SCOPES),
  inputSchema: z.unknown(),
  outputSchema: z.unknown().optional(),
  replay: z.enum(REPLAY_POLICIES),
  concurrency: z.enum(TOOL_CONCURRENCY),
  confirmation: z.enum(TOOL_CONFIRMATION),
  trustedPolicyMetadata: z.boolean(),
});

/** 外部工具 id 判定（`mcp:` 前缀 = 外部命名空间，永不落 builtin 集）。 */
export function isExternalToolId(toolId: string): boolean {
  return toolId.startsWith('mcp:');
}

// ── workflow grant（已授权链阶段的窄授权引用）──

/**
 * 宿主签发的链阶段窄授权：证明原链阶段已被授权（含人工接受的落盘），
 * 允许程序化 autoApply 落盘、免模型 selfReview；不跳过 scope/pathGuard/取消。
 * 不能从模型参数或 CodeMode globals 自证 origin 获得。
 */
export interface WorkflowGrantRef {
  workflowId: string;
  stage: string;
  allowedToolIds: readonly string[];
  resourceIds: readonly string[];
  inputVersion: number;
  approvalRef?: string;
  expiry?: number;
}

export const workflowGrantRefSchema = z.object({
  workflowId: z.string().min(1),
  stage: z.string().min(1),
  allowedToolIds: z.array(z.string().min(1)),
  resourceIds: z.array(z.string().min(1)),
  inputVersion: z.number().int().nonnegative(),
  approvalRef: z.string().min(1).optional(),
  expiry: z.number().optional(),
});

// ── gateway 错误面（结果 envelope 用，不替换旧 Error: 前缀兼容面）──

export const GATEWAY_ERROR_CODES = [
  'TOOL_UNKNOWN',
  'CAPABILITY_UNKNOWN',
  'SCOPE_DENIED',
  'POLICY_DENIED',
  'ARGUMENT_INVALID',
  'RESULT_INVALID',
  'BUDGET_EXHAUSTED',
  'CONFIRMATION_DENIED',
  'ABORTED',
  'OWNER_LOST',
  'STORE_UNAVAILABLE',
  'TOOL_FAILED',
  'OUTCOME_UNKNOWN',
] as const;
export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number];

export const GATEWAY_TOOL_STATUSES = [
  'succeeded',
  'gated',
  'denied',
  'cancelled',
  'failed',
  'outcome-unknown',
] as const;
export type GatewayToolStatus = (typeof GATEWAY_TOOL_STATUSES)[number];

export const GATEWAY_EFFECT_OUTCOMES = ['not-started', 'confirmed', 'unknown'] as const;
export type GatewayEffectOutcome = (typeof GATEWAY_EFFECT_OUTCOMES)[number];
