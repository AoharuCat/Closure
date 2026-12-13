import { z } from 'zod';
import { sameWorkIdentity, sourceProjectIdentitySchema, sourceRefSchema } from './source-lifecycle';
import { SOURCE_UPDATE_PAGE_MAX_BYTES } from './source-update-ui';

export type SourceUpdateCatalogWork = z.infer<typeof sourceProjectIdentitySchema>;

const id = z.string().min(1).max(256);
const chapterId = id.refine(
  (value) =>
    value !== '.' &&
    value !== '..' &&
    !/[\\/:]/.test(value) &&
    [...value].every((character) => character.charCodeAt(0) >= 0x20),
  'invalid chapter identity',
);
const state = z.strictObject({
  status: z.enum(['current', 'stale', 'partial', 'missing', 'unverified', 'unavailable']),
  reason: z.string().max(256).optional(),
  detail: z.string().max(4096).optional(),
});
export const sourceUpdateCatalogInputSchema = z.strictObject({
  projectPath: z.string().min(1).max(4096),
  chapterIds: z
    .array(chapterId)
    .min(1)
    .max(32)
    .refine((values) => new Set(values).size === values.length, 'duplicate chapter'),
});
export type SourceUpdateCatalogInput = z.infer<typeof sourceUpdateCatalogInputSchema>;
export const sourceUpdateCatalogRowSchema = z.strictObject({
  chapterId,
  episodeId: id.optional(),
  episodeIndex: z.number().int().nonnegative().safe().optional(),
  source: sourceRefSchema.optional(),
  sourceState: state,
  world: state,
  summary: state,
  index: state,
  promise: state.optional(),
  arc: state.optional(),
  mention: state.optional(),
  storySync: state.optional(),
  atlas: state.optional(),
  worldSim: state.optional(),
});
export type SourceUpdateCatalogRow = z.infer<typeof sourceUpdateCatalogRowSchema>;

/** Lightweight shared notice item for stale chapters (Shell / UI / Leader prompt injection). */
export const staleChapterNoticeItemSchema = z.strictObject({
  chapterId,
  episodeId: id.optional(),
  title: z.string().max(512).optional(),
  staleReasons: z.array(z.string().min(1).max(256)).max(32),
  updatedAt: z.number().int().nonnegative().safe(),
});
export type StaleChapterNoticeItem = z.infer<typeof staleChapterNoticeItemSchema>;
export const sourceUpdateCatalogResultSchema = z
  .strictObject({
    projectPath: z.string().min(1).max(4096),
    work: sourceProjectIdentitySchema,
    items: z.array(sourceUpdateCatalogRowSchema).max(32),
    checkedAtMs: z.number().int().nonnegative().safe(),
  })
  .superRefine((result, ctx) => {
    if (new Set(result.items.map((item) => item.chapterId)).size !== result.items.length) {
      ctx.addIssue({ code: 'custom', message: 'duplicate catalog row' });
    }
    for (const item of result.items) {
      if (
        item.source &&
        (item.source.domain !== 'chapter-file' ||
          item.source.sourceId !== item.chapterId ||
          !sameWorkIdentity(item.source.work, result.work) ||
          item.source.clock !== 'chapter-file-sha' ||
          item.source.revision === undefined ||
          !/^[a-f0-9]{64}$/.test(item.source.revision))
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'catalog source must be exact versioned same-work chapter',
        });
      }
      if (item.sourceState.status === 'current' && !item.source) {
        ctx.addIssue({ code: 'custom', message: 'readable source requires its real reference' });
      }
    }
  });
export type SourceUpdateCatalogResult = z.infer<typeof sourceUpdateCatalogResultSchema>;

export function parseSourceUpdateCatalog(
  input: SourceUpdateCatalogInput,
  raw: unknown,
): SourceUpdateCatalogResult {
  const serialized = JSON.stringify(raw);
  if (
    serialized === undefined ||
    new TextEncoder().encode(serialized).byteLength > SOURCE_UPDATE_PAGE_MAX_BYTES
  ) {
    throw new Error('source-update:catalog-response-too-large');
  }
  const result = sourceUpdateCatalogResultSchema.parse(raw);
  if (
    result.projectPath !== input.projectPath ||
    result.items.length !== input.chapterIds.length ||
    result.items.some((item, index) => item.chapterId !== input.chapterIds[index])
  ) {
    throw new Error('source-update:catalog-response-mismatch');
  }
  return result;
}
