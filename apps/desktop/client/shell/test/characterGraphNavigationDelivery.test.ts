import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  buildNativeReadContext,
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: {},
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { GraphWorkBudget, openCharacterGraphContext } from '../main/characterGraph/context';
import { createCharacterGraphNavigation } from '../main/characterGraph/navigation';
import { createCharacterGraphNavigationDelivery } from '../main/characterGraph/navigationDelivery';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { rmBestEffort } from './rmBestEffort';

let root: string, projectId: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const signal = () => new AbortController().signal;
function host(): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath: root,
    workId: doc.meta.id,
    sessionId: 'navigation-unit',
    originalRequestId: 'navigation-unit',
    targetEpisodeId: 'ep-a',
    episodeOutlines: doc.episode_outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: [],
    characterSubjects: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'trusted-native-context-unit-fixture' },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  // Only context issuance is a trusted unit fixture. Native handle qualification,
  // registered project resolution and the checked FD read below are real.
  return {
    projectDir: root,
    sessionId: 'navigation-unit',
    params: {},
    abort: signal(),
    readContext: built.context,
    validateReadContext: async () => undefined,
  };
}
const current = () =>
  openCharacterGraphContext(projectId, 'authored', host(), new GraphWorkBudget(1200, signal()));
function source() {
  const result = observeSourceLive(root, {
    work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
    domain: 'chapter-file',
    sourceId: 'ch-a',
  });
  if (!result.ok) throw new Error(result.message);
  return result.observation.ref;
}
beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'graph-navigation-delivery-'));
  mkdirSync(path.join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  root = path.join(fixture.home, 'work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Navigation', 'novel'),
    asset_cards: [{ id: 'card-a', name: 'Ada', type: 'character', status: 'active' }],
    episode_outlines: [{ id: 'ep-a', index: 1, title: 'A' }],
    novel: {
      chapters: [
        {
          id: 'ch-a',
          title: 'A',
          sort_order: 0,
          sections: [{ id: 's-a', sort_order: 0, content_file: 'chapters/ch-a.md' }],
        },
      ],
    },
    relationship_graph: { version: 1, nodes: [], edges: [] },
    field_metadata: {
      relationship_graph: {
        version: 1,
        source: 'user',
        locked: false,
        stale: false,
        dependsOn: [],
      },
    },
  });
  allowPath(root);
  saveProject(root, doc);
  projectId = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    path: root,
    localFingerprint: root,
  }).projectId;
  doc.meta.project_id = projectId;
  saveProject(root, doc);
  writeFileSync(path.join(root, 'chapters/ch-a.md'), '\ufeffActual checked chapter\r\n');
});
afterEach(() => {
  closeDb();
  rmBestEffort(fixture.home);
});
const delivery = () =>
  createCharacterGraphNavigationDelivery({ projectId, projectPath: root, assertCurrent() {} });

it('delivers a real qualified chapter handle with the same checked FD path and normalized content', async () => {
  const opened = await current(),
    ref = source();
  const navigation = createCharacterGraphNavigation(async () => current(), delivery());
  const evidence = await navigation.issueEvidence(
    opened,
    ref,
    { id: 'qualified', role: 'support' },
    () => {},
  );
  expect(
    await navigation.port.openEvidence(opened.context, evidence, { signal: signal() }),
  ).toEqual({
    status: 'ready',
    target: {
      kind: 'chapter',
      projectId,
      chapterId: 'ch-a',
      source: ref,
      filePath: realpathSync(path.join(root, 'chapters/ch-a.md')),
      content: 'Actual checked chapter\n',
    },
  });
});
it('refuses forged and altered evidence handles before Main delivery', async () => {
  const opened = await current(),
    ref = source(),
    open = vi.fn(delivery());
  const navigation = createCharacterGraphNavigation(async () => current(), open);
  const evidence = await navigation.issueEvidence(
    opened,
    ref,
    { id: 'qualified', role: 'support' },
    () => {},
  );
  expect(
    await navigation.port.openEvidence(
      opened.context,
      { ...evidence, navigationRef: 'forged' },
      { signal: signal() },
    ),
  ).toEqual({ status: 'unavailable' });
  expect(
    await navigation.port.openEvidence(
      opened.context,
      { ...evidence, sourceRef: 'forged' },
      { signal: signal() },
    ),
  ).toEqual({ status: 'unavailable' });
  expect(open).not.toHaveBeenCalled();
});
it('delivers only an actual current character card and refuses a missing card', async () => {
  const opened = await current();
  const navigation = createCharacterGraphNavigation(async () => current(), delivery());
  expect(
    await navigation.port.openCharacter(opened.context, 'card-a', { signal: signal() }),
  ).toEqual({ status: 'ready', target: { kind: 'character', projectId, assetCardId: 'card-a' } });
  expect(
    await navigation.port.openCharacter(opened.context, 'missing', { signal: signal() }),
  ).toEqual({ status: 'unavailable' });
});
it('refuses changed chapter bytes after the source was qualified', async () => {
  const ref = source();
  writeFileSync(path.join(root, 'chapters/ch-a.md'), 'Changed chapter');
  expect(
    await delivery()(
      { kind: 'chapter', projectId, chapterId: 'ch-a', source: ref },
      { signal: signal() },
    ),
  ).toEqual({ status: 'stale' });
});
it('refuses foreign work and unsafe source identities without returning a path', async () => {
  const ref = source();
  expect(
    await delivery()(
      {
        kind: 'chapter',
        projectId,
        chapterId: '../outside',
        source: { ...ref, sourceId: '../outside' },
      },
      { signal: signal() },
    ),
  ).toEqual({ status: 'stale' });
  expect(
    await delivery()(
      {
        kind: 'chapter',
        projectId,
        chapterId: 'ch-a',
        source: { ...ref, work: { namespace: 'project', registryId: projectId, workId: 'other' } },
      },
      { signal: signal() },
    ),
  ).toEqual({ status: 'stale' });
  expect(
    await delivery()(
      { kind: 'character', projectId: 'foreign', assetCardId: 'card-a' },
      { signal: signal() },
    ),
  ).toEqual({ status: 'unavailable' });
});
it('refuses cancelled and withdrawn capture delivery', async () => {
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(
    delivery()(
      { kind: 'character', projectId, assetCardId: 'card-a' },
      { signal: cancelled.signal },
    ),
  ).rejects.toThrow();
  const open = createCharacterGraphNavigationDelivery({
    projectId,
    projectPath: root,
    assertCurrent() {
      throw new Error('document-withdrawn');
    },
  });
  await expect(
    open({ kind: 'chapter', projectId, chapterId: 'ch-a', source: source() }, { signal: signal() }),
  ).rejects.toThrow('document-withdrawn');
});
it('does not deliver a chapter when currentness is withdrawn after the checked read', async () => {
  let checks = 0;
  const open = createCharacterGraphNavigationDelivery({
    projectId,
    projectPath: root,
    assertCurrent() {
      if (++checks === 2) throw new Error('document-withdrawn-after-read');
    },
  });
  await expect(
    open({ kind: 'chapter', projectId, chapterId: 'ch-a', source: source() }, { signal: signal() }),
  ).rejects.toThrow('document-withdrawn-after-read');
});

it('rechecks native source currentness after asynchronous Main delivery', async () => {
  const opened = await current();
  const navigation = createCharacterGraphNavigation(
    async () => current(),
    async (target, options) => {
      const result = await delivery()(target, options);
      doc.asset_cards = [];
      saveProject(root, doc);
      return result;
    },
  );
  await expect(
    navigation.port.openCharacter(opened.context, 'card-a', { signal: signal() }),
  ).rejects.toThrow('character-graph-source-changed');
});
