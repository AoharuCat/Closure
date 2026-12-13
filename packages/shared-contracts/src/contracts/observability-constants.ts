export const OBSERVABILITY_POLICY_VERSION = 1;

export const OBSERVABILITY_LIMITS = {
  reportBytes: 64 * 1024,
  files: 5,
  fileBytes: 20 * 1024 * 1024,
  bundleBytes: 25 * 1024 * 1024,
  cacheBytes: 100 * 1024 * 1024,
  queue: 100,
  retentionMs: 7 * 86400_000,
  safeLogRecords: 64,
  applicationFrames: 40,
  safeLogBytes: 64 * 1024,
} as const;
