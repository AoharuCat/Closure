/**
 * Static runtime bridge to the built-in Closure Research Engine Sidecar
 * (`../managedResearchEngine.ts` — SearXNG + Trafilatura + curl_cffi),
 * with a deterministic test-injection seam (`setManagedResearchEngineForTests`).
 */
import {
  extractViaManagedEngine,
  fetchViaManagedEngine,
  isManagedResearchEngineAvailable,
  searchViaManagedEngine,
  type ManagedExtractResult,
  type ManagedFetchResult,
  type ManagedSearchHit,
  type ManagedSearchResult,
} from '../managedResearchEngine';

export type { ManagedExtractResult, ManagedFetchResult, ManagedSearchHit, ManagedSearchResult };

export interface ManagedResearchEngineApi {
  isManagedResearchEngineAvailable(): boolean;
  searchViaManagedEngine: typeof searchViaManagedEngine;
  fetchViaManagedEngine: typeof fetchViaManagedEngine;
  extractViaManagedEngine: typeof extractViaManagedEngine;
}

const realApi: ManagedResearchEngineApi = {
  isManagedResearchEngineAvailable,
  searchViaManagedEngine,
  fetchViaManagedEngine,
  extractViaManagedEngine,
};

let testOverride: ManagedResearchEngineApi | null | undefined;

/** Test seam: inject a mock managed engine API (pass `undefined` to restore). */
export function setManagedResearchEngineForTests(
  api: ManagedResearchEngineApi | null | undefined,
): void {
  testOverride = api;
}

function activeApi(): ManagedResearchEngineApi | null {
  if (testOverride !== undefined) return testOverride;
  return realApi;
}

/** Check whether the built-in research sidecar is available right now. */
export async function isManagedEngineReady(): Promise<boolean> {
  const api = activeApi();
  if (!api) return false;
  try {
    return api.isManagedResearchEngineAvailable() === true;
  } catch {
    return false;
  }
}

export async function managedSearch(params: {
  query: string;
  engines?: string[];
  categories?: string[];
  language?: string;
  maxResults?: number;
  timeoutMs?: number;
  proxyUrl?: string;
}): Promise<ManagedSearchResult> {
  const api = activeApi();
  if (!api || !api.isManagedResearchEngineAvailable()) {
    return { ok: false, hits: [], error: 'managed-research-engine-unavailable' };
  }
  try {
    return await api.searchViaManagedEngine(params);
  } catch (err) {
    return { ok: false, hits: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export async function managedFetch(params: {
  url: string;
  timeoutMs?: number;
  impersonate?: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
  maxBytes?: number;
}): Promise<ManagedFetchResult> {
  const api = activeApi();
  if (!api || !api.isManagedResearchEngineAvailable()) {
    return { ok: false, error: 'managed-research-engine-unavailable' };
  }
  try {
    return await api.fetchViaManagedEngine(params);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function managedExtract(params: {
  html: string;
  url: string;
  includeTables?: boolean;
  includeLinks?: boolean;
  favorRecall?: boolean;
  timeoutMs?: number;
}): Promise<ManagedExtractResult> {
  const api = activeApi();
  if (!api || !api.isManagedResearchEngineAvailable()) {
    return { ok: false, error: 'managed-research-engine-unavailable' };
  }
  try {
    return await api.extractViaManagedEngine(params);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
