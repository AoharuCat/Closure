import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeRemoteTool, remoteToolProxy, setExecuteToolFn } from '../src/tool/remote';
import type { ExecuteToolFn } from '../src/tool/remote';
import type { ToolContext } from '../src/types';

const result = { title: 'Observed', output: 'No external effects' };
afterEach(() => setExecuteToolFn(undefined));

describe('native turn references across the real remote tool seam', () => {
  it('keeps the exact producer reference, plan and cancellation signal', async () => {
    const abort = new AbortController().signal;
    const nativeTurnReference = Object.freeze({
      originalRequestId: 'turn:session:original-A',
      runPlan: Object.freeze({ planId: 'finite-original-plan' }),
    });
    const ctx: ToolContext = {
      sessionId: 'session',
      projectPath: 'pure-reference',
      abort,
      nativeTurnReference,
    };
    const dispatch = vi.fn<ExecuteToolFn>(async () => result);
    setExecuteToolFn(dispatch);
    const proxy = remoteToolProxy({
      id: 'reference_fixture',
      description: 'Reference fixture',
      parameters: z.object({ value: z.string() }),
    });
    expect(await proxy.execute({ value: 'payload' }, ctx)).toEqual(result);
    const forwarded = dispatch.mock.calls[0][2];
    expect(forwarded).toMatchObject({ projectDir: ctx.projectPath, sessionId: ctx.sessionId });
    expect(forwarded.abort).toBe(abort);
    expect(forwarded.nativeTurnReference).toBe(nativeTurnReference);
    expect(forwarded.nativeTurnReference?.runPlan).toBe(nativeTurnReference.runPlan);
  });

  it('does not invent a reference for a caller that has none', async () => {
    const dispatch = vi.fn<ExecuteToolFn>(async () => result);
    setExecuteToolFn(dispatch);
    await executeRemoteTool(
      'reference_fixture',
      {},
      {
        sessionId: 'same-session',
        projectPath: 'pure-reference',
        abort: new AbortController().signal,
      },
    );
    expect(dispatch.mock.calls[0][2]).not.toHaveProperty('nativeTurnReference');
  });

  it('keeps two intentional original calls in the same session distinct', async () => {
    const dispatch = vi.fn<ExecuteToolFn>(async () => result);
    setExecuteToolFn(dispatch);
    const base = {
      sessionId: 'same-session',
      projectPath: 'pure-reference',
      abort: new AbortController().signal,
    };
    for (const originalRequestId of ['original-A', 'original-B']) {
      await executeRemoteTool(
        'reference_fixture',
        {},
        { ...base, nativeTurnReference: { originalRequestId } },
      );
    }
    expect(
      dispatch.mock.calls.map((call) => call[2].nativeTurnReference?.originalRequestId),
    ).toEqual(['original-A', 'original-B']);
  });
});
