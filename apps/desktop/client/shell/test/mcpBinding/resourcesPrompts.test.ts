// ── MR-2 M2_BINDING：resources/prompts 动词 + raw 留存（服务面）──
//
// 真实 loopback HTTP fixture + 官方 client。验证：listResources/listPrompts/
// readResource/getPrompt 的 raw 逐页/封套留存（deep frozen）与有界投影；
// 未连接 server 的 typed 拒绝；tools/list 分页不收敛 → 连接失败（E04 服务面）。
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { McpServiceError } from '@closure/pi-runtime-host/mcp/service';
import {
  dbPathIn,
  makeService,
  makeTempDir,
  openBindingRuntime,
  projectMcpJson,
  httpServerEntry,
  rmBestEffort,
} from './bindingFixture';
import { startFakeHttpServer } from './httpFixtureServer';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { McpProjectService } from '@closure/pi-runtime-host/mcp/service';

const SERVER_ID = 'res-srv';

let root: string;
let projectDir: string;
let runtime: ClosurePiDurableRuntime;
let service: McpProjectService;
let server: Awaited<ReturnType<typeof startFakeHttpServer>>;

beforeAll(async () => {
  root = makeTempDir('mr2-bind-resources-');
  projectDir = path.join(root, 'project');
  server = await startFakeHttpServer({ modern: true });
  runtime = await openBindingRuntime({ dbPath: dbPathIn(root), projectPath: projectDir });
  service = makeService({
    runtime,
    projectPath: projectDir,
    credentialRootDir: path.join(root, 'creds'),
  }).service;
  service.loadConfig(
    projectMcpJson({
      [SERVER_ID]: httpServerEntry(`${server.baseUrl}/mcp`),
    }),
  );
  await service.connectServer(SERVER_ID);
});

afterAll(async () => {
  try {
    await service.close();
  } catch {
    /* 尽力而为 */
  }
  try {
    await runtime.close();
  } catch {
    /* 尽力而为 */
  }
  await server.close();
  rmBestEffort(root);
});

describe('MR-2 M2_BINDING resources/prompts（真实 HTTP loopback）', () => {
  test('listResources：条目投影 + raw 页 frozen 留存 + origin 标注', async () => {
    const { entries, rawPages, origin } = await service.listResources(SERVER_ID);
    expect(entries.length).toBe(1);
    expect(entries[0]?.uri).toBe('fixture://one');
    expect(rawPages.length).toBe(1);
    expect(Object.isFrozen(rawPages[0])).toBe(true);
    expect(origin.namespace).toBe('mcp-resource');
    expect(origin.serverId).toBe(SERVER_ID);
    expect(origin.connectionGeneration).toBeGreaterThan(0);
  });

  test('readResource：raw 封套留存 + 有界 text 投影', async () => {
    const { envelope, view } = await service.readResource(SERVER_ID, 'fixture://one');
    expect(view.text).toBe('resource data');
    expect(Object.isFrozen(envelope)).toBe(true);
    expect(envelope.origin.namespace).toBe('mcp-resource');
  });

  test('listPrompts + getPrompt：条目/消息投影', async () => {
    const { entries, rawPages } = await service.listPrompts(SERVER_ID);
    expect(entries.length).toBe(1);
    expect(entries[0]?.name).toBe('one');
    expect(rawPages.length).toBe(1);
    const { envelope, view } = await service.getPrompt(SERVER_ID, 'one');
    expect(view.text).toContain('prompt data');
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  test('未连接 server → typed unknown-server 拒绝', async () => {
    await expect(service.listResources('no-such-server')).rejects.toMatchObject({
      reason: 'unknown-server',
    });
    await expect(service.readResource('no-such-server', 'x://y')).rejects.toBeInstanceOf(
      McpServiceError,
    );
  });

  test('分页不收敛（cursor 环）→ 连接失败（E04 服务面 fail-closed）', async () => {
    const CYCLE_SERVER = 'cycle-srv';
    server.state.pagination = [
      {
        tools: [{ name: 't1', description: 'p1', inputSchema: { type: 'object' } }],
        nextCursor: 'page2',
      },
      {
        tools: [{ name: 't2', description: 'p2', inputSchema: { type: 'object' } }],
        nextCursor: 'page1',
      },
    ];
    server.state.cycleCursor = true;
    service.loadConfig(
      projectMcpJson({
        [SERVER_ID]: httpServerEntry(`${server.baseUrl}/mcp`),
        [CYCLE_SERVER]: httpServerEntry(`${server.baseUrl}/mcp`),
      }),
    );
    await expect(service.connectServer(CYCLE_SERVER)).rejects.toThrow();
    // 现有连接不受新 server 失败影响（隔离）。
    expect(service.serverStatus(SERVER_ID)?.state).toBe('connected');
  });

  test('正常多页 tools/list → 跨页合并目录', async () => {
    server.state.cycleCursor = false;
    server.state.pagination = [
      {
        tools: [{ name: 'page-one-tool', description: 'p1', inputSchema: { type: 'object' } }],
        nextCursor: 'page2',
      },
      { tools: [{ name: 'page-two-tool', description: 'p2', inputSchema: { type: 'object' } }] },
    ];
    const PAGED = 'paged-srv';
    service.loadConfig(
      projectMcpJson({
        [SERVER_ID]: httpServerEntry(`${server.baseUrl}/mcp`),
        [PAGED]: httpServerEntry(`${server.baseUrl}/mcp`),
      }),
    );
    const connected = await service.connectServer(PAGED);
    const names = connected.entries.map((e) => e.remoteName);
    expect(names).toContain('page-one-tool');
    expect(names).toContain('page-two-tool');
    server.state.pagination = null;
  });
});
