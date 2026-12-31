/**
 * `@closure/storage-engine` (Layer 2) — Zero-Electron filesystem locking,
 * canon shard readers/migration, SQLite repositories, and Hindsight memory store.
 */
export * from './db';
export * from './db/depictionExposureRepository';
export * from './db/macroReviewRepository';
export * from './graphRag/depictionEchoScanner';
export * from './fs/projectWriteLock';
export * from './sync/projectCanonShards';
export * from './sync/projectShardedReader';
export * from './sync/projectShardMigration';
export * from './sync/localProjectRepository';
export * from './runtime/hindsight';
