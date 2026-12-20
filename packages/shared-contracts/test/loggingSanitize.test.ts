import { describe, expect, it } from 'vitest';
import {
  createPinoLogSanitizer,
  sanitizeLogMessage,
  sanitizeLogValue,
} from '../src/logging/sanitize';

const secret = 'sentinel-runtime-credential-without-vendor-prefix';
const content = 'SENTINEL_PRIVATE_NOVEL_AND_MODEL_REPLY';
const options = {
  knownSecrets: [secret],
  eventNames: ['tool:execute', 'model:failed'],
  appRoots: ['C:/installed/Closure'],
};

describe('local log sanitization', () => {
  it('preserves registered fixed events, useful numeric metadata and error categories', () => {
    expect(sanitizeLogMessage('tool:execute', options)).toBe('tool:execute');
    expect(sanitizeLogValue({ message: 'tool:execute' }, options)).toEqual({
      message: 'tool:execute',
    });
    expect(
      sanitizeLogValue(
        { event: 'model:failed', component: 'gateway', durationMs: 24, inputTokens: 7 },
        options,
      ),
    ).toEqual({ event: 'model:failed', component: 'gateway', durationMs: 24, inputTokens: 7 });
  });

  it('omits raw messages, interpolation and known content fields at nested array depth', () => {
    expect(sanitizeLogMessage(`failed: ${content} ${secret}`, options)).toBe('[content omitted]');
    const safe = sanitizeLogValue(
      {
        prompt: content,
        systemPrompt: content,
        response: { text: content },
        attachment: content,
        modelReply: content,
        responseText: content,
        requestBody: content,
        attachmentData: content,
        rows: [
          { body: content, apiKey: secret, message: content },
          [{ output: content, rawMessage: content }],
        ],
      },
      options,
    );
    const json = JSON.stringify(safe);
    expect(json).not.toContain(secret);
    expect(json).not.toContain(content);
    expect(json).toContain('[content omitted]');
    expect(json).toContain('[redacted]');
  });

  it('omits string errors and transcript line excerpts without needing to recognize their secrets', () => {
    const raw = 'Unexpected token in JSON: PRIVATE_NOVEL_EXCERPT unprefixed-custom-credential';
    const safe = sanitizeLogValue(
      { err: raw, error: raw, line: raw, rows: [{ err: raw, line: raw }], lineNumber: 12 },
      options,
    );
    expect(safe).toEqual({
      err: '[content omitted]',
      error: '[content omitted]',
      line: '[content omitted]',
      rows: [{ err: '[content omitted]', line: '[content omitted]' }],
      lineNumber: 12,
    });
    expect(createPinoLogSanitizer(options).serializers.err(raw)).toBe('[content omitted]');
    expect(sanitizeLogMessage('tool:execute', options)).toBe('tool:execute');
  });

  it('hides whole paths with spaces in path fields and embedded metadata prose', () => {
    const windows = 'C:\\Users\\Author Name\\Documents\\My Secret Novel\\chapter.md';
    const posix = '/Users/Author Name/Documents/My Secret Novel/chapter.md';
    const safe = sanitizeLogValue(
      {
        projectDir: windows,
        projectPath: posix,
        relPath: 'My Secret Novel/chapter.md',
        filePath: windows,
        cwd: posix,
        location: windows,
        windowsNote: `read failed at ${windows}; retry unavailable`,
        posixNote: `read failed at '${posix}'; retry unavailable`,
      },
      options,
    );
    const json = JSON.stringify(safe);
    for (const forbidden of ['Author', 'Name', 'My Secret Novel', 'chapter.md', 'C:', '/Users'])
      expect(json).not.toContain(forbidden);
    expect(json).toContain('[path]');
    expect(sanitizeLogMessage('tool:execute', options)).toBe('tool:execute');
  });

  it('ignores filesystem-root appRoots and keeps only frames under the exact trusted application root', () => {
    const error = new Error('private');
    error.stack =
      'Error: private\n    at user (/Users/alice/SecretNovel/private.js:12:3)\n    at user (C:\\Users\\alice\\SecretNovel\\private.js:12:3)\n    at app (C:\\installed\\Closure\\main.js:4:2)\n    at app (c:\\installed\\closure\\SubDir\\Renderer.js:5:6)\n    at app (/opt/Closure/main.js:8:4)';
    const safe = sanitizeLogValue(error, {
      appRoots: ['/', 'C:\\', 'C:', '', 'C:/installed/Closure', '/opt/Closure'],
    }) as { stack: string[] };
    expect(safe.stack).toEqual([
      'at <app>/main.js:4:2',
      'at <app>/SubDir/Renderer.js:5:6',
      'at <app>/main.js:8:4',
    ]);
    expect(JSON.stringify(safe)).not.toContain('alice');
    expect(JSON.stringify(safe)).not.toContain('SecretNovel');
  });

  it('removes prefixed credentials and assignments embedded in ordinary string values', () => {
    const credentials = [
      'sk-proj-AbCd12345678901234567890',
      'AIzaSyA123456789012345678901234567890',
      'ghp_123456789012345678901234567890',
      'github_pat_1234567890123456789012345',
      'xoxb-12345678901234567890',
      'AKIA1234567890ABCDEF',
      ['ey', 'J', 'syntheticHeader', '.', 'syntheticPayload', '.', 'test-signature'].join(''),
    ];
    for (const credential of credentials) {
      expect(
        JSON.stringify(sanitizeLogValue({ detail: `prefix ${credential} suffix` }, options)),
      ).not.toContain(credential);
    }
    const json = JSON.stringify(
      sanitizeLogValue(
        { detail: `Bearer ${secret} token=ASSIGNMENT_SENTINEL`, note: secret },
        options,
      ),
    );
    for (const credential of [secret, 'ASSIGNMENT_SENTINEL'])
      expect(json).not.toContain(credential);
  });

  it('removes query values, URL credentials, absolute paths, encoded secrets and dynamic secret keys', () => {
    const json = JSON.stringify(
      sanitizeLogValue(
        {
          endpoint: `https://username:password@example.test/private/${content}?token=${secret}#fragment`,
          location: `C:\\Users\\private-user\\${secret}\\novel.txt`,
          other: `/home/private-user/${content}/novel.txt`,
          note: encodeURIComponent('secret with / spaces'),
          [secret]: 'value',
        },
        { ...options, knownSecrets: [...options.knownSecrets, 'secret with / spaces'] },
      ),
    );
    for (const forbidden of [
      secret,
      content,
      'private-user',
      'username',
      'password',
      'fragment',
      'secret%20with',
    ])
      expect(json).not.toContain(forbidden);
  });

  it('retains a slash separator in a fixed event while still hiding real absolute paths', () => {
    const event =
      'material reindex: lane unresolvable (project unregistered / malformed row?) - skipping';
    expect(sanitizeLogMessage(event, { eventNames: [event] })).toBe(event);
    expect(sanitizeLogValue({ location: '/home/private-user/secret.txt' })).toEqual({
      location: '[path]',
    });
  });

  it('keeps only safe app-relative and Node frames from Error, serialized Error and cause', () => {
    const err = Object.assign(new TypeError(`${secret} ${content}`), { code: 'EACCES' });
    err.stack = `TypeError: ${secret} ${content}\n    at fn (C:\\installed\\Closure\\apps\\desktop\\main.js:12:3)\n    at private (C:\\Users\\private-user\\project\\${secret}.js:3:2)\n    at node:internal/process/task_queues:95:5`;
    err.cause = new Error(content);
    const safe = sanitizeLogValue(err, options) as { type: string; code: string; stack: string[] };
    expect(safe.type).toBe('TypeError');
    expect(safe.code).toBe('EACCES');
    expect(safe.stack).toEqual([
      'at <app>/apps/desktop/main.js:12:3',
      'at node:internal/process/task_queues:95:5',
    ]);
    expect(sanitizeLogValue({ err: safe }, options)).toEqual({ err: safe });
    const serialized = sanitizeLogValue(
      { err: { type: 'TypeError', message: content, stack: err.stack } },
      options,
    );
    for (const value of [safe, serialized]) {
      const json = JSON.stringify(value);
      for (const forbidden of [secret, content, 'private-user', 'C:', 'installed'])
        expect(json).not.toContain(forbidden);
    }
  });

  it('does not invoke getters, toJSON, or serialize binary attachment data', () => {
    let calls = 0;
    const value = {
      get detail() {
        calls++;
        return secret;
      },
      toJSON() {
        calls++;
        return { secret };
      },
      bytes: new Uint8Array([1, 2, 3]),
    };
    expect(sanitizeLogValue(value, options)).toEqual({
      detail: '[accessor omitted]',
      bytes: '[content omitted]',
    });
    const err = new Error('safe');
    Object.defineProperty(err, 'stack', {
      get() {
        calls++;
        return secret;
      },
    });
    Object.defineProperty(err, 'name', {
      get() {
        calls++;
        return secret;
      },
    });
    expect(JSON.stringify(sanitizeLogValue({ err }, options))).not.toContain(secret);
    expect(sanitizeLogValue({ err: Object.create(null) }, options)).toMatchObject({
      err: { type: 'Error' },
    });
    expect(calls).toBe(0);
  });

  it('bounds cycles, depth, node count and serialized UTF-8 bytes', () => {
    const value: Record<string, unknown> = { detail: '文'.repeat(20_000) };
    value.self = value;
    value.deep = { child: { child: { child: { child: { note: content } } } } };
    const json = JSON.stringify(
      sanitizeLogValue(value, { ...options, maxDepth: 3, maxBytes: 1024, maxStringBytes: 64 }),
    );
    expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(1024);
    expect(json).toContain('[circular]');
    expect(json).toContain('[size limit]');
    expect(json).not.toContain(content);
    const many = sanitizeLogValue(
      Array.from({ length: 10_000 }, () => ({ detail: 'x'.repeat(400) })),
      { maxNodes: 8, maxBytes: 256 },
    );
    expect(new TextEncoder().encode(JSON.stringify(many)).length).toBeLessThanOrEqual(256);
  });

  it('provides a hook/serializer that drops free-form formatting arguments', () => {
    const sanitizer = createPinoLogSanitizer(options);
    const calls: unknown[][] = [];
    const method = (...args: unknown[]) => {
      calls.push(args);
    };
    sanitizer.hooks.logMethod(
      [{ prompt: content, apiKey: secret }, 'tool:execute', secret],
      method,
    );
    sanitizer.hooks.logMethod(['model failed %s', content, secret], method);
    sanitizer.hooks.logMethod([new Error(`${secret} ${content}`)], method);
    expect(calls[0][1]).toBe('tool:execute');
    expect(calls[0]).toHaveLength(2);
    expect(calls[1]).toEqual(['[content omitted]']);
    const json = JSON.stringify([calls, sanitizer.serializers.err(new Error(content))]);
    expect(json).not.toContain(secret);
    expect(json).not.toContain(content);
  });

  it('keeps serialized records bounded and object-shaped, including oversized free-form values', () => {
    const sanitizer = createPinoLogSanitizer({ ...options, maxBytes: 256, maxStringBytes: 512 });
    const line = sanitizer.hooks.streamWrite(
      JSON.stringify({ msg: 'tool:execute', detail: '文'.repeat(170) }),
    );
    expect(JSON.parse(line)).toEqual({ level: 40, msg: 'logging:record-omitted' });
    expect(sanitizeLogValue({ detail: content.repeat(5000) })).toEqual({
      detail: '[content omitted]',
    });
  });
});
