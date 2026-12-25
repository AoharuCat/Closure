import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('agent session mode API', () => {
  beforeEach(() => {
    (window as any).closureDesktop = {
      agent: {
        createAgentSession: vi.fn(async (input) => ({
          id: 's1',
          agentName: input.agentName,
          projectPath: input.projectPath,
          status: 'idle',
          messages: [],
        })),
      },
    };
    vi.resetModules();
  });

  it('creates sessions in workbench discussion mode separately from agentName', async () => {
    const { createAgentSession } = await import('../src/shared/api/agent');
    // CR-009 / workbench v2: legacy permission mode argument is normalized to 'discussion';
    // behaviorMode defaults to 'normal' when omitted.
    await createAgentSession('I:/project', 'readonly');

    expect((window as any).closureDesktop.agent.createAgentSession).toHaveBeenCalledWith({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'discussion',
      // Story 3.1: behaviorMode defaults to 'normal' when omitted.
      behaviorMode: 'normal',
      participationGear: undefined,
    });
  });

  it('preserves explicit discussion and suggest modes without escalating to execution', async () => {
    const { createAgentSession } = await import('../src/shared/api/agent');
    await createAgentSession('I:/project', 'discussion');
    await createAgentSession('I:/project', 'suggest');

    const calls = (window as any).closureDesktop.agent.createAgentSession.mock.calls;
    expect(calls[0]![0]).toEqual({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'discussion',
      behaviorMode: 'normal',
      participationGear: undefined,
    });
    expect(calls[1]![0]).toEqual({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'suggest',
      behaviorMode: 'normal',
      participationGear: undefined,
    });
  });

  it('sends explicit execution mode and omits mode when undefined or auto so backend applies project default', async () => {
    const { createAgentSession } = await import('../src/shared/api/agent');
    await createAgentSession('I:/project');
    await createAgentSession('I:/project', 'auto');
    await createAgentSession('I:/project', 'execution');

    const calls = (window as any).closureDesktop.agent.createAgentSession.mock.calls;
    for (const call of calls.slice(0, 2)) {
      expect(call[0]).toEqual({
        agentName: 'writer',
        projectPath: 'I:/project',
        behaviorMode: 'normal',
        participationGear: undefined,
      });
      expect('mode' in call[0]).toBe(false);
    }
    expect(calls[2]![0]).toEqual({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'execution',
      behaviorMode: 'normal',
      participationGear: undefined,
    });
  });
});
