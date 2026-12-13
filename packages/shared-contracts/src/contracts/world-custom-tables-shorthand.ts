import type {
  CustomColumnDef as Col,
  CustomTableRow as Row,
  CustomWorldTableDef as Def,
  TableMutationViolation,
} from './world-custom-tables';
import { defaultColumnValue, recomputeComputedColumns } from './world-custom-tables';

export type CompactColumnPrimitive = 'num' | 'str' | 'bool' | 'enum' | 'list' | 'prog';
export type CustomTableMutationPolicy = 'tolerant_clamp' | 'strict';
export interface ClampedCellRecord {
  readonly opIndex?: number;
  readonly rowKey: string;
  readonly column: string;
  readonly rawValue: number;
  readonly clampedValue: number;
  readonly bound: 'min' | 'max';
  readonly limit: number;
}
export interface RejectedCustomTableOp {
  readonly opIndex: number;
  readonly op: unknown;
  readonly violations: readonly TableMutationViolation[];
}
export interface ConformRowAdjustment {
  readonly rowKey: string;
  readonly column: string;
  readonly kind:
    | 'filled_default'
    | 'coerced_type'
    | 'clamped_bound'
    | 'fallback_enum'
    | 'pruned_removed';
  readonly before: unknown;
  readonly after: unknown;
}
export interface ConformTableRowsResult {
  readonly rows: Row[];
  readonly adjustments: readonly ConformRowAdjustment[];
  readonly changed: boolean;
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
type Vals = Record<string, unknown>;
const isKey = (k: string) => KEY_RE.test(k) && !BAD_KEYS.has(k);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNumT = (t: Col['type']) =>
  t === 'number' || t === 'bounded_meter' || t === 'currency' || t === 'cooldown_timer';
const splitT = (s: string, r: string | RegExp) =>
  s.split(r).flatMap((x) => (x.trim() ? [x.trim()] : []));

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

function formatCol(c: Col): string {
  const u = c.unit ? `[${c.unit}]` : '';
  const ev = c.enumValues ?? [];
  const isB = ev.length === 2 && ev.includes('true') && ev.includes('false');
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
  else if (c.type === 'enum') spec = isB ? 'bool' : `enum(${ev.join('|')})`;
  else if (c.type === 'level_progress') {
    const p = [
      c.levelColRef && `lv->${c.levelColRef}`,
      c.levelThresholds?.join(','),
      c.expPerLevelFormula && `=${c.expPerLevelFormula}`,
    ].filter(Boolean);
    spec = p.length ? `prog(${p.join(';')})` : 'prog';
  }
  const dv = c.defaultValue;
  const ds = Array.isArray(dv)
    ? dv.join(',')
    : typeof dv !== 'object' && dv !== undefined
      ? String(dv)
      : '';
  const def = c.type !== 'computed_formula' && ds && !/\s|\|/.test(ds) ? `=${ds}` : '';
  return `${c.key}:${spec}${def}${c.label && c.label !== c.key ? ` ${c.label}` : ''}${c.locked ? '!locked' : ''}`;
}

/** 将完整 `CustomWorldTableDef` 投影为 1 行极简紧凑速写（喂给写手/提取器/query_world_tables）。 */
export function projectTableSchemaShorthand(def: Def): string {
  return def.columns.map(formatCol).join(' | ');
}

function parseSpec(key: string, raw: string, label: string, locked: boolean): Col | string {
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
    return vs.length ? mk('enum', { enumValues: vs }) : `列 '${key}' enum() 为空`;
  }
  const cm = spec.match(/^calc\((.+)\)$/);
  if (cm)
    return cm[1]!.trim().replace(/^=\s*/, '')
      ? mk('computed_formula', { formula: cm[1]!.trim().replace(/^=\s*/, '') })
      : `列 '${key}' calc() 为空`;
  if (spec === 'prog' || /^prog\(.+\)$/.test(spec)) {
    const col = mk('level_progress');
    for (const p of splitT(spec === 'prog' ? '' : spec.slice(5, -1), ';')) {
      if (p.startsWith('lv->')) {
        const ref = p.slice(4).trim();
        if (!isKey(ref)) return `列 '${key}' levelColRef 非法`;
        col.levelColRef = ref;
      } else if (p.startsWith('=') || p.startsWith('formula='))
        col.expPerLevelFormula = p.replace(/^(?:formula)?=\s*/, '').trim();
      else {
        const ns = p.split(',').map((x) => Number(x.trim()));
        if (ns.some((n) => !isNum(n) || n <= 0)) return `列 '${key}' prog 阈值非法`;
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
    if (hi.startsWith('@'))
      return isKey(hi.slice(1))
        ? mk('bounded_meter', { min, maxColRef: hi.slice(1) })
        : `列 '${key}' maxColRef 非法`;
    const max = Number(hi);
    return isNum(max) && max >= min ? mk('bounded_meter', { min, max }) : `列 '${key}' 范围非法`;
  }
  const nm = spec.match(/^num(?:>=(-?\d+(?:\.\d+)?))?(?:<=(-?\d+(?:\.\d+)?))?$/);
  if (nm) {
    const min = nm[1] !== undefined ? Number(nm[1]) : undefined;
    const max = nm[2] !== undefined ? Number(nm[2]) : undefined;
    if (min !== undefined && max !== undefined && max < min) return `列 '${key}' 范围非法`;
    if (min === 0 && max === undefined && !leadU && unit) return mk('currency', { min: 0 });
    return mk('number', {
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    });
  }
  return `列 '${key}' 类型速写 '${raw}' 无法识别`;
}

/** 将紧凑 6 类型速写字符串或键值映射解析为标准 `CustomColumnDef[]`（严守 COLUMN_KEY_RE 与防原型污染）。 */
export function parseTableColumnsShorthand(
  shorthand: string | Readonly<Record<string, string>>,
):
  | { readonly ok: true; readonly columns: Col[] }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const entries: string[] = [];
  if (typeof shorthand === 'string') {
    let from = 0;
    const cut = (end: number) => {
      const seg = shorthand.slice(from, end).trim();
      if (seg) entries.push(seg);
      from = end + 1;
    };
    scanTop(shorthand, (ch, i) => ((ch === '|' || ch === '\n') && cut(i), false));
    cut(shorthand.length);
  } else {
    for (const [k, v] of Object.entries(shorthand))
      entries.push(v.trim().startsWith(`${k}:`) ? v.trim() : `${k}:${v.trim()}`);
  }
  if (!entries.length) return { ok: false, errors: ['列速写不能为空'] };
  const columns: Col[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const ci = raw.indexOf(':');
    const key = ci > 0 ? raw.slice(0, ci).trim() : '';
    if (ci <= 0 || !isKey(key) || seen.has(key)) {
      errors.push(ci <= 0 ? `缺 ':'` : seen.has(key) ? `列键 '${key}' 重复` : `列键 '${key}' 非法`);
      continue;
    }
    seen.add(key);
    let rhs = raw.slice(ci + 1).trim();
    const locked = /(?:^|\s)!locked\b|!locked$/.test(rhs);
    if (locked) rhs = rhs.replace(/\s*!locked\b/g, '').trim();
    const ws = scanTop(rhs, (ch) => /\s/.test(ch));
    const head = ws >= 0 ? rhs.slice(0, ws).trim() : rhs;
    const eq = scanTop(head, (ch, i) => ch === '=' && head[i - 1] !== '>' && head[i - 1] !== '<');
    const col = parseSpec(
      key,
      eq >= 0 ? head.slice(0, eq) : head,
      ws >= 0 ? rhs.slice(ws + 1).trim() : key,
      locked,
    );
    if (typeof col === 'string') {
      errors.push(col);
      continue;
    }
    if (eq >= 0 && col.type !== 'computed_formula') {
      const dv = head.slice(eq + 1).trim();
      if (isNumT(col.type) || col.type === 'level_progress') {
        const n = Number(dv);
        if (!isNum(n) || (col.type === 'level_progress' && n < 0)) {
          errors.push(`列 '${key}' 默认值非法`);
          continue;
        }
        col.defaultValue = n;
      } else if (col.type === 'enum') {
        if (col.enumValues && !col.enumValues.includes(dv)) {
          errors.push(`列 '${key}' 默认值不在枚举内`);
          continue;
        }
        col.defaultValue = dv;
      } else if (col.type === 'tag_list') col.defaultValue = dv === '[]' ? [] : splitT(dv, ',');
      else col.defaultValue = /^["'].*["']$/.test(dv) && dv[0] === dv.at(-1) ? dv.slice(1, -1) : dv;
    }
    columns.push(col);
  }
  return errors.length ? { ok: false, errors } : { ok: true, columns };
}

function getBounds(c: Col, v: Vals, debt: boolean, cur: boolean): [number?, number?] {
  if (c.type === 'bounded_meter') {
    const hi = c.maxColRef ? v[c.maxColRef] : c.max;
    return [debt ? undefined : (c.min ?? 0), isNum(hi) ? hi : undefined];
  }
  if (c.type === 'cooldown_timer') return [0, undefined];
  if (c.type === 'currency') return [cur && !debt ? (c.min ?? 0) : undefined, undefined];
  return c.type === 'number' ? [debt ? undefined : c.min, c.max] : [undefined, undefined];
}

/** 仅对白名单数值列（`bounded_meter` / `cooldown_timer` / 显式有界 `number`）执行越界自动钳位。 */
export function clampTolerantRowCells(
  def: Def,
  rows: Row[],
  touched: ReadonlyMap<string, Set<string>>,
  debtCells: ReadonlySet<string>,
  globalDebt: boolean,
  opIndex?: number,
): ClampedCellRecord[] {
  const out: ClampedCellRecord[] = [];
  for (const row of rows) {
    const { rowKey } = row;
    if (!touched.has(rowKey)) continue;
    for (const col of def.columns) {
      const column = col.key;
      const rawValue = row.values[column];
      if (col.locked || !Object.hasOwn(row.values, column) || !isNum(rawValue)) continue;
      const debt = globalDebt || col.allowDebt === true || debtCells.has(`${rowKey}::${column}`);
      const [lo, hi] = getBounds(col, row.values, debt, false);
      const bound: 'min' | 'max' | null =
        lo !== undefined && rawValue < lo
          ? 'min'
          : hi !== undefined && rawValue > hi
            ? 'max'
            : null;
      if (!bound) continue;
      const limit = bound === 'min' ? lo! : hi!;
      const rec = { rowKey, column, rawValue, clampedValue: limit, bound, limit };
      out.push(opIndex !== undefined ? { opIndex, ...rec } : rec);
      row.values[column] = limit;
    }
  }
  return out;
}

function coerceCell(col: Col, v: unknown): [ConformRowAdjustment['kind'], unknown] | null {
  if (isNumT(col.type)) {
    if (isNum(v)) return null;
    const s = typeof v === 'string' ? v.trim() : '';
    if (s && isNum(Number(s))) return ['coerced_type', Number(s)];
    return ['coerced_type', typeof v === 'boolean' ? (v ? 1 : 0) : defaultColumnValue(col)];
  }
  if (col.type === 'text' && typeof v !== 'string')
    return ['coerced_type', v === null ? '' : Array.isArray(v) ? v.join('、') : String(v)];
  if (col.type === 'tag_list' && !Array.isArray(v)) {
    const arr = typeof v === 'string' ? splitT(v, /[,，、|]/) : v === null ? [] : [String(v)];
    return ['coerced_type', arr];
  }
  if (col.type === 'enum' && col.enumValues?.length) {
    const sv = typeof v === 'string' ? v : String(v ?? '');
    if (col.enumValues.includes(sv)) return typeof v !== 'string' ? ['coerced_type', sv] : null;
    const fb =
      typeof col.defaultValue === 'string' && col.enumValues.includes(col.defaultValue)
        ? col.defaultValue
        : col.enumValues[0]!;
    return ['fallback_enum', fb];
  }
  if (col.type === 'level_progress') {
    const o =
      typeof v === 'object' && v && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    const okObj = Boolean(o && typeof o.level === 'number' && typeof o.exp === 'number');
    if (col.levelColRef && (!isNum(v) || v < 0))
      return isNum(v)
        ? ['clamped_bound', 0]
        : ['coerced_type', okObj ? Math.max(0, o!.exp as number) : 0];
    if (!col.levelColRef && !okObj && (!isNum(v) || v < 0))
      return ['coerced_type', defaultColumnValue(col)];
  }
  return null;
}

/** 将存量行温和无损对齐至目标 `CustomWorldTableDef`（补默认列、安全转类型、钳位越界、回退失效枚举、移除已删列、重算公式列）。 */
export function conformTableRowsToDef(
  def: Def,
  rows: readonly Row[],
  options?: { readonly pruneRemovedColumns?: boolean },
): ConformTableRowsResult {
  const prune = options?.pruneRemovedColumns !== false;
  const keys = new Set(def.columns.map((c) => c.key));
  const nextRows = structuredClone([...rows]);
  const adjustments: ConformRowAdjustment[] = [];
  const snap = nextRows.map((r) => JSON.stringify(r.values));
  type Kind = ConformRowAdjustment['kind'];
  const add = (r: string, c: string, k: Kind, b: unknown, a: unknown) =>
    adjustments.push({ rowKey: r, column: c, kind: k, before: b, after: a });
  for (const row of nextRows) {
    if (prune)
      for (const k of Object.keys(row.values))
        if (!keys.has(k)) {
          add(row.rowKey, k, 'pruned_removed', row.values[k], undefined);
          delete row.values[k];
        }
    for (const col of def.columns) {
      if (col.type === 'computed_formula') continue;
      const before = row.values[col.key];
      const hit: [Kind, unknown] | null =
        !Object.hasOwn(row.values, col.key) || before === undefined
          ? ['filled_default', defaultColumnValue(col)]
          : coerceCell(col, before);
      if (hit) {
        row.values[col.key] = hit[1];
        add(row.rowKey, col.key, hit[0], before, hit[1]);
      }
    }
  }
  recomputeComputedColumns(def, nextRows);
  for (const row of nextRows) {
    for (const col of def.columns) {
      const v = row.values[col.key];
      if (!isNum(v)) continue;
      const [lo, hi] = getBounds(col, row.values, col.allowDebt === true, true);
      const cur = hi !== undefined && v > hi ? hi : lo !== undefined && v < lo ? lo : v;
      if (cur !== v) {
        row.values[col.key] = cur;
        add(row.rowKey, col.key, 'clamped_bound', v, cur);
      }
    }
  }
  recomputeComputedColumns(def, nextRows);
  const changed =
    adjustments.length > 0 || nextRows.some((r, i) => JSON.stringify(r.values) !== snap[i]);
  return { rows: nextRows, adjustments, changed };
}
