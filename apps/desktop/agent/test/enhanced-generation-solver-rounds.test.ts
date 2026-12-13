import { describe, expect, it, vi } from 'vitest';
import {
  compileEnhancedRequirements,
  createEnhancedGenerationEngine,
  createEnhancedValidator,
  enhancedRequirementBinding,
  type EnhancedCandidate,
  type EnhancedEngineCheckpoint,
  type EnhancedEvaluationInput,
  type EnhancedGenerationHost,
  type EnhancedJson,
  type EnhancedRequirementIR,
  type EnhancedScope,
  type EnhancedSolverAdapter,
} from '../src/runtime/enhancedGeneration';

vi.mock('../src/agent/persistence', () => ({ closeAllDbs: vi.fn() }));

const makeScope = (requestId: string): EnhancedScope => ({
  operationId: 'tvd-rounds-op',
  requestId,
  signal: new AbortController().signal,
});

const accept = async (input: EnhancedEvaluationInput) => ({
  completed: true,
  binding: input.binding,
});

function makeValidator(expectedAnswer = 'GOOD') {
  const source = { id: 'goal-src', revision: 'r1', hash: 'h1' };
  const anchor = { ...source, locator: 'goal:field:answer' };
  const ir: EnhancedRequirementIR = {
    version: 'closure-requirements/1',
    revision: 'ir1',
    sources: [source],
    requirements: [{ id: 'req-1', interpretation: 'structured', anchors: [anchor] }],
    fields: [{ name: 'answer', type: 'string' }],
    assertions: [
      {
        id: 'eq-good',
        requirementIds: ['req-1'],
        anchors: [anchor],
        predicate: { kind: 'equals', path: ['answer'], value: expectedAnswer },
      },
    ],
    expression: { op: 'assertion', id: 'eq-good' },
    materials: [{ id: 'mat-1', revision: 'm1', hash: 'mh1' }],
  };
  const compiled = compileEnhancedRequirements(ir, {
    ...enhancedRequirementBinding(ir),
    accepted: true,
    revision: 'rev-1',
  });
  if (!compiled.ok) throw new Error(compiled.reason.code);
  return createEnhancedValidator(compiled.program, {
    inputs: { revision: 'in-1', qualificationRef: 'q-in', evaluate: accept },
    goal: { revision: 'g-1', qualificationRef: 'q-g', evaluate: accept },
  });
}

async function writeAnswer(adapter: EnhancedSolverAdapter, answer: string): Promise<void> {
  const current = await adapter.executeTool('tvd_read_data', {});
  if (!current.ok) throw new Error(current.code);
  const rev = (current.value as EnhancedCandidate).revision;
  const res = await adapter.executeTool('tvd_write_data', {
    expectedRevision: rev,
    data: { answer },
  });
  if (!res.ok) throw new Error(res.code);
}

describe('Wave A1 · TVD totalSolverRounds checkpoint persistence & non-zeroing resume (M-P1-06)', () => {
  it('persists totalSolverRounds in checkpoint() and blocks resume() cap bypass across restart', async () => {
    const validator = makeValidator('GOOD');
    let solveCalls = 0;
    const makeHost = (): EnhancedGenerationHost<EnhancedJson> => ({
      gate: async () => ({ allowed: true }),
      normal: async () => ({ kind: 'failed' }),
      solve: async (adapter) => {
        solveCalls += 1;
        await writeAnswer(adapter, `bad-${solveCalls}`);
      },
      readMaterial: async (i) => ({ material: i.material, start: 0, end: 0, text: '' }),
      publish: async () => ({ ok: true }),
    });

    const engine = createEnhancedGenerationEngine({
      scope: makeScope('cap-persist'),
      validator,
      host: makeHost(),
      maxSolverRounds: 3,
      maxConsecutiveNoProgressRounds: 10,
    });

    const halted = await engine.run(30);
    expect(halted.completed).toBe(false);
    expect(halted.phase).toBe('blocked');
    expect(halted.reason).toEqual({ kind: 'no-progress', reason: 'max-solver-rounds-exceeded:3' });
    expect(solveCalls).toBe(3);

    const saved: EnhancedEngineCheckpoint = JSON.parse(JSON.stringify(engine.checkpoint()));
    expect(saved.totalSolverRounds).toBe(3);

    // Calling resume() in-process without additional quota MUST fail (no reset to 0!)
    expect(engine.resume()).toBe(false);

    // Cold restore in a new process retains totalSolverRounds=3 and refuses resume() without extra quota
    const restored = createEnhancedGenerationEngine({
      scope: makeScope('cap-persist'),
      validator,
      host: makeHost(),
      restore: saved,
      maxSolverRounds: 3,
      maxConsecutiveNoProgressRounds: 10,
    });
    expect(restored.checkpoint().totalSolverRounds).toBe(3);
    expect(restored.resume()).toBe(false);
    await restored.run(10);
    expect(solveCalls).toBe(3); // Zero additional solver calls!

    // Explicit human/host additionalSolverRounds grant admits ONLY that bounded delta while preserving cumulative count
    expect(restored.resume({ additionalSolverRounds: 2 })).toBe(true);
    const haltedAgain = await restored.run(30);
    expect(haltedAgain.phase).toBe('blocked');
    expect(haltedAgain.reason).toEqual({
      kind: 'no-progress',
      reason: 'max-solver-rounds-exceeded:5',
    });
    expect(solveCalls).toBe(5);
    expect(restored.checkpoint().totalSolverRounds).toBe(5);
  });

  it('retains cumulative totalSolverRounds when resuming from oscillation no-progress under total cap', async () => {
    const validator = makeValidator('GOOD');
    let solveCalls = 0;
    const sequence = ['A', 'B', 'A', 'B', 'C', 'D', 'E', 'F'];
    const makeHost = (): EnhancedGenerationHost<EnhancedJson> => ({
      gate: async () => ({ allowed: true }),
      normal: async () => ({ kind: 'failed' }),
      solve: async (adapter) => {
        const next = sequence[solveCalls] ?? `x-${solveCalls}`;
        solveCalls += 1;
        await writeAnswer(adapter, next);
      },
      readMaterial: async (i) => ({ material: i.material, start: 0, end: 0, text: '' }),
      publish: async () => ({ ok: true }),
    });

    const engine = createEnhancedGenerationEngine({
      scope: makeScope('osc-retain'),
      validator,
      host: makeHost(),
      maxSolverRounds: 5,
      maxConsecutiveNoProgressRounds: 2,
    });

    const firstHalt = await engine.run(30);
    expect(firstHalt.phase).toBe('blocked');
    expect(firstHalt.reason).toMatchObject({ kind: 'no-progress' });
    // Consumed 4 rounds (A, B, A(rep#1), B(rep#2)) out of 5
    const roundsBeforeResume = engine.checkpoint().totalSolverRounds ?? 0;
    expect(roundsBeforeResume).toBe(4);
    expect(solveCalls).toBe(4);

    // Resuming under cap=5 allows ONLY the 1 remaining round (NOT resetting to 0 and allowing 5 more!)
    const saved: EnhancedEngineCheckpoint = JSON.parse(JSON.stringify(engine.checkpoint()));
    const restored = createEnhancedGenerationEngine({
      scope: makeScope('osc-retain'),
      validator,
      host: makeHost(),
      restore: saved,
      maxSolverRounds: 5,
      maxConsecutiveNoProgressRounds: 2,
    });
    expect(restored.resume()).toBe(true);
    const secondHalt = await restored.run(30);
    expect(secondHalt.phase).toBe('blocked');
    expect(secondHalt.reason).toEqual({
      kind: 'no-progress',
      reason: 'max-solver-rounds-exceeded:5',
    });
    expect(solveCalls).toBe(5);
    expect(restored.checkpoint().totalSolverRounds).toBe(5);
  });

  it('remains backward-compatible with legacy checkpoints that omit totalSolverRounds', async () => {
    const validator = makeValidator('GOOD');
    const engine = createEnhancedGenerationEngine({
      scope: makeScope('legacy-compat'),
      validator,
      host: {
        gate: async () => ({ allowed: true }),
        normal: async () => ({ kind: 'failed' }),
        solve: async (adapter) => {
          await writeAnswer(adapter, 'bad-1');
        },
        readMaterial: async (i) => ({ material: i.material, start: 0, end: 0, text: '' }),
        publish: async () => ({ ok: true }),
      },
      maxSolverRounds: 4,
    });
    await engine.run(4);
    const legacy = JSON.parse(JSON.stringify(engine.checkpoint())) as Record<string, unknown>;
    delete legacy.totalSolverRounds;

    const restored = createEnhancedGenerationEngine({
      scope: makeScope('legacy-compat'),
      validator,
      host: {
        gate: async () => ({ allowed: true }),
        normal: async () => ({ kind: 'failed' }),
        solve: async (adapter) => {
          await writeAnswer(adapter, 'GOOD');
        },
        readMaterial: async (i) => ({ material: i.material, start: 0, end: 0, text: '' }),
        publish: async () => ({ ok: true }),
      },
      restore: legacy as unknown as EnhancedEngineCheckpoint,
      maxSolverRounds: 4,
    });
    const done = await restored.run(10);
    expect(done.completed).toBe(true);
    expect(restored.checkpoint().totalSolverRounds).toBe(1);
  });
});
