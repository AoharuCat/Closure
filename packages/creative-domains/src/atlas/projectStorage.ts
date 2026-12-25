import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isId, MAX_ATLAS_BYTES } from '@closure/shared-contracts/atlas';
import { AtlasRepositoryError, type AtlasStoragePort } from './repository';
import { readProjectIdentity } from './projectIdentity';

export interface AtlasProjectAuthorization {
  readonly projectPath: string;
  assertCurrent(): void;
}
export interface AtlasNativeReplace {
  replace(
    projectId: string,
    expectedRaw: string | null,
    nextRaw: string,
    beforeReplace: () => Promise<void>,
  ): Promise<boolean>;
}
export interface AtlasProjectStorageBinding {
  readonly projectId: string;
  readonly workId: string;
  readonly pathGuard: {
    assertSafePath(target: string): void;
    assertWithinProject(projectDir: string, target: string): void;
  };
  readonly lock: {
    withProjectLock<T>(projectDir: string, op: () => Promise<T> | T): Promise<T>;
    isProjectLockHeld(projectDir: string): boolean;
  };
  /** Association only. The separate native writer proves a positive action. */
  readonly authorization: AtlasProjectAuthorization;
  readonly nativeWriter?: AtlasNativeReplace;
  readonly registerSelfWrite: (target: string) => void;
  readonly invalidateAfterCommit: (projectId: string, revision: number) => void;
}

/** Guarded reads plus an explicit native-only replacement seam. */
export class AtlasProjectStorage implements AtlasStoragePort {
  readonly historyMode = 'domain-snapshot-only' as const;
  constructor(
    readonly projectDir: string,
    private readonly binding: AtlasProjectStorageBinding,
  ) {
    if (!path.isAbsolute(projectDir))
      throw new AtlasRepositoryError(
        'absolute-project-required',
        'Atlas requires an absolute project directory.',
      );
    binding.pathGuard.assertSafePath(projectDir);
    binding.pathGuard.assertWithinProject(projectDir, binding.authorization.projectPath);
    binding.pathGuard.assertWithinProject(binding.authorization.projectPath, projectDir);
    binding.authorization.assertCurrent();
  }
  private scope(projectId: string, locked = false): string {
    if (!isId(projectId) || projectId !== this.binding.projectId)
      throw new AtlasRepositoryError(
        'project-mismatch',
        'Atlas registry identity does not match the captured project.',
      );
    this.binding.authorization.assertCurrent();
    if (locked && !this.binding.lock.isProjectLockHeld(this.projectDir))
      throw new AtlasRepositoryError(
        'lock-required',
        'Atlas access requires the actual project lock.',
      );
    const target = path.join(this.projectDir, 'maps', 'atlas.json');
    this.binding.pathGuard.assertSafePath(target);
    this.binding.pathGuard.assertWithinProject(this.projectDir, target);
    return target;
  }
  async assertSafeAtlasPath(projectId: string): Promise<void> {
    this.scope(projectId);
  }
  async withProjectLock<T>(projectId: string, action: () => Promise<T>): Promise<T> {
    this.scope(projectId);
    const run = () => {
      this.scope(projectId, true);
      return action();
    };
    return this.binding.lock.isProjectLockHeld(this.projectDir)
      ? run()
      : this.binding.lock.withProjectLock(this.projectDir, run);
  }
  async readRaw(projectId: string): Promise<string | null> {
    const target = this.scope(projectId, true),
      project = path.join(this.projectDir, 'project.yaml');
    this.binding.pathGuard.assertSafePath(project);
    this.binding.pathGuard.assertWithinProject(this.projectDir, project);
    this.binding.authorization.assertCurrent();
    const identity = readProjectIdentity(this.projectDir);
    if (identity.workId !== this.binding.workId || identity.registryId !== projectId)
      throw new AtlasRepositoryError(
        'project-identity-mismatch',
        'Registered work identity changed; preserve Atlas bytes.',
      );
    try {
      const stat = statSync(target);
      if (!stat.isFile())
        throw new AtlasRepositoryError(
          'atlas-not-a-file',
          'Atlas target is not a file; preserve it.',
        );
      if (stat.size > MAX_ATLAS_BYTES)
        throw new AtlasRepositoryError(
          'atlas-read-too-large',
          'Atlas exceeds the supported document bound; preserve it.',
        );
      return readFileSync(target, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  }
  async compareAndSwapAtomic(
    projectId: string,
    expectedRaw: string | null,
    nextRaw: string,
    beforeReplace: () => Promise<void>,
  ): Promise<boolean> {
    this.scope(projectId, true);
    if (!this.binding.nativeWriter)
      throw new AtlasRepositoryError(
        'unbound-native-writer',
        'A captured project association alone cannot write Atlas.',
      );
    return this.binding.nativeWriter.replace(projectId, expectedRaw, nextRaw, beforeReplace);
  }
  async registerSelfWrite(projectId: string): Promise<void> {
    this.binding.registerSelfWrite(this.scope(projectId, true));
  }
  async snapshotLocalHistory(_projectId: string, _raw: string): Promise<void> {
    throw new AtlasRepositoryError(
      'history-json-unsupported',
      'Shell localHistory excludes JSON. Domain history travels in the Atlas snapshot.',
    );
  }
  async invalidateAfterCommit(projectId: string, revision: number): Promise<void> {
    this.scope(projectId, true);
    this.binding.invalidateAfterCommit(projectId, revision);
  }
}
