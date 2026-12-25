import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type {
  ChapterTrackMetadata,
  ExportVisualPreflightIssue,
  ManuscriptExportVisualOptions,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import * as showcasePolicyMod from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasRestrictedFrontmatterDocument,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export type ManuscriptExportScope = 'public_only' | 'full_archive';
export type ManuscriptBookDistributionProfile =
  'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18';
export type VisualIllustrationVariant = 'color_cg' | 'mono_sketch_plate';

export type ManuscriptBlock =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'hr' }
  | {
      readonly kind: 'image';
      readonly alt: string;
      readonly src: string;
      readonly variant: VisualIllustrationVariant;
    };

export interface ExportChapterSanitizeInput {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly displayNumber?: string;
  readonly chapterKind?: 'mainline' | 'interlude_bonus' | 'side_story';
  readonly volumeTitle?: string;
  readonly distributionMode?:
    | 'public_mainline'
    | 'public_platform'
    | 'public_serialized'
    | 'internal_unlocked';
  readonly canonMemoryPolicy?: 'mainline_canonical' | 'isolated_if_branch' | 'facts_only_sanitized';
  readonly adultOnly?: boolean;
  readonly authorOnly?: boolean;
  readonly visibility?: string;
}

const HTML_COMMENT_REGEX = /<!--[\s\S]*?-->/g;
const FRONTMATTER_BLOCK_RE =
  /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;

export function stripFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const match = FRONTMATTER_BLOCK_RE.exec(normalized);
  if (!match) return normalized.replace(/^\uFEFF/, '');
  return normalized.slice(match[0].length).replace(/^\n+/, '');
}

export function resolveDiskBookDistributionProfile(
  projectPath: string,
): ManuscriptBookDistributionProfile | undefined {
  if (!projectPath || !projectPath.trim()) return undefined;
  try {
    const resolveExec = (
      showcasePolicyMod as {
        resolveExecutionPolicy?: (input: { projectDir: string }) => { mode: string };
      }
    ).resolveExecutionPolicy;
    if (
      typeof resolveExec === 'function' &&
      resolveExec({ projectDir: projectPath }).mode === 'showcase-readonly'
    ) {
      return 'public_serialized';
    }
    const resolveTrack = (
      showcasePolicyMod as {
        resolveProjectEffectiveRatingTrack?: (dir: string) => { track: string; source: string };
      }
    ).resolveProjectEffectiveRatingTrack;
    if (typeof resolveTrack === 'function') {
      const decision = resolveTrack(projectPath);
      if (decision.track === 'dual_track_public' || decision.track === 'dual_track_adult') {
        return 'dual_track_hybrid';
      }
      if (decision.track === 'adult_only') {
        return 'adult_native_r18';
      }
      if (decision.source === 'book_profile' && decision.track === 'all_ages') {
        return 'public_serialized';
      }
    }
  } catch {
    // Ignore in isolated tests without project files on disk
  }
  return undefined;
}

function resolveExplicitBookDistributionProfile(
  projectPath: string,
  explicit?: ManuscriptBookDistributionProfile,
): ManuscriptBookDistributionProfile | undefined {
  const diskProfile = resolveDiskBookDistributionProfile(projectPath);
  if (diskProfile === 'public_serialized') return 'public_serialized';
  if (diskProfile) return diskProfile;
  return explicit;
}

/**
 * Determines whether public dual-track filtering and restricted/comment text
 * sanitization must be applied. Authoritative `public_serialized` / `00000` sandbox
 * projects ALWAYS return `true` (Fail-Closed, even if `exportScope: 'full_archive'`
 * or spoofed `bookDistributionProfile` is passed). `dual_track_hybrid` defaults
 * Fail-Closed to `true` unless `exportScope === 'full_archive'` is explicitly requested.
 */
export function isPublicSafeManuscriptExport(opts: {
  exportScope?: ManuscriptExportScope;
  bookDistributionProfile?: ManuscriptBookDistributionProfile;
  publicOnlyRedaction?: boolean;
  projectPath?: string;
}): boolean {
  const bookProfile = opts.projectPath
    ? resolveExplicitBookDistributionProfile(opts.projectPath, opts.bookDistributionProfile)
    : opts.bookDistributionProfile;
  if (bookProfile === 'public_serialized') return true;
  if (opts.exportScope === 'full_archive') return false;
  if (opts.exportScope === 'public_only') return true;
  if (bookProfile === 'dual_track_hybrid') return true;
  return opts.publicOnlyRedaction !== false;
}

/**
 * Checks whole-document restricted frontmatter BEFORE stripping frontmatter, then
 * strips restricted `ADULT_ONLY` / `AUTHOR_ONLY` blocks via the shared shell sanitizer
 * and removes all remaining internal HTML comments (`<!-- ... -->`).
 */
export function sanitizePublicManuscriptText(markdown: string): string {
  if (!markdown) return '';
  const normalized = markdown.replace(/\r\n?/g, '\n');
  if (
    hasRestrictedFrontmatterDocument(normalized, {
      stripAdultOnly: true,
      stripAuthorOnly: true,
    })
  ) {
    return '';
  }
  const body = stripFrontmatter(normalized);
  const withoutRestricted = stripRestrictedTextBlocks(body, {
    stripAdultOnly: true,
    stripAuthorOnly: true,
  });
  return withoutRestricted
    .replace(HTML_COMMENT_REGEX, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Full-archive sanitization (aligned with UI `exportBuilder.ts`): suppresses whole-document
 * `author_only` frontmatter BEFORE stripping frontmatter, preserves authorized adult-only
 * blocks, and strips inline `AUTHOR_ONLY` blocks and internal HTML comments.
 */
export function sanitizeArchiveManuscriptText(markdown: string): string {
  if (!markdown) return '';
  const normalized = markdown.replace(/\r\n?/g, '\n');
  if (
    hasRestrictedFrontmatterDocument(normalized, {
      stripAdultOnly: false,
      stripAuthorOnly: true,
    })
  ) {
    return '';
  }
  const body = stripFrontmatter(normalized);
  const withoutAuthorOnly = stripRestrictedTextBlocks(body, {
    stripAdultOnly: false,
    stripAuthorOnly: true,
  });
  return withoutAuthorOnly
    .replace(HTML_COMMENT_REGEX, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isAuthorOnlyChapter(chapter: ExportChapterSanitizeInput): boolean {
  if (chapter.authorOnly === true) return true;
  if (
    typeof chapter.visibility === 'string' &&
    chapter.visibility.trim().toLowerCase() === 'author_only'
  ) {
    return true;
  }
  const normalized = chapter.body.replace(/\r\n?/g, '\n');
  return hasRestrictedFrontmatterDocument(normalized, {
    stripAdultOnly: false,
    stripAuthorOnly: true,
  });
}

function isInternalUnlockedOrAdultChapter(
  chapter: ExportChapterSanitizeInput,
  trackMap: ReadonlyMap<string, ChapterTrackMetadata>,
  bookProfile?: ManuscriptBookDistributionProfile,
): boolean {
  if (chapter.adultOnly === true || chapter.distributionMode === 'internal_unlocked') return true;
  if (
    chapter.canonMemoryPolicy === 'isolated_if_branch' ||
    chapter.canonMemoryPolicy === 'facts_only_sanitized'
  ) {
    return true;
  }

  const diskMeta = trackMap.get(chapter.id);
  if (
    diskMeta &&
    (diskMeta.distributionMode === 'internal_unlocked' ||
      diskMeta.ratingScope === 'adult_only' ||
      diskMeta.explicitAdult === true ||
      diskMeta.canonMemoryPolicy === 'isolated_if_branch' ||
      diskMeta.canonMemoryPolicy === 'facts_only_sanitized')
  ) {
    return true;
  }

  const normalizedBody = chapter.body.replace(/\r\n?/g, '\n');
  if (
    hasRestrictedFrontmatterDocument(normalizedBody, {
      stripAdultOnly: true,
      stripAuthorOnly: true,
    })
  ) {
    return true;
  }

  let fmExplicitPublic = false;
  let fmChapterKind: string | undefined;
  const fmMatch = normalizedBody.match(FRONTMATTER_BLOCK_RE);
  if (fmMatch) {
    const fmYaml = fmMatch[1] ?? '';
    if (
      /(?:distribution_mode|distributionMode)\s*:\s*['"]?(?:public_mainline|public_platform|public_serialized)['"]?/i.test(
        fmYaml,
      )
    ) {
      fmExplicitPublic = true;
    }
    const kindMatch = fmYaml.match(
      /(?:chapter_kind|chapterKind)\s*:\s*['"]?(mainline|interlude_bonus|side_story)['"]?/i,
    );
    if (kindMatch?.[1]) fmChapterKind = kindMatch[1].toLowerCase();
  }

  const effectiveKind = chapter.chapterKind ?? fmChapterKind;
  const explicitlyPublic =
    fmExplicitPublic ||
    chapter.distributionMode === 'public_mainline' ||
    chapter.distributionMode === 'public_platform' ||
    chapter.distributionMode === 'public_serialized' ||
    diskMeta?.distributionMode === 'public_mainline' ||
    diskMeta?.distributionMode === 'public_platform';
  return (
    bookProfile === 'dual_track_hybrid' && effectiveKind === 'interlude_bonus' && !explicitlyPublic
  );
}

/**
 * Filters out `author_only` chapters in ALL export scopes and also filters out
 * `internal_unlocked` / `adult_only` chapters in public-safe exports, then sanitizes
 * restricted blocks and internal HTML comments.
 */
export function filterAndSanitizeExportChapters<T extends ExportChapterSanitizeInput>(
  chapters: readonly T[],
  opts: {
    projectPath?: string;
    exportScope?: ManuscriptExportScope;
    bookDistributionProfile?: ManuscriptBookDistributionProfile;
    publicOnlyRedaction?: boolean;
  },
): T[] {
  if (!isPublicSafeManuscriptExport(opts)) {
    const out: T[] = [];
    for (const chapter of chapters) {
      if (isAuthorOnlyChapter(chapter)) continue;
      out.push({
        ...chapter,
        body: sanitizeArchiveManuscriptText(chapter.body),
      });
    }
    return out;
  }
  const bookProfile = opts.projectPath
    ? resolveExplicitBookDistributionProfile(opts.projectPath, opts.bookDistributionProfile)
    : opts.bookDistributionProfile;
  let trackMap: Map<string, ChapterTrackMetadata> = new Map();
  if (opts.projectPath && opts.projectPath.trim()) {
    try {
      const buildTrackMap = (
        showcasePolicyMod as {
          buildProjectChapterTrackMap?: (dir: string) => Map<string, ChapterTrackMetadata>;
        }
      ).buildProjectChapterTrackMap;
      trackMap = typeof buildTrackMap === 'function' ? buildTrackMap(opts.projectPath) : new Map();
    } catch {
      trackMap = new Map();
    }
  }
  const out: T[] = [];
  for (const chapter of chapters) {
    if (
      isAuthorOnlyChapter(chapter) ||
      isInternalUnlockedOrAdultChapter(chapter, trackMap, bookProfile)
    )
      continue;
    out.push({
      ...chapter,
      body: sanitizePublicManuscriptText(chapter.body),
    });
  }
  return out;
}

export interface VisualMetadataWipeOutcome {
  readonly skip: boolean;
  readonly bytes: Buffer;
  readonly metadataWiped: boolean;
  readonly redactedHiddenIncrement: number;
  readonly issue?: ExportVisualPreflightIssue;
}

export function recordPreflightWipeOutcome(
  reports: readonly {
    issues: readonly ExportVisualPreflightIssue[];
    redactedHiddenCount: number;
  }[],
  outcome: VisualMetadataWipeOutcome,
): void {
  if (!outcome.issue && outcome.redactedHiddenIncrement === 0) return;
  const seen = new Set<object>();
  for (const report of reports) {
    if (seen.has(report)) continue;
    seen.add(report);
    const mutable = report as { issues: ExportVisualPreflightIssue[]; redactedHiddenCount: number };
    if (outcome.redactedHiddenIncrement > 0) {
      mutable.redactedHiddenCount += outcome.redactedHiddenIncrement;
    }
    if (outcome.issue) {
      mutable.issues.push(outcome.issue);
    }
  }
}

export interface InlineVisualPathAuthorityEntry {
  readonly assetId: string;
  readonly relativePath: string;
  readonly deletedAt: string | null;
  readonly rail: 'general' | 'adult_only';
}

export interface InlineVisualAuthorityContext {
  readonly projectId?: string;
  readonly allowAdult?: boolean;
  readonly byRelPath?: ReadonlyMap<string, InlineVisualPathAuthorityEntry>;
}

export type InlineImageAuthorityValidationResult =
  | { readonly ok: true; readonly normalizedRel: string; readonly absPath: string }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid_url'
        | 'forbidden_path'
        | 'symlink_or_escape'
        | 'missing'
        | 'soft_deleted'
        | 'adult_blocked';
      readonly redactedHiddenIncrement: number;
      readonly issue?: ExportVisualPreflightIssue;
    };

const FORBIDDEN_INLINE_INTERNAL_SEGMENTS = new Set(['.git', '.closure', '.orison']);

export function recordDeduplicatedPreflightIssue(
  reports: readonly {
    issues: readonly ExportVisualPreflightIssue[];
    redactedHiddenCount: number;
  }[],
  redactedHiddenIncrement: number,
  issue?: ExportVisualPreflightIssue,
): void {
  if (!issue && redactedHiddenIncrement === 0) return;
  const primary = reports[0];
  if (
    issue &&
    primary &&
    primary.issues.some(
      (i) =>
        i.code === issue.code && i.subjectId === issue.subjectId && i.messageZh === issue.messageZh,
    )
  ) {
    return;
  }
  const seen = new Set<object>();
  for (const report of reports) {
    if (seen.has(report)) continue;
    seen.add(report);
    const mutable = report as { issues: ExportVisualPreflightIssue[]; redactedHiddenCount: number };
    if (redactedHiddenIncrement > 0) {
      mutable.redactedHiddenCount += redactedHiddenIncrement;
    }
    if (issue) {
      mutable.issues.push(issue);
    }
  }
}

/**
 * Validates and authorizes an inline Markdown image reference BEFORE disk read:
 * 1. Blocks external URLs, data URIs, NUL bytes, absolute paths, `..`, and `.git`/`.closure`/`.orison`.
 * 2. Verifies project containment + rejects symlinks (`lstatSync`) + checks `realpathSync` inside project root.
 * 3. Enforces SQLite visual authority (`deletedAt !== null` or `rail === 'adult_only'` when redacted/!allowAdult).
 */
export function validateAndAuthorizeInlineMarkdownImage(params: {
  projectPath: string;
  src: string;
  options: Pick<ManuscriptExportVisualOptions, 'publicOnlyRedaction'>;
  authority?: InlineVisualAuthorityContext;
  chapterId?: string;
}): InlineImageAuthorityValidationResult {
  const rawTrimmed = params.src.trim();
  const cleaned = rawTrimmed.replace(/\\/g, '/');
  if (
    !cleaned ||
    /^https?:\/\//i.test(cleaned) ||
    /^data:/i.test(cleaned) ||
    cleaned.includes('\0')
  ) {
    return { ok: false, reason: 'invalid_url', redactedHiddenIncrement: 0 };
  }
  if (path.isAbsolute(rawTrimmed) || /^[a-zA-Z]:/.test(rawTrimmed) || cleaned.startsWith('/')) {
    return { ok: false, reason: 'forbidden_path', redactedHiddenIncrement: 0 };
  }
  const rawSegments = cleaned.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    return { ok: false, reason: 'forbidden_path', redactedHiddenIncrement: 0 };
  }
  const normSegments = rawSegments.filter((seg) => seg.length > 0 && seg !== '.');
  if (normSegments.length === 0) {
    return { ok: false, reason: 'invalid_url', redactedHiddenIncrement: 0 };
  }
  if (normSegments.some((seg) => FORBIDDEN_INLINE_INTERNAL_SEGMENTS.has(seg.toLowerCase()))) {
    return { ok: false, reason: 'forbidden_path', redactedHiddenIncrement: 0 };
  }

  const normalizedRel = normSegments.join('/');
  const absProject = path.resolve(params.projectPath);
  const absPath = path.resolve(absProject, normalizedRel);
  try {
    assertWithinProject(absProject, absPath);
  } catch {
    return { ok: false, reason: 'symlink_or_escape', redactedHiddenIncrement: 0 };
  }
  if (!existsSync(absPath)) {
    return { ok: false, reason: 'missing', redactedHiddenIncrement: 0 };
  }

  let realTarget: string;
  let realRelPosix: string;
  try {
    let cursor = absProject;
    for (const seg of normSegments) {
      cursor = path.join(cursor, seg);
      if (lstatSync(cursor).isSymbolicLink()) {
        return { ok: false, reason: 'symlink_or_escape', redactedHiddenIncrement: 0 };
      }
    }
    if (!lstatSync(absPath).isFile()) {
      return { ok: false, reason: 'symlink_or_escape', redactedHiddenIncrement: 0 };
    }
    const realProject = realpathSync(absProject);
    realTarget = realpathSync(absPath);
    const relFromReal = path.relative(realProject, realTarget);
    if (!relFromReal || relFromReal.startsWith('..') || path.isAbsolute(relFromReal)) {
      return { ok: false, reason: 'symlink_or_escape', redactedHiddenIncrement: 0 };
    }
    realRelPosix = relFromReal.replace(/\\/g, '/');
    if (
      realRelPosix
        .split('/')
        .some((seg) => FORBIDDEN_INLINE_INTERNAL_SEGMENTS.has(seg.toLowerCase()))
    ) {
      return { ok: false, reason: 'forbidden_path', redactedHiddenIncrement: 0 };
    }
  } catch {
    return { ok: false, reason: 'symlink_or_escape', redactedHiddenIncrement: 0 };
  }

  const byRelPath = params.authority?.byRelPath;
  const auth =
    byRelPath?.get(normalizedRel.toLowerCase()) ?? byRelPath?.get(realRelPosix.toLowerCase());
  if (auth) {
    if (auth.deletedAt !== null) {
      return {
        ok: false,
        reason: 'soft_deleted',
        redactedHiddenIncrement: 1,
        issue: {
          code: 'unresolved_asset_file',
          severity: 'warning',
          subjectKind: 'chapter',
          subjectId: params.chapterId ?? normalizedRel,
          messageZh: `内联插图「${normalizedRel}」（${auth.assetId}）已被软删，已从手稿导出中剔除。`,
          blocking: false,
        },
      };
    }
    const blockAdult = params.options.publicOnlyRedaction || params.authority?.allowAdult !== true;
    if (auth.rail === 'adult_only' && blockAdult) {
      return {
        ok: false,
        reason: 'adult_blocked',
        redactedHiddenIncrement: 1,
        issue: {
          code: 'adult_rail_asset_blocked',
          severity: 'warning',
          subjectKind: 'chapter',
          subjectId: params.chapterId ?? normalizedRel,
          messageZh: `已开启公开脱敏/全龄轨道：内联成人轨插图「${normalizedRel}」（${auth.assetId}）已从手稿导出中剔除。`,
          blocking: false,
        },
      };
    }
  }

  return { ok: true, normalizedRel, absPath: realTarget };
}

/**
 * Enforces Fail-Closed metadata wiping for exported visuals:
 * when `wipePrivatePromptMetadata` is enabled and `hasPrivateMeta` detects
 * private metadata, wiping must report `wiped === true` AND pass a post-wipe
 * `!hasPrivateMeta(result)` verification; otherwise `metadataWiped` is NEVER
 * reported as `true` and public-safe exports Fail-Closed skip embedding.
 */
export function applyVisualMetadataWipePolicy<TMime extends string>(params: {
  rawBytes: Buffer;
  mimeType: TMime;
  options: Pick<ManuscriptExportVisualOptions, 'wipePrivatePromptMetadata' | 'publicOnlyRedaction'>;
  hasPrivateMeta: (bytes: Buffer, mimeType: TMime) => boolean;
  wipePrivateMeta: (bytes: Buffer, mimeType: TMime) => { bytes: Buffer; wiped: boolean };
  assetId?: string;
  subjectKind?: string;
  subjectId?: string;
}): VisualMetadataWipeOutcome {
  const {
    rawBytes,
    mimeType,
    options,
    hasPrivateMeta,
    wipePrivateMeta,
    assetId,
    subjectKind,
    subjectId,
  } = params;
  if (!options.wipePrivatePromptMetadata) {
    return { skip: false, bytes: rawBytes, metadataWiped: false, redactedHiddenIncrement: 0 };
  }
  const hadPrivateMeta = hasPrivateMeta(rawBytes, mimeType);
  const wipedRes = wipePrivateMeta(rawBytes, mimeType);
  if (!hadPrivateMeta) {
    return {
      skip: false,
      bytes: wipedRes.bytes,
      metadataWiped: !hasPrivateMeta(wipedRes.bytes, mimeType),
      redactedHiddenIncrement: 0,
    };
  }
  const wipeVerified = wipedRes.wiped === true && !hasPrivateMeta(wipedRes.bytes, mimeType);
  if (wipeVerified) {
    return {
      skip: false,
      bytes: wipedRes.bytes,
      metadataWiped: true,
      redactedHiddenIncrement: 0,
      ...(subjectKind && subjectId
        ? {
            issue: {
              code: 'private_metadata_will_wipe' as const,
              severity: 'info' as const,
              subjectKind,
              subjectId,
              messageZh: `图片「${assetId ?? subjectId}」含私有提示词/种子元数据，导出打包时将自动无损清除。`,
              blocking: false,
            },
          }
        : {}),
    };
  }
  if (options.publicOnlyRedaction) {
    return {
      skip: true,
      bytes: rawBytes,
      metadataWiped: false,
      redactedHiddenIncrement: 1,
      ...(subjectKind && subjectId
        ? {
            issue: {
              code: 'private_metadata_will_wipe' as const,
              severity: 'error' as const,
              subjectKind,
              subjectId,
              messageZh: `图片「${assetId ?? subjectId}」私有提示词/隐写元数据清洗失败或仍有残留，已在公开安全导出模式下跳过嵌入。`,
              blocking: false,
            },
          }
        : {}),
    };
  }
  return {
    skip: false,
    bytes: rawBytes,
    metadataWiped: false,
    redactedHiddenIncrement: 0,
    ...(subjectKind && subjectId
      ? {
          issue: {
            code: 'private_metadata_will_wipe' as const,
            severity: 'warning' as const,
            subjectKind,
            subjectId,
            messageZh: `图片「${assetId ?? subjectId}」私有提示词/隐写元数据清洗失败或仍有残留，保留原图并标记为未清洗。`,
            blocking: false,
          },
        }
      : {}),
  };
}

function cleanInlineMarkdownText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^>\s?/, '')
    .trim();
}

/**
 * Replaces blind `stripMarkdownToText()` stripping:
 * - When `preserveImages` is true, retains Markdown image references `![alt](src)` as structured
 *   `{ kind: 'image', alt, src, variant }` blocks alongside clean text paragraphs.
 * - When `preserveImages` is false, strips images cleanly for pure-text backward compatibility.
 */
export function stripMarkdownPreservingVisuals(
  markdown: string,
  options?: {
    preserveImages?: boolean;
    stripLeadingTitle?: string;
    preserveInlineFormatting?: boolean;
    sanitizePublicText?: boolean;
  },
): { blocks: ManuscriptBlock[]; plainText: string } {
  const preserveImages = options?.preserveImages === true;
  const preserveInlineFormatting = options?.preserveInlineFormatting === true;
  const body =
    options?.sanitizePublicText === true
      ? sanitizePublicManuscriptText(markdown)
      : stripFrontmatter(markdown);
  const lines = body.split('\n');
  const blocks: ManuscriptBlock[] = [];
  const plainLines: string[] = [];
  let paragraphBuf: string[] = [];
  let skippedLeadingHeading = false;

  const flushParagraph = (): void => {
    if (paragraphBuf.length === 0) return;
    const joined = paragraphBuf.join(' ').trim();
    const plain = cleanInlineMarkdownText(joined);
    const blockText = preserveInlineFormatting
      ? joined
          .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
          .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
          .replace(/\s+/g, ' ')
          .trim()
      : plain;
    paragraphBuf = [];
    if (blockText.length > 0) blocks.push({ kind: 'paragraph', text: blockText });
    if (plain.length > 0) plainLines.push(plain);
  };

  const imgRegex = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushParagraph();
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: 'hr' });
      plainLines.push('***');
      continue;
    }
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      const level = headingMatch[1].length;
      const text = cleanInlineMarkdownText(headingMatch[2]);
      if (
        !skippedLeadingHeading &&
        level === 1 &&
        options?.stripLeadingTitle &&
        text === options.stripLeadingTitle.trim()
      ) {
        skippedLeadingHeading = true;
        continue;
      }
      skippedLeadingHeading = true;
      if (text.length > 0) {
        blocks.push({ kind: 'heading', level, text });
        plainLines.push(text);
      }
      continue;
    }

    if (trimmed.includes('![')) {
      imgRegex.lastIndex = 0;
      let lastIdx = 0;
      let match: RegExpExecArray | null;
      let matchedAny = false;
      while ((match = imgRegex.exec(trimmed)) !== null) {
        matchedAny = true;
        const before = trimmed.slice(lastIdx, match.index).trim();
        if (before) {
          paragraphBuf.push(before);
          flushParagraph();
        }
        if (preserveImages) {
          flushParagraph();
          const alt = match[1].trim();
          const src = match[2].trim();
          const variant: VisualIllustrationVariant = /mono[_-]?sketch|线稿|黑白插图/i.test(
            `${alt} ${src}`,
          )
            ? 'mono_sketch_plate'
            : 'color_cg';
          blocks.push({ kind: 'image', alt, src, variant });
          if (alt) plainLines.push(`[插图：${alt}]`);
        }
        lastIdx = match.index + match[0].length;
      }
      if (matchedAny) {
        const after = trimmed.slice(lastIdx).trim();
        if (after) paragraphBuf.push(after);
        continue;
      }
    }

    paragraphBuf.push(trimmed);
  }
  flushParagraph();

  return { blocks, plainText: plainLines.join('\n\n') };
}
