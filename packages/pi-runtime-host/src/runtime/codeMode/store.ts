// ── MR-5 M5_CODEMODE：宿主持久 store/load leaf（MR-5-AC-05）──
//
// 与 stock 快照语义的本质差异：`store_value`/`load_value` 是**宿主网关 leaf**
// ——键/版本/大小/保留策略全部宿主签发，写行与 occurrence 结算同窗完成；
// 宿主事务先落行、后 ACK（脚本得到的返回值=已提交事实，不是内存快照）。
//
// store 写入行提交后、occurrence 结算前的崩溃窗：同 identity 重投递遇
// `in-flight` 冲突时读回已提交行，digest 与本次 canonical value 一致 → 按
// 既有 receipt 结算（零重复写）；不一致 → 冲突如实上抛（不猜测、不改判）。
// run 级 store 互斥串行化（count+write 同锁，杜绝总量竞态）。

import { createHash } from 'node:crypto';
import type { ClosureCodeModeLayer } from './layer';
import type { CodeModeBudgets } from './caps';
import { assertStoreKey, CodeModeBudgetExceededError } from './caps';
import type { CodeModeLeafReply, CodeModeLeafRouter } from './gateway';

export interface CodeModeStoreLeafDeps {
  readonly layer: ClosureCodeModeLayer;
  readonly router: CodeModeLeafRouter;
  readonly budgets: Readonly<CodeModeBudgets>;
  readonly runKey: string;
}

export interface CodeModeStoreLeaves {
  /** `store_value(key, value)` → 串行互斥下完整三明治。 */
  storeValue(args: unknown): Promise<CodeModeLeafReply>;
  /** `load_value(key)` → 当前权限查找（begin 即资格裁决）。 */
  loadValue(args: unknown): Promise<CodeModeLeafReply>;
}

/** 宿主侧 begin 前校验（pre-dispatch：零 occurrence 零效果，审计 refused）。 */
function parseStoreArgs(args: unknown, expect: 'store' | 'load'): { key: string; value?: unknown } {
  if (typeof args !== 'object' || args === null) {
    throw new CodeModeBudgetExceededError('store-key', `${expect} args must be an object`);
  }
  const record = args as { key?: unknown; value?: unknown };
  if (typeof record.key !== 'string') {
    throw new CodeModeBudgetExceededError('store-key', `${expect} key must be a string`);
  }
  assertStoreKey(record.key);
  return { key: record.key, value: record.value };
}

function valueJsonOf(value: unknown, maxChars: number): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new CodeModeBudgetExceededError('store-value', 'value is not JSON-serializable');
  }
  if (text === undefined) {
    throw new CodeModeBudgetExceededError('store-value', 'value is not JSON-serializable');
  }
  if (text.length > maxChars) {
    throw new CodeModeBudgetExceededError(
      'store-value',
      `value ${text.length} chars > ${maxChars}`,
    );
  }
  return text;
}

export function createCodeModeStoreLeaves(deps: CodeModeStoreLeafDeps): CodeModeStoreLeaves {
  const { layer, router, budgets, runKey } = deps;
  // run 内 store 串行锁（count→write 原子窗）。
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const storePlan = (
    args: unknown,
    validate: (() => void) | undefined,
    execute: () => Promise<unknown>,
  ) =>
    router.dispatch({
      leafKind: 'store',
      name: 'store_value',
      toolId: 'codemode.store',
      manifestRevision: 'cm-1',
      args,
      validate,
      execute,
    });

  return {
    storeValue(args) {
      return serialize(async () => {
        // begin 前全部校验（含总量，锁内与 write 同窗）→ validate 抛出即
        // pre-dispatch refuse，dispatch 直接返回 refused/budget reply。
        let parsed: { key: string; value?: unknown };
        let valueJson: string;
        try {
          parsed = parseStoreArgs(args, 'store');
          valueJson = valueJsonOf(parsed.value, budgets.storeValueMaxChars);
          const currentTotal = layer.countStoreChars(runKey);
          const existing = layer.readStoreEntry(runKey, parsed.key);
          const delta = valueJson.length - (existing?.chars ?? 0);
          if (currentTotal + delta > budgets.storeTotalChars) {
            throw new CodeModeBudgetExceededError(
              'store-total',
              `run store total ${currentTotal + delta} chars > ${budgets.storeTotalChars}`,
            );
          }
        } catch (validateError) {
          return storePlan(
            args,
            () => {
              throw validateError;
            },
            () => Promise.resolve(undefined),
          );
        }

        // 崩溃窗 receipt 复用：行已提交、结算未达 → in-flight 冲突读回对账。
        const expectedDigest = digestHex(valueJson);
        const reply = await storePlan(args, undefined, () => {
          const entry = layer.writeStoreEntry(
            runKey,
            parsed.key,
            valueJson,
            budgets.storeRetentionMs,
          );
          return Promise.resolve(
            entry === undefined
              ? { stored: false }
              : {
                  stored: true,
                  key: entry.key,
                  version: entry.version,
                  digest: entry.digest,
                  chars: entry.chars,
                  expiresAtMs: entry.expiresAtMs,
                },
          );
        });
        if (
          !reply.ok &&
          reply.failure === 'conflict' &&
          reply.conflictReason === 'in-flight' &&
          reply.ordinal !== undefined &&
          reply.occurrenceKey !== undefined
        ) {
          const committed = layer.readStoreEntry(runKey, parsed.key);
          if (committed !== undefined && committed.digest === expectedDigest) {
            const fact = {
              stored: true,
              key: committed.key,
              version: committed.version,
              digest: committed.digest,
              chars: committed.chars,
              expiresAtMs: committed.expiresAtMs,
            };
            router.settleFromReceipt(
              reply.ordinal,
              reply.occurrenceKey,
              { key: committed.key, version: committed.version, digest: committed.digest },
              fact,
            );
            return { ok: true, value: fact, reused: true };
          }
        }
        return reply;
      });
    },

    loadValue(args) {
      let key: string;
      try {
        key = parseStoreArgs(args, 'load').key;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return Promise.resolve({
          ok: false,
          message: `load_value refused: ${message}`,
          failure: 'refused' as const,
        });
      }
      return router.dispatch({
        leafKind: 'load',
        name: 'load_value',
        toolId: 'codemode.load',
        manifestRevision: 'cm-1',
        args,
        execute: () => {
          const entry = layer.readStoreEntry(runKey, key);
          if (entry === undefined) return Promise.resolve({ found: false, key });
          return Promise.resolve({
            found: true,
            key: entry.key,
            version: entry.version,
            digest: entry.digest,
            value: JSON.parse(entry.valueJson),
          });
        },
      });
    },
  };
}

function digestHex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
