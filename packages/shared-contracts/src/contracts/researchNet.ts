import { z } from 'zod';

/** Proxy tier for app-wide & research network calls. `system` (default) = OS/Chromium stack auto-detects. */
export const researchProxyModeSchema = z.enum(['system', 'custom', 'pac', 'off']);
export type ResearchProxyMode = z.infer<typeof researchProxyModeSchema>;

/** Custom proxy configuration layout: single unified proxy URL or per-protocol URLs. */
export const researchProxyProtocolModeSchema = z.enum(['unified', 'per_protocol']);
export type ResearchProxyProtocolMode = z.infer<typeof researchProxyProtocolModeSchema>;

const ALLOWED_PROXY_SCHEMES = new Set([
  'http:',
  'https:',
  'socks:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:',
]);

function hasDisallowedControlOrSpace(value: string): boolean {
  return /[\0\r\n\s]/.test(value);
}

/** Validates a proxy endpoint string (http/https/socks/socks4/socks4a/socks5/socks5h or bare host:port). */
export function isValidProxyEndpointInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || hasDisallowedControlOrSpace(trimmed)) return false;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (!ALLOWED_PROXY_SCHEMES.has(parsed.protocol.toLowerCase())) return false;
  if (!parsed.hostname || parsed.search || parsed.hash) return false;
  if (parsed.pathname && parsed.pathname !== '/') return false;
  if (!hasScheme && !parsed.port) return false;
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  }
  return true;
}

/** Validates a PAC script URL (strictly http:// or https://). */
export function isValidProxyPacUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasDisallowedControlOrSpace(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
}

const optionalProxyEndpointSchema = z
  .string()
  .trim()
  .max(512)
  .transform((v) => (v.length > 0 ? v : undefined))
  .optional();

const optionalProxyPacUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .transform((v) => (v.length > 0 ? v : undefined))
  .optional();

/**
 * App-wide network proxy config (persisted as the `research-net.yaml` sidecar in
 * configIpc, backward-compatible with legacy `system`/`custom`/`off` configs).
 *
 * Plaintext `proxyPassword` is write-only on save/test payloads and is NEVER
 * persisted in plaintext or echoed back in `ResearchNetConfigView`.
 */
export const researchNetConfigSchema = z
  .object({
    proxyMode: researchProxyModeSchema.default('system'),
    proxyProtocolMode: researchProxyProtocolModeSchema.optional(),
    proxyUrl: optionalProxyEndpointSchema,
    proxyHttpUrl: optionalProxyEndpointSchema,
    proxyHttpsUrl: optionalProxyEndpointSchema,
    proxySocksUrl: optionalProxyEndpointSchema,
    proxyPacUrl: optionalProxyPacUrlSchema,
    proxyBypass: z
      .string()
      .trim()
      .max(2048)
      .refine((v) => !/[\0\r\n]/.test(v), { message: 'proxyBypass 不能包含控制字符' })
      .transform((v) => (v.length > 0 ? v : undefined))
      .optional(),
    proxyUsername: z
      .string()
      .trim()
      .max(256)
      .refine((v) => !/[\0\r\n]/.test(v), { message: 'proxyUsername 不能包含控制字符' })
      .optional(),
    proxyPassword: z
      .string()
      .max(1024)
      .refine((v) => !/[\0\r\n]/.test(v), { message: 'proxyPassword 不能包含控制字符' })
      .optional(),
    clearProxyPassword: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    const endpointFields: ReadonlyArray<
      readonly ['proxyUrl' | 'proxyHttpUrl' | 'proxyHttpsUrl' | 'proxySocksUrl', string | undefined]
    > = [
      ['proxyUrl', v.proxyUrl],
      ['proxyHttpUrl', v.proxyHttpUrl],
      ['proxyHttpsUrl', v.proxyHttpsUrl],
      ['proxySocksUrl', v.proxySocksUrl],
    ];
    for (const [field, value] of endpointFields) {
      if (value !== undefined && !isValidProxyEndpointInput(value)) {
        ctx.addIssue({
          code: 'custom',
          message: `${field} 格式无效，仅支持 http/https/socks4/socks4a/socks5/socks5h 代理地址`,
          path: [field],
        });
      }
    }
    if (v.proxyPacUrl !== undefined && !isValidProxyPacUrl(v.proxyPacUrl)) {
      ctx.addIssue({
        code: 'custom',
        message: 'PAC 脚本地址仅支持 http:// 或 https:// 协议',
        path: ['proxyPacUrl'],
      });
    }
    if (v.proxyMode === 'custom') {
      const protocolMode = v.proxyProtocolMode ?? 'unified';
      if (protocolMode === 'per_protocol') {
        if (!v.proxyHttpUrl && !v.proxyHttpsUrl && !v.proxySocksUrl) {
          ctx.addIssue({
            code: 'custom',
            message: '按协议分设代理模式至少需配置一项 HTTP / HTTPS / SOCKS 代理地址',
            path: ['proxyHttpUrl'],
          });
        }
      } else if (!v.proxyUrl) {
        ctx.addIssue({
          code: 'custom',
          message: 'custom 代理模式必须配置 proxyUrl',
          path: ['proxyUrl'],
        });
      }
    }
    if (v.proxyMode === 'pac' && !v.proxyPacUrl) {
      ctx.addIssue({
        code: 'custom',
        message: 'pac 代理模式必须配置有效的 proxyPacUrl',
        path: ['proxyPacUrl'],
      });
    }
  });

export type ResearchNetConfig = z.infer<typeof researchNetConfigSchema>;

/**
 * Redacted view DTO for `research:load-config` (`net` field).
 * Strictly zero plaintext secrets: never includes `proxyPassword` or URLs with embedded `user:pass@`.
 */
export interface ResearchNetConfigView {
  proxyMode: ResearchProxyMode;
  proxyProtocolMode?: ResearchProxyProtocolMode;
  proxyUrl?: string;
  proxyHttpUrl?: string;
  proxyHttpsUrl?: string;
  proxySocksUrl?: string;
  proxyPacUrl?: string;
  proxyBypass?: string;
  proxyUsername?: string;
  hasProxyPassword?: boolean;
  detectedSystemProxy?: string | null;
}

/** Whitelisted public connectivity check targets (prevents SSRF probing via `research:test-proxy`). */
export const PROXY_TEST_TARGETS = [
  'https://www.gstatic.com/generate_204',
  'https://connectivitycheck.gstatic.com/generate_204',
  'https://cp.cloudflare.com/generate_204',
  'https://www.cloudflare.com/cdn-cgi/trace',
  'https://api.github.com',
] as const;
export type ProxyTestTarget = (typeof PROXY_TEST_TARGETS)[number];
export const DEFAULT_PROXY_TEST_TARGET: ProxyTestTarget = PROXY_TEST_TARGETS[0];

/** Strict input schema for `research:test-proxy` (draft proxy config + whitelisted public target). */
export const researchProxyTestInputSchema = z.strictObject({
  net: researchNetConfigSchema,
  targetUrl: z.enum(PROXY_TEST_TARGETS).optional(),
});
export type ResearchProxyTestInput = z.infer<typeof researchProxyTestInputSchema>;

/** Connectivity probe result returned by `research:test-proxy` (zero secrets). */
export interface ResearchProxyTestResult {
  ok: boolean;
  latencyMs: number;
  resolvedProxy?: string | null;
  statusCode?: number;
  errorCode?: string;
  errorMessage?: string;
}

/** Fresh-install default: follow the system proxy (zero-config network). */
export const DEFAULT_RESEARCH_NET_CONFIG: ResearchNetConfig = { proxyMode: 'system' };
