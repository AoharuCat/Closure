/**
 * Single-Source Locked Visual Style Pack Resolver & Prompt Injector.
 *
 * Reads the project's persisted `VisualStylePack` (`assets/images/visual-style-packs.json`,
 * with optional global profile fallback when matching `projectId` or unscoped) where
 * `lockedForBook === true`, enforcing authoritative dual-rail (`allowAdult`) isolation.
 *
 * Injects the FULL style pack contract (not just `artistWeights`):
 * - `stylePackId`
 * - `qualityPrefix`
 * - `eraAndMediumTags`
 * - `negativeGuardUc`
 * - `naturalLanguageStyleGuide`
 * - `artistWeights` & `artistString`
 */

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_NSFW_TAGS, normalizeNsfwWord } from '@closure/novelai-core/nsfw';
import {
  visualStylePackSchema,
  type CanonicalVisualIR,
  type VisualArtistMixEntry,
  type VisualStylePack,
} from '@closure/shared-contracts';
import { SHOWCASE_SANDBOX_PROJECT_ID } from '@closure/storage-engine/db/projectRepository';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isVisualStylePackAdultOnly } from './visualDualTrackGuard';
import type { HybridCompilerOptions } from './hybridPromptCompiler';

const DEFAULT_NSFW_TAG_SET: ReadonlySet<string> = new Set(
  DEFAULT_NSFW_TAGS.map((tag) => normalizeNsfwWord(tag)).filter(Boolean),
);

function stripWeightWrappersForNsfw(raw: string): string {
  let s = raw.trim();
  let prev = '';
  while (s && s !== prev) {
    prev = s;
    const naiWeight = /^-?\d+(?:\.\d+)?::([\s\S]*?)::$/.exec(s);
    if (naiWeight?.[1] !== undefined) {
      s = naiWeight[1].trim();
      continue;
    }
    const sdWeight = /^\(([\s\S]+?):-?\d+(?:\.\d+)?\)$/.exec(s);
    if (sdWeight?.[1] !== undefined) {
      s = sdWeight[1].trim();
      continue;
    }
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

function hasDefaultNsfwTokenInStrings(texts: ReadonlyArray<string | undefined>): boolean {
  for (const text of texts) {
    if (!text || !text.trim()) continue;
    const segments = text.split(/[,，;\n|]+/);
    for (const seg of segments) {
      const cleaned = stripWeightWrappersForNsfw(seg);
      if (!cleaned) continue;
      if (DEFAULT_NSFW_TAG_SET.has(normalizeNsfwWord(cleaned))) return true;
      for (const word of cleaned.split(/\s+/)) {
        if (word && DEFAULT_NSFW_TAG_SET.has(normalizeNsfwWord(word))) return true;
      }
    }
  }
  return false;
}

/**
 * Shared all-ages style-pack gate aligned with `liveStudioDraftMirror.ts`:
 * blocks both `isVisualStylePackAdultOnly(pack)` and explicit `DEFAULT_NSFW_TAGS`
 * occurrences in positive style-pack fields.
 */
export function isStylePackBlockedOnAllAges(pack: VisualStylePack): boolean {
  if (isVisualStylePackAdultOnly(pack)) return true;
  return hasDefaultNsfwTokenInStrings([
    pack.name,
    pack.description,
    ...pack.genreTags,
    pack.novelAiConfig.artistString,
    pack.novelAiConfig.qualityPrefix,
    ...pack.novelAiConfig.eraAndMediumTags,
    pack.naturalLanguageStyleGuide.medium,
    pack.naturalLanguageStyleGuide.lighting,
    pack.naturalLanguageStyleGuide.palette,
    pack.naturalLanguageStyleGuide.brushworkAndTexture,
    pack.naturalLanguageStyleGuide.cameraLanguage,
  ]);
}

export interface ResolveLockedStylePackOptions {
  readonly profileDir?: string;
  readonly projectId?: string;
  readonly allowAdult?: boolean;
}

export interface StylePackPlanningSummary {
  readonly stylePackId: string;
  readonly name: string;
  readonly description?: string;
  readonly targetPrimaryEngine: VisualStylePack['targetPrimaryEngine'];
  readonly genreTags: readonly string[];
  readonly qualityPrefix: string;
  readonly eraAndMediumTags: readonly string[];
  readonly artistString: string;
  readonly artistWeights: VisualStylePack['novelAiConfig']['artistWeights'];
  readonly negativeGuardUc: string;
  readonly antiSplitMode: VisualStylePack['novelAiConfig']['antiSplitMode'];
  readonly naturalLanguageStyleGuide: VisualStylePack['naturalLanguageStyleGuide'];
}

function splitTagList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function dedupeCaseInsensitive(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const t = raw.trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function readValidStylePacksFromFile(filePath: string): VisualStylePack[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    const out: VisualStylePack[] = [];
    for (const entry of raw) {
      const parsed = visualStylePackSchema.safeParse(entry);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  } catch {
    return [];
  }
}

function parseArtistStringToMix(artistString: string): VisualArtistMixEntry[] {
  const tokens = splitTagList(artistString);
  const out: VisualArtistMixEntry[] = [];
  for (const tok of tokens) {
    const weighted = /^(-?\d+(?:\.\d+)?)::(.+?)(?:::)?$/.exec(tok);
    const weight = weighted ? Number(weighted[1]) : 0.7;
    const inner = (weighted ? weighted[2] : tok).trim();
    if (!inner) continue;
    const cleanedId = inner.replace(/^artist:\s*/i, '').trim();
    if (!cleanedId) continue;
    out.push({
      artistId: cleanedId,
      weight: Number.isFinite(weight) ? Math.max(-3, Math.min(3, weight)) : 0.7,
      role: weight < 0 ? 'negative_guard' : 'primary',
    });
  }
  return out;
}

function formatArtistWeightToken(entry: {
  artistId: string;
  weight: number;
  role?: string;
}): string {
  const cleanId = entry.artistId.trim().replace(/^artist:\s*/i, '');
  if (!cleanId) return '';
  const tag = entry.role === 'negative_guard' ? cleanId : `artist:${cleanId}`;
  const w = Math.round(entry.weight * 100) / 100;
  if (entry.role === 'negative_guard' || w < 0) {
    const clamped = Math.max(-2.5, Math.min(-0.5, w));
    return `${clamped}::${tag} ::`;
  }
  const clamped = Math.max(0.4, Math.min(2.0, w));
  return `${clamped}::${tag} ::`;
}

/**
 * Pure read-only resolver for the active book-locked `VisualStylePack` (`lockedForBook === true`).
 * Checks `<projectPath>/assets/images/visual-style-packs.json` first, then optional global profile store.
 * Enforces `allowAdult` Fail-Closed filtering so an `adult_only` style pack is never injected on all-ages tracks.
 */
export function resolveLockedVisualStylePack(
  projectPath: string | undefined,
  options: ResolveLockedStylePackOptions = {},
): VisualStylePack | null {
  const explicitProjectId = options.projectId?.trim() || undefined;
  if (explicitProjectId === SHOWCASE_SANDBOX_PROJECT_ID) {
    return null;
  }

  let allowAdult = options.allowAdult;
  let safeProjectDir: string | undefined;

  if (projectPath && projectPath.trim().length > 0) {
    const resolved = path.resolve(projectPath);
    try {
      assertSafePath(resolved);
      if (
        resolveExecutionPolicy({ projectDir: resolved, projectId: explicitProjectId }).mode ===
        'showcase-readonly'
      ) {
        return null;
      }
      if (fs.existsSync(resolved)) {
        safeProjectDir = resolved;
        if (allowAdult === undefined) {
          allowAdult = resolveProjectEffectiveRatingTrack(resolved).allowAdult;
        }
      }
    } catch {
      return null;
    }
  }
  const effectiveAllowAdult = allowAdult === true;

  const isAllowed = (pack: VisualStylePack): boolean =>
    pack.lockedForBook === true && (effectiveAllowAdult || !isStylePackBlockedOnAllAges(pack));

  if (safeProjectDir) {
    const projectStorePath = path.join(
      safeProjectDir,
      'assets',
      'images',
      'visual-style-packs.json',
    );
    try {
      assertWithinProject(safeProjectDir, projectStorePath);
      const projectPacks = readValidStylePacksFromFile(projectStorePath);
      const lockedProjectPack = projectPacks.find(isAllowed);
      if (lockedProjectPack) return lockedProjectPack;
    } catch {
      // Ignore path guard or read issues and fall through to optional profile store
    }
  }

  if (options.profileDir && options.profileDir.trim().length > 0) {
    const globalStorePath = path.join(path.resolve(options.profileDir), 'visual-style-packs.json');
    const globalPacks = readValidStylePacksFromFile(globalStorePath);
    const hasProjectScope = Boolean(
      safeProjectDir || (projectPath && projectPath.trim()) || explicitProjectId,
    );
    const lockedGlobal = globalPacks.find((p) => {
      if (!isAllowed(p)) return false;
      if (hasProjectScope) {
        // Project-scoped calls MUST ONLY match global fallback entries explicitly bound to this projectId;
        // never leak an unscoped global locked pack across unrelated books.
        return Boolean(explicitProjectId && p.projectId === explicitProjectId);
      }
      return !p.projectId;
    });
    if (lockedGlobal) return lockedGlobal;
  }

  return null;
}

/**
 * Merges a locked `VisualStylePack` into a `CanonicalVisualIR` + `HybridCompilerOptions` pair,
 * injecting `artistWeights`/`artistString`, `eraAndMediumTags`, `qualityPrefix`, `negativeGuardUc`,
 * `naturalLanguageStyleGuide`, and NovelAI default sampler/steps/CFG/antiSplitMode without
 * clobbering explicit user-supplied overrides.
 */
export function applyLockedStylePackToCanonicalIr(
  ir: CanonicalVisualIR,
  options: HybridCompilerOptions,
  pack: VisualStylePack,
): {
  readonly ir: CanonicalVisualIR;
  readonly options: HybridCompilerOptions;
  readonly stylePackId: string;
} {
  const nai = pack.novelAiConfig;
  const packArtists: VisualArtistMixEntry[] =
    nai.artistWeights.length > 0
      ? nai.artistWeights.map((entry) => ({
          artistId: entry.artistId,
          weight: entry.weight,
          role: entry.role,
        }))
      : parseArtistStringToMix(nai.artistString);

  // Also preserve any extra artist tokens present only in `artistString`
  const fromArtistString =
    nai.artistWeights.length > 0 ? parseArtistStringToMix(nai.artistString) : [];
  const mergedArtists: VisualArtistMixEntry[] = [...(ir.artistMix ?? [])];
  const seenArtistIds = new Set(
    mergedArtists.map((a) =>
      a.artistId
        .trim()
        .replace(/^artist:\s*/i, '')
        .toLowerCase(),
    ),
  );
  for (const candidate of [...packArtists, ...fromArtistString]) {
    const key = candidate.artistId
      .trim()
      .replace(/^artist:\s*/i, '')
      .toLowerCase();
    if (!key || seenArtistIds.has(key)) continue;
    seenArtistIds.add(key);
    mergedArtists.push(candidate);
  }

  const qualityTokens = splitTagList(nai.qualityPrefix);
  const eraMediumTokens = (nai.eraAndMediumTags ?? []).map((t) => t.trim()).filter(Boolean);
  const negGuardTokens = splitTagList(nai.negativeGuardUc);

  const mergedAtmosphereTags = dedupeCaseInsensitive([
    ...qualityTokens,
    ...eraMediumTokens,
    ...(ir.atmosphereTags ?? []),
  ]).slice(0, 32);

  const mergedGlobalNegativeTags = dedupeCaseInsensitive([
    ...(ir.globalNegativeTags ?? []),
    ...negGuardTokens,
  ]).slice(0, 128);

  const guide = pack.naturalLanguageStyleGuide;
  const mergedNaturalGuide = {
    ...(guide.medium.trim() ? { medium: guide.medium.trim() } : {}),
    ...(guide.lighting.trim() ? { lighting: guide.lighting.trim() } : {}),
    ...(guide.palette.trim() ? { palette: guide.palette.trim() } : {}),
    ...(guide.brushworkAndTexture.trim()
      ? { brushworkAndTexture: guide.brushworkAndTexture.trim() }
      : {}),
    ...(guide.cameraLanguage.trim() ? { cameraLanguage: guide.cameraLanguage.trim() } : {}),
    ...(guide.avoidances.length > 0 ? { avoidances: [...guide.avoidances] } : {}),
    ...(options.naturalLanguageStyleGuide ?? {}),
  };

  const nextIr: CanonicalVisualIR = {
    ...ir,
    artistMix: mergedArtists.slice(0, 30),
    atmosphereTags: mergedAtmosphereTags,
    globalNegativeTags: mergedGlobalNegativeTags,
  };

  const nextOptions: HybridCompilerOptions = {
    ...options,
    antiSplitMode: options.antiSplitMode ?? nai.antiSplitMode,
    sampler: options.sampler ?? nai.sampler,
    steps: options.steps ?? nai.steps,
    scale: options.scale ?? nai.cfgScale,
    cfgRescale: options.cfgRescale ?? nai.cfgRescale,
    decrisper: options.decrisper ?? nai.decrisper,
    ...(Object.keys(mergedNaturalGuide).length > 0
      ? { naturalLanguageStyleGuide: mergedNaturalGuide }
      : {}),
  };

  return { ir: nextIr, options: nextOptions, stylePackId: pack.packId };
}

/**
 * Injects full locked `VisualStylePack` directives into raw compiled positive/negative prompts
 * (idempotently deduplicating tokens already present).
 */
export function applyLockedStylePackToRawPrompt(input: {
  readonly prompt?: string;
  readonly negativePrompt?: string;
  readonly engine?: string;
  readonly stylePack: VisualStylePack;
}): {
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly stylePackId: string;
} {
  const { stylePack } = input;
  const nai = stylePack.novelAiConfig;
  const guide = stylePack.naturalLanguageStyleGuide;
  const basePrompt = (input.prompt ?? '').trim();
  const baseNeg = (input.negativePrompt ?? '').trim();
  const isNaturalEngine =
    typeof input.engine === 'string' &&
    (input.engine === 'openai_gpt_image_1_5' ||
      input.engine === 'google_gemini_imagen_4' ||
      input.engine === 'custom_compatible');

  if (isNaturalEngine) {
    const styleSentences = [
      guide.medium.trim() ? `Style & medium: ${guide.medium.trim()}` : '',
      guide.lighting.trim() ? `Lighting: ${guide.lighting.trim()}` : '',
      guide.palette.trim() ? `Palette: ${guide.palette.trim()}` : '',
      guide.brushworkAndTexture.trim() ? `Texture: ${guide.brushworkAndTexture.trim()}` : '',
      guide.cameraLanguage.trim() ? `Camera: ${guide.cameraLanguage.trim()}` : '',
    ].filter(Boolean);
    const lowerBase = basePrompt.toLowerCase();
    const missingSentences = styleSentences.filter((s) => !lowerBase.includes(s.toLowerCase()));
    const combinedPrompt = [basePrompt, ...missingSentences]
      .filter(Boolean)
      .join('. ')
      .slice(0, 16000);

    const negParts = dedupeCaseInsensitive([
      ...splitTagList(baseNeg),
      ...guide.avoidances,
      ...splitTagList(nai.negativeGuardUc),
    ]);
    return {
      prompt: combinedPrompt,
      negativePrompt: negParts.join(', ').slice(0, 8000),
      stylePackId: stylePack.packId,
    };
  }

  // NovelAI tag-based assembly (preserves qualityPrefix + artistString/artistWeights + eraAndMediumTags + negativeGuardUc)
  const artistTokens: string[] = [];
  if (nai.artistString.trim()) {
    artistTokens.push(...splitTagList(nai.artistString));
  }
  if (nai.artistWeights.length > 0) {
    const existingLower = new Set(artistTokens.map((t) => t.toLowerCase()));
    for (const entry of nai.artistWeights) {
      const cleanId = entry.artistId
        .trim()
        .replace(/^artist:\s*/i, '')
        .toLowerCase();
      if (!cleanId) continue;
      const alreadyMentioned = [...existingLower].some((tok) => tok.includes(cleanId));
      if (!alreadyMentioned) {
        const formatted = formatArtistWeightToken(entry);
        if (formatted) artistTokens.push(formatted);
      }
    }
  }

  const qualityTokens = splitTagList(nai.qualityPrefix);
  const eraTokens = (nai.eraAndMediumTags ?? []).map((t) => t.trim()).filter(Boolean);
  const existingPromptTokens = splitTagList(basePrompt);
  const combinedPositive = dedupeCaseInsensitive([
    ...qualityTokens,
    ...artistTokens,
    ...eraTokens,
    ...existingPromptTokens,
  ]);

  const combinedNegative = dedupeCaseInsensitive([
    ...splitTagList(baseNeg),
    ...splitTagList(nai.negativeGuardUc),
    ...guide.avoidances,
  ]);

  return {
    prompt: combinedPositive.join(', ').slice(0, 16000),
    negativePrompt: combinedNegative.join(', ').slice(0, 8000),
    stylePackId: stylePack.packId,
  };
}

/**
 * Formats a locked `VisualStylePack` into a read-only planning constraint object
 * for `planImageOperation` so AI multi-direction planning strictly honors the book's locked style.
 */
export function formatLockedStylePackForPlanning(pack: VisualStylePack): StylePackPlanningSummary {
  return {
    stylePackId: pack.packId,
    name: pack.name,
    ...(pack.description ? { description: pack.description } : {}),
    targetPrimaryEngine: pack.targetPrimaryEngine,
    genreTags: [...pack.genreTags],
    qualityPrefix: pack.novelAiConfig.qualityPrefix,
    eraAndMediumTags: [...pack.novelAiConfig.eraAndMediumTags],
    artistString: pack.novelAiConfig.artistString,
    artistWeights: pack.novelAiConfig.artistWeights.map((w) => ({ ...w })),
    negativeGuardUc: pack.novelAiConfig.negativeGuardUc,
    antiSplitMode: pack.novelAiConfig.antiSplitMode,
    naturalLanguageStyleGuide: {
      medium: pack.naturalLanguageStyleGuide.medium,
      lighting: pack.naturalLanguageStyleGuide.lighting,
      palette: pack.naturalLanguageStyleGuide.palette,
      brushworkAndTexture: pack.naturalLanguageStyleGuide.brushworkAndTexture,
      cameraLanguage: pack.naturalLanguageStyleGuide.cameraLanguage,
      avoidances: [...pack.naturalLanguageStyleGuide.avoidances],
    },
  };
}
