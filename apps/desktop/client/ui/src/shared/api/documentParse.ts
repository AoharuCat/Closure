import { bindDesktop } from './callDesktop';

const UNAVAILABLE = 'desktop bridge unavailable';

export const getDocumentParseState = bindDesktop('research', 'getDocumentParseState', UNAVAILABLE);
export const runDocumentParseAction = bindDesktop(
  'research',
  'runDocumentParseAction',
  UNAVAILABLE,
);
export const getDocumentParseAsset = bindDesktop('research', 'getDocumentParseAsset', UNAVAILABLE);
