import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceDetailsResult, SourceRef } from '@closure/shared-contracts';
import { readSourceDetails, readSourceRecoveryInventory } from '../src/shared/api/sourceLifecycle';

const projectPath = 'project-a';
const work = { namespace: 'project', workId: 'work-a', registryId: '00001' } as const;
const ref: SourceRef = {
  work,
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '7',
  contentHash: 'accepted-bytes',
};
const other: SourceRef = {
  work,
  domain: 'chapter-file',
  sourceId: 'chapter-b',
  clock: 'chapter-file-sha',
  revision: 'chapter-bytes',
};
function projection(expected = ref): SourceDetailsResult['items'][number] {
  return {
    expected,
    qualification: { status: 'current', expected, observed: expected, checkedAtMs: 1 },
  };
}
const details = vi.fn();
const recovery = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      system: { readSourceLifecycleDetails: details, readSourceLifecycleRecovery: recovery },
    },
  });
  details.mockResolvedValue({ projectPath, work, checkedAtMs: 1, items: [projection()] });
  recovery.mockResolvedValue({
    projectPath,
    work,
    inspectedAtMs: 1,
    assets: [
      {
        assetClass: 'project-files-git',
        present: true,
        counts: { chapters: 1 },
        rebuildPathway: 'not-rebuildable',
        note: 'Presence is not a backup receipt.',
      },
    ],
    scenarioNotes: [],
  });
});

describe('source lifecycle canonical bridge reader', () => {
  it('reads the exact content-proven reference without changing it or dispatching recovery', async () => {
    const result = await readSourceDetails({ projectPath, refs: [ref] });
    expect(result.items[0]?.expected).toEqual(ref);
    expect(details).toHaveBeenCalledExactlyOnceWith({ projectPath, refs: [ref] });
    expect(recovery).not.toHaveBeenCalled();
  });

  it.each([
    { projectPath: 'project-b' },
    { items: [] },
    { items: [projection({ ...ref, contentHash: 'changed-bytes' })] },
    { items: [projection({ ...ref, revision: '8' })] },
    { items: [projection({ ...ref, work: { ...work, workId: 'other-work' } })] },
    { items: [projection(), projection(other)] },
  ])('refuses a substituted detail response rather than displaying current', async (override) => {
    details.mockResolvedValue({
      projectPath,
      work,
      checkedAtMs: 1,
      items: [projection()],
      ...override,
    });
    await expect(readSourceDetails({ projectPath, refs: [ref] })).rejects.toThrow();
  });

  it('rejects reordered same-work references', async () => {
    details.mockResolvedValue({
      projectPath,
      work,
      checkedAtMs: 1,
      items: [projection(other), projection()],
    });
    await expect(readSourceDetails({ projectPath, refs: [ref, other] })).rejects.toThrow(
      'response-mismatch',
    );
  });

  it('does not replace a transport failure with a previous current projection', async () => {
    await readSourceDetails({ projectPath, refs: [ref] });
    details.mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(readSourceDetails({ projectPath, refs: [ref] })).rejects.toThrow(
      'disk unavailable',
    );
  });

  it('refuses invalid input before IPC', async () => {
    await expect(readSourceDetails({ projectPath, refs: [] })).rejects.toThrow();
    expect(details).not.toHaveBeenCalled();
  });

  it('reads recovery boundaries without asserting backup success', async () => {
    const result = await readSourceRecoveryInventory(projectPath);
    expect(result.assets[0]?.note).toBe('Presence is not a backup receipt.');
    expect(recovery).toHaveBeenCalledExactlyOnceWith({ projectPath });
    expect(details).not.toHaveBeenCalled();
  });

  it('rejects a recovery inventory from another project', async () => {
    recovery.mockResolvedValue({
      projectPath: 'project-b',
      work,
      inspectedAtMs: 1,
      assets: [
        {
          assetClass: 'native-runtime',
          present: true,
          counts: { runsSqlite: 1 },
          rebuildPathway: 'not-rebuildable',
          note: 'Only presence.',
        },
      ],
      scenarioNotes: [],
    });
    await expect(readSourceRecoveryInventory(projectPath)).rejects.toThrow('response-mismatch');
  });

  it('reports missing host capability rather than inventing an empty success', async () => {
    Object.defineProperty(window, 'closureDesktop', { configurable: true, value: undefined });
    await expect(readSourceDetails({ projectPath, refs: [ref] })).rejects.toThrow(
      'bridge-unavailable',
    );
  });
});
