import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { truncateUtf8HeadTail, utf8ByteLength } from '@closure/shared-contracts';
import { getModelDir } from '@closure/shell-core/config/configPathsAndSecrets';
import { readVaultFileSync } from '@closure/shell-core/security/strictSecretVault';
import {
  buildDeconStaticPrefixPrompt,
  estimateDeconMessagesTokens,
  isDeconContextRejection,
  runAdaptiveDeconRequests,
} from './adaptiveDeconSplit';
import type { DeconGenerateSlot } from './deconLlmCore';

/** Antigravity ACP safe UTF-8 byte ceiling per P4 arc chunk or P5 book chunk. */
export const DECON_ACP_CHUNK_MAX_UTF8_BYTES = 140_000;

/** Multi-round batch merge threshold for P5 `synthUser` combined drafts (UTF-8 bytes, ACP only). */
export const DECON_ACP_P5_SYNTH_MAX_UTF8_BYTES = 135_000;

const P5_SYNTH_MAX_MERGE_ROUNDS = 6;
const P5_SYNTH_MIN_DRAFTS_BUDGET_BYTES = 8_000;

function parseYamlRecordSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = yaml.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function readAssignedSlotKeyId(
  taskModelsDoc: Record<string, unknown>,
  slot: DeconGenerateSlot,
): string | undefined {
  const flatKey = taskModelsDoc[`${slot}.keyId`];
  if (typeof flatKey === 'string' && flatKey.trim().length > 0) return flatKey.trim();
  const nestedSlot = taskModelsDoc[slot];
  if (nestedSlot && typeof nestedSlot === 'object' && !Array.isArray(nestedSlot)) {
    const nestedKey = (nestedSlot as Record<string, unknown>).keyId;
    if (typeof nestedKey === 'string' && nestedKey.trim().length > 0) return nestedKey.trim();
  }
  return undefined;
}

interface ParsedDeconKeyMeta {
  id: string;
  protocol: string;
  isDecision: boolean;
  hasEnabledTextModel: boolean;
}

function parseKeyMeta(
  rawDoc: Record<string, unknown>,
  fallbackId: string,
): ParsedDeconKeyMeta | null {
  const id =
    typeof rawDoc.id === 'string' && rawDoc.id.trim().length > 0 ? rawDoc.id.trim() : fallbackId;
  const protocol = typeof rawDoc.protocol === 'string' ? rawDoc.protocol.trim() : '';
  if (!id || !protocol) return null;

  const isDecision = Boolean(rawDoc.decision);
  let hasEnabledTextModel = false;

  if (Array.isArray(rawDoc.models)) {
    for (const item of rawDoc.models) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.enabled !== false && rec.capability !== 'decision') {
        hasEnabledTextModel = true;
        break;
      }
    }
  } else {
    for (let i = 0; ; i += 1) {
      const modelId = rawDoc[`models.${i}.id`];
      if (typeof modelId !== 'string' || !modelId.trim()) break;
      const enabledRaw = rawDoc[`models.${i}.enabled`];
      const capability = rawDoc[`models.${i}.capability`];
      const isEnabled = enabledRaw !== false && enabledRaw !== 'false';
      if (isEnabled && capability !== 'decision') {
        hasEnabledTextModel = true;
        break;
      }
    }
  }

  return { id, protocol, isDecision, hasEnabledTextModel };
}

/**
 * Detect whether a decon task slot resolves to a built-in Antigravity ACP key using Closure's
 * real `getModelDir()`, `readVaultFileSync` (StrictSecretVault), and YAML parser (supporting both
 * flat dotted keys and nested YAML, inline comments, `key_001` IDs, and `decision`-key exclusion).
 */
export function isDeconSlotAntigravityAcp(
  slot: DeconGenerateSlot,
  override?: boolean,
  modelDirOverride?: string,
): boolean {
  if (typeof override === 'boolean') return override;
  try {
    const modelDir = modelDirOverride ?? getModelDir();
    const keysDir = path.join(modelDir, 'keys');
    if (!existsSync(keysDir)) return false;

    const taskModelsPath = path.join(modelDir, 'task-models.yaml');
    let assignedKeyId: string | undefined;
    if (existsSync(taskModelsPath)) {
      const rawTaskModels = readFileSync(taskModelsPath, 'utf8');
      const parsedTaskModels = parseYamlRecordSafe(rawTaskModels);
      if (parsedTaskModels) {
        assignedKeyId = readAssignedSlotKeyId(parsedTaskModels, slot);
      }
    }

    const keyFiles = readdirSync(keysDir)
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .sort((a, b) => a.localeCompare(b));

    let firstAutoKey: ParsedDeconKeyMeta | undefined;
    for (const file of keyFiles) {
      const fileText = readVaultFileSync(path.join(keysDir, file));
      if (fileText === null) continue;
      const parsedKey = parseYamlRecordSafe(fileText);
      if (!parsedKey) continue;
      const meta = parseKeyMeta(parsedKey, file.replace(/\.ya?ml$/i, ''));
      if (!meta) continue;
      if (assignedKeyId && meta.id === assignedKeyId) {
        return !meta.isDecision && meta.protocol === 'antigravity-cli';
      }
      if (!firstAutoKey && !meta.isDecision && meta.hasEnabledTextModel) {
        firstAutoKey = meta;
      }
    }
    if (assignedKeyId) return false;
    return firstAutoKey?.protocol === 'antigravity-cli';
  } catch {
    return false;
  }
}

/** Whether a failed `runDeconLlmCall` result should trigger adaptive sentence-boundary bisection. */
export function shouldTriggerDeconAdaptiveSplit(call: {
  ok: false;
  kind: string;
  note: string;
}): boolean {
  if (call.kind === 'length') return true;
  if (call.kind === 'error' && isDeconContextRejection({ message: call.note })) return true;
  return false;
}

/**
 * Deterministic contiguous UTF-8 byte bin-packing for P4 arc chapters or P5 book arcs.
 * Creates as many contiguous groups as required so every multi-item group stays `<= maxGroupBytes`.
 */
export function splitDeconArcGroupsByUtf8Bytes(
  itemBytes: readonly number[],
  maxGroupBytes = DECON_ACP_CHUNK_MAX_UTF8_BYTES,
): number[][] {
  const n = itemBytes.length;
  if (n === 0) return [];
  const limit = Math.max(1_024, maxGroupBytes);
  const groups: number[][] = [];
  let current: number[] = [];
  let acc = 0;

  for (let i = 0; i < n; i += 1) {
    const size = Math.max(0, itemBytes[i] ?? 0);
    if (current.length > 0 && acc + size > limit) {
      groups.push(current);
      current = [];
      acc = 0;
    }
    current.push(i);
    acc += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * Partition P5 group drafts into contiguous batches whose combined rendered UTF-8 bytes stay
 * `<= maxDraftsBytes`. Single drafts exceeding `maxDraftsBytes` are trimmed head+tail.
 */
export function batchDeconP5DraftsByUtf8Bytes(
  drafts: readonly string[],
  maxDraftsBytes: number,
): string[][] {
  if (drafts.length === 0) return [];
  const limit = Math.max(P5_SYNTH_MIN_DRAFTS_BUDGET_BYTES, maxDraftsBytes);
  const perDraftMargin = 64;
  const batches: string[][] = [];
  let current: string[] = [];
  let acc = 0;

  for (const rawDraft of drafts) {
    const draftBytes = utf8ByteLength(rawDraft) + perDraftMargin;
    const normalized =
      draftBytes > limit
        ? truncateUtf8HeadTail(
            rawDraft,
            Math.max(1_024, limit - perDraftMargin),
            '\n\n[分组草稿超单批字节帽已压缩中间段]\n\n',
            0.7,
            0.25,
          ).text
        : rawDraft;
    const normBytes = utf8ByteLength(normalized) + perDraftMargin;
    if (current.length > 0 && acc + normBytes > limit) {
      batches.push(current);
      current = [];
      acc = 0;
    }
    current.push(normalized);
    acc += normBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export type DeconP5SynthBatchOutcome =
  { ok: true; text: string } | { ok: false; kind: 'capped' | 'failed'; message: string };

/**
 * Multi-round batch reduction for P5 `synthUser` when `maxSynthBytes` is set (ACP mode, 135 KB UTF-8).
 * When `maxSynthBytes` is `undefined` (direct 1M HTTP), invokes final synthesis directly without reduction.
 * Deducts `systemPromptBytes` / `batchMergeSystemPromptBytes` so every request fits `<= maxSynthBytes`.
 */
export async function reduceDeconP5SynthDrafts<TOutcome extends DeconP5SynthBatchOutcome>(input: {
  drafts: readonly string[];
  maxSynthBytes?: number;
  systemPromptBytes?: number;
  batchMergeSystemPromptBytes?: number;
  buildSynthUser: (drafts: readonly string[]) => string;
  buildBatchMergeUser: (
    batchDrafts: readonly string[],
    round: number,
    batchIndex: number,
    batchCount: number,
  ) => string;
  invokeBatchMerge: (
    user: string,
    round: number,
    batchIndex: number,
    batchCount: number,
  ) => Promise<TOutcome>;
  invokeFinalSynth: (user: string) => Promise<TOutcome>;
}): Promise<TOutcome> {
  if (input.maxSynthBytes === undefined) {
    return input.invokeFinalSynth(input.buildSynthUser(input.drafts));
  }
  const maxSynthBytes = input.maxSynthBytes;
  const finalSysBytes = Math.max(0, input.systemPromptBytes ?? 0);
  const mergeSysBytes = Math.max(0, input.batchMergeSystemPromptBytes ?? finalSysBytes);
  const maxFinalUserBytes = Math.max(
    P5_SYNTH_MIN_DRAFTS_BUDGET_BYTES,
    maxSynthBytes - finalSysBytes,
  );
  const maxMergeUserBytes = Math.max(
    P5_SYNTH_MIN_DRAFTS_BUDGET_BYTES,
    maxSynthBytes - mergeSysBytes,
  );

  const clampFinalUser = (user: string): string =>
    utf8ByteLength(user) > maxFinalUserBytes
      ? truncateUtf8HeadTail(
          user,
          maxFinalUserBytes,
          '\n\n[最终汇总提示超限已裁剪中间段]\n\n',
          0.7,
          0.25,
        ).text
      : user;

  let working = [...input.drafts];
  for (let round = 1; round <= P5_SYNTH_MAX_MERGE_ROUNDS; round += 1) {
    const candidate = input.buildSynthUser(working);
    if (utf8ByteLength(candidate) <= maxFinalUserBytes) {
      return input.invokeFinalSynth(candidate);
    }

    const emptyMergeOverhead = utf8ByteLength(input.buildBatchMergeUser([], round, 1, 1));
    const emptySynthOverhead = utf8ByteLength(input.buildSynthUser([]));
    const batchDraftsBudget = Math.max(
      P5_SYNTH_MIN_DRAFTS_BUDGET_BYTES,
      Math.min(maxMergeUserBytes - emptyMergeOverhead, maxFinalUserBytes - emptySynthOverhead) -
        1_024,
    );

    if (working.length <= 1) {
      const single = working[0] ?? '';
      const trimmedSingle = truncateUtf8HeadTail(
        single,
        batchDraftsBudget,
        '\n\n[汇总草稿超单次字节上限已裁剪中间段]\n\n',
        0.7,
        0.25,
      ).text;
      return input.invokeFinalSynth(clampFinalUser(input.buildSynthUser([trimmedSingle])));
    }

    let batches = batchDeconP5DraftsByUtf8Bytes(working, batchDraftsBudget);
    if (batches.length >= working.length) {
      const perItemCap = Math.max(2_048, Math.floor((batchDraftsBudget - 256) / 2));
      const paired: string[][] = [];
      for (let i = 0; i < working.length; i += 2) {
        const pair = working
          .slice(i, i + 2)
          .map((d) =>
            utf8ByteLength(d) > perItemCap
              ? truncateUtf8HeadTail(d, perItemCap, '\n...[草稿分批压缩]...\n', 0.7, 0.25).text
              : d,
          );
        paired.push(pair);
      }
      batches = paired;
    }

    const nextRoundDrafts: string[] = [];
    for (let bi = 0; bi < batches.length; bi += 1) {
      const batch = batches[bi]!;
      if (batch.length === 1) {
        nextRoundDrafts.push(batch[0]!);
        continue;
      }
      const mergeUser = input.buildBatchMergeUser(batch, round, bi + 1, batches.length);
      const boundedMergeUser =
        utf8ByteLength(mergeUser) > maxMergeUserBytes
          ? truncateUtf8HeadTail(
              mergeUser,
              maxMergeUserBytes,
              '\n\n[分批归并提示超限已裁剪]\n\n',
              0.7,
              0.25,
            ).text
          : mergeUser;
      const merged = await input.invokeBatchMerge(boundedMergeUser, round, bi + 1, batches.length);
      if (!merged.ok) return merged;
      nextRoundDrafts.push(merged.text);
    }
    working = nextRoundDrafts;
  }

  return input.invokeFinalSynth(clampFinalUser(input.buildSynthUser(working)));
}

/**
 * Execute P5 grouped drafts with reactive bisection on context/transfer rejection
 * (including single-item chapter-range splitting via `splitSingleItem`), then synthesize.
 */
export async function runDeconP5GroupedDraftsAndSynth<
  TItem,
  TOutcome extends DeconP5SynthBatchOutcome,
>(input: {
  initialGroups: readonly (readonly TItem[])[];
  splitSingleItem?: (item: TItem) => [TItem, TItem] | null;
  buildGroupUser: (groupItems: readonly TItem[], index1: number, total: number) => string;
  invokeGroup: (user: string, index1: number, total: number) => Promise<TOutcome>;
  buildSynthUser: (drafts: readonly string[]) => string;
  buildBatchMergeUser: (
    batchDrafts: readonly string[],
    round: number,
    batchIndex: number,
    batchCount: number,
  ) => string;
  invokeBatchMerge: (
    user: string,
    round: number,
    batchIndex: number,
    batchCount: number,
  ) => Promise<TOutcome>;
  invokeFinalSynth: (user: string) => Promise<TOutcome>;
  maxSynthBytes?: number;
  systemPromptBytes?: number;
  batchMergeSystemPromptBytes?: number;
}): Promise<TOutcome> {
  const drafts: string[] = [];
  const pendingGroups: TItem[][] = input.initialGroups.map((g) => [...g]);
  let doneGroups = 0;

  while (pendingGroups.length > 0) {
    const groupItems = pendingGroups.shift()!;
    const total = doneGroups + 1 + pendingGroups.length;
    const groupUser = input.buildGroupUser(groupItems, doneGroups + 1, total);
    const call = await input.invokeGroup(groupUser, doneGroups + 1, total);
    if (!call.ok) {
      if (call.kind === 'failed' && isDeconContextRejection({ message: call.message })) {
        if (groupItems.length > 1) {
          const mid = Math.floor(groupItems.length / 2);
          pendingGroups.unshift(groupItems.slice(0, mid), groupItems.slice(mid));
          continue;
        }
        if (groupItems.length === 1 && input.splitSingleItem) {
          const split = input.splitSingleItem(groupItems[0]!);
          if (split) {
            pendingGroups.unshift([split[0]], [split[1]]);
            continue;
          }
        }
      }
      return call;
    }
    doneGroups += 1;
    drafts.push(call.text);
  }

  return reduceDeconP5SynthDrafts({
    drafts,
    maxSynthBytes: input.maxSynthBytes,
    systemPromptBytes: input.systemPromptBytes,
    batchMergeSystemPromptBytes: input.batchMergeSystemPromptBytes,
    buildSynthUser: input.buildSynthUser,
    buildBatchMergeUser: input.buildBatchMergeUser,
    invokeBatchMerge: input.invokeBatchMerge,
    invokeFinalSynth: input.invokeFinalSynth,
  });
}

/** Shared adaptive sentence-boundary bisection wrapper for P4 craft units (length or ACP reject). */
export async function runDeconP4AdaptiveBisect(input: {
  source: string;
  systemPrompt: string;
  acpMode: boolean;
  invokeSub: (
    system: string,
    user: string,
  ) => Promise<
    | { ok: true; text: string }
    | { ok: false; kind: 'length' | 'budget-capped' | 'error' | 'empty'; note: string }
  >;
}): Promise<
  { ok: true; texts: string[] } | { ok: false; cappedNote: string | null; errorMessage?: string }
> {
  let cappedNote: string | null = null;
  let lastErrorMessage: string | undefined;
  const basePrompt = buildDeconStaticPrefixPrompt({
    subRole: 'craft-analyst',
    extraRubric: input.systemPrompt,
    selection: { start: 0, end: 0, sourceLength: input.source.length, part: '', depth: 0 },
  });
  const baseTokens = estimateDeconMessagesTokens(basePrompt.messages);
  const sourceTokens = estimateDeconMessagesTokens([{ content: input.source }]);
  try {
    const splitAnswers = await runAdaptiveDeconRequests({
      source: input.source,
      inputLimit: baseTokens + Math.max(128, Math.floor(sourceTokens * 0.6)),
      maxRequestUtf8Bytes: input.acpMode ? DECON_ACP_CHUNK_MAX_UTF8_BYTES : null,
      maxSplitDepth: 4,
      maxTotalCalls: 12,
      buildMessages: (sel) =>
        buildDeconStaticPrefixPrompt({
          subRole: 'craft-analyst',
          extraRubric: input.systemPrompt,
          selection: sel,
        }).messages,
      invoke: async (msgs) => {
        const sub = await input.invokeSub(
          msgs[0]?.content ?? input.systemPrompt,
          msgs[1]?.content ?? input.source,
        );
        if (!sub.ok) {
          if (sub.kind === 'length') return { raw: '', finishReason: 'length' };
          if (sub.kind === 'budget-capped') cappedNote = sub.note;
          lastErrorMessage = sub.note;
          throw new Error(sub.note);
        }
        return { raw: sub.text, finishReason: 'stop' };
      },
    });
    return { ok: true, texts: splitAnswers.map((a) => a.raw) };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err ?? '');
    return { ok: false, cappedNote, errorMessage: lastErrorMessage ?? errMsg };
  }
}
