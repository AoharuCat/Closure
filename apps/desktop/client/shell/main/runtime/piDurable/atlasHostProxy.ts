/**
 * Zero-value-import typed proxy bridging `runtime/piDurable/**` -> `atlas/**` via
 * `core/piDurableHostPorts.ts` (`AtlasHostPort`, blueprint §2.2 G5 #41).
 *
 * Uses `import type` ONLY from `atlas/*` so `runtime/piDurable` has zero static runtime
 * dependency on `atlas/`, unlocking both 0-SCC decoupling and lazy Atlas chunk loading.
 */
import {
  ATLAS_STEP_REVISION,
  AtlasSyncUnavailable,
  getPiDurableHostPorts,
  requireAtlasHostPort,
} from '@closure/shell-core/core/piDurableHostPorts';
import type * as AtlasActions from '../../atlas/nativeActions';
import type * as AtlasRead from '../../atlas/nativeRead';
import type * as AtlasSync from '../../atlas/syncReview';
import type * as AtlasProof from '../../atlas/agentOperationProof';
import type * as AtlasRecords from '../../atlas/agentOperationRecords';

export { ATLAS_STEP_REVISION, AtlasSyncUnavailable };
export type AtlasReadWork = AtlasRead.AtlasReadWork;
export type AtlasSyncSourceQualification = AtlasSync.AtlasSyncSourceQualification;
export type AtlasStepIdentity = AtlasProof.AtlasStepIdentity;
export type AtlasOuterIdentity = AtlasProof.AtlasOuterIdentity;
export type AtlasStoredOuterRow = AtlasRecords.AtlasStoredOuterRow;
export type AtlasAgentOperationResult = AtlasRecords.AtlasAgentOperationResult;

function requireAtlasMember<T>(name: string): T {
  const member = requireAtlasHostPort()[name];
  if (member === undefined) {
    throw new Error(`core-port-unregistered:piDurableHostPorts.atlas.${name}`);
  }
  return member as T;
}

function forwardFn<T extends (...args: never[]) => unknown>(name: string): T {
  return ((...args: unknown[]) =>
    requireAtlasMember<(...a: unknown[]) => unknown>(name)(...args)) as unknown as T;
}

// ── atlas/nativeActions ──
export const installAtlasNativeHost: typeof AtlasActions.installAtlasNativeHost =
  forwardFn('installAtlasNativeHost');

// ── atlas/nativeRead ──
export const AtlasReadWork = new Proxy(
  function () {} as unknown as typeof AtlasRead.AtlasReadWork,
  {
    construct(_target, args) {
      const Ctor = requireAtlasMember<typeof AtlasRead.AtlasReadWork>('AtlasReadWork');
      return Reflect.construct(Ctor, args);
    },
  },
);

// ── atlas/syncReview ──
export const atlasSyncBytesHash: typeof AtlasSync.atlasSyncBytesHash =
  forwardFn('atlasSyncBytesHash');
export const captureAtlasSyncCoverage: typeof AtlasSync.captureAtlasSyncCoverage = forwardFn(
  'captureAtlasSyncCoverage',
);
export const parseAtlasSyncRawOutput: typeof AtlasSync.parseAtlasSyncRawOutput =
  forwardFn('parseAtlasSyncRawOutput');
export const refuseAtlasSync: typeof AtlasSync.refuseAtlasSync = forwardFn('refuseAtlasSync');
export const qualifyAtlasSyncSource: typeof AtlasSync.qualifyAtlasSyncSource =
  forwardFn('qualifyAtlasSyncSource');

// ── atlas/agentOperationProof ──
export const requireAtlasOperation: typeof AtlasProof.requireAtlasOperation =
  forwardFn('requireAtlasOperation');
export const readCurrentRootAtlasGate: typeof AtlasProof.readCurrentRootAtlasGate = forwardFn(
  'readCurrentRootAtlasGate',
);
export const readAtlasBusinessApproval: typeof AtlasProof.readAtlasBusinessApproval = forwardFn(
  'readAtlasBusinessApproval',
);
export const atlasEnablingScope: typeof AtlasProof.atlasEnablingScope = new Proxy(
  {} as typeof AtlasProof.atlasEnablingScope,
  {
    get(_target, prop) {
      if (prop === 'getStore') {
        return () => {
          const store = getPiDurableHostPorts().atlas?.atlasEnablingScope as
            | typeof AtlasProof.atlasEnablingScope
            | undefined;
          return store ? store.getStore() : undefined;
        };
      }
      const store = requireAtlasMember<typeof AtlasProof.atlasEnablingScope>('atlasEnablingScope');
      const val = Reflect.get(store, prop, store);
      return typeof val === 'function' ? val.bind(store) : val;
    },
  },
);
export const readAtlasAcceptedProducer: typeof AtlasProof.readAtlasAcceptedProducer = forwardFn(
  'readAtlasAcceptedProducer',
);
export const readAtlasStepInTx: typeof AtlasProof.readAtlasStepInTx =
  forwardFn('readAtlasStepInTx');
export const atlasAcceptedCall: typeof AtlasProof.atlasAcceptedCall =
  forwardFn('atlasAcceptedCall');
export const armAtlasOperationGate: typeof AtlasProof.armAtlasOperationGate =
  forwardFn('armAtlasOperationGate');
export const atlasStepKeys: typeof AtlasProof.atlasStepKeys = forwardFn('atlasStepKeys');
export const isAtlasBootstrapOperationInput: typeof AtlasProof.isAtlasBootstrapOperationInput =
  forwardFn('isAtlasBootstrapOperationInput');
export const atlasStepSchema: typeof AtlasProof.atlasStepSchema = new Proxy(
  {} as typeof AtlasProof.atlasStepSchema,
  {
    get(_target, prop) {
      const schema = requireAtlasMember<typeof AtlasProof.atlasStepSchema>('atlasStepSchema');
      const val = Reflect.get(schema, prop, schema);
      return typeof val === 'function' ? val.bind(schema) : val;
    },
  },
);

// ── atlas/agentOperationRecords ──
export const readAtlasOuterProducer: typeof AtlasRecords.readAtlasOuterProducer =
  forwardFn('readAtlasOuterProducer');
export const isAtlasNativeProducer: typeof AtlasRecords.isAtlasNativeProducer = (producer) =>
  (producer.role === 'atlas-authoring' && producer.toolId === 'atlas_operation') ||
  (producer.role === 'atlas-design' && producer.toolId === 'atlas_edit');
export const readAtlasOuterRow: typeof AtlasRecords.readAtlasOuterRow =
  forwardFn('readAtlasOuterRow');
export const atlasExecutionResult: typeof AtlasRecords.atlasExecutionResult =
  forwardFn('atlasExecutionResult');
export const classifyAtlasOperationResultInTx: typeof AtlasRecords.classifyAtlasOperationResultInTx =
  forwardFn('classifyAtlasOperationResultInTx');
export const readAtlasSealedRefusalInTx: typeof AtlasRecords.readAtlasSealedRefusalInTx = forwardFn(
  'readAtlasSealedRefusalInTx',
);
export const sealAtlasAdmissionRefusal: typeof AtlasRecords.sealAtlasAdmissionRefusal = forwardFn(
  'sealAtlasAdmissionRefusal',
);
export const readAtlasPriorUnknownDeliveryInTx: typeof AtlasRecords.readAtlasPriorUnknownDeliveryInTx =
  forwardFn('readAtlasPriorUnknownDeliveryInTx');
export const readAtlasClaim: typeof AtlasRecords.readAtlasClaim = forwardFn('readAtlasClaim');
export const readAtlasInnerTerminalInTx: typeof AtlasRecords.readAtlasInnerTerminalInTx = forwardFn(
  'readAtlasInnerTerminalInTx',
);
export const readAtlasLink: typeof AtlasRecords.readAtlasLink = forwardFn('readAtlasLink');
export const qualifyAtlasOperationStoredState: typeof AtlasRecords.qualifyAtlasOperationStoredState =
  forwardFn('qualifyAtlasOperationStoredState');
export const qualifyAtlasStoredOccurrenceInTx: typeof AtlasRecords.qualifyAtlasStoredOccurrenceInTx =
  forwardFn('qualifyAtlasStoredOccurrenceInTx');
export const atlasTerminalSchema: typeof AtlasRecords.atlasTerminalSchema = new Proxy(
  {} as typeof AtlasRecords.atlasTerminalSchema,
  {
    get(_target, prop) {
      const schema =
        requireAtlasMember<typeof AtlasRecords.atlasTerminalSchema>('atlasTerminalSchema');
      const val = Reflect.get(schema, prop, schema);
      return typeof val === 'function' ? val.bind(schema) : val;
    },
  },
);
