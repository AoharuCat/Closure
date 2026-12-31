import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../src/agent/persistence';
import type { GenerateFn } from '../src/nodes/llm-node';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import {
  CHAIN_COUNCIL_MEMBER_ROLE,
  createChainConsultationBudget,
  withChainConsultationContext,
} from '../src/tool/chain-consultation-tools';
import type { ChildStreamEvent } from '../src/types';
import { rmBestEffort } from './rmBestEffort';
import { scriptedNativePorts } from './scriptedNativeFixtures';

describe('runChildAgentWithExplicitSystem emits terminal child-done event', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-child-done-'));
  });

  afterEach(() => {
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  function setup(generate: GenerateFn) {
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'creative-director', projectPath });
    const events: ChildStreamEvent[] = [];
    const invoke = (abort = new AbortController().signal) =>
      withChainConsultationContext(
        {
          projectPath,
          leaderSessionId: parent.id,
          episodeId: 'ep-1',
          abort,
          consultDepth: 0,
          activeConsultationRole: CHAIN_COUNCIL_MEMBER_ROLE,
          budget: createChainConsultationBudget(),
          runChildAgent: async () => ({ content: '' }),
        },
        () =>
          runtime.runAgentWithExplicitSystem(
            parent.id,
            'council-member-agent',
            { topic: '测试', perspective: 'reader', instruction: '评议' },
            {
              abort,
              spawnDepth: 1,
              allowedTools: [],
              sceneTag: 'council',
              chainConsultationMember: true,
              emitChildEvent: (event) => events.push(event),
            },
          ),
      );
    return { events, invoke };
  }

  it('emits child-done completed once after a non-empty reply', async () => {
    const { events, invoke } = setup(async () => ({
      content: '方向：保持克制\n理由：冲突更集中。',
      finishReason: 'stop',
    }));

    const res = await invoke();
    expect(res.content).toContain('保持克制');
    const doneEvents = events.filter((e) => e.event.type === 'child-done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.event).toEqual({
      type: 'child-done',
      data: { status: 'completed' },
    });
  });

  it('emits child-done error with empty-output when reply content is blank', async () => {
    const { events, invoke } = setup(async () => ({
      content: '   ',
      finishReason: 'stop',
    }));

    await invoke();
    const doneEvents = events.filter((e) => e.event.type === 'child-done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.event).toEqual({
      type: 'child-done',
      data: { status: 'error', error: 'empty-output' },
    });
  });

  it('emits child-done aborted once when abort signal fires before settlement', async () => {
    const controller = new AbortController();
    const { events, invoke } = setup(async () => {
      controller.abort(new DOMException('timeout-90s', 'AbortError'));
      throw new DOMException('timeout-90s', 'AbortError');
    });

    await expect(invoke(controller.signal)).rejects.toThrow();
    const doneEvents = events.filter((e) => e.event.type === 'child-done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.event.type).toBe('child-done');
    if (doneEvents[0]?.event.type === 'child-done') {
      expect(doneEvents[0].event.data.status).toBe('aborted');
    }
  });

  it('emits child-done error once when execution throws a provider failure', async () => {
    const { events, invoke } = setup(async () => {
      throw new Error('provider-502');
    });

    await expect(invoke()).rejects.toThrow('provider-502');
    const doneEvents = events.filter((e) => e.event.type === 'child-done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.event).toEqual({
      type: 'child-done',
      data: { status: 'error', error: 'provider-502' },
    });
  });
});
