import type { CustomColumnDef as Col, CustomWorldTableDef as Def } from '@closure/shared-contracts';
import type { Translate } from '../worldLabels';

/**
 * Pure renderer-safe mirror of `packages/shared-contracts/src/contracts/world-custom-tables-shorthand.ts`
 * (since `browser-index.ts` exports types only for that module). Keeps exact parity for:
 * - `num>=0[unit]` -> `currency`
 * - quoted string default stripping
 * - `level_progress` thresholds/ref/formula & `defaultValue` projection
 * - structured error codes (localized in UI via `t(...)`, zero hardcoded prose)
 */
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const isKey = (k: string) => KEY_RE.test(k) && !BAD_KEYS.has(k);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const splitT = (s: string, r: string | RegExp) =>
  s.split(r).flatMap((x) => (x.trim() ? [x.trim()] : []));

export type ShorthandParseErrorCode =
  | 'empty'
  | 'missing_colon'
  | 'duplicate_key'
  | 'invalid_key'
  | 'enum_empty'
  | 'calc_empty'
  | 'invalid_level_ref'
  | 'invalid_prog_thresholds'
  | 'invalid_max_ref'
  | 'invalid_range'
  | 'unknown_spec'
  | 'invalid_default';

export interface ShorthandParseError {
  colIndex: number;
  code: ShorthandParseErrorCode;
  key?: string;
  raw?: string;
}

function scanTop(s: string, cb: (ch: string, i: number) => boolean): number {
  for (let i = 0, p = 0, b = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '(') p++;
    else if (ch === ')' && p > 0) p--;
    else if (ch === '[') b++;
    else if (ch === ']' && b > 0) b--;
    else if (p === 0 && b === 0 && cb(ch, i)) return i;
  }
  return -1;
}

function parseSpec(
  key: string,
  raw: string,
  label: string,
  locked: boolean,
): Col | ShorthandParseErrorCode {
  const s0 = raw.trim();
  const leadU = s0.match(/^num\[([^\]]+)\](.*)$/);
  const um = leadU ? null : s0.match(/\[([^\]]+)\]$/);
  const unit = (leadU?.[1] ?? um?.[1])?.trim();
  const spec = leadU ? `num${leadU[2]!.trim()}` : um ? s0.slice(0, um.index).trim() : s0;
  const mk = (type: Col['type'], ex?: Partial<Col>): Col => {
    const c: Col = { key, label: label || key, type, overflowCarry: true, ...ex };
    if (locked) c.locked = true;
    if (unit && type !== 'cooldown_timer') c.unit = unit;
    return c;
  };
  if (spec === 'str' || spec === 'text') return mk('text');
  if (spec === 'list' || spec === 'tag_list' || spec === 'tags') return mk('tag_list');
  if (spec === 'bool' || spec === 'boolean') return mk('enum', { enumValues: ['true', 'false'] });
  if (spec === 'num:cd' || spec === 'cd' || spec === 'cooldown')
    return mk('cooldown_timer', unit ? { min: 0, cooldownUnit: unit } : { min: 0 });
  const em = spec.match(/^enum\((.+)\)$/);
  if (em) {
    const vs = splitT(em[1]!, em[1]!.includes('|') ? '|' : ',');
    return vs.length ? mk('enum', { enumValues: vs }) : 'enum_empty';
  }
  const cm = spec.match(/^calc\((.+)\)$/);
  if (cm) {
    const formula = cm[1]!.trim().replace(/^=\s*/, '');
    return formula ? mk('computed_formula', { formula }) : 'calc_empty';
  }
  if (spec === 'prog' || /^prog\(.+\)$/.test(spec)) {
    const col = mk('level_progress');
    for (const p of splitT(spec === 'prog' ? '' : spec.slice(5, -1), ';')) {
      if (p.startsWith('lv->')) {
        const ref = p.slice(4).trim();
        if (!isKey(ref)) return 'invalid_level_ref';
        col.levelColRef = ref;
      } else if (p.startsWith('=') || p.startsWith('formula=')) {
        col.expPerLevelFormula = p.replace(/^(?:formula)?=\s*/, '').trim();
      } else {
        const ns = p.split(',').map((x) => Number(x.trim()));
        if (ns.some((n) => !isNum(n) || n <= 0)) return 'invalid_prog_thresholds';
        col.levelThresholds = ns;
      }
    }
    return col;
  }
  const crm = spec.match(/^currency(?:\((debt)\)|>=(-?\d+(?:\.\d+)?))?$/);
  if (crm)
    return mk('currency', crm[1] ? { allowDebt: true } : { min: crm[2] ? Number(crm[2]) : 0 });
  const mm = spec.match(/^num\(\s*(-?\d+(?:\.\d+)?)\s*\.\.\s*(@?[A-Za-z0-9_.-]+)\s*\)$/);
  if (mm) {
    const min = Number(mm[1]);
    const hi = mm[2]!;
    if (hi.startsWith('@')) {
      return isKey(hi.slice(1))
        ? mk('bounded_meter', { min, maxColRef: hi.slice(1) })
        : 'invalid_max_ref';
    }
    const max = Number(hi);
    return isNum(max) && max >= min ? mk('bounded_meter', { min, max }) : 'invalid_range';
  }
  const nm = spec.match(/^num(?:>=(-?\d+(?:\.\d+)?))?(?:<=(-?\d+(?:\.\d+)?))?$/);
  if (nm) {
    const min = nm[1] !== undefined ? Number(nm[1]) : undefined;
    const max = nm[2] !== undefined ? Number(nm[2]) : undefined;
    if (min !== undefined && max !== undefined && max < min) return 'invalid_range';
    if (min === 0 && max === undefined && !leadU && unit) return mk('currency', { min: 0 });
    return mk('number', {
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    });
  }
  return 'unknown_spec';
}

export function parseShorthandPreview(
  shorthand: string,
): { ok: true; columns: Col[] } | { ok: false; errors: ShorthandParseError[] } {
  const entries: string[] = [];
  let from = 0;
  const cut = (end: number) => {
    const seg = shorthand.slice(from, end).trim();
    if (seg) entries.push(seg);
    from = end + 1;
  };
  scanTop(shorthand, (ch, i) => ((ch === '|' || ch === '\n') && cut(i), false));
  cut(shorthand.length);
  if (!entries.length) return { ok: false, errors: [{ colIndex: 0, code: 'empty' }] };

  const columns: Col[] = [];
  const errors: ShorthandParseError[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i]!;
    const ci = raw.indexOf(':');
    const key = ci > 0 ? raw.slice(0, ci).trim() : '';
    if (ci <= 0 || !isKey(key) || seen.has(key)) {
      errors.push({
        colIndex: i + 1,
        code: ci <= 0 ? 'missing_colon' : seen.has(key) ? 'duplicate_key' : 'invalid_key',
        key: key || undefined,
      });
      continue;
    }
    seen.add(key);
    let rhs = raw.slice(ci + 1).trim();
    const locked = /(?:^|\s)!locked\b|!locked$/.test(rhs);
    if (locked) rhs = rhs.replace(/\s*!locked\b/g, '').trim();
    const ws = scanTop(rhs, (ch) => /\s/.test(ch));
    const head = ws >= 0 ? rhs.slice(0, ws).trim() : rhs;
    const eq = scanTop(
      head,
      (ch, idx) => ch === '=' && head[idx - 1] !== '>' && head[idx - 1] !== '<',
    );
    const rawSpec = eq >= 0 ? head.slice(0, eq) : head;
    const col = parseSpec(key, rawSpec, ws >= 0 ? rhs.slice(ws + 1).trim() : key, locked);
    if (typeof col === 'string') {
      errors.push({ colIndex: i + 1, code: col, key, raw: rawSpec });
      continue;
    }
    if (eq >= 0 && col.type !== 'computed_formula') {
      const dv = head.slice(eq + 1).trim();
      if (
        col.type === 'number' ||
        col.type === 'bounded_meter' ||
        col.type === 'currency' ||
        col.type === 'cooldown_timer' ||
        col.type === 'level_progress'
      ) {
        const n = Number(dv);
        if (!isNum(n) || (col.type === 'level_progress' && n < 0)) {
          errors.push({ colIndex: i + 1, code: 'invalid_default', key, raw: dv });
          continue;
        }
        col.defaultValue = n;
      } else if (col.type === 'enum') {
        if (col.enumValues && !col.enumValues.includes(dv)) {
          errors.push({ colIndex: i + 1, code: 'invalid_default', key, raw: dv });
          continue;
        }
        col.defaultValue = dv;
      } else if (col.type === 'tag_list') {
        col.defaultValue = dv === '[]' ? [] : splitT(dv, ',');
      } else {
        col.defaultValue = /^["'].*["']$/.test(dv) && dv[0] === dv.at(-1) ? dv.slice(1, -1) : dv;
      }
    }
    columns.push(col);
  }
  return errors.length ? { ok: false, errors } : { ok: true, columns };
}

export function formatTableShorthandLine(def: Def): string {
  return def.columns
    .map((c) => {
      const u = c.unit ? `[${c.unit}]` : '';
      const ev = c.enumValues ?? [];
      const isBool = ev.length === 2 && ev.includes('true') && ev.includes('false');
      let spec = `num${u}${c.min !== undefined ? `>=${c.min}` : ''}${c.max !== undefined ? `<=${c.max}` : ''}`;
      if (c.type === 'text') spec = 'str';
      else if (c.type === 'tag_list') spec = 'list';
      else if (c.type === 'cooldown_timer')
        spec = `num:cd${c.cooldownUnit ? `[${c.cooldownUnit}]` : ''}`;
      else if (c.type === 'computed_formula') spec = `calc(=${c.formula ?? '0'})`;
      else if (c.type === 'currency')
        spec = `currency${c.allowDebt ? '(debt)' : c.min ? `>=${c.min}` : ''}${u}`;
      else if (c.type === 'bounded_meter')
        spec = `num(${c.min ?? 0}..${c.maxColRef ? `@${c.maxColRef}` : (c.max ?? 100)})${u}`;
      else if (c.type === 'enum') spec = isBool ? 'bool' : `enum(${ev.join('|')})`;
      else if (c.type === 'level_progress') {
        const parts = [
          c.levelColRef && `lv->${c.levelColRef}`,
          c.levelThresholds?.join(','),
          c.expPerLevelFormula && `=${c.expPerLevelFormula}`,
        ].filter(Boolean);
        spec = parts.length ? `prog(${parts.join(';')})` : 'prog';
      }
      const dv = c.defaultValue;
      const ds = Array.isArray(dv)
        ? dv.join(',')
        : typeof dv !== 'object' && dv !== undefined
          ? String(dv)
          : '';
      const defSuffix = c.type !== 'computed_formula' && ds && !/\s|\|/.test(ds) ? `=${ds}` : '';
      return `${c.key}:${spec}${defSuffix}${c.label && c.label !== c.key ? ` ${c.label}` : ''}${c.locked ? '!locked' : ''}`;
    })
    .join(' | ');
}

export function plainShorthandTypeLabel(col: Col, t: Translate): string {
  const isBool =
    col.type === 'enum' &&
    Array.isArray(col.enumValues) &&
    col.enumValues.length === 2 &&
    col.enumValues.includes('true') &&
    col.enumValues.includes('false');
  if (isBool) return t('worldSandbox.tables.typeShortBool');
  const map: Record<Col['type'], string> = {
    text: 'worldSandbox.tables.typeShortText',
    number: 'worldSandbox.tables.typeShortNum',
    bounded_meter: 'worldSandbox.tables.typeShortNum',
    currency: 'worldSandbox.tables.typeShortCurrency',
    enum: 'worldSandbox.tables.typeShortEnum',
    tag_list: 'worldSandbox.tables.typeShortList',
    cooldown_timer: 'worldSandbox.tables.typeShortCooldown',
    level_progress: 'worldSandbox.tables.typeShortProg',
    computed_formula: 'worldSandbox.tables.typeShortFormula',
  };
  return t(map[col.type]);
}

export function summarizeColumnExtra(col: Col): string {
  const parts: string[] = [];
  if (col.min !== undefined || col.max !== undefined) {
    parts.push(`${col.min ?? '-∞'} .. ${col.max ?? '+∞'}`);
  }
  if (col.maxColRef) parts.push(`<= @${col.maxColRef}`);
  if (col.enumValues?.length && !(col.enumValues.length === 2 && col.enumValues.includes('true'))) {
    parts.push(col.enumValues.join(' / '));
  }
  if (col.unit) parts.push(col.unit);
  if (col.formula) parts.push(`= ${col.formula}`);
  if (col.levelThresholds?.length) parts.push(col.levelThresholds.join(', '));
  if (col.locked) parts.push('locked');
  return parts.join(' · ') || '—';
}
