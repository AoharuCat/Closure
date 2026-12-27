import {
  composeWithProtectedTail,
  detectConservativeRatingScope,
  isAdultOnlyAssetCard,
  type CardSchemaSpec,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { readStyleDriftCorrectionNoticeSync } from '../lint/proseStyleDriftLedger';
import { isAdultTaggedRecord } from '../runtime/dualTrackCreativeSanitizer';
import { stripStructuredRestrictedBlocks } from '../writing-rules/dualTrackCanonIsolation';

/**
 * Compiles cross-volume phase bridge & pacing relief guidance (`map_transition_trigger`,
 * `tool_faction_refs`, `side_profession_relief`) for the active chapter writing brief.
 */

export interface PhaseBridgeBriefInput {
  readonly currentPhase?: Record<string, unknown> | null;
  readonly outlinePhases?: unknown;
  readonly currentEpisode?: Record<string, unknown> | null;
  readonly episodeOutlines?: unknown;
  readonly storyUnits?: unknown;
  readonly assetCards?: ReadonlyArray<
    { id?: string; name?: string } & Record<string, unknown>
  > | null;
  readonly rawAssetCards?: ReadonlyArray<Record<string, unknown>> | null;
  readonly cardSchema?: CardSchemaSpec;
  readonly allowAdult?: boolean;
  readonly blockedEntityIds?: ReadonlySet<string>;
}

function asRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item),
  );
}

function trimText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function trimStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0);
}

function resolveCurrentPhaseRecord(input: PhaseBridgeBriefInput): Record<string, unknown> | null {
  if (input.currentPhase && typeof input.currentPhase === 'object') return input.currentPhase;
  const phases = asRecordArray(input.outlinePhases);
  if (phases.length === 0) return null;

  const epPhaseRef = trimText(input.currentEpisode?.phase_ref);
  if (epPhaseRef) {
    const direct = phases.find((p) => trimText(p.id) === epPhaseRef);
    if (direct) return direct;
  }

  const epUnitRef = trimText(input.currentEpisode?.unit_ref);
  if (epUnitRef) {
    const units = asRecordArray(input.storyUnits);
    const matchedUnit = units.find((u) => trimText(u.id) === epUnitRef);
    const unitPhaseRef = trimText(matchedUnit?.phase_ref);
    if (unitPhaseRef) {
      const fromUnit = phases.find((p) => trimText(p.id) === unitPhaseRef);
      if (fromUnit) return fromUnit;
    }
    const nestedOwner = phases.find(
      (p) =>
        Array.isArray(p.story_units) &&
        p.story_units.some(
          (u) =>
            u && typeof u === 'object' && trimText((u as Record<string, unknown>).id) === epUnitRef,
        ),
    );
    if (nestedOwner) return nestedOwner;
  }

  return null;
}

function isNearVolumeEndOrUnitTransition(
  phase: Record<string, unknown>,
  currentEpisode: Record<string, unknown> | null | undefined,
  episodeOutlines: unknown,
  storyUnits: unknown,
): boolean {
  if (!currentEpisode) return false;
  const currentId = trimText(currentEpisode.id);
  const phaseId = trimText(phase.id);
  const unitPhase = trimText(currentEpisode.unit_phase).toLowerCase();
  if (unitPhase === 'harvest' || unitPhase === 'climax' || unitPhase === 'transition') {
    return true;
  }

  const episodes = asRecordArray(episodeOutlines);
  if (episodes.length === 0 || !currentId) return false;

  const unitIdsInPhase = new Set<string>();
  for (const unit of asRecordArray(storyUnits)) {
    if (phaseId && trimText(unit.phase_ref) === phaseId) {
      const uid = trimText(unit.id);
      if (uid) unitIdsInPhase.add(uid);
    }
  }
  if (Array.isArray(phase.story_units)) {
    for (const unit of phase.story_units) {
      if (unit && typeof unit === 'object') {
        const uid = trimText((unit as Record<string, unknown>).id);
        if (uid) unitIdsInPhase.add(uid);
      }
    }
  }

  const phaseEpisodes = episodes.filter((ep) => {
    const epPhase = trimText(ep.phase_ref);
    if (phaseId && epPhase === phaseId) return true;
    const epUnit = trimText(ep.unit_ref);
    return epUnit.length > 0 && unitIdsInPhase.has(epUnit);
  });
  const sortedPhaseEps = [...phaseEpisodes].sort((a, b) => {
    const ai = typeof a.index === 'number' ? a.index : Number.MAX_SAFE_INTEGER;
    const bi = typeof b.index === 'number' ? b.index : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });
  const posInPhase = sortedPhaseEps.findIndex((ep) => trimText(ep.id) === currentId);
  if (posInPhase >= 0 && sortedPhaseEps.length - posInPhase <= 3) {
    return true;
  }

  const currentUnitRef = trimText(currentEpisode.unit_ref);
  if (currentUnitRef) {
    const unitEpisodes = episodes
      .filter((ep) => trimText(ep.unit_ref) === currentUnitRef)
      .sort((a, b) => {
        const ai = typeof a.index === 'number' ? a.index : Number.MAX_SAFE_INTEGER;
        const bi = typeof b.index === 'number' ? b.index : Number.MAX_SAFE_INTEGER;
        return ai - bi;
      });
    if (
      unitEpisodes.length >= 2 &&
      trimText(unitEpisodes[unitEpisodes.length - 1]?.id) === currentId
    ) {
      return true;
    }
  }

  return false;
}

function sanitizeBridgeTextForTrack(text: string, allowAdult: boolean): string {
  const trimmed = text.trim();
  if (!trimmed || allowAdult) return trimmed;
  const stripped = stripStructuredRestrictedBlocks(trimmed, {
    stripAuthorOnly: false,
    stripAdultOnly: true,
  }).trim();
  if (!stripped) return '';
  return detectConservativeRatingScope({ text: stripped }) === 'adult_only' ? '' : stripped;
}

function isPhaseAdultRestricted(phase: Record<string, unknown>): boolean {
  if (isAdultTaggedRecord(phase)) return true;
  const tags = Array.isArray(phase.tags)
    ? phase.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : undefined;
  return (
    detectConservativeRatingScope({
      explicitScope: trimText(phase.ratingScope ?? phase.rating_scope),
      title: trimText(phase.title ?? phase.name),
      tags,
      contentRating: trimText(phase.contentRating ?? phase.content_rating),
    }) === 'adult_only'
  );
}

function buildBlockedFactionIdSet(input: PhaseBridgeBriefInput): Set<string> {
  const blocked = new Set<string>();
  if (input.blockedEntityIds) {
    for (const id of input.blockedEntityIds) {
      const trimmed = id.trim();
      if (trimmed) blocked.add(trimmed);
    }
  }
  for (const card of [...(input.rawAssetCards ?? []), ...(input.assetCards ?? [])]) {
    if (card && isAdultOnlyAssetCard(card, input.cardSchema)) {
      const id = trimText(card.id);
      if (id) blocked.add(id);
    }
  }
  return blocked;
}

export function compilePhaseBridgeAndReliefBlock(input: PhaseBridgeBriefInput): string {
  const phase = resolveCurrentPhaseRecord(input);
  if (!phase) return '';
  const allowAdult = input.allowAdult === true;
  if (!allowAdult && isPhaseAdultRestricted(phase)) return '';

  const mapTransitionTrigger = sanitizeBridgeTextForTrack(
    trimText(phase.map_transition_trigger),
    allowAdult,
  );
  const blockedIds = allowAdult ? new Set<string>() : buildBlockedFactionIdSet(input);
  const toolFactionRefs = trimStringArray(phase.tool_faction_refs).filter((ref) => {
    if (allowAdult) return true;
    if (blockedIds.has(ref)) return false;
    return detectConservativeRatingScope({ text: ref }) !== 'adult_only';
  });
  const sideProfessionRelief = sanitizeBridgeTextForTrack(
    trimText(phase.side_profession_relief),
    allowAdult,
  );
  if (!mapTransitionTrigger && toolFactionRefs.length === 0 && !sideProfessionRelief) {
    return '';
  }

  const lines: string[] = [];
  if (mapTransitionTrigger) {
    const highlight = isNearVolumeEndOrUnitTransition(
      phase,
      input.currentEpisode,
      input.episodeOutlines,
      input.storyUnits,
    );
    lines.push(
      highlight
        ? `- 【重点·临近收卷/单元转折·本卷换图触发点】${mapTransitionTrigger}（请在本章主动埋设或兑现换图前兆与承接线索）`
        : `- 本卷换图触发点：${mapTransitionTrigger}`,
    );
  }

  if (toolFactionRefs.length > 0) {
    const cardNameById = new Map<string, string>();
    for (const card of input.assetCards ?? []) {
      const id = trimText(card?.id);
      if (!id || (!allowAdult && blockedIds.has(id))) continue;
      const name = sanitizeBridgeTextForTrack(trimText(card?.name), allowAdult);
      if (name) cardNameById.set(id, name);
    }
    const labels = toolFactionRefs.map((ref) => {
      const name = cardNameById.get(ref);
      return name ? `${name}(${ref})` : ref;
    });
    lines.push(`- 本卷工具势力：${labels.join('、')}（可用于情报交易、资源周转或功能性衔接）`);
  }

  if (sideProfessionRelief) {
    lines.push(`- 本卷副业调剂：${sideProfessionRelief}（主线紧绷间隙可用于节奏呼吸与日常落点）`);
  }

  const phaseTitle = sanitizeBridgeTextForTrack(trimText(phase.title ?? phase.name), allowAdult);
  return `【当前卷跨卷桥接与生态调剂${phaseTitle ? `（${phaseTitle}）` : ''}】\n${lines.join('\n')}`;
}

export function compileBriefPhaseBridgeAndDriftNotices(
  input: PhaseBridgeBriefInput & {
    readonly projectPath?: string | null;
    readonly rulesConfig?: Partial<WritingRulesConfig> | null;
    readonly artifacts?: Readonly<Record<string, unknown>>;
    readonly excludedChapterIds?: ReadonlySet<string>;
  },
): string[] {
  const notices: string[] = [];
  const bridgeBlock = compilePhaseBridgeAndReliefBlock(input);
  if (bridgeBlock) notices.push(bridgeBlock);
  const driftNotice = readStyleDriftCorrectionNoticeSync({
    projectPath: input.projectPath,
    audience: 'writer',
    allowAdult: input.allowAdult,
    excludedChapterIds: input.excludedChapterIds,
    artifacts: input.artifacts,
    rulesConfig: input.rulesConfig,
  });
  if (driftNotice) notices.push(driftNotice);
  return notices;
}

/** Merge protected tail supplements into `episodeAnchors`, preserving trailing anti-spoiler directive. */
export function mergeProtectedEpisodeAnchorSupplements(
  existingAnchors: string | undefined,
  supplements: ReadonlyArray<string | undefined | null>,
  noSpoilerDirective: string,
  maxChars: number,
): string | undefined {
  const cleanSupplements = supplements.filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  if (cleanSupplements.length === 0) return undefined;
  const trimmed = existingAnchors?.trim() ?? '';
  const hasNoSpoiler = trimmed.includes(noSpoilerDirective);
  const elasticBody = hasNoSpoiler
    ? trimmed
        .replace(noSpoilerDirective, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    : trimmed;
  const tails = hasNoSpoiler ? [...cleanSupplements, noSpoilerDirective] : cleanSupplements;
  return composeWithProtectedTail(elasticBody, tails, maxChars) || undefined;
}

/** Format `creative_brief.commitments` (supports `{ type, content }` entries and legacy strings). */
export function formatCreativeBriefCommitments(rawCommitments: unknown, limit = 6): string {
  if (!Array.isArray(rawCommitments)) return '';
  return rawCommitments
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (!item || typeof item !== 'object' || Array.isArray(item)) return '';
      const rec = item as Record<string, unknown>;
      return [trimText(rec.type), trimText(rec.content)].filter(Boolean).join('：');
    })
    .filter(Boolean)
    .slice(0, limit)
    .join('；');
}

/** Format active `creative_brief.commitment_revisions` with fail-closed dual-track filtering. */
export function formatActiveCommitmentRevisions(
  rawRevisions: unknown,
  allowAdult: boolean,
  limit = 6,
): string {
  if (!Array.isArray(rawRevisions)) return '';
  return rawRevisions
    .filter((rev): rev is Record<string, unknown> => {
      if (!rev || typeof rev !== 'object' || Array.isArray(rev)) return false;
      return allowAdult || (rev as Record<string, unknown>).ratingScope !== 'adult_only';
    })
    .map((rev) => {
      const content = trimText(rev.content);
      if (!content) return '';
      const metaParts = [
        trimText(rev.effectiveFromChapterId) ? `自${trimText(rev.effectiveFromChapterId)}起` : '',
        trimText(rev.supersedesCommitmentId) ? `替代${trimText(rev.supersedesCommitmentId)}` : '',
        trimText(rev.reason) ? `因：${trimText(rev.reason).slice(0, 60)}` : '',
      ].filter(Boolean);
      return metaParts.length ? `${content}（${metaParts.join('，')}）` : content;
    })
    .filter(Boolean)
    .slice(0, limit)
    .join('；');
}
