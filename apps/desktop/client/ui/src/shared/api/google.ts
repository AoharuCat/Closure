import {
  googleCredentialSelectionSchema,
  googleCredentialViewSchema,
  type GoogleDesktopApi,
  type GoogleCredentialView,
  type GoogleCredentialSelection,
} from '@closure/shared-contracts';
import { getDesktopBridge } from './callDesktop';

/** Main owns the picker, secret import and encrypted storage; renderer receives only this reference. */
export async function selectGoogleCredential(
  input: GoogleCredentialSelection,
): Promise<GoogleCredentialView | null> {
  const selection = googleCredentialSelectionSchema.parse(input);
  const result = await (
    getDesktopBridge() as typeof window.closureDesktop & GoogleDesktopApi
  ).settings.selectGoogleCredential(selection);
  if (result === null) return null;
  const view = googleCredentialViewSchema.parse(result);
  if (
    view.identity !== selection.identity ||
    view.project !== selection.project ||
    view.location !== selection.location
  )
    throw new Error('google-credential-selection-changed');
  return view;
}
