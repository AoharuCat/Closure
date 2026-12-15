import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  NativeDialoguePorts,
  PiNativeOperationCapture,
  PiNativeTurnInput,
} from '@closure/shared-contracts';
import type { RuntimeStreamEvent, SessionMessage } from '../src/types';
import { shouldCaptureAuthorOperationForMessageKind } from '../src/runtime/workflow/dialogueStreamRuntime';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { closeDb } from '../src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

describe('Wave 13 Slice 2: bg/chain wake turn runPlan & operationCapture alignment', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-w13-bg-op-'));
  });

  afterEach(() => {
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.clearAllMocks();
  });

  it('shouldCaptureAuthorOperationForMessageKind allows undefined, bg_completed_event, and chain_completed_event while excluding internal nudges', () => {
    const allowed: Array<SessionMessage['kind'] | undefined> = [
      undefined,
      'bg_completed_event',
      'chain_completed_event',
    ];
    for (const kind of allowed) {
      expect(shouldCaptureAuthorOperationForMessageKind(kind)).toBe(true);
    }

    const excluded: Array<NonNullable<SessionMessage['kind']>> = [
      'methodology_nudge',
      'intent_restate',
      'session_state_note',
      'aborted_partial',
    ];
    for (const kind of excluded) {
      expect(shouldCaptureAuthorOperationForMessageKind(kind)).toBe(false);
    }
  });

  it.each(['bg_completed_event', 'chain_completed_event'] as const)(
    'routes %s through runLeaderEventTurn, captures operationCapture preserving discussion mode, and forwards runPlan + operationCapture to runNativeTurn',
    async (kind) => {
      const capturedInputs: Array<{ projectPath: string; permissionMode: string }> = [];
      const nativeTurnInputs: PiNativeTurnInput[] = [];
      const fakeCapture: PiNativeOperationCapture = {
        kind: 'native-operation-capture',
        token: `tok-${kind}`,
      } as unknown as PiNativeOperationCapture;

      const nativeDialogue = {
        isProjectNativeActive: vi.fn(async () => true),
        supportsNativeModel: vi.fn(async () => true),
        captureNativeAuthorOperation: vi.fn(
          (input: { projectPath: string; permissionMode: string }) => {
            capturedInputs.push({
              projectPath: input.projectPath,
              permissionMode: input.permissionMode,
            });
            return fakeCapture;
          },
        ),
        runNativeTurn: vi.fn(async (input: PiNativeTurnInput) => {
          nativeTurnInputs.push(input);
          return {
            status: 'completed' as const,
            content: '汇报完成',
            nativeEntryId: 'entry-1',
            finishReason: 'stop' as const,
          };
        }),
        runNativeChild: vi.fn(),
        runNativeCard: vi.fn(),
        sealCardRun: vi.fn(),
        cancelCardRuns: vi.fn(),
        recordExternalTurn: vi.fn(),
        runNativeOneShot: vi.fn(),
        cancelNativeRun: vi.fn(),
      } as unknown as NativeDialoguePorts;

      const wrapperCalls: Array<{
        sessionId: string;
        projectPath: string | undefined;
        kind: 'chain_completed_event' | 'bg_completed_event';
      }> = [];
      const emittedEvents: Array<{ sessionId: string; event: RuntimeStreamEvent }> = [];

      const runtime = createWorkflowRuntime({
        nativeDialogue,
        onRuntimeEvent: (sessionId, event) => emittedEvents.push({ sessionId, event }),
        runLeaderEventTurn: async (ctx) => {
          wrapperCalls.push({
            sessionId: ctx.sessionId,
            projectPath: ctx.projectPath,
            kind: ctx.kind,
          });
          await ctx.executeStream({
            runPlan: { planId: 'ordinary-default-v1' },
            abortSignal: ctx.abortController.signal,
          });
        },
      });

      const session = runtime.createSession({
        agentName: 'writer',
        projectPath,
        mode: 'discussion',
      });

      const ok = await runtime.notifyLeaderEvent(session.id, {
        kind,
        userContent: `[系统回注:${kind}] 请汇报结果`,
        dedupeKey: `dedupe-${kind}-1`,
        ...(kind === 'bg_completed_event'
          ? {
              bgInfo: {
                taskId: 'bg-task-1',
                role: 'researcher',
                childSessionId: 'child-1',
                digest: '深度推演完成',
              },
            }
          : {}),
      });

      expect(ok).toBe(true);
      expect(wrapperCalls).toEqual([{ sessionId: session.id, projectPath, kind }]);
      expect(capturedInputs).toHaveLength(1);
      // Preserves discussion mode without silent privilege escalation
      expect(capturedInputs[0]).toEqual({ projectPath, permissionMode: 'discussion' });
      expect(nativeTurnInputs).toHaveLength(1);
      expect(nativeTurnInputs[0]?.runPlan).toEqual({ planId: 'ordinary-default-v1' });
      expect(nativeTurnInputs[0]?.operationCapture).toBe(fakeCapture);
      expect(nativeTurnInputs[0]?.permissionMode).toBe('discussion');
      expect(emittedEvents.some((e) => e.event.type === 'done')).toBe(true);
    },
  );

  it('excludes methodology_nudge and intent_restate from operationCapture even when runPlan is provided', async () => {
    const captureSpy = vi.fn(
      () => ({ kind: 'native-operation-capture' }) as unknown as PiNativeOperationCapture,
    );
    const nativeTurnInputs: PiNativeTurnInput[] = [];

    const nativeDialogue = {
      isProjectNativeActive: vi.fn(async () => true),
      supportsNativeModel: vi.fn(async () => true),
      captureNativeAuthorOperation: captureSpy,
      runNativeTurn: vi.fn(async (input: PiNativeTurnInput) => {
        nativeTurnInputs.push(input);
        return {
          status: 'completed' as const,
          content: 'ok',
          nativeEntryId: 'entry-nudge',
          finishReason: 'stop' as const,
        };
      }),
      runNativeChild: vi.fn(),
      runNativeCard: vi.fn(),
      sealCardRun: vi.fn(),
      cancelCardRuns: vi.fn(),
      recordExternalTurn: vi.fn(),
      runNativeOneShot: vi.fn(),
      cancelNativeRun: vi.fn(),
    } as unknown as NativeDialoguePorts;

    const runtime = createWorkflowRuntime({ nativeDialogue });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });

    for (const kind of ['methodology_nudge', 'intent_restate'] as const) {
      await runtime.streamMessage({
        sessionId: session.id,
        content: `internal ${kind}`,
        abortSignal: new AbortController().signal,
        sendEvent: () => undefined,
        runPlan: { planId: 'ordinary-default-v1' },
        messageKind: kind,
      });
    }

    expect(captureSpy).not.toHaveBeenCalled();
    expect(nativeTurnInputs).toHaveLength(2);
    expect(nativeTurnInputs[0]?.operationCapture).toBeUndefined();
    expect(nativeTurnInputs[1]?.operationCapture).toBeUndefined();
  });

  it('treats project_run_active from runLeaderEventTurn as leaderBusy and re-enqueues bg_completed_event', async () => {
    let attempts = 0;
    const nativeTurnInputs: PiNativeTurnInput[] = [];
    const nativeDialogue = {
      isProjectNativeActive: vi.fn(async () => true),
      supportsNativeModel: vi.fn(async () => true),
      captureNativeAuthorOperation: vi.fn(
        () => ({ kind: 'native-operation-capture' }) as unknown as PiNativeOperationCapture,
      ),
      runNativeTurn: vi.fn(async (input: PiNativeTurnInput) => {
        nativeTurnInputs.push(input);
        return {
          status: 'completed' as const,
          content: 'recovered report',
          nativeEntryId: 'entry-bg',
          finishReason: 'stop' as const,
        };
      }),
      runNativeChild: vi.fn(),
      runNativeCard: vi.fn(),
      sealCardRun: vi.fn(),
      cancelCardRuns: vi.fn(),
      recordExternalTurn: vi.fn(),
      runNativeOneShot: vi.fn(),
      cancelNativeRun: vi.fn(),
    } as unknown as NativeDialoguePorts;

    const runtime = createWorkflowRuntime({
      nativeDialogue,
      runLeaderEventTurn: async (ctx) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('project_run_active|heldBy=other-session');
        }
        await ctx.executeStream({
          runPlan: { planId: 'ordinary-default-v1' },
          abortSignal: ctx.abortController.signal,
        });
      },
    });

    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });

    const firstResult = await runtime.notifyLeaderEvent(session.id, {
      kind: 'bg_completed_event',
      userContent: '后台任务已完成',
      dedupeKey: 'bg-busy-race-1',
      bgInfo: {
        taskId: 'bg-busy-race-1',
        role: 'researcher',
        childSessionId: 'child-busy-1',
        digest: '竞态重试任务',
      },
    });

    expect(firstResult).toBe(false);
    // project_run_active defers the event to the project-level wakeup queue; once the active project
    // run finishes, draining pending wakeups retries and succeeds on the 2nd attempt.
    const { drainPendingLeaderWakeupsForProject, __listPendingLeaderWakeupsForTest } = await import(
      '../src/runtime/workflow/leaderWakeupQueue'
    );
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(1);
    drainPendingLeaderWakeupsForProject(projectPath);
    await vi.waitFor(() => {
      expect(attempts).toBe(2);
      expect(nativeTurnInputs).toHaveLength(1);
    });
    expect(nativeTurnInputs[0]?.runPlan).toEqual({ planId: 'ordinary-default-v1' });
    expect(nativeTurnInputs[0]?.operationCapture).toBeDefined();
  });
});
