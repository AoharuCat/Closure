import type {
  Json,
  PiAuthorityBinding,
  PiNativeChapterCheckpointRef,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';

/** Committed locators only. No grant, lease or credential is serializable here. */
export interface NativeChapterAuthorContinuation {
  readonly version: 1;
  readonly checkpoint: PiNativeChapterCheckpointRef;
  readonly operation: PiNativeOperationRef;
  readonly parent: PiNativeOperationRef;
  readonly originalBindingHash: string;
  readonly author: {
    readonly originalRequestId: string;
    readonly toolOccurrence: PiNativeLiveToolOccurrence;
    readonly params: unknown;
  };
  readonly authorBindingHash: string;
  readonly conversationId: string;
  readonly submissionId: number;
  readonly inputEntryId: number;
  readonly taskId: number;
  readonly toolTaskId: number;
  readonly paramsHash: string;
  readonly episodeId: string;
}
export const CHAPTER_AUTHOR_CONTINUATION = 'native_chapter_author_continuation';
type FrozenAuthority = Omit<PiAuthorityBinding, 'scope' | 'scopeId' | 'basisEpoch'>;
export interface NativeChapterContinuationWitness {
  readonly kind: 'native-chapter-author-witness';
}
const witnesses = new WeakMap<
  NativeChapterContinuationWitness,
  {
    conversationId: string;
    requestId: string;
    frozenHash: string;
    currentHash: string;
  }
>();
const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)) as Json);

/** Main issues this only after re-proving both exact native sources in one transaction. */
export function captureNativeChapterContinuationWitness(input: {
  conversationId: string;
  requestId: string;
  frozen: FrozenAuthority;
  current: PiAuthorityBinding;
}): NativeChapterContinuationWitness {
  const witness = Object.freeze({ kind: 'native-chapter-author-witness' as const });
  witnesses.set(witness, {
    conversationId: input.conversationId,
    requestId: input.requestId,
    frozenHash: hash(input.frozen),
    currentHash: hash(input.current),
  });
  return witness;
}
export function matchesNativeChapterContinuationWitness(
  witness: NativeChapterContinuationWitness | undefined,
  input: {
    conversationId: string;
    requestId: string;
    frozen: FrozenAuthority;
    current: PiAuthorityBinding;
  },
): boolean {
  const captured = witness === undefined ? undefined : witnesses.get(witness);
  return (
    captured !== undefined &&
    captured.conversationId === input.conversationId &&
    captured.requestId === input.requestId &&
    captured.frozenHash === hash(input.frozen) &&
    captured.currentHash === hash(input.current)
  );
}
