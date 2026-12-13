import { describe, expect, it } from 'vitest';
import { askAuthorTool } from '../src/tool/ask-author';
import { workbenchRequestExecutionTool } from '../src/tool/workbench';
import { presentResultTool } from '../src/tool/present-result';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import type { NativeDialoguePorts, PiNativeTurnEvent } from '@closure/shared-contracts';
import type { SessionMessage } from '../src/types';

describe('Wave U2-B agent fixes: P1-1 schema exposure & present_result summary preservation', () => {
  it('exposes selection.hBoundary and selection.pov enum values in ask_author JSON schema and tool descriptions', () => {
    const schema = toolInputJsonSchema(askAuthorTool.parameters) as {
      properties?: {
        readContextChoices?: {
          description?: string;
          items?: {
            properties?: {
              episodeId?: { type?: string };
              selection?: {
                properties?: {
                  hBoundary?: { enum?: string[] };
                  pov?: { enum?: string[] };
                };
              };
            };
          };
        };
      };
    };

    const choicesProp = schema.properties?.readContextChoices;
    expect(choicesProp?.description).toContain('target-chapter');
    expect(choicesProp?.description).toContain('whole-book-author-plan');
    expect(choicesProp?.items?.properties?.selection?.properties?.hBoundary?.enum).toEqual([
      'target-chapter',
      'whole-book-author-plan',
    ]);
    expect(choicesProp?.items?.properties?.selection?.properties?.pov?.enum).toEqual([
      'author',
      'reader',
      'character',
    ]);
    expect(askAuthorTool.description).toContain('target-chapter');
    expect(askAuthorTool.description).toContain('whole-book-author-plan');
    expect(workbenchRequestExecutionTool.description).toContain('target-chapter');
    expect(workbenchRequestExecutionTool.description).toContain('whole-book-author-plan');
  });

  it('returns actionable hBoundary enum guidance when ask_author receives malformed readContextChoices', async () => {
    const result = await askAuthorTool.execute(
      {
        question: '确认范围',
        readContextChoices: [
          {
            episodeId: 'ep-1',
            selection: { version: 1, hBoundary: 'invalid-boundary', pov: 'author' },
          },
        ],
      } as never,
      {
        sessionId: 's-1',
        projectPath: '/tmp/proj',
        abort: new AbortController().signal,
      },
    );
    expect(result.output).toContain('target-chapter');
    expect(result.output).toContain('whole-book-author-plan');
  });

  it('includes trimmed summary in present_result metadata', async () => {
    const res = await presentResultTool.execute(
      { awaiting_intent_confirmation: true, summary: '  已进入执行态并等待确认  ' },
      { sessionId: 's-1', projectPath: '/tmp/proj', abort: new AbortController().signal },
    );
    expect(res.terminal).toBe(true);
    expect(res.metadata).toEqual({
      presentResult: {
        awaitingIntentConfirmation: true,
        summary: '已进入执行态并等待确认',
      },
    });
  });

  it('surfaces non-empty present_result summary as visible assistant text when assistant content is empty (and skips errored calls)', async () => {
    const makePorts = (isError: boolean): NativeDialoguePorts => ({
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: async (input) => {
        const callId = 'tc-present-1';
        const summary = '已核对第 1 集细纲，等待作者确认后开始落盘。';
        const events: PiNativeTurnEvent[] = [
          {
            kind: 'assistant',
            messageId: 'pi@10',
            nativeEntryId: '10',
            text: '',
            toolCalls: [
              {
                id: callId,
                name: 'present_result',
                arguments: JSON.stringify({ awaiting_intent_confirmation: true, summary }),
              },
            ],
            modelRef: { keyId: 'owned', modelId: 'bounded' },
            modelIdentity: { requestedModelId: 'bounded', reportedModelIds: ['bounded-v1'] },
            stopReason: 'toolUse',
          },
          {
            kind: 'tool',
            messageId: 'pi@10',
            nativeEntryId: '11',
            callId,
            toolName: 'present_result',
            output: isError ? 'Error: rejected' : `已呈现（等用户确认意图）：${summary}`,
            isError,
            metadata: isError
              ? undefined
              : { presentResult: { awaitingIntentConfirmation: true, summary } },
          },
        ];
        for (const ev of events) input.onEvent(ev);
        return { status: 'completed', content: '' };
      },
      runNativeChild: async () => ({ status: 'completed', content: '' }),
      cancelNativeRun: async () => undefined,
      compactNativeSession: async () => ({ status: 'not-needed' }),
      resolveNativeModel: async () => ({
        ok: true,
        modelRef: { keyId: 'owned', modelId: 'bounded' },
      }),
      supportsExternalModel: async () => true,
      resolveExternalTurnMode: async () => 'acp',
    });

    const runScenario = async (isError: boolean) => {
      const runtime = createWorkflowRuntime({
        nativeDialogue: makePorts(isError),
        generate: async () => {
          throw new Error('unused');
        },
      });
      const session = runtime.createSession({
        agentName: 'leader',
        projectPath: '/tmp/u2b-present-result',
        mode: 'execution',
      });
      const streamedAssistant: Array<{
        id: string;
        content: string;
        nativeEntryId?: string;
        generatedBy?: SessionMessage['generatedBy'];
      }> = [];
      await runtime.streamMessage({
        sessionId: session.id,
        content: '请汇报状态',
        abortSignal: new AbortController().signal,
        sendEvent: (ev) => {
          if (ev.type === 'assistant') {
            const data = ev.data as {
              id: string;
              content: string;
              nativeEntryId?: string;
              generatedBy?: SessionMessage['generatedBy'];
            };
            streamedAssistant.push({
              id: data.id,
              content: data.content,
              nativeEntryId: data.nativeEntryId,
              generatedBy: data.generatedBy,
            });
          }
        },
      });
      const messages = runtime.getSession(session.id)?.messages ?? [];
      return {
        streamedAssistant,
        assistantMessages: messages.filter((m: SessionMessage) => m.role === 'assistant'),
      };
    };

    const okRun = await runScenario(false);
    expect(okRun.assistantMessages[0]?.content).toBe('已核对第 1 集细纲，等待作者确认后开始落盘。');
    expect(okRun.streamedAssistant.at(-1)).toMatchObject({
      content: '已核对第 1 集细纲，等待作者确认后开始落盘。',
      nativeEntryId: '10',
      generatedBy: {
        keyId: 'owned',
        modelId: 'bounded',
        reportedModelIds: ['bounded-v1'],
      },
    });

    const errRun = await runScenario(true);
    expect(errRun.assistantMessages[0]?.content).toBe('');
    expect(errRun.streamedAssistant.at(-1)?.content).toBe('');
  });
});
