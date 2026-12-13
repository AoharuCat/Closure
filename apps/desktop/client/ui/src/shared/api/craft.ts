import type {
  CraftCard,
  CraftDistillProgressEvent,
  CraftTermApproveResult,
} from '@closure/shared-contracts';
import { bindDesktop, getDesktopNamespace } from './callDesktop';

const UNAVAILABLE = 'desktop bridge unavailable';
const craftCardGet = bindDesktop('craft', 'craftCardGet', UNAVAILABLE);
const craftTermApprove = bindDesktop('craft', 'craftTermApprove', UNAVAILABLE);

export const listCraftCards = bindDesktop('craft', 'craftCardList', UNAVAILABLE);
export const getCraftCard = (cardId: string): Promise<CraftCard | null> => craftCardGet({ cardId });
export const patchCraftCardApi = bindDesktop('craft', 'craftCardPatch', UNAVAILABLE);
export const deleteCraftCardApi = bindDesktop('craft', 'craftCardDelete', UNAVAILABLE);
export const reviewCraftCardApi = bindDesktop('craft', 'craftCardReview', UNAVAILABLE);
export const listCraftMergeReviews = bindDesktop('craft', 'craftMergeReviewList', UNAVAILABLE);
export const resolveCraftMergeReviewApi = bindDesktop(
  'craft',
  'craftMergeReviewResolve',
  UNAVAILABLE,
);
export const listCraftTerms = bindDesktop('craft', 'craftTermList', UNAVAILABLE);
export const approveCraftTermApi = (termId: string): Promise<CraftTermApproveResult> =>
  craftTermApprove({ termId });
export const mergeCraftTermApi = bindDesktop('craft', 'craftTermMerge', UNAVAILABLE);
export const runCraftDistillApi = bindDesktop('craft', 'craftDistillRun', UNAVAILABLE);
export const getCraftDistillStatus = bindDesktop('craft', 'craftDistillStatus', UNAVAILABLE);

export function subscribeCraftDistillProgress(
  callback: (event: CraftDistillProgressEvent) => void,
): (() => void) | null {
  const fn = getDesktopNamespace('craft')?.onCraftDistillProgress;
  if (typeof fn !== 'function') return null;
  try {
    return fn(callback);
  } catch {
    return null;
  }
}
