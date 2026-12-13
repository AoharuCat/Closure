import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createAgyBridgeRegistry,
  installShellAgyBridgeCore,
  prepareBridgeHome,
  sweepStaleBridgeHomes,
} from '../main/ipc/agyBridge';

let root: string;
const registries: ReturnType<typeof createAgyBridgeRegistry>[] = [];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-anchor-')));
  installShellAgyBridgeCore({
    homeRoot: path.join(root, 'profiles'),
    realHome: path.join(root, 'unread-real-home'),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const registry of registries.splice(0)) registry.disposeAll();
  const canonical = await fs.realpath(root);
  const temporary = await fs.realpath(os.tmpdir());
  if (
    path.dirname(canonical) !== temporary ||
    !path.basename(canonical).startsWith('closure-agy-anchor-')
  ) {
    throw new Error('Owned fixture boundary');
  }
  await fs.rm(canonical, { recursive: true, force: true });
});

it('writes isolated bridge home with marker, MCP config, and zero copied OAuth credentials', async () => {
  const registry = createAgyBridgeRegistry({ warn: () => {} });
  registries.push(registry);
  const connection = registry.openSession({
    sessionId: 'owned-asset',
    projectDir: root,
    permissionMode: 'suggest',
    face: [],
  });
  const asset = path.join(root, 'main-selected-mcp.mjs');
  await fs.writeFile(asset, '// Synthetic app-owned code; never executed.\n');
  const home = path.join(root, 'profiles', 'owned-asset');

  await prepareBridgeHome({
    homeDir: home,
    homeRoot: path.join(root, 'profiles'),
    realHome: path.join(root, 'unread-real-home'),
    nativeControlled: true,
    textOnly: false,
    serverName: 'owned-asset',
    ...connection,
    tools: [],
    agentMarkdown: 'Owned test',
    mcpServerPath: asset,
    execPath: process.execPath,
    pid: process.pid,
    sessionId: 'owned-asset',
  });

  const config = JSON.parse(
    await fs.readFile(path.join(home, '.gemini/config/mcp_config.json'), 'utf8'),
  ) as {
    mcpServers: Record<string, { args: string[] }>;
  };
  expect(config.mcpServers['owned-asset'].args).toEqual([asset]);
  await expect(
    fs.stat(path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token')),
  ).rejects.toThrow();

  const sweptLive = await sweepStaleBridgeHomes({
    homeRoot: path.join(root, 'profiles'),
    ownPid: process.pid + 1,
    isPidAlive: () => true,
  });
  expect(sweptLive.removed).toEqual([]);

  const sweptDead = await sweepStaleBridgeHomes({
    homeRoot: path.join(root, 'profiles'),
    ownPid: process.pid + 1,
    isPidAlive: () => false,
  });
  expect(sweptDead.removed).toContain(home);
});

it('refuses bridge home directories targeting the user realHome', async () => {
  const realHome = path.join(root, 'real-home');
  await fs.mkdir(realHome, { recursive: true });
  await expect(
    prepareBridgeHome({
      homeDir: realHome,
      homeRoot: root,
      realHome,
      nativeControlled: true,
      textOnly: true,
      serverName: 'owned-asset',
      pipeName: '',
      token: '',
      tools: [],
      agentMarkdown: '',
      mcpServerPath: '',
      execPath: process.execPath,
      pid: process.pid,
      sessionId: 'real-home-reject',
    }),
  ).rejects.toThrow();
});
