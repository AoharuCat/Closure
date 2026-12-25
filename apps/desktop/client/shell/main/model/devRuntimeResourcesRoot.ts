import { app } from 'electron';
import { statSync } from 'node:fs';
import path from 'node:path';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';

/**
 * Resolves the bundled runtime resources root for local model/OCR runtimes
 * (`local-llama`, `local-embedding`, `reranker`, `mineru`).
 *
 * - Packaged builds ALWAYS return `process.resourcesPath` unconditionally.
 * - Unpackaged dev launches (`!isPackagedRuntime(app)`) honor an explicit absolute
 *   `CLOSURE_DEV_RESOURCES_ROOT` directory when it exists on disk (used by
 *   dev launch scripts to reuse pre-staged dev runtime `app/resources` without
 *   staging ~1GB runtimes into the git working tree), otherwise fall back to
 *   `path.join(app.getAppPath(), 'resources')`.
 */
export function resolveRuntimeResourcesRoot(appRoot?: string): string {
  if (isPackagedRuntime(app)) return process.resourcesPath;
  const override = process.env.CLOSURE_DEV_RESOURCES_ROOT?.trim();
  if (override && path.isAbsolute(override)) {
    const resolved = path.resolve(override);
    try {
      if (statSync(resolved).isDirectory()) {
        return resolved;
      }
    } catch {
      // Ignore missing/unreadable dev override and fall back to workspace resources.
    }
  }
  const baseAppRoot = appRoot !== undefined ? appRoot : app.getAppPath();
  return baseAppRoot ? path.join(baseAppRoot, 'resources') : '';
}
