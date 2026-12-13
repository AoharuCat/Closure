import {
  FOCUSED_REPAIR_CHANNELS,
  focusedRepairCommitInputSchema,
  focusedRepairPreviewInputSchema,
  focusedRepairUndoInputSchema,
  type FocusedRepairCommitInput,
  type FocusedRepairCommitResult,
  type FocusedRepairPreviewInput,
  type FocusedRepairPreviewResult,
  type FocusedRepairUndoInput,
  type FocusedRepairUndoResult,
} from '@closure/shared-contracts';
import {
  commitFocusedStateRepair,
  previewFocusedStateRepair,
  resolveFocusedRepairDualTrackTarget,
  undoFocusedStateRepair,
  type FocusedRepairEngineDeps,
} from '../runtime/sourceUpdates/focusedStateRepairEngine';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';

export interface RegisterFocusedStateRepairIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly engineDeps?: Partial<FocusedRepairEngineDeps>;
}

/**
 * Register the 3 focused incremental repair IPC channels through the 6-gate domain action middleware:
 * - preview: `sandboxWrite: 'billing'`, `projectLock: false` (never holds write lock during LLM call)
 * - commit / undo: `sandboxWrite: 'write'`, `projectLock: true` (serialized under `withProjectLock`)
 */
export function registerFocusedStateRepairIpc(
  options: RegisterFocusedStateRepairIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    redactDto: true,
    ...options.registrarDefaults,
  });

  registrar.action<[FocusedRepairPreviewInput], FocusedRepairPreviewResult>({
    channel: FOCUSED_REPAIR_CHANNELS.preview,
    schema: focusedRepairPreviewInputSchema,
    sandboxWrite: 'billing',
    pathScope: 'write',
    dualTrack: (_event, _projectPath, input) => ({ targetChapterId: input.chapterId }),
    projectLock: false,
    handler: (ctx, input) =>
      previewFocusedStateRepair(
        input,
        {
          projectPath: ctx.projectPath ?? input.projectPath,
          allowAdult: ctx.allowAdult,
        },
        options.engineDeps,
      ),
  });

  registrar.action<[FocusedRepairCommitInput], FocusedRepairCommitResult>({
    channel: FOCUSED_REPAIR_CHANNELS.commit,
    schema: focusedRepairCommitInputSchema,
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: (_event, projectPath, input) =>
      resolveFocusedRepairDualTrackTarget(
        'proposal',
        projectPath ?? input.projectPath,
        input.proposalId,
      ) ?? 'resolve',
    projectLock: true,
    handler: (ctx, input) =>
      commitFocusedStateRepair(
        input,
        {
          projectPath: ctx.projectPath ?? input.projectPath,
          allowAdult: ctx.allowAdult,
        },
        options.engineDeps,
      ),
  });

  registrar.action<[FocusedRepairUndoInput], FocusedRepairUndoResult>({
    channel: FOCUSED_REPAIR_CHANNELS.undo,
    schema: focusedRepairUndoInputSchema,
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: (_event, projectPath, input) =>
      resolveFocusedRepairDualTrackTarget(
        'undo',
        projectPath ?? input.projectPath,
        input.undoToken,
      ) ?? 'resolve',
    projectLock: true,
    handler: (ctx, input) =>
      undoFocusedStateRepair(
        input,
        {
          projectPath: ctx.projectPath ?? input.projectPath,
          allowAdult: ctx.allowAdult,
        },
        options.engineDeps,
      ),
  });

  return registrar;
}
