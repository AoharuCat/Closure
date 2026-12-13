import { describe, expect, it, vi } from 'vitest';
import { SkillRegistry } from '../src/skill/runtime/registry';
import {
  createWorkflowExecutor,
  type WorkflowExecutionContext,
} from '../src/skill/runtime/workflowExecutor';
import {
  createSkillRunState,
  restoreSkillRunState,
  serializeSkillRunState,
  type SerializedSkillRunState,
} from '../src/runtime/skillRunState';

const original = {
  sessionId: 'actual-native-parent',
  originalRequestId: 'original-paid-author-request',
  toolOccurrence: {
    kind: 'live-tool' as const,
    sourceMessageId: 'pi@123',
    callId: 'actual-instruction-call',
    callIndex: 0,
    toolName: 'execute_prompt',
  },
};
function registry() {
  const result = new SkillRegistry();
  result.register({
    name: 'paid-manifest',
    description: 'paid workflow',
    format: 'manifest',
    location: 'fixture-only',
    entryPath: 'fixture-only/skill.json',
    prompt: 'instructions',
    workflowMode: 'workflow',
    assets: { references: [], scripts: [] },
    workflow: {
      steps: [
        { id: 'draft', type: 'prompt', content: 'write' },
        { id: 'verify', type: 'prompt', content: 'verify' },
      ],
    },
  });
  return result;
}
function context(saved?: SerializedSkillRunState): WorkflowExecutionContext {
  return {
    sessionId: 'business-parent',
    nativeTurnReference: original,
    skillContext: {
      runtime: { sessionId: 'business-parent', runStatus: 'running' },
      summary: '',
      artifacts: [],
      references: [],
      resolvedReferences: [],
      referenceCache: new Map(),
      skillRunState: restoreSkillRunState(saved),
    },
  };
}

describe('paid skill original native checkpoint control', () => {
  it('persists original before first paid preparation, then cold-skips completed steps under that same original', async () => {
    let saved: SerializedSkillRunState | undefined;
    const seen: WorkflowExecutionContext[] = [];
    const executor = createWorkflowExecutor({
      registry: registry(),
      executeTool: async () => '',
      requestConfirmation: vi.fn(),
      persistRunState: (_ctx, state) => {
        saved = serializeSkillRunState(state);
      },
      executePrompt: async (_prompt, _skill, ctx) => {
        expect(saved?.nativeTurnReference).toEqual(original);
        seen.push(ctx);
        if (ctx.instructionId === 'verify') throw new Error('interrupted before verified result');
        return 'draft completed';
      },
    });
    await expect(executor.executeSkill('paid-manifest', context())).rejects.toThrow('interrupted');
    expect(saved).toMatchObject({
      currentNodeId: 'verify',
      completedNodeIds: ['draft'],
      nativeTurnReference: original,
    });
    const coldCalls = vi.fn(async (_prompt, _skill, ctx: WorkflowExecutionContext) => {
      expect(ctx.nativeTurnReference).toEqual(original);
      expect(ctx.instructionId).toBe('verify');
      return 'verified';
    });
    const cold = createWorkflowExecutor({
      registry: registry(),
      executeTool: async () => '',
      requestConfirmation: vi.fn(),
      executePrompt: coldCalls,
    });
    const resumed = context(JSON.parse(JSON.stringify(saved)));
    resumed.nativeTurnReference = {
      sessionId: 'new-native-parent',
      originalRequestId: 'new-author-turn',
    };
    await cold.executeSkill('paid-manifest', resumed);
    expect(coldCalls).toHaveBeenCalledOnce();
    expect(seen.map((ctx) => ctx.instructionId)).toEqual(['draft', 'verify']);
  });

  it('a current checkpoint missing its original cannot borrow the newly supplied author reference', async () => {
    const saved = serializeSkillRunState(
      createSkillRunState({
        skill: 'paid-manifest',
        currentNodeId: 'verify',
        completedNodeIds: ['draft'],
      }),
    );
    const model = vi.fn();
    const executor = createWorkflowExecutor({
      registry: registry(),
      executeTool: async () => '',
      requestConfirmation: vi.fn(),
      executePrompt: async (_prompt, _skill, ctx) => {
        if (!ctx.nativeTurnReference?.originalRequestId) throw new Error('original-unavailable');
        model();
        return 'wrong';
      },
    });
    await expect(executor.executeSkill('paid-manifest', context(saved))).rejects.toThrow(
      'original-unavailable',
    );
    expect(model).not.toHaveBeenCalled();
  });

  it('failed checkpoint persistence refuses before paid child preparation', async () => {
    const paid = vi.fn(async () => 'unreachable');
    const executor = createWorkflowExecutor({
      registry: registry(),
      executeTool: async () => '',
      requestConfirmation: vi.fn(),
      executePrompt: paid,
      persistRunState: () => {
        throw new Error('checkpoint-save-failed');
      },
    });
    await expect(executor.executeSkill('paid-manifest', context())).rejects.toThrow(
      'checkpoint-save-failed',
    );
    expect(paid).not.toHaveBeenCalled();
  });

  it('keeps the exact occurrence independent of producer and serialized locator mutations', () => {
    const supplied = structuredClone(original);
    const state = createSkillRunState({ skill: 'paid-manifest', nativeTurnReference: supplied });
    supplied.toolOccurrence.callId = 'caller-mutated';
    expect(state.nativeTurnReference).toEqual(original);
    expect(Object.isFrozen(state.nativeTurnReference?.toolOccurrence)).toBe(true);
    const serialized = serializeSkillRunState(state)!;
    expect(serialized.nativeTurnReference).toEqual(original);
    const restored = restoreSkillRunState(JSON.parse(JSON.stringify(serialized)))!;
    Object.assign(serialized.nativeTurnReference!.toolOccurrence!, {
      callId: 'serialized-mutated',
    });
    expect(state.nativeTurnReference).toEqual(original);
    expect(restored.nativeTurnReference).toEqual(original);
  });
});
