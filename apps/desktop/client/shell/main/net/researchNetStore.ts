import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_RESEARCH_NET_CONFIG,
  parseFlatYaml,
  researchNetConfigSchema,
  stringifyFlatYaml,
  type FlatConfigValue,
  type ResearchNetConfig,
  type ResearchNetConfigView,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { getLogger } from '../logger';
import { assertNoSecretLeakInDto, sessionEphemeralSecrets } from '../security/strictSecretVault';
import {
  APP_PROXY_EPHEMERAL_NAMESPACE,
  APP_PROXY_PASSWORD_EPHEMERAL_KEY,
  applyAppProxy,
  decryptStoredProxyPassword,
  encryptProxyPasswordForVault,
  getActiveSocks5BridgeUrl,
  getLastDetectedSystemProxy,
  hasStoredProxyPassword,
  refreshDetectedSystemProxy,
} from './appProxyManager';
import {
  buildChromiumProxyBypassRules,
  clearProxyEnvVars,
  extractAndSanitizeProxyConfig,
  formatProxyUrlForChildProcess,
  resolveProxyEndpointForTarget,
} from './proxyRules';

function getResearchNetPath(modelDir: string): string {
  return path.join(modelDir, 'research-net.yaml');
}

function readRawResearchNetYaml(modelDir: string): Record<string, FlatConfigValue> | null {
  try {
    const p = getResearchNetPath(modelDir);
    if (!existsSync(p)) return null;
    return parseFlatYaml(readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

function parseResearchNetFromRaw(raw: Record<string, FlatConfigValue> | null): ResearchNetConfig {
  if (!raw) return { ...DEFAULT_RESEARCH_NET_CONFIG };
  const asNonEmpty = (value: FlatConfigValue | undefined): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const parsed = researchNetConfigSchema.safeParse({
    proxyMode: raw.proxyMode ?? DEFAULT_RESEARCH_NET_CONFIG.proxyMode,
    proxyProtocolMode: asNonEmpty(raw.proxyProtocolMode),
    proxyUrl: asNonEmpty(raw.proxyUrl),
    proxyHttpUrl: asNonEmpty(raw.proxyHttpUrl),
    proxyHttpsUrl: asNonEmpty(raw.proxyHttpsUrl),
    proxySocksUrl: asNonEmpty(raw.proxySocksUrl),
    proxyPacUrl: asNonEmpty(raw.proxyPacUrl),
    proxyBypass: asNonEmpty(raw.proxyBypass),
    proxyUsername: asNonEmpty(raw.proxyUsername),
  });
  if (!parsed.success) return { ...DEFAULT_RESEARCH_NET_CONFIG };
  return extractAndSanitizeProxyConfig(parsed.data).sanitizedConfig;
}

export function readResearchNetConfigAt(modelDir: string): ResearchNetConfig {
  return parseResearchNetFromRaw(readRawResearchNetYaml(modelDir));
}

export function readResearchNetConfigForViewAt(modelDir: string): ResearchNetConfigView {
  const raw = readRawResearchNetYaml(modelDir);
  const config = parseResearchNetFromRaw(raw);
  const encrypted =
    typeof raw?.proxyPasswordEncrypted === 'string' ? raw.proxyPasswordEncrypted : undefined;
  const view: ResearchNetConfigView = {
    proxyMode: config.proxyMode,
    ...(config.proxyProtocolMode ? { proxyProtocolMode: config.proxyProtocolMode } : {}),
    ...(config.proxyUrl ? { proxyUrl: config.proxyUrl } : {}),
    ...(config.proxyHttpUrl ? { proxyHttpUrl: config.proxyHttpUrl } : {}),
    ...(config.proxyHttpsUrl ? { proxyHttpsUrl: config.proxyHttpsUrl } : {}),
    ...(config.proxySocksUrl ? { proxySocksUrl: config.proxySocksUrl } : {}),
    ...(config.proxyPacUrl ? { proxyPacUrl: config.proxyPacUrl } : {}),
    ...(config.proxyBypass ? { proxyBypass: config.proxyBypass } : {}),
    ...(config.proxyUsername ? { proxyUsername: config.proxyUsername } : {}),
    hasProxyPassword: hasStoredProxyPassword(encrypted),
    detectedSystemProxy: getLastDetectedSystemProxy(),
  };
  assertNoSecretLeakInDto(view);
  void refreshDetectedSystemProxy().catch(() => null);
  return view;
}

export function readStoredProxyPasswordAt(modelDir: string): string | undefined {
  const raw = readRawResearchNetYaml(modelDir);
  const encrypted =
    typeof raw?.proxyPasswordEncrypted === 'string' ? raw.proxyPasswordEncrypted : undefined;
  try {
    return decryptStoredProxyPassword(encrypted);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'readStoredProxyPasswordInternal: failed to decrypt stored proxy password',
    );
    return undefined;
  }
}

export function applyResearchProxyAt(
  modelDir: string,
  config: ResearchNetConfig,
  password?: string,
): void {
  const resolvedPassword = password !== undefined ? password : readStoredProxyPasswordAt(modelDir);
  void applyAppProxy(config, { password: resolvedPassword }).catch((err) => {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), mode: config.proxyMode },
      'applyResearchProxy: applyAppProxy failed — network keeps previous proxy state',
    );
  });
}

export function writeResearchNetConfigAt(modelDir: string, config: ResearchNetConfig): void {
  const parsed = researchNetConfigSchema.parse(config);
  const { sanitizedConfig, extractedPassword } = extractAndSanitizeProxyConfig(parsed);

  const existingRaw = readRawResearchNetYaml(modelDir);
  const existingEncrypted =
    typeof existingRaw?.proxyPasswordEncrypted === 'string' &&
    existingRaw.proxyPasswordEncrypted.trim()
      ? existingRaw.proxyPasswordEncrypted.trim()
      : undefined;

  const incomingPassword =
    parsed.proxyPassword && parsed.proxyPassword.length > 0
      ? parsed.proxyPassword
      : extractedPassword;

  let nextEncrypted = existingEncrypted;
  let effectivePlaintextPassword: string | undefined;

  if (parsed.clearProxyPassword === true) {
    nextEncrypted = undefined;
    effectivePlaintextPassword = undefined;
    sessionEphemeralSecrets.delete(APP_PROXY_EPHEMERAL_NAMESPACE, APP_PROXY_PASSWORD_EPHEMERAL_KEY);
  } else if (incomingPassword && incomingPassword.length > 0) {
    nextEncrypted = encryptProxyPasswordForVault(incomingPassword);
    effectivePlaintextPassword = incomingPassword;
    sessionEphemeralSecrets.delete(APP_PROXY_EPHEMERAL_NAMESPACE, APP_PROXY_PASSWORD_EPHEMERAL_KEY);
  } else if (existingEncrypted) {
    effectivePlaintextPassword = readStoredProxyPasswordAt(modelDir);
  }

  const p = getResearchNetPath(modelDir);
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null> = {
    proxyMode: sanitizedConfig.proxyMode,
  };
  if (sanitizedConfig.proxyProtocolMode) flat.proxyProtocolMode = sanitizedConfig.proxyProtocolMode;
  if (sanitizedConfig.proxyUrl) flat.proxyUrl = sanitizedConfig.proxyUrl;
  if (sanitizedConfig.proxyHttpUrl) flat.proxyHttpUrl = sanitizedConfig.proxyHttpUrl;
  if (sanitizedConfig.proxyHttpsUrl) flat.proxyHttpsUrl = sanitizedConfig.proxyHttpsUrl;
  if (sanitizedConfig.proxySocksUrl) flat.proxySocksUrl = sanitizedConfig.proxySocksUrl;
  if (sanitizedConfig.proxyPacUrl) flat.proxyPacUrl = sanitizedConfig.proxyPacUrl;
  if (sanitizedConfig.proxyBypass) flat.proxyBypass = sanitizedConfig.proxyBypass;
  if (sanitizedConfig.proxyUsername) flat.proxyUsername = sanitizedConfig.proxyUsername;
  if (nextEncrypted) flat.proxyPasswordEncrypted = nextEncrypted;

  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
  applyResearchProxyAt(modelDir, sanitizedConfig, effectivePlaintextPassword);
}

/**
 * Applies app-wide proxy configuration to a child CLI tool environment (e.g. `yt-dlp`).
 * Returns `true` when handled authoritatively (`off` or `custom`), `false` to fall back to OS/system proxy.
 */
export function applyAppProxyToChildEnv(
  env: NodeJS.ProcessEnv,
  targetUrl: string | undefined,
  deps: {
    readonly readAppProxyConfig?: () => ResearchNetConfig | undefined;
    readonly readAppProxyPassword?: () => string | undefined;
    readonly getSocks5BridgeUrl?: (sanitizedUpstreamUrl: string) => string | undefined;
  } = {},
): boolean {
  let appConfig: ResearchNetConfig | undefined;
  try {
    appConfig = deps.readAppProxyConfig?.();
  } catch {
    appConfig = undefined;
  }
  if (!appConfig) return false;
  if (appConfig.proxyMode === 'off') {
    clearProxyEnvVars(env);
    return true;
  }
  if (appConfig.proxyMode === 'custom') {
    const effectiveTarget =
      targetUrl && /^https?:\/\//i.test(targetUrl) ? targetUrl : 'https://example.com/';
    const resolved = resolveProxyEndpointForTarget(appConfig, effectiveTarget);
    clearProxyEnvVars(env);
    if (resolved.mode === 'proxy' && resolved.endpoint) {
      const bridgeLookup = deps.getSocks5BridgeUrl ?? getActiveSocks5BridgeUrl;
      const childProxyUrl = formatProxyUrlForChildProcess(resolved.endpoint, {
        username: appConfig.proxyUsername,
        password: deps.readAppProxyPassword?.(),
        socks5BridgeLocalUrl: bridgeLookup(resolved.endpoint.sanitizedUrl),
      });
      env.HTTP_PROXY = childProxyUrl;
      env.HTTPS_PROXY = childProxyUrl;
      env.ALL_PROXY = childProxyUrl;
      env.NO_PROXY = buildChromiumProxyBypassRules(appConfig.proxyBypass);
    }
    return true;
  }
  return false;
}
