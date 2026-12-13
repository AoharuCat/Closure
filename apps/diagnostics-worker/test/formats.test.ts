import { describe, it, expect } from 'vitest';
import { verifyFormat, validateFileDeclaration } from '../src/formats';
import { sha256, readBounded } from '../src/platform';
import { LOCAL_LOG_EVENT_NAMES } from '../../../packages/shared-contracts/src/logging/eventNames';

const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
describe('bounded attachment verification', () => {
  it('accepts only fixed safe logs/environment and rejects raw secrets/paths', () => {
    const log = {
      at: '2026-11-12T12:00:00.000Z',
      code: 'storage_failed',
      source: 'storage',
      severity: 'error',
      outcome: 'failed',
      count: 1,
    };
    const record = {
      at: log.at,
      source: 'main',
      level: 'error',
      event: LOCAL_LOG_EVENT_NAMES[0],
      error: { type: 'TypeError', frames: [{ file: 'main/index.ts', line: 12, column: 3 }] },
    };
    const logs = { schemaVersion: 1, generatedAt: log.at, records: [record], events: [log] };
    expect(() => verifyFormat('safe_logs', 'application/json', encode(logs))).not.toThrow();
    expect(() =>
      verifyFormat(
        'safe_logs',
        'application/json',
        encode({ ...logs, records: [{ ...record, message: 'sk-secret path and raw error' }] }),
      ),
    ).toThrow('unsafe_log_shape');
    expect(() => verifyFormat('safe_logs', 'application/json', encode([log]))).toThrow(
      'unsafe_log_shape',
    );
    const env = {
      schemaVersion: 1,
      platform: 'windows',
      arch: 'x64',
      release: '0.5.0',
      buildId: 'af7ac4df',
    };
    expect(() => verifyFormat('environment', 'application/json', encode(env))).not.toThrow();
    expect(() =>
      verifyFormat('environment', 'application/json', encode({ ...env, home: 'C:/Users/private' })),
    ).toThrow('unsafe_environment');
    expect(() =>
      verifyFormat('environment', 'application/json', encode({ ...env, buildId: 'sk-secret' })),
    ).toThrow('unsafe_environment');
    expect(() => verifyFormat('text', 'text/plain', new Uint8Array([0xff, 0xfe]))).toThrow(
      'attachment_invalid_utf8',
    );
    expect(() => verifyFormat('text', 'text/plain', new Uint8Array([0]))).toThrow(
      'attachment_control_bytes',
    );
  });
  it('enforces type/size pairing and does not decompress or accept arbitrary archives', () => {
    expect(() => validateFileDeclaration('screenshot', 'text/plain', 100)).toThrow(
      'unsupported_attachment',
    );
    expect(() => validateFileDeclaration('screenshot', 'image/png', 2 * 1024 * 1024 + 1)).toThrow(
      'unsupported_attachment',
    );
    expect(() =>
      validateFileDeclaration('environment', 'application/json', 256 * 1024 + 1),
    ).toThrow('unsupported_attachment');
    expect(() => validateFileDeclaration('text', 'application/gzip', 100)).toThrow(
      'unsupported_attachment',
    );
    expect(() => verifyFormat('screenshot', 'image/png', new Uint8Array(45))).toThrow(
      'invalid_png',
    );
    expect(() => verifyFormat('screenshot', 'image/jpeg', new Uint8Array(45))).toThrow(
      'invalid_jpeg',
    );
  });
  it('checks actual PNG structure and image dimensions', () => {
    // A real 1x1 PNG. Structural inspection does not decode or execute content.
    const png = new Uint8Array(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j24UAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    expect(() => verifyFormat('screenshot', 'image/png', png)).not.toThrow();
    const huge = png.slice();
    new DataView(huge.buffer).setUint32(16, 20000);
    expect(() => verifyFormat('screenshot', 'image/png', huge)).toThrow('image_dimensions');
    expect(() => verifyFormat('screenshot', 'image/png', png.subarray(0, png.length - 1))).toThrow(
      'invalid_png',
    );
  });
  it('validates maximum 20MiB Windows minidump directory and hashes actual bytes', async () => {
    const data = new Uint8Array(20 * 1024 * 1024),
      v = new DataView(data.buffer);
    v.setUint32(0, 0x504d444d, true);
    v.setUint32(4, 0xa793, true);
    v.setUint32(8, 1, true);
    v.setUint32(12, 32, true);
    v.setUint32(32, 3, true);
    v.setUint32(36, data.length - 44, true);
    v.setUint32(40, 44, true);
    expect(() => verifyFormat('native_dump', 'application/octet-stream', data)).not.toThrow();
    const digest = await sha256(data);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    data[data.length - 1] = 1;
    expect(await sha256(data)).not.toBe(digest);
    v.setUint32(40, data.length, true);
    expect(() => verifyFormat('native_dump', 'application/octet-stream', data)).toThrow(
      'invalid_minidump',
    );
  });
  it('cancels oversize streams at the boundary before JSON parsing or full buffering', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(8));
        c.enqueue(new Uint8Array(8));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBounded(stream, 10)).rejects.toMatchObject({ code: 'body_too_large' });
    expect(cancelled).toBe(true);
  });
});
