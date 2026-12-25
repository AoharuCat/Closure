// Real producer registry/source port + native draft host. Every file/SQLite DB is under owned six-key profile.
// Providers, SDK, process, Electron and authentication are fully mocked; no App entrypoint.
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: () => {
      throw new Error('no configured model read');
    },
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
});
it('projects current→stale→deleted from the actual registered producer without persisting qualifications or replaying work', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'workbench-producer-'));
  saveProject(root, createEmptyProjectDocument('Owned producer consumer'));
  ensureProject({
    name: 'Owned producer',
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  const registration = getProject(path.resolve(root));
  expect(registration).toBeDefined();
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error(identity.errorKind);
  expect(identity.identity.registryId).toBe(registration!.projectId);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  const file = path.join(root, 'chapters', 'one.md');
  writeFileSync(file, 'Exact first source.');
  const observation = await sourceLifecycleReadPort.observeSource({
    projectPath: root,
    identity: { work: identity.identity, domain: 'chapter-file', sourceId: 'one' },
  });
  if (!observation.ok) throw new Error(observation.errorKind);
  const ref = observation.observation.ref;
  const host = await openClosureDialogueHost({
    projectPath: root,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => {
      const actual = resolveProjectWorkIdentity(root);
      if (!actual.ok) throw new Error(actual.errorKind);
      return actual.identity;
    },
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('no model call for archive/drafts');
      },
    }),
  });
  hosts.push(host);
  const owner = await host.ports.archiveNativeWorkbenchLegacyReview!({
    projectPath: root,
    originSessionId: 'real-producer',
    runId: 'one',
    chapterId: 'one',
    content: { text: 'Original historical output' },
  });
  const draft = {
    id: 'candidate',
    title: 'Source-bound candidate',
    body: 'Author candidate bytes',
    status: 'confirmed' as const,
    sourceRefs: [ref],
    discussionRefs: [],
    excluded: false,
    deleted: false,
  };
  const saved = await host.ports.writeNativeWorkbenchDraft!({
    projectPath: root,
    sessionId: owner.sessionId,
    expectedVersion: 0,
    draft,
  });
  expect(saved).not.toHaveProperty('sourceQualifications');
  const draftRef = { sessionId: owner.sessionId, draftId: saved.id, version: saved.version };
  const read = () =>
    host.ports.readNativeWorkbenchDraft!({
      projectPath: root,
      sessionId: owner.sessionId,
      ref: draftRef,
    });
  expect((await read())?.sourceQualifications?.[0]).toMatchObject({
    status: 'current',
    expected: ref,
  });
  writeFileSync(file, 'Actual changed source.');
  const changed = await read();
  expect(changed).toMatchObject({
    status: 'confirmed',
    body: draft.body,
    sourceRefs: [ref],
    sourceQualifications: [{ status: 'stale', reason: 'source-changed' }],
  });
  unlinkSync(file);
  expect((await read())?.sourceQualifications?.[0]).toMatchObject({
    status: 'unavailable',
    reason: 'source-deleted',
  });
  const page = await host.ports.discoverNativeWorkbenchDrafts!({
    projectPath: root,
    sessionId: owner.sessionId,
    query: 'Source-bound',
  });
  expect(page.drafts[0].sourceQualifications?.[0]).toMatchObject({
    status: 'unavailable',
    reason: 'source-deleted',
  });
  await expect(
    host.ports.writeNativeWorkbenchDraft!({
      projectPath: root,
      sessionId: owner.sessionId,
      expectedVersion: 1,
      draft: {
        ...draft,
        sourceQualifications: [{ status: 'current', expected: ref, observed: ref, checkedAtMs: 1 }],
      } as never,
    }),
  ).rejects.toThrow();
  expect((await read())?.version).toBe(1);
}, 30_000);
