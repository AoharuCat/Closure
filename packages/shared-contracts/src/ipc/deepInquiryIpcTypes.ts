import type {
  CoverageMapAuditReport,
  DeepInquiryControlResult,
  DeepInquiryDetailResult,
  InquiryConsultationView,
  LivingGapTreeSnapshot,
  PlanChangeOp,
  RuntimeLimitsPatch,
} from '../contracts/deepInquiry';

export interface DeepInquiryGetLivingGapTreeInput {
  projectPath: string;
  runId: string;
  includeCoverageAudit?: boolean;
}

export interface DeepInquiryGetLivingGapTreeResult {
  ok: boolean;
  error?: string;
  livingGapTree?: LivingGapTreeSnapshot;
  coverageAudit?: CoverageMapAuditReport;
}

export interface DeepInquiryUpdateLimitsInput {
  projectPath: string;
  runId: string;
  limitsPatch: RuntimeLimitsPatch;
  userInstructions?: string[];
}

export type DeepInquiryUpdateLimitsResult = DeepInquiryControlResult;

export type DeepInquiryPlanChangeOp =
  | PlanChangeOp
  | {
      op: 'consult';
      cardId: string;
      question: string;
      promote?: boolean;
    }
  | {
      op: 'promote';
      consultationId: string;
    };

export interface DeepInquiryPlanChangeInput {
  projectPath: string;
  runId: string;
  op: DeepInquiryPlanChangeOp;
}

export interface DeepInquiryPlanChangeResult {
  ok: boolean;
  error?: string;
  affectedCardId?: string;
  affectedNodeId?: string;
  prunedNodeIds?: string[];
  consultation?: InquiryConsultationView;
  detail?: DeepInquiryDetailResult;
  livingGapTree?: LivingGapTreeSnapshot;
}
