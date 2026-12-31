import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// ── 子4 W2：mcpServer.mjs 协议集成（真子进程 = 本仓静态资产 node 进程——零真 agy）──
// 覆盖面（W0 §5 实测序列为脚本依据）：server/discover 探针 -32601 回退 → initialize 回显
// protocolVersion → notifications/initialized 无响应 → tools/list 读 tools.json →
// tools/call 经管道（_meta 忽略）→ present_result 桥原生确认 + 管道通知 → stdin EOF 自退。
const TMP_ROOTS: string[] = [];
function tempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  TMP_ROOTS.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of TMP_ROOTS.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});
const MCP_SERVER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'resources',
  'agy-bridge',
  'mcpServer.mjs',
);
const TOOLS_JSON = [
  {
    name: 'write_chapter',
    description: '为指定章节触发完整写作流程。',
    inputSchema: { type: 'object' },
  },
  {
    name: 'present_result',
    description: '呈现结果并声明本轮结束。',
    inputSchema: { type: 'object' },
  },
];
interface FrameWaiter {
  predicate: (frame: Record<string, unknown>) => boolean;
  resolve: (frame: Record<string, unknown>) => void;
}
/** 测试侧 mcpServer 客户端（agy 的角色）：stdin NDJSON + stdout 帧等待。 */
class McpClient {
  readonly proc: ReturnType<typeof spawn>;
  private buffer = '';
  private readonly frames: Array<Record<string, unknown>> = [];
  private readonly waiters: FrameWaiter[] = [];
  exited: Promise<number | null>;
  /** 已收帧快照（G5 W2 通知计数断言——坏帧错发通知时回看全量取证）。 */
  receivedFrames(): ReadonlyArray<Record<string, unknown>> {
    return [...this.frames];
  }
  constructor(env: Record<string, string>) {
    this.proc = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        this.frames.push(frame);
        const idx = this.waiters.findIndex((w) => w.predicate(frame));
        if (idx >= 0) {
          const [waiter] = this.waiters.splice(idx, 1);
          waiter.resolve(frame);
        }
      }
    });
    this.proc.stderr!.on('data', () => {
      /* 诊断输出静默（失败经帧等待超时暴露） */
    });
    this.exited = new Promise<number | null>((resolve) => {
      this.proc.once('exit', (code) => resolve(code));
    });
  }
  send(frame: Record<string, unknown>): void {
    this.proc.stdin!.write(`${JSON.stringify(frame)}\n`);
  }
  request(method: string, params: unknown, id: number | string): Promise<Record<string, unknown>> {
    this.send({ jsonrpc: '2.0', id, method, params });
    return this.waitFor((f) => f.id === id);
  }
  waitFor(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> {
    const existing = this.frames.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('mcp frame wait timeout')), timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      });
    });
  }
  endStdin(): void {
    this.proc.stdin!.end();
  }
}
/** 伪桥管道 server（agyBridge 管道协议的 shell 侧角色）：hello 握手 + 调用应答。 */
class FakeBridgePipe {
  readonly server: net.Server;
  readonly received: Array<Record<string, unknown>> = [];
  private socket: net.Socket | undefined;
  private buffer = '';

  constructor(
    readonly pipeName: string,
    readonly token: string,
    welcomeImmediately = true,
  ) {
    this.server = net.createServer((socket) => {
      this.socket = socket;
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        this.buffer += chunk;
        let nl: number;
        while ((nl = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, nl);
          this.buffer = this.buffer.slice(nl + 1);
          if (!line.trim()) continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          this.received.push(frame);
          if (frame.op === 'hello' && welcomeImmediately) {
            socket.write(`${JSON.stringify({ op: 'welcome', ok: frame.token === this.token })}\n`);
            continue;
          }
          if (frame.op === 'call') {
            socket.write(
              `${JSON.stringify({ op: 'result', id: frame.id, ok: true, output: `EXECUTED:${String(frame.toolId)}` })}\n`,
            );
            continue;
          }
          // present_result 通知：记录，无回执。
        }
      });
    });
    this.server.listen(pipeName);
  }
  close(): void {
    this.socket?.destroy();
    this.server.close();
    if (process.platform !== 'win32') {
      try {
        unlinkSync(this.pipeName);
      } catch {
        /* best-effort */
      }
    }
  }

  /** G5 W2：shell 侧下行推帧（face_update 等）——写向当前已连 mcpServer socket。 */
  send(frame: Record<string, unknown>): void {
    if (this.socket === undefined)
      throw new Error('FakeBridgePipe.send before mcpServer connected');
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timeout');
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

let nextPipeSeq = 0;

/** 平台正确的测试管道名（win 命名管道 / posix 短 /tmp unix socket——避开 macOS 104B sun_path 上限）。 */
function testPipeName(salt: number): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\closure-agy-bridge-test-${salt}`;
  const hex12 = createHash('sha256')
    .update(`${process.pid}-${salt}-${nextPipeSeq++}`)
    .digest('hex')
    .slice(0, 12);
  return `/tmp/cl-agy-t-${hex12}.sock`;
}

describe('mcpServer.mjs 协议集成（真子进程，零真 agy）', () => {
  it('native initialize waits for authenticated hello without dispatching any tool or author input', async () => {
    const pipe = new FakeBridgePipe(testPipeName(Date.now()), 'native-initialize', false);
    const client = new McpClient({
      CLOSURE_BRIDGE_PIPE: pipe.pipeName,
      CLOSURE_BRIDGE_TOKEN: 'native-initialize',
      CLOSURE_BRIDGE_NATIVE_ONLY: '1',
    });
    try {
      client.send({
        jsonrpc: '2.0',
        id: 101,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      });
      await waitUntil(() => pipe.received.some((frame) => frame.op === 'hello'));
      expect(pipe.received).toEqual([{ op: 'hello', token: 'native-initialize' }]);
      expect(client.receivedFrames()).toEqual([]);
      pipe.send({ op: 'welcome', ok: true });
      expect((await client.waitFor((frame) => frame.id === 101)).result).toMatchObject({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'novel-writing' },
      });
      expect(pipe.received).toHaveLength(1);
      client.endStdin();
      expect(await client.exited).toBe(0);
    } finally {
      client.proc.kill();
      pipe.close();
      await client.exited;
    }
  });

  it('native initialize refuses a rejected token and exits without a tool call', async () => {
    const pipe = new FakeBridgePipe(testPipeName(Date.now()), 'expected-native-token');
    const client = new McpClient({
      CLOSURE_BRIDGE_PIPE: pipe.pipeName,
      CLOSURE_BRIDGE_TOKEN: 'rejected-native-token',
      CLOSURE_BRIDGE_NATIVE_ONLY: '1',
    });
    try {
      const result = await client.request('initialize', {}, 102);
      expect(result.error).toMatchObject({
        code: -32001,
        message: 'Native bridge handshake unavailable',
      });
      expect(await client.exited).toBe(4);
      expect(pipe.received).toEqual([{ op: 'hello', token: 'rejected-native-token' }]);
    } finally {
      client.proc.kill();
      pipe.close();
      await client.exited;
    }
  });

  it('native initialize cannot complete after stdin EOF while hello is held', async () => {
    const pipe = new FakeBridgePipe(testPipeName(Date.now()), 'native-eof', false);
    const client = new McpClient({
      CLOSURE_BRIDGE_PIPE: pipe.pipeName,
      CLOSURE_BRIDGE_TOKEN: 'native-eof',
      CLOSURE_BRIDGE_NATIVE_ONLY: '1',
    });
    try {
      client.send({ jsonrpc: '2.0', id: 103, method: 'initialize', params: {} });
      await waitUntil(() => pipe.received.some((frame) => frame.op === 'hello'));
      client.endStdin();
      expect(await client.exited).toBe(0);
      expect(
        client.receivedFrames().some((frame) => frame.id === 103 && frame.result !== undefined),
      ).toBe(false);
      expect(pipe.received).toHaveLength(1);
    } finally {
      client.proc.kill();
      pipe.close();
      await client.exited;
    }
  });

  it('W0 §5 序列：discover -32601 → initialize 回显 → tools/list → call 管道往返（_meta 忽略）→ present_result 原生 + 通知 → EOF 自退', async () => {
    const dir = tempDir('agy-mcp-server-');
    const toolsJsonPath = path.join(dir, 'tools.json');
    writeFileSync(toolsJsonPath, JSON.stringify(TOOLS_JSON), 'utf8');
    const pipe = new FakeBridgePipe(testPipeName(Date.now()), 'tok-test-1');
    try {
      const client = new McpClient({
        CLOSURE_BRIDGE_PIPE: pipe.pipeName,
        CLOSURE_BRIDGE_TOKEN: 'tok-test-1',
        CLOSURE_BRIDGE_TOOLS_JSON: toolsJsonPath,
      });

      // ① server/discover 探针 → -32601（agy 自动回退标准握手）。
      const discover = await client.request(
        'server/discover',
        { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
        1,
      );
      expect(discover.error).toMatchObject({ code: -32601 });

      // ② initialize → 回显客户端 protocolVersion + serverInfo novel-writing。
      const init = await client.request(
        'initialize',
        {
          clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
          protocolVersion: '2025-11-25',
          capabilities: {},
        },
        2,
      );
      expect(init.result).toMatchObject({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'novel-writing' },
      });
      // notifications/initialized 无 id → 无响应（不挂起后续）。
      client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

      // ③ tools/list → tools.json 1:1。
      const list = await client.request('tools/list', {}, 3);
      expect(list.result).toEqual({ tools: TOOLS_JSON });

      // ④ tools/call 经管道（带 _meta——一律忽略）。
      const call = await client.request(
        'tools/call',
        {
          _meta: { 'antigravity.google/conversation_id': 'conv-x', progressToken: 'p1' },
          name: 'write_chapter',
          arguments: { chapter: 1 },
        },
        4,
      );
      expect(call.result).toMatchObject({
        content: [{ type: 'text', text: 'EXECUTED:write_chapter' }],
      });
      await waitUntil(() => pipe.received.some((f) => f.op === 'call'));
      expect(pipe.received.find((f) => f.op === 'call')).toMatchObject({
        toolId: 'write_chapter',
        arguments: { chapter: 1 },
      });

      // ⑤ present_result 桥原生：即时确认 + 管道通知（awaiting 透传）。
      const present = await client.request(
        'tools/call',
        {
          name: 'present_result',
          arguments: { awaiting_intent_confirmation: true, summary: '方案已出' },
        },
        5,
      );
      expect(present.result).toMatchObject({
        content: [{ type: 'text', text: '已呈现（等用户确认意图）：方案已出' }],
      });
      await waitUntil(() => pipe.received.some((f) => f.op === 'present_result'));
      expect(pipe.received.find((f) => f.op === 'present_result')).toMatchObject({
        awaiting: true,
        summary: '方案已出',
      });

      // ⑥ 未入面工具 → isError 结果。
      const unknown = await client.request('tools/call', { name: 'spawn_agent', arguments: {} }, 6);
      expect(unknown.result).toMatchObject({ isError: true });

      // ⑦ stdin EOF → 自退 exit 0。
      client.endStdin();
      expect(await client.exited).toBe(0);
    } finally {
      pipe.close();
    }
  });

  it('坏 token 握手 → 拒绝后 mcpServer 自退（belt 断连语义）', async () => {
    const dir = tempDir('agy-mcp-server-badtok-');
    const toolsJsonPath = path.join(dir, 'tools.json');
    writeFileSync(toolsJsonPath, JSON.stringify(TOOLS_JSON), 'utf8');
    const pipe = new FakeBridgePipe(testPipeName(Date.now() + 1), 'right-token');
    try {
      const client = new McpClient({
        CLOSURE_BRIDGE_PIPE: pipe.pipeName,
        CLOSURE_BRIDGE_TOKEN: 'wrong-token',
        CLOSURE_BRIDGE_TOOLS_JSON: toolsJsonPath,
      });
      // 首个经管道的工具调用触发连接 → welcome ok:false → shutdown。
      client.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'write_chapter', arguments: {} },
      });
      const rejection = await client.waitFor((f) => f.id === 1);
      expect(rejection.result).toMatchObject({ isError: true });
      expect(await client.exited).toBe(4);
    } finally {
      pipe.close();
    }
  });

  it('welcome 握手超时（CR-9）：管道连上但首帧永不达 → 在途调用失败 + 自退（不等 30m 外层兜底）', async () => {
    const dir = tempDir('agy-mcp-server-silent-');
    const toolsJsonPath = path.join(dir, 'tools.json');
    writeFileSync(toolsJsonPath, JSON.stringify(TOOLS_JSON), 'utf8');
    // 沉默管道：接受连接但永不回 welcome（shell 侧卡死/占名假 server 形态）。
    const silent = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('data', () => {
        /* 读但永不写 */
      });
      socket.on('error', () => {
        /* 断连静默 */
      });
    });
    const pipePath = testPipeName(Date.now() + 2);
    silent.listen(pipePath);
    try {
      const client = new McpClient({
        CLOSURE_BRIDGE_PIPE: pipePath,
        CLOSURE_BRIDGE_TOKEN: 'tok-silent',
        CLOSURE_BRIDGE_TOOLS_JSON: toolsJsonPath,
        CLOSURE_BRIDGE_WELCOME_TIMEOUT_MS: '300', // 测试加速（生产默认 30s）
      });
      client.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'write_chapter', arguments: {} },
      });
      const rejection = await client.waitFor((f) => f.id === 1, 10_000);
      expect(rejection.result).toMatchObject({ isError: true });
      expect(await client.exited).toBe(6); // 握手超时专用退出码
    } finally {
      silent.close();
    }
  });
});

// ── G5 W2：动态面（capabilities listChanged + face_update 下行帧 + 出站通知）──

describe('mcpServer.mjs 动态面（G5 W2：face_update 换面 + list_changed 通知）', () => {
  const NEW_FACE = [
    { name: 'probe_status', description: '探针状态查询。', inputSchema: { type: 'object' } },
    {
      name: 'probe_beta',
      description: '探针 β 功能。',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    },
  ];

  it('① initialize 声明 listChanged；② TOOLS_JSON 初面；③ face_update → 通知出站 + 后续 tools/list 新面 + 新工具可调 + 旧面件拒；④ 坏载荷忽略不换面', async () => {
    const dir = tempDir('agy-mcp-server-face-');
    const toolsJsonPath = path.join(dir, 'tools.json');
    writeFileSync(toolsJsonPath, JSON.stringify(TOOLS_JSON), 'utf8');
    const pipe = new FakeBridgePipe(testPipeName(Date.now() + 3), 'tok-face-1');
    try {
      const client = new McpClient({
        CLOSURE_BRIDGE_PIPE: pipe.pipeName,
        CLOSURE_BRIDGE_TOKEN: 'tok-face-1',
        CLOSURE_BRIDGE_TOOLS_JSON: toolsJsonPath,
      });

      // ① initialize 应答声明 tools.listChanged（协议正确性——agy 1.2.11 不校验但应声明）。
      const init = await client.request(
        'initialize',
        {
          clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
          protocolVersion: '2025-11-25',
          capabilities: {},
        },
        1,
      );
      expect(init.result).toMatchObject({ capabilities: { tools: { listChanged: true } } });
      client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

      // ② 初面 = TOOLS_JSON（spawn 冷启动面）。
      const list1 = await client.request('tools/list', {}, 2);
      expect(list1.result).toEqual({ tools: TOOLS_JSON });

      // 触发管道连接（hello → welcome）——写缝就位后才可推 face_update。
      client.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'write_chapter', arguments: {} },
      });
      const initial = await client.waitFor((f) => f.id === 3);
      expect(initial.result).toMatchObject({
        content: [{ type: 'text', text: 'EXECUTED:write_chapter' }],
      });
      await waitUntil(() => pipe.received.some((f) => f.op === 'hello'));

      // ④ 坏载荷四形态（非数组 / 缺 name·inputSchema / **空数组** / **重名**——CR-09-26-…-2
      // 后两形：空面只可能来自 bug，防 TOOLS 清零广播零工具面；重名防 tools/call 寻址歧义）
      // ——同 socket 序保证先于好帧处理：下方「恰一通知」计数由好帧到达后回看全量 frames 断
      //（坏帧若错发通知必已在内）。
      pipe.send({ op: 'face_update', face: 'not-an-array' });
      pipe.send({ op: 'face_update', face: [{ name: 'x', description: '缺 inputSchema' }] });
      pipe.send({
        op: 'face_update',
        face: [
          { name: 'dup', description: '重名甲。', inputSchema: { type: 'object' } },
          { name: 'dup', description: '重名乙。', inputSchema: { type: 'object' } },
        ],
      });

      // ③ 好载荷 → 换面 + stdout 出站 notifications/tools/list_changed。
      pipe.send({ op: 'face_update', face: NEW_FACE });
      await client.waitFor((f) => f.method === 'notifications/tools/list_changed');
      expect(
        client.receivedFrames().filter((f) => f.method === 'notifications/tools/list_changed'),
      ).toHaveLength(1);

      // 后续 tools/list → 新面；新面件可管道往返；旧面独有件拒（面整体替换）。
      const list2 = await client.request('tools/list', {}, 4);
      expect(list2.result).toEqual({ tools: NEW_FACE });
      const beta = await client.request(
        'tools/call',
        { name: 'probe_beta', arguments: { q: 'x' } },
        5,
      );
      expect(beta.result).toMatchObject({
        content: [{ type: 'text', text: 'EXECUTED:probe_beta' }],
      });
      await waitUntil(() =>
        pipe.received.some((f) => f.op === 'call' && f.toolId === 'probe_beta'),
      );
      const stale = await client.request('tools/call', { name: 'write_chapter', arguments: {} }, 6);
      expect(stale.result).toMatchObject({ isError: true });

      pipe.send({ op: 'face_update', face: [] });
      await waitUntil(
        () =>
          client.receivedFrames().filter((f) => f.method === 'notifications/tools/list_changed')
            .length === 2,
      );
      expect((await client.request('tools/list', {}, 7)).result).toEqual({ tools: [] });
      expect(
        (await client.request('tools/call', { name: 'probe_beta', arguments: {} }, 8)).result,
      ).toMatchObject({ isError: true });

      client.endStdin();
      expect(await client.exited).toBe(0);
    } finally {
      pipe.close();
    }
  });

  it('⑤ 鉴权（welcome）前 face_update → 不应用（乱序帧忽略不撕连）；welcome 补达后同连接照常换面', async () => {
    const dir = tempDir('agy-mcp-server-preauth-');
    const toolsJsonPath = path.join(dir, 'tools.json');
    writeFileSync(toolsJsonPath, JSON.stringify(TOOLS_JSON), 'utf8');
    // 乱序管道：hello 后先推 face_update（生产 shell 只在 hello 成功后挂写缝——本帧形态
    // 结构不可达，守卫面测试）；welcome 由测试择机补发。
    const received: Array<Record<string, unknown>> = [];
    let peer: net.Socket | undefined;
    const server = net.createServer((socket) => {
      peer = socket;
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          received.push(frame);
          if (frame.op === 'hello') {
            // 乱序形态：welcome 之前先推 face_update（生产 shell 只在 hello 成功后挂写缝）。
            socket.write(`${JSON.stringify({ op: 'face_update', face: NEW_FACE })}\n`);
            continue;
          }
          if (frame.op === 'call') {
            socket.write(
              `${JSON.stringify({ op: 'result', id: frame.id, ok: true, output: `EXECUTED:${String(frame.toolId)}` })}\n`,
            );
          }
        }
      });
      socket.on('error', () => {
        /* 断连静默 */
      });
    });
    const pipePath = testPipeName(Date.now() + 4);
    server.listen(pipePath);
    try {
      const client = new McpClient({
        CLOSURE_BRIDGE_PIPE: pipePath,
        CLOSURE_BRIDGE_TOKEN: 'tok-face-2',
        CLOSURE_BRIDGE_TOOLS_JSON: toolsJsonPath,
      });
      await client.request(
        'initialize',
        {
          clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
          protocolVersion: '2025-11-25',
          capabilities: {},
        },
        1,
      );
      // 触发管道连接 + hello → 乱序 face_update 先于 welcome 到达；调用入 ready 队列挂起。
      client.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'write_chapter', arguments: {} },
      });
      await waitUntil(() => received.some((f) => f.op === 'hello'));
      // welcome 补达 → 挂起调用放行：fake 收到 call 帧即因果锚（乱序帧与 welcome 均已处理
      // ——同 socket 序）。
      peer!.write(`${JSON.stringify({ op: 'welcome', ok: true })}\n`);
      await waitUntil(() => received.some((f) => f.op === 'call'));
      const call = await client.waitFor((f) => f.id === 2);
      expect(call.result).toMatchObject({
        content: [{ type: 'text', text: 'EXECUTED:write_chapter' }],
      });
      // 鉴权前面更新未应用：零通知（通知若被错误发出，按 socket 序必先于 call 帧处理
      // ——此刻 frames 已含其后到达的 id 2 应答，零通知是确定性断言非竞态）。
      expect(
        client.receivedFrames().filter((f) => f.method === 'notifications/tools/list_changed'),
      ).toHaveLength(0);
      const list1 = await client.request('tools/list', {}, 3);
      expect(list1.result).toEqual({ tools: TOOLS_JSON }); // 初面未变
      // 同连接鉴权后换面照常（连接未被乱序帧撕掉）。
      peer!.write(`${JSON.stringify({ op: 'face_update', face: NEW_FACE })}\n`);
      await client.waitFor((f) => f.method === 'notifications/tools/list_changed');
      const list2 = await client.request('tools/list', {}, 4);
      expect(list2.result).toEqual({ tools: NEW_FACE });
      client.endStdin();
      expect(await client.exited).toBe(0);
    } finally {
      server.close();
    }
  });
});
