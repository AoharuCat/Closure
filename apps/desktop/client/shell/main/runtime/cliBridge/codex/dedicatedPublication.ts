import type { ModelProtocol } from '@closure/shared-contracts';

/** Main-private configuration publication proof. No credential material or grant. */
export interface CodexPublicationSelection {
  protocol: ModelProtocol;
  executable?: string;
  configRef?: string;
}
export interface CodexConfigPublication {
  providerId: string;
  nonce: string;
  before: CodexPublicationSelection;
  after: CodexPublicationSelection | null;
  originalFile: { dev: string; ino: string; size: string; mtimeNs: string };
}
export type CodexPublicationState = 'unpublished' | 'published' | 'uncertain';
export type CodexConfigPublisher = () => void;
/** Only the synchronous main publisher throws this before touching any output. */
export class CodexConfigNotPublishedError extends Error {
  constructor() {
    super('codex-login-stale-selection');
  }
}
