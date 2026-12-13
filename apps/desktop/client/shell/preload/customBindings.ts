import { ipcRenderer, webUtils } from 'electron';
import type {
  AuditRescueGuardReport,
  AuditRescueRequest,
  AuditRescueResult,
  CommitSceneGraphStructureInput,
  CommitSceneGraphStructureResult,
  GitBranchListResult,
} from '@closure/shared-contracts';
import type { IpcRegistryEntry } from '@closure/shared-contracts/ipc/channelRegistry';

export type RunAuditRescueOutcome =
  | {
      ok: true;
      result: AuditRescueResult;
      guardReport: AuditRescueGuardReport;
      rescuedPreviewText: string;
      appliedToDisk: boolean;
    }
  | {
      ok: false;
      code: 'INVALID_REQUEST' | 'CHAPTER_NOT_FOUND' | 'L1_GUARD_REJECTED';
      error: string;
      guardReport?: AuditRescueGuardReport;
    };

export type RunAuditRescueTwoArgPayload = (Partial<AuditRescueRequest> & { chapterId: string }) & {
  manuscriptText?: string;
  applyToChapter?: boolean;
  saveSnapshot?: boolean;
  selectedCandidateIds?: string[];
};

export type RunAuditRescueSinglePayload = (Partial<AuditRescueRequest> & {
  projectPath: string;
  chapterId: string;
}) & {
  manuscriptText?: string;
  applyToChapter?: boolean;
  saveSnapshot?: boolean;
  selectedCandidateIds?: string[];
};

export interface RunAuditRescueBridgeFn {
  (projectPath: string, request: RunAuditRescueTwoArgPayload): Promise<RunAuditRescueOutcome>;
  (payload: RunAuditRescueSinglePayload): Promise<AuditRescueResult>;
}

const invokeAuditRescueCompat = (async (
  firstArg: string | RunAuditRescueSinglePayload,
  secondArg?: RunAuditRescueTwoArgPayload,
): Promise<RunAuditRescueOutcome | AuditRescueResult> => {
  if (typeof firstArg === 'string') {
    return ipcRenderer.invoke(
      'audit-rescue:run',
      firstArg,
      secondArg,
    ) as Promise<RunAuditRescueOutcome>;
  }
  const outcome = (await ipcRenderer.invoke(
    'audit-rescue:run',
    firstArg.projectPath,
    firstArg,
  )) as RunAuditRescueOutcome;
  if (outcome && outcome.ok) {
    return outcome.result;
  }
  throw new Error(outcome && 'error' in outcome ? outcome.error : 'Audit rescue failed');
}) as RunAuditRescueBridgeFn;

const invokeGitListBranchesCompat = (
  dir: string,
  options?: { detailed?: boolean },
): Promise<string[] | GitBranchListResult> =>
  options?.detailed
    ? (ipcRenderer.invoke('git:branch-list', dir) as Promise<GitBranchListResult>)
    : (ipcRenderer.invoke('git:list-branches', dir) as Promise<string[]>);

const invokeCommitSceneGraphStructure = (
  input: CommitSceneGraphStructureInput,
): Promise<CommitSceneGraphStructureResult> =>
  ipcRenderer.invoke('field:sync', input.projectDir, 'scene_graph', input.next, {
    expectedSource: input.expectedSource,
  }) as Promise<CommitSceneGraphStructureResult>;

export type PreloadCustomBindingId = NonNullable<IpcRegistryEntry['customBinding']>;

export const PRELOAD_CUSTOM_BINDINGS: Readonly<Record<PreloadCustomBindingId, unknown>> =
  Object.freeze({
    commitSceneGraphStructure: invokeCommitSceneGraphStructure,
    runAuditRescue: invokeAuditRescueCompat,
    gitListBranches: invokeGitListBranchesCompat,
    getLocale: () => navigator.language,
    platform: process.platform,
    pathForFile: (file: File) => webUtils.getPathForFile(file),
  });
