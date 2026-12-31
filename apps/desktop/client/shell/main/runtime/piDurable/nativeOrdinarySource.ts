import type {
  PiNativeChapterSourceBasis,
  PiNativeOperationCapture,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveClosureUserDirs } from '@closure/shell-core/bootstrap/closureUserDirs';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterWorldSource,
} from '../nativeChapterSourceReceipt';
import { captureNativeSettingSources } from '@closure/storage-engine/db/settingMdConsumedSources';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { getPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { readNativeOperationCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';

// This is an opaque main-process intake attachment, not another source ledger.
// The native binding later stores the canonical projection and its original hash.
const captures = new WeakMap<PiNativeOperationCapture, PiNativeChapterSourceBasis>();

/** Capture before the ordinary leader builds any project-derived model context. */
export function captureNativeOrdinarySource(
  token: PiNativeOperationCapture,
  projectPath: string,
): void {
  readNativeOperationCapture(token, projectPath);
  if (captures.has(token)) throw new Error('native-ordinary-source-already-captured');
  captures.set(token, captureNativeSourceBasis(projectPath));
}

/** Main-only bounded source facts; this export carries no author/model/budget authority. */
export function captureNativeSourceBasis(projectPath: string): PiNativeChapterSourceBasis {
  const document = readNativeChapterProjectDocumentWithSha(projectPath);
  const project = document.doc;
  const stylePath = path.resolve(projectPath, 'settings/style.md');
  assertWithinProject(projectPath, stylePath);
  let style: PiNativeChapterSourceBasis['style'];
  try {
    if (statSync(stylePath).size > 16 * 1024 * 1024)
      throw new Error('native-ordinary-style-window-exhausted');
    const bytes = readFileSync(stylePath);
    if (bytes.length > 16 * 1024 * 1024 || !isUtf8(bytes))
      throw new Error('native-ordinary-style-unreadable');
    style = { state: 'present', sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    style = { state: 'absent' };
  }
  const registered = getProject(path.resolve(projectPath));
  const world: PiNativeChapterSourceBasis['world'] =
    registered === undefined
      ? { state: 'absent' }
      : {
          state: 'present',
          projectId: registered.projectId,
          ...readNativeChapterWorldSource(registered.projectId),
        };
  // Freeze registered source files before later chapter tools read them. The
  // canonical validator can then replay an existing-file mutation without
  // importing a post-model local basis into the original parent.
  const priorChapters: Array<{
    chapterId: string;
    relativePath: string;
    sha256: string;
    fileSource: import('@closure/shared-contracts').PiNativeConsumedFileState;
  }> = [];
  const novel = project.novel as { chapters?: unknown } | undefined;
  const paths = new Set<string>();
  let totalBytes = 0;
  for (const raw of Array.isArray(novel?.chapters) ? novel.chapters : []) {
    const chapter = raw as { id?: unknown; sections?: unknown };
    if (typeof chapter.id !== 'string' || !Array.isArray(chapter.sections))
      throw new Error('native-ordinary-chapter-source-invalid');
    for (const section of chapter.sections as Array<{ content_file?: unknown }>) {
      if (typeof section.content_file !== 'string' || !section.content_file)
        throw new Error('native-ordinary-chapter-source-invalid');
      const absolute = path.resolve(projectPath, section.content_file);
      assertWithinProject(projectPath, absolute);
      const relativePath = path.relative(projectPath, absolute).replace(/\\/g, '/');
      if (paths.has(relativePath) || priorChapters.length >= 4096)
        throw new Error('native-ordinary-chapter-source-window-unsupported');
      paths.add(relativePath);
      const consumed = readNativeConsumedFile(absolute, projectPath);
      if (consumed.bytes === null || consumed.source.sha256 === null)
        throw new Error('native-ordinary-chapter-source-unavailable');
      const bytes = consumed.bytes;
      totalBytes += bytes.length;
      if (bytes.length > 16 * 1024 * 1024 || totalBytes > 64 * 1024 * 1024)
        throw new Error('native-ordinary-chapter-source-window-unsupported');
      priorChapters.push({
        chapterId: chapter.id,
        relativePath,
        sha256: consumed.source.sha256,
        fileSource: consumed.source,
      });
    }
  }
  const settings = captureNativeSettingSources(projectPath);
  let profile: PiNativeChapterSourceBasis['profile'];
  // An absent registry with no profile has no consumed profile text. Never turn
  // an unreadable existing profile into absence or a post-model original.
  const userDirs = resolveClosureUserDirs();
  if (
    existsSync(path.join(userDirs.dataDir, 'data', 'projects.db')) ||
    existsSync(path.join(userDirs.configDir, 'author_profile.md'))
  ) {
    const captureProfile = getPiDurableHostPorts().authorProfileScope?.captureAuthorProfileTarget;
    if (typeof captureProfile !== 'function')
      throw new Error(
        'core-port-unregistered:piDurableHostPorts.authorProfileScope.captureAuthorProfileTarget',
      );
    const target =
      captureProfile() as import('@closure/shared-contracts').AuthorProfileTargetWitness;
    profile = { target, source: readNativeConsumedFile(target.profilePath).source };
  }
  return structuredClone({
    version: 1,
    project,
    document: document.source,
    style,
    world,
    priorChapters,
    settings,
    ...(profile ? { profile } : {}),
  });
}

export function readNativeOrdinarySource(
  token: PiNativeOperationCapture,
  projectPath: string,
): PiNativeChapterSourceBasis | undefined {
  readNativeOperationCapture(token, projectPath);
  const basis = captures.get(token);
  return basis === undefined ? undefined : structuredClone(basis);
}
