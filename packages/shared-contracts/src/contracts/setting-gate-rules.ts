import { z } from 'zod';

// P1-11：纯 AST 声明式设定/阶段门控规则引擎（无动态脚本或正则构造，防原型污染）
export const SETTING_GATE_MAX_EXPR_LENGTH = 512;
export const SETTING_GATE_MAX_AST_DEPTH = 24;
export const SETTING_GATE_MAX_RULES_PER_TARGET = 8;

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const BIN_PREC = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/']];
const TWO_OPS = new Set(['==', '!=', '<=', '>=', '&&', '||']);
const ESC: Record<string, string> = { n: '\n', t: '\t', r: '\r' };
const MATH1: Record<string, (n: number) => number> = {
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  abs: Math.abs,
};

export const settingGateRuleSchema = z.object({
  id: z.string().min(1).optional(),
  when: z.string().min(1).max(SETTING_GATE_MAX_EXPR_LENGTH),
  effect: z.enum(['activate', 'suppress']).default('activate'),
  defaultTableId: z.string().min(1).optional(),
  defaultRowKey: z.string().min(1).optional(),
  label: z.string().max(120).optional(),
});
export type SettingGateRule = z.infer<typeof settingGateRuleSchema>;

export interface CustomTableEvalRowSnapshot {
  readonly rowKey: string;
  readonly values: Readonly<Record<string, unknown>>;
}
export interface CustomTableEvalTableSnapshot {
  readonly tableId: string;
  readonly ownerSubjectId?: string;
  readonly rows: readonly CustomTableEvalRowSnapshot[];
}
export type CustomTableEvalSnapshotMap = ReadonlyMap<string, CustomTableEvalTableSnapshot>;

export interface SettingGateEvalResult {
  readonly evaluated: boolean;
  readonly active: boolean;
  readonly suppressed: boolean;
  readonly matchedLabels: readonly string[];
  readonly invalidExpressions: readonly string[];
}
export interface SettingGateEvalDefaults {
  readonly defaultTableId?: string;
  readonly defaultRowKey?: string;
  readonly subjectCardId?: string;
}
type StageGateTarget = {
  readonly activationCondition?: string;
  readonly activationGates?: readonly SettingGateRule[];
};
type TableSnapshotInput = {
  readonly tableId?: string;
  readonly ownerSubjectId?: string;
  readonly def?: { readonly tableId?: string; readonly ownerSubjectId?: string };
  readonly rows?: ReadonlyArray<{
    readonly rowKey: string;
    readonly values: Record<string, unknown>;
  }>;
};

const isSafeKey = (k: string): boolean => k.length > 0 && !FORBIDDEN_KEYS.has(k);
const asNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** 将自定义表列表规整为纯只读求值快照 Map（零 DB/FS 访问）。 */
export function buildCustomTableEvalSnapshot(
  tables: ReadonlyArray<TableSnapshotInput> | undefined,
): CustomTableEvalSnapshotMap {
  const map = new Map<string, CustomTableEvalTableSnapshot>();
  if (!Array.isArray(tables) || tables.length === 0) return map;
  for (const item of tables) {
    if (!item || typeof item !== 'object') continue;
    const rawId = item.def?.tableId ?? item.tableId;
    const tableId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!isSafeKey(tableId)) continue;
    const rawOwner = item.def?.ownerSubjectId ?? item.ownerSubjectId;
    const ownerSubjectId =
      typeof rawOwner === 'string' && rawOwner.trim() ? rawOwner.trim() : undefined;
    const rows: CustomTableEvalRowSnapshot[] = [];
    for (const row of Array.isArray(item.rows) ? item.rows : []) {
      if (!row || typeof row.rowKey !== 'string' || !isSafeKey(row.rowKey)) continue;
      if (!row.values || typeof row.values !== 'object' || Array.isArray(row.values)) continue;
      const safe = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(row.values)) if (isSafeKey(k)) safe[k] = v;
      rows.push({ rowKey: row.rowKey, values: safe });
    }
    map.set(tableId, { tableId, ...(ownerSubjectId ? { ownerSubjectId } : {}), rows });
  }
  return map;
}

type Token =
  | { k: 'lit'; v: number | string | boolean | null | undefined }
  | { k: 'id' | 'op' | 'p'; v: string };
const isDig = (c: number) => c >= 48 && c <= 57;
const isIdStart = (c: number) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (c >= 0x4e00 && c <= 0x9fff);

function tokenize(input: string): Token[] {
  if (typeof input !== 'string' || !input.trim()) throw new Error('表达式不能为空');
  if (input.length > SETTING_GATE_MAX_EXPR_LENGTH) throw new Error('表达式超长');
  const out: Token[] = [];
  for (let i = 0; i < input.length; ) {
    const c = input.charCodeAt(i);
    const ch = input[i];
    const isDec = ch === '.' && i + 1 < input.length && isDig(input.charCodeAt(i + 1));
    if (c === 32 || c === 9 || c === 10 || c === 13) i++;
    else if (!isDec && '()[],.'.includes(ch)) out.push({ k: 'p', v: input[i++] });
    else if (TWO_OPS.has(input.slice(i, i + 2))) {
      out.push({ k: 'op', v: input.slice(i, i + 2) });
      i += 2;
    } else if ('+-*/<>!'.includes(ch)) out.push({ k: 'op', v: input[i++] });
    else if (ch === "'" || ch === '"') {
      let s = '';
      let closed = false;
      for (i++; i < input.length; ) {
        if (input[i] === '\\' && i + 1 < input.length) {
          s += ESC[input[i + 1]] ?? input[i + 1];
          i += 2;
        } else if (input[i] === ch) {
          closed = true;
          i++;
          break;
        } else s += input[i++];
      }
      if (!closed) throw new Error('字符串未闭合');
      out.push({ k: 'lit', v: s });
    } else if (isDig(c) || isDec) {
      const start = i;
      let dot = false;
      while (i < input.length && (isDig(input.charCodeAt(i)) || (input[i] === '.' && !dot))) {
        if (input[i++] === '.') dot = true;
      }
      const raw = input.slice(start, i);
      const num = Number(raw);
      if (raw === '.' || raw.endsWith('.') || !Number.isFinite(num))
        throw new Error(`非法数字 '${raw}'`);
      if (i < input.length && (isIdStart(input.charCodeAt(i)) || input[i] === '.'))
        throw new Error('非法数字后缀');
      out.push({ k: 'lit', v: num });
    } else if (isIdStart(c)) {
      const start = i++;
      while (i < input.length && (isIdStart(input.charCodeAt(i)) || isDig(input.charCodeAt(i))))
        i++;
      const id = input.slice(start, i);
      out.push(
        id === 'true' || id === 'false'
          ? { k: 'lit', v: id === 'true' }
          : id === 'null' || id === 'undefined'
            ? { k: 'lit', v: id === 'null' ? null : undefined }
            : { k: 'id', v: id },
      );
    } else throw new Error(`非法字符 '${ch}'`);
  }
  return out;
}

function resolvePath(
  segs: readonly string[],
  snaps: CustomTableEvalSnapshotMap,
  d?: SettingGateEvalDefaults,
): unknown {
  if (segs.some((s) => !isSafeKey(s))) return undefined;
  const pick = (t?: CustomTableEvalTableSnapshot) =>
    !t
      ? undefined
      : ((d?.defaultRowKey ? t.rows.find((r) => r.rowKey === d.defaultRowKey) : undefined) ??
        (d?.subjectCardId ? t.rows.find((r) => r.rowKey === d.subjectCardId) : undefined) ??
        t.rows.find((r) => r.rowKey === 'default') ??
        t.rows[0]);
  let row: CustomTableEvalRowSnapshot | undefined;
  let col = segs[segs.length - 1];
  if (segs.length === 3) row = snaps.get(segs[0])?.rows.find((r) => r.rowKey === segs[1]);
  else if (segs.length === 2) row = pick(snaps.get(segs[0]));
  else {
    let table: CustomTableEvalTableSnapshot | undefined;
    if (d?.defaultTableId && isSafeKey(d.defaultTableId)) table = snaps.get(d.defaultTableId);
    else if (d?.subjectCardId) {
      const owned = [...snaps.values()].filter((c) => c.ownerSubjectId === d.subjectCardId);
      if (owned.length === 1) table = owned[0];
    }
    row = pick(table);
    col = segs[0];
  }
  return row && isSafeKey(col) && Object.hasOwn(row.values, col) ? row.values[col] : undefined;
}

function applyBin(op: string, l: unknown, r: unknown): unknown {
  if (op === '||' || op === '&&')
    return op === '||' ? Boolean(l) || Boolean(r) : Boolean(l) && Boolean(r);
  if (op === '==' || op === '!=')
    return l === undefined || r === undefined ? false : op === '==' ? l === r : l !== r;
  const ln = asNum(l);
  const rn = asNum(r);
  if (ln === undefined || rn === undefined) return '< <= > >='.includes(op) ? false : undefined;
  if ('< <= > >='.includes(op))
    return op === '<' ? ln < rn : op === '<=' ? ln <= rn : op === '>' ? ln > rn : ln >= rn;
  const out =
    op === '+' ? ln + rn : op === '-' ? ln - rn : op === '*' ? ln * rn : rn ? ln / rn : NaN;
  return Number.isFinite(out) ? out : undefined;
}

function evalBuiltin(name: string, a: readonly unknown[]): unknown {
  if (name === 'coalesce') return a.find((v) => v !== undefined && v !== null);
  if (name === 'exists' || name === 'len' || Object.hasOwn(MATH1, name)) {
    if (a.length !== 1) throw new Error(`${name} 仅接受 1 参`);
    if (name === 'exists') return a[0] !== undefined && a[0] !== null;
    if (name === 'len')
      return typeof a[0] === 'string' || Array.isArray(a[0]) ? a[0].length : undefined;
    const n = asNum(a[0]);
    return n === undefined ? undefined : MATH1[name](n);
  }
  if (name === 'contains') {
    if (a.length !== 2) throw new Error('contains 仅接受 2 参');
    const [box, item] = a;
    if (Array.isArray(box)) return box.includes(item);
    return typeof box === 'string' && typeof item === 'string' ? box.includes(item) : false;
  }
  if (name === 'min' || name === 'max') {
    const nums = a.map(asNum);
    if (nums.some((v) => v === undefined)) return undefined;
    return name === 'min' ? Math.min(...(nums as number[])) : Math.max(...(nums as number[]));
  }
  throw new Error(`禁止调用函数 '${name}'`);
}

function evalTokens(
  tokens: readonly Token[],
  snaps: CustomTableEvalSnapshotMap,
  d?: SettingGateEvalDefaults,
): unknown {
  let pos = 0;
  const peek = () => tokens[pos];
  const isP = (v: string) => peek()?.k === 'p' && peek()!.v === v;
  const next = () => {
    const t = tokens[pos++];
    if (!t) throw new Error('表达式意外结束');
    return t;
  };
  const expectP = (ch: string) => {
    const t = next();
    if (t.k !== 'p' || t.v !== ch) throw new Error(`缺少 ${ch}`);
  };
  const parseBin = (lvl: number, depth: number): unknown => {
    if (lvl >= BIN_PREC.length) return parseUnary(depth);
    let left = parseBin(lvl + 1, depth);
    while (peek()?.k === 'op' && BIN_PREC[lvl].includes(peek()!.v as string)) {
      left = applyBin(next().v as string, left, parseBin(lvl + 1, depth));
    }
    return left;
  };
  const parseUnary = (depth: number): unknown => {
    if (depth > SETTING_GATE_MAX_AST_DEPTH) throw new Error('嵌套深度超限');
    const t = peek();
    if (t?.k !== 'op' || !'+-!'.includes(t.v)) return parsePrimary(depth);
    next();
    const v = parseUnary(depth + 1);
    if (t.v === '!') return !v;
    const n = asNum(v);
    return n === undefined ? undefined : t.v === '-' ? -n : n;
  };
  const parsePrimary = (depth: number): unknown => {
    if (depth > SETTING_GATE_MAX_AST_DEPTH) throw new Error('嵌套深度超限');
    const t = next();
    if (t.k === 'lit') return t.v;
    if (t.k === 'p' && t.v === '(') {
      const v = parseBin(0, depth + 1);
      expectP(')');
      return v;
    }
    if (t.k !== 'id') throw new Error(`意外符号 '${t.k}'`);
    if (isP('(')) {
      next();
      if (isP(')')) throw new Error(`${t.v} 缺少参数`);
      const args: unknown[] = [];
      do args.push(parseBin(0, depth + 1));
      while (isP(',') && next());
      expectP(')');
      return evalBuiltin(t.v, args);
    }
    if (!isSafeKey(t.v)) throw new Error(`禁止访问原型键 '${t.v}'`);
    const segs = [t.v];
    while (isP('.') || isP('[')) {
      const dot = next().v === '.';
      const s = next();
      const seg = dot
        ? s.k === 'id'
          ? s.v
          : ''
        : s.k === 'lit' && typeof s.v === 'string'
          ? s.v
          : '';
      if (!isSafeKey(seg)) throw new Error(dot ? '路径成员非法' : '下标非法');
      if (!dot) expectP(']');
      segs.push(seg);
    }
    if (segs.length > 3) throw new Error('路径超过 3 段');
    return resolvePath(segs, snaps, d);
  };
  const val = parseBin(0, 0);
  if (pos < tokens.length) throw new Error(`多余符号 #${pos}`);
  return val;
}

/** 纯 AST 零 eval 校验并求值单条表达式（永不抛异常，非法语法或缺失路径返回 `{ ok, matched: false }`）。 */
export function evaluateSettingGateExpression(
  expr: string,
  snapshots: CustomTableEvalSnapshotMap,
  defaults?: SettingGateEvalDefaults,
): { readonly ok: boolean; readonly matched: boolean; readonly error?: string } {
  try {
    return { ok: true, matched: Boolean(evalTokens(tokenize(expr), snapshots, defaults)) };
  } catch (err) {
    return { ok: false, matched: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function evaluateRuleList(
  rules: readonly SettingGateRule[],
  subjectCardId: string | undefined,
  snapshots: CustomTableEvalSnapshotMap | undefined,
): SettingGateEvalResult {
  const matchedLabels: string[] = [];
  const invalidExpressions: string[] = [];
  if (!snapshots || rules.length === 0) {
    return { evaluated: false, active: true, suppressed: false, matchedLabels, invalidExpressions };
  }
  let hasActivate = false;
  let anyActivate = false;
  let suppressed = false;
  for (const r of rules.slice(0, SETTING_GATE_MAX_RULES_PER_TARGET)) {
    const res = evaluateSettingGateExpression(r.when, snapshots, {
      defaultTableId: r.defaultTableId,
      defaultRowKey: r.defaultRowKey,
      subjectCardId,
    });
    if (!res.ok) invalidExpressions.push(r.when);
    if (r.effect !== 'suppress') hasActivate = true;
    if (res.matched) {
      matchedLabels.push(r.label ?? r.id ?? r.when);
      if (r.effect === 'suppress') suppressed = true;
      else anyActivate = true;
    }
  }
  const active = !suppressed && (!hasActivate || anyActivate);
  return { evaluated: true, active, suppressed, matchedLabels, invalidExpressions };
}

export function evaluateCardActivationGates(
  card: { readonly id?: string; readonly activationGates?: readonly SettingGateRule[] },
  snapshots: CustomTableEvalSnapshotMap | undefined,
): SettingGateEvalResult {
  return evaluateRuleList(card.activationGates ?? [], card.id, snapshots);
}
export function hasStageActivateGate(stage: StageGateTarget): boolean {
  return Boolean(
    stage.activationCondition?.trim() ||
      stage.activationGates?.some((r) => r.effect !== 'suppress'),
  );
}
export function evaluateStageActivationGates(
  stage: StageGateTarget,
  card: { readonly id?: string },
  snapshots: CustomTableEvalSnapshotMap | undefined,
): SettingGateEvalResult {
  const cond = stage.activationCondition?.trim();
  const rules: SettingGateRule[] = [
    ...(cond ? [{ when: cond, effect: 'activate' as const, label: 'activationCondition' }] : []),
    ...(Array.isArray(stage.activationGates) ? stage.activationGates : []),
  ];
  return evaluateRuleList(rules, card.id, snapshots);
}
