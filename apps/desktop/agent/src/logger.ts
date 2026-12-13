import pino from 'pino';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from './env';
import { createPinoLogSanitizer } from '@closure/shared-contracts/logging/sanitize';
import { LOCAL_LOG_EVENT_NAMES } from '@closure/shared-contracts/logging/eventNames';
import { recordRecentSafeLog } from '@closure/shared-contracts/logging/recentRecords';

const logCodeDirectory =
  typeof __dirname === 'string'
    ? __dirname
    : typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')
      ? path.dirname(fileURLToPath(import.meta.url))
      : undefined;
// The agent is in shell dist/main for the actual desktop CJS bundle; source ESM
// is owned by agent/src. No relative probe into a guessed installation directory.
const logCodeNamespace =
  logCodeDirectory &&
  path.basename(logCodeDirectory) === 'main' &&
  path.basename(path.dirname(logCodeDirectory)) === 'dist'
    ? 'main'
    : 'agent';
const sanitizer = createPinoLogSanitizer({
  appRoots: logCodeDirectory ? [logCodeDirectory] : [],
  eventNames: LOCAL_LOG_EVENT_NAMES,
});
const sanitizeWrite = sanitizer.hooks.streamWrite;
sanitizer.hooks.streamWrite = (line) => {
  const safe = sanitizeWrite(line);
  recordRecentSafeLog(
    JSON.parse(safe) as unknown,
    'agent',
    logCodeDirectory ? logCodeNamespace : null,
  );
  return safe;
};

export const logger = pino({
  ...sanitizer,
  base: null,
  level: env.LOG_LEVEL,
  formatters: {
    level: (label) => ({ level: label }),
  },
});
