import fs from 'node:fs';
import path from 'node:path';
import {
  validateVisualProductionDag,
  visualCadencePresetSchema,
  visualDirectorPolicySchema,
  visualProductionPlanSchema,
  type VisualCadencePreset,
  type VisualDirectorPolicy,
  type VisualProductionPlan,
} from '@closure/shared-contracts';
import {
  getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import { VisualDirectorEngine } from '@closure/media-research/imageStudio/visualDirectorEngine';
import { getLogger } from '@closure/shell-core/logger';
import { assertSafePath, assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import { asRecord, extractProjectDirFromReq } from './visualDirectorAuthHelpers';
import { normalizeVisualPathKey } from '@closure/media-research/imageStudio/visualDualTrackGuard';

export interface ShowcaseDirectorSeedBundle {
  readonly policy: VisualDirectorPolicy;
  readonly cadencePreset: VisualCadencePreset;
  readonly plan: VisualProductionPlan;
}

export interface DirectorPlanView {
  readonly projectId: string;
  readonly policy: VisualDirectorPolicy;
  readonly cadencePreset: VisualCadencePreset;
  readonly plan: VisualProductionPlan | null;
}

const SHOWCASE_DIRECTOR_SEED_FILENAME = 'showcase-visual-director-seed.json';

function readVerifiedRegularSeedFile(activeDir: string): string | null {
  assertSafePath(activeDir);
  const closureDir = path.resolve(activeDir, '.closure');
  const seedPath = path.resolve(closureDir, SHOWCASE_DIRECTOR_SEED_FILENAME);
  assertStrictlyInside(activeDir, closureDir);
  assertStrictlyInside(activeDir, seedPath);

  let closureStat: fs.Stats;
  let seedStat: fs.Stats;
  try {
    closureStat = fs.lstatSync(closureDir);
    seedStat = fs.lstatSync(seedPath);
  } catch {
    return null;
  }
  if (closureStat.isSymbolicLink() || !closureStat.isDirectory()) {
    return null;
  }
  if (seedStat.isSymbolicLink() || !seedStat.isFile()) {
    return null;
  }

  const realSeedPath = fs.realpathSync.native(seedPath);
  assertStrictlyInside(activeDir, realSeedPath);
  const realStat = fs.lstatSync(realSeedPath);
  if (realStat.isSymbolicLink() || !realStat.isFile()) {
    return null;
  }
  return fs.readFileSync(realSeedPath, 'utf8');
}

/**
 * Loads the read-only Visual Director seed for the active `00000` showcase sandbox.
 * Enforces active sandbox registration, strict path/symlink checks, zero-cost billing
 * invariants, and DAG acyclicity before returning anything.
 */
export function loadShowcaseDirectorSeed(rawReq: unknown): ShowcaseDirectorSeedBundle | null {
  try {
    const activeDirRaw = getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)?.path;
    if (typeof activeDirRaw !== 'string' || activeDirRaw.trim().length === 0) {
      return null;
    }
    const activeDir = path.resolve(activeDirRaw);
    const reqDir = extractProjectDirFromReq(asRecord(rawReq));
    if (reqDir && normalizeVisualPathKey(reqDir) !== normalizeVisualPathKey(activeDir)) {
      return null;
    }

    const rawText = readVerifiedRegularSeedFile(activeDir);
    if (rawText === null) {
      return null;
    }

    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const planRes = visualProductionPlanSchema.safeParse(record.plan);
    if (!planRes.success) {
      return null;
    }
    const plan = planRes.data;
    if (
      plan.projectId !== SHOWCASE_SANDBOX_PROJECT_ID ||
      plan.llmTokensConsumed !== 0 ||
      plan.totalEstimatedAnlas !== 0 ||
      plan.paidCandidateCount !== 0 ||
      plan.candidates.some((candidate) => candidate.estimatedAnlas !== 0)
    ) {
      return null;
    }

    const dagCheck = validateVisualProductionDag(plan.candidates, plan.executionOrder);
    if (!dagCheck.ok) {
      getLogger().warn(
        { error: dagCheck.error },
        'showcase visual director readonly seed rejected by DAG validator',
      );
      return null;
    }

    const policyRes = visualDirectorPolicySchema.safeParse(record.policy ?? plan.policy);
    const cadenceRes = visualCadencePresetSchema.safeParse(
      record.cadencePreset ?? plan.cadencePreset,
    );
    if (!policyRes.success || !cadenceRes.success) {
      return null;
    }

    return {
      policy: policyRes.data,
      cadencePreset: cadenceRes.data,
      plan,
    };
  } catch (err) {
    getLogger().warn({ err }, 'showcase visual director readonly seed load skipped');
    return null;
  }
}

export function resolveDirectorPlanView(
  projectId: string,
  rawReq: unknown,
  getDirectorEngine: (projectId: string) => VisualDirectorEngine,
  directorEngines: Map<string, VisualDirectorEngine>,
  cachedPlans: Map<string, VisualProductionPlan>,
): DirectorPlanView {
  if (projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
    const activeDir = getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)?.path;
    if (typeof activeDir !== 'string' || activeDir.trim().length === 0) {
      directorEngines.delete(SHOWCASE_SANDBOX_PROJECT_ID);
      cachedPlans.delete(SHOWCASE_SANDBOX_PROJECT_ID);
      const defaults = new VisualDirectorEngine();
      return {
        projectId,
        policy: defaults.getPolicy(),
        cadencePreset: defaults.getCadencePreset(),
        plan: null,
      };
    }

    const engine = getDirectorEngine(projectId);
    let plan = cachedPlans.get(projectId) ?? null;
    if (plan === null) {
      const seed = loadShowcaseDirectorSeed(rawReq);
      if (seed) {
        engine.setPolicy(seed.policy);
        engine.setCadencePreset(seed.cadencePreset);
        cachedPlans.set(projectId, seed.plan);
        plan = seed.plan;
      }
    }
    return {
      projectId,
      policy: engine.getPolicy(),
      cadencePreset: engine.getCadencePreset(),
      plan,
    };
  }

  const engine = getDirectorEngine(projectId);
  return {
    projectId,
    policy: engine.getPolicy(),
    cadencePreset: engine.getCadencePreset(),
    plan: cachedPlans.get(projectId) ?? null,
  };
}
