import {
  isLoopbackEndpoint,
  LOCAL_MODEL_PROTOCOLS,
  type ApiKeyEntry,
  type ListRemoteModelsRequest,
  type LocalRuntimeProbeItem,
  type ModelProtocol,
} from '@closure/shared-contracts';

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
  return isLoopbackEndpoint(rawUrl);
}

/** True when an HTTP-compatible connection may save without an API key (loopback or declared local). */
export function isKeylessLocalHttp(
  protocol: ModelProtocol,
  baseUrl: string | null | undefined,
  localService?: boolean,
): boolean {
  return (
    LOCAL_MODEL_PROTOCOLS.has(protocol) && (localService === true || isLoopbackEndpoint(baseUrl))
  );
}

/** True when a saved HTTP/Google connection has a stored key without mislabeling keyless local providers. */
export function isStoredProviderApiKey(
  selectedKey: (ApiKeyEntry & { keyPreview?: string; hasStoredApiKey?: boolean }) | undefined,
  draft: { protocol: ModelProtocol; baseUrl: string; apiKey: string; localService?: boolean },
  flags: { isNew: boolean; isCli: boolean; isDecision: boolean },
): boolean {
  if (flags.isNew || flags.isCli || flags.isDecision) return false;
  if (draft.protocol === 'openai-chatgpt' || draft.apiKey) return false;
  const explicit = Boolean(
    selectedKey?.hasStoredApiKey ||
      (typeof selectedKey?.keyPreview === 'string' && selectedKey.keyPreview.trim().length > 0),
  );
  if (explicit) return true;
  if (isKeylessLocalHttp(draft.protocol, draft.baseUrl, draft.localService)) return false;
  if (
    selectedKey &&
    isKeylessLocalHttp(selectedKey.protocol, selectedKey.baseUrl, selectedKey.localService)
  ) {
    return false;
  }
  return true;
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

/**
 * Build the IPC payload for `model:list-remote-models`, forwarding unsaved
 * draft overrides and `localService` (explicit `false` when clearing a saved flag).
 */
export function buildRemoteModelsRequest(
  draft: {
    id: string | null;
    protocol: ModelProtocol;
    apiKey: string;
    baseUrl: string;
    verifySsl: boolean;
    localService?: boolean;
  },
  customHeaders: Record<string, string> | undefined,
  savedLocalService?: boolean,
): ListRemoteModelsRequest {
  const localServiceOverride = draft.localService
    ? { localService: true as const }
    : savedLocalService
      ? { localService: false as const }
      : {};
  if (draft.id && !draft.apiKey.trim()) {
    return {
      keyId: draft.id,
      protocol: draft.protocol,
      baseUrl: draft.baseUrl,
      customHeaders: customHeaders ?? {},
      verifySsl: Boolean(draft.verifySsl),
      ...localServiceOverride,
    };
  }
  return {
    protocol: draft.protocol,
    apiKey: draft.apiKey,
    baseUrl: draft.baseUrl,
    ...(customHeaders ? { customHeaders } : {}),
    ...(draft.verifySsl ? { verifySsl: true } : {}),
    ...localServiceOverride,
  };
}
