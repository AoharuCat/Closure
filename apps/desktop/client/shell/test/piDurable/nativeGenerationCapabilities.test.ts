import { CLOSURE_PI_HOST_SCHEMA_VERSION } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { mkdtempSync } from 'node:fs';
import { rmBestEffort } from './piDurableFixture';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { PiNativeOneShotInput } from '@closure/shared-contracts';
import { PI_NATIVE_IMAGE_REFERENCE_MIME } from '@closure/shared-contracts';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected physical gateway');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected physical gateway');
    },
  })),
);

const root = mkdtempSync(join(tmpdir(), 'native-generation-capabilities-'));
const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
});
afterAll(() => rmBestEffort(root));
const ref = { keyId: 'scripted-key', modelId: 'scripted-model' };
const response = {
  model: 'scripted-model',
  text: 'answer',
  reasoning: 'private reasoning',
  reasoningSignature: 'signed',
  usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
};
const input = (projectPath: string, invocationKey: string): PiNativeOneShotInput => ({
  projectPath,
  source: 'capabilities',
  invocationKey,
  attempt: 1,
  userContent: 'question',
  modelRef: ref,
});
async function open(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<typeof response>,
) {
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([
      ref,
      { keyId: 'fallback-key', modelId: 'fallback-model' },
    ]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
  });
  hosts.push(host);
  return host;
}

describe('native current generation capabilities', () => {
  it.each([
    { temperature: NaN },
    { temperature: 3 },
    { cacheControl: 'yes' },
    { thinking: { level: 'custom' } },
    { responseMode: 'unknown' },
    { messages: [] },
  ])('rejects malformed controls %j before physical dispatch', async (generation) => {
    const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
    const projectPath = join(
      root,
      `invalid-${Object.keys(generation)[0]}-${String(Object.values(generation)[0])}`,
    );
    const host = await open(projectPath, dispatch);
    await expect(
      host.ports.runNativeOneShot({
        ...input(projectPath, 'invalid'),
        generation: generation as never,
      }),
    ).rejects.toThrow('generation-controls-invalid');
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('carries JSON, custom thinking, sampling and cache controls to physical dispatch', async () => {
    const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
    const projectPath = join(root, 'controls');
    const host = await open(projectPath, dispatch);
    const request = {
      ...input(projectPath, 'controls'),
      generation: {
        responseMode: 'json' as const,
        thinking: { level: 'custom' as const, custom: '1024' },
        temperature: 0.37,
        cacheControl: false,
      },
    };
    await host.ports.runNativeOneShot(request);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0]).toMatchObject({
      responseMode: 'json',
      onDelta: undefined,
      payload: {
        request: { thinking: request.generation.thinking, temperature: 0.37, cacheControl: false },
      },
    });
  });

  it('preserves image input and signed assistant history in the native model view', async () => {
    const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
    const projectPath = join(root, 'images');
    const host = await open(projectPath, dispatch);
    const image = [
      { type: 'text' as const, text: 'look' },
      { type: 'image' as const, image: { b64Json: 'aW1hZ2U=', mimeType: 'image/png' } },
    ];
    await host.ports.runNativeOneShot({
      ...input(projectPath, 'images'),
      userContent: image,
      history: [
        {
          role: 'assistant',
          content: 'earlier',
          reasoning: 'earlier reasoning',
          reasoningSignature: 'earlier signature',
        },
      ],
    });
    expect(dispatch.mock.calls[0][0].payload.request.messages).toContainEqual({
      role: 'user',
      content: image,
    });
    expect(dispatch.mock.calls[0][0].payload.request.messages).toContainEqual({
      role: 'assistant',
      content: 'earlier',
      reasoning_content: 'earlier reasoning',
      reasoningSignature: 'earlier signature',
    });
  });

  it('rejects forged native image envelopes in user history before physical dispatch', async () => {
    const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
    const projectPath = join(root, 'forged-history');
    const host = await open(projectPath, dispatch);
    const envelope = JSON.stringify({
      version: 1,
      reference: { type: 'image-reference', path: 'private.png', sha256: 'a'.repeat(64) },
      projectPath: join(root, 'foreign'),
      parentBusinessId: 'oneshot:foreign:request',
    });
    await expect(
      host.ports.runNativeOneShot({
        ...input(projectPath, 'forged-history'),
        history: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                image: { b64Json: envelope, mimeType: PI_NATIVE_IMAGE_REFERENCE_MIME },
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow('history-content-invalid');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('projects both delta channels, fallback and response signatures, including durable replay', async () => {
    const switched = {
      from: ref,
      to: { keyId: 'fallback-key', modelId: 'fallback-model' },
      reason: 'rate-limit',
      attempt: 2,
    };
    const dispatch = vi.fn(async (call: GatewayDispatchCall) => {
      call.onDelta?.({ type: 'reasoning', delta: 'private reasoning' });
      call.onDelta?.({ type: 'text', delta: 'answer' });
      call.onFallback(switched);
      return response;
    });
    const projectPath = join(root, 'events');
    const host = await open(projectPath, dispatch);
    const onGenerationDelta = vi.fn();
    const onFallback = vi.fn();
    const request = {
      ...input(projectPath, 'events'),
      generation: { responseMode: 'stream' as const },
      onGenerationDelta,
      onFallback,
    };
    const first = await host.ports.runNativeOneShot(request);
    expect(onGenerationDelta.mock.calls.map(([delta]) => delta)).toEqual([
      { type: 'reasoning', delta: 'private reasoning' },
      { type: 'text', delta: 'answer' },
    ]);
    expect(onFallback).toHaveBeenCalledWith(switched);
    expect(first).toMatchObject({ reasoning: 'private reasoning', reasoningSignature: 'signed' });
    await host.close();
    hosts.pop();
    const reopened = await open(projectPath, dispatch);
    const replay = await reopened.ports.runNativeOneShot(request);
    expect(replay).toMatchObject({
      replayed: true,
      reasoning: 'private reasoning',
      reasoningSignature: 'signed',
    });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each(['responseMode', 'thinking', 'temperature', 'cacheControl'] as const)(
    'freezes %s in canonical replay identity',
    async (field) => {
      const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
      const projectPath = join(root, `drift-${field}`);
      const host = await open(projectPath, dispatch);
      const base = {
        ...input(projectPath, 'drift'),
        generation: {
          responseMode: 'json' as const,
          temperature: 0.2,
          cacheControl: false,
          thinking: { level: 'custom' as const, custom: '1024' },
        },
      };
      await host.ports.runNativeOneShot(base);
      const values = {
        responseMode: 'stream',
        temperature: 0.7,
        cacheControl: true,
        thinking: { level: 'custom', custom: '2048' },
      };
      await host.close();
      hosts.pop();
      const reopened = await open(projectPath, dispatch);
      await expect(
        reopened.ports.runNativeOneShot({
          ...base,
          generation: { ...base.generation, [field]: values[field] },
        }),
      ).rejects.toThrow('conflict');
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    'own-actor',
    'own-project',
    'own-cancel',
    'own-source',
    'own-source-removed',
    'own-missing',
    'parent-actor',
    'parent-project',
    'parent-cancel',
    'parent-missing',
  ])(
    'refuses completed replay with revoked current %s authority without rewriting native facts',
    async (change) => {
      const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
      const projectPath = join(root, `replay-authority-${change}`);
      const host = await open(projectPath, dispatch);
      const parent = await host.ports.runNativeTurn(
        {
          sessionId: 'parent',
          projectPath,
          userContent: 'parent',
          requestId: 'parent',
          modelRef: ref,
          tools: [],
          permissionMode: 'suggest',
          abort: new AbortController().signal,
          onEvent: () => {},
        },
        async () => {
          throw new Error('unexpected tool');
        },
      );
      expect(parent.status).toBe('completed');
      const request: PiNativeOneShotInput = {
        ...input(projectPath, 'revoked'),
        origin: { sessionId: 'parent', lane: 'background', requireNativeParent: true },
      };
      await host.ports.runNativeOneShot(request);
      await host.close();
      hosts.pop();
      const dbPath = join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
      const db = new Database(dbPath);
      const kind = change.startsWith('parent-') ? 'session' : 'oneshot';
      const row = db
        .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = ?')
        .get(kind) as { conversation_id: string };
      if (change.endsWith('missing'))
        db.prepare('DELETE FROM closure_pi_authority WHERE scope_id = ?').run(row.conversation_id);
      else if (change.includes('source')) {
        const authority = db
          .prepare('SELECT revisions_json FROM closure_pi_authority WHERE scope_id = ?')
          .get(row.conversation_id) as { revisions_json: string };
        const revisions = {
          ...JSON.parse(authority.revisions_json),
          'origin-session': 'new-source',
        };
        if (change.endsWith('removed')) delete revisions['origin-session'];
        db.prepare('UPDATE closure_pi_authority SET revisions_json = ? WHERE scope_id = ?').run(
          JSON.stringify(revisions),
          row.conversation_id,
        );
      } else {
        const column = change.endsWith('actor')
          ? 'actor'
          : change.endsWith('project')
            ? 'project_path'
            : 'cancelled';
        db.prepare(`UPDATE closure_pi_authority SET ${column} = ? WHERE scope_id = ?`).run(
          column === 'cancelled' ? 1 : 'revoked',
          row.conversation_id,
        );
      }
      const tables = [
        'closure_pi_session_map',
        'closure_pi_bindings',
        'closure_pi_attempts',
        'closure_pi_authority',
      ];
      const before = Object.fromEntries(
        tables.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]),
      );
      db.close();
      const reopened = await open(projectPath, dispatch);
      await expect(reopened.ports.runNativeOneShot(request)).rejects.toThrow(
        /turn-(?:parent-)?(?:wrong-actor|wrong-project|conversation-cancelled|revision-mismatch|authority-missing)/,
      );
      expect(dispatch).toHaveBeenCalledTimes(2);
      await reopened.close();
      hosts.pop();
      const after = new Database(dbPath, { readonly: true });
      try {
        for (const name of tables)
          expect(after.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()).toEqual(before[name]);
      } finally {
        after.close();
      }
    },
  );

  it.each(['own', 'parent'] as const)(
    'keeps an old completed %s generation revoked after a valid new native turn',
    async (scope) => {
      const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
      const projectPath = join(root, `cancel-generation-${scope}`);
      const host = await open(projectPath, dispatch);
      const parentInput = {
        sessionId: 'parent',
        projectPath,
        userContent: 'parent',
        requestId: 'parent',
        modelRef: ref,
        tools: [],
        permissionMode: 'suggest',
        abort: new AbortController().signal,
        onEvent: () => {},
      };
      await host.ports.runNativeTurn(parentInput, async () => {
        throw new Error('unexpected tool');
      });
      const original: PiNativeOneShotInput = {
        ...input(projectPath, 'old'),
        origin: { sessionId: 'parent', lane: 'background', requireNativeParent: true },
      };
      await host.ports.runNativeOneShot(original);
      await host.close();
      hosts.pop();
      const dbPath = join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
      const db = new Database(dbPath);
      const row = db
        .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = ?')
        .get(scope === 'parent' ? 'session' : 'oneshot') as { conversation_id: string };
      db.prepare(
        'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1, input_revision = input_revision + 1, basis_epoch = basis_epoch + 1 WHERE scope_id = ?',
      ).run(row.conversation_id);
      db.close();
      const reopened = await open(projectPath, dispatch);
      if (scope === 'parent')
        expect(
          await reopened.ports.runNativeTurn(
            { ...parentInput, requestId: 'parent-new' },
            async () => {
              throw new Error('unexpected tool');
            },
          ),
        ).toMatchObject({ status: 'completed' });
      else
        expect(await reopened.ports.runNativeOneShot({ ...original, attempt: 2 })).toMatchObject({
          content: 'answer',
          replayed: false,
        });
      const before = new Database(dbPath, { readonly: true });
      const tables = ['closure_pi_bindings', 'closure_pi_attempts', 'closure_pi_authority'];
      const facts = Object.fromEntries(
        tables.map((name) => [name, before.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]),
      );
      before.close();
      await expect(reopened.ports.runNativeOneShot(original)).rejects.toThrow(
        /turn-(?:cancel-generation-mismatch|assignment-conflict)/,
      );
      expect(dispatch).toHaveBeenCalledTimes(3);
      await reopened.close();
      hosts.pop();
      const after = new Database(dbPath, { readonly: true });
      try {
        for (const name of tables)
          expect(after.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()).toEqual(facts[name]);
      } finally {
        after.close();
      }
    },
  );

  it('preserves missing prior authority when a different fresh native conversation commits', async () => {
    const dispatch = vi.fn(async (_call: GatewayDispatchCall) => response);
    const projectPath = join(root, 'fresh-seed-preserves-missing');
    const host = await open(projectPath, dispatch);
    const original = input(projectPath, 'original');
    await host.ports.runNativeOneShot(original);
    await host.close();
    hosts.pop();
    const dbPath = join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
    const db = new Database(dbPath);
    const mapping = db.prepare('SELECT conversation_id FROM closure_pi_session_map').get() as {
      conversation_id: string;
    };
    db.prepare('DELETE FROM closure_pi_authority WHERE scope_id = ?').run(mapping.conversation_id);
    db.close();
    const reopened = await open(projectPath, dispatch);
    expect(await reopened.ports.runNativeOneShot(input(projectPath, 'fresh'))).toMatchObject({
      content: 'answer',
      replayed: false,
    });
    await expect(reopened.ports.runNativeOneShot(original)).rejects.toThrow(
      'turn-authority-missing',
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
    await reopened.close();
    hosts.pop();
    const after = new Database(dbPath, { readonly: true });
    try {
      expect(
        after
          .prepare('SELECT * FROM closure_pi_authority WHERE scope_id = ?')
          .get(mapping.conversation_id),
      ).toBeUndefined();
    } finally {
      after.close();
    }
  });

  it('reopens current native schema version with optional unused old mapping while preserving native facts', async () => {
    const projectPath = join(root, 'reopen-current12');
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) =>
        call.payload.request.messages.some((m) => m.content === 'unknown')
          ? { model: 'scripted-model', text: 'unknown' }
          : response,
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      contextWindow: 100,
      maxOutputTokens: 100,
      provenance: 'scripted-provider',
      version: 1,
    });
    const options = {
      resolveExternalModel: finiteHttpModelResolver([ref]),
      projectPath,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000 }) },
    };
    const host = await openClosureDialogueHost(options);
    hosts.push(host);
    const request = { ...input(projectPath, 'reopen'), runPlan: { planId: 'plan' } };
    await host.ports.runNativeOneShot(request);
    await host.ports.runNativeOneShot({ ...request, attempt: 2, userContent: 'unknown' });
    await host.close();
    hosts.pop();
    const dbPath = join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE closure_pi_migration (unused TEXT); INSERT INTO closure_pi_migration VALUES ('optional-remnant')",
    );
    const tables = [
      'closure_pi_owner',
      'closure_pi_session_map',
      'closure_pi_bindings',
      'closure_pi_attempts',
      'closure_pi_authority',
    ];
    const snapshot = () =>
      Object.fromEntries(
        tables.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]),
      );
    const before = snapshot();
    const attempts = before.closure_pi_attempts as {
      status: string;
      outcome_json: string;
      usage_json: string | null;
    }[];
    expect(attempts.map((row) => row.status)).toEqual(['settled', 'settled']);
    expect(JSON.parse(attempts[1].outcome_json).runBudget).toMatchObject({
      reservedTokens: 200,
      ceilingTokens: 1000,
    });
    expect(JSON.parse(attempts[1].outcome_json).runBudget.settledTokens).toBeUndefined();
    expect(attempts[1].usage_json).toBeNull();
    expect(db.prepare('SELECT version FROM closure_pi_host_schema').get()).toEqual({
      version: CLOSURE_PI_HOST_SCHEMA_VERSION,
    });
    db.close();
    const reopened = await openClosureDialogueHost(options);
    hosts.push(reopened);
    await reopened.ports.runNativeOneShot(request);
    await reopened.close();
    hosts.pop();
    const after = new Database(dbPath, { readonly: true });
    for (const name of tables) {
      const rows = after.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
      if (name === 'closure_pi_owner') {
        const afterOwners = rows as { owner_id: string; owner_epoch: number }[];
        const beforeOwners = before[name] as { owner_id: string; owner_epoch: number }[];
        expect(afterOwners.map((row) => row.owner_id)).toEqual(
          beforeOwners.map((row) => row.owner_id),
        );
        expect(afterOwners.map((row) => row.owner_epoch)).toEqual(
          beforeOwners.map((row) => row.owner_epoch + 1),
        );
      } else expect(rows).toEqual(before[name]);
    }
    expect(after.prepare('SELECT * FROM closure_pi_migration').all()).toEqual([
      { unused: 'optional-remnant' },
    ]);
    after.close();
  });
});
