import path from 'node:path';
import { DEFAULT_NSFW_TAGS, normalizeNsfwWord } from '@closure/novelai-core/nsfw';
import {
  detectConservativeRatingScope,
  foldPathForDenyOrKey,
  type VisualContentRail,
  type VisualStylePack,
} from '@closure/shared-contracts';
import * as projectRepositoryMod from '@closure/storage-engine/db/projectRepository';
import { SHOWCASE_SANDBOX_PROJECT_ID } from '@closure/storage-engine/db/projectRepository';
import {
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasAdultRestrictedTextContent,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

const NORMALIZED_NSFW_TAG_SET: ReadonlySet<string> = new Set(
  DEFAULT_NSFW_TAGS.map((tag) => normalizeNsfwWord(tag)).filter((t) => t.length > 0),
);

const ALWAYS_PUBLIC_VISUAL_USE_KINDS: ReadonlySet<string> = new Set([
  'project-cover',
  'project_cover',
  'cover',
  'book-cover',
  'book_cover',
  'volume-cover',
  'volume_cover',
  'atlas-backdrop',
  'atlas_backdrop',
  'world-backdrop',
  'world_backdrop',
  'public-poster',
  'public_poster',
]);

const AVATAR_VISUAL_USE_KINDS: ReadonlySet<string> = new Set([
  'character-avatar',
  'character_avatar',
  'avatar',
  'character-portrait',
  'character_portrait',
  'character-card',
  'character_card',
]);

const CHAPTER_VISUAL_USE_KINDS: ReadonlySet<string> = new Set([
  'chapter',
  'chapter-illustration',
  'chapter_illustration',
  'episode',
  'scene',
  'scene-illustration',
  'scene_illustration',
  'story-illustration',
  'story_illustration',
]);

export interface VisualPromptAdultScanInput {
  readonly title?: string | null;
  readonly compiledPrompt?: string | null;
  readonly naturalLanguagePrompt?: string | null;
  readonly prompt?: string | null;
  readonly promptSummaryZh?: string | null;
  readonly itemPrompts?: ReadonlyArray<{
    readonly compiledPrompt?: string | null;
    readonly subjectLabel?: string | null;
  }> | null;
  readonly charCaptions?: ReadonlyArray<{
    readonly charCaption?: string | null;
    readonly char_caption?: string | null;
    readonly caption?: string | null;
  }> | null;
  readonly extraTexts?: ReadonlyArray<string | null | undefined>;
}

/** Authoritative check: true iff `projectDir` is an active `dual_track_hybrid` project (never showcase/all-ages). */
export function isAuthoritativeDualTrackHybridProject(projectDir?: string | null): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (resolveExecutionPolicy({ projectDir }).mode === 'showcase-readonly') return false;
  const track = resolveProjectEffectiveRatingTrack(projectDir).track;
  return track === 'dual_track_public' || track === 'dual_track_adult';
}

/** True iff `projectDir` is `adult_native_r18` OR `dual_track_hybrid` (strictly Fail-Closed on `public_serialized` / `00000`). */
export function isAuthoritativeAdultCapableProject(projectDir?: string | null): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (resolveExecutionPolicy({ projectDir }).mode === 'showcase-readonly') return false;
  const decision = resolveProjectEffectiveRatingTrack(projectDir);
  return (
    decision.allowAdult ||
    decision.track === 'dual_track_public' ||
    decision.track === 'dual_track_adult'
  );
}

/** Splits positive prompt prose/Danbooru tags and matches against `DEFAULT_NSFW_TAGS` + conservative rating scope. */
export function hasConservativeAdultPromptSignal(input: VisualPromptAdultScanInput): boolean {
  const positiveParts: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim().length > 0) positiveParts.push(v.trim());
  };
  push(input.title);
  push(input.compiledPrompt);
  push(input.naturalLanguagePrompt);
  push(input.prompt);
  push(input.promptSummaryZh);
  if (Array.isArray(input.itemPrompts)) {
    for (const item of input.itemPrompts) {
      push(item?.subjectLabel);
      push(item?.compiledPrompt);
    }
  }
  if (Array.isArray(input.charCaptions)) {
    for (const cap of input.charCaptions) {
      push(cap?.charCaption ?? cap?.char_caption ?? cap?.caption);
    }
  }
  if (Array.isArray(input.extraTexts)) {
    for (const t of input.extraTexts) push(t);
  }
  if (positiveParts.length === 0) return false;
  const corpus = positiveParts.join('\n');
  if (
    detectConservativeRatingScope({
      name: input.title ?? undefined,
      text: corpus,
    }) === 'adult_only'
  ) {
    return true;
  }
  if (hasAdultRestrictedTextContent(corpus)) return true;

  // Tokenize Danbooru comma/newline/brace/weight fragments against DEFAULT_NSFW_TAGS.
  const rawTokens = corpus.split(/[\n,，、;|/]+/);
  for (const raw of rawTokens) {
    const cleaned = raw
      .replace(/^\s*[-+]?\d*(?:\.\d+)?::/g, '')
      .replace(/::\s*$/g, '')
      .replace(/[{}\[\]()]/g, ' ')
      .replace(/:\s*\d+(?:\.\d+)?\b/g, ' ')
      .trim();
    if (!cleaned) continue;
    const normFull = normalizeNsfwWord(cleaned);
    if (normFull && NORMALIZED_NSFW_TAG_SET.has(normFull)) return true;
    for (const word of cleaned.split(/\s+/)) {
      const normWord = normalizeNsfwWord(word);
      if (normWord && NORMALIZED_NSFW_TAG_SET.has(normWord)) return true;
    }
  }
  return false;
}

/** Extracts positive-only prompt fields from an arbitrary proposal/request record (excludes negative prompts). */
export function scanProposalRecordForAdultPrompt(req: Record<string, unknown>): boolean {
  const itemPrompts = Array.isArray(req.itemPrompts)
    ? req.itemPrompts.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object'),
      )
    : undefined;
  const charCaptions = Array.isArray(req.charCaptions)
    ? req.charCaptions.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object'),
      )
    : undefined;
  return hasConservativeAdultPromptSignal({
    title: typeof req.title === 'string' ? req.title : undefined,
    compiledPrompt: typeof req.compiledPrompt === 'string' ? req.compiledPrompt : undefined,
    naturalLanguagePrompt:
      typeof req.naturalLanguagePrompt === 'string' ? req.naturalLanguagePrompt : undefined,
    prompt: typeof req.prompt === 'string' ? req.prompt : undefined,
    promptSummaryZh: typeof req.promptSummaryZh === 'string' ? req.promptSummaryZh : undefined,
    itemPrompts: itemPrompts?.map((item) => ({
      compiledPrompt: typeof item.compiledPrompt === 'string' ? item.compiledPrompt : undefined,
      subjectLabel: typeof item.subjectLabel === 'string' ? item.subjectLabel : undefined,
    })),
    charCaptions: charCaptions?.map((c) => ({
      charCaption: typeof c.charCaption === 'string' ? c.charCaption : undefined,
      char_caption: typeof c.char_caption === 'string' ? c.char_caption : undefined,
      caption: typeof c.caption === 'string' ? c.caption : undefined,
    })),
  });
}

export interface ResolveGeneratedAssetRatingInput {
  readonly projectPath: string;
  readonly requestedRatingScope?: VisualContentRail;
  readonly targetChapterId?: string;
  readonly targetEpisodeId?: string;
  readonly parentAsset?: { readonly assetId: string; readonly rail?: VisualContentRail } | null;
  readonly promptCheck?: VisualPromptAdultScanInput;
  readonly resolveRatingTrack?: typeof resolveProjectEffectiveRatingTrack;
}

/**
 * Authoritative Fail-Closed rating resolver for image generation & studio operations.
 * Stops R18 laundering: NEVER downgrades `adult_only` requests, adult parents, or adult prompts to `'general'`.
 */
export function resolveFailClosedVisualRatingScope(
  input: ResolveGeneratedAssetRatingInput,
):
  | { readonly ok: true; readonly ratingScope: VisualContentRail; readonly allowAdult: boolean }
  | { readonly ok: false; readonly reason: string } {
  const resolveTrack = input.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack;
  const decision = resolveTrack(input.projectPath, {
    ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
    ...(input.targetEpisodeId ? { targetEpisodeId: input.targetEpisodeId } : {}),
  });
  const parentIsAdult = input.parentAsset?.rail === 'adult_only';
  const requestedAdult = input.requestedRatingScope === 'adult_only';
  const promptIsAdult = input.promptCheck
    ? hasConservativeAdultPromptSignal(input.promptCheck)
    : false;

  if (!decision.allowAdult) {
    if (parentIsAdult) {
      return {
        ok: false,
        reason: `VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 底图资产 "${input.parentAsset!.assetId}" 属于成人轨，当前全龄/公开轨道下禁止派生生成。`,
      };
    }
    if (requestedAdult) {
      return {
        ok: false,
        reason:
          'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 当前项目或目标章未授权成人轨，禁止将 adult_only 生图请求降级洗白执行。',
      };
    }
    if (promptIsAdult) {
      return {
        ok: false,
        reason:
          'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 检测到成人/R18 提示词内容，当前全龄/公开轨道下已 Fail-Closed 拒绝生成。',
      };
    }
    return { ok: true, ratingScope: 'general', allowAdult: false };
  }

  if (parentIsAdult || requestedAdult || promptIsAdult || decision.ratingScope === 'adult_only') {
    return { ok: true, ratingScope: 'adult_only', allowAdult: true };
  }
  return { ok: true, ratingScope: 'general', allowAdult: true };
}

function readTargetStr(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

/**
 * Single-source boundary guard forbidding `adult_only` visual assets from binding to
 * public surfaces (`project-cover`, `volume-cover`, `atlas-backdrop`, public `character-avatar`,
 * `public_platform` chapters, or `project.yaml` `meta.cover_image`).
 */
export function assertVisualUseBindingAllowed(
  projectDir: string | undefined,
  assetRail: VisualContentRail | undefined,
  target: unknown,
): void {
  if (assetRail !== 'adult_only') return;
  const rec =
    target && typeof target === 'object' && !Array.isArray(target)
      ? (target as Record<string, unknown>)
      : {};
  const kind = (readTargetStr(rec, 'kind', 'useKind', 'targetKind') ?? '').toLowerCase();
  const targetChapterId = readTargetStr(rec, 'chapterId', 'targetChapterId');
  const targetEpisodeId = readTargetStr(rec, 'episodeId', 'targetEpisodeId');
  const targetId = readTargetStr(rec, 'targetId', 'id');

  if (ALWAYS_PUBLIC_VISUAL_USE_KINDS.has(kind)) {
    throw new Error(
      `VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN: 成人轨资产禁止绑定到公开展示位（${kind}）或写入 project.yaml meta.cover_image。`,
    );
  }
  if (AVATAR_VISUAL_USE_KINDS.has(kind)) {
    const explicitAdultTarget =
      rec.ratingScope === 'adult_only' ||
      rec.rail === 'adult_only' ||
      (targetId ? isRestrictedAdultRelativePath(targetId) : false);
    if (!explicitAdultTarget) {
      throw new Error(
        `VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN: 成人轨资产禁止绑定到公开角色头像位（${kind}）。`,
      );
    }
    return;
  }
  if (CHAPTER_VISUAL_USE_KINDS.has(kind) || targetChapterId || targetEpisodeId) {
    const chId = targetChapterId ?? (kind.includes('chapter') ? targetId : undefined);
    const epId = targetEpisodeId ?? (kind === 'episode' ? targetId : undefined);
    const decision = projectDir
      ? resolveProjectEffectiveRatingTrack(projectDir, {
          ...(chId ? { targetChapterId: chId } : {}),
          ...(epId ? { targetEpisodeId: epId } : {}),
        })
      : { allowAdult: false };
    if (!decision.allowAdult) {
      throw new Error(
        `VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN: 成人轨资产禁止绑定到公开连载或全龄章节（${chId ?? epId ?? kind}）。`,
      );
    }
    return;
  }
  if (!projectDir || !resolveProjectEffectiveRatingTrack(projectDir).allowAdult) {
    throw new Error(
      `VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN: 当前非成人轨项目/目标位禁止绑定 adult_only 视觉资产（${kind || 'unknown'}）。`,
    );
  }
}

/** Fail-Closed assertion throwing directly when an image prompt violates the project's rating track. */
export function assertDirectImagePromptAllowed(
  projectPath: string,
  prompt: string,
  extraText?: string,
): VisualContentRail {
  const rated = resolveFailClosedVisualRatingScope({
    projectPath,
    promptCheck: { prompt, extraTexts: extraText ? [extraText] : undefined },
  });
  if (!rated.ok) throw new Error(rated.reason);
  return rated.ratingScope;
}

/** Resolves authoritative `projectAdultRailEnabled` for visual dictionary/settings scope queries. */
export function resolveVisualScopeAdultEnabled(
  projectDir: string | undefined,
  req: Record<string, unknown>,
): boolean {
  if (!projectDir) return false;
  const targetChapterId =
    typeof req.targetChapterId === 'string'
      ? req.targetChapterId
      : typeof req.chapterId === 'string'
        ? req.chapterId
        : undefined;
  const targetEpisodeId =
    typeof req.targetEpisodeId === 'string'
      ? req.targetEpisodeId
      : typeof req.episodeId === 'string'
        ? req.episodeId
        : undefined;
  if (targetChapterId || targetEpisodeId) {
    return resolveProjectEffectiveRatingTrack(projectDir, { targetChapterId, targetEpisodeId })
      .allowAdult;
  }
  const rawScope =
    req.scope && typeof req.scope === 'object' ? (req.scope as Record<string, unknown>) : undefined;
  const explicitAdultManage =
    req.requestedRail === 'adult_only' ||
    req.rail === 'adult_only' ||
    rawScope?.projectAdultRailEnabled === true;
  if (explicitAdultManage) return isAuthoritativeAdultCapableProject(projectDir);
  return resolveProjectEffectiveRatingTrack(projectDir).allowAdult;
}

/** Checks `operationPropose` request fields & source asset rail against authoritative project adult permission. */
export function checkProposalAdultRestriction(input: {
  readonly req: Record<string, unknown>;
  readonly sourceIsAdult: boolean;
  readonly allowAdult: boolean;
}): { readonly promptHasAdult: boolean } {
  const promptHasAdult = scanProposalRecordForAdultPrompt(input.req);
  if (
    (input.req.ratingScope === 'adult_only' || input.sourceIsAdult || promptHasAdult) &&
    !input.allowAdult
  ) {
    throw new Error(
      'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止创建含 R18/adult_only 内容的生图提案。',
    );
  }
  return { promptHasAdult };
}

/** Resolves effective rail for `imageStudioIpc` `applyUse` and enforces `assertVisualUseBindingAllowed`. */
export function assertStudioMediaUseAllowed(input: {
  readonly projectPath: string;
  readonly assetRail?: VisualContentRail;
  readonly sourceName: string;
  readonly relativePath: string;
  readonly target: unknown;
}): void {
  const effectiveRail: VisualContentRail | undefined =
    input.assetRail ??
    (hasConservativeAdultPromptSignal({
      title: input.sourceName,
      extraTexts: [input.relativePath],
    })
      ? 'adult_only'
      : undefined);
  assertVisualUseBindingAllowed(input.projectPath, effectiveRail, input.target);
}

/** Normalized case-folded path key for visual asset/project comparisons. */
export function normalizeVisualPathKey(target: string): string {
  const folded = foldPathForDenyOrKey(path.resolve(target));
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

/** Looks up the registered projectId for a project directory (or `00000` for showcase). */
export function lookupProjectIdByDir(projectDir: string | undefined): string | undefined {
  if (!projectDir || !projectDir.trim()) return undefined;
  const resolved = path.resolve(projectDir);
  try {
    const repo = projectRepositoryMod as {
      getProject?: (p: string) => { projectId?: string; deletedAt?: string | null } | undefined;
      listProjects?: () => Array<{ projectId?: string; path?: string; deletedAt?: string | null }>;
    };
    const direct = typeof repo.getProject === 'function' ? repo.getProject(resolved) : undefined;
    if (
      direct &&
      !direct.deletedAt &&
      typeof direct.projectId === 'string' &&
      direct.projectId.trim()
    )
      return direct.projectId.trim();
    if (typeof repo.listProjects === 'function') {
      const targetKey = normalizeVisualPathKey(resolved);
      const match = repo
        .listProjects()
        .find((p) => !p.deletedAt && p.path && normalizeVisualPathKey(p.path) === targetKey);
      if (match?.projectId?.trim()) return match.projectId.trim();
    }
  } catch {
    /* Partial mock or uninitialized DB in isolated tests */
  }
  return resolveExecutionPolicy({ projectDir: resolved }).mode === 'showcase-readonly'
    ? SHOWCASE_SANDBOX_PROJECT_ID
    : undefined;
}

/** Conservative adult-rail classification for visual style packs. */
export function isVisualStylePackAdultOnly(pack: VisualStylePack): boolean {
  if (pack.ratingScope === 'adult_only') return true;
  const tags = [...pack.genreTags, ...pack.novelAiConfig.eraAndMediumTags];
  const positiveTextParts = [
    pack.description,
    pack.novelAiConfig.artistString,
    pack.novelAiConfig.qualityPrefix,
    pack.naturalLanguageStyleGuide.medium,
    pack.naturalLanguageStyleGuide.lighting,
    pack.naturalLanguageStyleGuide.palette,
    pack.naturalLanguageStyleGuide.brushworkAndTexture,
    pack.naturalLanguageStyleGuide.cameraLanguage,
    ...pack.novelAiConfig.vibeEncodings.map((v) => v.name),
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  return (
    detectConservativeRatingScope({
      explicitScope: pack.ratingScope,
      name: pack.name,
      tags,
      text: positiveTextParts.length > 0 ? positiveTextParts.join('\n') : undefined,
    }) === 'adult_only'
  );
}
