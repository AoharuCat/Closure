import type {
  BookDistributionProfile,
  CoverAspectRatio,
  CoverCompositionScheme,
  CoverLayoutSpec,
  CoverRenderCompositeInput,
  CoverRenderCompositeResult,
  CoverTitlePosition,
  VisualAssetDeleteInput,
  VisualAssetDeleteResult,
  VisualAssetFavoriteInput,
  VisualAssetFavoriteResult,
  VisualAssetRecord,
  VisualAssetSaveSpoilerInput,
  VisualAssetSaveSpoilerResult,
  VisualContentRail,
  VisualOperationProposal,
  VisualOperationResumeInput,
  VisualOpportunityCandidate,
  VisualPipelineJob,
  VisualProviderEngine,
  VisualStylePack,
} from '@closure/shared-contracts';
import type { VisualStudioApiResult } from '../../../../shared/api/visualStudioApi';
import { normalizeProjectPathForCompare } from '../../../../shared/store/projectRunBusy';
import type { CoverKonvaLayoutDraft } from './visualStudioDraftStore';
import { getDesktopBridge } from '../../../../shared/api/callDesktop';

const OPUS_FREE_MAX_PIXELS = 1_048_576;
const OPUS_FREE_MAX_STEPS = 28;

export const DEFAULT_VISUAL_NEGATIVE_PROMPT =
  'lowres, artistic error, worst quality, bad quality, jpeg artifacts, bad anatomy, bad hands, watermark, logo';

export function resolveProjectAllowedRail(
  writingRulesByPath:
    | Readonly<Record<string, { bookDistributionProfile?: BookDistributionProfile }>>
    | undefined,
  projectPath: string | null | undefined,
  authoritativeAllowAdult?: boolean,
): VisualContentRail {
  if (authoritativeAllowAdult === true) return 'adult_only';
  if (!projectPath || !writingRulesByPath) return 'general';
  const key = normalizeProjectPathForCompare(projectPath);
  const profile = writingRulesByPath[key]?.bookDistributionProfile;
  return profile === 'adult_native_r18' || profile === 'dual_track_hybrid'
    ? 'adult_only'
    : 'general';
}

export interface ExtendedCoverRenderCompositeInput extends CoverRenderCompositeInput {
  readonly fontPreset?: string;
  readonly layout?: CoverKonvaLayoutDraft;
}

export interface UnbindBacklinkResult {
  readonly ok: boolean;
  readonly unbound: boolean;
  readonly useId: string;
  readonly error?: string;
}

export interface BatchPromptItemSpec {
  readonly subjectId?: string;
  readonly subjectLabel?: string;
  readonly compiledPrompt: string;
  readonly negativePrompt?: string;
  readonly width?: number;
  readonly height?: number;
  readonly steps?: number;
}

export interface EstimatedAnlasSummary {
  readonly estimatedAnlas: number;
  readonly perImageAnlas: number;
  readonly opusFreeEligible: boolean;
}

export interface VisualCardProfile {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly genderTags: string[];
  readonly permanentDnaTags: string[];
  readonly outfitText: string;
  readonly atmosphereText: string;
  readonly rawAppearance: string;
}

interface ExtendedVisualStudioPreloadBridge {
  operationResume?: (input: unknown) => Promise<unknown>;
  assetDelete?: (input: unknown) => Promise<unknown>;
  assetFavorite?: (input: unknown) => Promise<unknown>;
  assetSaveSpoiler?: (input: unknown) => Promise<unknown>;
  coverRenderComposite?: (input: unknown) => Promise<unknown>;
  unbindBacklink?: (input: unknown) => Promise<unknown>;
}

function readExtendedVisualBridge(): ExtendedVisualStudioPreloadBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (getDesktopBridge() as { visualStudio?: ExtendedVisualStudioPreloadBridge } | undefined)
    ?.visualStudio;
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function invokeExtendedBridge<T>(
  methodName: keyof ExtendedVisualStudioPreloadBridge,
  payload: unknown,
): Promise<VisualStudioApiResult<T>> {
  const bridge = readExtendedVisualBridge();
  const fn = bridge?.[methodName];
  if (typeof fn !== 'function') {
    return {
      ok: false,
      error: `desktop visualStudio bridge unavailable: ${String(methodName)}`,
      unavailable: true,
    };
  }
  try {
    const data = (await fn(payload)) as T;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: toErrorMessage(err) };
  }
}

export function invokeVisualOperationResume(
  input: VisualOperationResumeInput,
): Promise<VisualStudioApiResult<VisualPipelineJob>> {
  return invokeExtendedBridge<VisualPipelineJob>('operationResume', input);
}

export function invokeVisualAssetDelete(
  input: VisualAssetDeleteInput,
): Promise<VisualStudioApiResult<VisualAssetDeleteResult>> {
  return invokeExtendedBridge<VisualAssetDeleteResult>('assetDelete', input);
}

export function invokeVisualAssetFavorite(
  input: VisualAssetFavoriteInput,
): Promise<VisualStudioApiResult<VisualAssetFavoriteResult>> {
  return invokeExtendedBridge<VisualAssetFavoriteResult>('assetFavorite', input);
}

export function invokeVisualAssetSaveSpoiler(
  input: VisualAssetSaveSpoilerInput,
): Promise<VisualStudioApiResult<VisualAssetSaveSpoilerResult>> {
  return invokeExtendedBridge<VisualAssetSaveSpoilerResult>('assetSaveSpoiler', input);
}

export function invokeCoverRenderComposite(
  input: ExtendedCoverRenderCompositeInput,
): Promise<VisualStudioApiResult<CoverRenderCompositeResult>> {
  return invokeExtendedBridge<CoverRenderCompositeResult>('coverRenderComposite', input);
}

export function invokeVisualAssetUnbindBacklink(input: {
  projectId: string;
  useId: string;
}): Promise<VisualStudioApiResult<UnbindBacklinkResult>> {
  return invokeExtendedBridge<UnbindBacklinkResult>('unbindBacklink', input);
}

/**
 * Deterministic Anlas estimator aligned 1:1 with `hybridPromptCompiler.ts#evaluateOpusZeroAnlas`.
 * - 0-Anlas base cost applies ONLY when `confirmedOpusTier === true` inside `<= 1MP` & `<= 28 steps`.
 * - Includes CRef (+5/img), uncached Vibe encoding (+2/vibe), and >4 Vibe surcharge (+2*(vibes-4)/img).
 */
export function estimateVisualBatchAnlas(input: {
  engine: VisualProviderEngine;
  width: number;
  height: number;
  steps: number;
  sampleCount: number;
  hasCref?: boolean;
  vibeCount?: number;
  uncachedVibeCount?: number;
  confirmedOpusTier?: boolean;
}): EstimatedAnlasSummary {
  const count = Math.max(1, Math.floor(input.sampleCount));
  const steps = Math.max(1, Math.min(50, Math.floor(input.steps || OPUS_FREE_MAX_STEPS)));
  const totalPixels = Math.max(64 * 64, input.width * input.height);
  const isNovelAi = input.engine.startsWith('novelai_');
  const withinPixelBudget = totalPixels <= OPUS_FREE_MAX_PIXELS;
  const withinStepBudget = steps <= OPUS_FREE_MAX_STEPS;
  const totalVibes = Math.max(0, Math.floor(input.vibeCount ?? 0));
  const uncachedVibes = Math.max(0, Math.floor(input.uncachedVibeCount ?? 0));
  const excessVibes = Math.max(0, totalVibes - 4);
  const confirmedOpus = input.confirmedOpusTier === true;

  const areaFactor = Math.max(1, totalPixels / OPUS_FREE_MAX_PIXELS);
  const stepFactor = Math.max(1, steps / OPUS_FREE_MAX_STEPS);
  const basePerImage =
    confirmedOpus && isNovelAi && withinPixelBudget && withinStepBudget
      ? 0
      : Math.max(5, Math.ceil(17 * areaFactor * stepFactor));
  const crefExtra = input.hasCref ? 5 : 0;
  const excessVibeExtra = excessVibes * 2;
  const uncachedVibeTotal = uncachedVibes * 2;
  const perImageAnlas = basePerImage + crefExtra + excessVibeExtra;
  const estimatedAnlas = perImageAnlas * count + uncachedVibeTotal;
  const opusFreeEligible =
    isNovelAi &&
    withinPixelBudget &&
    withinStepBudget &&
    !input.hasCref &&
    uncachedVibes === 0 &&
    excessVibes === 0 &&
    (input.confirmedOpusTier === undefined ? true : confirmedOpus);

  return {
    estimatedAnlas,
    perImageAnlas,
    opusFreeEligible,
  };
}

// ── Bilingual Visual Concept Lexicon (converts setting-card prose to clean English / Danbooru tags) ──

const VISUAL_TERM_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/男主|少年|青年|男性|男子|大叔|师兄|公子|剑客/i, '1boy, male focus'],
  [/女主|少女|女性|女子|师姐|仙子|公主|女王|大小姐/i, '1girl, female focus'],
  [/主角|主人公/i, '1person, protagonist focus'],
  [/配角|同伴|伙伴/i, '1person, companion portrait'],
  [/银发|白发/i, 'silver hair'],
  [/黑发|墨发|乌发/i, 'black hair'],
  [/金发|黄发/i, 'blonde hair'],
  [/红发|赤发/i, 'red hair'],
  [/蓝发|青发/i, 'blue hair'],
  [/紫发/i, 'purple hair'],
  [/棕发|褐发/i, 'brown hair'],
  [/长发/i, 'long hair'],
  [/短发/i, 'short hair'],
  [/马尾/i, 'ponytail'],
  [/双马尾/i, 'twintails'],
  [/丸子头|发髻/i, 'hair bun'],
  [/琥珀瞳|琥珀色|金瞳/i, 'amber eyes'],
  [/红瞳|赤瞳|猩红/i, 'red eyes'],
  [/蓝瞳|碧瞳|冰蓝/i, 'blue eyes'],
  [/绿瞳|翠瞳/i, 'green eyes'],
  [/紫瞳/i, 'purple eyes'],
  [/黑瞳|墨瞳/i, 'black eyes'],
  [/异瞳/i, 'heterochromia'],
  [/汉服|古装|长袍|道袍|青衫|广袖|仙侠/i, 'hanfu, chinese clothes, flowing robes'],
  [/盔甲|铠甲|战甲|重甲/i, 'armor, battle attire'],
  [/校服|制服|学园/i, 'school uniform'],
  [/礼服|长裙|洋装|晚礼服/i, 'elegant dress, formal attire'],
  [/西装|风衣|大衣/i, 'suit, coat, modern fashion'],
  [/常服|日常|便服|休闲/i, 'casual clothes'],
  [/战损|破损|伤痕/i, 'battle-worn, torn clothes, dramatic tension'],
  [/长剑|佩剑|剑/i, 'holding sword, katana or jian'],
  [/长枪|长矛/i, 'holding spear'],
  [/提灯|灯笼|孤灯/i, 'holding glowing lantern, warm lantern light'],
  [/半身像|半身|立绘/i, 'upper body, portrait, looking at viewer'],
  [/全身|定妆|三视图/i, 'full body, character sheet, clean background'],
  [/特写|关键剧情|近景/i, 'close-up, expressive face, dramatic cinematic lighting'],
  [/头像/i, 'headshot portrait, centered face, detailed eyes'],
  [/背影|剪影/i, 'from behind, dramatic silhouette'],
  [/雨夜|细雨|夜雨|暴雨/i, 'rainy night, wet reflections, overcast atmosphere'],
  [/月光|冷月|满月/i, 'moonlight, cool silver rim lighting'],
  [/黄昏|夕阳|落日|残阳/i, 'sunset, golden hour, warm backlighting'],
  [/雪|冰|寒潭|玄冰|雪山/i, 'snow, frost, icy crystalline atmosphere'],
  [/森林|竹林|古树/i, 'misty forest, dappled foliage light'],
  [
    /宫殿|古亭|宗门|仙山|楼阁|古城/i,
    'traditional east asian architecture, ancient pavilion, misty mountains',
  ],
  [/都市|霓虹|街景|赛博/i, 'modern cityscape, dramatic urban lighting'],
  [/水彩|清透水彩|淡彩/i, 'watercolor (medium), soft translucent shading'],
  [/水墨|国风|工笔/i, 'ink wash painting, painterly brushwork, refined lineart'],
  [/厚涂|油画/i, 'impasto, oil painting (medium), rich painterly texture'],
  [/赛璐璐|日系|轻小说|动漫/i, 'anime coloring, crisp lineart, light novel illustration'],
  [/暗黑|哥特|悬疑/i, 'chiaroscuro, moody dark atmosphere, volumetric shadows'],
  [/奇幻|魔法|灵气/i, 'fantasy art, glowing ethereal particles, mystical ambiance'],
];

function dedupeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readStringFields(obj: Record<string, unknown> | null, keys: readonly string[]): string[] {
  if (!obj) return [];
  const out: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      out.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) {
          out.push(item.trim());
        }
      }
    }
  }
  return out;
}

/**
 * Extracts explicit English/Danbooru tokens and maps Chinese visual descriptors into clean
 * English/Danbooru tags. Never leaks raw Chinese UI headers as remote prompt text.
 */
export function translateVisualPhraseToTags(rawText: string): string[] {
  const text = rawText.trim();
  if (!text) return [];
  const tags: string[] = [];

  // 1. Preserve valid NovelAI weight syntax (`0.6::artist:foo ::`) and ASCII/English visual phrases
  const rawSegments = text
    .split(/[,，;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of rawSegments) {
    if (/^[a-zA-Z0-9_\s.:()\-/'"+]+$/.test(seg) && /[a-zA-Z]{2,}/.test(seg)) {
      tags.push(seg);
    }
  }

  // 2. Map bilingual/Chinese visual keywords into concrete Danbooru/English visual tags
  for (const [pattern, mapped] of VISUAL_TERM_MAP) {
    if (pattern.test(text)) {
      for (const part of mapped.split(',')) {
        if (part.trim()) tags.push(part.trim());
      }
    }
  }

  return dedupeTags(tags);
}

/**
 * Clamps and snaps an arbitrary pixel dimension to the nearest multiple of 64 within `[64, 4096]`
 * so derived proposals always satisfy `visualOperationProposalSchema` (`multipleOf(64)`).
 */
export function snapVisualDimensionToMultipleOf64(
  value: number | undefined,
  fallback: number,
): number {
  const safeFallback =
    Number.isFinite(fallback) && fallback > 0
      ? Math.max(64, Math.min(4096, Math.round(fallback / 64) * 64))
      : 832;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return safeFallback;
  }
  const clamped = Math.max(64, Math.min(4096, value));
  return Math.max(64, Math.min(4096, Math.round(clamped / 64) * 64));
}

/**
 * Normalizes a free-text visual field into clean non-CJK English/Danbooru tags for NovelAI IR.
 * Returns `fallbackTags` when the input contains only untranslatable CJK prose (e.g. a Chinese chapter title).
 */
export function normalizeVisualPromptFieldForIr(
  rawText: string,
  fallbackTags: readonly string[] = [],
): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  const translated = translateVisualPhraseToTags(trimmed);
  if (translated.length > 0) return translated;
  if (!/[\u3400-\u9fff\uf900-\ufaff]/.test(trimmed)) {
    return [trimmed];
  }
  return dedupeTags(fallbackTags);
}

export function extractCardVisualProfile(card: Record<string, unknown>): VisualCardProfile {
  const fields = asRecord(card.fields);
  const id = String(card.id ?? card.name ?? 'card').trim();
  const name = String(card.name ?? id).trim();
  const type = String(card.type ?? 'character')
    .trim()
    .toLowerCase();

  const dnaParts = [
    ...readStringFields(card, [
      'permanentDnaTags',
      'visualDna',
      'visual_dna',
      'visualTags',
      'appearance',
    ]),
    ...readStringFields(fields, [
      'permanentDnaTags',
      'visualDna',
      'visual_dna',
      'visualTags',
      'appearance',
      'hair',
      'eyes',
    ]),
  ];
  const outfitParts = [
    ...readStringFields(card, ['outfit', 'attire', 'costume', 'equipment', 'weapon']),
    ...readStringFields(fields, ['outfit', 'attire', 'costume', 'equipment', 'weapon']),
  ];
  const atmosphereParts = [
    ...readStringFields(card, [
      'environment',
      'atmosphere',
      'sensory',
      'lighting',
      'architecture',
      'description',
      'summary',
    ]),
    ...readStringFields(fields, [
      'environment',
      'atmosphere',
      'sensory',
      'lighting',
      'architecture',
      'description',
      'summary',
    ]),
  ];
  const genderRaw = [
    ...readStringFields(card, ['gender', 'sex', 'species', 'role']),
    ...readStringFields(fields, ['gender', 'sex', 'species', 'role']),
    ...dnaParts,
    ...atmosphereParts,
  ].join(' ');

  let genderTags: string[] = [];
  if (type === 'character') {
    if (/\b(male|boy|man)\b|男|少年|青年|师兄|公子/i.test(genderRaw)) {
      genderTags = ['1boy'];
    } else if (/\b(female|girl|woman)\b|女|少女|师姐|仙子|公主/i.test(genderRaw)) {
      genderTags = ['1girl'];
    } else {
      genderTags = ['1person'];
    }
  }

  const rawAppearance = [...dnaParts, ...outfitParts, ...atmosphereParts].join(', ');
  const permanentDnaTags = translateVisualPhraseToTags(dnaParts.join(', '));
  return {
    id,
    name,
    type,
    genderTags,
    permanentDnaTags,
    outfitText: outfitParts.join(', '),
    atmosphereText: atmosphereParts.join(', '),
    rawAppearance,
  };
}

function resolveStylePackTags(
  styleLabel: string | undefined,
  stylePacks: readonly VisualStylePack[],
): {
  positiveTags: string[];
  negativeTags: string[];
  matchedPack: VisualStylePack | null;
} {
  const trimmed = (styleLabel ?? '').trim();
  const matchedPack =
    (trimmed
      ? stylePacks.find(
          (p) =>
            p.name.trim().toLowerCase() === trimmed.toLowerCase() ||
            p.packId.trim().toLowerCase() === trimmed.toLowerCase(),
        )
      : null) ??
    stylePacks.find((p) => p.lockedForBook) ??
    stylePacks[0] ??
    null;

  const positiveTags: string[] = [];
  const negativeTags: string[] = [];
  if (matchedPack) {
    if (matchedPack.novelAiConfig.qualityPrefix.trim()) {
      positiveTags.push(matchedPack.novelAiConfig.qualityPrefix.trim());
    }
    if (matchedPack.novelAiConfig.artistString.trim()) {
      positiveTags.push(matchedPack.novelAiConfig.artistString.trim());
    }
    for (const tag of matchedPack.novelAiConfig.eraAndMediumTags) {
      if (tag.trim()) positiveTags.push(tag.trim());
    }
    if (matchedPack.novelAiConfig.negativeGuardUc.trim()) {
      negativeTags.push(matchedPack.novelAiConfig.negativeGuardUc.trim());
    }
  }
  if (
    trimmed &&
    (!matchedPack || matchedPack.name.trim().toLowerCase() !== trimmed.toLowerCase())
  ) {
    positiveTags.push(...translateVisualPhraseToTags(trimmed));
  }
  return {
    positiveTags: dedupeTags(positiveTags),
    negativeTags: dedupeTags(negativeTags),
    matchedPack,
  };
}

function defaultFramingForCardType(cardType: string): string[] {
  switch (cardType) {
    case 'location':
      return ['no humans', 'scenery', 'wide shot', 'detailed environment', 'atmospheric lighting'];
    case 'item':
      return [
        'no humans',
        'still life',
        'object focus',
        'intricate craftsmanship',
        'studio lighting',
      ];
    case 'organization':
      return ['emblem', 'symbolic crest', 'architectural hall', 'atmospheric lighting'];
    default:
      return ['solo', 'portrait', 'detailed face', 'expressive eyes', 'cinematic lighting'];
  }
}

export function buildBatchMatrixItemPrompts(input: {
  subjects: readonly string[];
  actions: readonly string[];
  styles: readonly string[];
  repeatFactor: number;
  assetCards: readonly Record<string, unknown>[];
  stylePacks: readonly VisualStylePack[];
  width: number;
  height: number;
  steps: number;
}): {
  compiledPrompt: string;
  negativePrompt: string;
  itemPrompts: BatchPromptItemSpec[];
  stylePackId?: string;
} {
  const factor = Math.max(1, Math.min(8, Math.floor(input.repeatFactor || 1)));
  const items: BatchPromptItemSpec[] = [];
  let chosenPackId: string | undefined;

  for (const subject of input.subjects) {
    const matchedCard = input.assetCards.find((c) => {
      if (!c || typeof c !== 'object') return false;
      const name = String(c.name ?? '')
        .trim()
        .toLowerCase();
      const id = String(c.id ?? '')
        .trim()
        .toLowerCase();
      const needle = subject.trim().toLowerCase();
      return Boolean(needle) && (name === needle || id === needle);
    });
    const profile = matchedCard ? extractCardVisualProfile(matchedCard) : null;

    for (const action of input.actions) {
      const actionTags = translateVisualPhraseToTags(action);
      for (const style of input.styles) {
        const styleInfo = resolveStylePackTags(style, input.stylePacks);
        if (!chosenPackId && styleInfo.matchedPack) {
          chosenPackId = styleInfo.matchedPack.packId;
        }

        const promptParts = dedupeTags([
          'masterpiece, best quality, very aesthetic',
          ...(profile?.genderTags ?? []),
          ...defaultFramingForCardType(profile?.type ?? 'character'),
          ...(profile?.permanentDnaTags ?? []),
          ...translateVisualPhraseToTags(profile?.outfitText ?? ''),
          ...translateVisualPhraseToTags(profile?.atmosphereText ?? ''),
          ...(profile ? [] : translateVisualPhraseToTags(subject)),
          ...actionTags,
          ...styleInfo.positiveTags,
          'depth of field, high detail',
        ]);
        const negativeParts = dedupeTags([
          DEFAULT_VISUAL_NEGATIVE_PROMPT,
          ...styleInfo.negativeTags,
        ]);

        for (let r = 0; r < factor; r += 1) {
          items.push({
            ...(profile?.id ? { subjectId: profile.id } : {}),
            subjectLabel: `${subject} / ${action} / ${style}${factor > 1 ? ` #${r + 1}` : ''}`,
            compiledPrompt: promptParts.join(', '),
            negativePrompt: negativeParts.join(', '),
            width: input.width,
            height: input.height,
            steps: input.steps,
          });
        }
      }
    }
  }

  return {
    compiledPrompt:
      items[0]?.compiledPrompt ??
      'masterpiece, best quality, detailed illustration, cinematic lighting',
    negativePrompt: items[0]?.negativePrompt ?? DEFAULT_VISUAL_NEGATIVE_PROMPT,
    itemPrompts: items,
    ...(chosenPackId ? { stylePackId: chosenPackId } : {}),
  };
}

export function buildMissingCardsItemPrompts(input: {
  cards: readonly Record<string, unknown>[];
  stylePacks: readonly VisualStylePack[];
  width: number;
  height: number;
  steps: number;
}): {
  compiledPrompt: string;
  negativePrompt: string;
  itemPrompts: BatchPromptItemSpec[];
  stylePackId?: string;
} {
  const styleInfo = resolveStylePackTags(undefined, input.stylePacks);
  const items: BatchPromptItemSpec[] = input.cards.map((card) => {
    const profile = extractCardVisualProfile(card);
    const promptParts = dedupeTags([
      'masterpiece, best quality, very aesthetic',
      ...profile.genderTags,
      ...defaultFramingForCardType(profile.type),
      ...profile.permanentDnaTags,
      ...translateVisualPhraseToTags(profile.outfitText),
      ...translateVisualPhraseToTags(profile.atmosphereText),
      ...styleInfo.positiveTags,
      'clean composition, high detail',
    ]);
    const negativeParts = dedupeTags([DEFAULT_VISUAL_NEGATIVE_PROMPT, ...styleInfo.negativeTags]);
    return {
      subjectId: profile.id,
      subjectLabel: profile.name,
      compiledPrompt: promptParts.join(', '),
      negativePrompt: negativeParts.join(', '),
      width: input.width,
      height: input.height,
      steps: input.steps,
    };
  });

  return {
    compiledPrompt:
      items[0]?.compiledPrompt ??
      'masterpiece, best quality, detailed character portrait, cinematic lighting',
    negativePrompt: items[0]?.negativePrompt ?? DEFAULT_VISUAL_NEGATIVE_PROMPT,
    itemPrompts: items,
    ...(styleInfo.matchedPack ? { stylePackId: styleInfo.matchedPack.packId } : {}),
  };
}

export function buildCoverCompiledPrompt(input: {
  titleText: string;
  subtitleText?: string;
  genre?: string;
  tone?: string;
  scheme: CoverCompositionScheme;
  renderMode: CoverLayoutSpec['titleRenderMode'];
  titlePosition?: CoverTitlePosition;
  aspectRatio?: CoverAspectRatio;
  stylePacks: readonly VisualStylePack[];
}): { compiledPrompt: string; negativePrompt: string } {
  const styleInfo = resolveStylePackTags(undefined, input.stylePacks);
  const titleSpaceTag =
    input.titlePosition === 'bottom'
      ? 'clean lower negative space for book title'
      : 'clean upper negative space for book title';
  const compositionRatioTag =
    input.aspectRatio === '9:16'
      ? 'tall 9:16 vertical composition'
      : input.aspectRatio === '1:1'
        ? 'square composition'
        : input.aspectRatio === '16:9'
          ? 'wide horizontal composition'
          : 'vertical composition';
  const schemeTags =
    input.scheme === 'world_mood_silhouette'
      ? [
          'wide environmental composition',
          'dramatic silhouette',
          'epic atmospheric landscape',
          titleSpaceTag,
        ]
      : input.scheme === 'dual_fate_tension'
        ? [
            'two characters',
            'dramatic rivalry composition',
            'contrasting warm and cool lighting',
            titleSpaceTag,
          ]
        : [
            'single focal protagonist portrait',
            'bold thumbnail readability',
            'cinematic rim lighting',
            titleSpaceTag,
          ];
  const genreTags = translateVisualPhraseToTags(`${input.genre ?? ''} ${input.tone ?? ''}`);
  const positiveParts = dedupeTags([
    'masterpiece, best quality, book cover illustration',
    compositionRatioTag,
    ...schemeTags,
    ...genreTags,
    ...styleInfo.positiveTags,
    ...(input.renderMode === 'konva_vector_overlay_no_text' ? ['no text, clean artwork'] : []),
  ]);
  const textLine =
    input.renderMode === 'nai_v5_native_text' && input.titleText.trim()
      ? `\nText: "${input.titleText.trim()}"`
      : '';
  const negRaw = dedupeTags([DEFAULT_VISUAL_NEGATIVE_PROMPT, ...styleInfo.negativeTags]);
  const negativeParts =
    input.renderMode === 'nai_v5_native_text'
      ? negRaw.filter((t) => !/\bno text\b|\btext\b/i.test(t))
      : dedupeTags([...negRaw, 'text, typography, letters']);

  return {
    compiledPrompt: `${positiveParts.join(', ')}${textLine}`,
    negativePrompt: negativeParts.join(', '),
  };
}

export function buildDirectorCandidatePrompt(input: {
  candidate: VisualOpportunityCandidate;
  assetCards: readonly Record<string, unknown>[];
  stylePacks: readonly VisualStylePack[];
}): { compiledPrompt: string; negativePrompt: string } {
  const styleInfo = resolveStylePackTags(undefined, input.stylePacks);
  const matchedCard = input.assetCards.find(
    (c) =>
      String(c.id ?? '') === input.candidate.subjectId ||
      String(c.name ?? '') === input.candidate.subjectLabel,
  );
  const profile = matchedCard ? extractCardVisualProfile(matchedCard) : null;

  const classTags: Record<VisualOpportunityCandidate['assetClass'], string[]> = {
    character_sheet_multi_view: [
      'character turnaround sheet',
      'multiple views',
      'front view',
      'side view',
      'clean neutral background',
    ],
    character_portrait: ['portrait', 'upper body', 'detailed face', 'expressive eyes'],
    master_background: [
      'no humans',
      'scenery',
      'wide environmental concept art',
      'architectural depth',
    ],
    lighting_variant: ['atmospheric relighting', 'cinematic color grading', 'moody shadows'],
    event_cg: ['cinematic key visual', 'dynamic storytelling composition', 'dramatic lighting'],
    book_cover: [
      'book cover illustration',
      'vertical composition',
      'clean upper title space',
      'no text',
    ],
    volume_cover: [
      'volume cover illustration',
      'vertical composition',
      'clean upper title space',
      'no text',
    ],
  };

  const positiveParts = dedupeTags([
    'masterpiece, best quality, very aesthetic',
    ...(profile?.genderTags ?? []),
    ...(classTags[input.candidate.assetClass] ?? ['detailed illustration']),
    ...(profile?.permanentDnaTags ?? []),
    ...translateVisualPhraseToTags(profile?.outfitText ?? ''),
    ...translateVisualPhraseToTags(profile?.atmosphereText ?? ''),
    ...styleInfo.positiveTags,
  ]);
  const negativeParts = dedupeTags([DEFAULT_VISUAL_NEGATIVE_PROMPT, ...styleInfo.negativeTags]);
  return {
    compiledPrompt: positiveParts.join(', '),
    negativePrompt: negativeParts.join(', '),
  };
}

export function extractArtistsFromPromptText(
  text: string,
): Array<{ artistId: string; weight: number }> {
  const out: Array<{ artistId: string; weight: number }> = [];
  const seen = new Set<string>();
  const weightedRe = /(-?\d+(?:\.\d+)?)::\s*artist:([^:\s,]+)\s*::/gi;
  let match: RegExpExecArray | null;
  while ((match = weightedRe.exec(text)) !== null) {
    const artistId = match[2].trim();
    const weight = Number(match[1]);
    if (artistId && !seen.has(artistId.toLowerCase()) && Number.isFinite(weight)) {
      seen.add(artistId.toLowerCase());
      out.push({ artistId, weight: Math.max(-3, Math.min(3, weight)) });
    }
  }
  const plainRe = /artist:([a-zA-Z0-9_()\-]+)/gi;
  while ((match = plainRe.exec(text)) !== null) {
    const artistId = match[1].trim();
    if (artistId && !seen.has(artistId.toLowerCase())) {
      seen.add(artistId.toLowerCase());
      out.push({ artistId, weight: 0.6 });
    }
  }
  return out;
}

export function readVisualAssetMetadataRecord(asset: VisualAssetRecord): Record<string, unknown> {
  const raw = (asset as { metadataJson?: unknown }).metadataJson;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}
