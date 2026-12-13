import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { canonicalJsonHash } from '../../main/runtime/storeRuntimeCore';
import {
  observeNativeChapterCreativeSource,
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
  type NativeChapterSourceReceipt,
} from '../../main/runtime/nativeChapterSourceReceipt';
import type { BetterSqliteTransactionContext } from '../../main/runtime/piDurable/sqliteAdapter';

const operation = {
  projectPath: '/private/project',
  sessionId: 'original',
  originalRequestId: 'original#1',
};
const mutation = {
  version: 1 as const,
  targets: [
    {
      kind: 'creative-field' as const,
      field: 'promise_registry',
      before: { fieldVersion: 1, valueSha256: 'a'.repeat(64), locked: false, present: true },
      after: { fieldVersion: 2, valueSha256: 'b'.repeat(64), locked: false, present: true },
    },
  ],
};
const receipt: NativeChapterSourceReceipt = {
  kind: 'native-chapter-source-mutation',
  version: 1,
  operation,
  occurrenceKey: 'exact-key',
  toolId: 'promise_ledger_update',
  paramsHash: canonicalJsonHash({ autoApply: true }),
  manifestRevision: 'frozen-manifest',
  mutation,
};
const row = (): NativeChapterSourceOccurrenceRow => ({
  occurrence_key: receipt.occurrenceKey,
  tool_id: receipt.toolId,
  origin: 'native.operation',
  session_id: 'exact-leaf',
  params_hash: receipt.paramsHash,
  manifest_revision: receipt.manifestRevision,
  status: 'confirmed',
  authority_json: JSON.stringify({ actor: 'host', projectPath: operation.projectPath }),
  evidence_json: JSON.stringify(receipt),
  result_json: JSON.stringify({
    output: 'saved',
    metadata: { nativeChapterSourceMutation: mutation },
  }),
});
function read(rows: readonly NativeChapterSourceOccurrenceRow[], qualifyOccurrence = () => true) {
  const tx = { allSync: () => rows } as unknown as BetterSqliteTransactionContext;
  return readNativeChapterSourceReceiptsInTx(tx, {
    operation,
    actor: 'host',
    projectPath: operation.projectPath,
    sessionIds: ['exact-leaf'],
    qualifyOccurrence,
  });
}

describe('exact native chapter source receipt reader', () => {
  it('returns the exact confirmed transition and retains distinct absence/value/version/lock observations', () => {
    expect(read([row()])).toEqual([receipt]);
    const absent = observeNativeChapterCreativeSource({}, 'promise_registry');
    const explicitNull = observeNativeChapterCreativeSource(
      { promise_registry: null },
      'promise_registry',
    );
    expect(absent.present).toBe(false);
    expect(explicitNull.present).toBe(true);
    expect(absent.valueSha256).toBe(explicitNull.valueSha256);
    expect(
      observeNativeChapterCreativeSource(
        {
          promise_registry: {},
          field_metadata: { promise_registry: { version: 7, locked: true } },
        },
        'promise_registry',
      ),
    ).toMatchObject({ fieldVersion: 7, locked: true, present: true });
  });

  it.each(['prepared', 'dispatching', 'unknown'])(
    'refuses %s original effects instead of recapturing current source',
    (status) => {
      expect(() => read([{ ...row(), status }])).toThrow(
        'native-chapter-source-occurrence-unsettled',
      );
    },
  );

  it.each([
    { authority_json: null },
    { authority_json: '{broken' },
    { authority_json: JSON.stringify({ actor: 'different', projectPath: operation.projectPath }) },
    { authority_json: JSON.stringify({ actor: 'host', projectPath: '/foreign' }) },
  ])('refuses missing/damaged/foreign authority %j', (changes) => {
    expect(() => read([{ ...row(), ...changes }])).toThrow(
      'native-chapter-source-occurrence-authority-damaged',
    );
  });

  it.each([
    { evidence_json: null },
    { evidence_json: '{broken' },
    {
      evidence_json: JSON.stringify({
        ...receipt,
        mutation: { version: 1, targets: [mutation.targets[0], mutation.targets[0]] },
      }),
    },
  ])('refuses absent/damaged/ambiguous receipt %j', (changes) => {
    expect(() => read([{ ...row(), ...changes }])).toThrow(
      'native-chapter-source-receipt-missing-or-damaged',
    );
  });

  it.each(['occurrenceKey', 'toolId', 'paramsHash', 'manifestRevision', 'operation'] as const)(
    'cannot borrow a confirmed receipt with changed %s',
    (key) => {
      const changed = {
        ...receipt,
        [key]:
          key === 'operation'
            ? { ...operation, originalRequestId: 'new#1' }
            : key === 'paramsHash'
              ? 'f'.repeat(64)
              : key === 'toolId'
                ? 'arc_ledger_update'
                : 'foreign',
      };
      expect(() => read([{ ...row(), evidence_json: JSON.stringify(changed) }])).toThrow(
        'native-chapter-source-receipt-binding-mismatch',
      );
    },
  );

  it('requires the same complete persisted result projection, never a boolean effect marker', () => {
    expect(() =>
      read([
        { ...row(), result_json: JSON.stringify({ metadata: { applied: true, source: 'agent' } }) },
      ]),
    ).toThrow('native-chapter-source-receipt-result-mismatch');
    expect(() =>
      read([
        {
          ...row(),
          result_json: JSON.stringify({
            metadata: { nativeChapterSourceMutation: { version: 1, targets: [] } },
          }),
        },
      ]),
    ).toThrow('native-chapter-source-receipt-result-mismatch');
  });

  it('skips positively foreign original operations and known no-effect rows without granting their current bytes', () => {
    expect(read([{ ...row(), status: 'unknown' }], () => false)).toEqual([]);
    expect(
      read([{ ...row(), status: 'failed-no-effect', evidence_json: null, result_json: null }]),
    ).toEqual([]);
  });

  it('refuses exhausted receipt windows without selecting a latest or prefix result', () => {
    expect(() => read(Array.from({ length: 4097 }, row))).toThrow(
      'native-chapter-source-receipt-window-exhausted',
    );
  });

  it('qualifies the actual delivered read and refuses descriptor/output substitution', () => {
    const output = 'actual consumed chapter';
    const descriptor = {
      version: 1,
      chapterId: 'prior',
      relativePath: 'chapters/prior.md',
      sha256: 'c'.repeat(64),
    };
    const evidence = {
      kind: 'native-chapter-source-read',
      version: 1,
      operation,
      occurrenceKey: 'read-key',
      toolId: 'chapter_read',
      paramsHash: 'd'.repeat(64),
      manifestRevision: 'read-manifest',
      read: descriptor,
      delivered: {
        sha256: createHash('sha256').update(output).digest('hex'),
        bytes: Buffer.byteLength(output),
      },
    };
    const readRow = {
      ...row(),
      occurrence_key: 'read-key',
      tool_id: 'chapter_read',
      params_hash: 'd'.repeat(64),
      manifest_revision: 'read-manifest',
      evidence_json: JSON.stringify(evidence),
      result_json: JSON.stringify({ output, metadata: { nativeChapterSourceRead: descriptor } }),
    };
    expect(read([readRow])).toEqual([evidence]);
    expect(() =>
      read([
        {
          ...readRow,
          result_json: JSON.stringify({
            output: 'substituted',
            metadata: { nativeChapterSourceRead: descriptor },
          }),
        },
      ]),
    ).toThrow('native-chapter-source-read-result-mismatch');
    expect(() => read([{ ...readRow, status: 'unknown' }])).toThrow(
      'native-chapter-source-occurrence-unsettled',
    );
  });
});
