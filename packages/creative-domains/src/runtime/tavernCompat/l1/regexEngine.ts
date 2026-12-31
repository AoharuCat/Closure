import {
  evaluateMacros,
  createMacroScope,
  type MacroContext,
  type MacroScope,
} from './macroEngine';
import { escapeRegexLiteral, isRedosSuspect, parseFindRegex } from './regexSafety';

export { escapeRegexLiteral, parseFindRegex } from './regexSafety';

/**
 * SillyTavern `extensions.regex_scripts` placement constants.
 * 1 = UserInput, 2 = AIOutput, 3 = SlashCommand, 5 = WorldInfo, 6 = Reasoning.
 */
export const TAVERN_REGEX_PLACEMENT = {
  USER_INPUT: 1,
  AI_OUTPUT: 2,
  SLASH_COMMAND: 3,
  WORLD_INFO: 5,
  REASONING: 6,
} as const;

export type TavernRegexPlacement =
  (typeof TAVERN_REGEX_PLACEMENT)[keyof typeof TAVERN_REGEX_PLACEMENT] | number;

/**
 * SillyTavern `substituteRegex` modes:
 * 0 = NONE, 1 = RAW macro expansion, 2 = ESCAPED macro expansion.
 */
export const TAVERN_REGEX_SUBSTITUTE = {
  NONE: 0,
  RAW: 1,
  ESCAPED: 2,
} as const;

export interface TavernRegexScriptInput {
  id?: string;
  scriptName?: string;
  findRegex: string;
  replaceString: string;
  trimStrings?: string[];
  placement: number[];
  disabled?: boolean;
  markdownOnly?: boolean;
  promptOnly?: boolean;
  runOnEdit?: boolean;
  substituteRegex?: number;
  minDepth?: number | null;
  maxDepth?: number | null;
}

export interface RegexApplyContext {
  placement: TavernRegexPlacement;
  /** True when formatting text for UI/markdown display only (does not mutate stored text). */
  isMarkdown?: boolean;
  /** True when compiling outbound prompt payload only (does not mutate stored history). */
  isPrompt?: boolean;
  /** True when running as a result of user editing a message. */
  isEdit?: boolean;
  /**
   * When true on `AI_OUTPUT` non-prompt/non-markdown passes, automatically runs
   * `markdownOnly: true` pure-text cleaning/unwrapping scripts (excluding HTML/CSS card templates)
   * and optionally extracts HTML card matches into `extractedHtmlCards` instead of polluting prose.
   */
  includePureCleanMarkdownOnly?: boolean;
  /** When true alongside `includePureCleanMarkdownOnly`, extracts HTML/CSS card matches into `extractedHtmlCards`. */
  extractHtmlCardsToSideNotes?: boolean;
  /** 0-based depth from end of chat (`0` = latest message). Undefined for non-chat contexts. */
  depth?: number;
  macroContext?: MacroContext;
  macroScope?: MacroScope;
  maxPatternLength?: number;
  maxInputLength?: number;
  maxRegexExecMs?: number;
  maxMatchesPerRegex?: number;
}

export interface ExtractedHtmlCardNote {
  scriptId: string;
  scriptName: string;
  matchedText: string;
  renderedHtml: string;
}

export interface RegexDiagnostic {
  scriptId: string;
  scriptName: string;
  kind:
    | 'invalid_regex'
    | 'pattern_too_long'
    | 'redos_suspect'
    | 'input_too_long'
    | 'runtime_budget_exceeded';
  detail: string;
}

export interface RegexApplyResult {
  text: string;
  appliedScriptIds: string[];
  diagnostics: RegexDiagnostic[];
  extractedHtmlCards?: ExtractedHtmlCardNote[];
}

const DEFAULT_MAX_PATTERN_LENGTH = 4_096;
const DEFAULT_MAX_INPUT_LENGTH = 512_000;
const DEFAULT_MAX_REGEX_EXEC_MS = 100;
const DEFAULT_MAX_MATCHES_PER_REGEX = 10_000;
const HTML_CARD_TAG_RE = /<(?:html|style|script|div|iframe)\b/i;
const MATCH_SENTINEL = '\uE002CLOSURE_REGEX_MATCH\uE003';
const REPLACEMENT_TOKEN_RX =
  /\uE002CLOSURE_REGEX_MATCH\uE003|\$(?:\$|&|<([a-zA-Z0-9_]+)>|(\d{1,2}))/g;

/** Generic feature classifier distinguishing HTML/CSS frontend UI card templates from pure text regexes. */
export function isHtmlCardRegexReplacement(replaceString: string): boolean {
  if (!replaceString) return false;
  return HTML_CARD_TAG_RE.test(replaceString);
}

function expandFindRegexMacros(
  rawFindRegex: string,
  substituteMode: number,
  macroCtx: MacroContext,
  macroScope: MacroScope,
): string {
  if (
    substituteMode !== TAVERN_REGEX_SUBSTITUTE.RAW &&
    substituteMode !== TAVERN_REGEX_SUBSTITUTE.ESCAPED
  ) {
    return rawFindRegex;
  }
  if (substituteMode === TAVERN_REGEX_SUBSTITUTE.RAW) {
    return evaluateMacros(rawFindRegex, macroCtx, macroScope).text;
  }

  const escapedCtx: MacroContext = {
    user: macroCtx.user !== undefined ? escapeRegexLiteral(macroCtx.user) : undefined,
    char: macroCtx.char !== undefined ? escapeRegexLiteral(macroCtx.char) : undefined,
    lastUserMessage:
      macroCtx.lastUserMessage !== undefined
        ? escapeRegexLiteral(macroCtx.lastUserMessage)
        : undefined,
    lastCharMessage:
      macroCtx.lastCharMessage !== undefined
        ? escapeRegexLiteral(macroCtx.lastCharMessage)
        : undefined,
    scenario: macroCtx.scenario !== undefined ? escapeRegexLiteral(macroCtx.scenario) : undefined,
    personality:
      macroCtx.personality !== undefined ? escapeRegexLiteral(macroCtx.personality) : undefined,
    description:
      macroCtx.description !== undefined ? escapeRegexLiteral(macroCtx.description) : undefined,
    persona: macroCtx.persona !== undefined ? escapeRegexLiteral(macroCtx.persona) : undefined,
    rng: macroCtx.rng,
  };

  const escapedVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(macroScope.snapshot())) {
    escapedVars[k] = escapeRegexLiteral(v);
  }
  return evaluateMacros(rawFindRegex, escapedCtx, createMacroScope(escapedVars)).text;
}

type ScriptExecutionMode = 'skip' | 'replace' | 'extract_html_card';

function resolveScriptExecutionMode(
  script: TavernRegexScriptInput,
  ctx: RegexApplyContext,
): ScriptExecutionMode {
  if (script.disabled) return 'skip';
  if (!Array.isArray(script.placement) || !script.placement.includes(ctx.placement)) return 'skip';
  if (ctx.isEdit && !script.runOnEdit) return 'skip';

  const isMarkdown = Boolean(ctx.isMarkdown);
  const isPrompt = Boolean(ctx.isPrompt);
  const mdOnly = Boolean(script.markdownOnly);
  const prOnly = Boolean(script.promptOnly);
  let mode: ScriptExecutionMode = 'replace';

  if (isMarkdown && isPrompt) {
    if (!mdOnly && !prOnly) return 'skip';
  } else if (isMarkdown) {
    if (!mdOnly) return 'skip';
  } else if (isPrompt) {
    if (!prOnly && (ctx.placement !== TAVERN_REGEX_PLACEMENT.WORLD_INFO || mdOnly)) {
      return 'skip';
    }
  } else if (mdOnly || prOnly) {
    // AI output dual-channel semantic alignment:
    // For placement=AI_OUTPUT with markdownOnly=true, pure text cleaning/unwrapping rules apply to
    // prose directly while HTML/CSS card templates are extracted to side-notes instead of polluting prose.
    if (
      ctx.includePureCleanMarkdownOnly &&
      ctx.placement === TAVERN_REGEX_PLACEMENT.AI_OUTPUT &&
      mdOnly
    ) {
      const isCard = isHtmlCardRegexReplacement(script.replaceString);
      if (isCard) {
        if (!ctx.extractHtmlCardsToSideNotes) return 'skip';
        mode = 'extract_html_card';
      } else {
        mode = 'replace';
      }
    } else {
      return 'skip';
    }
  }

  if (typeof ctx.depth === 'number' && Number.isFinite(ctx.depth)) {
    if (
      typeof script.minDepth === 'number' &&
      Number.isFinite(script.minDepth) &&
      script.minDepth >= -1 &&
      ctx.depth < script.minDepth
    ) {
      return 'skip';
    }
    if (
      typeof script.maxDepth === 'number' &&
      Number.isFinite(script.maxDepth) &&
      script.maxDepth >= -1 &&
      ctx.depth > script.maxDepth
    ) {
      return 'skip';
    }
  }
  return mode;
}

function applyTrimStrings(
  value: string,
  trimStrings: readonly string[],
  macroCtx: MacroContext,
  macroScope: MacroScope,
): string {
  if (!value || trimStrings.length === 0) return value;
  let out = value;
  for (const rawTrim of trimStrings) {
    if (!rawTrim) continue;
    const expanded = evaluateMacros(rawTrim, macroCtx, macroScope).text;
    if (expanded) out = out.split(expanded).join('');
  }
  return out;
}

function interpolateReplacement(
  replaceTemplate: string,
  matchedText: string,
  captureGroups: Array<string | undefined>,
  namedGroups: Record<string, string | undefined> | undefined,
  trimStrings: readonly string[],
  macroCtx: MacroContext,
  macroScope: MacroScope,
): string {
  // Expand macros ONLY on the static script template (protecting `{{match}}` as a sentinel)
  // so untrusted matched prose/AI output is NEVER evaluated for macros or `$` capture tokens.
  const templateWithSentinel = replaceTemplate.replace(/\{\{match\}\}/gi, MATCH_SENTINEL);
  const expandedTemplate = evaluateMacros(templateWithSentinel, macroCtx, macroScope).text;
  const trimmedMatch = applyTrimStrings(matchedText, trimStrings, macroCtx, macroScope);

  return expandedTemplate.replace(
    REPLACEMENT_TOKEN_RX,
    (token: string, namedKey?: string, numStr?: string) => {
      if (token === MATCH_SENTINEL) return trimmedMatch;
      if (token === '$$') return '$';
      if (token === '$&') return trimmedMatch;
      if (namedKey !== undefined) {
        const val = namedGroups?.[namedKey];
        return val !== undefined ? applyTrimStrings(val, trimStrings, macroCtx, macroScope) : '';
      }
      if (numStr !== undefined) {
        const groupIdx = Number(numStr) - 1;
        if (groupIdx >= 0 && groupIdx < captureGroups.length) {
          const val = captureGroups[groupIdx];
          return val !== undefined ? applyTrimStrings(val, trimStrings, macroCtx, macroScope) : '';
        }
        return '';
      }
      return token;
    },
  );
}

/**
 * Apply an ordered list of SillyTavern `regex_scripts` to `input`.
 */
export function applyRegexScripts(
  input: string,
  scripts: readonly TavernRegexScriptInput[],
  ctx: RegexApplyContext,
): RegexApplyResult {
  if (!input || scripts.length === 0) {
    return { text: input, appliedScriptIds: [], diagnostics: [] };
  }

  const maxPatternLength = ctx.maxPatternLength ?? DEFAULT_MAX_PATTERN_LENGTH;
  const maxInputLength = ctx.maxInputLength ?? DEFAULT_MAX_INPUT_LENGTH;
  const maxRegexExecMs = ctx.maxRegexExecMs ?? DEFAULT_MAX_REGEX_EXEC_MS;
  const maxMatchesPerRegex = ctx.maxMatchesPerRegex ?? DEFAULT_MAX_MATCHES_PER_REGEX;
  const macroCtx = ctx.macroContext ?? {};
  const macroScope = ctx.macroScope ?? createMacroScope();

  const appliedScriptIds: string[] = [];
  const diagnostics: RegexDiagnostic[] = [];
  const extractedHtmlCards: ExtractedHtmlCardNote[] = [];
  let current = input;

  for (let i = 0; i < scripts.length; i++) {
    const script = scripts[i]!;
    const execMode = resolveScriptExecutionMode(script, ctx);
    if (execMode === 'skip') continue;

    const scriptId = script.id || `regex-${i}`;
    const scriptName = script.scriptName || scriptId;
    if (!script.findRegex) continue;

    if (current.length > maxInputLength) {
      diagnostics.push({
        scriptId,
        scriptName,
        kind: 'input_too_long',
        detail: `Input length (${current.length}) exceeded safety limit (${maxInputLength}); skipped.`,
      });
      continue;
    }

    const expandedRaw = expandFindRegexMacros(
      script.findRegex,
      script.substituteRegex ?? TAVERN_REGEX_SUBSTITUTE.NONE,
      macroCtx,
      macroScope,
    );
    const { pattern, flags } = parseFindRegex(expandedRaw);
    if (!pattern) continue;

    if (pattern.length > maxPatternLength) {
      diagnostics.push({
        scriptId,
        scriptName,
        kind: 'pattern_too_long',
        detail: `Regex pattern length (${pattern.length}) exceeded limit (${maxPatternLength}); skipped.`,
      });
      continue;
    }

    if (isRedosSuspect(pattern)) {
      diagnostics.push({
        scriptId,
        scriptName,
        kind: 'redos_suspect',
        detail: `Rejected potentially catastrophic backtracking pattern in "${scriptName}".`,
      });
      continue;
    }

    let regex: RegExp;
    try {
      regex = new RegExp(pattern, flags);
    } catch (err) {
      diagnostics.push({
        scriptId,
        scriptName,
        kind: 'invalid_regex',
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const trimStrings = Array.isArray(script.trimStrings) ? script.trimStrings : [];
    const replaceTemplate = typeof script.replaceString === 'string' ? script.replaceString : '';

    let matched = false;
    let matchCount = 0;
    let budgetExceeded = false;
    const startedAt = Date.now();
    const prevCurrent = current;
    const prevCardCount = extractedHtmlCards.length;

    current = current.replace(regex, (...args: unknown[]) => {
      if (budgetExceeded) return String(args[0] ?? '');
      matchCount += 1;
      if (
        matchCount > maxMatchesPerRegex ||
        (matchCount % 64 === 0 && Date.now() - startedAt > maxRegexExecMs)
      ) {
        budgetExceeded = true;
        return String(args[0] ?? '');
      }
      matched = true;
      const fullMatch = String(args[0] ?? '');
      const lastArg = args[args.length - 1];
      const hasNamedGroups =
        lastArg !== null && typeof lastArg === 'object' && !Array.isArray(lastArg);
      const namedGroups = hasNamedGroups
        ? (lastArg as Record<string, string | undefined>)
        : undefined;
      const groupEndIdx = hasNamedGroups ? args.length - 3 : args.length - 2;
      const captureGroups: Array<string | undefined> = [];
      for (let g = 1; g < groupEndIdx; g++) {
        captureGroups.push(args[g] === undefined ? undefined : String(args[g]));
      }

      const rendered = interpolateReplacement(
        replaceTemplate,
        fullMatch,
        captureGroups,
        namedGroups,
        trimStrings,
        macroCtx,
        macroScope,
      );

      if (execMode === 'extract_html_card') {
        extractedHtmlCards.push({
          scriptId,
          scriptName,
          matchedText: fullMatch,
          renderedHtml: rendered,
        });
        return '';
      }
      return rendered;
    });

    if (budgetExceeded || Date.now() - startedAt > maxRegexExecMs) {
      diagnostics.push({
        scriptId,
        scriptName,
        kind: 'runtime_budget_exceeded',
        detail: `Regex "${scriptName}" exceeded runtime safety budget (${maxRegexExecMs}ms / ${maxMatchesPerRegex} matches).`,
      });
      if (budgetExceeded) {
        current = prevCurrent;
        extractedHtmlCards.length = prevCardCount;
      } else if (matched) {
        appliedScriptIds.push(scriptId);
      }
      continue;
    }

    if (matched) appliedScriptIds.push(scriptId);
  }

  return {
    text: current,
    appliedScriptIds,
    diagnostics,
    ...(extractedHtmlCards.length > 0 ? { extractedHtmlCards } : {}),
  };
}
