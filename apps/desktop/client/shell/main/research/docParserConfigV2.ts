/** Single doc-parser sidecar authority. Reads never repair or contact a service. */
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  DEFAULT_DOC_PARSER_V2_SETTINGS,
  docParserConfigSchema,
  docParserV2SaveSchema,
  docParserV2ViewSchema,
  isBlockedSelfHostedHost,
  parseFlatYaml,
  stringifyFlatYaml,
  flatQuoted,
  type DocParserConfig,
  type DocParserKind,
  type DocParserV2Save,
  type DocParserV2View,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { getModelDir } from '../ipc/configIpc';
import { getLogger } from '../logger';
import { assertNoSecretLeakInDto } from '../security/strictSecretVault';
import { probePlatformNativeOcrCapabilitySync } from './nativeOcr';
import { netFetch } from './netFetch';
import { createStrictSecretCodec } from './strictSecretCodec';

const MAX_BYTES = 65_536;
const LEGACY_KEYS = ['legacy.type', 'legacy.baseUrl', 'legacy.fingerprint'] as const;
const ALLOWED_V2_KEYS = [
  'version',
  'mode',
  'local.tier',
  'local.ocrMode',
  'online.modelVersion',
  'online.isOcr',
  'online.enableFormula',
  'online.enableTable',
  'online.language',
  'onlineApiKeyEncrypted',
  'onlineCredentialGeneration',
  'selfHosted.baseUrl',
  'selfHosted.authTokenEncrypted',
  'selfHosted.credentialGeneration',
  ...LEGACY_KEYS,
] as const;
type Revision = DocParserV2View['revision'];
type Settings = Pick<DocParserV2Save, 'mode' | 'local' | 'online'>;
type Stored = Settings & {
  cipher?: string;
  generation?: string;
  selfHostedBaseUrl?: string;
  selfHostedTokenCipher?: string;
  selfHostedCredentialGeneration?: string;
  legacy?: DocParserConfig;
  fingerprint?: string;
};
type State = {
  revision: Revision;
  kind: 'absent' | 'legacy' | 'v2' | 'invalid';
  legacy?: DocParserConfig;
  stored?: Stored;
  cipherPresent: boolean;
  selfHostedTokenPresent: boolean;
};

function toSelfHostedHostPort(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      isBlockedSelfHostedHost(parsed.hostname) ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    )
      return null;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  } catch {
    return null;
  }
}

export function _resetSelfHostedOriginRegistrationForTest(): void {
  // Compatibility no-op after trusted local origin allowlist removal.
}
export class MineruConfigError extends Error {
  constructor(
    public readonly code: 'invalid' | 'stale' | 'busy' | 'migration' | 'protection' | 'io',
  ) {
    super(
      {
        invalid: 'MinerU configuration is invalid.',
        stale: 'MinerU configuration changed; reload before saving.',
        busy: 'MinerU configuration writer is busy; recovery is required if its owner exited.',
        migration: 'Explicit MinerU configuration migration is required.',
        protection: 'MinerU credential protection is unavailable or unreadable.',
        io: 'MinerU configuration storage failed.',
      }[code],
    );
    this.name = 'MineruConfigError';
  }
}
const codec = createStrictSecretCodec({
  rejectUnknownBackend: true,
  unavailable: () => new MineruConfigError('protection'),
  invalidFormat: () => new MineruConfigError('protection'),
});
const filename = () => path.join(getModelDir(), 'doc-parser.yaml');
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function legacyOrigin(pair: DocParserConfig): string | undefined {
  try {
    const url = new URL(pair.baseUrl!);
    return ['http:', 'https:'].includes(url.protocol) && url.origin.length <= 2048
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

/** Reject ambiguous framing that the old permissive flat parser would discard. */
function flatRecord(text: string): Record<string, unknown> {
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([A-Za-z][A-Za-z0-9.]*):\s*(.*)$/.exec(trimmed);
    if (!match || keys.has(match[1]!)) throw new MineruConfigError('invalid');
    keys.add(match[1]!);
    const value = match[2]!;
    if (value.startsWith('"')) {
      if (typeof JSON.parse(value) !== 'string') throw new MineruConfigError('invalid');
    } else if (value.includes('\0')) throw new MineruConfigError('invalid');
  }
  return parseFlatYaml(text);
}
function state(): State {
  let fd: number;
  try {
    fd = openSync(filename(), 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return {
        revision: 'absent',
        kind: 'absent',
        cipherPresent: false,
        selfHostedTokenPresent: false,
      };
    throw new MineruConfigError('io');
  }
  let result: { bytes: Buffer; token: Revision; oversized: boolean } | undefined;
  try {
    if (!fstatSync(fd).isFile()) throw new MineruConfigError('io');
    // Streaming digest preserves exact-byte recovery CAS without loading oversized files.
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.alloc(16_384);
    let count: number;
    while ((count = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, count));
      total += count;
      if (total <= MAX_BYTES) chunks.push(Buffer.from(chunk.subarray(0, count)));
    }
    result = {
      oversized: total > MAX_BYTES,
      bytes: Buffer.concat(chunks),
      token: `sha256:${hash.digest('hex')}`,
    };
  } catch {
    /* classified below without retaining an OS error or cause */
  }
  try {
    closeSync(fd);
  } catch {
    result = undefined;
  }
  if (!result) throw new MineruConfigError('io');
  const { bytes, token, oversized } = result;
  const invalid: State = {
    revision: token,
    kind: 'invalid',
    cipherPresent: false,
    selfHostedTokenPresent: false,
  };
  if (oversized) return invalid;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const raw = flatRecord(text);
    invalid.cipherPresent =
      typeof raw.onlineApiKeyEncrypted === 'string' && raw.onlineApiKeyEncrypted.length > 0;
    invalid.selfHostedTokenPresent =
      typeof raw['selfHosted.authTokenEncrypted'] === 'string' &&
      raw['selfHosted.authTokenEncrypted'].length > 0;
    if (raw.version === undefined) {
      if (Object.keys(raw).some((key) => !['type', 'baseUrl'].includes(key))) return invalid;
      const pair = docParserConfigSchema.safeParse({
        type: typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : undefined,
        baseUrl:
          typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim() : undefined,
      });
      if (!pair.success || (pair.data.type && !legacyOrigin(pair.data))) return invalid;
      return {
        revision: token,
        kind: 'legacy',
        legacy: pair.data,
        cipherPresent: false,
        selfHostedTokenPresent: false,
      };
    }
    if (raw.version !== 2) return invalid;
    if (Object.keys(raw).some((key) => !(ALLOWED_V2_KEYS as readonly string[]).includes(key)))
      return invalid;
    const parsed = docParserV2SaveSchema.safeParse({
      version: 2,
      expectedRevision: token,
      mode: raw.mode,
      local: { tier: raw['local.tier'], ocrMode: raw['local.ocrMode'] },
      online: {
        modelVersion: raw['online.modelVersion'],
        isOcr: raw['online.isOcr'],
        enableFormula: raw['online.enableFormula'],
        enableTable: raw['online.enableTable'],
        language: raw['online.language'],
      },
      ...(raw['selfHosted.baseUrl'] !== undefined
        ? { selfHosted: { baseUrl: raw['selfHosted.baseUrl'] } }
        : {}),
    });
    if (!parsed.success) return invalid;
    const cipher = raw.onlineApiKeyEncrypted;
    const generation = raw.onlineCredentialGeneration;
    if (cipher !== undefined && (typeof cipher !== 'string' || !cipher || cipher.length > 32_768))
      return invalid;
    if (
      generation !== undefined &&
      (typeof generation !== 'string' || !/^[0-9a-f-]{36}$/.test(generation))
    )
      return invalid;
    if (cipher && !generation) return invalid;
    const selfHostedTokenCipher = raw['selfHosted.authTokenEncrypted'];
    const selfHostedCredentialGeneration = raw['selfHosted.credentialGeneration'];
    if (
      selfHostedTokenCipher !== undefined &&
      (typeof selfHostedTokenCipher !== 'string' ||
        !selfHostedTokenCipher ||
        selfHostedTokenCipher.length > 32_768)
    )
      return invalid;
    if (
      selfHostedCredentialGeneration !== undefined &&
      (typeof selfHostedCredentialGeneration !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(selfHostedCredentialGeneration))
    )
      return invalid;
    if (selfHostedTokenCipher && !selfHostedCredentialGeneration) return invalid;
    const selfHostedBaseUrl = parsed.data.selfHosted?.baseUrl;
    let legacy: DocParserConfig | undefined;
    let fingerprint: string | undefined;
    if (LEGACY_KEYS.some((key) => raw[key] !== undefined)) {
      const pair = docParserConfigSchema.safeParse({
        type: raw['legacy.type'],
        baseUrl: raw['legacy.baseUrl'],
      });
      if (
        !pair.success ||
        !pair.data.type ||
        !legacyOrigin(pair.data) ||
        typeof raw['legacy.fingerprint'] !== 'string' ||
        !/^sha256:[0-9a-f]{64}$/.test(raw['legacy.fingerprint'])
      )
        return invalid;
      legacy = pair.data;
      fingerprint = raw['legacy.fingerprint'];
    }
    return {
      revision: token,
      kind: 'v2',
      cipherPresent: !!cipher,
      selfHostedTokenPresent: !!selfHostedTokenCipher,
      stored: {
        mode: parsed.data.mode,
        local: parsed.data.local,
        online: parsed.data.online,
        ...(cipher ? { cipher: cipher as string } : {}),
        ...(generation ? { generation: generation as string } : {}),
        ...(selfHostedBaseUrl !== undefined ? { selfHostedBaseUrl } : {}),
        ...(selfHostedTokenCipher
          ? { selfHostedTokenCipher: selfHostedTokenCipher as string }
          : {}),
        ...(selfHostedCredentialGeneration
          ? { selfHostedCredentialGeneration: selfHostedCredentialGeneration as string }
          : {}),
        ...(legacy ? { legacy, fingerprint } : {}),
      },
    };
  } catch {
    return invalid;
  }
}

export function readLegacyDocParserConfig(): DocParserConfig {
  try {
    const current = state();
    return current.kind === 'legacy'
      ? { ...current.legacy }
      : current.kind === 'v2'
        ? { ...current.stored?.legacy }
        : {};
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'docParserConfigV2: readLegacyDocParserConfig failed; returning empty config',
    );
    return {};
  }
}
export function readDocParserV2View(): DocParserV2View {
  const current = state();
  const settings = current.stored ?? DEFAULT_DOC_PARSER_V2_SETTINGS;
  let keyProtection: DocParserV2View['keyProtection'] = codec.available()
    ? 'available'
    : 'unavailable';
  let readable = false;
  let selfHostedTokenReadable = false;
  const knownSecrets: string[] = [];
  if (current.stored?.cipher && keyProtection === 'available') {
    try {
      const decrypted = codec.decrypt(current.stored.cipher);
      readable = !!decrypted;
      if (decrypted) knownSecrets.push(decrypted);
      else keyProtection = 'unreadable';
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'docParserConfigV2: failed decrypting stored online API key',
      );
      keyProtection = 'unreadable';
    }
  }
  if (current.stored?.selfHostedTokenCipher && codec.available()) {
    try {
      const decrypted = codec.decrypt(current.stored.selfHostedTokenCipher);
      selfHostedTokenReadable = !!decrypted;
      if (decrypted) knownSecrets.push(decrypted);
      else keyProtection = 'unreadable';
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'docParserConfigV2: failed decrypting stored self-hosted auth token',
      );
      keyProtection = 'unreadable';
    }
  }
  let readiness: DocParserV2View['readiness'] =
    settings.mode === 'local'
      ? 'local-runtime-not-ready'
      : settings.mode === 'online'
        ? !current.cipherPresent
          ? 'online-key-missing'
          : readable
            ? 'ready'
            : 'online-key-unreadable'
        : !current.stored?.selfHostedBaseUrl
          ? 'self-hosted-url-missing'
          : current.selfHostedTokenPresent && !selfHostedTokenReadable
            ? 'self-hosted-token-unreadable'
            : 'ready';
  if (current.kind === 'invalid') readiness = 'config-invalid';
  const pair = current.legacy;
  const migration = pair?.type
    ? {
        state: 'required' as const,
        legacyKind: pair.type,
        legacyEndpointDisplay: legacyOrigin(pair)!,
        legacyFingerprint: current.revision,
      }
    : undefined;
  if (migration) readiness = 'migration-required';
  const includeSelfHosted =
    settings.mode === 'self_hosted' ||
    current.stored?.selfHostedBaseUrl !== undefined ||
    current.selfHostedTokenPresent;
  const selfHosted = includeSelfHosted
    ? {
        baseUrl: current.stored?.selfHostedBaseUrl ?? '',
        hasAuthToken: current.selfHostedTokenPresent,
        ...(current.selfHostedTokenPresent ? { authTokenMask: '••••••••' as const } : {}),
      }
    : undefined;
  const nativeOcrCapability = probePlatformNativeOcrCapabilitySync();
  const dto = docParserV2ViewSchema.parse({
    version: 2,
    revision: current.revision,
    mode: settings.mode,
    local: { ...settings.local },
    online: { ...settings.online },
    onlineApiKey: '',
    onlineApiKeySet: current.cipherPresent,
    ...(selfHosted ? { selfHosted } : {}),
    keyProtection,
    readiness,
    nativeOcrCapability,
    ...(migration ? { migration } : {}),
  });
  assertNoSecretLeakInDto(dto, {
    knownSecrets: [...knownSecrets, current.stored?.cipher, current.stored?.selfHostedTokenCipher],
  });
  return dto;
}

function serialize(stored: Stored): string {
  const flat = {
    version: 2,
    mode: stored.mode,
    'local.tier': stored.local.tier,
    'local.ocrMode': stored.local.ocrMode,
    'online.modelVersion': stored.online.modelVersion,
    'online.isOcr': stored.online.isOcr,
    'online.enableFormula': stored.online.enableFormula,
    'online.enableTable': stored.online.enableTable,
    'online.language': flatQuoted(stored.online.language),
    ...(stored.cipher ? { onlineApiKeyEncrypted: flatQuoted(stored.cipher) } : {}),
    ...(stored.generation ? { onlineCredentialGeneration: flatQuoted(stored.generation) } : {}),
    ...(stored.selfHostedBaseUrl !== undefined && stored.selfHostedBaseUrl !== ''
      ? { 'selfHosted.baseUrl': flatQuoted(stored.selfHostedBaseUrl) }
      : {}),
    ...(stored.selfHostedTokenCipher
      ? { 'selfHosted.authTokenEncrypted': flatQuoted(stored.selfHostedTokenCipher) }
      : {}),
    ...(stored.selfHostedCredentialGeneration
      ? { 'selfHosted.credentialGeneration': flatQuoted(stored.selfHostedCredentialGeneration) }
      : {}),
    ...(stored.legacy
      ? {
          'legacy.type': stored.legacy.type!,
          'legacy.baseUrl': flatQuoted(stored.legacy.baseUrl!),
          'legacy.fingerprint': flatQuoted(stored.fingerprint!),
        }
      : {}),
  };
  const text = stringifyFlatYaml(flat);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new MineruConfigError('invalid');
  return text;
}

export type MineruLocalTier = DocParserV2Save['local']['tier'];

const ALL_MINERU_TIERS: readonly MineruLocalTier[] = ['flash', 'basic', 'standard', 'advanced'];
const BUNDLED_MINERU_CACHE_TTL_MS = 5 * 60 * 1_000;

let provisionedMineruTiersOverride: readonly MineruLocalTier[] | null = null;
let bundledMineruDiskCache: {
  manifestPath: string;
  mtimeMs: number;
  size: number;
  cachedAt: number;
  tiers: MineruLocalTier[];
} | null = null;

export function _setProvisionedMineruTiersForTest(tiers: readonly MineruLocalTier[] | null): void {
  provisionedMineruTiersOverride = tiers ? [...tiers] : null;
  bundledMineruDiskCache = null;
}

/**
 * Zero-spawn, `<0.3ms` local MinerU availability check:
 * 1) Checks active in-memory runtime capabilities (`documentParserLocalCapability`);
 * 2) Falls back to stat-checking Full-bundle local MinerU runtime & weights on disk
 *    (cached for 5 minutes keyed by `mineru-manifest.json` `mtimeMs` + `size`).
 */
export function detectProvisionedMineruTiersSync(options?: {
  runtimeAvailable?: (tier: MineruLocalTier) => boolean;
  appRoot?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
}): MineruLocalTier[] {
  if (provisionedMineruTiersOverride !== null) {
    return [...provisionedMineruTiersOverride];
  }

  if (options?.runtimeAvailable) {
    const active = ALL_MINERU_TIERS.filter((tier) => {
      try {
        return options.runtimeAvailable!(tier);
      } catch {
        return false;
      }
    });
    if (active.length > 0) return active;
  }

  const appRoot = options?.appRoot;
  const resourcesRoot = options?.resourcesPath ?? process.resourcesPath;
  if (!appRoot || !path.isAbsolute(appRoot) || !resourcesRoot || !path.isAbsolute(resourcesRoot)) {
    return [];
  }

  const catalogRoot = options?.isPackaged ? `${appRoot}.unpacked` : appRoot;
  const manifestPath = path.join(catalogRoot, 'resources', 'mineru-manifest.json');
  try {
    if (!existsSync(manifestPath)) return [];
    const st = statSync(manifestPath);
    if (!st.isFile() || st.size <= 0 || st.size > 4 * 1024 * 1024) return [];

    const now = Date.now();
    if (
      bundledMineruDiskCache &&
      bundledMineruDiskCache.manifestPath === manifestPath &&
      bundledMineruDiskCache.mtimeMs === st.mtimeMs &&
      bundledMineruDiskCache.size === st.size &&
      now - bundledMineruDiskCache.cachedAt < BUNDLED_MINERU_CACHE_TTL_MS
    ) {
      return [...bundledMineruDiskCache.tiers];
    }

    const payloadRoot = path.join(resourcesRoot, 'local-embedding', 'mineru');
    const helperPath = path.join(resourcesRoot, 'mineruOwnedJob.py');
    if (!existsSync(payloadRoot) || !existsSync(helperPath)) {
      bundledMineruDiskCache = {
        manifestPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        cachedAt: now,
        tiers: [],
      };
      return [];
    }

    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      pythonRelativePath?: unknown;
      workerRelativePath?: unknown;
      models?: { relativePath?: unknown };
      calibratedTiers?: unknown;
    };
    const pythonRel =
      typeof parsed.pythonRelativePath === 'string' ? parsed.pythonRelativePath : '';
    const workerRel =
      typeof parsed.workerRelativePath === 'string' ? parsed.workerRelativePath : '';
    const modelsRel =
      typeof parsed.models?.relativePath === 'string' ? parsed.models.relativePath : '';
    if (
      !pythonRel ||
      !workerRel ||
      !modelsRel ||
      !existsSync(path.join(payloadRoot, pythonRel)) ||
      !existsSync(path.join(payloadRoot, workerRel)) ||
      !existsSync(path.join(payloadRoot, modelsRel))
    ) {
      bundledMineruDiskCache = {
        manifestPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        cachedAt: now,
        tiers: [],
      };
      return [];
    }

    const validTiers = Array.isArray(parsed.calibratedTiers)
      ? parsed.calibratedTiers.filter((t): t is MineruLocalTier =>
          ALL_MINERU_TIERS.includes(t as MineruLocalTier),
        )
      : [];
    bundledMineruDiskCache = {
      manifestPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      cachedAt: now,
      tiers: validTiers,
    };
    return [...validTiers];
  } catch {
    return [];
  }
}

/**
 * Apply local MinerU readiness & uncustomized auto-default:
 * - When `view.revision === 'absent'` (user has not manually customized or switched
 *   MinerU settings) and local calibrated tiers are present on disk, auto-enable
 *   `mode: 'local'` with a ready calibrated tier (`readiness: 'ready'`).
 * - Once the user has saved any explicit `doc-parser.yaml` (`revision !== 'absent'`),
 *   100% preserve the user's saved `mode` and tier selection.
 */
export function resolveEffectiveDocParserV2View(
  view: DocParserV2View,
  calibratedTiers: readonly MineruLocalTier[],
): DocParserV2View {
  if (calibratedTiers.length === 0) return view;

  if (view.revision === 'absent') {
    const effectiveTier = calibratedTiers.includes(view.local.tier)
      ? view.local.tier
      : calibratedTiers[0]!;
    return {
      ...view,
      mode: 'local',
      local: { ...view.local, tier: effectiveTier },
      calibratedTiers: [...calibratedTiers],
      readiness: 'ready',
    };
  }

  return {
    ...view,
    calibratedTiers: [...calibratedTiers],
    ...(view.mode === 'local' &&
    view.readiness === 'local-runtime-not-ready' &&
    calibratedTiers.includes(view.local.tier)
      ? { readiness: 'ready' }
      : {}),
  };
}

/** Main-only frozen configuration. Ciphertext may be retained in the native original;
 * it is never part of an IPC/job view. A later setting change cannot replace it. */
export interface DocumentParserConfigSnapshot {
  version: 2;
  revision: Revision;
  mode: Settings['mode'];
  local: Settings['local'];
  online: Settings['online'];
  selfHosted?: { baseUrl: string };
  credentialGeneration?: string;
  encryptedKey?: string;
  selfHostedCredentialGeneration?: string;
  selfHostedEncryptedToken?: string;
}
export function captureDocumentParserConfig(): DocumentParserConfigSnapshot {
  const current = state();
  if (current.kind === 'invalid') throw new MineruConfigError('invalid');
  if (current.kind === 'legacy' && current.legacy?.type) throw new MineruConfigError('migration');
  let settings = current.stored ?? DEFAULT_DOC_PARSER_V2_SETTINGS;
  if (!current.stored) {
    const tiers = detectProvisionedMineruTiersSync();
    if (tiers.length > 0 && !tiers.includes(settings.local.tier)) {
      settings = { ...settings, mode: 'local', local: { ...settings.local, tier: tiers[0]! } };
    }
  }
  const selfHostedBaseUrl = current.stored?.selfHostedBaseUrl;
  return structuredClone({
    version: 2,
    revision: current.revision,
    mode: settings.mode,
    local: settings.local,
    online: settings.online,
    ...(selfHostedBaseUrl ? { selfHosted: { baseUrl: selfHostedBaseUrl } } : {}),
    ...(current.stored?.cipher
      ? { encryptedKey: current.stored.cipher, credentialGeneration: current.stored.generation }
      : {}),
    ...(current.stored?.selfHostedTokenCipher
      ? {
          selfHostedEncryptedToken: current.stored.selfHostedTokenCipher,
          selfHostedCredentialGeneration: current.stored.selfHostedCredentialGeneration,
        }
      : {}),
  });
}
export function assertDocumentParserConfigCurrent(snapshot: DocumentParserConfigSnapshot): void {
  if (state().revision !== snapshot.revision) throw new MineruConfigError('stale');
}
export function documentParserSnapshotKey(snapshot: DocumentParserConfigSnapshot): string {
  if (snapshot.mode !== 'online' || !snapshot.encryptedKey)
    throw new MineruConfigError('protection');
  try {
    const key = codec.decrypt(snapshot.encryptedKey);
    if (!key) throw new MineruConfigError('protection');
    return key;
  } catch {
    throw new MineruConfigError('protection');
  }
}
export function documentParserSnapshotSelfHostedToken(
  snapshot: DocumentParserConfigSnapshot,
): string | undefined {
  if (snapshot.mode !== 'self_hosted' || !snapshot.selfHostedEncryptedToken) return undefined;
  try {
    const token = codec.decrypt(snapshot.selfHostedEncryptedToken);
    if (!token) throw new MineruConfigError('protection');
    return token;
  } catch {
    throw new MineruConfigError('protection');
  }
}
export interface PreparedDocParserWrite {
  commit(): void;
  release(): void;
}
/** Lock lifetime includes aggregate preflight and commit. No retry or stale-lock stealing. */
export function prepareDocParserConfigWrite(
  input:
    | { v2: DocParserV2Save; legacy?: DocParserConfig }
    | { legacy: DocParserConfig; compatibilityOnly?: boolean },
): PreparedDocParserWrite {
  let parsed: DocParserV2Save | undefined;
  let legacy: DocParserConfig | undefined;
  if ('v2' in input) {
    const checked = docParserV2SaveSchema.safeParse(input.v2);
    if (!checked.success) throw new MineruConfigError('invalid');
    parsed = checked.data;
    if (input.legacy !== undefined) legacy = docParserConfigSchema.parse(input.legacy);
  } else {
    legacy = docParserConfigSchema.parse(input.legacy);
  }
  const target = filename();
  const lock = `${target}.lock`;
  let fd: number;
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    fd = openSync(lock, 'wx', 0o600);
  } catch (error) {
    throw new MineruConfigError((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'busy' : 'io');
  }
  const lockIdentity = (() => {
    try {
      return fstatSync(fd);
    } catch {
      try {
        closeSync(fd);
      } catch {
        /* close failed; the lock remains fail-closed */
      }
      throw new MineruConfigError('io');
    }
  })();
  let released = false;
  let closeAttempted = false;
  const closeOwnedDescriptor = (): void => {
    if (closeAttempted) return;
    closeAttempted = true;
    closeSync(fd);
  };
  const release = (): void => {
    if (released) return;
    released = true;
    // Only this descriptor's exclusive lock is released; no age/PID-based recovery.
    try {
      const identity = lstatSync(lock);
      if (identity.dev !== lockIdentity.dev || identity.ino !== lockIdentity.ino)
        throw new MineruConfigError('io');
      closeOwnedDescriptor();
      unlinkSync(lock);
    } catch {
      try {
        closeOwnedDescriptor();
      } catch {
        /* close disposition is uncertain; never retry */
      }
      throw new MineruConfigError('io');
    }
  };
  try {
    writeSync(fd, randomUUID());
    fsyncSync(fd);
    const basis = state();
    let text: string | undefined;
    if (parsed) {
      if (parsed.expectedRevision !== basis.revision) throw new MineruConfigError('stale');
      const compatibility = basis.kind === 'legacy' ? basis.legacy : basis.stored?.legacy;
      if (legacy?.type && !same(legacy, compatibility)) throw new MineruConfigError('migration');
      if (basis.kind === 'legacy' && basis.legacy?.type) {
        if (parsed.migration?.expectedLegacyFingerprint !== basis.revision)
          throw new MineruConfigError('migration');
      } else if (parsed.migration) throw new MineruConfigError('migration');
      const previous = basis.stored;
      const nextSelfHostedBaseUrl =
        parsed.selfHosted !== undefined
          ? parsed.selfHosted.baseUrl || undefined
          : previous?.selfHostedBaseUrl;
      const next: Stored = {
        mode: parsed.mode,
        local: parsed.local,
        online: parsed.online,
        ...(previous?.cipher ? { cipher: previous.cipher } : {}),
        ...(previous?.generation ? { generation: previous.generation } : {}),
        ...(nextSelfHostedBaseUrl ? { selfHostedBaseUrl: nextSelfHostedBaseUrl } : {}),
        ...(previous?.selfHostedTokenCipher
          ? { selfHostedTokenCipher: previous.selfHostedTokenCipher }
          : {}),
        ...(previous?.selfHostedCredentialGeneration
          ? { selfHostedCredentialGeneration: previous.selfHostedCredentialGeneration }
          : {}),
        ...(previous?.legacy ? { legacy: previous.legacy, fingerprint: previous.fingerprint } : {}),
        ...(basis.legacy?.type ? { legacy: basis.legacy, fingerprint: basis.revision } : {}),
      };
      // Invalid framing/size/UTF-8 cannot prove credential absence. Require explicit clear or replacement.
      if (
        basis.kind === 'invalid' &&
        (parsed.onlineApiKey === undefined || parsed.onlineApiKey === '')
      )
        throw new MineruConfigError('invalid');
      if (
        basis.kind === 'invalid' &&
        basis.selfHostedTokenPresent &&
        (parsed.selfHosted?.authToken === undefined || parsed.selfHosted.authToken === '')
      ) {
        throw new MineruConfigError('invalid');
      }
      if (parsed.onlineApiKey === null) {
        if (next.cipher || basis.cipherPresent || basis.kind === 'invalid') {
          delete next.cipher;
          next.generation = randomUUID();
        }
      } else if (parsed.onlineApiKey) {
        try {
          next.cipher = codec.encrypt(parsed.onlineApiKey);
          next.generation = randomUUID();
        } catch {
          throw new MineruConfigError('protection');
        }
      }
      if (parsed.selfHosted?.authToken === null) {
        if (
          next.selfHostedTokenCipher ||
          basis.selfHostedTokenPresent ||
          basis.kind === 'invalid'
        ) {
          delete next.selfHostedTokenCipher;
          next.selfHostedCredentialGeneration = randomUUID();
        }
      } else if (parsed.selfHosted?.authToken) {
        try {
          next.selfHostedTokenCipher = codec.encrypt(parsed.selfHosted.authToken);
          next.selfHostedCredentialGeneration = randomUUID();
        } catch {
          throw new MineruConfigError('protection');
        }
      }
      if (!same(previous, next)) text = serialize(next);
    } else if ('compatibilityOnly' in input && input.compatibilityOnly) {
      // An untouched parser on the aggregate is a compatibility echo, never
      // implicit clear, repair, migration or a pair-only rewrite.
      const compatibility = basis.kind === 'legacy' ? basis.legacy : basis.stored?.legacy;
      if (legacy?.type && !same(legacy, compatibility)) throw new MineruConfigError('migration');
    } else if (basis.kind === 'v2') {
      if (legacy?.type && !same(legacy, basis.stored?.legacy))
        throw new MineruConfigError('migration');
    } else if (basis.kind === 'invalid') {
      if (legacy?.type) throw new MineruConfigError('migration');
    } else if (!same(basis.legacy, legacy)) {
      if (legacy?.type && !legacyOrigin(legacy)) throw new MineruConfigError('invalid');
      text = stringifyFlatYaml(
        legacy?.type ? { type: legacy.type, baseUrl: flatQuoted(legacy.baseUrl!) } : {},
      );
      if (Buffer.byteLength(text) > MAX_BYTES) throw new MineruConfigError('invalid');
    }
    let committed = false;
    return {
      release,
      commit() {
        if (released || committed) throw new MineruConfigError('io');
        if (state().revision !== basis.revision) throw new MineruConfigError('stale');
        if (text !== undefined) {
          try {
            atomicWriteFileSync(target, text, 'utf-8');
          } catch {
            throw new MineruConfigError('io');
          }
        }
        committed = true;
      },
    };
  } catch (error) {
    release();
    if (error instanceof MineruConfigError) throw error;
    throw new MineruConfigError('io');
  }
}

// ── Merged compatibility projection & explicit legacy health probe (formerly docParserConfig.ts) ──

/** Compatibility projection only; invalid configuration cannot execute. */
export function readDocParserConfig(): DocParserConfig {
  return readLegacyDocParserConfig();
}

/** Old application writers cooperate with the v2 sidecar lock. */
export function writeDocParserConfig(config: DocParserConfig): void {
  const prepared = prepareDocParserConfigWrite({ legacy: config });
  try {
    prepared.commit();
  } finally {
    prepared.release();
  }
}

export const DOC_PARSER_PROBE_TIMEOUT_MS = 2_000;

export interface DocParserProbeResult {
  ok: boolean;
  /** Echo of the configured kind — present only when a config exists. */
  kind?: DocParserKind;
  /** Failure detail (settings-page health lamp / handler degrade note). */
  detail?: string;
}

export interface DocParserProbeFetcher {
  (
    url: string,
    init: { method?: string; headers?: Record<string, string> },
    opts: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number }>;
}

const defaultProbeFetch: DocParserProbeFetcher = async (url, init, opts) => {
  const res = await netFetch(url, { ...init, signal: opts.signal }, { timeoutMs: opts.timeoutMs });
  return { ok: res.ok, status: res.status };
};

export interface ProbeDocParserOpts {
  /** Bypass the per-process cache (settings-page refresh button). */
  force?: boolean;
  signal?: AbortSignal;
  /** Injectable fetcher (tests); defaults to netFetch. */
  fetcher?: DocParserProbeFetcher;
  /** Injectable config (tests); defaults to the sidecar read. */
  config?: DocParserConfig;
}

let probeCache: { key: string; result: DocParserProbeResult } | undefined;

const defaultSelfHostedProbeFetch: DocParserProbeFetcher = async (url, init, opts) => {
  const res = await netFetch(
    url,
    { ...init, signal: opts.signal },
    {
      timeoutMs: opts.timeoutMs,
      strictRedirect: true,
      guard: async (hop) => {
        if (hop !== url) throw new Error('mineru-probe-redirect-refused');
      },
    },
  );
  return { ok: res.ok, status: res.status };
};

export async function probeSelfHostedMineruHealth(
  opts: Omit<ProbeDocParserOpts, 'config'> = {},
): Promise<DocParserProbeResult> {
  let current: State;
  try {
    current = state();
  } catch {
    return { ok: false, kind: 'mineru', detail: '无法读取自建 MinerU 配置' };
  }
  const baseUrl = current.kind === 'v2' ? current.stored?.selfHostedBaseUrl : undefined;
  if (!baseUrl) return { ok: false, kind: 'mineru', detail: '未配置自建 MinerU 服务地址' };
  if (!toSelfHostedHostPort(baseUrl))
    return { ok: false, kind: 'mineru', detail: '自建 MinerU 服务地址不受信任或已被拦截' };
  let authToken: string | undefined;
  if (current.stored?.selfHostedTokenCipher) {
    try {
      authToken = codec.decrypt(current.stored.selfHostedTokenCipher);
      if (!authToken) return { ok: false, kind: 'mineru', detail: '自建 MinerU 鉴权令牌不可读' };
    } catch {
      return { ok: false, kind: 'mineru', detail: '自建 MinerU 鉴权令牌无法解密' };
    }
  }
  const key = `self_hosted|${baseUrl}|${current.stored?.selfHostedCredentialGeneration ?? ''}`;
  if (!opts.force && probeCache?.key === key) return probeCache.result;
  const fetcher = opts.fetcher ?? defaultSelfHostedProbeFetch;
  const base = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = authToken ? { Authorization: `Bearer ${authToken}` } : {};
  let result: DocParserProbeResult;
  try {
    const res = await fetcher(
      `${base}/v1/health`,
      { method: 'GET', headers },
      { signal: opts.signal, timeoutMs: DOC_PARSER_PROBE_TIMEOUT_MS },
    );
    result = res.ok
      ? { ok: true, kind: 'mineru' }
      : { ok: false, kind: 'mineru', detail: `端点健康检查返回 HTTP ${res.status}` };
  } catch (err) {
    const rawDetail = err instanceof Error ? err.message : String(err);
    result = {
      ok: false,
      kind: 'mineru',
      detail: authToken && rawDetail.includes(authToken) ? '端点连接失败' : rawDetail,
    };
  }
  probeCache = { key, result };
  return result;
}

export async function probeDocParser(opts: ProbeDocParserOpts = {}): Promise<DocParserProbeResult> {
  if (!opts.config) {
    try {
      const current = state();
      if (current.kind === 'v2' && current.stored?.mode === 'self_hosted') {
        return probeSelfHostedMineruHealth(opts);
      }
    } catch {
      // Fall through to legacy read path.
    }
  }

  const config = opts.config ?? readDocParserConfig();
  if (!config.type || !config.baseUrl) {
    return { ok: false, detail: '未配置文档解析端点（使用内置解析）' };
  }

  const key = `${config.type}|${config.baseUrl}`;
  if (!opts.force && probeCache?.key === key) return probeCache.result;

  const fetcher = opts.fetcher ?? defaultProbeFetch;
  const base = config.baseUrl.replace(/\/+$/, '');
  let result: DocParserProbeResult;
  try {
    const res = await fetcher(
      `${base}/health`,
      { method: 'GET' },
      { signal: opts.signal, timeoutMs: DOC_PARSER_PROBE_TIMEOUT_MS },
    );
    result = res.ok
      ? { ok: true, kind: config.type }
      : { ok: false, kind: config.type, detail: `端点健康检查返回 HTTP ${res.status}` };
  } catch (err) {
    result = {
      ok: false,
      kind: config.type,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  probeCache = { key, result };
  return result;
}

/** Clear the per-process probe cache (settings refresh / tests). */
export function resetDocParserProbe(): void {
  probeCache = undefined;
}
