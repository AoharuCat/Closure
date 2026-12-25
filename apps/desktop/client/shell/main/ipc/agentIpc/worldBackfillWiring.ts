import { createHash } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import {
  stripChapterFrontmatter,
  type PlanWorldBackfillPort,
  type PublishWorldGenerationRequest,
} from '@closure/shared-contracts';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';

export function createWorldBackfillPorts(getRuntime: () => WorkflowRuntime) {
  const plannedBackfillProjectsByEpisode = new Map<string, Set<string>>();
  let lastPlannedBackfillProject: string | undefined;

  const planWorldBackfill: PlanWorldBackfillPort = async (rawProjectPath, opts) => {
    const resolvedDir = resolvePath(rawProjectPath);
    const [{ getProject, SHOWCASE_SANDBOX_PROJECT_ID }, { planWorldBackfillGaps }] =
      await Promise.all([
        import('@closure/storage-engine/db/projectRepository'),
        import('../../db/worldStateBackfill'),
      ]);
    const proj = getProject(resolvedDir);
    const isShowcase =
      isShowcaseSandboxTarget({
        projectId: proj?.projectId,
        projectDir: resolvedDir,
        projectPath: resolvedDir,
      }) || proj?.projectId === SHOWCASE_SANDBOX_PROJECT_ID;
    if (!isShowcase) lastPlannedBackfillProject = resolvedDir;
    if (!proj) {
      return {
        scannedEpisodes: 0,
        completeCount: 0,
        unverifiedCount: 0,
        limit: opts?.limit ?? 50,
        gaps: [],
      };
    }
    const plan = await planWorldBackfillGaps(proj.projectId, resolvedDir, opts);
    if (!isShowcase) {
      for (const gap of plan.gaps) {
        let dirs = plannedBackfillProjectsByEpisode.get(gap.episodeId);
        if (!dirs) {
          dirs = new Set<string>();
          plannedBackfillProjectsByEpisode.set(gap.episodeId, dirs);
        }
        dirs.add(resolvedDir);
      }
    }
    return {
      scannedEpisodes: plan.scannedEpisodes,
      completeCount: plan.completeCount,
      unverifiedCount: plan.unverifiedCount,
      limit: plan.limit,
      gaps: plan.gaps,
    };
  };

  const publishWorldGeneration = async (
    req: PublishWorldGenerationRequest & { projectPath?: string },
  ) => {
    const [
      { listProjects, getProject: getRegisteredProject, SHOWCASE_SANDBOX_PROJECT_ID },
      { readEpisodeProse },
      { publishWorldGenerationForBackfill },
    ] = await Promise.all([
      import('@closure/storage-engine/db/projectRepository'),
      import('../../db/worldStateBackfill'),
      import('../toolHandlers/worldStateHandlers'),
    ]);
    const { projectPath: rawExplicitProjectPath, ...cleanReq } = req;
    const isShowcaseDir = (dir: string, projectId?: string): boolean =>
      projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
      getRegisteredProject(dir)?.projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
      isShowcaseSandboxTarget({ projectId, projectDir: dir, projectPath: dir });
    if (typeof rawExplicitProjectPath === 'string' && rawExplicitProjectPath.trim()) {
      const explicitDir = resolvePath(rawExplicitProjectPath.trim());
      if (isShowcaseDir(explicitDir)) {
        return {
          published: false,
          generationStatus: 'failed' as const,
          detail:
            'showcase-sandbox-readonly: publishWorldGeneration refused on 00000 showcase sandbox',
        };
      }
      return publishWorldGenerationForBackfill(explicitDir, cleanReq);
    }
    const candidateByKey = new Map<string, string>();
    const addCandidate = (dir?: string | null, projectId?: string) => {
      if (!dir || !dir.trim()) return;
      const resolved = resolvePath(dir);
      if (isShowcaseDir(resolved, projectId)) return;
      const key = projectWriteKey(resolved);
      if (!candidateByKey.has(key)) candidateByKey.set(key, resolved);
    };
    for (const dir of plannedBackfillProjectsByEpisode.get(cleanReq.generation.episodeId) ?? [])
      addCandidate(dir);
    addCandidate(lastPlannedBackfillProject);
    for (const s of getRuntime().listSessions().sessions) addCandidate(s.projectPath);
    for (const p of listProjects()) {
      if (!p.deletedAt) addCandidate(p.path, p.projectId);
    }
    const candidates = [...candidateByKey.values()];
    let targetDir: string | undefined;
    const draftSha256 = cleanReq.generation.basis?.draftSha256;
    const matchedDirs: string[] = [];
    for (const dir of candidates) {
      const ep = await readEpisodeProse(dir, cleanReq.generation.episodeId);
      if (!ep) continue;
      if (!draftSha256) {
        matchedDirs.push(dir);
        continue;
      }
      const wholeSha = createHash('sha256').update(ep.prose, 'utf8').digest('hex');
      const bodySha = createHash('sha256')
        .update(stripChapterFrontmatter(ep.prose), 'utf8')
        .digest('hex');
      if (wholeSha === draftSha256 || bodySha === draftSha256) matchedDirs.push(dir);
    }
    if (matchedDirs.length === 1) {
      targetDir = matchedDirs[0];
    } else if (matchedDirs.length === 0 && !draftSha256) {
      const plannedForEp = [
        ...(plannedBackfillProjectsByEpisode.get(cleanReq.generation.episodeId) ?? []),
      ].filter((d) => !isShowcaseDir(d));
      if (plannedForEp.length === 1) targetDir = plannedForEp[0];
    }
    if (!targetDir) {
      const reason =
        matchedDirs.length > 1
          ? `ambiguous projectDir for publishWorldGeneration (${matchedDirs.length} projects matched episode ${cleanReq.generation.episodeId})`
          : `unable to resolve projectDir for publishWorldGeneration (no exact match for episode ${cleanReq.generation.episodeId})`;
      return { published: false, generationStatus: 'failed' as const, detail: reason };
    }
    return publishWorldGenerationForBackfill(targetDir, cleanReq);
  };

  return { planWorldBackfill, publishWorldGeneration };
}
