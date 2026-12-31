import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  cardSchemaSpecSchema,
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  normalizeChapterIdParam,
  shouldExcludeChapterFromTrack,
  type CardSchemaSpec,
  type EntityRenameFileChangeDto,
} from '@closure/shared-contracts';
import { isShowcaseSandboxPath, stripStructuredRestrictedBlocks } from '@closure/desktop-agent';
import { parseSettingMd, resolveSettingMdRatingScope } from '@closure/storage-engine/db/settingMd';
import { isCanonShardFilePath } from '@closure/storage-engine/sync/projectCanonShards';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  buildProjectChapterTrackMap,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterDocument,
  hasRestrictedFrontmatterFileSync,
  isProjectFileAdultRestricted,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { invalidateParsedProjectDocumentCache } from '../sync';
import type { ResolvedSecurityScope } from '@closure/shell-core/security/securityAndScopeMiddleware';
import { resolveSafeRelativeTarget } from './cocreationKernelRuntimeHelpers';

const RESTRICTED_RENAME_PATH_RE = /(?:^|\/)(?:r18|adult|adult_only|nsfw)(?:\/|$)/i;

/** Extract normalized chapterId from a relative path like `chapters/<id>.md` (rejects traversal). */
export function extractChapterIdFromRelativePath(relPath?: string | null): string | undefined {
  if (typeof relPath !== 'string') return undefined;
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('\0') || clean.split('/').includes('..')) return undefined;
  const match = /^chapters\/(.+)\.md$/i.exec(clean);
  if (!match?.[1]) return undefined;
  const leaf = match[1].split('/').pop()?.trim();
  return leaf ? normalizeChapterIdParam(leaf) : undefined;
}

export function readCardSchemaSafeSync(projectPath: string): CardSchemaSpec | null {
  try {
    if (!projectPath || !projectPath.trim()) return null;
    const schemaPath = path.resolve(projectPath, CARD_SCHEMA_RELATIVE_PATH);
    assertWithinProject(projectPath, schemaPath);
    if (!existsSync(schemaPath)) return null;
    const raw = readFileSync(schemaPath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = cardSchemaSpecSchema.safeParse(yaml.parse(raw) ?? {});
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function sanitizeRenameFileChangesForTrack(
  fileChanges: readonly EntityRenameFileChangeDto[],
  allowAdult: boolean,
): readonly EntityRenameFileChangeDto[] {
  if (allowAdult) return fileChanges;
  return fileChanges.map((fc) =>
    fc.targetKind === 'project_yaml'
      ? { ...fc, beforeContent: '', afterContent: '' }
      : {
          ...fc,
          beforeContent: stripStructuredRestrictedBlocks(fc.beforeContent, {
            stripAuthorOnly: false,
            stripAdultOnly: true,
          }),
          afterContent: stripStructuredRestrictedBlocks(fc.afterContent, {
            stripAuthorOnly: false,
            stripAdultOnly: true,
          }),
        },
  );
}

export function resolveEffectiveScopeTrack(
  projectPath: string,
  scope?: ResolvedSecurityScope,
): {
  allowAdult: boolean;
  track: ReturnType<typeof resolveProjectEffectiveRatingTrack>['track'];
} {
  if (isShowcaseSandboxPath(projectPath)) {
    return { allowAdult: false, track: 'all_ages' };
  }
  if (scope) {
    return {
      allowAdult: doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track),
      track: scope.ratingTrack.track,
    };
  }
  const decision = resolveProjectEffectiveRatingTrack(projectPath);
  return { allowAdult: decision.allowAdult, track: decision.track };
}

export async function assertMutationAllowedForTrack(input: {
  readonly projectPath: string;
  readonly relPath: string;
  readonly incomingContent: string | undefined;
  readonly scope: ResolvedSecurityScope | undefined;
  readonly operationName: string;
  readonly assertWritablePath: (targetPath: string) => void;
  readonly allowProjectYaml?: boolean;
}): Promise<void> {
  const {
    projectPath,
    relPath,
    incomingContent,
    scope,
    operationName,
    assertWritablePath,
    allowProjectYaml,
  } = input;
  const { allowAdult, track } = resolveEffectiveScopeTrack(projectPath, scope);
  if (allowAdult) return;

  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const lowerRel = cleanRel.toLowerCase();

  if ((lowerRel === 'project.yaml' || isCanonShardFilePath(lowerRel)) && allowProjectYaml) {
    // Allow public-track undo of project.yaml or canon/*.yaml only when adult-only records are untouched.
    const absYaml = path.resolve(projectPath, cleanRel);
    let diskRaw: string | undefined;
    try {
      diskRaw = await readFile(absYaml, 'utf8');
    } catch {
      diskRaw = undefined;
    }
    const extractAdultDigest = (raw: string | undefined): string => {
      if (!raw) return '';
      try {
        const parsed = yaml.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object') return raw;
        const adultOpts = { stripAuthorOnly: false, stripAdultOnly: true } as const;
        const adultNodes: unknown[] = [];
        const collect = (val: unknown, depth = 0): void => {
          if (depth > 8 || val === null || val === undefined) return;
          if (Array.isArray(val)) {
            for (const item of val) {
              if (
                item &&
                typeof item === 'object' &&
                !Array.isArray(item) &&
                isRestrictedJsonRecord(item as Record<string, unknown>, adultOpts)
              ) {
                adultNodes.push(item);
              } else {
                collect(item, depth + 1);
              }
            }
          } else if (typeof val === 'object') {
            const rec = val as Record<string, unknown>;
            if (isRestrictedJsonRecord(rec, adultOpts)) {
              adultNodes.push(rec);
              return;
            }
            for (const v of Object.values(rec)) collect(v, depth + 1);
          }
        };
        collect(parsed);
        return JSON.stringify(adultNodes);
      } catch {
        return raw;
      }
    };
    if (extractAdultDigest(diskRaw) !== extractAdultDigest(incomingContent)) {
      throw new Error(
        `${operationName}: rating-track-blocked (cannot modify adult_only ${cleanRel} entries under "${track}")`,
      );
    }
    return;
  }

  if (isRestrictedAdultRelativePath(cleanRel) || RESTRICTED_RENAME_PATH_RE.test(lowerRel)) {
    throw new Error(
      `${operationName}: rating-track-blocked (cannot mutate restricted target "${cleanRel}" under "${track}")`,
    );
  }

  const destChapterId = extractChapterIdFromRelativePath(cleanRel);
  if (destChapterId) {
    const destMeta = readProjectChapterTrackMetadata(projectPath, destChapterId);
    const destTrackDecision = resolveProjectEffectiveRatingTrack(projectPath, {
      targetChapterId: destChapterId,
    });
    if (destTrackDecision.allowAdult || shouldExcludeChapterFromTrack(destMeta, track)) {
      throw new Error(
        `${operationName}: rating-track-blocked (cannot mutate adult chapter "${destChapterId}" under "${track}")`,
      );
    }
  }

  const absTarget = resolveSafeRelativeTarget(projectPath, cleanRel, assertWritablePath, {
    allowProtectedCore:
      (lowerRel === 'project.yaml' || isCanonShardFilePath(lowerRel)) && allowProjectYaml === true,
  });
  if (
    existsSync(absTarget) &&
    hasRestrictedFrontmatterFileSync(absTarget, { stripAuthorOnly: false, stripAdultOnly: true })
  ) {
    throw new Error(
      `${operationName}: rating-track-blocked (cannot mutate adult-frontmatter target "${cleanRel}" under "${track}")`,
    );
  }

  if (!destChapterId) {
    const projectRoot = existsSync(projectPath)
      ? realpathSync.native(path.resolve(projectPath))
      : path.resolve(projectPath);
    const resolvedTarget = existsSync(absTarget) ? realpathSync.native(absTarget) : absTarget;
    const [{ getDb, isDbOpen }, { getProject, listProjects }] = await Promise.all([
      import('@closure/storage-engine/db'),
      import('@closure/storage-engine/db/projectRepository'),
    ]);
    const dbDeps = isDbOpen() ? { getDb, getProject, listProjects } : undefined;
    if (
      isProjectFileAdultRestricted({
        projectDir: projectPath,
        projectRoot,
        fullPath: absTarget,
        resolvedPath: resolvedTarget,
        getAdultMaterialKeys: () =>
          dbDeps ? collectProjectAdultMaterialRelKeys(projectPath, projectRoot, dbDeps) : new Set(),
        getAdultVisualKeys: () =>
          dbDeps
            ? collectProjectAdultVisualAssetRelKeys(projectPath, projectRoot, dbDeps)
            : new Set(),
        shouldCheckDb: Boolean(dbDeps),
      })
    ) {
      throw new Error(
        `${operationName}: rating-track-blocked (cannot mutate restricted target "${cleanRel}" under "${track}")`,
      );
    }
  }

  if (incomingContent !== undefined) {
    if (
      hasRestrictedFrontmatterDocument(incomingContent, {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      }) ||
      hasAdultRestrictedTextContent(incomingContent) ||
      detectConservativeRatingScope({ filePath: cleanRel, text: incomingContent }) === 'adult_only'
    ) {
      throw new Error(
        `${operationName}: rating-track-blocked (cannot write adult content to "${cleanRel}" under "${track}")`,
      );
    }
  }
}

export function createEntityRenameTrackGuard(
  projectPath: string,
  scope: ResolvedSecurityScope,
): {
  readonly allowAdult: boolean;
  readonly cardSchema: CardSchemaSpec | null;
  readonly isRestrictedPath?: (relPath: string, content?: string) => boolean;
} {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
  const cardSchema = readCardSchemaSafeSync(projectPath);
  if (allowAdult) return { allowAdult: true, cardSchema };
  const chapterTrackMap = buildProjectChapterTrackMap(projectPath);
  const isRestrictedPath = (relPath: string, content?: string): boolean => {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const lower = norm.toLowerCase();
    if (RESTRICTED_RENAME_PATH_RE.test(lower)) return true;
    if (lower.startsWith('chapters/') && lower.endsWith('.md')) {
      const chId = extractChapterIdFromRelativePath(norm);
      if (chId && shouldExcludeChapterFromTrack(chapterTrackMap.get(chId), scope.ratingTrack.track))
        return true;
    }
    if (lower.startsWith('settings/') && lower.endsWith('.md')) {
      if (lower.startsWith('settings/r18/')) return true;
      if (content !== undefined) {
        const parsed = parseSettingMd(content);
        if (resolveSettingMdRatingScope(parsed.frontmatter, parsed.body, norm) === 'adult_only')
          return true;
      }
    }
    return false;
  };
  return { allowAdult: false, cardSchema, isRestrictedPath };
}

export function notifyProjectFilesMutated(
  projectPath: string,
  affectedPaths: readonly string[],
): void {
  try {
    invalidateParsedProjectDocumentCache(projectPath);
  } catch {
    /* Best-effort cache invalidation. */
  }
  const normalized = Array.from(
    new Set(
      affectedPaths.map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '').trim()).filter(Boolean),
    ),
  );
  if (normalized.length === 0) return;
  const emit = (event: Parameters<typeof notifyUI>[0]) => {
    try {
      notifyUI(event);
    } catch {
      /* Headless tests. */
    }
  };
  if (
    normalized.some(
      (p) => p.toLowerCase() === 'project.yaml' || isCanonShardFilePath(p.toLowerCase()),
    )
  )
    emit({ type: 'outline:changed', projectPath });
  const chapterIds = new Set<string>();
  for (const rel of normalized) {
    const m = /^chapters\/(.+)\.md$/i.exec(rel);
    if (m?.[1]) chapterIds.add(m[1]);
  }
  for (const chapterId of chapterIds) emit({ type: 'chapter:changed', projectPath, chapterId });
  emit({ type: 'file:changed', projectPath, path: normalized[0]!, paths: normalized });
}

export function triggerSettingAndCardReindexBestEffort(
  projectPath: string,
  mutatedPaths: readonly string[],
): void {
  const normalized = mutatedPaths.map((p) =>
    p.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase(),
  );
  if (normalized.some((p) => p === 'project.yaml' || p === 'canon/cards.yaml')) {
    void import('../db/assetCardsIndexer')
      .then((m) => m.reindexAssetCards(projectPath))
      .catch(() => undefined);
  }
  if (normalized.some((p) => p.startsWith('settings/') && p.endsWith('.md'))) {
    void import('../db/settingMdIndexer')
      .then((m) => m.reindexAllSettingMd(projectPath))
      .catch(() => undefined);
  }
}
