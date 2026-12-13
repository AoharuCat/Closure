import type { TavernRegexScript } from '@closure/shared-contracts';
import { TAVERN_REGEX_TESTER_MAX_INPUT_CHARS } from './tavernCompatConstants';

export interface CombinedRegexRow {
  key: string;
  source: 'preset-embedded' | 'standalone';
  regexSetId?: string;
  script: TavernRegexScript;
}

export interface RegexEditTarget {
  regexSetId: string | null;
  script: TavernRegexScript;
  isNew: boolean;
  readOnly: boolean;
}

export interface RegexTesterResult {
  output: string;
  matchedNames: string[];
  error: string | null;
  truncated: boolean;
}

export interface RegexScriptGroup {
  id: string;
  title: string;
  isDefault: boolean;
  rows: CombinedRegexRow[];
}

const MAX_REGEX_PATTERN_LEN = 2000;
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;
const BACKREF_QUANTIFIER_RE = /\([^()]*\\[1-9][^()]*\)[+*{]/;

export function extractRegexBody(pattern: string): { body: string; flags: string } {
  const trimmed = pattern.trim();
  if (trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      return { body: trimmed.slice(1, lastSlash), flags: trimmed.slice(lastSlash + 1) || 'g' };
    }
  }
  return { body: pattern, flags: 'g' };
}

export function detectUnsafeRegex(pattern: string): string | null {
  const { body } = extractRegexBody(pattern);
  if (body.length > MAX_REGEX_PATTERN_LEN) return 'Pattern exceeds safe length limit';
  if (NESTED_QUANTIFIER_RE.test(body) || BACKREF_QUANTIFIER_RE.test(body)) {
    return 'Unsafe nested quantifier detected (potential catastrophic backtracking)';
  }
  return null;
}

export function parseStRegex(pattern: string): RegExp {
  const { body, flags } = extractRegexBody(pattern);
  return new RegExp(body, flags);
}

export function isRegexRowEnabled(
  row: CombinedRegexRow,
  projectPath: string | null,
  enabledRegexSetIds: ReadonlySet<string>,
  regexDisabledOverrides?: Readonly<Record<string, boolean>>,
): boolean {
  const overrideDisabled =
    regexDisabledOverrides &&
    Object.prototype.hasOwnProperty.call(regexDisabledOverrides, row.script.id)
      ? regexDisabledOverrides[row.script.id]
      : undefined;
  const disabled = overrideDisabled !== undefined ? overrideDisabled : Boolean(row.script.disabled);
  if (disabled) return false;
  return row.source === 'standalone' && row.regexSetId && projectPath
    ? enabledRegexSetIds.has(row.regexSetId)
    : true;
}

const REGEX_PREFIX_RE =
  /^(?:[【\[]([^】\]]{1,24})[】\]]\s*|([^\s｜|：:—–-]{1,20})\s*[｜|：:]\s*|([^\s-]{1,18})\s+[-—]\s+)/;

function extractRegexPrefix(scriptName: string): string | null {
  const m = REGEX_PREFIX_RE.exec(scriptName.trim());
  const raw = m?.[1] ?? m?.[2] ?? m?.[3] ?? '';
  const trimmed = raw.trim();
  return trimmed.length >= 2 ? trimmed : null;
}

function readBaibaiGroupMapping(rawExtensions?: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  const toolkit = rawExtensions?.baibaiToolkit;
  if (!toolkit || typeof toolkit !== 'object' || Array.isArray(toolkit)) return out;
  const groups = (toolkit as Record<string, unknown>).regexGroups;
  if (!Array.isArray(groups)) return out;
  for (const grp of groups) {
    if (!grp || typeof grp !== 'object') continue;
    const rec = grp as Record<string, unknown>;
    const title =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : typeof rec.title === 'string' && rec.title.trim()
          ? rec.title.trim()
          : '';
    if (!title) continue;
    const members = Array.isArray(rec.scriptIds)
      ? rec.scriptIds
      : Array.isArray(rec.ids)
        ? rec.ids
        : Array.isArray(rec.scripts)
          ? rec.scripts
          : [];
    for (const member of members) {
      if (typeof member === 'string' && member.trim()) {
        out.set(member.trim(), title);
      } else if (
        member &&
        typeof member === 'object' &&
        typeof (member as { id?: unknown }).id === 'string'
      ) {
        out.set((member as { id: string }).id, title);
      }
    }
  }
  return out;
}

/**
 * Groups combined regex scripts by `baibaiToolkit` metadata or shared name prefixes
 * (`prefix｜name`, `[prefix] name`, `prefix - name`), preserving source order cleanly.
 */
export function groupRegexRows(
  rows: readonly CombinedRegexRow[],
  labels: { embedded: string; standalone: string },
  rawExtensions?: Record<string, unknown>,
): RegexScriptGroup[] {
  const metaMap = readBaibaiGroupMapping(rawExtensions);
  const prefixCounts = new Map<string, number>();
  for (const row of rows) {
    if (metaMap.has(row.script.id)) continue;
    const prefix = extractRegexPrefix(row.script.scriptName || '');
    if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }

  const buckets = new Map<
    string,
    { title: string; isDefault: boolean; rows: CombinedRegexRow[] }
  >();
  for (const row of rows) {
    const metaTitle = metaMap.get(row.script.id);
    const prefix = extractRegexPrefix(row.script.scriptName || '');
    const usePrefix = Boolean(prefix && (prefixCounts.get(prefix) ?? 0) >= 2);
    const title =
      metaTitle ||
      (usePrefix
        ? prefix!
        : row.source === 'preset-embedded'
          ? labels.embedded
          : labels.standalone);
    const key = metaTitle
      ? `meta:${metaTitle}`
      : usePrefix
        ? `prefix:${prefix}`
        : `src:${row.source}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.rows.push(row);
    } else {
      buckets.set(key, { title, isDefault: !metaTitle && !usePrefix, rows: [row] });
    }
  }

  return Array.from(buckets.entries()).map(([id, bucket]) => ({
    id,
    title: bucket.title,
    isDefault: bucket.isDefault,
    rows: bucket.rows,
  }));
}

export function createBlankRegexScript(): TavernRegexScript {
  return {
    id: `regex_${Date.now()}`,
    scriptName: '',
    findRegex: '',
    replaceString: '',
    trimStrings: [],
    placement: [2],
    disabled: false,
    markdownOnly: false,
    promptOnly: false,
    runOnEdit: false,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
  };
}

export function normalizeRegexDraft(draft: TavernRegexScript, trimText: string): TavernRegexScript {
  return {
    ...draft,
    scriptName: draft.scriptName.trim() || draft.id,
    trimStrings: trimText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  };
}

export function runRegexTester(
  scripts: readonly CombinedRegexRow[],
  input: string,
  placement: number,
  depth: number,
  projectPath: string | null,
  enabledRegexSetIds: ReadonlySet<string>,
  regexDisabledOverrides?: Readonly<Record<string, boolean>>,
): RegexTesterResult {
  const truncated = input.length > TAVERN_REGEX_TESTER_MAX_INPUT_CHARS;
  let output = truncated ? input.slice(0, TAVERN_REGEX_TESTER_MAX_INPUT_CHARS) : input;
  const matchedNames: string[] = [];
  for (const row of scripts) {
    const s = row.script;
    if (!isRegexRowEnabled(row, projectPath, enabledRegexSetIds, regexDisabledOverrides)) continue;
    if (s.placement.length > 0 && !s.placement.includes(placement)) continue;
    if (typeof s.minDepth === 'number' && depth < s.minDepth) continue;
    if (typeof s.maxDepth === 'number' && depth > s.maxDepth) continue;
    if (!s.findRegex) continue;
    const unsafeReason = detectUnsafeRegex(s.findRegex);
    if (unsafeReason) {
      return { output, matchedNames, error: `${s.scriptName || s.id}: ${unsafeReason}`, truncated };
    }
    try {
      const re = parseStRegex(s.findRegex);
      if (!re.test(output)) continue;
      re.lastIndex = 0;
      const next = output.replace(re, (...args) => {
        let matchText = String(args[0] ?? '');
        for (const trim of s.trimStrings ?? []) {
          if (trim) matchText = matchText.split(trim).join('');
        }
        return (s.replaceString ?? '').replace(
          /\{\{match\}\}|\$(\d+)/g,
          (token, groupIdx: string | undefined) =>
            token === '{{match}}' ? matchText : String(args[Number(groupIdx)] ?? ''),
        );
      });
      if (next !== output) {
        matchedNames.push(s.scriptName || s.id);
        output = next;
      }
    } catch (err) {
      return {
        output,
        matchedNames,
        error: `${s.scriptName || s.id}: ${err instanceof Error ? err.message : String(err)}`,
        truncated,
      };
    }
  }
  return { output, matchedNames, error: null, truncated };
}
