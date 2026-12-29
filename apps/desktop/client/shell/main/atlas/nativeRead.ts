import { NarrativeReadScope, type NarrativeReadWork } from '../db/narrativeReadQualification';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import {
  readAcceptedPatchTimes,
  type AcceptedPublicationReader,
  type ActualTimeRead,
  type AcceptedPatchTimeWork,
} from '../narrativeTime/acceptedPatchTimes';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { createAtlasHistoricalQualification } from './qualification';
import type { ReadScope, AuthorityRef } from '@closure/shared-contracts/atlas';
import type { AtlasBindingRead } from './bindingTargets';

/** Same finite request budget includes native reads, actual proof and final guards. */
export class AtlasReadWork implements AcceptedPatchTimeWork {
  private used = 0;
  readonly deadline = Date.now() + 60_000;
  constructor(readonly signal: AbortSignal) {}
  get remaining() {
    return 30_000 - this.used;
  }
  charge(_kind: Parameters<NarrativeReadWork['charge']>[0]) {
    this.signal.throwIfAborted();
    if (!this.remaining || Date.now() >= this.deadline) throw new Error('atlas-read-budget');
    this.used++;
  }
  read<T>(read: () => T): T {
    this.charge('sourceReads');
    return read();
  }
}

/** Genuine native host only. Model/renderer JSON never constructs the read context. */
export async function openAtlasNativeRead(input: {
  projectId: string;
  host: ToolHandlerContext;
  work?: AtlasReadWork;
  bindingRead?: AtlasBindingRead;
  readAcceptedPublication: AcceptedPublicationReader;
  selection: Omit<ReadScope, 'projectId' | 'storyCut' | 'chapterCut' | 'viewpoint'>;
}) {
  const work = input.work ?? new AtlasReadWork(input.host.abort);
  const native = await NarrativeReadScope.open(input.projectId, input.host, work);
  const context = native.context;
  if (context.h.kind === 'unavailable' || context.pov.kind === 'unavailable')
    throw new Error('atlas-native-scope-unavailable');
  const ref = (authority: string, payload: AuthorityRef['payload']): AuthorityRef => ({
    authority,
    id: context.contextSha256,
    revision: nativeSourceHash(payload),
    payload,
  });
  const scope: ReadScope = {
    ...input.selection,
    projectId: input.projectId,
    chapterCut: ref('closure:native-h', { h: context.h, order: context.presentationOrder }),
    storyCut: ref('closure:native-t', context.t),
    viewpoint: ref('closure:native-pov', context.pov),
  };
  const assertCurrent = async () => {
    work.charge('sourceReads');
    await native.revalidate();
    work.charge('sourceReads');
    native.assertSourcesCurrent();
  };
  let actual: ActualTimeRead | undefined;
  if (context.t.kind === 'actual-ordinal-bound')
    actual = await readAcceptedPatchTimes({
      scope: native,
      work,
      readAcceptedPublication: input.readAcceptedPublication,
      assertOriginal: assertCurrent,
    });
  const qualification = createAtlasHistoricalQualification({
    native,
    work,
    scope,
    actual,
    assertCurrent,
    bindingRead: input.bindingRead,
  });
  if (actual) {
    await assertCurrent();
    actual.assertCurrent();
  } else {
    work.charge('sourceReads');
    native.assertSourcesCurrent();
  }
  return { native, scope, qualification, work, actual, assertCurrent };
}

registerPiDurableHostPorts({ atlas: { AtlasReadWork } });
