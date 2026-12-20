import { createHash, createHmac } from 'node:crypto';
import type { CloudObjectMeta, S3Credentials } from './types';

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function encodeS3Rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function encodeS3CanonicalUri(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  const leading = pathname.startsWith('/') ? '/' : '';
  const trailing = pathname.length > 1 && pathname.endsWith('/') ? '/' : '';
  const parts = pathname
    .split('/')
    .filter((seg, idx, arr) => !(seg === '' && (idx === 0 || idx === arr.length - 1)));
  if (parts.length === 0) return '/';
  return `${leading}${parts.map((seg) => encodeS3Rfc3986(decodeURIComponentSafe(seg))).join('/')}${trailing}`;
}

function decodeURIComponentSafe(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function buildCanonicalQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([encodeS3Rfc3986(k), encodeS3Rfc3986(v)]);
  }
  pairs.sort((a, b) =>
    a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
  );
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

export function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString();
  const compact = iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return { amzDate: compact, dateStamp: compact.slice(0, 8) };
}

export interface SignS3RequestInput {
  readonly method: string;
  readonly url: URL;
  readonly region: string;
  readonly credentials: S3Credentials;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly now?: Date;
}

export function signS3RequestV4(input: SignS3RequestInput): Record<string, string> {
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const payloadHash = sha256Hex(input.body ?? new Uint8Array(0));
  const canonicalHeadersMap = new Map<string, string>();

  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      const lower = k.toLowerCase().trim();
      if (!lower || lower === 'authorization') continue;
      canonicalHeadersMap.set(lower, v.trim().replace(/\s+/g, ' '));
    }
  }
  canonicalHeadersMap.set('host', input.url.host);
  canonicalHeadersMap.set('x-amz-date', amzDate);
  canonicalHeadersMap.set('x-amz-content-sha256', payloadHash);
  if (input.credentials.sessionToken) {
    canonicalHeadersMap.set('x-amz-security-token', input.credentials.sessionToken.trim());
  }

  const sortedNames = [...canonicalHeadersMap.keys()].sort();
  const canonicalHeaders = sortedNames.map((n) => `${n}:${canonicalHeadersMap.get(n)!}\n`).join('');
  const signedHeaders = sortedNames.join(';');
  const canonicalRequest = [
    input.method.toUpperCase(),
    encodeS3CanonicalUri(input.url.pathname),
    buildCanonicalQueryString(input.url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const region = input.region.trim() || 'us-east-1';
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const out: Record<string, string> = {};
  for (const [name, value] of canonicalHeadersMap.entries()) {
    if (name === 'host') continue;
    out[name] = value;
  }
  out.authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function readXmlTag(block: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const match = re.exec(block);
  return match ? unescapeXml(match[1]!.trim()) : undefined;
}

export function stripEtagQuotes(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^W\//i, '').replace(/^"(.*)"$/, '$1');
}

export interface ParsedListObjectsV2 {
  readonly items: CloudObjectMeta[];
  readonly isTruncated: boolean;
  readonly nextContinuationToken?: string;
}

export function parseListObjectsV2Xml(xml: string): ParsedListObjectsV2 {
  const items: CloudObjectMeta[] = [];
  const blockRe = /<Contents(?:\s[^>]*)?>([\s\S]*?)<\/Contents>/g;
  for (let match = blockRe.exec(xml); match !== null; match = blockRe.exec(xml)) {
    const block = match[1]!;
    const key = readXmlTag(block, 'Key');
    if (!key) continue;
    const sizeRaw = readXmlTag(block, 'Size');
    const size = sizeRaw ? Number.parseInt(sizeRaw, 10) : 0;
    const etag = stripEtagQuotes(readXmlTag(block, 'ETag'));
    const lastModified = readXmlTag(block, 'LastModified');
    items.push({
      key,
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
    });
  }
  const truncatedRaw = readXmlTag(xml, 'IsTruncated')?.toLowerCase();
  const nextToken = readXmlTag(xml, 'NextContinuationToken');
  return {
    items,
    isTruncated: truncatedRaw === 'true',
    ...(nextToken ? { nextContinuationToken: nextToken } : {}),
  };
}

export function parseInitiateMultipartXml(xml: string): string | undefined {
  return readXmlTag(xml, 'UploadId');
}

export function parseCompleteMultipartEtagXml(xml: string): string | undefined {
  return stripEtagQuotes(readXmlTag(xml, 'ETag'));
}

export function buildCompleteMultipartXml(
  parts: readonly { readonly partNumber: number; readonly etag: string }[],
): string {
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const body = sorted
    .map(
      (p) =>
        `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${escapeXml(stripEtagQuotes(p.etag) ?? p.etag)}"</ETag></Part>`,
    )
    .join('');
  return `<CompleteMultipartUpload>${body}</CompleteMultipartUpload>`;
}

export function parseS3ErrorXml(xml: string): { code?: string; message?: string } {
  const code = readXmlTag(xml, 'Code');
  const message = readXmlTag(xml, 'Message');
  return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
}

export function isS3ConditionalHeaderUnsupported(status: number, bodyText: string): boolean {
  if (status === 501) return true;
  if (status !== 400) return false;
  const err = parseS3ErrorXml(bodyText);
  const code = (err.code ?? '').toLowerCase();
  const msg = (err.message ?? bodyText).toLowerCase();
  return (
    code === 'notimplemented' ||
    code === 'invalidargument' ||
    code === 'invalidheader' ||
    msg.includes('if-match') ||
    msg.includes('if-none-match') ||
    msg.includes('conditional') ||
    msg.includes('unsupported header')
  );
}

export function normalizeS3Prefix(prefix: string): string {
  const cleaned = prefix
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  return cleaned ? `${cleaned}/` : '';
}

export function normalizeS3Key(key: string): string {
  return key.replace(/\\/g, '/').replace(/^\/+/, '');
}
