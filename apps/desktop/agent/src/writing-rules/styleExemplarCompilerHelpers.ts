import type { StyleExemplarItem, StyleExemplarSceneType } from '@closure/shared-contracts';
import { buildStyleProhibitionsOnly } from '../tool/style-card';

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

export function formatStyleExemplarSection(
  header: string,
  items: readonly StyleExemplarItem[],
): string {
  if (!items.length) return '';
  const body = items
    .map((it, i) => {
      const chap = it.chapterLabel?.trim() ? ` · ${it.chapterLabel.trim()}` : '';
      const label = STYLE_EXEMPLAR_SCENE_META[it.sceneType]?.[0] ?? it.sceneType;
      const focusLine = it.craftNote?.trim() ? `\n> 模仿焦点：${it.craftNote.trim()}` : '';
      return `### 范段 ${i + 1} · ${label}（${it.title}${chap}）${focusLine}\n${it.excerptText.trim()}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}

function normalizeProhibitionLine(raw: string): string {
  return raw
    .trim()
    .replace(/^[-*•\d]+[.)、\s]*/, '')
    .trim();
}

/** Merges deduplicated `library.prohibitions` and `style.md` §⑫ prohibition lines under one compact header. */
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

/** Computes a small craftNote relevance bonus against active chapter scene weights and moods. */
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
