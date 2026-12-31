import type {
  PiNativeChapterSourceReceipt,
  PiNativeOperationRef,
  PiNativeToolSpec,
  SourceRef,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { observeSourceLive, validateExpectedSources } from '../../fs/sourceObserver';
import {
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
} from '../nativeChapterSourceReceipt';
import {
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  nativeToolSessionId,
  parseNativeToolProducer,
  type NativeToolProducer,
} from './nativeOperationTool';

export const SOURCE_UPDATE_EXTENDED_ROLE = 'source-update-extended-stage';
export const SOURCE_UPDATE_EXTENDED_TOOL_ID = 'sync_chapter_state';
export const SOURCE_UPDATE_EXTENDED_STAGES = [
  'promise',
  'arc',
  'mention',
  'story-sync',
  'atlas',
] as const;

export const SOURCE_UPDATE_EXTENDED_MANIFEST: PiNativeToolSpec = {
  id: SOURCE_UPDATE_EXTENDED_TOOL_ID,
  description: 'Internal source-update extended stage state synchronization',
  parametersJson: {
    type: 'object',
    properties: {
      chapterId: { type: 'string' },
      episodeId: { type: 'string' },
    },
    required: ['chapterId', 'episodeId'],
    additionalProperties: false,
  },
  manifestRevision: 'source-update-extended-stage-v1',
};

export const SOURCE_UPDATE_EXTENDED_MANIFEST_REVISION =
  SOURCE_UPDATE_EXTENDED_MANIFEST.manifestRevision!;

export function hasExtendedReExtractStages(stages: readonly string[]): boolean {
  return stages.some((stage) =>
    (SOURCE_UPDATE_EXTENDED_STAGES as readonly string[]).includes(stage),
  );
}

/**
 * Walks ONLY confirmed `sync_chapter_state` `project-document` mutation receipts
 * forming an exact adjacent chain from `originalSha256`. Returns the final
 * post-receipt SHA-256 if advanced, or `undefined` if no chain matches.
 */
export function resolveAccountedProjectDocumentSha256(
  receipts: readonly PiNativeChapterSourceReceipt[],
  originalSha256: string | undefined,
): string | undefined {
  if (typeof originalSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(originalSha256)) {
    return undefined;
  }
  const transitions = receipts.flatMap((receipt) =>
    receipt.kind === 'native-chapter-source-mutation' &&
    receipt.toolId === SOURCE_UPDATE_EXTENDED_TOOL_ID
      ? receipt.mutation.targets.filter((target) => target.kind === 'project-document')
      : [],
  );
  if (transitions.length === 0) return undefined;
  const remaining = transitions.slice();
  let currentSha = originalSha256;
  let advanced = false;
  while (remaining.length > 0) {
    const idx = remaining.findIndex(
      (target) => target.before.sha256 === currentSha && typeof target.after.sha256 === 'string',
    );
    if (idx === -1) break;
    const [matched] = remaining.splice(idx, 1);
    currentSha = matched.after.sha256!;
    advanced = true;
  }
  return advanced ? currentSha : undefined;
}

/**
 * Validates all source-update expected SourceRefs. Non-`project-document` refs
 * (including every `chapter-file` ref) are verified verbatim against disk.
 * A `project-document` ref may advance ONLY along confirmed own `sync_chapter_state`
 * `project-document` receipts; any unreceipted external edit fails closed.
 */
export async function validateSourceUpdateExpectedSourcesWithReceipts(
  projectPath: string,
  expectedRefs: readonly SourceRef[],
  receipts: readonly PiNativeChapterSourceReceipt[],
): Promise<boolean> {
  const verbatim: SourceRef[] = [];
  for (const ref of expectedRefs) {
    if (ref.domain === 'project-document') {
      const advancedSha = resolveAccountedProjectDocumentSha256(receipts, ref.contentHash);
      if (advancedSha !== undefined) {
        const live = observeSourceLive(projectPath, {
          work: ref.work,
          domain: 'project-document',
          sourceId: ref.sourceId,
        });
        if (!live.ok || live.observation.ref.contentHash !== advancedSha) return false;
        continue;
      }
    }
    verbatim.push(ref);
  }
  if (verbatim.length === 0) return true;
  const result = await validateExpectedSources({ projectPath, expected: verbatim });
  return result.every((item) => item.ok);
}

/**
 * Reads confirmed `source-update-extended-stage` mutation receipts directly when
 * a deterministic/extended-only source-update has no `modelCapture` run-budget block.
 */
export function readSourceUpdateExtendedReceiptsInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    operation: PiNativeOperationRef;
    actor: string;
    projectPath: string;
    qualifySourceUpdateProducerInTx: (
      tx: BetterSqliteTransactionContext,
      producer: NativeToolProducer,
    ) => unknown;
  },
): readonly PiNativeChapterSourceReceipt[] {
  const { operation, actor, projectPath, qualifySourceUpdateProducerInTx } = input;
  const opHash = nativeSourceHash(operation);
  const rows = tx.allSync<NativeChapterSourceOccurrenceRow>(
    'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE origin=? AND tool_id=? ORDER BY rowid LIMIT 4096',
    'native-operation-tool',
    SOURCE_UPDATE_EXTENDED_TOOL_ID,
  );
  const sessionIds: string[] = [];
  const rowKeys = new Set<string>();
  for (const row of rows) {
    const authority = JSON.parse(row.authority_json ?? '') as {
      actor?: string;
      projectPath?: string;
      revisions?: Record<string, string>;
    };
    const producer = parseNativeToolProducer(authority.revisions?.[NATIVE_TOOL_PRODUCER_REVISION]);
    if (
      producer.role !== SOURCE_UPDATE_EXTENDED_ROLE ||
      nativeSourceHash(producer.operation) !== opHash
    )
      continue;
    if (
      authority.actor !== actor ||
      authority.projectPath !== projectPath ||
      nativeToolSessionId(producer) !== row.session_id ||
      row.occurrence_key !== `${row.session_id}:leaf` ||
      row.params_hash !== producer.paramsHash ||
      row.manifest_revision !== SOURCE_UPDATE_EXTENDED_MANIFEST_REVISION
    )
      throw new Error('native-operation-source-occurrence-identity-mismatch');
    qualifySourceUpdateProducerInTx(tx, producer);
    if (row.status === 'failed-no-effect') continue;
    sessionIds.push(row.session_id);
    rowKeys.add(row.occurrence_key);
  }
  if (sessionIds.length === 0) return [];
  return readNativeChapterSourceReceiptsInTx(tx, {
    operation,
    actor,
    projectPath,
    sessionIds,
    qualifyOccurrence: (row) => rowKeys.has(row.occurrence_key),
  });
}

/**
 * Validates `artifact.basis` + `expectedRefs` against disk using confirmed own receipts.
 * Preserves `'native-source-update-source-drift'` when no extended-stage mutation receipt exists.
 */
export async function validateSourceUpdateWithOwnReceipts(input: {
  projectPath: string;
  basis: Parameters<
    typeof import('../nativeChapterSourceReceipt').createNativeChapterSourceValidator
  >[0]['basis'];
  sourceBasisSha256: string;
  expectedRefs: readonly SourceRef[];
  own: {
    operation: PiNativeOperationRef;
    readReceipts: Parameters<
      typeof import('../nativeChapterSourceReceipt').createNativeChapterSourceValidator
    >[0]['readReceipts'];
  };
  captureBasis: (projectPath: string) => unknown;
  createValidator: typeof import('../nativeChapterSourceReceipt').createNativeChapterSourceValidator;
}): Promise<void> {
  const {
    projectPath,
    basis,
    sourceBasisSha256,
    expectedRefs,
    own,
    captureBasis,
    createValidator,
  } = input;
  if (nativeSourceHash(basis) !== sourceBasisSha256)
    throw new Error('native-source-update-source-drift');
  let ownReceipts: readonly PiNativeChapterSourceReceipt[] = [];
  let receiptsRead = false;
  const source = await createValidator({
    projectPath,
    basis,
    readReceipts: async (receiptInput) => {
      ownReceipts = await own.readReceipts(receiptInput);
      receiptsRead = true;
      return ownReceipts;
    },
  });
  source.bindOperation(own.operation);
  try {
    await source.validateSource();
  } catch (err) {
    if (!receiptsRead) throw err;
    const hasExtended = ownReceipts.some(
      (r) =>
        r.kind === 'native-chapter-source-mutation' && r.toolId === SOURCE_UPDATE_EXTENDED_TOOL_ID,
    );
    if (!hasExtended) {
      const current = captureBasis(projectPath) as Record<string, unknown>;
      if (
        nativeSourceHash({ ...current, world: (basis as { world?: unknown })?.world }) !==
        sourceBasisSha256
      )
        throw new Error('native-source-update-source-drift');
    }
    throw err;
  }
  const ok = await validateSourceUpdateExpectedSourcesWithReceipts(
    projectPath,
    expectedRefs,
    ownReceipts,
  );
  if (!ok) throw new Error('native-source-update-source-qualification-changed');
}
