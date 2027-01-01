import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  __getAgyBridgeCoreForTest,
  uninstallAgyBridgeCoreForTest,
  BRIDGE_MCP_SERVER_NAME,
  AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
  CLOSURE_BRIDGE_AGENT,
  CLOSURE_BRIDGE_AGENT_LAYOUT,
  renderAgentMarkdown,
} from '@closure/model-protocols';

const { handleToolExecuteMock, loggerWarn } = vi.hoisted(() => ({
  handleToolExecuteMock: vi.fn(),
  loggerWarn: vi.fn(),
}));

// 三道闸执行路径走统一工具通道——本文件钉的是闸门次序与回程形态，通道自身行为在
// toolHandlers 各自测试内（mock 面收敛为 handleToolExecute 一点）。
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: handleToolExecuteMock,
}));

// CR-09-25-…-8/-10：闸拒绝/写失败留痕断言面——warn spy（mirror agentImageParts mock 形态）。
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: loggerWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  AgyBridgeHomeError,
  assertFakeHomePath,
  abortBridgeSession,
  BRIDGE_HOME_MAX_AGE_MS,
  BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS,
  bridgePipeName,
  clearBridgeNonMethodologyActiveSkill,
  createAgyBridgeRegistry,
  defaultAgyBridgeHomeRoot,
  executeBridgeToolCall,
  installShellAgyBridgeCore,
  isVerifiedAgyVersionBand,
  prepareBridgeHome,
  probeAgyCliVersion,
  setProductionAgyBridgeRuntime,
  sweepStaleBridgeHomes,
  VERIFIED_AGY_MAJOR_MINOR,
  type BridgeSessionRecord,
} from '../main/ipc/agyBridge';
import {
  createQuestionChannel,
  registerBuiltinTools,
  registry,
  // MR-1 AC-02 follow-up：外部 manifest 登记 + 服务装配 seam——桥车道 scope/分类门
  // 测试经包根出口驱动（与生产 agyBridge.ts 同一导入面，非深导入）。
  installGatewayServices,
  __clearGatewayServicesForTest,
  __clearExternalManifestsForTest,
  registerExternalToolManifest,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  type SkillExecutorRef,
  type ToolContext,
  type ToolEffectEvidence,
} from '@closure/desktop-agent';
import type { BridgeToolFaceEntry } from '@closure/model-protocols';

// ── 子4 W2：桥基座（假宿四件套 + 清扫守卫矩阵 + 三道闸 + 管道协议 + wiring）──
// 红线：真实 ~/.gemini 零触碰——全部 fs 面在 temp 根（realHome 为 fixture 根，非真 home）。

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
  uninstallAgyBridgeCoreForTest();
  handleToolExecuteMock.mockReset();
  loggerWarn.mockClear();
  for (const dir of TMP_ROOTS.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

const FACE: BridgeToolFaceEntry[] = [
  {
    name: 'present_result',
    description: '呈现结果并声明本轮结束。',
    inputSchema: { type: 'object' },
  },
  {
    name: 'write_chapter',
    description: '为指定章节触发完整写作流程。',
    inputSchema: { type: 'object' },
  },
  { name: 'outline_update', description: '修订大纲。', inputSchema: { type: 'object' } },
];

// ── 09-19 白名单 W2：桥声明式 agent 文件断言素材（内容/路径均取协议层单源——布局常量
// 可能被装机探针定谳翻转为扁平形态，测试从常量拼预期路径，不钉字面量）。 ──

const BRIDGE_AGENT_MD = renderAgentMarkdown(CLOSURE_BRIDGE_AGENT);

/** 假宿内桥 agent 文件预期路径（与 prepareBridgeHome 同一套常量拼接）。 */
function bridgeAgentFilePath(homeDir: string): string {
  return path.join(
    homeDir,
    ...AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
    ...CLOSURE_BRIDGE_AGENT_LAYOUT.dirSegments,
    'agent.md',
  );
}

// ── 假宿四件套 + marker + 真实 ~/.gemini 零触碰 ──

/** 递归快照（相对路径 + size + mtimeMs + isDir）——零触碰对拍用。 */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const relNext = rel === '' ? name : `${rel}/${name}`;
      const st = statSync(full);
      out.set(relNext, st.isDirectory() ? 'dir' : `${st.size}:${st.mtimeMs}`);
      if (st.isDirectory()) walk(full, relNext);
    }
  };
  walk(root, '');
  return out;
}

function buildRealHomeFixture(home: string): void {
  mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(
    path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({
      theme: 'dark',
      permissions: { allow: ['read_file(*)'], deny: ['run_command(rm *)'] },
    }),
    'utf8',
  );
  writeFileSync(path.join(home, '.gemini', 'oauth_creds.json'), '{"fixture":"auth"}', 'utf8');
  mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  writeFileSync(
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
    '{"mcpServers":{"user-own":{}}}',
    'utf8',
  );
  mkdirSync(path.join(home, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
  writeFileSync(
    path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-1.json'),
    '{"k":1}',
    'utf8',
  );
}

describe('agyBridge：prepareBridgeHome（四件套 + 桥 agent 文件 + marker + 真实目录零触碰）', () => {
  it('四件套 + 桥 agent 文件内容断言 + 真实 home 快照零变化（红线对拍）', async () => {
    const realHome = tempDir('agy-bridge-realhome-');
    buildRealHomeFixture(realHome);
    const homeRoot = tempDir('agy-bridge-root-');
    const homeDir = path.join(homeRoot, 'session-1');
    const before = snapshot(realHome);
    await prepareBridgeHome({
      homeDir,
      homeRoot,
      realHome,
      serverName: BRIDGE_MCP_SERVER_NAME,
      pipeName: '\\\\.\\pipe\\test-pipe',
      token: 'tok-1',
      tools: FACE,
      agentMarkdown: BRIDGE_AGENT_MD,
      mcpServerPath: '/assets/mcpServer.mjs',
      execPath: '/electron/exe',
      pid: 4242,
      sessionId: 'session-1',
    });

    // ① .gemini 整拷（含凭据子树与用户 settings）。
    expect(
      existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'conv-1.json')),
    ).toBe(false);
    // ② mcp_config 全新写（用户 global mcpServers 被隔离——不合并）。
    const mcpConfig = JSON.parse(
      readFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
    ) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(mcpConfig.mcpServers)).toEqual([BRIDGE_MCP_SERVER_NAME]);
    const entry = mcpConfig.mcpServers[BRIDGE_MCP_SERVER_NAME]!;
    expect(entry.command).toBe('/electron/exe');
    expect(entry.args).toEqual(['/assets/mcpServer.mjs']);
    expect(entry.env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      CLOSURE_BRIDGE_PIPE: '\\\\.\\pipe\\test-pipe',
      CLOSURE_BRIDGE_TOKEN: 'tok-1',
      CLOSURE_BRIDGE_TOOLS_JSON: path.join(homeDir, 'bridge', 'tools.json'),
    });
    // ③ settings verbatim 副本 + 预授权追加（用户 deny 随副本保全 + Gate B 能力表条目追加）。
    const settingsCopy = JSON.parse(
      readFileSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
    ) as {
      theme: string;
      permissions: { allow: string[]; deny: string[] };
    };
    expect(settingsCopy.theme).toBeUndefined();
    expect(existsSync(path.join(homeDir, '.gemini', 'oauth_creds.json'))).toBe(false);
    expect(settingsCopy.permissions.allow).toEqual([`mcp(${BRIDGE_MCP_SERVER_NAME}/*)`]);
    // deny = 用户条目保序在前 + Gate B 能力表（read_file/command）追加尾部——无 mcp 条目。
    expect(settingsCopy.permissions.deny).toEqual([
      'run_command(rm *)',
      'read_file(*)',
      'command(*)',
    ]);
    // ④ tools.json。
    expect(JSON.parse(readFileSync(path.join(homeDir, 'bridge', 'tools.json'), 'utf8'))).toEqual(
      FACE,
    );
    // ⑤ 桥声明式 agent 文件（09-19 白名单 W2 / W2 Gate A `tools: []`）：内容 = 生成器输出
    //    逐字节一致（面清零 + system prompt 通道的落盘面；--agent 激活值对应 agents.ts 布局常量）。
    expect(readFileSync(bridgeAgentFilePath(homeDir), 'utf8')).toBe(BRIDGE_AGENT_MD);
    // ⑥ marker。
    const marker = JSON.parse(readFileSync(path.join(homeDir, 'marker.json'), 'utf8')) as {
      pid: number;
      sessionId: string;
    };
    expect(marker).toMatchObject({ pid: 4242, sessionId: 'session-1' });

    // 🔴 红线：真实 home 快照逐项不变（零写入）。
    expect(snapshot(realHome)).toEqual(before);
  });

  it('U8：整拷排除 agy CLI 日志（log/ 目录 + cli.log 指针）——假宿无日志、其余结构在位、真实 home 零触碰', async () => {
    const realHome = tempDir('agy-bridge-realhome-');
    buildRealHomeFixture(realHome);
    // 日志形态（U8 取证）：antigravity-cli/log/ 历史日志（无轮转，65 份 1.56MB 线性增长）
    // + antigravity-cli/cli.log 指针（生产是 symlink → log/cli-<ts>.log，dereference 会把
    // 指针拷成实体文件）。这里以普通文件布景——filter 只按路径判，不涉节点类型；
    // symlink 场景的 dereference 语义已在注释面覆盖。
    const logDir = path.join(realHome, '.gemini', 'antigravity-cli', 'log');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(path.join(logDir, 'cli-20260919_184948.log'), 'history log line', 'utf8');
    writeFileSync(
      path.join(realHome, '.gemini', 'antigravity-cli', 'cli.log'),
      'latest log line',
      'utf8',
    );
    const homeRoot = tempDir('agy-bridge-root-');
    const homeDir = path.join(homeRoot, 'u8');
    await prepareBridgeHome({
      homeDir,
      homeRoot,
      realHome,
      serverName: BRIDGE_MCP_SERVER_NAME,
      pipeName: 'p',
      token: 't',
      tools: [],
      agentMarkdown: BRIDGE_AGENT_MD,
      mcpServerPath: 'm',
      execPath: 'e',
      pid: 1,
      sessionId: 'u8',
    });

    // 日志零带入（目录整个缺席 + 指针文件不拷）。
    expect(existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'log'))).toBe(false);
    expect(existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'cli.log'))).toBe(false);
    // 其余结构原样：settings 副本 / 凭据子树 / config 新写。
    expect(existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'))).toBe(
      true,
    );
    expect(
      existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'conv-1.json')),
    ).toBe(false);
    expect(existsSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'))).toBe(true);
    // 真实 home 日志零触碰。
    expect(existsSync(path.join(logDir, 'cli-20260919_184948.log'))).toBe(true);
    expect(readFileSync(path.join(realHome, '.gemini', 'antigravity-cli', 'cli.log'), 'utf8')).toBe(
      'latest log line',
    );
  });

  it('U8 CR-2/3/4：轮转变体 + win32 大小写变体 + 界外 symlink 指入 log/ 均不带入；symlink 指向其余结构照拷', async () => {
    const realHome = tempDir('agy-bridge-realhome-');
    buildRealHomeFixture(realHome);
    const cliRoot = path.join(realHome, '.gemini', 'antigravity-cli');
    // 真日志目录（排除面正主）：CR-4 的界外 symlink 指向它（指入排除面才该拒）。
    const logDirReal = path.join(cliRoot, 'log');
    mkdirSync(logDirReal, { recursive: true });
    writeFileSync(path.join(logDirReal, 'session.log'), 'real log line', 'utf8');
    // CR-3：直宿轮转变体（cli.log.1 / cli-<ts>.log）——旧精确比对（src !== logLinkSrc）会漏。
    writeFileSync(path.join(cliRoot, 'cli.log.1'), 'rotated log line', 'utf8');
    writeFileSync(path.join(cliRoot, 'cli-20260919_184948.log'), 'rotated ts log line', 'utf8');
    // CR-2：日志目录以大小写变体落盘——win32/darwin（默认 APFS）盘面不区分大小写，
    // `Log` 与真 `log` 同目录、落排除面；仅 linux（大小写敏感盘面）`Log` 是独立合法目录。
    const logDirVariant = path.join(cliRoot, 'Log');
    mkdirSync(logDirVariant, { recursive: true });
    writeFileSync(
      path.join(logDirVariant, 'cli-variant-case.log'),
      'case variant log line',
      'utf8',
    );
    // CR-4：界外 symlink 指入真 log/（对 dereference 拷贝是内容拷入——前缀测试对 symlink
    // 失效）；对照组 symlink 指向其余结构（brain）——照常 dereference 拷入。
    const linkToLog = path.join(realHome, '.gemini', 'config', 'loglink');
    const linkToBrain = path.join(realHome, '.gemini', 'config', 'brainlink');
    try {
      symlinkSync(logDirReal, linkToLog, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkSync(
        path.join(cliRoot, 'brain'),
        linkToBrain,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return; // 无特权环境无法布景（mirror 既有 junction 先例）
    }
    const homeRoot = tempDir('agy-bridge-root-');
    const homeDir = path.join(homeRoot, 'u8-variants');
    await prepareBridgeHome({
      homeDir,
      homeRoot,
      realHome,
      serverName: BRIDGE_MCP_SERVER_NAME,
      pipeName: 'p',
      token: 't',
      tools: [],
      agentMarkdown: BRIDGE_AGENT_MD,
      mcpServerPath: 'm',
      execPath: 'e',
      pid: 1,
      sessionId: 'u8-variants',
    });

    // 真日志目录零带入（全平台——排除面正主）。
    expect(existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'log'))).toBe(false);
    // CR-3：轮转变体零带入。
    expect(existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'cli.log.1'))).toBe(false);
    expect(
      existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'cli-20260919_184948.log')),
    ).toBe(false);
    // 仅写作 settings/config，不拷贝 realHome/.gemini/antigravity-cli/Log（全平台一致）。
    expect(existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'Log'))).toBe(false);
    // CR-4：指入真 log/ 的界外 symlink 不拷（lstat 分流 + realpath 目标判拒）；指向 brain
    // 的 symlink 照常 dereference 拷入（非日志目标不误伤）。
    expect(existsSync(path.join(homeDir, '.gemini', 'config', 'loglink'))).toBe(false);
    expect(existsSync(path.join(homeDir, '.gemini', 'config', 'brainlink', 'conv-1.json'))).toBe(
      false,
    );
    // 真实 home 零触碰。
    expect(readFileSync(path.join(logDirReal, 'session.log'), 'utf8')).toBe('real log line');
    expect(readFileSync(path.join(logDirVariant, 'cli-variant-case.log'), 'utf8')).toBe(
      'case variant log line',
    );
    expect(readFileSync(path.join(cliRoot, 'cli.log.1'), 'utf8')).toBe('rotated log line');
  });

  it('用户 settings 损坏 → 类型化阻断（不产出副本）；settings 缺失 → 副本基 {}', async () => {
    const homeRoot = tempDir('agy-bridge-root-');
    const corruptHome = tempDir('agy-bridge-corrupt-');
    buildRealHomeFixture(corruptHome);
    writeFileSync(
      path.join(corruptHome, '.gemini', 'antigravity-cli', 'settings.json'),
      '{broken',
      'utf8',
    );
    const corruptHomeDir = path.join(homeRoot, 'c1');
    await expect(
      prepareBridgeHome({
        homeDir: corruptHomeDir,
        homeRoot,
        realHome: corruptHome,
        serverName: BRIDGE_MCP_SERVER_NAME,
        pipeName: 'p',
        token: 't',
        tools: [],
        agentMarkdown: BRIDGE_AGENT_MD,
        mcpServerPath: 'm',
        execPath: 'e',
        pid: 1,
        sessionId: 'c1',
      }),
    ).rejects.toThrow(AgyBridgeHomeError);
    // CR-3：corrupt 预检先于一切拷贝——零字节已写假宿（半成品凭据副本不留盘）。
    expect(existsSync(corruptHomeDir)).toBe(false);
    const noSettingsHome = tempDir('agy-bridge-nosettings-');
    mkdirSync(path.join(noSettingsHome, '.gemini'), { recursive: true });
    const homeDir = path.join(homeRoot, 'c2');
    await prepareBridgeHome({
      homeDir,
      homeRoot,
      realHome: noSettingsHome,
      serverName: BRIDGE_MCP_SERVER_NAME,
      pipeName: 'p',
      token: 't',
      tools: [],
      agentMarkdown: BRIDGE_AGENT_MD,
      mcpServerPath: 'm',
      execPath: 'e',
      pid: 1,
      sessionId: 'c2',
    });
    const settingsCopy = JSON.parse(
      readFileSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
    ) as { permissions: { allow: string[] } };
    expect(settingsCopy.permissions.allow).toEqual([`mcp(${BRIDGE_MCP_SERVER_NAME}/*)`]);
  });

  it('CR-3：拷贝/写入中途失败 → catch 内清理已拷内容（半成品假宿不留盘）', async () => {
    const homeRoot = tempDir('agy-bridge-root-');
    const realHome = tempDir('agy-bridge-realhome-');
    buildRealHomeFixture(realHome);
    // 注入失败：homeDir/.gemini 预置为普通文件 → 目录拷贝到文件路径必炸。
    const homeDir = path.join(homeRoot, 'c3');
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(path.join(homeDir, '.gemini'), 'not-a-dir', 'utf8');
    await expect(
      prepareBridgeHome({
        homeDir,
        homeRoot,
        realHome,
        serverName: BRIDGE_MCP_SERVER_NAME,
        pipeName: 'p',
        token: 't',
        tools: [],
        agentMarkdown: BRIDGE_AGENT_MD,
        mcpServerPath: 'm',
        execPath: 'e',
        pid: 1,
        sessionId: 'c3',
      }),
    ).rejects.toThrow();
    // 失败路径清理——整个半成品假宿（含预置残骸）删除，凭据副本零滞留。
    expect(existsSync(homeDir)).toBe(false);
  });

  it('CR-10：marker 归属其他 sessionId → typed 阻断（sanitize 撞段），他人假宿不误删', async () => {
    const homeRoot = tempDir('agy-bridge-root-');
    const realHome = tempDir('agy-bridge-realhome-');
    buildRealHomeFixture(realHome);
    const homeDir = path.join(homeRoot, 'taken');
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(
      path.join(homeDir, 'marker.json'),
      JSON.stringify({ pid: 1234, sessionId: 'someone-else' }),
      'utf8',
    );
    await expect(
      prepareBridgeHome({
        homeDir,
        homeRoot,
        realHome,
        serverName: BRIDGE_MCP_SERVER_NAME,
        pipeName: 'p',
        token: 't',
        tools: [],
        agentMarkdown: BRIDGE_AGENT_MD,
        mcpServerPath: 'm',
        execPath: 'e',
        pid: 1,
        sessionId: 'mine',
      }),
    ).rejects.toThrow(AgyBridgeHomeError);
    expect(existsSync(path.join(homeDir, 'marker.json'))).toBe(true); // 他人假宿原样保留
    // 同 sessionId marker（清理失败的残留）→ force 覆盖照常准备。
    await prepareBridgeHome({
      homeDir,
      homeRoot,
      realHome,
      serverName: BRIDGE_MCP_SERVER_NAME,
      pipeName: 'p',
      token: 't',
      tools: [],
      agentMarkdown: BRIDGE_AGENT_MD,
      mcpServerPath: 'm',
      execPath: 'e',
      pid: 1,
      sessionId: 'someone-else',
    });
    expect(existsSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'))).toBe(true);
  });

  it('excludes all private agents, plugins and history, including same-name agents and linked trees', async () => {
    const homeRoot = tempDir('agy-bridge-root-');
    const realHome = tempDir('agy-bridge-realhome-');
    buildRealHomeFixture(realHome);
    const privateAgents = path.join(realHome, '.gemini', 'config', 'agents', 'private-agent');
    mkdirSync(privateAgents, { recursive: true });
    writeFileSync(
      path.join(privateAgents, 'agent.md'),
      '---\nname: closure-bridge\n---\nprivate instructions',
      'utf8',
    );
    const homeDir = path.join(homeRoot, 'private-excluded');
    const before = snapshot(realHome);
    await prepareBridgeHome({
      homeDir,
      homeRoot,
      realHome,
      serverName: BRIDGE_MCP_SERVER_NAME,
      pipeName: 'p',
      token: 't',
      tools: FACE,
      agentMarkdown: BRIDGE_AGENT_MD,
      mcpServerPath: 'm',
      execPath: 'e',
      pid: 1,
      sessionId: 'private-excluded',
    });
    expect(existsSync(path.join(homeDir, '.gemini', 'config', 'agents', 'private-agent'))).toBe(
      false,
    );
    expect(existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'))).toBe(false);
    expect(readFileSync(bridgeAgentFilePath(homeDir), 'utf8')).toBe(BRIDGE_AGENT_MD);
    expect(snapshot(realHome)).toEqual(before);
  });

  it('text-only profile contains neither a bridge MCP server nor broad private permissions', async () => {
    const homeRoot = tempDir('agy-bridge-root-');
    const realHome = tempDir('agy-bridge-realhome-');
    buildRealHomeFixture(realHome);
    const homeDir = path.join(homeRoot, 'text-only');
    await prepareBridgeHome({
      homeDir,
      homeRoot,
      realHome,
      serverName: BRIDGE_MCP_SERVER_NAME,
      textOnly: true,
      pipeName: 'p',
      token: 't',
      tools: [],
      agentMarkdown: BRIDGE_AGENT_MD,
      mcpServerPath: 'm',
      execPath: 'e',
      pid: 1,
      sessionId: 'text-only',
    });
    expect(
      JSON.parse(readFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8')),
    ).toEqual({ mcpServers: {} });
    const settings = JSON.parse(
      readFileSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
    );
    expect(settings.permissions.allow).toEqual([]);
    expect(settings.theme).toBeUndefined();
  });

  it('路径守卫第一道：假宿必须严格位于 homeRoot 之内 → 越出即阻断', () => {
    const homeRoot = tempDir('agy-bridge-root-');
    const realHome = tempDir('agy-bridge-realhome-');
    expect(() => assertFakeHomePath(tempDir('agy-elsewhere-'), homeRoot, realHome)).toThrow(
      AgyBridgeHomeError,
    );
    expect(() => assertFakeHomePath(homeRoot, homeRoot, realHome)).toThrow(AgyBridgeHomeError);
    expect(defaultAgyBridgeHomeRoot('/home/u')).toBe(
      path.join(resolveClosureDataDir({ homedir: '/home/u' }), 'agy-bridge', 'home'),
    );
  });

  it('路径守卫放行面：假宿位于真实用户目录的数据子树内是合法落点（生产嵌套拓扑）', () => {
    const realHome = tempDir('agy-real-');
    const homeRoot = path.join(realHome, '.orison', 'agy-bridge', 'home');
    const home = path.join(homeRoot, '647fefd2-session');
    expect(() => assertFakeHomePath(home, homeRoot, realHome)).not.toThrow();
    // homeRoot 与 realHome 分离、互不嵌套：照常放行。
    const separateRoot = tempDir('agy-bridge-root-');
    expect(() =>
      assertFakeHomePath(path.join(separateRoot, 'x'), separateRoot, realHome),
    ).not.toThrow();
    // homeRoot 恰与 realHome 重合：home 仍属「位于真实目录内」的合法族。
    expect(() => assertFakeHomePath(path.join(homeRoot, 'x'), homeRoot, homeRoot)).not.toThrow();
  });

  it('路径守卫禁令面：假宿不得等于/包含真实目录，不得触及真实 .gemini 凭据树', () => {
    const base = tempDir('agy-guard-');
    // 禁令①：home === real（入参须先过第一道 homeRoot 检查，故 real 取在 homeRoot 之内）。
    const root1 = path.join(base, 'root1');
    expect(() => assertFakeHomePath(path.join(root1, 's1'), root1, path.join(root1, 's1'))).toThrow(
      /真实用户目录/,
    );
    // 禁令②：home 包含 real（真实目录整个落进假宿树——灾难形态）。
    const root2 = path.join(base, 'root2');
    expect(() =>
      assertFakeHomePath(path.join(root2, 's1'), root2, path.join(root2, 's1', 'realuser')),
    ).toThrow(/真实用户目录/);
    // 禁令③：home === realGemini（假宿指到真实凭据目录上）。
    const root3 = path.join(base, 'root3');
    const real3 = path.join(root3, 'realuser');
    expect(() => assertFakeHomePath(path.join(real3, '.gemini'), root3, real3)).toThrow(
      /agy 凭据目录/,
    );
    // 禁令④：home 位于 realGemini 之内（假宿落进真实凭据树）。
    const real4 = path.join(base, 'real4');
    const root4 = path.join(real4, '.gemini', 'bridge-home');
    expect(() => assertFakeHomePath(path.join(root4, 's1'), root4, real4)).toThrow(/凭据目录之内/);
  });
});

describe('agyBridge：启动清扫守卫（marker pid 判活矩阵）', () => {
  it('死 pid 删 / 活且非本进程跳 / 无 marker 删 / 本进程 pid 删 / 杂散文件删', async () => {
    const root = tempDir('agy-bridge-sweep-');
    const mk = (name: string, marker?: unknown): string => {
      const dir = path.join(root, name);
      mkdirSync(dir, { recursive: true });
      if (marker !== undefined)
        writeFileSync(path.join(dir, 'marker.json'), JSON.stringify(marker), 'utf8');
      return dir;
    };
    const dead = mk('dead', { pid: 11111, sessionId: 'a' });
    const foreign = mk('foreign', { pid: 22222, sessionId: 'b' });
    const noMarker = mk('nomarker');
    const own = mk('own', { pid: 999, sessionId: 'c' });
    const corrupt = mk('corrupt', 'not-json');
    const strayFile = path.join(root, 'stray.txt');
    writeFileSync(strayFile, 'x', 'utf8');

    const result = await sweepStaleBridgeHomes({
      homeRoot: root,
      ownPid: 999,
      isPidAlive: (pid) => pid === 22222, // 仅 22222 视为存活（另一实例）
    });
    expect(result.removed.sort()).toEqual([corrupt, dead, noMarker, own, strayFile].sort());
    expect(result.skipped).toEqual([{ dir: foreign, reason: 'live-foreign-pid' }]);
    expect(existsSync(foreign)).toBe(true);
  });

  it('CR-4 age 兜底：live-foreign-pid 但 marker/目录 mtime 超 7 天 → 照删（pid 回收形态）', async () => {
    const root = tempDir('agy-bridge-sweep-age-');
    const mkOld = (name: string): string => {
      const dir = path.join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'marker.json'),
        JSON.stringify({ pid: 22222, sessionId: name }),
        'utf8',
      );
      return dir;
    };
    const staleForeign = mkOld('stale-foreign'); // 判活永真（死 pid 被无关进程回收）
    const freshForeign = mkOld('fresh-foreign');
    const eightDaysAgo = new Date(Date.now() - BRIDGE_HOME_MAX_AGE_MS - 24 * 60 * 60 * 1000);
    utimesSync(path.join(staleForeign, 'marker.json'), eightDaysAgo, eightDaysAgo);
    utimesSync(staleForeign, eightDaysAgo, eightDaysAgo);

    const result = await sweepStaleBridgeHomes({
      homeRoot: root,
      ownPid: 999,
      isPidAlive: () => true, // 全部「存活」——纯靠 age 兜底分辨
    });
    expect(result.removed).toEqual([staleForeign]);
    expect(result.skipped).toEqual([{ dir: freshForeign, reason: 'live-foreign-pid' }]);
    expect(existsSync(staleForeign)).toBe(false);
    expect(existsSync(freshForeign)).toBe(true);
  });

  it('CR-4 运行期防护：ownPid 命中但会话注册表仍活跃 → 跳过（防删自家活动桥假宿）', async () => {
    const root = tempDir('agy-bridge-sweep-own-');
    const mk = (name: string, marker?: unknown): string => {
      const dir = path.join(root, name);
      mkdirSync(dir, { recursive: true });
      if (marker !== undefined)
        writeFileSync(path.join(dir, 'marker.json'), JSON.stringify(marker), 'utf8');
      return dir;
    };
    const activeOwn = mk('active-own', { pid: 999, sessionId: 'live-session' });
    const staleOwn = mk('stale-own', { pid: 999, sessionId: 'gone-session' });

    // 启动语义（无活跃集）：ownPid 残留照删。
    const startup = await sweepStaleBridgeHomes({
      homeRoot: root,
      ownPid: 999,
      isPidAlive: () => true,
    });
    expect(startup.removed.sort()).toEqual([activeOwn, staleOwn].sort());

    // 运行期误接线语义：活跃集内的会话假宿被守卫保住。
    const root2 = tempDir('agy-bridge-sweep-own2-');
    const mk2 = (name: string): string => {
      const dir = path.join(root2, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'marker.json'),
        JSON.stringify({ pid: 999, sessionId: name }),
        'utf8',
      );
      return dir;
    };
    const active = mk2('live-session');
    const stale = mk2('gone-session');
    const guarded = await sweepStaleBridgeHomes({
      homeRoot: root2,
      ownPid: 999,
      isPidAlive: () => true,
      activeSessionIds: new Set(['live-session']),
    });
    expect(guarded.removed).toEqual([stale]);
    expect(guarded.skipped).toEqual([{ dir: active, reason: 'live-foreign-pid' }]);
    expect(existsSync(active)).toBe(true);
  });
});

describe('agyBridge：版本带 + 探测（零真进程）', () => {
  it('1.2.x 在带内；其他版本带外；探测 runner 注入', async () => {
    expect(VERIFIED_AGY_MAJOR_MINOR).toBe('1.2');
    expect(isVerifiedAgyVersionBand('1.2.2')).toBe(true);
    expect(isVerifiedAgyVersionBand('v1.2.9')).toBe(true);
    expect(isVerifiedAgyVersionBand('1.3.0')).toBe(false);
    expect(isVerifiedAgyVersionBand('agy version 1.2.2')).toBe(false); // 前缀文本不匹配（探测层先提取）
    expect(await probeAgyCliVersion('agy', async () => 'agy version 1.2.2\n')).toBe('1.2.2');
    expect(await probeAgyCliVersion('agy', async () => '1.3.0')).toBe('1.3.0');
    expect(
      await probeAgyCliVersion('missing', async () => {
        throw new Error('spawn ENOENT');
      }),
    ).toBeUndefined();
  });
});

// ── 三道闸（§5.2 等价重建——同一 toolPolicy 模块）──

function makeRecord(overrides: Partial<BridgeSessionRecord> = {}): BridgeSessionRecord {
  return {
    sessionId: 'session-1',
    projectDir: os.tmpdir(),
    permissionMode: 'suggest',
    face: FACE,
    faceNames: new Set(FACE.map((t) => t.name)),
    pipeName: 'pipe',
    token: 'tok',
    abortController: new AbortController(),
    callRecords: [],
    presentResult: { called: false, awaiting: undefined },
    inFlightCalls: 0,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    ...overrides,
  };
}

describe('agyBridge：三道闸（面外拒 / execution 授权范围强制 / 参数归一）', () => {
  // R5-B R1 用例调 registerBuiltinTools（localTool 分派前置）——agent 模块级 registry 单例
  // 不跨 describe 泄漏（mirror L1346/L1741 afterEach 同款清场）。
  afterEach(() => {
    registry.__clearForTest();
  });

  it('闸1 面外：不在会话注册面 → 错误结果 + 不执行', async () => {
    const record = makeRecord();
    const result = await executeBridgeToolCall(record, 'write_file', {});
    expect(result).toMatchObject({ ok: false, gate: 'face' });
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('闸1b 权限档：非 execution 档（discussion / legacy readonly）write 类工具 → assertToolAllowed 拒绝文案回错误结果', async () => {
    // memory_update 须在会话面内（闸1 面外先于闸1b 权限档）——面内但非 execution 档拒。
    const face = [
      ...FACE,
      { name: 'memory_update', description: '更新记忆。', inputSchema: { type: 'object' } },
    ];
    for (const permissionMode of ['discussion', 'readonly'] as const) {
      const record = makeRecord({
        permissionMode,
        face,
        faceNames: new Set(face.map((t) => t.name)),
      });
      const result = await executeBridgeToolCall(record, 'memory_update', {});
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('requires an authorized execution scope');
      expect(result).toMatchObject({ gate: 'policy' });
    }
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('闸2 参数归一与档位门禁：非 execution 档 diff 工具拒；execution 档归一化 autoApply:true 直通执行', async () => {
    const suggestRecord = makeRecord({ permissionMode: 'suggest' });
    const denied = await executeBridgeToolCall(suggestRecord, 'outline_update', {
      patch: [],
      autoApply: true,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toContain('requires an authorized execution scope');
    expect(denied).toMatchObject({ gate: 'policy' });
    expect(handleToolExecuteMock).not.toHaveBeenCalled();

    const execRecord = makeRecord({ permissionMode: 'execution' });
    handleToolExecuteMock.mockResolvedValue({ title: '大纲', output: '已修订' });
    const result = await executeBridgeToolCall(execRecord, 'outline_update', { patch: [] });
    expect(result.ok).toBe(true);
    expect(handleToolExecuteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: 'outline_update',
        params: expect.objectContaining({ autoApply: true }),
        projectDir: execRecord.projectDir,
        sessionId: execRecord.sessionId,
        abort: execRecord.abortController.signal,
      }),
    );
  });

  it('Wave 6 权限五态与已退役自审闸兼容：suggest 档拒写；auto 与 execution 档对等直通 diff 工具无需 selfReviewConfirmed', async () => {
    const suggestRecord = makeRecord({ permissionMode: 'suggest' });
    const rejected = await executeBridgeToolCall(suggestRecord, 'outline_update', {
      patch: [],
      autoApply: true,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toContain('requires an authorized execution scope');
    expect(handleToolExecuteMock).not.toHaveBeenCalled();

    const autoRecord = makeRecord({ permissionMode: 'auto' });
    handleToolExecuteMock.mockResolvedValueOnce({ title: '大纲', output: 'auto 直达' });
    const autoResult = await executeBridgeToolCall(autoRecord, 'outline_update', {
      patch: [],
      autoApply: true,
    });
    expect(autoResult).toMatchObject({ ok: true, output: 'auto 直达' });

    const execRecord = makeRecord({ permissionMode: 'execution' });
    handleToolExecuteMock.mockResolvedValueOnce({ title: '大纲', output: '首发直达' });
    const result = await executeBridgeToolCall(execRecord, 'outline_update', {
      patch: [],
      autoApply: true,
    });
    expect(result).toMatchObject({ ok: true, output: '首发直达' });
    expect('gate' in result ? result.gate : undefined).toBeUndefined();
    expect(handleToolExecuteMock).toHaveBeenCalledTimes(2);
  });

  it('execution 档放行执行；执行异常 → ok:false 错误结果', async () => {
    const record = makeRecord({ permissionMode: 'execution' });
    handleToolExecuteMock.mockResolvedValueOnce({ title: '大纲', output: '已修订' });
    const okResult = await executeBridgeToolCall(record, 'outline_update', {
      patch: [],
      autoApply: true,
    });
    expect(okResult).toMatchObject({ ok: true, output: '已修订' });
    expect(handleToolExecuteMock).toHaveBeenCalledTimes(1);

    handleToolExecuteMock.mockRejectedValueOnce(new Error('章节不存在'));
    const errResult = await executeBridgeToolCall(record, 'write_chapter', { chapter: 1 });
    expect(errResult).toMatchObject({ ok: false, error: '章节不存在' });
    expect('gate' in errResult ? errResult.gate : undefined).toBeUndefined();
    // 调用记录随管道帧一起落（此处直调不经注册表——记录面在管道路径测试）。
  });

  it('R5-B R1（F-506 空卡闸）：ask_author 畸形参数经桥 localTool 分派 → 校验指引返回、零 pending 注册', async () => {
    // 桥车道真实 dispatch seam（executeBridgeToolCall → getLocalToolDefinition('ask_author')
    // → askAuthorTool.execute）——AC1 桥侧见证：畸形参数（缺 question）被 R1 校验闸拦截，
    // 不注册 pending（空题干卡源头不可能产生），自纠指引作正常工具结果回模型。
    const registered: unknown[] = [];
    const questionChannel = {
      register: async (_sessionId: string, q: unknown) => {
        registered.push(q);
        return { kind: 'aborted' as const };
      },
      hasPending: () => registered.length > 0,
    };
    const face = [
      ...FACE,
      { name: 'ask_author', description: '向作者提问', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      agentRuntime: () => ({ questionChannel }) as unknown as SkillExecutorRef,
    });
    // localTool 分派读 agent 侧 registry——须先注册 builtin（mirror 后段 describe 同款前置）。
    registerBuiltinTools();
    const result = await executeBridgeToolCall(record, 'ask_author', {
      candidates: [{ headline: '方向A' }, { headline: '方向B' }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.output).toContain('本次没有向作者提问');
      expect(result.output).toContain('请修正后重新调用 ask_author');
      // 闸门口径：非「Error: 」前缀（不进连续工具错误计数——R1 是流程提示非失败）。
      expect(result.output.startsWith('Error:')).toBe(false);
    }
    expect(registered).toHaveLength(0);
  });
});

// ── 注册表 + 管道协议 ──

interface FrameWaiter {
  predicate: (frame: Record<string, unknown>) => boolean;
  resolve: (frame: Record<string, unknown>) => void;
}

/** 测试侧管道客户端（mcpServer 的角色——hello 握手 + 行帧收发）。 */
class PipeClient {
  readonly socket: net.Socket;
  private buffer = '';
  private readonly waiters: FrameWaiter[] = [];
  readonly frames: Array<Record<string, unknown>> = [];
  /**
   * 本端 socket close 观察面（CR-09-26-…-6）：服务端 destroy 形态下，server 侧 socket
   * 'close' 事件（nextTick 档）先于 FIN 到达本端的 I/O 回调——await 本 promise 即可确定
   * 服务端 close 处理器已跑过（确定性负断言的因果前提，替墙钟 sleep）。
   */
  readonly closed: Promise<void>;

  constructor(pipeName: string) {
    this.socket = net.connect(pipeName);
    this.closed = new Promise<void>((resolve) => {
      this.socket.once('close', () => resolve());
    });
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk: string) => {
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
  }

  send(frame: Record<string, unknown>): void {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  waitFor(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> {
    const existing = this.frames.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('pipe frame wait timeout')), timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      });
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

async function connectWithRetry(pipeName: string, timeoutMs = 5000): Promise<PipeClient> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const client = new PipeClient(pipeName);
      await new Promise<void>((resolve, reject) => {
        client.socket.once('connect', () => resolve());
        client.socket.once('error', (err) => reject(err));
      });
      return client;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

describe('agyBridge：注册表 + 管道协议（hello 握手 / 调用往返 / token 拒绝 / present_result 记录）', () => {
  it('全链往返：鉴权 → 工具调用 → 结果帧 + 调用记录；错 token 拒断；present_result 通知记录', async () => {
    handleToolExecuteMock.mockResolvedValue({ title: '写章', output: '第一章已完成' });
    const registry = createAgyBridgeRegistry();
    const { pipeName, token } = registry.openSession({
      sessionId: 'session-1',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    // CR-2 安全形态：管道名不含 token 任何片段——Windows 管道命名空间本机可枚举，
    // 枚举者只能拿到不可认证的端点（认证只经 hello 帧 token 比对）。
    expect(pipeName).not.toContain(token);
    if (process.platform === 'linux') {
      expect(path.basename(pipeName)).toMatch(/^b-[0-9a-f]{12}\.sock$/);
      expect(Buffer.byteLength(pipeName, 'utf8')).toBeLessThan(108);
    } else if (process.platform === 'darwin') {
      expect(path.basename(pipeName)).toMatch(/^cl-agy-[0-9a-f]{12}\.sock$/);
      expect(Buffer.byteLength(pipeName, 'utf8')).toBeLessThan(104);
    } else {
      expect(pipeName).toContain('closure-agy-bridge-');
    }
    // 管道名派生自独立随机 id（bridgePipeName 入参 = 不透明 pipeId，非 token）。
    expect(pipeName).not.toBe(bridgePipeName(token));

    // 错 token：welcome ok:false + 断连。
    const bad = await connectWithRetry(pipeName);
    bad.send({ op: 'hello', token: 'wrong' });
    await bad.waitFor((f) => f.op === 'welcome');
    expect(bad.frames[0]).toMatchObject({ op: 'welcome', ok: false });
    bad.close();

    // 对 token：握手 + 调用往返。
    const client = await connectWithRetry(pipeName);
    client.send({ op: 'hello', token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    client.send({ op: 'call', id: 7, toolId: 'write_chapter', arguments: { chapter: 1 } });
    const resultFrame = await client.waitFor((f) => f.op === 'result' && f.id === 7);
    expect(resultFrame).toMatchObject({ op: 'result', id: 7, ok: true, output: '第一章已完成' });
    expect(handleToolExecuteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: 'write_chapter',
        params: { chapter: 1 },
        projectDir: os.tmpdir(),
        sessionId: 'session-1',
      }),
    );
    const record = registry.getSession('session-1')!;
    expect(record.callRecords).toHaveLength(1);
    expect(record.callRecords[0]).toMatchObject({
      toolId: 'write_chapter',
      ok: true,
      output: '第一章已完成',
    });

    // 握手前业务帧 = 未鉴权断连。
    const naked = await connectWithRetry(pipeName);
    naked.send({ op: 'call', id: 1, toolId: 'write_chapter', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 100));
    naked.close();

    // present_result 通知 → 记录（无回执帧）。
    client.send({ op: 'present_result', awaiting: true, summary: '方案已出' });
    // 无回执帧故 record 观测面就是因果终点——waitFor 等 record 更新落定，不赌 100ms 墙钟
    // （负载下墙钟不够即假红）。
    // waitFor 显式超时：vi.waitFor 默认 1s 顶（vitest 4.x，与包 testTimeout 无关）——
    // turbo 并行负载下事件循环可停滞多秒（09-24 负载画像），新增位点统一 10s 对齐包档。
    await vi.waitFor(
      () => {
        expect(record.presentResult).toMatchObject({
          called: true,
          awaiting: true,
          summary: '方案已出',
        });
      },
      { timeout: 10_000 },
    );

    // 执行异常路径。
    handleToolExecuteMock.mockRejectedValueOnce(new Error('工具炸了'));
    client.send({ op: 'call', id: 8, toolId: 'write_chapter', arguments: {} });
    const errFrame = await client.waitFor((f) => f.op === 'result' && f.id === 8);
    expect(errFrame).toMatchObject({ op: 'result', id: 8, ok: false, error: '工具炸了' });

    // 幂等开管道：同会话复用 pipe/token。
    expect(
      registry.openSession({
        sessionId: 'session-1',
        projectDir: os.tmpdir(),
        permissionMode: 'auto',
        face: FACE,
      }),
    ).toEqual({ pipeName, token });
    client.close();

    // revoke：会话出表 + 管道关闭（新连接失败 = token 吊销后的拒绝面；旧连接被强断）。
    expect(registry.revokeSession('session-1')).toBe(true);
    expect(registry.getSession('session-1')).toBeUndefined();
    await expect(connectWithRetry(pipeName, 800)).rejects.toThrow();
    registry.disposeAll();
  });
});

// ── CR-6/7/8：会话重建 / idle 回收 / 执行路径 reject 兜底 ──

describe('agyBridge：openSession 三分支（G5 W2：幂等 / 状态更新零重启 / projectDir 重建）', () => {
  const BIGGER_FACE = (): BridgeToolFaceEntry[] => [
    ...FACE,
    { name: 'wiki_search', description: '检索维基。', inputSchema: { type: 'object' } },
  ];

  it('完全相同输入 → 幂等复用（同管道/token）', () => {
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-1',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    expect(registry.openSession(base)).toEqual(first);
    registry.disposeAll();
  });

  it('权限档收紧（suggest → readonly）→ 不重建：同管道/token + record 更新 + 闸层即时生效（收紧后首个越权调用即拒）', async () => {
    handleToolExecuteMock.mockResolvedValue({ title: '写章', output: 'ok' });
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-2',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const client = await connectWithRetry(first.pipeName);
    client.send({ op: 'hello', token: first.token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    // 拍板 4（push 语义）：权限变更 = record 就地更新（闸层执行时点即时强制），非重建。
    const after = registry.openSession({ ...base, permissionMode: 'readonly' });
    expect(after).toEqual(first); // 同管道/token——零重启
    expect(registry.getSession('session-2')?.permissionMode).toBe('readonly');
    // 闸层即时生效：executeBridgeToolCall 执行时点读 record.permissionMode——收紧后首个
    // 越权调用（readonly 档 diff 类 outline_update）即 policy 拒。
    client.send({ op: 'call', id: 21, toolId: 'outline_update', arguments: {} });
    const rejected = await client.waitFor((f) => f.op === 'result' && f.id === 21);
    expect(rejected).toMatchObject({ op: 'result', id: 21, ok: false });
    const record = registry.getSession('session-2')!;
    expect(record.callRecords[0]).toMatchObject({
      toolId: 'outline_update',
      ok: false,
      gate: 'policy',
    });
    client.close();
    registry.disposeAll();
  });

  it('面变更（face-only）→ 不重建 + face_update 帧经 pipeWriter 下行推送（纯下行零确认依赖）+ 降级窗方向①闸1兜底', async () => {
    handleToolExecuteMock.mockResolvedValue({ title: '写章', output: 'ok' });
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-3',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const client = await connectWithRetry(first.pipeName);
    client.send({ op: 'hello', token: first.token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    // openSession 同步返回（推帧零 await/零确认路径——拍板 2 降级继续的结构形态；帧到达
    // 由下方 waitFor 观察，非 openSession 等待面）。
    const after = registry.openSession({ ...base, face: BIGGER_FACE() });
    expect(after).toEqual(first); // 同管道/token——零重启
    const frame = await client.waitFor((f) => f.op === 'face_update');
    expect(frame.face).toEqual(BIGGER_FACE());
    expect(registry.getSession('session-3')?.faceNames.has('wiki_search')).toBe(true);
    // 降级窗方向①（复审 F5——agy 未 re-list 持旧面的「通知丢失窗」）：面再收紧（移除
    // write_chapter）后，旧面独有件的调用被闸1 以 record.faceNames（已新）人话拒——通知
    // 未确认窗 = 陈旧面 + gate 兜底，降级不腐坏。
    const shrunkFace = FACE.filter((t) => t.name !== 'write_chapter');
    registry.openSession({ ...base, face: shrunkFace });
    await client.waitFor(
      (f) =>
        f.op === 'face_update' &&
        Array.isArray(f.face) &&
        (f.face as Array<{ name?: string }>).every((t) => t.name !== 'write_chapter'),
    );
    client.send({ op: 'call', id: 22, toolId: 'write_chapter', arguments: {} });
    const stale = await client.waitFor((f) => f.op === 'result' && f.id === 22);
    expect(stale).toMatchObject({ op: 'result', id: 22, ok: false });
    expect(registry.getSession('session-3')!.callRecords.at(-1)).toMatchObject({
      toolId: 'write_chapter',
      ok: false,
      gate: 'face',
    });
    client.close();
    registry.disposeAll();
  });

  it('权限档变更（permission-only）→ 不重建不推帧：record 就地更新 + 零 face_update 帧（CR-09-26-…-7 推帧抑制半边）', async () => {
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-3b',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const client = await connectWithRetry(first.pipeName);
    client.send({ op: 'hello', token: first.token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    const after = registry.openSession({ ...base, permissionMode: 'readonly' });
    expect(after).toEqual(first); // 同管道/token
    expect(registry.getSession('session-3b')!.permissionMode).toBe('readonly'); // 就地生效
    // 负断言因果锚（socket 写序确定性）：openSession 同步 tick 内若有推帧必先入写队列——
    // 用一次调用往返（result 帧——outline_update 在面内，readonly 档 policy 拒也是正常
    // result 帧）证明此前无任何下行帧被写，再全量核 face_update 零帧。
    client.send({ op: 'call', id: 31, toolId: 'outline_update', arguments: {} });
    await client.waitFor((f) => f.op === 'result' && f.id === 31);
    expect(client.frames.filter((f) => f.op === 'face_update')).toHaveLength(0);
    client.close();
    registry.disposeAll();
  });

  it('权限 + 面同帧变更 → 不重建 + 恰一帧 face_update + record 双更新（CR-09-26-…-7 组合变更）', async () => {
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-3c',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const client = await connectWithRetry(first.pipeName);
    client.send({ op: 'hello', token: first.token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    const after = registry.openSession({ ...base, permissionMode: 'auto', face: BIGGER_FACE() });
    expect(after).toEqual(first); // 同管道/token——组合状态变更零重启
    const frame = await client.waitFor((f) => f.op === 'face_update');
    expect(frame.face).toEqual(BIGGER_FACE());
    const record = registry.getSession('session-3c')!;
    expect(record.permissionMode).toBe('auto');
    expect(record.faceNames.has('wiki_search')).toBe(true);
    client.close();
    registry.disposeAll();
  });

  it('projectDir 变更 → CR-6 revoke 重建（唯一 identity 项：新管道新 token，旧管道关闭）', async () => {
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-4',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const moved = registry.openSession({ ...base, projectDir: 'C:/proj-b' });
    expect(moved.token).not.toBe(first.token);
    expect(moved.pipeName).not.toBe(first.pipeName);
    expect(registry.getSession('session-4')?.projectDir).toBe('C:/proj-b');
    expect(registry.getByToken(first.token)).toBeUndefined(); // 旧 token 吊销
    await expect(connectWithRetry(first.pipeName, 800)).rejects.toThrow(); // 旧管道已关
    registry.disposeAll();
  });

  it('状态更新分支保留 aborted 控制器重建（F6：mirror 幂等分支——abort 不毒化会话余下生命周期）', () => {
    const warn = vi.fn();
    const registry = createAgyBridgeRegistry({ warn });
    const base = {
      sessionId: 'session-5',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const record = registry.getSession('session-5')!;
    const stop = new Error('stop');
    stop.name = 'AbortError';
    record.abortController.abort(stop); // 模拟用户停止且无在途 turn（无 revoke 路径）
    const after = registry.openSession({ ...base, face: BIGGER_FACE() }); // 状态更新（面变更）+ aborted
    expect(after).toEqual(first); // 同管道/token
    expect(record.abortController.signal.aborted).toBe(false); // 控制器已重建（状态更新分支同享）
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('重建 abort 控制器'));
    registry.disposeAll();
  });

  it('pipeWriter owner 守卫（F7）：后到连接覆盖写缝——被覆盖旧连 close 不清后继（换面推送仍达后继）', async () => {
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-6',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const older = await connectWithRetry(first.pipeName);
    older.send({ op: 'hello', token: first.token });
    await older.waitFor((f) => f.op === 'welcome' && f.ok === true);
    const newer = await connectWithRetry(first.pipeName);
    newer.send({ op: 'hello', token: first.token });
    await newer.waitFor((f) => f.op === 'welcome' && f.ok === true); // 后到 hello 覆盖写缝（owner = newer）
    // CR-09-26-…-6 确定性重构（替 150ms intent-sleep）：让**服务端** destroy 旧连（hello 坏
    // token → welcome ok:false + socket.destroy）——同进程内 server 侧 'close' 处理器（含
    // owner 守卫判定）先于本端 close 观察兑现；await older.closed 即守卫已跑过的因果锚。
    // 守卫缺失形态：非 owner 的 close 无条件清写缝 → 下推不达 newer → waitFor 超时红。
    older.send({ op: 'hello', token: 'stale-token-former-owner' });
    await older.waitFor((f) => f.op === 'welcome' && f.ok === false);
    await older.closed;
    registry.openSession({ ...base, face: BIGGER_FACE() });
    const frame = await newer.waitFor((f) => f.op === 'face_update');
    expect(frame.face).toEqual(BIGGER_FACE());
    newer.close();
    registry.disposeAll();
  });

  it('mcpServer 断连 → 写缝清除；无写缝时面/权限变更 → 仅更新 record（跳过推送不炸）', async () => {
    const registry = createAgyBridgeRegistry();
    const base = {
      sessionId: 'session-7',
      projectDir: 'C:/proj-a',
      permissionMode: 'suggest' as const,
      face: FACE,
    };
    const first = registry.openSession(base);
    const client = await connectWithRetry(first.pipeName);
    client.send({ op: 'hello', token: first.token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    const record = registry.getSession('session-7')!;
    expect(record.pipeWriter).toBeDefined();
    client.close(); // mcpServer 已死形态（写缝经 close 监听清除——写失败 warn 机制在 send
    // 缝共享，由既有 CR-09-25-…-8 用例钉死；close 清写缝使亡管道面推送结构性跳过）。
    await vi.waitFor(
      () => {
        expect(record.pipeWriter).toBeUndefined();
      },
      { timeout: 10_000 },
    );
    // 无写缝 → 状态更新照常：返回既有管道/token、record 反映新态、不推不炸
    //（respawn 冷启动面由 prepareHome 写入，闸层 gate 兜底——降级继续）。
    const after = registry.openSession({ ...base, face: BIGGER_FACE(), permissionMode: 'auto' });
    expect(after).toEqual(first);
    expect(record.permissionMode).toBe('auto');
    expect(record.faceNames.has('wiki_search')).toBe(true);
    registry.disposeAll();
  });
});

describe('agyBridge：桥会话 idle 回收（CR-7）', () => {
  it('超过 TTL 无帧活动 → 关管道 + 出表；帧活动刷新存活；无会话清扫器停摆', async () => {
    const timers: Array<{ fn: () => void; cleared: boolean; clear(): void }> = [];
    let nowValue = 1_000_000;
    const registry = createAgyBridgeRegistry({
      idleTtlMs: 1_000,
      sweepIntervalMs: 100,
      now: () => nowValue,
      setTimer: (fn, _ms) => {
        const timer = {
          fn,
          cleared: false,
          clear() {
            this.cleared = true;
          },
        };
        timers.push(timer);
        return timer;
      },
    });
    const opened = registry.openSession({
      sessionId: 'session-idle',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    expect(timers).toHaveLength(1); // openSession 武装清扫器

    // T+900 present_result 帧（活动）→ T+1000 清扫（自 T+900 起 100ms ≤ TTL）→ 存活。
    nowValue += 900;
    registry.recordPresentResult('session-idle', true, '活动中');
    nowValue += 100;
    timers[0]!.fn();
    expect(registry.getSession('session-idle')).toBeDefined();

    // 清扫后重武装（会话仍在）；T+2000（自 T+900 帧 activity 起 1100ms > TTL）→ 回收。
    expect(timers).toHaveLength(2);
    nowValue += 1_000;
    timers[1]!.fn();
    expect(registry.getSession('session-idle')).toBeUndefined();
    expect(registry.getByToken(opened.token)).toBeUndefined();
    await expect(connectWithRetry(opened.pipeName, 800)).rejects.toThrow(); // 管道已关

    // 无会话 → 清扫器停摆（不再重武装）。
    expect(timers).toHaveLength(2);
    registry.disposeAll();
  });

  it('hello/call 帧也刷新活动（管道交互即活跃）', async () => {
    handleToolExecuteMock.mockResolvedValue({ title: '写章', output: 'ok' });
    const timers: Array<{ fn: () => void; cleared: boolean; clear(): void }> = [];
    let nowValue = 1_000_000;
    const registry = createAgyBridgeRegistry({
      idleTtlMs: 1_000,
      sweepIntervalMs: 100,
      now: () => nowValue,
      setTimer: (fn, _ms) => {
        const timer = {
          fn,
          cleared: false,
          clear() {
            this.cleared = true;
          },
        };
        timers.push(timer);
        return timer;
      },
    });
    const { pipeName, token } = registry.openSession({
      sessionId: 'session-frames',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    const client = await connectWithRetry(pipeName);
    nowValue += 900;
    client.send({ op: 'hello', token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    nowValue += 900; // 自 hello 起 900ms < TTL
    client.send({ op: 'call', id: 1, toolId: 'write_chapter', arguments: {} });
    await client.waitFor((f) => f.op === 'result' && f.id === 1);
    nowValue += 900; // 自 call 起 900ms < TTL
    timers[0]!.fn();
    expect(registry.getSession('session-frames')).toBeDefined(); // 帧活动链保活
    client.close();
    registry.disposeAll();
  });

  it('F-501 在途豁免（W1 风险③修 A）：call 在途（如 ask_author 挂起）→ 超 TTL 清扫跳过；执行完毕恢复 TTL 判定', async () => {
    // executeCall 替身：挂起直到测试放行（模拟 ask_author 等作者提交——在途期零帧活动）。
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timers: Array<{ fn: () => void; cleared: boolean; clear(): void }> = [];
    let nowValue = 1_000_000;
    const registry = createAgyBridgeRegistry({
      idleTtlMs: 1_000,
      sweepIntervalMs: 100,
      now: () => nowValue,
      setTimer: (fn, _ms) => {
        const timer = {
          fn,
          cleared: false,
          clear() {
            this.cleared = true;
          },
        };
        timers.push(timer);
        return timer;
      },
      executeCall: async () => {
        await gate;
        return { ok: true, output: '作者已作答' };
      },
    });
    const { pipeName, token } = registry.openSession({
      sessionId: 'session-inflight',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    const client = await connectWithRetry(pipeName);
    client.send({ op: 'hello', token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    client.send({ op: 'call', id: 1, toolId: 'ask_author', arguments: { question: '方向?' } });
    // 正等待：帧处理 + executeCall 真正起飞（in-flight 计数 = 1）后才打清扫——负断言
    // 需要结构前置到位（testing-discipline：先等必然伴随状态再断 absence）。
    await vi.waitFor(
      () => {
        const record = registry.getSession('session-inflight');
        expect(record?.inFlightCalls ?? 0).toBe(1);
      },
      { timeout: 5_000 },
    );
    // 在途（executeCall 未返回）：T+5000 >> TTL → 清扫必须跳过在途记录（不关管道不出表）。
    nowValue += 5_000;
    timers[0]!.fn();
    expect(registry.getSession('session-inflight')).toBeDefined();

    // 放行执行 → result 帧回程 → 计数归零 → 再超 TTL 清扫恢复回收。
    release?.();
    await client.waitFor((f) => f.op === 'result' && f.id === 1 && f.ok === true);
    nowValue += 5_000;
    timers[1]!.fn();
    expect(registry.getSession('session-inflight')).toBeUndefined();
    client.close();
    registry.disposeAll();
  });

  it('CR-09-25-…-1 在途豁免 dead-man 硬顶：在途超上限 → 清扫照常回收（计数泄漏不永久免扫）；硬顶内仍豁免', async () => {
    // executeCall 永挂起（泄漏形态——计数永不归零）。
    const timers: Array<{ fn: () => void; cleared: boolean; clear(): void }> = [];
    let nowValue = 1_000_000;
    const registry = createAgyBridgeRegistry({
      idleTtlMs: 1_000,
      sweepIntervalMs: 100,
      now: () => nowValue,
      setTimer: (fn, _ms) => {
        const timer = {
          fn,
          cleared: false,
          clear() {
            this.cleared = true;
          },
        };
        timers.push(timer);
        return timer;
      },
      executeCall: ((): Promise<never> =>
        new Promise(() => {})) as unknown as typeof executeBridgeToolCall,
    });
    const { pipeName, token } = registry.openSession({
      sessionId: 'session-deadman',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    const client = await connectWithRetry(pipeName);
    client.send({ op: 'hello', token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    const callSentAt = nowValue;
    client.send({ op: 'call', id: 1, toolId: 'ask_author', arguments: { question: '方向?' } });
    await vi.waitFor(
      () => {
        const record = registry.getSession('session-deadman');
        expect(record?.inFlightCalls ?? 0).toBe(1);
      },
      { timeout: 5_000 },
    );
    // 起始时戳随 0→1 跳变落（registry 注入时钟同源——硬顶判据可测）。
    expect(registry.getSession('session-deadman')?.inFlightSinceMs).toBe(callSentAt);

    // 硬顶内（在途远超 idle TTL 但未到 dead-man）→ 豁免照旧。
    nowValue += BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS / 2;
    timers[0]!.fn();
    expect(registry.getSession('session-deadman')).toBeDefined();

    // 超硬顶 → 清扫照常回收（出表 + 管道关闭；revoke 的 abort 信号贯通解挂挂起 promise——
    // 本测试替身不消费信号，但语义由 agyBridge abort 联动测试另钉）。
    expect(timers.length).toBeGreaterThanOrEqual(2); // 首次清扫后重武装
    nowValue += BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS / 2 + 1_000;
    timers[timers.length - 1]!.fn();
    expect(registry.getSession('session-deadman')).toBeUndefined();
    expect(registry.getByToken(token)).toBeUndefined();
    client.close();
    registry.disposeAll();
  });
});

describe('agyBridge：执行路径 reject 兜底（CR-8）', () => {
  it('executeCall reject → 错误 result 帧（agy 不挂）+ 不成未处理拒绝', async () => {
    const registry = createAgyBridgeRegistry({
      executeCall: async () => {
        throw new Error('dispatch boom');
      },
    });
    const { pipeName, token } = registry.openSession({
      sessionId: 'session-cr',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    const client = await connectWithRetry(pipeName);
    client.send({ op: 'hello', token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    client.send({ op: 'call', id: 9, toolId: 'write_chapter', arguments: {} });
    const frame = await client.waitFor((f) => f.op === 'result' && f.id === 9);
    expect(frame).toMatchObject({ op: 'result', id: 9, ok: false, error: 'dispatch boom' });
    client.close();
    registry.disposeAll();
  });

  it('CR-09-25-…-8：结果帧写亡管道 → 显式 warn（turn 边界竞态答案丢失不再静默）', async () => {
    // 布景：ask_author 类挂起件（executeCall 挂起等放行）→ 结果帧产出前管道亡（模拟
    // 超时杀 agy 后作者瞬间提交）→ 写失败必须落 warn，不吞。
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const registry = createAgyBridgeRegistry({
      executeCall: async () => {
        await gate;
        return { ok: true, output: '作者已作答' };
      },
    });
    const { pipeName, token } = registry.openSession({
      sessionId: 'session-deadpipe',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    const client = await connectWithRetry(pipeName);
    client.send({ op: 'hello', token });
    await client.waitFor((f) => f.op === 'welcome' && f.ok === true);
    client.send({ op: 'call', id: 1, toolId: 'ask_author', arguments: { question: '方向?' } });
    await vi.waitFor(
      () => {
        expect(registry.getSession('session-deadpipe')?.inFlightCalls ?? 0).toBe(1);
      },
      { timeout: 5_000 },
    );
    client.close(); // 管道亡（agy 进程被杀的对拍形态）
    release?.(); // 作者提交 → 结果帧写向亡管道
    await vi.waitFor(
      () => {
        expect(
          loggerWarn.mock.calls.some(([, msg]) => String(msg).includes('管道帧写入失败')),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );
    registry.disposeAll();
  });
});

// ── 装配 wiring（漏装配红线）──

describe('agyBridge：installShellAgyBridgeCore wiring（model-protocols 内核装配钉死）', () => {
  it('install 后 model-protocols 探针非空 + writeHomePayload 走通真实四件套路径', async () => {
    expect(__getAgyBridgeCoreForTest()).toBeUndefined(); // 前置：未装配
    const realHome = tempDir('agy-bridge-wiring-real-');
    buildRealHomeFixture(realHome);
    const homeRoot = tempDir('agy-bridge-wiring-root-');
    const registry = installShellAgyBridgeCore({
      homeRoot,
      realHome,
      mcpServerPath: '/assets/mcpServer.mjs',
      execPath: '/electron/exe',
    });

    const core = __getAgyBridgeCoreForTest();
    expect(core).toBeDefined();
    expect(core!.homeRoot).toBe(homeRoot);
    // 09-19 白名单 W2：装配处填 renderAgentMarkdown(CLOSURE_BRIDGE_AGENT)（内容单源 =
    // 协议层 agents.ts，shell 零内容编写）。
    expect(core!.bridgeAgentMarkdown).toBe(renderAgentMarkdown(CLOSURE_BRIDGE_AGENT));
    // 内核 writeHomePayload → shell prepareBridgeHome 真实现（漏装配 = 生产全量降级而无红的对偶：装配了但没接到实现也在此红）。
    const homeDir = path.join(homeRoot, 'session-w');
    await core!.writeHomePayload({
      homeDir,
      sessionId: 'session-w',
      serverName: BRIDGE_MCP_SERVER_NAME,
      pipeName: 'p-w',
      token: 't-w',
      tools: FACE,
      agentMarkdown: core!.bridgeAgentMarkdown,
    });
    const mcpConfig = JSON.parse(
      readFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(mcpConfig.mcpServers)).toEqual([BRIDGE_MCP_SERVER_NAME]);
    expect(JSON.parse(readFileSync(path.join(homeDir, 'marker.json'), 'utf8'))).toMatchObject({
      sessionId: 'session-w',
    });
    // 桥 agent 文件落盘且内容 = 生成器输出（spawn --agent 激活值的假宿落盘面——W2 主链）。
    expect(readFileSync(bridgeAgentFilePath(homeDir), 'utf8')).toBe(
      renderAgentMarkdown(CLOSURE_BRIDGE_AGENT),
    );
    // openBridgeSession → 注册表。
    const opened = await core!.openBridgeSession({
      sessionId: 'session-o',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    expect(registry.getSession('session-o')?.token).toBe(opened.token);
    registry.disposeAll();
  });

  it('Linux installShellAgyBridgeCore 启动时非致命清扫陈旧 UDS .sock 且保留无关文件', async () => {
    if (process.platform !== 'linux') return;
    const realHome = tempDir('agy-uds-real-');
    buildRealHomeFixture(realHome);
    const homeRoot = tempDir('agy-uds-root-');
    const runtimeDir = tempDir('cl-uds-');
    const sockDir = path.join(runtimeDir, 'closure');
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const staleSock = path.join(sockDir, 'b-0123456789ab.sock');
    const keepFile = path.join(sockDir, 'keep.txt');
    writeFileSync(keepFile, 'keep');
    const staleServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      staleServer.once('error', reject);
      staleServer.listen(staleSock, resolve);
    });
    const prevXdg = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = runtimeDir;
    let registry: ReturnType<typeof installShellAgyBridgeCore> | undefined;
    try {
      registry = installShellAgyBridgeCore({
        homeRoot,
        realHome,
        mcpServerPath: '/assets/mcpServer.mjs',
        execPath: '/electron/exe',
      });
      expect(existsSync(staleSock)).toBe(false);
      expect(existsSync(keepFile)).toBe(true);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = prevXdg;
      registry?.disposeAll();
      staleServer.close();
    }
  });
});

// 静态资产在位守卫（构建期拷贝的源文件——丢资产 = prod spawn 哑火）。
describe('agyBridge：mcpServer.mjs 资产在位', () => {
  it('resources/agy-bridge/mcpServer.mjs 存在且含协议关键锚点', () => {
    const assetPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'resources',
      'agy-bridge',
      'mcpServer.mjs',
    );
    expect(existsSync(assetPath)).toBe(true);
    const source = readFileSync(assetPath, 'utf8');
    expect(source).toContain('server/discover');
    expect(source).toContain('-32601');
    expect(source).toContain('protocolVersion');
    expect(source).toContain('present_result');
    expect(source).toContain('CLOSURE_BRIDGE_TOOLS_JSON');
    expect(source).toContain('novel-writing');
    // G5 W2 动态面锚点：listChanged 声明 + face_update 下行帧 + 出站通知。
    expect(source).toContain('listChanged: true');
    expect(source).toContain("op === 'face_update'");
    expect(source).toContain('notifications/tools/list_changed');
  });
});

// ── 09-20 F17 W1/W3：本地工具分派（design §1.2/§1.3）+ abort 联动（design §4-1）──

/**
 * 在 agent 库 registry 注册 stub 本地件（defineTool 直建形态）。桥分派只透传 params——
 * zod schema 不解析，stub 面只需形态满足 ToolDefinition（zod 非 shell 直接依赖，cast 补）。
 * afterEach 经 registry.__clearForTest() 清（agent 模块级单例不跨 describe 泄漏）。
 */
function registerStubLocalTool(
  id: string,
  execute: (
    params: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<{
    title: string;
    output: string;
    metadata?: Record<string, unknown>;
    effectEvidence?: ToolEffectEvidence;
  }>,
): void {
  registry.register({
    id,
    description: `stub ${id}`,
    parameters: {} as never,
    execute: execute as unknown as Parameters<typeof registry.register>[0]['execute'],
  });
}

describe('agyBridge：本地工具分派（三闸后 registry 本地件 → 进程内 ToolContext 执行）', () => {
  afterEach(() => {
    registry.__clearForTest();
  });

  it('本地命中：ctx 九字段同源基准（loop.ts:497-507 + F-501 提问通道）+ 结果/metadata 透传 + 不经 shell 通道', async () => {
    const seen: Array<{ params: Record<string, unknown>; ctx: ToolContext }> = [];
    registerStubLocalTool('stub_local_probe', async (params, ctx) => {
      seen.push({ params: params as Record<string, unknown>, ctx });
      return { title: '探测', output: '本地件完成', metadata: { k: 1 } };
    });
    const questionChannelStub = { register: vi.fn() };
    const runtimeStub = {
      runChapterChain: vi.fn(),
      questionChannel: questionChannelStub,
    } as unknown as SkillExecutorRef;
    const chainSender = vi.fn();
    const childSender = vi.fn();
    const face = [
      ...FACE,
      { name: 'stub_local_probe', description: 'stub', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'auto',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      agentRuntime: () => runtimeStub,
      emitChainEvent: chainSender,
      emitChildEvent: childSender,
      lastActivityAt: 0,
    });
    const result = await executeBridgeToolCall(record, 'stub_local_probe', { a: 1 });
    expect(result).toMatchObject({ ok: true, output: '本地件完成', metadata: { k: 1 } });
    expect(handleToolExecuteMock).not.toHaveBeenCalled(); // 不经 shell 统一通道
    // ctx 九字段（design §1.3 + F-501）：sessionId = leader 会话键位；projectPath = 假宿外的项目根；
    // abort = 记录信号（UI 停止联动面）；skillExecutor = deps.agentRuntime()；questionChannel =
    // skillExecutor 窄面透传（ask_author 挂起回路——runtime 未带时缺省，见下）；spawnDepth = 0
    //（桥 = leader 层）；emitChainEvent/emitChildEvent = 记录上的发送器；emitConfirmation 缺席。
    expect(seen).toHaveLength(1);
    expect(seen[0]!.params).toEqual({ a: 1 });
    const ctx = seen[0]!.ctx;
    expect(ctx.sessionId).toBe(record.sessionId);
    expect(ctx.projectPath).toBe(record.projectDir);
    expect(ctx.abort).toBe(record.abortController.signal);
    expect(ctx.skillExecutor).toBe(runtimeStub);
    expect(ctx.questionChannel).toBe(questionChannelStub);
    expect(ctx.spawnDepth).toBe(0);
    expect(ctx.emitChainEvent).toBe(chainSender);
    expect(ctx.emitChildEvent).toBe(childSender);
    expect(ctx.emitConfirmation).toBeUndefined();
    // idle 续活（design §4-2）：本地工具执行起止各 touch（此处至少起步 touch 可观测）。
    expect(record.lastActivityAt).toBeGreaterThan(0);

    // runtime 无 questionChannel（stub 未接线/旧形态）→ ctx 缺省该键（工具 graceful 降级面）。
    const bareRuntime = { runChapterChain: vi.fn() } as unknown as SkillExecutorRef;
    const bareRecord = makeRecord({
      permissionMode: 'auto',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      agentRuntime: () => bareRuntime,
    });
    await executeBridgeToolCall(bareRecord, 'stub_local_probe', {});
    expect(seen[1]!.ctx.questionChannel).toBeUndefined();
  });

  it('activeSkill 会话级态（F-501 扩）：metadata.activeSkill → 收窄面 + kind/permission；activeSkillEnd → 三键清空；闸1b 收窄与豁免对等', async () => {
    let metadata: Record<string, unknown> | undefined;
    registerStubLocalTool('stub_skill_loader', async () => ({
      title: 'skill',
      output: 'loaded',
      ...(metadata !== undefined ? { metadata } : {}),
    }));
    const face = [
      ...FACE,
      { name: 'stub_skill_loader', description: 'stub', inputSchema: { type: 'object' } },
      { name: 'query_story', description: '查询', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'auto',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    // 垃圾形态（非对象 / allowedTools 非数组）→ 零写入。
    metadata = { activeSkill: 'garbage' };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillAllowedTools).toBeUndefined();
    metadata = { activeSkill: { name: 's', allowedTools: 'not-array', permission: 'auto' } };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillAllowedTools).toBeUndefined();
    // 正常形态 → 写入（allowedTools + kind + permission 归一）+ 闸1b 收窄（同源 loop.ts:529-534）。
    metadata = {
      activeSkill: {
        name: 's',
        allowedTools: ['query_story'],
        permission: 'suggest',
        kind: 'methodology',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillAllowedTools).toEqual(['query_story']);
    expect(record.activeSkillKind).toBe('methodology');
    expect(record.activeSkillPermission).toBe('suggest');
    // 面外于 allowedTools 的调用（write_chapter 在会话面内、classify=read 档位闸本放行）→
    // activeSkill 收窄拒（CR-09-25-…-10 护栏②起为人话文案：点名白名单 + 出路，不再回
    // toolPolicy 英文原文）。
    const rejected = await executeBridgeToolCall(record, 'write_chapter', {});
    expect(rejected).toMatchObject({ ok: false, gate: 'policy' });
    if (!rejected.ok) expect(rejected.error).toContain('白名单');
    // D12 豁免对等（F-501）：methodology 活跃期 ask_author 虽不在 allowedTools，闸1b 放行
    // （METHODOLOGY_ALWAYS_ALLOWED——缺 kind 时同调用被拒 = 回路激活即死锁的反面对照已由
    // 上行收窄拒覆盖）。
    registerStubLocalTool('ask_author', async () => ({ title: 'ask_author', output: '挂起等待' }));
    const exemptFace = [
      ...face,
      { name: 'ask_author', description: '提问', inputSchema: { type: 'object' } },
    ];
    record.face = exemptFace;
    record.faceNames = new Set(exemptFace.map((t) => t.name));
    const allowed = await executeBridgeToolCall(record, 'ask_author', {});
    expect(allowed).toMatchObject({ ok: true, output: '挂起等待' });
    // end_methodology 出口（activeSkillEnd 独立布尔）→ 三键清空（收窄解除——同桥会话内
    // 不滞留；标记非 activeSkill 形态不复活）。
    metadata = { activeSkillEnd: true };
    registerStubLocalTool('end_methodology', async () => ({
      title: 'end_methodology',
      output: '结束',
      metadata,
    }));
    const endFace = [
      ...exemptFace,
      { name: 'end_methodology', description: '出口', inputSchema: { type: 'object' } },
    ];
    record.face = endFace;
    record.faceNames = new Set(endFace.map((t) => t.name));
    await executeBridgeToolCall(record, 'end_methodology', {});
    expect(record.activeSkillAllowedTools).toBeUndefined();
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillPermission).toBeUndefined();
    // 清空后白名单外调用恢复放行（收窄解除可观测）——write_chapter 无本地 stub → 落
    // shell 统一通道（mock）。
    handleToolExecuteMock.mockResolvedValueOnce({ title: '写章', output: 'ok' });
    const afterEnd = await executeBridgeToolCall(record, 'write_chapter', {});
    expect(afterEnd).toMatchObject({ ok: true });
  });

  it('P0-3b/P0-3a 对齐：activeSkillEnd 无条件解除非 methodology 受限 skill（同批 activeSkill 不复活），且回合末清理只清非 methodology', async () => {
    let metadata: Record<string, unknown> | undefined;
    registerStubLocalTool('stub_skill_loader', async () => ({
      title: 'skill',
      output: 'loaded',
      ...(metadata !== undefined ? { metadata } : {}),
    }));
    registerStubLocalTool('end_methodology', async () => ({
      title: 'end_methodology',
      output: '结束',
      metadata: { activeSkillEnd: true },
    }));
    const face = [
      ...FACE,
      { name: 'stub_skill_loader', description: 'stub', inputSchema: { type: 'object' } },
      { name: 'end_methodology', description: '出口', inputSchema: { type: 'object' } },
    ];
    // 非 methodology 受限 skill（如 search-boost-fast / 自定义 readonly skill）激活 → 收窄在位。
    metadata = {
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher', 'stub_skill_loader'],
        permission: 'readonly',
      },
    };
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillAllowedTools).toEqual(['dispatch_researcher', 'stub_skill_loader']);
    expect(record.activeSkillPermission).toBe('readonly');
    const blockedBeforeEnd = await executeBridgeToolCall(record, 'write_chapter', {});
    expect(blockedBeforeEnd).toMatchObject({ ok: false, gate: 'policy' });

    // 同批同时携带 activeSkillEnd + activeSkill → activeSkillEnd 优先，直接解除非 methodology 收窄且不复活 other。
    metadata = {
      activeSkillEnd: true,
      activeSkill: { name: 'other', allowedTools: ['write_chapter'], permission: 'auto' },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillAllowedTools).toBeUndefined();
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillPermission).toBeUndefined();
    expect(record.activeSkillProduces).toBeUndefined();
    handleToolExecuteMock.mockResolvedValueOnce({ title: '写章', output: 'ok' });
    expect(await executeBridgeToolCall(record, 'write_chapter', {})).toMatchObject({ ok: true });

    // 显式调用 end_methodology 同样解除非 methodology skill 收窄（即使不在 allowedTools 内仍由 ACTIVE_SKILL_SYSTEM_TOOLS 放行）。
    metadata = {
      activeSkill: {
        name: 'craft-skill',
        allowedTools: ['stub_skill_loader'],
        permission: 'readonly',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillAllowedTools).toEqual(['stub_skill_loader']);
    const endRes = await executeBridgeToolCall(record, 'end_methodology', {});
    expect(endRes).toMatchObject({ ok: true });
    expect(record.activeSkillAllowedTools).toBeUndefined();
    expect(record.activeSkillPermission).toBeUndefined();

    // P0-3a 回合末清理：clearBridgeNonMethodologyActiveSkill 清非 methodology，保留 methodology。
    metadata = {
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher'],
        permission: 'readonly',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(clearBridgeNonMethodologyActiveSkill(record)).toBe(true);
    expect(record.activeSkillAllowedTools).toBeUndefined();
    expect(record.activeSkillPermission).toBeUndefined();

    metadata = {
      activeSkill: {
        name: 'm',
        allowedTools: ['query_story'],
        kind: 'methodology',
        produces: 'scene-design',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(clearBridgeNonMethodologyActiveSkill(record)).toBe(false);
    expect(record.activeSkillKind).toBe('methodology');
    expect(record.activeSkillAllowedTools).toEqual(['query_story']);
    await executeBridgeToolCall(record, 'end_methodology', {});
    expect(record.activeSkillAllowedTools).toBeUndefined();
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillProduces).toBeUndefined();
  });

  it('CR-09-25-…-2 写侧归一对齐（readActiveSkillMetadata 单源）：变体 kind 不采信 / 非法 permission 清零 / 缺键清旧值不滞留', async () => {
    let metadata: Record<string, unknown> | undefined;
    registerStubLocalTool('stub_skill_loader', async () => ({
      title: 'skill',
      output: 'loaded',
      ...(metadata !== undefined ? { metadata } : {}),
    }));
    const face = [
      ...FACE,
      { name: 'stub_skill_loader', description: 'stub', inputSchema: { type: 'object' } },
      { name: 'query_story', description: '查询', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'auto',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    // 白名单含 loader 自身 id——收窄期的再装载调用才过得闸1b（mirror CR-6-mirror 用例注释）。
    const whitelisted = ['query_story', 'stub_skill_loader'];
    // 大小写变体 kind：不采信（undefined）——D12 豁免判定不借道变体（loop.ts 归一口径同源）。
    metadata = {
      activeSkill: {
        name: 's',
        allowedTools: whitelisted,
        permission: 'suggest',
        kind: 'Methodology',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillAllowedTools).toEqual(whitelisted);
    expect(record.activeSkillPermission).toBe('suggest');
    // 非法 permission 枚举：清零（不保留旧 suggest，同 loop 无条件整组赋值）。
    metadata = { activeSkill: { name: 's', allowedTools: whitelisted, permission: 'bogus' } };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillPermission).toBeUndefined();
    // 新结果缺 kind/permission 键：旧值清零（不滞留分叉）——与 loop.ts mid-run 消费同语义。
    metadata = { activeSkill: { name: 's', allowedTools: whitelisted } };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillAllowedTools).toEqual(whitelisted);
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillPermission).toBeUndefined();
  });

  it('CR-09-25-…-10 护栏①（v0.5.0 更新）：结构化只读提问 ask_author 在普通讨论态与 methodology 态均放行', async () => {
    registerStubLocalTool('ask_author', async () => ({
      title: 'ask_author',
      output: '提问已送达',
    }));
    const face = [
      ...FACE,
      { name: 'ask_author', description: '提问', inputSchema: { type: 'object' } },
    ];
    // 普通 discussion 态（无活跃 methodology）同样允许结构化向作者提问。
    const record = makeRecord({
      permissionMode: 'discussion',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const ordinaryAllowed = await executeBridgeToolCall(record, 'ask_author', {
      question: '还在问?',
    });
    expect(ordinaryAllowed).toMatchObject({ ok: true, output: '提问已送达' });
    // methodology 收窄期经 ACTIVE_SKILL_SYSTEM_TOOLS / METHODOLOGY_ALWAYS_ALLOWED 照常放行。
    record.activeSkillKind = 'methodology';
    record.activeSkillAllowedTools = ['query_story'];
    const methodologyAllowed = await executeBridgeToolCall(record, 'ask_author', {});
    expect(methodologyAllowed).toMatchObject({ ok: true, output: '提问已送达' });
  });

  it('CR-09-25-…-10 护栏②：收窄期白名单外工具 → 人话拒绝文案 + skill-narrow-denied 桥 notice；档位型拒绝不发 notice', async () => {
    const noticeSender = vi.fn();
    const face = [
      ...FACE,
      { name: 'query_story', description: '查询', inputSchema: { type: 'object' } },
    ];
    // 收窄型：allowedTools 在位 + 被拒工具不在其内 → 人话文案（白名单列举 + end 出路）+ notice。
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillAllowedTools: ['query_story'],
      activeSkillKind: 'skill',
      emitNotice: noticeSender,
    });
    const rejected = await executeBridgeToolCall(record, 'write_chapter', {});
    expect(rejected).toMatchObject({ ok: false, gate: 'policy' });
    if (!rejected.ok) {
      expect(rejected.error).toContain('白名单');
      expect(rejected.error).toContain('query_story');
      expect(rejected.error).toContain('end_methodology');
    }
    expect(noticeSender).toHaveBeenCalledTimes(1);
    expect(noticeSender).toHaveBeenCalledWith({
      notice: 'skill-narrow-denied',
      toolName: 'write_chapter',
    });
    // 档位型对照：白名单内、非 execution 档、write 类（memory_update——write_chapter 是 read 类
    // 不受档位拦）→ 走原档位文案，不发收窄 notice（归因不混淆）。
    const modeNoticeSender = vi.fn();
    const modeFace = [
      ...FACE,
      { name: 'memory_update', description: '更新记忆。', inputSchema: { type: 'object' } },
    ];
    const readonlyRecord = makeRecord({
      permissionMode: 'discussion',
      face: modeFace,
      faceNames: new Set(modeFace.map((t) => t.name)),
      activeSkillAllowedTools: ['memory_update'],
      emitNotice: modeNoticeSender,
    });
    const modeRejected = await executeBridgeToolCall(readonlyRecord, 'memory_update', {});
    expect(modeRejected).toMatchObject({ ok: false, gate: 'policy' });
    if (!modeRejected.ok)
      expect(modeRejected.error).toContain('requires an authorized execution scope');
    expect(modeNoticeSender).not.toHaveBeenCalled();
  });

  it('CR-09-25-…-4 快照源集成（真 ask_author + 真通道）：methodology 快照 → 闸1b 豁免放行 → 挂起登记键位 = 桥会话 sessionId', async () => {
    // 主场景联合覆盖（CR-09-25-…-4）：turn 入口快照（mirror attachBridgeRecordEventSenders
    // 写入的 record 三键）→ executeBridgeToolCall 接受 ask_author（allowedTools 收窄期 D12
    // 豁免）→ 真通道按 record.sessionId 登记（R-2 键位对齐的机械面）。
    registerBuiltinTools();
    const channel = createQuestionChannel();
    const face = [
      ...FACE,
      { name: 'ask_author', description: '提问', inputSchema: { type: 'object' } },
      { name: 'end_methodology', description: '出口', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'suggest',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillAllowedTools: ['info_release_map_update'],
      activeSkillKind: 'methodology',
      activeSkillPermission: 'suggest',
      agentRuntime: () => ({ questionChannel: channel }) as unknown as SkillExecutorRef,
    });
    const pending = executeBridgeToolCall(record, 'ask_author', {
      question: '信息差从哪开始？',
      candidates: [{ headline: '开局即揭' }, { headline: '延后三章' }],
    });
    // 正等待：通道真登记（挂起 promise 在场）后才提交答案——先等必然伴随状态再断（纪律）。
    await vi.waitFor(
      () => {
        expect(channel.hasPending(record.sessionId)).toBe(true);
      },
      { timeout: 5_000 },
    );
    const [registeredQuestion] = channel.listPending(record.sessionId);
    expect(registeredQuestion?.question).toBe('信息差从哪开始？');
    expect(registeredQuestion?.candidates).toHaveLength(2);
    channel.resolve(record.sessionId, registeredQuestion!.questionId, {
      kind: 'candidate',
      index: 1,
      text: '延后三章',
    });
    const result = await pending;
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.output).toContain('作者选择了候选 2');
      expect(result.output).toContain('延后三章');
      expect(result.metadata?.authorAnswer).toMatchObject({
        kind: 'candidate',
        index: 1,
        text: '延后三章',
      });
    }
  });

  it('CR-09-25-…-4 真 ask_author abort 态：桥会话中止信号贯通 → promise 以 aborted 解挂（不悬挂）', async () => {
    registerBuiltinTools();
    const channel = createQuestionChannel();
    const face = [
      ...FACE,
      { name: 'ask_author', description: '提问', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'suggest',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      agentRuntime: () => ({ questionChannel: channel }) as unknown as SkillExecutorRef,
    });
    const pending = executeBridgeToolCall(record, 'ask_author', { question: '节奏快慢？' });
    await vi.waitFor(
      () => {
        expect(channel.hasPending(record.sessionId)).toBe(true);
      },
      { timeout: 5_000 },
    );
    const stop = new Error('stop');
    stop.name = 'AbortError';
    record.abortController.abort(stop);
    const result = await pending; // 必 settle（abort 联动——悬挂即本用例超时红）
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.output).toContain('已被作者停止');
      expect(result.metadata?.authorAnswer).toMatchObject({ kind: 'aborted' });
    }
    expect(channel.hasPending(record.sessionId)).toBe(false);
  });

  it('未命中（registry 无此本地件）→ 落回 handleToolExecute 现状（代理工具直达 shell handler）', async () => {
    // 注册面非空（别件在场）——证分派按 id 判，非「注册面空 → 全走 shell」假绿。
    registerStubLocalTool('stub_local_probe', async () => ({ title: 't', output: 'x' }));
    handleToolExecuteMock.mockResolvedValueOnce({ title: '写章', output: 'shell 完成' });
    const record = makeRecord({ permissionMode: 'auto' });
    const result = await executeBridgeToolCall(record, 'write_chapter', { chapter: 1 });
    expect(result).toMatchObject({ ok: true, output: 'shell 完成' });
    expect(handleToolExecuteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: 'write_chapter',
        params: { chapter: 1 },
        projectDir: record.projectDir,
        sessionId: record.sessionId,
        abort: record.abortController.signal,
      }),
    );
  });

  it('闸拒不变：本地件同受闸1b（readonly 档 write 类 → policy 拒，本地执行器与 shell 通道都不触达）', async () => {
    const execute = vi.fn(async () => ({ title: 't', output: 'x' }));
    registerStubLocalTool('memory_update', execute);
    const face = [
      ...FACE,
      { name: 'memory_update', description: 'stub', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'readonly',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const result = await executeBridgeToolCall(record, 'memory_update', {});
    expect(result).toMatchObject({ ok: false, gate: 'policy' });
    expect(execute).not.toHaveBeenCalled();
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('abort signal 贯通：本地件收到 record.abortController 信号，执行中 abort 可观测（CR-2 后预中止记录不再派发，贯通改在执行中验）', async () => {
    let seenAbort: AbortSignal | undefined;
    let releaseTool: (() => void) | undefined;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    registerStubLocalTool('stub_local_probe', async (_params, ctx) => {
      seenAbort = ctx.abort;
      releaseTool?.();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
      });
      return { title: 't', output: 'x' };
    });
    const face = [
      ...FACE,
      { name: 'stub_local_probe', description: 'stub', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'auto',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const pending = executeBridgeToolCall(record, 'stub_local_probe', {});
    await toolGate; // 工具已拿到 ctx（seenAbort 已置）后再 abort——验贯通不依赖预中止
    record.abortController.abort(new Error('stop'));
    await pending;
    expect(seenAbort).toBe(record.abortController.signal);
    expect(seenAbort?.aborted).toBe(true);
  });

  it('CR-2 pre-dispatch abort 门：会话中止后的 call 帧不再执行（本地件与 shell 通道都不触达，mirror loop.ts:511-525）', async () => {
    const execute = vi.fn(async () => ({ title: 't', output: 'x' }));
    registerStubLocalTool('stub_local_probe', execute);
    const record = makeRecord({ permissionMode: 'auto' });
    const reason = new Error('stop');
    reason.name = 'AbortError';
    record.abortController.abort(reason);
    const result = await executeBridgeToolCall(record, 'write_chapter', {});
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain('会话已被用户中止');
    expect(execute).not.toHaveBeenCalled();
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('本地件执行失败 → ok:false 错误结果（G4 顺带：catch 留痕不炸管道回程）', async () => {
    registerStubLocalTool('stub_local_probe', async () => {
      throw new Error('本地件炸了');
    });
    const face = [
      ...FACE,
      { name: 'stub_local_probe', description: 'stub', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'auto',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const result = await executeBridgeToolCall(record, 'stub_local_probe', {});
    expect(result).toMatchObject({ ok: false, error: '本地件炸了' });
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });
});

// ── R8 时序闸（AC9 桥面：先问后写——判定纯函数与 HTTP 车道同源 toolPolicy，计数/produces
// 态 = turn 入口快照 seed + ask_author/skill 结果同步）──
describe('agyBridge：R8 时序闸（methodology 零已答拦写类，先问后写）', () => {
  afterEach(() => {
    registry.__clearForTest();
  });

  function makeTimingFace(): BridgeToolFaceEntry[] {
    return [
      ...FACE,
      {
        name: 'info_release_map_update',
        description: '更新信息释放地图。',
        inputSchema: { type: 'object' },
      },
      { name: 'ask_author', description: '提问。', inputSchema: { type: 'object' } },
      { name: 'end_methodology', description: '出口。', inputSchema: { type: 'object' } },
      { name: 'stub_skill_loader', description: 'stub', inputSchema: { type: 'object' } },
    ];
  }

  it('AC9①：零已答 + methodology + info-release-design → info_release_map_update 拒（policy）+ 门消息两出路 + warn 留痕', async () => {
    const execute = vi.fn(async () => ({ title: 't', output: '不应执行' }));
    registerStubLocalTool('info_release_map_update', execute);
    const face = makeTimingFace();
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'info-release-design',
      answeredAskAuthorCount: 0,
    });
    const result = await executeBridgeToolCall(record, 'info_release_map_update', {});
    expect(result).toMatchObject({ ok: false, gate: 'policy' });
    if (!result.ok) {
      expect(result.error).toContain('方法论提问回路未开始');
      expect(result.error).toContain('ask_author');
      expect(result.error).toContain('end_methodology');
    }
    expect(execute).not.toHaveBeenCalled();
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
    // 闸拒绝留痕纪律（CR-3）：warn 落宿主日志，非「模型被拒、日志全零」。
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'info_release_map_update' }),
      expect.stringContaining('时序闸拒绝'),
    );
  });

  it('AC9②：ask_author candidate 结果执行后计数自增 → 同 produce 落盘件放行', async () => {
    registerStubLocalTool('info_release_map_update', async () => ({
      title: 't',
      output: '落盘完成',
    }));
    registerStubLocalTool('ask_author', async () => ({
      title: 'ask_author',
      output: '作者选择了候选 1：「开局即揭」',
      metadata: { authorAnswer: { kind: 'candidate', index: 0, text: '开局即揭' } },
    }));
    const face = makeTimingFace();
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'info-release-design',
    });
    const ask = await executeBridgeToolCall(record, 'ask_author', { question: '信息差从哪开始？' });
    expect(ask).toMatchObject({ ok: true });
    expect(record.answeredAskAuthorCount).toBe(1);
    const result = await executeBridgeToolCall(record, 'info_release_map_update', {});
    expect(result).toMatchObject({ ok: true, output: '落盘完成' });
  });

  it('AC9② 反面对照：aborted 答案不计数——零已答态保持，落盘件仍拒', async () => {
    registerStubLocalTool('info_release_map_update', async () => ({
      title: 't',
      output: '不应执行',
    }));
    registerStubLocalTool('ask_author', async () => ({
      title: 'ask_author',
      output: '本轮运行已被作者停止',
      metadata: { authorAnswer: { kind: 'aborted' } },
    }));
    const face = makeTimingFace();
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'info-release-design',
    });
    await executeBridgeToolCall(record, 'ask_author', { question: 'q' });
    // aborted 不自增：计数字段保持未写（undefined——从未 increment，非显式 0）。
    expect(record.answeredAskAuthorCount).toBeUndefined();
    const result = await executeBridgeToolCall(record, 'info_release_map_update', {});
    expect(result).toMatchObject({ ok: false, gate: 'policy' });
  });

  it('AC9③：end_methodology 后 kind 清除 → 闸开（同 produce 落盘件放行），produces/计数随 end 清零', async () => {
    registerStubLocalTool('info_release_map_update', async () => ({
      title: 't',
      output: 'end 后落盘',
    }));
    registerStubLocalTool('end_methodology', async () => ({
      title: 'end_methodology',
      output: '结束',
      metadata: { activeSkillEnd: true },
    }));
    const face = makeTimingFace();
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'info-release-design',
      answeredAskAuthorCount: 0,
    });
    const end = await executeBridgeToolCall(record, 'end_methodology', {});
    expect(end).toMatchObject({ ok: true });
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillProduces).toBeUndefined();
    expect(record.answeredAskAuthorCount).toBe(0);
    const result = await executeBridgeToolCall(record, 'info_release_map_update', {});
    expect(result).toMatchObject({ ok: true, output: 'end 后落盘' });
  });

  it('词表外自由值 produces → 闸不适用（先验非门禁）；词表大小写变体命中 → 照拦（CR-5 同款）', async () => {
    const execute = vi.fn(async () => ({ title: 't', output: '自由值落盘' }));
    registerStubLocalTool('info_release_map_update', execute);
    const face = makeTimingFace();
    const freeForm = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'my-custom-element',
    });
    const freeResult = await executeBridgeToolCall(freeForm, 'info_release_map_update', {});
    expect(freeResult).toMatchObject({ ok: true, output: '自由值落盘' });
    // 大小写变体：readActiveSkillMetadata 的 produces 归一只 trim 不改大小写——词表判定在闸内
    // 大小写不敏感命中（与 HTTP 车道同闸同判）。
    execute.mockClear();
    const variant = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'Info-Release-Design',
    });
    const variantResult = await executeBridgeToolCall(variant, 'info_release_map_update', {});
    expect(variantResult).toMatchObject({ ok: false, gate: 'policy' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('skill 重新装载（新轮）→ 已答计数归零再拦（计数域 = 当前轮，与 agent 侧反扫同域）', async () => {
    const metadata: Record<string, unknown> | undefined = {
      activeSkill: {
        name: 'information-gap-method',
        allowedTools: ['stub_skill_loader', 'info_release_map_update'],
        permission: 'execution',
        kind: 'methodology',
        produces: 'info-release-design',
      },
    };
    registerStubLocalTool('stub_skill_loader', async () => ({
      title: 'skill',
      output: 'loaded',
      metadata,
    }));
    registerStubLocalTool('info_release_map_update', async () => ({
      title: 't',
      output: '不应执行',
    }));
    const face = makeTimingFace();
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'info-release-design',
      answeredAskAuthorCount: 2,
    });
    // 同 skill 重新装载（allowedTools 含 loader + 落盘件——白名单收窄期两件都过得闸1b，
    // 拦截归时序闸而非收窄闸）→ 新轮计数清零。
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillProduces).toBe('info-release-design');
    expect(record.answeredAskAuthorCount).toBe(0);
    const result = await executeBridgeToolCall(record, 'info_release_map_update', {});
    expect(result).toMatchObject({ ok: false, gate: 'policy' });
    if (!result.ok) expect(result.error).toContain('方法论提问回路未开始');
  });

  it('非 methodology 会话零影响：无 kind / 自由 kind → 写类调用照常（闸不外溢）', async () => {
    registerStubLocalTool('info_release_map_update', async () => ({
      title: 't',
      output: '普通落盘',
    }));
    const face = makeTimingFace();
    for (const kind of [undefined, 'skill']) {
      const record = makeRecord({
        permissionMode: 'execution',
        face,
        faceNames: new Set(face.map((t) => t.name)),
        activeSkillProduces: 'info-release-design',
        ...(kind !== undefined ? { activeSkillKind: kind } : {}),
      });
      const result = await executeBridgeToolCall(record, 'info_release_map_update', {});
      expect(result).toMatchObject({ ok: true, output: '普通落盘' });
    }
  });
});

describe('agyBridge：abort 联动（UI 停止钮掐桥会话在途本地执行）', () => {
  afterEach(() => {
    setProductionAgyBridgeRuntime(undefined);
  });

  it('abortBridgeSession：在册会话 → abort 记录信号（abort-only 不 revoke）；无会话 → false', () => {
    const registryInstance = createAgyBridgeRegistry();
    setProductionAgyBridgeRuntime(registryInstance);
    registryInstance.openSession({
      sessionId: 'session-ab',
      projectDir: os.tmpdir(),
      permissionMode: 'auto',
      face: FACE,
    });
    expect(abortBridgeSession('session-ab')).toBe(true);
    // abort-only：会话仍在册（销毁归 turn 生产的 abort catch revoke 语义——turn 级所有权）。
    const record = registryInstance.getSession('session-ab');
    expect(record).toBeDefined();
    expect(record!.abortController.signal.aborted).toBe(true);
    // CR-1（09-21 三层 CR）：reason 须 AbortError 形——isAbortLikeError 只认 name，
    // 裸 Error 会被 turn 生产 catch 当普通失败误分类（abort→revoke 链断裂）。
    const reason = record!.abortController.signal.reason as Error;
    expect(reason).toBeInstanceOf(Error);
    expect(reason.name).toBe('AbortError');
    expect(reason.message).toBe('agy bridge session aborted by user');
    expect(abortBridgeSession('no-such-session')).toBe(false);
    registryInstance.disposeAll();
  });

  it('CR-1 中止后会话复用：同输入幂等复用 → 重建 abort 控制器（不毒化会话余下生命周期）+ warn 留痕', () => {
    const warn = vi.fn();
    const registryInstance = createAgyBridgeRegistry({ warn });
    const input = {
      sessionId: 'session-cr1',
      projectDir: os.tmpdir(),
      permissionMode: 'auto' as const,
      face: FACE,
    };
    const first = registryInstance.openSession(input);
    const record = registryInstance.getSession('session-cr1')!;
    expect(record.abortController.signal.aborted).toBe(false);
    const stop = new Error('stop');
    stop.name = 'AbortError';
    record.abortController.abort(stop); // 模拟用户停止且无在途 turn（无 revoke 路径）
    const second = registryInstance.openSession(input);
    expect(second.token).toBe(first.token); // 幂等复用（管道/token 不变）
    expect(record.abortController.signal.aborted).toBe(false); // 控制器已重建
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('重建 abort 控制器'));
    registryInstance.disposeAll();
  });

  it('未装配生产注册表 → false（幂等，不 throw）', () => {
    expect(abortBridgeSession('any-session')).toBe(false);
  });
});

// ── MR-1 AC-02 follow-up（第三轮）：外部 manifest 可信分类 + scope 门（桥车道）──
// 缺口背景：classifyTool 对未知 mcp:* 缺省 read——已登记 write/destructive manifest
// 此前可穿桥闸1b（assertToolAllowed）；登记 binding 的项目 scope 此前无门。生产闸位
// （executeBridgeToolCall）：闸1 面内 → 闸1b 权限档（吃 classifyTool 单源）→ 检疫 →
// scope 门 → 执行。legacy 档零检查（旧行为字节级保持）由 manifests 单源测试钉过。
describe('agyBridge：AC-02 外部 manifest 分类 + scope 门', () => {
  afterEach(() => {
    __clearGatewayServicesForTest();
    __clearExternalManifestsForTest();
    registry.__clearForTest();
  });

  function externalManifest(overrides: Record<string, unknown>) {
    return {
      id: 'mcp:srv:mutator',
      revision: 'rev-1',
      effects: ['write'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'never',
      concurrency: 'resource-serialized',
      confirmation: 'host-grant',
      trustedPolicyMetadata: false,
      ...overrides,
    };
  }

  function faceWith(name: string): BridgeToolFaceEntry[] {
    const face = [
      ...FACE,
      { name, description: `外部件 ${name}`, inputSchema: { type: 'object' } },
    ];
    return face;
  }

  it('已登记外部 write manifest → 非 execution 档（readonly / discussion）闸1b 拒（可信分类经桥权限门，零 handler 执行）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    registerExternalToolManifest(externalManifest({}));
    const face = faceWith('mcp:srv:mutator');
    const record = makeRecord({
      permissionMode: 'readonly',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const result = await executeBridgeToolCall(record, 'mcp:srv:mutator', {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('requires an authorized execution scope');
    expect(result).toMatchObject({ gate: 'policy' });
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('登记 binding 绑定他项目 → 桥 scope 门拒（record.projectDir ≠ 登记项目，execution 档也拒）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    registerExternalToolManifest(externalManifest({}), { projectPath: 'C:/other/proj' });
    const face = faceWith('mcp:srv:mutator');
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const result = await executeBridgeToolCall(record, 'mcp:srv:mutator', {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('registered to another project');
      expect(result.error).toContain('Error:');
    }
    expect(result).toMatchObject({ gate: 'policy' });
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('allowedScope=project 且登记无 binding（不可证）→ 桥 fail-closed 拒', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    registerExternalToolManifest(externalManifest({ allowedScope: 'project' }));
    const face = faceWith('mcp:srv:mutator');
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const result = await executeBridgeToolCall(record, 'mcp:srv:mutator', {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('no project binding');
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('未登记外部 id → 检疫拒（compat 档；handler 零执行）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    const face = faceWith('mcp:srv:never-registered');
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const result = await executeBridgeToolCall(record, 'mcp:srv:never-registered', {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('no registered capability manifest');
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('全局登记 read 外部件 → execution 档照常执行（正向对照：合法授权照旧可用）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      // fixture 声明 host-grant 确认策略——正控须走完整 invocation 绑定路径
      //（durable off / 无 begin 缝 = 绑定不可成立的 fail-closed 拒，由确认门 describe
      // 的专项负例钉死，本用例只测可信分类不误伤 read）。
      beginInvocation: async (req) => ({
        status: 'started',
        invocationId: `inv-${req.occurrenceKey}`,
      }),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      resolveExternalConfirmation: () => ({
        status: 'approved',
        approvalRef: 'approval:bridge-dim',
      }),
    });
    registerExternalToolManifest(
      externalManifest({
        effects: ['network-read'],
        replay: 'safe-read',
        concurrency: 'read-parallel',
      }),
    );
    handleToolExecuteMock.mockResolvedValue({ title: '检索', output: '结果行' });
    const face = faceWith('mcp:srv:mutator');
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    const result = await executeBridgeToolCall(record, 'mcp:srv:mutator', { q: 'hi' });
    expect(result.ok).toBe(true);
    expect(handleToolExecuteMock).toHaveBeenCalledTimes(1);
    expect(handleToolExecuteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: 'mcp:srv:mutator',
        projectDir: record.projectDir,
        sessionId: record.sessionId,
      }),
    );
  });

  it('legacy 档：已登记 destructive manifest 也不新增检查（零检查承诺——回归由 manifests 单源测试 own）', async () => {
    // legacy = 生产缺省（服务未装配同形）——本用例钉桥车道对 legacy 的零行为变化：
    // 已登记 remote-resource destructive manifest 在 legacy 档不映射为 dangerous、不触发确认门。
    registerExternalToolManifest(externalManifest({ effects: ['destructive'] }));
    const face = faceWith('mcp:srv:mutator');
    const record = makeRecord({
      permissionMode: 'readonly',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
    handleToolExecuteMock.mockResolvedValue({ title: '外部', output: 'legacy-ok' });
    const result = await executeBridgeToolCall(record, 'mcp:srv:mutator', {});
    expect(result.ok).toBe(true);
    expect(handleToolExecuteMock).toHaveBeenCalledTimes(1);
  });
});

// ── MR-1 check 第三轮：桥车道确认门 + 统一执行记账收敛 ──
// 确认门：与模型/VM/链车道同一单源判据（manifestConfirmationError）——always/host-grant
// 外部件效果前须宿主逐调用确认决定；未装确认缝 = fail-closed 拒（≠ 批准）。
// 记账收敛：桥车道此前两分支（本地件 / shell handler）直调执行不经 executeGrantedTool
//（AC-01「同一个执行入口」缺口）——本段钉 record 模式下桥分支同样落 intent/settle。
describe('agyBridge：MR-1 确认门 + 桥分支统一记账（executeGrantedTool 收敛）', () => {
  afterEach(() => {
    __clearGatewayServicesForTest();
    __clearExternalManifestsForTest();
    registry.__clearForTest();
  });

  function externalManifest(overrides: Record<string, unknown>) {
    return {
      id: 'mcp:srv:mutator',
      revision: 'rev-1',
      effects: ['write'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'never',
      concurrency: 'resource-serialized',
      confirmation: 'host-grant',
      trustedPolicyMetadata: false,
      ...overrides,
    };
  }

  function faceWith(name: string): BridgeToolFaceEntry[] {
    return [...FACE, { name, description: `外部件 ${name}`, inputSchema: { type: 'object' } }];
  }

  function autoRecord(face: BridgeToolFaceEntry[]) {
    return makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
    });
  }

  it('确认门拒：未装确认缝 → fail-closed（gate=policy），handler 零执行', async () => {
    // 绑定路径可达（record + begin 缝在）——被测面是「确认决定缝未装」的真实拒，
    // 不是 durable off 的绑定不可立拒（后者由 durable runtime off 专项形钉死）。
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: async (req) => ({
        status: 'started',
        invocationId: `inv-${req.occurrenceKey}`,
      }),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
    registerExternalToolManifest(externalManifest({}));
    const face = faceWith('mcp:srv:mutator');
    const record = autoRecord(face);
    const result = await executeBridgeToolCall(record, 'mcp:srv:mutator', {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('requires explicit confirmation');
      expect(result.error).toContain('no confirmation channel is installed');
      expect(result.error).toContain('Error:');
    }
    expect(result).toMatchObject({ gate: 'policy' });
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('host-grant approved 无 approvalRef → 拒（授权身份不可指涉）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: async (req) => ({
        status: 'started',
        invocationId: `inv-${req.occurrenceKey}`,
      }),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      resolveExternalConfirmation: () => ({ status: 'approved' }), // 缺 approvalRef
    });
    registerExternalToolManifest(externalManifest({}));
    const face = faceWith('mcp:srv:mutator');
    const result = await executeBridgeToolCall(autoRecord(face), 'mcp:srv:mutator', {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('host-grant approval carries no approvalRef');
    expect(handleToolExecuteMock).not.toHaveBeenCalled();
  });

  it('approved + approvalRef → 执行正控（宿主已批准照常可用）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: async (req) => ({
        status: 'started',
        invocationId: `inv-${req.occurrenceKey}`,
      }),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      resolveExternalConfirmation: () => ({ status: 'approved', approvalRef: 'grant:bridge-9' }),
    });
    registerExternalToolManifest(externalManifest({}));
    handleToolExecuteMock.mockResolvedValue({ title: '写入', output: '外部写入完成' });
    const face = faceWith('mcp:srv:mutator');
    const result = await executeBridgeToolCall(autoRecord(face), 'mcp:srv:mutator', { v: 1 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.output).toBe('外部写入完成');
    expect(handleToolExecuteMock).toHaveBeenCalledTimes(1);
  });

  it('桥 shell 分支统一记账：record 模式下外部件执行落 intent + settle（origin=model）', async () => {
    const intents: Array<{ toolId: string; origin: string }> = [];
    const settlements: Array<{ ok: boolean }> = [];
    // A2：外部件 confirmed 只认宿主为其显式登记的**专用** adapter——builtin
    // SHELL_EFFECT_EVIDENCE_ADAPTER 对外部件按约拒（builtin-evidence-adapter-not-
    // accepted-for-external → 保守 unknown）。本测试用专用外部 adapter 证明桥 shell
    // 分支对 ToolExecuteResponse.effectEvidence 的**透传**（makeAdhocProxyTool 同形
    // passthrough → executeGrantedTool 结算采信）。
    const EXTERNAL_MUTATOR_EVIDENCE_ADAPTER = 'test:mcp-mutator-evidence@v1';
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: async (req) => ({
        status: 'started',
        invocationId: `inv-${req.occurrenceKey}`,
      }),
      // A2：mutating 结算 confirmed 须第一方 effectEvidence（mirror 生产装配；外部件
      // 专用 adapter 与 builtin 常量并列登记——同缺省安装形态）
      applicationEvidenceAdapters: [
        SHELL_EFFECT_EVIDENCE_ADAPTER,
        EXTERNAL_MUTATOR_EVIDENCE_ADAPTER,
      ],
      resolveExternalConfirmation: () => ({ status: 'approved', approvalRef: 'grant:bridge-rec' }),
      recordEffectIntent: async (rec) => {
        intents.push({ toolId: rec.toolId, origin: rec.origin });
      },
      settleEffect: async (s) => {
        settlements.push({ ok: s.ok });
      },
    });
    registerExternalToolManifest(
      externalManifest({
        // A2：外部件 confirmed 的完整正控面——声明 outputSchema（结果有效性门）+ 合型
        // structuredContent + 宿主登记的专用 adapter receipt（mirror gateway.dispatch
        // 「schema 合型受信外部 adapter」正例；缺任一环皆保守 unknown）。
        outputSchema: {
          type: 'object',
          properties: { written: { type: 'boolean' } },
          required: ['written'],
        },
      }),
    );
    handleToolExecuteMock.mockResolvedValue({
      title: '写入',
      output: '已记录写入',
      metadata: { structuredContent: { written: true } },
      effectEvidence: {
        adapter: EXTERNAL_MUTATOR_EVIDENCE_ADAPTER,
        applied: true,
        verifiedBy: 'test:agybridge',
      },
    });
    const face = faceWith('mcp:srv:mutator');
    const result = await executeBridgeToolCall(autoRecord(face), 'mcp:srv:mutator', { v: 2 });
    expect(result.ok).toBe(true);
    expect(intents).toEqual([{ toolId: 'mcp:srv:mutator', origin: 'model' }]);
    expect(settlements).toEqual([{ ok: true }]);
  });

  it('桥本地分派统一记账：write 类本地件执行同样落 intent + settle，且不经 shell 通道', async () => {
    const intents: Array<{ toolId: string; origin: string }> = [];
    const settlements: Array<{ ok: boolean }> = [];
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: async (req) => ({
        status: 'started',
        invocationId: `inv-${req.occurrenceKey}`,
      }),
      // A2：mutating 结算 confirmed 须第一方 effectEvidence（mirror 生产装配）
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
      recordEffectIntent: async (rec) => {
        intents.push({ toolId: rec.toolId, origin: rec.origin });
      },
      settleEffect: async (s) => {
        settlements.push({ ok: s.ok });
      },
    });
    registerStubLocalTool('write_file', async () => ({
      title: '写入',
      output: '本地写入完成',
      effectEvidence: {
        adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
        applied: true,
        verifiedBy: 'test:agybridge',
      },
    }));
    const face = faceWith('write_file');
    const result = await executeBridgeToolCall(autoRecord(face), 'write_file', {
      path: 'notes/bridge.md',
      content: 'x',
    });
    expect(result.ok).toBe(true);
    expect(handleToolExecuteMock).not.toHaveBeenCalled(); // 本地件不经 shell 统一通道
    expect(intents).toEqual([{ toolId: 'write_file', origin: 'model' }]);
    expect(settlements).toEqual([{ ok: true }]);
  });

  it('终检轮（Blind#2/AA3-bridge）：桥 occurrence key 带 boot 段 + per-(boot,sessionId) 计数——record 对象重建不归零（不撞旧键）', async () => {
    const seenKeys: string[] = [];
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      // 宿主显式 boot 段（生产装配传 ownerInstanceId；缺配时 Edge-E8 proc: 兜底由
      // gateway.lanes Edge-E8 用例 own——本用例钉 per-(boot,sessionId) 计数语义）。
      occurrenceBootId: 'boot-bridge-key',
      beginInvocation: async (req) => ({
        status: 'started',
        invocationId: `inv-${req.occurrenceKey}`,
      }),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      resolveExternalConfirmation: (req) => {
        seenKeys.push(req.binding.occurrenceKey);
        return { status: 'approved', approvalRef: 'grant:bridge-key' };
      },
    });
    registerExternalToolManifest(externalManifest({}));
    handleToolExecuteMock.mockResolvedValue({ title: '写入', output: '外部写入完成' });
    const face = faceWith('mcp:srv:mutator');
    // 同 session 两 record 对象（重建 = 旧 WeakMap 计数器归零场景）——record 身份不是
    // occurrence 身份：计数不因重建归零（修复前两侧均 bridge:session-1:1 → 撞键）。
    const recA = autoRecord(face);
    const recB = autoRecord(face);
    const r1 = await executeBridgeToolCall(recA, 'mcp:srv:mutator', { v: 1 });
    expect(r1.ok).toBe(true);
    const r2 = await executeBridgeToolCall(recB, 'mcp:srv:mutator', { v: 2 });
    expect(r2.ok).toBe(true);
    const r3 = await executeBridgeToolCall(recA, 'mcp:srv:mutator', { v: 3 });
    expect(r3.ok).toBe(true);
    expect(seenKeys).toHaveLength(3);
    // 键形：bridge:boot:<boot>:<sessionId>:<seq>（boot 段隔离跨进程；宿主缺配 → proc: 兜底）
    expect(seenKeys[0]).toMatch(/^bridge:boot:[^:]+:session-1:\d+$/);
    const prefix = seenKeys[0]!.slice(0, seenKeys[0]!.lastIndexOf(':'));
    expect(seenKeys[1]!.startsWith(`${prefix}:`)).toBe(true);
    expect(seenKeys[2]!.startsWith(`${prefix}:`)).toBe(true);
    // 同 (boot,sessionId) 计数单增不重复——三次调用三把钥匙，无撞键
    const seqs = seenKeys.map((k) => Number(k.slice(k.lastIndexOf(':') + 1)));
    expect(seqs).toEqual([1, 2, 3]);
    expect(new Set(seenKeys).size).toBe(3);
  });
});

describe('agyBridge：多 Skill 平滑切换、双层暂存还原与动态 faceNames 合流', () => {
  afterEach(() => {
    registry.__clearForTest();
  });

  it('双层暂存/还原：方法论 A（含已答计数）→ 连续叠加非方法论 B1/B2 → end_methodology 或回合末清理还原 A → 再 end 彻底清零；直接切方法论 C 清暂存', async () => {
    let metadata: Record<string, unknown> | undefined;
    registerStubLocalTool('stub_skill_loader', async () => ({
      title: 'skill',
      output: 'loaded',
      ...(metadata !== undefined ? { metadata } : {}),
    }));
    registerStubLocalTool('end_methodology', async () => ({
      title: 'end_methodology',
      output: '结束',
      metadata: { activeSkillEnd: true },
    }));
    registerStubLocalTool('scene_graph_update', async () => ({
      title: 'scene_graph_update',
      output: '场景已落盘',
    }));
    registerStubLocalTool('dispatch_researcher', async () => ({
      title: 'dispatch_researcher',
      output: '调研完成',
    }));

    const face: BridgeToolFaceEntry[] = [
      ...FACE,
      { name: 'stub_skill_loader', description: 'loader', inputSchema: { type: 'object' } },
      { name: 'end_methodology', description: 'end', inputSchema: { type: 'object' } },
      { name: 'scene_graph_update', description: 'scene', inputSchema: { type: 'object' } },
      { name: 'dispatch_researcher', description: 'research', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'execution',
      face,
      faceNames: new Set(face.map((t) => t.name)),
      activeSkillKind: 'methodology',
      activeSkillProduces: 'scene-design',
      activeSkillAllowedTools: ['scene_graph_update', 'stub_skill_loader'],
      answeredAskAuthorCount: 2,
      historyHasUnansweredAskAuthor: false,
    });

    // 1. 叠加 B1 (search-boost-fast) → A 暂存至 suspendedMethodology，B1 生效且收窄。
    metadata = {
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher', 'stub_skill_loader'],
        permission: 'readonly',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillPermission).toBe('readonly');
    expect(record.suspendedMethodology).toMatchObject({
      kind: 'methodology',
      produces: 'scene-design',
      answeredAskAuthorCount: 2,
      allowedTools: ['scene_graph_update', 'stub_skill_loader'],
    });
    expect(await executeBridgeToolCall(record, 'dispatch_researcher', {})).toMatchObject({
      ok: true,
      output: '调研完成',
    });
    expect(await executeBridgeToolCall(record, 'scene_graph_update', {})).toMatchObject({
      ok: false,
      gate: 'policy',
    });

    // 2. 连切 B2 (search-boost-complex) → suspendedMethodology 仍保 A 不丢。
    metadata = {
      activeSkill: {
        name: 'search-boost-complex',
        allowedTools: ['dispatch_researcher', 'stub_skill_loader'],
        permission: 'readonly',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.suspendedMethodology?.produces).toBe('scene-design');
    expect(record.suspendedMethodology?.answeredAskAuthorCount).toBe(2);

    // 3. 调 end_methodology 退出 B2 → 自动还原 A（含 answeredAskAuthorCount=2，scene_graph_update 立刻放行）。
    expect(await executeBridgeToolCall(record, 'end_methodology', {})).toMatchObject({ ok: true });
    expect(record.suspendedMethodology).toBeUndefined();
    expect(record.activeSkillKind).toBe('methodology');
    expect(record.activeSkillProduces).toBe('scene-design');
    expect(record.answeredAskAuthorCount).toBe(2);
    expect(await executeBridgeToolCall(record, 'scene_graph_update', {})).toMatchObject({
      ok: true,
      output: '场景已落盘',
    });

    // 4. 再次叠加 B1 并走回合末清理 clearBridgeNonMethodologyActiveSkill → 同样自动还原 A。
    metadata = {
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher', 'stub_skill_loader'],
        permission: 'readonly',
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(clearBridgeNonMethodologyActiveSkill(record)).toBe(true);
    expect(record.suspendedMethodology).toBeUndefined();
    expect(record.activeSkillKind).toBe('methodology');
    expect(record.activeSkillProduces).toBe('scene-design');
    expect(record.answeredAskAuthorCount).toBe(2);

    // 5. 再调 end_methodology 退出 A 本身 → 彻底清零。
    expect(await executeBridgeToolCall(record, 'end_methodology', {})).toMatchObject({ ok: true });
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillProduces).toBeUndefined();
    expect(record.activeSkillAllowedTools).toBeUndefined();
    expect(record.suspendedMethodology).toBeUndefined();

    // 6. 方法论 A 叠加 B1 后直接切进新方法论 C → 清空 suspendedMethodology，重置计数为 0。
    record.activeSkillKind = 'methodology';
    record.activeSkillProduces = 'scene-design';
    record.activeSkillAllowedTools = ['scene_graph_update', 'stub_skill_loader'];
    record.answeredAskAuthorCount = 3;
    await executeBridgeToolCall(record, 'stub_skill_loader', {}); // overlay B1
    expect(record.suspendedMethodology?.produces).toBe('scene-design');
    metadata = {
      activeSkill: {
        name: 'desire-emotion-method',
        kind: 'methodology',
        produces: 'character-design',
        allowedTools: ['asset_cards_update', 'growth_curve_update', 'stub_skill_loader'],
      },
    };
    await executeBridgeToolCall(record, 'stub_skill_loader', {});
    expect(record.suspendedMethodology).toBeUndefined();
    expect(record.activeSkillKind).toBe('methodology');
    expect(record.activeSkillProduces).toBe('character-design');
    expect(record.answeredAskAuthorCount).toBe(0);
  });

  it('AGY 桥同轮动态 faceNames 合流：初始 face 缺 Level-2 工具与 end_methodology → 同轮调 skill(B) 后立即可调 B 工具与 end_methodology（不触发 Gate 1），且严守权限与公有注册表边界', async () => {
    registerBuiltinTools();
    let skillMeta: Record<string, unknown> = {
      activeSkill: {
        name: 'desire-emotion-method',
        kind: 'methodology',
        produces: 'character-design',
        allowedTools: [
          'asset_cards_update',
          'growth_curve_update',
          'read_file',
          'nonexistent_ghost_tool',
        ],
      },
    };
    // Override local `skill` with deterministic stub returning `skillMeta`.
    registerStubLocalTool('skill', async () => ({
      title: 'skill',
      output: 'loaded',
      metadata: skillMeta,
    }));

    const pushedFrames: Array<Record<string, unknown>> = [];
    // Initial face ONLY contains FACE + `skill` — deliberately omits `asset_cards_update`,
    // `growth_curve_update`, `dispatch_researcher`, `end_methodology`, `skill_resource_*`.
    const minimalFace: BridgeToolFaceEntry[] = [
      ...FACE,
      { name: 'skill', description: 'load skill', inputSchema: { type: 'object' } },
    ];
    const execRecord = makeRecord({
      permissionMode: 'execution',
      face: minimalFace,
      faceNames: new Set(minimalFace.map((t) => t.name)),
      pipeWriter: (frame) => {
        pushedFrames.push(frame);
      },
    });

    // Before calling skill: asset_cards_update & end_methodology are NOT in faceNames.
    expect(execRecord.faceNames.has('asset_cards_update')).toBe(false);
    expect(execRecord.faceNames.has('end_methodology')).toBe(false);

    // Activate desire-emotion-method in execution mode.
    const loadRes = await executeBridgeToolCall(execRecord, 'skill', {
      name: 'desire-emotion-method',
    });
    expect(loadRes.ok).toBe(true);

    // Legitimate public registry allowedTools + auto-pinned 3 tools are merged into faceNames & face.
    expect(execRecord.faceNames.has('asset_cards_update')).toBe(true);
    expect(execRecord.faceNames.has('growth_curve_update')).toBe(true);
    expect(execRecord.faceNames.has('end_methodology')).toBe(true);
    expect(execRecord.faceNames.has('skill_resource_list')).toBe(true);
    expect(execRecord.faceNames.has('skill_resource_read')).toBe(true);
    // Retired legacy tool (`read_file`) and unregistered ghost tool are NEVER merged!
    expect(execRecord.faceNames.has('read_file')).toBe(false);
    expect(execRecord.faceNames.has('nonexistent_ghost_tool')).toBe(false);
    // Connected mcpServer received a face_update push frame.
    expect(pushedFrames.some((f) => f.op === 'face_update')).toBe(true);

    // Calling asset_cards_update immediately in same turn passes Gate 1 (face) — hits timing gate (policy), NOT face!
    const beforeAnswer = await executeBridgeToolCall(execRecord, 'asset_cards_update', {
      actions: [],
    });
    expect(beforeAnswer).toMatchObject({ ok: false, gate: 'policy' });
    if (!beforeAnswer.ok) expect(beforeAnswer.error).toContain('方法论提问回路未开始');

    // Simulate 1 answered question -> asset_cards_update now executes cleanly without Gate 1 refusal!
    execRecord.answeredAskAuthorCount = 1;
    handleToolExecuteMock.mockResolvedValueOnce({
      title: 'asset_cards_update',
      output: '角色卡已落盘',
    });
    const afterAnswer = await executeBridgeToolCall(execRecord, 'asset_cards_update', {
      actions: [],
    });
    expect(afterAnswer).toMatchObject({ ok: true, output: '角色卡已落盘' });

    // Switch mid-turn to search-boost-fast (readonly) -> dispatch_researcher merged & callable; end_methodology also callable!
    skillMeta = {
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher', 'present_result'],
        permission: 'readonly',
      },
    };
    expect(execRecord.faceNames.has('dispatch_researcher')).toBe(false);
    await executeBridgeToolCall(execRecord, 'skill', { name: 'search-boost-fast' });
    expect(execRecord.faceNames.has('dispatch_researcher')).toBe(true);
    // Calling end_methodology in same turn exits search-boost-fast and restores desire-emotion-method!
    const endOverlayRes = await executeBridgeToolCall(execRecord, 'end_methodology', {});
    expect(endOverlayRes.ok).toBe(true);
    expect(execRecord.activeSkillKind).toBe('methodology');
    expect(execRecord.activeSkillProduces).toBe('character-design');

    // Security invariant: in `discussion` (readonly) mode, loading a methodology with write/diff tools
    // NEVER bypasses permission gate by merging write tools into faceNames!
    skillMeta = {
      activeSkill: {
        name: 'desire-emotion-method',
        kind: 'methodology',
        produces: 'character-design',
        allowedTools: ['asset_cards_update', 'growth_curve_update'],
      },
    };
    const discussionRecord = makeRecord({
      permissionMode: 'discussion',
      face: minimalFace,
      faceNames: new Set(minimalFace.map((t) => t.name)),
    });
    await executeBridgeToolCall(discussionRecord, 'skill', { name: 'desire-emotion-method' });
    expect(discussionRecord.faceNames.has('end_methodology')).toBe(true);
    expect(discussionRecord.faceNames.has('skill_resource_list')).toBe(true);
    expect(discussionRecord.faceNames.has('skill_resource_read')).toBe(true);
    expect(discussionRecord.faceNames.has('asset_cards_update')).toBe(false);
    expect(discussionRecord.faceNames.has('growth_curve_update')).toBe(false);
  });

  it('Wave 8B P0-2 & P1-5: overlay cannot bypass suspended methodology write gates, and end_methodology distinguishes overlay pop vs methodology exit', async () => {
    registerBuiltinTools();
    let skillMeta: Record<string, unknown> = {
      activeSkill: {
        name: 'four-causes-method',
        kind: 'methodology',
        produces: 'story-premise',
        allowedTools: ['creative_brief_update'],
      },
    };
    registerStubLocalTool('skill', async () => ({
      title: 'skill',
      output: 'loaded',
      metadata: skillMeta,
    }));
    registerStubLocalTool('end_methodology', async () => ({
      title: 'end_methodology',
      output: 'raw-end',
      metadata: { activeSkillEnd: true, exitedKind: 'methodology' },
    }));

    const minimalFace = [
      ...FACE,
      { name: 'skill', description: '加载技能', inputSchema: { type: 'object' } },
      { name: 'end_methodology', description: '退出技能', inputSchema: { type: 'object' } },
      { name: 'asset_cards_update', description: '更新设定卡', inputSchema: { type: 'object' } },
    ];
    const record = makeRecord({
      permissionMode: 'execution',
      face: minimalFace,
      faceNames: new Set(minimalFace.map((t) => t.name)),
    });

    // Step 1: Load underlying methodology (answeredAskAuthorCount = 0)
    await executeBridgeToolCall(record, 'skill', { name: 'four-causes-method' });
    expect(record.activeSkillKind).toBe('methodology');
    expect(record.activeSkillName).toBe('four-causes-method');

    // Step 2: Overlay character-naming (whitelists asset_cards_update) while underlying methodology has answered=0
    skillMeta = {
      activeSkill: {
        name: 'character-naming',
        allowedTools: ['asset_cards_update', 'card_schema_read'],
      },
    };
    await executeBridgeToolCall(record, 'skill', { name: 'character-naming' });
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.activeSkillName).toBe('character-naming');
    expect(record.suspendedMethodology?.name).toBe('four-causes-method');
    expect(record.suspendedMethodology?.answeredAskAuthorCount).toBe(0);

    // P0-2 (R8): asset_cards_update is STILL BLOCKED because underlying methodology has 0 answers!
    const blockedByR8 = await executeBridgeToolCall(record, 'asset_cards_update', { actions: [] });
    expect(blockedByR8).toMatchObject({ ok: false, gate: 'policy' });
    if (!blockedByR8.ok) expect(blockedByR8.error).toContain('方法论提问回路未开始');

    // P0-2 (Rule A): Even with answered=1, unanswered gap on underlying methodology STILL BLOCKS asset_cards_update!
    record.suspendedMethodology!.answeredAskAuthorCount = 1;
    record.suspendedMethodology!.historyHasUnansweredAskAuthor = true;
    const blockedByRuleA = await executeBridgeToolCall(record, 'asset_cards_update', {
      actions: [],
    });
    expect(blockedByRuleA).toMatchObject({ ok: false, gate: 'policy' });
    if (!blockedByRuleA.ok) expect(blockedByRuleA.error).toContain('有作者还没提交答案的提问');

    // Once underlying methodology has answered >= 1 and no unanswered question, overlay whitelisted write PASSES!
    record.suspendedMethodology!.historyHasUnansweredAskAuthor = false;
    handleToolExecuteMock.mockResolvedValueOnce({
      title: 'asset_cards_update',
      output: '命名卡已落盘',
    });
    const allowedOverlayWrite = await executeBridgeToolCall(record, 'asset_cards_update', {
      actions: [],
    });
    expect(allowedOverlayWrite).toMatchObject({ ok: true, output: '命名卡已落盘' });

    // P1-5: First end_methodology pops overlay and accurately restores underlying methodology (NOT free mode)
    const popOverlay = await executeBridgeToolCall(record, 'end_methodology', {});
    expect(popOverlay.ok).toBe(true);
    if (popOverlay.ok) {
      expect(popOverlay.metadata?.exitedKind).toBe('overlay');
      expect(popOverlay.metadata?.restoredMethodology).toBe('four-causes-method');
      expect(popOverlay.output).toContain('自动恢复底层方法论');
      expect(popOverlay.output).toContain('four-causes-method');
      expect(popOverlay.output).toContain('尚未回到普通自由对话模式');
    }
    expect(record.activeSkillKind).toBe('methodology');
    expect(record.activeSkillName).toBe('four-causes-method');
    expect(record.answeredAskAuthorCount).toBe(1);

    // P1-5: Second end_methodology exits underlying methodology itself and restores normal mode
    const exitMethod = await executeBridgeToolCall(record, 'end_methodology', {});
    expect(exitMethod.ok).toBe(true);
    if (exitMethod.ok) {
      expect(exitMethod.metadata?.exitedKind).toBe('methodology');
      expect(exitMethod.output).toContain('本会话回到普通对话模式');
    }
    expect(record.activeSkillKind).toBeUndefined();
    expect(record.suspendedMethodology).toBeUndefined();
  });
});
