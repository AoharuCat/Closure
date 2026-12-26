import type { LintIssue } from '@closure/shared-contracts';

/** 常见 AI 八股词族候选替换池（供静态去八股无放回洗牌轮换）。 */
export const SLOP_FAMILY_CANDIDATES: Record<string, readonly string[]> = {
  不由得: ['暗自', '一时', '指尖微顿', '未及多想便'],
  下意识地: ['顺手', '本能地', '条件反射般', '几乎在同一瞬'],
  深吸一口气: ['缓缓吐出一口浊气', '压住翻涌的呼吸', '胸口微伏', '敛息半秒'],
  嘴角勾起一抹弧度: ['唇角微挑', '似笑非笑地抬眼', '眉梢轻扬', '神色微松'],
  瞳孔微缩: ['目光骤然一凛', '视线定在原地', '眼底微沉', '睫毛轻颤'],
  闪过一丝: ['掠过一抹', '浮起几分', '暗藏一分', '透出半点'],
  仿佛: ['恰似', '恍若', '倒像', '直如'],
  宛如: ['好似', '如同', '活像', '俨然'],
  与此同时: ['同一瞬', '话音未落', '另一侧', '紧接着'],
  霎时间: ['转眼间', '须臾', '呼吸之间', '眨眼工夫'],
};

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleDeterministic(items: readonly string[], seedKey: string): string[] {
  const arr = [...items];
  const rand = mulberry32(fnv1a32(seedKey));
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Deterministic without-replacement candidate selector:
 * Cycles through all N candidates in shuffled order before starting a new shuffled round,
 * ensuring the boundary across rounds never repeats the immediate previous word.
 */
export function selectShuffledCandidateAtStep(
  pool: readonly string[],
  baseSeed: string,
  step: number,
): { word: string; indexInRound: number; total: number } {
  const unique = Array.from(new Set(pool.filter((w) => w.length > 0)));
  if (unique.length === 0) return { word: '', indexInRound: 0, total: 0 };
  if (unique.length === 1) return { word: unique[0]!, indexInRound: 1, total: 1 };

  const n = unique.length;
  const round = Math.floor(step / n);
  const idx = step % n;
  const order = shuffleDeterministic(unique, `${baseSeed}:r${round}`);
  if (round > 0) {
    const prevOrder = shuffleDeterministic(unique, `${baseSeed}:r${round - 1}`);
    const prevLast = prevOrder[prevOrder.length - 1];
    if (order[0] === prevLast && order.length > 1) {
      const tmp = order[0]!;
      order[0] = order[1]!;
      order[1] = tmp;
    }
  }
  return {
    word: order[idx]!,
    indexInRound: idx + 1,
    total: n,
  };
}

export function resolveCandidatePool(issue: LintIssue): readonly string[] {
  const fromFix = issue.fix?.replacements?.filter((r) => r.length > 0) ?? [];
  if (fromFix.length >= 2) return fromFix;
  const fromDict = SLOP_FAMILY_CANDIDATES[issue.match];
  if (fromDict && fromDict.length >= 2) {
    return fromFix.length === 1 && !fromDict.includes(fromFix[0]!)
      ? [fromFix[0]!, ...fromDict]
      : fromDict;
  }
  return [];
}
