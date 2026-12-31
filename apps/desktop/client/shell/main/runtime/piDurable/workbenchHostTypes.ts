import type { SourceLifecycleReadPort } from '@closure/shared-contracts/contracts/source-lifecycle';
import type { Context } from '@earendil-works/chord/context';
import type { NativeDialoguePorts, WorkbenchAuthority } from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { WorkbenchInputLine } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputLine';
import type { createReadContextQuestions } from '@closure/pi-runtime-host/runtime/piDurable/readContextQuestions';

export interface WorkbenchHost {
  runtime: ClosurePiDurableRuntime;
  context: Context;
  activeTurns: ReadonlyMap<string, unknown>;
}

export interface WorkbenchHostOptions {
  readContextQuestions?: Pick<
    ReturnType<typeof createReadContextQuestions>,
    'pending' | 'answer' | 'publishManual' | 'resolveManual'
  >;
  projectPath: string;
  actor: string;
  now: () => number;
  sources?: SourceLifecycleReadPort;
  bootstrapArchiveOwner: (sessionId: string) => Promise<void>;
  prepareEffect: (conversationId: string, requestId: string) => Promise<unknown>;
  qualifySupplement: (conversationId: string) => void;
  host: () => Promise<WorkbenchHost>;
  workId: () => string;
  inputs: WorkbenchInputLine;
}

export type WorkbenchHostPorts = Pick<
  NativeDialoguePorts,
  | 'archiveNativeWorkbenchLegacyReview'
  | 'readNativeWorkbenchCheckpointHistory'
  | 'listNativeWorkbenchMessages'
  | 'browseNativeWorkbenchDrafts'
  | 'readNativeWorkbenchPolicy'
  | 'migrateNativeWorkbenchHistory'
  | 'readNativeWorkbenchTarget'
  | 'readNativeWorkbench'
  | 'requestNativeWorkbenchExecution'
  | 'answerNativeWorkbenchExecution'
  | 'revokeNativeWorkbenchExecution'
  | 'readNativeWorkbenchDiscussion'
  | 'writeNativeWorkbenchDraft'
  | 'readNativeWorkbenchDraft'
  | 'discoverNativeWorkbenchDrafts'
  | 'sendNativeWorkbenchMessage'
  | 'readNativeWorkbenchMessage'
  | 'cancelNativeWorkbenchMessage'
  | 'controlNativeWorkbenchTask'
  | 'assertNativeWorkbenchEffect'
  | 'prepareNativeWorkbenchEffect'
> & {
  setNativeWorkbenchMode(input: {
    projectPath: string;
    sessionId: string;
    state: 'discussion' | 'execution';
  }): Promise<WorkbenchAuthority>;
};
