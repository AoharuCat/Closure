// ── 确定性无放回洗牌词袋（Slice P1 §6.2.4）──
//
// 解决痛点：同一章内同一八股规则（如「寒潭般的眼眸」「不由自主」）多处命中时，若静态固定取
// suggestions[0]，会导致作者一键替换或 L2 参考时把全章所有命中改成同一个新套词。
//
// 算法契约：
// 1. 纯函数确定性：相同 (ruleId, occurrenceIndex, chapterSeed, suggestions) 永远返回完全一致的候选序列；
// 2. 同章无放回轮换：将候选去重后按牌靴轮次 deckIndex = floor(occurrenceIndex / N) 计算种子
//    FNV-1a(chapterSeed + ':' + ruleId [+ '#' + deckIndex])，执行 Fisher-Yates 洗牌得到排列 P，
//    再从 slot = occurrenceIndex % N 循环切片输出 [P[slot], P[(slot+1)%N], ...]。
//    因此同一章内连续 N 次命中的首选词 result[0] 严格互不重复（100% 无放回抽样），耗尽一轮后进入下一副新洗牌靴；
// 3. 跨章差异化：不同 chapterSeed 产生不同初始排列，避免连章首处命中顺拐。

/** 32-bit FNV-1a 确定性哈希（无外部依赖，UTF-16 码元逐位混合）。 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Mulberry32 确定性伪随机数生成器，输出 [0, 1) 浮点数。 */
function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 去重并保持原相对顺序（保留合法的空串删除候选 `""`）。 */
function deduplicateSuggestions(suggestions: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of suggestions) {
    if (typeof item !== 'string') continue;
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return unique;
}

/**
 * 基于 FNV-1a + Mulberry32 + Fisher-Yates 的确定性无放回洗牌词袋。
 *
 * @param ruleId 规则唯一 ID（如 `closure.cliche.cold-eyes`）
 * @param occurrenceIndex 当前规则在本章内的第几次出现（0-based 非负整数）
 * @param chapterSeed 章节确定性种子（如 `chapterId` 或数字章号）
 * @param suggestions 原始替换词候选列表
 * @param maxCount 可选返回数量上限（缺省返回整副轮换后的候选列表）
 */
export function selectShuffledSuggestions(
  ruleId: string,
  occurrenceIndex: number,
  chapterSeed: string | number,
  suggestions: readonly string[],
  maxCount?: number,
): string[] {
  const unique = deduplicateSuggestions(suggestions);
  if (unique.length === 0) {
    return [];
  }
  const limit =
    maxCount !== undefined && Number.isInteger(maxCount) && maxCount > 0
      ? Math.min(maxCount, unique.length)
      : unique.length;

  if (unique.length === 1) {
    return [unique[0]!];
  }

  const safeIndex =
    Number.isFinite(occurrenceIndex) && occurrenceIndex > 0 ? Math.floor(occurrenceIndex) : 0;
  const n = unique.length;
  const deckPass = Math.floor(safeIndex / n);
  const slot = safeIndex % n;

  const seedKey =
    deckPass === 0
      ? `${String(chapterSeed)}:${ruleId}`
      : `${String(chapterSeed)}:${ruleId}#${deckPass}`;
  const rng = createMulberry32(fnv1a32(seedKey));

  // 对下标 [0..n-1] 做确定性 Fisher-Yates 洗牌
  const indices = Array.from({ length: n }, (_, idx) => idx);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = indices[i]!;
    indices[i] = indices[j]!;
    indices[j] = tmp;
  }

  // 按当前牌靴槽位循环轮转：slot=0..n-1 的首位候选 indices[slot] 严格无放回遍历整副词袋
  const rotated: string[] = [];
  for (let offset = 0; offset < limit; offset++) {
    const pickedIndex = indices[(slot + offset) % n]!;
    rotated.push(unique[pickedIndex]!);
  }
  return rotated;
}
