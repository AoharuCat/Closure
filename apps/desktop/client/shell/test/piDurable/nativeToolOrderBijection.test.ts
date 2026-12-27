import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  PiNativeToolSpec,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { assertNativeToolLoadoutDelta } from '@closure/pi-runtime-host/runtime/piDurable/workbenchExternalSuccessor';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { finiteHttpModelResolver } from './finiteModelResolver';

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
  readonly steps: ((call: GatewayDispatchCall) => TextGenerationResponse)[] = [];
  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const step = this.steps.shift();
    if (step === undefined) throw new Error('unexpected physical scripted dispatch');
    return step(call);
  };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'native-tool-order-'));
  mkdirSync(root, { recursive: true });
  const projectPath = mkdtempSync(join(root, 'case-'));
  const script = new Script();
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([MODEL]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  hosts.push(host);
  const turn = (overrides: Partial<PiNativeTurnInput> = {}): PiNativeTurnInput => ({
    projectPath,
    modelRef: MODEL,
    permissionMode: 'edit',
    tools: [END, READ],
    toolCandidates: CANDIDATES,
    resolveTools: () => CANDIDATES,
    abort: new AbortController().signal,
    sessionId: 'session',
    userContent: 'fixture',
    requestId: 'turn-1',
    onEvent: () => {},
    ...overrides,
  });
  return { host, script, turn };
}

function names(call: GatewayDispatchCall): string[] {
  return (call.payload.request.tools ?? []).map((spec) => spec.function.name);
}

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()?.close();
});

describe('Pi 1.11.0 incremental append-to-tail tool order bijection', () => {
  it('intra-turn and cross-turn expansion of a middle candidate appended at tail succeeds', async () => {
    const f = await fixture();
    let visible: readonly PiNativeToolSpec[] = [END, READ];
    const effects: string[] = [];
    f.script.steps.push(
      () => response(END.id),
      () => response(ENTER.id),
      () => response(),
    );
    const intra = await f.host.ports.runNativeTurn(
      f.turn({ tools: [END, READ], resolveTools: () => visible }),
      async (call) => {
        effects.push(call.toolName);
        if (call.toolName === END.id) visible = CANDIDATES;
        return { output: 'ok' };
      },
    );
    expect(intra.status).toBe('completed');
    expect(f.script.calls.map(names)).toEqual([
      [END.id, READ.id],
      [END.id, READ.id, ENTER.id],
      [END.id, READ.id, ENTER.id],
    ]);
    expect(effects).toEqual([END.id, ENTER.id]);

    const g = await fixture();
    const crossEffects: string[] = [];
    g.script.steps.push(
      () => response(),
      () => response(ENTER.id),
      () => response(),
    );
    expect(
      (
        await g.host.ports.runNativeTurn(
          g.turn({ requestId: 'cross-1', tools: [END, READ], resolveTools: () => [END, READ] }),
          async () => ({ output: 'ok' }),
        )
      ).status,
    ).toBe('completed');
    const cross = await g.host.ports.runNativeTurn(
      g.turn({ requestId: 'cross-2', tools: CANDIDATES, resolveTools: () => CANDIDATES }),
      async (call) => {
        crossEffects.push(call.toolName);
        return { output: 'entered' };
      },
    );
    expect(cross.status).toBe('completed');
    expect(g.script.calls.map(names)).toEqual([
      [END.id, READ.id],
      [END.id, READ.id, ENTER.id],
      [END.id, READ.id, ENTER.id],
    ]);
    expect(crossEffects).toEqual([ENTER.id]);
  });

  it('assertNativeToolLoadoutDelta uses bijective declarations and rejects unproved reordering or drift', () => {
    const specs = [
      {
        id: 'TEST-first',
        description: 'TEST first declaration',
        parametersJson: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
      },
      {
        id: 'TEST-second',
        description: 'TEST second declaration',
        parametersJson: { type: 'object', properties: {} },
      },
      {
        id: 'TEST-third',
        description: 'TEST third declaration',
        parametersJson: { type: 'object', properties: {} },
      },
    ];
    const toDecl = (spec: (typeof specs)[number]) => ({
      name: spec.id,
      description: spec.description,
      parameters: spec.parametersJson,
    });
    const baseSpecs = specs.slice(0, 2);
    const messages = [
      { role: 'system', content: '', timestamp: 1, toolsAdded: baseSpecs.map(toDecl) },
      { role: 'assistant', content: [], timestamp: 2 },
    ] as Message[];
    const base = { rows: [], carrier: { conversationId: '1', task: '2' }, messages };
    expect(() => assertNativeToolLoadoutDelta({ ...base, expectedTools: baseSpecs })).not.toThrow();
    expect(() =>
      assertNativeToolLoadoutDelta({ ...base, expectedTools: [...baseSpecs].reverse() }),
    ).not.toThrow();
    const changed = structuredClone(baseSpecs);
    changed[0].description += ' changed';
    const parameters = structuredClone(baseSpecs);
    parameters[0].parametersJson.properties.text = { type: 'number' };
    const duplicate = [baseSpecs[0], baseSpecs[0]];
    for (const expectedTools of [changed, parameters, baseSpecs.slice(0, 1), specs, duplicate]) {
      expect(() => assertNativeToolLoadoutDelta({ ...base, expectedTools })).toThrow(
        'workbench-external-successor-tool-loadout',
      );
    }
    const prior = [specs[0], specs[2]];
    const appendDelta = {
      role: 'system' as const,
      content: '',
      timestamp: 3,
      toolsAdded: [toDecl(specs[1])],
    };
    const appendedMessages = [
      { role: 'system', content: '', timestamp: 1, toolsAdded: prior.map(toDecl) },
      { role: 'assistant', content: [], timestamp: 2 },
      appendDelta,
    ] as Message[];
    const appendedRow = {
      record: JSON.stringify({
        kind: 'pi.system',
        byTaskId: 2,
        conversationId: 1,
        model: [appendDelta],
      }),
    };
    expect(() =>
      assertNativeToolLoadoutDelta({
        rows: [appendedRow],
        carrier: { conversationId: '1', task: '2' },
        messages: appendedMessages,
        expectedTools: specs,
      }),
    ).not.toThrow();
    const tamperedOrderMessages = [
      ...messages,
      {
        role: 'system',
        content: '',
        timestamp: 3,
        toolsRemoved: [{ name: specs[0].id }],
        toolsAdded: [toDecl(specs[0])],
      },
    ] as Message[];
    expect(() =>
      assertNativeToolLoadoutDelta({
        rows: [],
        carrier: { conversationId: '1', task: '2' },
        messages: tamperedOrderMessages,
        expectedTools: baseSpecs,
      }),
    ).toThrow('workbench-external-successor-tool-loadout');
  });
});
