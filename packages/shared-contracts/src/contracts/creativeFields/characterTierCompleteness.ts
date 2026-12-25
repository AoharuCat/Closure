import { isPlainRecord } from '../../utils/pureHelpers';
import type { CharacterTier } from './assetCardDomainFields';
import type { AssetCard } from './assetCardUnionSchema';

export type CharacterAssetCard = Extract<AssetCard, { type: 'character' }>;

export interface CharacterAnchorIssue {
  anchorKey: string;
  labelZh: string;
  suggestedFieldPaths: string[];
}

export interface CharacterTierCompletenessResult {
  characterId: string;
  characterName: string;
  tier: CharacterTier;
  complete: boolean;
  requiredCount: number;
  satisfiedCount: number;
  missingAnchors: string[];
  missingAnchorLabelsZh: string[];
  missingDetails: CharacterAnchorIssue[];
}

function hasNonEmptyStr(val: unknown): boolean {
  return typeof val === 'string' && val.trim().length > 0;
}

function hasNonEmptyStrArray(val: unknown): boolean {
  return (
    Array.isArray(val) && val.some((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

function extractCurveCharacterIds(growthCurves?: unknown): Set<string> {
  const ids = new Set<string>();
  if (!growthCurves) return ids;
  if (Array.isArray(growthCurves)) {
    for (const item of growthCurves) {
      if (
        isPlainRecord(item) &&
        hasNonEmptyStr(item.character_id) &&
        typeof item.start_state === 'string'
      ) {
        ids.add((item.character_id as string).trim());
      }
    }
    return ids;
  }
  if (isPlainRecord(growthCurves)) {
    if (hasNonEmptyStr(growthCurves.character_id) && typeof growthCurves.start_state === 'string') {
      ids.add((growthCurves.character_id as string).trim());
      return ids;
    }
    for (const [k, v] of Object.entries(growthCurves)) {
      if (isPlainRecord(v) && typeof v.start_state === 'string') {
        const cid = hasNonEmptyStr(v.character_id) ? (v.character_id as string).trim() : k.trim();
        if (cid) ids.add(cid);
      }
    }
  }
  return ids;
}

const PROTAGONIST_ROLE_MARKERS = ['主角', '男主', '女主', '双主', '第一主角', '核心主角'] as const;

/**
 * 解析角色卡的生效 S/A/B/C 层级：
 * - 显式标注 `card.characterTier` 优先；
 * - 未显式标注时按成长弧绑定、主角标签、`npcAutonomy` / 马甲与 `tier` 确定性回推。
 */
export function resolveEffectiveCharacterTier(
  inputCard: (Pick<CharacterAssetCard, 'id'> & Partial<CharacterAssetCard>) | AssetCard,
  growthCurves?: unknown,
): CharacterTier {
  const card = inputCard as Pick<CharacterAssetCard, 'id'> & Partial<CharacterAssetCard>;
  if (
    card.characterTier === 'S' ||
    card.characterTier === 'A' ||
    card.characterTier === 'B' ||
    card.characterTier === 'C'
  ) {
    return card.characterTier;
  }

  const curveIds = extractCurveCharacterIds(growthCurves);
  if (curveIds.has(card.id)) return 'S';

  const storyFn = card.narrative?.storyFunction?.trim() ?? '';
  const funcRole = card.basics?.functionalRole?.trim() ?? '';
  const tags = Array.isArray(card.tags) ? card.tags : [];
  const isProtagonistMarked = PROTAGONIST_ROLE_MARKERS.some(
    (kw) => storyFn.includes(kw) || funcRole.includes(kw) || tags.some((t) => t.includes(kw)),
  );
  if (isProtagonistMarked) return 'S';

  const hasAutonomy = Boolean(
    card.npcAutonomy &&
      (hasNonEmptyStr(card.npcAutonomy.independentAgenda) ||
        hasNonEmptyStr(card.npcAutonomy.localSuperiority) ||
        hasNonEmptyStr(card.npcAutonomy.resourceCeiling) ||
        hasNonEmptyStr(card.npcAutonomy.flipPrerequisites)),
  );
  const hasMasquerade =
    Array.isArray(card.masqueradeIdentities) && card.masqueradeIdentities.length > 0;
  if (card.tier === 'core' || hasAutonomy || hasMasquerade) {
    return 'A';
  }

  const hasDeepPersona =
    hasNonEmptyStr(card.desireAndBottomline?.coreDesire) ||
    hasNonEmptyStrArray(card.personality?.coreTraits) ||
    hasNonEmptyStr(card.personality?.innerTruth);

  if (card.tier === 'micro') {
    return hasDeepPersona ? 'B' : 'C';
  }

  return hasDeepPersona ? 'A' : 'B';
}

/**
 * 按 S/A/B/C 四级人物建构纪律逐项核查缺失锚点（供写前总阀门与角色工坊 UI 共用）：
 * - `S`：6 大卡片立体锚点 + 独立 `growth_curve`（共 7 项）；
 * - `A`：4 大结构锚点（含防降智独立生存线 `npcAutonomy`）；
 * - `B`：3 项点状功能锚点；
 * - `C`：3 项极简具名龙套要素（姓名 + 功能身份 + 一句特征/立场）。
 */
export function checkCharacterTierCompleteness(
  inputCard: (Pick<CharacterAssetCard, 'id' | 'name'> & Partial<CharacterAssetCard>) | AssetCard,
  growthCurves?: unknown,
): CharacterTierCompletenessResult {
  const card = inputCard as Pick<CharacterAssetCard, 'id' | 'name'> & Partial<CharacterAssetCard>;
  const tier = resolveEffectiveCharacterTier(card, growthCurves);
  const curveIds = extractCurveCharacterIds(growthCurves);
  const checks: Array<{ ok: boolean; issue: CharacterAnchorIssue }> = [];

  if (tier === 'S') {
    checks.push(
      {
        ok:
          hasNonEmptyStr(card.desireAndBottomline?.coreDesire) &&
          (hasNonEmptyStr(card.desireAndBottomline?.coreFear) ||
            hasNonEmptyStrArray(card.desireAndBottomline?.oocAnchors)),
        issue: {
          anchorKey: 'desire_and_bottomline',
          labelZh: '核心欲望与底线OOC锚点',
          suggestedFieldPaths: [
            'desireAndBottomline.coreDesire',
            'desireAndBottomline.coreFear',
            'desireAndBottomline.oocAnchors',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.personality?.coreTraits) &&
          (hasNonEmptyStr(card.personality?.surface) ||
            hasNonEmptyStr(card.personality?.socialMask) ||
            hasNonEmptyStr(card.personality?.innerTruth) ||
            hasNonEmptyStr(card.personality?.personaApproach)),
        issue: {
          anchorKey: 'persona_and_traits',
          labelZh: '立体性格特征与表里反差/人设抓手',
          suggestedFieldPaths: [
            'personality.coreTraits',
            'personality.surface',
            'personality.socialMask',
            'personality.innerTruth',
            'personality.personaApproach',
          ],
        },
      },
      {
        ok: hasNonEmptyStr(card.voice?.speechStyle) || hasNonEmptyStr(card.voice?.behaviorStyle),
        issue: {
          anchorKey: 'voice_signature',
          labelZh: '声纹说话风格与言行习惯',
          suggestedFieldPaths: ['voice.speechStyle', 'voice.behaviorStyle'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.appearance?.attireAndDemeanor) ||
          hasNonEmptyStr(card.appearance?.habitualGesture) ||
          hasNonEmptyStr(card.appearance?.ironicProp) ||
          hasNonEmptyStr(card.appearance?.idleActions?.relaxed) ||
          hasNonEmptyStr(card.appearance?.idleActions?.tenseOrLying) ||
          hasNonEmptyStr(card.appearance?.idleActions?.combatResolve) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression),
        issue: {
          anchorKey: 'appearance_signature',
          labelZh: '标志外貌神态或第一印象锚点',
          suggestedFieldPaths: [
            'appearance.visualSignature',
            'appearance.attireAndDemeanor',
            'appearance.habitualGesture',
            'appearance.ironicProp',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.abilities?.core) ||
          hasNonEmptyStr(card.abilities?.cost) ||
          hasNonEmptyStrArray(card.background?.keyPastEvents),
        issue: {
          anchorKey: 'abilities_or_backstory',
          labelZh: '能力代价边界或关键过往经历',
          suggestedFieldPaths: ['abilities.core', 'abilities.cost', 'background.keyPastEvents'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.narrative?.storyFunction) ||
          hasNonEmptyStr(card.narrative?.coreConflict) ||
          hasNonEmptyStr(card.basics?.functionalRole),
        issue: {
          anchorKey: 'narrative_function',
          labelZh: '叙事功能与核心冲突定位',
          suggestedFieldPaths: [
            'narrative.storyFunction',
            'narrative.coreConflict',
            'basics.functionalRole',
          ],
        },
      },
      {
        ok: curveIds.has(card.id),
        issue: {
          anchorKey: 'growth_curve',
          labelZh: '独立人物成长曲线',
          suggestedFieldPaths: ['growth_curve'],
        },
      },
    );
  } else if (tier === 'A') {
    checks.push(
      {
        ok:
          hasNonEmptyStr(card.basics?.functionalRole) ||
          hasNonEmptyStr(card.narrative?.storyFunction) ||
          hasNonEmptyStr(card.summary),
        issue: {
          anchorKey: 'functional_role',
          labelZh: '八类功能人物定位或角色概要',
          suggestedFieldPaths: ['basics.functionalRole', 'narrative.storyFunction', 'summary'],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.personality?.coreTraits) ||
          hasNonEmptyStr(card.personality?.personaApproach) ||
          hasNonEmptyStr(card.desireAndBottomline?.coreDesire),
        issue: {
          anchorKey: 'core_persona_or_desire',
          labelZh: '鲜明性格特征或核心欲望',
          suggestedFieldPaths: [
            'personality.coreTraits',
            'personality.personaApproach',
            'desireAndBottomline.coreDesire',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.npcAutonomy?.independentAgenda) ||
          hasNonEmptyStr(card.npcAutonomy?.localSuperiority) ||
          hasNonEmptyStr(card.npcAutonomy?.resourceCeiling),
        issue: {
          anchorKey: 'npc_autonomy',
          labelZh: '配角独立生存线与防降智锚点',
          suggestedFieldPaths: [
            'npcAutonomy.independentAgenda',
            'npcAutonomy.localSuperiority',
            'npcAutonomy.resourceCeiling',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.voice?.speechStyle) ||
          hasNonEmptyStr(card.voice?.behaviorStyle) ||
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression),
        issue: {
          anchorKey: 'distinct_voice_or_visual',
          labelZh: '辨识度声线或标志外貌记忆点',
          suggestedFieldPaths: [
            'voice.speechStyle',
            'appearance.visualSignature',
            'writingCheatSheet.firstImpression',
          ],
        },
      },
    );
  } else if (tier === 'B') {
    checks.push(
      {
        ok:
          hasNonEmptyStr(card.basics?.functionalRole) ||
          hasNonEmptyStr(card.narrative?.storyFunction) ||
          hasNonEmptyStr(card.basics?.occupation),
        issue: {
          anchorKey: 'functional_role',
          labelZh: '剧情推动功能或身份职业',
          suggestedFieldPaths: [
            'basics.functionalRole',
            'narrative.storyFunction',
            'basics.occupation',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.personality?.coreTraits) ||
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression) ||
          hasNonEmptyStr(card.summary),
        issue: {
          anchorKey: 'point_trait',
          labelZh: '一句话鲜明特征或概要',
          suggestedFieldPaths: ['summary', 'appearance.visualSignature', 'personality.coreTraits'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.desireAndBottomline?.coreDesire) ||
          hasNonEmptyStr(card.narrative?.coreConflict) ||
          hasNonEmptyStr(card.npcAutonomy?.independentAgenda) ||
          hasNonEmptyStr(card.voice?.speechStyle),
        issue: {
          anchorKey: 'stance_or_purpose',
          labelZh: '当前立场或行动目的',
          suggestedFieldPaths: [
            'desireAndBottomline.coreDesire',
            'narrative.coreConflict',
            'npcAutonomy.independentAgenda',
          ],
        },
      },
    );
  } else {
    checks.push(
      {
        ok: hasNonEmptyStr(card.name),
        issue: {
          anchorKey: 'name',
          labelZh: '角色姓名或称谓',
          suggestedFieldPaths: ['name'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.basics?.functionalRole) ||
          hasNonEmptyStr(card.basics?.occupation) ||
          hasNonEmptyStr(card.narrative?.storyFunction),
        issue: {
          anchorKey: 'functional_identity',
          labelZh: '功能身份定位',
          suggestedFieldPaths: [
            'basics.functionalRole',
            'basics.occupation',
            'narrative.storyFunction',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.summary) ||
          hasNonEmptyStrArray(card.personality?.coreTraits) ||
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression),
        issue: {
          anchorKey: 'one_line_trait_stance',
          labelZh: '一句话特征或背景立场',
          suggestedFieldPaths: ['summary', 'appearance.visualSignature'],
        },
      },
    );
  }

  const missingDetails = checks.filter((c) => !c.ok).map((c) => c.issue);
  const satisfiedCount = checks.length - missingDetails.length;
  return {
    characterId: card.id,
    characterName: card.name,
    tier,
    complete: missingDetails.length === 0,
    requiredCount: checks.length,
    satisfiedCount,
    missingAnchors: missingDetails.map((d) => d.anchorKey),
    missingAnchorLabelsZh: missingDetails.map((d) => d.labelZh),
    missingDetails,
  };
}
