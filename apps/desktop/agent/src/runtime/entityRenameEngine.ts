/*
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 *
 * Adapted for Closure 0.5.0 cross-book transactional entity renaming from
 * StoryForge v4.0.9 `src/lib/editor/entity-rename.ts` (MIT License).
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  assetCardTypeSchema,
  hasExplicitR18Tag,
  isAdultOnlyAssetCard,
  type CardSchemaSpec,
  type RenamableEntityKindDto,
} from '@closure/shared-contracts';
import { CANON_SHARD_FILES, isShardedProjectYamlText } from '../tool/readShardedProjectYaml';
import { stripStructuredRestrictedBlocks } from '../writing-rules/dualTrackCanonIsolation';
import { isShowcaseSandboxPath } from './drawVariants';
import {
  asRecord,
  createFsEntityRenameStorage,
  extractCardAliases,
  hasTextRecursive,
  normalizedName,
  replaceProtectedEntityOccurrences,
  sha256,
  splitSettingFrontmatterForRename,
  type EntityRenameStorage,
} from './entityRenameHelpers';
import { isAuthorizedExecutionMode, type SessionPermissionMode } from './toolPolicy';

export { createFsEntityRenameStorage, replaceProtectedEntityOccurrences, type EntityRenameStorage };

export const RENAMABLE_ENTITY_KINDS = [...assetCardTypeSchema.options, 'codex'] as const;
export type RenamableEntityKind = (typeof RENAMABLE_ENTITY_KINDS)[number];
// Compile-time bidirectional parity guard with `@closure/shared-contracts` RenamableEntityKindDto
const _assertRenamableKindParity: [
  Exclude<RenamableEntityKind, RenamableEntityKindDto>,
  Exclude<RenamableEntityKindDto, RenamableEntityKind>,
] extends [never, never]
  ? true
  : never = true;
void _assertRenamableKindParity;
export interface EntityRenameTarget {
  readonly entityId: string;
  readonly kind?: RenamableEntityKind;
}
export interface EntityRenameDiagnostic {
  readonly code: string;
  readonly params?: Readonly<Record<string, string | number>>;
}
export interface ChapterMatchLocation {
  readonly filePath: string;
  readonly chapterId: string;
  readonly line: number;
  readonly column: number;
  readonly snippet: string;
}
export interface ChapterRenameMatchSummary {
  readonly filePath: string;
  readonly chapterId: string;
  readonly count: number;
  readonly locations: readonly ChapterMatchLocation[];
}
export interface EntityRenameManualReview {
  readonly source: string;
  readonly label: string;
  readonly detail: string;
}
export interface EntityRenameFileChange {
  readonly filePath: string;
  readonly targetKind: 'project_yaml' | 'chapter_md' | 'setting_md';
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly replacementCount: number;
}
export interface EntityRenamePreview {
  readonly projectPath: string;
  readonly entity: {
    readonly entityId: string;
    readonly kind: string;
    readonly oldName: string;
    readonly locked: boolean;
  };
  readonly newName: string;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly blockerDetails: readonly EntityRenameDiagnostic[];
  readonly warningDetails: readonly EntityRenameDiagnostic[];
  readonly chapterMatches: readonly ChapterRenameMatchSummary[];
  readonly chapterReplacementCount: number;
  readonly structuredCounts: ReadonlyArray<{ readonly label: string; readonly count: number }>;
  readonly manualReview: readonly EntityRenameManualReview[];
  readonly fileChanges: readonly EntityRenameFileChange[];
  readonly baselineHash: string;
}
export interface EntityRenameUndoPatch {
  readonly patchId: string;
  readonly label: string;
  readonly snapshotId: string;
  readonly projectPath: string;
  readonly entityId: string;
  readonly oldName: string;
  readonly newName: string;
  readonly createdAt: number;
  readonly fileChanges: readonly EntityRenameFileChange[];
  readonly requiresAdultTrack?: boolean;
}
export interface EntityRenameTrackGuardOptions {
  /** Dual-track gate: when `false`, adult cards, chapters, settings, and YAML sections are strictly isolated. */
  readonly allowAdult?: boolean;
  readonly cardSchema?: CardSchemaSpec | null;
  readonly isRestrictedPath?: (relPath: string, content?: string) => boolean;
}
export interface ExecuteEntityRenameArgs extends EntityRenameTrackGuardOptions {
  readonly projectPath: string;
  readonly target: EntityRenameTarget;
  readonly newName: string;
  readonly expectedBaselineHash: string;
  readonly permissionMode?: SessionPermissionMode;
  readonly actor?: 'agent_tool' | 'author_ui';
  readonly isShowcaseSandbox?: boolean;
  readonly storage?: EntityRenameStorage;
  readonly createSnapshot?: (input: {
    readonly projectPath: string;
    readonly label: string;
    readonly fileSnapshots: ReadonlyArray<{
      readonly filePath: string;
      readonly content: string;
      readonly sha256: string;
    }>;
  }) => Promise<string>;
}
export interface ExecuteEntityRenameResult {
  readonly ok: true;
  readonly snapshotId: string;
  readonly changedFiles: number;
  readonly chapterReplacements: number;
  readonly structuredReplacements: number;
  readonly undoPatch: EntityRenameUndoPatch;
}
export interface UndoEntityRenameResult {
  readonly ok: boolean;
  readonly restoredFiles: readonly string[];
  readonly skippedFiles: ReadonlyArray<{
    readonly filePath: string;
    readonly reason: 'modified-after-rename' | 'missing-file';
    readonly expectedAfterHash: string;
    readonly actualHash: string | null;
  }>;
  readonly failedFiles: ReadonlyArray<{ readonly filePath: string; readonly error: string }>;
}
export class EntityRenameError extends Error {
  readonly code:
    | 'showcase-sandbox-readonly'
    | 'permission-denied'
    | 'entity-not-found'
    | 'rating-track-blocked'
    | 'preview-blockers'
    | 'baseline-drift'
    | 'cas-hash-mismatch'
    | 'transaction-rolled-back';
  readonly rollbackFailed?: readonly string[];
  constructor(
    code: EntityRenameError['code'],
    message: string,
    rollbackFailed?: readonly string[],
  ) {
    super(message);
    this.name = 'EntityRenameError';
    this.code = code;
    if (rollbackFailed && rollbackFailed.length > 0) this.rollbackFailed = [...rollbackFailed];
  }
}

const TARGET_CARD_SKIP_KEYS = new Set([
  'id',
  'cardId',
  'entityId',
  'assetCardId',
  'sourceCardId',
  'characterId',
  'locationId',
  'name',
  'type',
  'category',
  'tier',
  'characterTier',
  'status',
  'locked',
  'lockLevel',
  'createdAt',
  'updatedAt',
  'created_at',
  'updated_at',
  'rating_scope',
  'ratingScope',
  'adultOnly',
  'adult_only',
  'aliases',
  'tags',
  'version',
  'schemaVersion',
  'imageAssetId',
  'url',
  'path',
  'filePath',
  'relativePath',
  'contentFile',
  'content_file',
  'avatar',
  'portrait',
  'slug',
]);
const OUTLINE_SKIP_KEYS = new Set([
  'type',
  'kind',
  'mode',
  'renewal_type',
  'objectiveKind',
  'supplies_prerequisite_for',
  'tags',
  'rating_scope',
  'ratingScope',
  'content_rating',
  'contentRating',
  'canon_memory_policy',
  'canonMemoryPolicy',
  'distribution_mode',
  'adultOnly',
  'adult_only',
]);
const RESTRICTED_PATH_SEG_RE = /(?:^|\/)(?:r18|adult|adult_only|nsfw)(?:\/|$)/i;
const ADULT_FENCE_RE =
  /<!--\s*adult_only(?:_start)?\s*-->[\s\S]*?(?:<!--\s*(?:\/\s*adult_only|end_adult_only|adult_only_end)\s*-->|$)|<\s*adult_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*adult_only\s*>|$)|\[adult_only\][\s\S]*?(?:\[\/\s*adult_only\]|$)/gi;
const ADULT_LINE_MARKER_RE =
  /\[\/?\s*adult_only\]|<!--\s*\/?\s*adult_only(?:_start|_end)?\s*-->|<\s*\/?\s*adult_only\b[^>]*>|rating_scope\s*[:=]\s*adult_only|adult_only\s*[:=]\s*true|distribution_mode\s*[:=]\s*internal_unlocked/i;

function isAdultMarkedRecord(
  rec: Record<string, unknown>,
  cardSchema?: CardSchemaSpec | null,
): boolean {
  if (isAdultOnlyAssetCard(rec, cardSchema)) return true;
  const cmp =
    typeof rec.canon_memory_policy === 'string'
      ? rec.canon_memory_policy.trim().toLowerCase()
      : typeof rec.canonMemoryPolicy === 'string'
        ? rec.canonMemoryPolicy.trim().toLowerCase()
        : '';
  if (cmp === 'isolated_if_branch' || cmp === 'facts_only_sanitized') return true;
  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((t): t is string => typeof t === 'string')
    : undefined;
  const cr =
    typeof rec.content_rating === 'string'
      ? rec.content_rating
      : typeof rec.contentRating === 'string'
        ? rec.contentRating
        : undefined;
  return hasExplicitR18Tag(tags, cr);
}

function isRestrictedMarkdownFile(
  relPath: string,
  content: string | undefined,
  isRestrictedPath?: (relPath: string, content?: string) => boolean,
  cardSchema?: CardSchemaSpec | null,
): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (RESTRICTED_PATH_SEG_RE.test(norm)) return true;
  if (isRestrictedPath?.(norm, content)) return true;
  if (content) {
    const { frontmatterPrefix } = splitSettingFrontmatterForRename(content);
    if (frontmatterPrefix) {
      const m = frontmatterPrefix.replace(/^\uFEFF/, '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/);
      if (m?.[1]) {
        try {
          const fm = asRecord(yaml.parse(m[1]));
          if (fm && isAdultMarkedRecord(fm, cardSchema)) return true;
        } catch {
          /* ignore malformed frontmatter */
        }
      }
    }
  }
  return false;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') count += 1;
  }
  return count;
}

function sanitizeRenameLocs(
  locs: readonly { readonly line: number; readonly column: number; readonly snippet: string }[],
  lineOffset: number,
): Array<{ line: number; column: number; snippet: string }> {
  return locs.map((loc) => ({
    ...loc,
    line: loc.line + lineOffset,
    snippet: ADULT_LINE_MARKER_RE.test(loc.snippet)
      ? stripStructuredRestrictedBlocks(loc.snippet, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        }).trim()
      : loc.snippet,
  }));
}

function replaceProseRespectingTrack(
  body: string,
  oldName: string,
  newName: string,
  protectedTerms: readonly string[],
  allowAdult: boolean,
): {
  readonly text: string;
  readonly count: number;
  readonly locations: readonly {
    readonly line: number;
    readonly column: number;
    readonly snippet: string;
  }[];
} {
  if (allowAdult) return replaceProtectedEntityOccurrences(body, oldName, newName, protectedTerms);
  ADULT_FENCE_RE.lastIndex = 0;
  if (!ADULT_FENCE_RE.test(body)) {
    const res = replaceProtectedEntityOccurrences(body, oldName, newName, protectedTerms);
    return { ...res, locations: sanitizeRenameLocs(res.locations, 0) };
  }
  ADULT_FENCE_RE.lastIndex = 0;
  let cursor = 0,
    lineOffset = 0,
    totalCount = 0;
  const parts: string[] = [];
  const locations: Array<{ line: number; column: number; snippet: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = ADULT_FENCE_RE.exec(body)) !== null) {
    const seg = body.slice(cursor, match.index);
    const res = replaceProtectedEntityOccurrences(seg, oldName, newName, protectedTerms);
    parts.push(res.text, match[0]);
    totalCount += res.count;
    locations.push(...sanitizeRenameLocs(res.locations, lineOffset));
    lineOffset += countNewlines(seg) + countNewlines(match[0]);
    cursor = match.index + match[0].length;
  }
  const tailRes = replaceProtectedEntityOccurrences(
    body.slice(cursor),
    oldName,
    newName,
    protectedTerms,
  );
  parts.push(tailRes.text);
  totalCount += tailRes.count;
  locations.push(...sanitizeRenameLocs(tailRes.locations, lineOffset));
  return { text: parts.join(''), count: totalCount, locations };
}

function hasVisibleCardTextRecursive(
  val: unknown,
  needle: string,
  allowAdult: boolean,
  cardSchema: CardSchemaSpec | null | undefined,
  adultCustomFieldKeys: ReadonlySet<string>,
): boolean {
  if (allowAdult) return hasTextRecursive(val, needle);
  const key = normalizedName(needle);
  if (!key) return false;
  if (typeof val === 'string') {
    const safe = ADULT_LINE_MARKER_RE.test(val)
      ? stripStructuredRestrictedBlocks(val, { stripAuthorOnly: false, stripAdultOnly: true })
      : val;
    return safe.normalize('NFKC').toLocaleLowerCase().includes(key);
  }
  if (Array.isArray(val))
    return val.some((item) =>
      hasVisibleCardTextRecursive(item, needle, false, cardSchema, adultCustomFieldKeys),
    );
  const rec = asRecord(val);
  if (!rec || isAdultMarkedRecord(rec, cardSchema)) return false;
  return Object.entries(rec).some(
    ([k, v]) =>
      !adultCustomFieldKeys.has(k) &&
      hasVisibleCardTextRecursive(v, needle, false, cardSchema, adultCustomFieldKeys),
  );
}

function collectAdultYamlContext(
  parsedDoc: Record<string, unknown>,
  cardSchema?: CardSchemaSpec | null,
  isRestrictedPath?: (relPath: string, content?: string) => boolean,
): {
  readonly adultChapterIds: ReadonlySet<string>;
  readonly adultChapterPaths: ReadonlySet<string>;
  readonly adultEpisodeIds: ReadonlySet<string>;
} {
  const adultChapterIds = new Set<string>();
  const adultChapterPaths = new Set<string>();
  const adultEpisodeIds = new Set<string>();
  const publicEpisodeIds = new Set<string>();
  const novel = asRecord(parsedDoc.novel);
  const rawChapters = Array.isArray(novel?.chapters)
    ? novel.chapters
    : Array.isArray(parsedDoc.chapters)
      ? parsedDoc.chapters
      : [];
  for (const rawCh of rawChapters) {
    const ch = asRecord(rawCh);
    if (!ch || typeof ch.id !== 'string' || !ch.id.trim()) continue;
    const chId = ch.id.trim();
    const sections = Array.isArray(ch.sections) ? ch.sections : [];
    const firstSec = asRecord(sections[0]);
    const rawFile =
      typeof firstSec?.content_file === 'string'
        ? firstSec.content_file
        : typeof firstSec?.contentFile === 'string'
          ? firstSec.contentFile
          : `chapters/${chId}.md`;
    const normFile = rawFile.replace(/\\/g, '/').replace(/^\/+/, '');
    const isAdultCh =
      isAdultMarkedRecord(ch, cardSchema) ||
      isRestrictedMarkdownFile(normFile, undefined, isRestrictedPath, cardSchema);
    const epRefs = Array.isArray(ch.episodeRefs)
      ? ch.episodeRefs.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    const singleEp =
      typeof ch.episode_ref === 'string'
        ? ch.episode_ref.trim()
        : typeof ch.episodeRef === 'string'
          ? ch.episodeRef.trim()
          : '';
    const allRefs = singleEp ? [...epRefs, singleEp] : epRefs;
    if (isAdultCh) {
      adultChapterIds.add(chId);
      adultChapterPaths.add(normFile.toLowerCase());
      for (const epId of allRefs) adultEpisodeIds.add(epId);
    } else {
      for (const epId of allRefs) publicEpisodeIds.add(epId);
    }
  }
  for (const pubEp of publicEpisodeIds) adultEpisodeIds.delete(pubEp);
  if (Array.isArray(parsedDoc.episode_outlines)) {
    for (const rawEp of parsedDoc.episode_outlines) {
      const ep = asRecord(rawEp);
      if (ep && typeof ep.id === 'string' && isAdultMarkedRecord(ep, cardSchema))
        adultEpisodeIds.add(ep.id.trim());
    }
  }
  return { adultChapterIds, adultChapterPaths, adultEpisodeIds };
}

function referencesAdultScope(
  rec: Record<string, unknown>,
  adultChapterIds: ReadonlySet<string>,
  adultEpisodeIds: ReadonlySet<string>,
): boolean {
  for (const key of [
    'chapterId',
    'chapter_id',
    'plantedChapter',
    'resolvedChapter',
    'sourceChapterId',
  ] as const) {
    const v = rec[key];
    if (typeof v === 'string' && adultChapterIds.has(v.trim())) return true;
  }
  for (const key of ['episodeId', 'episode_id', 'episodeRef', 'episode_ref'] as const) {
    const v = rec[key];
    if (typeof v === 'string' && adultEpisodeIds.has(v.trim())) return true;
  }
  return false;
}

function hasAdultAssetCardInYaml(
  rawYaml: string | undefined,
  entityId: string,
  cardSchema?: CardSchemaSpec | null,
): boolean {
  if (!rawYaml) return false;
  try {
    const parsed = asRecord(yaml.parse(rawYaml.replace(/^\uFEFF/, '')));
    const cards = Array.isArray(parsed?.asset_cards) ? parsed.asset_cards : [];
    return cards.some((raw) => {
      const rec = asRecord(raw);
      return Boolean(rec && rec.id === entityId && isAdultOnlyAssetCard(rec, cardSchema));
    });
  } catch {
    return false;
  }
}

function pushManualReview(
  output: EntityRenameManualReview[],
  source: string,
  label: string,
  detail: string,
): void {
  if (!output.some((i) => i.source === source && i.label === label && i.detail === detail))
    output.push({ source, label, detail });
}
function pushDiagnostic(
  list: EntityRenameDiagnostic[],
  code: string,
  params?: Readonly<Record<string, string | number>>,
): void {
  const sig = JSON.stringify({ code, params: params ?? null });
  if (!list.some((d) => JSON.stringify({ code: d.code, params: d.params ?? null }) === sig))
    list.push(params ? { code, params } : { code });
}
function buildBaselineHash(input: {
  readonly projectPath: string;
  readonly entityId: string;
  readonly oldName: string;
  readonly newName: string;
  readonly blockers: readonly string[];
  readonly fileChanges: readonly EntityRenameFileChange[];
}): string {
  return sha256(
    JSON.stringify({
      projectPath: path.normalize(input.projectPath).replace(/\\/g, '/'),
      entityId: input.entityId,
      oldName: input.oldName,
      newName: input.newName,
      blockers: [...input.blockers].sort(),
      files: [...input.fileChanges]
        .sort((a, b) => a.filePath.localeCompare(b.filePath))
        .map((f) => ({ filePath: f.filePath, beforeHash: f.beforeHash, afterHash: f.afterHash })),
    }),
  );
}

/**
 * Mandatory preview phase (StoryForge MIT pattern): scans chapters, nested setting docs,
 * asset cards, outlines, promises, scene graph, and relationship graph; preserves YAML
 * comments via `yaml.parseDocument`; detects collisions/locks; returns structured
 * diagnostics & deterministic CAS `baselineHash` without mutating any file.
 */
export async function previewEntityRename(
  input: {
    readonly projectPath: string;
    readonly target: EntityRenameTarget;
    readonly requestedName: string;
    readonly actor?: 'agent_tool' | 'author_ui';
    readonly isShowcaseSandbox?: boolean;
    readonly storage?: EntityRenameStorage;
  } & EntityRenameTrackGuardOptions,
): Promise<EntityRenamePreview> {
  const storage = input.storage ?? createFsEntityRenameStorage(input.projectPath);
  const newName = input.requestedName.normalize('NFKC').trim();
  const actor = input.actor ?? 'agent_tool';
  const allowAdult = input.allowAdult === true;

  const rawYaml = await storage.readText('project.yaml');
  if (rawYaml === undefined) {
    throw new EntityRenameError(
      'entity-not-found',
      `entity-rename: missing project.yaml in "${input.projectPath}"`,
    );
  }
  const hasBom = rawYaml.startsWith('\uFEFF');
  const yamlBody = hasBom ? rawYaml.slice(1) : rawYaml;
  const yamlDoc = yaml.parseDocument(yamlBody);
  const parsedDoc = asRecord(yamlDoc.toJS());
  if (!parsedDoc) {
    throw new EntityRenameError(
      'entity-not-found',
      'entity-rename: project.yaml parsed as non-object',
    );
  }

  const assetCards = Array.isArray(parsedDoc.asset_cards)
    ? parsedDoc.asset_cards.map(asRecord).filter((c): c is Record<string, unknown> => Boolean(c))
    : [];
  const adultCardIds = new Set(
    assetCards
      .filter((c) => isAdultOnlyAssetCard(c, input.cardSchema))
      .map((c) => (typeof c.id === 'string' ? c.id : ''))
      .filter(Boolean),
  );
  const visibleCards = allowAdult
    ? assetCards
    : assetCards.filter((c) => !isAdultOnlyAssetCard(c, input.cardSchema));

  const targetCard = assetCards.find(
    (card) =>
      card.id === input.target.entityId && (!input.target.kind || card.type === input.target.kind),
  );
  // Fail-Closed oracle-free rejection when targeting an adult card under `!allowAdult`
  if (
    !targetCard ||
    typeof targetCard.name !== 'string' ||
    (!allowAdult && isAdultOnlyAssetCard(targetCard, input.cardSchema))
  ) {
    throw new EntityRenameError(
      'entity-not-found',
      `entity-rename: target entity "${input.target.entityId}" not found`,
    );
  }

  const oldName = targetCard.name.trim();
  const entityKind = typeof targetCard.type === 'string' ? targetCard.type : 'character';
  const isLocked = targetCard.locked === true || targetCard.status === 'locked';

  const blockerDetails: EntityRenameDiagnostic[] = [];
  const warningDetails: EntityRenameDiagnostic[] = [];
  const manualReview: EntityRenameManualReview[] = [];
  const fileChanges: EntityRenameFileChange[] = [];
  const chapterMatches: ChapterRenameMatchSummary[] = [];

  if (isShowcaseSandboxPath(input.projectPath, input.isShowcaseSandbox)) {
    pushDiagnostic(blockerDetails, 'entity_rename.blocker.showcase_sandbox_readonly');
  }
  if (!newName) pushDiagnostic(blockerDetails, 'entity_rename.blocker.empty_name');
  const oldKey = normalizedName(oldName);
  const newKey = normalizedName(newName);
  if (newName && newKey === oldKey)
    pushDiagnostic(blockerDetails, 'entity_rename.blocker.same_name', { name: oldName });
  if (isLocked && actor === 'agent_tool') {
    pushDiagnostic(blockerDetails, 'entity_rename.blocker.locked_card_protected', {
      entityId: input.target.entityId,
      oldName,
    });
  }

  const cardTermsNormalized = (c: Record<string, unknown>): string[] => {
    const terms: string[] = [];
    if (typeof c.name === 'string' && c.name.trim()) terms.push(normalizedName(c.name));
    for (const alias of extractCardAliases(c)) terms.push(normalizedName(alias));
    return terms;
  };
  const oldCollisions = visibleCards.filter(
    (c) => c.id !== targetCard.id && cardTermsNormalized(c).includes(oldKey),
  );
  const newCollisions = visibleCards.filter(
    (c) => c.id !== targetCard.id && cardTermsNormalized(c).includes(newKey),
  );
  if (oldCollisions.length > 0)
    pushDiagnostic(blockerDetails, 'entity_rename.blocker.old_name_collision', {
      oldName,
      count: oldCollisions.length,
    });
  if (newName && newCollisions.length > 0)
    pushDiagnostic(blockerDetails, 'entity_rename.blocker.new_name_collision', {
      newName,
      count: newCollisions.length,
    });

  const protectedTerms = Array.from(
    new Set(
      visibleCards.flatMap((c) => [
        ...(typeof c.name === 'string' && c.name.trim() ? [c.name.trim()] : []),
        ...extractCardAliases(c),
      ]),
    ),
  );
  const adultCtx = allowAdult
    ? {
        adultChapterIds: new Set<string>(),
        adultChapterPaths: new Set<string>(),
        adultEpisodeIds: new Set<string>(),
      }
    : collectAdultYamlContext(parsedDoc, input.cardSchema, input.isRestrictedPath);

  // 1. Scan & stage chapter prose replacements (`chapters/**/*.md`), preserving YAML frontmatter verbatim
  const chapterFiles = await storage.listChapterFiles();
  let chapterReplacementCount = 0;
  for (const relPath of chapterFiles) {
    const normRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const chapterId = path.basename(normRel, '.md');
    if (
      !allowAdult &&
      (adultCtx.adultChapterIds.has(chapterId) ||
        adultCtx.adultChapterPaths.has(normRel.toLowerCase()))
    )
      continue;
    const content = await storage.readText(relPath);
    if (content === undefined) continue;
    if (
      !allowAdult &&
      isRestrictedMarkdownFile(normRel, content, input.isRestrictedPath, input.cardSchema)
    )
      continue;
    const { frontmatterPrefix, body } = splitSettingFrontmatterForRename(content);
    const res = replaceProseRespectingTrack(body, oldName, newName, protectedTerms, allowAdult);
    if (res.count === 0) continue;
    const lineOffset = countNewlines(frontmatterPrefix);
    const afterContent = frontmatterPrefix + res.text;
    chapterReplacementCount += res.count;
    chapterMatches.push({
      filePath: relPath,
      chapterId,
      count: res.count,
      locations: res.locations.map((loc) => ({
        filePath: relPath,
        chapterId,
        ...loc,
        line: loc.line + lineOffset,
      })),
    });
    fileChanges.push({
      filePath: relPath,
      targetKind: 'chapter_md',
      beforeHash: sha256(content),
      afterHash: sha256(afterContent),
      beforeContent: content,
      afterContent,
      replacementCount: res.count,
    });
  }

  // 2. Scan setting markdown files recursively (`settings/**/*.md`), replacing ONLY body prose & preserving YAML frontmatter
  const settingFiles = await storage.listSettingFiles();
  for (const relPath of settingFiles) {
    const normRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (
      !allowAdult &&
      isRestrictedMarkdownFile(normRel, undefined, input.isRestrictedPath, input.cardSchema)
    )
      continue;
    const content = await storage.readText(relPath);
    if (content === undefined) continue;
    if (
      !allowAdult &&
      isRestrictedMarkdownFile(normRel, content, input.isRestrictedPath, input.cardSchema)
    )
      continue;
    const { frontmatterPrefix, body } = splitSettingFrontmatterForRename(content);
    const res = replaceProseRespectingTrack(body, oldName, newName, protectedTerms, allowAdult);
    if (res.count > 0) {
      const afterContent = frontmatterPrefix + res.text;
      fileChanges.push({
        filePath: relPath,
        targetKind: 'setting_md',
        beforeHash: sha256(content),
        afterHash: sha256(afterContent),
        beforeContent: content,
        afterContent,
        replacementCount: res.count,
      });
    }
  }

  // 3. Stage structured updates directly on `yamlDoc` (preserving YAML comments!)
  const countsMap: Record<string, number> = {
    asset_card_master: 0,
    outline_and_episodes: 0,
    promise_registry: 0,
    scene_graph: 0,
    relationship_graph: 0,
  };
  const adultCustomFieldKeys = new Set(
    (input.cardSchema?.customFields ?? [])
      .filter((f) => f.adultOnly === true && typeof f.key === 'string' && f.key.trim())
      .map((f) => f.key.trim()),
  );

  const replaceYamlStringField = (
    yamlPath: readonly (string | number)[],
    obj: Record<string, unknown>,
    field: string,
    bucket: string,
  ): void => {
    const val = obj[field];
    if (typeof val !== 'string' || !val.includes(oldName) || !newName) return;
    if (!allowAdult && ADULT_LINE_MARKER_RE.test(val)) return;
    const res = replaceProseRespectingTrack(val, oldName, newName, protectedTerms, allowAdult);
    if (res.count > 0) {
      yamlDoc.setIn([...yamlPath, field], res.text);
      countsMap[bucket] = (countsMap[bucket] ?? 0) + res.count;
    }
  };

  const replaceTargetCardNarrative = (
    yamlPath: readonly (string | number)[],
    val: unknown,
  ): void => {
    if (typeof val === 'string') {
      if (!val.includes(oldName) || !newName) return;
      if (!allowAdult && ADULT_LINE_MARKER_RE.test(val)) return;
      const res = replaceProseRespectingTrack(val, oldName, newName, protectedTerms, allowAdult);
      if (res.count > 0) {
        yamlDoc.setIn(yamlPath, res.text);
        countsMap['asset_card_self_narrative'] =
          (countsMap['asset_card_self_narrative'] ?? 0) + res.count;
      }
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) replaceTargetCardNarrative([...yamlPath, i], val[i]);
      return;
    }
    const rec = asRecord(val);
    if (!rec) return;
    if (!allowAdult && isAdultMarkedRecord(rec, input.cardSchema)) return;
    for (const [k, v] of Object.entries(rec)) {
      if (!allowAdult && adultCustomFieldKeys.has(k)) continue;
      if (!TARGET_CARD_SKIP_KEYS.has(k) && !/(?:^|_)(?:id|ids)$|(?:Id|Ids)$/.test(k))
        replaceTargetCardNarrative([...yamlPath, k], v);
    }
  };

  // 3a. Target asset card name + self narrative fields, plus non-adult sibling cards for manual review
  if (Array.isArray(parsedDoc.asset_cards)) {
    for (let idx = 0; idx < parsedDoc.asset_cards.length; idx += 1) {
      const card = asRecord(parsedDoc.asset_cards[idx]);
      if (!card) continue;
      if (!allowAdult && isAdultOnlyAssetCard(card, input.cardSchema)) continue;
      if (card.id === targetCard.id) {
        if (card.name !== newName && newName) {
          yamlDoc.setIn(['asset_cards', idx, 'name'], newName);
          countsMap['asset_card_master'] += 1;
        }
        replaceTargetCardNarrative(['asset_cards', idx], card);
      } else if (
        hasVisibleCardTextRecursive(
          card,
          oldName,
          allowAdult,
          input.cardSchema,
          adultCustomFieldKeys,
        )
      ) {
        pushManualReview(
          manualReview,
          'asset_card_description',
          String(card.name ?? card.id ?? 'unnamed_card'),
          'entity_rename.manual_review.sibling_card_mention',
        );
      }
    }
  }

  // 3b. Outline (prefer canonical `outline_v2`; fall back to legacy `outline` only when `outline_v2` is absent)
  const outlineV2Obj = asRecord(parsedDoc.outline_v2);
  const outlineKey = outlineV2Obj
    ? 'outline_v2'
    : asRecord(parsedDoc.outline)
      ? 'outline'
      : undefined;
  const outlineObj =
    outlineKey === 'outline_v2'
      ? outlineV2Obj
      : outlineKey
        ? asRecord(parsedDoc.outline)
        : undefined;
  let touchedOutline = false;
  let touchedEpisodeOutlines = false;
  const replaceOutlineNarrative = (yamlPath: readonly (string | number)[], val: unknown): void => {
    if (typeof val === 'string') {
      if (!val.includes(oldName) || !newName) return;
      if (!allowAdult && ADULT_LINE_MARKER_RE.test(val)) return;
      const res = replaceProseRespectingTrack(val, oldName, newName, protectedTerms, allowAdult);
      if (res.count > 0) {
        yamlDoc.setIn(yamlPath, res.text);
        countsMap['outline_and_episodes'] += res.count;
        touchedOutline = true;
      }
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) replaceOutlineNarrative([...yamlPath, i], val[i]);
      return;
    }
    const rec = asRecord(val);
    if (!rec) return;
    if (
      !allowAdult &&
      (isAdultMarkedRecord(rec, input.cardSchema) ||
        referencesAdultScope(rec, adultCtx.adultChapterIds, adultCtx.adultEpisodeIds))
    )
      return;
    for (const [k, v] of Object.entries(rec)) {
      if (!allowAdult && adultCustomFieldKeys.has(k)) continue;
      if (!OUTLINE_SKIP_KEYS.has(k) && !/(?:^|_)(?:id|ids|ref|refs)$|(?:Id|Ids|Ref|Refs)$/.test(k))
        replaceOutlineNarrative([...yamlPath, k], v);
    }
  };
  if (outlineKey && outlineObj) replaceOutlineNarrative([outlineKey], outlineObj);
  if (Array.isArray(parsedDoc.episode_outlines)) {
    const beforeEpisodeCount = countsMap['outline_and_episodes'];
    for (let i = 0; i < parsedDoc.episode_outlines.length; i += 1) {
      const ep = asRecord(parsedDoc.episode_outlines[i]);
      if (!ep) continue;
      if (
        !allowAdult &&
        (isAdultMarkedRecord(ep, input.cardSchema) ||
          (typeof ep.id === 'string' && adultCtx.adultEpisodeIds.has(ep.id.trim())))
      )
        continue;
      replaceYamlStringField(['episode_outlines', i], ep, 'title', 'outline_and_episodes');
      replaceYamlStringField(['episode_outlines', i], ep, 'summary', 'outline_and_episodes');
      replaceYamlStringField(['episode_outlines', i], ep, 'core_event', 'outline_and_episodes');
      replaceYamlStringField(['episode_outlines', i], ep, 'purpose', 'outline_and_episodes');
    }
    if (countsMap['outline_and_episodes'] > beforeEpisodeCount) touchedEpisodeOutlines = true;
  }

  // 3c. Promise registry (`promise_registry.promises`, `beats`, `arrangements`)
  const promiseReg = asRecord(parsedDoc.promise_registry);
  if (promiseReg) {
    for (const listKey of ['promises', 'beats', 'arrangements'] as const) {
      const arr = promiseReg[listKey];
      if (!Array.isArray(arr)) continue;
      for (let i = 0; i < arr.length; i += 1) {
        const item = asRecord(arr[i]);
        if (!item) continue;
        if (
          !allowAdult &&
          (isAdultMarkedRecord(item, input.cardSchema) ||
            referencesAdultScope(item, adultCtx.adultChapterIds, adultCtx.adultEpisodeIds))
        )
          continue;
        replaceYamlStringField(['promise_registry', listKey, i], item, 'title', 'promise_registry');
        replaceYamlStringField(
          ['promise_registry', listKey, i],
          item,
          'description',
          'promise_registry',
        );
        replaceYamlStringField(
          ['promise_registry', listKey, i],
          item,
          'summary',
          'promise_registry',
        );
        replaceYamlStringField(['promise_registry', listKey, i], item, 'note', 'promise_registry');
      }
    }
  }

  // 3d. Scene graph (`scene_graph.nodes`)
  const sceneGraph = asRecord(parsedDoc.scene_graph);
  if (sceneGraph && Array.isArray(sceneGraph.nodes)) {
    for (let i = 0; i < sceneGraph.nodes.length; i += 1) {
      const node = asRecord(sceneGraph.nodes[i]);
      if (!node) continue;
      if (
        !allowAdult &&
        (isAdultMarkedRecord(node, input.cardSchema) ||
          referencesAdultScope(node, adultCtx.adultChapterIds, adultCtx.adultEpisodeIds))
      )
        continue;
      replaceYamlStringField(['scene_graph', 'nodes', i], node, 'title', 'scene_graph');
      replaceYamlStringField(['scene_graph', 'nodes', i], node, 'summary', 'scene_graph');
    }
  }

  // 3e. Relationship graph (`relationship_graph.nodes` & `edges`)
  const relGraph = asRecord(parsedDoc.relationship_graph);
  if (relGraph) {
    const adultNodeIds = new Set<string>();
    if (Array.isArray(relGraph.nodes)) {
      for (let i = 0; i < relGraph.nodes.length; i += 1) {
        const node = asRecord(relGraph.nodes[i]);
        if (!node) continue;
        const nodeIsAdult =
          !allowAdult &&
          (isAdultMarkedRecord(node, input.cardSchema) ||
            (typeof node.assetCardId === 'string' && adultCardIds.has(node.assetCardId)));
        if (nodeIsAdult) {
          if (typeof node.id === 'string' && node.id) adultNodeIds.add(node.id);
          continue;
        }
        if (node.assetCardId === targetCard.id) {
          if ((node.locked === true || node.status === 'locked') && actor === 'agent_tool') {
            pushDiagnostic(blockerDetails, 'entity_rename.blocker.locked_graph_node', {
              nodeId: String(node.id ?? targetCard.id),
            });
          } else if (newName && node.label !== newName) {
            yamlDoc.setIn(['relationship_graph', 'nodes', i, 'label'], newName);
            countsMap['relationship_graph'] += 1;
          }
        }
      }
    }
    if (Array.isArray(relGraph.edges)) {
      for (let i = 0; i < relGraph.edges.length; i += 1) {
        const edge = asRecord(relGraph.edges[i]);
        if (!edge) continue;
        if (!allowAdult) {
          const endpoints = [
            edge.source,
            edge.target,
            edge.from,
            edge.to,
            edge.sourceCardId,
            edge.targetCardId,
          ].filter((v): v is string => typeof v === 'string');
          if (
            isAdultMarkedRecord(edge, input.cardSchema) ||
            endpoints.some((ep) => adultNodeIds.has(ep) || adultCardIds.has(ep))
          )
            continue;
        }
        replaceYamlStringField(
          ['relationship_graph', 'edges', i],
          edge,
          'label',
          'relationship_graph',
        );
      }
    }
  }

  const structuredTotal = Object.values(countsMap).reduce((sum, n) => sum + n, 0);
  if (structuredTotal > 0 && newName) {
    // Bump `meta.version` & touched `field_metadata.*.version` deterministically in preview
    // so downstream CAS conflict detection observes every renamed creative field; `updated_at`
    // timestamps are stamped at commit time.
    const existingMeta = asRecord(parsedDoc.meta);
    const currentVersion =
      typeof existingMeta?.version === 'number' && Number.isFinite(existingMeta.version)
        ? existingMeta.version
        : 0;
    yamlDoc.setIn(['meta', 'version'], currentVersion + 1);
    const touchedFieldKeys: string[] = [];
    if (
      (countsMap['asset_card_master'] ?? 0) > 0 ||
      (countsMap['asset_card_self_narrative'] ?? 0) > 0
    )
      touchedFieldKeys.push('asset_cards');
    if (touchedOutline) touchedFieldKeys.push('outline');
    if (touchedEpisodeOutlines) touchedFieldKeys.push('episode_outlines');
    if ((countsMap['promise_registry'] ?? 0) > 0) touchedFieldKeys.push('promise_registry');
    if ((countsMap['scene_graph'] ?? 0) > 0) touchedFieldKeys.push('scene_graph');
    if ((countsMap['relationship_graph'] ?? 0) > 0) touchedFieldKeys.push('relationship_graph');
    const validFieldSources = new Set(['user', 'agent', 'imported', 'sync']);
    const fallbackFieldSource = actor === 'agent_tool' ? 'agent' : 'user';
    const existingFieldMetadata = asRecord(parsedDoc.field_metadata);
    for (const fieldKey of touchedFieldKeys) {
      const existingEntry = asRecord(existingFieldMetadata?.[fieldKey]);
      const curFieldVersion =
        typeof existingEntry?.version === 'number' && Number.isFinite(existingEntry.version)
          ? existingEntry.version
          : 0;
      yamlDoc.setIn(['field_metadata', fieldKey, 'version'], curFieldVersion + 1);
      if (
        typeof existingEntry?.source !== 'string' ||
        !validFieldSources.has(existingEntry.source)
      ) {
        yamlDoc.setIn(['field_metadata', fieldKey, 'source'], fallbackFieldSource);
      }
      if (typeof existingEntry?.locked !== 'boolean') {
        yamlDoc.setIn(['field_metadata', fieldKey, 'locked'], false);
      }
      if (!Array.isArray(existingEntry?.dependsOn)) {
        yamlDoc.setIn(['field_metadata', fieldKey, 'dependsOn'], []);
      }
      if (typeof existingEntry?.stale !== 'boolean') {
        yamlDoc.setIn(['field_metadata', fieldKey, 'stale'], false);
      }
    }
    const nextYaml = (hasBom ? '\uFEFF' : '') + yamlDoc.toString();
    fileChanges.push({
      filePath: 'project.yaml',
      targetKind: 'project_yaml',
      beforeHash: sha256(rawYaml),
      afterHash: sha256(nextYaml),
      beforeContent: rawYaml,
      afterContent: nextYaml,
      replacementCount: structuredTotal,
    });
  }
  if (manualReview.length > 0)
    pushDiagnostic(warningDetails, 'entity_rename.warning.manual_review_items', {
      count: manualReview.length,
    });
  pushDiagnostic(warningDetails, 'entity_rename.warning.snapshots_keep_historical_name');

  const blockers = Array.from(new Set(blockerDetails.map((d) => d.code)));
  const warnings = Array.from(new Set(warningDetails.map((d) => d.code)));
  const sortedFileChanges = [...fileChanges].sort((a, b) => a.filePath.localeCompare(b.filePath));
  const baselineHash = buildBaselineHash({
    projectPath: input.projectPath,
    entityId: input.target.entityId,
    oldName,
    newName,
    blockers,
    fileChanges: sortedFileChanges,
  });

  return {
    projectPath: input.projectPath,
    entity: { entityId: input.target.entityId, kind: entityKind, oldName, locked: isLocked },
    newName,
    blockers,
    warnings,
    blockerDetails,
    warningDetails,
    chapterMatches,
    chapterReplacementCount,
    structuredCounts: Object.entries(countsMap)
      .filter(([, count]) => count > 0)
      .map(([label, count]) => ({ label, count })),
    manualReview,
    fileChanges: sortedFileChanges,
    baselineHash,
  };
}

/** Transactional cross-book entity rename with sandbox/permission/CAS/LIFO rollback & dual-track guards. */
export async function executeEntityRename(
  args: ExecuteEntityRenameArgs,
): Promise<ExecuteEntityRenameResult> {
  if (isShowcaseSandboxPath(args.projectPath, args.isShowcaseSandbox)) {
    throw new EntityRenameError(
      'showcase-sandbox-readonly',
      'entity-rename: showcase sandbox is readonly',
    );
  }
  if (!isAuthorizedExecutionMode(args.permissionMode)) {
    throw new EntityRenameError(
      'permission-denied',
      `entity-rename: requires execution or auto permission mode, got "${args.permissionMode ?? 'discussion'}"`,
    );
  }
  const storage = args.storage ?? createFsEntityRenameStorage(args.projectPath);
  const preview = await previewEntityRename({
    projectPath: args.projectPath,
    target: args.target,
    requestedName: args.newName,
    actor: args.actor,
    isShowcaseSandbox: args.isShowcaseSandbox,
    storage,
    allowAdult: args.allowAdult,
    cardSchema: args.cardSchema,
    isRestrictedPath: args.isRestrictedPath,
  });
  if (preview.blockers.length > 0)
    throw new EntityRenameError('preview-blockers', preview.blockers.join(', '));
  if (preview.baselineHash !== args.expectedBaselineHash) {
    throw new EntityRenameError(
      'baseline-drift',
      'entity-rename: project data changed since preview (baselineHash mismatch)',
    );
  }
  // Strict per-file CAS SHA-256 verification before touching any file on disk
  for (const change of preview.fileChanges) {
    const current = await storage.readText(change.filePath);
    const currentHash = current !== undefined ? sha256(current) : null;
    if (currentHash !== change.beforeHash) {
      throw new EntityRenameError(
        'cas-hash-mismatch',
        `entity-rename: CAS SHA-256 mismatch on "${change.filePath}" (expected ${change.beforeHash.slice(0, 12)}, got ${currentHash?.slice(0, 12) ?? 'missing'})`,
      );
    }
  }
  const label = `entity-rename:${preview.entity.oldName}->${preview.newName}`;
  const snapshotId = args.createSnapshot
    ? await args.createSnapshot({
        projectPath: args.projectPath,
        label,
        fileSnapshots: preview.fileChanges.map((f) => ({
          filePath: f.filePath,
          content: f.beforeContent,
          sha256: f.beforeHash,
        })),
      })
    : `snap_${randomUUID().slice(0, 12)}`;
  const commitTimeIso = new Date().toISOString();
  const committedChanges: EntityRenameFileChange[] = preview.fileChanges.map((change) => {
    if (change.targetKind !== 'project_yaml') return change;
    const hasBom = change.afterContent.startsWith('\uFEFF');
    const doc = yaml.parseDocument(hasBom ? change.afterContent.slice(1) : change.afterContent);
    const beforeParsed = asRecord(yaml.parse(change.beforeContent.replace(/^\uFEFF/, '')));
    const afterParsed = asRecord(doc.toJS());
    const beforeMeta = asRecord(beforeParsed?.meta);
    const afterMeta = asRecord(afterParsed?.meta);
    const beforeVer =
      typeof beforeMeta?.version === 'number' && Number.isFinite(beforeMeta.version)
        ? beforeMeta.version
        : 0;
    const afterVer =
      typeof afterMeta?.version === 'number' && Number.isFinite(afterMeta.version)
        ? afterMeta.version
        : 0;
    if (afterVer <= beforeVer) {
      doc.setIn(['meta', 'version'], beforeVer + 1);
    }
    doc.setIn(['meta', 'updated_at'], commitTimeIso);
    const beforeFieldMeta = asRecord(beforeParsed?.field_metadata);
    const afterFieldMeta = asRecord(afterParsed?.field_metadata);
    if (afterFieldMeta) {
      for (const [fieldKey, rawEntry] of Object.entries(afterFieldMeta)) {
        const afterEntry = asRecord(rawEntry);
        const beforeEntry = asRecord(beforeFieldMeta?.[fieldKey]);
        if (afterEntry && afterEntry.version !== beforeEntry?.version) {
          doc.setIn(['field_metadata', fieldKey, 'lastSyncedAt'], commitTimeIso);
        }
      }
    }
    const stamped = (hasBom ? '\uFEFF' : '') + doc.toString();
    return { ...change, afterContent: stamped, afterHash: sha256(stamped) };
  });
  const written: EntityRenameFileChange[] = [];
  let currentChange: EntityRenameFileChange | undefined;
  try {
    for (const change of committedChanges) {
      currentChange = change;
      await storage.writeText(change.filePath, change.afterContent);
      written.push(change);
      currentChange = undefined;
    }
  } catch (err) {
    const rollbackTargets: EntityRenameFileChange[] = [
      ...(currentChange ? [currentChange] : []),
      ...[...written].reverse(),
    ];
    const rollbackFailed: string[] = [];
    for (const target of rollbackTargets) {
      try {
        await storage.writeText(target.filePath, target.beforeContent);
      } catch {
        rollbackFailed.push(target.filePath);
      }
    }
    const failNote =
      rollbackFailed.length > 0 ? `; rollbackFailed=[${rollbackFailed.join(', ')}]` : '';
    throw new EntityRenameError(
      'transaction-rolled-back',
      `entity-rename: write failed mid-batch, attempted rollback of ${rollbackTargets.length} file(s)${failNote}: ${err instanceof Error ? err.message : String(err)}`,
      rollbackFailed,
    );
  }
  const structuredReplacements = preview.structuredCounts.reduce(
    (sum, item) => sum + item.count,
    0,
  );
  const touchesAdultContent = args.allowAdult === true;
  const undoPatch: EntityRenameUndoPatch = {
    patchId: `rename_undo_${randomUUID().slice(0, 12)}`,
    label: `${label}:${snapshotId}`,
    snapshotId,
    projectPath: args.projectPath,
    entityId: preview.entity.entityId,
    oldName: preview.entity.oldName,
    newName: preview.newName,
    createdAt: Date.now(),
    fileChanges: committedChanges,
    ...(touchesAdultContent ? { requiresAdultTrack: true } : {}),
  };
  return {
    ok: true,
    snapshotId,
    changedFiles: preview.fileChanges.length,
    chapterReplacements: preview.chapterReplacementCount,
    structuredReplacements,
    undoPatch,
  };
}

/** One-click CAS-safe LIFO undo for a previously committed `EntityRenameUndoPatch`. */
export async function undoEntityRename(
  input: {
    readonly patch: EntityRenameUndoPatch;
    readonly permissionMode?: SessionPermissionMode;
    readonly isShowcaseSandbox?: boolean;
    readonly storage?: EntityRenameStorage;
  } & EntityRenameTrackGuardOptions,
): Promise<UndoEntityRenameResult> {
  if (isShowcaseSandboxPath(input.patch.projectPath, input.isShowcaseSandbox)) {
    throw new EntityRenameError(
      'showcase-sandbox-readonly',
      'entity-rename: showcase sandbox is readonly',
    );
  }
  if (!isAuthorizedExecutionMode(input.permissionMode)) {
    throw new EntityRenameError(
      'permission-denied',
      `entity-rename: undo requires execution or auto permission mode, got "${input.permissionMode ?? 'discussion'}"`,
    );
  }
  const storage = input.storage ?? createFsEntityRenameStorage(input.patch.projectPath);
  if (input.allowAdult === false) {
    const blockedMsg =
      'entity-rename: rating-track-blocked (undo blocked on non-adult rating track)';
    if (input.patch.requiresAdultTrack === true)
      throw new EntityRenameError('rating-track-blocked', blockedMsg);
    const rootYaml = await storage.readText('project.yaml');
    const cardsShardYaml = isShardedProjectYamlText(rootYaml)
      ? await storage.readText(CANON_SHARD_FILES.cards)
      : undefined;
    if (
      hasAdultAssetCardInYaml(rootYaml, input.patch.entityId, input.cardSchema) ||
      hasAdultAssetCardInYaml(cardsShardYaml, input.patch.entityId, input.cardSchema)
    ) {
      throw new EntityRenameError('rating-track-blocked', blockedMsg);
    }
    for (const change of input.patch.fileChanges) {
      if (change.targetKind === 'project_yaml') {
        if (
          hasAdultAssetCardInYaml(change.beforeContent, input.patch.entityId, input.cardSchema) ||
          hasAdultAssetCardInYaml(change.afterContent, input.patch.entityId, input.cardSchema)
        ) {
          throw new EntityRenameError('rating-track-blocked', blockedMsg);
        }
        continue;
      }
      if (
        isRestrictedMarkdownFile(
          change.filePath,
          change.beforeContent,
          input.isRestrictedPath,
          input.cardSchema,
        ) ||
        isRestrictedMarkdownFile(
          change.filePath,
          change.afterContent,
          input.isRestrictedPath,
          input.cardSchema,
        )
      ) {
        throw new EntityRenameError('rating-track-blocked', blockedMsg);
      }
    }
  }
  const orderedChanges = [...input.patch.fileChanges].reverse();
  const restoredFiles: string[] = [];
  const skippedFiles: UndoEntityRenameResult['skippedFiles'][number][] = [];
  const failedFiles: UndoEntityRenameResult['failedFiles'][number][] = [];
  for (const change of orderedChanges) {
    const current = await storage.readText(change.filePath);
    if (current === undefined) {
      skippedFiles.push({
        filePath: change.filePath,
        reason: 'missing-file',
        expectedAfterHash: change.afterHash,
        actualHash: null,
      });
      continue;
    }
    const currentHash = sha256(current);
    if (currentHash !== change.afterHash) {
      skippedFiles.push({
        filePath: change.filePath,
        reason: 'modified-after-rename',
        expectedAfterHash: change.afterHash,
        actualHash: currentHash,
      });
    }
  }
  if (skippedFiles.length > 0)
    return { ok: false, restoredFiles: [], skippedFiles, failedFiles: [] };
  const written: EntityRenameFileChange[] = [];
  for (const change of orderedChanges) {
    try {
      await storage.writeText(change.filePath, change.beforeContent);
      written.push(change);
      restoredFiles.push(change.filePath);
    } catch (err) {
      failedFiles.push({
        filePath: change.filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      for (const prev of [...written].reverse()) {
        try {
          await storage.writeText(prev.filePath, prev.afterContent);
        } catch {
          /* best-effort rollback */
        }
      }
      return { ok: false, restoredFiles: [], skippedFiles: [], failedFiles };
    }
  }
  return { ok: true, restoredFiles, skippedFiles: [], failedFiles: [] };
}
