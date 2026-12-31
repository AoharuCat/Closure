import type { CloudSyncEndpointClass } from '@closure/shared-contracts';
import { SsrfPinnedError } from '@closure/shell-core/net/ssrfPinnedTransport';
import {
  assertSafeRemoteKey,
  assertValidS3BucketName,
  assertValidVHostBucketHostname,
} from './cloudSyncKeyGuard';
import {
  classifyEndpoint,
  createCloudSyncGuardedFetch,
  type CloudSyncDnsResolver,
} from './cloudSyncNetworkGuard';
import {
  buildCompleteMultipartXml,
  encodeS3Rfc3986,
  isS3ConditionalHeaderUnsupported,
  normalizeS3Key,
  normalizeS3Prefix,
  parseCompleteMultipartEtagXml,
  parseInitiateMultipartXml,
  parseListObjectsV2Xml,
  parseS3ErrorXml,
  signS3RequestV4,
  stripEtagQuotes,
} from './s3SigV4Signer';
import {
  CloudSyncError,
  type CloudObjectMeta,
  type CloudPutResult,
  type CloudStorageBackend,
  type S3BackendConfig,
  type S3Credentials,
} from './types';

export const S3_MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024; // 5 MiB
export const S3_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_LIST_PAGES = 1000;

export interface S3BackendOptions {
  readonly config: S3BackendConfig;
  readonly credentials: S3Credentials;
  readonly baseFetch?: typeof globalThis.fetch;
  readonly resolveHost?: CloudSyncDnsResolver;
  readonly timeoutMs?: number;
  readonly multipartThresholdBytes?: number;
  readonly multipartPartSizeBytes?: number;
  readonly now?: () => Date;
}

function toCloudSyncError(err: unknown): CloudSyncError {
  if (err instanceof CloudSyncError) return err;
  if (err instanceof SsrfPinnedError) {
    if (err.code === 'scheme-blocked') {
      return new CloudSyncError('insecure-http-blocked', err.message, { cause: err });
    }
    if (err.code === 'redirect-blocked' || err.code === 'private-ip-blocked') {
      return new CloudSyncError('ssrf-metadata-blocked', err.message, { cause: err });
    }
    return new CloudSyncError('network-failed', err.message, { cause: err });
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.toLowerCase().includes('https is required') || msg.toLowerCase().includes('insecure')) {
    return new CloudSyncError('insecure-http-blocked', msg, { cause: err });
  }
  return new CloudSyncError('network-failed', msg, { retryable: true, cause: err });
}

export class S3CloudStorageBackend implements CloudStorageBackend {
  readonly kind = 's3' as const;
  readonly endpointClass: CloudSyncEndpointClass;
  private readonly config: S3BackendConfig;
  private readonly credentials: S3Credentials;
  private readonly prefix: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly multipartThreshold: number;
  private readonly multipartPartSize: number;
  private readonly now: () => Date;

  constructor(options: S3BackendOptions) {
    this.config = options.config;
    this.credentials = options.credentials;
    const rawPrefix = normalizeS3Prefix(options.config.prefix);
    this.prefix = rawPrefix ? `${assertSafeRemoteKey(rawPrefix.replace(/\/+$/, ''))}/` : '';
    this.endpointClass = classifyEndpoint(options.config.endpoint);
    this.multipartThreshold = options.multipartThresholdBytes ?? S3_MULTIPART_THRESHOLD_BYTES;
    this.multipartPartSize = Math.max(
      1024,
      options.multipartPartSizeBytes ?? S3_MULTIPART_PART_SIZE_BYTES,
    );
    this.now = options.now ?? (() => new Date());
    this.fetchFn = createCloudSyncGuardedFetch({
      allowInsecureHttp: options.config.allowInsecureHttp,
      timeoutMs: options.timeoutMs ?? 30_000,
      baseFetch: options.baseFetch,
      resolveHost: options.resolveHost,
    });
  }

  private fullKey(logicalKey: string): string {
    const safe = assertSafeRemoteKey(normalizeS3Key(logicalKey));
    return `${this.prefix}${safe}`;
  }

  private stripPrefix(remoteKey: string): string {
    if (this.prefix && remoteKey.startsWith(this.prefix)) {
      return remoteKey.slice(this.prefix.length);
    }
    return remoteKey;
  }

  private buildUrl(remoteKey?: string, query?: Record<string, string>): URL {
    let base: URL;
    try {
      base = new URL(this.config.endpoint.trim());
    } catch (cause) {
      throw new CloudSyncError('not-configured', `Invalid S3 endpoint: ${this.config.endpoint}`, {
        cause,
      });
    }
    const basePath = base.pathname.replace(/\/+$/, '');
    const safeKey = remoteKey ? assertSafeRemoteKey(normalizeS3Key(remoteKey)) : '';
    const encodedKey = safeKey
      ? safeKey
          .split('/')
          .map((seg) => encodeS3Rfc3986(seg))
          .join('/')
      : '';
    const bucket = assertValidS3BucketName(this.config.bucket);

    let target: URL;
    if (this.config.forcePathStyle) {
      const pathParts = [basePath, encodeS3Rfc3986(bucket), encodedKey]
        .filter((p) => p.length > 0)
        .join('/');
      target = new URL(base.origin);
      target.pathname = pathParts.startsWith('/') ? pathParts : `/${pathParts}`;
    } else {
      assertValidVHostBucketHostname(bucket, base.hostname);
      const expectedHost = `${bucket}.${base.hostname}`.toLowerCase();
      target = new URL(base.origin);
      target.hostname = `${bucket}.${base.hostname}`;
      if (target.hostname.toLowerCase() !== expectedHost) {
        throw new CloudSyncError('path-unsafe', `Invalid virtual-hosted S3 bucket "${bucket}".`);
      }
      if (base.port) target.port = base.port;
      const pathParts = [basePath, encodedKey].filter((p) => p.length > 0).join('/');
      target.pathname = pathParts.startsWith('/') ? pathParts : `/${pathParts}`;
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        target.searchParams.set(k, v);
      }
    }
    return target;
  }

  private async signedFetch(
    method: string,
    url: URL,
    opts?: { headers?: Record<string, string>; body?: Uint8Array; signal?: AbortSignal },
  ): Promise<Response> {
    const body = opts?.body;
    const signedHeaders = signS3RequestV4({
      method,
      url,
      region: this.config.region,
      credentials: this.credentials,
      headers: opts?.headers,
      body,
      now: this.now(),
    });
    try {
      const init: RequestInit = { method, headers: signedHeaders, signal: opts?.signal };
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
        init.body =
          body.buffer instanceof ArrayBuffer
            ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
            : new Uint8Array(body);
      }
      return await this.fetchFn(url.href, init);
    } catch (err) {
      throw toCloudSyncError(err);
    }
  }

  private buildHttpError(
    status: number,
    statusText: string,
    text: string,
    action: string,
  ): CloudSyncError {
    const parsed = parseS3ErrorXml(text);
    const detail = parsed.message ?? (parsed.code ? `${parsed.code}` : statusText);
    if (status === 401 || status === 403) {
      return new CloudSyncError('auth-failed', `${action} failed (HTTP ${status}): ${detail}`, {
        statusCode: status,
      });
    }
    if (status === 412) {
      return new CloudSyncError('cas-conflict', `${action} precondition failed (HTTP 412)`, {
        statusCode: status,
      });
    }
    return new CloudSyncError('network-failed', `${action} failed (HTTP ${status}): ${detail}`, {
      statusCode: status,
      retryable: status >= 500 || status === 429,
    });
  }

  private async mapHttpError(res: Response, action: string): Promise<CloudSyncError> {
    const text = await res.text().catch(() => '');
    return this.buildHttpError(res.status, res.statusText, text, action);
  }

  async testConnection(signal?: AbortSignal) {
    const start = Date.now();
    try {
      const url = this.buildUrl();
      const res = await this.signedFetch('HEAD', url, { signal });
      const latencyMs = Math.max(0, Date.now() - start);
      if (res.ok) {
        return { ok: true, latencyMs, endpointClass: this.endpointClass };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs,
          endpointClass: this.endpointClass,
          errorCode: 'auth-failed' as const,
          detail: `HTTP ${res.status}`,
        };
      }
      return {
        ok: false,
        latencyMs,
        endpointClass: this.endpointClass,
        errorCode: res.status === 404 ? ('not-configured' as const) : ('network-failed' as const),
        detail: res.status === 404 ? 'Bucket not found' : `HTTP ${res.status}`,
      };
    } catch (err) {
      const e = toCloudSyncError(err);
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - start),
        endpointClass: this.endpointClass,
        errorCode: e.code,
        detail: e.message,
      };
    }
  }

  async headObject(key: string, signal?: AbortSignal): Promise<CloudObjectMeta | null> {
    const remoteKey = this.fullKey(key);
    const res = await this.signedFetch('HEAD', this.buildUrl(remoteKey), { signal });
    if (res.status === 404) return null;
    if (!res.ok) throw await this.mapHttpError(res, `HEAD ${key}`);
    const lenRaw = res.headers.get('content-length');
    const size = lenRaw ? Number.parseInt(lenRaw, 10) : 0;
    const etag = stripEtagQuotes(res.headers.get('etag'));
    const lastModified = res.headers.get('last-modified') ?? undefined;
    return {
      key: normalizeS3Key(key),
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
    };
  }

  async getObject(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ body: Uint8Array; etag?: string } | null> {
    const remoteKey = this.fullKey(key);
    const res = await this.signedFetch('GET', this.buildUrl(remoteKey), { signal });
    if (res.status === 404) return null;
    if (!res.ok) throw await this.mapHttpError(res, `GET ${key}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    const etag = stripEtagQuotes(res.headers.get('etag'));
    return { body: buf, ...(etag ? { etag } : {}) };
  }

  private async verifyFallbackPrecondition(
    key: string,
    opts?: { ifMatch?: string; ifNoneMatch?: '*'; signal?: AbortSignal },
  ): Promise<void> {
    if (!opts?.ifMatch && !opts?.ifNoneMatch) return;
    const existing = await this.headObject(key, opts.signal);
    if (opts.ifNoneMatch === '*' && existing !== null) {
      throw new CloudSyncError('cas-conflict', `Object already exists for ${key} (fallback CAS)`);
    }
    if (opts.ifMatch !== undefined) {
      const expected = stripEtagQuotes(opts.ifMatch);
      if (!existing || stripEtagQuotes(existing.etag) !== expected) {
        throw new CloudSyncError('cas-conflict', `ETag mismatch for ${key} (fallback CAS)`);
      }
    }
  }

  private async putMultipart(
    key: string,
    body: Uint8Array,
    opts?: {
      contentType?: string;
      ifMatch?: string;
      ifNoneMatch?: '*';
      signal?: AbortSignal;
    },
  ): Promise<CloudPutResult> {
    if (opts?.ifMatch || opts?.ifNoneMatch) {
      await this.verifyFallbackPrecondition(key, opts);
    }
    const remoteKey = this.fullKey(key);
    const initHeaders: Record<string, string> = {};
    if (opts?.contentType) initHeaders['content-type'] = opts.contentType;
    const initRes = await this.signedFetch('POST', this.buildUrl(remoteKey, { uploads: '' }), {
      headers: initHeaders,
      signal: opts?.signal,
    });
    if (!initRes.ok) throw await this.mapHttpError(initRes, `InitiateMultipart ${key}`);
    const uploadId = parseInitiateMultipartXml(await initRes.text());
    if (!uploadId) {
      throw new CloudSyncError('network-failed', `Missing UploadId for multipart upload: ${key}`);
    }

    const parts: Array<{ partNumber: number; etag: string }> = [];
    try {
      let partNumber = 1;
      for (let offset = 0; offset < body.byteLength; offset += this.multipartPartSize) {
        const end = Math.min(offset + this.multipartPartSize, body.byteLength);
        const slice = body.subarray(offset, end);
        const partRes = await this.signedFetch(
          'PUT',
          this.buildUrl(remoteKey, { partNumber: String(partNumber), uploadId }),
          { body: slice, signal: opts?.signal },
        );
        if (!partRes.ok) {
          throw await this.mapHttpError(partRes, `UploadPart ${key}#${partNumber}`);
        }
        const etag = stripEtagQuotes(partRes.headers.get('etag'));
        if (!etag) {
          throw new CloudSyncError(
            'network-failed',
            `Missing ETag for part ${partNumber} of ${key}`,
          );
        }
        parts.push({ partNumber, etag });
        partNumber += 1;
      }

      const completeXml = new TextEncoder().encode(buildCompleteMultipartXml(parts));
      const completeRes = await this.signedFetch('POST', this.buildUrl(remoteKey, { uploadId }), {
        headers: { 'content-type': 'application/xml' },
        body: completeXml,
        signal: opts?.signal,
      });
      if (!completeRes.ok) {
        throw await this.mapHttpError(completeRes, `CompleteMultipart ${key}`);
      }
      const headerEtag = stripEtagQuotes(completeRes.headers.get('etag'));
      const xmlBody = headerEtag ? '' : await completeRes.text().catch(() => '');
      const etag = headerEtag ?? parseCompleteMultipartEtagXml(xmlBody);
      return { ...(etag ? { etag } : {}) };
    } catch (err) {
      try {
        await this.signedFetch('DELETE', this.buildUrl(remoteKey, { uploadId }));
      } catch {
        // Best-effort abort so partial uploads do not linger
      }
      throw err;
    }
  }

  async putObject(
    key: string,
    body: Uint8Array,
    opts?: {
      contentType?: string;
      ifMatch?: string;
      ifNoneMatch?: '*';
      signal?: AbortSignal;
    },
  ): Promise<CloudPutResult> {
    if (body.byteLength >= this.multipartThreshold) {
      return this.putMultipart(key, body, opts);
    }
    const remoteKey = this.fullKey(key);
    const headers: Record<string, string> = {
      'content-type': opts?.contentType ?? 'application/octet-stream',
    };
    const hasCas = Boolean(opts?.ifMatch !== undefined || opts?.ifNoneMatch);
    if (opts?.ifMatch !== undefined) headers['if-match'] = `"${stripEtagQuotes(opts.ifMatch)}"`;
    if (opts?.ifNoneMatch === '*') headers['if-none-match'] = '*';

    const res = await this.signedFetch('PUT', this.buildUrl(remoteKey), {
      headers,
      body,
      signal: opts?.signal,
    });
    if (res.ok) {
      const etag = stripEtagQuotes(res.headers.get('etag'));
      return { ...(etag ? { etag } : {}) };
    }
    if (res.status === 412 || (res.status === 409 && opts?.ifNoneMatch === '*')) {
      throw new CloudSyncError(
        'cas-conflict',
        `PUT ${key} rejected by precondition (HTTP ${res.status})`,
        {
          statusCode: res.status,
        },
      );
    }
    const text = await res.text().catch(() => '');
    if (hasCas && isS3ConditionalHeaderUnsupported(res.status, text)) {
      await this.verifyFallbackPrecondition(key, opts);
      const retryHeaders: Record<string, string> = {
        'content-type': opts?.contentType ?? 'application/octet-stream',
      };
      const retryRes = await this.signedFetch('PUT', this.buildUrl(remoteKey), {
        headers: retryHeaders,
        body,
        signal: opts?.signal,
      });
      if (!retryRes.ok) throw await this.mapHttpError(retryRes, `PUT ${key} (fallback)`);
      const etag = stripEtagQuotes(retryRes.headers.get('etag'));
      return { ...(etag ? { etag } : {}) };
    }
    throw this.buildHttpError(res.status, res.statusText, text, `PUT ${key}`);
  }

  async deleteObject(key: string, signal?: AbortSignal): Promise<void> {
    const remoteKey = this.fullKey(key);
    const res = await this.signedFetch('DELETE', this.buildUrl(remoteKey), { signal });
    if (res.ok || res.status === 404) return;
    throw await this.mapHttpError(res, `DELETE ${key}`);
  }

  async listObjects(prefix: string, signal?: AbortSignal): Promise<CloudObjectMeta[]> {
    const remotePrefix = this.fullKey(prefix);
    const results: CloudObjectMeta[] = [];
    let continuationToken: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query: Record<string, string> = { 'list-type': '2', prefix: remotePrefix };
      if (continuationToken) query['continuation-token'] = continuationToken;
      const res = await this.signedFetch('GET', this.buildUrl(undefined, query), { signal });
      if (!res.ok) throw await this.mapHttpError(res, `ListObjectsV2 ${prefix}`);
      const parsed = parseListObjectsV2Xml(await res.text());
      for (const item of parsed.items) {
        results.push({ ...item, key: this.stripPrefix(item.key) });
      }
      if (!parsed.isTruncated || !parsed.nextContinuationToken) return results;
      continuationToken = parsed.nextContinuationToken;
    }
    throw new CloudSyncError(
      'network-failed',
      `ListObjectsV2 exceeded maximum page count (${MAX_LIST_PAGES})`,
    );
  }
}

export function createS3Backend(options: S3BackendOptions): CloudStorageBackend {
  return new S3CloudStorageBackend(options);
}
