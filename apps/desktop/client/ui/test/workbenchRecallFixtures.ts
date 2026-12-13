import type { WorkbenchRecallBasis } from '../../../../../packages/shared-contracts/src/contracts/workbench-recall';
export const projectPath = 'I:/recall-ui';
export const basis: WorkbenchRecallBasis = { projectPath, sessionId: 'recall-main', entryId: '71' };
export const hash = 'a'.repeat(64);
export const handle = {
  version: 1 as const,
  projectId: 'project-ui',
  workId: 'work-ui',
  sourceKind: 'chapter' as const,
  sourceId: 'chapter-4',
  entryId: 'span-4',
  sourceRevision: 'revision-7',
  contextSha256: hash,
  presentationOrderSha256: hash,
  charStart: 10,
  charEnd: 34,
  spanSha256: hash,
};
export function identity(owner = basis) {
  return {
    ...owner,
    conversationId: '51',
    operation: {
      projectPath: owner.projectPath,
      sessionId: owner.sessionId,
      originalRequestId: 'native-request-1',
    },
    inputEntryId: '61',
    inputSha256: hash,
  };
}
export const prepared = {
  id: 'source-4',
  title: 'The letter',
  fragment: 'A retained lead near the letter.',
  domain: 'chapter',
  state: 'prepared' as const,
  reason: 'delivery-unverified',
  revision: handle.sourceRevision,
  range: { startLine: 12, endLine: 13 },
  handle,
  nativeToolEntryId: '68',
};
export function readResult(owner = basis) {
  return {
    status: 'ok' as const,
    identity: identity(owner),
    sentCount: 0,
    delivery: 'unknown' as const,
    gaps: ['Exact materialization receipt unavailable.'],
    sources: [
      prepared,
      { id: 'omitted-1', domain: 'chapter', state: 'omitted' as const, reason: 'budget' },
    ],
    reports: [
      {
        runId: 'run-1',
        checkpoint: {
          projectPath: owner.projectPath,
          parentSessionId: owner.sessionId,
          runId: 'run-1',
          revision: 1,
          snapshotHash: hash,
        },
        association: 'response-input' as const,
        report: {
          segments: [{ name: 'context', token_estimate: 12 }],
          total: 12,
          overloaded: false,
          read_context: {
            version: 1 as const,
            context_sha256: hash,
            presentation_order_sha256: hash,
            scope: { h: 'before chapter 20', t: 'unknown', pov: 'reader' },
            prepared_sources: [],
            inputs: [],
          },
        },
      },
    ],
  };
}
export function queryResult(request: {
  basis: WorkbenchRecallBasis;
  requestId: string;
  question: string;
}) {
  return {
    status: 'partial' as const,
    identity: identity(request.basis),
    requestId: request.requestId,
    question: request.question,
    scope: {
      h: { kind: 'chapter-bounded' as const, targetOrdinal: 20, includeTargetPreEdit: false },
      t: { kind: 'unknown' as const, reason: 'not-selected' },
      pov: { kind: 'reader' as const },
      contextSha256: hash,
    },
    rows: [{ ...prepared, state: 'lead' as const }],
    text: 'A keyword lead requires checking.',
    gaps: ['No qualified scene-time record.'],
    degradation: ['Keyword fallback'],
    unknownFields: ['letterReadAt'],
    counterevidenceStatus: 'not-evaluated' as const,
  };
}
export function evidenceResult(request: {
  basis: WorkbenchRecallBasis;
  mode: 'historical' | 'current';
}) {
  return {
    status: 'ok' as const,
    identity: identity(request.basis),
    mode: request.mode,
    text:
      request.mode === 'historical'
        ? 'The retained historical wording.'
        : 'The host-qualified current wording.',
    revision: handle.sourceRevision,
    handle,
    stage: request.mode === 'historical' ? ('retained-fragment' as const) : ('expanded' as const),
    modelDelivery: 'not-observed' as const,
    semanticVerification: 'unverified' as const,
  };
}
