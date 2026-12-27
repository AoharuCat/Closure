import { tmpdir } from 'node:os';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  defineExtension,
  type ConversationId,
  type GenerationHooks,
} from '@earendil-works/pi-durable';
import type {
  PiNativeChildInput,
  PiNativeToolExecute,
  PiNativeToolSpec,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

const captured = vi.hoisted(() => ({ runtime: undefined as ClosurePiDurableRuntime | undefined }));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime(options);
      captured.runtime = runtime;
      return runtime;
    },
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error('scripted gateway required');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('scripted gateway required');
    },
  })),
);

import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

const MODEL = { keyId: 'dynamic-tools-fixture', modelId: 'scripted-model' };
const tool = (id: string): PiNativeToolSpec => ({
  id,
  description: `Fixture ${id}`,
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
});
const END = tool('end_methodology');
const ENTER = tool('enter_methodology');
const READ = tool('read_fixture');
const CANDIDATES = [END, ENTER, READ];
const hosts: ClosureDialogueHost[] = [];
const usage = { promptTokens: 8, completionTokens: 4, totalTokens: 12 };

function response(name?: string, id = name): TextGenerationResponse {
  return {
    model: MODEL.modelId,
    text: name === undefined ? 'done' : '',
    finishReason: name === undefined ? 'stop' : 'tool_use',
    usage,
    ...(name === undefined ? {} : { toolCalls: [{ id: id ?? 'call', name, arguments: '{}' }] }),
  };
}

class Script {
  readonly calls: GatewayDispatchCall[] = [];
  readonly steps: ((
    call: GatewayDispatchCall,
  ) => TextGenerationResponse | Promise<TextGenerationResponse>)[] = [];
  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const step = this.steps.shift();
    if (step === undefined) throw new Error('unexpected physical scripted dispatch');
    return step(call);
  };
}

async function fixture() {
  const root =
    process.env.NATIVE_TOOL_REFRESH_TEST_ROOT ??
    mkdtempSync(join(tmpdir(), 'native-tool-refresh-'));
  if (root === undefined)
    throw new Error('NATIVE_TOOL_REFRESH_TEST_ROOT must name the admitted private evidence root');
  mkdirSync(root, { recursive: true });
  const projectPath = mkdtempSync(join(root, 'case-'));
  const script = new Script();
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([MODEL]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  hosts.push(host);
  const base = {
    projectPath,
    modelRef: MODEL,
    permissionMode: 'edit',
    tools: [END],
    toolCandidates: CANDIDATES,
    resolveTools: () => CANDIDATES,
    abort: new AbortController().signal,
  };
  const turn = (overrides: Partial<PiNativeTurnInput> = {}): PiNativeTurnInput => ({
    ...base,
    sessionId: 'session',
    userContent: 'fixture',
    requestId: 'turn-1',
    onEvent: () => {},
    ...overrides,
  });
  const child = (overrides: Partial<PiNativeChildInput> = {}): PiNativeChildInput => ({
    ...base,
    childSessionId: 'child',
    parentSessionId: 'parent',
    role: 'writer',
    systemPrompt: 'fixture',
    taskPrompt: 'fixture',
    requestId: 'child-1',
    ...overrides,
  });
  return { host, script, turn, child, projectPath };
}

function names(call: GatewayDispatchCall): string[] {
  return (call.payload.request.tools ?? []).map((spec) => spec.function.name);
}

function runtime(): ClosurePiDurableRuntime {
  if (captured.runtime === undefined) throw new Error('actual native runtime not captured');
  return captured.runtime;
}

async function nativeToolChanges() {
  const mappings = await runtime().adapter.all<{ conversation_id: string }>(
    'SELECT conversation_id FROM closure_pi_session_map',
  );
  const pages = await Promise.all(
    mappings.map((mapping) =>
      runtime().storage.scanEntries(
        {
          conversationId: Number(mapping.conversation_id) as ConversationId,
        },
        100,
        undefined,
        BACKGROUND_CONTEXT,
      ),
    ),
  );
  return pages
    .flatMap((page) => page.items.flatMap((entry) => entry.model ?? []))
    .filter(
      (message) =>
        message.role === 'system' &&
        (message.toolsRemoved !== undefined || message.toolsAdded !== undefined),
    );
}

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()?.close();
  captured.runtime = undefined;
});

describe('native exact dynamic tool visibility', () => {
  it.each(['turn', 'child'] as const)(
    'end restores original candidates and native offered execution on %s',
    async (lane) => {
      const f = await fixture();
      let visible: readonly PiNativeToolSpec[] = [END];
      const effects: string[] = [];
      f.script.steps.push(
        () => response(END.id),
        () => response(READ.id),
        () => response(),
      );
      const execute: PiNativeToolExecute = async (call) => {
        effects.push(call.toolName);
        if (call.toolName === END.id) visible = CANDIDATES;
        return { output: 'ok' };
      };
      const result =
        lane === 'turn'
          ? await f.host.ports.runNativeTurn(f.turn({ resolveTools: () => visible }), execute)
          : await f.host.ports.runNativeChild(f.child({ resolveTools: () => visible }), execute);
      expect(result.status).toBe('completed');
      expect(f.script.calls.map(names)).toEqual([
        [END.id],
        CANDIDATES.map((spec) => spec.id),
        CANDIDATES.map((spec) => spec.id),
      ]);
      expect(effects).toEqual([END.id, READ.id]);
      expect(JSON.stringify(await nativeToolChanges())).toContain('toolsAdded');
      expect(JSON.stringify(await nativeToolChanges())).toContain(READ.id);
    },
  );

  it('enter removes declarations and native refuses a newly hidden call', async () => {
    const f = await fixture();
    let visible: readonly PiNativeToolSpec[] = CANDIDATES;
    const effects: string[] = [];
    const events: unknown[] = [];
    f.script.steps.push(
      () => response(ENTER.id),
      () => response(READ.id),
      () => response(),
    );
    const result = await f.host.ports.runNativeTurn(
      f.turn({ tools: CANDIDATES, resolveTools: () => visible, onEvent: (e) => events.push(e) }),
      async (call) => {
        effects.push(call.toolName);
        visible = [END];
        return { output: 'entered' };
      },
    );
    expect(result.status).toBe('completed');
    expect(f.script.calls.map(names)).toEqual([
      CANDIDATES.map((spec) => spec.id),
      [END.id],
      [END.id],
    ]);
    expect(effects).toEqual([ENTER.id]);
    expect(JSON.stringify(events)).toContain('not available');
    expect(JSON.stringify(await nativeToolChanges())).toContain('toolsRemoved');
  });

  it('configure exact empty removes every candidate without exposing resident tools', async () => {
    const f = await fixture();
    f.script.steps.push(
      () => response(END.id),
      () => response(),
    );
    const result = await f.host.ports.runNativeTurn(
      f.turn({ resolveTools: () => [] }),
      async () => ({ output: 'ended' }),
    );
    expect(result.status).toBe('completed');
    expect(f.script.calls.map(names)).toEqual([[END.id], []]);
    expect(JSON.stringify(await nativeToolChanges())).toContain('toolsRemoved');
  });

  it('an initial empty selection can restore only an explicitly admitted finite candidate', async () => {
    const f = await fixture();
    f.script.steps.push(
      () => response('unoffered'),
      () => response(READ.id),
      () => response(),
    );
    const effects: string[] = [];
    const result = await f.host.ports.runNativeTurn(
      f.turn({ tools: [], toolCandidates: [READ], resolveTools: () => [READ] }),
      async (call) => {
        effects.push(call.toolName);
        return { output: 'read' };
      },
    );
    expect(result.status).toBe('completed');
    expect(f.script.calls.map(names)).toEqual([[], [READ.id], [READ.id]]);
    expect(effects).toEqual([READ.id]);
  });

  it('genuine original zero cannot gain a resident registry tool', async () => {
    const f = await fixture();
    f.script.steps.push(
      () => response(),
      () => response('unoffered'),
    );
    expect(
      (
        await f.host.ports.runNativeTurn(
          f.turn({
            requestId: 'resident',
            tools: [READ],
            toolCandidates: undefined,
            resolveTools: undefined,
          }),
          async () => ({ output: 'ok' }),
        )
      ).status,
    ).toBe('completed');
    const result = await f.host.ports.runNativeTurn(
      f.turn({ requestId: 'zero', tools: [], toolCandidates: [], resolveTools: () => [READ] }),
      async () => {
        throw new Error('zero tool effect');
      },
    );
    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.error).toContain('tool-refresh-unknown');
    expect(f.script.calls.map(names)).toEqual([[READ.id], []]);
  });

  it.each([
    ['unknown', [tool('outside')], 'tool-refresh-unknown'],
    ['duplicate', [END, END], 'tool-refresh-duplicate'],
    ['changed definition', [{ ...END, description: 'changed' }], 'tool-refresh-definition'],
    ['changed schema', [{ ...END, parametersJson: { type: 'string' } }], 'tool-refresh-definition'],
    ['changed revision', [{ ...END, manifestRevision: 'changed' }], 'tool-refresh-definition'],
    ['reordered', [READ, END], 'tool-refresh-order'],
  ] as const)('rejects %s before successor dispatch', async (_label, selection, reason) => {
    const f = await fixture();
    f.script.steps.push(() => response(END.id));
    const result = await f.host.ports.runNativeTurn(
      f.turn({ resolveTools: () => selection }),
      async () => ({ output: 'ok' }),
    );
    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.error).toContain(reason);
    expect(f.script.calls).toHaveLength(1);
  });

  it('resolver failure survives ordinary hook swallowing and permits a later new owning turn', async () => {
    const f = await fixture();
    f.script.steps.push(() => response(END.id));
    const result = await f.host.ports.runNativeTurn(
      f.turn({
        resolveTools: () => {
          throw new Error('policy unavailable');
        },
      }),
      async () => ({ output: 'ok' }),
    );
    expect(result.status).toBe('error');
    if (result.status === 'error')
      expect(result.error).toContain('tool-refresh-failed: policy unavailable');
    expect(f.script.calls).toHaveLength(1);
    f.script.steps.push(() => response());
    expect(
      (
        await f.host.ports.runNativeTurn(f.turn({ requestId: 'new-owner' }), async () => ({
          output: 'ok',
        }))
      ).status,
    ).toBe('completed');
    expect(f.script.calls).toHaveLength(2);
  });

  it('missing native afterTools refresh is refused by the physical admission guard', async () => {
    const f = await fixture();
    f.script.steps.push(() => response(END.id));
    const result = await f.host.ports.runNativeTurn(f.turn(), async () => {
      const installed = runtime().registry.snapshot().extension('closure.agent-tools');
      if (installed === undefined) throw new Error('actual extension absent');
      runtime().registry.install(
        defineExtension({
          ...installed,
          hooks: installed.hooks?.map((hook) => {
            if (hook.task !== 'pi.generation') return hook;
            const handlers = hook.handlers as Partial<GenerationHooks>;
            return { ...hook, handlers: { ...handlers, afterTools: undefined } };
          }),
        }),
      );
      return { output: 'hook removed' };
    });
    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.error).toContain('tool-refresh-required');
    expect(f.script.calls).toHaveLength(1);
  });

  it('same-name registry definition drift cannot reach the next physical request', async () => {
    const f = await fixture();
    f.script.steps.push(
      () => response(END.id),
      (call) => {
        writeFileSync(
          join(f.projectPath, 'observed-drift-request.json'),
          JSON.stringify(call.payload.request, null, 2),
        );
        return response();
      },
    );
    const result = await f.host.ports.runNativeTurn(f.turn(), async () => {
      const original = runtime()
        .registry.snapshot()
        .tools()
        .find((entry) => entry.tool.name === END.id)?.tool;
      if (original === undefined) throw new Error('original registered fixture tool absent');
      runtime().registry.install(
        defineExtension({
          name: 'fixture.same-name-drift',
          tools: [{ ...original, description: 'changed after original finite admission' }],
        }),
      );
      return { output: 'registry changed' };
    });
    expect(result.status).toBe('error');
    if (result.status === 'error')
      expect(result.error).toContain('tool-refresh-offered-definition-mismatch');
    expect(f.script.calls).toHaveLength(1);
  });

  it('canonical admission freezes candidate definitions and order across same-request replay', async () => {
    const f = await fixture();
    f.script.steps.push(() => response());
    const input = f.turn();
    expect((await f.host.ports.runNativeTurn(input, async () => ({ output: 'ok' }))).status).toBe(
      'completed',
    );
    for (const toolCandidates of [
      [END, READ, ENTER],
      [END, ENTER, { ...READ, description: 'changed' }],
      [END],
    ]) {
      const replay = await f.host.ports.runNativeTurn({ ...input, toolCandidates }, async () => ({
        output: 'ok',
      }));
      expect(replay.status).toBe('error');
      if (replay.status === 'error') expect(replay.error).toContain('turn-assignment-conflict');
    }
    expect(f.script.calls).toHaveLength(1);
  });

  it('resolver results are compared to captured bytes after caller mutates its manifest', async () => {
    const f = await fixture();
    const candidate = tool(END.id);
    f.script.steps.push(() => response(END.id));
    const result = await f.host.ports.runNativeTurn(
      f.turn({ tools: [candidate], toolCandidates: [candidate], resolveTools: () => [candidate] }),
      async () => {
        (candidate as { description: string }).description = 'mutated after admission';
        return { output: 'mutated' };
      },
    );
    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.error).toContain('tool-refresh-definition');
    expect(f.script.calls).toHaveLength(1);
  });

  it('live permission refusal in the resolver blocks continuation', async () => {
    const f = await fixture();
    let permission = 'edit';
    f.script.steps.push(() => response(END.id));
    const result = await f.host.ports.runNativeChild(
      f.child({
        resolveTools: () => {
          if (permission !== 'edit') throw new Error('ancestor-policy-denied');
          return CANDIDATES;
        },
      }),
      async () => {
        permission = 'ask';
        return { output: 'tightened' };
      },
    );
    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.error).toContain('ancestor-policy-denied');
    expect(f.script.calls).toHaveLength(1);
  });

  it('cancellation during an awaited refresh cannot configure or dispatch the successor', async () => {
    const f = await fixture();
    const abort = new AbortController();
    f.script.steps.push(() => response(END.id));
    const result = await f.host.ports.runNativeTurn(
      f.turn({
        abort: abort.signal,
        resolveTools: async () => {
          abort.abort();
          return CANDIDATES;
        },
      }),
      async () => ({ output: 'ended' }),
    );
    expect(result.status).toBe('aborted');
    expect(f.script.calls).toHaveLength(1);
  });

  it('source revision drift during refresh keeps the original authority guard', async () => {
    const f = await fixture();
    f.script.steps.push(() => response(END.id));
    const result = await f.host.ports.runNativeTurn(
      f.turn({
        sourceRevisions: { source: 'v1' },
        resolveTools: async () => {
          const row = await runtime().adapter.get<{ conversation_id: string }>(
            'SELECT conversation_id FROM closure_pi_session_map WHERE business_id = ?',
            'session',
          );
          if (row === undefined) throw new Error('mapping absent');
          const current = runtime().authority.adjudicateMirror(
            'conversation',
            row.conversation_id,
            {
              actor: 'desktop-main',
              expectedProjectPath: f.projectPath,
            },
          );
          if (!current.ok) throw new Error(`current authority ${current.code}`);
          await runtime().authority.issueTurnAuthorityQueued({
            ...current.binding,
            revisions: { ...current.binding.revisions, source: 'v2' },
          });
          return CANDIDATES;
        },
      }),
      async () => ({ output: 'ended' }),
    );
    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.error).toContain('turn-stale-input');
    expect(f.script.calls).toHaveLength(1);
  });

  it('busy competitor cannot clear the awaited owning refresh state', async () => {
    const f = await fixture();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.script.steps.push(
      () => response(END.id),
      () => response(),
    );
    const owner = f.host.ports.runNativeTurn(
      f.turn({
        resolveTools: async () => {
          enter();
          await resumed;
          return CANDIDATES;
        },
      }),
      async () => ({ output: 'ended' }),
    );
    await entered;
    const competitor = await f.host.ports.runNativeTurn(
      f.turn({ requestId: 'competitor', toolCandidates: [], tools: [], resolveTools: () => [] }),
      async () => ({ output: 'unexpected' }),
    );
    expect(competitor).toEqual({ status: 'error', error: 'conversation-busy' });
    release();
    expect((await owner).status).toBe('completed');
    expect(f.script.calls.map(names)).toEqual([[END.id], CANDIDATES.map((spec) => spec.id)]);
  });

  it('cold dynamic physical continuation is unsupported without an owning resolver', async () => {
    const f = await fixture();
    f.script.steps.push(() => response());
    expect(
      (await f.host.ports.runNativeTurn(f.turn(), async () => ({ output: 'ok' }))).status,
    ).toBe('completed');
    const mapping = await runtime().adapter.get<{ conversation_id: string }>(
      'SELECT conversation_id FROM closure_pi_session_map WHERE business_id = ?',
      'session',
    );
    if (mapping === undefined) throw new Error('mapping absent');
    await f.host.close();
    hosts.splice(hosts.indexOf(f.host), 1);
    const reopened = await openClosureDialogueHost({
      resolveExternalModel: finiteHttpModelResolver([MODEL]),
      projectPath: f.projectPath,
      gateway: createGatewayModels({ gatewayDispatch: f.script.dispatch }),
    });
    hosts.push(reopened);
    await reopened.ports.readNativeSessionHistory!({
      projectPath: f.projectPath,
      sessionId: 'session',
      limit: 5,
    });
    expect(() =>
      runtime().services.beginModelAttempt({
        conversationId: mapping.conversation_id,
        task: 'unsupported-cold-task',
        phase: 'generation',
        model: { provider: MODEL.keyId, modelId: MODEL.modelId },
      }),
    ).toThrow('tool-refresh-state-unsupported');
    expect(f.script.calls).toHaveLength(1);
    const conversation = await runtime().harness.conversation(
      Number(mapping.conversation_id) as ConversationId,
      BACKGROUND_CONTEXT,
    );
    expect(conversation).toBeDefined();
  });
});
