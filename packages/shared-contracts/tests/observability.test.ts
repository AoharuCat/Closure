import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  attachmentItemSchema,
  canonicalObservabilityJson,
  diagnosticReportSchema,
  observationBuildSchema,
  observationReleaseSchema,
  observabilityCommandSchema,
  safeDiagnosticEventSchema,
  safeApplicationFrameSchema,
  safeLogRecordSchema,
  safeLogPackageSchema,
  safeLogRecordsSchema,
} from '../src/contracts/observability';

describe('strict safe observability contracts', () => {
  it('canonicalizes nested object keys while preserving array order', () => {
    expect(canonicalObservabilityJson({ z: [{ y: 1, a: 2 }, 0], a: '中文' })).toBe(
      '{"a":"中文","z":[{"a":2,"y":1},0]}',
    );
    expect(canonicalObservabilityJson({ z: undefined, a: 1 })).toBe('{"a":1}');
  });
  it('rejects raw error and model fields at the IPC and wire boundary', () => {
    expect(
      safeDiagnosticEventSchema.safeParse({
        at: new Date().toISOString(),
        code: 'unexpected_error',
        source: 'main',
        severity: 'error',
        outcome: 'unknown',
        count: 1,
        message: 'SECRET_SENTINEL',
      }).success,
    ).toBe(false);
    expect(
      observabilityCommandSchema.safeParse({
        type: 'capture',
        code: 'renderer_error',
        source: 'renderer',
        severity: 'error',
        outcome: 'failed',
        stack: 'SECRET_SENTINEL',
      }).success,
    ).toBe(false);
    expect(observationBuildSchema.safeParse('C:/private/secret').success).toBe(false);
    expect(observationReleaseSchema.safeParse('SECRET_SENTINEL').success).toBe(false);
  });
  it('enforces exact file/media combinations and class limits', () => {
    const base = { attachmentId: randomUUID(), sha256: '0'.repeat(64) };
    expect(
      attachmentItemSchema.safeParse({
        ...base,
        kind: 'text',
        mediaType: 'application/octet-stream',
        bytes: 5,
      }).success,
    ).toBe(false);
    expect(
      attachmentItemSchema.safeParse({
        ...base,
        kind: 'screenshot',
        mediaType: 'image/png',
        bytes: 2 * 1024 * 1024 + 1,
      }).success,
    ).toBe(false);
    expect(
      attachmentItemSchema.safeParse({
        ...base,
        kind: 'native_dump',
        mediaType: 'application/octet-stream',
        bytes: 20 * 1024 * 1024,
      }).success,
    ).toBe(true);
  });
  it('accepts registered useful log records and only controlled application frames', () => {
    const record = {
      at: '2026-11-13T00:00:00.000Z',
      source: 'main',
      level: 'error',
      event: 'uncaughtException',
      error: {
        type: 'TypeError',
        frames: [{ file: 'main/observability/service.ts', line: 10, column: 2 }],
      },
    };
    expect(safeLogRecordSchema.parse(record)).toEqual(record);
    const value = { schemaVersion: 1, generatedAt: record.at, records: [record], events: [] };
    expect(canonicalObservabilityJson(safeLogPackageSchema.parse(value))).toBe(
      canonicalObservabilityJson(value),
    );
    for (const file of [
      'C:/private/secret.ts',
      '/home/user/secret.ts',
      'main/../../private.ts',
      'main/node_modules/library.js',
      'main/vendor/library.js',
      'unknown/file.js',
      'main/private file.js',
      'main//secret.js',
    ]) {
      expect(safeApplicationFrameSchema.safeParse({ file, line: 1, column: 1 }).success, file).toBe(
        false,
      );
    }
  });
  it('rejects free text, raw error metadata and over-limit log/frame collections', () => {
    const record = {
      at: '2026-11-13T00:00:00.000Z',
      source: 'agent',
      level: 'error',
      event: 'uncaughtException',
    };
    for (const key of ['message', 'meta', 'content', 'path', 'keyId', 'modelReply']) {
      expect(safeLogRecordSchema.safeParse({ ...record, [key]: 'SECRET_SENTINEL' }).success).toBe(
        false,
      );
    }
    expect(safeLogRecordSchema.safeParse({ ...record, event: 'SECRET_SENTINEL' }).success).toBe(
      false,
    );
    expect(
      safeLogRecordSchema.safeParse({ ...record, error: { type: 'SECRET_SENTINEL', frames: [] } })
        .success,
    ).toBe(false);
    expect(
      safeLogRecordSchema.safeParse({
        ...record,
        error: { type: 'Error', frames: [], message: 'SECRET_SENTINEL' },
      }).success,
    ).toBe(false);
    expect(safeLogRecordsSchema.safeParse(Array.from({ length: 65 }, () => record)).success).toBe(
      false,
    );
    const frame = { file: 'agent/src/logger.ts', line: 1, column: 1 };
    const withFrames = {
      ...record,
      error: { type: 'Error', frames: Array.from({ length: 40 }, () => frame) },
    };
    expect(safeLogRecordsSchema.safeParse([withFrames]).success).toBe(true);
    expect(
      safeLogRecordsSchema.safeParse([
        withFrames,
        { ...record, error: { type: 'Error', frames: [frame] } },
      ]).success,
    ).toBe(false);
    expect(
      safeLogPackageSchema.safeParse({
        schemaVersion: 1,
        generatedAt: record.at,
        records: [record],
        events: [],
        raw: 'SECRET_SENTINEL',
      }).success,
    ).toBe(false);
  });
});
