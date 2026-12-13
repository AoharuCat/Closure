import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  compileReportSchema,
  type CompileReport,
  type NativeDialoguePorts,
  type PiNativeChildInput,
} from '@closure/shared-contracts';
import {
  createNativeChapterOperation,
  runWithNativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { runWithChainNodeScope } from '../src/runtime/chainNodeScope';
import { createReadContextReport } from '../src/nodes/read-context-report';
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function fixture() {
  const result = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath: '/owned',
    sessionId: 'parent',
    workId: 'work',
    originalRequestId: 'original',
    targetEpisodeId: 'b',
    episodeOutlines: [{ id: 'b', index: 0 }],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
    hash,
  });
  if (!result.ok) throw new Error(result.reason);
  const artifacts: Record<string, unknown> = {
    read_context: { context: result.context },
    settings_context: 'secret source text',
    chapter_brief_input: { episodeId: 'b' },
  };
  return { context: result.context, artifacts };
}
it.each([false, true])(
  'one-shot input report uses exact native payload and committed evidence (failure=%s)',
  async (failure) => {
    const { context, artifacts } = fixture();
    let actualInput: unknown;
    const ports = {
      readNativeReadContext: async () => ({ status: 'qualified', context }),
      createNativeChapterSourceValidator: async () => ({
        sourceRevisions: { project: 'v1' },
        validateSource: async () => undefined,
        bindOperation: () => undefined,
      }),
      readNativeOperation: async () => undefined,
      runNativeOperationOneShot: vi.fn(async (input) => {
        actualInput = input;
        const report = compileReportSchema.parse(artifacts.compile_report);
        expect(report.read_context?.inputs[0].status).toBe('prepared-delivery-unverified');
        if (failure) throw new Error('native failed');
        return {
          content: 'answer',
          modelRef: { keyId: 'key', modelId: 'model' },
          nativeEntryId: '42',
          replayed: false,
          operation: input.operation,
        };
      }),
    } as unknown as NativeDialoguePorts;
    const operation = createNativeChapterOperation({
      ports,
      projectPath: '/owned',
      parentSessionId: 'parent',
      artifacts,
      resuming: false,
      control: {
        original: { projectPath: '/owned', sessionId: 'parent', originalRequestId: 'original' },
        readContext: context,
        abort: new AbortController().signal,
        basis: {
          version: 1,
          project: {},
          style: { state: 'absent' },
          world: { state: 'absent' },
          priorChapters: [],
        },
      },
    });
    const run = runWithChainNodeScope(
      {
        projectPath: '/owned',
        parentSessionId: 'parent',
        chainNodeId: 'draft',
        chainRunId: 'run',
        nativeExecution: { runId: operation.executionKey, nodeId: 'draft', attempt: 1 },
      },
      false,
      () =>
        operation.generate(
          [{ id: 'u', role: 'user', content: 'actual user input', createdAt: 0 }],
          'actual system',
          [],
          new AbortController().signal,
          { taskType: 'writer-draft', maxTokens: 512 },
        ),
    );
    if (failure) await expect(run).rejects.toThrow('native failed');
    else await run;
    const report = compileReportSchema.parse(artifacts.compile_report).read_context!;
    const entry = report.inputs[0];
    const sent = actualInput as { systemPrompt: string; userContent: unknown; history: unknown };
    expect(entry.input_sha256).toBe(
      hash({
        systemPrompt: sent.systemPrompt,
        userContent: sent.userContent,
        history: sent.history,
      }),
    );
    expect(entry).toMatchObject({
      run_id: 'run',
      node_id: 'draft',
      output_reserve: 512,
      status: failure ? 'prepared-delivery-unverified' : 'native-answer-committed',
    });
    expect(entry.native_entry_id).toBe(failure ? undefined : '42');
    expect(
      report.prepared_sources.find((s) => s.artifact === 'world_state_snapshot'),
    ).toMatchObject({ state: 'omitted', reason: 'story-time-unknown' });
    expect(JSON.stringify(report)).not.toContain('secret source text');
    expect(JSON.stringify(report)).not.toContain('actual user input');
  },
);
it('child manifest links actual native conversation and does not promote a prepared or failed call', () => {
  const { context, artifacts } = fixture();
  const report = createReadContextReport(artifacts, context)!;
  const child = {
    projectPath: '/owned',
    parentSessionId: 'parent',
    childSessionId: 'child',
    requestId: 'request',
    role: 'writer',
    systemPrompt: 'system',
    taskPrompt: 'task',
    tools: [],
    permissionMode: 'readonly',
    abort: new AbortController().signal,
  } satisfies PiNativeChildInput;
  const finish = report.beginChild(child);
  let entry = (artifacts.compile_report as CompileReport).read_context!.inputs[0];
  expect(entry.status).toBe('prepared-delivery-unverified');
  finish({ status: 'error', error: 'native unknown' });
  expect(entry.status).toBe('prepared-delivery-unverified');
  finish({ status: 'completed', content: 'done', nativeConversationId: '7', committedRounds: 3 });
  entry = compileReportSchema.parse(artifacts.compile_report).read_context!.inputs[0];
  expect(entry).toMatchObject({
    status: 'native-child-completed',
    native_conversation_id: '7',
    committed_rounds: 3,
    native_request_id: 'request',
  });
  expect(entry.reason).toContain('subsequent-model-recipes');
});
it('cold checkpoint keeps cancellation available but requalifies saved context before reuse', async () => {
  const { context, artifacts } = fixture();
  artifacts.native_chapter_operation = {
    source: 'chapter-chain',
    invocationKey: 'chapter:parent',
    attempt: 1,
    local: true,
    operation: { projectPath: '/owned', sessionId: 'parent', originalRequestId: 'original' },
  };
  const cancel = vi.fn();
  const ports = {
    readNativeOperation: async () => undefined,
    cancelNativeOperation: cancel,
    readNativeReadContext: async () => ({
      status: 'unavailable',
      reason: 'source-witness-changed',
    }),
  } as unknown as NativeDialoguePorts;
  const op = createNativeChapterOperation({
    ports,
    projectPath: '/owned',
    parentSessionId: 'parent',
    artifacts,
    resuming: true,
  });
  await expect(op.checkpointOperation()).rejects.toThrow('checkpoint-scope-changed');
  await op.cancel('author cancelled');
  expect(cancel).toHaveBeenCalledOnce();
  expect(context).toBeDefined();
});

it('actual workflow child dispatch links the initial payload and completed native conversation', async () => {
  const [
    { mkdtempSync },
    { tmpdir },
    { default: path },
    { createWorkflowRuntime },
    { closeAllDbs },
    { scriptedNativePorts },
  ] = await Promise.all([
    import('node:fs'),
    import('node:os'),
    import('node:path'),
    import('../src/runtime/workflow'),
    import('../src/agent/persistence'),
    import('./scriptedNativeFixtures'),
  ]);
  const projectPath = mkdtempSync(path.join(tmpdir(), 'read-report-child-'));
  const { context, artifacts } = fixture();
  let actual: PiNativeChildInput | undefined;
  const ports = {
    ...scriptedNativePorts(vi.fn()),
    readNativeWorkbenchPolicy: vi.fn(async () => 'readonly' as const),
    runNativeChild: vi.fn(async (input: PiNativeChildInput) => {
      actual = input;
      input.onEvent?.({
        kind: 'assistant',
        messageId: 'answer',
        nativeEntryId: '42',
        text: 'done',
        toolCalls: [],
      });
      return {
        status: 'completed' as const,
        content: 'done',
        nativeConversationId: '7',
        committedRounds: 1,
      };
    }),
  };
  const runtime = createWorkflowRuntime({ nativeDialogue: ports });
  const parent = runtime.createSession({ projectPath, agentName: 'writer', mode: 'auto' });
  const operation = createNativeChapterOperation({
    ports,
    projectPath,
    parentSessionId: parent.id,
    artifacts,
    resuming: false,
    control: { readContext: context },
  });
  try {
    const result = await runWithNativeChapterOperation(operation, () =>
      runtime.runAgentWithExplicitSystem(
        parent.id,
        'retrieval-agent',
        { chapterTask: 'target', researchBrief: '{}', ammo: '' },
        { allowedTools: [], maxRounds: 1 },
      ),
    );
    expect(result.content).toBe('done');
    expect(actual).toBeDefined();
    const entry = compileReportSchema.parse(artifacts.compile_report).read_context!.inputs[0];
    expect(entry).toMatchObject({
      status: 'native-child-completed',
      native_conversation_id: '7',
      native_request_id: actual!.requestId,
    });
    expect(entry.input_sha256).toBe(
      hash({
        systemPrompt: actual!.systemPrompt,
        taskPrompt: actual!.taskPrompt,
        tools: actual!.tools,
        contextContinuation: actual!.contextContinuation,
      }),
    );
  } finally {
    closeAllDbs();
  }
});
