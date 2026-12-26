import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CHAPTER_SWIPE_CHANNELS,
  listChapterSwipesInputSchema,
  preserveChapterFrontmatter,
  splitChapterFrontmatter,
  switchChapterSwipeInputSchema,
  type ListChapterSwipesInput,
  type ListChapterSwipesResult,
  type SwitchChapterSwipeInput,
  type SwitchChapterSwipeResult,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { resolveChapterSwipeRatingScope } from '../fs/chapterSwipeCaptureHelper';
import {
  appendChapterSwipe,
  computeSwipeBodySha256,
  countSwipeBodyChars,
  findStoredChapterSwipe,
  readChapterSwipes,
  sanitizeChapterIdForSwipeFile,
  setActiveChapterSwipe,
} from '@closure/storage-engine/fs/chapterSwipesStore';
import { registerSelfWrite } from '../fs/projectWatcher';
import { emitChapterDiskWrittenEffects } from '../fs/chapterCommitKernel';
import { loadProject } from '@closure/storage-engine/sync/localProjectRepository';
import {
  assertNotInternalProjectMetadataPath,
  assertStrictlyInside,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import type { notifyUI } from '@closure/shell-core/core/toolNotify';
import { hasRestrictedFrontmatterDocument } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';
import { resolveShowcaseChapterSwipes } from './showcaseAuthorialSeed';

const ADULT_FM = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export interface SwitchChapterSwipeDeps {
  readonly publishDerivedSourceFile?: (dir: string, file: string, content: string) => Promise<void>;
  readonly scheduleSdkNwmRefresh?: (i: {
    projectPath: string;
    reason: string;
  }) => void | Promise<void>;
  readonly notifyUiEvent?: typeof notifyUI;
  readonly onChapterWritten?: (projectPath: string, chapterId: string) => void;
}
export interface RegisterChapterSwipesIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly deps?: SwitchChapterSwipeDeps;
}

function resolveChapterRelPath(projectPath: string, safeId: string, override?: string): string {
  if (override?.trim()) {
    const raw = override.trim();
    const rel = path.isAbsolute(raw) ? path.relative(path.resolve(projectPath), raw) : raw;
    return rel.replace(/\\/g, '/').replace(/^\/+/, '');
  }
  try {
    const doc = loadProject(projectPath) as {
      novel?: { chapters?: Array<{ id?: string; sections?: Array<{ content_file?: string }> }> };
    } | null;
    const f = doc?.novel?.chapters
      ?.find((c) => c?.id === safeId)
      ?.sections?.[0]?.content_file?.trim();
    if (f) return f.replace(/\\/g, '/').replace(/^\/+/, '');
  } catch {}
  return `chapters/${safeId}.md`;
}
async function runPostSwitchEffects(
  projectPath: string,
  safeId: string,
  relPath: string,
  absPath: string,
  content: string,
  deps: SwitchChapterSwipeDeps,
): Promise<void> {
  await emitChapterDiskWrittenEffects({
    projectPath,
    chapterId: safeId,
    relativePath: relPath,
    absPath,
    writtenContent: content,
    mode: 'swipe_switch',
    syncExplicitTitle: false,
    reason: `chapter_swipe_switch:${safeId}`,
    deps,
  });
}

type SwipeCtx = { projectPath: string; allowAdult: boolean; isShowcaseSandbox: boolean };
export async function switchChapterSwipeForProject(
  input: SwitchChapterSwipeInput,
  ctx: SwipeCtx,
  deps: SwitchChapterSwipeDeps = {},
): Promise<SwitchChapterSwipeResult> {
  const safeId = sanitizeChapterIdForSwipeFile(input.chapterId);
  const target = findStoredChapterSwipe(ctx.projectPath, safeId, input.swipeId, ctx);
  if (!target) {
    const snapshot = readChapterSwipes(ctx.projectPath, safeId, ctx);
    return {
      ok: false,
      chapterId: safeId,
      activeSwipeId: snapshot.activeSwipeId,
      snapshot,
      error: 'swipe-not-found',
    };
  }
  if (!ctx.allowAdult && target.ratingScope === 'adult_only')
    throw new Error(`chapter-swipes: rating-track-blocked (swipe "${target.swipeId}")`);
  const relPath = resolveChapterRelPath(ctx.projectPath, safeId, input.manuscriptPath);
  const absPath = path.resolve(ctx.projectPath, relPath);
  assertWithinProject(ctx.projectPath, absPath);
  assertStrictlyInside(path.join(path.resolve(ctx.projectPath), 'chapters'), absPath);
  assertNotInternalProjectMetadataPath(absPath, ctx.projectPath);
  assertWritableSafePath(absPath);

  const existingDisk = existsSync(absPath) ? decodeFileToUtf8(readFileSync(absPath)) : null;
  const diskAdult =
    resolveChapterSwipeRatingScope(ctx.projectPath, safeId, existingDisk) === 'adult_only' ||
    Boolean(existingDisk && hasRestrictedFrontmatterDocument(existingDisk, ADULT_FM));
  if (!ctx.allowAdult && diskAdult)
    throw new Error(`chapter-swipes: rating-track-blocked (chapter "${safeId}")`);
  if (existingDisk) {
    const diskBody = splitChapterFrontmatter(existingDisk).body;
    if (diskBody.trim() && computeSwipeBodySha256(diskBody) !== target.sha256)
      appendChapterSwipe({
        projectPath: ctx.projectPath,
        chapterId: safeId,
        rawOrBodyMarkdown: diskBody,
        source: 'manual_snapshot',
        label: '切稿前磁盘快照',
        ratingScope: diskAdult ? 'adult_only' : 'general',
        activate: false,
        isShowcaseSandbox: ctx.isShowcaseSandbox,
      });
  }
  const finalContent = preserveChapterFrontmatter(existingDisk, target.bodyMarkdown);
  if (!existsSync(path.dirname(absPath))) mkdirSync(path.dirname(absPath), { recursive: true });
  registerSelfWrite(absPath);
  atomicWriteFileSync(absPath, finalContent, 'utf8');
  setActiveChapterSwipe({ ...ctx, chapterId: safeId, swipeId: target.swipeId });
  await runPostSwitchEffects(ctx.projectPath, safeId, relPath, absPath, finalContent, deps);
  return {
    ok: true,
    chapterId: safeId,
    activeSwipeId: target.swipeId,
    writtenRelativePath: relPath,
    charCount: countSwipeBodyChars(target.bodyMarkdown),
    snapshot: readChapterSwipes(ctx.projectPath, safeId, ctx),
  };
}

export function registerChapterSwipesIpc(
  options: RegisterChapterSwipesIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    redactDto: true,
    ...options.registrarDefaults,
  });
  registrar.action<[ListChapterSwipesInput], ListChapterSwipesResult>({
    channel: CHAPTER_SWIPE_CHANNELS.list,
    schema: listChapterSwipesInputSchema,
    sandboxWrite: 'allow',
    pathScope: 'read',
    dualTrack: (_e, _p, input) => ({ targetChapterId: input.chapterId }),
    projectLock: false,
    handler: (ctx, input) => {
      const projectPath = ctx.projectPath ?? input.projectPath;
      if (ctx.isShowcaseSandbox) {
        return (
          resolveShowcaseChapterSwipes(projectPath, input.chapterId) ?? {
            chapterId: sanitizeChapterIdForSwipeFile(input.chapterId),
            activeSwipeId: null,
            maxSwipes: 6,
            swipes: [],
          }
        );
      }
      return readChapterSwipes(projectPath, input.chapterId, ctx);
    },
  });
  registrar.action<[SwitchChapterSwipeInput], SwitchChapterSwipeResult>({
    channel: CHAPTER_SWIPE_CHANNELS.switch,
    schema: switchChapterSwipeInputSchema,
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: (_e, _p, input) => ({ targetChapterId: input.chapterId }),
    projectLock: true,
    handler: (ctx, input) =>
      switchChapterSwipeForProject(
        input,
        { ...ctx, projectPath: ctx.projectPath ?? input.projectPath },
        options.deps,
      ),
  });
  return registrar;
}
