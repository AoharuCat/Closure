// ── MR-5 M5_CODEMODE：outer run 编排（MR-5-AC-02/05/06 收口）──
//
// 顺序契约：
// 1. 脚本/目录/预算指纹 → bindingDigest（宿主绑定，非脚本自报）；
// 2. beginRun 先落 Durable（脚本未执行也是已提交事实——防「找不到 result
//    即未执行」误判；同键重入 typed 冲突，绝不静默重跑）；
// 3. Worker 执行（host.ts 墙钟/interrupt/输出预算）；
// 4. 每 script→host call 经 CodeModeLeafRouter 三明治（本地/store/load）或
//    executeMcpToolCall（MCP，同 occurrenceKey）；unawaited 调用有界 drain
//    后成 late 事实；
// 5. 按 leaf 审计分类 completed/partial/failed/aborted/unknown（dispatched
//    未结算 → unknown；unknown 结算 → partial）；
// 6. finalize：value 全量入 blob（超限 ref），finalOutput 有界 + 截断计数。
//
// 不承诺：heap/PC 续跑、任意部分脚本重跑、把 stock writes 冒充持久 ACK。

import { createHash } from 'node:crypto';
import type { ClosurePiAuthority } from '../piDurable/authority';
import type { PiGatewayServices } from '../piDurable/gatewayServices';
import { executeMcpToolCall } from '../../mcp/durableBinding';
import type { ClosureCodeModeLayer } from './layer';
import type { CodeModeRunRow } from './layer';
import { CodeModeLayerError } from './layer';
import type { CodeModeBudgets } from './caps';
import { CodeModeBudgetExceededError, jsonByteLength, resolveCodeModeBudgets } from './caps';
import { codeModeBindingDigest, codeModeRunKey } from './identity';
import { CodeModeLeafRouter } from './gateway';
import type { CodeModeLeafRouterOptions } from './gateway';
import { createCodeModeStoreLeaves } from './store';
import type { CodeModeGlobalTool, CodeModeLocalTool, CodeModeMcpLeaf } from './tools';
import { projectWorkerTools, storeLoadCatalogLines } from './tools';
import type { CodeModeOutputItem, CodeModeWorkerGlobalSpec } from './protocol';
import { runCodeModeWorker } from './host';

export interface CodeModeRunOptions {
  readonly services: PiGatewayServices;
  readonly layer: ClosureCodeModeLayer;
  readonly conversationId: string;
  readonly callId: string;
  readonly outerTaskId?: string;
  readonly projectPath: string;
  readonly actor: string;
  /** outer 脚本原文（不可变入 run 行；digest 进 binding）。 */
  readonly script: string;
  readonly scriptVersion: string;
  readonly localTools?: readonly CodeModeLocalTool[];
  readonly globalTools?: readonly CodeModeGlobalTool[];
  readonly mcpLeaves?: readonly CodeModeMcpLeaf[];
  /** MCP approval 记录面（无 MCP leaf 可缺省）。 */
  readonly authority?: ClosurePiAuthority;
  readonly budgets?: Partial<CodeModeBudgets>;
  readonly signal?: AbortSignal;
  readonly includeStoreLeaves?: boolean;
  readonly now?: () => number;
}

export interface CodeModeRunResult {
  readonly runKey: string;
  readonly status: 'completed' | 'partial' | 'failed' | 'aborted' | 'unknown';
  readonly resultKind:
    | 'value'
    | 'script-error'
    | 'timeout'
    | 'aborted'
    | 'sandbox'
    | 'crash'
    | 'stalled';
  /** 有界最终值（超限走 rawValueRef 回查）。 */
  readonly value?: unknown;
  readonly rawValueRef?: string;
  readonly outputItems: readonly CodeModeOutputItem[];
  readonly outputTruncatedBytes: number;
  readonly error?: { readonly name?: string; readonly message: string; readonly stack?: string };
  readonly partial?: {
    readonly unknownLeaves: readonly { ordinal: number; occurrenceKey: string; name: string }[];
    readonly unsettledLeaves: readonly { ordinal: number; occurrenceKey: string; name: string }[];
    readonly lateFacts: number;
    readonly storeWritesIgnored: boolean;
  };
  readonly run: CodeModeRunRow;
}

const RESULT_KIND_BY_HOST: Record<string, CodeModeRunResult['resultKind']> = {
  completed: 'value',
  'script-error': 'script-error',
  stalled: 'stalled',
  timeout: 'timeout',
  aborted: 'aborted',
  sandbox: 'sandbox',
  crash: 'crash',
};

export async function runCodeModeScript(options: CodeModeRunOptions): Promise<CodeModeRunResult> {
  const now = options.now ?? Date.now;
  const budgets = resolveCodeModeBudgets(options.budgets);
  const localTools = [...(options.localTools ?? [])];
  const globalTools = [...(options.globalTools ?? [])];
  const mcpLeaves = [...(options.mcpLeaves ?? [])];
  const includeStoreLeaves = options.includeStoreLeaves ?? true;

  if (typeof options.script !== 'string' || options.script.length === 0) {
    throw new CodeModeBudgetExceededError('script-size', 'script must be a non-empty string');
  }
  if (options.script.length > budgets.scriptMaxChars) {
    throw new CodeModeBudgetExceededError(
      'script-size',
      `script ${options.script.length} chars > ${budgets.scriptMaxChars}`,
    );
  }

  const scriptDigest = createHash('sha256').update(options.script, 'utf8').digest('hex');
  const toolCatalogLines = [
    ...storeLoadCatalogLines(),
    ...catalogLines(localTools, globalTools, mcpLeaves),
  ];
  const toolCatalogDigest = createHash('sha256')
    .update([...toolCatalogLines].sort().join('\n'), 'utf8')
    .digest('hex');
  const budgetsDigest = createHash('sha256')
    .update(JSON.stringify(budgets, Object.keys(budgets).sort()), 'utf8')
    .digest('hex');
  const bindingDigest = codeModeBindingDigest({ scriptDigest, toolCatalogDigest, budgetsDigest });

  const runKey = codeModeRunKey(options.conversationId, options.callId);
  options.layer.beginRun({
    runKey,
    conversationId: options.conversationId,
    callId: options.callId,
    outerTaskId: options.outerTaskId,
    projectPath: options.projectPath,
    actor: options.actor,
    scriptDigest,
    scriptVersion: options.scriptVersion,
    scriptSource: options.script,
    bindingJson: JSON.stringify({
      bindingDigest,
      toolCatalogDigest,
      budgetsDigest,
      includeStoreLeaves,
    }),
    budgetsJson: JSON.stringify(budgets),
  });

  // ── leaf 路由（caps/审计/三明治）──
  const routerOptions: CodeModeLeafRouterOptions = {
    services: options.services,
    layer: options.layer,
    sessionId: options.conversationId,
    runKey,
    bindingDigest,
    budgets,
    now,
  };
  const router = new CodeModeLeafRouter(routerOptions);
  const storeLeaves = createCodeModeStoreLeaves({ layer: options.layer, router, budgets, runKey });

  // ── 名字→处理器（wire name 即目录名；宿主白名单之外一律拒绝）──
  const localByName = new Map<string, CodeModeLocalTool>();
  for (const tool of localTools) localByName.set(tool.name, tool);
  const globalByName = new Map<string, CodeModeGlobalTool>();
  for (const tool of globalTools) globalByName.set(tool.globalName, tool);
  const mcpByName = new Map<string, CodeModeMcpLeaf>();
  for (const leaf of mcpLeaves) mcpByName.set(leaf.entry.remoteName, leaf);

  const abortController = new AbortController();
  if (options.signal !== undefined) {
    if (options.signal.aborted) abortController.abort();
    else {
      options.signal.addEventListener(
        'abort',
        () => {
          abortController.abort();
          router.abortLeaves();
        },
        { once: true },
      );
    }
  }

  const hostOutcome = await runCodeModeWorker({
    code: options.script,
    tools: projectWorkerTools({ includeStoreLeaves, localTools, mcpLeaves }),
    globals: globalTools.map<CodeModeWorkerGlobalSpec>((tool) => ({
      name: tool.globalName,
      spread: tool.spread,
    })),
    storeSnapshot: {},
    budgets,
    signal: abortController.signal,
    now,
    handlers: {
      async onCall(request) {
        // target 'global' → global 工具（审计 leafKind 'global'）。
        if (request.target === 'global') {
          const tool = globalByName.get(request.name);
          if (tool === undefined) {
            return {
              ok: false,
              message: `codemode: unknown global ${JSON.stringify(request.name)}`,
            };
          }
          const validate = tool.validate;
          const reply = await router.dispatch({
            leafKind: 'global',
            name: request.name,
            toolId: tool.toolId,
            manifestRevision: tool.manifestRevision,
            args: request.args,
            validate: validate === undefined ? undefined : () => validate(request.args),
            execute: (context) => tool.execute(request.args, context),
          });
          return leafReplyToWire(reply);
        }
        // target 'tool' → store/load / 本地 / MCP。
        if (request.name === 'store_value' && includeStoreLeaves) {
          return leafReplyToWire(await storeLeaves.storeValue(request.args));
        }
        if (request.name === 'load_value' && includeStoreLeaves) {
          return leafReplyToWire(await storeLeaves.loadValue(request.args));
        }
        const local = localByName.get(request.name);
        if (local !== undefined) {
          const validate = local.validate;
          const reply = await router.dispatch({
            leafKind: 'tool',
            name: request.name,
            toolId: local.toolId,
            manifestRevision: local.manifestRevision,
            args: request.args,
            validate: validate === undefined ? undefined : () => validate(request.args),
            execute: (context) => local.execute(request.args, context),
          });
          return leafReplyToWire(reply);
        }
        const mcp = mcpByName.get(request.name);
        if (mcp !== undefined) {
          return dispatchMcpLeaf({
            router,
            services: options.services,
            authority: options.authority,
            sessionId: options.conversationId,
            leaf: mcp,
            args: request.args,
          });
        }
        return {
          ok: false,
          message: `codemode: tool ${JSON.stringify(request.name)} is not in the permitted catalog`,
        };
      },
    },
  });

  router.markVmSettled();

  // ── 审计驱动的 run 分类 ──
  const audits = options.layer.listLeafAudits(runKey);
  const unsettled = audits.filter((row) => row.status === 'dispatched');
  const unknowns = audits.filter((row) => row.status === 'unknown');
  const dispatchedCount = audits.filter((row) => row.dispatched === 1).length;
  const lateFacts = audits.filter((row) => row.late === 1).length;

  let status: CodeModeRunResult['status'];
  if (unsettled.length > 0) {
    status = 'unknown';
  } else if (hostOutcome.kind === 'completed') {
    status = unknowns.length > 0 ? 'partial' : 'completed';
  } else if (hostOutcome.kind === 'aborted') {
    status = 'aborted';
  } else if (dispatchedCount > 0 || unknowns.length > 0) {
    status = 'partial';
  } else {
    status = 'failed';
  }

  // value：全量保真（blob），模型面有界。
  let rawValueRef: string | undefined;
  let boundedValue = hostOutcome.value;
  if (
    hostOutcome.valueJson !== undefined &&
    jsonByteLength(hostOutcome.valueJson) > budgets.maxOutputBytes
  ) {
    rawValueRef = options.layer.putRawValue(hostOutcome.valueJson);
    boundedValue = {
      __codemode_truncated: true,
      bytes: jsonByteLength(hostOutcome.valueJson),
      ref: rawValueRef,
    };
  }

  const finalOutput = {
    ...(boundedValue === undefined ? {} : { value: boundedValue }),
    outputItems: hostOutcome.outputItems,
    truncatedBytes: hostOutcome.outputTruncatedBytes,
  };
  const finalOutputJson = JSON.stringify(finalOutput);

  const resultKind = RESULT_KIND_BY_HOST[hostOutcome.kind] ?? 'crash';
  const partialList =
    unsettled.length + unknowns.length + lateFacts > 0 ||
    status === 'partial' ||
    rawValueRef !== undefined
      ? {
          unknownLeaves: audits
            .filter((row) => row.status === 'unknown')
            .map((row) => ({
              ordinal: row.ordinal,
              occurrenceKey: row.occurrence_key,
              name: row.name,
            })),
          unsettledLeaves: unsettled.map((row) => ({
            ordinal: row.ordinal,
            occurrenceKey: row.occurrence_key,
            name: row.name,
          })),
          lateFacts,
          storeWritesIgnored:
            hostOutcome.writesJson !== undefined && hostOutcome.writesJson !== '[]',
        }
      : undefined;

  options.layer.finalizeRun(runKey, {
    status,
    resultKind,
    valueJson:
      hostOutcome.valueJson === undefined
        ? undefined
        : hostOutcome.valueJson.length <= budgets.maxOutputBytes
          ? hostOutcome.valueJson
          : JSON.stringify(boundedValue),
    rawValueRef,
    finalOutputJson,
    outputTruncatedBytes: hostOutcome.outputTruncatedBytes,
    errorJson: hostOutcome.error === undefined ? undefined : JSON.stringify(hostOutcome.error),
    partialJson: partialList === undefined ? undefined : JSON.stringify(partialList),
  });

  const run = options.layer.readRun(runKey);
  if (run === undefined) {
    throw new CodeModeLayerError('run-completed', `${runKey}: run row vanished after finalize`);
  }

  return {
    runKey,
    status,
    resultKind,
    value: boundedValue,
    rawValueRef,
    outputItems: hostOutcome.outputItems,
    outputTruncatedBytes: hostOutcome.outputTruncatedBytes,
    error: hostOutcome.error,
    partial: partialList,
    run,
  };
}

/** run 键重入/终态查询（外部消费者幂等面；不重跑脚本）。 */
export function readCodeModeRun(
  layer: ClosureCodeModeLayer,
  conversationId: string,
  callId: string,
): CodeModeRunRow | undefined {
  return layer.readRun(codeModeRunKey(conversationId, callId));
}

// ── 内部：MCP leaf（同 occurrenceKey 走 executeMcpToolCall 三明治）──

async function dispatchMcpLeaf(input: {
  router: CodeModeLeafRouter;
  services: PiGatewayServices;
  authority: ClosurePiAuthority | undefined;
  sessionId: string;
  leaf: CodeModeMcpLeaf;
  args: unknown;
}): Promise<{ ok: true; payload: string } | { ok: false; message: string }> {
  const { router, leaf, args } = input;
  if (input.authority === undefined) {
    return { ok: false, message: 'codemode: mcp leaf requires an authority port (not wired)' };
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { ok: false, message: 'codemode: mcp tool args must be a JSON object' };
  }
  const argsRecord = args as Record<string, unknown>;
  // 判别：err 变体必带 `ok:false`，reservation 无 `ok` 成员。
  const reservation = router.allocateExternalLeaf('tool', leaf.entry.remoteName, argsRecord);
  if ('ok' in reservation) {
    return { ok: false, message: reservation.message };
  }
  try {
    const bound = await executeMcpToolCall(
      { services: input.services, authority: input.authority },
      {
        sessionId: input.sessionId,
        occurrenceKey: reservation.occurrenceKey,
        entry: leaf.entry,
        args: argsRecord,
        call: () => leaf.call(argsRecord, { signal: router.leafSignal() }),
      },
    );
    if (bound.refusal !== undefined) {
      // binding 层 begin/预检拒绝：零外部 I/O（refusal 即未达 call()）。
      const reply = router.settleExternalLeaf(reservation, {
        status: 'failed-no-effect',
        dispatched: false,
        detail: {
          phase: bound.refusal.phase,
          code: bound.refusal.code,
          detail: bound.refusal.detail,
        },
      });
      return leafReplyToWire(reply);
    }
    if (bound.occurrenceStatus === 'reused') {
      const reply = router.settleExternalLeaf(reservation, {
        status: 'reused',
        dispatched: false,
        result: bound.reusedResult,
        detail: { reusedOccurrence: reservation.occurrenceKey },
      });
      return leafReplyToWire(reply);
    }
    const outcome = bound.outcome;
    if (outcome === undefined || bound.settlement === undefined) {
      router.failExternalLeaf(reservation, {
        reason: 'binding-shape',
        message: 'executeMcpToolCall returned neither refusal/reused nor settlement',
      });
      return { ok: false, message: 'codemode: mcp binding returned an unusable outcome shape' };
    }
    if (bound.settlement === 'unknown') {
      // binding 语义：unknown 一律 post-send（发送前拒绝不会归 unknown）。
      const reply = router.settleExternalLeaf(reservation, {
        status: 'unknown',
        dispatched: true,
        detail: {
          outcomeKind: outcome.kind,
          ...(outcome.kind === 'unknown' ? { cause: outcome.cause, detail: outcome.detail } : {}),
          ...(outcome.kind === 'invalid-output'
            ? { validation: outcome.validation.errorMessage }
            : {}),
        },
      });
      return leafReplyToWire(reply);
    }
    // confirmed / failed-no-effect：view 是有界投影（脚本消费面）。
    // （view 只在 ok/invalid-output/tool-error 三种 kind 上存在。）
    // dispatched 取真实 outcome 事实：pre-send-reject 自带 dispatched:false，
    // 其余 kind（ok/invalid-output/tool-error）均为已发送后到达。
    const reply = router.settleExternalLeaf(reservation, {
      status: bound.settlement,
      dispatched: outcome.kind !== 'pre-send-reject',
      result:
        outcome.kind === 'ok' || outcome.kind === 'invalid-output' || outcome.kind === 'tool-error'
          ? outcome.view
          : undefined,
      detail: { outcomeKind: outcome.kind },
    });
    return leafReplyToWire(reply);
  } catch (error) {
    // typed conflict（args-mismatch/in-flight 等）：binding 层语义外抛——
    // occurrence 状态如实（未结算则 unknown claim 保留），不吞不改判。
    const message = error instanceof Error ? error.message : String(error);
    router.failExternalLeaf(reservation, { reason: 'binding-throw', message });
    return { ok: false, message: `codemode: mcp binding failed: ${message}` };
  }
}

function leafReplyToWire(
  reply: { ok: true; value: unknown; reused: boolean } | { ok: false; message: string },
): { ok: true; payload: string } | { ok: false; message: string } {
  if (reply.ok) {
    return { ok: true, payload: JSON.stringify(reply.value) };
  }
  return { ok: false, message: reply.message };
}

function catalogLines(
  localTools: readonly CodeModeLocalTool[],
  globalTools: readonly CodeModeGlobalTool[],
  mcpLeaves: readonly CodeModeMcpLeaf[],
): string[] {
  const lines: string[] = [];
  for (const tool of localTools)
    lines.push(`local|${tool.name}|${tool.toolId}|${tool.manifestRevision}`);
  for (const tool of globalTools)
    lines.push(
      `global|${tool.globalName}|${tool.toolId}|${tool.manifestRevision}|${tool.spread ? 'spread' : 'single'}`,
    );
  for (const leaf of mcpLeaves) {
    lines.push(`mcp|${leaf.entry.hostId}|cat-${leaf.entry.catalogRevision}`);
  }
  return lines;
}
