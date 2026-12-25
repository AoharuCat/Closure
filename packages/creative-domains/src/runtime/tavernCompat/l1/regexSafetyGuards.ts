const CONTROL_ESCAPE_MAP: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  f: '\f',
  v: '\v',
  '0': '\0',
};
const SHORTHAND_CLASS_ESCAPES = new Set(['s', 'S', 'd', 'D', 'w', 'W']);

function parseCharClassMembers(inner: string): {
  chars: Set<string>;
  shorthands: Set<string>;
  ranges: Array<readonly [number, number]>;
} {
  const chars = new Set<string>();
  const shorthands = new Set<string>();
  const ranges: Array<readonly [number, number]> = [];
  const readAtom = (idx: number): { char?: string; shorthand?: string; next: number } => {
    const c = inner[idx]!;
    if (c === '\\' && idx + 1 < inner.length) {
      const esc = inner[idx + 1]!;
      if (SHORTHAND_CLASS_ESCAPES.has(esc)) return { shorthand: esc, next: idx + 2 };
      return { char: CONTROL_ESCAPE_MAP[esc] ?? esc, next: idx + 2 };
    }
    return { char: c, next: idx + 1 };
  };
  let idx = 0;
  while (idx < inner.length) {
    const first = readAtom(idx);
    if (first.char !== undefined && inner[first.next] === '-' && first.next + 1 < inner.length) {
      const second = readAtom(first.next + 1);
      if (second.char !== undefined) {
        const a = first.char.charCodeAt(0);
        const b = second.char.charCodeAt(0);
        if (a <= b) ranges.push([a, b]);
        idx = second.next;
        continue;
      }
    }
    if (first.shorthand) shorthands.add(first.shorthand);
    else if (first.char !== undefined) chars.add(first.char);
    idx = first.next;
  }
  return { chars, shorthands, ranges };
}

function matchesParsedClassMember(
  c: string,
  members: {
    chars: Set<string>;
    shorthands: Set<string>;
    ranges: Array<readonly [number, number]>;
  },
): boolean {
  if (members.chars.has(c)) return true;
  const code = c.charCodeAt(0);
  if (members.ranges.some(([lo, hi]) => code >= lo && code <= hi)) return true;
  if (members.shorthands.has('s') && /\s/.test(c)) return true;
  if (members.shorthands.has('S') && !/\s/.test(c)) return true;
  if (members.shorthands.has('d') && /[0-9]/.test(c)) return true;
  if (members.shorthands.has('D') && !/[0-9]/.test(c)) return true;
  if (members.shorthands.has('w') && /[A-Za-z0-9_]/.test(c)) return true;
  if (members.shorthands.has('W') && !/[A-Za-z0-9_]/.test(c)) return true;
  return false;
}

function isFollowedByOptionalQuantifier(pattern: string, idx: number): boolean {
  const ch = pattern[idx];
  if (ch === '?' || ch === '*') return true;
  if (ch === '{') return /^\{\s*0\s*(?:,|\})/.test(pattern.slice(idx));
  return false;
}

export function isDelimiterGuardedNegatedClass(
  classText: string,
  pattern: string,
  afterQuantIdx: number,
): boolean {
  const nextCh = pattern[afterQuantIdx];
  if (!nextCh) return false;
  if (classText.startsWith('[^') && classText.length >= 4) {
    const members = parseCharClassMembers(classText.slice(2, -1));
    const hasChar = (c: string): boolean => matchesParsedClassMember(c, members);
    if (nextCh === '\\') {
      const esc = pattern[afterQuantIdx + 1];
      if (!esc) return false;
      if (isFollowedByOptionalQuantifier(pattern, afterQuantIdx + 2)) return false;
      if (SHORTHAND_CLASS_ESCAPES.has(esc)) return members.shorthands.has(esc);
      return hasChar(CONTROL_ESCAPE_MAP[esc] ?? esc);
    }
    if ('.([|)*+?^$'.includes(nextCh)) return false;
    if (isFollowedByOptionalQuantifier(pattern, afterQuantIdx + 1)) return false;
    return hasChar(nextCh);
  }
  const rest = pattern.slice(afterQuantIdx);
  if (
    /^\[(?:a-z|A-Z|a-zA-Z|0-9|a-zA-Z0-9_?)\]$/.test(classText) ||
    /^\[a-z(?:A-Z)?(?:0-9)?\]$/.test(classText)
  ) {
    if (rest.startsWith('(?![a-z') || rest.startsWith('(?![A-Z') || rest.startsWith('\\b')) {
      return true;
    }
    if (rest.startsWith('|') || rest.startsWith(')')) {
      let depth = 0;
      for (let k = afterQuantIdx; k < pattern.length; k++) {
        const c = pattern[k];
        if (c === '\\') {
          k++;
          continue;
        }
        if (c === '(') depth++;
        else if (c === ')') {
          if (depth === 0) {
            const afterGroup = pattern.slice(k + 1);
            if (
              afterGroup.startsWith('(?![a-z') ||
              afterGroup.startsWith('(?![A-Z') ||
              afterGroup.startsWith('\\b')
            ) {
              return true;
            }
            break;
          }
          depth--;
        }
      }
    }
  }
  return false;
}

export function isClosingTagGuardedLazyAny(pattern: string, afterQuantIdx: number): boolean {
  return pattern.startsWith('<\\/', afterQuantIdx) || pattern.startsWith('</', afterQuantIdx);
}

export function isNonWhitespaceGuardedSpace(pattern: string, afterQuantIdx: number): boolean {
  const rest = pattern.slice(afterQuantIdx).replace(/^(?:\)\??)+/, '');
  if (!rest) return false;
  if (/^(?:\(\?:)*</.test(rest) || /^\(\?:(?:\(\?<[=!][^)]*\))*<\w/.test(rest)) return true;
  return /^[A-Za-z0-9_\u4e00-\u9fff]/.test(rest);
}

export interface PositiveLookaheadGuard {
  readonly canMatchChar: (ch: string) => boolean;
}

export interface BranchLead {
  readonly text: string;
  readonly branchIndex: number;
  readonly lookaheadGuard?: PositiveLookaheadGuard;
  readonly isPrefixOnly?: boolean;
}

export const MAX_BRANCH_LEAD_LEN = 16;
export const MAX_BRANCH_LEADS = 160;

/**
 * Parses simple positive lookahead bodies such as `[吗吧啊呀呢哦~～，,。！？!\s]|$`
 * into a conservative next-character predicate; returns `undefined` if complex.
 */
export function parsePositiveLookaheadGuard(body: string): PositiveLookaheadGuard | undefined {
  if (!body) return undefined;
  const alts: string[] = [];
  let inClass = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      continue;
    }
    if (ch === '|' && depth === 0) {
      alts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  alts.push(body.slice(start));

  const predicates: Array<(c: string) => boolean> = [];
  for (const alt of alts) {
    if (!alt) return undefined;
    if (alt === '$') {
      // End-of-string assertion cannot match any subsequent real character.
      continue;
    }
    if (alt.startsWith('[') && !alt.startsWith('[^')) {
      let closeIdx = -1;
      for (let j = 1; j < alt.length; j++) {
        if (alt[j] === '\\') {
          j++;
          continue;
        }
        if (alt[j] === ']') {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx === -1) return undefined;
      const members = parseCharClassMembers(alt.slice(1, closeIdx));
      predicates.push((c) => matchesParsedClassMember(c, members));
      continue;
    }
    if (alt[0] === '\\' && alt.length >= 2) {
      const esc = alt[1]!;
      if (SHORTHAND_CLASS_ESCAPES.has(esc)) {
        const members = parseCharClassMembers(`\\${esc}`);
        predicates.push((c) => matchesParsedClassMember(c, members));
      } else {
        const lit = CONTROL_ESCAPE_MAP[esc] ?? esc;
        predicates.push((c) => c === lit);
      }
      continue;
    }
    if ('.([)*+?^'.includes(alt[0]!)) return undefined;
    const firstLit = alt[0]!;
    predicates.push((c) => c === firstLit);
  }
  return {
    canMatchChar: (ch: string) => predicates.some((p) => p(ch)),
  };
}

export function dedupeLeadStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/**
 * Collapses a finite set of non-empty strings to its minimal prefix-free roots
 * (dropping any string already prefixed by a shorter string in the same set),
 * bounded by `MAX_BRANCH_LEADS` (falling back to 1-char roots only if still over cap).
 */
export function collapseFinitePrefixes(values: readonly string[]): string[] {
  const nonEmpty = dedupeLeadStrings(values.filter((v) => v.length > 0)).sort(
    (a, b) => a.length - b.length,
  );
  const roots: string[] = [];
  for (const val of nonEmpty) {
    if (!roots.some((r) => val.startsWith(r))) {
      roots.push(val);
    }
  }
  if (roots.length <= MAX_BRANCH_LEADS) return roots;
  const singleChars = dedupeLeadStrings(roots.map((r) => r[0]!));
  return singleChars.length <= MAX_BRANCH_LEADS ? singleChars : ['*'];
}

export function concatLeadStrings(
  prefixes: readonly string[],
  suffixes: readonly string[],
  optionalSuffix: boolean,
): { readonly leads: string[]; readonly overflowed: boolean } {
  const effSuffixes = optionalSuffix ? dedupeLeadStrings(['', ...suffixes]) : suffixes;
  if (prefixes.length * effSuffixes.length > MAX_BRANCH_LEADS) {
    const prefixHasEmpty = prefixes.includes('');
    const suffixHasEmpty = effSuffixes.includes('');
    const nonEmptyPrefixes = prefixes.filter((p) => p.length > 0);
    const nonEmptySuffixes = effSuffixes.filter((s) => s.length > 0);
    const rootPool = prefixHasEmpty ? [...nonEmptyPrefixes, ...nonEmptySuffixes] : nonEmptyPrefixes;
    const collapsed = collapseFinitePrefixes(rootPool);
    const leads =
      prefixHasEmpty && suffixHasEmpty ? dedupeLeadStrings(['', ...collapsed]) : collapsed;
    return { leads, overflowed: true };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of prefixes) {
    for (const s of effSuffixes) {
      const combined = (p + s).slice(0, MAX_BRANCH_LEAD_LEN);
      if (!seen.has(combined)) {
        seen.add(combined);
        out.push(combined);
      }
    }
  }
  return { leads: out, overflowed: false };
}

function canRemainderStartNextRepetition(
  remainder: string,
  concrete: readonly BranchLead[],
  firstChars: ReadonlySet<string>,
): boolean {
  for (const candidate of concrete) {
    if (remainder.startsWith(candidate.text)) return true;
    if (
      candidate.text.startsWith(remainder) &&
      candidate.text.length > remainder.length &&
      firstChars.has(candidate.text[remainder.length]!)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a repeated group's finite branch leads can ambiguously overlap:
 * - Rejects empty/wildcard leads, exact duplicates across distinct branches,
 *   unguarded cross-branch prefix overlaps (`(?:a|ab)+`, `((?:a|b)|ab)+`),
 *   and same-branch optional-suffix overlaps whose remainder can genuinely continue
 *   into another repetition (`(aa?)+`, `(ab(?:c)?|cd|d)+`).
 * - Respects trailing positive lookahead guards (`(?=...)`) that prove two branches disjoint.
 */
export function hasOverlappingAlternationBranches(leads: readonly BranchLead[]): boolean {
  const concrete: BranchLead[] = [];
  const firstChars = new Set<string>();
  for (const lead of leads) {
    if (lead.text === '' || lead.text === '*') return true;
    firstChars.add(lead.text[0]!);
    concrete.push(lead);
  }
  for (let i = 0; i < concrete.length; i++) {
    const a = concrete[i]!;
    for (let j = i + 1; j < concrete.length; j++) {
      const b = concrete[j]!;
      if (a.text === b.text) {
        if (a.branchIndex !== b.branchIndex) return true;
        continue;
      }
      const shorter = a.text.length < b.text.length ? a : b;
      const longer = a.text.length < b.text.length ? b : a;
      if (!longer.text.startsWith(shorter.text)) continue;
      const remainder = longer.text.slice(shorter.text.length);
      if (shorter.lookaheadGuard && !shorter.lookaheadGuard.canMatchChar(remainder[0]!)) {
        continue;
      }
      if (shorter.branchIndex !== longer.branchIndex) return true;
      if (shorter.isPrefixOnly || longer.isPrefixOnly) continue;
      if (canRemainderStartNextRepetition(remainder, concrete, firstChars)) return true;
    }
  }
  return false;
}
