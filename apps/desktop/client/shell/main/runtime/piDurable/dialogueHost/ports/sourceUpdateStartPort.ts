import { nativeSourceHash } from '../../nativeOperationTool';
import { assertNativeSourceUpdateCurrentInTx } from '../../sourceUpdateActions';
import {
  findSourceUpdateResumeDetached,
  projectNativeSourceUpdateInTx,
  readNativeSourceUpdateDetached,
} from '../../sourceUpdateRead';
import {
  readSourceUpdateActionHistoryInTx,
  type SourceUpdateResumePlan,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import { sessionRefusal } from '../types/ownerGuards';
import {
  type PiNativeOperationOneShotInput,
  workbenchSourceUpdateStartInputSchema,
  type WorkbenchSourceUpdateView,
} from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import { executeSourceUpdateRun } from './sourceUpdateStartExecution';

export function createSourceUpdateStartPort(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, 'startNativeSourceUpdate'> {
  const { actor, assertProject, ensureHost, projectPath, sourceUpdateExecutions } = deps.kernel;
  const { sourceUpdateResumePlanInTx, sourceUpdateValidate } = deps.workflow;
  return {
    async startNativeSourceUpdate(input) {
      workbenchSourceUpdateStartInputSchema.parse(input);
      assertProject(input.operation.projectPath);
      input = structuredClone(input);
      const key = nativeSourceHash(input.operation),
        active = sourceUpdateExecutions.get(key);
      if (active) {
        if (active.packetHash !== input.expectedPacketHash)
          return sessionRefusal('native-source-update-packet-conflict');
        if (input.resumeActionId !== undefined && active.resumeActionId !== input.resumeActionId)
          return sessionRefusal('native-source-update-resume-in-progress');
        if (active.promise) return active.promise;
        return sessionRefusal('native-source-update-start-in-progress');
      }
      const detached = readNativeSourceUpdateDetached(
        { operation: input.operation, limit: 1 },
        actor,
      );
      if (detached.packetHash !== input.expectedPacketHash)
        return sessionRefusal('native-source-update-packet-conflict');
      if (
        input.resumeActionId === undefined &&
        findSourceUpdateResumeDetached(input.operation, undefined, actor)
      )
        return detached;
      if (input.resumeActionId !== undefined) {
        // Read-only targeted lookup uses native committed claims, not a cached
        // successful Promise. Never open a Harness to acknowledge an old action.
        const known = findSourceUpdateResumeDetached(input.operation, input.resumeActionId, actor);
        if (known) return detached;
      }
      const host = await ensureHost();
      const initial = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const history = readSourceUpdateActionHistoryInTx(tx, input.operation, actor);
        const original = history.original;
        if (original.packetHash !== input.expectedPacketHash)
          return sessionRefusal('native-source-update-packet-conflict');
        if (input.resumeActionId !== undefined) {
          if (history.resumes.some((item) => item.data.resumeActionId === input.resumeActionId))
            return {
              history: projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
            };
          if (!history.initial || !history.terminal)
            return sessionRefusal('native-source-update-resume-unclosed-original');
          if (['completed', 'stopped'].includes(String(history.terminal.data.state)))
            return sessionRefusal('native-source-update-resume-not-needed');
          return {
            original,
            plan: sourceUpdateResumePlanInTx(tx, input.operation, original.packetHash),
            previousResultEntryId: String(history.terminal.id),
          };
        }
        if (history.initial)
          return {
            history: projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
          };
        return { original: assertNativeSourceUpdateCurrentInTx(tx, { ...input, actor }) };
      });
      if (initial.history) return initial.history;
      const original = initial.original!;
      const validate = sourceUpdateValidate(original.artifact, input.operation);
      await validate();
      const raced = sourceUpdateExecutions.get(key);
      if (raced) {
        if (
          raced.packetHash !== input.expectedPacketHash ||
          raced.resumeActionId !== input.resumeActionId
        )
          return sessionRefusal('native-source-update-resume-in-progress');
        if (raced.promise) return raced.promise;
        return sessionRefusal('native-source-update-start-in-progress');
      }
      const nonce = randomUUID();
      const owner: {
        nonce: string;
        packetHash: string;
        resumeActionId?: string;
        plan?: SourceUpdateResumePlan;
        retryCapture?: PiNativeOperationOneShotInput['modelRetryCapture'];
        promise?: Promise<WorkbenchSourceUpdateView>;
      } = {
        nonce,
        packetHash: original.packetHash,
        ...(input.resumeActionId === undefined
          ? {}
          : { resumeActionId: input.resumeActionId, plan: initial.plan }),
      };
      sourceUpdateExecutions.set(key, owner);
      const run = () =>
        executeSourceUpdateRun({
          deps,
          host,
          input,
          original,
          initial,
          nonce,
          key,
          owner,
          validate,
        });
      owner.promise = run().finally(() => {
        if (sourceUpdateExecutions.get(key) === owner) sourceUpdateExecutions.delete(key);
      });
      return owner.promise;
    },
  };
}
