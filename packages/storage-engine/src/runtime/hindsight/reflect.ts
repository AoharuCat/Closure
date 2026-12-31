import type Database from 'better-sqlite3';
import {
  HINDSIGHT_MENTAL_MODEL_KEYS,
  HINDSIGHT_RATING_SCOPES,
  hindsightReflectInputSchema,
  type HindsightMentalModel,
  type HindsightMentalModelKey,
  type HindsightPromoteScopeInput,
  type HindsightPromoteScopeResult,
  type HindsightRatingScope,
  type HindsightReflectInput,
  type HindsightReflectResult,
} from '@closure/shared-contracts';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  consolidateUnitsForMentalModel,
  promoteHindsightScope,
  type ConsolidatedCluster,
} from './consolidation';
import {
  estimateTokenCount,
  openGlobalHindsightDb,
  openProjectHindsightDb,
  rowToMentalModel,
  type HindsightStoreOptions,
  type HsMentalModelRow,
} from './store';

export const DEFAULT_MENTAL_MODEL_MAX_TOKENS = 800;
export const HARD_MENTAL_MODEL_MAX_TOKENS = 1000;

const MODEL_TITLES: Readonly<Record<HindsightMentalModelKey, string>> = Object.freeze({
  prose_charter: '文风与表达宪章 (Prose Charter)',
  narrative_craft_charter: '叙事与结构手艺宪章 (Narrative Craft Charter)',
  character_voice_charter: '角色声线与人设宪章 (Character Voice Charter)',
  craft_evolution_ledger: 'AI 改稿自进化手艺账本 (Craft Evolution Ledger)',
});

function formatSourceTag(source: ConsolidatedCluster['primaryUnit']['source']): string {
  switch (source) {
    case 'author_explicit':
      return '作者明示';
    case 'opening_arena_feedback':
      return '开篇评审';
    case 'author_edit_diff':
      return '改稿习惯';
    case 'self_revision_lesson':
      return '自进化验证';
    case 'system_reflect':
      return '综合提炼';
  }
}

function formatClusterLine(
  cluster: ConsolidatedCluster,
  modelKey: HindsightMentalModelKey,
): string {
  const unit = cluster.primaryUnit;
  const badges: string[] = [formatSourceTag(unit.source)];
  if (unit.locked) badges.push('锁定');
  if (cluster.totalProofCount >= 2) badges.push(`×${cluster.totalProofCount}`);
  if (
    modelKey === 'craft_evolution_ledger' &&
    typeof unit.avgCounterfactualDelta === 'number' &&
    Number.isFinite(unit.avgCounterfactualDelta)
  ) {
    const sign = unit.avgCounterfactualDelta >= 0 ? '+' : '';
    badges.push(`Δ${sign}${unit.avgCounterfactualDelta.toFixed(2)}`);
  }
  const entityPrefix = cluster.entityRefs.length > 0 ? `【${cluster.entityRefs.join('/')}】` : '';
  const replacementSuffix = cluster.positiveReplacement
    ? ` -> 改用：${cluster.positiveReplacement}`
    : '';
  return `- [${badges.join('·')}] ${entityPrefix}${unit.content}${replacementSuffix}`;
}

export function compileBoundedMentalModelMarkdown(
  modelKey: HindsightMentalModelKey,
  clusters: readonly ConsolidatedCluster[],
  maxTokens: number,
): { markdown: string; basedOnUnitIds: string[]; tokenEstimate: number } {
  const budget = Math.max(100, Math.min(HARD_MENTAL_MODEL_MAX_TOKENS, Math.floor(maxTokens)));
  if (clusters.length === 0) {
    return { markdown: '', basedOnUnitIds: [], tokenEstimate: 0 };
  }

  const header = `### ${MODEL_TITLES[modelKey]}`;
  const lines: string[] = [header];
  const basedOnSet = new Set<string>();
  let usedTokens = estimateTokenCount(header);

  for (const cluster of clusters) {
    const line = formatClusterLine(cluster, modelKey);
    const lineTokens = estimateTokenCount(line) + 1;
    if (usedTokens + lineTokens > budget && lines.length > 1) {
      break;
    }
    lines.push(line);
    usedTokens += lineTokens;
    for (const id of cluster.supportingUnitIds) {
      basedOnSet.add(id);
    }
  }

  const markdown = lines.join('\n');
  const finalTokens = estimateTokenCount(markdown);
  return {
    markdown,
    basedOnUnitIds: [...basedOnSet],
    tokenEstimate: finalTokens,
  };
}

export interface ReflectInDbOptions {
  readonly modelKeys?: readonly HindsightMentalModelKey[];
  readonly ratingScopes?: readonly HindsightRatingScope[];
  readonly forceRebuild?: boolean;
  readonly maxTokensPerModel?: number;
}

/**
 * Rebuild dirty (or forced) O(1) standing Mental Models inside a specific SQLite DB.
 * Precisely records `based_on_unit_ids_json` for surgical retraction self-healing.
 */
export function reflectMentalModelsInDb(
  db: Database.Database,
  options: ReflectInDbOptions = {},
): HindsightReflectResult {
  const targetKeys: readonly HindsightMentalModelKey[] =
    options.modelKeys && options.modelKeys.length > 0
      ? options.modelKeys
      : HINDSIGHT_MENTAL_MODEL_KEYS;
  const targetScopes: readonly HindsightRatingScope[] =
    options.ratingScopes && options.ratingScopes.length > 0
      ? options.ratingScopes
      : HINDSIGHT_RATING_SCOPES;
  const maxTokens = Math.min(
    HARD_MENTAL_MODEL_MAX_TOKENS,
    Math.max(100, options.maxTokensPerModel ?? DEFAULT_MENTAL_MODEL_MAX_TOKENS),
  );
  const force = options.forceRebuild === true;

  const rebuiltModels: HindsightMentalModel[] = [];
  const skippedSet = new Set<HindsightMentalModelKey>();
  let consolidatedCount = 0;
  const now = Date.now();

  const selectModelStmt = db.prepare(
    'SELECT * FROM hs_mental_models WHERE model_key = ? AND rating_scope = ?',
  );
  const upsertModelStmt = db.prepare(
    `INSERT INTO hs_mental_models (
       model_key, rating_scope, markdown, based_on_unit_ids_json,
       token_estimate, dirty, version, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(model_key, rating_scope) DO UPDATE SET
       markdown = excluded.markdown,
       based_on_unit_ids_json = excluded.based_on_unit_ids_json,
       token_estimate = excluded.token_estimate,
       dirty = 0,
       version = excluded.version,
       updated_at_ms = excluded.updated_at_ms`,
  );

  const tx = db.transaction(() => {
    for (const modelKey of targetKeys) {
      let rebuiltAnyScope = false;
      for (const ratingScope of targetScopes) {
        const existing = selectModelStmt.get(modelKey, ratingScope) as HsMentalModelRow | undefined;
        const isDirty = !existing || Number(existing.dirty) === 1;
        if (!force && !isDirty) {
          continue;
        }
        const clusters = consolidateUnitsForMentalModel(db, modelKey, ratingScope);
        // Avoid materializing empty adult_only rows unless an existing row needed clearing
        if (clusters.length === 0 && !existing) {
          continue;
        }
        const compiled = compileBoundedMentalModelMarkdown(modelKey, clusters, maxTokens);
        const nextVersion = (existing ? Number(existing.version) : 0) + 1;
        upsertModelStmt.run(
          modelKey,
          ratingScope,
          compiled.markdown,
          JSON.stringify(compiled.basedOnUnitIds),
          compiled.tokenEstimate,
          nextVersion,
          now,
        );
        const savedRow = selectModelStmt.get(modelKey, ratingScope) as HsMentalModelRow;
        rebuiltModels.push(rowToMentalModel(savedRow));
        consolidatedCount += clusters.length;
        rebuiltAnyScope = true;
      }
      if (!rebuiltAnyScope) {
        skippedSet.add(modelKey);
      }
    }
  });

  tx();

  return {
    rebuiltModels,
    skippedModels: [...skippedSet],
    consolidatedCount,
  };
}

/**
 * Public Reflect primitive: compiles dirty/requested Mental Models for a project
 * (and optionally the cross-book global author DB, strictly `ratingScope = 'general'`).
 */
export function reflectHindsightMentalModels(
  projectPath: string,
  rawInput: HindsightReflectInput = {},
  options: HindsightStoreOptions = {},
): HindsightReflectResult {
  assertNotShowcaseSandboxWrite(projectPath);
  const input = hindsightReflectInputSchema.parse(rawInput);

  const projectDb = openProjectHindsightDb(projectPath, { busyTimeoutMs: options.busyTimeoutMs });
  const projectRes = reflectMentalModelsInDb(projectDb, {
    modelKeys: input.modelKeys,
    ratingScopes: input.ratingScopes,
    forceRebuild: input.forceRebuild,
    maxTokensPerModel: input.maxTokensPerModel,
  });

  if (!input.includeGlobal) {
    return projectRes;
  }

  const globalDb = openGlobalHindsightDb(options.globalDbPath, {
    busyTimeoutMs: options.busyTimeoutMs,
    callerProjectPath: projectPath,
  });
  // Global author DB NEVER contains adult_only mental models.
  const globalRes = reflectMentalModelsInDb(globalDb, {
    modelKeys: input.modelKeys,
    ratingScopes: ['general'],
    forceRebuild: input.forceRebuild,
    maxTokensPerModel: input.maxTokensPerModel,
  });

  return {
    rebuiltModels: [...projectRes.rebuiltModels, ...globalRes.rebuiltModels],
    skippedModels: projectRes.skippedModels.filter((k) => globalRes.skippedModels.includes(k)),
    consolidatedCount: projectRes.consolidatedCount + globalRes.consolidatedCount,
  };
}

/**
 * Convenience primitive: promote/demote a memory unit's scope and immediately rebuild
 * affected dirty Mental Models in both project and (when promoted to global) global DBs.
 */
export function promoteScopeAndReflect(
  projectPath: string,
  input: HindsightPromoteScopeInput,
  options: HindsightStoreOptions & { readonly allowOverwriteLocked?: boolean } = {},
): HindsightPromoteScopeResult {
  return promoteHindsightScope(projectPath, input, {
    ...options,
    rebuildDirtyModels: (db, modelKeys, ratingScope) => {
      const res = reflectMentalModelsInDb(db, {
        modelKeys,
        ratingScopes: [ratingScope],
        forceRebuild: true,
      });
      return res.rebuiltModels.map((m) => m.modelKey);
    },
  });
}
