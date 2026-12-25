import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import type {
  NativeReadContext,
  PiNativeConsumedFileState,
  PiNativeEnhancedGoalConsumer,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { ToolExecuteRequest } from '../../ipc/toolExecution';
import type { ToolExecuteResponse, ToolHandlerContext } from '../../ipc/toolHandlers/types';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';

/** Private consumption adapter, not a file grant or a production reader. The
 * original provider must prepare the proof and the real read_file handler must
 * consume it before its existing final source-occurrence delivery assertion. */
export type NativeEnhancedDynamicMaterialRead = Parameters<
  Parameters<
    NonNullable<PiNativeEnhancedGoalConsumer['prepareSolverTools']>
  >[0]['readProjectReference']
>[0];

export interface NativeEnhancedDynamicMaterialPreparedRead {
  readonly operation: PiNativeOperationRef;
  readonly toolOccurrence: NativeEnhancedDynamicMaterialRead['toolOccurrence'];
  /** Actual native ancestry, including this operation, its solver and original
   * root. The provider resolves native rows; supplied locators are not proof. */
  readonly lineage: readonly PiNativeOperationRef[];
  /** Exact requested operand, qualified by the original project guard. Its
   * physical target/identity and containment remain part of assertCurrent. */
  readonly fullPath: string;
  /** Actually qualified original H/T/POV scope, not a transported expected hash. */
  readonly readContext: NativeReadContext;
  /** Complete bytes and same-descriptor fingerprint, before any decoding or
   * paging. No UTF-8-only or arbitrary byte-window restriction is added here. */
  readonly bytes: Uint8Array;
  readonly source: PiNativeConsumedFileState;
  /** Synchronous live proof of the exact same-root ancestry, occurrence, read scope,
   * permission, physical file and original project-file provenance. The host
   * must exclude this goal, failed drafts and private history by persisted
   * provenance/effects, not by classifying the text. Newly discovered project
   * material needs no previous normal read. No origin string grants access. */
  readonly assertCurrent: () => void;
}

export interface NativeEnhancedDynamicMaterialDeps {
  readonly rootOperation: PiNativeOperationRef;
  readonly solverOperation: PiNativeOperationRef;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => Promise<void>;
  /** Original provider privately consumes and qualifies the complete operand
   * before visibility is asked. Nothing has been delivered to the solver yet.
   * Missing provenance must reject; a matching path/hash alone cannot qualify. */
  readonly prepareRead: (
    input: NativeEnhancedDynamicMaterialRead & {
      readonly rootOperation: PiNativeOperationRef;
      readonly solverOperation: PiNativeOperationRef;
      readonly signal: AbortSignal;
    },
  ) => Promise<NativeEnhancedDynamicMaterialPreparedRead>;
  /** Must invoke the original host handleToolExecute(read_file), retaining its
   * operand classification, native scope requalification and final delivery. */
  readonly executeReadFile: (request: ToolExecuteRequest) => Promise<ToolExecuteResponse>;
}

export type NativeEnhancedDynamicMaterialFileRead = NativeEnhancedDynamicMaterialRead & {
  readonly offset?: number;
  readonly limit?: number;
};
interface Consumption {
  readonly owner: object;
  readonly projectPath: string;
  readonly fullPath: string;
  readonly input: NativeEnhancedDynamicMaterialFileRead;
  readonly paramsHash: string;
  readonly proof: NativeEnhancedDynamicMaterialPreparedRead;
  readonly bytes: Buffer;
  readonly signal: AbortSignal;
  open: boolean;
  consumedBytes?: Buffer;
  delivered: boolean;
  deliveryFailure?: { readonly cause: unknown };
}
const consumption = new AsyncLocalStorage<Consumption>();
const pathKey = (value: string) => foldPathForDenyOrKey(path.resolve(value));
const sameOperation = (left: PiNativeOperationRef, right: PiNativeOperationRef) =>
  pathKey(left.projectPath) === pathKey(right.projectPath) &&
  left.sessionId === right.sessionId &&
  left.originalRequestId === right.originalRequestId;
const bytesHash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function assertConsumptionCurrent(frame: Consumption): void {
  frame.signal.throwIfAborted();
  if (!frame.open) throw new Error('native-enhanced-material-consumption-closed');
  // A Promise-returning assertion cannot protect the synchronous final gate.
  const result: unknown = frame.proof.assertCurrent();
  if (result !== undefined) throw new Error('native-enhanced-material-synchronous-proof-required');
  if (
    bytesHash(frame.bytes) !== frame.proof.source.sha256 ||
    (frame.consumedBytes !== undefined &&
      bytesHash(frame.consumedBytes) !== frame.proof.source.sha256)
  ) {
    throw new Error('native-enhanced-material-bytes-changed');
  }
}

/** Call only AFTER read_file's existing operand/H/T/POV classification. Feed
 * these same bytes to its ordinary decoder. Undefined means no prepared read;
 * an active mismatched read throws rather than falling back to an unbound read.
 * The existing ToolExecution final gate invokes the composed assertion. Neither
 * successful output nor a numbered/paged string is a full-file receipt. */
export function consumeNativeEnhancedDynamicMaterialFile(
  context: ToolHandlerContext,
  fullPath: string,
): Buffer | undefined {
  const frame = consumption.getStore();
  if (!frame) return undefined;
  assertConsumptionCurrent(frame);
  const ref = context.nativeTurnReference;
  if (
    pathKey(context.projectDir) !== pathKey(frame.projectPath) ||
    pathKey(fullPath) !== pathKey(frame.fullPath) ||
    context.abort !== frame.signal ||
    (ref?.sessionId ?? context.sessionId) !== frame.input.operation.sessionId ||
    ref?.originalRequestId !== frame.input.operation.originalRequestId ||
    nativeDecisionIdentity(ref?.toolOccurrence ?? null) !==
      nativeDecisionIdentity(frame.input.toolOccurrence) ||
    nativeDecisionIdentity(context.readContext ?? null) !==
      nativeDecisionIdentity(frame.proof.readContext) ||
    nativeDecisionIdentity(context.params) !== frame.paramsHash ||
    frame.consumedBytes !== undefined
  ) {
    throw new Error('native-enhanced-material-consumer-mismatch');
  }
  const bytes = Buffer.from(frame.bytes);
  frame.consumedBytes = bytes;
  const previous = context.assertSourceOccurrenceDelivery;
  context.assertSourceOccurrenceDelivery = () => {
    try {
      previous?.();
      assertConsumptionCurrent(frame);
      frame.delivered = true;
    } catch (cause) {
      // ToolExecution turns final assertion errors into a refusal. Keep the
      // actual cause private so the owner still receives control/source errors.
      frame.deliveryFailure = { cause };
      throw cause;
    }
  };
  return bytes;
}

export function createNativeEnhancedDynamicMaterial(deps: NativeEnhancedDynamicMaterialDeps): {
  readonly qualifyFile: (projectPath: string, fullPath: string) => boolean;
  readonly readFile: (
    input: NativeEnhancedDynamicMaterialFileRead,
    execute?: () => Promise<ToolExecuteResponse>,
  ) => Promise<ToolExecuteResponse>;
  readonly readProjectReference: Parameters<
    NonNullable<PiNativeEnhancedGoalConsumer['prepareSolverTools']>
  >[0]['readProjectReference'];
} {
  const owner = {};
  const rootOperation = Object.freeze({ ...deps.rootOperation });
  const solverOperation = Object.freeze({ ...deps.solverOperation });
  const assertCurrent = async () => {
    deps.signal.throwIfAborted();
    await deps.assertCurrent();
    deps.signal.throwIfAborted();
  };
  const performRead = async (
    requested: NativeEnhancedDynamicMaterialFileRead,
    execute?: () => Promise<ToolExecuteResponse>,
  ) => {
    const input: NativeEnhancedDynamicMaterialFileRead = {
      ...requested,
      operation: { ...requested.operation },
      toolOccurrence: { ...requested.toolOccurrence },
    };
    await assertCurrent();
    if (
      pathKey(input.operation.projectPath) !== pathKey(rootOperation.projectPath) ||
      pathKey(solverOperation.projectPath) !== pathKey(rootOperation.projectPath)
    ) {
      throw new Error('native-enhanced-material-project-mismatch');
    }
    const prepared = await deps.prepareRead({
      ...input,
      rootOperation,
      solverOperation,
      signal: deps.signal,
    });
    await assertCurrent();
    const proof: NativeEnhancedDynamicMaterialPreparedRead = {
      ...prepared,
      operation: { ...prepared.operation },
      toolOccurrence: { ...prepared.toolOccurrence },
      lineage: prepared.lineage.map((operation) => ({ ...operation })),
      readContext: structuredClone(prepared.readContext),
      source: structuredClone(prepared.source),
    };
    const fullPath = path.resolve(input.operation.projectPath, input.path);
    const relative = path.relative(rootOperation.projectPath, proof.fullPath);
    const first = relative.split(path.sep)[0]?.toLowerCase();
    if (
      !path.isAbsolute(proof.fullPath) ||
      pathKey(fullPath) !== pathKey(proof.fullPath) ||
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      first === WORKSPACE_DIRECTORY_NAME.toLowerCase() ||
      first === LEGACY_WORKSPACE_DIRECTORY_NAME.toLowerCase() ||
      !sameOperation(proof.operation, input.operation) ||
      nativeDecisionIdentity(proof.toolOccurrence) !==
        nativeDecisionIdentity(input.toolOccurrence) ||
      pathKey(proof.readContext.projectPath) !== pathKey(rootOperation.projectPath) ||
      ![rootOperation, solverOperation, input.operation].every((operation) =>
        proof.lineage.some((entry) => sameOperation(entry, operation)),
      )
    ) {
      throw new Error('native-enhanced-material-proof-mismatch');
    }
    const bytes = Buffer.from(prepared.bytes);
    if (
      !proof.source.fingerprint ||
      proof.source.sha256 !== bytesHash(bytes) ||
      BigInt(proof.source.fingerprint.size) !== BigInt(bytes.length)
    ) {
      throw new Error('native-enhanced-material-full-bytes-required');
    }
    const params = {
      filePath: input.path,
      ...(input.offset === undefined ? {} : { offset: input.offset }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    };
    const frame: Consumption = {
      owner,
      projectPath: rootOperation.projectPath,
      fullPath,
      input,
      paramsHash: nativeDecisionIdentity(params),
      proof,
      bytes,
      signal: deps.signal,
      open: true,
      delivered: false,
    };
    return consumption.run(frame, async () => {
      try {
        assertConsumptionCurrent(frame);
        const response = execute
          ? await execute()
          : await deps.executeReadFile({
              toolId: 'read_file',
              params,
              projectDir: input.operation.projectPath,
              sessionId: input.operation.sessionId,
              abort: deps.signal,
              nativeTurnReference: {
                sessionId: input.operation.sessionId,
                originalRequestId: input.operation.originalRequestId,
                toolOccurrence: input.toolOccurrence,
              },
            });
        if (frame.deliveryFailure) throw frame.deliveryFailure.cause;
        await assertCurrent();
        assertConsumptionCurrent(frame);
        if (response.metadata?.ok === false || !frame.consumedBytes || !frame.delivered) {
          throw new Error('native-enhanced-material-delivery-unproved');
        }
        return { response, content: decodeFileToUtf8(bytes) };
      } finally {
        frame.open = false;
      }
    });
  };
  return {
    qualifyFile: (projectPath, fullPath) => {
      const frame = consumption.getStore();
      if (
        !frame ||
        frame.owner !== owner ||
        pathKey(projectPath) !== pathKey(frame.projectPath) ||
        pathKey(fullPath) !== pathKey(frame.fullPath)
      )
        return false;
      assertConsumptionCurrent(frame);
      return true;
    },
    readFile: async (input, execute) => {
      // Project references enter handleToolExecute again under their exact active
      // proof. Run that same handler once, retaining its final delivery gate.
      if (execute && consumption.getStore()?.owner === owner) return execute();
      return (await performRead(input, execute)).response;
    },
    readProjectReference: async (input) => (await performRead(input)).content,
  };
}
