/**
 * Pure constants and stateless parsers shared between `runtime/piDurable/**` and
 * `runtime/researchAuthor/**` (blueprint §2.2 G5 #40). Zero upward deps.
 */
import type {
  Json,
  PiNativeAuthorProfileAutoOperand,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '@closure/shell-core/core/piDurableLeafErrors';

export const OPERATION_REVISION = 'closure.operation';
export const OPERATION_ORIGIN_REVISION = 'closure.operation-origin';
export const CLOSURE_PI_HOST_SCHEMA_VERSION = 21;
export const NATIVE_TOOL_PRODUCER_REVISION = 'closure.native-tool-producer';
export const NATIVE_PROFILE_AUTO_ORIGIN = 'native-author-profile-auto';
export const LIVE_TOOL_ORIGIN_SCAN_LIMIT = 128;

export interface NativeToolProducer {
  readonly version: 1;
  readonly operation: PiNativeOperationRef;
  readonly role: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly invocationKey: string;
  readonly toolId: string;
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  readonly rootToolOccurrence?: PiNativeLiveToolOccurrence;
  readonly toolTaskId?: number;
  readonly generationTaskId?: number;
  readonly submissionId?: number;
  readonly lineage: readonly PiNativeOperationRef[];
  readonly params: Json;
  readonly profileAutoSource?: Json;
  /** Exact durable purpose-specific claim, only readonly chapter reader may carry it. */
  readonly discussionSource?: Json;
  /** Exact main-owned action claim; never a model tool capability. */
  readonly sourceUpdateSource?: Json;
}

export function parseNativeToolProducer(text: unknown): NativeToolProducer {
  const value = JSON.parse(typeof text === 'string' ? text : '') as unknown;
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.operation))
    throw new Error('native-operation-tool-producer-corrupt');
  const operation = value.operation;
  if (
    !['projectPath', 'sessionId', 'originalRequestId'].every(
      (key) => typeof operation[key] === 'string' && operation[key],
    ) ||
    ![
      'role',
      'conversationId',
      'requestId',
      'invocationKey',
      'toolId',
      'paramsHash',
      'manifestRevision',
    ].every((key) => typeof value[key] === 'string' && value[key]) ||
    !Array.isArray(value.lineage) ||
    !value.lineage.length ||
    value.lineage.length > 64 ||
    value.lineage.some(
      (ref) =>
        !isPlainObject(ref) ||
        !['projectPath', 'sessionId', 'originalRequestId'].every(
          (key) => typeof ref[key] === 'string' && ref[key],
        ),
    )
  )
    throw new Error('native-operation-tool-producer-corrupt');
  return value as unknown as NativeToolProducer;
}

export const nativeToolSessionId = (producer: NativeToolProducer): string =>
  `native-operation-tool:${producer.conversationId}:${producer.requestId}:${producer.role}:${producer.toolId}:${producer.invocationKey}`;

export function nativeProfileAutoOperand(
  producer: NativeToolProducer,
): PiNativeAuthorProfileAutoOperand {
  const value = producer.params;
  const target = isPlainObject(value) && isPlainObject(value.target) ? value.target : undefined;
  if (
    producer.role !== 'author-profile-auto' ||
    producer.toolId !== 'author_profile_update' ||
    !isPlainObject(producer.profileAutoSource) ||
    !isPlainObject(value) ||
    value.version !== 1 ||
    typeof value.note !== 'string' ||
    !value.note.trim() ||
    value.note.length > 4000 ||
    !Number.isSafeInteger(value.atMs) ||
    Number(value.atMs) <= 0 ||
    Number(value.atMs) > 8640000000000000 ||
    !target ||
    Object.keys(target).length !== 6 ||
    ![
      'homePath',
      'profilePath',
      'registryPath',
      'realHomePath',
      'realOrisonPath',
      'realRegistryPath',
    ].every((key) => typeof target[key] === 'string' && target[key]) ||
    producer.paramsHash !== nativeSourceHash(value)
  )
    throw new Error('native-profile-auto-operand-corrupt');
  return value as unknown as PiNativeAuthorProfileAutoOperand;
}

const refuseLiveRef = (reason: string): never => {
  throw new Error(`native-one-shot-original-${reason}`);
};
const isPositiveSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function parseNativeLiveToolOccurrence(value: unknown): PiNativeLiveToolOccurrence {
  if (
    !isPlainObject(value) ||
    value.kind !== 'live-tool' ||
    Object.keys(value).some(
      (key) => !['kind', 'sourceMessageId', 'callId', 'callIndex', 'toolName'].includes(key),
    ) ||
    typeof value.sourceMessageId !== 'string' ||
    !/^pi@[1-9][0-9]*$/.test(value.sourceMessageId) ||
    !isPositiveSafeInt(Number(value.sourceMessageId.slice(3))) ||
    typeof value.callId !== 'string' ||
    !value.callId ||
    value.callId.length > 4096 ||
    typeof value.toolName !== 'string' ||
    !value.toolName ||
    value.toolName.length > 4096 ||
    !Number.isSafeInteger(value.callIndex) ||
    (value.callIndex as number) < 0 ||
    (value.callIndex as number) >= LIVE_TOOL_ORIGIN_SCAN_LIMIT
  )
    return refuseLiveRef('live-reference-invalid');
  return Object.freeze({
    kind: 'live-tool',
    sourceMessageId: value.sourceMessageId,
    callId: value.callId,
    callIndex: value.callIndex as number,
    toolName: value.toolName,
  });
}
