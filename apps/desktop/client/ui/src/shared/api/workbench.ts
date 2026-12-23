import {
  workbenchRecallBasisSchema,
  workbenchRecallReadResultSchema,
  workbenchRecallQueryInputSchema,
  workbenchRecallQueryResultSchema,
  workbenchRecallCancelInputSchema,
  workbenchRecallCancelResultSchema,
  workbenchRecallEvidenceInputSchema,
  workbenchRecallEvidenceResultSchema,
  workbenchLocalSessionInputSchema,
  workbenchLocalSessionResultSchema,
  workbenchAuthoritySchema,
  workbenchCancelMessageInputSchema,
  workbenchCancelMessageResultSchema,
  workbenchMessageTargetSchema,
  workbenchMessageReceiptSchema,
  workbenchMessagePageSchema,
  workbenchControlReceiptSchema,
  workbenchDraftSchema,
  workbenchDraftDiscoverySchema,
  workbenchTaskViewInputSchema,
  workbenchTaskViewResultSchema,
  workbenchChildRoundTargetInputSchema,
  workbenchChildRoundTargetSchema,
  workbenchChildRoundActionInputSchema,
  workbenchChildRoundActionReceiptSchema,
  type WorkbenchAuthority,
  type WorkbenchCancelMessageInput,
  type WorkbenchCancelMessageResult,
  type WorkbenchDesktopApi,
  type WorkbenchLocalSessionInput,
  type WorkbenchRecallBasis,
  type WorkbenchRecallEvidenceInput,
  type WorkbenchRecallIdentity,
  type WorkbenchRecallQueryInput,
} from '@closure/shared-contracts';
import { bindDesktop, callDesktop } from './callDesktop';

const WB_UNAVAILABLE = 'desktop workbench bridge unavailable';

/** A missing host row is distinct from a granted discussion/execution state. */
export async function readWorkbench(
  input: Parameters<WorkbenchDesktopApi['readNativeWorkbench']>[0],
): Promise<WorkbenchAuthority | undefined> {
  const value = await callDesktop('workbench', 'readNativeWorkbench', input);
  return value === undefined ? undefined : workbenchAuthoritySchema.parse(value);
}
export const answerWorkbench = async (
  input: Parameters<WorkbenchDesktopApi['answerNativeWorkbenchExecution']>[0] & {
    persistSessionExecution?: boolean;
  },
): Promise<WorkbenchAuthority> =>
  workbenchAuthoritySchema.parse(
    await callDesktop('workbench', 'answerNativeWorkbenchExecution', input),
  );
export const revokeWorkbench = async (
  input: Parameters<WorkbenchDesktopApi['revokeNativeWorkbenchExecution']>[0],
): Promise<WorkbenchAuthority> =>
  workbenchAuthoritySchema.parse(
    await callDesktop('workbench', 'revokeNativeWorkbenchExecution', input),
  );
export const setWorkbenchMode = async (input: {
  projectPath: string;
  sessionId: string;
  state: 'discussion' | 'execution';
}): Promise<WorkbenchAuthority> =>
  workbenchAuthoritySchema.parse(await callDesktop('workbench', 'setNativeWorkbenchMode', input));

export async function readWorkbenchTarget(
  input: Parameters<WorkbenchDesktopApi['readNativeWorkbenchTarget']>[0],
) {
  const value = await callDesktop('workbench', 'readNativeWorkbenchTarget', input);
  if (value === undefined) return undefined;
  const target = workbenchMessageTargetSchema.parse(value);
  if (
    target.operation.sessionId !== input.sessionId ||
    target.operation.projectPath !== input.projectPath
  ) {
    throw new Error('workbench target owner mismatch');
  }
  return target;
}
export const readWorkbenchDiscussion = bindDesktop(
  'workbench',
  'readNativeWorkbenchDiscussion',
  WB_UNAVAILABLE,
);
export async function readWorkbenchChildRoundTarget(
  input: Parameters<WorkbenchDesktopApi['readNativeWorkbenchChildRoundTarget']>[0],
) {
  const request = workbenchChildRoundTargetInputSchema.parse(input);
  const target = workbenchChildRoundTargetSchema.parse(
    await callDesktop('workbench', 'readNativeWorkbenchChildRoundTarget', request),
  );
  if (
    target.projectPath !== request.projectPath ||
    target.leaderSessionId !== request.parentSessionId ||
    target.sessionId !== request.sessionId ||
    (request.operation && target.requestId !== request.operation.originalRequestId)
  ) {
    throw new Error('workbench child round owner mismatch');
  }
  return target;
}
export async function readWorkbenchChildRoundAction(
  input: Parameters<WorkbenchDesktopApi['readNativeWorkbenchChildRoundAction']>[0],
) {
  const request = workbenchChildRoundActionInputSchema.parse(input);
  const receipt = workbenchChildRoundActionReceiptSchema.parse(
    await callDesktop('workbench', 'readNativeWorkbenchChildRoundAction', request),
  );
  if (
    receipt.actionId !== request.actionId ||
    receipt.requestId !== `workbench-child-round:${request.actionId}` ||
    (receipt.state !== 'unknown' &&
      (!receipt.target ||
        receipt.target.projectPath !== request.projectPath ||
        receipt.target.leaderSessionId !== request.sessionId))
  )
    throw new Error('workbench child round action owner mismatch');
  return receipt;
}
export async function readWorkbenchTaskView(
  input: Parameters<WorkbenchDesktopApi['readNativeWorkbenchTaskView']>[0],
) {
  const request = workbenchTaskViewInputSchema.parse(input);
  const result = workbenchTaskViewResultSchema.parse(
    await callDesktop('workbench', 'readNativeWorkbenchTaskView', request),
  );
  if (result.status === 'ok') {
    const view = result.view;
    if (
      view.projectPath !== request.projectPath ||
      view.sessionId !== request.sessionId ||
      view.parentSessionId !== request.parentSessionId ||
      (request.operation && JSON.stringify(view.operation) !== JSON.stringify(request.operation)) ||
      (request.expectedTarget &&
        (view.current.status !== 'available' ||
          JSON.stringify(view.current.value.target) !== JSON.stringify(request.expectedTarget)))
    ) {
      throw new Error('workbench task view owner mismatch');
    }
  }
  return result;
}
export const readWorkbenchCheckpointHistory = bindDesktop(
  'workbench',
  'readNativeWorkbenchCheckpointHistory',
  WB_UNAVAILABLE,
);
export const discoverWorkbenchDrafts = async (
  input: Parameters<WorkbenchDesktopApi['discoverNativeWorkbenchDrafts']>[0],
) =>
  workbenchDraftDiscoverySchema.parse(
    await callDesktop('workbench', 'discoverNativeWorkbenchDrafts', input),
  );
export const browseWorkbenchDrafts = async (
  input: Parameters<WorkbenchDesktopApi['browseNativeWorkbenchDrafts']>[0],
) =>
  workbenchDraftDiscoverySchema.parse(
    await callDesktop('workbench', 'browseNativeWorkbenchDrafts', input),
  );
export async function readWorkbenchDraft(
  input: Parameters<WorkbenchDesktopApi['readNativeWorkbenchDraft']>[0],
) {
  const value = await callDesktop('workbench', 'readNativeWorkbenchDraft', input);
  return value === undefined ? undefined : workbenchDraftSchema.parse(value);
}
export const writeWorkbenchDraft = async (
  input: Parameters<WorkbenchDesktopApi['writeNativeWorkbenchDraft']>[0],
) => workbenchDraftSchema.parse(await callDesktop('workbench', 'writeNativeWorkbenchDraft', input));
export const sendWorkbenchMessage = async (
  input: Parameters<WorkbenchDesktopApi['sendNativeWorkbenchMessage']>[0],
) =>
  workbenchMessageReceiptSchema.parse(
    await callDesktop('workbench', 'sendNativeWorkbenchMessage', input),
  );
export const readWorkbenchMessage = async (
  input: Parameters<WorkbenchDesktopApi['readNativeWorkbenchMessage']>[0],
) =>
  workbenchMessageReceiptSchema.parse(
    await callDesktop('workbench', 'readNativeWorkbenchMessage', input),
  );
export async function cancelWorkbenchMessage(
  input: WorkbenchCancelMessageInput,
): Promise<WorkbenchCancelMessageResult> {
  const request = workbenchCancelMessageInputSchema.parse(input);
  const result = workbenchCancelMessageResultSchema.parse(
    await callDesktop('workbench', 'cancelMessage', request),
  );
  if (result.messageId !== request.messageId)
    throw new Error('workbench cancel message owner mismatch');
  return result;
}
export async function listWorkbenchMessages(
  input: Parameters<WorkbenchDesktopApi['listNativeWorkbenchMessages']>[0],
) {
  const page = workbenchMessagePageSchema.parse(
    await callDesktop('workbench', 'listNativeWorkbenchMessages', input),
  );
  if (
    page.messages.some(
      (item) =>
        item.input.target.operation.sessionId !== input.sessionId ||
        item.input.target.operation.projectPath !== input.projectPath ||
        (item.receipt &&
          (item.receipt.id !== item.input.id ||
            JSON.stringify(item.receipt.target) !== JSON.stringify(item.input.target) ||
            (item.receipt.intakeEntryId !== undefined &&
              item.receipt.intakeEntryId !== item.intakeEntryId))),
    )
  ) {
    throw new Error('workbench message history owner mismatch');
  }
  return page;
}
export async function controlWorkbenchTask(
  input: Parameters<WorkbenchDesktopApi['controlNativeWorkbenchTask']>[0],
) {
  const receipt = workbenchControlReceiptSchema.parse(
    await callDesktop('workbench', 'controlNativeWorkbenchTask', input),
  );
  if (
    JSON.stringify(receipt.target) !==
    JSON.stringify(workbenchMessageTargetSchema.parse(input.target))
  ) {
    throw new Error('workbench control receipt owner mismatch');
  }
  return receipt;
}

export async function ensureWorkbenchLocalSession(input: WorkbenchLocalSessionInput) {
  const request = workbenchLocalSessionInputSchema.parse(input);
  const result = workbenchLocalSessionResultSchema.parse(
    await callDesktop('agent', 'ensureWorkbenchLocalSession', request),
  );
  if (result.projectPath !== request.projectPath || result.sessionId !== request.sessionId)
    throw new Error('local session owner mismatch');
  return result;
}

function assertRecallIdentity(basis: WorkbenchRecallBasis, identity: WorkbenchRecallIdentity) {
  if (
    identity.projectPath !== basis.projectPath ||
    identity.sessionId !== basis.sessionId ||
    identity.entryId !== basis.entryId ||
    identity.operation.projectPath !== basis.projectPath ||
    identity.operation.sessionId !== basis.sessionId
  ) {
    throw new Error('recall response owner mismatch');
  }
}
export async function readWorkbenchRecall(input: WorkbenchRecallBasis) {
  const basis = workbenchRecallBasisSchema.parse(input);
  const result = workbenchRecallReadResultSchema.parse(
    await callDesktop('agent', 'readWorkbenchRecall', basis),
  );
  if (result.status === 'ok') assertRecallIdentity(basis, result.identity);
  return result;
}
export async function queryWorkbenchRecall(input: WorkbenchRecallQueryInput) {
  const request = workbenchRecallQueryInputSchema.parse(input);
  const result = workbenchRecallQueryResultSchema.parse(
    await callDesktop('agent', 'queryWorkbenchRecall', request),
  );
  if (result.requestId !== request.requestId || result.question !== request.question)
    throw new Error('recall query mismatch');
  if ('identity' in result) assertRecallIdentity(request.basis, result.identity);
  return result;
}
export async function cancelWorkbenchRecall(input: {
  basis: WorkbenchRecallBasis;
  requestId: string;
}) {
  const request = workbenchRecallCancelInputSchema.parse(input);
  return workbenchRecallCancelResultSchema.parse(
    await callDesktop('agent', 'cancelWorkbenchRecall', request),
  );
}
export async function readWorkbenchRecallEvidence(input: WorkbenchRecallEvidenceInput) {
  const request = workbenchRecallEvidenceInputSchema.parse(input);
  const result = workbenchRecallEvidenceResultSchema.parse(
    await callDesktop('agent', 'readWorkbenchRecallEvidence', request),
  );
  if (result.status === 'ok') {
    assertRecallIdentity(request.basis, result.identity);
    if (
      result.mode !== request.mode ||
      JSON.stringify(result.handle) !== JSON.stringify(request.handle) ||
      result.revision !== request.handle.sourceRevision
    )
      throw new Error('recall evidence locator mismatch');
  }
  return result;
}
