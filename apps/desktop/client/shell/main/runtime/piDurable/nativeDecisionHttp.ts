import type { PreparedDecisionHttpRequest } from '@closure/model-protocols';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';

export interface NativeDecisionTransportLimits {
  readonly timeoutMs: number;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
}
export const nativeDecisionTransportLimits: NativeDecisionTransportLimits = {
  timeoutMs: 120_000,
  maxRequestBytes: 150 * 1024 * 1024,
  maxResponseBytes: 16 * 1024 * 1024,
};
export class NativeDecisionExecutionError extends Error {
  constructor(readonly code: string) {
    super(`native-decision:${code}`);
    this.name = 'NativeDecisionExecutionError';
  }
}

export function validateNativeDecisionLimits(limits: NativeDecisionTransportLimits): void {
  if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1))
    throw new NativeDecisionExecutionError('transport-limits-invalid');
}

/** A single already-admitted physical call. Redirects never forward credentials,
 * including redirects from one loopback address to a non-loopback destination. */
export async function dispatchNativeDecisionHttp(
  prepared: PreparedDecisionHttpRequest,
  signal: AbortSignal,
  limits: NativeDecisionTransportLimits,
  onDispatch: () => void,
): Promise<{ status: number; body: unknown }> {
  validateNativeDecisionLimits(limits);
  signal.throwIfAborted();
  const payload = JSON.stringify(prepared.body);
  if (Buffer.byteLength(payload) > limits.maxRequestBytes)
    throw new NativeDecisionExecutionError('request-size-limit');
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new NativeDecisionExecutionError('timeout')),
    limits.timeoutMs,
  );
  const combined = AbortSignal.any([signal, deadline.signal]);
  try {
    const destination = new URL(prepared.url);
    const originalHost = destination.host;
    const local = prepared.request.backend === 'llama-systemone';
    // Core HTTP makes a direct connection, independent of a global fetch proxy
    // dispatcher. localhost is pinned to IPv4 loopback; explicit ::1 stays IPv6.
    if (local && destination.hostname === 'localhost') destination.hostname = '127.0.0.1';
    const response = await new Promise<{ status: number; bytes: Buffer }>((done, reject) => {
      const request = destination.protocol === 'https:' ? requestHttps : requestHttp;
      const outgoing = request(
        destination,
        {
          method: prepared.method,
          headers: {
            ...prepared.headers,
            Host: originalHost,
            'Content-Length': String(Buffer.byteLength(payload)),
          },
          signal: combined,
          agent: false,
          ...(local && new URL(prepared.url).hostname === 'localhost'
            ? { servername: 'localhost' }
            : {}),
        },
        (incoming) => {
          const status = incoming.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            reject(new NativeDecisionExecutionError('redirect-refused'));
            incoming.destroy();
            return;
          }
          const declared = incoming.headers['content-length'];
          if (
            declared !== undefined &&
            (!/^\d+$/.test(declared) || Number(declared) > limits.maxResponseBytes)
          ) {
            reject(new NativeDecisionExecutionError('response-size-limit'));
            incoming.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let length = 0;
          incoming.on('data', (chunk: Buffer) => {
            length += chunk.byteLength;
            if (length > limits.maxResponseBytes) {
              reject(new NativeDecisionExecutionError('response-size-limit'));
              incoming.destroy();
            } else chunks.push(chunk);
          });
          incoming.on('end', () => done({ status, bytes: Buffer.concat(chunks) }));
          incoming.on('error', reject);
          incoming.on('aborted', () =>
            reject(new NativeDecisionExecutionError('response-incomplete')),
          );
        },
      );
      outgoing.on('error', reject);
      onDispatch();
      outgoing.end(payload);
    });
    let body: unknown;
    try {
      body = JSON.parse(response.bytes.toString('utf8'));
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new NativeDecisionExecutionError('response-json-invalid');
      throw error;
    }
    // Preserve a complete physical receipt even if caller cancellation arrived
    // just after its last byte. The coordinator settles it before checking signal.
    return { status: response.status, body };
  } catch (error) {
    if (deadline.signal.aborted) throw new NativeDecisionExecutionError('timeout');
    if (signal.aborted) throw new NativeDecisionExecutionError('cancelled');
    if (error instanceof NativeDecisionExecutionError) throw error;
    throw new NativeDecisionExecutionError('transport-failed');
  } finally {
    clearTimeout(timer);
  }
}
