import {
  CHARACTER_ARC_TYPES,
  CHARACTER_ARC_TYPE_LABELS,
  CHARACTER_DESIGN_SCHOOLS,
  recommendCharacterDesignSchools,
  resolveEffectiveCharacterSchools,
  type CharacterArcType,
  type CharacterDesignSchoolId,
} from './character-design-schools';
import type {
  CharacterPipelineRadarEntry,
  CharacterPipelineRadarResult,
} from './character-pipeline-radar';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type { NarrativePov } from './read-context';

export type ScenePhaseKind = 'daily_setup' | 'pressure_climax' | 'balanced';

export interface ScenePhaseHint {
  unitPhase?: string;
  dramaticBudget?: string;
  sceneGoals?: readonly string[];
  sceneMoods?: readonly string[];
  episodeTone?: string;
  hasClimaxCard?: boolean;
}
export interface OnStageCharacterPersonalitySlice {
  surface?: string;
  socialMask?: string;
  innerTruth?: string;
}
export interface OnStageCharacterAbilitiesSlice {
  core?: string[];
  cost?: string;
}
export interface OnStageCharacterCheatSheetSlice {
  firstImpression?: string;
  recurringImagery?: string[];
  verbs?: string[];
  metaphors?: string[];
  forbidden?: string[];
}
export interface OnStageCharacterSoulCraftSlice {
  readerHook?: string;
  humanNoise?: string;
  beliefLieAndCage?: string;
  permanentHandicap?: string;
  arcType?: CharacterArcType;
  signatureMomentAndFinale?: string;
}

export interface ExtendedMicroBibleFields {
  personality?: OnStageCharacterPersonalitySlice;
  visualSignature?: string;
  abilities?: OnStageCharacterAbilitiesSlice;
  writingCheatSheet?: OnStageCharacterCheatSheetSlice;
  soulCraft?: OnStageCharacterSoulCraftSlice;
  effectiveSchools?: CharacterDesignSchoolId[];
  onionHint?: string;
}

export type EffectiveOnStageTier = 'S' | 'A' | 'B' | 'C';

const ARC_TYPE_SET: ReadonlySet<string> = new Set(CHARACTER_ARC_TYPES);
const PRESSURE_CLIMAX_RE =
  /高潮|决战|死斗|对决|绝境|背叛|爆发|崩溃|审判|揭穿|个人回|豪赌|清算|生死|反转|摊牌|重场|撕裂|高压|冲突|悲痛|压抑|惊悚|恐惧|climax|battle|betrayal|crisis/i;
const DAILY_SETUP_RE =
  /日常|铺垫|轻快|治愈|校园|闲聊|聚餐|喝茶|休整|暖场|初遇|搞笑|喜剧|温馨|轻松|松弛|琐事|过渡|slice of life|daily|setup|comedy/i;

export function truncateCompact(v: unknown, maxChars: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  if (maxChars <= 0 || trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function cleanClampedList(v: unknown, maxItems: number, maxEach = 24): string[] {
  if (!Array.isArray(v) || maxItems <= 0) return [];
  const out: string[] = [];
  for (const raw of v) {
    const item = truncateCompact(raw, maxEach);
    if (item && !out.includes(item)) {
      out.push(item);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

export function isAuthorPov(pov?: NarrativePov): boolean {
  return pov === 'author';
}

export function resolveOnStageEffectiveTier(
  card: Extract<AssetCard, { type: 'character' }>,
): EffectiveOnStageTier {
  if (card.characterTier === 'S') return 'S';
  if (card.characterTier === 'A') return 'A';
  if (card.characterTier === 'B') return 'B';
  if (card.characterTier === 'C') return 'C';
  const role = `${card.basics?.functionalRole ?? ''} ${card.narrative?.storyFunction ?? ''}`;
  if (
    /主角|protagonist/i.test(role) ||
    (Array.isArray(card.tags) &&
      card.tags.some((t) => typeof t === 'string' && /主角|protagonist/i.test(t)))
  ) {
    return 'S';
  }
  if (card.tier === 'core') return 'A';
  return 'B';
}

export function classifyScenePhaseKind(hint?: ScenePhaseHint): ScenePhaseKind {
  if (!hint) return 'balanced';
  if (
    hint.hasClimaxCard === true ||
    hint.unitPhase === 'climax' ||
    hint.dramaticBudget === 'heavy_dramatize'
  ) {
    return 'pressure_climax';
  }
  const combined = [...(hint.sceneGoals ?? []), ...(hint.sceneMoods ?? []), hint.episodeTone ?? '']
    .join(' ')
    .trim();
  if (combined && PRESSURE_CLIMAX_RE.test(combined)) return 'pressure_climax';
  if (hint.unitPhase === 'setup' || hint.dramaticBudget === 'functional_summary') {
    return 'daily_setup';
  }
  if (combined && DAILY_SETUP_RE.test(combined)) return 'daily_setup';
  return 'balanced';
}

export function selectSoulCraftSlice(
  raw: Extract<AssetCard, { type: 'character' }>['soulCraft'],
  phaseKind: ScenePhaseKind,
): OnStageCharacterSoulCraftSlice | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: OnStageCharacterSoulCraftSlice = {};
  if (typeof raw.arcType === 'string' && ARC_TYPE_SET.has(raw.arcType)) {
    out.arcType = raw.arcType as CharacterArcType;
  }
  const setIf = (key: keyof Omit<OnStageCharacterSoulCraftSlice, 'arcType'>, max: number) => {
    const val = truncateCompact(raw[key], max);
    if (val) out[key] = val;
  };
  if (phaseKind === 'daily_setup') {
    setIf('readerHook', 60);
    setIf('humanNoise', 55);
  } else if (phaseKind === 'pressure_climax') {
    setIf('beliefLieAndCage', 65);
    setIf('permanentHandicap', 55);
    setIf('signatureMomentAndFinale', 65);
  } else {
    setIf('readerHook', 45);
    setIf('humanNoise', 40);
    setIf('beliefLieAndCage', 45);
    setIf('permanentHandicap', 40);
    setIf('signatureMomentAndFinale', 45);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildExtendedMicroBibleFields(params: {
  card: Extract<AssetCard, { type: 'character' }>;
  effectiveTier: EffectiveOnStageTier;
  fullSaAllowed: boolean;
  pov?: NarrativePov;
  phaseKind: ScenePhaseKind;
  bookSchools?: readonly CharacterDesignSchoolId[];
  radarEntry?: CharacterPipelineRadarEntry;
}): ExtendedMicroBibleFields {
  const { card, effectiveTier, fullSaAllowed, pov, phaseKind, bookSchools, radarEntry } = params;
  const surface = truncateCompact(card.personality?.surface, 45);
  const visualSignature = truncateCompact(card.appearance?.visualSignature, 40);

  if (effectiveTier === 'C') return {};
  if (effectiveTier === 'B' || !fullSaAllowed) {
    return {
      ...(surface ? { personality: { surface } } : {}),
      ...(visualSignature ? { visualSignature } : {}),
    };
  }

  const personality: OnStageCharacterPersonalitySlice = {};
  if (surface) personality.surface = surface;
  const socialMask = truncateCompact(card.personality?.socialMask, 60);
  if (socialMask) personality.socialMask = socialMask;
  if (isAuthorPov(pov)) {
    const innerTruth = truncateCompact(card.personality?.innerTruth, 60);
    if (innerTruth) personality.innerTruth = innerTruth;
  }

  const coreAbilities = cleanClampedList(card.abilities?.core, 2, 24);
  const abilityCost = truncateCompact(card.abilities?.cost, 55);
  const abilities: OnStageCharacterAbilitiesSlice | undefined =
    coreAbilities.length || abilityCost
      ? {
          ...(coreAbilities.length ? { core: coreAbilities } : {}),
          ...(abilityCost ? { cost: abilityCost } : {}),
        }
      : undefined;

  const cs = card.writingCheatSheet;
  const allowFirstImpression =
    !radarEntry ||
    radarEntry.highestRevealedLayer === null ||
    radarEntry.highestRevealedLayer === 'L1_hook';
  const firstImpression = allowFirstImpression
    ? truncateCompact(cs?.firstImpression, 40)
    : undefined;
  const recurringImagery = cleanClampedList(cs?.recurringImagery, 3, 20);
  const verbs = cleanClampedList(cs?.vocabulary?.verbs, 3, 12);
  const metaphors = cleanClampedList(cs?.vocabulary?.metaphors, 3, 20);
  const forbidden = cleanClampedList(cs?.vocabulary?.forbidden, 5, 16);
  const writingCheatSheet: OnStageCharacterCheatSheetSlice | undefined =
    firstImpression ||
    recurringImagery.length ||
    verbs.length ||
    metaphors.length ||
    forbidden.length
      ? {
          ...(firstImpression ? { firstImpression } : {}),
          ...(recurringImagery.length ? { recurringImagery } : {}),
          ...(verbs.length ? { verbs } : {}),
          ...(metaphors.length ? { metaphors } : {}),
          ...(forbidden.length ? { forbidden } : {}),
        }
      : undefined;

  const soulCraft = selectSoulCraftSlice(card.soulCraft, phaseKind);
  const effectiveSchools = resolveEffectiveCharacterSchools({
    bookSchools,
    characterOverride: card.designSchoolOverride,
  });
  const onionHint = radarEntry ? truncateCompact(radarEntry.preWriteOnionHint, 55) : undefined;

  return {
    ...(Object.keys(personality).length ? { personality } : {}),
    ...(visualSignature ? { visualSignature } : {}),
    ...(abilities ? { abilities } : {}),
    ...(writingCheatSheet ? { writingCheatSheet } : {}),
    ...(soulCraft ? { soulCraft } : {}),
    ...(effectiveSchools.length ? { effectiveSchools } : {}),
    ...(onionHint ? { onionHint } : {}),
  };
}

export function formatCharacterSchoolConstitutionSection(
  bookSchools?: readonly CharacterDesignSchoolId[],
): string | undefined {
  const active = resolveEffectiveCharacterSchools({ bookSchools });
  if (!active.length) return undefined;
  const lines = active.map((id) => {
    const def = CHARACTER_DESIGN_SCHOOLS[id];
    return `- 【${def.nameZh}】${def.preWriteLawsZh
      .slice(0, 3)
      .map((l) => l.replace(/。+$/, ''))
      .join('；')}。`;
  });
  return `### 生效角色设计学派操作律\n${lines.join('\n')}`;
}

export function formatExtendedMicroBibleLines(ch: ExtendedMicroBibleFields): string[] {
  const lines: string[] = [];
  if (ch.effectiveSchools?.length) {
    lines.push(
      `学派：${ch.effectiveSchools.map((id) => CHARACTER_DESIGN_SCHOOLS[id]?.nameZh ?? id).join(' + ')}`,
    );
  }
  if (ch.onionHint) lines.push(`剥壳：${ch.onionHint}`);
  if (ch.personality) {
    const layers = [
      ch.personality.surface ? `表=${ch.personality.surface}` : '',
      ch.personality.socialMask ? `面=${ch.personality.socialMask}` : '',
      ch.personality.innerTruth ? `核=${ch.personality.innerTruth}` : '',
    ].filter(Boolean);
    if (layers.length) lines.push(`表→面→核：${layers.join(' → ')}`);
  }
  if (ch.visualSignature) lines.push(`视觉签名：${ch.visualSignature}`);
  if (ch.abilities) {
    const parts = [
      ch.abilities.core?.length ? `核心=${ch.abilities.core.join('、')}` : '',
      ch.abilities.cost ? `代价=${ch.abilities.cost}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`能力代价：${parts.join('｜')}`);
  }
  if (ch.writingCheatSheet) {
    const cs = ch.writingCheatSheet;
    const parts = [
      cs.firstImpression ? `初见=${cs.firstImpression}` : '',
      cs.recurringImagery?.length ? `意象=${cs.recurringImagery.join('、')}` : '',
      cs.verbs?.length ? `动词=${cs.verbs.join('、')}` : '',
      cs.metaphors?.length ? `比喻=${cs.metaphors.join('、')}` : '',
      cs.forbidden?.length ? `【禁词=${cs.forbidden.join('、')}】` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`写作速查：${parts.join('｜')}`);
  }
  if (ch.soulCraft) {
    const sc = ch.soulCraft;
    const parts = [
      sc.arcType ? `弧型=${CHARACTER_ARC_TYPE_LABELS[sc.arcType] ?? sc.arcType}` : '',
      sc.readerHook ? `钩子=${sc.readerHook}` : '',
      sc.humanNoise ? `人性毛边=${sc.humanNoise}` : '',
      sc.beliefLieAndCage ? `谎言牢笼=${sc.beliefLieAndCage}` : '',
      sc.permanentHandicap ? `永久限制=${sc.permanentHandicap}` : '',
      sc.signatureMomentAndFinale ? `高光终局=${sc.signatureMomentAndFinale}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`魂艺锚点：${parts.join('｜')}`);
  }
  return lines;
}

export interface ContractSectionEntry {
  key: 'episode' | 'scenes' | 'characters' | 'relations' | 'phase';
  text: string;
}

function clampSectionText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const suffix = '\n…（已按分段配额裁剪）';
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}

/** Section-budgeted formatter keeping scenes, relation states, and phase ahead of character profiles. */
export function composeSectionedExecutionContractMarkdown(
  titleLine: string,
  sections: readonly ContractSectionEntry[],
  maxChars: number,
): string {
  const nonEmpty = sections.filter((s) => s.text.trim().length > 0);
  if (!nonEmpty.length) return '';
  const full = `${titleLine}\n\n${nonEmpty.map((s) => s.text).join('\n\n')}`;
  if (maxChars <= 0 || full.length <= maxChars) return full;

  const sepOverhead = 2 * nonEmpty.length;
  const bodyBudget = Math.max(0, maxChars - titleLine.length - sepOverhead);
  const byKey = new Map<ContractSectionEntry['key'], string>(nonEmpty.map((s) => [s.key, s.text]));
  const allocated = new Map<ContractSectionEntry['key'], number>();
  const protectedOrder: ContractSectionEntry['key'][] = ['relations', 'phase', 'scenes', 'episode'];
  let remaining = bodyBudget;

  for (const key of protectedOrder) {
    const raw = byKey.get(key);
    if (!raw) continue;
    const minShare =
      key === 'relations' || key === 'phase' ? raw.length : Math.min(raw.length, 1400);
    const give = Math.min(raw.length, Math.max(0, Math.min(remaining, Math.max(minShare, 0))));
    allocated.set(key, give);
    remaining -= give;
  }
  const charsText = byKey.get('characters');
  if (charsText) {
    const give = Math.min(charsText.length, Math.max(0, remaining));
    allocated.set('characters', give);
    remaining -= give;
  }
  for (const key of ['scenes', 'episode'] as const) {
    if (remaining <= 0) break;
    const raw = byKey.get(key);
    if (!raw) continue;
    const cur = allocated.get(key) ?? 0;
    const extra = Math.min(raw.length - cur, remaining);
    if (extra > 0) {
      allocated.set(key, cur + extra);
      remaining -= extra;
    }
  }

  const rendered = nonEmpty
    .map((s) => clampSectionText(s.text, allocated.get(s.key) ?? 0))
    .filter((t) => t.length > 0);
  return `${titleLine}\n\n${rendered.join('\n\n')}`;
}

export function formatCharacterPipelineRadarReminders(
  radar: CharacterPipelineRadarResult,
  maxItems = 5,
): string[] {
  const out: string[] = [];
  const push = (line: string) => {
    if (out.length < maxItems && !out.includes(line)) out.push(line);
  };
  for (const e of radar.characters) {
    if (e.needsL2WarmupBeforeDarkTurn) {
      push(`${e.characterName}(${e.characterId}) 缺L2日常蓄水（禁强发刀或越级破冰）`);
    }
  }
  for (const e of radar.characters) {
    if (e.longAbsent && e.chaptersSinceLastPresent !== null) {
      push(`${e.characterName}(${e.characterId}) 戏份失踪 ${e.chaptersSinceLastPresent} 章宜召回`);
    }
  }
  for (const e of radar.characters) {
    if (e.stagnantAtL1) {
      push(
        `${e.characterName}(${e.characterId}) 连续 ${e.chaptersAtCurrentLayer} 章停滞L1（宜给日常毛边）`,
      );
    }
  }
  for (const e of radar.characters) {
    if (e.sunflowerRisk) {
      push(`${e.characterName}(${e.characterId}) 非主角0关系边（向日葵倾向，宜补横向张力）`);
    }
  }
  return out;
}

export function buildCharacterSchoolRemediationQuestion(input: {
  checkId: string;
  context: string;
  details?: Record<string, unknown>;
  genre?: string;
  genreTags?: readonly string[];
}): {
  checkId: string;
  question: string;
  context: string;
  options: Array<{ id: string; label: string; description: string }>;
} {
  const rawRec = Array.isArray(input.details?.recommendedSchools)
    ? (input.details.recommendedSchools as unknown[])
    : recommendCharacterDesignSchools({ genre: input.genre, genreTags: input.genreTags });
  const picked: CharacterDesignSchoolId[] = [];
  for (const id of [...rawRec, 'classic_dramatic_web', 'catharsis_contrast_stage']) {
    if (
      typeof id === 'string' &&
      id in CHARACTER_DESIGN_SCHOOLS &&
      !picked.includes(id as CharacterDesignSchoolId)
    ) {
      picked.push(id as CharacterDesignSchoolId);
      if (picked.length >= 3) break;
    }
  }
  const options = picked.map((id, idx) => {
    const def = CHARACTER_DESIGN_SCHOOLS[id];
    return {
      id: `school:${id}`,
      label: `${def.nameZh}${idx === 0 ? '（题材推荐）' : ''}`,
      description: `灵感参考：${def.referenceArchetypeZh}；聚焦：${def.buildQuestionsZh[0]}。确认后写入 creative_philosophy.characterDesignSchools。`,
    };
  });
  options.push({
    id: 'school:custom',
    label: '自由选择其他学派组合（1 主 + 至多 1 副）',
    description:
      '可从全部 6 大学派（daily_bond_charm / mythic_curse_bond / structural_wound_dossier / catharsis_contrast_stage / toxic_defense_surgery / classic_dramatic_web）中任选 1–2 项组合或微调。',
  });
  return {
    checkId: input.checkId,
    question: '首章开写前尚未确立本书角色设计学派（1 主 + 至多 1 副），请选择：',
    context: input.context,
    options,
  };
}
