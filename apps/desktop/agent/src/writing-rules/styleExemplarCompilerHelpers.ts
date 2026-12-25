import type {
  StyleExemplarDensityTier,
  StyleExemplarItem,
  StyleExemplarSceneType,
} from '@closure/shared-contracts';
import { buildStyleProhibitionsOnly, parseStyleSections } from '../tool/style-card';

export const STYLE_EXEMPLAR_PROHIBITIONS_HEADER = '【作者文风禁则】';

export const STYLE_EXEMPLAR_SCENE_META: Readonly<
  Record<StyleExemplarSceneType, readonly [string, string]>
> = {
  opening_hook: ['开篇切入', '开篇,开场,序幕,首章,切入,引子,入局,初登场'],
  daily_dialogue: ['日常对话', '对话,日常,闲聊,谈判,试探,交锋,议事,言语,寒暄,辩论'],
  conflict_climax: ['冲突高潮', '冲突,高潮,爆发,决战,厮杀,反杀,对峙,危机,反转,破局'],
  atmosphere_desc: ['氛围描写', '氛围,环境,夜景,雨夜,风物,静谧,压抑,肃杀,场景,描写'],
  inner_turn: ['心理转折', '心理,内心,转折,动摇,抉择,挣扎,顿悟,秘密,愧疚,蜕变'],
  ending_hook: ['收尾钩子', '收尾,钩子,悬念,反转尾,揭示,尾声,余韵,留白,危机降临'],
};

export const STYLE_EXEMPLAR_MOODS: readonly string[] = (
  '冷峻,克制,肃杀,压抑,悬疑,紧绷,爽快,炽热,温柔,暧昧,荒诞,幽默,讽刺,悲凉,苍茫,细腻,凌厉,诡谲,' +
  '日常,烟火,孤独,热血,沉郁,轻快,惊悚,诗意,' +
  '吐槽,冷幽默,日常感,轻松,刀片,反转,压迫感,温情,傲娇,沙雕,燃,中二,治愈,虐心,高甜,毒舌,慵懒,戏谑,松弛,淡漠,病娇,反差,爽感,悬念'
).split(',');

export const STYLE_EXEMPLAR_HIGHLIGHT_HEADER =
  '【作者偏爱高光范段（自有高光锚点）】\n以下为你亲自标出的本书高光段落，用于延续你独有的灵魂偏爱、质感与气口，而非机械复刻剧情事件。';
export function formatStyleExemplarSection(
  header: string,
  items: readonly StyleExemplarItem[],
): string {
  if (!items.length) return '';
  const body = items
    .map((it, i) => {
      const chap = it.chapterLabel?.trim() ? ` · ${it.chapterLabel.trim()}` : '';
      const label =
        it.origin === 'author_taste_highlight'
          ? '高光偏爱'
          : (STYLE_EXEMPLAR_SCENE_META[it.sceneType]?.[0] ?? it.sceneType);
      const focusLine = it.craftNote?.trim() ? `\n> 模仿焦点：${it.craftNote.trim()}` : '';
      const authorLine = it.authorNote?.trim() ? `\n> 作者批注：${it.authorNote.trim()}` : '';
      return `### 范段 ${i + 1} · ${label}（${it.title}${chap}）${focusLine}${authorLine}\n${it.excerptText.trim()}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}
const normalizeProhibitionLine = (raw: string): string =>
  raw
    .trim()
    .replace(/^[-*•\d]+[.)、\s]*/, '')
    .trim();
export function buildMergedStyleProhibitionsBlock(
  libraryProhibitions: readonly string[] | undefined,
  rawStyleMdBody: string,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  const push = (raw: string) => {
    const cleaned = normalizeProhibitionLine(raw);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    lines.push(`- ${cleaned}`);
  };
  for (const p of libraryProhibitions ?? []) push(p);
  const mdSection = rawStyleMdBody ? buildStyleProhibitionsOnly(rawStyleMdBody) : '';
  if (mdSection) {
    for (const line of mdSection.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || /^#{1,6}\s/.test(trimmed)) continue;
      push(trimmed);
    }
  }
  return lines.length > 0 ? `${STYLE_EXEMPLAR_PROHIBITIONS_HEADER}\n${lines.join('\n')}` : '';
}
export function scoreCraftNoteRelevance(
  craftNote: string | undefined,
  weights: Readonly<Record<StyleExemplarSceneType, number>>,
  moods: ReadonlySet<string>,
): number {
  const note = craftNote?.trim();
  if (!note) return 0;
  let bonus = 0;
  for (const m of moods) {
    if (m && note.includes(m)) bonus += 0.35;
  }
  for (const [st, meta] of Object.entries(STYLE_EXEMPLAR_SCENE_META) as Array<
    [StyleExemplarSceneType, readonly [string, string]]
  >) {
    if ((weights[st] ?? 0) <= 0.3) continue;
    if (meta[1].split(',').some((kw) => note.includes(kw))) {
      bonus += Math.min(0.6, (weights[st] ?? 0) * 0.25);
    }
  }
  return Math.min(1.2, bonus);
}
export function selectAuthorTasteHighlightExemplars(input: {
  readonly activeItems: readonly StyleExemplarItem[];
  readonly excludedIds: ReadonlySet<string>;
  readonly activeTasteItemIds?: readonly string[];
  readonly moods: ReadonlySet<string>;
  readonly maxCount?: number;
  readonly maxChars?: number;
}): StyleExemplarItem[] {
  const maxCount = Math.min(2, input.maxCount ?? 2);
  const maxChars = input.maxChars ?? 0;
  if (maxCount <= 0 || maxChars <= 0) return [];
  const tasteSet = new Set(input.activeTasteItemIds ?? []);
  const moodArr = [...input.moods];
  const ranked = input.activeItems
    .filter((it) => it.origin === 'author_taste_highlight' && !input.excludedIds.has(it.id))
    .map((item, idx) => {
      const tasteHits = (item.tasteItemIds ?? []).filter((id) => tasteSet.has(id)).length;
      let moodHits = 0;
      for (const tag of item.moodTags ?? []) {
        if (input.moods.has(tag)) moodHits += 1;
        else if (moodArr.some((m) => m.includes(tag) || tag.includes(m))) moodHits += 0.5;
      }
      const noteBonus = item.authorNote?.trim() ? 0.4 : 0;
      const score = tasteHits * 4 + moodHits * 1.2 + noteBonus + 0.02 * item.score;
      return { item, idx, score };
    })
    .sort((a, b) => b.score - a.score || b.item.score - a.item.score || a.idx - b.idx);

  const picked: StyleExemplarItem[] = [];
  let usedChars = 0;
  for (const { item } of ranked) {
    if (picked.length >= maxCount) break;
    const txt = item.excerptText.trim();
    if (!txt || usedChars + txt.length > maxChars) continue;
    picked.push({ ...item, excerptText: txt, charCount: txt.length });
    usedChars += txt.length;
  }
  return picked;
}

export function extractActiveTasteItemIds(artifacts?: Readonly<Record<string, unknown>>): string[] {
  const raw = artifacts?.['active_taste_item_ids'];
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  }
  const brief = artifacts?.['creative_brief'];
  if (!brief || typeof brief !== 'object') return [];
  const profile = (
    brief as {
      author_taste_profile?: { obsessions?: Array<{ id?: unknown; confidence?: unknown }> };
    }
  ).author_taste_profile;
  if (!Array.isArray(profile?.obsessions)) return [];
  return profile.obsessions
    .filter((o) => o && o.confidence === 'author_confirmed' && typeof o.id === 'string')
    .map((o) => o.id as string);
}

export function greedyPickByBudget(
  primary: readonly StyleExemplarItem[],
  fallback: readonly StyleExemplarItem[],
  maxCount: number,
  maxChars: number,
  clipFirst: boolean,
): StyleExemplarItem[] {
  if (maxCount <= 0 || maxChars <= 0) return [];
  const out: StyleExemplarItem[] = [];
  const ids = new Set<string>();
  const types = new Set<StyleExemplarSceneType>();
  let used = 0;
  const pick = (item: StyleExemplarItem) => {
    if (out.length >= maxCount || ids.has(item.id)) return;
    let txt = item.excerptText.trim();
    if (clipFirst && out.length === 0 && txt.length > maxChars) {
      let end = Math.max(100, maxChars);
      if (/[\uD800-\uDBFF]$/.test(txt.slice(0, end))) end -= 1;
      txt = txt.slice(0, end).trim();
    } else if (used + txt.length > maxChars) return;
    out.push({ ...item, excerptText: txt, charCount: txt.length });
    ids.add(item.id);
    types.add(item.sceneType);
    used += txt.length;
  };
  for (const it of primary) pick(it);
  for (const it of fallback) if (!types.has(it.sceneType)) pick(it);
  for (const it of fallback) pick(it);
  return out;
}

export function stripStyleCardExcerptAndAppendix(cardBody: string): string {
  if (!cardBody.trim()) return '';
  return parseStyleSections(cardBody)
    .filter((s) => s.key !== null && s.key !== 'excerpt' && s.key !== 'appendix')
    .map((s) => (s.content.trim() ? `${s.heading}\n${s.content.trim()}` : s.heading))
    .join('\n\n');
}

export const resolveAcpDowngradeExemplarTiers = (
  tier: StyleExemplarDensityTier,
): Array<Exclude<StyleExemplarDensityTier, 'custom'>> =>
  tier === 'compact' ? [] : tier === 'standard' ? ['compact'] : ['standard', 'compact'];
