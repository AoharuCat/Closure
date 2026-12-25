import {
  CHARACTER_DESIGN_SCHOOLS,
  recommendCharacterDesignSchools,
  type CharacterDesignSchoolId,
} from './character-design-schools';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type { PreWriteCheckResult } from './pre-write-valve';

export interface TextModelConfiguredCheckInput {
  readonly hasConfiguredTextModel?: boolean;
  readonly configuredTextModelReason?: string;
}

/**
 * Evaluates `foundation.text_model_configured` as the first check in `book_foundation`.
 * - `hasConfiguredTextModel === false`: hard, unskippable Fail-Closed block.
 * - `hasConfiguredTextModel === true | undefined`: passes for backward compatibility with legacy callers/tests.
 */
export function evaluateTextModelConfiguredCheck(
  input: TextModelConfiguredCheckInput,
): PreWriteCheckResult {
  const configured = input.hasConfiguredTextModel !== false;
  if (configured) {
    return {
      domain: 'book_foundation',
      checkId: 'foundation.text_model_configured',
      passed: true,
      summaryZh: '文本生成模型已就绪，可进入写章链路。',
      suggestedTools: [],
    };
  }
  const reason = input.configuredTextModelReason?.trim() || 'no_configured_text_model';
  return {
    domain: 'book_foundation',
    checkId: 'foundation.text_model_configured',
    passed: false,
    remediationTrack: 'requires_author_input',
    authorQuestionHint:
      '当前尚未配置可用的文本生成模型，请先前往「设置 → 模型」完成配置或连通性验证后再开写。',
    summaryZh: '尚未配置可用的文本生成模型，无法启动写章链路（不可跳过）。',
    suggestedTools: ['open_model_settings'],
    details: {
      hardBlock: true,
      unskippable: true,
      reason,
    },
  };
}

export interface CharacterDesignSchoolCheckInput {
  readonly characterDesignSchoolEstablished?: boolean;
  readonly creativeBrief?: {
    readonly genre?: string;
    readonly genre_tags?: readonly string[];
    readonly creative_philosophy?: {
      readonly characterDesignSchools?: readonly CharacterDesignSchoolId[];
    };
  };
}

/**
 * Evaluates `foundation.character_design_school_established` on Chapter 1 / no existing chapters.
 * Mirrors `foundation.writing_style_established`:
 * - Non-first-chapter continuations skip the gate.
 * - Passes when `characterDesignSchoolEstablished === true` or `creative_philosophy.characterDesignSchools` is non-empty.
 * - Hard-blocks when `characterDesignSchoolEstablished === false` or `creative_philosophy` is provided without schools.
 * - Passes when both `characterDesignSchoolEstablished` and `creative_philosophy` are omitted (legacy unit tests).
 */
export function evaluateCharacterDesignSchoolCheck(
  input: CharacterDesignSchoolCheckInput,
  requiresFirstChapterGate: boolean,
): PreWriteCheckResult {
  const configuredSchools = input.creativeBrief?.creative_philosophy?.characterDesignSchools;
  const hasBookSchools = Array.isArray(configuredSchools) && configuredSchools.length > 0;
  const hasExplicitPhilosophy = input.creativeBrief?.creative_philosophy !== undefined;
  const resolvedEstablished =
    input.characterDesignSchoolEstablished !== undefined
      ? input.characterDesignSchoolEstablished
      : hasBookSchools
        ? true
        : hasExplicitPhilosophy
          ? false
          : true;
  const passed = !requiresFirstChapterGate || resolvedEstablished;

  if (passed) {
    return {
      domain: 'book_foundation',
      checkId: 'foundation.character_design_school_established',
      passed: true,
      summaryZh: resolvedEstablished
        ? '本书角色设计学派已确立，准许进入开写。'
        : '非首章续写（已有已写章节），跳过首章角色设计学派门禁。',
      suggestedTools: [],
    };
  }

  const recommendedSchools = recommendCharacterDesignSchools({
    genre: input.creativeBrief?.genre,
    genreTags: input.creativeBrief?.genre_tags,
  });
  const recommendedLabels = recommendedSchools
    .map((id) => `${CHARACTER_DESIGN_SCHOOLS[id].nameZh}（${id}）`)
    .join(' / ');

  return {
    domain: 'book_foundation',
    checkId: 'foundation.character_design_school_established',
    passed: false,
    remediationTrack: 'requires_author_input',
    authorQuestionHint: `首章开写前尚未确立本书角色设计学派（1 主 + 至多 1 副）。结合当前题材先验推荐：${recommendedLabels}（仅作推荐，可任选 6 大学派）。请与作者确认后调用 creative_brief_update 或 screenwriting_blueprint_commit 落盘 creative_philosophy.characterDesignSchools。`,
    summaryZh:
      '第 1 章（或尚无已有章节）开写前尚未确立本书角色设计学派，请先与作者对齐并落盘后再开写。',
    suggestedTools: ['ask_author', 'creative_brief_update'],
    details: {
      hardBlock: true,
      requiresCharacterSchoolConfirmation: true,
      recommendedSchools,
    },
  };
}

export type StructuralCharacterCard = AssetCard & {
  characterTier?: string;
  basics?: { functionalRole?: string } | null;
  personality?: { surface?: string; innerTruth?: string; personaApproach?: string } | null;
  desireAndBottomline?: { coreDesire?: string; coreFear?: string; oocAnchors?: string[] } | null;
  voice?: { speechStyle?: string; behaviorStyle?: string } | null;
  background?: { keyPastEvents?: string[] } | null;
  npcAutonomy?: { independentAgenda?: string; resourceCeiling?: string } | null;
  appearance?: { visualSignature?: string } | null;
  soulCraft?: {
    readerHook?: string;
    humanNoise?: string;
    beliefLieAndCage?: string;
    permanentHandicap?: string;
    arcType?: string;
    signatureMomentAndFinale?: string;
  } | null;
};

function hasNonEmptyText(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Checks S/A minimal `soulCraft` required core anchors:
 * - S & A: `soulCraft.readerHook` and `soulCraft.arcType` required.
 * - S: at least one of `soulCraft.humanNoise` or `soulCraft.beliefLieAndCage` required.
 */
export function inspectSoulCraftMissingAnchors(
  card: StructuralCharacterCard,
  effectiveTier: 'S' | 'A',
  enforceSoulCraftCore = true,
): string[] {
  if (!enforceSoulCraftCore) return [];
  const missing: string[] = [];
  if (!hasNonEmptyText(card.soulCraft?.readerHook)) {
    missing.push('soulCraft.readerHook');
  }
  if (!hasNonEmptyText(card.soulCraft?.arcType)) {
    missing.push('soulCraft.arcType');
  }
  if (
    effectiveTier === 'S' &&
    !hasNonEmptyText(card.soulCraft?.humanNoise) &&
    !hasNonEmptyText(card.soulCraft?.beliefLieAndCage)
  ) {
    missing.push('soulCraft.humanNoise/beliefLieAndCage');
  }
  return missing;
}
