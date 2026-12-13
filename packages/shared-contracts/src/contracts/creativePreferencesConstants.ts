/**
 * Pure zero-dependency creative preference constants & helpers.
 * Safe for Electron renderer (`browser-index.ts` / `renderer.ts`) without pulling Zod runtime.
 */

export const POST_WRITE_DEPTH_AXES = ['full', 'adaptive'] as const;
export type PostWriteDepthAxis = (typeof POST_WRITE_DEPTH_AXES)[number];

export function extractProjectPostWriteDepth(
  creativePreferences: unknown,
): PostWriteDepthAxis | undefined {
  if (
    !creativePreferences ||
    typeof creativePreferences !== 'object' ||
    Array.isArray(creativePreferences)
  ) {
    return undefined;
  }
  const raw = (creativePreferences as Record<string, unknown>).post_write_depth;
  return raw === 'full' || raw === 'adaptive' ? raw : undefined;
}
