import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type {
  PiNativeSessionHistoryInput,
  PiNativeSessionHistoryResult,
} from '@closure/shared-contracts';
import {
  assertSafePath,
  assertWithinProject,
  normalizeProjectKey,
} from '@closure/shell-core/core/pathGuard';
import {
  collectRefusalRollbackOmittedIdsFromRows,
  REFUSAL_ROLLBACK_OMIT_KIND,
} from './dialogueHost/refusalTurnRollback';

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function numericId(value: unknown): number {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
    throw new Error('native-presentation-id-invalid');
  return id;
}
function record(value: string): RecordValue {
  const parsed: unknown = JSON.parse(value);
  if (!object(parsed)) throw new Error('native-presentation-record-invalid');
  return parsed;
}

/** Display-only committed facts. Never opens/reconciles a harness or acquires native authority. */
export async function readSessionPresentationHistory(
  input: PiNativeSessionHistoryInput,
): Promise<PiNativeSessionHistoryResult> {
  if (input.abort?.aborted) return { status: 'aborted' };
  let db: Database.Database | undefined;
  try {
    assertSafePath(input.projectPath);
    const projectPath = realpathSync.native(path.resolve(input.projectPath));
    const file = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    assertWithinProject(projectPath, file);
    if (!existsSync(file)) return { status: 'error', error: 'native-session-missing' };
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !input.sessionId)
      throw new Error('native-presentation-input-invalid');
    db = openManagedSqliteDatabase(file, { readonly: true });
    db.exec('BEGIN'); // One read snapshot spans mapping, branch cutoffs, entries and task outcomes.
    const projectKey = normalizeProjectKey(projectPath);
    const mappings = (
      db
        .prepare(
          "SELECT project_path,conversation_id FROM closure_pi_session_map WHERE map_kind IN ('session','child') AND business_id = ?",
        )
        .all(input.sessionId) as { project_path: string; conversation_id: string }[]
    ).filter((mapping) => {
      if (normalizeProjectKey(mapping.project_path) === projectKey) return true;
      // Windows may persist an 8.3 directory alias. Match the same allowed physical root only.
      try {
        assertSafePath(mapping.project_path);
        return (
          normalizeProjectKey(realpathSync.native(path.resolve(mapping.project_path))) ===
          projectKey
        );
      } catch {
        return false;
      }
    });
    if (mappings.length !== 1)
      throw new Error(mappings.length ? 'native-session-map-ambiguous' : 'native-session-missing');
    const conversationId = String(numericId(mappings[0].conversation_id));
    let upper = Number.MAX_SAFE_INTEGER;
    if (input.cursor !== undefined) {
      const cursor: unknown = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
      if (
        !object(cursor) ||
        cursor.projectKey !== projectKey ||
        cursor.conversationId !== conversationId
      )
        throw new Error('native-presentation-cursor-invalid');
      upper = numericId(cursor.after) - 1;
    }
    const entries: { entryId: string; raw: RecordValue }[] = [];
    const omittedEntryIds = new Set<string>();
    let current = Number(conversationId);
    const visited = new Set<number>();
    // Match the pinned Durable storage's fork-aware newest-first inclusive parent cutoff.
    while (entries.length <= limit) {
      if (visited.has(current) || visited.size >= 64)
        throw new Error('native-presentation-ancestry-invalid');
      visited.add(current);
      const row = db.prepare('SELECT record FROM conversations WHERE id = ?').get(current) as
        | { record: string }
        | undefined;
      if (!row) throw new Error('native-session-conversation-missing');
      const conversation = record(row.record);
      if (numericId(conversation.id) !== current)
        throw new Error('native-presentation-record-invalid');
      const omitRows = db
        .prepare(
          "SELECT record FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = ?",
        )
        .all(current, REFUSAL_ROLLBACK_OMIT_KIND) as { record: string }[];
      collectRefusalRollbackOmittedIdsFromRows(omitRows, omittedEntryIds);
      let batchUpper = upper;
      while (entries.length <= limit) {
        const batchSize = limit + 1 - entries.length;
        const rows = db
          .prepare(
            'SELECT id,record FROM entries WHERE conversation_id = ? AND id <= ? ORDER BY id DESC LIMIT ?',
          )
          .all(current, batchUpper, batchSize) as { id: number; record: string }[];
        if (rows.length === 0) break;
        for (const entry of rows) {
          const raw = record(entry.record);
          if (numericId(raw.id) !== entry.id || numericId(raw.conversationId) !== current)
            throw new Error('native-presentation-record-invalid');
          if (raw.kind === REFUSAL_ROLLBACK_OMIT_KIND || omittedEntryIds.has(String(entry.id)))
            continue;
          if (raw.byTaskId !== undefined) {
            const taskId = numericId(raw.byTaskId);
            const taskRow = db.prepare('SELECT record FROM tasks WHERE id = ?').get(taskId) as
              | { record: string }
              | undefined;
            if (taskRow) {
              const task = record(taskRow.record);
              if (numericId(task.id) !== taskId || numericId(task.conversationId) !== current)
                throw new Error('native-presentation-task-invalid');
              raw.presentationTask = task;
            }
          }
          entries.push({ entryId: String(entry.id), raw });
        }
        if (rows.length < batchSize) break;
        batchUpper = rows[rows.length - 1].id - 1;
        if (batchUpper < 1) break;
      }
      if (entries.length > limit || conversation.parent === undefined) break;
      if (!object(conversation.parent)) throw new Error('native-presentation-ancestry-invalid');
      upper = Math.min(upper, numericId(conversation.parent.at));
      current = numericId(conversation.parent.conversationId);
    }
    const next = entries.length > limit ? entries[limit - 1].entryId : undefined;
    const page = entries.slice(0, limit).reverse();
    db.exec('COMMIT');
    if (input.abort?.aborted) return { status: 'aborted' };
    return {
      status: 'ok',
      sessionId: input.sessionId,
      conversationId,
      entries: page,
      ...(next === undefined
        ? {}
        : {
            nextCursor: Buffer.from(
              JSON.stringify({ projectKey, conversationId, after: Number(next) }),
            ).toString('base64url'),
          }),
    };
  } catch (error) {
    const code =
      error instanceof Error &&
      /^(native-presentation|native-session)-[a-z0-9-]+$/.test(error.message)
        ? error.message
        : 'native-presentation-history-unavailable';
    return { status: 'error', error: code };
  } finally {
    db?.close();
  }
}
