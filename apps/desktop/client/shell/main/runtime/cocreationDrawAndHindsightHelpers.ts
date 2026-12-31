import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type {
  DrawVariantCandidate,
  DrawVariantsSession,
  VariantGeneratorFn,
} from '@closure/desktop-agent';
import { isShowcaseSandboxPath } from '@closure/desktop-agent';
import {
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  normalizeChapterIdParam,
  type AuthorOpinionReceiptPill,
  type EffectiveRatingTrack,
  type HindsightRatingScope,
  type StyleRevisionPairDto,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { registerSelfWrite } from '../fs/projectWatcher';
import { extractChapterH1Title } from '../ipc/chapterTitleSync';
import { deriveChapterEpisodeAndSceneBindings } from '../ipc/nativeChapterCandidateApply';
import { assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { loadProject, saveProject } from '../sync';
import {
  reflectHindsightMentalModels,
  retainHindsightMemory,
} from '@closure/storage-engine/runtime/hindsight';

const DRAW_SESSION_ID_RE = /^draw_[a-zA-Z0-9_-]{4,64}$/;
const MAX_PERSISTED_DRAW_RUNS = 16;

export function buildNextBeatCardsPrompts(input: {
  readonly cardCount: number;
  readonly groundedMarkdown?: string;
  readonly baselineText?: string;
  readonly basePrompt: string;
}): { readonly systemPrompt: string; readonly userPrompt: string } {
  const systemPrompt = [
    '你是 Closure 轻量剧情走向卡生成器（next_beat_cards）。',
    `基于单源接地锚点包，严格输出 1 个 JSON 数组，包含 ${input.cardCount} 条互异且紧凑的下一步走向卡（每条对象字段：title, beatSummary, involvedCharacterIds, hookPromiseId?, emotionShift, respectsAdvanceCap）。`,
    '硬约束：① involvedCharacterIds 只能使用已知角色池中的既有角色 ID（严禁凭空编造未入池路人）；② 若存在关系推进阀门（hold/probe_only/leave_door_ajar），respectsAdvanceCap 须如实反映并严禁提前泄压；③ 仅输出纯 JSON，不要任何解释。',
    ...(input.groundedMarkdown ? [`[单源接地上下文]\n${input.groundedMarkdown}`] : []),
  ].join('\n\n');
  const userPrompt = [
    ...(input.baselineText?.trim()
      ? [`[当前正文尾段参考]\n${input.baselineText.trim().slice(-1200)}`]
      : []),
    `[作者走向意图]\n${input.basePrompt.trim()}`,
  ].join('\n\n');
  return { systemPrompt, userPrompt };
}

/** Synthesize 2+ selected arena variants into a single unified prose draft grounded in Tier S+D. */
export async function synthesizeHybridDrawVariant(input: {
  readonly selectedVariants: readonly DrawVariantCandidate[];
  readonly beatInstructions?: string;
  readonly basePrompt: string;
  readonly groundedContext?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly generator: VariantGeneratorFn;
  readonly abort?: AbortSignal;
}): Promise<string> {
  const abort = input.abort ?? new AbortController().signal;
  abort.throwIfAborted();
  const excerptBlocks = input.selectedVariants.map(
    (v, idx) => `【参考候选 ${idx + 1} · ${v.label} (${v.variantId})】\n${v.text}`,
  );
  const synthesisPrompt = [
    '请融合以下多个候选版本的核心优点，合成一篇连贯自然、声线统一、零拼接痕迹的完整正文。',
    ...(input.beatInstructions?.trim()
      ? [`作者融合拍点指令：${input.beatInstructions.trim()}`]
      : []),
    `原始写作目标：${input.basePrompt.trim()}`,
    ...excerptBlocks,
  ].join('\n\n');

  const raw = await input.generator({
    variantId: `hybrid_${Date.now().toString(36)}`,
    index: 0,
    direction: {
      id: 'hybrid_synthesize',
      label: '融合合成方案',
      stylePrompt:
        input.beatInstructions?.trim() ||
        '保留各选中版本的最佳开篇抓手、感官细节与人物声线，合成单一连贯终稿。',
      focusTags: ['hybrid_synthesize'],
    },
    basePrompt: synthesisPrompt,
    groundedContext: input.groundedContext,
    effectiveRatingTrack: input.effectiveRatingTrack,
    mode: 'opening',
    abort,
  });
  const text = raw.trim();
  if (!text) throw new Error('draw-variants/empty-hybrid-synthesis');
  return text;
}

/** Best-effort atomic persistence for draw-variants runs (strictly skipped on `00000` sandbox). */
export async function persistDrawSessionSnapshotBestEffort(
  session: DrawVariantsSession,
): Promise<void> {
  if (
    !session.projectPath ||
    isShowcaseSandboxPath(session.projectPath) ||
    isShowcaseSandboxTarget(session.projectPath)
  ) {
    return;
  }
  if (!DRAW_SESSION_ID_RE.test(session.drawSessionId)) return;
  try {
    const runsDir = path.join(path.resolve(session.projectPath), '.closure', 'draw-variants');
    assertStrictlyInside(session.projectPath, runsDir);
    await mkdir(runsDir, { recursive: true });
    const filePath = path.join(runsDir, `${session.drawSessionId}.json`);
    assertStrictlyInside(runsDir, filePath);
    atomicWriteFileSync(filePath, JSON.stringify(session, null, 2), 'utf8');

    const files = readdirSync(runsDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const full = path.join(runsDir, name);
        return { full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_PERSISTED_DRAW_RUNS)) {
      try {
        unlinkSync(stale.full);
      } catch {
        /* ignore */
      }
    }
  } catch {
    // Best-effort persistence; never fails draw run.
  }
}

export function loadPersistedDrawSessionBestEffort(
  projectPath: string,
  drawSessionId: string,
): DrawVariantsSession | undefined {
  if (!projectPath || isShowcaseSandboxPath(projectPath) || isShowcaseSandboxTarget(projectPath))
    return undefined;
  if (!DRAW_SESSION_ID_RE.test(drawSessionId)) return undefined;
  try {
    const filePath = path.join(
      path.resolve(projectPath),
      '.closure',
      'draw-variants',
      `${drawSessionId}.json`,
    );
    assertStrictlyInside(projectPath, filePath);
    if (!existsSync(filePath)) return undefined;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as DrawVariantsSession | null;
    if (!parsed || parsed.drawSessionId !== drawSessionId || !Array.isArray(parsed.variants))
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Ensures `project.yaml`'s `novel.chapters` contains `chapterId` (auto-creating Chapter 1 on Opening Arena
 * adopt when missing) and populates `episodeRefs` & `sceneSpanBindings` cleanly under caller's `withProjectLock`.
 */
export function ensureChapterRegisteredWithBindingsUnlocked(input: {
  readonly projectPath: string;
  readonly chapterId: string;
  readonly relativePath: string;
  readonly content: string;
  readonly autoCreateIfMissing?: boolean;
  readonly preferredEpisodeId?: string;
}): {
  readonly created: boolean;
  readonly updatedBindings: boolean;
  readonly episodeRefs?: string[];
  readonly sceneSpanBindingsCount: number;
} {
  const projectFile = path.join(input.projectPath, 'project.yaml');
  if (!existsSync(projectFile)) {
    return { created: false, updatedBindings: false, sceneSpanBindingsCount: 0 };
  }
  const project = loadProject(input.projectPath) as Record<string, any> | null;
  if (!project) return { created: false, updatedBindings: false, sceneSpanBindingsCount: 0 };

  const next = structuredClone(project) as Record<string, any>;
  if (!next.novel || typeof next.novel !== 'object')
    next.novel = { chapters: [], story_decisions: [] };
  if (!Array.isArray(next.novel.chapters)) next.novel.chapters = [];

  const chapters = next.novel.chapters as Array<Record<string, any>>;
  const normalizedTarget = normalizeChapterIdParam(input.chapterId);
  const existingIdx = chapters.findIndex(
    (ch) => typeof ch?.id === 'string' && normalizeChapterIdParam(ch.id) === normalizedTarget,
  );
  const episodes = Array.isArray(next.episode_outlines)
    ? [...(next.episode_outlines as Array<{ id?: string; index?: number; title?: string }>)].sort(
        (a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0),
      )
    : [];

  const matchedEpisode =
    (input.preferredEpisodeId
      ? episodes.find((ep) => ep.id === input.preferredEpisodeId)
      : undefined) ??
    (existingIdx >= 0 && typeof chapters[existingIdx]?.sort_order === 'number'
      ? episodes.find((ep) => ep.index === chapters[existingIdx]!.sort_order)
      : undefined) ??
    (existingIdx < 0 && chapters.length === 0
      ? episodes[0]
      : episodes.find((ep) => ep.index === 0));

  const bindings = deriveChapterEpisodeAndSceneBindings(next, matchedEpisode?.id);
  let created = false;
  let updatedBindings = false;

  if (existingIdx < 0) {
    if (!input.autoCreateIfMissing) {
      return { created: false, updatedBindings: false, sceneSpanBindingsCount: 0 };
    }
    const h1 = extractChapterH1Title(input.content);
    const title = h1 || matchedEpisode?.title?.trim() || '第一章';
    const sortOrder =
      typeof matchedEpisode?.index === 'number' ? matchedEpisode.index : chapters.length;
    chapters.push({
      id: normalizedTarget,
      title,
      sort_order: sortOrder,
      status: 'draft',
      ...(bindings.episodeRefs ? { episodeRefs: bindings.episodeRefs } : {}),
      ...(bindings.sceneSpanBindings ? { sceneSpanBindings: bindings.sceneSpanBindings } : {}),
      sections: [
        { id: `${normalizedTarget}-section`, sort_order: 0, content_file: input.relativePath },
      ],
    });
    created = true;
    updatedBindings = Boolean(bindings.episodeRefs?.length || bindings.sceneSpanBindings?.length);
  } else {
    const chapter = chapters[existingIdx]!;
    if (
      (!Array.isArray(chapter.episodeRefs) || chapter.episodeRefs.length === 0) &&
      bindings.episodeRefs?.length
    ) {
      chapter.episodeRefs = bindings.episodeRefs;
      updatedBindings = true;
    }
    if (
      (!Array.isArray(chapter.sceneSpanBindings) || chapter.sceneSpanBindings.length === 0) &&
      bindings.sceneSpanBindings?.length
    ) {
      chapter.sceneSpanBindings = bindings.sceneSpanBindings;
      updatedBindings = true;
    }
  }

  if (!created && !updatedBindings) {
    return { created: false, updatedBindings: false, sceneSpanBindingsCount: 0 };
  }
  if (!next.meta || typeof next.meta !== 'object') next.meta = {};
  next.meta.version = (typeof next.meta.version === 'number' ? next.meta.version : 0) + 1;
  next.meta.updated_at = new Date().toISOString();
  try {
    registerSelfWrite(projectFile);
  } catch {
    /* ignore */
  }
  saveProject(input.projectPath, next as never);
  return {
    created,
    updatedBindings,
    ...(bindings.episodeRefs ? { episodeRefs: bindings.episodeRefs } : {}),
    sceneSpanBindingsCount: bindings.sceneSpanBindings?.length ?? 0,
  };
}

/**
 * Mirrors an approved `StyleLearningDrawer` before/after revision pair into Hindsight
 * (`source: 'author_edit_diff'`, `domain: 'prose_style'`), strictly enforcing
 * `00000` sandbox Fail-Closed and R18 dual-track isolation.
 */
export function mirrorStyleDiffToHindsightBestEffort(input: {
  readonly projectPath: string;
  readonly pair: StyleRevisionPairDto;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly requestedRatingScope?: HindsightRatingScope;
  readonly globalDbPath?: string;
}): AuthorOpinionReceiptPill | null {
  if (
    !input.projectPath ||
    isShowcaseSandboxPath(input.projectPath) ||
    isShowcaseSandboxTarget(input.projectPath)
  ) {
    return null;
  }
  if (input.pair.status !== 'approved') return null;

  const allowAdult = doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack);
  const combinedSample = `${input.pair.beforeText}\n${input.pair.afterText}\n${input.pair.authorNote ?? ''}`;
  const wantsAdult =
    input.requestedRatingScope === 'adult_only' ||
    detectConservativeRatingScope({ text: combinedSample }) === 'adult_only';
  if (wantsAdult && !allowAdult) return null;

  const ratingScope: HindsightRatingScope = allowAdult && wantsAdult ? 'adult_only' : 'general';
  const traits = input.pair.signals.inferredTraits.slice(0, 4).join('、');
  const note = input.pair.authorNote?.trim();
  const beforeClip = input.pair.beforeText.replace(/\s+/g, ' ').trim().slice(0, 90);
  const afterClip = input.pair.afterText.replace(/\s+/g, ' ').trim().slice(0, 90);
  const content = [
    note ? `作者文风改稿偏好：${note}` : '作者改稿文风修正偏好',
    ...(traits ? [`特征：${traits}`] : []),
    `避免：「${beforeClip}」`,
  ].join('；');

  try {
    const retained = retainHindsightMemory(
      input.projectPath,
      {
        content,
        positiveReplacement: afterClip || null,
        source: 'author_edit_diff',
        domain: 'prose_style',
        scope: 'project',
        ratingScope,
        chapterId: input.pair.sourceChapterId ?? null,
        canonicalKey: `style_diff:${input.pair.id}`,
        evidenceIds: [`style_pair:${input.pair.id}`],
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
    return retained.receipt;
  } catch {
    // Respect locked/tombstone conflicts or closed test paths gracefully without failing style approval.
    return null;
  }
}

export function retainOpeningArenaCritiqueOpinion(input: {
  readonly projectPath: string;
  readonly session: DrawVariantsSession;
  readonly critique: string;
  readonly positiveReplacement?: string;
  readonly targetChapterId?: string;
  readonly requireAdultTrack?: boolean;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly globalDbPath?: string;
}): AuthorOpinionReceiptPill {
  const scopeAllowsAdult = doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack);
  const sessionAllowsAdult = doesEffectiveRatingTrackAllowAdult(input.session.effectiveRatingTrack);
  const ratingScanText = [input.critique, input.positiveReplacement ?? '']
    .filter((s) => s.trim().length > 0)
    .join('\n');
  const wantsAdult =
    sessionAllowsAdult ||
    input.requireAdultTrack === true ||
    detectConservativeRatingScope({ text: ratingScanText }) === 'adult_only';
  if (wantsAdult && !scopeAllowsAdult) {
    throw new Error(
      `draw-variants: rating-track-blocked (cannot retain adult critique under "${input.effectiveRatingTrack}")`,
    );
  }
  const ratingScope: HindsightRatingScope =
    scopeAllowsAdult && wantsAdult ? 'adult_only' : 'general';
  const retained = retainHindsightMemory(
    input.projectPath,
    {
      content: input.critique,
      positiveReplacement: input.positiveReplacement?.trim() || null,
      source: 'opening_arena_feedback',
      domain: input.session.mode === 'opening' ? 'opening_hook' : 'narrative_craft',
      scope: 'project',
      ratingScope,
      chapterId: input.targetChapterId ?? input.session.targetChapterId ?? null,
      asDirective: true,
      evidenceIds: [`draw_session:${input.session.drawSessionId}`],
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
  return retained.receipt;
}
