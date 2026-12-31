export const EM_DASH_REGEX = /——|--|—/;
export const COLON_REGEX = /[：:]/;
const CHAPTER_PREFIX_STRIP_REGEX =
  /^第\s*[零一二三四五六七八九十百千万0-9.]+\s*[章节回幕]\s*[：:·\s-]*/u;
export const ABSTRACT_ONLY_TITLES = new Set([
  '命运',
  '抉择',
  '危机',
  '真相',
  '觉醒',
  '风暴',
  '暗流',
  '转折',
  '宿命',
  '降临',
  '对决',
  '秘密',
  '开始',
  '终结',
  '迷雾',
  '深渊',
]);
export const SPOILER_KEYWORDS_REGEX =
  /(?:真相大白|凶手就是|最终惨死|彻底覆灭|大结局揭晓|同归于尽)/u;

export function codePointLen(text: string): number {
  return Array.from(text).length;
}

export function stripOrdinalPrefixFromTitle(rawTitle: string): string {
  return rawTitle.trim().replace(CHAPTER_PREFIX_STRIP_REGEX, '').trim();
}

export type StructuralTitleShape =
  | 'em_dash_bilingual'
  | 'em_dash_pair'
  | 'colon_subtitle'
  | 'question_hook'
  | 'ordinal_object'
  | 'conjunction_pair'
  | 'possessive_de'
  | 'numeric_anchor'
  | 'compact_phrase';

const ORDINAL_OBJECT_REGEX = /第[零一二三四五六七八九十百千万0-9]+[枚颗把道声件张封页盏次]/u;
const SPOKEN_CLAUSE_START_REGEX =
  /^(?:我|你|他|她|它|我们|你们|他们|关于|把|给|和|在|从|为|让|别|谁|怎么|为什么|总而言之|先让|原来|难道|不就是)/u;
const CONVERSATIONAL_PUNCT_REGEX = /[？?！!，,（(）)「」『』“”"]/u;

export function classifyTitleShape(title: string): StructuralTitleShape {
  if (EM_DASH_REGEX.test(title) && /[A-Za-z]{2,}/.test(title)) {
    return 'em_dash_bilingual';
  }
  if (EM_DASH_REGEX.test(title)) {
    return 'em_dash_pair';
  }
  if (COLON_REGEX.test(title)) {
    return 'colon_subtitle';
  }
  if (/(?:[？?][！!]*|[！!]+[？?])$/.test(title)) {
    return 'question_hook';
  }
  if (ORDINAL_OBJECT_REGEX.test(title)) {
    return 'ordinal_object';
  }
  if (/^.{1,6}[与和及同].{1,6}$/u.test(title)) {
    return 'conjunction_pair';
  }
  if (/^[^，,。！？!?（）()]{2,}的[^，,。！？!?（）()]{2,}$/u.test(title)) {
    return 'possessive_de';
  }
  if (/[0-9零一二三四五六七八九十百千万]+/u.test(title)) {
    return 'numeric_anchor';
  }
  return 'compact_phrase';
}

/**
 * 识别 AI 高频「[地点]+[时段]+[数字]+[冷僻物]」过长偏正名词拼盘（如《罐头厂清晨的六百美元糖蜜账》），
 * 同时严格放行口语问句、人称短句、带标点吐槽句与正常 2–9 字偏正短题。
 */
export function isOverstuffedPossessivePlatter(title: string): boolean {
  const len = codePointLen(title);
  if (len < 9) return false;
  if (
    CONVERSATIONAL_PUNCT_REGEX.test(title) ||
    EM_DASH_REGEX.test(title) ||
    COLON_REGEX.test(title)
  ) {
    return false;
  }
  if (SPOKEN_CLAUSE_START_REGEX.test(title)) return false;
  const parts = title.split('的');
  if (parts.length < 2) return false;
  // 含多个「的」的无标点长偏正名词串
  if (parts.length >= 3 && len >= 9) return true;
  const left = parts[0] ?? '';
  const right = parts[1] ?? '';
  const leftLen = codePointLen(left);
  const rightLen = codePointLen(right);
  // 两端都偏长的无标点名词拼盘（如 5+1+7=13 字的「罐头厂清晨的六百美元糖蜜账」）
  if (len >= 10 && leftLen >= 4 && rightLen >= 4) {
    return true;
  }
  // 9 字偏正拼盘同时叠加时段词与数字/量词堆叠
  const hasTimeToken = /(?:清晨|凌晨|午夜|黄昏|雨夜|黎明|暮色|深夜|傍晚)/u.test(left);
  const hasNumberToken = /[0-9零一二三四五六七八九十百千万两]+/u.test(right);
  return len >= 9 && leftLen >= 4 && rightLen >= 4 && (hasTimeToken || hasNumberToken);
}

export function extractFixedShellCoreTokens(title: string): string[] {
  const parts = title
    .split(/——|--|—|[：:]/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const tokens: string[] = [];
  for (const part of parts) {
    if (/[A-Za-z]{2,}/.test(part)) {
      const words = part
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'from', 'with', 'into'].includes(w));
      tokens.push(...words);
    } else {
      const cleaned = part.replace(/[^\p{Script=Han}0-9]/gu, '');
      if (cleaned.length >= 2) {
        tokens.push(cleaned);
      }
    }
  }
  return tokens;
}
