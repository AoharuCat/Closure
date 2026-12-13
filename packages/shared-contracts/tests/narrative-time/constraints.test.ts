import { describe, expect, it } from 'vitest';
import { solveConstraints } from '../../src/contracts/narrative-time/constraints';
import type { ConstraintProblem } from '../../src/contracts/narrative-time/constraints';
import { domain } from './fixtures';

function problem(): ConstraintProblem {
  return {
    variables: ['a', 'b', 'c'].map((variableId) => ({ variableId, domain: { ...domain } })),
    constraints: [
      { constraintId: 'a-day', from: null, to: 'a', min: '10', max: '10' },
      { constraintId: 'three-after', from: 'a', to: 'b', min: '3', max: '3' },
      { constraintId: 'duration', from: 'b', to: 'c', min: '2', max: '4' },
    ],
  };
}
describe('bounded structured difference solver', () => {
  it('computes independent known absolute/difference ranges', () => {
    const result = solveConstraints(problem());
    expect(result.status).toBe('feasible');
    if (result.status !== 'feasible') throw new Error('Expected feasible');
    expect(result.bounds).toEqual([
      { variableId: 'a', range: { lower: '10', upper: '10' } },
      { variableId: 'b', range: { lower: '13', upper: '13' } },
      { variableId: 'c', range: { lower: '15', upper: '17' } },
    ]);
    expect(
      result.differences.find((bound) => bound.from === 'a' && bound.to === 'c')?.range,
    ).toEqual({ lower: '5', upper: '7' });
    expect(result.work).toBeGreaterThan(0);
  });
  it('returns original IDs for an inconsistent cycle', () => {
    const input = problem();
    input.constraints.push({ constraintId: 'back-before', from: 'c', to: 'a', min: '1' });
    const result = solveConstraints(input);
    expect(result.status).toBe('conflict');
    if (result.status !== 'conflict') throw new Error('Expected conflict');
    expect(result.constraintIds).toEqual(['back-before', 'duration', 'three-after']);
    const witness = {
      ...input,
      constraints: input.constraints.filter((constraint) =>
        result.constraintIds.includes(constraint.constraintId),
      ),
    };
    expect(solveConstraints(witness).status).toBe('conflict');
  });
  it('keeps relative-only bounds unknown in absolute time', () => {
    const input = problem();
    input.constraints.shift();
    const result = solveConstraints(input);
    expect(result.status).toBe('unknown');
    if (result.status !== 'unknown') throw new Error('Expected unknown');
    expect(
      result.bounds.every((bound) => bound.range.lower === null && bound.range.upper === null),
    ).toBe(true);
    expect(
      result.differences.find((bound) => bound.from === 'a' && bound.to === 'b')?.range,
    ).toEqual({ lower: '3', upper: '3' });
  });
  it('handles order and simultaneous constraints without moving inputs', () => {
    const input = problem();
    input.constraints[1] = { ...input.constraints[1], min: '0', max: '0' };
    const before = structuredClone(input);
    const result = solveConstraints(input);
    expect(result.status).toBe('feasible');
    expect(input).toEqual(before);
    expect(
      solveConstraints({
        ...input,
        variables: [...input.variables].reverse(),
        constraints: [...input.constraints].reverse(),
      }),
    ).toEqual(result);
  });
  it('reports a single reversed bound and a strict self-cycle using their original IDs', () => {
    const input = problem();
    input.constraints = [{ constraintId: 'bad', from: 'a', to: 'b', min: '5', max: '2' }];
    expect(solveConstraints(input)).toMatchObject({ status: 'conflict', constraintIds: ['bad'] });
    input.constraints = [{ constraintId: 'self', from: 'a', to: 'a', min: '1' }];
    expect(solveConstraints(input)).toMatchObject({ status: 'conflict', constraintIds: ['self'] });
  });
  it('returns incomparable for unconverted domains/revisions', () => {
    const input = problem();
    input.variables[1].domain.revision = '2';
    expect(solveConstraints(input)).toMatchObject({ status: 'incomparable' });
  });
  it('observes preexisting and in-operation AbortSignal cancellation', () => {
    const controller = new AbortController();
    controller.abort();
    expect(solveConstraints(problem(), { signal: controller.signal })).toMatchObject({
      status: 'cancelled',
      work: 0,
    });
    const active = new AbortController();
    const readAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
    let observations = 0;
    Object.defineProperty(active.signal, 'aborted', {
      get() {
        if (++observations === 30) active.abort();
        return readAborted.call(active.signal);
      },
    });
    const result = solveConstraints(problem(), { signal: active.signal });
    expect(result.status).toBe('cancelled');
    expect(result.work).toBeGreaterThan(0);
  });
  it('counts actual work and refuses problems or budgets above fixed bounds', () => {
    expect(solveConstraints(problem(), { maxWork: 20 })).toMatchObject({
      status: 'limit',
      work: 20,
    });
    expect(solveConstraints(problem(), { maxWork: 0 })).toMatchObject({ status: 'limit', work: 0 });
    expect(solveConstraints(problem(), { maxWork: 1000001 }).status).toBe('invalid');
    const input = problem();
    input.variables = Array.from({ length: 65 }, (_, i) => ({ variableId: String(i), domain }));
    expect(solveConstraints(input)).toMatchObject({ status: 'limit', work: 0 });
  });
  it('rejects malformed/duplicate/missing IDs and preserves large exact bounds', () => {
    const input = problem();
    input.constraints[0].min = '9007199254740993';
    input.constraints[0].max = '9007199254740993';
    const result = solveConstraints(input);
    expect(result.status).toBe('feasible');
    if (result.status === 'feasible') expect(result.bounds[1].range.lower).toBe('9007199254740996');
    input.variables.push(input.variables[0]);
    expect(solveConstraints(input).status).toBe('invalid');
    input.variables.pop();
    input.constraints[0].from = 'missing';
    expect(solveConstraints(input).status).toBe('invalid');
  });
});
