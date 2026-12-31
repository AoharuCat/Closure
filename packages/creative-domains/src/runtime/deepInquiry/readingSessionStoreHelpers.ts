import type {
  DeepReadingSessionSummary,
  EffectiveRatingTrack,
  ReadingActionKind,
} from '@closure/shared-contracts';

export interface ReadingSessionRow {
  session_id: string;
  project_path: string;
  slug: string;
  title: string;
  doc_ids_json: string;
  status: DeepReadingSessionSummary['status'];
  current_action: ReadingActionKind | null;
  turn_count: number;
  artifact_dir_rel_path: string;
  focus_prompt: string | null;
  source_session_id?: string | null;
  rating_track?: EffectiveRatingTrack | null;
  target_chapter_id?: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export function rowToReadingSession(
  row: ReadingSessionRow,
  parseDocIds: (raw: string) => string[],
): DeepReadingSessionSummary {
  const sourceSessionId = row.source_session_id?.trim() ? row.source_session_id.trim() : undefined;
  return {
    sessionId: row.session_id,
    projectPath: row.project_path,
    slug: row.slug,
    title: row.title,
    docIds: parseDocIds(row.doc_ids_json),
    status: row.status,
    ...(row.current_action !== null ? { currentAction: row.current_action } : {}),
    turnCount: row.turn_count,
    artifactDirRelPath: row.artifact_dir_rel_path,
    ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
    ...(row.rating_track ? { ratingTrack: row.rating_track } : {}),
    ...(row.target_chapter_id ? { targetChapterId: row.target_chapter_id } : {}),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}
