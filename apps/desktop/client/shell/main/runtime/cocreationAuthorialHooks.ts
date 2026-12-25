import path from 'node:path';
import { isShowcaseSandboxPath } from '@closure/desktop-agent';
import { detectMacroReviewBoundary } from '@closure/creative-domains';
import {
  isShowcaseSandboxTarget,
  type resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

type RatingDecision = ReturnType<typeof resolveProjectEffectiveRatingTrack>;

export function triggerChapterMacroBoundaryPulseIfNeeded(params: {
  readonly projectDir: string;
  readonly relPath: string;
  readonly ratingDecision: RatingDecision;
}): void {
  const { projectDir, relPath, ratingDecision } = params;
  if (isShowcaseSandboxPath(projectDir) || isShowcaseSandboxTarget({ projectDir })) {
    return;
  }
  void import('./macroReviewSignalsLoader')
    .then(async ({ resolveChapterMacroBoundaryDecision: pick }) => {
      const { loadProjectReadonly } = await import(
        '@closure/storage-engine/sync/localProjectRepository'
      );
      const d = pick(
        loadProjectReadonly(projectDir) as Record<string, unknown> | null,
        path.basename(relPath, '.md').trim(),
        detectMacroReviewBoundary,
      );
      if (d) {
        const { runMacroReviewPulseHost } = await import('./macroReviewHostService');
        await runMacroReviewPulseHost(
          {
            projectPath: projectDir,
            scopeLevel: d.scopeLevel!,
            targetId: d.targetId!,
            milestoneIncluded: d.milestoneIncluded,
          },
          {
            effectiveRatingTrack: ratingDecision.track,
            allowAdult: ratingDecision.allowAdult,
            permissionMode: 'execution',
          },
        );
      }
    })
    .catch(() => undefined);
}

export async function injectAuthorOpinionsArtifactIfMissing(params: {
  readonly projectPath: string;
  readonly artifactsRec: Record<string, unknown>;
  readonly targetChapterId?: string;
  readonly allowAdult: boolean;
  readonly patches: Record<string, unknown>;
}): Promise<void> {
  const { projectPath, artifactsRec, targetChapterId, allowAdult, patches } = params;
  if (
    artifactsRec.effective_author_opinions_block !== undefined ||
    artifactsRec.hindsight_author_opinions_block !== undefined ||
    isShowcaseSandboxPath(projectPath) ||
    isShowcaseSandboxTarget(projectPath)
  ) {
    return;
  }
  try {
    const { compileEffectiveAuthorOpinionsBlock } = await import(
      '@closure/storage-engine/runtime/hindsight'
    );
    const opinions = await compileEffectiveAuthorOpinionsBlock({
      projectPath,
      chapterId: targetChapterId ?? null,
      effectiveAllowAdult: allowAdult,
      maxChars: 2400,
    });
    if (!opinions.sandboxShortCircuited && opinions.markdown.trim()) {
      patches.effective_author_opinions_block = opinions.markdown;
      patches.hindsight_author_opinions_block = opinions.markdown;
    }
  } catch {
    // Non-blocking best-effort fresh Hindsight opinion injection.
  }
}
