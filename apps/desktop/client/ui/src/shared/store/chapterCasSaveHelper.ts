import {
  parseChapterAuthorProvenance,
  withChapterAuthorProvenance,
  type ClosureDesktopApi,
} from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod } from '../api/callDesktop';
import type { FileTab } from './fileTabsSlice';

export type ChapterCasConflictResponse = Extract<
  Awaited<ReturnType<ClosureDesktopApi['project']['writeFileCas']>>,
  { ok: false }
>;

const CHAPTER_MARKDOWN_PATH_RE = /(?:^|[\\/])chapters[\\/].+\.md$/i;
const HUMAN_LOCKED_ERROR_RE = /ChapterHumanLockedError|human_locked|手写锁定/i;

export function isChapterMarkdownPath(filePath: string): boolean {
  return CHAPTER_MARKDOWN_PATH_RE.test(filePath);
}

export function isChapterHumanLockedError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === 'ChapterHumanLockedError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return HUMAN_LOCKED_ERROR_RE.test(msg);
}

export interface ChapterCasSaveInput {
  readonly projectPath: string;
  readonly fullPath: string;
  readonly content: string;
  readonly expectedContentHash?: string;
  readonly casBaseContent?: string | null;
  readonly forceOverwrite?: boolean;
}
export type ChapterCasSaveOutcome =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly outcome: 'saved';
      readonly contentHash: string;
      readonly writtenContent: string;
    }
  | {
      readonly handled: true;
      readonly outcome: 'conflict';
      readonly conflict: ChapterCasConflictResponse;
    }
  | { readonly handled: true; readonly outcome: 'locked' | 'failed' };

export async function saveChapterWithCas(
  input: ChapterCasSaveInput,
): Promise<ChapterCasSaveOutcome> {
  if (
    !input.projectPath ||
    !isChapterMarkdownPath(input.fullPath) ||
    !hasDesktopMethod('project', 'writeFileCas')
  )
    return { handled: false };
  try {
    const result = await callDesktop('project', 'writeFileCas', {
      projectPath: input.projectPath,
      fullPath: input.fullPath,
      content: input.content,
      ...(input.expectedContentHash ? { expectedContentHash: input.expectedContentHash } : {}),
      ...(input.casBaseContent !== undefined ? { casBaseContent: input.casBaseContent } : {}),
      ...(input.forceOverwrite ? { forceOverwrite: true } : {}),
    });
    return result.ok
      ? {
          handled: true,
          outcome: 'saved',
          contentHash: result.contentHash,
          writtenContent: result.writtenContent,
        }
      : { handled: true, outcome: 'conflict', conflict: result };
  } catch (err) {
    return { handled: true, outcome: isChapterHumanLockedError(err) ? 'locked' : 'failed' };
  }
}

export const clearCasFields = () =>
  ({ casContentHash: undefined, casConflict: undefined, casError: undefined }) as const;
export const casConflictTabPatch = (conflict: ChapterCasConflictResponse) => ({
  casConflict: conflict,
  casError: undefined,
  externalState: 'changed' as const,
  externalChangeId: crypto.randomUUID(),
  externalOverwriteId: undefined,
});

export function patchTabAfterCasResult(
  file: FileTab,
  snapshot: FileTab,
  cas: Exclude<ChapterCasSaveOutcome, { handled: false }>,
  contentToSave: string,
  shouldAckExternal: boolean,
): FileTab {
  if (cas.outcome === 'saved') {
    const ack =
      shouldAckExternal &&
      file.externalChangeId === snapshot.externalChangeId &&
      file.externalState === snapshot.externalState &&
      file.content === contentToSave;
    return {
      ...file,
      savedContent: cas.writtenContent,
      casContentHash: cas.contentHash,
      casBaseContent: cas.writtenContent,
      casConflict: undefined,
      casError: undefined,
      ...(file.externalOverwriteId === snapshot.externalOverwriteId
        ? { externalOverwriteId: undefined }
        : {}),
      ...(ack ? { externalState: undefined } : {}),
    };
  }
  return cas.outcome === 'conflict'
    ? { ...file, ...casConflictTabPatch(cas.conflict) }
    : { ...file, casError: cas.outcome === 'locked' ? 'locked' : 'failed' };
}

export function patchTabAfterProvenance(
  file: FileTab,
  writtenContent: string,
  contentHash: string,
): FileTab {
  const nextProvenance = parseChapterAuthorProvenance(writtenContent);
  const hasUnsavedInFlight = file.content !== file.savedContent;
  const nextContent =
    hasUnsavedInFlight && nextProvenance
      ? withChapterAuthorProvenance(file.content, nextProvenance)
      : hasUnsavedInFlight
        ? file.content
        : writtenContent;
  return {
    ...file,
    content: nextContent,
    savedContent: writtenContent,
    casBaseContent: writtenContent,
    casContentHash: contentHash,
    casConflict: undefined,
    casError: undefined,
  };
}

export async function runTabCasSave(args: {
  file: FileTab;
  projectPath: string;
  contentToSave: string;
  options?: { acceptExternalChange?: true; forceOverwrite?: boolean };
  getOpenFiles: () => FileTab[];
  updateTab: (updater: (f: FileTab) => FileTab) => void;
  refreshStaleChapters?: () => Promise<unknown>;
}): Promise<'unhandled' | 'saved' | 'still-dirty' | 'failed'> {
  const { file, projectPath, contentToSave, options, getOpenFiles, updateTab } = args;
  if (file.diskAbsent === true || file.externalState === 'deleted') return 'unhandled';
  const cas = await saveChapterWithCas({
    projectPath,
    fullPath: file.path,
    content: contentToSave,
    expectedContentHash: file.casContentHash,
    casBaseContent: file.casBaseContent ?? file.savedContent,
    forceOverwrite: Boolean(options?.forceOverwrite || file.externalOverwriteId),
  });
  if (!cas.handled) return 'unhandled';
  if (!getOpenFiles().some((f) => f.id === file.id && f.path === file.path)) return 'failed';
  const shouldAck = Boolean(options?.acceptExternalChange || options?.forceOverwrite);
  updateTab((f) => patchTabAfterCasResult(f, file, cas, contentToSave, shouldAck));
  if (cas.outcome !== 'saved') return 'failed';
  const cur = getOpenFiles().find((f) => f.id === file.id && f.path === file.path);
  if (!cur) return 'failed';
  void args.refreshStaleChapters?.();
  return cur.content === cur.savedContent ? 'saved' : 'still-dirty';
}
