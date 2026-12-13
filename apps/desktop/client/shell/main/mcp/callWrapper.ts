// ── MR-2 M2_BINDING：raw 先留存 + 宿主 Ajv 深层校验的单一 callTool wrapper（产品装配）──
//
// 来源：M2_MECHANICAL 已接受候选模块 mcp-call-wrapper.ts（243/0 机械验证基础；
// E04/E10 验证对象），按 production-adoption-map 落点（import 路径改产品形态，
// 行为零改动——Durable 准入/结算生命周期由 durableBinding.ts 组合本 wrapper，
// 不在已验证核心里掺新逻辑）。
//
// 这是研究合同（mcp-selection-and-host-contract.md「raw 留存与输出校验的确切
// 公开路径」）的模块化实现：
//
// 1. send 前：对 admitted catalog 条目的完整 outputSchema 用公开
//    AjvJsonSchemaValidator.getValidator 预编译。编译失败 = 真正的前置拒绝
//    （pre-send-reject/compile-failed），未发出任何字节。
// 2. 发送：公开 Client.callTool 携 options.toolDefinition = 同一 admitted 定义
//    的 SDK 投影（仅省 outputSchema；name/inputSchema/描述/header 声明原样）。
//    该 option 同时关闭 SDK 的 HEADER_MISMATCH 自动 evict-refetch-retry
//    （caller-supplied toolDefinition 时 SDK 直接 throw）。
// 3. raw 先留存：SDK 返回后第一步 makeRawEnvelope（origin 封套 + 深冻结），
//    然后才对非 isError 的 structuredContent 执行预编译 validator。
// 4. 裁决：invalid / isError / send 后任何失败（timeout/abort/断线）都是
//    「已派发」事实——unknown/blocked-unknown 语义由调用方（PiGatewayServices
//    settlement，见 durableBinding.ts）消费；本 wrapper 永不自动重放、
//    永不把校验失败改判成未执行。
//
// 禁止事项（负控锚）：不走 Client.request 免校验旁路；不自己复写现代 header
// 协议；validator 缓存键不含远端可控的 alias（用 schema 内容指纹）。
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import type {
  Client,
  JsonSchemaValidator,
  ProgressCallback,
  Tool,
} from '@modelcontextprotocol/client';
import { createHash } from 'node:crypto';
import type { CatalogToolEntry } from './catalog';
import {
  makeRawEnvelope,
  projectToModelView,
  type McpEnvelopeOrigin,
  type McpModelView,
  type McpRawEnvelope,
  type ProjectionLimits,
} from './rawEnvelope';

/** wrapper 失败分类（settlement 消费的分界就在这里）。 */
export type McpCallOutcome =
  | {
      kind: 'ok';
      envelope: McpRawEnvelope;
      view: McpModelView;
      validation: { mode: 'deep'; valid: true } | { mode: 'no-output-schema' };
      dispatched: true;
    }
  | {
      /** 远端返回了内容但深层校验失败/缺 structuredContent：raw 保诊断，不采信成功。 */
      kind: 'invalid-output';
      envelope: McpRawEnvelope;
      view: McpModelView;
      validation: { valid: false; errorMessage: string };
      dispatched: true;
    }
  | {
      /** 远端自己声明 isError（effect 状态未知——raw 是事实，宿主报错不采信成功）。 */
      kind: 'tool-error';
      envelope: McpRawEnvelope;
      view: McpModelView;
      dispatched: true;
    }
  | {
      /** send 后 timeout/abort/断线/协议错：效果不明。不自动重放（调用方走 unknown 台账）。 */
      kind: 'unknown';
      cause: 'timeout' | 'abort' | 'transport' | 'protocol';
      detail: string;
      dispatched: true;
    }
  | {
      /** 唯一干净的“未发出”：send 前编译失败/准入拒绝/未发出即取消。 */
      kind: 'pre-send-reject';
      cause: 'compile-failed' | 'admission' | 'aborted-before-send';
      detail: string;
      dispatched: false;
    };

export interface McpCallAdmissionContext {
  /** owner 当前 generation + 入口快照（send 前复验由 owner 的 dispatch guard 承担）。 */
  connectionGeneration: number;
  configRevision: string;
  /** catalog 当前 revision（admission 绑定 catalog revision 的输入）。 */
  catalogRevision: number;
  projectPath: string;
  serverId: string;
}

export interface McpCallOptions {
  /** 局部超时（progress 可重置）。 */
  timeoutMs: number;
  /** 硬总上限（progress 不可重置）——必填：无上限的调用不允许发出。 */
  hardTotalMs: number;
  signal?: AbortSignal;
  onprogress?: ProgressCallback;
  projectionLimits?: ProjectionLimits;
}

/** 预编译 outputSchema 失败的 typed 错误（wrapper 内部转为 pre-send-reject）。 */
export class McpSchemaCompileError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'McpSchemaCompileError';
  }
}

interface CompiledValidator {
  fingerprint: string;
  validate: JsonSchemaValidator<unknown>;
}

/**
 * 每个 owner 一个 wrapper 实例（validator 按 schema 指纹缓存，容量有界——
 * 防 server 用随机 schema 撑爆缓存）。
 */
export class McpValidatedCaller {
  private readonly ajv = new AjvJsonSchemaValidator();
  private readonly cache = new Map<string, CompiledValidator>();
  private static readonly CACHE_MAX = 128;

  constructor(private readonly client: Client) {}

  /**
   * 唯一执行路径。任意返回分支都携带 dispatched 事实；除 pre-send-reject 外
   * 一律视为已派发（fail-safe——效果不明按 unknown 处理，不猜未执行）。
   */
  async callTool(
    entry: CatalogToolEntry,
    admission: McpCallAdmissionContext,
    args: Record<string, unknown>,
    options: McpCallOptions,
  ): Promise<McpCallOutcome> {
    if (options.signal?.aborted) {
      return {
        kind: 'pre-send-reject',
        cause: 'aborted-before-send',
        detail: 'signal 已在 send 前取消',
        dispatched: false,
      };
    }

    // ── 1. send 前编译完整 outputSchema（失败 = 前置拒绝，零字节发出）。
    let validator: CompiledValidator | undefined;
    if (entry.outputSchema !== undefined) {
      try {
        validator = this.compileOutputSchema(entry);
      } catch (error) {
        return {
          kind: 'pre-send-reject',
          cause: 'compile-failed',
          detail: `outputSchema 编译失败（send 前，未派发）：${error instanceof Error ? error.message : String(error)}`,
          dispatched: false,
        };
      }
    }

    // ── 2. SDK 投影：同一 admitted 定义，仅省 outputSchema（inputSchema/name/
    //    描述/annotations/_meta 原样——header 声明语义不被改写）。
    const toolDefinition: Tool = {
      name: entry.remoteName,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      inputSchema: entry.inputSchema,
      ...(entry.annotations !== undefined ? { annotations: entry.annotations } : {}),
    };

    const origin: McpEnvelopeOrigin = {
      namespace: 'mcp',
      projectPath: admission.projectPath,
      serverId: admission.serverId,
      connectionGeneration: admission.connectionGeneration,
      tool: { remoteName: entry.remoteName, hostId: entry.hostId },
      revisions: {
        config: admission.configRevision,
        catalog: admission.catalogRevision,
        schemaInputFingerprint: entry.inputFingerprint,
      },
      receivedAt: Date.now(),
    };

    // ── 3. 发送（单一公开路径；HEADER_MISMATCH 由 SDK throw，不自动重试）。
    let result;
    try {
      result = await this.client.callTool(
        { name: entry.remoteName, arguments: args },
        {
          toolDefinition,
          timeout: options.timeoutMs,
          resetTimeoutOnProgress: true,
          maxTotalTimeout: options.hardTotalMs,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onprogress ? { onprogress: options.onprogress } : {}),
        },
      );
    } catch (error) {
      // send 后的一切失败 = 已派发、效果不明。不重放（调用方按 unknown 台账处置）。
      return {
        kind: 'unknown',
        cause: classifyTransportFailure(error, options.signal),
        detail: error instanceof Error ? error.message : String(error),
        dispatched: true,
      };
    }

    // ── 4. raw 先留存（在任何裁决之前；封套深冻结不可变）。
    const envelope = makeRawEnvelope(origin, result);

    // ── 5. 裁决（isError 事实直读；深层校验仅对非 isError structuredContent）。
    if (result.isError === true) {
      const view = projectToModelView(envelope, false, options.projectionLimits);
      return { kind: 'tool-error', envelope, view, dispatched: true };
    }
    if (validator === undefined) {
      const view = projectToModelView(envelope, true, options.projectionLimits);
      return {
        kind: 'ok',
        envelope,
        view,
        validation: { mode: 'no-output-schema' },
        dispatched: true,
      };
    }
    if (result.structuredContent === undefined) {
      // SDK 语义：有 outputSchema 却无 structuredContent = 协议违约。此处归
      // invalid-output（已派发），不猜成功。
      const view = projectToModelView(envelope, false, options.projectionLimits);
      return {
        kind: 'invalid-output',
        envelope,
        view,
        validation: {
          valid: false,
          errorMessage: '工具声明了 outputSchema 但未返回 structuredContent',
        },
        dispatched: true,
      };
    }
    const verdict = validator.validate(result.structuredContent);
    const view = projectToModelView(envelope, verdict.valid, options.projectionLimits);
    if (!verdict.valid) {
      return {
        kind: 'invalid-output',
        envelope,
        view,
        validation: {
          valid: false,
          errorMessage: verdict.errorMessage ?? 'structuredContent 不符合 outputSchema',
        },
        dispatched: true,
      };
    }
    return {
      kind: 'ok',
      envelope,
      view,
      validation: { mode: 'deep', valid: true },
      dispatched: true,
    };
  }

  private compileOutputSchema(entry: CatalogToolEntry): CompiledValidator {
    const schema = entry.outputSchema as unknown;
    const fingerprint = `rev${entry.catalogRevision}:${schemaFingerprint(schema)}`;
    const hit = this.cache.get(fingerprint);
    if (hit) return hit;
    // getValidator 在编译失败时 throw（研究合同：这是唯一 send 前可判定拒绝点）。
    const validate = this.ajv.getValidator(
      schema as Parameters<AjvJsonSchemaValidator['getValidator']>[0],
    );
    const compiled: CompiledValidator = { fingerprint, validate };
    if (this.cache.size >= McpValidatedCaller.CACHE_MAX) {
      // 简单 FIFO 驱逐：缓存只是性能优化，语义不受影响。
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(fingerprint, compiled);
    return compiled;
  }
}

function schemaFingerprint(schema: unknown): string {
  return createHash('sha256').update(stableStringify(schema), 'utf8').digest('hex').slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** unknown 细分原因（transport 覆盖断线/5xx/协议外错误）。 */
export type McpFailureCause = 'timeout' | 'abort' | 'transport' | 'protocol';

/**
 * SDK 错误分类。caller signal 已 abort → 'abort'（SDK 把 caller abort 包装成
 * SdkError code='REQUEST_TIMEOUT' + String(reason) 文案——码与文案都不可靠，
 * signal.aborted 是事实判据）；'REQUEST_TIMEOUT' 码值/TimeoutError/超时文案 →
 * 'timeout'（注意 SDK 错误码值是 'REQUEST_TIMEOUT'，不是枚举 key 名）；
 * 协议错 → 'protocol'；其余 transport。
 */
function classifyTransportFailure(error: unknown, signal?: AbortSignal): McpFailureCause {
  if (signal?.aborted === true) return 'abort';
  const anyError = error as { name?: string; code?: unknown; message?: string };
  if (anyError?.name === 'AbortError') return 'abort';
  if (
    anyError?.code === 'REQUEST_TIMEOUT' ||
    anyError?.name === 'TimeoutError' ||
    /timed? ?out|timeout/i.test(String(anyError?.message ?? ''))
  )
    return 'timeout';
  if (anyError?.code === 'ProtocolError' || anyError?.name === 'ProtocolError') return 'protocol';
  return 'transport';
}
