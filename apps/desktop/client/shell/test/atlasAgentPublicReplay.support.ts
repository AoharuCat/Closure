import { expect } from 'vitest';
import { registry } from '@closure/desktop-agent';
import { makeAtlasCommand, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { atlasAgentParamsSchema, type AtlasAgentToolContext } from '../main/atlas/agentActions';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import type { Fixture } from './atlasAgentWrite.fixture';
import { actualActions } from './atlasAgentWrite.fixture';

/** Observations only; this helper creates no parent, grant, receipt or fixture. */
export function nativeReplayState(root: string) {
  return withNativeReadonlySnapshot(root, (tx) => ({
    originals: tx.allSync<{ id: number; record: string }>(
      `SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='closure.atlas-action' ORDER BY id`,
    ),
    occurrences: tx.allSync<Record<string, unknown>>(
      `SELECT * FROM closure_pi_occurrences WHERE tool_id='atlas_author_command' ORDER BY occurrence_key`,
    ),
    decisions: tx.allSync<Record<string, unknown>>(
      `SELECT * FROM closure_pi_decisions WHERE tool_id='atlas_author_command' ORDER BY decision_id`,
    ),
  }));
}

export function freshRpc(ctx: AtlasAgentToolContext): AtlasAgentToolContext {
  return { ...ctx, abort: new AbortController().signal };
}

export async function remoteReplay(ctx: AtlasAgentToolContext) {
  const tool = registry.get('atlas_edit');
  if (!tool) throw new Error('TEST actual registered Atlas remote tool required');
  return tool.execute(tool.parameters.parse(ctx.params), {
    projectPath: ctx.projectDir,
    sessionId: ctx.sessionId,
    abort: ctx.abort,
    nativeTurnReference: ctx.nativeTurnReference,
  });
}

export function captureOriginal(f: Fixture, ctx: AtlasAgentToolContext) {
  const ref = ctx.nativeTurnReference;
  if (!ref?.originalRequestId || !ref.toolOccurrence)
    throw new Error('TEST original accepted native occurrence required');
  return f.host.captureOriginalRequestBookend({
    projectPath: f.root,
    sessionId: ref.sessionId ?? ctx.sessionId,
    originalRequestId: ref.originalRequestId,
    toolOccurrence: ref.toolOccurrence,
  });
}

export async function seedConnection(f: Fixture) {
  const workspace = await f.native.read();
  if (workspace.connections['refs-link']) return workspace;
  const command = makeAtlasCommand(
    workspace,
    {
      projectId: f.projectId,
      operationId: 'author-refs-link',
      actor: { id: f.native.actorId, kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'objects',
        id: 'other-door',
        value: {
          ...workspace.objects.door,
          objectId: 'other-door',
          title: 'Other door',
          version: 0,
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'refs-link',
        value: {
          connectionId: 'refs-link',
          version: 0,
          from: { objectId: 'door' },
          destination: { kind: 'object', objectId: 'other-door' },
          direction: 'bidirectional',
          passageKind: 'path',
          adoption: 'adopted',
          sourceRefs: [],
        },
      },
    ],
  );
  expect(await f.native.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  return f.native.read();
}

export function sourceRefParams(
  workspace: AtlasWorkspace,
  collection: 'objects' | 'connections',
  refs: unknown,
) {
  const id = collection === 'objects' ? 'door' : 'refs-link';
  const original = collection === 'objects' ? workspace.objects[id] : workspace.connections[id];
  if (!original) throw new Error('TEST real existing source-reference target required');
  const value: Record<string, unknown> = { ...original, sourceRefs: refs };
  if (refs === undefined) delete value.sourceRefs;
  return atlasAgentParamsSchema.parse({
    intent: 'design_revision',
    baseRevision: workspace.revision,
    preconditions: [{ collection, id, version: original.version }],
    deltas: [{ op: 'put', collection, id, value }],
  });
}

export function assertNativeSourceRejection(
  f: Fixture,
  ctx: AtlasAgentToolContext,
  output: string,
  id: string,
) {
  const result = JSON.parse(output);
  expect(result).toMatchObject({
    status: 'settled',
    delivery: {
      receipt: {
        status: 'rejected',
        baseRevision: ctx.params.baseRevision,
        revision: ctx.params.baseRevision,
        changes: [],
        diagnostics: [{ code: 'invalid-source-refs', ids: [id] }],
      },
    },
  });
  const row = actualActions(f).at(-1);
  if (!row) throw new Error('TEST genuine native AI original and rejection receipt required');
  const original = JSON.parse(row.record);
  expect(original.data.event.request.command.actor).toEqual({ id: f.native.actorId, kind: 'ai' });
  expect(original.data.event.agent).toMatchObject({
    kind: 'native-atlas-agent-parent',
    paramsHash: nativeSourceHash(ctx.params),
  });
  expect(row.status).toBe('failed-no-effect');
  expect(JSON.parse(row.result_json!)).toEqual(result.delivery);
  expect(result.delivery.receipt.operationId).toBe(original.data.packet.operationId);
}
