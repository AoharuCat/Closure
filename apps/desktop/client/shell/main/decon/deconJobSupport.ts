import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  DeconP1Inheritance,
  DeconPassState,
  DeconScopeConfig,
  Material,
} from '@closure/shared-contracts';
import { DECON_PASS_UNIT_ALL } from '@closure/shared-contracts';
import {
  carryoverDeconChapterFacts,
  getDeconDictionary,
  listDeconChapterFacts,
  listDeconEntities,
  upsertDeconPassState,
} from '@closure/storage-engine/db/closure-decon';
import { derivedRelPathForMaterial, getGlobalMaterialsRoot } from '../db/materialIndexer';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { splitParagraphBlocks } from '../ipc/toolHandlers/materialIngest';
import { getLogger } from '@closure/shell-core/logger';
import { isFullBookScope, resolveJobTargetChapters } from '@closure/creative-domains/decon/deconScope';

function readDerivedTextLocal(material: Material): string | null {
  const derivedRel = derivedRelPathForMaterial(material);
  if (derivedRel === null) return null;
  let root: string | null = null;
  if (material.scope === 'global') root = getGlobalMaterialsRoot();
  else if (material.projectId !== null) {
    const projectPath = getProjectById(material.projectId)?.path;
    if (typeof projectPath === 'string' && projectPath.length > 0) {
      root = path.join(path.resolve(projectPath), 'materials');
    }
  }
  if (root === null) return null;
  try {
    const raw = readFileSync(path.join(root, derivedRel), 'utf-8');
    return (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).replace(/\r\n?/g, '\n');
  } catch {
    return null;
  }
}

/** Best-effort carryover of chapter facts across derived_hash revisions using chapter_content_hash. */
export function tryCarryoverDeconFacts(
  material: Material,
  materialRef: string,
  derivedHash: string,
  readDerived?: (m: Material) => string | null,
  oldDerivedHash?: string,
): void {
  try {
    const derived = (readDerived ?? readDerivedTextLocal)(material);
    if (!derived || material.chapters.length === 0) return;
    carryoverDeconChapterFacts({
      materialRef,
      newDerivedHash: derivedHash,
      newDerived: derived,
      newChapters: material.chapters,
      newBlocks: splitParagraphBlocks(derived),
      ...(oldDerivedHash !== undefined ? { oldDerivedHash } : {}),
    });
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), materialRef },
      'decon: chapter_content_hash carryover skipped (best-effort)',
    );
  }
}

export interface DeconP1InheritHooks {
  hashDictionary: (dict: NonNullable<ReturnType<typeof getDeconDictionary>>) => string;
  hashFacts: (facts: ReturnType<typeof listDeconChapterFacts>[number]['facts']) => string;
  hashEntities: (entities: ReturnType<typeof listDeconEntities>) => string;
}

/** Pre-populate done pass_state rows for inherited P1 artifacts respecting scope boundaries. */
export function applyScopedDeconP1Inheritance(input: {
  jobId: string;
  material: Material;
  materialRef: string;
  derivedHash: string;
  scope: DeconScopeConfig;
  now: string;
  hooks: DeconP1InheritHooks;
  factsOnly?: boolean;
}): { inheritedP1: DeconP1Inheritance; p1bCachedCount: number } {
  const { jobId, material, materialRef, derivedHash, scope, now, hooks, factsOnly } = input;
  const makeDone = (
    pass: string,
    unit: string,
    outputRef: string,
    outputHash: string,
  ): DeconPassState => ({
    jobId,
    pass,
    unit,
    status: 'done',
    outputRef,
    outputHash,
    updatedAt: now,
  });
  const targetChapters = resolveJobTargetChapters(material.chapters, scope);
  const targetIndexSet = new Set(targetChapters.map((ch) => ch.index));
  const inheritedP1: DeconP1Inheritance = { p1a: false, p1b: false, p1c: false };

  if (!factsOnly) {
    const dictionary = getDeconDictionary(materialRef, derivedHash);
    if (dictionary !== null) {
      upsertDeconPassState(
        makeDone('p1a', DECON_PASS_UNIT_ALL, 'dictionary:all', hooks.hashDictionary(dictionary)),
      );
      inheritedP1.p1a = true;
    }
  }

  let p1bCachedCount = 0;
  for (const row of listDeconChapterFacts(materialRef, derivedHash)) {
    if (!targetIndexSet.has(row.chapterIndex)) continue;
    p1bCachedCount += 1;
    upsertDeconPassState(
      makeDone(
        'p1b',
        String(row.chapterIndex),
        `facts:${row.chapterIndex}`,
        hooks.hashFacts(row.facts),
      ),
    );
  }
  if (targetChapters.length > 0 && p1bCachedCount >= targetChapters.length) inheritedP1.p1b = true;

  if (!factsOnly && isFullBookScope(scope)) {
    const entities = listDeconEntities(materialRef, derivedHash);
    if (entities.length > 0) {
      upsertDeconPassState(
        makeDone('p1c', DECON_PASS_UNIT_ALL, 'entity:all', hooks.hashEntities(entities)),
      );
      inheritedP1.p1c = true;
    }
  }
  return { inheritedP1, p1bCachedCount };
}
