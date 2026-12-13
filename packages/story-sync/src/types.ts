import type {
  CreativeFieldKey,
  FieldPatchEntry,
  NovelStorySyncPayload,
  SettingMdAction,
} from '@closure/shared-contracts';

export type StorySyncPatch = FieldPatchEntry;

/** Wave 7 M4/M5：设定卡永久结构性阶段演化建议（严守一对一非覆盖追加，供人审或安全归档）。 */
export interface StorySyncEvolutionStageHint {
  cardId: string;
  cardName?: string;
  stageId: string;
  label: string;
  triggerChapterOrEvent?: string;
  structuralSummary: string;
  fieldOverrides?: Record<string, unknown>;
  evidenceQuote?: string;
}

/** Wave 7 M8：自定义系统表增量结算建议（严格非自动破坏，绝不混入 creativeFieldKeys patches 白名单）。 */
export interface StorySyncCustomTableDeltaSuggestion {
  kind: 'custom_table_delta';
  tableId: string;
  op: 'set_kv' | 'upsert_row' | 'append_row';
  key?: string;
  rowId?: string;
  values?: Record<string, unknown>;
  reason: string;
  evidenceQuote?: string;
}

export interface StorySyncSettingMdPatchProposal {
  settingId: string;
  actions: SettingMdAction[];
  reason?: string;
  evidenceQuote?: string;
}

export interface StorySyncSettingMdPatchFailure {
  settingId: string;
  code: string;
  reason: string;
  failedIndex?: number;
}

export type StorySyncResult = NovelStorySyncPayload & {
  evolutionStageHints?: StorySyncEvolutionStageHint[];
  customTableSuggestions?: StorySyncCustomTableDeltaSuggestion[];
  settingMdPatches?: StorySyncSettingMdPatchProposal[];
  failedSettingMdPatches?: StorySyncSettingMdPatchFailure[];
};

/**
 * Per-field current versions taken from the orchestration context. Patches
 * whose `fieldVersion` does not match the recorded version for that field
 * are dropped before the patch is applied.
 */
export type FieldVersionMap = Partial<Record<CreativeFieldKey, number>>;

/**
 * Forced caller-side context. Whatever the LLM (or the desktop bridge) emits
 * for `runId` / `chapterId` / `generatedBy`, the safety layer overrides those
 * with the values the caller pinned.
 */
export type SafetyContext = {
  runId: string;
  chapterId: string;
  fieldVersions: FieldVersionMap;
};

export type SafetyWarning = {
  reason: string;
  patch?: unknown;
};

export type EnforceSafetyResult = {
  patches: StorySyncPatch[];
  warnings: SafetyWarning[];
};

export type ParseStorySyncResult =
  | { ok: true; payload: StorySyncResult }
  | { ok: false; reason: string };
