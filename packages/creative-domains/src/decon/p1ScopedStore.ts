import {
  DECON_PASS_UNIT_ALL,
  deconScopedDictionaryPayloadSchema,
  deconScopedEntitiesPayloadSchema,
  type DeconDictionary,
  type DeconEntity,
  type DeconJob,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  getDeconDictionary,
  getDeconProduct,
  listDeconEntities,
  replaceDeconEntitiesWithPassState,
  upsertDeconDictionary,
  upsertDeconPassState,
  upsertDeconProduct,
} from '@closure/storage-engine/db/closure-decon';
import {
  DECON_SCOPED_P1A_PRODUCT_UNIT,
  DECON_SCOPED_P1C_PRODUCT_UNIT,
  isFullBookScope,
  shouldWriteMaterialLevelP1Artifacts,
} from './deconScope';

/** Read job-scoped P1a dictionary stored in `closure_decon_product` (or null). */
export function getScopedDeconDictionary(
  jobId: string,
  job: Pick<DeconJob, 'materialRef' | 'derivedHash'>,
): DeconDictionary | null {
  const row = getDeconProduct(jobId, 'p1a', DECON_SCOPED_P1A_PRODUCT_UNIT);
  if (row === null) return null;
  const parsed = deconScopedDictionaryPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return null;
  return {
    materialRef: parsed.data.materialRef ?? job.materialRef,
    derivedHash: parsed.data.derivedHash ?? job.derivedHash,
    entries: parsed.data.entries,
  };
}

/**
 * Resolve the effective P1a dictionary for a job:
 * full-book material-level dictionary first (partial scopes inherit it),
 * then job-scoped `p1a/dictionary` product for partial-scope jobs.
 */
export function getEffectiveDeconDictionary(
  jobId: string,
  job: Pick<DeconJob, 'materialRef' | 'derivedHash' | 'scope'>,
): DeconDictionary | null {
  const materialDict = getDeconDictionary(job.materialRef, job.derivedHash);
  if (materialDict !== null) return materialDict;
  if (!isFullBookScope(job.scope)) {
    return getScopedDeconDictionary(jobId, job);
  }
  return null;
}

/** Read job-scoped P1c entities stored in `closure_decon_product` (or null). */
export function getScopedDeconEntities(jobId: string): DeconEntity[] | null {
  const row = getDeconProduct(jobId, 'p1c', DECON_SCOPED_P1C_PRODUCT_UNIT);
  if (row === null) return null;
  const parsed = deconScopedEntitiesPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return null;
  return parsed.data.entities;
}

/**
 * Resolve the effective P1c entity list for a job:
 * partial-scope jobs read their job-scoped `p1c/entities` product;
 * full-book jobs read material-level `closure_decon_entity`.
 */
export function listEffectiveDeconEntities(
  jobId: string,
  job: Pick<DeconJob, 'materialRef' | 'derivedHash' | 'scope'>,
): DeconEntity[] {
  if (!shouldWriteMaterialLevelP1Artifacts(job.scope)) {
    return getScopedDeconEntities(jobId) ?? [];
  }
  return listDeconEntities(job.materialRef, job.derivedHash);
}

/**
 * Persist a P1a dictionary respecting scope isolation:
 * full-book writes material-level `closure_decon_dictionary`;
 * partial scope writes job-scoped `closure_decon_product(jobId, 'p1a', 'dictionary')`.
 */
export function saveDeconDictionaryArtifact(
  jobId: string,
  job: Pick<DeconJob, 'scope'>,
  dictionary: DeconDictionary,
  outputHash: string,
  nowIso: string,
): boolean {
  if (shouldWriteMaterialLevelP1Artifacts(job.scope)) {
    getDb().transaction(() => {
      upsertDeconDictionary(dictionary);
      upsertDeconPassState({
        jobId,
        pass: 'p1a',
        unit: DECON_PASS_UNIT_ALL,
        status: 'done',
        outputRef: 'dictionary:all',
        outputHash,
        updatedAt: nowIso,
      });
    })();
    return true;
  }
  return getDb().transaction(() => {
    const ok = upsertDeconProduct({
      jobId,
      pass: 'p1a',
      unit: DECON_SCOPED_P1A_PRODUCT_UNIT,
      payload: {
        entries: dictionary.entries,
        materialRef: dictionary.materialRef,
        derivedHash: dictionary.derivedHash,
      },
      updatedAt: nowIso,
    });
    if (ok) {
      upsertDeconPassState({
        jobId,
        pass: 'p1a',
        unit: DECON_PASS_UNIT_ALL,
        status: 'done',
        outputRef: `product:p1a:${DECON_SCOPED_P1A_PRODUCT_UNIT}`,
        outputHash,
        updatedAt: nowIso,
      });
    }
    return ok;
  })();
}

/**
 * Persist P1c aggregated entities respecting scope isolation:
 * full-book replaces material-level `closure_decon_entity`;
 * partial scope writes job-scoped `closure_decon_product(jobId, 'p1c', 'entities')`.
 */
export function saveDeconEntitiesArtifact(
  jobId: string,
  job: Pick<DeconJob, 'materialRef' | 'derivedHash' | 'scope'>,
  entities: DeconEntity[],
  outputHash: string,
  nowIso: string,
): boolean {
  if (shouldWriteMaterialLevelP1Artifacts(job.scope)) {
    replaceDeconEntitiesWithPassState(job.materialRef, job.derivedHash, entities, {
      jobId,
      pass: 'p1c',
      unit: DECON_PASS_UNIT_ALL,
      status: 'done',
      outputRef: 'entity:all',
      outputHash,
      updatedAt: nowIso,
    });
    return true;
  }
  return getDb().transaction(() => {
    const ok = upsertDeconProduct({
      jobId,
      pass: 'p1c',
      unit: DECON_SCOPED_P1C_PRODUCT_UNIT,
      payload: { entities },
      updatedAt: nowIso,
    });
    if (ok) {
      upsertDeconPassState({
        jobId,
        pass: 'p1c',
        unit: DECON_PASS_UNIT_ALL,
        status: 'done',
        outputRef: `product:p1c:${DECON_SCOPED_P1C_PRODUCT_UNIT}`,
        outputHash,
        updatedAt: nowIso,
      });
    }
    return ok;
  })();
}
