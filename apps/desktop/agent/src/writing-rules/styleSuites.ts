/**
 * Wave 10.1B 单一事实源收敛：
 * 五段式白盒文风套件（12 套 × 5 槽 = 60 张卡）、8 套章名预设及旧版 suiteId 兼容别名全部
 * 统一从 `@closure/shared-contracts` 权威单源导出，彻底消除 Agent/UI 双脑副本。
 */
export {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  LEGACY_STYLE_SUITE_ID_ALIASES,
  applyStyleSuiteToConfig,
  applyStyleSuiteToWritingRulesConfig,
  compileFiveStageStyleSlot,
  compileWhiteBoxStyleCard,
  createBuiltInWritingPresets,
  getActiveStyleSuiteId,
  getAllBuiltInStyleCards,
  getBuiltInStyleCardsBySlot,
  getBuiltInStyleSuites,
  getBuiltInTitlePresetById,
  getBuiltInTitlePresets,
  getStyleSuiteById,
  isR18UnlockedProfile,
  resolveCanonicalStyleSuiteId,
  resolveStageStyleCard,
  swapSingleSlotStyleCard,
  type BuiltInStyleSuite,
  type BuiltInTitlePreset,
  type CompileStyleSlotOptions,
  type StyleSuiteDefinition,
} from '@closure/shared-contracts';
