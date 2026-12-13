import type { LocalRuntimeKind, LocalRuntimeProbeItem } from '@closure/shared-contracts';

const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 1200;
const MAX_LOCAL_PROBE_BODY_BYTES = 1024 * 1024;
const MAX_LOCAL_MODELS = 256;

export interface LocalRuntimeProbeDeps {
  readonly fetchFn?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Strictly determines whether a provider `baseUrl` points to a local loopback
 * endpoint (`127.0.0.1`, `localhost`, or `::1` / `[::1]`) over `http:` or `https:`.
 * Used to allow keyless local runtimes (Ollama / LM Studio / llama.cpp) while
 * keeping non-empty API key enforcement strict for all remote hosts.
 */
export function isLocalLoopbackProviderUrl(baseUrl: string | undefined | null): boolean {
  if (typeof baseUrl !== 'string') return false;
  const trimmed = baseUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\0\r\n\s]/.test(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

interface ProbeSpec {
  readonly kind: LocalRuntimeKind;
  readonly label: string;
  readonly baseUrl: string;
  readonly probeUrl: string;
  readonly parse: (payload: unknown) => { models: string[]; version?: string };
}

function extractStringNames(items: unknown, field: string): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (out.length >= MAX_LOCAL_MODELS) break;
    if (!item || typeof item !== 'object') continue;
    const raw = (item as Record<string, unknown>)[field];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 256 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

const DEFAULT_LOOPBACK_PROBES: readonly ProbeSpec[] = [
  {
    kind: 'ollama',
    label: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434',
    probeUrl: 'http://127.0.0.1:11434/api/tags',
    parse: (payload) => {
      const rec =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined;
      return {
        models: extractStringNames(rec?.models, 'name'),
      };
    },
  },
  {
    kind: 'lm-studio',
    label: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    probeUrl: 'http://127.0.0.1:1234/v1/models',
    parse: (payload) => {
      const rec =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined;
      return {
        models: extractStringNames(rec?.data, 'id'),
      };
    },
  },
  {
    kind: 'custom',
    label: 'ComfyUI',
    baseUrl: 'http://127.0.0.1:8188',
    probeUrl: 'http://127.0.0.1:8188/system_stats',
    parse: (payload) => {
      const rec =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined;
      const sys =
        rec?.system && typeof rec.system === 'object'
          ? (rec.system as Record<string, unknown>)
          : undefined;
      const version =
        typeof sys?.comfyui_version === 'string' && sys.comfyui_version.trim()
          ? sys.comfyui_version.trim()
          : undefined;
      return {
        models: [],
        ...(version ? { version } : {}),
      };
    },
  },
];

async function probeSingleRuntime(
  spec: ProbeSpec,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
  now: () => number,
): Promise<LocalRuntimeProbeItem> {
  const startedAt = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(50, timeoutMs));
  timer.unref?.();

  try {
    const response = await fetchFn(spec.probeUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    if (!response.ok) {
      return {
        kind: spec.kind,
        label: spec.label,
        baseUrl: spec.baseUrl,
        reachable: false,
        latencyMs,
        models: [],
        error: `http-${response.status}`,
      };
    }

    const rawText = await response.text();
    if (rawText.length > MAX_LOCAL_PROBE_BODY_BYTES) {
      return {
        kind: spec.kind,
        label: spec.label,
        baseUrl: spec.baseUrl,
        reachable: true,
        latencyMs,
        models: [],
        error: 'response-too-large',
      };
    }

    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      return {
        kind: spec.kind,
        label: spec.label,
        baseUrl: spec.baseUrl,
        reachable: true,
        latencyMs,
        models: [],
        error: 'invalid-json',
      };
    }

    const extracted = spec.parse(parsed);
    return {
      kind: spec.kind,
      label: spec.label,
      baseUrl: spec.baseUrl,
      reachable: true,
      latencyMs,
      models: extracted.models,
      ...(extracted.version ? { version: extracted.version } : {}),
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    const isTimeout = controller.signal.aborted;
    return {
      kind: spec.kind,
      label: spec.label,
      baseUrl: spec.baseUrl,
      reachable: false,
      latencyMs,
      models: [],
      error: isTimeout
        ? 'timeout'
        : err instanceof Error
          ? err.name || 'unreachable'
          : 'unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Concurrently probes local loopback inference runtimes (Ollama, LM Studio, ComfyUI)
 * with a strict bounded timeout (default 1200ms), zero outbound network traffic,
 * and fail-safe structured results (never throws).
 */
export async function probeLocalRuntimes(
  deps: LocalRuntimeProbeDeps = {},
): Promise<LocalRuntimeProbeItem[]> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  const now = deps.now ?? (() => Date.now());
  return Promise.all(
    DEFAULT_LOOPBACK_PROBES.map((spec) => probeSingleRuntime(spec, fetchFn, timeoutMs, now)),
  );
}
