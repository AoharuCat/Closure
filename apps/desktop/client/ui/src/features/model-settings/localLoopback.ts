import type { LocalRuntimeProbeItem } from '@closure/shared-contracts';

const OPENAI_COMPAT_LOCAL_KINDS = new Set<LocalRuntimeProbeItem['kind']>([
  'ollama',
  'lm-studio',
  'mlx-lm',
  'llama-cpp',
  'vllm',
]);

/**
 * Returns true ONLY when `rawUrl` parses as an `http:` or `https:` URL whose
 * hostname is a local loopback address (`127.0.0.1`, `localhost`, or `[::1]`).
 *
 * Remote hosts, spoofed domains (`localhost.evil.com`, `127.0.0.1.evil.com`),
 * wildcard binds (`0.0.0.0`), non-HTTP schemes, and invalid URLs always return false.
 */
export function isLocalLoopbackBaseUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/**
 * Derive the OpenAI-compatible `baseUrl` used to prefill a local provider form
 * from a probed local runtime item.
 */
export function resolveLocalRuntimeOpenAiBaseUrl(
  item: Pick<LocalRuntimeProbeItem, 'kind' | 'baseUrl'>,
): string {
  const cleaned = item.baseUrl.trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  if (OPENAI_COMPAT_LOCAL_KINDS.has(item.kind) && !/\/v1$/i.test(cleaned)) {
    return `${cleaned}/v1`;
  }
  return cleaned;
}
