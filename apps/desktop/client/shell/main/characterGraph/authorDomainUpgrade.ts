import { withProjectLock, isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';

/** Explicit user/project editing boundary. Upgrade precedes native action
 * capture; native single-field commands never normalize unrelated fields. */
export async function upgradeAuthorDomainBeforeEdit(
  projectPath: string,
  assertCurrent: () => void | Promise<void>,
): Promise<void> {
  await assertCurrent();
  const { loadProjectReadonly, upgradeNarrativeDomainProject, loadProjectWithQuarantine } =
    await import('../sync');
  // Fast path: zero-clone readonly check before acquiring project write lock.
  let rawHasNarrativeDomain = false;
  const existing = loadProjectReadonly(projectPath, (raw) => {
    rawHasNarrativeDomain = raw.narrative_domain !== undefined;
  });
  if (existing && rawHasNarrativeDomain) return;
  const upgrade = async () => {
    await assertCurrent();
    const loaded = loadProjectWithQuarantine(projectPath);
    if (!loaded.document) {
      if (loaded.quarantined)
        throw new Error(
          `project-edit/recovery-required: ${loaded.quarantined.backupPath ?? projectPath}`,
        );
      // The field writer retains the pre-load existence/quarantine guard for an
      // actual first project creation. This helper never bootstraps.
      return;
    }
    upgradeNarrativeDomainProject(
      projectPath,
      () => {
        if (!isProjectLockHeld(projectPath)) throw new Error('project-upgrade-lock-required');
      },
      loaded.document,
    );
  };
  if (isProjectLockHeld(projectPath)) await upgrade();
  else await withProjectLock(projectPath, upgrade);
}
