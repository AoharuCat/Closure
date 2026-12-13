import { z } from 'zod';
import { persistedContentRatingTagSchema } from './contentRating';

export const projectType = z.enum(['novel', 'script']);

export const projectTranslationOriginSchema = z.object({
  sourceLanguage: z.string().min(1).max(32),
  sourceProjectId: z.string().min(1).optional(),
  sourceTitle: z.string().min(1).optional(),
  glossaryRef: z.string().min(1).optional(),
  translatedAt: z.string().datetime().optional(),
});
export type ProjectTranslationOrigin = z.infer<typeof projectTranslationOriginSchema>;

export const projectMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: projectType,
  language: z.string().min(1).max(32).optional(),
  translationOrigin: projectTranslationOriginSchema.optional(),
  logline: z.string().optional(),
  synopsis: z.string().optional(),
  genre: z.string().optional(),
  theme: z.string().optional(),
  writing_style: z.string().optional(),
  tone: z.string().optional(),
  cover_image: z.string().optional(),
  project_id: z.string().optional(),
  tags: z.array(z.string().min(1)).optional(),
  content_rating: persistedContentRatingTagSchema.optional(),
  version: z.number().int().nonnegative(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
