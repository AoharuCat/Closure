import { z } from 'zod';
import {
  deepReadingTurnViewSchema,
  type DeepReadingSessionSummary,
  type DeepReadingTurnView,
} from './deepInquiry';

// ── Wave 18C: Reading Engine DAG Contracts (in-place upgrade on `reading_turns`, zero new tables) ──

export const readingDagDerivesKindSchema = z.enum([
  'linear',
  'fork',
  'compare',
  'reread',
  'presuppose',
]);
export type ReadingDagDerivesKind = z.infer<typeof readingDagDerivesKindSchema>;

export const readingDagEdgeKindSchema = z.enum([
  'linear',
  'fork',
  'compare',
  'reread',
  'presuppose',
]);
export type ReadingDagEdgeKind = z.infer<typeof readingDagEdgeKindSchema>;

export const readingDagEdgeSchema = z.object({
  fromTurnId: z.string().min(1),
  toTurnId: z.string().min(1),
  kind: readingDagEdgeKindSchema,
  lens: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
});
export interface ReadingDagEdge {
  fromTurnId: string;
  toTurnId: string;
  kind: ReadingDagEdgeKind;
  lens?: string;
  label?: string;
}

export const readingDagTurnSchema = deepReadingTurnViewSchema.extend({
  parentTurnIds: z.array(z.string().min(1)),
  lens: z.string().min(1).optional(),
  derivesKind: readingDagDerivesKindSchema,
  relationEdges: z.array(readingDagEdgeSchema),
});
export interface ReadingDagTurn extends DeepReadingTurnView {
  parentTurnIds: string[];
  lens?: string;
  derivesKind: ReadingDagDerivesKind;
  relationEdges: ReadingDagEdge[];
}

export const readingDagForkInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  sourceTurnId: z.string().min(1),
  lenses: z.array(z.string().min(1)).min(1).max(6),
  focusPrompt: z.string().optional(),
  pageSpec: z.string().optional(),
});
export interface ReadingDagForkInput {
  projectPath: string;
  sessionId: string;
  sourceTurnId: string;
  lenses: string[];
  focusPrompt?: string;
  pageSpec?: string;
}

export const readingDagCompareInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  parentTurnIds: z.array(z.string().min(1)).min(2).max(8),
  lens: z.string().min(1).optional(),
  focusPrompt: z.string().optional(),
  pageSpec: z.string().optional(),
});
export interface ReadingDagCompareInput {
  projectPath: string;
  sessionId: string;
  parentTurnIds: string[];
  lens?: string;
  focusPrompt?: string;
  pageSpec?: string;
}

export const readingDagRereadInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  sourceTurnId: z.string().min(1),
  lens: z.string().min(1),
  focusPrompt: z.string().optional(),
  pageSpec: z.string().optional(),
});
export interface ReadingDagRereadInput {
  projectPath: string;
  sessionId: string;
  sourceTurnId: string;
  lens: string;
  focusPrompt?: string;
  pageSpec?: string;
}

export const readingDagPresupposeInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  sourceTurnId: z.string().min(1),
  lens: z.string().min(1).optional(),
  focusPrompt: z.string().optional(),
  pageSpec: z.string().optional(),
});
export interface ReadingDagPresupposeInput {
  projectPath: string;
  sessionId: string;
  sourceTurnId: string;
  lens?: string;
  focusPrompt?: string;
  pageSpec?: string;
}

export const readingDagGraphSnapshotSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string(),
  docIds: z.array(z.string()),
  status: z.enum(['active', 'running', 'paused', 'completed', 'interrupted']),
  turnCount: z.number().int().nonnegative(),
  rootTurnIds: z.array(z.string()),
  leafTurnIds: z.array(z.string()),
  lenses: z.array(z.string()),
  forkCount: z.number().int().nonnegative(),
  compareCount: z.number().int().nonnegative(),
  rereadCount: z.number().int().nonnegative(),
  presupposeCount: z.number().int().nonnegative(),
  turns: z.array(readingDagTurnSchema),
  edges: z.array(readingDagEdgeSchema),
  updatedAtMs: z.number(),
});
export interface ReadingDagGraphSnapshot {
  sessionId: string;
  title: string;
  docIds: string[];
  status: DeepReadingSessionSummary['status'];
  turnCount: number;
  rootTurnIds: string[];
  leafTurnIds: string[];
  lenses: string[];
  forkCount: number;
  compareCount: number;
  rereadCount: number;
  presupposeCount: number;
  turns: ReadingDagTurn[];
  edges: ReadingDagEdge[];
  updatedAtMs: number;
}

export interface ActiveReadingGraphOverviewSnapshot {
  readonly projectPath: string;
  readonly activeSessions: readonly ReadingDagGraphSnapshot[];
  readonly totalSessions: number;
  readonly totalTurns: number;
  readonly summaryLines: readonly string[];
}
