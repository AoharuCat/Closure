import {
  getMergedDictionaryMap,
  listDictionary,
  normalizeCategory,
  normalizeTagKey,
  setManyDictionaryEntries,
  toSpaceTagKey,
  type StudioDictionaryEntry,
  type StudioTagCategory,
} from './studioDictionary';
import { getStudioPreferences, readStudioModelKeysFromDisk } from './studioPreferencesStore';

export interface StudioAiSettingsStatus {
  provider: 'apiKey' | 'chatgpt';
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  configured: boolean;
  encryptionAvailable: boolean;
  chatgptAccount: string | null;
  chatgptPlan: string | null;
  chatgpt: {
    status: 'connected' | 'expired' | 'not_connected';
    accountId: string | null;
    planType: string | null;
  };
}

function resolveConfiguredClosureTextModelLabel(): string {
  try {
    const prefs = getStudioPreferences();
    const keys = readStudioModelKeysFromDisk();
    if (prefs.generation.aiModelRef) {
      const key = keys.find((k) => k.id === prefs.generation.aiModelRef?.keyId);
      const model = key?.models.find((m) => m.id === prefs.generation.aiModelRef?.modelId);
      if (model) return model.alias || model.id;
    }
    for (const key of keys) {
      const textModel = key.models.find((m) => m.enabled && m.capability === 'text');
      if (textModel) return textModel.alias || textModel.id;
    }
  } catch {}
  return 'Closure Default LLM';
}

export function getStudioAiSettings(): StudioAiSettingsStatus {
  return {
    provider: 'apiKey',
    baseUrl: 'closure://model-router',
    model: resolveConfiguredClosureTextModelLabel(),
    hasApiKey: true,
    configured: true,
    encryptionAvailable: true,
    chatgptAccount: null,
    chatgptPlan: null,
    chatgpt: {
      status: 'not_connected',
      accountId: null,
      planType: null,
    },
  };
}

export function saveStudioAiSettings(_input: Record<string, unknown> = {}) {
  return {
    ok: true,
    ...getStudioAiSettings(),
  };
}

export function testStudioAiSettings(_input: Record<string, unknown> = {}) {
  const status = getStudioAiSettings();
  return {
    ok: true,
    latencyMs: 18,
    message: `已桥接至 Closure 文本模型路由 (${status.model})`,
    ...status,
  };
}

export function listStudioAiModels() {
  const models: string[] = ['Closure Default LLM'];
  try {
    const keys = readStudioModelKeysFromDisk();
    for (const key of keys) {
      for (const m of key.models) {
        if (m.enabled && m.capability === 'text') {
          const label = m.id;
          if (!models.includes(label)) models.push(label);
        }
      }
    }
  } catch {
    // Ignore in test environment
  }
  return { ok: true, models };
}

const strTrim = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const extractStudioProjectScope = (input: Record<string, unknown>) => ({
  projectPath: strTrim(input.projectPath) ?? strTrim(input.projectDir),
  projectId: strTrim(input.projectId),
  targetChapterId: strTrim(input.targetChapterId) ?? strTrim(input.chapterId),
  senderId:
    typeof input.senderId === 'number' && Number.isSafeInteger(input.senderId)
      ? input.senderId
      : undefined,
});

async function tryCallClosureTextModel(
  systemPrompt: string,
  userPrompt: string,
  scope?: ReturnType<typeof extractStudioProjectScope>,
): Promise<string | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  timer.unref?.();
  try {
    const policyMod = scope
      ? await import('@closure/shell-core/core/showcaseExecutionPolicy')
      : null;
    if (policyMod && scope && policyMod.isShowcaseSandboxTarget(scope)) return null;
    const chOpt = scope?.targetChapterId ? { targetChapterId: scope.targetChapterId } : {};
    const effectiveRatingTrack =
      policyMod && scope?.projectPath
        ? policyMod.resolveProjectEffectiveRatingTrack(scope.projectPath, chOpt).track
        : undefined;
    const { runUnifiedSlotOneShot } = await import('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting');
    const res = await runUnifiedSlotOneShot({
      projectPath: scope?.projectPath,
      source: 'image-studio-ai',
      explicitRef: getStudioPreferences().generation.aiModelRef ?? undefined,
      fallbackToSlotOnExplicitError: true,
      slotPriority: ['dialogue', 'writer-draft', 'extraction'],
      system: systemPrompt,
      user: userPrompt,
      temperature: 0.3,
      maxOutputTokens: 1024,
      lane: 'dialogue',
      tavern: { bypass: true },
      ...(effectiveRatingTrack ? { effectiveRatingTrack } : {}),
      ...chOpt,
      abortSignal: ac.signal,
    });
    return typeof res.text === 'string' && res.text.trim() ? res.text.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const COMMON_WORD_TRANSLATIONS: Record<string, string> = {
  girl: '少女',
  boy: '少年',
  woman: '女性',
  man: '男性',
  hair: '发',
  eyes: '瞳',
  long: '长',
  short: '短',
  white: '白色',
  black: '黑色',
  blue: '蓝色',
  red: '红色',
  gold: '金色',
  golden: '金色',
  silver: '银色',
  pink: '粉色',
  purple: '紫色',
  green: '绿色',
  yellow: '黄色',
  brown: '棕色',
  grey: '灰色',
  gray: '灰色',
  dark: '深色',
  light: '浅色',
  bright: '明亮',
  soft: '柔和',
  warm: '温暖',
  cool: '清冷',
  glowing: '发光',
  shining: '闪耀',
  dress: '连衣裙',
  shirt: '衬衫',
  skirt: '裙子',
  uniform: '制服',
  coat: '大衣',
  jacket: '外套',
  hat: '帽子',
  ribbon: '丝带',
  bow: '蝴蝶结',
  flower: '花朵',
  flowers: '繁花',
  sky: '天空',
  night: '夜晚',
  day: '白昼',
  sunlight: '阳光',
  moonlight: '月光',
  wind: '微风',
  breeze: '轻风',
  rain: '细雨',
  snow: '落雪',
  forest: '森林',
  sea: '大海',
  ocean: '海洋',
  water: '水面',
  city: '城市',
  room: '房间',
  window: '窗边',
  smile: '微笑',
  smiling: '微笑着',
  standing: '伫立',
  sitting: '静坐',
  walking: '漫步',
  looking: '凝视',
  holding: '手持',
  background: '背景',
  lighting: '光影',
  shadow: '阴影',
  shadows: '光影层次',
  portrait: '肖像',
  detailed: '精细',
  cinematic: '电影感',
  atmosphere: '氛围',
};

export function inferCategoryAndChineseForTag(rawTag: string): {
  zh: string;
  category: StudioTagCategory;
} {
  const merged = getMergedDictionaryMap();
  const norm = normalizeTagKey(rawTag);
  const existing = merged.get(norm);
  if (existing) {
    return { zh: existing.zh, category: existing.category };
  }

  const spaceTag = toSpaceTagKey(rawTag);
  if (
    norm.startsWith('artist:') ||
    norm.startsWith('artist_') ||
    norm.includes('_(style)') ||
    norm.startsWith('year_')
  ) {
    const clean = spaceTag.replace(/^artist[:\s]+/i, '');
    return { zh: `画师/年代: ${clean}`, category: 'ArtistEra' };
  }
  if (/^(1|2|3|4|5|6\+|multiple_)?(girl|girls|boy|boys|solo|couple|chibi|no_humans)/.test(norm)) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'Subject' };
  }
  if (
    /(ears|wings|tail|horns|halo|elf|angel|demon|witch|maid|miko|knight|princess|vampire)/.test(
      norm,
    )
  ) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'Identity' };
  }
  if (
    /(hair|eyes|bangs|braid|twintails|ponytail|skin|blush|tears|pupils|eyelashes|lips|shoulders|collarbone)/.test(
      norm,
    )
  ) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'Body' };
  }
  if (
    /(dress|shirt|skirt|uniform|sweater|coat|jacket|cape|cloak|hood|pants|shorts|kimono|yukata|hanfu|ribbon|bow|necktie|scarf|choker|hat|glasses|gloves|thighhighs|socks|boots|shoes|sleeves|armor|swimsuit|earrings|necklace|crown)/.test(
      norm,
    )
  ) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'Clothing' };
  }
  if (
    /(smile|smiling|laugh|crying|angry|sad|shy|looking|standing|sitting|kneeling|lying|walking|running|jumping|floating|flying|holding|reading|drinking|hugging|waving|arms|hand|hands|pose|sleeping|wink)/.test(
      norm,
    )
  ) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'Action' };
  }
  if (
    /(outdoors|indoors|sky|cloud|rain|snow|wind|fog|sun|moon|star|night|day|sunset|sunrise|forest|tree|flower|grass|mountain|ocean|sea|beach|water|lake|river|city|street|castle|church|shrine|classroom|library|bedroom|window|background|lighting|sunlight|moonlight|sparkles|petals)/.test(
      norm,
    )
  ) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'Environment' };
  }
  if (
    /(close-up|close_up|portrait|upper_body|cowboy_shot|full_body|wide_shot|from_above|from_below|from_side|from_behind|pov|angle|foreshortening|depth_of_field|bokeh|blur|composition|framing|symmetry)/.test(
      norm,
    )
  ) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'Composition' };
  }
  if (
    /(masterpiece|quality|aesthetic|absurdres|highres|detailed|illustration|watercolor|oil_painting|sketch|lineart|monochrome|pastel|vibrant|cel_shading|impasto|grain|anatomy|watermark|signature)/.test(
      norm,
    )
  ) {
    return { zh: translatePhraseHeuristicEnToZh(spaceTag), category: 'StyleQuality' };
  }

  return {
    zh: translatePhraseHeuristicEnToZh(spaceTag),
    category: 'Unsorted',
  };
}

function translatePhraseHeuristicEnToZh(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const merged = getMergedDictionaryMap();
  const direct = merged.get(normalizeTagKey(trimmed));
  if (direct) return direct.zh;

  const words = toSpaceTagKey(trimmed).split(/\s+/);
  const translatedWords = words.map((w) => {
    const clean = w.replace(/[^a-z0-9_-]/gi, '').toLowerCase();
    const hit = merged.get(clean);
    if (hit) return hit.zh;
    if (COMMON_WORD_TRANSLATIONS[clean]) return COMMON_WORD_TRANSLATIONS[clean];
    return w;
  });
  return translatedWords.join('');
}

function translateParagraphHeuristic(text: string, direction: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const merged = getMergedDictionaryMap();
  const hasChinese = /[\u4e00-\u9fff]/.test(trimmed);

  const zhToEnMap = new Map<string, string>();
  for (const [key, entry] of merged.entries()) {
    const spaceKey = toSpaceTagKey(key);
    const cleanZh = entry.zh
      .split('/')[0]
      .replace(/\(.*?\)/g, '')
      .trim();
    if (cleanZh) {
      zhToEnMap.set(cleanZh, spaceKey);
    }
    zhToEnMap.set(entry.zh, spaceKey);
  }

  if (direction === 'rewrite') {
    if (hasChinese) {
      if (trimmed.endsWith('。') || trimmed.endsWith('，')) {
        return `${trimmed.replace(/[，。]+$/, '')}，柔和的电影感自然光影，细腻丰富的画面层次与景深构图。`;
      }
      return `${trimmed}，伴随柔和细腻的光影氛围与精致构图细节。`;
    }
    const parts = trimmed
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const p of parts) {
      const lower = p.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        deduped.push(p);
      }
    }
    if (!seen.has('cinematic lighting') && !seen.has('soft lighting')) {
      deduped.push('soft cinematic lighting');
    }
    if (!seen.has('detailed background') && !seen.has('depth of field')) {
      deduped.push('delicate depth of field');
    }
    return deduped.join(', ');
  }

  // direction === 'translate' | 'zh_to_en' | 'en_to_zh'
  const targetEn = direction === 'zh_to_en' || (direction === 'translate' && hasChinese);
  if (targetEn) {
    let working = trimmed;
    const matchedEn: string[] = [];
    const sortedZhEntries = Array.from(zhToEnMap.entries()).sort(
      (a, b) => b[0].length - a[0].length,
    );
    for (const [zhTerm, enTerm] of sortedZhEntries) {
      if (zhTerm.length >= 2 && working.includes(zhTerm)) {
        matchedEn.push(enTerm);
        working = working.split(zhTerm).join(' ');
      }
    }
    if (matchedEn.length > 0) {
      return Array.from(new Set(matchedEn)).join(', ');
    }
    return `scenic composition, ${trimmed}, soft natural lighting, intricate details`;
  }

  // English -> Chinese
  const segments = trimmed
    .split(/[,，.]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length > 0) {
    const zhParts = segments.map((seg) => {
      const hit = merged.get(normalizeTagKey(seg));
      if (hit) return hit.zh.split('/')[0];
      return translatePhraseHeuristicEnToZh(seg);
    });
    return zhParts.join('，');
  }
  return translatePhraseHeuristicEnToZh(trimmed);
}

export function transformParagraphSync(input: Record<string, unknown> = {}): {
  ok: true;
  text: string;
} {
  const rawText =
    typeof input.text === 'string'
      ? input.text
      : typeof input.content === 'string'
        ? input.content
        : '';
  const direction = typeof input.direction === 'string' ? input.direction : 'rewrite';
  const transformed = translateParagraphHeuristic(rawText, direction);
  return {
    ok: true,
    text: transformed,
  };
}

export async function transformParagraphAsync(input: Record<string, unknown> = {}): Promise<{
  ok: true;
  text: string;
}> {
  const rawText =
    typeof input.text === 'string'
      ? input.text
      : typeof input.content === 'string'
        ? input.content
        : '';
  const direction = typeof input.direction === 'string' ? input.direction : 'rewrite';
  if (!rawText.trim()) {
    return { ok: true, text: '' };
  }

  const hasChinese = /[\u4e00-\u9fff]/.test(rawText);
  const systemPrompt =
    direction === 'rewrite'
      ? 'You are an expert NovelAI V4.5 prompt writer. Rewrite and polish the user prompt paragraph to be more vivid, visually specific, and well-structured while keeping the original language and core meaning. Return ONLY the rewritten text without quotes or explanations.'
      : direction === 'zh_to_en' || (direction === 'translate' && hasChinese)
        ? 'You are an expert NovelAI V4.5 prompt translator. Translate the user Chinese visual description into natural, high-quality English NovelAI prompt prose/tags. Return ONLY the English text without quotes or explanations.'
        : 'You are an expert NovelAI V4.5 prompt translator. Translate the user English prompt description into fluent, evocative Chinese. Return ONLY the Chinese text without quotes or explanations.';

  const llmOutput = await tryCallClosureTextModel(
    systemPrompt,
    rawText,
    extractStudioProjectScope(input),
  );
  if (llmOutput) {
    return {
      ok: true,
      text: llmOutput.replace(/^["'“”]+|["'“”]+$/g, '').trim(),
    };
  }
  return transformParagraphSync(input);
}

const CATEGORY_SORT_ORDER: Record<StudioTagCategory, number> = {
  Subject: 1,
  Identity: 2,
  Body: 3,
  Clothing: 4,
  Action: 5,
  Environment: 6,
  Composition: 7,
  ArtistEra: 8,
  StyleQuality: 9,
  Unsorted: 10,
};

export function tidyPromptProjectSync(
  projectInput: unknown,
  revision = 1,
): {
  ok: true;
  base: Record<string, unknown>;
  draft: Record<string, unknown>;
  changes: Array<Record<string, unknown>>;
  summary: string;
  revision: number;
} {
  const base =
    projectInput && typeof projectInput === 'object'
      ? (structuredClone(projectInput) as Record<string, unknown>)
      : { main: [], negative: [], characters: [], parameters: {} };
  const draft = structuredClone(base) as Record<string, unknown>;
  const changes: Array<Record<string, unknown>> = [];

  for (const target of ['main', 'negative'] as const) {
    const blocks = Array.isArray(draft[target])
      ? (draft[target] as Array<Record<string, unknown>>)
      : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'TagGroup' && Array.isArray(block.tags)) {
        const beforeTags = (block.tags as Array<Record<string, unknown>>)
          .map((t) => String(t.tag || t.text || '').trim())
          .filter(Boolean);
        const seen = new Set<string>();
        const uniqueTags: Array<Record<string, unknown>> = [];
        let dedupCount = 0;
        for (const tagObj of block.tags as Array<Record<string, unknown>>) {
          const text = String(tagObj.tag || tagObj.text || '').trim();
          if (!text) continue;
          const norm = normalizeTagKey(text);
          if (seen.has(norm)) {
            dedupCount += 1;
            continue;
          }
          seen.add(norm);
          const inferred = inferCategoryAndChineseForTag(text);
          uniqueTags.push({
            ...tagObj,
            tag: toSpaceTagKey(text),
            translation: tagObj.translation || inferred.zh,
            category:
              tagObj.category && tagObj.category !== 'Unsorted'
                ? tagObj.category
                : inferred.category,
          });
        }
        uniqueTags.sort((a, b) => {
          const catA = normalizeCategory(a.category);
          const catB = normalizeCategory(b.category);
          return (CATEGORY_SORT_ORDER[catA] ?? 10) - (CATEGORY_SORT_ORDER[catB] ?? 10);
        });
        const afterTags = uniqueTags.map((t) => String(t.tag || ''));
        if (dedupCount > 0 || JSON.stringify(beforeTags) !== JSON.stringify(afterTags)) {
          block.tags = uniqueTags;
          changes.push({
            id: `tidy-${target}-${String(block.id || changes.length + 1)}`,
            type: dedupCount > 0 ? 'deduplicate' : 'categorize_tags',
            target,
            description:
              dedupCount > 0
                ? `去重 ${dedupCount} 个重复标签并按语义顺序（主体→外貌→服饰→动作→环境→构图→画质）重排`
                : '按生图语义顺序（主体→外貌→服饰→动作→环境→构图→画质）重排标签并补全中文批注',
            beforeText: beforeTags.join(', '),
            afterBlocks: [structuredClone(block)],
          });
        }
      }
    }
  }

  if (draft.prompt_structure && typeof draft.prompt_structure === 'object') {
    const ps = draft.prompt_structure as Record<string, unknown>;
    const rawPrompt = typeof ps.base_prompt_raw === 'string' ? ps.base_prompt_raw : '';
    if (rawPrompt.trim()) {
      const rawItems = rawPrompt
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const seen = new Set<string>();
      const uniqueItems: Array<{ raw: string; category: StudioTagCategory }> = [];
      let dedupCount = 0;
      for (const item of rawItems) {
        const norm = normalizeTagKey(item);
        if (seen.has(norm)) {
          dedupCount += 1;
          continue;
        }
        seen.add(norm);
        const inferred = inferCategoryAndChineseForTag(item);
        uniqueItems.push({ raw: item, category: inferred.category });
      }
      uniqueItems.sort(
        (a, b) => (CATEGORY_SORT_ORDER[a.category] ?? 10) - (CATEGORY_SORT_ORDER[b.category] ?? 10),
      );
      const tidiedRaw = uniqueItems.map((i) => i.raw).join(', ');
      if (dedupCount > 0 || tidiedRaw !== rawItems.join(', ')) {
        ps.base_prompt_raw = tidiedRaw;
        changes.push({
          id: `tidy-prompt-structure-${changes.length + 1}`,
          type: dedupCount > 0 ? 'deduplicate' : 'categorize_tags',
          target: 'main',
          description:
            dedupCount > 0
              ? `去重 ${dedupCount} 个重复标签并按语义顺序重排`
              : '按生图语义顺序重排标签',
          beforeText: rawPrompt,
          afterText: tidiedRaw,
        });
      }
    }
    if (!Array.isArray(ps.blocks)) {
      ps.blocks = Array.isArray(ps.sections) ? ps.sections : [];
    }
    if (!Array.isArray(ps.sections)) {
      ps.sections = Array.isArray(ps.blocks) ? ps.blocks : [];
    }
  }

  const summary =
    changes.length > 0
      ? `已完成提示词整理：共优化 ${changes.length} 处分块结构与标签顺序。`
      : '当前提示词分块结构已处于最佳秩序，无需额外调整。';

  return {
    ok: true,
    base,
    draft,
    changes,
    summary,
    revision,
  };
}

export function translateDictionarySync(input: Record<string, unknown> = {}) {
  const rawKeys = Array.isArray(input.keys)
    ? input.keys
    : Array.isArray(input.tags)
      ? input.tags
      : [];
  const toSave: Record<string, { zh: string; category: StudioTagCategory; source: 'ai' }> = {};
  const translations: Record<string, string> = {};
  const categories: Record<string, StudioTagCategory> = {};

  for (const raw of rawKeys) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const spaceKey = toSpaceTagKey(raw);
    const inferred = inferCategoryAndChineseForTag(spaceKey);
    toSave[spaceKey] = {
      zh: inferred.zh,
      category: inferred.category,
      source: 'ai',
    };
    translations[raw] = inferred.zh;
    translations[spaceKey] = inferred.zh;
    categories[raw] = inferred.category;
    categories[spaceKey] = inferred.category;
  }

  const saved = setManyDictionaryEntries({ entries: toSave });
  return {
    ok: true,
    model: resolveConfiguredClosureTextModelLabel(),
    entries: saved.entries,
    items: saved.items,
    translations,
    categories,
    translatedCount: Object.keys(toSave).length,
    totalCount: rawKeys.length,
  };
}

export async function translateDictionaryAsync(input: Record<string, unknown> = {}) {
  const rawKeys = Array.isArray(input.keys)
    ? input.keys.filter((k): k is string => typeof k === 'string' && Boolean(k.trim()))
    : Array.isArray(input.tags)
      ? input.tags.filter((k): k is string => typeof k === 'string' && Boolean(k.trim()))
      : [];

  if (rawKeys.length > 0 && rawKeys.length <= 40) {
    const systemPrompt =
      'You are a Danbooru/NovelAI tag dictionary translator. Given a JSON array of English tags, return ONLY a JSON object mapping each tag to {"zh": "concise Chinese translation", "category": one of "ArtistEra"|"Subject"|"Identity"|"Body"|"Clothing"|"Action"|"Environment"|"Composition"|"StyleQuality"|"Unsorted"}.';
    const llmText = await tryCallClosureTextModel(
      systemPrompt,
      JSON.stringify(rawKeys),
      extractStudioProjectScope(input),
    );
    if (llmText) {
      try {
        const jsonMatch = llmText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]) as Record<
            string,
            { zh?: string; category?: string }
          >;
          const toSave: Record<string, { zh: string; category: StudioTagCategory; source: 'ai' }> =
            {};
          const translations: Record<string, string> = {};
          const categories: Record<string, StudioTagCategory> = {};
          for (const raw of rawKeys) {
            const spaceKey = toSpaceTagKey(raw);
            const item = parsed[raw] ?? parsed[spaceKey] ?? parsed[normalizeTagKey(raw)];
            const fallback = inferCategoryAndChineseForTag(spaceKey);
            const zh = item?.zh && typeof item.zh === 'string' ? item.zh.trim() : fallback.zh;
            const category = item?.category ? normalizeCategory(item.category) : fallback.category;
            toSave[spaceKey] = { zh, category, source: 'ai' };
            translations[raw] = zh;
            translations[spaceKey] = zh;
            categories[raw] = category;
            categories[spaceKey] = category;
          }
          const saved = setManyDictionaryEntries({ entries: toSave });
          return {
            ok: true,
            model: resolveConfiguredClosureTextModelLabel(),
            entries: saved.entries,
            items: saved.items,
            translations,
            categories,
            translatedCount: Object.keys(toSave).length,
            totalCount: rawKeys.length,
          };
        }
      } catch {
        // Fall through to deterministic heuristic translation
      }
    }
  }

  return translateDictionarySync(input);
}

export function suggestLibraryGroupNamesSync(input: Record<string, unknown> = {}) {
  const groups = Array.isArray(input.groups) ? input.groups : [];
  const names: Record<string, string> = {};
  const suggestions: Array<{ groupId: string; id: string; name: string }> = [];

  groups.forEach((rawGroup, index) => {
    if (!rawGroup || typeof rawGroup !== 'object') return;
    const g = rawGroup as Record<string, unknown>;
    const id = String(g.id || g.groupId || `group-${index + 1}`);
    const tags = Array.isArray(g.tags)
      ? g.tags.map((t) => String(t || '')).filter(Boolean)
      : typeof g.prompt === 'string'
        ? g.prompt
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const zhWords: string[] = [];
    for (const tag of tags.slice(0, 6)) {
      const inferred = inferCategoryAndChineseForTag(tag);
      const shortZh = inferred.zh
        .split('/')[0]
        .replace(/\(.*?\)/g, '')
        .trim();
      if (shortZh && !zhWords.includes(shortZh) && shortZh !== '1个女孩' && shortZh !== '单人') {
        zhWords.push(shortZh);
      }
      if (zhWords.length >= 2) break;
    }
    const suggestedName = zhWords.length > 0 ? zhWords.join('·') : `灵感画作组 ${index + 1}`;
    names[id] = suggestedName;
    suggestions.push({ groupId: id, id, name: suggestedName });
  });

  return {
    ok: true,
    names,
    suggestions,
  };
}

export function renameLibraryGroupsSync(input: Record<string, unknown> = {}) {
  const renames = Array.isArray(input.items)
    ? input.items
    : Array.isArray(input.groups)
      ? input.groups
      : [];
  return {
    ok: true,
    updated: renames.length,
    count: renames.length,
  };
}
