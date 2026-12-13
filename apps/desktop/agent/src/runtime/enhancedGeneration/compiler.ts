import type {
  EnhancedCompiledProgram,
  EnhancedCompileResult,
  EnhancedExpression,
  EnhancedFidelityAcceptance,
  EnhancedIRBinding,
  EnhancedPredicate,
  EnhancedRequirementIR,
  EnhancedSourceAnchor,
} from './types';
import { enhancedCopy, enhancedHash } from './value';

const compiled = new WeakSet<EnhancedCompiledProgram>();
const types = new Set(['string', 'number', 'boolean', 'object', 'array']);
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
function publicPredicate(p: EnhancedPredicate): EnhancedPredicate {
  switch (p.kind) {
    case 'type':
      return { kind: p.kind, path: p.path, type: p.type };
    case 'equals':
      return { kind: p.kind, path: p.path, value: p.value };
    case 'keys':
      return { kind: p.kind, path: p.path, keys: p.keys, exact: p.exact };
    case 'length':
      return {
        kind: p.kind,
        path: p.path,
        unit: p.unit,
        ...(p.min !== undefined ? { min: p.min } : {}),
        ...(p.max !== undefined ? { max: p.max } : {}),
      };
    case 'semantic':
      return {
        kind: p.kind,
        predicate: p.predicate,
        revision: p.revision,
        operands: p.operands,
        materialIds: p.materialIds,
      };
  }
}
function publicExpression(e: EnhancedExpression): EnhancedExpression {
  switch (e.op) {
    case 'assertion':
      return { op: e.op, id: e.id };
    case 'all':
    case 'any':
      return { op: e.op, args: e.args.map(publicExpression) };
    case 'not':
      return { op: e.op, arg: publicExpression(e.arg) };
    case 'implies':
      return { op: e.op, condition: publicExpression(e.condition), then: publicExpression(e.then) };
  }
}

export function enhancedRequirementBinding(ir: EnhancedRequirementIR): EnhancedIRBinding {
  return Object.freeze({ irHash: enhancedHash(ir), sourceSetHash: enhancedHash(ir.sources) });
}

/** Deterministic IR -> AST only. The host still owns completeness/meaning of the inventory. */
export function compileEnhancedRequirements(
  input: EnhancedRequirementIR,
  fidelity: EnhancedFidelityAcceptance,
): EnhancedCompileResult {
  const fail = (code: string, detail: string): EnhancedCompileResult => ({
    ok: false,
    reason: { kind: 'compilation', code, detail },
  });
  try {
    const ir = enhancedCopy(input);
    const binding = enhancedRequirementBinding(ir);
    if (ir.version !== 'closure-requirements/1' || !nonempty(ir.revision))
      return fail('invalid-version', 'A versioned requirement IR is required');
    if (!ir.sources.length || !ir.requirements.length || !ir.fields.length || !ir.assertions.length)
      return fail(
        'missing-coverage',
        'Sources, effective requirements, output fields and assertions are required',
      );
    const unique = (values: readonly string[]) =>
      values.every(nonempty) && new Set(values).size === values.length;
    if (
      !unique(ir.sources.map((x) => x.id)) ||
      !unique(ir.requirements.map((x) => x.id)) ||
      !unique(ir.fields.map((x) => x.name)) ||
      !unique(ir.assertions.map((x) => x.id)) ||
      !unique(ir.materials.map((x) => x.id))
    )
      return fail('duplicate-id', 'IDs must be nonempty and unique within their kind');
    const sourceById = new Map(ir.sources.map((x) => [x.id, x]));
    if (
      ir.sources.some((x) => !nonempty(x.revision) || !nonempty(x.hash)) ||
      ir.materials.some((x) => !nonempty(x.revision) || !nonempty(x.hash))
    )
      return fail('missing-version', 'All sources and materials need a revision and hash');
    const anchored = (anchors: readonly EnhancedSourceAnchor[]) =>
      anchors.length > 0 &&
      anchors.every((a) => {
        const source = sourceById.get(a.id);
        return (
          source && source.revision === a.revision && source.hash === a.hash && nonempty(a.locator)
        );
      });
    if (
      ir.requirements.some(
        (r) => !anchored(r.anchors) || !['structured', 'semantic'].includes(r.interpretation),
      )
    )
      return fail(
        'invalid-source-map',
        'Every effective requirement needs current exact source anchors',
      );
    if (ir.fields.some((f) => !types.has(f.type)))
      return fail('invalid-field', 'Output fields require an explicit nonnullable type');
    const requirementIds = new Set(ir.requirements.map((r) => r.id));
    const materialIds = new Set(ir.materials.map((m) => m.id));
    const covered = new Set<string>();
    for (const assertion of ir.assertions) {
      if (
        !anchored(assertion.anchors) ||
        !assertion.requirementIds.length ||
        !unique(assertion.requirementIds) ||
        assertion.requirementIds.some((id) => !requirementIds.has(id))
      )
        return fail(
          'invalid-source-map',
          `Assertion ${assertion.id} has missing or stale requirement mappings`,
        );
      for (const id of assertion.requirementIds) {
        const requirement = ir.requirements.find((r) => r.id === id)!;
        if (
          !requirement.anchors.every((a) =>
            assertion.anchors.some((b) => enhancedHash(a) === enhancedHash(b)),
          )
        )
          return fail(
            'missing-coverage',
            `Assertion ${assertion.id} does not retain requirement ${id} anchors`,
          );
        covered.add(id);
      }
      const p = assertion.predicate;
      if (p.kind === 'semantic') {
        if (
          !nonempty(p.predicate) ||
          !nonempty(p.revision) ||
          !p.operands ||
          typeof p.operands !== 'object' ||
          Array.isArray(p.operands) ||
          p.materialIds.some((id) => !materialIds.has(id))
        )
          return fail('invalid-predicate', `Invalid semantic predicate ${assertion.id}`);
      } else {
        if (
          !Array.isArray(p.path) ||
          p.path.some((k) => typeof k !== 'string' && !(Number.isSafeInteger(k) && Number(k) >= 0))
        )
          return fail('invalid-path', `Invalid Data path ${assertion.id}`);
        switch (p.kind) {
          case 'type':
            if (!types.has(p.type)) return fail('invalid-predicate', assertion.id);
            break;
          case 'equals':
            break;
          case 'length':
            if (
              !['codepoints', 'items'].includes(p.unit) ||
              (p.min === undefined && p.max === undefined) ||
              [p.min, p.max].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
              (p.min !== undefined && p.max !== undefined && p.min > p.max)
            )
              return fail('invalid-predicate', assertion.id);
            break;
          case 'keys':
            if (!unique(p.keys) || typeof p.exact !== 'boolean')
              return fail('invalid-predicate', assertion.id);
            break;
          default:
            return fail('unknown-predicate', assertion.id);
        }
      }
    }
    if (covered.size !== requirementIds.size)
      return fail('missing-coverage', 'An effective requirement has no assertion');
    const assertionIds = new Set(ir.assertions.map((a) => a.id));
    const used = new Set<string>();
    function expressionValid(expr: EnhancedExpression): boolean {
      switch (expr.op) {
        case 'assertion':
          used.add(expr.id);
          return assertionIds.has(expr.id);
        case 'all':
        case 'any':
          return expr.args.length > 0 && expr.args.every(expressionValid);
        case 'not':
          return expressionValid(expr.arg);
        case 'implies':
          return expressionValid(expr.condition) && expressionValid(expr.then);
        default:
          return false;
      }
    }
    if (!expressionValid(ir.expression) || used.size !== assertionIds.size)
      return fail(
        'invalid-expression',
        'Expression must reference exactly the declared assertions',
      );
    if (
      fidelity.accepted !== true ||
      !nonempty(fidelity.revision) ||
      fidelity.irHash !== binding.irHash ||
      fidelity.sourceSetHash !== binding.sourceSetHash
    )
      return fail(
        'fidelity-required',
        'Independent host fidelity/inferability/material-isolation acceptance must bind this exact IR',
      );
    // Explicit projection: host-private maps, original goal and extra metadata never enter the view.
    const program: EnhancedCompiledProgram = enhancedCopy({
      version: 'closure-compiled/1',
      ...binding,
      ir,
      fidelity: { accepted: true, revision: fidelity.revision, ...binding },
      materialSetHash: enhancedHash(ir.materials),
      assertions: {
        version: 'closure-assertions/1',
        fields: ir.fields.map((f) => ({ name: f.name, type: f.type })),
        assertions: ir.assertions.map((a) => ({
          id: a.id,
          predicate: publicPredicate(a.predicate),
        })),
        expression: publicExpression(ir.expression),
      },
      blankData: Object.fromEntries(ir.fields.map((f) => [f.name, null])),
    });
    compiled.add(program);
    return { ok: true, program };
  } catch (cause) {
    return fail('invalid-ir', cause instanceof Error ? cause.message : 'Invalid requirement IR');
  }
}

export function assertEnhancedCompiled(program: EnhancedCompiledProgram): void {
  if (!compiled.has(program)) throw new TypeError('Expected the original compiled program');
}
