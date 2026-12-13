import { computeMaskedRanges, isMasked, mergeRanges } from './vendor/llmlint/src/markdown-mask';
import { computeIgnoreTermRanges, splitScanLines } from './vendor/llmlint/src/scan-context';
import type {
  ActiveRuleRecord,
  MaskedRange,
  ScanContext,
  ScanLine,
} from './vendor/llmlint/src/types';

// ── 零侵入三层掩码扫描上下文与默认叙述层 scope 包装（Slice P1 §6.2.2）──
//
// 修复 vendored llmlint 在网文正文中的三项核心退化（不改 vendor/llmlint 任何一字节）：
// 1. 默认叙述层 scope 注入：上游 builtin/default 绝大部分修辞/套话规则未写 `scope`（默认 `layer: 'all'`），
//    导致鲜活人物对话与心声口癖被误判为叙述八股；本层在内存中将非机械类全域规则包装为 `layer: 'narrative'`。
// 2. 引号对话掩码抗退化加固：
//    - 修复上游逐行栈顶严格相等导致的「内嵌漏闭单引号/括号拖垮外层“……”整段对白遮罩」退化（祖先回溯弹出）；
//    - 补齐同段配对英文直双引号 `"..."` 对白识别；
//    - 补齐有限跨行对白（≤3 行软换行闭合，以及连续自然段首开引号续说惯例），同时严防单处漏闭引号吞噬后文。
// 3. 独立人物内心独白（Inner Monologue）掩码层：
//    - 独立识别 `『……』`、对白外独立单弯引号 `‘……’`、心声书名尖括/方括 `〈……〉` / `〖……〗` / `【……】`、
//      Markdown 单星号斜体心声 `*……*`、显式心声标签 `<thought>…</thought>`、
//      冒号引导直接心声（`心想：……` / `暗道：……`）及带心理语气特征的括号独白 `（……）`。
// 4. 严格等长 UTF-16 占位视图：所有非换行码元 1:1 替换为 `'。'`（U+3002，单 UTF-16 码元），
//    确保 scanner.ts 的 `locatePosition(content, ...)` 产出的 1-based Unicode 码点行列零偏移（含 Emoji 代理对）。

/** 口语对白成对引号（归入 dialogueRanges）。 */
const DIALOGUE_QUOTE_PAIRS: Record<string, string> = {
  '\u201c': '\u201d', // “ ”
  '「': '」',
};
const DIALOGUE_CLOSERS = new Set(Object.values(DIALOGUE_QUOTE_PAIRS));

/** 心声/系统面板/传音成对括号（归入 innerMonologueRanges）。 */
const MONOLOGUE_BRACKET_PAIRS: Record<string, string> = {
  '『': '』',
  '〈': '〉',
  '〖': '〗',
  '【': '】',
  '\u2018': '\u2019', // ‘ ’（对白外独立出现时作为心声独白；对白内出现时由外层 dialogue 覆盖）
};
const MONOLOGUE_CLOSERS = new Set(Object.values(MONOLOGUE_BRACKET_PAIRS));

const ALL_DIRECTIONAL_PAIRS: Record<string, string> = {
  ...DIALOGUE_QUOTE_PAIRS,
  ...MONOLOGUE_BRACKET_PAIRS,
};
const ALL_DIRECTIONAL_CLOSERS = new Set([...DIALOGUE_CLOSERS, ...MONOLOGUE_CLOSERS]);

/** 跨行未闭合引号的最大安全回溯行数（防漏写闭引号吞掉整章后半段）。 */
const MAX_CROSS_LINE_QUOTE_SPAN = 3;

/** 必须保持全文全域（`layer: 'all'`）的机械/泄漏类命名空间（哪怕在引号内出现也是真问题或需机械清理）。 */
const KEEP_ALL_LAYER_NAMESPACES = new Set<string>([
  'mechanical.zero-width',
  'mechanical.placeholder',
  'mechanical.chatbot-artifact',
  'mechanical.homoglyph',
  'punctuation.dedup',
]);

/** 冒号引导的直接内心独白前缀（仅遮罩冒号后的当句心声内容）。 */
const COLON_THOUGHT_REGEX =
  /(?:心想|暗想|暗道|心道|腹诽(?:道)?|暗忖|心下暗忖|暗自思忖|心里(?:想|暗骂|暗道|嘀咕|吐槽|呐喊)|在心(?:里|底|中)(?:默念|暗骂|暗道|吐槽|呐喊|盘算))[：:]\s*([^。！？\r\n]+[。！？…~～]?)/g;

/** 括号内人物直接心声特征（区分客观叙述补充说明与角色内心吐槽/独白）。 */
const PAREN_THOUGHT_REGEX = /[（(]([^）)\r\n]{2,140})[）)]/g;
const PAREN_THOUGHT_CUE_REGEX =
  /[？！…~～]|(?:心想|暗道|真是|难道|该死|怎么会|不对|果然|总算|完了|糟了|这家伙|这人|这女人|这男人|偏偏|明明|见鬼|疯了|要命|我(?:怎么|得|要|可|不|真|偏|倒|非))/;

/** Markdown 单星号斜体心声（排除 `**加粗**` 与数学乘号，要求内含至少 2 个汉字）。 */
const ITALIC_THOUGHT_REGEX =
  /(?<!\*)\*(?!\s|\*)([^*\r\n]*[\u4e00-\u9fff]{2,}[^*\r\n]*)(?<!\s|\*)\*(?!\*)/g;

/** 显式结构化心声标签（如 `<thought>...</thought>`）。 */
const XML_THOUGHT_TAG_REGEX = /<(thought|inner|monologue)\b[^>]*>[\s\S]*?<\/\1>/gi;

export interface ThreeLayerRanges {
  /** 口语对白区间（“…”、「…」、"…" 及连续段首开引号对白），半开 UTF-16 偏移 */
  dialogueRanges: MaskedRange[];
  /** 独立人物内心独白区间（『…』、对白外‘…’、〈…〉、【…】、心想：…、斜体心声等），半开 UTF-16 偏移 */
  innerMonologueRanges: MaskedRange[];
  /** 对白 ∪ 心声合并后的总保护区间（用于构建 narrative 等长占位视图） */
  protectedRanges: MaskedRange[];
}

export interface ThreeLayerScanContext extends ScanContext {
  dialogueRanges: MaskedRange[];
  innerMonologueRanges: MaskedRange[];
  threeLayers: {
    narrative: string;
    dialogue: string;
    innerMonologue: string;
  };
}

function overlapsAny(start: number, end: number, ranges: readonly MaskedRange[]): boolean {
  for (const [rStart, rEnd] of ranges) {
    if (rEnd <= start) continue;
    return rStart < end;
  }
  return false;
}

function subtractRanges(
  targetRanges: readonly MaskedRange[],
  cutRanges: readonly MaskedRange[],
): MaskedRange[] {
  if (targetRanges.length === 0 || cutRanges.length === 0) {
    return [...targetRanges];
  }
  const result: MaskedRange[] = [];
  for (const [start, end] of targetRanges) {
    let cursor = start;
    for (const [cutStart, cutEnd] of cutRanges) {
      if (cutEnd <= cursor) continue;
      if (cutStart >= end) break;
      if (cutStart > cursor) {
        result.push([cursor, Math.min(cutStart, end)]);
      }
      cursor = Math.max(cursor, Math.min(cutEnd, end));
      if (cursor >= end) break;
    }
    if (cursor < end) {
      result.push([cursor, end]);
    }
  }
  return mergeRanges(result);
}

/** 等长占位视图构造（与 vendor scan-context.ts 保持完全一致的 UTF-16 等长语义）。 */
export function buildEqualLengthLayerView(
  content: string,
  ranges: readonly MaskedRange[],
  mask: 'inside' | 'outside',
): string {
  if (ranges.length === 0) {
    return mask === 'inside' ? content : content.replace(/[^\n\r]/g, '。');
  }
  let result = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    const outside = content.slice(cursor, start);
    const inside = content.slice(start, end);
    result += mask === 'inside' ? outside : outside.replace(/[^\n\r]/g, '。');
    result += mask === 'inside' ? inside.replace(/[^\n\r]/g, '。') : inside;
    cursor = end;
  }
  const tail = content.slice(cursor);
  result += mask === 'inside' ? tail : tail.replace(/[^\n\r]/g, '。');
  return result;
}

type OpenDelimiter = {
  opener: string;
  closer: string;
  index: number;
  kind: 'dialogue' | 'monologue';
};

/**
 * 计算三层掩码区间（口语对白层 + 独立人物内心独白层）。
 */
export function computeThreeLayerRanges(
  content: string,
  lines: readonly ScanLine[] = splitScanLines(content),
  maskedRanges: readonly MaskedRange[] = [],
): ThreeLayerRanges {
  const rawDialogue: MaskedRange[] = [];
  const rawMonologue: MaskedRange[] = [];
  const unclosedByLine: Array<{ lineIndex: number; entry: OpenDelimiter }> = [];

  // 第一遍：逐行方向性引号/心声括号配对（带祖先回溯弹出，修复内层漏闭符号导致外层对白退化）
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    const stack: OpenDelimiter[] = [];

    for (let offset = 0; offset < line.text.length; offset++) {
      const char = line.text[offset]!;
      const absolute = line.start + offset;

      if (!(char in ALL_DIRECTIONAL_PAIRS) && !ALL_DIRECTIONAL_CLOSERS.has(char)) {
        continue;
      }
      if (maskedRanges.length > 0 && isMasked(absolute, maskedRanges as MaskedRange[])) {
        continue;
      }

      const closer = ALL_DIRECTIONAL_PAIRS[char];
      if (closer !== undefined) {
        const kind: 'dialogue' | 'monologue' =
          char in DIALOGUE_QUOTE_PAIRS ? 'dialogue' : 'monologue';
        stack.push({ opener: char, closer, index: absolute, kind });
        continue;
      }

      // 从栈顶向下查找最近匹配的开符号（内层若有孤立未闭合符号，自动丢弃内层孤立项，保护外层成对区间）
      let matchPos = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]!.closer === char) {
          matchPos = s;
          break;
        }
      }
      if (matchPos !== -1) {
        const matched = stack[matchPos]!;
        stack.length = matchPos;
        const span: MaskedRange = [matched.index, absolute + 1];
        if (matched.kind === 'dialogue') {
          rawDialogue.push(span);
        } else {
          rawMonologue.push(span);
        }
      }
    }

    // 记录行末未闭合的最外层开符号，供受限跨行恢复判定
    if (stack.length > 0 && !line.structural) {
      unclosedByLine.push({ lineIndex, entry: stack[0]! });
    }
  }

  // 第二遍：受限跨行对白 / 心声恢复（≤3 行软换行闭合 + 多段连说段首开引号惯例）
  const preliminaryMerged = mergeRanges([...rawDialogue, ...rawMonologue]);
  for (const { lineIndex, entry } of unclosedByLine) {
    if (overlapsAny(entry.index, entry.index + 1, preliminaryMerged)) {
      continue;
    }
    const startLine = lines[lineIndex]!;
    let resolved = false;
    let nonEmptyLookahead = 0;

    for (
      let nextIdx = lineIndex + 1;
      nextIdx < lines.length && nonEmptyLookahead < MAX_CROSS_LINE_QUOTE_SPAN;
      nextIdx++
    ) {
      const nextLine = lines[nextIdx]!;
      if (nextLine.structural) {
        break;
      }
      if (nextLine.text.trim().length === 0) {
        continue;
      }
      nonEmptyLookahead++;

      // 惯例 A：上一自然段由段首开引号起头但段尾不加闭引号，下一自然段紧接着由同款开引号续说同一角色台词
      if (
        entry.kind === 'dialogue' &&
        nonEmptyLookahead === 1 &&
        /^\s*[“「]/.test(startLine.text) &&
        nextLine.text.trimStart().startsWith(entry.opener)
      ) {
        rawDialogue.push([entry.index, startLine.start + startLine.text.length]);
        resolved = true;
        break;
      }

      // 惯例 B：在 ≤3 个非空行内先遇到对应闭符号（期间未重开同类开符号）
      let foundCloseOffset = -1;
      let hitAnotherSameOpener = false;
      for (let offset = 0; offset < nextLine.text.length; offset++) {
        const ch = nextLine.text[offset]!;
        const abs = nextLine.start + offset;
        if (maskedRanges.length > 0 && isMasked(abs, maskedRanges as MaskedRange[])) {
          continue;
        }
        if (ch === entry.opener) {
          hitAnotherSameOpener = true;
          break;
        }
        if (ch === entry.closer) {
          foundCloseOffset = abs;
          break;
        }
      }

      if (foundCloseOffset !== -1) {
        const span: MaskedRange = [entry.index, foundCloseOffset + 1];
        if (entry.kind === 'dialogue') {
          rawDialogue.push(span);
        } else {
          rawMonologue.push(span);
        }
        resolved = true;
        break;
      }
      if (hitAnotherSameOpener) {
        break;
      }
    }
    void resolved;
  }

  // 第三遍：补齐单行成对 ASCII 直双引号 `"..."` 对白（排除已归入方向性引号与 Markdown 遮罩的区域）
  const directionalMerged = mergeRanges([...rawDialogue, ...rawMonologue]);
  for (const line of lines) {
    if (line.structural || !line.text.includes('"')) {
      continue;
    }
    let openQuoteAbs = -1;
    for (let offset = 0; offset < line.text.length; offset++) {
      if (line.text[offset] !== '"') continue;
      const abs = line.start + offset;
      if (
        (maskedRanges.length > 0 && isMasked(abs, maskedRanges as MaskedRange[])) ||
        overlapsAny(abs, abs + 1, directionalMerged)
      ) {
        continue;
      }
      if (openQuoteAbs === -1) {
        openQuoteAbs = abs;
      } else {
        const inner = content.slice(openQuoteAbs + 1, abs);
        if (inner.trim().length > 0) {
          rawDialogue.push([openQuoteAbs, abs + 1]);
        }
        openQuoteAbs = -1;
      }
    }
  }

  const dialogueRanges = mergeRanges(rawDialogue);

  // 第四遍：补充非括号式人物内心独白（显式心声标签、斜体心声、冒号引导心声、带心理语气词括号独白）
  XML_THOUGHT_TAG_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = XML_THOUGHT_TAG_REGEX.exec(content)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (maskedRanges.length === 0 || !isMasked(start, maskedRanges as MaskedRange[])) {
      rawMonologue.push([start, end]);
    }
  }

  ITALIC_THOUGHT_REGEX.lastIndex = 0;
  while ((match = ITALIC_THOUGHT_REGEX.exec(content)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (
      (maskedRanges.length === 0 || !isMasked(start, maskedRanges as MaskedRange[])) &&
      !overlapsAny(start, end, dialogueRanges)
    ) {
      rawMonologue.push([start, end]);
    }
  }

  COLON_THOUGHT_REGEX.lastIndex = 0;
  while ((match = COLON_THOUGHT_REGEX.exec(content)) !== null) {
    const thoughtBody = match[1];
    if (!thoughtBody) continue;
    const bodyStart = match.index + match[0].length - thoughtBody.length;
    const bodyEnd = match.index + match[0].length;
    if (
      (maskedRanges.length === 0 || !isMasked(bodyStart, maskedRanges as MaskedRange[])) &&
      !overlapsAny(bodyStart, bodyEnd, dialogueRanges)
    ) {
      rawMonologue.push([bodyStart, bodyEnd]);
    }
  }

  PAREN_THOUGHT_REGEX.lastIndex = 0;
  while ((match = PAREN_THOUGHT_REGEX.exec(content)) !== null) {
    const inner = match[1] ?? '';
    const start = match.index;
    const end = start + match[0].length;
    if (
      PAREN_THOUGHT_CUE_REGEX.test(inner) &&
      (maskedRanges.length === 0 || !isMasked(start, maskedRanges as MaskedRange[])) &&
      !overlapsAny(start, end, dialogueRanges)
    ) {
      rawMonologue.push([start, end]);
    }
  }

  // 对白内嵌套的单引号等归属口语对白层，外层独立心声归入 innerMonologueRanges
  const innerMonologueRanges = subtractRanges(mergeRanges(rawMonologue), dialogueRanges);
  const protectedRanges = mergeRanges([...dialogueRanges, ...innerMonologueRanges]);

  return {
    dialogueRanges,
    innerMonologueRanges,
    protectedRanges,
  };
}

/**
 * 构建带三层独立视图（叙述层 / 口语对白层 / 人物内心独白层）的 `ScanContext`。
 * 与 vendored `scanWithContext` / `scanHandlerRules` / `scanDensity` 100% 兼容且零码点偏移。
 */
export function prepareThreeLayerScanContext(
  content: string,
  options: {
    maskedRanges?: MaskedRange[];
    ignoreTerms?: string[];
  } = {},
): ThreeLayerScanContext {
  const maskedRanges = options.maskedRanges ?? computeMaskedRanges(content);
  const lines = splitScanLines(content);
  const { dialogueRanges, innerMonologueRanges, protectedRanges } = computeThreeLayerRanges(
    content,
    lines,
    maskedRanges,
  );
  const ignoreRanges = computeIgnoreTermRanges(content, options.ignoreTerms ?? []);

  const narrativeView = buildEqualLengthLayerView(content, protectedRanges, 'inside');
  const quotedUnionView = buildEqualLengthLayerView(content, protectedRanges, 'outside');
  const dialogueView = buildEqualLengthLayerView(content, dialogueRanges, 'outside');
  const innerMonologueView = buildEqualLengthLayerView(content, innerMonologueRanges, 'outside');

  return {
    content,
    layers: {
      all: content,
      narrative: narrativeView,
      quoted: quotedUnionView,
    },
    maskedRanges,
    ignoreRanges,
    quotedRanges: protectedRanges,
    lines,
    dialogueRanges,
    innerMonologueRanges,
    threeLayers: {
      narrative: narrativeView,
      dialogue: dialogueView,
      innerMonologue: innerMonologueView,
    },
  };
}

/**
 * 在内存中将未显式声明非全域 `scope` 的叙述修辞规则默认包装为 `scope: { layer: 'narrative' }`。
 * 保留 `fixability === 'auto'` 及 `mechanical.*` / `punctuation.dedup` 机械规则的 `layer: 'all'`。
 */
export function wrapRulesWithNarrativeDefaultScope<T extends ActiveRuleRecord>(
  rules: readonly T[],
): T[] {
  return rules.map((rule) => {
    if (
      rule.scope.layer !== 'all' ||
      rule.fixability === 'auto' ||
      KEEP_ALL_LAYER_NAMESPACES.has(rule.namespace)
    ) {
      return rule;
    }
    return {
      ...rule,
      fixability: 'manual',
      scope: {
        ...rule.scope,
        layer: 'narrative',
      },
    };
  });
}
