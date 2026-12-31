import type { ParseDocumentHandlerDeps } from '../../ipc/toolHandlers/parseDocumentHandlers';
import {
  bindNativeInboxDocumentRead,
  currentNativeInboxDocumentContext,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeInboxDocumentContext';
import { ensureDocumentParserOwnerForProject } from './dialogueHostRegistry';

/** Injected only in Main's parse_document handler. Renderer preparse receives no
 * native context and cannot activate an owner or initiate parser work. */
export const parseNativeInboxDocumentFromMain: NonNullable<
  ParseDocumentHandlerDeps['parseMineruPdf']
> = async (root, file, bytes, abort) => {
  const native = currentNativeInboxDocumentContext();
  const { parseNativeInboxDocumentPdf } = await import('../../research/documentParseService');
  if (!native) return parseNativeInboxDocumentPdf(root, file, bytes, undefined, abort);
  native.assertCurrent();
  await ensureDocumentParserOwnerForProject(root);
  native.assertCurrent();
  const result = await parseNativeInboxDocumentPdf(root, file, bytes, native, abort);
  if (result.ok) {
    if (!result.assertCurrent) throw new Error('native-document-receipt-unavailable');
    bindNativeInboxDocumentRead(result.assertCurrent);
  }
  return result;
};
