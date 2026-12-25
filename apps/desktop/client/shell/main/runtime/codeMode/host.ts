// ── MR-5 M5_CODEMODE：有界 Worker 宿主（MR-5-AC-01/03 核心）──
//
// 不复用 stock host.js（其 done 后 pending.delete 丢迟到事实、globals 不进
// result.calls——非完整审计）；直接以实测 wire 协议驱动 pinned worker.js：
// 墙钟硬顶独立于 VM 协作（interrupt SAB → killGrace → terminate()）；abort
// 同路径。done 后不立即杀 worker：有界 drain 等在途 host call 收账（unawaited
// 调用的结算照常发生，late 事实由 router 侧标记），grace 到即 terminate。
// worker.terminate() 只回收本地 JS 资源，不证明远程零效果（负控锚）。
//
// 输出预算：宿主侧逐项累计（text UTF-8 / image data 长度），超限丢弃该
// 项并如实计 truncatedBytes；wire 破坏（args/value 非法 JSON）= sandbox
// 分类 typed 失败，不静默。

import { Worker } from 'node:worker_threads';
import type { CodeModeBudgets } from './caps';
import { jsonByteLength } from './caps';
import type {
  CodeModeHostToWorkerResult,
  CodeModeOutputItem,
  CodeModeWorkerGlobalSpec,
  CodeModeWorkerToolSpec,
  CodeModeWorkerToHostMessage,
} from './protocol';
import { isCodeModeWorkerToHostMessage } from './protocol';
import { loadCodeModeWasm, resolveCodeModeWorkerUrl } from './resources';

export interface CodeModeCallRequest {
  readonly target: 'tool' | 'global';
  readonly name: string;
  /** 已解析的 args 值（wire 是 JSON 文本；解析失败走 sandbox 路径）。 */
  readonly args: unknown;
  readonly callId: number;
}

export interface CodeModeHostHandlers {
  /** 脚本→宿主派发（本地/global/store/load；runner 组装 leaf 三明治）。 */
  onCall(
    request: CodeModeCallRequest,
  ): Promise<
    | { readonly ok: true; readonly payload: string }
    | { readonly ok: false; readonly message: string }
  >;
}

export type CodeModeHostOutcomeKind =
  | 'completed'
  | 'script-error'
  | 'stalled'
  | 'timeout'
  | 'aborted'
  | 'sandbox'
  | 'crash';

export interface CodeModeHostOutcome {
  readonly kind: CodeModeHostOutcomeKind;
  /** done.value 解析值（completed；timeout/abort 竞态收到的值也保留为事实）。 */
  readonly value?: unknown;
  readonly valueJson?: string;
  /** stock run-scratch 写账（JSON 文本；记账不采信——非持久 ACK）。 */
  readonly writesJson?: string;
  readonly error?: { readonly name?: string; readonly message: string; readonly stack?: string };
  /** 预算内保留的输出项（超限项被丢弃，见 outputTruncatedBytes）。 */
  readonly outputItems: readonly CodeModeOutputItem[];
  readonly outputTruncatedBytes: number;
  /** drain 截止时仍在途的 host call 数（其结算将成 late 事实）。 */
  readonly lateCalls: number;
}

export interface CodeModeWorkerHostOptions {
  readonly code: string;
  readonly tools: readonly CodeModeWorkerToolSpec[];
  readonly globals: readonly CodeModeWorkerGlobalSpec[];
  readonly storeSnapshot: Readonly<Record<string, string>>;
  readonly budgets: Readonly<CodeModeBudgets>;
  readonly handlers: CodeModeHostHandlers;
  /** outer abort（联动 interrupt；leaf cancel 由 runner 侧 router 承担）。 */
  readonly signal?: AbortSignal;
  readonly workerUrl?: string;
  readonly wasmModule?: WebAssembly.Module;
  readonly now?: () => number;
  /** done 后在途 call 的有界收账窗（默认 2000ms）。 */
  readonly drainMs?: number;
  /** interrupt 置位后等待 VM 自亡的宽限（默认 1000ms），到期 terminate()。 */
  readonly killGraceMs?: number;
}

export async function runCodeModeWorker(
  options: CodeModeWorkerHostOptions,
): Promise<CodeModeHostOutcome> {
  const now = options.now ?? Date.now;
  const drainMs = options.drainMs ?? 2000;
  const killGraceMs = options.killGraceMs ?? 1000;
  const interrupt = new SharedArrayBuffer(4);
  const interruptView = new Int32Array(interrupt);

  let outputBytes = 0;
  let outputTruncatedBytes = 0;
  const outputItems: CodeModeOutputItem[] = [];
  const activeCalls = new Map<number, Promise<void>>();
  let vmSettled = false; // done/crash 到达（此后到达/完成的 call 结算即 late）
  let lateCalls = 0;
  let trigger: 'timeout' | 'aborted' | 'sandbox' | undefined;

  // `type:'module'` 是 ESM worker 的运行时事实（Node22.21 实测），但
  // @types/node 22.20.5 的 WorkerOptions 尚未声明——按已知缺口窄转。
  const worker = new Worker(options.workerUrl ?? resolveCodeModeWorkerUrl(), {
    type: 'module',
    workerData: {
      code: options.code,
      tools: options.tools,
      globals: options.globals,
      pendingNamespaces: [],
      store: options.storeSnapshot,
      wasm: options.wasmModule ?? loadCodeModeWasm(),
      memoryLimitBytes: options.budgets.memoryLimitBytes,
      interrupt,
    },
  } as unknown as import('node:worker_threads').WorkerOptions);

  let resolveFinished!: (outcome: CodeModeHostOutcome) => void;
  const finished = new Promise<CodeModeHostOutcome>((resolve) => {
    resolveFinished = resolve;
  });
  let outcomeDelivered = false;
  let killTimer: NodeJS.Timeout | undefined;
  // `= undefined` 显式初值：声明后仅一次赋值（302 行）+ 290 行同步 abort 路径
  // 可能先读（clearTimeout(undefined)），保持 let 语义而非 prefer-const 改写。
  let wallTimer: NodeJS.Timeout | undefined = undefined;

  const deliver = (outcome: CodeModeHostOutcome): void => {
    if (outcomeDelivered) return;
    outcomeDelivered = true;
    clearTimeout(killTimer);
    clearTimeout(wallTimer);
    void worker.terminate().catch(() => undefined);
    resolveFinished(outcome);
  };

  /** 触发期（timeout/abort/sandbox）分类：VM 若先一步 done 也不翻案。 */
  const classify = (fallback: CodeModeHostOutcomeKind): CodeModeHostOutcomeKind =>
    trigger === 'timeout'
      ? 'timeout'
      : trigger === 'aborted'
        ? 'aborted'
        : trigger === 'sandbox'
          ? 'sandbox'
          : fallback;

  const interruptAndReap = (reason: 'timeout' | 'aborted' | 'sandbox'): void => {
    if (trigger !== undefined || outcomeDelivered) return;
    trigger = reason;
    // VM 协作中断优先（interruptHandler 抛出 → done/crash），宽限后硬回收。
    Atomics.store(interruptView, 0, 1);
    killTimer = setTimeout(() => {
      deliver({ kind: classify('crash'), outputItems, outputTruncatedBytes, lateCalls });
    }, killGraceMs);
    killTimer.unref?.();
  };

  const settle = (outcome: CodeModeHostOutcome): void => {
    if (vmSettled || outcomeDelivered) return;
    vmSettled = true;
    // 有界 drain：等在途 host call 收账（unawaited 调用的审计/结算必须发生）。
    const deadline = now() + drainMs;
    const poll = (): void => {
      if (outcomeDelivered) return;
      if (activeCalls.size === 0) {
        deliver(outcome);
        return;
      }
      if (now() >= deadline) {
        lateCalls = activeCalls.size;
        deliver(outcome);
        return;
      }
      setTimeout(poll, 25);
    };
    poll();
  };

  worker.on('message', (message: unknown) => {
    if (!isCodeModeWorkerToHostMessage(message)) return;
    const msg = message as CodeModeWorkerToHostMessage;
    switch (msg.type) {
      case 'call': {
        const { id, target, name } = msg;
        if (vmSettled) lateCalls++;
        let args: unknown;
        if (msg.args !== undefined) {
          try {
            args = JSON.parse(msg.args);
          } catch {
            // wire 破坏：sandbox 分类（typed 失败），该调用不派发。
            interruptAndReap('sandbox');
            return;
          }
        }
        const call = options.handlers
          .onCall({ target, name, args, callId: id })
          .then(
            (reply): void => {
              const result: CodeModeHostToWorkerResult = reply.ok
                ? { type: 'result', id, ok: true, payload: reply.payload }
                : { type: 'result', id, ok: false, payload: reply.message };
              worker.postMessage(result);
            },
            (): void => {
              // onCall 自身异常：宿主 bug 防线——按工具失败回执，不吞。
              worker.postMessage({
                type: 'result',
                id,
                ok: false,
                payload: 'codemode host: internal dispatch failure',
              });
            },
          )
          .finally(() => {
            activeCalls.delete(id);
          });
        activeCalls.set(id, call);
        break;
      }
      case 'output': {
        const item = msg.item;
        const bytes = item.type === 'text' ? jsonByteLength(item.text) : item.data.length;
        outputBytes += bytes;
        if (outputBytes <= options.budgets.maxOutputBytes) {
          outputItems.push(item);
        } else {
          outputTruncatedBytes += bytes; // 预算外项：丢弃但如实计数
        }
        break;
      }
      case 'done': {
        if (msg.ok) {
          let valueJson: string | undefined;
          let value: unknown;
          if (msg.value !== undefined) {
            valueJson = msg.value;
            try {
              value = JSON.parse(msg.value);
            } catch {
              settle({ kind: 'sandbox', outputItems, outputTruncatedBytes, lateCalls });
              return;
            }
          }
          settle({
            kind: classify('completed'),
            value,
            valueJson,
            writesJson: msg.writes,
            outputItems,
            outputTruncatedBytes,
            lateCalls,
          });
        } else {
          let error: { name?: string; message: string; stack?: string };
          try {
            const parsed = JSON.parse(msg.error) as {
              name?: string;
              message?: string;
              stack?: string;
            };
            error = {
              name: parsed.name,
              message: parsed.message ?? msg.error,
              stack: parsed.stack,
            };
          } catch {
            error = { message: msg.error };
          }
          const stalled =
            typeof error.message === 'string' && error.message.includes('can never settle');
          settle({
            kind: classify(stalled ? 'stalled' : 'script-error'),
            error,
            outputItems,
            outputTruncatedBytes,
            lateCalls,
          });
        }
        break;
      }
      case 'crash': {
        settle({
          kind: classify('crash'),
          error: { message: msg.message },
          outputItems,
          outputTruncatedBytes,
          lateCalls,
        });
        break;
      }
    }
  });

  worker.on('error', (error: Error) => {
    settle({
      kind: classify('crash'),
      error: { name: error.name, message: error.message },
      outputItems,
      outputTruncatedBytes,
      lateCalls,
    });
  });

  worker.on('exit', () => {
    // 无 done/crash 的退出（外部 kill / terminate 前 VM 未自报）。
    settle({
      kind: classify('crash'),
      error: { message: 'worker exited without settling the script' },
      outputItems,
      outputTruncatedBytes,
      lateCalls,
    });
  });

  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      interruptAndReap('aborted');
    } else {
      options.signal.addEventListener(
        'abort',
        () => {
          interruptAndReap('aborted');
        },
        { once: true },
      );
    }
  }

  wallTimer = setTimeout(() => {
    interruptAndReap('timeout');
  }, options.budgets.wallMs);
  wallTimer.unref?.();

  return finished;
}
