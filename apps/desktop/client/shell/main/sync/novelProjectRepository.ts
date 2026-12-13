import { existsSync, readFileSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import YAML from 'yaml';
import { loadProject, saveProject } from './localProjectRepository';
import { snapshotToLocalHistory } from '../fs/localHistory';
import {
  commitChapterDiskWriteSync,
  commitChapterWriteUnlocked,
  emitChapterDiskWrittenEffects,
  registerSelfWriteBestEffort,
  registerSelfWriteSyncBestEffort,
} from '../fs/chapterCommitKernel';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  acceptChapterCandidateCore,
  type ChapterCandidate,
  type ChapterIntegrationProject,
  type StoryDecision,
} from '@closure/shared-contracts';

export function loadChapterMetadata(
  projectPath: string,
  chapterId: string,
): Record<string, any> | null {
  const project = loadProject(projectPath);
  if (!project) return null;

  const chapters = (project as any).novel?.chapters;
  if (!chapters || !Array.isArray(chapters)) return null;

  const chapter = chapters.find((ch: any) => ch.id === chapterId);
  return chapter ?? null;
}

export function loadChapterMarkdown(
  projectPath: string,
  contentFile: string,
  observeSource?: (source: {
    readonly relativePath: string;
    readonly bytes: Buffer | null;
  }) => void,
): string | null {
  const filePath = path.join(projectPath, contentFile);
  if (!existsSync(filePath)) {
    observeSource?.({ relativePath: contentFile, bytes: null });
    return null;
  }
  const bytes = readFileSync(filePath);
  const text = decodeFileToUtf8(bytes);
  observeSource?.({ relativePath: contentFile, bytes });
  return text;
}

export type { ChapterCandidate } from '@closure/shared-contracts';

export interface ChapterCandidateSourceTransition {
  readonly chapterId: string;
  readonly relativePath: string;
  readonly before: { readonly project: Record<string, unknown>; readonly fileBytes: Buffer | null };
  readonly after: { readonly project: Record<string, unknown>; readonly fileBytes: Buffer };
}
export interface ChapterCandidateWriteHooks {
  beforeWrite(): Promise<void>;
  afterWrite(transition: ChapterCandidateSourceTransition): Promise<void>;
}

export function acceptChapterCandidate(
  projectPath: string,
  chapterId: string,
  runId: string,
  candidate: ChapterCandidate,
  storyDecisions?: StoryDecision[],
  captureSource?: boolean,
): ChapterCandidateSourceTransition | undefined;
export function acceptChapterCandidate(
  projectPath: string,
  chapterId: string,
  runId: string,
  candidate: ChapterCandidate,
  storyDecisions: StoryDecision[] | undefined,
  captureSource: true,
  hooks: ChapterCandidateWriteHooks,
): Promise<ChapterCandidateSourceTransition>;
export function acceptChapterCandidate(
  projectPath: string,
  chapterId: string,
  runId: string,
  candidate: ChapterCandidate,
  storyDecisions?: StoryDecision[],
  captureSource = false,
  hooks?: ChapterCandidateWriteHooks,
): ChapterCandidateSourceTransition | undefined | Promise<ChapterCandidateSourceTransition> {
  const project = loadProject(projectPath);
  if (!project) {
    throw new Error(`Project not found at ${projectPath}`);
  }
  let beforeProject: Record<string, unknown> | undefined;
  if (captureSource) {
    const bytes = readFileSync(path.join(projectPath, 'project.yaml'));
    if (!isUtf8(bytes)) throw new Error('native-chapter-source-project-invalid-utf8');
    const original = YAML.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (original === null || typeof original !== 'object' || Array.isArray(original))
      throw new Error('native-chapter-source-project-unreadable');
    beforeProject = original as Record<string, unknown>;
  }

  const nowISO = new Date().toISOString();
  const result = acceptChapterCandidateCore({
    project: project as unknown as ChapterIntegrationProject,
    chapterId,
    runId,
    candidate,
    nowISO,
    storyDecisions,
  });
  if (!result) {
    throw new Error(
      `Chapter ${chapterId} not found or has no sections in project at ${projectPath}`,
    );
  }

  const mdPath = path.join(projectPath, result.mdPath);
  const projectYamlPath = path.join(projectPath, 'project.yaml');
  const beforeFileBytes = existsSync(mdPath) ? readFileSync(mdPath) : null;
  const existingMd = beforeFileBytes === null ? null : decodeFileToUtf8(beforeFileBytes);
  const writeBodySync = () =>
    commitChapterDiskWriteSync({
      projectPath,
      chapterId,
      relativePath: result.mdPath,
      absPath: mdPath,
      existingContent: existingMd,
      incomingContent: result.mdContent,
      projectDoc: project as unknown as Record<string, unknown>,
      swipePostSource: 'revised',
      snapshotToLocalHistoryFn: snapshotToLocalHistory,
    });
  const writeBodyAsync = () =>
    commitChapterWriteUnlocked({
      projectPath,
      chapterId,
      relativePath: result.mdPath,
      absPath: mdPath,
      existingContent: existingMd,
      incomingContent: result.mdContent,
      mode: 'chain_accept',
      reason: `accept_chapter_candidate:${chapterId}`,
      swipePostSource: 'revised',
      deferPostWriteEffects: true,
    });
  const writeMetadata = () => {
    registerSelfWriteSyncBestEffort(projectYamlPath);
    const updated = result.updatedProject as unknown as ChapterIntegrationProject;
    updated.meta.version = (updated.meta.version ?? 0) + 1;
    updated.meta.updated_at = nowISO;
    saveProject(projectPath, updated as any);
  };
  const emitAcceptEffects = (writtenContent: string, scheduleSdkNwm: boolean) =>
    emitChapterDiskWrittenEffects({
      projectPath,
      chapterId,
      relativePath: result.mdPath,
      absPath: mdPath,
      writtenContent,
      mode: 'chain_accept',
      syncProjectMeta: false,
      markStale: false,
      scheduleSdkNwm,
      reason: `accept_chapter_candidate:${chapterId}`,
    });
  const captureAfter = (
    before: ChapterCandidateSourceTransition['before'],
  ): ChapterCandidateSourceTransition => {
    const saved = YAML.parse(readFileSync(projectYamlPath, 'utf8').replace(/^\uFEFF/, ''));
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved))
      throw new Error('native-chapter-source-post-project-unavailable');
    return {
      chapterId,
      relativePath: result.mdPath,
      before,
      after: {
        project: saved as unknown as Record<string, unknown>,
        fileBytes: readFileSync(mdPath),
      },
    };
  };
  if (hooks !== undefined) {
    if (beforeProject === undefined)
      throw new Error('native-chapter-source-hook-baseline-unavailable');
    const before = { project: beforeProject, fileBytes: beforeFileBytes };
    return (async () => {
      await hooks.beforeWrite();
      const { writtenContent } = await writeBodyAsync();
      const body = captureAfter(before);
      await hooks.afterWrite(body);
      await hooks.beforeWrite();
      await registerSelfWriteBestEffort(projectYamlPath);
      writeMetadata();
      const metadata = captureAfter(body.after);
      await hooks.afterWrite(metadata);
      await emitAcceptEffects(writtenContent, false);
      return captureAfter(before);
    })();
  }
  const { writtenContent } = writeBodySync();
  writeMetadata();
  void emitAcceptEffects(writtenContent, true);
  return beforeProject === undefined
    ? undefined
    : captureAfter({ project: beforeProject, fileBytes: beforeFileBytes });
}
