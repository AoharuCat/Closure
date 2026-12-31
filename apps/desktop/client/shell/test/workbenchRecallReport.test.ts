import { expect, it, vi } from 'vitest';
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (ref: import('@closure/shared-contracts').ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'https://durable-chapter.invalid/v1',
    apiKey: 'fixture',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('unexpected provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected provider');
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', async () => {
  const { createSyntheticTextModelConfig } = await import('./piDurable/preWriteReadyFixture');
  return {
    readModelConfigFromDisk: () =>
      createSyntheticTextModelConfig('durable-chapter-fixture', 'bounded-chapter'),
  };
});
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  projectDocumentSchema,
  type NativeDialoguePorts,
  type PiNativeOperationRoleConfig,
} from '@closure/shared-contracts';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { closeDb as closeAgentPersistence } from '../../../agent/src/agent/persistence';
import { messagesForScript } from './durableGatewayNativeWorkflowFixture';
import { finiteWriterPrelude } from '../../../agent/test/finiteChapterWorkflowFixture';
import type { GenerateFn } from '../../../agent/src/nodes/llm-node';
import { createWorkflowRuntime } from '@closure/desktop-agent';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createNativeChapterSourceValidator } from '../main/runtime/nativeChapterSourceReceipt';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readWorkbenchRecallSnapshot } from '../main/runtime/piDurable/workbenchRecallRead';
import { writeChapterTool } from '../../../agent/src/tool/write-chapter';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { _setAuthorProfilePathForTest } from '../../../agent/src/runtime/workflow';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  buildPreWriteReadyWritingRules,
  withPreWriteReadyProtagonist,
} from './piDurable/preWriteReadyFixture';

/** Real native host/runtime/source validator; only the physical responder is scripted. */
async function openWorkflow(projectPath: string, generate: GenerateFn) {
  const ref = { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' };
  setTaskSlotResolver(() => ref);
  _setAuthorProfilePathForTest(path.join(projectPath, '.closure/fixture-author.md'));
  const gatewayDispatches: Array<{ signalAbortedAtDispatch: boolean }> = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      gatewayDispatches.push({ signalAbortedAtDispatch: call.signal?.aborted === true });
      await currentNativePreparationContext()?.assertCurrent();
      const projected = messagesForScript(call.payload.request.messages);
      const system = projected
        .filter((message) => message.role === 'system')
        .map((message) => message.content)
        .join('\n');
      const messages = projected.filter((message) => message.role !== 'system');
      const result =
        finiteWriterPrelude(messages, system) ??
        (await generate(messages, system, [], call.signal ?? new AbortController().signal));
      const finishReason = result.finishReason ?? 'stop';
      if (
        finishReason !== 'stop' &&
        finishReason !== 'tool_use' &&
        finishReason !== 'length' &&
        finishReason !== 'content_filter' &&
        finishReason !== 'other'
      )
        throw new Error('unsupported scripted finish reason');
      return {
        model: ref.modelId,
        text: result.content,
        finishReason,
        ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}),
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'recall-owned-report-model-seam',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  const resolutions: Array<{
    sessionId: string;
    requestId?: string;
    status: string;
    reason?: string;
  }> = [];
  const ports: NativeDialoguePorts = {
    ...host.ports,
    readNativeReadContext: async (input) => {
      const result = await host.ports.readNativeReadContext!(input);
      resolutions.push({
        sessionId: input.sessionId,
        requestId: 'originalRequestId' in input ? input.originalRequestId : undefined,
        status: result.status,
        ...(result.status === 'unavailable' ? { reason: result.reason } : {}),
      });
      return result;
    },
    createNativeChapterSourceValidator: async (input) =>
      createNativeChapterSourceValidator({
        ...input,
        readOriginalSourceRevisions: (request) =>
          host.ports.readNativeOperationSourceRevisions!(request),
        readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
      }),
  };
  const runtime = createWorkflowRuntime({
    nativeDialogue: ports,
    generate: async () => {
      throw new Error('second model executor forbidden');
    },
  });
  return { host, runtime, gatewayDispatches, resolutions, close: () => host.close() };
}

it('associates a displayed final reply with its real owned write_chapter input/report rather than the internal answer id', async () => {
  const projectPath = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'recall-owned-report-')));
  allowPath(projectPath);
  mkdirSync(path.join(projectPath, 'chapters'));
  mkdirSync(path.join(projectPath, 'settings'));
  writeFileSync(
    path.join(projectPath, 'settings/writing-rules.json'),
    JSON.stringify(
      buildPreWriteReadyWritingRules({ rules: [{ id: 'rule-1', text: '保持简洁。' }] }),
    ),
  );
  const document = {
    ...createEmptyProjectDocument('Owned recall report'),
    creative_brief: {
      genre: 'urban',
      rawRequirement: 'An ordinary traveler verifies a ticket.',
      creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
    },
    world_setting: { premise: 'An ordinary station' },
    outline_v2: {
      central_conflict: '旅人必须核验车票真相',
      main_goal: '揭开车站秘密',
      outline_mode: 'skeleton',
      phases: [{ id: 'p1', title: '第一卷', goal: '核验车票' }],
      acts: [{ id: 'act-1', title: '第一幕', summary: '车站核验车票' }],
    },
    asset_cards: [
      withPreWriteReadyProtagonist({
        id: 'traveler',
        type: 'character',
        name: 'Traveler',
        tier: 'core',
        summary: 'An ordinary traveler',
        narrative: { storyFunction: 'protagonist' },
        desireAndBottomline: { coreDesire: 'verify a ticket' },
        personality: { coreTraits: ['careful'] },
      }),
    ],
    scene_graph: {
      nodes: [
        { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
      ],
      edges: [],
      lines: [],
    },
    promise_registry: { promises: [], beats: [], version: 0 },
    episode_outlines: [
      { id: 'ep1', index: 0, title: 'Station', summary: '旅人在普通车站核验车票。' },
    ],
    novel: {
      chapters: [
        {
          id: 'chapter-1',
          title: 'Station',
          sort_order: 0,
          sections: [{ id: 'section-1', sort_order: 0, content_file: 'chapters/chapter-1.md' }],
        },
      ],
    },
  };
  document.meta.id = 'owned-recall-report-work';
  saveProject(projectPath, projectDocumentSchema.parse(document));
  ensureProject({
    name: 'Owned recall report',
    type: 'novel',
    localFingerprint: path.resolve(projectPath),
    path: path.resolve(projectPath),
  });
  writeFileSync(
    path.join(projectPath, 'chapters/chapter-1.md'),
    'The traveler arrives at the ordinary station.',
  );
  mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
  writeFileSync(
    path.join(projectPath, 'settings/writing-rules.json'),
    JSON.stringify(buildPreWriteReadyWritingRules({ rules: [] })),
  );
  writeFileSync(
    path.join(projectPath, PRE_WRITE_STYLE_MARKDOWN_PATH),
    PRE_WRITE_READY_STYLE_MARKDOWN,
  );
  const choices = [
    {
      episodeId: 'ep1',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'author' as const,
      },
    },
  ];
  const questionParams = {
    question: 'Use the displayed chapter reading scope?',
    readContextChoices: choices,
  };
  const fixture = await openWorkflow(projectPath, async (messages, system) => {
    if (system.includes('Owned recall parent')) {
      const results = messages.flatMap((message) => message.toolResults ?? []);
      if (!results.some((result) => result.toolName === 'ask_author'))
        return {
          finishReason: 'tool_use',
          content: '',
          toolCalls: [
            { id: 'ask-scope', name: 'ask_author', arguments: JSON.stringify(questionParams) },
          ],
        };
      if (!results.some((result) => result.toolName === 'write_chapter'))
        return {
          finishReason: 'tool_use',
          content: '',
          toolCalls: [
            {
              id: 'write-one',
              name: 'write_chapter',
              arguments: JSON.stringify({
                episodeId: 'ep1',
                chapterBrief: { goal: 'Verify the ticket', tone: 'plain' },
              }),
            },
          ],
        };
      return { finishReason: 'stop', content: 'The owned chapter input is ready for review.' };
    }
    if (system.includes('你是导演'))
      return {
        finishReason: 'stop',
        content: JSON.stringify({ infoRelease: [], emotion: { points: [] }, atomicEdits: null }),
      };
    if (system.includes('\u8def\u7531\u5224\u51b3'))
      return {
        finishReason: 'stop',
        content: JSON.stringify({
          decision: 'accept_as_truth',
          reason: 'The bounded draft matches the brief',
        }),
      };
    const promptText = messages
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .join('\n');
    if (
      system.includes('VERIFICATION_VERDICT_READY') ||
      promptText.includes('VERIFICATION_VERDICT_READY') ||
      promptText.includes('entities_checked')
    ) {
      return {
        finishReason: 'stop',
        content:
          JSON.stringify({
            checklist: {
              entities_checked: true,
              sources_grounded: true,
              gaps_cleared: true,
              contradictions_zero: true,
            },
            pass: true,
            gaps: [],
            suggestions: [],
            archive_issues: [],
          }) + '\n<VERIFICATION_VERDICT_READY>',
      };
    }
    if (
      system.includes('CAST_DECLARATION_READY') ||
      promptText.includes('CAST_DECLARATION_READY') ||
      promptText.includes('出场申报')
    ) {
      return {
        finishReason: 'stop',
        content:
          JSON.stringify({
            synopsis: 'The traveler verifies the ticket at the ordinary station.',
            present: [],
            mentioned: [],
          }) + '\n<CAST_DECLARATION_READY>',
      };
    }
    if (
      system.includes('RESEARCH_BRIEF_READY') ||
      promptText.includes('RESEARCH_BRIEF_READY') ||
      promptText.includes('execution_plan')
    ) {
      return {
        finishReason: 'stop',
        content:
          JSON.stringify({
            plan: 'Verify the traveler ticket at the station.',
            entries: [],
            issues: [],
            execution_plan: [],
            deviations: [],
          }) + '\n<RESEARCH_BRIEF_READY>',
      };
    }
    if (system.includes('\u6545\u4e8b\u5199\u4f5c\u8005')) {
      return {
        finishReason: 'stop',
        content: JSON.stringify({
          title: 'Station',
          text: 'The traveler verifies the ticket at the ordinary station.',
          wordCount: 12,
          chapterId: 'ep1',
        }),
      };
    }
    return {
      finishReason: 'stop',
      content: JSON.stringify({
        verdict: 'pass',
        summary: 'The brief is ready',
        findings: [],
        storyTime: 0,
        title: 'Station',
        patches: [],
      }),
    };
  });
  try {
    const session = fixture.runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'readonly',
    });
    const operation = {
      projectPath,
      sessionId: session.id,
      originalRequestId: 'owned-report-original',
    };
    const candidates = fixture.runtime.captureChapterRoleToolCandidates('readonly');
    const roles: Record<string, PiNativeOperationRoleConfig> = {};
    for (const slot of [
      'dispatch',
      'plan-review',
      'writer-draft',
      'writer-selfcheck',
      'review-judge',
      'multi-review',
      'revision-guard',
      'route-judge',
      'extraction',
    ] as const)
      roles[slot] = {
        slot,
        toolCandidates: candidates[slot] ?? [],
        permissionMode: 'readonly',
        maxRounds: 30,
      };
    roles.director = {
      slot: 'dispatch',
      toolCandidates: candidates.director,
      permissionMode: 'readonly',
      maxRounds: 30,
    };
    roles['chain-mutation'] = {
      slot: 'writer-draft',
      toolCandidates: [],
      permissionMode: 'readonly',
      maxRounds: 1,
    };
    const abort = new AbortController().signal;
    const tools = [
      { id: 'ask_author', description: 'Choose read scope', parametersJson: { type: 'object' } },
      {
        id: 'write_chapter',
        description: 'Actual chapter tool',
        parametersJson: { type: 'object' },
      },
    ];
    let chapterOutput = '';
    const result = await fixture.host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: session.id,
        requestId: operation.originalRequestId,
        modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
        systemPrompt: 'Owned recall parent',
        userContent: 'Prepare the bounded chapter brief.',
        operationCapture: captureNativeOperation(
          { projectPath, roles, runPlan: { planId: 'owned-report' } },
          () => ({ ceilingTokens: 1000000 }),
        ),
        permissionMode: 'readonly',
        maxRounds: 4,
        abort,
        onEvent: () => undefined,
        tools,
      },
      async (call) => {
        const occurrence = {
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        };
        if (call.toolName === 'ask_author') {
          const question = await fixture.host.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence: occurrence,
            params: call.args,
            questionId: 'read-context:report',
            choices,
          });
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: question.candidates[0].headline,
          };
          await fixture.host.ports.answerNativeReadContextQuestion!({
            projectPath,
            sessionId: session.id,
            ref: question.ref,
            answer,
          });
          return { output: 'Scope chosen', metadata: { authorAnswer: answer } };
        }
        const output = await writeChapterTool.execute(
          { episodeId: 'ep1', chapterBrief: { goal: 'Verify the ticket', tone: 'plain' } },
          {
            projectPath,
            sessionId: session.id,
            skillExecutor: fixture.runtime,
            abort,
            nativeTurnReference: {
              sessionId: session.id,
              originalRequestId: operation.originalRequestId,
              toolOccurrence: occurrence,
            },
          },
        );
        chapterOutput = output.output;
        return { output: output.output, metadata: output.metadata };
      },
    );
    expect(chapterOutput, JSON.stringify(fixture.resolutions)).toContain('status: completed');
    expect(fixture.gatewayDispatches.length).toBeGreaterThan(2);
    expect(readFileSync(path.join(projectPath, 'chapters/chapter-1.md'), 'utf8')).toBe(
      'The traveler arrives at the ordinary station.',
    );
    expect(result.status, JSON.stringify(result)).toBe('completed');
    if (result.status !== 'completed') return;
    const view = readWorkbenchRecallSnapshot({
      projectPath,
      sessionId: session.id,
      entryId: result.answerEntryId,
    });
    expect(view, JSON.stringify(view)).toMatchObject({
      status: 'ok',
      sentCount: 0,
      delivery: 'unknown',
    });
    if (view.status !== 'ok') return;
    expect(view.reports, JSON.stringify(view)).toHaveLength(1);
    expect(view.reports[0].association).toBe('owned-write-chapter-input');
    expect(
      view.reports[0].report.read_context?.inputs.some(
        (input) =>
          input.status === 'native-answer-committed' || input.status === 'native-child-completed',
      ),
      JSON.stringify(view.reports[0].report.read_context),
    ).toBe(true);
    expect(
      view.reports[0].report.read_context?.inputs.every(
        (input) => input.native_entry_id !== result.answerEntryId,
      ),
    ).toBe(true);
  } finally {
    try {
      await fixture.close();
    } finally {
      setTaskSlotResolver(undefined);
      _setAuthorProfilePathForTest(null);
      closeAgentPersistence(projectPath);
      closeDb();
    }
  }
}, 60000);
