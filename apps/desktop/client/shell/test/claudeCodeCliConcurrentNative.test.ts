import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { PiNativeToolCall, PiNativeTurnInput, ResolvedModel } from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.env.TEMP },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('HTTP engine forbidden');
  },
  handleGenerateTextStream: () => {
    throw new Error('HTTP engine forbidden');
  },
  resolveModel: () => {
    throw new Error('owned model resolution required');
  },
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import {
  CLAUDE_CLI_VERSION,
  CLAUDE_SDK_VERSION,
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    _setModelConfigDirForTest(null);
  }
});
const enabled = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1';
type Lane = 'A' | 'B';
const lanes = ['A', 'B'] as const;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const tool = (lane: Lane) => ({
  id: `read_owned_${lane}`,
  description: `Read only the owned ${lane} project note`,
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
});
function snapshot(projectPath: string) {
  const db = new Database(join(projectPath, '.orison/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return {
      records: (db.prepare('SELECT record FROM entries ORDER BY id').all() as { record: string }[])
        .map((row) => row.record)
        .join('\n'),
      attempts: db
        .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid')
        .all() as {
        status: string;
        usage_json: string | null;
        outcome_json: string;
      }[],
    };
  } finally {
    db.close();
  }
}

describe.skipIf(!enabled)('installed Claude SDK with independent native projects', () => {
  it('completes B while A waits and rejects foreign sources and cancelled late results', async () => {
    const root = mkdtempSync(join(tmpdir(), 'closure-claude-concurrent-native-'));
    writeFileSync(
      join(root, '.closure-m23-owner'),
      'Owned synthetic concurrent native fixture; retained',
      { flag: 'wx' },
    );
    const projects = { A: join(root, 'project-A'), B: join(root, 'project-B') };
    const configs = { A: join(root, 'config-A.json'), B: join(root, 'config-B.json') };
    for (const lane of lanes) mkdirSync(projects[lane]);
    _setModelConfigDirForTest(join(root, 'model-config'));
    const requests: Record<Lane, number> = { A: 0, B: 0 };
    let credentialFreeHealthChecks = 0;
    const rejectedRequests: string[] = [];
    const server = createServer(async (request, response) => {
      request.setEncoding('utf8');
      let text = '';
      for await (const chunk of request) {
        text += chunk;
        if (text.length > 2 * 1024 * 1024) {
          rejectedRequests.push('body-size');
          response.writeHead(413);
          response.end();
          return;
        }
      }
      // The installed CLI probes the selected endpoint before the Messages request.
      if (
        request.method === 'HEAD' &&
        request.url === '/api/hello' &&
        !text &&
        !request.headers.authorization &&
        !request.headers['x-api-key']
      ) {
        credentialFreeHealthChecks++;
        response.writeHead(200);
        response.end();
        return;
      }
      const lane =
        request.headers['x-api-key'] === 'owned-loopback-A'
          ? 'A'
          : request.headers['x-api-key'] === 'owned-loopback-B'
            ? 'B'
            : undefined;
      if (!lane || request.headers.authorization) {
        rejectedRequests.push(
          `authentication:${request.method}:${request.url?.split('?')[0]}:authorization=${Boolean(request.headers.authorization)}:key=${Boolean(request.headers['x-api-key'])}`,
        );
        response.writeHead(403);
        response.end();
        return;
      }
      if (request.method !== 'POST' || !request.url?.startsWith('/v1/messages')) {
        rejectedRequests.push('route');
        response.writeHead(404);
        response.end();
        return;
      }
      if (request.url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"input_tokens":10}');
        return;
      }
      const body = JSON.parse(text) as { model: string; tools?: { name: string }[] };
      const other: Lane = lane === 'A' ? 'B' : 'A';
      if (
        !text.includes(`CLAUDE_CONCURRENT_${lane}`) ||
        text.includes(`CLAUDE_CONCURRENT_${other}`)
      ) {
        rejectedRequests.push('cross-project-prompt');
        response.writeHead(400);
        response.end();
        return;
      }
      const ordinal = ++requests[lane];
      if (ordinal > 2) {
        rejectedRequests.push('extra-response');
        response.writeHead(400);
        response.end();
        return;
      }
      const toolName = `mcp__closure__${tool(lane).id}`;
      if (
        !body.tools?.some((item) => item.name === toolName) ||
        body.tools.some((item) => item.name === `mcp__closure__${tool(other).id}`)
      ) {
        rejectedRequests.push('cross-project-face');
        response.writeHead(400);
        response.end();
        return;
      }
      const usage =
        lane === 'A'
          ? { input_tokens: 101, output_tokens: 3 }
          : ordinal === 1
            ? { input_tokens: 211, output_tokens: 5 }
            : { input_tokens: 13, output_tokens: 7 };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, data: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', {
        message: {
          id: `owned-response-${lane}-${ordinal}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: usage.input_tokens,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      if (ordinal === 1) {
        // Reuse the same provider call ID across projects; native ownership must isolate it.
        event('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: 'shared-wire-call', name: toolName, input: {} },
        });
        event('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        });
      } else {
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        event('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: `OWNED_FINAL_${lane}` },
        });
      }
      event('content_block_stop', { index: 0 });
      event('message_delta', {
        delta: { stop_reason: ordinal === 1 ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: usage.output_tokens },
      });
      event('message_stop', {});
      response.end();
    });
    const hosts: Partial<Record<Lane, ClosureDialogueHost>> = {};
    const controllers = { A: new AbortController(), B: new AbortController() };
    const pending: Partial<Record<Lane, Promise<unknown>>> = {};
    const processes: OwnedClaudeProcesses[] = [],
      pids: number[] = [];
    const profiles: { lane: Lane; cwd: string; identity: string }[] = [];
    const heldA = deferred(),
      releaseA = deferred();
    const evidence: { result?: Record<string, unknown> } = {};
    const registration: { unregister?: () => void } = {};
    cleanup.push(async () => {
      for (const lane of lanes) controllers[lane].abort();
      releaseA.resolve();
      for (const owner of processes) await owner.close();
      await Promise.allSettled(Object.values(pending));
      for (const host of Object.values(hosts)) await host.close();
      registration.unregister?.();
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      const allOwnedPidsGone = pids.every((pid) => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
      if (process.env.CLAUDE_M23_RECEIPT)
        writeFileSync(
          process.env.CLAUDE_M23_RECEIPT,
          JSON.stringify(
            {
              ...(evidence.result ?? { status: 'failed', m23Passed: false }),
              requests,
              rejectedRequests,
              credentialFreeHealthChecks,
              retainedProjectRoot: root,
              retainedProfileRoots: profiles.map((profile) => profile.cwd),
              allOwnedPidsGone,
              actualAuthenticationOrUpstreamModelCalls: 0,
              deletion: false,
            },
            null,
            2,
          ),
        );
      expect(allOwnedPidsGone).toBe(true);
      expect(existsSync(root) && profiles.every((profile) => existsSync(profile.cwd))).toBe(true);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const lane of lanes)
      writeFileSync(
        configs[lane],
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: origin,
            ANTHROPIC_API_KEY: `owned-loopback-${lane}`,
          },
        }),
        { flag: 'wx' },
      );
    const executable = await resolveClaudeExecutable();
    if (!executable) throw new Error('installed-claude-missing');
    const adapter = createClaudeCodeCliAdapter({
      resolveExecutable: async () => executable,
      createProfile: async (selected) => {
        const lane = lanes.find((value) => configs[value] === selected);
        if (!lane) throw new Error('owned-configuration-source-required');
        const profile = await createClaudeProfile(selected);
        profiles.push({ lane, cwd: profile.cwd, identity: profile.identity });
        expect(profile.configuration?.configurationEndpoint).toBe(origin);
        expect(profile.env.ANTHROPIC_API_KEY).toBe(`owned-loopback-${lane}`);
        // Retain this synthetic profile; process closure is independently checked below.
        return { ...profile, close: async () => {} };
      },
      createProcesses: () => {
        const owned = new OwnedClaudeProcesses(),
          spawn = owned.spawn;
        owned.spawn = (options) => {
          const child = spawn(options) as ReturnType<typeof spawn> & { pid?: number };
          if (child.pid !== undefined) pids.push(child.pid);
          return child;
        };
        processes.push(owned);
        return owned;
      },
    });
    registration.unregister = registerCliProviderAdapter(adapter);
    for (const lane of lanes)
      hosts[lane] = await openClosureDialogueHost({
        projectPath: projects[lane],
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('HTTP engine forbidden');
          },
        }),
        qualifyExternalTurn: () => undefined,
        resolveExternalTurnMode: (_ref, hasTools) => (hasTools ? 'closure-tools' : 'text-only'),
        resolveExternalModel: (ref) =>
          ({
            ...ref,
            protocol: 'claude-code-cli',
            cliExecutable: executable,
            cliConfigRef: configs[lane],
            baseUrl: origin,
            apiKey: `owned-loopback-${lane}`,
            capability: 'text',
          }) as ResolvedModel,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: lane === 'A' ? 1000 : 2000 }) },
      });
    const input = (lane: Lane): PiNativeTurnInput => ({
      projectPath: projects[lane],
      sessionId: `owned-session-${lane}`,
      requestId: `owned-original-${lane}`,
      userContent: `CLAUDE_CONCURRENT_${lane}: read only this project's note, then finish.`,
      externalMode: 'closure-tools',
      modelRef: { keyId: `owned-key-${lane}`, modelId: 'haiku' },
      permissionMode: 'suggest',
      maxRounds: 4,
      tools: [tool(lane)],
      toolCandidates: [tool(lane)],
      resolveTools: async () => [tool(lane)],
      runPlan: { planId: `owned-plan-${lane}` },
      abort: controllers[lane].signal,
      onEvent: () => {},
    });
    const a = input('A'),
      b = input('B');
    let callA: PiNativeToolCall | undefined;
    const executions = { A: 0, B: 0 };
    let foreignRefused = false;
    const runningA = hosts.A!.ports.runNativeTurn(a, async (call) => {
      executions.A++;
      expect(call.toolName).toBe(tool('A').id);
      callA = call;
      heldA.resolve();
      await releaseA.promise;
      expect(call.abort?.aborted).toBe(true);
      return { output: 'OWNED_LATE_A_MUST_NOT_COMMIT' };
    });
    pending.A = runningA;
    await Promise.race([
      heldA.promise,
      runningA.then((result) => {
        throw new Error(`A ended before held callback: ${JSON.stringify(result)}`);
      }),
    ]);
    const runningB = hosts.B!.ports.runNativeTurn(b, async (call) => {
      executions.B++;
      expect(call.toolName).toBe(tool('B').id);
      expect(call.args).toEqual({});
      const before = { ...requests };
      const foreign = await hosts.B!.ports.runNativeChild(
        {
          projectPath: projects.B,
          parentSessionId: b.sessionId,
          childSessionId: 'foreign-child',
          requestId: 'foreign-request',
          role: 'reader',
          systemPrompt: '',
          taskPrompt: 'Must not dispatch',
          modelRef: b.modelRef,
          tools: [],
          maxRounds: 1,
          permissionMode: 'readonly',
          abort: call.abort!,
          origin: {
            sessionId: a.sessionId,
            originalRequestId: a.requestId,
            requireNativeParent: true,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: callA!.sourceMessageId!,
              callId: callA!.callId,
              callIndex: callA!.callIndex!,
              toolName: callA!.toolName,
            },
          },
        },
        async () => {
          throw new Error('foreign effect forbidden');
        },
      );
      foreignRefused = foreign.status !== 'completed';
      expect(foreignRefused).toBe(true);
      expect(requests).toEqual(before);
      return { output: 'OWNED_RESULT_B' };
    });
    pending.B = runningB;
    expect(await runningB).toMatchObject({ status: 'completed' });
    expect(requests).toEqual({ A: 1, B: 2 });
    expect(executions).toEqual({ A: 1, B: 1 });
    controllers.A.abort();
    releaseA.resolve();
    expect((await runningA).status).not.toBe('completed');
    const stateA = snapshot(projects.A),
      stateB = snapshot(projects.B);
    expect(stateA.records).not.toContain('OWNED_LATE_A_MUST_NOT_COMMIT');
    expect(stateA.records).not.toContain('OWNED_RESULT_B');
    expect(stateB.records).toContain('OWNED_RESULT_B');
    expect(stateB.records).toContain('OWNED_FINAL_B');
    expect(stateB.records).not.toContain('OWNED_LATE_A');
    expect(stateA.attempts).toHaveLength(1);
    expect(stateB.attempts).toHaveLength(1);
    const rowA = stateA.attempts[0],
      rowB = stateB.attempts[0];
    const budgetA = JSON.parse(rowA.outcome_json).runBudget,
      budgetB = JSON.parse(rowB.outcome_json).runBudget;
    expect(rowA.status).not.toBe('settled');
    expect(budgetA.settledTokens).toBeUndefined();
    expect(rowB.status).toBe('settled');
    expect(budgetB.settledTokens).toBe(236);
    expect(budgetA.budgetRef).not.toBe(budgetB.budgetRef);
    expect(rejectedRequests).toEqual([]);
    const identities = lanes.map(
      (lane) =>
        new Set(
          profiles.filter((profile) => profile.lane === lane).map((profile) => profile.identity),
        ),
    );
    expect(identities[0].size).toBe(1);
    expect(identities[1].size).toBe(1);
    expect([...identities[0]][0]).not.toBe([...identities[1]][0]);
    expect(new Set(profiles.map((profile) => profile.cwd)).size).toBe(profiles.length);
    expect(profiles.filter((profile) => profile.lane === 'A').length).toBeGreaterThan(0);
    expect(profiles.filter((profile) => profile.lane === 'B').length).toBeGreaterThan(0);
    evidence.result = {
      status: 'completed',
      m23Passed: true,
      cliVersion: CLAUDE_CLI_VERSION,
      sdkVersion: CLAUDE_SDK_VERSION,
      nativeProjects: 2,
      executions,
      bCompletedWhileAHeld: true,
      cancelledLateResultWithheld: true,
      foreignOriginalLocatorRefused: foreignRefused,
      independentConfigurationProfilesAndBudgets: true,
      aObservedUsage: rowA.usage_json ? JSON.parse(rowA.usage_json) : null,
      aSettled: false,
      bSettledTokens: budgetB.settledTokens,
      qualificationScope:
        'Controlled installed CLI/native concurrency; not actual account, App UX or profile deletion.',
    };
  }, 120_000);
});
