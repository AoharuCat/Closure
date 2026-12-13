import {
  creativeFieldKeys,
  extractJsonCandidate,
  isPlainRecord,
  settingMdActionSchema,
  toPlainRecord,
  type SettingMdAction,
} from '@closure/shared-contracts';
import { novelStorySyncPayloadSchema } from '@closure/shared-contracts/agent-tools';
import { enforcePatchSafety } from './safety';
import type {
  ParseStorySyncResult,
  SafetyContext,
  StorySyncCustomTableDeltaSuggestion,
  StorySyncEvolutionStageHint,
  StorySyncSettingMdPatchFailure,
  StorySyncSettingMdPatchProposal,
} from './types';

const CREATIVE_SET = new Set<string>(creativeFieldKeys);
const ALLOWED_CUSTOM_TABLE_OPS = new Set(['set_kv', 'upsert_row', 'append_row']);
const ALLOWED_SETTING_META_KEYS = new Set(['op', 'type', 'tags', 'linked_entities']);

function normalizeEvolutionStageHints(raw: unknown): StorySyncEvolutionStageHint[] {
  if (!Array.isArray(raw)) return [];
  const out: StorySyncEvolutionStageHint[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const rec = item;
    const cardId = typeof rec.cardId === 'string' ? rec.cardId.trim() : '';
    const stageId = typeof rec.stageId === 'string' ? rec.stageId.trim() : '';
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    const structuralSummary =
      typeof rec.structuralSummary === 'string'
        ? rec.structuralSummary.trim()
        : typeof rec.summary === 'string'
          ? rec.summary.trim()
          : '';
    if (!cardId || !stageId || !label || !structuralSummary) continue;
    out.push({
      cardId,
      ...(typeof rec.cardName === 'string' && rec.cardName.trim()
        ? { cardName: rec.cardName.trim() }
        : {}),
      stageId,
      label,
      ...(typeof rec.triggerChapterOrEvent === 'string' && rec.triggerChapterOrEvent.trim()
        ? { triggerChapterOrEvent: rec.triggerChapterOrEvent.trim() }
        : {}),
      structuralSummary,
      ...(isPlainRecord(rec.fieldOverrides) ? { fieldOverrides: rec.fieldOverrides } : {}),
      ...(typeof rec.evidenceQuote === 'string' && rec.evidenceQuote.trim()
        ? { evidenceQuote: rec.evidenceQuote.trim() }
        : {}),
    });
  }
  return out;
}

function normalizeCustomTableSuggestions(raw: unknown): StorySyncCustomTableDeltaSuggestion[] {
  if (!Array.isArray(raw)) return [];
  const out: StorySyncCustomTableDeltaSuggestion[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const rec = item;
    const tableId = typeof rec.tableId === 'string' ? rec.tableId.trim() : '';
    const opRaw = typeof rec.op === 'string' ? rec.op.trim() : '';
    const reason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
    // 铁律：严禁自动执行破坏性 delete_row / drop_table，仅保留非破坏性增量提议
    if (!tableId || !ALLOWED_CUSTOM_TABLE_OPS.has(opRaw) || !reason) continue;
    const op = opRaw as StorySyncCustomTableDeltaSuggestion['op'];
    out.push({
      kind: 'custom_table_delta',
      tableId,
      op,
      ...(typeof rec.key === 'string' && rec.key.trim() ? { key: rec.key.trim() } : {}),
      ...(typeof rec.rowId === 'string' && rec.rowId.trim() ? { rowId: rec.rowId.trim() } : {}),
      ...(isPlainRecord(rec.values) ? { values: rec.values } : {}),
      reason,
      ...(typeof rec.evidenceQuote === 'string' && rec.evidenceQuote.trim()
        ? { evidenceQuote: rec.evidenceQuote.trim() }
        : {}),
    });
  }
  return out;
}

function normalizeSettingMdPatches(raw: unknown): {
  proposals: StorySyncSettingMdPatchProposal[];
  failures: StorySyncSettingMdPatchFailure[];
} {
  const proposals: StorySyncSettingMdPatchProposal[] = [];
  const failures: StorySyncSettingMdPatchFailure[] = [];
  if (!Array.isArray(raw)) return { proposals, failures };

  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const settingId = typeof item.settingId === 'string' ? item.settingId.trim() : '';
    if (!settingId || !Array.isArray(item.actions) || item.actions.length === 0) continue;

    const actions: SettingMdAction[] = [];
    let failedEntry: StorySyncSettingMdPatchFailure | null = null;
    for (let idx = 0; idx < item.actions.length; idx += 1) {
      const rawAction = item.actions[idx];
      if (!isPlainRecord(rawAction)) {
        failedEntry = {
          settingId,
          code: 'invalid_action',
          reason: 'setting_md action must be an object',
          failedIndex: idx,
        };
        break;
      }
      if (rawAction.op === 'create_file') {
        failedEntry = {
          settingId,
          code: 'create_file_on_existing_doc',
          reason: 'create_file is forbidden in settingMdPatches',
          failedIndex: idx,
        };
        break;
      }
      if (rawAction.op === 'update_meta') {
        const forbiddenKey = Object.keys(rawAction).find((k) => !ALLOWED_SETTING_META_KEYS.has(k));
        if (forbiddenKey) {
          failedEntry = {
            settingId,
            code: 'frontmatter_span_forbidden',
            reason: `update_meta cannot modify protected frontmatter key "${forbiddenKey}"`,
            failedIndex: idx,
          };
          break;
        }
      }
      const parsedAction = settingMdActionSchema.safeParse(rawAction);
      if (!parsedAction.success) {
        failedEntry = {
          settingId,
          code: 'invalid_action',
          reason: parsedAction.error.issues[0]?.message ?? 'invalid setting_md action',
          failedIndex: idx,
        };
        break;
      }
      actions.push(parsedAction.data);
    }

    if (failedEntry) {
      failures.push(failedEntry);
      continue;
    }

    proposals.push({
      settingId,
      actions,
      ...(typeof item.reason === 'string' && item.reason.trim()
        ? { reason: item.reason.trim() }
        : {}),
      ...(typeof item.evidenceQuote === 'string' && item.evidenceQuote.trim()
        ? { evidenceQuote: item.evidenceQuote.trim() }
        : {}),
    });
  }

  return { proposals, failures };
}

/**
 * Parse an LLM text response into a `NovelStorySyncPayload`. Schema-validate
 * the envelope, then enforce the patch safety contract.
 *
 * Strict policy:
 *  - Must extract a JSON block.
 *  - Envelope (`runId` / `chapterId` / `patches[]` / `summary`) must
 *    schema-parse. `runId` and `chapterId` are forced from `options`.
 *  - Each patch passes through `enforcePatchSafety` (whitelist field, action
 *    must be `merge`, fieldVersion must match recorded context, etc.).
 *  - Whitelist violation on any patch -> ok=false (the LLM invented an
 *    unsafe field; we reject the whole response).
 *  - Stale fieldVersion or non-merge action -> dropped, but ok=true.
 */
export function parseStorySyncResponse(text: string, options: SafetyContext): ParseStorySyncResult {
  const json = extractJsonCandidate(text, { root: 'object' });
  if (!json) return { ok: false, reason: 'no JSON block in LLM response' };

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { ok: false, reason: `JSON parse failed: ${(error as Error).message}` };
  }
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: 'JSON payload must be an object' };
  }

  const summary =
    typeof (raw as Record<string, unknown>)?.summary === 'string' &&
    ((raw as Record<string, unknown>).summary as string).length > 0
      ? ((raw as Record<string, unknown>).summary as string)
      : 'llm story-sync output';
  const candidatePatches = Array.isArray((raw as Record<string, unknown>)?.patches)
    ? ((raw as Record<string, unknown>).patches as unknown[])
    : [];

  if (candidatePatches.length > 0) {
    const allWhitelisted = candidatePatches.every((p) => {
      if (!p || typeof p !== 'object') return false;
      const field = (p as { field?: unknown }).field;
      return typeof field === 'string' && CREATIVE_SET.has(field);
    });
    if (!allWhitelisted) {
      return { ok: false, reason: 'patch field not in creative-field whitelist' };
    }
  }

  const parsed = novelStorySyncPayloadSchema.safeParse({
    runId: options.runId,
    chapterId: options.chapterId,
    summary,
    patches: candidatePatches,
  });
  if (!parsed.success) {
    return { ok: false, reason: `schema validation failed: ${parsed.error.message}` };
  }

  const safety = enforcePatchSafety(parsed.data.patches, options);
  const rawRecord = toPlainRecord(raw);
  const evolutionStageHints = normalizeEvolutionStageHints(rawRecord.evolutionStageHints);
  const customTableSuggestions = normalizeCustomTableSuggestions(rawRecord.customTableSuggestions);
  const settingMdParsed = normalizeSettingMdPatches(rawRecord.settingMdPatches);

  return {
    ok: true,
    payload: {
      runId: options.runId,
      chapterId: options.chapterId,
      summary: parsed.data.summary,
      patches: safety.patches,
      ...(evolutionStageHints.length > 0 ? { evolutionStageHints } : {}),
      ...(customTableSuggestions.length > 0 ? { customTableSuggestions } : {}),
      ...(settingMdParsed.proposals.length > 0
        ? { settingMdPatches: settingMdParsed.proposals }
        : {}),
      ...(settingMdParsed.failures.length > 0
        ? { failedSettingMdPatches: settingMdParsed.failures }
        : {}),
    },
  };
}
