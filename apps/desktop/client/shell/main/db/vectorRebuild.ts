import type {
  DocumentParseIndexLocator,
  DocumentParseIndexObservation,
} from './documentParseIndexConsumer';
import { readGlobalDocumentParseIndex } from './materialIndexer';
import {
  collectWorkSourceManifestRefs,
  isMacosSystemJunkName,
  sameSourceRevision,
  sourceLifecycleRefSchema,
  type SourceRef,
  type WorkSourceManifest,
} from '@closure/shared-contracts';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  assertDocumentParseIndexReadback,
  assertDocumentParseIndexSqlReadback,
  documentParseIndexProjection,
} from './documentParseIndexConsumer';
import { readFileSync, readdirSync } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import { vectorDigest } from '@closure/storage-engine/db/vectorStore';
import { listCraftMdFiles } from '@closure/storage-engine/db/craftKbPaths';
import { getCraftCard, reindexAllCards } from './closureCraftCardRepository';
import { readNativeChapterProjectDocumentWithShaReadonly } from '@closure/storage-engine/fs/nativeProjectDocument';
import { reindexCraftDoc } from './closureCraftIndexer';
import { reindexChapter } from './chapterChunkIndexer';
import {
  isTargetVectorWriter,
  assertGlobalMaterialTargetEntries,
  readVectorOriginal,
  captureVectorSource,
  rebuildDocumentParseIndex,
  VECTOR_POLICIES,
  type VectorSource,
} from './vectorIntegration';
import {
  captureRegisteredSourceInputHandoff,
  captureWorkSourceManifest,
  observeSourceLive,
} from '../fs/sourceObserver';
import { listSettingMdFiles } from '@closure/storage-engine/db/settingMdPaths';
import { inspectVectorMigrationInputs } from '@closure/storage-engine/db/vectorMigration';
import { reindexAll } from './closureIndexer';
import { reindexAssetCards } from './assetCardsIndexer';
import { reindexAllSettingMd } from './settingMdIndexer';
import { rebuildChapterChunks } from './chapterChunkIndexer';
import { reindexChapterSummaryEntry } from './chapterSummaryIndexer';
import {
  reindexMaterial,
  backfillProjectMaterials,
  backfillGlobalMaterials,
  getMaterialRow,
  materialChunkCraftId,
  captureGlobalMaterialOwnerReadWitness,
  currentGlobalMaterialOwnerBinding,
  captureGlobalMaterialIndexLineage,
  derivedRelPathForMaterial,
} from './materialIndexer';
import { reindexAllCraft, scanAndReindexCraftKb } from './closureCraftIndexer';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { isSandboxVectorProbeTarget } from '@closure/storage-engine/db/vectorSpaceProbe';
import { vectorWriterDb as getDb } from './vectorIntegration';
import {
  hasCurrentVectorProjection,
  reconcileVectorPayloads,
  vectorIntegrationAvailable,
  vectorIntegrationDescriptor,
  type VectorPolicy,
} from './vectorIntegration';

export interface VectorRebuildReport {
  registeredWorks: string[];
  originalUnits: number;
  attempted: string[];
  gaps: Array<{ scope: string; reason: string }>;
  payloads: { current: number; unpublished: number; retired: number; errors: number };
  aborted?: boolean;
}
let lastReport: VectorRebuildReport | undefined;
export function vectorRebuildDiagnostics(): VectorRebuildReport | undefined {
  return lastReport;
}
function reportFor(registeredWorks: string[], originalUnits: number): VectorRebuildReport {
  return {
    registeredWorks,
    originalUnits,
    attempted: [],
    gaps: [],
    payloads: { current: 0, unpublished: 0, retired: 0, errors: 0 },
  };
}
async function attempt(
  report: VectorRebuildReport,
  scope: string,
  work: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  report.attempted.push(scope);
  try {
    await work();
  } catch (error) {
    report.gaps.push({ scope, reason: String(error) });
  }
}
async function rebuildWork(
  report: VectorRebuildReport,
  manifest: WorkSourceManifest,
  options: { force?: boolean; signal?: AbortSignal },
): Promise<void> {
  if (options.signal?.aborted) return;
  if (manifest.work.namespace !== 'project')
    throw new Error('vector-rebuild/project-manifest-required');
  const projectId = manifest.work.registryId,
    projectPath = manifest.projectPath;
  if (isSandboxVectorProbeTarget(projectId, projectPath)) return;
  const { signal, force } = options;
  const reindexOptions = { force, signal };
  await yieldToEventLoop();
  if (signal?.aborted) return;
  await attempt(
    report,
    `${projectId}/assets`,
    async () => {
      const result = await reindexAll(projectId, reindexOptions);
      for (const failure of result.failures)
        report.gaps.push({
          scope: `${projectId}/asset/${failure.assetId}`,
          reason: failure.reason,
        });
    },
    signal,
  );
  await yieldToEventLoop();
  if (signal?.aborted) return;
  await attempt(
    report,
    `${projectId}/cards`,
    () => reindexAssetCards(projectPath, reindexOptions),
    signal,
  );
  await yieldToEventLoop();
  if (signal?.aborted) return;
  await attempt(
    report,
    `${projectId}/settings`,
    () => reindexAllSettingMd(projectPath, reindexOptions),
    signal,
  );
  await yieldToEventLoop();
  if (signal?.aborted) return;
  await attempt(
    report,
    `${projectId}/chapters`,
    () => rebuildChapterChunks(projectId, projectPath, reindexOptions),
    signal,
  );
  for (const summary of manifest.chapterSummaries ?? []) {
    await yieldToEventLoop();
    if (signal?.aborted) return;
    await attempt(
      report,
      `${projectId}/summary/${summary.sourceId}`,
      () => reindexChapterSummaryEntry(projectId, projectPath, summary.sourceId, reindexOptions),
      signal,
    );
  }
  for (const material of manifest.materials) {
    await yieldToEventLoop();
    if (signal?.aborted) return;
    await attempt(
      report,
      `${projectId}/material/${material.sourceId}`,
      () => reindexMaterial(material.sourceId, reindexOptions),
      signal,
    );
  }
  await yieldToEventLoop();
  if (signal?.aborted) return;
  // Existing project backfill alone owns discovery/parser admission for this work.
  await attempt(
    report,
    `${projectId}/material-originals`,
    () => backfillProjectMaterials(projectPath, { signal }),
    signal,
  );
}
async function finishReport(
  report: VectorRebuildReport,
  projectId?: string,
  signal?: AbortSignal,
): Promise<VectorRebuildReport> {
  if (signal?.aborted) {
    report.aborted = true;
    lastReport = report;
    return report;
  }
  if (!vectorIntegrationAvailable())
    report.gaps.push({
      scope: 'embedding',
      reason: 'explicit-provider/native-import-owner-unavailable',
    });
  await attempt(
    report,
    'exact-payload-tombstones',
    () => reconcileVectorPayloads({ projectId }),
    signal,
  );
  if (signal?.aborted) {
    report.aborted = true;
    lastReport = report;
    return report;
  }
  const db = getDb();
  const rows = (
    projectId === undefined
      ? db.prepare('SELECT * FROM closure_vector_payload').all()
      : db
          .prepare(`SELECT * FROM closure_vector_payload WHERE lane='entry' AND json_extract(binding_json,'$.work.namespace')='project'
      AND json_extract(binding_json,'$.work.registryId')=?`)
          .all(projectId)
  ) as Array<{
    lane: 'entry' | 'craft';
    entry_id: string;
    policy: VectorPolicy;
    retired: number;
    owner_hash: string | null;
    effect_error: string | null;
  }>;
  const qualified = new Map<string, boolean>();
  let current = 0,
    missing = 0,
    checked = 0;
  for (const row of rows.filter((row) => !row.retired && row.owner_hash !== null)) {
    if (checked > 0 && checked % 4 === 0) {
      await yieldToEventLoop();
    }
    checked += 1;
    if (signal?.aborted) {
      report.aborted = true;
      lastReport = report;
      return report;
    }
    const key = JSON.stringify([row.lane, row.entry_id, row.policy]);
    if (!qualified.has(key))
      qualified.set(key, await hasCurrentVectorProjection(row.lane, row.entry_id, row.policy));
    if (qualified.get(key)) current++;
    else missing++;
  }
  report.payloads = {
    current,
    unpublished: rows.filter((row) => !row.retired && row.owner_hash === null).length,
    retired: rows.filter((row) => row.retired).length,
    errors: rows.filter((row) => row.effect_error !== null).length,
  };
  if (missing)
    report.gaps.push({
      scope: projectId ?? 'payloads',
      reason: `payloads-awaiting-current-readback:${missing}`,
    });
  const pending = (
    projectId === undefined
      ? db.prepare('SELECT COUNT(*) AS n FROM closure_entry WHERE content_hash IS NULL').get()
      : db
          .prepare(
            'SELECT COUNT(*) AS n FROM closure_entry WHERE project_id=? AND content_hash IS NULL',
          )
          .get(projectId)
  ) as { n: number };
  const craftPending =
    projectId === undefined
      ? (
          db
            .prepare('SELECT COUNT(*) AS n FROM closure_craft_entry WHERE content_hash IS NULL')
            .get() as { n: number }
        ).n
      : 0;
  if (pending.n || craftPending)
    report.gaps.push({
      scope: 'pending-embedding',
      reason: `story:${pending.n};craft:${craftPending}`,
    });
  if (!vectorIntegrationDescriptor())
    report.gaps.push({ scope: 'recipe', reason: 'full-provider-descriptor-unavailable' });
  lastReport = report;
  return report;
}

/** Manual project admission never enumerates or schedules other works/global originals. */
export async function rebuildProjectVectorSources(
  projectId: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<VectorRebuildReport> {
  if (options.signal?.aborted) {
    const report = reportFor([projectId], 0);
    report.aborted = true;
    lastReport = report;
    return report;
  }
  const registration = getProjectById(projectId);
  if (!registration?.path || registration.deletedAt !== undefined)
    throw new Error('vector-rebuild/project-unregistered');
  const report = reportFor([projectId], 0);
  if (isSandboxVectorProbeTarget(projectId, registration.path)) return (lastReport = report);
  const manifest = await captureWorkSourceManifest(registration.path);
  if (options.signal?.aborted) {
    report.aborted = true;
    return (lastReport = report);
  }
  if ('error' in manifest) {
    report.gaps.push({ scope: projectId, reason: `${manifest.error}:${manifest.message}` });
    return (lastReport = report);
  }
  if (
    manifest.work.namespace !== 'project' ||
    manifest.work.registryId !== projectId ||
    getProjectById(projectId)?.path !== registration.path
  )
    throw new Error('vector-rebuild/project-scope-changed');
  report.originalUnits =
    manifest.chapters.length +
    manifest.creativeFields.filter((ref) => ref.sourceId === 'asset_cards').length +
    manifest.materials.length +
    (manifest.chapterSummaries?.length ?? 0) +
    (manifest.originalVectorInputs?.length ?? 0);
  if (manifest.originalVectorInputs === undefined || manifest.chapterSummaries === undefined)
    report.gaps.push({ scope: projectId, reason: 'original-input-enumeration-incomplete' });
  await rebuildWork(report, manifest, options);
  return finishReport(report, projectId, options.signal);
}

/** Only existing startup/model-change hosts request the complete registered-source sweep. */
export async function rebuildRegisteredVectorSources(
  options: {
    force?: boolean;
    globalMaterials?: readonly VectorGenerationGlobalMaterial[];
    signal?: AbortSignal;
  } = {},
): Promise<VectorRebuildReport> {
  const { signal, force } = options;
  if (signal?.aborted) {
    const report = reportFor([], 0);
    report.aborted = true;
    return (lastReport = report);
  }
  const handoff = await captureRegisteredSourceInputHandoff(),
    inventory = inspectVectorMigrationInputs(handoff);
  const report = reportFor(
    handoff.works.map((work) => work.registryId),
    inventory.units.length,
  );
  report.gaps.push(...inventory.gaps);
  if (signal?.aborted) {
    report.aborted = true;
    return (lastReport = report);
  }
  for (const work of handoff.works) {
    await yieldToEventLoop();
    if (signal?.aborted) break;
    if (work.status === 'captured') await rebuildWork(report, work.manifest, options);
  }
  if (!signal?.aborted && handoff.global.status === 'captured') {
    const reindexOptions = { force: force ?? false, signal };
    await yieldToEventLoop();
    await attempt(
      report,
      'global/craft-originals-and-orphans',
      () => scanAndReindexCraftKb({ signal }),
      signal,
    );
    await yieldToEventLoop();
    await attempt(
      report,
      'global/craft-documents-and-all-card-statuses',
      () => reindexAllCraft(reindexOptions),
      signal,
    );
    if (!signal?.aborted) {
      const selected = new Set(
        (options.globalMaterials ?? []).map((input) => input.source.sourceId),
      );
      for (const material of handoff.global.manifest.materials)
        if (!selected.has(material.sourceId)) {
          report.gaps.push({
            scope: `global/material/${material.sourceId}`,
            reason: 'global-material-original-not-admitted',
          });
        }
      for (const input of options.globalMaterials ?? []) {
        await yieldToEventLoop();
        if (signal?.aborted) break;
        await attempt(
          report,
          `global/material/${input.source.sourceId}`,
          async () => {
            const [captured] = await captureGlobalGenerationMaterials([input]);
            await rebuildGlobalMaterial(captured!, reindexOptions);
          },
          signal,
        );
      }
      await yieldToEventLoop();
      await attempt(report, 'global/material-originals', () => backfillGlobalMaterials(), signal);
    }
  }
  return finishReport(report, undefined, signal);
}

/** Main supplies explicit existing scope and memory/payload budgets. This is
 * not a claim of global inventory completeness or permission to parse/import. */
export interface VectorGenerationGlobalMaterial {
  /** Exact observed global material ref, including its registered native binding. Data membership only. */
  readonly source: SourceRef;
  /** Explicit actual retained job. Omission does not admit any parsed-document job. */
  readonly documentParse?: DocumentParseIndexLocator;
}
export interface VectorGenerationAdmission {
  readonly projectIds: readonly string[];
  readonly craftDocumentIds: readonly string[];
  readonly craftCardIds: readonly string[];
  readonly globalMaterials?: readonly VectorGenerationGlobalMaterial[];
  readonly maxSnapshotBytes: number;
  readonly maxPayloads: number;
}
export interface CapturedVectorGenerationInputs {
  readonly admission: VectorGenerationAdmission;
  readonly works: readonly WorkSourceManifest[];
  readonly projectPaths: readonly string[];
  readonly craftFiles: ReturnType<typeof listCraftMdFiles>;
  readonly globalMaterials: readonly CapturedGlobalMaterial[];
  readonly originalUnits: number;
  assertCurrent(): Promise<void>;
  assertOriginalsCurrent(): void;
}
interface CapturedGlobalMaterial {
  readonly source: VectorSource;
  readonly lineage: ReturnType<typeof captureGlobalMaterialIndexLineage>;
  readonly documentParse?: DocumentParseIndexObservation;
  assertCurrent(): void;
}
async function captureGlobalGenerationMaterials(
  inputs: readonly VectorGenerationGlobalMaterial[],
): Promise<CapturedGlobalMaterial[]> {
  const captured: CapturedGlobalMaterial[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const ref = sourceLifecycleRefSchema.parse(input.source);
    if (
      ref.work.namespace !== 'global' ||
      ref.domain !== 'material' ||
      !ref.globalMaterialOwner ||
      ref.clock !== 'material-content-hash' ||
      !ref.revision ||
      !ref.contentHash ||
      seen.has(ref.sourceId)
    ) {
      throw new Error('vector-generation/qualified-distinct-global-original-required');
    }
    seen.add(ref.sourceId);
    const witness = captureGlobalMaterialOwnerReadWitness(ref.globalMaterialOwner);
    const source = await captureVectorSource(null, [
      { domain: 'material', sourceId: ref.sourceId },
    ]);
    if (vectorDigest(source.refs) !== vectorDigest([ref]))
      throw new Error('vector-generation/global-source-ref-changed');
    if (
      input.documentParse &&
      (input.documentParse.sourceId !== ref.sourceId ||
        vectorDigest(input.documentParse.namespace) !== vectorDigest(ref.globalMaterialOwner.scope))
    ) {
      throw new Error('vector-generation/global-parsed-namespace-mismatch');
    }
    const documentParse = input.documentParse
      ? await readGlobalDocumentParseIndex(input.documentParse)
      : undefined;
    if (documentParse && documentParse.job.jobId !== input.documentParse!.jobId)
      throw new Error('vector-generation/global-parsed-job-mismatch');
    const lineage = captureGlobalMaterialIndexLineage(ref);
    const current = () =>
      readVectorOriginal(() => {
        witness.assertCurrent();
        lineage.assertCurrent();
        if (!source.current()) throw new Error('vector-generation/global-source-changed');
        documentParse?.assertCurrent();
      });
    current();
    captured.push({
      source,
      lineage,
      ...(documentParse ? { documentParse } : {}),
      assertCurrent: current,
    });
  }
  return captured;
}
async function rebuildGlobalMaterial(
  input: CapturedGlobalMaterial,
  options: { force?: boolean },
): Promise<void> {
  input.assertCurrent();
  const id = input.source.refs[0]!.sourceId;
  const result = await reindexMaterial(id, options);
  input.assertCurrent();
  if (!['written', 'hash-skip'].includes(result.outcome))
    throw new Error(`vector-generation/global-material-${result.outcome}`);
  const material = getMaterialRow(id);
  if (!material || material.scope !== 'global' || material.chunkSpans.length !== result.chunkCount)
    throw new Error('vector-generation/global-material-incomplete');
  if (!material.chunkSpans.length) {
    const relative = derivedRelPathForMaterial(material),
      binding = input.source.refs[0]!.globalMaterialOwner!;
    const observed = relative
      ? readNativeConsumedFile(
          path.join(binding.canonicalMaterialsRoot, relative),
          binding.canonicalMaterialsRoot,
        )
      : undefined;
    if (!observed?.bytes || observed.bytes.toString('utf8').trim()) {
      throw new Error('vector-generation/global-material-zero-output');
    }
    input.assertCurrent();
  }
  if (isTargetVectorWriter())
    assertGlobalMaterialTargetEntries(
      material.chunkSpans.map((span) =>
        materialChunkCraftId(id, span.chapterIndex, span.chunkIndex),
      ),
    );
  else
    for (const span of material.chunkSpans) {
      if (
        !(await hasCurrentVectorProjection(
          'craft',
          materialChunkCraftId(id, span.chapterIndex, span.chunkIndex),
          VECTOR_POLICIES.materials,
        ))
      ) {
        throw new Error('vector-generation/global-material-numeric-not-ready');
      }
      input.assertCurrent();
    }
  if (input.documentParse) {
    await rebuildDocumentParseIndex(input.documentParse);
    // Target acknowledgement checks the HELD action/all captured source guards;
    // the final input check below also checks lineage after this sync SQL read.
    if (!isTargetVectorWriter()) input.assertCurrent();
    if (isTargetVectorWriter()) {
      assertDocumentParseIndexSqlReadback(input.documentParse);
      assertGlobalMaterialTargetEntries(
        documentParseIndexProjection(input.documentParse.job, input.documentParse.artifact).ids,
      );
    } else await assertDocumentParseIndexReadback(input.documentParse);
    input.assertCurrent();
  }
}
function manifestIdentity(value: WorkSourceManifest): string {
  const { capturedAtMs: _, ...identity } = value;
  return vectorDigest(identity);
}
/** No global-material owner is consulted to admit explicitly named craft
 * originals. Missing/unreadable selected originals fail; omitted ones are not
 * counted as completed. Existing discovery retains its user-over-bundled rule. */
export async function captureVectorGenerationInputs(
  admission: VectorGenerationAdmission,
): Promise<CapturedVectorGenerationInputs> {
  const works: WorkSourceManifest[] = [];
  for (const id of [...admission.projectIds].sort()) {
    const registration = getProjectById(id);
    if (!registration?.path || registration.deletedAt !== undefined)
      throw new Error(`vector-generation/project-unregistered:${id}`);
    const manifest = await captureWorkSourceManifest(registration.path);
    if ('error' in manifest)
      throw new Error(`vector-generation/source-unavailable:${id}:${manifest.error}`);
    if (
      manifest.work.namespace !== 'project' ||
      manifest.work.registryId !== id ||
      manifest.originalVectorInputs === undefined ||
      manifest.chapterSummaries === undefined
    )
      throw new Error(`vector-generation/incomplete-original-inventory:${id}`);
    works.push(manifest);
  }
  const globalMaterials = await captureGlobalGenerationMaterials(admission.globalMaterials ?? []);
  const globalWitness =
    admission.globalMaterials === undefined
      ? undefined
      : captureGlobalMaterialOwnerReadWitness(currentGlobalMaterialOwnerBinding());
  const globalInventory = () =>
    admission.globalMaterials !== undefined
      ? getDb()
          .prepare(
            "SELECT material_id FROM closure_material WHERE scope='global' ORDER BY material_id",
          )
          .all()
      : [];
  const globalBaseline = vectorDigest(globalInventory());
  const files = listCraftMdFiles();
  const craftFiles = admission.craftDocumentIds.map((id) => {
    const file = files.find((value) => value.craftId === id);
    if (!file) throw new Error(`vector-generation/craft-original-unavailable:${id}`);
    return file;
  });
  const craftOriginals = () => {
    const current = listCraftMdFiles();
    return craftFiles.map((file) => ({
      file,
      current: current.find((value) => value.craftId === file.craftId),
      digest: vectorDigest(readFileSync(file.filePath, 'utf8')),
    }));
  };
  const cards = () =>
    admission.craftCardIds.map((id) => {
      const card = getCraftCard(id);
      if (!card) throw new Error(`vector-generation/craft-card-unavailable:${id}`);
      return card;
    });
  const baseline = vectorDigest([craftOriginals(), cards()]);
  const projectDocuments = works.map(
    (work) => readNativeChapterProjectDocumentWithShaReadonly(work.projectPath).sha256,
  );
  // The final synchronous CAS includes zero-output originals and additions,
  // not only sources for which a writer happened to produce a vector.
  const sourceInventory = () =>
    works.map((work) => {
      if (work.work.namespace !== 'project') throw new Error('vector-generation/project-required');
      const id = work.work.registryId;
      let chapters: string[];
      try {
        chapters = readdirSync(path.join(work.projectPath, 'chapters'))
          .filter((name) => !isMacosSystemJunkName(name) && name.endsWith('.md'))
          .sort();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        chapters = [];
      }
      return {
        chapters,
        settings: listSettingMdFiles(work.projectPath).sort(),
        assets: getDb()
          .prepare('SELECT asset_id FROM project_assets WHERE project_id=? ORDER BY asset_id')
          .all(id),
        materials: getDb()
          .prepare(
            "SELECT material_id FROM closure_material WHERE scope='project' AND project_id=? ORDER BY material_id",
          )
          .all(id),
        summaries: getDb()
          .prepare(
            'SELECT episode_id FROM closure_chapter_summary WHERE project_id=? ORDER BY episode_id',
          )
          .all(id),
      };
    });
  const inventoryBaseline = vectorDigest(sourceInventory());
  const assertOriginalsCurrent = () =>
    readVectorOriginal(() => {
      globalWitness?.assertCurrent();
      for (const input of globalMaterials) input.assertCurrent();
      if (
        vectorDigest(globalInventory()) !== globalBaseline ||
        vectorDigest([craftOriginals(), cards()]) !== baseline ||
        vectorDigest(sourceInventory()) !== inventoryBaseline ||
        works.some(
          (work, index) =>
            readNativeChapterProjectDocumentWithShaReadonly(work.projectPath).sha256 !==
            projectDocuments[index],
        )
      )
        throw new Error('vector-generation/original-inventory-changed');
      for (const work of works)
        for (const ref of collectWorkSourceManifestRefs(work)) {
          const current = observeSourceLive(work.projectPath, ref);
          if (!current.ok || !sameSourceRevision(ref, current.observation.ref))
            throw new Error('vector-generation/original-revision-changed');
        }
    });
  return {
    admission,
    works,
    projectPaths: works.map((work) => work.projectPath).sort(),
    craftFiles,
    globalMaterials,
    originalUnits:
      works.reduce(
        (n, work) =>
          n +
          work.chapters.length +
          work.materials.length +
          work.chapterSummaries!.length +
          work.originalVectorInputs!.length +
          work.creativeFields.filter((ref) => ref.sourceId === 'asset_cards').length,
        0,
      ) +
      craftFiles.length +
      admission.craftCardIds.length +
      globalMaterials.length +
      globalMaterials.filter((input) => input.documentParse).length,
    assertOriginalsCurrent,
    async assertCurrent() {
      for (const work of works) {
        const current = await readVectorOriginal(() => captureWorkSourceManifest(work.projectPath));
        if ('error' in current || manifestIdentity(current) !== manifestIdentity(work))
          throw new Error('vector-generation/source-inventory-changed');
      }
      assertOriginalsCurrent();
    },
  };
}

/** Reuses the actual original assemblers and their source/transaction CAS in
 * the target's isolated DB. No material discovery/parser/backfill is scheduled.
 * Counts detect swallowed producer failures; exact SQL/vector-store/source readback
 * remains mandatory and is performed by the generation owner afterwards. */
export async function rebuildTargetVectorSources(
  inputs: CapturedVectorGenerationInputs,
  rebuildOptions?: { signal?: AbortSignal },
): Promise<void> {
  if (!isTargetVectorWriter()) throw new Error('vector-generation/isolated-writer-required');
  const signal = rebuildOptions?.signal;
  signal?.throwIfAborted();
  const options = { force: true };
  for (const manifest of inputs.works) {
    signal?.throwIfAborted();
    if (manifest.work.namespace !== 'project')
      throw new Error('vector-generation/project-required');
    const id = manifest.work.registryId,
      projectPath = manifest.projectPath;
    if (isSandboxVectorProbeTarget(id, projectPath)) continue;
    const assets = await reindexAll(id, options);
    const expectedAssets = manifest.originalVectorInputs!.filter(
      (input) => input.kind === 'asset-metadata',
    ).length;
    if (assets.failures.length || assets.reindexed !== expectedAssets)
      throw new Error('vector-generation/asset-writer-incomplete');
    signal?.throwIfAborted();
    const doc = readNativeChapterProjectDocumentWithShaReadonly(projectPath).doc;
    const cards = await reindexAssetCards(projectPath, options);
    if (cards.reindexed !== (Array.isArray(doc.asset_cards) ? doc.asset_cards.length : 0))
      throw new Error('vector-generation/card-writer-incomplete');
    signal?.throwIfAborted();
    const settings = await reindexAllSettingMd(projectPath, options);
    if (
      settings.reindexed !==
      manifest.originalVectorInputs!.filter((input) => input.kind === 'setting-markdown').length
    )
      throw new Error('vector-generation/setting-writer-incomplete');
    for (const chapter of manifest.chapters) {
      signal?.throwIfAborted();
      const result = await reindexChapter(id, projectPath, chapter.sourceId, options);
      if (!['written', 'hash-skip', 'empty'].includes(result.outcome))
        throw new Error(`vector-generation/chapter-${result.outcome}`);
    }
    for (const summary of manifest.chapterSummaries!) {
      signal?.throwIfAborted();
      await reindexChapterSummaryEntry(id, projectPath, summary.sourceId, options);
    }
    for (const material of manifest.materials) {
      signal?.throwIfAborted();
      const result = await reindexMaterial(material.sourceId, options);
      if (!['written', 'hash-skip', 'empty'].includes(result.outcome))
        throw new Error(`vector-generation/material-${result.outcome}`);
    }
  }
  for (const input of inputs.globalMaterials) {
    signal?.throwIfAborted();
    await rebuildGlobalMaterial(input, options);
  }
  for (const file of inputs.craftFiles) {
    signal?.throwIfAborted();
    await reindexCraftDoc(file.filePath, file.sourceKind, options);
    if (
      !(await hasCurrentVectorProjection(
        'craft',
        file.craftId,
        (
          await import('./vectorIntegration')
        ).VECTOR_POLICIES.craft,
      ))
    )
      throw new Error('vector-generation/craft-writer-incomplete');
  }
  signal?.throwIfAborted();
  if (
    (await reindexAllCards({}, inputs.admission.craftCardIds)) !==
    inputs.admission.craftCardIds.length
  )
    throw new Error('vector-generation/claim-writer-incomplete');
}
