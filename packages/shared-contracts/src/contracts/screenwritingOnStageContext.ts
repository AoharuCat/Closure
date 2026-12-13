import type {
  AssetCard,
  CharacterAddressEntry,
  EmotionalOpenness,
  GrowthCurve,
  RelationshipGraph,
} from './creative-fields';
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

export interface OnStageCharacterMicroBible {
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

  return charCards.map((card) => {
    const curve = curveByCharId.get(card.id);
    const voice = pickCleanObj(card.voice, ['speechStyle', 'behaviorStyle']);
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
      ...(cleanStr(card.basics?.functionalRole)
        ? { functionalRole: cleanStr(card.basics?.functionalRole) }
        : {}),
      ...(card.dramaticBone ? { dramaticBone: card.dramaticBone } : {}),
      ...(curve?.fourBeatJourney ? { fourBeatJourney: curve.fourBeatJourney } : {}),
      ...(voice ? { voice } : {}),
      ...(appearance ? { appearance } : {}),
      ...(desireAndBottomline ? { desireAndBottomline } : {}),
      ...(fanficCanon ? { fanficCanon } : {}),
      presentAddressMatrix: (card.namingProfile?.addressMatrix ?? []).filter((e) =>
        isPresentOther(card.id, e),
      ),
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
