import { describe, expect, it, vi } from 'vitest';
import {
  CodexInvocationUsage,
  CodexRpcRejectedError,
  CodexRpcTimeoutError,
  codexEffort,
  codexErrorInfo,
  codexThinkingLevels,
  codexValidationInfo,
  parseRpcMessage,
  readCodexCatalog,
  type CodexRpcConnection,
  type RpcId,
  type RpcMessage,
} from '../src/codexCli';

const model = {
  id: 'chosen',
  model: 'chosen',
  name: 'Chosen',
  inputModalities: ['text', 'image'],
  reasoningEfforts: ['low', 'high', 'xhigh'],
};

class CatalogRpcFixture implements CodexRpcConnection {
  async request(
    _method: string,
    _params: Record<string, unknown>,
    _signal?: AbortSignal,
  ): Promise<unknown> {
    return {};
  }
  async notify(): Promise<void> {}
  async reply(_id: RpcId, _response: unknown): Promise<void> {}
  subscribe(_listener: (frame: RpcMessage) => void): () => void {
    return () => undefined;
  }
  onClose(_listener: (error: Error) => void): () => void {
    return () => undefined;
  }
}

describe('Codex protocol & discovery helpers', () => {
  it('distinguishes server request 0, call identity, notifications and responses', () => {
    expect(
      parseRpcMessage('{"id":0,"method":"item/tool/call","params":{"callId":"not-zero"}}'),
    ).toMatchObject({
      id: 0,
      method: 'item/tool/call',
    });
    expect(parseRpcMessage('{"id":"closure:1","result":{}}')).toEqual({
      id: 'closure:1',
      result: {},
    });
    expect(parseRpcMessage('{"method":"turn/completed"}')).toEqual({ method: 'turn/completed' });
    expect(() => parseRpcMessage('{"id":1,"result":{},"error":{}}')).toThrow(
      'codex-protocol-frame-invalid',
    );
    expect(() => parseRpcMessage('{"id":null,"result":{}}')).toThrow('codex-protocol-id-invalid');
    expect(parseRpcMessage('{"id":2,"error":{"code":-1,"message":"SECRET"}}')).toEqual({
      id: 2,
      error: { code: -1, message: 'codex-rpc-error' },
    });
  });

  it('reports safe RPC method/phase and pinned structured error info without exposing provider text', () => {
    const rejected = new CodexRpcRejectedError('account/read', 'closure:7', -32603, {
      elapsedMs: 23.8,
      lastCompletedMethod: 'experimentalFeature/list',
    });
    expect(rejected).toMatchObject({
      code: 'codex-rpc-rejected:-32603',
      diagnostic: {
        method: 'account/read',
        phase: 'authentication',
        elapsedMs: 23,
        lastCompletedMethod: 'experimentalFeature/list',
      },
    });
    const privateMethod = new CodexRpcRejectedError('SECRET', 'closure:8', -32603, {
      elapsedMs: 0,
      lastCompletedMethod: 'SECRET',
    });
    expect(privateMethod.message).not.toContain('SECRET');
    expect(privateMethod.diagnostic).toMatchObject({
      method: 'unknown',
      phase: 'unknown',
      lastCompletedMethod: 'unknown',
    });
    expect(new CodexRpcTimeoutError('model/list', 15_000, 'account/read')).toMatchObject({
      code: 'codex-rpc-timeout',
      diagnostic: {
        method: 'model/list',
        phase: 'catalog',
        timeoutMs: 15_000,
        lastCompletedMethod: 'account/read',
      },
    });
    const unknown = new CodexRpcTimeoutError('SECRET_method', 15_000, 'SECRET_previous');
    expect(unknown.message).not.toContain('SECRET');
    expect(JSON.stringify(unknown)).not.toContain('SECRET');
    expect(
      codexErrorInfo({ responseStreamDisconnected: { httpStatusCode: 503, private: 'SECRET' } }),
    ).toEqual({
      errorInfo: 'responseStreamDisconnected',
      httpStatus: 503,
    });
    expect(codexErrorInfo('badRequest')).toEqual({ errorInfo: 'badRequest' });
    expect(codexErrorInfo('SECRET_unknown')).toEqual({ errorInfo: 'unknown' });
    expect(codexErrorInfo({ SECRET_key: { httpStatusCode: 400 } })).toEqual({
      errorInfo: 'unknown',
    });
    expect(codexErrorInfo({ httpConnectionFailed: { httpStatusCode: 'SECRET' } })).toEqual({
      errorInfo: 'httpConnectionFailed',
    });
    expect(codexErrorInfo({ httpConnectionFailed: { httpStatusCode: 900 } })).toEqual({
      errorInfo: 'httpConnectionFailed',
    });
  });

  it('extracts only fixed validation facts and declines ambiguous, private or malformed service envelopes', () => {
    const raw = (extra: Record<string, unknown> = {}) => ({
      message:
        'Private service URL/token: ' +
        JSON.stringify({
          error: {
            code: 'string_above_max_length',
            param: 'input[2].call_id',
            message:
              "Invalid 'input[2].call_id': string too long. Expected a string with maximum length 64, but got a string with length 117 instead.",
            ...extra,
          },
        }),
    });
    expect(codexValidationInfo(raw())).toEqual({
      validationCode: 'string_above_max_length',
      validationField: 'input.call_id',
      validationLimit: 64,
      validationActual: 117,
    });
    for (const extra of [{ code: 'SECRET' }, { param: 'input[2].SECRET' }, { param: 'SECRET' }]) {
      expect(codexValidationInfo(raw(extra))).toEqual({});
    }
    expect(codexValidationInfo(raw({ message: 'SECRET 64 117' }))).toEqual({
      validationCode: 'string_above_max_length',
      validationField: 'input.call_id',
    });
    expect(
      codexValidationInfo(
        raw({
          message:
            "Invalid 'input[3].call_id': string too long. Expected a string with maximum length 64, but got a string with length 117 instead.",
        }),
      ),
    ).not.toHaveProperty('validationLimit');
    for (const value of [
      null,
      [],
      { message: 'SECRET' },
      { message: 'x'.repeat(65 * 1024) },
      { message: '{"error":[]}' },
    ]) {
      expect(codexValidationInfo(value)).toEqual({});
    }
    expect(JSON.stringify(codexValidationInfo(raw()))).not.toContain('Private');
  });

  it('maps thinking from the selected catalog and explicitly refuses unsupported controls', () => {
    expect(codexEffort({ level: 'max' }, model)).toBe('xhigh');
    expect(codexEffort({ level: 'custom', custom: 'high' }, model)).toBe('high');
    expect(() => codexEffort({ level: 'off' }, model)).toThrow(
      'codex-thinking-control-unsupported',
    );
    expect(codexThinkingLevels(model)).toEqual(['low', 'high', 'max']);
    const extended = { ...model, reasoningEfforts: ['none', 'medium', 'xhigh', 'ultra'] };
    expect(codexThinkingLevels(extended)).toEqual(['off', 'medium', 'max']);
    expect(codexEffort({ level: 'max' }, extended)).toBe('ultra');
    expect(codexThinkingLevels({ ...model, reasoningEfforts: ['future-effort'] })).toEqual([]);
    expect(codexThinkingLevels({ ...model, reasoningEfforts: [] })).toEqual([]);
  });

  it('follows opaque model cursors and refuses cursor cycles', async () => {
    const rpc = new CatalogRpcFixture();
    rpc.request = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 'first', model: 'canonical', displayName: 'First' }],
        nextCursor: 'opaque:+x',
      })
      .mockResolvedValueOnce({
        data: [{ id: 'second', model: 'second', displayName: 'Second' }],
        nextCursor: null,
      });
    expect((await readCodexCatalog(rpc)).map((entry) => entry.id)).toEqual(['first', 'second']);
    expect(rpc.request).toHaveBeenLastCalledWith(
      'model/list',
      { includeHidden: false, limit: 100, cursor: 'opaque:+x' },
      undefined,
    );
    rpc.request = vi.fn().mockResolvedValue({ data: [], nextCursor: 'same' });
    await expect(readCodexCatalog(rpc)).rejects.toThrow('codex-model-cursor-cycle');
  });

  it('uses fresh-thread cumulative total once, preserves omitted counters and never adds last', () => {
    const usage = new CodexInvocationUsage();
    const first = usage.observe('one', {
      last: { totalTokens: 999 },
      total: { inputTokens: 13, outputTokens: 7, totalTokens: 20, cacheWriteInputTokens: 2 },
    });
    expect(first?.usage).toEqual({
      promptTokens: 13,
      completionTokens: 7,
      totalTokens: 20,
      cacheWriteTokens: 2,
    });
    expect(
      usage.observe('one', {
        total: { inputTokens: 13, outputTokens: 7, totalTokens: 20, cacheWriteInputTokens: 2 },
      }),
    ).toBeUndefined();
    expect(
      usage.observe('one', { total: { inputTokens: 26, outputTokens: 14, totalTokens: 40 } })?.usage
        .totalTokens,
    ).toBe(40);
    expect(usage.observe('two', { total: { totalTokens: 20 } })?.usage).toEqual({
      promptTokens: 26,
      completionTokens: 14,
      totalTokens: 60,
      cacheWriteTokens: 2,
    });
    expect(usage.observe('three', { last: { totalTokens: 100 } })).toBeUndefined();
    expect(() => usage.observe('one', { total: { totalTokens: 39 } })).toThrow(
      'codex-usage-regressed',
    );
  });
});
