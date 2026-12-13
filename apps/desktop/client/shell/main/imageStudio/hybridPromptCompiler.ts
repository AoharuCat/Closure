/**
 * 5-Stage Deterministic NovelAI V4.5 / V5 Hybrid Prompt Compiler & Multi-Engine Adapter.
 *
 * Pure TypeScript, 100% deterministic, zero LLM token consumption (`llmTokensConsumed = 0`).
 *
 * Stages:
 *   1. Input Normalization & Genre/Anti-Hanfu-Drift Preparation (SD/ComfyUI weight linting, Variety+ guard)
 *   2. 4-Layer TagGrounder (nai_control / danbooru_meta / danbooru_dso / artist_whitelist + nlu_prose_phrase + dropped_slop)
 *   3. Structural Assembly (6-seg Base + 5-seg Char, Text: tag_hint_qt=0 guard, Multi-Char 5x5 spatial push >= 0.22 +
 *      mutual anti-bleed UC + source#/target#/mutual# validation, Anti-Split vs Blend, V5 artist spacing `0.7::artist:x ::`)
 *   4. Parameter Golden Window (Opus 0-Anlas detection, V5 Effort Medium 14-step lock, CFG 5.0–6.0, CRef DNA conflict check)
 *   5. Simultaneous Multi-Engine Compilation (NovelAI V4.5/V5 + OpenAI GPT-Image-1.5 + Google Gemini/Imagen 4)
 *
 * Attributions:
 * - Incorporates V5 control vocabulary & Text: boundary awareness from LBEILC/NovelAIPromptStudio (GPL-3.0-only).
 * - Incorporates artist spacing & SD->NAI conversion rules from monineko/PromptCard-Studio (GPL-3.0) and NeviumX (MIT).
 */

import {
  canonicalVisualIrSchema,
  compiledNaturalLanguagePayloadSchema,
  compiledNovelAiPayloadSchema,
  type CanonicalVisualIR,
  type CompiledNaturalLanguagePayload,
  type CompiledNovelAiPayload,
  type VisualArtistMixEntry,
  type VisualCharacterSlot,
  type VisualProviderEngine,
  type VisualTagTier,
} from '@closure/shared-contracts';
import type { VisualDictionaryService } from './visualDictionaryService';

// ── Constants & Built-In Tables ──

export const OPUS_FREE_MAX_PIXELS = 1_048_576; // 1024x1024 (also covers 832x1216 and 1216x832 = 1,011,712)
export const OPUS_FREE_MAX_STEPS = 28;
export const V5_MEDIUM_LOCKED_STEPS = 14;
export const MULTI_CHAR_MIN_EUCLIDEAN_TRIGGER = 0.18;
export const MULTI_CHAR_PUSH_TARGET_MIN_DISTANCE = 0.22;
export const GEMINI_MAX_WORDS = 149; // strictly < 150 words

export const NAI_V5_CONTROL_TAGS = new Set<string>([
  'alpha transparency',
  'attractive male',
  'depthness',
  'has alpha',
  'high complexity',
  'low complexity',
  'medium complexity',
  'meta:golden era',
  'meta:novel era',
  'transparent background',
  'ultra complexity',
  'visual novel art',
  'visual novel bg',
  'visual novel cg',
  'visual novel chibi',
  'visual novel sprite',
]);

const NAI_CONTROL_CONFLICT_GROUPS: ReadonlyArray<readonly string[]> = [
  ['low complexity', 'medium complexity', 'high complexity', 'ultra complexity'],
  ['meta:golden era', 'meta:novel era'],
  ['visual novel bg', 'visual novel sprite', 'visual novel cg', 'visual novel chibi'],
];

const NAI_QUALITY_AND_ERA_RE =
  /^(very aesthetic|masterpiece|best quality|amazing quality|no text|rating:(general|sensitive|questionable|explicit)|year\s+20\d{2}|(source|target|mutual)#.+)$/i;

const DANBOORU_META_WHITELIST = new Set<string>([
  'watercolor (medium)',
  'oil painting (medium)',
  'ink (medium)',
  'colored pencil (medium)',
  'acrylic paint (medium)',
  'graphite (medium)',
  'pastel (medium)',
  'gouache (medium)',
  'traditional media',
  'digital media',
  'anime coloring',
  'cel shading',
  'painterly',
  'impasto',
  'sketch',
  'lineart',
  'monochrome',
  'greyscale',
  'absurdres',
  'highres',
  'incredibly absurdres',
  'official art',
  'light novel illustration',
  'book cover',
  'cover page',
  'character sheet',
  'reference sheet',
  'multiple views',
  'turnaround',
  'comic',
  '2koma',
  '3koma',
  '4koma',
  'speech bubble',
  'chromatic aberration',
  'depth of field',
  'film grain',
  'lens flare',
]);

const DISAMBIGUATION_PARENS_RE = /\((medium|style|object|theme|cosplay|character|artist)\)\s*$/i;

const DANBOORU_ALIAS_MAP: Readonly<Record<string, string>> = {
  ' duo': 'duo',
  hanfu_dress: 'hanfu',
  chinese_dress_traditional: 'hanfu',
  china_dress: 'chinese clothes',
  bamboo_hat: 'conical hat',
  red_thread: 'red string',
  cork_board: 'bulletin board',
  flying_sword: 'floating sword',
  grey_eyes: 'grey eyes',
  gray_eyes: 'grey eyes',
  light_particles: 'floating light',
};

const DROPPED_SLOP_REPLACEMENTS: Readonly<Record<string, string>> = {
  '8k': 'absurdres',
  '8k_uhd': 'absurdres',
  '8k uhd': 'absurdres',
  '4k': 'highres',
  '4k_uhd': 'highres',
  uhd: 'highres',
  ray_tracing: 'volumetric lighting, reflective floor',
  'ray tracing': 'volumetric lighting, reflective floor',
  raytracing: 'volumetric lighting, reflective floor',
  unreal_engine: 'cinematic lighting, detailed background',
  'unreal engine': 'cinematic lighting, detailed background',
  unreal_engine_5: 'cinematic lighting, detailed background',
  'unreal engine 5': 'cinematic lighting, detailed background',
  octane_render: 'volumetric lighting, depth of field',
  'octane render': 'volumetric lighting, depth of field',
  photorealistic_8k: 'realistic, intricate detail',
  hyperrealistic: 'realistic, intricate detail',
  trending_on_artstation: 'official art, very aesthetic',
  'trending on artstation': 'official art, very aesthetic',
  xianxia_sword_qi: 'glowing sword aura, floating ancient Chinese jian sword',
  'xianxia sword qi': 'glowing sword aura, floating ancient Chinese jian sword',
  wuxia_qinggong: 'leaping across tiled rooftops in flowing martial robes',
  'wuxia qinggong': 'leaping across tiled rooftops in flowing martial robes',
  cultivation_aura: 'swirling ethereal cyan spiritual mist',
  guofeng_masterpiece: 'hanfu, chinese architecture, ink wash atmosphere',
  'variety+': '(routed to parameter layer, removed from caption)',
  variety_plus: '(routed to parameter layer, removed from caption)',
};

const BUILTIN_ARTIST_WHITELIST = new Set<string>([
  'wlop',
  'ask (askzy)',
  'ask_(askzy)',
  'yoneyama mai',
  'yoneyama_mai',
  'freng',
  'modare',
  'blue gk',
  'blue_gk',
  'ciloranko',
  'nixeu',
  'mika pikazo',
  'mika_pikazo',
  'hiten',
  'kantoku',
  'lack',
  'redjuice',
  'rei (sanbonzakura)',
  'shiratama (shiratamaco)',
  'tid',
  'toi8',
  'vofan',
  'wada arco',
  'yoshida akihiko',
]);

const ANTI_HANFU_DRIFT_UC_TERMS = [
  'kimono',
  'yukata',
  'obi',
  'geta',
  'haori',
  'katana',
  'samurai',
  'japanese clothes',
] as const;

const ANTI_SPLIT_BASE_NEG_WEIGHTS = '-1.5::artist collaboration::, -2::multiple views::';
const ANTI_SPLIT_UC_TERMS = [
  'artist collaboration',
  'multiple views',
  'variant set',
  'turnaround',
] as const;

const TEXT_KILLING_UC_RE =
  /^(no\s+text|text|english\s+text|chinese\s+text|japanese\s+text|korean\s+text|speech\s+bubble|thought\s+bubble|dialogue|comic|4koma|2koma|3koma|letterboxed|signature|watermark|too\s+many\s+watermarks|logo|artist\s+name|username|caption|subtitles?)$/i;

const DEFAULT_QUALITY_UC_BASE = [
  'lowres',
  'artistic error',
  'worst quality',
  'bad quality',
  'jpeg artifacts',
  'very displeasing',
  'bad anatomy',
  'bad hands',
  'chromatic aberration',
  'scan artifacts',
  'film grain',
  'logo',
  'too many watermarks',
];

const NLU_PROSE_HINT_RE =
  /\b(wearing|standing|sitting|holding|pushing|leaning|beneath|underneath|through|across|while|against|with|from|into|onto|toward|towards|behind|beside|between|above|below|a|an|the|her|his|their|its)\b/i;

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

const COLOR_MODIFIER_WORDS = [
  'black',
  'white',
  'silver',
  'blonde',
  'golden',
  'gold',
  'red',
  'crimson',
  'scarlet',
  'blue',
  'indigo',
  'azure',
  'cyan',
  'navy',
  'green',
  'emerald',
  'jade',
  'purple',
  'violet',
  'lavender',
  'pink',
  'rose',
  'brown',
  'auburn',
  'amber',
  'orange',
  'grey',
  'gray',
  'yellow',
];

const COLOR_TARGET_NOUNS = [
  'hair',
  'eyes',
  'hanfu',
  'dress',
  'robe',
  'robes',
  'cloak',
  'coat',
  'armor',
  'sash',
  'hairpin',
  'ribbon',
  'scarf',
  'shirt',
  'jacket',
  'uniform',
];

const COLOR_PHRASE_RE = new RegExp(
  `\\b(${COLOR_MODIFIER_WORDS.join('|')})\\s+(${COLOR_TARGET_NOUNS.join('|')})\\b`,
  'gi',
);

interface BuiltinGenreTemplate {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly environmentTags: readonly string[];
  readonly spatialAndLightingNlu: string;
  readonly atmosphereTags: readonly string[];
  readonly negativeTags: readonly string[];
  readonly antiHanfuDrift: boolean;
}

const BUILTIN_GENRE_TEMPLATES: readonly BuiltinGenreTemplate[] = [
  {
    id: 'genre_xianxia_cultivation',
    aliases: ['xianxia', 'cultivation', '修仙', '仙侠', '御剑'],
    environmentTags: [
      'chinese architecture',
      'mountain',
      'sea of clouds',
      'floating island',
      'pavilion',
    ],
    spatialAndLightingNlu:
      'High above a drifting sea of pale clouds around jagged karst peaks, ethereal cyan spiritual mist curls around a slender straight Chinese jian sword.',
    atmosphereTags: ['volumetric lighting', 'god rays', 'floating light', 'backlighting'],
    negativeTags: [...ANTI_HANFU_DRIFT_UC_TERMS, 'modern clothes', 'neon lights', 'cyberpunk'],
    antiHanfuDrift: true,
  },
  {
    id: 'genre_ancient_mystery',
    aliases: ['ancient_mystery', 'hanfu', '古风', '悬疑古风', '汉服'],
    environmentTags: [
      'hanfu',
      'chinese clothes',
      'pavilion',
      'bamboo forest',
      'paper lantern',
      'oil-paper umbrella',
    ],
    spatialAndLightingNlu:
      'Cold silver moonlight cuts diagonally through rain-wet bamboo leaves while a solitary warm amber hanging paper lantern glows beneath curved dark-tiled timber eaves.',
    atmosphereTags: ['night', 'rain', 'fog', 'chiaroscuro', 'sidelighting'],
    negativeTags: [...ANTI_HANFU_DRIFT_UC_TERMS, 'modern clothes', 'bright cheerful daylight'],
    antiHanfuDrift: true,
  },
  {
    id: 'genre_wuxia_bamboo_hat',
    aliases: ['wuxia', 'jianghu', '武侠', '斗笠', '江湖'],
    environmentTags: [
      'conical hat',
      'bamboo forest',
      'rain',
      'stone stairs',
      'chinese architecture',
    ],
    spatialAndLightingNlu:
      'Raindrops streak off the woven brim of a bamboo conical hat along slick stone steps framed by swaying dark bamboo stalks in heavy mist.',
    atmosphereTags: ['dramatic lighting', 'mist', 'wind', 'raindrops'],
    negativeTags: [...ANTI_HANFU_DRIFT_UC_TERMS, 'modern buildings', 'sci-fi'],
    antiHanfuDrift: true,
  },
  {
    id: 'genre_urban_noir_clueboard',
    aliases: ['urban_noir', 'clueboard', '都市悬疑', '线索板'],
    environmentTags: [
      'office',
      'dark room',
      'bulletin board',
      'window blinds',
      'desk lamp',
      'papers',
    ],
    spatialAndLightingNlu:
      'A cluttered cork bulletin board pinned with monochrome surveillance photos linked by taut red strings sits beside a warm brass desk lamp while cyan rain-streaked neon slices through venetian blinds.',
    atmosphereTags: ['night', 'rain', 'chiaroscuro', 'sidelighting'],
    negativeTags: ['bright daylight', 'pastel colors', 'medieval', 'chibi'],
    antiHanfuDrift: false,
  },
  {
    id: 'genre_scifi_cyberpunk',
    aliases: ['scifi_cyberpunk', 'cyberpunk', 'eldritch_scifi', '科幻', '赛博', '克系科幻'],
    environmentTags: [
      'science fiction',
      'cyberpunk',
      'cityscape',
      'neon lights',
      'hologram',
      'rain',
    ],
    spatialAndLightingNlu:
      'Towering rain-streaked glass megastructures reflect cyan and magenta holographic projections across slick dark concrete and matte-carbon tactical surfaces.',
    atmosphereTags: ['night', 'backlighting', 'glowing', 'dutch angle'],
    negativeTags: ['medieval', 'pastoral', 'wooden pavilion', 'chibi'],
    antiHanfuDrift: false,
  },
  {
    id: 'genre_western_fantasy_epic',
    aliases: ['western_fantasy', '西幻', '奇幻'],
    environmentTags: ['castle', 'cathedral', 'stained glass', 'stone ruins', 'fantasy'],
    spatialAndLightingNlu:
      'Golden shafts of sunlight pour through towering gothic stained glass onto weathered marble flagstones and floating arcane dust motes.',
    atmosphereTags: ['dramatic lighting', 'volumetric lighting', 'epic scale'],
    negativeTags: ['modern clothes', 'cyberpunk', 'neon signs'],
    antiHanfuDrift: false,
  },
];

// ── Public Types ──

export interface GroundedTagToken {
  readonly original: string;
  readonly normalized: string;
  readonly tier: VisualTagTier;
  readonly weight?: number;
  readonly replacementHint?: string;
  readonly verifiedInDictionary: boolean;
}

export interface CompilerDiagnostic {
  readonly code:
    | 'dropped_slop'
    | 'weight_normalized'
    | 'weight_clamped'
    | 'uc_negative_weight_stripped'
    | 'variety_plus_routed'
    | 'v5_control_conflict'
    | 'v5_artist_weight_advisory'
    | 'text_overlay_guard_active'
    | 'text_overlay_char_budget_exceeded'
    | 'spatial_centers_pushed'
    | 'interaction_unpaired'
    | 'mutual_uc_injected'
    | 'cref_dna_conflict'
    | 'v5_cref_relay_recommended'
    | 'effort_medium_locked'
    | 'cfg_safe_window_clamped'
    | 'opus_zero_anlas'
    | 'gemini_word_budget_trimmed'
    | 'visual_model_not_implemented_in_050';
  readonly severity: 'info' | 'warning';
  readonly message: string;
  readonly detail?: Record<string, unknown>;
}

export interface CRefDnaCheckInput {
  readonly characterName?: string;
  readonly slotIndex?: number;
  readonly dnaTags: readonly string[];
  readonly mode?: 'outfit_change' | 'preserve_outfit';
  readonly hasVibeReference?: boolean;
}

export interface HybridCompilerOptions {
  readonly engine?: VisualProviderEngine;
  readonly effort?: 'High' | 'Medium';
  readonly width?: number;
  readonly height?: number;
  readonly steps?: number;
  readonly scale?: number;
  readonly cfgRescale?: number;
  readonly sampler?: string;
  readonly noiseSchedule?: string;
  readonly seed?: number;
  readonly decrisper?: boolean;
  readonly antiSplitMode?: 'anti_split' | 'blend';
  /** Set true for character turnaround / multi-view sheets so Anti-Split doesn't negate multiple views. */
  readonly allowMultiViewSheet?: boolean;
  /** Optional override for Opus cost calculation extras. */
  readonly hasCref?: boolean;
  readonly uncachedVibeCount?: number;
  readonly sampleCount?: number;
  /** Optional CRef DNA consistency checker input. */
  readonly crefCheck?: CRefDnaCheckInput;
  /** Optional dictionary service for Tier C DSO/Meta/Artist grounding. */
  readonly dictionaryService?: Pick<VisualDictionaryService, 'lookupTag'>;
  /** Optional reference asset IDs attached to GPT-Image-1.5 / Gemini outputs. */
  readonly referenceAssetIds?: readonly string[];
  /** Optional Rule of One Change edit instruction for GPT-Image-1.5 incremental edits. */
  readonly ruleOfOneChangeDirective?: string;
  /** Optional natural language style description from BookStyleKit. */
  readonly naturalLanguageStyleGuide?: {
    medium?: string;
    lighting?: string;
    palette?: string;
    brushworkAndTexture?: string;
    cameraLanguage?: string;
    avoidances?: readonly string[];
  };
}

export interface OpusCostEvaluation {
  readonly opusZeroAnlas: boolean;
  readonly totalPixels: number;
  readonly estimatedAnlas: number;
  readonly reasons: string[];
}

export interface NovelAiWireParameters {
  readonly width: number;
  readonly height: number;
  readonly steps: number;
  readonly scale: number;
  readonly cfg_rescale: number;
  readonly sampler: string;
  readonly noise_schedule: string;
  readonly dynamic_thresholding: boolean;
  readonly tag_hint_qt: number;
  readonly seed?: number;
  readonly v4_prompt: {
    readonly caption: {
      readonly base_caption: string;
      readonly char_captions: Array<{
        readonly char_caption: string;
        readonly centers: Array<{ readonly x: number; readonly y: number }>;
      }>;
    };
    readonly use_coords: boolean;
    readonly use_order: boolean;
  };
  readonly v4_negative_prompt: {
    readonly caption: {
      readonly base_caption: string;
      readonly char_captions: Array<{
        readonly char_caption: string;
        readonly centers: Array<{ readonly x: number; readonly y: number }>;
      }>;
    };
    readonly legacy_uc: boolean;
  };
}

export interface HybridCompileResult {
  readonly engine: VisualProviderEngine;
  readonly novelAi: CompiledNovelAiPayload;
  readonly novelAiWireParameters: NovelAiWireParameters;
  readonly openaiGptImage15: CompiledNaturalLanguagePayload;
  readonly googleGeminiImagen4: CompiledNaturalLanguagePayload;
  readonly groundedTokens: GroundedTagToken[];
  readonly droppedSlop: Array<{ token: string; replacementHint: string }>;
  readonly diagnostics: CompilerDiagnostic[];
  readonly opusCost: OpusCostEvaluation;
  readonly effortMediumLocked: boolean;
  readonly crefRecommendation?: {
    readonly strength: number;
    readonly fidelity: number;
    readonly secondaryStrength: number;
  };
  readonly llmTokensConsumed: 0;
}

// ── Helper Functions ──

function roundTo2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function isV5Engine(engine: VisualProviderEngine): boolean {
  return engine === 'novelai_v5_full' || engine === 'novelai_v5_curated';
}

function isV4LegacyEngine(engine: VisualProviderEngine): boolean {
  return engine === 'novelai_v4_full' || engine === 'novelai_v4_curated';
}

/**
 * Evaluates NovelAI Opus 0-Anlas eligibility (`<= 1,048,576` px, `steps <= 28`, no paid CRef/Vibe)
 * and estimates conservative Anlas cost; 0-Anlas only when `confirmedOpusTier === true`.
 */
export function evaluateOpusZeroAnlas(input: {
  width: number;
  height: number;
  steps: number;
  hasCref?: boolean;
  vibeCount?: number;
  uncachedVibeCount?: number;
  sampleCount?: number;
  confirmedOpusTier?: boolean;
}): OpusCostEvaluation {
  const totalPixels = input.width * input.height;
  const samples = Math.max(1, input.sampleCount ?? 1);
  const totalVibes = Math.max(0, Math.floor(input.vibeCount ?? 0));
  const uncachedVibes = Math.max(0, Math.floor(input.uncachedVibeCount ?? 0));
  const excessVibes = Math.max(0, totalVibes - 4);
  const confirmedOpus = input.confirmedOpusTier === true;
  const reasons: string[] = [];

  const withinPixelBudget = totalPixels <= OPUS_FREE_MAX_PIXELS;
  const withinStepBudget = input.steps <= OPUS_FREE_MAX_STEPS;
  const hasPaidExtras = Boolean(input.hasCref) || uncachedVibes > 0 || excessVibes > 0;

  let basePerSample = 0;
  if (!confirmedOpus || !withinPixelBudget || !withinStepBudget) {
    const areaFactor = Math.max(1, totalPixels / OPUS_FREE_MAX_PIXELS);
    const stepFactor = Math.max(1, input.steps / OPUS_FREE_MAX_STEPS);
    basePerSample = Math.max(5, Math.ceil(17 * areaFactor * stepFactor));
    if (!confirmedOpus) reasons.push('未确认有效 Opus 订阅档位，按常规计费保守估算');
    if (!withinPixelBudget)
      reasons.push(`分辨率 ${input.width}x${input.height} (${totalPixels}px) 超过 Opus 1MP 免费线`);
    if (!withinStepBudget) reasons.push(`步数 ${input.steps} 超过 Opus 28 步免费线`);
  } else {
    reasons.push(`命中 Opus 0-Anlas 安全窗 (${input.width}x${input.height}, ${input.steps} steps)`);
  }

  let extraAnlas = 0;
  if (input.hasCref) {
    extraAnlas += 5 * samples;
    reasons.push(`Character Reference (+${5 * samples} Anlas)`);
  }
  if (uncachedVibes > 0) {
    extraAnlas += 2 * uncachedVibes;
    reasons.push(`首次 Vibe 编码 x${uncachedVibes} (+${2 * uncachedVibes} Anlas)`);
  }
  if (excessVibes > 0) {
    extraAnlas += 2 * excessVibes * samples;
    reasons.push(`超出 4 张 Vibe 附加费 x${excessVibes} (+${2 * excessVibes * samples} Anlas)`);
  }

  const estimatedAnlas = basePerSample * samples + extraAnlas;
  const opusZeroAnlas =
    confirmedOpus &&
    withinPixelBudget &&
    withinStepBudget &&
    !hasPaidExtras &&
    estimatedAnlas === 0;
  return { opusZeroAnlas, totalPixels, estimatedAnlas, reasons };
}

/**
 * Normalizes SD `(tag:1.3)` and NAI legacy `{{{tag}}}` / `[[tag]]` into explicit `x::tag::` syntax,
 * clamping positive weights to `[0.4, 2.0]` and inline negative weights to `[-2.5, -0.5]`.
 */
export function normalizeWeightSyntax(
  rawToken: string,
  context: 'positive' | 'negative',
  diagnostics: CompilerDiagnostic[],
): { text: string; innerText: string; weight?: number } {
  const token = rawToken.trim();
  if (!token) return { text: '', innerText: '' };

  // Check already-formatted `weight::inner::`
  const explicitMatch = /^(-?\d+(?:\.\d+)?)::(.+?)(?:::)?$/.exec(token);
  let weight: number | undefined;
  let inner = token;

  if (explicitMatch) {
    weight = Number(explicitMatch[1]);
    inner = explicitMatch[2].trim();
  } else {
    // SD / ComfyUI `(tag:1.3)`
    const sdMatch = /^\((.+?):(-?\d+(?:\.\d+)?)\)$/.exec(token);
    if (sdMatch) {
      inner = sdMatch[1].trim();
      weight = Number(sdMatch[2]);
      diagnostics.push({
        code: 'weight_normalized',
        severity: 'info',
        message: `Normalized SD weight "${token}" to NovelAI numeric syntax`,
      });
    } else if (/^\{+.+\}+$/.test(token)) {
      let depth = 0;
      let s = token;
      while (s.startsWith('{') && s.endsWith('}') && s.length > 2) {
        s = s.slice(1, -1).trim();
        depth += 1;
      }
      inner = s;
      weight = roundTo2(Math.pow(1.05, depth));
      diagnostics.push({
        code: 'weight_normalized',
        severity: 'info',
        message: `Normalized curly brace weight "${token}" to ${weight}::${inner}::`,
      });
    } else if (/^\[+.+\]+$/.test(token)) {
      let depth = 0;
      let s = token;
      while (s.startsWith('[') && s.endsWith(']') && s.length > 2) {
        s = s.slice(1, -1).trim();
        depth += 1;
      }
      inner = s;
      weight = roundTo2(Math.pow(0.95, depth));
      diagnostics.push({
        code: 'weight_normalized',
        severity: 'info',
        message: `Normalized bracket weight "${token}" to ${weight}::${inner}::`,
      });
    }
  }

  if (weight === undefined || !Number.isFinite(weight)) {
    return { text: inner, innerText: inner };
  }

  if (context === 'negative') {
    if (weight < 0) {
      diagnostics.push({
        code: 'uc_negative_weight_stripped',
        severity: 'warning',
        message: `Stripped negative weight ${weight} from UC token "${inner}" (UC must never contain -x::)`,
      });
      return { text: inner, innerText: inner };
    }
    const clamped = roundTo2(clamp(weight, 0.4, 2.0));
    if (clamped !== weight) {
      diagnostics.push({
        code: 'weight_clamped',
        severity: 'info',
        message: `Clamped UC weight on "${inner}" from ${weight} to ${clamped}`,
      });
    }
    if (clamped === 1) return { text: inner, innerText: inner, weight: 1 };
    return { text: `${clamped}::${inner}::`, innerText: inner, weight: clamped };
  }

  // Positive prompt context
  if (weight < 0) {
    const clamped = roundTo2(clamp(weight, -2.5, -0.5));
    if (clamped !== weight) {
      diagnostics.push({
        code: 'weight_clamped',
        severity: 'info',
        message: `Clamped inline negative weight on "${inner}" from ${weight} to ${clamped}`,
      });
    }
    return { text: `${clamped}::${inner}::`, innerText: inner, weight: clamped };
  }

  const clamped = roundTo2(clamp(weight, 0.4, 2.0));
  if (clamped !== weight) {
    diagnostics.push({
      code: 'weight_clamped',
      severity: 'info',
      message: `Clamped positive weight on "${inner}" from ${weight} to ${clamped}`,
    });
  }
  if (clamped === 1) return { text: inner, innerText: inner, weight: 1 };
  const suffixSpace = /\d$/.test(inner) || inner.startsWith('artist:') ? ' ' : '';
  return { text: `${clamped}::${inner}${suffixSpace}::`, innerText: inner, weight: clamped };
}

/**
 * 4-Layer TagGrounder:
 * Classifies a candidate token into `nai_control`, `danbooru_meta`, `danbooru_dso`,
 * `artist_whitelist`, `nlu_prose_phrase`, or `dropped_slop`.
 */
export function groundSingleToken(
  rawToken: string,
  dictionaryService?: Pick<VisualDictionaryService, 'lookupTag'>,
): GroundedTagToken {
  const cleaned = rawToken.trim().replace(/\s+/g, ' ');
  const lower = cleaned.toLowerCase();
  const under = lower.replace(/\s+/g, '_');

  // Intercept: dropped_slop
  if (DROPPED_SLOP_REPLACEMENTS[lower] || DROPPED_SLOP_REPLACEMENTS[under]) {
    return {
      original: rawToken,
      normalized: lower,
      tier: 'dropped_slop',
      replacementHint: DROPPED_SLOP_REPLACEMENTS[lower] ?? DROPPED_SLOP_REPLACEMENTS[under],
      verifiedInDictionary: false,
    };
  }

  // Apply Danbooru alias correction
  const aliased =
    DANBOORU_ALIAS_MAP[rawToken.toLowerCase()] ?? DANBOORU_ALIAS_MAP[under] ?? cleaned;
  const aliasedLower = aliased.toLowerCase();
  const aliasedSpace = aliasedLower.replace(/_/g, ' ').replace(/\s+/g, ' ');

  // Tier A: nai_control (V5 16 controls, quality/era, source#/target#/mutual#)
  if (NAI_V5_CONTROL_TAGS.has(aliasedSpace) || NAI_QUALITY_AND_ERA_RE.test(aliasedSpace)) {
    return {
      original: rawToken,
      normalized: aliasedSpace,
      tier: 'nai_control',
      verifiedInDictionary: true,
    };
  }

  // Tier D1: artist_whitelist (`artist:...`)
  if (aliasedLower.startsWith('artist:')) {
    const artistName = aliasedLower.slice('artist:'.length).trim();
    const dictHit = dictionaryService?.lookupTag(`artist:${artistName}`, {
      includeCommunityPacks: true,
    });
    const inStatic =
      BUILTIN_ARTIST_WHITELIST.has(artistName) ||
      BUILTIN_ARTIST_WHITELIST.has(artistName.replace(/\s+/g, '_'));
    return {
      original: rawToken,
      normalized: `artist:${artistName}`,
      tier: 'artist_whitelist',
      verifiedInDictionary: Boolean(dictHit) || inStatic,
    };
  }

  // Tier B: danbooru_meta (Cat 5 Meta + disambiguation parens protection)
  if (DANBOORU_META_WHITELIST.has(aliasedSpace) || DISAMBIGUATION_PARENS_RE.test(aliasedSpace)) {
    return {
      original: rawToken,
      normalized: aliasedSpace,
      tier: 'danbooru_meta',
      verifiedInDictionary: true,
    };
  }

  // Tier D2 (early check): clear natural-language English prose or Chinese NLU prose
  const wordCount = aliased.split(/\s+/).filter(Boolean).length;
  if (CJK_CHAR_RE.test(aliased)) {
    return {
      original: rawToken,
      normalized: aliased,
      tier: 'nlu_prose_phrase',
      verifiedInDictionary: false,
    };
  }
  if (
    !aliased.includes('_') &&
    (wordCount >= 5 || (wordCount >= 3 && NLU_PROSE_HINT_RE.test(aliased)))
  ) {
    return {
      original: rawToken,
      normalized: aliased,
      tier: 'nlu_prose_phrase',
      verifiedInDictionary: false,
    };
  }

  // Tier C: danbooru_dso via dictionary lookup (built-in v_general_tags + enabled community packs)
  if (dictionaryService) {
    const hit = dictionaryService.lookupTag(aliasedSpace, { includeCommunityPacks: true });
    if (hit) {
      return {
        original: rawToken,
        normalized: hit.tagSpace || hit.tag,
        tier: hit.tier,
        verifiedInDictionary: true,
      };
    }
  }

  // Multi-word non-underscore phrase without DSO hit -> preserve safely as NLU prose rather than mis-flagging
  if (!aliased.includes('_') && wordCount >= 3) {
    return {
      original: rawToken,
      normalized: aliased,
      tier: 'nlu_prose_phrase',
      verifiedInDictionary: false,
    };
  }

  // Fallback standard Danbooru tag shape (spaces normalized)
  return {
    original: rawToken,
    normalized: aliasedSpace,
    tier: 'danbooru_dso',
    verifiedInDictionary: false,
  };
}

/**
 * Formats an artist mix entry cleanly.
 * Always inserts a single space before closing `::` (e.g. `0.7::artist:wlop ::`)
 * to prevent numeric-suffix artist ID adhesion in NovelAI V4.5/V5 parsers.
 */
export function formatArtistMixEntry(
  entry: VisualArtistMixEntry,
  engine: VisualProviderEngine,
  diagnostics: CompilerDiagnostic[],
): string {
  const cleanId = entry.artistId.trim().replace(/^artist:\s*/i, '');
  const tag = entry.role === 'negative_guard' ? cleanId : `artist:${cleanId}`;

  if (entry.role === 'negative_guard' || entry.weight < 0) {
    const clamped = roundTo2(clamp(entry.weight, -2.5, -0.5));
    return `${clamped}::${tag} ::`;
  }

  const isV5 = isV5Engine(engine);
  const clamped = roundTo2(clamp(entry.weight, 0.4, 2.0));
  if (isV5 && (clamped < 0.4 || clamped > 0.85)) {
    diagnostics.push({
      code: 'v5_artist_weight_advisory',
      severity: 'info',
      message: `V5 artist "${cleanId}" weight ${clamped} is outside recommended 0.40–0.85 range`,
      detail: { artistId: cleanId, weight: clamped },
    });
  }

  // Mandatory space before closing `::` to prevent numeric-suffix adhesion
  return `${clamped}::${tag} ::`;
}

// ── 5x5 Grid Spatial Separation (Anti-Merge / Anti-Bleed) ──

const GRID_COORDS = [0.1, 0.3, 0.5, 0.7, 0.9] as const;

function snapToGridCoord(v: number): number {
  let best: number = GRID_COORDS[0];
  let bestDist = Math.abs(v - best);
  for (const g of GRID_COORDS) {
    const d = Math.abs(v - g);
    if (d < bestDist) {
      best = g;
      bestDist = d;
    }
  }
  return best;
}

function defaultGridCenterForSlot(index: number, total: number): { x: number; y: number } {
  if (total <= 1) return { x: 0.5, y: 0.5 };
  if (total === 2) return index === 0 ? { x: 0.3, y: 0.5 } : { x: 0.7, y: 0.5 };
  if (total === 3) {
    const xs = [0.1, 0.5, 0.9];
    return { x: xs[index] ?? 0.5, y: 0.5 };
  }
  const col = index % 5;
  const row = Math.min(4, Math.floor(index / 5) * 2 + 1);
  return { x: GRID_COORDS[col], y: GRID_COORDS[row] };
}

function isIntimateCloseContact(slotA: VisualCharacterSlot, slotB: VisualCharacterSlot): boolean {
  const joined = [...slotA.interactionTags, ...slotB.interactionTags].join(' ').toLowerCase();
  return /\bmutual#(hug|embrace|kiss|cuddle|holding_hands)\b/.test(joined);
}

/**
 * Resolves 5x5 centers for all character slots.
 * Whenever any non-intimate pair has Euclidean distance `< 0.18`, automatically separates
 * them so the resulting Euclidean distance is `>= 0.22` (clamped within `[0.1, 0.9]`).
 */
export function resolveAndSeparateCharacterCenters(
  characters: readonly VisualCharacterSlot[],
  diagnostics: CompilerDiagnostic[],
): Array<{ x: number; y: number }> {
  const centers = characters.map((ch, idx) =>
    ch.center
      ? { x: clamp(ch.center.x, 0.1, 0.9), y: clamp(ch.center.y, 0.1, 0.9) }
      : defaultGridCenterForSlot(idx, characters.length),
  );

  let pushedAny = false;
  for (let pass = 0; pass < 12; pass++) {
    let movedInPass = false;
    for (let i = 0; i < centers.length; i++) {
      for (let j = i + 1; j < centers.length; j++) {
        if (isIntimateCloseContact(characters[i], characters[j])) continue;
        const a = centers[i];
        const b = centers[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);

        if (dist < MULTI_CHAR_MIN_EUCLIDEAN_TRIGGER) {
          pushedAny = true;
          movedInPass = true;
          // Target separation slightly above 0.22 to guarantee >= 0.22 after rounding
          const targetDist = 0.24;
          let ux: number;
          let uy: number;
          if (dist < 1e-6) {
            ux = 1;
            uy = 0;
          } else {
            ux = dx / dist;
            uy = dy / dist;
          }
          const halfNeed = (targetDist - dist) / 2 + 0.01;
          let ax = clamp(a.x - ux * halfNeed, 0.1, 0.9);
          let ay = clamp(a.y - uy * halfNeed, 0.1, 0.9);
          let bx = clamp(b.x + ux * halfNeed, 0.1, 0.9);
          let by = clamp(b.y + uy * halfNeed, 0.1, 0.9);

          // If clamping near wall kept distance < 0.22, pick nearest open 5x5 grid cell >= 0.22 away
          if (Math.hypot(bx - ax, by - ay) < MULTI_CHAR_PUSH_TARGET_MIN_DISTANCE) {
            let bestCandidate: { x: number; y: number } | null = null;
            let bestMoveCost = Number.POSITIVE_INFINITY;
            for (const gx of GRID_COORDS) {
              for (const gy of GRID_COORDS) {
                const dFromA = Math.hypot(gx - ax, gy - ay);
                if (dFromA < MULTI_CHAR_PUSH_TARGET_MIN_DISTANCE) continue;
                const moveCost = Math.hypot(gx - b.x, gy - b.y);
                if (moveCost < bestMoveCost) {
                  bestMoveCost = moveCost;
                  bestCandidate = { x: gx, y: gy };
                }
              }
            }
            if (bestCandidate) {
              bx = bestCandidate.x;
              by = bestCandidate.y;
            }
          } else {
            // Try snapping both to 5x5 grid if snapped distance stays >= 0.22
            const sax = snapToGridCoord(ax);
            const say = snapToGridCoord(ay);
            const sbx = snapToGridCoord(bx);
            const sby = snapToGridCoord(by);
            if (Math.hypot(sbx - sax, sby - say) >= MULTI_CHAR_PUSH_TARGET_MIN_DISTANCE) {
              ax = sax;
              ay = say;
              bx = sbx;
              by = sby;
            }
          }

          centers[i] = { x: roundTo2(ax), y: roundTo2(ay) };
          centers[j] = { x: roundTo2(bx), y: roundTo2(by) };
        }
      }
    }
    if (!movedInPass) break;
  }

  if (pushedAny) {
    diagnostics.push({
      code: 'spatial_centers_pushed',
      severity: 'info',
      message: `Separated closely overlapping character centers (< ${MULTI_CHAR_MIN_EUCLIDEAN_TRIGGER}) to >= ${MULTI_CHAR_PUSH_TARGET_MIN_DISTANCE} to prevent multi-character merge/bleed`,
      detail: { centers },
    });
  }

  return centers;
}

// ── Mutual Color-Bleed UC & Interaction Pairing ──

function extractColorPhrases(slot: VisualCharacterSlot): Set<string> {
  const corpus = [...slot.permanentDnaTags, slot.attireAndPropsNlu].join(', ');
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  COLOR_PHRASE_RE.lastIndex = 0;
  while ((match = COLOR_PHRASE_RE.exec(corpus)) !== null) {
    found.add(`${match[1].toLowerCase()} ${match[2].toLowerCase()}`);
  }
  return found;
}

function validateCharacterInteractions(
  characters: readonly VisualCharacterSlot[],
  diagnostics: CompilerDiagnostic[],
): void {
  const sources = new Map<string, number[]>();
  const targets = new Map<string, number[]>();
  const mutuals = new Map<string, number[]>();

  for (const ch of characters) {
    for (const raw of ch.interactionTags) {
      const t = raw.trim().toLowerCase();
      if (t.startsWith('source#')) {
        const action = t.slice('source#'.length).trim();
        sources.set(action, [...(sources.get(action) ?? []), ch.slotIndex]);
      } else if (t.startsWith('target#')) {
        const action = t.slice('target#'.length).trim();
        targets.set(action, [...(targets.get(action) ?? []), ch.slotIndex]);
      } else if (t.startsWith('mutual#')) {
        const action = t.slice('mutual#'.length).trim();
        mutuals.set(action, [...(mutuals.get(action) ?? []), ch.slotIndex]);
      }
    }
  }

  for (const [action, slots] of sources.entries()) {
    if (!targets.has(action)) {
      diagnostics.push({
        code: 'interaction_unpaired',
        severity: 'warning',
        message: `Interaction "source#${action}" on slot(s) [${slots.join(',')}] has no matching "target#${action}"`,
        detail: { action, kind: 'source_without_target', slots },
      });
    }
  }
  for (const [action, slots] of targets.entries()) {
    if (!sources.has(action)) {
      diagnostics.push({
        code: 'interaction_unpaired',
        severity: 'warning',
        message: `Interaction "target#${action}" on slot(s) [${slots.join(',')}] has no matching "source#${action}"`,
        detail: { action, kind: 'target_without_source', slots },
      });
    }
  }
  for (const [action, slots] of mutuals.entries()) {
    if (slots.length < 2) {
      diagnostics.push({
        code: 'interaction_unpaired',
        severity: 'warning',
        message: `Interaction "mutual#${action}" appears on only 1 character slot (${slots[0]}); expected >= 2`,
        detail: { action, kind: 'mutual_single_slot', slots },
      });
    }
  }
}

function resolveGenreTemplate(genreTemplateId?: string): BuiltinGenreTemplate | null {
  if (!genreTemplateId?.trim()) return null;
  const key = genreTemplateId.trim().toLowerCase();
  for (const tpl of BUILTIN_GENRE_TEMPLATES) {
    if (tpl.id === key || tpl.aliases.some((a) => a.toLowerCase() === key)) {
      return tpl;
    }
  }
  return null;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function stripNovelAiSyntaxForNaturalLanguage(text: string): string {
  return text
    .replace(/-?\d+(?:\.\d+)?::([^:]+?)::/g, (_, inner: string) => inner.trim())
    .replace(/[{}[\]]+/g, '')
    .replace(/\b(?:source|target|mutual)#/gi, '')
    .replace(/\bartist:\s*/gi, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function trimToWordBudget(text: string, maxWords: number): { text: string; trimmed: boolean } {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) {
    return { text: words.join(' '), trimmed: false };
  }
  const sliced = words
    .slice(0, maxWords)
    .join(' ')
    .replace(/[,;:\s]+$/, '');
  const ensuredPeriod = /[.!?]$/.test(sliced) ? sliced : `${sliced}.`;
  return { text: ensuredPeriod, trimmed: true };
}

function ensureSentencePeriod(sentence: string): string {
  const trimmed = sentence.trim().replace(/,+$/, '');
  if (!trimmed) return '';
  return /[.!?。！？]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

// ── Main 5-Stage Compiler ──

/**
 * Compiles a validated `CanonicalVisualIR` deterministically across all 5 stages into
 * NovelAI V4.5/V5 + OpenAI GPT-Image-1.5 + Google Gemini/Imagen 4 payloads simultaneously.
 */
export function compileHybridVisualPrompt(
  rawIr: CanonicalVisualIR,
  options: HybridCompilerOptions = {},
): HybridCompileResult {
  const ir = canonicalVisualIrSchema.parse(rawIr);
  const engine: VisualProviderEngine = options.engine ?? 'novelai_v5_full';
  const diagnostics: CompilerDiagnostic[] = [];
  const groundedTokens: GroundedTagToken[] = [];
  const droppedSlop: Array<{ token: string; replacementHint: string }> = [];

  // ── Stage 1: Normalization, Genre Template & Anti-Hanfu-Drift Prep ──
  const genreTemplate = resolveGenreTemplate(ir.genreTemplateId);

  const rawCorpus = [
    ...ir.environmentTags,
    ...ir.spatialAndLightingNlu,
    ...ir.characters.flatMap((c) => [...c.permanentDnaTags, c.attireAndPropsNlu]),
  ]
    .join(' ')
    .toLowerCase();

  const needsAntiHanfuDrift =
    ir.antiHanfuDriftUc ||
    Boolean(genreTemplate?.antiHanfuDrift) ||
    /\b(hanfu|song-dynasty|tang-dynasty|ming-dynasty|chinese clothes|xianxia|wuxia)\b/.test(
      rawCorpus,
    ) ||
    /(汉服|宋制|唐制|明制|修仙|武侠|古风)/.test(rawCorpus);

  // Process a list of positive tags through Stage 1 (weight lint + Variety+ guard) & Stage 2 (4-Layer Grounder)
  const processPositiveTags = (tokens: readonly string[]): string[] => {
    const out: string[] = [];
    for (const raw of tokens) {
      const trimmed = raw.trim();
      if (!trimmed) continue;

      if (/^variety\s*\+?$/i.test(trimmed)) {
        diagnostics.push({
          code: 'variety_plus_routed',
          severity: 'warning',
          message: 'Intercepted bare "Variety+" text from prompt and routed to parameter layer',
        });
        droppedSlop.push({
          token: trimmed,
          replacementHint: DROPPED_SLOP_REPLACEMENTS['variety+'],
        });
        groundedTokens.push({
          original: trimmed,
          normalized: 'variety+',
          tier: 'dropped_slop',
          replacementHint: DROPPED_SLOP_REPLACEMENTS['variety+'],
          verifiedInDictionary: false,
        });
        continue;
      }

      const normWeight = normalizeWeightSyntax(trimmed, 'positive', diagnostics);
      const grounded = groundSingleToken(normWeight.innerText, options.dictionaryService);
      groundedTokens.push({
        ...grounded,
        weight: normWeight.weight,
      });

      if (grounded.tier === 'dropped_slop') {
        droppedSlop.push({
          token: trimmed,
          replacementHint: grounded.replacementHint ?? 'remove non-Danbooru buzzword',
        });
        diagnostics.push({
          code: 'dropped_slop',
          severity: 'warning',
          message: `Intercepted slop token "${trimmed}" -> suggest: ${grounded.replacementHint}`,
          detail: { token: trimmed, replacementHint: grounded.replacementHint },
        });
        continue;
      }

      if (normWeight.weight !== undefined && normWeight.weight !== 1) {
        const spaceBeforeClose =
          normWeight.weight > 0 &&
          (/\d$/.test(grounded.normalized) || grounded.normalized.startsWith('artist:'))
            ? ' '
            : '';
        out.push(`${normWeight.weight}::${grounded.normalized}${spaceBeforeClose}::`);
      } else {
        out.push(grounded.normalized);
      }
    }
    return dedupeStrings(out);
  };

  // ── Stage 2: 4-Layer Grounding across Base segments ──
  const subjectCameraTags = processPositiveTags([
    ...ir.subjectCountTags,
    ...ir.cameraAndCompositionTags,
  ]);

  const artistStrings = ir.artistMix.map((entry) => {
    const cleanId = entry.artistId.trim().replace(/^artist:\s*/i, '');
    groundedTokens.push(
      groundSingleToken(
        entry.role === 'negative_guard' ? cleanId : `artist:${cleanId}`,
        options.dictionaryService,
      ),
    );
    return formatArtistMixEntry(entry, engine, diagnostics);
  });

  const envTags = processPositiveTags([
    ...ir.environmentTags,
    ...(genreTemplate?.environmentTags ?? []),
  ]);

  const atmosphereTags = processPositiveTags([
    ...ir.atmosphereTags,
    ...(genreTemplate?.atmosphereTags ?? []),
  ]);

  const spatialNluSentences = dedupeStrings([
    ...ir.spatialAndLightingNlu,
    ...(genreTemplate && ir.spatialAndLightingNlu.length === 0
      ? [genreTemplate.spatialAndLightingNlu]
      : []),
  ]).map(ensureSentencePeriod);

  // Check V5 control conflicts across all grounded nai_control tags
  const activeV5Controls = new Set(
    groundedTokens.filter((t) => t.tier === 'nai_control').map((t) => t.normalized.toLowerCase()),
  );
  for (const group of NAI_CONTROL_CONFLICT_GROUPS) {
    const present = group.filter((tag) => activeV5Controls.has(tag));
    if (present.length > 1) {
      diagnostics.push({
        code: 'v5_control_conflict',
        severity: 'warning',
        message: `Conflicting V5 control tags detected: ${present.join(' vs ')}`,
        detail: { conflictingTags: present },
      });
    }
  }

  // ── Stage 3: Structural Assembly, Text: Guard, Anti-Split & Multi-Char De-bleed ──
  const hasTextOverlays = ir.textOverlays.length > 0;
  const antiSplitMode: 'anti_split' | 'blend' = options.antiSplitMode ?? 'anti_split';
  const applyAntiSplit = antiSplitMode === 'anti_split' && !options.allowMultiViewSheet;

  // Base 6-Segment Front-Loading
  const baseSegments: string[] = [];
  if (subjectCameraTags.length > 0) {
    baseSegments.push(subjectCameraTags.join(', '));
  }

  const styleBlock: string[] = [...artistStrings];
  if (applyAntiSplit) {
    styleBlock.push(ANTI_SPLIT_BASE_NEG_WEIGHTS);
  }
  if (styleBlock.length > 0) {
    baseSegments.push(styleBlock.join(', '));
  }

  const envAndSpatial: string[] = [];
  if (envTags.length > 0) {
    envAndSpatial.push(envTags.join(', '));
  }
  if (spatialNluSentences.length > 0) {
    // Separate NLU sentences with ". " for T5 sentence-boundary color-bleed isolation
    envAndSpatial.push(spatialNluSentences.join(' '));
  }
  if (envAndSpatial.length > 0) {
    baseSegments.push(envAndSpatial.join(', '));
  }

  if (atmosphereTags.length > 0) {
    baseSegments.push(atmosphereTags.join(', '));
  }

  // Quality suffix: strictly omit "no text" when textOverlays exist
  const qualitySuffix = hasTextOverlays
    ? 'very aesthetic, masterpiece'
    : 'very aesthetic, masterpiece, no text';
  baseSegments.push(qualitySuffix);

  let baseCaption = baseSegments
    .filter((s) => s.trim().length > 0)
    .join(', ')
    // Never allow stray newlines in base prompt before Text: block
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Text: Guard — MUST force tag_hint_qt = 0, strip text-killing UC, and append \nText: "..." on the final line
  let tagHintQt = hasTextOverlays ? 0 : 1;
  let textOverlayGuardActive = false;

  if (hasTextOverlays) {
    tagHintQt = 0;
    textOverlayGuardActive = true;

    const textLines: string[] = [];
    let totalOverlayChars = 0;
    for (const overlay of ir.textOverlays) {
      const sanitized = overlay.text
        .replace(/\r?\n+/g, ' ')
        .replace(/"/g, "'")
        .trim();
      if (!sanitized) continue;
      totalOverlayChars += sanitized.length;
      if (overlay.kind === 'speech_bubble') {
        textLines.push(`speech bubble, say:"${sanitized}"`);
      } else {
        textLines.push(`"${sanitized}"`);
      }
    }

    if (textLines.length > 0) {
      const joinedTextPayload =
        textLines.length === 1 && !textLines[0].startsWith('speech bubble')
          ? textLines[0]
          : textLines.join(' ');
      baseCaption = `${baseCaption}\nText: ${joinedTextPayload}`;
    }

    diagnostics.push({
      code: 'text_overlay_guard_active',
      severity: 'info',
      message:
        'Text overlay detected: forced tag_hint_qt=0, removed "no text" from quality & UC, appended final-line Text: block',
      detail: { overlayCount: ir.textOverlays.length, totalOverlayChars },
    });

    const v5CharLimit = engine === 'novelai_v5_curated' ? 374 : 750;
    if (isV5Engine(engine) && totalOverlayChars > v5CharLimit) {
      diagnostics.push({
        code: 'text_overlay_char_budget_exceeded',
        severity: 'warning',
        message: `Text overlay length (${totalOverlayChars} chars) exceeds ${engine} recommended limit (${v5CharLimit})`,
        detail: { totalOverlayChars, v5CharLimit },
      });
    }
  }

  // Base Negative Caption (UC) assembly
  const rawNegativeTerms: string[] = [
    ...DEFAULT_QUALITY_UC_BASE,
    ...(applyAntiSplit ? [...ANTI_SPLIT_UC_TERMS] : []),
    ...(needsAntiHanfuDrift ? [...ANTI_HANFU_DRIFT_UC_TERMS] : []),
    ...(genreTemplate?.negativeTags ?? []),
    ...ir.globalNegativeTags,
  ];

  const cleanNegativeTerms: string[] = [];
  for (const rawTerm of rawNegativeTerms) {
    const normNeg = normalizeWeightSyntax(rawTerm, 'negative', diagnostics);
    if (!normNeg.innerText) continue;
    // Strip all text-killing UC tags when textOverlays are active
    if (hasTextOverlays && TEXT_KILLING_UC_RE.test(normNeg.innerText)) {
      continue;
    }
    cleanNegativeTerms.push(normNeg.text);
  }
  let baseNegativeCaption = dedupeStrings(cleanNegativeTerms).join(', ');

  // Multi-Character Spatial Separation, Interaction Validation & Mutual Anti-Bleed UC
  validateCharacterInteractions(ir.characters, diagnostics);
  const resolvedCenters = resolveAndSeparateCharacterCenters(ir.characters, diagnostics);
  const colorPhrasesPerChar = ir.characters.map((ch) => extractColorPhrases(ch));

  const compiledCharCaptions = ir.characters.map((ch, idx) => {
    const c1Gender = processPositiveTags(ch.genderAndSpeciesTags);
    const c2Dna = processPositiveTags(ch.permanentDnaTags);
    const c3Attire = ch.attireAndPropsNlu.trim() ? ensureSentencePeriod(ch.attireAndPropsNlu) : '';
    const c4Pose = ch.poseAndActionNlu.trim() ? ensureSentencePeriod(ch.poseAndActionNlu) : '';
    const c5Interactions = processPositiveTags(ch.interactionTags);

    const charSegments: string[] = [];
    if (c1Gender.length > 0) charSegments.push(c1Gender.join(', '));
    if (c2Dna.length > 0) charSegments.push(c2Dna.join(', '));
    if (c3Attire) charSegments.push(c3Attire);
    if (c4Pose) charSegments.push(c4Pose);
    if (c5Interactions.length > 0) charSegments.push(c5Interactions.join(', '));

    const caption = charSegments
      .join(', ')
      .replace(/\r?\n+/g, ' ')
      .trim();

    // Mutual anti-bleed UC: inject other characters' exclusive hair/eye/outfit colors
    const ownColors = colorPhrasesPerChar[idx];
    const mutualNegColors: string[] = [];
    if (ir.characters.length > 1) {
      for (let otherIdx = 0; otherIdx < colorPhrasesPerChar.length; otherIdx++) {
        if (otherIdx === idx) continue;
        for (const phrase of colorPhrasesPerChar[otherIdx]) {
          if (!ownColors.has(phrase)) {
            mutualNegColors.push(phrase);
          }
        }
      }
      if (mutualNegColors.length > 0) {
        diagnostics.push({
          code: 'mutual_uc_injected',
          severity: 'info',
          message: `Injected mutual anti-bleed UC for character slot ${ch.slotIndex}: ${dedupeStrings(mutualNegColors).join(', ')}`,
          detail: { slotIndex: ch.slotIndex, mutualNegColors: dedupeStrings(mutualNegColors) },
        });
      }
    }

    const rawCharUcParts = ch.negativeCaption
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const normalizedCharUc: string[] = [];
    for (const part of [...rawCharUcParts, ...mutualNegColors]) {
      const normNeg = normalizeWeightSyntax(part, 'negative', diagnostics);
      if (!normNeg.innerText) continue;
      if (hasTextOverlays && TEXT_KILLING_UC_RE.test(normNeg.innerText)) continue;
      normalizedCharUc.push(normNeg.text);
    }

    return {
      caption,
      negativeCaption: dedupeStrings(normalizedCharUc).join(', '),
      centers: [resolvedCenters[idx]],
    };
  });

  // ── Stage 4: Parameter Safe Window, V5 Effort Medium Lock, CRef Check & Opus Cost ──
  const width = Math.max(64, Math.min(4096, Math.round((options.width ?? 832) / 64) * 64));
  const height = Math.max(64, Math.min(4096, Math.round((options.height ?? 1216) / 64) * 64));
  const effortMediumLocked = isV5Engine(engine) && options.effort === 'Medium';
  let steps = effortMediumLocked ? V5_MEDIUM_LOCKED_STEPS : (options.steps ?? 28);
  const sampler = effortMediumLocked
    ? 'k_euler_ancestral'
    : (options.sampler ?? 'k_euler_ancestral');
  const noiseSchedule = isV5Engine(engine)
    ? 'karras'
    : (options.noiseSchedule ?? (sampler === 'k_dpmpp_2m' ? 'exponential' : 'karras'));
  const decrisper = options.decrisper ?? false;
  const isWatercolorOrImpasto = groundedTokens.some(
    (t) =>
      t.normalized.includes('watercolor') ||
      t.normalized.includes('impasto') ||
      t.normalized.includes('oil painting'),
  );
  const cfgMin = isWatercolorOrImpasto ? 3.5 : 5.0;
  const cfgMax = isWatercolorOrImpasto ? 5.0 : 6.0;
  const requestedScale = options.scale ?? (isWatercolorOrImpasto ? 4.5 : 5.5);
  const scale = roundTo2(clamp(requestedScale, cfgMin, cfgMax));
  if (options.scale !== undefined && scale !== roundTo2(options.scale)) {
    diagnostics.push({
      code: 'cfg_safe_window_clamped',
      severity: 'info',
      message: `Clamped CFG scale from ${options.scale} to safe window [${cfgMin}, ${cfgMax}] -> ${scale}`,
      detail: { requestedScale: options.scale, clampedScale: scale, cfgMin, cfgMax },
    });
  }

  const cfgRescale = roundTo2(clamp(options.cfgRescale ?? 0.45, 0.3, 0.7));

  if (effortMediumLocked) {
    steps = V5_MEDIUM_LOCKED_STEPS;
    baseNegativeCaption = '';
    for (const c of compiledCharCaptions) {
      c.negativeCaption = '';
    }
    diagnostics.push({
      code: 'effort_medium_locked',
      severity: 'info',
      message: `V5 Effort Medium active: locked steps=${V5_MEDIUM_LOCKED_STEPS}, sampler=k_euler_ancestral, noise_schedule=karras`,
    });
  }

  // CRef DNA Conflict & V5 Relay Advisory
  let crefRecommendation: HybridCompileResult['crefRecommendation'];
  if (options.crefCheck) {
    const mode = options.crefCheck.mode ?? 'outfit_change';
    const fidelity = mode === 'outfit_change' ? 0.58 : 0.72;
    crefRecommendation = {
      strength: 1.0,
      fidelity,
      secondaryStrength: roundTo2(1 - fidelity),
    };

    const targetSlot =
      ir.characters.find((c) => c.slotIndex === (options.crefCheck?.slotIndex ?? 0)) ??
      ir.characters[0];
    if (targetSlot) {
      const crefColors = new Set<string>();
      const crefCorpus = options.crefCheck.dnaTags.join(', ');
      let m: RegExpExecArray | null;
      COLOR_PHRASE_RE.lastIndex = 0;
      while ((m = COLOR_PHRASE_RE.exec(crefCorpus)) !== null) {
        crefColors.add(`${m[1].toLowerCase()} ${m[2].toLowerCase()}`);
      }
      const promptColors = extractColorPhrases(targetSlot);
      for (const noun of ['hair', 'eyes']) {
        const crefVals = Array.from(crefColors).filter((p) => p.endsWith(` ${noun}`));
        const promptVals = Array.from(promptColors).filter((p) => p.endsWith(` ${noun}`));
        if (crefVals.length > 0 && promptVals.length > 0) {
          const overlap = crefVals.some((v) => promptVals.includes(v));
          if (!overlap) {
            diagnostics.push({
              code: 'cref_dna_conflict',
              severity: 'warning',
              message: `CRef DNA conflict on ${noun}: CRef has [${crefVals.join(', ')}] while prompt specifies [${promptVals.join(', ')}]`,
              detail: { noun, crefVals, promptVals },
            });
          }
        }
      }
    }

    if (isV5Engine(engine)) {
      diagnostics.push({
        code: 'v5_cref_relay_recommended',
        severity: 'info',
        message:
          'NovelAI V5 does not natively support CRef/Vibe; recommended V4.5 Pass 1 face/pose lock -> V5 img2img (strength 0.32–0.42) relay',
      });
    }
  }

  const opusCost = evaluateOpusZeroAnlas({
    width,
    height,
    steps,
    hasCref: Boolean(options.hasCref || options.crefCheck),
    uncachedVibeCount: options.uncachedVibeCount ?? 0,
    sampleCount: options.sampleCount ?? 1,
  });

  if (opusCost.opusZeroAnlas) {
    diagnostics.push({
      code: 'opus_zero_anlas',
      severity: 'info',
      message: opusCost.reasons[0],
      detail: { width, height, steps, totalPixels: opusCost.totalPixels },
    });
  }

  const novelAi = compiledNovelAiPayloadSchema.parse({
    baseCaption,
    negativeCaption: baseNegativeCaption,
    charCaptions: compiledCharCaptions,
    useCoords: ir.characters.length > 1,
    tagHintQt,
    width,
    height,
    steps,
    scale,
    cfgRescale,
    sampler,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    noiseSchedule,
    decrisper,
    antiSplitMode,
    textOverlayGuardActive,
  });

  const novelAiWireParameters: NovelAiWireParameters = {
    width: novelAi.width,
    height: novelAi.height,
    steps: novelAi.steps,
    scale: novelAi.scale,
    cfg_rescale: novelAi.cfgRescale,
    sampler: novelAi.sampler,
    noise_schedule: novelAi.noiseSchedule ?? 'karras',
    dynamic_thresholding: novelAi.decrisper,
    tag_hint_qt: novelAi.tagHintQt,
    ...(novelAi.seed !== undefined ? { seed: novelAi.seed } : {}),
    v4_prompt: {
      caption: {
        base_caption: novelAi.baseCaption,
        char_captions: novelAi.charCaptions.map((c) => ({
          char_caption: c.caption,
          centers: c.centers,
        })),
      },
      use_coords: novelAi.useCoords,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: {
        base_caption: novelAi.negativeCaption,
        char_captions: novelAi.charCaptions.map((c) => ({
          char_caption: c.negativeCaption,
          centers: c.centers,
        })),
      },
      legacy_uc: isV4LegacyEngine(engine),
    },
  };

  // ── Stage 5: Simultaneous Multi-Engine Compilation (OpenAI GPT-Image-1.5 & Google Gemini/Imagen 4) ──
  const refIds = [...(options.referenceAssetIds ?? [])].slice(0, 16);
  const styleGuide = options.naturalLanguageStyleGuide;

  // Build Character Anchor & Drift Shield for GPT-Image-1.5
  const characterAnchorLines = ir.characters.map((ch, idx) => {
    const label = ch.cardId ? `Character ${idx + 1} (${ch.cardId})` : `Character ${idx + 1}`;
    const dna = stripNovelAiSyntaxForNaturalLanguage(
      [...ch.genderAndSpeciesTags, ...ch.permanentDnaTags].join(', '),
    );
    const attire = stripNovelAiSyntaxForNaturalLanguage(ch.attireAndPropsNlu);
    return `${label}: permanent features [${dna || 'consistent identity'}]${attire ? `; attire [${attire}]` : ''}.`;
  });
  const characterAnchor = characterAnchorLines.join(' ').trim() || undefined;

  const driftShieldParts: string[] = [];
  if (needsAntiHanfuDrift) {
    driftShieldParts.push(
      'Preserve authentic Chinese cross-collar hanfu tailoring and architectural motifs; strictly avoid Japanese kimono, obi sashes, geta, or katana.',
    );
  }
  if (styleGuide?.avoidances?.length) {
    driftShieldParts.push(`Avoid: ${styleGuide.avoidances.join(', ')}.`);
  }
  if (options.ruleOfOneChangeDirective?.trim()) {
    driftShieldParts.push(
      `Rule of One Change: modify ONLY [${options.ruleOfOneChangeDirective.trim()}], keeping facial identity, framing, lighting, and all other elements unchanged.`,
    );
  } else {
    driftShieldParts.push(
      'Rule of One Change: keep facial features, hair color, eye color, and spatial framing strictly consistent with the character anchor.',
    );
  }
  const driftShield = driftShieldParts.join(' ');

  // OpenAI GPT-Image-1.5 Reverse 5-Section Order:
  // [1 Environment & Background] -> [2 Subject & Action] -> [3 Material & Micro-Details] -> [4 Lighting & Atmosphere] -> [5 Style & Medium]
  const gptSec1Env = [
    envTags.length > 0 ? stripNovelAiSyntaxForNaturalLanguage(envTags.join(', ')) : '',
    ...spatialNluSentences.map(stripNovelAiSyntaxForNaturalLanguage),
  ]
    .filter(Boolean)
    .join('. ');

  const gptSec2Subject = [
    subjectCameraTags.length > 0
      ? `Framing: ${stripNovelAiSyntaxForNaturalLanguage(subjectCameraTags.join(', '))}`
      : '',
    ...ir.characters.map((ch, idx) => {
      const base = stripNovelAiSyntaxForNaturalLanguage(
        [...ch.genderAndSpeciesTags, ch.poseAndActionNlu].filter(Boolean).join(', '),
      );
      return `Subject ${idx + 1}: ${base}`;
    }),
    hasTextOverlays
      ? `Render exact crisp typography: ${ir.textOverlays.map((t) => `"${t.text}"`).join(' ')}`
      : '',
  ]
    .filter(Boolean)
    .join('. ');

  const gptSec3Details = ir.characters
    .map((ch) =>
      stripNovelAiSyntaxForNaturalLanguage(
        [...ch.permanentDnaTags, ch.attireAndPropsNlu].filter(Boolean).join(', '),
      ),
    )
    .filter(Boolean)
    .join('; ');

  const gptSec4Lighting = [
    styleGuide?.lighting ?? '',
    atmosphereTags.length > 0
      ? stripNovelAiSyntaxForNaturalLanguage(atmosphereTags.join(', '))
      : '',
  ]
    .filter(Boolean)
    .join(', ');

  const gptSec5Style = [
    styleGuide?.medium ?? 'Refined high-craft editorial anime illustration',
    styleGuide?.palette ? `Palette: ${styleGuide.palette}` : '',
    styleGuide?.brushworkAndTexture ? `Texture: ${styleGuide.brushworkAndTexture}` : '',
    styleGuide?.cameraLanguage ? `Camera: ${styleGuide.cameraLanguage}` : '',
  ]
    .filter(Boolean)
    .join('. ');

  const gptPromptSections = [
    `[Environment & Background] ${ensureSentencePeriod(gptSec1Env || 'Detailed atmospheric setting matching the narrative scene')}`,
    `[Subject & Action] ${ensureSentencePeriod(gptSec2Subject || 'Clear focal subject positioned in frame')}`,
    `[Material & Details] ${ensureSentencePeriod(gptSec3Details || 'Crisp fabric folds, expressive eyes, and finely rendered textures')}`,
    `[Lighting & Atmosphere] ${ensureSentencePeriod(gptSec4Lighting || 'Balanced cinematic key light and soft atmospheric depth')}`,
    `[Style & Medium] ${ensureSentencePeriod(gptSec5Style)}`,
  ];

  const openaiGptImage15 = compiledNaturalLanguagePayloadSchema.parse({
    target: 'openai_gpt_image_1_5',
    prompt: gptPromptSections.join('\n'),
    ...(characterAnchor ? { characterAnchor } : {}),
    driftShield,
    referenceAssetIds: refIds,
  });

  // Google Gemini / Imagen 4: 100% positive phrasing, zero weight markers, strictly < 150 words
  const geminiRefPrefix =
    refIds.length > 0
      ? `Match identity and visual consistency with ${refIds.map((_, i) => `[Ref ${i + 1}]`).join(' and ')}.`
      : '';

  const geminiContentClauses = [
    styleGuide?.medium ? `${styleGuide.medium} illustration` : 'Refined editorial illustration',
    subjectCameraTags.length > 0
      ? `featuring ${stripNovelAiSyntaxForNaturalLanguage(subjectCameraTags.join(', '))}`
      : '',
    ...ir.characters.map((ch) =>
      stripNovelAiSyntaxForNaturalLanguage(
        [
          ...ch.genderAndSpeciesTags,
          ...ch.permanentDnaTags,
          ch.attireAndPropsNlu,
          ch.poseAndActionNlu,
        ]
          .filter(Boolean)
          .join(', '),
      ),
    ),
    ...spatialNluSentences.map(stripNovelAiSyntaxForNaturalLanguage),
    envTags.length > 0
      ? `set in ${stripNovelAiSyntaxForNaturalLanguage(envTags.slice(0, 6).join(', '))}`
      : '',
    atmosphereTags.length > 0
      ? `illuminated by ${stripNovelAiSyntaxForNaturalLanguage(atmosphereTags.slice(0, 5).join(', '))}`
      : '',
    hasTextOverlays
      ? `displaying clear legible lettering reading ${ir.textOverlays.map((t) => `"${t.text}"`).join(' ')}`
      : '',
    styleGuide?.palette ? `with ${styleGuide.palette} color harmony` : '',
  ]
    .map((s) =>
      s
        // Guarantee zero NovelAI weight syntax and zero negative phrasing
        .replace(/::/g, '')
        .replace(/[{}[\]]/g, '')
        .replace(/\bno\s+text\b/gi, '')
        .replace(/\bwithout\s+[^,.]+/gi, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean);

  const geminiBody = ensureSentencePeriod(geminiContentClauses.join(', '));
  const geminiRaw = geminiRefPrefix ? `${geminiRefPrefix} ${geminiBody}` : geminiBody;
  const geminiTrimmed = trimToWordBudget(geminiRaw, GEMINI_MAX_WORDS);
  if (geminiTrimmed.trimmed) {
    diagnostics.push({
      code: 'gemini_word_budget_trimmed',
      severity: 'info',
      message: `Trimmed Gemini/Imagen 4 prompt to stay strictly under 150 words (${GEMINI_MAX_WORDS} words max)`,
    });
  }

  const googleGeminiImagen4 = compiledNaturalLanguagePayloadSchema.parse({
    target: 'google_gemini_imagen_4',
    prompt: geminiTrimmed.text,
    referenceAssetIds: refIds,
  });
  if (engine === 'google_gemini_imagen_4') {
    diagnostics.push({
      code: 'visual_model_not_implemented_in_050',
      severity: 'warning',
      message:
        'VISUAL_MODEL_NOT_IMPLEMENTED_IN_050: google_gemini_imagen_4 is not selectable or executable in 0.5.0 (readonly legacy preview only).',
    });
  }

  return {
    engine,
    novelAi,
    novelAiWireParameters,
    openaiGptImage15,
    googleGeminiImagen4,
    groundedTokens,
    droppedSlop,
    diagnostics,
    opusCost,
    effortMediumLocked,
    ...(crefRecommendation ? { crefRecommendation } : {}),
    llmTokensConsumed: 0,
  };
}
