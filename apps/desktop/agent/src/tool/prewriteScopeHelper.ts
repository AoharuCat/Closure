import { createHash } from 'node:crypto';
import { foldPathForDenyOrKey, resolveEffectiveRatingTrack } from '@closure/shared-contracts';
import {
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
} from '../writing-rules/projectRulesLoader';
import { compileFiveStageStyleSlot } from '../writing-rules/styleSuites';

export const PREWRITE_DIRECTOR_RESOLUTION_SCOPE_ARTIFACT_KEY =
  'director_prewrite_resolution_scope' as const;

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const firstStr = (...vals: unknown[]): string | undefined => {
  for (const v of vals) if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  return undefined;
};

const firstBool = (...vals: unknown[]): boolean | undefined => {
  for (const v of vals) if (typeof v === 'boolean') return v;
  return undefined;
};

/** Canonicalizes a project path across Windows/macOS/Linux for prewrite cache & scope keys. */
export function canonicalPrewriteProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(
    projectPath,
    /^[a-zA-Z]:[\\/]/.test(projectPath) ? 'win32' : undefined,
  );
}

function canonicalizeScopeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeScopeValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonicalizeScopeValue(v)]),
    );
  }
  return value === undefined ? null : value;
}

function normalizeReadContextForScope(
  rawReadContext: unknown,
  briefInput?: Record<string, unknown>,
): Record<string, unknown> | null {
  const outer = asRec(rawReadContext);
  const rc = asRec(outer?.context) ?? outer;
  if (!rc && !briefInput) return null;
  const hBoundary = rc?.hBoundary ?? briefInput?.hBoundary;
  const h =
    rc?.h ??
    (hBoundary !== undefined
      ? {
          hBoundary,
          includeTargetPublished:
            rc?.includeTargetPublished ?? briefInput?.includeTargetPublished ?? null,
        }
      : null);
  const rawPov = rc?.pov ?? briefInput?.pov;
  const charSubject = firstStr(rc?.characterSubjectId, briefInput?.characterSubjectId);
  const pov =
    typeof rawPov === 'string'
      ? { kind: rawPov, ...(charSubject ? { subjectId: charSubject } : {}) }
      : (rawPov ?? (charSubject ? { subjectId: charSubject } : null));
  const storyTime = rc?.storyTime ?? briefInput?.storyTime;
  const t =
    rc?.t ??
    (storyTime !== undefined
      ? { storyTime }
      : rc?.ordinalPoint !== undefined
        ? { ordinalPoint: rc.ordinalPoint, ordinalDomainRef: rc.ordinalDomainRef ?? null }
        : null);
  return h === null && pov === null && t === null ? null : { h, pov, t };
}

/**
 * Computes a deterministic SHA-256 scope fingerprint isolating cached and carried-over
 * `director_prewrite_resolution` entries by canonical project path, dual-track rating/memory
 * policy, readContext (h/pov/t), outline_v2, and writing_rules.
 */
export function computePrewriteScopeFingerprint(args: {
  projectPath: string;
  episodeId: string;
  chapterId?: string;
  artifacts?: Readonly<Record<string, unknown>>;
  allowAdult?: boolean;
  readContext?: unknown;
  outlineV2?: unknown;
  writingRules?: unknown;
}): string {
  const arts = args.artifacts ?? {};
  const briefInput = asRec(arts['chapter_brief_input']);
  const chapterId = args.chapterId ?? firstStr(briefInput?.chapterId);
  const dualTrackCanon = asRec(arts['dual_track_canon_context']);
  const rulesCfg =
    args.writingRules ??
    arts['writing_rules'] ??
    arts['writingRules'] ??
    loadProjectWritingRulesSync(args.projectPath, arts as Record<string, unknown>);
  const chapterOverrides =
    arts['chapter_rule_overrides'] ??
    arts['chapterRuleOverrides'] ??
    extractChapterRuleOverrides(arts as Record<string, unknown>, {
      projectPath: args.projectPath,
      chapterId,
      episodeId: args.episodeId,
    });
  const distPolicy =
    asRec(arts['chapter_distribution_policy'] ?? arts['chapterDistributionPolicy']) ??
    asRec(asRec(chapterOverrides)?.distributionPolicy);
  const rawProfile = firstStr(
    arts['book_distribution_profile'],
    dualTrackCanon?.bookDistributionProfile,
    asRec(rulesCfg)?.bookDistributionProfile,
    briefInput?.bookDistributionProfile,
    asRec(arts['creative_brief'])?.content_mode,
  )?.toLowerCase();
  const mappedProfile =
    rawProfile === 'r18' || rawProfile === 'adult_only' ? 'adult_native_r18' : rawProfile;
  const chapterDistMode = firstStr(
    distPolicy?.distributionMode,
    distPolicy?.distribution_mode,
    briefInput?.distributionMode,
    briefInput?.distribution_mode,
  );
  const resolvedTrack = resolveEffectiveRatingTrack({
    bookDistributionProfile: mappedProfile,
    chapterDistributionMode: chapterDistMode,
  });
  const allowAdult =
    firstBool(
      args.allowAdult,
      arts['allow_adult'],
      arts['allowAdult'],
      briefInput?.allowAdult,
      briefInput?.allow_adult,
    ) ?? resolvedTrack.allowAdult;
  const payload = {
    projectPath: canonicalPrewriteProjectKey(args.projectPath),
    episodeId: args.episodeId,
    chapterId: chapterId ?? null,
    dualTrack: {
      allowAdult,
      effectiveRatingTrack:
        firstStr(arts['effective_rating_track'], briefInput?.effectiveRatingTrack) ??
        (allowAdult ? 'adult_unlocked' : resolvedTrack.track),
      bookDistributionProfile: mappedProfile ?? null,
      chapterDistributionPolicy: distPolicy ?? null,
      canonMemoryPolicy:
        firstStr(
          briefInput?.canonMemoryPolicy,
          distPolicy?.canonMemoryPolicy,
          dualTrackCanon?.canonMemoryPolicy,
        ) ?? null,
      dualTrackCanonContext: dualTrackCanon ?? null,
    },
    readContext: normalizeReadContextForScope(
      args.readContext ??
        arts['read_context'] ??
        briefInput?.readContext ??
        briefInput?.read_context,
      briefInput,
    ),
    outlineV2: args.outlineV2 ?? arts['outline_v2'] ?? null,
    writingRules: rulesCfg ?? null,
    chapterRuleOverrides: chapterOverrides ?? null,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonicalizeScopeValue(payload)))
    .digest('hex');
}

export function buildGoldenOpeningPrewriteCue(args: {
  isGoldenOpening: boolean;
  episodeIndex: number;
  projectPath: string;
  initialArtifacts: Record<string, unknown>;
  outlineV2: unknown;
}): string {
  if (!args.isGoldenOpening) return '';
  const epIdx = args.episodeIndex;
  const rulesCfg = loadProjectWritingRulesSync(args.projectPath, args.initialArtifacts);
  const slot1 = rulesCfg
    ? compileFiveStageStyleSlot(rulesCfg.fiveStageStyle, 'opening', {
        allowAdult: rulesCfg.bookDistributionProfile === 'adult_native_r18',
        chapterOrdinal: epIdx,
      })
    : '';
  const oa = (args.outlineV2 as { opening_anchor?: Record<string, string | undefined> } | undefined)
    ?.opening_anchor;
  const anchorLine = oa
    ? (
        [
          ['处境', oa.premise_snapshot],
          ['起始困局', oa.inciting_conflict],
          ['主角初态', oa.protagonist_start_state],
          ['核心钩子', oa.opening_hook],
        ] as const
      )
        .filter(([, v]) => Boolean(v))
        .map(([k, v]) => `${k}=${v}`)
        .join(' | ')
    : '';
  const stepFocus = [
    '黄金第1章重点：前500字直入异常困局、行动立住主角核心特质、严禁世界观说明书、章末留钩',
    '黄金第2章重点：首次小反击亮出独特筹码/金手指、冲突加码引出更强阻力',
    '黄金第3章重点：完成开局小高潮结算、兑现核心卖点钩子并抛出首卷长程期待锚点',
  ][Math.min(epIdx, 2)];
  return [
    `[黄金三章开局共商锚点] ${stepFocus}`,
    anchorLine && `[opening_anchor 四格] ${anchorLine}`,
    slot1 && `[开局风格槽] ${slot1.replace(/\s+/g, ' ').trim()}`,
  ]
    .filter(Boolean)
    .join('\n');
}
