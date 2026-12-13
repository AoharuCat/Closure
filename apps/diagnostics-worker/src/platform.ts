// Structural subset of the Workers binding: no runtime SDK or new dependency.
export interface Result<T = Record<string, unknown>> {
  results: T[];
  meta: { changes: number };
  success: boolean;
}
export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<Result<T>>;
  run(): Promise<Result>;
}
export interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<Result[]>;
}
export interface Env {
  DB?: Database;
  ADMIN_SECRET?: string;
  RATE_SECRET?: string;
  INGEST_CLIENT_KEY?: string;
  ENABLED?: string;
  DRIVE_ENABLED?: string;
  DRIVE_CLIENT_ID?: string;
  DRIVE_CLIENT_SECRET?: string;
  DRIVE_REFRESH_TOKEN?: string;
  DRIVE_FOLDER_ID?: string;
}
export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export class Fault extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}
export const fail = (status: number, code: string): never => {
  throw new Fault(status, code);
};
export async function sha256(value: string | Uint8Array): Promise<string> {
  const input = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', input as BufferSource);
  return [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, '0')).join('');
}
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(signature)].map((n) => n.toString(16).padStart(2, '0')).join('');
}
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  const left = new Uint8Array(a.length / 2);
  const right = new Uint8Array(b.length / 2);
  let invalid = 0;
  const nibble = (c: number) =>
    c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
  for (let i = 0; i < left.length; i++) {
    const lh = nibble(a.charCodeAt(i * 2)),
      ll = nibble(a.charCodeAt(i * 2 + 1));
    const rh = nibble(b.charCodeAt(i * 2)),
      rl = nibble(b.charCodeAt(i * 2 + 1));
    if (lh < 0 || ll < 0 || rh < 0 || rl < 0) invalid = 1;
    left[i] = ((lh & 15) << 4) | (ll & 15);
    right[i] = ((rh & 15) << 4) | (rl & 15);
  }
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
  };
  let equal: boolean;
  if (typeof subtle.timingSafeEqual === 'function') {
    equal = subtle.timingSafeEqual(left, right);
  } else {
    let diff = 0;
    for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
    equal = diff === 0;
  }
  return invalid === 0 && equal;
}
export async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) {
        await reader.cancel();
        fail(413, 'body_too_large');
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
