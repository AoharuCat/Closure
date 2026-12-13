import type { RemoteModel } from '@closure/shared-contracts';
import { BLOCKED_CUSTOM_HEADER_NAMES, resolveModelInfo } from '@closure/shared-contracts';
import { getInsecureDispatcher, getJson, normalizeBaseUrl } from './http';
import { mergeHeadersCaseInsensitive } from './headers';
import { ProtocolHttpError } from './errors';
import type { ListModelsRequest } from './types';

function stripBlockedCustomHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const allowed: Record<string, string> = {};
  let hasAny = false;
  for (const [name, value] of Object.entries(headers)) {
    if (BLOCKED_CUSTOM_HEADER_NAMES.has(name.trim().toLowerCase())) continue;
    allowed[name] = value;
    hasAny = true;
  }
  return hasAny ? allowed : undefined;
}

export async function listModels(request: ListModelsRequest): Promise<RemoteModel[]> {
  const url = `${normalizeBaseUrl(request.baseUrl)}/models`;
  // 09-12 子3 §3 ⑦：自定义头并入发现请求（ad-hoc 首设 key 场景的网关鉴权闭环）——
  // 合并前统一按大小写不敏感剥离 BLOCKED_CUSTOM_HEADER_NAMES（包侧纵深防御），
  // 合法自定义头大小写不敏感覆盖内建鉴权头；fallback 重试同样适用。
  const safeCustomHeaders = stripBlockedCustomHeaders(request.headers);
  const trimmedKey = request.apiKey.trim();
  const authHeaders: Record<string, string> =
    request.protocol === 'anthropic-compatible'
      ? trimmedKey
        ? { 'x-api-key': request.apiKey, 'anthropic-version': '2023-06-01' }
        : { 'anthropic-version': '2023-06-01' }
      : trimmedKey
        ? { authorization: `Bearer ${request.apiKey}` }
        : {};
  const headers = mergeHeadersCaseInsensitive(authHeaders, safeCustomHeaders);
  const dispatcher = request.insecure === true ? getInsecureDispatcher() : undefined;
  let body: { data?: Array<{ id?: string }> };
  try {
    body = await getJson<{ data?: Array<{ id?: string }> }>({
      url,
      headers,
      signal: request.signal,
      dispatcher,
      fetch: request.fetch,
    });
  } catch (error) {
    const fallbackUrl = deepSeekAnthropicModelsFallbackUrl(request);
    if (!(error instanceof ProtocolHttpError) || error.status !== 404 || !fallbackUrl) {
      throw error;
    }
    body = await getJson<{ data?: Array<{ id?: string }> }>({
      url: fallbackUrl,
      headers: mergeHeadersCaseInsensitive(
        trimmedKey ? { authorization: `Bearer ${request.apiKey}` } : {},
        safeCustomHeaders,
      ),
      signal: request.signal,
      dispatcher,
      fetch: request.fetch,
    });
  }

  return (body.data ?? [])
    .map((entry) => entry.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .map((id) => {
      const info = resolveModelInfo(id);
      return { id, capability: info.capability, alias: info.alias };
    });
}

function deepSeekAnthropicModelsFallbackUrl(request: ListModelsRequest): string | null {
  if (request.protocol !== 'anthropic-compatible') return null;

  const base = request.baseUrl.replace(/\/+$/, '');
  if (!/\/anthropic$/i.test(base)) return null;

  return `${base.replace(/\/anthropic$/i, '')}/models`;
}
