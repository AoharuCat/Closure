import { getDesktopNamespace } from './callDesktop';
/**
 * Renderer bridge & bounded LRU cache for on-demand Electron/Chromium open-source
 * license notice loading (Wave C1/C2: replaces the 20.57 MB renderer JSON bundle
 * with a 258 B manifest + streaming byte-range reads over `credits:read-electron-notice`).
 */

export type CreditNotice = {
  title: string;
  text: string;
};

export type CreditInventoryProject = {
  id: string;
  name: string;
  version: string;
  license: string;
  sourceUrl: string | null;
  scope: string;
  notices: CreditNotice[];
  noticeBundle?: string;
};

export type OpenSourceCreditsInventory = {
  schemaVersion: number;
  packages: CreditInventoryProject[];
};

export const CREDITS_INVENTORY_ID = '__inventory__';

type ElectronCreditsManifest = {
  storage?: string;
  noticesById?: Record<string, CreditNotice[]>;
};

const MAX_CACHED_NOTICES = 64;
const noticeCache = new Map<string, CreditNotice[]>();
const inflightRequests = new Map<string, Promise<CreditNotice[] | null>>();
let cachedInventory: OpenSourceCreditsInventory | null = null;
let inflightInventory: Promise<OpenSourceCreditsInventory | null> | null = null;

function rememberNotice(id: string, notices: CreditNotice[]): void {
  if (noticeCache.has(id)) {
    noticeCache.delete(id);
  } else if (noticeCache.size >= MAX_CACHED_NOTICES) {
    const oldestKey = noticeCache.keys().next().value;
    if (oldestKey !== undefined) {
      noticeCache.delete(oldestKey);
    }
  }
  noticeCache.set(id, notices);
}

/** Synchronous cache read so re-expanding a previously fetched item renders immediately. */
export function getCachedElectronCreditNotice(id: string): CreditNotice[] | undefined {
  const cached = noticeCache.get(id);
  if (!cached) return undefined;
  rememberNotice(id, cached);
  return cached;
}

/**
 * Loads an Electron/Chromium notice on demand:
 * 1. Serves from bounded local LRU cache if already fetched.
 * 2. Inspects the tiny `openSourceElectronCredits.json` manifest (supports inline
 *    legacy/mocked `noticesById` maps when populated).
 * 3. When `storage === 'main-ipc'` (or inline notices are empty), invokes
 *    `window.closureDesktop.readElectronCreditNotice(id)` and caches successful reads.
 * Failures are never cached so the user can retry cleanly.
 */
export function loadElectronCreditNotice(id: string): Promise<CreditNotice[] | null> {
  const cached = getCachedElectronCreditNotice(id);
  if (cached) return Promise.resolve(cached);

  const inflight = inflightRequests.get(id);
  if (inflight) return inflight;

  const task = (async (): Promise<CreditNotice[] | null> => {
    try {
      const mod = (await import('../data/openSourceElectronCredits.json')) as {
        default?: ElectronCreditsManifest;
      };
      const manifest = mod.default;
      const inline = manifest?.noticesById?.[id];
      if (Array.isArray(inline) && inline.length > 0) {
        rememberNotice(id, inline);
        return inline;
      }

      if (manifest?.storage === 'main-ipc' || typeof window !== 'undefined') {
        const readNotice =
          typeof window !== 'undefined'
            ? getDesktopNamespace('settings')?.readElectronCreditNotice
            : undefined;
        if (typeof readNotice !== 'function') {
          return null;
        }
        const response = await readNotice(id);
        if (response?.ok && Array.isArray(response.notices) && response.notices.length > 0) {
          rememberNotice(id, response.notices);
          return response.notices;
        }
      }
      return null;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inflightRequests.get(id) === task) {
      inflightRequests.delete(id);
    }
  });

  inflightRequests.set(id, task);
  return task;
}

/** Synchronous cache read so re-opening the credits page renders immediately. */
export function getCachedOpenSourceCreditsInventory(): OpenSourceCreditsInventory | null {
  return cachedInventory;
}

/**
 * Loads the open-source credits inventory on demand from disk via main-process IPC
 * (`credits:read-electron-notice` with reserved ID `'__inventory__'`), keeping the
 * 3+ MB JSON completely out of the renderer JS bundle.
 * Failures are never cached so the user can retry cleanly.
 */
export function loadOpenSourceCreditsInventory(): Promise<OpenSourceCreditsInventory | null> {
  if (cachedInventory) return Promise.resolve(cachedInventory);
  if (inflightInventory) return inflightInventory;

  const task = (async (): Promise<OpenSourceCreditsInventory | null> => {
    try {
      const readNotice =
        typeof window !== 'undefined'
          ? getDesktopNamespace('settings')?.readElectronCreditNotice
          : undefined;
      if (typeof readNotice !== 'function') {
        return null;
      }
      const response = await readNotice(CREDITS_INVENTORY_ID);
      const raw = response?.ok ? response.notices?.[0]?.text : undefined;
      if (typeof raw !== 'string' || !raw) {
        return null;
      }
      const parsed = JSON.parse(raw) as OpenSourceCreditsInventory;
      if (!parsed || !Array.isArray(parsed.packages)) {
        return null;
      }
      cachedInventory = parsed;
      return parsed;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inflightInventory === task) {
      inflightInventory = null;
    }
  });

  inflightInventory = task;
  return task;
}

export function resetElectronCreditNoticeCacheForTest(): void {
  noticeCache.clear();
  inflightRequests.clear();
  cachedInventory = null;
  inflightInventory = null;
}
