// ── MR-2 M2_BINDING：MCP → Pi Durable 绑定层（每次调用的准入/派发/结算）──
//
// 新模块（M2_BINDING 的核心增量；机械轮未覆盖 Durable 面——E01/E05/E09/E14/E15
// 明确待 G1+D2 后在此落地）。消费 **实际冻结的 D1/D2 签名**
// （spec/shell/pi-durable-runtime.md + 实际 runtime 源，非提案名）：
//
// - PiGatewayServices.beginLeafOccurrence(input: BeginLeafOccurrenceInput):
//     LeafOccurrenceBeginResult —— 同事务完整资格裁决（actor/cancel/input/
//     `tool:<id>` 权限/manifest revision/payloadHash 决定锚），后 occurrence
//     去重（reused/typed conflict）。
// - PiGatewayServices.markLeafDispatching(input) —— 派发前同事务重验（G1-I01）。
// - PiGatewayServices.settleLeafOccurrence(key, settlement: SettleLeafInput) ——
//     confirmed 必须带非空 kind 的可信 application evidence。
// - ClosurePiAuthority.registerToolManifest / recordDecision / revokeDecision /
//     cancelAuthority —— manifest 登记、宿主强制确认决定、撤销。
//
// 结算映射（durable-integration-contract「调用与保存」）：
// - ok                    → confirmed，evidence {kind:'mcp-call', ...}（宿主
//                           adapter 判定 deep 校验通过的证据；远端成功结构本身
//                           不是证据，宿主 validator 结果才是）。
// - pre-send-reject        → failed-no-effect（唯一干净零派发：send 前编译失败/
//                           owner guard 拒绝/signal 先到——零字节发出的宿主事实）。
// - tool-error             → unknown + claim（远端 isError 是数据；不可作零效果证明）。
// - invalid-output         → unknown + claim（已派发、结果不可采信，效果不明）。
// - unknown(timeout/abort/…) → unknown + claim（已派发事实；物理 POST abort 无
//                           notifications/cancelled 仍是 dispatched unknown）。
// 绝不自动重放；不把任何已派发失败改判未执行。MCP wrapper 未证明重入前
// extension 工具一律 replay:'unsafe'。
import {
  LeafAuthorityRefusedError,
  LeafDispatchRefusedError,
  newDecisionId,
} from '@closure/shell-core/core/piDurableLeafErrors';
import type { ClosurePiAuthority } from '../runtime/piDurable/authority';
import type { PiGatewayServices } from '../runtime/piDurable/gatewayServices';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { Extension, ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
type TSchema = Record<string, unknown>;
import type { CatalogToolEntry } from './catalog';
import type { McpCallOutcome } from './callWrapper';

/** 实际冻结的运行时接缝（openClosurePiDurableRuntime 返回物的两个字段）。 */
export interface McpDurableBindingDeps {
  services: PiGatewayServices;
  authority: ClosurePiAuthority;
}

/** manifest revision = catalog revision 的机械投影（authority 登记与 leaf 绑定同源）。 */
export function mcpManifestRevision(catalogRevision: number): string {
  return `cat-${catalogRevision}`;
}

/**
 * 把 catalog 条目登记进宿主 manifest 目录（connect/discovery 后调用）。
 * requiresConfirmation 默认 true——宿主强制确认（外部工具不能自证 trusted）。
 * 同 revision 重注册幂等（authority 内部 INSERT OR REPLACE + 相等校验放行）；
 * catalog 换版 → revision 变 → 旧决定 fail-closed（stale-decision）。
 */
export function registerMcpToolManifests(
  authority: ClosurePiAuthority,
  entries: readonly CatalogToolEntry[],
  options: { requiresConfirmation?: boolean } = {},
): void {
  for (const entry of entries) {
    authority.registerToolManifest({
      toolId: entry.hostId,
      revision: mcpManifestRevision(entry.catalogRevision),
      requiresConfirmation: options.requiresConfirmation ?? true,
    });
  }
}

export interface McpApprovalInput {
  sessionId: string;
  actor: string;
  hostId: string;
  /** 被批准的 canonical 参数（决定绑定 payloadHash = canonicalJsonHash(params)）。 */
  params: Record<string, unknown>;
  expiresAtMs?: number;
}

/**
 * 宿主批准签发（UI 确认 → shell 调用）：recordDecision 锚定签发时的 authority
 * basis epoch 与 manifest 目录当前 revision（目录未登记该工具 → typed 拒签）。
 * payloadHash 与 beginLeafOccurrence 的 params hash 同一函数（canonicalJsonHash）。
 */
export function recordMcpApproval(
  authority: ClosurePiAuthority,
  input: McpApprovalInput,
): { decisionId: string; payloadHash: string } {
  const payloadHash = canonicalJsonHash(input.params as unknown as Json);
  const decisionId = newDecisionId();
  authority.recordDecision({
    decisionId,
    scope: 'session',
    scopeId: input.sessionId,
    toolId: input.hostId,
    payloadHash,
    actor: input.actor,
    decision: 'approved',
    ...(input.expiresAtMs !== undefined ? { expiresAtMs: input.expiresAtMs } : {}),
  });
  return { decisionId, payloadHash };
}

/**
 * 撤销一个 (session, tool) 的全部决定。recordMcpApproval 逐 payload 签发
 * （payload_hash = canonicalJsonHash(params)，永非 NULL）——必须走 scope-wide 的
 * revokeDecisionsForScope（不限 payload_hash）；旧 revokeDecision 不带 payloadHash
 * 只命中 NULL-payload 行 = 对 MCP 决定是 no-op（R6 审计修复）。返回删除行数。
 */
export function revokeMcpApproval(
  authority: ClosurePiAuthority,
  sessionId: string,
  hostId: string,
): number {
  return authority.revokeDecisionsForScope({
    scope: 'session',
    scopeId: sessionId,
    toolId: hostId,
  });
}

/** 会话级取消（cancelAuthority：cancelled=1、cancelGeneration+1、basisEpoch+1）。 */
export function cancelMcpSessionAuthority(authority: ClosurePiAuthority, sessionId: string): void {
  authority.cancelAuthority('session', sessionId);
}

/** occurrence key（extension 路径）：同一模型 tool call 的 callId 是逻辑调用身份。 */
export function extensionOccurrenceKey(sessionId: string, hostId: string, callId: string): string {
  return `mcp|${sessionId}|${hostId}|${callId}`;
}

export interface McpBindingExecution {
  sessionId: string;
  /** 逻辑调用身份（extension 路径用 extensionOccurrenceKey；服务路径显式传入）。 */
  occurrenceKey: string;
  entry: CatalogToolEntry;
  args: Record<string, unknown>;
  /**
   * 宿主接线的 owner-guarded 派发（service.ts 装配 owner.beginDispatch/endDispatch
   * + wrapper.callTool）。owner guard 拒绝必须映射为 pre-send-reject outcome
   * （dispatched:false），不得 throw 穿透本层。
   */
  call: () => Promise<McpCallOutcome>;
}

export type McpBindingSettlement = 'confirmed' | 'failed-no-effect' | 'unknown';

export interface McpBoundOutcome {
  /** occurrence 首铸/复用（reused = 原子事实重放，零新 I/O）。 */
  occurrenceStatus: 'started' | 'reused';
  /** reused 时的已存 result（D-PORT-02 幂等返回）。 */
  reusedResult?: unknown;
  /** 本次的结算（reused 时为 undefined——原结算仍有效）。 */
  settlement?: McpBindingSettlement;
  /** fresh 派发的 wrapper outcome（reused 时无）。 */
  outcome?: McpCallOutcome;
  /** begin/dispatch 期资格拒绝（fail closed；零派发；occurrence 不落盘或已按事实结算）。 */
  refusal?: { phase: 'begin' | 'dispatch'; code: string; detail: string };
}

/**
 * 单一绑定执行路径：begin（资格+去重）→ markDispatching（派发前重验）→
 * 外部 I/O（call）→ settle（按 outcome 事实映射）。
 *
 * 顺序契约：intent 提交先于 I/O；已派发永不改判未执行；confirmed 只在宿主
 * deep 校验通过时发生。任何 throw（owner/网络以外）都发生在零派发点，
 * occurrence 按事实结算，不留悬空状态。
 */
export async function executeMcpToolCall(
  deps: McpDurableBindingDeps,
  input: McpBindingExecution,
): Promise<McpBoundOutcome> {
  const manifestRevision = mcpManifestRevision(input.entry.catalogRevision);
  const beginInput = {
    occurrenceKey: input.occurrenceKey,
    toolId: input.entry.hostId,
    origin: 'shell.mcp',
    sessionId: input.sessionId,
    params: input.args as unknown as Json,
    manifestRevision,
  };

  let begin;
  try {
    begin = deps.services.beginLeafOccurrence(beginInput);
  } catch (error) {
    const refusal = asAuthorityRefusal(error, 'begin');
    if (refusal !== undefined) return { occurrenceStatus: 'started', refusal };
    throw error; // typed conflict（args-mismatch/manifest-revision-mismatch/in-flight）等——非本层语义
  }
  if (begin.status === 'reused') {
    return {
      occurrenceStatus: 'reused',
      ...(begin.result !== undefined ? { reusedResult: begin.result } : {}),
    };
  }

  try {
    deps.services.markLeafDispatching(beginInput);
  } catch (error) {
    const refusal = asAuthorityRefusal(error, 'dispatch');
    if (refusal !== undefined) {
      // 派发期拒绝 = 零外部 I/O（重验在 send 前的同一事务内完成）。
      // occurrence 落 failed-no-effect：该逻辑 callId 不会再重放（replay:'unsafe'），
      // 台账如实记录「从未派发」。
      deps.services.settleLeafOccurrence(input.occurrenceKey, {
        status: 'failed-no-effect',
        claim: { reason: 'dispatch-refused', code: refusal.code, detail: refusal.detail },
      });
      return { occurrenceStatus: 'started', refusal };
    }
    throw error;
  }

  const outcome = await input.call();

  // ── 结算映射（唯一依据是 outcome 的 dispatched 事实与宿主校验结果）。 ──
  if (outcome.kind === 'ok') {
    const evidence = {
      kind: 'mcp-call',
      serverId: outcome.envelope.origin.serverId,
      hostId: outcome.envelope.origin.tool.hostId,
      remoteName: outcome.envelope.origin.tool.remoteName,
      connectionGeneration: outcome.envelope.origin.connectionGeneration,
      configRevision: outcome.envelope.origin.revisions.config,
      catalogRevision: outcome.envelope.origin.revisions.catalog,
      validation: outcome.validation.mode,
      receivedAt: outcome.envelope.origin.receivedAt,
    };
    deps.services.settleLeafOccurrence(input.occurrenceKey, {
      status: 'confirmed',
      evidence,
      result: outcome.view as unknown as Json,
    });
    return { occurrenceStatus: 'started', settlement: 'confirmed', outcome };
  }
  if (outcome.kind === 'pre-send-reject') {
    // 唯一干净零派发：send 前编译失败/owner guard 拒绝/未发出即取消。
    deps.services.settleLeafOccurrence(input.occurrenceKey, {
      status: 'failed-no-effect',
      claim: { reason: 'pre-send-reject', cause: outcome.cause, detail: outcome.detail },
    });
    return { occurrenceStatus: 'started', settlement: 'failed-no-effect', outcome };
  }
  // tool-error / invalid-output / unknown：全部已派发、效果不可证零 → unknown
  // （claim 保留 dispatched 事实与原因；远端 isError/违约值不是零效果证明）。
  const claim =
    outcome.kind === 'unknown'
      ? { reason: outcome.cause, detail: outcome.detail, dispatched: true }
      : outcome.kind === 'tool-error'
        ? { reason: 'tool-error', dispatched: true, isError: true }
        : {
            reason: 'invalid-output',
            dispatched: true,
            validation: outcome.validation.errorMessage,
          };
  deps.services.settleLeafOccurrence(input.occurrenceKey, {
    status: 'unknown',
    claim: claim as unknown as Json,
    ...(outcome.kind !== 'unknown' ? { result: outcome.view as unknown as Json } : {}),
  });
  return { occurrenceStatus: 'started', settlement: 'unknown', outcome };
}

function asAuthorityRefusal(
  error: unknown,
  phase: 'begin' | 'dispatch',
): { phase: 'begin' | 'dispatch'; code: string; detail: string } | undefined {
  if (error instanceof LeafAuthorityRefusedError || error instanceof LeafDispatchRefusedError) {
    return { phase, code: error.code, detail: error.detail };
  }
  return undefined;
}

// ─── Pi Durable registry extension（catalog → native tool 面）───

export interface McpExtensionOptions {
  deps: McpDurableBindingDeps;
  serverId: string;
  entries: readonly CatalogToolEntry[];
  /**
   * 宿主接线的 owner-guarded 派发（service.ts：owner.beginDispatch → wrapper
   * .callTool → owner.endDispatch；guard 拒绝映射 pre-send-reject）。
   */
  executeTool: (input: {
    entry: CatalogToolEntry;
    args: Record<string, unknown>;
    sessionId: string;
    occurrenceKey: string;
  }) => Promise<McpCallOutcome>;
  /** 投影限制透传（view 截断参数）。 */
  now?: () => number;
}

/**
 * 构建本 server 的 pi-durable Extension（MR-3 唯一集成 owner install 进
 * runtime registry；M2 只产模块）。工具名 = catalog providerSafeName（受限
 * 字符集）；execute 恒经 executeMcpToolCall（每次调用完整准入/结算），不存在
 * 绕门路径。replay:'unsafe'——MCP wrapper 未证明重入。
 */
export function buildMcpToolExtension(options: McpExtensionOptions): Extension {
  const tools: ToolRegistration[] = options.entries.map((entry) =>
    defineTool({
      name: entry.providerSafeName,
      description: entry.description ?? entry.remoteName,
      parameters: entry.inputSchema as unknown as TSchema,
      replay: 'unsafe',
      async execute(args: Record<string, unknown>, api: ToolExecutionApi) {
        const sessionId = String(api.conversationId);
        const occurrenceKey = extensionOccurrenceKey(sessionId, entry.hostId, api.callId);
        const bound = await executeMcpToolCall(options.deps, {
          sessionId,
          occurrenceKey,
          entry,
          args,
          call: () => options.executeTool({ entry, args, sessionId, occurrenceKey }),
        });

        if (bound.refusal !== undefined) {
          // fail closed 到模型可见面：资格拒绝是宿主闸门，不是工具失败重试信号。
          api.output(
            `[mcp ${options.serverId}/${entry.remoteName} refused: ${bound.refusal.code}] ${bound.refusal.detail}`,
          );
          api.diagnostic({
            severity: 'warn',
            message: `mcp leaf ${bound.refusal.phase} refusal: ${bound.refusal.code}`,
            code: bound.refusal.code,
          });
          return {
            isError: true,
            details: {
              refusal: bound.refusal,
              hostId: entry.hostId,
              occurrenceKey,
            } as unknown as Json,
          };
        }
        if (bound.occurrenceStatus === 'reused') {
          // D-PORT-02 幂等：复用原结算的 result，不重发 MCP。
          const text =
            typeof bound.reusedResult === 'object' && bound.reusedResult !== null
              ? JSON.stringify(bound.reusedResult, null, 2)
              : String(bound.reusedResult ?? '[reused occurrence with no stored result]');
          api.output(text);
          return {
            details: {
              reused: true,
              hostId: entry.hostId,
              occurrenceKey,
              result: bound.reusedResult ?? null,
            } as unknown as Json,
          };
        }
        const outcome = bound.outcome;
        if (outcome === undefined) {
          // executeMcpToolCall 契约下不可达（非 refusal/reused 必有 outcome）。
          return {
            isError: true,
            details: {
              hostId: entry.hostId,
              occurrenceKey,
              internal: 'missing-outcome',
            } as unknown as Json,
          };
        }
        if (outcome.kind === 'unknown') {
          // send 后失败：无 envelope/view——效果不明事实直述，不猜结果。
          api.output(
            `[mcp ${options.serverId}/${entry.remoteName} — dispatched, outcome unknown: ${outcome.cause}] ${outcome.detail}`,
          );
          api.diagnostic({
            severity: 'error',
            message: `mcp call unknown (${outcome.cause}): ${outcome.detail}`,
            code: 'unknown',
          });
          return {
            isError: true,
            details: {
              settlement: bound.settlement,
              unknownCause: outcome.cause,
              detail: outcome.detail,
              hostId: entry.hostId,
              occurrenceKey,
            } as unknown as Json,
          };
        }
        if (outcome.kind === 'pre-send-reject') {
          // 零派发拒绝（owner guard/编译失败）：事实直述，非重试信号。
          api.output(
            `[mcp ${options.serverId}/${entry.remoteName} — not dispatched: ${outcome.cause}] ${outcome.detail}`,
          );
          api.diagnostic({
            severity: 'warn',
            message: `mcp call pre-send reject (${outcome.cause}): ${outcome.detail}`,
            code: outcome.cause,
          });
          return {
            isError: true,
            details: {
              settlement: bound.settlement,
              preSendCause: outcome.cause,
              detail: outcome.detail,
              hostId: entry.hostId,
              occurrenceKey,
            } as unknown as Json,
          };
        }
        api.output(outcome.view.text);
        const isError = outcome.kind !== 'ok';
        if (isError) {
          api.diagnostic({
            severity: 'warn',
            message: `mcp call ${outcome.kind}${outcome.kind === 'invalid-output' ? ` (validation: ${outcome.validation.errorMessage})` : ' (remote isError)'}`,
            code: outcome.kind,
          });
        }
        return {
          ...(isError ? { isError: true } : {}),
          details: {
            settlement: bound.settlement,
            ok: outcome.view.ok,
            source: outcome.view.source,
            media: outcome.view.media,
            notes: outcome.view.notes,
            ...(outcome.kind === 'ok' ? { validation: outcome.validation.mode } : {}),
          } as unknown as Json,
        };
      },
    }),
  );
  return defineExtension({ name: `closure.mcp.${options.serverId}`, tools });
}
