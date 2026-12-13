import { z } from 'zod';

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const milliseconds = z.number().int().nonnegative();
export const mediaRangeSchema = z
  .object({ startMs: milliseconds, endMs: milliseconds })
  .refine((value) => value.endMs > value.startMs, 'Media ranges must be nonempty');
export type MediaRange = z.infer<typeof mediaRangeSchema>;
export const mediaMappingStatusSchema = z.enum(['exact', 'approximate', 'unanchored']);

export const transcriptCueSchema = z
  .object({
    cueId: z.string().min(1),
    startMs: milliseconds,
    endMs: milliseconds,
    text: z.string().min(1),
    track: z.number().int().optional(),
  })
  .refine((value) => value.endMs >= value.startMs, 'Invalid cue interval');
export const transcriptRevisionSchema = z.object({
  revisionId: digest,
  sourceByteHash: digest,
  transcriptHash: digest,
  format: z.enum(['srt', 'ass', 'vtt']),
  sourceKind: z.enum(['explicit', 'embedded']),
  sourcePath: z.string().min(1).optional(),
  trackId: z.string().nullable(),
  language: z.string().nullable(),
  offsetMs: z.number().int(),
  calibrated: z.boolean(),
  recipe: z.literal('closure-subtitle-cues-v1'),
  cues: z.array(transcriptCueSchema),
  notes: z.array(z.string()),
});
export type TranscriptRevision = z.infer<typeof transcriptRevisionSchema>;
export const derivedTranscriptMappingSchema = z.object({
  revisionId: digest,
  transcriptRevisionId: digest,
  derivedHash: digest,
  recipe: z.literal('closure-subtitle-mapping-v1'),
  mappings: z.array(
    z.object({
      charStart: milliseconds,
      charEnd: milliseconds,
      status: mediaMappingStatusSchema,
      cueIds: z.array(z.string()),
      scope: z.enum(['span', 'document', 'none']),
    }),
  ),
});
export type DerivedTranscriptMapping = z.infer<typeof derivedTranscriptMappingSchema>;

/** Small reference stored in existing quality_json; immutable cue bytes live with the material. */
export const materialTranscriptEvidenceSchema = z.object({
  transcriptRevisionId: digest,
  sourceByteHash: digest,
  transcriptHash: digest,
  rawArtifact: z.string().min(1),
  mappingArtifact: z.string().min(1).optional(),
  derivedHash: digest.optional(),
});
export type MaterialTranscriptEvidence = z.infer<typeof materialTranscriptEvidenceSchema>;

export const LOCAL_VIDEO_FORMATS = ['mp4', 'mkv', 'webm', 'mov', 'm4v'] as const;
export const LOCAL_VIDEO_MAX_FILE_BYTES = 512 * 1024 * 1024;
export const MEDIA_IMAGE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const mediaLimitsSchema = z.object({
  /** Video input only; subtitle/text read limits are independent. */
  maxBytes: z.number().int().positive().max(LOCAL_VIDEO_MAX_FILE_BYTES),
  /** Total image output of one observation; never expands image transport limits. */
  maxOutputBytes: z.number().int().positive().max(MEDIA_IMAGE_MAX_OUTPUT_BYTES),
  maxDurationMs: z.number().int().positive(),
  maxFrames: z.number().int().positive().max(256),
  deadlineMs: z.number().int().positive().max(600_000),
});
export type MediaLimits = z.infer<typeof mediaLimitsSchema>;
export const DEFAULT_MEDIA_LIMITS: MediaLimits = {
  maxBytes: LOCAL_VIDEO_MAX_FILE_BYTES,
  maxOutputBytes: MEDIA_IMAGE_MAX_OUTPUT_BYTES,
  maxDurationMs: 30 * 60 * 1000,
  maxFrames: 12,
  deadlineMs: 90_000,
};
export const mediaObserveInputSchema = z
  .object({
    materialId: z.string().regex(/^mat-[0-9a-f]{12}$/),
    range: mediaRangeSchema,
    mode: z.enum(['frames', 'overview']),
    timesMs: z.array(milliseconds).min(1).max(256).optional(),
    crop: z
      .object({
        x: milliseconds,
        y: milliseconds,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .optional(),
  })
  .strict();
export const mediaSubtitlesInputSchema = z
  .object({
    materialId: z.string().regex(/^mat-[0-9a-f]{12}$/),
    range: mediaRangeSchema,
    transcriptRevisionId: digest.optional(),
    maxCues: z.number().int().positive().max(10_000),
    maxBytes: z
      .number()
      .int()
      .positive()
      .max(50 * 1024 * 1024),
  })
  .strict();
export const mediaStreamSchema = z.object({
  index: z.number().int().nonnegative(),
  type: z.enum(['video', 'audio', 'subtitle', 'other']),
  codec: z.string(),
  language: z.string().nullable(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  timeBase: z.string().optional(),
});
export const mediaSourceRevisionSchema = z.object({
  materialId: z.string().regex(/^mat-[0-9a-f]{12}$/),
  projectId: z.string().min(1),
  revisionId: digest,
  sourceByteHash: digest,
  sourcePath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  durationMs: milliseconds,
  clockOriginSeconds: z.number(),
  streams: z.array(mediaStreamSchema),
  recipe: z.literal('closure-local-media-v1'),
});
export type MediaSourceRevision = z.infer<typeof mediaSourceRevisionSchema>;
export const materialMediaEvidenceSchema = z.object({
  revisionId: digest,
  sourceByteHash: digest,
  manifestArtifact: z.string().min(1),
  viewRevisionId: digest,
  viewArtifact: z.string().min(1),
});
export type MaterialMediaEvidence = z.infer<typeof materialMediaEvidenceSchema>;
export const mediaFrameEvidenceSchema = z.object({
  frameId: z.string().min(1),
  sourceRevisionId: digest,
  requestedMs: milliseconds,
  actualMs: milliseconds,
  timestampBasis: z.literal('decoded-pts'),
  imageHash: digest,
  decodedPtsSeconds: z.number(),
  imagePath: z.string().min(1),
  mimeType: z.literal('image/png'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  crop: z
    .object({
      x: milliseconds,
      y: milliseconds,
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .optional(),
});
export type MediaFrameEvidence = z.infer<typeof mediaFrameEvidenceSchema>;
export interface MediaObservation {
  source: MediaSourceRevision;
  sourceStatus: 'current' | 'stale' | 'missing';
  frames: MediaFrameEvidence[];
  overview?: {
    imagePath: string;
    imageHash: string;
    timestampBasis: 'approximate';
    provenance: unknown;
  };
  requested: MediaRange;
  modalities: readonly ('frames' | 'subtitles')[];
  limitations: string[];
  transcripts: MaterialTranscriptEvidence[];
}
