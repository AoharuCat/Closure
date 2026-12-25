import { lstatSync } from 'node:fs';
import path from 'node:path';
import { materialSchema, type Material } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  derivedRelPathFor,
  materialIdFor,
  MATERIAL_MAX_FILE_BYTES,
} from '@closure/shell-core/core/materialPaths';
import { hashSourceFileBytes, materialFailureBackoffIdentity } from '../../db/materialIndexer';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  materialProjectionMatches,
  readGlobalMaterialPublication,
  validateMaterialProjectionObservation,
  type GlobalMaterialPublicationObservation,
} from './globalMaterialPublication';

export interface LocalMaterialFileObservation {
  readonly kind: 'file';
  readonly device: string;
  readonly inode: string;
  readonly sizeBytes: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}
export type LocalMaterialSourceObservation =
  LocalMaterialFileObservation | { readonly kind: 'missing' };
export const KNOWN_LOCAL_FAILURE_REASONS = [
  'too-large',
  'parse-failed',
  'scanned',
  'empty',
] as const;
export function isKnownLocalFailureReason(
  reason: string,
): reason is (typeof KNOWN_LOCAL_FAILURE_REASONS)[number] {
  return (KNOWN_LOCAL_FAILURE_REASONS as readonly string[]).includes(reason);
}
export interface NativeGlobalMaterialLocalFailure {
  readonly version: 1;
  readonly kind: 'known-local-parser-failure';
  readonly requestId: string;
  readonly sourcePath: string;
  readonly reason: 'too-large' | 'parse-failed' | 'scanned' | 'empty';
  readonly source: LocalMaterialFileObservation;
  readonly consumedSourceByteHash?: string;
  readonly before: GlobalMaterialPublicationObservation;
  readonly after: Material;
  readonly budget: null;
}
export interface NativeGlobalMaterialLocalReceipt {
  readonly kind: 'global-material-local-outcome';
  readonly stage: 'intent' | 'published';
  readonly conversationId: string;
  readonly submissionId: string;
  readonly entryId: string;
}
const same = (a: unknown, b: unknown) => nativeSourceHash(a) === nativeSourceHash(b);
/** Stat/identity observation only: never reads bytes or follows a global link.
 * Only ENOENT proves absence; errors and nonordinary/replaced paths refuse. */
export function observeLocalMaterialSource(
  root: string,
  rel: string,
): LocalMaterialSourceObservation {
  if (
    !rel ||
    path.isAbsolute(rel) ||
    rel.includes('\0') ||
    rel.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('global-material-parser-source-invalid');
  const file = path.join(root, rel);
  let current = file,
    missing = false;
  for (;;) {
    try {
      if (lstatSync(current).isSymbolicLink())
        throw new Error('global-material-source-link-refused');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      missing = true;
    }
    if (current === root) break;
    const parent = path.dirname(current);
    if (parent === current) throw new Error('global-material-source-outside-root');
    current = parent;
  }
  assertWithinProject(root, file);
  if (missing) return { kind: 'missing' };
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || !Number.isSafeInteger(Number(info.size)))
    throw new Error('global-material-source-nonordinary');
  return {
    kind: 'file',
    device: String(info.dev),
    inode: String(info.ino),
    sizeBytes: Number(info.size),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs),
  };
}
export function validateLocalFailure(
  value: unknown,
): asserts value is NativeGlobalMaterialLocalFailure {
  if (
    !isPlainObject(value) ||
    value.version !== 1 ||
    value.kind !== 'known-local-parser-failure' ||
    value.budget !== null ||
    typeof value.requestId !== 'string' ||
    !value.requestId.startsWith('global-local-failure:') ||
    typeof value.sourcePath !== 'string' ||
    !value.sourcePath ||
    path.isAbsolute(value.sourcePath) ||
    value.sourcePath.includes('\0') ||
    value.sourcePath.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') ||
    typeof value.reason !== 'string' ||
    !isKnownLocalFailureReason(value.reason) ||
    !isPlainObject(value.source) ||
    value.source.kind !== 'file' ||
    typeof value.source.sizeBytes !== 'number' ||
    !Number.isSafeInteger(value.source.sizeBytes) ||
    value.source.sizeBytes < 0
  )
    throw new Error('global-material-local-outcome-invalid');
  const observation = value.source;
  if (
    !['device', 'inode', 'mtimeNs', 'ctimeNs'].every(
      (key) => typeof observation[key] === 'string' && /^-?\d+$/.test(observation[key]),
    )
  )
    throw new Error('global-material-local-outcome-invalid');
  if (
    value.consumedSourceByteHash !== undefined &&
    (typeof value.consumedSourceByteHash !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(value.consumedSourceByteHash))
  )
    throw new Error('global-material-local-outcome-invalid');
  // These diagnoses inherently follow consumption. A thrown parser can fail
  // before its read boundary; that distinct parse-failed case may omit evidence.
  if (
    (value.reason === 'empty' || value.reason === 'scanned') &&
    value.consumedSourceByteHash === undefined
  )
    throw new Error('global-material-consumed-raw-witness-required');
  validateMaterialProjectionObservation(value.before);
  const material = materialSchema.parse(value.after);
  const backoff = material.quality.failureBackoff;
  if (
    !backoff ||
    material.scope !== 'global' ||
    material.projectId !== null ||
    material.status !== 'failed' ||
    material.quality.ok ||
    material.materialId !== materialIdFor('global', value.sourcePath) ||
    material.provenance.sourcePath !== value.sourcePath ||
    material.sourceByteHash !== value.consumedSourceByteHash ||
    backoff.reason !== value.reason ||
    backoff.sourceSizeBytes !== value.source.sizeBytes ||
    backoff.identity !==
      materialFailureBackoffIdentity(value.reason, value.source.sizeBytes, backoff.limitBytes) ||
    (value.reason === 'too-large' &&
      (typeof backoff.limitBytes !== 'number' ||
        !Number.isSafeInteger(backoff.limitBytes) ||
        backoff.limitBytes <= 0 ||
        value.source.sizeBytes <= backoff.limitBytes ||
        value.consumedSourceByteHash !== undefined)) ||
    (value.reason !== 'too-large' && backoff.limitBytes !== undefined)
  )
    throw new Error('global-material-local-outcome-invalid');
}
/** A new intent uses today's predicate; retained history keeps its recorded limit. */
export function validateCurrentLocalFailure(
  value: unknown,
): asserts value is NativeGlobalMaterialLocalFailure {
  validateLocalFailure(value);
  if (
    value.reason === 'too-large' &&
    value.after.quality.failureBackoff?.limitBytes !== MATERIAL_MAX_FILE_BYTES
  )
    throw new Error('global-material-local-outcome-invalid');
}
export function localFailureProjection(
  root: string,
  outcome: NativeGlobalMaterialLocalFailure,
): GlobalMaterialPublicationObservation {
  return readGlobalMaterialPublication(
    outcome.after.materialId,
    path.join(root, derivedRelPathFor(outcome.sourcePath)),
    root,
  );
}
export function validateLocalFailurePublication(
  outcome: NativeGlobalMaterialLocalFailure,
  observed: unknown,
): asserts observed is GlobalMaterialPublicationObservation {
  validateLocalFailure(outcome);
  validateMaterialProjectionObservation(observed);
  if (
    !same(observed.derived, outcome.before.derived) ||
    !materialProjectionMatches(outcome.after, observed.registryRowJson)
  )
    throw new Error('global-material-local-outcome-projection-changed');
}
export function assertLocalFailureSource(
  root: string,
  outcome: NativeGlobalMaterialLocalFailure,
): void {
  validateLocalFailure(outcome);
  if (
    !same(observeLocalMaterialSource(root, outcome.sourcePath), outcome.source) ||
    (outcome.consumedSourceByteHash !== undefined &&
      hashSourceFileBytes(path.join(root, outcome.sourcePath)) !== outcome.consumedSourceByteHash)
  )
    throw new Error('global-material-local-outcome-source-changed');
}
export function assertLocalFailureProjection(
  root: string,
  outcome: NativeGlobalMaterialLocalFailure,
  stage: 'intent' | 'published',
  observed?: unknown,
): void {
  assertLocalFailureSource(root, outcome);
  const current = localFailureProjection(root, outcome);
  if (stage === 'intent') {
    if (!same(current, outcome.before))
      throw new Error('global-material-local-outcome-projection-changed');
  } else {
    validateLocalFailurePublication(outcome, observed);
    if (!same(current, observed))
      throw new Error('global-material-local-outcome-projection-changed');
  }
}

import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
registerDbRuntimePorts({
  globalMaterialLocalOutcome: {
    assertLocalFailureSource: assertLocalFailureSource as never,
    isKnownLocalFailureReason: isKnownLocalFailureReason as never,
    localFailureProjection: localFailureProjection as never,
    observeLocalMaterialSource: observeLocalMaterialSource as never,
  },
});
