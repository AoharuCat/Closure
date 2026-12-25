import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeconCanonDomain,
  DeconCanonEntry,
  DeconDictionaryEntry,
  DeconEntity,
  DeconJob,
  DeconPassState,
  DeconProductRow,
  DeconReportRow,
  DeconReviewRow,
  MediaUseTarget,
} from '@closure/shared-contracts';
import type { AssetRecord } from '@closure/storage-engine/db/assetRepository';
import { replaceDeconCanonEntries } from '@closure/storage-engine/db/closure-canon';
import {
  replaceDeconEntities,
  upsertDeconDictionary,
  upsertDeconJob,
  upsertDeconPassState,
  upsertDeconProduct,
  upsertDeconReport,
  upsertDeconReview,
} from '@closure/storage-engine/db/closure-decon';
import { getDb } from '@closure/storage-engine/db';
import { SHOWCASE_SANDBOX_PROJECT_ID } from '@closure/storage-engine/db/projectRepository';
import { getLogger } from '@closure/shell-core/logger';
import { assertStrictlyInside } from '@closure/shell-core/core/pathGuard';

export interface ShowcaseMaterialDeconSeedPayload {
  schemaVersion?: number;
  material?: {
    materialId: string;
    scope: 'project';
    projectId: string;
    kind: string;
    name: string;
    format: string;
    sourcePath: string;
    derivedPath: string;
    ratingScope?: 'general';
    status: string;
    provenance: Record<string, unknown>;
    quality: Record<string, unknown>;
    chapters: unknown[];
    chunkSpans: unknown[];
  };
  deconJob?: {
    jobId: string;
    materialRef: string;
    tier: DeconJob['tier'];
    dimensions: string[];
    status: DeconJob['status'];
    budget: DeconJob['budget'];
    cost: DeconJob['cost'];
    error: string | null;
    createdAt: string;
    updatedAt: string;
    passStates?: Array<Pick<DeconPassState, 'pass' | 'unit' | 'status' | 'outputRef'>>;
    reviews?: Array<Pick<DeconReviewRow, 'checkpoint' | 'status' | 'note'>>;
    dictionary?: { entries: DeconDictionaryEntry[] };
    entities?: Array<Omit<DeconEntity, 'materialRef' | 'derivedHash'>>;
    canon?: Array<{
      domain: DeconCanonDomain;
      name: string;
      payload: DeconCanonEntry['payload'];
      anchors: DeconCanonEntry['anchors'];
    }>;
    products?: Array<Pick<DeconProductRow, 'pass' | 'unit' | 'payload'>>;
    reports?: Array<Pick<DeconReportRow, 'kind' | 'unit' | 'dimension' | 'contentMd' | 'anchors'>>;
  };
}

export interface ShowcaseBundledVisualSpec {
  assetId: string;
  assetName: string;
  assetGroup: '角色' | '场景' | '封面';
  summary: string;
  relativePath: string;
  mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  prompt: string;
  model: string;
  seed: number;
  uses: MediaUseTarget[];
}

function makeCharacterVisualSpec(
  id: string,
  name: string,
  summary: string,
  imageFile: string,
  seed: number,
  prompt: string,
): ShowcaseBundledVisualSpec {
  return {
    assetId: `visual-avatar-${id}`,
    assetName: `${name} · 角色头像`,
    assetGroup: '角色',
    summary,
    relativePath: `assets/images/${imageFile}`,
    mimeType: 'image/webp',
    width: 256,
    height: 256,
    prompt,
    model: 'showcase-bundled-static',
    seed,
    uses: [
      { kind: 'character-avatar', subjectId: id, slot: 'avatar' },
      { kind: 'character-portrait', subjectId: id, slot: 'portrait' },
    ],
  };
}

export const SHOWCASE_BUNDLED_VISUAL_SPECS: readonly ShowcaseBundledVisualSpec[] = [
  {
    assetId: 'visual-cover-work-showcase-rice-shower',
    assetName: '《魔法少女米浴》书封',
    assetGroup: '封面',
    summary: '示范书《魔法少女米浴：圣翠特的百日守夜》官方竖版封面',
    relativePath: 'assets/images/cover.webp',
    mimeType: 'image/webp',
    width: 576,
    height: 842,
    prompt:
      'light novel cover art, young magical girl standing on rainy seaside academy clocktower balcony, silver blue night fog, glowing blue rose brooch, warm distant lantern light, clean composition for top title',
    model: 'showcase-bundled-static',
    seed: 20261115,
    uses: [{ kind: 'project-cover', subjectId: 'work-showcase-rice-shower', slot: 'cover' }],
  },
  makeCharacterVisualSpec(
    'char-rice-shower',
    '米浴',
    '主角米浴（蓝蔷薇）角色头像与立绘绑定',
    'avatar-rice.webp',
    20261116,
    'anime character portrait, shy dark-haired girl gardening student with lavender folded ribbon and blue rose silver brooch, soft mist rim light, bust shot',
  ),
  makeCharacterVisualSpec(
    'char-mihono-bourbon',
    '美浦波旁',
    '风纪观测课美浦波旁角色头像与立绘绑定',
    'avatar-bourbon.webp',
    20261117,
    'anime character portrait, composed discipline committee senior girl with brass observation monocle and dark academy uniform, crisp cool lighting, bust shot',
  ),
  makeCharacterVisualSpec(
    'char-hoshino-aoi',
    '星野葵',
    '室友星野葵角色头像与立绘绑定',
    'avatar-aoi.webp',
    20261118,
    'anime character portrait, cheerful academy roommate girl holding warm chamomile teacup, gentle amber lantern lighting, soft watercolor texture, bust shot',
  ),
  makeCharacterVisualSpec(
    'char-stardust-remnant',
    '星屑残响',
    '旧钟楼星屑残响角色头像与立绘绑定',
    'avatar-stardust.webp',
    20261119,
    'anime fantasy silhouette portrait, translucent stardust echo spirit inside old belltower gearwork, pale cyan glow, mysterious calm expression, bust shot',
  ),
  {
    assetId: 'visual-map-map-st-trecent',
    assetName: '圣翠特学园 · 手绘地图',
    assetGroup: '场景',
    summary: '圣翠特学园都市守夜全域手绘场景底图',
    relativePath: 'assets/images/campus-map.webp',
    mimeType: 'image/webp',
    width: 800,
    height: 450,
    prompt:
      'hand-drawn fantasy academy campus map illustration, cliffside school buildings, glass greenhouse, old clocktower, drainage aqueduct, parchment ink style',
    model: 'showcase-bundled-static',
    seed: 20261120,
    uses: [{ kind: 'atlas-base-image', subjectId: 'map-st-trecent', slot: 'base' }],
  },
];

export function getShowcaseBundledAssetRecords(): AssetRecord[] {
  const updatedAt = '2026-11-15T12:00:00.000Z';
  return SHOWCASE_BUNDLED_VISUAL_SPECS.map((spec) => ({
    assetId: spec.assetId,
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    assetType: 'image',
    assetName: spec.assetName,
    assetGroup: spec.assetGroup,
    assetStatus: 'active',
    relativePath: spec.relativePath,
    summary: spec.summary,
    version: 1,
    updatedAt,
  }));
}

const DECON_JOB_CHILD_TABLES = [
  'closure_decon_pass_state',
  'closure_canon_entry',
  'closure_decon_product',
  'closure_decon_report',
  'closure_decon_review',
] as const;

/** Cascade-deletes all 5 `job_id`-scoped decon child tables before deleting `closure_decon_job` rows. */
export function purgeShowcaseDeconChildTables(
  db: ReturnType<typeof getDb>,
  tableNames: ReadonlySet<string>,
  materialRefPrefix: string,
): void {
  if (!tableNames.has('closure_decon_job')) return;
  for (const childTable of DECON_JOB_CHILD_TABLES) {
    if (!tableNames.has(childTable)) continue;
    try {
      db.prepare(
        `DELETE FROM "${childTable}" WHERE job_id IN (SELECT job_id FROM closure_decon_job WHERE material_ref LIKE ?)`,
      ).run(materialRefPrefix);
    } catch (err) {
      getLogger().warn(
        { table: childTable, err },
        'showcase sandbox decon job child cleanup warning',
      );
    }
  }
}

function sha256Prefixed(data: string | Buffer): string {
  const hash = createHash('sha256');
  if (typeof data === 'string') hash.update(data, 'utf8');
  else hash.update(data);
  return `sha256:${hash.digest('hex')}`;
}

function normalizeMaterialText(raw: string): string {
  const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return stripped.replace(/\r\n?/g, '\n');
}

function readRegularFileStrictlyInside(sandboxDir: string, relativePath: string): Buffer | null {
  if (
    typeof relativePath !== 'string' ||
    relativePath.trim().length === 0 ||
    relativePath.includes('\0') ||
    path.isAbsolute(relativePath)
  ) {
    return null;
  }
  const resolvedRoot = path.resolve(sandboxDir);
  const candidate = path.resolve(resolvedRoot, relativePath);
  assertStrictlyInside(resolvedRoot, candidate);

  const relSegments = path.relative(resolvedRoot, candidate).split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (let i = 0; i < relSegments.length; i += 1) {
    cursor = path.join(cursor, relSegments[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (i < relSegments.length - 1 ? !st.isDirectory() : !st.isFile()) return null;
  }

  const realTarget = fs.realpathSync.native(candidate);
  assertStrictlyInside(resolvedRoot, realTarget);
  const realStat = fs.lstatSync(realTarget);
  if (realStat.isSymbolicLink() || !realStat.isFile()) return null;
  return fs.readFileSync(realTarget);
}

/**
 * Injects the bundled read-only material and decon seed for `00000` inside a single SQLite
 * transaction after verifying all file paths are strictly contained non-symlink regular files.
 */
export function seedShowcaseMaterialAndDecon(sandboxDir: string): void {
  try {
    const seedBytes = readRegularFileStrictlyInside(
      sandboxDir,
      path.join('.closure', 'showcase-materials-decon-seed.json'),
    );
    if (!seedBytes) return;

    const seed = JSON.parse(seedBytes.toString('utf8')) as ShowcaseMaterialDeconSeedPayload;
    const mat = seed.material;
    if (
      !mat ||
      mat.scope !== 'project' ||
      mat.projectId !== SHOWCASE_SANDBOX_PROJECT_ID ||
      mat.ratingScope === ('adult_only' as string)
    ) {
      return;
    }

    const rawSourceBytes = readRegularFileStrictlyInside(sandboxDir, mat.sourcePath);
    const rawDerivedBytes = readRegularFileStrictlyInside(sandboxDir, mat.derivedPath);
    if (!rawSourceBytes || !rawDerivedBytes) return;

    const normalizedSource = normalizeMaterialText(rawSourceBytes.toString('utf8'));
    const normalizedDerived = normalizeMaterialText(rawDerivedBytes.toString('utf8'));
    const sourceByteHash = sha256Prefixed(rawSourceBytes);
    const contentHash = sha256Prefixed(normalizedSource);
    const derivedHash = sha256Prefixed(normalizedDerived);
    const charCount = normalizedDerived.length;
    const qualityWithCount = { ...mat.quality, charCount };
    const provenance = { ...mat.provenance, sourcePath: mat.sourcePath };

    const job = seed.deconJob;
    if (
      job !== undefined &&
      job.materialRef !== `project:${SHOWCASE_SANDBOX_PROJECT_ID}:${mat.materialId}`
    ) {
      return;
    }

    const db = getDb();
    const commitSeed = db.transaction(() => {
      db.prepare(
        `INSERT INTO closure_material
           (material_id, scope, project_id, kind, name, source_path, format,
            provenance_json, quality_json, chapters_json, chunk_spans_json,
            content_hash, source_byte_hash, char_count, status, rating_scope, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'general',?)
         ON CONFLICT(material_id) DO UPDATE SET
           name=excluded.name,
           source_path=excluded.source_path,
           provenance_json=excluded.provenance_json,
           quality_json=excluded.quality_json,
           chapters_json=excluded.chapters_json,
           chunk_spans_json=excluded.chunk_spans_json,
           content_hash=excluded.content_hash,
           source_byte_hash=excluded.source_byte_hash,
           char_count=excluded.char_count,
           status=excluded.status,
           rating_scope='general',
           updated_at=excluded.updated_at`,
      ).run(
        mat.materialId,
        'project',
        SHOWCASE_SANDBOX_PROJECT_ID,
        mat.kind,
        mat.name,
        mat.sourcePath,
        mat.format,
        JSON.stringify(provenance),
        JSON.stringify(qualityWithCount),
        JSON.stringify(mat.chapters),
        JSON.stringify(mat.chunkSpans),
        contentHash,
        sourceByteHash,
        charCount,
        mat.status,
        job?.updatedAt ?? '2026-11-15T12:12:00.000Z',
      );

      if (!job) return;
      const zeroCost: DeconJob['cost'] = {
        ...job.cost,
        totalTokens: 0,
        calls: 0,
        byPass: {},
        estimated: false,
      };
      upsertDeconJob({
        jobId: job.jobId,
        materialRef: job.materialRef,
        tier: job.tier,
        dimensions: job.dimensions,
        status: job.status,
        budget: job.budget,
        cost: zeroCost,
        materialContentHash: contentHash,
        derivedHash,
        error: job.error,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      });

      for (const ps of job.passStates ?? []) {
        upsertDeconPassState({
          jobId: job.jobId,
          pass: ps.pass,
          unit: ps.unit,
          status: ps.status,
          outputRef: ps.outputRef ?? null,
          outputHash: sha256Prefixed(`${job.jobId}:${ps.pass}:${ps.unit}:${derivedHash}`),
          updatedAt: job.updatedAt,
        });
      }
      if (job.dictionary) {
        upsertDeconDictionary({
          materialRef: job.materialRef,
          derivedHash,
          entries: job.dictionary.entries,
        });
      }
      if (Array.isArray(job.entities) && job.entities.length > 0) {
        replaceDeconEntities(
          job.materialRef,
          derivedHash,
          job.entities.map((e) => ({
            ...e,
            materialRef: job.materialRef,
            derivedHash,
          })),
        );
      }
      if (Array.isArray(job.canon) && job.canon.length > 0) {
        const byDomain = new Map<DeconCanonDomain, DeconCanonEntry[]>();
        for (const item of job.canon) {
          const list = byDomain.get(item.domain) ?? [];
          list.push({
            jobId: job.jobId,
            domain: item.domain,
            name: item.name,
            payload: item.payload,
            anchors: item.anchors,
            provenance: {
              source: 'decon',
              materialId: mat.materialId,
              bookTitle: mat.name,
            },
          });
          byDomain.set(item.domain, list);
        }
        for (const [domain, entries] of byDomain.entries()) {
          replaceDeconCanonEntries(job.jobId, domain, entries);
        }
      }
      for (const product of job.products ?? []) {
        const ok = upsertDeconProduct({
          jobId: job.jobId,
          pass: product.pass,
          unit: product.unit,
          payload: product.payload,
          updatedAt: job.updatedAt,
        });
        if (!ok) {
          throw new Error(
            `showcase decon product rejected by schema gate: ${product.pass}/${product.unit}`,
          );
        }
      }
      for (const report of job.reports ?? []) {
        const ok = upsertDeconReport({
          jobId: job.jobId,
          kind: report.kind,
          unit: report.unit,
          dimension: report.dimension,
          contentMd: report.contentMd,
          anchors: report.anchors,
          updatedAt: job.updatedAt,
        });
        if (!ok) {
          throw new Error(
            `showcase decon report rejected by schema gate: ${report.kind}/${report.unit}`,
          );
        }
      }
      for (const review of job.reviews ?? []) {
        upsertDeconReview({
          jobId: job.jobId,
          checkpoint: review.checkpoint,
          status: review.status,
          note: review.note,
          updatedAt: job.updatedAt,
        });
      }
    });

    commitSeed();
  } catch (err) {
    getLogger().warn({ sandboxDir, err }, 'showcase sandbox material/decon seed injection warning');
  }
}
