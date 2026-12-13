import {
  PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS,
  isConditionalReadonlyToolInvocation,
  type ToolEffect,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '../types';
import { logger } from '../logger';
import { classifyTool } from '../runtime/toolPolicy';
import { researchToolPolicy } from '@closure/shared-contracts/server';
import { registry } from '../tool/registry';
import {
  buildProgressiveMcpToolSurface,
  getExpandedToolsForSession,
  resolveProgressiveSessionToolDefinitions,
  type ProgressiveDisclosureSurface,
} from '../tool/progressiveDisclosure';
import {
  getExternalToolManifest,
  resolveExternalWorkbenchTargets,
  manifestConfirmationError,
  validateStructuredContent,
} from './manifests';
import { canonicalArgsHash, canonicalJsonString } from './canonical';
import { getGatewayServices, markGatewayRunAdmitted } from './seam';
import type { ExternalConfirmationBinding, GatewayShellServices } from './seam';
import type { ToolCallOrigin } from './types';

/**
 * 统一工具执行与渐进披露暴露内核：所有 lane（模型/VM/链/桥）工具暴露与执行收拢于此。
 * durable 落账、A1/A8 宿主铸造 occurrenceId 及两级渐进披露（`<18 KiB` 常驻 + `discover_tools` 按会话展开）共用本入口。
 */
export function resolveGatewayProgressiveTools(
  sessionId?: string,
  options?: {
    readonly tools?: readonly ToolDefinition[];
    readonly pinnedToolIds?: readonly string[];
  },
): ToolDefinition[] {
  const expandedToolIds = sessionId ? getExpandedToolsForSession(sessionId) : [];
  return resolveProgressiveSessionToolDefinitions(options?.tools ?? registry.all(), {
    sessionId,
    expandedToolIds,
    pinnedToolIds: options?.pinnedToolIds,
  });
}

export function buildGatewayProgressiveToolSurface(
  sessionId?: string,
  options?: {
    readonly tools?: readonly ToolDefinition[];
    readonly expandedToolIds?: readonly string[];
  },
): ProgressiveDisclosureSurface {
  const sessionExpanded = sessionId ? getExpandedToolsForSession(sessionId) : [];
  return buildProgressiveMcpToolSurface(options?.tools ?? registry.all(), {
    sessionId,
    expandedToolIds: [...sessionExpanded, ...(options?.expandedToolIds ?? [])],
  });
}

/** A1/A8：occurrence 冲突（同 key 不同 args/revision/工具/会话——CR-96）——typed 错误，handler 不执行。 */
export class GatewayInvocationConflictError extends Error {
  readonly reason:
    | 'args-mismatch'
    | 'session-mismatch'
    | 'tool-revision-mismatch'
    | 'tool-mismatch';
  readonly invocationId: string;
  readonly occurrenceKey: string;
  constructor(
    occurrenceKey: string,
    invocationId: string,
    reason: 'args-mismatch' | 'session-mismatch' | 'tool-revision-mismatch' | 'tool-mismatch',
    detail: string,
  ) {
    super(
      `gateway-invocation-conflict|reason=${reason}|occurrence=${occurrenceKey}|invocation=${invocationId}|${detail}`,
    );
    this.name = 'GatewayInvocationConflictError';
    this.reason = reason;
    this.invocationId = invocationId;
    this.occurrenceKey = occurrenceKey;
  }
}

/**
 * manifest 的稳定序列化（canonical.ts 单源实现；manifest 本体是 wire 校验后的纯
 * JSON 值——供内容摘要单义化）。
 */
function manifestRevisionOf(manifest: unknown): string {
  return `manifest-sha256:${createHash('sha256').update(canonicalJsonString(manifest), 'utf8').digest('hex').slice(0, 16)}`;
}

/**
 * A6：builtin registry 的真内容指纹——逐工具版本化 descriptor（`id|capability|schema|adapter`）。
 * 只走 zod public accessor（不序列化函数源码或私有 `_def`）；改 schema shape/capability/descriptor 必变指纹。
 */
export const BUILTIN_ADAPTER_REVISION = 'builtin-adapter-v2';
/** shell 注入件（无 schema 目录）的缺省版本化宿主 descriptor（A6 保守边界）。 */
export const SHELL_HANDLERS_DESCRIPTOR = 'shell-handlers@v1';

/** zod 参数 public-shape 投影（深度上限 6；兼容 zod v3/v4 public accessor）。 */
function projectZodShape(node: unknown, depth: number): string {
  if (depth > 6) return 'depth-capped';
  if (node === null || typeof node !== 'object') return `literal:${typeof node}`;
  if (node instanceof z.ZodObject) {
    const shape = node.shape as Record<string, unknown>;
    const fields = Object.keys(shape)
      .sort()
      .map((k) => `${k}:${projectZodShape(shape[k], depth + 1)}`);
    return `object{${fields.join(',')}}`;
  }
  if (node instanceof z.ZodArray) return `array<${projectZodShape(node.element, depth + 1)}>`;
  if (node instanceof z.ZodOptional)
    return `optional<${projectZodShape(node.unwrap(), depth + 1)}>`;
  if (node instanceof z.ZodNullable)
    return `nullable<${projectZodShape(node.unwrap(), depth + 1)}>`;
  if (node instanceof z.ZodDefault) {
    const inner = node.removeDefault ? node.removeDefault() : undefined;
    return `default<${projectZodShape(inner, depth + 1)}>`;
  }
  if (node instanceof z.ZodRecord) {
    const rec = node as unknown as {
      keyType?: unknown;
      valueType?: unknown;
      keySchema?: unknown;
      valueSchema?: unknown;
    };
    const key = rec.keyType ?? rec.keySchema;
    const value = rec.valueType ?? rec.valueSchema;
    return `record<${projectZodShape(key, depth + 1)},${projectZodShape(value, depth + 1)}>`;
  }
  if (node instanceof z.ZodUnion)
    return `union<${node.options
      .map((o: unknown) => projectZodShape(o, depth + 1))
      .sort()
      .join('|')}>`;
  if (node instanceof z.ZodEnum) return `enum<${[...node.options].sort().join('|')}>`;
  if (node instanceof z.ZodLiteral) return `literal:${String(node.value)}`;
  if (node instanceof z.ZodString) return 'string';
  if (node instanceof z.ZodNumber) {
    const num = node as unknown as { minValue?: number | null; maxValue?: number | null };
    const unsetMin = (v: unknown): v is null =>
      v === null ||
      (typeof v === 'number' && (v === Number.NEGATIVE_INFINITY || v === -Number.MAX_SAFE_INTEGER));
    const unsetMax = (v: unknown): v is null =>
      v === null ||
      (typeof v === 'number' && (v === Number.POSITIVE_INFINITY || v === Number.MAX_SAFE_INTEGER));
    const min = unsetMin(num.minValue) ? null : (num.minValue as number);
    const max = unsetMax(num.maxValue) ? null : (num.maxValue as number);
    if (min === null && max === null) return 'number';
    const parts: string[] = [];
    if (min !== null) parts.push(`min=${min}`);
    if (max !== null) parts.push(`max=${max}`);
    return `number{${parts.join(',')}}`;
  }
  if (node instanceof z.ZodBoolean) return 'boolean';
  return 'unrepresentable';
}

/** 单工具 descriptor（registry 件）。classify 参数化为可测（默认当前 classifyTool）。 */
export function builtinToolDescriptor(
  tool: { id: string; parameters: z.ZodType<any, any> },
  classify: (id: string) => string = classifyTool,
): string {
  const research = researchToolPolicy(tool.id);
  const effects = research ? '|managed-evidence:' + String(research.persists) : '';
  return `${tool.id}|${classify(tool.id)}|${projectZodShape(tool.parameters, 0)}|${BUILTIN_ADAPTER_REVISION}${effects}`;
}

export function computeBuiltinRevisionFingerprint(
  services: GatewayShellServices | null,
  classify: (id: string) => string = classifyTool,
): string | undefined {
  if (services === null) return undefined;
  const registryIds = new Set(registry.ids());
  const lines: string[] = [];
  for (const tool of registry.all()) {
    lines.push(builtinToolDescriptor(tool, classify));
  }
  for (const id of [...(services.shellToolIds ?? [])].sort()) {
    if (registryIds.has(id)) continue; // registry 件已按真 schema 描述
    const descriptor = services.shellToolDescriptors?.[id] ?? SHELL_HANDLERS_DESCRIPTOR;
    lines.push(`${id}|${classify(id)}|${descriptor}`);
  }
  lines.sort();
  const digest = createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex').slice(0, 16);
  return `builtin-registry-sha256:${digest}@${BUILTIN_ADAPTER_REVISION}`;
}

/** 工具内容/适配 revision 单源（外部 = manifest 摘要；builtin = registry 指纹）。 */
export function resolveToolRevision(
  toolId: string,
  services: GatewayShellServices | null,
): string | undefined {
  const external = getExternalToolManifest(toolId);
  if (external) return manifestRevisionOf(external);
  return computeBuiltinRevisionFingerprint(services);
}

/**
 * 判定持久化效果。已验证的 native 本地 diff 调用由宿主直写边界控制；其余保留 autoApply 兼容语义。
 */
export function resolvePersistingEffects(
  toolId: string,
  params: unknown,
  nativeLocalEffect = false,
): readonly ToolEffect[] {
  const manifest = getExternalToolManifest(toolId);
  if (manifest) {
    return manifest.effects.filter(
      (e) => e !== 'read' && e !== 'network-read' && e !== 'orchestrate',
    );
  }
  if (isConditionalReadonlyToolInvocation(toolId, params)) return [];
  const research = researchToolPolicy(toolId);
  if (research) return research.persists ? ['write'] : [];
  if (toolId === 'write_world_events' || toolId === 'amend_world_state') return ['write'];
  // These formal field tools land through the native author/source/lock adapter.
  // Their actual write semantics do not depend on the retired model autoApply flag.
  if (
    [
      'asset_cards_update',
      'creative_brief_update',
      'creative_preferences_update',
      'growth_curve_update',
      'pacing_curve_update',
      'episode_outlines_update',
    ].includes(toolId)
  )
    return ['write'];
  const klass = classifyTool(toolId);
  if (klass === 'write') return ['write'];
  if (klass === 'dangerous') return ['destructive'];
  if (klass === 'diff') {
    // Native arguments stay byte-semantically bound to the actual occurrence. The
    // trusted shell boundary qualifies scope/source and chooses direct landing;
    // a model's absent/false transport flag must not erase that effect from settlement.
    // This classifies effects only: it grants no tool, target, source or consent.
    if (nativeLocalEffect) return ['write'];
    const wantsApply = (params as { autoApply?: unknown } | null | undefined)?.autoApply === true;
    return wantsApply ? ['write'] : [];
  }
  return [];
}

/** Prepares or reuses a durable invocation before handler execution. */
export type GatewayInvocationPrep =
  | { status: 'skip' }
  | { status: 'prepared'; invocationId: string; manifestRevision?: string }
  | { status: 'reused'; invocationId: string; result: ToolResult }
  | { status: 'rejected'; result: ToolResult };

export async function prepareGatewayInvocation(input: {
  occurrenceKey: string;
  toolId: string;
  origin: ToolCallOrigin;
  ctx: ToolContext;
  params: unknown;
  effects: readonly ToolEffect[];
  grant?: { workflowId: string; stage: string };
}): Promise<GatewayInvocationPrep> {
  const services = getGatewayServices();
  const begin = services?.beginInvocation;
  if (!services || services.durableMode === 'off' || !begin) return { status: 'skip' };
  const manifestRevision = resolveToolRevision(input.toolId, services);
  const outcome = await begin({
    occurrenceKey: input.occurrenceKey,
    toolId: input.toolId,
    origin: input.origin,
    sessionId: input.ctx.sessionId,
    ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
    params: input.params,
    effects: input.effects,
    ...(input.grant ? { grant: input.grant } : {}),
    ...(manifestRevision !== undefined ? { manifestRevision } : {}),
  });
  if (outcome.status === 'started') {
    return {
      status: 'prepared',
      invocationId: outcome.invocationId,
      ...(manifestRevision !== undefined ? { manifestRevision } : {}),
    };
  }
  if (outcome.status === 'reused') {
    const detail =
      outcome.detail ??
      (outcome.ok ? 'durable receipt: confirmed (outcome detail unavailable)' : '');
    return {
      status: 'reused',
      invocationId: outcome.invocationId,
      result: {
        title: `durable invocation ${outcome.invocationId}`,
        output: outcome.ok ? detail : `Error: ${detail || 'durable invocation previously failed'}`,
        metadata: {
          durableInvocationReplay: true,
          invocationId: outcome.invocationId,
          ...(input.toolId === 'feedback_ledger_write'
            ? {
                ok: outcome.ok,
                feedbackLedgerEffect: outcome.ok ? 'confirmed' : 'unknown',
                ...(!outcome.ok ? { reason: 'feedback-ledger-effect-unknown' } : {}),
              }
            : {}),
        },
      },
    };
  }
  if (outcome.status === 'in-flight') {
    return {
      status: 'rejected',
      result: {
        title: `durable invocation ${outcome.invocationId}`,
        output:
          `Error: duplicate invocation for occurrence "${input.occurrenceKey}" is still in flight ` +
          `(invocation ${outcome.invocationId}) — not re-executed, awaiting durable settlement`,
        ...(input.toolId === 'feedback_ledger_write'
          ? {
              metadata: {
                ok: false,
                invocationId: outcome.invocationId,
                feedbackLedgerEffect: 'unknown',
                reason: 'feedback-ledger-effect-in-flight',
              },
            }
          : {}),
      },
    };
  }
  const conflict = new GatewayInvocationConflictError(
    input.occurrenceKey,
    outcome.invocationId,
    outcome.reason,
    outcome.detail,
  );
  logger.warn(
    {
      tool: input.toolId,
      occurrenceKey: input.occurrenceKey,
      invocationId: outcome.invocationId,
      reason: outcome.reason,
      detail: outcome.detail,
    },
    'gateway invocation occurrence conflict: handler not executed',
  );
  return {
    status: 'rejected',
    result: {
      title: `durable invocation ${outcome.invocationId}`,
      output: `Error: ${conflict.message}`,
    },
  };
}

/** External confirmation gate bound to invocation occurrence, canonical args hash, and revision. */
export async function runExternalConfirmationGate(input: {
  toolId: string;
  origin: ToolCallOrigin;
  ctx: ToolContext;
  /** tier 强制后的最终有效参数（确认绑定用 canonical args hash）。 */
  params: unknown;
  occurrenceKey: string;
  grant?: { workflowId: string; stage: string };
}): Promise<{ denied?: string; begunInvocationId?: string; result?: ToolResult }> {
  const manifest = getExternalToolManifest(input.toolId);
  if (!manifest) return {}; // builtin / 未登记：确认门不适用（检疫门 own 未登记面）
  const confirmation = manifest.confirmation;
  if (confirmation !== 'always' && confirmation !== 'host-grant') return {};
  const services = getGatewayServices();
  // legacy 档 / 未装配（库形态）→ 确认门不存在（与 manifestConfirmationError 同源门控，
  // 零检查零行为变化）。compat/enforce 之下才进入 invocation 绑定路径。
  if (!services || services.gatewayMode === 'legacy') return {};
  const effects = resolvePersistingEffects(input.toolId, input.params);
  const prep = await prepareGatewayInvocation({
    occurrenceKey: input.occurrenceKey,
    toolId: input.toolId,
    origin: input.origin,
    ctx: input.ctx,
    params: input.params,
    effects,
    ...(input.grant ? { grant: input.grant } : {}),
  });
  if (prep.status === 'reused' || prep.status === 'rejected') {
    return { result: prep.result };
  }
  if (prep.status === 'skip') {
    // 无 durable 面 → invocation 绑定不可成立 → fail-closed 真实拒绝（未开始）。
    return {
      denied:
        `Error: tool "${input.toolId}" requires explicit confirmation (manifest.confirmation='${confirmation}') — ` +
        'invocation binding unavailable (durable runtime off or host invocation seam not installed), execution denied (invocation not started)',
    };
  }
  const binding: ExternalConfirmationBinding = {
    invocationId: prep.invocationId,
    occurrenceKey: input.occurrenceKey,
    argsHash: canonicalArgsHash(input.params),
    ...(prep.manifestRevision !== undefined ? { manifestRevision: prep.manifestRevision } : {}),
    sessionId: input.ctx.sessionId,
    ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
  };
  const denied = manifestConfirmationError(input.toolId, input.ctx.projectPath, binding);
  if (denied) {
    // 终检轮（Edge-E1）：确认门拒绝发生在 begin 之后——不结算会留孤儿 open occurrence
    //（该 occurrence 重投递被永久 in-flight 拒）。best-effort 落 unknown：未执行、
    // 无效果（intent 未记、claims 未建），诚实态 = 不可证而非在途。
    try {
      await services?.settleEffect?.({
        invocationId: prep.invocationId,
        ok: false,
        detail: `confirmation-denied:${denied}`,
        ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
        ...(input.ctx.sessionId !== '' ? { sessionId: input.ctx.sessionId } : {}),
      });
    } catch (settleErr) {
      const sm = settleErr instanceof Error ? settleErr.message : String(settleErr);
      logger.warn(
        { tool: input.toolId, invocationId: prep.invocationId, err: sm },
        'gateway confirmation-denial settlement failed; occurrence left open (stale-open policy will converge)',
      );
    }
    return { denied };
  }
  return { begunInvocationId: prep.invocationId };
}

export interface GrantedExecutionInput {
  toolId: string;
  /** tier 强制后的最终有效参数。 */
  params: unknown;
  ctx: ToolContext;
  origin: ToolCallOrigin;
  /** workflow grant 引用（链阶段程序化授权来源审计；模型来源缺省）。 */
  grant?: { workflowId: string; stage: string };
  /**
   * A1/A8：调用方稳定 occurrence key（各 lane 单源铸造；见 seam.GatewayInvocationBeginRequest
   * 文档的命名空间约定）。durable 面生效时必填语义（本内核不再本地铸 ID）。
   */
  occurrenceKey: string;
  /** 调用方已 begin 的 invocation（确认门在执行前已铸造）；缺省时本内核在效果执行前自铸。 */
  begunInvocationId?: string;
}

/** durable 落账所需的最低条件（装配服务 + 非 off + intent 缝在位）。 */
function durableServicesForRecord(): GatewayShellServices | null {
  const services = getGatewayServices();
  if (
    services === null ||
    services.durableMode === 'off' ||
    services.recordEffectIntent === undefined
  )
    return null;
  return services;
}

/** 执行已解析的工具（调用方已过各自的门）。durable 钩子语义见文件头注。 */
export async function executeGrantedTool(
  input: GrantedExecutionInput & { tool: ToolDefinition },
): Promise<ToolResult> {
  const formalTargets = resolveExternalWorkbenchTargets(input.toolId, input.params);
  const qualifyWorkbench = async (): Promise<void> => {
    if (formalTargets === undefined) return;
    if (
      canonicalJsonString(resolveExternalWorkbenchTargets(input.toolId, input.params)) !==
      canonicalJsonString(formalTargets)
    )
      throw new Error('workbench-external-target-drift');
    if (!input.ctx.nativeTurnReference?.toolOccurrence || !input.ctx.qualifyWorkbenchEffect)
      throw new Error('workbench-external-native-scope-required');
    input.ctx.abort.throwIfAborted();
    await input.ctx.qualifyWorkbenchEffect({ toolId: input.toolId, targets: formalTargets });
  };
  await qualifyWorkbench();
  const preparedNative = input.ctx.nativeOccurrence;
  if (preparedNative !== undefined) {
    const paramsHash = createHash('sha256')
      .update(canonicalJsonString(input.params), 'utf8')
      .digest('hex');
    if (preparedNative.toolId !== input.toolId || preparedNative.paramsHash !== paramsHash)
      throw new Error('native-tool-occurrence-payload-mismatch');
    await preparedNative.assertCurrent();
  }
  const services = getGatewayServices();
  // Formal feedback publication requires the existing persisted effect protocol.
  // A compat/off handler success cannot supply its invocation or unknown fence.
  if (
    input.toolId === 'feedback_ledger_write' &&
    (!services ||
      (services.durableMode !== 'record' && services.durableMode !== 'recover') ||
      !services.beginInvocation ||
      !services.recordEffectIntent ||
      !services.settleEffect ||
      !services.readInvocation)
  ) {
    throw new Error('feedback-ledger-durable-protocol-unavailable');
  }
  // B4：执行边界闩——首次 granted 执行即视为有运行被接纳（此后拒绝服务重装）。
  if (services !== null) markGatewayRunAdmitted();
  // Prepared Native occurrences own their SDK intent/progress/receipt protocol.
  // Their occurrence IDs are not MR-1 invocation IDs.
  const durable = preparedNative === undefined ? durableServicesForRecord() : null;
  // CR-63（终检复评 Edge）：partial durable seam（装了 begin/settle 但缺 recordEffectIntent）
  // 不得把 mutating 件伪装成零效果面执行——durableServicesForRecord 判 record 缝缺席即返
  // null → effects 解析跳过 → Edge-E2 路径会误落 'no-persisting-effects' 记账（副作用
  // 无 intent 落账）。同 begin 缝缺失语义：fail-closed 抛错停，不静默降级。
  if (
    preparedNative === undefined &&
    durable === null &&
    services !== null &&
    services.durableMode !== 'off' &&
    resolvePersistingEffects(input.toolId, input.params, preparedNative !== undefined).length > 0
  ) {
    throw new Error(
      `gateway-record-seam-missing: durable effects on "${input.toolId}" require a complete durable seam (recordEffectIntent) before execution (fail-closed)`,
    );
  }
  const effects =
    durable !== null || preparedNative !== undefined
      ? resolvePersistingEffects(input.toolId, input.params, preparedNative !== undefined)
      : [];
  const externalManifest = getExternalToolManifest(input.toolId);
  const manifestRevision = externalManifest
    ? manifestRevisionOf(externalManifest)
    : computeBuiltinRevisionFingerprint(services);
  let invocationId = input.begunInvocationId ?? preparedNative?.occurrenceKey;
  if (invocationId === undefined && effects.length > 0) {
    // A1/A8：宿主铸造 occurrence 身份（执行前）。无缝 = 抛错停（不静默本地铸 ID）。
    if (!durable?.beginInvocation) {
      throw new Error(
        `gateway-invocation-seam-missing: durable effects on "${input.toolId}" require host beginInvocation before execution ` +
          '(install gateway services with beginInvocation or run with CLOSURE_DURABLE_RUNS=off)',
      );
    }
    const prep = await prepareGatewayInvocation({
      occurrenceKey: input.occurrenceKey,
      toolId: input.toolId,
      origin: input.origin,
      ctx: input.ctx,
      params: input.params,
      effects,
      ...(input.grant ? { grant: input.grant } : {}),
    });
    if (prep.status === 'reused' || prep.status === 'rejected') return prep.result;
    if (prep.status === 'skip') {
      // prepare 与 durableServicesForRecord 判定竞态（服务在间隙被清）——保守停。
      throw new Error(
        'gateway-invocation-seam-missing: host beginInvocation disappeared before execution (fail-closed)',
      );
    }
    invocationId = prep.invocationId;
  }
  if (effects.length > 0 && durable?.recordEffectIntent && invocationId !== undefined) {
    // 抛错向上传播 = 效果不执行（无静默降级、无 JSON fallback）。
    // 终检轮（Edge-E3）：intent 落账抛错时已铸 occurrence 必须收敛——不结算会留孤儿
    // open（重投递永久 in-flight）。best-effort 落 unknown 后原样重抛。
    try {
      await durable.recordEffectIntent({
        invocationId,
        toolId: input.toolId,
        origin: input.origin,
        sessionId: input.ctx.sessionId,
        ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
        params: input.params,
        effects,
        ...(input.grant ? { grant: input.grant } : {}),
        ...(manifestRevision !== undefined ? { manifestRevision } : {}),
      });
    } catch (intentErr) {
      const im = intentErr instanceof Error ? intentErr.message : String(intentErr);
      try {
        await durable.settleEffect?.({
          invocationId,
          ok: false,
          detail: `effect-intent-record-failed:${im}`,
          ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
          ...(input.ctx.sessionId !== '' ? { sessionId: input.ctx.sessionId } : {}),
        });
      } catch (settleErr) {
        const sm = settleErr instanceof Error ? settleErr.message : String(settleErr);
        logger.warn(
          { tool: input.toolId, invocationId, err: sm },
          'gateway intent-failure settlement failed; occurrence left open (stale-open policy will converge)',
        );
      }
      throw intentErr;
    }
  }
  // 终检轮（Edge-E2）：确认门已铸 invocation（begunInvocationId 透传）但本调用无
  // persisting effects——零效果面同样必须收敛 occurrence，否则孤儿 open（重投递永久
  // in-flight）。无可变异面 = 诚实 ok:true（'no-persisting-effects'，非效果证明）。
  // （条件不依赖 durableServicesForRecord 的 recordEffectIntent 前提——partial seam
  // 下 settle 缝在即收敛，与 Edge-E1 同基准。）
  if (
    preparedNative === undefined &&
    effects.length === 0 &&
    invocationId !== undefined &&
    services !== null &&
    services.durableMode !== 'off' &&
    services.settleEffect
  ) {
    try {
      await services.settleEffect({
        invocationId,
        ok: true,
        detail: 'no-persisting-effects',
        ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
        ...(input.ctx.sessionId !== '' ? { sessionId: input.ctx.sessionId } : {}),
      });
    } catch (settleErr) {
      const sm = settleErr instanceof Error ? settleErr.message : String(settleErr);
      logger.warn(
        { tool: input.toolId, invocationId, err: sm },
        'gateway no-effects settlement failed; occurrence left open (stale-open policy will converge)',
      );
    }
  }
  try {
    const native = input.ctx.nativeOccurrence;
    if (native !== undefined) {
      const nativeParamsHash = createHash('sha256')
        .update(canonicalJsonString(input.params), 'utf8')
        .digest('hex');
      if (native.toolId !== input.toolId || native.paramsHash !== nativeParamsHash) {
        throw new Error('native-tool-occurrence-payload-mismatch');
      }
      await native.assertCurrent();
    }
    await qualifyWorkbench();
    let execParams = input.params;
    if (
      input.toolId === 'discover_tools' &&
      typeof input.tool.parameters?.safeParse === 'function'
    ) {
      const parsed = input.tool.parameters.safeParse(input.params);
      if (parsed.success) {
        execParams = parsed.data;
      }
    }
    const rawResult = await input.tool.execute(execParams, input.ctx);
    const result: ToolResult =
      rawResult && typeof rawResult === 'object' && typeof rawResult.output === 'string'
        ? rawResult
        : {
            title: input.toolId,
            output: `Error: tool "${input.toolId}" returned an invalid empty result.`,
            metadata: { ok: false, reason: 'invalid-tool-result' },
          };
    let nativeDisposition:
      | { status: 'confirmed' | 'failed-no-effect' | 'unknown'; evidence?: unknown }
      | undefined;
    let effectSettled = true;
    if (
      effects.length > 0 &&
      ((durable?.settleEffect && invocationId !== undefined) || native !== undefined)
    ) {
      const output = typeof result.output === 'string' ? result.output : '';
      const metaOkFalse = (result.metadata as { ok?: unknown } | null | undefined)?.ok === false;
      const externalSupplied =
        externalManifest !== undefined
          ? (result.metadata as { structuredContent?: unknown } | null | undefined)
              ?.structuredContent
          : undefined;
      const structuredOkFalse =
        (externalSupplied as { ok?: unknown } | null | undefined)?.ok === false;
      const evidence = result.effectEvidence;
      const registeredAdapters = services?.applicationEvidenceAdapters;
      const adapterRegistered =
        evidence !== undefined && (registeredAdapters?.includes(evidence.adapter) ?? false);
      const evidenceTrusted = evidence?.applied === true && adapterRegistered;
      const firstPartyNoOp =
        externalManifest === undefined &&
        adapterRegistered &&
        evidence?.applied === false &&
        evidence.noEffect === true &&
        evidence.adapter === SHELL_EFFECT_EVIDENCE_ADAPTER;
      let applied = false;
      let settleDisposition: 'confirmed' | 'failed-no-effect' | 'unknown' = 'unknown';
      let settleDetail = output;
      if (firstPartyNoOp) {
        const failed = metaOkFalse || structuredOkFalse || output.startsWith('Error:');
        applied = !failed;
        settleDisposition = failed ? 'failed-no-effect' : 'confirmed';
        settleDetail = failed
          ? `first-party-no-effect:${evidence.reason}:${output}`
          : `first-party-idempotent-no-op:${evidence.reason}:${output}`;
      } else if (metaOkFalse || structuredOkFalse || output.startsWith('Error:')) {
        applied = false;
        if (!output.startsWith('Error:'))
          settleDetail = `structured-content-reports-failure:${output}`;
      } else if (externalManifest !== undefined) {
        const declared = externalManifest.outputSchema;
        if (declared === undefined) {
          applied = false;
          settleDetail = `unproven-external-effect:${output}`;
        } else if (externalSupplied === undefined) {
          applied = false;
          settleDetail = `result-invalid:missing-structured-content:${output}`;
        } else {
          const violation = validateStructuredContent(declared, externalSupplied);
          if (violation !== null) {
            applied = false;
            settleDetail = `result-invalid:${violation}:${output}`;
          } else if (evidenceTrusted && evidence.adapter !== SHELL_EFFECT_EVIDENCE_ADAPTER) {
            applied = true;
            settleDisposition = 'confirmed';
          } else {
            applied = false;
            settleDetail = `unproven-external-effect:${
              evidenceTrusted
                ? 'builtin-evidence-adapter-not-accepted-for-external'
                : 'no-application-evidence'
            }:${output}`;
          }
        }
      } else if (evidenceTrusted && evidence.adapter === SHELL_EFFECT_EVIDENCE_ADAPTER) {
        applied = true;
        settleDisposition = 'confirmed';
      } else {
        applied = false;
        settleDetail = `unproven-builtin-effect:${
          evidenceTrusted ? 'adapter-not-first-party' : 'no-application-evidence'
        }:${output}`;
      }
      let settled = durable === null;
      let feedbackSettlementConfirmed = false;
      try {
        if (durable?.settleEffect && invocationId !== undefined) {
          await durable.settleEffect({
            invocationId,
            ok: applied,
            disposition: settleDisposition,
            detail: settleDetail,
            ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
            ...(input.ctx.sessionId !== '' ? { sessionId: input.ctx.sessionId } : {}),
          });
          settled = true;
          if (input.toolId === 'feedback_ledger_write' && input.ctx.projectPath !== undefined) {
            const persisted = services?.readInvocation?.({
              projectPath: input.ctx.projectPath,
              invocationId,
            });
            feedbackSettlementConfirmed = persisted?.state === 'confirmed';
          }
        }
      } catch (settleErr) {
        const msg = settleErr instanceof Error ? settleErr.message : String(settleErr);
        logger.warn(
          { tool: input.toolId, err: msg },
          input.toolId === 'feedback_ledger_write'
            ? 'gateway feedback settlement confirmation unavailable; reconcile persisted invocation before retry'
            : 'gateway effect settlement failed; intent stays dispatching (recovery will reconcile)',
        );
      }
      effectSettled = settled;
      if (input.toolId === 'feedback_ledger_write' && native === undefined) {
        // The host may retain a late/rejected settlement without throwing.
        // Read its existing occurrence projection before reporting confirmation.
        // A successful upsert with an unrecorded settlement is still unknown.
        // Keep the existing invocation/claim fence; do not retry or settle again here.
        const confirmed = applied && settled && feedbackSettlementConfirmed;
        return {
          ...result,
          metadata: {
            ...result.metadata,
            ok: confirmed,
            feedbackLedgerEffect: confirmed ? 'confirmed' : 'unknown',
            ...(invocationId !== undefined ? { invocationId } : {}),
            ...(!confirmed
              ? {
                  reason:
                    !settled || (applied && !feedbackSettlementConfirmed)
                      ? 'feedback-ledger-settlement-unknown'
                      : (result.metadata?.reason ?? 'feedback-ledger-application-unconfirmed'),
                }
              : {}),
          },
        };
      }
      if (native !== undefined) {
        const mutation = result.metadata?.nativeChapterSourceMutation;
        const uncertain = result.metadata?.nativeChapterSourceMutationUncertain === true;
        const sourceTool = (PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS as readonly string[]).includes(
          input.toolId,
        );
        nativeDisposition =
          applied && settled && !uncertain && (!sourceTool || mutation !== undefined)
            ? {
                status: 'confirmed',
                evidence: sourceTool
                  ? {
                      kind: 'native-chapter-source-mutation',
                      version: 1,
                      operation: native.operation,
                      occurrenceKey: native.occurrenceKey,
                      toolId: native.toolId,
                      paramsHash: native.paramsHash,
                      manifestRevision: native.manifestRevision,
                      mutation,
                    }
                  : input.toolId === 'record_episode_mentions' &&
                      result.metadata?.nativeMentionByteAssembly !== undefined
                    ? result.metadata.nativeMentionByteAssembly
                    : {
                        kind: 'native-tool-application',
                        adapter: evidence?.adapter,
                        verifiedBy: evidence?.verifiedBy,
                      },
              }
            : { status: 'unknown' };
        const noEffect = result.metadata?.nativeLeafDisposition as
          | { status?: unknown; evidence?: unknown }
          | undefined;
        const expectedNoEffect = {
          kind: 'native-tool-no-effect',
          operation: native.operation,
          occurrenceKey: native.occurrenceKey,
          toolId: native.toolId,
          paramsHash: native.paramsHash,
          manifestRevision: native.manifestRevision,
        };
        const explicitUnknownDisposition =
          noEffect?.status === 'unknown' || result.metadata?.profileEffect === 'unknown';
        const mismatchedNoEffectEvidence =
          noEffect?.status === 'failed-no-effect' &&
          noEffect.evidence !== undefined &&
          canonicalJsonString(noEffect.evidence) !== canonicalJsonString(expectedNoEffect);
        const handlerCertifiedNoEffect =
          noEffect?.status === 'failed-no-effect' && !mismatchedNoEffectEvidence;
        const cleanPreWriteRefusal =
          !explicitUnknownDisposition &&
          !mismatchedNoEffectEvidence &&
          (evidence === undefined || firstPartyNoOp) &&
          mutation === undefined &&
          result.metadata?.applied !== true &&
          result.metadata?.possiblePartialEffect !== true &&
          (handlerCertifiedNoEffect ||
            firstPartyNoOp ||
            result.metadata?.type === 'workbench-effect-refused' ||
            (result.metadata?.applied === false && result.metadata?.reason === 'no_change'));
        if (
          externalManifest === undefined &&
          settled &&
          !uncertain &&
          !applied &&
          cleanPreWriteRefusal
        ) {
          nativeDisposition = { status: 'failed-no-effect', evidence: expectedNoEffect };
        }
      }
    }
    const isDelegatedChapterRead =
      input.toolId === 'read_chapters' &&
      (result.metadata?.mode === 'full_text' ||
        result.metadata?.nativeChapterSourceRead !== undefined ||
        Array.isArray(result.metadata?.nativeChapterSourceReads));
    if (
      native !== undefined &&
      effects.length === 0 &&
      (input.toolId === 'chapter_read' || isDelegatedChapterRead)
    ) {
      const descriptor = result.metadata?.nativeChapterSourceRead;
      const descriptors = Array.isArray(result.metadata?.nativeChapterSourceReads)
        ? result.metadata.nativeChapterSourceReads
        : undefined;
      const failed =
        (result as { isError?: unknown }).isError === true ||
        result.metadata?.ok === false ||
        result.output.startsWith('Error:');
      const expectedNoEffect = {
        kind: 'native-tool-no-effect',
        operation: native.operation,
        occurrenceKey: native.occurrenceKey,
        toolId: native.toolId,
        paramsHash: native.paramsHash,
        manifestRevision: native.manifestRevision,
      };
      // Clean read-guard / parameter refusal before any chapter bytes were read:
      // no descriptor means no chapter content was exposed, so classify as controlled
      // `failed-no-effect` instead of poisoning subsequent model admission with `unknown`.
      // Unverified success (!failed && descriptor === undefined) and partial multi-chapter
      // reads where any sub-result succeeded (ok === true) still fail closed as `unknown`.
      const subResults = Array.isArray(result.metadata?.subResults)
        ? (result.metadata.subResults as Array<{ ok?: unknown }>)
        : undefined;
      const hasAnySucceededSubResult = subResults?.some((sub) => sub?.ok === true) === true;
      const cleanControlledReadRefusal =
        externalManifest === undefined &&
        failed &&
        descriptor === undefined &&
        (descriptors === undefined || descriptors.length === 0) &&
        !hasAnySucceededSubResult;
      if (input.toolId === 'chapter_read') {
        nativeDisposition =
          externalManifest === undefined && !failed && descriptor !== undefined
            ? {
                status: 'confirmed',
                evidence: {
                  kind: 'native-chapter-source-read',
                  version: 1,
                  operation: native.operation,
                  occurrenceKey: native.occurrenceKey,
                  toolId: native.toolId,
                  paramsHash: native.paramsHash,
                  manifestRevision: native.manifestRevision,
                  read: descriptor,
                },
              }
            : cleanControlledReadRefusal
              ? { status: 'failed-no-effect', evidence: expectedNoEffect }
              : { status: 'unknown' };
      } else if (descriptor !== undefined) {
        nativeDisposition =
          externalManifest === undefined && !failed
            ? {
                status: 'confirmed',
                evidence: {
                  kind: 'native-chapter-source-read',
                  version: 1,
                  operation: native.operation,
                  occurrenceKey: native.occurrenceKey,
                  toolId: native.toolId,
                  paramsHash: native.paramsHash,
                  manifestRevision: native.manifestRevision,
                  read: descriptor,
                },
              }
            : { status: 'unknown' };
      } else if (
        descriptors &&
        descriptors.length > 0 &&
        !failed &&
        externalManifest === undefined
      ) {
        nativeDisposition = {
          status: 'confirmed',
          evidence: {
            kind: 'native-chapter-source-read',
            version: 1,
            operation: native.operation,
            occurrenceKey: native.occurrenceKey,
            toolId: native.toolId,
            paramsHash: native.paramsHash,
            manifestRevision: native.manifestRevision,
            read: descriptors[0],
            reads: descriptors,
          },
        };
      } else {
        nativeDisposition = cleanControlledReadRefusal
          ? { status: 'failed-no-effect', evidence: expectedNoEffect }
          : { status: 'unknown' };
      }
    }
    if (native !== undefined && input.toolId === 'record_arc_audit') {
      // This derived writer carries its own main-owned publication, rather than
      // a creative-field effect. Preserve it for the native owner's strict
      // publication/result/producer check; never turn a real write into no-effect.
      const publication = result.metadata?.nativeArcPublication;
      const disposition = result.metadata?.nativeLeafDisposition as
        | { status?: unknown; evidence?: unknown }
        | undefined;
      const expected = {
        kind: 'native-arc-audit-publication',
        version: 1,
        operation: native.operation,
        occurrenceKey: native.occurrenceKey,
        toolId: native.toolId,
        paramsHash: native.paramsHash,
        manifestRevision: native.manifestRevision,
        publication,
      };
      nativeDisposition =
        effectSettled &&
        externalManifest === undefined &&
        result.metadata?.ok === true &&
        result.metadata.recorded === true &&
        result.metadata.qualified === true &&
        publication !== undefined &&
        disposition?.status === 'confirmed' &&
        canonicalJsonString(disposition.evidence) === canonicalJsonString(expected)
          ? { status: 'confirmed', evidence: expected }
          : { status: 'unknown' };
    }
    if (native !== undefined && nativeDisposition === undefined)
      nativeDisposition = { status: 'failed-no-effect' };
    return nativeDisposition === undefined
      ? result
      : {
          ...result,
          metadata: { ...result.metadata, nativeLeafDisposition: nativeDisposition },
        };
  } catch (err) {
    if (effects.length > 0 && durable?.settleEffect && invocationId !== undefined) {
      // 失败结算同样 best-effort：执行失败不证明效果未发生（HTTP 已发无响应等），
      // 恢复路径按 dispatching 缺 receipt 的保守 unknown 处置。
      try {
        const msg = err instanceof Error ? err.message : String(err);
        await durable.settleEffect({
          invocationId,
          ok: false,
          detail: msg,
          ...(input.ctx.projectPath !== undefined ? { projectPath: input.ctx.projectPath } : {}),
          ...(input.ctx.sessionId !== '' ? { sessionId: input.ctx.sessionId } : {}),
        });
      } catch (settleErr) {
        const sm = settleErr instanceof Error ? settleErr.message : String(settleErr);
        logger.warn(
          { tool: input.toolId, err: sm },
          'gateway effect failure settlement failed; intent stays dispatching',
        );
      }
    }
    throw err;
  }
}
