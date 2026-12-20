import type { TaskPresetMutationResult } from '@closure/shared-contracts';
import { createDomainActionRegistrar } from '../security/domainAction';

/** Registers the task-preset local mark channel through the domain-action gate pipeline. */
export function registerTaskPresetLocalIpc(
  setTaskPresetLocal: (input: { name: string; local: boolean }) => TaskPresetMutationResult,
): void {
  const registrar = createDomainActionRegistrar({ frame: 'main', syncPrecheck: true });
  registrar.action<[{ name: string; local: boolean }], TaskPresetMutationResult>({
    channel: 'taskPresets:set-local',
    auth: 'frame-only',
    handler: (_context, input) => {
      if (
        typeof input !== 'object' ||
        input === null ||
        typeof input.name !== 'string' ||
        typeof input.local !== 'boolean'
      ) {
        throw new TypeError('taskPresets:set-local: expected { name: string; local: boolean }');
      }
      return setTaskPresetLocal({ name: input.name, local: input.local });
    },
  });
}
