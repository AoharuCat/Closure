import path from 'node:path';

/** Persistent embedded story-world graph database path inside Electron userData.
 * Tests may pass any custom directory, file path or ':memory:' directly. */
export function sdkNwmGraphsDbPath(input: string | { userDataPath: string }): string {
  const userDataPath = typeof input === 'string' ? input : input.userDataPath;
  return path.join(userDataPath, 'sdk-nwm', 'graphs.sqlite');
}
