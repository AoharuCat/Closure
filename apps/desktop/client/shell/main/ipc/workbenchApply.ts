import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  creativeFieldKeySchema,
  locateSelection,
  normalizeChapterIdParam,
  projectDocumentSchema,
  shouldExcludeChapterFromTrack,
  type CreativeFieldKey,
} from '@closure/shared-contracts';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertStrictlyInside,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getDb } from '@closure/storage-engine/db';
import { getProject, listProjects } from '@closure/storage-engine/db/projectRepository';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterDocument,
  isProjectFileAdultRestricted,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { scheduleBestEffortSdkNwmPostWriteRefresh } from '../graphRag/applicationProduction';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationSchema,
  nativeSettingFileMutation,
  readNativeChapterProjectDocumentWithSha,
} from '../runtime/nativeChapterSourceReceipt';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { effectApplied } from './toolHandlers/effectEvidence';
import { preflightAndApplyFieldPatches } from './toolHandlers/nativeCreativeFieldApply';
import type { ToolHandler, ToolHandlerContext, ToolExecuteResponse } from './toolHandlers/types';
import { chapterWriteHandler } from './toolHandlers/chapterHandlers';

const DESCRIPTION_ONLY = new Set(['outline_update', 'genre_contract_update', 'rewrite_passage']);
export const usesWorkbenchDescription = (id: string): boolean => DESCRIPTION_ONLY.has(id);

const DANGEROUS_EXT_RE =
  /\.(?:bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|lnk|exe|msi|scr|com|pif|reg|dll)$/i;
const FORBIDDEN_REWRITE_SEGMENTS = new Set(['.git', '.closure', '.orison']);
const FORBIDDEN_REWRITE_EXACT_REL = new Set([
  'project.yaml',
  'settings/writing-rules.json',
  'settings/chapter-rule-overrides.json',
  'atlas.json',
]);
const ALLOWED_CONTROLLED_CREATIVE_DOC_RE =
  /^(?:chapters\/[^/]+\.md|settings\/[^/]+\.md|(?:research|materials|references|notes|drafts|inbox)\/.+\.(?:md|txt))$/i;

function resolveRealPathWithAncestors(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (typeof realpathSync !== 'function') return abs;
  try {
    return realpathSync(abs);
  } catch {
    const suffix: string[] = [];
    let current = abs;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return abs;
      suffix.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = realpathSync(current);
        return path.join(realAncestor, ...suffix);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function assertAllowedRewriteRelPath(relPosix: string): void {
  if (
    !relPosix ||
    relPosix === '.' ||
    relPosix.startsWith('../') ||
    relPosix === '..' ||
    path.isAbsolute(relPosix)
  ) {
    throw new Error('workbench-rewrite-target-outside-project');
  }
  const lowerRel = relPosix.toLowerCase();
  const segments = lowerRel.split('/').filter(Boolean);
  if (
    FORBIDDEN_REWRITE_EXACT_REL.has(lowerRel) ||
    segments.some((seg) => FORBIDDEN_REWRITE_SEGMENTS.has(seg)) ||
    segments[segments.length - 1] === 'atlas.json' ||
    DANGEROUS_EXT_RE.test(lowerRel) ||
    !ALLOWED_CONTROLLED_CREATIVE_DOC_RE.test(relPosix)
  ) {
    throw new Error(`workbench-rewrite-target-forbidden:${relPosix}`);
  }
}

interface PassageResolveCandidate {
  from: number;
  to: number;
  excerpt: string;
}

function normalizeForPassageMatch(raw: string): {
  normalized: string;
  hasBom: boolean;
  eol: '\r\n' | '\n';
} {
  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const eol: '\r\n' | '\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n';
  return {
    normalized: withoutBom.replace(/\r\n/g, '\n'),
    hasBom,
    eol,
  };
}

function restorePassageFileStyle(normalized: string, hasBom: boolean, eol: '\r\n' | '\n'): string {
  const withEol = eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized;
  return hasBom ? `\ufeff${withEol}` : withEol;
}

function buildPassageExcerpt(content: string, from: number, to: number, contextChars = 24): string {
  const start = Math.max(0, from - contextChars);
  const end = Math.min(content.length, to + contextChars);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < content.length ? '…' : '';
  const snippet = content.slice(start, end).replace(/\s+/g, ' ').trim();
  const maxLen = 140;
  const trimmed = snippet.length > maxLen ? `${snippet.slice(0, maxLen)}…` : snippet;
  return `${prefix}${trimmed}${suffix}`;
}

function diceBigramSimilarity(a: string, b: string): number {
  const cleanA = a.replace(/\s+/g, '');
  const cleanB = b.replace(/\s+/g, '');
  if (!cleanA || !cleanB) return 0;
  if (cleanA === cleanB) return 1;
  if (cleanA.length < 2 || cleanB.length < 2) {
    return cleanA.includes(cleanB) || cleanB.includes(cleanA) ? 0.5 : 0;
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < cleanA.length - 1; i++) {
    const bg = cleanA.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < cleanB.length - 1; i++) {
    const bg = cleanB.slice(i, i + 2);
    const n = counts.get(bg) ?? 0;
    if (n > 0) {
      overlap++;
      counts.set(bg, n - 1);
    }
  }
  return (2 * overlap) / (cleanA.length - 1 + cleanB.length - 1);
}

function collectExactPassageCandidates(
  content: string,
  quote: string,
  maxCandidates = 10,
): PassageResolveCandidate[] {
  const candidates: PassageResolveCandidate[] = [];
  let cursor = 0;
  while (cursor <= content.length && candidates.length < maxCandidates) {
    const idx = content.indexOf(quote, cursor);
    if (idx < 0) break;
    const to = idx + quote.length;
    candidates.push({ from: idx, to, excerpt: buildPassageExcerpt(content, idx, to) });
    cursor = idx + Math.max(1, quote.length);
  }
  return candidates;
}

function collectFuzzyPassageCandidates(
  content: string,
  quote: string,
  maxCandidates = 3,
): PassageResolveCandidate[] {
  const paragraphs: Array<{ from: number; to: number; text: string }> = [];
  const re = /\n{2,}|\n/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  const pushPara = (from: number, to: number) => {
    const text = content.slice(from, to);
    if (text.trim().length > 0) paragraphs.push({ from, to, text });
  };
  while ((match = re.exec(content)) !== null) {
    pushPara(cursor, match.index);
    cursor = match.index + match[0].length;
  }
  pushPara(cursor, content.length);

  return paragraphs
    .map((p) => ({ p, score: diceBigramSimilarity(p.text, quote) }))
    .filter((entry) => entry.score > 0.2)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxCandidates)
    .map(({ p }) => ({
      from: p.from,
      to: p.to,
      excerpt: buildPassageExcerpt(content, p.from, p.to, 0),
    }));
}

function resolveRewriteTarget(
  projectDir: string,
  params: Record<string, unknown>,
): {
  file: string;
  chapterId?: string;
  settingId?: string;
  relFilePath: string;
} {
  const resolvedProject = path.resolve(projectDir);
  const rawChapterId =
    typeof params.chapterId === 'string' ? normalizeChapterIdParam(params.chapterId) : '';
  if (rawChapterId) {
    if (/[\\/]|\.\.|\0/.test(rawChapterId)) {
      throw new Error(`workbench-rewrite-chapter-id-invalid:${rawChapterId}`);
    }
    const chaptersDir = path.resolve(resolvedProject, 'chapters');
    const file = path.resolve(chaptersDir, `${rawChapterId}.md`);
    assertWithinProject(resolvedProject, file);
    assertStrictlyInside(chaptersDir, file);
    assertWritableSafePath(file);
    const realChaptersDir = resolveRealPathWithAncestors(chaptersDir);
    const realFile = resolveRealPathWithAncestors(file);
    assertStrictlyInside(realChaptersDir, realFile);
    assertWritableSafePath(realFile);
    return { file, chapterId: rawChapterId, relFilePath: `chapters/${rawChapterId}.md` };
  }

  const rawFilePath = typeof params.filePath === 'string' ? params.filePath.trim() : '';
  if (!rawFilePath) {
    throw new Error('workbench-rewrite-target-required');
  }

  const candidate =
    path.isAbsolute(rawFilePath) &&
    path.resolve(rawFilePath).toLowerCase().startsWith(resolvedProject.toLowerCase())
      ? path.resolve(rawFilePath)
      : path.resolve(resolvedProject, rawFilePath.replace(/^[/\\]+/, ''));
  assertWithinProject(resolvedProject, candidate);
  assertStrictlyInside(resolvedProject, candidate);
  assertWritableSafePath(candidate);

  const relPosix = path.relative(resolvedProject, candidate).replace(/\\/g, '/');
  assertAllowedRewriteRelPath(relPosix);

  const realProject = resolveRealPathWithAncestors(resolvedProject);
  const realCandidate = resolveRealPathWithAncestors(candidate);
  assertWithinProject(realProject, realCandidate);
  assertStrictlyInside(realProject, realCandidate);
  assertWritableSafePath(realCandidate);
  const realRelPosix = path.relative(realProject, realCandidate).replace(/\\/g, '/');
  assertAllowedRewriteRelPath(realRelPosix);

  const chapterMatch = /^chapters\/([^/]+)\.md$/i.exec(realRelPosix);
  if (chapterMatch?.[1]) {
    const chaptersDir = path.resolve(resolvedProject, 'chapters');
    assertStrictlyInside(chaptersDir, candidate);
    return { file: candidate, chapterId: chapterMatch[1], relFilePath: realRelPosix };
  }
  const settingMatch = /^settings\/([^/]+)\.md$/i.exec(realRelPosix);
  if (settingMatch?.[1]) {
    return { file: candidate, settingId: settingMatch[1], relFilePath: realRelPosix };
  }
  return { file: candidate, relFilePath: realRelPosix };
}

function assertRewriteTargetAllowedForTrack(
  projectDir: string,
  target: ReturnType<typeof resolveRewriteTarget>,
  readContext?: ToolHandlerContext['readContext'],
) {
  const ratingTrack = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
  if (ratingTrack.allowAdult) return ratingTrack;
  if (target.chapterId) {
    const chapterMeta = readProjectChapterTrackMetadata(projectDir, target.chapterId);
    if (
      shouldExcludeChapterFromTrack(chapterMeta, ratingTrack.track) ||
      isRestrictedAdultRelativePath(target.relFilePath)
    ) {
      throw new Error(`dual-track-adult-write-denied:${target.relFilePath}`);
    }
    return ratingTrack;
  }
  const projectRoot = resolveRealPathWithAncestors(projectDir);
  const resolvedPath = resolveRealPathWithAncestors(target.file);
  let matKeys: ReadonlySet<string> | undefined;
  let visKeys: ReadonlySet<string> | undefined;
  const deps = { getDb, getProject, listProjects };
  const restricted = isProjectFileAdultRestricted({
    projectDir,
    projectRoot,
    fullPath: target.file,
    resolvedPath,
    getAdultMaterialKeys: () =>
      (matKeys ??= collectProjectAdultMaterialRelKeys(projectDir, projectRoot, deps)),
    getAdultVisualKeys: () =>
      (visKeys ??= collectProjectAdultVisualAssetRelKeys(projectDir, projectRoot, deps)),
  });
  if (restricted) {
    throw new Error(`dual-track-adult-write-denied:${target.relFilePath}`);
  }
  return ratingTrack;
}

/** Internal change descriptions are recomputed under the one existing lock, never shown as approvals. */
export async function applyWorkbenchDescription(
  toolId: string,
  ctx: ToolHandlerContext,
  handler: ToolHandler,
): Promise<ToolExecuteResponse> {
  return withProjectLock(ctx.projectDir, async () => {
    const native = await assertNativeChapterSourceCurrent(ctx.projectDir);
    if (!native || native.toolId !== toolId)
      throw new Error('workbench-source-effect-port-unavailable');
    if (toolId === 'rewrite_passage') {
      const target = resolveRewriteTarget(ctx.projectDir, ctx.params);
      const ratingTrack = assertRewriteTargetAllowedForTrack(
        ctx.projectDir,
        target,
        ctx.readContext,
      );
      const rawCurrent = readFileSync(target.file, 'utf8');
      if (
        !ratingTrack.allowAdult &&
        hasRestrictedFrontmatterDocument(rawCurrent, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        })
      ) {
        throw new Error(`dual-track-adult-write-denied:${target.relFilePath}`);
      }
      const rawQuote = ctx.params.originalText;
      const rawReplacement = ctx.params.replacement;
      if (typeof rawQuote !== 'string' || !rawQuote || typeof rawReplacement !== 'string') {
        throw new Error('workbench-rewrite-input-invalid');
      }
      const { normalized: current, hasBom, eol } = normalizeForPassageMatch(rawCurrent);
      const quote = rawQuote.replace(/\r\n/g, '\n');
      const replacement = rawReplacement.replace(/\r\n/g, '\n');

      const offset = current.indexOf(quote);
      if (offset >= 0 && offset !== current.lastIndexOf(quote)) {
        const candidates = collectExactPassageCandidates(current, quote);
        return {
          title: 'rewrite_passage',
          output: `选段改写未自动落盘：原文中命中 ${candidates.length} 处相同片段（存在歧义），已返回候选位置供作者确认。`,
          metadata: {
            type: 'passage',
            applied: false,
            reason: 'ambiguous',
            candidates,
            ...(target.chapterId ? { chapterId: target.chapterId } : {}),
            filePath: target.relFilePath,
            originalText: rawQuote,
            replacement: rawReplacement,
          },
        };
      }

      const located = locateSelection(current, {
        quote,
        prefix: '',
        suffix: '',
        rangeHint: { from: Math.max(0, offset), to: Math.max(0, offset) + quote.length },
      });
      if (located.status !== 'unique') {
        const reason = located.status === 'ambiguous' ? 'ambiguous' : 'not-found';
        const candidates =
          reason === 'ambiguous'
            ? collectExactPassageCandidates(current, quote)
            : collectFuzzyPassageCandidates(current, quote);
        return {
          title: 'rewrite_passage',
          output:
            reason === 'ambiguous'
              ? `选段改写未自动落盘：原文存在多处候选匹配（${candidates.length} 处），请作者确认具体替换位置。`
              : '选段改写未自动落盘：未在当前文本中精确找到目标选段，已返回近似候选位置供作者确认。',
          metadata: {
            type: 'passage',
            applied: false,
            reason,
            candidates,
            ...(target.chapterId ? { chapterId: target.chapterId } : {}),
            filePath: target.relFilePath,
            originalText: rawQuote,
            replacement: rawReplacement,
          },
        };
      }

      const splicedNormalized =
        current.slice(0, located.from) + replacement + current.slice(located.to);
      const updatedContent = restorePassageFileStyle(splicedNormalized, hasBom, eol);
      if (
        !ratingTrack.allowAdult &&
        (hasRestrictedFrontmatterDocument(updatedContent, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        }) ||
          hasAdultRestrictedTextContent(replacement) ||
          hasAdultRestrictedTextContent(updatedContent))
      ) {
        throw new Error(`dual-track-adult-write-denied:${target.relFilePath}`);
      }

      if (target.chapterId) {
        return chapterWriteHandler({
          ...ctx,
          params: { chapterId: target.chapterId, content: updatedContent },
        });
      }

      const [{ atomicWriteFileSync }, { snapshotToLocalHistory }, { notifyUI }] = await Promise.all(
        [
          import('@closure/shared-contracts/fs/atomicWrite'),
          import('@closure/storage-engine/fs/localHistory'),
          import('@closure/shell-core/core/toolNotify'),
        ],
      );
      const shouldRecordSettingMutation =
        Boolean(target.settingId) && typeof native.recordSourceMutation === 'function';
      const beforeSettingState = shouldRecordSettingMutation
        ? readNativeConsumedFile(target.file, ctx.projectDir)
        : undefined;
      native.markEffectStarted?.();
      snapshotToLocalHistory(ctx.projectDir, target.file, updatedContent);
      try {
        const { registerSelfWrite } = await import('../fs/projectWatcher');
        registerSelfWrite(target.file);
      } catch {
        // Best-effort watcher self-write suppression (e.g. headless/mocked fs tests).
      }
      atomicWriteFileSync(target.file, updatedContent, 'utf-8');

      let mutation: ReturnType<typeof nativeChapterSourceMutationSchema.parse> | undefined;
      if (shouldRecordSettingMutation && target.settingId && beforeSettingState) {
        const afterSettingState = readNativeConsumedFile(target.file, ctx.projectDir);
        mutation = nativeSettingFileMutation(
          target.settingId,
          target.relFilePath,
          beforeSettingState.source,
          afterSettingState.source,
        );
        await native.recordSourceMutation(mutation);
      }

      let indexed: boolean | undefined;
      if (target.settingId) {
        try {
          const { reindexSettingMd } = await import('../db/settingMdIndexer');
          indexed = await reindexSettingMd(ctx.projectDir, target.file);
        } catch {
          indexed = false;
        }
        try {
          const { publishDerivedSourceFileBestEffort } = await import('./projectFileIpc');
          await publishDerivedSourceFileBestEffort(ctx.projectDir, target.file, updatedContent);
        } catch {
          // Best-effort derived index bus publication; never blocks passage rewrites.
        }
        try {
          scheduleBestEffortSdkNwmPostWriteRefresh({
            projectPath: ctx.projectDir,
            reason: 'rewrite_passage:setting',
          });
        } catch {
          // best-effort
        }
      } else if (/^(?:materials|research|references)\//i.test(target.relFilePath)) {
        try {
          const { publishDerivedSourceFileBestEffort } = await import('./projectFileIpc');
          await publishDerivedSourceFileBestEffort(ctx.projectDir, target.file, updatedContent);
        } catch {
          // Best-effort derived index bus publication.
        }
        if (/^materials\//i.test(target.relFilePath)) {
          try {
            const relInMaterials = target.relFilePath.replace(/^materials\//i, '');
            const { registerMaterial } = await import('../db/materialIndexer');
            await registerMaterial(
              { scope: 'project', projectDir: ctx.projectDir },
              relInMaterials,
            );
          } catch {
            // Best-effort material reindex.
          }
        }
      }

      notifyUI({ type: 'file:changed', projectPath: ctx.projectDir, path: target.relFilePath });
      return {
        title: 'rewrite_passage',
        output: `已更新 ${target.relFilePath} 中的目标选段（替换为约 ${replacement.length} 字）。`,
        metadata: {
          applied: true,
          filePath: target.relFilePath,
          ...(target.settingId ? { settingId: target.settingId, indexed } : {}),
          ...(mutation ? { nativeChapterSourceMutation: mutation } : {}),
        },
        ...effectApplied('workbench:rewrite_passage'),
      };
    }
    const projected = await handler({ ...ctx, params: { ...ctx.params, autoApply: false } });
    const metadata = projected.metadata;
    if (metadata?.type !== 'field_patch') return { ...projected, isError: true };
    const descriptions: Record<string, unknown>[] = [metadata];
    if (metadata.worldConstitutionPatch && typeof metadata.worldConstitutionPatch === 'object')
      descriptions.push(metadata.worldConstitutionPatch as Record<string, unknown>);
    const cascadeDescriptions: Record<string, unknown>[] = Array.isArray(
      metadata.cascadeFieldPatches,
    )
      ? (metadata.cascadeFieldPatches as unknown[]).filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
        )
      : [];
    const sync = await import('../sync');
    const beforeDocument = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
    const before = beforeDocument.doc;
    const fieldMetadata = before.field_metadata as
      | Record<string, { locked?: boolean; version?: number }>
      | undefined;
    const seenFields = new Set<CreativeFieldKey>();
    const patches = descriptions.map((description) => {
      const field = creativeFieldKeySchema.parse(description.field);
      if (fieldMetadata?.[field]?.locked) throw new Error(`workbench-field-locked:${field}`);
      if (description.action !== 'set') throw new Error('workbench-change-description-invalid');
      seenFields.add(field);
      return {
        field,
        action: 'set' as const,
        data: description.data,
        fieldVersion: (fieldMetadata?.[field]?.version ?? 0) + 1,
        generatedBy: toolId,
      };
    });
    const cascadeAppliedFields: CreativeFieldKey[] = [];
    const cascadeSkippedLockedFields: CreativeFieldKey[] = [];
    for (const description of cascadeDescriptions) {
      const field = creativeFieldKeySchema.parse(description.field);
      if (seenFields.has(field)) continue;
      if (description.action !== 'set') throw new Error('workbench-change-description-invalid');
      if (fieldMetadata?.[field]?.locked) {
        cascadeSkippedLockedFields.push(field);
        continue;
      }
      seenFields.add(field);
      cascadeAppliedFields.push(field);
      const entry = {
        field,
        action: 'set' as const,
        data: description.data,
        fieldVersion: (fieldMetadata?.[field]?.version ?? 0) + 1,
        generatedBy: toolId,
      };
      // Apply relationship_graph cleanup before asset_cards deletion in the same batch.
      if (field === 'relationship_graph' && seenFields.has('asset_cards')) {
        patches.unshift(entry);
      } else {
        patches.push(entry);
      }
    }
    const nextDoc: Record<string, unknown> = { ...before };
    for (const patch of patches)
      nextDoc[patch.field === 'outline' ? 'outline_v2' : patch.field] = patch.data;
    const docCheck = projectDocumentSchema.safeParse(nextDoc);
    if (!docCheck.success) {
      return {
        title: toolId,
        output: `修改被拒，尚未执行写入（项目设定整体契约校验未通过）：${docCheck.error.message}`,
        isError: true,
        metadata: {
          ok: false,
          applied: false,
          reason: 'document-schema-invalid',
          nativeLeafDisposition: { status: 'failed-no-effect' },
        },
      };
    }
    const applied = preflightAndApplyFieldPatches(
      sync,
      ctx.projectDir,
      { runId: `workbench:${native.occurrenceKey}`, createdAt: new Date().toISOString(), patches },
      () => native.markEffectStarted(),
      { failOnSkipped: () => new Error('workbench-field-application-skipped') },
    );
    if (applied.skipped.length) throw new Error('workbench-field-application-skipped');
    const afterDocument = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
    const after = afterDocument.doc;
    const targets = new Map<
      string,
      ReturnType<typeof nativeChapterCreativeMutations>['targets'][number]
    >();
    for (const patch of patches)
      for (const target of nativeChapterCreativeMutations(patch.field, before, after, {
        before: beforeDocument,
        after: afterDocument,
      }).targets) {
        const key =
          target.kind === 'creative-field' ? `field:${target.field}` : JSON.stringify(target);
        targets.set(key, target);
      }
    const mutation = nativeChapterSourceMutationSchema.parse({
      version: 1,
      targets: [...targets.values()],
    });
    await native.recordSourceMutation(mutation);
    try {
      scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath: ctx.projectDir,
        reason: `workbench:${toolId}`,
      });
    } catch {
      // best-effort
    }
    return {
      title: toolId,
      output: `已写入 ${patches.map((patch) => patch.field).join('、')}。`,
      metadata: {
        applied: true,
        nativeChapterSourceMutation: mutation,
        ...(cascadeAppliedFields.length > 0 ? { cascadeCleanedFields: cascadeAppliedFields } : {}),
        ...(cascadeSkippedLockedFields.length > 0 ? { cascadeSkippedLockedFields } : {}),
      },
      ...effectApplied(`workbench:${toolId}`),
    };
  });
}
