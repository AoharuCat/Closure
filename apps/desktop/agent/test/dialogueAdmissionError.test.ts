import { describe, expect, it } from 'vitest';
import {
  preserveStructuredAdmissionError,
  readStructuredErrorCode,
  StructuredModelAdmissionDeniedError,
} from '../src/runtime/workflow/admissionError';

describe('dialogueStreamRuntime structured admission error preservation', () => {
  it('promotes bare model request admission denied errors to structured ModelAdmissionDeniedError with safe code', () => {
    const raw = new Error(
      'model request admission denied: run-budget-native-operation-tool-effect-unknown',
    );
    const preserved = preserveStructuredAdmissionError(raw);
    expect(preserved).toBeInstanceOf(StructuredModelAdmissionDeniedError);
    const err = preserved as StructuredModelAdmissionDeniedError;
    expect(err.name).toBe('ModelAdmissionDeniedError');
    expect(err.message).toBe(raw.message);
    expect(err.denialReason).toBe('run-budget-native-operation-tool-effect-unknown');
    expect(err.code).toBe('model-admission-denied:run-budget-native-operation-tool-effect-unknown');
    expect(readStructuredErrorCode(err)).toBe(
      'model-admission-denied:run-budget-native-operation-tool-effect-unknown',
    );
  });

  it('strips colon suffixes for allowlisted reasons and never leaks hostile/secret strings into code', () => {
    const latch = preserveStructuredAdmissionError(
      new Error('model request admission denied: admission-latch: critical save failure'),
    ) as StructuredModelAdmissionDeniedError;
    expect(latch.code).toBe('model-admission-denied:admission-latch');

    for (const hostile of [
      'model request admission denied: sk-proj-abc1234567890secret',
      'model request admission denied: run-budget-sk-proj-abc1234567890secret',
      'model request admission denied: alice_secret_passphrase',
    ]) {
      const preserved = preserveStructuredAdmissionError(
        new Error(hostile),
      ) as StructuredModelAdmissionDeniedError;
      expect(preserved.name).toBe('ModelAdmissionDeniedError');
      expect(preserved.code).toBe('model-admission-denied');
      expect(preserved.code).not.toContain('secret');
    }
  });

  it('returns already-structured admission errors and unrelated errors unchanged', () => {
    const already = new StructuredModelAdmissionDeniedError(
      'model request admission denied: run-budget-exceeded',
      'run-budget-exceeded',
    );
    expect(preserveStructuredAdmissionError(already)).toBe(already);

    const ordinary = new Error('ECONNRESET');
    expect(preserveStructuredAdmissionError(ordinary)).toBe(ordinary);
    expect(readStructuredErrorCode(ordinary)).toBeUndefined();
  });
});
