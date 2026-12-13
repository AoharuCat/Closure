import { describe, expect, it, vi } from 'vitest';
import {
  compileEnhancedRequirements,
  createEnhancedGenerationEngine,
  createEnhancedValidator,
  enhancedRequirementBinding,
  EnhancedWriterBusyError,
  type EnhancedCandidate,
  type EnhancedEngineCheckpoint,
  type EnhancedEvaluationInput,
  type EnhancedGenerationEngine,
  type EnhancedGenerationHost,
  type EnhancedJson,
  type EnhancedRequirementIR,
  type EnhancedScope,
  type EnhancedSolverAdapter,
  type EnhancedValidatorDependencies,
} from '../src/runtime/enhancedGeneration';

vi.mock('../src/agent/persistence', () => ({ closeAllDbs: vi.fn() }));
const scope = (requestId = 'cold-goal', signal = new AbortController().signal): EnhancedScope => ({
  operationId: 'original-operation',
  requestId,
  signal,
});
const accept = async (input: EnhancedEvaluationInput) => ({
  completed: true,
  binding: input.binding,
});
function validator(
  options: {
    revision?: string;
    material?: string;
    deps?: Partial<EnhancedValidatorDependencies>;
  } = {},
) {
  const source = {
    id: 'original-goal',
    revision: options.revision ?? 'r1',
    hash: 'original-bytes',
  };
  const anchor = { ...source, locator: 'goal:field:answer' };
  const ir: EnhancedRequirementIR = {
    version: 'closure-requirements/1',
    revision: 'ir1',
    sources: [source],
    requirements: [{ id: 'original', interpretation: 'structured', anchors: [anchor] }],
    fields: [{ name: 'answer', type: 'string' }],
    assertions: [
      {
        id: 'equals',
        requirementIds: ['original'],
        anchors: [anchor],
        predicate: { kind: 'equals', path: ['answer'], value: 'ABC' },
      },
    ],
    expression: { op: 'assertion', id: 'equals' },
    materials: [{ id: 'material', revision: options.material ?? 'm1', hash: 'material-bytes' }],
  };
  const compiled = compileEnhancedRequirements(ir, {
    ...enhancedRequirementBinding(ir),
    accepted: true,
    revision: 'independent-fidelity',
  });
  if (!compiled.ok) throw new Error(compiled.reason.code);
  return createEnhancedValidator(compiled.program, {
    inputs: { revision: 'inputs1', qualificationRef: 'input-qualification', evaluate: accept },
    goal: { revision: 'goal1', qualificationRef: 'independent-goal', evaluate: accept },
    ...options.deps,
  });
}
async function data(adapter: EnhancedSolverAdapter): Promise<EnhancedCandidate> {
  const result = await adapter.executeTool('tvd_read_data', {});
  if (!result.ok) throw new Error(result.code);
  return result.value as EnhancedCandidate;
}
async function write(adapter: EnhancedSolverAdapter, answer: string) {
  const before = await data(adapter);
  expect(
    await adapter.executeTool('tvd_write_data', {
      expectedRevision: before.revision,
      data: { answer },
    }),
  ).toMatchObject({ ok: true });
}
function host(
  overrides: Partial<EnhancedGenerationHost<EnhancedJson>> = {},
): EnhancedGenerationHost<EnhancedJson> {
  return {
    gate: vi.fn(async () => ({ allowed: true as const })),
    normal: vi.fn(async () => ({ kind: 'candidate' as const, data: { answer: 'ABC' } })),
    solve: vi.fn(async (adapter) => {
      await write(adapter, 'ABC');
    }),
    readMaterial: vi.fn(async (input) => ({
      material: input.material,
      start: input.start,
      end: input.start,
      text: '',
    })),
    publish: vi.fn(async () => ({ nativeReceipt: 'original-effect-receipt' })),
    ...overrides,
  };
}
const roundtrip = (engine: EnhancedGenerationEngine<EnhancedJson>): EnhancedEngineCheckpoint =>
  JSON.parse(JSON.stringify(engine.checkpoint()));

describe('cold restore of the original enhanced goal', () => {
  it('restores a budget-paused candidate with its identity and never regenerates it', async () => {
    const first = host({
      gate: vi.fn(async (input) =>
        input.step === 'validate'
          ? {
              allowed: false as const,
              reason: { kind: 'budget-paused' as const, dimension: 'requests' },
            }
          : { allowed: true as const },
      ),
    });
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: first,
    });
    expect(await a.run(8)).toMatchObject({ phase: 'paused' });
    const saved = roundtrip(a),
      next = host();
    const b = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: next,
      restore: saved,
    });
    expect(b.snapshot().candidate).toEqual(saved.candidate);
    expect(await b.run(8)).toMatchObject({ phase: 'paused' });
    expect(next.normal).not.toHaveBeenCalled();
    expect(b.resume()).toBe(true);
    expect(await b.run(8)).toMatchObject({ completed: true, candidate: saved.candidate });
    expect(next.normal).not.toHaveBeenCalled();
    expect(next.solve).not.toHaveBeenCalled();
    expect(next.publish).toHaveBeenCalledTimes(1);
  });

  it('serializes actionable evaluator faults without private causes and rechecks the same candidate', async () => {
    const cause: Record<string, unknown> = { privateDiagnostic: 'not-persisted' };
    cause.circular = cause;
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator({
        deps: {
          goal: {
            revision: 'goal1',
            qualificationRef: 'independent-goal',
            evaluate: async () => {
              throw cause;
            },
          },
        },
      }),
      host: host(),
    });
    expect(await a.run(8)).toMatchObject({ phase: 'blocked' });
    const saved = roundtrip(a);
    expect(saved.reason).toEqual({ kind: 'evaluator-fault', code: 'callback-error' });
    expect(JSON.stringify(saved)).not.toContain('privateDiagnostic');
    const next = host(),
      b = createEnhancedGenerationEngine({
        scope: scope(),
        validator: validator(),
        host: next,
        restore: saved,
      });
    expect(b.resume()).toBe(true);
    expect(await b.run(8)).toMatchObject({ completed: true, candidate: saved.candidate });
    expect(next.normal).not.toHaveBeenCalled();
    expect(next.solve).not.toHaveBeenCalled();
  });

  it('keeps the two-tag route and qualified rejection across separate cold processes', async () => {
    const first = host({
      normal: vi.fn(async () => ({ kind: 'candidate' as const, data: { answer: 'rejected' } })),
    });
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: first,
      taggedRetries: 2,
    });
    await a.run(2);
    expect(a.checkpoint()).toMatchObject({
      phase: 'normal',
      strategy: 'tagged',
      tagIndex: 0,
      rejectedValidatorHash: a.checkpoint().binding.validatorHash,
    });
    const second = host({
      normal: vi.fn(async () => ({ kind: 'candidate' as const, data: { answer: 'rejected' } })),
    });
    const b = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: second,
      taggedRetries: 2,
      restore: roundtrip(a),
    });
    await b.advance();
    expect(second.normal).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: 'tagged', tagIndex: 0 }),
    );
    expect(b.checkpoint()).toMatchObject({ phase: 'normal', strategy: 'tagged', tagIndex: 1 });
    const third = host(),
      c = createEnhancedGenerationEngine({
        scope: scope(),
        validator: validator(),
        host: third,
        taggedRetries: 2,
        restore: roundtrip(b),
      });
    expect(await c.run(8)).toMatchObject({ completed: true, strategy: 'tagged' });
    expect(third.normal).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: 'tagged', tagIndex: 1 }),
    );
    expect(third.solve).not.toHaveBeenCalled();
  });

  it('never hydrates the rejected normal candidate into a fresh TVD workspace', async () => {
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: host({
        normal: vi.fn(async () => ({
          kind: 'candidate' as const,
          data: { answer: 'private-failed-normal' },
        })),
      }),
    });
    await a.run(2);
    const saved = roundtrip(a);
    expect(saved.workspace).toBeUndefined();
    expect(saved.candidate!.data.answer).toBe('private-failed-normal');
    const next = host({
      solve: vi.fn(async (adapter) => {
        expect((await data(adapter)).data).toEqual({ answer: null });
        expect(await adapter.executeTool('tvd_run_validator', {})).toMatchObject({
          ok: true,
          value: { completed: false },
        });
        await write(adapter, 'ABC');
      }),
    });
    const b = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: next,
      restore: saved,
    });
    expect(await b.run(8)).toMatchObject({ completed: true, strategy: 'tvd' });
    expect(next.normal).not.toHaveBeenCalled();
  });

  it('restores only TVD-written Data with its CAS revision and can fix a previously rejected edit', async () => {
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: host({
        normal: vi.fn(async () => ({ kind: 'failed' as const })),
        solve: vi.fn(async (adapter) => {
          await write(adapter, 'bad-tvd');
        }),
      }),
    });
    await a.run(4);
    const saved = roundtrip(a);
    expect(saved.workspace).toMatchObject({
      kind: 'tvd-data',
      candidate: { revision: 1, data: { answer: 'bad-tvd' } },
    });
    const next = host({
      solve: vi.fn(async (adapter) => {
        expect(await data(adapter)).toEqual(saved.workspace!.candidate);
        await write(adapter, 'ABC');
        expect(await adapter.executeTool('tvd_run_validator', {})).toMatchObject({
          ok: true,
          value: { completed: true },
        });
      }),
    });
    const b = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: next,
      restore: saved,
    });
    expect(await b.run(8)).toMatchObject({
      completed: true,
      candidate: { revision: 2, data: { answer: 'ABC' } },
    });
    expect(next.normal).not.toHaveBeenCalled();
    expect(next.solve).toHaveBeenCalledTimes(1);
  });

  it('rejects drift in source, material, evaluator, request, queue and candidate bindings', async () => {
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: host(),
    });
    await a.advance();
    const saved = roundtrip(a);
    for (const changed of [
      validator({ revision: 'r2' }),
      validator({ material: 'm2' }),
      validator({
        deps: {
          goal: { revision: 'goal2', qualificationRef: 'independent-goal', evaluate: accept },
        },
      }),
    ])
      expect(() =>
        createEnhancedGenerationEngine({
          scope: scope(),
          validator: changed,
          host: host(),
          restore: saved,
        }),
      ).toThrow('binding-mismatch');
    expect(() =>
      createEnhancedGenerationEngine({
        scope: scope('other-request'),
        validator: validator(),
        host: host(),
        restore: saved,
      }),
    ).toThrow('binding-mismatch');
    expect(() =>
      createEnhancedGenerationEngine({
        scope: scope(),
        validator: validator(),
        host: host(),
        taggedRetries: 1,
        restore: saved,
      }),
    ).toThrow('binding-mismatch');
    const tampered = JSON.parse(JSON.stringify(saved));
    tampered.candidate.data.answer = 'altered';
    expect(() =>
      createEnhancedGenerationEngine({
        scope: scope(),
        validator: validator(),
        host: host(),
        restore: tampered,
      }),
    ).toThrow('candidate-binding');
    await a.advance();
    const wrongBinding = JSON.parse(JSON.stringify(a.checkpoint()));
    wrongBinding.validation.binding.candidateId = 'other-candidate';
    expect(() =>
      createEnhancedGenerationEngine({
        scope: scope(),
        validator: validator(),
        host: host(),
        restore: wrongBinding,
      }),
    ).toThrow('validation-binding');
  });

  it.each(['solver', 'material-tool'] as const)(
    'restores an edited candidate after %s failure without its previous validation',
    async (failure) => {
      const first = host({
        normal: vi.fn(async () => ({
          kind: 'candidate' as const,
          data: { answer: 'rejected-normal' },
        })),
        readMaterial: vi.fn(async () => {
          throw new Error('physical material unavailable');
        }),
        solve: vi.fn(async (adapter) => {
          await write(adapter, 'ABC');
          if (failure === 'solver') throw new Error('physical solver disconnected after edit');
          expect(
            await adapter.executeTool('tvd_read_material', { materialId: 'material', start: 0 }),
          ).toMatchObject({ ok: false, code: 'material-unavailable' });
        }),
      });
      const a = createEnhancedGenerationEngine({
        scope: scope(),
        validator: validator(),
        host: first,
      });
      expect(await a.run(8)).toMatchObject({
        phase: 'blocked',
        candidate: { revision: 1, data: { answer: 'ABC' } },
      });
      const saved = roundtrip(a);
      expect(saved.candidate).toEqual(saved.workspace!.candidate);
      expect(saved.validation).toBeUndefined();
      expect(saved.resumePhase).toBe('validate');
      const next = host(),
        b = createEnhancedGenerationEngine({
          scope: scope(),
          validator: validator(),
          host: next,
          restore: saved,
        });
      expect(b.resume()).toBe(true);
      expect(await b.run(8)).toMatchObject({
        completed: true,
        candidate: saved.candidate,
        validation: { completed: true },
      });
      expect(next.normal).not.toHaveBeenCalled();
      expect(next.solve).not.toHaveBeenCalled();
      expect(next.publish).toHaveBeenCalledOnce();
    },
  );

  it('checkpoints cancellation after a real Data edit without stale validation', async () => {
    const controller = new AbortController();
    const a = createEnhancedGenerationEngine({
      scope: scope('edited-cancel', controller.signal),
      validator: validator(),
      host: host({
        normal: vi.fn(async () => ({
          kind: 'candidate' as const,
          data: { answer: 'rejected-normal' },
        })),
        solve: vi.fn(async (adapter) => {
          await write(adapter, 'ABC');
          controller.abort();
        }),
      }),
    });
    expect(await a.run(8)).toMatchObject({
      phase: 'cancelled',
      candidate: { data: { answer: 'ABC' } },
    });
    const saved = roundtrip(a);
    expect(saved.validation).toBeUndefined();
    const next = host(),
      b = createEnhancedGenerationEngine({
        scope: scope('edited-cancel'),
        validator: validator(),
        host: next,
        restore: saved,
      });
    expect(b.resume()).toBe(false);
    expect(await b.run(8)).toMatchObject({ phase: 'cancelled', completed: false });
    expect(next.normal).not.toHaveBeenCalled();
    expect(next.solve).not.toHaveBeenCalled();
    expect(next.publish).not.toHaveBeenCalled();
  });

  it('reruns the original final validator before publishing a cold ready candidate', async () => {
    let current = true;
    const makeValidator = () =>
      validator({
        deps: {
          inputs: {
            revision: 'inputs1',
            qualificationRef: 'input-qualification',
            evaluate: async (input) => ({ completed: current, binding: input.binding }),
          },
        },
      });
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: makeValidator(),
      host: host(),
    });
    await a.run(2);
    expect(a.snapshot().phase).toBe('publish');
    current = false;
    const next = host(),
      b = createEnhancedGenerationEngine({
        scope: scope(),
        validator: makeValidator(),
        host: next,
        restore: roundtrip(a),
      });
    expect(b.snapshot().phase).toBe('validate');
    expect(await b.run(8)).toMatchObject({
      completed: false,
      reason: { kind: 'evaluator-fault', code: 'inputs-stale' },
    });
    expect(next.publish).not.toHaveBeenCalled();
    expect(next.normal).not.toHaveBeenCalled();
  });

  it('exposes a publish write-ahead checkpoint and never replays invoked or uncertain effects', async () => {
    let writeAhead!: EnhancedEngineCheckpoint;
    let a!: EnhancedGenerationEngine<EnhancedJson>;
    a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: host({
        publish: vi.fn(async () => {
          writeAhead = roundtrip(a);
          expect(writeAhead).toMatchObject({ phase: 'publish', publishInvoked: true });
          throw new Error('effect happened, receipt acknowledgement lost');
        }),
      }),
    });
    expect(await a.run(8)).toMatchObject({ reason: { kind: 'publication-uncertain' } });
    for (const saved of [writeAhead, roundtrip(a)]) {
      const next = host(),
        b = createEnhancedGenerationEngine({
          scope: scope(),
          validator: validator(),
          host: next,
          restore: saved,
        });
      expect(b.snapshot()).toMatchObject({
        completed: false,
        phase: 'blocked',
        reason: { kind: 'publication-uncertain' },
      });
      expect(b.resume()).toBe(false);
      await b.run(8);
      expect(next.publish).not.toHaveBeenCalled();
      expect(next.normal).not.toHaveBeenCalled();
      expect(next.solve).not.toHaveBeenCalled();
    }
  });

  it('retains a completed native receipt or terminal cancellation without another callback', async () => {
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: host(),
    });
    await a.run(8);
    const next = host(),
      b = createEnhancedGenerationEngine({
        scope: scope(),
        validator: validator(),
        host: next,
        restore: roundtrip(a),
      });
    expect(await b.run(8)).toMatchObject({
      completed: true,
      receipt: { nativeReceipt: 'original-effect-receipt' },
    });
    expect(next.publish).not.toHaveBeenCalled();
    expect(next.normal).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort();
    const cancelled = createEnhancedGenerationEngine({
      scope: scope('cancelled', controller.signal),
      validator: validator(),
      host: host(),
    });
    await cancelled.advance();
    const restored = createEnhancedGenerationEngine({
      scope: scope('cancelled'),
      validator: validator(),
      host: next,
      restore: roundtrip(cancelled),
    });
    expect(restored.resume()).toBe(false);
    expect(await restored.run(8)).toMatchObject({ phase: 'cancelled', completed: false });
    expect(next.normal).not.toHaveBeenCalled();
  });

  it('refuses a checkpoint while an ordinary model callback is still writing', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const a = createEnhancedGenerationEngine({
      scope: scope(),
      validator: validator(),
      host: host({
        normal: vi.fn(async () => {
          await pending;
          return { kind: 'candidate' as const, data: { answer: 'ABC' } };
        }),
      }),
    });
    const running = a.advance();
    expect(() => a.checkpoint()).toThrow(EnhancedWriterBusyError);
    release();
    await running;
    expect(a.checkpoint().candidate!.data).toEqual({ answer: 'ABC' });
  });
});
