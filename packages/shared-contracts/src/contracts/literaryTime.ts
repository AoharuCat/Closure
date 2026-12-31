import { z } from 'zod';
import { sceneTimePlanRefSchema } from './narrative-time/scene-plan';

/**
 * Three-tier progressive literary chronology contract (JSON-safe, zero bigint):
 * - Tier 1: relative anchor / day offset + time-of-day rank
 * - Tier 2: fuzzy era / season expression
 * - Tier 3: exact calendar binding via `timePlanRef`
 */
export const literaryTimeTierSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type LiteraryTimeTier = z.infer<typeof literaryTimeTierSchema>;

export const literaryTimeSpecSchema = z.object({
  tier: literaryTimeTierSchema,
  anchorEvent: z.string().min(1).optional(),
  anchorSceneId: z.string().min(1).optional(),
  dayOffset: z.number().finite().optional(),
  timeOfDay: z.string().min(1).optional(),
  timeOfDayRank: z.number().int().min(0).max(99).optional(),
  eraLabel: z.string().min(1).optional(),
  fuzzyLabel: z.string().min(1).optional(),
  timePlanRef: sceneTimePlanRefSchema.optional(),
  rawLabel: z.string(),
  orderKey: z.number().finite(),
  lockedByAuthor: z.boolean().optional(),
});
export type LiteraryTimeSpec = z.infer<typeof literaryTimeSpecSchema>;

export interface LiteraryTimeParseContext {
  readonly prevDayOffset?: number;
  readonly fallbackOrder?: number;
}

export interface SceneLiteraryTimeInput {
  readonly literaryTime?: LiteraryTimeSpec | null;
  readonly timePlanRef?: z.infer<typeof sceneTimePlanRefSchema> | null;
  readonly storyTimeLabel?: string | null;
  readonly storyTime?: number | null;
}

const DAY_STRIDE = 100;

/** Ordered tuple table: [token, canonicalLabel, rank 0..99]. */
const TIME_OF_DAY_TUPLES: ReadonlyArray<readonly [string, string, number]> = [
  ['凌晨', '凌晨', 8],
  ['拂晓', '拂晓', 12],
  ['破晓', '破晓', 13],
  ['黎明', '黎明', 14],
  ['寅时', '寅时', 11],
  ['卯时', '卯时', 16],
  ['一大早', '清晨', 18],
  ['清晨', '清晨', 18],
  ['清早', '清早', 20],
  ['早晨', '早晨', 22],
  ['早上', '早上', 22],
  ['早间', '早间', 22],
  ['晨间', '晨间', 22],
  ['辰时', '辰时', 26],
  ['上午', '上午', 32],
  ['午前', '午前', 36],
  ['巳时', '巳时', 34],
  ['正午', '正午', 45],
  ['中午', '中午', 45],
  ['晌午', '晌午', 46],
  ['日中', '日中', 46],
  ['午时', '午时', 45],
  ['午后', '午后', 54],
  ['下午', '下午', 58],
  ['未时', '未时', 55],
  ['申时', '申时', 62],
  ['傍晚', '傍晚', 70],
  ['黄昏', '黄昏', 71],
  ['日落', '日落', 72],
  ['薄暮', '薄暮', 73],
  ['暮色', '暮色', 74],
  ['酉时', '酉时', 71],
  ['入夜', '入夜', 80],
  ['夜幕', '夜幕', 81],
  ['夜晚', '夜晚', 83],
  ['夜里', '夜里', 83],
  ['晚上', '晚上', 83],
  ['晚间', '晚间', 83],
  ['戌时', '戌时', 84],
  ['亥时', '亥时', 88],
  ['深夜', '深夜', 92],
  ['夜深', '夜深', 92],
  ['半夜', '半夜', 95],
  ['午夜', '午夜', 96],
  ['子夜', '子夜', 96],
  ['子时', '子时', 96],
  ['三更', '三更', 95],
  ['dawn', 'dawn', 14],
  ['morning', 'morning', 22],
  ['noon', 'noon', 45],
  ['afternoon', 'afternoon', 56],
  ['dusk', 'dusk', 71],
  ['evening', 'evening', 82],
  ['midnight', 'midnight', 96],
  ['night', 'night', 88],
];

const CN_DIGIT: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  俩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const CN_UNIT: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };

const NUM_TOKEN = '[0-9零〇一二两俩三四五六七八九十百千万廿卅]+';
const ERA_SEGMENT_RE =
  /(?:\d{1,4}\s*年|[一二三四五六七八九十百千两〇零]+年|纪元|历\s*\d+|公元|[春夏秋冬]季?|[初仲晚深][春夏秋冬]|霜降|立春|立秋|冬至|夏至|梅雨|岁末|年初|年末|前夕|时期|年代)/;
const ANCHORED_ORDINAL_RE = new RegExp(
  `^([^·・，。,；;\\s]{1,40}?)(后|前)\\s*第\\s*(${NUM_TOKEN})\\s*[天日]`,
);
const ORDINAL_DAY_RE = new RegExp(`(?:第\\s*(${NUM_TOKEN})\\s*[天日]|\\bday\\s*(\\d+)\\b)`, 'i');
const REL_DURATION_RE = new RegExp(
  `(?:([^·・，。,；;\\s]{0,29}[^·・，。,；;\\s0-9零〇一二两俩三四五六七八九十百千万廿卅半]))?(${NUM_TOKEN}|半)\\s*(?:个)?(天|日|周|星期|礼拜|月|年)\\s*(后|之后|以后|前|之前|以前)`,
);

/** Parse Arabic or Chinese numeral expressions (e.g. "17", "三", "二十四", "廿一", "半"). */
export function parseChineseNumeral(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (s === '半') return 0.5;
  const expanded = s.replace(/^廿/, '二十').replace(/^卅/, '三十');
  let total = 0;
  let section = 0;
  let current = 0;
  let hasDigit = false;
  for (const ch of expanded) {
    if (ch in CN_DIGIT) {
      current = CN_DIGIT[ch]!;
      hasDigit = true;
    } else if (ch in CN_UNIT) {
      const unit = CN_UNIT[ch]!;
      if (unit === 10000) {
        const factor = hasDigit ? section + current : section > 0 ? section : 1;
        section = factor * unit;
        total += section;
        section = 0;
      } else {
        section += (hasDigit ? current : 1) * unit;
      }
      current = 0;
      hasDigit = false;
    } else {
      return null;
    }
  }
  const result = total + section + current;
  return Number.isSafeInteger(result) ? result : null;
}

function extractTimeOfDay(text: string): { timeOfDay: string; timeOfDayRank: number } | undefined {
  if (!text) return undefined;
  const lower = text.toLowerCase();
  let best: { end: number; len: number; timeOfDay: string; timeOfDayRank: number } | undefined;
  const consider = (end: number, len: number, timeOfDay: string, timeOfDayRank: number): void => {
    if (!best || end > best.end || (end === best.end && len > best.len)) {
      best = { end, len, timeOfDay, timeOfDayRank };
    }
  };

  for (const [token, canonical, rank] of TIME_OF_DAY_TUPLES) {
    if (/^[a-z]+$/.test(token)) {
      const re = new RegExp(`\\b${token}\\b`, 'gi');
      let m: RegExpExecArray | null = re.exec(lower);
      while (m !== null) {
        consider(m.index + m[0].length, m[0].length, canonical, rank);
        m = re.exec(lower);
      }
    } else {
      const idx = text.lastIndexOf(token);
      if (idx >= 0) consider(idx + token.length, token.length, canonical, rank);
    }
  }

  for (const [pattern, canonical, rank] of [
    [/[晨早](?:$|[\s·，。、])/g, '清晨', 20],
    [/夜(?:$|[\s·，。、])/g, '夜晚', 83],
  ] as const) {
    let m: RegExpExecArray | null = pattern.exec(text);
    while (m !== null) {
      consider(m.index + 1, 1, canonical, rank);
      m = pattern.exec(text);
    }
  }

  return best ? { timeOfDay: best.timeOfDay, timeOfDayRank: best.timeOfDayRank } : undefined;
}

function extractEraPrefix(raw: string): { eraLabel?: string; rest: string } {
  const segments = raw
    .split(/[·・|｜]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length >= 2 && ERA_SEGMENT_RE.test(segments[0]!)) {
    return { eraLabel: segments[0], rest: segments.slice(1).join('·') };
  }
  return { rest: raw };
}

function computeOrderKey(dayOffset: number, timeOfDayRank = 0, fallbackOrder = 0): number {
  const raw = Math.round(dayOffset * DAY_STRIDE + timeOfDayRank);
  return Number.isSafeInteger(raw) ? raw : fallbackOrder;
}

function buildTier1(
  dayOffset: number,
  rawLabel: string,
  tod?: { timeOfDay: string; timeOfDayRank: number },
  extra?: { eraLabel?: string; anchorEvent?: string; fallbackOrder?: number },
): LiteraryTimeSpec {
  return {
    tier: 1,
    ...(extra?.eraLabel ? { eraLabel: extra.eraLabel } : {}),
    ...(extra?.anchorEvent ? { anchorEvent: extra.anchorEvent } : {}),
    dayOffset,
    ...(tod ? tod : {}),
    rawLabel,
    orderKey: computeOrderKey(dayOffset, tod?.timeOfDayRank, extra?.fallbackOrder),
  };
}

/**
 * Pure parser for real-world Chinese (and basic English) literary time labels.
 * Always returns a finite, JSON-safe `LiteraryTimeSpec` without throwing.
 */
export function parseChineseLiteraryTimeLabel(
  label: string,
  ctx?: LiteraryTimeParseContext,
): LiteraryTimeSpec {
  const rawLabel = typeof label === 'string' ? label.trim() : '';
  const prevDay =
    typeof ctx?.prevDayOffset === 'number' && Number.isFinite(ctx.prevDayOffset)
      ? ctx.prevDayOffset
      : 0;
  const fallbackOrder =
    typeof ctx?.fallbackOrder === 'number' && Number.isFinite(ctx.fallbackOrder)
      ? ctx.fallbackOrder
      : 0;

  if (!rawLabel) return { tier: 2, rawLabel: '', orderKey: fallbackOrder };

  const { eraLabel, rest } = extractEraPrefix(rawLabel);

  // 1. "<anchorEvent>后/前第N天/日" (e.g. "火夜脱逃后第17天清晨", "清晨起义后第3天深夜")
  const anchored = ANCHORED_ORDINAL_RE.exec(rest);
  if (anchored) {
    const n = parseChineseNumeral(anchored[3]!);
    if (n !== null) {
      const dayOffset = (anchored[2] === '前' ? -1 : 1) * n;
      const tailAfterAnchor = rest.slice(anchored.index + anchored[0].length);
      const tod = extractTimeOfDay(tailAfterAnchor);
      return buildTier1(dayOffset, rawLabel, tod, {
        eraLabel,
        anchorEvent: anchored[1]!.trim(),
        fallbackOrder,
      });
    }
  }

  const restTod = extractTimeOfDay(rest);

  // 2. Relative day keywords: 同日/次日/前一日/后天
  if (/(?:同日|当日|当天|同一天)/.test(rest))
    return buildTier1(prevDay, rawLabel, restTod, { eraLabel, fallbackOrder });
  if (/(?:次日|翌日|隔日|次天|明日)/.test(rest))
    return buildTier1(prevDay + 1, rawLabel, restTod, { eraLabel, fallbackOrder });
  if (/(?:前一日|前一天|昨日|前日)/.test(rest))
    return buildTier1(prevDay - 1, rawLabel, restTod, { eraLabel, fallbackOrder });
  if (/(?:后天|后日)/.test(rest))
    return buildTier1(prevDay + 2, rawLabel, restTod, { eraLabel, fallbackOrder });

  // 3. Explicit ordinal day: "第3天" / "第三日" / "Day 3"
  const ordinal = ORDINAL_DAY_RE.exec(rest);
  if (ordinal) {
    const n = parseChineseNumeral(ordinal[1] ?? ordinal[2] ?? '');
    if (n !== null) return buildTier1(n, rawLabel, restTod, { eraLabel, fallbackOrder });
  }

  // 4. Relative duration offsets: "三日后", "一周后", "半月后", "二十三日后", "三天前"
  const rel = REL_DURATION_RE.exec(rest);
  if (rel) {
    const amount = parseChineseNumeral(rel[2]!);
    if (amount !== null) {
      const unit = rel[3]!;
      const mult =
        unit === '天' || unit === '日' ? 1 : unit === '月' ? 30 : unit === '年' ? 365 : 7;
      const sign = rel[4]!.includes('前') ? -1 : 1;
      const deltaDays = Math.round(amount * mult) * sign;
      const anchorEvent = rel[1]?.trim() || undefined;
      const dayOffset = anchorEvent ? deltaDays : prevDay + deltaDays;
      const todText = anchorEvent ? rest.slice(rel.index + rel[1]!.length) : rest;
      const tod = extractTimeOfDay(todText);
      return buildTier1(dayOffset, rawLabel, tod, { eraLabel, anchorEvent, fallbackOrder });
    }
  }

  // 5. Time-of-day only with explicit previous day context
  if (restTod && typeof ctx?.prevDayOffset === 'number' && Number.isFinite(ctx.prevDayOffset)) {
    return buildTier1(prevDay, rawLabel, restTod, { eraLabel, fallbackOrder });
  }

  // 6. Tier 2 fuzzy era / season / freeform literary label
  const resolvedEra = eraLabel ?? (ERA_SEGMENT_RE.test(rawLabel) ? rawLabel : undefined);
  const tier2Tod = eraLabel ? restTod : undefined;
  return {
    tier: 2,
    ...(resolvedEra ? { eraLabel: resolvedEra } : {}),
    fuzzyLabel: rawLabel,
    ...(tier2Tod ? tier2Tod : {}),
    rawLabel,
    orderKey: tier2Tod ? fallbackOrder + tier2Tod.timeOfDayRank : fallbackOrder,
  };
}

/**
 * Pure read-only resolver for a scene node's effective `LiteraryTimeSpec`:
 * 1. Explicit `node.literaryTime` -> 2. Tier 3 `node.timePlanRef` -> 3. `storyTimeLabel` -> 4. `storyTime`
 */
export function resolveSceneLiteraryTime(
  node: SceneLiteraryTimeInput | null | undefined,
  ctx?: LiteraryTimeParseContext,
): LiteraryTimeSpec {
  const fallbackOrder =
    typeof ctx?.fallbackOrder === 'number' && Number.isFinite(ctx.fallbackOrder)
      ? ctx.fallbackOrder
      : typeof node?.storyTime === 'number' && Number.isFinite(node.storyTime)
        ? node.storyTime * DAY_STRIDE
        : 0;

  if (!node) return { tier: 2, rawLabel: '', orderKey: fallbackOrder };
  if (node.literaryTime && typeof node.literaryTime === 'object') return node.literaryTime;

  const label = typeof node.storyTimeLabel === 'string' ? node.storyTimeLabel.trim() : '';
  if (node.timePlanRef?.planId) {
    return {
      tier: 3,
      timePlanRef: node.timePlanRef,
      rawLabel: label || node.timePlanRef.planId,
      orderKey: fallbackOrder,
    };
  }
  if (label) {
    return parseChineseLiteraryTimeLabel(label, {
      prevDayOffset: ctx?.prevDayOffset,
      fallbackOrder,
    });
  }
  if (typeof node.storyTime === 'number' && Number.isFinite(node.storyTime)) {
    return buildTier1(node.storyTime, '');
  }
  return { tier: 2, rawLabel: '', orderKey: fallbackOrder };
}
