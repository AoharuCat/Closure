import { describe, expect, it } from 'vitest';
import type { SourceRecoveryInventory } from '@closure/shared-contracts';
import { recoveryScopeSummary } from '../src/features/timeline/recoveryScope';

const inventory: SourceRecoveryInventory = {
  projectPath: '/project',
  work: { namespace: 'project', workId: 'work', registryId: '00001' },
  inspectedAtMs: 1,
  scenarioNotes: [],
  assets: [
    {
      assetClass: 'project-files-git',
      present: true,
      counts: {},
      rebuildPathway: 'not-rebuildable',
      note: 'Not a backup.',
    },
    {
      assetClass: 'manual-curation',
      present: false,
      counts: {},
      rebuildPathway: 'not-rebuildable',
      note: 'A limited probe.',
    },
    {
      assetClass: 'rebuildable-derived',
      present: false,
      counts: { worldSlices: 0 },
      rebuildPathway: 'world-backfill',
      note: 'Empty world.',
    },
    {
      assetClass: 'rebuildable-derived',
      present: true,
      counts: { chapterChunks: 1 },
      rebuildPathway: 'chapter-chunk-reindex',
      note: 'Real index rows.',
    },
  ],
};

describe('restore presence summary', () => {
  it('shows five distinct asset categories and keeps missing probes unknown', () => {
    const result = recoveryScopeSummary(inventory, (key) => key);
    expect(result).toContain('project-files-git：timeline.recoveryPresence.present');
    expect(result).toContain('manual-curation：timeline.recoveryPresence.notDetected');
    expect(result).toContain('native-runtime：timeline.recoveryPresence.unknown');
    expect(result).toContain('drafts-sessions：timeline.recoveryPresence.unknown');
    expect(result).toContain('rebuildable-derived：timeline.recoveryPresence.present');
    expect(result.match(/timeline.recoveryAssets.rebuildable-derived/g)).toHaveLength(1);
  });

  it('always separates presence, tracked-file restore and derived-data requalification', () => {
    const result = recoveryScopeSummary(inventory, (key) => key);
    expect(result).toContain('timeline.recoveryPresenceLimit');
    expect(result).toContain('timeline.recoveryFileBoundary');
    expect(result).toContain('timeline.recoveryDerivedBoundary');
    expect(result).not.toContain('backup-completed');
  });
});
