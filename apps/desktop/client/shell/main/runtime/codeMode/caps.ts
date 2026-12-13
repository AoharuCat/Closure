// ── MR-5 M5_CODEMODE：有限资源预算（MR-5-AC-03）──
//
// 一切上限是**宿主侧硬执行**事实，不依赖 QuickJS 协作：墙钟/abort 走
// interrupt SAB + worker.terminate()；调用数/并发/输出/脚本大小/单 leaf 与
// 聚合结果字节在 leaf 三明治 begin 之前拒绝（= pre-dispatch，零效果）。
// 上限触达先拒新 leaf；已在途 leaf 如实收账（unknown），不冒称回收了远程效果。

export interface CodeModeBudgets {
  /** outer 墙钟硬顶（ms；独立于 VM 协作执行控制）。 */
  readonly wallMs: number;
  /** QuickJS WASM 内存上限（字节；超限 VM 内 InternalError: out of memory）。 */
  readonly memoryLimitBytes: number;
  /** 每 run 宿主 leaf 总次数上限。 */
  readonly maxCalls: number;
  /** 在途 leaf 并发上限（超限排队拒绝，不静默排队无限等待）。 */
  readonly maxConcurrent: number;
  /** output 项（text/image）累计字节上限（截断计数，不静默放大）。 */
  readonly maxOutputBytes: number;
  /** 脚本源码字符上限。 */
  readonly scriptMaxChars: number;
  /** 单 leaf 结果 JSON 字节上限。 */
  readonly perLeafResultBytes: number;
  /** 全 run leaf 结果累计字节上限。 */
  readonly aggregateResultBytes: number;
  /** 持久 store 单值 JSON 字符上限（对齐 stock prelude MAX_STORE_VALUE_CHARS）。 */
  readonly storeValueMaxChars: number;
  /** 持久 store 全 run JSON 总字符上限（对齐 stock MAX_STORE_TOTAL_CHARS）。 */
  readonly storeTotalChars: number;
  /** store 行宿主保留策略（ms；host 签发，脚本不可伪造）。 */
  readonly storeRetentionMs: number;
}

export const DEFAULT_CODEMODE_BUDGETS: Readonly<CodeModeBudgets> = Object.freeze({
  wallMs: 30_000,
  memoryLimitBytes: 256 * 1024 * 1024,
  maxCalls: 200,
  maxConcurrent: 8,
  maxOutputBytes: 256 * 1024,
  scriptMaxChars: 256 * 1024,
  perLeafResultBytes: 1024 * 1024,
  aggregateResultBytes: 8 * 1024 * 1024,
  storeValueMaxChars: 256 * 1024,
  storeTotalChars: 1024 * 1024,
  storeRetentionMs: 7 * 24 * 60 * 60 * 1000,
});

export type CodeModeBudgetKind =
  | 'wall'
  | 'calls'
  | 'concurrency'
  | 'output'
  | 'script-size'
  | 'leaf-result'
  | 'aggregate-result'
  | 'store-value'
  | 'store-total'
  | 'store-key';

export class CodeModeBudgetExceededError extends Error {
  constructor(
    readonly kind: CodeModeBudgetKind,
    message: string,
  ) {
    super(`codemode budget exceeded (${kind}): ${message}`);
    this.name = 'CodeModeBudgetExceededError';
  }
}

/** 合并部分覆盖（缺省取 DEFAULT；仅接受有限正数）。 */
export function resolveCodeModeBudgets(
  partial?: Partial<CodeModeBudgets>,
): Readonly<CodeModeBudgets> {
  const merged: Record<string, number> = { ...DEFAULT_CODEMODE_BUDGETS } as Record<string, number>;
  for (const [key, value] of Object.entries(partial ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) merged[key] = value;
  }
  return Object.freeze(merged as unknown as CodeModeBudgets);
}

/** JSON 字节数（UTF-8）。 */
export function jsonByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** 持久 store 键字符集：可打印 ASCII 非空白（防路径/SQL/控制字符注入面）。 */
const STORE_KEY_RE = /^[\x21-\x7e]{1,128}$/;

export function assertStoreKey(key: string): void {
  if (!STORE_KEY_RE.test(key)) {
    throw new CodeModeBudgetExceededError(
      'store-key',
      `key ${JSON.stringify(key)} is not 1..128 printable ASCII chars`,
    );
  }
}
