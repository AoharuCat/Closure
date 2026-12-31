import { getDb } from './index';

export const SOURCE_BASIS_MAX_REFS = 4096;
export const REPLAY_BASIS_JSON_MAX_CHARS = 4 * 1024 * 1024;
export const REPLAY_TOTAL_REF_CAP = 4096;
export const DERIVED_BASIS_REPLAY_DEPTH_CAP = 4;

export interface ChapterSummaryGenerationRow {
  episodeId: string;
  generation: number | null;
  basisJson: string | null;
  summaryJson: string;
}

export function readChapterSummaryGeneration(
  projectId: string,
  episodeId: string,
): ChapterSummaryGenerationRow | undefined {
  const row = getDb()
    .prepare(
      'SELECT episode_id, generation, basis_json, summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
    )
    .get(projectId, episodeId) as
    | { episode_id: string; generation: number | null; basis_json: string | null; summary: string }
    | undefined;
  if (row === undefined) return undefined;
  return {
    episodeId: row.episode_id,
    generation: row.generation,
    basisJson: row.basis_json,
    summaryJson: row.summary,
  };
}
