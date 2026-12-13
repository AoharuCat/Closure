import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  nativeReadContextSchema,
  type NativeDialoguePorts,
  type PiNativeOperationRef,
  type PiNativeToolExecute,
} from '@closure/shared-contracts';
import {
  nativeChapterModelMetadata,
  readNativeChapterModelFacts,
  createNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
  NATIVE_CHAPTER_SOURCE_BASIS,
  nativeChapterSourceRevision,
} from '../src/nodes/native-chapter-operation';

const scope = vi.hoisted(() => ({
  current: {
    projectPath: 'fixture-project',
    parentSessionId: 'parent',
    chainRunId: 'actual-run',
    nativeExecution: { runId: 'chapter:parent', nodeId: 'plan-review', attempt: 1 },
  },
}));
vi.mock('../src/runtime/chainNodeScope', () => ({
  currentChainNodeScope: () => ({
    ...scope.current,
    chainNodeId: scope.current.nativeExecution.nodeId,
  }),
}));

const original: PiNativeOperationRef = {
  projectPath: 'fixture-project',
  sessionId: 'native-first-work',
  originalRequestId: 'original-request',
};
const readContext = nativeReadContextSchema.parse({
  version: 1,
  projectPath: original.projectPath,
  sessionId: 'parent',
  workId: 'work-fixture',
  originalRequestId: 'original-request',
  target: { episodeId: 'chapter-1', targetOrdinal: 0 },
  presentationOrder: { orderedEpisodeIds: ['chapter-1'], witnessSha256: 'b'.repeat(64) },
  h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
  t: { kind: 'unknown', reason: 'fixture' },
  pov: { kind: 'author' },
  provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
  contextSha256: 'c'.repeat(64),
});
const capture = { kind: 'native-operation-capture' as const };
const answer = {
  content: 'actual answer',
  reasoning: 'thought',
  reasoningSignature: 'signature',
  usage: { totalTokens: 31 },
  replayed: false,
  modelRef: { keyId: 'configured', modelId: 'plan' },
  finishReason: 'stop' as const,
};
const read = vi.fn();
const readCtx = vi.fn();
const root = vi.fn();
const child = vi.fn();
const cancel = vi.fn();
const bind = vi.fn();
const validate = vi.fn();
const creator = vi.fn();
const sourceRevisions = { native_chapter_source_basis: 'original-consumed-basis' };
const ports = {
  readNativeOperation: read,
  readNativeReadContext: readCtx,
  runNativeOperationRoot: root,
  runNativeOperationOneShot: child,
  cancelNativeOperation: cancel,
  createNativeChapterSourceValidator: creator,
} as unknown as NativeDialoguePorts;
const basis = () => ({
  version: 1 as const,
  project: { meta: { theme: 'fixture' } },
  style: { state: 'absent' as const },
  world: { state: 'absent' as const },
  priorChapters: [],
});
const artifacts = () => ({
  chapter_brief_input: { episodeId: 'chapter-1' },
  episode_outlines: [{ id: 'chapter-1', goal: 'arrive' }],
  scene_graph: { nodes: [] },
  [NATIVE_CHAPTER_SOURCE_BASIS]: basis(),
});
const messages = (content: string) => [
  { id: 'projection-id', role: 'user' as const, content, createdAt: 1 },
];
const signal = () => new AbortController().signal;
function operation(extra: Partial<Parameters<typeof createNativeChapterOperation>[0]> = {}) {
  return createNativeChapterOperation({
    ports,
    projectPath: original.projectPath,
    parentSessionId: 'parent',
    artifacts: artifacts(),
    control: { capture },
    resuming: false,
    ...extra,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  scope.current.nativeExecution = { runId: 'chapter:parent', nodeId: 'plan-review', attempt: 1 };
  read.mockResolvedValue(undefined);
  readCtx.mockResolvedValue({ status: 'qualified', context: readContext });
  root.mockResolvedValue({ ...answer, operation: original });
  child.mockResolvedValue(answer);
  cancel.mockResolvedValue({ cancelledConversations: ['native-root', 'native-writer'] });
  bind.mockResolvedValue(undefined);
  validate.mockResolvedValue(undefined);
  creator.mockResolvedValue({ sourceRevisions, validateSource: validate, bindOperation: bind });
});

describe('chapter caller exact native operation plumbing', () => {
  it('only a fresh never-invoked operation reports absence; saved/cold state still requires its original', async () => {
    const fresh = operation();
    expect(await fresh.checkpointOperation(true)).toBeUndefined();
    expect(await fresh.checkpointOperation()).toBeUndefined();
    const cold = operation({ resuming: true, control: undefined });
    await expect(cold.checkpointOperation(true)).rejects.toThrow('checkpoint-original-unavailable');
    const saved = operation({
      artifacts: {
        ...artifacts(),
        [NATIVE_CHAPTER_OPERATION]: {
          source: 'chapter-chain',
          invocationKey: 'chapter:parent',
          attempt: 1,
          operation: original,
          local: false,
        },
      },
    });
    await expect(saved.checkpointOperation(true)).rejects.toThrow(
      'checkpoint-original-unavailable',
    );
    expect(root).not.toHaveBeenCalled();
    expect(child).not.toHaveBeenCalled();
  });

  it('an entered root that throws or returns no original cannot become never-invoked terminal absence', async () => {
    root.mockRejectedValueOnce(new Error('original lost during dispatch'));
    const failed = operation();
    await expect(
      failed.generate(messages('first'), 'system', [], signal(), { taskType: 'plan-review' }),
    ).rejects.toThrow('original lost during dispatch');
    await expect(failed.checkpointOperation(true)).rejects.toThrow(
      'checkpoint-original-unavailable',
    );
    root.mockResolvedValueOnce({ ...answer, operation: undefined });
    const missing = operation();
    await missing.generate(messages('first'), 'system', [], signal(), { taskType: 'plan-review' });
    await expect(missing.checkpointOperation(true)).rejects.toThrow(
      'checkpoint-original-unavailable',
    );
    expect(root).toHaveBeenCalledTimes(2);
    expect(child).not.toHaveBeenCalled();
  });

  it('records only main selected facts before failure and preserves scoped fallback through cold checkpoint', async () => {
    const saved = artifacts();
    const events: unknown[] = [];
    const run = operation({ artifacts: saved, onModelSelected: (fact) => events.push(fact) });
    const initial = { keyId: 'captured', modelId: 'plan-model' };
    const successor = { keyId: 'captured-fallback', modelId: 'second' };
    root.mockImplementation(async (input) => {
      input.onModelSelected(initial);
      input.onFallback({
        from: initial,
        to: successor,
        attempt: 1,
        reason: 'provider unavailable',
      });
      throw new Error('target failed before text');
    });
    await expect(
      run.generate(messages('actual plan'), 'system', [], signal(), { taskType: 'plan-review' }),
    ).rejects.toThrow('before text');
    expect(events).toEqual(
      [initial, successor].map((modelRef) => ({
        runId: 'actual-run',
        nodeId: 'plan-review',
        role: 'plan-review',
        modelRef,
        source: 'native-frozen-selection',
      })),
    );
    const facts = readNativeChapterModelFacts(JSON.parse(JSON.stringify(saved)));
    expect(facts.modelSelections).toEqual(events);
    expect(facts.modelFallbacks).toEqual([
      {
        runId: 'actual-run',
        nodeId: 'plan-review',
        role: 'plan-review',
        from: initial,
        to: successor,
        attempt: 1,
        reason: 'provider unavailable',
      },
    ]);
    const metadata = nativeChapterModelMetadata({ runId: 'actual-run', ...facts });
    facts.modelSelections[0]!.modelRef.modelId = 'changed-current-setting';
    expect(JSON.parse(JSON.stringify(metadata)).chainModelSelections[0].modelRef.modelId).toBe(
      'plan-model',
    );
    expect(nativeChapterModelMetadata({})).toEqual({});
    facts.modelSelections[0]!.modelRef.modelId = 'plan-model';
    const cold = operation({
      artifacts: JSON.parse(JSON.stringify(saved)),
      resuming: true,
      control: undefined,
    });
    expect(cold).toBeDefined();
    expect(readNativeChapterModelFacts(saved)).toEqual(facts);
    expect(readNativeChapterModelFacts({})).toEqual({ modelSelections: [], modelFallbacks: [] });
    expect(
      readNativeChapterModelFacts({
        native_chapter_operation: {
          modelSelections: [{ ...(events[0] as object), source: 'current-settings' }],
        },
      }).modelSelections,
    ).toEqual([]);
  });
  it('persists the actual writer locator/scope, keeps hot callbacks private, and restores without a generation', async () => {
    const saved = artifacts(),
      run = operation({ artifacts: saved });
    const writer = {
      ...original,
      sessionId: 'actual-writer-child',
      originalRequestId: 'actual-child-request',
    };
    const toolScope = {
      sessionId: 'parent',
      parentSessionId: 'book-author',
      childConversationId: writer.sessionId,
      requestId: writer.originalRequestId,
      operation: {
        ref: original,
        source: 'chapter-chain',
        role: 'writer-draft',
        invocationKey: 'actual-writer-turn',
        attempt: 1,
      },
    };
    const executeTool: PiNativeToolExecute = vi.fn(async () => ({
      output: 'original guarded dispatch',
    }));
    const resolveTools = vi.fn(async () => []);
    const bridge = { executeTool, resolveTools };
    run.recordWriterOperation(writer, { kind: 'child', scope: toolScope, bridge });
    expect(run.writerToolBridge).toBe(bridge);
    toolScope.operation.invocationKey = 'caller-mutated';
    writer.sessionId = 'caller-mutated';
    expect(run.writerOperation?.sessionId).toBe('actual-writer-child');
    expect(run.writerToolScope?.operation.invocationKey).toBe('actual-writer-turn');
    const checkpoint = JSON.parse(JSON.stringify(saved));
    expect(checkpoint[NATIVE_CHAPTER_OPERATION].writerToolBridge).toBeUndefined();
    const cold = operation({ artifacts: checkpoint, resuming: true, control: undefined });
    expect(cold.writerToolBridge).toBeUndefined();
    expect(cold.writerOperation).toEqual(run.writerOperation);
    expect(cold.writerToolScope).toEqual(run.writerToolScope);
    expect(() =>
      cold.restoreWriterToolBridge(
        { ...cold.writerOperation!, originalRequestId: 'other-request' },
        bridge,
      ),
    ).toThrow('writer-scope-conflict');
    cold.restoreWriterToolBridge(cold.writerOperation!, bridge);
    expect(cold.writerToolBridge).toBe(bridge);
    expect(root).not.toHaveBeenCalled();
    expect(child).not.toHaveBeenCalled();
    expect(resolveTools).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });
  it('carries only the real reader-audit node JSON allowance through first work and feedback repair', async () => {
    scope.current.nativeExecution.nodeId = 'multi-review-agent';
    const op = operation();
    const proof = { version: 1 as const, source: 'reader-audit-json-repair' as const };
    await op.generate(messages('review the draft'), 'schema prompt', [], signal(), {
      taskType: 'multi-review',
      nativeJsonCompletion: proof,
    });
    await op.generate(messages('repair invalid JSON'), 'schema prompt', [], signal(), {
      taskType: 'multi-review',
      nativeJsonCompletion: proof,
    });
    expect(root.mock.calls[0][0]).toMatchObject({
      source: 'chapter-chain',
      role: 'multi-review',
      jsonCompletionAllowance: proof,
      rootCallKey: 'chain:chapter:parent:node:multi-review-agent:revision:1:call:1#1',
    });
    expect(child.mock.calls[0][0]).toMatchObject({
      source: 'chapter-chain',
      role: 'multi-review',
      jsonCompletionAllowance: proof,
      invocationKey: 'chain:chapter:parent:node:multi-review-agent:revision:1:call:2',
    });
    scope.current.nativeExecution.nodeId = 'plan-review';
    await expect(
      op.generate(messages('foreign node'), 'schema prompt', [], signal(), {
        taskType: 'multi-review',
        nativeJsonCompletion: proof,
      }),
    ).rejects.toThrow('json-caller-unqualified');
    expect(root).toHaveBeenCalledTimes(1);
    expect(child).toHaveBeenCalledTimes(1);
  });

  it('admits the real first work and preserves complete native result projection', async () => {
    const saved = artifacts();
    const run = operation({ artifacts: saved });
    expect(root).not.toHaveBeenCalled();
    const result = await run.generate(
      messages('review the actual chapter plan'),
      'plan-system',
      [],
      signal(),
      { taskType: 'plan-review', invocation: { key: 'plan', attempt: 1 } },
    );
    expect(result).toMatchObject(answer);
    expect(root).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        capture,
        userContent: 'review the actual chapter plan',
        rootCallKey: 'chain:chapter:parent:node:plan-review:revision:1:plan#1',
      }),
    );
    expect((saved as Record<string, unknown>)[NATIVE_CHAPTER_OPERATION]).toMatchObject({
      operation: original,
    });
  });

  it('keeps parse repair, a distinct role and an intentional node revision on the same original domain', async () => {
    const run = operation();
    await run.generate(messages('first'), 'system', [], signal(), {
      taskType: 'plan-review',
      invocation: { key: 'plan', attempt: 1 },
    });
    await run.generate(messages('repair'), 'system', [], signal(), {
      taskType: 'plan-review',
      invocation: { key: 'plan', attempt: 2 },
      maxTokens: 128,
    });
    scope.current.nativeExecution = {
      ...scope.current.nativeExecution,
      nodeId: 'review',
      attempt: 2,
    };
    await run.generate(messages('revised chapter'), 'system', [], signal(), {
      taskType: 'multi-review',
      invocation: { key: 'review', attempt: 1 },
    });
    expect(root).toHaveBeenCalledOnce();
    expect(child.mock.calls.map(([input]) => input.operation)).toEqual([original, original]);
    expect(child.mock.calls[0][0]).toMatchObject({
      role: 'plan-review',
      attempt: 2,
      maxOutputTokens: 128,
    });
    expect(child.mock.calls[1][0].invocationKey).toContain(':revision:2:');
  });

  it('cold resume skips completed first work and resolves the exact original without intake or a dummy prompt', async () => {
    read.mockResolvedValue(original);
    scope.current.nativeExecution.nodeId = 'review';
    const cold = operation({
      artifacts: { ...artifacts(), read_context: { context: readContext } },
      control: undefined,
      resuming: true,
    });
    await cold.generate(messages('next incomplete chapter step'), 'system', [], signal(), {
      taskType: 'multi-review',
    });
    expect(root).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledExactlyOnceWith({
      projectPath: original.projectPath,
      source: 'chapter-chain',
      invocationKey: 'chapter:parent',
      attempt: 1,
    });
    expect(child.mock.calls[0][0]).toMatchObject({
      operation: original,
      userContent: 'next incomplete chapter step',
    });
  });

  it('missing or unknown native recovery refuses before a new root or child', async () => {
    await expect(
      operation({ control: undefined, resuming: true }).generate(
        messages('next'),
        'system',
        [],
        signal(),
        { taskType: 'multi-review' },
      ),
    ).rejects.toThrow('original-unavailable');
    read.mockRejectedValue(new Error('native unknown original'));
    await expect(
      operation().generate(messages('first'), 'system', [], signal(), { taskType: 'plan-review' }),
    ).rejects.toThrow('unknown original');
    expect(root).not.toHaveBeenCalled();
    expect(child).not.toHaveBeenCalled();
  });

  it('changed payload retains its logical key and lets native conflict adjudicate it', async () => {
    const run = operation();
    const opts = { taskType: 'plan-review', invocation: { key: 'same-step', attempt: 1 } };
    await run.generate(messages('first payload'), 'system', [], signal(), opts);
    child.mockRejectedValue(new Error('payload-conflict'));
    await expect(
      run.generate(messages('changed payload'), 'system', [], signal(), opts),
    ).rejects.toThrow('payload-conflict');
    expect(child.mock.calls[0][0].invocationKey + '#1').toBe(root.mock.calls[0][0].rootCallKey);
    expect(root).toHaveBeenCalledOnce();
  });

  it('full writer and verifier child controls keep separate frozen roles and the exact root', async () => {
    const run = operation();
    await run.generate(messages('first'), 'system', [], signal(), { taskType: 'plan-review' });
    scope.current.nativeExecution.nodeId = 'writer';
    const writer = await run.child('writer-draft');
    const verifier = await run.child('writer-selfcheck');
    expect(writer.ref).toBe(original);
    expect(verifier.ref).toBe(original);
    expect(writer.role).toBe('writer-draft');
    expect(verifier.role).toBe('writer-selfcheck');
    expect(writer.invocationKey).not.toBe(verifier.invocationKey);
  });

  it('cold cancel reads the exact operation even between phases and never admits new work', async () => {
    read.mockResolvedValue(original);
    const run = operation({ control: undefined, resuming: true });
    await run.cancel('author stop');
    expect(read.mock.calls[0][0].forCancellation).toBe(true);
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ operation: original, reason: 'author stop' });
    await expect(
      run.generate(messages('late'), 'system', [], signal(), { taskType: 'multi-review' }),
    ).rejects.toThrow('aborted');
    expect(child).not.toHaveBeenCalled();
  });

  it('accepted chapter list advancement leaves the relevant source revision intact; plan edits change it', () => {
    const source = artifacts();
    const revision = nativeChapterSourceRevision(source, 'chapter-1');
    expect(
      nativeChapterSourceRevision(
        { ...source, novel: { chapters: [{ id: 'accepted' }] } } as typeof source,
        'chapter-1',
      ),
    ).toBe(revision);
    expect(
      nativeChapterSourceRevision(
        { ...source, episode_outlines: [{ id: 'chapter-1', goal: 'leave' }] },
        'chapter-1',
      ),
    ).not.toBe(revision);
  });

  it('first Director freezes a separate stable local locator for each actual write_chapter occurrence', async () => {
    const parent = { sessionId: 'book-root', originalRequestId: 'book-request' };
    const toolOccurrence = {
      kind: 'live-tool' as const,
      sourceMessageId: 'native-assistant-1',
      callId: 'write-1',
      callIndex: 0,
      toolName: 'write_chapter',
    };
    const first = operation({ control: { original: { ...parent, toolOccurrence } } });
    const director = await first.dispatchedChild('director', 'new-business-child');
    expect(director).toMatchObject({
      ref: { projectPath: original.projectPath, ...parent },
      localRoot: true,
      sourceRevisions,
    });
    expect(director.invocationKey).toBe('chapter:parent:leaf:native-assistant-1:0:write-1');
    const second = operation({
      control: {
        original: {
          ...parent,
          toolOccurrence: { ...toolOccurrence, callId: 'write-2', callIndex: 1 },
        },
      },
    });
    expect((await second.dispatchedChild('director', 'another-child')).invocationKey).not.toBe(
      director.invocationKey,
    );
    expect(root).not.toHaveBeenCalled();
  });

  it('awaits actual local binding and reuses that exact ref for successors', async () => {
    let finishBinding!: () => void;
    bind.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishBinding = resolve;
        }),
    );
    const saved = artifacts();
    const run = operation({
      artifacts: saved,
      control: { original: { sessionId: 'book-root', originalRequestId: 'book-request' } },
    });
    const director = await run.dispatchedChild('director', 'director-child');
    let finished = false;
    const binding = Promise.resolve(director.onOperationBound!(original)).then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    finishBinding();
    await binding;
    expect((saved as Record<string, unknown>)[NATIVE_CHAPTER_OPERATION]).toMatchObject({
      operation: original,
      local: true,
    });
    expect((await run.dispatchedChild('dispatch', 'successor-child')).ref).toEqual(original);
    expect(creator).toHaveBeenCalledOnce();
  });

  it('chapter cancellation before local admission never cancels the whole book parent', async () => {
    const run = operation({
      control: { original: { sessionId: 'book-root', originalRequestId: 'book-request' } },
    });
    const director = await run.dispatchedChild('director', 'director-child');
    await run.cancel('skip this chapter');
    expect(cancel).not.toHaveBeenCalled();
    await expect(director.onOperationBound!(original)).rejects.toThrow('aborted');
    expect(cancel).toHaveBeenCalledExactlyOnceWith({
      operation: original,
      reason: 'author cancelled chapter before admission',
    });
  });

  it('cold resume ignores a newly supplied author ref and binds the recovered local original', async () => {
    read.mockResolvedValue(original);
    const cold = operation({
      artifacts: { ...artifacts(), read_context: { context: readContext } },
      resuming: true,
      control: { original: { sessionId: 'new-book', originalRequestId: 'new-request' } },
    });
    await cold.generate(messages('remaining chapter step'), 'system', [], signal(), {
      taskType: 'multi-review',
    });
    expect(child.mock.calls[0][0].operation).toEqual(original);
    expect(bind).toHaveBeenCalledWith(original);
    expect(root).not.toHaveBeenCalled();
  });

  it('missing original source basis refuses before any paid work', async () => {
    await expect(
      operation({ artifacts: { chapter_brief_input: { episodeId: 'chapter-1' } } }).generate(
        messages('first'),
        'system',
        [],
        signal(),
        { taskType: 'plan-review' },
      ),
    ).rejects.toThrow('source-basis-unavailable');
    expect(root).not.toHaveBeenCalled();
    expect(child).not.toHaveBeenCalled();
  });

  it('cold preparation restores only the exact qualified native original when raw checkpoint basis is absent', async () => {
    read.mockResolvedValue(original);
    const cold = operation({
      artifacts: { read_context: { context: readContext } },
      control: undefined,
      resuming: true,
    });
    await cold.generate(messages('remaining step'), 'system', [], signal(), {
      taskType: 'multi-review',
    });
    expect(creator).toHaveBeenCalledExactlyOnceWith({
      projectPath: original.projectPath,
      operation: original,
    });
    expect(bind).toHaveBeenCalledWith(original);
    expect(child.mock.calls[0][0].operation).toEqual(original);
    expect(root).not.toHaveBeenCalled();
  });

  it('a missing or damaged native original projection refuses cold work before paid I/O', async () => {
    read.mockResolvedValue(original);
    creator.mockRejectedValue(new Error('native-chapter-source-original-damaged'));
    await expect(
      operation({
        artifacts: { read_context: { context: readContext } },
        control: undefined,
        resuming: true,
      }).generate(messages('remaining'), 'system', [], signal(), { taskType: 'multi-review' }),
    ).rejects.toThrow('original-damaged');
    expect(child).not.toHaveBeenCalled();
    expect(root).not.toHaveBeenCalled();
  });
});
