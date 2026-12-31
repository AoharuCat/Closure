import {
  isSceneInEpisode,
  normalizeCreativePhilosophyArchetypes,
  resolveSceneLocationIds,
  type AtomicEditProposal,
  type AtomicEditValidation,
  type ChapterBrief,
  type ChapterChainProjectInput,
  type DirectorInfoReleaseEntry,
  type EmotionCurve,
  type EmotionPoint,
  type EpisodeOutline,
  type InfoReleaseMap,
  type PromiseAction,
  type RevisionIntent,
  type SceneGraph,
  type SceneGraphAction,
  type SceneNode,
} from '@closure/shared-contracts';
import {
  findSettingCoverageGaps,
  findUnanchoredCharacterProgressions,
} from '@closure/shared-contracts/agent-tools';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import type { ToolContext } from '../../types';
import { registry } from '../registry';

export interface DirectorAtomicEditResult {
  proposals: AtomicEditProposal[];
  sceneGraphActions: SceneGraphAction[];
  promiseActions: PromiseAction[];
  validation: AtomicEditValidation;
}

export async function applyDirectorAtomicEdits(
  directorAtomicEdits: DirectorAtomicEditResult,
  autoApply: boolean,
  ctx: ToolContext,
): Promise<{
  sceneGraphRefreshed: SceneGraph | null;
  sceneGraphPatch: unknown;
  promisePatch: unknown;
}> {
  const outcome: {
    sceneGraphRefreshed: SceneGraph | null;
    sceneGraphPatch: unknown;
    promisePatch: unknown;
  } = {
    sceneGraphRefreshed: null,
    sceneGraphPatch: null,
    promisePatch: null,
  };
  const toolCtx = { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort };

  if (directorAtomicEdits.sceneGraphActions.length > 0) {
    const tool = registry.get('scene_graph_update');
    if (tool) {
      try {
        const res = await executeChainToolCall({
          tool,
          toolId: 'scene_graph_update',
          params: { actions: directorAtomicEdits.sceneGraphActions, autoApply },
          ctx: toolCtx,
          grant: { workflowId: 'chapter-chain', stage: 'director-edits' },
        });
        const meta = res.metadata as
          | { applied?: boolean; data?: SceneGraph; type?: string; field?: string; action?: string }
          | undefined;
        if (autoApply && meta?.applied === true && meta.data) {
          outcome.sceneGraphRefreshed = meta.data;
        } else if (!autoApply && meta?.type === 'field_patch') {
          outcome.sceneGraphPatch = meta;
        }
      } catch (err) {
        logger.warn(
          { autoApply, err: err instanceof Error ? err.message : String(err) },
          'write_chapter: scene_graph_update handler 调用失败 → graceful skip atomic-edit scene_graph apply',
        );
      }
    }
  }

  if (directorAtomicEdits.promiseActions.length > 0) {
    const tool = registry.get('promise_ledger_update');
    if (tool) {
      try {
        const res = await executeChainToolCall({
          tool,
          toolId: 'promise_ledger_update',
          params: { actions: directorAtomicEdits.promiseActions, autoApply },
          ctx: toolCtx,
          grant: { workflowId: 'chapter-chain', stage: 'director-edits' },
        });
        const meta = res.metadata as
          | { applied?: boolean; type?: string; field?: string; action?: string; data?: unknown }
          | undefined;
        if (!autoApply && meta?.type === 'field_patch') {
          outcome.promisePatch = meta;
        }
      } catch (err) {
        logger.warn(
          { autoApply, err: err instanceof Error ? err.message : String(err) },
          'write_chapter: promise_ledger_update handler 调用失败 → graceful skip atomic-edit promise apply',
        );
      }
    }
  }

  return outcome;
}

export function buildStructuralEditIntent(): RevisionIntent {
  return {
    change: { summary: '结构编辑（Director atomic-edit）后按新场景图重新生成正文' },
    lockedItems: [],
    rationale: {
      source: 'audit-finding',
      note: 'Director 据上章 cross-chapter 审核提议原子编辑，落盘后刷新 scene_graph 触发正文重生成',
    },
    provenance: {
      rawUserInstruction: '(Director 自动提议的结构编辑，非用户直选)',
      compilerNote: 'structuralEdit: scene_graph 已更新（atomic-edit 落盘），正文按新结构生成',
    },
    structuralEdit: true,
  };
}

export async function commitRevisionNode(message: string, ctx: ToolContext): Promise<void> {
  const gitCommit = registry.get('git_commit');
  if (!gitCommit) return;
  const gitStatus = registry.get('git_status');
  if (gitStatus) {
    try {
      const statusRes = await gitStatus.execute(
        {},
        { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
      );
      const count = (statusRes.metadata as { count?: unknown } | undefined)?.count;
      if (typeof count !== 'number' || count === 0) return;
    } catch {
      // fall through to attempt commit
    }
  }
  try {
    await gitCommit.execute(
      { message },
      { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
    );
    logger.info(
      { message },
      'write_chapter: revision version node committed (ADR-8 回退 + FR-293 traceability)',
    );
  } catch (err) {
    logger.warn(
      { message, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: git_commit 失败 → graceful skip revision version node',
    );
  }
}

export function buildRevisionCommitMessage(
  type: '段落级保义改稿' | '结构编辑',
  trigger: 'auto_revise' | 'Director-atomic-edit',
  findings?: ReadonlyArray<{ severity?: string; quote?: string; explanation?: string }>,
): string {
  const lines = [`revision: ${type} (${trigger})`];
  if (findings && findings.length > 0) {
    lines.push('', 'Reader-Audit findings（触发本次修订）:');
    for (const f of findings.slice(0, 5)) {
      lines.push(`  · [${f.severity ?? '?'}] "${f.quote ?? ''}" — ${f.explanation ?? ''}`);
    }
    if (findings.length > 5) {
      lines.push(`  · ... 及另外 ${findings.length - 5} 条`);
    }
  }
  return lines.join('\n');
}

export function proposalAnchorsExistingScene(
  proposal: AtomicEditProposal,
  sceneIds: Set<string>,
): boolean {
  const op = proposal.op;
  switch (op.op) {
    case 'add_plot_bridge':
      return sceneIds.has(op.between.fromSceneId) && sceneIds.has(op.between.toSceneId);
    case 'add_suspense':
      return sceneIds.has(op.atSceneId) && sceneIds.has(op.resolveTowardsSceneId);
    case 'add_foreshadow':
      return sceneIds.has(op.plantBeatSceneId) && sceneIds.has(op.payoffBeatSceneId);
    case 'insert_twist':
      return sceneIds.has(op.afterSceneId) && op.rewireEdgesTo.every((id) => sceneIds.has(id));
    case 'revise_event':
      return sceneIds.has(op.sceneId);
  }
}

export function summarizeSceneForDirector(n: SceneNode): string {
  const parts: string[] = [];
  if (typeof n.title === 'string' && n.title.trim().length > 0) parts.push(n.title.trim());
  if (typeof n.summary === 'string' && n.summary.trim().length > 0)
    parts.push(`summary=${n.summary.trim()}`);
  parts.push(n.storyTimeLabel ? n.storyTimeLabel : `storyTime=${n.storyTime}`);
  if (n.role && n.role !== 'normal') parts.push(n.role);
  if (n.outcomeType) parts.push(`outcome=${n.outcomeType}`);
  if (n.pacingRole) parts.push(`pacing=${n.pacingRole}`);
  if (Array.isArray(n.assetRefs) && n.assetRefs.length > 0)
    parts.push(`assetRefs=[${n.assetRefs.join(',')}]`);
  const locRefs = resolveSceneLocationIds(n, { locationCardIds: new Set() });
  if (locRefs.length > 0) parts.push(`location_refs=[${locRefs.join(',')}]`);
  if (Array.isArray(n.lineTags) && n.lineTags.length > 0)
    parts.push(`lineTags=[${n.lineTags.join(',')}]`);
  const spatialTransition = (n as { spatialTransition?: unknown }).spatialTransition;
  if (typeof spatialTransition === 'string' && spatialTransition.trim().length > 0) {
    parts.push(`spatialTransition=${spatialTransition.trim()}`);
  } else if (
    spatialTransition &&
    typeof spatialTransition === 'object' &&
    typeof (spatialTransition as { mode?: unknown }).mode === 'string'
  ) {
    parts.push(`spatialTransition=${(spatialTransition as { mode: string }).mode}`);
  }
  const bp = n.craftBlueprint;
  if (bp) {
    const bpParts: string[] = [];
    if (bp.authoredBy) bpParts.push(`by=${bp.authoredBy}`);
    if (bp.weight) bpParts.push(`weight=${bp.weight}`);
    if (bp.activePhilosophyLens?.length) {
      const normalizedLens = normalizeCreativePhilosophyArchetypes(bp.activePhilosophyLens);
      if (normalizedLens.length > 0) bpParts.push(`lens=[${normalizedLens.join(',')}]`);
    }
    if (bp.goal?.trim()) bpParts.push(`goal=${bp.goal.trim()}`);
    if (bp.obstacle?.trim()) bpParts.push(`obstacle=${bp.obstacle.trim()}`);
    if (bp.tacticShift?.trim()) bpParts.push(`tacticShift=${bp.tacticShift.trim()}`);
    if (bp.polarity) {
      bpParts.push(`polarity=${bp.polarity.entry}->${bp.polarity.turnPoint}->${bp.polarity.exit}`);
    }
    if (bp.staging) {
      const pm = bp.staging.performanceMotivation;
      const st = [
        bp.staging.stageTonePermit?.trim() ? `tone=${bp.staging.stageTonePermit.trim()}` : '',
        bp.staging.physicalBlockingProps?.trim()
          ? `props=${bp.staging.physicalBlockingProps.trim()}`
          : '',
        bp.staging.subtext?.trim() ? `subtext=${bp.staging.subtext.trim()}` : '',
        pm?.beatHook?.trim() ? `perfMotive=${pm.source}:${pm.beatHook.trim()}` : '',
      ].filter(Boolean);
      if (st.length > 0) bpParts.push(`staging(${st.join('|')})`);
    }
    if (bpParts.length > 0) parts.push(`craftBlueprint={${bpParts.join('; ')}}`);
  }
  return parts.join('；');
}

export function buildPreWriteConsultationEnrichment(input: {
  episodeId: string;
  episodeOutlines?: readonly EpisodeOutline[];
  creativeBrief?: Record<string, unknown> | null;
  sceneGraph?: SceneGraph | null;
  assetCards?: readonly unknown[];
  chapterBrief?: ChapterBrief;
  isGoldenOpening?: boolean;
}): {
  episodeIndex?: number;
  coreSellingPoint?: string;
  namedCharacterAuditSummary?: string;
} {
  const episodeOutline = input.episodeOutlines?.find((e) => e.id === input.episodeId);
  const episodeIndex =
    typeof episodeOutline?.index === 'number' && Number.isInteger(episodeOutline.index)
      ? episodeOutline.index
      : undefined;

  const briefRec =
    input.creativeBrief && typeof input.creativeBrief === 'object'
      ? input.creativeBrief
      : undefined;
  const sellingParts: string[] = [];
  if (typeof briefRec?.core_selling_point === 'string' && briefRec.core_selling_point.trim()) {
    sellingParts.push(briefRec.core_selling_point.trim());
  }
  if (
    typeof briefRec?.reader_desire_substitute === 'string' &&
    briefRec.reader_desire_substitute.trim()
  ) {
    sellingParts.push(`代入渴望=${briefRec.reader_desire_substitute.trim()}`);
  }
  if (Array.isArray(briefRec?.primary_plot_modes)) {
    const modes = briefRec.primary_plot_modes
      .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      .map((m) => m.trim());
    if (modes.length > 0) sellingParts.push(`主打模式=${modes.join('/')}`);
  }
  const coreSellingPoint = sellingParts.length > 0 ? sellingParts.join('；') : undefined;

  const characterCardById = new Map<string, { id: string; name: string }>();
  const characterCardByName = new Map<string, string>();
  const allCharacterCards: Array<{ id: string; name: string }> = [];
  if (Array.isArray(input.assetCards)) {
    for (const rawCard of input.assetCards) {
      if (!rawCard || typeof rawCard !== 'object') continue;
      const card = rawCard as { id?: unknown; type?: unknown; name?: unknown };
      if (card.type !== 'character' || typeof card.id !== 'string' || !card.id.trim()) continue;
      const id = card.id.trim();
      const name = typeof card.name === 'string' && card.name.trim() ? card.name.trim() : id;
      characterCardById.set(id, { id, name });
      characterCardByName.set(name, id);
      allCharacterCards.push({ id, name });
    }
  }

  const isOpeningWindow = Boolean(
    input.isGoldenOpening || (episodeIndex !== undefined && episodeIndex >= 0 && episodeIndex <= 2),
  );
  const targetEpisodeIds = new Set<string>([input.episodeId]);
  if (isOpeningWindow && Array.isArray(input.episodeOutlines)) {
    for (const ep of input.episodeOutlines) {
      if (typeof ep.index === 'number' && ep.index >= 0 && ep.index <= 2 && ep.id) {
        targetEpisodeIds.add(ep.id);
      }
    }
  }

  const appearedIds = new Set<string>();
  const recordCharacterRef = (ref: unknown) => {
    if (typeof ref !== 'string') return;
    const clean = ref.trim();
    if (!clean) return;
    if (characterCardById.has(clean)) {
      appearedIds.add(clean);
      return;
    }
    const matchedByName = characterCardByName.get(clean);
    if (matchedByName) appearedIds.add(matchedByName);
  };

  if (Array.isArray(input.sceneGraph?.nodes)) {
    for (const node of input.sceneGraph.nodes) {
      let inWindow = false;
      for (const epId of targetEpisodeIds) {
        if (isSceneInEpisode(node, epId)) {
          inWindow = true;
          break;
        }
      }
      if (!inWindow) continue;
      for (const ref of node.assetRefs ?? []) recordCharacterRef(ref);
      if (typeof (node as { pov?: unknown }).pov === 'string') {
        recordCharacterRef((node as { pov?: unknown }).pov);
      }
    }
  }
  for (const ep of input.episodeOutlines ?? []) {
    if (!targetEpisodeIds.has(ep.id)) continue;
    for (const prog of ep.character_progressions ?? []) {
      if (typeof prog?.characterId === 'string' && prog.characterId.trim()) {
        appearedIds.add(prog.characterId.trim());
      }
    }
  }
  if (input.chapterBrief) {
    recordCharacterRef(input.chapterBrief.pov);
    for (const prog of input.chapterBrief.characterProgressions ?? []) {
      if (typeof prog?.characterId === 'string' && prog.characterId.trim()) {
        appearedIds.add(prog.characterId.trim());
      }
    }
  }

  const appearedNames = [...appearedIds].map((id) => characterCardById.get(id)?.name ?? id);
  let namedCharacterAuditSummary: string | undefined;
  if (isOpeningWindow) {
    if (appearedNames.length > 0) {
      const sample = appearedNames.slice(0, 10).join('、');
      namedCharacterAuditSummary =
        appearedNames.length > 5
          ? `前 3 章计划出场具名人物 ${appearedNames.length}/5 人（${sample}），已超 5 人预算，建议将非核心角色降格为无名群演或职称代称`
          : `前 3 章计划出场具名人物 ${appearedNames.length}/5 人（${sample}），在 5 人预算内`;
    } else if (allCharacterCards.length > 0) {
      const sample = allCharacterCards
        .slice(0, 8)
        .map((c) => c.name)
        .join('、');
      namedCharacterAuditSummary = `全书已建人物卡 ${allCharacterCards.length} 人（${sample}），前 3 章场次尚未绑定出场人物（须控制前 3 章实际出场具名人物 ≤ 5 人）`;
    }
  } else if (appearedNames.length > 0) {
    namedCharacterAuditSummary = `本章计划出场具名人物 ${appearedNames.length} 人（${appearedNames.slice(0, 10).join('、')}）`;
  }

  return {
    ...(episodeIndex !== undefined ? { episodeIndex } : {}),
    ...(coreSellingPoint ? { coreSellingPoint } : {}),
    ...(namedCharacterAuditSummary ? { namedCharacterAuditSummary } : {}),
  };
}

export function mergeDirectorEntries(
  map: InfoReleaseMap,
  parsed: DirectorInfoReleaseEntry[],
  episodeId: string,
): InfoReleaseMap {
  if (parsed.length === 0) return map;
  const entries = [...map.entries];
  for (const { sceneRef, directive } of parsed) {
    const existingIdx = entries.findIndex((e) => e.sceneRef === sceneRef);
    if (existingIdx >= 0) {
      entries[existingIdx] = { ...entries[existingIdx], directive };
    } else {
      entries.push({ id: `director:${sceneRef}`, sceneRef, episodeId, directive });
    }
  }
  return { ...map, entries };
}

export function mergeDirectorEmotionPoints(
  curve: EmotionCurve,
  parsed: EmotionPoint[],
): EmotionCurve {
  if (parsed.length === 0) return curve;
  const points = [...curve.points];
  for (const point of parsed) {
    const existingIdx = points.findIndex((p) => p.refId === point.refId);
    if (existingIdx >= 0) points[existingIdx] = point;
    else points.push(point);
  }
  return { ...curve, points };
}

export function formatChapterCoverageGaps(
  sceneGraph: SceneGraph | undefined,
  assetCards: ChapterChainProjectInput['asset_cards'],
  episodeId: string,
  episode: EpisodeOutline | undefined,
): string {
  const chapterSceneIds = new Set(
    (sceneGraph?.nodes ?? []).filter((n) => isSceneInEpisode(n, episodeId)).map((n) => n.id),
  );
  const gaps =
    chapterSceneIds.size > 0
      ? findSettingCoverageGaps(sceneGraph, assetCards).filter(
          (g) => g.kind === 'dangling_ref' && g.sceneIds.some((id) => chapterSceneIds.has(id)),
        )
      : [];
  const unanchored = findUnanchoredCharacterProgressions(episode, assetCards).map(
    (id) =>
      `· 本章集纲为人物「${id}」排了进展，但没有对应角色卡——建基础卡或修引用（asset_cards_update）。`,
  );
  if (gaps.length === 0 && unanchored.length === 0) return '';
  const GAP_LINE_CAP = 5;
  const shown = gaps.slice(0, GAP_LINE_CAP).map((g) => `· ${g.message}`);
  if (gaps.length > GAP_LINE_CAP)
    shown.push(`· ……等共 ${gaps.length} 条缺口（此处列前 ${GAP_LINE_CAP} 条）`);
  return `\n本章设定缺口（warning 附注）：\n${[...shown, ...unanchored].join('\n')}`;
}
