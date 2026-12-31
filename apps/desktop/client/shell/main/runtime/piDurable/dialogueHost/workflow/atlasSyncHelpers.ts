import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import type { AcceptedPublicationReader } from '../../../../narrativeTime/acceptedPatchTimes';
import {
  AtlasReadWork,
  installAtlasNativeHost,
  qualifyAtlasSyncSource,
} from '../../atlasHostProxy';
import { atlasSyncMeteredTx, resolveAtlasSyncProposalInTx } from '../../nativeAtlasSyncReview';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  captureNativeOriginalRequestRecord,
  type NativeOriginalRequestBookend,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import {
  withNativeReadonlyConnection,
  withNativeReadonlySnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { PiNativeLiveToolOccurrence, PiNativeOperationRef } from '@closure/shared-contracts';
import { resolve } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import type { createReadSourceUpdatePublication } from './readSourceUpdatePublication';
import type { createHostReadContextQuestions } from './readContextQuestions';

export function createAtlasSyncHelpers(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  tools: HostToolsAndProjection,
  deps: {
    readSourceUpdatePublication: ReturnType<typeof createReadSourceUpdatePublication>;
    readContextQuestions: ReturnType<typeof createHostReadContextQuestions>;
  },
) {
  const {
    actor,
    assertProject,
    completedRootReadPurpose,
    exactOperationBindingInTx,
    mutable,
    projectPath,
  } = kernel;
  const {
    assertLiveOwnerLease,
    captureOriginalRequestBookend,
    chapterOperationKey,
    readConfiguredOriginInTx,
  } = enhanced;
  const { assertDocumentOwnerCurrent, documentWorkIdentity, heldAtlasInstallation } = tools;
  const { readSourceUpdatePublication, readContextQuestions } = deps;
  const atlasSyncHeld = (signal: AbortSignal) => {
    const held = mutable.state,
      identity = documentWorkIdentity();
    if (!held || held.closed || mutable.closing || mutable.restoreOwner)
      throw new Error('native-atlas-sync-held-owner-required');
    const assertHeld = () => {
      signal.throwIfAborted();
      if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-sync-held-owner-changed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity);
    };
    assertHeld();
    // Delay the actual installation (including its project read) until the
    // genuine parent guard exists. Its native writer keeps this same capture.
    const installNative = (assertParentCurrent: () => void) =>
      installAtlasNativeHost({
        runtime: held.runtime,
        actor,
        context: held.context,
        projectId: identity.registryId,
        capture: {
          projectPath,
          signal,
          assertCurrent: () => {
            assertHeld();
            assertParentCurrent();
          },
        },
      });
    const publication: AcceptedPublicationReader = (selector, original, finalRead) =>
      readSourceUpdatePublication(
        selector,
        finalRead,
        {
          source: 'user',
          signal: original.signal,
          assertCurrent: async () => {
            assertHeld();
            await original.assertCurrent();
            assertHeld();
          },
        },
        original.work,
      );
    return { held, installNative, publication, assertHeld };
  };
  // Readonly is a write-policy mode, not author H/POV authority. Reopen the
  // actual native question/answer and ancestors before any authored Atlas read.
  const captureAtlasSyncParentRead = async (
    held: ReturnType<typeof atlasSyncHeld>,
    operation: PiNativeOperationRef,
    toolOccurrence: import('@closure/shared-contracts').PiNativeLiveToolOccurrence | undefined,
    work: AtlasReadWork,
    original: NativeOriginalRequestBookend,
  ) => {
    const historical = <T>(read: () => T): T => {
      const purpose = { operationKey: nativeSourceHash(operation), active: true };
      try {
        return completedRootReadPurpose.run(purpose, read);
      } finally {
        purpose.active = false;
      }
    };
    const assertOwnerOriginal = (currentWork = work) => {
      currentWork.charge('sourceReads');
      held.assertHeld();
      original.assertCurrent();
      withNativeReadonlySnapshot(projectPath, (tx) => held.held.runtime.owner.guard(tx));
    };
    const unavailable = (
      phase: 'async' | 'sync',
      resolution: Extract<
        import('@closure/shared-contracts').NativeReadContextResolution,
        { status: 'unavailable' }
      >,
    ): never => {
      // The generic resolver has already classified this evidence. Preserve it;
      // unavailable is never evidence of a qualified but insufficient H/POV/T.
      const error = new Error(
        'native-atlas-sync-parent-read-unavailable:' + phase + ':' + resolution.reason,
      );
      error.cause = resolution;
      throw error;
    };
    assertOwnerOriginal();
    const initial =
      toolOccurrence !== undefined
        ? await readContextQuestions.resolve({ operation, toolOccurrence })
        : await (async () => {
            const purpose = { operationKey: nativeSourceHash(operation), active: true };
            try {
              return await completedRootReadPurpose.run(purpose, () =>
                readContextQuestions.resolve({ operation }),
              );
            } finally {
              purpose.active = false;
            }
          })();
    // Recheck outside the resolver catch before classifying any result.
    assertOwnerOriginal();
    if (initial.status !== 'qualified') return unavailable('async', initial);
    const take = (currentWork = work) =>
      withNativeReadonlyConnection(projectPath, () => {
        assertOwnerOriginal(currentWork);
        const resolved = withNativeReadonlySnapshot(projectPath, (tx) => {
          held.assertHeld();
          held.held.runtime.owner.guard(tx);
          const resolve = () =>
            readContextQuestions.resolveInTx(atlasSyncMeteredTx(tx, currentWork), {
              operation,
              toolOccurrence,
            });
          return toolOccurrence !== undefined ? resolve() : historical(resolve);
        });
        // Re-throw exhausted/aborted work and actual owner/original failures
        // outside resolveInTx's existing generic unavailable catch.
        assertOwnerOriginal(currentWork);
        if (resolved.status !== 'qualified') return unavailable('sync', resolved);
        if (
          resolved.context.h.kind !== 'whole-book-author-plan' ||
          resolved.context.pov.kind !== 'author' ||
          resolved.context.provenance.source !== 'native-question' ||
          !resolved.context.binding ||
          resolved.context.t.kind !== 'unknown' ||
          resolved.context.t.reason !== 'author-story-time-unspecified'
        )
          throw new Error('native-atlas-sync-author-whole-parent-required');
        return resolved.context;
      });
    const expected = nativeSourceHash(take());
    if (expected !== nativeSourceHash(initial.context))
      throw new Error('native-atlas-sync-parent-read-changed');
    return (currentWork = work) => {
      if (nativeSourceHash(take(currentWork)) !== expected)
        throw new Error('native-atlas-sync-parent-read-changed');
    };
  };
  const atlasSyncLive = async (
    input: {
      operation: PiNativeOperationRef;
      toolOccurrence: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
      signal: AbortSignal;
    },
    tool: string,
    work: AtlasReadWork,
  ) => {
    assertProject(input.operation.projectPath);
    if (input.toolOccurrence.toolName !== tool) throw new Error('native-atlas-sync-live-purpose');
    const held = atlasSyncHeld(input.signal),
      original = captureOriginalRequestBookend({
        ...input.operation,
        toolOccurrence: input.toolOccurrence,
      });
    const assertParentRead = await captureAtlasSyncParentRead(
      held,
      input.operation,
      input.toolOccurrence,
      work,
      original,
    );
    const nativeOriginal = original;
    const scopedOriginal: NativeOriginalRequestBookend = {
      original: nativeOriginal.original,
      assertCurrent: assertParentRead,
    };
    // installNative rechecks this original/parent before its first actual read.
    return {
      ...held,
      native: held.installNative(scopedOriginal.assertCurrent),
      original: scopedOriginal,
      // A later validation request gets its own bound; zero-argument source guards keep work.
      validateParentRequest: () => assertParentRead(new AtlasReadWork(input.signal)),
    };
  };
  const atlasSyncSource = async (
    input: {
      proposal: import('@closure/shared-contracts').PiNativeAtlasSyncProposalLocator;
      signal: AbortSignal;
      parentOccurrence?: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
      parentOriginal?: NativeOriginalRequestBookend;
    },
    work = new AtlasReadWork(input.signal),
  ) => {
    const held = atlasSyncHeld(input.signal);
    if (input.parentOccurrence && !input.parentOriginal)
      throw new Error('native-atlas-sync-live-parent-bookend-required');
    const original =
      input.parentOriginal ??
      captureNativeOriginalRequestRecord({ ...input.proposal.native.operation, actor });
    // Live child preparation already owns this freshly reading parent guard and
    // the same work. Historical reads capture their actual persisted parent here.
    const assertParentRead =
      input.parentOriginal?.assertCurrent ??
      (await captureAtlasSyncParentRead(
        held,
        input.proposal.native.operation,
        input.parentOccurrence,
        work,
        original,
      ));
    const native = held.installNative(assertParentRead);
    const resolved = withNativeReadonlySnapshot(projectPath, (tx) =>
      resolveAtlasSyncProposalInTx(
        tx,
        {
          operation: input.proposal.native.operation,
          occurrence: input.proposal.native.occurrence,
          commandSha256: input.proposal.commandSha256,
          basisSha256: input.proposal.basisSha256,
        },
        work,
      ),
    );
    if (nativeSourceHash(resolved.locator) !== nativeSourceHash(input.proposal))
      throw new Error('native-atlas-sync-proposal-locator-changed');
    // Qualification now retains the actual scoped read original itself. Reuse its
    // real guards rather than adding another post-qualification scope wrapper.
    const source = await qualifyAtlasSyncSource({
      installation: native,
      command: resolved.proposal.command,
      selection: resolved.proposal.selection,
      readAcceptedPublication: held.publication,
      work,
    });
    held.assertHeld();
    source.assertSourcesCurrent();
    held.assertHeld();
    if (nativeSourceHash(source.proposal) !== nativeSourceHash(resolved.proposal))
      throw new Error('native-atlas-sync-source-cut-changed');
    return { ...held, native, source, resolved, work };
  };
  return { atlasSyncHeld, atlasSyncLive, atlasSyncSource };
}
