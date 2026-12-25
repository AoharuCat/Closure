import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  BUILT_IN_STYLE_SUITES,
  resolveCanonicalStyleSuiteId,
  writingPresetSchema,
  type PresetHubPackRecord,
  type WritingPreset,
} from '@closure/shared-contracts';
import { presetHubPackRecordSchema } from '@closure/shared-contracts/server';
import { normalizeCraftRatingScope, stripUtf8Bom } from '@closure/storage-engine/db/craftMd';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

export const SAFE_PRESET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const ADULT_SAVE_ERR =
  'ADULT_RAIL_RESTRICTED: 当前处于全年龄或未解锁成人轨状态，禁止保存或覆盖 R18 专属写作预设';
export const ADULT_DELETE_ERR =
  'ADULT_RAIL_RESTRICTED: 当前处于全年龄或未解锁成人轨状态，禁止删除 R18 专属写作预设';

const RULE_KEYS = [
  'fiveStageStyle',
  'chapterTitlePolicy',
  'cameraDiscipline',
  'platformCompliantWelfare',
] as const;

const ADULT_SUITE_IDS: ReadonlySet<string> = new Set(
  BUILT_IN_STYLE_SUITES.filter((s) => s.isAdultR18Only).map((s) => s.suiteId),
);

export const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const hasKeys = (v: unknown): boolean => isPlainObj(v) && Object.keys(v).length > 0;

export function hasAdultStyleCard(fiveStageStyle: unknown): boolean {
  if (!isPlainObj(fiveStageStyle)) return false;
  return Object.values(fiveStageStyle).some((card) => {
    if (!isPlainObj(card)) return false;
    const id = typeof card.sourceSuiteId === 'string' ? card.sourceSuiteId.trim() : '';
    return (
      card.isAdultR18Only === true ||
      Boolean(id && ADULT_SUITE_IDS.has(resolveCanonicalStyleSuiteId(id)))
    );
  });
}

export const isAdultOnlyWritingPreset = (p: WritingPreset): boolean =>
  p.isAdultR18Only === true || hasKeys(p.adultIntimacy) || hasAdultStyleCard(p.fiveStageStyle);

export function isAdultOnlyWritingPresetPayload(payload: unknown): boolean {
  if (!isPlainObj(payload)) return false;
  const adultObj = (r: Record<string, unknown>): boolean =>
    r.isAdultR18Only === true || hasKeys(r.adultIntimacy) || hasAdultStyleCard(r.fiveStageStyle);
  if (
    normalizeCraftRatingScope(payload.ratingScope as string | undefined) === 'adult_only' ||
    adultObj(payload)
  ) {
    return true;
  }
  if (isPlainObj(payload.writingPreset) && adultObj(payload.writingPreset)) return true;
  const wr = isPlainObj(payload.writingRules) ? payload.writingRules : null;
  return Boolean(
    wr &&
      (wr.bookDistributionProfile === 'adult_native_r18' || hasAdultStyleCard(wr.fiveStageStyle)),
  );
}

function pickRules(src: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of RULE_KEYS) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out;
}

export function writingPresetToPresetHubPack(
  preset: WritingPreset,
  existingCreatedAt?: string,
): PresetHubPackRecord {
  const now = new Date().toISOString();
  const adult = isAdultOnlyWritingPreset(preset);
  const persisted: WritingPreset =
    adult && !preset.isAdultR18Only ? { ...preset, isAdultR18Only: true } : preset;
  const createdAt = existingCreatedAt ?? persisted.createdAt ?? now;
  const updatedAt = persisted.updatedAt ?? now;
  return presetHubPackRecordSchema.parse({
    packId: persisted.presetId,
    kind: 'writing_rules',
    name: persisted.name.trim(),
    ...(persisted.description !== undefined ? { description: persisted.description } : {}),
    genreTags: persisted.tags ?? [],
    ratingScope: adult ? 'adult_only' : 'general',
    schemaVersion: 1,
    payload: {
      writingPreset: { ...persisted, createdAt, updatedAt },
      isAdultR18Only: persisted.isAdultR18Only,
      ...pickRules(persisted as unknown as Record<string, unknown>),
      ...(persisted.adultIntimacy ? { adultIntimacy: persisted.adultIntimacy } : {}),
    },
    createdAt,
    updatedAt,
  });
}

export function presetHubPackToWritingPreset(pack: PresetHubPackRecord): WritingPreset | null {
  if (pack.kind !== 'writing_rules') return null;
  const payload = isPlainObj(pack.payload) ? pack.payload : {};
  const wp = isPlainObj(payload.writingPreset) ? payload.writingPreset : null;
  const wr = isPlainObj(payload.writingRules) ? payload.writingRules : null;
  const src = wp ?? wr ?? payload;
  const isAdult =
    pack.ratingScope === 'adult_only' ||
    isAdultOnlyWritingPresetPayload(payload) ||
    hasAdultStyleCard(src.fiveStageStyle);
  const keepAdult = hasKeys(src.adultIntimacy) && (isAdult || wp !== null || wr === null);
  const parsed = writingPresetSchema.safeParse({
    presetId: pack.packId,
    name: pack.name.trim().slice(0, 80) || pack.packId,
    ...(pack.description ? { description: pack.description.slice(0, 400) } : {}),
    builtIn: Boolean(wp?.builtIn),
    isAdultR18Only: isAdult,
    tags: Array.isArray(wp?.tags) ? wp.tags : pack.genreTags,
    ...pickRules(src),
    ...(keepAdult ? { adultIntimacy: src.adultIntimacy } : {}),
    createdAt: pack.createdAt,
    updatedAt: pack.updatedAt,
  });
  return parsed.success ? parsed.data : null;
}

export const readJsonFileSync = (filePath: string): unknown =>
  JSON.parse(stripUtf8Bom(readFileSync(filePath, 'utf-8')));

export function readMigrationLedgerFile(ledgerPath: string): Record<string, string> {
  if (!existsSync(ledgerPath)) return {};
  try {
    const raw = readJsonFileSync(ledgerPath);
    const out: Record<string, string> = {};
    if (isPlainObj(raw) && isPlainObj(raw.migratedIds)) {
      for (const [k, v] of Object.entries(raw.migratedIds)) {
        if (typeof v === 'string') out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function hasLegacyAdultPresetFile(legacyDirs: readonly string[], presetId: string): boolean {
  for (const dir of legacyDirs) {
    const filePath = path.join(dir, `${presetId}.json`);
    if (!existsSync(filePath)) continue;
    try {
      if (isAdultOnlyWritingPresetPayload(readJsonFileSync(filePath))) return true;
    } catch {
      /* Ignore unreadable JSON. */
    }
  }
  return false;
}

export function readPresetHubPackFile(filePath: string): {
  pack?: PresetHubPackRecord;
  createdAt?: string;
  isAdult: boolean;
  isWritingRules: boolean;
} {
  if (!existsSync(filePath)) return { isAdult: false, isWritingRules: false };
  try {
    const raw = readJsonFileSync(filePath);
    const parsed = presetHubPackRecordSchema.safeParse(raw);
    if (parsed.success) {
      return {
        pack: parsed.data,
        createdAt: parsed.data.createdAt,
        isAdult:
          parsed.data.ratingScope !== 'general' ||
          isAdultOnlyWritingPresetPayload(parsed.data.payload),
        isWritingRules: parsed.data.kind === 'writing_rules',
      };
    }
    if (isPlainObj(raw)) {
      return {
        isAdult:
          normalizeCraftRatingScope(raw.ratingScope as string | undefined) !== 'general' ||
          isAdultOnlyWritingPresetPayload(raw) ||
          isAdultOnlyWritingPresetPayload(raw.payload),
        isWritingRules: raw.kind === 'writing_rules',
      };
    }
  } catch {
    /* Ignore malformed pack file. */
  }
  return { isAdult: false, isWritingRules: false };
}

export function resolveHubPackPath(packsDir: string, presetId: string): string {
  const trimmed = typeof presetId === 'string' ? presetId.trim() : '';
  if (!SAFE_PRESET_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid presetId "${presetId}": must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/ without path separators`,
    );
  }
  const target = path.join(packsDir, `${trimmed}.json`);
  assertWithinProject(packsDir, target);
  return target;
}

export function toAllowedPreset(
  meta: ReturnType<typeof readPresetHubPackFile>,
  allowAdult: boolean,
): WritingPreset | null {
  if (!meta.pack || !meta.isWritingRules || (!allowAdult && meta.isAdult)) return null;
  const preset = presetHubPackToWritingPreset(meta.pack);
  return preset && (allowAdult || !isAdultOnlyWritingPreset(preset)) ? preset : null;
}
