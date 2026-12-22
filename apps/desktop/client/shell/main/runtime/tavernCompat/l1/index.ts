export {
  computeSha256Hex,
  parseTavernImportJson,
  parseTavernPresetJson,
  parseTavernStandaloneRegexJson,
  parseTavernStandaloneScriptJson,
  serializeTavernPresetToRawJson,
  type ParseTavernAssetOptions,
  type ParsedTavernImport,
} from './presetParser';

export {
  createMacroScope,
  evaluateMacros,
  MacroScope,
  type MacroContext,
  type MacroDiagnostic,
  type MacroEvaluationResult,
} from './macroEngine';

export {
  detectRemoteScriptInjectorUrls,
  inspectPresetExtensions,
  type PresetExtensionInspectionResult,
} from './presetExtensionDetector';

export {
  applyRegexScripts,
  escapeRegexLiteral,
  isHtmlCardRegexReplacement,
  parseFindRegex,
  TAVERN_REGEX_PLACEMENT,
  TAVERN_REGEX_SUBSTITUTE,
  type ExtractedHtmlCardNote,
  type RegexApplyContext,
  type RegexApplyResult,
  type RegexDiagnostic,
  type TavernRegexPlacement,
  type TavernRegexScriptInput,
} from './regexEngine';

export {
  BUILTIN_ST_MARKERS,
  compileTavernPrompt,
  resolvePromptOrder,
  type ChatHistoryMessageInput,
  type CompiledMessageRole,
  type CompiledPromptMessage,
  type KvCacheSplitHint,
  type PromptCacheZone,
  type PromptCompileMode,
  type PromptCompileOptions,
  type PromptCompileResult,
  type ResolvedPromptOrderItem,
  type RoleRoutingFilterInput,
  type TavernMarkerContentMap,
} from './promptManager';

export {
  BREAK_ONLY_STRIPPED_CATEGORIES,
  extractBreakOnlyRescueBlockContent,
  type BreakOnlyBlockExtractionResult,
} from './promptRoleFilter';

export {
  TAVERN_DECODING_SAMPLING_KEYS,
  adaptTavernParams,
  collectPresetRuntimeParamKeys,
  filterSamplingOnlySource,
  type AdaptedModelParams,
  type ClippedParamDiagnostic,
  type ParamAdapterModelCapabilities,
  type TavernParamSource,
  type TavernTargetProtocol,
} from './paramAdapter';

export {
  DEFAULT_WIDGET_TAGS,
  stripWidgets,
  type ExtractedWidget,
  type WidgetStripOptions,
  type WidgetStripResult,
} from './widgetStripper';
