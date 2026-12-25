import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CodexCliError } from '@closure/model-protocols/codex-cli';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { createCodexAuthenticationRoot, secureCodexAuthenticationRoot } from './authentication';

export interface CodexManagedSecretCodec {
  available(): boolean;
  encrypt(plaintext: string): Buffer;
  decrypt(ciphertext: Buffer): string;
}
export interface StoredManagedAuth {
  v: 1;
  epoch: string;
  source: string;
  sourceRealPath: string;
  sourceWitness: string;
  generation: number;
  pending: string | null;
  document: unknown;
}
export const managedReferenceKey = (source: string): string =>
  createHash('sha256')
    .update(
      process.platform === 'win32' ? path.resolve(source).toLowerCase() : path.resolve(source),
    )
    .digest('hex');
export class CodexManagedAuthStore {
  private root?: string;
  private opening?: Promise<void>;
  private marker?: Buffer;
  private rootMarker?: Buffer;
  private identity?: { dev: bigint; ino: bigint };
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly directory: string,
    private readonly codec: CodexManagedSecretCodec,
    private readonly namespace:
      | 'codex-managed-auth'
      | 'codex-dedicated-auth' = 'codex-managed-auth',
  ) {}
  private async ready(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    let available = false;
    try {
      available = this.codec.available();
    } catch {
      /* Typed refusal only. */
    }
    if (!available) throw new CodexCliError('codex-managed-auth-encryption-unavailable');
    this.opening ??= this.initialize(signal).catch((error) => {
      this.opening = undefined;
      throw error;
    });
    await this.opening;
    if (signal?.aborted) throw signal.reason;
    const stat = await lstat(this.root!, { bigint: true });
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.dev !== this.identity!.dev ||
      stat.ino !== this.identity!.ino ||
      (await realpath(this.root!)) !== this.root!
    ) {
      throw new CodexCliError('codex-managed-auth-store-ownership-changed');
    }
    for (const [name, expected] of [
      ['.closure-managed-store-v1', this.marker!],
      ['.closure-auth-root-owner', this.rootMarker!],
    ] as const) {
      const file = path.join(this.root!, name),
        markerStat = await lstat(file);
      if (
        !markerStat.isFile() ||
        markerStat.isSymbolicLink() ||
        markerStat.size > 1024 ||
        (await realpath(file)) !== file ||
        !(await readFile(file)).equals(expected)
      )
        throw new CodexCliError('codex-managed-auth-store-marker-invalid');
    }
    const inventory = await readdir(this.root!, { withFileTypes: true });
    if (
      inventory.length > 256 ||
      inventory.some(
        (item) =>
          !item.isFile() ||
          item.isSymbolicLink() ||
          (!['.closure-managed-store-v1', '.closure-auth-root-owner'].includes(item.name) &&
            !/^[0-9a-f]{64}(?:\.[0-9a-f-]{36}\.tmp|\.bin)$/.test(item.name)),
      )
    ) {
      throw new CodexCliError('codex-managed-auth-store-inventory-invalid');
    }
  }
  private async initialize(signal?: AbortSignal): Promise<void> {
    if (path.basename(this.directory) !== this.namespace || !path.isAbsolute(this.directory))
      throw new CodexCliError('codex-managed-auth-store-path-invalid');
    const parent = await realpath(path.dirname(this.directory));
    this.root = path.join(parent, this.namespace);
    let present = true;
    try {
      await lstat(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      present = false;
    }
    if (!present) {
      const created = await createCodexAuthenticationRoot(parent, signal, this.namespace);
      if (created !== this.root) throw new CodexCliError('codex-managed-auth-store-path-invalid');
      await writeFile(
        path.join(this.root, '.closure-managed-store-v1'),
        JSON.stringify({ v: 1, owner: 'closure-codex-managed-auth', nonce: randomUUID() }),
        { flag: 'wx', mode: 0o600 },
      );
    }
    await secureCodexAuthenticationRoot(this.root, 'root-directory', signal);
    for (const name of ['.closure-managed-store-v1', '.closure-auth-root-owner']) {
      const file = path.join(this.root, name),
        stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 1024 ||
        (await realpath(file)) !== file
      )
        throw new CodexCliError('codex-managed-auth-store-marker-invalid');
    }
    this.marker = await readFile(path.join(this.root, '.closure-managed-store-v1'));
    this.rootMarker = await readFile(path.join(this.root, '.closure-auth-root-owner'));
    let marker: { v?: unknown; owner?: unknown; nonce?: unknown };
    try {
      marker = JSON.parse(this.marker.toString('utf8'));
    } catch {
      throw new CodexCliError('codex-managed-auth-store-marker-invalid');
    }
    if (
      Object.keys(marker).sort().join(',') !== 'nonce,owner,v' ||
      marker.v !== 1 ||
      marker.owner !== 'closure-codex-managed-auth' ||
      typeof marker.nonce !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(marker.nonce)
    )
      throw new CodexCliError('codex-managed-auth-store-marker-invalid');
    const stat = await lstat(this.root, { bigint: true });
    this.identity = { dev: stat.dev, ino: stat.ino };
  }
  async read(key: string, signal?: AbortSignal): Promise<StoredManagedAuth | undefined> {
    await this.ready(signal);
    if (!/^[0-9a-f]{64}$/.test(key))
      throw new CodexCliError('codex-managed-auth-store-key-invalid');
    const file = path.join(this.root!, `${key}.bin`);
    assertWithinProject(this.root!, file);
    let stat;
    try {
      stat = await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 1024 * 1024 ||
      (await realpath(file)) !== file
    )
      throw new CodexCliError('codex-managed-auth-store-record-invalid');
    try {
      const payload = JSON.parse(this.codec.decrypt(await readFile(file))) as StoredManagedAuth;
      if (
        payload.v !== 1 ||
        typeof payload.epoch !== 'string' ||
        typeof payload.source !== 'string' ||
        typeof payload.sourceRealPath !== 'string' ||
        !/^[0-9a-f]{64}$/.test(payload.sourceWitness) ||
        !Number.isSafeInteger(payload.generation) ||
        payload.generation < 0 ||
        (payload.pending !== null && typeof payload.pending !== 'string')
      )
        throw new Error();
      return payload;
    } catch {
      throw new CodexCliError('codex-managed-auth-store-decryption-failed');
    }
  }
  /** Main-only stable encrypted source snapshot; never a renderer secret DTO. */
  async snapshot(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ file: string; bytes: Buffer; value: StoredManagedAuth } | undefined> {
    const value = await this.read(key, signal);
    if (!value) return undefined;
    const file = path.join(this.root!, `${key}.bin`),
      bytes = await readFile(file);
    if (
      bytes.length > 256 * 1024 ||
      JSON.stringify(await this.read(key, signal)) !== JSON.stringify(value)
    )
      throw new CodexCliError('codex-managed-auth-store-source-changed');
    return { file, bytes, value };
  }
  commit(
    key: string,
    value: StoredManagedAuth,
    expected: StoredManagedAuth | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const work = async () => {
      await this.ready(signal);
      const assertCas = async () => {
        const found = await this.read(key, signal);
        if (
          expected
            ? !found ||
              found.epoch !== expected.epoch ||
              found.generation !== expected.generation ||
              found.pending !== expected.pending
            : found !== undefined
        )
          throw new CodexCliError('codex-managed-auth-store-source-changed');
      };
      await assertCas();
      if (expected?.pending && expected.epoch !== value.epoch) {
        // Re-enrollment never erases an uncertain encrypted generation/journal.
        const retained = path.join(this.root!, `${key}.${randomUUID()}.tmp`);
        await writeFile(retained, await readFile(path.join(this.root!, `${key}.bin`)), {
          flag: 'wx',
          mode: 0o600,
        });
      }
      let encrypted: Buffer;
      try {
        encrypted = this.codec.encrypt(JSON.stringify(value));
      } catch {
        throw new CodexCliError('codex-managed-auth-store-encryption-failed');
      }
      if (
        !Buffer.isBuffer(encrypted) ||
        encrypted.length === 0 ||
        encrypted.length > (this.namespace === 'codex-dedicated-auth' ? 256 * 1024 : 1024 * 1024)
      )
        throw new CodexCliError('codex-managed-auth-store-encryption-failed');
      const target = path.join(this.root!, `${key}.bin`),
        temporary = path.join(this.root!, `${key}.${randomUUID()}.tmp`);
      assertWithinProject(this.root!, temporary);
      assertWithinProject(this.root!, target);
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(encrypted);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.ready(signal);
      await assertCas();
      // An interrupted/failed temp remains encrypted and is never enrolled by read().
      await rename(temporary, target);
      if (!(await readFile(target)).equals(encrypted))
        throw new CodexCliError('codex-managed-auth-store-readback-failed');
    };
    const current = this.queue.then(work, work);
    this.queue = current.catch(() => undefined);
    return current;
  }
}
