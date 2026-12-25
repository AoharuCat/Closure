import {
  contentRatingObservationSchema,
  contentRatingSourceSchema,
  isReusableSourceContentRating,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { NativeContentRatingStore } from './nativeContentRatingTypes';
import { nativeContentRatingCandidateObservationSchema } from './nativeContentRatingTypes';

/** Installed only by hostSchema's owner; no second database or startup path. */
export const NATIVE_CONTENT_RATING_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS closure_pi_content_ratings (
    observation_id TEXT PRIMARY KEY,
    cache_key TEXT NOT NULL,
    binding_json TEXT NOT NULL,
    observation_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('current','unknown','stale','error')),
    coverage_complete INTEGER NOT NULL CHECK (coverage_complete IN (0,1)),
    operation_id TEXT NOT NULL,
    budget_ref TEXT NOT NULL,
    cancel_generation INTEGER NOT NULL CHECK (cancel_generation >= 0),
    created_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_pi_content_ratings_cache
    ON closure_pi_content_ratings(cache_key,created_at_ms DESC)
    WHERE status='current' AND coverage_complete=1`,
  `CREATE INDEX IF NOT EXISTS closure_pi_content_ratings_reusable_source
    ON closure_pi_content_ratings(
      (CASE WHEN json_valid(observation_json) THEN json_extract(observation_json,'$.source.domain') ELSE NULL END),
      (CASE WHEN json_valid(observation_json) THEN json_extract(observation_json,'$.source.sourceId') ELSE NULL END),
      (CASE WHEN json_valid(observation_json) THEN json_extract(observation_json,'$.rubricVersion') ELSE NULL END),
      created_at_ms DESC
    )
    WHERE status='current' AND coverage_complete=1`,
  `CREATE TABLE IF NOT EXISTS closure_pi_candidate_content_ratings (
    observation_id TEXT PRIMARY KEY,
    cache_key TEXT NOT NULL,
    binding_json TEXT NOT NULL,
    observation_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('current','unknown','stale','error')),
    coverage_complete INTEGER NOT NULL CHECK (coverage_complete IN (0,1)),
    operation_id TEXT NOT NULL,
    budget_ref TEXT NOT NULL,
    cancel_generation INTEGER NOT NULL CHECK (cancel_generation >= 0),
    candidate_id TEXT NOT NULL,
    candidate_revision TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_pi_candidate_content_ratings_cache
    ON closure_pi_candidate_content_ratings(cache_key,created_at_ms DESC)
    WHERE status='current' AND coverage_complete=1`,
] as const;

export function installNativeContentRatingSchema(tx: BetterSqliteTransactionContext): void {
  for (const sql of NATIVE_CONTENT_RATING_SCHEMA) tx.execSync(sql);
}

/** The host supplies its queued/fenced transaction runner. No transaction is held over model waiting. */
export function createNativeContentRatingStore(
  run: <T>(fn: (tx: BetterSqliteTransactionContext) => T) => Promise<T>,
): NativeContentRatingStore {
  return {
    read: (cacheKey) =>
      run((tx) => {
        const row = tx.getSync<{
          cache_key: string;
          binding_json: string;
          observation_json: string;
          operation_id: string;
          budget_ref: string;
          cancel_generation: number;
          created_at_ms: number;
        }>(
          `SELECT cache_key,binding_json,observation_json,operation_id,budget_ref,cancel_generation,created_at_ms
         FROM closure_pi_content_ratings WHERE cache_key=? AND status='current' AND coverage_complete=1
         ORDER BY created_at_ms DESC,observation_id DESC LIMIT 1`,
          cacheKey,
        );
        if (!row) return undefined;
        const observation = contentRatingObservationSchema.parse(JSON.parse(row.observation_json));
        if (observation.status !== 'current' || !observation.coverage.complete)
          throw new Error('content-rating-cache-row-inconsistent');
        return {
          cacheKey: row.cache_key,
          bindingJson: row.binding_json,
          observation,
          operationId: row.operation_id,
          budgetRef: row.budget_ref,
          cancelGeneration: row.cancel_generation,
          createdAtMs: row.created_at_ms,
        };
      }),
    readReusableSource: (input) =>
      run((tx) => {
        const parsedSource = contentRatingSourceSchema.safeParse(input.source);
        if (!parsedSource.success || !input.contentHash || !input.rubricVersion) return undefined;
        const rows = tx.allSync<{
          cache_key: string;
          binding_json: string;
          observation_json: string;
          operation_id: string;
          budget_ref: string;
          cancel_generation: number;
          created_at_ms: number;
        }>(
          `SELECT cache_key,binding_json,observation_json,operation_id,budget_ref,cancel_generation,created_at_ms
         FROM closure_pi_content_ratings
         WHERE status='current' AND coverage_complete=1
           AND (CASE WHEN json_valid(observation_json) THEN json_extract(observation_json,'$.source.domain') ELSE NULL END)=?
           AND (CASE WHEN json_valid(observation_json) THEN json_extract(observation_json,'$.source.sourceId') ELSE NULL END)=?
           AND (CASE WHEN json_valid(observation_json) THEN json_extract(observation_json,'$.rubricVersion') ELSE NULL END)=?
         ORDER BY created_at_ms DESC,observation_id DESC LIMIT 32`,
          parsedSource.data.domain,
          parsedSource.data.sourceId,
          input.rubricVersion,
        );
        for (const row of rows) {
          const observation = contentRatingObservationSchema.parse(
            JSON.parse(row.observation_json),
          );
          if (
            isReusableSourceContentRating(observation, {
              source: parsedSource.data,
              contentHash: input.contentHash,
              rubricVersion: input.rubricVersion,
            })
          ) {
            return {
              cacheKey: row.cache_key,
              bindingJson: row.binding_json,
              observation,
              operationId: row.operation_id,
              budgetRef: row.budget_ref,
              cancelGeneration: row.cancel_generation,
              createdAtMs: row.created_at_ms,
            };
          }
        }
        return undefined;
      }),
    append: (record) =>
      run((tx) => {
        const observation = contentRatingObservationSchema.parse(record.observation);
        tx.runSync(
          `INSERT INTO closure_pi_content_ratings
        (observation_id,cache_key,binding_json,observation_json,status,coverage_complete,operation_id,budget_ref,cancel_generation,created_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`,
          observation.id,
          record.cacheKey,
          record.bindingJson,
          JSON.stringify(observation),
          observation.status,
          observation.coverage.complete ? 1 : 0,
          record.operationId,
          record.budgetRef,
          record.cancelGeneration,
          record.createdAtMs,
        );
      }),
    readCandidate: (cacheKey) =>
      run((tx) => {
        const row = tx.getSync<{
          cache_key: string;
          binding_json: string;
          observation_json: string;
          operation_id: string;
          budget_ref: string;
          cancel_generation: number;
          candidate_id: string;
          candidate_revision: string;
          payload_sha256: string;
          created_at_ms: number;
        }>(
          `SELECT cache_key,binding_json,observation_json,operation_id,budget_ref,cancel_generation,
         candidate_id,candidate_revision,payload_sha256,created_at_ms FROM closure_pi_candidate_content_ratings
         WHERE cache_key=? AND status='current' AND coverage_complete=1
         ORDER BY created_at_ms DESC,observation_id DESC LIMIT 1`,
          cacheKey,
        );
        if (!row) return undefined;
        const observation = nativeContentRatingCandidateObservationSchema.parse(
          JSON.parse(row.observation_json),
        );
        const target = observation.target;
        if (
          observation.status !== 'current' ||
          !observation.coverage.complete ||
          target.operationId !== row.operation_id ||
          target.candidateId !== row.candidate_id ||
          target.candidateRevision !== row.candidate_revision ||
          target.payloadSha256 !== row.payload_sha256
        )
          throw new Error('candidate-content-rating-cache-row-inconsistent');
        return {
          cacheKey: row.cache_key,
          bindingJson: row.binding_json,
          observation,
          operationId: row.operation_id,
          budgetRef: row.budget_ref,
          cancelGeneration: row.cancel_generation,
          createdAtMs: row.created_at_ms,
        };
      }),
    appendCandidate: (record) =>
      run((tx) => {
        const observation = nativeContentRatingCandidateObservationSchema.parse(record.observation);
        const target = observation.target;
        if (target.operationId !== record.operationId)
          throw new Error('candidate-content-rating-operation-mismatch');
        tx.runSync(
          `INSERT INTO closure_pi_candidate_content_ratings
        (observation_id,cache_key,binding_json,observation_json,status,coverage_complete,operation_id,budget_ref,
         cancel_generation,candidate_id,candidate_revision,payload_sha256,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          observation.id,
          record.cacheKey,
          record.bindingJson,
          JSON.stringify(observation),
          observation.status,
          observation.coverage.complete ? 1 : 0,
          record.operationId,
          record.budgetRef,
          record.cancelGeneration,
          target.candidateId,
          target.candidateRevision,
          target.payloadSha256,
          record.createdAtMs,
        );
      }),
  };
}
