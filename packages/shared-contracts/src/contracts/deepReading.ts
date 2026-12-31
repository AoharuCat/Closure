import { z } from 'zod';
import { sessionTrackScopeSchema, type SessionTrackScope } from './effective-rating-track';

export const DEEP_READING_TOOL_IDS = ['deep_reading_start', 'deep_reading_read'] as const;
export type DeepReadingToolId = (typeof DEEP_READING_TOOL_IDS)[number];

export const readingActionKindSchema = z.enum([
  'overview',
  'reconstruct',
  'presuppose',
  'transform',
  'compare',
  'translate',
  'reread',
  'generate',
]);
export type ReadingActionKind = z.infer<typeof readingActionKindSchema>;

export const DEEP_READING_DOC_SOURCES = [
  'project_material',
  'global_material',
  'inbox',
  'research',
  'reference',
  'mineru',
] as const;
export const deepReadingDocSourceSchema = z.enum(DEEP_READING_DOC_SOURCES);
export type DeepReadingDocSource = z.infer<typeof deepReadingDocSourceSchema>;

export const deepReadingStartInputSchema = z.object({
  projectPath: z.string().min(1),
  docIds: z.array(z.string().min(1)).min(1),
  title: z.string().optional(),
  initialAction: readingActionKindSchema.optional(),
  focusPrompt: z.string().optional(),
  sourceSessionId: z.string().optional(),
  requestedTrack: sessionTrackScopeSchema.optional(),
  targetChapterId: z.string().min(1).optional(),
});
export interface DeepReadingStartInput {
  projectPath: string;
  docIds: string[];
  title?: string;
  initialAction?: ReadingActionKind;
  focusPrompt?: string;
  sourceSessionId?: string;
  requestedTrack?: SessionTrackScope;
  targetChapterId?: string;
}

export const deepReadingActionInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  actionKind: readingActionKindSchema,
  pageSpec: z.string().optional(),
  focusPrompt: z.string().optional(),
  compareDocId: z.string().optional(),
});
export interface DeepReadingActionInput {
  projectPath: string;
  sessionId: string;
  actionKind: ReadingActionKind;
  pageSpec?: string;
  focusPrompt?: string;
  compareDocId?: string;
}

export const deepReadingListDocsInputSchema = z.object({
  projectPath: z.string().min(1),
});
export interface DeepReadingListDocsInput {
  projectPath: string;
}

export const deepReadingDocCandidateSchema = z.object({
  docId: z.string().min(1),
  title: z.string(),
  relPath: z.string(),
  source: deepReadingDocSourceSchema,
  pageCount: z.number().int().nonnegative(),
  hasPhysicalPages: z.boolean(),
  materialId: z.string().optional(),
  updatedAtMs: z.number().optional(),
});
export interface DeepReadingDocCandidate {
  docId: string;
  title: string;
  relPath: string;
  source: DeepReadingDocSource;
  pageCount: number;
  hasPhysicalPages: boolean;
  materialId?: string;
  updatedAtMs?: number;
}

export const deepReadingListDocsResultSchema = z.object({
  ok: z.boolean(),
  docs: z.array(deepReadingDocCandidateSchema),
  error: z.string().optional(),
});
export interface DeepReadingListDocsResult {
  ok: boolean;
  docs: DeepReadingDocCandidate[];
  error?: string;
}

export const deepReadingSyncToChatInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  sourceSessionId: z.string().min(1).optional(),
});
export interface DeepReadingSyncToChatInput {
  projectPath: string;
  sessionId: string;
  turnId?: string;
  sourceSessionId?: string;
}

export const deepReadingSyncToChatResultSchema = z.object({
  ok: z.boolean(),
  notified: z.boolean(),
  targetSessionId: z.string().optional(),
  error: z.string().optional(),
});
export interface DeepReadingSyncToChatResult {
  ok: boolean;
  notified: boolean;
  targetSessionId?: string;
  error?: string;
}

export const deepReadingStartToolInputSchema = z.object({
  docIds: z
    .array(z.string().min(1))
    .min(1)
    .max(8)
    .describe(
      'Target document IDs or project-relative paths (e.g. "inbox/notes.md", "inbox/spec.pdf", "mat:...", or document title)',
    ),
  title: z.string().optional().describe('Optional custom title for the deep reading session'),
  focusPrompt: z
    .string()
    .optional()
    .describe('Optional author reading focus, question, or analytical angle'),
  initialAction: readingActionKindSchema
    .optional()
    .describe('Initial /read action kind (defaults to "overview")'),
  requestedTrack: sessionTrackScopeSchema.optional(),
  targetChapterId: z.string().min(1).optional(),
});
export type DeepReadingStartToolInput = z.infer<typeof deepReadingStartToolInputSchema>;

export const deepReadingReadToolInputSchema = z.object({
  sessionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional deep reading session ID. Omit sessionId to list readable deep reading sessions in the current project.',
    ),
  turnId: z
    .string()
    .min(1)
    .optional()
    .describe('Optional specific reading turn ID to inspect in detail'),
  offsetChar: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Optional zero-based character offset for paginating long reading notes'),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(24000)
    .optional()
    .describe('Optional maximum characters to return (500..24000) when paginating reading notes'),
});
export type DeepReadingReadToolInput = z.infer<typeof deepReadingReadToolInputSchema>;
