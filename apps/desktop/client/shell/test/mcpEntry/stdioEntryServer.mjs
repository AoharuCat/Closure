// ── MR-3 D3 MCP entry 测试 fixture：最小 stdio MCP server ──
//
// 行分隔 JSON-RPC（initialize / notifications/initialized / tools/list /
// tools/call）。单工具 entry_echo：带 outputSchema（deep 校验 → confirmed 结算）
// 的文本回显。生命周期日志经 MR3E_LIFECYCLE_LOG env（JSON lines：started /
// received tools/call / exit）——server 侧物理派发事实的独立证据源。
//
// 刻意自含（不 import MR-2 test/mcpBinding fixture）：跨 owner 测试不耦合，
// mirror MR2 同款纪律。运行环境：electron ABI136 runner 下 process.execPath 是
// electron.exe——config env 显式 ELECTRON_RUN_AS_NODE=1 才会读 stdin/stdout。

import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const role = process.argv[2] ?? 'echo';
const lifecycleLog = process.env.MR3E_LIFECYCLE_LOG;

const log = (event, extra = {}) => {
  if (lifecycleLog === undefined || lifecycleLog === '') return;
  try {
    appendFileSync(
      lifecycleLog,
      `${JSON.stringify({ event, role, pid: process.pid, ts: Date.now(), ...extra })}\n`,
    );
  } catch {
    /* 日志尽力而为，不影响协议 */
  }
};

log('started');

const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

const TOOLS = [
  {
    name: 'entry_echo',
    description: 'echo text back (mr3 mcp entry fixture)',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'text to echo' } },
      required: ['text'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
      required: ['ok', 'text'],
      additionalProperties: false,
    },
  },
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return; // 坏行丢弃（client 分帧器从不产坏行；防御即可）
  }
  if (msg.method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mr3e-entry-fixture', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized') return; // notification 无响应
  if (msg.method === 'tools/list') {
    write({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    return;
  }
  if (msg.method === 'tools/call') {
    log('received', { method: 'tools/call', name: msg.params?.name });
    const text = String(msg.params?.arguments?.text ?? '');
    const echoed = `echo:${text}`;
    write({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: echoed }],
        structuredContent: { ok: true, text: echoed },
        isError: false,
      },
    });
    return;
  }
  if (msg.id !== undefined) {
    write({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `method not found: ${String(msg.method)}` },
    });
  }
});

rl.on('close', () => {
  log('exit');
  process.exit(0);
});
process.on('SIGTERM', () => {
  log('exit');
  process.exit(0);
});
