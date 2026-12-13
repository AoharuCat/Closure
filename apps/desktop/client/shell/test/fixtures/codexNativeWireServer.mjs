// Controlled public app-server wire trace. This peer has no native tool engine,
// process launcher or project access. It is not evidence of installed isolation.
import readline from 'node:readline';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const version = '0.999.0-owned-wire';
if (process.argv.includes('--version')) {
  process.stdout.write(`codex-cli ${version}\n`);
  process.exit(0);
}
if (process.argv.includes('generate-json-schema')) {
  if (
    readFileSync(new URL('./.closure-owned-codex-wire', import.meta.url), 'utf8') !==
    'Controlled native integration; not installed provider qualification'
  )
    throw new Error('Owned schema diagnostic marker required');
  const record = (phase, exitCode) =>
    appendFileSync(
      new URL('./codex-native-wire-schema-stages.jsonl', import.meta.url),
      JSON.stringify({
        phase,
        pid: process.pid,
        atMs: Date.now(),
        ...(exitCode === undefined ? {} : { exitCode }),
      }) + '\n',
    );
  process.once('exit', (code) => record('schema-process-exit', code));
  record('schema-entry');
  const out = process.argv[process.argv.indexOf('--out') + 1];
  const schemas = JSON.parse(
    readFileSync(new URL('./codexContractSchemas.json', import.meta.url), 'utf8'),
  );
  for (const [name, value] of Object.entries(schemas)) {
    const file = path.join(out, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }
  record('schema-export-complete');
  process.exit(0);
}
const origin = new URL(process.argv[process.argv.indexOf('--closure-owned-origin') + 1]);
if (
  origin.protocol !== 'http:' ||
  origin.hostname !== '127.0.0.1' ||
  !origin.port ||
  origin.username ||
  origin.password ||
  origin.pathname !== '/' ||
  origin.search ||
  origin.hash
)
  throw new Error('Owned loopback origin required');
const overrides = process.argv.filter((_, index) => process.argv[index - 1] === '-c');
const configured = (name) =>
  overrides.find((value) => value.startsWith(name + '='))?.slice(name.length + 1);
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const threads = new Map(),
  calls = new Map();
let sequence = 0;
const key = () => {
  const value = JSON.parse(
    readFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), 'utf8'),
  ).OPENAI_API_KEY;
  if (typeof value !== 'string' || !/^owned-loopback-(only-key|A|B)$/.test(value))
    throw new Error('Synthetic wire key required');
  return value;
};
function finish(turn, status) {
  if (turn.finished) return;
  turn.finished = true;
  send({
    method: 'turn/completed',
    params: { threadId: turn.thread.id, turn: { id: turn.id, status } },
  });
}
function post(turn) {
  if (++turn.requests > 3) throw new Error('Owned wire response bound');
  const body = JSON.stringify({ model: turn.thread.model, input: turn.items });
  if (Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error('Owned wire request bound');
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL('/responses', origin),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key()}`,
        },
      },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          data += chunk;
          if (Buffer.byteLength(data) > 2 * 1024 * 1024)
            request.destroy(new Error('Owned wire response bound'));
        });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error('Owned loopback rejected'));
            return;
          }
          const completed = data
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => JSON.parse(line.slice(6)))
            .filter((event) => event.type === 'response.completed');
          if (completed.length !== 1) {
            reject(new Error('Owned terminal required'));
            return;
          }
          resolve(completed[0].response);
        });
      },
    );
    turn.request = request;
    request.setTimeout(20_000, () => request.destroy(new Error('Owned wire request deadline')));
    request.on('error', reject);
    request.end(body);
  });
}
async function advance(turn) {
  try {
    const response = await post(turn);
    if (turn.finished) return;
    const usage = response.usage;
    for (const [key, source] of [
      ['inputTokens', 'input_tokens'],
      ['outputTokens', 'output_tokens'],
      ['totalTokens', 'total_tokens'],
    ]) {
      if (!Number.isSafeInteger(usage?.[source]) || usage[source] < 0)
        throw new Error('Owned usage required');
      turn.thread.usage[key] += usage[source];
    }
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: turn.thread.id,
        turnId: turn.id,
        tokenUsage: {
          total: { ...turn.thread.usage },
          last: {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            totalTokens: usage.total_tokens,
          },
        },
      },
    });
    if (!Array.isArray(response.output) || response.output.length !== 1)
      throw new Error('Owned one-item response required');
    const item = response.output[0];
    if (item.type === 'function_call') {
      turn.items.push(item);
      if (item.name !== 'closure_batch' || item.namespace != null) {
        // Recorded denial trace, not a model-native implementation. The actual
        // installed namespace qualification remains a separate retained receipt.
        turn.items.push({
          type: 'function_call_output',
          call_id: item.call_id,
          output: 'Controlled peer denies provider-native tools.',
        });
        await advance(turn);
        return;
      }
      const id = `owned-rpc-${++sequence}`;
      calls.set(id, { turn, item });
      send({
        id,
        method: 'item/tool/call',
        params: {
          threadId: turn.thread.id,
          turnId: turn.id,
          callId: item.call_id,
          tool: item.name,
          namespace: null,
          arguments: JSON.parse(item.arguments),
        },
      });
      return;
    }
    if (item.type !== 'message' || item.role !== 'assistant')
      throw new Error('Owned assistant required');
    const text = item.content
      .map((part) => (part.type === 'output_text' ? part.text : ''))
      .join('');
    send({
      method: 'item/completed',
      params: {
        threadId: turn.thread.id,
        turnId: turn.id,
        item: { type: 'agentMessage', id: item.id, text },
      },
    });
    finish(turn, 'completed');
  } catch {
    if (!turn.finished) finish(turn, 'failed');
  }
}
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error('Owned frame bound');
  const frame = JSON.parse(line),
    p = frame.params ?? {};
  if (!frame.method) {
    const call = calls.get(frame.id);
    if (!call || call.turn.finished) return;
    calls.delete(frame.id);
    if (
      !frame.result ||
      typeof frame.result.success !== 'boolean' ||
      !Array.isArray(frame.result.contentItems)
    )
      throw new Error('Owned correlated reply required');
    call.turn.items.push({
      type: 'function_call_output',
      call_id: call.item.call_id,
      output: frame.result.contentItems
        .map((part) => (part.type === 'inputText' ? part.text : ''))
        .join('\n'),
    });
    void advance(call.turn);
    return;
  }
  if (frame.method === 'initialized') return;
  const respond = (result) => send({ id: frame.id, result });
  if (frame.method === 'initialize')
    respond({ userAgent: `closure_owned/${version}`, codexHome: process.env.CODEX_HOME });
  else if (frame.method === 'config/read')
    respond({
      config: {
        sandbox_mode: JSON.parse(configured('sandbox_mode')),
        approval_policy: JSON.parse(configured('approval_policy')),
        web_search: JSON.parse(configured('web_search')),
        agents: { enabled: configured('agents.enabled') !== 'false' },
      },
      layers: [
        { name: { type: 'sessionFlags' }, config: {} },
        {
          name: { type: 'user', file: path.join(process.env.CODEX_HOME, 'config.toml') },
          config: {},
        },
        { name: { type: 'system' }, config: {} },
      ],
    });
  else if (frame.method === 'skills/list') {
    const skill = path.join(process.env.CODEX_HOME, 'owned-skill', 'SKILL.md');
    respond({
      data: [
        {
          skills: [
            {
              path: skill,
              enabled: !overrides.some(
                (value) =>
                  value.startsWith('skills.config=[') && value.includes(JSON.stringify(skill)),
              ),
            },
          ],
        },
      ],
    });
  } else if (frame.method === 'experimentalFeature/list')
    respond({
      data: [
        { name: 'code_mode_host', enabled: configured('features.code_mode_host') === 'true' },
        { name: 'shell_tool', enabled: configured('features.shell_tool') !== 'false' },
      ],
      nextCursor: null,
    });
  else if (frame.method === 'account/read') {
    key();
    if (p.refreshToken !== false) throw new Error('Owned no-refresh contract');
    respond({ account: { type: 'apiKey' } });
  } else if (frame.method === 'model/list')
    respond({
      data: [
        {
          id: 'gpt-6-luna',
          model: 'gpt-6-luna',
          displayName: 'Owned wire model',
          inputModalities: ['text'],
        },
      ],
      nextCursor: null,
    });
  else if (frame.method === 'thread/start') {
    if (
      p.approvalPolicy !== 'never' ||
      p.sandbox !== 'read-only' ||
      p.ephemeral !== true ||
      p.allowProviderModelFallback !== false ||
      !Array.isArray(p.dynamicTools) ||
      p.dynamicTools.some((tool) => tool.name !== 'closure_batch')
    )
      throw new Error('Owned finite face and policy required');
    const thread = {
      id: randomUUID(),
      model: p.model,
      modelProvider: p.modelProvider,
      history: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
    threads.set(thread.id, thread);
    respond({
      thread: { id: thread.id, ephemeral: p.ephemeral },
      model: p.model,
      modelProvider: p.modelProvider,
      cwd: process.cwd(),
      approvalPolicy: p.approvalPolicy,
      sandbox: {
        type: p.sandbox === 'read-only' ? 'readOnly' : 'unqualified',
        networkAccess: false,
      },
    });
  } else if (frame.method === 'thread/inject_items') {
    const thread = threads.get(p.threadId);
    if (!thread || !Array.isArray(p.items)) throw new Error('Owned history thread required');
    thread.history.push(...p.items);
    respond({});
  } else if (frame.method === 'turn/start') {
    const thread = threads.get(p.threadId);
    if (!thread || (thread.active && !thread.active.finished))
      throw new Error('Owned idle thread required');
    const turn = {
      thread,
      id: randomUUID(),
      finished: false,
      requests: 0,
      items: [
        ...thread.history,
        {
          type: 'message',
          role: 'user',
          content: p.input.map((part) => ({ type: 'input_text', text: part.text })),
        },
      ],
    };
    thread.active = turn;
    send({ method: 'turn/started', params: { threadId: thread.id, turn: { id: turn.id } } });
    respond({ turn: { id: turn.id, status: 'inProgress' } });
    void advance(turn);
  } else if (frame.method === 'turn/interrupt') {
    const turn = threads.get(p.threadId)?.active;
    if (!turn || turn.id !== p.turnId) {
      send({ id: frame.id, error: { code: -32600, message: 'Owned exact active turn required' } });
      return;
    }
    respond({});
    finish(turn, 'interrupted');
    turn.request?.destroy();
  } else send({ id: frame.id, error: { code: -32601, message: 'Owned peer has no such method' } });
});
lines.on('close', () => {
  for (const thread of threads.values()) {
    if (thread.active) thread.active.finished = true;
    thread.active?.request?.destroy();
  }
  process.exit(0);
});
