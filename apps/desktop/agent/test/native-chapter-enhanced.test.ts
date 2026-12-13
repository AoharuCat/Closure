import { describe, it, expect, vi } from 'vitest';
import type {
  ChapterAcceptArtifact,
  PiNativeEnhancedAttempt,
  PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import {
  createNativeChapterEnhancedConsumer,
  NATIVE_CHAPTER_ENHANCED_FIELDS,
} from '../src/nodes/native-chapter-enhanced';
import { currentNativeChapterEnhancedAttempt } from '../src/nodes/native-chapter-operation';
import {
  compileEnhancedRequirements,
  enhancedRequirementBinding,
  createEnhancedValidator,
  createEnhancedGenerationEngine,
  type EnhancedRequirementIR,
} from '../src/runtime/enhancedGeneration';
import { enhancedHash } from '../src/runtime/enhancedGeneration/value';
vi.mock('../src/agent/persistence', () => ({ closeAllDbs: vi.fn() }));

const original = {
  projectPath: 'C:/synthetic',
  sessionId: 'chapter',
  originalRequestId: 'request',
};
const accepted: ChapterAcceptArtifact = {
  chapterId: 'ch1',
  runId: 'run1',
  candidate: { title: 'Title', content: 'bad' },
};
function setup(normal: Parameters<typeof createNativeChapterEnhancedConsumer>[0]['normal']) {
  const input: PiNativeEnhancedGoalRunInput = {
    ref: { operation: original, goalKey: 'chapter-original' },
    family: 'write',
    role: 'writer-draft',
    fields: NATIVE_CHAPTER_ENHANCED_FIELDS,
    materials: [],
    abort: new AbortController().signal,
    validateSource: vi.fn(),
  };
  const published: ChapterAcceptArtifact[] = [];
  let formal: ChapterAcceptArtifact | undefined;
  const options = {
    input,
    chapterId: 'ch1',
    publicationTarget: () => accepted,
    candidate: accepted,
    normal,
    operation: () => original,
    executeTool: vi.fn(async () => ({ output: 'actual original tool result' })),
    readMaterial: vi.fn(),
    publish: vi.fn(async (candidate: ChapterAcceptArtifact, hash: string) => {
      formal = structuredClone(candidate);
      published.push(formal);
      return { hash };
    }),
    validatePublished: vi.fn(
      async (candidate: ChapterAcceptArtifact) => enhancedHash(candidate) === enhancedHash(formal),
    ),
    reconcilePublication: vi.fn(async () => ({ status: 'unknown' as const })),
    preparePublishedRevision: vi.fn(async () => true),
    continueAfterCompleted: vi.fn(async () => {}),
  };
  return { consumer: createNativeChapterEnhancedConsumer(options), options, published };
}
function validator() {
  const source = { id: 'original', revision: '1', hash: 'original-hash' },
    anchor = { ...source, locator: 'original/content' };
  const ir: EnhancedRequirementIR = {
    version: 'closure-requirements/1',
    revision: '1',
    sources: [source],
    requirements: [{ id: 'content', interpretation: 'structured', anchors: [anchor] }],
    fields: [...NATIVE_CHAPTER_ENHANCED_FIELDS],
    assertions: [
      {
        id: 'content',
        requirementIds: ['content'],
        anchors: [anchor],
        predicate: { kind: 'equals', path: ['content'], value: 'complete' },
      },
    ],
    expression: { op: 'assertion', id: 'content' },
    materials: [],
  };
  const compiled = compileEnhancedRequirements(ir, {
    ...enhancedRequirementBinding(ir),
    accepted: true,
    revision: 'host-proof',
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled));
  return createEnhancedValidator(compiled.program, {
    inputs: {
      revision: '1',
      qualificationRef: 'source-proof',
      evaluate: async (input) => ({ completed: true, binding: input.binding }),
    },
    goal: {
      revision: '1',
      qualificationRef: 'goal-proof',
      evaluate: async (input) => ({
        completed: input.candidate.data.content === 'complete',
        binding: input.binding,
      }),
    },
  });
}

describe('chapter enhanced consumer on the original native callbacks', () => {
  it('runs actual validator red→ordered tags→workspace edit→one publication and effect readback', async () => {
    const calls: string[] = [];
    const { consumer, options, published } = setup(async (input) => {
      calls.push(input.strategy);
      return accepted;
    });
    const gate = async () => ({ allowed: true as const });
    const engine = createEnhancedGenerationEngine({
      scope: { operationId: 'native', requestId: 'r1', signal: options.input.abort },
      validator: validator(),
      taggedRetries: 2,
      host: {
        gate,
        normal: async (input) => consumer.normal({ strategy: input.strategy }),
        async solve(adapter) {
          const data = await adapter.executeTool('tvd_read_data', {});
          if (!data.ok) throw new Error(data.code);
          const written = await adapter.executeTool('tvd_write_data', {
            expectedRevision: (data.value as { revision: number }).revision,
            data: { title: 'Title', content: 'complete' },
          });
          expect(written.ok).toBe(true);
          const actual = await adapter.executeTool('tvd_run_validator', {});
          expect(actual.ok).toBe(true);
        },
        readMaterial: vi.fn(),
        publish: async ({ candidate }) =>
          consumer.publish({
            data: JSON.parse(JSON.stringify(candidate.data)),
            candidateSha256: candidate.hash,
          }),
      },
    });
    expect(published).toEqual([]);
    const result = await engine.run(30);
    expect(result.completed).toBe(true);
    expect(calls).toEqual(['normal', 'tagged', 'tagged']);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      chapterId: 'ch1',
      runId: 'run1',
      candidate: { content: 'complete' },
    });
    expect(
      await consumer.validatePublished({
        data: { title: 'Title', content: 'complete' },
        receipt: result.receipt!,
      }),
    ).toBe(true);
    expect(
      await consumer.validatePublished({
        data: { title: 'Title', content: 'other' },
        receipt: result.receipt!,
      }),
    ).toBe(false);
    expect(options.continueAfterCompleted).not.toHaveBeenCalled();
    await consumer.continueAfterCompleted!();
    expect(options.continueAfterCompleted).toHaveBeenCalledOnce();
  });
  it('passes the opaque tag only to writer-draft and leaves reviewer/selfcheck selections intact', async () => {
    const attempt = { kind: 'native-enhanced-attempt' } as PiNativeEnhancedAttempt;
    const { consumer } = setup(async () => {
      expect(currentNativeChapterEnhancedAttempt('writer-draft')).toBe(attempt);
      expect(currentNativeChapterEnhancedAttempt('review-judge')).toBeUndefined();
      expect(currentNativeChapterEnhancedAttempt('writer-selfcheck')).toBeUndefined();
      return accepted;
    });
    await consumer.normal({ strategy: 'tagged', attempt });
    expect(currentNativeChapterEnhancedAttempt('writer-draft')).toBeUndefined();
  });
  it('retains technical error identity and failed content without fabricating a candidate', async () => {
    const cause = new Error('native budget pause');
    const { consumer } = setup(async () => {
      throw cause;
    });
    await expect(consumer.normal({ strategy: 'normal' })).rejects.toBe(cause);
    expect(await setup(async () => undefined).consumer.normal({ strategy: 'normal' })).toEqual({
      kind: 'failed',
    });
  });
  it('passes through the original live tool resolver and executor without freezing their results', async () => {
    const { options } = setup(async () => accepted);
    const cause = new Error('actual original authority changed');
    let allowed = true;
    const resolveTools = vi.fn(async () => {
      if (!allowed) throw cause;
      return [];
    });
    const consumer = createNativeChapterEnhancedConsumer({ ...options, resolveTools });
    expect(consumer.executeTool).toBe(options.executeTool);
    expect(consumer.resolveTools).toBe(resolveTools);
    expect(await consumer.resolveTools!()).toEqual([]);
    allowed = false;
    await expect(consumer.resolveTools!()).rejects.toBe(cause);
    expect(resolveTools).toHaveBeenCalledTimes(2);
    expect(options.executeTool).not.toHaveBeenCalled();
  });
  it('binds publication to the candidate hash and excludes all native identity/plan fields from Data', async () => {
    const { consumer, published, options } = setup(async () => accepted);
    const data = { title: 'Title', content: 'complete' };
    await expect(consumer.publish({ data, candidateSha256: 'wrong' })).rejects.toThrow('binding');
    const extra = { ...data, chapterId: 'other' };
    await expect(
      consumer.publish({ data: extra, candidateSha256: enhancedHash(extra) }),
    ).rejects.toThrow('data-invalid');
    await expect(
      consumer.preparePublishedRevision!({
        data,
        candidateSha256: 'wrong',
        receipt: { nativeReceipt: true },
      }),
    ).rejects.toThrow('binding');
    expect(options.preparePublishedRevision).not.toHaveBeenCalled();
    expect(
      await consumer.preparePublishedRevision!({
        data,
        candidateSha256: enhancedHash(data),
        receipt: { nativeReceipt: true },
      }),
    ).toBe(true);
    expect(options.preparePublishedRevision).toHaveBeenCalledWith(
      { chapterId: 'ch1', runId: 'run1', candidate: { ...data, wordCount: 8 } },
      enhancedHash(data),
      { nativeReceipt: true },
    );
    expect(published).toEqual([]);
  });
});
