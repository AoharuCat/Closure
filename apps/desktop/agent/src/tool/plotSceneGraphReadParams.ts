import { sanitizePlotSceneGraphExtra } from '../gateway/liveFacadeBrand';

export function buildPlotSceneGraphReadParams(input: {
  params: {
    authorPlans?: boolean;
    chapterTimeHorizon?: boolean;
    planPreview?: unknown;
    episodeId?: string;
    sceneId?: string;
    timeQuery?: unknown;
  };
  extra: Record<string, unknown>;
  isChapterBounded: boolean;
}): {
  mapped: Record<string, unknown>;
  meta: Record<string, unknown>;
} {
  const { params, extra, isChapterBounded } = input;
  const useAuthorPlans = params.authorPlans === true;
  const explicitHorizon =
    params.chapterTimeHorizon ??
    (typeof extra.chapterTimeHorizon === 'boolean' ? extra.chapterTimeHorizon : undefined);
  const resolvedHorizon = explicitHorizon !== undefined ? explicitHorizon : isChapterBounded;
  const sanitizedExtra = sanitizePlotSceneGraphExtra(extra, {
    useAuthorPlans,
    planPreview: params.planPreview,
  });
  const episodeId =
    params.episodeId ??
    (typeof extra.episodeId === 'string' && extra.episodeId.trim()
      ? extra.episodeId.trim()
      : undefined);
  const sceneId =
    params.sceneId ??
    (typeof extra.sceneId === 'string' && extra.sceneId.trim() ? extra.sceneId.trim() : undefined);
  const mapped: Record<string, unknown> = {
    ...sanitizedExtra,
    ...(episodeId ? { episodeId } : {}),
    ...(params.timeQuery !== undefined ? { timeQuery: params.timeQuery } : {}),
    ...(useAuthorPlans
      ? { authorPlans: true }
      : resolvedHorizon
        ? { chapterTimeHorizon: true }
        : explicitHorizon === false
          ? { chapterTimeHorizon: false }
          : {}),
  };
  const meta: Record<string, unknown> = {
    ...(useAuthorPlans ? { authorPlans: true } : {}),
    ...(episodeId ? { episodeId } : {}),
    ...(sceneId ? { sceneId } : {}),
  };
  return { mapped, meta };
}
