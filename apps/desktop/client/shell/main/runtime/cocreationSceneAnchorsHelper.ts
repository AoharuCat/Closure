import { createHash } from 'node:crypto';
import path from 'node:path';
import type { KnownCharacterWhitelistEntry } from '@closure/desktop-agent';
import {
  collectUncollectedPromisesForDirector,
  loadSafeAtlasPreloadSync,
} from '@closure/desktop-agent';
import {
  collectAssetCardAliases,
  compileChapterScreenwritingContext,
  detectConservativeRatingScope,
  EMOTIONAL_OPENNESS_LABELS,
  estimateScreenwritingTokens,
  RELATION_ADVANCE_CAP_LABELS,
  selectScenesForEpisode,
  type AssetCard,
  type DrawVariantsSessionDto,
  type EffectiveRatingTrack,
  type NextBeatCardDto,
  type PromiseRegistry,
  type RelationshipGraph,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts';
import { compileCognitionForScene } from '@closure/shared-contracts/agent-tools';
import { isDbOpen } from '@closure/storage-engine/db';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { listWorldPatches } from '../db/worldStateRepository';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { isSceneNodeBlockedForTrack } from '../ipc/dualTrackShellHelpers';

export function clampMarkdownToTokenBudget(
  markdown: string,
  maxTokens: number,
): { readonly text: string; readonly tokens: number } {
  let text = markdown.trim();
  if (!text) return { text: '', tokens: 0 };
  let tokens = estimateScreenwritingTokens(text);
  if (tokens <= maxTokens) return { text, tokens };
  const suffix = '\n…（已按 1500 tokens 上限裁剪）';
  let ratio = maxTokens / Math.max(1, tokens);
  for (let pass = 0; pass < 4 && tokens > maxTokens; pass += 1) {
    const keepChars = Math.max(80, Math.floor(text.length * ratio * 0.92) - suffix.length);
    text = `${text.slice(0, keepChars).trimEnd()}${suffix}`;
    tokens = estimateScreenwritingTokens(text);
    ratio = maxTokens / Math.max(1, tokens);
  }
  return { text, tokens };
}

export function buildCompactSceneAnchorsBundle(params: {
  readonly projectPath: string;
  readonly project: Record<string, unknown>;
  readonly safeCards: readonly AssetCard[];
  readonly hiddenAdultCardIds: ReadonlySet<string>;
  readonly safeRelationshipGraph?: RelationshipGraph;
  readonly targetEpisodeId?: string;
  readonly contract: ReturnType<typeof compileChapterScreenwritingContext>;
  readonly allowAdult: boolean;
  readonly isSandbox: boolean;
}): {
  readonly markdown: string;
  readonly knownCharacters: KnownCharacterWhitelistEntry[];
  readonly activeRelationAdvanceCaps: Array<{
    readonly sceneId: string;
    readonly title?: string;
    readonly cap: string;
    readonly note?: string;
  }>;
} {
  const {
    projectPath,
    project,
    safeCards,
    hiddenAdultCardIds,
    safeRelationshipGraph,
    targetEpisodeId,
    contract,
    allowAdult,
    isSandbox,
  } = params;
  const knownCharacters: KnownCharacterWhitelistEntry[] = safeCards
    .filter((c) => c.type === 'character' && typeof c.id === 'string' && typeof c.name === 'string')
    .map((c) => ({
      id: c.id,
      name: c.name,
      aliases: collectAssetCardAliases(c),
    }));

  const rawSceneGraph = project.scene_graph as SceneGraph | undefined;
  const sceneGraph: SceneGraph | undefined =
    rawSceneGraph && !allowAdult
      ? {
          ...rawSceneGraph,
          nodes: (rawSceneGraph.nodes ?? []).filter(
            (n) => !isSceneNodeBlockedForTrack(n, false, hiddenAdultCardIds, projectPath),
          ),
        }
      : rawSceneGraph;
  const chapterScenes: SceneNode[] =
    sceneGraph && targetEpisodeId
      ? selectScenesForEpisode(sceneGraph, targetEpisodeId)
      : (sceneGraph?.nodes ?? []).slice(0, 4);
  const chapterSceneIds = new Set<string>(chapterScenes.map((s) => s.id));
  const sections: string[] = [];

  if (knownCharacters.length > 0) {
    const list = knownCharacters
      .slice(0, 18)
      .map((c) => `${c.name}(${c.id})`)
      .join('、');
    sections.push(`- 已知角色池（严禁编造未入池路人）：${list}`);
  }

  const rawPromiseReg = project.promise_registry as PromiseRegistry | undefined;
  if (rawPromiseReg && Array.isArray(rawPromiseReg.promises)) {
    const filteredPromises = allowAdult
      ? rawPromiseReg.promises
      : rawPromiseReg.promises.filter(
          (p) => !isRestrictedJsonRecord(p, { stripAuthorOnly: false, stripAdultOnly: true }),
        );
    const promises = collectUncollectedPromisesForDirector(
      { ...rawPromiseReg, promises: filteredPromises },
      chapterSceneIds,
      targetEpisodeId ?? '',
    );
    if (promises.length > 0) {
      const pLines = promises
        .slice(0, 5)
        .map((p) => `${String(p.id)}:${String(p.title ?? '')}`)
        .join('；');
      sections.push(`- 未收伏笔/承诺锚点：${pLines}`);
    }
  }

  try {
    const atlas = loadSafeAtlasPreloadSync({
      projectPath,
      chapterScenes,
      assetCards: safeCards,
      cardIds: safeCards.map((c) => c.id),
      sceneGraph,
      episodeId: targetEpisodeId,
      relationshipGraph: safeRelationshipGraph,
      maxPacketChars: 360,
    });
    if (atlas.hasActiveAtlas && atlas.summaryText?.trim()) {
      const compactAtlas = atlas.summaryText.replace(/\s+/g, ' ').trim().slice(0, 220);
      sections.push(`- 空间坐标锚点：${compactAtlas}`);
    }
  } catch {
    // Best-effort atlas preload; never block draw context.
  }

  // Enforces storyTime horizon (prevents future spoilers), adult patch filtering, and multi-scene scan.
  if (!isSandbox && isDbOpen() && chapterScenes.length > 0) {
    try {
      const projectId = getProject(path.resolve(projectPath))?.projectId;
      const horizonScenes = chapterScenes
        .filter((sc) => typeof sc.storyTime === 'number' && Number.isFinite(sc.storyTime))
        .sort((a, b) => a.storyTime - b.storyTime);
      const maxStoryTime =
        horizonScenes.length > 0 ? horizonScenes[horizonScenes.length - 1]!.storyTime : undefined;
      if (projectId && maxStoryTime !== undefined) {
        const rawPatches = listWorldPatches(projectId, undefined, maxStoryTime, 'cognitive');
        const safePatches = allowAdult
          ? rawPatches
          : rawPatches.filter((patch) => {
              if (patch.subjectId && hiddenAdultCardIds.has(patch.subjectId)) return false;
              const rec = patch as unknown as Record<string, unknown>;
              if (isRestrictedJsonRecord(rec, { stripAuthorOnly: false, stripAdultOnly: true })) {
                return false;
              }
              const serialized = JSON.stringify(patch);
              return (
                !hasAdultRestrictedTextContent(serialized) &&
                detectConservativeRatingScope({ text: serialized }) !== 'adult_only'
              );
            });
        const mergedKeysBySubject = new Map<string, Set<string>>();
        for (const sc of horizonScenes) {
          const cog = compileCognitionForScene(sc, safePatches);
          if (!cog) continue;
          for (const [subjId, st] of Object.entries(cog)) {
            if (!allowAdult && hiddenAdultCardIds.has(subjId)) continue;
            const keySet = mergedKeysBySubject.get(subjId) ?? new Set<string>();
            for (const k of Object.keys(st.state ?? {})) keySet.add(k);
            mergedKeysBySubject.set(subjId, keySet);
          }
        }
        if (mergedKeysBySubject.size > 0) {
          const cogLines = [...mergedKeysBySubject.entries()]
            .slice(0, 6)
            .map(([subjId, keySet]) => {
              const keys = [...keySet].slice(0, 3);
              return `${subjId}[${keys.join(',') || 'known'}]`;
            })
            .join('；');
          if (cogLines) sections.push(`- 角色认知边界：${cogLines}`);
        }
      }
    } catch {
      // Best-effort read-only cognition snapshot.
    }
  }

  if (contract.onStageRelationStates?.length) {
    const rels = contract.onStageRelationStates
      .slice(0, 6)
      .map(
        (r) =>
          `${r.fromName}↔${r.toName}:${EMOTIONAL_OPENNESS_LABELS[r.emotionalOpenness] ?? r.emotionalOpenness}`,
      )
      .join('；');
    sections.push(`- 在场心防开合：${rels}`);
  }

  const activeRelationAdvanceCaps: Array<{
    readonly sceneId: string;
    readonly title?: string;
    readonly cap: string;
    readonly note?: string;
  }> = [];
  for (const sc of contract.scenes) {
    const cap = sc.craftBlueprint?.relationAdvanceCap;
    if (!cap) continue;
    activeRelationAdvanceCaps.push({
      sceneId: sc.sceneId,
      ...(sc.title ? { title: sc.title } : {}),
      cap,
      ...(sc.craftBlueprint?.relationAdvanceCapNote?.trim()
        ? { note: sc.craftBlueprint.relationAdvanceCapNote.trim() }
        : {}),
    });
  }
  if (activeRelationAdvanceCaps.length > 0) {
    const capLines = activeRelationAdvanceCaps
      .slice(0, 4)
      .map(
        (c) =>
          `${c.title || c.sceneId}=${RELATION_ADVANCE_CAP_LABELS[c.cap as keyof typeof RELATION_ADVANCE_CAP_LABELS] ?? c.cap}${c.note ? `(${c.note})` : ''}`,
      )
      .join('；');
    sections.push(`- 关系推进阀门：${capLines}`);
  }

  const raw = sections.length > 0 ? `### 单源接地场景锚点包\n${sections.join('\n')}` : '';
  const bounded = clampMarkdownToTokenBudget(raw, 560);
  return {
    markdown: bounded.text,
    knownCharacters,
    activeRelationAdvanceCaps,
  };
}

const ADVANCE_CAP_VIOLATION_RE: Readonly<Record<string, RegExp>> = {
  hold: /(?:表白|告白|深吻|亲吻|拥吻|热吻|确认(?:恋爱)?关系|定情|相爱|彻底和解|彻底敞开|完全信任|突破关系|实质跃迁|打破心防|坦白心意|confess(?:ion|es|ed)?|kiss(?:es|ed|ing)?|full\s+breakthrough|romantic\s+commit)/i,
  probe_only:
    /(?:表白|告白|深吻|亲吻|拥吻|热吻|确认(?:恋爱)?关系|定情|突破关系|实质跃迁|彻底挑明|彻底敞开|confess(?:ion|es|ed)?|kiss(?:es|ed|ing)?|full\s+breakthrough)/i,
  leave_door_ajar:
    /(?:彻底挑明|正式告白|确认恋爱关系|定情|深吻|拥吻|彻底化解所有隔阂|fully\s+confess|seal\s+the\s+relationship|complete\s+resolution)/i,
};

/** Deterministically verify a beat card respects active `relationAdvanceCap` ceilings. */
export function verifyNextBeatCardRespectsAdvanceCaps(
  card: NextBeatCardDto,
  caps: ReadonlyArray<{ readonly cap: string }> | undefined,
): NextBeatCardDto {
  if (!caps || caps.length === 0) return card;
  const text = `${card.title}\n${card.beatSummary}\n${card.emotionShift}`;
  const violates = caps.some((entry) => {
    const re = ADVANCE_CAP_VIOLATION_RE[entry.cap];
    return re ? re.test(text) : false;
  });
  return {
    ...card,
    respectsAdvanceCap: card.respectsAdvanceCap && !violates,
  };
}

export function buildNextBeatCardsDrawSession(params: {
  readonly drawSessionId: string;
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly groundedContextTokens: number;
  readonly cards: readonly NextBeatCardDto[];
  readonly basePrompt: string;
  readonly baselineText?: string;
  readonly requireAdultTrack?: boolean;
}) {
  const variants = params.cards.map((card, index) => {
    const text = `${card.title}\n${card.beatSummary}`;
    return {
      variantId: `beat_${index + 1}`,
      index,
      label: card.title,
      stylePrompt: card.emotionShift,
      status: 'ok' as const,
      text,
      contentSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      latencyMs: 0,
      metrics: {
        charCount: text.length,
        paragraphCount: 2,
        dialogueRatio: 0,
        avgSentenceLength: text.length,
        sentenceLengthStdDev: 0,
        lexicalDiversity: 1,
      },
    };
  });
  const dto: DrawVariantsSessionDto = {
    drawSessionId: params.drawSessionId,
    projectPath: params.projectPath,
    ...(params.targetChapterId ? { targetChapterId: params.targetChapterId } : {}),
    effectiveRatingTrack: params.effectiveRatingTrack,
    variants,
    pairwiseDivergence: [],
    nextBeatCards: [...params.cards],
    createdAt: Date.now(),
    committed: false,
  };
  const sessionRecord = {
    ...dto,
    mode: 'next_beat_cards' as const,
    groundedContextTokens: params.groundedContextTokens,
    basePrompt: params.basePrompt,
    ...(params.baselineText !== undefined ? { baselineText: params.baselineText } : {}),
    ...(params.requireAdultTrack !== undefined
      ? { requireAdultTrack: params.requireAdultTrack }
      : {}),
  };
  return { dto, sessionRecord };
}
