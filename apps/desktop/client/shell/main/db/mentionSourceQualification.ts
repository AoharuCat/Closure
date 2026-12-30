import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import {
  buildCoarseScan,
  canonicalSourceRefJson,
  mergeMentionChannels,
  resolveChapterIdForEpisode,
  sameSourceRevision,
  sourceLifecycleRefSchema,
  stripChapterFrontmatter,
  type MentionCardIndexEntry,
  type PiNativeOperationRef,
  type NativeMentionByteAssemblyReceipt,
} from '@closure/shared-contracts';
import { observeSourceLive, qualifySource, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  nativeConsumedFileStateSchema,
  readNativeConsumedFile,
} from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readNativeChapterProjectDocumentWithShaReadonly } from '@closure/storage-engine/fs/nativeProjectDocument';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  assertNativeChapterSourceCurrentViaPort,
  readNativeChapterAcceptedInputDetachedViaPort,
  readNativeMentionByteAssemblyDetachedViaPort,
} from '@closure/shell-core/core/dbRuntimePorts';
import {
  DEFAULT_NATIVE_DIALOGUE_ACTOR,
  getNativeDialoguePorts,
} from '@closure/shell-core/core/nativeDialoguePorts';
import type { assertNativeChapterSourceCurrent as AssertCurrent } from '../runtime/nativeChapterSourceReceipt';
import type { readNativeChapterAcceptedInputDetached as ReadAccepted } from '../runtime/piDurable/dialogueHost';
import type { readNativeMentionByteAssemblyDetached as ReadAssembly } from '../runtime/piDurable/nativeManualChapterRead';
import { projectReadContextFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import {
  queryMentionLedger,
  readMentionBasisJson,
  upsertEpisodeMentions,
  type MentionRowInsert,
} from '@closure/storage-engine/db/mentionLedgerRepository';
import { getDb } from '@closure/storage-engine/db';
export const MENTION_SCAN_RECIPE = 'mention.coarse-accepted-bytes.v1';
/** UTF-16/search/match budgets, not a claim about execution time or semantic coverage. */
export const MENTION_SCAN_LIMITS = Object.freeze({
  bodyCodeUnits: 1024 * 1024,
  cards: 4096,
  aliasesPerCard: 64,
  needleCodeUnits: 256,
  needles: 2048,
  searchCodeUnitPairs: 64 * 1024 * 1024,
  matches: 16384,
});
type MentionScanLimitUnit =
  | 'body-code-units'
  | 'cards'
  | 'aliases-per-card'
  | 'needle-code-units'
  | 'needles'
  | 'search-code-unit-pairs'
  | 'matches'
  | 'episodes';
export class MentionScanWorkLimitError extends Error {
  constructor(readonly unit: MentionScanLimitUnit) {
    super('mention-scan-work-limit');
    this.name = 'MentionScanWorkLimitError';
  }
}
/** One complete reference request shares the admitted single-scan limits.
 * Memoization retains only a previously scanned immutable witness; source, stored
 * product and original occurrence are still checked at each final bookend. */
const scannedWitnesses = new WeakMap<MentionValidationRequest, Map<string, string>>();
export class MentionValidationRequest {
  constructor() {
    scannedWitnesses.set(this, new Map());
  }
  private readonly used = new Map<MentionScanLimitUnit, number>();
  consume(unit: MentionScanLimitUnit, amount: number, maximum: number): void {
    const next = (this.used.get(unit) ?? 0) + amount;
    if (next > maximum) throw new MentionScanWorkLimitError(unit);
    this.used.set(unit, next);
  }
}
/** Count raw candidates without allocating the shared scanner's match objects.
 * Cross-card duplicates and overlapping hits count because the shared scanner
 * collects them before resolving overlap. Nothing is scanned/truncated as a partial success. */
export function assertMentionScanWork(
  body: string,
  cards: readonly MentionCardIndexEntry[],
  signal?: AbortSignal,
  request?: MentionValidationRequest,
) {
  signal?.throwIfAborted();
  const limit = (exceeded: boolean, unit: MentionScanLimitUnit) => {
    if (exceeded) throw new MentionScanWorkLimitError(unit);
  };
  limit(body.length > MENTION_SCAN_LIMITS.bodyCodeUnits, 'body-code-units');
  limit(cards.length > MENTION_SCAN_LIMITS.cards, 'cards');
  request?.consume('body-code-units', body.length, MENTION_SCAN_LIMITS.bodyCodeUnits);
  request?.consume('cards', cards.length, MENTION_SCAN_LIMITS.cards);
  let needles = 0,
    searchCodeUnitPairs = 0,
    matches = 0;
  for (const card of cards) {
    signal?.throwIfAborted();
    const aliases = card.aliases ?? [];
    limit(aliases.length > MENTION_SCAN_LIMITS.aliasesPerCard, 'aliases-per-card');
    const unique = new Set<string>();
    // No spread/Set construction over a caller's unbounded alias array.
    for (let index = -1; index < aliases.length; index++) {
      const needle = index < 0 ? card.name : aliases[index]!;
      limit(needle.length > MENTION_SCAN_LIMITS.needleCodeUnits, 'needle-code-units');
      if (!needle.length || unique.has(needle)) continue;
      unique.add(needle);
      limit(++needles > MENTION_SCAN_LIMITS.needles, 'needles');
      request?.consume('needles', 1, MENTION_SCAN_LIMITS.needles);
      const pairs = (body.length + 1) * needle.length;
      request?.consume('search-code-unit-pairs', pairs, MENTION_SCAN_LIMITS.searchCodeUnitPairs);
      searchCodeUnitPairs += pairs;
      limit(
        searchCodeUnitPairs > MENTION_SCAN_LIMITS.searchCodeUnitPairs,
        'search-code-unit-pairs',
      );
      let start = body.indexOf(needle);
      while (start !== -1) {
        limit(++matches > MENTION_SCAN_LIMITS.matches, 'matches');
        request?.consume('matches', 1, MENTION_SCAN_LIMITS.matches);
        if (matches % 128 === 0) signal?.throwIfAborted();
        start = body.indexOf(needle, start + 1);
      }
    }
  }
  signal?.throwIfAborted();
  return { bodyCodeUnits: body.length, needles, searchCodeUnitPairs, matches };
}
/** Admission only; naming/alias/overlap semantics remain in the shared scanner. */
export function buildBoundedMentionCoarseScan(
  body: string,
  cards: readonly MentionCardIndexEntry[],
  signal?: AbortSignal,
  request?: MentionValidationRequest,
): Map<string, number> {
  assertMentionScanWork(body, cards, signal, request);
  return buildCoarseScan(body, cards);
}
const operationSchema = z
  .object({
    projectPath: z.string().min(1),
    sessionId: z.string().min(1),
    originalRequestId: z.string().min(1),
  })
  .strict();
const scanInputsSchema = z
  .object({
    cards: z.array(
      z
        .object({
          entryId: z.string().min(1),
          name: z.string().min(1),
          aliases: z.array(z.string()).optional(),
        })
        .strict(),
    ),
    episodeOutlines: z.array(z.object({ id: z.string().min(1), index: z.number() }).strict()),
    novelChapters: z.array(
      z.object({ id: z.string().min(1), sort_order: z.number().optional() }).strict(),
    ),
  })
  .strict();
const basisSchema = z
  .object({
    version: z.literal(1),
    recipe: z.literal(MENTION_SCAN_RECIPE),
    generation: z.string().uuid(),
    episodeId: z.string().min(1),
    chapterId: z.string().min(1),
    sourceRefs: z.array(sourceLifecycleRefSchema).length(2),
    chapterSource: z.lazy(() => nativeConsumedFileStateSchema),
    documentSource: z.lazy(() => nativeConsumedFileStateSchema),
    // Absent on stored v1 scans minted before input projection. Their original
    // whole-document identity remains required; it cannot be reconstructed here.
    scanInputs: scanInputsSchema.optional(),
    native: z
      .object({
        operation: operationSchema,
        authorSha256: z.string().length(64),
        runId: z.string().min(1),
        candidateSha256: z.string().length(64),
        landingSha256: z.string().length(64),
        occurrenceKey: z.string().min(1),
        paramsHash: z.string().length(64),
        manifestRevision: z.string().min(1),
      })
      .strict(),
    rowsSha256: z.string().length(64),
    signalsSha256: z.string().length(64),
  })
  .strict();
type MentionBasis = z.infer<typeof basisSchema>;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
/** Canonical stored row payload; timestamps are not generation or source identity. */
export function mentionRowsHash(rows: readonly MentionRowInsert[]): string {
  return nativeSourceHash(
    [...rows]
      .sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
      .map((row) => ({
        entryId: row.entryId,
        presence: row.presence,
        declared: row.declared,
        presenceShot: row.presenceShot,
        coarseHit: row.coarseHit,
        planLinked: row.planLinked,
        coarseCount: row.coarseCount,
        stateChanged: row.stateChanged,
        source: row.source,
      })),
  );
}
export function readMentionCardIndex(doc: Record<string, unknown>): MentionCardIndexEntry[] {
  const raw = doc.asset_cards;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 4096) throw new Error('mention-card-index-unavailable');
  const seen = new Set<string>();
  return raw.map((value) => {
    const card = record(value),
      basics = record(card.basics);
    if (
      typeof card.id !== 'string' ||
      !card.id ||
      typeof card.name !== 'string' ||
      !card.name ||
      seen.has(card.id)
    )
      throw new Error('mention-card-index-unavailable');
    seen.add(card.id);
    if (Array.isArray(basics.aliases) && basics.aliases.length > MENTION_SCAN_LIMITS.aliasesPerCard)
      throw new MentionScanWorkLimitError('aliases-per-card');
    if (
      basics.aliases !== undefined &&
      (!Array.isArray(basics.aliases) || basics.aliases.some((alias) => typeof alias !== 'string'))
    )
      throw new Error('mention-card-aliases-unavailable');
    return {
      entryId: card.id,
      name: card.name,
      ...(Array.isArray(basics.aliases) ? { aliases: basics.aliases as string[] } : {}),
    };
  });
}
function scanRows(
  body: string,
  cards: readonly MentionCardIndexEntry[],
  signal?: AbortSignal,
  request?: MentionValidationRequest,
): MentionRowInsert[] {
  return mergeMentionChannels({
    cardIndex: cards,
    channelFacts: [...buildBoundedMentionCoarseScan(body, cards, signal, request)].map(
      ([entryId, coarseCount]) => ({
        entryId,
        coarseCount,
        presenceShot: false,
        planLinked: false,
        stateChanged: false,
      }),
    ),
  });
}
/** Reopen the original native input/checkpoint and confirmed original chapter writer. */
async function acceptedChapter(
  projectDir: string,
  episodeId: string,
  operation: PiNativeOperationRef,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (path.resolve(operation.projectPath) !== path.resolve(projectDir))
    throw new Error('mention-native-other-project');
  const accepted =
    readNativeChapterAcceptedInputDetachedViaPort<ReturnType<typeof ReadAccepted>>(operation);
  signal.throwIfAborted();
  if (accepted.episodeId !== episodeId) throw new Error('mention-native-input-unavailable');
  return accepted.historical;
}
function currentInputs(
  projectId: string,
  projectDir: string,
  episodeId: string,
  chapterId: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const identity = resolveProjectWorkIdentity(projectDir);
  if (!identity.ok || identity.identity.registryId !== projectId)
    throw new Error('mention-work-unavailable');
  const document = readNativeChapterProjectDocumentWithShaReadonly(projectDir);
  const facts = projectReadContextFacts(document.doc);
  // Mapping is canonical and all-or-nothing; do not filter malformed entries into a guessed match.
  if (
    !facts.episodeOutlines ||
    !facts.novelChapters ||
    resolveChapterIdForEpisode(facts.episodeOutlines, facts.novelChapters, episodeId, undefined) !==
      chapterId
  )
    throw new Error('mention-episode-source-mismatch');
  const work = {
    namespace: 'project' as const,
    registryId: projectId,
    workId: identity.identity.workId,
  };
  const sourceRefs = ['chapter-file', 'project-document'].map((domain) => {
    const observed = observeSourceLive(
      projectDir,
      {
        work,
        domain: domain as 'chapter-file' | 'project-document',
        sourceId: domain === 'chapter-file' ? chapterId : 'project.yaml',
      },
      signal,
    );
    if (!observed.ok) throw new Error('mention-source-observation-unavailable');
    return observed.observation.ref;
  });
  if (sourceRefs[1]!.contentHash !== document.sha256)
    throw new Error('mention-document-read-changed');
  const cards = readMentionCardIndex(document.doc);
  // The resolver consumes the complete structural lists, including membership
  // and ambiguity; episode prose/title and unrelated project fields are unused.
  const scanInputs = {
    cards,
    episodeOutlines: facts.episodeOutlines.map(({ id, index }) => ({ id, index })),
    novelChapters: facts.novelChapters.map(({ id, sort_order }) => ({
      id,
      ...(sort_order === undefined ? {} : { sort_order }),
    })),
  };
  return { document, sourceRefs, cards, scanInputs };
}
function assertFiles(
  projectDir: string,
  basis: MentionBasis,
  signal?: AbortSignal,
  requireOriginalDocument = false,
) {
  signal?.throwIfAborted();
  const work = basis.sourceRefs[0]!.work;
  if (work.namespace !== 'project') throw new Error('mention-basis-work-mismatch');
  const current = currentInputs(
    work.registryId,
    projectDir,
    basis.episodeId,
    basis.chapterId,
    signal,
  );
  const chapter = readNativeConsumedFile(
    path.join(projectDir, 'chapters', `${basis.chapterId}.md`),
    projectDir,
  );
  if (
    nativeSourceHash(chapter.source) !== nativeSourceHash(basis.chapterSource) ||
    !sameSourceRevision(current.sourceRefs[0]!, basis.sourceRefs[0]!)
  )
    throw new Error('mention-source-changed');
  if (!basis.scanInputs || requireOriginalDocument) {
    if (
      nativeSourceHash(current.document.source) !== nativeSourceHash(basis.documentSource) ||
      !sameSourceRevision(current.sourceRefs[1]!, basis.sourceRefs[1]!)
    )
      throw new Error('mention-source-changed');
  }
  if (
    basis.scanInputs &&
    nativeSourceHash(current.scanInputs) !== nativeSourceHash(basis.scanInputs)
  )
    throw new Error('mention-scan-inputs-changed');
  signal?.throwIfAborted();
  return current;
}
/** Fresh deterministic scan only. Caller draft/declaration/plans never become evidence. */
export async function recordNativeMentionScan(
  projectId: string,
  projectDir: string,
  episodeId: string,
  signal: AbortSignal,
) {
  const native = (await assertNativeChapterSourceCurrentViaPort(projectDir)) as Awaited<
    ReturnType<typeof AssertCurrent>
  >;
  signal.throwIfAborted();
  if (!native || native.toolId !== 'record_episode_mentions')
    throw new Error('mention-native-producer-unavailable');
  const accepted = await acceptedChapter(projectDir, episodeId, native.operation, signal);
  const inputs = currentInputs(projectId, projectDir, episodeId, accepted.chapterId, signal);
  if (inputs.sourceRefs[0]!.revision !== accepted.chapterSource.sha256)
    throw new Error('mention-chapter-read-changed');
  const validation = new MentionValidationRequest();
  validation.consume('episodes', 1, 256);
  const rows = scanRows(accepted.body, inputs.cards, signal, validation);
  const basis = basisSchema.parse({
    version: 1,
    recipe: MENTION_SCAN_RECIPE,
    generation: randomUUID(),
    episodeId,
    chapterId: accepted.chapterId,
    sourceRefs: inputs.sourceRefs,
    chapterSource: accepted.chapterSource,
    documentSource: inputs.document.source,
    scanInputs: inputs.scanInputs,
    native: {
      operation: native.operation,
      authorSha256: accepted.authorSha256,
      runId: accepted.runId,
      candidateSha256: accepted.candidateSha256,
      landingSha256: accepted.landingSha256,
      occurrenceKey: native.occurrenceKey,
      paramsHash: native.paramsHash,
      manifestRevision: native.manifestRevision,
    },
    rowsSha256: mentionRowsHash(rows),
    signalsSha256: nativeSourceHash([]),
  });
  const basisJson = JSON.stringify(basis);
  if (basisJson.length > 128 * 1024) throw new Error('mention-basis-window-exceeded');
  await native.assertCurrent();
  const reopened = await acceptedChapter(projectDir, episodeId, native.operation, signal);
  if (nativeSourceHash(reopened) !== nativeSourceHash(accepted))
    throw new Error('mention-native-input-changed');
  let receipt: NativeMentionByteAssemblyReceipt | undefined;
  await withProjectLock(projectDir, async () => {
    await native.assertCurrent();
    assertFiles(projectDir, basis, signal, true);
    // The original scan already consumed this request's allowance. The exact
    // source witness was just rechecked after awaits, so final settlement can
    // reuse its row hash while still comparing current stored rows/files.
    scannedWitnesses.get(validation)!.set(basisJson, basis.rowsSha256);
    signal.throwIfAborted();
    native.markEffectStarted();
    upsertEpisodeMentions(projectId, episodeId, rows, [], basisJson);
    // The existing immediate transaction has committed. Retain these ORIGINAL
    // serialized operands under the original project lock; no row reload mints proof.
    signal.throwIfAborted();
    receipt = await native.recordMentionByteAssembly(
      {
        projectId,
        episodeId,
        basisJson,
        rowsSha256: basis.rowsSha256,
        signalsSha256: basis.signalsSha256,
      },
      () =>
        assertMentionSnapshotCurrent(
          projectId,
          projectDir,
          episodeId,
          basisJson,
          signal,
          undefined,
          validation,
          true,
        ),
    );
  });
  return {
    rowCount: rows.length,
    signals: [],
    synopsis: 'no_declaration' as const,
    degradedReasons: ['declaration-plan-world-channels-unverified'],
    nativeMentionByteAssembly: receipt,
    byteAssembly: 'current' as const,
    generation: basis.generation,
    sourceRefs: basis.sourceRefs,
  };
}
export interface MentionSourceQualification {
  episodeId: string;
  byteAssembly: 'current' | 'stale' | 'unverified';
  reason?: string;
  /** The current byte scan is not a semantic/historical/native completion receipt. */
  historicalQualification: 'unverified';
  nativeCompletion: 'unverified' | 'confirmed';
  nativeReceipt?: NativeMentionByteAssemblyReceipt;
  /** Current refs only. Projected scan inputs stay receipt-bound; they are not a component SourceRef. */
  sourceRefs?: z.infer<typeof sourceLifecycleRefSchema>[];
}
/** No await between this final same-product/file check and the caller's response. */
export function assertMentionSnapshotCurrent(
  projectId: string,
  projectDir: string,
  episodeId: string,
  raw: string,
  signal?: AbortSignal,
  expectedReceipt?: NativeMentionByteAssemblyReceipt,
  request = new MentionValidationRequest(),
  requireOriginalDocument = false,
): void {
  const basis = basisSchema.parse(JSON.parse(raw));
  if (
    basis.episodeId !== episodeId ||
    basis.sourceRefs.some(
      (ref) => ref.work.namespace !== 'project' || ref.work.registryId !== projectId,
    )
  )
    throw new Error('mention-basis-work-mismatch');
  if (expectedReceipt) {
    const current = readNativeMentionByteAssemblyDetachedViaPort<ReturnType<typeof ReadAssembly>>(
      {
        operation: basis.native.operation,
        occurrenceKey: basis.native.occurrenceKey,
        paramsHash: basis.native.paramsHash,
        manifestRevision: basis.native.manifestRevision,
      },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    );
    if (!current || nativeSourceHash(current) !== nativeSourceHash(expectedReceipt))
      throw new Error('mention-original-receipt-changed');
  }
  const inputs = assertFiles(projectDir, basis, signal, requireOriginalDocument);
  const source = readNativeConsumedFile(
    path.join(projectDir, 'chapters', `${basis.chapterId}.md`),
    projectDir,
  );
  if (!source.bytes || nativeSourceHash(source.source) !== nativeSourceHash(basis.chapterSource))
    throw new Error('mention-source-changed');
  let expectedRowsHash = scannedWitnesses.get(request)!.get(raw);
  if (expectedRowsHash === undefined) {
    request.consume('episodes', 1, 256);
    expectedRowsHash = mentionRowsHash(
      scanRows(
        stripChapterFrontmatter(
          source.bytes
            .toString('utf8')
            .replace(/^\uFEFF/, '')
            .replace(/\r\n/g, '\n'),
        ),
        inputs.cards,
        signal,
        request,
      ),
    );
  }
  const signals = getDb()
    .prepare('SELECT signals FROM closure_mention_signals WHERE project_id = ? AND episode_id = ?')
    .get(projectId, episodeId) as { signals: string } | undefined;
  if (
    !signals ||
    mentionRowsHash(queryMentionLedger(projectId, { episodeId })) !== basis.rowsSha256 ||
    expectedRowsHash !== basis.rowsSha256 ||
    nativeSourceHash(JSON.parse(signals.signals)) !== basis.signalsSha256 ||
    basis.signalsSha256 !== nativeSourceHash([]) ||
    readMentionBasisJson(projectId, episodeId) !== raw
  )
    throw new Error('mention-generation-changed');
  // Expensive scanning/product hashing must precede the final named-byte and
  // document check. External writers can still act after this synchronous bookend.
  assertFiles(projectDir, basis, signal, requireOriginalDocument);
  scannedWitnesses.get(request)!.set(raw, expectedRowsHash);
  signal?.throwIfAborted();
}
/** Request-local read validation of a witness minted only by the fresh writer. */
export async function qualifyMentionEpisode(
  projectId: string,
  projectDir: string,
  episodeId: string,
  signal: AbortSignal,
  request = new MentionValidationRequest(),
): Promise<MentionSourceQualification> {
  const base = {
    episodeId,
    historicalQualification: 'unverified' as const,
    nativeCompletion: 'unverified' as const,
  };
  signal.throwIfAborted();
  const raw = readMentionBasisJson(projectId, episodeId);
  if (!raw)
    return { ...base, byteAssembly: 'unverified', reason: 'mention-producer-basis-missing' };
  try {
    if (raw.length > 128 * 1024) throw new Error('mention-basis-window-exceeded');
    const basis = basisSchema.parse(JSON.parse(raw));
    if (
      basis.episodeId !== episodeId ||
      basis.sourceRefs.some(
        (ref) => ref.work.namespace !== 'project' || ref.work.registryId !== projectId,
      )
    )
      throw new Error('mention-basis-work-mismatch');
    const accepted = await acceptedChapter(projectDir, episodeId, basis.native.operation, signal);
    if (
      accepted.chapterId !== basis.chapterId ||
      accepted.authorSha256 !== basis.native.authorSha256 ||
      accepted.runId !== basis.native.runId ||
      accepted.candidateSha256 !== basis.native.candidateSha256 ||
      accepted.landingSha256 !== basis.native.landingSha256
    )
      throw new Error('mention-native-proof-changed');
    const readDialoguePorts = getNativeDialoguePorts().readNativeDialoguePorts;
    const dialoguePorts = (
      typeof readDialoguePorts === 'function' ? readDialoguePorts(projectDir) : undefined
    ) as
      | {
          readNativeMentionByteAssembly?: (
            input: unknown,
          ) => Promise<NativeMentionByteAssemblyReceipt | undefined>;
        }
      | undefined;
    const receipt = await dialoguePorts?.readNativeMentionByteAssembly?.({
      operation: basis.native.operation,
      occurrenceKey: basis.native.occurrenceKey,
      paramsHash: basis.native.paramsHash,
      manifestRevision: basis.native.manifestRevision,
    });
    signal.throwIfAborted();
    if (!receipt) throw new Error('mention-original-receipt-missing');
    if (
      receipt.projectId !== projectId ||
      receipt.episodeId !== episodeId ||
      receipt.generation !== basis.generation ||
      receipt.recipe !== basis.recipe ||
      receipt.basisSha256 !== createHash('sha256').update(raw, 'utf8').digest('hex') ||
      receipt.rowsSha256 !== basis.rowsSha256 ||
      receipt.signalsSha256 !== basis.signalsSha256 ||
      receipt.occurrenceKey !== basis.native.occurrenceKey ||
      receipt.paramsHash !== basis.native.paramsHash ||
      receipt.manifestRevision !== basis.native.manifestRevision ||
      nativeSourceHash(receipt.operation) !== nativeSourceHash(basis.native.operation)
    )
      throw new Error('mention-original-receipt-mismatch');
    // A projected scan qualifies the original chapter and receipt-bound inputs.
    // Its old whole-document ref remains historical, never relabelled current.
    const sourceRefs = basis.scanInputs ? basis.sourceRefs.slice(0, 1) : basis.sourceRefs;
    for (const ref of sourceRefs) {
      const qualified = await qualifySource({ projectPath: projectDir, ref, signal });
      if (qualified.status !== 'current') throw new Error(`mention-source-${qualified.status}`);
    }
    assertMentionSnapshotCurrent(projectId, projectDir, episodeId, raw, signal, receipt, request);
    signal.throwIfAborted();
    return {
      ...base,
      byteAssembly: 'current',
      ...(receipt ? { nativeCompletion: 'confirmed' as const, nativeReceipt: receipt } : {}),
      sourceRefs: [
        ...new Map(sourceRefs.map((ref) => [canonicalSourceRefJson(ref), ref])).values(),
      ],
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MentionScanWorkLimitError) throw error;
    return {
      ...base,
      byteAssembly: 'stale',
      reason: error instanceof Error ? error.message : 'mention-source-check-failed',
    };
  }
}
