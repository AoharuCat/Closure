import { describe, expect, it, vi } from 'vitest';
import {
  compileEnhancedRequirements,
  createEnhancedCandidate,
  createEnhancedValidator,
  enhancedRequirementBinding,
  type EnhancedEvaluationInput,
  type EnhancedExpression,
  type EnhancedRequirementIR,
} from '../src/runtime/enhancedGeneration';

vi.mock('../src/agent/persistence', () => ({ closeAllDbs: vi.fn() }));

const atom = (id: string): EnhancedExpression => ({ op: 'assertion', id });
const not = (arg: EnhancedExpression): EnhancedExpression => ({ op: 'not', arg });
const all = (...args: EnhancedExpression[]): EnhancedExpression => ({ op: 'all', args });
const any = (...args: EnhancedExpression[]): EnhancedExpression => ({ op: 'any', args });
const implies = (condition: EnhancedExpression, then: EnhancedExpression): EnhancedExpression => ({
  op: 'implies',
  condition,
  then,
});
const accept = async (input: EnhancedEvaluationInput) => ({
  completed: true,
  binding: input.binding,
});
const scope = {
  operationId: 'operation',
  requestId: 'request',
  signal: new AbortController().signal,
};

function validator(expression: EnhancedExpression, semantic = false) {
  const ids = new Set<string>();
  function visit(expr: EnhancedExpression): void {
    switch (expr.op) {
      case 'assertion':
        ids.add(expr.id);
        break;
      case 'all':
      case 'any':
        expr.args.forEach(visit);
        break;
      case 'not':
        visit(expr.arg);
        break;
      case 'implies':
        visit(expr.condition);
        visit(expr.then);
        break;
    }
  }
  visit(expression);
  const source = { id: 'original', revision: '1', hash: 'original-content' };
  const anchors = [{ ...source, locator: 'requirements' }];
  const ir: EnhancedRequirementIR = {
    version: 'closure-requirements/1',
    revision: '1',
    sources: [source],
    materials: [],
    fields: ['a', 'b', 'c'].map((name) => ({ name, type: 'boolean' })),
    requirements: [{ id: 'r', interpretation: semantic ? 'semantic' : 'structured', anchors }],
    assertions: [...ids].map((id) => ({
      id,
      requirementIds: ['r'],
      anchors,
      predicate: semantic
        ? { kind: 'semantic', predicate: id, revision: '1', operands: {}, materialIds: [] }
        : { kind: 'equals', path: [id], value: true },
    })),
    expression,
  };
  const compiled = compileEnhancedRequirements(ir, {
    ...enhancedRequirementBinding(ir),
    accepted: true,
    revision: 'review-1',
  });
  if (!compiled.ok) throw new Error(compiled.reason.code);
  const evaluate = vi.fn(async (input: EnhancedEvaluationInput & { assertionId: string }) => ({
    completed: input.candidate.data[input.assertionId] === true,
    binding: input.binding,
  }));
  return {
    evaluate,
    value: createEnhancedValidator(compiled.program, {
      inputs: { revision: '1', qualificationRef: 'live-sources', evaluate: accept },
      goal: { revision: '1', qualificationRef: 'original-goal', evaluate: accept },
      ...(semantic
        ? { semantic: { revision: '1', qualificationRef: 'qualified-evaluator', evaluate } }
        : {}),
    }),
  };
}

describe('boolean expression failure attribution', () => {
  it.each([
    {
      name: 'negated true atom',
      expression: not(atom('a')),
      data: { a: true, b: false, c: false },
      ids: ['a'],
      code: 'expected-false',
    },
    {
      name: 'satisfied negation beside a failure',
      expression: all(not(atom('a')), atom('b')),
      data: { a: false, b: false, c: false },
      ids: ['b'],
      code: 'equals',
    },
    {
      name: 'satisfied alternative beside a failure',
      expression: all(any(atom('a'), atom('b')), atom('c')),
      data: { a: false, b: true, c: false },
      ids: ['c'],
      code: 'equals',
    },
    {
      name: 'false implication premise beside a failure',
      expression: all(implies(atom('a'), atom('b')), atom('c')),
      data: { a: false, b: false, c: false },
      ids: ['c'],
      code: 'equals',
    },
    {
      name: 'true implication with a failed consequence',
      expression: implies(atom('a'), atom('b')),
      data: { a: true, b: false, c: false },
      ids: ['b'],
      code: 'equals',
    },
    {
      name: 'all alternatives fail',
      expression: any(atom('a'), atom('b')),
      data: { a: false, b: false, c: false },
      ids: ['a', 'b'],
      code: 'equals',
    },
    {
      name: 'negated implication with a false premise',
      expression: not(implies(atom('a'), atom('b'))),
      data: { a: false, b: true, c: false },
      ids: ['a'],
      code: 'equals',
    },
    {
      name: 'negated implication with a true consequence',
      expression: not(implies(atom('a'), atom('b'))),
      data: { a: true, b: true, c: false },
      ids: ['b'],
      code: 'expected-false',
    },
  ])('reports only violated assertions: $name', async ({ expression, data, ids, code }) => {
    const result = await validator(expression).value.validate(scope, createEnhancedCandidate(data));
    expect(result.completed).toBe(false);
    expect(result.fault).toBeUndefined();
    expect(result.failures.map((failure) => failure.assertionId)).toEqual(ids);
    expect(result.failures.every((failure) => failure.code === code)).toBe(true);
  });

  it.each([
    {
      name: 'NOT ALL',
      expression: not(all(atom('a'), atom('b'))),
      expected: (a: boolean, b: boolean) => !(a && b),
    },
    {
      name: 'NOT ANY',
      expression: not(any(atom('a'), atom('b'))),
      expected: (a: boolean, b: boolean) => !(a || b),
    },
    {
      name: 'implication',
      expression: implies(atom('a'), atom('b')),
      expected: (a: boolean, b: boolean) => !a || b,
    },
    {
      name: 'negated implication',
      expression: not(implies(atom('a'), atom('b'))),
      expected: (a: boolean, b: boolean) => a && !b,
    },
  ])('preserves the full truth table for $name', async ({ expression, expected }) => {
    const instance = validator(expression).value;
    for (const a of [false, true])
      for (const b of [false, true]) {
        const result = await instance.validate(scope, createEnhancedCandidate({ a, b, c: false }));
        expect(result.completed).toBe(expected(a, b));
        expect(result.fault).toBeUndefined();
        expect(result.failures.length === 0).toBe(result.completed);
      }
  });

  it('reuses a real semantic observation across opposite polarities without reporting a satisfied branch', async () => {
    const instance = validator(all(any(atom('a'), not(atom('a'))), atom('b')), true);
    const result = await instance.value.validate(
      scope,
      createEnhancedCandidate({ a: false, b: false, c: false }),
    );
    expect(result.failures).toEqual([{ assertionId: 'b', code: 'semantic-rejected' }]);
    expect(instance.evaluate.mock.calls.map(([input]) => input.assertionId)).toEqual(['a', 'b']);
  });
});
