import type { BaseStylePackId } from '@closure/shared-contracts';
import { loadProject } from '../../sync';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    return t ? [t] : [];
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

const PACK_MATCHERS: ReadonlyArray<readonly [BaseStylePackId, RegExp]> = [
  [
    'cold_sketch',
    /(?:冷峻|冷硬|克制|白描|写实|纪实|二战|战争|军旅|战地|黑帮|黑色|纯文学|严肃文学|现实主义|正剧|悲剧|硬汉|压抑|cold|austere|literary|realistic|wartime|military|noir|bleak|grim|sparse|serious|documentary)/i,
  ],
  [
    'classical_vernacular',
    /(?:古典|古风|古言|古雅|志怪|武侠|文言|历史|权谋|宫廷|classical|wuxia|ancient|historical)/i,
  ],
  [
    'cinematic_tension',
    /(?:悬疑|刑侦|推理|惊悚|恐怖|怪谈|克苏鲁|谍战|电影感|镜头感|末世|赛博朋克|suspense|thriller|mystery|horror|cinematic|espionage|detective)/i,
  ],
  [
    'light_ensemble',
    /(?:轻小说|群像|日常|治愈|温馨|搞笑|吐槽|二次元|校园|喜剧|甜宠|欢脱|light\s*novel|ensemble|slice\s*of\s*life|cozy|comedy|acg)/i,
  ],
  [
    'web_momentum',
    /(?:爽文|系统|打脸|快节奏|热血|无敌|升级|玄幻|修仙|高武|无限流|litrpg|progression|power\s*fantasy)/i,
  ],
];

function matchStylePack(text: string): BaseStylePackId | undefined {
  if (!text) return undefined;
  for (const [pack, re] of PACK_MATCHERS) {
    if (re.test(text)) return pack;
  }
  return undefined;
}

/**
 * Derives an initial `cameraDiscipline.contextualSubPacks.baseStylePack` from a project's
 * `creative_brief` (`tone`, `genre`, `genre_tags`, `structure_strictness`) and `meta` tags.
 * Tone cues take precedence over broad genre cues; classic commercial web-novel falls back
 * to `'web_momentum'`. Never used to overwrite an already-saved user `writing-rules.json`.
 */
export function resolveDefaultBaseStylePackForBrief(
  doc?: Record<string, unknown> | null,
): BaseStylePackId {
  if (!doc || !isRecord(doc)) return 'web_momentum';
  const brief = isRecord(doc.creative_brief) ? doc.creative_brief : {};
  const meta = isRecord(doc.meta) ? doc.meta : {};

  const toneText = collectStrings(brief.tone).join(' ');
  const toneMatch = matchStylePack(toneText);
  if (toneMatch) return toneMatch;

  const genreAndTagText = [
    ...collectStrings(brief.genre),
    ...collectStrings(brief.genre_tags),
    ...collectStrings(brief.genreTags),
    ...collectStrings(meta.genre),
    ...collectStrings(meta.tags),
  ].join(' ');
  const genreMatch = matchStylePack(genreAndTagText);
  if (genreMatch) return genreMatch;

  if (brief.structure_strictness === 'literary_freeform') return 'cold_sketch';
  return 'web_momentum';
}

/** Best-effort pure-read loader returning the project document for default pack derivation. */
export function loadProjectDocForWritingRules(projectDir: string): Record<string, unknown> | null {
  try {
    return (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    return null;
  }
}
