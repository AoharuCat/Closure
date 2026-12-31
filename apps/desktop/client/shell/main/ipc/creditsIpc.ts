import { app, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { open as fsOpen, readFile as fsReadFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { defineDomainAction } from '../security/domainAction';
import { requireCurrentMainFrame } from './nativeMainFrame';
import { canonicalDocumentUrl } from './rendererDocumentUrl';

export const CREDITS_READ_ELECTRON_NOTICE_CHANNEL = 'credits:read-electron-notice';
export const CREDITS_INVENTORY_ID = '__inventory__';

export interface CreditNoticeItem {
  title: string;
  text: string;
}

export interface ElectronCreditNoticeResult {
  ok: true;
  id: string;
  notices: CreditNoticeItem[];
}

export interface ElectronCreditNoticeErrorResult {
  ok: false;
  id: string;
  code: 'invalid-id' | 'source-unavailable' | 'entry-not-found' | 'parse-error';
}

export type ElectronCreditNoticeResponse =
  ElectronCreditNoticeResult | ElectronCreditNoticeErrorResult;

export interface RegisterCreditsIpcOptions {
  getMainWindow?: () => BrowserWindow | null;
  rendererDocumentUrl?: string;
  licensesHtmlPath?: string;
  creditsJsonPath?: string;
  electronVersion?: string;
}

const ELECTRON_CREDIT_ID_RE = /^electron-bundled\/([1-9]\d{0,5})$/;
const PRODUCT_MARKER = Buffer.from('<div class="product">', 'utf8');
const MAX_SINGLE_ENTRY_BYTES = 4 * 1024 * 1024;
export const MAX_CREDITS_INVENTORY_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

interface CachedOffsetIndex {
  filePath: string;
  size: number;
  mtimeMs: number;
  /** Byte start offset of each 1-based product block (length = productCount). */
  starts: number[];
}

let cachedIndex: CachedOffsetIndex | null = null;
let inflightIndexPromise: Promise<CachedOffsetIndex> | null = null;

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
  };
  return text.replace(
    /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
    (original, entity: string) => {
      if (!entity.startsWith('#')) return named[entity.toLowerCase()] ?? original;
      const isHex = entity[1]?.toLowerCase() === 'x';
      const code = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
    },
  );
}

function isRegularFile(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the on-disk `LICENSES.chromium.html` shipped by Electron (packaged root first,
 * then legacy resources fallback, then repository/dev locations).
 */
export function resolveElectronLicensesHtmlPath(explicitPath?: string): string | null {
  if (explicitPath) {
    return isRegularFile(explicitPath) ? explicitPath : null;
  }

  const candidates: string[] = [];
  if (process.execPath) {
    candidates.push(path.join(path.dirname(process.execPath), 'LICENSES.chromium.html'));
  }
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, '..', 'LICENSES.chromium.html'));
    candidates.push(path.join(process.resourcesPath, 'LICENSES.chromium.html'));
    candidates.push(
      path.join(process.resourcesPath, 'LICENSES', 'electron', 'LICENSES.chromium.html'),
    );
    // macOS unpacked output fallback (outside *.app when run directly from dist/mac-*)
    candidates.push(path.join(process.resourcesPath, '..', '..', '..', 'LICENSES.chromium.html'));
  }

  try {
    const appPath = app?.getAppPath?.();
    if (appPath) {
      candidates.push(
        path.resolve(appPath, '../../../../LICENSES/electron/LICENSES.chromium.html'),
      );
      candidates.push(path.resolve(appPath, 'LICENSES/electron/LICENSES.chromium.html'));
    }
  } catch {
    // Non-Electron test environment without app lifecycle.
  }

  if (typeof __dirname === 'string') {
    candidates.push(
      path.resolve(__dirname, '../../../../../../LICENSES/electron/LICENSES.chromium.html'),
    );
    candidates.push(
      path.resolve(__dirname, '../../../../../LICENSES/electron/LICENSES.chromium.html'),
    );
  }
  candidates.push(path.resolve(process.cwd(), 'LICENSES/electron/LICENSES.chromium.html'));

  try {
    const req = createRequire(import.meta.url);
    const electronPkg = req.resolve('electron/package.json');
    candidates.push(path.join(path.dirname(electronPkg), 'dist', 'LICENSES.chromium.html'));
  } catch {
    // Optional dev fallback unavailable in packaged builds.
  }

  const seen = new Set<string>();
  for (const raw of candidates) {
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (isRegularFile(resolved)) return resolved;
  }
  return null;
}

/**
 * Streams `LICENSES.chromium.html` in 64 KB chunks to index the byte start offset of every
 * `<div class="product">` entry without ever loading the 19.5 MB file into V8 heap.
 */
async function buildOffsetIndex(
  filePath: string,
  size: number,
  mtimeMs: number,
): Promise<CachedOffsetIndex> {
  const starts: number[] = [];
  const markerLen = PRODUCT_MARKER.length;
  const overlapLen = markerLen - 1;

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES });
    let tail: Buffer = Buffer.alloc(0);
    let processedBytes = 0;

    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const combined = tail.length > 0 ? Buffer.concat([tail, buf]) : buf;
      const baseOffset = processedBytes - tail.length;

      let searchFrom = 0;
      while (searchFrom <= combined.length - markerLen) {
        const found = combined.indexOf(PRODUCT_MARKER, searchFrom);
        if (found === -1) break;
        const absOffset = baseOffset + found;
        if (starts.length === 0 || starts[starts.length - 1] !== absOffset) {
          starts.push(absOffset);
        }
        searchFrom = found + markerLen;
      }

      processedBytes += buf.length;
      tail =
        combined.length > overlapLen ? combined.subarray(combined.length - overlapLen) : combined;
    });

    stream.on('end', () => resolve());
    stream.on('error', (error) => reject(error));
  });

  return { filePath, size, mtimeMs, starts };
}

async function getOffsetIndex(filePath: string): Promise<CachedOffsetIndex> {
  const stat = statSync(filePath);
  if (
    cachedIndex &&
    cachedIndex.filePath === filePath &&
    cachedIndex.size === stat.size &&
    cachedIndex.mtimeMs === stat.mtimeMs
  ) {
    return cachedIndex;
  }

  if (inflightIndexPromise) {
    const pending = await inflightIndexPromise;
    if (
      pending.filePath === filePath &&
      pending.size === stat.size &&
      pending.mtimeMs === stat.mtimeMs
    ) {
      return pending;
    }
  }

  const promise = buildOffsetIndex(filePath, stat.size, stat.mtimeMs);
  inflightIndexPromise = promise;
  try {
    const built = await promise;
    cachedIndex = built;
    return built;
  } finally {
    if (inflightIndexPromise === promise) inflightIndexPromise = null;
  }
}

export function resetElectronCreditIndexCacheForTest(): void {
  cachedIndex = null;
  inflightIndexPromise = null;
}

/**
 * Reads a single Electron/Chromium third-party license entry on demand from disk using
 * byte-range I/O against the cached streaming offset index.
 */
export async function readElectronCreditNoticeById(
  projectId: string,
  options?: { licensesHtmlPath?: string; electronVersion?: string },
): Promise<ElectronCreditNoticeResponse> {
  if (typeof projectId !== 'string') {
    return { ok: false, id: '', code: 'invalid-id' };
  }
  const match = ELECTRON_CREDIT_ID_RE.exec(projectId);
  if (!match) {
    return { ok: false, id: projectId, code: 'invalid-id' };
  }
  const oneBasedIndex = Number.parseInt(match[1]!, 10);
  const filePath = resolveElectronLicensesHtmlPath(options?.licensesHtmlPath);
  if (!filePath) {
    return { ok: false, id: projectId, code: 'source-unavailable' };
  }

  let index: CachedOffsetIndex;
  try {
    index = await getOffsetIndex(filePath);
  } catch {
    return { ok: false, id: projectId, code: 'source-unavailable' };
  }

  const zeroBased = oneBasedIndex - 1;
  if (zeroBased < 0 || zeroBased >= index.starts.length) {
    return { ok: false, id: projectId, code: 'entry-not-found' };
  }

  const start = index.starts[zeroBased]!;
  const end = zeroBased + 1 < index.starts.length ? index.starts[zeroBased + 1]! : index.size;
  const length = Math.min(Math.max(0, end - start), MAX_SINGLE_ENTRY_BYTES);
  if (length === 0) {
    return { ok: false, id: projectId, code: 'parse-error' };
  }

  let sliceText: string;
  const fh = await fsOpen(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buffer, 0, length, start);
    sliceText = buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }

  const licenseMatch = /<div class="license">\s*<pre>([\s\S]*?)<\/pre>/.exec(sliceText);
  if (!licenseMatch || licenseMatch[1] === undefined) {
    return { ok: false, id: projectId, code: 'parse-error' };
  }

  const version = options?.electronVersion ?? process.versions.electron ?? 'unknown';
  return {
    ok: true,
    id: projectId,
    notices: [
      {
        title: `Electron ${version} — LICENSES.chromium.html`,
        text: decodeHtmlEntities(licenseMatch[1]),
      },
    ],
  };
}

/**
 * Resolves the on-disk `openSourceCredits.json` inventory so the renderer never
 * bundles the multi-megabyte JSON payload into its JS chunks.
 */
export function resolveOpenSourceCreditsJsonPath(explicitPath?: string): string | null {
  if (explicitPath) {
    return isRegularFile(explicitPath) ? explicitPath : null;
  }

  const candidates: string[] = [];
  if (typeof __dirname === 'string') {
    candidates.push(path.resolve(__dirname, '../credits/openSourceCredits.json'));
    candidates.push(path.resolve(__dirname, '../../dist/credits/openSourceCredits.json'));
    candidates.push(path.resolve(__dirname, '../../../ui/src/shared/data/openSourceCredits.json'));
    candidates.push(
      path.resolve(__dirname, '../../../../../ui/src/shared/data/openSourceCredits.json'),
    );
  }

  try {
    const appPath = app?.getAppPath?.();
    if (appPath) {
      candidates.push(path.resolve(appPath, 'dist/credits/openSourceCredits.json'));
      candidates.push(path.resolve(appPath, '../ui/src/shared/data/openSourceCredits.json'));
    }
  } catch {
    // Non-Electron test environment without app lifecycle.
  }

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'LICENSES', 'openSourceCredits.json'));
  }

  candidates.push(
    path.resolve(process.cwd(), 'apps/desktop/client/shell/dist/credits/openSourceCredits.json'),
  );
  candidates.push(
    path.resolve(process.cwd(), 'apps/desktop/client/ui/src/shared/data/openSourceCredits.json'),
  );

  const seen = new Set<string>();
  for (const raw of candidates) {
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (isRegularFile(resolved)) return resolved;
  }
  return null;
}

/**
 * Reads the full open-source credits inventory JSON on demand from disk.
 */
export async function readOpenSourceCreditsInventory(options?: {
  creditsJsonPath?: string;
}): Promise<ElectronCreditNoticeResponse> {
  const filePath = resolveOpenSourceCreditsJsonPath(options?.creditsJsonPath);
  if (!filePath) {
    return { ok: false, id: CREDITS_INVENTORY_ID, code: 'source-unavailable' };
  }
  try {
    const { size } = statSync(filePath);
    if (size <= 0 || size > MAX_CREDITS_INVENTORY_BYTES) {
      return { ok: false, id: CREDITS_INVENTORY_ID, code: 'parse-error' };
    }
    const raw = await fsReadFile(filePath, 'utf8');
    return {
      ok: true,
      id: CREDITS_INVENTORY_ID,
      notices: [{ title: 'openSourceCredits.json', text: raw }],
    };
  } catch {
    return { ok: false, id: CREDITS_INVENTORY_ID, code: 'source-unavailable' };
  }
}

export function registerCreditsIpc(options?: RegisterCreditsIpcOptions): void {
  const getMainWindow = options?.getMainWindow;
  const rendererDocumentUrl = options?.rendererDocumentUrl;

  const assertSender = (event: IpcMainInvokeEvent) => {
    requireCurrentMainFrame(event);
    if (!getMainWindow || !rendererDocumentUrl) {
      throw new Error('credits/untrusted-sender');
    }
    const win = getMainWindow();
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      canonicalDocumentUrl(event.senderFrame.url) !== canonicalDocumentUrl(rendererDocumentUrl) ||
      canonicalDocumentUrl(event.sender.getURL()) !== canonicalDocumentUrl(rendererDocumentUrl)
    ) {
      throw new Error('credits/untrusted-sender');
    }
  };

  defineDomainAction<[unknown], ElectronCreditNoticeResponse>({
    channel: CREDITS_READ_ELECTRON_NOTICE_CHANNEL,
    frame: 'main',
    auth: 'frame-only',
    sandboxWrite: 'allow',
    redactDto: true,
    idempotent: true,
    assertSender,
    handler: async (_ctx, projectId: unknown): Promise<ElectronCreditNoticeResponse> => {
      if (typeof projectId !== 'string') {
        return { ok: false, id: '', code: 'invalid-id' };
      }
      if (projectId === CREDITS_INVENTORY_ID) {
        return readOpenSourceCreditsInventory({
          creditsJsonPath: options?.creditsJsonPath,
        });
      }
      return readElectronCreditNoticeById(projectId, {
        licensesHtmlPath: options?.licensesHtmlPath,
        electronVersion: options?.electronVersion,
      });
    },
  });
}
