import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createWorkflowRuntime } from '@closure/desktop-agent';
import { closeDb as closeAgentPersistence } from '../../../../agent/src/agent/persistence';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, async (original) => ({
    ...(await original<typeof import('../../main/ipc/modelGatewayIpc')>()),
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [];
const projects: string[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  for (const project of projects.splice(0)) closeAgentPersistence(project);
});
async function fixture() {
  const projectPath = mkdtempSync(join(tmpdir(), 'local-native-bootstrap-'));
  saveProject(projectPath, createEmptyProjectDocument('Local draft'));
  const dispatch = vi.fn(async () => {
    throw new Error('local initialization must never infer');
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
  });
  hosts.push(host);
  projects.push(projectPath);
  const runtime = createWorkflowRuntime({ nativeDialogue: host.ports });
  const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'discussion' });
  return { projectPath, host, dispatch, input: { projectPath, sessionId: session.id } };
}
it('single-flights local mapping, stores a first-use draft, and creates no inference/entries/authority', async () => {
  const f = await fixture();
  const result = await Promise.all(
    Array.from({ length: 5 }, () => f.host.ensureLocalSessionConversation(f.input)),
  );
  expect(new Set(result.map((r) => r.conversationId)).size).toBe(1);
  const db = new Database(join(f.projectPath, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    expect(db.prepare('SELECT count(*) AS n FROM closure_pi_session_map').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT count(*) AS n FROM conversations').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT count(*) AS n FROM entries').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM submissions').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM closure_pi_bindings').get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
  expect(f.dispatch).not.toHaveBeenCalled();
  const draft = await f.host.ports.writeNativeWorkbenchDraft!({
    ...f.input,
    expectedVersion: 0,
    draft: {
      id: 'first-draft',
      status: 'candidate',
      excluded: false,
      deleted: false,
      title: 'First local draft',
      body: 'Before any model turn',
      discussionRefs: [],
      sourceRefs: [],
    },
  });
  expect(draft.version).toBe(1);
  expect(
    await f.host.ports.readNativeWorkbenchDraft!({
      ...f.input,
      ref: { sessionId: draft.sessionId, draftId: draft.id, version: draft.version },
    }),
  ).toMatchObject({ body: 'Before any model turn' });
  expect(f.dispatch).not.toHaveBeenCalled();
}, 30000);
it('refuses wrong-project and invalidated caller before creating a local mapping', async () => {
  const f = await fixture();
  await expect(
    f.host.ensureLocalSessionConversation({ ...f.input, projectPath: 'foreign' }),
  ).rejects.toThrow();
  await expect(
    f.host.ensureLocalSessionConversation(f.input, () => {
      throw new Error('revoked');
    }),
  ).rejects.toThrow('revoked');
  expect(f.dispatch).not.toHaveBeenCalled();
});
it('fails closed on a foreign mapping and a sealed admission latch', async () => {
  const f = await fixture();
  await f.host.ensureLocalSessionConversation(f.input);
  const db = new Database(join(f.projectPath, '.closure/runtime/pi-durable.sqlite'));
  try {
    db.prepare('UPDATE closure_pi_session_map SET map_kind=? WHERE business_id=?').run(
      'child',
      f.input.sessionId,
    );
    await expect(f.host.ensureLocalSessionConversation(f.input)).rejects.toThrow('map-conflict');
    db.prepare('UPDATE closure_pi_admission_latch SET latched=1 WHERE singleton=1').run();
    await expect(
      f.host.ensureLocalSessionConversation({ ...f.input, sessionId: 'new' }),
    ).rejects.toThrow('admission-sealed');
  } finally {
    db.close();
  }
  expect(f.dispatch).not.toHaveBeenCalled();
});
