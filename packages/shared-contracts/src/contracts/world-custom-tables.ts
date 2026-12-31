import { z } from 'zod';
import {
  clampTolerantRowCells,
  conformTableRowsToDef,
  type ClampedCellRecord,
  type CustomTableMutationPolicy,
  type RejectedCustomTableOp,
} from './world-custom-tables-shorthand';

// ── M6：自定义世界系统表与纯代码算术引擎契约（Wave 7）──
//
// 范式判据（ADR-3）：
// - 系统数值计算、经验进位、冷却递减、不变量硬约束（防透支/锁/上限）与派生公式列
//   全部由本模块纯代码 AST 求值器与投影器执行，禁止大模型心算与 eval/Function。
// - 正文内联渲染遵循结构触发纪律（仅首次觉醒/大突破/完整情节单元边界渲染 Full HUD，
//   常规流水只渲染 1~2 行 Compact Toast）。

// ── 基础分类与形态 ──

export const customTableCategorySchema = z.enum([
  'system_panel',
  'inventory_ledger',
  'quest_board',
  'attribute_sheet',
  'faction_economy',
  'rule_tracker',
]);
export type CustomTableCategory = z.infer<typeof customTableCategorySchema>;

export const customTableModeSchema = z.enum(['singleton_kv', 'multi_row', 'append_ledger']);
export type CustomTableMode = z.infer<typeof customTableModeSchema>;

export const customColumnTypeSchema = z.enum([
  'number',
  'bounded_meter',
  'level_progress',
  'currency',
  'enum',
  'text',
  'tag_list',
  'cooldown_timer',
  'computed_formula',
]);
export type CustomColumnType = z.infer<typeof customColumnTypeSchema>;

const COLUMN_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_COLUMN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const columnKeySchema = z
  .string()
  .regex(COLUMN_KEY_RE, '列键名须为字母/下划线开头的标识符')
  .refine((k) => !FORBIDDEN_COLUMN_KEYS.has(k), '列键名不能使用保留原型属性名');

export const customColumnDefSchema = z.object({
  key: columnKeySchema,
  label: z.string().min(1),
  type: customColumnTypeSchema,
  unit: z.string().optional(),
  defaultValue: z.unknown().optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  maxColRef: z.string().min(1).optional(),
  allowDebt: z.boolean().optional(),
  enumValues: z.array(z.string().min(1)).optional(),
  /** 逐级升级所需经验阈值（levelThresholds[0] = Lv.1→Lv.2 阈值）。 */
  levelThresholds: z.array(z.number().finite().positive()).optional(),
  /** 动态经验阈值公式（如 `level * 100`，可使用 `level` 及同行数值列）。 */
  expPerLevelFormula: z.string().max(256).optional(),
  levelColRef: z.string().min(1).optional(),
  maxLevel: z.number().int().positive().optional(),
  overflowCarry: z.boolean().default(true),
  cooldownUnit: z.string().optional(),
  formula: z.string().max(512).optional(),
  precision: z.number().int().min(0).max(8).optional(),
  required: z.boolean().optional(),
  hiddenWhenZero: z.boolean().optional(),
  locked: z.boolean().optional(),
  description: z.string().optional(),
});
export type CustomColumnDef = z.infer<typeof customColumnDefSchema>;
export type CustomColumnDefInput = z.input<typeof customColumnDefSchema>;

// ── 表级不变量约束 ──

const optNonEmpty = z.string().min(1).optional();
const optStr = z.string().optional();
const invBase = { id: optNonEmpty, message: optStr };
const opBase = { rowKey: optNonEmpty, reason: optStr };
const reqStr = z.string().min(1);

export const tableInvariantSchema = z.discriminatedUnion('kind', [
  z.object({
    ...invBase,
    kind: z.literal('min'),
    column: reqStr,
    min: z.number().finite(),
    allowDebt: z.boolean().optional(),
  }),
  z.object({ ...invBase, kind: z.literal('max'), column: reqStr, max: z.number().finite() }),
  z.object({
    ...invBase,
    kind: z.literal('maxColRef'),
    column: reqStr,
    maxColRef: reqStr,
    min: z.number().finite().optional(),
  }),
  z.object({
    ...invBase,
    kind: z.literal('monotonic'),
    column: reqStr,
    direction: z
      .enum(['non_decreasing', 'non_increasing', 'strict_increasing', 'strict_decreasing'])
      .default('non_decreasing'),
  }),
  z.object({
    ...invBase,
    kind: z.literal('requireUnlockedCol'),
    column: reqStr,
    unlockedCol: reqStr,
    expectedValue: z.unknown().default(true),
  }),
  z.object({
    ...invBase,
    kind: z.literal('cooldown_ready'),
    column: reqStr,
    watchedColumns: z.array(reqStr).optional(),
  }),
  z.object({ ...invBase, kind: z.literal('assertion'), expr: z.string().min(1).max(512) }),
]);
export type TableInvariant = z.infer<typeof tableInvariantSchema>;
export type TableInvariantInput = z.input<typeof tableInvariantSchema>;

// ── 正文内联渲染规范 ──

export const inlineRenderSpecSchema = z.object({
  fullTemplate: z.string().min(1),
  compactDeltaTemplate: z.string().min(1),
  omitZeroOrEmpty: z.boolean().default(true),
  maxRowsInFull: z.number().int().positive().optional(),
  titleTemplate: z.string().optional(),
});
export type InlineRenderSpec = z.infer<typeof inlineRenderSpecSchema>;

/** Wave 8B：自定义世界系统表区域空间绑定（Additive Optional，用于 Atlas 热力角标与微观战术包投影）。 */
export const customTableSpatialBindingSchema = z.object({
  enabled: z.boolean().default(true),
  /** 行键即 locationId/objectId，或指定某一列作为地点引用键。 */
  locationColumnKey: z.string().min(1).optional(),
  /** 要在地图地块角标/战术包展示的核心数值列（如 ['garrison', 'tax_rate', 'aura_density']）。 */
  overlayColumnKeys: z.array(z.string().min(1)).max(8).optional(),
  /** 用于地图热力/色阶渲染的主指标列。 */
  primaryMetricKey: z.string().min(1).optional(),
});
export type CustomTableSpatialBinding = z.infer<typeof customTableSpatialBindingSchema>;
export type CustomTableSpatialBindingInput = z.input<typeof customTableSpatialBindingSchema>;

export const customWorldTableDefSchema = z.object({
  tableId: z.string().min(1),
  schemaVersion: z.number().int().positive().default(1),
  name: z.string().min(1),
  category: customTableCategorySchema,
  mode: customTableModeSchema,
  ownerSubjectId: z.string().min(1).optional(),
  primaryKeyColumn: z.string().min(1).default('id'),
  columns: z.array(customColumnDefSchema).min(1),
  invariants: z.array(tableInvariantSchema).default([]),
  inlineRender: inlineRenderSpecSchema.optional(),
  spatialBinding: customTableSpatialBindingSchema.optional(),
  promptTier: z.enum(['core', 'scene_brief', 'tool_only']).default('scene_brief'),
  description: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type CustomWorldTableDef = z.infer<typeof customWorldTableDefSchema>;
export type CustomWorldTableDefInput = z.input<typeof customWorldTableDefSchema>;

export const customTableRowSchema = z.object({
  rowKey: z.string().min(1),
  values: z.record(z.string(), z.unknown()),
});
export type CustomTableRow = z.infer<typeof customTableRowSchema>;

// ── 有界操作 Ops 与变更流水 ──

export const customTableQuestRewardSchema = z.object({
  column: z.string().min(1),
  amount: z.number().finite().optional(),
  value: z.unknown().optional(),
  targetRowKey: z.string().min(1).optional(),
});

const opNumBase = {
  ...opBase,
  column: reqStr,
  amount: z.number().finite(),
  allowDebt: z.boolean().optional(),
};
export const customTableOpSchema = z.discriminatedUnion('op', [
  z.object({ ...opNumBase, op: z.literal('add') }),
  z.object({ ...opNumBase, op: z.literal('subtract') }),
  z.object({
    ...opBase,
    op: z.literal('set'),
    column: reqStr,
    value: z.unknown(),
    allowDebt: z.boolean().optional(),
    forceCooldownOverride: z.boolean().optional(),
  }),
  z.object({
    ...opBase,
    op: z.literal('unlock'),
    column: reqStr.default('unlocked'),
    value: z.unknown().default(true),
  }),
  z.object({
    ...opBase,
    op: z.literal('lock'),
    column: reqStr.default('unlocked'),
    value: z.unknown().default(false),
  }),
  z.object({
    op: z.literal('complete_quest'),
    rowKey: reqStr,
    statusColumn: reqStr.default('status'),
    completedValue: reqStr.default('completed'),
    rewards: z.array(customTableQuestRewardSchema).optional(),
    reason: optStr,
  }),
  z.object({
    ...opBase,
    op: z.literal('advance_exp'),
    expColumn: reqStr,
    levelColumn: optNonEmpty,
    expDelta: z.number().finite().nonnegative(),
    overflowCarry: z.boolean().optional(),
  }),
  z.object({
    ...opBase,
    op: z.literal('tick_cooldown'),
    column: optNonEmpty,
    steps: z.number().finite().positive().default(1),
  }),
  z.object({
    op: z.literal('upsert_row'),
    rowKey: reqStr,
    values: z.record(z.string(), z.unknown()),
    reason: optStr,
  }),
  z.object({ op: z.literal('remove_row'), rowKey: reqStr, reason: optStr }),
  z.object({
    op: z.literal('upgrade_schema'),
    nextSchemaVersion: z.number().int().positive(),
    addColumns: z.array(customColumnDefSchema).optional(),
    renameColumns: z.array(z.object({ from: z.string().min(1), to: columnKeySchema })).optional(),
    removeColumns: z.array(z.string().min(1)).optional(),
    updateInvariants: z.array(tableInvariantSchema).optional(),
    backfillValues: z.record(z.string(), z.unknown()).optional(),
    reason: z.string().optional(),
  }),
]);
export type CustomTableOp = z.infer<typeof customTableOpSchema>;
export type CustomTableOpInput = z.input<typeof customTableOpSchema>;

export const customTableCellChangeSchema = z.object({
  rowKey: z.string().min(1),
  column: z.string().min(1),
  before: z.unknown(),
  after: z.unknown(),
  op: z.string().min(1),
});
export type CustomTableCellChange = z.infer<typeof customTableCellChangeSchema>;

export const customTableDeltaRecordSchema = z.object({
  id: z.string().min(1),
  tableId: z.string().min(1),
  schemaVersion: z.number().int().positive(),
  episodeId: z.string().min(1).optional(),
  storyTime: z.number().int().optional(),
  generation: z.number().int().nonnegative().optional(),
  ops: z.array(customTableOpSchema),
  changes: z.array(customTableCellChangeSchema),
  beforeRows: z.array(customTableRowSchema),
  afterRows: z.array(customTableRowSchema),
  dryRun: z.boolean().default(false),
  createdAt: z.string().optional(),
});
export type CustomTableDeltaRecord = z.infer<typeof customTableDeltaRecordSchema>;

// ── 安全纯代码公式 & 断言 AST 解析求值器（零 eval / 零 Function）──

const MAX_EXPR_LENGTH = 512;
const MAX_AST_DEPTH = 32;
const FORMULA_FUNCTIONS = new Set(['min', 'max', 'floor', 'ceil', 'round']);

type Token =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'ident'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'paren'; value: '(' | ')' }
  | { kind: 'comma' };

function tokenizeExpression(input: string, allowComparisons: boolean): Token[] {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('表达式不能为空');
  }
  if (input.length > MAX_EXPR_LENGTH) {
    throw new Error(`表达式长度超过上限（>${MAX_EXPR_LENGTH} 字符）`);
  }

  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'paren', value: ch });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i++;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }

    if (allowComparisons) {
      const two = input.slice(i, i + 2);
      if (
        two === '==' ||
        two === '!=' ||
        two === '<=' ||
        two === '>=' ||
        two === '&&' ||
        two === '||'
      ) {
        tokens.push({ kind: 'op', value: two });
        i += 2;
        continue;
      }
      if (ch === '<' || ch === '>' || ch === '!') {
        tokens.push({ kind: 'op', value: ch });
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i++;
        let str = '';
        let closed = false;
        while (i < input.length) {
          if (input[i] === '\\' && i + 1 < input.length) {
            str += input[i + 1];
            i += 2;
            continue;
          }
          if (input[i] === quote) {
            closed = true;
            i++;
            break;
          }
          str += input[i++];
        }
        if (!closed) throw new Error('字符串字面量未闭合');
        tokens.push({ kind: 'string', value: str });
        continue;
      }
    }

    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < input.length && /[0-9]/.test(input[i + 1]))) {
      const slice = input.slice(i);
      const match = slice.match(/^(?:\d+(?:\.\d+)?|\.\d+)/);
      if (!match) throw new Error(`非法数字字面量（位置 ${i}）`);
      const num = Number(match[0]);
      if (!Number.isFinite(num)) throw new Error(`数值超出有限范围（${match[0]}）`);
      // 拒绝紧随数字后的字母（如 0x10 / 1e999 / 12abc）
      const nextChar = input[i + match[0].length];
      if (nextChar !== undefined && /[A-Za-z_.]/.test(nextChar)) {
        throw new Error(`非法数字后缀（位置 ${i}）`);
      }
      tokens.push({ kind: 'number', value: num });
      i += match[0].length;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const match = input.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/)!;
      const ident = match[0];
      if (allowComparisons && (ident === 'true' || ident === 'false')) {
        tokens.push({ kind: 'boolean', value: ident === 'true' });
      } else {
        tokens.push({ kind: 'ident', value: ident });
      }
      i += ident.length;
      continue;
    }

    throw new Error(`表达式包含非法字符 '${ch}'（位置 ${i}）`);
  }

  return tokens;
}

class SafeExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly vars: Readonly<Record<string, unknown>>,
    private readonly allowComparisons: boolean,
  ) {}

  parse(): unknown {
    const val = this.allowComparisons ? this.parseOr(0) : this.parseAddSub(0);
    if (this.pos < this.tokens.length) {
      throw new Error(`表达式末尾存在多余符号（token #${this.pos}）`);
    }
    return val;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    const tok = this.tokens[this.pos++];
    if (!tok) throw new Error('表达式意外结束');
    return tok;
  }

  private checkDepth(depth: number): void {
    if (depth > MAX_AST_DEPTH) {
      throw new Error(`表达式嵌套深度超过上限（>${MAX_AST_DEPTH}）`);
    }
  }

  private parseOr(depth: number): unknown {
    this.checkDepth(depth);
    let left = this.parseAnd(depth + 1);
    while (this.peek()?.kind === 'op' && (this.peek() as { value: string }).value === '||') {
      this.consume();
      const right = this.parseAnd(depth + 1);
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  private parseAnd(depth: number): unknown {
    this.checkDepth(depth);
    let left = this.parseEquality(depth + 1);
    while (this.peek()?.kind === 'op' && (this.peek() as { value: string }).value === '&&') {
      this.consume();
      const right = this.parseEquality(depth + 1);
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  private parseEquality(depth: number): unknown {
    this.checkDepth(depth);
    let left = this.parseRelational(depth + 1);
    while (
      this.peek()?.kind === 'op' &&
      ((this.peek() as { value: string }).value === '==' ||
        (this.peek() as { value: string }).value === '!=')
    ) {
      const op = (this.consume() as { value: string }).value;
      const right = this.parseRelational(depth + 1);
      left = op === '==' ? left === right : left !== right;
    }
    return left;
  }

  private parseRelational(depth: number): unknown {
    this.checkDepth(depth);
    let left = this.parseAddSub(depth + 1);
    while (
      this.peek()?.kind === 'op' &&
      ['<', '<=', '>', '>='].includes((this.peek() as { value: string }).value)
    ) {
      const op = (this.consume() as { value: string }).value;
      const right = this.parseAddSub(depth + 1);
      const l = requireFiniteNumber(left, op);
      const r = requireFiniteNumber(right, op);
      if (op === '<') left = l < r;
      else if (op === '<=') left = l <= r;
      else if (op === '>') left = l > r;
      else left = l >= r;
    }
    return left;
  }

  private parseAddSub(depth: number): unknown {
    this.checkDepth(depth);
    let left = this.parseMulDiv(depth + 1);
    while (
      this.peek()?.kind === 'op' &&
      ((this.peek() as { value: string }).value === '+' ||
        (this.peek() as { value: string }).value === '-')
    ) {
      const op = (this.consume() as { value: string }).value;
      const right = this.parseMulDiv(depth + 1);
      const l = requireFiniteNumber(left, op);
      const r = requireFiniteNumber(right, op);
      const next = op === '+' ? l + r : l - r;
      if (!Number.isFinite(next)) throw new Error('算术结果溢出');
      left = next;
    }
    return left;
  }

  private parseMulDiv(depth: number): unknown {
    this.checkDepth(depth);
    let left = this.parseUnary(depth + 1);
    while (
      this.peek()?.kind === 'op' &&
      ((this.peek() as { value: string }).value === '*' ||
        (this.peek() as { value: string }).value === '/')
    ) {
      const op = (this.consume() as { value: string }).value;
      const right = this.parseUnary(depth + 1);
      const l = requireFiniteNumber(left, op);
      const r = requireFiniteNumber(right, op);
      if (op === '/' && r === 0) throw new Error('公式存在除零错误');
      const next = op === '*' ? l * r : l / r;
      if (!Number.isFinite(next)) throw new Error('算术结果溢出');
      left = next;
    }
    return left;
  }

  private parseUnary(depth: number): unknown {
    this.checkDepth(depth);
    const tok = this.peek();
    if (
      tok?.kind === 'op' &&
      (tok.value === '+' || tok.value === '-' || (this.allowComparisons && tok.value === '!'))
    ) {
      this.consume();
      const val = this.parseUnary(depth + 1);
      if (tok.value === '!') return !val;
      const num = requireFiniteNumber(val, tok.value);
      return tok.value === '-' ? -num : num;
    }
    return this.parsePrimary(depth + 1);
  }

  private parsePrimary(depth: number): unknown {
    this.checkDepth(depth);
    const tok = this.consume();
    if (tok.kind === 'number' || tok.kind === 'string' || tok.kind === 'boolean') {
      return tok.value;
    }
    if (tok.kind === 'paren' && tok.value === '(') {
      const val = this.allowComparisons ? this.parseOr(depth + 1) : this.parseAddSub(depth + 1);
      const closing = this.peek();
      if (!closing || closing.kind !== 'paren' || closing.value !== ')') {
        throw new Error('缺少右括号 )');
      }
      this.consume();
      return val;
    }
    if (tok.kind === 'ident') {
      if (this.peek()?.kind === 'paren' && (this.peek() as { value: string }).value === '(') {
        if (!FORMULA_FUNCTIONS.has(tok.value)) {
          throw new Error(`不允许的函数调用 '${tok.value}'（仅允许 min/max/floor/ceil/round）`);
        }
        this.consume(); // '('
        const args: number[] = [];
        if (this.peek()?.kind === 'paren' && (this.peek() as { value: string }).value === ')') {
          throw new Error(`函数 ${tok.value} 至少需要 1 个参数`);
        }
        while (true) {
          const argVal = this.parseAddSub(depth + 1);
          args.push(requireFiniteNumber(argVal, tok.value));
          if (this.peek()?.kind === 'comma') {
            this.consume();
            continue;
          }
          break;
        }
        const closing = this.peek();
        if (!closing || closing.kind !== 'paren' || closing.value !== ')') {
          throw new Error(`函数 ${tok.value} 缺少右括号 )`);
        }
        this.consume();
        if (tok.value === 'min') return Math.min(...args);
        if (tok.value === 'max') return Math.max(...args);
        if (args.length !== 1) throw new Error(`函数 ${tok.value} 只接受 1 个参数`);
        if (tok.value === 'floor') return Math.floor(args[0]);
        if (tok.value === 'ceil') return Math.ceil(args[0]);
        return Math.round(args[0]);
      }
      if (!Object.hasOwn(this.vars, tok.value)) {
        throw new Error(`公式引用了不存在的列 '${tok.value}'`);
      }
      const raw = this.vars[tok.value];
      if (!this.allowComparisons) {
        return requireFiniteNumber(raw, tok.value);
      }
      return raw;
    }
    throw new Error(`意外的语法符号 '${JSON.stringify(tok)}'`);
  }
}

function requireFiniteNumber(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`'${context}' 需要有限数值，收到 ${typeof value}`);
  }
  return value;
}

/**
 * 纯代码安全算术公式求值器。
 * 严格白名单：`+ - * / () min max floor ceil round` + 数值字面量 + 行内数值列引用；
 * 绝不使用 `eval` 或 `Function`，拒绝比较/赋值/属性访问与除零错误。
 */
export function evaluateSafeFormula(
  formula: string,
  vars: Readonly<Record<string, unknown>>,
): number {
  const tokens = tokenizeExpression(formula, false);
  const parser = new SafeExprParser(tokens, vars, false);
  const result = parser.parse();
  return requireFiniteNumber(result, 'formula');
}

/**
 * 纯代码安全断言求值器（用于 `tableInvariantSchema` `kind: 'assertion'`）。
 */
export function evaluateSafeAssertion(
  expr: string,
  vars: Readonly<Record<string, unknown>>,
): boolean {
  const tokens = tokenizeExpression(expr, true);
  const parser = new SafeExprParser(tokens, vars, true);
  return Boolean(parser.parse());
}

/** 提取公式中引用的所有列标识符（排除白名单函数名）。 */
export function extractFormulaDependencies(formula: string): string[] {
  const tokens = tokenizeExpression(formula, false);
  const deps = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== 'ident') continue;
    const next = tokens[i + 1];
    if (next?.kind === 'paren' && next.value === '(') continue;
    deps.add(tok.value);
  }
  return [...deps];
}

function extractAssertionDependencies(expr: string): string[] {
  const tokens = tokenizeExpression(expr, true);
  const deps = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (
      tok.kind === 'ident' &&
      !(tokens[i + 1]?.kind === 'paren' && (tokens[i + 1] as { value: string }).value === '(')
    )
      deps.add(tok.value);
  }
  return [...deps];
}

function rewriteExpressionIdentifiers(
  input: string,
  renameMap: ReadonlyMap<string, string>,
  allowComparisons: boolean,
): string {
  if (renameMap.size === 0 || !input) return input;
  let out = '';
  for (let i = 0; i < input.length; ) {
    const ch = input[i];
    if (allowComparisons && (ch === "'" || ch === '"')) {
      const start = i++;
      while (i < input.length) {
        if (input[i] === '\\' && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (input[i++] === ch) break;
      }
      out += input.slice(start, i);
    } else if (/[A-Za-z_]/.test(ch)) {
      const ident = input.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/)![0];
      let la = (i += ident.length);
      while (la < input.length && /\s/.test(input[la])) la++;
      out +=
        input[la] === '(' || (allowComparisons && (ident === 'true' || ident === 'false'))
          ? ident
          : (renameMap.get(ident) ?? ident);
    } else if (/[0-9]/.test(ch)) {
      const num = input.slice(i).match(/^[0-9]+(?:\.[0-9]+)?/)![0];
      out += num;
      i += num.length;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

// ── 变更引擎（applyCustomTableMutation）──

export interface TableMutationViolation {
  code: string;
  message: string;
  opIndex?: number;
  rowKey?: string;
  column?: string;
  invariantId?: string;
}

export interface CustomTableMutationOptions {
  allowDebt?: boolean;
  dryRun?: boolean;
  allowHistoricalEdit?: boolean;
  mutationPolicy?: CustomTableMutationPolicy;
  episodeId?: string;
  storyTime?: number;
  generation?: number;
  deltaId?: string;
  createdAt?: string;
}

export interface CustomTableMutationResult {
  ok: boolean;
  applied: boolean;
  dryRun: boolean;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  previousRows: CustomTableRow[];
  changes: CustomTableCellChange[];
  violations: TableMutationViolation[];
  partial?: boolean;
  clampedCells?: ClampedCellRecord[];
  rejectedOps?: RejectedCustomTableOp[];
  appliedOps?: CustomTableOp[];
  deltaRecord?: CustomTableDeltaRecord;
}

export interface LevelProgressValue {
  level: number;
  exp: number;
  nextLevelExp?: number;
}

function isLevelProgressObject(v: unknown): v is LevelProgressValue {
  return (
    v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    typeof (v as Record<string, unknown>).level === 'number' &&
    typeof (v as Record<string, unknown>).exp === 'number'
  );
}

export function defaultColumnValue(col: CustomColumnDef): unknown {
  if (col.defaultValue !== undefined) return structuredClone(col.defaultValue);
  if (col.type === 'bounded_meter') return col.max ?? col.min ?? 0;
  if (col.type === 'number' || col.type === 'currency' || col.type === 'cooldown_timer')
    return col.min ?? 0;
  if (col.type === 'level_progress') {
    const t0 = col.levelThresholds?.[0];
    return col.levelColRef ? 0 : { level: 1, exp: 0, ...(t0 ? { nextLevelExp: t0 } : {}) };
  }
  if (col.type === 'enum') return col.enumValues?.[0] ?? '';
  return col.type === 'tag_list' ? [] : col.type === 'computed_formula' ? 0 : '';
}

function createDefaultRow(
  def: CustomWorldTableDef,
  rowKey: string,
  initialValues: Record<string, unknown> = {},
): CustomTableRow {
  const values: Record<string, unknown> = {};
  for (const col of def.columns) {
    if (Object.hasOwn(initialValues, col.key))
      values[col.key] = structuredClone(initialValues[col.key]);
    else if (col.type !== 'computed_formula') values[col.key] = defaultColumnValue(col);
  }
  for (const [k, v] of Object.entries(initialValues))
    if (!Object.hasOwn(values, k)) values[k] = structuredClone(v);
  return { rowKey, values };
}

function resolveTargetRowKeys(
  def: CustomWorldTableDef,
  rows: CustomTableRow[],
  opRowKey: string | undefined,
):
  | { ok: true; rowKeys: string[]; autoInitSingleton?: boolean }
  | { ok: false; violation: TableMutationViolation } {
  if (def.mode === 'singleton_kv') {
    if (opRowKey !== undefined && rows.length > 0 && rows[0].rowKey !== opRowKey) {
      return {
        ok: false,
        violation: {
          code: 'SINGLETON_ROW_KEY_MISMATCH',
          rowKey: opRowKey,
          message: `单行主面板「${def.name}」仅允许单一主行 '${rows[0].rowKey}'，收到不匹配的 '${opRowKey}'`,
        },
      };
    }
    return {
      ok: true,
      rowKeys: [opRowKey ?? rows[0]?.rowKey ?? 'main'],
      autoInitSingleton: rows.length === 0,
    };
  }
  if (!opRowKey)
    return {
      ok: false,
      violation: {
        code: 'MISSING_ROW_KEY',
        message: `多行/流水表「${def.name}」的操作必须指定 rowKey`,
      },
    };
  return { ok: true, rowKeys: [opRowKey] };
}

function getColumnMap(def: CustomWorldTableDef): Map<string, CustomColumnDef> {
  return new Map(def.columns.map((c) => [c.key, c]));
}

export const MAX_LEVEL_UPS_PER_OP = 10_000;

function computeNextLevelThreshold(
  col: CustomColumnDef,
  level: number,
  rowValues: Readonly<Record<string, unknown>>,
  fallbackNextLevelExp?: number,
): number | undefined {
  if (col.maxLevel !== undefined && level >= col.maxLevel) return undefined;
  if (col.levelThresholds && col.levelThresholds.length > 0) {
    if (level >= 1 && level <= col.levelThresholds.length) return col.levelThresholds[level - 1];
    return col.expPerLevelFormula
      ? evaluateSafeFormula(col.expPerLevelFormula, { ...rowValues, level })
      : undefined;
  }
  if (col.expPerLevelFormula)
    return evaluateSafeFormula(col.expPerLevelFormula, { ...rowValues, level });
  return fallbackNextLevelExp;
}

function tryComputeNextLevelThreshold(
  col: CustomColumnDef,
  level: number,
  rowValues: Readonly<Record<string, unknown>>,
  fallbackNextLevelExp?: number,
): { ok: true; threshold: number | undefined } | { ok: false; code: string; message: string } {
  let threshold: number | undefined;
  try {
    threshold = computeNextLevelThreshold(col, level, rowValues, fallbackNextLevelExp);
  } catch (err) {
    return {
      ok: false,
      code: 'FORMULA_EVAL_ERROR',
      message: `经验阈值公式求值失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (threshold !== undefined && (!Number.isFinite(threshold) || threshold <= 0)) {
    return {
      ok: false,
      code: 'INVALID_EXP_THRESHOLD',
      message: `经验阈值必须为正有限数值（当前计算结果：${String(threshold)}）`,
    };
  }
  return { ok: true, threshold };
}

export function recomputeComputedColumns(
  def: CustomWorldTableDef,
  rows: CustomTableRow[],
): TableMutationViolation[] {
  const computedCols = def.columns.filter((c) => c.type === 'computed_formula');
  if (computedCols.length === 0) return [];

  const computedMap = new Map(computedCols.map((c) => [c.key, c]));
  const depsMap = new Map<string, string[]>();
  const violations: TableMutationViolation[] = [];

  for (const col of computedCols) {
    if (!col.formula || !col.formula.trim()) {
      violations.push({
        code: 'MISSING_FORMULA',
        column: col.key,
        message: `公式列 '${col.key}' 缺少 formula 定义`,
      });
      continue;
    }
    try {
      depsMap.set(col.key, extractFormulaDependencies(col.formula));
    } catch (err) {
      violations.push({
        code: 'INVALID_FORMULA',
        column: col.key,
        message: `公式列 '${col.key}' 语法无效：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  if (violations.length > 0) return violations;

  // 拓扑排序检测循环依赖
  const ordered: CustomColumnDef[] = [];
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (key: string): boolean => {
    const cur = state.get(key) ?? 0;
    if (cur === 1) return false;
    if (cur === 2) return true;
    state.set(key, 1);
    for (const dep of depsMap.get(key) ?? []) {
      if (computedMap.has(dep) && !visit(dep)) return false;
    }
    state.set(key, 2);
    ordered.push(computedMap.get(key)!);
    return true;
  };

  for (const col of computedCols) {
    if (!visit(col.key)) {
      return [
        {
          code: 'CIRCULAR_FORMULA',
          column: col.key,
          message: `公式列 '${col.key}' 存在循环依赖`,
        },
      ];
    }
  }

  for (const row of rows) {
    for (const col of ordered) {
      try {
        let val = evaluateSafeFormula(col.formula!, row.values);
        if (col.precision !== undefined) {
          const factor = 10 ** col.precision;
          val = Math.round(val * factor) / factor;
        }
        row.values[col.key] = val;
      } catch (err) {
        violations.push({
          code: 'FORMULA_EVAL_ERROR',
          rowKey: row.rowKey,
          column: col.key,
          message: `行 '${row.rowKey}' 公式列 '${col.key}' 求值失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }
  return violations;
}

function checkColumnAndRowInvariants(
  def: CustomWorldTableDef,
  rows: CustomTableRow[],
  beforeByRowKey: ReadonlyMap<string, CustomTableRow>,
  touchedColumnsByRow: ReadonlyMap<string, Set<string>>,
  allowDebtEffectiveByCell: ReadonlySet<string>,
  globalAllowDebt: boolean,
): TableMutationViolation[] {
  const violations: TableMutationViolation[] = [];
  const addV = (code: string, message: string, extra?: Partial<TableMutationViolation>) => {
    violations.push({ code, message, ...extra });
  };

  for (const row of rows) {
    const beforeRow = beforeByRowKey.get(row.rowKey);
    const touchedCols = touchedColumnsByRow.get(row.rowKey);

    // 1. 列类型自带硬约束
    for (const col of def.columns) {
      if (!Object.hasOwn(row.values, col.key)) continue;
      const val = row.values[col.key];
      const cellKey = `${row.rowKey}::${col.key}`;
      const allowDebt =
        globalAllowDebt || col.allowDebt === true || allowDebtEffectiveByCell.has(cellKey);
      const cell = { rowKey: row.rowKey, column: col.key };

      if (col.type === 'currency') {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          addV('INVALID_COLUMN_VALUE', `货币列 '${col.label}'（${col.key}）必须为有限数值`, cell);
          continue;
        }
        const floor = col.min ?? 0;
        if (!allowDebt && val < floor) {
          addV(
            'INSUFFICIENT_CURRENCY',
            `货币列 '${col.label}' 不足：当前结果 ${val} 低于下限 ${floor}`,
            cell,
          );
        }
      } else if (col.type === 'bounded_meter') {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          addV('INVALID_COLUMN_VALUE', `有界槽 '${col.label}'（${col.key}）必须为有限数值`, cell);
          continue;
        }
        const minVal = col.min ?? 0;
        if (!allowDebt && val < minVal) {
          addV('INVARIANT_MIN', `有界槽 '${col.label}' 结果 ${val} 低于下限 ${minVal}`, cell);
        }
        const maxVal = col.maxColRef ? row.values[col.maxColRef] : col.max;
        if (typeof maxVal === 'number' && Number.isFinite(maxVal) && val > maxVal) {
          addV('INVARIANT_MAX', `有界槽 '${col.label}' 结果 ${val} 超过上限 ${maxVal}`, cell);
        }
      } else if (col.type === 'cooldown_timer') {
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
          addV(
            'NEGATIVE_COOLDOWN',
            `冷却计时器 '${col.label}' 不能为负值（当前：${String(val)}）`,
            cell,
          );
        }
      } else if (col.type === 'enum' && col.enumValues && col.enumValues.length > 0) {
        if (typeof val !== 'string' || !col.enumValues.includes(val)) {
          addV(
            'INVALID_ENUM_VALUE',
            `枚举列 '${col.label}' 值 '${String(val)}' 不在允许列表 [${col.enumValues.join(', ')}] 内`,
            cell,
          );
        }
      } else if (col.type === 'number' || col.type === 'computed_formula') {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          addV('INVALID_COLUMN_VALUE', `数值列 '${col.label}'（${col.key}）必须为有限数值`, cell);
          continue;
        }
        if (!allowDebt && col.min !== undefined && val < col.min) {
          addV('INVARIANT_MIN', `数值列 '${col.label}' 结果 ${val} 低于下限 ${col.min}`, cell);
        }
        if (col.max !== undefined && val > col.max) {
          addV('INVARIANT_MAX', `数值列 '${col.label}' 结果 ${val} 超过上限 ${col.max}`, cell);
        }
      } else if (col.type === 'level_progress') {
        const validScalar = typeof val === 'number' && Number.isFinite(val) && val >= 0;
        const validObj =
          isLevelProgressObject(val) &&
          Number.isFinite(val.level) &&
          Number.isFinite(val.exp) &&
          val.exp >= 0 &&
          (val.nextLevelExp === undefined ||
            (typeof val.nextLevelExp === 'number' &&
              Number.isFinite(val.nextLevelExp) &&
              val.nextLevelExp > 0));
        if (!(col.levelColRef ? validScalar : validScalar || validObj)) {
          addV(
            'INVALID_COLUMN_VALUE',
            `等级经验列 '${col.label}'（${col.key}）值形态与列定义不匹配`,
            cell,
          );
        }
      }
    }

    // 2. 显式表级不变量
    for (const inv of def.invariants) {
      const meta = {
        invariantId: inv.id,
        rowKey: row.rowKey,
        ...('column' in inv ? { column: inv.column } : {}),
      };
      if (inv.kind === 'min') {
        const val = row.values[inv.column];
        const debt =
          globalAllowDebt ||
          inv.allowDebt === true ||
          allowDebtEffectiveByCell.has(`${row.rowKey}::${inv.column}`);
        if (typeof val === 'number' && !debt && val < inv.min)
          addV(
            'INVARIANT_MIN',
            inv.message ?? `列 '${inv.column}' 值 ${val} 低于最小约束 ${inv.min}`,
            meta,
          );
      } else if (inv.kind === 'max') {
        const val = row.values[inv.column];
        if (typeof val === 'number' && val > inv.max)
          addV(
            'INVARIANT_MAX',
            inv.message ?? `列 '${inv.column}' 值 ${val} 超过最大约束 ${inv.max}`,
            meta,
          );
      } else if (inv.kind === 'maxColRef') {
        const val = row.values[inv.column];
        const cap = row.values[inv.maxColRef];
        if (typeof val === 'number' && typeof cap === 'number' && val > cap)
          addV(
            'INVARIANT_MAX_COL_REF',
            inv.message ?? `列 '${inv.column}' (${val}) 超过参照列 '${inv.maxColRef}' (${cap})`,
            meta,
          );
        if (typeof val === 'number' && inv.min !== undefined && val < inv.min)
          addV(
            'INVARIANT_MIN',
            inv.message ?? `列 '${inv.column}' (${val}) 低于下限 ${inv.min}`,
            meta,
          );
      } else if (inv.kind === 'monotonic') {
        if (beforeRow && touchedCols?.has(inv.column)) {
          const prev = beforeRow.values[inv.column];
          const curr = row.values[inv.column];
          if (typeof prev === 'number' && typeof curr === 'number') {
            const ok =
              inv.direction === 'non_decreasing'
                ? curr >= prev
                : inv.direction === 'non_increasing'
                  ? curr <= prev
                  : inv.direction === 'strict_increasing'
                    ? curr > prev
                    : curr < prev;
            if (!ok)
              addV(
                'INVARIANT_MONOTONIC',
                inv.message ??
                  `列 '${inv.column}' 违反单调约束（${inv.direction}）：${prev} -> ${curr}`,
                meta,
              );
          }
        }
      } else if (inv.kind === 'requireUnlockedCol') {
        if (touchedCols?.has(inv.column) && row.values[inv.unlockedCol] !== inv.expectedValue)
          addV(
            'INVARIANT_LOCKED_COL',
            inv.message ??
              `行 '${row.rowKey}' 的 '${inv.unlockedCol}' 未解锁，禁止修改列 '${inv.column}'`,
            meta,
          );
      } else if (inv.kind === 'assertion') {
        try {
          if (!evaluateSafeAssertion(inv.expr, row.values))
            addV('INVARIANT_ASSERTION', inv.message ?? `断言不变量未通过：${inv.expr}`, meta);
        } catch (err) {
          addV(
            'INVALID_ASSERTION',
            `断言 '${inv.expr}' 求值异常：${err instanceof Error ? err.message : String(err)}`,
            meta,
          );
        }
      }
    }
  }

  return violations;
}

function diffRowChanges(
  beforeRows: readonly CustomTableRow[],
  afterRows: readonly CustomTableRow[],
  opLabel: string,
): CustomTableCellChange[] {
  const beforeMap = new Map(beforeRows.map((r) => [r.rowKey, r]));
  const afterMap = new Map(afterRows.map((r) => [r.rowKey, r]));
  const changes: CustomTableCellChange[] = [];
  for (const afterRow of afterRows) {
    const beforeRow = beforeMap.get(afterRow.rowKey);
    const keys = new Set([
      ...Object.keys(beforeRow?.values ?? {}),
      ...Object.keys(afterRow.values),
    ]);
    for (const col of keys) {
      const b = beforeRow?.values[col];
      const a = afterRow.values[col];
      if (JSON.stringify(b) !== JSON.stringify(a))
        changes.push({ rowKey: afterRow.rowKey, column: col, before: b, after: a, op: opLabel });
    }
  }
  for (const r of beforeRows)
    if (!afterMap.has(r.rowKey))
      changes.push({
        rowKey: r.rowKey,
        column: '*',
        before: r.values,
        after: undefined,
        op: 'remove_row',
      });
  return changes;
}

/**
 * 纯代码确定性表变更执行器。
 * 强制执行列类型语义（currency min:0 防透支、cooldown > 0 保护、level_progress 自动溢流进位、
 * computed_formula 拓扑重算）、表级不变量校验，以及无副作用 `dryRun` 沙盒预演。
 */
export function applyCustomTableMutation(
  defInput: CustomWorldTableDefInput,
  currentRowsInput: readonly CustomTableRow[],
  opsInput: readonly CustomTableOpInput[],
  opts: CustomTableMutationOptions = {},
): CustomTableMutationResult {
  const previousDef = customWorldTableDefSchema.parse(defInput);
  const previousRows = structuredClone([...currentRowsInput]).map((r) =>
    customTableRowSchema.parse(r),
  );
  const isUp = opsInput.some(
    (o) => typeof o === 'object' && o !== null && (o as { op?: unknown }).op === 'upgrade_schema',
  );
  if (opts.mutationPolicy === 'strict' || isUp || opsInput.length === 0) {
    return executeCustomTableBatch(previousDef, previousRows, opsInput, opts, false);
  }
  const whole = executeCustomTableBatch(previousDef, previousRows, opsInput, opts, true);
  if (whole.ok) return whole;
  if (opsInput.length === 1) {
    return {
      ...whole,
      rejectedOps: [{ opIndex: 0, op: opsInput[0], violations: whole.violations }],
    };
  }
  let curRows = structuredClone(previousRows);
  const appliedOps: CustomTableOp[] = [];
  const clampedCells: ClampedCellRecord[] = [];
  const rejectedOps: RejectedCustomTableOp[] = [];
  const violations: TableMutationViolation[] = [];
  for (let i = 0; i < opsInput.length; i++) {
    const step = executeCustomTableBatch(previousDef, curRows, [opsInput[i]!], opts, true, i);
    if (step.ok) {
      curRows = step.rows;
      if (step.appliedOps) appliedOps.push(...step.appliedOps);
      if (step.clampedCells) clampedCells.push(...step.clampedCells);
    } else {
      rejectedOps.push({ opIndex: i, op: opsInput[i], violations: step.violations });
      violations.push(...step.violations);
    }
  }
  const dryRun = opts.dryRun === true;
  if (appliedOps.length === 0) {
    return {
      ok: false,
      applied: false,
      dryRun,
      def: previousDef,
      rows: previousRows,
      previousRows,
      changes: [],
      violations,
      rejectedOps,
    };
  }
  const deltaRecord = buildDeltaRecord(previousDef, previousRows, curRows, appliedOps, opts);
  return {
    ok: true,
    applied: !dryRun,
    dryRun,
    def: previousDef,
    rows: curRows,
    previousRows,
    changes: deltaRecord.changes,
    violations,
    partial: rejectedOps.length > 0,
    ...(clampedCells.length > 0 ? { clampedCells } : {}),
    ...(rejectedOps.length > 0 ? { rejectedOps } : {}),
    appliedOps,
    deltaRecord,
  };
}

function buildDeltaRecord(
  def: CustomWorldTableDef,
  previousRows: CustomTableRow[],
  rows: CustomTableRow[],
  ops: CustomTableOp[],
  opts: CustomTableMutationOptions,
): CustomTableDeltaRecord {
  const changes = diffRowChanges(previousRows, rows, ops[0]?.op ?? 'mutate');
  return {
    id:
      opts.deltaId ??
      `${def.tableId}@${opts.episodeId ?? 'ep'}:${opts.storyTime ?? 0}:${opts.generation ?? 0}`,
    tableId: def.tableId,
    schemaVersion: def.schemaVersion,
    ...(opts.episodeId !== undefined ? { episodeId: opts.episodeId } : {}),
    ...(opts.storyTime !== undefined ? { storyTime: opts.storyTime } : {}),
    ...(opts.generation !== undefined ? { generation: opts.generation } : {}),
    ops,
    changes,
    beforeRows: previousRows,
    afterRows: rows,
    dryRun: opts.dryRun === true,
    ...(opts.createdAt !== undefined ? { createdAt: opts.createdAt } : {}),
  };
}

function executeCustomTableBatch(
  previousDef: CustomWorldTableDef,
  previousRows: CustomTableRow[],
  opsInput: readonly CustomTableOpInput[],
  opts: CustomTableMutationOptions,
  enableClamp: boolean,
  opIndexOffset?: number,
): CustomTableMutationResult {
  const dryRun = opts.dryRun === true;
  const globalAllowDebt = opts.allowDebt === true;
  const idxOf = (i: number) => (opIndexOffset ?? 0) + i;

  let workingDef = structuredClone(previousDef);
  let workingRows = structuredClone(previousRows);
  const violations: TableMutationViolation[] = [];
  const pushV = (code: string, message: string, extra?: Partial<TableMutationViolation>) => {
    violations.push({ code, message, ...extra });
  };
  const beforeByRowKey = new Map(previousRows.map((r) => [r.rowKey, r]));
  const touchedColumnsByRow = new Map<string, Set<string>>();
  const allowDebtEffectiveByCell = new Set<string>();

  const markTouched = (rowKey: string, column: string) => {
    let set = touchedColumnsByRow.get(rowKey);
    if (!set) {
      set = new Set();
      touchedColumnsByRow.set(rowKey, set);
    }
    set.add(column);

    if (!beforeByRowKey.has(rowKey)) return;
    const currentRow = workingRows.find((r) => r.rowKey === rowKey);
    if (!currentRow) return;
    for (const inv of workingDef.invariants) {
      if (inv.kind !== 'cooldown_ready' || column === inv.column) continue;
      const watched = inv.watchedColumns ?? [];
      if (watched.length > 0 && !watched.includes(column)) continue;
      const curCd = currentRow.values[inv.column];
      if (typeof curCd === 'number' && curCd > 0) {
        pushV(
          'COOLDOWN_ACTIVE',
          inv.message ?? `行 '${rowKey}' 仍在冷却中（${inv.column}=${curCd}），无法触发受保护变更`,
          { invariantId: inv.id, rowKey, column: inv.column },
        );
      }
    }
  };

  const getOrInitRow = (rowKey: string, autoInit: boolean): CustomTableRow | undefined => {
    let row = workingRows.find((r) => r.rowKey === rowKey);
    if (!row && autoInit) {
      row = createDefaultRow(workingDef, rowKey);
      workingRows.push(row);
    }
    return row;
  };

  const parsedOps: CustomTableOp[] = [];
  for (let i = 0; i < opsInput.length; i++) {
    const parsedOp = customTableOpSchema.safeParse(opsInput[i]);
    if (!parsedOp.success) {
      pushV('INVALID_OP', `操作 #${idxOf(i)} 结构非法：${parsedOp.error.message}`, {
        opIndex: idxOf(i),
      });
      continue;
    }
    parsedOps.push(parsedOp.data);
  }

  if (violations.length > 0) {
    return {
      ok: false,
      applied: false,
      dryRun,
      def: previousDef,
      rows: previousRows,
      previousRows,
      changes: [],
      violations,
    };
  }

  for (let i = 0; i < parsedOps.length; i++) {
    const opIndex = idxOf(i);
    const op = parsedOps[i]!;
    const colMap = getColumnMap(workingDef);

    if (op.op === 'upgrade_schema') {
      if (op.nextSchemaVersion <= workingDef.schemaVersion) {
        pushV(
          'INVALID_SCHEMA_UPGRADE',
          `upgrade_schema 的目标版本 (${op.nextSchemaVersion}) 必须大于当前版本 (${workingDef.schemaVersion})`,
          { opIndex },
        );
        continue;
      }
      const nextDef = structuredClone(workingDef);
      const nextRows = structuredClone(workingRows);
      const removeSet = new Set(op.removeColumns ?? []);

      if (op.renameColumns) {
        const renameMap = new Map<string, string>();
        const targetSet = new Set<string>();
        const existingKeys = new Set([
          ...nextDef.columns.map((c) => c.key),
          ...nextRows.flatMap((row) => Object.keys(row.values)),
        ]);
        let conflict: string | undefined;
        for (const r of op.renameColumns) {
          if (!COLUMN_KEY_RE.test(r.to) || FORBIDDEN_COLUMN_KEYS.has(r.to)) {
            conflict = `目标键 '${r.to}' 不是合法列标识符`;
            break;
          }
          if (r.from === r.to) continue;
          if (renameMap.has(r.from)) {
            conflict = `列 '${r.from}' 重复重命名`;
            break;
          }
          if (targetSet.has(r.to)) {
            conflict = `目标键 '${r.to}' 重复`;
            break;
          }
          renameMap.set(r.from, r.to);
          targetSet.add(r.to);
        }
        if (!conflict)
          for (const to of targetSet)
            if (existingKeys.has(to) && !renameMap.has(to)) {
              conflict = `目标键 '${to}' 与现有列冲突`;
              break;
            }
        if (conflict) {
          violations.push({
            code: 'INVALID_SCHEMA_UPGRADE',
            opIndex,
            message: `upgrade_schema.renameColumns 冲突：${conflict}`,
          });
          continue;
        }
        if (renameMap.size > 0) {
          const expRenameMap = new Map([...renameMap.entries()].filter(([k]) => k !== 'level'));
          const mapKey = (k: string) => renameMap.get(k) ?? k;
          for (const col of nextDef.columns) {
            col.key = mapKey(col.key);
            if (col.maxColRef) col.maxColRef = mapKey(col.maxColRef);
            if (col.levelColRef) col.levelColRef = mapKey(col.levelColRef);
            if (col.formula)
              col.formula = rewriteExpressionIdentifiers(col.formula, renameMap, false);
            if (col.expPerLevelFormula)
              col.expPerLevelFormula = rewriteExpressionIdentifiers(
                col.expPerLevelFormula,
                expRenameMap,
                false,
              );
          }
          for (const inv of nextDef.invariants) {
            if (inv.kind === 'assertion') {
              inv.expr = rewriteExpressionIdentifiers(inv.expr, renameMap, true);
              continue;
            }
            inv.column = mapKey(inv.column);
            if (inv.kind === 'maxColRef') inv.maxColRef = mapKey(inv.maxColRef);
            else if (inv.kind === 'requireUnlockedCol') inv.unlockedCol = mapKey(inv.unlockedCol);
            else if (inv.kind === 'cooldown_ready' && inv.watchedColumns)
              inv.watchedColumns = inv.watchedColumns.map(mapKey);
          }
          if (renameMap.has(nextDef.primaryKeyColumn))
            nextDef.primaryKeyColumn = mapKey(nextDef.primaryKeyColumn);
          const sb = nextDef.spatialBinding;
          if (sb) {
            if (sb.locationColumnKey) sb.locationColumnKey = mapKey(sb.locationColumnKey);
            if (sb.primaryMetricKey) sb.primaryMetricKey = mapKey(sb.primaryMetricKey);
            if (sb.overlayColumnKeys) sb.overlayColumnKeys = sb.overlayColumnKeys.map(mapKey);
          }
          for (const row of nextRows)
            row.values = Object.fromEntries(
              Object.entries(row.values).map(([k, v]) => [mapKey(k), v]),
            );
        }
      }
      nextDef.schemaVersion = op.nextSchemaVersion;
      if (removeSet.size > 0) {
        nextDef.columns = nextDef.columns.filter((c) => !removeSet.has(c.key));
        for (const row of nextRows) for (const k of removeSet) delete row.values[k];
      }
      if (op.addColumns) {
        for (const newCol of op.addColumns) {
          if (!nextDef.columns.some((c) => c.key === newCol.key)) nextDef.columns.push(newCol);
          for (const row of nextRows) {
            if (!Object.hasOwn(row.values, newCol.key)) {
              const backfill =
                op.backfillValues && Object.hasOwn(op.backfillValues, newCol.key)
                  ? op.backfillValues[newCol.key]
                  : defaultColumnValue(newCol);
              row.values[newCol.key] = structuredClone(backfill);
            }
          }
        }
      }
      if (op.backfillValues) {
        for (const row of nextRows)
          for (const [k, v] of Object.entries(op.backfillValues))
            if (row.values[k] === undefined) row.values[k] = structuredClone(v);
      }
      if (op.updateInvariants) nextDef.invariants = structuredClone(op.updateInvariants);

      if (nextDef.columns.length === 0) {
        violations.push({
          code: 'INVALID_SCHEMA_UPGRADE',
          opIndex,
          message: 'upgrade_schema 不能将表清空至 0 列',
        });
        continue;
      }
      const parsedUpgradedDef = customWorldTableDefSchema.safeParse(nextDef);
      if (!parsedUpgradedDef.success) {
        violations.push({
          code: 'INVALID_SCHEMA_UPGRADE',
          opIndex,
          message: `upgrade_schema 产出的表定义不合法：${parsedUpgradedDef.error.message}`,
        });
        continue;
      }

      const candidateDef = parsedUpgradedDef.data;
      const finalColKeys = new Set(candidateDef.columns.map((c) => c.key));
      const refErrors: string[] = [];
      const checkRef = (key: string | undefined, label: string) => {
        if (key !== undefined && !finalColKeys.has(key))
          refErrors.push(`${label} 引用了不存在或已删除的列 '${key}'`);
      };
      for (const col of candidateDef.columns) {
        checkRef(col.maxColRef, `列 '${col.key}' 的 maxColRef`);
        checkRef(col.levelColRef, `列 '${col.key}' 的 levelColRef`);
        if (col.formula !== undefined) {
          try {
            for (const dep of extractFormulaDependencies(col.formula))
              checkRef(dep, `公式列 '${col.key}'`);
          } catch (err) {
            refErrors.push(
              `公式列 '${col.key}' 表达式语法无效：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (col.expPerLevelFormula !== undefined) {
          try {
            for (const dep of extractFormulaDependencies(col.expPerLevelFormula))
              if (dep !== 'level') checkRef(dep, `列 '${col.key}' 的 expPerLevelFormula`);
          } catch (err) {
            refErrors.push(
              `列 '${col.key}' 的 expPerLevelFormula 语法无效：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
      for (const inv of candidateDef.invariants) {
        if (inv.kind === 'assertion') {
          try {
            for (const dep of extractAssertionDependencies(inv.expr))
              checkRef(dep, `断言不变量 '${inv.expr}'`);
          } catch (err) {
            refErrors.push(
              `断言不变量 '${inv.expr}' 语法无效：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } else {
          checkRef(inv.column, `不变量 (${inv.kind})`);
          if (inv.kind === 'maxColRef') checkRef(inv.maxColRef, '不变量 (maxColRef) 的 maxColRef');
          else if (inv.kind === 'requireUnlockedCol')
            checkRef(inv.unlockedCol, '不变量 (requireUnlockedCol) 的 unlockedCol');
          else if (inv.kind === 'cooldown_ready')
            for (const w of inv.watchedColumns ?? [])
              checkRef(w, '不变量 (cooldown_ready) 的 watchedColumns');
        }
      }
      if (removeSet.size > 0 && candidateDef.spatialBinding) {
        const sb = candidateDef.spatialBinding;
        if (sb.locationColumnKey && removeSet.has(sb.locationColumnKey))
          checkRef(sb.locationColumnKey, 'spatialBinding.locationColumnKey');
        if (sb.primaryMetricKey && removeSet.has(sb.primaryMetricKey))
          checkRef(sb.primaryMetricKey, 'spatialBinding.primaryMetricKey');
        for (const k of sb.overlayColumnKeys ?? [])
          if (removeSet.has(k)) checkRef(k, 'spatialBinding.overlayColumnKeys');
      }
      if (refErrors.length > 0) {
        pushV(
          'INVALID_SCHEMA_UPGRADE',
          `upgrade_schema 引用完整性校验失败：${refErrors.join('；')}`,
          {
            opIndex,
          },
        );
        continue;
      }
      workingDef = candidateDef;
      workingRows = conformTableRowsToDef(candidateDef, nextRows, {
        pruneRemovedColumns: false,
      }).rows;
      continue;
    }

    if (op.op === 'upsert_row') {
      if (
        workingDef.mode === 'singleton_kv' &&
        workingRows.length > 0 &&
        workingRows[0].rowKey !== op.rowKey
      ) {
        pushV(
          'SINGLETON_ROW_EXISTS',
          `单行面板 '${workingDef.name}' 已存在行 '${workingRows[0].rowKey}'，不能新增第二行 '${op.rowKey}'`,
          { opIndex, rowKey: op.rowKey },
        );
        continue;
      }
      const existingIdx = workingRows.findIndex((r) => r.rowKey === op.rowKey);
      if (existingIdx >= 0) {
        if (workingDef.mode === 'append_ledger' && !opts.allowHistoricalEdit) {
          pushV('APPEND_LEDGER_IMMUTABLE', `流水账模式禁止覆写历史记录 '${op.rowKey}'`, {
            opIndex,
            rowKey: op.rowKey,
          });
          continue;
        }
        const existing = workingRows[existingIdx];
        for (const [colKey, val] of Object.entries(op.values)) {
          const colDef = colMap.get(colKey);
          if (colDef?.locked) {
            pushV('COLUMN_LOCKED', `列 '${colKey}' 已锁定，禁止修改`, {
              opIndex,
              rowKey: op.rowKey,
              column: colKey,
            });
            continue;
          }
          existing.values[colKey] = structuredClone(val);
          markTouched(op.rowKey, colKey);
        }
      } else {
        const row = createDefaultRow(workingDef, op.rowKey, op.values);
        workingRows.push(row);
        for (const k of Object.keys(row.values)) markTouched(op.rowKey, k);
      }
      continue;
    }

    if (op.op === 'remove_row') {
      if (workingDef.mode === 'append_ledger' && !opts.allowHistoricalEdit) {
        pushV('APPEND_LEDGER_IMMUTABLE', `流水账模式禁止删除历史记录 '${op.rowKey}'`, {
          opIndex,
          rowKey: op.rowKey,
        });
        continue;
      }
      workingRows = workingRows.filter((r) => r.rowKey !== op.rowKey);
      continue;
    }

    if (op.op === 'tick_cooldown') {
      const targetRows = op.rowKey
        ? workingRows.filter((r) => r.rowKey === op.rowKey)
        : workingRows;
      const cdCols = op.column
        ? [colMap.get(op.column)].filter((c): c is CustomColumnDef => Boolean(c))
        : workingDef.columns.filter((c) => c.type === 'cooldown_timer');
      if (op.column && cdCols.length === 0) {
        pushV('UNKNOWN_COLUMN', `冷却列 '${op.column}' 不存在`, { opIndex, column: op.column });
        continue;
      }
      for (const row of targetRows) {
        for (const col of cdCols) {
          const cur = typeof row.values[col.key] === 'number' ? (row.values[col.key] as number) : 0;
          row.values[col.key] = Math.max(0, cur - op.steps);
          markTouched(row.rowKey, col.key);
        }
      }
      continue;
    }

    if (op.op === 'complete_quest') {
      const row = workingRows.find((r) => r.rowKey === op.rowKey);
      if (!row) {
        pushV('ROW_NOT_FOUND', `任务行 '${op.rowKey}' 不存在`, { opIndex, rowKey: op.rowKey });
        continue;
      }
      if (row.values[op.statusColumn] === op.completedValue) {
        pushV(
          'QUEST_ALREADY_COMPLETED',
          `任务 '${op.rowKey}' 已处于 '${op.completedValue}' 状态，防止重复领奖`,
          { opIndex, rowKey: op.rowKey, column: op.statusColumn },
        );
        continue;
      }
      row.values[op.statusColumn] = op.completedValue;
      markTouched(op.rowKey, op.statusColumn);

      for (const reward of op.rewards ?? []) {
        const rewardRowKey = reward.targetRowKey ?? op.rowKey;
        const targetRow = getOrInitRow(rewardRowKey, workingDef.mode === 'singleton_kv');
        if (!targetRow) {
          pushV('ROW_NOT_FOUND', `任务奖励目标行 '${rewardRowKey}' 不存在`, {
            opIndex,
            rowKey: rewardRowKey,
            column: reward.column,
          });
          continue;
        }
        if (reward.amount !== undefined) {
          const cur =
            typeof targetRow.values[reward.column] === 'number'
              ? (targetRow.values[reward.column] as number)
              : 0;
          targetRow.values[reward.column] = cur + reward.amount;
        } else if (reward.value !== undefined) {
          targetRow.values[reward.column] = structuredClone(reward.value);
        }
        markTouched(rewardRowKey, reward.column);
      }
      continue;
    }

    // 其余单行/单列操作：add / subtract / set / unlock / lock / advance_exp
    const target = resolveTargetRowKeys(workingDef, workingRows, op.rowKey);
    if (!target.ok) {
      violations.push({ ...target.violation, opIndex });
      continue;
    }
    const rowKey = target.rowKeys[0];
    const row = getOrInitRow(rowKey, Boolean(target.autoInitSingleton));
    if (!row) {
      violations.push({
        code: 'ROW_NOT_FOUND',
        opIndex,
        rowKey,
        message: `行 '${rowKey}' 不存在`,
      });
      continue;
    }

    if (op.op === 'unlock' || op.op === 'lock') {
      row.values[op.column] = structuredClone(op.value);
      markTouched(rowKey, op.column);
      continue;
    }

    if (op.op === 'advance_exp') {
      const colDef = colMap.get(op.expColumn);
      if (!colDef) {
        violations.push({
          code: 'UNKNOWN_COLUMN',
          opIndex,
          rowKey,
          column: op.expColumn,
          message: `经验列 '${op.expColumn}' 不存在`,
        });
        continue;
      }
      const carry = op.overflowCarry ?? colDef.overflowCarry ?? true;
      const curVal = row.values[op.expColumn];
      const levelCol = op.levelColumn ?? colDef.levelColRef;
      const isObj = isLevelProgressObject(curVal);
      let level = isObj
        ? curVal.level
        : levelCol && typeof row.values[levelCol] === 'number'
          ? (row.values[levelCol] as number)
          : 1;
      let exp = (isObj ? curVal.exp : typeof curVal === 'number' ? curVal : 0) + op.expDelta;
      const failExp = (code: string, message: string) => {
        violations.push({ code, opIndex, rowKey, column: op.expColumn, message });
      };
      if (!Number.isFinite(level) || !Number.isFinite(exp)) {
        failExp(
          'ARITHMETIC_OVERFLOW',
          `经验或等级数值溢出（level=${String(level)}, exp=${String(exp)}）`,
        );
        continue;
      }
      const evalVars = (lv: number) =>
        isObj ? row.values : { ...row.values, ...(levelCol ? { [levelCol]: lv } : {}) };
      const initRes = tryComputeNextLevelThreshold(
        colDef,
        level,
        evalVars(level),
        isObj ? curVal.nextLevelExp : undefined,
      );
      if (!initRes.ok) {
        failExp(initRes.code, initRes.message);
        continue;
      }

      let nextExp = initRes.threshold;
      let levelUps = 0;
      let failed = false;
      while (nextExp !== undefined && exp >= nextExp) {
        if (colDef.maxLevel !== undefined && level >= colDef.maxLevel) {
          exp = nextExp;
          break;
        }
        if (!Number.isFinite(nextExp) || nextExp <= 0) {
          failExp('INVALID_EXP_THRESHOLD', `经验阈值必须为正有限数值（当前：${String(nextExp)}）`);
          failed = true;
          break;
        }
        if (levelUps >= MAX_LEVEL_UPS_PER_OP) {
          failExp(
            'EXP_LEVEL_UP_LIMIT_EXCEEDED',
            `单次 advance_exp 连续升级次数超过安全上限（>${MAX_LEVEL_UPS_PER_OP}），已拒绝执行`,
          );
          failed = true;
          break;
        }
        if (carry) {
          const remainingExp = exp - nextExp;
          if (!Number.isFinite(remainingExp) || remainingExp >= exp) {
            failExp(
              'EXP_ADVANCE_NON_CONVERGENT',
              `经验扣除未收敛（exp=${exp}, threshold=${nextExp}），已拒绝执行`,
            );
            failed = true;
            break;
          }
          exp = remainingExp;
        } else {
          exp = 0;
        }
        level += 1;
        levelUps += 1;
        if (!Number.isFinite(level)) {
          failExp('ARITHMETIC_OVERFLOW', '等级数值溢出');
          failed = true;
          break;
        }
        const stepRes = tryComputeNextLevelThreshold(
          colDef,
          level,
          evalVars(level),
          isObj ? nextExp : undefined,
        );
        if (!stepRes.ok) {
          failExp(stepRes.code, stepRes.message);
          failed = true;
          break;
        }
        nextExp = stepRes.threshold;
        if (!carry) break;
      }
      if (failed) continue;
      if (isObj) {
        row.values[op.expColumn] = {
          level,
          exp,
          ...(nextExp !== undefined ? { nextLevelExp: nextExp } : {}),
        };
        markTouched(rowKey, op.expColumn);
      } else {
        row.values[op.expColumn] = exp;
        markTouched(rowKey, op.expColumn);
        if (levelCol) {
          row.values[levelCol] = level;
          markTouched(rowKey, levelCol);
        }
      }
      continue;
    }

    // add / subtract / set
    const colDef = colMap.get(op.column);
    if (!colDef) {
      pushV('UNKNOWN_COLUMN', `列 '${op.column}' 不存在`, { opIndex, rowKey, column: op.column });
      continue;
    }
    if (colDef.locked) {
      pushV('COLUMN_LOCKED', `列 '${colDef.label}' 已锁定，禁止修改`, {
        opIndex,
        rowKey,
        column: op.column,
      });
      continue;
    }
    if (colDef.type === 'computed_formula') {
      pushV(
        'COMPUTED_COLUMN_READONLY',
        `公式列 '${colDef.label}' 由纯代码公式自动派生，禁止直接赋值`,
        {
          opIndex,
          rowKey,
          column: op.column,
        },
      );
      continue;
    }

    if (op.op === 'add' || op.op === 'subtract') {
      const cur = row.values[op.column];
      const base = typeof cur === 'number' && Number.isFinite(cur) ? cur : 0;
      const next = op.op === 'add' ? base + op.amount : base - op.amount;
      if (!Number.isFinite(next)) {
        pushV('ARITHMETIC_OVERFLOW', `列 '${colDef.label}' 数值溢出`, {
          opIndex,
          rowKey,
          column: op.column,
        });
        continue;
      }
      if (op.allowDebt) allowDebtEffectiveByCell.add(`${rowKey}::${op.column}`);
      row.values[op.column] = next;
      markTouched(rowKey, op.column);
    } else if (op.op === 'set') {
      if (
        colDef.type === 'cooldown_timer' &&
        typeof row.values[op.column] === 'number' &&
        (row.values[op.column] as number) > 0 &&
        typeof op.value === 'number' &&
        op.value > 0 &&
        !op.forceCooldownOverride
      ) {
        pushV(
          'COOLDOWN_ACTIVE',
          `冷却计时器 '${colDef.label}' 尚余 ${row.values[op.column]}，冷却归零前禁止再次触发`,
          {
            opIndex,
            rowKey,
            column: op.column,
          },
        );
        continue;
      }
      if (op.allowDebt) allowDebtEffectiveByCell.add(`${rowKey}::${op.column}`);
      row.values[op.column] = structuredClone(op.value);
      markTouched(rowKey, op.column);
    }
  }

  // 重算所有 computed_formula 派生列，并在 tolerant_clamp 模式下自动钳位白名单有界数值
  const formulaViolations = recomputeComputedColumns(workingDef, workingRows);
  violations.push(...formulaViolations);
  let clampedCells: ClampedCellRecord[] = [];
  if (enableClamp && violations.length === 0) {
    clampedCells = clampTolerantRowCells(
      workingDef,
      workingRows,
      touchedColumnsByRow,
      allowDebtEffectiveByCell,
      globalAllowDebt,
      opIndexOffset,
    );
    if (clampedCells.length > 0)
      violations.push(...recomputeComputedColumns(workingDef, workingRows));
  }

  // 校验所有列级约束与表级不变量
  const invariantViolations = checkColumnAndRowInvariants(
    workingDef,
    workingRows,
    beforeByRowKey,
    touchedColumnsByRow,
    allowDebtEffectiveByCell,
    globalAllowDebt,
  );
  violations.push(
    ...(opIndexOffset !== undefined
      ? invariantViolations.map((v) => ({ ...v, opIndex: v.opIndex ?? opIndexOffset }))
      : invariantViolations),
  );

  if (violations.length > 0) {
    return {
      ok: false,
      applied: false,
      dryRun,
      def: previousDef,
      rows: previousRows,
      previousRows,
      changes: [],
      violations,
    };
  }

  const deltaRecord = buildDeltaRecord(workingDef, previousRows, workingRows, parsedOps, opts);
  return {
    ok: true,
    applied: !dryRun,
    dryRun,
    def: workingDef,
    rows: workingRows,
    previousRows,
    changes: deltaRecord.changes,
    violations: [],
    ...(clampedCells.length > 0 ? { clampedCells } : {}),
    appliedOps: parsedOps,
    deltaRecord,
  };
}

// ── 正文面板结构触发决策与确定性内联渲染 ──

export type CustomTableInlineTrigger =
  | 'first_awakening_or_unlock'
  | 'major_breakthrough_or_upgrade'
  | 'structural_arc_boundary'
  | 'routine_delta';

export const CUSTOM_TABLE_DISPLAY_TRIGGERS: Readonly<Record<CustomTableInlineTrigger, string>> = {
  first_awakening_or_unlock:
    '初次觉醒或新系统模块解锁：渲染完整系统面板（Full HUD）建立读者具象认知。',
  major_breakthrough_or_upgrade:
    '境界大突破、系统升维（v1.0→v2.0）或核心质变：渲染完整面板盘点全量属性与新能力。',
  structural_arc_boundary:
    '跨完整事件单元或大战前夕需读者盘点底牌的结构节点（绝不按固定章数机械刷屏）：渲染完整面板。',
  routine_delta:
    '日常收支、单次击杀微调或任务推进：一律只渲染 1~2 行极简结算提示（Compact Toast），严禁水字数。',
};

/** 按叙事结构节点决定内联面板展示模式：仅三类结构节点出 `'full'`，日常一律 `'compact'`。 */
export function recommendCustomTableRenderMode(
  trigger: CustomTableInlineTrigger,
): 'full' | 'compact' {
  return trigger === 'routine_delta' ? 'compact' : 'full';
}

const isEmptyValue = (val: unknown): boolean =>
  val === undefined || val === null || val === '' || (Array.isArray(val) && val.length === 0);
const isEmptyOrZeroValue = (val: unknown): boolean => isEmptyValue(val) || val === 0;

const ASCENDING_RISK_KEY_RE =
  /(?:^|_)(?:risk|damage|corruption|contamination|heat|stress|fatigue|infection|load|danger|alert|erosion|distortion|madness|sanity_loss|ash|attrition|loss|wear|decay|toxicity|pollution)(?:$|_)/i;
const ASCENDING_RISK_LABEL_RE =
  /(?:灰化|损耗|污染|腐蚀|黑化|压力|疲劳|负荷|危险|警报|畸变|侵蚀|狂化|磨损|感染|毒性|过热|损伤|负担)/;
const HUMAN_ROW_LABEL_COL_RE =
  /(name|title|label|subject|entity|project|character|unit|姓名|名称|名字|项目|标题|人物|角色|单位|条目|地标|地点|对象)/i;
const TECH_ID_COL_KEY_RE = /(?:^|_)id$/i;

/** 判断有界仪表/数值列是否为「高值危险 / 递增风险」指标（0 为安全，逼近上限为告警/危急）。 */
export function isAscendingRiskColumn(col: Pick<CustomColumnDef, 'key' | 'label'>): boolean {
  const key = col.key.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return ASCENDING_RISK_KEY_RE.test(key) || ASCENDING_RISK_LABEL_RE.test(col.label);
}

/** 解析自定义系统表行的可读显示名称：优先标准名列，再匹配名称/项目类文本列，再回退主键列与 rowKey。 */
export function resolveCustomTableRowDisplayLabel(
  def: Pick<CustomWorldTableDef, 'columns' | 'primaryKeyColumn'>,
  row: CustomTableRow,
): string {
  const read = (k: string): string | undefined => {
    const v = row.values[k];
    return typeof v === 'string' && v.trim() && v.trim() !== row.rowKey ? v.trim() : undefined;
  };
  for (const key of ['title', 'name', 'label']) {
    const hit = read(key);
    if (hit) return hit;
  }
  const semanticCol = def.columns.find(
    (c) =>
      c.type === 'text' &&
      !TECH_ID_COL_KEY_RE.test(c.key) &&
      HUMAN_ROW_LABEL_COL_RE.test(`${c.key} ${c.label}`) &&
      read(c.key),
  );
  if (semanticCol) return read(semanticCol.key)!;
  const pkVal = row.values[def.primaryKeyColumn];
  return typeof pkVal === 'string' && pkVal.trim() ? pkVal.trim() : row.rowKey;
}

function formatCellValue(val: unknown, unit?: string): string {
  if (val === undefined || val === null) return '';
  if (isLevelProgressObject(val)) {
    const expStr =
      val.nextLevelExp !== undefined ? `${val.exp}/${val.nextLevelExp}` : String(val.exp);
    return `Lv.${val.level} (${expStr})`;
  }
  if (Array.isArray(val)) return val.join('、');
  const raw = String(val);
  return unit ? `${raw}${unit}` : raw;
}

function interpolateTemplate(template: string, tokens: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, key: string) =>
    Object.hasOwn(tokens, key) ? tokens[key] : '',
  );
}

const renderTemplateLines = (tpl: string, tokens: Readonly<Record<string, string>>): string =>
  interpolateTemplate(tpl, tokens)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
    .join('\n');

function buildTemplateTokens(
  def: CustomWorldTableDef,
  row: CustomTableRow | undefined,
  extra: Record<string, string>,
  omitZero: boolean,
  honorHiddenZero: boolean,
): Record<string, string> {
  const tokens: Record<string, string> = {
    tableName: def.name,
    rowKey: row?.rowKey ?? '',
    ...extra,
  };
  if (row) {
    for (const col of def.columns) {
      const val = row.values[col.key];
      const omit =
        honorHiddenZero && (isEmptyValue(val) || (omitZero && col.hiddenWhenZero && val === 0));
      tokens[col.key] = omit ? '' : formatCellValue(val, col.unit);
    }
  }
  return tokens;
}

/** 确定性渲染自定义系统表正文内联文本（Full HUD vs 1~2 行 Compact Toast）。 */
export function renderCustomTableInline(
  defInput: CustomWorldTableDefInput,
  rows: readonly CustomTableRow[],
  prevRows?: readonly CustomTableRow[],
  mode: 'full' | 'compact' = 'compact',
): string {
  const def = customWorldTableDefSchema.parse(defInput);
  const omitZero = def.inlineRender?.omitZeroOrEmpty ?? true;
  const prevMap = new Map((prevRows ?? []).map((r) => [r.rowKey, r]));

  if (mode === 'compact') {
    const deltaParts: string[] = [];
    for (const row of rows) {
      const prev = prevMap.get(row.rowKey);
      for (const col of def.columns) {
        const after = row.values[col.key];
        const before = prev?.values[col.key];
        if (prev && JSON.stringify(before) === JSON.stringify(after)) continue;
        if (!prev && omitZero && isEmptyOrZeroValue(after)) continue;
        if (typeof before === 'number' && typeof after === 'number') {
          const diff = after - before;
          if (diff === 0 && omitZero) continue;
          const sign = diff > 0 ? `+${diff}` : String(diff);
          deltaParts.push(
            `${col.label}${sign}${col.unit ?? ''}（当前：${formatCellValue(after, col.unit)}）`,
          );
        } else if (isLevelProgressObject(before) && isLevelProgressObject(after)) {
          const lvlNote = after.level > before.level ? ` ↑Lv.${after.level}` : '';
          deltaParts.push(`${col.label}${lvlNote}（${formatCellValue(after)}）`);
        } else {
          deltaParts.push(`${col.label} → ${formatCellValue(after, col.unit)}`);
        }
      }
    }
    if (deltaParts.length === 0) return '';
    const summaryText = deltaParts.join('，');
    if (def.inlineRender?.compactDeltaTemplate) {
      const tokens = buildTemplateTokens(def, rows[0], { delta: summaryText }, omitZero, false);
      const rendered = interpolateTemplate(def.inlineRender.compactDeltaTemplate, tokens).trim();
      if (rendered.length > 0) return rendered;
    }
    return `【${def.name}】${summaryText}`;
  }

  // Full HUD 模式
  const visibleRows = rows.slice(0, def.inlineRender?.maxRowsInFull ?? rows.length);
  const formattedRows = visibleRows
    .map((row) => {
      const rowParts: string[] = [];
      let hasPrimaryLabelInParts = false;
      const displayLabel = resolveCustomTableRowDisplayLabel(def, row);
      const hasHumanLabel = displayLabel !== row.rowKey;
      for (const col of def.columns) {
        const val = row.values[col.key];
        if (omitZero && (col.hiddenWhenZero || isEmptyOrZeroValue(val))) continue;
        if (hasHumanLabel && typeof val === 'string' && val.trim() === displayLabel) {
          hasPrimaryLabelInParts = true;
        }
        rowParts.push(`${col.label}：${formatCellValue(val, col.unit)}`);
      }
      if (rowParts.length === 0) return '';
      const prefix =
        def.mode === 'singleton_kv' || hasPrimaryLabelInParts ? '' : `${displayLabel} — `;
      return `${prefix}${rowParts.join(' | ')}`;
    })
    .filter((line) => line.length > 0);

  const fullTpl = def.inlineRender?.fullTemplate;
  if (fullTpl?.includes('{{rows}}')) {
    const tokens = buildTemplateTokens(
      def,
      visibleRows[0],
      { rows: formattedRows.join('\n') },
      omitZero,
      true,
    );
    return renderTemplateLines(fullTpl, tokens);
  }
  if (!fullTpl) return [`【${def.name}】`, ...formattedRows].join('\n');
  const renderedRows = visibleRows
    .map((row) => renderTemplateLines(fullTpl, buildTemplateTokens(def, row, {}, omitZero, true)))
    .filter(Boolean);
  return [`【${def.name}】`, ...renderedRows].join('\n');
}

// ── Wave 10.1A：内置 4 大流派 6 张结构化自定义系统表蓝图（BUILTIN_CUSTOM_TABLE_PRESETS）──
//
// 将 `skills/world-system-architect/references/custom-system-tables-presets.md` 中的行业蓝图
// 正式代码化为类型安全的单源预设：每张表均经 `customWorldTableDefSchema` 校验，所有公式与断言
// 仅使用纯代码安全 AST（零 eval），并携带推荐流派标签与示例初始行供开书/世界表设计器一键装配。

export interface BuiltinCustomTablePreset {
  readonly presetId: string;
  readonly genreGroup:
    | 'cultivation_sect'
    | 'court_bureaucracy'
    | 'apocalypse_base'
    | 'urban_business'
    | 'universal_system';
  readonly name: string;
  readonly summary: string;
  readonly genreTags: readonly string[];
  readonly tableDef: CustomWorldTableDef;
  readonly sampleInitialRows: readonly CustomTableRow[];
}

function defineCustomTablePreset(input: {
  presetId: string;
  genreGroup: BuiltinCustomTablePreset['genreGroup'];
  name: string;
  summary: string;
  genreTags: readonly string[];
  tableDef: CustomWorldTableDefInput;
  sampleInitialRows: readonly CustomTableRow[];
}): BuiltinCustomTablePreset {
  const parsedDef = customWorldTableDefSchema.parse(input.tableDef);
  const parsedRows = input.sampleInitialRows.map((row) => customTableRowSchema.parse(row));
  return Object.freeze({
    presetId: input.presetId,
    genreGroup: input.genreGroup,
    name: input.name,
    summary: input.summary,
    genreTags: Object.freeze([...input.genreTags]),
    tableDef: Object.freeze(parsedDef),
    sampleInitialRows: Object.freeze(parsedRows),
  });
}

export const BUILTIN_CUSTOM_TABLE_PRESETS: readonly BuiltinCustomTablePreset[] = Object.freeze([
  defineCustomTablePreset({
    presetId: 'cultivation-sect-resource-ledger',
    genreGroup: 'cultivation_sect',
    name: '修仙宗门·境界瓶颈与灵石资源账',
    summary:
      '跟踪修士境界、真元瓶颈、宗门累计贡献与灵石收支余额，防止瓶颈未破强行溢出升级或凭空多出灵石。',
    genreTags: ['玄幻', '仙侠', '修真', '家族修仙', '种田', '武侠'],
    tableDef: {
      tableId: 'cultivation_sect_ledger',
      schemaVersion: 1,
      name: '修行境界与灵石资源账',
      category: 'attribute_sheet',
      mode: 'singleton_kv',
      primaryKeyColumn: 'cultivator',
      promptTier: 'scene_brief',
      description: '修仙宗门/家族流核心境界瓶颈与灵石贡献台账。',
      columns: [
        { key: 'cultivator', label: '修士名', type: 'text', required: true },
        {
          key: 'realm',
          label: '大境界',
          type: 'enum',
          enumValues: ['凡胎', '炼气', '筑基', '金丹', '元婴', '化神'],
          defaultValue: '炼气',
        },
        { key: 'sub_stage', label: '小层数', type: 'number', min: 1, max: 9, defaultValue: 1 },
        {
          key: 'bottleneck_sealed',
          label: '瓶颈状态',
          type: 'enum',
          enumValues: ['通畅', '瓶颈卡死'],
          defaultValue: '通畅',
        },
        {
          key: 'true_qi',
          label: '当前真元',
          type: 'bounded_meter',
          min: 0,
          maxColRef: 'qi_cap',
          defaultValue: 40,
        },
        { key: 'qi_cap', label: '真元上限', type: 'computed_formula', formula: 'sub_stage * 120' },
        {
          key: 'spirit_stones',
          label: '灵石余额',
          type: 'currency',
          unit: '下品灵石',
          min: 0,
          defaultValue: 100,
        },
        {
          key: 'total_contribution',
          label: '宗门累计贡献',
          type: 'number',
          min: 0,
          defaultValue: 0,
        },
      ],
      invariants: [
        {
          kind: 'maxColRef',
          column: 'true_qi',
          maxColRef: 'qi_cap',
          min: 0,
          message: '真元不得超过当前层数上限',
        },
        { kind: 'min', column: 'spirit_stones', min: 0, message: '灵石余额不可透支为负' },
        {
          kind: 'monotonic',
          column: 'total_contribution',
          direction: 'non_decreasing',
          message: '历史累计贡献单调不减',
        },
        {
          kind: 'assertion',
          expr: "bottleneck_sealed == '通畅' || true_qi <= qi_cap",
          message: '瓶颈卡死未破前真元不得溢出破境',
        },
      ],
      inlineRender: {
        fullTemplate:
          '【{{tableName}}】{{cultivator}} | {{realm}}{{sub_stage}}层（{{bottleneck_sealed}}）| 真元 {{true_qi}}/{{qi_cap}} | 灵石 {{spirit_stones}} | 贡献 {{total_contribution}}',
        compactDeltaTemplate: '[宗门账] {{delta}}',
        omitZeroOrEmpty: true,
      },
    },
    sampleInitialRows: [
      {
        rowKey: 'protagonist',
        values: {
          cultivator: '主角',
          realm: '炼气',
          sub_stage: 3,
          bottleneck_sealed: '通畅',
          true_qi: 180,
          spirit_stones: 240,
          total_contribution: 60,
        },
      },
    ],
  }),
  defineCustomTablePreset({
    presetId: 'court-bureaucracy-faction-board',
    genreGroup: 'court_bureaucracy',
    name: '朝堂官僚·派系势力与领地钱粮表',
    summary: '量化朝堂派系或诸侯领地的银库、粮仓、兵力、民心与旬日净税，支持绑定世界图册区域角标。',
    genreTags: ['历史', '权谋', '朝堂争霸', '宅斗权谋', '军事', '奇幻', '西幻', '种田'],
    tableDef: {
      tableId: 'court_faction_economy',
      schemaVersion: 1,
      name: '朝堂派系与钱粮势力表',
      category: 'faction_economy',
      mode: 'multi_row',
      primaryKeyColumn: 'faction_id',
      promptTier: 'scene_brief',
      description: '跟踪各州郡领地或朝堂派系的财政、粮秣、兵员与民心。',
      columns: [
        { key: 'faction_id', label: '派系/州郡', type: 'text', required: true },
        {
          key: 'treasury',
          label: '府库银两',
          type: 'currency',
          unit: '两',
          min: 0,
          defaultValue: 5000,
        },
        {
          key: 'food_stock',
          label: '存粮',
          type: 'bounded_meter',
          min: 0,
          maxColRef: 'granary_cap',
          unit: '石',
          defaultValue: 1200,
        },
        {
          key: 'granary_cap',
          label: '仓容上限',
          type: 'number',
          min: 100,
          unit: '石',
          defaultValue: 3000,
        },
        {
          key: 'garrison',
          label: '可用兵马',
          type: 'number',
          min: 0,
          unit: '人',
          defaultValue: 800,
        },
        {
          key: 'morale',
          label: '民心/士气',
          type: 'bounded_meter',
          min: 0,
          max: 100,
          defaultValue: 65,
        },
        {
          key: 'daily_net_tax',
          label: '日净税入',
          type: 'computed_formula',
          unit: '两',
          formula: 'floor(morale * 3.5) - 80',
        },
      ],
      invariants: [
        { kind: 'min', column: 'treasury', min: 0, message: '府库银两不得低于 0' },
        {
          kind: 'maxColRef',
          column: 'food_stock',
          maxColRef: 'granary_cap',
          min: 0,
          message: '存粮不得超出仓容上限',
        },
      ],
      spatialBinding: {
        enabled: true,
        locationColumnKey: 'faction_id',
        overlayColumnKeys: ['treasury', 'food_stock', 'garrison', 'morale'],
        primaryMetricKey: 'morale',
      },
      inlineRender: {
        fullTemplate: '【{{tableName}}】\n{{rows}}',
        compactDeltaTemplate: '[钱粮政报] {{delta}}',
        omitZeroOrEmpty: true,
        maxRowsInFull: 8,
      },
    },
    sampleInitialRows: [
      {
        rowKey: 'jingzhou',
        values: {
          faction_id: '荆州本阵',
          treasury: 6400,
          food_stock: 1800,
          granary_cap: 3000,
          garrison: 1200,
          morale: 72,
        },
      },
    ],
  }),
  defineCustomTablePreset({
    presetId: 'apocalypse-base-survival-ledger',
    genreGroup: 'apocalypse_base',
    name: '末世基地·生存物资与防线警戒账',
    summary:
      '核算避难所人口、口粮日耗、净水、医疗药品、防线耐久与外部尸潮/污染警戒度，硬锁零穿帮求生硬账。',
    genreTags: ['末世囤货', '科幻', '废土', '赛博朋克', '规则怪谈', '克苏鲁'],
    tableDef: {
      tableId: 'apocalypse_base_ledger',
      schemaVersion: 1,
      name: '末世避难所生存物资账',
      category: 'faction_economy',
      mode: 'singleton_kv',
      primaryKeyColumn: 'base_name',
      promptTier: 'scene_brief',
      description: '末日天灾/废土聚落生存物资、日耗与防线警戒状态账本。',
      columns: [
        { key: 'base_name', label: '据点名', type: 'text', required: true },
        {
          key: 'population',
          label: '幸存人口',
          type: 'number',
          min: 0,
          unit: '人',
          defaultValue: 25,
        },
        {
          key: 'food_stock',
          label: '净粮储备',
          type: 'bounded_meter',
          min: 0,
          maxColRef: 'storage_cap',
          unit: '份',
          defaultValue: 300,
        },
        {
          key: 'storage_cap',
          label: '仓库容量',
          type: 'number',
          min: 100,
          unit: '份',
          defaultValue: 1000,
        },
        {
          key: 'food_income',
          label: '日均搜集/产出',
          type: 'number',
          min: 0,
          unit: '份',
          defaultValue: 40,
        },
        {
          key: 'daily_food_net',
          label: '口粮日净变动',
          type: 'computed_formula',
          unit: '份/日',
          formula: 'food_income - population * 2',
        },
        {
          key: 'medicine_units',
          label: '医疗药品',
          type: 'number',
          min: 0,
          unit: '剂',
          defaultValue: 30,
        },
        {
          key: 'defense_integrity',
          label: '防线完整度',
          type: 'bounded_meter',
          min: 0,
          max: 100,
          unit: '%',
          defaultValue: 85,
        },
        {
          key: 'threat_alert',
          label: '外部警戒度',
          type: 'bounded_meter',
          min: 0,
          max: 100,
          defaultValue: 20,
        },
      ],
      invariants: [
        {
          kind: 'maxColRef',
          column: 'food_stock',
          maxColRef: 'storage_cap',
          min: 0,
          message: '储备粮不得超过仓库容量',
        },
        { kind: 'min', column: 'medicine_units', min: 0, message: '医疗药品不可为负' },
        {
          kind: 'assertion',
          expr: 'defense_integrity > 0 || threat_alert >= 80',
          message: '防线彻底溃破时外部警戒必入高危',
        },
      ],
      spatialBinding: {
        enabled: true,
        locationColumnKey: 'base_name',
        overlayColumnKeys: ['population', 'food_stock', 'defense_integrity', 'threat_alert'],
        primaryMetricKey: 'defense_integrity',
      },
      inlineRender: {
        fullTemplate:
          '【{{tableName}}】{{base_name}} | 人口 {{population}} | 口粮 {{food_stock}}/{{storage_cap}}（日净 {{daily_food_net}}）| 药品 {{medicine_units}} | 防线 {{defense_integrity}} | 警戒 {{threat_alert}}',
        compactDeltaTemplate: '[避难所物资] {{delta}}',
        omitZeroOrEmpty: true,
      },
    },
    sampleInitialRows: [
      {
        rowKey: 'shelter_alpha',
        values: {
          base_name: '北郊冷库据点',
          population: 28,
          food_stock: 420,
          storage_cap: 1000,
          food_income: 50,
          medicine_units: 36,
          defense_integrity: 88,
          threat_alert: 25,
        },
      },
    ],
  }),
  defineCustomTablePreset({
    presetId: 'urban-corporate-finance-equity',
    genreGroup: 'urban_business',
    name: '商战公司·财报现金流与股权表',
    summary:
      '追踪多家公司/项目的营收、运营成本、净利润、账面现金流、持股比例与资本市场估值，杜绝商战算错账。',
    genreTags: ['都市', '商战', '职场', '文娱', '年代', '现实'],
    tableDef: {
      tableId: 'urban_corporate_finance',
      schemaVersion: 1,
      name: '商战公司财报与股权表',
      category: 'faction_economy',
      mode: 'multi_row',
      primaryKeyColumn: 'company_id',
      promptTier: 'scene_brief',
      description: '都市商战、文娱资本与实业创业财报/持股控制权追踪表。',
      columns: [
        { key: 'company_id', label: '公司/厂牌', type: 'text', required: true },
        {
          key: 'cash_reserve',
          label: '账面现金流',
          type: 'currency',
          unit: '万元',
          allowDebt: true,
          defaultValue: 500,
        },
        {
          key: 'revenue',
          label: '当期营收',
          type: 'number',
          min: 0,
          unit: '万元',
          defaultValue: 320,
        },
        {
          key: 'operating_cost',
          label: '当期成本',
          type: 'number',
          min: 0,
          unit: '万元',
          defaultValue: 210,
        },
        {
          key: 'net_profit',
          label: '当期净利润',
          type: 'computed_formula',
          unit: '万元',
          formula: 'round(revenue - operating_cost)',
        },
        {
          key: 'protagonist_equity_pct',
          label: '主角持股',
          type: 'bounded_meter',
          min: 0,
          max: 100,
          unit: '%',
          defaultValue: 51,
        },
        {
          key: 'public_heat',
          label: '市场热度/口碑',
          type: 'bounded_meter',
          min: 0,
          max: 100,
          defaultValue: 60,
        },
      ],
      invariants: [
        {
          kind: 'max',
          column: 'protagonist_equity_pct',
          max: 100,
          message: '持股比例不可超过 100%',
        },
        { kind: 'min', column: 'protagonist_equity_pct', min: 0, message: '持股比例不可小于 0%' },
      ],
      inlineRender: {
        fullTemplate: '【{{tableName}}】\n{{rows}}',
        compactDeltaTemplate: '[财报快讯] {{delta}}',
        omitZeroOrEmpty: true,
        maxRowsInFull: 6,
      },
    },
    sampleInitialRows: [
      {
        rowKey: 'main_corp',
        values: {
          company_id: '星河科技',
          cash_reserve: 820,
          revenue: 460,
          operating_cost: 290,
          protagonist_equity_pct: 55,
          public_heat: 68,
        },
      },
    ],
  }),
  defineCustomTablePreset({
    presetId: 'universal-litrpg-system-panel',
    genreGroup: 'universal_system',
    name: '通用系统面板·等级经验与生命上限',
    summary:
      '面向系统流、游戏异界、无限流与副本生存的宿主核心属性面板，内置经验自动进位升级与生命上限 AST 公式。',
    genreTags: ['系统流', '游戏', '无限流', '奇幻', '玄幻', '体育'],
    tableDef: {
      tableId: 'host_system_panel',
      schemaVersion: 1,
      name: '宿主核心系统面板',
      category: 'system_panel',
      mode: 'singleton_kv',
      primaryKeyColumn: 'hero_id',
      promptTier: 'scene_brief',
      description: 'LitRPG/系统流/游戏异界通用宿主属性与自动进位经验面板。',
      columns: [
        { key: 'hero_id', label: '宿主名', type: 'text', required: true },
        { key: 'level', label: '等级', type: 'number', min: 1, defaultValue: 1 },
        {
          key: 'exp',
          label: '经验槽',
          type: 'level_progress',
          levelColRef: 'level',
          expPerLevelFormula: 'level * 100',
          overflowCarry: true,
        },
        { key: 'vitality', label: '体质', type: 'number', min: 1, defaultValue: 5 },
        {
          key: 'hp_max',
          label: '生命上限',
          type: 'computed_formula',
          formula: '100 + level * 25 + vitality * 10',
        },
        {
          key: 'hp',
          label: '当前生命',
          type: 'bounded_meter',
          min: 0,
          maxColRef: 'hp_max',
          defaultValue: 175,
        },
        {
          key: 'credits',
          label: '积分/金币',
          type: 'currency',
          unit: '点',
          min: 0,
          defaultValue: 0,
        },
        { key: 'status_tags', label: '常驻状态', type: 'tag_list', defaultValue: [] },
      ],
      invariants: [
        {
          kind: 'maxColRef',
          column: 'hp',
          maxColRef: 'hp_max',
          min: 0,
          message: '当前生命不得高于生命上限',
        },
        { kind: 'min', column: 'credits', min: 0, message: '积分/金币余额不得为负' },
      ],
      inlineRender: {
        fullTemplate:
          '【{{tableName}}】{{hero_id}} Lv.{{level}} | HP {{hp}}/{{hp_max}} | 体质 {{vitality}} | 积分 {{credits}} | 状态 {{status_tags}}',
        compactDeltaTemplate: '[面板] {{delta}}',
        omitZeroOrEmpty: true,
      },
    },
    sampleInitialRows: [
      {
        rowKey: 'host',
        values: {
          hero_id: '主角',
          level: 1,
          exp: 20,
          vitality: 5,
          hp: 175,
          credits: 100,
          status_tags: ['初入觉醒'],
        },
      },
    ],
  }),
  defineCustomTablePreset({
    presetId: 'universal-affinity-quest-ledger',
    genreGroup: 'universal_system',
    name: '通用好感关系与悬赏任务账',
    summary:
      '统一管理关键角色好感度/信任加权分、攻略里程碑与悬赏/快穿任务进度，适配言情、轻小说、快穿与同人。',
    genreTags: [
      '言情',
      '甜宠',
      '轻小说',
      '快穿',
      '综漫救赎',
      '恋爱修罗场',
      '追妻火葬场',
      '穿书吃瓜',
    ],
    tableDef: {
      tableId: 'affinity_quest_board',
      schemaVersion: 1,
      name: '角色好感与任务进度账',
      category: 'quest_board',
      mode: 'multi_row',
      primaryKeyColumn: 'target_id',
      promptTier: 'scene_brief',
      description: '跟踪关键角色好感度、信任修正与当前主支线任务状态。',
      columns: [
        { key: 'target_id', label: '角色/任务名', type: 'text', required: true },
        {
          key: 'affinity',
          label: '基础好感',
          type: 'bounded_meter',
          min: -100,
          max: 100,
          defaultValue: 10,
        },
        {
          key: 'trust_bonus',
          label: '信任加权',
          type: 'number',
          min: -50,
          max: 50,
          defaultValue: 0,
        },
        {
          key: 'bond_score',
          label: '综合羁绊分',
          type: 'computed_formula',
          formula: 'min(100, max(-100, affinity + trust_bonus))',
        },
        {
          key: 'status',
          label: '当前阶段',
          type: 'enum',
          enumValues: ['未开启', '进行中', '临界试探', '已达成', '已破裂'],
          defaultValue: '进行中',
        },
        { key: 'reward_points', label: '攻略/悬赏点数', type: 'number', min: 0, defaultValue: 0 },
      ],
      invariants: [
        { kind: 'min', column: 'reward_points', min: 0, message: '任务奖励点数不得为负' },
      ],
      inlineRender: {
        fullTemplate: '【{{tableName}}】\n{{rows}}',
        compactDeltaTemplate: '[羁绊/任务] {{delta}}',
        omitZeroOrEmpty: true,
        maxRowsInFull: 8,
      },
    },
    sampleInitialRows: [
      {
        rowKey: 'main_bond',
        values: {
          target_id: '核心搭档',
          affinity: 25,
          trust_bonus: 5,
          status: '进行中',
          reward_points: 10,
        },
      },
    ],
  }),
]);

export function getBuiltinCustomTablePreset(
  presetId: string,
): BuiltinCustomTablePreset | undefined {
  const trimmed = presetId.trim();
  return trimmed ? BUILTIN_CUSTOM_TABLE_PRESETS.find((p) => p.presetId === trimmed) : undefined;
}

export function resolveCustomTablePresetsForGenres(
  genreTags: readonly string[],
): BuiltinCustomTablePreset[] {
  const normalized = genreTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (normalized.length === 0) return [BUILTIN_CUSTOM_TABLE_PRESETS[4]!];
  const matched = BUILTIN_CUSTOM_TABLE_PRESETS.filter((p) =>
    p.genreTags.some((tag) => normalized.includes(tag.toLowerCase())),
  );
  return matched.length > 0 ? matched : [BUILTIN_CUSTOM_TABLE_PRESETS[4]!];
}
