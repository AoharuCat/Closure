import { afterAll, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { openSettingLinkQualificationReadonly } from '../main/db/settingLinkQualification';
import { rmBestEffort } from './rmBestEffort';

const fixture = await vi.hoisted(async () => {
  const os = await vi.importActual<typeof import('node:os')>('node:os');
  return { home: `${os.tmpdir()}/f6-cold-home-${process.pid}-${Date.now()}` };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));
const setup = process.env.F6_COLD_INPUT
  ? { kind: 'external' as const, input: process.env.F6_COLD_INPUT }
  : { kind: 'local' as const, writer: await import('../main/db/settingMdIndexer') };

let root: string | undefined, closeWriter: (() => void) | undefined;
afterAll(() => {
  closeWriter?.();
  if (root) rmBestEffort(root);
  rmBestEffort(fixture.home);
});

it('readonly qualification recovers exact zero nonzero and unprocessed documents without publishing', async () => {
  let state: { project: string; projectId: string; database: string };
  if (setup.kind === 'external') {
    // The owned cold run supplies files from a separately closed producer process.
    state = JSON.parse(readFileSync(setup.input, 'utf8')) as typeof state;
  } else {
    // Ordinary suite discovery provisions its own original-producer fixture.
    const { createEmptyProjectDocument, saveProject } = await import('../main/sync');
    const { assetCardsSchema } = await import('@closure/shared-contracts');
    const { getDb, closeDb } = await import('@closure/storage-engine/db');
    closeWriter = closeDb;
    const { ensureProject, getProject } = await import(
      '@closure/storage-engine/db/projectRepository'
    );
    const { allowPath } = await import('@closure/shell-core/core/pathGuard');
    root = mkdtempSync(path.join(tmpdir(), 'f6-cold-'));
    const project = path.join(root, 'work');
    mkdirSync(path.join(project, 'settings'), { recursive: true });
    allowPath(project);
    const document = createEmptyProjectDocument('F6 readonly fixture');
    document.asset_cards = assetCardsSchema.parse([
      { id: 'hero', type: 'character', name: 'Hero' },
    ]);
    saveProject(project, document);
    ensureProject({ name: 'F6 readonly', type: 'novel', path: project, localFingerprint: project });
    for (const [id, links] of [
      ['lore', '[]'],
      ['nonzero', '[hero]'],
    ]) {
      const file = path.join(project, 'settings', id + '.md');
      writeFileSync(file, `---\nid: ${id}\nlinked_entities: ${links}\n---\n# Author body 😀`);
      await setup.writer.reindexSettingMd(project, file, { resolveSummaryModel: () => null });
    }
    writeFileSync(path.join(project, 'settings/unprocessed.md'), '# Unprocessed');
    state = { project, projectId: getProject(project)!.projectId, database: getDb().name };
    closeDb();
  }
  const before = readFileSync(state.database);
  const reader = openSettingLinkQualificationReadonly(state.database);
  try {
    const result = reader.qualify(state.project, state.projectId);
    expect(result.inventory.complete).toBe(true);
    expect(result.inventory.documents).toHaveLength(3);
    expect(result.documentQualifications.get(`${state.projectId}:lore`)?.status).toBe('current');
    expect(
      result.bases.find((basis) => basis.input.entryId === `${state.projectId}:lore`)?.edges,
    ).toEqual([]);
    expect(result.documentQualifications.get(`${state.projectId}:nonzero`)?.status).toBe('current');
    expect(
      result.bases.find((basis) => basis.input.entryId === `${state.projectId}:nonzero`)?.edges,
    ).toHaveLength(1);
    expect(result.documentQualifications.get(`${state.projectId}:unprocessed`)?.status).toBe(
      'unverified',
    );
    expect(result.documentQualifications.get(`${state.projectId}:unprocessed`)?.reason).toMatch(
      /witness-missing/,
    );
    expect(result.coverage.status).toBe('unverified');
    expect(result.qualifications.size).toBe(1);
    result.assertCurrent();
  } finally {
    reader.close();
  }
  expect(reader.closed).toBe(true);
  expect(readFileSync(state.database).equals(before)).toBe(true);
});
