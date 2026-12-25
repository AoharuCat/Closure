import type {
  ApplyAuthorProfileNoteInput,
  ApplyAuthorProfileNoteResult,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

export function applyNativeAuthorProfileNote(
  input: ApplyAuthorProfileNoteInput,
): Promise<ApplyAuthorProfileNoteResult> {
  const apply = getDesktopNamespace('setting')?.applyAuthorProfileNote;
  if (!apply) throw new Error('desktop bridge unavailable');
  return apply(input);
}
