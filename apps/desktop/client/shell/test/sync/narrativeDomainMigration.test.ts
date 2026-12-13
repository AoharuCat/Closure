import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

const failure = vi.hoisted(() => ({ write: false }));
vi.mock('@closure/shared-contracts/fs/atomicWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shared-contracts/fs/atomicWrite')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (failure.write) throw new Error('synthetic-atomic-write-failure');
      return actual.atomicWriteFileSync(...args);
    },
  };
});
import {
  createEmptyProjectDocument,
  loadProject,
  saveProject,
  upgradeNarrativeDomainProject,
} from '../../main/sync';

const dirs: string[] = [];
afterEach(() => {
  failure.write = false;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-nwm-synthetic-'));
  dirs.push(dir);
  const document = {
    ...createEmptyProjectDocument('Synthetic'),
    asset_cards: [
      {
        id: 'card',
        type: 'character',
        name: '合成',
        relationships: [],
        details: { 自定: 'keep' },
        unknownFlag: false,
        status: 'locked',
      },
    ],
    field_metadata: {
      asset_cards: { version: 7, source: 'user', locked: true, dependsOn: [], stale: false },
      relationship_graph: {
        version: 11,
        source: 'user',
        locked: true,
        dependsOn: [],
        stale: false,
      },
    },
  };
  const bytes = YAML.stringify(document);
  writeFileSync(path.join(dir, 'project.yaml'), bytes);
  return { dir, bytes, version: document.meta.version };
}

describe('atomic narrative-domain project upgrade', () => {
  it('checks the write lock, publishes both field versions once, and keeps a readable exact original', () => {
    const { dir, bytes, version } = fixture();
    expect(() =>
      upgradeNarrativeDomainProject(dir, () => {
        throw new Error('no-lock');
      }),
    ).toThrow('no-lock');
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toBe(bytes);
    const assertLocked = vi.fn();
    const next = upgradeNarrativeDomainProject(dir, assertLocked)!;
    expect(assertLocked).toHaveBeenCalledTimes(2);
    expect(next.meta.version).toBe(version + 1);
    expect(next.field_metadata?.asset_cards).toMatchObject({ version: 8, locked: true });
    expect(next.field_metadata?.relationship_graph).toMatchObject({ version: 12, locked: true });
    const backup = readdirSync(dir).find((name) => name.startsWith('project.yaml.pre-nwm-v1-'))!;
    expect(readFileSync(path.join(dir, backup), 'utf8')).toBe(bytes);
    expect(loadProject(dir)).toEqual(next);
    expect(upgradeNarrativeDomainProject(dir, () => {})).toEqual(next);
    expect(
      readdirSync(dir).filter((name) => name.startsWith('project.yaml.pre-nwm-v1-')),
    ).toHaveLength(1);
  });

  it('leaves original data in place on interrupted publication and upgrades on reopen', () => {
    const { dir, bytes } = fixture();
    failure.write = true;
    expect(() => upgradeNarrativeDomainProject(dir, () => {})).toThrow(
      'synthetic-atomic-write-failure',
    );
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toBe(bytes);
    expect(readdirSync(dir).some((name) => name.includes('corrupt'))).toBe(false);
    failure.write = false;
    const next = upgradeNarrativeDomainProject(dir, () => {})!;
    next.asset_cards![0]!.summary = '迁移后编辑';
    saveProject(dir, next);
    expect(loadProject(dir)?.asset_cards?.[0]?.summary).toBe('迁移后编辑');
    expect(loadProject(dir)?.asset_cards?.[0]?.legacyFields).toContainEqual({
      path: '/unknownFlag',
      value: false,
    });
  });

  it('rejects unreadable domain data without quarantine or bootstrap', () => {
    const { dir } = fixture();
    const invalid = YAML.stringify({
      ...createEmptyProjectDocument('Synthetic'),
      narrative_domain: { version: 999 },
      asset_cards: [{ id: 'invalid', type: 'unsupported' }],
    });
    writeFileSync(path.join(dir, 'project.yaml'), invalid);
    expect(() => upgradeNarrativeDomainProject(dir, () => {})).toThrow(
      'narrative-domain-migration',
    );
    expect(() => loadProject(dir)).toThrow('domain-data-unreadable');
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toBe(invalid);
    expect(readdirSync(dir)).toEqual(['project.yaml']);
  });
});
