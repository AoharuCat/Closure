import { truncateCompactText, type AssetCard } from '@closure/shared-contracts';

/** 从已通过 POV 与双轨过滤的角色卡提炼魂骨/白描字段（三项全空零输出，封顶 340 字/4 角色）。 */
export function compileCharacterCraftAnchorsBlock(params: {
  assetCards: readonly AssetCard[];
  presentCardIds?: ReadonlySet<string>;
  onStageNames?: readonly string[];
  maxChars?: number;
}): string | undefined {
  const { assetCards, presentCardIds, onStageNames, maxChars = 340 } = params;
  if (assetCards.length === 0 || maxChars <= 24) return undefined;

  const hasPresentIds = Boolean(presentCardIds && presentCardIds.size > 0);
  const onStageNameSet = new Set(
    (onStageNames ?? []).map((n) => n.trim()).filter((n) => n.length > 0),
  );
  const hasStageFilter = hasPresentIds || onStageNameSet.size > 0;

  const tierScore = (card: AssetCard): number => {
    if (card.type !== 'character') return 9;
    if (card.characterTier === 'S') return 0;
    if (card.characterTier === 'A') return 1;
    if (card.tier === 'core') return 2;
    if (card.characterTier === 'B') return 3;
    return 4;
  };

  const candidates: Array<{ card: Extract<AssetCard, { type: 'character' }>; parts: string[] }> =
    [];
  for (const card of assetCards) {
    if (card.type !== 'character') continue;
    if (hasStageFilter) {
      const matchedById = hasPresentIds && presentCardIds!.has(card.id);
      const matchedByName = onStageNameSet.size > 0 && onStageNameSet.has(card.name.trim());
      if (!matchedById && !matchedByName) continue;
    }

    const parts: string[] = [];
    const socialMask = card.personality?.socialMask?.trim();
    if (socialMask) {
      parts.push(`假面:${truncateCompactText(socialMask, 48)}`);
    }
    const ironicProp = card.appearance?.ironicProp?.trim();
    if (ironicProp) {
      parts.push(`私物:${truncateCompactText(ironicProp, 42)}`);
    }
    const idle = card.appearance?.idleActions;
    if (idle) {
      const idleParts: string[] = [];
      const relaxed = idle.relaxed?.trim();
      const tenseOrLying = idle.tenseOrLying?.trim();
      const combatResolve = idle.combatResolve?.trim();
      if (relaxed) idleParts.push(`松弛:${truncateCompactText(relaxed, 34)}`);
      if (tenseOrLying) idleParts.push(`防御:${truncateCompactText(tenseOrLying, 34)}`);
      if (combatResolve) idleParts.push(`决断:${truncateCompactText(combatResolve, 34)}`);
      if (idleParts.length > 0) {
        parts.push(`待机[${idleParts.join('/')}]`);
      }
    }
    if (parts.length > 0) {
      candidates.push({ card, parts });
    }
  }

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => tierScore(a.card) - tierScore(b.card));

  const lines: string[] = ['【人物假面/私物/待机微动作】'];
  for (const item of candidates.slice(0, 4)) {
    lines.push(`- ${item.card.name}：${item.parts.join('｜')}`);
  }
  return truncateCompactText(lines.join('\n'), maxChars);
}
