import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { ChatGPTFault, checkAbort, reportChatGPTFailure, type ChatGPTFailurePhase } from './errors';
import {
  documentSchema,
  type ChatGPTDocument,
  type ChatGPTSecretCodec,
  type ChatGPTStoreOwnership,
} from './types';

const owners = new Set<string>();
function isLinkFreeDirectorySync(dir: string): boolean {
  const resolved = path.resolve(dir);
  const real = path.resolve(realpathSync(resolved));
  if (real === resolved) return true;
  if (process.platform !== 'win32' && !/^[A-Za-z]:[\\/]/.test(resolved)) return false;
  const stTarget = lstatSync(resolved, { bigint: true });
  const stReal = lstatSync(real, { bigint: true });
  if (stTarget.isSymbolicLink() || stTarget.dev !== stReal.dev || stTarget.ino !== stReal.ino)
    return false;
  let cur = resolved;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    if (lstatSync(parent).isSymbolicLink()) return false;
    cur = parent;
  }
  return true;
}
/** One main owner under Root's verified profile/instance lock. No plaintext or lock stealing. */
export class ChatGPTStore {
  private queue: Promise<unknown> = Promise.resolve();
  private pendingRead?: Promise<ChatGPTDocument>;
  private claimed = false;
  private closed = false;
  constructor(
    private readonly directory: string,
    private readonly codec: ChatGPTSecretCodec,
    private readonly ownership: ChatGPTStoreOwnership,
  ) {}

  private async ready(): Promise<string> {
    if (this.closed) throw new ChatGPTFault('store-busy');
    this.ownership.assertExclusive();
    if (!this.codec.available()) throw new ChatGPTFault('secure-storage-unavailable');
    if (!path.isAbsolute(this.directory) || path.basename(this.directory) !== 'chatgpt-auth')
      throw new ChatGPTFault('storage-failed');
    await this.ownership.assertPrivateDirectory(this.directory);
    const stat = lstatSync(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !isLinkFreeDirectorySync(this.directory))
      throw new ChatGPTFault('storage-failed');
    if (!this.claimed) {
      if (owners.has(this.directory)) throw new ChatGPTFault('store-busy');
      owners.add(this.directory);
      this.claimed = true;
    }
    return path.join(this.directory, 'credentials.bin');
  }

  private readDocument(file: string): ChatGPTDocument | undefined {
    let stat;
    try {
      stat = lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024)
      throw new ChatGPTFault('storage-failed');
    return documentSchema.parse(JSON.parse(this.codec.decrypt(readFileSync(file))));
  }

  update<T>(
    change: (document: ChatGPTDocument) => T,
    signal?: AbortSignal,
    guard?: () => void,
    afterCommit?: () => void,
  ): Promise<T> {
    // A reader queued after this write must not join a pre-write read.
    this.pendingRead = undefined;
    const work = async () => {
      let phase: ChatGPTFailurePhase = 'store-ready';
      try {
        const file = await this.ready();
        // Mutate/encrypt/rename/readback without yielding: cancellation cannot interleave the commit.
        this.ownership.assertExclusive();
        checkAbort(signal);
        guard?.();
        phase = 'store-read';
        const doc = this.readDocument(file) ?? {
          version: 1,
          hostId: randomUUID(),
          revision: 0,
          selectionGeneration: 0,
          planNoticeAcknowledged: false,
          registrations: [],
          pending: [],
        };
        phase = 'store-change';
        const result = change(doc);
        doc.revision++;
        documentSchema.parse(doc);
        phase = 'store-encrypt';
        const plaintext = JSON.stringify(doc),
          ciphertext = this.codec.encrypt(plaintext);
        if (
          !Buffer.isBuffer(ciphertext) ||
          ciphertext.length === 0 ||
          ciphertext.length > 4 * 1024 * 1024 ||
          this.codec.decrypt(ciphertext) !== plaintext
        )
          throw new ChatGPTFault('storage-failed');
        phase = 'store-write';
        atomicWriteFileSync(file, ciphertext);
        phase = 'store-readback';
        if (!readFileSync(file).equals(ciphertext)) throw new ChatGPTFault('storage-failed');
        afterCommit?.();
        return structuredClone(result);
      } catch (error) {
        reportChatGPTFailure(phase, error instanceof ChatGPTFault ? error.code : 'storage-failed');
        throw error instanceof ChatGPTFault ? error : new ChatGPTFault('storage-failed');
      }
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  read(): Promise<ChatGPTDocument> {
    if (this.closed) return Promise.reject(new ChatGPTFault('store-busy'));
    if (this.pendingRead) return this.pendingRead.then((document) => structuredClone(document));
    const work = async () => {
      let phase: ChatGPTFailurePhase = 'store-ready';
      try {
        const file = await this.ready();
        phase = 'store-read';
        const doc = this.readDocument(file);
        if (doc) return doc;
        const created: ChatGPTDocument = {
          version: 1,
          hostId: randomUUID(),
          revision: 0,
          selectionGeneration: 0,
          planNoticeAcknowledged: false,
          registrations: [],
          pending: [],
        };
        phase = 'store-encrypt';
        const plaintext = JSON.stringify(created),
          ciphertext = this.codec.encrypt(plaintext);
        if (
          !Buffer.isBuffer(ciphertext) ||
          ciphertext.length === 0 ||
          this.codec.decrypt(ciphertext) !== plaintext
        )
          throw new ChatGPTFault('storage-failed');
        phase = 'store-write';
        this.ownership.assertExclusive();
        atomicWriteFileSync(file, ciphertext);
        phase = 'store-readback';
        if (!readFileSync(file).equals(ciphertext)) throw new ChatGPTFault('storage-failed');
        return created;
      } catch (error) {
        reportChatGPTFailure(phase, error instanceof ChatGPTFault ? error.code : 'storage-failed');
        throw error instanceof ChatGPTFault ? error : new ChatGPTFault('storage-failed');
      }
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    this.pendingRead = result;
    const clear = () => {
      if (this.pendingRead === result) this.pendingRead = undefined;
    };
    void result.then(clear, clear);
    return result.then((document) => structuredClone(document));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
    if (this.claimed) {
      owners.delete(this.directory);
      this.claimed = false;
    }
  }
}
