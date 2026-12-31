import {
  chapterRuleOverridesSchema,
  type BookDistributionProfile,
  type ChapterKind,
} from '@closure/shared-contracts';
import { readTypedStorage, STORAGE_KEYS } from '../store/storage';
import { computeNovelChapterDisplayNumbers } from '../store/novelChapterSlice';
import { normalizePath } from '../utils/paths';
import {
  FRONTMATTER_BLOCK_RE,
  inspectChapterFrontmatterRestrictions,
  type ManuscriptExportScope,
} from './exportBuilder';
import { callDesktop, hasDesktopMethod } from '../api/callDesktop';

export { FRONTMATTER_BLOCK_RE };

export type DualTrackExportScope = 'public_only' | 'full_archive';
export type ExplicitDistributionDecision = 'internal_unlocked' | 'public' | null;

export type ParsedChapterOverrideMeta = {
  decision: ExplicitDistributionDecision;
  chapterKind?: ChapterKind;
  displayNumber?: string;
};

export interface ChapterDistributionHint {
  id: string;
  label: string;
  displayNumber?: string;
  chapterKind?: ChapterKind;
  volumeTitle?: string;
  overrideDecision: ExplicitDistributionDecision;
  explicitDecision: ExplicitDistributionDecision;
  isInternalUnlocked: boolean;
  isAuthorOnly?: boolean;
}

const CHAPTER_OVERRIDES_REL_PATH = 'settings/chapter-rule-overrides.json';

function joinProjectPath(projectPath: string, relPath: string): string {
  const sep = projectPath.includes('\\') ? '\\' : '/';
  const cleanRoot = projectPath.replace(/[\\/]+$/, '');
  const cleanRel = relPath.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}

function toDistributionDecision(value: unknown): ExplicitDistributionDecision {
  if (value === 'internal_unlocked') return 'internal_unlocked';
  if (value === 'public_mainline' || value === 'public_platform') return 'public';
  return null;
}

function parseChapterKind(value: unknown): ChapterKind | undefined {
  if (value === 'mainline' || value === 'interlude_bonus' || value === 'side_story') {
    return value;
  }
  return undefined;
}

function extractOverrideMeta(raw: unknown): ParsedChapterOverrideMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawRec = raw as Record<string, unknown>;
  const safe = chapterRuleOverridesSchema.safeParse(raw);
  const safeRec = safe.success ? (safe.data as Record<string, unknown>) : undefined;
  const rawPol =
    rawRec.distributionPolicy && typeof rawRec.distributionPolicy === 'object'
      ? (rawRec.distributionPolicy as Record<string, unknown>)
      : undefined;
  const safePol =
    safeRec?.distributionPolicy && typeof safeRec.distributionPolicy === 'object'
      ? (safeRec.distributionPolicy as Record<string, unknown>)
      : undefined;
  const decision =
    toDistributionDecision(rawRec.distributionMode ?? rawRec.distribution_mode) ??
    toDistributionDecision(safePol?.distributionMode ?? rawPol?.distributionMode ?? rawPol?.mode);
  const chapterKind =
    parseChapterKind(rawRec.chapterKind ?? rawRec.chapter_kind) ??
    parseChapterKind(safePol?.chapterKind ?? rawPol?.chapterKind ?? rawPol?.chapter_kind);
  const rawDisp =
    rawRec.displayNumber ??
    rawRec.display_number ??
    safePol?.displayNumber ??
    rawPol?.displayNumber ??
    rawPol?.display_number;
  const displayNumber =
    typeof rawDisp === 'string' && rawDisp.trim()
      ? rawDisp.trim()
      : typeof rawDisp === 'number' && Number.isFinite(rawDisp)
        ? String(rawDisp)
        : undefined;
  if (!decision && !chapterKind && !displayNumber) return null;
  return { decision, chapterKind, displayNumber };
}

function parseOverridesMap(
  rawText: string | null | undefined,
): Record<string, ParsedChapterOverrideMeta> {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) return {};
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, ParsedChapterOverrideMeta> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const meta = extractOverrideMeta(v);
      if (meta) out[k] = meta;
    }
    return out;
  } catch {
    return {};
  }
}

export function readLocalOverridesForProject(
  projectPath?: string | null,
): Record<string, ParsedChapterOverrideMeta> {
  if (!projectPath) return {};
  try {
    const candidates = [projectPath, normalizePath(projectPath)];
    const merged: Record<string, ParsedChapterOverrideMeta> = {};
    for (const key of candidates) {
      const raw = readTypedStorage(STORAGE_KEYS.writingChapterOverrides(key));
      if (raw) {
        Object.assign(merged, parseOverridesMap(raw));
      }
    }
    return merged;
  } catch {
    return {};
  }
}

export async function readDiskOverridesForProject(
  projectPath?: string | null,
): Promise<Record<string, ParsedChapterOverrideMeta>> {
  if (
    !projectPath ||
    typeof window === 'undefined' ||
    !hasDesktopMethod('fs', 'readFile')
  ) {
    return {};
  }
  try {
    const raw = await callDesktop('fs', 'readFile', joinProjectPath(projectPath, CHAPTER_OVERRIDES_REL_PATH));
    return parseOverridesMap(raw);
  } catch {
    return {};
  }
}

function inferDisplayLabel(id: string, title: string, explicitDisplayNumber?: unknown): string {
  if (typeof explicitDisplayNumber === 'string' && explicitDisplayNumber.trim()) {
    return explicitDisplayNumber.trim();
  }
  if (typeof explicitDisplayNumber === 'number' && Number.isFinite(explicitDisplayNumber)) {
    return String(explicitDisplayNumber);
  }
  const titleDec = title.match(/(\d+\.\d+)/);
  if (titleDec) return titleDec[1]!;
  const idDec = id.match(/(\d+)[._-](\d+)/);
  if (idDec) return `${Number.parseInt(idDec[1]!, 10)}.${idDec[2]}`;
  return title || id;
}

function extractRecordRuleOverrideMeta(
  rec: Record<string, unknown>,
): ParsedChapterOverrideMeta | null {
  return extractOverrideMeta(rec.ruleOverrides);
}

function isRecordAuthorOnly(rec: Record<string, unknown>): boolean {
  const vis = typeof rec.visibility === 'string' ? rec.visibility.trim().toLowerCase() : '';
  return vis === 'author_only' || rec.authorOnly === true || rec.author_only === true;
}

function extractRecordExplicitDecision(rec: Record<string, unknown>): ExplicitDistributionDecision {
  const direct = toDistributionDecision(rec.distributionMode ?? rec.distribution_mode);
  if (direct) return direct;
  if (rec.distributionPolicy && typeof rec.distributionPolicy === 'object') {
    const pol = rec.distributionPolicy as Record<string, unknown>;
    const polDec = toDistributionDecision(pol.mode ?? pol.distributionMode);
    if (polDec) return polDec;
  }
  return null;
}

function mergeDecisions(
  a: ExplicitDistributionDecision,
  b: ExplicitDistributionDecision,
): ExplicitDistributionDecision {
  if (a === 'internal_unlocked' || b === 'internal_unlocked') return 'internal_unlocked';
  return a ?? b;
}

function computeIsInternalUnlocked(params: {
  overrideDecision: ExplicitDistributionDecision;
  explicitDecision: ExplicitDistributionDecision;
  chapterKind?: ChapterKind;
}): boolean {
  if (params.overrideDecision === 'internal_unlocked') return true;
  if (params.overrideDecision === 'public') return false;
  if (params.explicitDecision === 'internal_unlocked') return true;
  if (params.explicitDecision === 'public') return false;
  if (params.chapterKind === 'interlude_bonus' || params.chapterKind === 'side_story') return true;
  return false;
}

function buildPhaseTitleById(
  creativeFields: Record<string, unknown> | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  const outline = creativeFields?.outline;
  if (!outline || typeof outline !== 'object') return map;
  const phases = (outline as Record<string, unknown>).phases;
  if (!Array.isArray(phases)) return map;
  for (const raw of phases) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    if (id && title) map.set(id, title);
  }
  return map;
}

export function buildChapterHintMap(
  novelChapters: readonly unknown[],
  creativeFields: Record<string, unknown> | undefined,
  externalOverrides: Readonly<Record<string, ParsedChapterOverrideMeta>>,
): Map<string, ChapterDistributionHint> {
  const map = new Map<string, ChapterDistributionHint>();
  const phaseTitleById = buildPhaseTitleById(creativeFields);
  const orderedChapterIds: string[] = [];

  const numberingInputs: Array<{
    id: string;
    chapterKind?: ChapterKind;
    displayNumber?: string;
    sourceMainlineChapterId?: string;
  }> = [];
  for (const raw of novelChapters) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : '';
    if (!id) continue;
    orderedChapterIds.push(id);
    const recOv = extractRecordRuleOverrideMeta(rec);
    const extOv = externalOverrides[id];
    const rawDisp =
      recOv?.displayNumber ?? extOv?.displayNumber ?? rec.displayNumber ?? rec.display_number;
    numberingInputs.push({
      id,
      chapterKind:
        recOv?.chapterKind ??
        extOv?.chapterKind ??
        parseChapterKind(rec.chapterKind ?? rec.chapter_kind),
      displayNumber:
        typeof rawDisp === 'string' && rawDisp.trim()
          ? rawDisp.trim()
          : typeof rawDisp === 'number' && Number.isFinite(rawDisp)
            ? String(rawDisp)
            : undefined,
      sourceMainlineChapterId:
        typeof rec.sourceMainlineChapterId === 'string'
          ? rec.sourceMainlineChapterId
          : typeof rec.source_mainline_chapter_id === 'string'
            ? rec.source_mainline_chapter_id
            : undefined,
    });
  }
  const computedNumberingById = new Map(
    computeNovelChapterDisplayNumbers(numberingInputs).map((entry) => [entry.id, entry]),
  );

  for (const raw of novelChapters) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : '';
    if (!id) continue;
    const title = typeof rec.title === 'string' ? rec.title : id;
    const computed = computedNumberingById.get(id);
    const recOv = extractRecordRuleOverrideMeta(rec);
    const extOv = externalOverrides[id];
    const explicitDisp =
      recOv?.displayNumber ?? extOv?.displayNumber ?? rec.displayNumber ?? rec.display_number;
    const displayNumber =
      typeof explicitDisp === 'string' && explicitDisp.trim()
        ? explicitDisp.trim()
        : typeof explicitDisp === 'number' && Number.isFinite(explicitDisp)
          ? String(explicitDisp)
          : computed?.displayNumber;
    const label = inferDisplayLabel(id, title, explicitDisp ?? computed?.displayNumber);
    const chapterKind =
      recOv?.chapterKind ??
      extOv?.chapterKind ??
      parseChapterKind(rec.chapterKind ?? rec.chapter_kind) ??
      computed?.chapterKind;
    const overrideDecision = recOv?.decision ?? extOv?.decision ?? null;
    const explicitDecision = extractRecordExplicitDecision(rec);
    const chapterPhaseId =
      typeof rec.phaseId === 'string'
        ? rec.phaseId.trim()
        : typeof rec.phase_id === 'string'
          ? rec.phase_id.trim()
          : typeof rec.phase_ref === 'string'
            ? rec.phase_ref.trim()
            : '';
    const rawVol =
      typeof rec.volumeTitle === 'string' && rec.volumeTitle.trim()
        ? rec.volumeTitle.trim()
        : typeof rec.volume_title === 'string' && rec.volume_title.trim()
          ? rec.volume_title.trim()
          : chapterPhaseId
            ? (phaseTitleById.get(chapterPhaseId) ?? '')
            : '';

    const isAuthorOnly = isRecordAuthorOnly(rec);
    map.set(id, {
      id,
      label,
      displayNumber,
      chapterKind,
      volumeTitle: rawVol || undefined,
      overrideDecision,
      explicitDecision,
      isInternalUnlocked:
        isAuthorOnly ||
        computeIsInternalUnlocked({
          overrideDecision,
          explicitDecision,
          chapterKind,
        }),
      ...(isAuthorOnly ? { isAuthorOnly: true } : {}),
    });
  }

  const episodes = creativeFields?.episode_outlines;
  if (Array.isArray(episodes)) {
    const orderedEpisodes = episodes
      .map((raw, arrayIndex) => ({ raw, arrayIndex }))
      .filter((entry) => entry.raw && typeof entry.raw === 'object')
      .sort((a, b) => {
        const ai = (a.raw as Record<string, unknown>).index;
        const bi = (b.raw as Record<string, unknown>).index;
        const aNum = typeof ai === 'number' && Number.isFinite(ai) ? ai : a.arrayIndex;
        const bNum = typeof bi === 'number' && Number.isFinite(bi) ? bi : b.arrayIndex;
        return aNum - bNum || a.arrayIndex - b.arrayIndex;
      });

    const usedFallbackChapters = new Set<string>();
    for (let epPos = 0; epPos < orderedEpisodes.length; epPos += 1) {
      const rec = orderedEpisodes[epPos]!.raw as Record<string, unknown>;
      const explicitChapterId =
        typeof rec.chapterId === 'string' && rec.chapterId.trim()
          ? rec.chapterId.trim()
          : typeof rec.chapter_id === 'string' && rec.chapter_id.trim()
            ? rec.chapter_id.trim()
            : '';
      const rawEpId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';

      let matchedChapterId = explicitChapterId;
      if (!matchedChapterId && rawEpId && map.has(rawEpId)) {
        matchedChapterId = rawEpId;
      }
      if (!matchedChapterId && orderedChapterIds.length > 0) {
        const rawIndex =
          typeof rec.index === 'number' && Number.isInteger(rec.index) ? rec.index : -1;
        const indexCandidate =
          rawIndex >= 0 && rawIndex < orderedChapterIds.length
            ? orderedChapterIds[rawIndex]
            : undefined;
        const posCandidate =
          epPos < orderedChapterIds.length ? orderedChapterIds[epPos] : undefined;
        const candidate = indexCandidate ?? posCandidate;
        if (candidate && !usedFallbackChapters.has(candidate)) {
          matchedChapterId = candidate;
          usedFallbackChapters.add(candidate);
        }
      }

      const targetIds = Array.from(
        new Set([matchedChapterId, rawEpId].filter((value): value is string => value.length > 0)),
      );
      if (targetIds.length === 0) continue;

      const phaseId =
        typeof rec.phaseId === 'string' && rec.phaseId.trim()
          ? rec.phaseId.trim()
          : typeof rec.phase_id === 'string' && rec.phase_id.trim()
            ? rec.phase_id.trim()
            : typeof rec.phase_ref === 'string' && rec.phase_ref.trim()
              ? rec.phase_ref.trim()
              : '';
      const epVol =
        typeof rec.volumeTitle === 'string' && rec.volumeTitle.trim()
          ? rec.volumeTitle.trim()
          : typeof rec.volume_title === 'string' && rec.volume_title.trim()
            ? rec.volume_title.trim()
            : phaseId
              ? phaseTitleById.get(phaseId)
              : undefined;

      for (const id of targetIds) {
        const prev = map.get(id);
        const title = typeof rec.title === 'string' ? rec.title : (prev?.label ?? id);
        const recOv = extractRecordRuleOverrideMeta(rec);
        const extOv = externalOverrides[id];
        const explicitDisp =
          recOv?.displayNumber ?? extOv?.displayNumber ?? rec.displayNumber ?? rec.display_number;
        const displayNumber =
          typeof explicitDisp === 'string' && explicitDisp.trim()
            ? explicitDisp.trim()
            : typeof explicitDisp === 'number' && Number.isFinite(explicitDisp)
              ? String(explicitDisp)
              : prev?.displayNumber;
        const label = inferDisplayLabel(id, title, explicitDisp ?? prev?.label);
        const epKind =
          recOv?.chapterKind ??
          extOv?.chapterKind ??
          parseChapterKind(rec.chapterKind ?? rec.chapter_kind);
        const chapterKind =
          prev?.chapterKind && prev.chapterKind !== 'mainline'
            ? prev.chapterKind
            : (epKind ?? prev?.chapterKind);
        const overrideDecision =
          prev?.overrideDecision ?? recOv?.decision ?? extOv?.decision ?? null;
        const explicitDecision = mergeDecisions(
          prev?.explicitDecision ?? null,
          extractRecordExplicitDecision(rec),
        );

        const isAuthorOnly = Boolean(prev?.isAuthorOnly) || isRecordAuthorOnly(rec);
        map.set(id, {
          id,
          label,
          displayNumber,
          chapterKind,
          volumeTitle: prev?.volumeTitle ?? epVol,
          overrideDecision,
          explicitDecision,
          isInternalUnlocked:
            isAuthorOnly ||
            computeIsInternalUnlocked({
              overrideDecision,
              explicitDecision,
              chapterKind,
            }),
          ...(isAuthorOnly ? { isAuthorOnly: true } : {}),
        });
      }
    }
  }

  for (const [id, ov] of Object.entries(externalOverrides)) {
    if (map.has(id) || !ov) continue;
    const overrideDecision = ov.decision;
    const chapterKind = ov.chapterKind;
    map.set(id, {
      id,
      label: inferDisplayLabel(id, id, ov.displayNumber),
      displayNumber: ov.displayNumber,
      chapterKind,
      overrideDecision,
      explicitDecision: null,
      isInternalUnlocked: computeIsInternalUnlocked({
        overrideDecision,
        explicitDecision: null,
        chapterKind,
      }),
    });
  }

  return map;
}

export interface SnapshotChapterInspection {
  isInternalUnlocked: boolean;
  isAuthorOnly: boolean;
  label: string;
  displayNumber?: string;
  chapterKind?: ChapterKind;
  volumeTitle?: string;
}

/** Excludes `author_only` chapters in EVERY export scope, and `internal_unlocked`/adult chapters in `public_only`. */
export function shouldExcludeSnapshotChapter(
  meta: Pick<SnapshotChapterInspection, 'isInternalUnlocked' | 'isAuthorOnly'>,
  exportScope: ManuscriptExportScope,
): boolean {
  return meta.isAuthorOnly || (exportScope === 'public_only' && meta.isInternalUnlocked);
}

export function inspectSnapshotChapter(
  chapter: { id: string; title: string; body: string },
  hintMap: ReadonlyMap<string, ChapterDistributionHint>,
  externalOverrides: Readonly<Record<string, ParsedChapterOverrideMeta>>,
): SnapshotChapterInspection {
  const hint = hintMap.get(chapter.id);
  let fmExplicitDecision: ExplicitDistributionDecision = null;
  let fmKind: ChapterKind | undefined;
  let fmDisplay: string | undefined;

  const fmInfo = inspectChapterFrontmatterRestrictions(chapter.body);
  if (fmInfo.hasFrontmatter) {
    const yamlBlock = fmInfo.yamlBlock;
    if (fmInfo.isAdultRestricted) {
      fmExplicitDecision = 'internal_unlocked';
    } else if (fmInfo.explicitPublic) {
      fmExplicitDecision = 'public';
    }
    const kindMatch = yamlBlock.match(
      /(?:chapter_kind|chapterKind)\s*:\s*['"]?(mainline|interlude_bonus|side_story)['"]?/i,
    );
    if (kindMatch?.[1]) {
      fmKind = parseChapterKind(kindMatch[1].toLowerCase());
    }
    const dispMatch = yamlBlock.match(
      /(?:display_number|displayNumber)\s*:\s*['"]?([^\r\n'"]+)['"]?/i,
    );
    if (dispMatch?.[1]?.trim()) {
      fmDisplay = dispMatch[1].trim();
    }
  }

  const extOv = externalOverrides[chapter.id];
  const overrideDecision = hint?.overrideDecision ?? extOv?.decision ?? null;
  const explicitDecision = mergeDecisions(hint?.explicitDecision ?? null, fmExplicitDecision);
  const chapterKind = extOv?.chapterKind ?? fmKind ?? hint?.chapterKind;
  const displayNumber = extOv?.displayNumber ?? fmDisplay ?? hint?.displayNumber;
  const isAuthorOnly = fmInfo.isAuthorOnly || Boolean(hint?.isAuthorOnly);

  return {
    isInternalUnlocked:
      isAuthorOnly ||
      computeIsInternalUnlocked({
        overrideDecision,
        explicitDecision,
        chapterKind,
      }),
    isAuthorOnly,
    label: displayNumber ?? hint?.label ?? inferDisplayLabel(chapter.id, chapter.title),
    displayNumber,
    chapterKind,
    volumeTitle: hint?.volumeTitle,
  };
}

export function resolveFallbackProfile(
  project: unknown,
  creativeFields: Record<string, unknown> | undefined,
): BookDistributionProfile {
  const check = (obj: unknown): BookDistributionProfile | null => {
    if (!obj || typeof obj !== 'object') return null;
    const rec = obj as Record<string, unknown>;
    const v = rec.bookDistributionProfile ?? rec.book_distribution_profile;
    if (v === 'public_serialized' || v === 'dual_track_hybrid' || v === 'adult_native_r18') {
      return v;
    }
    return null;
  };
  return check(project) ?? check(creativeFields?.overview) ?? 'public_serialized';
}

/** Fail-Closed export scope decision: only explicit `adult_native_r18` or `dual_track_hybrid + full_archive` unlocks full archive. */
export function resolveManuscriptExportScope(
  profile: BookDistributionProfile,
  dualTrackScope: DualTrackExportScope,
): ManuscriptExportScope {
  if (profile === 'adult_native_r18') return 'full_archive';
  if (profile === 'dual_track_hybrid' && dualTrackScope === 'full_archive') return 'full_archive';
  return 'public_only';
}
