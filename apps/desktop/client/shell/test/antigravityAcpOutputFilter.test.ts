import { describe, expect, it } from 'vitest';
import { extractSafeCliErrorInfo } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiagnostics';
import { isRetryableAcpSilentError } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHangGuards';
import { isUpstreamRiskControlError } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQuotaPolicy';
import { AntigravityAcpStreamIdleTimeoutError } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurnHelpers';
import {
  AntigravityAcpExecutorError,
  AntigravityAcpOutputFilter,
  AntigravityAcpSilentError,
  DEFAULT_SLASH_COMMANDS,
  SLASH_DEFUSE_MARKER,
  defuseSlashCommands,
  extractSafeResetDuration,
  restoreSlashCommands,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpOutputFilter';

function runFilter(
  chunks: readonly string[],
  hasReasoning = false,
): {
  emitted: string[];
  text: string;
  invalidOutputSeen: boolean;
} {
  const emitted: string[] = [];
  const filter = new AntigravityAcpOutputFilter({
    onEmit: (chunk) => emitted.push(chunk),
    hasReasoning: () => hasReasoning,
  });
  for (const chunk of chunks) {
    filter.push(chunk);
  }
  filter.flush();
  return {
    emitted,
    text: emitted.join(''),
    invalidOutputSeen: filter.invalidOutputSeen,
  };
}

function splitCharByChar(text: string): string[] {
  return [...text];
}

describe('AntigravityAcpOutputFilter (Item 1)', () => {
  it.each([
    ['building toolbox: invalid schema', 'building-toolbox'],
    ['mcp server disconnected', 'mcp-toolbox'],
    ['oauth token invalid', 'auth'],
    ['model not available', 'model'],
    ['deadline exceeded', 'timeout'],
    ['unexpected panic', 'unknown'],
  ] as const)(
    'classifies executor crash frames across all 6 stages (%s -> %s)',
    (detail, expectedStage) => {
      const raw = `\n⚠ agent executor error: ${detail}\n`;
      expect(() => runFilter([raw])).toThrowError(AntigravityAcpExecutorError);
      try {
        runFilter(splitCharByChar(raw));
        expect.unreachable('should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(AntigravityAcpExecutorError);
        expect(error).toMatchObject({
          code: 'cli-acp-agent-executor-error',
          stage: expectedStage,
        });
      }
    },
  );

  it('preserves prose quoting executor error after reasoning + blank line', () => {
    const prose = '⚠ agent executor error: building toolbox\n\n这是在分析该错误含义的正文。';
    const res = runFilter([prose], true);
    expect(res.text).toBe(prose);
  });

  it('re-filters the tail after hold-executor-with-reasoning releases a non-crash paragraph so trailing silent errors cannot bypass', () => {
    const payload =
      '⚠ agent executor error: building toolbox\n\n这是分析段落。\n⚠ Individual quota reached for alice@example.com. Resets in 1h18m40s.\n';
    const emitted: string[] = [];
    const filter = new AntigravityAcpOutputFilter({
      onEmit: (chunk) => emitted.push(chunk),
      hasReasoning: () => true,
    });
    let caught: unknown;
    try {
      filter.push(payload);
      filter.flush();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
    expect(caught).toMatchObject({
      code: 'cli-acp-quota-reached',
      failureKind: 'rate-limit',
      resetAfter: '1h18m40s',
    });
    expect(emitted.join('')).not.toContain('alice@example.com');
    expect(emitted.join('')).not.toContain('Individual quota reached');
  });

  it('does not emit duplicate CR when CRLF is split across chunks during warning-prefix holdback', () => {
    expect(runFilter(['⚠ agent\r', '\n正文']).text).toBe('⚠ agent\r\n正文');
    expect(runFilter(['⚠', ' agent', '\r', '\n正文']).text).toBe('⚠ agent\r\n正文');
    expect(runFilter(['⚠ agent\r', '\n⚠ API error (attempt 1): 500\r\n', '后续']).text).toBe(
      '⚠ agent后续',
    );
  });

  it('strips transient API error attempt lines while immediately aborting on 429 resource exhaustion', () => {
    const apiAttempts: Array<{ attempt: number; detail: string }> = [];
    const emittedNormal: string[] = [];
    const normalFilter = new AntigravityAcpOutputFilter({
      onEmit: (chunk) => emittedNormal.push(chunk),
      onApiErrorAttempt: (attempt, detail) => apiAttempts.push({ attempt, detail }),
    });
    for (const chunk of ['第一段', '\n⚠ API error (attempt 1): HTTP 502 bad gateway\n', '第二段']) {
      normalFilter.push(chunk);
    }
    normalFilter.flush();
    expect(emittedNormal.join('')).toBe('第一段第二段');
    expect(normalFilter.invalidOutputSeen).toBe(false);
    expect(apiAttempts).toEqual([{ attempt: 1, detail: 'HTTP 502 bad gateway' }]);

    // Split character by character across chunks (attempt 1 with no emitted text -> stripped + callback notified)
    const charAttempts: Array<{ attempt: number; detail: string }> = [];
    const charEmitted: string[] = [];
    const charFilter = new AntigravityAcpOutputFilter({
      onEmit: (chunk) => charEmitted.push(chunk),
      onApiErrorAttempt: (attempt, detail) => charAttempts.push({ attempt, detail }),
    });
    for (const ch of splitCharByChar(
      '\n⚠ API error (attempt 1): transient connection reset\n正常输出',
    )) {
      charFilter.push(ch);
    }
    charFilter.flush();
    expect(charEmitted.join('')).toBe('正常输出');
    expect(charAttempts).toEqual([{ attempt: 1, detail: 'transient connection reset' }]);

    // Immediate 429 + resource has been exhausted aborts even without trailing newline
    const emitted: string[] = [];
    const filter = new AntigravityAcpOutputFilter({ onEmit: (chunk) => emitted.push(chunk) });
    filter.push('⚠ API error (attempt 1): code 429: ');
    expect(() => filter.push('resource has been exhausted for project')).toThrowError(
      AntigravityAcpSilentError,
    );
    expect(emitted).toEqual([]);
    try {
      runFilter(['⚠ API error (attempt 1): code 429 — Resource has been exhausted']);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'cli-acp-resource-exhausted',
        failureKind: 'rate-limit',
        retryable: true,
      });
    }
  });

  it('discards partial text and throws retryable stream-eof error on mid-stream EOF or attempt >= 2 transport disconnect', () => {
    // 1. Mid-stream unexpected EOF after partial text -> calls onAttemptDiscarded and throws retryable AntigravityAcpSilentError
    let discarded = 0;
    const emitted: string[] = [];
    const midStreamFilter = new AntigravityAcpOutputFilter({
      onEmit: (chunk) => emitted.push(chunk),
      onAttemptDiscarded: () => {
        discarded += 1;
      },
    });
    midStreamFilter.push('已输出的半截文本');
    let caught: unknown;
    try {
      midStreamFilter.push(
        '\n⚠ API error (attempt 1): Post "https://api.example/v1": unexpected EOF\n',
      );
    } catch (err) {
      caught = err;
    }
    expect(discarded).toBe(1);
    expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
    expect(caught).toMatchObject({
      code: 'cli-acp-network-issue',
      failureKind: 'acp-transport',
      stage: 'stream-eof',
      retryable: true,
      detail: 'Post "https://api.example/v1": unexpected EOF',
    });

    // 2. attempt >= 2 transport disconnect fails fast even with zero prior text
    let attempt2Discarded = 0;
    const attempt2Filter = new AntigravityAcpOutputFilter({
      onEmit: () => {},
      onAttemptDiscarded: () => {
        attempt2Discarded += 1;
      },
    });
    let caught2: unknown;
    try {
      for (const ch of splitCharByChar(
        '\n⚠ API error (attempt 2): stream reading error: Post "https://api": EOF\n',
      )) {
        attempt2Filter.push(ch);
      }
      attempt2Filter.flush();
    } catch (err) {
      caught2 = err;
    }
    expect(attempt2Discarded).toBe(0);
    expect(caught2).toBeInstanceOf(AntigravityAcpSilentError);
    expect(caught2).toMatchObject({
      code: 'cli-acp-network-issue',
      failureKind: 'acp-transport',
      stage: 'stream-eof',
      retryable: true,
    });
  });

  it('strips "⚠ Model produced invalid output." and sets invalidOutputSeen = true', () => {
    const single = runFilter(['\n⚠ Model produced invalid output.\n恢复后的正常文本']);
    expect(single.text).toBe('恢复后的正常文本');
    expect(single.invalidOutputSeen).toBe(true);

    const eofOnly = runFilter(splitCharByChar('⚠ Model produced invalid output.'));
    expect(eofOnly.text).toBe('');
    expect(eofOnly.invalidOutputSeen).toBe(true);
  });

  it('strips 3-line retry notices (capNoticeEnd semantics) across arbitrary chunk boundaries', () => {
    const threeLineCutoff =
      '\n⚠ Your previous response was cut off because it exceeded the output token limit.\n' +
      'Please continue from where you left off.\n' +
      'Retries remaining: 2.\n' +
      '真正回复内容';
    expect(runFilter([threeLineCutoff]).text).toBe('真正回复内容');
    expect(runFilter(splitCharByChar(threeLineCutoff)).text).toBe('真正回复内容');

    const malformedCallTwoLine =
      '⚠ Your previous response contained an improperly formatted function call.\n' +
      'Retries remaining:1\n' +
      '修复后的回复';
    expect(runFilter(splitCharByChar(malformedCallTwoLine)).text).toBe('修复后的回复');

    const oneLineFollowedByPleased =
      '⚠ Your previous response was cut off because it exceeded the output token limit.\n' +
      'Pleased to continue with the actual story.';
    expect(runFilter(splitCharByChar(oneLineFollowedByPleased)).text).toBe(
      'Pleased to continue with the actual story.',
    );

    const twoLinePleaseFollowedByProse =
      '⚠ Your previous response contained an improperly formatted function call.\n' +
      'Please format tool calls as valid JSON.\n' +
      '正常故事正文开始。';
    expect(runFilter(splitCharByChar(twoLinePleaseFollowedByProse)).text).toBe(
      '正常故事正文开始。',
    );

    // Back-to-back retry notice followed by another banner
    const backToBack =
      '⚠ Your previous response was cut off because it exceeded the output token limit.\n' +
      '⚠ Model produced invalid output.\n' +
      '最终文本';
    const res = runFilter(splitCharByChar(backToBack));
    expect(res.text).toBe('最终文本');
    expect(res.invalidOutputSeen).toBe(true);
  });

  it.each([
    {
      name: 'agent execution terminated',
      raw: '⚠ Agent execution terminated due to error.',
      code: 'cli-acp-agent-execution-terminated',
      failureKind: 'acp-executor',
      retryable: true,
    },
    {
      name: 'network issue',
      raw: '\n⚠ There was a network issue connecting to the server, please try again.',
      code: 'cli-acp-network-issue',
      failureKind: 'acp-transport',
      retryable: true,
    },
    {
      name: 'credits too low',
      raw: '⚠ Your AI credits balance is too low to continue.',
      code: 'cli-acp-credits-exhausted',
      failureKind: 'rate-limit',
      retryable: false,
    },
    {
      name: 'RESOURCE_EXHAUSTED 429',
      raw: '\n⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded for token ya29.SECRET',
      code: 'cli-acp-resource-exhausted',
      failureKind: 'rate-limit',
      retryable: true,
    },
    {
      name: 'server high traffic (503)',
      raw: '⚠ Our servers are experiencing high traffic right now. Please try again later.',
      code: 'cli-acp-server-overloaded',
      failureKind: 'acp-transport',
      retryable: true,
    },
    {
      name: 'verification required',
      raw: '\n⚠ Verification Required',
      code: 'cli-acp-verification-required',
      failureKind: 'auth-or-isolation',
      retryable: false,
    },
    {
      name: 'PERMISSION_DENIED 403 ToS disabled',
      raw: '⚠ PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service.',
      code: 'cli-acp-account-disabled',
      failureKind: 'auth-or-isolation',
      retryable: false,
    },
    {
      name: 'direct ToS disabled',
      raw: '\n⚠ This service has been disabled in this account for violation of Terms of Service.',
      code: 'cli-acp-account-disabled',
      failureKind: 'auth-or-isolation',
      retryable: false,
    },
    {
      name: 'FAILED_PRECONDITION 400 user location unsupported',
      raw: '⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      code: 'cli-acp-location-unsupported',
      failureKind: 'acp-transport',
      retryable: true,
    },
    {
      name: 'FAILED_PRECONDITION 400 user location unsupported with surrounding newlines',
      raw: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
      code: 'cli-acp-location-unsupported',
      failureKind: 'acp-transport',
      retryable: true,
    },
    {
      name: 'standalone user location unsupported line',
      raw: '\nUser location is not supported for the API use.\n',
      code: 'cli-acp-location-unsupported',
      failureKind: 'acp-transport',
      retryable: true,
    },
    {
      name: 'warning-prefixed standalone user location unsupported line',
      raw: '⚠ User location is not supported for the API use.',
      code: 'cli-acp-location-unsupported',
      failureKind: 'acp-transport',
      retryable: true,
    },
    {
      name: 'generic FAILED_PRECONDITION 400 without leaking raw detail',
      raw: '⚠ FAILED_PRECONDITION (code 400): Project billing disabled for token ya29.SECRET.',
      code: 'cli-acp-failed-precondition',
      failureKind: 'acp-executor',
      retryable: false,
    },
    {
      name: 'generic FAILED_PRECONDITION 400 with trailing newline',
      raw: '\n⚠ FAILED_PRECONDITION (code 400): Precondition check failed for ya29.SECRET\n',
      code: 'cli-acp-failed-precondition',
      failureKind: 'acp-executor',
      retryable: false,
    },
  ])(
    'intercepts fatal silent error ($name) both whole and char-by-char without leaking raw text',
    ({ raw, code, failureKind, retryable }) => {
      for (const chunks of [[raw], splitCharByChar(raw)]) {
        const emitted: string[] = [];
        const filter = new AntigravityAcpOutputFilter({ onEmit: (c) => emitted.push(c) });
        let caught: unknown;
        try {
          for (const chunk of chunks) filter.push(chunk);
          filter.flush();
        } catch (err) {
          caught = err;
        }
        expect(emitted).toEqual([]);
        expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
        expect(caught).toMatchObject({ code, failureKind, retryable });
        expect((caught as Error).message).not.toContain('ya29.SECRET');
      }
    },
  );

  it('intercepts Individual / Third-party quota reached and retains only safe reset duration (no email/token)', () => {
    const lines = [
      {
        raw: '⚠ Individual quota reached for alice@example.com (token ya29.SECRET_123). Resets in 1h18m40s.\n',
        resetAfter: '1h18m40s',
      },
      {
        raw: '\n⚠ Third-party quota reached for bob@corp.io. Try again in 45m.',
        resetAfter: '45m',
      },
    ];
    for (const { raw, resetAfter } of lines) {
      let caught: unknown;
      try {
        runFilter(splitCharByChar(raw));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
      expect(caught).toMatchObject({
        code: 'cli-acp-quota-reached',
        failureKind: 'rate-limit',
        retryable: false,
        resetAfter,
      });
      const msg = (caught as Error).message;
      expect(msg).toContain(resetAfter);
      expect(msg).not.toContain('alice@example.com');
      expect(msg).not.toContain('bob@corp.io');
      expect(msg).not.toContain('ya29.SECRET_123');
    }
    expect(extractSafeResetDuration('Resets in 2h5m30s')).toBe('2h5m30s');
    expect(extractSafeResetDuration('Quota reached for gemini-3d-pro. Resets in 1h18m40s.')).toBe(
      '1h18m40s',
    );
    expect(extractSafeResetDuration('No duration here')).toBeUndefined();
  });

  it('preserves normal prose starting with ⚠ and exact chunk boundaries on false alarms', () => {
    const res = runFilter(['⚠', ' 提示：这是正常正文，提及 ⚠ agent executor error: 含义。']);
    expect(res.emitted).toEqual(['⚠', ' 提示：这是正常正文，提及 ⚠ agent executor error: 含义。']);

    const bare = runFilter(['⚠']);
    expect(bare.emitted).toEqual(['⚠']);

    const englishA = runFilter([
      'A',
      ' normal sentence.\nError: not a discard banner.\nA response that continues normally.\nUser asked for a calm scene.\nUpon arrival, the gate stood open.',
    ]);
    expect(englishA.text).toBe(
      'A normal sentence.\nError: not a discard banner.\nA response that continues normally.\nUser asked for a calm scene.\nUpon arrival, the gate stood open.',
    );
    expect(runFilter(['Answer 1.']).emitted).toEqual(['Answer 1.']);
    expect(runFilter(['U', 'pon dawn.']).emitted).toEqual(['U', 'pon dawn.']);
  });

  it('gates bare User location is not supported on zero prior prose/reasoning while keeping warning-prefixed forms always active', () => {
    const troubleshooting =
      '常见报错：\nUser location is not supported for the API use.\n检查代理后重试。';
    for (const chunks of [
      [troubleshooting],
      ['常见报错：\n', 'User location is not supported for the API use.\n', '检查代理后重试。'],
      splitCharByChar(troubleshooting),
    ]) {
      const res = runFilter(chunks);
      expect(res.text).toBe(troubleshooting);
    }

    // After reasoning has been emitted, even line-0 bare text must pass through as prose.
    const bareQuote = 'User location is not supported for the API use.\n请切换代理节点。';
    for (const chunks of [[bareQuote], splitCharByChar(bareQuote)]) {
      const emitted: string[] = [];
      const filter = new AntigravityAcpOutputFilter({
        onEmit: (c) => emitted.push(c),
        hasReasoning: () => true,
      });
      for (const ch of chunks) filter.push(ch);
      filter.flush();
      expect(emitted.join('')).toBe(bareQuote);
    }

    // With zero prose and zero reasoning, bare error at stream start (or after blank line) is still intercepted.
    for (const raw of [
      'User location is not supported for the API use.',
      '\nUser location is not supported for the API use.\n',
    ]) {
      for (const chunks of [[raw], splitCharByChar(raw)]) {
        const emitted: string[] = [];
        const filter = new AntigravityAcpOutputFilter({
          onEmit: (c) => emitted.push(c),
          hasReasoning: () => false,
        });
        let caught: unknown;
        try {
          for (const ch of chunks) filter.push(ch);
          filter.flush();
        } catch (err) {
          caught = err;
        }
        expect(emitted).toEqual([]);
        expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
        expect(caught).toMatchObject({
          code: 'cli-acp-location-unsupported',
          failureKind: 'acp-transport',
          retryable: true,
        });
      }
    }

    // Warning-prefixed forms remain active even after visible prose or reasoning.
    for (const banner of [
      '⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      '⚠ User location is not supported for the API use.',
    ]) {
      for (const hasReasoning of [false, true]) {
        const input = `已有正文。\n${banner}\n`;
        for (const chunks of [[input], splitCharByChar(input)]) {
          const filter = new AntigravityAcpOutputFilter({
            onEmit: () => {},
            hasReasoning: () => hasReasoning,
          });
          let caught: unknown;
          try {
            for (const ch of chunks) filter.push(ch);
            filter.flush();
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
          expect(caught).toMatchObject({
            code: 'cli-acp-location-unsupported',
            failureKind: 'acp-transport',
            retryable: true,
          });
        }
      }
    }
  });

  it('registers safe diagnostics for location-unsupported and failed-precondition without triggering AIMD rate-limit cooldown', () => {
    const locationErr = new AntigravityAcpSilentError({
      code: 'cli-acp-location-unsupported',
      failureKind: 'acp-transport',
      stage: 'location-unsupported',
      retryable: true,
    });
    const preconditionErr = new AntigravityAcpSilentError({
      code: 'cli-acp-failed-precondition',
      failureKind: 'acp-executor',
      stage: 'failed-precondition',
      retryable: false,
    });
    expect(extractSafeCliErrorInfo(locationErr)).toEqual({
      errorCode: 'cli-acp-location-unsupported',
      failureKind: 'acp-transport',
      providerKind: 'antigravity-cli',
      stage: 'location-unsupported',
    });
    expect(extractSafeCliErrorInfo(preconditionErr)).toEqual({
      errorCode: 'cli-acp-failed-precondition',
      failureKind: 'acp-executor',
      providerKind: 'antigravity-cli',
      stage: 'failed-precondition',
    });
    expect(isUpstreamRiskControlError(locationErr)).toBe(false);
    expect(isUpstreamRiskControlError(preconditionErr)).toBe(false);
  });

  it('intercepts silent ⚠ NOT_FOUND (code 404): banners (incl. whitespace variants & char-by-char) without false-positiving prose discussing 404', () => {
    const banners = [
      '⚠ NOT_FOUND (code 404): Requested entity was not found.',
      '⚠  NOT_FOUND  ( code  404 ) : Requested entity was not found.',
      '⚠\tNOT_FOUND(code 404): Entity missing',
      '已有正文。\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
    ];
    for (const input of banners) {
      for (const chunks of [[input], splitCharByChar(input)]) {
        let caught: unknown;
        try {
          runFilter(chunks);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
        expect(caught).toMatchObject({
          code: 'cli-acp-not-found',
          failureKind: 'acp-transport',
          stage: 'not-found',
          retryable: true,
        });
      }
    }

    // Normal novel prose mentioning 404 or lacking the strict `⚠ ` prefix MUST NOT be intercepted.
    const safeProseCases = [
      '屏幕跳出了一行红字：NOT_FOUND (code 404): Requested entity was not found.',
      'NOT_FOUND (code 404): Requested entity was not found.',
      '⚠NOT_FOUND (code 404): missing space after warning glyph',
      '⚠ NOT_FOUND (code 500): non-404 status in fictional log',
      '她在404号房间里找到了一枚生锈的钥匙。',
    ];
    for (const prose of safeProseCases) {
      expect(runFilter([prose]).text).toBe(prose);
      expect(runFilter(splitCharByChar(prose)).text).toBe(prose);
    }

    const notFoundErr = new AntigravityAcpSilentError({
      code: 'cli-acp-not-found',
      failureKind: 'acp-transport',
      stage: 'not-found',
      retryable: true,
    });
    expect(isRetryableAcpSilentError(notFoundErr)).toBe(true);
    expect(isUpstreamRiskControlError(notFoundErr)).toBe(false);
    expect(extractSafeCliErrorInfo(notFoundErr)).toEqual({
      errorCode: 'cli-acp-not-found',
      failureKind: 'acp-transport',
      providerKind: 'antigravity-cli',
      stage: 'not-found',
    });

    const idleErr = new AntigravityAcpStreamIdleTimeoutError(
      'post-text',
      120_000,
      0,
      undefined,
      false,
    );
    expect(isUpstreamRiskControlError(idleErr)).toBe(false);
    expect(extractSafeCliErrorInfo(idleErr)).toEqual({
      errorCode: 'cli-acp-stream-idle-timeout',
      failureKind: 'acp-transport',
      providerKind: 'antigravity-cli',
      stage: 'stream-idle-timeout',
    });
  });

  it('strips AGY 1.5.14 "A response attempt was discarded" notices across prefix variants and triggers onAttemptDiscarded', () => {
    const variants = [
      'A response attempt was discarded because it contained an improperly formatted function call.\nPlease use a properly formatted function call.\nRetries remaining: 3\n',
      '⚠ A response attempt was discarded.\nPlease try again.\nRetries remaining: 2.\n',
      'Error: A response attempt was discarded due to malformed call.\nRetries remaining: 1\n',
      '⚠ Error: A response attempt was discarded.\nPlease use a properly formatted function call.\nRetries remaining: 3\n',
    ];
    for (const notice of variants) {
      for (const mode of ['single', 'char'] as const) {
        const emitted: string[] = [];
        let discardCount = 0;
        const filter = new AntigravityAcpOutputFilter({
          onEmit: (chunk) => emitted.push(chunk),
          onAttemptDiscarded: () => {
            discardCount++;
            emitted.length = 0;
            // Even if a caller calls resetSegment() inside onAttemptDiscarded, trailing notice lines must still be stripped.
            filter.resetSegment();
          },
        });
        const full = `草稿一正文\n${notice}干净的正文二`;
        const chunks = mode === 'single' ? [full] : splitCharByChar(full);
        for (const chunk of chunks) filter.push(chunk);
        filter.flush();
        expect(discardCount).toBe(1);
        expect(emitted.join('')).toBe('干净的正文二');
      }
    }

    // Output-token cutoff continuation does NOT fire onAttemptDiscarded (must preserve first half of prose)
    let cutoffDiscards = 0;
    const cutoffEmitted: string[] = [];
    const cutoffFilter = new AntigravityAcpOutputFilter({
      onEmit: (chunk) => cutoffEmitted.push(chunk),
      onAttemptDiscarded: () => {
        cutoffDiscards++;
      },
    });
    cutoffFilter.push(
      '前半段正文\n⚠ Your previous response was cut off because it exceeded the output token limit.\nPlease continue from where you left off.\nRetries remaining: 2.\n后半段正文',
    );
    cutoffFilter.flush();
    expect(cutoffDiscards).toBe(0);
    expect(cutoffEmitted.join('')).toBe('前半段正文后半段正文');

    // EOF-only discarded line still triggers onAttemptDiscarded and emits nothing
    let eofDiscards = 0;
    const eofEmitted: string[] = [];
    const eofFilter = new AntigravityAcpOutputFilter({
      onEmit: (chunk) => eofEmitted.push(chunk),
      onAttemptDiscarded: () => {
        eofDiscards++;
      },
    });
    for (const ch of splitCharByChar('A response attempt was discarded.')) eofFilter.push(ch);
    eofFilter.flush();
    expect(eofDiscards).toBe(1);
    expect(eofEmitted).toEqual([]);
  });
});

describe('Slash command defusal & restoration (Item 2)', () => {
  it('defuses all DEFAULT_SLASH_COMMANDS at string start/end and Go unicode.IsSpace boundaries', () => {
    for (const cmd of DEFAULT_SLASH_COMMANDS) {
      expect(defuseSlashCommands(`/${cmd}`)).toBe(`/${SLASH_DEFUSE_MARKER}${cmd}`);
      expect(defuseSlashCommands(`请帮我 /${cmd} 一下`)).toBe(
        `请帮我 /${SLASH_DEFUSE_MARKER}${cmd} 一下`,
      );
      expect(defuseSlashCommands(`\u3000/${cmd}\u00a0`)).toBe(
        `\u3000/${SLASH_DEFUSE_MARKER}${cmd}\u00a0`,
      );
    }
    // Consecutive slash commands separated by a single space
    expect(defuseSlashCommands('/plan /learn /goal')).toBe(
      `/${SLASH_DEFUSE_MARKER}plan /${SLASH_DEFUSE_MARKER}learn /${SLASH_DEFUSE_MARKER}goal`,
    );
    // Custom dynamic commands from available_commands_update
    expect(
      defuseSlashCommands('run /custom-skill now', [...DEFAULT_SLASH_COMMANDS, 'custom-skill']),
    ).toBe(`run /${SLASH_DEFUSE_MARKER}custom-skill now`);
    // Idempotent
    const once = defuseSlashCommands('/grill-me please');
    expect(defuseSlashCommands(once)).toBe(once);
  });

  it('never alters URLs, file paths, backticks, punctuation-attached tokens, or mismatched case', () => {
    const untouched = [
      'https://example.com/plan',
      'http://localhost:3000/learn/guide',
      '/path/to/learn',
      'foo/bar/plan',
      '`/learn`',
      '/learn.',
      '/plan,',
      '(/goal)',
      '/Learn',
      '/PLAN',
      '/planner',
      '/unknown-cmd',
    ];
    for (const sample of untouched) {
      expect(defuseSlashCommands(sample)).toBe(sample);
    }
  });

  it('recursively restores defused slash commands inside nested tool arguments without corrupting other text', () => {
    const input = {
      query: `执行 /${SLASH_DEFUSE_MARKER}plan 与 /${SLASH_DEFUSE_MARKER}grill-me.`,
      nested: [
        `/${SLASH_DEFUSE_MARKER}learn`,
        {
          untouched: `/${SLASH_DEFUSE_MARKER}planner`,
          other: `/${SLASH_DEFUSE_MARKER}not-a-cmd`,
          count: 3,
          flag: null,
        },
      ],
    };
    const restored = restoreSlashCommands(input);
    expect(restored).toEqual({
      query: '执行 /plan 与 /grill-me.',
      nested: [
        '/learn',
        {
          untouched: `/${SLASH_DEFUSE_MARKER}planner`,
          other: `/${SLASH_DEFUSE_MARKER}not-a-cmd`,
          count: 3,
          flag: null,
        },
      ],
    });
    // Unchanged objects keep identity
    const clean = { a: 'hello', b: [1, 2] };
    expect(restoreSlashCommands(clean)).toBe(clean);

    // Crafted __proto__ own property is defined safely without prototype pollution
    const crafted = JSON.parse(
      `{"__proto__":{"polluted":"/${SLASH_DEFUSE_MARKER}plan"},"ok":"/${SLASH_DEFUSE_MARKER}learn"}`,
    ) as Record<string, unknown>;
    const safeRestored = restoreSlashCommands(crafted) as Record<string, unknown>;
    expect(Object.getPrototypeOf(safeRestored)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(safeRestored, '__proto__')).toBe(true);
    expect(safeRestored.ok).toBe('/learn');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
