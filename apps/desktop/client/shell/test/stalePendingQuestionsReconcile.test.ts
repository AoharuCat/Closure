import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getProjectsRoot } from '@closure/shell-core/core/pathGuard';

const { updateSessionStatus, listProjects, runtimeState } = vi.hoisted(() => ({
  updateSessionStatus: vi.fn(),
  listProjects: vi.fn(() => [] as unknown[]),
  runtimeState: {
    sessions: [] as Array<{
      id: string;
      projectPath: string;
      status: string;
      pendingQuestions?: Array<{
        questionId?: string;
        nativeRecovery?: unknown;
        readContextQuestion?: unknown;
        discussionPlan?: unknown;
      }>;
    }>,
    abortPendingQuestions: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    updateSessionStatus,
  };
});

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  listProjects,
  getProject: vi.fn(() => undefined),
}));

import { getBgTaskRegistry, type WorkflowRuntime } from '@closure/desktop-agent';
import {
  _resetBgChildBookkeepingForTest,
  reconcileStaleProjectRuns,
} from '../main/ipc/agentIpc/bgRunReconciler';
import {
  getProjectActiveRuns,
  setAgentRuntimeInternal,
} from '../main/ipc/agentIpc/runLeaseRegistry';

const PROJ = `${getProjectsRoot().replace(/\\/g, '/')}/stale-pending-questions-proj`;

beforeEach(() => {
  updateSessionStatus.mockClear();
  listProjects.mockReset();
  listProjects.mockReturnValue([]);
  runtimeState.abortPendingQuestions.mockClear();
  runtimeState.sessions = [];
  for (const key of [...getProjectActiveRuns().keys()]) {
    (getProjectActiveRuns() as Map<string, unknown>).delete(key);
  }
  _resetBgChildBookkeepingForTest();
  getBgTaskRegistry().__clearForTest();
  setAgentRuntimeInternal({
    getSession: vi.fn((id: string) => runtimeState.sessions.find((s) => s.id === id)),
    abortPendingQuestions: runtimeState.abortPendingQuestions,
    listSessions: vi.fn(() => ({ sessions: runtimeState.sessions })),
  } as unknown as WorkflowRuntime);
});

describe('Stale pendingQuestions restart reconciliation', () => {
  it('BUG-P0-33A: reconcileStaleProjectRuns clears orphaned non-durable pendingQuestions while preserving durable and healthy sessions', async () => {
    const orphaned = { questionId: 'chapter-content:research:ep1:run1' };
    const durableRecovery = {
      questionId: 'native-recovery:51:12',
      nativeRecovery: { kind: 'interrupted-native-question' },
    };
    const durableDiscussion = { questionId: 'workbench-discussion:plan-1' };
    const manualChapter = { questionId: 'chapter-content:research:ep2:manual' };
    runtimeState.sessions = [
      {
        id: 'stale-running',
        projectPath: PROJ,
        status: 'running',
        pendingQuestions: [orphaned, durableRecovery],
      },
      {
        id: 'already-interrupted',
        projectPath: PROJ,
        status: 'interrupted',
        pendingQuestions: [orphaned, durableDiscussion],
      },
      {
        id: 'manual-chapter-interrupted',
        projectPath: PROJ,
        status: 'interrupted',
        pendingQuestions: [manualChapter],
      },
      {
        id: 'healthy-idle',
        projectPath: PROJ,
        status: 'idle',
        pendingQuestions: [orphaned],
      },
    ];
    listProjects.mockReturnValue([{ projectId: '1', path: PROJ } as never]);

    await reconcileStaleProjectRuns();

    expect(runtimeState.sessions[0]!.pendingQuestions).toEqual([durableRecovery]);
    expect(runtimeState.sessions[1]!.pendingQuestions).toEqual([durableDiscussion]);
    expect(runtimeState.sessions[2]!.pendingQuestions).toEqual([manualChapter]);
    expect(runtimeState.sessions[3]!.pendingQuestions).toEqual([orphaned]);
    expect(runtimeState.abortPendingQuestions).toHaveBeenCalledWith('stale-running');
    expect(runtimeState.abortPendingQuestions).toHaveBeenCalledWith('already-interrupted');
    expect(runtimeState.abortPendingQuestions).not.toHaveBeenCalledWith(
      'manual-chapter-interrupted',
    );
    expect(runtimeState.abortPendingQuestions).not.toHaveBeenCalledWith('healthy-idle');
    expect(updateSessionStatus).toHaveBeenCalledWith('stale-running', 'interrupted');
    expect(updateSessionStatus).toHaveBeenCalledWith('already-interrupted', 'interrupted');
    expect(updateSessionStatus).not.toHaveBeenCalledWith(
      'manual-chapter-interrupted',
      'interrupted',
    );
    expect(updateSessionStatus).not.toHaveBeenCalledWith('healthy-idle', 'interrupted');
  });
});
