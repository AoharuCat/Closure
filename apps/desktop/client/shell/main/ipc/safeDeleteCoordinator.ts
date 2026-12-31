import { shell } from 'electron';
import { createDomainActionRegistrar } from '../security/domainAction';
import { previewDeleteImpact } from './safeDelete/analysisSignals';
import { executeChapterRollback } from './safeDelete/executeChapterRollback';
import { executeSafeDelete } from './safeDelete/executeEntityAndAssetDelete';
import { listTrashEntries, restoreTrashEntry } from './safeDelete/trashListAndRestore';
import {
  executeChapterRollbackInputSchema,
  executeSafeDeleteInputSchema,
  isPlainRecord,
  listTrashEntriesInputSchema,
  previewDeleteImpactInputSchema,
  restoreTrashEntryInputSchema,
  SAFE_DELETE_IPC_CHANNELS,
  type ExecuteChapterRollbackInput,
  type ExecuteSafeDeleteInput,
  type ListTrashEntriesInput,
  type PreviewDeleteImpactInput,
  type RestoreTrashEntryInput,
  type TrashProjectDirPort,
} from './safeDelete/typesAndSchemas';

const resolveSafeDeleteDualTrack = (_e: unknown, _p: unknown, raw: unknown) => {
  const rec = isPlainRecord(raw) ? raw : undefined;
  const targetChapterId =
    typeof rec?.targetChapterId === 'string' && rec.targetChapterId.trim()
      ? rec.targetChapterId.trim()
      : undefined;
  const targetEpisodeId =
    typeof rec?.targetEpisodeId === 'string' && rec.targetEpisodeId.trim()
      ? rec.targetEpisodeId.trim()
      : undefined;
  return {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(targetEpisodeId ? { targetEpisodeId } : {}),
    ...(rec?.readContext !== undefined ? { readContext: rec.readContext } : {}),
  };
};

export function registerSafeDeleteIpc(deps?: { trashProjectDir?: TrashProjectDirPort }): void {
  const hostTrashProjectDir: TrashProjectDirPort | undefined =
    deps?.trashProjectDir ??
    (typeof shell?.trashItem === 'function' ? (dir: string) => shell.trashItem(dir) : undefined);

  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    idempotent: false,
  });

  registrar.action<[PreviewDeleteImpactInput]>({
    channel: SAFE_DELETE_IPC_CHANNELS.previewImpact,
    schema: previewDeleteImpactInputSchema,
    sandboxWrite: 'allow',
    dualTrack: resolveSafeDeleteDualTrack,
    handler: (ctx, raw) => {
      const parsed = previewDeleteImpactInputSchema.parse(raw);
      return previewDeleteImpact({ ...parsed, allowAdult: ctx.allowAdult });
    },
  });

  registrar.action<[ExecuteSafeDeleteInput]>({
    channel: SAFE_DELETE_IPC_CHANNELS.executeSafe,
    schema: executeSafeDeleteInputSchema,
    sandboxWrite: (input) => (input?.dryRun ? 'allow' : 'write'),
    dualTrack: resolveSafeDeleteDualTrack,
    handler: (ctx, raw) => {
      const parsed = executeSafeDeleteInputSchema.parse(raw);
      return executeSafeDelete({
        ...parsed,
        allowAdult: ctx.allowAdult,
        ...(parsed.permanentDeleteConfirmed === true
          ? {}
          : hostTrashProjectDir
            ? { trashProjectDir: hostTrashProjectDir }
            : {}),
      });
    },
  });

  registrar.action<[ExecuteChapterRollbackInput]>({
    channel: SAFE_DELETE_IPC_CHANNELS.rollbackChapter,
    schema: executeChapterRollbackInputSchema,
    sandboxWrite: (input) => (input?.dryRun ? 'allow' : 'write'),
    dualTrack: resolveSafeDeleteDualTrack,
    handler: (ctx, raw) => {
      const parsed = executeChapterRollbackInputSchema.parse(raw);
      return executeChapterRollback({ ...parsed, allowAdult: ctx.allowAdult });
    },
  });

  registrar.action<[ListTrashEntriesInput]>({
    channel: SAFE_DELETE_IPC_CHANNELS.listTrash,
    schema: listTrashEntriesInputSchema,
    sandboxWrite: 'allow',
    dualTrack: resolveSafeDeleteDualTrack,
    handler: (ctx, raw) => {
      const parsed = listTrashEntriesInputSchema.parse(raw);
      return listTrashEntries({ ...parsed, allowAdult: ctx.allowAdult });
    },
  });

  registrar.action<[RestoreTrashEntryInput]>({
    channel: SAFE_DELETE_IPC_CHANNELS.restoreTrash,
    schema: restoreTrashEntryInputSchema,
    sandboxWrite: 'write',
    dualTrack: resolveSafeDeleteDualTrack,
    handler: (ctx, raw) => {
      const parsed = restoreTrashEntryInputSchema.parse(raw);
      return restoreTrashEntry({ ...parsed, allowAdult: ctx.allowAdult });
    },
  });
}
