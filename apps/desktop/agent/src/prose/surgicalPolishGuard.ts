/**
 * Deterministic conservation guard for `[P#]` surgical prose polishing.
 * Pure TypeScript with zero external dependencies.
 */

export interface SurgicalPolishGuardConfig {
  readonly enabled?: boolean;
  readonly maxTouchedRatio?: number;
  readonly maxAddedRatio?: number;
  readonly enforceNumberConservation?: boolean;
  readonly protectedEntities?: readonly string[];
}

export interface SurgicalPolishTokenMismatch {
  readonly token: string;
  readonly before: number;
  readonly after: number;
}

export interface SurgicalPolishEntityMismatch {
  readonly entity: string;
  readonly before: number;
  readonly after: number;
}

export interface SurgicalPolishConservationReport {
  readonly ok: boolean;
  readonly touchedRatio: number;
  readonly addedRatio: number;
  readonly numberMismatches: readonly SurgicalPolishTokenMismatch[];
  readonly entityMismatches: readonly SurgicalPolishEntityMismatch[];
  readonly violations: readonly string[];
}

export const DEFAULT_MAX_TOUCHED_RATIO = 0.35;
export const DEFAULT_MAX_ADDED_RATIO = 0.25;

const CN_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const CN_SMALL_UNITS: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000 };
const CN_BIG_UNITS: Readonly<Record<string, number>> = { 万: 10_000, 亿: 100_000_000 };

// Concrete numeric units (excludes idiomatic non-quantitative uses like 一下/一起/一直/一般
// and reduplicated classifiers like 一层层/一天天/一年年).
const CN_NUMBER_WITH_UNIT_RE =
  /第([零〇一二两三四五六七八九十百千万亿]+)|([零〇一二两三四五六七八九十百千万亿]+)(?=([年月天日时分秒岁米里寸尺丈斤吨元块倍层号章卷名位颗枚座栋间处艘辆架个人张步把次回条只件本封两贯文钱点周])(?!\3))/g;

const PURE_CN_DIGIT_SEQUENCE_RE = /^[零〇一二三四五六七八九]{2,}$/;
const CN_SINGLE_DIGIT_RE = /^[一二两三四五六七八九]$/;
const ORDINAL_IDIOM_AFTER_RE = /^(?:时间|反应|印象|眼|感觉|直觉|念头|意识)/;
const TIME_OF_DAY_PREFIX_RE =
  /(?:凌晨|上午|下午|中午|傍晚|晚上|夜里|深夜|午夜|清晨|早上|今早|明早|次日|当日)$/;
const CN_PIE_CHART_AFFECT_RE =
  /^的?(?:凉薄|薄凉|讥诮|漫不经心|不经意|冷漠|冷淡|淡漠|冷峻|冷意|寒意|杀意|笑意|醉意|倦意|睡意|怒意|暖意|深意|恶意|敌意|善意|歉意|诚意|随意|肆意|玩味|戏谑|嘲弄|嘲讽|讥讽|轻蔑|不屑|挑衅|试探|敷衍|慵懒|傲慢|疏离|克制|审视|探究|警惕|怀疑|认真|真|假|无奈|苦涩|自嘲|得意|狠厉|阴鸷|倔强|委屈|慌乱|诧异|惊愕|惊喜|悲伤|痛苦|温柔|宠溺|纵容|怜悯|同情|期待|失望|绝望|清醒|迷茫|困惑|不解|笃定|从容|淡然|坦然|侥幸|忌惮|敬畏|畏惧|怨怼|厌恶|嫌弃|不耐|烦躁|焦躁|欣喜|愉悦|像|靠|醉|[\u4e00-\u9fff][意气色笑])/;
const TWELVE_FEN_IDIOM_AFTER_RE = /^的?(?:小心|警惕|精神|把握|诚意|满意|认真|专注|力气)/;
const SCORE_PREFIX_RE = /[点满得打扣加减差剩拿考共总计评给]$/;
const APPROX_LIANG_AFTER_CLASSIFIER_RE =
  /^[下句声眼口抹丝缕滴道片根群伙排堆束串阵场番趟遍顿晚夜载种样套双对]/;

const ARABIC_NUMBER_RE = /\d+(?:,\d{3})*(?:\.\d+)?%?/g;

const MAX_LCS_CHARS = 2_400;

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function parseChineseInteger(raw: string): number | null {
  if (!raw) return null;
  if (PURE_CN_DIGIT_SEQUENCE_RE.test(raw)) {
    let digits = '';
    for (const ch of raw) {
      digits += String(CN_DIGITS[ch]!);
    }
    const parsed = Number.parseInt(digits, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }

  let total = 0;
  let section = 0;
  let current = 0;
  let seenToken = false;

  for (const ch of raw) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch]!;
      seenToken = true;
    } else if (ch in CN_SMALL_UNITS) {
      const unit = CN_SMALL_UNITS[ch]!;
      section += (current === 0 ? 1 : current) * unit;
      current = 0;
      seenToken = true;
    } else if (ch in CN_BIG_UNITS) {
      const unit = CN_BIG_UNITS[ch]!;
      section += current;
      total += (section === 0 ? 1 : section) * unit;
      section = 0;
      current = 0;
      seenToken = true;
    } else {
      return null;
    }
  }
  if (!seenToken) return null;
  return total + section + current;
}

function isNonQuantitativeChineseMatch(
  text: string,
  matchIndex: number,
  matchLength: number,
  token: string,
  unit: string | undefined,
  hasOrdinalPrefix: boolean,
): boolean {
  const before = text.slice(Math.max(0, matchIndex - 4), matchIndex);
  if (hasOrdinalPrefix) {
    return token === '一' && ORDINAL_IDIOM_AFTER_RE.test(text.slice(matchIndex + matchLength));
  }
  if (!unit) return false;
  const afterUnit = text.slice(matchIndex + matchLength + unit.length);

  switch (unit) {
    case '分':
      if (token === '十') return !afterUnit.startsWith('钟') && !SCORE_PREFIX_RE.test(before);
      if (token === '万') return !afterUnit.startsWith('之');
      if (token === '十二') return TWELVE_FEN_IDIOM_AFTER_RE.test(afterUnit);
      if (CN_SINGLE_DIGIT_RE.test(token)) {
        if (token === '一' && (afterUnit.startsWith('一毫') || afterUnit.startsWith('为二'))) {
          return true;
        }
        return CN_PIE_CHART_AFFECT_RE.test(afterUnit);
      }
      return false;
    case '时':
      return token === '一' && !/^[辰刻分]/.test(afterUnit) && !TIME_OF_DAY_PREFIX_RE.test(before);
    case '处':
      return token === '四' && !/[这那共分有留存剩]$/.test(before);
    case '块':
      return (
        token === '一' &&
        (afterUnit.startsWith('儿') ||
          (/[在成凑混搅聚拼合挤绑拴]$/.test(before) &&
            !/^[钱银玉石肉砖木布饼糖糕表牌金铁]/.test(afterUnit)))
      );
    case '个':
      return token === '一' && afterUnit.startsWith('劲');
    case '回':
      return token === '一' && afterUnit.startsWith('事');
    case '本':
      return token === '一' && afterUnit.startsWith('正经');
    case '贯':
      return (
        token === '一' &&
        !/^[钱铜银文]/.test(afterUnit) &&
        !/[花付给欠赏罚值赔赚收凑拿带借存剩有共]$/.test(before)
      );
    case '两':
      return (
        token.endsWith('两') ||
        ((token === '一' || token === '三') && APPROX_LIANG_AFTER_CLASSIFIER_RE.test(afterUnit))
      );
    case '点':
      return (
        token === '一' && !/^[钟半刻分零整]/.test(afterUnit) && !TIME_OF_DAY_PREFIX_RE.test(before)
      );
    case '周':
      return (
        token === '四' &&
        !/^(?:内|后|前|来|之|时间)/.test(afterUnit) &&
        !/[过满持续了约近隔]$/.test(before)
      );
    default:
      return false;
  }
}

function incrementCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/**
 * Extracts canonical numeric token occurrence counts for conservation checks.
 * Normalizes comma-grouped Arabic numerals and Chinese quantities paired with
 * explicit counters/ordinals (e.g. `三天` -> `3`, `1,200` -> `1200`).
 */
export function extractCanonicalNumberCounts(text: string): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (!text) return counts;

  for (const match of text.matchAll(ARABIC_NUMBER_RE)) {
    const raw = match[0];
    if (!raw) continue;
    const normalized = raw.replace(/,/g, '');
    incrementCount(counts, normalized);
  }

  for (const match of text.matchAll(CN_NUMBER_WITH_UNIT_RE)) {
    const hasOrdinalPrefix = Boolean(match[1]);
    const token = match[1] ?? match[2];
    if (!token || (token === '零' && !hasOrdinalPrefix)) continue;
    if (
      isNonQuantitativeChineseMatch(
        text,
        match.index ?? 0,
        match[0].length,
        token,
        match[3],
        hasOrdinalPrefix,
      )
    ) {
      continue;
    }
    const value = parseChineseInteger(token);
    if (value !== null && Number.isSafeInteger(value)) {
      incrementCount(counts, String(value));
    }
  }

  return counts;
}

function countNonOverlappingOccurrences(text: string, needle: string): number {
  if (!text || !needle) return 0;
  let count = 0;
  let idx = 0;
  while (idx <= text.length - needle.length) {
    const found = text.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

/**
 * Counts exact non-overlapping occurrences for each unique trimmed entity name.
 * Absent entities are included with count `0` so newly fabricated mentions are caught.
 */
export function countProtectedEntityOccurrences(
  text: string,
  entities: readonly string[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const raw of entities) {
    if (typeof raw !== 'string') continue;
    const entity = raw.trim();
    if (!entity || seen.has(entity)) continue;
    seen.add(entity);
    counts.set(entity, countNonOverlappingOccurrences(text, entity));
  }
  return counts;
}

function computeLcsLength(a: string, b: string): number {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return 0;
  let prev = new Uint32Array(m + 1);
  let curr = new Uint32Array(m + 1);
  for (let i = 1; i <= n; i += 1) {
    const chA = a.charCodeAt(i - 1);
    curr[0] = 0;
    for (let j = 1; j <= m; j += 1) {
      if (chA === b.charCodeAt(j - 1)) {
        curr[j] = prev[j - 1]! + 1;
      } else {
        const up = prev[j]!;
        const left = curr[j - 1]!;
        curr[j] = up >= left ? up : left;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[m]!;
}

function estimateSegmentMatchedChars(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return a.length;
  if (a.length <= MAX_LCS_CHARS && b.length <= MAX_LCS_CHARS) {
    return computeLcsLength(a, b);
  }
  // Linear fallback for very large single-line edits using char multiset overlap.
  const freq = new Map<string, number>();
  for (let i = 0; i < a.length; i += 1) {
    const ch = a[i]!;
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let matched = 0;
  for (let i = 0; i < b.length; i += 1) {
    const ch = b[i]!;
    const left = freq.get(ch) ?? 0;
    if (left > 0) {
      matched += 1;
      freq.set(ch, left - 1);
    }
  }
  return matched;
}

function computeEditRatios(
  before: string,
  after: string,
): {
  touchedRatio: number;
  addedRatio: number;
} {
  if (before === after) return { touchedRatio: 0, addedRatio: 0 };
  const baseLen = Math.max(1, before.length);
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');

  let matchedChars = 0;
  if (beforeLines.length === afterLines.length) {
    for (let i = 0; i < beforeLines.length; i += 1) {
      const bLine = beforeLines[i]!;
      const aLine = afterLines[i]!;
      if (bLine === aLine) {
        matchedChars += bLine.length;
      } else {
        let prefix = 0;
        const minLen = Math.min(bLine.length, aLine.length);
        while (prefix < minLen && bLine.charCodeAt(prefix) === aLine.charCodeAt(prefix)) {
          prefix += 1;
        }
        let suffix = 0;
        while (
          suffix < minLen - prefix &&
          bLine.charCodeAt(bLine.length - 1 - suffix) ===
            aLine.charCodeAt(aLine.length - 1 - suffix)
        ) {
          suffix += 1;
        }
        const bMid = bLine.slice(prefix, bLine.length - suffix);
        const aMid = aLine.slice(prefix, aLine.length - suffix);
        matchedChars += prefix + suffix + estimateSegmentMatchedChars(bMid, aMid);
      }
      if (i < beforeLines.length - 1) matchedChars += 1;
    }
  } else {
    let prefix = 0;
    const minLen = Math.min(before.length, after.length);
    while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < minLen - prefix &&
      before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
    ) {
      suffix += 1;
    }
    const bMid = before.slice(prefix, before.length - suffix);
    const aMid = after.slice(prefix, after.length - suffix);
    matchedChars = prefix + suffix + estimateSegmentMatchedChars(bMid, aMid);
  }

  const deletedChars = Math.max(0, before.length - matchedChars);
  const insertedChars = Math.max(0, after.length - matchedChars);
  return {
    touchedRatio: round4(deletedChars / baseLen),
    addedRatio: round4(insertedChars / baseLen),
  };
}

/**
 * Evaluates deterministic edit-budget, number conservation, and protected-entity
 * conservation between original and surgically polished prose.
 */
export function evaluateSurgicalPolishConservation(input: {
  before: string;
  after: string;
  config?: SurgicalPolishGuardConfig;
}): SurgicalPolishConservationReport {
  const before = input.before.replace(/\r\n/g, '\n');
  const after = input.after.replace(/\r\n/g, '\n');
  const config = input.config;
  const { touchedRatio, addedRatio } = computeEditRatios(before, after);

  if (config?.enabled === false) {
    return {
      ok: true,
      touchedRatio,
      addedRatio,
      numberMismatches: [],
      entityMismatches: [],
      violations: [],
    };
  }

  const maxTouchedRatio = config?.maxTouchedRatio ?? DEFAULT_MAX_TOUCHED_RATIO;
  const maxAddedRatio = config?.maxAddedRatio ?? DEFAULT_MAX_ADDED_RATIO;
  const enforceNumberConservation = config?.enforceNumberConservation ?? true;
  const protectedEntities = config?.protectedEntities ?? [];

  const violations: string[] = [];
  const numberMismatches: SurgicalPolishTokenMismatch[] = [];
  const entityMismatches: SurgicalPolishEntityMismatch[] = [];

  if (touchedRatio > maxTouchedRatio) {
    violations.push(
      `改动比例 ${touchedRatio} 超出外科修文预算上限 ${maxTouchedRatio}（touchedRatio）。`,
    );
  }
  if (addedRatio > maxAddedRatio) {
    violations.push(`新增比例 ${addedRatio} 超出外科修文预算上限 ${maxAddedRatio}（addedRatio）。`);
  }

  if (enforceNumberConservation) {
    const beforeNums = extractCanonicalNumberCounts(before);
    const afterNums = extractCanonicalNumberCounts(after);
    const allTokens = new Set([...beforeNums.keys(), ...afterNums.keys()]);
    for (const token of [...allTokens].sort()) {
      const bCount = beforeNums.get(token) ?? 0;
      const aCount = afterNums.get(token) ?? 0;
      if (bCount !== aCount) {
        numberMismatches.push({ token, before: bCount, after: aCount });
      }
    }
    if (numberMismatches.length > 0) {
      const summary = numberMismatches
        .slice(0, 5)
        .map((m) => `${m.token}(${m.before}->${m.after})`)
        .join(', ');
      violations.push(`数字守恒校验失败：${summary}。`);
    }
  }

  if (protectedEntities.length > 0) {
    const beforeEntities = countProtectedEntityOccurrences(before, protectedEntities);
    const afterEntities = countProtectedEntityOccurrences(after, protectedEntities);
    for (const [entity, bCount] of beforeEntities.entries()) {
      const aCount = afterEntities.get(entity) ?? 0;
      if (bCount !== aCount) {
        entityMismatches.push({ entity, before: bCount, after: aCount });
      }
    }
    if (entityMismatches.length > 0) {
      const summary = entityMismatches
        .slice(0, 5)
        .map((m) => `${m.entity}(${m.before}->${m.after})`)
        .join(', ');
      violations.push(`受保护实体出现次数不守恒：${summary}。`);
    }
  }

  return {
    ok: violations.length === 0,
    touchedRatio,
    addedRatio,
    numberMismatches,
    entityMismatches,
    violations,
  };
}
