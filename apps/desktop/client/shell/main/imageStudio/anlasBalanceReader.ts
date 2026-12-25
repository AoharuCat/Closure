import type { ModelConfig, VisualProviderEngine } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { systemFetch } from '@closure/shell-core/net/systemFetch';
import {
  recordVerifiedNovelAiSubscription,
  type VerifiedNovelAiSubscription,
} from './studioPreferencesStore';

/**
 * Live NovelAI `/user/subscription` Anlas Balance Reader (Wave A1 / M-P1-05).
 *
 * Replaces all fabricated Opus / 10,000 Anlas placeholders with real subscription
 * probing and strict `{ status: 'unknown' }` Fail-Closed reporting whenever the
 * real balance cannot be verified.
 */

export const NOVELAI_OFFICIAL_SUBSCRIPTION_API_ORIGIN = 'https://api.novelai.net';
export const NOVELAI_SUBSCRIPTION_ENDPOINT_PATH = '/user/subscription';
export const DEFAULT_ANLAS_PROBE_TIMEOUT_MS = 10_000;

export type AnlasBalanceUnknownReason =
  | 'no-novelai-key'
  | 'relay-unsupported'
  | 'http-error'
  | 'network-error'
  | 'invalid-payload'
  | 'aborted';

export type AnlasBalanceReadResult =
  | {
      readonly status: 'ok';
      readonly balance: number;
      readonly subscription: VerifiedNovelAiSubscription;
    }
  | {
      readonly status: 'unknown';
      readonly reason: AnlasBalanceUnknownReason;
      readonly detail: string;
      readonly httpStatus?: number;
    };

export interface NovelAiAnlasReaderFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text?: () => Promise<string>;
}

export type NovelAiAnlasReaderFetch = (
  url: string,
  init: {
    method: 'GET';
    headers: Record<string, string>;
    signal?: AbortSignal;
    redirect: 'error';
  },
) => Promise<NovelAiAnlasReaderFetchResponse>;

export interface NovelAiAnlasBalanceReaderOptions {
  /** Override model config source (production defaults to `readModelConfigFromDisk`). */
  readonly readModelConfig?: () => ModelConfig;
  /** Override HTTP fetch implementation (tests inject deterministic stubs). */
  readonly fetchImpl?: NovelAiAnlasReaderFetch;
  /** Request timeout in milliseconds (default 10s). */
  readonly timeoutMs?: number;
  /** Whether to mirror verified subscription snapshots back into studioPreferencesStore (default true). */
  readonly syncSubscriptionSnapshot?: boolean;
  /** Clock seam for tests. */
  readonly now?: () => Date;
}

export type NovelAiAnlasBalanceReader = (opts?: {
  readonly signal?: AbortSignal;
  readonly engine?: VisualProviderEngine;
}) => Promise<AnlasBalanceReadResult>;

function tierNameFromCode(tier: number): string {
  switch (tier) {
    case 3:
      return 'Opus';
    case 2:
      return 'Scroll';
    case 1:
      return 'Tablet';
    default:
      return 'Paper';
  }
}

function resolveNovelAiCredential(config: ModelConfig): { apiKey: string; baseUrl: string } | null {
  for (const key of config.keys) {
    if (key.decision || key.protocol !== 'openai-compatible') continue;
    const isNovelAi =
      key.name.trim().toLowerCase() === 'novelai' ||
      key.models.some(
        (m) =>
          m.enabled !== false && (m.imageApi === 'novelai' || m.id.startsWith('nai-diffusion')),
      );
    if (!isNovelAi) continue;
    const apiKey = typeof key.apiKey === 'string' ? key.apiKey.trim() : '';
    if (!apiKey) continue;
    const baseUrl = (key.baseUrl || 'https://image.novelai.net').trim();
    return { apiKey, baseUrl };
  }
  return null;
}

function resolveSubscriptionUrl(baseUrl: string): { url: string; isRelay: boolean } | null {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host === 'novelai.net' || host.endsWith('.novelai.net')) {
      return {
        url: `${NOVELAI_OFFICIAL_SUBSCRIPTION_API_ORIGIN}${NOVELAI_SUBSCRIPTION_ENDPOINT_PATH}`,
        isRelay: false,
      };
    }
    // Custom relay: query `<origin>/user/subscription` without following redirects.
    return {
      url: `${parsed.origin}${NOVELAI_SUBSCRIPTION_ENDPOINT_PATH}`,
      isRelay: true,
    };
  } catch {
    return null;
  }
}

/**
 * Parse a live NovelAI `/user/subscription` JSON payload strictly.
 * Returns null if required fields are absent or non-finite (never fabricates defaults).
 */
export function parseNovelAiSubscriptionResponse(
  raw: unknown,
  verifiedAtIso: string,
): VerifiedNovelAiSubscription | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const tier =
    typeof obj.tier === 'number' && Number.isFinite(obj.tier) ? Math.floor(obj.tier) : null;
  const active = typeof obj.active === 'boolean' ? obj.active : null;
  if (tier === null || active === null) return null;

  const stepsObj =
    obj.trainingStepsLeft &&
    typeof obj.trainingStepsLeft === 'object' &&
    !Array.isArray(obj.trainingStepsLeft)
      ? (obj.trainingStepsLeft as Record<string, unknown>)
      : null;
  if (!stepsObj) return null;

  const fixed = stepsObj.fixedTrainingStepsLeft;
  const purchased = stepsObj.purchasedTrainingSteps;
  if (
    typeof fixed !== 'number' ||
    !Number.isFinite(fixed) ||
    fixed < 0 ||
    typeof purchased !== 'number' ||
    !Number.isFinite(purchased) ||
    purchased < 0
  ) {
    return null;
  }

  const fixedAnlas = Math.floor(fixed);
  const purchasedTrainingSteps = Math.floor(purchased);
  const totalAnlas = fixedAnlas + purchasedTrainingSteps;
  const isOpus = active && tier >= 3;

  return {
    active,
    tier,
    tierName: tierNameFromCode(tier),
    isOpus,
    trainingStepsLeft: fixedAnlas,
    purchasedTrainingSteps,
    totalAnlas,
    fixedAnlas,
    verifiedAt: verifiedAtIso,
  };
}

/**
 * Creates a live NovelAI Anlas balance reader that calls `/user/subscription`
 * and returns `{ status: 'ok', balance, subscription }` or `{ status: 'unknown', reason, detail }`.
 *
 * Ready to wire directly into `registerVisualDirectorIpc({ readAnlasBalance: createNovelAiAnlasBalanceReader() })`.
 */
export function createNovelAiAnlasBalanceReader(
  options: NovelAiAnlasBalanceReaderOptions = {},
): NovelAiAnlasBalanceReader {
  const readConfig = options.readModelConfig ?? readModelConfigFromDisk;
  const fetchImpl: NovelAiAnlasReaderFetch =
    options.fetchImpl ??
    ((url, init) => systemFetch(url, init) as Promise<NovelAiAnlasReaderFetchResponse>);
  const timeoutMs = options.timeoutMs ?? DEFAULT_ANLAS_PROBE_TIMEOUT_MS;
  const syncSnapshot = options.syncSubscriptionSnapshot ?? true;
  const now = options.now ?? (() => new Date());

  return async (opts = {}): Promise<AnlasBalanceReadResult> => {
    if (opts.signal?.aborted) {
      return {
        status: 'unknown',
        reason: 'aborted',
        detail: 'Anlas balance query was cancelled.',
      };
    }

    let config: ModelConfig;
    try {
      config = readConfig();
    } catch {
      return {
        status: 'unknown',
        reason: 'no-novelai-key',
        detail: '无法读取本地模型配置，未能查询 NovelAI 余额。',
      };
    }

    const cred = resolveNovelAiCredential(config);
    if (!cred) {
      return {
        status: 'unknown',
        reason: 'no-novelai-key',
        detail: '未配置可用的 NovelAI 密钥，无法查询实时 Anlas 余额。',
      };
    }

    const endpoint = resolveSubscriptionUrl(cred.baseUrl);
    if (!endpoint) {
      return {
        status: 'unknown',
        reason: 'relay-unsupported',
        detail: 'NovelAI 端点地址无效，无法查询实时 Anlas 余额。',
      };
    }

    const deadline = AbortSignal.timeout(Math.max(100, Math.floor(timeoutMs)));
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;

    let response: NovelAiAnlasReaderFetchResponse;
    try {
      response = await fetchImpl(endpoint.url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cred.apiKey}`,
          Accept: 'application/json',
        },
        signal,
        redirect: 'error',
      });
    } catch {
      if (opts.signal?.aborted) {
        return {
          status: 'unknown',
          reason: 'aborted',
          detail: 'Anlas balance query was cancelled.',
        };
      }
      return {
        status: 'unknown',
        reason: 'network-error',
        detail: '查询 NovelAI /user/subscription 网络失败或超时，余额未知。',
      };
    }

    if (!response.ok) {
      return {
        status: 'unknown',
        reason:
          endpoint.isRelay && (response.status === 404 || response.status === 405)
            ? 'relay-unsupported'
            : 'http-error',
        httpStatus: response.status,
        detail:
          endpoint.isRelay && (response.status === 404 || response.status === 405)
            ? `当前中转端点不支持 /user/subscription（HTTP ${response.status}），无法自动核验 Anlas 余额。`
            : `NovelAI 余额查询返回 HTTP ${response.status}，余额未知。`,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        status: 'unknown',
        reason: 'invalid-payload',
        detail: 'NovelAI /user/subscription 响应不是有效 JSON，余额未知。',
      };
    }

    const snapshot = parseNovelAiSubscriptionResponse(payload, now().toISOString());
    if (!snapshot) {
      return {
        status: 'unknown',
        reason: 'invalid-payload',
        detail:
          'NovelAI /user/subscription 缺少有效余额字段（trainingStepsLeft/tier/active），余额未知。',
      };
    }

    if (syncSnapshot) {
      try {
        recordVerifiedNovelAiSubscription(snapshot);
      } catch {
        // Best-effort UI snapshot sync must not break balance return
      }
    }

    return {
      status: 'ok',
      balance: snapshot.totalAnlas,
      subscription: snapshot,
    };
  };
}
