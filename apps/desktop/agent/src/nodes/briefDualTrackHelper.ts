import {
  resolveEffectiveRatingTrack,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { getSession, getSessionTrackScope } from '../agent/session';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import { filterBriefInputsForRatingTrack } from '../runtime/dualTrackCreativeSanitizer';
import { extractChapterRuleOverrides, loadProjectWritingRulesSync } from '../writing-rules';

export function resolveBriefDualTrackContext<
  TEpisode extends Record<string, unknown>,
  TDecision extends Record<string, unknown>,
>(input: {
  projectPath: string;
  artifacts: Record<string, unknown>;
  episodeId?: string;
  targetChapterId?: string;
  dualTrackChapters?: readonly Record<string, unknown>[];
  episodeOutlines: readonly TEpisode[];
  promiseRegistry?: PromiseRegistry;
  storyDecisions?: readonly TDecision[];
  sceneGraph?: SceneGraph;
}) {
  const rulesConfig = loadProjectWritingRulesSync(input.projectPath, input.artifacts);
  const chapterOverrides = extractChapterRuleOverrides(input.artifacts, {
    projectPath: input.projectPath,
    episodeId: input.episodeId,
    ...(input.targetChapterId ? { chapterId: input.targetChapterId } : {}),
  });
  const profile = rulesConfig?.bookDistributionProfile ?? ('public_serialized' as const);
  const distMode =
    chapterOverrides?.distributionPolicy?.distributionMode ?? ('public_safe' as const);
  const activeParentSessionId = currentChainNodeScope()?.parentSessionId;
  const sessionTrackScope =
    activeParentSessionId && getSession(activeParentSessionId)
      ? getSessionTrackScope(activeParentSessionId)
      : undefined;
  const allowAdult = resolveEffectiveRatingTrack({
    bookDistributionProfile: profile,
    chapterDistributionMode: distMode,
    sessionTrackScope,
    inProjectContext: true,
  }).allowAdult;
  const filtered = filterBriefInputsForRatingTrack({
    allowAdult,
    artifacts: input.artifacts,
    dualTrackChapters: input.dualTrackChapters,
    episodeOutlines: input.episodeOutlines,
    promiseRegistry: input.promiseRegistry,
    storyDecisions: input.storyDecisions,
    sceneGraph: input.sceneGraph,
  });
  return {
    rulesConfig,
    chapterOverrides,
    profile,
    distMode,
    allowAdult,
    safeEpisodeOutlines: filtered.episodeOutlines,
    safeSceneGraph: filtered.sceneGraph,
    promiseRegistry: filtered.promiseRegistry,
    filteredStoryDecisions: filtered.storyDecisions,
    blocked: filtered.blocked,
  };
}
