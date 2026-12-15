import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import {
  IntegrityError,
  MAX_TARBALL_UNCOMPRESSED_BYTES,
  extractVerifiedNpmTarball,
} from './full-runtime-tar.mjs';

export { IntegrityError, MAX_TARBALL_UNCOMPRESSED_BYTES, extractVerifiedNpmTarball };

export const ALLOWED_FETCH_HOSTS = Object.freeze([
  'registry.npmjs.org',
  'huggingface.co',
  'hf-mirror.com',
  'hf.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'xethub.hf.co',
]);

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

const MAX_REDIRECTS = 8;
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export class TimeoutCircuitBreaker extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutCircuitBreaker';
  }
}

export class HeartbeatGuard {
  constructor(timeoutSec, phase, logFn = (line) => process.stdout.write(`${line}\n`)) {
    this.timeoutMs = timeoutSec > 0 ? timeoutSec * 1000 : Number.POSITIVE_INFINITY;
    this.phase = phase;
    this.log = logFn;
    this.startMs = Date.now();
    this.lastBeatMs = this.startMs;
  }

  remainingMs() {
    if (!Number.isFinite(this.timeoutMs)) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.timeoutMs - (Date.now() - this.startMs));
  }

  check(context = '') {
    const elapsedMs = Date.now() - this.startMs;
    if (elapsedMs > this.timeoutMs) {
      throw new TimeoutCircuitBreaker(
        `[TIMEOUT] phase=${this.phase} exceeded ${(this.timeoutMs / 1000).toFixed(1)}s ` +
          `(elapsed=${(elapsedMs / 1000).toFixed(1)}s) at ${context}`,
      );
    }
  }

  beat(message, force = false) {
    const now = Date.now();
    if (force || now - this.lastBeatMs >= 5000) {
      this.log(`[${this.phase} +${((now - this.startMs) / 1000).toFixed(1)}s] ${message}`);
      this.lastBeatMs = now;
    }
  }
}

export function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function isAllowedHost(hostname, allowlist = ALLOWED_FETCH_HOSTS) {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '');
  return allowlist.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

export function assertAllowedHttpsUrl(rawUrl, allowlist = ALLOWED_FETCH_HOSTS) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new Error(`Invalid download URL: ${rawUrl}`, { cause: err });
  }
  if (parsed.protocol !== 'https:') throw new Error(`Refusing non-HTTPS URL: ${rawUrl}`);
  if (parsed.username || parsed.password) throw new Error(`Refusing credentialed URL: ${rawUrl}`);
  if (!isAllowedHost(parsed.hostname, allowlist)) {
    throw new Error(`Host "${parsed.hostname}" is not in the trusted upstream allowlist`);
  }
  return parsed.href;
}

export async function computeFileSha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function isVerifiedRegularFile(filePath, expectedSize, expectedSha256) {
  if (!existsSync(filePath)) return false;
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink() || st.size !== expectedSize) return false;
  return (await computeFileSha256(filePath)) === expectedSha256;
}

function createIdleAbortHandle(guard, idleTimeoutMs, label) {
  const controller = new AbortController();
  let timer = null;
  const reset = () => {
    if (timer) clearTimeout(timer);
    const budget = Math.min(guard.remainingMs(), idleTimeoutMs);
    if (!Number.isFinite(budget)) return;
    timer = setTimeout(
      () => {
        const err = new Error(`Stream idle timeout (${idleTimeoutMs}ms) for ${label}`);
        err.code = 'STREAM_IDLE_TIMEOUT';
        controller.abort(err);
      },
      Math.max(1, budget),
    );
  };
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return { controller, reset, clear };
}

function readNextWithAbort(reader, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Stream aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Stream aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function openHttpsResponse(
  initialUrl,
  { guard, fetchImpl, allowlist, idleTimeoutMs, label },
) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    guard.check(currentUrl);
    const safeUrl = assertAllowedHttpsUrl(currentUrl, allowlist);
    const idle = createIdleAbortHandle(guard, idleTimeoutMs, label ?? safeUrl);
    idle.reset();
    let response;
    try {
      response = await fetchImpl(safeUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: idle.controller.signal,
        headers: {
          'User-Agent': 'Closure-Cloud-Release/0.5.1',
          'Accept-Encoding': 'identity',
        },
      });
    } catch (err) {
      idle.clear();
      throw err;
    }
    if (response.status >= 300 && response.status < 400) {
      idle.clear();
      const location = response.headers.get('location');
      await response.body?.cancel?.().catch(() => {});
      if (!location)
        throw new Error(`HTTP ${response.status} redirect missing Location: ${safeUrl}`);
      currentUrl = new URL(location, safeUrl).href;
      continue;
    }
    if (!response.ok || !response.body) {
      idle.clear();
      const err = new Error(`HTTP ${response.status} (${response.statusText}) for ${safeUrl}`);
      err.httpStatus = response.status;
      throw err;
    }
    return { response, idle };
  }
  throw new Error(`Exceeded max redirects (${MAX_REDIRECTS}) for ${initialUrl}`);
}

async function streamHttpsBody({
  url,
  label,
  guard,
  fetchImpl,
  allowlist,
  idleTimeoutMs,
  onHeaders,
  onChunk,
}) {
  const { response, idle } = await openHttpsResponse(url, {
    guard,
    fetchImpl,
    allowlist,
    idleTimeoutMs,
    label,
  });
  const headerLen = Number(response.headers.get('content-length') || 0);
  try {
    onHeaders(headerLen);
  } catch (err) {
    idle.clear();
    await response.body.cancel?.().catch(() => {});
    throw err;
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      guard.check(label);
      idle.reset();
      const { done, value } = await readNextWithAbort(reader, idle.controller.signal);
      if (done) break;
      await onChunk(Buffer.from(value));
    }
  } finally {
    idle.clear();
    await reader.cancel?.().catch(() => {});
    reader.releaseLock();
  }
}

async function writeChunkWithBackpressure(out, chunk) {
  if (out.write(chunk)) return;
  await new Promise((resolve, reject) => {
    const onDrain = () => {
      out.off('error', onError);
      resolve();
    };
    const onError = (err) => {
      out.off('drain', onDrain);
      reject(err);
    };
    out.once('drain', onDrain);
    out.once('error', onError);
  });
}

function isRetryableError(err) {
  if (err instanceof IntegrityError || err instanceof TimeoutCircuitBreaker) return false;
  return !err?.httpStatus || RETRYABLE_HTTP_STATUSES.has(err.httpStatus);
}

export async function downloadVerifiedFile({
  urls,
  destPath,
  expectedSize,
  expectedSha256,
  label,
  guard,
  fetchImpl = fetch,
  allowlist = ALLOWED_FETCH_HOSTS,
  maxAttemptsPerUrl = 3,
  idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
}) {
  if (await isVerifiedRegularFile(destPath, expectedSize, expectedSha256)) {
    return { status: 'cached', bytes: expectedSize, sha256: expectedSha256 };
  }
  mkdirSync(path.dirname(destPath), { recursive: true });
  let lastError = null;

  for (const url of urls) {
    for (let attempt = 1; attempt <= maxAttemptsPerUrl; attempt += 1) {
      const partPath = `${destPath}.${randomUUID()}.part`;
      let out = null;
      try {
        guard.check(label);
        const hash = createHash('sha256');
        let received = 0;
        let lastReportBytes = 0;
        out = createWriteStream(partPath);

        await streamHttpsBody({
          url,
          label,
          guard,
          fetchImpl,
          allowlist,
          idleTimeoutMs,
          onHeaders: (headerLen) => {
            if (headerLen > 0 && headerLen !== expectedSize) {
              throw new IntegrityError(
                `${label}: content-length mismatch (expected=${expectedSize}, actual=${headerLen})`,
              );
            }
          },
          onChunk: async (chunk) => {
            received += chunk.length;
            if (received > expectedSize) {
              throw new IntegrityError(
                `${label}: stream exceeded expected size ${expectedSize} bytes`,
              );
            }
            hash.update(chunk);
            await writeChunkWithBackpressure(out, chunk);
            if (received - lastReportBytes >= 8 * 1024 * 1024) {
              const pct = expectedSize > 0 ? ((received / expectedSize) * 100).toFixed(1) : '100.0';
              guard.beat(`${label}: ${formatMiB(received)} / ${formatMiB(expectedSize)} (${pct}%)`);
              lastReportBytes = received;
            }
          },
        });

        await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
        out = null;

        const actualSha256 = hash.digest('hex');
        if (received !== expectedSize) {
          throw new IntegrityError(
            `${label}: byte count mismatch (expected=${expectedSize}, actual=${received})`,
          );
        }
        if (actualSha256 !== expectedSha256) {
          throw new IntegrityError(
            `${label}: SHA-256 mismatch (expected=${expectedSha256}, actual=${actualSha256})`,
          );
        }
        if (existsSync(destPath)) rmSync(destPath, { force: true });
        renameSync(partPath, destPath);
        return { status: 'downloaded', bytes: received, sha256: actualSha256 };
      } catch (err) {
        if (out) {
          await new Promise((resolve) => {
            if (out.closed) return resolve();
            out.once('close', resolve);
            out.destroy();
          });
        }
        rmSync(partPath, { force: true });
        if (err instanceof IntegrityError || err instanceof TimeoutCircuitBreaker) throw err;
        lastError = err;
        if (!isRetryableError(err) || attempt >= maxAttemptsPerUrl) break;
        const delayMs = Math.min(1000 * 2 ** (attempt - 1), 8000);
        guard.beat(
          `${label}: transient error (${err instanceof Error ? err.message : String(err)}), retry ${attempt}/${maxAttemptsPerUrl} in ${delayMs}ms`,
          true,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError ?? new Error(`Failed to download ${label}`);
}

export async function downloadBufferWithRetry({
  url,
  label,
  maxBytes = 256 * 1024 * 1024,
  guard,
  fetchImpl = fetch,
  allowlist = ALLOWED_FETCH_HOSTS,
  maxAttempts = 3,
  idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
}) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      guard.check(label);
      const chunks = [];
      let received = 0;
      await streamHttpsBody({
        url,
        label,
        guard,
        fetchImpl,
        allowlist,
        idleTimeoutMs,
        onHeaders: (headerLen) => {
          if (headerLen > maxBytes) {
            throw new IntegrityError(
              `${label}: declared length ${headerLen} exceeds cap ${maxBytes}`,
            );
          }
        },
        onChunk: (buf) => {
          received += buf.length;
          if (received > maxBytes) {
            throw new IntegrityError(`${label}: buffer exceeded cap ${maxBytes}`);
          }
          chunks.push(buf);
        },
      });
      return Buffer.concat(chunks, received);
    } catch (err) {
      if (err instanceof IntegrityError || err instanceof TimeoutCircuitBreaker) throw err;
      lastError = err;
      if (!isRetryableError(err) || attempt >= maxAttempts) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw lastError ?? new Error(`Failed to download buffer for ${label}`);
}
