import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseFlatYaml,
  stringifyFlatYaml,
  type ApiKeyEntry,
  type FlatConfigValue,
  type ModelCapability,
  type ModelProtocol,
} from '@closure/shared-contracts';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  StrictSecretVaultError,
  assertNoSecretLeakInDto,
  decryptSecret,
  encryptSecret,
  isStrongOsEncryptionAvailable,
  readVaultFileSync,
  sessionEphemeralSecrets,
  writeVaultFileSync,
} from '@closure/shell-core/security/strictSecretVault';

const STUDIO_PROXY_EPHEMERAL_NAMESPACE = 'studio-proxy';
const STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY = 'password';
const MODEL_KEY_EPHEMERAL_NAMESPACE = 'model-key';
const LEGACY_ORISON_DIR_NAME = '.orison';

export function resolveStudioModelDir(): string {
  if (process.env.CLOSURE_APP_DATA_DIR && process.env.CLOSURE_APP_DATA_DIR.trim()) {
    return path.join(process.env.CLOSURE_APP_DATA_DIR.trim(), 'model');
  }
  return path.join(resolveClosureConfigDir(), 'model');
}

export function readStudioModelKeysFromDisk(): ApiKeyEntry[] {
  try {
    const keysDir = path.join(resolveStudioModelDir(), 'keys');
    if (!fs.existsSync(keysDir)) return [];
    const files = fs.readdirSync(keysDir).filter((f) => f.endsWith('.yaml'));
    const keys: ApiKeyEntry[] = [];
    for (const file of files) {
      try {
        const content = readVaultFileSync(path.join(keysDir, file));
        if (content === null) continue;
        const raw = parseFlatYaml(content);
        const id = typeof raw.id === 'string' && raw.id ? raw.id : path.basename(file, '.yaml');
        const name = typeof raw.name === 'string' ? raw.name : id;
        const protocol = (
          typeof raw.protocol === 'string' ? raw.protocol : 'openai-compatible'
        ) as ModelProtocol;
        const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl : '';
        const diskApiKey =
          typeof raw.apiKey === 'string' && raw.apiKey
            ? decryptSecret(raw.apiKey, { allowLegacyPlaintextRead: true })
            : '';
        const apiKey =
          diskApiKey || sessionEphemeralSecrets.get(MODEL_KEY_EPHEMERAL_NAMESPACE, id) || '';
        const cliExecutable = typeof raw.cliExecutable === 'string' ? raw.cliExecutable : undefined;

        const modelIndices = new Set<number>();
        for (const k of Object.keys(raw)) {
          const m = /^models\.(\d+)\./.exec(k);
          if (m) modelIndices.add(Number(m[1]));
        }
        const sortedIndices = [...modelIndices].sort((a, b) => a - b);
        const models: ApiKeyEntry['models'] = [];
        for (const idx of sortedIndices) {
          const mId = raw[`models.${idx}.id`];
          if (typeof mId !== 'string' || !mId) continue;
          const mAlias =
            typeof raw[`models.${idx}.alias`] === 'string'
              ? (raw[`models.${idx}.alias`] as string)
              : mId;
          const mCap = (
            typeof raw[`models.${idx}.capability`] === 'string'
              ? raw[`models.${idx}.capability`]
              : 'text'
          ) as ModelCapability;
          const mEnabled =
            typeof raw[`models.${idx}.enabled`] === 'boolean'
              ? (raw[`models.${idx}.enabled`] as boolean)
              : true;
          const mImageApi =
            raw[`models.${idx}.imageApi`] === 'novelai' ? ('novelai' as const) : undefined;
          models.push({
            id: mId,
            alias: mAlias,
            capability: mCap,
            enabled: mEnabled,
            ...(mImageApi ? { imageApi: mImageApi } : {}),
          });
        }
        keys.push({
          id,
          name,
          protocol,
          baseUrl,
          apiKey,
          ...(cliExecutable ? { cliExecutable } : {}),
          models,
        });
      } catch {
        // Ignore malformed or unreadable single key file
      }
    }
    return keys;
  } catch {
    return [];
  }
}

export interface StudioGenerationPreferences {
  blankModel: string;
  continuous: boolean;
  agentMode: 'confirm' | 'auto' | 'off';
  limitEnabled: boolean;
  dailyLimit: number;
  dailyImageLimit: number;
  aiModelRef: { keyId: string; modelId: string } | null;
}

export interface StudioBlurPreferences {
  blurMode: 'off' | 'on' | 'keyword';
  mode: 'off' | 'on' | 'keyword';
  words: string[];
  keywords: string[];
}

export interface StudioAppearancePreferences {
  themeMode: 'auto' | 'light' | 'dark';
  primaryColor: string;
  accentColor: string;
  motion: 'full' | 'reduced' | 'off';
  motionLevel: 'full' | 'reduced' | 'off';
  monoFont: string;
  proseFont: string;
}

/** Public projection DTO for renderer / `closure-studio://local` iframe (NEVER includes password or ciphertext). */
export interface StudioNetworkSettingsDto {
  mode: 'system' | 'direct' | 'custom';
  proxyMode: 'system' | 'direct' | 'custom';
  host: string;
  port: string;
  proxyUrl: string;
  username: string;
  proxyUsername: string;
  hasProxyAuth: boolean;
  encryptionAvailable: boolean;
}

/** Internal persisted network preferences — secrets live strictly in `encryptedPassword` (StrictSecretVault). */
export interface StudioNetworkPreferences extends StudioNetworkSettingsDto {
  encryptedPassword?: string;
}

export interface VerifiedNovelAiSubscription {
  active: boolean;
  tier?: number;
  tierName: string;
  isOpus: boolean;
  trainingStepsLeft: number;
  purchasedTrainingSteps: number;
  totalAnlas: number;
  fixedAnlas: number;
  usage?: { percent: number };
  /** ISO-8601 timestamp from a live `/user/subscription` query. Unverified snapshots are discarded. */
  verifiedAt: string;
}

export interface StudioAccountPreferences {
  hasToken: boolean;
  officialToken: boolean;
  mode: 'official' | 'relay';
  connectionMode: 'official' | 'relay';
  baseUrl: string;
  tokenPreview: string;
  subscription: VerifiedNovelAiSubscription | null;
  subscriptionLabel: string | null;
  balance: number;
  opusFree: boolean;
  relay: {
    baseUrl: string;
    hasKey: boolean;
    enabled: boolean;
  };
  encryptionAvailable: boolean;
}

export interface StudioUsageHistoryEntry {
  date: string;
  images: number;
  anlas: number;
  totalCount: number;
  freeCount: number;
  paidCount: number;
  anlasSpent: number;
}

export interface StudioUsagePreferences {
  todayImages: number;
  todayAnlas: number;
  weekImages: number;
  monthImages: number;
  history: StudioUsageHistoryEntry[];
}

export interface StudioPreferencesData {
  generation: StudioGenerationPreferences;
  blur: StudioBlurPreferences;
  appearance: StudioAppearancePreferences;
  network: StudioNetworkPreferences;
  account: StudioAccountPreferences;
  usage: StudioUsagePreferences;
  trashAutoCleanup: boolean;
  trashRetentionDays: number;
  trashMaxCount: number;
}

const NOVELAI_DEFAULT_BASE_URL = 'https://image.novelai.net';
const NOVELAI_MODELS: ReadonlyArray<{ id: string; alias: string }> = [
  { id: 'nai-diffusion-5-full', alias: 'NovelAI Diffusion V5 Full' },
  { id: 'nai-diffusion-5-curated', alias: 'NovelAI Diffusion V5 Curated' },
  { id: 'nai-diffusion-4-5-full', alias: 'NovelAI Diffusion V4.5 Full' },
  { id: 'nai-diffusion-4-5-curated', alias: 'NovelAI Diffusion V4.5 Curated' },
  { id: 'nai-diffusion-4-full', alias: 'NovelAI Diffusion V4 Full' },
  { id: 'nai-diffusion-4-curated-preview', alias: 'NovelAI Diffusion V4 Curated' },
];
const DEPRECATED_NOVELAI_MODEL_IDS = new Set(['nai-diffusion-3', 'nai-diffusion-furry-3']);

function isVerifiedSubscription(value: unknown): value is VerifiedNovelAiSubscription {
  if (!value || typeof value !== 'object') return false;
  const sub = value as Record<string, unknown>;
  return (
    typeof sub.verifiedAt === 'string' &&
    sub.verifiedAt.trim().length > 0 &&
    typeof sub.active === 'boolean' &&
    typeof sub.tierName === 'string' &&
    typeof sub.isOpus === 'boolean' &&
    typeof sub.totalAnlas === 'number' &&
    Number.isFinite(sub.totalAnlas) &&
    sub.totalAnlas >= 0
  );
}

function createDefaultPreferences(): StudioPreferencesData {
  const encryptionAvailable = isStrongOsEncryptionAvailable();
  return {
    generation: {
      blankModel: 'nai-diffusion-5-full',
      continuous: false,
      agentMode: 'confirm',
      limitEnabled: true,
      dailyLimit: 500,
      dailyImageLimit: 50,
      aiModelRef: null,
    },
    blur: {
      blurMode: 'off',
      mode: 'off',
      words: ['nsfw', 'explicit', 'nude'],
      keywords: ['nsfw', 'explicit', 'nude'],
    },
    appearance: {
      themeMode: 'auto',
      primaryColor: 'rose',
      accentColor: 'rose',
      motion: 'full',
      motionLevel: 'full',
      monoFont: '',
      proseFont: '',
    },
    network: {
      mode: 'system',
      proxyMode: 'system',
      host: '',
      port: '',
      proxyUrl: '',
      username: '',
      proxyUsername: '',
      hasProxyAuth: false,
      encryptionAvailable,
    },
    account: {
      hasToken: false,
      officialToken: false,
      mode: 'official',
      connectionMode: 'official',
      baseUrl: NOVELAI_DEFAULT_BASE_URL,
      tokenPreview: '',
      subscription: null,
      subscriptionLabel: null,
      balance: 0,
      opusFree: false,
      relay: {
        baseUrl: '',
        hasKey: false,
        enabled: false,
      },
      encryptionAvailable,
    },
    usage: {
      todayImages: 0,
      todayAnlas: 0,
      weekImages: 0,
      monthImages: 0,
      history: [],
    },
    trashAutoCleanup: true,
    trashRetentionDays: 30,
    trashMaxCount: 200,
  };
}

let memoryPrefs: StudioPreferencesData | null = null;
let lastPrefsModelDir: string | null = null;
let legacyOrisonScrubAttempted = false;

export function resetStudioPreferencesCacheForTest(): void {
  memoryPrefs = null;
  lastPrefsModelDir = null;
  legacyOrisonScrubAttempted = false;
  sessionEphemeralSecrets.clearNamespace(STUDIO_PROXY_EPHEMERAL_NAMESPACE);
}

function getPreferencesFilePath(): string | null {
  try {
    const modelDir = resolveStudioModelDir();
    if (lastPrefsModelDir !== modelDir) {
      lastPrefsModelDir = modelDir;
      memoryPrefs = null;
    }
    return path.join(path.dirname(modelDir), 'studio-preferences.json');
  } catch {
    return null;
  }
}

function getLegacyOrisonPreferencesFilePath(): string | null {
  if (process.env.CLOSURE_APP_DATA_DIR && process.env.CLOSURE_APP_DATA_DIR.trim()) {
    // Isolated profile / test environment — never touch real ~/.orison.
    return null;
  }
  try {
    const legacyPath = path.join(os.homedir(), LEGACY_ORISON_DIR_NAME, 'studio-preferences.json');
    const currentPath = getPreferencesFilePath();
    const norm = (p: string) =>
      process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    if (currentPath && norm(legacyPath) === norm(currentPath)) return null;
    return legacyPath;
  } catch {
    return null;
  }
}

function maskToken(token: string): string {
  const t = token.trim();
  if (!t) return '';
  if (t.length <= 8) return `${t.slice(0, 2)}***${t.slice(-2)}`;
  return `${t.slice(0, 4)}••••${t.slice(-4)}`;
}

function sanitizePersistedPreferencesForDisk(prefs: StudioPreferencesData): StudioPreferencesData {
  const network: StudioNetworkPreferences = {
    mode: prefs.network.mode,
    proxyMode: prefs.network.proxyMode,
    host: prefs.network.host,
    port: prefs.network.port,
    proxyUrl: prefs.network.proxyUrl,
    username: prefs.network.username,
    proxyUsername: prefs.network.proxyUsername,
    hasProxyAuth: Boolean(
      prefs.network.username ||
        prefs.network.encryptedPassword ||
        sessionEphemeralSecrets.has(
          STUDIO_PROXY_EPHEMERAL_NAMESPACE,
          STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
        ),
    ),
    encryptionAvailable: isStrongOsEncryptionAvailable(),
    ...(prefs.network.encryptedPassword
      ? { encryptedPassword: prefs.network.encryptedPassword }
      : {}),
  };

  const verifiedSub = isVerifiedSubscription(prefs.account.subscription)
    ? prefs.account.subscription
    : null;

  const account: StudioAccountPreferences = {
    hasToken: prefs.account.hasToken,
    officialToken: prefs.account.officialToken,
    mode: prefs.account.mode,
    connectionMode: prefs.account.connectionMode,
    baseUrl: prefs.account.baseUrl,
    tokenPreview: prefs.account.tokenPreview,
    subscription: verifiedSub,
    subscriptionLabel: verifiedSub ? verifiedSub.tierName : null,
    balance: verifiedSub ? verifiedSub.totalAnlas : 0,
    opusFree: verifiedSub ? verifiedSub.isOpus : false,
    relay: {
      baseUrl: prefs.account.relay.baseUrl,
      hasKey: prefs.account.relay.hasKey,
      enabled: prefs.account.relay.enabled,
    },
    encryptionAvailable: isStrongOsEncryptionAvailable(),
  };

  return {
    generation: { ...prefs.generation },
    blur: {
      blurMode: prefs.blur.blurMode,
      mode: prefs.blur.mode,
      words: [...prefs.blur.words],
      keywords: [...prefs.blur.keywords],
    },
    appearance: { ...prefs.appearance },
    network,
    account,
    usage: {
      ...prefs.usage,
      history: [...prefs.usage.history],
    },
    trashAutoCleanup: prefs.trashAutoCleanup,
    trashRetentionDays: prefs.trashRetentionDays,
    trashMaxCount: prefs.trashMaxCount,
  };
}

/**
 * Scrub legacy plaintext fields (`account.rawToken`, `account.relay.rawKey`,
 * `network.password`, `network.proxyPassword`) and unverified fabricated Opus
 * balances from a `studio-preferences.json` file in-place via StrictSecretVault.
 *
 * If OS keyring encryption is available, any non-empty legacy proxy password is
 * transparently re-encrypted into `network.encryptedPassword`, and any legacy
 * NovelAI token is migrated into Closure's encrypted model key store if absent.
 * If OS keyring encryption is unavailable, plaintext is STILL stripped from disk
 * and held only in process RAM for the current session.
 */
export function migrateAndScrubLegacyStudioPreferencesFile(filePath: string): {
  scrubbed: boolean;
  migratedFields: string[];
} {
  const content = readVaultFileSync(filePath);
  if (content === null) {
    return { scrubbed: false, migratedFields: [] };
  }

  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { scrubbed: false, migratedFields: [] };
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return { scrubbed: false, migratedFields: [] };
  }

  const migratedFields: string[] = [];

  // 1. Scrub legacy account.rawToken & account.relay.rawKey
  if (raw.account && typeof raw.account === 'object' && !Array.isArray(raw.account)) {
    const account = raw.account as Record<string, unknown>;
    const legacyToken = typeof account.rawToken === 'string' ? account.rawToken.trim() : '';
    if ('rawToken' in account) {
      delete account.rawToken;
      migratedFields.push('account.rawToken');
    }

    let legacyRelayKey = '';
    let legacyRelayBaseUrl = '';
    if (account.relay && typeof account.relay === 'object' && !Array.isArray(account.relay)) {
      const relay = account.relay as Record<string, unknown>;
      legacyRelayKey = typeof relay.rawKey === 'string' ? relay.rawKey.trim() : '';
      legacyRelayBaseUrl = typeof relay.baseUrl === 'string' ? relay.baseUrl.trim() : '';
      if ('rawKey' in relay) {
        delete relay.rawKey;
        migratedFields.push('account.relay.rawKey');
      }
    }

    const tokenToMigrate = legacyToken || legacyRelayKey;
    if (tokenToMigrate) {
      const existingCred = readNovelAiCredentialFromMainVault();
      if (!existingCred?.apiKey) {
        const baseUrl =
          (typeof account.baseUrl === 'string' && account.baseUrl.trim()) ||
          legacyRelayBaseUrl ||
          NOVELAI_DEFAULT_BASE_URL;
        if (isStrongOsEncryptionAvailable()) {
          try {
            syncNovelAiToClosureModelConfig({ token: tokenToMigrate, baseUrl });
          } catch {
            sessionEphemeralSecrets.set(
              MODEL_KEY_EPHEMERAL_NAMESPACE,
              'key-novelai-studio',
              tokenToMigrate,
            );
          }
        } else {
          sessionEphemeralSecrets.set(
            MODEL_KEY_EPHEMERAL_NAMESPACE,
            'key-novelai-studio',
            tokenToMigrate,
          );
        }
      }
    }

    // Also scrub unverified fabricated Opus 10,000 subscription snapshots
    if (account.subscription && !isVerifiedSubscription(account.subscription)) {
      account.subscription = null;
      account.subscriptionLabel = null;
      account.balance = 0;
      account.opusFree = false;
      migratedFields.push('account.unverifiedSubscription');
    }
  }

  // 2. Scrub legacy network.password / network.proxyPassword
  if (raw.network && typeof raw.network === 'object' && !Array.isArray(raw.network)) {
    const network = raw.network as Record<string, unknown>;
    const legacyPassword =
      typeof network.password === 'string' && network.password.length > 0
        ? network.password
        : typeof network.proxyPassword === 'string' && network.proxyPassword.length > 0
          ? network.proxyPassword
          : '';
    if ('password' in network) {
      delete network.password;
      migratedFields.push('network.password');
    }
    if ('proxyPassword' in network) {
      delete network.proxyPassword;
      migratedFields.push('network.proxyPassword');
    }

    if (
      legacyPassword &&
      !(typeof network.encryptedPassword === 'string' && network.encryptedPassword)
    ) {
      if (isStrongOsEncryptionAvailable()) {
        try {
          network.encryptedPassword = encryptSecret(legacyPassword);
          network.hasProxyAuth = true;
        } catch {
          sessionEphemeralSecrets.set(
            STUDIO_PROXY_EPHEMERAL_NAMESPACE,
            STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
            legacyPassword,
          );
          network.hasProxyAuth = true;
        }
      } else {
        sessionEphemeralSecrets.set(
          STUDIO_PROXY_EPHEMERAL_NAMESPACE,
          STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
          legacyPassword,
        );
        network.hasProxyAuth = true;
      }
    }
  }

  if (migratedFields.length > 0) {
    writeVaultFileSync(filePath, JSON.stringify(raw, null, 2));
    return { scrubbed: true, migratedFields };
  }
  return { scrubbed: false, migratedFields: [] };
}

/**
 * Startup migration hook: scrubs both the active `studio-preferences.json` and
 * any historical `~/.orison/studio-preferences.json` plaintext credential residue.
 */
export function scrubLegacyStudioPreferencesOnStartup(): {
  scrubbedFiles: string[];
  migratedFields: string[];
} {
  const scrubbedFiles: string[] = [];
  const migratedFields: string[] = [];
  const candidates = [getPreferencesFilePath(), getLegacyOrisonPreferencesFilePath()].filter(
    (p): p is string => Boolean(p),
  );
  for (const filePath of candidates) {
    try {
      const result = migrateAndScrubLegacyStudioPreferencesFile(filePath);
      if (result.scrubbed) {
        scrubbedFiles.push(filePath);
        migratedFields.push(...result.migratedFields);
      }
    } catch {
      // Never block startup on an unreadable legacy file
    }
  }
  return { scrubbedFiles, migratedFields };
}

function loadPreferencesFromDisk(): StudioPreferencesData {
  const file = getPreferencesFilePath();
  if (!legacyOrisonScrubAttempted) {
    legacyOrisonScrubAttempted = true;
    const legacyPath = getLegacyOrisonPreferencesFilePath();
    if (legacyPath) {
      try {
        migrateAndScrubLegacyStudioPreferencesFile(legacyPath);
      } catch {
        // Best-effort legacy scrub
      }
    }
  }

  if (memoryPrefs) return memoryPrefs;
  const defaults = createDefaultPreferences();
  if (file) {
    try {
      migrateAndScrubLegacyStudioPreferencesFile(file);
    } catch {
      // Fall through to read
    }
    try {
      const text = readVaultFileSync(file);
      if (text !== null) {
        const raw = JSON.parse(text) as Record<string, unknown>;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          if (raw.generation && typeof raw.generation === 'object') {
            defaults.generation = {
              ...defaults.generation,
              ...(raw.generation as Partial<StudioGenerationPreferences>),
            };
            if (DEPRECATED_NOVELAI_MODEL_IDS.has(defaults.generation.blankModel)) {
              defaults.generation.blankModel = 'nai-diffusion-5-full';
            }
          }
          if (raw.blur && typeof raw.blur === 'object') {
            const blur = raw.blur as Partial<StudioBlurPreferences>;
            const words = Array.isArray(blur.words)
              ? blur.words
              : Array.isArray(blur.keywords)
                ? blur.keywords
                : defaults.blur.words;
            const blurMode = blur.blurMode ?? blur.mode ?? defaults.blur.blurMode;
            defaults.blur = {
              blurMode,
              mode: blurMode,
              words: [...words],
              keywords: [...words],
            };
          }
          if (raw.appearance && typeof raw.appearance === 'object') {
            const app = raw.appearance as Partial<StudioAppearancePreferences>;
            const primaryColor = app.primaryColor || app.accentColor || 'rose';
            const motion = app.motion || app.motionLevel || 'full';
            defaults.appearance = {
              ...defaults.appearance,
              ...app,
              primaryColor,
              accentColor: primaryColor,
              motion,
              motionLevel: motion,
            };
          }
          if (raw.network && typeof raw.network === 'object') {
            const net = raw.network as Record<string, unknown>;
            const mode =
              net.mode === 'system' || net.mode === 'direct' || net.mode === 'custom'
                ? net.mode
                : net.proxyMode === 'system' ||
                    net.proxyMode === 'direct' ||
                    net.proxyMode === 'custom'
                  ? net.proxyMode
                  : 'system';
            const host = typeof net.host === 'string' ? net.host : '';
            const port = typeof net.port === 'string' ? net.port : '';
            const proxyUrl = typeof net.proxyUrl === 'string' ? net.proxyUrl : '';
            const username =
              typeof net.username === 'string'
                ? net.username
                : typeof net.proxyUsername === 'string'
                  ? net.proxyUsername
                  : '';
            const encryptedPassword =
              typeof net.encryptedPassword === 'string' && net.encryptedPassword.trim()
                ? net.encryptedPassword.trim()
                : undefined;
            defaults.network = {
              mode,
              proxyMode: mode,
              host,
              port,
              proxyUrl,
              username,
              proxyUsername: username,
              hasProxyAuth: Boolean(
                username ||
                  encryptedPassword ||
                  sessionEphemeralSecrets.has(
                    STUDIO_PROXY_EPHEMERAL_NAMESPACE,
                    STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
                  ),
              ),
              encryptionAvailable: isStrongOsEncryptionAvailable(),
              ...(encryptedPassword ? { encryptedPassword } : {}),
            };
          }
          if (raw.account && typeof raw.account === 'object') {
            const acc = raw.account as Record<string, unknown>;
            const relay =
              acc.relay && typeof acc.relay === 'object'
                ? (acc.relay as Record<string, unknown>)
                : {};
            const verifiedSub = isVerifiedSubscription(acc.subscription) ? acc.subscription : null;
            const mode =
              acc.mode === 'relay' || acc.connectionMode === 'relay' ? 'relay' : 'official';
            defaults.account = {
              hasToken: Boolean(acc.hasToken),
              officialToken: Boolean(acc.officialToken),
              mode,
              connectionMode: mode,
              baseUrl:
                typeof acc.baseUrl === 'string' && acc.baseUrl
                  ? acc.baseUrl
                  : NOVELAI_DEFAULT_BASE_URL,
              tokenPreview: typeof acc.tokenPreview === 'string' ? acc.tokenPreview : '',
              subscription: verifiedSub,
              subscriptionLabel: verifiedSub ? verifiedSub.tierName : null,
              balance: verifiedSub ? verifiedSub.totalAnlas : 0,
              opusFree: verifiedSub ? verifiedSub.isOpus : false,
              relay: {
                baseUrl: typeof relay.baseUrl === 'string' ? relay.baseUrl : '',
                hasKey: Boolean(relay.hasKey),
                enabled: Boolean(relay.enabled),
              },
              encryptionAvailable: isStrongOsEncryptionAvailable(),
            };
          }
          if (raw.usage && typeof raw.usage === 'object') {
            const usage = raw.usage as Partial<StudioUsagePreferences>;
            defaults.usage = {
              ...defaults.usage,
              ...usage,
              history: Array.isArray(usage.history) ? usage.history : [],
            };
          }
          if (typeof raw.trashAutoCleanup === 'boolean') {
            defaults.trashAutoCleanup = raw.trashAutoCleanup;
          }
          if (typeof raw.trashRetentionDays === 'number') {
            defaults.trashRetentionDays = raw.trashRetentionDays;
          }
          if (typeof raw.trashMaxCount === 'number') {
            defaults.trashMaxCount = raw.trashMaxCount;
          }
        }
      }
    } catch {
      // Ignore corrupt file and fall back to defaults
    }
  }
  memoryPrefs = defaults;
  return memoryPrefs;
}

function savePreferencesToDisk(prefs: StudioPreferencesData): void {
  const sanitized = sanitizePersistedPreferencesForDisk(prefs);
  memoryPrefs = sanitized;
  const file = getPreferencesFilePath();
  if (!file) return;
  try {
    writeVaultFileSync(file, JSON.stringify(sanitized, null, 2));
  } catch (err) {
    if (err instanceof StrictSecretVaultError && err.code === 'VAULT_SYMLINK_REJECTED') {
      throw err;
    }
    // Test / read-only environment fallback
  }
}

/**
 * Main-process-only helper: read the live NovelAI API key on demand from
 * Closure's encrypted model key store (or RAM-only ephemeral key).
 * Never caches raw key material inside `studio-preferences.json`.
 */
export function readNovelAiCredentialFromMainVault(): {
  apiKey: string;
  baseUrl: string;
  isRelay: boolean;
} | null {
  try {
    const keys = readStudioModelKeysFromDisk();
    const novelAiKey = keys.find(
      (k) =>
        k.name.trim().toLowerCase() === 'novelai' ||
        k.models.some((m) => m.imageApi === 'novelai' || m.id.startsWith('nai-diffusion')),
    );
    const ephemeral = sessionEphemeralSecrets.get(
      MODEL_KEY_EPHEMERAL_NAMESPACE,
      novelAiKey?.id || 'key-novelai-studio',
    );
    const apiKey = (novelAiKey?.apiKey || ephemeral || '').trim();
    if (!apiKey) return null;
    const baseUrl = (novelAiKey?.baseUrl || NOVELAI_DEFAULT_BASE_URL).trim();
    const isRelay = Boolean(baseUrl && !baseUrl.includes('novelai.net'));
    return { apiKey, baseUrl, isRelay };
  } catch {
    return null;
  }
}

/**
 * Main-process-only helper: decrypt stored Studio proxy password from
 * StrictSecretVault (or RAM-only ephemeral store). Never returned in IPC DTOs.
 */
export function resolveStudioProxyPasswordInternal(): string {
  const ephemeral = sessionEphemeralSecrets.get(
    STUDIO_PROXY_EPHEMERAL_NAMESPACE,
    STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
  );
  if (ephemeral) return ephemeral;
  const prefs = loadPreferencesFromDisk();
  if (!prefs.network.encryptedPassword) return '';
  return decryptSecret(prefs.network.encryptedPassword);
}

function collectKnownSecretsForDtoAssertion(
  extra: Array<string | null | undefined> = [],
): string[] {
  const secrets: string[] = [];
  for (const s of extra) {
    if (typeof s === 'string' && s.trim().length >= 4) secrets.push(s.trim());
  }
  const nai = readNovelAiCredentialFromMainVault();
  if (nai?.apiKey && nai.apiKey.length >= 4) secrets.push(nai.apiKey);
  const ephemeralProxy = sessionEphemeralSecrets.get(
    STUDIO_PROXY_EPHEMERAL_NAMESPACE,
    STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
  );
  if (ephemeralProxy && ephemeralProxy.length >= 4) secrets.push(ephemeralProxy);
  try {
    const prefs = memoryPrefs;
    if (prefs?.network.encryptedPassword) {
      secrets.push(prefs.network.encryptedPassword);
      if (isStrongOsEncryptionAvailable()) {
        const plain = decryptSecret(prefs.network.encryptedPassword);
        if (plain.length >= 4) secrets.push(plain);
      }
    }
  } catch {
    // Do not break DTO assertion if keyring is locked
  }
  return secrets;
}

/**
 * Project non-secret NovelAI metadata from Closure's encrypted ModelConfig into
 * Studio preferences (preview/baseUrl/hasToken ONLY — never copies raw secrets).
 */
function syncFromClosureModelConfig(prefs: StudioPreferencesData): void {
  try {
    const cred = readNovelAiCredentialFromMainVault();
    prefs.account.encryptionAvailable = isStrongOsEncryptionAvailable();
    prefs.network.encryptionAvailable = isStrongOsEncryptionAvailable();
    if (cred) {
      prefs.account.hasToken = true;
      prefs.account.officialToken = true;
      prefs.account.tokenPreview = maskToken(cred.apiKey);
      prefs.account.baseUrl = cred.baseUrl;
      if (cred.isRelay) {
        prefs.account.mode = 'relay';
        prefs.account.connectionMode = 'relay';
        prefs.account.relay.baseUrl = cred.baseUrl;
        prefs.account.relay.hasKey = true;
        prefs.account.relay.enabled = true;
      }
    } else if (prefs.account.hasToken || prefs.account.officialToken) {
      // Main encrypted vault has no NovelAI key (e.g. cleared in main settings)
      prefs.account.hasToken = false;
      prefs.account.officialToken = false;
      prefs.account.tokenPreview = '';
      prefs.account.relay.hasKey = false;
      prefs.account.subscription = null;
      prefs.account.subscriptionLabel = null;
      prefs.account.balance = 0;
      prefs.account.opusFree = false;
    }
  } catch {
    // Ignore when ModelConfig disk is not initialized in unit tests
  }
}

/**
 * Sync NovelAI token & baseUrl back into Closure's encrypted ModelConfig keys directory.
 * Strictly Fail-Closed via StrictSecretVault: never falls back to plaintext on disk.
 * When `sessionOnly: true` and OS keyring is unavailable, holds the token in RAM only.
 */
export function syncNovelAiToClosureModelConfig(options: {
  token?: string;
  baseUrl?: string;
  sessionOnly?: boolean;
}): void {
  const token = typeof options.token === 'string' ? options.token.trim() : undefined;
  const baseUrl =
    typeof options.baseUrl === 'string' && options.baseUrl.trim()
      ? options.baseUrl.trim()
      : undefined;

  const modelDir = resolveStudioModelDir();
  const keysDir = path.join(modelDir, 'keys');

  const keys = readStudioModelKeysFromDisk();
  const existing = keys.find(
    (k) =>
      k.name.trim().toLowerCase() === 'novelai' ||
      k.models.some((m) => m.imageApi === 'novelai' || m.id.startsWith('nai-diffusion')),
  );

  const keyId = existing?.id || 'key-novelai-studio';
  const keyName = existing?.name || 'NovelAI';
  const finalApiKey = token !== undefined ? token : existing?.apiKey || '';
  const finalBaseUrl =
    baseUrl !== undefined ? baseUrl : existing?.baseUrl || NOVELAI_DEFAULT_BASE_URL;

  const existingModels = existing?.models
    ? existing.models.filter((m) => !DEPRECATED_NOVELAI_MODEL_IDS.has(m.id))
    : [];
  for (const nm of NOVELAI_MODELS) {
    if (!existingModels.some((m) => m.id === nm.id)) {
      existingModels.push({
        id: nm.id,
        alias: nm.alias,
        capability: 'image',
        imageApi: 'novelai',
        enabled: true,
      });
    } else {
      const idx = existingModels.findIndex((m) => m.id === nm.id);
      existingModels[idx] = {
        ...existingModels[idx],
        capability: 'image',
        imageApi: 'novelai',
        enabled: true,
      };
    }
  }

  let persistedApiKeyField = '';
  if (finalApiKey) {
    if (isStrongOsEncryptionAvailable()) {
      persistedApiKeyField = encryptSecret(finalApiKey);
      sessionEphemeralSecrets.delete(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId);
    } else if (options.sessionOnly === true) {
      sessionEphemeralSecrets.set(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId, finalApiKey);
      persistedApiKeyField = '';
    } else {
      // Trigger Fail-Closed StrictSecretVaultError (VAULT_ENCRYPTION_UNAVAILABLE / VAULT_WEAK_OS_BACKEND)
      persistedApiKeyField = encryptSecret(finalApiKey);
    }
  } else {
    sessionEphemeralSecrets.delete(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId);
  }

  const flat: Record<string, FlatConfigValue> = {
    id: keyId,
    name: keyName,
    protocol: 'openai-compatible',
    baseUrl: finalBaseUrl,
    apiKey: persistedApiKeyField,
  };

  existingModels.forEach((model, i) => {
    flat[`models.${i}.id`] = model.id;
    flat[`models.${i}.capability`] = model.capability;
    flat[`models.${i}.alias`] = model.alias;
    flat[`models.${i}.enabled`] = model.enabled;
    if (model.imageApi !== undefined) {
      flat[`models.${i}.imageApi`] = model.imageApi;
    }
  });

  const keyFile = path.join(keysDir, `${keyId}.yaml`);
  writeVaultFileSync(keyFile, stringifyFlatYaml(flat));
}

/** Record a real subscription snapshot returned by `/user/subscription` (never fabricated). */
export function recordVerifiedNovelAiSubscription(
  snapshot: VerifiedNovelAiSubscription | null,
): void {
  const prefs = loadPreferencesFromDisk();
  if (snapshot && isVerifiedSubscription(snapshot)) {
    prefs.account.subscription = snapshot;
    prefs.account.subscriptionLabel = snapshot.tierName;
    prefs.account.balance = snapshot.totalAnlas;
    prefs.account.opusFree = snapshot.isOpus;
  } else {
    prefs.account.subscription = null;
    prefs.account.subscriptionLabel = null;
    prefs.account.balance = 0;
    prefs.account.opusFree = false;
  }
  savePreferencesToDisk(prefs);
}

export function getStudioPreferences(): StudioPreferencesData {
  const prefs = loadPreferencesFromDisk();
  syncFromClosureModelConfig(prefs);
  return prefs;
}

function projectNetworkDto(network: StudioNetworkPreferences): StudioNetworkSettingsDto {
  const hasEphemeralPassword = sessionEphemeralSecrets.has(
    STUDIO_PROXY_EPHEMERAL_NAMESPACE,
    STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
  );
  const dto: StudioNetworkSettingsDto = {
    mode: network.mode,
    proxyMode: network.proxyMode,
    host: network.host,
    port: network.port,
    proxyUrl: network.proxyUrl,
    username: network.username,
    proxyUsername: network.proxyUsername,
    hasProxyAuth: Boolean(network.username || network.encryptedPassword || hasEphemeralPassword),
    encryptionAvailable: isStrongOsEncryptionAvailable(),
  };
  assertNoSecretLeakInDto(dto, {
    knownSecrets: collectKnownSecretsForDtoAssertion(),
  });
  return dto;
}

export function buildAccountAndGenerationStatus() {
  const prefs = getStudioPreferences();
  const hasToken = Boolean(
    prefs.account.hasToken || prefs.account.officialToken || prefs.account.relay.hasKey,
  );
  // STRICT INVARIANT (M-P1-05): NEVER fabricate Opus tier or 10,000 Anlas balance.
  // Until a live `/user/subscription` verification succeeds, subscription is null,
  // opusFree is false, and balance is 0.
  const verifiedSub =
    hasToken && isVerifiedSubscription(prefs.account.subscription)
      ? prefs.account.subscription
      : null;

  const status = {
    jobs: [],
    paused: false,
    accountError: '',
    hasToken,
    officialToken: hasToken,
    mode: prefs.account.mode,
    connectionMode: prefs.account.connectionMode,
    baseUrl: prefs.account.baseUrl || NOVELAI_DEFAULT_BASE_URL,
    tokenPreview: prefs.account.tokenPreview,
    subscription: verifiedSub,
    subscriptionLabel: verifiedSub?.tierName ?? null,
    balance: verifiedSub?.totalAnlas ?? 0,
    opusFree: verifiedSub?.isOpus ?? false,
    relay: {
      baseUrl: prefs.account.relay.baseUrl || prefs.account.baseUrl || NOVELAI_DEFAULT_BASE_URL,
      hasKey: Boolean(prefs.account.relay.hasKey || hasToken),
      enabled: prefs.account.mode === 'relay',
      models: null,
      slot: 'custom',
      slots: [],
      lastQuota: null,
    },
    encryptionAvailable: isStrongOsEncryptionAvailable(),
    settings: {
      ...prefs.generation,
      connection: prefs.account.mode || 'official',
      officialToken: hasToken,
      hasToken,
      relay: {
        baseUrl: prefs.account.relay.baseUrl || prefs.account.baseUrl || NOVELAI_DEFAULT_BASE_URL,
        hasKey: Boolean(prefs.account.relay.hasKey || hasToken),
        models: null,
        slot: 'custom',
        slots: [],
        lastQuota: null,
      },
    },
  };

  assertNoSecretLeakInDto(status, {
    knownSecrets: collectKnownSecretsForDtoAssertion(),
  });
  return status;
}

export function saveStudioAccount(input: Record<string, unknown>) {
  const prefs = getStudioPreferences();
  const clearToken = input.clearToken === true;
  const rawToken =
    typeof input.token === 'string'
      ? input.token
      : typeof input.apiKey === 'string'
        ? input.apiKey
        : undefined;
  const trimmedToken = typeof rawToken === 'string' ? rawToken.trim() : undefined;
  const rawBaseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  const sessionOnly = input.sessionOnly === true;

  if (rawBaseUrl) {
    prefs.account.baseUrl = rawBaseUrl;
  }
  if (typeof input.mode === 'string' && (input.mode === 'official' || input.mode === 'relay')) {
    prefs.account.mode = input.mode;
    prefs.account.connectionMode = input.mode;
  }

  // CR-waves-acd-5: preserve existing vault key unless `clearToken: true` is explicitly passed
  // or a non-empty replacement token is supplied. Empty string / omitted token NEVER wipes keys.
  const tokenToSync = clearToken
    ? ''
    : trimmedToken && trimmedToken.length > 0
      ? trimmedToken
      : undefined;

  // Persist credential strictly into Closure's encrypted main vault FIRST (Fail-Closed).
  syncNovelAiToClosureModelConfig({
    token: tokenToSync,
    baseUrl: prefs.account.baseUrl,
    sessionOnly,
  });

  const resolvedAfterSync = clearToken
    ? ''
    : (tokenToSync ?? readNovelAiCredentialFromMainVault()?.apiKey ?? '');
  const hasEffectiveToken = resolvedAfterSync.length > 0;

  prefs.account.hasToken = hasEffectiveToken;
  prefs.account.officialToken = hasEffectiveToken;
  prefs.account.tokenPreview = maskToken(resolvedAfterSync);
  // Reset subscription until verified by real `/user/subscription` — NEVER fabricate Opus/10000.
  prefs.account.subscription = null;
  prefs.account.subscriptionLabel = null;
  prefs.account.balance = 0;
  prefs.account.opusFree = false;
  if (!hasEffectiveToken) {
    prefs.account.relay.hasKey = false;
  }

  savePreferencesToDisk(prefs);

  const response = {
    ok: true,
    ...buildAccountAndGenerationStatus(),
  };
  assertNoSecretLeakInDto(response, {
    knownSecrets: collectKnownSecretsForDtoAssertion([trimmedToken, resolvedAfterSync]),
  });
  return response;
}

export function saveStudioRelayAccount(input: Record<string, unknown>) {
  const prefs = getStudioPreferences();
  const clearToken = input.clearToken === true;
  const baseUrl =
    typeof input.baseUrl === 'string' ? input.baseUrl.trim() : prefs.account.relay.baseUrl;
  const existingVaultCred = readNovelAiCredentialFromMainVault();
  const providedKey =
    typeof input.apiKey === 'string'
      ? input.apiKey.trim()
      : typeof input.token === 'string'
        ? input.token.trim()
        : '';
  const apiKey = clearToken ? '' : providedKey || existingVaultCred?.apiKey || '';
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : true;
  const sessionOnly = input.sessionOnly === true;

  if (clearToken || providedKey || baseUrl) {
    syncNovelAiToClosureModelConfig({
      token: clearToken ? '' : providedKey || undefined,
      baseUrl: baseUrl || undefined,
      sessionOnly,
    });
  }

  prefs.account.relay = {
    baseUrl: baseUrl || NOVELAI_DEFAULT_BASE_URL,
    hasKey: Boolean(apiKey),
    enabled,
  };
  if (enabled) {
    prefs.account.mode = 'relay';
    prefs.account.connectionMode = 'relay';
    if (baseUrl) prefs.account.baseUrl = baseUrl;
  }
  if (clearToken) {
    prefs.account.hasToken = false;
    prefs.account.officialToken = false;
    prefs.account.tokenPreview = '';
  } else if (apiKey) {
    prefs.account.hasToken = true;
    prefs.account.officialToken = true;
    prefs.account.tokenPreview = maskToken(apiKey);
  }
  // Reset subscription on relay credential change (no fabricated Opus/10000).
  prefs.account.subscription = null;
  prefs.account.subscriptionLabel = null;
  prefs.account.balance = 0;
  prefs.account.opusFree = false;

  savePreferencesToDisk(prefs);

  const response = {
    ok: true,
    ...buildAccountAndGenerationStatus(),
  };
  assertNoSecretLeakInDto(response, {
    knownSecrets: collectKnownSecretsForDtoAssertion([providedKey, apiKey]),
  });
  return response;
}

export function saveStudioConnectionMode(input: Record<string, unknown>) {
  const prefs = getStudioPreferences();
  const mode = input.connectionMode === 'relay' || input.mode === 'relay' ? 'relay' : 'official';
  prefs.account.mode = mode;
  prefs.account.connectionMode = mode;
  prefs.account.relay.enabled = mode === 'relay';
  savePreferencesToDisk(prefs);
  return {
    ok: true,
    ...buildAccountAndGenerationStatus(),
  };
}

export function testOrRefreshStudioAccount(input: Record<string, unknown> = {}) {
  if (typeof input.token === 'string' && input.token.trim()) {
    saveStudioAccount(input);
  }
  const status = buildAccountAndGenerationStatus();
  const response = {
    ok: status.hasToken,
    connected: status.hasToken,
    message: status.hasToken
      ? status.subscription
        ? 'NovelAI 凭证就绪（订阅余额已实测）'
        : 'NovelAI 凭证就绪（尚未实测订阅余额，未假定 Opus 免费档）'
      : '尚未配置 NovelAI Token',
    ...status,
  };
  assertNoSecretLeakInDto(response, {
    knownSecrets: collectKnownSecretsForDtoAssertion(),
  });
  return response;
}

export function getStudioGenerationSettings() {
  const prefs = getStudioPreferences();
  return {
    ...prefs.generation,
    settings: { ...prefs.generation },
  };
}

export function setStudioGenerationSettings(input: Record<string, unknown>) {
  const prefs = getStudioPreferences();
  const patch = (
    input.settings && typeof input.settings === 'object' ? input.settings : input
  ) as Record<string, unknown>;
  if (typeof patch.blankModel === 'string' && patch.blankModel.trim()) {
    prefs.generation.blankModel = patch.blankModel.trim();
  }
  if (typeof patch.continuous === 'boolean') {
    prefs.generation.continuous = patch.continuous;
  }
  if (patch.agentMode === 'confirm' || patch.agentMode === 'auto' || patch.agentMode === 'off') {
    prefs.generation.agentMode = patch.agentMode;
  }
  if (typeof patch.limitEnabled === 'boolean') {
    prefs.generation.limitEnabled = patch.limitEnabled;
  }
  if (typeof patch.dailyLimit === 'number' && Number.isFinite(patch.dailyLimit)) {
    prefs.generation.dailyLimit = Math.max(0, Math.round(patch.dailyLimit));
  }
  if (typeof patch.dailyImageLimit === 'number' && Number.isFinite(patch.dailyImageLimit)) {
    prefs.generation.dailyImageLimit = Math.max(0, Math.round(patch.dailyImageLimit));
  }
  if (patch.aiModelRef === null || (patch.aiModelRef && typeof patch.aiModelRef === 'object')) {
    prefs.generation.aiModelRef = patch.aiModelRef as { keyId: string; modelId: string } | null;
  }
  savePreferencesToDisk(prefs);
  return {
    ok: true,
    ...prefs.generation,
    settings: { ...prefs.generation },
  };
}

export function getStudioBlurSettings() {
  const prefs = getStudioPreferences();
  return {
    ...prefs.blur,
  };
}

export function setStudioBlurSettings(input: Record<string, unknown>) {
  const prefs = getStudioPreferences();
  const patch = (
    input.settings && typeof input.settings === 'object' ? input.settings : input
  ) as Record<string, unknown>;
  const mode = patch.blurMode ?? patch.mode;
  if (mode === 'off' || mode === 'on' || mode === 'keyword') {
    prefs.blur.blurMode = mode;
    prefs.blur.mode = mode;
  }
  const rawWords = Array.isArray(patch.words)
    ? patch.words
    : Array.isArray(patch.keywords)
      ? patch.keywords
      : null;
  if (rawWords) {
    const clean = rawWords.map((w) => String(w || '').trim()).filter(Boolean);
    prefs.blur.words = clean;
    prefs.blur.keywords = clean;
  }
  savePreferencesToDisk(prefs);
  return {
    ok: true,
    ...prefs.blur,
  };
}

export function getStudioAppearanceSettings() {
  const prefs = getStudioPreferences();
  return {
    ...prefs.appearance,
  };
}

export function setStudioAppearanceSettings(input: Record<string, unknown>) {
  const prefs = getStudioPreferences();
  const patch = (
    input.settings && typeof input.settings === 'object' ? input.settings : input
  ) as Record<string, unknown>;
  if (patch.themeMode === 'auto' || patch.themeMode === 'light' || patch.themeMode === 'dark') {
    prefs.appearance.themeMode = patch.themeMode;
  }
  const color =
    typeof patch.primaryColor === 'string'
      ? patch.primaryColor
      : typeof patch.accentColor === 'string'
        ? patch.accentColor
        : '';
  if (color.trim()) {
    prefs.appearance.primaryColor = color.trim();
    prefs.appearance.accentColor = color.trim();
  }
  const motion = patch.motion ?? patch.motionLevel;
  if (motion === 'full' || motion === 'reduced' || motion === 'off') {
    prefs.appearance.motion = motion;
    prefs.appearance.motionLevel = motion;
  }
  if (typeof patch.monoFont === 'string') {
    prefs.appearance.monoFont = patch.monoFont;
  }
  if (typeof patch.proseFont === 'string') {
    prefs.appearance.proseFont = patch.proseFont;
  }
  savePreferencesToDisk(prefs);
  return {
    ok: true,
    ...prefs.appearance,
  };
}

export function getStudioNetworkSettings(): StudioNetworkSettingsDto {
  const prefs = getStudioPreferences();
  return projectNetworkDto(prefs.network);
}

export function saveStudioNetworkSettings(
  input: Record<string, unknown>,
): { ok: true } & StudioNetworkSettingsDto {
  const prefs = getStudioPreferences();
  const patch = (
    input.settings && typeof input.settings === 'object' ? input.settings : input
  ) as Record<string, unknown>;
  const mode = patch.mode ?? patch.proxyMode;
  if (mode === 'system' || mode === 'direct' || mode === 'custom') {
    prefs.network.mode = mode;
    prefs.network.proxyMode = mode;
  }
  if (typeof patch.host === 'string') prefs.network.host = patch.host.trim();
  if (typeof patch.port === 'string' || typeof patch.port === 'number') {
    prefs.network.port = String(patch.port).trim();
  }
  if (typeof patch.proxyUrl === 'string') {
    prefs.network.proxyUrl = patch.proxyUrl.trim();
  } else if (prefs.network.host && prefs.network.port) {
    prefs.network.proxyUrl = `http://${prefs.network.host}:${prefs.network.port}`;
  }
  const username =
    typeof patch.username === 'string'
      ? patch.username
      : typeof patch.proxyUsername === 'string'
        ? patch.proxyUsername
        : undefined;
  if (username !== undefined) {
    prefs.network.username = username.trim();
    prefs.network.proxyUsername = username.trim();
  }

  const incomingPassword =
    typeof patch.password === 'string'
      ? patch.password
      : typeof patch.proxyPassword === 'string'
        ? patch.proxyPassword
        : undefined;
  const sessionOnly = patch.sessionOnly === true;

  if (patch.clearProxyAuth === true) {
    prefs.network.username = '';
    prefs.network.proxyUsername = '';
    delete prefs.network.encryptedPassword;
    sessionEphemeralSecrets.delete(
      STUDIO_PROXY_EPHEMERAL_NAMESPACE,
      STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
    );
  } else if (incomingPassword !== undefined && incomingPassword.length > 0) {
    if (isStrongOsEncryptionAvailable()) {
      prefs.network.encryptedPassword = encryptSecret(incomingPassword);
      sessionEphemeralSecrets.delete(
        STUDIO_PROXY_EPHEMERAL_NAMESPACE,
        STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
      );
    } else if (sessionOnly) {
      delete prefs.network.encryptedPassword;
      sessionEphemeralSecrets.set(
        STUDIO_PROXY_EPHEMERAL_NAMESPACE,
        STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
        incomingPassword,
      );
    } else {
      // Strict Fail-Closed: throw typed StrictSecretVaultError, never persist plaintext.
      prefs.network.encryptedPassword = encryptSecret(incomingPassword);
    }
  }

  prefs.network.hasProxyAuth = Boolean(
    prefs.network.username ||
      prefs.network.encryptedPassword ||
      sessionEphemeralSecrets.has(
        STUDIO_PROXY_EPHEMERAL_NAMESPACE,
        STUDIO_PROXY_PASSWORD_EPHEMERAL_KEY,
      ),
  );
  prefs.network.encryptionAvailable = isStrongOsEncryptionAvailable();
  savePreferencesToDisk(prefs);

  const dto = {
    ok: true as const,
    ...projectNetworkDto(prefs.network),
  };
  assertNoSecretLeakInDto(dto, {
    knownSecrets: collectKnownSecretsForDtoAssertion([incomingPassword]),
  });
  return dto;
}

export function testStudioNetworkSettings(input: Record<string, unknown> = {}) {
  if (Object.keys(input).length > 0) saveStudioNetworkSettings(input);
  const safeNet = projectNetworkDto(getStudioPreferences().network);
  const response = {
    ok: false,
    latencyMs: 0,
    errorCode: 'DELEGATED_TO_APP_PROXY',
    delegatedChannel: 'research:test-proxy',
    message: '网络代理已统一至「联网研究 → 网络代理」管理，请使用全局代理连通性测试。',
    ...safeNet,
  };
  assertNoSecretLeakInDto(response, { knownSecrets: collectKnownSecretsForDtoAssertion() });
  return response;
}

export function getStudioUsage() {
  const prefs = getStudioPreferences();
  const todayBucket = {
    totalCount: prefs.usage.todayImages,
    freeCount: prefs.usage.todayImages,
    paidCount: 0,
    anlasSpent: prefs.usage.todayAnlas,
  };
  const monthBucket = {
    totalCount: prefs.usage.monthImages,
    freeCount: prefs.usage.monthImages,
    paidCount: 0,
    anlasSpent: prefs.usage.todayAnlas,
  };
  return {
    ...prefs.usage,
    today: todayBucket,
    month: monthBucket,
    total: monthBucket,
    days: prefs.usage.history,
  };
}

export function resetStudioUsage() {
  const prefs = getStudioPreferences();
  prefs.usage = {
    todayImages: 0,
    todayAnlas: 0,
    weekImages: 0,
    monthImages: 0,
    history: [],
  };
  savePreferencesToDisk(prefs);
  return {
    ok: true,
    ...getStudioUsage(),
  };
}

export function getStudioStorageSummary(extraDetachedCount = 0) {
  const prefs = getStudioPreferences();
  return {
    ok: true,
    trashAutoCleanup: prefs.trashAutoCleanup,
    autoCleanTrash: prefs.trashAutoCleanup,
    trashRetentionDays: prefs.trashRetentionDays,
    trashMaxCount: prefs.trashMaxCount,
    totalBytes: 0,
    imagesBytes: 0,
    trashBytes: 0,
    sizeBytes: 0,
    fileCount: extraDetachedCount,
    workCount: 0,
    imageCount: extraDetachedCount,
  };
}

export function setStudioTrashCleanup(input: Record<string, unknown>) {
  const prefs = getStudioPreferences();
  if (typeof input.trashAutoCleanup === 'boolean') {
    prefs.trashAutoCleanup = input.trashAutoCleanup;
  } else if (typeof input.autoCleanTrash === 'boolean') {
    prefs.trashAutoCleanup = input.autoCleanTrash;
  } else if (typeof input.enabled === 'boolean') {
    prefs.trashAutoCleanup = input.enabled;
  }
  if (typeof input.trashRetentionDays === 'number' && Number.isFinite(input.trashRetentionDays)) {
    prefs.trashRetentionDays = Math.max(1, Math.round(input.trashRetentionDays));
  }
  if (typeof input.trashMaxCount === 'number' && Number.isFinite(input.trashMaxCount)) {
    prefs.trashMaxCount = Math.max(1, Math.round(input.trashMaxCount));
  }
  savePreferencesToDisk(prefs);
  return getStudioStorageSummary();
}
