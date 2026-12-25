import {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  LEGACY_STYLE_SUITE_ID_ALIASES,
  STYLE_STAGE_SLOTS,
  applyStyleSuiteToWritingRulesConfig,
  getActiveStyleSuiteId,
  isR18UnlockedProfile,
  isWritingStyleEstablished,
  resolveCanonicalStyleSuiteId,
  resolveEffectiveVolumeTitleRule,
  resolveStageStyleCard,
  swapSingleSlotStyleCard,
  type BuiltInStyleSuite,
  type BuiltInTitlePreset,
  type FiveStageStyleConfig,
  type StyleStageSlot,
  type WhiteBoxStyleCard,
  type WritingRulesConfig,
} from '@closure/shared-contracts';

// Wave 10.2: 100% single-source re-export from @closure/shared-contracts
// (eliminates frontend/agent drift and preserves lossless legacy suite ID aliasing).
export {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  LEGACY_STYLE_SUITE_ID_ALIASES,
  isR18UnlockedProfile,
  isWritingStyleEstablished,
  resolveCanonicalStyleSuiteId,
  type BuiltInStyleSuite,
  type BuiltInTitlePreset,
};

export function resolveStageCard(
  fiveStage: FiveStageStyleConfig | undefined,
  slot: StyleStageSlot,
): WhiteBoxStyleCard {
  return resolveStageStyleCard(fiveStage, slot);
}

export function getActiveSuiteId(fiveStage: FiveStageStyleConfig | undefined): string | null {
  return getActiveStyleSuiteId(fiveStage);
}

export function applySuiteToConfig(
  config: WritingRulesConfig,
  suiteId: string,
): WritingRulesConfig {
  return applyStyleSuiteToWritingRulesConfig(config, suiteId);
}

export function swapSingleSlotCard(
  config: WritingRulesConfig,
  slot: StyleStageSlot,
  sourceSuiteId: string,
): WritingRulesConfig {
  return swapSingleSlotStyleCard(config, slot, sourceSuiteId);
}

export interface RuleArbitrationWarning {
  id: string;
  tier: 1 | 2 | 3 | 4 | 5;
  domain: string;
  messageKey: string;
  messageVars?: Record<string, string | number>;
  messageZh: string;
  messageEn: string;
}

export const STYLE_SUITE_I18N_KEY_MAP: Readonly<Record<string, string>> = {
  'suite-01-urban-power-slap': 'suite01',
  'suite-02-weird-rules-taboo': 'suite02',
  'suite-03-classical-xianxia-dao': 'suite03',
  'suite-04-hardboiled-noir-suspense': 'suite04',
  'suite-05-light-novel-ensemble': 'suite05',
  'suite-06-delicate-romance-tension': 'suite06',
  'suite-07-mundane-slice-of-life-fireworks': 'suite07',
  'suite-08-infinite-tactical-game': 'suite08',
  'suite-09-cyber-wasteland-epic': 'suite09',
  'suite-10-historical-statecraft': 'suite10',
  'suite-11-r18-taboo-power-tension': 'suite11',
  'suite-12-r18-sensory-world-immersion': 'suite12',
};

export const TITLE_PRESET_I18N_KEY_MAP: Readonly<Record<string, string>> = {
  minimal_punch: 'writingRulesStudio.titles.presets.minimalPunch',
  reversal_slap: 'writingRulesStudio.titles.presets.reversalSlap',
  rule_taboo: 'writingRulesStudio.titles.presets.ruleTaboo',
  ancient_fate: 'writingRulesStudio.titles.presets.ancientFate',
  folklore_eerie: 'writingRulesStudio.titles.presets.folkloreEerie',
  suspense_paradox: 'writingRulesStudio.titles.presets.suspenseParadox',
  light_novel_quip: 'writingRulesStudio.titles.presets.lightNovelQuip',
  bittersweet_halfline: 'writingRulesStudio.titles.presets.bittersweetHalfline',
  r18_undercurrent: 'writingRulesStudio.titles.presets.r18Undercurrent',
};

export function resolveLocalizedSuiteName(
  suite: Pick<BuiltInStyleSuite, 'suiteId' | 'suiteNameEn'>,
  t: (key: string) => string,
): string {
  const shortId = STYLE_SUITE_I18N_KEY_MAP[suite.suiteId];
  if (shortId) {
    const key = `writingRulesStudio.suites.${shortId}.name`;
    const val = t(key);
    if (val && val !== key) return val;
  }
  return suite.suiteNameEn;
}

export function resolveLocalizedSuiteTagline(
  suite: Pick<BuiltInStyleSuite, 'suiteId' | 'taglineEn'>,
  t: (key: string) => string,
): string {
  const shortId = STYLE_SUITE_I18N_KEY_MAP[suite.suiteId];
  if (shortId) {
    const key = `writingRulesStudio.suites.${shortId}.tagline`;
    const val = t(key);
    if (val && val !== key) return val;
  }
  return suite.taglineEn;
}

export function resolveLocalizedTitlePresetLabel(
  preset: Pick<BuiltInTitlePreset, 'presetId' | 'labelEn'>,
  t: (key: string) => string,
): string {
  const key = TITLE_PRESET_I18N_KEY_MAP[preset.presetId];
  if (key) {
    const val = t(key);
    if (val && val !== key) return val;
  }
  return preset.labelEn;
}

/**
 * 5-Level Priority Arbitration Engine (UI Yellow-Light Advisories).
 * Tier 1: Distribution Track & Compliance Gate
 * Tier 2: POV & Epistemic Hard Locks (D1/D2)
 * Tier 3: Dialogue Stage Ratio vs Paragraph Elaboration (D3/D4)
 * Tier 4: Rhetoric Metaphor/Modifier Austerity vs Rich Elaboration (D3/D6)
 * Tier 5: Per-Volume Sample Title Exemptions over General Baseline
 */
export function arbitrateWritingRules(config: WritingRulesConfig): RuleArbitrationWarning[] {
  const warnings: RuleArbitrationWarning[] = [];
  const cam = config.cameraDiscipline;

  // Tier 1: Distribution profile vs welfare / R18 switches
  if (
    config.bookDistributionProfile === 'adult_native_r18' &&
    config.platformCompliantWelfare.enabled &&
    config.platformCompliantWelfare.autoAuditRedlinePrecheck
  ) {
    warnings.push({
      id: 'L1-native-r18-redline-bypassed',
      tier: 1,
      domain: 'L1 · 发布轨道仲裁',
      messageKey: 'writingRulesStudio.arbitration.l1NativeR18RedlineBypassed',
      messageZh:
        '当前整书为「纯 R18 原生整书」，高层级发布轨道优先：公开平台机审敏感词前置拦截已自动降级为不阻断直出。',
      messageEn:
        'Book track is Native R18 Full Book (Tier 1 wins): public-platform machine-audit redline precheck will not block unrestricted prose.',
    });
  }
  if (
    config.bookDistributionProfile === 'public_serialized' &&
    config.adultIntimacy.arousalGatePolicy === 'unrestricted_erotica'
  ) {
    warnings.push({
      id: 'L1-public-track-overrides-unrestricted',
      tier: 1,
      domain: 'L1 · 发布轨道仲裁',
      messageKey: 'writingRulesStudio.arbitration.l1PublicTrackOverridesUnrestricted',
      messageZh:
        '当前整书为「公开平台连载」，高层级发布轨道优先：主线章节将自动走「平台合规福利五法」留白张力，纯 R18 全开放直入仅在切换至双轨解锁章或纯 R18 整书时生效。',
      messageEn:
        'Book track is Public Serialization (Tier 1 wins): chapters route through Platform-Compliant Welfare 5 Methods until switched to Dual-Track or Native R18.',
    });
  }

  // Tier 2: POV & Introspection conflicts
  if (
    cam.pov.mode === 'omniscient_observer' &&
    cam.mind.introspectionMode === 'anchor_introspection_only'
  ) {
    warnings.push({
      id: 'L2-omniscient-vs-anchor-introspection',
      tier: 2,
      domain: 'L2 · D1/D2 视角心理冲突',
      messageKey: 'writingRulesStudio.arbitration.l2OmniscientVsAnchorIntrospection',
      messageZh:
        'D1 已选「全知俯瞰观察视角」，无单一贴身锚点人物；D2「仅限视角锚点人物可写内心感知」自动回退为客观外化观察优先。',
      messageEn:
        'D1 Omniscient Observer has no single close anchor; D2 Anchor-Only Introspection automatically yields to objective observation.',
    });
  }
  if (
    cam.pov.cameraDistance === 'wide_dispatch' &&
    cam.mind.introspectionMode === 'marked_inner_monologue'
  ) {
    warnings.push({
      id: 'L2-cool-camera-vs-unrestricted-mind',
      tier: 2,
      domain: 'L2 · D1/D2 机位距离冲突',
      messageKey: 'writingRulesStudio.arbitration.l2CoolCameraVsUnrestrictedMind',
      messageZh:
        'D1「广角调度机位」优先级高于 D2「显式内心独白模式」：热层编译将自动压制长篇内心剖白，改以动作潜台词呈现。',
      messageEn:
        'D1 Wide Objective Dispatch outranks D2 Marked Inner Monologue: hot-layer compilation suppresses long interior monologues in favor of external subtext.',
    });
  }

  // Tier 3: Pure dialogue stage vs rich elaboration
  if (
    cam.dialogue.dialogueRatioTier === 'pure_dialogue_stage' &&
    cam.pacing.expansion === 'rich_elaboration'
  ) {
    warnings.push({
      id: 'L3-pure-dialogue-vs-rich-elaboration',
      tier: 3,
      domain: 'L3 · D4/D3 对白与铺陈冲突',
      messageKey: 'writingRulesStudio.arbitration.l3PureDialogueVsRichElaboration',
      messageZh:
        'D4「舞台纯对白高占比模式」与 D3「细腻铺展」同时开启：对白高占比优先，环境与景物铺展将压缩为精简舞台动作提示。',
      messageEn:
        'D4 Pure Stage-Play Dialogue conflicts with D3 Rich Elaboration: dialogue ratio wins and compresses narration into concise stage beats.',
    });
  }

  // Tier 4: Zero metaphor + modifier austerity vs rich elaboration
  if (
    cam.rhetoric.inSceneMetaphorQuota === 0 &&
    cam.rhetoric.modifierAusterity &&
    cam.pacing.expansion === 'rich_elaboration'
  ) {
    warnings.push({
      id: 'L4-zero-metaphor-austerity-vs-elaboration',
      tier: 4,
      domain: 'L4 · D6/D3 修辞节制与铺展仲裁',
      messageKey: 'writingRulesStudio.arbitration.l4ZeroMetaphorAusterityVsElaboration',
      messageZh:
        'D6「零比喻额度 + 修饰词节制」已锁定：D3「细腻铺展」将仅通过具象动作链与器物细节扩写，严禁华丽辞藻与比喻填充。',
      messageEn:
        'D6 Zero Metaphors + Modifier Austerity active: D3 Rich Elaboration is restricted to concrete micro-actions and tactile objects without figurative padding.',
    });
  }

  // Tier 5: Per-volume sample title exemptions overriding general baseline
  for (const [phaseKey, vol] of Object.entries(config.chapterTitlePolicy.volumeOverrides)) {
    if (!vol.enabled) continue;
    const effectiveId = vol.phaseId ?? phaseKey;
    const resolved = resolveEffectiveVolumeTitleRule(config.chapterTitlePolicy, effectiveId);
    if (resolved.autoExemptions.length > 0) {
      const label = vol.volumeLabelSnapshot || effectiveId;
      warnings.push({
        id: `L5-volume-exemption-${effectiveId}`,
        tier: 5,
        domain: `L5 · 分卷样题豁免（${label}）`,
        messageKey: 'writingRulesStudio.arbitration.l5VolumeExemption',
        messageVars: {
          label,
          exemptions: resolved.autoExemptions.join(', '),
        },
        messageZh: `分卷「${label}」的示范样题已触发高层级专项豁免（${resolved.autoExemptions.join(', ')}），本卷内优先于全局起名标点/字数禁令。`,
        messageEn: `Volume "${label}" sample titles triggered smart exemptions (${resolved.autoExemptions.join(', ')}), overriding book-wide baseline title locks in this volume.`,
      });
    }
  }

  return warnings;
}

export interface HotLayerBudgetEstimate {
  usedTokens: number;
  budgetCap: number;
  ratio: number;
  nearCap: boolean;
}

export const HOT_LAYER_TOKEN_CAP = 600;

/**
 * Deterministic token estimator for hot-layer compiled rules (`<= 600 tokens` invariant).
 */
export function estimateHotLayerTokens(config: WritingRulesConfig): HotLayerBudgetEstimate {
  let chars = 180; // base compiled structural frame
  for (const slot of STYLE_STAGE_SLOTS) {
    const card = resolveStageCard(config.fiveStageStyle, slot);
    chars += card.label.length;
    for (const dir of card.actionDirectives) chars += Math.min(dir.length, 48);
    for (const anti of card.antiPatterns) chars += Math.min(anti.length, 36);
  }
  const cam = config.cameraDiscipline;
  const activeSubPacks = [
    cam.contextualSubPacks.combatChoreography,
    cam.contextualSubPacks.suspenseSensory,
    cam.contextualSubPacks.mundaneFireworks,
    cam.contextualSubPacks.intimacyWelfare !== 'platform_safe_edge',
  ].filter(Boolean).length;
  chars += activeSubPacks * 42;
  chars += cam.rhetoric.projectCustomLexicon.length * 6;
  if (config.platformCompliantWelfare.enabled) {
    const activeMethods = Object.values(config.platformCompliantWelfare.methods).filter(
      Boolean,
    ).length;
    chars += activeMethods * 24;
  }
  if (isR18UnlockedProfile(config.bookDistributionProfile)) {
    chars += 70 + Math.min(config.adultIntimacy.whiteBoxPreferencePrompt.length, 160);
  }
  // CJK + compact rule bullets average ~1.85 chars/token after compiler compaction, capped at 600 by compiler
  const rawTokens = Math.round(chars / 2.2);
  const usedTokens = Math.min(HOT_LAYER_TOKEN_CAP, Math.max(96, rawTokens));
  const ratio = Math.min(1, usedTokens / HOT_LAYER_TOKEN_CAP);
  return {
    usedTokens,
    budgetCap: HOT_LAYER_TOKEN_CAP,
    ratio,
    nearCap: usedTokens >= 510,
  };
}
