// ── Story 7.2 + Wave 1B：meaning-preservation 护栏 L1 廉价信号层 + 禁词零劣化与 Audit-Rescue 机械守卫 ──
//
// 改后段落 vs 改前段落的**机械结构幅度核对**：lengthRatio（剧变 flag）+ 字符 n-gram Jaccard 相似度
// （改动幅度 hint），以及 Wave 1B 增量机械门禁：
// 1. 禁词零劣化校验（`checkForbiddenTermsNonDegradation`）：核验自动改稿未新引入或放大显式禁用词；
// 2. 过审急救 `Audit-Rescue` 四重机械门禁核心纯函数（`validateAuditRescueRevision`）：
//    强制非锚点区逐字符 0 改动（`outsideAnchorByteDiff === 0`）+ VIP 字数长度比守恒 `[0.85, 1.15]`。
//
// 纯 TS 确定性运算——零 LLM、零 native 依赖。

/** L1 护栏输入（7.1 已有的 artifact，零新 fetch，零 native 依赖）。 */
export interface RevisionGuardL1Input {
  /** 改前段落（revision_intent.scope.anchor.quote，选区原文 = 作者意图活样本）。 */
  beforeText: string;
  /** 改后段落（draft-writer passageText = AI 改后段落）。 */
  afterText: string;
}

/** 选区范围幅度核对（机械，零数据依赖）。 */
export interface RevisionGuardRangeCheck {
  /** 改后长度 / 改前长度比（剧变 = 可疑：改了一段不该改这么多）。before 空 → 1（不 flag）。 */
  lengthRatio: number;
  /**
   * 字符 n-gram（首版 3-gram）Jaccard 相似度（改前→改后结构漂移幅度；越低 = 改动越大）。
   * 纯机械集合运算 |A∩B|/|A∪B|，零词库/native 依赖。before/after 任一空 → 1（不 flag）。
   */
  ngramSimilarity: number;
  /** lengthRatio 超阈 OR ngramSimilarity 过低。仅 L2 聚焦 hint，永不下 verdict。 */
  flagged: boolean;
  /** 诚实说明：flag 原因 / skip 原因（空文本）/ 数值。 */
  note: string;
}

/** L1 护栏 report——选区范围幅度核对（纯 hint，永不下 verdict，零数据依赖）。 */
export interface RevisionGuardL1Report {
  /** 选区范围幅度核对（机械）。 */
  rangeCheck: RevisionGuardRangeCheck;
}

// ── 阈值（绝对软阈，首版；零数据依赖故无 baseline 校准需求）──
export const REVISION_GUARD_L1_THRESHOLDS = {
  /** 改后 < 改前 50% = 剧烈缩短嫌疑（改了一段不该改这么少）。 */
  LENGTH_RATIO_MIN: 0.5,
  /** 改后 > 改前 200% = 剧烈膨胀嫌疑（改了一段不该改这么多）。 */
  LENGTH_RATIO_MAX: 2.0,
  /** 字符 3-gram Jaccard < 0.3 = 改动幅度大（聚焦 hint，非越界判定）。 */
  NGRAM_SIMILARITY: 0.3,
} as const;

/** 字符 n-gram size（首版 3-gram——中文 3 字覆盖多数词素，短文本稳定）。 */
const NGRAM_SIZE = 3;

function charNgramCounts(text: string): Map<string, number> {
  const m = new Map<string, number>();
  if (text.length === 0) return m;
  if (text.length <= NGRAM_SIZE) {
    m.set(text, 1);
    return m;
  }
  for (let i = 0; i <= text.length - NGRAM_SIZE; i += 1) {
    const g = text.slice(i, i + NGRAM_SIZE);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

function ngramJaccard(a: string, b: string): number {
  if (a.length === 0 || b.length === 0) return 1;
  const ca = charNgramCounts(a);
  const cb = charNgramCounts(b);
  let intersection = 0;
  let union = 0;
  for (const [g, count] of ca) {
    const other = cb.get(g) ?? 0;
    intersection += Math.min(count, other);
    union += count;
  }
  for (const [g, count] of cb) {
    const other = ca.get(g) ?? 0;
    if (count > other) union += count - other;
  }
  return union > 0 ? intersection / union : 1;
}

/**
 * 计算 Reader-Audit 护栏 L1 纯代码 report（design §1.1）。
 * 保持既有入参签名与返回结构 100% 向后兼容。
 */
export function computeRevisionGuardL1(args: RevisionGuardL1Input): RevisionGuardL1Report {
  const before = args.beforeText ?? '';
  const after = args.afterText ?? '';
  const beforeLen = before.length;
  const afterLen = after.length;

  if (beforeLen === 0 || afterLen === 0) {
    return {
      rangeCheck: {
        lengthRatio: 1,
        ngramSimilarity: 1,
        flagged: false,
        note: `空文本（before=${beforeLen}字, after=${afterLen}字），L1 不 flag → L2 纯语义判`,
      },
    };
  }

  const lengthRatio = afterLen / beforeLen;
  const ngramSim = ngramJaccard(before, after);
  const lengthFlagged =
    lengthRatio < REVISION_GUARD_L1_THRESHOLDS.LENGTH_RATIO_MIN ||
    lengthRatio > REVISION_GUARD_L1_THRESHOLDS.LENGTH_RATIO_MAX;
  const ngramFlagged = ngramSim < REVISION_GUARD_L1_THRESHOLDS.NGRAM_SIMILARITY;
  const flagged = lengthFlagged || ngramFlagged;

  const reasons: string[] = [];
  if (lengthFlagged) {
    reasons.push(
      `lengthRatio=${lengthRatio.toFixed(3)}（${lengthRatio < REVISION_GUARD_L1_THRESHOLDS.LENGTH_RATIO_MIN ? `缩至 ${Math.round(lengthRatio * 100)}%` : `膨胀至 ${Math.round(lengthRatio * 100)}%`}）`,
    );
  }
  if (ngramFlagged) {
    reasons.push(
      `ngramSim=${ngramSim.toFixed(3)}（<${REVISION_GUARD_L1_THRESHOLDS.NGRAM_SIMILARITY} = 改动幅度大）`,
    );
  }
  const note = flagged
    ? `幅度 hint：${reasons.join('；')}（聚焦 L2，非越界判定）`
    : `lengthRatio=${lengthRatio.toFixed(3)}, ngramSim=${ngramSim.toFixed(3)}（幅度正常，不 flag）`;

  return {
    rangeCheck: {
      lengthRatio,
      ngramSimilarity: ngramSim,
      flagged,
      note,
    },
  };
}

/** 空 L1 report（graceful 降级用——computeRevisionGuardL1 throw 时 caller 兜底）。 */
export function emptyRevisionGuardL1Report(): RevisionGuardL1Report {
  return {
    rangeCheck: {
      lengthRatio: 1,
      ngramSimilarity: 1,
      flagged: false,
      note: 'L1 compute failed → 空 report（降级，L2 纯语义判无幅度 hint）',
    },
  };
}

// ── Wave 1B 增量能力 1：改稿禁词零劣化检查（Forbidden Terms Zero-Degradation）──

export interface ForbiddenTermsCheckInput {
  beforeText: string;
  afterText: string;
  forbiddenTerms: readonly string[];
  /** 可选专名/特许词豁免表（如 asset_cards 角色名/别名/马甲名），遮罩后再统计禁词。 */
  ignoreTerms?: readonly string[];
}

export interface ForbiddenTermDelta {
  term: string;
  beforeCount: number;
  afterCount: number;
  delta: number;
}

export interface ForbiddenTermsCheckResult {
  /** 是否通过禁词零劣化门禁（无任何禁词出现次数上升）。 */
  passed: boolean;
  beforeTotalHits: number;
  afterTotalHits: number;
  /** 改后命中次数比改前增加的劣化禁词明细（passed === true 时恒为空数组）。 */
  degradedTerms: ForbiddenTermDelta[];
  /** 改后命中次数成功下降的优化词明细。 */
  reducedTerms: ForbiddenTermDelta[];
  note: string;
}

function maskIgnoredTerms(text: string, ignoreTerms?: readonly string[]): string {
  if (!text || !ignoreTerms || ignoreTerms.length === 0) return text;
  const uniqueTerms = Array.from(
    new Set(ignoreTerms.map((t) => t.trim()).filter((t) => t.length > 0)),
  ).sort((a, b) => b.length - a.length);

  let masked = text;
  for (const term of uniqueTerms) {
    if (!masked.includes(term)) continue;
    masked = masked.split(term).join('\u0000'.repeat(term.length));
  }
  return masked;
}

function countNonOverlappingOccurrences(text: string, needle: string): number {
  if (!text || !needle) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= text.length - needle.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * 校验改稿前后的禁词零劣化（防止 `revision-optimizer` 越改越油或反向注入八股避词）：
 * - 对每个唯一禁词比较改前与改后非重叠出现次数；
 * - 任一禁词 `afterCount > beforeCount` 即判定为劣化（`passed: false`），并列出具体词与增量。
 */
export function checkForbiddenTermsNonDegradation(
  input: ForbiddenTermsCheckInput,
): ForbiddenTermsCheckResult {
  const beforeMasked = maskIgnoredTerms(input.beforeText ?? '', input.ignoreTerms);
  const afterMasked = maskIgnoredTerms(input.afterText ?? '', input.ignoreTerms);

  const terms = Array.from(
    new Set((input.forbiddenTerms ?? []).map((t) => t.trim()).filter((t) => t.length > 0)),
  );

  if (terms.length === 0) {
    return {
      passed: true,
      beforeTotalHits: 0,
      afterTotalHits: 0,
      degradedTerms: [],
      reducedTerms: [],
      note: '禁词表为空，零劣化校验直接放行',
    };
  }

  let beforeTotalHits = 0;
  let afterTotalHits = 0;
  const degradedTerms: ForbiddenTermDelta[] = [];
  const reducedTerms: ForbiddenTermDelta[] = [];

  for (const term of terms) {
    const beforeCount = countNonOverlappingOccurrences(beforeMasked, term);
    const afterCount = countNonOverlappingOccurrences(afterMasked, term);
    beforeTotalHits += beforeCount;
    afterTotalHits += afterCount;
    const delta = afterCount - beforeCount;
    if (delta > 0) {
      degradedTerms.push({ term, beforeCount, afterCount, delta });
    } else if (delta < 0) {
      reducedTerms.push({ term, beforeCount, afterCount, delta });
    }
  }

  const passed = degradedTerms.length === 0;
  const note = passed
    ? `禁词零劣化通过（before=${beforeTotalHits}, after=${afterTotalHits}）`
    : `禁词劣化拦截：${degradedTerms.map((d) => `「${d.term}」${d.beforeCount}→${d.afterCount}`).join('、')}`;

  return {
    passed,
    beforeTotalHits,
    afterTotalHits,
    degradedTerms,
    reducedTerms,
    note,
  };
}

// ── Wave 1B 增量能力 2：过审急救 Audit-Rescue 非锚点区零改动 + VIP 长度比 [0.85, 1.15] 校验 ──

export const AUDIT_RESCUE_GUARD_THRESHOLDS = {
  VIP_LENGTH_RATIO_MIN: 0.85,
  VIP_LENGTH_RATIO_MAX: 1.15,
} as const;

export interface AuditRescueAnchorSpanPatch {
  /** 原文锚点起始偏移（0-based UTF-16 index，含）。 */
  startOffset: number;
  /** 原文锚点结束偏移（0-based UTF-16 index，不含）。 */
  endOffset: number;
  /** 该锚点替换后的文本（可选；提供时可执行逐段确定性拼接比对）。 */
  replacementText?: string;
}

export interface AuditRescueGuardInput {
  /** 修改前原文。 */
  beforeText: string;
  /** 修改后文本。 */
  afterText: string;
  /** 允许修改的风险锚点区间列表；未提供时视整段 `[0, beforeText.length]` 为单锚点。 */
  anchors?: readonly AuditRescueAnchorSpanPatch[];
  /** 是否开启保 VIP 字数长度比门禁（默认 true，要求替换长度比在 `[0.85, 1.15]`）。 */
  preserveWordCount?: boolean;
  /** 可选章节 VIP 计费字数档位底线（如原章 >= 3000 字时改后不得跌破 3000 字）。 */
  vipWordCountFloor?: number;
  /** 自定义长度比上下限（默认 `[0.85, 1.15]`）。 */
  lengthRatioBounds?: readonly [number, number];
}

export interface AuditRescueGuardReport {
  passed: boolean;
  /** 非锚点区是否逐字符零改动。 */
  outsideAnchorZeroDiff: boolean;
  /** 非锚点区差异字节数（UTF-8 字节计数；零改动时恒为 0）。 */
  outsideAnchorByteDiff: number;
  /** 替换长度比是否落在允许区间（默认 `[0.85, 1.15]`）。 */
  vipLengthRatioPassed: boolean;
  /** 全部锚点总替换后字数 / 总替换前字数（码点计）。 */
  anchorLengthRatio: number;
  /** 每个锚点各自的长度比。 */
  perAnchorLengthRatios: number[];
  /** 整章改后字数 / 改前字数。 */
  chapterLengthRatio: number;
  /** 是否守住可选 VIP 计费档位底线。 */
  vipFloorPassed: boolean;
  violations: string[];
  note: string;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function stringDiffUtf8Bytes(expected: string, actual: string): number {
  if (expected === actual) return 0;
  let prefix = 0;
  const minLen = Math.min(expected.length, actual.length);
  while (prefix < minLen && expected.charCodeAt(prefix) === actual.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    expected.charCodeAt(expected.length - 1 - suffix) ===
      actual.charCodeAt(actual.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  const expMid = expected.slice(prefix, expected.length - suffix);
  const actMid = actual.slice(prefix, actual.length - suffix);
  return Math.max(utf8ByteLength(expMid), utf8ByteLength(actMid), 1);
}

function codePointCount(text: string): number {
  return Array.from(text).length;
}

/**
 * 校验过审急救（`Audit-Rescue`）修订补丁的机械硬门禁：
 * 1. 非锚点区零改动铁律：锚点区间之外的所有字符逐字节锁死（`outsideAnchorByteDiff === 0`）；
 * 2. VIP 长度比守恒门禁：开启 `preserveWordCount`（默认开启）时，锚点替换长度比必须保持在 `[0.85, 1.15]`；
 * 3. 可选章节计费档位保护：若指定 `vipWordCountFloor` 且原文不低于该线，改后总字数不得跌破该线。
 */
export function validateAuditRescueRevision(input: AuditRescueGuardInput): AuditRescueGuardReport {
  const before = input.beforeText ?? '';
  const after = input.afterText ?? '';
  const preserveWordCount = input.preserveWordCount ?? true;
  const [minRatio, maxRatio] = input.lengthRatioBounds ?? [
    AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MIN,
    AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MAX,
  ];

  const violations: string[] = [];
  const beforeTotalChars = codePointCount(before);
  const afterTotalChars = codePointCount(after);
  const chapterLengthRatio = beforeTotalChars > 0 ? afterTotalChars / beforeTotalChars : 1;

  const rawAnchors: readonly AuditRescueAnchorSpanPatch[] =
    input.anchors === undefined
      ? [{ startOffset: 0, endOffset: before.length, replacementText: after }]
      : input.anchors;

  // 若 anchors 为空数组，意味着全章不允许任何改动
  if (rawAnchors.length === 0) {
    const byteDiff = stringDiffUtf8Bytes(before, after);
    const unchanged = byteDiff === 0;
    if (!unchanged) {
      violations.push(`未指定任何风险锚点，但全文发生了 ${byteDiff} 字节改动`);
    }
    return {
      passed: unchanged,
      outsideAnchorZeroDiff: unchanged,
      outsideAnchorByteDiff: byteDiff,
      vipLengthRatioPassed: true,
      anchorLengthRatio: 1,
      perAnchorLengthRatios: [],
      chapterLengthRatio,
      vipFloorPassed: true,
      violations,
      note: unchanged ? '零锚点且全文零改动，校验通过' : violations.join('；'),
    };
  }

  // 排序并校验锚点合法性与非重叠性
  const sortedAnchors = [...rawAnchors].sort((a, b) => a.startOffset - b.startOffset);
  let cursor = 0;
  for (const anchor of sortedAnchors) {
    if (
      !Number.isInteger(anchor.startOffset) ||
      !Number.isInteger(anchor.endOffset) ||
      anchor.startOffset < cursor ||
      anchor.endOffset <= anchor.startOffset ||
      anchor.endOffset > before.length
    ) {
      violations.push(
        `非法或重叠锚点区间 [${anchor.startOffset}, ${anchor.endOffset})（原文长度 ${before.length}）`,
      );
      return {
        passed: false,
        outsideAnchorZeroDiff: false,
        outsideAnchorByteDiff: Math.max(1, stringDiffUtf8Bytes(before, after)),
        vipLengthRatioPassed: false,
        anchorLengthRatio: 0,
        perAnchorLengthRatios: [],
        chapterLengthRatio,
        vipFloorPassed: false,
        violations,
        note: violations.join('；'),
      };
    }
    cursor = anchor.endOffset;
  }

  // 提取原文中所有锚点之外的不可变区间 seg_0 .. seg_k
  const outsideSegments: string[] = [];
  let prevEnd = 0;
  for (const anchor of sortedAnchors) {
    outsideSegments.push(before.slice(prevEnd, anchor.startOffset));
    prevEnd = anchor.endOffset;
  }
  outsideSegments.push(before.slice(prevEnd));

  let outsideAnchorByteDiff = 0;
  const extractedReplacements: string[] = [];
  const allHaveExplicitReplacement = sortedAnchors.every(
    (a) => typeof a.replacementText === 'string',
  );

  if (allHaveExplicitReplacement) {
    let expectedAfter = outsideSegments[0] ?? '';
    for (let i = 0; i < sortedAnchors.length; i += 1) {
      const rep = sortedAnchors[i]!.replacementText as string;
      extractedReplacements.push(rep);
      expectedAfter += rep + (outsideSegments[i + 1] ?? '');
    }
    outsideAnchorByteDiff = stringDiffUtf8Bytes(expectedAfter, after);
  } else {
    // 未显式传 replacementText 时，在 after 中严格锚定首尾与中间不可变段推导每个锚点替换片
    const firstSeg = outsideSegments[0] ?? '';
    const lastSeg = outsideSegments[outsideSegments.length - 1] ?? '';
    if (
      !after.startsWith(firstSeg) ||
      !after.endsWith(lastSeg) ||
      after.length < firstSeg.length + lastSeg.length
    ) {
      const actualPrefix = after.slice(0, firstSeg.length);
      const actualSuffix =
        lastSeg.length > 0 ? after.slice(Math.max(0, after.length - lastSeg.length)) : '';
      outsideAnchorByteDiff =
        stringDiffUtf8Bytes(firstSeg, actualPrefix) + stringDiffUtf8Bytes(lastSeg, actualSuffix);
      if (outsideAnchorByteDiff === 0) outsideAnchorByteDiff = 1;
    } else {
      let searchPos = firstSeg.length;
      const bodyEnd = after.length - lastSeg.length;
      for (let i = 0; i < sortedAnchors.length; i += 1) {
        if (i === sortedAnchors.length - 1) {
          extractedReplacements.push(after.slice(searchPos, bodyEnd));
        } else {
          const nextImmutable = outsideSegments[i + 1] ?? '';
          if (nextImmutable.length === 0) {
            extractedReplacements.push('');
          } else {
            const foundIdx = after.indexOf(nextImmutable, searchPos);
            if (foundIdx === -1 || foundIdx > bodyEnd - nextImmutable.length) {
              outsideAnchorByteDiff += utf8ByteLength(nextImmutable);
              break;
            }
            extractedReplacements.push(after.slice(searchPos, foundIdx));
            searchPos = foundIdx + nextImmutable.length;
          }
        }
      }
    }
  }

  const outsideAnchorZeroDiff = outsideAnchorByteDiff === 0;
  if (!outsideAnchorZeroDiff) {
    violations.push(`非锚点安全区发生越界篡改（outsideAnchorByteDiff=${outsideAnchorByteDiff}）`);
  }

  // 计算逐锚点与整体锚点长度比
  let beforeAnchorCharsTotal = 0;
  let afterAnchorCharsTotal = 0;
  const perAnchorLengthRatios: number[] = [];

  for (let i = 0; i < sortedAnchors.length; i += 1) {
    const anchor = sortedAnchors[i]!;
    const origSlice = before.slice(anchor.startOffset, anchor.endOffset);
    const repSlice = extractedReplacements[i] ?? anchor.replacementText ?? '';
    const origLen = codePointCount(origSlice);
    const repLen = codePointCount(repSlice);
    beforeAnchorCharsTotal += origLen;
    afterAnchorCharsTotal += repLen;
    const ratio = origLen > 0 ? repLen / origLen : 1;
    perAnchorLengthRatios.push(ratio);

    if (preserveWordCount && origLen > 0 && (ratio < minRatio || ratio > maxRatio)) {
      violations.push(
        `锚点 #${i + 1} 长度比 ${ratio.toFixed(3)} 超出允许范围 [${minRatio}, ${maxRatio}]（${origLen}字 → ${repLen}字）`,
      );
    }
  }

  const anchorLengthRatio =
    beforeAnchorCharsTotal > 0 ? afterAnchorCharsTotal / beforeAnchorCharsTotal : 1;

  const vipLengthRatioPassed =
    !preserveWordCount ||
    (perAnchorLengthRatios.every((r) => r >= minRatio && r <= maxRatio) &&
      anchorLengthRatio >= minRatio &&
      anchorLengthRatio <= maxRatio);

  let vipFloorPassed = true;
  if (
    preserveWordCount &&
    typeof input.vipWordCountFloor === 'number' &&
    input.vipWordCountFloor > 0 &&
    beforeTotalChars >= input.vipWordCountFloor &&
    afterTotalChars < input.vipWordCountFloor
  ) {
    vipFloorPassed = false;
    violations.push(
      `改后整章字数（${afterTotalChars}）跌破原章 VIP 计费档位底线（${input.vipWordCountFloor}）`,
    );
  }

  const passed =
    outsideAnchorZeroDiff && vipLengthRatioPassed && vipFloorPassed && violations.length === 0;
  const note = passed
    ? `Audit-Rescue 机械门禁通过：非锚点区 0 改动，anchorLengthRatio=${anchorLengthRatio.toFixed(3)}`
    : `Audit-Rescue 机械门禁拦截：${violations.join('；')}`;

  return {
    passed,
    outsideAnchorZeroDiff,
    outsideAnchorByteDiff,
    vipLengthRatioPassed,
    anchorLengthRatio,
    perAnchorLengthRatios,
    chapterLengthRatio,
    vipFloorPassed,
    violations,
    note,
  };
}
