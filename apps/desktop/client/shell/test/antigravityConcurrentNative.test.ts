import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import {
  defaultAgyPoolDeps,
  installAgyBridgeCore,
  uninstallAgyBridgeCoreForTest,
  renderAgentMarkdown,
  CLOSURE_BRIDGE_AGENT,
} from '@closure/model-protocols';
import type {
  CliTurnInput,
  GenerationUsage,
  PiNativeToolCall,
  PiNativeTurnInput,
  ResolvedModel,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.env.TEMP },
  ipcMain: { handle: () => undefined },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('Legacy executor forbidden');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('HTTP engine forbidden');
  },
  handleGenerateTextStream: () => {
    throw new Error('HTTP engine forbidden');
  },
  resolveModel: () => {
    throw new Error('Owned resolution required');
  },
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { createAntigravityCliAdapter } from '../main/runtime/cliBridge/antigravityAdapter';
import { createAgyBridgeRegistry, prepareBridgeHome } from '../main/ipc/agyBridge';
import { spawnRealCli } from '../../../../../packages/model-protocols/src/antigravityCli/driver';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    uninstallAgyBridgeCoreForTest();
    _setModelConfigDirForTest(null);
  }
});
const enabled = process.env.CLOSURE_AGY134_CONCURRENT_NATIVE === '1';
const installed = process.env.CLOSURE_AGY_BIN || 'C:/Users/testuser/AppData/Local/agy/bin/agy.exe';
const pin = '7ebd139553a276ea9399d429a77bc2802c9941dd3cecbe8ee6ad7776c50abcb1';
const modelId = 'gemini-3.8-flash-low';
type Lane = 'A' | 'B';
const lanes = ['A', 'B'] as const;
const tool = (lane: Lane) => ({
  id: `read_owned_${lane}`,
  description: `Read only the owned ${lane} project note`,
  parametersJson: {
    type: 'object',
    properties: { marker: { type: 'string', enum: [lane] } },
    required: ['marker'],
    additionalProperties: false,
  },
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function snapshot(project: string) {
  const db = new Database(join(project, '.orison/runtime/pi-durable.sqlite'), { readonly: true });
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
type RequestBody = {
  request?: RequestBody;
  model?: string;
  systemInstruction?: unknown;
  contents?: unknown;
  tools?: { functionDeclarations?: { name: string }[] }[];
};

describe.skipIf(!enabled)(
  'installed AGY 1.3.4 consumer route with simultaneous native projects',
  () => {
    it('finishes B while A is held and isolates identical pipe IDs, foreign origins, cancellation and usage', async () => {
      const bytes = readFileSync(installed);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(pin);
      const root = mkdtempSync(join(tmpdir(), 'closure-agy-account-probe-')),
        owner = randomUUID();
      const executable = join(root, 'agy.exe');
      writeFileSync(executable, bytes, { flag: 'wx' });
      const marker = {
        owner,
        pid: process.pid,
        executable,
        executableSource: installed,
        binaryPin: pin,
      };
      writeFileSync(join(root, 'owner.json'), JSON.stringify(marker), { flag: 'wx' });
      const projects = { A: join(root, 'project-A'), B: join(root, 'project-B') };
      const configs = { A: join(root, 'auth-A/.gemini'), B: join(root, 'auth-B/.gemini') };
      for (const lane of lanes) {
        mkdirSync(projects[lane]);
        mkdirSync(join(configs[lane], 'antigravity-cli'), { recursive: true });
        const jwt = `${Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(
          JSON.stringify({
            sub: '123456789012345678901',
            email: 'owned-fixture@example.invalid',
            email_verified: true,
            iss: 'https://accounts.google.com',
            aud: 'owned-fixture',
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        ).toString('base64url')}.${Buffer.from('owned-synthetic-signature').toString('base64url')}`;
        writeFileSync(
          join(configs[lane], 'antigravity-cli/antigravity-oauth-token'),
          JSON.stringify({
            token: {
              access_token: `synthetic-closure-${lane}`,
              token_type: 'Bearer',
              refresh_token: 'synthetic-never-refresh',
              expiry: '2099-01-01T00:00:00Z',
            },
            auth_method: 'consumer',
            id_token: jwt,
          }),
          { flag: 'wx' },
        );
        writeFileSync(join(configs[lane], 'antigravity-cli/installation_id'), randomUUID(), {
          flag: 'wx',
        });
        writeFileSync(
          join(configs[lane], 'google_accounts.json'),
          JSON.stringify({ active: 'owned-fixture@example.invalid', old: [] }),
          { flag: 'wx' },
        );
        writeFileSync(join(configs[lane], 'PRIVATE_HISTORY_CANARY'), 'Never copy this', {
          flag: 'wx',
        });
      }
      _setModelConfigDirForTest(join(root, 'model-config'));
      const sourceHashes = lanes.map((lane) =>
        createHash('sha256')
          .update(readFileSync(join(configs[lane], 'antigravity-cli/antigravity-oauth-token')))
          .digest('hex'),
      );
      const requests: Record<Lane, number> = { A: 0, B: 0 },
        profiles: Partial<Record<Lane, string>> = {};
      const rejected: string[] = [],
        blockedTls: string[] = [],
        identityShims: unknown[] = [],
        mcpPids: number[] = [];
      const observed: Record<Lane, GenerationUsage[]> = { A: [], B: [] };
      const dispatched: CliTurnInput[] = [],
        children: ReturnType<typeof spawnRealCli>[] = [],
        rawChildren: ChildProcess[] = [];
      const hosts: Partial<Record<Lane, ClosureDialogueHost>> = {},
        pending: Partial<Record<Lane, Promise<unknown>>> = {};
      const controllers = { A: new AbortController(), B: new AbortController() },
        heldA = deferred(),
        releaseA = deferred();
      const registry = createAgyBridgeRegistry({ warn: () => {} });
      const state: { unregister?: () => void; evidence?: Record<string, unknown> } = {};
      const server = createServer(async (request, response) => {
        request.setEncoding('utf8');
        let text = '';
        for await (const chunk of request) {
          text += chunk;
          if (text.length > 2 * 1024 * 1024) {
            rejected.push('body-size');
            response.writeHead(413);
            response.end();
            return;
          }
        }
        if (request.url?.startsWith('/unleash')) {
          response.setHeader('content-type', 'application/json');
          response.end('{"version":2,"features":[]}');
          return;
        }
        const lane =
          request.headers.authorization === 'Bearer synthetic-closure-A'
            ? 'A'
            : request.headers.authorization === 'Bearer synthetic-closure-B'
              ? 'B'
              : undefined;
        if (!lane) {
          rejected.push('non-synthetic-auth');
          response.writeHead(403);
          response.end();
          return;
        }
        const reply = (value: unknown) => {
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(value));
        };
        if (request.url?.startsWith('/owned-userinfo')) {
          reply({
            id: '123456789012345678901',
            email: 'owned-fixture@example.invalid',
            verified_email: true,
          });
          return;
        }
        if (request.url?.includes('loadCodeAssist')) {
          reply({
            cloudaicompanionProject: 'owned-fixture-project',
            currentTier: { id: 'free-tier', name: 'Owned fixture' },
            allowedTiers: [{ id: 'free-tier', name: 'Owned fixture', isDefault: true }],
          });
          return;
        }
        if (request.url?.includes('fetchAdminControls')) {
          reply({
            adminControlsApplicable: true,
            mcpSetting: {
              mcpEnabled: true,
              mcpConfigJson: readFileSync(
                join(profiles[lane]!, '.gemini/config/mcp_config.json'),
                'utf8',
              ),
            },
          });
          return;
        }
        if (request.url?.includes('listExperiments')) {
          reply({ flags: [{ name: 'enable-customization-kind-mcp', boolValue: true }] });
          return;
        }
        if (request.url?.includes('fetchAvailableModels')) {
          reply({
            defaultAgentModelId: modelId,
            agentModelSorts: [{ displayName: 'Owned fixture', groups: [{ modelIds: [modelId] }] }],
            commandModelIds: [modelId],
            models: {
              [modelId]: {
                model: 'MODEL_GOOGLE_GEMINI_COSMICFORGE',
                displayName: 'Gemini 3.8 Flash (Low)',
                vertexModelId: 'gemini-3.8-flash',
                supportsImages: true,
                supportedMimeTypes: { 'image/png': true },
                maxTokens: 65536,
                supportsDeferredToolLoading: true,
                toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE',
                apiProvider: 'API_PROVIDER_GOOGLE_VERTEX',
                modelProvider: 'MODEL_PROVIDER_GOOGLE',
                supportsCumulativeContext: true,
              },
            },
          });
          return;
        }
        if (!request.url?.toLowerCase().includes('generatecontent')) {
          reply({});
          return;
        }
        const parsed = JSON.parse(text) as RequestBody,
          body = parsed.request ?? parsed;
        if (JSON.stringify(body.systemInstruction).includes('conversation title generator')) {
          const value = {
            response: {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'Owned fixture' }] },
                  finishReason: 'STOP',
                  index: 0,
                },
              ],
              usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
            },
          };
          if (request.url?.includes('streamGenerateContent')) {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.end(`data: ${JSON.stringify(value)}\n\n`);
          } else reply(value);
          return;
        }
        const other: Lane = lane === 'A' ? 'B' : 'A',
          prompt = JSON.stringify(body.contents);
        if (
          (parsed.model ?? body.model) !== modelId ||
          !prompt.includes(`AGY_CONCURRENT_${lane}`) ||
          prompt.includes(`AGY_CONCURRENT_${other}`)
        ) {
          rejected.push('cross-project-prompt-or-model');
          response.writeHead(400);
          response.end();
          return;
        }
        const names = (body.tools ?? [])
          .flatMap((value) => value.functionDeclarations ?? [])
          .map((value) => value.name);
        if (
          !names.includes('call_mcp_tool') ||
          names.some(
            (name) =>
              !['call_mcp_tool', 'list_resources', 'read_resource', 'manage_task'].includes(name),
          )
        ) {
          rejected.push('native-effect-face-expanded');
          response.writeHead(400);
          response.end();
          return;
        }
        const ordinal = ++requests[lane];
        if (ordinal > 2) {
          rejected.push('extra-response');
          response.writeHead(400);
          response.end();
          return;
        }
        const parts =
          ordinal === 1
            ? [
                {
                  functionCall: {
                    name: 'call_mcp_tool',
                    args: {
                      ServerName: 'novel-writing',
                      ToolName: tool(lane).id,
                      Arguments: { marker: lane },
                      toolAction: 'Read owned note',
                      toolSummary: 'Owned concurrent tool',
                    },
                  },
                },
              ]
            : [{ text: `OWNED_FINAL_${lane}` }];
        const usage =
          lane === 'A'
            ? { promptTokenCount: 101, candidatesTokenCount: 3, totalTokenCount: 104 }
            : ordinal === 1
              ? { promptTokenCount: 211, candidatesTokenCount: 5, totalTokenCount: 216 }
              : { promptTokenCount: 13, candidatesTokenCount: 7, totalTokenCount: 20 };
        const value = {
          response: {
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
            usageMetadata: usage,
          },
        };
        if (request.url.includes('streamGenerateContent')) {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(`data: ${JSON.stringify(value)}\n\n`);
        } else reply(value);
      });
      server.on('connect', (request, socket) => {
        blockedTls.push(request.url?.split(':')[0] ?? 'unknown');
        socket.on('error', () => {});
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      });
      cleanup.push(async () => {
        for (const lane of lanes) controllers[lane].abort();
        releaseA.resolve();
        for (const child of children) if (!child.hasExited()) child.kill();
        if (!children.length)
          for (const child of rawChildren)
            if (child.exitCode === null && child.signalCode === null) {
              execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                windowsHide: true,
                timeout: 10_000,
              });
            }
        await Promise.allSettled(Object.values(pending));
        if (children.length)
          await vi.waitFor(() => expect(children.every((child) => child.hasExited())).toBe(true), {
            timeout: 10_000,
          });
        for (const host of Object.values(hosts)) await host.close();
        state.unregister?.();
        registry.disposeAll();
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((done) => server.close(() => done()));
        const ownedPidsGone = [...rawChildren.map((child) => child.pid!), ...mcpPids].every(
          (pid) => {
            try {
              process.kill(pid, 0);
              return false;
            } catch {
              return true;
            }
          },
        );
        expect(ownedPidsGone).toBe(true);
        expect(createHash('sha256').update(readFileSync(executable)).digest('hex')).toBe(pin);
        expect(createHash('sha256').update(readFileSync(installed)).digest('hex')).toBe(pin);
        for (const [index, lane] of lanes.entries())
          expect(
            createHash('sha256')
              .update(readFileSync(join(configs[lane], 'antigravity-cli/antigravity-oauth-token')))
              .digest('hex'),
          ).toBe(sourceHashes[index]);
        if (process.env.AGY_M23_RECEIPT)
          writeFileSync(
            process.env.AGY_M23_RECEIPT,
            JSON.stringify(
              {
                ...(state.evidence ?? { status: 'failed', m23Passed: false }),
                version: '1.3.4',
                sha256: pin,
                requests,
                rejected,
                blockedTls,
                identityShims,
                cliPids: rawChildren.map((child) => child.pid),
                mcpPids,
                ownedPidsGone,
                retainedRoot: root,
                profiles,
                realAuthenticatedOrUpstreamModelRequests: 0,
                deletion: false,
                scope:
                  'Installed CLI consumer serialization and real native SQLite concurrency; not actual account entitlement or App/image comprehension.',
              },
              null,
              2,
            ),
          );
        expect(existsSync(root)).toBe(true);
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      // Workspace dependencies may be externalized by Vitest. Node's documented
      // built-in export sync retains the actual driver spawn while exposing its
      // owned PID to this one-process fixture; it is restored on cleanup.
      const childProcess = createRequire(import.meta.url)(
        'node:child_process',
      ) as typeof import('node:child_process');
      const actualSpawn = childProcess.spawn;
      childProcess.spawn = ((...args: Parameters<typeof actualSpawn>) => {
        const child = actualSpawn(...args);
        if (
          isAbsolute(args[0]) &&
          realpathSync.native(args[0]).toLowerCase() ===
            realpathSync.native(executable).toLowerCase()
        ) {
          rawChildren.push(child);
          expect(child.pid).toBeDefined();
          writeFileSync(
            join(root, 'owner.json'),
            JSON.stringify({ ...marker, childPid: child.pid }),
          );
          const shimPath = process.env.CLOSURE_AGY_OWNED_IDENTITY_SHIM;
          if (!shimPath) throw new Error('CLOSURE_AGY_OWNED_IDENTITY_SHIM is not configured');
          const shim = execFileSync('python', [resolve(shimPath), root, endpoint], {
            windowsHide: true,
            timeout: 10_000,
            maxBuffer: 64 * 1024,
            encoding: 'utf8',
          });
          identityShims.push(JSON.parse(shim));
        }
        return child;
      }) as typeof actualSpawn;
      syncBuiltinESMExports();
      cleanup.push(async () => {
        childProcess.spawn = actualSpawn;
        syncBuiltinESMExports();
      });
      const poolDeps = defaultAgyPoolDeps(),
        homeRoot = join(root, 'homes');
      installAgyBridgeCore({
        homeRoot,
        bridgeAgentMarkdown: renderAgentMarkdown(CLOSURE_BRIDGE_AGENT),
        warn: () => {},
        openBridgeSession: async (input) => registry.openSession(input),
        writeHomePayload: (input) =>
          prepareBridgeHome({
            ...input,
            homeRoot,
            realHome: join(root, 'unselected-home'),
            mcpServerPath: resolve('resources/agy-bridge/mcpServer.mjs'),
            execPath: process.execPath,
            pid: process.pid,
          }),
        poolDeps: {
          ...poolDeps,
          spawn: (exe, args, options) => {
            const home = options.env?.HOME;
            if (!home) throw new Error('Owned home missing');
            const token = JSON.parse(
              readFileSync(join(home, '.gemini/antigravity-cli/antigravity-oauth-token'), 'utf8'),
            ) as { token: { access_token: string } };
            const lane =
              token.token.access_token === 'synthetic-closure-A'
                ? 'A'
                : token.token.access_token === 'synthetic-closure-B'
                  ? 'B'
                  : undefined;
            if (
              !lane ||
              existsSync(join(home, '.gemini/PRIVATE_HISTORY_CANARY')) ||
              existsSync(join(home, '.gemini/oauth_creds.json'))
            )
              throw new Error('Owned synthetic auth source required');
            profiles[lane] = home;
            const child = spawnRealCli(exe, args, {
              ...options,
              replaceEnv: true,
              env: {
                ...options.env,
                JETSKI_SERVICE_ENDPOINT_URL: endpoint,
                CLOUD_CODE_URL: endpoint,
                UNLEASH_URL: `${endpoint}/unleash`,
                AICODE_ENDPOINT_URL: endpoint,
                BAICODE_ENDPOINT_URL: endpoint,
                BAICODE_PREDICTION_ENDPOINT_URL: endpoint,
                BAICODE_MANAGEMENT_ENDPOINT_URL: endpoint,
                BAICODE_TELEMETRY_ENDPOINT_URL: endpoint,
                HTTP_PROXY: endpoint,
                HTTPS_PROXY: endpoint,
                ALL_PROXY: endpoint,
                NO_PROXY: '127.0.0.1,localhost',
                AGY_ADC_AUTH: '0',
                SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 2',
                SSH_TTY: 'owned-synthetic-no-keyring',
              },
            });
            children.push(child);
            return child;
          },
        },
      });
      const adapter = createAntigravityCliAdapter({ registry: () => registry } as Parameters<
        typeof createAntigravityCliAdapter
      >[0]);
      // This independent 1.3.4 controlled cohort has an exact copied binary and
      // synthetic consumer catalog. It does not change the production 1.3.3 pin,
      // declare account entitlement, or qualify the defective image carrier.
      adapter.qualifyTurn = async (input) => {
        expect(input.executable).toBe(executable);
        expect(Object.values(configs)).toContain(input.configRef);
        expect(input.modelId).toBe(modelId);
        expect(createHash('sha256').update(readFileSync(executable)).digest('hex')).toBe(pin);
        return { ...adapter.capabilities, vision: false };
      };
      const run = adapter.runTurn;
      adapter.runTurn = (input, callbacks) => {
        dispatched.push(input);
        const lane =
          input.keyId === 'owned-key-A' ? 'A' : input.keyId === 'owned-key-B' ? 'B' : undefined;
        if (!lane) throw new Error('Owned native lane required');
        return run(input, {
          ...callbacks,
          onUsage: (usage, id) => {
            observed[lane].push(usage);
            callbacks.onUsage(usage, id);
          },
        });
      };
      state.unregister = registerCliProviderAdapter(adapter);
      for (const lane of lanes)
        hosts[lane] = await openClosureDialogueHost({
          projectPath: projects[lane],
          qualifyExternalTurn: () => undefined,
          resolveExternalTurnMode: () => 'closure-tools',
          resolveExternalModel: (ref) =>
            ({
              ...ref,
              protocol: 'antigravity-cli',
              cliExecutable: executable,
              cliConfigRef: configs[lane],
            }) as ResolvedModel,
          gateway: createGatewayModels({
            gatewayDispatch: async () => {
              throw new Error('HTTP engine forbidden');
            },
          }),
          runBudgetPlans: { resolve: () => ({ ceilingTokens: lane === 'A' ? 1000 : 2000 }) },
        });
      const input = (lane: Lane): PiNativeTurnInput => ({
        projectPath: projects[lane],
        sessionId: `owned-session-${lane}`,
        requestId: `owned-request-${lane}`,
        userContent: `AGY_CONCURRENT_${lane}: read only this project's note and finish.`,
        modelRef: { keyId: `owned-key-${lane}`, modelId },
        externalMode: 'closure-tools',
        tools: [tool(lane)],
        toolCandidates: [tool(lane)],
        resolveTools: async () => [tool(lane)],
        permissionMode: 'suggest',
        maxRounds: 4,
        runPlan: { planId: `owned-plan-${lane}` },
        abort: controllers[lane].signal,
        onEvent: () => {},
      });
      const a = input('A'),
        b = input('B'),
        calls: Partial<Record<Lane, PiNativeToolCall>> = {},
        executions = { A: 0, B: 0 };
      let foreignRefused = false;
      const runningA = hosts.A!.ports.runNativeTurn(a, async (call) => {
        calls.A = call;
        executions.A++;
        expect(call.toolName).toBe(tool('A').id);
        heldA.resolve();
        await releaseA.promise;
        expect(call.abort?.aborted).toBe(true);
        return { output: 'OWNED_LATE_A_MUST_NOT_COMMIT' };
      });
      pending.A = runningA;
      await Promise.race([
        heldA.promise,
        runningA.then((result) => {
          throw new Error(`A ended before callback: ${JSON.stringify(result)}`);
        }),
      ]);
      const runningB = hosts.B!.ports.runNativeTurn(b, async (call) => {
        calls.B = call;
        executions.B++;
        expect(call.toolName).toBe(tool('B').id);
        expect(call.args).toEqual({ marker: 'B' });
        const parentIds = rawChildren.map((child) => child.pid!);
        expect(parentIds).toHaveLength(2);
        // Read only children of these two exact owned CLI PIDs. Do not emit their
        // command lines (which contain the private pipe token).
        const processView = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `Get-CimInstance Win32_Process -Filter '${parentIds.map((pid) => `ParentProcessId = ${pid}`).join(' OR ')}' | Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress`,
          ],
          { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024, encoding: 'utf8' },
        );
        const decoded = JSON.parse(processView) as
          | { ProcessId: number; ParentProcessId: number; ExecutablePath: string }
          | { ProcessId: number; ParentProcessId: number; ExecutablePath: string }[];
        const childView = Array.isArray(decoded) ? decoded : [decoded];
        for (const pid of parentIds) {
          const owned = childView.filter(
            (child) =>
              child.ParentProcessId === pid &&
              realpathSync.native(child.ExecutablePath).toLowerCase() ===
                realpathSync.native(process.execPath).toLowerCase(),
          );
          expect(owned).toHaveLength(1);
          mcpPids.push(owned[0].ProcessId);
        }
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
                sourceMessageId: calls.A!.sourceMessageId!,
                callId: calls.A!.callId,
                callIndex: calls.A!.callIndex!,
                toolName: calls.A!.toolName,
              },
            },
          },
          async () => {
            throw new Error('Foreign effect forbidden');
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
      expect(calls.A!.callId).not.toBe(calls.B!.callId);
      expect(calls.A!.callId.split(':').at(-1)).toBe('1');
      expect(calls.B!.callId.split(':').at(-1)).toBe('1');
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
        rowB = stateB.attempts[0],
        outcomeA = JSON.parse(rowA.outcome_json),
        outcomeB = JSON.parse(rowB.outcome_json);
      expect(outcomeA.runBudget.budgetRef).not.toBe(outcomeB.runBudget.budgetRef);
      expect(outcomeA.runBudget.settledTokens).toBeUndefined();
      expect(outcomeB.runBudget.settledTokens).toBeUndefined();
      expect(outcomeB.cliUsageComplete).toBe(false);
      expect(outcomeB.runBudget.observedTokens).toBe(236);
      expect(JSON.parse(rowB.usage_json!).totalTokens).toBe(236);
      expect(observed.B.at(-1)?.totalTokens).toBe(236);
      expect(observed.A.every((usage) => (usage.totalTokens ?? 0) <= 104)).toBe(true);
      expect(dispatched).toHaveLength(2);
      expect(dispatched[0].nativeReference.attemptId).not.toBe(
        dispatched[1].nativeReference.attemptId,
      );
      expect(rejected).toEqual([]);
      expect(identityShims).toHaveLength(2);
      expect(profiles.A).not.toBe(profiles.B);
      state.evidence = {
        status: 'completed',
        m23Passed: true,
        nativeProjects: 2,
        executions,
        bCompletedWhileAHeld: true,
        sharedPipeCallId: '1',
        callIds: { A: calls.A!.callId, B: calls.B!.callId },
        foreignOriginalLocatorRefused: foreignRefused,
        lateCancelledResultWithheld: true,
        observed,
        budgetRefsDistinct: true,
        aSettled: false,
        bSettled: false,
        bObservedTokens: 236,
        unknownUsageRemainderRetained: true,
      };
    }, 120_000);
  },
);
