import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernSamplingParams,
} from '@closure/shared-contracts';
import type { ResolvedPromptRow } from './TavernPresetPromptRow';

export interface PromptModuleGroup {
  id: string;
  title: string;
  isDefault: boolean;
  isExclusive: boolean;
  headerRow?: ResolvedPromptRow;
  footerRow?: ResolvedPromptRow;
  rows: ResolvedPromptRow[];
  enabledCount: number;
  totalCount: number;
}

export interface ScannedMacroVariable {
  name: string;
  defaultValue: string;
  hasSetVar: boolean;
  isXbVar: boolean;
  references: number;
  overrideValue: string | undefined;
}

const DECORATIVE_NAME_RUN_RE = /[=─━\-_*~·]{3,}|[🔱📍📌🔹🔸💠✨✦✧◆◇]/u; // emoji-guard-allow: decorative regex stripper for imported tavern presets
const SYMBOL_ONLY_CONTENT_RE = /^[\s=\-─━_*~·#/<>\[\](){}🔱📍📌🔹🔸💠✨✦✧•|│║┌┐└┘]+$/u; // emoji-guard-allow: decorative regex stripper for imported tavern presets
const ST_COMMENT_ONLY_RE = /^(?:\s*\{\{\/\/[\s\S]*?\}\}\s*)+$/;
const XML_FENCE_CONTENT_RE = /^\s*<\/?[a-zA-Z0-9_:-]+(?:\s+[^>]*)?>\s*$/;
const EDGE_DECORATION_RE =
  /^[\s=─━\-_*~·#│║┌┐└┘/\\🔱📍📌🔹🔸💠✨⚡✦✧◆◇●○■□▶▷|]+|[\s=─━\-_*~·#│║┌┐└┘/\\🔱📍📌🔹🔸💠✨⚡✦✧◆◇●○■□▶▷|]+$/gu; // emoji-guard-allow: decorative regex stripper for imported tavern presets
const CLOSING_FENCE_RE =
  /(?:^(?:结束|结尾|end\b|stop\b|close\b|\/end|\[\/[^\]]+\]|<\/[^>]+>)|(?:结束|结尾|[-—\s]end|\[\/[^\]]+\]|<\/[^>]+>)$)/i;
const EXCLUSIVE_GROUP_RE =
  /二选一|三选一|四选一|五选一|多选一|单选|互斥|仅选其一|只能选一|\bexclusive\b|choose[\s_-]*one|pick[\s_-]*one|mutually[\s_-]*exclusive/i;

function isSeparatorContent(rawContent: string | undefined): boolean {
  const trimmed = (rawContent ?? '').trim();
  if (!trimmed) return true;
  if (SYMBOL_ONLY_CONTENT_RE.test(trimmed)) return true;
  if (ST_COMMENT_ONLY_RE.test(trimmed)) return true;
  return XML_FENCE_CONTENT_RE.test(trimmed);
}

export function cleanSeparatorTitle(rawName: string): string {
  return rawName.replace(EDGE_DECORATION_RE, '').replace(/\s+/g, ' ').trim();
}

/**
 * Generic separator detector covering all SillyTavern preset conventions:
 * empty-content title dividers, symbol/comment-only placeholders, decorative
 * header/footer bars (`===`, `───`, `━━━`, emoji anchors), and pure tag fences.
 * Built-in ST markers (`entry.marker === true`) are always preserved as content anchors.
 */
export function isPromptSeparatorEntry(entry: TavernPresetPromptEntry): boolean {
  if (entry.marker) return false;
  const contentEmptyOrFence = isSeparatorContent(entry.content);
  if (!contentEmptyOrFence) return false;
  if (DECORATIVE_NAME_RUN_RE.test(entry.name)) return true;
  return (entry.content ?? '').trim().length === 0 && entry.name.trim().length > 0;
}

export function isClosingFenceName(rawName: string): boolean {
  const cleaned = cleanSeparatorTitle(rawName);
  return CLOSING_FENCE_RE.test(rawName.trim()) || CLOSING_FENCE_RE.test(cleaned);
}

export function isExclusiveGroupTitle(title: string): boolean {
  return EXCLUSIVE_GROUP_RE.test(title);
}

function finalizeGroup(
  draft: Omit<PromptModuleGroup, 'enabledCount' | 'totalCount'>,
): PromptModuleGroup {
  const enabledCount = draft.rows.filter((r) => r.enabled).length;
  return {
    ...draft,
    enabledCount,
    totalCount: draft.rows.length,
  };
}

/**
 * Collapses ordered ST prompt entries into collapsible module groups divided by
 * structural separator entries without hardcoding any preset-specific identifiers.
 */
type PromptGroupDraft = Omit<PromptModuleGroup, 'enabledCount' | 'totalCount'>;

export function groupOrderedPromptRows(
  rows: readonly ResolvedPromptRow[],
  defaultTitle: string,
): PromptModuleGroup[] {
  const groups: PromptGroupDraft[] = [];
  let current: PromptGroupDraft | null = null;
  let seq = 0;

  const pushNewGroup = (
    title: string,
    isDefault: boolean,
    headerRow?: ResolvedPromptRow,
  ): PromptGroupDraft => {
    seq += 1;
    const next: PromptGroupDraft = {
      id: headerRow ? `grp-${headerRow.identifier}-${seq}` : `grp-default-${seq}`,
      title: title || defaultTitle,
      isDefault,
      isExclusive: !isDefault && isExclusiveGroupTitle(title),
      ...(headerRow ? { headerRow } : {}),
      rows: [],
    };
    groups.push(next);
    return next;
  };

  for (const row of rows) {
    if (isPromptSeparatorEntry(row.entry)) {
      if (isClosingFenceName(row.entry.name) && current && !current.isDefault) {
        current.footerRow = row;
        current = null;
        continue;
      }
      const title = cleanSeparatorTitle(row.entry.name) || row.entry.name.trim() || row.identifier;
      current = pushNewGroup(title, false, row);
      continue;
    }
    if (!current) {
      current = pushNewGroup(defaultTitle, true);
    }
    current.rows.push(row);
  }

  return groups.filter((g) => g.rows.length > 0 || Boolean(g.headerRow)).map(finalizeGroup);
}

const VALUE_WRITING_VAR_TAGS = new Set([
  'setvar',
  'xbsetvar',
  'setglobalvar',
  'addvar',
  'addglobalvar',
]);
const VALUE_SETTING_VAR_TAGS = new Set(['setvar', 'xbsetvar', 'setglobalvar']);
const READ_OR_MUTATE_VAR_TAGS = new Set([
  'getvar',
  'xbgetvar',
  'getglobalvar',
  'incvar',
  'decvar',
  'incglobalvar',
  'decglobalvar',
]);

const SAMPLING_TEXT_KEYS: ReadonlyArray<keyof TavernSamplingParams> = [
  'assistant_prefill',
  'continue_nudge_prompt',
  'impersonation_prompt',
  'wi_format',
  'scenario_format',
  'personality_format',
];

type MacroVarAcc = Map<
  string,
  { defaultValue: string; hasSetVar: boolean; isXbVar: boolean; references: number }
>;

function recordScannedMacro(
  map: MacroVarAcc,
  name: string,
  opts: { defaultValue?: string; hasSetVar: boolean; isXb: boolean },
): void {
  const prev = map.get(name);
  if (prev) {
    prev.hasSetVar = prev.hasSetVar || opts.hasSetVar;
    prev.references += 1;
    prev.isXbVar = prev.isXbVar || opts.isXb;
    if (!prev.defaultValue && opts.defaultValue) prev.defaultValue = opts.defaultValue;
  } else {
    map.set(name, {
      defaultValue: opts.defaultValue ?? '',
      hasSetVar: opts.hasSetVar,
      isXbVar: opts.isXb,
      references: 1,
    });
  }
}

/**
 * Brace-depth-aware scanner for ST variable macros (`setvar`, `getvar`, `xbsetvar`,
 * `xbgetvar`, `setglobalvar`, `getglobalvar`, `incvar`, `decvar`, `addvar`, etc.),
 * safely handling nested `{{...}}` expressions inside `setvar` / `addvar` values.
 */
function collectMacrosFromText(text: string, map: MacroVarAcc): void {
  if (!text) return;
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('{{', pos);
    if (start === -1) break;
    let depth = 1;
    let cursor = start + 2;
    let closePos = -1;
    while (cursor < text.length - 1) {
      if (text[cursor] === '{' && text[cursor + 1] === '{') {
        depth += 1;
        cursor += 2;
      } else if (text[cursor] === '}' && text[cursor + 1] === '}') {
        depth -= 1;
        if (depth === 0) {
          closePos = cursor;
          break;
        }
        cursor += 2;
      } else {
        cursor += 1;
      }
    }
    if (closePos === -1) {
      pos = start + 2;
      continue;
    }

    const body = text.slice(start + 2, closePos);
    const firstSep = body.indexOf('::');
    if (firstSep > 0) {
      const tag = body.slice(0, firstSep).trim().toLowerCase();
      const rest = body.slice(firstSep + 2);
      if (VALUE_WRITING_VAR_TAGS.has(tag)) {
        const secondSep = rest.indexOf('::');
        const name = (secondSep >= 0 ? rest.slice(0, secondSep) : rest).trim();
        const val = secondSep >= 0 ? rest.slice(secondSep + 2) : '';
        if (name && !name.includes('{{') && !name.includes('}}')) {
          recordScannedMacro(map, name, {
            defaultValue: VALUE_SETTING_VAR_TAGS.has(tag) ? val : '',
            hasSetVar: VALUE_SETTING_VAR_TAGS.has(tag),
            isXb: tag.startsWith('xb'),
          });
        }
        if (val.includes('{{')) collectMacrosFromText(val, map);
      } else if (READ_OR_MUTATE_VAR_TAGS.has(tag)) {
        const secondSep = rest.indexOf('::');
        const name = (secondSep >= 0 ? rest.slice(0, secondSep) : rest).trim();
        if (name && !name.includes('{{') && !name.includes('}}')) {
          recordScannedMacro(map, name, {
            hasSetVar: false,
            isXb: tag.startsWith('xb'),
          });
        }
      } else if (body.includes('{{')) {
        collectMacrosFromText(body, map);
      }
    } else if (body.includes('{{')) {
      collectMacrosFromText(body, map);
    }

    pos = closePos + 2;
  }
}

/**
 * Scans an active ST preset's prompts, formatting templates, and embedded regex scripts
 * for SillyTavern variable macro references (`setvar`, `getvar`, `setglobalvar`,
 * `getglobalvar`, `incvar`, `decvar`, `addvar`, `xbgetvar`, etc.).
 */
export function scanPresetMacroVariables(
  preset: TavernPresetAsset | null,
  macroVarOverrides?: Readonly<Record<string, string>>,
): ScannedMacroVariable[] {
  const map: MacroVarAcc = new Map();

  if (preset) {
    for (const entry of preset.prompts) {
      collectMacrosFromText(entry.content ?? '', map);
    }
    for (const key of SAMPLING_TEXT_KEYS) {
      const val = preset.sampling?.[key];
      if (typeof val === 'string') collectMacrosFromText(val, map);
    }
    for (const rx of preset.embeddedRegexScripts ?? []) {
      collectMacrosFromText(rx.findRegex ?? '', map);
      collectMacrosFromText(rx.replaceString ?? '', map);
    }
  }

  const trimmedOverrideMap = new Map<string, string>();
  if (macroVarOverrides) {
    for (const key of Object.keys(macroVarOverrides)) {
      if (!Object.prototype.hasOwnProperty.call(macroVarOverrides, key)) continue;
      const trimmed = key.trim();
      if (!trimmed) continue;
      const val = macroVarOverrides[key];
      if (typeof val === 'string' && (!trimmedOverrideMap.has(trimmed) || key === trimmed)) {
        trimmedOverrideMap.set(trimmed, val);
      }
      if (!map.has(trimmed)) {
        map.set(trimmed, { defaultValue: '', hasSetVar: false, isXbVar: false, references: 0 });
      }
    }
  }

  return Array.from(map.entries()).map(([name, info]) => {
    const trimmedName = name.trim();
    const overrideValue =
      macroVarOverrides && Object.prototype.hasOwnProperty.call(macroVarOverrides, trimmedName)
        ? macroVarOverrides[trimmedName]
        : trimmedOverrideMap.get(trimmedName);
    return {
      name,
      defaultValue: info.defaultValue,
      hasSetVar: info.hasSetVar,
      isXbVar: info.isXbVar,
      references: info.references,
      overrideValue,
    };
  });
}
