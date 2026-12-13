/**
 * Shared pure helpers for W4B Co-Creation UI (`#1/#2/#3/#4/#6/#7`).
 * Zero hardcoded UI copy: maps backend codes/signals to `cocreation.*` i18n keys.
 */

import { RENAMABLE_ENTITY_KIND_VALUES } from '@closure/shared-contracts/renderer';
import type {
  EntityRenameDiagnosticDto,
  ForeshadowFooterReminderDto,
  ForeshadowKindDto,
  RenamableEntityKindDto,
} from '../../shared/api/cocreationKernel';
import type { TranslateVars } from '../../shared/i18n/useI18n';

export type Translator = (key: string, vars?: TranslateVars) => string;

export interface DiffSegment {
  readonly kind: 'same' | 'removed' | 'added';
  readonly text: string;
}

/**
 * Computes a clean prefix/middle/suffix diff view for `#1` AI draft vs author final text.
 * Deterministic and O(n) without external diff library overhead.
 */
export function computeHighlightDiff(
  beforeText: string,
  afterText: string,
): { readonly before: readonly DiffSegment[]; readonly after: readonly DiffSegment[] } {
  if (beforeText === afterText) {
    return {
      before: [{ kind: 'same', text: beforeText }],
      after: [{ kind: 'same', text: afterText }],
    };
  }

  let prefix = 0;
  const minLen = Math.min(beforeText.length, afterText.length);
  while (prefix < minLen && beforeText[prefix] === afterText[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    beforeText[beforeText.length - 1 - suffix] === afterText[afterText.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const head = beforeText.slice(0, prefix);
  const tail = suffix > 0 ? beforeText.slice(beforeText.length - suffix) : '';
  const removedMid = beforeText.slice(prefix, beforeText.length - suffix);
  const addedMid = afterText.slice(prefix, afterText.length - suffix);

  const before: DiffSegment[] = [];
  if (head) before.push({ kind: 'same', text: head });
  if (removedMid) before.push({ kind: 'removed', text: removedMid });
  if (tail) before.push({ kind: 'same', text: tail });

  const after: DiffSegment[] = [];
  if (head) after.push({ kind: 'same', text: head });
  if (addedMid) after.push({ kind: 'added', text: addedMid });
  if (tail) after.push({ kind: 'same', text: tail });

  return { before, after };
}

/**
 * Formats a `#1` style trait cue: recognizes known engine trait codes/keys and maps
 * them through `t('cocreation.style.trait.*')`, falling back to the raw string for
 * custom or legacy persisted descriptions.
 */
const STYLE_TRAIT_KEY_BY_SIGNAL: Readonly<Record<string, string>> = {
  'style.trait.tighter_prose': 'cocreation.style.trait.tighterProse',
  'style.trait.expanded_detail': 'cocreation.style.trait.expandedDetail',
  'style.trait.crisp_sentences': 'cocreation.style.trait.crispSentences',
  'style.trait.flowing_sentences': 'cocreation.style.trait.flowingSentences',
  'style.trait.more_dialogue': 'cocreation.style.trait.moreDialogue',
  'style.trait.restrained_narration': 'cocreation.style.trait.restrainedNarration',
  'style.trait.reduced_ai_slop': 'cocreation.style.trait.reducedAiSlop',
};

export function localizeStyleTrait(rawTrait: string, t: Translator): string {
  const mappedKey = STYLE_TRAIT_KEY_BY_SIGNAL[rawTrait];
  if (mappedKey) return t(mappedKey);
  return rawTrait;
}

/**
 * Formats a `#7` entity rename diagnostic (`blockerDetails` / `warningDetails`) into
 * localized copy via `cocreation.rename.diag.*` keys, preserving all interpolation params.
 */
const RENAME_DIAG_KEY_MAP: Readonly<Record<string, string>> = {
  'entity_rename.blocker.showcase_sandbox_readonly': 'cocreation.rename.diag.sandboxReadonly',
  'entity_rename.blocker.empty_name': 'cocreation.rename.diag.emptyName',
  'entity_rename.blocker.same_name': 'cocreation.rename.diag.sameName',
  'entity_rename.blocker.locked_card_protected': 'cocreation.rename.diag.lockedCard',
  'entity_rename.blocker.locked_graph_node': 'cocreation.rename.diag.lockedGraphNode',
  'entity_rename.blocker.old_name_collision': 'cocreation.rename.diag.oldNameCollision',
  'entity_rename.blocker.new_name_collision': 'cocreation.rename.diag.newNameCollision',
  'entity_rename.warning.manual_review_items': 'cocreation.rename.diag.manualReviewItems',
  'entity_rename.warning.snapshots_keep_historical_name':
    'cocreation.rename.diag.snapshotsKeepHistory',
  'entity_rename.manual_review.sibling_card_mention': 'cocreation.rename.diag.siblingCardMention',
};

export function localizeRenameDiagnostic(
  diag: EntityRenameDiagnosticDto | string,
  t: Translator,
): string {
  const code = typeof diag === 'string' ? diag : diag.code;
  const params = typeof diag === 'string' ? undefined : diag.params;
  const key = RENAME_DIAG_KEY_MAP[code];
  if (key) return t(key, params as TranslateVars | undefined);
  return code;
}

const VALID_RENAME_KINDS = new Set<RenamableEntityKindDto>(RENAMABLE_ENTITY_KIND_VALUES);

export function toRenamableEntityKind(
  rawType: string | undefined,
): RenamableEntityKindDto | undefined {
  if (!rawType) return undefined;
  const lower = rawType.toLowerCase();
  if (lower === 'faction') return 'organization';
  if (lower === 'item' || lower === 'artifact') return 'prop';
  if (lower === 'world' || lower === 'worldview') return 'lore';
  return VALID_RENAME_KINDS.has(lower as RenamableEntityKindDto)
    ? (lower as RenamableEntityKindDto)
    : undefined;
}

/**
 * Extended reminder DTO shape including optional structured i18n fields emitted by
 * `foreshadowLedgerService.projectFooterForeshadowReminder`.
 */
export type StructuredForeshadowReminder = ForeshadowFooterReminderDto & {
  readonly messageKey?: string | null;
  readonly messageParams?: Readonly<{
    overdueCount?: number;
    dueSoonCount?: number;
    activeInfoGapCount?: number;
    topItemTitle?: string | null;
    topItemKind?: ForeshadowKindDto | null;
    holderCharacter?: string | null;
  }>;
};

export function formatForeshadowFooterText(
  reminder: StructuredForeshadowReminder,
  t: Translator,
): string {
  const overdue = reminder.messageParams?.overdueCount ?? reminder.overdueCount ?? 0;
  const dueSoon = reminder.messageParams?.dueSoonCount ?? reminder.dueSoonCount ?? 0;
  const infoGaps = reminder.messageParams?.activeInfoGapCount ?? reminder.activeInfoGapCount ?? 0;
  const topTitle = reminder.messageParams?.topItemTitle ?? reminder.topItemTitle;
  const topKind = reminder.messageParams?.topItemKind ?? reminder.topItemKind;
  const holder = reminder.messageParams?.holderCharacter ?? null;

  if (overdue === 0 && dueSoon === 0 && infoGaps === 0 && !topTitle) {
    return t('cocreation.foreshadow.footer.clear');
  }

  const parts: string[] = [];
  if (overdue > 0) {
    parts.push(t('cocreation.foreshadow.footer.overduePart', { count: overdue }));
  }
  if (dueSoon > 0) {
    parts.push(t('cocreation.foreshadow.footer.dueSoonPart', { count: dueSoon }));
  }
  if (infoGaps > 0) {
    parts.push(t('cocreation.foreshadow.footer.infoGapPart', { count: infoGaps }));
  }

  const summary = parts.join(' · ');
  if (topTitle) {
    const kindLabel = topKind ? t(`cocreation.foreshadow.kind.${topKind}`) : '';
    if (holder) {
      return t('cocreation.foreshadow.footer.withTopAndHolder', {
        summary: summary || kindLabel,
        title: topTitle,
        holder,
      });
    }
    return t('cocreation.foreshadow.footer.withTop', {
      summary: summary || kindLabel,
      title: topTitle,
    });
  }
  return summary || t('cocreation.foreshadow.footer.clear');
}

export interface ParsedRetrospectivePayload {
  readonly volumeTitle: string;
  readonly unresolvedForeshadows: ReadonlyArray<{
    readonly itemId: string;
    readonly title: string;
    readonly kind: string;
    readonly status: string;
    readonly plantedChapterOrder: number;
    readonly deadlineChapterOrder: number | null;
    readonly holderCharacter: string | null;
  }>;
  readonly unresolvedInfoGaps: ReadonlyArray<{
    readonly itemId: string;
    readonly title: string;
    readonly holderCharacter: string | null;
    readonly secretFromCharacters: readonly string[];
  }>;
  readonly characterGrowth: ReadonlyArray<{
    readonly subjectKey: string;
    readonly subjectName: string;
    readonly predicate: string;
    readonly fromValue: string | null;
    readonly toValue: string;
    readonly chapterId: string | null;
  }>;
  readonly promiseFulfillment: {
    readonly total: number;
    readonly resolved: number;
    readonly open: number;
    readonly overdue: number;
    readonly abandoned: number;
    readonly fulfillmentRate: number;
  };
  readonly pacing: {
    readonly chapterCount: number;
    readonly totalWordCount: number;
    readonly avgWordCountPerChapter: number;
    readonly minWordCount: number;
    readonly maxWordCount: number;
    readonly unresolvedThreadCount: number;
    readonly pacingCode: string;
    readonly pacingParams: Readonly<Record<string, number>>;
  };
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asNum(val: unknown, fallback = 0): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

export function parseRetrospectivePayload(
  raw: Record<string, unknown> | undefined | null,
): ParsedRetrospectivePayload {
  const obj = asObj(raw) ?? {};
  const pf = asObj(obj.promiseFulfillment) ?? {};
  const pacing = asObj(obj.pacing) ?? {};
  const rawParams = asObj(pacing.pacingParams) ?? {};
  const pacingParams: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawParams)) {
    if (typeof v === 'number' && Number.isFinite(v)) pacingParams[k] = v;
  }

  const rawForeshadows = Array.isArray(obj.unresolvedForeshadows) ? obj.unresolvedForeshadows : [];
  const rawInfoGaps = Array.isArray(obj.unresolvedInfoGaps) ? obj.unresolvedInfoGaps : [];
  const rawGrowth = Array.isArray(obj.characterGrowth) ? obj.characterGrowth : [];

  return {
    volumeTitle: typeof obj.volumeTitle === 'string' ? obj.volumeTitle : '',
    unresolvedForeshadows: rawForeshadows
      .map(asObj)
      .filter((x): x is Record<string, unknown> => Boolean(x))
      .map((item) => ({
        itemId: String(item.itemId ?? ''),
        title: String(item.title ?? ''),
        kind: String(item.kind ?? 'foreshadow'),
        status: String(item.status ?? 'planted'),
        plantedChapterOrder: asNum(item.plantedChapterOrder, 1),
        deadlineChapterOrder:
          typeof item.deadlineChapterOrder === 'number' ? item.deadlineChapterOrder : null,
        holderCharacter: typeof item.holderCharacter === 'string' ? item.holderCharacter : null,
      })),
    unresolvedInfoGaps: rawInfoGaps
      .map(asObj)
      .filter((x): x is Record<string, unknown> => Boolean(x))
      .map((item) => ({
        itemId: String(item.itemId ?? ''),
        title: String(item.title ?? ''),
        holderCharacter: typeof item.holderCharacter === 'string' ? item.holderCharacter : null,
        secretFromCharacters: Array.isArray(item.secretFromCharacters)
          ? item.secretFromCharacters.filter((s): s is string => typeof s === 'string')
          : [],
      })),
    characterGrowth: rawGrowth
      .map(asObj)
      .filter((x): x is Record<string, unknown> => Boolean(x))
      .map((item) => ({
        subjectKey: String(item.subjectKey ?? ''),
        subjectName: String(item.subjectName ?? ''),
        predicate: String(item.predicate ?? ''),
        fromValue: typeof item.fromValue === 'string' ? item.fromValue : null,
        toValue: String(item.toValue ?? ''),
        chapterId: typeof item.chapterId === 'string' ? item.chapterId : null,
      })),
    promiseFulfillment: {
      total: asNum(pf.total, 0),
      resolved: asNum(pf.resolved, 0),
      open: asNum(pf.open, 0),
      overdue: asNum(pf.overdue, 0),
      abandoned: asNum(pf.abandoned, 0),
      fulfillmentRate: asNum(pf.fulfillmentRate, 0),
    },
    pacing: {
      chapterCount: asNum(pacing.chapterCount, 0),
      totalWordCount: asNum(pacing.totalWordCount, 0),
      avgWordCountPerChapter: asNum(pacing.avgWordCountPerChapter, 0),
      minWordCount: asNum(pacing.minWordCount, 0),
      maxWordCount: asNum(pacing.maxWordCount, 0),
      unresolvedThreadCount: asNum(pacing.unresolvedThreadCount, 0),
      pacingCode:
        typeof pacing.pacingCode === 'string'
          ? pacing.pacingCode
          : 'volume.retrospective.pacing.empty',
      pacingParams,
    },
  };
}

export function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

/**
 * Localizes backend IPC/middleware error codes so raw English technical tokens
 * (`permission-denied`, `deny-showcase-write`, `deny-showcase-billing`, etc.)
 * never leak to the author UI.
 */
export function localizeCocreationError(
  err: unknown,
  t: Translator,
  fallbackKey = 'cocreation.common.actionFailed',
): string {
  const raw = extractErrorMessage(err, '');
  if (!raw) return t(fallbackKey);
  const lower = raw.toLowerCase();
  if (lower.includes('deny-showcase-billing')) {
    return t('cocreation.errors.showcaseBillingDenied');
  }
  if (
    lower.includes('deny-showcase-write') ||
    lower.includes('sandbox-readonly') ||
    lower.includes('showcase_sandbox_readonly')
  ) {
    return t('cocreation.errors.showcaseWriteDenied');
  }
  if (
    lower.includes('permission-denied') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthorized-mode')
  ) {
    return t('cocreation.errors.permissionDenied');
  }
  if (lower.includes('rating-track-blocked')) {
    return t('cocreation.errors.ratingTrackBlocked');
  }
  if (lower.includes('invalid-target-path')) {
    return t('cocreation.errors.drawTargetRequired');
  }
  if (
    lower.includes('is unavailable') ||
    (err instanceof Error && err.name === 'CocreationKernelUnavailableError')
  ) {
    return t('cocreation.errors.bridgeUnavailable');
  }
  return raw;
}

const ENTITY_KIND_ENUM_MAP: Readonly<Record<string, string>> = {
  character: 'cocreation.enums.entityKind.character',
  location: 'cocreation.enums.entityKind.location',
  prop: 'cocreation.enums.entityKind.prop',
  organization: 'cocreation.enums.entityKind.organization',
  lore: 'cocreation.enums.entityKind.lore',
  rule: 'cocreation.enums.entityKind.rule',
  codex: 'cocreation.enums.entityKind.codex',
};

export function localizeEntityKind(kind: string | undefined | null, t: Translator): string {
  if (!kind) return t('cocreation.enums.entityKind.unknown');
  const key = ENTITY_KIND_ENUM_MAP[kind.trim().toLowerCase()];
  return key ? t(key) : t('cocreation.enums.entityKind.unknown');
}

const TARGET_KIND_ENUM_MAP: Readonly<Record<string, string>> = {
  project_yaml: 'cocreation.enums.targetKind.projectYaml',
  chapter_md: 'cocreation.enums.targetKind.chapterMd',
  setting_md: 'cocreation.enums.targetKind.settingMd',
  chapter: 'cocreation.enums.targetKind.chapter',
  memory: 'cocreation.enums.targetKind.memory',
  other: 'cocreation.enums.targetKind.other',
};

export function localizeTargetKind(targetKind: string | undefined | null, t: Translator): string {
  if (!targetKind) return t('cocreation.enums.targetKind.other');
  const key = TARGET_KIND_ENUM_MAP[targetKind.trim().toLowerCase()];
  return key ? t(key) : t('cocreation.enums.targetKind.other');
}

const PRUNE_REASON_ENUM_MAP: Readonly<Record<string, string>> = {
  budget: 'cocreation.enums.pruneReason.budget',
  token_budget: 'cocreation.enums.pruneReason.budget',
  'token-budget': 'cocreation.enums.pruneReason.budget',
  budget_exceeded: 'cocreation.enums.pruneReason.budget',
  horizon: 'cocreation.enums.pruneReason.horizon',
  chapter_horizon: 'cocreation.enums.pruneReason.horizon',
  rating_track: 'cocreation.enums.pruneReason.ratingTrack',
  'rating-track': 'cocreation.enums.pruneReason.ratingTrack',
  duplicate: 'cocreation.enums.pruneReason.duplicate',
  dedup: 'cocreation.enums.pruneReason.duplicate',
  covered: 'cocreation.enums.pruneReason.covered',
  already_covered: 'cocreation.enums.pruneReason.covered',
  stale: 'cocreation.enums.pruneReason.stale',
  compacted: 'cocreation.enums.pruneReason.compacted',
  compaction: 'cocreation.enums.pruneReason.compacted',
};

export function localizePruneReason(reason: string | undefined | null, t: Translator): string {
  if (!reason) return t('cocreation.enums.pruneReason.other');
  const normalized = reason.trim().toLowerCase();
  const key = PRUNE_REASON_ENUM_MAP[normalized];
  return key ? t(key) : t('cocreation.enums.pruneReason.other');
}

export function resolveChapterContentFile(
  chapter:
    | { readonly sections?: ReadonlyArray<{ readonly contentFile?: string | null }> }
    | undefined
    | null,
): string | undefined {
  const file = chapter?.sections?.find(
    (s) => typeof s.contentFile === 'string' && s.contentFile.trim().length > 0,
  )?.contentFile;
  return file ? file.trim().replace(/\\/g, '/') : undefined;
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}
