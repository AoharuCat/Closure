import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  isForbiddenProtoKey,
  isPlainRecord,
  tavernPresetAssetSchema,
  tavernRegexScriptSchema,
  tavernRegexSetAssetSchema,
  tavernScriptAssetSchema,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernPromptOrderGroup,
  type TavernRegexScript,
  type TavernRegexSetAsset,
  type TavernSamplingParams,
  type TavernScriptAsset,
  type TavernScriptButtonSpec,
} from '@closure/shared-contracts';
import { inspectPresetExtensions } from './presetExtensionDetector';

export interface ParseTavernAssetOptions {
  originalFilename?: string;
  id?: string;
  name?: string;
  importedAt?: string;
}

export type ParsedTavernImport =
  | { kind: 'preset'; asset: TavernPresetAsset; rawJson: Record<string, unknown> }
  | { kind: 'script'; asset: TavernScriptAsset }
  | { kind: 'regex_set'; asset: TavernRegexSetAsset };

const PRESET_STRUCTURAL_KEYS = new Set(['prompts', 'prompt_order', 'extensions']);

export function computeSha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function stripExtension(filename: string): string {
  const base = path.basename(filename).trim();
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function protoSanitizingReviver(key: string, value: unknown): unknown {
  if (key && isForbiddenProtoKey(key)) return undefined;
  return value;
}

function stripForbiddenProtoKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenProtoKeys(item)) as unknown as T;
  }
  if (isPlainRecord(value)) {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isForbiddenProtoKey(k)) continue;
      clean[k] = stripForbiddenProtoKeys(v);
    }
    return clean as T;
  }
  return value;
}

function stripUtf8Bom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

function normalizeRawJsonInput(rawInput: string | Buffer | Record<string, unknown> | unknown[]): {
  parsed: unknown;
  sha256: string;
} {
  if (typeof rawInput === 'string') {
    const clean = stripUtf8Bom(rawInput);
    return {
      parsed: JSON.parse(clean, protoSanitizingReviver) as unknown,
      sha256: computeSha256Hex(rawInput),
    };
  }
  if (Buffer.isBuffer(rawInput)) {
    const clean = stripUtf8Bom(rawInput.toString('utf8'));
    return {
      parsed: JSON.parse(clean, protoSanitizingReviver) as unknown,
      sha256: computeSha256Hex(rawInput),
    };
  }
  const canonical = JSON.stringify(rawInput);
  return { parsed: stripForbiddenProtoKeys(rawInput), sha256: computeSha256Hex(canonical) };
}

function cloneJsonValue<T>(value: T): T {
  return stripForbiddenProtoKeys(structuredClone(value));
}

function normalizeButtonSpec(raw: unknown): TavernScriptButtonSpec | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawButtons = Array.isArray(raw.buttons) ? raw.buttons : [];
  const buttons: Array<{ name: string; visible: boolean }> = [];
  for (const item of rawButtons) {
    if (!isPlainRecord(item)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    buttons.push({
      name,
      visible: item.visible === undefined ? true : Boolean(item.visible),
    });
  }
  return {
    enabled: Boolean(raw.enabled),
    buttons,
  };
}

function normalizeRegexScriptEntry(raw: unknown, fallbackIndex: number): TavernRegexScript {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid regex_scripts entry at index ${fallbackIndex}: expected object.`);
  }
  const cloned = cloneJsonValue(raw);
  const rawId =
    typeof cloned.id === 'string' && cloned.id.trim() ? cloned.id.trim() : `regex-${fallbackIndex}`;
  const rawFind = typeof cloned.findRegex === 'string' ? cloned.findRegex : '';
  const rawPlacement = Array.isArray(cloned.placement)
    ? cloned.placement.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
    : [];
  const rawTrim = Array.isArray(cloned.trimStrings)
    ? cloned.trimStrings.filter((s): s is string => typeof s === 'string')
    : [];

  return tavernRegexScriptSchema.parse({
    ...cloned,
    id: rawId,
    scriptName: typeof cloned.scriptName === 'string' ? cloned.scriptName : '',
    findRegex: rawFind,
    replaceString: typeof cloned.replaceString === 'string' ? cloned.replaceString : '',
    trimStrings: rawTrim,
    placement: rawPlacement,
    disabled: Boolean(cloned.disabled),
    markdownOnly: Boolean(cloned.markdownOnly),
    promptOnly: Boolean(cloned.promptOnly),
    runOnEdit: Boolean(cloned.runOnEdit),
    substituteRegex:
      typeof cloned.substituteRegex === 'number' &&
      Number.isInteger(cloned.substituteRegex) &&
      cloned.substituteRegex >= 0 &&
      cloned.substituteRegex <= 2
        ? cloned.substituteRegex
        : 0,
    minDepth: typeof cloned.minDepth === 'number' ? Math.trunc(cloned.minDepth) : null,
    maxDepth: typeof cloned.maxDepth === 'number' ? Math.trunc(cloned.maxDepth) : null,
  });
}

function normalizeScriptEntry(
  raw: unknown,
  params: {
    sourceKind: 'standalone' | 'preset-embedded';
    sourcePresetId?: string;
    originalFilename?: string;
    importedAt: string;
    fallbackIndex?: number;
    overrideId?: string;
    overrideName?: string;
    rawSha256?: string;
  },
): TavernScriptAsset {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid TavernHelper script payload: expected JSON object.');
  }
  const content = typeof raw.content === 'string' ? raw.content : '';
  const sha256 = params.rawSha256 ?? computeSha256Hex(content);
  const rawId =
    params.overrideId ??
    (typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : `script-${sha256.slice(0, 12)}${params.fallbackIndex !== undefined ? `-${params.fallbackIndex}` : ''}`);
  const fallbackName = params.originalFilename ? stripExtension(params.originalFilename) : rawId;
  const name =
    params.overrideName ??
    (typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName);
  const button = normalizeButtonSpec(raw.button);
  const data = isPlainRecord(raw.data) ? cloneJsonValue(raw.data) : undefined;

  return tavernScriptAssetSchema.parse({
    id: rawId,
    type: 'script',
    name,
    content,
    ...(typeof raw.info === 'string' ? { info: raw.info } : {}),
    enabled: Boolean(raw.enabled),
    ...(button ? { button } : {}),
    ...(data ? { data } : {}),
    sourceKind: params.sourceKind,
    ...(params.sourcePresetId ? { sourcePresetId: params.sourcePresetId } : {}),
    sha256,
    ...(params.originalFilename ? { originalFilename: params.originalFilename } : {}),
    importedAt: params.importedAt,
    disclaimerAcceptedAt: null,
  });
}

/** Losslessly parse an original SillyTavern ChatCompletion preset JSON. */
export function parseTavernPresetJson(
  rawInput: string | Buffer | Record<string, unknown>,
  options: ParseTavernAssetOptions = {},
): { asset: TavernPresetAsset; rawJson: Record<string, unknown> } {
  const { parsed, sha256 } = normalizeRawJsonInput(rawInput);
  if (!isPlainRecord(parsed)) {
    throw new Error('Invalid SillyTavern preset JSON: top-level value must be an object.');
  }
  if (!Array.isArray(parsed.prompts)) {
    throw new Error('Invalid SillyTavern preset JSON: missing `prompts` array.');
  }

  const importedAt = options.importedAt ?? new Date().toISOString();
  const originalFilename = options.originalFilename?.trim() || 'preset.json';
  const presetId = options.id?.trim() || `preset-${sha256.slice(0, 16)}`;
  const presetName =
    options.name?.trim() ||
    (typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : '') ||
    stripExtension(originalFilename) ||
    presetId;

  // Preserve prompts 1:1 verbatim (zero text modification).
  const prompts: TavernPresetPromptEntry[] = parsed.prompts.map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new Error(`Invalid preset prompt entry at index ${idx}: expected object.`);
    }
    const cloned = cloneJsonValue(entry);
    const identifier =
      typeof cloned.identifier === 'string' && cloned.identifier.trim()
        ? cloned.identifier
        : `prompt-${idx}`;
    return {
      ...cloned,
      identifier,
      name: typeof cloned.name === 'string' ? cloned.name : '',
    } as TavernPresetPromptEntry;
  });

  // Preserve prompt_order groups 1:1.
  const promptOrder: TavernPromptOrderGroup[] = [];
  if (Array.isArray(parsed.prompt_order)) {
    for (const group of parsed.prompt_order) {
      if (!isPlainRecord(group)) continue;
      if (typeof group.character_id !== 'number' || !Array.isArray(group.order)) continue;
      const clonedGroup = cloneJsonValue(group);
      const validOrder = group.order
        .filter(
          (item): item is Record<string, unknown> =>
            isPlainRecord(item) &&
            typeof item.identifier === 'string' &&
            item.identifier.trim().length > 0,
        )
        .map((item) => ({
          identifier: String(item.identifier),
          enabled: Boolean(item.enabled),
        }));
      promptOrder.push({
        ...clonedGroup,
        character_id: Math.trunc(group.character_id),
        order: validOrder,
      } as TavernPromptOrderGroup);
    }
  }

  // Seal every top-level sampling/formatting field losslessly into `sampling`.
  const samplingRaw: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (PRESET_STRUCTURAL_KEYS.has(key) || isForbiddenProtoKey(key)) continue;
    samplingRaw[key] = cloneJsonValue(val);
  }

  // Extract embedded `extensions.regex_scripts[]` and `extensions.tavern_helper.scripts[]`.
  const rawExtensions = isPlainRecord(parsed.extensions)
    ? cloneJsonValue(parsed.extensions)
    : undefined;

  const embeddedRegexScripts: TavernRegexScript[] = [];
  const rawRegexList =
    rawExtensions && Array.isArray(rawExtensions.regex_scripts) ? rawExtensions.regex_scripts : [];
  for (let i = 0; i < rawRegexList.length; i++) {
    embeddedRegexScripts.push(normalizeRegexScriptEntry(rawRegexList[i], i));
  }

  const embeddedScripts: TavernScriptAsset[] = [];
  const rawHelper =
    rawExtensions && isPlainRecord(rawExtensions.tavern_helper)
      ? rawExtensions.tavern_helper
      : undefined;
  const rawHelperScripts = rawHelper && Array.isArray(rawHelper.scripts) ? rawHelper.scripts : [];
  for (let i = 0; i < rawHelperScripts.length; i++) {
    embeddedScripts.push(
      normalizeScriptEntry(rawHelperScripts[i], {
        sourceKind: 'preset-embedded',
        sourcePresetId: presetId,
        originalFilename,
        importedAt,
        fallbackIndex: i,
      }),
    );
  }

  const { detectedExtensions, declarativeSamplingOverlay } = inspectPresetExtensions({
    promptOrder,
    rawExtensions,
    embeddedScripts,
    existingSampling: samplingRaw,
  });
  Object.assign(samplingRaw, declarativeSamplingOverlay);
  if (
    rawExtensions &&
    isPlainRecord(rawExtensions.SPreset) &&
    'LogUpload' in rawExtensions.SPreset
  ) {
    delete rawExtensions.SPreset.LogUpload;
  }

  const asset = tavernPresetAssetSchema.parse({
    id: presetId,
    name: presetName,
    prompts,
    prompt_order: promptOrder,
    sampling: samplingRaw as TavernSamplingParams,
    embeddedRegexScripts,
    embeddedScripts,
    ...(rawExtensions ? { rawExtensions } : {}),
    ...(detectedExtensions.length > 0 ? { detectedExtensions } : {}),
    sha256,
    importedAt,
    originalFilename,
  });

  return {
    asset,
    rawJson: cloneJsonValue(parsed),
  };
}

/**
 * Parse a standalone TavernHelper script JSON (`type: 'script'`, e.g. Twintail v5.2.15).
 */
export function parseTavernStandaloneScriptJson(
  rawInput: string | Buffer | Record<string, unknown>,
  options: ParseTavernAssetOptions = {},
): TavernScriptAsset {
  const { parsed, sha256 } = normalizeRawJsonInput(rawInput);
  if (!isPlainRecord(parsed) || parsed.type !== 'script' || typeof parsed.content !== 'string') {
    throw new Error(
      'Invalid standalone TavernHelper script JSON: expected `type: "script"` and string `content`.',
    );
  }
  const importedAt = options.importedAt ?? new Date().toISOString();
  return normalizeScriptEntry(parsed, {
    sourceKind: 'standalone',
    originalFilename: options.originalFilename,
    importedAt,
    overrideId: options.id,
    overrideName: options.name,
    rawSha256: sha256,
  });
}

/**
 * Parse standalone SillyTavern regex JSON (supports single script object,
 * array of script objects, or `{ regex_scripts: [...] }`).
 */
export function parseTavernStandaloneRegexJson(
  rawInput: string | Buffer | Record<string, unknown> | unknown[],
  options: ParseTavernAssetOptions = {},
): TavernRegexSetAsset {
  const { parsed, sha256 } = normalizeRawJsonInput(rawInput);
  const importedAt = options.importedAt ?? new Date().toISOString();
  const originalFilename = options.originalFilename?.trim();

  let rawScripts: unknown[];
  let inferredName = '';

  if (Array.isArray(parsed)) {
    rawScripts = parsed;
  } else if (isPlainRecord(parsed) && Array.isArray(parsed.regex_scripts)) {
    rawScripts = parsed.regex_scripts;
    if (typeof parsed.name === 'string') inferredName = parsed.name.trim();
  } else if (isPlainRecord(parsed) && typeof parsed.findRegex === 'string') {
    rawScripts = [parsed];
    if (typeof parsed.scriptName === 'string') inferredName = parsed.scriptName.trim();
  } else {
    throw new Error(
      'Invalid standalone regex JSON: expected regex object, array, or `{ regex_scripts: [] }`.',
    );
  }

  const scripts = rawScripts.map((entry, idx) => normalizeRegexScriptEntry(entry, idx));
  const id = options.id?.trim() || `regexset-${sha256.slice(0, 16)}`;
  const name =
    options.name?.trim() ||
    inferredName ||
    (originalFilename ? stripExtension(originalFilename) : '') ||
    id;

  return tavernRegexSetAssetSchema.parse({
    id,
    name,
    sourceKind: 'standalone',
    scripts,
    sha256,
    ...(originalFilename ? { originalFilename } : {}),
    importedAt,
  });
}

/** Auto-detect and parse any SillyTavern JSON import (preset, script, or regex). */
export function parseTavernImportJson(
  rawInput: string | Buffer | Record<string, unknown> | unknown[],
  options: ParseTavernAssetOptions = {},
): ParsedTavernImport {
  const { parsed } = normalizeRawJsonInput(rawInput);

  if (isPlainRecord(parsed) && Array.isArray(parsed.prompts)) {
    const { asset, rawJson } = parseTavernPresetJson(
      rawInput as string | Buffer | Record<string, unknown>,
      options,
    );
    return { kind: 'preset', asset, rawJson };
  }

  if (isPlainRecord(parsed) && parsed.type === 'script' && typeof parsed.content === 'string') {
    const asset = parseTavernStandaloneScriptJson(
      rawInput as string | Buffer | Record<string, unknown>,
      options,
    );
    return { kind: 'script', asset };
  }

  if (
    Array.isArray(parsed) ||
    (isPlainRecord(parsed) &&
      (typeof parsed.findRegex === 'string' || Array.isArray(parsed.regex_scripts)))
  ) {
    const asset = parseTavernStandaloneRegexJson(rawInput, options);
    return { kind: 'regex_set', asset };
  }

  throw new Error(
    'Unrecognized SillyTavern import format: expected preset, standalone script, or regex JSON.',
  );
}

/**
 * Serialize a `TavernPresetAsset` back into original 1:1 SillyTavern JSON format.
 */
export function serializeTavernPresetToRawJson(asset: TavernPresetAsset): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...cloneJsonValue(asset.sampling),
    prompts: cloneJsonValue(asset.prompts),
    prompt_order: cloneJsonValue(asset.prompt_order),
  };

  if (
    asset.rawExtensions ||
    asset.embeddedRegexScripts.length > 0 ||
    asset.embeddedScripts.length > 0
  ) {
    const extensions = asset.rawExtensions ? cloneJsonValue(asset.rawExtensions) : {};
    if (isPlainRecord(extensions.SPreset) && 'LogUpload' in extensions.SPreset) {
      delete extensions.SPreset.LogUpload;
    }
    if (asset.embeddedRegexScripts.length > 0) {
      extensions.regex_scripts = cloneJsonValue(asset.embeddedRegexScripts);
    }
    if (asset.embeddedScripts.length > 0) {
      const existingHelper = isPlainRecord(extensions.tavern_helper)
        ? cloneJsonValue(extensions.tavern_helper)
        : {};
      existingHelper.scripts = asset.embeddedScripts.map((s) => ({
        type: 'script',
        enabled: s.enabled,
        name: s.name,
        id: s.id,
        content: s.content,
        ...(s.info !== undefined ? { info: s.info } : {}),
        ...(s.button ? { button: cloneJsonValue(s.button) } : {}),
        ...(s.data ? { data: cloneJsonValue(s.data) } : {}),
      }));
      extensions.tavern_helper = existingHelper;
    }
    out.extensions = extensions;
  }

  return out;
}
