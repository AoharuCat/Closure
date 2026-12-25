import type { CharacterDesignSchoolId } from './character-design-schools';
import type { CharacterPipelineRadarResult } from './character-pipeline-radar';
import {
  buildExtendedMicroBibleFields,
  formatExtendedMicroBibleLines,
  resolveOnStageEffectiveTier,
  type ExtendedMicroBibleFields,
  type ScenePhaseKind,
} from './characterSchoolContextHelpers';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type { CharacterAddressEntry } from './creativeFields/assetCardDomainFields';
import type { EmotionalOpenness, RelationshipGraph } from './creativeFields/relationshipGraph';
import type { GrowthCurve } from './creativeFields/curvesAndInfoRelease';
import type { NarrativePov } from './read-context';
import type { DramaticBone, FourBeatJourney } from './screenwritingBlueprint';
import { RELATION_ADVANCE_CAP_LABELS, type RelationAdvanceCap } from './screenwritingRelationCap';

export function cleanStr(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

export function cleanStrList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(cleanStr).filter((s): s is string => s !== undefined) : [];
}

export function pickCleanObj<T extends Record<string, unknown>, K extends keyof T>(
  raw: T | null | undefined,
  keys: readonly K[],
): Partial<Record<K, string>> | undefined {
  if (!raw) return undefined;
  const out: Partial<Record<K, string>> = {};
  let has = false;
  for (const k of keys) {
    const s = cleanStr(raw[k]);
    if (s) {
      out[k] = s;
      has = true;
    }
  }
  return has ? out : undefined;
}

export interface OnStageCharacterMicroBible extends ExtendedMicroBibleFields {
  characterId: string;
  name: string;
  characterTier?: string;
  functionalRole?: string;
  dramaticBone?: DramaticBone;
  fourBeatJourney?: FourBeatJourney;
  voice?: { speechStyle?: string; behaviorStyle?: string };
  appearance?: {
    attireAndDemeanor?: string;
    habitualGesture?: string;
    ironicProp?: string;
    idleActions?: { relaxed?: string; tenseOrLying?: string; combatResolve?: string };
  };
  desireAndBottomline?: { coreDesire?: string; coreFear?: string; oocAnchors?: string[] };
  fanficCanon?: { canonRef?: string; consistency?: string; deviation?: string };
  presentAddressMatrix: CharacterAddressEntry[];
}

export interface CompileOnStageCharactersOptions {
  pov?: NarrativePov;
  phaseKind?: ScenePhaseKind;
  bookSchools?: readonly CharacterDesignSchoolId[];
  radar?: CharacterPipelineRadarResult | null;
}

export interface CompiledOnStageRelationState {
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  relationType: string;
  label?: string;
  direction?: 'directed' | 'symmetric' | 'unknown';
  emotionalOpenness: EmotionalOpenness;
}

export const EMOTIONAL_OPENNESS_LABELS: Readonly<Record<EmotionalOpenness, string>> = {
  open: '敞开（愿直白沟通或亲近）',
  guarded: '戒备（外松内紧、保留防线）',
  ajar: '半掩（松动一线、借势留缝）',
  closed: '紧闭（拒绝交心、刻意疏离）',
};

export function compileOnStageCharacters(
  presentIds: readonly string[],
  assetCards: ReadonlyArray<AssetCard> | null | undefined,
  growthCurves: ReadonlyArray<GrowthCurve> | null | undefined,
  options?: CompileOnStageCharactersOptions,
): OnStageCharacterMicroBible[] {
  if (!assetCards?.length || !presentIds.length) return [];
  const presentSet = new Set(presentIds);
  const charCards = assetCards.filter(
    (card): card is Extract<AssetCard, { type: 'character' }> =>
      card.type === 'character' && presentSet.has(card.id),
  );
  if (!charCards.length) return [];

  const curveByCharId = new Map<string, GrowthCurve>();
  for (const c of growthCurves ?? []) if (c.character_id) curveByCharId.set(c.character_id, c);

  const charTokens = new Map<string, Set<string>>();
  for (const card of charCards) {
    const tokens = new Set<string>([card.id.trim().toLowerCase(), card.name.trim().toLowerCase()]);
    for (const alias of card.basics?.aliases ?? []) {
      const s = cleanStr(alias);
      if (s) tokens.add(s.toLowerCase());
    }
    charTokens.set(card.id, tokens);
  }
  const isPresentOther = (selfId: string, entry: CharacterAddressEntry): boolean => {
    const spId = cleanStr(entry.speakerId)?.toLowerCase();
    const spLabel = cleanStr(entry.speakerLabel)?.toLowerCase();
    for (const [otherId, tokens] of charTokens.entries()) {
      if (otherId !== selfId && ((spId && tokens.has(spId)) || (spLabel && tokens.has(spLabel))))
        return true;
    }
    return false;
  };

  const rankedSa = charCards
    .map((card, idx) => ({ card, idx, tier: resolveOnStageEffectiveTier(card) }))
    .filter((entry) => entry.tier === 'S' || entry.tier === 'A')
    .sort((a, b) => (a.tier === b.tier ? a.idx - b.idx : a.tier === 'S' ? -1 : 1));
  const fullSaIds = new Set(rankedSa.slice(0, 4).map((entry) => entry.card.id));

  return charCards.map((card) => {
    const effectiveTier = resolveOnStageEffectiveTier(card);
    const fullSaAllowed = fullSaIds.has(card.id);
    const presentAddressMatrix = (card.namingProfile?.addressMatrix ?? []).filter((e) =>
      isPresentOther(card.id, e),
    );
    const functionalRole = cleanStr(card.basics?.functionalRole);
    const voice = pickCleanObj(card.voice, ['speechStyle', 'behaviorStyle']);

    if (effectiveTier === 'C') {
      const speechOnly = voice?.speechStyle ? { speechStyle: voice.speechStyle } : undefined;
      return {
        characterId: card.id,
        name: card.name,
        ...(card.characterTier ? { characterTier: card.characterTier } : {}),
        ...(functionalRole ? { functionalRole } : {}),
        ...(speechOnly ? { voice: speechOnly } : {}),
        presentAddressMatrix,
      };
    }

    const extended = buildExtendedMicroBibleFields({
      card,
      effectiveTier,
      fullSaAllowed,
      pov: options?.pov,
      phaseKind: options?.phaseKind ?? 'balanced',
      bookSchools: options?.bookSchools,
      radarEntry: options?.radar?.byCharacterId[card.id],
    });

    if (effectiveTier === 'B' || !fullSaAllowed) {
      const coreDesire = cleanStr(card.desireAndBottomline?.coreDesire);
      return {
        characterId: card.id,
        name: card.name,
        ...(card.characterTier ? { characterTier: card.characterTier } : {}),
        ...(functionalRole ? { functionalRole } : {}),
        ...(voice ? { voice } : {}),
        ...(coreDesire ? { desireAndBottomline: { coreDesire } } : {}),
        ...extended,
        presentAddressMatrix,
      };
    }

    const curve = curveByCharId.get(card.id);
    const appBase = pickCleanObj(card.appearance, [
      'attireAndDemeanor',
      'habitualGesture',
      'ironicProp',
    ]);
    const appearance =
      appBase || card.appearance?.idleActions
        ? {
            ...(appBase ?? {}),
            ...(card.appearance?.idleActions ? { idleActions: card.appearance.idleActions } : {}),
          }
        : undefined;
    const dabBase = pickCleanObj(card.desireAndBottomline, ['coreDesire', 'coreFear']);
    const oocAnchors = cleanStrList(card.desireAndBottomline?.oocAnchors);
    const desireAndBottomline =
      dabBase || oocAnchors.length
        ? { ...(dabBase ?? {}), ...(oocAnchors.length ? { oocAnchors } : {}) }
        : undefined;
    const fanficCanon = pickCleanObj(card.fanficCanon, ['canonRef', 'consistency', 'deviation']);

    return {
      characterId: card.id,
      name: card.name,
      ...(card.characterTier ? { characterTier: card.characterTier } : {}),
      ...(functionalRole ? { functionalRole } : {}),
      ...(card.dramaticBone ? { dramaticBone: card.dramaticBone } : {}),
      ...(curve?.fourBeatJourney ? { fourBeatJourney: curve.fourBeatJourney } : {}),
      ...(voice ? { voice } : {}),
      ...(appearance ? { appearance } : {}),
      ...(desireAndBottomline ? { desireAndBottomline } : {}),
      ...(fanficCanon ? { fanficCanon } : {}),
      ...extended,
      presentAddressMatrix,
    };
  });
}

export function compileOnStageRelationStates(
  presentIds: readonly string[],
  relationshipGraph: RelationshipGraph | null | undefined,
  assetCards: ReadonlyArray<AssetCard> | null | undefined,
): CompiledOnStageRelationState[] {
  if (!relationshipGraph?.edges?.length || presentIds.length < 2) return [];
  const presentSet = new Set(presentIds);
  const nodeToCard = new Map<string, string>();
  const nameById = new Map<string, string>();
  for (const card of assetCards ?? []) {
    if (card.id && card.name) nameById.set(card.id, card.name);
  }
  for (const node of relationshipGraph.nodes ?? []) {
    if (node.id && node.assetCardId) nodeToCard.set(node.id, node.assetCardId);
    if (node.assetCardId && node.label && !nameById.has(node.assetCardId)) {
      nameById.set(node.assetCardId, node.label);
    }
  }
  const out: CompiledOnStageRelationState[] = [];
  const seen = new Set<string>();
  for (const edge of relationshipGraph.edges) {
    if (!edge.emotionalOpenness) continue;
    const fromId = nodeToCard.get(edge.from) ?? edge.from;
    const toId = nodeToCard.get(edge.to) ?? edge.to;
    if (!presentSet.has(fromId) || !presentSet.has(toId) || fromId === toId) continue;
    const key = `${fromId}->${toId}:${edge.relationType}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      fromId,
      fromName: nameById.get(fromId) ?? fromId,
      toId,
      toName: nameById.get(toId) ?? toId,
      relationType: edge.relationType,
      ...(cleanStr(edge.label) ? { label: cleanStr(edge.label) } : {}),
      ...(edge.direction ? { direction: edge.direction } : {}),
      emotionalOpenness: edge.emotionalOpenness,
    });
  }
  return out;
}

export function formatRelationAdvanceCapLine(cap: RelationAdvanceCap, note?: string): string {
  const capLabel = RELATION_ADVANCE_CAP_LABELS[cap] ?? cap;
  const capNote = cleanStr(note);
  return `- 关系推进阀门：${capLabel}${capNote ? `（${capNote}）` : ''}`;
}

export function formatOnStageRelationStatesMarkdown(
  states: readonly CompiledOnStageRelationState[],
): string {
  const relLines = states.map((r) => {
    const arrow = r.direction === 'directed' ? '→' : '↔';
    return `- ${r.fromName} ${arrow} ${r.toName}（${r.label || r.relationType}）：心防开合=${EMOTIONAL_OPENNESS_LABELS[r.emotionalOpenness] ?? r.emotionalOpenness}`;
  });
  return `### 三之二、在场角色关系开合态\n${relLines.join('\n')}`;
}

export function formatCharacterMicroBibleBlock(ch: OnStageCharacterMicroBible): string {
  const header = `- **${ch.name}**（${ch.characterId}${ch.characterTier ? ` · ${ch.characterTier}级` : ''}${ch.functionalRole ? ` · ${ch.functionalRole}` : ''}）`;
  const parts: string[] = [...formatExtendedMicroBibleLines(ch)];
  const pushPairs = (prefix: string, pairs: ReadonlyArray<readonly [string, unknown]>) => {
    const items = pairs.reduce<string[]>((acc, [k, v]) => {
      const s = cleanStr(v);
      if (s) acc.push(`${k}=${s}`);
      return acc;
    }, []);
    if (items.length) parts.push(`${prefix}${items.join('；')}`);
  };
  if (ch.dramaticBone) {
    pushPairs('戏剧根骨：', [
      ['生理', ch.dramaticBone.physiology],
      ['社会', ch.dramaticBone.sociology],
      ['心理', ch.dramaticBone.psychology],
      ['致命缺陷', ch.dramaticBone.dramaticFlaw],
      ['隐性需要', ch.dramaticBone.coreNeed],
    ]);
  }
  if (ch.fourBeatJourney) {
    const j = [
      ch.fourBeatJourney.origin,
      ch.fourBeatJourney.transition,
      ch.fourBeatJourney.turn,
      ch.fourBeatJourney.destination,
    ]
      .map(cleanStr)
      .filter(Boolean);
    if (j.length) parts.push(`四拍弧光：${j.join(' → ')}`);
  }
  if (ch.voice) {
    pushPairs('声线行为：', [
      ['口吻', ch.voice.speechStyle],
      ['举止', ch.voice.behaviorStyle],
    ]);
  }
  if (ch.appearance) {
    pushPairs('体态与微动作：', [
      ['仪态', ch.appearance.attireAndDemeanor],
      ['习惯动作', ch.appearance.habitualGesture],
      ['反讽道具', ch.appearance.ironicProp],
      ['松弛待机', ch.appearance.idleActions?.relaxed],
      ['防备破绽', ch.appearance.idleActions?.tenseOrLying],
      ['决断起手', ch.appearance.idleActions?.combatResolve],
    ]);
  }
  if (ch.desireAndBottomline) {
    const d = [
      cleanStr(ch.desireAndBottomline.coreDesire)
        ? `欲望=${cleanStr(ch.desireAndBottomline.coreDesire)}`
        : '',
      cleanStr(ch.desireAndBottomline.coreFear)
        ? `恐惧=${cleanStr(ch.desireAndBottomline.coreFear)}`
        : '',
      ch.desireAndBottomline.oocAnchors?.length
        ? `严禁OOC=${ch.desireAndBottomline.oocAnchors.join('、')}`
        : '',
    ].filter(Boolean);
    if (d.length) parts.push(`欲惧底线：${d.join('；')}`);
  }
  if (ch.presentAddressMatrix.length) {
    parts.push(
      `在场称呼红线：${ch.presentAddressMatrix.map((a) => `${a.speakerLabel}称其「${a.address}」${cleanStr(a.context) ? `(${cleanStr(a.context)})` : ''}`).join('；')}`,
    );
  }
  if (ch.fanficCanon) {
    pushPairs('同人原作锚：', [
      ['原作', ch.fanficCanon.canonRef],
      ['锚定', ch.fanficCanon.consistency],
      ['合理偏离', ch.fanficCanon.deviation],
    ]);
  }
  return parts.length ? `${header}\n  ${parts.join('\n  ')}` : header;
}
