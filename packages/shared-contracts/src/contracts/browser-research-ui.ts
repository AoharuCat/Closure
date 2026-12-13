import { z } from 'zod';
import type { BrowserSessionView, WebSnapshotRevision } from './browser-research';

/** Renderer selects an existing session; its owner is resolved in main, never supplied here. */
export const browserResearchListRequestSchema = z
  .object({ projectPath: z.string().min(1) })
  .strict();
export const browserResearchControlRequestSchema = browserResearchListRequestSchema
  .extend({
    sessionId: z.string().uuid(),
    command: z.enum(['takeover', 'resume', 'close']),
  })
  .strict();
export type BrowserResearchListRequest = z.infer<typeof browserResearchListRequestSchema>;
export type BrowserResearchControlRequest = z.infer<typeof browserResearchControlRequestSchema>;
export interface BrowserResearchUiSession {
  session: BrowserSessionView;
  snapshot?: WebSnapshotRevision;
}
export interface BrowserResearchListResult {
  sessions: BrowserResearchUiSession[];
}
export type BrowserResearchControlResult = BrowserResearchUiSession;
