import {
  qualifyWriterEntries,
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  VECTOR_POLICIES,
} from './vectorIntegration';
import { vectorDigest } from '@closure/storage-engine/db/vectorStore';
import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import { getModelResolutionPorts } from '@closure/shell-core/core/modelResolutionPort';
import type { ResolvedModel } from '@closure/shared-contracts';
import { vectorWriterDb as getDb, isTargetVectorWriter } from './vectorIntegration';
import {
  buildIdentityText,
  createDocSummaryIndexPublication,
  isNativeSummaryControlError,
  resolveDocSummary,
  type ResolvedDocSummary,
} from '@closure/storage-engine/db/docSummary';
import type {
  DocSummaryIndexBaseline,
  DocSummaryIndexPublication,
  DocSummaryNativeContext,
  DocSummaryTarget,
} from '@closure/storage-engine/db/docSummaryNativeRoute';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { ensureClosureEntryRatingScopeColumn } from './chapterChunkIndexer';
import { persistSettingMdClosureEntry } from '@closure/storage-engine/db/settingMdEntryPersistence';
import {
  extractSettingName,
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  isSettingAuthorOnly,
  resolveSettingMdRatingScope,
  sanitizeIndexableTextForScope,
} from '@closure/storage-engine/db/settingMd';
import { resolveSettingLinkTargets } from '@closure/storage-engine/db/settingLinks';
import {
  readSettingLinkSource,
  assembleSettingLinkBasis,
  assertSettingLinkSourceCurrent,
  settingLinkRowsMatch,
  serializeSettingLinkBasis,
  readSettingLinkRows,
  readSettingLinkProject,
  MAX_SETTING_LINK_PROOF_BYTES,
} from '@closure/storage-engine/db/settingLinkSource';
import { observeSourceLive } from '../fs/sourceObserver';
import {
  scanSettingMdInventory,
  type SettingMdInventory,
} from '@closure/storage-engine/db/settingMdPaths';
import {
  publishSettingLinkDocument,
  readSettingLinkDocuments,
  settingLinkCompletionIssue,
  settingLinkDocumentMatches,
} from '@closure/storage-engine/db/settingLinkCompletion';
import { getLogger } from '@closure/shell-core/logger';

/**
 * Per-project `<project>/settings/*.md` derived indexer -> shared `closure_entry` / `entry_fts` / `closure_relation`.
 * Uses namespaced entry_id `${projectId}:${settingId}` with `source_kind='setting_md'`.
 */
export const SETTING_MD_SOURCE_KIND = 'setting_md';
const DEFAULT_SETTING_TYPE = 'uncategorized';

export type SettingReindexDeps = {
  resolveModel?: () => ResolvedModel | null;
  embed?: (model: ResolvedModel, body: string) => Promise<number[]>;
  resolveSummaryModel?: () => ResolvedModel | null;
  nativeSummaryContext?: DocSummaryNativeContext;
  force?: boolean;
  signal?: AbortSignal;
  sourceRetryDebounceMs?: number;
};

const MAX_SOURCE_CHANGE_RETRIES = 2;
const DEFAULT_SOURCE_RETRY_DEBOUNCE_MS = 150;
const DEFAULT_REVERSE_LINK_DEBOUNCE_MS = 120;
const unresolvedSettingDocsByProject = new Map<string, Set<string>>();
const lastReverseLinkCardSignature = new Map<string, string>();
const reverseLinkTimers = new Map<string, ReturnType<typeof setTimeout>>();
const sourceRetryStates = new Map<
  string,
  { timer?: ReturnType<typeof setTimeout>; attempts: number }
>();

function isRetryableSettingSourceChange(value: unknown): boolean {
  const msg = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  return /(?:source-changed|setting-link-(?:source-ref-invalid|materialization-input-changed|inventory-changed|work-changed))/.test(
    msg,
  );
}

function trackSettingDocLinkResolution(
  projectDir: string,
  filePath: string,
  hasUnresolvedLinks: boolean,
): void {
  const projectKey = path.resolve(projectDir);
  const docKey = path.resolve(filePath);
  if (hasUnresolvedLinks) {
    const set = unresolvedSettingDocsByProject.get(projectKey) ?? new Set<string>();
    const isNewlyUnresolved = !set.has(docKey);
    set.add(docKey);
    unresolvedSettingDocsByProject.set(projectKey, set);
    if (isNewlyUnresolved) lastReverseLinkCardSignature.delete(projectKey);
    return;
  }
  const set = unresolvedSettingDocsByProject.get(projectKey);
  if (!set) return;
  set.delete(docKey);
  if (set.size === 0) unresolvedSettingDocsByProject.delete(projectKey);
}

function hasPersistedUnresolvedSettingLinks(projectDir: string): boolean {
  try {
    const db = getDb();
    const projectId = getProject(path.resolve(projectDir))?.projectId;
    if (
      !projectId ||
      !db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_setting_link_document'",
        )
        .get()
    )
      return false;
    return Boolean(
      db
        .prepare(
          'SELECT 1 FROM closure_entry e WHERE e.project_id=? AND e.source_kind=? AND NOT EXISTS (SELECT 1 FROM closure_setting_link_document d WHERE d.project_id=e.project_id AND d.entry_id=e.entry_id) LIMIT 1',
        )
        .get(projectId, SETTING_MD_SOURCE_KIND),
    );
  } catch {
    return false;
  }
}

function scheduleSettingMdSourceRetry(projectDir: string, deps: SettingReindexDeps): boolean {
  if (isTargetVectorWriter() || deps.signal?.aborted || deps.nativeSummaryContext?.enhancedArmed)
    return false;
  const resolved = path.resolve(projectDir);
  const state = sourceRetryStates.get(resolved) ?? { attempts: 0 };
  if (state.attempts >= MAX_SOURCE_CHANGE_RETRIES) return false;
  if (state.timer) clearTimeout(state.timer);
  state.attempts += 1;
  const timer = setTimeout(() => {
    const live = sourceRetryStates.get(resolved);
    if (live && live.timer === timer) live.timer = undefined;
    void reindexAllSettingMdInternal(resolved, deps, true).catch(() => undefined);
  }, deps.sourceRetryDebounceMs ?? DEFAULT_SOURCE_RETRY_DEBOUNCE_MS);
  timer.unref?.();
  state.timer = timer;
  sourceRetryStates.set(resolved, state);
  return true;
}

/** Schedules a coalesced debounced reverse re-link pass for `setting_md` docs with unresolved links. */
export function scheduleSettingMdReverseLinkReindex(
  projectDir: string,
  options: { cardSignature?: string; debounceMs?: number; deps?: SettingReindexDeps } = {},
): boolean {
  if (isTargetVectorWriter()) return false;
  const resolved = path.resolve(projectDir);
  if (
    (unresolvedSettingDocsByProject.get(resolved)?.size ?? 0) === 0 &&
    !hasPersistedUnresolvedSettingLinks(resolved)
  )
    return false;
  if (options.cardSignature && lastReverseLinkCardSignature.get(resolved) === options.cardSignature)
    return false;
  const existing = reverseLinkTimers.get(resolved);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    if (reverseLinkTimers.get(resolved) === timer) reverseLinkTimers.delete(resolved);
    if (options.cardSignature) lastReverseLinkCardSignature.set(resolved, options.cardSignature);
    void reindexAllSettingMd(resolved, options.deps ?? {}).catch(() => undefined);
  }, options.debounceMs ?? DEFAULT_REVERSE_LINK_DEBOUNCE_MS);
  timer.unref?.();
  reverseLinkTimers.set(resolved, timer);
  return true;
}

/** Cancels pending background retries / reverse-link timers (used in cleanup/tests). */
export function cancelPendingSettingMdBackgroundWork(projectDir?: string): void {
  const keys = projectDir
    ? [path.resolve(projectDir)]
    : [
        ...new Set([
          ...sourceRetryStates.keys(),
          ...reverseLinkTimers.keys(),
          ...unresolvedSettingDocsByProject.keys(),
          ...lastReverseLinkCardSignature.keys(),
        ]),
      ];
  for (const key of keys) {
    const retry = sourceRetryStates.get(key);
    if (retry?.timer) clearTimeout(retry.timer);
    sourceRetryStates.delete(key);
    const rev = reverseLinkTimers.get(key);
    if (rev) clearTimeout(rev);
    reverseLinkTimers.delete(key);
    unresolvedSettingDocsByProject.delete(key);
    lastReverseLinkCardSignature.delete(key);
  }
}

/**
 * Default embed: one generateEmbeddings call, return the first vector. 30s
 * `AbortSignal.timeout` (mirror closureIndexer.defaultEmbed CR-06) so a hung
 * embed endpoint never hangs a save / backfill forever.
 */

/** Build the namespaced entry_id (`${projectId}:${settingId}`). Exported for the
 *  watcher / tests + to document the namespace convention in one place. */
export function settingEntryId(projectId: string, settingId: string): string {
  return `${projectId}:${settingId}`;
}

/** Resolve frontmatter `linked_entities` refs to card entry_ids (unresolved refs warn + skip). */
export function resolveSettingLinks(
  linked: string[] | undefined,
  lookup: Map<string, string>,
  logCtx: { projectId: string; entryId: string },
): string[] {
  return resolveSettingLinkTargets(linked, lookup, (raw) => {
    getLogger().warn(
      { ...logCtx, ref: raw },
      'setting_md reindex: linked_entities entry unresolved (not a card id/name/alias) - skipped',
    );
  });
}

function deleteSettingLinks(
  db: ReturnType<typeof getDb>,
  projectId: string,
  entryId: string,
): void {
  db.prepare(
    "DELETE FROM closure_relation WHERE project_id=? AND src_entry_id=? AND source='setting_link'",
  ).run(projectId, entryId);
  db.prepare('DELETE FROM closure_setting_link_document WHERE project_id=? AND entry_id=?').run(
    projectId,
    entryId,
  );
}

/** Reindex a single setting md doc into `closure_*` (idempotent, hash-aware, single WAL txn). */
export async function reindexSettingMd(
  projectDir: string,
  filePath: string,
  deps: SettingReindexDeps = {},
): Promise<boolean> {
  try {
    return await reindexSettingMdDocument(projectDir, filePath, deps);
  } catch (err) {
    if (isRetryableSettingSourceChange(err)) {
      scheduleSettingMdSourceRetry(projectDir, deps);
    }
    throw err;
  }
}

/** A sweep inventory selects work; every document still captures and guards its own current source. */
async function reindexSettingMdDocument(
  projectDir: string,
  filePath: string,
  deps: SettingReindexDeps,
  sweepInventory?: SettingMdInventory,
): Promise<boolean> {
  const prepared = await prepareSettingMdDocument(projectDir, filePath, deps, sweepInventory);
  return prepared ? prepared.index() : false;
}

/** Reconstruct only the original writer. The host must requalify its authority. */
export async function prepareSettingMdSummaryPublication(
  target: Extract<DocSummaryTarget, { kind: 'setting-md' }>,
  context: DocSummaryNativeContext,
): Promise<DocSummaryIndexPublication> {
  const prepared = await prepareSettingMdDocument(
    context.projectPath,
    target.filePath,
    { nativeSummaryContext: context },
    undefined,
    target,
  );
  if (!prepared) throw new Error('doc-summary:setting-target-unavailable');
  prepared.assertSourceCurrent();
  return prepared.indexPublication;
}

async function prepareSettingMdDocument(
  projectDir: string,
  filePath: string,
  deps: SettingReindexDeps,
  sweepInventory?: SettingMdInventory,
  savedTarget?: Extract<DocSummaryTarget, { kind: 'setting-md' }>,
) {
  deps.nativeSummaryContext?.abortSignal.throwIfAborted();

  const resolveSummary =
    deps.resolveSummaryModel ??
    (getModelResolutionPorts().resolveSummaryModel as (() => ResolvedModel | null) | undefined) ??
    (() => null);
  const db = getDb();
  ensureClosureEntryRatingScopeColumn(db);

  // 1. Resolve the registry 5-digit project_id.
  const projectId = getProject(path.resolve(projectDir))?.projectId;
  if (!projectId) {
    getLogger().warn(
      { projectDir, filePath },
      'setting_md reindex: project not registered - skipping (no registry projectId)',
    );
    return undefined;
  }

  // 2. Read + parse the setting md doc (source of truth).
  const capturedLinks = readSettingLinkSource(db, projectDir, filePath, projectId);
  const content = capturedLinks.content;
  const { frontmatter, body } = capturedLinks.parsed;
  const settingId = capturedLinks.input.settingId;
  if (!settingId) {
    getLogger().warn(
      { filePath },
      'setting_md reindex: doc derives to an empty settingId - skipping (no stable PK suffix)',
    );
    return undefined;
  }
  if (isSettingAuthorOnly(frontmatter) || hasDocumentAuthorOnlyFrontmatter(content)) {
    reindexSettingMdDelete(projectId, settingId);
    return undefined;
  }
  const entryId = settingEntryId(projectId, settingId);
  const entryType = frontmatter.type ?? DEFAULT_SETTING_TYPE;
  const ratingScope = hasDocumentAdultFrontmatter(content)
    ? 'adult_only'
    : resolveSettingMdRatingScope(frontmatter, body, filePath);
  const bodyText = sanitizeIndexableTextForScope(body, ratingScope);
  const curatedSummary =
    frontmatter.summary !== undefined
      ? sanitizeIndexableTextForScope(frontmatter.summary, ratingScope) || undefined
      : undefined;
  const name = extractSettingName(bodyText) ?? settingId;

  // 3. Content hash covers stored derived fields (id, type, body, summary, linked_entities, rating_scope).
  const hashPayload = JSON.stringify({
    id: settingId,
    type: entryType,
    body: bodyText,
    summary: curatedSummary ?? null,
    linked_entities: frontmatter.linked_entities ?? [],
    rating_scope: ratingScope,
  });
  const hash = createHash('sha256').update(hashPayload).digest('hex');

  // 4. Content-hash skip + non-setting_md clobber guard.
  const existing = db
    .prepare(
      'SELECT project_id, body_text, content_hash, source_kind, summary_text, summary_source, summary_hash, rating_scope FROM closure_entry WHERE entry_id=?',
    )
    .get(entryId) as
    | {
        content_hash: string | null;
        project_id: string;
        body_text: string;
        source_kind: string;
        summary_text: string | null;
        summary_source: string | null;
        summary_hash: string | null;
        rating_scope?: string | null;
      }
    | undefined;
  if (
    existing &&
    (existing.source_kind !== SETTING_MD_SOURCE_KIND || existing.project_id !== projectId)
  ) {
    getLogger().warn(
      { entryId, projectId, sourceKind: existing.source_kind },
      'setting_md reindex: entry_id collides with a non-setting_md row - skipping to avoid clobbering',
    );
    return undefined;
  }
  // Capture the resolver inputs before every summary/vector/readback await.
  resolveSettingLinks(frontmatter.linked_entities, capturedLinks.lookup, { projectId, entryId });
  const linkIssue = settingLinkCompletionIssue(capturedLinks);
  trackSettingDocLinkResolution(
    projectDir,
    filePath,
    linkIssue === 'setting-link-target-unresolved',
  );
  const observed = observeSourceLive(projectDir, {
    work: { namespace: 'project', registryId: projectId, workId: capturedLinks.input.workId },
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!observed.ok) throw new Error('setting-link-project-source-unavailable');
  const linkBasis = assembleSettingLinkBasis(capturedLinks, observed.observation.ref);
  const serializedLinkBasis = serializeSettingLinkBasis(linkBasis);
  const inventory =
    sweepInventory ??
    scanSettingMdInventory(
      capturedLinks.input.physicalProjectPath,
      deps.nativeSummaryContext?.abortSignal,
    );
  const inventoryBaseline = JSON.stringify(inventory);
  const inventoryDocument = inventory.documents.find(
    (document) => document.relativePath === capturedLinks.input.relativePath,
  );
  const complete =
    inventory.complete &&
    !!inventoryDocument &&
    !inventoryDocument.issue &&
    inventoryDocument.settingId === settingId &&
    JSON.stringify(inventoryDocument.source) === JSON.stringify(capturedLinks.input.settingFile) &&
    !linkIssue;
  const assertLinksCurrent = () => {
    deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    assertSettingLinkSourceCurrent(db, projectDir, linkBasis);
  };
  const assertDirectInventoryCurrent = () => {
    if (sweepInventory) return;
    if (
      JSON.stringify(
        scanSettingMdInventory(
          capturedLinks.input.physicalProjectPath,
          deps.nativeSummaryContext?.abortSignal,
        ),
      ) !== inventoryBaseline
    )
      throw new Error('setting-link-inventory-changed');
  };
  assertLinksCurrent();
  const readProjection = () =>
    db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(entryId);
  const readRelations = () => {
    const snapshot = readSettingLinkRows(db, projectId, entryId);
    if (snapshot.proofBytes > MAX_SETTING_LINK_PROOF_BYTES)
      throw new Error('setting-link-basis-limit');
    if (snapshot.rows.length > 4096) throw new Error('setting-link-work-limit');
    return snapshot;
  };
  const relationSnapshot = readRelations();
  const readDocument = () => readSettingLinkDocuments(db, projectId, entryId);
  const documentBaseline = JSON.stringify(readDocument());
  const baseline = JSON.stringify(readProjection()),
    relationBaseline = JSON.stringify(relationSnapshot);
  if (
    !savedTarget &&
    !(deps.nativeSummaryContext?.enhancedArmed && curatedSummary === undefined) &&
    !deps.force &&
    complete &&
    existing?.content_hash === hash &&
    existing.body_text === bodyText &&
    (existing.rating_scope ?? 'general') === ratingScope &&
    settingLinkRowsMatch(db, linkBasis, serializedLinkBasis) &&
    settingLinkDocumentMatches(db, linkBasis, serializedLinkBasis) &&
    (await hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings)) &&
    (await qualifyWriterEntries('entry', [entryId])).length === 1
  ) {
    assertLinksCurrent();
    assertDirectInventoryCurrent();
    if (
      JSON.stringify(readProjection()) !== baseline ||
      JSON.stringify(readRelations()) !== relationBaseline ||
      JSON.stringify(readDocument()) !== documentBaseline
    )
      throw new Error('setting-link-index-changed-during-skip');
    return undefined;
  }
  const readBaseline = (): DocSummaryIndexBaseline => ({
    projection: JSON.stringify(readProjection() ?? null),
    relations: JSON.stringify(readRelations()),
    document: JSON.stringify(readDocument()),
    vectors: JSON.stringify(
      db
        .prepare(
          "SELECT * FROM closure_vector_payload WHERE lane='entry' AND owner_kind='entry' AND entry_id=? AND owner_hash IS NOT NULL AND retired=0 ORDER BY payload_key",
        )
        .all(entryId),
    ),
  });
  const indexBaseline = readBaseline();
  const source = await captureVectorSource(projectId, [], {
    kind: 'file',
    root: path.dirname(filePath),
    relative: path.basename(filePath),
    digest: vectorDigest(content),
  });
  const assertSourceCurrent = () => {
    deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    assertLinksCurrent();
    assertDirectInventoryCurrent();
    if (!source.current()) throw new Error('doc-summary:setting-source-changed');
  };
  const target: Extract<DocSummaryTarget, { kind: 'setting-md' }> = {
    version: 1,
    kind: 'setting-md',
    projectId,
    settingId,
    filePath: path.resolve(filePath),
    relativePath: capturedLinks.input.relativePath,
    fileSha256: capturedLinks.input.settingFile.sha256!,
    bodySha256: createHash('sha256').update(bodyText).digest('hex'),
    assemblyHash: hash,
    baseline: savedTarget?.baseline ?? indexBaseline,
    baselineSha256: vectorDigest(savedTarget?.baseline ?? indexBaseline),
    source: JSON.stringify({ links: linkBasis, vector: source, inventory }),
  };
  if (savedTarget && vectorDigest(target) !== vectorDigest(savedTarget))
    throw new Error('doc-summary:setting-target-changed');
  assertSourceCurrent();
  const writeIndex = async (
    summary: ResolvedDocSummary,
    expected: DocSummaryIndexBaseline,
  ): Promise<boolean> => {
    const identityText = buildIdentityText(name, entryType, summary.text);
    assertLinksCurrent();
    const prepared = await prepareWriterVectors(source, VECTOR_POLICIES.settings, hash, [
      {
        entryId: entryId,
        vectorId: `${entryId}#body`,
        kind: 'body',
        title: '',
        text: bodyText,
        occurrence: 'body',
      },
      {
        entryId: entryId,
        vectorId: `${entryId}#identity`,
        kind: 'identity',
        title: '',
        text: identityText,
        occurrence: 'identity',
      },
    ]);
    try {
      assertLinksCurrent();
      assertDirectInventoryCurrent();
      const publishLinks = () => {
        assertLinksCurrent();
        deleteSettingLinks(db, projectId, entryId);
        const insert = db.prepare(`INSERT INTO closure_relation
          (relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,polarity,visibility,strength,source_refs,source,basis_json,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`);
        for (const edge of linkBasis.edges)
          insert.run(
            edge.relation_id,
            edge.project_id,
            edge.src_entry_id,
            edge.tgt_entry_id,
            edge.relation_type,
            edge.polarity,
            edge.visibility,
            edge.strength,
            edge.source_refs,
            edge.source,
            serializedLinkBasis,
          );
        publishSettingLinkDocument(db, linkBasis, complete, serializedLinkBasis);
        assertLinksCurrent();
      };
      let published = false;
      const bodyVec = prepared.vectors?.[0] ?? null;
      const identityVec = prepared.vectors?.[1] ?? null;
      const modelId = prepared.modelId;
      // 8. Single WAL transaction: closure_entry upsert + vector publication + setting_link replacement.
      db.transaction(() => {
        prepared.assertCurrent();
        assertLinksCurrent();
        if (
          db
            .prepare(
              'SELECT 1 FROM closure_entry WHERE entry_id=? AND (project_id<>? OR source_kind<>?)',
            )
            .get(entryId, projectId, SETTING_MD_SOURCE_KIND)
        )
          return;
        if (
          JSON.stringify(readProjection() ?? null) !== expected.projection ||
          JSON.stringify(readRelations()) !== expected.relations ||
          JSON.stringify(readDocument()) !== expected.document ||
          readBaseline().vectors !== expected.vectors
        )
          return;
        persistSettingMdClosureEntry({
          db,
          projectId,
          entryId,
          sourceKind: SETTING_MD_SOURCE_KIND,
          entryType,
          name,
          bodyText,
          ratingScope,
          hash,
          modelId,
          hasVectors: Boolean(prepared.vectors && bodyVec && identityVec),
          dim: bodyVec ? bodyVec.length : null,
          summary,
          existing,
        });
        prepared.publish(hash);
        publishLinks();
        published = true;
      })();
      assertLinksCurrent();
      if (!prepared.vectors && isRetryableSettingSourceChange(prepared.reason)) {
        scheduleSettingMdSourceRetry(projectDir, deps);
      }
      return published;
    } finally {
      prepared.dispose();
    }
  };
  const indexPublication = createDocSummaryIndexPublication({
    target,
    assertSourceCurrent,
    readBaseline,
    readSummary: () => {
      const row = readProjection() as
        | {
            body_text: string;
            summary_text: string | null;
            summary_source: string | null;
            summary_hash: string | null;
          }
        | undefined;
      return (
        row && {
          body: row.body_text,
          text: row.summary_text,
          source: row.summary_source,
          hash: row.summary_hash,
        }
      );
    },
    write: writeIndex,
    async qualifyReadback() {
      assertSourceCurrent();
      if (
        !settingLinkRowsMatch(db, linkBasis, serializedLinkBasis) ||
        !settingLinkDocumentMatches(db, linkBasis, serializedLinkBasis)
      )
        return false;
      const row = readProjection() as { content_hash: string | null } | undefined;
      if (
        !row ||
        (await qualifyWriterEntries('entry', [entryId], deps.nativeSummaryContext?.abortSignal))
          .length !== 1
      )
        return false;
      return (
        row.content_hash === null ||
        (await hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings))
      );
    },
  });
  return {
    target,
    indexPublication,
    assertSourceCurrent,
    async index() {
      const summary = await resolveDocSummary({
        curated: curatedSummary,
        body: bodyText,
        existing,
        resolveModel: resolveSummary,
        nativeRoute: {
          projectPath: path.resolve(projectDir),
          docKey: settingId,
          context: deps.nativeSummaryContext,
          target,
          indexPublication,
        },
        logLabel: 'setting_md reindex',
      });
      if (summary.publication) return true;
      return writeIndex(summary, indexBaseline);
    },
  };
}

/** Remove a setting doc's derived index rows and setting_link edges in a single txn. */
export function reindexSettingMdDelete(projectId: string, settingId: string): void {
  const entryId = settingEntryId(projectId, settingId);
  const db = getDb();
  db.transaction(() => {
    const row = db
      .prepare('SELECT project_id,source_kind FROM closure_entry WHERE entry_id=?')
      .get(entryId) as { project_id: string; source_kind: string } | undefined;
    if (row && (row.project_id !== projectId || row.source_kind !== SETTING_MD_SOURCE_KIND)) return;
    db.prepare('DELETE FROM closure_entry WHERE entry_id=? AND project_id=? AND source_kind=?').run(
      entryId,
      projectId,
      SETTING_MD_SOURCE_KIND,
    );

    deleteSettingLinks(db, projectId, entryId);
  })();
}

/** Reindex every `settings/*.md` doc for a project (orphan cleanup + per-doc incremental pass). */
async function runReindexAllSettingMd(
  projectDir: string,
  deps: SettingReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  const db = getDb();

  // 1. Resolve the db project_id + source-of-truth docs.
  const projectId = getProject(path.resolve(projectDir))?.projectId;
  if (!projectId) {
    getLogger().warn(
      { projectDir },
      'setting_md reindex: project not registered - skipping (no registry projectId)',
    );
    return { reindexed: 0, orphaned: 0 };
  }

  const sweepSignal = deps.signal ?? deps.nativeSummaryContext?.abortSignal;
  sweepSignal?.throwIfAborted();
  const project = readSettingLinkProject(db, projectDir, projectId);
  const projectBaseline = JSON.stringify(project);
  const inventory = scanSettingMdInventory(project.physicalProjectPath, sweepSignal);
  if (!inventory.complete)
    getLogger().warn(
      {
        projectId,
        documentCount: inventory.documents.length,
        issueCount: inventory.issues.length,
        issues: inventory.issues.slice(0, 8),
      },
      'setting_md reindex: incomplete settings inventory',
    );
  const inventoryBaseline = JSON.stringify(inventory);
  const seen = new Set<string>();
  const files = inventory.documents.filter((document) => {
    if (!document.settingId || !document.source || seen.has(document.settingId)) return false;
    seen.add(document.settingId);
    return true;
  });
  const scannedEntryIds = new Set(files.map((f) => settingEntryId(projectId, f.settingId)));

  // 2. Orphan cleanup (project + setting_md scope only). entry_id is namespaced
  //    `${projectId}:${settingId}`; recover the settingId suffix by slicing past
  //    the projectId prefix + ':' (projectId is a 5-digit registry id with no
  //    ':', so this is safe even if the settingId itself contains ':').
  let orphaned = 0;
  let indexed: Array<{ entry_id: string }>;
  try {
    indexed = db
      .prepare(
        `SELECT entry_id FROM closure_entry WHERE project_id=? AND source_kind='setting_md'
         UNION SELECT entry_id FROM closure_setting_link_document WHERE project_id=?
         UNION SELECT src_entry_id AS entry_id FROM closure_relation WHERE project_id=? AND source='setting_link'`,
      )
      .all(projectId, projectId, projectId) as Array<{ entry_id: string }>;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectId },
      'setting_md reindex: cannot enumerate indexed docs - skipping orphan cleanup',
    );
    indexed = [];
  }
  const orphans = indexed.filter(
    ({ entry_id }) => entry_id.startsWith(`${projectId}:`) && !scannedEntryIds.has(entry_id),
  );
  if (inventory.complete && orphans.length) {
    const assertCleanupCurrent = () => {
      deps.nativeSummaryContext?.abortSignal.throwIfAborted();
      if (JSON.stringify(readSettingLinkProject(db, projectDir, projectId)) !== projectBaseline)
        throw new Error('setting-link-work-changed-during-cleanup');
      if (
        JSON.stringify(
          scanSettingMdInventory(
            project.physicalProjectPath,
            deps.nativeSummaryContext?.abortSignal,
          ),
        ) !== inventoryBaseline
      )
        throw new Error('setting-link-inventory-changed-during-cleanup');
      deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    };
    db.transaction(() => {
      assertCleanupCurrent();
      for (const { entry_id } of orphans) {
        const owner = db
          .prepare('SELECT project_id,source_kind FROM closure_entry WHERE entry_id=?')
          .get(entry_id) as { project_id: string; source_kind: string } | undefined;
        if (
          owner &&
          (owner.project_id !== projectId || owner.source_kind !== SETTING_MD_SOURCE_KIND)
        )
          continue;
        reindexSettingMdDelete(projectId, entry_id.slice(projectId.length + 1));
        orphaned++;
      }
      assertCleanupCurrent();
    })();
  }

  // 3. Per-doc reindex (hash-skip makes unchanged docs a cheap no-op).
  let reindexed = 0;
  let sawSourceChange = false;
  for (const { relativePath } of files) {
    await yieldToEventLoop(undefined, sweepSignal ? { signal: sweepSignal } : undefined);
    sweepSignal?.throwIfAborted();
    const filePath = path.join(projectDir, relativePath);
    try {
      if (await reindexSettingMdDocument(projectDir, filePath, deps, inventory)) reindexed++;
    } catch (err) {
      sweepSignal?.throwIfAborted();
      if (deps.nativeSummaryContext?.enhancedArmed || isNativeSummaryControlError(err)) throw err;
      if (isRetryableSettingSourceChange(err)) sawSourceChange = true;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), filePath },
        'setting_md reindex: per-doc reindex failed - continuing',
      );
    }
  }

  sweepSignal?.throwIfAborted();
  if (JSON.stringify(readSettingLinkProject(db, projectDir, projectId)) !== projectBaseline) {
    scheduleSettingMdSourceRetry(projectDir, deps);
    throw new Error('setting-link-work-changed-during-sweep');
  }
  const finalInventory = scanSettingMdInventory(
    project.physicalProjectPath,
    deps.nativeSummaryContext?.abortSignal,
  );
  if (JSON.stringify(finalInventory) !== inventoryBaseline) {
    getLogger().warn(
      {
        projectId,
        documentCount: finalInventory.documents.length,
        issueCount: finalInventory.issues.length,
        issues: finalInventory.issues.slice(0, 8),
      },
      'setting_md reindex: settings inventory changed during incremental sweep',
    );
    scheduleSettingMdSourceRetry(projectDir, deps);
    throw new Error('setting-link-inventory-changed-during-sweep');
  }

  if (sawSourceChange) {
    scheduleSettingMdSourceRetry(projectDir, deps);
  } else {
    const resolved = path.resolve(projectDir);
    const retry = sourceRetryStates.get(resolved);
    if (retry) {
      if (retry.timer) clearTimeout(retry.timer);
      sourceRetryStates.delete(resolved);
    }
  }

  return { reindexed, orphaned };
}

/** Per-project serialization wrapper for `runReindexAllSettingMd`. */
const inflightReindexes = new Map<string, Promise<{ reindexed: number; orphaned: number }>>();

function reindexAllSettingMdInternal(
  resolved: string,
  deps: SettingReindexDeps,
  fromRetry: boolean,
): Promise<{ reindexed: number; orphaned: number }> {
  if (!fromRetry) {
    const retry = sourceRetryStates.get(resolved);
    if (retry?.timer) clearTimeout(retry.timer);
    sourceRetryStates.delete(resolved);
  }
  const prior = inflightReindexes.get(resolved);
  const current = prior
    ? prior.then(
        () => runReindexAllSettingMd(resolved, deps),
        () => runReindexAllSettingMd(resolved, deps),
      )
    : runReindexAllSettingMd(resolved, deps);
  inflightReindexes.set(resolved, current);
  const clear = () => {
    if (inflightReindexes.get(resolved) === current) inflightReindexes.delete(resolved);
  };
  void current.then(clear, clear);
  return current;
}

export async function reindexAllSettingMd(
  projectDir: string,
  deps: SettingReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  return reindexAllSettingMdInternal(path.resolve(projectDir), deps, false);
}
