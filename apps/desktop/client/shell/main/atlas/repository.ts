import type { AtlasWorkspace, Diagnostic } from '@closure/shared-contracts/atlas';
import type { CommandResult } from '@closure/shared-contracts/atlas';
import type { AtlasRepositoryPort, RepositoryDelivery } from '@closure/shared-contracts/atlas';
import { readAtlasDocument, serializeAtlasDocument } from '@closure/shared-contracts/atlas';
import { cloneJson, createEmptyAtlas, stableStringify } from '@closure/shared-contracts/atlas';

/** Root adapts these calls to assertSafePath/assertWithinProject + withProjectLock +
 * registerSelfWrite + snapshotToLocalHistory + shared atomicWrite. No FS fallback.
 * compareAndSwapAtomic MUST compare immediately before replacement and preserve old
 * bytes on failure. The complete snapshot contains entity history and receipts. */
export interface AtlasStoragePort {
  /** atlas.json carries domain history; shell localHistory excludes JSON. */
  readonly historyMode?: 'domain-snapshot-only';
  assertSafeAtlasPath(projectId: string): Promise<void>;
  withProjectLock<T>(projectId: string, action: () => Promise<T>): Promise<T>;
  readRaw(projectId: string): Promise<string | null>;
  compareAndSwapAtomic(
    projectId: string,
    expectedRaw: string | null,
    nextRaw: string,
    beforeReplace: () => Promise<void>,
  ): Promise<boolean>;
  registerSelfWrite(projectId: string): Promise<void>;
  snapshotLocalHistory(projectId: string, previousRaw: string): Promise<void>;
  invalidateAfterCommit(projectId: string, revision: number): Promise<void>;
}
export class AtlasRepositoryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly preservedRaw?: string,
  ) {
    super(message);
    this.name = 'AtlasRepositoryError';
  }
}
export class PortAtlasRepository implements AtlasRepositoryPort {
  constructor(private readonly storage: AtlasStoragePort) {}
  private decode(raw: string | null, projectId: string): AtlasWorkspace {
    if (raw === null) return createEmptyAtlas(projectId);
    const result = readAtlasDocument(raw, projectId);
    if (result.status !== 'ok')
      throw new AtlasRepositoryError(
        result.status,
        'Atlas cannot be modified; preserve the original for recovery.',
        result.raw,
      );
    return result.workspace;
  }
  async read(projectId: string): Promise<AtlasWorkspace> {
    await this.storage.assertSafeAtlasPath(projectId);
    return this.storage.withProjectLock(projectId, async () =>
      this.decode(await this.storage.readRaw(projectId), projectId),
    );
  }
  async transact(
    projectId: string,
    project: (workspace: AtlasWorkspace) => CommandResult,
    signal?: AbortSignal,
  ): Promise<RepositoryDelivery> {
    await this.storage.assertSafeAtlasPath(projectId);
    return this.storage.withProjectLock(projectId, async () => {
      const previousRaw = await this.storage.readRaw(projectId);
      const previous = this.decode(previousRaw, projectId);
      const result = project(cloneJson(previous));
      const warnings: Diagnostic[] = [];
      if (result.workspace.projectId !== projectId)
        throw new AtlasRepositoryError(
          'project-mismatch',
          'Projection attempted a cross-project write.',
        );
      if (stableStringify(previous) === stableStringify(result.workspace))
        return { receipt: result.receipt, warnings };
      if (signal?.aborted)
        return {
          receipt: {
            ...result.receipt,
            status: 'cancelled',
            revision: previous.revision,
            changes: [],
            historyId: undefined,
            diagnostics: [
              {
                code: 'cancelled-before-commit',
                message: 'Cancelled before commit; no changes or receipts were saved.',
              },
            ],
          },
          warnings,
        };
      const nextRaw = serializeAtlasDocument(result.workspace);
      try {
        const committed = await this.storage.compareAndSwapAtomic(
          projectId,
          previousRaw,
          nextRaw,
          async () => {
            if (signal?.aborted)
              throw new AtlasRepositoryError(
                'cancelled-before-commit',
                'Cancelled before atomic replacement.',
              );
            if (
              this.storage.historyMode !== 'domain-snapshot-only' &&
              previousRaw !== null &&
              result.workspace.revision !== previous.revision
            ) {
              try {
                await this.storage.snapshotLocalHistory(projectId, previousRaw);
              } catch {
                warnings.push({
                  code: 'history-backup-failed',
                  message:
                    'Local safety snapshot failed; domain history travels with a successful atlas commit.',
                });
              }
            }
            await this.storage.registerSelfWrite(projectId);
            if (signal?.aborted)
              throw new AtlasRepositoryError(
                'cancelled-before-commit',
                'Cancelled before atomic replacement.',
              );
          },
        );
        if (!committed)
          return {
            receipt: {
              ...result.receipt,
              status: 'conflict',
              revision: previous.revision,
              changes: [],
              historyId: undefined,
              diagnostics: [
                {
                  code: 'storage-cas-conflict',
                  message: 'Atlas changed on disk; read it again before editing.',
                },
              ],
            },
            warnings,
          };
      } catch (error) {
        if (error instanceof AtlasInstallationUnknownError) throw error;
        const cancelled =
          error instanceof AtlasRepositoryError && error.code === 'cancelled-before-commit';
        return {
          receipt: {
            ...result.receipt,
            status: cancelled ? 'cancelled' : 'failed',
            revision: previous.revision,
            changes: [],
            historyId: undefined,
            diagnostics: [
              {
                code: error instanceof AtlasRepositoryError ? error.code : 'atomic-save-failed',
                message: error instanceof Error ? error.message : String(error),
              },
            ],
          },
          warnings,
        };
      }
      if (result.workspace.revision !== previous.revision) {
        try {
          await this.storage.invalidateAfterCommit(projectId, result.workspace.revision);
        } catch {
          warnings.push({
            code: 'invalidation-failed',
            message: 'Atlas committed; derived consumers must refresh from its revision.',
          });
        }
      }
      // A late cancellation cannot turn a durable commit into a cancelled receipt.
      return { receipt: result.receipt, warnings };
    });
  }
}
/** Replacement may have happened. Never claim the previous file is preserved. */
export class AtlasInstallationUnknownError extends AtlasRepositoryError {
  constructor(message: string) {
    super('native-save-unknown', message);
  }
}
