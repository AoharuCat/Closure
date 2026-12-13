import { z } from 'zod';
import {
  domainSchema,
  idSchema,
  integerSchema,
  sameDomain,
  serialInteger,
  withinEnvelope,
} from './value';
import type { TimeDomain } from './value';

export const MAX_SOLVER_VARIABLES = 64;
export const MAX_SOLVER_CONSTRAINTS = 256;
export const MAX_SOLVER_WORK = 1000000;
export const constraintProblemSchema = z
  .object({
    variables: z
      .array(z.object({ variableId: idSchema, domain: domainSchema }).strict())
      .max(MAX_SOLVER_VARIABLES),
    constraints: z
      .array(
        z
          .object({
            constraintId: idSchema,
            from: idSchema.nullable(),
            to: idSchema.nullable(),
            min: integerSchema.optional(),
            max: integerSchema.optional(),
          })
          .strict(),
      )
      .max(MAX_SOLVER_CONSTRAINTS),
  })
  .strict();
export type ConstraintProblem = z.infer<typeof constraintProblemSchema>;
export interface SolverOptions {
  maxWork?: number;
  signal?: AbortSignal;
}
export interface Bounds {
  lower: string | null;
  upper: string | null;
}
export type SolverResult =
  | {
      status: 'feasible' | 'unknown';
      domain: TimeDomain | null;
      bounds: { variableId: string; range: Bounds }[];
      differences: { from: string; to: string; range: Bounds }[];
      work: number;
    }
  | { status: 'conflict'; constraintIds: string[]; work: number }
  | { status: 'invalid' | 'incomparable' | 'limit' | 'cancelled'; reason: string; work: number };
interface Path {
  distance: bigint;
  ids: string[];
}
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Difference constraints only, never an interpretation of prose or scene ordinals.
 * null is the fixed zero reference; x after y is min=0, simultaneous is min=max=0.
 * Strict 'after' on integer ticks is min=1; callers must explicitly choose this meaning.
 */
export function solveConstraints(input: unknown, options: SolverOptions = {}): SolverResult {
  let work = 0;
  const maxWork = options.maxWork ?? MAX_SOLVER_WORK;
  const stopped = (): SolverResult | undefined =>
    options.signal?.aborted
      ? { status: 'cancelled', reason: 'AbortSignal observed', work }
      : work >= maxWork
        ? { status: 'limit', reason: 'Actual work budget exhausted', work }
        : undefined;
  const spend = (): SolverResult | undefined => {
    const stop = stopped();
    if (!stop) work++;
    return stop;
  };
  if (!Number.isSafeInteger(maxWork) || maxWork < 0 || maxWork > MAX_SOLVER_WORK) {
    return { status: 'invalid', reason: 'Invalid work limit', work };
  }
  if (options.signal?.aborted)
    return { status: 'cancelled', reason: 'AbortSignal already aborted', work };
  // Size preflight avoids schema traversal over oversized arrays.
  if (typeof input === 'object' && input !== null) {
    const shape = input as { variables?: unknown; constraints?: unknown };
    if (
      (Array.isArray(shape.variables) && shape.variables.length > MAX_SOLVER_VARIABLES) ||
      (Array.isArray(shape.constraints) && shape.constraints.length > MAX_SOLVER_CONSTRAINTS)
    ) {
      return { status: 'limit', reason: 'Problem exceeds variable/constraint limit', work };
    }
  }
  if (!withinEnvelope(input, 12000))
    return { status: 'limit', reason: 'Problem exceeds aggregate input envelope', work };
  const parsed = constraintProblemSchema.safeParse(input);
  if (!parsed.success)
    return { status: 'invalid', reason: 'Malformed structured constraints', work };
  const variables = [...parsed.data.variables].sort((a, b) => byId(a.variableId, b.variableId));
  const constraints = [...parsed.data.constraints].sort((a, b) =>
    byId(a.constraintId, b.constraintId),
  );
  const indices = new Map<string | null, number>([[null, 0]]);
  const domain = variables[0]?.domain ?? null;
  for (const variable of variables) {
    const stop = spend();
    if (stop) return stop;
    if (indices.has(variable.variableId))
      return { status: 'invalid', reason: 'Duplicate variable ID', work };
    if (domain && !sameDomain(domain, variable.domain))
      return {
        status: 'incomparable',
        reason: 'Variables use different versioned domains; map explicitly first',
        work,
      };
    indices.set(variable.variableId, indices.size);
  }
  const ids = new Set<string>();
  for (const constraint of constraints) {
    const stop = spend();
    if (stop) return stop;
    if (
      ids.has(constraint.constraintId) ||
      !indices.has(constraint.from) ||
      !indices.has(constraint.to) ||
      (constraint.min === undefined && constraint.max === undefined)
    ) {
      return {
        status: 'invalid',
        reason: 'Duplicate constraint ID, missing endpoint or difference bound',
        work,
      };
    }
    ids.add(constraint.constraintId);
  }
  const size = indices.size;
  const paths: (Path | undefined)[][] = [];
  for (let row = 0; row < size; row++) {
    paths.push([]);
    for (let column = 0; column < size; column++) {
      const stop = spend();
      if (stop) return stop;
      paths[row].push(row === column ? { distance: 0n, ids: [] } : undefined);
    }
  }
  const addEdge = (
    from: number,
    to: number,
    distance: bigint,
    id: string,
  ): SolverResult | undefined => {
    const previous = paths[from][to];
    if (previous === undefined || distance < previous.distance)
      paths[from][to] = { distance, ids: [id] };
    if (from === to && distance < 0n) return { status: 'conflict', constraintIds: [id], work };
    return undefined;
  };
  for (const constraint of constraints) {
    const stop = spend();
    if (stop) return stop;
    const from = indices.get(constraint.from)!;
    const to = indices.get(constraint.to)!;
    if (
      constraint.min !== undefined &&
      constraint.max !== undefined &&
      BigInt(constraint.min) > BigInt(constraint.max)
    ) {
      return { status: 'conflict', constraintIds: [constraint.constraintId], work };
    }
    if (constraint.max !== undefined) {
      const conflict = addEdge(from, to, BigInt(constraint.max), constraint.constraintId);
      if (conflict) return conflict;
    }
    if (constraint.min !== undefined) {
      const conflict = addEdge(to, from, -BigInt(constraint.min), constraint.constraintId);
      if (conflict) return conflict;
    }
  }
  for (let via = 0; via < size; via++) {
    for (let from = 0; from < size; from++) {
      for (let to = 0; to < size; to++) {
        const stop = spend();
        if (stop) return stop;
        const a = paths[from][via];
        const b = paths[via][to];
        if (!a || !b) continue;
        const distance = a.distance + b.distance;
        const previous = paths[from][to];
        if (previous === undefined || distance < previous.distance) {
          // Each witness is a set of original IDs (<=256); merging allocates <=512 IDs.
          const witness = [...new Set([...a.ids, ...b.ids])].sort(byId);
          if (from === to && distance < 0n)
            return { status: 'conflict', constraintIds: witness, work };
          paths[from][to] = { distance, ids: witness };
        }
      }
    }
  }
  const bounds: { variableId: string; range: Bounds }[] = [];
  const differences: { from: string; to: string; range: Bounds }[] = [];
  const range = (from: number, to: number): Bounds | undefined => {
    const lower = paths[to][from] === undefined ? null : serialInteger(-paths[to][from]!.distance);
    const upper = paths[from][to] === undefined ? null : serialInteger(paths[from][to]!.distance);
    if ((lower && !lower.ok) || (upper && !upper.ok)) return undefined;
    return { lower: lower?.ok ? lower.value : null, upper: upper?.ok ? upper.value : null };
  };
  for (const variable of variables) {
    const stop = spend();
    if (stop) return stop;
    const value = range(0, indices.get(variable.variableId)!);
    if (!value)
      return { status: 'limit', reason: 'Derived bound exceeds serialized integer range', work };
    bounds.push({ variableId: variable.variableId, range: value });
    for (const target of variables) {
      const stop = spend();
      if (stop) return stop;
      const value = range(indices.get(variable.variableId)!, indices.get(target.variableId)!);
      if (!value)
        return {
          status: 'limit',
          reason: 'Derived difference exceeds serialized integer range',
          work,
        };
      differences.push({ from: variable.variableId, to: target.variableId, range: value });
    }
  }
  return {
    status: bounds.some((bound) => bound.range.lower === null || bound.range.upper === null)
      ? 'unknown'
      : 'feasible',
    domain,
    bounds,
    differences,
    work,
  };
}
