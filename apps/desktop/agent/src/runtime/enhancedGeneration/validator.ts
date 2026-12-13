import {
  assertEnhancedCompiled,
  compileEnhancedRequirements,
  enhancedRequirementBinding,
} from './compiler';
import type {
  EnhancedAssertionFailure,
  EnhancedCandidate,
  EnhancedCompiledProgram,
  EnhancedDataType,
  EnhancedEvaluation,
  EnhancedEvaluationInput,
  EnhancedExpression,
  EnhancedInputBinding,
  EnhancedMaterial,
  EnhancedPredicate,
  EnhancedRequirementIR,
  EnhancedScope,
  EnhancedStopReason,
  EnhancedValidation,
  EnhancedValidator,
  EnhancedValidatorDependencies,
} from './types';
import { enhancedAt, enhancedCopy, enhancedFreeze, enhancedHash, enhancedRecord } from './value';
import { EnhancedHostStopError } from './hostStop';

function isType(value: unknown, type: EnhancedDataType): boolean {
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return enhancedRecord(value);
  return typeof value === type && (type !== 'number' || Number.isFinite(value));
}
const validators = new WeakSet<EnhancedValidator>();
export function assertEnhancedValidator(validator: EnhancedValidator): void {
  if (!validators.has(validator)) throw new TypeError('Expected the original frozen validator');
}
function mechanical(
  predicate: Exclude<EnhancedPredicate, { kind: 'semantic' }>,
  input: EnhancedEvaluationInput,
): boolean {
  const value = enhancedAt(input.candidate.data, predicate.path);
  switch (predicate.kind) {
    case 'type':
      return isType(value, predicate.type);
    case 'equals':
      return value !== undefined && enhancedHash(value) === enhancedHash(predicate.value);
    case 'keys':
      return (
        enhancedRecord(value) &&
        predicate.keys.every((key) => Object.hasOwn(value, key)) &&
        (!predicate.exact || Object.keys(value).length === predicate.keys.length)
      );
    case 'length': {
      const length =
        predicate.unit === 'codepoints'
          ? typeof value === 'string'
            ? Array.from(value).length
            : undefined
          : Array.isArray(value)
            ? value.length
            : undefined;
      return (
        length !== undefined &&
        (predicate.min === undefined || length >= predicate.min) &&
        (predicate.max === undefined || length <= predicate.max)
      );
    }
  }
}

/** Freeze code/dependency identities in closures, never loading solver-writable validator code. */
export function createEnhancedValidator(
  program: EnhancedCompiledProgram,
  supplied: EnhancedValidatorDependencies,
): EnhancedValidator {
  assertEnhancedCompiled(program);
  const pin = <T>(entry: {
    readonly revision: string;
    readonly qualificationRef: string;
    readonly evaluate: (input: T) => Promise<EnhancedEvaluation>;
  }) => {
    if (
      !entry.revision?.trim() ||
      !entry.qualificationRef?.trim() ||
      typeof entry.evaluate !== 'function'
    )
      throw new TypeError('A qualified versioned host evaluator is required');
    return Object.freeze({
      revision: entry.revision,
      qualificationRef: entry.qualificationRef,
      evaluate: entry.evaluate,
    });
  };
  const inputs = pin(supplied.inputs);
  const goal = pin(supplied.goal);
  const semantic = supplied.semantic ? pin(supplied.semantic) : undefined;
  if (program.ir.assertions.some((a) => a.predicate.kind === 'semantic') && !semantic)
    throw new TypeError('Semantic assertions require a qualified host evaluator');
  const dependencyHash = enhancedHash({
    inputs: [inputs.revision, inputs.qualificationRef],
    goal: [goal.revision, goal.qualificationRef],
    semantic: semantic ? [semantic.revision, semantic.qualificationRef] : null,
  });
  const hash = enhancedHash({
    irHash: program.irHash,
    fidelity: program.fidelity,
    dependencyHash,
    compiler: 'closure-compiled/1',
  });
  const assertions = new Map(program.ir.assertions.map((a) => [a.id, a]));
  const validator: EnhancedValidator = Object.freeze({
    hash,
    binding: enhancedFreeze({
      validatorHash: hash,
      irHash: program.irHash,
      sourceSetHash: program.sourceSetHash,
      materialSetHash: program.materialSetHash,
      dependencyHash,
    }),
    assertions: program.assertions,
    blankData: program.blankData,
    materials: enhancedCopy(
      program.ir.materials.map((m) => ({ id: m.id, revision: m.revision, hash: m.hash })),
    ),
    async validate(
      scope: EnhancedScope,
      candidate: EnhancedCandidate,
      final = false,
    ): Promise<EnhancedValidation> {
      const binding: EnhancedInputBinding = enhancedFreeze({
        evaluationId: '$validation',
        operationId: scope.operationId,
        requestId: scope.requestId,
        candidateId: candidate.id,
        candidateRevision: candidate.revision,
        candidateHash: candidate.hash,
        irHash: program.irHash,
        sourceSetHash: program.sourceSetHash,
        materialSetHash: program.materialSetHash,
        validatorHash: hash,
        dependencyHash,
      });
      const fault = (reason: EnhancedStopReason): EnhancedValidation => ({
        completed: false,
        binding,
        failures: [],
        fault: reason,
      });
      if (scope.signal.aborted) return fault({ kind: 'cancelled' });
      let frozenCandidate;
      try {
        frozenCandidate = enhancedCopy(candidate);
        if (
          !enhancedRecord(candidate.data) ||
          enhancedHash(frozenCandidate.data) !== candidate.hash ||
          !Number.isSafeInteger(candidate.revision) ||
          candidate.revision < 0 ||
          !candidate.id
        )
          return fault({ kind: 'evaluator-fault', code: 'candidate-binding-mismatch' });
      } catch (cause) {
        return fault({ kind: 'evaluator-fault', code: 'invalid-candidate', cause });
      }
      const failures: EnhancedAssertionFailure[] = [];
      const fieldNames = new Set(program.ir.fields.map((f) => f.name));
      for (const field of program.ir.fields) {
        if (
          !Object.hasOwn(frozenCandidate.data, field.name) ||
          !isType(frozenCandidate.data[field.name], field.type)
        )
          failures.push({ assertionId: `$data:${field.name}`, code: 'type', path: [field.name] });
      }
      if (Object.keys(frozenCandidate.data).some((key) => !fieldNames.has(key)))
        failures.push({ assertionId: '$data', code: 'unexpected-field' });
      // This is an actual execution of required Data types; blank Data cannot reach an oracle.
      if (failures.length) return enhancedFreeze({ completed: false, binding, failures });
      const base = { scope, candidate: frozenCandidate, ir: program.ir };
      let callbackFault: EnhancedStopReason | undefined;
      async function evaluate<T extends EnhancedEvaluationInput>(
        entry: { evaluate: (input: T) => Promise<EnhancedEvaluation> },
        id: string,
        extra: Omit<T, keyof EnhancedEvaluationInput> | Record<string, never> = {},
      ): Promise<boolean> {
        if (scope.signal.aborted) {
          callbackFault = { kind: 'cancelled' };
          return false;
        }
        const expected = enhancedFreeze({ ...binding, evaluationId: id });
        try {
          const result = await entry.evaluate({ ...base, binding: expected, ...extra } as T);
          if (scope.signal.aborted) {
            callbackFault = { kind: 'cancelled' };
            return false;
          }
          if (
            typeof result?.completed !== 'boolean' ||
            enhancedHash(result.binding) !== enhancedHash(expected)
          ) {
            callbackFault = { kind: 'evaluator-fault', code: 'evaluation-binding-mismatch' };
            return false;
          }
          return result.completed;
        } catch (cause) {
          callbackFault = scope.signal.aborted
            ? { kind: 'cancelled' }
            : cause instanceof EnhancedHostStopError
              ? cause.reason
              : { kind: 'evaluator-fault', code: 'callback-error', cause };
          return false;
        }
      }
      if (!(await evaluate(inputs, '$inputs:before')))
        return fault(callbackFault ?? { kind: 'evaluator-fault', code: 'inputs-stale' });
      const observations = new Map<string, boolean>();
      type ExpressionResult = { passed: boolean; failures: EnhancedAssertionFailure[] };
      // Diagnose only the branch that makes the requested expression false.
      // A failed atom inside a satisfied NOT/OR/implication is not a failure.
      async function expression(
        expr: EnhancedExpression,
        expected = true,
      ): Promise<ExpressionResult> {
        if (callbackFault) return { passed: false, failures: [] };
        switch (expr.op) {
          case 'assertion': {
            const assertion = assertions.get(expr.id)!;
            const predicate = assertion.predicate;
            let observed = observations.get(expr.id);
            if (observed === undefined) {
              observed =
                predicate.kind === 'semantic'
                  ? await evaluate(semantic!, expr.id, { assertionId: expr.id, predicate })
                  : mechanical(predicate, { ...base, binding });
              observations.set(expr.id, observed);
            }
            const passed = observed === expected;
            return {
              passed,
              failures:
                passed || callbackFault
                  ? []
                  : [
                      {
                        assertionId: expr.id,
                        code: expected
                          ? predicate.kind === 'semantic'
                            ? 'semantic-rejected'
                            : predicate.kind
                          : 'expected-false',
                        ...('path' in predicate ? { path: predicate.path } : {}),
                      },
                    ],
            };
          }
          case 'all':
          case 'any': {
            // Negation changes ALL to ANY, and ANY to ALL, without losing polarity.
            const requireAll = (expr.op === 'all') === expected;
            const branchFailures: EnhancedAssertionFailure[] = [];
            for (const arg of expr.args) {
              const branch = await expression(arg, expected);
              if (requireAll && !branch.passed) return branch;
              if (!requireAll && branch.passed) return { passed: true, failures: [] };
              branchFailures.push(...branch.failures);
            }
            return { passed: requireAll, failures: requireAll ? [] : branchFailures };
          }
          case 'not':
            return expression(expr.arg, !expected);
          case 'implies': {
            const condition = await expression(expr.condition, !expected);
            if (expected && condition.passed) return { passed: true, failures: [] };
            if (!expected && !condition.passed) return condition;
            return expression(expr.then, expected);
          }
        }
      }
      const expressionResult = await expression(program.ir.expression);
      if (callbackFault) return fault(callbackFault);
      if (!expressionResult.passed)
        return enhancedFreeze({ completed: false, binding, failures: expressionResult.failures });
      if (final && !(await evaluate(goal, '$goal'))) {
        if (callbackFault) return fault(callbackFault);
        return enhancedFreeze({
          completed: false,
          binding,
          failures: [{ assertionId: '$goal', code: 'goal-rejected' }],
        });
      }
      if (!(await evaluate(inputs, '$inputs:after')))
        return fault(callbackFault ?? { kind: 'evaluator-fault', code: 'inputs-stale' });
      return enhancedFreeze({ completed: true, binding, failures: [] });
    },
  });
  validators.add(validator);
  return validator;
}

export interface DeterministicEnhancedValidatorOptions {
  readonly sources: readonly {
    readonly id: string;
    readonly revision: string;
    readonly hash: string;
    readonly kind: 'requirements' | 'material';
  }[];
  readonly fields: readonly { readonly name: string; readonly type: EnhancedDataType }[];
  /**
   * Explicit qualified materials visible to the TVD solver. When omitted, material entries from
   * `sources` (`kind === 'material'`) are projected. Empty materials are rejected fail-closed to
   * prevent "blind TVD" (B-02).
   */
  readonly materials?: readonly EnhancedMaterial[];
  /**
   * Explicit minimum non-whitespace Unicode codepoint length for the primary text field.
   * Must be a safe integer >= 2 unless structured `extraAssertions` are provided.
   */
  readonly minContentCodepoints?: number;
  /**
   * Optional additional deterministic mechanical assertions (length/type/equals/keys).
   */
  readonly extraAssertions?: readonly {
    readonly id: string;
    readonly predicate: Exclude<EnhancedPredicate, { kind: 'semantic' }>;
  }[];
  readonly checkSafetyRefusal?: (text: string) => boolean;
}

/**
 * Built-in deterministic structural/completeness validator used when no external LLM evaluator
 * is configured. Fails closed (throws TypeError) when materials are empty or when no explicit
 * deterministic quality baseline (`minContentCodepoints >= 2` or `extraAssertions`) is provided,
 * preventing 1-character "blind TVD" pass-through (Wave 12 P0 B-02).
 */
export function createDeterministicEnhancedValidator(
  options: DeterministicEnhancedValidatorOptions,
): EnhancedValidator {
  if (!options.fields || options.fields.length === 0) {
    throw new TypeError('deterministic-enhanced-validator-refused:fields-empty');
  }
  const irMaterials: EnhancedMaterial[] = (
    options.materials ? options.materials : options.sources.filter((s) => s.kind === 'material')
  ).map(({ id, revision, hash }) => ({ id, revision, hash }));
  if (irMaterials.length === 0) {
    throw new TypeError(
      'deterministic-enhanced-validator-refused:materials-empty: deterministic TVD requires non-empty qualified materials to prevent blind generation',
    );
  }
  const extraAssertions = options.extraAssertions ?? [];
  const hasExplicitMinCodepoints =
    typeof options.minContentCodepoints === 'number' &&
    Number.isSafeInteger(options.minContentCodepoints) &&
    options.minContentCodepoints >= 2;
  if (!hasExplicitMinCodepoints && extraAssertions.length === 0) {
    throw new TypeError(
      'deterministic-enhanced-validator-refused:explicit-min-codepoints-or-assertions-required: provide explicit minContentCodepoints >= 2 or structured extraAssertions (1-char pass-through is forbidden)',
    );
  }
  const reqSources = options.sources.filter((s) => s.kind === 'requirements');
  const irSources = (
    options.sources.length > 0
      ? options.sources
      : irMaterials.map((m) => ({ ...m, kind: 'material' as const }))
  ).map(({ id, revision, hash }) => ({ id, revision, hash }));
  const primary = (reqSources[0] ?? irSources[0])!;
  const anchors = [
    {
      id: primary.id,
      revision: primary.revision,
      hash: primary.hash,
      locator: 'deterministic:root',
    },
  ];
  const minCodepoints = hasExplicitMinCodepoints ? options.minContentCodepoints! : 1;
  const isPrimaryBodyField = (field: { readonly name: string; readonly type: EnhancedDataType }) =>
    field.type === 'string' &&
    (field.name === 'content' ||
      field.name === 'text' ||
      field.name === 'replacement' ||
      options.fields.length === 1);
  const requirements: EnhancedRequirementIR['requirements'][number][] = [
    ...options.fields.map((field) => ({
      id: `req:${field.name}`,
      interpretation: 'structured' as const,
      anchors,
    })),
    ...extraAssertions.map((extra) => ({
      id: `req:extra:${extra.id}`,
      interpretation: 'structured' as const,
      anchors,
    })),
  ];
  const assertions: EnhancedRequirementIR['assertions'][number][] = [
    ...options.fields.map((field) => ({
      id: `field:${field.name}`,
      requirementIds: [`req:${field.name}`],
      anchors,
      predicate: isPrimaryBodyField(field)
        ? {
            kind: 'length' as const,
            path: [field.name],
            unit: 'codepoints' as const,
            min: minCodepoints,
          }
        : { kind: 'type' as const, path: [field.name], type: field.type },
    })),
    ...extraAssertions.map((extra) => ({
      id: `extra:${extra.id}`,
      requirementIds: [`req:extra:${extra.id}`],
      anchors,
      predicate: extra.predicate,
    })),
  ];
  const expression: EnhancedExpression =
    assertions.length === 1
      ? { op: 'assertion', id: assertions[0]!.id }
      : { op: 'all', args: assertions.map((a) => ({ op: 'assertion' as const, id: a.id })) };
  const ir: EnhancedRequirementIR = {
    version: 'closure-requirements/1',
    revision: 'closure-deterministic-validator/1',
    sources: irSources,
    requirements,
    fields: options.fields.map((f) => ({ name: f.name, type: f.type })),
    assertions,
    expression,
    materials: irMaterials,
  };
  const compiled = compileEnhancedRequirements(ir, {
    ...enhancedRequirementBinding(ir),
    accepted: true,
    revision: 'closure-deterministic-validator/1',
  });
  if (!compiled.ok) {
    throw new Error(
      `deterministic-enhanced-validator-compile:${compiled.reason.code}:${compiled.reason.detail}`,
    );
  }
  const identity = {
    revision: 'closure-deterministic-validator/1',
    qualificationRef: 'deterministic-local-validator',
  };
  return createEnhancedValidator(compiled.program, {
    inputs: {
      ...identity,
      evaluate: async (input) => ({ completed: true, binding: input.binding }),
    },
    goal: {
      ...identity,
      evaluate: async (input) => {
        for (const field of options.fields) {
          if (field.type !== 'string') continue;
          const val = input.candidate.data[field.name];
          if (typeof val !== 'string') return { completed: false, binding: input.binding };
          if (isPrimaryBodyField(field)) {
            if (Array.from(val.trim()).length < minCodepoints)
              return { completed: false, binding: input.binding };
            if (options.checkSafetyRefusal?.(val))
              return { completed: false, binding: input.binding };
          }
        }
        return { completed: true, binding: input.binding };
      },
    },
  });
}
