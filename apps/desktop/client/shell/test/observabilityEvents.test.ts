import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installObservationEvents,
  observeProviderCall,
  observeStorageFailure,
} from '../main/observability/events';
import {
  classifyObservationFailureKind,
  classifyUnknownErrorFailureKind,
} from '@closure/shell-core/observability/incidentSink';

let off: (() => void) | undefined;
afterEach(() => {
  off?.();
  off = undefined;
});
describe('safe business projection', () => {
  it('reuses finite provider families, omits all model/credential/message fields, and treats abort as cancellation', () => {
    const operation = vi.fn(),
      capture = vi.fn();
    off = installObservationEvents({ operation, capture });
    observeProviderCall({
      success: false,
      errorKind: 'auth',
      latencyMs: 20,
      errorMessage: 'SECRET_SENTINEL',
      keyId: 'SECRET_SENTINEL',
    } as never);
    expect(capture).toHaveBeenLastCalledWith({
      code: 'provider_failed',
      source: 'provider',
      severity: 'warning',
      outcome: 'failed',
      failureKind: 'auth',
    });
    observeProviderCall({ success: false, errorKind: 'abort', latencyMs: 3 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenLastCalledWith('generate', 'cancelled', 3);
    observeProviderCall({ success: false, errorKind: 'interrupted', latencyMs: 30 });
    expect(capture).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'unknown', failureKind: 'unknown' }),
    );
    expect(JSON.stringify(capture.mock.calls)).not.toContain('SECRET_SENTINEL');
    observeStorageFailure();
    expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'storage_failed' }));
  });

  it('treats internal overflow compaction handoff as cancelled without capturing provider_failed, while genuine unknown errors still capture provider_failed', () => {
    const operation = vi.fn();
    const capture = vi.fn();
    off = installObservationEvents({ operation, capture });

    observeProviderCall({
      success: false,
      errorKind: 'other',
      latencyMs: 255,
      internalCompactionHandoff: true,
    });
    expect(capture).not.toHaveBeenCalled();
    expect(operation).toHaveBeenLastCalledWith('generate', 'cancelled', 255);

    observeProviderCall({
      success: false,
      errorKind: 'other',
      latencyMs: 140,
    });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenLastCalledWith({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'unknown',
    });
    expect(operation).toHaveBeenLastCalledWith('generate', 'failed', 140);
  });

  it('uses single-source classifier for admission/ACP/storage/timeout/auth/network/server/quota and never leaks raw errorMessage', () => {
    const operation = vi.fn();
    const capture = vi.fn();
    off = installObservationEvents({ operation, capture });

    const cases: Array<{
      errorKind?: string;
      errorMessage: string;
      expectedKind: string;
      expectedCode: string;
      expectedSeverity: string;
    }> = [
      {
        errorKind: 'other',
        errorMessage: 'admission-authority(policy-denied): SECRET_SENTINEL',
        expectedKind: 'bug',
        expectedCode: 'provider_failed',
        expectedSeverity: 'error',
      },
      {
        errorKind: 'other',
        errorMessage: 'cli-acp-model-selection-mismatch SECRET_SENTINEL',
        expectedKind: 'bug',
        expectedCode: 'provider_failed',
        expectedSeverity: 'error',
      },
      {
        errorKind: 'other',
        errorMessage: 'SQLITE_BUSY: database is locked SECRET_SENTINEL',
        expectedKind: 'storage',
        expectedCode: 'provider_failed',
        expectedSeverity: 'error',
      },
      {
        errorKind: 'other',
        errorMessage: 'cli-acp-session-close-timeout SECRET_SENTINEL',
        expectedKind: 'timeout',
        expectedCode: 'provider_failed',
        expectedSeverity: 'error',
      },
      {
        errorKind: 'other',
        errorMessage: 'HTTP 401 Unauthorized invalid_api_key SECRET_SENTINEL',
        expectedKind: 'auth',
        expectedCode: 'provider_failed',
        expectedSeverity: 'warning',
      },
      {
        errorKind: 'other',
        errorMessage: 'cli-acp-credits-exhausted SECRET_SENTINEL',
        expectedKind: 'quota',
        expectedCode: 'provider_failed',
        expectedSeverity: 'warning',
      },
      {
        errorKind: 'other',
        errorMessage: 'connect ECONNREFUSED 127.0.0.1:443 SECRET_SENTINEL',
        expectedKind: 'network',
        expectedCode: 'network_failed',
        expectedSeverity: 'error',
      },
      {
        errorKind: 'other',
        errorMessage: 'HTTP 503 Service Unavailable SECRET_SENTINEL',
        expectedKind: 'server',
        expectedCode: 'provider_failed',
        expectedSeverity: 'error',
      },
    ];

    for (const tc of cases) {
      observeProviderCall({
        success: false,
        errorKind: tc.errorKind,
        errorMessage: tc.errorMessage,
        latencyMs: 55,
      });
      expect(capture).toHaveBeenLastCalledWith({
        code: tc.expectedCode,
        source: 'provider',
        severity: tc.expectedSeverity,
        outcome: 'failed',
        failureKind: tc.expectedKind,
      });
    }
    expect(JSON.stringify(capture.mock.calls)).not.toContain('SECRET_SENTINEL');
  });

  it('classifies unhandledRejection errors accurately instead of hardcoding unknown', () => {
    expect(
      classifyUnknownErrorFailureKind(
        new TypeError("Cannot read properties of undefined (reading 'x')"),
      ),
    ).toBe('bug');
    expect(classifyUnknownErrorFailureKind(new TypeError('fetch failed'))).toBe('network');
    expect(
      classifyUnknownErrorFailureKind(
        Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }),
      ),
    ).toBe('storage');
    expect(
      classifyUnknownErrorFailureKind(
        Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      ),
    ).toBe('timeout');
    expect(
      classifyUnknownErrorFailureKind(Object.assign(new Error('Unauthorized'), { status: 401 })),
    ).toBe('auth');
    expect(classifyObservationFailureKind({ errorKind: 'schema', errorMessage: 'bad model' })).toBe(
      'bug',
    );
    expect(classifyUnknownErrorFailureKind('opaque mystery string')).toBe('unknown');
  });

  it('suppresses bell capture while preserving generate failure count when handledInline is true', () => {
    const operation = vi.fn();
    const capture = vi.fn();
    off = installObservationEvents({ operation, capture });

    observeProviderCall({
      success: false,
      errorKind: 'auth',
      errorMessage: '401 unauthorized',
      latencyMs: 75,
      handledInline: true,
    });
    expect(operation).toHaveBeenNthCalledWith(1, 'generate', 'started');
    expect(operation).toHaveBeenNthCalledWith(2, 'generate', 'failed', 75);
    expect(capture).not.toHaveBeenCalled();
  });
});
