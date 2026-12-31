// ── MR-5 M5_CODEMODE：嵌套 leaf 三明治网关（MR-5-AC-02 核心）──
//
// 每一个脚本→宿主派发（本地工具/global/store/load；MCP 另经 main/mcp
// executeMcpToolCall 同一三明治，本网关只做 caps + 审计分配）都走既有
// PiGatewayServices：beginLeafOccurrence（同事务完整资格裁决：actor/project/
// cancel/input/`tool:<id>` 权限/manifest revision/payload hash）→
// markLeafDispatching（派发前重验）→ I/O → settleLeafOccurrence（事实结算）。
//
// outer 准入不授予 leaf 权限：运行中父权限收紧/项目切换/manifest 换版/
// cancel 由 begin/dispatch 两侧同事务裁决堵死（负控见 test/codeMode）。
// 拒绝=脚本可见 Error（零效果）；冲突=typed 不改判；已派发任何失败=
// unknown + claim，绝不改判未执行、绝不自动重放。VM 结束后到达的结算以
// late 落账（迟到事实不推进失效 run，run 行 finalize 后不可变）。

import {
  LeafAuthorityRefusedError,
  LeafDispatchRefusedError,
  LeafOccurrenceConflictError,
} from '@closure/shell-core/core/piDurableLeafErrors';
import type { PiGatewayServices } from '../piDurable/gatewayServices';
import type { ClosureCodeModeLayer } from './layer';
import type { CodeModeBudgets } from './caps';
import { CodeModeBudgetExceededError, jsonByteLength } from './caps';
import { codeModeOccurrenceKey } from './identity';

export interface CodeModeLeafExecuteContext {
  /** leaf 级 abort（outer abort/worker 终止联动）；已派发不证明零效果。 */
  readonly signal: AbortSignal;
}

export interface CodeModeLeafPlan {
  readonly leafKind: 'tool' | 'global' | 'store' | 'load';
  /** 脚本可见名（不可信关联数据）。 */
  readonly name: string;
  /** 宿主 authority tool id（`codemode.local.<n>` / `codemode.store`…；MCP 走 entry.hostId 由 binding 层自建）。 */
  readonly toolId: string;
  readonly manifestRevision: string;
  /** canonical-able payload（occurrence params；hash 进 authority 检查）。 */
  readonly args: unknown;
  /** begin 前宿主侧参数校验（拒绝=pre-dispatch，零 occurrence 零效果）。 */
  readonly validate?: () => void;
  execute(context: CodeModeLeafExecuteContext): Promise<unknown>;
}

export type CodeModeLeafFailure = 'refused' | 'conflict' | 'unknown' | 'budget';

export interface CodeModeLeafReplyOk {
  readonly ok: true;
  readonly value: unknown;
  readonly reused: boolean;
}

/**
 * 判别联合：`failure:'conflict'` 变体必带宿主冲突事实（conflictReason/
 * ordinal/occurrenceKey）——store 崩溃窗 receipt 复用的类型依据；其余
 * failure 无冲突语义，可选字段显式 `undefined` 使直接访问合法。
 */
export type CodeModeLeafReplyErr =
  | {
      readonly ok: false;
      readonly message: string;
      readonly failure: Exclude<CodeModeLeafFailure, 'conflict'>;
      readonly conflictReason?: undefined;
      readonly ordinal?: undefined;
      readonly occurrenceKey?: undefined;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly failure: 'conflict';
      readonly conflictReason: 'args-mismatch' | 'manifest-revision-mismatch' | 'in-flight';
      readonly ordinal: number;
      readonly occurrenceKey: string;
    };

export type CodeModeLeafReply = CodeModeLeafReplyOk | CodeModeLeafReplyErr;

export interface CodeModeLeafRouterOptions {
  readonly services: PiGatewayServices;
  readonly layer: ClosureCodeModeLayer;
  readonly sessionId: string;
  readonly runKey: string;
  readonly bindingDigest: string;
  readonly budgets: Readonly<CodeModeBudgets>;
  readonly now?: () => number;
  /** leaf 结算回调（late 事实记账：VM 结束后完成的结算）。 */
  readonly onLeafSettled?: (settle: { ordinal: number; status: string; late: boolean }) => void;
}

/** MCP leaf 审计分配结果（三明治本体在 executeMcpToolCall）。 */
export interface CodeModeExternalLeafReservation {
  readonly ordinal: number;
  readonly occurrenceKey: string;
}

const ORIGIN = 'shell.codemode';

export class CodeModeLeafRouter {
  private readonly services: PiGatewayServices;
  private readonly layer: ClosureCodeModeLayer;
  private readonly sessionId: string;
  private readonly runKey: string;
  private readonly bindingDigest: string;
  private readonly budgets: Readonly<CodeModeBudgets>;
  private readonly now: () => number;
  private readonly onLeafSettled: NonNullable<CodeModeLeafRouterOptions['onLeafSettled']>;
  private ordinal = 0;
  private localInFlight = 0;
  private externalInFlight = 0;
  private aggregateResultBytes = 0;
  private vmSettled = false;
  private readonly leafAbort = new AbortController();

  constructor(options: CodeModeLeafRouterOptions) {
    this.services = options.services;
    this.layer = options.layer;
    this.sessionId = options.sessionId;
    this.runKey = options.runKey;
    this.bindingDigest = options.bindingDigest;
    this.budgets = options.budgets;
    this.now = options.now ?? Date.now;
    this.onLeafSettled = options.onLeafSettled ?? (() => undefined);
  }

  /** outer abort/worker 终止：仅传播信号（本地资源回收）；不判零效果。 */
  abortLeaves(): void {
    this.leafAbort.abort();
  }

  /** leaf 级 abort 信号（MCP owner-guarded call 等外部派发接线用）。 */
  leafSignal(): AbortSignal {
    return this.leafAbort.signal;
  }

  /** VM 生命线结束（done/crash/timeout/abort）后的结算一律 late。 */
  markVmSettled(): void {
    this.vmSettled = true;
  }

  vmSettledYet(): boolean {
    return this.vmSettled;
  }

  callsIssued(): number {
    return this.ordinal;
  }

  externalInFlightCount(): number {
    return this.externalInFlight;
  }

  localInFlightCount(): number {
    return this.localInFlight;
  }

  aggregateBytes(): number {
    return this.aggregateResultBytes;
  }

  /**
   * 单 leaf 完整三明治（本地/global/store/load）。永远 resolve（脚本可见
   * 错误走 ok:false reply；classification 进审计），除宿主基础设施故障外不 throw。
   */
  async dispatch(plan: CodeModeLeafPlan): Promise<CodeModeLeafReply> {
    const reserve = this.tryReserve(plan.leafKind, plan.name, plan.args, plan.validate);
    if (!reserve.ok) return reserve.reply;

    const { ordinal, occurrenceKey } = reserve;
    const beginInput = {
      occurrenceKey,
      toolId: plan.toolId,
      origin: ORIGIN,
      sessionId: this.sessionId,
      params: plan.args as never,
      manifestRevision: plan.manifestRevision,
    };

    let begin: { status: 'started' } | { status: 'reused'; result?: unknown };
    try {
      begin = this.services.beginLeafOccurrence(beginInput);
    } catch (error) {
      if (error instanceof LeafAuthorityRefusedError) {
        this.audit(ordinal, {
          status: 'refused',
          dispatched: false,
          resultTruncated: false,
          detailJson: safeJson({ phase: 'begin', code: error.code, detail: error.detail }),
        });
        return { ok: false, message: `tool refused: ${error.code}`, failure: 'refused' };
      }
      if (error instanceof LeafOccurrenceConflictError) {
        // 同 identity 不同 args/manifest = 宿主冲突事实，不重执行。
        this.audit(ordinal, {
          status: 'conflict',
          dispatched: false,
          resultTruncated: false,
          detailJson: safeJson({ conflict: error.conflictReason, detail: error.detail }),
        });
        return {
          ok: false,
          message: `operation conflict: ${error.conflictReason}`,
          failure: 'conflict',
          conflictReason: error.conflictReason,
          ordinal,
          occurrenceKey,
        };
      }
      throw error;
    }
    if (begin.status === 'reused') {
      const bounded = boundedJson(begin.result, this.budgets.perLeafResultBytes);
      this.audit(ordinal, {
        status: 'reused',
        dispatched: false,
        resultTruncated: bounded.truncated,
        resultJson: bounded.text,
        detailJson: safeJson({ reusedOccurrence: occurrenceKey }),
      });
      return { ok: true, value: begin.result, reused: true };
    }

    try {
      this.services.markLeafDispatching(beginInput);
    } catch (error) {
      if (error instanceof LeafDispatchRefusedError) {
        this.services.settleLeafOccurrence(occurrenceKey, {
          status: 'failed-no-effect',
          claim: { reason: 'dispatch-refused', code: error.code, detail: error.detail } as never,
        });
        this.audit(ordinal, {
          status: 'failed-no-effect',
          dispatched: false,
          resultTruncated: false,
          detailJson: safeJson({ phase: 'dispatch', code: error.code, detail: error.detail }),
        });
        return {
          ok: false,
          message: `tool refused at dispatch: ${error.code}`,
          failure: 'refused',
        };
      }
      throw error;
    }

    // ── mutation line 外 I/O ──（并发计入：dispatching 后加，终局减）
    let value: unknown;
    this.localInFlight++;
    try {
      value = await plan.execute({ signal: this.leafAbort.signal });
    } catch (error) {
      const reason = this.leafAbort.signal.aborted ? 'aborted' : 'tool-error';
      const message = error instanceof Error ? error.message : String(error);
      this.settleUnknown(ordinal, occurrenceKey, { reason, dispatched: true, detail: message });
      return { ok: false, message: `tool failed (${reason}): ${message}`, failure: 'unknown' };
    } finally {
      this.localInFlight--;
    }

    // 结果预算：超限 → 有界投影 + 全量 blob ref（当前权限回查走 load 路径）。
    const full = safeJson(value);
    let resultJson: string | undefined;
    let truncated = false;
    let scriptValue = value;
    if (full !== undefined && jsonByteLength(full) > this.budgets.perLeafResultBytes) {
      truncated = true;
      const ref = this.layer.putRawValue(full);
      scriptValue = { __codemode_truncated: true, bytes: jsonByteLength(full), ref };
      resultJson = safeJson(scriptValue);
      this.aggregateResultBytes += this.budgets.perLeafResultBytes;
    } else {
      resultJson = full;
      this.aggregateResultBytes += full === undefined ? 0 : jsonByteLength(full);
    }

    this.services.settleLeafOccurrence(occurrenceKey, {
      status: 'confirmed',
      evidence: {
        kind:
          plan.leafKind === 'store'
            ? 'codemode-store'
            : plan.leafKind === 'load'
              ? 'codemode-load'
              : 'codemode-local-tool',
        name: plan.name,
        toolId: plan.toolId,
        ...(truncated ? { truncated: true, ref: (scriptValue as { ref: string }).ref } : {}),
      } as never,
      result: (resultJson === undefined ? undefined : JSON.parse(resultJson)) as never,
    });
    this.audit(ordinal, {
      status: 'confirmed',
      dispatched: true,
      resultTruncated: truncated,
      resultJson,
    });
    this.onLeafSettled({ ordinal, status: 'confirmed', late: this.vmSettled });
    return { ok: true, value: scriptValue, reused: false };
  }

  /**
   * MCP leaf：分配 ordinal/occurrenceKey + 审计行（三明治本体由
   * executeMcpToolCall 以同一 occurrenceKey 执行）。外部调用并发计入 caps。
   */
  allocateExternalLeaf(
    leafKind: 'tool',
    name: string,
    args: unknown,
  ): CodeModeExternalLeafReservation | CodeModeLeafReplyErr {
    const reserve = this.tryReserve(leafKind, name, args);
    if (!reserve.ok) return reserve.reply;
    this.externalInFlight++;
    return { ordinal: reserve.ordinal, occurrenceKey: reserve.occurrenceKey };
  }

  releaseExternalLeaf(): void {
    this.externalInFlight = Math.max(0, this.externalInFlight - 1);
  }

  /**
   * MCP outcome → 审计/结算事实映射（confirmed/failed-no-effect/unknown/reused
   * 原样）。`dispatched` 由调用方按真实 binding 事实显式给出（begin 拒绝/
   * pre-send-reject=false；unknown/confirmed=true；reused=零新派发）——
   * router 不从 status 反推「已发/未发」（同一 failed-no-effect 可能来自
   * 发送前拒绝或远端明确零效果回执，不可互相冒充）。
   */
  settleExternalLeaf(
    reservation: CodeModeExternalLeafReservation,
    outcome: {
      status: 'confirmed' | 'failed-no-effect' | 'unknown' | 'reused';
      dispatched: boolean;
      result?: unknown;
      detail?: unknown;
    },
  ): CodeModeLeafReply {
    this.releaseExternalLeaf();
    const resultJson = safeJson(outcome.result);
    const truncated =
      resultJson !== undefined && jsonByteLength(resultJson) > this.budgets.perLeafResultBytes;
    let scriptValue = outcome.result;
    if (truncated && resultJson !== undefined) {
      const ref = this.layer.putRawValue(resultJson);
      scriptValue = { __codemode_truncated: true, bytes: jsonByteLength(resultJson), ref };
    }
    this.audit(reservation.ordinal, {
      status: outcome.status,
      dispatched: outcome.dispatched,
      resultTruncated: truncated,
      resultJson: truncated ? safeJson(scriptValue) : resultJson,
      detailJson: safeJson(outcome.detail),
    });
    this.aggregateResultBytes +=
      resultJson === undefined
        ? 0
        : Math.min(jsonByteLength(resultJson), this.budgets.perLeafResultBytes);
    if (outcome.status === 'confirmed' || outcome.status === 'reused') {
      this.onLeafSettled({
        ordinal: reservation.ordinal,
        status: outcome.status,
        late: this.vmSettled,
      });
      return { ok: true, value: scriptValue, reused: outcome.status === 'reused' };
    }
    if (outcome.status === 'failed-no-effect') {
      return {
        ok: false,
        message: `mcp call failed without effect: ${stringifyDetail(outcome.detail)}`,
        failure: 'refused',
      };
    }
    return {
      ok: false,
      message: `mcp call outcome unknown: ${stringifyDetail(outcome.detail)}`,
      failure: 'unknown',
    };
  }

  /** 外部 leaf 显式 unknown（调用本身抛出/中止：executeMcpToolCall 未回 outcome）。 */
  failExternalLeaf(
    reservation: CodeModeExternalLeafReservation,
    detail: { reason: string; message: string },
  ): void {
    this.releaseExternalLeaf();
    this.audit(reservation.ordinal, {
      status: 'unknown',
      dispatched: true,
      resultTruncated: false,
      detailJson: safeJson(detail),
    });
    this.onLeafSettled({ ordinal: reservation.ordinal, status: 'unknown', late: this.vmSettled });
  }

  /**
   * in-flight 冲突的窄 receipt 复用（store 崩溃窗）：宿主已落行事实与本次
   * canonical args 一致 → 按既有 receipt 结算，不重复执行。
   */
  settleFromReceipt(
    ordinal: number,
    occurrenceKey: string,
    evidence: Record<string, unknown>,
    result: unknown,
  ): void {
    this.services.settleLeafOccurrence(occurrenceKey, {
      status: 'confirmed',
      evidence: { kind: 'codemode-store', ...evidence } as never,
      result: result as never,
    });
    this.audit(ordinal, {
      status: 'confirmed',
      dispatched: true,
      resultTruncated: false,
      detailJson: safeJson({ receiptReused: true, ...evidence }),
    });
    this.onLeafSettled({ ordinal, status: 'confirmed', late: this.vmSettled });
  }

  private settleUnknown(
    ordinal: number,
    occurrenceKey: string,
    claim: Record<string, unknown>,
  ): void {
    this.services.settleLeafOccurrence(occurrenceKey, {
      status: 'unknown',
      claim: claim as never,
    });
    this.audit(ordinal, {
      status: 'unknown',
      dispatched: true,
      resultTruncated: false,
      detailJson: safeJson(claim),
    });
    this.onLeafSettled({ ordinal, status: 'unknown', late: this.vmSettled });
  }

  /** caps + 审计行分配（begin 之前拒绝 = pre-dispatch，零 occurrence 零效果）。 */
  private tryReserve(
    leafKind: 'tool' | 'global' | 'store' | 'load',
    name: string,
    args: unknown,
    validate?: () => void,
  ):
    | { ok: true; ordinal: number; occurrenceKey: string }
    | { ok: false; reply: CodeModeLeafReplyErr } {
    const startedAt = this.now();
    if (this.ordinal + 1 > this.budgets.maxCalls) {
      return {
        ok: false,
        reply: this.preDispatchRefuse(
          leafKind,
          name,
          args,
          startedAt,
          'calls',
          `calls ${this.ordinal + 1} > ${this.budgets.maxCalls}`,
        ),
      };
    }
    if (this.aggregateResultBytes >= this.budgets.aggregateResultBytes) {
      return {
        ok: false,
        reply: this.preDispatchRefuse(
          leafKind,
          name,
          args,
          startedAt,
          'aggregate-result',
          `aggregate result bytes ${this.aggregateResultBytes} >= ${this.budgets.aggregateResultBytes}`,
        ),
      };
    }
    // 总并发闸：local + external（MCP）合并计——outer 准入不放行任何一类
    // 超 maxConcurrent（本地计数在 I/O 线加、外部计数在分配点加，两处均
    // 同步无 await，reserve→计数之间无可交错窗口）。
    if (this.localInFlight + this.externalInFlight >= this.budgets.maxConcurrent) {
      return {
        ok: false,
        reply: this.preDispatchRefuse(
          leafKind,
          name,
          args,
          startedAt,
          'concurrency',
          `in-flight leaves ${this.localInFlight + this.externalInFlight} >= ${this.budgets.maxConcurrent}`,
        ),
      };
    }
    try {
      validate?.();
    } catch (error) {
      const message =
        error instanceof CodeModeBudgetExceededError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        ok: false,
        reply: this.preDispatchRefuse(leafKind, name, args, startedAt, 'validate', message),
      };
    }

    const ordinal = ++this.ordinal;
    const occurrenceKey = codeModeOccurrenceKey({
      outerKey: this.runKey,
      bindingDigest: this.bindingDigest,
      ordinal,
    });
    this.layer.startLeafAudit({
      runKey: this.runKey,
      ordinal,
      occurrenceKey,
      leafKind,
      name,
      targetJson: safeJson(args) ?? 'null',
      startedAtMs: startedAt,
    });
    return { ok: true, ordinal, occurrenceKey };
  }

  private preDispatchRefuse(
    leafKind: 'tool' | 'global' | 'store' | 'load',
    name: string,
    args: unknown,
    startedAt: number,
    reason: string,
    detail: string,
  ): CodeModeLeafReplyErr {
    // 零 occurrence（未 begin）：审计行仍如实落账（refused，dispatched=0）。
    const ordinal = ++this.ordinal;
    const occurrenceKey = `codemode|${this.runKey}|refused|${ordinal}`;
    this.layer.startLeafAudit({
      runKey: this.runKey,
      ordinal,
      occurrenceKey,
      leafKind,
      name,
      targetJson: safeJson(args) ?? 'null',
      startedAtMs: startedAt,
    });
    this.audit(ordinal, {
      status: 'refused',
      dispatched: false,
      resultTruncated: false,
      detailJson: safeJson({ reason, detail }),
    });
    return {
      ok: false,
      message: `codemode limit reached (${reason}): ${detail}`,
      failure: 'budget',
    };
  }

  private audit(
    ordinal: number,
    settle: {
      status: 'refused' | 'conflict' | 'reused' | 'confirmed' | 'failed-no-effect' | 'unknown';
      dispatched: boolean;
      resultJson?: string;
      resultTruncated: boolean;
      detailJson?: string;
    },
  ): void {
    this.layer.settleLeafAudit(this.runKey, ordinal, {
      status: settle.status,
      dispatched: settle.dispatched,
      resultJson: settle.resultJson,
      resultTruncated: settle.resultTruncated,
      late: this.vmSettled,
      settledAtMs: this.now(),
      detailJson: settle.detailJson,
    });
  }
}

function safeJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? JSON.stringify({ __codemode_unserializable: true }) : text;
  } catch {
    return JSON.stringify({ __codemode_unserializable: true });
  }
}

function boundedJson(
  value: unknown,
  capBytes: number,
): { text: string | undefined; truncated: boolean } {
  const text = safeJson(value);
  if (text === undefined) return { text: undefined, truncated: false };
  if (jsonByteLength(text) <= capBytes) return { text, truncated: false };
  return { text: text.slice(0, Math.max(0, Math.floor(capBytes / 2))), truncated: true };
}

function stringifyDetail(detail: unknown): string {
  if (detail === undefined) return 'no detail';
  if (typeof detail === 'string') return detail;
  return safeJson(detail) ?? String(detail);
}
