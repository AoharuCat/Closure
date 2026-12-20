import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  isStyleExemplarLibraryActive,
  projectStyleExemplarLibrarySchema,
  resolveStyleExemplarBudget,
  shouldMuteAbstractStyleRules,
  STYLE_EXEMPLAR_SCENE_TYPES,
  type ProjectStyleExemplarLibrary,
  type StyleExemplarDeliveredTitle,
  type StyleExemplarDeliverySummary,
  type StyleExemplarDensityBudget,
  type StyleExemplarDensityTier,
  type StyleExemplarItem,
  type StyleExemplarSceneType,
} from '@closure/shared-contracts';
import {
  readTavernSovereigntyFromArtifacts,
  resolveMutedClosureSlots,
  type TavernSovereigntyRuntimeOptions,
} from '../runtime/tavernSovereignty';
import { buildStyleProhibitionsOnly, parseStyleSections } from '../tool/style-card';
import { stripStructuredRestrictedBlocks } from './dualTrackCanonIsolation';

export const STYLE_EXEMPLARS_RELATIVE_PATH = 'settings/style-exemplars.json';
export const STYLE_EXEMPLAR_LIBRARY_ARTIFACT_KEY = 'style_exemplar_library';
export const STYLE_EXEMPLAR_DELIVERY_SUMMARY_ARTIFACT_KEY = 'style_exemplar_delivery_summary';
export const STYLE_EXEMPLAR_DYNAMIC_BLOCK_ARTIFACT_KEY = 'style_exemplar_dynamic_block';
export const STYLE_EXEMPLAR_DYNAMIC_TRACK_ARTIFACT_KEY = 'style_exemplar_dynamic_allow_adult';
export const STYLE_EXEMPLAR_ABSTRACT_MUTED_ARTIFACT_KEY = 'style_exemplar_abstract_muted';
export const STYLE_EXEMPLAR_ACP_TIER_ARTIFACT_KEY = 'style_exemplar_acp_tier';
export const STYLE_EXEMPLAR_STYLE_MD_READ_MAX_CHARS = 60_000;
export const STYLE_EXEMPLAR_COMPLEMENT_MAX_CHARS = 2_000;
export const STYLE_EXEMPLAR_PINNED_HEADER =
  '【文风参考范段（常驻定调）】\n以下为文风参考范段，仅用于学习行文质感、句法节奏、对话密度与叙事笔触，与当前项目的剧情内容、人物和世界观没有关系。';
export const STYLE_EXEMPLAR_DYNAMIC_HEADER =
  '【本章对口文风参考范段（按场匹配）】\n以下为与本章场景节奏相近的文风参考范段，仅用于参考行文质感、节奏起伏与叙事笔触，与当前项目的剧情内容、人物和设定无关。';

const SCENE_META: Readonly<Record<StyleExemplarSceneType, readonly [string, string]>> = {
  opening_hook: ['开篇切入', '开篇,开场,序幕,首章,切入,引子,入局,初登场'],
  daily_dialogue: ['日常对话', '对话,日常,闲聊,谈判,试探,交锋,议事,言语,寒暄,辩论'],
  conflict_climax: ['冲突高潮', '冲突,高潮,爆发,决战,厮杀,反杀,对峙,危机,反转,破局'],
  atmosphere_desc: ['氛围描写', '氛围,环境,夜景,雨夜,风物,静谧,压抑,肃杀,场景,描写'],
  inner_turn: ['心理转折', '心理,内心,转折,动摇,抉择,挣扎,顿悟,秘密,愧疚,蜕变'],
  ending_hook: ['收尾钩子', '收尾,钩子,悬念,反转尾,揭示,尾声,余韵,留白,危机降临'],
};
const MOODS =
  '冷峻,克制,肃杀,压抑,悬疑,紧绷,爽快,炽热,温柔,暧昧,荒诞,幽默,讽刺,悲凉,苍茫,细腻,凌厉,诡谲,日常,烟火,孤独,热血,沉郁,轻快,惊悚,诗意'.split(
    ',',
  );

export interface CompileStyleExemplarInput {
  readonly projectPath?: string | null;
  readonly library?: ProjectStyleExemplarLibrary | null;
  readonly artifacts?: Readonly<Record<string, unknown>>;
  readonly allowAdult: boolean;
  readonly densityTierOverride?: Exclude<StyleExemplarDensityTier, 'custom'>;
  readonly tavernSovereignty?: TavernSovereigntyRuntimeOptions | null;
  readonly chapterOrdinal?: number;
  readonly chapterBrief?: unknown;
  readonly storyPlan?: unknown;
  readonly episodeOutline?: unknown;
}
export interface CompiledStyleExemplarBundle {
  readonly active: boolean;
  readonly hiddenByTrack: boolean;
  readonly abstractStyleMuted: boolean;
  readonly densityTier: StyleExemplarDensityTier;
  readonly budget: StyleExemplarDensityBudget;
  readonly pinnedItems: readonly StyleExemplarItem[];
  readonly dynamicItems: readonly StyleExemplarItem[];
  readonly pinnedBlock: string;
  readonly dynamicBlock: string;
  readonly deliverySummary?: StyleExemplarDeliverySummary;
  readonly injectedExcerpts: readonly { readonly label: string; readonly text: string }[];
  readonly sourceProperNouns: readonly string[];
  readonly library: ProjectStyleExemplarLibrary | null;
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const toStr = (v: unknown): string => {
  if (!v) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
};
function parseLib(raw: unknown): ProjectStyleExemplarLibrary | null {
  if (!raw) return null;
  try {
    const cand = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : null) : raw;
    const r = cand ? projectStyleExemplarLibrarySchema.safeParse(cand) : null;
    return r?.success ? r.data : null;
  } catch {
    return null;
  }
}

export function loadProjectStyleExemplarLibrarySync(
  projectPath?: string | null,
  artifacts?: Readonly<Record<string, unknown>>,
): ProjectStyleExemplarLibrary | null {
  const hit = parseLib(artifacts?.[STYLE_EXEMPLAR_LIBRARY_ARTIFACT_KEY]);
  if (hit) return hit;
  const p = projectPath?.trim() ? path.resolve(projectPath, STYLE_EXEMPLARS_RELATIVE_PATH) : '';
  if (!p || !existsSync(p)) return null;
  try {
    return parseLib(readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

export function filterStyleExemplarLibraryForRatingTrack(
  library: ProjectStyleExemplarLibrary | null | undefined,
  allowAdult: boolean,
): { library: ProjectStyleExemplarLibrary | null; hiddenByTrack: boolean } {
  if (!library) return { library: null, hiddenByTrack: false };
  if (!allowAdult && library.ratingScope === 'adult_only')
    return { library: null, hiddenByTrack: true };
  const clean = (t: string) =>
    stripStructuredRestrictedBlocks(t, {
      stripAdultOnly: !allowAdult,
      stripAuthorOnly: true,
    }).trim();
  const exemplars = library.exemplars.flatMap((item) => {
    if (!allowAdult && item.ratingScope === 'adult_only') return [];
    const excerptText = clean(item.excerptText);
    if (!excerptText) return [];
    return [
      {
        ...item,
        title: clean(item.title) || item.title,
        moodTags: item.moodTags.map(clean).filter(Boolean),
        excerptText,
        charCount: excerptText.length,
      },
    ];
  });
  const sourceProperNouns = library.sourceProperNouns
    .map((n) => ({ ...n, term: clean(n.term) }))
    .filter((n) => n.term.length >= 2);
  return { library: { ...library, exemplars, sourceProperNouns }, hiddenByTrack: false };
}

function greedyPickByBudget(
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

export function selectPinnedStyleExemplars(
  activeItems: readonly StyleExemplarItem[],
  budget: StyleExemplarDensityBudget,
): StyleExemplarItem[] {
  const pinned = activeItems.filter((it) => it.pinned === true);
  const rest = activeItems
    .map((item, idx) => ({ item, idx }))
    .filter((x) => x.item.pinned !== true)
    .sort((a, b) => b.item.score - a.item.score || a.idx - b.idx)
    .map((x) => x.item);
  return greedyPickByBudget(pinned, rest, budget.pinnedCount, budget.pinnedCharBudget, true);
}

export function deriveChapterSceneSignals(input: {
  readonly chapterOrdinal?: number;
  readonly chapterBrief?: unknown;
  readonly storyPlan?: unknown;
  readonly episodeOutline?: unknown;
}): {
  readonly weights: Record<StyleExemplarSceneType, number>;
  readonly moods: ReadonlySet<string>;
} {
  const w: Record<StyleExemplarSceneType, number> = {
    opening_hook: input.chapterOrdinal === 0 ? 2.7 : 0.2,
    daily_dialogue: 0.2,
    conflict_climax: 0.2,
    atmosphere_desc: 0.2,
    inner_turn: 0.2,
    ending_hook: 0.2,
  };
  const combined = `${toStr(input.chapterBrief)}\n${toStr(input.storyPlan)}\n${toStr(input.episodeOutline)}`;
  const ep = isRec(input.episodeOutline) ? input.episodeOutline : undefined;
  const br = isRec(input.chapterBrief) ? input.chapterBrief : undefined;
  if (ep?.unit_phase === 'climax') w.conflict_climax += 2.0;
  if (ep?.unit_phase === 'setup') w.opening_hook += 0.8;
  if (typeof ep?.hook === 'string' && ep.hook.trim()) w.ending_hook += 1.4;
  if (br?.climaxAndTwistPlan) w.conflict_climax += 1.8;
  if (typeof br?.hook === 'string' && br.hook.trim()) w.ending_hook += 1.2;
  const scenes = Array.isArray(input.storyPlan)
    ? input.storyPlan
    : isRec(input.storyPlan) && Array.isArray(input.storyPlan.nodes)
      ? input.storyPlan.nodes
      : [];
  for (const sc of scenes) {
    if (!isRec(sc)) continue;
    if (sc.pacingRole === 'climax' || sc.outcomeType === '反转') w.conflict_climax += 1.5;
    if (sc.pacingRole === 'breather' || sc.pacingRole === 'transition') {
      w.atmosphere_desc += 1.0;
      w.daily_dialogue += 0.8;
    }
    if (sc.pacingRole === 'hook' || sc.pacingRole === 'cliffhanger') w.ending_hook += 1.2;
  }
  for (const st of STYLE_EXEMPLAR_SCENE_TYPES) {
    const hits = SCENE_META[st][1].split(',').filter((kw) => combined.includes(kw)).length;
    if (hits > 0) w[st] += Math.min(2.4, hits * 0.65);
  }
  const moods = new Set<string>(MOODS.filter((m) => combined.includes(m)));
  if (Array.isArray(ep?.emotional_beats)) {
    for (const b of ep.emotional_beats) if (typeof b === 'string' && b.trim()) moods.add(b.trim());
  }
  return { weights: w, moods };
}

export function selectDynamicStyleExemplars(
  activeItems: readonly StyleExemplarItem[],
  pinnedIds: ReadonlySet<string>,
  pinnedChars: number,
  budget: StyleExemplarDensityBudget,
  signals: {
    readonly weights: Readonly<Record<StyleExemplarSceneType, number>>;
    readonly moods: ReadonlySet<string>;
  },
): StyleExemplarItem[] {
  const maxChars = Math.min(
    budget.dynamicCharBudget,
    Math.max(0, budget.totalCharBudget - pinnedChars),
  );
  const moodArr = [...signals.moods];
  const ordered = activeItems
    .map((item, idx) => ({ item, idx }))
    .filter((e) => !pinnedIds.has(e.item.id))
    .map(({ item, idx }) => {
      const pw = signals.weights[item.sceneType] ?? 0;
      const sw = Math.max(
        0,
        ...(item.secondarySceneTypes ?? []).map((s) => signals.weights[s] ?? 0),
      );
      let mo = 0;
      for (const t of item.moodTags ?? []) {
        mo += signals.moods.has(t)
          ? 1
          : moodArr.some((m) => m.includes(t) || t.includes(m))
            ? 0.5
            : 0;
      }
      return { item, idx, ms: 3.0 * pw + 1.5 * sw + 0.8 * mo + 0.02 * item.score };
    })
    .sort((a, b) => b.ms - a.ms || b.item.score - a.item.score || a.idx - b.idx)
    .map((e) => e.item);
  return greedyPickByBudget([], ordered, budget.dynamicCount, maxChars, false);
}

function fmtSection(header: string, items: readonly StyleExemplarItem[]): string {
  if (!items.length) return '';
  const body = items
    .map((it, i) => {
      const chap = it.chapterLabel?.trim() ? ` · ${it.chapterLabel.trim()}` : '';
      const label = SCENE_META[it.sceneType]?.[0] ?? it.sceneType;
      return `### 范段 ${i + 1} · ${label}（${it.title}${chap}）\n${it.excerptText.trim()}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}

export function stripStyleCardExcerptAndAppendix(cardBody: string): string {
  if (!cardBody.trim()) return '';
  return parseStyleSections(cardBody)
    .filter((s) => s.key !== null && s.key !== 'excerpt' && s.key !== 'appendix')
    .map((s) => (s.content.trim() ? `${s.heading}\n${s.content.trim()}` : s.heading))
    .join('\n\n');
}

export function compileStyleExemplarPromptBundle(
  input: CompileStyleExemplarInput,
): CompiledStyleExemplarBundle {
  const rawLib =
    input.library !== undefined
      ? input.library
      : loadProjectStyleExemplarLibrarySync(input.projectPath, input.artifacts);
  const { library: lib, hiddenByTrack } = filterStyleExemplarLibraryForRatingTrack(
    rawLib,
    input.allowAdult,
  );
  const densityTier: StyleExemplarDensityTier =
    input.densityTierOverride ?? lib?.densityTier ?? 'deep';
  const budget = resolveStyleExemplarBudget(densityTier, lib?.customBudget);
  const empty: CompiledStyleExemplarBundle = {
    active: false,
    hiddenByTrack,
    abstractStyleMuted: false,
    densityTier,
    budget,
    pinnedItems: [],
    dynamicItems: [],
    pinnedBlock: '',
    dynamicBlock: '',
    injectedExcerpts: [],
    sourceProperNouns: [],
    library: lib,
  };
  if (!isStyleExemplarLibraryActive(lib) || !lib) return empty;
  const nouns = lib.sourceProperNouns.map((n) => n.term);
  const sov =
    input.tavernSovereignty ??
    (input.artifacts ? readTavernSovereigntyFromArtifacts(input.artifacts) : undefined);
  if (resolveMutedClosureSlots(sov).has('prose_order'))
    return { ...empty, active: true, sourceProperNouns: nouns };
  const abstractStyleMuted = shouldMuteAbstractStyleRules(lib);
  const activeItems = lib.exemplars.filter((it) => it.excluded !== true && it.excerptText.trim());
  const pinnedItems = selectPinnedStyleExemplars(activeItems, budget);
  const pinnedChars = pinnedItems.reduce((s, i) => s + i.charCount, 0);
  const dynamicItems = selectDynamicStyleExemplars(
    activeItems,
    new Set(pinnedItems.map((i) => i.id)),
    pinnedChars,
    budget,
    deriveChapterSceneSignals(input),
  );
  const dynamicChars = dynamicItems.reduce((s, i) => s + i.charCount, 0);
  const toSummaryItem = (slot: 'pinned' | 'dynamic') => (i: StyleExemplarItem) => ({
    id: i.id,
    title: i.title,
    sceneType: i.sceneType,
    slot,
    charCount: i.charCount,
  });
  return {
    ...empty,
    active: true,
    hiddenByTrack: false,
    abstractStyleMuted,
    pinnedItems,
    dynamicItems,
    pinnedBlock: fmtSection(STYLE_EXEMPLAR_PINNED_HEADER, pinnedItems),
    dynamicBlock: fmtSection(STYLE_EXEMPLAR_DYNAMIC_HEADER, dynamicItems),
    deliverySummary: {
      densityTier,
      pinnedCount: pinnedItems.length,
      pinnedChars,
      dynamicCount: dynamicItems.length,
      dynamicChars,
      abstractStyleMuted,
      deliveredTitles: [
        ...pinnedItems.map(toSummaryItem('pinned')),
        ...dynamicItems.map(toSummaryItem('dynamic')),
      ] as StyleExemplarDeliveredTitle[],
    },
    injectedExcerpts: [...pinnedItems, ...dynamicItems].map((i) => ({
      label: `exemplar:${i.id}:${i.title}`,
      text: i.excerptText,
    })),
    sourceProperNouns: nouns,
  };
}

export function composeWriterBaseStyleWithExemplars(input: {
  readonly bundle: CompiledStyleExemplarBundle;
  readonly rawStyleMdBody?: string;
}): string {
  if (!input.bundle.active || !input.bundle.pinnedBlock) return '';
  const body = input.rawStyleMdBody?.trim() ?? '';
  const rawComp = !body
    ? ''
    : input.bundle.abstractStyleMuted
      ? buildStyleProhibitionsOnly(body)
      : stripStyleCardExcerptAndAppendix(body);
  const comp =
    rawComp.length > STYLE_EXEMPLAR_COMPLEMENT_MAX_CHARS
      ? `${rawComp.slice(0, STYLE_EXEMPLAR_COMPLEMENT_MAX_CHARS).trimEnd()}…`
      : rawComp;
  return comp ? `${input.bundle.pinnedBlock}\n\n${comp}` : input.bundle.pinnedBlock;
}

export const isAbstractStyleMutedForRun = (
  run: { projectPath?: string; artifacts: Record<string, unknown> },
  allowAdult: boolean,
  tavernSovereignty?: TavernSovereigntyRuntimeOptions | null,
): boolean =>
  compileStyleExemplarPromptBundle({
    projectPath: run.projectPath,
    artifacts: run.artifacts,
    allowAdult,
    tavernSovereignty,
  }).abstractStyleMuted;

export const resolveAcpDowngradeExemplarTiers = (
  tier: StyleExemplarDensityTier,
): Array<Exclude<StyleExemplarDensityTier, 'custom'>> =>
  tier === 'compact' ? [] : tier === 'standard' ? ['compact'] : ['standard', 'compact'];

export function resolveWriterDynamicExemplarBlockForRun(
  run: { projectPath?: string; artifacts: Record<string, unknown> },
  allowAdult: boolean,
  extraBrief?: unknown,
): string {
  const acp = run.artifacts[STYLE_EXEMPLAR_ACP_TIER_ARTIFACT_KEY];
  const tier = acp === 'standard' || acp === 'compact' ? acp : undefined;
  const pre = run.artifacts[STYLE_EXEMPLAR_DYNAMIC_BLOCK_ARTIFACT_KEY];
  const preTrack = run.artifacts[STYLE_EXEMPLAR_DYNAMIC_TRACK_ARTIFACT_KEY];
  if (!tier && allowAdult && preTrack === true && typeof pre === 'string' && pre.trim()) {
    return pre.trim();
  }
  const epIn = isRec(run.artifacts['chapter_brief_input'])
    ? run.artifacts['chapter_brief_input']
    : undefined;
  const epId = typeof epIn?.episodeId === 'string' ? epIn.episodeId : undefined;
  const eps = Array.isArray(run.artifacts['episode_outlines'])
    ? (run.artifacts['episode_outlines'] as Record<string, unknown>[])
    : [];
  const ep = epId ? eps.find((e) => e?.id === epId) : undefined;
  return compileStyleExemplarPromptBundle({
    projectPath: run.projectPath,
    artifacts: run.artifacts,
    allowAdult,
    densityTierOverride: tier,
    chapterOrdinal: typeof ep?.index === 'number' ? ep.index : undefined,
    chapterBrief: extraBrief ?? run.artifacts['chapter_brief'] ?? epIn,
    storyPlan: run.artifacts['scene_graph'],
    episodeOutline: ep,
  }).dynamicBlock;
}

export function applyStyleExemplarArtifactsToSession(args: {
  projectPath: string;
  allowAdult: boolean;
  initialArtifacts: Record<string, unknown>;
  episodeOutline?: { index?: number };
  sceneGraph?: unknown;
  chapterBrief?: unknown;
}): void {
  const arts = args.initialArtifacts;
  if (arts[STYLE_EXEMPLAR_DELIVERY_SUMMARY_ARTIFACT_KEY]) return;
  const b = compileStyleExemplarPromptBundle({
    projectPath: args.projectPath,
    artifacts: arts,
    allowAdult: args.allowAdult,
    chapterOrdinal:
      typeof args.episodeOutline?.index === 'number' ? args.episodeOutline.index : undefined,
    chapterBrief: args.chapterBrief,
    storyPlan: args.sceneGraph,
    episodeOutline: args.episodeOutline,
  });
  if (!b.active) return;
  if (b.library) arts[STYLE_EXEMPLAR_LIBRARY_ARTIFACT_KEY] = b.library;
  if (b.deliverySummary) arts[STYLE_EXEMPLAR_DELIVERY_SUMMARY_ARTIFACT_KEY] = b.deliverySummary;
  arts[STYLE_EXEMPLAR_ABSTRACT_MUTED_ARTIFACT_KEY] = b.abstractStyleMuted;
  if (b.dynamicBlock) {
    arts[STYLE_EXEMPLAR_DYNAMIC_BLOCK_ARTIFACT_KEY] = b.dynamicBlock;
    arts[STYLE_EXEMPLAR_DYNAMIC_TRACK_ARTIFACT_KEY] = args.allowAdult;
  }
  if (b.injectedExcerpts.length) {
    const list = Array.isArray(arts['decon_source_excerpts'])
      ? [...(arts['decon_source_excerpts'] as unknown[])]
      : [];
    const seen = new Set(
      list.map((it) => (isRec(it) && typeof it.label === 'string' ? it.label : '')),
    );
    for (const ex of b.injectedExcerpts) if (!seen.has(ex.label)) list.push({ ...ex });
    arts['decon_source_excerpts'] = list;
  }
  if (b.sourceProperNouns.length) {
    const prev = Array.isArray(arts['decon_source_proper_nouns'])
      ? arts['decon_source_proper_nouns'].filter(
          (v): v is string => typeof v === 'string' && v.trim().length >= 2,
        )
      : [];
    arts['decon_source_proper_nouns'] = [...new Set([...prev, ...b.sourceProperNouns])];
  }
}
