import type {
  ApplyAuthorProfileNoteInput,
  ApplyAuthorProfileNoteResult,
} from '@closure/shared-contracts';

export function applyNativeAuthorProfileNote(
  input: ApplyAuthorProfileNoteInput,
): Promise<ApplyAuthorProfileNoteResult> {
  const apply = window.closureDesktop?.setting?.applyAuthorProfileNote;
  if (!apply) throw new Error('desktop bridge unavailable');
  return apply(input);
}
