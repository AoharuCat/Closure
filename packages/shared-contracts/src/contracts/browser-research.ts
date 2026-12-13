import { z } from 'zod';

/** Host-owned research browser. None of these model arguments grant account/write authority. */
export const browserBackendSchema = z.enum(['chrome', 'edge', 'cloak']);
export type BrowserBackend = z.infer<typeof browserBackendSchema>;
export type BrowserSessionState = 'running' | 'waiting_user' | 'paused' | 'closed' | 'failed';
export interface BrowserOwner {
  projectId: string;
  projectDir: string;
  /** Actual business parent, supplied by the host, never a page/model assertion. */
  parentId: string;
}
export interface BrowserSessionView {
  sessionId: string;
  backend: BrowserBackend;
  state: BrowserSessionState;
  activePageId: string;
  activeFrameId: string;
  pages: { pageId: string; url: string }[];
  handoffReason?: string;
  memoryState: 'live' | 'lost';
  limitations: string[];
}
export const browserTargetSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('accessible'),
      observationId: z.string().min(1),
      role: z.string().min(1).max(80),
      name: z.string().min(1).max(240),
    })
    .strict(),
  z
    .object({ kind: z.literal('ref'), observationId: z.string().min(1), ref: z.string().min(1) })
    .strict(),
  z
    .object({
      kind: z.literal('point'),
      observationId: z.string().min(1),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
    })
    .strict(),
]);
export type BrowserTarget = z.infer<typeof browserTargetSchema>;
const target = browserTargetSchema;
export const browserActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('navigate'), url: z.string().url() }).strict(),
  z.object({ kind: z.literal('back') }).strict(),
  z.object({ kind: z.literal('forward') }).strict(),
  z.object({ kind: z.literal('click'), target }).strict(),
  z.object({ kind: z.literal('double_click'), target }).strict(),
  z.object({ kind: z.literal('hover'), target }).strict(),
  z
    .object({
      kind: z.literal('scroll'),
      target: target.optional(),
      deltaX: z.number().finite().min(-4000).max(4000).default(0),
      deltaY: z.number().finite().min(-4000).max(4000),
    })
    .strict(),
  z.object({ kind: z.literal('type'), target, text: z.string().max(16000) }).strict(),
  z
    .object({
      kind: z.literal('key'),
      target,
      key: z.enum([
        'Enter',
        'Tab',
        'Escape',
        'Backspace',
        'Delete',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'Home',
        'End',
        'PageUp',
        'PageDown',
        'Space',
      ]),
    })
    .strict(),
  z.object({ kind: z.literal('wait'), ms: z.number().int().min(0).max(10000) }).strict(),
  z.object({ kind: z.literal('new_page'), url: z.string().url() }).strict(),
  z.object({ kind: z.literal('select_page'), pageId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('select_frame'), frameId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('close_page'), pageId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('request_handoff'), reason: z.string().min(1).max(1000) }).strict(),
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;
export interface BrowserArtifact {
  /** Project-relative durable artifact, revalidated with pathGuard when opened. */
  path: string;
  sha256: string;
  bytes: number;
}
export interface BrowserScreenshot extends BrowserArtifact {
  mimeType: 'image/png';
  /** Actual PNG pixels. Point targets use these coordinates; runtime maps to CSS viewport/clip. */
  width: number;
  height: number;
  /** Viewport coordinates in CSS pixels; no whole-page downscaling. */
  clip?: { x: number; y: number; width: number; height: number };
}
export interface BrowserElementHint {
  ref: string;
  tag: string;
  role: string;
  name: string;
  bounds: { x: number; y: number; width: number; height: number };
}
export interface WebSnapshotRevision {
  kind: 'web-snapshot';
  schemaVersion: 1;
  projectId: string;
  parentId: string;
  materialId: string;
  sourceId: string;
  revisionId: string;
  sessionId: string;
  observationId: string;
  pageId: string;
  frameId: string;
  url: string;
  pageUrl: string;
  capturedAt: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  scroll: { x: number; y: number };
  actionBefore?: {
    action: BrowserAction;
    beforeObservationId?: string;
    startedAt: string;
    completedAt: string;
  };
  screenshots: BrowserScreenshot[];
  renderedText: BrowserArtifact;
  structure: BrowserArtifact;
  /** Hash of immutable evidence.json (images + structured observation), not a self-hash. */
  evidence: BrowserArtifact;
  manifest: BrowserArtifact;
  originalEvidenceHash: string;
  derivedTextHash: string;
  recipe: { id: 'closure-browser-visible-text'; version: 1 };
  elements: BrowserElementHint[];
  frames: { frameId: string; url: string; name: string }[];
  /** Auxiliary structure/text is untrusted and does not establish visual consumption. */
  limitations: string[];
  networkIssues: { url: string; reason: string }[];
}
export interface BrowserObservationResult {
  session: BrowserSessionView;
  snapshot: WebSnapshotRevision;
  /** Bounded untrusted reading aid. Screenshot consumption remains a separate fact. */
  assistance?: {
    renderedText: string;
    textScope: 'rendered-document-may-include-offscreen';
    truncated: boolean;
    hiddenStructureHints: string[];
  };
}
export const browserObserveOptionsSchema = z
  .object({
    clip: z
      .object({
        x: z.number().nonnegative(),
        y: z.number().nonnegative(),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BrowserObserveOptions = z.infer<typeof browserObserveOptionsSchema>;

/** Agent and Shell share these exact IDs/schemas without importing Shell runtime code. */
export const BROWSER_TOOL_IDS = [
  'browser_start',
  'browser_action',
  'browser_observe',
  'browser_list',
  'browser_close',
] as const;
const browserSessionArgumentSchema = z.object({ sessionId: z.string().uuid() }).strict();
export const browserToolSchemas = {
  browser_start: z
    .object({ url: z.string().url(), backend: browserBackendSchema.optional() })
    .strict(),
  browser_action: z.object({ sessionId: z.string().uuid(), action: browserActionSchema }).strict(),
  browser_observe: browserSessionArgumentSchema
    .extend({ options: browserObserveOptionsSchema.optional() })
    .strict(),
  browser_list: z.object({}).strict(),
  browser_close: browserSessionArgumentSchema,
};
