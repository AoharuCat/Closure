import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { NativeDialoguePorts } from '@closure/shared-contracts';
import type { WorkflowRuntime } from '../src/runtime/workflow';
import type { NativeTurnReference } from '../src/types';

/** Agent integration boundary: enter the real tool gateway before the instruction.
 * The native host is a finite port double, not a grant fabricated from a session ID.
 */
export async function executeSkillFromLiveTurn(
  runtime: WorkflowRuntime,
  ports: NativeDialoguePorts,
  sessionId: string,
  skillName: string,
  input: string,
) {
  const { registry } = await import('../src/tool/registry');
  const toolId = 'fixture_execute_skill';
  let outcome: Awaited<ReturnType<WorkflowRuntime['executeSkill']>> | undefined;
  let failure: unknown;
  let original: NativeTurnReference | undefined;
  registry.register({
    id: toolId,
    description: 'Invoke the isolated workflow skill from its live native tool callback',
    parameters: z.object({}),
    execute: async (_args, context) => {
      if (context.sessionId !== sessionId || !context.nativeTurnReference?.toolOccurrence)
        throw new Error('fixture-skill:live-source-required');
      original = context.nativeTurnReference;
      try {
        outcome = await runtime.executeSkill(skillName, {
          sessionId,
          input,
          nativeTurnReference: original,
        });
      } catch (error) {
        failure = error;
      }
      return {
        title: toolId,
        output:
          failure instanceof Error ? `Error: ${failure.message}` : 'workflow instruction completed',
      };
    },
  });
  const previousTurn = ports.runNativeTurn;
  const previousSupports = ports.supportsNativeModel;
  let parentProbe = true;
  ports.supportsNativeModel = async (ref) => {
    if (parentProbe) {
      parentProbe = false;
      return true;
    }
    return previousSupports ? previousSupports(ref) : false;
  };
  ports.runNativeTurn = async (turn, execute) => {
    if (
      turn.sessionId !== sessionId ||
      turn.abort.aborted ||
      !turn.tools.some((tool) => tool.id === toolId)
    )
      throw new Error('fixture-skill:parent-unavailable');
    const messageId = randomUUID();
    const callId = randomUUID();
    turn.onEvent({
      kind: 'assistant',
      messageId,
      nativeEntryId: messageId,
      text: '',
      toolCalls: [{ id: callId, name: toolId, arguments: '{}' }],
    });
    const result = await execute({
      sourceMessageId: messageId,
      callId,
      callIndex: 0,
      toolName: toolId,
      args: {},
    });
    if (
      original?.originalRequestId !== turn.requestId ||
      original.toolOccurrence?.sourceMessageId !== messageId ||
      original.toolOccurrence.callId !== callId
    )
      throw new Error('fixture-skill:origin-mismatch');
    const toolEntry = randomUUID();
    turn.onEvent({
      kind: 'tool',
      messageId: toolEntry,
      nativeEntryId: toolEntry,
      callId,
      toolName: toolId,
      output: result.output,
      isError: result.isError === true,
    });
    return { status: 'completed', answerEntryId: messageId, content: '' };
  };
  try {
    await runtime.sendMessage({
      sessionId,
      content: `Run the ${skillName} instruction`,
      abortSignal: new AbortController().signal,
    });
    if (failure) throw failure;
    if (!outcome) throw new Error('fixture-skill:instruction-not-executed');
    return outcome;
  } finally {
    ports.runNativeTurn = previousTurn;
    ports.supportsNativeModel = previousSupports;
  }
}
