import { createHash } from 'node:crypto';

/**
 * MR-1 修复轮（A1/A8/B7）：canonical JSON / args hash 单源。
 * dispatch（manifest 摘要 / args 绑定）、pipeline/lanes（确认绑定）、shell facade
 * （宿主侧重算校验）共用同一实现——绑定哈希不允许两套口径。
 */

/** 键排序递归 canonical JSON（纯 JSON 值；函数/循环引用不在合同面）。 */
export function canonicalJsonString(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'number' && !Number.isFinite(v)) {
      // CR-44（终检复评）：JSON.stringify 把 NaN/±Infinity 序列化为 "null"——语义相异的
      // 参数集会**确定性**撞同一 args hash（绑定哈希是确认/occurrence 的授权作用域，
      // 不允许撞）。非有限数只能来自程序化车道（JSON 解析面不产生）——fail-closed 抛错。
      throw new Error(
        `canonical-args: non-finite number not representable in canonical args (${String(v)})`,
      );
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const src = v as Record<string, unknown>;
      return Object.keys(src)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          const item = src[k];
          if (item === undefined) return acc; // JSON.stringify 语义：undefined 值键不序列化
          acc[k] = walk(item);
          return acc;
        }, {});
    }
    return v === undefined ? null : v;
  };
  return JSON.stringify(walk(value));
}

/** canonical effective args hash（`sha256:<16hex>` 形态，确认/occurrence 绑定共用）。 */
export function canonicalArgsHash(params: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJsonString(params), 'utf8').digest('hex').slice(0, 16)}`;
}
