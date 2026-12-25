import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  createDefaultWritingRulesConfig,
  writingRulesConfigSchema,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';

export interface ConfirmProjectWritingStyleResult {
  readonly ok: boolean;
  readonly styleConfirmed: boolean;
  readonly changed: boolean;
  readonly skippedShowcase?: boolean;
  readonly error?: string;
}

export interface ConfirmProjectWritingStyleOptions {
  readonly notify?: boolean;
}

const WRITING_RULES_REL_PATH = '/settings/writing-rules.json';

function resolveWritingRulesPath(projectPath: string): string {
  return path.join(path.resolve(projectPath), 'settings', 'writing-rules.json');
}

function writeStyleConfirmedUnlocked(
  projectPath: string,
  registerSelfWrite: (filePath: string) => void,
  opts?: ConfirmProjectWritingStyleOptions,
): ConfirmProjectWritingStyleResult {
  const filePath = resolveWritingRulesPath(projectPath);
  assertWritableSafePath(filePath);

  let nextConfig: WritingRulesConfig;
  const nowIso = new Date().toISOString();

  if (!existsSync(filePath)) {
    nextConfig = createDefaultWritingRulesConfig({
      styleConfirmed: true,
      updatedAt: nowIso,
    });
  } else {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    } catch {
      return {
        ok: false,
        styleConfirmed: false,
        changed: false,
        error: 'invalid-writing-rules-json',
      };
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      return {
        ok: false,
        styleConfirmed: false,
        changed: false,
        error: 'invalid-writing-rules-json',
      };
    }
    const record = rawParsed as Record<string, unknown>;
    if (record.styleConfirmed === true) {
      return { ok: true, styleConfirmed: true, changed: false };
    }
    const validated = writingRulesConfigSchema.safeParse({
      ...record,
      styleConfirmed: true,
      updatedAt: nowIso,
    });
    if (!validated.success) {
      return {
        ok: false,
        styleConfirmed: false,
        changed: false,
        error: 'invalid-writing-rules-schema',
      };
    }
    nextConfig = validated.data;
  }

  mkdirSync(path.dirname(filePath), { recursive: true });
  registerSelfWrite(filePath);
  atomicWriteFileSync(filePath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf-8');

  if (opts?.notify !== false) {
    try {
      notifyUI({ type: 'file:changed', projectPath, path: WRITING_RULES_REL_PATH });
    } catch {
      // Best-effort UI notification; headless unit tests may omit BrowserWindow mock.
    }
  }
  return { ok: true, styleConfirmed: true, changed: true };
}

/**
 * Single-source helper that marks `<project>/settings/writing-rules.json:styleConfirmed = true`.
 * Silently short-circuits for the `00000` showcase sandbox and preserves invalid JSON untouched.
 * Dynamic imports avoid adding this leaf helper to the main-process static SCC.
 */
export async function confirmProjectWritingStyleSync(
  projectPath: string,
  opts?: ConfirmProjectWritingStyleOptions,
): Promise<ConfirmProjectWritingStyleResult> {
  if (!projectPath || !projectPath.trim()) {
    return { ok: false, styleConfirmed: false, changed: false, error: 'missing-project-path' };
  }
  if (isShowcaseSandboxTarget({ projectDir: projectPath })) {
    return { ok: true, styleConfirmed: false, changed: false, skippedShowcase: true };
  }
  const [{ registerSelfWrite }, { isProjectLockHeld, withProjectLock }] = await Promise.all([
    import('../../fs/projectWatcher'),
    import('@closure/storage-engine/fs/projectWriteLock'),
  ]);
  const run = (): ConfirmProjectWritingStyleResult =>
    writeStyleConfirmedUnlocked(projectPath, registerSelfWrite, opts);
  return isProjectLockHeld(projectPath) ? run() : withProjectLock(projectPath, run);
}
