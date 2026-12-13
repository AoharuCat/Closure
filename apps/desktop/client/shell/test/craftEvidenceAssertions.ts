import type { CraftMergeReview, CraftTeaching, CraftTextTeaching } from '@closure/shared-contracts';

/** Existing text-path fixtures must fail if a media result reaches a text-only assertion. */
export function requireTextTeaching(teaching: CraftTeaching | undefined): CraftTextTeaching {
  if (!teaching || teaching.evidenceKind === 'media') throw new Error('Expected a text teaching');
  return teaching;
}

export function requireTextClaim(claim: CraftMergeReview['newClaim']) {
  if (claim.evidenceKind === 'media') throw new Error('Expected a text claim');
  return claim;
}
