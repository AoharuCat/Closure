import { describe, expect, it } from 'vitest';
import {
  MODEL_RETRY_REASON_CODES,
  MODEL_TERMINAL_ERROR_CODES,
  classifyModelRetryReasonCode,
  classifyModelTerminalErrorCode,
  isLocationUnsupportedModelError,
} from '../src/contracts/modelRetry';

describe('modelRetry shared contract classification', () => {
  it('registers acp-pending-tool-interrupted as a non-retryable terminal error code', () => {
    expect(MODEL_TERMINAL_ERROR_CODES).toContain('acp-pending-tool-interrupted');
    expect(MODEL_RETRY_REASON_CODES as readonly string[]).not.toContain(
      'acp-pending-tool-interrupted',
    );
  });

  it('classifies acp-spike-terminal-with-pending-tool across Error, raw string, wrapped message, and code shapes', () => {
    const inputs: unknown[] = [
      'acp-spike-terminal-with-pending-tool',
      new Error('acp-spike-terminal-with-pending-tool'),
      'pi one-shot: acp-spike-terminal-with-pending-tool',
      { code: 'acp-spike-terminal-with-pending-tool', message: 'pending tool interrupted' },
      'acp-pending-tool-interrupted',
    ];
    for (const input of inputs) {
      expect(classifyModelTerminalErrorCode(input)).toBe('acp-pending-tool-interrupted');
    }
  });

  it('preserves existing terminal and retry reason classifications without regressions', () => {
    expect(classifyModelTerminalErrorCode(new DOMException('cancelled', 'AbortError'))).toBe(
      'aborted',
    );
    expect(classifyModelTerminalErrorCode({ status: 401, message: 'unauthorized' })).toBe(
      'auth-error',
    );
    expect(classifyModelTerminalErrorCode({ status: 400, message: 'bad request' })).toBe(
      'client-error',
    );
    expect(classifyModelTerminalErrorCode('cli-acp-empty-degenerated-turn')).toBe('acp-empty-turn');
    expect(classifyModelRetryReasonCode('cli-acp-network-issue')).toBe('acp-network');
    expect(classifyModelTerminalErrorCode('acp-spike-session-state')).toBe('transient-error');
  });

  it('classifies cli-acp-location-unsupported and FAILED_PRECONDITION user location errors as location-unsupported terminal code and acp-network retry reason', () => {
    expect(MODEL_TERMINAL_ERROR_CODES).toContain('location-unsupported');
    const locationInputs: unknown[] = [
      'cli-acp-location-unsupported',
      new Error('pi one-shot: cli-acp-location-unsupported'),
      { code: 'cli-acp-location-unsupported', status: 400, message: 'User location blocked' },
      {
        status: 400,
        message: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      },
      new Error('FAILED_PRECONDITION (code 400): User location is not supported for the API use.'),
    ];
    for (const input of locationInputs) {
      expect(isLocationUnsupportedModelError(input)).toBe(true);
      expect(classifyModelTerminalErrorCode(input)).toBe('location-unsupported');
      expect(classifyModelRetryReasonCode(input)).toBe('acp-network');
    }
    expect(isLocationUnsupportedModelError({ status: 400, message: 'bad request' })).toBe(false);
    expect(classifyModelTerminalErrorCode({ status: 400, message: 'bad request' })).toBe(
      'client-error',
    );
  });
});
