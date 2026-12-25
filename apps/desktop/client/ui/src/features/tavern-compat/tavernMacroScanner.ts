import type { TavernPresetAsset, TavernSamplingParams } from '@closure/shared-contracts';

export interface ScannedMacroVariable {
  name: string;
  defaultValue: string;
  hasSetVar: boolean;
  isXbVar: boolean;
  references: number;
  overrideValue: string | undefined;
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
