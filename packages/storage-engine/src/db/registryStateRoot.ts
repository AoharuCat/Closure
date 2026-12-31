import path from 'node:path';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

/**
 * Resolve, but never initialize, the per-user registry-state root. Registry
 * initialization remains owned by db/index.ts; this pure seam exists so the
 * global-material native journal can live outside mutable material content.
 */
export function resolveRegistryStateRoot(): string {
  return path.join(resolveClosureDataDir(), 'data');
}
