import type { BrowserWindow } from 'electron';
import { createDomainActionRegistrar } from '../security/domainAction';
import { registerGatewayClaimsIpc } from './gatewayClaimsIpc';
import * as projectIpc from './projectIpc';
import { setProjectMetaLeaderRunChecker } from './projectMetaRunGate';
import { registerWorkbenchLocalSessionIpc } from './workbenchLocalSessionIpc';
import { registerWorkbenchRecallIpc } from './workbenchRecallIpc';
import { reconcileStaleProjectRuns } from './agentIpc/bgRunReconciler';
import { registerListInterruptedWorkIpc } from './agentIpc/interruptedWorkCollect';
import { registerRecoverInterruptedWorkIpc } from './agentIpc/interruptedWorkRecoverIpc';
import { registerQuestionAndHistoryIpc } from './agentIpc/questionAndHistoryIpc';
import { isProjectLeaderRunActive } from './agentIpc/runLeaseRegistry';
import { registerSessionCrudIpc } from './agentIpc/sessionCrudIpc';
import { registerSessionMutationIpc } from './agentIpc/sessionMutationIpc';
import { registerSkillAndCompactIpc } from './agentIpc/skillAndCompactIpc';
import { createStreamMessageHandler, registerStreamMessageIpc } from './agentIpc/streamMessageIpc';
import { initWorkflowRuntime } from './agentIpc/workflowRuntimeWiring';

let registered = false;

export function registerAgentIpc(getWin: () => BrowserWindow | null) {
  if (typeof projectIpc.setUnwatchProjectRunChecker === 'function') {
    projectIpc.setUnwatchProjectRunChecker(isProjectLeaderRunActive);
  }
  setProjectMetaLeaderRunChecker(isProjectLeaderRunActive);
  if (registered) return;
  registered = true;

  const { runtime, resolveExternalTurnMode } = initWorkflowRuntime(getWin);
  if (process.env.NODE_ENV !== 'test') {
    void reconcileStaleProjectRuns();
  }

  registerWorkbenchLocalSessionIpc({ runtime: () => runtime });
  registerWorkbenchRecallIpc();
  registerGatewayClaimsIpc();

  const reg = createDomainActionRegistrar({ frame: 'main', auth: 'frame-only' });
  const streamMessage = createStreamMessageHandler(runtime, getWin);

  registerSessionCrudIpc(reg, runtime);
  registerListInterruptedWorkIpc(reg, runtime);
  registerRecoverInterruptedWorkIpc(reg, runtime, getWin, streamMessage);
  registerSessionMutationIpc(reg, runtime);
  registerQuestionAndHistoryIpc(reg, runtime, streamMessage, resolveExternalTurnMode);
  registerSkillAndCompactIpc(reg, runtime);
  registerStreamMessageIpc(reg, runtime, streamMessage);
}
