import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

/**
 * Single source of truth for resolving whether a project (and optional chapter
 * readContext) is authorized to access/author `adult_only` craft KB items.
 *
 * Fail-closed: missing projectDir, `00000` showcase sandbox, unreadable files,
 * or `public_serialized` projects always resolve to `false` (`'general'` track only).
 */
export function resolveProjectAllowAdult(
  projectDir: string | undefined,
  readContext?: unknown,
): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (isShowcaseSandboxTarget(projectDir)) return false;
  return resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
}
