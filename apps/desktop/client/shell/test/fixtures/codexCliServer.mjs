import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
if (process.argv.includes('generate-json-schema')) {
  if (process.argv[2] === 'schema-hold')
    await new Promise(() => {
      setInterval(() => {}, 1000);
    });
  const out = process.argv[process.argv.indexOf('--out') + 1];
  const schemas = JSON.parse(
    readFileSync(new URL('./codexContractSchemas.json', import.meta.url), 'utf8'),
  );
  if (process.argv[2] === 'schema-incompatible')
    delete schemas['ClientRequest.json'].definitions.ThreadStartParams.properties.dynamicTools;
  for (const [name, value] of Object.entries(schemas)) {
    const file = path.join(out, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }
  process.exit(0);
}
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.162.0-alpha.17.2\n');
  process.exit(0);
}
if (process.argv.includes('--leaf')) {
  setInterval(() => {}, 1000);
} else {
  const scenario = process.argv[2];
  if (scenario === 'schema-incompatible')
    writeFileSync(path.join(process.cwd(), 'schema-app-started'), 'owned marker');
  const overrides = process.argv.filter((_, index) => process.argv[index - 1] === '-c');
  const disabled = overrides.some(
    (value) => value.includes('skills.config=[') && value.includes('SKILL.md'),
  );
  const received = [];
  let sequence = 0,
    current,
    leaf;
  if (scenario === 'tree')
    leaf = spawn(process.execPath, [process.argv[1], '--leaf'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  const send = (value) => {
    const bytes = Buffer.from(JSON.stringify(value) + '\n', 'utf8');
    // UTF-8 characters and JSON frames deliberately cross pipe writes.
    const split = Math.max(1, bytes.indexOf(Buffer.from('中文')) + 1);
    process.stdout.write(bytes.subarray(0, split));
    process.stdout.write(bytes.subarray(split));
  };
  const finish = () => {
    const text = scenario === 'json' ? '{"valid":true}' : 'Hello 中文';
    send({
      method: 'item/agentMessage/delta',
      params: { threadId: current.threadId, turnId: current.turnId, itemId: 'text', delta: text },
    });
    send({
      method: 'item/completed',
      params: {
        threadId: current.threadId,
        turnId: current.turnId,
        item: { type: 'agentMessage', id: 'text', text },
      },
    });
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: current.threadId,
        turnId: current.turnId,
        tokenUsage: {
          last: { totalTokens: 5000 },
          total: { inputTokens: 13, outputTokens: 7, totalTokens: 20 },
        },
      },
    });
    const terminal = {
      method: 'turn/completed',
      params: { threadId: current.threadId, turn: { id: current.turnId, status: 'completed' } },
    };
    if (scenario === 'terminal-late-item') {
      const late = {
        method: 'item/completed',
        params: {
          threadId: current.threadId,
          turnId: current.turnId,
          item: { type: 'agentMessage', id: 'text', text },
        },
      };
      // Exercise the parser's terminal guard before the result promise resumes.
      process.stdout.write(
        Buffer.from(JSON.stringify(terminal) + '\n' + JSON.stringify(late) + '\n', 'utf8'),
      );
    } else send(terminal);
  };
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const frame = JSON.parse(line);
    received.push(frame);
    if (!frame.method) {
      if (frame.id === 0 && scenario === 'tool') finish();
      return;
    }
    const p = frame.params ?? {};
    if (frame.method === 'initialized') return;
    if (frame.method === 'initialize')
      send({
        id: frame.id,
        result: { userAgent: 'fixture/' + '0.162.0-alpha.17.2', codexHome: process.env.CODEX_HOME },
      });
    else if (frame.method === 'skills/list')
      send({
        id: frame.id,
        result: {
          data: [
            {
              skills: [
                {
                  path: process.env.CODEX_HOME + '/.system/one/SKILL.md',
                  enabled: scenario === 'skill-drift' || !disabled,
                },
              ],
            },
          ],
        },
      });
    else if (frame.method === 'config/read')
      send({
        id: frame.id,
        result: {
          config: {
            sandbox_mode: 'read-only',
            approval_policy: 'never',
            web_search: 'disabled',
            ...(scenario === 'agents-unreported'
              ? {}
              : {
                  agents: {
                    enabled:
                      scenario === 'agents-enabled' || !overrides.includes('agents.enabled=false'),
                  },
                }),
          },
          layers: [
            { name: { type: 'sessionFlags' }, config: {} },
            { name: { type: 'user', file: process.env.CODEX_HOME + '/config.toml' }, config: {} },
            {
              name: { type: 'system' },
              config: scenario === 'managed' ? { mcp_servers: { foreign: {} } } : {},
            },
          ],
        },
      });
    else if (frame.method === 'experimentalFeature/list')
      send({
        id: frame.id,
        result: {
          data: [
            { name: 'shell_tool', enabled: false },
            { name: 'unified_exec', enabled: true },
            { name: 'code_mode_host', enabled: true },
          ],
          nextCursor: null,
        },
      });
    else if (frame.method === 'account/read' && scenario === 'hold-authentication') return;
    else if (frame.method === 'account/read')
      send(
        scenario === 'rpc-discovery-rejected'
          ? { id: frame.id, error: { code: -32603, message: 'SECRET account token/prompt' } }
          : {
              id: frame.id,
              result: {
                account:
                  scenario === 'not-authenticated'
                    ? null
                    : {
                        type: scenario === 'api-key' ? 'apiKey' : 'chatgpt',
                        email: 'private-fixture@example.invalid',
                      },
              },
            },
      );
    else if (frame.method === 'model/list' && scenario === 'timeout-catalog') return;
    else if (frame.method === 'model/list')
      send({
        id: frame.id,
        result: {
          data: [
            {
              id: 'chosen',
              model: 'chosen',
              displayName: 'Fixture selected',
              inputModalities: ['text'],
              supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
            },
            ...(scenario === 'catalog-capabilities'
              ? [
                  {
                    id: 'flexible',
                    model: 'flexible',
                    displayName: 'Flexible',
                    inputModalities: ['text', 'image'],
                    supportedReasoningEfforts: [
                      'none',
                      'low',
                      'medium',
                      'high',
                      'xhigh',
                      'ultra',
                    ].map((reasoningEffort) => ({ reasoningEffort })),
                  },
                  {
                    id: 'unknown-effort',
                    model: 'unknown-effort',
                    displayName: 'Unknown effort',
                    inputModalities: ['text'],
                    supportedReasoningEfforts: [{ reasoningEffort: 'future-effort' }],
                  },
                ]
              : []),
          ],
          nextCursor: null,
        },
      });
    else if (frame.method === 'thread/start')
      send({
        id: frame.id,
        result: {
          thread: { id: 'thread' + ++sequence, ephemeral: p.ephemeral },
          model: p.model,
          modelProvider: p.modelProvider,
          cwd: process.cwd(),
          approvalPolicy: 'never',
          sandbox: { type: 'readOnly', networkAccess: false },
        },
      });
    else if (frame.method === 'thread/inject_items') send({ id: frame.id, result: {} });
    else if (frame.method === 'turn/start') {
      if (scenario === 'rpc-rejected') {
        send({
          id: frame.id,
          error: {
            code: -32603,
            message: 'SECRET prompt/auth/service text',
            data: { secret: 'SECRET' },
          },
        });
        return;
      }
      current = { threadId: p.threadId, turnId: 'turn' + sequence };
      send({
        method: 'turn/started',
        params: { threadId: current.threadId, turn: { id: current.turnId } },
      });
      send({ id: frame.id, result: { turn: { id: current.turnId, status: 'inProgress' } } });
      if (scenario === 'turn-http-failed') {
        const error = {
          message: 'SECRET request/token',
          codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 400 } },
        };
        send({ method: 'error', params: { ...current, error, willRetry: false } });
        send({
          method: 'turn/completed',
          params: {
            threadId: current.threadId,
            turn: { id: current.turnId, status: 'failed', error },
          },
        });
      } else if (scenario === 'malformed') process.stdout.write('this is not JSON\n');
      else if (scenario === 'crash') process.exit(7);
      else if (['tool', 'tool-extra-fields'].includes(scenario))
        send({
          id: 0,
          method: 'item/tool/call',
          params: {
            ...current,
            callId: 'provider-call',
            namespace: null,
            tool: 'closure_batch',
            arguments: {
              calls: [
                {
                  name: 'present',
                  arguments: { value: '中文' },
                  ...(scenario === 'tool-extra-fields' ? { id: 'SECRET provider-only id' } : {}),
                },
              ],
            },
          },
        });
      else if (!['hold', 'tree'].includes(scenario)) finish();
    } else if (frame.method === 'turn/interrupt') {
      send({ id: frame.id, result: {} });
      send({
        method: 'turn/completed',
        params: { threadId: p.threadId, turn: { id: p.turnId, status: 'interrupted' } },
      });
    } else if (frame.method === 'fixture/auth-response') {
      const pending = received.find((value) => value.method === 'account/read');
      if (pending) send({ id: pending.id, result: { account: { type: 'chatgpt' } } });
      send({ id: frame.id, result: { delivered: true } });
    } else if (frame.method === 'fixture/late-response') {
      const expired = received.find((value) => value.method === 'model/list');
      if (expired) send({ id: expired.id, result: { ignored: true } });
      send({ id: frame.id, result: { delivered: true } });
    } else if (frame.method === 'fixture/state')
      send(
        scenario === 'bad-response-id'
          ? { id: 'foreign-id', result: {} }
          : { id: frame.id, result: { received, leafPid: leaf?.pid } },
      );
    else if (frame.method !== 'fixture/silence')
      send({ id: frame.id, error: { code: -32601, message: 'fixture method absent' } });
  });
  lines.on('close', () => {
    if (scenario === 'late-exit' && current)
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: current.threadId,
          turnId: current.turnId,
          tokenUsage: {
            total: { inputTokens: 26, outputTokens: 14, totalTokens: 40, cacheWriteInputTokens: 2 },
          },
        },
      });
    // Drain queued frames before exit; immediate exit can discard a split final
    // notification on Windows pipes and make terminal-order assertions race.
    if (scenario !== 'tree') process.stdout.end(() => process.exit(0));
  });
}
