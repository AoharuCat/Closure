/**
 * Zero-dependency security error definitions for verified artifact downloads and
 * archive extraction. Extracted from `tools/verifiedArtifactDownloader.ts` to break
 * the `verifiedArtifactDownloader <-> verifiedTarExtractor` import cycle.
 */
export type ArtifactSecurityErrorCode =
  | 'invalid-url'
  | 'non-https'
  | 'domain-not-allowed'
  | 'ssrf-blocked'
  | 'too-many-redirects'
  | 'size-limit-exceeded'
  | 'empty-payload'
  | 'archive-unsupported-format'
  | 'zip-invalid-archive'
  | 'zip-unsafe-path'
  | 'zip-symlink-blocked'
  | 'zip-bounds-exceeded'
  | 'tar-invalid-archive'
  | 'tar-unsafe-path'
  | 'tar-symlink-blocked'
  | 'tar-unsupported-entry'
  | 'tar-bounds-exceeded'
  | 'tar-xz-unavailable'
  | 'tar-xz-decompression-failed';

export class ArtifactSecurityError extends Error {
  readonly code: ArtifactSecurityErrorCode;
  readonly url?: string;

  constructor(code: ArtifactSecurityErrorCode, message: string, url?: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ArtifactSecurityError';
    this.code = code;
    this.url = url;
  }
}
