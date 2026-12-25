import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { creativePreferencesSchema } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

export const DUAL_TRACK_CHAPTER_FIELD_PAIRS: ReadonlyArray<
  readonly [snake: string, camel: string]
> = [
  ['chapter_kind', 'chapterKind'],
  ['display_number', 'displayNumber'],
  ['distribution_mode', 'distributionMode'],
  ['canon_memory_policy', 'canonMemoryPolicy'],
  ['unlocked_rating_ceiling', 'unlockedRatingCeiling'],
  ['source_mainline_chapter_id', 'sourceMainlineChapterId'],
  ['candidate_titles', 'candidateTitles'],
  ['sanitized_fact_summary', 'sanitizedFactSummary'],
];

export interface SyncChaptersMetaSection {
  id: string;
  title?: string;
  sort_order: number;
  content_file: string;
  word_count?: number;
}

export interface SyncChaptersMetaEntry {
  id: string;
  title: string;
  sort_order: number;
  status: string;
  word_count?: number;
  summary?: string;
  summary_source?: string;
  chapter_kind?: 'mainline' | 'interlude_bonus' | 'interlude' | 'side_story' | null;
  display_number?: string | null;
  distribution_mode?: 'public_platform' | 'internal_unlocked' | null;
  canon_memory_policy?: 'full_canon_merge' | 'facts_only_sanitized' | 'isolated_if_branch' | null;
  unlocked_rating_ceiling?: { sex: string; violence: string } | null;
  source_mainline_chapter_id?: string | null;
  candidate_titles?: string[] | null;
  sanitized_fact_summary?: string | null;
  chapterKind?: 'mainline' | 'interlude_bonus' | 'interlude' | 'side_story' | null;
  displayNumber?: string | null;
  distributionMode?: 'public_platform' | 'internal_unlocked' | null;
  canonMemoryPolicy?: 'full_canon_merge' | 'facts_only_sanitized' | 'isolated_if_branch' | null;
  unlockedRatingCeiling?: { sex: string; violence: string } | null;
  sourceMainlineChapterId?: string | null;
  candidateTitles?: string[] | null;
  sanitizedFactSummary?: string | null;
  episodeRefs?: string[] | null;
  episode_refs?: string[] | null;
  sceneSpanBindings?: Array<{ sceneId: string; spanPos?: number; spanRole?: string }> | null;
  scene_span_bindings?: Array<{ sceneId: string; spanPos?: number; spanRole?: string }> | null;
  sections?: SyncChaptersMetaSection[];
}

const META_KEY_MAP: Record<string, string> = {
  name: 'name',
  type: 'type',
  logline: 'logline',
  synopsis: 'synopsis',
  genre: 'genre',
  theme: 'theme',
  writing_style: 'writing_style',
  writingStyle: 'writing_style',
  tone: 'tone',
  coverImage: 'cover_image',
  cover_image: 'cover_image',
  projectId: 'project_id',
  project_id: 'project_id',
};

/** Patch-merge incoming meta: absent/`undefined`/`null` values preserve existing fields; explicit `''` clears. */
export function applyMetaToDocument(doc: Record<string, any>, meta: Record<string, unknown>): void {
  if (!doc.meta || typeof doc.meta !== 'object') doc.meta = {};
  for (const [inKey, value] of Object.entries(meta)) {
    const docKey = META_KEY_MAP[inKey];
    if (!docKey || value === undefined || value === null) continue;
    if (docKey === 'name') {
      if (typeof value === 'string' && value.trim()) doc.meta.name = value;
    } else if (docKey === 'type') {
      if (value === 'script' || value === 'novel') doc.meta.type = value;
    } else if (value === '') {
      delete doc.meta[docKey];
    } else {
      doc.meta[docKey] = value;
    }
  }
}

/**
 * Seed top-level `creative_brief` during project creation without overwriting an existing brief.
 */
export function seedCreativeBrief(doc: Record<string, any>, meta: Record<string, unknown>): void {
  if (doc.creative_brief !== undefined) return;
  const brief = meta.creativeBrief;
  if (!brief || typeof brief !== 'object') return;
  const rawBrief = brief as Record<string, unknown>;
  const { genreTags, powerSystemType, ...restBrief } = rawBrief;
  const name =
    typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : doc.meta?.name;
  doc.creative_brief = {
    ...restBrief,
    ...(restBrief.genre_tags === undefined && Array.isArray(genreTags)
      ? { genre_tags: genreTags }
      : {}),
    ...(restBrief.power_system_type === undefined && typeof powerSystemType === 'string'
      ? { power_system_type: powerSystemType }
      : {}),
    ...(name && !restBrief.rawRequirement ? { rawRequirement: name } : {}),
  };
}

export function seedCreativePreferences(
  doc: Record<string, any>,
  meta: Record<string, unknown>,
): void {
  if (doc.creative_preferences !== undefined) return;
  const prefs = meta.creativePreferences;
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return;
  const parsed = creativePreferencesSchema.safeParse(prefs);
  if (parsed.success) {
    if (Object.keys(parsed.data).length > 0) {
      doc.creative_preferences = { ...parsed.data };
    }
    return;
  }
  const salvaged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(prefs as Record<string, unknown>)) {
    const single = creativePreferencesSchema.safeParse({ [key]: value });
    if (single.success && Object.prototype.hasOwnProperty.call(single.data, key)) {
      salvaged[key] = (single.data as Record<string, unknown>)[key];
    }
  }
  if (Object.keys(salvaged).length > 0) {
    doc.creative_preferences = salvaged;
  }
}

/**
 * Resolves a persisted `meta.cover_image` value to an absolute path inside `projectDir`
 * when stored as a portable relative path (e.g. `assets/images/cover.webp`), enforcing
 * `assertWithinProject` fail-closed so path traversal never escapes the project root.
 */
export function resolveProjectCoverImage(
  coverImage: unknown,
  projectDir?: string,
): string | undefined {
  if (typeof coverImage !== 'string') return undefined;
  const trimmed = coverImage.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) return trimmed;
  if (typeof projectDir === 'string' && projectDir.trim().length > 0) {
    const resolvedDir = path.resolve(projectDir);
    const resolvedCover = path.resolve(resolvedDir, trimmed);
    try {
      assertWithinProject(resolvedDir, resolvedCover);
      return resolvedCover;
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

/** project.yaml meta (snake_case) back to legacy camelCase shape for the renderer. */
export function projectMetaToLegacyShape(
  meta: Record<string, any>,
  projectDir?: string,
): Record<string, unknown> {
  const resolvedCover = resolveProjectCoverImage(meta.cover_image, projectDir);
  return {
    ...meta,
    writingStyle: meta.writing_style,
    coverImage: resolvedCover,
    projectId: meta.project_id,
    ...(meta.content_rating
      ? {
          contentRating: meta.content_rating,
          projectContentMode: meta.content_rating.r18 === true ? 'r18' : 'all_ages',
        }
      : {}),
  };
}

/**
 * Convert a .docx file to Markdown (prose-first conversion for a writing tool).
 */
export async function convertDocxToMarkdown(fullPath: string): Promise<string> {
  const mammothMod = await import('mammoth');
  const mammoth = (mammothMod as { default?: unknown }).default ?? mammothMod;
  const { value: html } = await (
    mammoth as {
      convertToHtml: (i: { buffer: Buffer }) => Promise<{ value: string }>;
    }
  ).convertToHtml({ buffer: readFileSync(fullPath) });

  const TurndownService = (await import('turndown')).default;
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  return turndown.turndown(html);
}

/**
 * Build a non-colliding `<base>.md` path within `dir`, appending `-1`, `-2`, ...
 * if a file already exists.
 */
export function uniqueMarkdownPath(dir: string, baseName: string): string {
  let candidate = path.join(dir, `${baseName}.md`);
  let i = 1;
  while (existsSync(candidate)) {
    candidate = path.join(dir, `${baseName}-${i}.md`);
    i++;
  }
  return candidate;
}

export function extractImportedChapterTitleAndWordCount(
  markdown: string,
  fallbackTitle: string,
): { title: string; wordCount: number } {
  const stripped = markdown.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
  const headingMatch = /^\s{0,3}#\s+(.+?)\s*$/m.exec(stripped);
  const title = (headingMatch?.[1]?.trim() || fallbackTitle.trim() || '未命名章节').slice(0, 120);
  const wordCount = stripped.trim() ? stripped.replace(/\s+/g, '').length : 0;
  return { title, wordCount };
}

export function extractInitialProjectContentMode(
  meta: Record<string, unknown>,
): 'all_ages' | 'r18' | undefined {
  if (meta.projectContentMode === 'all_ages' || meta.projectContentMode === 'r18') {
    return meta.projectContentMode;
  }
  if (meta.projectContentRating === 'all_ages' || meta.projectContentRating === 'r18') {
    return meta.projectContentRating;
  }
  return undefined;
}
