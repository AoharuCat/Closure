import type {
  AuthorApplyInput,
  AuthorApplyResult,
  AuthorDecideInput,
  AuthorDecideResult,
  AuthorDetailResult,
  AuthorRepairIndexInput,
  AuthorRepairIndexResult,
  AuthorReviseChoicesInput,
  AuthorSessionPendingResult,
  AuthorStageInput,
  AuthorStageResult,
} from '@closure/shared-contracts';
import { bindDesktop, callDesktop } from './callDesktop';

export interface AuthorProducerProposalRow {
  readonly proposalId: string;
  readonly version: number;
  readonly manifestHash: string;
  readonly payloadJson: string;
}

const UNAVAILABLE = 'desktop bridge unavailable';

const bindAuthor = <
  M extends
    | 'authorSessionPending'
    | 'authorReviseChoices'
    | 'authorDetail'
    | 'authorStage'
    | 'authorDecide'
    | 'authorApply'
    | 'authorRepairIndex'
    | 'authorListProducerProposals',
>(
  method: M,
) => bindDesktop('research', method, UNAVAILABLE);

export const fetchAuthorSessionPending: (
  projectPath: string,
  sessionId: string,
) => Promise<AuthorSessionPendingResult> = bindAuthor('authorSessionPending');
export const reviseAuthorDraftChoices: (
  input: AuthorReviseChoicesInput,
) => Promise<AuthorStageResult> = bindAuthor('authorReviseChoices');
export const fetchAuthorProposalDetail: (
  projectPath: string,
  proposalId: string,
) => Promise<AuthorDetailResult | undefined> = bindAuthor('authorDetail');
export const stageAuthorProposal: (input: AuthorStageInput) => Promise<AuthorStageResult> =
  bindAuthor('authorStage');
export const decideAuthorProposal: (input: AuthorDecideInput) => Promise<AuthorDecideResult> =
  bindAuthor('authorDecide');
export const applyAuthorProposal: (input: AuthorApplyInput) => Promise<AuthorApplyResult> =
  bindAuthor('authorApply');
export const repairAuthorIndex: (
  input: AuthorRepairIndexInput,
) => Promise<AuthorRepairIndexResult> = bindAuthor('authorRepairIndex');
export const fetchAuthorProducerProposals: (
  projectPath: string,
  activityId: string,
) => Promise<readonly AuthorProducerProposalRow[]> = bindAuthor('authorListProducerProposals');

export async function readAuthorAppliedDocument(projectPath: string) {
  const doc = await callDesktop('project', 'loadProjectDocument', projectPath);
  const { requireProjectDocumentLenient } = await import(
    '@closure/shared-contracts/contracts/project-parse'
  );
  return requireProjectDocumentLenient(doc, 'readAuthorAppliedDocument');
}
