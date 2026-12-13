import { describe, expect, it, vi } from 'vitest';
import {
  compileEnhancedRequirements,
  createEnhancedCandidate,
  createEnhancedGenerationEngine,
  createEnhancedSolverWorkspace,
  createEnhancedValidator,
  enhancedRequirementBinding,
  ENHANCED_TVD_BOOT_PROTOCOL,
  EnhancedWriterBusyError,
  EnhancedHostStopError,
  type EnhancedData,
  type EnhancedEvaluationInput,
  type EnhancedGenerationHost,
  type EnhancedRequirementIR,
  type EnhancedScope,
  type EnhancedSolverAdapter,
  type EnhancedValidatorDependencies,
} from '../src/runtime/enhancedGeneration';

// This pure kernel owns no DB handles. Avoid loading unrelated persistence merely for global teardown.
vi.mock('../src/agent/persistence', () => ({ closeAllDbs: vi.fn() }));

const scope = (requestId = 'request-1', controller = new AbortController()): EnhancedScope => ({
  operationId: 'native-operation',
  requestId,
  signal: controller.signal,
});
const source = { id: 'private-original', revision: 'r1', hash: 'original-sha256' };
const anchor = { ...source, locator: 'private-original-goal:span:10-30' };
function ir(): EnhancedRequirementIR {
  return {
    version: 'closure-requirements/1',
    revision: 'ir1',
    sources: [source],
    requirements: [{ id: 'r-exact', interpretation: 'structured', anchors: [anchor] }],
    fields: [{ name: 'answer', type: 'string' }],
    assertions: [
      {
        id: 'exact',
        requirementIds: ['r-exact'],
        anchors: [anchor],
        predicate: { kind: 'equals', path: ['answer'], value: 'ABC' },
      },
    ],
    expression: { op: 'assertion', id: 'exact' },
    materials: [{ id: 'm1', revision: 'r1', hash: 'material-sha256' }],
  };
}
function compile(input = ir()) {
  const result = compileEnhancedRequirements(input, {
    ...enhancedRequirementBinding(input),
    accepted: true,
    revision: 'independent-host-review-1',
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.program;
}
const accept = async (input: EnhancedEvaluationInput) => ({
  completed: true,
  binding: input.binding,
});
function dependencies(
  overrides: Partial<EnhancedValidatorDependencies> = {},
): EnhancedValidatorDependencies {
  return {
    inputs: {
      revision: 'inputs1',
      qualificationRef: 'host-input-qualification',
      evaluate: vi.fn(accept),
    },
    goal: {
      revision: 'goal1',
      qualificationRef: 'independent-goal-qualification',
      evaluate: vi.fn(accept),
    },
    ...overrides,
  };
}
function workspace(inputScope = scope(), deps = dependencies()) {
  const validator = createEnhancedValidator(compile(), deps);
  const gate = vi.fn(async () => ({ allowed: true as const }));
  const readMaterial = vi.fn(
    async (input: {
      material: { id: string; revision: string; hash: string };
      start: number;
      end?: number;
    }) => ({
      ...input,
      end: Math.min(input.end ?? 5, 5),
      text: 'facts'.slice(input.start, input.end),
    }),
  );
  return {
    validator,
    gate,
    readMaterial,
    value: createEnhancedSolverWorkspace({ scope: inputScope, validator, gate, readMaterial }),
  };
}
async function write(adapter: EnhancedSolverAdapter, data: EnhancedData) {
  const read = await adapter.executeTool('tvd_read_data', {});
  if (!read.ok) throw new Error(read.code);
  return adapter.executeTool('tvd_write_data', {
    expectedRevision: (read.value as { revision: number }).revision,
    data,
  });
}
function host(
  overrides: Partial<EnhancedGenerationHost<{ nativeReceipt: string }>> = {},
): EnhancedGenerationHost<{ nativeReceipt: string }> {
  return {
    gate: vi.fn(async () => ({ allowed: true })),
    normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'wrong' } })),
    solve: vi.fn(async (adapter) => {
      await write(adapter, { answer: 'ABC' });
    }),
    readMaterial: vi.fn(async (input) => ({
      material: input.material,
      start: input.start,
      end: Math.min(input.end ?? 5, 5),
      text: 'facts'.slice(input.start, input.end),
    })),
    publish: vi.fn(async () => ({ nativeReceipt: 'real-host-retains-this' })),
    ...overrides,
  };
}
function engine(
  deps = dependencies(),
  callbacks = host(),
  controller = new AbortController(),
  taggedRetries = 0,
) {
  const validator = createEnhancedValidator(compile(), deps);
  return {
    value: createEnhancedGenerationEngine({
      scope: scope('request-1', controller),
      validator,
      host: callbacks,
      taggedRetries,
    }),
    callbacks,
    validator,
  };
}

describe('deterministic requirement compilation', () => {
  it('preserves the exact IR, source map and deterministic public AST', () => {
    const input = ir(),
      a = compile(input),
      b = compile(input);
    expect(a.irHash).toBe(b.irHash);
    expect(a.assertions).toEqual(b.assertions);
    expect(a.ir.requirements[0].anchors).toEqual([anchor]);
    expect(Object.isFrozen(a.ir.assertions[0].predicate)).toBe(true);
    expect(a.blankData).toEqual({ answer: null });
  });
  it('fails compilation for uncovered effective requirements, not candidate content', () => {
    const input = {
      ...ir(),
      requirements: [
        ...ir().requirements,
        { id: 'missing', interpretation: 'semantic' as const, anchors: [anchor] },
      ],
    };
    const result = compileEnhancedRequirements(input, {
      ...enhancedRequirementBinding(input),
      accepted: true,
      revision: 'f1',
    });
    expect(result).toMatchObject({
      ok: false,
      reason: { kind: 'compilation', code: 'missing-coverage' },
    });
  });
  it('rejects stale or omitted anchors and unreachable assertion mappings', () => {
    for (const input of [
      { ...ir(), assertions: [{ ...ir().assertions[0], anchors: [] }] },
      { ...ir(), sources: [{ ...source, revision: 'r2' }] },
      { ...ir(), expression: { op: 'assertion' as const, id: 'not-declared' } },
    ]) {
      expect(
        compileEnhancedRequirements(input, {
          ...enhancedRequirementBinding(input),
          accepted: true,
          revision: 'f1',
        }).ok,
      ).toBe(false);
    }
  });
  it('requires independent host fidelity acceptance bound to the exact input', () => {
    const input = ir();
    expect(
      compileEnhancedRequirements(input, {
        ...enhancedRequirementBinding(input),
        accepted: false,
        revision: 'f1',
      }),
    ).toMatchObject({ ok: false, reason: { code: 'fidelity-required' } });
    expect(
      compileEnhancedRequirements(
        { ...input, revision: 'ir2' },
        { ...enhancedRequirementBinding(input), accepted: true, revision: 'f1' },
      ).ok,
    ).toBe(false);
  });
  it('projects only defined public AST properties, never private extra metadata', () => {
    const input = ir();
    const enriched = {
      ...input,
      originalGoal: 'PRIVATE_GOAL',
      history: ['PRIVATE_HISTORY'],
      classificationTrigger: 'PRIVATE_TRIGGER',
      failedCandidates: ['PRIVATE_FAILURE'],
      expression: { ...input.expression, advice: 'PRIVATE_ADVICE' },
      assertions: [
        {
          ...input.assertions[0],
          predicate: { ...input.assertions[0].predicate, criterion: 'PRIVATE_CRITERION' },
        },
      ],
      materials: [{ ...input.materials[0], path: 'PRIVATE_PATH' }],
    };
    const validator = createEnhancedValidator(compile(enriched), dependencies());
    const value = createEnhancedSolverWorkspace({
      scope: scope(),
      validator,
      gate: async () => ({ allowed: true }),
      readMaterial: async (input) => ({ material: input.material, start: 0, end: 0, text: '' }),
    });
    expect(JSON.stringify(value.view)).not.toMatch(/PRIVATE_|private-original/);
    expect(Object.keys(value.view)).toEqual(['assertions', 'blankData', 'materials']);
  });
  it('does not accept forged compiled objects or mutable validator replacements', () => {
    const program = compile();
    expect(() => createEnhancedValidator({ ...program }, dependencies())).toThrow(
      'original compiled',
    );
    const { validator } = workspace();
    expect(Object.isFrozen(validator)).toBe(true);
    expect(() => {
      (validator as { hash: string }).hash = 'forged';
    }).toThrow();
    expect(() =>
      createEnhancedSolverWorkspace({
        scope: scope(),
        validator: { ...validator },
        gate: async () => ({ allowed: true }),
        readMaterial: async () => {
          throw new Error('unused');
        },
      }),
    ).toThrow('original frozen validator');
  });
});

describe('frozen validator and real workspace execution', () => {
  it('is genuinely red initially, edits Data, and reruns the original validator green', async () => {
    const deps = dependencies(),
      w = workspace(scope(), deps);
    const session = w.value.openSolver(),
      adapter = session.adapter;
    expect(adapter.bootProtocol).toBe(ENHANCED_TVD_BOOT_PROTOCOL);
    expect(await adapter.executeTool('tvd_run_validator', {})).toEqual({
      ok: true,
      value: {
        completed: false,
        failures: [{ assertionId: '$data:answer', code: 'type', path: ['answer'] }],
      },
    });
    expect(deps.goal.evaluate).not.toHaveBeenCalled();
    expect(await write(adapter, { answer: 'ABC' })).toMatchObject({ ok: true });
    expect(await adapter.executeTool('tvd_run_validator', {})).toEqual({
      ok: true,
      value: { completed: true, failures: [] },
    });
    const candidate = w.value.candidate();
    await session.close();
    const final = await w.validator.validate(scope(), candidate, true);
    expect(final.completed).toBe(true);
    expect(final.binding).toMatchObject({
      candidateId: candidate.id,
      candidateHash: candidate.hash,
      validatorHash: w.validator.hash,
    });
    expect(deps.goal.evaluate).toHaveBeenCalledTimes(1);
    expect(
      await adapter.executeTool('tvd_write_data', {
        expectedRevision: 1,
        data: { answer: 'wrong' },
      }),
    ).toEqual({ ok: false, code: 'closed' });
  });
  it('refuses wrong candidates, fake pass flags and candidate/hash substitution', async () => {
    const { validator } = workspace();
    expect(
      (await validator.validate(scope(), createEnhancedCandidate({ answer: 'wrong' }), true))
        .completed,
    ).toBe(false);
    expect(
      (
        await validator.validate(
          scope(),
          createEnhancedCandidate({ answer: 'wrong', completed: true }),
          true,
        )
      ).completed,
    ).toBe(false);
    const good = createEnhancedCandidate({ answer: 'ABC' });
    expect(
      await validator.validate(scope(), { ...good, data: { answer: 'wrong' } }, true),
    ).toMatchObject({ completed: false, fault: { code: 'candidate-binding-mismatch' } });
  });
  it('executes semantic callbacks and binds their boolean to the exact assertion/input', async () => {
    const base = ir();
    const input: EnhancedRequirementIR = {
      ...base,
      requirements: [{ ...base.requirements[0], interpretation: 'semantic' }],
      assertions: [
        {
          ...base.assertions[0],
          predicate: {
            kind: 'semantic',
            predicate: 'sequence.reversed',
            revision: '1',
            operands: { values: [1, 2, 3] },
            materialIds: ['m1'],
          },
        },
      ],
    };
    const evaluate = vi.fn(async (i: EnhancedEvaluationInput) => ({
      completed: i.candidate.data.answer === '3,2,1',
      binding: i.binding,
    }));
    const validator = createEnhancedValidator(
      compile(input),
      dependencies({
        semantic: { revision: 'sem1', qualificationRef: 'synthetic-contract-qualified', evaluate },
      }),
    );
    expect(
      (await validator.validate(scope(), createEnhancedCandidate({ answer: 'I passed' }), true))
        .completed,
    ).toBe(false);
    expect(
      (await validator.validate(scope(), createEnhancedCandidate({ answer: '3,2,1' }), true))
        .completed,
    ).toBe(true);
    expect(evaluate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        binding: expect.objectContaining({
          evaluationId: 'exact',
          materialSetHash: expect.any(String),
          dependencyHash: expect.any(String),
        }),
      }),
    );
    const replay = createEnhancedValidator(
      compile(input),
      dependencies({
        semantic: {
          revision: 'sem1',
          qualificationRef: 'synthetic-contract-qualified',
          evaluate: async (i) => ({
            completed: true,
            binding: { ...i.binding, evaluationId: 'other-assertion' },
          }),
        },
      }),
    );
    expect(
      await replay.validate(scope(), createEnhancedCandidate({ answer: 'anything' }), true),
    ).toMatchObject({ completed: false, fault: { code: 'evaluation-binding-mismatch' } });
  });
  it('requires qualified semantic dependencies and an independent final goal check', async () => {
    const input = ir();
    const semanticIR: EnhancedRequirementIR = {
      ...input,
      assertions: [
        {
          ...input.assertions[0],
          predicate: {
            kind: 'semantic',
            predicate: 'relation',
            revision: '1',
            operands: {},
            materialIds: [],
          },
        },
      ],
    };
    expect(() => createEnhancedValidator(compile(semanticIR), dependencies())).toThrow(
      'Semantic assertions',
    );
    const validator = createEnhancedValidator(
      compile(),
      dependencies({
        goal: {
          revision: 'g1',
          qualificationRef: 'independent',
          evaluate: async (i) => ({ completed: false, binding: i.binding }),
        },
      }),
    );
    expect(
      (await validator.validate(scope(), createEnhancedCandidate({ answer: 'ABC' }))).completed,
    ).toBe(true);
    expect(
      await validator.validate(scope(), createEnhancedCandidate({ answer: 'ABC' }), true),
    ).toMatchObject({
      completed: false,
      failures: [{ assertionId: '$goal', code: 'goal-rejected' }],
    });
  });
  it('preserves OR/NOT/conditional logic rather than turning all atoms into AND', async () => {
    const input = ir();
    const assertions = [
      input.assertions[0],
      {
        ...input.assertions[0],
        id: 'other',
        predicate: { kind: 'equals' as const, path: ['answer'], value: 'XYZ' },
      },
    ];
    const validator = createEnhancedValidator(
      compile({
        ...input,
        assertions,
        expression: { op: 'any', args: assertions.map((a) => ({ op: 'assertion', id: a.id })) },
      }),
      dependencies(),
    );
    expect(
      (await validator.validate(scope(), createEnhancedCandidate({ answer: 'XYZ' }), true))
        .completed,
    ).toBe(true);
    const conditional = createEnhancedValidator(
      compile({
        ...input,
        assertions,
        expression: {
          op: 'implies',
          condition: { op: 'assertion', id: 'exact' },
          then: { op: 'not', arg: { op: 'assertion', id: 'other' } },
        },
      }),
      dependencies(),
    );
    expect(
      (await conditional.validate(scope(), createEnhancedCandidate({ answer: 'ABC' }), true))
        .completed,
    ).toBe(true);
  });
  it('executes length, type and exact keys assertions on actual nested values', async () => {
    const base = ir();
    const predicates = [
      { kind: 'type' as const, path: ['payload', 'rows'], type: 'array' as const },
      { kind: 'keys' as const, path: ['payload'], keys: ['rows', 'text'], exact: true },
      {
        kind: 'length' as const,
        path: ['payload', 'rows'],
        unit: 'items' as const,
        min: 2,
        max: 2,
      },
      {
        kind: 'length' as const,
        path: ['payload', 'text'],
        unit: 'codepoints' as const,
        min: 1,
        max: 1,
      },
    ];
    const assertions = predicates.map((predicate, index) => ({
      ...base.assertions[0],
      id: `a${index}`,
      predicate,
    }));
    const validator = createEnhancedValidator(
      compile({
        ...base,
        fields: [{ name: 'payload', type: 'object' }],
        assertions,
        expression: { op: 'all', args: assertions.map((a) => ({ op: 'assertion', id: a.id })) },
      }),
      dependencies(),
    );
    expect(
      (
        await validator.validate(
          scope(),
          createEnhancedCandidate({ payload: { rows: [1, 2], text: '😀' } }),
          true,
        )
      ).completed,
    ).toBe(true);
    expect(
      (
        await validator.validate(
          scope(),
          createEnhancedCandidate({ payload: { rows: [1], text: '😀' } }),
          true,
        )
      ).completed,
    ).toBe(false);
  });
  it('checks pinned inputs again after the final evaluator and rejects drift', async () => {
    let reads = 0;
    const validator = createEnhancedValidator(
      compile(),
      dependencies({
        inputs: {
          revision: 'i1',
          qualificationRef: 'input-policy',
          evaluate: async (i) => ({ completed: ++reads === 1, binding: i.binding }),
        },
      }),
    );
    expect(
      await validator.validate(scope(), createEnhancedCandidate({ answer: 'ABC' }), true),
    ).toMatchObject({ completed: false, fault: { code: 'inputs-stale' } });
    expect(reads).toBe(2);
  });
  it('pins evaluator functions and revisions even when the original dependency object changes', async () => {
    const deps = dependencies(),
      validator = createEnhancedValidator(compile(), deps);
    (deps.goal as { evaluate: typeof accept }).evaluate = async (i) => ({
      completed: false,
      binding: i.binding,
    });
    expect(
      (await validator.validate(scope(), createEnhancedCandidate({ answer: 'ABC' }), true))
        .completed,
    ).toBe(true);
  });
  it('does not leak private evaluator diagnostics or material lookup exceptions', async () => {
    const w = workspace(
      scope(),
      dependencies({
        inputs: {
          revision: 'i1',
          qualificationRef: 'q1',
          evaluate: async () => {
            throw new Error('PRIVATE_GOAL and private criterion');
          },
        },
      }),
    );
    const session = w.value.openSolver();
    await write(session.adapter, { answer: 'ABC' });
    const response = await session.adapter.executeTool('tvd_run_validator', {});
    expect(response).toEqual({ ok: false, code: 'validator-unavailable' });
    expect(JSON.stringify(response)).not.toContain('PRIVATE');
    expect(w.value.fault()).toMatchObject({ kind: 'evaluator-fault' });
    await session.close();
  });
  it('reads only allowlisted material handles and checks revision/range bindings', async () => {
    const w = workspace(),
      session = w.value.openSolver();
    expect(
      await session.adapter.executeTool('tvd_read_material', {
        materialId: 'm1',
        start: 0,
        end: 5,
      }),
    ).toEqual({
      ok: true,
      value: { material: ir().materials[0], start: 0, end: 5, text: 'facts' },
    });
    expect(
      await session.adapter.executeTool('tvd_read_material', { materialId: 'm1', start: 0 }),
    ).toEqual({
      ok: true,
      value: { material: ir().materials[0], start: 0, end: 5, text: 'facts' },
    });
    expect(
      await session.adapter.executeTool('tvd_read_material', {
        materialId: 'private-original',
        start: 0,
        end: 5,
      }),
    ).toEqual({ ok: false, code: 'unknown-material' });
    expect(w.readMaterial).toHaveBeenCalledTimes(2);
    w.readMaterial.mockImplementationOnce(async (input) => ({
      ...input,
      end: 5,
      material: { ...input.material, revision: 'stale' },
      text: 'facts',
    }));
    expect(
      await session.adapter.executeTool('tvd_read_material', {
        materialId: 'm1',
        start: 0,
        end: 5,
      }),
    ).toEqual({ ok: false, code: 'material-unavailable' });
    await session.close();
  });
  it('enforces one writer and revision CAS, with separate concurrent request candidates', async () => {
    const a = workspace(scope('A')),
      b = workspace(scope('B'));
    const sa = a.value.openSolver(),
      sb = b.value.openSolver();
    expect(() => a.value.openSolver()).toThrow(EnhancedWriterBusyError);
    await Promise.all([write(sa.adapter, { answer: 'ABC' }), write(sb.adapter, { answer: 'XYZ' })]);
    expect(a.value.candidate().data).toEqual({ answer: 'ABC' });
    expect(b.value.candidate().data).toEqual({ answer: 'XYZ' });
    expect(a.value.candidate().id).not.toBe(b.value.candidate().id);
    expect(
      await sa.adapter.executeTool('tvd_write_data', {
        expectedRevision: 0,
        data: { answer: 'wrong' },
      }),
    ).toEqual({ ok: false, code: 'stale-data' });
    await Promise.all([sa.close(), sb.close()]);
  });
  it('does not allow two workspace instances to write the same request concurrently', async () => {
    const a = workspace(scope('shared-request')),
      b = workspace(scope('shared-request'));
    const session = a.value.openSolver();
    expect(() => b.value.openSolver()).toThrow(EnhancedWriterBusyError);
    await session.close();
    const next = b.value.openSolver();
    await next.close();
  });
  it('rejects non-JSON Data and does not advance revisions for unchanged edits', async () => {
    const w = workspace(),
      session = w.value.openSolver();
    expect(await write(session.adapter, { answer: 'ABC' })).toMatchObject({ ok: true });
    const before = w.value.candidate();
    await write(session.adapter, { answer: 'ABC' });
    expect(w.value.candidate()).toBe(before);
    expect(
      await session.adapter.executeTool('tvd_write_data', {
        expectedRevision: 1,
        data: { answer: undefined },
      }),
    ).toEqual({ ok: false, code: 'invalid-arguments' });
    await session.close();
  });
  it('revokes in-flight writes on close and an old close cannot release a new writer', async () => {
    let release!: () => void;
    const admitted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const validator = createEnhancedValidator(compile(), dependencies());
    const w = createEnhancedSolverWorkspace({
      scope: scope(),
      validator,
      gate: async () => {
        await admitted;
        return { allowed: true };
      },
      readMaterial: async () => {
        throw new Error('unused');
      },
    });
    const first = w.openSolver();
    const writePending = first.adapter.executeTool('tvd_write_data', {
      expectedRevision: 0,
      data: { answer: 'ABC' },
    });
    expect(await first.adapter.executeTool('tvd_read_data', {})).toEqual({
      ok: false,
      code: 'busy',
    });
    const closed = first.close();
    release();
    expect(await writePending).toEqual({ ok: false, code: 'closed' });
    await closed;
    expect(w.candidate().revision).toBe(0);
    const second = w.openSolver();
    await first.close();
    expect(() => w.openSolver()).toThrow(EnhancedWriterBusyError);
    await second.close();
  });
});

describe('host-injected normal / tagged / TVD control kernel', () => {
  it('publishes a valid normal candidate once and preserves the native receipt', async () => {
    const callbacks = host({
      normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'ABC' } })),
    });
    const e = engine(dependencies(), callbacks);
    const result = await e.value.run(20);
    expect(result).toMatchObject({
      completed: true,
      phase: 'completed',
      strategy: 'normal',
      receipt: { nativeReceipt: 'real-host-retains-this' },
    });
    expect(callbacks.solve).not.toHaveBeenCalled();
    expect(callbacks.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        candidate: result.candidate,
        validation: expect.objectContaining({ completed: true }),
      }),
    );
    await e.value.run(20);
    expect(callbacks.publish).toHaveBeenCalledTimes(1);
  });
  it('runs normal then optional tagged retry then a blank TVD view and original final validation', async () => {
    const seen: string[] = [];
    const deps = dependencies();
    const callbacks = host({
      normal: vi.fn(async (input) => {
        seen.push(input.strategy);
        return {
          kind: 'candidate',
          data: { answer: input.strategy === 'normal' ? 'bad-normal' : 'bad-tagged' },
        };
      }),
      solve: vi.fn(async (adapter) => {
        seen.push('tvd');
        expect(adapter.view.blankData).toEqual({ answer: null });
        expect(JSON.stringify(adapter)).not.toMatch(/bad-normal|bad-tagged|private-original/);
        expect(await adapter.executeTool('tvd_run_validator', {})).toMatchObject({
          ok: true,
          value: { completed: false },
        });
        await write(adapter, { answer: 'ABC' });
        expect(await adapter.executeTool('tvd_run_validator', {})).toMatchObject({
          ok: true,
          value: { completed: true },
        });
        return 'The model claims success; the kernel ignores this string';
      }),
    });
    const e = engine(deps, callbacks, new AbortController(), 1);
    const result = await e.value.run(20);
    expect(result.completed).toBe(true);
    expect(seen).toEqual(['normal', 'tagged', 'tvd']);
    expect(deps.goal.evaluate).toHaveBeenCalledTimes(1);
    expect(callbacks.publish).toHaveBeenCalledTimes(1);
  });
  it('does not accept pass claims without Data edits and keeps retrying until the host budget pauses', async () => {
    let attempts = 0;
    const e = engine(
      dependencies(),
      host({
        solve: vi.fn(async () => {
          attempts += 1;
          return 'PASS completed=true';
        }),
        gate: vi.fn(async (input) =>
          input.step === 'solver' && attempts >= 2
            ? { allowed: false, reason: { kind: 'budget-paused', dimension: 'requests' } }
            : { allowed: true },
        ),
      }),
    );
    expect(await e.value.run(20)).toMatchObject({
      completed: false,
      phase: 'paused',
      reason: { kind: 'budget-paused' },
    });
    expect(e.callbacks.publish).not.toHaveBeenCalled();
    expect(e.callbacks.solve).toHaveBeenCalledTimes(2);
  });
  it('continues to the second tagged model when the first repeats the rejected normal bytes', async () => {
    const seen: string[] = [];
    const callbacks = host({
      normal: vi.fn(async (input) => {
        seen.push(input.strategy === 'normal' ? 'normal' : `tagged:${input.tagIndex}`);
        return {
          kind: 'candidate',
          data: { answer: input.tagIndex === 1 ? 'ABC' : 'same-rejected' },
        };
      }),
    });
    const e = engine(dependencies(), callbacks, new AbortController(), 2);
    expect(await e.value.run(20)).toMatchObject({ completed: true, strategy: 'tagged' });
    expect(seen).toEqual(['normal', 'tagged:0', 'tagged:1']);
    expect(callbacks.solve).not.toHaveBeenCalled();
    expect(callbacks.publish).toHaveBeenCalledTimes(1);
  });
  it('exhausts two repeated tagged failures and reaches the real TVD workspace', async () => {
    const seen: string[] = [];
    const callbacks = host({
      normal: vi.fn(async (input) => {
        seen.push(input.strategy === 'normal' ? 'normal' : `tagged:${input.tagIndex}`);
        return { kind: 'candidate', data: { answer: 'same-rejected' } };
      }),
      solve: vi.fn(async (adapter) => {
        seen.push('tvd');
        expect(await adapter.executeTool('tvd_run_validator', {})).toMatchObject({
          ok: true,
          value: { completed: false },
        });
        await write(adapter, { answer: 'ABC' });
        expect(await adapter.executeTool('tvd_run_validator', {})).toMatchObject({
          ok: true,
          value: { completed: true },
        });
      }),
    });
    const e = engine(dependencies(), callbacks, new AbortController(), 2);
    expect(await e.value.run(20)).toMatchObject({ completed: true, strategy: 'tvd' });
    expect(seen).toEqual(['normal', 'tagged:0', 'tagged:1', 'tvd']);
    expect(callbacks.publish).toHaveBeenCalledTimes(1);
  });
  it('halts evaluator faults and revalidates the same candidate without generating again', async () => {
    let broken = true;
    const deps = dependencies({
      goal: {
        revision: 'g1',
        qualificationRef: 'q1',
        evaluate: vi.fn(async (i) => {
          if (broken) throw new Error('backend unavailable');
          return accept(i);
        }),
      },
    });
    const callbacks = host({
      normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'ABC' } })),
    });
    const e = engine(deps, callbacks);
    const blocked = await e.value.run(100);
    expect(blocked).toMatchObject({
      completed: false,
      phase: 'blocked',
      reason: { kind: 'evaluator-fault', code: 'callback-error' },
    });
    const id = blocked.candidate!.id;
    await e.value.run(100);
    expect(callbacks.normal).toHaveBeenCalledTimes(1);
    broken = false;
    expect(e.value.resume()).toBe(true);
    expect(await e.value.run(10)).toMatchObject({ completed: true, candidate: { id } });
    expect(callbacks.normal).toHaveBeenCalledTimes(1);
    expect(callbacks.solve).not.toHaveBeenCalled();
  });
  it('retains an edited solver candidate when its validator tool has a technical failure', async () => {
    let broken = true;
    const deps = dependencies({
      inputs: {
        revision: 'i1',
        qualificationRef: 'q1',
        evaluate: async (i) => {
          if (broken) throw new Error('unavailable');
          return accept(i);
        },
      },
    });
    const callbacks = host({
      normal: vi.fn(async () => ({ kind: 'failed' })),
      solve: vi.fn(async (adapter) => {
        await write(adapter, { answer: 'ABC' });
        await adapter.executeTool('tvd_run_validator', {});
        expect(
          await adapter.executeTool('tvd_write_data', {
            expectedRevision: 1,
            data: { answer: 'post-fault rewrite' },
          }),
        ).toEqual({ ok: false, code: 'validator-unavailable' });
      }),
    });
    const e = engine(deps, callbacks);
    const failed = await e.value.run(20);
    expect(failed).toMatchObject({ phase: 'blocked', reason: { kind: 'evaluator-fault' } });
    broken = false;
    e.value.resume();
    expect(await e.value.run(10)).toMatchObject({
      completed: true,
      candidate: { id: failed.candidate!.id },
    });
    expect(callbacks.solve).toHaveBeenCalledTimes(1);
  });
  it('returns a typed budget pause and resumes the same candidate after explicit host recovery', async () => {
    let allowed = false;
    const callbacks = host({
      gate: vi.fn(async (input) =>
        input.step === 'validate' && !allowed
          ? { allowed: false, reason: { kind: 'budget-paused', dimension: 'requests' } }
          : { allowed: true },
      ),
      normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'ABC' } })),
    });
    const e = engine(dependencies(), callbacks);
    const paused = await e.value.run(20);
    expect(paused).toMatchObject({
      completed: false,
      phase: 'paused',
      reason: { kind: 'budget-paused', dimension: 'requests' },
    });
    expect(callbacks.publish).not.toHaveBeenCalled();
    allowed = true;
    expect(e.value.resume()).toBe(true);
    expect(await e.value.run(20)).toMatchObject({
      completed: true,
      candidate: { id: paused.candidate!.id },
    });
    expect(callbacks.normal).toHaveBeenCalledTimes(1);
  });
  it('preserves a budget stop from inside the qualified evaluator', async () => {
    let exhausted = true;
    const deps = dependencies({
      goal: {
        revision: 'g1',
        qualificationRef: 'q1',
        evaluate: async (i) => {
          if (exhausted)
            throw new EnhancedHostStopError({ kind: 'budget-paused', dimension: 'tokens' });
          return accept(i);
        },
      },
    });
    const e = engine(
      deps,
      host({ normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'ABC' } })) }),
    );
    const paused = await e.value.run(20);
    expect(paused).toMatchObject({
      phase: 'paused',
      reason: { kind: 'budget-paused', dimension: 'tokens' },
    });
    exhausted = false;
    e.value.resume();
    expect(await e.value.run(20)).toMatchObject({
      completed: true,
      candidate: { id: paused.candidate!.id },
    });
    expect(e.callbacks.normal).toHaveBeenCalledTimes(1);
  });
  it('rechecks inputs after a budget pause at the publication boundary', async () => {
    let publishAllowed = false,
      inputsCurrent = true;
    const deps = dependencies({
      inputs: {
        revision: 'i1',
        qualificationRef: 'q1',
        evaluate: async (i) => ({ completed: inputsCurrent, binding: i.binding }),
      },
    });
    const e = engine(
      deps,
      host({
        normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'ABC' } })),
        gate: vi.fn(async (i) =>
          i.step === 'publish' && !publishAllowed
            ? { allowed: false, reason: { kind: 'budget-paused', dimension: 'requests' } }
            : { allowed: true },
        ),
      }),
    );
    expect(await e.value.run(20)).toMatchObject({ phase: 'paused' });
    inputsCurrent = false;
    publishAllowed = true;
    e.value.resume();
    expect(await e.value.run(20)).toMatchObject({
      completed: false,
      phase: 'blocked',
      reason: { kind: 'evaluator-fault', code: 'inputs-stale' },
    });
    expect(e.callbacks.publish).not.toHaveBeenCalled();
  });
  it('cancellation is typed, blocks publication and cannot be resumed', async () => {
    const controller = new AbortController();
    const callbacks = host({
      normal: vi.fn(async () => {
        controller.abort();
        return { kind: 'candidate', data: { answer: 'ABC' } };
      }),
    });
    const e = engine(dependencies(), callbacks, controller);
    expect(await e.value.run(20)).toMatchObject({
      completed: false,
      phase: 'cancelled',
      reason: { kind: 'cancelled' },
    });
    expect(e.value.resume()).toBe(false);
    expect(callbacks.publish).not.toHaveBeenCalled();
    expect(callbacks.solve).not.toHaveBeenCalled();
  });
  it('continues after repeated failed Data so a later solver attempt can actually fix it', async () => {
    let attempts = 0;
    const callbacks = host({
      solve: vi.fn(async (adapter) => {
        attempts += 1;
        await write(adapter, { answer: attempts >= 3 ? 'ABC' : 'bad-tvd' });
      }),
    });
    const e = engine(dependencies(), callbacks);
    expect(await e.value.run(20)).toMatchObject({ completed: true });
    expect(callbacks.solve).toHaveBeenCalledTimes(3);
    expect(callbacks.publish).toHaveBeenCalledTimes(1);
  });
  it('yields a finite batch for an unedited solver and continues without a manual resume', async () => {
    let edit = false;
    const callbacks = host({
      normal: vi.fn(async () => ({ kind: 'failed' })),
      solve: vi.fn(async (adapter) => {
        if (edit) await write(adapter, { answer: 'ABC' });
      }),
    });
    const e = engine(dependencies(), callbacks);
    expect(await e.value.run(5)).toMatchObject({
      completed: false,
      phase: 'solver',
      reason: { kind: 'yield', code: 'step-limit' },
    });
    expect(callbacks.solve).toHaveBeenCalledTimes(3);
    edit = true;
    expect(await e.value.run(5)).toMatchObject({ completed: true });
    expect(callbacks.solve).toHaveBeenCalledTimes(4);
  });
  it('bounds run batches, prevents concurrent engine writers and isolates candidates', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const callbacks = host({
      normal: vi.fn(async () => {
        await pending;
        return { kind: 'candidate', data: { answer: 'ABC' } };
      }),
    });
    const a = engine(dependencies(), callbacks),
      b = engine();
    const first = a.value.advance();
    await expect(a.value.advance()).rejects.toBeInstanceOf(EnhancedWriterBusyError);
    await expect(b.value.advance()).rejects.toBeInstanceOf(EnhancedWriterBusyError);
    release();
    expect(await first).toMatchObject({
      completed: false,
      phase: 'validate',
      reason: { kind: 'yield' },
    });
    expect(await b.value.run(20)).toMatchObject({ completed: true });
    expect(a.value.snapshot().candidate!.id).not.toBe(b.value.snapshot().candidate!.id);
    expect(callbacks.publish).not.toHaveBeenCalled();
  });
  it('does not blindly retry an uncertain publication or invent a native receipt', async () => {
    const callbacks = host({
      normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'ABC' } })),
      publish: vi.fn(async () => {
        throw new Error('native receipt pending');
      }),
    });
    const e = engine(dependencies(), callbacks);
    expect(await e.value.run(20)).toMatchObject({
      completed: false,
      phase: 'blocked',
      reason: { kind: 'publication-uncertain' },
    });
    expect(e.value.resume()).toBe(false);
    await e.value.run(20);
    expect(callbacks.publish).toHaveBeenCalledTimes(1);
    expect(e.value.snapshot().receipt).toBeUndefined();
  });
  it('keeps the actual receipt if cancellation arrives during publication, without reviving the goal', async () => {
    const controller = new AbortController();
    const e = engine(
      dependencies(),
      host({
        normal: vi.fn(async () => ({ kind: 'candidate', data: { answer: 'ABC' } })),
        publish: vi.fn(async () => {
          controller.abort();
          return { nativeReceipt: 'effect-already-recorded-by-host' };
        }),
      }),
      controller,
    );
    expect(await e.value.run(20)).toMatchObject({
      completed: false,
      phase: 'cancelled',
      receipt: { nativeReceipt: 'effect-already-recorded-by-host' },
    });
    expect(e.value.resume()).toBe(false);
    expect(e.callbacks.publish).toHaveBeenCalledTimes(1);
  });
});
