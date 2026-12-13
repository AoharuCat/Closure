import { DEFAULT_STABLE_PREFIX_MIN_CHARS } from '@closure/shared-contracts';

export interface ColumnarKvRow {
  /** Stable unique identifier used as deterministic lexicographical sort key. */
  readonly id: string;
  /** Cold/stable fields emitted in the KV-cached prefix (keys sorted lexicographically). */
  readonly stable: Readonly<Record<string, unknown>>;
  /** Hot/volatile per-turn fields emitted as index-aligned arrays in the dynamic tail. */
  readonly dynamic?: Readonly<Record<string, unknown>>;
}

export interface ColumnarKvSnapshotInput {
  readonly catalogTitle?: string;
  readonly dynamicTitle?: string;
  /** Stable top-level metadata placed in the cached prefix before rows. */
  readonly stableMeta?: Readonly<Record<string, unknown>>;
  /** Pre-formatted stable sections placed verbatim in the cached prefix. */
  readonly stableSections?: readonly string[];
  /** Catalog rows partitioned into cold prefix fields and hot tail column arrays. */
  readonly rows: readonly ColumnarKvRow[];
  /** Volatile scalar counters/budgets/round indicators placed in the dynamic tail. */
  readonly dynamicScalars?: Readonly<Record<string, unknown>>;
  /** Pre-formatted volatile sections appended at the end of the dynamic tail. */
  readonly dynamicSections?: readonly string[];
}

export interface ColumnarKvSnapshotResult {
  readonly stablePrefix: string;
  readonly dynamicTail: string;
  readonly fullText: string;
  readonly orderedIds: readonly string[];
  readonly stableCharCount: number;
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonicalizeValue(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined)
    return value === undefined ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, depth + 1));
  }
  const src = value as Record<string, unknown>;
  const keys = Object.keys(src).sort(compareAscii);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const val = src[key];
    if (val === undefined) continue;
    out[key] = canonicalizeValue(val, depth + 1);
  }
  return out;
}

function canonicalRecord(record?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (!record) return {};
  return canonicalizeValue(record, 0) as Record<string, unknown>;
}

function hasKeys(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).length > 0;
}

/**
 * Encodes structured prompt context into a byte-stable cold prefix (lexicographically sorted
 * catalog + stable metadata) followed by an index-aligned columnar dynamic tail (volatile
 * turn counters, scores, budgets, and per-row dynamic vectors).
 *
 * Keeping volatile fields strictly in `dynamicTail` ensures that `stablePrefix` remains
 * byte-for-byte identical across concurrent draws and multi-round inquiry turns so upstream
 * KV-Cache prefix matching stays hot.
 */
export function encodeColumnarKvSnapshot(input: ColumnarKvSnapshotInput): ColumnarKvSnapshotResult {
  const sortedRows = [...input.rows].sort((a, b) => compareAscii(a.id, b.id));
  const orderedIds = sortedRows.map((row) => row.id);

  const prefixParts: string[] = [];
  for (const sec of input.stableSections ?? []) {
    const trimmed = sec.trim();
    if (trimmed) prefixParts.push(trimmed);
  }

  const stableMeta = canonicalRecord(input.stableMeta);
  const coldCatalogRows = sortedRows.map((row) => ({
    id: row.id,
    ...canonicalRecord(row.stable),
  }));

  if (hasKeys(stableMeta) || coldCatalogRows.length > 0) {
    const heading = input.catalogTitle?.trim() || 'Stable Catalog (Sorted)';
    const payload: Record<string, unknown> = {};
    if (hasKeys(stableMeta)) payload.meta = stableMeta;
    if (coldCatalogRows.length > 0) payload.items = coldCatalogRows;
    prefixParts.push(`## ${heading}\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``);
  }

  const stablePrefix = prefixParts.join('\n\n');

  const dynamicKeySet = new Set<string>();
  for (const row of sortedRows) {
    if (!row.dynamic) continue;
    for (const key of Object.keys(row.dynamic)) {
      if (row.dynamic[key] !== undefined) dynamicKeySet.add(key);
    }
  }
  const sortedDynamicKeys = [...dynamicKeySet].sort(compareAscii);
  const columns: Record<string, unknown[]> = {};
  for (const key of sortedDynamicKeys) {
    columns[key] = sortedRows.map((row) => {
      const val = row.dynamic?.[key];
      return val === undefined ? null : canonicalizeValue(val, 0);
    });
  }

  const dynamicScalars = canonicalRecord(input.dynamicScalars);
  const tailParts: string[] = [];
  if (sortedDynamicKeys.length > 0 || hasKeys(dynamicScalars)) {
    const dynHeading = input.dynamicTitle?.trim() || 'Dynamic State (Index-Aligned)';
    const dynPayload: Record<string, unknown> = {};
    if (hasKeys(dynamicScalars)) dynPayload.scalars = dynamicScalars;
    if (sortedDynamicKeys.length > 0) {
      dynPayload.rowCount = orderedIds.length;
      dynPayload.columns = columns;
    }
    tailParts.push(`## ${dynHeading}\n\`\`\`json\n${JSON.stringify(dynPayload)}\n\`\`\``);
  }

  for (const sec of input.dynamicSections ?? []) {
    const trimmed = sec.trim();
    if (trimmed) tailParts.push(trimmed);
  }

  const dynamicTail = tailParts.join('\n\n');
  const fullText = [stablePrefix, dynamicTail].filter(Boolean).join('\n\n');

  return {
    stablePrefix,
    dynamicTail,
    fullText,
    orderedIds,
    stableCharCount: stablePrefix.length,
  };
}

/**
 * Returns true when a stable system/prefix block meets the minimum character threshold
 * required to profitably attach KV-Cache `cacheControl: true`.
 */
export function shouldEnableStablePrefixCache(
  stablePrefix: string,
  minChars: number = DEFAULT_STABLE_PREFIX_MIN_CHARS,
): boolean {
  const threshold =
    Number.isFinite(minChars) && minChars > 0 ? minChars : DEFAULT_STABLE_PREFIX_MIN_CHARS;
  return stablePrefix.trim().length >= threshold;
}

export interface BatchSignalColumnarItem {
  readonly sceneId: string;
  readonly chapterId?: string;
  readonly storyTime?: number | string;
  readonly role: string;
  readonly anchorType?: string;
  readonly lineTags: readonly string[];
  readonly outlineRichness: string;
  readonly causalEdgeCount: number;
  readonly promiseBeats: ReadonlyArray<{ readonly kind: string; readonly promiseId: string }>;
  readonly promiseDueTitles: readonly string[];
  readonly worldStateSubjects: ReadonlyArray<{ readonly patchCount: number }>;
}

/** Encodes batch scene/commitment catalogs ahead of index-aligned dynamic counters for KV-Cache reuse. */
export function encodeBatchSignalsColumnarSnapshot(input: {
  readonly signals: readonly BatchSignalColumnarItem[];
  readonly genreCommitments?: ReadonlyArray<{ readonly type: string; readonly content: string }>;
  readonly doneSceneIds?: readonly string[];
  readonly suspendedSceneIds?: readonly string[];
  readonly worldRadarCounts?: Readonly<Record<string, number>>;
}): ColumnarKvSnapshotResult {
  const doneSet = new Set(input.doneSceneIds ?? []);
  const suspendedSet = new Set(input.suspendedSceneIds ?? []);
  const commitments = [...(input.genreCommitments ?? [])]
    .map((c) => ({ type: c.type, content: c.content }))
    .sort((a, b) => compareAscii(`${a.type}:${a.content}`, `${b.type}:${b.content}`));
  return encodeColumnarKvSnapshot({
    catalogTitle: 'Batch Scene & Commitment Catalog',
    dynamicTitle: 'Batch Progress & Radar Vectors',
    stableMeta: commitments.length > 0 ? { genreCommitments: commitments } : undefined,
    rows: input.signals.map((s) => ({
      id: s.sceneId,
      stable: {
        chapterId: s.chapterId ?? null,
        storyTime: s.storyTime ?? null,
        role: s.role,
        anchorType: s.anchorType ?? null,
        lineTags: [...s.lineTags].sort(compareAscii),
        outlineRichness: s.outlineRichness,
        promiseBeats: s.promiseBeats.map((b) => `${b.kind}:${b.promiseId}`).sort(compareAscii),
      },
      dynamic: {
        status: doneSet.has(s.sceneId)
          ? 'done'
          : suspendedSet.has(s.sceneId)
            ? 'suspended'
            : 'pending',
        causalEdgeCount: s.causalEdgeCount,
        promiseDueCount: s.promiseDueTitles.length,
        worldPatchCount: s.worldStateSubjects.reduce((sum, w) => sum + w.patchCount, 0),
      },
    })),
    dynamicScalars: {
      totalScenes: input.signals.length,
      doneCount: doneSet.size,
      suspendedCount: suspendedSet.size,
      ...(input.worldRadarCounts ?? {}),
    },
  });
}
