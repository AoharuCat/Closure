import type Database from 'better-sqlite3';
import { vectorIntegrationDescriptor } from './vectorIntegration';
/** Compatibility diagnostic; dimension is an explicit recipe property, never a readiness witness. */
export function getCurrentCraftVecDim(_db: Database.Database): number | null {
  return vectorIntegrationDescriptor()?.dimension ?? null;
}
