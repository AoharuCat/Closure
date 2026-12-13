import {
  BROWSER_TOOL_IDS,
  browserActionSchema,
  browserBackendSchema,
  type BrowserAction,
  type BrowserSessionView,
  type BrowserTarget,
  type WebSnapshotRevision,
} from '@closure/shared-contracts/contracts/browser-research';
import { z } from 'zod';
import {
  materialTranscriptEvidenceSchema,
  mediaFrameEvidenceSchema,
  mediaRangeSchema,
  mediaSourceRevisionSchema,
  type MediaFrameEvidence,
} from '@closure/shared-contracts/contracts/media-evidence';
import type { BrowserResearchUiSession } from '@closure/shared-contracts/contracts/browser-research-ui';
import { isToolErrorOutput } from './toolMeta';

export type BrowserToolId = (typeof BROWSER_TOOL_IDS)[number];

export type ToolMediaFrameView = MediaFrameEvidence;

export interface ToolMediaTranscriptRef {
  transcriptRevisionId: string;
  rawArtifact: string;
  mappingArtifact?: string;
}

export interface ToolMediaObservationView {
  source: {
    materialId: string;
    projectId: string;
    revisionId: string;
    sourceByteHash: string;
    sourcePath: string;
    sizeBytes: number;
    durationMs: number;
  };
  sourceStatus: 'current' | 'stale' | 'missing';
  frames: ToolMediaFrameView[];
  overview?: {
    imagePath: string;
    imageHash: string;
    timestampBasis: 'approximate';
  };
  requested?: { startMs: number; endMs: number };
  modalities: readonly ('frames' | 'subtitles')[];
  limitations: string[];
  transcripts: ToolMediaTranscriptRef[];
}

export type MultimodalToolExtract =
  | { kind: 'none' }
  | {
      kind: 'browser';
      toolId: string;
      session?: BrowserSessionView;
      snapshot?: WebSnapshotRevision;
      sessions?: BrowserResearchUiSession[];
      visualAnalysis?: string;
    }
  | {
      kind: 'media';
      toolId: string;
      observation: ToolMediaObservationView;
      visualAnalysis?: string;
    };

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

const BROWSER_TOOL_SET = new Set<string>(BROWSER_TOOL_IDS);

export function isBrowserToolId(toolId: string): toolId is BrowserToolId {
  return BROWSER_TOOL_SET.has(toolId);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tryParseJsonRecord(output: string | undefined): Record<string, unknown> | undefined {
  if (!output || isToolErrorOutput(output)) return undefined;
  const trimmed = output.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

function isBrowserSessionView(value: unknown): value is BrowserSessionView {
  const rec = asRecord(value);
  return Boolean(
    rec &&
      typeof rec.sessionId === 'string' &&
      browserBackendSchema.safeParse(rec.backend).success &&
      z.enum(['running', 'waiting_user', 'paused', 'closed', 'failed']).safeParse(rec.state)
        .success &&
      typeof rec.activePageId === 'string' &&
      typeof rec.activeFrameId === 'string' &&
      (rec.memoryState === 'live' || rec.memoryState === 'lost') &&
      (rec.handoffReason === undefined || typeof rec.handoffReason === 'string') &&
      stringArray.safeParse(rec.limitations).success &&
      z.array(z.object({ pageId: z.string(), url: z.string() })).safeParse(rec.pages).success,
  );
}

const stringArray = z.array(z.string());
const finite = z.number().finite();
const point = z.object({ x: finite, y: finite });
const bounds = point.extend({ width: finite.nonnegative(), height: finite.nonnegative() });
const browserArtifact = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
});
// Browser snapshots are interfaces in shared-contracts; validate the actual shape
// consumed here before treating tool JSON as an immutable observation.
const webSnapshotViewSchema = z.object({
  kind: z.literal('web-snapshot'),
  schemaVersion: z.literal(1),
  projectId: z.string().min(1),
  parentId: z.string().min(1),
  materialId: z.string().min(1),
  sourceId: z.string().min(1),
  revisionId: z.string().min(1),
  sessionId: z.string().min(1),
  observationId: z.string().min(1),
  pageId: z.string(),
  frameId: z.string(),
  url: z.string(),
  pageUrl: z.string(),
  capturedAt: z.string(),
  viewport: z.object({
    width: finite.positive(),
    height: finite.positive(),
    deviceScaleFactor: finite.positive(),
  }),
  scroll: point,
  actionBefore: z
    .object({
      action: browserActionSchema,
      beforeObservationId: z.string().optional(),
      startedAt: z.string(),
      completedAt: z.string(),
    })
    .optional(),
  screenshots: z.array(
    browserArtifact.extend({
      mimeType: z.literal('image/png'),
      width: finite.positive(),
      height: finite.positive(),
      clip: bounds.optional(),
    }),
  ),
  renderedText: browserArtifact,
  structure: browserArtifact,
  evidence: browserArtifact,
  manifest: browserArtifact,
  originalEvidenceHash: z.string(),
  derivedTextHash: z.string(),
  recipe: z.object({ id: z.literal('closure-browser-visible-text'), version: z.literal(1) }),
  elements: z.array(
    z.object({ ref: z.string(), tag: z.string(), role: z.string(), name: z.string(), bounds }),
  ),
  frames: z.array(z.object({ frameId: z.string(), url: z.string(), name: z.string() })),
  limitations: stringArray,
  networkIssues: z.array(z.object({ url: z.string(), reason: z.string() })),
});

function isWebSnapshotRevision(value: unknown): value is WebSnapshotRevision {
  return webSnapshotViewSchema.safeParse(value).success;
}

function parseSessionList(value: unknown): BrowserResearchUiSession[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: BrowserResearchUiSession[] = [];
  for (const item of value) {
    if (isBrowserSessionView(item)) {
      out.push({ session: item });
      continue;
    }
    const rec = asRecord(item);
    if (rec && isBrowserSessionView(rec.session)) {
      out.push({
        session: rec.session,
        snapshot: isWebSnapshotRevision(rec.snapshot) ? rec.snapshot : undefined,
      });
    }
  }
  return out;
}

const mediaObservationViewSchema = z.object({
  source: mediaSourceRevisionSchema,
  sourceStatus: z.enum(['current', 'stale', 'missing']),
  frames: z.array(mediaFrameEvidenceSchema),
  overview: z
    .object({
      imagePath: z.string().min(1),
      imageHash: mediaFrameEvidenceSchema.shape.imageHash,
      timestampBasis: z.literal('approximate'),
    })
    .optional(),
  requested: mediaRangeSchema,
  modalities: z.array(z.enum(['frames', 'subtitles'])),
  limitations: stringArray,
  transcripts: z.array(materialTranscriptEvidenceSchema),
});

function parseMediaObservation(value: unknown): ToolMediaObservationView | undefined {
  const parsed = mediaObservationViewSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const observation = parsed.data;
  if (observation.frames.some((frame) => frame.sourceRevisionId !== observation.source.revisionId))
    return undefined;
  return observation;
}

export function extractMultimodalToolEvidence(result: {
  toolId?: string;
  toolName?: string;
  output?: string;
  metadata?: unknown;
}): MultimodalToolExtract {
  const toolId = result.toolName ?? result.toolId ?? '';
  const meta = asRecord(result.metadata);
  const parsed = tryParseJsonRecord(result.output);

  const visualAnalysis =
    typeof meta?.visualAnalysis === 'string' && meta.visualAnalysis.trim().length > 0
      ? meta.visualAnalysis.trim()
      : typeof parsed?.visualAnalysis === 'string' && parsed.visualAnalysis.trim().length > 0
        ? parsed.visualAnalysis.trim()
        : undefined;

  const sessionCandidate = meta?.browser ?? meta?.session ?? parsed?.session ?? parsed;
  const snapshotCandidate = meta?.webSnapshot ?? meta?.snapshot ?? parsed?.snapshot;
  const sessionsCandidate = meta?.sessions ?? parsed?.sessions;

  const session = isBrowserSessionView(sessionCandidate) ? sessionCandidate : undefined;
  const snapshot = isWebSnapshotRevision(snapshotCandidate) ? snapshotCandidate : undefined;
  const sessions = parseSessionList(sessionsCandidate);

  if (isBrowserToolId(toolId)) {
    return {
      kind: 'browser',
      toolId,
      session,
      snapshot,
      sessions,
      visualAnalysis,
    };
  }

  const observation =
    parseMediaObservation(meta?.mediaObservation ?? meta) ??
    parseMediaObservation(parsed?.mediaObservation ?? parsed);
  if (observation) {
    return {
      kind: 'media',
      toolId,
      observation,
      visualAnalysis,
    };
  }

  return { kind: 'none' };
}

export function formatMediaTimestampMs(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const mmm = String(millis).padStart(3, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}.${mmm}`;
  }
  return `${mm}:${ss}.${mmm}`;
}

export function describeBrowserTarget(target: BrowserTarget, t: TranslateFn): string {
  if (target.kind === 'accessible') {
    return t('agent.multimodal.targetAccessible', { role: target.role, name: target.name });
  }
  if (target.kind === 'ref') {
    return t('agent.multimodal.targetRef', { ref: target.ref });
  }
  return t('agent.multimodal.targetPoint', { x: Math.round(target.x), y: Math.round(target.y) });
}

export function describeBrowserAction(action: BrowserAction, t: TranslateFn): string {
  switch (action.kind) {
    case 'navigate':
      return t('agent.multimodal.action_navigate', { url: compactUrl(action.url) });
    case 'back':
      return t('agent.multimodal.action_back');
    case 'forward':
      return t('agent.multimodal.action_forward');
    case 'click':
      return t('agent.multimodal.action_click', {
        target: describeBrowserTarget(action.target, t),
      });
    case 'double_click':
      return t('agent.multimodal.action_double_click', {
        target: describeBrowserTarget(action.target, t),
      });
    case 'hover':
      return t('agent.multimodal.action_hover', {
        target: describeBrowserTarget(action.target, t),
      });
    case 'scroll':
      return t('agent.multimodal.action_scroll', { deltaY: action.deltaY });
    case 'type': {
      const preview = action.text.length > 24 ? `${action.text.slice(0, 24)}…` : action.text;
      return t('agent.multimodal.action_type', {
        target: describeBrowserTarget(action.target, t),
        text: preview,
      });
    }
    case 'key':
      return t('agent.multimodal.action_key', { key: action.key });
    case 'wait':
      return t('agent.multimodal.action_wait', { ms: action.ms });
    case 'new_page':
      return t('agent.multimodal.action_new_page', { url: compactUrl(action.url) });
    case 'select_page':
      return t('agent.multimodal.action_select_page', { pageId: action.pageId });
    case 'select_frame':
      return t('agent.multimodal.action_select_frame', { frameId: action.frameId });
    case 'close_page':
      return t('agent.multimodal.action_close_page', { pageId: action.pageId });
    case 'request_handoff':
      return t('agent.multimodal.action_request_handoff', { reason: action.reason });
  }
}

export function compactUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    const tail =
      parsed.pathname === '/' && !parsed.search ? '' : `${parsed.pathname}${parsed.search}`;
    const full = `${parsed.host}${tail}`;
    return full.length > 56 ? `${full.slice(0, 55)}…` : full;
  } catch {
    return rawUrl.length > 56 ? `${rawUrl.slice(0, 55)}…` : rawUrl;
  }
}

function baseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.split('/').pop() || filePath;
}

export function activeBrowserUrl(
  session: BrowserSessionView | undefined,
  snapshot: WebSnapshotRevision | undefined,
): string {
  if (snapshot?.url) return snapshot.url;
  if (!session) return '';
  const active = session.pages.find((p) => p.pageId === session.activePageId);
  return active?.url ?? session.pages[0]?.url ?? '';
}

export function multimodalToolHeaderMeta(
  toolId: string,
  extracted: MultimodalToolExtract,
  t: TranslateFn,
): { icon: string; label: string; summary?: string } | null {
  if (extracted.kind === 'browser') {
    const icon =
      toolId === 'browser_observe'
        ? 'visibility'
        : toolId === 'browser_close'
          ? 'close'
          : toolId === 'browser_action' || toolId === 'browser_list'
            ? 'web_asset'
            : 'travel_explore';
    const labelKey = `agent.tool.${toolId}`;
    const translated = t(labelKey);
    const label = translated !== labelKey ? translated : t('agent.multimodal.browserToolFallback');

    let summary: string | undefined;
    if (extracted.session?.state === 'waiting_user' && extracted.session.handoffReason) {
      summary = extracted.session.handoffReason;
    } else if (extracted.snapshot?.actionBefore) {
      const actionLabel = describeBrowserAction(extracted.snapshot.actionBefore.action, t);
      const host = compactUrl(extracted.snapshot.url);
      summary = host ? `${actionLabel} · ${host}` : actionLabel;
    } else if (extracted.snapshot?.url) {
      summary = compactUrl(extracted.snapshot.url);
    } else if (extracted.sessions) {
      summary = t('agent.multimodal.sessionCountSummary', { count: extracted.sessions.length });
    } else if (extracted.session) {
      const url = activeBrowserUrl(extracted.session, undefined);
      summary = url ? compactUrl(url) : undefined;
    }
    return { icon, label, summary };
  }

  if (extracted.kind === 'media') {
    const labelKey = toolId ? `agent.tool.${toolId}` : '';
    const translated = labelKey ? t(labelKey) : '';
    const label =
      labelKey && translated !== labelKey ? translated : t('agent.multimodal.mediaToolLabel');
    const file = baseName(extracted.observation.source.sourcePath);
    const range = extracted.observation.requested
      ? `${formatMediaTimestampMs(extracted.observation.requested.startMs)}–${formatMediaTimestampMs(extracted.observation.requested.endMs)}`
      : t('agent.multimodal.frameCountBadge', { count: extracted.observation.frames.length });
    return {
      icon: 'play_arrow',
      label,
      summary: `${file} · ${range}`,
    };
  }

  return null;
}
