import { isDeepStrictEqual } from 'node:util';
import {
  nativeGlobalMaterialScopeSchema,
  sourceLifecycleRefSchema,
  type PiNativeGlobalMaterialScope,
} from '@closure/shared-contracts';
import { DOCUMENT_PARSE_KEY_SEPARATOR } from '@closure/media-research/research/documentParseNativeStore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';

export interface GlobalParserDocumentRow {
  id: number;
  family: number;
  scope_kind: string;
  owner_id: number;
  key_value: string;
  retired_at: number | null;
  record: string;
  revision_kind: string | null;
  revision_version: number | null;
  content: string | null;
}
// Task10 checkpoints every change. Read the actual last committed revision,
// including retired incarnations; an absent/unsupported revision cannot be zero.
export const GLOBAL_PARSER_DOCUMENTS_SQL = `SELECT d.id,d.family,d.scope_kind,d.owner_id,d.key_value,d.retired_at,d.record,
  r.kind AS revision_kind,r.version AS revision_version,r.content FROM documents d
  LEFT JOIN document_revisions r ON r.document_id=d.id
    AND r.seq=(SELECT max(seq) FROM document_revisions WHERE document_id=d.id)
  WHERE d.kind=? ORDER BY d.id`;

/** Projection of existing native facts only. No parser registration, writes or replay. */
export function globalDocumentParserPending(
  rows: readonly GlobalParserDocumentRow[],
  scope: PiNativeGlobalMaterialScope,
): { parserJobs: number; upstreamJobs: number } {
  let parserJobs = 0,
    upstreamJobs = 0;
  const addresses = new Set<string>();
  for (const row of rows) {
    const key: unknown = row.key_value;
    if (typeof key !== 'string') throw new Error('global-material-parser-document-invalid');
    const separator = key.indexOf(DOCUMENT_PARSE_KEY_SEPARATOR);
    if (separator < 1) throw new Error('global-material-parser-document-invalid');
    const namespace: unknown = JSON.parse(key.slice(0, separator));
    if (!isPlainObject(namespace)) throw new Error('global-material-parser-document-invalid');
    if (namespace.kind === 'project') continue;
    if (namespace.kind !== 'global-materials')
      throw new Error('global-material-parser-document-invalid');
    if (!nativeGlobalMaterialScopeSchema.safeParse(namespace).success)
      throw new Error('global-material-parser-document-invalid');
    if (
      namespace.storeId !== scope.storeId ||
      namespace.libraryId !== scope.libraryId ||
      namespace.libraryGeneration !== scope.libraryGeneration
    )
      continue;
    if (
      !Number.isSafeInteger(namespace.rootBindingRevision) ||
      Number(namespace.rootBindingRevision) < 1 ||
      Number(namespace.rootBindingRevision) > scope.rootBindingRevision
    )
      throw new Error('global-material-parser-document-invalid');
    if (
      row.family !== 1 ||
      row.scope_kind !== 'session' ||
      row.owner_id !== 0 ||
      row.retired_at !== null ||
      row.revision_kind !== 'base' ||
      row.revision_version !== 1 ||
      row.content === null ||
      addresses.has(key)
    ) {
      throw new Error('global-material-parser-document-invalid');
    }
    addresses.add(key);
    const job: unknown = JSON.parse(row.content),
      record: unknown = JSON.parse(row.record);
    if (
      !isPlainObject(record) ||
      record.id !== row.id ||
      record.key !== key ||
      record.kind !== 'closure.documentParseJob' ||
      !isDeepStrictEqual(record.scope, { kind: 'session' }) ||
      !isPlainObject(job) ||
      !isPlainObject(job.original) ||
      !isDeepStrictEqual(job.original.namespace, namespace) ||
      job.jobId !== key.slice(separator + 1) ||
      typeof job.sourceId !== 'string' ||
      !job.sourceId ||
      !Number.isSafeInteger(job.version) ||
      Number(job.version) < 1 ||
      !isPlainObject(job.stages) ||
      typeof job.status !== 'string' ||
      ![
        'pending',
        'running',
        'completed',
        'failed',
        'partial',
        'unknown',
        'stopped',
        'stale',
      ].includes(job.status) ||
      typeof job.coverage !== 'string' ||
      !['complete', 'partial', 'unknown'].includes(job.coverage)
    )
      throw new Error('global-material-parser-document-invalid');
    const source = sourceLifecycleRefSchema.safeParse(job.original.sourceRef);
    if (
      !source.success ||
      source.data.work.namespace !== 'global' ||
      source.data.domain !== 'material' ||
      source.data.sourceId !== job.sourceId ||
      typeof source.data.revision !== 'string' ||
      !source.data.revision ||
      typeof job.original.sourcePath !== 'string' ||
      !job.original.sourcePath ||
      typeof job.original.sourceByteHash !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(job.original.sourceByteHash)
    ) {
      throw new Error('global-material-parser-document-invalid');
    }
    const stageRecord = job.stages;
    const stages = ['execution', 'fetch', 'persist', 'import', 'index', 'notify'].map(
      (stage) => stageRecord[stage],
    );
    if (
      stages.some(
        (stage) =>
          typeof stage !== 'string' ||
          !['pending', 'running', 'done', 'failed', 'unknown'].includes(stage),
      ) ||
      (job.effect !== undefined &&
        (typeof job.effect !== 'string' ||
          ![
            'create-dispatching',
            'create-unknown',
            'upload-dispatching',
            'upload-unknown',
          ].includes(job.effect))) ||
      (job.upstreamTerminal !== undefined &&
        (typeof job.upstreamTerminal !== 'string' ||
          !['failed', 'canceled'].includes(job.upstreamTerminal))) ||
      (job.remote !== undefined && !isPlainObject(job.remote))
    )
      throw new Error('global-material-parser-document-invalid');
    if (isPlainObject(job.remote)) {
      const remote = job.remote;
      const fields =
        remote.mode === 'online'
          ? ['batchId', 'dataId', 'fileName']
          : remote.mode === 'local' || remote.mode === 'self_hosted'
            ? ['baseUrl', 'taskId', 'fileName', 'resultUrl']
            : undefined;
      if (!fields || fields.some((field) => typeof remote[field] !== 'string' || !remote[field]))
        throw new Error('global-material-parser-document-invalid');
    }
    const upstream =
      job.effect !== undefined ||
      ['running', 'unknown'].includes(String(stageRecord.execution)) ||
      (job.stages.execution !== 'done' &&
        job.upstreamTerminal === undefined &&
        (job.remote !== undefined ||
          ['pending', 'running', 'stopped', 'unknown'].includes(job.status)));
    // Local running/unfinished stages survive a crash even when no action is
    // left for drain to join. Publication uses upstreamJobs and its existing
    // source/intent/receipt guards so this same local suffix can reconcile.
    const unfinished =
      stageRecord.execution === 'done' &&
      job.upstreamTerminal === undefined &&
      !['completed', 'partial', 'stale'].includes(job.status) &&
      stages.some((stage) => stage !== 'done');
    const pending =
      upstream || unfinished || stages.some((stage) => stage === 'running' || stage === 'unknown');
    if (upstream) upstreamJobs++;
    if (pending) parserJobs++;
  }
  return { parserJobs, upstreamJobs };
}
