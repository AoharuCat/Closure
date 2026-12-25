/**
 * Zero-upward-dep leaf error classes and tiny pure helpers shared by
 * `runtime/piDurable/`, `mcp/`, `runtime/codeMode/`, and `runtime/researchAuthor/`.
 */
import { randomUUID } from 'node:crypto';
import type { PiAuthorityRefusalCode } from '@closure/shared-contracts/server';
import { formatModelAdmissionErrorCode } from './modelAdmissionCodes';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function newDecisionId(): string {
  return `decision-${randomUUID()}`;
}

export class ModelAdmissionDeniedError extends Error {
  readonly code: string;
  constructor(readonly denialReason: string) {
    super(`model request admission denied: ${denialReason}`);
    this.name = 'ModelAdmissionDeniedError';
    this.code = formatModelAdmissionErrorCode(denialReason);
  }
}

export class LeafOccurrenceConflictError extends Error {
  constructor(
    readonly conflictReason: 'args-mismatch' | 'manifest-revision-mismatch' | 'in-flight',
    readonly detail: string,
  ) {
    super(`gateway leaf occurrence conflict: ${conflictReason} (${detail})`);
    this.name = 'LeafOccurrenceConflictError';
  }
}

/** A-01 leaf 资格拒绝（begin 时）：typed code + 零 effects（occurrence 不落盘）。 */
export class LeafAuthorityRefusedError extends Error {
  constructor(
    readonly code: PiAuthorityRefusalCode,
    readonly detail: string,
  ) {
    super(`gateway leaf authority refused: ${code} (${detail})`);
    this.name = 'LeafAuthorityRefusedError';
  }
}

/** A-01 leaf 派发期资格拒绝（begin 与 dispatch 之间 authority 变更）。 */
export class LeafDispatchRefusedError extends Error {
  constructor(
    readonly code: PiAuthorityRefusalCode,
    readonly detail: string,
  ) {
    super(`gateway leaf dispatch refused: ${code} (${detail})`);
    this.name = 'LeafDispatchRefusedError';
  }
}
