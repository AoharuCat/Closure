import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { CodexCliError } from '@closure/model-protocols/codex-cli';
import {
  CodexManagedAuthStore,
  type CodexManagedSecretCodec,
  type StoredManagedAuth,
} from './managedAuthStore';
import type { CodexManagedAuthService, CodexManagedSource } from './managedAuth';
import { readManagedDocument, type ManagedAuthDocument } from './managedAuthDocument';
import type {
  CodexConfigPublication,
  CodexConfigPublisher,
  CodexPublicationState,
} from './dedicatedPublication';
import { CodexConfigNotPublishedError } from './dedicatedPublication';

/** 落档 sourceRealPath 一律 canonical（realpath；尚未落盘的首次写入回退原串——
 * 紧随其后的 enrollDedicated 用已提交路径再 canonical 一次为权威值）。Windows 8.3
 * 短拼写入库会让 authentication 的冻结侧与现查侧恒失配（Node 24 realpath 展开
 * 短名，2026-10-20 依赖现代化实测）。 */
const canonicalRecorded = async (value: string): Promise<string> =>
  realpath(value).catch(() => value);

export interface SavedCodexConnection {
  readonly providerId: string;
  readonly selectionRevision: string;
  readonly executable?: string;
  readonly configRef?: string;
}
export interface CodexLoginConnectionPort {
  capture(providerId: string, signal: AbortSignal): Promise<SavedCodexConnection>;
  assertCurrent(snapshot: SavedCodexConnection, signal: AbortSignal): Promise<void>;
  attach(
    snapshot: SavedCodexConnection,
    opaqueConfigRef: string,
    signal: AbortSignal,
  ): Promise<void>;
  inspectPublication?(
    publication: CodexConfigPublication,
    signal?: AbortSignal,
  ): Promise<CodexPublicationState>;
}
export interface CodexDedicatedAuthSnapshot extends CodexManagedSource {
  readonly sourceId: string;
  readonly selectionEpoch: string;
  readonly dedicatedEpoch: string;
  assertCurrent(signal?: AbortSignal): Promise<void>;
}
export interface CodexDedicatedAuthResolver {
  resolveDedicatedAuth(ref: string, signal?: AbortSignal): Promise<CodexDedicatedAuthSnapshot>;
}
export interface CodexDedicatedSourceOptions {
  directory: string;
  codec: CodexManagedSecretCodec;
  managedAuth: CodexManagedAuthService | (() => CodexManagedAuthService);
  connections: CodexLoginConnectionPort;
}
interface DedicatedDocument {
  kind: 'codex-dedicated-v1';
  providerId: string;
  sourceId: string;
  selectionEpoch: string;
  state: 'active' | 'tombstone';
  authentication?: ManagedAuthDocument;
  provenance?: { flow: 'official-device-code'; executableVersion: string };
  retiredBy?: string;
  retiredFrom?: string;
}
interface PublicationJournal {
  kind: 'codex-publication-v1';
  phase: 'prepared' | 'published' | 'done' | 'cancelled';
  proof: CodexConfigPublication;
  sourceEpoch: string | null;
}
const prefix = 'codex-dedicated:v1:';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const isCodexDedicatedReference = (value?: string): boolean =>
  value?.startsWith('codex-dedicated:') === true;
function fail(reason: string): never {
  throw new CodexCliError(`codex-dedicated-${reason}`);
}
function active(signal?: AbortSignal): AbortSignal {
  if (signal?.aborted) throw signal.reason;
  return signal ?? new AbortController().signal;
}
/** Encrypted source and rotating current are separate durable objects. */
export class CodexDedicatedSourceStore implements CodexDedicatedAuthResolver {
  private readonly store: Pick<CodexManagedAuthStore, 'read' | 'commit' | 'snapshot'>;
  private readonly queues = new Map<string, Promise<unknown>>();
  constructor(
    private readonly options: CodexDedicatedSourceOptions,
    tests: { store?: Pick<CodexManagedAuthStore, 'read' | 'commit' | 'snapshot'> } = {},
  ) {
    this.store =
      tests.store ??
      new CodexManagedAuthStore(options.directory, options.codec, 'codex-dedicated-auth');
  }
  private manager(): CodexManagedAuthService {
    return typeof this.options.managedAuth === 'function'
      ? this.options.managedAuth()
      : this.options.managedAuth;
  }
  private key(providerId: string): string {
    if (typeof providerId !== 'string' || !providerId || providerId.length > 128)
      fail('reference-invalid');
    return hash(providerId);
  }
  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(key) ?? Promise.resolve()).then(work, work);
    this.queues.set(
      key,
      result.catch(() => undefined),
    );
    return result;
  }
  private document(record: StoredManagedAuth, key: string): DedicatedDocument {
    const doc = record.document as DedicatedDocument;
    if (
      !doc ||
      doc.kind !== 'codex-dedicated-v1' ||
      this.key(doc.providerId) !== key ||
      doc.sourceId !== key ||
      doc.selectionEpoch !== record.epoch ||
      !['active', 'tombstone'].includes(doc.state) ||
      Object.keys(doc).some(
        (field) =>
          ![
            'kind',
            'providerId',
            'sourceId',
            'selectionEpoch',
            'state',
            'authentication',
            'provenance',
            'retiredBy',
            'retiredFrom',
          ].includes(field),
      ) ||
      ((doc.retiredBy !== undefined || doc.retiredFrom !== undefined) &&
        (doc.state !== 'tombstone' ||
          typeof doc.retiredBy !== 'string' ||
          !/^[0-9a-f-]{36}$/.test(doc.retiredBy) ||
          typeof doc.retiredFrom !== 'string' ||
          !doc.retiredFrom ||
          doc.retiredFrom.length > 128)) ||
      (doc.state === 'tombstone' &&
        (doc.authentication !== undefined || doc.provenance !== undefined)) ||
      record.generation !== 0 ||
      record.pending !== null
    )
      fail('source-invalid');
    return doc;
  }
  private publicationKey(key: string): string {
    return hash(`codex-publication-v1:${key}`);
  }
  private readonly publicationIndex = hash('codex-publication-index-v1');
  private async pendingPublications(
    signal?: AbortSignal,
  ): Promise<{ record: StoredManagedAuth | undefined; keys: string[] }> {
    const record = await this.store.read(this.publicationIndex, signal);
    if (!record) return { record, keys: [] };
    const doc = record.document as { kind?: string; keys?: unknown };
    if (
      doc?.kind !== 'codex-publication-index-v1' ||
      !Array.isArray(doc.keys) ||
      doc.keys.length > 128 ||
      doc.keys.some((key) => typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) ||
      new Set(doc.keys).size !== doc.keys.length ||
      Object.keys(doc).sort().join(',') !== 'keys,kind' ||
      record.generation !== 0 ||
      record.pending !== null
    )
      fail('publication-invalid');
    return { record, keys: doc.keys as string[] };
  }
  private async indexPublication(
    key: string,
    present: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.serial(this.publicationIndex, async () => {
      const previous = await this.pendingPublications(signal);
      const keys = present
        ? [...new Set([...previous.keys, key])].sort()
        : previous.keys.filter((value) => value !== key);
      if (JSON.stringify(keys) === JSON.stringify(previous.keys)) return;
      if (keys.length > 128) fail('publication-limit');
      await this.store.commit(
        this.publicationIndex,
        {
          v: 1,
          epoch: randomUUID(),
          source: 'codex-publication-index-v1',
          sourceRealPath: 'codex-publication-index-v1',
          sourceWitness: hash(JSON.stringify(keys)),
          generation: 0,
          pending: null,
          document: { kind: 'codex-publication-index-v1', keys },
        },
        previous.record,
        signal,
      );
    });
  }
  /** A fixed encrypted metadata index avoids scanning/decrypting credential seeds. */
  private async recoverPublications(signal?: AbortSignal): Promise<void> {
    const { keys } = await this.pendingPublications(signal);
    for (const key of keys) await this.serial(key, () => this.recoverPublication(key, signal));
  }
  private journal(record: StoredManagedAuth, key: string): PublicationJournal {
    const doc = record.document as PublicationJournal;
    if (
      !doc ||
      doc.kind !== 'codex-publication-v1' ||
      !['prepared', 'published', 'done', 'cancelled'].includes(doc.phase) ||
      !doc.proof ||
      this.key(doc.proof.providerId) !== key ||
      doc.proof.before?.configRef !== prefix + key ||
      doc.proof.before.protocol !== 'codex-cli' ||
      !/^[0-9a-f-]{36}$/.test(doc.proof.nonce) ||
      !doc.proof.originalFile ||
      Object.values(doc.proof.originalFile).some(
        (value) => typeof value !== 'string' || !/^\d+$/.test(value),
      ) ||
      Object.keys(doc.proof.originalFile).sort().join(',') !== 'dev,ino,mtimeNs,size' ||
      !(
        doc.sourceEpoch === null ||
        (typeof doc.sourceEpoch === 'string' &&
          doc.sourceEpoch.length > 0 &&
          doc.sourceEpoch.length <= 128)
      ) ||
      Object.keys(doc).sort().join(',') !== 'kind,phase,proof,sourceEpoch' ||
      Object.keys(doc.proof).sort().join(',') !== 'after,before,nonce,originalFile,providerId' ||
      record.generation !== 0 ||
      record.pending !== null
    )
      fail('publication-invalid');
    for (const selection of [doc.proof.before, doc.proof.after]) {
      if (
        selection !== null &&
        (typeof selection?.protocol !== 'string' ||
          Object.keys(selection).some(
            (field) => !['protocol', 'executable', 'configRef'].includes(field),
          ) ||
          Object.values(selection).some(
            (value) => typeof value !== 'string' || value.length > 8192,
          ))
      )
        fail('publication-invalid');
    }
    return doc;
  }
  private async inspect(
    proof: CodexConfigPublication,
    signal?: AbortSignal,
  ): Promise<CodexPublicationState> {
    if (!this.options.connections.inspectPublication) fail('publication-recovery-unavailable');
    return this.options.connections.inspectPublication(proof, signal);
  }
  private async advanceJournal(
    key: string,
    record: StoredManagedAuth,
    phase: PublicationJournal['phase'],
    signal?: AbortSignal,
  ): Promise<StoredManagedAuth> {
    const next = {
      ...record,
      epoch: randomUUID(),
      document: { ...this.journal(record, key), phase },
    };
    await this.store.commit(this.publicationKey(key), next, record, signal);
    if (phase === 'done' || phase === 'cancelled') await this.indexPublication(key, false, signal);
    return next;
  }
  private async recoverPublication(key: string, signal?: AbortSignal): Promise<void> {
    active(signal);
    let record = await this.store.read(this.publicationKey(key), signal);
    if (!record) {
      await this.indexPublication(key, false, signal);
      return;
    }
    const doc = this.journal(record, key);
    if (doc.phase === 'done' || doc.phase === 'cancelled') {
      await this.indexPublication(key, false, signal);
      return;
    }
    const state = await this.inspect(doc.proof, signal);
    if (state === 'unpublished' && doc.phase === 'prepared') {
      await this.advanceJournal(key, record, 'cancelled', signal);
      return;
    }
    if (state !== 'published') fail('publication-uncertain');
    if (doc.phase === 'prepared')
      record = await this.advanceJournal(key, record, 'published', signal);
    const previous = await this.store.read(key, signal);
    if (!previous) {
      if (doc.sourceEpoch !== null) fail('publication-uncertain');
      await this.manager().retireSource(path.join(this.options.directory, `${key}.bin`), signal);
    } else {
      const source = this.document(previous, key);
      const alreadyRetired =
        source.state === 'tombstone' &&
        (previous.epoch === doc.sourceEpoch ||
          (source.retiredBy === doc.proof.nonce && source.retiredFrom === doc.sourceEpoch));
      if (!alreadyRetired) {
        if (previous.epoch !== doc.sourceEpoch || source.state !== 'active')
          fail('publication-uncertain');
        const selected = await this.store.snapshot(key, signal);
        if (!selected || selected.value.epoch !== previous.epoch) fail('publication-uncertain');
        await this.manager().retireSource(selected.file, signal);
        if ((await this.inspect(doc.proof, signal)) !== 'published') fail('publication-uncertain');
        const epoch = randomUUID();
        await this.store.commit(
          key,
          {
            ...previous,
            epoch,
            document: {
              kind: source.kind,
              providerId: source.providerId,
              sourceId: key,
              selectionEpoch: epoch,
              state: 'tombstone',
              retiredBy: doc.proof.nonce,
              retiredFrom: previous.epoch,
            } satisfies DedicatedDocument,
          },
          previous,
          signal,
        );
      }
    }
    await this.advanceJournal(key, record, 'done', signal);
  }
  /** Lock only finite publication/refresh drain, never a model or tool wait. */
  async publishConnectionChanges(
    proofs: readonly CodexConfigPublication[],
    publish: CodexConfigPublisher,
    signal?: AbortSignal,
  ): Promise<void> {
    const ordered = proofs
      .map((proof) => ({
        ...proof,
        before: { ...proof.before },
        after: proof.after ? { ...proof.after } : null,
        originalFile: { ...proof.originalFile },
      }))
      .sort((a, b) => this.key(a.providerId).localeCompare(this.key(b.providerId)));
    const keys = ordered.map((proof) => this.key(proof.providerId));
    if (keys.length > 128 || new Set(keys).size !== keys.length) fail('publication-invalid');
    await this.recoverPublications(signal);
    const locked = async (index: number): Promise<void> => {
      if (index < keys.length) return this.serial(keys[index], () => locked(index + 1));
      const prepared: string[] = [];
      let publicationEntered = false;
      try {
        for (const [index, key] of keys.entries()) {
          await this.recoverPublication(key, signal);
          const proof = ordered[index];
          if ((await this.inspect(proof, signal)) !== 'unpublished') fail('publication-uncertain');
          const source = await this.store.read(key, signal);
          if (source) this.document(source, key);
          const journalKey = this.publicationKey(key),
            previous = await this.store.read(journalKey, signal);
          const doc: PublicationJournal = {
            kind: 'codex-publication-v1',
            phase: 'prepared',
            proof,
            sourceEpoch: source?.epoch ?? null,
          };
          const record: StoredManagedAuth = {
            v: 1,
            epoch: randomUUID(),
            source: key,
            sourceRealPath: key,
            sourceWitness: hash(JSON.stringify(proof)),
            generation: 0,
            pending: null,
            document: doc,
          };
          this.journal(record, key);
          await this.indexPublication(key, true, signal);
          await this.store.commit(journalKey, record, previous, signal);
          prepared.push(key);
        }
        active(signal);
        publicationEntered = true;
        publish();
      } catch (error) {
        if (!publicationEntered || error instanceof CodexConfigNotPublishedError) {
          for (const key of prepared) {
            const record = await this.store.read(this.publicationKey(key), signal);
            if (!record || this.journal(record, key).phase !== 'prepared')
              fail('publication-uncertain');
            await this.advanceJournal(key, record, 'cancelled', signal);
          }
          throw error;
        }
        const committed = await Promise.all(
          prepared.map((key) =>
            this.inspect(ordered[keys.indexOf(key)], signal).catch(() => 'uncertain'),
          ),
        );
        const states = await Promise.all(
          prepared.map((key) =>
            this.recoverPublication(key, signal).then(
              () => 'recovered',
              () => 'uncertain',
            ),
          ),
        );
        if (states.includes('uncertain') || committed.some((state) => state !== 'unpublished'))
          fail('publication-uncertain');
        throw error;
      }
      for (const key of prepared) {
        try {
          const state = await this.inspect(ordered[keys.indexOf(key)], signal);
          await this.recoverPublication(key, signal);
          if (state !== 'published') fail('publication-unconfirmed');
        } catch {
          fail('publication-uncertain');
        }
      }
    };
    await locked(0);
  }
  async enroll(
    snapshot: SavedCodexConnection,
    bytes: Buffer,
    executableVersion: string,
    signal: AbortSignal,
  ): Promise<void> {
    const doc = readManagedDocument(bytes);
    if (!doc) fail('credential-invalid');
    const key = this.key(snapshot.providerId);
    await this.recoverPublications(signal);
    return this.serial(key, async () => {
      await this.recoverPublication(key, signal);
      active(signal);
      await this.options.connections.assertCurrent(snapshot, signal);
      const previous = await this.store.read(key, signal);
      if (previous) this.document(previous, key);
      // The source path is fixed even on re-login; retiring cannot resurrect an old lease.
      const old = await this.store.snapshot(key, signal);
      const file = old?.file ?? path.join(this.options.directory, `${key}.bin`);
      await this.manager().retireSource(file, signal);
      await this.options.connections.assertCurrent(snapshot, signal);
      const epoch = randomUUID();
      const value: StoredManagedAuth = {
        v: 1,
        epoch,
        source: file,
        sourceRealPath: await canonicalRecorded(file),
        sourceWitness: hash(bytes),
        generation: 0,
        pending: null,
        document: {
          kind: 'codex-dedicated-v1',
          providerId: snapshot.providerId,
          sourceId: key,
          selectionEpoch: epoch,
          state: 'active',
          authentication: doc,
          provenance: { flow: 'official-device-code', executableVersion },
        } satisfies DedicatedDocument,
      };
      await this.store.commit(key, value, previous, signal);
      const committed = await this.store.snapshot(key, signal);
      if (!committed || committed.value.epoch !== epoch) fail('write-unconfirmed');
      await this.manager().enrollDedicated(
        {
          source: committed.file,
          sourceRealPath: await canonicalRecorded(committed.file),
          sourceBytes: committed.bytes,
          ownedBytes: Buffer.from(JSON.stringify(doc)),
          dedicatedEpoch: epoch,
        },
        signal,
      );
      // No resolver admits this pair until saved settings reference it. An interrupted
      // pair is never reconstructed from the seed by acquire().
      await this.options.connections.attach(snapshot, prefix + key, signal);
      active(signal);
    });
  }
  async resolveDedicatedAuth(
    ref: string,
    signal?: AbortSignal,
  ): Promise<CodexDedicatedAuthSnapshot> {
    const key = ref.startsWith(prefix) ? ref.slice(prefix.length) : '';
    if (!/^[0-9a-f]{64}$/.test(key)) fail('reference-invalid');
    await this.recoverPublications(signal);
    await this.serial(key, () => this.recoverPublication(key, signal));
    const selected = await this.store.snapshot(key, signal);
    if (!selected) fail('source-unavailable');
    const doc = this.document(selected.value, key);
    if (
      doc.state !== 'active' ||
      !doc.authentication ||
      doc.provenance?.flow !== 'official-device-code'
    )
      fail('source-retired');
    const checked = active(signal),
      connection = await this.options.connections.capture(doc.providerId, checked);
    if (connection.configRef !== ref) fail('stale-selection');
    const ownedBytes = Buffer.from(JSON.stringify(doc.authentication));
    if (!readManagedDocument(ownedBytes)) fail('credential-invalid');
    const assertCurrent = async (extra?: AbortSignal) => {
      const currentSignal = active(extra);
      const found = await this.store.snapshot(key, currentSignal);
      if (
        !found ||
        found.file !== selected.file ||
        found.value.epoch !== selected.value.epoch ||
        !found.bytes.equals(selected.bytes)
      )
        fail('source-changed');
      await this.options.connections.assertCurrent(connection, currentSignal);
    };
    await assertCurrent(signal);
    return {
      sourceId: key,
      selectionEpoch: selected.value.epoch,
      dedicatedEpoch: selected.value.epoch,
      source: selected.file,
      sourceRealPath: await canonicalRecorded(selected.file),
      sourceBytes: selected.bytes,
      ownedBytes,
      assertCurrent,
    };
  }
  async disconnect(providerId: string, signal?: AbortSignal): Promise<void> {
    const key = this.key(providerId);
    await this.recoverPublications(signal);
    await this.serial(key, async () => {
      await this.recoverPublication(key, signal);
      active(signal);
      const previous = await this.store.read(key, signal);
      if (!previous) return;
      const doc = this.document(previous, key),
        selected = await this.store.snapshot(key, signal);
      if (!selected) fail('source-changed');
      await this.manager().retireSource(selected.file, signal);
      const epoch = randomUUID();
      await this.store.commit(
        key,
        {
          ...previous,
          epoch,
          document: {
            kind: doc.kind,
            providerId,
            sourceId: key,
            selectionEpoch: epoch,
            state: 'tombstone',
          } satisfies DedicatedDocument,
        },
        previous,
        signal,
      );
    });
  }
}
