import {
  collapseFinitePrefixes,
  concatLeadStrings,
  dedupeLeadStrings,
  hasOverlappingAlternationBranches,
  isClosingTagGuardedLazyAny,
  isDelimiterGuardedNegatedClass,
  isNonWhitespaceGuardedSpace,
  MAX_BRANCH_LEAD_LEN,
  MAX_BRANCH_LEADS,
  parsePositiveLookaheadGuard,
  type BranchLead,
  type PositiveLookaheadGuard,
} from './regexSafetyGuards';

const VALID_FLAGS = new Set(['g', 'i', 'm', 's', 'u', 'y', 'd']);

export interface ParsedRegexSpec {
  pattern: string;
  flags: string;
}

export function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse a SillyTavern `findRegex` string, supporting both `/pattern/flags`
 * literal format and plain regex/string format.
 */
export function parseFindRegex(raw: string): ParsedRegexSpec {
  if (raw.startsWith('/')) {
    const lastSlash = raw.lastIndexOf('/');
    if (lastSlash > 0) {
      const candidateFlags = raw.slice(lastSlash + 1);
      if (/^[a-zA-Z]*$/.test(candidateFlags)) {
        const pattern = raw.slice(1, lastSlash);
        const dedupedFlags = Array.from(
          new Set(candidateFlags.split('').filter((f) => VALID_FLAGS.has(f))),
        ).join('');
        return { pattern, flags: dedupedFlags };
      }
    }
  }
  return { pattern: raw, flags: 'g' };
}

type WildcardKind = 'any' | 'space' | 'word' | 'digit' | null;

interface GroupFrame {
  isLookaround: boolean;
  isPositiveLookahead: boolean;
  innerStart: number;
  hasAmbiguousRepeat: boolean;
  hasAlternation: boolean;
  branchCount: number;
  branchLeads: BranchLead[];
  currentBranchLeads: string[];
  currentLookaheadGuard?: PositiveLookaheadGuard;
  currentBranchPrefixOnly: boolean;
  currentBranchComplete: boolean;
  currentBranchHasToken: boolean;
}

interface QuantifierSpan {
  end: number;
  repeating: boolean;
  optional: boolean;
  lazy: boolean;
}

function readQuantifierSpan(pattern: string, start: number): QuantifierSpan | null {
  const ch = pattern[start];
  if (ch === '+' || ch === '*') {
    const lazy = pattern[start + 1] === '?';
    return { end: lazy ? start + 2 : start + 1, repeating: true, optional: ch === '*', lazy };
  }
  if (ch === '?') {
    const lazy = pattern[start + 1] === '?';
    return { end: lazy ? start + 2 : start + 1, repeating: false, optional: true, lazy };
  }
  if (ch === '{') {
    const m = /^\{\s*(\d+)\s*(?:,\s*(\d*)\s*)?\}/.exec(pattern.slice(start));
    if (!m) return null;
    const min = Number(m[1]);
    const hasComma = m[0].includes(',');
    const max = m[2] ? Number(m[2]) : hasComma ? Number.POSITIVE_INFINITY : min;
    let end = start + m[0].length;
    const lazy = pattern[end] === '?';
    if (lazy) end++;
    return { end, repeating: max > 1, optional: min === 0, lazy };
  }
  return null;
}

function areWildcardsCatastrophicPair(
  prevKind: WildcardKind,
  prevLazy: boolean,
  currKind: WildcardKind,
  currLazy: boolean,
): boolean {
  if (!prevKind || !currKind) return false;
  // Safe linear idiom: `\s*[\s\S]*?` or `\s*.*?` (whitespace before lazy cross-line scan).
  if (prevKind === 'space' && currKind === 'any' && currLazy) return false;
  if (prevKind === currKind) return true;
  if (prevKind === 'any' && !prevLazy) return true;
  if (currKind === 'any' && !currLazy) return true;
  return false;
}

/**
 * Stack-based static ReDoS analyzer covering arbitrary group nesting depths:
 * - Rejects quantified groups containing ambiguous nested repeating quantifiers
 *   (`(a+)+`, `((a+))+`, `(a+(b))+`, `(\w+)+`).
 * - Rejects quantified groups with overlapping alternation branches (`(a|aa)+`, `(?:a|ab)+`).
 * - Rejects adjacent overlapping unbounded wildcards (`.*.*`, `.+.+`, `[\s\S]*[\s\S]*`, `\s+\s+`).
 * - Allows safe linear ST patterns: lookaround scans (`(?:(?!...)[\s\S])*?`),
 *   whitespace-to-lazy-scan (`\s*[\s\S]*?`), separated whitespace (`\s*-?\s*`),
 *   and tag-delimited HTML/XML block alternations (`<options[^>]*>[\s\S]*?<\/options>`).
 */
export function isRedosSuspect(pattern: string): boolean {
  const stack: GroupFrame[] = [];
  let inCharClass = false;
  let lastWildcard: WildcardKind = null;
  let lastWildcardLazy = false;

  const appendBranchLiteral = (ch: string, optional = false) => {
    const top = stack[stack.length - 1];
    if (!top) return;
    top.currentLookaheadGuard = undefined;
    if (top.currentBranchComplete) return;
    if (!top.currentBranchHasToken) {
      top.currentBranchHasToken = true;
      top.currentBranchLeads = optional ? ['', ch] : [ch];
      return;
    }
    if (optional) {
      const merged = concatLeadStrings(top.currentBranchLeads, [ch], true);
      top.currentBranchLeads = merged.leads;
      if (merged.overflowed) {
        top.currentBranchPrefixOnly = true;
        top.currentBranchComplete = true;
      }
      return;
    }
    let allFull = true;
    top.currentBranchLeads = dedupeLeadStrings(
      top.currentBranchLeads.map((lead) => {
        if (lead.length < MAX_BRANCH_LEAD_LEN) {
          allFull = false;
          return lead + ch;
        }
        return lead;
      }),
    );
    if (allFull) top.currentBranchComplete = true;
  };

  const markBranchWildcard = () => {
    const top = stack[stack.length - 1];
    if (!top) return;
    top.currentLookaheadGuard = undefined;
    if (top.currentBranchComplete) return;
    if (!top.currentBranchHasToken) {
      top.currentBranchHasToken = true;
      top.currentBranchLeads = ['*'];
    }
    top.currentBranchComplete = true;
  };

  const finishCurrentBranch = (frame: GroupFrame) => {
    const branchIndex = frame.branchCount;
    if (!frame.currentBranchHasToken || frame.currentBranchLeads.length === 0) {
      frame.branchLeads.push({ text: '', branchIndex });
    } else {
      for (const text of dedupeLeadStrings(frame.currentBranchLeads)) {
        frame.branchLeads.push({
          text,
          branchIndex,
          ...(frame.currentLookaheadGuard ? { lookaheadGuard: frame.currentLookaheadGuard } : {}),
          ...(frame.currentBranchPrefixOnly ? { isPrefixOnly: true } : {}),
        });
      }
    }
    frame.branchCount += 1;
    frame.currentBranchLeads = [];
    frame.currentLookaheadGuard = undefined;
    frame.currentBranchPrefixOnly = false;
    frame.currentBranchComplete = false;
    frame.currentBranchHasToken = false;
  };

  const markAmbiguousRepeat = () => {
    const top = stack[stack.length - 1];
    if (top) top.hasAmbiguousRepeat = true;
  };

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;

    if (inCharClass) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === ']') inCharClass = false;
      i++;
      continue;
    }

    if (ch === '\\') {
      const escaped = pattern[i + 1] ?? '';
      const isZeroWidthAnchor =
        escaped === 'b' || escaped === 'B' || escaped === 'A' || escaped === 'Z';
      const wildcardKind: WildcardKind =
        escaped === 's' || escaped === 'S'
          ? 'space'
          : escaped === 'w' || escaped === 'W'
            ? 'word'
            : escaped === 'd' || escaped === 'D'
              ? 'digit'
              : null;

      i += 2;
      const q = readQuantifierSpan(pattern, i);
      if (!isZeroWidthAnchor) {
        if (wildcardKind) markBranchWildcard();
        else appendBranchLiteral(escaped, Boolean(q?.optional && !q.repeating));
      }
      if (q) {
        if (q.repeating) {
          const guardedSpace = escaped === 's' && isNonWhitespaceGuardedSpace(pattern, q.end);
          if (!guardedSpace) markAmbiguousRepeat();
          if (wildcardKind) {
            if (
              areWildcardsCatastrophicPair(lastWildcard, lastWildcardLazy, wildcardKind, q.lazy)
            ) {
              return true;
            }
            lastWildcard = wildcardKind;
            lastWildcardLazy = q.lazy;
          } else {
            lastWildcard = null;
          }
        } else {
          lastWildcard = null;
        }
        i = q.end;
      } else if (!isZeroWidthAnchor) {
        lastWildcard = null;
      }
      continue;
    }

    if (ch === '[') {
      markBranchWildcard();
      inCharClass = true;
      const classStart = i;
      i++;
      if (pattern[i] === '^') i++;
      if (pattern[i] === ']') i++;
      while (i < pattern.length && inCharClass) {
        if (pattern[i] === '\\') {
          i += 2;
          continue;
        }
        if (pattern[i] === ']') inCharClass = false;
        i++;
      }
      const classText = pattern.slice(classStart, i);
      const isWildcardClass =
        classText === '[\\s\\S]' || classText === '[\\S\\s]' || classText === '[^]';
      const q = readQuantifierSpan(pattern, i);
      if (q) {
        if (q.repeating) {
          const isGuarded =
            isDelimiterGuardedNegatedClass(classText, pattern, q.end) ||
            (isWildcardClass && q.lazy && isClosingTagGuardedLazyAny(pattern, q.end));
          if (!isGuarded) markAmbiguousRepeat();
          if (isWildcardClass) {
            if (areWildcardsCatastrophicPair(lastWildcard, lastWildcardLazy, 'any', q.lazy)) {
              return true;
            }
            lastWildcard = 'any';
            lastWildcardLazy = q.lazy;
          } else {
            lastWildcard = null;
          }
        } else {
          lastWildcard = null;
        }
        i = q.end;
      } else {
        lastWildcard = null;
      }
      continue;
    }

    if (ch === '(') {
      let isLookaround = false;
      let isPositiveLookahead = false;
      i++;
      if (pattern[i] === '?') {
        i++;
        if (pattern[i] === '<') {
          if (pattern[i + 1] === '=' || pattern[i + 1] === '!') {
            isLookaround = true;
            i += 2;
          } else {
            const close = pattern.indexOf('>', i + 1);
            if (close !== -1) i = close + 1;
          }
        } else if (pattern[i] === '=' || pattern[i] === '!') {
          isLookaround = true;
          isPositiveLookahead = pattern[i] === '=';
          i++;
        } else if (pattern[i] === ':') {
          i++;
        }
      }
      if (!isLookaround) {
        lastWildcard = null;
      }
      stack.push({
        isLookaround,
        isPositiveLookahead,
        innerStart: i,
        hasAmbiguousRepeat: false,
        hasAlternation: false,
        branchCount: 0,
        branchLeads: [],
        currentBranchLeads: [],
        currentBranchPrefixOnly: false,
        currentBranchComplete: false,
        currentBranchHasToken: false,
      });
      continue;
    }

    if (ch === '|') {
      lastWildcard = null;
      const top = stack[stack.length - 1];
      if (top) {
        finishCurrentBranch(top);
        top.hasAlternation = true;
      }
      i++;
      continue;
    }

    if (ch === ')') {
      lastWildcard = null;
      const closeIdx = i;
      const popped = stack.pop();
      i++;
      if (popped) {
        finishCurrentBranch(popped);
        const q = readQuantifierSpan(pattern, i);
        if (q) {
          if (q.repeating && !popped.isLookaround) {
            if (popped.hasAmbiguousRepeat) return true;
            if (
              (popped.hasAlternation || popped.branchLeads.length > 1) &&
              hasOverlappingAlternationBranches(popped.branchLeads)
            ) {
              return true;
            }
            markAmbiguousRepeat();
          }
          i = q.end;
        }
        const parent = stack[stack.length - 1];
        if (popped.isLookaround) {
          if (popped.isPositiveLookahead && parent && parent.currentBranchHasToken) {
            parent.currentLookaheadGuard = parsePositiveLookaheadGuard(
              pattern.slice(popped.innerStart, closeIdx),
            );
          }
        } else {
          if (popped.hasAmbiguousRepeat) markAmbiguousRepeat();
          if (parent) {
            parent.currentLookaheadGuard = undefined;
            const rawChildStrings = dedupeLeadStrings(popped.branchLeads.map((l) => l.text));
            const hasWildcard =
              rawChildStrings.length === 0 || rawChildStrings.some((s) => s === '*');
            const childHasEmpty = rawChildStrings.includes('');
            const isOptionalGroup = Boolean(q?.optional && !q.repeating) || childHasEmpty;
            const childNonEmpty = rawChildStrings.filter((s) => s.length > 0);
            const childWasCollapsed = childNonEmpty.length > MAX_BRANCH_LEADS;
            const childStrings = childWasCollapsed
              ? collapseFinitePrefixes(childNonEmpty)
              : childNonEmpty;
            const childPrefixOnly =
              childWasCollapsed || popped.branchLeads.some((l) => l.isPrefixOnly);
            if (hasWildcard || childStrings.includes('*')) {
              markBranchWildcard();
            } else if (!parent.currentBranchHasToken) {
              parent.currentBranchHasToken = true;
              parent.currentBranchLeads = isOptionalGroup
                ? dedupeLeadStrings(['', ...childStrings])
                : childStrings;
              if (childPrefixOnly) {
                parent.currentBranchPrefixOnly = true;
                if (!isOptionalGroup) parent.currentBranchComplete = true;
              }
            } else if (!parent.currentBranchComplete) {
              const merged = concatLeadStrings(
                parent.currentBranchLeads,
                childStrings,
                isOptionalGroup,
              );
              parent.currentBranchLeads = merged.leads;
              if (merged.overflowed || childPrefixOnly) {
                parent.currentBranchPrefixOnly = true;
                if (merged.overflowed) parent.currentBranchComplete = true;
              }
            }
          }
        }
      }
      continue;
    }

    if (ch === '^' || ch === '$') {
      i++;
      continue;
    }

    const isDot = ch === '.';
    i++;
    const q = readQuantifierSpan(pattern, i);
    if (isDot) markBranchWildcard();
    else appendBranchLiteral(ch, Boolean(q?.optional && !q.repeating));
    if (q) {
      if (q.repeating) {
        const guardedLazyDot = isDot && q.lazy && isClosingTagGuardedLazyAny(pattern, q.end);
        if (!guardedLazyDot) markAmbiguousRepeat();
        if (isDot) {
          if (areWildcardsCatastrophicPair(lastWildcard, lastWildcardLazy, 'any', q.lazy)) {
            return true;
          }
          lastWildcard = 'any';
          lastWildcardLazy = q.lazy;
        } else {
          lastWildcard = null;
        }
      } else {
        lastWildcard = null;
      }
      i = q.end;
    } else {
      lastWildcard = null;
    }
  }

  return false;
}
