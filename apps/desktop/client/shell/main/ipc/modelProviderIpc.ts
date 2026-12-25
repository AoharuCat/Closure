import {
  BLOCKED_CUSTOM_HEADER_NAMES,
  isCliProtocol,
  LOCAL_MODEL_PROTOCOLS,
} from '@closure/shared-contracts';
import type {
  ListRemoteModelsRequest,
  LocalRuntimeProbeItem,
  ModelProtocol,
  RemoteModel,
} from '@closure/shared-contracts';
import { listModels, normalizeBaseUrl } from '@closure/model-protocols';
import { isSensitiveCustomHeader } from '@closure/shell-core/config/modelKeyFileReader';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  cliDiscoveryInputSchema,
  cliProtocolSchema,
  cliBridgeConsentValueSchema,
} from '@closure/shared-contracts';
import { discoverCliProvider, cancelCliProviderTurns } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { readCliBridgeConsent, setCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import { createDomainActionRegistrar } from '../security/domainAction';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { isLocalLoopbackProviderUrl, probeLocalRuntimes } from '@closure/pi-runtime-host/model/localRuntimeProbe';
import { systemFetch } from '@closure/shell-core/net/systemFetch';

export const BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY =
  'BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY' as const;

function normalizeComparableBaseUrl(rawUrl: string): string {
  const normalized = normalizeBaseUrl(rawUrl.trim());
  try {
    const parsed = new URL(normalized);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
  } catch {
    return normalized;
  }
}

function filterBlockedCustomHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const filtered: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (BLOCKED_CUSTOM_HEADER_NAMES.has(name.trim().toLowerCase())) continue;
    filtered[name] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function resolveKeyHeaders(
  incoming: Record<string, string> | undefined,
  persisted: Record<string, string> | undefined,
  allowPersistedSecrets: boolean,
): Record<string, string> | undefined {
  if (incoming === undefined) {
    return allowPersistedSecrets ? filterBlockedCustomHeaders(persisted) : undefined;
  }
  const persistedByLower = allowPersistedSecrets
    ? new Map(Object.entries(persisted ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]))
    : new Map<string, string>();
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lowerName = name.trim().toLowerCase();
    if (BLOCKED_CUSTOM_HEADER_NAMES.has(lowerName)) continue;
    const prevVal = persistedByLower.get(lowerName);
    if (value === '' && prevVal !== undefined && isSensitiveCustomHeader(name, prevVal)) {
      resolved[name] = prevVal;
    } else if (value === '' && !allowPersistedSecrets && isSensitiveCustomHeader(name)) {
      continue;
    } else {
      resolved[name] = value;
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

function isKeylessLocalModelRequest(
  protocol: ModelProtocol,
  baseUrl: string | undefined,
  localService: boolean | undefined,
): boolean {
  return (
    LOCAL_MODEL_PROTOCOLS.has(protocol) &&
    (localService === true || isLocalLoopbackProviderUrl(baseUrl))
  );
}

function resolveListModelsRequest(request: ListRemoteModelsRequest): {
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  insecure?: boolean;
} {
  if (request.keyId) {
    const config = readModelConfigFromDisk();
    const key = config.keys.find((entry) => entry.id === request.keyId);
    if (!key) throw new Error(`Model key '${request.keyId}' not found`);
    const effectiveProtocol = request.protocol ?? key.protocol;
    const requestedBaseUrl = request.baseUrl?.trim();
    const effectiveBaseUrl = requestedBaseUrl || key.baseUrl;
    const effectiveLocalService =
      request.localService !== undefined
        ? request.localService === true
        : key.localService === true;
    const allowKeylessLocal = isKeylessLocalModelRequest(
      effectiveProtocol,
      effectiveBaseUrl,
      effectiveLocalService,
    );
    const hasRequestKey = Boolean(request.apiKey?.trim());
    const hasStoredKey = Boolean(key.apiKey?.trim());
    if (
      isCliProtocol(key.protocol) ||
      isCliProtocol(effectiveProtocol) ||
      !key.baseUrl ||
      (!hasStoredKey && !hasRequestKey && !allowKeylessLocal)
    ) {
      throw new Error(
        `Model key '${request.keyId}' has no HTTP baseUrl/apiKey (CLI-form keys are discovered via the Antigravity CLI, not list-remote-models)`,
      );
    }
    const baseUrlChanged =
      Boolean(requestedBaseUrl) &&
      normalizeComparableBaseUrl(requestedBaseUrl!) !== normalizeComparableBaseUrl(key.baseUrl);
    if (baseUrlChanged && !hasRequestKey && (hasStoredKey || !allowKeylessLocal)) {
      throw new Error(BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY);
    }
    const headers = resolveKeyHeaders(request.customHeaders, key.customHeaders, !baseUrlChanged);
    return {
      protocol: effectiveProtocol,
      baseUrl: effectiveBaseUrl!,
      apiKey: request.apiKey || key.apiKey || '',
      ...(headers ? { headers } : {}),
      insecure:
        request.verifySsl !== undefined ? request.verifySsl === true : key.verifySsl === true,
    };
  }
  const effectiveProtocol = request.protocol ?? 'openai-compatible';
  const trimmedBaseUrl = request.baseUrl?.trim();
  const allowKeylessLocal = isKeylessLocalModelRequest(
    effectiveProtocol,
    trimmedBaseUrl,
    request.localService,
  );
  if (!trimmedBaseUrl || (!request.apiKey?.trim() && !allowKeylessLocal)) {
    throw new Error('baseUrl and apiKey are required when keyId is not provided');
  }
  // ad-hoc 路径（首键设置）：ListRemoteModelsRequest 自带的 customHeaders/verifySsl
  // 上车（契约注释指定行为——网关经自定义头鉴权时发现请求才不至于恒失败），仍须剥离禁传头。
  const headers = filterBlockedCustomHeaders(request.customHeaders);
  return {
    protocol: effectiveProtocol,
    baseUrl: trimmedBaseUrl,
    apiKey: request.apiKey ?? '',
    ...(headers ? { headers } : {}),
    insecure: request.verifySsl === true,
  };
}

export function registerModelProviderIpc() {
  const domain = defineGuardedIpcDomain({ domain: 'model-providers' });
  const reg = createDomainActionRegistrar({ frame: 'main', auth: 'frame-only', redactDto: true });
  reg.action({
    channel: 'model:discover-cli',
    sandboxWrite: 'allow',
    handler: (_ctx, input: unknown, rawOptions?: unknown) => {
      const parsed = cliDiscoveryInputSchema.parse(input);
      const forceRefresh =
        (input !== null &&
          typeof input === 'object' &&
          (input as { forceRefresh?: unknown }).forceRefresh === true) ||
        (rawOptions !== null &&
          typeof rawOptions === 'object' &&
          (rawOptions as { forceRefresh?: unknown }).forceRefresh === true);
      return discoverCliProvider(
        parsed,
        undefined,
        forceRefresh ? { forceRefresh: true } : undefined,
      );
    },
  });
  reg.action({
    channel: 'cli-bridge:get-consent',
    sandboxWrite: 'allow',
    handler: (_ctx, protocol: unknown) => readCliBridgeConsent(cliProtocolSchema.parse(protocol)),
  });
  reg.action({
    channel: 'cli-bridge:set-consent',
    sandboxWrite: 'allow',
    handler: async (_ctx, protocol: unknown, value: unknown) => {
      const parsedProtocol = cliProtocolSchema.parse(protocol);
      const parsedValue = cliBridgeConsentValueSchema.parse(value);
      const view = setCliBridgeConsent(parsedProtocol, parsedValue);
      if (parsedValue !== 'granted') await cancelCliProviderTurns(parsedProtocol);
      return view;
    },
  });
  reg.action({
    channel: 'model:list-remote-models',
    sandboxWrite: 'allow',
    handler: async (_ctx, request: ListRemoteModelsRequest): Promise<RemoteModel[]> => {
      const resolved = resolveListModelsRequest(request);
      return listModels({
        ...resolved,
        ...(resolved.insecure ? {} : { fetch: systemFetch }),
      });
    },
  });
  domain.handle('model:probe-local-runtimes', async (): Promise<LocalRuntimeProbeItem[]> => {
    return probeLocalRuntimes();
  });
}
