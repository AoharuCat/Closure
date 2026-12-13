import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';
import { MODEL_CAPS, MODEL_ORDER } from '@closure/novelai-core/params';
import { readTypedStorage, STORAGE_KEYS } from '../../store/storage';

export const NOVELAI_PRESET_MODELS = MODEL_ORDER.map((id) => ({
  id,
  alias: `NovelAI Diffusion ${MODEL_CAPS[id].name}`,
}));

const DEPRECATED_NOVELAI_MODEL_IDS = new Set(['nai-diffusion-3', 'nai-diffusion-furry-3']);

export const NOVELAI_OFFICIAL_BASE_URL = 'https://image.novelai.net';

export const SERVICE_STORAGE_KEY = STORAGE_KEYS.studioService;
export const NETWORK_STORAGE_KEY = STORAGE_KEYS.studioNetwork;
export const USAGE_STORAGE_KEY = STORAGE_KEYS.studioUsage;

export type ServiceStorage = {
  mode: 'official' | 'relay';
  baseUrl: string;
};

export type NetworkStorage = {
  proxyMode: 'system' | 'direct' | 'custom';
  proxyUrl: string;
};

export type UsageStats = {
  todayImages: number;
  weekImages: number;
  totalAnlas: number;
};

export type VerifiedSubscription = {
  tierName: string;
  totalAnlas: number;
  isOpus: boolean;
};

export type AccountStatusDto = {
  ok?: boolean;
  connected?: boolean;
  message?: string;
  accountError?: string;
  hasToken?: boolean;
  mode?: 'official' | 'relay';
  baseUrl?: string;
  subscription?: {
    active?: boolean;
    tierName?: string | null;
    totalAnlas?: number;
    isOpus?: boolean;
    verified?: boolean;
  } | null;
  subscriptionLabel?: string | null;
  balance?: number;
  opusFree?: boolean;
  usage?: Partial<UsageStats>;
};

/**
 * Redacted network DTO contract (M-P0-04):
 * Renderer NEVER receives or backfills plaintext `network.password` — only `hasProxyAuth`.
 */
export type NetworkSettingsDto = {
  ok?: boolean;
  mode?: 'system' | 'direct' | 'custom';
  proxyMode?: 'system' | 'direct' | 'custom';
  proxyUrl?: string;
  username?: string;
  proxyUsername?: string;
  hasProxyAuth?: boolean;
};

export type UsageDto = {
  todayImages?: number;
  weekImages?: number;
  todayAnlas?: number;
  totalAnlas?: number;
};

type StudioGlobalCommandWireResult<T> = {
  ok?: boolean;
  data?: T;
  error?: string | { message?: string; code?: string };
  message?: string;
};

export function parseVerifiedSubscription(
  data: AccountStatusDto | null | undefined,
): VerifiedSubscription | null {
  const sub = data?.subscription;
  if (!sub || sub.active !== true) return null;
  if (typeof sub.totalAnlas !== 'number' || !Number.isFinite(sub.totalAnlas)) return null;
  const tierName =
    typeof sub.tierName === 'string' && sub.tierName.trim()
      ? sub.tierName.trim()
      : typeof data?.subscriptionLabel === 'string' && data.subscriptionLabel.trim()
        ? data.subscriptionLabel.trim()
        : null;
  if (!tierName) return null;
  return {
    tierName,
    totalAnlas: sub.totalAnlas,
    isOpus: Boolean(sub.isOpus),
  };
}

function extractStudioCommandErrorMessage(
  result: StudioGlobalCommandWireResult<unknown> | null | undefined,
): string {
  if (!result) return 'studio-command-failed';
  if (typeof result.error === 'string' && result.error.trim()) return result.error.trim();
  if (result.error && typeof result.error === 'object') {
    const code = typeof result.error.code === 'string' ? result.error.code.trim() : '';
    const msg = typeof result.error.message === 'string' ? result.error.message.trim() : '';
    if (code && msg && !msg.includes(code)) return `[${code}] ${msg}`;
    if (msg) return msg;
    if (code) return code;
  }
  if (typeof result.message === 'string' && result.message.trim()) return result.message.trim();
  return 'studio-command-failed';
}

export async function sendStudioGlobalCommand<T = unknown>(
  name: string,
  input: unknown = {},
  options?: { throwOnFailure?: boolean },
): Promise<T | null> {
  try {
    const api = (
      window as unknown as {
        closureDesktop?: {
          imageStudio?: {
            request?: (req: unknown) => Promise<StudioGlobalCommandWireResult<T>>;
          };
        };
      }
    ).closureDesktop?.imageStudio;
    if (typeof api?.request !== 'function') return null;
    const result = await api.request({ action: 'global-command', name, input });
    if (result?.ok) return result.data ?? null;
    if (options?.throwOnFailure) {
      throw new Error(extractStudioCommandErrorMessage(result));
    }
    return null;
  } catch (err) {
    if (options?.throwOnFailure) throw err;
    return null;
  }
}

export function readJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = readTypedStorage(key);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
  } catch {
    return fallback;
  }
}

export function syncNovelAiIntoModelConfig(
  modelConfig: ModelConfig,
  options: { token: string; baseUrl: string; clearToken?: boolean },
): ModelConfig {
  const cleanBaseUrl = options.baseUrl.trim() || NOVELAI_OFFICIAL_BASE_URL;
  const cleanToken = options.token.trim();
  const existingIndex = modelConfig.keys.findIndex(
    (k) =>
      k.id === 'novelai-official' ||
      k.name.trim().toLowerCase() === 'novelai' ||
      k.models.some((m) => m.imageApi === 'novelai'),
  );

  const buildMergedModels = (existingModels: ApiKeyEntry['models'] = []): ApiKeyEntry['models'] => {
    const map = new Map(
      existingModels.filter((m) => !DEPRECATED_NOVELAI_MODEL_IDS.has(m.id)).map((m) => [m.id, m]),
    );
    for (const preset of NOVELAI_PRESET_MODELS) {
      const prev = map.get(preset.id);
      map.set(preset.id, {
        ...(prev ?? {}),
        id: preset.id,
        alias: prev?.alias?.trim() || preset.alias,
        capability: 'image',
        imageApi: 'novelai',
        enabled: true,
      });
    }
    return Array.from(map.values());
  };

  if (existingIndex >= 0) {
    const existing = modelConfig.keys[existingIndex]!;
    const nextApiKey = options.clearToken ? '' : cleanToken || existing.apiKey;
    const updated: ApiKeyEntry = {
      ...existing,
      name: existing.name.trim() || 'NovelAI',
      protocol: 'openai-compatible',
      baseUrl: cleanBaseUrl,
      apiKey: nextApiKey,
      models: buildMergedModels(existing.models),
    };
    const nextKeys = [...modelConfig.keys];
    nextKeys[existingIndex] = updated;
    return { ...modelConfig, keys: nextKeys };
  }

  const created: ApiKeyEntry = {
    id: 'novelai-official',
    name: 'NovelAI',
    protocol: 'openai-compatible',
    baseUrl: cleanBaseUrl,
    apiKey: options.clearToken ? '' : cleanToken,
    clientIdentity: 'closure',
    models: buildMergedModels([]),
  };
  return { ...modelConfig, keys: [...modelConfig.keys, created] };
}
