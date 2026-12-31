import {
  isAdultOnlyAssetCard,
  readContextChoiceSchema,
  type AssetCard,
  type NativeReadContextQuestionInput,
  type ReadContextChoice,
} from '@closure/shared-contracts';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readNativeProjectDocumentCached } from '@closure/storage-engine/fs/nativeProjectDocumentCache';
import { readQualifiedReadContextFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { resolveSessionTrackScope } from '../../../../ipc/dualTrackShellHelpers';
import { nativeSourceHash } from '../../nativeOperationTool';

export interface LoadProjectCharacterCardDirectoryOptions {
  readonly sessionId?: string | null;
  readonly targetEpisodeId?: string | null;
  readonly targetChapterId?: string | null;
}

export interface ReadContextCharacterCardInfo {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly subjectIds: readonly string[];
}

export type CharacterCardAliasResolution =
  | { readonly status: 'resolved'; readonly cardId: string; readonly exact: boolean }
  | { readonly status: 'ambiguous'; readonly candidates: readonly string[] }
  | { readonly status: 'not-found' };

const MAX_HINT_CARDS = 24;

export function stripCharacterPrefixSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^(?:character|char)[:_-]+/, '')
    .replace(/[_:\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeLabel(raw: string): string {
  return raw.trim().toLowerCase();
}

function matchSingleOrAmbiguous(
  matchedIds: readonly string[],
): CharacterCardAliasResolution | null {
  const unique = [...new Set(matchedIds)];
  if (unique.length === 0) return null;
  if (unique.length === 1) return { status: 'resolved', cardId: unique[0]!, exact: false };
  return { status: 'ambiguous', candidates: unique };
}

/**
 * Deterministic, fail-closed unique character card alias resolver.
 * Resolves `rawSubjectId` to a real `card.id` ONLY when a single unambiguous card matches.
 * 0 matches or >=2 matches always fail closed.
 */
export function resolveUniqueCharacterCardId(
  rawSubjectId: string,
  cards: readonly ReadContextCharacterCardInfo[],
): CharacterCardAliasResolution {
  const raw = rawSubjectId.trim();
  if (!raw || cards.length === 0) return { status: 'not-found' };

  // Tier 0: Exact card ID match.
  const exact = cards.find((card) => card.id === raw);
  if (exact) return { status: 'resolved', cardId: exact.id, exact: true };

  // Tier 1: Exact registered world subjectId bridge (case-sensitive, then case-insensitive).
  const exactSubject = matchSingleOrAmbiguous(
    cards.filter((card) => card.subjectIds.includes(raw)).map((card) => card.id),
  );
  if (exactSubject) return exactSubject;

  const rawLower = normalizeLabel(raw);
  const ciSubject = matchSingleOrAmbiguous(
    cards
      .filter((card) => card.subjectIds.some((sid) => normalizeLabel(sid) === rawLower))
      .map((card) => card.id),
  );
  if (ciSubject) return ciSubject;

  // Tier 2a: Exact stripped slug match against card.id (e.g. `character:mila` <-> `char-mila`).
  const rawSlug = stripCharacterPrefixSlug(raw);
  if (rawSlug.length > 0) {
    const slugIdMatch = matchSingleOrAmbiguous(
      cards.filter((card) => stripCharacterPrefixSlug(card.id) === rawSlug).map((card) => card.id),
    );
    if (slugIdMatch) return slugIdMatch;
  }

  // Tier 2b: Exact match against character name or alias (trimmed lowercase or stripped slug).
  const nameOrAliasMatch = matchSingleOrAmbiguous(
    cards
      .filter((card) => {
        const labels = [card.name, ...card.aliases].filter(Boolean);
        return labels.some((label) => {
          const norm = normalizeLabel(label);
          if (norm === rawLower || (rawSlug.length > 0 && norm === rawSlug)) return true;
          const labelSlug = stripCharacterPrefixSlug(label);
          return rawSlug.length > 0 && labelSlug.length > 0 && labelSlug === rawSlug;
        });
      })
      .map((card) => card.id),
  );
  if (nameOrAliasMatch) return nameOrAliasMatch;

  // Tier 3: Unique dash-delimited slug prefix/suffix match (e.g. `character:mila-koval` <-> `char-mila`).
  if (rawSlug.length >= 2) {
    const prefixMatch = matchSingleOrAmbiguous(
      cards
        .filter((card) => {
          const cardSlug = stripCharacterPrefixSlug(card.id);
          if (cardSlug.length < 2) return false;
          return rawSlug.startsWith(`${cardSlug}-`) || cardSlug.startsWith(`${rawSlug}-`);
        })
        .map((card) => card.id),
    );
    if (prefixMatch) return prefixMatch;
  }

  return { status: 'not-found' };
}

export function formatAvailableCharacterCardsHint(
  cards: readonly ReadContextCharacterCardInfo[],
): string {
  if (cards.length === 0) return '[]';
  const items = cards
    .slice(0, MAX_HINT_CARDS)
    .map((card) => (card.name ? `${card.id}(${card.name})` : card.id));
  const suffix =
    cards.length > MAX_HINT_CARDS ? `, ... (+${cards.length - MAX_HINT_CARDS} more)` : '';
  return `[${items.join(', ')}${suffix}]`;
}

export function buildCharacterDisplayNameMap(
  cards: readonly ReadContextCharacterCardInfo[],
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const card of cards) {
    const label = card.name.trim();
    if (!label) continue;
    names[card.id] = label;
    for (const subjectId of card.subjectIds) {
      if (subjectId && !(subjectId in names)) names[subjectId] = label;
    }
  }
  return names;
}

export function loadProjectCharacterCardDirectory(
  projectPath: string,
  options?: LoadProjectCharacterCardDirectoryOptions,
): ReadContextCharacterCardInfo[] {
  try {
    const read = readNativeProjectDocumentCached(projectPath, { requireSafePath: true });
    const rawCards = Array.isArray(read.doc.asset_cards) ? read.doc.asset_cards : [];
    const sessionInfo = options?.sessionId
      ? resolveSessionTrackScope(projectPath, options.sessionId)
      : {};
    const targetChapterId = options?.targetChapterId?.trim() || sessionInfo.boundChapterId;
    const targetEpisodeId = options?.targetEpisodeId?.trim() || undefined;
    const allowAdult = resolveProjectEffectiveRatingTrack(projectPath, {
      ...(sessionInfo.trackScope ? { sessionTrackScope: sessionInfo.trackScope } : {}),
      ...(targetChapterId ? { targetChapterId } : {}),
      ...(targetEpisodeId ? { targetEpisodeId } : {}),
    }).allowAdult;
    const facts = readQualifiedReadContextFacts(projectPath);
    const subjectMap = new Map<string, string[]>();
    for (const item of facts?.characterSubjects ?? []) {
      const list = subjectMap.get(item.cardId) ?? [];
      list.push(item.subjectId);
      subjectMap.set(item.cardId, list);
    }
    const result: ReadContextCharacterCardInfo[] = [];
    for (const entry of rawCards) {
      if (!isPlainObject(entry) || entry.type !== 'character') continue;
      if (typeof entry.id !== 'string' || !entry.id.trim()) continue;
      if (!allowAdult && isAdultOnlyAssetCard(entry as unknown as AssetCard)) continue;
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      const aliases = Array.isArray(entry.aliases)
        ? entry.aliases
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
        : [];
      result.push({
        id: entry.id,
        name,
        aliases,
        subjectIds: subjectMap.get(entry.id) ?? [],
      });
    }
    return result;
  } catch {
    return [];
  }
}

function extractSingleTargetEpisodeId(input: NativeReadContextQuestionInput): string | undefined {
  if (!Array.isArray(input.choices) || input.choices.length === 0) return undefined;
  const epIds = new Set<string>();
  for (const choice of input.choices) {
    if (isPlainObject(choice) && typeof choice.episodeId === 'string' && choice.episodeId.trim()) {
      epIds.add(choice.episodeId.trim());
    }
  }
  return epIds.size === 1 ? [...epIds][0] : undefined;
}

export function loadCharacterCardDirectoryForQuestionInput(
  projectPath: string,
  input: NativeReadContextQuestionInput,
): ReadContextCharacterCardInfo[] {
  return loadProjectCharacterCardDirectory(projectPath, {
    sessionId: input.operation?.sessionId,
    targetEpisodeId: extractSingleTargetEpisodeId(input),
  });
}

function normalizeChoiceCharacterId(
  choice: ReadContextChoice,
  cards: readonly ReadContextCharacterCardInfo[],
): { choice: ReadContextChoice; changed: boolean } {
  if (
    choice.selection.pov !== 'character' ||
    typeof choice.selection.characterSubjectId !== 'string'
  ) {
    return { choice, changed: false };
  }
  const rawId = choice.selection.characterSubjectId;
  const resolved = resolveUniqueCharacterCardId(rawId, cards);
  if (resolved.status === 'resolved') {
    if (resolved.exact) return { choice, changed: false };
    return {
      choice: {
        ...choice,
        selection: { ...choice.selection, characterSubjectId: resolved.cardId },
      },
      changed: true,
    };
  }
  const hint = formatAvailableCharacterCardsHint(cards);
  if (resolved.status === 'ambiguous') {
    throw new Error(
      `read-context-character-subject-unstable: characterSubjectId "${rawId}" is ambiguous (matched [${resolved.candidates.join(', ')}]); available character cards: ${hint}`,
    );
  }
  throw new Error(
    `read-context-character-subject-unstable: characterSubjectId "${rawId}" does not match any existing character card id; available character cards: ${hint}`,
  );
}

export function normalizeReadContextQuestionInput(
  input: NativeReadContextQuestionInput,
  cards: readonly ReadContextCharacterCardInfo[],
): NativeReadContextQuestionInput {
  const toolName = input.toolOccurrence.toolName;
  if (
    !['ask_author', 'workbench_request_execution'].includes(toolName) ||
    !Array.isArray(input.choices) ||
    input.choices.length < 1 ||
    input.choices.length > 5 ||
    !isPlainObject(input.params)
  ) {
    return input;
  }
  const rawOriginalChoices =
    toolName === 'ask_author' ? input.params.readContextChoices : [input.params.readContextChoice];
  if (!Array.isArray(rawOriginalChoices)) return input;
  const parsedInputChoices = input.choices.map((c) => readContextChoiceSchema.safeParse(c));
  const parsedOriginalChoices = rawOriginalChoices.map((c) => readContextChoiceSchema.safeParse(c));
  if (parsedInputChoices.some((r) => !r.success) || parsedOriginalChoices.some((r) => !r.success)) {
    return input;
  }
  const validChoices = parsedInputChoices.map(
    (r) => (r as { success: true; data: ReadContextChoice }).data,
  );
  const validOriginal = parsedOriginalChoices.map(
    (r) => (r as { success: true; data: ReadContextChoice }).data,
  );
  // Preserve operand-mismatch refusal when caller choices and params disagree before alias resolution.
  if (nativeSourceHash(validOriginal) !== nativeSourceHash(validChoices)) return input;

  let anyChanged = false;
  const nextChoices = validChoices.map((choice) => {
    const res = normalizeChoiceCharacterId(choice, cards);
    if (res.changed) anyChanged = true;
    return res.choice;
  });
  if (!anyChanged) return input;

  const nextParams = structuredClone(input.params) as Record<string, unknown>;
  if (toolName === 'ask_author') {
    const paramChoices = nextParams.readContextChoices as Record<string, unknown>[];
    for (let i = 0; i < nextChoices.length; i++) {
      const target = paramChoices[i];
      if (isPlainObject(target) && isPlainObject(target.selection)) {
        const normalizedId = nextChoices[i]!.selection.characterSubjectId;
        if (normalizedId !== undefined) {
          target.selection = { ...target.selection, characterSubjectId: normalizedId };
        }
      }
    }
  } else if (isPlainObject(nextParams.readContextChoice)) {
    const target = nextParams.readContextChoice;
    if (isPlainObject(target.selection)) {
      const normalizedId = nextChoices[0]!.selection.characterSubjectId;
      if (normalizedId !== undefined) {
        target.selection = { ...target.selection, characterSubjectId: normalizedId };
      }
    }
  }
  return { ...input, choices: nextChoices, params: nextParams };
}

function tryNormalizeRawToolParams(
  rawArgs: Record<string, unknown>,
  toolName: string,
  cards: readonly ReadContextCharacterCardInfo[],
): Record<string, unknown> | undefined {
  const next = structuredClone(rawArgs);
  const normalizeEntry = (entry: unknown): boolean => {
    if (!isPlainObject(entry) || !isPlainObject(entry.selection)) return true;
    if (
      entry.selection.pov !== 'character' ||
      typeof entry.selection.characterSubjectId !== 'string'
    ) {
      return true;
    }
    const resolved = resolveUniqueCharacterCardId(entry.selection.characterSubjectId, cards);
    if (resolved.status !== 'resolved') return false;
    if (!resolved.exact) {
      entry.selection = { ...entry.selection, characterSubjectId: resolved.cardId };
    }
    return true;
  };
  if (toolName === 'ask_author') {
    if (!Array.isArray(next.readContextChoices)) return undefined;
    for (const item of next.readContextChoices) {
      if (!normalizeEntry(item)) return undefined;
    }
    return next;
  }
  if (toolName === 'workbench_request_execution') {
    if (!normalizeEntry(next.readContextChoice)) return undefined;
    return next;
  }
  return undefined;
}

/**
 * Computes the expected `nativeAuthorParamsHash` for `capture(tx, input)`.
 * When `input.params` differs from the committed SQLite toolCall arguments ONLY by
 * deterministic character card alias normalization, returns the committed raw hash so
 * native producer verification succeeds without weakening tamper detection.
 */
export function resolveNormalizedCaptureParamsHash(
  tx: BetterSqliteTransactionContext,
  chapterRecord: (
    tx: BetterSqliteTransactionContext,
    table: 'entries' | 'tasks',
    id: number,
  ) => unknown,
  input: NativeReadContextQuestionInput,
  projectPath: string,
): string {
  const directHash = nativeSourceHash(input.params);
  const occurrence = input.toolOccurrence;
  if (!occurrence?.sourceMessageId.startsWith('pi@')) return directHash;
  const entryId = Number(occurrence.sourceMessageId.slice(3));
  if (!Number.isSafeInteger(entryId) || entryId <= 0) return directHash;
  const assistant = chapterRecord(tx, 'entries', entryId);
  const message =
    isPlainObject(assistant) && Array.isArray(assistant.model) ? assistant.model[0] : undefined;
  const calls =
    isPlainObject(message) && Array.isArray(message.content)
      ? message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall')
      : [];
  const toolCall = calls[occurrence.callIndex];
  if (
    !isPlainObject(toolCall) ||
    toolCall.id !== occurrence.callId ||
    toolCall.name !== occurrence.toolName ||
    !isPlainObject(toolCall.arguments)
  ) {
    return directHash;
  }
  const rawHash = nativeSourceHash(toolCall.arguments);
  if (rawHash === directHash) return directHash;
  const cards = loadCharacterCardDirectoryForQuestionInput(projectPath, input);
  const normalizedRaw = tryNormalizeRawToolParams(toolCall.arguments, occurrence.toolName, cards);
  if (normalizedRaw && nativeSourceHash(normalizedRaw) === directHash) {
    return rawHash;
  }
  return directHash;
}
