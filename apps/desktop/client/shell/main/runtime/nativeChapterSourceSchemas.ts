import { z } from 'zod';
import { nativeConsumedFileStateSchema } from '@closure/storage-engine/fs/nativeConsumedFiles';

export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const creativeSourceSchema = z
  .object({
    fieldVersion: z.number().int().nonnegative(),
    valueSha256: sha256,
    locked: z.boolean(),
    present: z.boolean(),
  })
  .strict();
const worldSourceSchema = z.object({ valueSha256: sha256 }).strict();
const chapterSourceSchema = z
  .object({
    fileSha256: sha256.nullable(),
    chaptersSha256: sha256,
    decisionsSha256: sha256,
    fileSource: nativeConsumedFileStateSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.fileSource === undefined || value.fileSource.sha256 === value.fileSha256,
    'chapter file witness mismatch',
  );
const overviewSourceSchema = z.object({ overviewSha256: sha256, immutable: sha256 }).strict();
const targetSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('creative-field'),
      field: z.string().min(1),
      before: creativeSourceSchema,
      after: creativeSourceSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('world-project'),
      projectId: z.string().min(1),
      before: worldSourceSchema,
      after: worldSourceSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('chapter-source'),
      chapterId: z.string().min(1),
      relativePath: z.string().min(1).max(4096),
      before: chapterSourceSchema,
      after: chapterSourceSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('project-document'),
      before: nativeConsumedFileStateSchema,
      after: nativeConsumedFileStateSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('project-meta'),
      before: overviewSourceSchema,
      after: overviewSourceSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('story-decisions'),
      before: z.object({ decisionsSha256: sha256 }).strict(),
      after: z.object({ decisionsSha256: sha256 }).strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('setting-file'),
      settingId: z.string().min(1),
      relativePath: z.string().min(1).max(4096),
      before: nativeConsumedFileStateSchema,
      after: nativeConsumedFileStateSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('author-profile'),
      targetSha256: sha256,
      before: nativeConsumedFileStateSchema,
      after: nativeConsumedFileStateSchema,
    })
    .strict(),
]);
export const nativeChapterSourceMutationSchema = z
  .object({
    version: z.literal(1),
    targets: z.array(targetSchema).min(1).max(512),
  })
  .strict()
  .superRefine((mutation, ctx) => {
    const keys = mutation.targets.map(nativeChapterSourceTargetIdentity);
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate source target' });
  });
export type NativeChapterCreativeSource = z.infer<typeof creativeSourceSchema>;
export type NativeChapterSourceMutation = z.infer<typeof nativeChapterSourceMutationSchema>;
export type NativeChapterSourceTarget = NativeChapterSourceMutation['targets'][number];

export function nativeChapterSourceTargetIdentity(target: NativeChapterSourceTarget): string {
  switch (target.kind) {
    case 'creative-field':
      return `field:${target.field}`;
    case 'world-project':
      return `world:${target.projectId}`;
    case 'chapter-source':
      return `chapter:${target.chapterId}:${target.relativePath}`;
    case 'setting-file':
      return `setting:${target.settingId}:${target.relativePath}`;
    case 'author-profile':
      return `profile:${target.targetSha256}`;
    case 'project-document':
      return 'document:project.yaml';
    case 'project-meta':
      return 'meta:overview';
    case 'story-decisions':
      return 'novel:story-decisions';
  }
}
