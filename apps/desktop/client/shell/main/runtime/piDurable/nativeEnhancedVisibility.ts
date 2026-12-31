import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import {
  foldPathForDenyOrKey,
  type PiNativeEnhancedGoalRunInput,
  type PiNativeOperationRef,
  type PiNativeConsumedFileState,
} from '@closure/shared-contracts';
import {
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';
import type { createNativeEnhancedDynamicMaterial } from './nativeEnhancedDynamicMaterial';

export interface SolverVisibility {
  readonly projectPath: string;
  readonly materials: PiNativeEnhancedGoalRunInput['materials'];
  readonly assertCurrent: () => Promise<void>;
  /** Actual native solver root; descendants remain in this source/budget scope. */
  readonly operation?: PiNativeOperationRef;
  /** Main supplies actual original source witnesses, never a directory grant. */
  readonly qualifyFile?: (projectPath: string, fullPath: string) => boolean;
  readonly readFile?: ReturnType<typeof createNativeEnhancedDynamicMaterial>['readFile'];
}
const current = new AsyncLocalStorage<SolverVisibility>();
export const currentNativeEnhancedSolverVisibility = () => current.getStore();
const key = (value: string) => foldPathForDenyOrKey(value);
export function withNativeEnhancedSolverVisibility<T>(
  scope: SolverVisibility,
  run: () => Promise<T>,
): Promise<T> {
  return current.run(scope, run);
}
/** A consumed-file witness proves original material identity; it never grants
 * the raw-read scope. H/T/POV and current native permission remain downstream. */
export function createNativeEnhancedFileQualifier(input: {
  readonly projectPath: string;
  readonly revisions: Readonly<Record<string, string>>;
  readonly materials: PiNativeEnhancedGoalRunInput['materials'];
}): (projectPath: string, fullPath: string) => boolean {
  const basis =
    input.revisions.native_chapter_source_basis === undefined
      ? undefined
      : (JSON.parse(input.revisions.native_chapter_source_basis) as {
          document?: PiNativeConsumedFileState;
          settings?: readonly { relativePath: string; source: PiNativeConsumedFileState }[];
          priorChapters?: readonly {
            relativePath: string;
            fileSource?: PiNativeConsumedFileState;
          }[];
        });
  const witnesses = new Map<string, PiNativeConsumedFileState>();
  const add = (relative: string, source: PiNativeConsumedFileState | undefined) => {
    if (source?.sha256 && source.fingerprint)
      witnesses.set(key(path.resolve(input.projectPath, relative)), source);
  };
  const projectYamlKey = key(path.resolve(input.projectPath, 'project.yaml'));
  add('project.yaml', basis?.document);
  for (const setting of basis?.settings ?? []) add(setting.relativePath, setting.source);
  for (const chapter of basis?.priorChapters ?? []) add(chapter.relativePath, chapter.fileSource);
  return (projectPath, fullPath) => {
    if (key(path.resolve(projectPath)) !== key(path.resolve(input.projectPath))) return false;
    const targetKey = key(path.resolve(fullPath));
    const expected = witnesses.get(targetKey);
    if (expected) {
      if (targetKey === projectYamlKey) {
        try {
          const actual = readNativeChapterProjectDocumentWithSha(projectPath);
          return nativeDecisionIdentity(actual.source) === nativeDecisionIdentity(expected);
        } catch {
          return false;
        }
      }
      const actual = readNativeConsumedFile(fullPath, projectPath);
      return (
        actual.bytes !== null &&
        nativeDecisionIdentity(actual.source) === nativeDecisionIdentity(expected)
      );
    }
    const relative = path.relative(projectPath, fullPath).replaceAll('\\', '/');
    return input.materials.some(({ source }) =>
      source.domain === 'chapter-file'
        ? key(relative) === key(`chapters/${source.sourceId}.md`)
        : source.domain === 'project-document' && key(relative) === key('project.yaml'),
    );
  };
}
/** Original raw-read operand gate, before decoding or search/list output. */
export function nativeEnhancedFileVisible(projectPath: string, fullPath: string): boolean {
  const scope = current.getStore();
  if (!scope) return true;
  if (key(path.resolve(projectPath)) !== key(path.resolve(scope.projectPath))) return false;
  const root = realpathSync.native(projectPath);
  const actual = existsSync(fullPath) ? realpathSync.native(fullPath) : path.resolve(fullPath);
  const relative = path.relative(root, actual).replaceAll('\\', '/');
  const first = relative.split('/')[0]?.toLowerCase();
  if (
    !relative ||
    relative.startsWith('../') ||
    path.isAbsolute(relative) ||
    first === WORKSPACE_DIRECTORY_NAME.toLowerCase() ||
    first === LEGACY_WORKSPACE_DIRECTORY_NAME.toLowerCase()
  )
    return false;
  if (scope.qualifyFile) return scope.qualifyFile(projectPath, fullPath);
  return scope.materials.some(({ source }) => {
    if (source.domain === 'project-document') return key(relative) === key('project.yaml');
    if (source.domain === 'chapter-file')
      return key(relative) === key(`chapters/${source.sourceId}.md`);
    return false;
  });
}
const privateTools = new Set([
  'workbench_read',
  'workbench_read_discussion',
  'workbench_read_draft',
  'workbench_discover_drafts',
  'git_diff',
  'git_log',
  'git_status',
]);
export async function assertNativeEnhancedToolVisible(toolId: string): Promise<void> {
  const scope = current.getStore();
  if (!scope) return;
  await scope.assertCurrent();
  if (privateTools.has(toolId)) throw new Error('native-enhanced-private-artifact-not-visible');
}
export function assertNativeEnhancedHistoryVisible(): void {
  if (current.getStore()) throw new Error('native-enhanced-private-history-not-visible');
}
