import path from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import { normalizeUnicodePath } from '@closure/shared-contracts';

// A distinct origin prevents embedded upstream code from reading the main
// document's broad preload API. Only the bound MessagePort crosses this boundary.
export const STUDIO_ORIGIN = 'closure-studio://local';
export const STUDIO_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: closure-file: orison-file:",
  "connect-src 'none'",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

const STUDIO_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function studioContentType(filePath: string): string {
  return STUDIO_MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function securityHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Content-Security-Policy': STUDIO_CSP,
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  };
}

export function resolveStudioResource(url: string, root: string): string {
  const parsed = new URL(url);
  if (
    parsed.protocol !== 'closure-studio:' ||
    parsed.hostname !== 'local' ||
    parsed.username ||
    parsed.password ||
    parsed.port
  )
    throw new Error('studio resource URL refused');
  // Cache versions and font fragments do not select files; only the confined pathname does.
  const relative = normalizeUnicodePath(decodeURIComponent(parsed.pathname)).replace(/^\//, '');
  if (
    !relative ||
    relative.length > 4096 ||
    relative.includes('\\') ||
    relative.includes(':') ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('studio resource path refused');
  const resolvedRoot = path.resolve(root);
  const file = path.resolve(resolvedRoot, relative);
  const relativeToRoot = path.relative(resolvedRoot, file);
  if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot))
    throw new Error('studio resource escape');
  let current = resolvedRoot;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (current === file ? !stat.isFile() : !stat.isDirectory()))
      throw new Error('studio resource nonordinary');
  }
  return file;
}

export async function fetchStudioResource(
  url: string,
  root: string,
  method: string,
): Promise<Response> {
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, { status: 405, headers: securityHeaders({ Allow: 'GET, HEAD' }) });
  }
  try {
    const file = resolveStudioResource(url, root);
    const bytes = readFileSync(file);
    const headers = securityHeaders({
      'Content-Type': studioContentType(file),
      'Content-Length': String(bytes.byteLength),
    });
    return new Response(method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers });
  } catch {
    return new Response(null, { status: 404, headers: securityHeaders() });
  }
}
