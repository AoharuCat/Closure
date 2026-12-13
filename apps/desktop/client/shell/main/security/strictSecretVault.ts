import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, type Stats } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  notifySecretRevealed,
  registerSecretRevealObserver,
  type SecretRevealObserver,
} from './secretRevealBus';
import {
  StrictSecretVaultError,
  createVaultUnavailableError,
  getOsEncryptionDiagnostics,
  isStrongOsEncryptionAvailable,
  requireStrongBackend,
  type OsEncryptionDiagnostics,
  type OsEncryptionDiagnosticsReason,
  type OsEncryptionProbeOptions,
  type OsEncryptionRemediationCode,
  type StrictSecretStorageBackend,
  type StrictSecretVaultErrorCode,
} from './strictSecretVaultDiagnostics';

/**
 * Unified Fail-Closed OS Credential Vault (Closure 0.5.0 Wave A1).
 *
 * Single source of truth for:
 * - Strong OS keyring availability detection (rejects Linux `basic_text` / `unknown` backends)
 * - Versioned ciphertext framing (`csv1:<base64>`) with legacy read compatibility
 * - Fail-Closed encryption/decryption (never silently degrades to plaintext-on-disk)
 * - Explicit RAM-only session ephemeral secret store when OS keyring is unavailable
 * - Vault file safety guards (`lstat` non-symlink, regular file, size cap, POSIX `0o600` mode)
 * - Post-condition DTO secret redaction assertion & decrypted-secret observer hook for log scrubbing
 */

export const STRICT_VAULT_CIPHERTEXT_PREFIX = 'csv1:';
export const DEFAULT_VAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const VAULT_FILE_MODE = 0o600;
export const VAULT_DIR_MODE = 0o700;

export {
  StrictSecretVaultError,
  createVaultUnavailableError,
  getOsEncryptionDiagnostics,
  isStrongOsEncryptionAvailable,
  type OsEncryptionDiagnostics,
  type OsEncryptionDiagnosticsReason,
  type OsEncryptionProbeOptions,
  type OsEncryptionRemediationCode,
  type StrictSecretStorageBackend,
  type StrictSecretVaultErrorCode,
};

export interface EncryptSecretOptions extends OsEncryptionProbeOptions {
  /**
   * When true, returns canonical raw Base64 without the `csv1:` header.
   * Reserved strictly for callers whose outer JSON schema already enforces a
   * versioned envelope (e.g., Google ADC `{ version: 2, ciphertext }`).
   */
  readonly rawBase64?: boolean;
}

export interface DecryptSecretOptions extends OsEncryptionProbeOptions {
  /**
   * Accept unprefixed canonical Base64 ciphertexts from legacy encrypted stores
   * (e.g., pre-vault `openrouter-oauth.json` or `google-credentials/*.json`).
   * Electron `v10`/`v11` raw Base64 ciphertexts are always recognized and
   * decrypted strictly regardless of this flag.
   */
  readonly acceptLegacyRawBase64?: boolean;
  /**
   * Read-only migration compatibility for legacy hand-edited YAML files whose
   * value is neither `csv1:` nor a recognized `v10`/`v11` safeStorage payload.
   * NEVER permitted on write paths.
   */
  readonly allowLegacyPlaintextRead?: boolean;
}

export interface VaultFileReadOptions {
  readonly maxBytes?: number;
}

export interface VaultFileWriteOptions {
  readonly mode?: number;
  readonly dirMode?: number;
}

export { registerSecretRevealObserver, type SecretRevealObserver };

function isCanonicalBase64(value: string): boolean {
  if (!value || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const buf = Buffer.from(value, 'base64');
  return buf.length > 0 && buf.toString('base64') === value;
}

/** True when `value` carries the StrictSecretVault v1 versioned ciphertext header. */
export function isVersionedVaultCiphertext(value: string): boolean {
  return value.startsWith(STRICT_VAULT_CIPHERTEXT_PREFIX);
}

/** True when `value` is a canonical raw Base64 Electron safeStorage `v10`/`v11` payload. */
export function isLegacyElectronSafeStorageBase64(value: string): boolean {
  if (!value || !isCanonicalBase64(value)) return false;
  const buf = Buffer.from(value, 'base64');
  const prefix = buf.subarray(0, 3).toString('utf8');
  return prefix === 'v10' || prefix === 'v11';
}

/**
 * Fail-Closed secret encryption. Never degrades to plaintext.
 * Emits versioned `csv1:<canonical-base64>` unless `rawBase64: true` is opted in.
 */
export function encryptSecret(plaintext: string, options: EncryptSecretOptions = {}): string {
  if (!plaintext) return '';
  const backend = requireStrongBackend(options);
  let encrypted: Buffer;
  try {
    encrypted = backend.encryptString(plaintext);
  } catch {
    throw new StrictSecretVaultError(
      'VAULT_IO_FAILED',
      'Failed to encrypt secret with OS credential storage.',
    );
  }
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    throw new StrictSecretVaultError(
      'VAULT_IO_FAILED',
      'OS credential storage returned empty ciphertext.',
    );
  }
  notifySecretRevealed(plaintext);
  const b64 = encrypted.toString('base64');
  return options.rawBase64 ? b64 : `${STRICT_VAULT_CIPHERTEXT_PREFIX}${b64}`;
}

/**
 * Fail-Closed secret decryption supporting:
 * 1. `csv1:<base64>` versioned vault payloads (always strict)
 * 2. Legacy raw Base64 Electron `v10`/`v11` payloads (always strict)
 * 3. Optional `acceptLegacyRawBase64` for existing encrypted JSON stores
 * 4. Optional `allowLegacyPlaintextRead` for read-only migration of legacy hand-edited YAML
 */
export function decryptSecret(payload: string, options: DecryptSecretOptions = {}): string {
  if (!payload) return '';

  if (isVersionedVaultCiphertext(payload)) {
    const rawB64 = payload.slice(STRICT_VAULT_CIPHERTEXT_PREFIX.length);
    if (!isCanonicalBase64(rawB64)) {
      throw new StrictSecretVaultError(
        'VAULT_INVALID_CIPHERTEXT',
        'Stored secret has an invalid versioned ciphertext payload.',
      );
    }
    const backend = requireStrongBackend(options);
    try {
      const plaintext = backend.decryptString(Buffer.from(rawB64, 'base64'));
      notifySecretRevealed(plaintext);
      return plaintext;
    } catch (err) {
      if (err instanceof StrictSecretVaultError) throw err;
      throw new StrictSecretVaultError(
        'VAULT_DECRYPTION_FAILED',
        'Stored secret cannot be decrypted by this application profile.',
      );
    }
  }

  if (isLegacyElectronSafeStorageBase64(payload)) {
    const backend = requireStrongBackend(options);
    try {
      const plaintext = backend.decryptString(Buffer.from(payload, 'base64'));
      notifySecretRevealed(plaintext);
      return plaintext;
    } catch (err) {
      if (err instanceof StrictSecretVaultError) throw err;
      throw new StrictSecretVaultError(
        'VAULT_DECRYPTION_FAILED',
        'Stored secret cannot be decrypted by this application profile.',
      );
    }
  }

  if (options.acceptLegacyRawBase64) {
    if (!isCanonicalBase64(payload)) {
      throw new StrictSecretVaultError(
        'VAULT_INVALID_CIPHERTEXT',
        'Stored secret payload is not valid canonical Base64 ciphertext.',
      );
    }
    const backend = requireStrongBackend(options);
    try {
      const plaintext = backend.decryptString(Buffer.from(payload, 'base64'));
      notifySecretRevealed(plaintext);
      return plaintext;
    } catch (err) {
      if (err instanceof StrictSecretVaultError) throw err;
      throw new StrictSecretVaultError(
        'VAULT_DECRYPTION_FAILED',
        'Stored secret cannot be decrypted by this application profile.',
      );
    }
  }

  if (options.allowLegacyPlaintextRead) {
    notifySecretRevealed(payload);
    return payload;
  }

  throw new StrictSecretVaultError(
    'VAULT_INVALID_CIPHERTEXT',
    'Stored secret is missing a recognized encrypted envelope.',
  );
}

/** Fail-Closed Buffer encryption for binary-framed stores (e.g. ChatGPT OAuth store). */
export function encryptSecretBuffer(
  plaintext: string,
  options: OsEncryptionProbeOptions = {},
): Buffer {
  const backend = requireStrongBackend(options);
  try {
    const encrypted = backend.encryptString(plaintext);
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      throw new StrictSecretVaultError(
        'VAULT_IO_FAILED',
        'OS credential storage returned empty ciphertext buffer.',
      );
    }
    notifySecretRevealed(plaintext);
    return encrypted;
  } catch (err) {
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError(
      'VAULT_IO_FAILED',
      'Failed to encrypt secret buffer with OS credential storage.',
    );
  }
}

/** Fail-Closed Buffer decryption for binary-framed stores (e.g. ChatGPT OAuth store). */
export function decryptSecretBuffer(
  ciphertext: Buffer,
  options: OsEncryptionProbeOptions = {},
): string {
  const backend = requireStrongBackend(options);
  if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0) {
    throw new StrictSecretVaultError(
      'VAULT_INVALID_CIPHERTEXT',
      'Ciphertext buffer is empty or invalid.',
    );
  }
  try {
    const plaintext = backend.decryptString(ciphertext);
    notifySecretRevealed(plaintext);
    return plaintext;
  } catch (err) {
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError(
      'VAULT_DECRYPTION_FAILED',
      'Stored secret buffer cannot be decrypted by this application profile.',
    );
  }
}

// ── Session-Only In-Memory Ephemeral Secret Store (Zero Disk Persistence) ──

/**
 * Explicit RAM-only secret store used ONLY when the user opts into a
 * session-only credential while OS keyring encryption is unavailable.
 * Never persists to disk.
 */
export class SessionEphemeralSecretStore {
  private readonly entries = new Map<string, string>();

  private compositeKey(namespace: string, key: string): string {
    return `${namespace}\u0000${key}`;
  }

  set(namespace: string, key: string, secret: string): void {
    const trimmed = secret;
    if (!trimmed) {
      this.entries.delete(this.compositeKey(namespace, key));
      return;
    }
    notifySecretRevealed(trimmed);
    this.entries.set(this.compositeKey(namespace, key), trimmed);
  }

  get(namespace: string, key: string): string | undefined {
    return this.entries.get(this.compositeKey(namespace, key));
  }

  has(namespace: string, key: string): boolean {
    return this.entries.has(this.compositeKey(namespace, key));
  }

  delete(namespace: string, key: string): boolean {
    return this.entries.delete(this.compositeKey(namespace, key));
  }

  clearNamespace(namespace: string): void {
    const prefix = `${namespace}\u0000`;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }

  clearAll(): void {
    this.entries.clear();
  }
}

export function createSessionEphemeralSecretStore(): SessionEphemeralSecretStore {
  return new SessionEphemeralSecretStore();
}

export const sessionEphemeralSecrets = createSessionEphemeralSecretStore();

// ── Vault File Safety Guards (`lstat` non-symlink + `0o600` permissions) ──

function validateVaultStat(stat: Stats, maxBytes: number): void {
  if (stat.isSymbolicLink()) {
    throw new StrictSecretVaultError(
      'VAULT_SYMLINK_REJECTED',
      'Refusing to access a symbolic link for credential storage.',
    );
  }
  if (!stat.isFile()) {
    throw new StrictSecretVaultError(
      'VAULT_FILE_UNSAFE',
      'Credential storage target must be a regular file.',
    );
  }
  if (stat.size > maxBytes) {
    throw new StrictSecretVaultError(
      'VAULT_FILE_TOO_LARGE',
      'Credential storage file exceeds maximum allowed size.',
    );
  }
}

function validateVaultDirStat(stat: Stats): void {
  if (stat.isSymbolicLink()) {
    throw new StrictSecretVaultError(
      'VAULT_SYMLINK_REJECTED',
      'Refusing to access a symbolic link credential directory.',
    );
  }
  if (!stat.isDirectory()) {
    throw new StrictSecretVaultError(
      'VAULT_FILE_UNSAFE',
      'Credential storage parent path must be a directory.',
    );
  }
}

export function assertSafeVaultFilePathSync(
  filePath: string,
  options: { allowMissing?: boolean; maxBytes?: number; checkParentDir?: boolean } = {},
): Stats | null {
  const maxBytes = options.maxBytes ?? DEFAULT_VAULT_MAX_FILE_BYTES;
  if (options.checkParentDir) {
    const parent = path.dirname(filePath);
    if (existsSync(parent)) {
      validateVaultDirStat(lstatSync(parent));
    }
  }
  let stat: Stats;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && options.allowMissing) {
      return null;
    }
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError(
      'VAULT_IO_FAILED',
      'Failed to inspect credential file metadata.',
    );
  }
  validateVaultStat(stat, maxBytes);
  return stat;
}

export async function assertSafeVaultFilePath(
  filePath: string,
  options: { allowMissing?: boolean; maxBytes?: number; checkParentDir?: boolean } = {},
): Promise<Stats | null> {
  const maxBytes = options.maxBytes ?? DEFAULT_VAULT_MAX_FILE_BYTES;
  if (options.checkParentDir) {
    const parent = path.dirname(filePath);
    try {
      validateVaultDirStat(await fsPromises.lstat(parent));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        if (err instanceof StrictSecretVaultError) throw err;
        throw new StrictSecretVaultError(
          'VAULT_IO_FAILED',
          'Failed to inspect credential directory metadata.',
        );
      }
    }
  }
  let stat: Stats;
  try {
    stat = await fsPromises.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && options.allowMissing) {
      return null;
    }
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError(
      'VAULT_IO_FAILED',
      'Failed to inspect credential file metadata.',
    );
  }
  validateVaultStat(stat, maxBytes);
  return stat;
}

/** Read a vault file synchronously after enforcing `lstat` non-symlink, regular-file, and size checks. */
export function readVaultFileSync(
  filePath: string,
  options: VaultFileReadOptions = {},
): string | null {
  const stat = assertSafeVaultFilePathSync(filePath, {
    allowMissing: true,
    maxBytes: options.maxBytes,
    checkParentDir: true,
  });
  if (!stat) return null;
  try {
    return readFileSync(filePath, 'utf-8');
  } catch (err) {
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError('VAULT_IO_FAILED', 'Failed to read credential file.');
  }
}

/**
 * Write a vault file atomically after checking `lstat` non-symlink on both
 * target and parent directory, then enforcing `0o600` file permissions.
 */
export function writeVaultFileSync(
  filePath: string,
  content: string,
  options: VaultFileWriteOptions = {},
): void {
  const dir = path.dirname(filePath);
  const dirMode = options.dirMode ?? VAULT_DIR_MODE;
  const fileMode = options.mode ?? VAULT_FILE_MODE;

  if (existsSync(dir)) {
    validateVaultDirStat(lstatSync(dir));
  } else {
    mkdirSync(dir, { recursive: true, mode: dirMode });
    try {
      chmodSync(dir, dirMode);
    } catch {
      // Best-effort on filesystems without POSIX mode bits.
    }
  }

  assertSafeVaultFilePathSync(filePath, { allowMissing: true });

  try {
    atomicWriteFileSync(filePath, content, { encoding: 'utf-8', mode: fileMode });
  } catch (err) {
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError('VAULT_IO_FAILED', 'Failed to persist credential file.');
  }
}

/** Async vault file reader with `lstat` non-symlink and size checks. */
export async function readVaultFile(
  filePath: string,
  options: VaultFileReadOptions = {},
): Promise<string | null> {
  const stat = await assertSafeVaultFilePath(filePath, {
    allowMissing: true,
    maxBytes: options.maxBytes,
    checkParentDir: true,
  });
  if (!stat) return null;
  try {
    return await fsPromises.readFile(filePath, 'utf-8');
  } catch (err) {
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError('VAULT_IO_FAILED', 'Failed to read credential file.');
  }
}

/** Async atomic vault file writer with `lstat` non-symlink and `0o600` permissions. */
export async function writeVaultFile(
  filePath: string,
  content: string,
  options: VaultFileWriteOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  const dirMode = options.dirMode ?? VAULT_DIR_MODE;
  const fileMode = options.mode ?? VAULT_FILE_MODE;

  try {
    const dirStat = await fsPromises.lstat(dir);
    validateVaultDirStat(dirStat);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      await fsPromises.mkdir(dir, { recursive: true, mode: dirMode });
      await fsPromises.chmod(dir, dirMode).catch(() => undefined);
    } else if (err instanceof StrictSecretVaultError) {
      throw err;
    } else {
      throw new StrictSecretVaultError(
        'VAULT_IO_FAILED',
        'Failed to inspect credential directory before write.',
      );
    }
  }

  await assertSafeVaultFilePath(filePath, { allowMissing: true });

  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fsPromises.writeFile(tempPath, content, { encoding: 'utf-8', mode: fileMode });
    await fsPromises.chmod(tempPath, fileMode).catch(() => undefined);
    await fsPromises.rename(tempPath, filePath);
    await fsPromises.chmod(filePath, fileMode).catch(() => undefined);
  } catch (err) {
    await fsPromises.rm(tempPath, { force: true }).catch(() => undefined);
    if (err instanceof StrictSecretVaultError) throw err;
    throw new StrictSecretVaultError('VAULT_IO_FAILED', 'Failed to persist credential file.');
  }
}

// ── Post-Condition DTO Secret Leak Assertion ──

const DEFAULT_FORBIDDEN_DTO_KEYS = new Set([
  'password',
  'proxyPassword',
  'encryptedPassword',
  'rawToken',
  'rawKey',
  'apiKey',
  'encryptedApiKey',
  'refreshToken',
  'accessToken',
]);

const KNOWN_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bpst-[A-Za-z0-9_-]{12,}/,
  /\bsk-or-[A-Za-z0-9._-]+/i,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9._-]{16,}/,
  /\bcsv1:[A-Za-z0-9+/=]{16,}/,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/i,
];

export interface DtoLeakCheckOptions {
  readonly knownSecrets?: Iterable<string | null | undefined>;
  readonly forbiddenKeys?: Iterable<string>;
}

/**
 * Hard post-condition assertion for IPC / iframe projection DTOs.
 * Throws `StrictSecretVaultError('VAULT_SECRET_LEAK_DETECTED')` if any
 * forbidden credential key exists on the object graph or if any known secret /
 * credential token pattern appears in the serialized DTO.
 */
export function assertNoSecretLeakInDto(dto: unknown, options: DtoLeakCheckOptions = {}): void {
  const forbidden = options.forbiddenKeys
    ? new Set(options.forbiddenKeys)
    : DEFAULT_FORBIDDEN_DTO_KEYS;

  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (forbidden.has(key) && value !== undefined) {
        throw new StrictSecretVaultError(
          'VAULT_SECRET_LEAK_DETECTED',
          `DTO secret redaction invariant violated: forbidden key "${key}" present.`,
        );
      }
      walk(value);
    }
  };
  walk(dto);

  const serialized = JSON.stringify(dto);
  if (!serialized) return;

  if (options.knownSecrets) {
    for (const candidate of options.knownSecrets) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (trimmed.length >= 4 && serialized.includes(trimmed)) {
        throw new StrictSecretVaultError(
          'VAULT_SECRET_LEAK_DETECTED',
          'DTO secret redaction invariant violated: known secret value leaked.',
        );
      }
    }
  }

  for (const pattern of KNOWN_SECRET_VALUE_PATTERNS) {
    if (pattern.test(serialized)) {
      throw new StrictSecretVaultError(
        'VAULT_SECRET_LEAK_DETECTED',
        'DTO secret redaction invariant violated: credential token pattern detected.',
      );
    }
  }
}

// ── Facade Object (`StrictSecretVault`) ──

export class StrictSecretVault {
  readonly ephemeral: SessionEphemeralSecretStore;
  private readonly probeOptions: OsEncryptionProbeOptions;

  constructor(
    options: OsEncryptionProbeOptions & { ephemeral?: SessionEphemeralSecretStore } = {},
  ) {
    this.probeOptions = {
      ...(options.storage ? { storage: options.storage } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.strictLinuxBackendAllowlist !== undefined
        ? { strictLinuxBackendAllowlist: options.strictLinuxBackendAllowlist }
        : {}),
    };
    this.ephemeral = options.ephemeral ?? sessionEphemeralSecrets;
  }

  isAvailable(): boolean {
    return isStrongOsEncryptionAvailable(this.probeOptions);
  }

  diagnostics(): OsEncryptionDiagnostics {
    return getOsEncryptionDiagnostics(this.probeOptions);
  }

  encryptSecret(
    plaintext: string,
    options: Omit<EncryptSecretOptions, keyof OsEncryptionProbeOptions> = {},
  ): string {
    return encryptSecret(plaintext, { ...this.probeOptions, ...options });
  }

  decryptSecret(
    payload: string,
    options: Omit<DecryptSecretOptions, keyof OsEncryptionProbeOptions> = {},
  ): string {
    return decryptSecret(payload, { ...this.probeOptions, ...options });
  }

  encryptBuffer(plaintext: string): Buffer {
    return encryptSecretBuffer(plaintext, this.probeOptions);
  }

  decryptBuffer(ciphertext: Buffer): string {
    return decryptSecretBuffer(ciphertext, this.probeOptions);
  }

  readFileSync(filePath: string, options?: VaultFileReadOptions): string | null {
    return readVaultFileSync(filePath, options);
  }

  writeFileSync(filePath: string, content: string, options?: VaultFileWriteOptions): void {
    writeVaultFileSync(filePath, content, options);
  }

  readFile(filePath: string, options?: VaultFileReadOptions): Promise<string | null> {
    return readVaultFile(filePath, options);
  }

  writeFile(filePath: string, content: string, options?: VaultFileWriteOptions): Promise<void> {
    return writeVaultFile(filePath, content, options);
  }

  assertNoSecretLeak(dto: unknown, options?: DtoLeakCheckOptions): void {
    assertNoSecretLeakInDto(dto, options);
  }
}

export function createStrictSecretVault(
  options?: OsEncryptionProbeOptions & { ephemeral?: SessionEphemeralSecretStore },
): StrictSecretVault {
  return new StrictSecretVault(options);
}

export const strictSecretVault = createStrictSecretVault();
