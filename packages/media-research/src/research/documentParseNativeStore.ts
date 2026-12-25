import { defineDocFamily, type JsonObject } from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Draft } from '@earendil-works/chord/delta';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { currentCommitSeq } from '@closure/pi-runtime-host/runtime/piDurable/hostFacts';
import type {
  DocumentParseJob,
  DocumentParseOriginal,
  DocumentParseJobOriginal,
} from './documentParseJob';

export const DOCUMENT_PARSE_KEY_SEPARATOR = '\n';

const family = defineDocFamily<JsonObject, JsonValue>({
  kind: 'closure.documentParseJob',
  version: 1,
  scope: 'session',
  family: true,
  initial: (seed) => seed as JsonObject,
  checkpointWhen: () => true,
});
const indexFamily = defineDocFamily<JsonObject, JsonValue>({
  kind: 'closure.documentParseSources',
  version: 1,
  scope: 'session',
  family: true,
  initial: () => ({ jobs: [] }),
  checkpointWhen: () => true,
});
function assertPublicationRequest(job: DocumentParseJob<DocumentParseJobOriginal>): void {
  const requestId = job.publicationIntent?.globalPublicationRequestId;
  if (requestId === undefined) return; // compatible retained jobs have no link
  if (
    typeof requestId !== 'string' ||
    requestId.length === 0 ||
    job.original.sourceKind === 'native-inbox' ||
    job.original.namespace?.kind !== 'global-materials'
  )
    throw new Error('mineru-native-publication-request-invalid');
}
/** Stores only on the real owner runtime's fenced native connection. No DB/file/authority is opened here. */
export function createDocumentParseNativeStore<
  Original extends DocumentParseJobOriginal = DocumentParseOriginal,
>(runtime: ClosurePiDurableRuntime, namespaceKey: string, assertOwnerCurrent: () => void) {
  const guarded = new Map<string, () => void>();
  runtime.adapter.appendBeforeCommitHook((tx) => {
    const seq = currentCommitSeq(tx);
    if (seq === undefined || guarded.size === 0) return;
    const changed = tx.allSync<{ key_value: string }>(
      `SELECT d.key_value FROM documents d JOIN document_revisions r ON r.document_id=d.id
      WHERE r.seq=? AND d.kind IN (?,?)`,
      seq,
      'closure.documentParseJob',
      'closure.documentParseSources',
    );
    for (const row of changed) {
      const check = guarded.get(row.key_value);
      check?.();
    }
  });
  const key = (id: string) => namespaceKey + DOCUMENT_PARSE_KEY_SEPARATOR + id;
  async function read(jobId: string): Promise<DocumentParseJob<Original> | undefined> {
    assertOwnerCurrent();
    const job = (await runtime.harness.snapshot(
      family,
      key(jobId),
      BACKGROUND_CONTEXT,
    )) as unknown as DocumentParseJob<Original> | undefined;
    if (job) assertPublicationRequest(job);
    return job;
  }
  return {
    read,
    async listAll(): Promise<DocumentParseJob<Original>[]> {
      assertOwnerCurrent();
      const rows = await runtime.adapter.all<{ key_value: string }>(
        'SELECT key_value FROM documents WHERE kind=? ORDER BY id',
        'closure.documentParseJob',
      );
      assertOwnerCurrent();
      const jobs: DocumentParseJob<Original>[] = [];
      for (const row of rows) {
        const value: unknown = row.key_value;
        if (typeof value !== 'string') throw new Error('mineru-native-job-key-invalid');
        if (!value.startsWith(namespaceKey + DOCUMENT_PARSE_KEY_SEPARATOR)) continue;
        const id = value.slice(namespaceKey.length + 1);
        if (!id) throw new Error('mineru-native-job-key-invalid');
        const job = await read(id);
        if (!job || job.jobId !== id) throw new Error('mineru-native-job-missing');
        jobs.push(job);
      }
      assertOwnerCurrent();
      return jobs;
    },
    async list(
      sourceId: string,
      options?: { limit?: number; newestFirst?: boolean },
    ): Promise<DocumentParseJob<Original>[]> {
      assertOwnerCurrent();
      const index = (await runtime.harness.snapshot(
        indexFamily,
        key(sourceId),
        BACKGROUND_CONTEXT,
      )) as { jobs?: string[] } | undefined;
      let ids = index?.jobs ?? [];
      if (options?.newestFirst) ids = ids.slice().reverse();
      if (options?.limit !== undefined) ids = ids.slice(0, options.limit);
      const jobs: DocumentParseJob<Original>[] = [];
      for (const id of ids) {
        const job = await read(id);
        if (!job) throw new Error('mineru-native-job-missing');
        jobs.push(job);
      }
      return jobs;
    },
    async write(
      job: DocumentParseJob<Original>,
      expectedVersion: number | undefined,
      assertSourceCurrent: () => void,
    ): Promise<void> {
      assertPublicationRequest(job);
      const docKey = key(job.jobId),
        indexKey = key(job.sourceId);
      if (guarded.has(docKey)) throw new Error('mineru-native-job-busy');
      if (expectedVersion === undefined && guarded.has(indexKey))
        throw new Error('mineru-native-source-busy');
      const check = () => {
        assertOwnerCurrent();
        assertSourceCurrent();
      };
      const unfinished = (previous: DocumentParseJob<Original>) =>
        previous.effect ||
        (previous.remote && !previous.upstreamTerminal && previous.stages.execution !== 'done') ||
        (previous.remote &&
          !previous.upstreamTerminal &&
          !['completed', 'partial', 'stale'].includes(previous.status) &&
          Object.values(previous.stages).some((stage) => stage !== 'done')) ||
        (previous.stages.execution !== 'done' &&
          ['pending', 'running', 'stopped', 'unknown'].includes(previous.status));
      guarded.set(docKey, check);
      guarded.set(indexKey, check);
      try {
        // Ordinary refusals precede Harness.commit: a failed native commit seals
        // the owner. Retain the transaction checks for cross-await races as well.
        check();
        const prior = await read(job.jobId);
        if (prior?.version !== expectedVersion) throw new Error('mineru-native-job-conflict');
        if (prior && JSON.stringify(prior.original) !== JSON.stringify(job.original))
          throw new Error('mineru-native-original-immutable');
        if (expectedVersion === undefined) {
          const history = await this.list(job.sourceId);
          if (job.retryOfJobId) {
            const parent = history.find((x) => x.jobId === job.retryOfJobId);
            const nativePartial =
              parent?.original.sourceKind === 'native-inbox' &&
              job.original.sourceKind === 'native-inbox' &&
              parent.status === 'partial' &&
              parent.stages.execution === 'done' &&
              JSON.stringify(parent.original.nativeOriginal) !==
                JSON.stringify(job.original.nativeOriginal);
            if (
              !parent ||
              (!parent.upstreamTerminal && !nativePartial) ||
              parent.effect ||
              parent.recipeHash !== job.recipeHash ||
              JSON.stringify(parent.original.config) !== JSON.stringify(job.original.config) ||
              parent.original.sourceByteHash !== job.original.sourceByteHash ||
              JSON.stringify(parent.original.namespace) !== JSON.stringify(job.original.namespace)
            )
              throw new Error('mineru-terminal-retry-unqualified');
          }
          if (history.some(unfinished))
            throw new Error('mineru-existing-upstream-reconciliation-required');
          if (history.length >= 4096) throw new Error('mineru-native-source-history-full');
        }
        check();
        await runtime.harness.commit(async (tx) => {
          const doc = (await tx.doc(family, docKey, {})) as unknown as Draft<
            DocumentParseJob<Original>
          >;
          if (doc.version !== expectedVersion) throw new Error('mineru-native-job-conflict');
          if (
            doc.version !== undefined &&
            JSON.stringify(doc.original) !== JSON.stringify(job.original)
          )
            throw new Error('mineru-native-original-immutable');
          const index = (await tx.doc(indexFamily, indexKey, { jobs: [] })) as unknown as Draft<{
            jobs: string[];
          }>;
          if (expectedVersion === undefined) {
            for (const id of index.jobs) {
              const previous = (await tx.doc(family, key(id), {})) as unknown as Draft<
                DocumentParseJob<Original>
              >;
              if (unfinished(previous as unknown as DocumentParseJob<Original>))
                throw new Error('mineru-existing-upstream-reconciliation-required');
            }
          }
          // A job replacement must remove retired optional intents as well.
          // Object.assign alone would resurrect create/upload-unknown on reopen.
          for (const property of Object.keys(doc))
            if (!Object.hasOwn(job, property))
              delete (doc as unknown as Record<string, unknown>)[property];
          Object.assign(doc, structuredClone(job));
          if (!index.jobs.includes(job.jobId)) {
            if (index.jobs.length >= 4096) throw new Error('mineru-native-source-history-full');
            index.jobs.push(job.jobId);
          }
        }, BACKGROUND_CONTEXT);
      } finally {
        guarded.delete(docKey);
        if (guarded.get(indexKey) === check) guarded.delete(indexKey);
      }
    },
  };
}
export type DocumentParseNativeStore<
  Original extends DocumentParseJobOriginal = DocumentParseOriginal,
> = ReturnType<typeof createDocumentParseNativeStore<Original>>;
