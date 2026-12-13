import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitRestoreInput, GitRestoreResult } from '@closure/shared-contracts';
import { gitRestoreVersion } from '../src/shared/api/git';

const request: GitRestoreInput = {
  projectPath: '/work',
  actionId: 'author-restore-1',
  targetOid: 'a'.repeat(40),
  message: 'Restore',
};
const restore = vi.fn();
function result(): GitRestoreResult {
  return {
    version: 1,
    state: 'restored',
    phase: 'complete',
    effect: 'confirmed',
    projectPath: request.projectPath,
    actionId: request.actionId,
    selectedOid: request.targetOid,
    work: { namespace: 'project', registryId: '00001', workId: 'work-a' },
    preOid: 'b'.repeat(40),
    resultOid: 'c'.repeat(40),
    native: {
      projectPath: '/work',
      conversationId: '1',
      requestId: '1',
      entryId: '1',
      bindingSha256: 'd'.repeat(64),
    },
    protection: {
      manifestPath: '/protected/manifest.json',
      manifestSha256: 'e'.repeat(64),
      preOid: 'b'.repeat(40),
    },
    invalidation: { state: 'completed' },
    reconcile: { state: 'completed', totalFailures: 0 },
  };
}
beforeEach(() => {
  restore.mockReset().mockResolvedValue(result());
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { git: { gitRestoreVersion: restore } },
  });
});
afterEach(() => {
  Reflect.deleteProperty(window, 'closureDesktop');
});
describe('canonical restore request and outcome transport', () => {
  it('passes exactly one genuine request object and returns the actual typed outcome', async () => {
    expect(await gitRestoreVersion(request)).toEqual(result());
    expect(restore).toHaveBeenCalledExactlyOnceWith(request);
  });
  it.each(['projectPath', 'actionId', 'selectedOid'] as const)(
    'rejects a foreign %s instead of treating the reply as success',
    async (key) => {
      const value = result();
      value[key] = key === 'selectedOid' ? 'f'.repeat(40) : 'foreign';
      if (key === 'projectPath') value.native!.projectPath = 'foreign';
      restore.mockResolvedValueOnce(value);
      await expect(gitRestoreVersion(request)).rejects.toThrow('response-mismatch');
      expect(restore).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['legacy', 'missing-protection', 'incomplete-aftermath'] as const)(
    'refuses a %s success reply',
    async (kind) => {
      const value = result();
      if (kind === 'missing-protection') delete value.protection;
      if (kind === 'incomplete-aftermath') value.reconcile.state = 'failed';
      restore.mockResolvedValueOnce(kind === 'legacy' ? { oid: 'c'.repeat(40) } : value);
      await expect(gitRestoreVersion(request)).rejects.toThrow();
      expect(restore).toHaveBeenCalledTimes(1);
    },
  );
  it('preserves a partial result and never retries after a lost acknowledgement', async () => {
    const partial = {
      ...result(),
      state: 'partial-or-unknown',
      phase: 'checkout',
      effect: 'possible',
    };
    restore.mockResolvedValueOnce(partial);
    expect(await gitRestoreVersion(request)).toEqual(partial);
    restore.mockRejectedValueOnce(new Error('lost response'));
    await expect(gitRestoreVersion(request)).rejects.toThrow('lost response');
    expect(restore).toHaveBeenCalledTimes(2);
  });
  it('rejects missing stable author identity and unsupported arguments before IPC', async () => {
    await expect(gitRestoreVersion({ ...request, actionId: '' })).rejects.toThrow();
    await expect(
      gitRestoreVersion({ ...request, permission: true } as GitRestoreInput),
    ).rejects.toThrow();
    expect(restore).not.toHaveBeenCalled();
  });
});
