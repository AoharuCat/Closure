// ── MR-5 M5_CODEMODE：pi-codemode 1.3.0 wire 协议（实测对齐 dist/runtime）──
//
// 来源：`@earendil-works/pi-codemode@1.3.0` dist/runtime/{worker,protocol,
// prelude-source}.js 逐行核对（a13d35a 闭包；2026-10-20 依赖现代化 rebase 复核）。
// 1.3.0 protocol.js 白名单另含 `started`/`idle`，但 worker run 路径不发送这两类
// （dist/runtime/worker.js 零发起点）；宿主联合验收按实发面 call/output/done/
// crash 收窄。宿主只信任 isWorkerToHostMessage
// 之后的字段；args/value/payload/writes 全部是 **JSON 字符串**，解析失败按
// sandbox 破坏处理（typed 失败，不静默丢弃）。
//
// 关键实测事实（曾以想当然写错，全部已纠偏）：
// - Host→Worker 回复必须带 `type:'result'`（protocol.js 白名单），否则 worker
//   **静默忽略**回复 → 脚本挂在 pending 上直到 stalled。
// - 本宿主向 `new Worker()` 传绝对路径字符串；Node 22.21 实测拒绝 file:// 字符串。
// - 脚本体被包成 `(async (tools, console) => {${code}})` —— 必须 `return` 值；
//   纯表达式语句 → done ok:true value:undefined。
// - `writes` 是 stock 内存快照写账（run-scratch），不是持久 ACK；本宿主仅
//   记账不采信（durable store 走 store_value/load_value 宿主网关 leaf）。
// - stalled：VM 内 await 非 tool-call promise → done(false, "waiting on a
//   promise that can never settle")；VM 自身不会无限挂起。
// - interrupt：SAB Int32[0] !== 0 → interruptHandler 触发（墙钟/abort 硬杀）。

/** workerData（宿主→worker 启动面；wasm 为宿主编译缓存的 WebAssembly.Module）。 */
export interface CodeModeWorkerData {
  readonly code: string;
  readonly tools: readonly CodeModeWorkerToolSpec[];
  readonly globals: readonly CodeModeWorkerGlobalSpec[];
  /** pi-codemode 1.11.0+: pending namespaces whose tools may arrive while the script runs. */
  readonly pendingNamespaces: readonly string[];
  /** run-scratch 初始快照（key → JSON 文本；持久面走宿主 store leaf）。 */
  readonly store: Readonly<Record<string, string>>;
  readonly wasm: WebAssembly.Module;
  readonly memoryLimitBytes: number;
  /** 共享中断字（Int32[0]!==0 → VM interrupt）。 */
  readonly interrupt: SharedArrayBuffer;
}

export interface CodeModeWorkerToolSpec {
  /** 目录名（authority 关联名，如 MCP hostId / 本地工具名）。 */
  readonly name: string;
  /** 脚本侧标识（toCodemodeIdentifier 同义变换；prelude 同时挂 tools[name]）。 */
  readonly jsName: string;
  readonly description: string;
}

export interface CodeModeWorkerGlobalSpec {
  /** 点分名分组（`a.b` → 冻结的 a 命名空间）；不带点 → globalThis[name]。 */
  readonly name: string;
  /** true = 参数数组整体序列化；false = 首参序列化（工具同规则）。 */
  readonly spread: boolean;
}

export type CodeModeOutputItem =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

export type CodeModeWorkerToHostMessage =
  | {
      readonly type: 'call';
      readonly id: number;
      readonly target: 'tool' | 'global';
      readonly name: string;
      readonly args?: string;
    }
  | { readonly type: 'output'; readonly item: CodeModeOutputItem }
  | { readonly type: 'done'; readonly ok: true; readonly value?: string; readonly writes: string }
  | { readonly type: 'done'; readonly ok: false; readonly error: string }
  | { readonly type: 'crash'; readonly message: string };

/** protocol.js 白名单同义（宿主侧再验一次，不深信 worker 线程）。 */
export function isCodeModeWorkerToHostMessage(
  value: unknown,
): value is CodeModeWorkerToHostMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as { type?: unknown };
  return (
    message.type === 'call' ||
    message.type === 'output' ||
    message.type === 'done' ||
    message.type === 'crash'
  );
}

/** `{type:'result', id, ok, payload?}`；payload=JSON 文本（ok）或错误消息（!ok）。 */
export interface CodeModeHostToWorkerResult {
  readonly type: 'result';
  readonly id: number;
  readonly ok: boolean;
  readonly payload?: string;
}

/** toCodemodeIdentifier 同义（identifier.js 逐字符校验；空名 → "_"）。 */
export function toCodeModeIdentifier(name: string): string {
  let identifier = '';
  for (const char of name) {
    const valid = identifier === '' ? /^[A-Za-z_$]$/.test(char) : /^[A-Za-z0-9_$]$/.test(char);
    identifier += valid ? char : '_';
  }
  return identifier === '' ? '_' : identifier;
}
