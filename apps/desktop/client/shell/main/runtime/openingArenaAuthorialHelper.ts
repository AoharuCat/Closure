import { createHash } from 'node:crypto';
import {
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  resolveEffectiveAuthorTaboos,
  type AuthorOpinionReceiptPill,
  type AuthorTasteProfile,
  type EffectiveRatingTrack,
  type HindsightRatingScope,
} from '@closure/shared-contracts';
import { isShowcaseSandboxPath, type DrawVariantsSession } from '@closure/desktop-agent';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { loadProjectReadonly } from '@closure/storage-engine/sync/localProjectRepository';
import {
  reflectHindsightMentalModels,
  retainHindsightMemory,
} from '@closure/storage-engine/runtime/hindsight';
import { retainOpeningArenaCritiqueOpinion } from './cocreationDrawAndHindsightHelpers';

const MAX_AUTHORIAL_BLOCK_CHARS = 900;

function readProjectBriefAndWorldReadonly(projectPath: string): {
  creativeBrief: Record<string, unknown> | null;
  worldSetting: Record<string, unknown> | null;
} {
  try {
    const doc = loadProjectReadonly(projectPath) as Record<string, unknown> | null;
    return {
      creativeBrief:
        doc?.creative_brief && typeof doc.creative_brief === 'object'
          ? (doc.creative_brief as Record<string, unknown>)
          : null,
      worldSetting:
        doc?.world_setting && typeof doc.world_setting === 'object'
          ? (doc.world_setting as Record<string, unknown>)
          : null,
    };
  } catch {
    return { creativeBrief: null, worldSetting: null };
  }
}

/**
 * Compiles a lightweight, rating-track-sanitized author taste & taboo guardrail
 * addendum for Opening Arena / Draw Variants without dropping adult isolation.
 */
export function buildOpeningArenaAuthorialGuardrailBlock(input: {
  readonly projectPath: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly maxChars?: number;
}): string {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack);
  const { creativeBrief, worldSetting } = readProjectBriefAndWorldReadonly(input.projectPath);
  if (!creativeBrief && !worldSetting) return '';

  const taste = creativeBrief?.author_taste_profile as Partial<AuthorTasteProfile> | undefined;
  const lines: string[] = [];

  if (taste) {
    if (taste.writingOrientation) {
      lines.push(`- 创作取向：${taste.writingOrientation}`);
    }
    if (typeof taste.originDrive === 'string' && taste.originDrive.trim()) {
      lines.push(`- 核心起点：${taste.originDrive.trim().slice(0, 180)}`);
    }
    const obsessions = Array.isArray(taste.obsessions) ? taste.obsessions : [];
    const safeObsessions = obsessions
      .filter((item) => item && (allowAdult || item.ratingScope !== 'adult_only'))
      .slice(0, 5);
    if (safeObsessions.length > 0) {
      lines.push(
        `- 作者核心偏爱（严禁洗白磨平）：${safeObsessions
          .map((o) =>
            o.motive?.trim() ? `${o.title}（${o.motive.trim().slice(0, 48)}）` : o.title,
          )
          .join('；')}`,
      );
    }
  }

  const effectiveTaboos = resolveEffectiveAuthorTaboos({
    creativeBrief: creativeBrief as never,
    worldSetting: worldSetting as never,
    allowAdult,
  });
  if (effectiveTaboos.length > 0) {
    lines.push(
      `- 创作雷区（叙事背书硬禁）：${effectiveTaboos
        .slice(0, 6)
        .map((t) => `${t.title}（${t.description.slice(0, 60)}）`)
        .join('；')}`,
    );
  }

  if (lines.length === 0) return '';
  const combined = ['【作者趣味与雷区护栏】', ...lines].join('\n');
  const maxChars = input.maxChars ?? MAX_AUTHORIAL_BLOCK_CHARS;
  return combined.length <= maxChars
    ? combined
    : `${combined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function shouldRouteArenaCritiqueToAuthorTaste(mode?: string): boolean {
  return mode === 'opening' || mode === 'standard' || mode === 'scenario_pivot';
}

export function isArenaAuthorialWriteBlocked(projectPath: string): boolean {
  return (
    !projectPath?.trim() ||
    isShowcaseSandboxPath(projectPath) ||
    isShowcaseSandboxTarget(projectPath)
  );
}

export function appendOpeningArenaAuthorialContext(
  basePrompt: string,
  input: {
    readonly projectPath: string;
    readonly effectiveRatingTrack: EffectiveRatingTrack;
  },
): string {
  const block = buildOpeningArenaAuthorialGuardrailBlock(input);
  if (!block) return basePrompt;
  return basePrompt.trim() ? `${basePrompt.trim()}\n\n${block}` : block;
}

/**
 * Best-effort mirror of Opening Arena / Draw Variants critique into the `author_taste`
 * Hindsight domain, strictly short-circuiting on `00000` sandbox and honoring dual-track isolation.
 */
export function retainArenaCritiqueWithAuthorTaste(input: {
  readonly projectPath: string;
  readonly session: DrawVariantsSession;
  readonly critique: string;
  readonly positiveReplacement?: string;
  readonly targetChapterId?: string;
  readonly requireAdultTrack?: boolean;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly globalDbPath?: string;
}): AuthorOpinionReceiptPill {
  const receipt = retainOpeningArenaCritiqueOpinion(input);
  retainOpeningArenaTasteFeedbackBestEffort({
    projectPath: input.projectPath,
    drawSessionId: input.session.drawSessionId,
    mode: input.session.mode,
    critique: input.critique,
    positiveReplacement: input.positiveReplacement,
    targetChapterId: input.targetChapterId ?? input.session.targetChapterId,
    effectiveRatingTrack: input.effectiveRatingTrack,
    sessionAllowsAdult: doesEffectiveRatingTrackAllowAdult(input.session.effectiveRatingTrack),
    requireAdultTrack: input.requireAdultTrack ?? input.session.requireAdultTrack,
    globalDbPath: input.globalDbPath,
  });
  return receipt;
}

export function retainOpeningArenaTasteFeedbackBestEffort(input: {
  readonly projectPath: string;
  readonly drawSessionId: string;
  readonly mode?: string;
  readonly critique: string;
  readonly positiveReplacement?: string;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly sessionAllowsAdult?: boolean;
  readonly requireAdultTrack?: boolean;
  readonly globalDbPath?: string;
}): void {
  if (isArenaAuthorialWriteBlocked(input.projectPath)) return;
  if (!shouldRouteArenaCritiqueToAuthorTaste(input.mode)) return;
  const critique = input.critique.trim();
  if (!critique) return;

  const allowAdult = doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack);
  const scanText = [critique, input.positiveReplacement ?? ''].filter(Boolean).join('\n');
  const wantsAdult =
    Boolean(input.sessionAllowsAdult) ||
    input.requireAdultTrack === true ||
    detectConservativeRatingScope({ text: scanText }) === 'adult_only';
  if (wantsAdult && !allowAdult) return;

  const ratingScope: HindsightRatingScope = allowAdult && wantsAdult ? 'adult_only' : 'general';
  const digest = createHash('sha1')
    .update(`${input.drawSessionId}:${critique}`, 'utf8')
    .digest('hex')
    .slice(0, 10);
  try {
    const retained = retainHindsightMemory(
      input.projectPath,
      {
        content: critique,
        positiveReplacement: input.positiveReplacement?.trim() || null,
        source: 'opening_arena_feedback',
        domain: 'author_taste',
        scope: 'project',
        ratingScope,
        chapterId: input.targetChapterId ?? null,
        canonicalKey: `arena_taste:${input.drawSessionId}:${digest}`,
        evidenceIds: [`draw_session:${input.drawSessionId}`],
        asDirective: false,
      },
      { globalDbPath: input.globalDbPath },
    );
    reflectHindsightMentalModels(
      input.projectPath,
      { modelKeys: retained.markedDirtyModels, ratingScopes: [ratingScope], includeGlobal: false },
      { globalDbPath: input.globalDbPath },
    );
    try {
      notifyUI({ type: 'hindsight:changed', projectPath: input.projectPath });
    } catch {
      /* headless */
    }
  } catch {
    // Non-blocking best-effort taste mirror; never breaks critique_and_regenerate.
  }
}
