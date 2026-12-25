import { rm } from 'node:fs/promises';
import type { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';
import {
  ArtifactIntegrityError,
  ArtifactSecurityError,
  assertAllowedHttpsArtifactUrl,
  downloadVerifiedArtifactToFile,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import {
  parseContentRangeHeader,
  VerifiedRangeTransferError,
  verifyPartFile,
  writeFullBufferAt,
  type ParsedContentRange,
} from '@closure/shell-core/tools/verifiedRangeTransfer';
import { LocalLlamaError } from '@closure/shell-core/model/localLlama/catalog';

export { parseContentRangeHeader, writeFullBufferAt, type ParsedContentRange };

/** Hard streaming disk-write cap (8 GiB) preventing unbounded disk exhaustion when Content-Length is absent. */
export const MAX_H2O_GGUF_BYTES = 8 * 1024 * 1024 * 1024;
export const H2O_MAX_REDIRECT_HOPS = 5;
export const H2O_TRUSTED_DOWNLOAD_DOMAINS: readonly string[] = Object.freeze([
  'huggingface.co',
  'hf-mirror.com',
  'hf.co',
]);

export function isGgufMagicHeader(header: Uint8Array): boolean {
  return (
    header.byteLength >= 4 &&
    header[0] === 0x47 &&
    header[1] === 0x47 &&
    header[2] === 0x55 &&
    header[3] === 0x46
  );
}

function assertGgufHeaderBytes(header: Buffer): void {
  if (header.byteLength < 4 || !isGgufMagicHeader(header)) {
    throw new LocalLlamaError('invalid-gguf-magic');
  }
}

export async function assertAllowedH2oDownloadHop(
  rawUrl: string,
  hop: number,
  opts: {
    readonly hasCustomFetch: boolean;
    readonly allowTestInitial: boolean;
    readonly urlGuard?: typeof assertPublicHttpUrl;
    readonly signal: AbortSignal;
  },
): Promise<string> {
  opts.signal.throwIfAborted();
  let parsed: URL;
  try {
    parsed = await assertAllowedHttpsArtifactUrl(rawUrl, {
      allowedDomains: H2O_TRUSTED_DOWNLOAD_DOMAINS,
      rejectCredentialsOrHash: true,
      allowTestInitial: opts.hasCustomFetch && opts.allowTestInitial && hop === 0,
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof ArtifactSecurityError) {
      if (err.code === 'non-https') throw new LocalLlamaError('download-url-https-required');
      if (err.code === 'domain-not-allowed')
        throw new LocalLlamaError('download-url-untrusted-domain');
      throw new LocalLlamaError('invalid-download-url');
    }
    throw err;
  }
  if (opts.urlGuard) {
    await opts.urlGuard(parsed.href, [], undefined, opts.signal);
  }
  return parsed.href;
}

export async function verifyFullPartFile(
  partPath: string,
  expectedSha256: string | undefined,
  expectedBytes: number | undefined,
  signal: AbortSignal,
): Promise<{ readonly bytes: number; readonly sha256: string }> {
  try {
    return await verifyPartFile(partPath, {
      expectedSha256,
      expectedBytes,
      signal,
      validateHeader: assertGgufHeaderBytes,
    });
  } catch (err) {
    throw mapH2oDownloadError(err, false);
  }
}

export interface H2oRangeDownloadParams {
  readonly downloadUrl: string;
  readonly partPath: string;
  readonly fetchImpl: typeof fetch;
  readonly hasCustomFetch: boolean;
  readonly allowTestInitial: boolean;
  readonly urlGuard?: typeof assertPublicHttpUrl;
  readonly signal: AbortSignal;
  readonly effectiveMaxBytes: number;
  readonly expectedBytes?: number;
  readonly expectedSha256?: string;
  readonly onProgress: (receivedBytes: number, totalBytes: number | null, force?: boolean) => void;
}

export interface H2oRangeDownloadResult {
  readonly bytes: number;
  readonly sha256: string;
}

export class H2oPartCleanupError extends LocalLlamaError {
  readonly shouldDeletePart = true;
}

export function shouldDeleteH2oPartOnError(error: unknown): boolean {
  if (error instanceof H2oPartCleanupError) return true;
  if (error instanceof LocalLlamaError) {
    return (
      error.code === 'download-size-exceeded' ||
      error.code === 'invalid-gguf-magic' ||
      error.code.startsWith('sha256-mismatch') ||
      error.code === 'download-range-corrupt'
    );
  }
  return false;
}

function mapH2oDownloadError(err: unknown, hasUrlGuard: boolean): unknown {
  if (err instanceof LocalLlamaError) return err;
  if (err instanceof ArtifactIntegrityError) {
    return new LocalLlamaError(
      `sha256-mismatch: expected ${err.expectedSha256 ?? ''}, received ${err.actualSha256 ?? ''}`,
    );
  }
  if (err instanceof ArtifactSecurityError) {
    if (err.code === 'non-https') return new LocalLlamaError('download-url-https-required');
    if (err.code === 'domain-not-allowed')
      return new LocalLlamaError('download-url-untrusted-domain');
    if (err.code === 'too-many-redirects')
      return new LocalLlamaError('download-too-many-redirects');
    if (err.code === 'ssrf-blocked') {
      return hasUrlGuard && err.cause instanceof Error
        ? err.cause
        : new LocalLlamaError('download-url-ssrf-blocked');
    }
    if (err.code === 'size-limit-exceeded')
      return new H2oPartCleanupError('download-size-exceeded');
    if (err.code === 'empty-payload') return new LocalLlamaError('download-empty-payload');
    if (err.message.includes('Opaque redirect'))
      return new LocalLlamaError('download-redirect-opaque');
    if (err.message.includes('missing Location'))
      return new LocalLlamaError('download-redirect-missing-location');
    return new LocalLlamaError('invalid-download-url');
  }
  if (err instanceof VerifiedRangeTransferError) {
    if (err.code === 'header-invalid' && err.cause instanceof LocalLlamaError) return err.cause;
    if (err.code === 'sha256-mismatch') {
      return new LocalLlamaError(
        `sha256-mismatch: expected ${err.expectedSha256 ?? ''}, received ${err.actualSha256 ?? ''}`,
      );
    }
    if (err.code === 'range-corrupt') return new H2oPartCleanupError('download-range-corrupt');
    if (err.code === 'size-limit-exceeded')
      return new H2oPartCleanupError('download-size-exceeded');
    if (err.code === 'size-mismatch') {
      return err.shouldDeletePart
        ? new H2oPartCleanupError(err.message)
        : new LocalLlamaError(err.message);
    }
    if (err.code === 'http-error')
      return new LocalLlamaError(`download-http-${err.statusCode ?? 0}`);
    if (err.code === 'empty-body') return new LocalLlamaError('download-empty-body');
    if (err.code === 'empty-payload') return new LocalLlamaError('download-empty-payload');
    if (err.code === 'write-stalled') return new LocalLlamaError('download-write-stalled');
  }
  return err;
}

/**
 * Downloads an H2O GGUF weights file into `partPath` with HTTP `Range` resume,
 * delegating transport, redirect validation, and RFC 9110 Range handling to
 * `VerifiedArtifactDownloader`, while enforcing GGUF magic & SHA-256 verification.
 */
export async function downloadH2oToPartWithRangeResume(
  params: H2oRangeDownloadParams,
): Promise<H2oRangeDownloadResult> {
  try {
    const result = await downloadVerifiedArtifactToFile({
      urls: [params.downloadUrl],
      destPath: params.partPath,
      partPath: params.partPath,
      keepPartAtDest: true,
      resume: true,
      maxBytes: params.effectiveMaxBytes,
      expectedBytes: params.expectedBytes,
      expectedSha256: params.expectedSha256,
      requireSha256: false,
      allowedDomains: H2O_TRUSTED_DOWNLOAD_DOMAINS,
      maxRedirects: H2O_MAX_REDIRECT_HOPS,
      rejectCredentialsOrHash: true,
      rejectOpaqueRedirect: true,
      allowTestInitial: params.hasCustomFetch && params.allowTestInitial,
      omitDefaultUserAgent: true,
      allowArrayBufferFallback: false,
      preserveLastError: true,
      fetchFn: params.fetchImpl,
      guard: params.urlGuard ? (url, sig) => params.urlGuard!(url, [], undefined, sig) : undefined,
      signal: params.signal,
      validateHeader: assertGgufHeaderBytes,
      onProgressDetail: (info) =>
        params.onProgress(info.receivedBytes, info.totalBytes, info.force),
    });
    return { bytes: result.byteLength, sha256: result.sha256 };
  } catch (err) {
    if (params.signal.aborted) throw err;
    const mapped = mapH2oDownloadError(err, Boolean(params.urlGuard));
    if (shouldDeleteH2oPartOnError(mapped)) {
      await rm(params.partPath, { force: true }).catch(() => {});
    }
    throw mapped;
  }
}
